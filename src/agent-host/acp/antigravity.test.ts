// agy 1.5.9's ACP mode as Sarto reads it: what it takes without declaring, its plan, its titles,
// its tool calls and its hidden sessions, which may be opened and closed but never prompted.

import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  type ConnectionHooks,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../connection'
import { setLocale } from '../i18n'
import { newTurnScope, type MapperEffect } from '../session-updates'
import { AcpConnection, inProcessTransport } from './connection'
import { mapConfig } from './mapper'
import edit from './fixtures/agy-edit-request.json'
import requests from './fixtures/agy-permissions.json'
import compacted from './fixtures/agy-compact.json'
import planned from './fixtures/agy-plan.json'
import turns from './fixtures/agy-plan-turns.json'
import recorded from './fixtures/agy-tools.json'

const TIER = { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://example.com' }

function connect(
  version: string,
  turn?: (client: AgentContext, sessionId: string) => Promise<void>,
  tiers: (typeof TIER | null)[] = [],
  declared = true,
  stopReason: 'end_turn' | 'cancelled' = 'end_turn',
) {
  const prompted: string[] = []
  const opened: { method: string; meta: unknown }[] = []
  const closed: string[] = []
  const accounts: string[] = []
  const signIns: (string | null)[] = []
  const configs: { sessionId: string; configId: string; value: unknown }[] = []
  let next = 0
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
        auth: { logout: {} },
        _meta: {
          antigravity: { tier: true, ...(declared ? { systemPrompt: { append: true } } : {}) },
        },
      },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      opened.push({ method: 'new', meta: ctx.params._meta })
      const tier = tiers.length > 0 ? tiers.shift()! : TIER
      return { sessionId: `s-${++next}`, _meta: tier ? { antigravity: { tier } } : {} }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      opened.push({ method: 'load', meta: ctx.params._meta })
      return {}
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      opened.push({ method: 'resume', meta: ctx.params._meta })
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      prompted.push(ctx.params.sessionId)
      await turn?.(ctx.client, ctx.params.sessionId)
      return { stopReason }
    })
    .onRequest(methods.agent.session.close, (ctx) => {
      closed.push(ctx.params.sessionId)
      return {}
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      const { sessionId, configId, value } = ctx.params
      configs.push({ sessionId, configId, value })
      return { configOptions: [agyModes(String(value))] }
    })
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: (account) => accounts.push(account.label ?? ''),
    signInShown: (method) => signIns.push(method),
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'antigravity',
    name: 'Google Antigravity',
  })
  return { connection, prompted, closed, accounts, signIns, configs, opened }
}

/** A session's thread, with every permission request allowed once; `files` are the project's. */
function threadTarget(files: Record<string, string> = {}) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'antigravity',
      projectPath: '/tmp/agy-probe',
      acpSessionId: 's-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let n = 0
  const scope = newTurnScope()
  const asked: string[] = []
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      asked.push(request.toolCallId)
      target.apply(request.output)
      return { optionId: 'allow' }
    },
    send: () => {},
    startMode: () => null,
    readProjectFile: async (file) => files[file] ?? null,
  }
  return {
    target,
    asked,
    entries: (): ThreadEntry[] => threadEntries(thread),
    usage: () => thread.session.usage,
  }
}

const update = (sessionId: string, value: unknown) => ({
  sessionId,
  update: value as SessionUpdate,
})

describe("agy's /compact", () => {
  // agy 1.5.9 says nothing of a compaction over ACP: its turn is a usage_update and end_turn.
  async function compactTurn(
    version: string,
    text: string,
    stopReason: 'end_turn' | 'cancelled' = 'end_turn',
  ) {
    const { connection } = connect(
      version,
      async (client, sessionId) => {
        for (const value of compacted.updates) {
          await client.notify(methods.client.session.update, update(sessionId, value))
        }
      },
      [],
      true,
      stopReason,
    )
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, [{ type: 'text', text }])
    return thread
  }
  const dividers = (entries: ThreadEntry[]) =>
    entries.filter((entry) => entry.kind === 'compaction')

  it('adds the divider every agent gets when the turn that sent it ends', async () => {
    const { entries, usage } = await compactTurn('1.5.9', compacted.prompt[0]!.text)
    expect(dividers(entries())).toEqual([
      { kind: 'compaction', id: expect.stringMatching(/^c:/), status: 'completed', summary: '' },
    ])
    // The ring follows agy's usage_update, as for any turn.
    expect(usage()).toMatchObject({ used: 31_366, size: 1_048_576 })
  })

  it('does so with summarization instructions, which agy takes after the command', async () => {
    const { entries } = await compactTurn('1.5.9', '/compact keep the open questions')
    expect(dividers(entries())).toHaveLength(1)
  })

  it('adds none for another message, a command that only starts like it, or a turn that did not end', async () => {
    for (const text of ['go on', 'run /compact now', '/compactor', '/plan']) {
      expect(dividers((await compactTurn('1.5.9', text)).entries()), text).toEqual([])
    }
    const stopped = await compactTurn('1.5.9', '/compact', 'cancelled')
    expect(dividers(stopped.entries())).toEqual([])
  })

  it('adds none on a version it was not checked on', async () => {
    const { entries } = await compactTurn('1.5.8', '/compact')
    expect(dividers(entries())).toEqual([])
  })
})

describe("agy's tool calls", () => {
  it('show commands, their output, files and diffs, and hide what Sarto shows itself', async () => {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      for (const value of recorded) {
        await client.notify(methods.client.session.update, update(sessionId, value))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    const rows = entries().map((entry) => {
      if (entry.kind !== 'tool') return entry.kind
      const { title, toolKind, status, content, locations, rawInput, description } = entry
      return { title, toolKind, status, content, locations, rawInput, description }
    })
    expect(rows).toEqual([
      {
        title: 'echo hi',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'markdown', markdown: '```\nhi\n```' }],
        locations: [],
        rawInput: 'echo hi',
        description: 'Echo hi',
      },
      {
        title: 'File README.md',
        toolKind: 'read',
        status: 'completed',
        content: [],
        locations: [{ path: '/tmp/agy-probe/ws4/README.md' }],
        rawInput: '{\n  "Path": "/tmp/agy-probe/ws4/README.md"\n}',
        description: undefined,
      },
      {
        title: 'grep -rn "hello" .',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'markdown', markdown: '```\n./README.md:2:hello world\n```' }],
        locations: [],
        rawInput: 'grep -rn "hello" .',
        description: 'Search for hello',
      },
      expect.objectContaining({
        title: 'File README.md',
        toolKind: 'edit',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: '/tmp/agy-probe/ws4/README.md',
            oldText: '# probe\nhello world\n',
            newText: '# probe\ngoodbye world\n',
          },
        ],
      }),
      // A command that exits non-zero fails, as Claude Code's and Codex's do.
      expect.objectContaining({
        title: 'ls /nonexistent-sarto',
        status: 'failed',
        content: [
          {
            type: 'markdown',
            markdown: '```\nls: /nonexistent-sarto: No such file or directory\n```',
          },
        ],
        rawInput: 'ls /nonexistent-sarto',
      }),
      expect.objectContaining({
        title: 'true',
        status: 'completed',
        content: [],
        rawInput: 'true',
      }),
      expect.objectContaining({ title: 'File .', toolKind: 'read', status: 'failed' }),
      expect.objectContaining({ title: 'File notes.txt', toolKind: 'edit', status: 'completed' }),
      // The plan shows in the top bar; a memory write that failed wrote nothing, so it keeps a row.
      // Sarto's tools take the names Claude Code gives them.
      expect.objectContaining({ title: 'mcp__sarto__remember', status: 'failed' }),
      expect.objectContaining({ title: 'mcp__sarto__list_sessions', status: 'completed' }),
    ])
    connection.close()
  })

  it('keep the row of a Sarto call that asked for permission', async () => {
    const call = recorded.find((value) => value.name === 'mcp_sarto_set_plan')!
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      await client.notify(methods.client.session.update, update(sessionId, call))
      await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { ...call, status: 'pending' } as ToolCallUpdate,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
      await client.notify(
        methods.client.session.update,
        update(sessionId, { ...call, sessionUpdate: 'tool_call_update', status: 'completed' }),
      )
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(entries()).toEqual([
      expect.objectContaining({
        kind: 'tool',
        title: 'mcp__sarto__set_plan',
        status: 'completed',
      }),
    ])
    connection.close()
  })
})

describe("agy's Plan mode", () => {
  it('shows no row for the files agy keeps in its own folder, such as its plan', async () => {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      for (const value of planned) {
        await client.notify(methods.client.session.update, update(sessionId, value))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe/plan')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(entries().map((entry) => (entry.kind === 'tool' ? entry.title : entry.kind))).toEqual([
      'mcp__sarto__list_sessions',
      'ls -la',
      'File README.md',
      'git status && git log -n 5',
    ])
    connection.close()
  })
})

/** agy's mode option as its `session/new` sends it, set to `mode`. */
function agyModes(mode: string) {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select' as const,
    currentValue: mode,
    options: [
      { value: 'default', name: 'Default', description: 'Ask before edits and commands.' },
      { value: 'accept-edits', name: 'Accept edits', description: 'Approve file edits.' },
      { value: 'auto', name: 'Auto', description: 'Approve edits and safe commands.' },
      { value: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
    ],
  }
}

