import { chmod, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import { ANTIGRAVITY } from './agents/antigravity'
import { CODEX } from './agents/codex'
import { OPENCODE } from './agents/opencode'
import agyCredits from './vendor-usage/fixtures/agy-credits.json'
import agyUsage from './vendor-usage/fixtures/agy-usage.json'
import type { AgentConnection, AgentInit, ConnectionHooks } from './connection'
import { Diagnostics } from './diagnostics'
import type { ProcessDriver } from './driver'
import { TextRing } from './ring'
import { EnvironmentService } from './shell-env'
import { startTestHost, type TestHost, type TestPort } from './testing/harness'
import { tempFolder } from './testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

function fakeStatus(window: TestPort): AgentStatus | undefined {
  return window.events.findLast(
    (event): event is Extract<typeof event, { type: 'agent.status' }> =>
      event.type === 'agent.status' && event.status.id === 'fake-agent',
  )?.status
}

it('keeps a failed limits read of a running agent in its status until a read succeeds', async () => {
  // The hidden session of the fake agent's `/usage` opens only once this file exists.
  const gate = path.join(await tempFolder('sarto-limits-gate-'), 'open')
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_NEW_SESSION_GATE: gate },
    agentTimings: { limitsReadMs: 1_000 },
  })
  hosts.push(host)
  const window = host.connect()

  await expect(window.request('agents.refreshAccount', { agentId: 'fake-agent' })).rejects.toThrow()
  await window.until(() => fakeStatus(window)?.state === 'ready')
  expect(fakeStatus(window)).toMatchObject({ limits: [], limitsError: expect.any(String) })

  await writeFile(gate, '')
  await window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true })
  const read = fakeStatus(window)
  expect(read?.limits.length).toBeGreaterThan(0)
  expect(read?.limitsError).toBeUndefined()
})

it('takes a limits report it cannot read for a failed read, without quoting the reply', async () => {
  const host = await startTestHost({ agentEnv: { FAKE_AGENT_USAGE: 'unreadable' } })
  hosts.push(host)
  const window = host.connect()

  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
  const failed = fakeStatus(window)
  expect(failed).toMatchObject({ state: 'ready', limits: [], limitsError: expect.any(String) })
  expect(failed?.limitsError).not.toContain('subscription plans')
})

it('drops the plan windows kept from before once an agent goes through a gateway', async () => {
  const dir = await tempFolder('sarto-gateway-limits-')
  await mkdir(path.join(dir, 'state'), { recursive: true })
  const window5h = {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 50,
    resetsAt: null,
    state: 'ok',
    observedAt: 1,
  }
  await writeFile(
    path.join(dir, 'state', 'agents.json'),
    JSON.stringify({
      version: 1,
      agents: {
        'fake-agent': {
          account: { kind: 'account', label: 'Fake Pro', email: 'developer@example.com' },
          limits: [window5h],
        },
      },
    }),
  )
  const host = await startTestHost({ userDataPath: dir, agentEnv: { FAKE_AGENT_GATEWAY: '1' } })
  hosts.push(host)
  const window = host.connect()

  // A session starts the agent, which reports its account, without reading its limits.
  await window.request('sessions.create', { agentId: 'fake-agent', projectPath: host.project })
  await window.until(() => fakeStatus(window)?.account?.kind === 'gateway')
  expect(fakeStatus(window)?.limits).toEqual([])
})

it('covers a used-up window with extra usage until an event says it is over', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const say = async (text: string) => {
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.untilStatus(id, 'ready')
  }
  const fiveHour = () => fakeStatus(window)?.limits.find((limit) => limit.window === 'five_hour')

  await say('/extra-usage')
  await window.until(() => fiveHour()?.extraUsage === true)
  expect(fiveHour()).toMatchObject({ state: 'reached', usedPercent: 100, extraUsage: true })

  // Extra usage stops covering the window while it is still used up: the block stays.
  await say('/extra-usage refused')
  await window.until(() => fiveHour()?.extraUsage === undefined)
  expect(fiveHour()).toMatchObject({ state: 'reached', usedPercent: 100 })

  await say('/extra-usage off')
  await window.until(() => fiveHour()?.extraUsage === undefined && fiveHour()?.state === 'ok')
  expect(fiveHour()).toMatchObject({ usedPercent: 12, state: 'ok' })
})

