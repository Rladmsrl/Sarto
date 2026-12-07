import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { agentOptionsFile, AgentOptionsStore } from './agent-options'
import type { AgentManager } from './agents'
import { CLAUDE_CODE } from './catalog'
import { claudeSdkDriver } from './claude/driver'
import { CodexConnection } from './codex/connection'
import type { SdkMessage } from './claude/sdk'
import {
  AgentRequestError,
  type OwnTitles,
  type SessionOptions,
  type SessionTarget,
} from './connection'
import { Diagnostics } from './diagnostics'
import type { IdleRelease } from './idle-release'
import type { LastRequest, OutsideReader } from './outside-sessions'
import { preparedFile, PreparedRecords, type PreparedFile } from './prepared'
import { ProjectHooksAnswers } from './project-hooks'
import { ProjectMcpAnswers } from './project-mcp'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { HostError } from './errors'
import {
  SessionManager,
  type SessionEvents,
  type SessionManagerDeps,
  type SessionTimings,
  turnRoundOf,
} from './sessions'
import {
  projectHooksFile,
  projectMcpFile,
  returnedFile,
  sessionsFile,
  type SessionRecord,
  type SessionsFile,
} from './storage'
import { FakeAppServer, threadResponse, turn as codexTurn } from './testing/fake-app-server'
import { FakeChild, FakeClaudeSdk } from './testing/fake-claude-sdk'
import { EMPTY_SESSION, type StoredThread } from './threads/model'
import type { ThreadStore } from './threads/store'
import type { AgentId, ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import type { WorktreeInspection } from './worktrees/api'
import type { WorktreeManager } from './worktrees/manager'

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-sessions-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

const log = () => {}

/** A manager over real index files in `dir`, with no agent, git or thread store behind it. */
function manager(
  projects: Partial<Projects> = {},
  extra: {
    agents?: Record<string, unknown>
    outside?: OutsideReader
    threads?: Partial<ThreadStore>
    settings?: Record<string, unknown>
    options?: AgentOptionsStore
    prepared?: PreparedRecords
    worktrees?: Partial<WorktreeManager>
    timings?: Partial<SessionTimings>
    settingsTargets?: SessionManagerDeps['settingsTargets']
    events?: Partial<SessionEvents>
    diagnostics?: Diagnostics
    projectMcp?: ProjectMcpAnswers
    projectHooks?: ProjectHooksAnswers
    folderDeclared?: SessionManagerDeps['folderDeclared']
    idleRelease?: IdleRelease
    usage?: SessionManagerDeps['usage']
    remoteClaude?: SessionManagerDeps['remoteClaude']
    cacheTtl?: SessionManagerDeps['cacheTtl']
  } = {},
) {
  const added: string[] = []
  const deps = {
    platform: 'darwin',
    agents: {
      has: () => true,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: null }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => null,
      ...extra.agents,
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async (folder: string) => {
        added.push(folder)
      },
      ...projects,
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: (extra.threads ?? null) as ThreadStore | null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: extra.diagnostics ?? new Diagnostics(),
    git: () => null,
    events: new Proxy(extra.events ?? {}, {
      get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
    }) as SessionEvents,
    settings: () => ({ startModes: {}, ...extra.settings }) as never,
    ...(extra.options ? { options: extra.options } : {}),
    ...(extra.outside ? { outside: extra.outside } : {}),
    ...(extra.prepared ? { prepared: extra.prepared } : {}),
    ...(extra.worktrees ? { worktrees: extra.worktrees as WorktreeManager } : {}),
    ...(extra.timings ? { timings: extra.timings } : {}),
    ...(extra.settingsTargets ? { settingsTargets: extra.settingsTargets } : {}),
    ...(extra.projectMcp ? { projectMcp: extra.projectMcp } : {}),
    ...(extra.projectHooks ? { projectHooks: extra.projectHooks } : {}),
    ...(extra.folderDeclared ? { folderDeclared: extra.folderDeclared } : {}),
    ...(extra.idleRelease ? { idleRelease: extra.idleRelease } : {}),
    ...(extra.usage ? { usage: extra.usage } : {}),
    ...(extra.remoteClaude ? { remoteClaude: extra.remoteClaude } : {}),
    ...(extra.cacheTtl ? { cacheTtl: extra.cacheTtl } : {}),
  } satisfies ConstructorParameters<typeof SessionManager>[0]
  const sessions = new SessionManager(deps)
  managers.push(sessions)
  return { sessions, added, agents: deps.agents }
}

/** An agent that lists `pages` of session ids for any folder, one page per call. */
function lists(...pages: string[][]): Record<string, unknown> {
  return {
    name: () => 'Agent',
    ensureReady: async () => ({
      init: { capabilities: { listSessions: true } },
      connection: {
        listSessions: async (_cwd: string, cursor: string | null) => {
          const at = cursor === null ? 0 : Number(cursor)
          return {
            sessions: pages[at].map((sessionId) => ({ sessionId, title: null, updatedAt: null })),
            nextCursor: at + 1 < pages.length ? String(at + 1) : null,
          }
        },
      },
    }),
  }
}

async function index(): Promise<SessionsFile | null> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8'))
  } catch {
    return null
  }
}

describe('the session index', () => {
  it('writes a session that first enters it at once, before a crash can lose it', async () => {
    const { sessions } = manager({}, { agents: lists(['acp-1']) })
    await sessions.load()
    const summary = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'acp-1',
    })
    await vi.waitFor(async () =>
      expect((await index())?.sessions.map((record) => record.id)).toEqual([summary.id]),
    )
  })
})

describe('importing a session from a terminal', () => {
  const last: LastRequest = {
    at: Date.parse('2026-11-16T10:00:00Z'),
    ttl: 60 * 60_000,
    model: 'claude-opus-5-5[1m]',
    effort: 'xhigh',
    fast: false,
    mode: 'auto',
    context: 120_000,
  }
  const reader = (held: boolean, asked: string[] = []): OutsideReader => ({
    lastRequest: async (_agent, _cwd, id) => {
      asked.push(id)
      return last
    },
    holder: async () => (held ? { pid: 42, entrypoint: 'cli', busy: false } : null),
    tail: async () => null,
  })

  it('refuses one a terminal still has open, and keeps nothing of it', async () => {
    const { sessions } = manager({}, { outside: reader(true), agents: lists(['cli-1']) })
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'cli-1',
      }),
    ).rejects.toMatchObject({ code: 'busy' })
    expect(sessions.list('/repo')).toEqual([])
  })

  it('keeps how its last request ran and its cache, and sends the guide ahead', async () => {
    const { sessions } = manager({}, { outside: reader(false), agents: lists(['cli-1']) })
    await sessions.load()
    const summary = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
    })
    expect(summary.cache).toEqual({ lastRequestAt: last.at, ttl: last.ttl })
    await vi.waitFor(async () =>
      expect((await index())?.sessions[0]).toMatchObject({
        acpSessionId: 'cli-1',
        cache: { lastRequestAt: last.at, ttl: last.ttl },
        outside: { model: 'claude-opus-5-5[1m]', effort: 'xhigh', fast: false, mode: 'auto' },
        instructionsAhead: true,
      }),
    )
  })

  it('refuses a session id its agent does not list for the folder, and keeps nothing of it', async () => {
    const { sessions, added } = manager({}, { outside: reader(false), agents: lists(['cli-1']) })
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'made-up',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(sessions.list('/repo')).toEqual([])
    expect(added).toEqual([])
    expect(await index()).toBeNull()
  })

  it('looks through every page its agent lists', async () => {
    const { sessions } = manager({}, { agents: lists(['a'], ['b'], ['cli-1']) })
    await sessions.load()
    await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
    })
    expect(sessions.list('/repo')).toHaveLength(1)
    await vi.waitFor(async () => expect((await index())?.sessions).toHaveLength(1))
  })

  it('stops looking at a cursor its agent gives twice', async () => {
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Agent',
          ensureReady: async () => ({
            init: { capabilities: { listSessions: true } },
            connection: {
              listSessions: async () => ({ sessions: [], nextCursor: 'same' }),
            },
          }),
        },
      },
    )
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'cli-1',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('refuses an agent that cannot list its sessions, which it cannot check', async () => {
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Agent',
          ensureReady: async () => ({ init: { capabilities: { listSessions: false } } }),
        },
      },
    )
    await sessions.load()
    await expect(
      sessions.importSession({ agentId: 'claude-code', projectPath: '/repo', acpSessionId: 'x' }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
  })

  it('copies one a terminal has open when asked to fork, with the settings of the original', async () => {
    const asked: string[] = []
    const copied: string[] = []
    const { sessions } = manager(
      {},
      {
        outside: reader(true, asked),
        agents: {
          ensureReady: async () => ({
            connection: {
              copySession: async (id: string) => {
                copied.push(id)
                return 'copy-1'
              },
            },
          }),
        },
      },
    )
    await sessions.load()
    await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
      fork: true,
    })
    expect(copied).toEqual(['cli-1'])
    expect(asked).toEqual(['cli-1'])
    await vi.waitFor(async () =>
      expect((await index())?.sessions[0]).toMatchObject({ acpSessionId: 'copy-1' }),
    )
  })
})

describe('restoring an archived session', () => {
  const archived: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    archivedAt: 3,
  }

  it('puts its project back in the list, which the sidebar shows it under', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [archived] })
    await store.flush()
    const { sessions, added } = manager()
    await sessions.load()
    await sessions.unarchive('s1')
    expect(added).toEqual(['/repo'])
  })
})

describe('archiving a session without its sub-sessions', () => {
  const record = (id: string, parentId: string | null, extra: Partial<SessionRecord> = {}) =>
    ({
      id,
      agentId: 'claude-code',
      acpSessionId: `acp-${id}`,
      projectPath: '/repo',
      title: id,
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId,
      origin: 'user',
      description: null,
      branch: null,
      ...extra,
    }) satisfies SessionRecord

  async function loaded(records: SessionRecord[]) {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: records })
    await store.flush()
    const { sessions } = manager()
    await sessions.load()
    return sessions
  }

  const tree = () => [
    record('p', null, { pinnedAt: 1 }),
    // A subagent of the session, and a sub-session under it, which is the session's too.
    record('a', 'p', { origin: 'subagent' }),
    record('c1', 'p'),
    record('c2', 'a'),
    record('g', 'c1'),
    record('gone', 'p', { archivedAt: 1 }),
  ]

  it('leaves its sub-sessions in the list on their own, and its subagents with it', async () => {
    const sessions = await loaded(tree())
    await sessions.archive('p', false)
    expect(sessions.summary('p')).toMatchObject({ archivedAt: expect.any(Number), pinnedAt: null })
    expect(sessions.summary('a').parentId).toBe('p')
    expect(sessions.summary('c1')).toMatchObject({ parentId: null, archivedAt: null })
    expect(sessions.summary('c2')).toMatchObject({ parentId: null, archivedAt: null })
    expect(sessions.summary('g').parentId).toBe('c1')
    expect(sessions.summary('gone').parentId).toBe('p')
    await sessions.flush()
    const left = (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions
    expect(left?.toSorted()).toEqual(['c1', 'c2'])
  })

  it('puts them back under it when restored after a restart, unpinned, unless gone', async () => {
    const before = await loaded(tree())
    await before.archive('p', false)
    before.pin('c1', true)
    await before.delete('c2')
    await before.flush()
    const { sessions } = manager()
    await sessions.load()
    await sessions.unarchive('p')
    expect(sessions.summary('p').archivedAt).toBeNull()
    expect(sessions.summary('c1')).toMatchObject({ parentId: 'p', pinnedAt: null })
    expect(sessions.has('c2')).toBe(false)
    await sessions.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions,
    ).toBeUndefined()
  })

  it('archives the whole tree by default', async () => {
    const sessions = await loaded(tree())
    await sessions.archive('p')
    expect(sessions.summary('c1').parentId).toBe('p')
    expect(sessions.summary('c2').parentId).toBe('a')
    await sessions.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions,
    ).toBeUndefined()
  })
})

describe('answering a problem report', () => {
  const record: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  }
  const stored: StoredThread = {
    head: { agentId: 'claude-code', acpSessionId: 'acp-1' },
    session: {
      title: null,
      config: [],
      commands: [],
      usage: null,
      subagent: null,
      context: null,
    },
    entries: [
      {
        pos: 0,
        entry: {
          kind: 'problem_report',
          id: 'e:1',
          title: 'Crash',
          details: 'It crashed',
          error: null,
          at: 1,
          outcome: null,
          after: null,
        },
      },
    ],
    setAside: [],
  }

  it('revives a session that was released, so its card still takes the answer', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()
    const { sessions } = manager(
      {},
      { threads: { load: async () => stored, write: async () => undefined } },
    )
    await sessions.load()
    await sessions.answerReport('s1', 'e:1', { kind: 'skipped' })
    const snapshot = await sessions.snapshot('s1')
    expect(snapshot.entries.find((entry) => entry.id === 'e:1')).toMatchObject({
      outcome: { kind: 'skipped' },
    })
  })
})

describe('signing in', () => {
  it('settles the notice that asked for it once the agent reports it is signed in', async () => {
    let starts = 0
    const agents: Record<string, unknown> = {
      name: () => 'Agent',
      authRequired: () => {},
      ensureReady: async () => ({
        init: { capabilities: {} },
        connection: {
          newSession: () => {
            starts++
            // The retry after the sign-in is left starting.
            if (starts > 1) return new Promise(() => {})
            return Promise.reject(new HostError('auth_required', 'Run the login command'))
          },
        },
      }),
    }
    const { sessions, agents: hooked } = manager({}, { agents })
    await sessions.load()
    const summary = await sessions.create({
      agentId: 'cline',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Hello' }],
    })
    const notices = async () =>
      (await sessions.open(summary.id)).entries.filter((entry) => entry.kind === 'notice')
    expect(await notices()).toMatchObject([
      { severity: 'error', description: 'Run the login command' },
    ])
    hooked.hooks.signedIn('cline')

    await vi.waitFor(() => expect(starts).toBe(2))
    const [notice, ...rest] = await notices()
    expect(rest).toEqual([])
    expect(notice).toMatchObject({ severity: 'info' })
    expect(notice).not.toMatchObject({ description: 'Run the login command' })
  })
})

describe('starting a session without a prepared one', () => {
  it('starts in the mode the settings name for new sessions, as a prepared one does', async () => {
    const mode = (value: string) => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    })
    const setConfigOption = vi.fn(async (_session: string, _id: string, value: string) => [
      mode(value),
    ])
    const agents: Record<string, unknown> = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      ensureReady: async () => ({
        init: { capabilities: {} },
        connection: {
          newSession: async () => ({ sessionId: 'acp-1', config: [mode('default')] }),
          setConfigOption,
          prompt: () => new Promise(() => {}),
          register: () => {},
          unregister: () => {},
          isClosed: false,
        },
      }),
    }
    const { sessions } = manager({}, { agents, settings: { startModes: { antigravity: 'auto' } } })
    await sessions.load()
    await sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    await vi.waitFor(() => expect(setConfigOption).toHaveBeenCalledWith('acp-1', 'mode', 'auto'))
    await sessions.flush()
  })
})

