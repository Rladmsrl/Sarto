// Integration tests for releasing live session connections when an agent's account changes:
// authenticate, logout, refreshAccount (identity change vs no-op), isolation from other agents,
// release deferred by a busy turn or a permission card, queued follow-up reconnection,
// auth_required retry reconnection, and prepared session invalidation.

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { inProcessTransport } from './acp/connection'
import type { ExitInfo } from './agent-process'
import { AgentManager, type AgentLauncher, type AgentSessionHooks } from './agents'
import { CLAUDE_CODE } from './agents/claude-code'
import { CODEX } from './agents/codex'
import { PI } from './agents/pi'
import type { AgentConnection, AgentInit, ConnectionHooks } from './connection'
import { Diagnostics } from './diagnostics'
import type { HostedDriver, ProcessDriver } from './driver'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager, type SessionEvents } from './sessions'
import { EnvironmentService } from './shell-env'
import { returnedFile, sessionsFile } from './storage'
import { startTestHost, type TestHost } from './testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface AuthStateReply {
  state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
  accounts?: { label: string; email?: string; active?: boolean }[]
}

interface PendingPrompt {
  sessionId: string
  generation: number
  text: string
  client: AgentContext
  resolve: (result: { stopReason: 'end_turn' | 'cancelled' } | Error) => void
}

interface AgentFixture {
  readonly id: string
  /** Current account reported by auth/status and stamped onto newly spawned session connections. */
  account: string
  authStatus: AuthStateReply
  /** When true, prompts are held until resolved manually via `prompts`. */
  holdPrompts: boolean
  /** When set, any prompt on a session generation bound to this account fails with HTTP 429. */
  quotaExceededAccount: string | null
  /** When set, any prompt on a session generation bound to this account fails with auth_required. */
  authRequiredAccount: string | null
  /** Optional permission request emitted on the next prompt before settling. */
  askPermissionOnNextPrompt: boolean
  readonly prompts: PendingPrompt[]
  readonly closedSessions: { sessionId: string; generation: number }[]
  readonly resumedSessions: { sessionId: string; generation: number; account: string }[]
  readonly openedSessions: { sessionId: string; generation: number; account: string }[]
  readonly cancelledSessions: string[]
  readonly authCalls: string[]
  readonly logoutCalls: number[]
  readonly authStatusCalls: number[]
  /** Account bound to each live sessionId when it was opened or last resumed. */
  readonly sessionAccount: Map<string, string>
  /** Generation counter incremented per new/resumed connection for each sessionId. */
  readonly sessionGeneration: Map<string, number>
}

function createAgentFixture(id: string, initialAccount: string): AgentFixture {
  return {
    id,
    account: initialAccount,
    authStatus: {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: initialAccount, active: true }],
    },
    holdPrompts: false,
    quotaExceededAccount: null,
    authRequiredAccount: null,
    askPermissionOnNextPrompt: false,
    prompts: [],
    closedSessions: [],
    resumedSessions: [],
    openedSessions: [],
    cancelledSessions: [],
    authCalls: [],
    logoutCalls: [],
    authStatusCalls: [],
    sessionAccount: new Map(),
    sessionGeneration: new Map(),
  }
}

