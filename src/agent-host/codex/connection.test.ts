// The Codex connection against a scripted app-server: the handshake, sessions and the settings
// each turn carries, streaming into the thread, approvals, steering, forks, hidden sessions,
// limits and sign-in.

import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, ProviderBalance } from '@shared/agent-host'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ConfigOption,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import {
  AgentRequestError,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../connection'
import { TextRing } from '../ring'
import { newTurnScope, type MapperEffect } from '../session-updates'
import {
  FAKE_MODELS,
  FakeAppServer,
  FakeRpcError,
  threadResponse,
  turn,
} from '../testing/fake-app-server'
import { CodexConnection, userInputs, type CodexConnectionHooks } from './connection'
import type { DaemonHandoffOptions, DaemonHandoffResult } from './daemon-handoff'
import {
  isSubagentNotification,
  unwrapSubagentNotification,
  wrapSubagentNotification,
} from './subagent-notification'

const SPEC = {
  command: '/opt/codex/bin/codex',
  args: ['app-server'],
  env: { CODEX_MANAGED_BY_NPM: '1' },
  shell: false,
  display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
}

const question = {
  id: 'q',
  header: 'Plan',
  question: 'Which one?',
  isOther: false,
  isSecret: false,
}

const choice = (label: string, description = '') => ({ label, description })

function hooks() {
  const accounts: AgentAccount[] = []
  const balances: ProviderBalance[][] = []
  const codexCredits: Array<'available' | 'unavailable'> = []
  const ignored: string[] = []
  const logs: string[] = []
  const value: CodexConnectionHooks = {
    traffic: () => {},
    account: (account) => accounts.push(account),
    balances: (next) => balances.push(next),
    codexCredits: (state) => codexCredits.push(state),
    ignored: (_id, what) => ignored.push(what),
    log: (_level, message) => logs.push(message),
  }
  return { value, accounts, balances, codexCredits, ignored, logs }
}

async function connect(
  options: {
    run?: (o: ProgramOptions) => Promise<ProgramRun>
    releaseDaemonThread?: (o: DaemonHandoffOptions) => Promise<DaemonHandoffResult>
    env?: Record<string, string | undefined>
    specEnv?: Record<string, string>
  } = {},
) {
  const server = new FakeAppServer()
  server.on('thread/archive', () => ({}))
  server.on('thread/unarchive', (params) => ({
    thread: threadResponse(params.threadId as string).thread,
  }))
  const h = hooks()
  const connection = new CodexConnection(server.transport, h.value, {
    spec: options.specEnv ? { ...SPEC, env: { ...SPEC.env, ...options.specEnv } } : SPEC,
    env: options.env ?? { HOME: '/home' },
    platform: 'darwin',
    ...(options.run ? { run: options.run } : {}),
    ...(options.releaseDaemonThread ? { releaseDaemonThread: options.releaseDaemonThread } : {}),
  })
  const init = await connection.initialize('1.2.3')
  return { server, connection, init, ...h }
}

/** A session's view of its thread: the patches applied, the effects and the requests kept. */
function threadTarget(
  answer: (request: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer> = () =>
    'cancelled',
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'codex',
      projectPath: os.tmpdir(),
      acpSessionId: 'thread-1',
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
  const effects: MapperEffect[] = []
  const requests: { request: PermissionRequest; signal: AbortSignal }[] = []
  const sent: string[] = []
  const approvals: string[] = []
  const sentNow: string[] = []
  const state = { replaying: false }
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: state.replaying,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
      effects.push(...output.effects)
    },
    requestPermission: async (request, signal) => {
      requests.push({ request, signal })
      target.apply(request.output)
      return answer(request)
    },
    send: (text, options) => {
      sent.push(text)
      if (options?.approval) approvals.push(text)
      if (options?.now) sentNow.push(text)
    },
    startMode: () => null,
  }
  return {
    target,
    state,
    effects,
    requests,
    sent,
    approvals,
    sentNow,
    entries: (): ThreadEntry[] => threadEntries(thread),
    entry: (id: string) => thread.byId[id],
    thread: () => thread,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick()
  if (!check()) throw new Error('timed out')
}

const usage = (total: number, input: number, cached: number, output: number) => ({
  totalTokens: total,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 4,
})

describe('the handshake', () => {
  it('opens the experimental API, reads the version and offers codex login in a terminal', async () => {
    const { server, init, accounts } = await connect()
    expect(server.requests[0]).toEqual({
      method: 'initialize',
      params: {
        clientInfo: { name: 'Sarto', title: 'Sarto', version: '1.2.3' },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          optOutNotificationMethods: ['turn/moderationMetadata'],
        },
      },
    })
    expect(server.requests[1]?.method).toBe('initialized')
    expect(init.version).toBe('0.166.0')
    expect(init.capabilities).toMatchObject({
      loadSession: true,
      resumeSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      ownTitles: null,
      logout: true,
      mcpHttp: true,
    })
    expect(init.authMethods.map((m) => [m.id, m.type, m.command, m.args])).toEqual([
      ['chat-gpt', 'terminal', SPEC.command, ['login']],
      ['chat-gpt-device-code', 'terminal', SPEC.command, ['login', '--device-auth']],
      ['api-key', 'terminal', SPEC.command, ['login', '--with-api-key']],
    ])
    await until(() => accounts.length > 0)
    expect(accounts[0]).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'developer@example.com',
    })
    // app-server's own sign-in is never used.
    expect(server.requests.some((r) => r.method.startsWith('account/login'))).toBe(false)
  })

  it('signs out with codex logout, run with the agent environment', async () => {
    const runs: ProgramOptions[] = []
    const { connection, server } = await connect({
      run: async (options) => {
        runs.push(options)
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(64),
          stdout: '',
        }
      },
    })
    await connection.logout()
    expect(runs).toEqual([
      expect.objectContaining({
        program: SPEC.command,
        args: ['logout'],
        env: { HOME: '/home', CODEX_MANAGED_BY_NPM: '1' },
      }),
    ])
    expect(server.requests.some((r) => r.method.startsWith('account/logout'))).toBe(false)
  })
})

describe('context estimates', () => {
  it('estimates enabled skills and the tool catalogs of the thread’s MCP servers', async () => {
    const { server, connection } = await connect()
    server.skills = [
      { name: 'build', description: '构建', path: '/repo/build/SKILL.md', enabled: true },
      { name: 'hidden', description: 'Unused', path: '/repo/hidden/SKILL.md', enabled: false },
    ]
    const connected = { runtimeStatus: 'connected', toolsError: null, authStatus: 'unsupported' }
    server.on('mcpServerStatus/list', ({ cursor }) =>
      cursor === null
        ? {
            nextCursor: 'next',
            data: [
              {
                ...connected,
                name: 'files',
                tools: {
                  mcp__files__read: {
                    name: 'read',
                    description: 'Read a file',
                    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                    _meta: { annotation: 'Only for clients' },
                  },
                },
              },
            ],
          }
        : {
            nextCursor: null,
            data: [
              { ...connected, name: 'empty', tools: {} },
              { ...connected, name: 'disabled', runtimeStatus: 'disabled', tools: {} },
              { ...connected, name: 'offline', toolsError: 'Discovery failed', tools: {} },
            ],
          },
    )
    const { sessionId } = await connection.newSession('/repo')

    expect(await connection.readContextEstimates(sessionId, '/repo')).toEqual({
      skills: [{ name: 'build', tokens: 12 }],
      mcpServers: [
        { name: 'files', tokens: 32 },
        { name: 'empty', tokens: 0 },
        { name: 'offline', tokens: null },
      ],
    })
    expect(server.sent('skills/list').at(-1)).toEqual({ cwds: ['/repo'] })
    expect(server.sent('mcpServerStatus/list')).toEqual([
      { cursor: null, detail: 'toolsAndAuthOnly', threadId: sessionId },
      { cursor: 'next', detail: 'toolsAndAuthOnly', threadId: sessionId },
    ])
    expect(server.sent('turn/start')).toEqual([])
  })

  it('keeps the skill estimate when the thread’s MCP catalog is unavailable', async () => {
    const { server, connection } = await connect()
    server.on('mcpServerStatus/list', () => {
      throw new FakeRpcError(-32002, 'Thread not loaded')
    })
    expect(await connection.readContextEstimates('thread-1', '/repo')).toEqual({
      skills: [],
      mcpServers: null,
    })
    expect(server.sent('mcpServerStatus/list')).toHaveLength(1)
  })
})

