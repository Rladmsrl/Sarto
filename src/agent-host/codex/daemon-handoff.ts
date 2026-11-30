// Releases an orphaned thread held only by Codex's shared background app-server daemon, so Sarto's
// own `codex app-server` can resume it with Sarto's MCP servers, folder trust and environment.
// Codex's control socket speaks JSON-RPC over WebSocket on a Unix domain socket.

import { lstat, realpath } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import type { RequestId, ThreadLoadedListResponse, ThreadReadResponse } from './protocol'

export type DaemonHandoffResult = 'released' | 'held_by_daemon' | 'not_held_by_daemon'

export interface DaemonRpcClient {
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  notify(method: string, params?: unknown): void
  close(): void
}

export interface DaemonHandoffOptions {
  threadId: string
  env: Env
  platform: Platform
  appVersion: string
  home?: string
  timeoutMs?: number
  unloadWaitMs?: number
  pollMs?: number
  log?(level: 'warn', message: string): void
  /** Opens a client to the control socket; tests pass their own. */
  connect?(socketPath: string, timeoutMs: number): Promise<DaemonRpcClient>
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_UNLOAD_WAIT_MS = 800
const DEFAULT_POLL_MS = 50
const MAX_LOADED_PAGES = 50
const METHOD_NOT_FOUND = -32601

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Control socket path of Codex's shared background daemon for this environment; null on Windows. */
export function codexControlSocketPath(env: Env, platform: Platform, home?: string): string | null {
  if (platform === 'win32') return null
  const custom = getEnv(env, 'CODEX_HOME', platform)?.trim()
  const baseHome = home?.trim() || getEnv(env, 'HOME', platform)?.trim() || os.homedir()
  const codexHome = custom || path.join(baseHome, '.codex')
  return path.join(codexHome, 'app-server-control', 'app-server-control.sock')
}

/**
 * Verifies the control socket entry under `CODEX_HOME` and returns its resolved Unix socket path.
 * Codex commonly symlinks `app-server-control.sock` to a shorter socket path (such as
 * `/tmp/codex-daemon-<uid>/<hash>`) to stay within macOS's 104-byte `sun_path` limit, so a
 * current-user-owned symlink to a current-user-owned socket in a current-user-owned, non-world-
 * writable directory is accepted while foreign, world-writable, or non-socket targets are rejected.
 */
export async function resolveOwnedControlSocket(socketPath: string): Promise<string | null> {
  try {
    const [dirStats, entryStats] = await Promise.all([
      lstat(path.dirname(socketPath)),
      lstat(socketPath),
    ])
    if (!dirStats.isDirectory() || (dirStats.mode & 0o002) !== 0) return null
    if (!entryStats.isSocket() && !entryStats.isSymbolicLink()) return null
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid !== null && (dirStats.uid !== uid || entryStats.uid !== uid)) return null

    const resolved = await realpath(socketPath)
    const [targetDirStats, targetStats] = await Promise.all([
      lstat(path.dirname(resolved)),
      lstat(resolved),
    ])
    if (
      !targetDirStats.isDirectory() ||
      (targetDirStats.mode & 0o002) !== 0 ||
      !targetStats.isSocket()
    ) {
      return null
    }
    if (uid !== null && (targetDirStats.uid !== uid || targetStats.uid !== uid)) return null
    return resolved
  } catch {
    return null
  }
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

/** Opens a short-lived WebSocket JSON-RPC client over a Unix domain socket. */
export function connectDaemonSocket(
  socketPath: string,
  timeoutMs: number,
): Promise<DaemonRpcClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://localhost/', {
      // `createConnection` avoids URL encoding issues when CODEX_HOME contains spaces or `#`.
      createConnection: () => net.createConnection(socketPath),
    })
    const pending = new Map<RequestId, PendingRequest>()
    let nextId = 1
    let settled = false
    let closed = false

    const failPending = (error: Error): void => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
      pending.clear()
    }

    const close = (): void => {
      if (closed) return
      closed = true
      failPending(new Error('Codex daemon control connection closed'))
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate()
        }
      } catch {
        // Already closed.
      }
    }

    const openTimer = setTimeout(() => {
      if (settled) return
      settled = true
      close()
      reject(new Error('Timed out connecting to Codex daemon control socket'))
    }, timeoutMs)

    const client: DaemonRpcClient = {
      request<T>(method: string, params?: unknown, requestTimeoutMs = timeoutMs): Promise<T> {
        if (closed || ws.readyState !== WebSocket.OPEN) {
          return Promise.reject(new Error('Codex daemon control connection is closed'))
        }
        if (requestTimeoutMs <= 0) {
          return Promise.reject(new Error(`Timed out waiting for Codex daemon ${method}`))
        }
        const id = nextId++
        return new Promise<T>((res, rej) => {
          const timer = setTimeout(() => {
            if (!pending.delete(id)) return
            rej(new Error(`Timed out waiting for Codex daemon ${method}`))
          }, requestTimeoutMs)
          pending.set(id, {
            resolve: res as (value: unknown) => void,
            reject: rej,
            timer,
          })
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params === undefined ? {} : { params }),
          })
          ws.send(payload, (error) => {
            if (!error) return
            const entry = pending.get(id)
            if (!entry) return
            clearTimeout(entry.timer)
            pending.delete(id)
            entry.reject(error)
          })
        })
      },
      notify(method: string, params?: unknown): void {
        if (closed || ws.readyState !== WebSocket.OPEN) return
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method,
            ...(params === undefined ? {} : { params }),
          }),
          () => {},
        )
      },
      close,
    }

    ws.once('open', () => {
      if (settled) {
        close()
        return
      }
      settled = true
      clearTimeout(openTimer)
      resolve(client)
    })

    ws.on('message', (raw) => {
      let message: Record<string, unknown>
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString('utf8')
                : Buffer.from(raw).toString('utf8')
        const parsed = JSON.parse(text) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch {
        return
      }
      const id = message.id as RequestId | undefined
      if (id !== undefined && typeof message.method === 'string') {
        // Never approve any unexpected server request on a probe connection.
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: METHOD_NOT_FOUND, message: `Unsupported method: ${message.method}` },
          }),
          () => {},
        )
        return
      }
      if (id === undefined) return
      const entry = pending.get(id)
      if (!entry) return
      clearTimeout(entry.timer)
      pending.delete(id)
      if (message.error && typeof message.error === 'object') {
        const err = message.error as { message?: unknown }
        entry.reject(new Error(typeof err.message === 'string' ? err.message : 'RPC error'))
      } else {
        entry.resolve(message.result)
      }
    })

    ws.once('error', (error) => {
      clearTimeout(openTimer)
      if (!settled) {
        settled = true
        close()
        reject(error)
        return
      }
      close()
    })

    ws.once('close', () => {
      clearTimeout(openTimer)
      if (!settled) {
        settled = true
        reject(new Error('Codex daemon control socket closed before opening'))
      }
      close()
    })
  })
}

