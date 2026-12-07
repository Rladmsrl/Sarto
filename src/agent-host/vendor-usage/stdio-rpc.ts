import { spawn, type ChildProcess } from 'node:child_process'
import type { Platform } from '@shared/platform'
import { needsShell } from '../find-command'
import { t } from '../i18n'
import { quoteCmd } from '../quote'

const MAX_STDOUT_BUFFER_BYTES = 1024 * 1024
/** Cap on stderr diagnostic capture per short-lived connection (bytes). */
const MAX_STDERR_BYTES = 4 * 1024
const KILL_GRACE_MS = 2_000

/** Sends SIGTERM to a running child and escalates to SIGKILL if it ignores termination. */
export function terminateChild(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGKILL')
    } catch {
      // Already gone.
    }
  }, graceMs)
  killTimer.unref?.()
  child.once('exit', () => clearTimeout(killTimer))
  if (child.exitCode !== null || child.signalCode !== null) clearTimeout(killTimer)
}

export interface StdioRpcCall {
  method: string
  params?: unknown
  /** Fallback method called when the server responds with -32601 / Method not found. */
  fallbackOnMethodNotFound?: { method: string; params?: unknown }
  /** When true, a JSON-RPC error records a failed slot instead of aborting the batch. */
  optional?: boolean
}

export type StdioRpcStepResult =
  { ok: true; result: unknown } | { ok: false; error: { code?: number; message: string } }

export interface StdioRpcBatchResult {
  results: StdioRpcStepResult[]
  stderr: string
}

export class StdioRpcError extends Error {
  readonly code?: number
  readonly stderr: string

  constructor(message: string, options?: { code?: number; stderr?: string }) {
    super(message)
    this.name = 'StdioRpcError'
    this.code = options?.code
    this.stderr = options?.stderr ?? ''
  }
}

function isMethodNotFound(error: { code?: number; message?: string }): boolean {
  if (error.code === -32601) return true
  const message = error.message ?? ''
  return /\bmethod not found\b|unhandled method/i.test(message)
}

/**
 * Resolves spawn arguments for a short-lived stdio JSON-RPC child, quoting `.cmd`/`.bat`
 * launches into one `cmd.exe` line on Windows so paths with spaces work without Node DEP0190.
 */
export function stdioSpawnArguments(
  command: string,
  args: readonly string[],
  platform: Platform = process.platform,
): { file: string; args: string[]; shell: boolean } {
  if (!needsShell(command, platform)) return { file: command, args: [...args], shell: false }
  return { file: [command, ...args].map(quoteCmd).join(' '), args: [], shell: true }
}

/** Runs a sequence of Content-Length JSON-RPC requests on one short-lived child and captures stderr. */
export async function requestBatchOverStdio(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  calls: StdioRpcCall[],
  timeoutMs = 20_000,
): Promise<StdioRpcBatchResult> {
  const { file, args: spawnArgs, shell } = stdioSpawnArguments(command, args)
  const child = spawn(file, spawnArgs, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell,
  })
  // Suppress EPIPE / stream errors when the child exits before stdin flushes.
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})
  child.stderr.on('error', () => {})

  let buffer = Buffer.alloc(0)
  let stderrChunks: Buffer[] = []
  let stderrBytes = 0
  const readStderr = (): string => Buffer.concat(stderrChunks).toString('utf8').trim()

  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return
    const slice =
      stderrBytes + chunk.byteLength > MAX_STDERR_BYTES
        ? chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes)
        : chunk
    stderrChunks.push(slice)
    stderrBytes += slice.byteLength
  })

  const results: StdioRpcStepResult[] = []
  let next = 0
  let requestId = 0
  let currentCall: StdioRpcCall | null = null
  let fallbackUsed = false
  let done = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const batch = new Promise<StdioRpcBatchResult>((resolve, reject) => {
    const fail = (error: Error): void => {
      if (done) return
      done = true
      buffer = Buffer.alloc(0)
      reject(error)
    }

    const writeRequest = (method: string, params: unknown): void => {
      requestId += 1
      const body = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method,
          params: params ?? {},
        }),
      )
      child.stdin.write(`Content-Length: ${body.byteLength}\r\n\r\n`)
      child.stdin.write(body)
    }

    const sendNext = (): void => {
      if (next >= calls.length) {
        done = true
        resolve({ results, stderr: readStderr() })
        return
      }
      currentCall = calls[next++]!
      fallbackUsed = false
      writeRequest(currentCall.method, currentCall.params)
    }

    const parse = (): void => {
      while (!done) {
        const boundary = buffer.indexOf('\r\n\r\n')
        if (boundary < 0) return
        const header = buffer.subarray(0, boundary).toString('ascii')
        const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1])
        if (!Number.isFinite(length) || length < 0 || length > MAX_STDOUT_BUFFER_BYTES) {
          return fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
        }
        if (buffer.length < boundary + 4 + length) return
        const parsed: unknown = JSON.parse(
          buffer.subarray(boundary + 4, boundary + 4 + length).toString('utf8'),
        )
        buffer = buffer.subarray(boundary + 4 + length)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const message = parsed as {
          id?: number
          result?: unknown
          error?: { code?: number; message?: string }
        }
        if (message.id !== requestId) continue
        if (message.error) {
          if (
            currentCall?.fallbackOnMethodNotFound &&
            !fallbackUsed &&
            isMethodNotFound(message.error)
          ) {
            fallbackUsed = true
            writeRequest(
              currentCall.fallbackOnMethodNotFound.method,
              currentCall.fallbackOnMethodNotFound.params,
            )
            continue
          }
          const messageText = message.error.message ?? t('usageRead.rpc.failed')
          if (currentCall?.optional) {
            results.push({
              ok: false,
              error: { code: message.error.code, message: messageText },
            })
            sendNext()
            continue
          }
          return fail(
            new StdioRpcError(messageText, { code: message.error.code, stderr: readStderr() }),
          )
        }
        results.push({ ok: true, result: message.result })
        sendNext()
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return
      if (buffer.length + chunk.length > MAX_STDOUT_BUFFER_BYTES) {
        return fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
      }
      buffer = Buffer.concat([buffer, chunk])
      try {
        parse()
      } catch (error) {
        fail(
          error instanceof StdioRpcError
            ? error
            : new StdioRpcError(error instanceof Error ? error.message : String(error), {
                stderr: readStderr(),
              }),
        )
      }
    })
    child.once('error', (error) => fail(error))
    child.once('exit', (code) => {
      if (!done) {
        fail(
          new StdioRpcError(t('usageRead.rpc.exited', { code: String(code) }), {
            stderr: readStderr(),
          }),
        )
      }
    })
    timer = setTimeout(
      () => fail(new StdioRpcError(t('usageRead.rpc.timedOut'), { stderr: readStderr() })),
      timeoutMs,
    )
    sendNext()
  })

  try {
    return await batch
  } finally {
    if (timer) clearTimeout(timer)
    child.stdin.end()
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    terminateChild(child)
    stderrChunks = []
  }
}

/** Runs one short-lived Content-Length JSON-RPC server request batch and returns the last result. */
export async function requestOverStdio(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  calls: StdioRpcCall[],
  timeoutMs = 20_000,
): Promise<unknown> {
  const { results, stderr } = await requestBatchOverStdio(command, args, env, calls, timeoutMs)
  const last = results[results.length - 1]
  if (!last) return undefined
  if (!last.ok) throw new StdioRpcError(last.error.message, { code: last.error.code, stderr })
  return last.result
}