describe('sessions', () => {
  it('trusts the folder only once its own settings may load, and turns held servers off', async () => {
    const { server, connection } = await connect()
    const sartoDb = {
      type: 'http' as const,
      name: 'db',
      url: 'http://127.0.0.1:9/servers/db',
      headers: [],
    }
    await connection.newSession('/project', { projectServers: ['db', 'shell'] })
    await connection.newSession('/project', {
      projectTrusted: true,
      projectServers: ['db', 'shell'],
      mcpServers: [sartoDb],
    })
    await connection.resumeSession('thread-7', '/project', { projectTrusted: true })
    const [held, trusted] = server.sent('thread/start')
    expect(held).toMatchObject({
      config: {
        projects: { '/project': { trust_level: 'untrusted' } },
        mcp_servers: { db: { enabled: false }, shell: { enabled: false } },
      },
    })
    expect(trusted).toMatchObject({
      config: {
        projects: { '/project': { trust_level: 'trusted' } },
        // A server colliding with a held project server avoids deep-merging by using a Sarto-suffixed name.
        mcp_servers: {
          'db-sarto': { url: 'http://127.0.0.1:9/servers/db' },
          db: { enabled: false },
          shell: { enabled: false },
        },
      },
    })
    expect(server.sent('thread/resume')[0]).toMatchObject({
      config: { projects: { '/project': { trust_level: 'trusted' } } },
    })
  })

  it('starts a thread with the default mode, the folder untrusted and Sarto’s MCP server', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project', {
      mcpServers: [
        {
          type: 'http',
          name: 'sarto',
          url: 'http://127.0.0.1:9/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer t' }],
          autoAllow: ['set_plan'],
          prompt: 'Plan first.',
        },
      ],
    })
    expect(opened.sessionId).toBe('thread-1')
    expect(server.sent('thread/start')[0]).toEqual({
      cwd: '/project',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
      config: {
        projects: { '/project': { trust_level: 'untrusted' } },
        features: { default_mode_request_user_input: true },
        suppress_unstable_features_warning: true,
        thread_unload_delay_secs: 0,
        mcp_servers: {
          sarto: {
            url: 'http://127.0.0.1:9/mcp',
            http_headers: { Authorization: 'Bearer t' },
            tools: { set_plan: { approval_mode: 'approve' } },
          },
        },
      },
      developerInstructions: 'Plan first.',
      ephemeral: false,
      experimentalRawEvents: false,
    })
    expect(opened.config.map((o) => [o.id, o.category, o.value])).toEqual([
      ['mode', 'mode', 'agent'],
      ['collaboration_mode', 'other', 'default'],
      ['model', 'model', 'gpt-6.1-sol'],
      ['reasoning_effort', 'thought_level', 'medium'],
      ['fast-mode', 'model_config', false],
    ])
    expect(opened.config[0]?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access',
    ])
  })

  describe('models Codex lists while it runs', () => {
    const nova = { ...FAKE_MODELS[1]!, id: 'gpt-6.2-nova', displayName: 'gpt-6.2-nova' }
    const modelOption = (config: ConfigOption[]) => config.find((o) => o.id === 'model')
    const valuesOf = (config: ConfigOption[]) => modelOption(config)?.choices?.map((c) => c.value)

    afterEach(() => {
      vi.useRealTimers()
    })

    it('lists a model added since in a read of the options, and takes a pick of it', async () => {
      const { server, connection } = await connect()
      const listed = [...FAKE_MODELS]
      server.on('model/list', () => ({ data: listed, nextCursor: null }))
      const first = await connection.newSession('/project')
      expect(valuesOf(first.config)).toEqual(['gpt-6.1-sol', 'gpt-5.6-luna'])
      listed.push(nova)
      const read = await connection.newSession('/project', { hidden: 'options' })
      expect(valuesOf(read.config)).toContain('gpt-6.2-nova')
      const picked = await connection.setConfigOption(first.sessionId, 'model', 'gpt-6.2-nova')
      expect(modelOption(picked)?.value).toBe('gpt-6.2-nova')
    })

    it('keeps the models it listed when a read of the options fails', async () => {
      const { server, connection } = await connect()
      const first = await connection.newSession('/project')
      server.on('model/list', () => {
        throw new FakeRpcError(-32603, 'offline')
      })
      const read = await connection.newSession('/project', { hidden: 'options' })
      expect(valuesOf(read.config)).toEqual(valuesOf(first.config))
    })

    it('opens a thread without waiting for the list, and lists the new models after it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const { server, connection } = await connect()
      const first = await connection.newSession('/project')
      let release = () => {}
      const gate = new Promise<void>((resolve) => (release = resolve))
      server.on('model/list', async () => {
        await gate
        return { data: [...FAKE_MODELS, nova], nextCursor: null }
      })
      vi.setSystemTime(Date.now() + 61_000)
      const second = await connection.newSession('/project')
      expect(valuesOf(second.config)).toEqual(valuesOf(first.config))
      expect(server.sent('model/list')).toHaveLength(2)
      release()
      await vi.waitFor(async () => {
        const next = await connection.newSession('/project')
        expect(valuesOf(next.config)).toContain('gpt-6.2-nova')
      })
    })
  })

  it('hands Sarto’s memory over as developer instructions and turns Codex’s own memories off', async () => {
    const { server, connection } = await connect()
    const sarto = {
      type: 'http' as const,
      name: 'sarto',
      url: 'http://127.0.0.1:9/mcp',
      headers: [],
      prompt: 'Plan first.',
    }
    const memory = { text: 'Memory index.' }
    const memoryOff = {
      features: { default_mode_request_user_input: true, memories: false },
      memories: { use_memories: false, generate_memories: false },
    }
    const opened = await connection.newSession('/project', { mcpServers: [sarto], memory })
    await connection.resumeSession('thread-7', '/project', { mcpServers: [sarto], memory })
    await connection.forkSession(opened.sessionId, '/project', { mcpServers: [sarto], memory })
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({
        config: { projects: { '/project': { trust_level: 'untrusted' } }, ...memoryOff },
        developerInstructions: 'Plan first.\n\nMemory index.',
      })
    }
    await connection.newSession('/project', { memory: { text: 'Only memory.' } })
    expect(server.sent('thread/start')[1]).toMatchObject({ developerInstructions: 'Only memory.' })

    await connection.newSession('/project', { mcpServers: [sarto] })
    const without = server.sent('thread/start')[2] as { config: Record<string, unknown> }
    expect(without).toMatchObject({ developerInstructions: 'Plan first.' })
    expect(without.config).toMatchObject({ features: { default_mode_request_user_input: true } })
    expect(without.config.features).not.toHaveProperty('memories')
    expect(without.config).not.toHaveProperty('memories')
    expect(connection.ownInstructions).toBe(true)
  })

  it('turns on the question tool in Default mode without its warning on every thread', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.resumeSession('thread-7', '/project', {})
    await connection.forkSession(opened.sessionId, '/project', {})
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      // The thread's own `features` table replaces the command line's, so the flag rides in it.
      expect(server.sent(method)[0]).toMatchObject({
        config: {
          features: { default_mode_request_user_input: true },
          suppress_unstable_features_warning: true,
        },
      })
    }
  })

  it('has every thread unloaded once Sarto lets go of it, which frees its writer lock', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.resumeSession('thread-7', '/project', {})
    await connection.forkSession(opened.sessionId, '/project', {})
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({ config: { thread_unload_delay_secs: 0 } })
    }
  })

  it('opens a thread it just let go of again once app-server has closed it', async () => {
    const { server, connection } = await connect()
    let refused = false
    server.on('thread/resume', (params) => {
      const threadId = params.threadId as string
      if (refused) return threadResponse(threadId)
      refused = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      // Codex 0.172.0's answer while it still unloads the thread.
      throw new FakeRpcError(
        -32600,
        `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
      )
    })
    await connection.closeSession('thread-7')
    const setup = await connection.resumeSession('thread-7', '/project')
    expect(setup.config.find((o) => o.id === 'model')).toBeDefined()
    expect(server.sent('thread/resume')).toHaveLength(2)
  })

  it('sets the Marketplace’s skill folders on app-server before a thread starts, once while unchanged', async () => {
    const { server, connection } = await connect()
    server.on('skills/extraRoots/set', () => ({}))
    await connection.newSession('/project', { skillRoots: ['/sarto/skills/pdf-1'] })
    await connection.newSession('/project', { skillRoots: ['/sarto/skills/pdf-1'] })
    await connection.newSession('/project', { hidden: 'options' })
    await connection.newSession('/project', { skillRoots: [] })
    expect(server.sent('skills/extraRoots/set')).toEqual([
      { extraRoots: ['/sarto/skills/pdf-1'] },
      { extraRoots: [] },
    ])
    const methods = server.requests.map((request) => request.method)
    expect(methods.indexOf('skills/extraRoots/set')).toBeLessThan(methods.indexOf('thread/start'))
  })

  it('passes the Marketplace’s servers in the thread config, leaving out SSE, which Codex lacks', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project', {
      mcpServers: [
        {
          type: 'stdio',
          name: 'context7',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.6.0'],
          env: [{ name: 'CONTEXT7_API_KEY', value: 'c7-secret' }],
          secret: true,
        },
        {
          type: 'stdio',
          name: 'playwright',
          command: 'npx',
          args: ['-y', '@playwright/mcp@1'],
          env: [],
        },
        {
          type: 'http',
          name: 'github',
          url: 'https://api.githubcopilot.com/mcp/',
          headers: [{ name: 'Authorization', value: 'Bearer ghp_secret' }],
          secret: true,
        },
        { type: 'sse', name: 'notion', url: 'https://mcp.notion.com/sse', headers: [] },
      ],
    })
    const sent = server.sent('thread/start')[0] as { config: Record<string, unknown> }
    expect(sent.config.mcp_servers).toEqual({
      context7: {
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@4.6.0'],
        env: { CONTEXT7_API_KEY: 'c7-secret' },
      },
      playwright: { command: 'npx', args: ['-y', '@playwright/mcp@1'] },
      github: {
        url: 'https://api.githubcopilot.com/mcp/',
        http_headers: { Authorization: 'Bearer ghp_secret' },
      },
    })
    expect(sent).not.toHaveProperty('developerInstructions')
  })

  it('needs a sign-in before a session opens on an install that has none', async () => {
    const { server, connection } = await connect()
    server.on('account/read', () => ({ account: null, requiresOpenaiAuth: true }))
    await expect(connection.newSession('/project')).rejects.toMatchObject({ kind: 'auth_required' })
    expect(server.sent('thread/start')).toEqual([])
  })

  it('takes a thread that was never prompted, which has no rollout, as one Codex lacks', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'no rollout found for thread id thread-9')
    })
    const failure = await connection.resumeSession('thread-9', '/project').catch((e) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect(failure).toMatchObject({ kind: 'agent_error', code: -32002 })
  })

  it('says a thread another Codex program holds is open there, not Codex’s own words', async () => {
    const { server, connection } = await connect()
    // Codex 0.172.0's answer while another process holds the thread's writer lock.
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'thread thread-9 already has an active writer')
    })
    const failure = await connection.resumeSession('thread-9', '/project').catch((e) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    // Not a thread Codex lacks: that would start a new one in its place.
    expect(failure).toMatchObject({ kind: 'agent_error', code: -32600 })
    expect(failure.message).toContain('open in another Codex program')
    expect(failure.message).not.toContain('active writer')
  })

  it('releases an orphaned Codex background server lock and retries thread/resume', async () => {
    const handoffs: DaemonHandoffOptions[] = []
    const { server, connection } = await connect({
      env: { HOME: '/home', CODEX_HOME: '/from-env' },
      specEnv: { CODEX_HOME: '/from-spec' },
      releaseDaemonThread: async (opts) => {
        handoffs.push(opts)
        return 'released'
      },
    })
    let attempts = 0
    server.on('thread/resume', (params) => {
      attempts++
      // First attempt hits the orphan daemon lock; second hits a brief flock drop; third succeeds.
      if (attempts <= 2) {
        throw new FakeRpcError(
          -32600,
          `thread ${String(params.threadId)} already has an active writer`,
        )
      }
      return threadResponse(params.threadId as string)
    })
    const setup = await connection.resumeSession('thread-orphan', '/project')
    expect(setup.config.find((o) => o.id === 'model')).toBeDefined()
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]).toMatchObject({
      threadId: 'thread-orphan',
      appVersion: '1.2.3',
      platform: 'darwin',
    })
    expect(handoffs[0]!.env.CODEX_HOME).toBe('/from-spec')
    expect(attempts).toBe(3)
  })

  it('reports when another active client holds the thread through Codex’s background server', async () => {
    const { server, connection } = await connect({
      releaseDaemonThread: async () => 'held_by_daemon',
    })
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'thread thread-9 already has an active writer')
    })
    const failure = await connection.resumeSession('thread-9', '/project').catch((e) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect(failure).toMatchObject({ kind: 'agent_error', code: -32600 })
    expect(failure.message).toContain('Codex background server')
    expect(server.sent('thread/resume')).toHaveLength(1)
  })

  it('sends the session’s settings with every turn, after a resume as well', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-5.6-luna',
        reasoningEffort: 'low',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
      }),
    )
    const setup = await connection.resumeSession('thread-7', '/project')
    expect(setup.config.find((o) => o.id === 'mode')?.value).toBe('read-only')
    expect(setup.config.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    await connection.setConfigOption('thread-7', 'mode', 'workspace-write')
    await connection.setConfigOption('thread-7', 'model', 'gpt-6.1-sol')
    await connection.setConfigOption('thread-7', 'reasoning_effort', 'high')
    await connection.setConfigOption('thread-7', 'fast-mode', true)
    await connection.setConfigOption('thread-7', 'collaboration_mode', 'plan')
    const { target } = threadTarget()
    connection.register('thread-7', target)
    const prompt = connection.prompt('thread-7', [{ type: 'text', text: 'hi' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toEqual({
      threadId: 'thread-7',
      input: [{ type: 'text', text: 'hi', text_elements: [] }],
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      summary: 'auto',
      model: 'gpt-6.1-sol',
      effort: 'high',
      serviceTier: 'priority',
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'gpt-6.1-sol', reasoning_effort: 'high', developer_instructions: null },
      },
    })
    server.notify('turn/completed', { threadId: 'thread-7', turn: turn('turn-1', 'completed') })
    await prompt
  })

  it('refuses a value Codex does not have', async () => {
    const { connection } = await connect()
    await connection.newSession('/project')
    await expect(connection.setConfigOption('thread-1', 'mode', 'yolo')).rejects.toMatchObject({
      code: -32602,
    })
    await expect(
      connection.setConfigOption('thread-1', 'reasoning_effort', 'ultra'),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('lists the folder’s threads with their names, leaving out subagents', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', () => ({
      data: [
        { ...threadResponse('a').thread, name: 'Fix the build', updatedAt: 1_800_000_000 },
        { ...threadResponse('b').thread, preview: '  Add\n tests ' },
        { ...threadResponse('c').thread, parentThreadId: 'a' },
      ],
      nextCursor: 'next',
    }))
    expect(await connection.listSessions('/project', null)).toEqual({
      sessions: [
        {
          sessionId: 'a',
          title: 'Fix the build',
          updatedAt: '2027-01-15T08:00:00.000Z',
          cwd: '/project',
        },
        {
          sessionId: 'b',
          title: 'Add tests',
          updatedAt: '2027-01-15T08:00:00.000Z',
          cwd: '/project',
        },
      ],
      nextCursor: 'next',
    })
    expect(server.sent('thread/list')[0]).toEqual({
      cwd: '/project',
      cursor: null,
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
    })
  })

  it('unsubscribes on close and deletes for good on delete', async () => {
    const { server, connection, init } = await connect()
    expect(init.capabilities.archiveSession).toBe(true)
    await connection.closeSession('thread-3')
    await connection.deleteSession('thread-3')
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: 'thread-3' }])
    expect(server.sent('thread/delete')).toEqual([{ threadId: 'thread-3' }])
  })

  it('propagates thread/delete errors, retries closing threads, and treats missing rollouts as idempotent (#6240)', async () => {
    const { server, connection } = await connect()

    // Active writer lock must propagate instead of being swallowed.
    server.on('thread/delete', () => {
      throw new FakeRpcError(-32600, 'thread thread-locked already has an active writer')
    })
    await expect(connection.deleteSession('thread-locked')).rejects.toBeInstanceOf(
      AgentRequestError,
    )

    // Missing rollout is treated as idempotent cleanup.
    server.on('thread/delete', () => {
      throw new FakeRpcError(-32600, 'no rollout found for thread id thread-missing')
    })
    await expect(connection.deleteSession('thread-missing')).resolves.toBeUndefined()

    // Transient closing state waits for thread/closed and retries.
    let closingRefused = false
    server.on('thread/delete', (params) => {
      const threadId = params.threadId as string
      if (closingRefused) return {}
      closingRefused = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      throw new FakeRpcError(
        -32600,
        `thread ${threadId} is closing; retry thread/delete after the thread is closed`,
      )
    })
    await expect(connection.deleteSession('thread-closing')).resolves.toBeUndefined()
    expect(
      server
        .sent('thread/delete')
        .filter((params) => (params as { threadId: string }).threadId === 'thread-closing'),
    ).toHaveLength(2)
  })

  it('syncs thread/archive and thread/unarchive with retry, idempotency, error propagation, and unsupported latch (#6240)', async () => {
    const { server, connection } = await connect()

    await connection.archiveSession('thread-a')
    await connection.unarchiveSession('thread-a')
    expect(server.sent('thread/archive')).toEqual([{ threadId: 'thread-a' }])
    expect(server.sent('thread/unarchive')).toEqual([{ threadId: 'thread-a' }])

    // Closing threads are retried until closed.
    let archiveClosing = false
    server.on('thread/archive', (params) => {
      const threadId = params.threadId as string
      if (archiveClosing) return {}
      archiveClosing = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      throw new FakeRpcError(-32600, `thread ${threadId} is closing; retry thread/archive`)
    })
    await expect(connection.archiveSession('thread-b')).resolves.toBeUndefined()
    expect(
      server
        .sent('thread/archive')
        .filter((params) => (params as { threadId: string }).threadId === 'thread-b'),
    ).toHaveLength(2)

    // Already archived / not archived / missing rollouts are idempotent.
    server.on('thread/archive', () => {
      throw new FakeRpcError(-32600, 'thread is already archived')
    })
    await expect(connection.archiveSession('thread-b')).resolves.toBeUndefined()

    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread is not archived')
    })
    await expect(connection.unarchiveSession('thread-b')).resolves.toBeUndefined()

    // Real errors (e.g. active writer lock) propagate to caller.
    server.on('thread/archive', () => {
      throw new FakeRpcError(-32600, 'thread thread-c already has an active writer')
    })
    await expect(connection.archiveSession('thread-c')).rejects.toBeInstanceOf(AgentRequestError)

    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread thread-c already has an active writer')
    })
    await expect(connection.unarchiveSession('thread-c')).rejects.toBeInstanceOf(AgentRequestError)

    // Unsupported RPC methods latch and skip further calls on older Codex builds.
    let archiveUnsupportedCalls = 0
    server.on('thread/archive', () => {
      archiveUnsupportedCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.archiveSession('thread-old-1')).resolves.toBeUndefined()
    await expect(connection.archiveSession('thread-old-2')).resolves.toBeUndefined()
    expect(archiveUnsupportedCalls).toBe(1)

    let unarchiveUnsupportedCalls = 0
    server.on('thread/unarchive', () => {
      unarchiveUnsupportedCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.unarchiveSession('thread-old-1')).resolves.toBeUndefined()
    await expect(connection.unarchiveSession('thread-old-2')).resolves.toBeUndefined()
    expect(unarchiveUnsupportedCalls).toBe(1)
  })

  it('auto-unarchives and retries thread/resume once when Codex reports an archived session (#6369)', async () => {
    const { server, connection } = await connect()

    // 1. thread/resume fails with `session <id> is archived` -> auto thread/unarchive -> retry succeeds.
    let resumeCalls = 0
    server.on('thread/resume', (params) => {
      resumeCalls++
      const threadId = params.threadId as string
      if (resumeCalls === 1) {
        throw new FakeRpcError(
          -32600,
          `session ${threadId} is archived. Run \`codex resume --unarchive ${threadId}\``,
        )
      }
      return threadResponse(threadId)
    })

    await expect(connection.resumeSession('thread-arch-1', '/project')).resolves.toBeDefined()
    expect(resumeCalls).toBe(2)
    expect(server.sent('thread/unarchive')).toEqual([{ threadId: 'thread-arch-1' }])

    // Follow-up prompt works cleanly on the recovered thread.
    const followUp = connection.prompt('thread-arch-1', [{ type: 'text', text: 'continue' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', {
      threadId: 'thread-arch-1',
      turn: turn('turn-1', 'completed'),
    })
    expect((await followUp).stopReason).toBe('end_turn')

    // 2. If thread/unarchive reports `not archived`, still retries thread/resume once cleanly.
    let secondResumeCalls = 0
    server.on('thread/resume', (params) => {
      secondResumeCalls++
      const threadId = params.threadId as string
      if (secondResumeCalls === 1) {
        throw new FakeRpcError(-32600, `thread ${threadId} is archived`)
      }
      return threadResponse(threadId)
    })
    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread is not archived')
    })
    await expect(connection.resumeSession('thread-arch-2', '/project')).resolves.toBeDefined()
    expect(secondResumeCalls).toBe(2)

    // 3. Persistent archived error after one retry stops immediately (no infinite loop).
    let persistentResumeCalls = 0
    let persistentUnarchiveCalls = 0
    server.on('thread/resume', (params) => {
      persistentResumeCalls++
      throw new FakeRpcError(-32600, `session ${String(params.threadId)} is archived`)
    })
    server.on('thread/unarchive', () => {
      persistentUnarchiveCalls++
      return {}
    })
    await expect(connection.resumeSession('thread-arch-3', '/project')).rejects.toThrow(
      /is archived/,
    )
    expect(persistentUnarchiveCalls).toBe(1)
    expect(persistentResumeCalls).toBe(2)

    // 4. Real thread/unarchive failure propagates without retrying thread/resume.
    let failResumeCalls = 0
    server.on('thread/resume', (params) => {
      failResumeCalls++
      throw new FakeRpcError(-32600, `session ${String(params.threadId)} is archived`)
    })
    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread thread-arch-4 already has an active writer')
    })
    await expect(connection.resumeSession('thread-arch-4', '/project')).rejects.toThrow(
      /another Codex program/,
    )
    expect(failResumeCalls).toBe(1)

    // 5. Unsupported thread/unarchive latches and preserves the original archived error.
    let unsupportedUnarchiveCalls = 0
    server.on('thread/unarchive', () => {
      unsupportedUnarchiveCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.resumeSession('thread-arch-5', '/project')).rejects.toThrow(
      /is archived/,
    )
    await expect(connection.resumeSession('thread-arch-6', '/project')).rejects.toThrow(
      /is archived/,
    )
    expect(unsupportedUnarchiveCalls).toBe(1)
  })

  it('syncs model changes via thread/settings/update, honors initialModel on thread/start, and preserves known model on warm resume (#7200)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    expect(server.sent('thread/settings/update')).toHaveLength(0)

    // 1. Switching model immediately pushes thread/settings/update without sending permission policy.
    const switched = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(switched.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    expect(server.sent('thread/settings/update')).toHaveLength(1)
    expect(server.sent('thread/settings/update')[0]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-5.6-luna',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-5.6-luna' },
      },
    })
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('approvalPolicy')
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('sandboxPolicy')

    // 2. Setting the same model again is a no-op and sends no redundant update.
    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(server.sent('thread/settings/update')).toHaveLength(1)

    // 3. Warm resume carries the switched model to thread/resume; cold resume omits model.
    await connection.resumeSession(opened.sessionId, '/project')
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-5.6-luna',
    })
    await connection.resumeSession('thread-cold-unseen', '/project')
    expect(server.sent('thread/resume')[1]).toMatchObject({
      threadId: 'thread-cold-unseen',
    })
    expect(server.sent('thread/resume')[1]).not.toHaveProperty('model')

    // 4. newSession honors explicit initialModel on thread/start.
    await connection.newSession('/project', { initialModel: 'gpt-5.6-luna' })
    expect(server.sent('thread/start').at(-1)).toMatchObject({
      cwd: '/project',
      model: 'gpt-5.6-luna',
    })

    // 5. After cancelling a turn mid-compaction and switching back to gpt-6.1-sol, both
    //    thread/settings/update and the next turn/start use the newly selected model.
    const firstTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    server.notify('item/started', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: { type: 'contextCompaction', id: 'cmp-1' },
    })
    await connection.cancel(opened.sessionId)
    expect(server.sent('turn/interrupt').at(-1)).toEqual({
      threadId: opened.sessionId,
      turnId: 'turn-1',
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'interrupted'),
    })
    expect((await firstTurn).stopReason).toBe('cancelled')

    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(server.sent('thread/settings/update').at(-1)).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-6.1-sol',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.1-sol' },
      },
    })
    const secondTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'continue' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-6.1-sol',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.1-sol' },
      },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await secondTurn
  })

  it('does not deadlock setConfigOption(model) when an approval request blocks thread/settings/update (#7200)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    let releaseApproval!: (answer: PermissionAnswer) => void
    const target = threadTarget()
    target.target.requestPermission = () =>
      new Promise<PermissionAnswer>((resolve) => {
        releaseApproval = resolve
      })
    connection.register(opened.sessionId, target.target)

    let releaseUpdate!: () => void
    server.on(
      'thread/settings/update',
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releaseUpdate = () => resolve({})
        }),
    )

    const approvalPromise = server.request('item/commandExecution/requestApproval', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      itemId: 'cmd-1',
      command: 'echo hi',
      cwd: '/project',
    })
    await until(() => typeof releaseApproval === 'function')

    const updated = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(updated.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    await until(() => server.sent('thread/settings/update').length === 1)

    releaseUpdate()
    releaseApproval({ optionId: 'allow_once' })
    await approvalPromise
  })
})