type Recorded = { update: unknown } | { ask: { toolCall: unknown; options: unknown } }
const PLAN_TURNS = turns.turns as Recorded[][]

/**
 * agy in Plan mode playing the recorded turns in order, one a prompt: its plan, the plan it
 * rewrote after a note, then the build with its walkthrough. Each file it writes is kept as on disk.
 */
function planSession(version: string, mode: string, answer: PermissionAnswer, from = 0) {
  const files = new Map<string, string>()
  const events: string[] = []
  const approvals: string[] = []
  const queue = PLAN_TURNS.slice(from)
  const agy = connect(version, async (client, sessionId) => {
    for (const event of queue.shift() ?? []) {
      const value = JSON.parse(JSON.stringify(event).replaceAll(turns.sessionId, sessionId))
      if ('ask' in value) {
        await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: value.ask.toolCall,
          options: value.ask.options,
        })
        continue
      }
      const input = value.update.rawInput
      if (value.update.status === 'completed' && typeof input?.Content === 'string') {
        files.set(input.Path, input.Content)
      }
      await client.notify(methods.client.session.update, update(sessionId, value.update))
    }
  })
  const base = threadTarget()
  let thread: ThreadState = base.target.context().thread
  thread = applyPatches(thread, [
    { op: 'session.update', changes: { config: mapConfig([agyModes(mode)], null) } },
  ])
  const plans: PermissionRequest[] = []
  const target: SessionTarget = {
    ...base.target,
    context: () => ({ ...base.target.context(), thread }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      target.apply(request.output)
      if (request.plan === undefined) return { optionId: 'allow' }
      plans.push(request)
      const picked = optionAnswer(answer)
      if (picked !== 'cancelled') {
        const kind = request.options.find((option) => option.id === picked.optionId)!.kind
        target.apply({
          patches: [
            {
              op: 'entry.update',
              id: request.toolEntryId,
              changes: { permissionResult: { optionId: picked.optionId, kind } },
            },
          ],
          effects: [],
        })
      }
      return answer
    },
    send: (text, options) => {
      events.push(`send ${text}`)
      if (options?.approval) approvals.push(text)
    },
    readAgentFile: async (file) => files.get(file) ?? null,
  }
  return {
    ...agy,
    target,
    plans,
    events,
    approvals,
    files,
    mode: () => thread.session.config.find((option) => option.id === 'mode')?.value,
    entries: () => threadEntries(thread),
  }
}

const PLAN_FILE = (sessionId: string) =>
  `/Users/me/.gemini/antigravity-cli/brain/${sessionId}/implementation_plan.md`

async function openPlanSession(session: ReturnType<typeof planSession>) {
  await session.connection.initialize('1.0.0')
  const { sessionId } = await session.connection.newSession('/tmp/agy-probe/plan')
  session.connection.register(sessionId, session.target)
  return sessionId
}

describe("agy's plans in Plan mode", () => {
  it('end a Plan mode turn in a plan card with the plan file agy wrote', async () => {
    const session = planSession('1.5.9', 'accept-edits', 'cancelled')
    const sessionId = await openPlanSession(session)
    // Entering Plan mode from Accept edits, which the card then builds in by default.
    await session.connection.setConfigOption(sessionId, 'mode', 'plan')
    session.target.apply({
      patches: [{ op: 'session.update', changes: { config: mapConfig([agyModes('plan')], null) } }],
      effects: [],
    })
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])

    await vi.waitFor(() => expect(session.plans).toHaveLength(1))
    const [request] = session.plans
    const markdown = session.files.get(PLAN_FILE(sessionId))!
    expect(markdown).toMatch(/^# Implementation Plan/)
    expect(request!.plan).toBe(markdown)
    expect(
      request!.options.map(({ id, kind, preferred, note }) => ({ id, kind, preferred, note })),
    ).toEqual([
      { id: 'exit-plan-default', kind: 'allow_once', preferred: undefined, note: undefined },
      { id: 'exit-plan-accept-edits', kind: 'allow_once', preferred: true, note: undefined },
      { id: 'exit-plan-auto', kind: 'allow_once', preferred: undefined, note: undefined },
      { id: 'keep_planning', kind: 'reject_once', preferred: undefined, note: true },
    ])
    expect(request!.options.slice(0, 3).map((option) => option.name)).toEqual([
      'Default',
      'Accept edits',
      'Auto',
    ])
    const entry = session.entries().find((e) => e.id === request!.toolEntryId)
    expect(entry).toMatchObject({
      kind: 'tool',
      planVersion: 1,
      content: [{ type: 'markdown', markdown }],
    })
    // The card follows agy's reply, which asks for the review.
    expect(session.entries().at(-1)?.id).toBe(request!.toolEntryId)
    session.connection.close()
  })

  it('gives no card outside Plan mode, for a file not marked for review or before 1.5.9', async () => {
    const outside = planSession('1.5.9', 'default', 'cancelled')
    const a = await openPlanSession(outside)
    await outside.connection.prompt(a, [{ type: 'text', text: 'go' }])

    const walkthrough = planSession('1.5.9', 'plan', 'cancelled', 2)
    const b = await openPlanSession(walkthrough)
    await walkthrough.connection.prompt(b, [{ type: 'text', text: 'go' }])

    const older = planSession('1.5.8', 'plan', 'cancelled')
    const c = await openPlanSession(older)
    await older.connection.prompt(c, [{ type: 'text', text: 'go' }])

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(walkthrough.files.size).toBe(1)
    for (const session of [outside, walkthrough, older]) {
      expect(session.plans).toEqual([])
      expect(session.entries().some((e) => e.kind === 'tool' && e.planVersion)).toBe(false)
      session.connection.close()
    }
  })

  it("builds in the chosen mode, then sends what agy's own terminal sends", async () => {
    const session = planSession('1.5.9', 'plan', { optionId: 'exit-plan-auto' })
    const sessionId = await openPlanSession(session)
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])

    await vi.waitFor(() => expect(session.events).toHaveLength(1))
    expect(session.configs).toEqual([{ sessionId, configId: 'mode', value: 'auto' }])
    expect(session.mode()).toBe('auto')
    expect(session.events).toEqual(['send [Approved] implementation_plan.md'])
    expect(session.approvals).toEqual(['[Approved] implementation_plan.md'])
    session.connection.close()
  })

  it('keeps planning in Plan mode with the note, and numbers the plan agy rewrites', async () => {
    const note = 'Name it plus instead of add, and add a JSDoc comment.'
    const session = planSession('1.5.9', 'plan', { optionId: 'keep_planning', note })
    const sessionId = await openPlanSession(session)
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])
    await vi.waitFor(() => expect(session.events).toEqual([`send ${note}`]))
    expect(session.approvals).toEqual([])
    expect(session.configs).toEqual([])
    expect(session.mode()).toBe('plan')

    await session.connection.prompt(sessionId, [{ type: 'text', text: note }])
    await vi.waitFor(() => expect(session.plans).toHaveLength(2))
    const second = session.plans[1]!
    expect(second.plan).toBe(session.files.get(PLAN_FILE(sessionId)))
    expect(second.plan).toContain('plus')
    expect(second.toolEntryId).not.toBe(session.plans[0]!.toolEntryId)
    const entry = session.entries().find((e) => e.id === second.toolEntryId)
    expect(entry).toMatchObject({ kind: 'tool', planVersion: 2 })
    session.connection.close()
  })
})

describe("agy's permission requests", () => {
  it("allow Sarto's pre-approved tools once without a card, and ask for any other", async () => {
    const [plan, remember, list] = requests
    const command = recorded[0]!
    const answers: unknown[] = []
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      const ask = async (toolCall: { toolCallId: string }, options: unknown[]) => {
        const progress = { ...toolCall, status: 'in_progress' }
        await client.notify(methods.client.session.update, update(sessionId, progress))
        const params = { sessionId, toolCall, options } as never
        answers.push(await client.request(methods.client.session.requestPermission, params))
        const done = { ...toolCall, sessionUpdate: 'tool_call_update', status: 'completed' }
        await client.notify(methods.client.session.update, update(sessionId, done))
      }
      await ask(plan!.toolCall, plan!.options)
      await ask(list!.toolCall, list!.options)
      await ask(remember!.toolCall, remember!.options)
      await ask(command, plan!.options)
    })
    await connection.initialize('1.0.0')
    // The set Claude Code and Codex are given for Sarto's service; here without the memory write.
    const { sessionId } = await connection.newSession('/tmp/agy-probe', {
      mcpServers: [
        {
          type: 'http',
          name: 'sarto',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
          autoAllow: ['set_plan', 'list_sessions'],
        },
        { type: 'http', name: 'other', url: 'http://127.0.0.1:2/mcp', headers: [], autoAllow: [] },
      ],
    })
    const { target, asked, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(answers).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
    ])
    // Only the memory write outside the set and the command waited for the user.
    expect(asked).toEqual([remember!.toolCall.toolCallId, command.toolCallId])
    expect(entries().map((entry) => (entry.kind === 'tool' ? entry.title : entry.kind))).toEqual([
      'mcp__sarto__list_sessions',
      'mcp__sarto__remember',
      'echo hi',
    ])
    connection.close()
  })
})