async function isThreadLoaded(
  call: <T>(method: string, params?: unknown) => Promise<T>,
  threadId: string,
): Promise<boolean> {
  let cursor: string | null = null
  const seen = new Set<string>()
  for (let page = 0; page < MAX_LOADED_PAGES; page++) {
    const response: ThreadLoadedListResponse = await call<ThreadLoadedListResponse>(
      'thread/loaded/list',
      { ...(cursor ? { cursor } : {}) },
    )
    if (Array.isArray(response?.data) && response.data.includes(threadId)) return true
    cursor = response?.nextCursor ?? null
    if (!cursor || seen.has(cursor)) return false
    seen.add(cursor)
  }
  return false
}

/**
 * Checks whether Codex's shared background daemon holds `threadId`. If the thread is idle and has no
 * other live subscribers (only the daemon's unload delay holds the writer lock), requests immediate
 * unload via `thread/resume` (`thread_unload_delay_secs: 0`) + `thread/unsubscribe` so Sarto's own
 * standalone `codex app-server` can take over cleanly.
 */
export async function releaseOrphanDaemonThread(
  options: DaemonHandoffOptions,
): Promise<DaemonHandoffResult> {
  const socketPath = codexControlSocketPath(options.env, options.platform, options.home)
  if (!socketPath) return 'not_held_by_daemon'
  const resolvedSocket = options.connect ? socketPath : await resolveOwnedControlSocket(socketPath)
  if (!resolvedSocket) return 'not_held_by_daemon'

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const unloadWaitMs = options.unloadWaitMs ?? DEFAULT_UNLOAD_WAIT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const deadline = Date.now() + timeoutMs
  const connect = options.connect ?? connectDaemonSocket

  let client: DaemonRpcClient
  try {
    const connectMs = deadline - Date.now()
    if (connectMs <= 0) return 'not_held_by_daemon'
    client = await connect(resolvedSocket, connectMs)
  } catch {
    return 'not_held_by_daemon'
  }

  const call = async <T>(method: string, params?: unknown): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error(`Timed out waiting for Codex daemon ${method}`)
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        client.request<T>(method, params, left),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out waiting for Codex daemon ${method}`)),
            left,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  let confirmedInDaemon = false
  try {
    await call('initialize', {
      clientInfo: { name: 'Sarto', title: 'Sarto', version: options.appVersion || '0.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    client.notify('initialized')

    if (!(await isThreadLoaded(call, options.threadId))) return 'not_held_by_daemon'
    confirmedInDaemon = true

    const read = await call<ThreadReadResponse>('thread/read', {
      threadId: options.threadId,
      includeTurns: false,
    })
    const statusType = read?.thread?.status?.type
    if (statusType === 'notLoaded') return 'released'
    if (statusType !== 'idle' && statusType !== 'systemError') return 'held_by_daemon'

    let subscribed = false
    try {
      await call('thread/resume', {
        threadId: options.threadId,
        config: { thread_unload_delay_secs: 0 },
        excludeTurns: true,
      })
      subscribed = true
    } catch {
      return 'held_by_daemon'
    } finally {
      if (subscribed && deadline - Date.now() > 0) {
        await call('thread/unsubscribe', { threadId: options.threadId }).catch(() => {})
      }
    }

    const unloadUntil = Math.min(deadline, Date.now() + unloadWaitMs)
    for (;;) {
      if (!(await isThreadLoaded(call, options.threadId))) return 'released'
      const remaining = unloadUntil - Date.now()
      if (remaining <= 0) return 'held_by_daemon'
      await delay(Math.min(pollMs, remaining))
    }
  } catch (error) {
    options.log?.(
      'warn',
      `Could not check Codex background server for thread ${options.threadId}: ${(error as Error).message}`,
    )
    return confirmedInDaemon ? 'held_by_daemon' : 'not_held_by_daemon'
  } finally {
    client.close()
  }
}