describe('a turn', () => {
  it('streams messages, thoughts, a command and an edit, and ends with the turn’s tokens', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    const at = { threadId: 'thread-1', turnId: 'turn-1' }
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    server.notify('item/started', { ...at, item: { type: 'userMessage', id: 'u1', content: [] } })
    server.notify('item/started', {
      ...at,
      item: { type: 'reasoning', id: 'rs_1', summary: [], content: [] },
    })
    server.notify('item/reasoning/summaryPartAdded', { ...at, itemId: 'rs_1', summaryIndex: 0 })
    server.notify('item/reasoning/summaryTextDelta', {
      ...at,
      itemId: 'rs_1',
      summaryIndex: 0,
      delta: '**Look**',
    })
    server.notify('item/reasoning/summaryPartAdded', { ...at, itemId: 'rs_1', summaryIndex: 1 })
    server.notify('item/reasoning/summaryTextDelta', {
      ...at,
      itemId: 'rs_1',
      summaryIndex: 1,
      delta: 'Then act',
    })
    server.notify('item/completed', {
      ...at,
      item: { type: 'reasoning', id: 'rs_1', summary: ['**Look**', 'Then act'], content: [] },
    })
    server.notify('item/started', {
      ...at,
      item: { type: 'agentMessage', id: 'msg_1', text: '', phase: 'commentary' },
    })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'msg_1', delta: 'Running ' })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'msg_1', delta: 'it' })
    const command = {
      type: 'commandExecution',
      id: 'exec-1',
      command: "/bin/zsh -lc 'ls -la'",
      cwd: '/project',
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'ls -la' }],
      aggregatedOutput: null,
      exitCode: null,
    }
    server.notify('item/started', { ...at, item: command })
    server.notify('item/commandExecution/outputDelta', { ...at, itemId: 'exec-1', delta: 'a\r\n' })
    server.notify('item/completed', {
      ...at,
      item: { ...command, status: 'completed', aggregatedOutput: 'a\nb\n', exitCode: 0 },
    })
    server.notify('item/completed', {
      ...at,
      item: {
        type: 'fileChange',
        id: 'patch-1',
        status: 'completed',
        changes: [
          {
            path: '/project/a.ts',
            kind: { type: 'update', move_path: null },
            diff: '@@ -1,2 +1,2 @@\n x\n-old\n+new\n',
          },
          { path: '/project/b.ts', kind: { type: 'add' }, diff: 'hello\n' },
        ],
      },
    })
    server.notify('thread/tokenUsage/updated', {
      ...at,
      tokenUsage: {
        total: usage(120, 100, 40, 20),
        last: usage(120, 100, 40, 20),
        modelContextWindow: 400_000,
      },
    })
    server.notify('thread/tokenUsage/updated', {
      ...at,
      tokenUsage: {
        total: usage(250, 210, 140, 40),
        last: usage(130, 110, 100, 20),
        modelContextWindow: 400_000,
      },
    })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    const result = await prompt
    expect(result).toEqual({
      stopReason: 'end_turn',
      tokens: { total: 250, input: 70, output: 40, thought: 8, cacheRead: 140, cacheWrite: 0 },
      models: [
        {
          model: 'gpt-6.1-sol',
          tokens: { total: 250, input: 70, output: 40, thought: 8, cacheRead: 140, cacheWrite: 0 },
        },
      ],
    })
    const entries = t.entries()
    // The host adds the user's own entry.
    expect(entries.map((e) => e.id)).toEqual([
      'm:rs_1',
      'm:rs_1#part1',
      'm:msg_1',
      't:exec-1',
      't:patch-1',
    ])
    expect(t.entry('m:rs_1')).toMatchObject({
      kind: 'thought',
      markdown: '**Look**',
      streaming: false,
    })
    expect(t.entry('m:rs_1#part1')).toMatchObject({
      kind: 'thought',
      markdown: 'Then act',
      streaming: false,
    })
    expect(t.entry('m:msg_1')).toMatchObject({
      kind: 'agent',
      markdown: 'Running it',
      streaming: true,
    })
    expect(t.entry('t:exec-1')).toMatchObject({
      toolKind: 'execute',
      title: 'ls -la',
      rawInput: 'ls -la',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '```\na\nb\n```' }],
    })
    expect(t.entry('t:patch-1')).toMatchObject({
      toolKind: 'edit',
      status: 'completed',
      content: [
        { type: 'diff', path: '/project/a.ts', oldText: 'x\nold', newText: 'x\nnew' },
        { type: 'diff', path: '/project/b.ts', oldText: null, newText: 'hello\n' },
      ],
    })
    expect(t.thread().session.usage).toMatchObject({ used: 130, size: 400_000 })
    expect(t.effects.filter((e) => e.kind === 'request')).toHaveLength(2)
    expect(
      t.effects.filter((e) => e.kind === 'tool').map((e) => e.kind === 'tool' && e.phase),
    ).toEqual(['started', 'ended', 'started', 'ended'])
  })

  it('fails a turn Codex failed, with what it said, and asks for a sign-in on an expired one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const failed = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('error', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      willRetry: false,
      error: {
        message: 'Quota exceeded',
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: null,
      },
    })
    server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-1', 'failed', {
        message: 'Quota exceeded',
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: 'Upgrade',
      }),
    })
    await expect(failed).rejects.toMatchObject({
      kind: 'agent_error',
      message: 'Upgrade',
      data: { codexErrorInfo: 'usageLimitExceeded', message: 'Quota exceeded' },
    })
    const expired = connection.prompt('thread-1', [{ type: 'text', text: 'again' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-2', 'failed', {
        message: 'Unauthorized',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
        additionalDetails: null,
      }),
    })
    await expect(expired).rejects.toMatchObject({ kind: 'auth_required' })
  })

  it('interrupts the running turn, even one stopped before its id came', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let release!: () => void
    server.on('turn/start', async () => {
      await new Promise<void>((resolve) => (release = resolve))
      return { turn: turn('turn-9') }
    })
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    await connection.cancel('thread-1')
    expect(server.sent('turn/interrupt')).toEqual([])
    release()
    await until(() => server.sent('turn/interrupt').length === 1)
    expect(server.sent('turn/interrupt')[0]).toEqual({ threadId: 'thread-1', turnId: 'turn-9' })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-9', 'interrupted') })
    expect((await prompt).stopReason).toBe('cancelled')
  })

  it('aborts before sending turn/start or review/start when cancelled during listModels or thread/settings/update (#6426)', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')

    // 1. Cancel prompt() while listModels() is paused (re-opened by account/updated).
    let releaseModels: (() => void) | null = null
    let modelsStarted!: () => void
    const modelsEntered = new Promise<void>((resolve) => {
      modelsStarted = resolve
    })
    server.on('model/list', async () => {
      modelsStarted()
      await new Promise<void>((resolve) => {
        releaseModels = resolve
      })
      return { data: FAKE_MODELS, nextCursor: null }
    })
    server.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await modelsEntered

    const cancelledPrompt = connection.prompt('thread-1', [{ type: 'text', text: 'do not send' }])
    await tick()
    await connection.cancel('thread-1')
    await connection.cancel('thread-1') // Repeated Stop is idempotent.
    releaseModels!()
    expect((await cancelledPrompt).stopReason).toBe('cancelled')
    expect(server.sent('turn/start')).toHaveLength(0)
    expect(server.sent('turn/interrupt')).toHaveLength(0)

    // 2. Cancel /review while listModels() is paused -> 0 thread/settings/update and 0 review/start.
    let releaseReviewModels: (() => void) | null = null
    let reviewModelsStarted!: () => void
    const reviewModelsEntered = new Promise<void>((resolve) => {
      reviewModelsStarted = resolve
    })
    server.on('model/list', async () => {
      reviewModelsStarted()
      await new Promise<void>((resolve) => {
        releaseReviewModels = resolve
      })
      return { data: FAKE_MODELS, nextCursor: null }
    })
    server.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await reviewModelsEntered

    const cancelledReview1 = connection.prompt('thread-1', [{ type: 'text', text: '/review' }])
    await tick()
    await connection.cancel('thread-1')
    releaseReviewModels!()
    expect((await cancelledReview1).stopReason).toBe('cancelled')
    expect(server.sent('thread/settings/update')).toHaveLength(0)
    expect(server.sent('review/start')).toHaveLength(0)

    // 3. Cancel /review while thread/settings/update is paused -> 0 review/start.
    server.on('model/list', () => ({ data: FAKE_MODELS, nextCursor: null }))
    let releaseSettings!: () => void
    server.on('thread/settings/update', async () => {
      await new Promise<void>((resolve) => {
        releaseSettings = resolve
      })
      return {}
    })
    const cancelledReview2 = connection.prompt('thread-1', [{ type: 'text', text: '/review' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    await connection.cancel('thread-1')
    releaseSettings()
    expect((await cancelledReview2).stopReason).toBe('cancelled')
    expect(server.sent('review/start')).toHaveLength(0)
    expect(server.sent('turn/interrupt')).toHaveLength(0)

    // 4. Subsequent prompt works cleanly on the same thread.
    const nextTurn = connection.prompt('thread-1', [{ type: 'text', text: 'carry on' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    expect((await nextTurn).stopReason).toBe('end_turn')
  })

  it('deduplicates deferred turn/interrupt across turn/started and turn/start, handles rejection without unhandledRejection, and keeps session usable (#6426)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const { server, connection, logs } = await connect()
      await connection.newSession('/project')

      // 1. turn/started arrives BEFORE turn/start response -> turn/interrupt fires at most once.
      let releaseStart1!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart1 = resolve
        })
        return { turn: turn('turn-10') }
      })
      const p1 = connection.prompt('thread-1', [{ type: 'text', text: 'one' }])
      await until(() => server.sent('turn/start').length === 1)
      await connection.cancel('thread-1')
      server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-10') })
      await until(() => server.sent('turn/interrupt').length === 1)
      await connection.cancel('thread-1') // Repeated Stop after turnId arrived stays deduplicated.
      releaseStart1()
      await tick()
      expect(server.sent('turn/interrupt')).toHaveLength(1)
      server.notify('turn/completed', {
        threadId: 'thread-1',
        turn: turn('turn-10', 'interrupted'),
      })
      expect((await p1).stopReason).toBe('cancelled')

      // 2. turn/start response arrives BEFORE turn/started AND turn/interrupt rejects with a real error.
      let releaseStart2!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart2 = resolve
        })
        return { turn: turn('turn-11') }
      })
      server.on('turn/interrupt', () => {
        throw new FakeRpcError(-32600, 'interrupt rpc failure')
      })

      const p2 = connection.prompt('thread-1', [{ type: 'text', text: 'two' }])
      await until(() => server.sent('turn/start').length === 2)
      await connection.cancel('thread-1')
      releaseStart2()
      expect((await p2).stopReason).toBe('cancelled')
      await tick()
      expect(server.sent('turn/interrupt')).toHaveLength(2)
      expect(logs.some((line) => line.includes('deferred turn/interrupt failed'))).toBe(true)

      // 3. Session remains usable immediately, and late turn/started + turn/completed for turn-11
      //    do not corrupt the next turn while its turnId is still pending.
      let releaseStart3!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart3 = resolve
        })
        return { turn: turn('turn-12') }
      })
      const p3 = connection.prompt('thread-1', [{ type: 'text', text: 'three' }])
      await until(() => server.sent('turn/start').length === 3)
      // Stale notifications from abandoned turn-11 arrive while turn-12 has not returned its id yet.
      server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-11') })
      server.notify('turn/completed', {
        threadId: 'thread-1',
        turn: turn('turn-11', 'interrupted'),
      })
      await tick()
      releaseStart3()
      await tick()
      server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-12', 'completed') })
      const res3 = await p3
      expect(res3.stopReason).toBe('end_turn')
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects the turn of a connection that closed', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.close()
    await expect(prompt).rejects.toMatchObject({ kind: 'closed' })
    expect(connection.isClosed).toBe(true)
  })
})