describe('preparing and adopting sub-sessions under a worktree parent', () => {
  const BASE_OID = 'a'.repeat(40)

  async function preparedIndex(): Promise<PreparedFile | null> {
    try {
      return JSON.parse(await readFile(path.join(dir, 'state', 'prepared-sessions.json'), 'utf8'))
    } catch {
      return null
    }
  }

  function fakeAgent() {
    let seq = 0
    const newSession = vi.fn<(cwd: string) => Promise<{ sessionId: string; config: unknown[] }>>(
      async () => ({
        sessionId: `acp-${++seq}`,
        config: [],
      }),
    )
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null }))
    const deleteSession = vi.fn(async () => {})
    const connection = {
      newSession,
      prompt,
      cancel: async () => {},
      deleteSession,
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: { capabilities: { deleteSession: true } },
      connection,
    }
    return {
      newSession,
      prompt,
      deleteSession,
      agents: {
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        status: () => ({
          capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
          limits: [],
        }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    }
  }

  const parentRecord = (
    id: string,
    projectPath: string,
    worktree: NonNullable<SessionRecord['worktree']>,
  ): SessionRecord => ({
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath,
    worktree,
    title: 'Parent',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  })

  it('opens the prepared session in the parent worktree and preserves it on adoption', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-0')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'sarto/wt-0', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const agent = fakeAgent()
    const removeWorktree = vi.fn()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        prepared,
        worktrees: { remove: removeWorktree, settings: () => ({ waitForSetup: true }) as never },
      },
    )
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    expect(agent.newSession.mock.calls[0]?.[0]).toBe(wtPath)
    expect(prep.parentId).toBe('parent')
    expect(prep.worktree).toMatchObject({ path: wtPath, branch: 'sarto/wt-0', state: 'ready' })
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([
      { agentId: 'claude-code', acpSessionId: 'acp-1', cwd: wtPath },
    ])

    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: prep.id,
      prompt: [{ type: 'text', text: 'Work in the worktree' }],
    })
    expect(child.id).toBe(prep.id)
    expect(child.parentId).toBe('parent')
    expect(child.worktree).toMatchObject({ path: wtPath, branch: 'sarto/wt-0', state: 'ready' })
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(1))

    await sessions.flush()
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([])
    const persisted = (await index())?.sessions.find((item) => item.id === child.id)
    expect(persisted?.worktree).toEqual(worktree)

    // Deleting the child leaves the parent's worktree record and folder untouched.
    await sessions.delete(child.id)
    expect(removeWorktree).not.toHaveBeenCalled()
    expect(sessions.summary('parent').worktree).toMatchObject({
      path: wtPath,
      branch: 'sarto/wt-0',
      state: 'ready',
    })
  })

  it('does not mix main-repository and worktree-child prepared sessions in cache or adoption', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-0')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'sarto/wt-0', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents })
    await sessions.load()

    const mainPrep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const childPrep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(childPrep.id).not.toBe(mainPrep.id)
    expect(agent.newSession.mock.calls.map((call) => call[0])).toEqual([repo, wtPath])

    // Adopting a main-repo prepared session when creating a worktree sub-session is refused.
    const otherMain = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-2')
    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: otherMain.id,
    })
    expect(child.id).not.toBe(otherMain.id)
    expect(child.parentId).toBe('parent')
    expect(child.worktree).toMatchObject({ path: wtPath, branch: 'sarto/wt-0', state: 'ready' })
    expect(agent.newSession.mock.calls.at(-1)?.[0]).toBe(wtPath)
    await sessions.flush()
  })

  it('recreates a missing parent worktree during prepare via cwdOf', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-missing')
    await mkdir(repo, { recursive: true })
    const worktree = {
      path: wtPath,
      branch: 'sarto/wt-missing',
      base: 'main',
      baseOid: BASE_OID,
      removed: 'worktree' as const,
    }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const recreate = vi.fn(async (_project: string, record: { path: string }) => {
      await mkdir(record.path, { recursive: true })
    })
    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents, worktrees: { recreate } })
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(recreate).toHaveBeenCalledTimes(1)
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    expect(agent.newSession.mock.calls[0]?.[0]).toBe(wtPath)
    expect(prep.worktree?.state).toBe('ready')
    expect(sessions.summary('parent').worktree?.state).toBe('ready')
  })

  it('rejects prepare cleanly without falling back to the project folder when the parent branch is gone', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-gone')
    await mkdir(repo, { recursive: true })
    const worktree = { path: wtPath, branch: 'sarto/wt-gone', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const recreate = vi.fn(async () => {
      throw new HostError('not_found', 'Branch not found')
    })
    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents, worktrees: { recreate } })
    await sessions.load()

    await expect(
      sessions.prepare({ agentId: 'claude-code', projectPath: repo, parentId: 'parent' }, 'win-1'),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(agent.newSession).not.toHaveBeenCalled()
    expect(sessions.summary('parent').worktree?.state).toBe('gone')
  })

  it('hides prepared sub-sessions from inspectWorktree and drops them on removeWorktree', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-shared')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'sarto/wt-shared', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        parentRecord('parent', repo, { ...worktree }),
        parentRecord('other', repo, { ...worktree }),
      ],
    })
    await store.flush()

    const inspection: WorktreeInspection = {
      exists: true,
      branchExists: true,
      head: BASE_OID,
      uncommitted: 0,
      unpushed: 0,
      merged: false,
    }
    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const agent = fakeAgent()
    const remove = vi.fn(async () => {
      await rm(wtPath, { recursive: true, force: true })
      return { branchDeleted: false }
    })
    const recreate = vi.fn(async (_project: string, record: { path: string }) => {
      await mkdir(record.path, { recursive: true })
    })
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        prepared,
        worktrees: {
          inspect: async () => inspection,
          stop: () => {},
          remove,
          recreate,
        },
      },
    )
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    const inspected = await sessions.inspectWorktree('other')
    expect(inspected.others).toEqual(['parent'])

    await sessions.removeWorktree('parent', 'keep', inspection)
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([])

    // Creating with the dropped preparedId falls back to a fresh session and recreates the worktree.
    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: prep.id,
    })
    expect(child.id).not.toBe(prep.id)
    expect(recreate).toHaveBeenCalledTimes(1)
    expect(child.worktree?.state).toBe('ready')
    expect(agent.newSession.mock.calls.at(-1)?.[0]).toBe(wtPath)
    await sessions.flush()
  })
})

describe('preserving prepared session options when creating a worktree session', () => {
  const BASE_OID = 'b'.repeat(40)

  const makeConfig = (mode = 'default', custom = 'off') => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      value: mode,
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'sandbox_net',
      name: 'Network',
      category: 'other' as const,
      type: 'select' as const,
      value: custom,
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    },
  ]

  function configurableAgent() {
    let seq = 0
    const configs = new Map<string, ReturnType<typeof makeConfig>>()
    const newSession = vi.fn<
      (
        cwd: string,
        options?: { fullAccess?: boolean },
      ) => Promise<{ sessionId: string; config: ReturnType<typeof makeConfig> }>
    >(async () => {
      const sessionId = `acp-${++seq}`
      const config = makeConfig('default', 'off')
      configs.set(sessionId, config)
      return { sessionId, config }
    })
    const setConfigOption = vi.fn(async (sessionId: string, optionId: string, value: string) => {
      const next = (configs.get(sessionId) ?? makeConfig()).map((option) =>
        option.id === optionId ? { ...option, value } : option,
      )
      configs.set(sessionId, next)
      return next
    })
    const deleteSession = vi.fn(async () => {})
    const connection = {
      newSession,
      setConfigOption,
      prompt: vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null })),
      cancel: async () => {},
      deleteSession,
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = (agentId: 'claude-code' | 'codex') => ({
      agentId,
      init: { capabilities: { deleteSession: true } },
      connection,
    })
    return {
      newSession,
      setConfigOption,
      configs,
      agents: {
        name: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        signedIn: () => {},
        authRequired: () => {},
        status: () => ({
          capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
          limits: [],
        }),
        runtime: (id: 'claude-code' | 'codex') => runtime(id),
        ensureReady: async (id: 'claude-code' | 'codex') => runtime(id),
      },
    }
  }

  it('carries prepared mode and non-remembered options into a new worktree without remembering mode', async () => {
    const repo = path.join(dir, 'repo')
    const wt1 = path.join(dir, 'wt-1')
    const wt2 = path.join(dir, 'wt-2')
    await mkdir(repo, { recursive: true })
    await mkdir(wt1, { recursive: true })
    await mkdir(wt2, { recursive: true })

    let wtCount = 0
    const worktrees: Partial<WorktreeManager> = {
      create: async () => {
        const wtPath = ++wtCount === 1 ? wt1 : wt2
        return {
          path: wtPath,
          branch: `sarto/wt-${wtCount}`,
          base: 'main',
          baseOid: BASE_OID,
        }
      },
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async () => ({ state: 'ready' }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const agent = configurableAgent()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        options: optionsStore,
        settings: { startModes: { 'claude-code': 'acceptEdits' } },
        worktrees,
      },
    )
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    await sessions.setConfigOption(prep.id, 'mode', 'bypassPermissions')
    await sessions.setConfigOption(prep.id, 'sandbox_net', 'on')

    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        preparedId: prep.id,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(created.id).not.toBe(prep.id)
    expect(agent.newSession.mock.calls[1]?.[0]).toBe(wt1)
    expect(agent.newSession.mock.calls[1]?.[1]?.fullAccess).toBe(true)
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'mode')?.value).toBe(
      'bypassPermissions',
    )
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'sandbox_net')?.value).toBe('on')

    // One-off mode and non-remembered options must not be remembered for subsequent sessions.
    expect(optionsStore.rememberedOf('claude-code')).toEqual({})
    await sessions.discard(prep.id)

    const next = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(next.id).not.toBe(created.id)
    expect(agent.newSession.mock.calls[2]?.[1]?.fullAccess).toBeUndefined()
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'mode')?.value).toBe('acceptEdits')
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'sandbox_net')?.value).toBe('off')
    await sessions.flush()
    await optionsStore.flush()
  })

  it('gives explicit create options priority over prepared config and ignores mismatched agents', async () => {
    const repo = path.join(dir, 'repo')
    const wt1 = path.join(dir, 'wt-1')
    const wt2 = path.join(dir, 'wt-2')
    await mkdir(repo, { recursive: true })
    await mkdir(wt1, { recursive: true })
    await mkdir(wt2, { recursive: true })

    let wtCount = 0
    const worktrees: Partial<WorktreeManager> = {
      create: async () => ({
        path: ++wtCount === 1 ? wt1 : wt2,
        branch: `sarto/wt-${wtCount}`,
        base: 'main',
        baseOid: BASE_OID,
      }),
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async () => ({ state: 'ready' }),
    }
    const agent = configurableAgent()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        settings: { startModes: { 'claude-code': 'acceptEdits' } },
        worktrees,
      },
    )
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    await sessions.setConfigOption(prep.id, 'mode', 'bypassPermissions')

    // Explicit options override the prepared session's mode.
    await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        preparedId: prep.id,
        options: { mode: 'plan' },
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'mode')?.value).toBe('plan')

    // Passing a Claude preparedId when creating a Codex session must not leak Claude's options.
    await sessions.create(
      {
        agentId: 'codex',
        projectPath: repo,
        preparedId: prep.id,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'mode')?.value).toBe('default')
    await sessions.flush()
  })
})

describe('session manager shutdown and flush cleanup', () => {
  it('cancels pending listed-title retries and prepared settings watchers on shutdown', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    let seq = 0
    let firstListed!: () => void
    const listedOnce = new Promise<void>((resolve) => (firstListed = resolve))
    const newSession = vi.fn(async () => ({ sessionId: `acp-${++seq}`, config: [] }))
    const listSessions = vi.fn(async () => {
      firstListed()
      return {
        sessions: [{ sessionId: 'acp-2', title: null, updatedAt: null, cwd: repo }],
        nextCursor: null,
      }
    })
    const prompt = vi.fn(async () => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }))
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      setConfigOption: async () => [],
      listSessions,
      prompt,
      cancel: async () => {},
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          listSessions: true,
          ownTitles: 'listed' as const,
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager(
      {},
      {
        agents,
        timings: { listedTitleRetryMs: 100, settingsDelayMs: 20 },
        settingsTargets: () => [{ dir: repo, names: ['settings.json'] }],
      },
    )
    await sessions.load()

    await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    expect(newSession).toHaveBeenCalledTimes(2)

    await sessions.prompt(created.id, [{ type: 'text', text: 'First turn' }])
    await listedOnce
    // Let readListedTitle resume from await listSessions and arm live.listedTitleTimer.
    await new Promise((resolve) => setImmediate(resolve))

    sessions.shutdown()
    await writeFile(path.join(repo, 'settings.json'), '{"changed":true}')
    await new Promise((resolve) => setTimeout(resolve, 140))

    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(newSession).toHaveBeenCalledTimes(2)
  })

  it('flushes session index, prepared records, and agent options together', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const options = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await options.load()

    const config = [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-prep', config }),
      setConfigOption: async () => config,
      listSessions: async () => ({
        sessions: [{ sessionId: 'acp-imported', title: 'Imported', updatedAt: null, cwd: repo }],
        nextCursor: null,
      }),
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          listSessions: true,
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, prepared, options })
    await sessions.load()

    await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const imported = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: repo,
      acpSessionId: 'acp-imported',
    })
    await sessions.archive(imported.id)

    sessions.shutdown()
    await sessions.flush()

    const savedSessions = await index()
    expect(savedSessions?.sessions).toMatchObject([
      { id: imported.id, archivedAt: expect.any(Number) },
    ])
    const savedPrepared = JSON.parse(
      await readFile(path.join(dir, 'state', 'prepared-sessions.json'), 'utf8'),
    ) as PreparedFile
    expect(savedPrepared.sessions).toEqual([
      { agentId: 'claude-code', acpSessionId: 'acp-prep', cwd: repo },
    ])
    const savedOptions = JSON.parse(
      await readFile(path.join(dir, 'state', 'agent-options.json'), 'utf8'),
    ) as { agents: Record<string, unknown> }
    expect(savedOptions.agents['claude-code']).toBeDefined()
  })
})