/** A call of Sarto's gateway as agy 1.5.14 sends it, every update repeating its name and input. */
function gatewayCall(toolCallId: string, tool: string, args?: Record<string, unknown>) {
  const rawInput = { tool, ...(args ? { arguments: args } : {}), toolSummary: `Use ${tool}` }
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'mcp_sarto_call_sarto_tool',
    args: rawInput,
    status: 'pending',
    kind: 'other',
    title: 'Run mcp_sarto_call_sarto_tool',
    rawInput,
  }
}

describe("agy's calls through Sarto's gateway", () => {
  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  async function run(calls: ReturnType<typeof gatewayCall>[], autoAllow: string[]) {
    const answers: unknown[] = []
    const { connection } = connect('1.5.14', async (client, sessionId) => {
      for (const call of calls) {
        await client.notify(methods.client.session.update, update(sessionId, call))
        const params = { sessionId, toolCall: call, options: OPTIONS } as never
        answers.push(await client.request(methods.client.session.requestPermission, params))
        const done = { ...call, sessionUpdate: 'tool_call_update', status: 'completed' }
        await client.notify(methods.client.session.update, update(sessionId, done))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe', {
      mcpServers: [
        { type: 'http', name: 'sarto', url: 'http://127.0.0.1:1/mcp', headers: [], autoAllow },
      ],
    })
    const { target, asked, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    return { answers, asked, entries: entries() }
  }

  // Allowing the gateway itself would run any tool behind it without the user.
  it('ask, show and hide as the tool they run, and a lookup runs without a card', async () => {
    const list = gatewayCall('c1', 'list_sessions', {})
    const terminal = gatewayCall('c2', 'terminal_run', { command: 'npm test' })
    const lookup = gatewayCall('c3', 'device_tap')
    const plan = gatewayCall('c4', 'set_plan', { steps: [{ content: 'A', status: 'pending' }] })
    const { answers, asked, entries } = await run(
      [list, terminal, lookup, plan],
      ['set_plan', 'list_sessions', 'read_sarto_guide'],
    )
    expect(answers).toEqual(Array(4).fill({ outcome: { outcome: 'selected', optionId: 'allow' } }))
    expect(asked).toEqual(['c2'])
    const rows = entries.map((entry) =>
      entry.kind === 'tool' ? { title: entry.title, input: entry.rawInput } : entry.kind,
    )
    // The plan shows in the top bar, as a direct call of it does.
    expect(rows).toEqual([
      { title: 'mcp__sarto__list_sessions', input: expect.not.stringContaining('"tool"') },
      { title: 'mcp__sarto__terminal_run', input: 'npm test' },
      { title: 'mcp__sarto__call_sarto_tool', input: expect.stringContaining('"device_tap"') },
    ])
  })

  it("ask for a lookup when Sarto's own server is not the session's", async () => {
    const { asked } = await run([gatewayCall('c1', 'device_tap')], [])
    expect(asked).toEqual(['c1'])
  })
})

describe("agy's edit requests", () => {
  const file = edit.toolCall.content[0]!.path

  /** The content of the card for agy's `edit_file` request, with `files` as the project's. */
  async function cardDiff(files: Record<string, string>, toolCall: object = edit.toolCall) {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      const params = { sessionId, toolCall, options: edit.options } as never
      await client.request(methods.client.session.requestPermission, params)
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe/ws4')
    const { target, entries } = threadTarget(files)
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    const entry = entries().find((e) => e.kind === 'tool')
    return entry?.kind === 'tool' ? entry.content : null
  }

  it('draw the whole file, as the finished call does, not the snippet it replaces', async () => {
    expect(await cardDiff({ [file]: edit.file })).toEqual([edit.finished])
  })

  it('draw the snippet when the file cannot be read, or lacks the target or has it twice', async () => {
    const snippet = edit.toolCall.content
    expect(await cardDiff({})).toEqual(snippet)
    expect(await cardDiff({ [file]: 'line one\nline 3\n' })).toEqual(snippet)
    expect(await cardDiff({ [file]: 'line three\nand line three\n' })).toEqual(snippet)
  })

  it('put the replacement in as written, whatever characters it holds', async () => {
    const toolCall = {
      ...edit.toolCall,
      rawInput: { ...edit.toolCall.rawInput, Replacement: "$& $' $$ line three" },
    }
    const [diff] = (await cardDiff({ [file]: edit.file }, toolCall)) as { newText: string }[]
    expect(diff!.newText).toBe(
      "line one\nline two\n$& $' $$ line three\nline four\nline five\nline six\n",
    )
  })
})

describe("agy's ACP mode", () => {
  it('takes HTTP MCP servers, titles its sessions and names its plan from 1.5.9', async () => {
    const { connection, accounts } = connect('1.5.9')
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.mcpHttp).toBe(true)
    expect(init.capabilities.ownTitles).toBe('sent')
    await connection.newSession('/repo')
    expect(accounts).toEqual(['Google AI Pro'])
    connection.close()
  })

  it('shows the sign-in by the plan its answers name, whatever its auth state file says', async () => {
    const { connection, signIns } = connect('1.5.9', undefined, [
      TIER,
      { ...TIER, name: 'Gemini Enterprise Standard', id: 'gcp-ge-standard-tier' },
      null,
    ])
    await connection.initialize('1.0.0')
    await connection.newSession('/repo')
    await connection.newSession('/repo')
    // An API key or a cloud project has no plan: the answer shows no sign-in of Google's.
    await connection.newSession('/repo')
    expect(signIns).toEqual(['oauth-personal', 'oauth-business', null])
    connection.close()
  })

  it('reads none of it on an earlier version', async () => {
    const { connection, accounts, signIns } = connect('1.4.3')
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.mcpHttp).toBe(false)
    expect(init.capabilities.ownTitles).toBeNull()
    expect(connection.unpromptedSessions).toBe(false)
    await connection.newSession('/repo')
    expect(accounts).toEqual([])
    expect(signIns).toEqual([])
    connection.close()
  })

  it('opens and closes hidden sessions to read, and refuses to prompt one', async () => {
    const { connection, prompted, closed } = connect('1.5.9')
    await connection.initialize('1.0.0')
    expect(connection.unpromptedSessions).toBe(true)
    // No hidden session that is prompted: reports, titles and summaries skip it.
    expect(connection.hiddenSessions).toBe(false)

    const hidden = await connection.newSession('/tmp', { hidden: 'options' })
    await expect(
      connection.prompt(hidden.sessionId, [{ type: 'text', text: 'hi' }]),
    ).rejects.toThrow(/never prompted/)
    await expect(connection.collect(hidden.sessionId, '/usage')).rejects.toThrow(/never prompted/)
    expect(prompted).toEqual([])
    await connection.removeHidden(hidden.sessionId, () => {})
    expect(closed).toEqual([hidden.sessionId])

    // A session the user sees is prompted as usual.
    const shown = await connection.newSession('/repo')
    await connection.prompt(shown.sessionId, [{ type: 'text', text: 'hi' }])
    expect(prompted).toEqual([shown.sessionId])
    connection.close()
  })
})

/**
 * agy behind the session router, which names the session flag it found in `agy acp --help`: each
 * `session/resume` starts the session's process again, at agy's own model and in Default, as agy
 * 1.5.9 does. `turn` holds a prompt open until the test lets it end.
 */
function flaggedAgy(
  version: string,
  flag: string | null,
  refusesFlag = false,
  defaults: { model?: string; thought_level?: string; mode?: string } = {},
) {
  const sent: { method: string; params: Record<string, unknown> }[] = []
  let turn: Promise<void> = Promise.resolve()
  let during: ((client: AgentContext, sessionId: string) => Promise<void>) | null = null
  let settingConfig: ((configId: string, value: string) => Promise<void> | void) | null = null
  const baseValues = {
    model: defaults.model ?? 'gemini',
    thought_level: defaults.thought_level ?? 'high',
    mode: defaults.mode ?? 'default',
  }
  const values = { ...baseValues }
  const options = () => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: values.model,
      options: [
        { value: 'gemini', name: 'Gemini' },
        { value: 'claude', name: 'Claude' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: values.thought_level,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    agyModes(values.mode),
  ]
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [],
      ...(flag ? { _meta: { 'dev.sarto/session-flag': flag } } : {}),
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      sent.push({ method: 'new', params: ctx.params as never })
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      if (refusesFlag && meta?.['dev.sarto/session-flag']) throw new Error('agy exited')
      return { sessionId: 's-1', configOptions: options() }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      sent.push({ method: 'resume', params: ctx.params as never })
      Object.assign(values, baseValues)
      return { configOptions: options() }
    })
    .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
      const { configId, value } = ctx.params as { configId: keyof typeof values; value: string }
      sent.push({ method: `set ${configId}=${value}`, params: ctx.params as never })
      await settingConfig?.(configId, value)
      values[configId] = value
      return { configOptions: options() }
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      sent.push({ method: 'prompt', params: ctx.params as never })
      await during?.(ctx.client, ctx.params.sessionId)
      await turn
      return { stopReason: 'end_turn' as const }
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agentId: 'antigravity',
    name: 'Google Antigravity',
  })
  const hold = () => {
    let release!: () => void
    turn = new Promise((resolve) => (release = resolve))
    return release
  }
  const send = (run: (client: AgentContext, sessionId: string) => Promise<void>) => {
    during = run
  }
  const onSetConfig = (run: ((configId: string, value: string) => Promise<void> | void) | null) => {
    settingConfig = run
  }
  return {
    connection,
    sent,
    hold,
    send,
    onSetConfig,
    methods: () => sent.map((item) => item.method),
  }
}