describe('steering', () => {
  it('sends into the running turn by its id, and leaves the message without one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'early' }])).toBe(
      'promptRequired',
    )
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    await tick()
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'also' }])).toBe('injected')
    expect(server.sent('turn/steer')).toEqual([
      {
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'also', text_elements: [] }],
        expectedTurnId: 'turn-1',
      },
    ])
    // The turn ended on Codex's side before Sarto heard of it.
    server.on('turn/steer', () => {
      throw new FakeRpcError(-32600, 'no active turn to steer')
    })
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'late' }])).toBe(
      'promptRequired',
    )
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await prompt
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'after' }])).toBe(
      'promptRequired',
    )
  })
})

describe('history from an earlier agent', () => {
  it('appends it to the thread as Responses API messages', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    server.on('thread/inject_items', () => ({}))
    const injected = await connection.injectHistory('thread-1', [
      { role: 'user', text: 'Turn 1, the user' },
      { role: 'assistant', text: 'Turn 1, Claude Code' },
    ])
    expect(injected).toBe(true)
    expect(server.sent('thread/inject_items')).toEqual([
      {
        threadId: 'thread-1',
        items: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Turn 1, the user' }],
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Turn 1, Claude Code' }],
          },
        ],
      },
    ])
  })

  it('answers false on a Codex without it, so the history goes with the prompt', async () => {
    const { connection } = await connect()
    await connection.newSession('/project')
    expect(await connection.injectHistory('thread-1', [{ role: 'user', text: 'x' }])).toBe(false)
  })
})

describe('approvals', () => {
  it('asks with the decisions the request lists, and sends the one picked', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({
      optionId: request.options.find((o) => o.kind === 'allow_always')!.id,
    }))
    connection.register('thread-1', t.target)
    const { answer } = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-1',
      reason: 'Write a file',
      command: "/bin/zsh -lc 'touch a'",
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'touch a' }],
      availableDecisions: [
        'accept',
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } },
        'cancel',
      ],
    })
    expect(await answer).toEqual({
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } },
    })
    const request = t.requests[0]!.request
    expect(request.toolEntryId).toBe('t:exec-1')
    expect(request.options).toEqual([
      { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      {
        id: 'accept_execpolicy_amendment',
        name: 'Always allow `touch`',
        kind: 'allow_always',
      },
      { id: 'cancel', name: 'Deny, and say what to do instead', kind: 'reject_once' },
    ])
    expect(t.entry('t:exec-1')).toMatchObject({
      toolKind: 'execute',
      rawInput: 'touch a',
      status: 'pending',
      description: 'Write a file',
    })
  })

  it('offers the usual decisions when the request lists none, and cancels an unanswered one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => 'cancelled')
    connection.register('thread-1', t.target)
    const { answer } = server.request('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'patch-1',
    })
    expect(await answer).toEqual({ decision: 'cancel' })
    expect(t.requests[0]!.request.options.map((o) => [o.id, o.kind])).toEqual([
      ['allow_once', 'allow_once'],
      ['allow_for_session', 'allow_always'],
      ['cancel', 'reject_once'],
      ['decline', 'reject_once'],
    ])
    expect(t.entry('t:patch-1')).toMatchObject({ toolKind: 'edit' })
  })

  it('withdraws a request app-server resolved elsewhere', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(
      (request) =>
        new Promise<PermissionAnswer>((_, reject) => {
          const { signal } = t.requests.find((r) => r.request === request)!
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    connection.register('thread-1', t.target)
    const { id } = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-1',
      command: 'ls',
    })
    await until(() => t.requests.length === 1)
    server.notify('serverRequest/resolved', { threadId: 'thread-1', requestId: id })
    await until(() => t.requests[0]!.signal.aborted)
  })

  it('never approves for a session Sarto does not have', async () => {
    const { server } = await connect()
    const { answer } = server.request('item/commandExecution/requestApproval', {
      threadId: 'elsewhere',
      turnId: 'turn-1',
      itemId: 'exec-1',
    })
    expect(await answer).toEqual({ decision: 'decline' })
  })

  it('asks a question with choices and Something else', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({ optionId: request.options[1]!.id }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [{ ...question, options: [choice('A'), choice('B', 'The second way')] }],
    })
    expect(await asked.answer).toEqual({ answers: { q: { answers: ['B'] } } })
    expect(t.requests[0]!.request.options).toEqual([
      { id: 'answer:0', name: 'A', kind: 'allow_once' },
      { id: 'answer:1', name: 'B', kind: 'allow_once', description: 'The second way' },
      { id: 'other', name: 'Something else…', kind: 'reject_once' },
    ])
    expect(t.entry('t:ask-1')).toMatchObject({
      toolKind: 'other',
      title: 'Plan',
      question: 'Which one?',
    })
  })

  it('asks every question of one ask in one request and answers them together', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({
      answers: [
        { question: 0, choices: [1] },
        { question: 2, choices: [], text: 'Because' },
      ],
    }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, options: [choice('A'), choice('B')] },
        {
          ...question,
          id: 'r',
          header: 'Reply',
          question: 'Which reply?',
          isOther: true,
          options: [choice('X')],
        },
        { ...question, id: 'why', header: 'Why', question: 'Why?', options: null },
      ],
    })
    expect(await asked.answer).toEqual({
      answers: { q: { answers: ['B'] }, why: { answers: ['Because'] } },
    })
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]!.request.questions?.map((q) => [q.question, q.allowsText])).toEqual([
      ['Which one?', false],
      ['Which reply?', true],
      ['Why?', true],
    ])
    expect(t.entry('t:ask-1')).toMatchObject({ title: 'Plan', question: 'Which one?' })
  })

  it('answers none when every question was skipped or the ask was cancelled', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let reply: PermissionAnswer = { answers: [] }
    const t = threadTarget(() => reply)
    connection.register('thread-1', t.target)
    const ask = (itemId: string) =>
      server.request('item/tool/requestUserInput', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId,
        questions: [
          { ...question, options: [choice('A'), choice('B')] },
          { ...question, id: 'r', options: null },
        ],
      })
    expect(await ask('ask-1').answer).toEqual({ answers: {} })
    reply = 'cancelled'
    expect(await ask('ask-2').answer).toEqual({ answers: {} })
  })

  it('answers the first question alone to a client that sends an option id', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ optionId: 'answer:0' }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, options: [choice('A'), choice('B')] },
        { ...question, id: 'r', options: [choice('X')] },
      ],
    })
    expect(await asked.answer).toEqual({ answers: { q: { answers: ['A'] } } })
  })

  it('gives Codex a secret answer without it reaching a log or the thread', async () => {
    const { server, connection, logs, ignored } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [], text: 'hunter2' }] }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, id: 'token', question: 'Your token?', isSecret: true, options: null },
      ],
    })
    expect(await asked.answer).toEqual({ answers: { token: { answers: ['hunter2'] } } })
    expect(t.requests[0]!.request.questions).toEqual([
      expect.objectContaining({ allowsText: true, secret: true, options: [] }),
    ])
    const kept = JSON.stringify([logs, ignored, t.entry('t:ask-1')])
    expect(kept).not.toContain('hunter2')
  })

  it('asks nothing when the ask holds no question', async () => {
    const { server, connection, ignored } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [],
    })
    expect(await asked.answer).toEqual({ answers: {} })
    expect(t.requests).toHaveLength(0)
    expect(ignored).toHaveLength(1)
  })

  it('grants more permissions for the turn, never through a routine’s scope', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({ optionId: request.options[0]!.id }))
    connection.register('thread-1', t.target)
    const permissions = { network: { enabled: true } }
    const { answer } = server.request('item/permissions/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'perm-1',
      cwd: '/project',
      reason: null,
      permissions,
    })
    expect(await answer).toEqual({ permissions, scope: 'turn' })
    expect(t.entry('t:perm-1')).toMatchObject({ toolKind: 'other' })
  })

  it('sends a mode chosen mid-turn and lets full access answer the tool approvals once', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')
    const t = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', t.target)

    const runningTurn = connection.prompt('thread-1', [{ type: 'text', text: 'edit files' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })

    await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    expect(server.sent('thread/settings/update').at(-1)).toMatchObject({
      threadId: 'thread-1',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })

    const cmd = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-auto',
      command: "/bin/zsh -lc 'echo ok > a.txt'",
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'echo ok > a.txt' }],
    })
    expect(await cmd.answer).toEqual({ decision: 'accept' })

    const patch = server.request('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'patch-auto',
    })
    expect(await patch.answer).toEqual({ decision: 'accept' })

    // Granted for the turn only, so nothing outlasts the mode.
    const permissions = { network: { enabled: true } }
    const perm = server.request('item/permissions/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'perm-auto',
      cwd: '/project',
      reason: null,
      permissions,
    })
    expect(await perm.answer).toEqual({ permissions, scope: 'turn' })
    expect(t.entry('t:perm-auto')).toMatchObject({ status: 'completed' })
    expect(t.requests).toHaveLength(0)

    // A question is still the user's to answer.
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-keep',
      questions: [{ ...question, options: [choice('A'), choice('B')] }],
    })
    await until(() => t.requests.length === 1)
    expect(await asked.answer).toEqual({ answers: {} })

    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await runningTurn
  })

  it("sends full access to Codex's subagents, whose approvals it answers", async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')

    const parentTarget = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', parentTarget.target)
    server.notify('thread/started', {
      thread: { ...threadResponse('sub-1').thread, parentThreadId: 'thread-1' },
    })
    const subTarget = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('sub-1', subTarget.target)

    await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    expect(
      server
        .sent('thread/settings/update')
        .some(
          (params) =>
            params.threadId === 'sub-1' &&
            params.approvalPolicy === 'never' &&
            (params.sandboxPolicy as { type?: string } | undefined)?.type === 'dangerFullAccess',
        ),
    ).toBe(true)

    const allowed = server.request('item/commandExecution/requestApproval', {
      threadId: 'sub-1',
      turnId: 'sub-turn-1',
      itemId: 'sub-exec-1',
      command: 'echo hi',
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'echo hi' }],
    })
    expect(await allowed.answer).toEqual({ decision: 'accept' })
    expect(subTarget.requests).toHaveLength(0)
  })

  it('does not wait for the mode update while an approval holds app-server', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')

    let resolveApproval!: (answer: PermissionAnswer) => void
    const t = threadTarget(
      () =>
        new Promise<PermissionAnswer>((resolve) => {
          resolveApproval = resolve
        }),
    )
    connection.register('thread-1', t.target)

    let releaseUpdate!: () => void
    server.on(
      'thread/settings/update',
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releaseUpdate = () => resolve({})
        }),
    )

    const pending = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-blocked',
      command: 'touch x',
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'touch x' }],
    })
    await until(() => t.requests.length === 1)

    const next = await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    expect(next.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    resolveApproval({ optionId: 'allow_once' })
    expect(await pending.answer).toEqual({ decision: 'accept' })
    await until(() => typeof releaseUpdate === 'function')
    releaseUpdate()
  })

  it('serializes and coalesces rapid mode switches per root thread without stale subagent sends', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    server.notify('thread/started', {
      thread: { ...threadResponse('sub-1').thread, parentThreadId: 'thread-1' },
    })

    const sentUpdates: Array<{ threadId: string; policy: unknown }> = []
    let releaseFirst: (() => void) | null = null
    let inFlight = 0
    let maxConcurrent = 0
    server.on('thread/settings/update', async (params) => {
      const p = params as { threadId: string; sandboxPolicy?: { type?: string } }
      inFlight++
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      sentUpdates.push({ threadId: p.threadId, policy: p.sandboxPolicy?.type })
      if (sentUpdates.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
      inFlight--
      return {}
    })

    const first = connection.setConfigOption('thread-1', 'mode', 'read-only')
    await until(() => releaseFirst !== null)
    const second = connection.setConfigOption('thread-1', 'mode', 'workspace-write')
    const third = connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    releaseFirst!()
    await Promise.all([first, second, third])

    expect(maxConcurrent).toBe(1)
    // First root call sent read-only, skipped stale sub-1 read-only, coalesced workspace-write,
    // then synced both root and sub-1 to agent-full-access.
    expect(sentUpdates).toEqual([
      { threadId: 'thread-1', policy: 'readOnly' },
      { threadId: 'thread-1', policy: 'dangerFullAccess' },
      { threadId: 'sub-1', policy: 'dangerFullAccess' },
    ])
  })
})

