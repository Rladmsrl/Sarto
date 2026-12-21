import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager, type AgentRuntime, type AgentSessionHooks } from '../agents'
import { CODEX } from '../agents/codex'
import { writeAgyTokenFile } from '../antigravity-token'
import { CodexConnection } from '../codex/connection'
import {
  AgentRequestError,
  ForkSubagentUnsupportedError,
  RewindUnsupportedError,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import {
  SessionManager,
  type SessionEvents,
  type SessionManagerDeps,
  type SessionTimings,
} from '../sessions'
import { EnvironmentService } from '../shell-env'
import { returnedFile, sessionsFile, type JsonFile, type WorktreeRecord } from '../storage'
import {
  FakeAppServer,
  FakeRpcError,
  threadResponse,
  turn as codexTurn,
} from '../testing/fake-app-server'
import { ThreadDb } from '../threads/db'
import { EMPTY_SESSION } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import type { WorktreeManager } from '../worktrees/manager'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function promptText(blocks: readonly PromptBlock[]): string {
  return blocks
    .filter((b): b is Extract<PromptBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

function makeThreadStore(db: ThreadDb): Partial<ThreadStore> {
  return {
    load: async (id) => db.load(id),
    page: async (id, before, from, images, digest) =>
      db.page(id, before ?? null, from ?? null, images, digest),
    tail: async (id, from, images, digest) => db.tail(id, from, images, digest),
    entry: async (id, entryId, images) => db.entry(id, entryId, images),
    write: async (id, change) => {
      db.write(id, change)
    },
    remove: async (ids) => {
      db.remove(ids)
    },
    origins: async (id) => db.origins(id),
    putOrigin: async (id, origin) => {
      db.putOrigin(id, origin)
    },
  }
}

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-wave2b2-'))
  setLocale('en')
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

function buildManager(extra: {
  agents: Record<string, unknown> | AgentManager
  options?: AgentOptionsStore
  threads?: Partial<ThreadStore>
  worktrees?: Partial<WorktreeManager>
  events?: Partial<SessionEvents>
  diagnostics?: Diagnostics
  attachments?: SessionManagerDeps['attachments']
  timings?: Partial<SessionTimings>
  settings?: Record<string, unknown>
  now?: () => number
}) {
  const file = sessionsFile(dir, () => {})
  const returned = returnedFile(dir, () => {})
  const agents =
    extra.agents instanceof AgentManager
      ? extra.agents
      : ({
          has: () => true,
          name: () => 'Agent',
          isDisabled: () => false,
          assertEnabled: () => {},
          runningConfig: () => null,
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown[]) => config,
          status: () => ({ capabilities: null, limits: [] }),
          whileOpening: (_agentId: string, start: Promise<unknown>) => start,
          runtime: () => null,
          signedIn: () => {},
          authRequired: () => {},
          ...extra.agents,
        } as unknown as AgentManager)

  const deps: SessionManagerDeps = {
    platform: 'darwin',
    agents,
    ...(extra.options ? { options: extra.options } : {}),
    projects: {
      list: () => [],
      find: () => undefined,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned,
    portOpen: () => true,
    threads: (extra.threads ?? null) as ThreadStore | null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: extra.diagnostics ?? new Diagnostics(),
    git: () => null,
    events: new Proxy(extra.events ?? {}, {
      get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
    }) as SessionEvents,
    settings: () => ({ startModes: {}, ...extra.settings }) as never,
    ...(extra.worktrees ? { worktrees: extra.worktrees as WorktreeManager } : {}),
    ...(extra.attachments ? { attachments: extra.attachments } : {}),
    ...(extra.timings ? { timings: extra.timings } : {}),
    ...(extra.now ? { now: extra.now } : {}),
  }
  const sessions = new SessionManager(deps)
  managers.push(sessions)
  return { sessions, agents, file }
}

describe('Wave 2B-2: session lifecycle transition serialization (pr-6355)', () => {
  function makeLifecycleAgent(options: {
    stageRewind?: () => Promise<void>
    unstageRewind?: () => Promise<void>
    rewindSession?: (acpId: string) => Promise<{ sessionId: string }>
  }) {
    const targets = new Map<string, SessionTarget>()
    const prompts: string[] = []
    let seq = 0
    let replySeq = 0
    const capabilities = {
      loadSession: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: true,
      forkAtMessage: true,
      rewind: true,
      rewindFiles: true,
      steering: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      reopen: () => {},
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      newSession: async () => ({ sessionId: `oc-${++seq}`, config: [] }),
      resumeSession: async () => ({ config: [] }),
      loadSession: async () => ({ config: [] }),
      closeSession: async () => {},
      deleteSession: async () => {},
      prompt: async (acpId: string, blocks: readonly PromptBlock[]) => {
        const text = promptText(blocks)
        prompts.push(text)
        targets.get(acpId)?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `m:reply-${++replySeq}`,
                markdown: `Reply to ${text}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      stageRewind: async () => {
        await options.stageRewind?.()
      },
      unstageRewind: async () => {
        await options.unstageRewind?.()
      },
      rewindSession: async (acpId: string) =>
        options.rewindSession ? options.rewindSession(acpId) : { sessionId: acpId },
    } as unknown as AgentConnection
    const runtime = {
      agentId: 'opencode' as AgentId,
      init: { name: 'OpenCode', version: '1.0.0', capabilities, authMethods: [], raw: null },
      connection,
    } as unknown as AgentRuntime
    return {
      prompts,
      agents: {
        name: () => 'OpenCode',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    }
  }

  it('serializes rewind against concurrent prompt, queue, sendFromTool, fork, and overlapping rewind', async () => {
    const repo = path.join(dir, 'repo-rewind-serial')
    await mkdir(repo, { recursive: true })
    const stageGate = deferred()
    let stageEntered = false
    const rewindCuts: string[] = []
    const h = makeLifecycleAgent({
      stageRewind: async () => {
        stageEntered = true
        await stageGate.promise
      },
      rewindSession: async (acpId) => {
        rewindCuts.push(acpId)
        return { sessionId: acpId }
      },
    })
    const { sessions } = buildManager({ agents: h.agents })
    await sessions.load()
    const created = await sessions.create({ agentId: 'opencode', projectPath: repo })
    await sessions.queue(created.id, [{ type: 'text', text: 'Turn one' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    await sessions.queue(created.id, [{ type: 'text', text: 'Turn two' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    const userEntries = (await sessions.snapshot(created.id)).entries.filter(
      (e) => e.kind === 'user',
    )
    const turnOneId = userEntries[0]!.id
    const turnTwoId = userEntries[1]!.id

    const rewinding = sessions.rewind(created.id, turnTwoId, [])
    await vi.waitFor(() => expect(stageEntered).toBe(true))

    await expect(
      sessions.prompt(created.id, [{ type: 'text', text: 'Direct during rewind' }]),
    ).rejects.toMatchObject({ code: 'busy' })
    await expect(sessions.rewind(created.id, turnOneId, [])).rejects.toMatchObject({ code: 'busy' })
    await expect(sessions.fork(created.id, undefined, 'same')).rejects.toMatchObject({
      code: 'busy',
    })

    const queued = await sessions.queue(created.id, [
      { type: 'text', text: 'Queued during rewind' },
    ])
    expect(queued.itemId).toBeTruthy()
    const toolDelivery = await sessions.sendFromTool(
      created.id,
      'Report during rewind',
      { sessionId: 'child-1', title: 'Child' },
      false,
    )
    expect(toolDelivery).toEqual({ delivered: 'queued' })
    expect(h.prompts).toHaveLength(2)

    stageGate.resolve()
    const result = await rewinding
    expect(result.content).toEqual([{ type: 'text', text: 'Turn two' }])

    await vi.waitFor(() => expect(h.prompts).toHaveLength(4))
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(rewindCuts).toHaveLength(1)
    expect(h.prompts.slice(2)).toEqual(['Report during rewind', 'Queued during rewind'])
  })

  it('prevents delete, archive, and removeAll during rewind/putBack from resurrecting index or SQLite rows', async () => {
    const repo = path.join(dir, 'repo-rewind-teardown')
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(path.join(dir, 'threads-6355.db'), () => {})
    try {
      let stageGate = deferred()
      let stageEntered = false
      const unstageGate = deferred()
      let unstageEntered = false
      const h = makeLifecycleAgent({
        stageRewind: async () => {
          stageEntered = true
          await stageGate.promise
        },
        unstageRewind: async () => {
          unstageEntered = true
          await unstageGate.promise
        },
      })
      const { sessions, file } = buildManager({ agents: h.agents, threads: makeThreadStore(db) })
      await sessions.load()

      // 1. delete() during stageRewind waits via settled() and leaves no index/SQLite residue.
      const s1 = await sessions.create({ agentId: 'opencode', projectPath: repo })
      await sessions.queue(s1.id, [{ type: 'text', text: 'S1 turn' }])
      await vi.waitFor(() => expect(sessions.summary(s1.id).status).toBe('ready'))
      const s1UserId = (await sessions.snapshot(s1.id)).entries.find((e) => e.kind === 'user')!.id

      const rw1 = sessions.rewind(s1.id, s1UserId, [])
      await vi.waitFor(() => expect(stageEntered).toBe(true))
      let deleteDone = false
      const del1 = sessions.delete(s1.id).then(() => {
        deleteDone = true
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(deleteDone).toBe(false)
      stageGate.resolve()
      await Promise.all([rw1, del1])
      await file.flush()
      expect(sessions.has(s1.id)).toBe(false)
      expect((await file.load()).sessions.some((s) => s.id === s1.id)).toBe(false)
      expect(db.load(s1.id)).toBeNull()

      // 2. removeAll() while stageRewind is paused aborts rewind without resurrecting.
      stageGate = deferred()
      stageEntered = false
      const s2 = await sessions.create({ agentId: 'opencode', projectPath: repo })
      await sessions.queue(s2.id, [{ type: 'text', text: 'S2 turn' }])
      await vi.waitFor(() => expect(sessions.summary(s2.id).status).toBe('ready'))
      const s2UserId = (await sessions.snapshot(s2.id)).entries.find((e) => e.kind === 'user')!.id

      const rw2 = sessions.rewind(s2.id, s2UserId, [])
      await vi.waitFor(() => expect(stageEntered).toBe(true))
      await sessions.removeAll()
      stageGate.resolve()
      await expect(rw2).rejects.toThrow()
      await file.flush()
      expect(sessions.has(s2.id)).toBe(false)
      expect(db.load(s2.id)).toBeNull()

      // 3. archive() during putBack() waits for unstageRewind via settled() and preserves restored state.
      stageGate = deferred()
      stageGate.resolve()
      const s3 = await sessions.create({ agentId: 'opencode', projectPath: repo })
      await sessions.queue(s3.id, [{ type: 'text', text: 'S3 turn' }])
      await vi.waitFor(() => expect(sessions.summary(s3.id).status).toBe('ready'))
      const s3UserId = (await sessions.snapshot(s3.id)).entries.find((e) => e.kind === 'user')!.id
      await sessions.rewind(s3.id, s3UserId, [])

      const pb3 = sessions.putBack(s3.id)
      await vi.waitFor(() => expect(unstageEntered).toBe(true))
      let archiveDone = false
      const arch3 = sessions.archive(s3.id).then(() => {
        archiveDone = true
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(archiveDone).toBe(false)
      unstageGate.resolve()
      await Promise.all([pb3, arch3])
      await file.flush()
      const stored3 = (await file.load()).sessions.find((s) => s.id === s3.id)
      expect(stored3?.archivedAt).toBeTypeOf('number')
      expect(stored3?.rewound).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe('Wave 2B-2: running sub-session follow-up & steering stall guards (pr-8292)', () => {
  function makeSteerHarness(extra?: { attachments?: SessionManagerDeps['attachments'] }) {
    const targets = new Map<string, SessionTarget>()
    const prompts: Array<{
      acpSessionId: string
      text: string
      sent?: (ref: string) => void
      done: Deferred<PromptResult>
    }> = []
    const steers: Array<{ acpSessionId: string; text: string }> = []
    const cancels: string[] = []
    let steerOutcome: 'injected' | 'promptRequired' = 'injected'
    let acpSeq = 0

    const capabilities = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      steering: true,
      prompt: { image: true, audio: false, embeddedContext: true },
    }
    const modeConfig = (value = 'agent'): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        category: 'mode',
        value,
        choices: [
          { value: 'read-only', name: 'Read only' },
          { value: 'agent', name: 'Agent' },
        ],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      reopen: () => {},
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      newSession: async () => ({ sessionId: `codex-${++acpSeq}`, config: modeConfig() }),
      resumeSession: async () => ({ config: modeConfig() }),
      setConfigOption: async (_id: string, _optId: string, val: string) => modeConfig(val),
      closeSession: async () => {},
      prompt: (
        acpSessionId: string,
        blocks: readonly PromptBlock[],
        sent?: (ref: string) => void,
      ) => {
        const done = deferred<PromptResult>()
        prompts.push({ acpSessionId, text: promptText(blocks), sent, done })
        return done.promise
      },
      steer: async (acpSessionId: string, blocks: readonly PromptBlock[]) => {
        if (steerOutcome === 'promptRequired') return 'promptRequired' as const
        steers.push({ acpSessionId, text: promptText(blocks) })
        return 'injected' as const
      },
      cancel: async (acpSessionId: string) => {
        cancels.push(acpSessionId)
        const pending = prompts.at(-1)
        pending?.done.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
    } as unknown as AgentConnection
    const runtime = {
      agentId: 'codex' as AgentId,
      init: { name: 'Codex', version: '1.0.0', capabilities, authMethods: [], raw: null },
      connection,
    } as unknown as AgentRuntime
    const { sessions } = buildManager({
      agents: {
        name: () => 'Codex',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
      attachments: extra?.attachments,
    })
    return {
      sessions,
      targets,
      prompts,
      steers,
      cancels,
      setSteerOutcome: (next: 'injected' | 'promptRequired') => {
        steerOutcome = next
      },
    }
  }

  it('refuses steer behind non-question tool permission, lets sendNow cancel & send, and allows steering over question cards', async () => {
    const h = makeSteerHarness()
    await h.sessions.load()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Run sub-task',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const childAcpId = h.prompts[0]!.acpSessionId
    const childTarget = h.targets.get(childAcpId)!

    let toolPermissionOutcome: unknown = null
    const toolPerm = childTarget
      .requestPermission(
        {
          toolCallId: 'bash-1',
          toolEntryId: 'tool-bash-1',
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 'tool-bash-1',
                  title: 'Run shell command',
                  toolKind: 'execute',
                  status: 'pending',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [
            { id: 'allow', name: 'Allow', kind: 'allow_once' },
            { id: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        new AbortController().signal,
      )
      .then((ans) => {
        toolPermissionOutcome = ans
        return ans
      })

    const queued = await h.sessions.queue(childId, [{ type: 'text', text: 'Supplement task' }])
    await h.sessions.steer(childId, queued.itemId!)
    expect(h.steers).toHaveLength(0)
    expect((await h.sessions.open(childId)).session.queue).toHaveLength(1)
    expect(toolPermissionOutcome).toBeNull()

    await h.sessions.sendNow(childId, queued.itemId!)
    await toolPerm
    expect(toolPermissionOutcome).toBe('cancelled')
    expect(h.cancels).toContain(childAcpId)
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]!.text).toBe('Supplement task')

    let questionOutcome: unknown = null
    const questionPerm = childTarget
      .requestPermission(
        {
          toolCallId: 'q-steer',
          toolEntryId: 'tool-q-steer',
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 'tool-q-steer',
                  title: 'Clarify',
                  toolKind: 'other',
                  status: 'pending',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [{ id: 'answer:0', name: 'Option A', kind: 'allow_once' }],
          questions: [
            {
              header: 'Clarify',
              question: 'Which approach?',
              multiSelect: false,
              allowsText: false,
              secret: false,
              options: [{ label: 'Option A', description: 'First option' }],
            },
          ],
        },
        new AbortController().signal,
      )
      .then((ans) => {
        questionOutcome = ans
        return ans
      })

    const qFollowUp = await h.sessions.queue(childId, [{ type: 'text', text: 'Use approach B' }])
    await h.sessions.steer(childId, qFollowUp.itemId!)
    await questionPerm
    expect(h.steers).toHaveLength(1)
    expect(h.steers[0]!.text).toBe('Use approach B')
    expect(questionOutcome).toEqual({ answers: [] })

    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })

  it('defers sendFromTool during pre-dispatch and blocking permission, then steers on sent() and stopWaiting()', async () => {
    const attachGate = deferred<Buffer>()
    const record = {
      id: 'att-prep',
      name: 'att-prep.txt',
      mimeType: 'text/plain',
      size: 12,
      type: 'text' as const,
      hash: 'hash-att-prep',
      uri: null,
      sent: null,
      thumb: null,
      blob: null,
    }
    const h = makeSteerHarness({
      attachments: {
        get: () => record,
        view: () => record,
        bytes: async () => attachGate.promise,
        sentLink: async () => 'file:///tmp/att-prep.txt',
        held: () => [],
        release: async () => {},
      } as never,
    })
    await h.sessions.load()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Turn 1',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () =>
      expect((await h.sessions.open(childId)).session.status).toBe('ready'),
    )

    // Turn 2 awaits attachment bytes -> promptDispatched === false.
    await h.sessions.prompt(childId, [
      { type: 'text', text: 'Turn 2' },
      { type: 'ref', ref: { kind: 'attachment', attachment: record } },
    ])
    const queuedPreDispatch = await h.sessions.sendFromTool(
      childId,
      'Parent pre-dispatch',
      { sessionId: parent.id, title: 'Parent', report: false },
      false,
    )
    expect(queuedPreDispatch).toEqual({ delivered: 'queued' })
    expect(h.steers).toHaveLength(0)

    attachGate.resolve(Buffer.from('payload', 'utf8'))
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    h.prompts[1]!.sent?.('ref-turn-2')
    await vi.waitFor(() => expect(h.steers).toHaveLength(1))
    expect(h.steers[0]!.text).toContain('Parent pre-dispatch')

    // Now block Turn 2 on a tool permission, send another inter-session message, then abort permission.
    const childTarget = h.targets.get(h.prompts[1]!.acpSessionId)!
    const ac = new AbortController()
    const perm = childTarget
      .requestPermission(
        {
          toolCallId: 'edit-1',
          toolEntryId: 'tool-edit-1',
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 'tool-edit-1',
                  title: 'Edit file',
                  toolKind: 'edit',
                  status: 'pending',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
        ac.signal,
      )
      .catch(() => 'withdrawn')

    const duringPerm = await h.sessions.sendFromTool(
      childId,
      'After withdrawal',
      { sessionId: parent.id, title: 'Parent', report: false },
      false,
    )
    expect(duringPerm).toEqual({ delivered: 'queued' })
    expect(h.steers).toHaveLength(1)

    ac.abort(new Error('withdrawn'))
    await perm
    await vi.waitFor(() => expect(h.steers).toHaveLength(2))
    expect(h.steers[1]!.text).toContain('After withdrawal')

    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })
})

describe('Wave 2B-2: autoCompactWindow preservation (pr-8055)', () => {
  it('preserves usage.autoCompactWindow across turn totals, context breakdown reads, and compaction pending', async () => {
    const repo = path.join(dir, 'repo-compact-window')
    await mkdir(repo, { recursive: true })
    let registeredTarget: SessionTarget | null = null
    const breakdown = {
      model: 'claude-sonnet-4[1m]',
      used: 25_000,
      size: 1_048_576,
      autoCompactWindow: 160_000,
      categories: [
        { name: 'Messages', tokens: 25_000, share: 25_000 / 1_048_576 },
        { name: 'Free space', tokens: 1_023_576, share: 1_023_576 / 1_048_576 },
      ],
      lists: [],
      observedAt: 1_000,
    }
    const capabilities = {
      resumeSession: false,
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'claude-code' as AgentId,
      init: { name: 'Claude Code', version: '2.1.0', capabilities, authMethods: [], raw: null },
      connection: {
        isClosed: false,
        register: (_id: string, target: SessionTarget) => {
          registeredTarget = target
        },
        unregister: () => {},
        reopen: () => {},
        cancel: async () => {},
        closeSession: async () => {},
        close: () => {},
        newSession: async () => ({ sessionId: 'claude-compact-1', config: [] }),
        readContext: async () => breakdown,
        prompt: async () => {
          registeredTarget!.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  usage: {
                    used: 25_000,
                    size: 1_048_576,
                    autoCompactWindow: 160_000,
                    cost: { amount: 0.02, currency: 'USD' },
                    tokens: null,
                  },
                },
              },
            ],
            effects: [{ kind: 'request' }],
          })
          return {
            stopReason: 'end_turn' as StopReason,
            tokens: {
              total: 1_200,
              input: 1_000,
              output: 200,
              thought: null,
              cacheRead: null,
              cacheWrite: null,
            },
            models: [],
          }
        },
      },
    }
    const { sessions } = buildManager({
      timings: { contextDebounceMs: 10 },
      agents: {
        name: () => 'Claude Code',
        hasContext: () => true,
        status: () => ({ state: 'ready', capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()
    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'hello' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.usage).toMatchObject({
        used: 25_000,
        size: 1_048_576,
        autoCompactWindow: 160_000,
        tokens: { total: 1_200, input: 1_000, output: 200 },
      })
    })

    await sessions.context(created.id, true)
    expect((await sessions.open(created.id)).session.usage).toMatchObject({
      used: 25_000,
      size: 1_048_576,
      autoCompactWindow: 160_000,
    })

    registeredTarget!.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'compaction', id: 'c:compact', status: 'completed', summary: '' },
        },
      ],
      effects: [],
    })
    expect((await sessions.open(created.id)).session.usage).toMatchObject({
      used: 0,
      size: 1_048_576,
      autoCompactWindow: 160_000,
      pending: true,
    })
  })
})

describe('Wave 2B-2: Codex compaction model switch recovery (pr-8210)', () => {
  it('settles interrupted/failed compaction and renews Codex thread with carried history when switching models', async () => {
    const server = new FakeAppServer()
    let threadSeq = 0
    server.on('thread/start', (params) => {
      const id = `thread-cmp-${++threadSeq}`
      const model = typeof params.model === 'string' && params.model ? params.model : 'gpt-6.1-sol'
      return threadResponse(id, {
        cwd: (params.cwd as string) ?? '/repo',
        model,
        thread: {
          ...threadResponse(id).thread,
          cwd: (params.cwd as string) ?? '/repo',
          model,
        },
      })
    })
    server.on('thread/inject_items', () => ({}))

    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    const codexRuntime = { agentId: 'codex' as const, init, connection }
    try {
      const { sessions } = buildManager({
        agents: {
          name: () => 'Codex',
          status: () => ({ capabilities: init.capabilities, limits: [] }),
          runtime: () => codexRuntime,
          ensureReady: async () => codexRuntime,
        },
      })
      await sessions.load()

      // Turn 1 succeeds on gpt-6.1-sol.
      const created = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: 'Work on auth refactor' }],
      })
      const threadA = (await sessions.open(created.id)).session.acpSessionId!
      expect(threadA).toBe('thread-cmp-1')
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1))
      server.notify('turn/started', { threadId: threadA, turn: codexTurn('turn-1') })
      server.notify('item/completed', {
        threadId: threadA,
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Step 1 done', phase: null },
      })
      server.notify('turn/completed', { threadId: threadA, turn: codexTurn('turn-1', 'completed') })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

      // Turn 2 starts compaction and gets interrupted -> settles compaction to cancelled.
      await sessions.prompt(created.id, [{ type: 'text', text: 'Continue step 2' }])
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(2))
      server.notify('turn/started', { threadId: threadA, turn: codexTurn('turn-2') })
      server.notify('item/started', {
        threadId: threadA,
        turnId: 'turn-2',
        item: { type: 'contextCompaction', id: 'cmp-a-1' },
      })
      await sessions.cancel(created.id)
      server.notify('turn/completed', {
        threadId: threadA,
        turn: codexTurn('turn-2', 'interrupted'),
      })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      const afterCancel = await sessions.open(created.id)
      expect(afterCancel.entries.find((e) => e.kind === 'compaction')).toMatchObject({
        kind: 'compaction',
        status: 'cancelled',
      })

      // Staying on same model reuses threadA.
      await sessions.prompt(created.id, [{ type: 'text', text: 'Retry same model' }])
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(3))
      expect(server.sent('turn/start')[2]).toMatchObject({
        threadId: threadA,
        model: 'gpt-6.1-sol',
      })
      server.notify('turn/started', { threadId: threadA, turn: codexTurn('turn-3') })
      server.notify('item/started', {
        threadId: threadA,
        turnId: 'turn-3',
        item: { type: 'contextCompaction', id: 'cmp-a-2' },
      })
      server.notify('turn/completed', {
        threadId: threadA,
        turn: {
          ...codexTurn('turn-3', 'failed'),
          error: {
            message: 'Error running remote compact task: 502 Bad Gateway',
            codexErrorInfo: { other: { httpStatusCode: 502 } },
            additionalDetails: null,
          },
        },
      })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      const afterFail = await sessions.open(created.id)
      const failedCompaction = [...afterFail.entries].reverse().find((e) => e.kind === 'compaction')
      expect(failedCompaction).toMatchObject({ kind: 'compaction', status: 'failed' })

      // Switching to gpt-5.6-luna renews onto a fresh thread directly on gpt-5.6-luna with carried history.
      await sessions.setConfigOption(created.id, 'model', 'gpt-5.6-luna')
      await sessions.prompt(created.id, [{ type: 'text', text: 'Proceed on model B' }])
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(4))

      expect(server.sent('thread/start')).toHaveLength(2)
      expect(server.sent('thread/start')[1]).toMatchObject({ cwd: '/repo', model: 'gpt-5.6-luna' })
      expect(server.sent('thread/inject_items')).toHaveLength(1)
      expect(JSON.stringify(server.sent('thread/inject_items')[0])).toContain(
        'Work on auth refactor',
      )
      expect(server.sent('turn/start')[3]).toMatchObject({
        threadId: 'thread-cmp-2',
        model: 'gpt-5.6-luna',
      })

      server.notify('turn/completed', {
        threadId: 'thread-cmp-2',
        turn: codexTurn('turn-4', 'completed'),
      })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    } finally {
      connection.close()
    }
  })
})

describe('Wave 2B-2: out-of-turn plan approval stop cleanly (pr-8234)', () => {
  it('settles an out-of-turn completed plan approval on sessions.cancel and returns to ready', async () => {
    const repo = path.join(dir, 'repo-plan-cancel')
    await mkdir(repo, { recursive: true })
    let sessionTarget: SessionTarget | null = null
    const planMarkdown = '# Plan\n\n1. Ship fix\n'
    const cancelSpy = vi.fn(async () => {})
    const capabilities = {
      loadSession: true,
      resumeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'codex' as const,
      init: { name: 'Codex', version: '1.0.0', capabilities, authMethods: [], raw: null },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        close: () => {},
        reopen: () => {},
        newSession: async () => ({ sessionId: 'codex-plan-1', config: [] }),
        resumeSession: async () => ({ config: [] }),
        prompt: async () => {
          sessionTarget!.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 't:plan-1',
                  title: 'Plan',
                  toolKind: 'switch_mode',
                  status: 'completed',
                  content: [{ type: 'markdown', markdown: planMarkdown }],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                  planVersion: 1,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason }
        },
        cancel: cancelSpy,
        register: (_id: string, target: SessionTarget) => {
          sessionTarget = target
        },
        unregister: () => {},
      },
    }
    const { sessions } = buildManager({
      agents: {
        name: () => 'Codex',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()
    const created = await sessions.create({ agentId: 'codex', projectPath: repo, title: 'Plan' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'Draft a plan' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    const permPromise = sessionTarget!.requestPermission(
      {
        toolCallId: 'plan-1',
        toolEntryId: 't:plan-1',
        output: { patches: [], effects: [] },
        options: [
          { id: 'implement', name: 'Implement', kind: 'allow_once', preferred: true },
          { id: 'keep_planning', name: 'Keep planning', kind: 'reject_once', note: true },
        ],
        plan: planMarkdown,
      },
      new AbortController().signal,
    )

    expect((await sessions.snapshot(created.id)).session.status).toBe('awaiting_permission')
    await sessions.cancel(created.id)
    await expect(permPromise).resolves.toBe('cancelled')
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(cancelSpy).not.toHaveBeenCalled()
    const settled = (await sessions.snapshot(created.id)).entries.find((e) => e.id === 't:plan-1')
    expect(settled).toMatchObject({
      kind: 'tool',
      status: 'completed',
      permission: null,
      permissionResult: 'cancelled',
    })
  })
})

describe('Wave 2B-2: Codex root title protection, archive/unarchive sync & delete propagation (pr-6302, pr-6441)', () => {
  it('repairs stale root titles, ignores reserved Codex titles, syncs archive/unarchive, and propagates delete/unarchive errors', async () => {
    const server = new FakeAppServer()
    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    const db = ThreadDb.open(path.join(dir, 'threads-6302.db'), () => {})
    const endedBatches: string[][] = []
    let readyRuntime: { agentId: 'codex'; init: typeof init; connection: CodexConnection } | null =
      {
        agentId: 'codex',
        init,
        connection,
      }
    let ensureReadyErr: Error | null = null

    try {
      const store = sessionsFile(dir, () => {})
      const base = {
        agentId: 'codex' as const,
        projectPath: '/repo',
        createdAt: 1,
        updatedAt: 1,
        lastViewedAt: null,
        parentId: null,
        origin: 'user' as const,
        description: null,
        branch: null,
      }
      store.save({
        version: 1,
        sessions: [
          {
            ...base,
            id: 'stale-root',
            acpSessionId: 'thread-stale-root',
            title: 'root',
            titleSource: 'agent',
          },
          {
            ...base,
            id: 'custom-root',
            acpSessionId: 'thread-custom-root',
            title: 'root',
            customTitle: 'root',
          },
        ],
      })
      await store.flush()
      db.write('stale-root', {
        head: { acpSessionId: 'thread-stale-root', agentId: 'codex' },
        entries: [
          {
            pos: 0,
            entry: {
              kind: 'user',
              id: 'u:1',
              content: [{ type: 'text', text: 'Recovered title' }],
            },
          },
        ],
        session: EMPTY_SESSION,
      })

      const runtime = { agentId: 'codex' as const, init, connection }
      const { sessions } = buildManager({
        threads: makeThreadStore(db),
        events: { ended: (ids) => endedBatches.push(ids) },
        agents: {
          name: () => 'Codex',
          status: () => ({ capabilities: init.capabilities, limits: [] }),
          runtime: () => readyRuntime,
          ensureReady: async () => {
            if (ensureReadyErr) throw ensureReadyErr
            return runtime
          },
        },
      })
      await sessions.load()

      // Stale root cleared, explicit customTitle kept.
      expect(sessions.summary('stale-root').title).toBeNull()
      expect(sessions.summary('custom-root').title).toBe('root')
      expect((await sessions.open('stale-root')).session.title).toBe('Recovered title')

      // Live Codex session ignores root / /root / null updates.
      const created = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: 'Keep my title' }],
      })
      const threadId = (await sessions.open(created.id)).session.acpSessionId!
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1))
      server.notify('turn/started', { threadId, turn: codexTurn('turn-1') })
      server.notify('thread/name/updated', { threadId, threadName: 'root' })
      server.notify('thread/name/updated', { threadId, threadName: '/root' })
      server.notify('thread/name/updated', { threadId, threadName: null })
      server.notify('turn/completed', { threadId, turn: codexTurn('turn-1', 'completed') })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      expect(sessions.summary(created.id).title).toBe('Keep my title')

      // listImportable & importSession ignore reserved titles.
      server.on('thread/list', () => ({
        data: [
          {
            ...threadResponse('thread-root-import').thread,
            cwd: '/repo',
            name: 'root',
            preview: '/root',
          },
        ],
        nextCursor: null,
      }))
      const listed = await sessions.listImportable('codex', '/repo', null)
      expect(listed.sessions).toEqual([
        expect.objectContaining({ acpSessionId: 'thread-root-import', title: null }),
      ])
      const imported = await sessions.importSession({
        agentId: 'codex',
        acpSessionId: 'thread-root-import',
        projectPath: '/repo',
      })
      expect(imported.title).toBeNull()

      // Archive, unarchive, and cold ensureReady failure on unarchive (pr-6441).
      await sessions.archive(created.id)
      expect(server.sent('thread/archive')).toEqual([{ threadId }])
      expect(sessions.summary(created.id).archivedAt).not.toBeNull()

      readyRuntime = null
      ensureReadyErr = new HostError('agent_unavailable', 'Codex unreachable')
      await expect(sessions.unarchive(created.id)).rejects.toBeInstanceOf(HostError)
      expect(sessions.summary(created.id).archivedAt).not.toBeNull()

      ensureReadyErr = null
      readyRuntime = runtime
      await sessions.unarchive(created.id)
      expect(server.sent('thread/unarchive')).toEqual([{ threadId }])
      expect(sessions.summary(created.id).archivedAt).toBeNull()

      // Re-importing archived Codex session syncs thread/unarchive.
      await sessions.archive(created.id)
      const reimported = await sessions.importSession({
        agentId: 'codex',
        acpSessionId: threadId,
        projectPath: '/repo',
      })
      expect(reimported.archivedAt).toBeNull()
      expect(server.sent('thread/unarchive')).toHaveLength(2)

      // Failed thread/delete propagates HostError without dropping local state.
      endedBatches.length = 0
      server.on('thread/delete', () => {
        throw new FakeRpcError(-32600, `thread ${threadId} already has an active writer`)
      })
      await expect(sessions.delete(created.id)).rejects.toBeInstanceOf(HostError)
      expect(sessions.has(created.id)).toBe(true)
      expect(endedBatches).toEqual([])

      // Missing rollout succeeds idempotently.
      server.on('thread/delete', () => {
        throw new FakeRpcError(-32600, `no rollout found for thread id ${threadId}`)
      })
      await expect(sessions.delete(created.id)).resolves.toBeUndefined()
      expect(sessions.has(created.id)).toBe(false)
      expect(endedBatches).toEqual([[created.id]])
    } finally {
      connection.close()
      db.close()
    }
  })

  it('flushes uncheckpointed entries to disk when deleting a live Codex session whose upstream deleteSession rejects', async () => {
    const server = new FakeAppServer()
    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    const db = ThreadDb.open(path.join(dir, 'threads-codex-delete-kept.db'), () => {})
    const runtime = { agentId: 'codex' as const, init, connection }

    try {
      const { sessions } = buildManager({
        threads: makeThreadStore(db),
        timings: { checkpointMs: 60_000 },
        agents: {
          name: () => 'Codex',
          status: () => ({ capabilities: init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
        },
      })
      await sessions.load()

      const created = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: 'Persist my streamed reply' }],
      })
      const threadId = (await sessions.open(created.id)).session.acpSessionId!
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1))
      const turnId = 'turn-uncheckpointed'
      server.notify('turn/started', { threadId, turn: codexTurn(turnId) })
      server.notify('item/started', {
        threadId,
        turnId,
        item: { type: 'agentMessage', id: 'msg-uncheckpointed', text: '', phase: 'final_answer' },
      })
      server.notify('item/agentMessage/delta', {
        threadId,
        turnId,
        itemId: 'msg-uncheckpointed',
        delta: 'Important uncheckpointed answer',
      })
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(
          snap.entries.some(
            (entry) =>
              entry.kind === 'agent' && entry.markdown.includes('Important uncheckpointed answer'),
          ),
        ).toBe(true)
      })

      // Before delete, the long checkpoint interval means this streamed text is not yet on disk.
      const beforeDisk = db.load(created.id)
      expect(
        beforeDisk?.entries.some(
          ({ entry }) =>
            entry.kind === 'agent' && entry.markdown.includes('Important uncheckpointed answer'),
        ),
      ).not.toBe(true)

      server.on('thread/delete', () => {
        throw new FakeRpcError(-32600, `thread ${threadId} already has an active writer`)
      })
      await expect(sessions.delete(created.id)).rejects.toBeInstanceOf(HostError)
      expect(sessions.has(created.id)).toBe(true)

      // Closing with kept=true flushed the latest uncheckpointed entry before dropLive.
      const afterDisk = db.load(created.id)
      expect(
        afterDisk?.entries.some(
          ({ entry }) =>
            entry.kind === 'agent' && entry.markdown.includes('Important uncheckpointed answer'),
        ),
      ).toBe(true)

      // Reopening the session reads back the preserved entry from disk.
      const reopened = await sessions.open(created.id)
      expect(
        reopened.entries.some(
          (entry) =>
            entry.kind === 'agent' && entry.markdown.includes('Important uncheckpointed answer'),
        ),
      ).toBe(true)

      // Once upstream deletion succeeds, both index and stored thread are removed.
      server.on('thread/delete', () => ({}))
      await expect(sessions.delete(created.id)).resolves.toBeUndefined()
      expect(sessions.has(created.id)).toBe(false)
      await vi.waitFor(() => expect(db.load(created.id)).toBeNull())
    } finally {
      connection.close()
      db.close()
    }
  })
})

describe('Wave 2B-2: Codex credit-covered turn feedback (pr-6862)', () => {
  it('calls noteCodexTurnSucceeded with a real ConfigOption on official Codex success and noteCodexLimitRejected before failedTurn on usageLimitExceeded', async () => {
    const repo = path.join(dir, 'repo-codex-credits')
    await mkdir(repo, { recursive: true })
    let clock = 1_800_000_000_000
    const targets = new Map<string, SessionTarget>()
    let behavior: 'reject_limit' | 'succeed' | 'network_error' = 'reject_limit'
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5.3-codex-spark', name: 'GPT-5.3-Codex-Spark' },
      ],
    }
    let agentLimits: PlanLimit[] = [
      {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt: clock + 86_400_000,
        state: 'reached',
        observedAt: clock - 10_000,
      },
    ]
    const capabilities = {
      resumeSession: true,
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'codex' as const,
      init: { name: 'Codex', version: '1.0.0', capabilities, authMethods: [], raw: null },
      connection: {
        isClosed: false,
        register: (id: string, target: SessionTarget) => targets.set(id, target),
        unregister: (id: string) => targets.delete(id),
        reopen: () => {},
        newSession: async () => ({ sessionId: 'acp-codex-1', config: [modelOption] }),
        resumeSession: async () => ({ config: [modelOption] }),
        cancel: async () => {},
        close: () => {},
        prompt: async (acpId: string) => {
          if (behavior === 'reject_limit') {
            throw new AgentRequestError('agent_error', 'You have reached your usage limit', null, {
              codexErrorInfo: 'usageLimitExceeded',
            })
          }
          if (behavior === 'network_error') {
            throw new AgentRequestError('agent_error', 'Connection reset by peer (ECONNRESET)')
          }
          targets.get(acpId)?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `a-${clock}`,
                  markdown: 'Working on credits.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null }
        },
      },
    }
    const turnSucceededCalls: Array<{
      model?: ConfigOption
      turnStartedAt: number
      now: number
    }> = []
    const limitRejectedCalls: number[] = []
    const { sessions } = buildManager({
      now: () => clock,
      agents: {
        name: () => 'Codex',
        status: () => ({
          id: 'codex',
          name: 'Codex',
          state: 'ready',
          capabilities,
          limits: agentLimits,
        }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
        noteCodexTurnSucceeded: (
          _agentId: string,
          details: { model?: ConfigOption; turnStartedAt: number; now?: number },
        ) => {
          const now = details.now ?? clock
          turnSucceededCalls.push({
            model: details.model,
            turnStartedAt: details.turnStartedAt,
            now,
          })
          agentLimits = agentLimits.map((l) => ({ ...l, extraUsage: true as const }))
        },
        noteCodexLimitRejected: (_agentId: string, now?: number) => {
          limitRejectedCalls.push(now ?? clock)
          agentLimits = agentLimits.map((l) => {
            const next = { ...l }
            delete next.extraUsage
            return next
          })
        },
      },
    })
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'First try' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).lastTurn?.reason).toBe('limit'))
    expect(limitRejectedCalls).toHaveLength(1)

    clock += 10_000
    behavior = 'succeed'
    await sessions.prompt(created.id, [{ type: 'text', text: 'With credits' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).lastTurn?.reason).toBe('end_turn'))
    expect(turnSucceededCalls).toHaveLength(1)
    expect(turnSucceededCalls[0]?.model).toEqual(modelOption)
    expect(agentLimits[0]?.extraUsage).toBe(true)

    clock += 10_000
    behavior = 'network_error'
    await sessions.prompt(created.id, [{ type: 'text', text: 'Transient error' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).lastTurn?.reason).toBe('failed'))
    expect(limitRejectedCalls).toHaveLength(1)
    expect(agentLimits[0]?.extraUsage).toBe(true)

    clock += 10_000
    behavior = 'reject_limit'
    await sessions.prompt(created.id, [{ type: 'text', text: 'Credits exhausted' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).lastTurn?.reason).toBe('limit'))
    expect(limitRejectedCalls).toHaveLength(2)
    expect(agentLimits[0]?.extraUsage).toBeUndefined()
  })

  it('does not mark an exhausted secondary Codex pool extraUsage on a standard model turn through real AgentManager', async () => {
    const repo = path.join(dir, 'repo-codex-real-manager')
    await mkdir(repo, { recursive: true })
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    let clock = 1_800_000_000_000
    const targets = new Map<string, SessionTarget>()
    let capturedHooks: ConnectionHooks | null = null
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5.3-codex-spark', name: 'GPT-5.3-Codex-Spark' },
      ],
    }
    const init: AgentInit = {
      protocolVersion: 1,
      name: 'codex',
      version: '0.175.0',
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: true,
        closeSession: false,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: null,
        logout: true,
        steering: false,
        mcpHttp: false,
        mcpSse: false,
        mcpStdio: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
      authMethods: [],
      raw: {},
    }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true } },
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const env = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: '/usr/bin', HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: { ...baseEnv },
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: process.version,
        npmPath: '/usr/bin/npm',
        nodePath: process.execPath,
      }),
    })
    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let exit!: () => void
          const exited = new Promise<ExitInfo>((resolve) => {
            exit = () => resolve({ code: 0, signal: null })
          })
          let stopped = false
          return {
            pid: 5151,
            startedAt: clock,
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            exited,
            get hasExited() {
              return stopped
            },
            stop: async () => {
              stopped = true
              exit()
              return { code: 0, signal: null }
            },
            kill: async () => {
              stopped = true
              exit()
            },
          } as unknown as SpawnedAgent
        },
      },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          reads: { limits: true },
          connect: (_transport, ctx) => {
            capturedHooks = ctx.hooks
            return {
              closed: new Promise<void>(() => {}),
              isClosed: false,
              initialize: async () => init,
              readLimits: async () => [],
              register: (id: string, target: SessionTarget) => targets.set(id, target),
              unregister: (id: string) => targets.delete(id),
              reopen: () => {},
              newSession: async () => ({ sessionId: 'acp-codex-real-1', config: [modelOption] }),
              resumeSession: async () => ({ config: [modelOption] }),
              cancel: async () => {},
              close: () => {},
              prompt: async (acpId: string) => {
                targets.get(acpId)?.apply({
                  patches: [
                    {
                      op: 'entry.add',
                      entry: {
                        kind: 'agent',
                        id: `a-real-${clock}`,
                        markdown: 'Standard model succeeded.',
                        attachments: [],
                        streaming: false,
                      },
                    },
                  ],
                  effects: [],
                })
                return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
              },
            } as unknown as AgentConnection
          },
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/usr/bin/codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: '/usr/bin/codex', args: ['app-server'], env: {} },
        },
        adapter: null,
        cli: { path: '/usr/bin/codex', version: '0.175.0', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    const savedOptions: AgentOptionsFile = { version: 1, agents: {} }
    const optionsStore = new AgentOptionsStore({
      file: {
        file: path.join(dir, 'agent-options.json'),
        load: async () => savedOptions,
        save: () => {},
        flush: async () => {},
      } as unknown as JsonFile<AgentOptionsFile>,
      changed: () => {},
    })
    await optionsStore.load()

    const { sessions } = buildManager({
      agents,
      options: optionsStore,
      now: () => clock,
    })

    try {
      await agents.list()
      await agents.ensureReady('codex')
      await sessions.load()
      expect(capturedHooks).not.toBeNull()

      capturedHooks!.account({ kind: 'account', label: 'ChatGPT Pro', email: 'pro@example.com' })
      capturedHooks!.balances?.([{ label: 'Balance', amount: 120, currency: 'credits' }])
      capturedHooks!.codexCredits?.('available', clock)

      const resetsAt = clock + 5 * 24 * 60 * 60 * 1000
      agents.setLimit('codex', {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 40,
        resetsAt,
        state: 'ok',
        observedAt: clock,
      })
      agents.setLimit('codex', {
        window: 'seven_day_spark',
        label: 'Weekly · GPT-5.3-Codex-Spark',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: clock,
      })

      clock += 5_000
      const created = await sessions.create({
        agentId: 'codex',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Run standard model' }],
      })
      await vi.waitFor(() => expect(sessions.summary(created.id).lastTurn?.reason).toBe('end_turn'))

      // Secondary exhausted spark pool MUST NOT be marked extraUsage on a gpt-5.4 turn.
      expect(
        agents.status('codex').limits.find((limit) => limit.window === 'seven_day_spark')
          ?.extraUsage,
      ).toBeUndefined()

      // When primary seven_day IS also reached, only seven_day gets extraUsage; seven_day_spark stays untouched.
      agents.setLimit('codex', {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: clock,
      })
      clock += 5_000
      await sessions.prompt(created.id, [{ type: 'text', text: 'Run on primary credits' }])
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      expect(
        agents.status('codex').limits.find((limit) => limit.window === 'seven_day')?.extraUsage,
      ).toBe(true)
      expect(
        agents.status('codex').limits.find((limit) => limit.window === 'seven_day_spark')
          ?.extraUsage,
      ).toBeUndefined()

      // Also verify SessionManager's optionsSeen hook forwards { allowAgyShrink: true } to AgentOptionsStore.started.
      const fullAgy: ConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-sonnet-4-6',
        choices: [
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
          { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        ],
      }
      const shrunkAgy: ConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-3-flash',
        choices: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
      }
      optionsStore.started('antigravity', [fullAgy], repo)
      agents.hooks.optionsSeen('antigravity', [shrunkAgy], repo, { allowAgyShrink: true })
      expect(
        optionsStore.get('antigravity')?.config.find((option) => option.category === 'model')
          ?.choices,
      ).toEqual([{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }])
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Wave 2B-2: DeepSeek unregister on closed turn failure (pr-8298) & supportsCompact gate (pr-7761)', () => {
  it('unregisters the session target before clearing connection on closed turn error and skips auto-compact when supportsCompact=false', async () => {
    const repo = path.join(dir, 'repo-dsh-gates')
    await mkdir(repo, { recursive: true })
    const sentPrompts: string[] = []
    const unregistered: string[] = []
    let mode: 'overflow' | 'closed' = 'overflow'
    const capabilities = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'deepseek' as const,
      init: {
        name: 'DeepSeek Harness',
        version: '0.3.0-rc.4',
        capabilities,
        authMethods: [],
        raw: null,
      },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        supportsCompact: false,
        register: () => {},
        unregister: (id: string) => unregistered.push(id),
        reopen: () => {},
        newSession: async () => ({ sessionId: 'dsh-s-1', config: [] }),
        resumeSession: async () => ({ config: [] }),
        closeSession: async () => {},
        cancel: async () => {},
        close: () => {},
        prompt: async (_id: string, blocks: readonly PromptBlock[]) => {
          sentPrompts.push(promptText(blocks))
          if (mode === 'overflow') {
            throw new AgentRequestError('agent_error', 'context_length_exceeded')
          }
          throw new AgentRequestError('closed', 'RPC closed prematurely')
        },
      },
    }
    const { sessions } = buildManager({
      agents: {
        name: () => 'DeepSeek Harness',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()

    // 1. supportsCompact=false skips auto-compact retry.
    const created = await sessions.create({
      agentId: 'deepseek',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'long message' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'notice')).toBe(true)
    })
    expect(sentPrompts).toEqual(['long message'])

    // 2. closed turn error unregisters the session target before clearing live.connection.
    mode = 'closed'
    await sessions.prompt(created.id, [{ type: 'text', text: 'drop rpc' }])
    await vi.waitFor(() => expect(unregistered).toContain('dsh-s-1'))
  })
})

describe('Wave 2B-2: Antigravity canForkRewind & noForkRewind guard (pr-6699)', () => {
  it('blocks turn 2+ rewind after subagent invocation, allows turn 1 reset clearing noForkRewind, and recovers from RewindUnsupportedError', async () => {
    const repo = path.join(dir, 'repo-agy-rewind')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    let acpSeq = 0
    let replySeq = 0
    let rejectRewind = false
    let rejectFork = false
    let canFork = true
    const newCalls: string[] = []
    const capabilities = {
      loadSession: true,
      resumeSession: true,
      closeSession: true,
      forkSession: true,
      forkAtMessage: true,
      rewind: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        name: 'Google Antigravity',
        version: '1.5.28',
        capabilities,
        authMethods: [],
        raw: null,
      },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: (id: string, target: SessionTarget) => targets.set(id, target),
        unregister: (id: string) => targets.delete(id),
        reopen: () => {},
        closeSession: async () => {},
        cancel: async () => {},
        close: () => {},
        canForkRewind: async () => canFork,
        newSession: async () => {
          const sid = `agy-s-${++acpSeq}`
          newCalls.push(sid)
          return { sessionId: sid, config: [] }
        },
        resumeSession: async () => ({ config: [] }),
        forkSession: async () => {
          if (rejectFork) {
            throw new ForkSubagentUnsupportedError(
              'Google Antigravity cannot fork conversations that invoked subagents',
            )
          }
          return { sessionId: `agy-fork-${++acpSeq}`, config: [] }
        },
        rewindSession: async (_sid: string, _cwd: string, point: { text: string }) => {
          if (point.text === 'first spawn-subagent') {
            return { sessionId: '' }
          }
          if (rejectRewind) {
            throw new RewindUnsupportedError(
              'Google Antigravity cannot rewind conversations that invoked subagents',
              'subagent',
            )
          }
          return { sessionId: `agy-rw-${++acpSeq}` }
        },
        prompt: async (sid: string, blocks: readonly PromptBlock[]) => {
          const text = promptText(blocks)
          const target = targets.get(sid)!
          if (text.includes('spawn-subagent')) {
            target.apply({
              patches: [],
              effects: [
                {
                  kind: 'subagent',
                  sessionId: `agy-child-${acpSeq}`,
                  title: 'Researcher',
                  state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
                },
              ],
            })
          }
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:step-${++replySeq}`,
                  markdown: `reply to ${text}`,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
      },
    }
    const { sessions } = buildManager({
      agents: {
        name: () => 'Google Antigravity',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()

    const created = await sessions.create({ agentId: 'antigravity', projectPath: repo })
    await sessions.queue(created.id, [{ type: 'text', text: 'first spawn-subagent' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    await sessions.queue(created.id, [{ type: 'text', text: 'second' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    const snap1 = await sessions.snapshot(created.id)
    expect(snap1.session.noForkRewind).toBe(true)
    const users = snap1.entries.filter((e) => e.kind === 'user')
    const firstId = users[0]!.id
    const secondId = users[1]!.id

    // 1. Turn 2+ rewind is proactively blocked without truncating thread.
    await expect(sessions.rewind(created.id, secondId, [])).rejects.toMatchObject({
      code: 'restricted',
    })
    expect((await sessions.snapshot(created.id)).session.rewound ?? null).toBeNull()

    // 2. Turn 1 reset succeeds (opens fresh session) and clears noForkRewind.
    const newBefore = newCalls.length
    await sessions.rewind(created.id, firstId, [])
    await sessions.queue(created.id, [{ type: 'text', text: 'clean first' }])
    await vi.waitFor(() => expect(newCalls.length).toBe(newBefore + 1))
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect((await sessions.snapshot(created.id)).session.noForkRewind).toBe(false)

    // 3. Runtime RewindUnsupportedError restores set-aside turns, marks noForkRewind, and clears rewound.
    await sessions.queue(created.id, [{ type: 'text', text: 'clean second' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    const cleanSecondId = (await sessions.snapshot(created.id)).entries.filter(
      (e) => e.kind === 'user',
    )[1]!.id
    rejectRewind = true
    await sessions.rewind(created.id, cleanSecondId, [])
    await sessions.queue(created.id, [{ type: 'text', text: 'edited second' }])
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(created.id)
      expect(snap.session.rewound).toBeNull()
      expect(snap.session.noForkRewind).toBe(true)
      expect(snap.entries.some((e) => e.kind === 'notice' && e.severity === 'error')).toBe(true)
    })

    // 4. ForkSubagentUnsupportedError on fork also marks noForkRewind on a fresh session.
    canFork = true
    rejectRewind = false
    rejectFork = true
    const clean = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'forkable' }],
    })
    await vi.waitFor(() => expect(sessions.summary(clean.id).status).toBe('ready'))
    await expect(sessions.fork(clean.id, undefined, 'same')).rejects.toThrow(/subagent/i)
    expect((await sessions.snapshot(clean.id)).session.noForkRewind).toBe(true)
  })
})

describe('Wave 2B-2: activeTurnCount & activeTurnSessions hook (pr-6288)', () => {
  it('distinguishes active turns/background tasks/working subagents from scheduled jobs and non-blocking waits', async () => {
    const repo = path.join(dir, 'repo-active-turn')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    const prompts: Array<{ acpId: string; done: Deferred<PromptResult> }> = []
    let acpSeq = 0
    const capabilities = {
      resumeSession: true,
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init: { name: 'Antigravity', version: '1.5.30', capabilities, authMethods: [], raw: null },
      connection: {
        isClosed: false,
        register: (id: string, target: SessionTarget) => targets.set(id, target),
        unregister: (id: string) => targets.delete(id),
        reopen: () => {},
        newSession: async () => ({ sessionId: `agy-act-${++acpSeq}`, config: [] }),
        resumeSession: async () => ({ config: [] }),
        cancel: async () => {},
        close: () => {},
        prompt: (acpId: string) => {
          const done = deferred<PromptResult>()
          prompts.push({ acpId, done })
          return done.promise
        },
      },
    }
    const { sessions, agents } = buildManager({
      agents: {
        name: () => 'Antigravity',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()
    const hooks = agents.hooks as AgentSessionHooks & {
      activeTurnSessions?: (agentId: AgentId) => number
    }
    expect(hooks.activeTurnSessions).toBeTypeOf('function')

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Run work' }],
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    const target = targets.get(prompts[0]!.acpId)!

    // Active turn counts in both busySessions and activeTurnSessions.
    expect(hooks.busySessions!('antigravity')).toBe(1)
    expect(hooks.activeTurnSessions!('antigravity')).toBe(1)
    expect(sessions.activeTurnCount('antigravity')).toBe(1)

    // Turn ends with only scheduled jobs -> busySessions stays 1, activeTurnSessions drops to 0.
    target.apply({ patches: [], effects: [{ kind: 'scheduled', jobs: 1 }] })
    prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(hooks.busySessions!('antigravity')).toBe(1)
    expect(hooks.activeTurnSessions!('antigravity')).toBe(0)

    // Non-blocking post-turn permission counts in busySessions, NOT activeTurnSessions.
    target.apply({ patches: [], effects: [{ kind: 'scheduled', jobs: 0 }] })
    expect(hooks.busySessions!('antigravity')).toBe(0)
    const ac = new AbortController()
    void target
      .requestPermission(
        {
          toolCallId: 'nb-1',
          toolEntryId: 't:nb-1',
          nonBlocking: true,
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 't:nb-1',
                  title: 'Optional check',
                  toolKind: 'other',
                  status: 'completed',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [{ id: 'ok', name: 'OK', kind: 'allow_once' }],
        },
        ac.signal,
      )
      .catch(() => {})
    expect(hooks.busySessions!('antigravity')).toBe(1)
    expect(hooks.activeTurnSessions!('antigravity')).toBe(0)

    // Running shell background task counts in activeTurnSessions.
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'tasks',
          tasks: [
            {
              id: 'shell-1',
              kind: 'shell',
              title: 'pnpm test',
              command: 'pnpm test',
              status: 'running',
              startedAt: 1,
              endedAt: null,
              summary: null,
            },
          ],
        },
      ],
    })
    expect(hooks.activeTurnSessions!('antigravity')).toBe(1)

    // Active subagent counts once and drops back to 0 when idle.
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [] },
        {
          kind: 'subagent',
          sessionId: 'acp-sub-1',
          canCancel: true,
          title: 'worker',
          state: { kind: 'running' },
        },
      ],
    })
    expect(hooks.activeTurnSessions!('antigravity')).toBe(1)
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'acp-sub-1',
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        },
      ],
    })
    expect(hooks.activeTurnSessions!('antigravity')).toBe(0)
    ac.abort()
  })
})