function buildAgentApp(fixture: AgentFixture, options?: { authStatus?: boolean }) {
  let seq = 0
  const activePrompts = new Map<string, PendingPrompt>()

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: `scripted-${fixture.id}` })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {} },
        auth: {
          logout: {},
          ...(options?.authStatus !== false ? { status: {} } : {}),
        },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
      authMethods: [
        { id: 'oauth-personal', name: 'Sign in with Google' },
        { id: 'oauth-business', name: 'Sign in with Gemini Enterprise' },
      ],
    }))
    .onRequest(methods.agent.auth.status, () => {
      fixture.authStatusCalls.push(Date.now())
      return fixture.authStatus as never
    })
    .onRequest(methods.agent.authenticate, (ctx) => {
      fixture.authCalls.push(ctx.params.methodId)
      return {
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.logout, () => {
      fixture.logoutCalls.push(Date.now())
      fixture.authStatus = { state: 'unauthenticated', accounts: [] }
      return {}
    })
    .onRequest(methods.agent.session.new, () => {
      const sessionId = `${fixture.id}-s-${++seq}`
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      // Simulate agy acp caching the keyring account once when the session process spawns.
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.openedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        sessionId,
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      const { sessionId } = ctx.params
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      // Resuming spawns a fresh per-session process that reads the current keyring account.
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.resumedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      const { sessionId } = ctx.params
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.resumedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.close, (ctx) => {
      const { sessionId } = ctx.params
      const generation = fixture.sessionGeneration.get(sessionId) ?? 0
      fixture.closedSessions.push({ sessionId, generation })
      fixture.sessionAccount.delete(sessionId)
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const { sessionId } = ctx.params
      const generation = fixture.sessionGeneration.get(sessionId) ?? 0
      const boundAccount = fixture.sessionAccount.get(sessionId) ?? fixture.account
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')

      if (fixture.authRequiredAccount !== null && boundAccount === fixture.authRequiredAccount) {
        throw new RequestError(-32000, `Authentication required for ${boundAccount}`)
      }

      if (fixture.quotaExceededAccount !== null && boundAccount === fixture.quotaExceededAccount) {
        throw new RequestError(-32603, `HTTP 429: Individual quota reached for ${boundAccount}`)
      }

      if (fixture.askPermissionOnNextPrompt) {
        fixture.askPermissionOnNextPrompt = false
        await ctx.client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: `tool-${Date.now()}`,
            title: 'Run shell command',
            kind: 'execute',
            status: 'pending',
          },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        })
      }

      if (fixture.holdPrompts) {
        const outcome = await new Promise<{ stopReason: 'end_turn' | 'cancelled' } | Error>(
          (resolve) => {
            const pending: PendingPrompt = {
              sessionId,
              generation,
              text,
              client: ctx.client,
              resolve,
            }
            activePrompts.set(sessionId, pending)
            fixture.prompts.push(pending)
          },
        )
        activePrompts.delete(sessionId)
        if (outcome instanceof Error) throw outcome
        return { stopReason: outcome.stopReason, usage: USAGE }
      }

      notify(sessionId, ctx.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `[${boundAccount}] ${text}` },
      })
      return { stopReason: 'end_turn' as const, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, (ctx) => {
      const { sessionId } = ctx.params
      fixture.cancelledSessions.push(sessionId)
      activePrompts.get(sessionId)?.resolve({ stopReason: 'cancelled' })
    })

  return app
}