describe('a question Codex asks without waiting', () => {
  const asyncMessage = (id: string, questions: unknown) => ({
    type: 'agentMessage',
    id,
    text: 'Which one?',
    phase: 'final_answer',
    delivery: 'async',
    questions,
  })
  const at = { threadId: 'thread-1', turnId: 'turn-1' }

  it('asks it in the question card and answers it into the running turn', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [1] }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_1', [{ title: 'Which one?', options: ['A', 'B'] }]),
    })
    await until(() => t.sent.length > 0)
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]!.request).toMatchObject({
      toolEntryId: 't:call_1',
      nonBlocking: true,
      questions: [
        {
          question: 'Which one?',
          multiSelect: false,
          allowsText: true,
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
    })
    expect(t.entry('t:call_1')).toMatchObject({
      kind: 'tool',
      status: 'completed',
      question: 'Which one?',
    })
    expect(t.entries().some((entry) => entry.kind === 'agent')).toBe(false)
    expect(t.sentNow).toEqual(t.approvals)
    expect(t.sent).toEqual([
      '<send_user_message_question_reply>\n' +
        '[{"questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",0]","question":"Which one?","answer":"B"}]\n' +
        '</send_user_message_question_reply>',
    ])
  })

  it('sends the words the user wrote for a question without choices', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [], text: 'Soon' }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_2', [{ title: 'When?', options: null }]),
    })
    await until(() => t.sent.length > 0)
    expect(t.requests[0]!.request.questions?.[0]).toMatchObject({ options: [], allowsText: true })
    expect(JSON.parse(t.sent[0]!.split('\n')[1]!)).toEqual([
      {
        questionItemId: '["request_user_input_async","call_2",0]',
        question: 'When?',
        answer: 'Soon',
      },
    ])
  })

  it('answers only the questions the user answered', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 1, choices: [0] }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_3', [
        { title: 'First?', options: ['x'] },
        { title: 'Second?', options: ['y', 'z'] },
      ]),
    })
    await until(() => t.sent.length > 0)
    expect(JSON.parse(t.sent[0]!.split('\n')[1]!)).toEqual([
      {
        questionItemId: '["request_user_input_async","call_3",1]',
        question: 'Second?',
        answer: 'y',
      },
    ])
  })

  it('asks once for an item that starts and completes, and sends nothing when skipped', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => 'cancelled')
    connection.register('thread-1', t.target)
    const item = asyncMessage('call_4', [{ title: 'Which one?', options: ['A'] }])
    server.notify('item/started', { ...at, item })
    server.notify('item/completed', { ...at, item })
    await until(() => t.requests.length > 0)
    await tick()
    expect(t.requests).toHaveLength(1)
    expect(t.sent).toEqual([])
  })

  it('shows an asynchronous message with no question as a message', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    server.notify('item/completed', { ...at, item: asyncMessage('call_5', null) })
    await tick()
    expect(t.requests).toHaveLength(0)
    expect(t.entries().find((entry) => entry.kind === 'agent')).toMatchObject({
      markdown: 'Which one?',
    })
  })
})

describe('a plan', () => {
  /** A turn in plan mode that proposes `markdown`, ending normally. */
  async function planTurn(
    answer: (request: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>,
  ) {
    const c = await connect()
    await c.connection.newSession('/project')
    await c.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t = threadTarget(answer)
    c.connection.register('thread-1', t.target)
    const prompt = c.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c.server.sent('turn/start').length === 1)
    const at = { threadId: 'thread-1', turnId: 'turn-1' }
    c.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c.server.notify('item/started', { ...at, item: { type: 'plan', id: 'plan-1', text: '' } })
    c.server.notify('item/plan/delta', { ...at, itemId: 'plan-1', delta: '# Plan\n' })
    c.server.notify('item/plan/delta', { ...at, itemId: 'plan-1', delta: '1. Edit' })
    c.server.notify('item/completed', {
      ...at,
      item: { type: 'plan', id: 'plan-1', text: '# Plan\n1. Edit\n' },
    })
    c.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    expect(await prompt).toMatchObject({ stopReason: 'end_turn' })
    return { ...c, t }
  }

  it('shows the plan as a plan to approve, and asks once the turn has ended', async () => {
    const { t } = await planTurn(() => 'cancelled')
    await until(() => t.requests.length === 1)
    expect(t.entry('t:plan-1')).toMatchObject({
      kind: 'tool',
      title: 'Plan',
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '# Plan\n1. Edit\n' }],
      planVersion: 1,
    })
    expect(t.entries().some((entry) => entry.kind === 'agent')).toBe(false)
    const { request } = t.requests[0]!
    expect(request).toMatchObject({ toolEntryId: 't:plan-1', plan: '# Plan\n1. Edit\n' })
    expect(request.options).toEqual([
      {
        id: 'implement',
        name: 'Yes, implement this plan',
        description: 'Leaves Plan mode; Codex keeps its permission mode, Auto review',
        kind: 'allow_once',
        preferred: true,
      },
      { id: 'keep_planning', name: 'No, keep planning', kind: 'reject_once', note: true },
    ])
    expect(t.sent).toEqual([])
  })

  it('implements the plan in default mode, in a turn of its own', async () => {
    const { t, connection, server } = await planTurn(() => ({ optionId: 'implement' }))
    await until(() => t.sent.length === 1)
    expect(t.sent).toEqual(['Implement the plan.'])
    expect(t.approvals).toEqual(['Implement the plan.'])
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: t.sent[0]! }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      input: [{ type: 'text', text: 'Implement the plan.', text_elements: [] }],
      collaborationMode: { mode: 'default' },
    })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-2', 'completed') })
    await prompt
  })

  it('keeps planning with the note as the next message, or waits for one', async () => {
    const withNote = await planTurn(() => ({ optionId: 'keep_planning', note: 'Add tests' }))
    await until(() => withNote.t.sent.length === 1)
    expect(withNote.t.sent).toEqual(['Add tests'])
    expect(withNote.t.approvals).toEqual([])
    const prompt = withNote.connection.prompt('thread-1', [{ type: 'text', text: 'Add tests' }])
    await until(() => withNote.server.sent('turn/start').length === 2)
    expect(withNote.server.sent('turn/start')[1]).toMatchObject({
      collaborationMode: { mode: 'plan' },
    })
    withNote.server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-2', 'completed'),
    })
    await prompt
    const without = await planTurn(() => ({ optionId: 'keep_planning' }))
    await until(() => without.t.requests.length === 1)
    await tick()
    expect(without.t.sent).toEqual([])
  })

  it('asks nothing for a plan a replay brings back', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-old', [
      { turnId: 'turn-1', item: { type: 'plan', id: 'plan-1', text: 'Old plan' } },
    ])
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-old', t.target)
    await connection.loadSession('thread-old', '/project')
    await tick()
    expect(t.entry('t:plan-1')).toMatchObject({ planVersion: 1, status: 'completed' })
    expect(t.requests).toHaveLength(0)
  })

  it('does not propose a plan when the user cancelled the turn or cancelled before the deferred prompt runs (#7023)', async () => {
    // 1. User cancels while the turn runs, and Codex still finishes turn/completed with status completed.
    const c1 = await connect()
    await c1.connection.newSession('/project')
    await c1.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t1 = threadTarget(() => 'cancelled')
    c1.connection.register('thread-1', t1.target)
    const p1 = c1.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c1.server.sent('turn/start').length === 1)
    const at1 = { threadId: 'thread-1', turnId: 'turn-1' }
    c1.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c1.server.notify('item/completed', {
      ...at1,
      item: { type: 'plan', id: 'plan-1', text: '# Plan\n1. Step\n' },
    })
    await c1.connection.cancel('thread-1')
    c1.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await p1
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t1.requests).toHaveLength(0)

    // 2. User cancels right after turn/completed before the deferred proposePlan timer executes.
    const c2 = await connect()
    await c2.connection.newSession('/project')
    await c2.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t2 = threadTarget(() => 'cancelled')
    c2.connection.register('thread-1', t2.target)
    const p2 = c2.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c2.server.sent('turn/start').length === 1)
    const at2 = { threadId: 'thread-1', turnId: 'turn-1' }
    c2.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c2.server.notify('item/completed', {
      ...at2,
      item: { type: 'plan', id: 'plan-2', text: '# Plan\n1. Step\n' },
    })
    c2.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await p2
    await c2.connection.cancel('thread-1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t2.requests).toHaveLength(0)
  })
})

describe("an MCP server's request", () => {
  const form = {
    threadId: 'thread-1',
    turnId: 'turn-1',
    serverName: 'linear',
    mode: 'form',
    _meta: null,
    message: 'Pick a team',
    requestedSchema: {
      type: 'object',
      properties: {
        team: { type: 'string', title: 'Team', oneOf: [{ const: 'eng', title: 'Engineering' }] },
        notify: { type: 'boolean' },
      },
      required: ['team'],
    },
  }

  it('asks with the form, and sends the values submitted', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ values: { team: 'eng', notify: true } }))
    connection.register('thread-1', t.target)
    const { answer, id } = server.request('mcpServer/elicitation/request', form)
    expect(await answer).toEqual({
      action: 'accept',
      content: { team: 'eng', notify: true },
      _meta: null,
    })
    const { request } = t.requests[0]!
    expect(request.elicitation).toEqual({
      kind: 'form',
      server: 'linear',
      message: 'Pick a team',
      fields: [
        {
          key: 'team',
          title: 'Team',
          required: true,
          type: 'choice',
          choices: [{ value: 'eng', label: 'Engineering' }],
        },
        { key: 'notify', title: 'notify', required: false, type: 'boolean' },
      ],
    })
    expect(request.options.map((o) => [o.id, o.kind])).toEqual([
      ['accept', 'allow_once'],
      ['decline', 'reject_once'],
    ])
    expect(t.entry(`t:elicitation:${id}`)).toMatchObject({
      title: 'linear needs some details',
      status: 'completed',
      elicitation: { server: 'linear', kind: 'form' },
    })
  })

  it('declines or cancels a form as the user answered', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let reply: PermissionAnswer = { optionId: 'decline' }
    const t = threadTarget(() => reply)
    connection.register('thread-1', t.target)
    expect(await server.request('mcpServer/elicitation/request', form).answer).toEqual({
      action: 'decline',
      content: null,
      _meta: null,
    })
    reply = 'cancelled'
    expect(await server.request('mcpServer/elicitation/request', form).answer).toEqual({
      action: 'cancel',
      content: null,
      _meta: null,
    })
  })

  it('offers to open a web page, and declines any other address unasked', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ optionId: 'accept' }))
    connection.register('thread-1', t.target)
    const page = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      serverName: 'linear',
      mode: 'url',
      _meta: null,
      message: 'Sign in',
      url: 'https://linear.app/oauth',
      elicitationId: 'el-1',
    }
    expect(await server.request('mcpServer/elicitation/request', page).answer).toEqual({
      action: 'accept',
      content: null,
      _meta: null,
    })
    expect(t.requests[0]!.request.elicitation).toEqual({
      kind: 'url',
      server: 'linear',
      message: 'Sign in',
      url: 'https://linear.app/oauth',
    })
    expect(
      await server.request('mcpServer/elicitation/request', { ...page, url: 'file:///etc/hosts' })
        .answer,
    ).toEqual({ action: 'decline', content: null, _meta: null })
    expect(t.requests).toHaveLength(1)
  })
})

