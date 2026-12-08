import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import {
  evaluateBotProxyGuard,
  normalizeGitRemoteFingerprint,
  type BotEscalation,
  type BotPendingRequestSnapshot,
  type FromBot,
} from '@shared/bots'
import type { PortChannel } from '@shared/port-channel'
import { HostError } from '../errors'
import { HostBridge } from '../host-bridge'
import { MemoryService } from '../memory/service'
import { MemoryTools } from '../memory/tools'
import { RemoteHostPeer } from '../remote-claude/client'
import { BotManager, type BotManagerDeps } from './manager'
import { BotAdminTools } from './tools'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = Date.now()
  return {
    id: 'sess-a',
    agentId: 'claude-code',
    projectPath: '/tmp/repo',
    scratch: false,
    title: 'Feature A',
    status: 'running',
    attention: 'none',
    permissionCount: 0,
    createdAt: now,
    updatedAt: now,
    parentId: null,
    origin: 'user',
    description: null,
    missing: false,
    branch: 'feat/demo',
    pr: null,
    cache: null,
    model: 'claude-sonnet-4-6',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: 'acp-a',
    lastTurn: null,
    ...overrides,
  }
}

function makeFakePeer(
  hostId: string,
  handler: (method: string, params: unknown) => unknown,
): { peer: RemoteHostPeer; emit: (event: HostEvent) => void } {
  let listener: ((data: unknown) => void) | null = null
  const closeListeners: (() => void)[] = []
  const port: PortChannel = {
    send(msg: unknown) {
      const m = msg as { type: string; id?: number; method?: string; params?: unknown }
      if (m.type === 'request' && typeof m.id === 'number' && typeof m.method === 'string') {
        queueMicrotask(() => {
          try {
            const result = handler(m.method!, m.params)
            listener?.({ type: 'response', id: m.id, result })
          } catch (error) {
            listener?.({
              type: 'error',
              id: m.id,
              error: { code: 'internal', message: (error as Error).message },
            })
          }
        })
      }
    },
    onMessage(fn) {
      listener = fn
    },
    onClose(fn) {
      closeListeners.push(fn)
    },
    close() {
      for (const fn of closeListeners.splice(0)) fn()
    },
  }
  const peer = new RemoteHostPeer(hostId, port, () => {}, true)
  return {
    peer,
    emit: (event: HostEvent) => listener?.({ type: 'event', event }),
  }
}