describe('Wave 2B-2: Antigravity exit convergence, OAuth EOF & busy refreshModels (pr-6366, pr-6451)', () => {
  const agyModelConfig = () => [
    {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      currentValue: 'gemini-4-neon',
      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
  ]

  it('converges running subagents on agent exit and keeps transient OAuth EOF retryable without authRequired', async () => {
    const repo = path.join(dir, 'repo-agy-6366')
    const ownHome = path.join(dir, 'agy-home-6366')
    const logDir = path.join(ownHome, '.gemini', 'antigravity-cli', 'log')
    await mkdir(repo, { recursive: true })
    await mkdir(logDir, { recursive: true })
    await writeAgyTokenFile(
      ownHome,
      JSON.stringify({
        token: {
          access_token: 'ya29.valid',
          refresh_token: '1//valid-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )

    let promptMode: 'eof' | 'invalid-grant' = 'eof'
    const app = agent({ name: 'agy-6366-eof' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.31' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-s-6366',
        configOptions: agyModelConfig(),
      }))
      .onRequest(methods.agent.session.prompt, async () => {
        if (promptMode === 'eof') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185459-707.log'),
            'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
          )
          throw new RequestError(-32000, 'Authentication required')
        }
        await writeFile(
          path.join(logDir, 'acp-server-20261215_185459-707.log'),
          'oauth2: "invalid_grant" Token has been expired or revoked\n',
        )
        throw new RequestError(-32000, 'Authentication required')
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity~work',
      name: 'Work',
      home: ownHome,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity~work', init, connection }
    const authRequired = vi.fn()
    const { sessions } = buildManager({
      agents: {
        name: () => 'Work',
        authRequired,
        status: () => ({ capabilities: init.capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()

    try {
      const created = await sessions.create({ agentId: 'antigravity~work', projectPath: repo })
      promptMode = 'eof'
      await sessions.prompt(created.id, [{ type: 'text', text: 'first try' }])
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(snap.session.status).toBe('ready')
        const notice = snap.entries.findLast((e) => e.kind === 'notice')
        expect(notice?.kind === 'notice' && notice.cause).toBe('turn_failed')
      })
      expect(authRequired).not.toHaveBeenCalled()

      promptMode = 'invalid-grant'
      await sessions.prompt(created.id, [{ type: 'text', text: 'second try' }])
      await vi.waitFor(async () => {
        expect((await sessions.snapshot(created.id)).session.status).toBe('auth_required')
      })
      expect(authRequired).toHaveBeenCalledWith('antigravity~work')
    } finally {
      connection.close()
    }
  })

  it('converges running Antigravity subagents on agent exit and reconciles persisted orphans on reconnect', async () => {
    const repo = path.join(dir, 'repo-agy-subagent-conv')
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(path.join(dir, 'threads-6366-sub.db'), () => {})
    const targets = new Map<string, SessionTarget>()
    const prompts: Deferred<PromptResult>[] = []
    let seq = 0
    const capabilities = {
      loadSession: true,
      resumeSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      close: () => {},
      closeSession: async () => {},
      cancel: async () => {},
      newSession: async () => ({ sessionId: `agy-root-${++seq}`, config: [] }),
      resumeSession: async () => ({ config: [] }),
      prompt: () => {
        const d = deferred<PromptResult>()
        prompts.push(d)
        return d.promise
      },
    } as unknown as AgentConnection
    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        name: 'Google Antigravity',
        version: '1.5.30',
        capabilities,
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const { sessions, agents } = buildManager({
      threads: makeThreadStore(db),
      agents: {
        name: () => 'Google Antigravity',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    })
    await sessions.load()

    try {
      const parent = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'delegate work' }],
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))
      const parentTarget = targets.get('agy-root-1')!
      parentTarget.apply({
        patches: [],
        effects: [
          {
            kind: 'subagent',
            sessionId: 'agy-child-exit-1',
            title: 'Researcher',
            state: { kind: 'running' },
          },
        ],
      })
      const childTarget = targets.get('agy-child-exit-1')!
      childTarget.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'tool',
              id: 't:sub-open',
              toolKind: 'read',
              title: 'Read README',
              status: 'in_progress',
              content: [],
              locations: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
        effects: [],
      })
      const childSummary = sessions
        .list()
        .find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
      expect(childSummary.status).toBe('running')

      // Simulate agy process crash mid-turn: subagent converges and closes in_progress tools.
      prompts[0]!.reject(new AgentRequestError('closed', 'The agent process exited'))
      agents.hooks?.agentExited('antigravity', { code: 1, signal: null })

      await vi.waitFor(() => {
        expect(sessions.summary(childSummary.id).status).not.toBe('running')
        const persisted = db.load(childSummary.id)
        expect(persisted?.session.subagent?.stopReason).toBe('cancelled')
        const tool = persisted?.entries.find((item) => item.entry.id === 't:sub-open')?.entry
        expect(tool?.kind === 'tool' && tool.status).toBe('cancelled')
        const turnEnd = persisted?.entries.findLast((item) => item.entry.kind === 'turn_end')?.entry
        expect(turnEnd?.kind === 'turn_end' && turnEnd.stopReason).toBe('cancelled')
      })
    } finally {
      db.close()
    }
  })

  it('reuses live Antigravity models during refreshModels while busy without calling readConfig', async () => {
    const repo = path.join(dir, 'repo-agy-6451')
    await mkdir(repo, { recursive: true })
    const readConfigCalls: string[] = []
    const prompts: Deferred<PromptResult>[] = []
    const baseConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]
    const updatedConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-pro', name: 'Gemini 4 Pro' },
        ],
      },
    ]
    let nextConfig = baseConfig
    let seq = 0
    const capabilities = {
      loadSession: true,
      resumeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init: { name: 'Antigravity', version: '1.5.31', capabilities, authMethods: [], raw: null },
      connection: {
        isClosed: false,
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        close: () => {},
        cancel: async () => {},
        newSession: async () => ({ sessionId: `agy-m-${++seq}`, config: nextConfig }),
        resumeSession: async () => ({ config: nextConfig }),
        prompt: () => {
          const d = deferred<PromptResult>()
          prompts.push(d)
          return d.promise
        },
      },
    }
    const { sessions } = buildManager({
      agents: {
        name: () => 'Antigravity',
        status: () => ({ capabilities, limits: [] }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
        readConfig: async (_agentId: AgentId, folder: string) => {
          readConfigCalls.push(folder)
          return updatedConfig
        },
      },
    })
    await sessions.load()

    nextConfig = baseConfig
    const sibling = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Sibling turn' }],
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    prompts[0]!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(sessions.summary(sibling.id).status).toBe('ready'))

    nextConfig = updatedConfig
    const main = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Active turn' }],
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(2))

    await sessions.refreshModels(sibling.id)
    expect(readConfigCalls).toEqual([])
    const modelOpt = (await sessions.snapshot(sibling.id)).session.config.find(
      (o) => o.category === 'model',
    )
    expect(
      modelOpt?.type === 'select' ? (modelOpt.choices ?? []).map((c) => c.value) : [],
    ).toContain('gemini-4-pro')

    prompts[1]!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(sessions.summary(main.id).status).toBe('ready'))

    await sessions.refreshModels(main.id)
    expect(readConfigCalls).toHaveLength(1)
  })
})

