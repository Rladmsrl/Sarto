import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from './agents'
import type { AgentConnection, PromptBlock, SessionTarget } from './connection'
import { Diagnostics } from './diagnostics'
import { Projects } from './projects'
import { combineReportTexts } from './session-tools'
import { SessionManager, type SessionEvents, type SessionTimings } from './sessions'
import { returnedFile, sessionsFile } from './storage'
import type { ScratchFolders } from './scratch'
import type { PrepareState, WorktreeManager } from './worktrees/manager'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function blocksText(blocks: readonly PromptBlock[]): string {
  return blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
    .trim()
}

function createFakeConnection(steering: boolean) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: {
    acpSessionId: string
    text: string
    done: Deferred<{ stopReason: StopReason }>
  }[] = []
  const steers: { acpSessionId: string; text: string }[] = []
  const cancels: string[] = []
  const closedSessions: string[] = []
  let steerOutcome: 'injected' | 'promptRequired' = 'injected'
  let steerHandler:
    ((acpSessionId: string, text: string) => Promise<'injected' | 'promptRequired'>) | null = null
  const sessionModes = new Map<string, string>()

  const modeOption = (value: string): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [
      { value: 'read-only', name: 'Read-only' },
      { value: 'agent-full-access', name: 'Full access' },
    ],
  })

  const connection = {
    isClosed: false,
    register(acpSessionId: string, target: SessionTarget) {
      targets.set(acpSessionId, target)
    },
    unregister(acpSessionId: string) {
      targets.delete(acpSessionId)
    },
    reopen() {},
    async newSession() {
      seq += 1
      const id = `acp-${seq}`
      sessionModes.set(id, 'read-only')
      return {
        sessionId: id,
        config: [modeOption('read-only')],
      }
    },
    async resumeSession(acpSessionId: string) {
      return {
        sessionId: acpSessionId,
        config: [modeOption(sessionModes.get(acpSessionId) ?? 'read-only')],
      }
    },
    async closeSession(acpSessionId: string) {
      closedSessions.push(acpSessionId)
    },
    prompt(acpSessionId: string, blocks: readonly PromptBlock[]) {
      const done = deferred<{ stopReason: StopReason }>()
      prompts.push({ acpSessionId, text: blocksText(blocks), done })
      return done.promise
    },
    async steer(acpSessionId: string, blocks: readonly PromptBlock[]) {
      const text = blocksText(blocks)
      steers.push({ acpSessionId, text })
      if (steerHandler) return steerHandler(acpSessionId, text)
      return steerOutcome
    },
    async cancel(acpSessionId: string) {
      cancels.push(acpSessionId)
      const active = [...prompts].reverse().find((entry) => entry.acpSessionId === acpSessionId)
      active?.done.resolve({ stopReason: 'cancelled' })
    },
    async setConfigOption(acpSessionId: string, optionId: string, value: string | boolean) {
      if (optionId === 'mode' && typeof value === 'string') {
        sessionModes.set(acpSessionId, value)
        return [modeOption(value)]
      }
      return [modeOption(sessionModes.get(acpSessionId) ?? 'read-only')]
    },
  } as unknown as AgentConnection

  return {
    connection,
    targets,
    prompts,
    steers,
    cancels,
    closedSessions,
    setSteerOutcome(outcome: 'injected' | 'promptRequired') {
      steerOutcome = outcome
    },
    setSteerHandler(
      handler:
        ((acpSessionId: string, text: string) => Promise<'injected' | 'promptRequired'>) | null,
    ) {
      steerHandler = handler
    },
    capabilities: {
      steering,
      listSessions: false,
      loadSession: false,
      resumeSession: true,
      closeSession: true,
    },
  }
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-inter-session-comm-'))
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) mgr.shutdown()
  await rm(dir, { recursive: true, force: true })
})