const FULL = 'dangerously-skip-permissions'
const MCP = [{ type: 'http' as const, name: 'sarto', url: 'http://127.0.0.1:1/mcp', headers: [] }]

const valueOf = (config: { id: string; value: unknown }[], id: string) =>
  config.find((option) => option.id === id)?.value

describe("agy's full access", () => {
  it("lists Full access after agy's modes only from 1.5.9 with the flag the router found", async () => {
    for (const [version, flag, listed] of [
      ['1.5.9', '--dangerously-skip-permissions', true],
      ['1.5.9', null, false],
      ['1.5.8', '--dangerously-skip-permissions', false],
    ] as const) {
      const { connection } = flaggedAgy(version, flag)
      await connection.initialize('1.0.0')
      const { config } = await connection.newSession('/repo')
      const mode = config.find((option) => option.id === 'mode')!
      const choices = mode.choices!.map((choice) => choice.value)
      expect(choices).toEqual(
        listed
          ? ['default', 'accept-edits', 'auto', 'plan', FULL]
          : ['default', 'accept-edits', 'auto', 'plan'],
      )
      if (listed) expect(mode.choices!.at(-1)!.name).toBe('Full access')
      connection.close()
    }
  })

  it('localizes all 5 Antigravity mode names and descriptions when host locale is zh-CN', async () => {
    setLocale('zh-CN')
    const { connection } = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    try {
      await connection.initialize('1.0.0')
      const { config } = await connection.newSession('/repo')
      const mode = config.find((option) => option.id === 'mode')!
      expect(mode.choices).toEqual([
        { value: 'default', name: '默认', description: '改动和命令先问' },
        { value: 'accept-edits', name: '接受编辑', description: '工作区里的文件改动不问' },
        {
          value: 'auto',
          name: '自动',
          description: '改动和安全的命令不问，不可撤回的操作先问',
        },
        { value: 'plan', name: '计划', description: '先仔细计划再动手' },
        {
          value: FULL,
          name: '完全访问',
          description: '什么都不问。两轮之间、它在跑的命令结束后生效，会重启 agy',
        },
      ])
    } finally {
      setLocale('en')
      connection.close()
    }
  })

  it("restarts the session's agy with the flag and back, keeping its values, in Default", async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'low')
    await connection.setConfigOption(sessionId, 'mode', 'plan')
    sent.length = 0

    const full = await connection.setConfigOption(sessionId, 'mode', FULL)
    // Entering it leaves Plan mode: agy comes back in Default, which full access holds.
    expect(agy.methods()).toEqual(['resume', 'set model=claude', 'set thought_level=low'])
    const resume = sent[0]!.params
    expect(resume).toMatchObject({ sessionId, cwd: '/repo' })
    expect((resume.mcpServers as { name: string }[]).map((server) => server.name)).toEqual([
      'sarto',
    ])
    expect((resume._meta as Record<string, unknown>)['dev.sarto/session-flag']).toBe(true)
    expect([valueOf(full, 'model'), valueOf(full, 'thought_level'), valueOf(full, 'mode')]).toEqual(
      ['claude', 'low', FULL],
    )
    sent.length = 0

    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(agy.methods()).toEqual([
      'resume',
      'set model=claude',
      'set thought_level=low',
      'set mode=auto',
    ])
    expect(
      (sent[0]!.params._meta as Record<string, unknown> | undefined)?.['dev.sarto/session-flag'],
    ).toBeUndefined()
    expect(valueOf(auto, 'mode')).toBe('auto')
    expect(auto.find((option) => option.id === 'mode')!.choices!.at(-1)!.value).toBe(FULL)
    connection.close()
  })

  it('opens a session asked for in full access with the flag, without a restart', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo', { fullAccess: true })
    expect(agy.methods()).toEqual(['new'])
    expect((sent[0]!.params._meta as Record<string, unknown>)['dev.sarto/session-flag']).toBe(true)
    expect(valueOf(config, 'mode')).toBe(FULL)
    sent.length = 0

    await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(agy.methods()).toEqual([])
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(agy.methods()).toEqual(['resume', 'set mode=auto'])
    expect(valueOf(auto, 'mode')).toBe('auto')
    connection.close()
  })

  it('opens without the flag when agy will not start with it, or the router found none', async () => {
    const refused = flaggedAgy('1.5.9', '--dangerously-skip-permissions', true)
    await refused.connection.initialize('1.0.0')
    const opened = await refused.connection.newSession('/repo', { fullAccess: true })
    expect(refused.methods()).toEqual(['new', 'new'])
    expect(refused.sent[1]!.params._meta).toBeUndefined()
    expect(valueOf(opened.config, 'mode')).toBe('default')
    refused.connection.close()

    const unlisted = flaggedAgy('1.5.9', null)
    await unlisted.connection.initialize('1.0.0')
    await unlisted.connection.newSession('/repo', { fullAccess: true })
    expect(unlisted.sent[0]!.params._meta).toBeUndefined()
    unlisted.connection.close()
  })

  it('switches only once the running turn ends, and a later choice replaces it', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let release = agy.hold()
    let turn = connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(config, 'mode')).toBe('default')
    expect(agy.methods()).toEqual(['prompt'])
    release()
    await turn
    // The restart came before the turn's end reached the session.
    expect(agy.methods()).toEqual(['prompt', 'resume'])
    expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL)
    sent.length = 0

    release = agy.hold()
    turn = connection.prompt(sessionId, [{ type: 'text', text: 'go on' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    await connection.setConfigOption(sessionId, 'mode', 'accept-edits')
    await connection.setConfigOption(sessionId, 'mode', FULL)
    release()
    await turn
    // Back to where it was: nothing restarts.
    expect(agy.methods()).toEqual(['prompt'])
    expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL)
    connection.close()
  })

  it('keeps showing full access when agy reports its own mode', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const config = await connection.setConfigOption(sessionId, 'mode', FULL)
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    // What agy says of its mode while its process runs with the flag changes nothing shown.
    agy.send(async (client, id) => {
      await client.notify(
        methods.client.session.update,
        update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' }),
      )
      await client.notify(
        methods.client.session.update,
        update(id, { sessionUpdate: 'config_option_update', configOptions: [agyModes('default')] }),
      )
    })
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
    expect(mode.value).toBe(FULL)
    expect(mode.choices!.at(-1)!.value).toBe(FULL)
    connection.close()
  })

  it('restores a thought level set just before a full access switch, not the one before it', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      thought_level: 'medium',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    sent.length = 0

    let releaseThought: (() => void) | null = null
    agy.onSetConfig(async (configId, value) => {
      if (configId !== 'thought_level' || value !== 'high' || releaseThought) return
      await new Promise<void>((resolve) => (releaseThought = resolve))
    })

    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'high')
    const switchingFull = connection.setConfigOption(sessionId, 'mode', FULL)

    await vi.waitFor(() => expect(releaseThought).not.toBeNull())
    // The restart waits until thought_level=high has answered.
    expect(agy.methods()).toEqual(['set thought_level=high'])

    releaseThought!()
    const [afterThought, afterFull] = await Promise.all([settingThought, switchingFull])

    expect(valueOf(afterThought, 'thought_level')).toBe('high')
    expect(agy.methods()).toEqual(['set thought_level=high', 'resume', 'set thought_level=high'])
    expect(valueOf(afterFull, 'thought_level')).toBe('high')
    expect(valueOf(afterFull, 'mode')).toBe(FULL)
    connection.close()
  })

  it('runs a queued full access switch after a change before it fails', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      thought_level: 'medium',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    sent.length = 0

    let releaseFailure: (() => void) | null = null
    agy.onSetConfig(async (configId, value) => {
      if (configId !== 'thought_level' || value !== 'high') return
      await new Promise<void>((resolve) => (releaseFailure = resolve))
      throw new RequestError(-32603, 'invalid thought level')
    })

    const failed = connection.setConfigOption(sessionId, 'thought_level', 'high')
    const switchingFull = connection.setConfigOption(sessionId, 'mode', FULL)

    await vi.waitFor(() => expect(releaseFailure).not.toBeNull())
    expect(agy.methods()).toEqual(['set thought_level=high'])

    releaseFailure!()
    await expect(failed).rejects.toThrow(/invalid thought level/)
    const afterFull = await switchingFull

    expect(agy.methods()).toEqual(['set thought_level=high', 'resume'])
    expect(valueOf(afterFull, 'thought_level')).toBe('medium')
    expect(valueOf(afterFull, 'mode')).toBe(FULL)
    connection.close()
  })

  it('waits for a change in flight before the full access switch a turn held', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      thought_level: 'medium',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    const releaseTurn = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'work' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    // Asked during the turn, so it waits for the turn's end.
    await connection.setConfigOption(sessionId, 'mode', FULL)

    let releaseThought: (() => void) | null = null
    agy.onSetConfig(async (configId, value) => {
      if (configId !== 'thought_level' || value !== 'high' || releaseThought) return
      await new Promise<void>((resolve) => (releaseThought = resolve))
    })

    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'high')
    await vi.waitFor(() => expect(releaseThought).not.toBeNull())
    releaseTurn()

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(agy.methods()).toEqual(['prompt', 'set thought_level=high'])

    releaseThought!()
    await Promise.all([settingThought, turn])

    expect(agy.methods()).toEqual([
      'prompt',
      'set thought_level=high',
      'resume',
      'set thought_level=high',
    ])
    const finalConfig = target.context().thread.session.config
    expect(valueOf(finalConfig, 'thought_level')).toBe('high')
    expect(valueOf(finalConfig, 'mode')).toBe(FULL)
    connection.close()
  })

  it('allows tools at once while full access waits for the turn to end, until it is taken back', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const asked: string[] = []
    const base = threadTarget()
    const target: SessionTarget = {
      ...base.target,
      requestPermission: async (request) => {
        asked.push(request.toolCallId)
        base.target.apply(request.output)
        return { optionId: 'deny' }
      },
    }
    const config = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)

    let client!: AgentContext
    agy.send(async (agent) => {
      client = agent
    })
    const release = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => expect(client).toBeDefined())

    const queued = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(queued.find((o) => o.id === 'mode')?.pending).toEqual({ value: FULL, wait: 'turn' })

    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]
    const askTool = (toolCallId: string, command: string) =>
      client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          title: command,
          rawInput: { CommandLine: command },
        },
        options,
      } as never)

    expect(await askTool('tc-full-pending', 'rm -rf tmp-out')).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
    expect(asked).toEqual([])

    // Taken back before the turn ended: the next request asks again.
    await connection.setConfigOption(sessionId, 'mode', 'default')
    expect(await askTool('tc-after-cancel', 'echo hi')).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(asked).toEqual(['tc-after-cancel'])

    release()
    await turn
    connection.close()
  })

  it('keeps pending full access intact when switching to another non-full mode fails RPC', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const initial = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config: initial } }], effects: [] })
    connection.register(sessionId, target)

    const releaseTurn = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'work' }])
    await vi.waitFor(() => expect(agy.methods()).toContain('prompt'))

    const queued = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(queued.find((o) => o.id === 'mode')?.pending).toEqual({ value: FULL, wait: 'turn' })

    // Switching to another non-full mode fails RPC: pending Full access must NOT be dropped silently.
    agy.onSetConfig(async (configId, value) => {
      if (configId === 'mode' && value === 'plan') {
        throw new RequestError(-32603, 'plan switch failed')
      }
    })
    await expect(connection.setConfigOption(sessionId, 'mode', 'plan')).rejects.toThrow(
      /plan switch failed/,
    )

    // When the turn finishes, the still-pending Full access switch completes instead of leaving stale UI.
    agy.onSetConfig(async () => {})
    releaseTurn()
    await turn
    await vi.waitFor(() => {
      const cfg = target.context().thread.session.config
      expect(valueOf(cfg, 'mode')).toBe(FULL)
      expect(cfg.find((o) => o.id === 'mode')?.pending).toBeUndefined()
    })
    connection.close()
  })
})