describe('Wave 2B-2: worktreeSetupLog guard (pr-7051) & pre-takeover fork worktree (pr-8239)', () => {
  it('guards worktreeSetupLog for removed/empty worktrees and creates/discards worktrees on pre-takeover reply fork', async () => {
    const projectDir = path.join(dir, 'repo-wt')
    const sourceWtPath = path.join(dir, 'wt-source')
    await Promise.all([
      mkdir(projectDir, { recursive: true }),
      mkdir(sourceWtPath, { recursive: true }),
    ])

    let acpSeq = 0
    let msgSeq = 0
    let createSeq = 0
    let blockNextCreate = false
    let releaseCreate!: () => void
    const createBlocked = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let createdRacePath = ''
    const targets = new Map<string, SessionTarget>()
    const createCalls: string[] = []
    const prepareCalls: string[] = []
    const removeCalls: string[] = []
    const setupLogCalls: string[] = []

    const makeRuntime = (agentId: AgentId, name: string) => ({
      agentId,
      init: {
        name,
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          forkSession: true,
          forkAtMessage: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection: {
        isClosed: false,
        register: (id: string, target: SessionTarget) => targets.set(id, target),
        unregister: (id: string) => targets.delete(id),
        reopen: () => {},
        close: () => {},
        closeSession: async () => {},
        cancel: async () => {},
        newSession: async () => ({ sessionId: `acp-${agentId}-${++acpSeq}`, config: [] }),
        resumeSession: async () => ({ config: [] }),
        forkSession: async () => ({ sessionId: `acp-${agentId}-fork-${++acpSeq}`, config: [] }),
        prompt: async (acpId: string): Promise<PromptResult> => {
          const seq = ++msgSeq
          targets.get(acpId)?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:reply-${seq}`,
                  markdown: `Reply ${seq} from ${agentId}`,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn', tokens: null, models: [] }
        },
      },
    })
    const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>([
      ['claude-code', makeRuntime('claude-code', 'Claude Code')],
      ['codex', makeRuntime('codex', 'Codex')],
    ])

    const worktrees: Partial<WorktreeManager> = {
      settings: () => ({ waitForSetup: false }) as never,
      inspect: vi.fn(async (_project: string, record: WorktreeRecord) => ({
        exists: true,
        branchExists: true,
        head: record.baseOid,
        uncommitted: 0,
        unpushed: 0,
        merged: false,
      })) as never,
      setupLog: (wtPath: string) => {
        setupLogCalls.push(wtPath)
        return { log: 'setup ok', start: 0, end: 8 }
      },
      prepare: vi.fn((_project: string, record: WorktreeRecord) => {
        prepareCalls.push(record.path)
      }) as never,
      stop: () => {},
      remove: vi.fn(async (_project: string, record: WorktreeRecord) => {
        removeCalls.push(record.path)
        return { branchDeleted: true }
      }) as never,
      create: vi.fn(async (_project: string, request: { base?: string }) => {
        const seq = ++createSeq
        const wtPath = seq === 1 ? sourceWtPath : path.join(dir, `wt-fork-${seq}`)
        await mkdir(wtPath, { recursive: true })
        createCalls.push(wtPath)
        if (blockNextCreate) {
          createdRacePath = wtPath
          await createBlocked
        }
        return {
          path: wtPath,
          branch: seq === 1 ? 'sarto/source' : `sarto/fork-${seq}`,
          base: request.base ?? 'main',
          baseOid: 'a'.repeat(40),
        }
      }) as never,
    }

    const store = sessionsFile(dir, () => {})
    store.save({
      version: 1,
      sessions: [
        {
          id: 'removed-wt-session',
          agentId: 'codex',
          acpSessionId: 'acp-old',
          projectPath: projectDir,
          title: 'Removed wt',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          worktree: {
            path: path.join(dir, 'gone'),
            branch: 'sarto/gone',
            base: 'main',
            baseOid: 'b'.repeat(40),
            removed: 'worktree',
          },
        },
      ],
    })
    await store.flush()

    const { sessions } = buildManager({
      worktrees,
      agents: {
        has: (id: AgentId) => runtimes.has(id),
        name: (id: AgentId) => runtimes.get(id)?.init.name ?? id,
        status: (id: AgentId) => ({
          capabilities: runtimes.get(id)!.init.capabilities,
          limits: [],
        }),
        runtime: (id: AgentId) => runtimes.get(id) ?? null,
        ensureReady: async (id: AgentId) => runtimes.get(id)!,
      },
    })
    await sessions.load()

    // pr-7051: removed worktree never invokes worktrees.setupLog().
    expect(sessions.worktreeSetupLog('removed-wt-session')).toEqual({ log: '', start: 0, end: 0 })
    expect(setupLogCalls).toEqual([])

    // pr-8239: create Claude session in worktree, switch to Codex, then fork pre-takeover reply.
    const source = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
      worktree: { base: 'main' },
    })
    await vi.waitFor(() => expect(sessions.summary(source.id).status).toBe('ready'))

    await sessions.switchAgent({
      sessionId: source.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Turn 2' }],
    })
    await vi.waitFor(() => expect(sessions.summary(source.id).status).toBe('ready'))

    const replyA = (await sessions.snapshot(source.id)).entries.find(
      (e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent',
    )!
    createCalls.length = 0
    prepareCalls.length = 0

    // Default fork ('new') creates and prepares an independent worktree.
    const forkNew = await sessions.fork(source.id, replyA.id)
    expect(forkNew.agentId).toBe('claude-code')
    expect(createCalls).toHaveLength(1)
    expect(forkNew.worktree?.path).toBeTruthy()
    expect(forkNew.worktree?.path).not.toBe(sourceWtPath)
    expect(prepareCalls).toEqual([forkNew.worktree!.path])

    // Explicit 'same' shares the source worktree without creating a new one.
    createCalls.length = 0
    prepareCalls.length = 0
    const forkSame = await sessions.fork(source.id, replyA.id, 'same')
    expect(createCalls).toHaveLength(0)
    expect(prepareCalls).toHaveLength(0)
    expect(forkSame.worktree?.path).toBe(sourceWtPath)

    // Source mutation mid-fork aborts and discards the newly created worktree.
    blockNextCreate = true
    const racingFork = sessions.fork(source.id, replyA.id)
    await vi.waitFor(() => expect(createdRacePath).not.toBe(''))
    await sessions.switchAgent({
      sessionId: source.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Switch mid-fork' }],
    })
    releaseCreate()
    await expect(racingFork).rejects.toThrow()
    await vi.waitFor(() => expect(removeCalls).toContain(createdRacePath))
  })
})
