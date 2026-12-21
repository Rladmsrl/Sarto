import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { Account, DEFAULT_FLUSH_TIMEOUT_MS } from './index'
import { AccountApi, type AccountFetch } from './service'
import {
  accountFile,
  readAccount,
  withAccountRefreshLock,
  writeAccount,
  type StoredAccount,
} from './store'

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (value) => Buffer.from(value, 'utf8'),
  decrypt: async (value) => ({ result: value.toString('utf8'), shouldReEncrypt: false }),
  plainText: () => true,
}

function makeAccount(
  file: string,
  fetch: AccountFetch,
  overrides: Partial<Parameters<typeof Account.load>[0]> = {},
) {
  return Account.load({
    file,
    api: new AccountApi('https://account.test', fetch, overrides.now),
    cipher: plainCipher,
    clientInfo: async () => ({
      kind: 'desktop',
      name: 'Mac',
      os: 'macOS',
      arch: 'arm64',
      version: '1.0.0',
    }),
    locale: () => 'en',
    openBrowser: async () => {},
    bringToFront: () => {},
    avatar: async () => null,
    failureText: () => 'failed',
    cloud: () => true,
    changed: () => {},
    log,
    ...overrides,
  })
}

async function seedAccount(file: string, token = 'refresh-1', id = 'acc-1'): Promise<void> {
  await writeAccount(file, {
    profile: { id, email: `${id}@example.com`, name: 'User', avatarUrl: null },
    token,
    encrypted: false,
    plainText: true,
  })
}

function tokenResponse(access: string, refresh: string, expiresIn = 3600): Response {
  return Response.json({
    access_token: access,
    refresh_token: refresh,
    expires_in: expiresIn,
  })
}

