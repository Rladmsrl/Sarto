// What Sarto sends DeepSeek Harness: answers to its questions and plans, the MCP servers it mounts
// and the errors a turn ends with.

import { EventEmitter } from 'node:events'
import { access } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { DEEPSEEK } from '../agents/deepseek'
import { AgentRequestError, type PermissionRequest, type SessionTarget } from '../connection'
import {
  DshConnection,
  mcpPatch,
  planAnswer,
  promptContent,
  questionResult,
  serverName,
  turnError,
} from './connection'
import type { QuestionRequest } from './protocol'

const ASK: QuestionRequest = {
  requestId: 'q1',
  sessionId: 'sarto-1',
  questions: [
    {
      id: 'color',
      question: 'Which color?',
      header: 'Color',
      options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }],
    },
    {
      id: 'size',
      question: 'Sizes?',
      multiSelect: true,
      options: [{ label: 'S' }, { label: 'M' }],
    },
  ],
}

describe('dsh answers', () => {
  it('answers every question by its id, a skipped one with nothing chosen', () => {
    expect(
      questionResult(ASK, {
        answers: [{ question: 0, choices: [1], text: '  a darker one ' }],
      }),
    ).toEqual({
      answers: [
        { id: 'color', selected: ['Blue'], custom: 'a darker one' },
        { id: 'size', selected: [] },
      ],
    })
  })

  it('takes several choices of a multiple choice question', () => {
    expect(
      questionResult(ASK, {
        answers: [
          { question: 0, choices: [0] },
          { question: 1, choices: [0, 1] },
        ],
      }),
    ).toMatchObject({ answers: [{ selected: ['Red'] }, { selected: ['S', 'M'] }] })
  })

  it('reads a dismissed card, or a form answer it never asked for, as a dismissal', () => {
    expect(questionResult(ASK, 'cancelled')).toEqual({ cancelled: true })
    expect(questionResult(ASK, { values: {} })).toEqual({ cancelled: true })
  })

  it('answers the first question from a client that only picks an option', () => {
    expect(questionResult(ASK, { optionId: 'answer:0' })).toEqual({
      answers: [
        { id: 'color', selected: ['Red'] },
        { id: 'size', selected: [] },
      ],
    })
    expect(questionResult(ASK, { optionId: 'other' })).toEqual({ cancelled: true })
  })

  it('approves a plan with its own label, and sends a note back as the user’s words', () => {
    const review = {
      id: 'plan-review',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    }
    expect(planAnswer(review, 'Approve', { optionId: 'approve' })).toEqual({
      answers: [{ id: 'plan-review', selected: ['Approve'] }],
    })
    expect(planAnswer(review, 'Approve', { optionId: 'keep', note: 'Add tests' })).toEqual({
      answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'Add tests' }],
    })
    expect(planAnswer(review, 'Approve', null)).toEqual({ cancelled: true })
  })
})

describe('dsh MCP patch', () => {
  it('writes no header or environment value into the file, only the variables that hold them', () => {
    const { yaml, env } = mcpPatch([
      {
        type: 'http',
        name: 'sarto',
        url: 'http://127.0.0.1:4100/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret-token' }],
        secret: true,
      },
      {
        type: 'stdio',
        name: 'my server',
        command: '/usr/bin/node',
        args: ['server.js', '--flag'],
        env: [{ name: 'API_TOKEN', value: 'sk-abc' }],
      },
    ])
    expect(yaml).not.toContain('secret-token')
    expect(yaml).not.toContain('sk-abc')
    expect(yaml).toContain('"Authorization": !!js process.env.SARTO_MCP_SECRET_0')
    expect(yaml).toContain('"API_TOKEN": !!js process.env.SARTO_MCP_SECRET_1')
    expect(env).toEqual({ SARTO_MCP_SECRET_0: 'Bearer secret-token', SARTO_MCP_SECRET_1: 'sk-abc' })
    expect(Object.keys(env).every((name) => name.includes('SECRET'))).toBe(true)
    expect(yaml).toContain('serverName: "my_server"')
    expect(yaml).toContain('args: ["server.js", "--flag"]')
  })

  it('quotes what a server names, so no value can add rows of its own', () => {
    const { yaml } = mcpPatch([
      {
        type: 'stdio',
        name: 'x',
        command: '/bin/x\n- insert: [{name: evil}]',
        args: ['"; process.exit()'],
        env: [],
      },
    ])
    expect(yaml).toContain('command: "/bin/x\\n- insert: [{name: evil}]"')
    expect(yaml.split('\n').filter((line) => line.startsWith('- '))).toEqual(['- insert:'])
  })

  it('writes nothing for no servers, and leaves out SSE, which dsh does not speak', () => {
    expect(mcpPatch([]).yaml).toBe('')
    expect(mcpPatch([{ type: 'sse', name: 'old', url: 'http://x', headers: [] }]).yaml).toBe('')
  })

  it('makes server names dsh accepts, each once', () => {
    const taken = new Set(['sarto'])
    expect(serverName('sarto', taken)).toBe('sarto_2')
    expect(serverName('a'.repeat(40), new Set())).toBe('a'.repeat(32))
    expect(serverName('ä b', new Set())).toBe('__b')
  })
})

