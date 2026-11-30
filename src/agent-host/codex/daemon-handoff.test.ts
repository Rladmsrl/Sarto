import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  codexControlSocketPath,
  connectDaemonSocket,
  releaseOrphanDaemonThread,
  resolveOwnedControlSocket,
} from './daemon-handoff'

interface MockDaemonHandlers {
  onRequest(method: string, params: Record<string, unknown> | undefined): unknown
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {})
  }
})

async function startMockDaemon(
  codexHome: string,
  handlers: MockDaemonHandlers,
): Promise<{
  socketPath: string
  requests: { method: string; params: unknown }[]
  serverRequestReplies: unknown[]
  sendServerRequest(method: string, params?: unknown): void
}> {
  const controlDir = path.join(codexHome, 'app-server-control')
  await mkdir(controlDir, { recursive: true, mode: 0o700 })
  const socketPath = path.join(controlDir, 'app-server-control.sock')
  const requests: { method: string; params: unknown }[] = []
  const serverRequestReplies: unknown[] = []
  const server = http.createServer()
  const wss = new WebSocketServer({ server })
  let activeSocket: import('ws').WebSocket | null = null

  wss.on('connection', (ws) => {
    activeSocket = ws
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number | string
        method?: string
        params?: Record<string, unknown>
        error?: unknown
        result?: unknown
      }
      if (msg.method === undefined && msg.id !== undefined) {
        serverRequestReplies.push(msg)
        return
      }
      if (!msg.method) return
      requests.push({ method: msg.method, params: msg.params })
      if (msg.id === undefined) return
      try {
        const result = handlers.onRequest(msg.method, msg.params)
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      } catch (error) {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32600, message: (error as Error).message },
          }),
        )
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })

  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  return {
    socketPath,
    requests,
    serverRequestReplies,
    sendServerRequest(method: string, params?: unknown) {
      activeSocket?.send(JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method, params }))
    },
  }
}

async function tempCodexHome(prefix = 'sarto-codex-handoff-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('codexControlSocketPath', () => {
  it('resolves CODEX_HOME, then HOME/.codex, and returns null on win32', () => {
    expect(codexControlSocketPath({ CODEX_HOME: '/custom/codex', HOME: '/u' }, 'darwin')).toBe(
      path.join('/custom/codex', 'app-server-control', 'app-server-control.sock'),
    )
    expect(codexControlSocketPath({ HOME: '/u' }, 'linux')).toBe(
      path.join('/u', '.codex', 'app-server-control', 'app-server-control.sock'),
    )
    expect(codexControlSocketPath({ HOME: '   ' }, 'darwin')).toBe(
      path.join(os.homedir(), '.codex', 'app-server-control', 'app-server-control.sock'),
    )
    expect(codexControlSocketPath({ CODEX_HOME: 'C:\\codex' }, 'win32')).toBeNull()
  })
})

describe('resolveOwnedControlSocket', () => {
  it('accepts a user-owned socket or symlink to one, and rejects files and symlinked control dirs', async () => {
    const home = await tempCodexHome()
    const { socketPath } = await startMockDaemon(home, { onRequest: () => ({}) })
    const resolvedDirect = await resolveOwnedControlSocket(socketPath)
    expect(resolvedDirect).not.toBeNull()

    const regularFile = path.join(home, 'app-server-control', 'plain.sock')
    await writeFile(regularFile, '')
    expect(await resolveOwnedControlSocket(regularFile)).toBeNull()

    const linkToFile = path.join(home, 'app-server-control', 'link-file.sock')
    await symlink(regularFile, linkToFile)
    expect(await resolveOwnedControlSocket(linkToFile)).toBeNull()

    // Matches Codex's layout: app-server-control.sock symlinked to a shorter daemon socket path.
    const linkSocket = path.join(home, 'app-server-control', 'link.sock')
    await symlink(socketPath, linkSocket)
    expect(await resolveOwnedControlSocket(linkSocket)).toBe(resolvedDirect)

    const linkDir = path.join(home, 'link-control')
    await symlink(path.join(home, 'app-server-control'), linkDir)
    expect(
      await resolveOwnedControlSocket(path.join(linkDir, 'app-server-control.sock')),
    ).toBeNull()

    // Reject a socket in a world-writable directory.
    const controlDir = path.join(home, 'app-server-control')
    await chmod(controlDir, 0o777)
    try {
      expect(await resolveOwnedControlSocket(socketPath)).toBeNull()
    } finally {
      await chmod(controlDir, 0o700)
    }
  })
})