describe("agy's system prompt", () => {
  const GUIDE = '<sarto-guide>\nYou are working in Sarto.\n</sarto-guide>'

  it('takes the guide and memory in its new session, not ahead of a prompt', async () => {
    const { connection, opened } = connect('1.5.9')
    await connection.initialize('1.0.0')
    expect(connection.systemPromptAppend).toBe(true)
    await connection.newSession('/repo', { systemPromptAppend: GUIDE })
    expect(opened).toEqual([
      { method: 'new', meta: { antigravity: { systemPrompt: { append: GUIDE } } } },
    ])
    connection.close()
  })

  it('sends nothing when the host has no text, and keeps the session as it is on load and resume', async () => {
    const { connection, opened } = connect('1.5.9')
    await connection.initialize('1.0.0')
    await connection.newSession('/repo')
    // agy stores it with the session, so the session's later opens pass it no more.
    await connection.loadSession('s-1', '/repo', { systemPromptAppend: GUIDE })
    await connection.resumeSession('s-1', '/repo', { systemPromptAppend: GUIDE })
    expect(opened).toEqual([
      { method: 'new', meta: undefined },
      { method: 'load', meta: undefined },
      { method: 'resume', meta: undefined },
    ])
    connection.close()
  })

  it('stays unused before 1.5.9 and where agy does not declare it', async () => {
    for (const [version, declared] of [
      ['1.5.8', true],
      ['1.5.9', false],
    ] as const) {
      const { connection, opened } = connect(version, undefined, [], declared)
      await connection.initialize('1.0.0')
      expect(connection.systemPromptAppend).toBe(false)
      await connection.newSession('/repo', { systemPromptAppend: GUIDE })
      expect(opened).toEqual([{ method: 'new', meta: undefined }])
      connection.close()
    }
  })
})

const WAITING = 'the running prompt is waiting for a permission or question answer'
const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

/**
 * agy 1.5.15 as measured: a prompt sent while one runs ends that one with `end_turn` and is
 * answered itself, one sent while a card waits for the user is refused, and a cancel ends the
 * prompt that runs. A prompt runs until the test ends it, or a later prompt or a cancel does.
 */
function steeringAgy(version = '1.5.15') {
  const prompts: string[] = []
  const state = { asking: false }
  let running: ((reason: 'end_turn' | 'cancelled') => void) | null = null
  let client: AgentContext | null = null
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      if (state.asking) throw new RequestError(-32603, `${WAITING}; answer it first`)
      const [block] = ctx.params.prompt
      prompts.push(block?.type === 'text' ? block.text : '')
      client = ctx.client
      running?.('end_turn')
      const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
        running = resolve
      })
      return { stopReason, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, () => {
      running?.('cancelled')
      running = null
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agentId: 'antigravity',
    name: 'Google Antigravity',
  })
  return {
    connection,
    prompts,
    state,
    say: (text: string) =>
      client!.notify(
        methods.client.session.update,
        update('s-1', {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        }),
      ),
    end: () => {
      running?.('end_turn')
      running = null
    },
  }
}

const text = (value: string) => [{ type: 'text' as const, text: value }]

describe("agy's steering", () => {
  it('takes a message into the running turn, which ends with the last prompt and both their tokens', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    expect((await connection.initialize('1.0.0')).capabilities.steering).toBe(true)
    const { sessionId } = await connection.newSession('/repo')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    let ended = false
    const turn = connection.prompt(sessionId, text('go')).finally(() => (ended = true))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))

    await expect(connection.steer(sessionId, text('and this'))).resolves.toBe('injected')
    expect(agy.prompts).toEqual(['go', 'and this'])
    await agy.say('Both done.')
    // agy answered the first prompt as it took the second; the turn is the second's too.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ended).toBe(false)
    agy.end()
    const result = await turn
    expect(result.stopReason).toBe('end_turn')
    expect(result.tokens).toMatchObject({ total: 24, output: 4 })
    const replies = thread.entries().filter((entry) => entry.kind === 'agent')
    expect(replies.map((entry) => entry.kind === 'agent' && entry.markdown)).toEqual(['Both done.'])
    connection.close()
  })

  it('leaves the message out with no turn running, or while a card waits for the user', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, threadTarget().target)
    await expect(connection.steer(sessionId, text('early'))).resolves.toBe('promptRequired')
    expect(agy.prompts).toEqual([])

    const turn = connection.prompt(sessionId, text('go'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))
    agy.state.asking = true
    await expect(connection.steer(sessionId, text('meanwhile'))).resolves.toBe('promptRequired')
    agy.state.asking = false
    agy.end()
    const result = await turn
    expect(result).toMatchObject({ stopReason: 'end_turn', tokens: { total: 12 } })
    expect(agy.prompts).toEqual(['go'])
    await expect(connection.steer(sessionId, text('late'))).resolves.toBe('promptRequired')
    connection.close()
  })

  it('cancels the turn in the prompt steered into it', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, threadTarget().target)
    const turn = connection.prompt(sessionId, text('go'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))
    await expect(connection.steer(sessionId, text('more'))).resolves.toBe('injected')
    await connection.cancel(sessionId)
    expect((await turn).stopReason).toBe('cancelled')
    connection.close()
  })

  it('is not offered before 1.5.15', async () => {
    const { connection } = steeringAgy('1.5.14')
    expect((await connection.initialize('1.0.0')).capabilities.steering).toBe(false)
    connection.close()
  })
})

const DAEMON = {
  CommandLine: 'python3 -m http.server 8765',
  IsDaemon: true,
  WaitMsBeforeAsync: 1000,
  toolSummary: 'Start HTTP server',
}

/** agy's `run_command` call of the server as 1.5.15 reports it, with `result` as its content. */
function daemon(status: 'in_progress' | 'completed' | 'failed', result?: string) {
  return {
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId: 'call-1',
    name: 'run_command',
    kind: 'execute',
    title: DAEMON.CommandLine,
    rawInput: DAEMON,
    status,
    ...(result === undefined
      ? {}
      : { content: [{ type: 'content', content: { type: 'text', text: result } }] }),
  }
}