describe('dsh turns', () => {
  it('asks for a sign-in when the provider refuses the credentials', () => {
    const error = turnError({ message: 'Unauthorized', code: 'AUTH', status: 401 })
    expect(error).toBeInstanceOf(AgentRequestError)
    expect((error as AgentRequestError).kind).toBe('auth_required')
  })

  it('keeps the provider’s status, which tells an empty balance', () => {
    const error = turnError({ message: 'Insufficient Balance', code: 'QUOTA', status: 402 })
    expect(error).toMatchObject({ kind: 'agent_error', data: { code: 'QUOTA', status: 402 } })
  })

  it('sends text and images in order, and a file link as a path dsh reads itself', () => {
    expect(
      promptContent([
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'resource_link', uri: 'file:///work/app/a%20b.ts', name: 'a b.ts' },
      ]),
    ).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: '@/work/app/a b.ts' },
    ])
  })
})

describe('dsh full-access permission upgrades', () => {
  function fakeDsh(options?: {
    onQuery?: (
      text: string,
      reply: (res: { result?: unknown; error?: { code: number; message: string } }) => void,
    ) => void
    ignoreShutdown?: boolean
    onPrompt?: () => void
  }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        rawChild.exitCode = 0
        stdout.end()
        rawChild.emit('exit', 0, null)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess

    const answers = new Map<number, (result: unknown) => void>()
    const queries: string[] = []
    let reqId = 100
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as {
          id?: number
          method?: string
          params?: { contentBlocks?: Array<{ text?: string }> }
          result?: unknown
        }
        if (msg.method === undefined && msg.id !== undefined) {
          answers.get(msg.id)?.(msg.result)
          answers.delete(msg.id)
          continue
        }
        if (msg.id !== undefined) {
          if (msg.method === 'shutdown' && options?.ignoreShutdown) continue
          if (msg.method === 'session/prompt') options?.onPrompt?.()
          if (msg.method === 'session/query') {
            const text = msg.params?.contentBlocks?.[0]?.text ?? ''
            queries.push(text)
            if (options?.onQuery) {
              const id = msg.id
              options.onQuery(text, (res) => {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...res })}\n`)
              })
              continue
            }
          }
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
        }
      }
    })

    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = ++reqId
      return new Promise((resolve) => {
        answers.set(id, resolve)
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    }

    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }

    return { child, request, notify, queries }
  }

  it('allows the approvals of a running turn and its subagents once full access is chosen', async () => {
    const proc = fakeDsh()
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
    const opened = await connection.newSession('/repo')
    await connection.setConfigOption(opened.sessionId, 'mode', 'read-only')

    const asked: PermissionRequest[] = []
    const makeTarget = (): SessionTarget => ({
      context: () =>
        ({
          thread: { session: { config: [] }, byId: {}, order: [] },
          replaying: false,
          cancelling: false,
          scope: 1,
          now: 0,
          nextId: () => 'e-1',
          sessionIdFor: () => null,
        }) as unknown as ReturnType<SessionTarget['context']>,
      apply: () => {},
      requestPermission: async (req) => {
        asked.push(req)
        return { optionId: 'allow-once' }
      },
      send: () => {},
      startMode: () => null,
    })

    connection.register(opened.sessionId, makeTarget())
    connection.register('sub-1', makeTarget())

    // The turn starts in read-only mode, and a subagent starts under it.
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'do edits' }])
    await new Promise((resolve) => setTimeout(resolve, 20))
    proc.notify('subagent.started', {
      parentSessionId: opened.sessionId,
      childSessionId: 'sub-1',
    })

    await connection.setConfigOption(opened.sessionId, 'mode', 'danger-full-access')

    expect(
      await proc.request('approval/request', { sessionId: opened.sessionId, callId: 'c-1' }),
    ).toEqual({ outcome: 'allowed-once' })
    expect(await proc.request('approval/request', { sessionId: 'sub-1', callId: 'c-2' })).toEqual({
      outcome: 'allowed-once',
    })
    expect(asked).toHaveLength(0)

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await running
    connection.close()
  })

  it('serializes and coalesces rapid mode updates to the latest target', async () => {
    let inFlight = 0
    let maxConcurrent = 0
    let releaseFirst: (() => void) | null = null
    const proc = fakeDsh({
      onQuery: (text, reply) => {
        inFlight++
        maxConcurrent = Math.max(maxConcurrent, inFlight)
        if (text === '/permission read-only') {
          releaseFirst = () => {
            inFlight--
            reply({ result: {} })
          }
          return
        }
        inFlight--
        reply({ result: {} })
      },
    })
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo')
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    await new Promise((resolve) => setTimeout(resolve, 20))

    const p1 = connection.setConfigOption(opened.sessionId, 'mode', 'read-only')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const p2 = connection.setConfigOption(opened.sessionId, 'mode', 'plan')
    const p3 = connection.setConfigOption(opened.sessionId, 'mode', 'danger-full-access')
    releaseFirst!()
    const [, , finalConfig] = await Promise.all([p1, p2, p3])

    expect(maxConcurrent).toBe(1)
    expect(proc.queries).toEqual(['/permission read-only', '/permission danger-full-access'])
    expect(finalConfig.find((o) => o.id === 'mode')?.value).toBe('danger-full-access')

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await running
    connection.close()
  })

  it('defers all mode switches while an approval is open and flushes the latest mode once cleared', async () => {
    const proc = fakeDsh()
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo')
    await connection.setConfigOption(opened.sessionId, 'mode', 'read-only')

    let resolveApproval: ((answer: { optionId: string }) => void) | null = null
    connection.register(opened.sessionId, {
      context: () =>
        ({
          thread: { session: { config: [] }, byId: {}, order: [] },
          replaying: false,
          cancelling: false,
          scope: 1,
          now: 0,
          nextId: () => 'e-1',
          sessionIdFor: () => null,
        }) as unknown as ReturnType<SessionTarget['context']>,
      apply: () => {},
      requestPermission: () =>
        new Promise((resolve) => {
          resolveApproval = resolve
        }),
      send: () => {},
      startMode: () => null,
    })

    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    await new Promise((resolve) => setTimeout(resolve, 20))

    const approval = proc.request('approval/request', {
      sessionId: opened.sessionId,
      callId: 'c-wait',
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(resolveApproval).not.toBeNull()

    // Non-full-access mode switches must not block while an approval card is open.
    const toPlan = await connection.setConfigOption(opened.sessionId, 'mode', 'plan')
    expect(toPlan.find((o) => o.id === 'mode')?.value).toBe('plan')
    const toWrite = await connection.setConfigOption(opened.sessionId, 'mode', 'workspace-write')
    expect(toWrite.find((o) => o.id === 'mode')?.value).toBe('workspace-write')
    expect(proc.queries).toEqual([])

    resolveApproval!({ optionId: 'allow-once' })
    expect(await approval).toEqual({ outcome: 'allowed-once' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(proc.queries).toEqual(['/permission workspace-write'])

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await running
    connection.close()
  })

  it('rolls back mode state when synchronous command sending fails', async () => {
    let failCommand: string | null = '/permission read-only'
    const proc = fakeDsh({
      onQuery: (text, reply) => {
        if (text === failCommand) {
          reply({ error: { code: -32000, message: 'mode command rejected' } })
          return
        }
        reply({ result: {} })
      },
    })
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo')
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Initial mode is workspace-write; failing switch to read-only must roll back.
    await expect(connection.setConfigOption(opened.sessionId, 'mode', 'read-only')).rejects.toThrow(
      'mode command rejected',
    )

    // Because state rolled back to workspace-write, switching to read-only again retries the command.
    failCommand = null
    const retried = await connection.setConfigOption(opened.sessionId, 'mode', 'read-only')
    expect(retried.find((o) => o.id === 'mode')?.value).toBe('read-only')
    expect(proc.queries).toEqual(['/permission read-only', '/permission read-only'])

    // Partial failure when exiting plan mode: /permission succeeds, /plan off fails -> stays in plan.
    await connection.setConfigOption(opened.sessionId, 'mode', 'plan')
    failCommand = '/plan off'
    await expect(
      connection.setConfigOption(opened.sessionId, 'mode', 'workspace-write'),
    ).rejects.toThrow('mode command rejected')
    failCommand = null
    const exited = await connection.setConfigOption(opened.sessionId, 'mode', 'workspace-write')
    expect(exited.find((o) => o.id === 'mode')?.value).toBe('workspace-write')
    expect(proc.queries.slice(-3)).toEqual([
      '/permission workspace-write',
      '/plan off',
      '/plan off',
    ])

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await running
    connection.close()
  })

  it('cleans up sarto-dsh temp dir when context.spawn throws synchronously', async () => {
    let patchFile: string | null = null
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (options) => {
        const idx = options.args.indexOf('--patch')
        if (idx >= 0) patchFile = options.args[idx + 1] ?? null
        throw new Error('spawn ENOENT')
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'sarto',
          url: 'http://127.0.0.1:9/mcp',
          headers: [],
        },
      ],
    })
    await expect(
      connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }]),
    ).rejects.toThrow(/spawn ENOENT/)
    expect(patchFile).not.toBeNull()
    await vi.waitFor(async () => {
      await expect(access(patchFile!)).rejects.toThrow()
    })
    connection.close()
  })

  it('escalates from SIGTERM to SIGKILL when a dsh child ignores stop', async () => {
    const signals: (NodeJS.Signals | undefined)[] = []
    let prompted!: () => void
    const promptSeen = new Promise<void>((resolve) => {
      prompted = resolve
    })
    const proc = fakeDsh({ ignoreShutdown: true, onPrompt: () => prompted() })
    const child = proc.child as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      kill: (signal?: NodeJS.Signals) => boolean
    }
    child.exitCode = null
    child.signalCode = null
    child.kill = (signal?: NodeJS.Signals) => {
      signals.push(signal)
      if (signal === 'SIGKILL') {
        child.signalCode = 'SIGKILL'
        child.emit('exit', null, 'SIGKILL')
      }
      return true
    }
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (opts) => {
        const profile = opts.args[opts.args.indexOf('--profile') + 1]
        if (profile === 'acp') {
          throw new Error('skip listing')
        }
        return proc.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo')
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    const runningError = running.catch((error: unknown) => error)
    await promptSeen

    vi.useFakeTimers()
    try {
      const closing = connection.closeSession(opened.sessionId)
      // Advance past shutdown wait (5 s) to trigger SIGTERM, then past kill wait (2 s) for SIGKILL.
      await vi.advanceTimersByTimeAsync(5_100)
      expect(signals).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(2_100)
      await closing
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(await runningError).toBeInstanceOf(Error)
      connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the SIGKILL escalation armed when stdout closes before the child exits', async () => {
    const signals: (NodeJS.Signals | undefined)[] = []
    let prompted!: () => void
    const promptSeen = new Promise<void>((resolve) => {
      prompted = resolve
    })
    const proc = fakeDsh({ ignoreShutdown: true, onPrompt: () => prompted() })
    const child = proc.child as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      kill: (signal?: NodeJS.Signals) => boolean
    }
    const stdout = proc.child.stdout as PassThrough
    child.exitCode = null
    child.signalCode = null
    child.kill = (signal?: NodeJS.Signals) => {
      signals.push(signal)
      if (signal === 'SIGTERM') {
        // Close stdout so rpc.closed resolves while the process is still running.
        stdout.end()
      } else if (signal === 'SIGKILL') {
        child.signalCode = 'SIGKILL'
        child.emit('exit', null, 'SIGKILL')
      }
      return true
    }
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (opts) => {
        const profile = opts.args[opts.args.indexOf('--profile') + 1]
        if (profile === 'acp') throw new Error('skip listing')
        return proc.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    const opened = await connection.newSession('/repo')
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    const runningError = running.catch((error: unknown) => error)
    await promptSeen

    vi.useFakeTimers()
    try {
      const closing = connection.closeSession(opened.sessionId)
      await vi.advanceTimersByTimeAsync(5_100)
      await closing
      expect(signals).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(2_100)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(await runningError).toBeInstanceOf(Error)
      connection.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