function setup(
  steering: boolean,
  extra: {
    dataDir?: string
    timings?: Partial<SessionTimings>
    worktrees?: Partial<WorktreeManager>
  } = {},
) {
  const fake = createFakeConnection(steering)
  const dataDir = extra.dataDir ?? dir
  const runtime = {
    agentId: 'codex' as const,
    sarto: false,
    init: { capabilities: fake.capabilities },
    connection: fake.connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ capabilities: fake.capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dataDir, () => {}),
    returned: returnedFile(dataDir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dataDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: 10, daily: 100, reports: 20 },
      }) as never,
    ...(extra.timings ? { timings: extra.timings } : {}),
    ...(extra.worktrees ? { worktrees: extra.worktrees as WorktreeManager } : {}),
  })
  managers.push(sessions)
  return { sessions, fake }
}

const isReport = (entry: ThreadEntry) => entry.kind === 'user' && entry.from?.ended !== undefined

describe('combineReportTexts', () => {
  it('keeps a single report text unchanged and numbers multiple coalesced reports', () => {
    expect(combineReportTexts(['Only one'])).toBe('Only one')
    const combined = combineReportTexts(['Report A', 'Report B'])
    expect(combined).toContain('2 sessions you started have finished')
    expect(combined).toContain('1. Report A')
    expect(combined).toContain('2. Report B')
  })
})