describe('agent-given session titles', () => {
  function titleAgent(opts: {
    ownTitles: OwnTitles | null
    hiddenSessions?: boolean
    listedTitle?: string | null
    writtenTitle?: string
    onPrompt?: (acpId: string, target: SessionTarget) => void | Promise<void>
    onLoad?: (acpId: string, target: SessionTarget) => void | Promise<void>
    holdWrite?: () => Promise<string>
  }) {
    let seq = 0
    const targets = new Map<string, SessionTarget>()
    const defaultConfig = () => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'magpie/GPT-6-Luna',
        choices: [{ value: 'magpie/GPT-6-Luna', name: 'GPT-6-Luna' }],
      },
    ]
    const newSession = vi.fn(async (_cwd: string, options?: SessionOptions) => ({
      sessionId: `${options?.hidden ? 'hidden' : 'acp'}-${++seq}`,
      config: defaultConfig(),
    }))
    const collect = vi.fn<(sessionId: string, prompt: string) => Promise<string[]>>(async () => {
      const title = opts.holdWrite ? await opts.holdWrite() : (opts.writtenTitle ?? 'Written title')
      return [JSON.stringify({ '0': title })]
    })
    const listSessions = vi.fn(async () => ({
      sessions: [...targets.keys()].map((sessionId) => ({
        sessionId,
        title: opts.listedTitle ?? 'Listed title',
        updatedAt: null,
        cwd: '/repo',
      })),
      nextCursor: null,
    }))
    const prompt = vi.fn(async (id: string) => {
      const target = targets.get(id)
      if (target && opts.onPrompt) await opts.onPrompt(id, target)
      return { stopReason: 'end_turn' as const, tokens: null, models: [] }
    })
    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      hiddenSessions: opts.hiddenSessions ?? true,
      close: () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      newSession,
      setConfigOption: async () => defaultConfig(),
      loadSession: async (id: string) => {
        const target = targets.get(id)
        if (target && opts.onLoad) await opts.onLoad(id, target)
        return { config: defaultConfig() }
      },
      resumeSession: async () => ({ config: defaultConfig() }),
      listSessions,
      collect,
      removeHidden: async () => {},
      cancel: async () => {},
      prompt,
    }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: {
        name: 'Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: opts.ownTitles,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      signedIn: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, targets, newSession, collect, listSessions, prompt }
  }

  const titleSettings = { sessionTitles: true, lightModel: { mode: 'small' as const } }

  it('keeps an explicit start_session title against agent title updates and allows user rename', async () => {
    const agent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        // Agent emits a model-written title update and then a null title clear during the turn.
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: { title: 'SARTO_USER_DATA and debug port isolation', updatedAt: 999_999 },
            },
          ],
          effects: [{ kind: 'title', title: 'SARTO_USER_DATA and debug port isolation' }],
        })
        target.apply({
          patches: [{ op: 'session.update', changes: { title: null } }],
          effects: [{ kind: 'title', title: null }],
        })
      },
    })
    const { sessions } = manager({}, { agents: agent.agents, settings: titleSettings })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await sessions.startFromTool(caller.id, {
      prompt: 'Check SARTO_USER_DATA and debug port isolation across windows',
      title: 'Keep this title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(sessions.summary(startedId).status).toBe('ready'))

    expect(agent.newSession.mock.calls[1]?.[1]?.titled).toBe(true)
    expect(sessions.title(startedId)).toBe('Keep this title')
    expect(sessions.summary(startedId).title).toBe('Keep this title')
    expect(sessions.sessionInfo(startedId)?.title).toBe('Keep this title')

    // Post-turn updates keep non-title fields (like updatedAt) while stripping generated titles.
    const target = agent.targets.get('acp-2')!
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { title: 'Late generated title', updatedAt: 999_999 },
        },
      ],
      effects: [{ kind: 'title', title: 'Late generated title' }],
    })
    expect(sessions.summary(startedId).title).toBe('Keep this title')
    expect(sessions.summary(startedId).updatedAt).toBe(999_999)

    await sessions.flush()
    const saved = (await index())?.sessions.find((record) => record.id === startedId)
    expect(saved?.title).toBe('Keep this title')
    expect(saved?.titleSource).toBe('given')

    // An explicit agent rename updates the given title and stays protected from generated updates.
    sessions.renameByAgent(startedId, 'Agent renamed')
    expect(sessions.summary(startedId).title).toBe('Agent renamed')
    target.apply({
      patches: [{ op: 'session.update', changes: { title: 'Another generated title' } }],
      effects: [{ kind: 'title', title: 'Another generated title' }],
    })
    expect(sessions.summary(startedId).title).toBe('Agent renamed')

    // Explicit user rename overrides the given title and stays over subsequent agent renames.
    sessions.rename(startedId, 'User title')
    expect(sessions.title(startedId)).toBe('User title')
    expect(sessions.summary(startedId).title).toBe('User title')
    sessions.renameByAgent(startedId, 'Should not override user')
    expect(sessions.summary(startedId).title).toBe('User title')

    // Clearing the user's custom title reveals the preserved given title, not a generated one.
    sessions.rename(startedId, null)
    expect(sessions.summary(startedId).title).toBe('Agent renamed')
    await sessions.flush()
  })

  it('skips Sarto auto-titling and listed-title reads when start_session gives a title', async () => {
    const written = titleAgent({ ownTitles: null, writtenTitle: 'Auto written title' })
    const { sessions: s1 } = manager({}, { agents: written.agents, settings: titleSettings })
    await s1.load()
    const caller1 = await s1.create({ agentId: 'claude-code', projectPath: '/repo' })
    const started1 = await s1.startFromTool(caller1.id, {
      prompt: 'Investigate startup timing across multiple host windows',
      title: 'Startup timing',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(written.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(s1.summary(started1).status).toBe('ready'))
    expect(written.collect).not.toHaveBeenCalled()
    expect(s1.summary(started1).title).toBe('Startup timing')
    await s1.flush()

    const listed = titleAgent({ ownTitles: 'listed', listedTitle: 'Listed replacement' })
    const { sessions: s2 } = manager({}, { agents: listed.agents, settings: titleSettings })
    await s2.load()
    const caller2 = await s2.create({ agentId: 'claude-code', projectPath: '/repo' })
    const started2 = await s2.startFromTool(caller2.id, {
      prompt: 'Check listed titles on OpenCode sessions',
      title: 'Explicit listed title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(listed.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(s2.summary(started2).status).toBe('ready'))
    expect(listed.listSessions).not.toHaveBeenCalled()
    expect(s2.summary(started2).title).toBe('Explicit listed title')
    await s2.flush()
  })

  it('still auto-titles start_session without a title, unless renamed by the agent first', async () => {
    const sent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Agent generated title' } }],
          effects: [{ kind: 'title', title: 'Agent generated title' }],
        })
      },
    })
    const { sessions: s1 } = manager({}, { agents: sent.agents, settings: titleSettings })
    await s1.load()
    const caller1 = await s1.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled1 = await s1.startFromTool(caller1.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(s1.summary(untitled1).title).toBe('Agent generated title'))
    expect(sent.newSession.mock.calls[1]?.[1]?.titled).toBeUndefined()
    await s1.flush()

    const written = titleAgent({ ownTitles: null, writtenTitle: 'Login retry audit' })
    const { sessions: s2 } = manager({}, { agents: written.agents, settings: titleSettings })
    await s2.load()
    const caller2 = await s2.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled2 = await s2.startFromTool(caller2.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(s2.summary(untitled2).title).toBe('Login retry audit'))
    expect(written.collect).toHaveBeenCalledTimes(1)
    await s2.flush()

    // An explicit rename_session while auto-titling is in flight blocks the late written title.
    let releaseTitle!: (title: string) => void
    const delayed = titleAgent({
      ownTitles: null,
      holdWrite: () => new Promise<string>((resolve) => (releaseTitle = resolve)),
    })
    const { sessions: s3 } = manager({}, { agents: delayed.agents, settings: titleSettings })
    await s3.load()
    const caller3 = await s3.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled3 = await s3.startFromTool(caller3.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(delayed.collect).toHaveBeenCalledTimes(1))
    s3.renameByAgent(untitled3, 'Chosen mid-flight')
    releaseTitle('Late generated title')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(s3.summary(untitled3).title).toBe('Chosen mid-flight')
    await s3.flush()
  })

  it('preserves a given title across reload when replay emits a generated title', async () => {
    const firstAgent = titleAgent({ ownTitles: 'sent' })
    const first = manager({}, { agents: firstAgent.agents })
    await first.sessions.load()
    const caller = await first.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await first.sessions.startFromTool(caller.id, {
      prompt: 'Check persistence across restarts',
      title: 'Persisted title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(first.sessions.summary(startedId).status).toBe('ready'))
    await first.sessions.flush()

    const replayAgent = titleAgent({
      ownTitles: 'sent',
      onLoad: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Replayed generated title' } }],
          effects: [{ kind: 'title', title: 'Replayed generated title' }],
        })
      },
    })
    const reloaded = manager({}, { agents: replayAgent.agents })
    await reloaded.sessions.load()
    await reloaded.sessions.open(startedId)
    expect(reloaded.sessions.summary(startedId).title).toBe('Persisted title')
    await reloaded.sessions.flush()
  })

  it('allows explicit live /name and /rename title updates to replace written or given titles, but not during replay, and localizes upstream titles on modelHost sessions', async () => {
    // 1. Live explicit title replaces Sarto's written title and updates a given title, while replay does not.
    const written = titleAgent({ ownTitles: null, writtenTitle: 'Auto written title' })
    const { sessions: s1 } = manager({}, { agents: written.agents, settings: titleSettings })
    await s1.load()
    const created = await s1.create({ agentId: 'claude-code', projectPath: '/repo' })
    await s1.queue(created.id, [{ type: 'text', text: 'First prompt for auto-title' }])
    await vi.waitFor(() => expect(s1.summary(created.id).title).toBe('Auto written title'))

    const target1 = written.targets.get('acp-1')!
    // Non-explicit agent title is still ignored over 'written'.
    target1.apply({
      patches: [{ op: 'session.update', changes: { title: 'Ignored background title' } }],
      effects: [{ kind: 'title', title: 'Ignored background title' }],
    })
    expect(s1.summary(created.id).title).toBe('Auto written title')

    // Explicit live command (/name or /rename) updates both session title and persisted titleSource = 'given'.
    target1.apply({
      patches: [{ op: 'session.update', changes: { title: 'User /name title' } }],
      effects: [{ kind: 'title', title: 'User /name title', explicit: true }],
    })
    expect(s1.summary(created.id).title).toBe('User /name title')

    // Subsequent explicit live /rename updates the 'given' title again.
    target1.apply({
      patches: [{ op: 'session.update', changes: { title: 'Second /rename title' } }],
      effects: [{ kind: 'title', title: 'Second /rename title', explicit: true }],
    })
    expect(s1.summary(created.id).title).toBe('Second /rename title')
    await s1.flush()
    const savedRecord = (await index())?.sessions.find((r) => r.id === created.id)
    expect(savedRecord).toMatchObject({ title: 'Second /rename title', titleSource: 'given' })

    // Replaying on reload must NOT overwrite the persisted 'given' title even if an effect sets explicit: true.
    const replayExplicit = titleAgent({
      ownTitles: null,
      onLoad: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Stale replayed name' } }],
          effects: [{ kind: 'title', title: 'Stale replayed name', explicit: true }],
        })
      },
    })
    const sReload = manager({}, { agents: replayExplicit.agents, settings: titleSettings })
    await sReload.sessions.load()
    await sReload.sessions.open(created.id)
    expect(sReload.sessions.summary(created.id).title).toBe('Second /rename title')
    await sReload.sessions.flush()

    // 2. Remote `modelHost` session localizes an upstream English title even when local `agents.runtime()` is null.
    const remoteAgent = titleAgent({
      ownTitles: 'sent',
      writtenTitle: '修复登录重试逻辑',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Fix login retry logic' } }],
          effects: [{ kind: 'title', title: 'Fix login retry logic' }],
        })
      },
    })
    const localOfflineAgents = {
      ...remoteAgent.agents,
      has: () => true,
      isDisabled: () => false,
      runtime: () => null,
    }
    const remoteRuntime = await remoteAgent.agents.ensureReady()
    const remoteClaude = {
      hostName: () => 'Mac Studio',
      ensureReady: vi.fn(async () => remoteRuntime),
    }
    const { sessions: sRemote } = manager(
      {},
      {
        agents: localOfflineAgents as never,
        remoteClaude: remoteClaude as never,
        settings: {
          ...titleSettings,
          locale: 'zh-CN',
          localizeUpstreamTitles: true,
        },
      },
    )
    await sRemote.load()
    const hosted = await sRemote.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      modelHostId: '0123456789abcdef0123456789abcdef',
    })
    await sRemote.queue(hosted.id, [{ type: 'text', text: '请检查登录重试逻辑' }])
    await vi.waitFor(() => expect(sRemote.summary(hosted.id).title).toBe('修复登录重试逻辑'))
    expect(remoteClaude.ensureReady).toHaveBeenCalled()
    await sRemote.flush()
  })

  it('manually regenerates session title from evolved multi-turn context, respects constraints & UI language, and protects against upstream overwrites', async () => {
    const constraint = '始终简体中文，12 字以内'
    let turn = 0
    const antigravity = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onPrompt: (_id, target) => {
        turn++
        if (turn === 1) {
          target.apply({
            patches: [
              { op: 'session.update', changes: { title: 'Casual Hello' } },
              {
                op: 'entry.add',
                entry: {
                  id: 'a-1',
                  kind: 'agent',
                  at: 10,
                  markdown: 'Hi! How can I help today?',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [{ kind: 'title', title: 'Casual Hello' }],
          })
        } else {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  id: 'a-2',
                  kind: 'agent',
                  at: 20,
                  markdown: 'Fixed the SQLite WAL checkpoint contention in the worker.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
      },
    })
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '修复 SQLite WAL 锁竞争',
    })
    const agents = {
      ...antigravity.agents,
      has: (id: AgentId) => id === 'antigravity' || id === 'pi',
      isDisabled: () => false,
      name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
      runtime: (id: AgentId) => (id === 'pi' ? pi.agents.runtime() : antigravity.agents.runtime()),
      ensureReady: async (id: AgentId) =>
        id === 'pi' ? await pi.agents.ensureReady() : await antigravity.agents.ensureReady(),
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: {
          // Even when automatic title generation for new sessions is off, manual regeneration runs.
          sessionTitles: false,
          localizeUpstreamTitles: false,
          locale: 'en',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
          sessionTitleConstraints: constraint,
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Hey there' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    await sessions.prompt(created.id, [
      { type: 'text', text: 'Actually help me fix SQLite WAL checkpoint lock contention.' },
    ])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(sessions.summary(created.id).title).toBe('Casual Hello')

    const entriesBefore = (await sessions.snapshot(created.id)).entries.length
    const regenerated = await sessions.regenerateTitle(created.id, 'zh-CN')
    expect(regenerated).toEqual({ title: '修复 SQLite WAL 锁竞争' })
    expect(sessions.summary(created.id).title).toBe('修复 SQLite WAL 锁竞争')
    // Must not insert any messages into the main conversation thread.
    expect((await sessions.snapshot(created.id)).entries.length).toBe(entriesBefore)
    expect(antigravity.collect).not.toHaveBeenCalled()
    expect(pi.collect).toHaveBeenCalledTimes(1)

    const lightPrompt = pi.collect.mock.calls[0]![1] as string
    expect(lightPrompt).toContain('SQLite WAL checkpoint lock contention')
    expect(lightPrompt).toContain('Fixed the SQLite WAL checkpoint contention')
    expect(lightPrompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(lightPrompt).toContain(JSON.stringify(constraint))

    // Subsequent upstream title update must not overwrite the regenerated title.
    antigravity.targets.get('acp-1')!.apply({
      patches: [{ op: 'session.update', changes: { title: 'Late Upstream English Title' } }],
      effects: [{ kind: 'title', title: 'Late Upstream English Title' }],
    })
    expect(sessions.summary(created.id).title).toBe('修复 SQLite WAL 锁竞争')

    await sessions.flush()
    const saved = (await index())?.sessions.find((record) => record.id === created.id)
    expect(saved?.title).toBe('修复 SQLite WAL 锁竞争')
    expect(saved?.titleSource).toBe('written')
    expect(saved?.customTitle).toBeUndefined()

    // Works on closed/unloaded sessions too (without opening the main agent) and persists.
    const reloadedPi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: 'Fix SQLite WAL contention',
    })
    const reloaded = manager(
      {},
      {
        agents: {
          ...antigravity.agents,
          has: (id: AgentId) => id === 'antigravity' || id === 'pi',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
          runtime: (id: AgentId) =>
            id === 'pi' ? reloadedPi.agents.runtime() : antigravity.agents.runtime(),
          ensureReady: async (id: AgentId) =>
            id === 'pi'
              ? await reloadedPi.agents.ensureReady()
              : await antigravity.agents.ensureReady(),
        },
        settings: {
          sessionTitles: false,
          locale: 'en',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await reloaded.sessions.load()
    const closedResult = await reloaded.sessions.regenerateTitle(created.id, 'en')
    expect(closedResult).toEqual({ title: 'Fix SQLite WAL contention' })
    expect(reloaded.sessions.summary(created.id).title).toBe('Fix SQLite WAL contention')
    expect(reloadedPi.collect).toHaveBeenCalledTimes(1)
    await reloaded.sessions.flush()
    const resaved = (await index())?.sessions.find((record) => record.id === created.id)
    expect(resaved?.title).toBe('Fix SQLite WAL contention')
    expect(resaved?.titleSource).toBe('written')
  })

  it('enforces customTitle vs AI regeneration priority and guards concurrent manual renames', async () => {
    let releaseRegen!: (title: string) => void
    let callCount = 0
    const writer = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      holdWrite: () => {
        callCount++
        if (callCount === 1) return Promise.resolve('AI 首次重命名')
        return new Promise<string>((resolve) => {
          releaseRegen = resolve
        })
      },
    })
    const { sessions } = manager(
      {},
      {
        agents: writer.agents,
        settings: {
          ...titleSettings,
          sessionTitles: false,
          locale: 'zh-CN',
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Refactor payment retry backoff policy' }],
    })
    // User sets a manual customTitle first.
    sessions.rename(created.id, '旧手动标题')
    expect(sessions.summary(created.id).title).toBe('旧手动标题')

    // Explicit AI regeneration clears the earlier customTitle and takes precedence.
    const first = await sessions.regenerateTitle(created.id, 'zh-CN')
    expect(first).toEqual({ title: 'AI 首次重命名' })
    expect(sessions.summary(created.id).title).toBe('AI 首次重命名')

    // A later manual rename overrides the AI title; clearing customTitle restores the AI title.
    sessions.rename(created.id, '新的手动标题')
    expect(sessions.summary(created.id).title).toBe('新的手动标题')
    sessions.rename(created.id, null)
    expect(sessions.summary(created.id).title).toBe('AI 首次重命名')

    // A concurrent manual rename while regeneration is in flight must not be overwritten.
    const inFlight = sessions.regenerateTitle(created.id, 'zh-CN')
    const duplicate = sessions.regenerateTitle(created.id, 'zh-CN')
    expect(duplicate).toBe(inFlight)
    await vi.waitFor(() => expect(writer.collect).toHaveBeenCalledTimes(2))

    sessions.rename(created.id, '飞行中手动覆盖')
    releaseRegen('过期的 AI 标题')
    const settled = await inFlight
    expect(settled).toEqual({ title: '飞行中手动覆盖' })
    expect(sessions.summary(created.id).title).toBe('飞行中手动覆盖')
    await sessions.flush()
  })

  it('preserves original title on lightweight model failures, missing models, and empty sessions, and falls back across hidden-capable agents', async () => {
    // 1. Pinned lightweight model unavailable -> clear error and original title kept.
    const unavailable = titleAgent({ ownTitles: null, hiddenSessions: true })
    const { sessions: noAgentSessions } = manager(
      {},
      {
        agents: {
          ...unavailable.agents,
          has: (id: AgentId) => id === 'codex',
          isDisabled: (id: AgentId) => id === 'pi',
        },
        settings: {
          ...titleSettings,
          sessionTitles: false,
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await noAgentSessions.load()
    const s1 = await noAgentSessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Keep original title on missing light model' }],
    })
    noAgentSessions.rename(s1.id, '保留原标题')
    await expect(noAgentSessions.regenerateTitle(s1.id, 'zh-CN')).rejects.toThrow(
      /No agent is available to generate a session title/,
    )
    expect(noAgentSessions.summary(s1.id).title).toBe('保留原标题')
    await noAgentSessions.flush()

    // 2. Lightweight model runtime failure -> keeps original title and surfaces error.
    const failing = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      holdWrite: () => Promise.reject(new Error('model timed out')),
    })
    const { sessions: failSessions } = manager(
      {},
      {
        agents: failing.agents,
        settings: { ...titleSettings, sessionTitles: false },
      },
    )
    await failSessions.load()
    const s2 = await failSessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Keep original title on timeout' }],
    })
    await expect(failSessions.regenerateTitle(s2.id, 'en')).rejects.toThrow(/model timed out/)
    expect(failSessions.summary(s2.id).title).toBe('Keep original title on timeout')
    await failSessions.flush()

    // 3. Empty session with no messages or existing title -> clear conflict error.
    const emptyAgent = titleAgent({ ownTitles: null, hiddenSessions: true })
    const { sessions: emptySessions } = manager(
      {},
      {
        agents: emptyAgent.agents,
        settings: { ...titleSettings, sessionTitles: false },
      },
    )
    await emptySessions.load()
    const s3 = await emptySessions.create({
      agentId: 'codex',
      projectPath: '/repo',
    })
    await expect(emptySessions.regenerateTitle(s3.id, 'en')).rejects.toThrow(
      /no conversation content to title/,
    )
    expect(emptyAgent.collect).not.toHaveBeenCalled()
    await emptySessions.flush()

    // 4. Non-pinned fallback: Antigravity (no hiddenSessions) falls back to available Pi light agent.
    const antigravity = titleAgent({ ownTitles: 'sent', hiddenSessions: false })
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '回退轻量模型生成标题',
    })
    const fallbackAgents = {
      ...antigravity.agents,
      ids: () => ['antigravity', 'pi'] as AgentId[],
      has: (id: AgentId) => id === 'antigravity' || id === 'pi',
      isDisabled: () => false,
      name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
      status: (id: AgentId) => ({
        id,
        name: id === 'pi' ? 'Pi' : 'Antigravity',
        registered: true,
        uninstalled: false,
        hidden: false,
        state: 'ready' as const,
        limits: [],
      }),
      runtime: (id: AgentId) => (id === 'pi' ? pi.agents.runtime() : antigravity.agents.runtime()),
      ensureReady: async (id: AgentId) =>
        id === 'pi' ? await pi.agents.ensureReady() : await antigravity.agents.ensureReady(),
    }
    const { sessions: fallbackSessions } = manager(
      {},
      {
        agents: fallbackAgents,
        settings: {
          ...titleSettings,
          sessionTitles: false,
          lightModel: { mode: 'small' },
        },
      },
    )
    await fallbackSessions.load()
    const s4 = await fallbackSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Optimize image decoding pipeline' }],
    })
    await vi.waitFor(() => expect(fallbackSessions.summary(s4.id).status).toBe('ready'))
    const res = await fallbackSessions.regenerateTitle(s4.id, 'zh-CN')
    expect(res).toEqual({ title: '回退轻量模型生成标题' })
    expect(fallbackSessions.summary(s4.id).title).toBe('回退轻量模型生成标题')
    expect(pi.collect).toHaveBeenCalledTimes(1)
    expect(antigravity.collect).not.toHaveBeenCalled()
    await fallbackSessions.flush()
  })

  it('keeps an explicit start_session title on a real Claude Code connection', async () => {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    sdk.generatedTitle = 'Debug port isolation'
    sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const connection = claudeSdkDriver(async () => sdk).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, sarto: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, settings: titleSettings })
    await sessions.load()

    try {
      const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      const titledId = await sessions.startFromTool(caller.id, {
        prompt: 'Check SARTO_USER_DATA and debug port isolation',
        title: 'Given Claude title',
        options: {},
        report: false,
      })
      await vi.waitFor(() => expect(sdk.last.inputs).toHaveLength(1))
      await vi.waitFor(() => expect(sessions.summary(titledId).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sessions.summary(titledId).title).toBe('Given Claude title')
      const titledQuery = sdk.last
      expect(titledQuery.calls.some((call) => call.method === 'generateSessionTitle')).toBe(false)
      expect(titledQuery.calls.some((call) => call.method === 'renameSession')).toBe(false)

      const untitledId = await sessions.startFromTool(caller.id, {
        prompt: 'Check SARTO_USER_DATA and debug port isolation',
        options: {},
        report: false,
      })
      await vi.waitFor(() =>
        expect(sessions.summary(untitledId).title).toBe('Debug port isolation'),
      )
      expect(sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(true)

      sessions.rename(titledId, 'Renamed by user')
      expect(sessions.summary(titledId).title).toBe('Renamed by user')
      await sessions.flush()
    } finally {
      connection.close()
    }
  })
})
describe('agent-started turns and empty turn_end deduplication', () => {
  async function claudeSetup() {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-turn-end-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    const connection = claudeSdkDriver(async () => sdk).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, sarto: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents })
    await sessions.load()
    return { sdk, connection, sessions }
  }

  function fakeAgentHarness() {
    const targets = new Map<string, SessionTarget>()
    let nextId = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-${++nextId}`, config: [] }),
      setConfigOption: async () => [],
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: {
        name: 'Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, targets }
  }

  it('omits turn_end for empty background Claude Code agentTurns while settling state, draining queue, and reporting real turns', async () => {
    const { sdk, connection, sessions } = await claudeSetup()
    const taskId = 'bg-subagent-1'
    const system = (sessionId: string, fields: Record<string, unknown>): SdkMessage =>
      ({ type: 'system', session_id: sessionId, ...fields }) as SdkMessage
    const assistant = (sessionId: string, id: string, text: string): SdkMessage =>
      ({
        type: 'assistant',
        uuid: `uuid-${id}`,
        parent_tool_use_id: null,
        session_id: sessionId,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      }) as SdkMessage
    const result = (sessionId: string): SdkMessage =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {},
        session_id: sessionId,
      }) as SdkMessage
    const taskNotificationUser = (sessionId: string): SdkMessage =>
      ({
        type: 'user',
        message: { role: 'user', content: '<task-notification>waiting</task-notification>' },
        parent_tool_use_id: null,
        origin: { kind: 'task-notification' },
        isReplay: true,
        session_id: sessionId,
      }) as SdkMessage

    let promptCount = 0
    sdk.script = (q) => {
      promptCount++
      if (promptCount === 1) {
        q.running()
        q.emit(
          system(q.sessionId, { subtype: 'init' }),
          system(q.sessionId, {
            subtype: 'task_started',
            task_id: taskId,
            tool_use_id: 'toolu_bg',
            description: 'Inspect code',
            subagent_type: 'general-purpose',
            is_backgrounded: true,
            task_type: 'local_agent',
          }),
          assistant(q.sessionId, 'msg_1', 'Started background work.'),
          result(q.sessionId),
        )
        return
      }
      q.emit(
        system(q.sessionId, { subtype: 'init' }),
        assistant(q.sessionId, `msg_q_${promptCount}`, 'Handled queued follow-up.'),
        result(q.sessionId),
      )
    }

    try {
      const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      await sessions.prompt(created.id, [{ type: 'text', text: 'Investigate in background' }])
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

      const turnEnds = async () =>
        (await sessions.open(created.id)).entries.filter((entry) => entry.kind === 'turn_end')

      expect(await turnEnds()).toHaveLength(1)
      expect(sessions.summary(created.id).stillRunning).toEqual({
        commands: 0,
        subagents: 1,
        reportsBack: true,
      })

      // Two empty background <task-notification> agentTurns settle cleanly with no stacked turn_end.
      const query = sdk.last
      for (let i = 0; i < 2; i++) {
        query.emit(
          system(query.sessionId, { subtype: 'init' }),
          taskNotificationUser(query.sessionId),
        )
        await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
        query.emit(result(query.sessionId))
        await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      }

      expect(await turnEnds()).toHaveLength(1)
      expect(sessions.summary(created.id).stillRunning).toEqual({
        commands: 0,
        subagents: 1,
        reportsBack: true,
      })

      // A user prompt queued during an empty agentTurn drains once the empty turn finishes.
      query.emit(
        system(query.sessionId, { subtype: 'init' }),
        taskNotificationUser(query.sessionId),
      )
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
      await sessions.queue(created.id, [{ type: 'text', text: 'Queued question' }])
      query.emit(result(query.sessionId))
      await vi.waitFor(() => expect(promptCount).toBe(2))
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      expect(await turnEnds()).toHaveLength(2)

      // When the background subagent finishes and Claude Code reports back with text, turn_end is written.
      query.emit(
        system(query.sessionId, {
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
        }),
        system(query.sessionId, { subtype: 'init' }),
        assistant(query.sessionId, 'msg_done', 'Background work finished.'),
      )
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
      query.finish()
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

      expect(await turnEnds()).toHaveLength(3)
      expect(sessions.summary(created.id).stillRunning).toBeNull()
      await sessions.flush()
    } finally {
      connection.close()
    }
  })

  it('writes turn_end for agentTurns with thought/tool output, non-end_turn stop reasons, and user-initiated empty turns', async () => {
    const harness = fakeAgentHarness()
    const { sessions } = manager({}, { agents: harness.agents })
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const turnEnds = async () =>
      (await sessions.open(created.id)).entries.filter((entry) => entry.kind === 'turn_end')

    // 1. User-initiated turn with zero agent output still records turn_end.
    await sessions.prompt(created.id, [{ type: 'text', text: 'Ping' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(await turnEnds()).toHaveLength(1)

    const target = harness.targets.get('acp-1')!

    // 2. Empty agentTurn ending normally produces no turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    expect(sessions.summary(created.id).status).toBe('running')
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(await turnEnds()).toHaveLength(1)

    // 3. agentTurn with a thought still records turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'thought', id: 'th-1', markdown: 'Checking status', streaming: false },
        },
      ],
      effects: [],
    })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(await turnEnds()).toHaveLength(2)

    // 4. agentTurn with a tool call still records turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'tool',
            id: 'tool-1',
            title: 'Read file',
            toolKind: 'read',
            status: 'completed',
            content: [],
            locations: [],
            permission: null,
            permissionResult: null,
          },
        },
      ],
      effects: [],
    })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(await turnEnds()).toHaveLength(3)

    // 5. Empty agentTurn with non-end_turn stop reasons still records turn_end.
    for (const reason of ['cancelled', 'max_tokens', 'refusal'] as const) {
      target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
      target.apply({
        patches: [],
        effects: [
          {
            kind: 'agentTurn',
            phase: 'ended',
            result: { stopReason: reason, tokens: null, models: [] },
          },
        ],
      })
    }
    const ends = await turnEnds()
    expect(ends).toHaveLength(6)
    expect(ends.slice(3).map((entry) => entry.stopReason)).toEqual([
      'cancelled',
      'max_tokens',
      'refusal',
    ])

    // 6. Empty agentTurn that fails still records an error notice and settles cleanly.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [{ kind: 'agentTurn', phase: 'failed', error: new Error('boom') }],
    })
    expect(sessions.summary(created.id).status).toBe('ready')
    const notices = (await sessions.open(created.id)).entries.filter(
      (entry) => entry.kind === 'notice' && entry.severity === 'error',
    )
    expect(notices).toHaveLength(1)
    await sessions.flush()
  })
})
describe('next-message suggestion clearing on send', () => {
  it('emits suggestion: null on turn start even after revive and emits fresh suggestions on turn end', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    const stored = new Map<string, StoredThread>()
    const batches: {
      sessionId: string
      patches: readonly { op: string; changes?: Record<string, unknown> }[]
    }[] = []
    let target: SessionTarget | null = null
    let promptCalls = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {
        target = null
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: async () => {
        promptCalls++
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const threads: Partial<ThreadStore> = {
      load: async (id) => stored.get(id) ?? null,
      write: async (id, change) => {
        const prev = stored.get(id) ?? {
          head: change.head,
          session: { ...EMPTY_SESSION },
          entries: [],
          setAside: [],
        }
        const entries = change.replace ? [] : [...prev.entries]
        for (const row of change.entries) {
          const at = entries.findIndex((item) => item.entry.id === row.entry.id)
          if (at >= 0) entries[at] = row
          else entries.push(row)
        }
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev.session,
          entries,
          setAside: change.setAside ?? prev.setAside,
        })
      },
      remove: async (ids) => {
        for (const id of ids) stored.delete(id)
      },
    }

    const { sessions } = manager(
      {},
      {
        agents,
        threads,
        settings: { promptSuggestions: true },
        timings: { flushMs: 0 },
        events: {
          patches: (batch) => {
            batches.push({
              sessionId: batch.sessionId,
              patches: batch.patches as readonly {
                op: string
                changes?: Record<string, unknown>
              }[],
            })
          },
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'First turn' }],
    })
    sessions.watch(created.id, 'win-1')
    await vi.waitFor(() => expect(promptCalls).toBe(1))
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
    )

    // Deliver a suggestion after Turn 1, then release the session to simulate idle close before revive.
    target!.apply({ patches: [], effects: [{ kind: 'suggestion', text: 'Run tests' }] })
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.suggestion).toBe('Run tests'),
    )
    // Release the live session so the next send revives from stored history without memory-only suggestion.
    await (
      sessions as unknown as {
        closeAll(records: SessionRecord[], keep: boolean): Promise<void>
        recordOf(id: string): SessionRecord
      }
    ).closeAll(
      [(sessions as unknown as { recordOf(id: string): SessionRecord }).recordOf(created.id)],
      true,
    )
    batches.length = 0

    // Sending on the revived session still explicitly emits `suggestion: null` on turn start.
    await sessions.queue(created.id, [{ type: 'text', text: 'Run tests' }])
    await vi.waitFor(() => expect(promptCalls).toBe(2))
    await vi.waitFor(() =>
      expect(
        batches.some(
          (batch) =>
            batch.sessionId === created.id &&
            batch.patches.some(
              (patch) =>
                patch.op === 'session.update' &&
                patch.changes?.status === 'running' &&
                patch.changes?.suggestion === null,
            ),
        ),
      ).toBe(true),
    )

    // After Turn 2 finishes, a new suggestion arrives and is exposed cleanly.
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
    )
    target!.apply({ patches: [], effects: [{ kind: 'suggestion', text: 'Open a pull request' }] })
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.suggestion).toBe('Open a pull request'),
    )
  })
})

describe('turnRoundOf', () => {
  const user = (
    id: string,
    extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {},
  ): Extract<ThreadEntry, { kind: 'user' }> => ({
    kind: 'user',
    id,
    content: [{ type: 'text', text: id }],
    ...extra,
  })
  const agent = (id: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown: 'ok',
    attachments: [],
    streaming: false,
  })

  it('counts only non-steered, non-approval, non-report user turn starts up to the entry', () => {
    const entries: ThreadEntry[] = [
      user('u1'),
      user('u1-steer', { steered: true }),
      agent('a1'),
      user('u-approve', { approval: true }),
      user('u-grandchild-report', {
        from: {
          sessionId: 'grandchild',
          title: 'Sub',
          ended: { agent: 'Fake Agent', stopReason: 'end_turn', round: 1 },
        },
      }),
      user('u2'),
      agent('a2'),
      user('u3'),
    ]
    const thread = {
      order: entries.map((e) => e.id),
      byId: Object.fromEntries(entries.map((e) => [e.id, e])),
    }
    expect(turnRoundOf(thread, 'u1')).toBe(1)
    expect(turnRoundOf(thread, 'u2')).toBe(2)
    expect(turnRoundOf(thread, 'u3')).toBe(3)
    expect(turnRoundOf(thread, 'missing')).toBeUndefined()
  })
})

describe('openNew start option guards', () => {
  it('holds the first prompt when a new session omits a cached model option, without blocking on dropped thought_level', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    const cachedModel = {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      value: 'custom-provider/my-model',
      choices: [
        { value: 'opencode/default', name: 'opencode/Default' },
        { value: 'custom-provider/my-model', name: 'custom-provider/My Model' },
      ],
    }
    const cachedEffort = {
      id: 'effort',
      name: 'Reasoning',
      category: 'thought_level' as const,
      type: 'select' as const,
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'default', name: 'Default' },
      ],
    }
    const modeOnly = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'build',
        choices: [{ value: 'build', name: 'Build' }],
      },
    ]

    const options = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await options.load()
    options.started('opencode', [cachedModel, cachedEffort, ...modeOnly], repo)

    let sessionConfig: ConfigOption[] = modeOnly
    const prompt = vi.fn(async () => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }))
    let seq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: `ses_${++seq}`, config: sessionConfig }),
      setConfigOption: async (_sessionId: string, optionId: string, value: string | boolean) =>
        sessionConfig.map((item) => (item.id === optionId ? { ...item, value } : item)),
      prompt,
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'opencode' as const,
      init: {
        capabilities: {
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'OpenCode',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, options })
    await sessions.load()

    // Case 1: agent omits the entire `model` option; first prompt must be held in a paused queue.
    const held = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      options: { model: 'custom-provider/my-model' },
      prompt: [{ type: 'text', text: 'Do not fall back silently' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(held.id)
      expect(snap?.session.status).toBe('ready')
      expect(snap?.session.queuePaused).toBe(true)
    })
    const heldSnap = await sessions.snapshot(held.id)
    expect(prompt).not.toHaveBeenCalled()
    expect(heldSnap?.session.queue).toHaveLength(1)
    expect(heldSnap?.entries.some((entry) => entry.kind === 'notice')).toBe(true)

    // Case 2: cached options include `thought_level`, but the chosen model has no effort variants;
    // the prompt still sends on the custom model without a false hold.
    options.started('opencode', [cachedModel, cachedEffort, ...modeOnly], repo)
    sessionConfig = [{ ...cachedModel, value: 'opencode/default' }, ...modeOnly]
    const sent = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      options: { model: 'custom-provider/my-model', effort: 'high' },
      prompt: [{ type: 'text', text: 'Run on custom model' }],
    })
    await vi.waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(1)
    })
    const sentSnap = await sessions.snapshot(sent.id)
    expect(sentSnap?.session.queuePaused).toBe(false)
    expect(sentSnap?.session.config.find((item) => item.id === 'model')?.value).toBe(
      'custom-provider/my-model',
    )

    // Case 3: cached options include a `model_config` option (e.g. speed tier) not offered by the
    // chosen model; the prompt must still send without falsely pausing the queue.
    const cachedSpeedTier: ConfigOption = {
      id: 'service_tier',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      value: 'fast',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'fast', name: 'Fast' },
      ],
    }
    options.started('opencode', [cachedModel, cachedSpeedTier, ...modeOnly], repo)
    sessionConfig = [{ ...cachedModel, value: 'opencode/default' }, ...modeOnly]
    const sentNoTier = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      options: { model: 'custom-provider/my-model', service_tier: 'fast' },
      prompt: [{ type: 'text', text: 'Run without speed tier' }],
    })
    await vi.waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(2)
    })
    const sentNoTierSnap = await sessions.snapshot(sentNoTier.id)
    expect(sentNoTierSnap?.session.queuePaused).toBe(false)
  })
})

describe('a session whose agent lost its history', () => {
  it('still fails naming the other configuration folder instead of starting anew', async () => {
    const repo = path.join(dir, 'repo-other-config')
    await mkdir(repo, { recursive: true })
    const newSession = vi.fn(async () => ({ sessionId: 'fresh-id', config: [] }))
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      resumeSession: async () => {
        throw new AgentRequestError(
          'agent_error',
          'No conversation found with session ID: s1',
          -32002,
        )
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
      },
      connection,
    }
    const storedEntry: ThreadEntry = {
      kind: 'agent',
      id: 'e:2',
      markdown: 'Earlier answer.',
      attachments: [],
      streaming: false,
    }
    const head = { agentId: 'claude-code' as const, acpSessionId: 's1' }
    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        {
          id: 'moved-config',
          agentId: 'claude-code',
          acpSessionId: 's1',
          configDir: '/home/ada/.claude-work',
          projectPath: repo,
          title: 'Work session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    await file.flush()
    const stored = {
      head,
      session: EMPTY_SESSION,
      entries: [storedEntry],
      from: 0,
      older: null,
      plan: null,
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({
            folder: '/home/ada/.claude-personal',
            chosen: '/home/ada/.claude-personal',
          }),
          environmentConfig: () => '/home/ada/.claude',
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
        threads: {
          page: async () => stored,
          tail: async () => stored,
          entry: async () => ({ head, entry: storedEntry }),
          load: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [{ pos: 0, entry: storedEntry }],
            setAside: [],
          }),
          write: async () => {},
        } as unknown as Partial<ThreadStore>,
      },
    )
    await sessions.load()
    await sessions.queue('moved-config', [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(async () =>
      expect((await sessions.snapshot('moved-config')).session.status).toBe('failed'),
    )
    expect(newSession).not.toHaveBeenCalled()
    expect((await sessions.snapshot('moved-config')).session.error?.message).toContain(
      '/home/ada/.claude-work',
    )
  })
})

describe('SessionManager mid-turn full-access upgrade', () => {
  it('resolves pending tool approvals and stops prompting for a read-only sub-session upgraded to full access, without escalating sibling sub-sessions', async () => {
    const server = new FakeAppServer()
    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    try {
      const { sessions } = manager(
        {},
        {
          agents: {
            name: () => 'Codex',
            isDisabled: () => false,
            signedIn: () => {},
            status: () => ({ capabilities: init.capabilities, limits: [] }),
            ensureReady: async () => ({ init, connection }),
          },
          threads: {
            write: async () => undefined,
            putOrigin: async () => undefined,
          },
          diagnostics: new Diagnostics(),
        },
      )
      await sessions.load()

      // 1. The parent session starts read-only.
      const parent = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        options: { mode: 'read-only' },
      })
      expect((await sessions.toolMode(parent.id))?.id).toBe('read-only')

      // 2. Two sessions started from a tool take read-only from it and start their first turns.
      const childAId = await sessions.startFromTool(parent.id, {
        prompt: 'Implement fix in sub-session A',
        options: {},
        report: false,
      })
      const childBId = await sessions.startFromTool(parent.id, {
        prompt: 'Audit code in sub-session B',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(childAId))?.id).toBe('read-only')
      expect((await sessions.toolMode(childBId))?.id).toBe('read-only')

      const childASnap = await sessions.open(childAId)
      const childBSnap = await sessions.open(childBId)
      const childAThread = childASnap.session.acpSessionId
      const childBThread = childBSnap.session.acpSessionId
      const parentThread = (await sessions.open(parent.id)).session.acpSessionId

      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(2))
      server.notify('turn/started', { threadId: childAThread, turn: codexTurn('turn-a') })
      server.notify('turn/started', { threadId: childBThread, turn: codexTurn('turn-b') })

      // 3. Session A's read-only turn asks to run a command and asks the user a question.
      const pendingCmd = server.request('item/commandExecution/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'exec-pending-1',
        command: "/bin/zsh -lc 'echo hello > out.txt'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo hello > out.txt' }],
      })
      const pendingQuestion = server.request('item/tool/requestUserInput', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'ask-pending-1',
        questions: [
          {
            id: 'q1',
            header: 'Confirm',
            question: 'Keep old API?',
            isOther: false,
            isSecret: false,
            options: [
              { label: 'Yes', description: '' },
              { label: 'No', description: '' },
            ],
          },
        ],
      })
      await vi.waitFor(async () => {
        const snap = await sessions.open(childAId)
        expect(snap.session.status).toBe('awaiting_permission')
        const pendingEntries = snap.entries.filter(
          (e) => e.kind === 'tool' && e.permission !== null,
        )
        expect(pendingEntries).toHaveLength(2)
      })

      // 4. Full access for session A allows the waiting command at once; the question still waits.
      const beforeUpgrade = await sessions.open(childAId)
      const cmdCard = beforeUpgrade.entries.find(
        (e) => e.kind === 'tool' && e.id === 't:exec-pending-1' && e.permission !== null,
      ) as Extract<ThreadEntry, { kind: 'tool' }>
      const cmdReqId = cmdCard.permission!.requestId
      await sessions.setConfigOption(childAId, 'mode', 'agent-full-access')
      expect(await pendingCmd.answer).toEqual({ decision: 'accept' })

      // A concurrent card click after allowPendingForFullAccess settled the card gets already_answered.
      expect(() => sessions.respond(childAId, cmdReqId, { optionId: 'accept' })).toThrow(HostError)
      try {
        sessions.respond(childAId, cmdReqId, { optionId: 'accept' })
      } catch (error) {
        expect(error).toBeInstanceOf(HostError)
        expect((error as HostError).data).toMatchObject({ reason: ALREADY_ANSWERED })
      }

      const afterUpgrade = await sessions.open(childAId)
      expect(afterUpgrade.session.config.find((o) => o.id === 'mode')?.value).toBe(
        'agent-full-access',
      )
      const remainingCards = afterUpgrade.entries.filter(
        (e) => e.kind === 'tool' && e.permission !== null,
      )
      expect(remainingCards).toHaveLength(1)
      expect(remainingCards[0]!.id).toBe('t:ask-pending-1')

      // 5. The tools session A's turn asks for afterwards are allowed without a card.
      const nextCmd = server.request('item/commandExecution/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'exec-next-2',
        command: "/bin/zsh -lc 'echo more >> out.txt'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo more >> out.txt' }],
      })
      const nextPatch = server.request('item/fileChange/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'patch-next-3',
      })
      expect(await nextCmd.answer).toEqual({ decision: 'accept' })
      expect(await nextPatch.answer).toEqual({ decision: 'accept' })

      // 6. A Codex subagent of the parent and the separate read-only session B both ask.
      server.notify('thread/started', {
        thread: { ...threadResponse('native-sub-1').thread, parentThreadId: parentThread },
      })
      await vi.waitFor(() =>
        expect(
          sessions.list().some((s) => s.origin === 'subagent' && s.parentId === parent.id),
        ).toBe(true),
      )
      const nativeSub = sessions
        .list()
        .find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
      const nativeSubAsk = server.request('item/commandExecution/requestApproval', {
        threadId: 'native-sub-1',
        turnId: 'turn-native',
        itemId: 'exec-native-1',
        command: 'echo sub',
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo sub' }],
      })
      const childBAsk = server.request('item/commandExecution/requestApproval', {
        threadId: childBThread,
        turnId: 'turn-b',
        itemId: 'exec-b-1',
        command: 'echo b',
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo b' }],
      })
      await vi.waitFor(async () => {
        expect((await sessions.open(nativeSub.id)).session.status).toBe('awaiting_permission')
        expect((await sessions.open(childBId)).session.status).toBe('awaiting_permission')
      })

      // 7. Full access for the parent allows its subagent's waiting card, but never session B's,
      //    which is a session of its own and stays read-only, waiting for the user.
      await sessions.setConfigOption(parent.id, 'mode', 'agent-full-access')
      expect(await nativeSubAsk.answer).toEqual({ decision: 'accept' })
      expect((await sessions.open(childBId)).session.status).toBe('awaiting_permission')
      expect((await sessions.toolMode(childBId))?.id).toBe('read-only')

      // Answer what still waits and end the turns.
      const qReqId = (
        remainingCards[0]! as Extract<(typeof remainingCards)[number], { kind: 'tool' }>
      ).permission!.requestId
      sessions.respond(childAId, qReqId, { optionId: 'answer:0' })
      expect(await pendingQuestion.answer).toEqual({ answers: { q1: { answers: ['Yes'] } } })

      const bSnap = await sessions.open(childBId)
      const bTool = bSnap.entries.find((e) => e.kind === 'tool' && e.permission !== null)
      sessions.respond(
        childBId,
        (bTool as Extract<typeof bTool, { kind: 'tool' }>).permission!.requestId,
        { optionId: 'decline' },
      )
      expect(await childBAsk.answer).toEqual({ decision: 'decline' })

      server.notify('turn/completed', {
        threadId: childAThread,
        turn: codexTurn('turn-a', 'completed'),
      })
      server.notify('turn/completed', {
        threadId: childBThread,
        turn: codexTurn('turn-b', 'completed'),
      })
    } finally {
      connection.close()
    }
  })
})

describe('folder trust cards, reattachFolder, untrusted folders and file replacement', () => {
  it('does not set global projectMcp all=true or settle other server cards when answering a hooks-only card with all', async () => {
    const repo = path.join(dir, 'repo-h3')
    await mkdir(repo, { recursive: true })
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))

    let seq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async (_cwd: string, opts?: SessionOptions) => {
        const id = `acp-${++seq}`
        // Claude session triggers hooks-only card via projectHooks gate.
        if (seq === 1) {
          await opts?.projectHooks?.hold(repo, {
            digest: 'hooks-d1',
            hooks: [{ event: 'PreToolUse', target: 'bash check.sh' }],
          })
        }
        return { sessionId: id, config: [] }
      },
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const caps = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const agents = {
      name: () => 'Agent',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: (agentId: string) => ({
        agentId,
        sarto: false,
        init: { capabilities: caps },
        connection,
      }),
      ensureReady: async (agentId: string) => ({
        agentId,
        sarto: false,
        init: { capabilities: caps },
        connection,
      }),
      hasContext: () => false,
      refreshLimits: async () => {},
    }

    const codexServer = {
      name: 'codex-srv',
      target: 'npx codex-mcp',
      digest: 'srv-digest-1',
      files: ['.codex/config.toml'],
    }
    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        folderDeclared: async (_cwd, agentId) =>
          agentId === 'codex'
            ? { servers: [codexServer], settings: null, turnsOff: true }
            : { servers: [], settings: null, turnsOff: true },
      },
    )
    await sessions.load()

    const claudeSession = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    const codexSession = await sessions.create({ agentId: 'codex', projectPath: repo })

    const claudeCard = (await sessions.open(claudeSession.id)).entries.find(
      (e) => e.kind === 'project_mcp',
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    const codexCard = (await sessions.open(codexSession.id)).entries.find(
      (e) => e.kind === 'project_mcp',
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    expect(claudeCard.servers).toEqual([])
    expect(codexCard.servers).toHaveLength(1)

    // Clicking "Always trust" on Claude's hooks-only card must NOT approve Codex's MCP server
    // and must NOT settle Codex's open card.
    sessions.answerProjectMcp(claudeSession.id, claudeCard.id, 'all')

    const claudeAfter = (await sessions.open(claudeSession.id)).entries.find(
      (e) => e.id === claudeCard.id,
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    const codexAfter = (await sessions.open(codexSession.id)).entries.find(
      (e) => e.id === codexCard.id,
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    expect(claudeAfter.decision).toBe('all')
    expect(codexAfter.decision).toBeNull()
    expect(projectMcp.allowed(repo, codexServer)).toBeNull()
  })

  it('reattachFolder drops prepared slots, detaches queued sessions before next turn, and excludes trust reattach from Claude cache-miss tracking', async () => {
    const repo = path.join(dir, 'repo-h4')
    await mkdir(repo, { recursive: true })
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))

    let seq = 0
    const closed: string[] = []
    const resumedOpts: SessionOptions[] = []
    let finishFirstTurn!: (value: { stopReason: StopReason; tokens: null; models: [] }) => void
    let promptCalls = 0
    const resumedGuard = vi.fn(() => false)
    const idleRelease = {
      rule: () => null,
      memoryState: () => 'plenty' as const,
      guard: {
        holds: () => false,
        seen: () => false,
        resumed: resumedGuard,
      } as unknown as IdleRelease['guard'],
      setActive: () => {},
      notify: () => {},
    } as unknown as IdleRelease

    const targets = new Map<string, SessionTarget>()
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-${++seq}`, config: [], harnessVersion: '2.1.0' }),
      resumeSession: async (_id: string, _cwd: string, opts?: SessionOptions) => {
        if (opts) resumedOpts.push(opts)
        return { config: [], harnessVersion: '2.1.0' }
      },
      closeSession: async (id: string) => {
        closed.push(id)
      },
      prompt: () => {
        promptCalls++
        if (promptCalls === 1) {
          return new Promise<{ stopReason: StopReason; tokens: null; models: [] }>((resolve) => {
            finishFirstTurn = resolve
          })
        }
        return Promise.resolve({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] })
      },
    }
    const caps = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }

    const serverDecl = {
      name: 'docs',
      target: 'npx docs-mcp',
      digest: 'docs-digest',
      files: ['.codex/config.toml'],
    }
    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        idleRelease,
        folderDeclared: async () => ({
          servers: [serverDecl],
          settings: null,
          turnsOff: true,
        }),
        threads: {
          write: async () => {},
          load: async () => ({
            head: { agentId: 'claude-code', acpSessionId: 'acp-1' },
            session: {
              ...EMPTY_SESSION,
              usage: {
                used: 10_000,
                size: 200_000,
                cost: null,
                tokens: null,
                cache: { lastRequestAt: Date.now(), ttl: 300_000 },
              },
            },
            entries: [],
            setAside: [],
          }),
        },
      },
    )
    await sessions.load()

    // 1. An idle Claude session, a busy session with a queued turn, and a prepared session all share `repo`.
    const idleSession = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    const busySession = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    const prepared = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'port-1')

    await sessions.prompt(busySession.id, [{ type: 'text', text: 'first busy turn' }])
    await vi.waitFor(() => expect(finishFirstTurn).toBeDefined())
    await sessions.queue(busySession.id, [{ type: 'text', text: 'queued after trust' }])

    // Trust the folder from the idle session's card.
    const card = (await sessions.open(idleSession.id)).entries.find(
      (e) => e.kind === 'project_mcp',
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    sessions.answerProjectMcp(idleSession.id, card.id, 'use')

    // Idle session releases and prepared slot is dropped.
    await vi.waitFor(() => {
      expect(closed).toContain(idleSession.acpSessionId)
      expect(closed).toContain(prepared.acpSessionId)
    })

    // Finishing the busy turn must detach its stale connection before running the queued turn.
    finishFirstTurn({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(promptCalls).toBe(2))
    expect(closed).toContain(busySession.acpSessionId)
    expect(resumedOpts.some((opts) => opts.projectTrusted === true)).toBe(true)

    // Resuming the released idle Claude session must NOT feed the cache-miss guard (not in idleReleased).
    await sessions.prompt(idleSession.id, [{ type: 'text', text: 'after trust resume' }])
    await vi.waitFor(() => expect(promptCalls).toBe(3))
    targets.get(idleSession.acpSessionId!)?.apply({
      patches: [],
      effects: [{ kind: 'request', cache: { read: 0, written: 10_000 } }],
    })
    expect(resumedGuard).not.toHaveBeenCalled()
  })

  it('suppresses interactive trust cards when declared.untrusted is true', async () => {
    const repo = path.join(dir, 'repo-untrusted')
    await mkdir(repo, { recursive: true })
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))

    let receivedOptions: SessionOptions | undefined
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async (_cwd: string, opts?: SessionOptions) => {
        receivedOptions = opts
        return { sessionId: 'acp-untrusted', config: [] }
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }

    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        folderDeclared: async () => ({
          servers: [
            {
              name: 'srv',
              target: 'npx srv',
              digest: 'd-untrusted',
              files: ['.codex/config.toml'],
            },
          ],
          settings: {
            harness: 'codex',
            digest: 's-untrusted',
            files: ['.codex/config.toml'],
            items: [{ kind: 'setting', target: 'approval_policy' }],
          },
          turnsOff: true,
          untrusted: true,
        }),
      },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'codex', projectPath: repo })
    const snap = await sessions.open(created.id)
    expect(snap.entries.filter((e) => e.kind === 'project_mcp')).toEqual([])
    expect(receivedOptions?.projectTrusted).toBeUndefined()
  })

  it('replaces prior harness settings files when a second harness takes over an open project card', async () => {
    const repo = path.join(dir, 'repo-takeover-files')
    await mkdir(repo, { recursive: true })
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))

    let seq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async (_cwd: string, opts?: SessionOptions) => {
        const id = `acp-${++seq}`
        if (seq === 1) {
          await opts?.projectHooks?.hold(repo, {
            digest: 'claude-hooks-1',
            hooks: [{ event: 'PreToolUse', target: 'echo hi' }],
          })
        }
        return { sessionId: id, config: [] }
      },
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const caps = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const agents = {
      name: (id: string) => id,
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: (agentId: string) => ({
        agentId,
        sarto: false,
        init: { capabilities: caps },
        connection,
      }),
      ensureReady: async (agentId: string) => ({
        agentId,
        sarto: false,
        init: { capabilities: caps },
        connection,
      }),
      hasContext: () => false,
      refreshLimits: async () => {},
    }

    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        folderDeclared: async (_cwd, agentId) =>
          agentId === 'codex'
            ? {
                servers: [],
                settings: {
                  harness: 'codex',
                  digest: 'codex-settings-1',
                  files: ['.codex/config.toml'],
                  items: [{ kind: 'setting', target: 'sandbox_mode' }],
                },
                turnsOff: true,
              }
            : { servers: [], settings: null, turnsOff: true },
      },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    const before = (await sessions.open(created.id)).entries.find(
      (e) => e.kind === 'project_mcp',
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    expect(before.files).toEqual(['.claude/settings.json'])

    // Switch to Codex and attach: the open card replaces Claude's settings and files.
    await sessions.switchAgent({
      sessionId: created.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'hello codex' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    const after = (await sessions.open(created.id)).entries.find(
      (e) => e.id === before.id,
    ) as Extract<ThreadEntry, { kind: 'project_mcp' }>
    expect(after.items).toEqual([{ kind: 'setting', target: 'sandbox_mode' }])
    expect(after.files).toEqual(['.codex/config.toml'])
  })

  it('emits folder trust cards on fork after live registration and never leaks pendingInterSession', async () => {
    const repo = path.join(dir, 'repo-fork')
    await mkdir(repo, { recursive: true })
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))
    const targets = new Map<string, SessionTarget>()
    let msgSeq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-src-${++msgSeq}`, config: [] }),
      forkSession: async () => ({ sessionId: `acp-fork-${++msgSeq}`, config: [] }),
      prompt: async (id: string) => {
        const target = targets.get(id)
        if (target) {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:reply-${++msgSeq}`,
                  markdown: 'Reply from source',
                  attachments: [],
                  streaming: false,
                  at: 200,
                },
              },
            ],
            effects: [],
          })
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      closeSession: async () => {},
    }
    const caps = {
      forkSession: true,
      forkAtMessage: true,
      resumeSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    let askInFork = false
    const runtime = (agentId: string) => ({
      agentId,
      sarto: false,
      init: { capabilities: caps },
      connection,
    })
    const agents = {
      name: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Code'),
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime,
      ensureReady: async (id: string) => runtime(id),
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        folderDeclared: async () =>
          askInFork
            ? {
                servers: [],
                settings: {
                  harness: 'codex',
                  digest: 'codex-fork-digest',
                  files: ['.codex/config.toml'],
                  items: [{ kind: 'setting', target: 'model' }],
                },
                turnsOff: true,
              }
            : { servers: [], settings: null, turnsOff: true },
      },
    )
    await sessions.load()

    const source = await sessions.create({ agentId: 'codex', projectPath: repo })
    await sessions.prompt(source.id, [{ type: 'text', text: 'First question' }])
    await vi.waitFor(() => expect(sessions.summary(source.id).status).toBe('ready'))

    // Seed a pending inter-session item on the source record, then fork while folder declares settings.
    const sourceRecord = (
      sessions as unknown as { records: Map<string, SessionRecord> }
    ).records.get(source.id)!
    sourceRecord.pendingInterSession = [
      { id: 'inter-1', content: [{ type: 'text', text: 'do not leak' }], at: 300 },
    ]
    askInFork = true

    const forked = await sessions.fork(source.id)
    expect(sessions.pendingInterSessionOf(forked.id)).toEqual([])
    const forkSnap = await sessions.open(forked.id)
    const cards = forkSnap.entries.filter((e) => e.kind === 'project_mcp')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      items: [{ kind: 'setting', target: 'model' }],
      files: ['.codex/config.toml'],
      decision: null,
    })
    // The trust card must appear after the copied conversation entries with a distinct id.
    expect(forkSnap.entries.at(-1)?.kind).toBe('project_mcp')

    // Forking to an earlier agent (forkToEarlier) must also clear pendingInterSession.
    const sourceReply = forkSnap.entries.find((e) => e.kind === 'agent')!
    await sessions.switchAgent({
      sessionId: source.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Second turn on claude' }],
    })
    await vi.waitFor(() => expect(sessions.summary(source.id).status).toBe('ready'))
    sourceRecord.pendingInterSession = [
      { id: 'inter-2', content: [{ type: 'text', text: 'do not leak either' }], at: 400 },
    ]
    const earlierFork = await sessions.fork(source.id, sourceReply.id)
    expect(sessions.pendingInterSessionOf(earlierFork.id)).toEqual([])
  })

  it('does not broadcast a premature starting summary or leave ghost state when fork fails on a session with a plan', async () => {
    const repo = path.join(dir, 'repo-fork-fail')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    const summaries: { id: string; status: string }[] = []
    const removed: string[] = []
    let msgSeq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-plan-${++msgSeq}`, config: [] }),
      forkSession: async () => {
        throw new Error('fork rejected')
      },
      prompt: async (id: string) => {
        const target = targets.get(id)
        if (target) {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'plan',
                  id: `p:${++msgSeq}`,
                  items: [{ content: 'Run checks', status: 'in_progress', priority: 'medium' }],
                },
              },
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:${++msgSeq}`,
                  markdown: 'Planned reply',
                  attachments: [],
                  streaming: false,
                  at: 200,
                },
              },
            ],
            effects: [],
          })
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      closeSession: async () => {},
    }
    const caps = {
      forkSession: true,
      forkAtMessage: true,
      resumeSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager(
      {},
      {
        agents,
        events: {
          summary: (s) => summaries.push({ id: s.id, status: s.status }),
          removed: (id) => removed.push(id),
        },
      },
    )
    await sessions.load()

    const source = await sessions.create({ agentId: 'codex', projectPath: repo })
    await sessions.prompt(source.id, [{ type: 'text', text: 'Make a plan' }])
    await vi.waitFor(() => expect(sessions.summary(source.id).status).toBe('ready'))

    summaries.length = 0
    removed.length = 0
    await expect(sessions.fork(source.id)).rejects.toThrow(/fork rejected/)

    expect(summaries).toEqual([])
    expect(removed).toEqual([])
    expect(sessions.list().map((s) => s.id)).toEqual([source.id])
    const internals = sessions as unknown as {
      lastSummaries: Map<string, string>
      summaryRevs: Map<string, number>
    }
    expect([...internals.lastSummaries.keys()]).toEqual([source.id])
    expect([...internals.summaryRevs.keys()]).toEqual([source.id])
  })
})