it('backs off the background limits reads after a failure, though a forced read still runs', async () => {
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_USAGE: 'unreadable' },
    agentTimings: { limitsMs: 10, limitsBackgroundMs: 100 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  // The failure puts the agent in backoff: a read that is not forced does not run at once.
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent' }),
  ).resolves.toBeUndefined()
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
})

it('reads no limits in the background for an agent with only prepared sessions', async () => {
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_USAGE: 'unreadable' },
    agentTimings: { limitsMs: 10, limitsBackgroundMs: 40 },
  })
  hosts.push(host)
  const window = host.connect()
  const prepared = await window.request('sessions.prepare', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  expect(prepared.prepared).toBeDefined()

  await new Promise((resolve) => setTimeout(resolve, 160))
  expect(fakeStatus(window)?.limitsError).toBeUndefined()
})

function mockInit(overrides: Partial<AgentInit['capabilities']> = {}): AgentInit {
  return {
    protocolVersion: 1,
    name: 'mock',
    version: '1.0.0',
    capabilities: {
      loadSession: true,
      listSessions: false,
      resumeSession: true,
      closeSession: true,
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
      ...overrides,
    },
    authMethods: [],
    raw: {},
  }
}

function mockRun() {
  let exit!: () => void
  const exited = new Promise<{ code: number; signal: null }>((resolve) => {
    exit = () => resolve({ code: 0, signal: null })
  })
  let stopped = false
  return {
    pid: null,
    startedAt: 0,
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
    transport: {} as never,
  }
}