describe('forks', () => {
  const items = [
    {
      turnId: 'turn-1',
      item: {
        type: 'userMessage',
        id: 'u1',
        content: [{ type: 'text', text: 'one', text_elements: [] }],
      },
    },
    {
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg_a', text: 'Done', phase: 'final_answer' },
    },
    {
      turnId: 'turn-2',
      item: {
        type: 'userMessage',
        id: 'u2',
        content: [{ type: 'text', text: 'two', text_elements: [] }],
      },
    },
    {
      turnId: 'turn-2',
      item: { type: 'agentMessage', id: 'msg_b', text: 'Done', phase: 'final_answer' },
    },
    {
      turnId: 'turn-3',
      item: { type: 'agentMessage', id: 'msg_c', text: 'Last', phase: 'final_answer' },
    },
  ] as const

  it('forks through the turn of the message, keeping the source’s settings for its turns', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-src', items as never)
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    await connection.resumeSession('thread-src', '/project')
    await connection.setConfigOption('thread-src', 'mode', 'read-only')
    const fork = await connection.forkSession(
      'thread-src',
      '/project',
      {},
      {
        messageId: 'msg_a',
        text: 'Done',
        occurrence: 1,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'thread-src',
      lastTurnId: 'turn-1',
      model: 'gpt-5.6-luna',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      ephemeral: false,
    })
    expect(fork.config.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    expect(fork.config.find((o) => o.id === 'mode')?.value).toBe('read-only')
    const prompt = connection.prompt(fork.sessionId, [{ type: 'text', text: 'more' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: fork.sessionId,
      model: 'gpt-5.6-luna',
      effort: 'low',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    server.notify('turn/completed', { threadId: fork.sessionId, turn: turn('turn-1', 'completed') })
    await prompt
  })

  it('finds a message Codex does not know by its text and how often it came', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-src', items as never)
    await connection.forkSession(
      'thread-src',
      '/project',
      {},
      {
        messageId: 'adapter-message',
        text: 'Done',
        occurrence: 2,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({ lastTurnId: 'turn-2' })
    await expect(
      connection.forkSession(
        'thread-src',
        '/project',
        {},
        { messageId: 'x', text: 'Nope', occurrence: 1 },
      ),
    ).rejects.toBeInstanceOf(AgentRequestError)
  })
})

describe('a replay', () => {
  it('replays the history with attachments back as Sarto sent them', async () => {
    const { server, connection } = await connect()
    const png = 'iVBORw0KGgo='
    server.history.set('thread-old', [
      {
        turnId: 'turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [
            { type: 'text', text: 'Look at this', text_elements: [] },
            { type: 'text', text: '[@a.ts](file:///project/a.ts)', text_elements: [] },
            { type: 'image', url: `data:image/png;base64,${png}` },
          ],
        },
      },
      { turnId: 'turn-1', item: { type: 'reasoning', id: 'rs_1', summary: ['Hm'], content: [] } },
      {
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg_1', text: 'Seen', phase: 'final_answer' },
      },
    ])
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-old', t.target)
    await connection.loadSession('thread-old', '/project')
    const [user, thought, agent] = t.entries()
    expect(user).toMatchObject({ kind: 'user', id: 'm:u1' })
    expect(
      user?.kind === 'user' && user.content.map((c) => (c.type === 'text' ? c.text : c.ref.kind)),
    ).toEqual(['Look at this', 'attachment', 'attachment'])
    expect(thought).toMatchObject({ kind: 'thought', markdown: 'Hm', streaming: false })
    expect(agent).toMatchObject({ kind: 'agent', markdown: 'Seen', streaming: false })
    expect(t.effects).toContainEqual(
      expect.objectContaining({
        kind: 'replayImage',
        entryId: 'm:u1',
        mimeType: 'image/png',
        data: png,
      }),
    )
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: 'thread-old',
      excludeTurns: true,
    })
  })

  const legacyTurns = {
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        error: null,
        items: [
          {
            type: 'userMessage',
            id: 'u1',
            content: [{ type: 'text', text: 'Inspect moved repo', text_elements: [] }],
          },
          { type: 'agentMessage', id: 'a1', text: 'History preserved.', phase: 'final_answer' },
        ],
      },
    ],
  }

  it('replays a legacy thread through thread/read', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', (params) => {
      const { threadId } = params as { threadId: string }
      const base = threadResponse(threadId)
      return { ...base, thread: { ...base.thread, historyMode: 'legacy' } }
    })
    server.on('thread/items/list', () => {
      throw new Error('a legacy thread has no paginated items')
    })
    server.on('thread/read', () => ({
      thread: { ...threadResponse('thread-legacy').thread, historyMode: 'legacy', ...legacyTurns },
    }))
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-legacy', t.target)
    await connection.loadSession('thread-legacy', '/project')
    expect(server.sent('thread/items/list')).toEqual([])
    expect(server.sent('thread/read')[0]).toEqual({ threadId: 'thread-legacy', includeTurns: true })
    const [user, agent] = t.entries()
    expect(user).toMatchObject({ kind: 'user', id: 'm:u1' })
    expect(agent).toMatchObject({ kind: 'agent', markdown: 'History preserved.', streaming: false })
  })

  it('reads turns through thread/read on a Codex without thread/items/list', async () => {
    const { server, connection } = await connect()
    server.on('thread/items/list', () => {
      throw new FakeRpcError(-32601, 'thread/items/list is not supported yet')
    })
    server.on('thread/read', () => ({
      thread: { ...threadResponse('thread-old').thread, ...legacyTurns },
    }))
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-old', t.target)
    await connection.loadSession('thread-old', '/project')
    expect(server.sent('thread/read')[0]).toEqual({ threadId: 'thread-old', includeTurns: true })
    const [user, agent] = t.entries()
    expect(user).toMatchObject({ kind: 'user', id: 'm:u1' })
    expect(agent).toMatchObject({ kind: 'agent', markdown: 'History preserved.', streaming: false })
  })

  it('falls back to thread/read on first-page error when historyMode is unknown, guards null turns/items, and remembers legacy', async () => {
    const { server, connection } = await connect()
    let itemsCalls = 0
    server.on('thread/resume', (params) => {
      const { threadId } = params as { threadId: string }
      const base = threadResponse(threadId)
      const thread = { ...base.thread }
      delete thread.historyMode
      return { ...base, thread }
    })
    server.on('thread/items/list', () => {
      itemsCalls++
      throw new FakeRpcError(-32602, 'paginated items unavailable for legacy rollout')
    })
    server.on('thread/read', () => ({
      thread: {
        ...threadResponse('thread-fallback').thread,
        turns: [{ id: 't0', items: null as unknown as [] }, ...legacyTurns.turns],
      },
    }))
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-fallback', t.target)
    await connection.loadSession('thread-fallback', '/project')
    expect(itemsCalls).toBe(1)
    expect(t.entries()).toHaveLength(2)

    // Subsequent reads remember historyMode = 'legacy' and skip thread/items/list.
    server.on('thread/read', () => ({
      thread: { ...threadResponse('thread-fallback').thread, turns: null as unknown as [] },
    }))
    await connection
      .forkSession(
        'thread-fallback',
        '/project',
        {},
        { messageId: 'a1', text: 'History preserved.', occurrence: 1 },
      )
      .catch(() => {})
    expect(itemsCalls).toBe(1)
  })

  it('stops paginating thread/items/list if app-server repeats a cursor', async () => {
    const { server, connection } = await connect()
    let pages = 0
    server.on('thread/items/list', (params) => {
      pages++
      const { cursor } = params as { cursor: string | null }
      if (cursor === null) {
        return {
          data: [{ turnId: 'turn-1', item: legacyTurns.turns[0]!.items[0]! }],
          nextCursor: 'loop-cursor',
        }
      }
      return {
        data: [{ turnId: 'turn-1', item: legacyTurns.turns[0]!.items[1]! }],
        nextCursor: 'loop-cursor',
      }
    })
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-loop', t.target)
    await connection.loadSession('thread-loop', '/project')
    expect(pages).toBe(2)
    expect(t.entries()).toHaveLength(2)
  })
})

describe('hidden sessions', () => {
  it('opens them as ephemeral threads and only unsubscribes from them', async () => {
    const { server, connection } = await connect()
    expect(connection.hiddenSessions).toBe(true)
    const hidden = await connection.newSession('/project', { hidden: 'options' })
    expect(server.sent('thread/start')[0]).toMatchObject({ ephemeral: true })
    const logged: string[] = []
    await connection.removeHidden(hidden.sessionId, (m) => logged.push(m))
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: hidden.sessionId }])
    expect(server.sent('thread/delete')).toEqual([])
    expect(logged).toEqual([])
  })

  it('deletes a prepared session that was prompted, and leaves one from an earlier run alone', async () => {
    const { server, connection } = await connect()
    const prepared = await connection.newSession('/project')
    const prompt = connection.prompt(prepared.sessionId, [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', {
      threadId: prepared.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await prompt
    await connection.removeHidden(prepared.sessionId, () => {})
    expect(server.sent('thread/delete')).toEqual([{ threadId: prepared.sessionId }])
    await connection.removeHidden('thread-from-before', () => {})
    expect(server.sent('thread/unsubscribe')).toEqual([])
  })

  it('collects a hidden session’s replies', async () => {
    const { server, connection } = await connect()
    const hidden = await connection.newSession('/project', { hidden: 'titles' })
    const collected = connection.collect(hidden.sessionId, 'Title this')
    await until(() => server.sent('turn/start').length === 1)
    const at = { threadId: hidden.sessionId, turnId: 'turn-1' }
    server.notify('item/completed', {
      ...at,
      item: { type: 'agentMessage', id: 'm', text: 'A title', phase: null },
    })
    server.notify('turn/completed', {
      threadId: hidden.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await collected).toEqual(['A title'])
  })
})

describe('limits and subagents', () => {
  it('reports a subagent thread to its parent, with its turns, and stops it on its own', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const parent = threadTarget()
    connection.register('thread-1', parent.target)
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'call-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['child-1'],
        prompt: 'Look around',
        agentsStates: {},
      },
    })
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-1').thread,
        parentThreadId: 'thread-1',
        agentNickname: 'Scout',
      },
    })
    server.notify('turn/started', { threadId: 'child-1', turn: turn('child-turn') })
    server.notify('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'child-turn',
      tokenUsage: { total: usage(10, 8, 0, 2), last: usage(10, 8, 0, 2), modelContextWindow: 1000 },
    })
    await until(() => parent.effects.filter((e) => e.kind === 'subagent').length >= 3)
    expect(connection.rootOf('child-1')).toBe('thread-1')
    await connection.cancel('child-1')
    expect(server.sent('turn/interrupt')).toEqual([{ threadId: 'child-1', turnId: 'child-turn' }])
    server.notify('turn/completed', {
      threadId: 'child-1',
      turn: turn('child-turn', 'interrupted'),
    })
    await until(() => parent.effects.filter((e) => e.kind === 'subagent').length >= 4)
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'child-1', canCancel: true, description: 'Look around' },
      { kind: 'subagent', sessionId: 'child-1', canCancel: true, title: 'Scout' },
      { kind: 'subagent', sessionId: 'child-1', state: { kind: 'running' } },
      {
        kind: 'subagent',
        sessionId: 'child-1',
        state: {
          kind: 'idle',
          stopReason: 'cancelled',
          error: null,
          tokens: { total: 10, input: 8, output: 2, thought: 4, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ])
    expect(parent.entry('t:call-1')).toMatchObject({ title: 'Start subagent', toolKind: 'other' })
  })

  it('reports what it does not use', async () => {
    const { server, connection, ignored } = await connect()
    await connection.newSession('/project')
    connection.register('thread-1', threadTarget().target)
    server.notify('item/someNewThing', { threadId: 'thread-1' })
    server.notify('turn/diff/updated', { threadId: 'thread-1', turnId: 't', diff: '' })
    await until(() => ignored.length > 0)
    expect(ignored).toEqual(['notification item/someNewThing'])
  })

  it('falls back to rateLimits when rateLimitsByLimitId is an empty object', async () => {
    const { server, connection } = await connect()
    server.on('account/rateLimits/read', () => ({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1_764_007_200 },
        secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_764_500_000 },
      },
      rateLimitsByLimitId: {},
    }))
    const limits = await connection.readLimits()
    expect(limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 35 }),
      expect.objectContaining({ window: 'seven_day', usedPercent: 12 }),
    ])
  })

  it('drops reserved Codex root names in thread/list, thread/name/updated, and root subAgentActivity (#5710, #6238)', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', () => ({
      data: [
        {
          ...threadResponse('root-named').thread,
          name: 'root',
          preview: 'Investigate flaky worker',
        },
        {
          ...threadResponse('slash-root-only').thread,
          name: '/root',
          preview: '/root',
        },
        {
          ...threadResponse('wrapped-root-only').thread,
          name: '<subagent_notification>\n/root\n</subagent_notification>',
          preview:
            '<sarto-guide>x</sarto-guide>\n<subagent_notification>\nroot\n</subagent_notification>',
        },
      ],
      nextCursor: null,
    }))
    const listed = await connection.listSessions('/project', null)
    expect(listed.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: 'root-named', title: 'Investigate flaky worker' },
      { id: 'slash-root-only', title: null },
      { id: 'wrapped-root-only', title: null },
    ])

    const parent = threadTarget()
    connection.register('thread-1', parent.target)
    await connection.newSession('/project')

    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: 'Real Parent Title' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: 'root' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: '/root' })
    server.notify('thread/name/updated', {
      threadId: 'thread-1',
      threadName: '<subagent_notification>\n/root\n</subagent_notification>',
    })
    server.notify('thread/name/updated', { threadId: 'thread-1' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: null })
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-1',
        kind: 'started',
        agentThreadId: 'child-1',
        agentPath: '/root/worker',
      },
    })

    await until(() => parent.effects.some((e) => e.kind === 'subagent'))
    expect(parent.thread().session.title).toBe('Real Parent Title')
    expect(parent.effects.filter((e) => e.kind === 'title')).toEqual([
      { kind: 'title', title: 'Real Parent Title', explicit: true },
    ])
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'child-1', canCancel: true, title: 'worker' },
    ])
  })

  it('reports codexCredits state on rateLimits reads and updates and marks extraUsage when ordinaryUsageAllowed is true (#6812)', async () => {
    const { server, connection, codexCredits, balances } = await connect()
    server.on('account/rateLimits/read', () => ({
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_799_366_400 },
        credits: { hasCredits: true, unlimited: false, balance: '64.50' },
      },
      rateLimitsByLimitId: null,
    }))
    const limits = await connection.readLimits()
    expect(codexCredits).toEqual(['available'])
    expect(balances).toEqual([[{ label: 'Balance', amount: 64.5, currency: 'credits' }]])
    expect(limits).toEqual([
      expect.objectContaining({ window: 'five_hour', state: 'ok' }),
      expect.objectContaining({ window: 'seven_day', state: 'reached', extraUsage: true }),
    ])

    const { sessionId } = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(sessionId, t.target)
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_799_366_400 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      },
    })
    await until(() => codexCredits.length === 2)
    expect(codexCredits).toEqual(['available', 'unavailable'])
  })

  it('allows custom-provider threads to rewind without official OpenAI sign-in while still gating official threads (#5982)', async () => {
    const { server, connection } = await connect()
    server.on('account/read', () => ({ account: null, requiresOpenaiAuth: true }))
    server.on('thread/turns/list', () => ({
      data: [turn('turn-1', 'completed'), turn('turn-2', 'completed')],
      nextCursor: null,
    }))
    server.on('thread/revert', (params) => ({
      thread: threadResponse(String(params.threadId)).thread,
    }))

    const providerLaunch = {
      codexThreadConfig: {
        modelProvider: 'sarto_custom',
        model: 'custom-gpt',
        config: {
          model_provider: 'sarto_custom',
          model: 'custom-gpt',
          service_tier: 'default',
          model_providers: {
            sarto_custom: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
    }

    // 1. Live custom-provider thread created and resumed without OpenAI login rewinds cleanly.
    const opened = await connection.newSession('/project', { providerLaunch })
    await connection.resumeSession(opened.sessionId, '/project', { providerLaunch })
    expect(
      await connection.rewindSession(opened.sessionId, '/project', {
        ref: 'turn-2',
        text: 'second prompt',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: opened.sessionId })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: opened.sessionId, beforeTurnId: 'turn-2' },
    ])

    // 2. Normal capability checks still apply to custom-provider threads (legacy rollouts rejected).
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(String(params.threadId)).thread,
        modelProvider: 'sarto_custom',
        historyMode: 'legacy',
      },
    }))
    await expect(
      connection.rewindSession(opened.sessionId, '/project', {
        ref: 'turn-2',
        text: 'second prompt',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ kind: 'agent_error' })

    // 3. Cold custom-provider thread (not yet loaded in memory) also rewinds without OpenAI login.
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(String(params.threadId)).thread,
        modelProvider: params.threadId === 'cold-custom-thread' ? 'sarto_custom' : 'openai',
        historyMode: 'paginated',
      },
    }))
    expect(
      await connection.rewindSession('cold-custom-thread', '/project', {
        ref: 'turn-1',
        text: 'first prompt',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: 'cold-custom-thread' })
    expect(server.sent('thread/revert').at(-1)).toEqual({
      threadId: 'cold-custom-thread',
      beforeTurnId: 'turn-1',
    })

    // 4. Official OpenAI threads still require sign-in before issuing thread/revert.
    const revertCountBefore = server.sent('thread/revert').length
    await expect(
      connection.rewindSession('official-thread', '/project', {
        ref: 'turn-1',
        text: 'first prompt',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ kind: 'auth_required' })
    expect(server.sent('thread/revert')).toHaveLength(revertCountBefore)
  })
})