describe('releaseOrphanDaemonThread', () => {
  it('unloads an idle orphaned thread over WebSocket even when CODEX_HOME has spaces and #', async () => {
    const home = await tempCodexHome('sarto codex #1 ')
    const loaded = new Set(['thread-1'])
    const mock = await startMockDaemon(home, {
      onRequest(method, params) {
        if (method === 'initialize') return { userAgent: 'Sarto/0.172.0' }
        if (method === 'thread/loaded/list') return { data: [...loaded], nextCursor: null }
        if (method === 'thread/read')
          return { thread: { id: 'thread-1', status: { type: 'idle' } } }
        if (method === 'thread/resume') {
          expect(params).toEqual({
            threadId: 'thread-1',
            config: { thread_unload_delay_secs: 0 },
            excludeTurns: true,
          })
          return { thread: { id: 'thread-1' } }
        }
        if (method === 'thread/unsubscribe') {
          loaded.delete(String(params?.threadId))
          return { status: 'unsubscribed' }
        }
        return {}
      },
    })

    const result = await releaseOrphanDaemonThread({
      threadId: 'thread-1',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
      unloadWaitMs: 300,
      pollMs: 10,
    })

    expect(result).toBe('released')
    expect(mock.requests.map((r) => r.method)).toEqual([
      'initialize',
      'initialized',
      'thread/loaded/list',
      'thread/read',
      'thread/resume',
      'thread/unsubscribe',
      'thread/loaded/list',
    ])
  })

  it('does not resume or unsubscribe a thread that is actively running a turn', async () => {
    const home = await tempCodexHome()
    const mock = await startMockDaemon(home, {
      onRequest(method) {
        if (method === 'initialize') return { userAgent: 'Sarto/0.172.0' }
        if (method === 'thread/loaded/list') return { data: ['thread-busy'], nextCursor: null }
        if (method === 'thread/read') {
          return { thread: { id: 'thread-busy', status: { type: 'active', activeFlags: [] } } }
        }
        return {}
      },
    })

    const result = await releaseOrphanDaemonThread({
      threadId: 'thread-busy',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
    })

    expect(result).toBe('held_by_daemon')
    expect(mock.requests.map((r) => r.method)).not.toContain('thread/resume')
    expect(mock.requests.map((r) => r.method)).not.toContain('thread/unsubscribe')
  })

  it('reports held_by_daemon when another live client keeps the thread loaded after unsubscribe', async () => {
    const home = await tempCodexHome()
    const mock = await startMockDaemon(home, {
      onRequest(method) {
        if (method === 'initialize') return { userAgent: 'Sarto/0.172.0' }
        if (method === 'thread/loaded/list') return { data: ['thread-live'], nextCursor: null }
        if (method === 'thread/read') {
          return { thread: { id: 'thread-live', status: { type: 'idle' } } }
        }
        if (method === 'thread/resume') return { thread: { id: 'thread-live' } }
        if (method === 'thread/unsubscribe') return { status: 'unsubscribed' }
        return {}
      },
    })

    const result = await releaseOrphanDaemonThread({
      threadId: 'thread-live',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
      unloadWaitMs: 60,
      pollMs: 15,
    })

    expect(result).toBe('held_by_daemon')
    expect(mock.requests.map((r) => r.method)).toContain('thread/unsubscribe')
  })

  it('paginates thread/loaded/list and returns not_held_by_daemon when absent', async () => {
    const home = await tempCodexHome()
    const mock = await startMockDaemon(home, {
      onRequest(method, params) {
        if (method === 'initialize') return { userAgent: 'Sarto/0.172.0' }
        if (method === 'thread/loaded/list') {
          if (!params?.cursor) return { data: ['other-1'], nextCursor: 'page-2' }
          return { data: ['other-2'], nextCursor: null }
        }
        return {}
      },
    })

    const result = await releaseOrphanDaemonThread({
      threadId: 'thread-standalone',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
    })

    expect(result).toBe('not_held_by_daemon')
    expect(mock.requests.filter((r) => r.method === 'thread/loaded/list')).toHaveLength(2)
    expect(mock.requests.map((r) => r.method)).not.toContain('thread/read')
  })

  it('rejects any unexpected server request on the probe connection', async () => {
    const home = await tempCodexHome()
    const mock = await startMockDaemon(home, {
      onRequest() {
        return {}
      },
    })
    const client = await connectDaemonSocket(mock.socketPath, 2_000)
    try {
      mock.sendServerRequest('item/commandExecution/requestApproval', { threadId: 't-1' })
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (mock.serverRequestReplies.length > 0) resolve()
          else setTimeout(check, 5)
        }
        check()
      })
    } finally {
      client.close()
    }

    expect(mock.serverRequestReplies).toEqual([
      {
        jsonrpc: '2.0',
        id: 'srv-1',
        error: {
          code: -32601,
          message: 'Unsupported method: item/commandExecution/requestApproval',
        },
      },
    ])
  })

  it('returns not_held_by_daemon immediately when no control socket exists', async () => {
    const home = await tempCodexHome()
    const result = await releaseOrphanDaemonThread({
      threadId: 'thread-1',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
    })
    expect(result).toBe('not_held_by_daemon')
  })

  it('treats notLoaded as released, unloads systemError, and rejects unknown statuses', async () => {
    const home = await tempCodexHome()
    let statusType: string = 'notLoaded'
    const loaded = new Set(['t-1'])
    const mock = await startMockDaemon(home, {
      onRequest(method, params) {
        if (method === 'initialize') return { userAgent: 'Sarto/0.172.0' }
        if (method === 'thread/loaded/list') return { data: [...loaded], nextCursor: null }
        if (method === 'thread/read') return { thread: { id: 't-1', status: { type: statusType } } }
        if (method === 'thread/resume') return { thread: { id: 't-1' } }
        if (method === 'thread/unsubscribe') {
          loaded.delete(String(params?.threadId))
          return { status: 'unsubscribed' }
        }
        return {}
      },
    })

    expect(
      await releaseOrphanDaemonThread({
        threadId: 't-1',
        env: { CODEX_HOME: home },
        platform: 'darwin',
        appVersion: '0.3.2',
      }),
    ).toBe('released')
    expect(mock.requests.map((r) => r.method)).not.toContain('thread/resume')

    statusType = 'futureUnknown'
    expect(
      await releaseOrphanDaemonThread({
        threadId: 't-1',
        env: { CODEX_HOME: home },
        platform: 'darwin',
        appVersion: '0.3.2',
      }),
    ).toBe('held_by_daemon')
    expect(mock.requests.map((r) => r.method)).not.toContain('thread/resume')

    statusType = 'systemError'
    expect(
      await releaseOrphanDaemonThread({
        threadId: 't-1',
        env: { CODEX_HOME: home },
        platform: 'darwin',
        appVersion: '0.3.2',
        unloadWaitMs: 200,
        pollMs: 10,
      }),
    ).toBe('released')
    expect(mock.requests.map((r) => r.method)).toContain('thread/resume')
  })

  it('propagates remaining deadline timeout across multi-step RPCs', async () => {
    const home = await tempCodexHome()
    const observedTimeouts: number[] = []
    const result = await releaseOrphanDaemonThread({
      threadId: 't-slow',
      env: { CODEX_HOME: home },
      platform: 'darwin',
      appVersion: '0.3.2',
      timeoutMs: 120,
      connect: async (_socket, connectMs) => {
        observedTimeouts.push(connectMs)
        return {
          request: async <T>(method: string, _params?: unknown, reqTimeoutMs?: number) => {
            if (reqTimeoutMs !== undefined) observedTimeouts.push(reqTimeoutMs)
            if (method === 'initialize') {
              await new Promise((r) => setTimeout(r, 40))
              return {} as T
            }
            if (method === 'thread/loaded/list') {
              await new Promise((r) => setTimeout(r, 150))
              return { data: ['t-slow'], nextCursor: null } as T
            }
            return {} as T
          },
          notify: () => {},
          close: () => {},
        }
      },
    })
    expect(result).toBe('not_held_by_daemon')
    // Remaining timeout passed to thread/loaded/list was strictly less than the original 120 ms.
    expect(observedTimeouts.length).toBeGreaterThanOrEqual(3)
    expect(observedTimeouts[2]!).toBeLessThan(observedTimeouts[0]!)
  })
})