async function startAgentsHost(options?: { authStatus?: boolean }) {
  const primary = createAgentFixture('primary', 'account-a@example.com')
  const other = createAgentFixture('other', 'other@example.com')

  const apps: Record<string, ReturnType<typeof buildAgentApp>> = {
    primary: buildAgentApp(primary, options),
    other: buildAgentApp(other, options),
  }

  const launchCounts = { primary: 0, other: 0 }
  const launcher: AgentLauncher = {
    launch: (def) => {
      const key = def.id === 'antigravity' ? 'primary' : 'other'
      launchCounts[key] += 1
      const transport = inProcessTransport(apps[key]!)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }

  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: {
      antigravity: { enabled: true },
      'fake-agent': { enabled: true },
    },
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

  const host = await startTestHost({
    fakeAs: ['antigravity'],
    launcher,
    settings,
    sessionTimings: {
      flushMs: 5,
      // Long idle timeouts so only account-change logic triggers release during tests.
      releaseHiddenMs: 600_000,
      releaseShownMs: 600_000,
      releaseUnusedMs: 600_000,
    },
  })
  hosts.push(host)
  return { host, primary, other, launchCounts }
}

describe('releasing live sessions on account switch', () => {
  it('releases idle open and prepared sessions on authenticate, leaves other profiles/agents alone, and resumes on the new account', async () => {
    const { host, primary, other } = await startAgentsHost()
    const window = host.connect()

    const primarySession = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    const otherSession = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    // Keep the primary session visibly open in front, as in the user's reproduction.
    await window.open(primarySession.id)
    const prepared = await window.request('sessions.prepare', {
      agentId: 'antigravity',
      projectPath: host.project,
    })

    // First turn uses account-a; then account-a hits its quota.
    await window.request('sessions.prompt', {
      sessionId: primarySession.id,
      content: [{ type: 'text', text: 'before switch' }],
    })
    await window.until(
      () =>
        window.thread(primarySession.id).session.status === 'ready' &&
        window
          .entries(primarySession.id)
          .some((e) => e.kind === 'agent' && e.markdown.includes('[account-a@example.com]')),
    )

    primary.quotaExceededAccount = 'account-a@example.com'

    // Switch primary Antigravity to account-b via authenticate.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    // Antigravity's open and prepared sessions were both closed; the other agent's stayed open.
    await window.until(() => window.thread(primarySession.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toContain(primarySession.acpSessionId)
    expect(primary.closedSessions.map((c) => c.sessionId)).toContain(prepared.acpSessionId)
    expect(other.closedSessions).toEqual([])

    const listed = await window.request('sessions.list', {})
    expect(listed.find((s) => s.id === otherSession.id)?.status).toBe('ready')

    // Sending the next prompt in the same open session resumes with a fresh process on account-b
    // instead of hitting account-a's 429, while preserving prior history.
    await window.request('sessions.prompt', {
      sessionId: primarySession.id,
      content: [{ type: 'text', text: 'after switch' }],
    })
    await window.until(
      () =>
        window.thread(primarySession.id).session.status === 'ready' &&
        window
          .entries(primarySession.id)
          .some(
            (e) =>
              e.kind === 'agent' && e.markdown.includes('[account-b@example.com] after switch'),
          ),
    )

    expect(primary.resumedSessions).toEqual([
      { sessionId: primarySession.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
    const agentTexts = window
      .entries(primarySession.id)
      .filter((e) => e.kind === 'agent')
      .map((e) => e.markdown)
    expect(agentTexts).toHaveLength(2)
    expect(agentTexts[0]).toContain('[account-a@example.com]')
    expect(agentTexts[0]).toContain('before switch')
    expect(agentTexts[1]).toContain('[account-b@example.com] after switch')
  })

  it('releases idle sessions on logout without disturbing other agents', async () => {
    const { host, primary, other } = await startAgentsHost()
    const window = host.connect()

    const primarySession = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    const otherSession = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(primarySession.id)

    await window.request('agents.logout', { agentId: 'antigravity' })

    expect(primary.logoutCalls).toHaveLength(1)
    await window.until(() => window.thread(primarySession.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([primarySession.acpSessionId])
    expect(other.closedSessions).toEqual([])
    const listed = await window.request('sessions.list', {})
    expect(listed.find((s) => s.id === otherSession.id)?.status).toBe('ready')
  })

  it('refreshAccount releases only when account identity changes and is a no-op when unchanged', async () => {
    const { host, primary } = await startAgentsHost()
    const window = host.connect()

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'seed history' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'ready')

    const sessionCloses = () =>
      primary.closedSessions.filter((c) => c.sessionId === session.acpSessionId)

    // Identical refreshes (regular and forced) must NOT release the live session.
    await window.request('agents.refreshAccount', { agentId: 'antigravity' })
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    expect(sessionCloses()).toEqual([])
    expect(window.thread(session.id).session.status).toBe('ready')

    // External account switch to a different email triggers release.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })

    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(sessionCloses().map((c) => c.sessionId)).toEqual([session.acpSessionId])

    // Reopen on account-b, then observe signed-in -> signed-out via refreshAccount.
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'reattach' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) => e.kind === 'agent' && e.markdown.includes('[account-b@example.com] reattach'),
          ),
    )
    expect(primary.resumedSessions).toHaveLength(1)

    primary.authStatus = { state: 'unauthenticated', accounts: [] }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(sessionCloses()).toHaveLength(2)

    // Re-attach while still unauthenticated, then observe signed-out -> signed-in via refreshAccount.
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'before relogin' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some((e) => e.kind === 'agent' && e.markdown.includes('before relogin')),
    )
    primary.account = 'account-c@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-c@example.com', active: true }],
    }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(sessionCloses()).toHaveLength(3)
  })

  it('defers release of a busy turn until truly idle, then resumes fresh', async () => {
    const { host, primary, launchCounts } = await startAgentsHost()
    const window = host.connect()
    primary.holdPrompts = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    expect(launchCounts.primary).toBe(1)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'long running task' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const active = primary.prompts[0]!

    await active.client.notify(methods.client.session.update, {
      sessionId: active.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Still working...' },
      } as SessionUpdate,
    })

    // Switch account while the turn runs.
    primary.quotaExceededAccount = 'account-a@example.com'
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    // Must NOT abort or close while the turn runs.
    expect(primary.cancelledSessions).toEqual([])
    expect(primary.closedSessions).toEqual([])
    expect(window.thread(session.id).session.status).toBe('running')
    expect(launchCounts.primary).toBe(1)

    // Once the turn ends, the stale session releases and the shared process stops when idle.
    active.resolve({ stopReason: 'end_turn' })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])

    // The next prompt starts a fresh shared process on account-b.
    primary.holdPrompts = false
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'follow-up on new account' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' &&
              e.markdown.includes('[account-b@example.com] follow-up on new account'),
          ),
    )
    expect(primary.resumedSessions).toHaveLength(1)
    expect(launchCounts.primary).toBe(2)
  })

  it('reattaches on the new account before sending a queued follow-up after a busy turn finishes', async () => {
    const { host, primary, launchCounts } = await startAgentsHost()
    const window = host.connect()
    primary.holdPrompts = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    expect(launchCounts.primary).toBe(1)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'first turn' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const first = primary.prompts[0]!

    // Queue a second prompt while the first turn is still running.
    await window.request('sessions.queue', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'queued follow-up' }],
    })

    // Switch accounts while the first turn is running and mark the old account quota-exhausted.
    primary.quotaExceededAccount = 'account-a@example.com'
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })
    expect(primary.closedSessions).toEqual([])

    // Finish the first turn; the queued follow-up detaches, stops the old shared process, and resumes fresh.
    primary.holdPrompts = false
    first.resolve({ stopReason: 'end_turn' })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' && e.markdown.includes('[account-b@example.com] queued follow-up'),
          ),
    )
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
    expect(primary.resumedSessions).toEqual([
      { sessionId: session.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
    expect(launchCounts.primary).toBe(2)
  })

  it('does not release while awaiting a permission card, and releases once answered and idle', async () => {
    const { host, primary } = await startAgentsHost()
    const window = host.connect()
    primary.askPermissionOnNextPrompt = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'needs permission' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'awaiting_permission')

    // Switch account while the permission card is open.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    expect(primary.closedSessions).toEqual([])
    expect(window.thread(session.id).session.status).toBe('awaiting_permission')

    // Answer the permission card; once the turn completes, the stale connection releases.
    const tool = window.entries(session.id).find((e) => e.kind === 'tool' && e.permission)
    expect(tool && tool.kind === 'tool' && tool.permission).toBeTruthy()
    const requestId = tool!.kind === 'tool' ? tool!.permission!.requestId : ''
    await window.request('permissions.respond', {
      sessionId: session.id,
      requestId,
      optionId: 'allow',
    })

    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
  })

  it('detaches a stale connection on an auth_required session so automatic retry resumes fresh', async () => {
    const { host, primary } = await startAgentsHost()
    const window = host.connect()

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    // The existing connection's account expires and rejects the next prompt with auth_required.
    primary.authRequiredAccount = 'account-a@example.com'
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'retry me on new account' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'auth_required')

    // Re-authenticating with account-b detaches the stale connection and retries on a resumed one.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' &&
              e.markdown.includes('[account-b@example.com] retry me on new account'),
          ),
    )
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
    expect(primary.resumedSessions).toEqual([
      { sessionId: session.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
  })

  it('restarts the shared process when an asynchronous auth/status_update reports an account switch', async () => {
    const { host, primary, launchCounts } = await startAgentsHost()
    const window = host.connect()
    primary.holdPrompts = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    expect(launchCounts.primary).toBe(1)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'capture client' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const active = primary.prompts[0]!
    const { client } = active
    active.resolve({ stopReason: 'end_turn' })
    await window.until(() => window.thread(session.id).session.status === 'ready')

    // Emit an out-of-band auth/status_update notification (triggers fireAccountChanged).
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await client.notify('auth/status_update', primary.authStatus as never)

    await window.until(() => window.thread(session.id).session.status === 'closed')
    primary.holdPrompts = false
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'after status update' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' &&
              e.markdown.includes('[account-b@example.com] after status update'),
          ),
    )
    expect(launchCounts.primary).toBe(2)
  })

  it('skips remote modelHost sessions when the local agent account changes', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'sarto-account-modelhost-'))
    let hooks: AgentSessionHooks | null = null
    const localClosed: string[] = []
    const remoteClosed: string[] = []
    let seq = 0

    const makeConnection = (closed: string[]) =>
      ({
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        newSession: async () => ({ sessionId: `s-${++seq}`, config: [] }),
        resumeSession: async () => ({ config: [] }),
        closeSession: async (id: string) => {
          closed.push(id)
        },
        prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      }) as unknown as AgentConnection

    const localConn = makeConnection(localClosed)
    const remoteConn = makeConnection(remoteClosed)
    const caps = {
      resumeSession: true,
      loadSession: false,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const localRuntime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection: localConn,
    }
    const remoteRuntime = {
      agentId: 'claude-code' as const,
      sarto: false,
      init: { capabilities: caps },
      connection: remoteConn,
    }
    const agents = {
      get hooks() {
        return hooks!
      },
      set hooks(next: AgentSessionHooks) {
        hooks = next
      },
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Claude Code',
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_id: string, config: unknown[]) => config,
      status: () => ({ capabilities: caps, limits: [] }),
      whileOpening: (_id: string, p: Promise<unknown>) => p,
      runtime: () => localRuntime,
      ensureReady: async () => localRuntime,
      signedIn: () => {},
      hasContext: () => false,
      refreshLimits: async () => {},
    } as unknown as AgentManager

    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      remoteClaude: {
        ensureReady: async () => remoteRuntime as never,
        hostName: () => 'Work Mac',
        readModels: async () => null,
      },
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
      settings: () => ({ startModes: {} }) as never,
    })

    try {
      await sessions.load()
      const localSession = await sessions.create({
        agentId: 'claude-code',
        projectPath: '/repo',
      })
      const remoteSession = await sessions.create({
        agentId: 'claude-code',
        projectPath: '/repo',
        modelHostId: 'host-work',
      })
      expect(sessions.summary(localSession.id).status).toBe('ready')
      expect(sessions.summary(remoteSession.id).status).toBe('ready')

      await hooks!.accountChanged('claude-code')

      expect(sessions.summary(localSession.id).status).toBe('closed')
      expect(localClosed).toEqual([localSession.acpSessionId])
      expect(sessions.summary(remoteSession.id).status).toBe('ready')
      expect(remoteClosed).toEqual([])
    } finally {
      sessions.shutdown()
      await sessions.flush()
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})