/** A thread target that also keeps the effects applied to it. */
function recording() {
  const thread = threadTarget()
  const effects: MapperEffect[] = []
  const apply = thread.target.apply
  thread.target.apply = (output) => {
    effects.push(...output.effects)
    apply(output)
  }
  const last = <K extends MapperEffect['kind']>(kind: K) =>
    effects.findLast((effect): effect is Extract<MapperEffect, { kind: K }> => effect.kind === kind)
  const row = () => thread.entries().find((entry) => entry.id === 't:call-1')
  return { ...thread, effects, last, row }
}

describe("agy's commands that outlive their turn", () => {
  it("keep a server's call running past its turn on the board, until agy reports its end", async () => {
    let client!: AgentContext
    const { connection } = connect('1.5.15', async (agent, sessionId) => {
      client = agent
      await agent.notify(methods.client.session.update, update(sessionId, daemon('in_progress')))
      // A command that ends in its turn is no task.
      const echo = {
        ...daemon('in_progress'),
        toolCallId: 'call-2',
        rawInput: { CommandLine: 'echo hi' },
      }
      await agent.notify(methods.client.session.update, update(sessionId, echo))
      await agent.notify(
        methods.client.session.update,
        update(sessionId, { ...echo, sessionUpdate: 'tool_call_update', status: 'completed' }),
      )
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, text('serve it'))

    expect(thread.row()).toMatchObject({ status: 'in_progress' })
    expect(thread.last('tasks')?.tasks).toEqual([
      {
        id: 'call-1',
        kind: 'shell',
        title: 'Start HTTP server',
        command: 'python3 -m http.server 8765',
        status: 'running',
        startedAt: expect.any(Number),
        endedAt: null,
        summary: null,
        entryId: 't:call-1',
      },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: true, listed: false })

    // The server stops between turns, and agy says so on the call that started it.
    const output = 'Serving HTTP on :: port 8765 (http://[::]:8765/) ...\r\n'
    await client.notify(
      methods.client.session.update,
      update(
        sessionId,
        daemon(
          'failed',
          `Command was terminated by signal or canceled.\n\nCommand output:\n${output}`,
        ),
      ),
    )
    await vi.waitFor(() => expect(thread.row()).toMatchObject({ status: 'failed' }))
    expect(thread.row()).toMatchObject({
      content: [
        {
          type: 'markdown',
          markdown: '```\nServing HTTP on :: port 8765 (http://[::]:8765/) ...\n```',
        },
      ],
    })
    expect(thread.last('tasks')?.tasks).toMatchObject([
      {
        id: 'call-1',
        status: 'failed',
        endedAt: expect.any(Number),
        summary: 'Command was terminated by signal or canceled.',
      },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
    connection.close()
  })

  it('end in a later turn, on the call that started them', async () => {
    let turns = 0
    const { connection } = connect('1.5.15', async (agent, sessionId) => {
      const value =
        ++turns === 1
          ? daemon('in_progress')
          : daemon('completed', 'Command exited with code 0.\n\nCommand output:\nfinished-bg\r\n')
      await agent.notify(methods.client.session.update, update(sessionId, value))
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, text('start it'))
    expect(thread.last('backgroundRunning')).toMatchObject({ running: true })

    await connection.prompt(sessionId, text('anything else?'))
    expect(thread.row()).toMatchObject({
      status: 'completed',
      content: [{ type: 'markdown', markdown: '```\nfinished-bg\n```' }],
    })
    expect(thread.last('tasks')?.tasks).toMatchObject([
      { id: 'call-1', status: 'completed', summary: 'Command exited with code 0.' },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
    connection.close()
  })

  it('hold a switch of full access until they end, since the restart would stop them', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    let client!: AgentContext
    agy.send(async (agent, id) => {
      client = agent
      await agent.notify(methods.client.session.update, update(id, daemon('in_progress')))
    })
    await connection.prompt(sessionId, text('serve it'))
    sent.length = 0

    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(config, 'mode')).toBe('default')
    expect(agy.methods()).toEqual([])
    await client.notify(methods.client.session.update, update(sessionId, daemon('failed')))
    await vi.waitFor(() =>
      expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL),
    )
    expect(agy.methods()).toEqual(['resume'])
    connection.close()
  })

  it('drains chained config changes before sending a prompt', async () => {
    const order: string[] = []
    let releaseFirst: (() => void) | null = null
    let releaseSecond: (() => void) | null = null
    const app = agent({ name: 'agy-config-drain' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.15' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 's-1',
        configOptions: [agyModes('default')],
      }))
      .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
        const value = String(ctx.params.value)
        order.push(`config:start:${value}`)
        await new Promise<void>((resolve) => {
          if (value === 'auto') releaseFirst = resolve
          else releaseSecond = resolve
        })
        order.push(`config:end:${value}`)
        return { configOptions: [agyModes(value)] }
      })
      .onRequest(methods.agent.session.prompt, () => {
        order.push('prompt')
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')

    const first = connection.setConfigOption(sessionId, 'mode', 'auto')
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull())

    // Prompt starts waiting behind the first config change, then a second change chains behind it.
    const prompting = connection.prompt(sessionId, text('run'))
    const second = connection.setConfigOption(sessionId, 'mode', 'plan')

    releaseFirst!()
    await first
    await vi.waitFor(() => expect(releaseSecond).not.toBeNull())
    expect(order).toEqual(['config:start:auto', 'config:end:auto', 'config:start:plan'])

    releaseSecond!()
    await Promise.all([second, prompting])
    expect(order).toEqual([
      'config:start:auto',
      'config:end:auto',
      'config:start:plan',
      'config:end:plan',
      'prompt',
    ])
    connection.close()
  })

  it('scopes clean-resume restart suppression to replay/first hit and never swallows live prompt text', async () => {
    const restartText =
      'All your subagents and background tasks have been stopped due to server restart.'
    let loadMode: 'replay-two' | 'replay-one' = 'replay-two'
    const app = agent({ name: 'agy-clean-resume' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, load: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.17' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        const sid = ctx.params.sessionId
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'notice',
            severity: 'info',
            title: restartText,
          } as unknown as SessionUpdate,
        })
        if (loadMode === 'replay-two') {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'notice',
              severity: 'info',
              title: restartText,
            } as unknown as SessionUpdate,
          })
        }
        return {}
      })
      .onRequest(methods.agent.session.resume, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        // Live user/agent chunks quoting the exact restart text must never be swallowed.
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: restartText },
          },
        })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    await connection.initialize('1.0.0')

    // Clean load suppresses only the first replayed restart notice, then closes the window.
    const t1 = threadTarget()
    connection.register('s-clean', t1.target)
    await connection.loadSession('s-clean', '/repo', { afterCleanIdleRelease: true })
    await vi.waitFor(() => expect(t1.entries().filter((e) => e.kind === 'notice')).toHaveLength(1))

    // Non-clean load explicitly clears any stale clean-resume state and does NOT suppress.
    loadMode = 'replay-one'
    const t2 = threadTarget()
    connection.register('s-dirty', t2.target)
    await connection.resumeSession('s-dirty', '/repo', { afterCleanIdleRelease: true })
    await connection.loadSession('s-dirty', '/repo', { afterCleanIdleRelease: false })
    await vi.waitFor(() => expect(t2.entries().filter((e) => e.kind === 'notice')).toHaveLength(1))

    // Clean resume followed by a live prompt never swallows agent_message_chunk quoting the notice.
    const t3 = threadTarget()
    connection.register('s-prompt', t3.target)
    await connection.resumeSession('s-prompt', '/repo', { afterCleanIdleRelease: true })
    await connection.prompt('s-prompt', text('Explain the message'))
    expect(t3.entries().some((e) => e.kind === 'agent' && e.markdown.includes(restartText))).toBe(
      true,
    )

    // Unregister clears clean-resume state cleanly.
    await connection.resumeSession('s-unreg', '/repo', { afterCleanIdleRelease: true })
    connection.unregister('s-unreg')
    connection.reopen('s-unreg')
    const t4 = threadTarget()
    connection.register('s-unreg', t4.target)
    await connection.loadSession('s-unreg', '/repo')
    await vi.waitFor(() => expect(t4.entries().filter((e) => e.kind === 'notice')).toHaveLength(1))

    connection.close()
  })
})