function refreshTokenFrom(init: RequestInit): string | null {
  return new URLSearchParams(String(init.body)).get('refresh_token')
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-account-refresh-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('Account refresh locking, retry, persistence, and flush safety', () => {
  it('re-reads a refresh token rotated on disk before refreshing (#6041)', async () => {
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    const seenTokens: string[] = []
    const account = await makeAccount(file, async (_url, init) => {
      const token = refreshTokenFrom(init)!
      seenTokens.push(token)
      return tokenResponse('access-2', 'refresh-3')
    })

    // Another local process rotated the token on disk before this Account refreshes.
    await seedAccount(file, 'refresh-2')
    const res = await account.currentToken()
    expect(res?.token).toBe('access-2')
    expect(seenTokens).toEqual(['refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('serializes concurrent refreshes across two Account instances sharing the same file (#6041)', async () => {
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const seenTokens: string[] = []
    let calls = 0

    const sharedFetch: AccountFetch = async (_url, init) => {
      const token = refreshTokenFrom(init)!
      seenTokens.push(token)
      const n = ++calls
      if (n === 1) {
        firstEntered.resolve()
        await releaseFirst.promise
        return tokenResponse('access-1', 'refresh-2')
      }
      return tokenResponse('access-2', 'refresh-3')
    }

    const a = await makeAccount(file, sharedFetch)
    const b = await makeAccount(file, sharedFetch)

    const p1 = a.currentToken()
    await firstEntered.promise
    const p2 = b.currentToken()
    releaseFirst.resolve()

    expect((await p1)?.token).toBe('access-1')
    expect((await p2)?.token).toBe('access-2')
    expect(seenTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('aborts stale retry backoff across a wall-clock jump without re-sending the timed-out token (#6041)', async () => {
    vi.useFakeTimers()
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    let now = 100_000
    let attempts = 0
    const firstAttempt = Promise.withResolvers<void>()
    const account = await makeAccount(
      file,
      async () => {
        attempts++
        firstAttempt.resolve()
        throw new Error('network timeout')
      },
      {
        now: () => now,
        refreshRetryDelaysMs: [2_000, 5_000],
        refreshRetryWindowMs: 30_000,
      },
    )

    const pending = account.currentToken()
    await firstAttempt.promise
    await Promise.resolve()
    expect(attempts).toBe(1)

    // Wall clock jumps past the 30s grace window during backoff.
    now += 40_000
    account.onResume(40_000)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await pending).toBeNull()
    expect(attempts).toBe(1)
  })

  it('joins an active forced refresh instead of returning the refused access token to concurrent callers (#6041)', async () => {
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    const secondEntered = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    let calls = 0

    const account = await makeAccount(file, async () => {
      calls++
      if (calls === 1) return tokenResponse('access-1', 'refresh-2')
      secondEntered.resolve()
      await releaseSecond.promise
      return tokenResponse('access-2', 'refresh-3')
    })

    expect((await account.currentToken())?.token).toBe('access-1')

    const forced = account.currentToken('access-1')
    await secondEntered.promise
    // Concurrent caller asking for any valid token joins the active forced refresh.
    const concurrent = account.currentToken()
    releaseSecond.resolve()

    expect((await forced)?.token).toBe('access-2')
    expect((await concurrent)?.token).toBe('access-2')
    expect(calls).toBe(2)
  })

  it('retains rotated tokens in memory on write failure and flushes on retry and shutdown (#8095)', async () => {
    vi.useFakeTimers()
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    let now = 1_000_000
    let failWrites = true
    const seenTokens: string[] = []
    let seq = 1

    const account = await makeAccount(
      file,
      async (_url, init) => {
        seenTokens.push(refreshTokenFrom(init)!)
        seq++
        return tokenResponse(`access-${seq}`, `refresh-${seq}`, 120)
      },
      {
        now: () => now,
        persistRetryDelaysMs: [0],
        pendingPersistRetryDelaysMs: [500],
        writeAccount: async (target, stored) => {
          if (failWrites) throw new Error('ENOSPC')
          await writeAccount(target, stored)
        },
      },
    )

    // First refresh rotates refresh-1 -> refresh-2, but disk write fails.
    expect((await account.currentToken())?.token).toBe('access-2')
    expect(seenTokens).toEqual(['refresh-1'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // reload() while disk still has refresh-1 must NOT revert to consumed refresh-1.
    await account.reload()

    // Next refresh after expiry must spend refresh-2 from memory, never consumed refresh-1!
    now += 10 * 60_000
    expect((await account.currentToken())?.token).toBe('access-3')
    expect(seenTokens).toEqual(['refresh-1', 'refresh-2'])

    // Once disk recovers, shutdown flush() persists refresh-3.
    failWrites = false
    account.stop()
    await account.flush()
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('retains unsealed rotated token on transient cipher failure and revokes/flushes when recovered (#8095)', async () => {
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    let failEncrypt = true
    const revoked: string[] = []
    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (value) => {
        if (failEncrypt) throw new Error('Keychain locked')
        return Buffer.from(`enc:${value}`, 'utf8')
      },
      decrypt: async (value) => ({
        result: value.toString('utf8').replace(/^enc:/, ''),
        shouldReEncrypt: false,
      }),
      plainText: () => false,
    }

    const account = await makeAccount(
      file,
      async (url, init) => {
        if (url.endsWith('/api/oauth/revoke')) {
          revoked.push(new URLSearchParams(String(init.body)).get('token') ?? '')
          return new Response('', { status: 200 })
        }
        return tokenResponse('access-2', 'refresh-2')
      },
      { cipher: flakyCipher, pendingPersistRetryDelaysMs: [] },
    )

    expect((await account.currentToken())?.token).toBe('access-2')
    // Disk still holds refresh-1 because encrypt failed; signOut must revoke refresh-2!
    await account.signOut()
    expect(revoked).toEqual(['refresh-2'])

    // Re-seed and verify flush seals & writes once cipher recovers.
    await seedAccount(file, 'refresh-1')
    const account2 = await makeAccount(file, async () => tokenResponse('access-2', 'refresh-2'), {
      cipher: flakyCipher,
      pendingPersistRetryDelaysMs: [],
    })
    expect((await account2.currentToken())?.token).toBe('access-2')
    failEncrypt = false
    await account2.flush()
    const onDisk = await readAccount(file, () => {})
    expect(onDisk?.encrypted).toBe(true)
    expect(Buffer.from(onDisk!.token, 'base64').toString('utf8')).toBe('enc:refresh-2')
  })

  it('waits past 3s in default flush() for an in-flight refresh and refuses new refreshes after stop() (#8137)', async () => {
    vi.useFakeTimers()
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    const started = Promise.withResolvers<void>()
    const finishHttp = Promise.withResolvers<Response>()
    let httpCalls = 0

    const account = await makeAccount(
      file,
      async () => {
        httpCalls++
        started.resolve()
        return finishHttp.promise
      },
      { refreshTimeoutMs: 15_000 },
    )

    const refreshing = account.currentToken()
    await started.promise

    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    // Advance past DEFAULT_FLUSH_TIMEOUT_MS (3s) — flush must still be waiting on the in-flight HTTP refresh.
    await vi.advanceTimersByTimeAsync(DEFAULT_FLUSH_TIMEOUT_MS + 1_000)
    expect(flushed).toBe(false)

    // Complete HTTP refresh at 4s -> rotated token is persisted and flush resolves!
    finishHttp.resolve(tokenResponse('access-2', 'refresh-2'))
    await flushPromise
    expect(flushed).toBe(true)
    expect((await refreshing)?.token).toBe('access-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    // After stop(), no new HTTP refresh is dispatched.
    expect(await account.currentToken('access-2')).toBeNull()
    expect(httpCalls).toBe(1)
  })

  it('bounds a hanging in-flight refresh in default flush() to remaining refreshTimeoutMs + 3s (#8137)', async () => {
    vi.useFakeTimers()
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    let now = 10_000
    const started = Promise.withResolvers<void>()

    const account = await makeAccount(
      file,
      async () => {
        started.resolve()
        return new Promise<Response>(() => {})
      },
      { now: () => now, refreshTimeoutMs: 10_000 },
    )

    void account.currentToken()
    await started.promise

    // 4s already elapsed while waiting on HTTP -> remaining budget = (10_000 - 4_000) + 3_000 = 9_000ms.
    now += 4_000
    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    await vi.advanceTimersByTimeAsync(8_500)
    expect(flushed).toBe(false)
    await vi.advanceTimersByTimeAsync(600)
    await flushPromise
    expect(flushed).toBe(true)
  })

  it('does not clobber a newer token written externally while persisting profile or pending rotation', async () => {
    const file = accountFile(dir)
    await seedAccount(file, 'refresh-1')
    let failWrites = true

    const account = await makeAccount(file, async () => tokenResponse('access-2', 'refresh-2'), {
      persistRetryDelaysMs: [],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (target: string, stored: StoredAccount) => {
        if (failWrites) throw new Error('EIO')
        await writeAccount(target, stored)
      },
    })

    expect((await account.currentToken())?.token).toBe('access-2')
    // Another process writes refresh-external to disk before flush runs.
    await seedAccount(file, 'refresh-external')
    failWrites = false
    await account.flush()
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-external')
  })

  it('creates and narrows the account parent directory to 0o700 for both writeAccount and refresh lock', async () => {
    if (process.platform === 'win32') return

    // 1. Fresh directory created via withAccountRefreshLock before writeAccount.
    const lockDir = path.join(dir, 'fresh-lock')
    const lockFile = accountFile(lockDir)
    await withAccountRefreshLock(lockFile, async () => {
      expect((await stat(path.dirname(lockFile))).mode & 0o777).toBe(0o700)
      expect((await stat(`${lockFile}.refresh.lock`)).mode & 0o777).toBe(0o600)
    })

    // 2. Fresh directory created via writeAccount.
    const writeDir = path.join(dir, 'fresh-write')
    const writeFileTarget = accountFile(writeDir)
    await seedAccount(writeFileTarget, 'refresh-1')
    expect((await stat(path.dirname(writeFileTarget))).mode & 0o777).toBe(0o700)
    expect((await stat(writeFileTarget)).mode & 0o777).toBe(0o600)

    // 3. Existing overly permissive 0o755 directory is narrowed to 0o700.
    const looseDir = path.join(dir, 'loose')
    const looseFile = accountFile(looseDir)
    await mkdir(path.dirname(looseFile), { recursive: true, mode: 0o755 })
    await chmod(path.dirname(looseFile), 0o755)
    await withAccountRefreshLock(looseFile, async () => {})
    expect((await stat(path.dirname(looseFile))).mode & 0o777).toBe(0o700)

    await chmod(path.dirname(looseFile), 0o755)
    await seedAccount(looseFile, 'refresh-2')
    expect((await stat(path.dirname(looseFile))).mode & 0o777).toBe(0o700)
  })
})