describe('empty agent turns, post-shutdown timers, config serialization and turnUsage modelId', () => {
  it('skips unread, turn-ended attention and suggestNext for empty agent-started turns', async () => {
    const attentions: { sessionId: string; kind: string }[] = []
    const targets = new Map<string, SessionTarget>()
    let forkCalls = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      hiddenSessions: true,
      newSession: async () => ({ sessionId: 'acp-empty-1', config: [] }),
      forkSession: async () => {
        forkCalls++
        return { sessionId: 'fork-1', config: [] }
      },
      collect: async () => ['Next step?'],
      removeHidden: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const caps = {
      forkSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: { promptSuggestions: true },
        events: {
          attention: (sessionId, kind) => attentions.push({ sessionId, kind }),
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    // Session is NOT shown in front; mark it viewed first so unread starts false.
    sessions.markUnread(created.id, false)
    expect(sessions.summary(created.id).attention).toBe('none')

    const target = targets.get('acp-empty-1')!
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })

    expect(sessions.summary(created.id).attention).toBe('none')
    expect(attentions.filter((a) => a.kind === 'turn-ended')).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(forkCalls).toBe(0)
  })

  it('does not emit patches or arm flush timers when priceTurn resolves after shutdown', async () => {
    let resolvePrice!: (value: { tokens: number; cost: number } | null) => void
    const patchBatches: unknown[] = []
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-price-1', config: [] }),
      prompt: async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: { input: 10, output: 5, cached: 0, cacheWrite: 0, thought: null, total: 15 },
        models: [],
      }),
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager(
      {},
      {
        agents,
        timings: { flushMs: 50 },
        events: {
          patches: (batch) => patchBatches.push(batch),
        },
        usage: {
          record: () => {},
          syncAgents: async () => {},
          priceTurn: () =>
            new Promise((resolve) => {
              resolvePrice = resolve as typeof resolvePrice
            }),
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    sessions.watch(created.id, 'port-1')
    await sessions.prompt(created.id, [{ type: 'text', text: 'hello' }])
    await vi.waitFor(() => expect(resolvePrice).toBeDefined())

    sessions.shutdown()
    const countAtShutdown = patchBatches.length

    resolvePrice({ tokens: 15, cost: 0.01 })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(patchBatches).toHaveLength(countAtShutdown)
  })

  it('serializes setConfigOption per session in call order without poisoning later calls on error', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    let call = 0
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
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-cfg-1', config: [modeOption('read-only')] }),
      setConfigOption: async (_id: string, _opt: string, value: string | boolean) => {
        call++
        const current = call
        order.push(`start:${current}:${String(value)}`)
        if (current === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          order.push(`end:${current}:${String(value)}`)
          return [modeOption(String(value))]
        }
        if (current === 2) {
          order.push(`fail:${current}:${String(value)}`)
          throw new Error('transient config failure')
        }
        order.push(`end:${current}:${String(value)}`)
        return [modeOption(String(value))]
      },
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager({}, { agents })
    await sessions.load()

    const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })

    const p1 = sessions.setConfigOption(created.id, 'mode', 'agent-full-access')
    const p2 = sessions.setConfigOption(created.id, 'mode', 'read-only')
    const p3 = sessions.setConfigOption(created.id, 'mode', 'read-only')

    await vi.waitFor(() => expect(releaseFirst).toBeDefined())
    // Neither call 2 nor call 3 has started while call 1 is in flight.
    expect(order).toEqual(['start:1:agent-full-access'])

    releaseFirst()
    await p1
    await expect(p2).rejects.toThrow(/transient config failure/)
    await p3

    expect(order).toEqual([
      'start:1:agent-full-access',
      'end:1:agent-full-access',
      'start:2:read-only',
      'fail:2:read-only',
      'start:3:read-only',
      'end:3:read-only',
    ])
    const snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'mode')?.value).toBe('read-only')
  })

  it('reports the chosen choice modelId via usageModelOf to events.turnUsage', async () => {
    const turnUsages: { sessionId: string; models: { model: string }[] }[] = []
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'sonnet',
      choices: [{ value: 'sonnet', name: 'Sonnet', modelId: 'claude-sonnet-4-6' }],
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-usage-1', config: [modelOption] }),
      prompt: async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: { input: 10, output: 5, cached: 0, cacheWrite: 0, thought: null, total: 15 },
        models: [],
      }),
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager(
      {},
      {
        agents,
        events: {
          turnUsage: (sessionId, models) => turnUsages.push({ sessionId, models }),
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'usage test' }])
    await vi.waitFor(() => expect(turnUsages).toHaveLength(1))
    expect(turnUsages[0]!.models[0]!.model).toBe('claude-sonnet-4-6')
  })

  it('folds lastRequest patches into turnCache and preserves turnCache across snapshot and restart', async () => {
    let target!: SessionTarget
    const emitSteps = () => {
      // Step 1 in-flight then completed with the same `at`: must replace, not double-count.
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: {
              lastRequest: {
                at: 10_000,
                input: 40_000,
                cacheRead: 0,
                cacheWrite: 0,
                output: null,
                ms: null,
              },
            },
          },
          {
            op: 'session.update',
            changes: {
              lastRequest: {
                at: 10_000,
                input: 40_000,
                cacheRead: 0,
                cacheWrite: 0,
                output: 300,
                ms: 2_000,
              },
            },
          },
          // Step 2 cached tool follow-up: folds into cumulative turn totals.
          {
            op: 'session.update',
            changes: {
              lastRequest: {
                at: 15_000,
                input: 800,
                cacheRead: 39_200,
                cacheWrite: 0,
                output: 200,
                ms: 1_500,
              },
            },
          },
        ],
        effects: [],
      })
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-cache-1', config: [] }),
      prompt: async () => {
        emitSteps()
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const stored = new Map<string, StoredThread>()
    const threads = {
      load: async (id: string) => stored.get(id) ?? null,
      page: async (id: string) => {
        const item = stored.get(id)
        if (!item) return null
        return {
          head: item.head,
          session: item.session,
          entries: item.entries.map((e) => e.entry),
          from: 0,
          older: null,
          plan: null,
        }
      },
      write: async (
        id: string,
        change: {
          head: StoredThread['head']
          session?: StoredThread['session']
          entries: StoredThread['entries']
        },
      ) => {
        const prev = stored.get(id)
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev?.session ?? { ...EMPTY_SESSION },
          entries: change.entries,
          setAside: [],
        })
      },
      remove: async () => {},
      origins: async () => [],
      putOrigin: async () => {},
      tail: async () => null,
      entry: async () => null,
      outline: async () => null,
      outputs: async () => null,
      blob: async () => null,
      search: async () => ({ candidates: [], indexed: true }),
      snippets: async () => [],
      close: async () => {},
    }
    const { sessions } = manager({}, { agents, threads: threads as never })
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    await sessions.prompt(created.id, [{ type: 'text', text: 'check cache' }])
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.turnCache).toMatchObject({
        at: 15_000,
        input: 40_800,
        cacheRead: 39_200,
        cacheWrite: 0,
        requests: 2,
      })
    })
    const liveSnap = await sessions.open(created.id)

    sessions.shutdown()
    await sessions.flush()
    await vi.waitFor(() =>
      expect(stored.get(created.id)?.session.turnCache).toEqual(liveSnap.session.turnCache),
    )

    // Restart with a fresh SessionManager backed by the same stores: snapshot preserves turnCache.
    const { sessions: restarted } = manager({}, { agents, threads: threads as never })
    await restarted.load()
    const restoredSnap = await restarted.open(created.id)
    expect(restoredSnap.session.turnCache).toEqual(liveSnap.session.turnCache)
    expect(restoredSnap.session.lastRequest).toEqual(liveSnap.session.lastRequest)

    // Clearing lastRequest on a live session also clears turnCache to null.
    const second = await restarted.create({ agentId: 'claude-code', projectPath: '/repo' })
    await restarted.prompt(second.id, [{ type: 'text', text: 'check clear' }])
    await vi.waitFor(async () => {
      const snap = await restarted.open(second.id)
      expect(snap.session.turnCache?.requests).toBe(2)
    })
    target.apply({
      patches: [{ op: 'session.update', changes: { lastRequest: null } }],
      effects: [],
    })
    expect((await restarted.open(second.id)).session.turnCache).toBeNull()
  })

  it('does not dirty or persist in-flight turnCache and clears stale turnCache when a new turn completes without cacheRead', async () => {
    let target!: SessionTarget
    let turnNum = 0
    let releaseTurn2!: () => void
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-inflight-1', config: [] }),
      prompt: async () => {
        turnNum++
        if (turnNum === 1) {
          target.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  lastRequest: {
                    at: 10_000,
                    input: 1_000,
                    cacheRead: 9_000,
                    cacheWrite: 0,
                    output: 200,
                    ms: 1_000,
                  },
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }
        await new Promise<void>((resolve) => {
          releaseTurn2 = resolve
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const stored = new Map<string, StoredThread>()
    let sessionWrites = 0
    const threads = {
      load: async (id: string) => stored.get(id) ?? null,
      page: async (id: string) => {
        const item = stored.get(id)
        if (!item) return null
        return {
          head: item.head,
          session: item.session,
          entries: item.entries.map((e) => e.entry),
          from: 0,
          older: null,
          plan: null,
        }
      },
      write: async (
        id: string,
        change: {
          head: StoredThread['head']
          session?: StoredThread['session']
          entries: StoredThread['entries']
        },
      ) => {
        if (change.session) sessionWrites++
        const prev = stored.get(id)
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev?.session ?? { ...EMPTY_SESSION },
          entries: change.entries,
          setAside: [],
        })
      },
      remove: async () => {},
      origins: async () => [],
      putOrigin: async () => {},
      tail: async () => null,
      entry: async () => null,
      outline: async () => null,
      outputs: async () => null,
      blob: async () => null,
      search: async () => ({ candidates: [], indexed: true }),
      snippets: async () => [],
      close: async () => {},
    }
    const { sessions } = manager(
      {},
      { agents, threads: threads as never, timings: { checkpointMs: 10, flushMs: 5 } },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 1' }])
    await vi.waitFor(() => {
      expect(stored.get(created.id)?.session.turnCache).toMatchObject({
        at: 10_000,
        input: 1_000,
        cacheRead: 9_000,
        requests: 1,
      })
    })
    const turn1Stored = stored.get(created.id)!.session
    const turn1TurnCache = turn1Stored.turnCache
    const turn1LastRequest = turn1Stored.lastRequest

    // Start turn 2 with an in-flight lastRequest (output === null).
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 2' }])
    await vi.waitFor(() => expect(releaseTurn2).toBeTypeOf('function'))
    // Wait for turn-start checkpoint to settle first.
    await new Promise((resolve) => setTimeout(resolve, 30))
    const writesBeforeInFlight = sessionWrites

    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            lastRequest: {
              at: 20_000,
              input: 500,
              cacheRead: 500,
              cacheWrite: 0,
              output: null,
              ms: null,
            },
          },
        },
      ],
      effects: [],
    })
    // Live view reflects provisional turnCache while streaming...
    expect((await sessions.open(created.id)).session.turnCache).toMatchObject({
      at: 20_000,
      input: 500,
      cacheRead: 500,
      requests: 1,
    })
    // ...but an in-flight request + turnCache must not dirty the stored session row on its own...
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(sessionWrites).toBe(writesBeforeInFlight)
    // ...and even if another stored field (title) triggers a checkpoint mid-request, the stored
    // session keeps turn 1's completed lastRequest & turnCache rather than the in-flight values.
    target.apply({
      patches: [{ op: 'session.update', changes: { title: 'Mid-request title' } }],
      effects: [],
    })
    await vi.waitFor(() => expect(stored.get(created.id)?.session.title).toBe('Mid-request title'))
    expect(stored.get(created.id)?.session.lastRequest).toEqual(turn1LastRequest)
    expect(stored.get(created.id)?.session.turnCache).toEqual(turn1TurnCache)

    // Now complete turn 2 with a non-cacheable request (cacheRead: null, output: 150) on a new turn:
    // stale turn 1 turnCache must be cleared to null.
    // First simulate turn 1 cache still being current before a non-cacheable turn 3.
    releaseTurn2()
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // Start turn 3 where the model completes without cacheRead (e.g. switched model / no cache stats).
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 3' }])
    await vi.waitFor(() => expect(turnNum).toBe(3))
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            lastRequest: {
              at: 30_000,
              input: 2_000,
              cacheRead: null,
              cacheWrite: null,
              output: 150,
              ms: 900,
            },
          },
        },
      ],
      effects: [],
    })
    releaseTurn2()
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect((await sessions.open(created.id)).session.turnCache).toBeNull()
  })
})