describe('shared bots helpers', () => {
  it('normalizes SSH and HTTPS git remotes to identical cross-machine fingerprints', () => {
    expect(normalizeGitRemoteFingerprint('git@github.com:Rladmsrl/Sarto.git')).toBe(
      'github.com/rladmsrl/sarto',
    )
    expect(normalizeGitRemoteFingerprint('https://github.com/Rladmsrl/Sarto.git')).toBe(
      'github.com/rladmsrl/sarto',
    )
    expect(normalizeGitRemoteFingerprint('ssh://git@github.com/Rladmsrl/Sarto/')).toBe(
      'github.com/rladmsrl/sarto',
    )
    expect(normalizeGitRemoteFingerprint('')).toBeNull()
  })

  it('enforces non-negotiable host guardrails while letting AI judge scope/risk autonomously', () => {
    const toolReq: Pick<
      BotPendingRequestSnapshot,
      'kind' | 'risky' | 'options' | 'toolTitle' | 'questions'
    > = {
      kind: 'permission',
      risky: false,
      toolTitle: 'Run pnpm test',
      options: [
        { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { id: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { id: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    }

    // Bots can NEVER grant permanent allow_always.
    expect(evaluateBotProxyGuard(toolReq, { optionId: 'allow_always' })).toMatchObject({
      allowed: false,
      code: 'always_forbidden',
    })

    // One-time approvals (normal or risky when explicitly authorized by owner) and rejections pass.
    expect(evaluateBotProxyGuard(toolReq, { optionId: 'allow_once' })).toEqual({ allowed: true })
    expect(evaluateBotProxyGuard(toolReq, { optionId: 'reject_once' })).toEqual({ allowed: true })
    expect(evaluateBotProxyGuard({ ...toolReq, risky: true }, { optionId: 'allow_once' })).toEqual({
      allowed: true,
    })

    // Secret questions are ALWAYS refused so passwords come from the human.
    const secretQ: Pick<
      BotPendingRequestSnapshot,
      'kind' | 'risky' | 'options' | 'toolTitle' | 'questions'
    > = {
      kind: 'question',
      risky: false,
      toolTitle: 'Enter API token',
      options: [],
      questions: [
        {
          header: 'Token',
          question: 'Provide secret token',
          multiSelect: false,
          options: [],
          allowsText: true,
          secret: true,
        },
      ],
    }
    expect(
      evaluateBotProxyGuard(secretQ, {
        answers: [{ question: 0, choices: [], text: 'guessed' }],
      }),
    ).toMatchObject({ allowed: false, code: 'secret_question' })
  })
})

describe('BotManager & BotAdminTools', () => {
  let tmpDir: string
  let memory: MemoryService
  let memoryTools: MemoryTools
  let manager: BotManager
  let tools: BotAdminTools
  let sessionsMap: Map<string, SessionSummary>
  let createdLocalParams: unknown[]
  let pendingMap: Map<string, BotPendingRequestSnapshot[]>
  let sentMessages: { sessionId: string; text: string; bot?: FromBot }[]
  let respondedPermissions: { sessionId: string; requestId: string; bot?: FromBot }[]
  let keepWarmCalls: { sessionId: string; holderId: string; hold: boolean }[]
  let escalations: BotEscalation[]
  let remoteCreatedParams: unknown[]
  let remotePeerEmit: ((event: HostEvent) => void) | null

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sarto-bots-test-'))
    sessionsMap = new Map()
    createdLocalParams = []
    pendingMap = new Map()
    sentMessages = []
    respondedPermissions = []
    keepWarmCalls = []
    escalations = []
    remoteCreatedParams = []
    remotePeerEmit = null

    memory = new MemoryService({
      root: path.join(tmpDir, 'memory'),
      log: () => {},
      projects: () => [{ path: '/Users/dev/sarto', name: 'sarto' }],
      claudeAgents: () => [],
    })
    await memory.load()

    const hostBridge = new HostBridge({
      localHostName: () => 'Mac-A',
      log: () => {},
      openPeer: async (hostId) => {
        const fake = makeFakePeer(hostId, (method, params) => {
          if (method === 'projects.list') {
            return [{ path: '/srv/sarto', name: 'sarto', missing: false }]
          }
          if (method === 'git.inspect') {
            return {
              isRepo: true,
              branch: 'main',
              headSha: 'abc1234',
              dirty: false,
              changedCount: 0,
              remotes: [{ name: 'origin', url: 'https://github.com/Rladmsrl/Sarto.git' }],
              gitRemoteFingerprint: 'github.com/rladmsrl/sarto',
              recentCommits: [],
            }
          }
          if (method === 'agents.list') {
            return [
              {
                id: 'codex',
                name: 'Codex',
                state: 'ready',
                disabled: false,
                uninstalled: false,
                signIn: 'signed_in',
              },
            ]
          }
          if (method === 'sessions.list') return []
          if (method === 'sessions.create') {
            remoteCreatedParams.push(params)
            return makeSummary({
              id: 'remote-sess-b',
              projectPath: '/srv/sarto',
              branch: 'origin/feat/demo',
              status: 'running',
            })
          }
          if (method === 'sessions.toolInspect') {
            return {
              summary: makeSummary({ id: 'remote-sess-b', projectPath: '/srv/sarto' }),
              lastReply: 'remote done',
              mode: null,
              choices: { model: null, effort: null },
              pendingRequests: [],
            }
          }
          if (method === 'sessions.keepWarm') return undefined
          if (method === 'memory.overview') {
            return {
              enabled: true,
              global: [],
              projects: [{ path: '/srv/sarto', name: 'sarto', count: 1 }],
              importable: 0,
            }
          }
          if (method === 'memory.list') {
            return [
              {
                id: 'remote-deploy-rule',
                title: 'Remote deploy rule',
                description: 'Never force-push main on Mac-B',
                body: 'Always run tests before tagging.',
                createdAt: 1,
                updatedAt: 2,
                source: { agentId: null, sessionId: null },
              },
            ]
          }
          return null
        })
        remotePeerEmit = fake.emit
        return fake.peer
      },
    })
    hostBridge.setRemoteHosts([
      {
        id: '0123456789abcdef0123456789abcdef',
        publicKey: 'pk',
        name: 'Mac-B',
        platform: 'darwin',
        version: '0.3.8',
        addresses: [],
        deviceName: 'Mac-A',
        addedAt: Date.now(),
        lastOnlineAt: Date.now(),
        removed: false,
        connection: { state: 'online', relay: 'https://relay.example' },
      },
    ])

    let seq = 1
    const deps: BotManagerDeps = {
      userDataPath: tmpDir,
      platform: 'darwin',
      localHostName: () => 'Mac-A',
      hostBridge,
      projects: () => [
        {
          path: '/Users/dev/sarto',
          name: 'sarto',
          missing: false,
          pinnedAt: null,
          lastOpenedAt: Date.now(),
        },
      ],
      agents: () => [],
      agentOptions: () => null,
      readAgentOptions: async () => {},
      inspectLocalGit: async () => ({
        isRepo: true,
        branch: 'feat/demo',
        headSha: 'def5678',
        dirty: false,
        changedCount: 0,
        remotes: [{ name: 'origin', url: 'git@github.com:Rladmsrl/Sarto.git' }],
        gitRemoteFingerprint: 'github.com/rladmsrl/sarto',
        recentCommits: [],
      }),
      listLocalSessions: () =>
        [...sessionsMap.values()].map((s) => ({
          hostId: null,
          hostName: 'Mac-A',
          id: s.id,
          title: s.title,
          agentId: s.agentId,
          projectPath: s.projectPath,
          branch: s.branch,
          worktree: false,
          status: s.status,
          permissionCount: s.permissionCount,
          updatedAt: s.updatedAt,
          createdAt: s.createdAt,
          archived: s.archivedAt !== null,
          lastTurnEndedAt: s.lastTurn?.endedAt ?? null,
          bot: s.bot ?? null,
        })),
      inspectLocalSession: async (sessionId) => {
        const summary = sessionsMap.get(sessionId)
        if (!summary) throw new HostError('not_found', 'missing')
        return {
          summary,
          lastReply: 'A finished edits',
          mode: { id: 'default', name: 'Default' },
          choices: { model: { id: 'claude-sonnet-4-6', name: 'Sonnet' }, effort: null },
          pendingRequests: pendingMap.get(sessionId) ?? [],
        }
      },
      historyLocalSession: async () => ({ turns: [], moreBefore: null }),
      createLocalSession: async (params) => {
        createdLocalParams.push(params)
        const id = `sess-created-${seq++}`
        const summary = makeSummary({
          id,
          agentId: params.agentId,
          projectPath: params.projectPath ?? '/tmp/scratch',
          title: params.title ?? null,
          status: 'ready',
          bot: params.bot ?? null,
        })
        sessionsMap.set(id, summary)
        return summary
      },
      sendLocalSession: async (sessionId, text, from) => {
        sentMessages.push({ sessionId, text, bot: from.bot })
        return { delivered: 'sent' }
      },
      stopLocalSession: async (sessionId) => ({
        stopped: true,
        status: sessionsMap.get(sessionId)?.status ?? 'ready',
      }),
      respondLocalPermission: (sessionId, requestId, _answer, bot) => {
        respondedPermissions.push({ sessionId, requestId, bot })
        const list = pendingMap.get(sessionId) ?? []
        pendingMap.set(
          sessionId,
          list.filter((item) => item.requestId !== requestId),
        )
      },
      setLocalKeepWarm: (sessionId, holderId, hold) => {
        keepWarmCalls.push({ sessionId, holderId, hold })
      },
      localSessionSummary: (sessionId) => sessionsMap.get(sessionId) ?? null,
      deleteBotSessions: async () => {},
      memory,
      onBotsChanged: () => {},
      onEscalation: (esc) => escalations.push(esc),
      log: () => {},
    }

    manager = new BotManager(deps)
    await manager.load()
    tools = new BotAdminTools(manager)
    memoryTools = new MemoryTools({
      service: memory,
      projectOf: () => null,
      isBotSession: (sessionId) => manager.isBotMainSession(sessionId),
      remoteProjectMemories: (host, project) => manager.readProjectMemoryEntries(host, project),
      written: () => {},
      proposed: () => 'added',
      agentOf: () => 'claude-code',
    })
  })

  afterEach(async () => {
    manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('enforces singleton Bot and supports multiple context-isolated sessions with fixed model inheritance', async () => {
    const bot = await manager.create({
      name: '替身总控',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      mode: 'default',
    })
    await expect(manager.create({ name: 'Second Bot', agentId: 'claude-code' })).rejects.toThrow(
      /Only one Commander Bot/,
    )

    const chatA = await manager.newSession(bot.id, { title: 'Release Track' })
    const chatB = await manager.newSession(bot.id, { title: 'Bugfix Track' })
    expect(chatA.id).not.toBe(chatB.id)
    expect(createdLocalParams[0]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt-5.4', effort: 'high', mode: 'default' },
      bot: { botId: bot.id, role: 'main' },
    })
    expect(manager.isBotMainSession(chatA.id)).toBe(true)
    expect(manager.isBotMainSession(chatB.id)).toBe(true)

    // Chat A watches Session X; Chat B watches Session Y.
    const sessX = makeSummary({
      id: 'sess-x',
      projectPath: '/Users/dev/sarto',
      status: 'running',
      title: 'Session X',
    })
    const sessY = makeSummary({
      id: 'sess-y',
      projectPath: '/Users/dev/sarto',
      status: 'running',
      title: 'Session Y',
    })
    sessionsMap.set('sess-x', sessX)
    sessionsMap.set('sess-y', sessY)

    await tools.call(
      'watch_session',
      { id: 'sess-x', proxy: true, note: 'Track X' },
      { sessionId: chatA.id, project: bot.workspacePath },
    )
    await tools.call(
      'watch_session',
      { id: 'sess-y', proxy: true, note: 'Track Y' },
      { sessionId: chatB.id, project: bot.workspacePath },
    )

    // Project memory for /Users/dev/sarto should automatically attach when Session X asks permission.
    await memory.save(
      { layer: 'project', project: '/Users/dev/sarto' },
      null,
      {
        title: 'Release Guard',
        description: 'Always run pnpm test before tagging',
        body: 'Verify full test suite passes.',
      },
      { agentId: null, sessionId: null },
    )

    const permX: BotPendingRequestSnapshot = {
      requestId: 'req-x1',
      hostId: null,
      hostName: 'Mac-A',
      sessionId: 'sess-x',
      sessionTitle: 'Session X',
      toolEntryId: 'ex1',
      toolKind: 'execute',
      toolTitle: 'pnpm test',
      risky: false,
      kind: 'permission',
      options: [{ id: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      askedAt: Date.now(),
    }
    pendingMap.set('sess-x', [permX])
    manager.handleLocalPermissionAdded(permX)

    await vi.waitFor(() =>
      expect(sentMessages.some((m) => m.sessionId === chatA.id && m.text.includes('req-x1'))).toBe(
        true,
      ),
    )
    const msgToA = sentMessages.find((m) => m.sessionId === chatA.id && m.text.includes('req-x1'))!
    expect(msgToA.text).toContain('<project-memory-index')
    expect(msgToA.text).toContain('Release Guard')
    expect(sentMessages.some((m) => m.sessionId === chatB.id && m.text.includes('req-x1'))).toBe(
      false,
    )

    // Session Y finishes turn -> routes strictly back to Chat B.
    const finishedY = makeSummary({
      id: 'sess-y',
      projectPath: '/Users/dev/sarto',
      status: 'ready',
      title: 'Session Y',
      lastTurn: { reason: 'end_turn', endedAt: Date.now() + 2_000, summary: 'Fixed' },
    })
    sessionsMap.set('sess-y', finishedY)
    manager.handleLocalSessionSummary(finishedY)

    await vi.waitFor(() =>
      expect(sentMessages.some((m) => m.sessionId === chatB.id && m.text.includes('sess-y'))).toBe(
        true,
      ),
    )
    expect(sentMessages.some((m) => m.sessionId === chatA.id && m.text.includes('sess-y'))).toBe(
      false,
    )
  })

  it('gives Bot sessions exclusive structured bot memory plus read access to local and remote project memories', async () => {
    const bot = await manager.create({ name: '替身总控', agentId: 'claude-code' })
    const chat = await manager.newSession(bot.id)

    await memory.save(
      { layer: 'project', project: '/Users/dev/sarto' },
      null,
      {
        title: 'Test Rule',
        description: 'Run vitest before commit',
        body: 'Always run pnpm test.',
      },
      { agentId: null, sessionId: null },
    )

    // Bot saves to its exclusive `bot` memory layer by default.
    const saved = await memoryTools.call(
      { sessionId: chat.id, project: bot.workspacePath },
      'remember',
      {
        title: 'Review Model Preference',
        description: 'Prefer Codex high for code reviews',
        body: 'User prefers dispatching code review sessions on Codex with high effort.',
      },
    )
    expect(saved.isError).toBeFalsy()
    await manager.refreshMemoryCount()
    expect(manager.get(bot.id)?.memoryCount).toBe(1)

    // Bot can read local project memory by project name.
    const localProj = await memoryTools.call(
      { sessionId: chat.id, project: bot.workspacePath },
      'list_memories',
      { layer: 'project', project: 'sarto' },
    )
    expect(localProj.isError).toBeFalsy()
    expect(JSON.stringify(localProj.content)).toContain('Test Rule')

    // Bot can read remote project memory over HostBridge.
    const remoteProj = await memoryTools.call(
      { sessionId: chat.id, project: bot.workspacePath },
      'read_memory',
      { layer: 'project', project: 'sarto', host: 'Mac-B', id: 'remote-deploy-rule' },
    )
    expect(remoteProj.isError).toBeFalsy()
    expect(JSON.stringify(remoteProj.content)).toContain('Always run tests before tagging.')

    // Project memory is read-only from the Bot.
    const writeProj = await memoryTools.call(
      { sessionId: chat.id, project: bot.workspacePath },
      'remember',
      {
        layer: 'project',
        title: 'Should fail',
        description: 'Read only',
        body: 'Not allowed',
      },
    )
    expect(writeProj.isError).toBe(true)

    // Bot startup memory index contains bot memory and lists local project with memory.
    const idx = await memory.botIndex(true)
    expect(idx).toContain('Review Model Preference')
    expect(idx).toContain('sarto (/Users/dev/sarto): 1 entry')
  })

  it('supports Scenario 1: watch with keepWarm, autonomous AI proxy, allow_always guardrail, escalation, turn_end wakeup, and in-place send', async () => {
    const bot = await manager.create({
      name: '总控替身',
      agentId: 'claude-code',
    })
    const main = await manager.openMainSession(bot.id)
    const sessionA = makeSummary({
      id: 'sess-a',
      projectPath: '/Users/dev/sarto',
      status: 'running',
      title: 'Session A',
    })
    sessionsMap.set('sess-a', sessionA)

    // 1. Bot watches running Session A with keepWarm + proxy
    const watchRes = await tools.call(
      'watch_session',
      { id: 'sess-a', proxy: true, keep_warm: true, one_shot: true, note: 'A 改完后建 B review' },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(watchRes.isError).toBeFalsy()
    expect(keepWarmCalls).toContainEqual(
      expect.objectContaining({ sessionId: 'sess-a', hold: true }),
    )

    // 2. Session A asks a non-secret question -> Bot woken & answers as Owner Proxy
    const qReq: BotPendingRequestSnapshot = {
      requestId: 'req-q1',
      hostId: null,
      hostName: 'Mac-A',
      sessionId: 'sess-a',
      sessionTitle: 'Session A',
      toolEntryId: 'e1',
      toolKind: 'other',
      toolTitle: 'Choose migration strategy',
      risky: false,
      kind: 'question',
      options: [],
      questions: [
        {
          header: 'Migration',
          question: 'Which migration strategy?',
          multiSelect: false,
          options: [{ label: 'Online dual-write' }, { label: 'Downtime lock' }],
          allowsText: false,
          secret: false,
        },
      ],
      askedAt: Date.now(),
    }
    pendingMap.set('sess-a', [qReq])
    manager.handleLocalPermissionAdded(qReq)
    await vi.waitFor(() =>
      expect(sentMessages.some((m) => m.sessionId === main.id && m.text.includes('req-q1'))).toBe(
        true,
      ),
    )

    const ansRes = await tools.call(
      'answer_session_request',
      {
        session_id: 'sess-a',
        request_id: 'req-q1',
        answers: [{ question: 0, choices: [0] }],
        reason: '主人嘱托选在线双写',
      },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(ansRes.isError).toBeFalsy()
    expect(respondedPermissions).toEqual([
      {
        sessionId: 'sess-a',
        requestId: 'req-q1',
        bot: { botId: bot.id, botName: '总控替身', reason: '主人嘱托选在线双写' },
      },
    ])

    // 3. Session A asks for a command -> host blocks permanent allow_always, Bot escalates to human
    const riskyReq: BotPendingRequestSnapshot = {
      requestId: 'req-risky',
      hostId: null,
      hostName: 'Mac-A',
      sessionId: 'sess-a',
      sessionTitle: 'Session A',
      toolEntryId: 'e2',
      toolKind: 'execute',
      toolTitle: 'rm -rf build',
      rawInput: 'rm -rf build',
      risky: true,
      kind: 'permission',
      options: [
        { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { id: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { id: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
      askedAt: Date.now(),
    }
    pendingMap.set('sess-a', [riskyReq])
    const blocked = await tools.call(
      'answer_session_request',
      { session_id: 'sess-a', request_id: 'req-risky', option_id: 'allow_always' },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(blocked.isError).toBe(true)
    expect(JSON.stringify(blocked.content)).toContain('allow_always')

    const escRes = await tools.call(
      'escalate_session_request',
      {
        session_id: 'sess-a',
        request_id: 'req-risky',
        summary: 'Session A 想清理 build 目录',
        recommendation: '建议 Allow once',
      },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(escRes.isError).toBeFalsy()
    expect(escalations).toHaveLength(1)
    expect(escalations[0]!.botSessionId).toBe(main.id)

    // Human approves escalation -> target session settled & Bot notified
    await manager.respondEscalation(bot.id, escalations[0]!.id, { optionId: 'allow_once' })
    expect(respondedPermissions.some((p) => p.requestId === 'req-risky')).toBe(true)

    // 4. Session A finishes turn -> Bot woken via event-driven <fleet-event kind="turn_end">
    const finishedA = makeSummary({
      id: 'sess-a',
      status: 'ready',
      title: 'Session A',
      lastTurn: { reason: 'end_turn', endedAt: Date.now() + 1000, summary: 'All edits complete' },
    })
    sessionsMap.set('sess-a', finishedA)
    manager.handleLocalSessionSummary(finishedA)
    await vi.waitFor(() =>
      expect(sentMessages.some((m) => m.sessionId === main.id && m.text.includes('turn_end'))).toBe(
        true,
      ),
    )

    // 5. Bot commands Session A in-place (preserving KV cache) with FromBot attribution
    const sendRes = await tools.call(
      'send_message',
      { id: 'sess-a', text: 'B review 已通过，请继续发版', report: false },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(sendRes.isError).toBeFalsy()
    expect(sentMessages).toContainEqual({
      sessionId: 'sess-a',
      text: 'B review 已通过，请继续发版',
      bot: { botId: bot.id, botName: '总控替身' },
    })
  })

  it('supports Scenario 2: cross-machine fingerprint matching and remote fetchRemote worktree dispatch', async () => {
    const bot = await manager.create({ name: '跨机总控', agentId: 'claude-code' })
    const main = await manager.openMainSession(bot.id)

    const targets = await manager.listTargets()
    expect(targets).toHaveLength(2)
    expect(targets[0]!.projects[0]!.gitRemoteFingerprint).toBe('github.com/rladmsrl/sarto')
    expect(targets[1]!.name).toBe('Mac-B')
    expect(targets[1]!.projects[0]!.gitRemoteFingerprint).toBe('github.com/rladmsrl/sarto')

    // Start remote session on Mac-B with fetch_remote worktree isolation
    const started = await tools.call(
      'start_session',
      {
        host: 'Mac-B',
        project: '/srv/sarto',
        agent: 'codex',
        model: 'gpt-5.4',
        prompt: '审查来自 Mac-A 的分支改动',
        worktree: { base: 'origin/feat/demo', fetch_remote: true },
        report: true,
      },
      { sessionId: main.id, project: bot.workspacePath },
    )
    expect(started.isError).toBeFalsy()
    expect(remoteCreatedParams).toHaveLength(1)
    expect(remoteCreatedParams[0]).toMatchObject({
      agentId: 'codex',
      projectPath: '/srv/sarto',
      options: { model: 'gpt-5.4' },
      worktree: { base: 'origin/feat/demo', fetchRemote: true },
    })
    expect(remotePeerEmit).not.toBeNull()
  })

  it('refuses Bot admin tools when called by a regular user session (enforcing hop = 1)', async () => {
    const res = await tools.call(
      'list_targets',
      {},
      { sessionId: 'regular-user-session', project: '/Users/dev/sarto' },
    )
    expect(res.isError).toBe(true)
  })
})
