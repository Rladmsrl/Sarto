// What Sarto sends DeepSeek Harness: answers to its questions and plans, the MCP servers it mounts
// and the errors a turn ends with.

import { EventEmitter } from 'node:events'
import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEEPSEEK } from '../agents/deepseek'
import { AgentRequestError, type PermissionRequest, type SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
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
    const invalidCred = turnError({ message: 'Invalid key', code: 'INVALID_CREDENTIAL' })
    expect(invalidCred).toBeInstanceOf(AgentRequestError)
    expect((invalidCred as AgentRequestError).kind).toBe('auth_required')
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
          scope: newTurnScope(),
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
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-mode-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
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
          scope: newTurnScope(),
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
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-defer-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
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
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-rb-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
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
      let closeSettled = false
      const closing = connection.closeSession(opened.sessionId).then(() => {
        closeSettled = true
      })
      await vi.advanceTimersByTimeAsync(5_100)
      expect(signals).toEqual(['SIGTERM'])
      expect(closeSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(2_100)
      await closing
      expect(closeSettled).toBe(true)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(await runningError).toBeInstanceOf(Error)
      connection.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('dsh lifecycle, query fallback, empty turn errors, and write-handle serialization', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function fakeControllableDsh(options?: {
    delayClose?: boolean
    failInit?: boolean
    unknownQuery?: -32603 | -32601
    procId?: number
    activeWriters?: Map<string, number>
    signal?: AbortSignal
    holdMethod?: { method: string; gate: Promise<void>; onEnter?: () => void }
    onRequest?: (
      msg: { id: number; method: string; params?: unknown },
      notify: (method: string, params: unknown) => void,
    ) => { result?: unknown; error?: { code: number; message: string } } | undefined
  }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const ownedSessions = new Set<string>()
    let killed = false
    let signalAborted = false
    options?.signal?.addEventListener(
      'abort',
      () => {
        signalAborted = true
      },
      { once: true },
    )
    const releaseLocks = (): void => {
      if (!options?.activeWriters || options.procId === undefined) return
      for (const sid of ownedSessions) {
        if (options.activeWriters.get(sid) === options.procId) {
          options.activeWriters.delete(sid)
        }
      }
      ownedSessions.clear()
    }
    const finishExit = (code = 0): void => {
      if (rawChild.exitCode !== null || rawChild.signalCode !== null) return
      releaseLocks()
      rawChild.exitCode = code
      if (!stdout.writableEnded) stdout.end()
      rawChild.emit('exit', code, null)
    }
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        killed = true
        if (!options?.delayClose) finishExit(0)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown; result?: unknown }[] = []
    const answers = new Map<number, (result: unknown) => void>()
    let reqId = 100
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = ++reqId
      return new Promise((resolve) => {
        answers.set(id, resolve)
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    }
    const writeStderr = (text: string): void => {
      stderr.write(text)
    }
    const claimWrite = (sessionId: string): { code: number; message: string } | null => {
      if (!options?.activeWriters || options.procId === undefined) return null
      const holder = options.activeWriters.get(sessionId)
      if (holder !== undefined && holder !== options.procId) {
        return {
          code: -32000,
          message: `session "${sessionId}" is already owned by an active write handle`,
        }
      }
      options.activeWriters.set(sessionId, options.procId)
      ownedSessions.add(sessionId)
      return null
    }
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
          params?: unknown
          result?: unknown
        }
        received.push(msg)
        if (msg.method === undefined && msg.id !== undefined) {
          answers.get(msg.id)?.(msg.result)
          answers.delete(msg.id)
          continue
        }
        if (msg.id === undefined || msg.method === undefined) continue
        const reply = (): void => {
          if (msg.method === 'initialize' && options?.failInit) {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init boom' } })}\n`,
            )
            return
          }
          if (msg.method === 'session/query' && options?.unknownQuery) {
            const code = options.unknownQuery
            stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code,
                  message:
                    code === -32601
                      ? 'Method not found'
                      : 'unknown DeepSeek Harness SDK runtime method: session/query',
                },
              })}\n`,
            )
            return
          }
          const custom = options?.onRequest?.(
            { id: msg.id!, method: msg.method!, params: msg.params },
            notify,
          )
          if (custom?.error) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: custom.error })}\n`)
            return
          }
          if (msg.method === 'session/resume' || msg.method === 'session/prompt') {
            const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId
            if (sid) {
              const conflict = claimWrite(sid)
              if (conflict) {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: conflict })}\n`)
                return
              }
            }
          }
          stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: custom?.result ?? {} })}\n`,
          )
        }
        if (options?.holdMethod && msg.method === options.holdMethod.method) {
          options.holdMethod.onEnter?.()
          void options.holdMethod.gate.then(() => {
            if (!stdout.writableEnded) reply()
          })
          continue
        }
        reply()
      }
    })
    return {
      child,
      stdin,
      stdout,
      received,
      notify,
      request,
      writeStderr,
      finishExit,
      isKilled: () => killed,
      isSignalAborted: () => signalAborted,
    }
  }

  function emitOkReply(
    proc: ReturnType<typeof fakeControllableDsh>,
    sessionId: string,
    id: string,
  ): void {
    proc.notify('session.event', {
      sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id, role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    proc.notify('session.event', {
      sessionId,
      event: {
        type: 'turn/end',
        seq: 2,
        time: 2,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    })
  }

  function makeDshConnection(
    root: string,
    spawnSdk: (req: { args: string[]; signal?: AbortSignal }) => ChildProcess,
    extra: { cliVersion?: string | null; logs?: string[] } = {},
  ): DshConnection {
    return new DshConnection({
      def: DEEPSEEK,
      ...(extra.cliVersion !== undefined ? { cliVersion: extra.cliVersion } : {}),
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const profile = req.args[req.args.indexOf('--profile') + 1]
        if (profile === 'acp') throw new Error('skip listing')
        return spawnSdk(req)
      },
      hooks: {
        log: (_level, message) => extra.logs?.push(message),
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
  }

  it('guards stale exits, deduplicates concurrent ready calls, and never publishes after close (#6336)', async () => {
    const root = await makeTempDir('sarto-dsh-races-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const patchFiles: string[] = []
    let failFirst = true

    const connection = makeDshConnection(root, (req) => {
      const idx = req.args.indexOf('--patch')
      if (idx >= 0) patchFiles.push(req.args[idx + 1] ?? '')
      const p = fakeControllableDsh({
        delayClose: procs.length === 0,
        failInit: failFirst && procs.length === 0,
        signal: req.signal,
      })
      procs.push(p)
      return p.child
    })

    try {
      const opened = await connection.newSession(root, {
        mcpServers: [{ type: 'http', name: 'sarto', url: 'http://127.0.0.1:9/mcp', headers: [] }],
      })
      let resolveQuestion!: (answer: { optionId: string }) => void
      let questionAborted = false
      const scope = newTurnScope()
      connection.register(opened.sessionId, {
        context: () =>
          ({
            thread: { session: { config: [] }, byId: {}, order: [] },
            replaying: false,
            cancelling: false,
            scope,
            now: 0,
            nextId: () => 'e-1',
            sessionIdFor: () => null,
          }) as unknown as ReturnType<SessionTarget['context']>,
        apply: () => {},
        requestPermission: (_req, signal) =>
          new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              questionAborted = true
              reject(signal.reason)
            })
            resolveQuestion = resolve
          }),
        send: () => {},
        startMode: () => null,
      })

      // 1. P1 fails initialize; P2 waits for P1 to exit, then opens turn + question.
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }]),
      ).rejects.toThrow(/init boom/)
      expect(procs).toHaveLength(1)
      const p1PatchDir = path.dirname(patchFiles[0]!)

      const p2Turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'live turn' }])
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(procs).toHaveLength(1)

      procs[0]!.finishExit(0)
      await vi.waitFor(async () => {
        await expect(access(p1PatchDir)).rejects.toThrow()
      })
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      const p2 = procs[1]!
      await vi.waitFor(() =>
        expect(p2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )

      const questionPromise = p2.request('user-question/ask', {
        requestId: 'q-p2',
        sessionId: opened.sessionId,
        questions: [
          {
            id: 'confirm',
            question: 'Proceed?',
            options: [{ label: 'Yes' }, { label: 'Keep planning' }],
            intent: { kind: 'plan-review', callId: 'call-p2-1', approve: 'Yes' },
          },
        ],
      })
      await vi.waitFor(() => expect(resolveQuestion).toBeTypeOf('function'))

      // Late stale exit cleans stale folder without touching P2's turn or question.
      const staleDir = await makeTempDir('sarto-dsh-stale-')
      type StaleInternal = {
        sessions: Map<string, { proc: unknown; starting: unknown }>
        exited: (session: unknown, proc: unknown) => void
        spawn: (session: unknown, signal?: AbortSignal) => Promise<unknown>
        ready: (session: unknown) => Promise<unknown>
      }
      const internal = connection as unknown as StaleInternal
      internal.exited(internal.sessions.get(opened.sessionId), {
        child: { exitCode: 0, signalCode: null },
        hasExited: true,
        folder: staleDir,
        questions: new Map(),
        cancelling: false,
      })
      await vi.waitFor(async () => {
        await expect(access(staleDir)).rejects.toThrow()
      })
      expect(questionAborted).toBe(false)
      resolveQuestion({ optionId: 'approve' })
      expect(await questionPromise).toEqual({ answers: [{ id: 'confirm', selected: ['Yes'] }] })

      emitOkReply(p2, opened.sessionId, 'a-p2')
      expect((await p2Turn).stopReason).toBe('end_turn')

      // 2. Unexpected crash rejects turn; intentional cancel resolves cancelled once.
      const crashTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'crash' }])
      await vi.waitFor(() =>
        expect(p2.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      p2.finishExit(1)
      await expect(crashTurn).rejects.toThrow(/DeepSeek Harness exited mid-turn/)

      failFirst = false
      const cancelTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'cancel' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await connection.cancel(opened.sessionId)
      expect((await cancelTurn).stopReason).toBe('cancelled')

      // 3. Concurrent cold ready() calls deduplicate into one spawn.
      const openedDedup = await connection.newSession(root)
      const dedupSession = internal.sessions.get(openedDedup.sessionId)!
      const origSpawn = internal.spawn.bind(connection)
      let releaseSpawn!: () => void
      const spawnGate = new Promise<void>((resolve) => {
        releaseSpawn = resolve
      })
      let spawnCalls = 0
      const spy = vi.spyOn(internal, 'spawn').mockImplementation(async (s, sig) => {
        spawnCalls++
        await spawnGate
        return await origSpawn(s, sig)
      })
      const r1 = internal.ready(dedupSession)
      const r2 = internal.ready(dedupSession)
      await Promise.resolve()
      expect(spawnCalls).toBe(1)
      releaseSpawn()
      const [proc1, proc2] = await Promise.all([r1, r2])
      expect(proc1).toBe(proc2)
      expect(dedupSession.starting).toBeNull()
      spy.mockRestore()
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('handles missing session/query RPC across restarts, pre-0.2.2 versions, and plan mode (#7733)', async () => {
    const root = await makeTempDir('sarto-dsh-legacy-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const logs: string[] = []
    const connection = makeDshConnection(
      root,
      (req) => {
        const p = fakeControllableDsh({ unknownQuery: -32603, signal: req.signal })
        procs.push(p)
        return p.child
      },
      { logs },
    )

    try {
      const opened = await connection.newSession(root)
      expect(connection.supportsCompact).toBe(true)

      // Round 1 works on a fresh session without touching session/query.
      const t1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 1' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[0]!, opened.sessionId, 'a-r1')
      expect((await t1).stopReason).toBe('end_turn')
      expect(procs[0]!.received.some((m) => m.method === 'session/query')).toBe(false)

      // Restart -> resume hits unknown session/query once, disables it, proceeds to session/prompt.
      procs[0]!.finishExit(0)
      const t2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 2' }])
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[1]!.received.filter((m) => m.method === 'session/query')).toHaveLength(1)
      expect(procs[1]!.received.some((m) => m.method === 'session/resume')).toBe(true)
      emitOkReply(procs[1]!, opened.sessionId, 'a-r2')
      expect((await t2).stopReason).toBe('end_turn')
      expect(connection.supportsCompact).toBe(false)
      expect(logs.some((msg) => msg.includes('session/query'))).toBe(true)

      // Round 3 skips session/query completely.
      procs[1]!.finishExit(0)
      const t3 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 3' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[2]!.received.some((m) => m.method === 'session/query')).toBe(false)
      emitOkReply(procs[2]!, opened.sessionId, 'a-r3')
      expect((await t3).stopReason).toBe('end_turn')

      // Non-plan mode switch succeeds without session/query; plan rejects cleanly; /compact rejects.
      const updated = await connection.setConfigOption(
        opened.sessionId,
        'mode',
        'danger-full-access',
      )
      expect(updated.find((opt) => opt.id === 'mode')?.value).toBe('danger-full-access')
      await expect(connection.setConfigOption(opened.sessionId, 'mode', 'plan')).rejects.toThrow(
        /\/plan/,
      )
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
      ).rejects.toThrow(/\/compact/)
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }

    // Known pre-0.2.2 version disables session/query up front before spawning.
    const oldProcs: ReturnType<typeof fakeControllableDsh>[] = []
    const oldConn = makeDshConnection(
      root,
      (req) => {
        const p = fakeControllableDsh({ unknownQuery: -32601, signal: req.signal })
        oldProcs.push(p)
        return p.child
      },
      { cliVersion: '0.2.1-rc.5' },
    )
    try {
      const opened = await oldConn.newSession(root)
      expect(oldConn.supportsCompact).toBe(false)
      await expect(
        oldConn.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
      ).rejects.toThrow(/\/compact/)
      expect(oldProcs).toHaveLength(0)
    } finally {
      oldConn.close()
    }

    // Live mode switch discovering -32601: read-only succeeds; plan reverts & rejects.
    const liveProcs: ReturnType<typeof fakeControllableDsh>[] = []
    const liveConn = makeDshConnection(root, (req) => {
      const p = fakeControllableDsh({ unknownQuery: -32601, signal: req.signal })
      liveProcs.push(p)
      return p.child
    })
    try {
      const opened = await liveConn.newSession(root)
      const t1 = liveConn.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
      await vi.waitFor(() =>
        expect(liveProcs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(liveProcs[0]!, opened.sessionId, 'a-live')
      await t1

      const readOnly = await liveConn.setConfigOption(opened.sessionId, 'mode', 'read-only')
      expect(readOnly.find((o) => o.id === 'mode')?.value).toBe('read-only')
      expect(liveConn.supportsCompact).toBe(false)
    } finally {
      for (const p of liveProcs) p.finishExit(0)
      liveConn.close()
    }
  })

  it('surfaces errors on empty turns, reasoning-only turns, stderr failures, and collect() (#7710)', async () => {
    const root = await makeTempDir('sarto-dsh-empty-')
    let promptHandler:
      | ((
          params: { sessionId: string },
          notify: (method: string, params: unknown) => void,
        ) => { result?: unknown; error?: { code: number; message: string } } | undefined)
      | null = null
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const connection = makeDshConnection(root, (req) => {
      const p = fakeControllableDsh({
        signal: req.signal,
        onRequest: (msg, notify) => {
          if (msg.method === 'session/prompt' && promptHandler) {
            return promptHandler(msg.params as { sessionId: string }, notify)
          }
          return undefined
        },
      })
      procs.push(p)
      return p.child
    })

    try {
      const opened = await connection.newSession(root)

      // 1. Completely empty turn rejects with emptyReply message.
      const empty = connection.prompt(opened.sessionId, [{ type: 'text', text: 'empty' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      const proc = procs[0]!
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 1,
          time: 1,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await expect(empty).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 2. Reasoning-only turn rejects with emptyReplyAfterReasoning.
      const reasoningOnly = connection.prompt(opened.sessionId, [{ type: 'text', text: 'think' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            turn: 2,
            step: 1,
            message: {
              id: 'a-r',
              role: 'assistant',
              content: [{ type: 'reasoning', text: 'hmm' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      await expect(reasoningOnly).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness finished reasoning without returning a response.',
      })

      // 3. Outer status 401 paired with string error preserves auth_required.
      const nestedAuth = connection.prompt(opened.sessionId, [{ type: 'text', text: 'auth' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(3),
      )
      proc.notify('session.error', {
        sessionId: opened.sessionId,
        error: 'Token expired',
        status: 401,
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      await expect(nestedAuth).rejects.toMatchObject({
        kind: 'auth_required',
        message: 'Token expired',
      })

      // 4. Cordis [I]/[S] lines are filtered and [E] lines surface as stderr detail.
      const cordisStderr = connection.prompt(opened.sessionId, [{ type: 'text', text: 'cordis' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(4),
      )
      proc.writeStderr(
        '03:00:00 [I] request queued\n' +
          '2026-12-20 03:00:01 [S] transport ready\n' +
          '03:00:02 [E] upstream HTTP 503 unavailable\n' +
          'flushing session cache\n',
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 5,
          time: 5,
          data: { turn: 4, reason: { kind: 'completed' } },
        },
      })
      const cordisErr = await cordisStderr.catch((e: unknown) => e)
      expect(cordisErr).toBeInstanceOf(AgentRequestError)
      expect((cordisErr as Error).message).toContain('upstream HTTP 503 unavailable')
      expect((cordisErr as Error).message).not.toContain('[I] request queued')

      // 5. Tool-only turn, aborted turn, and blocked turn resolve cleanly without false positive.
      const toolTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'run tool' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(5),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/call',
          seq: 6,
          time: 6,
          data: { turn: 5, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 7,
          time: 7,
          data: { turn: 5, reason: { kind: 'completed' } },
        },
      })
      expect((await toolTurn).stopReason).toBe('end_turn')

      // 6. Cancelled turn/end arriving before session/prompt resolves with error stays cancelled.
      promptHandler = (params, notify) => {
        notify('session.event', {
          sessionId: params.sessionId,
          event: {
            type: 'turn/end',
            seq: 8,
            time: 8,
            data: { turn: 6, reason: { kind: 'aborted', reason: { kind: 'user' } } },
          },
        })
        return { result: { ok: false, error: 'aborted' } }
      }
      expect(
        (await connection.prompt(opened.sessionId, [{ type: 'text', text: 'cancel race' }]))
          .stopReason,
      ).toBe('cancelled')
      promptHandler = null

      // 7. collect() rejects on empty turn and turnError formats HTTP status when message is blank.
      expect(turnError({ message: '', code: 'UNKNOWN', status: 502 })).toMatchObject({
        kind: 'agent_error',
        message: 'HTTP 502',
        data: { code: 'UNKNOWN', status: 502 },
      })
      const emptyCollect = connection.collect(opened.sessionId, 'summarize')
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(7),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 9,
          time: 9,
          data: { turn: 7, reason: { kind: 'completed' } },
        },
      })
      await expect(emptyCollect).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('serializes write-handle ownership across handshake failures, close/resume, transient lock lag, and real pid exit (#8278)', async () => {
    const root = await makeTempDir('sarto-dsh-locks-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    let spawnIndex = 0
    let transientFailuresLeft = 2
    let p1SignalCallback: (() => void) | null = null
    let nextHold: { method: string; gate: Promise<void>; onEnter?: () => void } | undefined

    const connection = makeDshConnection(root, (req) => {
      const procId = ++spawnIndex
      const holdMethod = nextHold
      nextHold = undefined
      const p = fakeControllableDsh({
        procId,
        activeWriters,
        delayClose: procId === 1 || procId === 4,
        signal: req.signal,
        ...(holdMethod ? { holdMethod } : {}),
        onRequest: (msg) => {
          if (procId === 1 && msg.method === 'session/query') {
            return { error: { code: -32000, message: 'permission sync failed' } }
          }
          if (procId === 3 && msg.method === 'session/resume' && transientFailuresLeft > 0) {
            transientFailuresLeft--
            const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId ?? ''
            return {
              error: {
                code: -32000,
                message: `session "${sid}" is already owned by an active write handle`,
              },
            }
          }
          return undefined
        },
      })
      if (procId === 4) {
        Object.assign(p.child, { pid: 42424 })
        req.signal?.addEventListener(
          'abort',
          () => {
            p1SignalCallback = () => p.finishExit(0)
          },
          { once: true },
        )
      }
      procs.push(p)
      return p.child
    })

    try {
      // 1. Handshake fails after session/resume claimed write handle -> retry waits for P1 exit.
      const sid1 = 'sarto-lock-1'
      await connection.resumeSession(sid1, root)
      await expect(connection.prompt(sid1, [{ type: 'text', text: 'first' }])).rejects.toThrow(
        /permission sync failed/,
      )
      expect(procs).toHaveLength(1)

      const retry = connection.prompt(sid1, [{ type: 'text', text: 'retry' }])
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(procs).toHaveLength(1)
      procs[0]!.finishExit(0)

      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[1]!, sid1, 'a-1')
      expect((await retry).stopReason).toBe('end_turn')
      await connection.closeSession(sid1)

      // 2. Transient ALREADY_OWNED retries on the same process without spawning a duplicate.
      const sid2 = 'sarto-lock-transient'
      await connection.resumeSession(sid2, root)
      const transientTurn = connection.prompt(sid2, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[2]!.received.filter((m) => m.method === 'session/resume')).toHaveLength(3)
      emitOkReply(procs[2]!, sid2, 'a-transient')
      expect((await transientTurn).stopReason).toBe('end_turn')
      await connection.closeSession(sid2)

      // 3. Real OS pid: stop aborts HostedRun signal and waits for OS exit even if stdout closes early.
      const sid3 = 'sarto-real-pid'
      await connection.resumeSession(sid3, root)
      const pidTurn = connection.prompt(sid3, [{ type: 'text', text: 'go' }])
      await vi.waitFor(() => expect(procs).toHaveLength(4))
      await vi.waitFor(() =>
        expect(procs[3]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[3]!, sid3, 'a-pid')
      expect((await pidTurn).stopReason).toBe('end_turn')

      let closeSettled = false
      const closing = connection.closeSession(sid3).then(() => {
        closeSettled = true
      })
      await vi.waitFor(() => expect(procs[3]!.isSignalAborted()).toBe(true))
      procs[3]!.stdout.end()
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(closeSettled).toBe(false)
      expect(procs[3]!.isKilled()).toBe(false)
      expect(activeWriters.get(sid3)).toBe(4)

      p1SignalCallback!()
      await closing
      expect(closeSettled).toBe(true)
      expect(activeWriters.has(sid3)).toBe(false)

      // 4. First prompt marks persisted = true so mid-turn cancel resumes cleanly on next turn.
      const fresh = await connection.newSession(root)
      const firstCancel = connection.prompt(fresh.sessionId, [{ type: 'text', text: 'first' }])
      await vi.waitFor(() => expect(procs).toHaveLength(5))
      await vi.waitFor(() =>
        expect(procs[4]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await connection.cancel(fresh.sessionId)
      expect((await firstCancel).stopReason).toBe('cancelled')

      const secondTurn = connection.prompt(fresh.sessionId, [{ type: 'text', text: 'second' }])
      await vi.waitFor(() => expect(procs).toHaveLength(6))
      await vi.waitFor(() =>
        expect(procs[5]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[5]!.received.some((m) => m.method === 'session/resume')).toBe(true)
      emitOkReply(procs[5]!, fresh.sessionId, 'a-second')
      expect((await secondTurn).stopReason).toBe('end_turn')

      // 5. Cancelling a warming startup resolves cancelled without dispatching prompt.
      let releaseResume!: () => void
      const resumeGate = new Promise<void>((resolve) => {
        releaseResume = resolve
      })
      let enteredResume!: () => void
      const resumeEntered = new Promise<void>((resolve) => {
        enteredResume = resolve
      })
      nextHold = { method: 'session/resume', gate: resumeGate, onEnter: enteredResume }
      const sidWarm = 'sarto-warm-cancel'
      await connection.resumeSession(sidWarm, root)
      const warmPrompt = connection.prompt(sidWarm, [{ type: 'text', text: 'warm' }])
      await resumeEntered
      await connection.cancel(sidWarm)
      expect((await warmPrompt).stopReason).toBe('cancelled')
      releaseResume()
      await connection.closeSession(sidWarm)
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })
})