describe('AgentManager auth lifecycle and refresh regressions', () => {
  function mockSettings(enabled: HostSettings['agents']): HostSettings {
    return {
      ...DEFAULT_SETTINGS,
      locale: 'en',
      initialSetupDone: true,
      agents: enabled,
      addedAgents: [],
      disabledAgents: [],
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      downloadService: false,
    }
  }

  function mockProcessRun(onStop?: () => void) {
    let resolveExit!: (info: ExitInfo) => void
    const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
    let done = false
    const finish = (info: ExitInfo) => {
      if (done) return
      done = true
      resolveExit(info)
    }
    return {
      pid: null,
      startedAt: Date.now(),
      transport: {
        kind: 'messages' as const,
        stream: {
          readable: new ReadableStream(),
          writable: new WritableStream(),
        },
        close: () => {},
      },
      exited,
      get hasExited() {
        return done
      },
      stop: async () => {
        onStop?.()
        finish({ code: 0, signal: null })
        return exited
      },
      kill: async () => finish({ code: null, signal: 'SIGKILL' }),
    }
  }

  async function makeEnvService(root: string, binDir: string) {
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'
    const nodeRuntime = { command: process.execPath, env: {} }
    return {
      platform,
      nodeRuntime,
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: binDir, HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: null }),
      }),
    }
  }

  function mockInit(
    name: string,
    version: string,
    overrides?: {
      authStatus?: boolean
      logout?: boolean
      closeSession?: boolean
      authMethods?: AgentInit['authMethods']
    },
  ): AgentInit {
    return {
      name,
      version,
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: false,
        closeSession: overrides?.closeSession ?? false,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: null,
        logout: overrides?.logout ?? false,
        authStatus: overrides?.authStatus ?? false,
        steering: false,
        mcpHttp: false,
        mcpSse: false,
        mcpStdio: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
      authMethods: overrides?.authMethods ?? [],
      raw: {},
    }
  }

  it('keeps idle process alive across authenticate + readAuthStatus and guards overlapping sign-ins', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-auth-lifecycle-'))
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(codexBin, '#!/bin/sh\n')
    await chmod(codexBin, 0o755)
    const { platform, nodeRuntime, env } = await makeEnvService(root, binDir)

    let capturedHooks: ConnectionHooks | null = null
    const events: string[] = []
    let currentAccount = { kind: 'account' as const, label: 'Plus', email: 'a@example.com' }
    let live = 1
    let authCalls = 0
    let releaseSecondAuth!: () => void
    const secondAuthStarted = new Promise<void>((resolve) => {
      releaseSecondAuth = resolve
    })
    let finishSecondAuth!: () => void

    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async (): Promise<AgentInit> =>
        mockInit('Codex', '0.171.0', {
          logout: true,
          authStatus: true,
          authMethods: [{ id: 'oauth', name: 'Sign in', type: 'agent', args: [], env: {} }],
        }),
      authenticate: async (_methodId: string, options?: { signal?: AbortSignal }) => {
        const call = ++authCalls
        events.push(`auth${call}:start`)
        if (call === 1) {
          await new Promise<void>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            })
          })
          return
        }
        releaseSecondAuth()
        // Emit mid-auth notifications that must NOT fire accountChanged or stop the idle process early.
        currentAccount = { kind: 'account', label: 'Pro', email: 'b@example.com' }
        capturedHooks!.authState!('authenticated')
        capturedHooks!.account(currentAccount)
        await new Promise<void>((resolve) => {
          finishSecondAuth = resolve
        })
        events.push(`auth${call}:end`)
      },
      readAuthStatus: async () => {
        events.push('readAuthStatus:start')
        expect(agents.status('codex').state).toBe('ready')
        capturedHooks!.authState!('authenticated')
        capturedHooks!.account(currentAccount)
        events.push('readAuthStatus:end')
      },
      readLimits: async (): Promise<PlanLimit[]> => {
        events.push('readLimits')
        return []
      },
      logout: async () => {},
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    const driver: ProcessDriver = {
      kind: 'process',
      reads: { limits: true },
      connect: (_transport, ctx) => {
        capturedHooks = ctx.hooks
        return connection
      },
    }

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => mockProcessRun(() => events.push('process:stop')),
      },
      drivers: { 'codex-app-server': driver },
      probeCli: async () => ({ version: '0.171.0' }),
      settings: () => mockSettings({ codex: { enabled: true } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => live,
      agentExited: () => {},
      signedIn: () => events.push('signedIn'),
      accountChanged: async () => {
        events.push('accountChanged')
      },
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.ensureReady('codex')
      // Set restartWhenIdle via an account change while a session is still live, then drop to idle
      // during authenticate: the idle process must NOT be killed before post-auth readAuthStatus runs.
      currentAccount = { kind: 'account', label: 'Plus', email: 'a2@example.com' }
      capturedHooks!.account(currentAccount)
      await vi.waitFor(() => expect(events).toContain('accountChanged'))
      events.length = 0

      const first = agents.authenticate('codex', 'oauth', { device: false, openLink: () => {} })
      await vi.waitFor(() => expect(events).toEqual(['auth1:start']))

      const second = agents.authenticate('codex', 'oauth', { device: false, openLink: () => {} })
      await expect(first).rejects.toThrow()
      await secondAuthStarted

      // Session drops to idle while authenticate is still running; process must stay alive for readAuthStatus.
      live = 0
      agents.sessionsChanged('codex')

      // Even after auth1 aborted, auth2 emitted account/authState updates, and live dropped to 0,
      // neither accountChanged nor process:stop may have fired yet.
      expect(events).not.toContain('accountChanged')
      expect(events).not.toContain('process:stop')

      finishSecondAuth()
      await second

      // readAuthStatus ran while the process was still alive, and accountChanged + process:stop ran after.
      expect(events.indexOf('readAuthStatus:end')).toBeGreaterThan(events.indexOf('auth2:end'))
      expect(events.indexOf('accountChanged')).toBeGreaterThan(events.indexOf('readAuthStatus:end'))
      expect(events.indexOf('process:stop')).toBeGreaterThan(events.indexOf('readAuthStatus:end'))
      expect(events.indexOf('signedIn')).toBeGreaterThan(events.indexOf('accountChanged'))
    } finally {
      await agents.stopAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('skips signedIn and refreshLimits when post-auth readAuthStatus reports unauthenticated', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-auth-still-out-'))
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(codexBin, '#!/bin/sh\n')
    await chmod(codexBin, 0o755)
    const { platform, nodeRuntime, env } = await makeEnvService(root, binDir)

    let capturedHooks: ConnectionHooks | null = null
    let signedInCalls = 0
    let limitsCalls = 0

    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async (): Promise<AgentInit> =>
        mockInit('Codex', '0.171.0', {
          logout: true,
          authStatus: true,
          authMethods: [{ id: 'oauth', name: 'Sign in', type: 'agent', args: [], env: {} }],
        }),
      authenticate: async () => {},
      readAuthStatus: async () => {
        capturedHooks!.authState!('unauthenticated')
      },
      readLimits: async (): Promise<PlanLimit[]> => {
        limitsCalls++
        return []
      },
      logout: async () => {},
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    const driver: ProcessDriver = {
      kind: 'process',
      reads: { limits: true },
      connect: (_transport, ctx) => {
        capturedHooks = ctx.hooks
        return connection
      },
    }

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
      env,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockProcessRun() },
      drivers: { 'codex-app-server': driver },
      probeCli: async () => ({ version: '0.171.0' }),
      settings: () => mockSettings({ codex: { enabled: true } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {
        signedInCalls++
      },
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.ensureReady('codex')
      await agents.authenticate('codex', 'oauth', { device: false, openLink: () => {} })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(agents.status('codex').signIn).toBe('required')
      expect(signedInCalls).toBe(0)
      expect(limitsCalls).toBe(0)
    } finally {
      await agents.stopAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('chains signedIn after accountChanged when authState("authenticated") fires before hooks.account', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-auth-state-signedin-'))
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(codexBin, '#!/bin/sh\n')
    await chmod(codexBin, 0o755)
    const { platform, nodeRuntime, env } = await makeEnvService(root, binDir)

    let capturedHooks: ConnectionHooks | null = null
    const order: string[] = []
    let releaseAccountChanged!: () => void
    let holdAccountChanged = false

    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async (): Promise<AgentInit> =>
        mockInit('Codex', '0.171.0', { logout: true, authStatus: true }),
      authenticate: async () => {},
      logout: async () => {},
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        capturedHooks = ctx.hooks
        return connection
      },
    }

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
      env,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockProcessRun() },
      drivers: { 'codex-app-server': driver },
      probeCli: async () => ({ version: '0.171.0' }),
      settings: () => mockSettings({ codex: { enabled: true } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 1,
      agentExited: () => {},
      signedIn: () => order.push('signedIn'),
      accountChanged: async () => {
        order.push('accountChanged:start')
        if (holdAccountChanged) {
          await new Promise<void>((resolve) => {
            releaseAccountChanged = resolve
          })
        }
        order.push('accountChanged:end')
      },
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.ensureReady('codex')
      capturedHooks!.authState!('unauthenticated')
      await vi.waitFor(() => expect(order).toEqual(['accountChanged:start', 'accountChanged:end']))
      order.length = 0

      holdAccountChanged = true
      // Mirror ACP / Cline order: authState('authenticated') followed immediately by account().
      capturedHooks!.authState!('authenticated')
      capturedHooks!.account({ kind: 'account', label: 'Pro', email: 'after@example.com' })

      await vi.waitFor(() => expect(order).toEqual(['accountChanged:start']))
      releaseAccountChanged()
      await vi.waitFor(() =>
        expect(order).toEqual(['accountChanged:start', 'accountChanged:end', 'signedIn']),
      )
    } finally {
      await agents.stopAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers Claude Code from gateway/api_key back to subscription on forced or afterSignIn refreshAccount', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-claude-recover-'))
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const { platform, nodeRuntime, env } = await makeEnvService(root, binDir)

    let capturedHooks: ConnectionHooks | null = null
    let readLimitsCalls = 0
    const subscriptionLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 18,
      resetsAt: null,
      state: 'ok',
      observedAt: Date.now(),
    }

    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async (): Promise<AgentInit> => mockInit('Claude Code', '2.1.100'),
      authenticate: async () => {},
      readLimits: async (): Promise<PlanLimit[]> => {
        readLimitsCalls++
        capturedHooks!.account({
          kind: 'account',
          label: 'Claude Max',
          email: 'me@example.com',
        })
        return [subscriptionLimit]
      },
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    const driver: HostedDriver = {
      kind: 'hosted',
      reads: { limits: true },
      connect: (ctx) => {
        capturedHooks = ctx.hooks
        return connection
      },
    }

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
      env,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockProcessRun() },
      drivers: { 'claude-sdk': driver },
      detect: async () => ({
        state: 'available',
        adapter: null,
        spec: {
          command: process.execPath,
          args: [],
          env: {},
          shell: false,
          display: { command: 'claude', args: [], env: {} },
        },
      }),
      settings: () => mockSettings({ 'claude-code': { enabled: true } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 1,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.ensureReady('claude-code')
      // Start on a gateway account with no gateway left in settings.json or env.
      capturedHooks!.account({ kind: 'gateway', label: 'Custom model gateway', email: null })

      // Non-forced refresh stays quiet for non-subscription Claude accounts.
      await agents.refreshAccount('claude-code')
      expect(readLimitsCalls).toBe(0)

      // Forced refresh re-reads limits and recovers the subscription account.
      await agents.refreshAccount('claude-code', { force: true })
      expect(readLimitsCalls).toBe(1)
      expect(agents.status('claude-code').account).toEqual({
        kind: 'account',
        label: 'Claude Max',
        email: 'me@example.com',
      })
      expect(agents.status('claude-code').limits).toHaveLength(1)

      // Switching off api_key via afterSignIn (without force) also recovers the subscription account.
      capturedHooks!.account({ kind: 'api_key', label: 'Anthropic API key', email: null })
      await agents.refreshAccount('claude-code', { afterSignIn: true })
      expect(readLimitsCalls).toBe(2)
      expect(agents.status('claude-code').account).toEqual({
        kind: 'account',
        label: 'Claude Max',
        email: 'me@example.com',
      })
    } finally {
      await agents.stopAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('treats refreshAccount({ afterSignIn: true }) without force as forced for Pi and reportsAccount agents', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-after-signin-forced-'))
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const piBin = path.join(binDir, process.platform === 'win32' ? 'pi.cmd' : 'pi')
    await writeFile(piBin, '#!/bin/sh\n')
    await chmod(piBin, 0o755)
    const { platform, nodeRuntime, env } = await makeEnvService(root, binDir)

    let piNewSessions = 0
    const piConnection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      unpromptedSessions: true,
      initialize: async (): Promise<AgentInit> => mockInit('Pi', '0.81.0', { closeSession: true }),
      newSession: async () => {
        piNewSessions++
        return { sessionId: `pi-s-${piNewSessions}`, config: [] }
      },
      removeHidden: async () => {},
      closeSession: async () => {},
      authenticate: async () => {},
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    let claudeHooks: ConnectionHooks | null = null
    let claudeReadLimits = 0
    const claudeConnection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async (): Promise<AgentInit> => mockInit('Claude Code', '2.1.100'),
      authenticate: async () => {},
      readLimits: async (): Promise<PlanLimit[]> => {
        claudeReadLimits++
        claudeHooks!.account({ kind: 'account', label: 'Claude Pro', email: 'u@example.com' })
        return []
      },
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection

    const piDriver: ProcessDriver = {
      kind: 'process',
      connect: () => piConnection,
    }
    const claudeDriver: HostedDriver = {
      kind: 'hosted',
      reads: { limits: true },
      connect: (ctx) => {
        claudeHooks = ctx.hooks
        return claudeConnection
      },
    }

    const agents = new AgentManager({
      catalog: [PI, CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
      env,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockProcessRun() },
      drivers: { 'pi-rpc': piDriver, 'claude-sdk': claudeDriver },
      detect: async (def) => ({
        state: 'available',
        adapter: null,
        spec: {
          command: def.id === 'pi' ? piBin : process.execPath,
          args: [],
          env: {},
          shell: false,
          display: { command: def.id, args: [], env: {} },
        },
      }),
      settings: () => mockSettings({ pi: { enabled: true }, 'claude-code': { enabled: true } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      // Pi: signIn is 'required'; afterSignIn without force must run checkSignIn() and mark signed-in.
      await agents.ensureReady('pi')
      agents.authRequired('pi')
      expect(agents.status('pi').signIn).toBe('required')
      await agents.refreshAccount('pi', { afterSignIn: true })
      expect(piNewSessions).toBe(1)
      expect(agents.status('pi').signIn).toBe('signed-in')

      // reportsAccount (Claude Code): signIn is 'required' without authStatus capability;
      // afterSignIn without force must not early-return before calling readLimits().
      await agents.ensureReady('claude-code')
      claudeHooks!.account({ kind: 'none', label: 'Not signed in', email: null })
      expect(agents.status('claude-code').signIn).toBe('required')
      await agents.refreshAccount('claude-code', { afterSignIn: true })
      expect(claudeReadLimits).toBe(1)
      expect(agents.status('claude-code').signIn).toBe('signed-in')
    } finally {
      await agents.stopAll()
      await rm(root, { recursive: true, force: true })
    }
  })
})
