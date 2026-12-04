// The session router as a process: each session gets an adapter process of its own, started where
// and with what the session asks.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'

const ROUTER = path.resolve('src/agent-host/session-router/router.ts')

// An adapter that answers with what it was sent, its arguments and where it started; with
// \`--help\` it prints \`AGENT_HELP\` and exits.
const CHILD = `
import { createInterface } from 'node:readline'
if (process.argv.includes('--help')) {
  process.stdout.write(process.env.AGENT_HELP ?? '')
  process.exit(0)
}
let initParams = null
const where = () => ({
  cwd: process.cwd(),
  electron: process.env.ELECTRON_RUN_AS_NODE ?? null,
  pid: process.pid,
  initParams,
})
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') initParams = message.params
  const seen = { params: message.params, args: process.argv.slice(2), ...where() }
  const result =
    message.method === 'session/new'
      ? { sessionId: 'session-' + process.pid, _meta: seen }
      : message.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {}, _meta: seen }
        : { _meta: seen }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
})
`

interface Seen {
  params: Record<string, unknown>
  args: string[]
  cwd: string
  electron: string | null
  pid: number
  initParams: Record<string, unknown> | null
}

const dirs: string[] = []
const routers: ChildProcess[] = []

afterEach(async () => {
  for (const router of routers.splice(0)) {
    router.stdin?.end()
    if (router.exitCode === null) await new Promise((resolve) => router.once('exit', resolve))
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForExit(pid: number, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Process ${pid} did not exit within ${ms} ms`)
}

async function startRouter(
  options: {
    folderPerSession?: boolean
    sessionFlag?: string
    help?: string
    controlIdleMs?: number
  } = {},
) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-')))
  dirs.push(dir)
  const child = path.join(dir, 'adapter.mjs')
  await writeFile(child, CHILD)
  // A copy of the runtime under another name stands for a program of another kind.
  const program = path.join(dir, 'program')
  await writeFile(program, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 })
  const words = options.folderPerSession
    ? ['--folder-per-session', program, child]
    : [process.execPath, child]
  if (options.sessionFlag) words.unshift(`--session-flag=${options.sessionFlag}`)
  if (options.controlIdleMs !== undefined) {
    words.unshift(`--control-idle-ms=${options.controlIdleMs}`)
  }
  const router = spawn(process.execPath, [ROUTER, ...words], {
    cwd: dir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      AGENT_HELP: options.help ?? '',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  routers.push(router)
  const waiting = new Map<number, (result: { _meta: Seen }) => void>()
  createInterface({ input: router.stdout! }).on('line', (line) => {
    const message = JSON.parse(line) as {
      id?: number
      result?: { _meta: Seen }
      error?: { message: string }
    }
    if (message.error) {
      waiting.get(message.id!)?.({ _meta: { error: message.error } } as never)
      return
    }
    if (message.id === undefined) return
    waiting.get(message.id)?.(message.result ?? { _meta: { error: message.error } as never })
  })
  let next = 1
  const request = (method: string, params: unknown) =>
    new Promise<{ sessionId?: string; _meta: Seen }>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return { request, dir }
}

describe('the session router', () => {
  it.skipIf(process.platform === 'win32')(
    "starts each session's process in its folder, for new, load and resume",
    async () => {
      const { request, dir } = await startRouter({ folderPerSession: true })
      const control = await request('initialize', { protocolVersion: 1 })
      expect(control._meta.cwd).toBe(dir)
      const first = path.join(dir, 'first')
      const second = path.join(dir, 'second')
      await mkdir(first)
      await mkdir(second)

      const opened = await request('session/new', { cwd: first, mcpServers: [] })
      expect(opened._meta.cwd).toBe(first)
      // The runtime's switch to Node.js is not passed on to a program of another kind.
      expect(opened._meta.electron).toBeNull()
      const later = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
      expect(later._meta.cwd).toBe(first)

      const loaded = await request('session/load', { sessionId: 'a', cwd: second, mcpServers: [] })
      expect(loaded._meta.cwd).toBe(second)
      const resumed = await request('session/resume', { sessionId: 'b', cwd: second })
      expect(resumed._meta.cwd).toBe(second)
      expect(resumed._meta.params).toEqual({ sessionId: 'b', cwd: second })
      const afterResume = await request('session/prompt', { sessionId: 'b', prompt: [] })
      expect(afterResume._meta.cwd).toBe(second)

      const missing = await request('session/new', {
        cwd: path.join(dir, 'gone'),
        mcpServers: [],
      })
      expect(missing.sessionId).toBeUndefined()
      // The failed request ended nothing else.
      const still = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
      expect(still._meta.cwd).toBe(first)
    },
  )

  it("starts a session's process with the session flag when asked, once its help lists it", async () => {
    const help = 'Usage: agent acp [flags]\n  --dangerously-skip-permissions   Auto-approve all\n'
    const { request } = await startRouter({ sessionFlag: '--dangerously-skip-permissions', help })
    const control = await request('initialize', { protocolVersion: 1 })
    expect(
      (control as unknown as { _meta: Record<string, unknown> })._meta['dev.sarto/session-flag'],
    ).toBe('--dangerously-skip-permissions')
    expect(control._meta.args).not.toContain('--dangerously-skip-permissions')

    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    expect(opened._meta.args).not.toContain('--dangerously-skip-permissions')
    const sessionId = opened.sessionId!

    const flagged = await request('session/resume', {
      sessionId,
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'dev.sarto/session-flag': true, other: 1 },
    })
    expect(flagged._meta.args).toContain('--dangerously-skip-permissions')
    expect(flagged._meta.params).toEqual({
      sessionId,
      cwd: '/repo',
      mcpServers: [],
      _meta: { other: 1 },
    })
    const prompt = await request('session/prompt', { sessionId, prompt: [] })
    expect(prompt._meta.args).toContain('--dangerously-skip-permissions')

    const plain = await request('session/resume', { sessionId, cwd: '/repo', mcpServers: [] })
    expect(plain._meta.args).not.toContain('--dangerously-skip-permissions')
  })

  it('refuses the session flag when its help does not list it or it was given none', async () => {
    const unlisted = await startRouter({
      sessionFlag: '--dangerously-skip-permissions',
      help: 'Usage: agent acp\n  --dangerously-skip-permissions-later   Something else\n',
    })
    const control = await unlisted.request('initialize', { protocolVersion: 1 })
    expect(
      (control as unknown as { _meta: Record<string, unknown> })._meta['dev.sarto/session-flag'],
    ).toBe(undefined)
    const refused = await unlisted.request('session/resume', {
      sessionId: 'a',
      cwd: '/repo',
      _meta: { 'dev.sarto/session-flag': true },
    })
    expect((refused._meta as unknown as { error?: unknown }).error).toBeDefined()

    const none = await startRouter()
    await none.request('initialize', { protocolVersion: 1 })
    const alsoRefused = await none.request('session/new', {
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'dev.sarto/session-flag': true },
    })
    expect((alsoRefused._meta as unknown as { error?: unknown }).error).toBeDefined()
    expect(alsoRefused.sessionId).toBeUndefined()
  })

  it("loads a sub-agent in its parent's process, which keeps it until the parent goes", async () => {
    const { request } = await startRouter()
    await request('initialize', { protocolVersion: 1 })
    const parent = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const other = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const parentId = parent.sessionId!
    const asParent = { _meta: { 'dev.sarto/parent-session': parentId, other: 1 } }

    const loaded = await request('session/load', {
      sessionId: 'child',
      cwd: '/repo',
      mcpServers: [],
      ...asParent,
    })
    expect(loaded._meta.pid).toBe(parent._meta.pid)
    expect(loaded._meta.params).toEqual({
      sessionId: 'child',
      cwd: '/repo',
      mcpServers: [],
      _meta: { other: 1 },
    })
    const prompted = await request('session/prompt', { sessionId: 'child', prompt: [] })
    expect(prompted._meta.pid).toBe(parent._meta.pid)
    // A sub-agent of the sub-agent lives in the same process.
    const nested = await request('session/load', {
      sessionId: 'grandchild',
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'dev.sarto/parent-session': 'child' },
    })
    expect(nested._meta.pid).toBe(parent._meta.pid)

    // Closing the sub-agent leaves the parent's process running.
    await request('session/close', { sessionId: 'child' })
    const still = await request('session/prompt', { sessionId: parentId, prompt: [] })
    expect(still._meta.pid).toBe(parent._meta.pid)
    const gone = await request('session/prompt', { sessionId: 'child', prompt: [] })
    expect((gone._meta as unknown as { error?: unknown }).error).toBeDefined()

    // The parent's process going takes its sub-agents with it, and leaves the other session's.
    await request('session/close', { sessionId: parentId })
    const orphan = await request('session/prompt', { sessionId: 'grandchild', prompt: [] })
    expect((orphan._meta as unknown as { error?: unknown }).error).toBeDefined()
    const unrelated = await request('session/prompt', { sessionId: other.sessionId, prompt: [] })
    expect(unrelated._meta.pid).toBe(other._meta.pid)

    const unknown = await request('session/load', {
      sessionId: 'lost',
      cwd: '/repo',
      mcpServers: [],
      _meta: { 'dev.sarto/parent-session': 'nobody' },
    })
    expect((unknown._meta as unknown as { error?: unknown }).error).toBeDefined()
  })

  it('keeps the runtime switch for a child that is the runtime itself', async () => {
    const { request } = await startRouter()
    await request('initialize', { protocolVersion: 1 })
    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    expect(opened._meta.electron).toBe('1')
  })

  it("passes on a crashed child's last stderr and exits with its non-zero code", async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-crash-')))
    dirs.push(dir)
    const crashingChild = path.join(dir, 'crash.mjs')
    await writeFile(
      crashingChild,
      `
import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 's-crash' } }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    process.stderr.write('Error: ENOSPC: no space left on device, write\\n')
    process.exit(42)
  }
})
`,
    )
    const router = spawn(process.execPath, [ROUTER, process.execPath, crashingChild], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    routers.push(router)
    let stderr = ''
    router.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const exited = new Promise<number | null>((resolve) =>
      router.once('exit', (code) => resolve(code)),
    )
    const waiting = new Map<number, () => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line) as { id?: number }
      if (msg.id !== undefined) waiting.get(msg.id)?.()
    })
    const send = (id: number, method: string, params: unknown) =>
      new Promise<void>((resolve) => {
        waiting.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    await send(1, 'initialize', { protocolVersion: 1 })
    await send(2, 'session/new', { cwd: dir, mcpServers: [] })
    router.stdin!.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's-crash', prompt: [] } })}\n`,
    )
    const code = await exited
    expect(code).toBe(42)
    expect(stderr).toContain('ENOSPC: no space left on device')
  })

  it.skipIf(process.platform === 'win32')(
    'flushes the signal notice to piped stderr before exiting when a child is killed by a signal',
    async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-signal-')))
      dirs.push(dir)
      const killedChild = path.join(dir, 'signal.mjs')
      await writeFile(
        killedChild,
        `
import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 's-sig' } }) + '\\n')
    return
  }
  if (message.method === 'session/prompt') {
    process.kill(process.pid, 'SIGKILL')
  }
})
`,
      )
      const router = spawn(process.execPath, [ROUTER, process.execPath, killedChild], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      routers.push(router)
      let stderr = ''
      const stderrClosed = new Promise<void>((resolve) => {
        router.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk
        })
        router.stderr?.once('end', resolve)
      })
      const exited = new Promise<number | null>((resolve) =>
        router.once('exit', (code) => resolve(code)),
      )
      const waiting = new Map<number, () => void>()
      createInterface({ input: router.stdout! }).on('line', (line) => {
        const msg = JSON.parse(line) as { id?: number }
        if (msg.id !== undefined) waiting.get(msg.id)?.()
      })
      const send = (id: number, method: string, params: unknown) =>
        new Promise<void>((resolve) => {
          waiting.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        })
      await send(1, 'initialize', { protocolVersion: 1 })
      await send(2, 'session/new', { cwd: dir, mcpServers: [] })
      router.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's-sig', prompt: [] } })}\n`,
      )
      const [code] = await Promise.all([exited, stderrClosed])
      expect(code).toBe(1)
      expect(stderr).toContain('session-router: process stopped by SIGKILL')
    },
  )

  it('ends an idle control process and starts one initialized one on demand', async () => {
    const { request } = await startRouter({ controlIdleMs: 80 })
    const initParams = { protocolVersion: 1, clientInfo: { name: 'test', version: '1.0' } }
    const init = await request('initialize', initParams)
    const firstControl = init._meta.pid

    const opened = await request('session/new', { cwd: '/repo', mcpServers: [] })
    const sessionPid = opened._meta.pid
    expect(sessionPid).not.toBe(firstControl)

    // The idle control process exits on its own, and the session's goes on.
    await waitForExit(firstControl)
    const prompted = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
    expect(prompted._meta.pid).toBe(sessionPid)

    // Control requests that come together share one new process, initialized as the first.
    const [listed, authed, deleted] = await Promise.all([
      request('session/list', {}),
      request('auth/status', {}),
      request('session/delete', { sessionId: 'other-session' }),
    ])
    const secondControl = listed._meta.pid
    expect(secondControl).not.toBe(firstControl)
    expect(secondControl).not.toBe(sessionPid)
    expect(authed._meta.pid).toBe(secondControl)
    expect(deleted._meta.pid).toBe(secondControl)
    expect(listed._meta.initParams).toEqual(initParams)

    await waitForExit(secondControl)
    const again = await request('session/prompt', { sessionId: opened.sessionId, prompt: [] })
    expect(again._meta.pid).toBe(sessionPid)
  })

  it('keeps the control process while the host has not answered its request', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-ask-')))
    dirs.push(dir)
    const asking = path.join(dir, 'asking.mjs')
    await writeFile(
      asking,
      `
