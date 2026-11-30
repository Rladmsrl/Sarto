import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { KILO } from '../agents/kilo'
import type { AgentConnection, PromptOptions } from '../connection'
import type { HostedContext, HostedSpawnOptions } from '../driver'
import { FolderConnections } from '../folder-connections'
import { ACP_FOLDERS_DRIVER } from './driver'

function fakeChild(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  }) as unknown as ChildProcess
}

describe("Kilo Code's folder config", () => {
  it('stays off for every session of the process the host starts first', () => {
    const spawned: HostedSpawnOptions[] = []
    const context = {
      def: KILO,
      hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      spec: { command: '/bin/kilo', args: ['acp'], env: {}, shell: false, display: {} },
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' },
      folderConfigOff: KILO.folderConfigOff,
      spawn: (options: HostedSpawnOptions) => {
        spawned.push(options)
        return fakeChild()
      },
    } as unknown as HostedContext
    const connection = ACP_FOLDERS_DRIVER.connect(context)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args).toEqual(['acp'])
    expect(spawned[0]!.env).toMatchObject({
      KILO_DISABLE_PROJECT_CONFIG: '1',
      OPENAI_API_KEY: 'sk-test',
    })
    expect(spawned[0]!.signal?.aborted).toBe(false)
    connection.close()
    expect(spawned[0]!.signal?.aborted).toBe(true)
  })

  it('keeps folderConfigOff ahead of spec.env when held and aborts a stuck lazy open on close', async () => {
    const spawned: HostedSpawnOptions[] = []
    const context = {
      def: KILO,
      hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      spec: {
        command: '/bin/kilo',
        args: ['acp'],
        env: { KILO_DISABLE_PROJECT_CONFIG: '0', EXTRA: 'yes' },
        shell: false,
        display: {},
      },
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' },
      folderConfigOff: KILO.folderConfigOff,
      spawn: (options: HostedSpawnOptions) => {
        spawned.push(options)
        return fakeChild()
      },
    } as unknown as HostedContext
    const connection = ACP_FOLDERS_DRIVER.connect(context)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.env).toMatchObject({
      KILO_DISABLE_PROJECT_CONFIG: '1',
      EXTRA: 'yes',
    })

    // Triggering the lazy open connection spawns a second child whose signal aborts on close().
    const opening = connection.newSession('/repo', { projectTrusted: true })
    await vi.waitFor(() => expect(spawned).toHaveLength(2))
    expect(spawned[1]!.env.KILO_DISABLE_PROJECT_CONFIG).toBe('0')
    expect(spawned[1]!.signal?.aborted).toBe(false)

    connection.close()
    await expect(opening).rejects.toThrow()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[1]!.signal?.aborted).toBe(true)
  })
})

describe('FolderConnections', () => {
  function fakeConnection(init?: (version: string, signal?: AbortSignal) => Promise<void>) {
    let closedFlag = false
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const promptCalls: (PromptOptions | undefined)[] = []
    const steerCalls: (PromptOptions | undefined)[] = []
    const conn = {
      closed,
      get isClosed() {
        return closedFlag
      },
      hiddenSessions: false,
      unpromptedSessions: false,
      close: vi.fn(() => {
        closedFlag = true
        resolveClosed()
      }),
      initialize: vi.fn(async (version: string, signal?: AbortSignal) => {
        if (init) await init(version, signal)
        return { name: 'fake', version: '1.0', capabilities: {} as never, authMethods: [], raw: {} }
      }),
      authenticate: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
      newSession: vi.fn(async () => ({ sessionId: 's-1', config: [] })),
      loadSession: vi.fn(async () => ({ config: [] })),
      resumeSession: vi.fn(async () => ({ config: [] })),
      forkSession: vi.fn(async () => ({ sessionId: 's-2', config: [] })),
      closeSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      listSessions: vi.fn(async () => ({ sessions: [], nextCursor: null })),
      removeHidden: vi.fn(async () => {}),
      register: vi.fn(),
      unregister: vi.fn(),
      reopen: vi.fn(),
      rootOf: (id: string) => id,
      prompt: vi.fn(async (_id, _blocks, _heard, options?: PromptOptions) => {
        promptCalls.push(options)
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      }),
      collect: vi.fn(async () => []),
      steer: vi.fn(async (_id, _blocks, options?: PromptOptions) => {
        steerCalls.push(options)
        return 'injected' as const
      }),
      cancel: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => []),
    } satisfies AgentConnection
    return { conn, promptCalls, steerCalls }
  }

  it('forwards PromptOptions in prompt and steer and aborts a timed-out lazy open', async () => {
    const held = fakeConnection()
    let openSignal: AbortSignal | undefined
    const open = fakeConnection(async (_v, signal) => {
      openSignal = signal
      await new Promise(() => {})
    })
    const folders = new FolderConnections({
      make: (isHeld) => (isHeld ? held.conn : open.conn),
      initializeMs: 30,
    })
    await folders.initialize('1.0.0')
    const { sessionId } = await folders.newSession('/repo')
    await folders.prompt(sessionId, [{ type: 'text', text: 'hi' }], undefined, {
      interSession: true,
    })
    await folders.steer(sessionId, [{ type: 'text', text: 'more' }], { interSession: true })
    expect(held.promptCalls).toEqual([{ interSession: true }])
    expect(held.steerCalls).toEqual([{ interSession: true }])

    await expect(folders.newSession('/repo', { projectTrusted: true })).rejects.toThrow(
      /timed out/i,
    )
    expect(openSignal?.aborted).toBe(true)
    expect(open.conn.close).toHaveBeenCalled()
    folders.close()
  })
})
