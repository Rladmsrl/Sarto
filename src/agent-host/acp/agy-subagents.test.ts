// agy 1.5.15's sub-agents over ACP: a child agy's store lists under the session that started it,
// shown as a sub-agent and opened in the parent's process, its updates in its own thread and its
// questions in its own card; a session's replay shows its children again.

import {
  agent,
  methods,
  type AgentContext,
  type CreateElicitationResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type {
  ConnectionHooks,
  McpServer,
  PermissionAnswer,
  PermissionRequest,
  SessionTarget,
} from '../connection'
import { newTurnScope, type MapperEffect } from '../session-updates'
import {
  AgySubagents,
  CHILD_ACTIVITY_GRACE_MS,
  FIRST_READ_MS,
  IDLE_BACKOFF_MS,
  NON_RUNNING_CONFIRM_POLLS,
  READ_MS,
  type AgyChild,
} from './agy-subagents'
import { AcpConnection, inProcessTransport } from './connection'

const PARENT = 's-1'
const CHILD = 'c-1'
const GRANDCHILD = 'g-1'
const CWD = '/tmp/agy-probe'
const PROMPT = 'Ask the user to pick a letter, A or B, then report the letter back.'
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING'
const IDLE = 'CASCADE_RUN_STATUS_IDLE'
const SERVERS: McpServer[] = [
  { type: 'http', name: 'sarto', url: 'http://127.0.0.1:1/mcp', headers: [] },
]

// The calls as agy 1.5.15 sent them.
const START = {
  toolCallId: 'call_start',
  name: 'invoke_subagent',
  kind: 'other',
  title: 'Run invoke_subagent',
  rawInput: { Prompt: PROMPT, Role: 'Asker', TypeName: 'self', Model: 'inherit' },
}
const ASK = {
  toolCallId: 'call_ask',
  name: 'ask_question',
  kind: 'other',
  title: 'Run ask_question',
  rawInput: {
    questions: [{ is_multi_select: false, options: ['A', 'B'], question: 'Pick a letter' }],
  },
}
const REPORT = {
  toolCallId: 'call_report',
  name: 'send_message',
  kind: 'other',
  title: 'Run send_message',
  rawInput: { Message: 'The user picked B', Recipient: PARENT },
}
const SCHEMA = {
  type: 'object',
  properties: {
    q1: {
      type: 'string',
      title: 'Pick a letter',
      oneOf: [
        { const: '1', title: 'A' },
        { const: '2', title: 'B' },
      ],
    },
    q1_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: Pick a letter',
    },
  },
}

const child = (id: string, parentId: string, status: string, agent = 'self'): AgyChild => ({
  id,
  parentId,
  status,
  killed: false,
  agent,
  title: '',
})

const update = (sessionId: string, value: object) => ({
  sessionId,
  update: value as SessionUpdate,
})

const AGAIN = {
  toolCallId: 'call_again',
  name: 'send_message',
  kind: 'other',
  title: 'Run send_message',
  rawInput: { Message: 'Ask once more.', Recipient: CHILD },
}

/**
 * A fake agy whose turn starts one sub-agent, or with `again` messages the one it has, and waits
 * for its report, as 1.5.15 does: the child asks its question only once a `session/load` opened
 * it, and reports once it is answered.
 */