describe("agy's steered /compact and error notices", () => {
  it('emits a compaction divider once when /compact is steered into an open prompt', async () => {
    interface OpenPrompt {
      text: string
      client: AgentContext
      sessionId: string
      resolve: (reason: 'end_turn' | 'cancelled') => void
    }
    const prompts: OpenPrompt[] = []
    let active: OpenPrompt | null = null
    const app = agent({ name: 'agy-steered-compact' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-compact-1' }))
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const promptText = ctx.params.prompt
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        active?.resolve('end_turn')
        const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
          const entry: OpenPrompt = {
            text: promptText,
            client: ctx.client,
            sessionId: ctx.params.sessionId,
            resolve,
          }
          active = entry
          prompts.push(entry)
        })
        return { stopReason }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // Case 1: steered /compact followed by another steered prompt emits divider once,
    // and resolving the chain later does not emit a duplicate divider.
    const turn1 = connection.prompt(sessionId, text('run work'))
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    await prompts[0]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 1_050_000,
        size: 1_048_576,
      }),
    )
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]!.text).toBe('/compact')
    await prompts[1]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 31_366,
        size: 1_048_576,
      }),
    )
    expect(await connection.steer(sessionId, text('follow up'))).toBe('injected')
    await vi.waitFor(() => expect(prompts).toHaveLength(3))
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
    expect(base.usage()).toMatchObject({ used: 31_366, size: 1_048_576 })

    active!.resolve('end_turn')
    await turn1
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    // Case 2: steered /compact ends the prompt chain directly -> divider emitted on end_turn.
    const turn2 = connection.prompt(sessionId, text('second turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(4))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(prompts).toHaveLength(5))
    await prompts[4]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 18_000,
        size: 1_048_576,
      }),
    )
    active!.resolve('end_turn')
    await turn2
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(2)
    expect(base.usage()).toMatchObject({ used: 18_000, size: 1_048_576 })
    connection.close()
  })

  it('rejects an agy prompt ending on an error notice and clears it if real progress follows', async () => {
    let call = 0
    const { connection } = connect('1.5.18', async (client, sessionId) => {
      call++
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'notice',
          severity: 'error',
          title: 'Context window exceeded',
          description: 'The input token count exceeds the maximum number of tokens allowed.',
        }),
      )
      if (call === 2) {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Recovered and finished.' },
          }),
        )
      }
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection
      .prompt(sessionId, text('too large'))
      .catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(AgentRequestError)
    const notice = base.entries().find((entry) => entry.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', severity: 'error' })
    expect((failure as AgentRequestError).noticeId).toBe(notice?.id)
    expect((failure as AgentRequestError).message).toContain('Context window exceeded')

    // When real agent output follows an error notice, the turn completes normally.
    const recovered = await connection.prompt(sessionId, text('retry'))
    expect(recovered.stopReason).toBe('end_turn')
    connection.close()
  })

  it('updates agyPendingCompact and agyTurnNotice synchronously when steering so immediate responses never race', async () => {
    let promptCount = 0
    let resolveFirst!: () => void
    const app = agent({ name: 'agy-steer-sync-race' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-race-1' }))
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const idx = ++promptCount
        const promptText = ctx.params.prompt
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        if (idx === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve
          })
          return { stopReason: 'end_turn' as const }
        }
        // Steered /compact resolves in the exact same turn as resolving the prior prompt!
        if (promptText === '/compact') {
          resolveFirst()
          return { stopReason: 'end_turn' as const }
        }
        if (idx === 3) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve
          })
          return { stopReason: 'end_turn' as const }
        }
        // Steered prompt emits an immediate error notice before the prior prompt resolves;
        // steer() resuming must NOT wipe out the new prompt's notice!
        await ctx.client.notify(
          methods.client.session.update,
          update(ctx.params.sessionId, {
            sessionUpdate: 'notice',
            severity: 'error',
            title: 'Context window exceeded',
            description: 'Too many tokens.',
          }),
        )
        resolveFirst()
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // 1. Immediate steered /compact emits compaction divider and leaves no leaked pending flag.
    const turn1 = connection.prompt(sessionId, text('first'))
    await vi.waitFor(() => expect(promptCount).toBe(1))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await turn1
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    // 2. Next turn starting + steered prompt emitting a fast error notice rejects turn2 cleanly
    //    and does not emit a bogus duplicate compaction divider.
    const turn2 = connection.prompt(sessionId, text('third'))
    await vi.waitFor(() => expect(promptCount).toBe(3))
    expect(await connection.steer(sessionId, text('trigger fast error'))).toBe('injected')
    const err = await turn2.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).message).toContain('Context window exceeded')
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    connection.close()
  })
})

