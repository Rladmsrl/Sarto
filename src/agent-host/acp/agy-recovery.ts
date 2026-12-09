// Detection and bounded recovery for Google Antigravity (`agy`) inline warning errors.
//
// Over ACP, `agy` reports several fatal turn failures (such as a stale in-process model cache
// throwing `unknown model key MODEL_PLACEHOLDER_...` or transient Google backend 404/401/503
// transport errors) as a plain `agent_message_chunk` formatted `\n⚠ <error>\n` followed by
// `stopReason: "end_turn"`, instead of an ACP error or `notice`. This module strictly matches
// single raw chunks against those signatures so quoted `⚠` text in normal replies is never caught,
// and classifies each error into a recovery action.

import type { PromptBlock } from '../connection'

export type AgyInlineErrorAction = 'restart' | 'continue' | 'fail'

export interface AgyInlineError {
  kind: 'unknown_model_key' | 'transient_api' | 'api_error'
  action: AgyInlineErrorAction
  message: string
  status?: string
  code?: number
}

/** Default backoff before sending a same-process continuation after a transient backend error. */
export const DEFAULT_AGY_RETRY_DELAY_MS = 1_500

/** Maximum automatic recovery attempts per user turn to prevent retry loops. */
export const MAX_AGY_AUTO_RECOVERIES = 1

/**
 * Neutral continuation prompt sent inside the existing conversation after a transient or
 * restart-recovered failure. `agy` already persists the user's message and any completed tool
 * calls before failing, so continuing avoids duplicating side effects.
 */
export const AGY_RECOVERY_CONTINUE_PROMPT: readonly PromptBlock[] = [
  {
    type: 'text',
    text: 'Continue from where the previous turn was interrupted by an error. Do not repeat tool calls, commands, or edits that already completed.',
  },
]

const INLINE_WARNING_CHUNK = /^\n?\u26a0\ufe0f?\s+([^\r\n]+)\n?$/
// Go `fmt.Errorf("context: %w", err)` wrapper segments (e.g. `agent executor error: generating and
// executing: `, `failed to construct executor: `). Each segment must end with `: ` and contain
// only ASCII error-wrapper characters so CJK prose, markdown quotes, and code never match.
const UNKNOWN_MODEL_KEY =
  /^(?:[A-Za-z][A-Za-z0-9 _().,/-]*:\s+)*unknown model key\s+\S+:\s+model not found$/i
const API_STATUS_ERROR =
  /^(?:[A-Za-z][A-Za-z0-9 _().,/-]*:\s+)*(NOT_FOUND|UNAUTHENTICATED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|ABORTED|RESOURCE_EXHAUSTED|PERMISSION_DENIED|INVALID_ARGUMENT|FAILED_PRECONDITION|UNKNOWN)\s+\(code\s+(\d{3})\):\s+(.+)$/
const TRANSPORT_HTTP_ERROR =
  /^(?:[A-Za-z][A-Za-z0-9 _().,/-]*:\s+)*transport error \(([A-Za-z]+),\s*HTTP\s+(\d{3})\):\s+(.+)$/

const TRANSIENT_API_STATUSES = new Set<string>([
  'NOT_FOUND',
  'UNAUTHENTICATED',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
  'ABORTED',
])

const TRANSIENT_HTTP_CODES = new Set<number>([401, 404, 408, 409])

/**
 * Parses a single raw `agent_message_chunk` text emitted by `agy acp`.
 *
 * Returns a classified error only when the entire chunk is a single-line `⚠ ...` line matching a
 * known `agy` executor or Google API status error format; normal prose, markdown tables, fenced or
 * inline code quotes, and streamed token fragments return `null`.
 */
export function parseAgyInlineError(text: string): AgyInlineError | null {
  const match = INLINE_WARNING_CHUNK.exec(text)
  if (!match) return null
  const message = match[1]?.trim()
  if (!message) return null
  if (UNKNOWN_MODEL_KEY.test(message)) {
    return { kind: 'unknown_model_key', action: 'restart', message }
  }
  const api = API_STATUS_ERROR.exec(message)
  if (api) {
    const status = api[1]!
    const code = Number(api[2])
    const detail = api[3]?.trim()
    if (!detail) return null
    const transient = TRANSIENT_API_STATUSES.has(status) || code >= 500 || code === 408
    return transient
      ? { kind: 'transient_api', action: 'continue', message, status, code }
      : { kind: 'api_error', action: 'fail', message, status, code }
  }
  const transport = TRANSPORT_HTTP_ERROR.exec(message)
  if (!transport) return null
  const status = transport[1]!
  const code = Number(transport[2])
  const detail = transport[3]?.trim()
  if (!detail) return null
  const transient = TRANSIENT_HTTP_CODES.has(code) || code >= 500
  return transient
    ? { kind: 'transient_api', action: 'continue', message, status, code }
    : { kind: 'api_error', action: 'fail', message, status, code }
}

/** Whether `prompt` opens with a slash command (e.g. `/compact`, `/plan`). */
export function isSlashCommandPrompt(prompt: readonly PromptBlock[]): boolean {
  for (const block of prompt) {
    if (block.type !== 'text') continue
    const trimmed = block.text.trimStart()
    if (trimmed.length === 0) continue
    return trimmed.startsWith('/')
  }
  return false
}

/**
 * The prompt to send for an automatic recovery attempt, or `null` when automatic continuation is
 * unsafe (for example, an arbitrary slash command that cannot be resumed with generic text).
 */
export function recoveryPromptFor(
  original: readonly PromptBlock[],
  hadProgress: boolean,
  isCompact: boolean,
): readonly PromptBlock[] | null {
  if (!isSlashCommandPrompt(original)) return AGY_RECOVERY_CONTINUE_PROMPT
  if (isCompact && !hadProgress) return original
  return null
}

/** Waits `ms` milliseconds unless `signal` aborts first; returns `false` on abort. */
export function waitForRetryDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