function connect(version: string, again = false) {
  const rows: AgyChild[] = []
  const reads: string[][] = []
  const loads: Record<string, unknown>[] = []
  const answers: CreateElicitationResponse[] = []
  let reported: (() => void) | null = null

  const askAndReport = async (client: AgentContext) => {
    const answer = await client.request(methods.client.elicitation.create, {
      sessionId: CHILD,
      toolCallId: ASK.toolCallId,
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: SCHEMA,
    } as never)
    answers.push(answer)
    const send = (value: object) =>
      client.notify(methods.client.session.update, update(CHILD, value))
    await send({ sessionUpdate: 'tool_call_update', ...ASK, status: 'completed' })
    await send({ sessionUpdate: 'tool_call', ...REPORT, status: 'completed' })
    await send({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Reported B to the caller.' },
    })
    rows[0]!.status = IDLE
    reported?.()
  }

  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, load: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: PARENT }))
    .onRequest(methods.agent.session.resume, () => ({}))
    .onRequest(methods.agent.session.load, async (ctx) => {
      const { sessionId } = ctx.params
      loads.push(ctx.params as unknown as Record<string, unknown>)
      const send = (value: object) =>
        ctx.client.notify(methods.client.session.update, update(sessionId, value))
      if (sessionId === PARENT) {
        await send({ sessionUpdate: 'tool_call', ...START, status: 'completed' })
        return {}
      }
      // What the child did so far, before the answer, as agy replays it.
      await send({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Asking for a letter.' },
      })
      if (rows.find((row) => row.id === sessionId)?.status === RUNNING) {
        await send({ sessionUpdate: 'tool_call', ...ASK, status: 'pending' })
        setTimeout(() => void askAndReport(ctx.client), 10)
      } else {
        await send({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Done in ${sessionId}.` },
        })
      }
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const send = (value: object) =>
        ctx.client.notify(methods.client.session.update, update(PARENT, value))
      const call = again ? AGAIN : START
      await send({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
      await send({ sessionUpdate: 'tool_call_update', ...call, status: 'completed' })
      const done = new Promise<void>((resolve) => (reported = resolve))
      if (again) rows[0]!.status = RUNNING
      else rows.push(child(CHILD, PARENT, RUNNING))
      // agy holds the turn until the child reports back.
      await done
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } })
      return { stopReason: 'end_turn' }
    })
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'antigravity',
    name: 'Google Antigravity',
    agyStore: async (parents) => {
      reads.push([...parents])
      return rows.filter((row) => parents.includes(row.parentId)).map((row) => ({ ...row }))
    },
  })
  return { connection, rows, reads, loads, answers }
}

interface Session {
  target: SessionTarget
  effects: MapperEffect[]
  requests: PermissionRequest[]
  entries(): ThreadEntry[]
  replaying: boolean
}

/**
 * A session's thread, which opens a sub-agent's thread on the connection as the host does when it
 * shows one, and answers every question with B.
 */
function sessions(connection: AcpConnection) {
  const byId = new Map<string, Session>()
  const open = (acpSessionId: string): Session => {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: `k-${acpSessionId}`,
        agentId: 'antigravity',
        projectPath: CWD,
        acpSessionId,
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
    const session: Session = {
      effects: [],
      requests: [],
      entries: () => threadEntries(thread),
      replaying: false,
      target: {
        context: () => ({
          thread,
          replaying: session.replaying,
          cancelling: false,
          scope,
          now: 5_000,
          nextId: () => `e:${++n}`,
          sessionIdFor: (id) => `k-${id}`,
        }),
        apply: (output) => {
          thread = applyPatches(thread, output.patches)
          for (const effect of output.effects) {
            session.effects.push(effect)
            if (effect.kind === 'subagent' && !byId.has(effect.sessionId)) {
              open(effect.sessionId).replaying = session.replaying
            }
          }
        },
        requestPermission: async (request): Promise<PermissionAnswer> => {
          session.requests.push(request)
          session.target.apply(request.output)
          return { answers: [{ question: 0, choices: [1] }] }
        },
        send: () => {},
        startMode: () => null,
      },
    }
    byId.set(acpSessionId, session)
    connection.register(acpSessionId, session.target)
    return session
  }
  return { open, get: (id: string) => byId.get(id) }
}

const subagentEffects = (session: Session) =>
  session.effects.filter((effect) => effect.kind === 'subagent')

describe("agy's sub-agents", () => {
  it("open a running child in its parent's process, with its updates and questions in its thread", async () => {
    const { connection, loads, answers, reads } = connect('1.5.15')
    await connection.initialize('1.0.0')
    await connection.newSession(CWD, { mcpServers: SERVERS })
    const shown = sessions(connection)
    const parent = shown.open(PARENT)

    // The turn ends only because the child's question was answered.
    await connection.prompt(PARENT, [{ type: 'text', text: 'start a sub-agent that asks me' }])

    expect(subagentEffects(parent)[0]).toEqual({
      kind: 'subagent',
      sessionId: CHILD,
      title: 'Asker',
      description: PROMPT,
      canCancel: false,
      state: { kind: 'running' },
    })
    expect(reads[0]).toEqual([PARENT])
    expect(loads).toEqual([
      {
        sessionId: CHILD,
        cwd: CWD,
        mcpServers: [{ type: 'http', name: 'sarto', url: 'http://127.0.0.1:1/mcp', headers: [] }],
        _meta: { 'dev.sarto/parent-session': PARENT },
      },
    ])
    const sub = shown.get(CHILD)!
    expect(sub.requests.map((request) => request.questions?.map((q) => q.question))).toEqual([
      ['Pick a letter'],
    ])
    expect(answers).toEqual([{ action: 'accept', content: { q1: '2' } }])
    const entries = sub.entries()
    // What the parent asked of it comes first, from the parent.
    expect(entries[0]).toEqual({
      kind: 'session_message',
      id: 'sm:call_start',
      senderId: `k-${PARENT}`,
      content: [{ type: 'text', text: PROMPT }],
    })
    expect(entries.find((entry) => entry.id === 't:call_ask')).toMatchObject({
      title: 'Pick a letter',
      status: 'completed',
    })
    expect(entries.some((entry) => entry.kind === 'agent')).toBe(true)
    // Nothing of the child went into the parent's thread.
    expect(parent.entries().some((entry) => entry.id === 't:call_ask')).toBe(false)

    // The store's idle ends it (after the live-activity grace period and confirmation polls).
    await vi.waitFor(
      () =>
        expect(subagentEffects(parent).at(-1)).toEqual({
          kind: 'subagent',
          sessionId: CHILD,
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        }),
      { timeout: 6_000 },
    )
    connection.close()
  })

  it("show a session's children and theirs again as it is replayed, before its load answers", async () => {
    const { connection, rows, loads } = connect('1.5.15')
    rows.push(child(CHILD, PARENT, IDLE), child(GRANDCHILD, CHILD, IDLE, 'teamwork_interviewer'))
    await connection.initialize('1.0.0')
    const shown = sessions(connection)
    const parent = shown.open(PARENT)
    parent.replaying = true
    await connection.loadSession(PARENT, CWD, { mcpServers: SERVERS })

    expect(loads.map((load) => [load.sessionId, load._meta])).toEqual([
      [PARENT, undefined],
      [CHILD, { 'dev.sarto/parent-session': PARENT }],
      [GRANDCHILD, { 'dev.sarto/parent-session': CHILD }],
    ])
    expect(subagentEffects(parent)).toEqual([
      {
        kind: 'subagent',
        sessionId: CHILD,
        title: 'Asker',
        description: PROMPT,
        canCancel: false,
        state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
      },
    ])
    const sub = shown.get(CHILD)!
    // A child started without a call Sarto saw is named by its type, with no task.
    expect(subagentEffects(sub)).toEqual([
      {
        kind: 'subagent',
        sessionId: GRANDCHILD,
        title: 'teamwork_interviewer',
        canCancel: false,
        state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
      },
    ])
    expect(sub.entries().map((entry) => entry.kind)).toEqual([
      'session_message',
      'thought',
      'agent',
    ])
    expect(
      shown
        .get(GRANDCHILD)!
        .entries()
        .map((entry) => entry.kind),
    ).toEqual(['thought', 'agent'])
    connection.close()
  })

  it('carry on a child Sarto kept from before its parent was let go, without replaying it', async () => {
    const { connection, rows, loads, answers } = connect('1.5.15', true)
    rows.push(child(CHILD, PARENT, IDLE))
    await connection.initialize('1.0.0')
    await connection.resumeSession(PARENT, CWD, { mcpServers: SERVERS })
    const shown = sessions(connection)
    const parent = shown.open(PARENT)
    const kept = shown.open(CHILD)
    kept.target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: 'm:earlier',
            markdown: 'Reported A to the caller.',
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })

    await connection.prompt(PARENT, [{ type: 'text', text: 'ask the same sub-agent again' }])

    // Its name and task are not cleared by a child the turn did not start.
    expect(subagentEffects(parent)[0]).toEqual({
      kind: 'subagent',
      sessionId: CHILD,
      canCancel: false,
      state: { kind: 'running' },
    })
    expect(loads.map((load) => load.sessionId)).toEqual([CHILD])
    expect(answers).toEqual([{ action: 'accept', content: { q1: '2' } }])
    const texts = kept
      .entries()
      .map((entry) =>
        entry.kind === 'agent' || entry.kind === 'thought'
          ? entry.markdown
          : entry.kind === 'tool'
            ? entry.title
            : entry.kind,
      )
    // What agy replays as it opens the child again is not added twice.
    expect(texts).not.toContain('Asking for a letter.')
    expect(texts).toEqual([
      'Reported A to the caller.',
      'Pick a letter',
      'Run send_message',
      'Reported B to the caller.',
    ])
    connection.close()
  })

  it('are not followed on a version they were not measured on', async () => {
    const { connection, reads, rows } = connect('1.5.14')
    await connection.initialize('1.0.0')
    await connection.newSession(CWD)
    const parent = sessions(connection).open(PARENT)
    const turn = connection.prompt(PARENT, [{ type: 'text', text: 'start a sub-agent' }])
    await vi.waitFor(() => expect(rows).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(reads).toEqual([])
    expect(subagentEffects(parent)).toEqual([])
    connection.close()
    await turn.catch(() => {})
  })

  it('ignores self-parent and cyclic parent rows without looping', async () => {
    const { connection, rows, loads } = connect('1.5.15')
    rows.push(child(PARENT, PARENT, IDLE), child(CHILD, PARENT, IDLE), child(PARENT, CHILD, IDLE))
    await connection.initialize('1.0.0')
    const shown = sessions(connection)
    const parent = shown.open(PARENT)
    parent.replaying = true
    await connection.loadSession(PARENT, CWD, { mcpServers: SERVERS })
    expect(loads.map((load) => load.sessionId)).toEqual([PARENT, CHILD])
    expect(subagentEffects(parent).map((effect) => effect.sessionId)).toEqual([CHILD])
    connection.close()
  })
})

describe('AgySubagents convergence, restart reconciliation, and confirmation guards', () => {
  function makeTrackedTarget(
    acpSessionId: string,
    status: 'running' | 'ready' = 'ready',
  ): { target: SessionTarget; effects: MapperEffect[] } {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: `k-${acpSessionId}`,
        agentId: 'antigravity',
        projectPath: CWD,
        acpSessionId,
        status,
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
    const effects: MapperEffect[] = []
    const target: SessionTarget = {
      context: () => ({
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 5_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: (id) => `k-${id}`,
      }),
      apply: (output) => {
        thread = applyPatches(thread, output.patches)
        effects.push(...output.effects)
      },
      requestPermission: async () => 'cancelled',
      send: () => {},
      startMode: () => null,
    }
    return { target, effects }
  }

  it('converges running subagents (including nested children) on stop({ converge: true })', async () => {
    vi.useFakeTimers()
    try {
      const coord = makeTrackedTarget('coord-1', 'running')
      const parentSub = makeTrackedTarget('sub-parent', 'running')
      const nestedSub = makeTrackedTarget('sub-nested', 'running')
      const targets = new Map<string, SessionTarget>([
        ['coord-1', coord.target],
        ['sub-parent', parentSub.target],
        ['sub-nested', nestedSub.target],
      ])
      const rows: AgyChild[] = [
        child('sub-parent', 'coord-1', RUNNING, 'research'),
        child('sub-nested', 'sub-parent', RUNNING, 'research'),
      ]
      const ended: Array<{ parentId: string; childId: string }> = []
      const settled: string[] = []
      const subagents = new AgySubagents(
        async (parentIds) => rows.filter((row) => parentIds.includes(row.parentId)),
        {
          target: (id) => targets.get(id),
          prompting: (id) => id === 'coord-1',
          load: async () => {},
          settled: (id) => settled.push(id),
          childEnded: (parentId, childId) => ended.push({ parentId, childId }),
          log: () => {},
        },
      )

      subagents.noted(
        'coord-1',
        { sessionUpdate: 'tool_call', ...START, status: 'completed' } as SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS)
      expect(subagents.running('coord-1')).toBe(true)
      expect(subagents.memberState('sub-parent')).toEqual({ running: true, killed: false })
      expect(subagents.memberState('sub-nested')).toEqual({ running: true, killed: false })
      expect(subagents.hasInvoked('coord-1')).toBe(true)
      expect(await subagents.hasStoredChildren('coord-1')).toBe(true)

      coord.effects.length = 0
      parentSub.effects.length = 0
      ended.length = 0
      settled.length = 0

      subagents.stop({ converge: true })

      expect(subagents.running('coord-1')).toBe(false)
      expect(subagents.memberState('sub-parent')).toEqual({ running: false, killed: false })
      expect(subagents.memberState('sub-nested')).toEqual({ running: false, killed: false })
      expect(coord.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-parent',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(parentSub.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-nested',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(ended).toEqual([
        { parentId: 'coord-1', childId: 'sub-parent' },
        { parentId: 'sub-parent', childId: 'sub-nested' },
      ])
      expect(settled).toEqual(['coord-1'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reconciles orphaned RUNNING rows across a fresh AgySubagents instance and guards SQLITE_BUSY', async () => {
    vi.useFakeTimers()
    try {
      const coord = makeTrackedTarget('coord-fresh')
      const orphanChild = makeTrackedTarget('sub-crashed', 'running')
      const targets = new Map<string, SessionTarget>([
        ['coord-fresh', coord.target],
        ['sub-crashed', orphanChild.target],
      ])
      const ended: Array<{ parentId: string; childId: string }> = []
      const settled: string[] = []
      const storedIds = new Set<string>(['sub-crashed'])
      let rows: AgyChild[] = [child('sub-crashed', 'coord-fresh', RUNNING, 'research')]
      const subagents = new AgySubagents(
        async (parentIds) => rows.filter((row) => parentIds.includes(row.parentId)),
        {
          target: (id) => targets.get(id),
          prompting: (id) => id === 'coord-fresh',
          hasStored: (childId) => storedIds.has(childId),
          load: async () => {},
          settled: (id) => settled.push(id),
          childEnded: (parentId, childId) => ended.push({ parentId, childId }),
          log: () => {},
        },
      )
      await subagents.reconcileRestarted('coord-fresh')
      expect(subagents.running('coord-fresh')).toBe(false)
      expect(subagents.memberState('sub-crashed')).toEqual({ running: false, killed: false })
      expect(ended).toEqual([{ parentId: 'coord-fresh', childId: 'sub-crashed' }])
      expect(settled).toEqual(['coord-fresh'])

      // New child spawns while crashed child stays RUNNING in SQLite; crashed child is not resurrected.
      coord.effects.length = 0
      rows = [...rows, child('sub-new', 'coord-fresh', RUNNING, 'research')]
      subagents.noted(
        'coord-fresh',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-invoke-new',
          name: 'invoke_subagent',
          title: 'Run invoke_subagent',
          kind: 'other',
          rawInput: { TypeName: 'research', Role: 'Fresh Worker', Prompt: 'Continue work' },
          status: 'completed',
        } as unknown as SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(subagents.memberState('sub-crashed')).toEqual({ running: false, killed: false })
      expect(subagents.memberState('sub-new')).toEqual({ running: true, killed: false })

      // Explicit send_message revives the old subagent.
      subagents.noted(
        'coord-fresh',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-revive',
          name: 'send_message',
          title: 'Run send_message',
          kind: 'other',
          rawInput: { Recipient: 'sub-crashed', Message: 'Resume' },
          status: 'completed',
        } as unknown as SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(subagents.memberState('sub-crashed')).toEqual({ running: true, killed: false })
      subagents.stop()

      // SQLITE_BUSY during reconcileRestarted still guards pre-existing stored children.
      const busyCoord = makeTrackedTarget('coord-busy')
      const busyTargets = new Map<string, SessionTarget>([['coord-busy', busyCoord.target]])
      const busyStored = new Set<string>(['sub-old-stored'])
      let failRead = true
      const busyRows: AgyChild[] = [
        child('sub-old-stored', 'coord-busy', RUNNING, 'research'),
        child('sub-brand-new', 'coord-busy', RUNNING, 'research'),
      ]
      const busySub = new AgySubagents(
        async (parentIds) => {
          if (failRead) throw new Error('SQLITE_BUSY')
          return busyRows.filter((row) => parentIds.includes(row.parentId))
        },
        {
          target: (id) => busyTargets.get(id),
          prompting: (id) => id === 'coord-busy',
          hasStored: (childId) => busyStored.has(childId),
          load: async () => {},
          settled: () => {},
          log: () => {},
        },
      )
      await busySub.reconcileRestarted('coord-busy')
      failRead = false
      busySub.noted(
        'coord-busy',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-invoke-fresh',
          name: 'invoke_subagent',
          title: 'Run invoke_subagent',
          kind: 'other',
          rawInput: { TypeName: 'research', Role: 'Brand New', Prompt: 'Do new work' },
          status: 'completed',
        } as unknown as SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(busySub.memberState('sub-old-stored')).toEqual({ running: false, killed: false })
      expect(busySub.memberState('sub-brand-new')).toEqual({ running: true, killed: false })
      busySub.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores single-poll non-RUNNING SQLite glitches, honors live activity grace, and keeps polling while waitingBackground', async () => {
    vi.useFakeTimers()
    try {
      const parent = makeTrackedTarget('parent-1')
      const childT = makeTrackedTarget('child-1')
      const targets = new Map<string, SessionTarget>([
        ['parent-1', parent.target],
        ['child-1', childT.target],
      ])
      let promptingParent = true
      let waitingBg = false
      let childStatus = RUNNING
      const ended: string[] = []
      const settled: string[] = []
      const subagents = new AgySubagents(
        async (parentIds) =>
          parentIds.includes('parent-1')
            ? [child('child-1', 'parent-1', childStatus, 'research')]
            : [],
        {
          target: (id) => targets.get(id),
          prompting: (id) => id === 'parent-1' && promptingParent,
          waitingBackground: (id) => id === 'parent-1' && waitingBg,
          load: async () => {},
          childEnded: (_p, childId) => ended.push(childId),
          settled: (id) => settled.push(id),
          log: () => {},
        },
      )

      subagents.noted(
        'parent-1',
        { sessionUpdate: 'tool_call', ...START, status: 'completed' } as SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(subagents.running('parent-1')).toBe(true)
      promptingParent = false
      parent.effects.length = 0

      // 1. Single-poll SQLite clobber reports IDLE then recovers to RUNNING.
      childStatus = IDLE
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)
      expect(ended).toEqual([])
      childStatus = RUNNING
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)

      // 2. Live ACP activity resets grace timer and defers IDLE while streaming.
      subagents.noted(
        'child-1',
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Working...' } },
        false,
      )
      childStatus = IDLE
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)

      // 3. Consecutive confirmed IDLE polls after grace period settle cleanly.
      await vi.advanceTimersByTimeAsync(
        CHILD_ACTIVITY_GRACE_MS + IDLE_BACKOFF_MS[0] * (NON_RUNNING_CONFIRM_POLLS + 1),
      )
      expect(subagents.running('parent-1')).toBe(false)
      expect(ended).toEqual(['child-1'])
      expect(settled).toEqual(['parent-1'])

      // 4. Subsequent live ACP activity on a loaded non-killed child revives it to running.
      parent.effects.length = 0
      subagents.noted(
        'child-1',
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still running' } },
        false,
      )
      expect(subagents.running('parent-1')).toBe(true)

      // 5. waitingBackground keeps polling even after IDLE so later RUNNING recovery restores it.
      waitingBg = true
      subagents.reviveFromLiveUpdate('child-1', 'parent-1')
      childStatus = IDLE
      await vi.advanceTimersByTimeAsync(
        CHILD_ACTIVITY_GRACE_MS + IDLE_BACKOFF_MS[0] * (NON_RUNNING_CONFIRM_POLLS + 1),
      )
      expect(subagents.running('parent-1')).toBe(false)

      childStatus = RUNNING
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[IDLE_BACKOFF_MS.length - 1] + 500)
      expect(subagents.running('parent-1')).toBe(true)
      subagents.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