it('skips spawning a stopped agent on non-forced refreshLimits for Codex API key and gateways, and preserves limitsUnsupported', async () => {
  const root = await tempFolder('sarto-limits-unsupported-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex')
  await writeFile(codexBin, '#!/bin/sh\n')
  await chmod(codexBin, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  let launches = 0
  let readLimitsCalls = 0
  let capturedHooks: ConnectionHooks | null = null
  const connection = {
    closed: new Promise<void>(() => {}),
    isClosed: false,
    initialize: async () => mockInit(),
    authenticate: async () => {},
    logout: async () => {},
    readLimits: async (): Promise<PlanLimit[]> => {
      readLimitsCalls++
      return []
    },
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
  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { codex: { enabled: true } },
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
  const agents = new AgentManager({
    catalog: [CODEX],
    platform,
    nodeRuntime,
    appVersion: '0.1.9',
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
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        launches++
        return mockRun()
      },
    },
    drivers: { 'codex-app-server': driver },
    probeCli: async () => ({ version: '0.171.0' }),
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    timings: { limitsMs: 0 },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  // Stopped Codex with restored API key account: non-forced refreshLimits must neither launch nor clear limitsUnsupported.
  agents.restore({
    version: 1,
    agents: {
      codex: { account: { kind: 'api_key', label: 'API key', email: null }, limits: [] },
    },
  })
  await agents.refreshLimits('codex')
  await agents.refreshLimits('codex')
  expect(launches).toBe(0)
  expect(readLimitsCalls).toBe(0)

  // Stopped gateway account with stale restored limits (fresh manager): clears limits without launching.
  const gatewayAgents = new AgentManager({
    catalog: [CODEX],
    platform,
    nodeRuntime,
    appVersion: '0.1.9',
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
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        launches++
        return mockRun()
      },
    },
    drivers: { 'codex-app-server': driver },
    probeCli: async () => ({ version: '0.171.0' }),
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    timings: { limitsMs: 0 },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  gatewayAgents.restore({
    version: 1,
    agents: {
      codex: {
        account: { kind: 'gateway', label: 'Gateway', email: null },
        limits: [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 80,
            resetsAt: null,
            state: 'ok',
            observedAt: 1,
          },
        ],
      },
    },
  })
  await gatewayAgents.refreshLimits('codex')
  expect(launches).toBe(0)
  expect(gatewayAgents.status('codex').limits).toEqual([])
  await gatewayAgents.stopAll()

  // Running Codex with API key still marks limitsUnsupported sticky across repeated non-forced reads.
  await agents.ensureReady('codex')
  expect(launches).toBe(1)
  capturedHooks!.account({ kind: 'api_key', label: 'API key', email: null })
  await agents.refreshLimits('codex')
  await agents.refreshLimits('codex')
  expect(readLimitsCalls).toBe(0)

  await agents.stopAll()
})

it('clears account usage on account switch, unauthenticated state and logout, chains signedIn after accountChanged, and stops idle runtime on logout', async () => {
  const root = await tempFolder('sarto-account-usage-clear-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex')
  await writeFile(codexBin, '#!/bin/sh\n')
  await chmod(codexBin, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  let capturedHooks: ConnectionHooks | null = null
  const connection = {
    closed: new Promise<void>(() => {}),
    isClosed: false,
    initialize: async () => mockInit(),
    authenticate: async () => {},
    logout: async () => {},
    readLimits: async (): Promise<PlanLimit[]> => {
      throw new Error('temporary limits error')
    },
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
  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { codex: { enabled: true } },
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
  const agents = new AgentManager({
    catalog: [CODEX],
    platform,
    nodeRuntime,
    appVersion: '0.1.9',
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
    diagnostics: new Diagnostics(),
    launcher: { launch: () => mockRun() },
    drivers: { 'codex-app-server': driver },
    probeCli: async () => ({ version: '0.171.0' }),
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  const order: string[] = []
  let releaseAccountChanged!: () => void
  let holdAccountChanged = false
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {
      order.push('signedIn')
    },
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

  const limitA: PlanLimit = {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 90,
    resetsAt: null,
    state: 'ok',
    observedAt: 100,
  }

  await agents.ensureReady('codex')
  capturedHooks!.account({ kind: 'account', label: 'Plus', email: 'a@example.com' })
  agents.setLimit('codex', limitA)
  await expect(agents.refreshLimits('codex', { force: true })).rejects.toThrow()
  expect(agents.status('codex').limits).toHaveLength(1)
  expect(agents.status('codex').limitsError).toBeDefined()

  // Switching to another account clears previous limits and limitsError.
  capturedHooks!.account({ kind: 'account', label: 'Pro', email: 'b@example.com' })
  expect(agents.status('codex').limits).toEqual([])
  expect(agents.status('codex').limitsError).toBeUndefined()

  // authState('unauthenticated') clears limits and account.
  agents.setLimit('codex', limitA)
  capturedHooks!.authState!('unauthenticated')
  expect(agents.status('codex').limits).toEqual([])
  expect(agents.status('codex').account).toBeNull()
  expect(agents.status('codex').signIn).toBe('required')

  // Transitioning from required -> signed-in via setAccount chains signedIn AFTER accountChanged resolves.
  await new Promise((resolve) => setTimeout(resolve, 0))
  order.length = 0
  holdAccountChanged = true
  capturedHooks!.account({ kind: 'account', label: 'Pro', email: 'c@example.com' })
  await vi.waitFor(() => expect(order).toEqual(['accountChanged:start']))
  releaseAccountChanged()
  await vi.waitFor(() =>
    expect(order).toEqual(['accountChanged:start', 'accountChanged:end', 'signedIn']),
  )
  holdAccountChanged = false

  // Logout clears limits and stops the idle shared runtime.
  agents.setLimit('codex', limitA)
  expect(agents.status('codex').state).toBe('ready')
  await agents.logout('codex')
  expect(agents.status('codex').limits).toEqual([])
  expect(agents.status('codex').account).toBeNull()
  expect(agents.status('codex').state).toBe('available')

  await agents.stopAll()
})

it('does not trigger a false OpenCode account switch when active flag is omitted on a non-error provider refresh', async () => {
  const root = await tempFolder('sarto-opencode-active-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const opencodeBin = path.join(binDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode')
  await writeFile(opencodeBin, '#!/bin/sh\n')
  await chmod(opencodeBin, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }

  const integrationsJson = JSON.stringify({
    data: [
      {
        id: 'openai',
        name: 'OpenAI',
        methods: [{ type: 'key' }],
        connections: [{ type: 'credential', id: 'cred_1', label: 'Work', method: 'key' }],
      },
      {
        id: 'opencode',
        name: 'OpenCode',
        methods: [{ type: 'key' }],
        connections: [{ type: 'credential', id: 'cred_2', label: 'OC', method: 'key' }],
      },
    ],
  })
  const credentialsJson = JSON.stringify([
    {
      id: 'cred_1',
      integrationID: 'openai',
      label: 'Work',
      active: true,
      value: { type: 'key', key: 'k1' },
    },
    {
      id: 'cred_2',
      integrationID: 'opencode',
      label: 'OC',
      active: true,
      value: { type: 'key', key: 'k2' },
    },
  ])
  let failCredentials = false

  const settings: HostSettings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { opencode: { enabled: true } },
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
  const agents = new AgentManager({
    catalog: [OPENCODE],
    platform,
    nodeRuntime,
    appVersion: '0.1.9',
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
    diagnostics: new Diagnostics(),
    launcher: { launch: () => mockRun() },
    probeCli: async () => ({ version: '2.0.32' }),
    runProgram: async ({ args }) => {
      if (args.includes('/api/integration')) {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(1024),
          stdout: integrationsJson,
        }
      }
      if (args.includes('/api/experimental/usage/limits')) {
        const output = new TextRing(1024)
        output.push('HTTP 404 Not Found\n')
        return {
          code: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          output,
          stdout: '',
        }
      }
      if (args.includes('/api/credential')) {
        if (failCredentials) {
          return {
            code: 1,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(1024),
            stdout: '',
          }
        }
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(1024),
          stdout: credentialsJson,
        }
      }
      return {
        code: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        output: new TextRing(1024),
        stdout: '',
      }
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  const accountChanges: string[] = []
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: (id) => {
      accountChanges.push(id)
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  // First refresh sees openai (usage state: unsupported) with active: true.
  await agents.refreshAccount('opencode', { force: true })
  expect(
    agents.status('opencode').providers?.find((p) => p.id === 'openai')?.accounts[0]?.active,
  ).toBe(true)
  accountChanges.length = 0

  // Second refresh fails credential export so active is omitted on openai (still usage state: unsupported).
  failCredentials = true
  await agents.refreshAccount('opencode', { force: true })
  expect(
    agents.status('opencode').providers?.find((p) => p.id === 'openai')?.accounts[0]?.active,
  ).toBe(true)
  expect(accountChanges).toEqual([])
})

it('defers Antigravity limits reads while busy, flushes without a live runtime once idle, and honors force', async () => {
  const root = await tempFolder('sarto-agy-defer-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const agy = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  await writeFile(agy, '')
  await chmod(agy, 0o755)
  // Sign-in state file so readAntigravityLimits knows agy uses Google OAuth without spawning ACP.
  const stateDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    path.join(stateDir, 'acp-auth-state.json'),
    JSON.stringify({ methodId: 'oauth-personal' }),
  )
  const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(root)
  try {
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const usageCalls: string[][] = []
    let busy = 1

    const settings: HostSettings = {
      ...DEFAULT_SETTINGS,
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true, binaryPath: agy } },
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

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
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
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockRun() },
      probeCli: async () => ({ version: '1.5.17' }),
      runProgram: async ({ args }) => {
        usageCalls.push([...args])
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(64),
          stdout: JSON.stringify(args.includes('/usage') ? agyUsage : agyCredits),
        }
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      busySessions: () => busy,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    // Non-forced read defers while a session is busy.
    await agents.refreshLimits('antigravity')
    expect(usageCalls).toEqual([])

    // Becoming idle flushes the deferred read even with no live ACP runtime.
    busy = 0
    agents.sessionActivityChanged('antigravity')
    await vi.waitFor(() => {
      expect(agents.status('antigravity').limits.length).toBeGreaterThan(0)
    })
    expect(usageCalls.map((a) => a[1])).toEqual(['/usage', '/credits'])

    // A forced read still runs even while sessions are busy.
    usageCalls.length = 0
    busy = 1
    await agents.refreshLimits('antigravity', { force: true })
    expect(usageCalls.map((a) => a[1])).toEqual(['/usage', '/credits'])
  } finally {
    homedirSpy.mockRestore()
  }
})

it('re-probes Antigravity plan tier on forced refresh when idle, uses agy usage --json on 1.5.22+, and never breaks on probe failure', async () => {
  const root = await tempFolder('sarto-agy-plan-probe-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const agyPath = path.join(binDir, 'agy')
  await writeFile(agyPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const stateDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    path.join(stateDir, 'acp-auth-state.json'),
    JSON.stringify({ methodId: 'oauth-personal' }),
  )

  const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(root)
  try {
    const platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true } },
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

    let currentPlan = 'Antigravity Starter Quota'
    let failLaunch = false
    let starts = 0
    let live = 0
    const usageCalls: string[][] = []

    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        const boundPlan = currentPlan
        starts++
        const conn = {
          unpromptedSessions: true,
          isClosed: false,
          closed: new Promise<void>(() => {}),
          initialize: async () => ({
            name: 'Google Antigravity',
            version: '1.5.23',
            protocolVersion: 1,
            authMethods: [],
            capabilities: {
              loadSession: false,
              resumeSession: false,
              closeSession: false,
              deleteSession: false,
              forkSession: false,
              forkAtMessage: false,
              listSessions: false,
              ownTitles: null,
              logout: false,
              authStatus: false,
              steering: false,
              mcpHttp: false,
              mcpSse: false,
              mcpStdio: false,
              prompt: { image: false, audio: false, embeddedContext: false },
            },
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          newSession: async () => {
            ctx.hooks.account?.({ kind: 'account', label: boundPlan, email: 'same@example.com' })
            return { sessionId: `probe-${starts}`, config: [], commands: [] }
          },
          loadSession: async () => {
            throw new Error('unused')
          },
          prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
          cancel: async () => {},
          setConfigOption: async () => [],
          closeSession: async () => {},
          removeHidden: async () => {},
          register: () => {},
          unregister: () => {},
          close: () => {},
        } as unknown as AgentConnection
        return conn
      },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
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
      diagnostics: new Diagnostics(),
      drivers: { acp: driver },
      launcher: {
        launch: () => {
          if (failLaunch) throw new Error('agy acp failed to launch')
          return mockRun()
        },
      },
      probeCli: async () => ({ version: '1.5.23' }),
      runProgram: async ({ args }) => {
        usageCalls.push([...args])
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(64),
          stdout: JSON.stringify(args[0] === 'usage' ? agyUsage : agyCredits),
        }
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => live,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    await agents.ensureReady('antigravity')
    expect(starts).toBe(1)

    // Upgrade plan while a live session is active: forced refresh uses `agy usage --json` and does not restart ACP.
    currentPlan = 'Google AI Ultra'
    live = 1
    await agents.refreshLimits('antigravity', { force: true })
    expect(starts).toBe(1)
    expect(usageCalls[0]).toEqual(['usage', '--json'])
    expect(agents.status('antigravity').limits.length).toBeGreaterThan(0)

    // Once idle, forced refresh restarts the idle ACP process, probes the new plan, and keeps the freshly read limits.
    live = 0
    await agents.refreshLimits('antigravity', { force: true })
    expect(starts).toBe(2)
    expect(agents.status('antigravity').account?.label).toBe('Google AI Ultra')
    expect(agents.status('antigravity').limits.length).toBeGreaterThan(0)

    // A failing plan probe leaves the agent usable (not `failed`) and still applies limits.
    failLaunch = true
    await agents.refreshLimits('antigravity', { force: true })
    expect(agents.status('antigravity').state).not.toBe('failed')
    expect(agents.status('antigravity').account?.label).toBe('Google AI Ultra')
    expect(agents.status('antigravity').limits.length).toBeGreaterThan(0)
  } finally {
    homedirSpy.mockRestore()
  }
})

it('guards probeAntigravityPlan against external liveSources/hiddenReads and handles concurrent refreshLimits cleanly', async () => {
  const root = await tempFolder('sarto-agy-concurrency-')
  const binDir = path.join(root, 'bin')
  await mkdir(binDir, { recursive: true })
  const agyPath = path.join(binDir, 'agy')
  await writeFile(agyPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const stateDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    path.join(stateDir, 'acp-auth-state.json'),
    JSON.stringify({ methodId: 'oauth-personal' }),
  )

  const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(root)
  try {
    const platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true } },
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

    let starts = 0
    let failUsage = false
    let holdUsage: (() => Promise<void>) | null = null
    let holdOptionsSession: (() => Promise<void>) | null = null
    const usageCalls: string[][] = []

    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        starts++
        return {
          unpromptedSessions: true,
          isClosed: false,
          closed: new Promise<void>(() => {}),
          initialize: async () => ({
            name: 'Google Antigravity',
            version: '1.5.23',
            protocolVersion: 1,
            authMethods: [],
            capabilities: {
              loadSession: false,
              resumeSession: false,
              closeSession: false,
              deleteSession: false,
              forkSession: false,
              forkAtMessage: false,
              listSessions: false,
              ownTitles: null,
              logout: false,
              authStatus: false,
              steering: false,
              mcpHttp: false,
              mcpSse: false,
              mcpStdio: false,
              prompt: { image: false, audio: false, embeddedContext: false },
            },
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          newSession: async () => {
            if (holdOptionsSession) await holdOptionsSession()
            ctx.hooks.account?.({
              kind: 'account',
              label: `Plan-${starts}`,
              email: 'same@example.com',
            })
            return { sessionId: `probe-${starts}`, config: [], commands: [] }
          },
          loadSession: async () => {
            throw new Error('unused')
          },
          prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
          cancel: async () => {},
          setConfigOption: async () => [],
          closeSession: async () => {},
          removeHidden: async () => {},
          register: () => {},
          unregister: () => {},
          close: () => {},
        } as unknown as AgentConnection
      },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.1.9',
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
      diagnostics: new Diagnostics(),
      drivers: { acp: driver },
      launcher: { launch: () => mockRun() },
      probeCli: async () => ({ version: '1.5.23' }),
      runProgram: async ({ args }) => {
        usageCalls.push([...args])
        if (holdUsage) await holdUsage()
        if (failUsage) {
          return {
            code: 1,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(64),
            stdout: 'usage error',
          }
        }
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(64),
          stdout: JSON.stringify(args[0] === 'usage' ? agyUsage : agyCredits),
        }
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    await agents.ensureReady('antigravity')
    expect(starts).toBe(1)

    // 1. An active external liveSource (e.g. remote/hosted run) keeps probeAntigravityPlan from stopping the process.
    let externalLive = 1
    agents.addLiveSessions(() => externalLive)
    await agents.refreshLimits('antigravity', { force: true })
    expect(starts).toBe(1)
    externalLive = 0

    // 2. An in-flight hidden options read (`hiddenReads > 0`) also keeps probeAntigravityPlan from killing the runtime.
    let releaseOptions!: () => void
    holdOptionsSession = () => new Promise<void>((resolve) => (releaseOptions = resolve))
    const optionsReading = agents.readOptions('antigravity')
    await vi.waitFor(() => expect(holdOptionsSession).not.toBeNull())
    // Give `readOptions` a microtask to enter `hiddenReads += 1` + `newSession`.
    await new Promise((resolve) => setTimeout(resolve, 10))
    await agents.refreshLimits('antigravity', { force: true })
    expect(starts).toBe(1)
    holdOptionsSession = null
    releaseOptions()
    await optionsReading

    // 3. Concurrent forced `refreshLimits` calls coalesce into one plan-probing run, and both reject when it fails.
    usageCalls.length = 0
    failUsage = true
    let releaseUsage!: () => void
    holdUsage = () => new Promise<void>((resolve) => (releaseUsage = resolve))
    const forced1 = agents.refreshLimits('antigravity', { force: true })
    await vi.waitFor(() => expect(usageCalls).toHaveLength(1))
    const forced2 = agents.refreshLimits('antigravity', { force: true })
    releaseUsage()
    await expect(forced1).rejects.toThrow()
    await expect(forced2).rejects.toThrow()
    expect(usageCalls).toHaveLength(1)

    // 4. A forced refresh arriving while a non-plan-probing refresh is in flight upgrades to run plan probing afterward.
    failUsage = false
    usageCalls.length = 0
    let releaseNonProbe!: () => void
    let gated = true
    holdUsage = async () => {
      if (!gated) return
      gated = false
      await new Promise<void>((resolve) => (releaseNonProbe = resolve))
    }
    const nonProbe = agents.refreshLimits('antigravity', { force: true, probePlan: false })
    await vi.waitFor(() => expect(usageCalls).toHaveLength(1))
    const upgraded = agents.refreshLimits('antigravity', { force: true, probePlan: true })
    releaseNonProbe()
    await nonProbe
    await upgraded
    expect(starts).toBe(2)
    expect(agents.status('antigravity').account?.label).toBe('Plan-2')
  } finally {
    homedirSpy.mockRestore()
  }
})