describe('independent inter-session communication channel', () => {
  it('steers coalesced child completion reports directly into an actively running steering caller without touching the user queue', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Coordinate three workers' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerPrompt = fake.prompts[0]!

    // Start 3 child sessions while caller is actively running (waitingBackground = false).
    const c1 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 1',
      options: {},
      report: true,
    })
    const c2 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 2',
      options: {},
      report: true,
    })
    const c3 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 3',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(4))

    // All 3 children finish together.
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })

    // Coalesced into a single live steer into the caller's running turn.
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.acpSessionId).toBe(callerPrompt.acpSessionId)
    expect(fake.steers[0]!.text).toContain('3 sessions you started have finished')
    expect(fake.steers[0]!.text).toContain(c1)
    expect(fake.steers[0]!.text).toContain(c2)
    expect(fake.steers[0]!.text).toContain(c3)

    const snap = await sessions.open(caller.id)
    expect(snap.session.queue).toEqual([])
    const reports = snap.entries.filter(isReport)
    expect(reports).toHaveLength(3)
    expect(reports.every((entry) => entry.kind === 'user' && entry.steered === true)).toBe(true)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])

    callerPrompt.done.resolve({ stopReason: 'end_turn' })
  })

  it('never steers over or skips a pending blocking question, and delivers immediately once answered', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Ask user then run child' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerAcpId = fake.prompts[0]!.acpSessionId
    const callerTarget = fake.targets.get(callerAcpId)!

    // Raise a blocking user question on the caller turn.
    let answered = false
    const questionPromise = callerTarget
      .requestPermission(
        {
          toolCallId: 'q-1',
          toolEntryId: 'tool-q-1',
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 'tool-q-1',
                  title: 'Need confirmation',
                  toolKind: 'other',
                  status: 'in_progress',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [{ id: 'opt-1', name: 'Proceed', kind: 'allow_once' }],
          questions: [
            {
              header: 'Confirm',
              question: 'Continue?',
              multiSelect: false,
              allowsText: false,
              secret: false,
              options: [{ label: 'Yes', description: 'Continue' }],
            },
          ],
        },
        new AbortController().signal,
      )
      .then((res) => {
        answered = true
        return res
      })

    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Finish while caller asks user',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))
    // Give the coalescing window time to fire and verify it does NOT steer or skip the question.
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(fake.steers).toHaveLength(0)
    expect(answered).toBe(false)
    expect((await sessions.open(caller.id)).session.queue).toEqual([])

    // Answer the question: the pending report should steer into the resumed turn immediately.
    const snap = await sessions.open(caller.id)
    const toolEntry = snap.entries.find(
      (entry) => entry.kind === 'tool' && entry.permission !== null,
    )
    expect(toolEntry?.kind).toBe('tool')
    const requestId = toolEntry?.kind === 'tool' ? toolEntry.permission!.requestId : ''
    sessions.respond(caller.id, requestId, { answers: [{ question: 0, choices: [0] }] })
    await questionPromise

    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('defers steering during active context compaction and delivers immediately once compaction completes', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Run turn with compaction' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerTarget = fake.targets.get(fake.prompts[0]!.acpSessionId)!

    // Mark an active context compaction entry on the running caller turn.
    callerTarget.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'compaction', id: 'cmp-1', status: 'in_progress', summary: '' },
        },
      ],
      effects: [],
    })

    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Finish during caller compaction',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(fake.steers).toHaveLength(0)

    // Completing compaction should wake and steer the deferred report right away.
    callerTarget.apply({
      patches: [
        {
          op: 'entry.update',
          id: 'cmp-1',
          changes: { status: 'completed', summary: 'Compacted' },
        },
      ],
      effects: [],
    })

    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('steers caller sendFromTool messages directly into a running child without polluting user queue or blocking on queuePaused, and still reports back', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Initial silent task',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    // Put a user-queued message on the child session and cancel to pause its user queue.
    await sessions.queue(childId, [{ type: 'text', text: 'User draft in child' }])
    await sessions.cancel(childId)
    await vi.waitFor(async () => {
      const paused = await sessions.open(childId)
      expect(paused.session.queuePaused).toBe(true)
      expect(paused.session.queue).toHaveLength(1)
    })

    // Caller starts a second turn on the child despite queuePaused === true.
    const started = await sessions.sendFromTool(
      childId,
      'Start phase 2 silently',
      { sessionId: caller.id, title: 'Caller', report: false },
      false,
    )
    expect(started).toEqual({ delivered: 'sent' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    const phase2Prompt = fake.prompts[1]!

    // Caller sends an ordinary follow-up (`now: false`, `report` omitted => true) while child runs.
    const delivery = await sessions.sendFromTool(
      childId,
      'Check edge case B and report back',
      { sessionId: caller.id, title: 'Caller' },
      false,
    )
    expect(delivery).toEqual({ delivered: 'steered' })
    expect(fake.steers).toHaveLength(1)
    expect(fake.steers[0]!.acpSessionId).toBe(phase2Prompt.acpSessionId)
    expect(fake.steers[0]!.text).toContain('Check edge case B')

    // User queue on child remains untouched and paused.
    const midSnap = await sessions.open(childId)
    expect(midSnap.session.queuePaused).toBe(true)
    expect(midSnap.session.queue).toHaveLength(1)

    // Finishing the child turn reports back to the caller (because the steered message asked for a
    // report) without draining the child's paused user queue.
    phase2Prompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(3))
    expect(fake.prompts[2]!.text).toContain(childId)
    const afterSnap = await sessions.open(childId)
    expect(afterSnap.session.queuePaused).toBe(true)
    expect(afterSnap.session.queue).toHaveLength(1)
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('retains reports if steer returns promptRequired without polling, and delivers them on turn end', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Run turn' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerPrompt = fake.prompts[0]!

    fake.setSteerOutcome('promptRequired')
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Quick child',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    // Steer is attempted once and rejected with promptRequired; report stays in pendingInterSession
    // without tight retry loops while the turn keeps running.
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 160))
    expect(fake.steers).toHaveLength(1)
    expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1)
    expect((await sessions.open(caller.id)).session.queue).toEqual([])

    // When the caller's turn ends, the retained report starts the next turn automatically.
    callerPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(3))
    expect(fake.prompts[2]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('for non-steering agents, buffers sendFromTool outside user queue and lets now:true interrupt ahead of user queue', async () => {
    const { sessions, fake } = setup(false)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Long non-steering turn',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    // User queues a message on child while running.
    await sessions.queue(childId, [{ type: 'text', text: 'User queued message' }])
    expect((await sessions.open(childId)).session.queue).toHaveLength(1)

    // Urgent caller message with now: true interrupts and goes before the user's queued message.
    const delivery = await sessions.sendFromTool(
      childId,
      'Urgent course correction',
      { sessionId: caller.id, title: 'Caller' },
      true,
    )
    expect(delivery).toEqual({ delivered: 'interrupted' })
    expect(fake.cancels).toHaveLength(1)
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    expect(fake.prompts[1]!.text).toBe('Urgent course correction')
    // User's queued message stays safely in session.queue without being lost or overwritten.
    expect((await sessions.open(childId)).session.queue).toHaveLength(1)
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('drains a pending inter-session message if steer throws while the active turn finishes', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Initial task',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const activeTurn = fake.prompts[0]!

    const steerGate = deferred<'injected' | 'promptRequired'>()
    fake.setSteerHandler(() => steerGate.promise)

    const sending = sessions.sendFromTool(
      childId,
      'Follow-up after steer error',
      { sessionId: caller.id, title: 'Caller', report: false },
      false,
    )
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))

    // The active turn ends while steer is in flight, then steer fails.
    activeTurn.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(sessions.summary(childId).status).toBe('ready'))
    steerGate.reject(new Error('turn already closed'))

    const delivery = await sending
    expect(delivery).toEqual({ delivered: 'sent' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    expect(fake.prompts[1]!.text).toBe('Follow-up after steer error')
    expect(sessions.pendingInterSessionOf(childId)).toEqual([])
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('preserves FIFO order when sendFromTool runs while an earlier inter-session message is already pending', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Coordinate worker' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    // Start a worker child whose completion report enters caller.pendingInterSession on the 80ms
    // coalescing timer while caller is actively steerable.
    const workerId = await sessions.startFromTool(caller.id, {
      prompt: 'Quick report A',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))

    // While Report A is still queued at the front of pendingInterSession, sendFromTool(now: false)
    // arrives for Message B: it must steer Report A first instead of jumping B ahead of A.
    const bRes = await sessions.sendFromTool(
      caller.id,
      'Message B',
      { sessionId: workerId, title: 'Worker', report: false },
      false,
    )
    expect(bRes).toEqual({ delivered: 'queued' })

    await vi.waitFor(() => expect(fake.steers).toHaveLength(2))
    expect(fake.steers[0]!.text).toContain(workerId)
    expect(fake.steers[1]!.text).toBe('Message B')
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('delivers a now:true inter-session message after promptRequired even when the active turn ends with non-end_turn stopReason', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Turn hitting max_tokens',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    fake.setSteerOutcome('promptRequired')
    const delivery = await sessions.sendFromTool(
      childId,
      'Urgent follow-up',
      { sessionId: caller.id, title: 'Caller', report: false },
      true,
    )
    expect(delivery).toEqual({ delivered: 'queued', reason: 'its turn was ending' })

    // Active turn finishes with max_tokens (not end_turn); urgent message must still run next.
    fake.prompts[0]!.done.resolve({ stopReason: 'max_tokens' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    expect(fake.prompts[1]!.text).toBe('Urgent follow-up')
    expect(sessions.pendingInterSessionOf(childId)).toEqual([])
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('drains pending inter-session messages when worktree preparation finishes', async () => {
    let emitPrepare!: (state: PrepareState) => void
    const worktreePath = path.join(dir, 'wt-1')
    const { sessions, fake } = setup(true, {
      worktrees: {
        settings: () => ({ waitForSetup: true }),
        create: async () => ({
          path: worktreePath,
          branch: 'feat/wt',
          base: 'main',
          baseOid: 'abc123',
        }),
        prepare: async (_project: string, _wt: unknown, onState: (state: PrepareState) => void) => {
          emitPrepare = onState
          onState({ state: 'setup' })
        },
        recreate: async () => {},
      } as unknown as Partial<WorktreeManager>,
    })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const worker = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      worktree: { base: 'main' },
    })
    await vi.waitFor(() => expect(emitPrepare).toBeDefined())

    const res = await sessions.sendFromTool(
      worker.id,
      'Work once worktree is ready',
      { sessionId: caller.id, title: 'Caller', report: false },
      false,
    )
    expect(res).toEqual({ delivered: 'queued' })
    expect(fake.prompts).toHaveLength(0)

    emitPrepare({ state: 'ready' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    expect(fake.prompts[0]!.text).toBe('Work once worktree is ready')
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('holds idle release while pendingInterSession is non-empty and delivers persisted messages on revive after restart', async () => {
    const sharedDir = await mkdtemp(path.join(tmpdir(), 'sarto-inter-session-restart-'))
    try {
      const first = setup(false, {
        dataDir: sharedDir,
        timings: { releaseHiddenMs: 25, releaseShownMs: 25, releaseUnusedMs: 25 },
      })
      await first.sessions.load()

      const caller = await first.sessions.create({ agentId: 'codex', projectPath: '/repo' })
      const childId = await first.sessions.startFromTool(caller.id, {
        prompt: 'First turn',
        options: {},
        report: false,
      })
      await vi.waitFor(() => expect(first.fake.prompts).toHaveLength(1))

      // Buffer a non-steering inter-session message while the child turn is running, then cancel
      // the turn so the child becomes idle with pendingInterSession still non-empty.
      await first.sessions.sendFromTool(
        childId,
        'Persisted across restart',
        { sessionId: caller.id, title: 'Caller', report: false },
        false,
      )
      const childAcpId = first.fake.prompts[0]!.acpSessionId
      first.fake.prompts[0]!.done.resolve({ stopReason: 'cancelled' })
      await vi.waitFor(() => expect(first.sessions.summary(childId).status).toBe('ready'))
      expect(first.sessions.pendingInterSessionOf(childId)).toHaveLength(1)

      // Wait longer than the 25ms idle timeout; the idle child must NOT be released while pending exists.
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(first.fake.closedSessions).not.toContain(childAcpId)

      // Shut down so pendingInterSession persists in sessions.json.
      first.sessions.shutdown()
      await first.sessions.flush()

      // Restart a fresh SessionManager from the same data folder and open/revive the child session.
      const second = setup(false, { dataDir: sharedDir })
      await second.sessions.load()
      expect(second.sessions.pendingInterSessionOf(childId)).toHaveLength(1)

      await second.sessions.open(childId)
      await vi.waitFor(() => expect(second.fake.prompts).toHaveLength(1))
      expect(second.fake.prompts[0]!.text).toBe('Persisted across restart')
      expect(second.sessions.pendingInterSessionOf(childId)).toEqual([])
      second.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
    } finally {
      await rm(sharedDir, { recursive: true, force: true })
    }
  })

  it('wakes pending inter-session messages immediately when upgrading mode to full access settles blocking permissions', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Run command then take report' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerTarget = fake.targets.get(fake.prompts[0]!.acpSessionId)!

    const permPromise = callerTarget.requestPermission(
      {
        toolCallId: 'exec-1',
        toolEntryId: 'tool-exec-1',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool-exec-1',
                title: 'Run shell command',
                toolKind: 'execute',
                status: 'in_progress',
                content: [],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [{ id: 'allow', name: 'Allow once', kind: 'allow_once' }],
      },
      new AbortController().signal,
    )

    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Finish while caller awaits tool approval',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(fake.steers).toHaveLength(0)

    // Upgrading caller to full access settles the blocking tool card and wakes the waiting report.
    await sessions.setConfigOption(caller.id, 'mode', 'agent-full-access')
    expect(await permPromise).toEqual({ optionId: 'allow' })

    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })
})