describe('fast mode', () => {
  it('omits serviceTier on turns and settings updates when the model advertises no fast tier', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({
      data: [
        ...FAKE_MODELS,
        {
          id: 'custom-gateway-model',
          displayName: 'custom-gateway-model',
          description: 'Custom model without serviceTiers',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
          defaultReasoningEffort: 'medium',
          isDefault: false,
        },
      ],
      nextCursor: null,
    }))
    server.on('thread/start', () =>
      threadResponse('thread-custom', {
        model: 'custom-gateway-model',
        reasoningEffort: 'medium',
        serviceTier: 'fast',
      }),
    )
    const opened = await connection.newSession('/project')
    // Do not force-show the Fast mode toggle when model/list advertises no fast tier.
    expect(opened.config.find((o) => o.id === 'fast-mode')).toBeUndefined()

    const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await prompt

    const compact = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-2') })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await compact
  })

  it('omits serviceTier when switching to a model without fast support and restores it when switching back', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.setConfigOption(opened.sessionId, 'fast-mode', true)

    const switched = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(switched.find((o) => o.id === 'fast-mode')).toBeUndefined()

    const first = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on luna' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await first

    const back = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(back.find((o) => o.id === 'fast-mode')?.value).toBe(true)

    const second = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on sol' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await second
  })

  it('treats fast and priority as aliases when reading initial and resumed serviceTier', async () => {
    const { server, connection } = await connect()
    // Model advertises serviceTiers id 'priority', while thread/start reports 'fast'.
    server.on('thread/start', () => threadResponse('thread-fast-alias', { serviceTier: 'fast' }))
    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Model advertises additionalSpeedTiers ['fast'], while thread/resume reports 'priority'.
    server.on('model/list', () => ({
      data: [
        {
          id: 'gpt-speed-only',
          displayName: 'gpt-speed-only',
          description: 'Legacy speed tier model',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
          defaultReasoningEffort: 'medium',
          additionalSpeedTiers: ['fast'],
          isDefault: true,
        },
      ],
      nextCursor: null,
    }))
    await connection.newSession('/project', { hidden: 'options' })
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-speed-only',
        serviceTier: 'priority',
      }),
    )
    const resumed = await connection.resumeSession('thread-priority-alias', '/project')
    expect(resumed.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const p2 = connection.prompt('thread-priority-alias', [{ type: 'text', text: 'resume go' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'fast' })
    server.notify('turn/completed', {
      threadId: 'thread-priority-alias',
      turn: turn('turn-2', 'completed'),
    })
    await p2

    // Default or null serviceTier stays false.
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-speed-only',
        serviceTier: null,
      }),
    )
    const resumedNull = await connection.resumeSession('thread-null-tier', '/project')
    expect(resumedNull.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
  })

  it('toggles fast mode with /fast, updates session config, and applies serviceTier on next turn', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'fast'))
    expect(t.thread().session.commands.find((c) => c.name === 'fast')).toMatchObject({
      name: 'fast',
      inputHint: expect.any(String),
    })

    // /fast toggles off -> on
    const toggledOn = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(toggledOn.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().at(-1)).toMatchObject({ kind: 'agent' })

    // Next turn carries the advertised fast tier
    const turnOn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fast turn' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    // While running, steering with /fast queues it as its own command instead of steering text.
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    await tick()
    expect(await connection.steer(opened.sessionId, [{ type: 'text', text: '/fast off' }])).toBe(
      'promptRequired',
    )
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await turnOn

    // /fast status reports status without changing it
    const beforeStatus = t.entries().length
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast status' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().length).toBe(beforeStatus + 1)

    // /fast off turns it off and next turn sends default
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const turnOff = connection.prompt(opened.sessionId, [{ type: 'text', text: 'normal turn' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await turnOff

    // /fast on turns it on explicitly, /fast toggles it back off, and invalid argument replies
    // with usage without changing state.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const beforeInvalid = t.entries().length
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast turbo' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().length).toBe(beforeInvalid + 1)
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    expect(server.sent('turn/start')).toHaveLength(2)
  })

  it('replies cleanly for /fast on a model without fast support without sending it to the model', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () =>
      threadResponse('thread-luna', { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)

    const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast on' }])
    expect(result.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const reply = t.entries().at(-1)
    expect(reply).toMatchObject({ kind: 'agent' })
    expect(reply?.kind === 'agent' && reply.markdown).toContain('gpt-5.6-luna')
  })
})