describe('domain 2 regression fixes', () => {
  function memThreads(options: { onLoad?: (id: string) => Promise<void> } = {}): {
    store: ThreadStore
    stored: Map<string, StoredThread>
  } {
    const stored = new Map<string, StoredThread>()
    const store = {
      load: async (id: string) => {
        if (options.onLoad) await options.onLoad(id)
        return stored.get(id) ?? null
      },
      page: async (id: string) => {
        const item = stored.get(id)
        if (!item) return null
        return {
          head: item.head,
          session: item.session,
          entries: item.entries.map((e) => e.entry),
          from: 0,
          older: null,
          plan: null,
        }
      },
      write: async (
        id: string,
        change: {
          head: StoredThread['head']
          session?: StoredThread['session']
          entries: StoredThread['entries']
          replace?: boolean
        },
      ) => {
        const prev = stored.get(id)
        const merged = change.replace
          ? [...change.entries]
          : [...(prev?.entries ?? []), ...change.entries]
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev?.session ?? { ...EMPTY_SESSION },
          entries: merged,
          setAside: [],
        })
      },
      remove: async (ids: string[]) => {
        for (const id of ids) stored.delete(id)
      },
      origins: async () => [],
      putOrigin: async () => {},
      tail: async () => null,
      entry: async () => null,
      outline: async () => null,
      outputs: async () => null,
      blob: async () => null,
      search: async () => ({ candidates: [], indexed: true }),
      snippets: async () => [],
      close: async () => {},
    } as unknown as ThreadStore
    return { store, stored }
  }

  it('replays external Pi turns on followOutside() and idle release without clobbering outsideTail', async () => {
    let target!: SessionTarget
    let currentTail = { uuid: 'm1', outside: true, updatedAt: 1_000 }
    let loadCalls = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'pi-acp-1', config: [] }),
      loadSession: async () => {
        loadCalls++
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `ext-${loadCalls}`,
                markdown: `External reply ${currentTail.uuid}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { config: [] }
      },
      closeSession: async () => {},
      prompt: async () => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'sarto-1',
                markdown: 'Sarto reply',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const caps = {
      loadSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'pi' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Pi',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const outside: OutsideReader = {
      lastRequest: async () => null,
      holder: async () => null,
      tail: async () => ({ ...currentTail }),
    }
    const { store } = memThreads()
    const { sessions } = manager(
      {},
      { agents, outside, threads: store, timings: { checkpointMs: 10, flushMs: 5 } },
    )
    await sessions.load()

    const created = await sessions.create({ agentId: 'pi', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'hello pi' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    // Wait for endTurn()'s noteOutsideTail + checkpoint to finish.
    await sessions.flush()
    await vi.waitFor(async () => {
      await sessions.flush()
      const saved = (await index())?.sessions.find((s) => s.id === created.id)
      expect(saved?.outsideTail).toBe('m1')
    })

    // 1. External Pi CLI appends m2 while session is live and idle.
    //    show() -> followOutside() closes the live session and must NOT clobber outsideTail.
    currentTail = { uuid: 'm2', outside: true, updatedAt: 2_000 }
    sessions.show([created.id], 'port-1')
    await vi.waitFor(() => expect(loadCalls).toBe(1))
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(
        snap.entries.some((e) => e.kind === 'agent' && e.markdown === 'External reply m2'),
      ).toBe(true)
    })
    await vi.waitFor(async () => {
      await sessions.flush()
      const saved = (await index())?.sessions.find((s) => s.id === created.id)
      expect(saved?.outsideTail).toBe('m2')
    })

    // 2. External Pi CLI appends m3 while session is live; closing (kept = true, as idle release)
    //    must NOT clobber outsideTail, so reopening replays m3.
    sessions.show([], 'port-1')
    currentTail = { uuid: 'm3', outside: true, updatedAt: 3_000 }
    await sessions.close(created.id)
    await sessions.flush()
    expect((await index())?.sessions.find((s) => s.id === created.id)?.outsideTail).toBe('m2')

    const reopened = await sessions.open(created.id)
    expect(loadCalls).toBe(2)
    expect(
      reopened.entries.some((e) => e.kind === 'agent' && e.markdown === 'External reply m3'),
    ).toBe(true)
  })

  it('stopFromTool() clears pendingInterSession, preserves settled lastTurn, and never resurrects deleted sessions', async () => {
    const promptSpy = vi.fn<() => Promise<{ stopReason: StopReason; tokens: null; models: [] }>>()
    let releasePrompt!: () => void
    const cancelResolvers: Array<() => void> = []
    let target!: SessionTarget
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: `acp-stop-${promptSpy.mock.calls.length}`,
        config: [],
      }),
      cancel: async () => {
        await new Promise<void>((resolve) => {
          cancelResolvers.push(resolve)
        })
      },
      prompt: async () => promptSpy(),
    }
    const caps = { prompt: { image: false, audio: false, embeddedContext: false } }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }

    // Seed a closed non-live session with pendingInterSession in the index.
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'closed-pending',
            agentId: 'codex',
            acpSessionId: 'acp-closed',
            projectPath: '/repo',
            title: 'Closed with pending',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            pendingInterSession: [
              { id: 'p1', content: [{ type: 'text', text: 'pending report' }], at: 1 },
            ],
          },
          {
            id: 'live-pending',
            agentId: 'codex',
            acpSessionId: 'acp-live-pending',
            projectPath: '/repo',
            title: 'Live with pending',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            pendingInterSession: [
              { id: 'p2', content: [{ type: 'text', text: 'timer report' }], at: 1 },
            ],
          },
        ],
      } satisfies SessionsFile),
    )
    const { store, stored } = memThreads()
    stored.set('live-pending', {
      head: { agentId: 'codex', acpSessionId: 'acp-live-pending' },
      session: { ...EMPTY_SESSION },
      entries: [],
      setAside: [],
    })

    const { sessions } = manager({}, { agents, threads: store })
    await sessions.load()

    // 1. Non-live session: clears record.pendingInterSession and persists index.
    const nonLiveRes = await sessions.stopFromTool('closed-pending')
    expect(nonLiveRes).toEqual({ stopped: false, status: 'closed' })
    expect(sessions.pendingInterSessionOf('closed-pending')).toEqual([])
    await sessions.flush()
    expect(
      (await index())?.sessions.find((s) => s.id === 'closed-pending')?.pendingInterSession,
    ).toBeUndefined()

    // 2. Idle live session with pendingInterSession & active interSessionTimer: clears both and persists.
    await sessions.open('live-pending')
    expect(sessions.pendingInterSessionOf('live-pending')).toHaveLength(1)
    const idleLiveRes = await sessions.stopFromTool('live-pending')
    expect(idleLiveRes).toEqual({ stopped: false, status: 'closed' })
    expect(sessions.pendingInterSessionOf('live-pending')).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(promptSpy).not.toHaveBeenCalled()
    await sessions.flush()
    expect(
      (await index())?.sessions.find((s) => s.id === 'live-pending')?.pendingInterSession,
    ).toBeUndefined()

    // 3. Active turn settles with end_turn while cancel() awaits: stopFromTool must NOT overwrite lastTurn.
    promptSpy.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePrompt = resolve
      })
      target.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: 'a-done',
              markdown: 'Completed cleanly',
              attachments: [],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
      return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
    })
    const active = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(active.id, [{ type: 'text', text: 'run task' }])
    await vi.waitFor(() => expect(releasePrompt).toBeTypeOf('function'))

    const stopping = sessions.stopFromTool(active.id)
    await vi.waitFor(() => expect(cancelResolvers).toHaveLength(1))
    releasePrompt()
    await vi.waitFor(() => expect(sessions.summary(active.id).lastTurn?.reason).toBe('end_turn'))
    cancelResolvers.shift()!()
    await stopping
    expect(sessions.summary(active.id).lastTurn).toMatchObject({
      reason: 'end_turn',
      summary: 'Completed cleanly',
    })

    // 4. Session deleted while stopFromTool() awaits cancel(): must return closed and NOT resurrect.
    promptSpy.mockImplementationOnce(
      () =>
        new Promise<{ stopReason: StopReason; tokens: null; models: [] }>(() => {
          // stays running until closed
        }),
    )
    const doomed = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(doomed.id, [{ type: 'text', text: 'doomed turn' }])
    await vi.waitFor(() => expect(sessions.summary(doomed.id).status).toBe('running'))

    const stopDoomed = sessions.stopFromTool(doomed.id)
    await vi.waitFor(() => expect(cancelResolvers).toHaveLength(1))
    const deleting = sessions.delete(doomed.id)
    await vi.waitFor(() => expect(cancelResolvers).toHaveLength(2))
    // Finish delete()'s closeOne() cancel first so the session is completely deleted while
    // stopFromTool() is still awaiting its own cancel().
    cancelResolvers[1]!()
    await deleting
    expect(sessions.has(doomed.id)).toBe(false)
    cancelResolvers[0]!()
    const doomedRes = await stopDoomed
    expect(doomedRes).toEqual({ stopped: true, status: 'closed' })
    expect(sessions.has(doomed.id)).toBe(false)
    await sessions.flush()
    expect((await index())?.sessions.some((s) => s.id === doomed.id)).toBe(false)
  })

  it('regenerateTitle() guards renames during closed readThread, returns empty on concurrent rename(null), and falls back when session agent is uninstalled', async () => {
    // 1. Closed session: rename during readThread must not be overwritten, and uninstalled codex falls back to pi.
    let releaseLoad!: () => void
    const { store, stored } = memThreads({
      onLoad: async (id) => {
        if (id === 'closed-race') {
          await new Promise<void>((resolve) => {
            releaseLoad = resolve
          })
        }
      },
    })
    const piCollect = vi.fn(async () => [JSON.stringify({ '0': 'AI 回退标题' })])
    const piConnection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      hiddenSessions: true,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'hidden-pi-1', config: [] }),
      collect: piCollect,
      removeHidden: async () => {},
    }
    const piRuntime = {
      agentId: 'pi' as const,
      sarto: false,
      init: { capabilities: { prompt: { image: false, audio: false, embeddedContext: false } } },
      connection: piConnection,
    }
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'closed-race',
            agentId: 'codex',
            acpSessionId: 'acp-closed-race',
            projectPath: '/repo',
            title: 'Old title',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
          },
          {
            id: 'uninstalled-agent',
            agentId: 'codex',
            acpSessionId: 'acp-uninstalled',
            projectPath: '/repo',
            title: 'Needs fallback',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
          },
        ],
      } satisfies SessionsFile),
    )
    const entryList = [
      {
        pos: 0,
        entry: {
          kind: 'user' as const,
          id: 'u1',
          content: [{ type: 'text' as const, text: 'Fix websocket reconnect backoff' }],
          at: 1,
        },
      },
    ]
    stored.set('closed-race', {
      head: { agentId: 'codex', acpSessionId: 'acp-closed-race' },
      session: { ...EMPTY_SESSION, title: 'Old title' },
      entries: entryList,
      setAside: [],
    })
    stored.set('uninstalled-agent', {
      head: { agentId: 'codex', acpSessionId: 'acp-uninstalled' },
      session: { ...EMPTY_SESSION, title: 'Needs fallback' },
      entries: entryList,
      setAside: [],
    })

    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'pi') return piRuntime
      throw new Error(`unexpected start of ${id}`)
    })
    const { sessions } = manager(
      {},
      {
        threads: store,
        agents: {
          ids: () => ['codex', 'pi'] as AgentId[],
          has: (id: AgentId) => id === 'codex' || id === 'pi',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Codex'),
          status: (id: AgentId) => ({
            id,
            name: id === 'pi' ? 'Pi' : 'Codex',
            registered: true,
            uninstalled: id === 'codex',
            hidden: false,
            state: id === 'codex' ? ('unavailable' as const) : ('ready' as const),
            capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
            limits: [],
          }),
          runtime: () => null,
          ensureReady,
        },
        settings: {
          sessionTitles: false,
          locale: 'zh-CN',
          lightModel: { mode: 'small' },
        },
      },
    )
    await sessions.load()

    // Concurrent rename while readThread() is still pending must win.
    const racing = sessions.regenerateTitle('closed-race', 'zh-CN')
    await vi.waitFor(() => expect(releaseLoad).toBeTypeOf('function'))
    sessions.rename('closed-race', '读取时手动改名')
    releaseLoad()
    expect(await racing).toEqual({ title: '读取时手动改名' })
    expect(sessions.summary('closed-race').title).toBe('读取时手动改名')

    // Uninstalled session agent without live runtime falls back to available Pi light agent.
    const fallbackRes = await sessions.regenerateTitle('uninstalled-agent', 'zh-CN')
    expect(fallbackRes).toEqual({ title: 'AI 回退标题' })
    expect(ensureReady).toHaveBeenCalledWith('pi')
    expect(ensureReady).not.toHaveBeenCalledWith('codex')

    // 2. Concurrent rename(id, null) on a titleless session returns '' instead of discarded AI title.
    let releaseCollect!: (value: string[]) => void
    const { sessions: nullTitleSessions } = manager(
      {},
      {
        threads: store,
        agents: {
          ids: () => ['pi'] as AgentId[],
          has: (id: AgentId) => id === 'pi',
          isDisabled: () => false,
          name: () => 'Pi',
          status: () => ({
            registered: true,
            uninstalled: false,
            hidden: false,
            state: 'ready' as const,
            capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
            limits: [],
          }),
          runtime: () => ({
            ...piRuntime,
            connection: {
              ...piConnection,
              collect: () =>
                new Promise<string[]>((resolve) => {
                  releaseCollect = resolve
                }),
            },
          }),
          ensureReady: async () => ({
            ...piRuntime,
            connection: {
              ...piConnection,
              collect: () =>
                new Promise<string[]>((resolve) => {
                  releaseCollect = resolve
                }),
            },
          }),
        },
        settings: { sessionTitles: false, locale: 'zh-CN', lightModel: { mode: 'small' } },
      },
    )
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'cleared-title',
            agentId: 'pi',
            acpSessionId: 'acp-cleared',
            projectPath: '/repo',
            title: null,
            customTitle: 'Temporary custom',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
          },
        ],
      } satisfies SessionsFile),
    )
    stored.set('cleared-title', {
      head: { agentId: 'pi', acpSessionId: 'acp-cleared' },
      session: { ...EMPTY_SESSION, title: null },
      entries: entryList,
      setAside: [],
    })
    await nullTitleSessions.load()

    const pendingRegen = nullTitleSessions.regenerateTitle('cleared-title', 'zh-CN')
    await vi.waitFor(() => expect(releaseCollect).toBeTypeOf('function'))
    nullTitleSessions.rename('cleared-title', null)
    releaseCollect([JSON.stringify({ '0': '废弃 AI 标题' })])
    expect(await pendingRegen).toEqual({ title: '' })
    expect(nullTitleSessions.summary('cleared-title').title).toBeNull()
  })

  it('readCacheTtl() does not resurrect compaction-cleared cache post-release and preserves 5m -> 1h TTL transitions', async () => {
    let target!: SessionTarget
    const cacheResolvers: Array<(ttl: number | null) => void> = []
    const emittedPatches: Array<{ sessionId: string; patches: unknown[] }> = []
    let acpSeq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-ttl-${++acpSeq}`, config: [] }),
      closeSession: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const caps = {
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { store } = memThreads()
    const { sessions } = manager(
      {},
      {
        agents,
        threads: store,
        timings: { cacheReadMs: 5, checkpointMs: 10, flushMs: 5 },
        cacheTtl: () =>
          new Promise<number | null>((resolve) => {
            cacheResolvers.push(resolve)
          }),
        events: {
          patches: (batch) => {
            emittedPatches.push({ sessionId: batch.sessionId, patches: [...batch.patches] })
          },
        },
      },
    )
    await sessions.load()

    // Case 1: Compaction clears cache (`pending: true`) and releases before readCacheTtl resolves.
    const s1 = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    sessions.watch(s1.id, 'port-1')
    await sessions.prompt(s1.id, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(sessions.summary(s1.id).status).toBe('ready'))
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: {
              used: 10_000,
              size: 200_000,
              cost: null,
              tokens: null,
              cache: { lastRequestAt: 1_000, ttl: 300_000 },
            },
          },
        },
      ],
      effects: [],
    })
    // Trigger another turn so endTurn schedules readCacheTtl while usage.cache is populated.
    await sessions.prompt(s1.id, [{ type: 'text', text: 'second' }])
    await vi.waitFor(() => expect(cacheResolvers).toHaveLength(1))

    // Compaction clears cache before idle release.
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: { used: 0, size: 200_000, cost: null, tokens: null, pending: true },
          },
        },
      ],
      effects: [],
    })
    await sessions.close(s1.id)
    const patchCountBeforeResolve = emittedPatches.length
    cacheResolvers.shift()!(3_600_000)
    await new Promise((resolve) => setTimeout(resolve, 25))
    await sessions.flush()
    expect((await index())?.sessions.find((s) => s.id === s1.id)?.cache).toBeUndefined()
    expect(emittedPatches.length).toBe(patchCountBeforeResolve)

    // Case 2: 5m -> 1h TTL transition resolves post-release and survives storedSnapshot + revive.
    const s2 = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await sessions.prompt(s2.id, [{ type: 'text', text: 'warmup' }])
    await vi.waitFor(() => expect(sessions.summary(s2.id).status).toBe('ready'))
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: {
              used: 20_000,
              size: 200_000,
              cost: null,
              tokens: null,
              cache: { lastRequestAt: 2_000, ttl: 300_000 },
            },
          },
        },
      ],
      effects: [],
    })
    await sessions.prompt(s2.id, [{ type: 'text', text: 'trigger ttl read' }])
    await vi.waitFor(() => expect(cacheResolvers).toHaveLength(1))

    // Release while idle: stored thread has ttl: 300_000 (5m).
    await sessions.close(s2.id)
    // Post-release readCacheTtl resolves to 3_600_000 (1h).
    cacheResolvers.shift()!(3_600_000)
    await vi.waitFor(async () => {
      await sessions.flush()
      expect((await index())?.sessions.find((s) => s.id === s2.id)?.cache).toEqual({
        lastRequestAt: 2_000,
        ttl: 3_600_000,
      })
    })
    // Closed open (storedSnapshot) reflects the updated 1h TTL.
    const closedSnap = await sessions.open(s2.id)
    expect(closedSnap.session.usage?.cache).toEqual({ lastRequestAt: 2_000, ttl: 3_600_000 })
  })

  it('sendNow() drains a queued prompt from a paused queue when steer() falls back after turn end', async () => {
    const prompts: string[] = []
    let releaseTurn!: () => void
    let steerResolver!: (outcome: 'steered' | 'promptRequired') => void
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-steer-1', config: [] }),
      cancel: async () => {
        releaseTurn?.()
      },
      steer: async () =>
        new Promise<'steered' | 'promptRequired'>((resolve) => {
          steerResolver = resolve
        }),
      prompt: async (_acpId: string, content: Array<{ type: string; text?: string }>) => {
        prompts.push(content[0]?.text ?? '')
        await new Promise<void>((resolve) => {
          releaseTurn = resolve
        })
        return {
          stopReason: (prompts.length === 1 ? 'cancelled' : 'end_turn') as StopReason,
          tokens: null,
          models: [],
        }
      },
    }
    const caps = {
      steering: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const runtime = {
      agentId: 'codex' as const,
      sarto: false,
      init: { capabilities: caps },
      connection,
    }
    const agents = {
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: caps, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      hasContext: () => false,
      refreshLimits: async () => {},
    }
    const { sessions } = manager({}, { agents })
    await sessions.load()

    const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 1' }])
    await vi.waitFor(() => expect(prompts).toEqual(['turn 1']))

    // Queue two follow-ups, then cancel turn 1 so queuePaused becomes true.
    await sessions.queue(created.id, [{ type: 'text', text: 'queued A' }])
    await sessions.queue(created.id, [{ type: 'text', text: 'queued B' }])
    await sessions.cancel(created.id)
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // Start turn 2 directly while queued B stays in the paused queue.
    const snapPaused = await sessions.open(created.id)
    expect(snapPaused.session.queuePaused).toBe(true)
    const itemA = snapPaused.session.queue[0]!
    const itemB = snapPaused.session.queue[1]!
    await sessions.unqueue(created.id, itemA.id)
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 2' }])
    await vi.waitFor(() => expect(prompts).toEqual(['turn 1', 'turn 2']))
    expect((await sessions.open(created.id)).session.queuePaused).toBe(true)

    // Call sendNow on itemB while turn 2 is running; turn 2 ends before steer returns 'promptRequired'.
    const sendNowPromise = sessions.sendNow(created.id, itemB.id)
    await vi.waitFor(() => expect(steerResolver).toBeTypeOf('function'))
    releaseTurn()
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    steerResolver('promptRequired')
    await sendNowPromise

    // itemB must immediately start running instead of remaining stuck in the paused queue.
    await vi.waitFor(() => expect(prompts).toEqual(['turn 1', 'turn 2', 'queued B']))
    releaseTurn()
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
  })

  it('dropPendingReports() filters non-live record.queue and pendingInterSession and touches summary', async () => {
    const updated: string[] = []
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'parent-closed',
            agentId: 'codex',
            acpSessionId: 'acp-parent',
            projectPath: '/repo',
            title: 'Parent',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            pendingInterSession: [
              {
                id: 'p-drop',
                content: [{ type: 'text', text: 'report from stopped' }],
                at: 1,
                from: {
                  sessionId: 'child-stopped',
                  title: 'Stopped',
                  ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 1 },
                },
              },
              {
                id: 'p-keep',
                content: [{ type: 'text', text: 'report from other' }],
                at: 2,
                from: {
                  sessionId: 'child-other',
                  title: 'Other',
                  ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 2 },
                },
              },
            ],
            queue: [
              {
                id: 'q-drop',
                content: [{ type: 'text', text: 'queued report from stopped' }],
                at: 3,
                from: {
                  sessionId: 'child-stopped',
                  title: 'Stopped',
                  ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 3 },
                },
              },
              {
                id: 'q-user',
                content: [{ type: 'text', text: 'user prompt stays' }],
                at: 4,
              },
            ],
          },
        ],
      } satisfies SessionsFile),
    )

    const { sessions } = manager(
      {},
      {
        events: {
          summary: (summary) => updated.push(summary.id),
        },
      },
    )
    await sessions.load()

    const dropped = sessions.dropPendingReports('parent-closed', new Set(['child-stopped']))
    expect(dropped).toBe(2)
    expect(updated).toContain('parent-closed')
    await sessions.flush()
    const saved = (await index())?.sessions.find((s) => s.id === 'parent-closed')
    expect(saved?.pendingInterSession?.map((i) => i.id)).toEqual(['p-keep'])
    expect(saved?.queue?.map((i) => i.id)).toEqual(['q-user'])
  })

  it('markViewed() performs a one-time lastViewedAt initialization for legacy user sessions', async () => {
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'legacy-user',
            agentId: 'codex',
            acpSessionId: 'acp-legacy-user',
            projectPath: '/repo',
            title: 'Legacy',
            createdAt: 100,
            updatedAt: 500,
            lastViewedAt: null,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
          },
          {
            id: 'legacy-subagent',
            agentId: 'codex',
            acpSessionId: 'acp-legacy-sub',
            projectPath: '/repo',
            title: 'Subagent',
            createdAt: 100,
            updatedAt: 500,
            lastViewedAt: null,
            parentId: 'legacy-user',
            origin: 'subagent',
            description: null,
            branch: null,
          },
        ],
      } satisfies SessionsFile),
    )

    const { sessions } = manager()
    await sessions.load()

    sessions.show(['legacy-user', 'legacy-subagent'], 'port-1')
    await sessions.flush()
    const saved = await index()
    const userRecord = saved?.sessions.find((s) => s.id === 'legacy-user')
    const subRecord = saved?.sessions.find((s) => s.id === 'legacy-subagent')
    expect(userRecord?.lastViewedAt).toBeGreaterThanOrEqual(500)
    expect(subRecord?.lastViewedAt).toBeNull()
  })
})
