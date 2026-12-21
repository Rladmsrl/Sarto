// The account service's interface as the daemon uses it: the shared client, with what takes
// Node.js, the random values a sign-in needs, and transient refresh retry helpers.

import { createHash, randomBytes } from 'node:crypto'
import { AccountNetworkError, AccountServiceError } from '@shared/account-api'

export * from '@shared/account-api'

/** Matches `AccountApi`'s per-request HTTP timeout (ms). */
export const REFRESH_TIMEOUT_MS = 15_000
/** Default retry delays (ms) for transient refresh failures within the server grace window. */
export const REFRESH_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000]
/** Server refresh grace window (ms); retries past this could trigger reuse detection. */
export const REFRESH_RETRY_WINDOW_MS = 30_000
/** Base cooldown (ms) after exhausting transient refresh retries. */
export const REFRESH_FAILURE_COOLDOWN_MS = 5_000

export interface Pkce {
  verifier: string
  challenge: string
}

/** A code verifier of 43 characters and its S256 challenge (RFC 7636). */
export function newPkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function newState(): string {
  return randomBytes(24).toString('base64url')
}

/** Whether a refresh error is transient (network, timeout, 408/429/5xx) and safe to retry. */
export function isTransientRefreshError(error: unknown): boolean {
  if (error instanceof AccountNetworkError) return true
  if (error instanceof AccountServiceError) {
    return error.status === 408 || error.status === 429 || error.status >= 500
  }
  return false
}

export interface RetryRefreshOptions {
  delaysMs?: readonly number[]
  windowMs?: number
  now?: () => number
  signal?: AbortSignal
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Retries a refresh attempt on transient failures within `windowMs`, checking wall-clock time
 * both before and after each backoff sleep so suspend/wake jumps never re-send a timed-out token.
 */
export async function retryRefresh<T>(
  attempt: () => Promise<T>,
  options: RetryRefreshOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? REFRESH_RETRY_DELAYS_MS
  const windowMs = options.windowMs ?? REFRESH_RETRY_WINDOW_MS
  const now = options.now ?? Date.now
  const signal = options.signal
  const startedAt = now()
  for (let retry = 0; ; retry++) {
    try {
      return await attempt()
    } catch (error) {
      if (!isTransientRefreshError(error) || retry >= delays.length) throw error
      if (signal?.aborted) throw error
      const delay = delays[retry]!
      const elapsedBeforeSleep = now() - startedAt
      if (elapsedBeforeSleep < 0 || elapsedBeforeSleep + delay >= windowMs) throw error
      try {
        await sleepAbortable(delay, signal)
      } catch {
        throw error
      }
      if (signal?.aborted) throw error
      // Re-check elapsed wall-clock time after waking from sleep: if the machine suspended during
      // backoff, the server grace window may have lapsed and retrying the old token would trigger
      // reuse protection.
      const elapsedAfterSleep = now() - startedAt
      if (elapsedAfterSleep < 0 || elapsedAfterSleep >= windowMs) throw error
    }
  }
}