describe('speed tiers (Fast and Ultrafast)', () => {
  const ULTRA_MODEL = {
    id: 'gpt-6.3-ultra',
    displayName: 'gpt-6.3-ultra',
    description: 'Model advertising both Fast and Ultrafast service tiers',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Quick' },
      { reasoningEffort: 'medium', description: 'Balanced' },
      { reasoningEffort: 'high', description: 'Deep' },
    ],
    defaultReasoningEffort: 'medium',
    serviceTiers: [
      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest available responses' },
    ],
    isDefault: true,
  }

  const MULTI_MODELS = [ULTRA_MODEL, ...FAKE_MODELS]

  it('switches Standard -> Fast -> Ultrafast -> Standard via service-tier option and sends exact serviceTier', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-ultra-1', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const initialSpeed = opened.config.find((o) => o.id === 'service-tier')
    expect(initialSpeed).toMatchObject({
      id: 'service-tier',
      category: 'model_config',
      type: 'select',
      value: 'default',
    })
    expect(initialSpeed?.choices?.map((c) => c.value)).toEqual(['default', 'priority', 'ultrafast'])

    // Standard -> Fast
    const fastConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'priority',
    )
    expect(fastConfig.find((o) => o.id === 'service-tier')?.value).toBe('priority')
    const turnFast = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fast turn' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await turnFast

    // Fast -> Ultrafast
    const ultraConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'ultrafast',
    )
    expect(ultraConfig.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const turnUltra = connection.prompt(opened.sessionId, [{ type: 'text', text: 'ultra turn' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await turnUltra

    // Command turns (e.g. /compact) carry ultrafast in thread/settings/update
    const compact = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    expect(server.sent('thread/settings/update')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-compact') })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-compact', 'completed'),
    })
    await compact

    // Ultrafast -> Standard
    const standardConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'default',
    )
    expect(standardConfig.find((o) => o.id === 'service-tier')?.value).toBe('default')
    const turnStd = connection.prompt(opened.sessionId, [{ type: 'text', text: 'std turn' }])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await turnStd
  })

  it('supports /ultrafast alongside /fast and switches cleanly between them', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-ultra-cmd', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'ultrafast'))
    expect(t.thread().session.commands.find((c) => c.name === 'ultrafast')).toMatchObject({
      name: 'ultrafast',
      inputHint: expect.any(String),
    })

    // Standard -> /ultrafast -> Ultrafast
    const onUltra = await connection.prompt(opened.sessionId, [
      { type: 'text', text: '/ultrafast' },
    ])
    expect(onUltra.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // Next turn uses ultrafast; steering /ultrafast off queues as command
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'go ultra' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    await tick()
    expect(
      await connection.steer(opened.sessionId, [{ type: 'text', text: '/ultrafast off' }]),
    ).toBe('promptRequired')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Ultrafast -> /fast switches from Ultrafast to Fast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('priority')

    // Fast -> /ultrafast switches from Fast to Ultrafast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /ultrafast status & invalid argument keep state
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast status' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast bogus' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /ultrafast toggles back to Standard
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('default')

    // /ultrafast on & /ultrafast off explicitly
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /fast off while ultrafast is active must not clobber ultrafast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /ultrafast off while fast is active must not clobber fast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('priority')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('priority')

    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('default')
  })

  it('replies cleanly for /ultrafast on a model that only supports Fast or no speed tiers', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)

    const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(result.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const reply = t.entries().at(-1)
    expect(reply).toMatchObject({ kind: 'agent' })
    expect(reply?.kind === 'agent' && reply.markdown).toContain('gpt-6.1-sol')

    // Also verify manual /ultrafast on a model with no speed tiers at all.
    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    const noSpeedResult = await connection.prompt(opened.sessionId, [
      { type: 'text', text: '/ultrafast on' },
    ])
    expect(noSpeedResult.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    const lunaReply = t.entries().at(-1)
    expect(lunaReply).toMatchObject({ kind: 'agent' })
    expect(lunaReply?.kind === 'agent' && lunaReply.markdown).toContain('gpt-5.6-luna')
  })

  it('aligns /fast and /ultrafast command visibility with active model serviceTiers on open, resume, and model switch', async () => {
    const { server, connection } = await connect()
    server.skills = [
      {
        name: 'build',
        description: 'Run build',
        path: '/project/.codex/skills/build/SKILL.md',
        enabled: true,
      },
    ]
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))

    // 1. Model with no speed tiers -> neither /fast nor /ultrafast in emitted commands.
    server.on('thread/start', () =>
      threadResponse('thread-cmd-none', { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    const openedNone = await connection.newSession('/project')
    const noneTarget = threadTarget()
    connection.register(openedNone.sessionId, noneTarget.target)
    await until(() => noneTarget.thread().session.commands.some((c) => c.name === 'compact'))
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 2. Switch to Fast-only model -> /fast appears, /ultrafast stays absent, skills preserved.
    await connection.setConfigOption(openedNone.sessionId, 'model', 'gpt-6.1-sol')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 3. Switch to Fast + Ultrafast model -> both /fast and /ultrafast appear.
    await connection.setConfigOption(openedNone.sessionId, 'model', ULTRA_MODEL.id)
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 4. Switch back to no-speed model -> both /fast and /ultrafast are removed.
    await connection.setConfigOption(openedNone.sessionId, 'model', 'gpt-5.6-luna')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 5. Resume a session on a Fast-only model -> /fast present, /ultrafast absent.
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, { model: 'gpt-6.1-sol', serviceTier: 'default' }),
    )
    await connection.resumeSession('thread-cmd-resume', '/project')
    const resumeTarget = threadTarget()
    connection.register('thread-cmd-resume', resumeTarget.target)
    await until(() => resumeTarget.thread().session.commands.some((c) => c.name === 'compact'))
    expect(resumeTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(resumeTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
  })

  it('refreshes active session commands when model/list updates advertised serviceTiers', async () => {
    const { server, connection } = await connect()
    const dynamicModel = {
      ...ULTRA_MODEL,
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
    }
    server.on('model/list', () => ({ data: [dynamicModel], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-cmd-refresh', { model: dynamicModel.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'fast'))
    expect(t.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')

    // Catalog later advertises ultrafast for the same model; refreshing options updates commands.
    server.on('model/list', () => ({ data: [ULTRA_MODEL], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-hidden-options', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )
    await connection.newSession('/project', { hidden: 'options' })
    expect(t.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
  })

  it('emits commands for the newly selected model even when model changes while skills/list is in flight', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-cmd-race', { model: 'gpt-6.1-sol', serviceTier: 'default' }),
    )
    let releaseSkills: (() => void) | null = null
    let skillsCalls = 0
    server.on('skills/list', async () => {
      skillsCalls++
      if (skillsCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSkills = resolve
        })
      }
      return {
        data: [
          {
            cwd: '/project',
            skills: [
              {
                name: 'deploy',
                description: 'Deploy app',
                path: '/project/.codex/skills/deploy/SKILL.md',
                enabled: true,
              },
            ],
            errors: [],
          },
        ],
      }
    })

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)
    await until(() => releaseSkills !== null)

    // Switch to Ultrafast model before the register's skills/list call resolves.
    await connection.setConfigOption(opened.sessionId, 'model', ULTRA_MODEL.id)
    releaseSkills!()
    await until(() => t.thread().session.commands.some((c) => c.name === 'ultrafast'))
    expect(t.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('$deploy')
  })

  it('reads initial and resumed ultrafast serviceTier including legacy additionalSpeedTiers', async () => {
    const { server, connection } = await connect()
    const legacyUltra = {
      id: 'gpt-legacy-ultra',
      displayName: 'gpt-legacy-ultra',
      description: 'Legacy speed tiers',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
      defaultReasoningEffort: 'medium',
      additionalSpeedTiers: ['fast', 'ultrafast'],
      isDefault: false,
    }
    server.on('model/list', () => ({ data: [ULTRA_MODEL, legacyUltra], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-init-ultra', { model: ULTRA_MODEL.id, serviceTier: 'ultrafast' }),
    )
    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: legacyUltra.id,
        serviceTier: 'ultra_fast',
      }),
    )
    const resumed = await connection.resumeSession('thread-resume-ultra', '/project')
    expect(resumed.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p2 = connection.prompt('thread-resume-ultra', [{ type: 'text', text: 'resumed' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: 'thread-resume-ultra',
      turn: turn('turn-2', 'completed'),
    })
    await p2
  })

  it('omits unsupported ultrafast tier when switching models and restores it when switching back', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-switch-ultra', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    await connection.setConfigOption(opened.sessionId, 'service-tier', 'ultrafast')

    // Switch to Fast-only model: ultrafast is unsupported, so fast-mode shows false and turn omits serviceTier.
    const onFastOnly = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(onFastOnly.find((o) => o.id === 'service-tier')).toBeUndefined()
    expect(onFastOnly.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on sol' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Switch to model with no speed tiers at all.
    const onNone = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(onNone.find((o) => o.id === 'service-tier')).toBeUndefined()
    expect(onNone.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const p2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on luna' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await p2

    // Switch back to Ultrafast-capable model: ultrafast is restored.
    const back = await connection.setConfigOption(opened.sessionId, 'model', ULTRA_MODEL.id)
    expect(back.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p3 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'back on ultra' }])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await p3
  })

  it('stays backward-compatible with legacy fast-mode preference on multi-tier models', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-compat', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const afterOn = await connection.setConfigOption(opened.sessionId, 'fast-mode', true)
    expect(afterOn.find((o) => o.id === 'service-tier')?.value).toBe('priority')

    const afterOff = await connection.setConfigOption(opened.sessionId, 'fast-mode', 'off')
    expect(afterOff.find((o) => o.id === 'service-tier')?.value).toBe('default')
  })
})

describe('inter-session notifications', () => {
  it('wraps inter-session prompt and steer texts in subagent_notification while leaving human prompts untouched', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')

    // Regular human prompt and steer stay unwrapped.
    const humanTurn = connection.prompt('thread-1', [{ type: 'text', text: 'Investigate bug' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Investigate bug', text_elements: [] }],
    })
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    await tick()

    expect(await connection.steer('thread-1', [{ type: 'text', text: 'Human steer' }])).toBe(
      'injected',
    )
    expect(server.sent('turn/steer')[0]).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Human steer', text_elements: [] }],
      expectedTurnId: 'turn-1',
    })

    // Inter-session steer (including slash-prefixed text and embedded closing tags) is wrapped.
    const steerText = '/status report with </subagent_notification> literal inside'
    expect(
      await connection.steer('thread-1', [{ type: 'text', text: steerText }], {
        interSession: true,
      }),
    ).toBe('injected')
    const steeredInput = (server.sent('turn/steer')[1] as { input: { text: string }[] }).input
    expect(steeredInput).toEqual([
      {
        type: 'text',
        text: `<subagent_notification>\n${steerText}\n</subagent_notification>`,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(steeredInput[0]!.text)).toBe(true)
    expect(unwrapSubagentNotification(steeredInput[0]!.text)).toBe(steerText)

    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await humanTurn

    // Idle inter-session prompt is wrapped on turn/start and skips local slash command interception.
    const reportText = '/compact follow-up from child session'
    const interTurn = connection.prompt(
      'thread-1',
      [{ type: 'text', text: reportText }],
      undefined,
      { interSession: true },
    )
    await until(() => server.sent('turn/start').length === 2)
    const startedInput = (server.sent('turn/start')[1] as { input: { text: string }[] }).input
    expect(startedInput).toEqual([
      {
        type: 'text',
        text: `<subagent_notification>\n${reportText}\n</subagent_notification>`,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(startedInput[0]!.text)).toBe(true)
    expect(unwrapSubagentNotification(startedInput[0]!.text)).toBe(reportText)
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-2', 'completed') })
    await interTurn
  })

  it('wraps multi-block inter-session inputs cleanly and preserves round-trip edge cases', () => {
    const nested = '<subagent_notification>already tagged</subagent_notification>'
    const wrappedNested = wrapSubagentNotification(nested)
    expect(isSubagentNotification(wrappedNested)).toBe(true)
    expect(unwrapSubagentNotification(wrappedNested)).toBe(nested)
    expect(
      unwrapSubagentNotification('<SUBAGENT_NOTIFICATION>\nUPPER\n</SUBAGENT_NOTIFICATION>'),
    ).toBe('UPPER')
    expect(isSubagentNotification('<subagent_notification>   ')).toBe(false)
    expect(wrapSubagentNotification('')).toBe('')

    const inputs = userInputs(
      [
        { type: 'text', text: 'From child 1' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'resource_link', uri: 'file:///repo/a.ts', name: 'a.ts' },
      ],
      { interSession: true },
    )
    expect(inputs).toEqual([
      {
        type: 'text',
        text: '<subagent_notification>\nFrom child 1\n</subagent_notification>',
        text_elements: [],
      },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
      {
        type: 'text',
        text: '<subagent_notification>\n[@a.ts](file:///repo/a.ts)\n</subagent_notification>',
        text_elements: [],
      },
    ])
  })

  it('keeps replay, rewind, fork and listed titles clean when Codex omits or replays wrapped notifications', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-hist', [
      {
        turnId: 'turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [{ type: 'text', text: 'First human prompt', text_elements: [] }],
        },
      },
      {
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'a1', text: 'First reply', phase: 'final_answer' },
      },
      {
        turnId: 'turn-2',
        item: {
          type: 'userMessage',
          id: 'u2',
          content: [
            {
              type: 'text',
              text: wrapSubagentNotification('Sarto: child finished.'),
              text_elements: [],
            },
          ],
        },
      },
      {
        turnId: 'turn-2',
        item: { type: 'agentMessage', id: 'a2', text: 'Handled report', phase: 'final_answer' },
      },
      {
        turnId: 'turn-3',
        item: {
          type: 'userMessage',
          id: 'u3',
          content: [{ type: 'text', text: '<subagent_notification>', text_elements: [] }],
        },
      },
      {
        turnId: 'turn-3',
        item: { type: 'agentMessage', id: 'a3', text: 'Explained tag', phase: 'final_answer' },
      },
    ])

    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-hist', t.target)
    await connection.loadSession('thread-hist', '/project')
    const userTexts = t
      .entries()
      .filter((entry) => entry.kind === 'user')
      .map((entry) => (entry.content[0]?.type === 'text' ? entry.content[0].text : ''))
    expect(userTexts).toEqual([
      'First human prompt',
      'Sarto: child finished.',
      '<subagent_notification>',
    ])

    // Text-fallback rewind must not match the wrapper tag of turn-2 when searching for literal tag text.
    server.on('thread/read', () => ({
      thread: { ...threadResponse('thread-hist').thread, historyMode: 'paginated' },
    }))
    server.on('thread/revert', () => ({ thread: threadResponse('thread-hist').thread }))
    await connection.rewindSession('thread-hist', '/project', {
      ref: null,
      text: '<subagent_notification>',
      occurrence: 1,
    })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: 'thread-hist', beforeTurnId: 'turn-3' },
    ])

    // Raw text fallback matches wrapped input.text when the unwrapped pass does not match.
    await connection.rewindSession('thread-hist', '/project', {
      ref: null,
      text: wrapSubagentNotification('Sarto: child finished.'),
      occurrence: 1,
    })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: 'thread-hist', beforeTurnId: 'turn-3' },
      { threadId: 'thread-hist', beforeTurnId: 'turn-2' },
    ])

    // Forking at the reply produced after a wrapped inter-session turn still resolves turn-2.
    await connection.forkSession(
      'thread-hist',
      '/project',
      {},
      {
        messageId: 'a2',
        text: 'Handled report',
        occurrence: 1,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'thread-hist',
      lastTurnId: 'turn-2',
    })

    // Listed preview strips both complete and truncated <subagent_notification> envelopes.
    server.on('thread/list', () => ({
      data: [
        {
          ...threadResponse('thread-listed').thread,
          name: null,
          preview: wrapSubagentNotification('Worker update'),
        },
        {
          ...threadResponse('thread-truncated').thread,
          name: null,
          preview: '<subagent_notification>\nTruncated preview without close...',
        },
      ],
      nextCursor: null,
    }))
    const listed = await connection.listSessions('/project', null)
    expect(listed.sessions.map((s) => s.title)).toEqual([
      'Worker update',
      'Truncated preview without close...',
    ])
  })

  it('avoids colliding with disabled or active Codex mcp_servers across start, resume and fork', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          magpie: { command: 'npx', args: ['-y', 'magpie'], enabled: true },
          'chrome-devtools': {
            command: 'npx',
            args: ['-y', 'chrome-devtools-mcp'],
            enabled: false,
          },
          unrelated: { command: 'npx', args: ['-y', 'unrelated'], enabled: true },
        },
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            mcp_servers: {
              magpie: { command: 'npx', args: ['-y', 'magpie'], enabled: true },
              'chrome-devtools': {
                command: 'npx',
                args: ['-y', 'chrome-devtools-mcp'],
                enabled: false,
              },
              unrelated: { command: 'npx', args: ['-y', 'unrelated'], enabled: true },
            },
          },
        },
      ],
    }))
    const mcpServers = [
      {
        type: 'http' as const,
        name: 'magpie',
        url: 'http://127.0.0.1:4567/mcp/servers/magpie',
        headers: [],
      },
      {
        type: 'http' as const,
        name: 'chrome-devtools',
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        headers: [],
      },
    ]
    const opened = await connection.newSession('/project', { mcpServers })
    await connection.resumeSession(opened.sessionId, '/project', { mcpServers })
    await connection.forkSession(opened.sessionId, '/project', { mcpServers })

    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      const sent = server.sent(method)[0] as {
        config: { mcp_servers: Record<string, Record<string, unknown>> }
      }
      expect(sent.config.mcp_servers).toEqual({
        'magpie-sarto': {
          url: 'http://127.0.0.1:4567/mcp/servers/magpie',
          http_headers: {},
        },
        magpie: { enabled: false },
        'chrome-devtools-sarto': {
          url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
          http_headers: {},
        },
      })
      expect(sent.config.mcp_servers['chrome-devtools']).toBeUndefined()
      expect(sent.config.mcp_servers.unrelated).toBeUndefined()
    }
  })

  it('guards project-layer Codex servers when trusted and skips transport-less disables when untrusted', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: { mcp_servers: {} },
      layers: [
        {
          name: { type: 'project', dotCodexFolder: '/repo/.codex' },
          disabledReason: 'untrusted',
          config: {
            mcp_servers: {
              'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
            },
          },
        },
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: { mcp_servers: {} },
        },
      ],
    }))
    const projectInjected = {
      type: 'http' as const,
      name: 'chrome-devtools',
      url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
      headers: [],
    }
    await connection.newSession('/repo', {
      mcpServers: [projectInjected],
      projectServers: ['untrusted-only'],
    })
    const untrustedStart = server.sent('thread/start')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(untrustedStart.config.mcp_servers).toEqual({
      'chrome-devtools': {
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        http_headers: {},
      },
    })
    expect(untrustedStart.config.mcp_servers['untrusted-only']).toBeUndefined()

    await connection.newSession('/repo', {
      projectTrusted: true,
      mcpServers: [projectInjected],
    })
    const trustedStart = server.sent('thread/start')[1] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(trustedStart.config.mcp_servers).toEqual({
      'chrome-devtools-sarto': {
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        http_headers: {},
      },
      'chrome-devtools': { enabled: false },
    })
  })

  it('tracks renamed built-in sarto server in developerInstructions and hides its rowless calls', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          sarto: { command: 'npx', args: ['-y', 'custom-sarto'], enabled: true },
        },
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            mcp_servers: {
              sarto: { command: 'npx', args: ['-y', 'custom-sarto'], enabled: true },
            },
          },
        },
      ],
    }))
    const builtin = {
      type: 'http' as const,
      name: 'sarto',
      url: 'http://127.0.0.1:4567/mcp',
      headers: [],
      prompt:
        "Sarto's own tools are on the sarto MCP server.\nUse the `set_plan` tool of the `sarto` MCP server.",
    }
    const opened = await connection.newSession('/project', { mcpServers: [builtin] })
    const started = server.sent('thread/start')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
      developerInstructions?: string
    }
    expect(started.config.mcp_servers).toEqual({
      'sarto-sarto': {
        url: 'http://127.0.0.1:4567/mcp',
        http_headers: {},
      },
      sarto: { enabled: false },
    })
    expect(started.developerInstructions).toContain('the sarto-sarto MCP server')
    expect(started.developerInstructions).toContain('`sarto-sarto` MCP server')

    const target = threadTarget()
    connection.register(opened.sessionId, target.target)
    server.notify('item/completed', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: {
        type: 'mcpToolCall',
        id: 'call-plan',
        server: 'sarto-sarto',
        tool: 'set_plan',
        status: 'completed',
        arguments: { steps: [{ content: 'Step', status: 'in_progress' }] },
        result: { content: [{ type: 'text', text: 'ok' }] },
        error: null,
      },
    })
    server.notify('item/completed', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: {
        type: 'mcpToolCall',
        id: 'call-mem-fail',
        server: 'sarto-sarto',
        tool: 'remember',
        status: 'failed',
        arguments: { title: 'x' },
        result: null,
        error: { message: 'failed' },
      },
    })
    await vi.waitFor(() => expect(target.entries()).toHaveLength(1))
    expect(target.entries()[0]).toMatchObject({ kind: 'tool', status: 'failed' })
  })
})