describe("agy's inline ⚠ error detection and auto-recovery", () => {
  function recoveryAgent(options: {
    version?: string
    flag?: string | null
    retryDelayMs?: number
    onPrompt: (ctx: {
      client: AgentContext
      sessionId: string
      promptText: string
      call: number
    }) => Promise<{
      stopReason?: 'end_turn' | 'cancelled'
      usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
    } | void>
    onResume?: (ctx: {
      client: AgentContext
      sessionId: string
      meta: unknown
      resumeCount: number
    }) => Promise<void> | void
  }) {
    const version = options.version ?? '1.5.25'
    const flag = options.flag === undefined ? '--dangerously-skip-permissions' : options.flag
    const baseValues = { model: 'gemini-4-neon', thought_level: 'high', mode: 'default' }
    const values = { ...baseValues }
    const events: string[] = []
    let promptCount = 0
    let resumeCount = 0
    const configOptions = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: values.model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: values.thought_level,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
      agyModes(values.mode),
    ]
    const app = agent({ name: 'agy-recovery-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version },
        authMethods: [],
        ...(flag ? { _meta: { 'dev.sarto/session-flag': flag } } : {}),
      }))
      .onRequest(methods.agent.session.new, () => {
        events.push('new')
        return { sessionId: 's-rec', configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.resume, async (ctx) => {
        resumeCount++
        const flagged = Boolean(
          (ctx.params._meta as Record<string, unknown> | undefined)?.['dev.sarto/session-flag'],
        )
        events.push(flagged ? 'resume:full' : 'resume')
        Object.assign(values, baseValues)
        await options.onResume?.({
          client: ctx.client,
          sessionId: ctx.params.sessionId,
          meta: ctx.params._meta,
          resumeCount,
        })
        return { configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { configId, value } = ctx.params as { configId: keyof typeof values; value: string }
        events.push(`set:${configId}=${value}`)
        values[configId] = value
        return { configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const call = ++promptCount
        const promptText = ctx.params.prompt
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        events.push(`prompt:${call}:${promptText}`)
        const res = await options.onPrompt({
          client: ctx.client,
          sessionId: ctx.params.sessionId,
          promptText,
          call,
        })
        return {
          stopReason: res?.stopReason ?? ('end_turn' as const),
          ...(res?.usage ? { usage: res.usage } : {}),
        }
      })
      .onNotification(methods.agent.session.cancel, () => {
        events.push('cancel')
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyRetryDelayMs: options.retryDelayMs ?? 0,
    })
    return { connection, events, values }
  }

  it('restarts agy, restores full access + thought level, suppresses restart notice, and recovers on unknown model key', async () => {
    const { connection, events } = recoveryAgent({
      onResume: async ({ client, sessionId }) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'notice',
            severity: 'info',
            title:
              'All your subagents and background tasks have been stopped due to server restart.',
          }),
        )
      },
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
          return { usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 } }
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Recovered after restart.' },
          }),
        )
        return { usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)
    await connection.setConfigOption(sessionId, 'thought_level', 'xhigh')

    const result = await connection.prompt(sessionId, text('implement feature'))
    expect(result.stopReason).toBe('end_turn')
    expect(result.tokens).toMatchObject({ input: 300, output: 50, total: 350 })

    // Process restarted with full-access flag and restored xhigh before sending continuation.
    expect(events[0]).toBe('new')
    expect(events).toContain('resume:full')
    expect(events.filter((e) => e === 'set:thought_level=xhigh')).toHaveLength(2)
    expect(events.filter((e) => e.startsWith('prompt:'))).toHaveLength(2)
    expect(events.at(-1)).toContain('Continue from where the previous turn was interrupted')

    // Raw ⚠ chunk never leaked into the agent bubble; restart notice was suppressed; recovery notice updated.
    const agents = base.entries().filter((entry) => entry.kind === 'agent')
    expect(agents).toHaveLength(1)
    expect(agents[0]!.markdown).toBe('Recovered after restart.')
    const notices = base.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'info',
      description:
        'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    })
    connection.close()
  })

  it('defers restart when a background command runs and restarts automatically on the next prompt once idle', async () => {
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          // Leave a background daemon command running after turn 1 finishes.
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-1',
              title: 'npm run dev',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { CommandLine: 'npm run dev', IsDaemon: true },
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Server started.' },
            }),
          )
          return
        }
        if (call === 2) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Fresh process answered.' },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // Turn 1 leaves bg-1 running.
    await connection.prompt(sessionId, text('start server'))

    // Turn 2 hits unknown model key while bg-1 is active -> must NOT restart, must reject.
    const err = await connection.prompt(sessionId, text('check status')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).message).toContain('MODEL_PLACEHOLDER_M535')
    expect(events.filter((e) => e.startsWith('resume'))).toHaveLength(0)

    // Complete bg-1 out-of-band, then send next prompt (Retry): deferred restart now runs first.
    ;(connection as unknown as { deliver: (id: string, u: SessionUpdate) => void }).deliver(
      sessionId,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bg-1',
        status: 'completed',
      },
    )
    const recovered = await connection.prompt(sessionId, text('check status'))
    expect(recovered.stopReason).toBe('end_turn')
    expect(events.filter((e) => e === 'resume:full')).toHaveLength(1)
    connection.close()
  })

  it('auto-continues in the same process on transient 404/401/503 without repeating the original prompt', async () => {
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'read-1',
              title: 'read connection.ts',
              kind: 'read',
              status: 'completed',
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
              },
            }),
          )
          return { usage: { inputTokens: 500, outputTokens: 20, totalTokens: 520 } }
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Finished analysis.' },
          }),
        )
        return { usage: { inputTokens: 600, outputTokens: 80, totalTokens: 680 } }
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const result = await connection.prompt(sessionId, text('audit connection.ts'))
    expect(result.stopReason).toBe('end_turn')
    expect(result.tokens).toMatchObject({ input: 1100, output: 100, total: 1200 })

    // No restart occurred; second prompt was the neutral continuation, not the original text.
    expect(events.filter((e) => e.startsWith('resume'))).toHaveLength(0)
    expect(events.filter((e) => e.startsWith('prompt:'))).toEqual([
      'prompt:1:audit connection.ts',
      expect.stringContaining('prompt:2:Continue from where the previous turn was interrupted'),
    ])
    // Earlier tool call preserved, final reply clean without raw ⚠ text.
    expect(base.entries().some((entry) => entry.kind === 'tool')).toBe(true)
    const agents = base.entries().filter((entry) => entry.kind === 'agent')
    expect(agents.map((a) => a.markdown).join('')).toBe('Finished analysis.')
    const notices = base.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'info',
      description: 'NOT_FOUND (code 404): Requested entity was not found.',
    })
    connection.close()
  })

  it('caps automatic recovery at 1 attempt and passes noticeId so Sarto upgrades the notice to error', async () => {
    let calls = 0
    const { connection } = recoveryAgent({
      onPrompt: async ({ client, sessionId }) => {
        calls++
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n',
            },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection.prompt(sessionId, text('hello')).catch((err: unknown) => err)
    expect(calls).toBe(2)
    expect(failure).toBeInstanceOf(AgentRequestError)
    const notice = base.entries().find((entry) => entry.kind === 'notice')
    expect(notice).toBeDefined()
    expect((failure as AgentRequestError).noticeId).toBe(notice?.id)
    expect((failure as AgentRequestError).message).toBe(
      'UNAVAILABLE (code 503): The service is currently unavailable.',
    )
    expect(base.entries().filter((entry) => entry.kind === 'agent')).toHaveLength(0)
    connection.close()
  })

  it('escalates non-retryable inline API errors immediately without auto-retrying', async () => {
    let calls = 0
    const { connection } = recoveryAgent({
      onPrompt: async ({ client, sessionId }) => {
        calls++
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded.\n',
            },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection.prompt(sessionId, text('hello')).catch((err: unknown) => err)
    expect(calls).toBe(1)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect((failure as AgentRequestError).message).toBe(
      'RESOURCE_EXHAUSTED (code 429): Quota exceeded.',
    )
    expect(base.entries().filter((entry) => entry.kind === 'agent')).toHaveLength(0)
    connection.close()
  })

  it('never intercepts quoted ⚠ text and flushes a held chunk if real output follows', async () => {
    let calls = 0
    const { connection } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        calls++
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '日志里出现了 `⚠ NOT_FOUND (code 404): Requested entity was not found.` 报错。',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
            },
          }),
        )
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '以上是报错示例。' },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const r1 = await connection.prompt(sessionId, text('explain error'))
    expect(r1.stopReason).toBe('end_turn')
    const r2 = await connection.prompt(sessionId, text('quote raw error'))
    expect(r2.stopReason).toBe('end_turn')
    expect(calls).toBe(2)

    const markdown = base
      .entries()
      .filter((entry) => entry.kind === 'agent')
      .map((entry) => entry.markdown)
      .join('\n')
    expect(markdown).toContain('`⚠ NOT_FOUND (code 404): Requested entity was not found.`')
    expect(markdown).toContain('以上是报错示例。')
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toHaveLength(0)
    connection.close()
  })

  it('aborts recovery backoff cleanly when the user cancels during retry wait', async () => {
    let calls = 0
    const { connection } = recoveryAgent({
      retryDelayMs: 10_000,
      onPrompt: async ({ client, sessionId }) => {
        calls++
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
            },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const turn = connection.prompt(sessionId, text('work'))
    await vi.waitFor(() =>
      expect(base.entries().some((entry) => entry.kind === 'notice')).toBe(true),
    )
    await connection.cancel(sessionId)
    const result = await turn
    expect(result.stopReason).toBe('cancelled')
    expect(calls).toBe(1)
    const notice = base.entries().find((entry) => entry.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', severity: 'info' })
    connection.close()
  })

  it('replays /compact after restart when zero progress happened and still emits compaction divider', async () => {
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'usage_update',
            used: 12_000,
            size: 1_048_576,
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const result = await connection.prompt(sessionId, text('/compact'))
    expect(result.stopReason).toBe('end_turn')
    expect(events).toContain('resume:full')
    expect(events.filter((e) => e.startsWith('prompt:'))).toEqual([
      'prompt:1:/compact',
      'prompt:2:/compact',
    ])
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
    connection.close()
  })

  it('suppresses agent_message_chunk restart noise emitted during in-turn recovery restart', async () => {
    const { connection } = recoveryAgent({
      onResume: async ({ client, sessionId }) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'All your subagents and background tasks have been stopped due to server restart.',
            },
          }),
        )
      },
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Clean answer.' },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const result = await connection.prompt(sessionId, text('run'))
    expect(result.stopReason).toBe('end_turn')
    const agents = base.entries().filter((entry) => entry.kind === 'agent')
    expect(agents.map((entry) => entry.markdown).join('')).toBe('Clean answer.')
    connection.close()
  })

  it('does not auto-restart when an in-progress command was started earlier in the same turn', async () => {
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId }) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'same-turn-daemon',
            title: 'dev server',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { CommandLine: 'npm run dev', IsDaemon: true },
          }),
        )
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
            },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection
      .prompt(sessionId, text('start and test'))
      .catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect((failure as AgentRequestError).message).toContain('MODEL_PLACEHOLDER_M535')
    expect(events.filter((e) => e.startsWith('resume'))).toHaveLength(0)
    connection.close()
  })

  it('honors cancel during a deferred recovery restart without sending the prompt', async () => {
    let releaseResume!: () => void
    const resumeBlocked = new Promise<void>((resolve) => {
      releaseResume = resolve
    })
    let resumeStarted!: () => void
    const onResumeStarted = new Promise<void>((resolve) => {
      resumeStarted = resolve
    })
    const { connection, events } = recoveryAgent({
      onResume: async () => {
        resumeStarted()
        await resumeBlocked
      },
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-cancel',
              title: 'dev server',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { CommandLine: 'npm run dev', IsDaemon: true },
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
        }
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    await expect(connection.prompt(sessionId, text('first'))).rejects.toBeInstanceOf(
      AgentRequestError,
    )
    ;(connection as unknown as { deliver: (id: string, u: SessionUpdate) => void }).deliver(
      sessionId,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bg-cancel',
        status: 'completed',
      },
    )

    const retryTurn = connection.prompt(sessionId, text('retry'))
    await onResumeStarted
    await connection.cancel(sessionId)
    releaseResume()
    const result = await retryTurn
    expect(result.stopReason).toBe('cancelled')
    expect(events.filter((e) => e.startsWith('prompt:'))).toHaveLength(1)
    connection.close()
  })

  it('finalizes the info recovery notice when recovery ends on a separate agy error notice', async () => {
    setLocale('en')
    const { connection } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'notice',
            severity: 'error',
            title: 'Context window exceeded',
            description: 'Too many tokens.',
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection.prompt(sessionId, text('go')).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(AgentRequestError)
    const notices = base.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(2)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'info',
      title: 'Automatic recovery failed',
    })
    expect(notices[1]).toMatchObject({
      kind: 'notice',
      severity: 'error',
      title: 'Context window exceeded',
    })
    expect((failure as AgentRequestError).noticeId).toBe(notices[1]?.id)
    connection.close()
  })

  it('preserves steered /compact identity when the steered segment hits a transient error', async () => {
    let releaseFirst!: () => void
    const firstTurn = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId, promptText, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Working...' },
            }),
          )
          await firstTurn
          return
        }
        if (call === 2) {
          releaseFirst()
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
              },
            }),
          )
          return
        }
        expect(promptText).toBe('/compact')
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'usage_update',
            used: 15_000,
            size: 1_048_576,
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const turn = connection.prompt(sessionId, text('initial task'))
    await vi.waitFor(() => expect(events).toContain('prompt:1:initial task'))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    const result = await turn
    expect(result.stopReason).toBe('end_turn')
    expect(events.filter((e) => e.startsWith('prompt:'))).toEqual([
      'prompt:1:initial task',
      'prompt:2:/compact',
      'prompt:3:/compact',
    ])
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
    connection.close()
  })

  it('restarts and recovers when unknown model key occurs mid-turn under generating and executing wrapper', async () => {
    const { connection, events } = recoveryAgent({
      onPrompt: async ({ client, sessionId, call }) => {
        if (call === 1) {
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'read-script',
              title: 'read start-local.sh',
              kind: 'read',
              status: 'completed',
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
              },
            }),
          )
          return
        }
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Continued after mid-turn restart.' },
          }),
        )
      },
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { fullAccess: true })
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const result = await connection.prompt(sessionId, text('clean up locales'))
    expect(result.stopReason).toBe('end_turn')
    expect(events).toContain('resume:full')
    expect(events.filter((e) => e.startsWith('prompt:'))).toEqual([
      'prompt:1:clean up locales',
      expect.stringContaining('prompt:2:Continue from where the previous turn was interrupted'),
    ])
    expect(base.entries().some((entry) => entry.kind === 'tool')).toBe(true)
    expect(
      base
        .entries()
        .filter((entry) => entry.kind === 'agent')
        .map((entry) => entry.markdown)
        .join(''),
    ).toBe('Continued after mid-turn restart.')
    connection.close()
  })
})