import { createInterface } from 'node:readline'
const pending = new Map()
let next = 1
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, _meta: { pid: process.pid } } })
  } else if (message.method === 'authenticate') {
    const id = next++
    pending.set(id, message.id)
    write({ id, method: 'elicitation/create', params: { url: 'https://example.test/auth' } })
  } else if (message.method === undefined && pending.has(message.id)) {
    const asked = pending.get(message.id)
    pending.delete(message.id)
    write({ id: asked, result: { ok: true, pid: process.pid, hostAnswer: message.result } })
  }
})
`,
    )
    const router = spawn(
      process.execPath,
      [ROUTER, '--control-idle-ms=60', process.execPath, asking],
      {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    )
    routers.push(router)
    const waiting = new Map<number, (message: Record<string, unknown>) => void>()
    createInterface({ input: router.stdout! }).on('line', (line) => {
      const message = JSON.parse(line) as Record<string, unknown>
      if (message.method === 'elicitation/create' && message.id !== undefined) {
        // The host answers well after the control process's idle time.
        setTimeout(() => {
          router.stdin!.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { accepted: true } })}\n`,
          )
        }, 180)
        return
      }
      if (typeof message.id === 'number') waiting.get(message.id)?.(message)
    })
    let next = 1
    const send = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++
        waiting.set(id, resolve)
        router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    const init = await send('initialize', { protocolVersion: 1 })
    const control = (init.result as { _meta: { pid: number } })._meta.pid
    const auth = await send('authenticate', { methodId: 'oauth' })
    expect(auth.error).toBeUndefined()
    expect(auth.result).toEqual({ ok: true, pid: control, hostAnswer: { accepted: true } })
    // Once the sign-in settled, the idle control process ends.
    await waitForExit(control)
  })

  it.skipIf(process.platform === 'win32')(
    'kills descendant processes on POSIX when a hung session child ignores EOF',
    async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-tree-')))
      dirs.push(dir)
      const childScript = path.join(dir, 'hung-tree-adapter.mjs')
      await writeFile(
        childScript,
        `
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

let grandchild = null
const keepAlive = setInterval(() => {}, 60_000)
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      stdio: 'ignore',
    })
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 'hung-1', pid: process.pid, grandchildPid: grandchild.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'session/delete') {
    clearInterval(keepAlive)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
})
`,
      )
      const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      routers.push(router)
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
      createInterface({ input: router.stdout! }).on('line', (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') {
          const fn = waiters.get(msg.id)
          if (fn) {
            waiters.delete(msg.id)
            fn(msg)
          }
        }
      })
      let next = 1
      const send = (method: string, params: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const id = next++
          waiters.set(id, resolve)
          router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        })

      await send('initialize', { protocolVersion: 1 })
      const opened = await send('session/new', { cwd: dir, mcpServers: [] })
      const { pid, grandchildPid } = opened.result as { pid: number; grandchildPid: number }
      expect(pid).toBeGreaterThan(0)
      expect(grandchildPid).toBeGreaterThan(0)

      const deleted = await send('session/delete', { sessionId: 'hung-1' })
      expect(deleted.error).toBeUndefined()

      const isAlive = (targetPid: number): boolean => {
        try {
          process.kill(targetPid, 0)
          return true
        } catch {
          return false
        }
      }
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline && (isAlive(pid) || isAlive(grandchildPid))) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      try {
        expect(isAlive(pid)).toBe(false)
        expect(isAlive(grandchildPid)).toBe(false)
      } finally {
        for (const leftover of [grandchildPid, pid]) {
          try {
            process.kill(leftover, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
    },
    15_000,
  )

  it.skipIf(process.platform === 'win32')(
    'waits for killChild tree cleanup before exiting on stdin EOF timeout and sibling crash',
    async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sarto-router-stop-')))
      dirs.push(dir)
      const childScript = path.join(dir, 'stop-tree-adapter.mjs')
      await writeFile(
        childScript,
        `
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const keepAlive = setInterval(() => {}, 60_000)
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n')
    return
  }
  if (message.method === 'session/new') {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      stdio: 'ignore',
    })
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { sessionId: 's-' + process.pid, pid: process.pid, grandchildPid: grandchild.pid },
    }) + '\\n')
    return
  }
  if (message.method === 'crash') {
    clearInterval(keepAlive)
    process.exit(2)
  }
})
`,
      )

      const spawnTestRouter = () => {
        const router = spawn(process.execPath, [ROUTER, process.execPath, childScript], {
          cwd: dir,
          stdio: ['pipe', 'pipe', 'inherit'],
        })
        routers.push(router)
        const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
        createInterface({ input: router.stdout! }).on('line', (line) => {
          const msg = JSON.parse(line) as Record<string, unknown>
          if (typeof msg.id === 'number') {
            const fn = waiters.get(msg.id)
            if (fn) {
              waiters.delete(msg.id)
              fn(msg)
            }
          }
        })
        let next = 1
        const send = (method: string, params: unknown) =>
          new Promise<Record<string, unknown>>((resolve) => {
            const id = next++
            waiters.set(id, resolve)
            router.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
          })
        return { router, send }
      }

      // 1. Router stdin EOF timeout: both child and grandchild must already be dead when router exits.
      const first = spawnTestRouter()
      await first.send('initialize', { protocolVersion: 1 })
      const opened = await first.send('session/new', { cwd: dir, mcpServers: [] })
      const { pid: pid1, grandchildPid: grandPid1 } = opened.result as {
        pid: number
        grandchildPid: number
      }
      first.router.stdin!.end()
      const exitCode1 = await new Promise<number | null>((resolve) =>
        first.router.once('exit', (code) => resolve(code)),
      )
      try {
        expect(exitCode1).toBe(0)
        expect(isAlive(pid1)).toBe(false)
        expect(isAlive(grandPid1)).toBe(false)
      } finally {
        for (const p of [grandPid1, pid1]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }

      // 2. Sibling crash: crashing one session kills the hung sibling and its grandchild before router exits.
      const second = spawnTestRouter()
      await second.send('initialize', { protocolVersion: 1 })
      const sA = await second.send('session/new', { cwd: dir, mcpServers: [] })
      const sB = await second.send('session/new', { cwd: dir, mcpServers: [] })
      const resA = sA.result as { sessionId: string; pid: number; grandchildPid: number }
      const resB = sB.result as { sessionId: string; pid: number; grandchildPid: number }
      second.router.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'crash', params: { sessionId: resB.sessionId } })}\n`,
      )
      const exitCode2 = await new Promise<number | null>((resolve) =>
        second.router.once('exit', (code) => resolve(code)),
      )
      try {
        expect(exitCode2).toBe(2)
        await waitForExit(resA.pid, 500)
        await waitForExit(resA.grandchildPid, 500)
        expect(isAlive(resA.pid)).toBe(false)
        expect(isAlive(resA.grandchildPid)).toBe(false)
      } finally {
        for (const p of [resA.grandchildPid, resA.pid, resB.grandchildPid, resB.pid]) {
          try {
            process.kill(p, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
    },
    20_000,
  )
})
