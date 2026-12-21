import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption } from '@shared/thread'
import { AgentOptionsStore, type AgentOptionsFile } from './agent-options'
import type { ExitInfo, SpawnedAgent } from './agent-process'
import { AgentManager } from './agents'
import { ANTIGRAVITY } from './agents/antigravity'
import { CLAUDE_CODE } from './agents/claude-code'
import { CLINE } from './agents/cline'
import { CODEBUDDY } from './agents/codebuddy'
import { CODEX } from './agents/codex'
import { DEVIN } from './agents/devin'
import { OPENCODE } from './agents/opencode'
import agyUsage from './vendor-usage/fixtures/agy-usage.json'
import { formatCommand } from './quote'
import type { AgentDefinition, DetectContext, Detection } from './catalog'
import type { AgentConnection, AgentInit, ConnectionHooks, SessionOptions } from './connection'
import { Diagnostics } from './diagnostics'
import type { AgentDriver, DriverContext } from './driver'
import { TextRing } from './ring'
import { EnvironmentService } from './shell-env'
import { SpawnRetryAbortedError } from './spawn-retry'
import type { JsonFile } from './storage'
import { tempFolder } from './testing/temp'

function makeSettings(patch: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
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
    ...patch,
  }
}

function mockInit(overrides: Partial<AgentInit> = {}): AgentInit {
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
    },
    authMethods: [],
    raw: {},
    ...overrides,
  }
}

function mockSpawned(): SpawnedAgent {
  let exit!: () => void
  const exited = new Promise<ExitInfo>((resolve) => {
    exit = () => resolve({ code: 0, signal: null })
  })
  let stopped = false
  return {
    pid: 4242,
    startedAt: Date.now(),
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
}

function availableBinaryDetection(command: string, args: string[] = ['acp']): Detection {
  return {
    state: 'available',
    spec: {
      command,
      args,
      env: {},
      shell: false,
      display: { command, args, env: {} },
    },
    adapter: null,
  }
}

async function makeOptionsStore(dir: string): Promise<AgentOptionsStore> {
  let saved: AgentOptionsFile = { version: 1, agents: {} }
  const file = {
    file: path.join(dir, 'agent-options.json'),
    load: async () => saved,
    save: (next: AgentOptionsFile) => {
      saved = next
    },
    flush: async () => {},
  } as unknown as JsonFile<AgentOptionsFile>
  const store = new AgentOptionsStore({ file, changed: () => {} })
  await store.load()
  return store
}

function makeEnv(baseEnv: Record<string, string>, platform: 'darwin' | 'linux' | 'win32') {
  const nodeRuntime = { command: process.execPath, env: {} }
  return new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv,
    resolve: async ({ baseEnv: current }) => ({
      env: current,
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
}

describe('Claude Code CLAUDE_CODE_OAUTH_TOKEN profile isolation (#8060)', () => {
  it('skips .claude.json fallback for OAuth token agents, clears stale restored tier/email, and rejects mismatched .claude.json email', async () => {
    const root = await tempFolder('sarto-claude-oauth-')
    const home = path.join(root, 'home')
    const tokenDir = path.join(root, 'token-dir')
    const mismatchDir = path.join(root, 'mismatch-dir')
    const cliPath = path.join(root, 'claude')
    const sdkPath = path.join(root, 'claude-sdk.mjs')
    await mkdir(path.join(home, '.claude'), { recursive: true })
    await mkdir(tokenDir, { recursive: true })
    await mkdir(mismatchDir, { recursive: true })
    await writeFile(cliPath, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(cliPath, 0o755)
    await writeFile(sdkPath, 'export {}\n', 'utf8')

    const staleProfile = JSON.stringify({
      oauthAccount: {
        emailAddress: 'alice@example.com',
        planDisplayName: 'Claude Max',
        organizationRateLimitTier: 'default_claude_max_5x',
      },
    })
    await writeFile(path.join(home, '.claude.json'), staleProfile, 'utf8')
    await writeFile(path.join(tokenDir, '.claude.json'), staleProfile, 'utf8')
    await writeFile(path.join(mismatchDir, '.claude.json'), staleProfile, 'utf8')
    await writeFile(
      path.join(tokenDir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-token-b' } }),
      'utf8',
    )

    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const env = makeEnv({ PATH: '/usr/bin', HOME: home, USERPROFILE: home }, platform)
    env.setConfigFolders({
      'claude-code~token': { variable: 'CLAUDE_CONFIG_DIR', path: tokenDir },
      'claude-code~mismatch': { variable: 'CLAUDE_CONFIG_DIR', path: mismatchDir },
    })
    const now = Date.now()
    const claudeDriver: AgentDriver = {
      kind: 'hosted',
      reads: { limits: true },
      connect: (ctx) => {
        const isToken = ctx.env.CLAUDE_CONFIG_DIR === tokenDir
        const isMismatch = ctx.env.CLAUDE_CONFIG_DIR === mismatchDir
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => mockInit({ name: 'Claude Code', version: '2.1.353' }),
          readLimits: async (): Promise<PlanLimit[]> => {
            if (isMismatch) {
              ctx.hooks.account({ kind: 'account', label: 'Claude', email: 'bob@example.com' })
            } else {
              ctx.hooks.account({ kind: 'account', label: 'Claude', email: null })
            }
            return [
              {
                window: 'seven_day',
                label: 'Weekly',
                usedPercent: isToken ? 87 : 19,
                resetsAt: now + 86_400_000,
                state: 'ok',
                observedAt: now,
              },
            ]
          },
          close: () => {},
        } as unknown as AgentConnection
      },
    }

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env,
      homeDir: home,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('hosted harness should not spawn process launcher')
        },
      },
      drivers: { 'claude-sdk': claudeDriver },
      settings: () =>
        makeSettings({
          agents: { 'claude-code': { enabled: true } },
          addedAgents: [
            {
              id: 'claude-code~token',
              name: 'Claude Token',
              configDir: tokenDir,
              created: true,
            },
            {
              id: 'claude-code~mismatch',
              name: 'Claude Bob',
              configDir: mismatchDir,
              created: true,
            },
          ],
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        state: 'available',
        spec: {
          command: sdkPath,
          args: [],
          env: { CLAUDE_CODE_EXECUTABLE: cliPath },
          shell: false,
          display: { command: sdkPath, args: [], env: {} },
          cli: cliPath,
        },
        adapter: null,
        cli: { path: cliPath, version: '2.1.353', variable: null, problem: null },
      }),
      runProgram: async (run) => {
        const isToken = run.env.CLAUDE_CONFIG_DIR === tokenDir
        const isMismatch = run.env.CLAUDE_CONFIG_DIR === mismatchDir
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: isToken ? 'oauth_token' : 'claude.ai',
            apiProvider: 'firstParty',
            ...(isMismatch ? { email: 'bob@example.com' } : {}),
          }),
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    // Seed stale restored tier/email on token agent before detection.
    agents.restore({
      version: 1,
      agents: {
        'claude-code~token': {
          account: {
            kind: 'account',
            label: 'Claude Max',
            email: 'alice@example.com',
            tier: '5x',
          },
          limits: [],
        },
      },
    })

    try {
      await agents.list()
      await agents.refreshAccount('claude-code', { force: true })
      await agents.refreshAccount('claude-code~token', { force: true })
      await agents.refreshAccount('claude-code~mismatch', { force: true })

      // Normal OAuth login enriches from .claude.json.
      await vi.waitFor(() => {
        expect(agents.status('claude-code').account).toEqual({
          kind: 'account',
          label: 'Claude Max',
          email: 'alice@example.com',
          tier: '5x',
        })
      })
      await new Promise((resolve) => setTimeout(resolve, 30))

      // Token agent ignores .claude.json and drops stale email/tier.
      expect(agents.status('claude-code~token').account).toEqual({
        kind: 'account',
        label: 'Claude',
        email: null,
      })
      expect(agents.status('claude-code~token').limits[0]?.usedPercent).toBe(87)

      // Mismatched .claude.json email does not apply alice's plan/tier onto bob.
      expect(agents.status('claude-code~mismatch').account).toEqual({
        kind: 'account',
        label: 'Claude',
        email: 'bob@example.com',
      })
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Codex credit-covered extraUsage & turn hooks (#6812)', () => {
  it('tracks extraUsage across noteCodexTurnSucceeded, rolling setLimit, codexCredits hook, and noteCodexLimitRejected', async () => {
    const root = await tempFolder('sarto-codex-credits-')
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    let capturedHooks: ConnectionHooks | null = null
    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockSpawned() },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          reads: { limits: true },
          connect: (_transport, ctx) => {
            capturedHooks = ctx.hooks
            return {
              closed: new Promise<void>(() => {}),
              isClosed: false,
              initialize: async () => mockInit({ name: 'codex', version: '0.175.0' }),
              readLimits: async () => [],
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection('/usr/bin/codex', ['app-server']),
        cli: { path: '/usr/bin/codex', version: '0.175.0', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      await agents.ensureReady('codex')
      expect(capturedHooks).not.toBeNull()

      const baseNow = 1_800_000_000_000
      const nextWeek = baseNow + 5 * 24 * 60 * 60 * 1000
      capturedHooks!.account({ kind: 'account', label: 'ChatGPT Pro', email: 'pro@example.com' })
      capturedHooks!.balances?.([{ label: 'Balance', amount: 120, currency: 'credits' }])
      capturedHooks!.codexCredits?.('available', baseNow)

      const weekly: PlanLimit = {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt: nextWeek,
        state: 'reached',
        observedAt: baseNow,
      }
      const spark: PlanLimit = {
        window: 'seven_day_spark',
        label: 'Weekly · GPT-5.3-Codex-Spark',
        usedPercent: 100,
        resetsAt: nextWeek,
        state: 'reached',
        observedAt: baseNow,
      }
      agents.setLimit('codex', weekly)
      agents.setLimit('codex', spark)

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

      // 1. Successful turn covers matching weekly window only.
      agents.noteCodexTurnSucceeded('codex', {
        model: modelOption,
        turnStartedAt: baseNow + 1_000,
        now: baseNow + 5_000,
      })
      expect(agents.status('codex').limits.find((l) => l.window === 'seven_day')).toMatchObject({
        state: 'reached',
        extraUsage: true,
        observedAt: baseNow + 5_000,
      })
      expect(
        agents.status('codex').limits.find((l) => l.window === 'seven_day_spark')?.extraUsage,
      ).toBeUndefined()

      // 2. Rolling setLimit for same exhausted period preserves extraUsage.
      agents.setLimit('codex', { ...weekly, observedAt: baseNow + 10_000 })
      expect(agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage).toBe(
        true,
      )

      // 3. noteCodexLimitRejected revokes extraUsage.
      agents.noteCodexLimitRejected('codex', baseNow + 15_000)
      expect(
        agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage,
      ).toBeUndefined()

      // 4. codexCredits('unavailable') during turn prevents re-enabling extraUsage.
      capturedHooks!.balances?.([])
      capturedHooks!.codexCredits?.('unavailable', baseNow + 21_000)
      agents.noteCodexTurnSucceeded('codex', {
        model: modelOption,
        turnStartedAt: baseNow + 20_000,
        now: baseNow + 25_000,
      })
      expect(
        agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage,
      ).toBeUndefined()

      // 5. Re-enable with credits available, then verify codexCredits('unavailable') revokes it.
      capturedHooks!.codexCredits?.('available', baseNow + 26_000)
      agents.noteCodexTurnSucceeded('codex', {
        model: modelOption,
        turnStartedAt: baseNow + 26_000,
        now: baseNow + 27_000,
      })
      expect(agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage).toBe(
        true,
      )
      capturedHooks!.codexCredits?.('unavailable', baseNow + 28_000)
      expect(
        agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage,
      ).toBeUndefined()
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Antigravity busy ACP /usage guard, isolated probes, options deferral, shrink & balances (#6288, #6451, #6644, #6717, #7288)', () => {
  it('uses in-process readLiveLimits on agy >= 1.5.31 without looping, defers options while busy, preserves balances, and passes allowAgyShrink on quota group shrink', async () => {
    const root = await tempFolder('sarto-agy-all-')
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const agyBin = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(agyBin, '#!/bin/sh\n', 'utf8')
    await chmod(agyBin, 0o755)
    const stateDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, 'acp-auth-state.json'),
      JSON.stringify({ methodId: 'oauth-personal' }),
    )

    const optionsStore = await makeOptionsStore(root)
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    let capturedHooks: ConnectionHooks | null = null
    let activeTurns = 1
    let readLiveLimitsCalls = 0
    let liveLimitsResult: PlanLimit[] = []
    let hiddenProbes = 0
    let cliUsageCalls = 0
    const optionsSeenCalls: Array<{
      config: ConfigOption[]
      options?: { allowAgyShrink?: boolean }
    }> = []

    const geminiModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-3-flash',
      choices: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
    }
    const fullModels: ConfigOption = {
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
    optionsStore.started('antigravity', [fullModels], path.join(root, 'reports'))

    const diagnostics = new Diagnostics()
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: binDir, HOME: root, USERPROFILE: root }, platform),
      homeDir: root,
      diagnostics,
      options: optionsStore,
      launcher: { launch: () => mockSpawned() },
      drivers: {
        acp: {
          kind: 'process',
          connect: (_transport, ctx) => {
            capturedHooks = ctx.hooks
            return {
              closed: new Promise<void>(() => {}),
              isClosed: false,
              unpromptedSessions: true,
              initialize: async () => mockInit({ name: 'agy', version: '1.5.31' }),
              readLiveLimits: async () => {
                readLiveLimitsCalls++
                return liveLimitsResult
              },
              newSession: async (_cwd: string, opts?: SessionOptions) => {
                if (opts?.hidden === 'options') hiddenProbes++
                return { sessionId: `agy-hidden-${hiddenProbes}`, config: [geminiModels] }
              },
              removeHidden: async () => {},
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      runProgram: async ({ args }) => {
        if (args.includes('usage')) {
          cliUsageCalls++
          const geminiOnly = {
            ...agyUsage,
            command: {
              ...agyUsage.command,
              data: {
                ...agyUsage.command.data,
                groups: agyUsage.command.data.groups.slice(0, 1),
              },
            },
          }
          return {
            code: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(1024),
            stdout: JSON.stringify(geminiOnly),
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
      settings: () =>
        makeSettings({ agents: { antigravity: { enabled: true, binaryPath: agyBin } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(agyBin),
        cli: { path: agyBin, version: '1.5.31', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    const startedSpy = vi.spyOn(optionsStore, 'started')
    agents.hooks = {
      liveSessions: () => activeTurns,
      activeSessions: () => activeTurns,
      busySessions: () => activeTurns,
      activeTurnSessions: () => activeTurns,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: (id, config, folder, opts) => {
        optionsSeenCalls.push({ config, options: opts })
        optionsStore.started(id, config, folder, opts)
      },
      configChanged: () => {},
    }

    try {
      await agents.list()
      await agents.ensureReady('antigravity')
      expect(capturedHooks).not.toBeNull()

      // Seed initial balances & two quota groups via hooks (pr-7288) with a stale timestamp so
      // non-forced refreshLimits triggers immediately.
      const now = Date.now()
      const staleObservedAt = now - 10 * 60_000
      capturedHooks!.account({
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'dev@example.com',
      })
      capturedHooks!.balances?.([{ label: 'AI Credits', amount: 500, currency: 'credits' }])
      capturedHooks!.limitsObserved?.(
        [
          {
            window: 'five_hour_claude',
            label: 'Claude',
            usedPercent: 10,
            resetsAt: now + 3_600_000,
            state: 'ok',
            observedAt: staleObservedAt,
            models: ['Claude Sonnet 4.6'],
          },
          {
            window: 'five_hour_gemini',
            label: 'Gemini',
            usedPercent: 20,
            resetsAt: now + 3_600_000,
            state: 'ok',
            observedAt: staleObservedAt,
            models: ['Gemini 3 Flash'],
          },
        ],
        staleObservedAt,
      )
      expect(agents.status('antigravity').balances).toEqual([
        { label: 'AI Credits', amount: 500, currency: 'credits' },
      ])

      // 1. Busy on agy >= 1.5.31: refreshLimits runs in-process readLiveLimits once, returns empty -> defers without looping!
      liveLimitsResult = []
      await agents.refreshLimits('antigravity')
      expect(readLiveLimitsCalls).toBe(1)
      expect(cliUsageCalls).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(readLiveLimitsCalls).toBe(1)
      // Balances are preserved despite empty live read.
      expect(agents.status('antigravity').balances).toHaveLength(1)

      // 2. While busy, quota shrink observed via ACP live limits defers options probe instead of running while busy.
      liveLimitsResult = [
        {
          window: 'five_hour_gemini',
          label: 'Gemini',
          usedPercent: 25,
          resetsAt: now + 3_600_000,
          state: 'ok',
          observedAt: now + 10_000,
          models: ['Gemini 3 Flash'],
        },
      ]
      await agents.refreshLimits('antigravity', { force: true })
      expect(hiddenProbes).toBe(0)

      // 3. Once idle, sessionActivityChanged flushes deferred options refresh with allowAgyShrink: true.
      activeTurns = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(() => {
        expect(hiddenProbes).toBe(1)
      })
      expect(optionsSeenCalls.at(-1)?.options).toEqual({ allowAgyShrink: true })
      expect(startedSpy).toHaveBeenCalledTimes(1)
      // Store accepted the shrunk catalog instead of guarding against it.
      expect(
        optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
      ).toEqual([{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }])
    } finally {
      await agents.stopAll()
    }
  })

  it('passes isolatedTokenHome when Antigravity uses file-backed token storage even while busy (#6288)', async () => {
    const root = await tempFolder('sarto-agy-file-storage-')
    const binDir = path.join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const agyBin = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(agyBin, '#!/bin/sh\n', 'utf8')
    await chmod(agyBin, 0o755)
    const agyDir = path.join(root, '.gemini', 'antigravity-cli')
    await mkdir(path.join(agyDir, 'cache'), { recursive: true })
    await writeFile(
      path.join(agyDir, 'cache', 'acp-auth-state.json'),
      JSON.stringify({ methodId: 'oauth-personal' }),
    )
    await writeFile(
      path.join(agyDir, 'antigravity-oauth-token'),
      JSON.stringify({
        access_token: 'tok',
        refresh_token: 'ref',
        token_type: 'Bearer',
        email: 'file@example.com',
      }),
    )

    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const seenUsageHomes: Array<string | undefined> = []
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: binDir, HOME: root, USERPROFILE: root }, platform),
      homeDir: root,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockSpawned() },
      runProgram: async ({ args, env }) => {
        if (args.includes('usage')) {
          seenUsageHomes.push(env.HOME)
          return {
            code: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(1024),
            stdout: JSON.stringify(agyUsage),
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
      settings: () =>
        makeSettings({ agents: { antigravity: { enabled: true, binaryPath: agyBin } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(agyBin),
        cli: { path: agyBin, version: '1.5.25', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => 1,
      activeSessions: () => 1,
      busySessions: () => 1,
      activeTurnSessions: () => 1,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.list()
      await agents.refreshLimits('antigravity')
      // Because storageMode is 'file' and agy >= 1.5.16, usage ran in an isolated HOME even while busy!
      expect(seenUsageHomes).toHaveLength(1)
      expect(seenUsageHomes[0]).toBeDefined()
      expect(seenUsageHomes[0]).not.toBe(root)
      expect(agents.status('antigravity').limits.length).toBeGreaterThan(0)
    } finally {
      await agents.stopAll()
    }
  })
})

describe('CodeBuddy and Devin cold-start model discovery (#6241, #6742)', () => {
  it('probes CodeBuddy and Devin models on cold start and ignores empty Devin model lists', async () => {
    const root = await tempFolder('sarto-cold-discovery-')
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const optionsStore = await makeOptionsStore(root)
    let codebuddyProbes = 0
    let devinProbes = 0
    let devinEmpty = true
    const seenByAgent: Record<string, ConfigOption[][]> = { codebuddy: [], devin: [] }

    const agents = new AgentManager({
      catalog: [CODEBUDDY, DEVIN],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      options: optionsStore,
      launcher: { launch: () => mockSpawned() },
      drivers: {
        acp: {
          kind: 'process',
          connect: (_transport, ctx) => {
            const def = ctx.def
            return {
              closed: new Promise<void>(() => {}),
              isClosed: false,
              unpromptedSessions: true,
              initialize: async () =>
                mockInit({
                  name: def.id === 'codebuddy' ? 'CodeBuddy' : 'Devin',
                  version: def.id === 'codebuddy' ? '2.191.1' : '0.14.1',
                }),
              request: async () =>
                def.id === 'codebuddy'
                  ? { userInfo: { userId: 'u1', userName: 'dev@example.com' } }
                  : {},
              newSession: async () => {
                if (def.id === 'codebuddy') {
                  codebuddyProbes++
                  return {
                    sessionId: `cb-${codebuddyProbes}`,
                    config: [
                      {
                        id: 'model',
                        name: 'Model',
                        category: 'model',
                        type: 'select',
                        value: 'auto',
                        choices: [{ value: 'auto', name: 'Auto' }],
                      },
                    ],
                  }
                }
                devinProbes++
                return {
                  sessionId: `dv-${devinProbes}`,
                  config: devinEmpty
                    ? [
                        {
                          id: 'model',
                          name: 'Model',
                          category: 'model',
                          type: 'select',
                          value: '',
                          choices: [],
                        },
                      ]
                    : [
                        {
                          id: 'model',
                          name: 'Model',
                          category: 'model',
                          type: 'select',
                          value: 'devin-v2',
                          choices: [{ value: 'devin-v2', name: 'Devin v2' }],
                        },
                      ],
                }
              },
              removeHidden: async () => {},
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      settings: () =>
        makeSettings({
          agents: {
            codebuddy: { enabled: true },
            devin: { enabled: true },
          },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async (def) => ({
        ...availableBinaryDetection(`/usr/bin/${def.id}`, ['--acp']),
        cli: {
          path: `/usr/bin/${def.id}`,
          version: def.id === 'codebuddy' ? '2.191.1' : '0.14.1',
          variable: null,
          problem: null,
        },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => Boolean(optionsStore.get(id)),
      optionsSeen: (id, config, folder) => {
        seenByAgent[id]?.push(config)
        optionsStore.started(id, config, folder)
      },
      configChanged: () => {},
    }

    try {
      await agents.list()
      await agents.refreshAccount('codebuddy', { force: true })
      await vi.waitFor(() => {
        expect(codebuddyProbes).toBeGreaterThanOrEqual(1)
        expect(seenByAgent.codebuddy).toHaveLength(1)
      })

      // Devin returning empty model list must not save an empty model catalog.
      await agents.refreshAccount('devin', { force: true })
      await vi.waitFor(() => {
        expect(devinProbes).toBeGreaterThanOrEqual(1)
      })
      expect(seenByAgent.devin).toEqual([])

      // Once Devin returns real models, refreshAccount populates optionsStore.
      devinEmpty = false
      await agents.refreshAccount('devin', { force: true })
      await vi.waitFor(() => {
        expect(seenByAgent.devin).toHaveLength(1)
      })
      expect(seenByAgent.devin[0]?.[0]?.choices).toEqual([{ value: 'devin-v2', name: 'Devin v2' }])
    } finally {
      await agents.stopAll()
    }
  })
})

describe('OpenCode plan limits recovery & Claude update channel (#6054, #6044)', () => {
  it('preserves restored OpenCode limits on cold-start provider usage error and resets cooldown', async () => {
    const root = await tempFolder('sarto-opencode-recovery-')
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    let failUsage = true
    const restoredLimit: PlanLimit = {
      window: 'opencode:five_hour',
      label: 'OpenCode Console · 5-hour',
      usedPercent: 35,
      resetsAt: Date.now() + 3_600_000,
      state: 'ok',
      observedAt: Date.now() - 60_000,
    }
    const agents = new AgentManager({
      catalog: [OPENCODE],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockSpawned() },
      runProgram: async ({ args }) => {
        if (args.includes('/api/integration')) {
          return {
            code: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(1024),
            stdout: JSON.stringify({
              data: [
                {
                  id: 'opencode',
                  name: 'OpenCode Console',
                  methods: [{ type: 'oauth' }],
                  connections: [
                    { type: 'credential', id: 'c1', label: 'Personal', method: 'oauth' },
                  ],
                },
              ],
            }),
          }
        }
        if (args.includes('/api/credential')) {
          return {
            code: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            output: new TextRing(1024),
            stdout: JSON.stringify({
              data: [
                {
                  id: 'c1',
                  integrationID: 'opencode',
                  active: true,
                  value: { type: 'oauth', access: 'tok_1' },
                },
              ],
            }),
          }
        }
        if (args.includes('/api/experimental/usage/limits')) {
          if (failUsage) {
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
            stdout: JSON.stringify({
              data: {
                workspace: { id: 'ws_1' },
                go: {
                  rolling: {
                    percent: 42,
                    resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                  },
                },
              },
            }),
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
      settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection('/usr/bin/opencode', ['serve']),
        cli: { path: '/usr/bin/opencode', version: '2.5.0', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.restore({
      version: 1,
      agents: { opencode: { account: null, limits: [restoredLimit] } },
    })

    try {
      await agents.list()
      await agents.refreshAccount('opencode', { force: true })
      // Restored limit survives the cold-start error, and cooldown was cleared so non-forced retry runs immediately.
      expect(agents.status('opencode').limits).toEqual([restoredLimit])

      failUsage = false
      await agents.refreshLimits('opencode')
      expect(agents.status('opencode').limits[0]?.usedPercent).toBe(42)
    } finally {
      await agents.stopAll()
    }
  })

  it('uses autoUpdatesChannel from Claude settings.json and plans `claude install <version>`', async () => {
    const root = await realpath(await tempFolder('sarto-claude-channel-'))
    const home = path.join(root, 'home')
    const claudeBin = path.join(home, '.local', 'bin', 'claude')
    await mkdir(path.join(home, '.claude'), { recursive: true })
    await mkdir(path.dirname(claudeBin), { recursive: true })
    await writeFile(claudeBin, '#!/bin/sh\necho 2.1.100\n', 'utf8')
    await chmod(claudeBin, 0o755)
    await writeFile(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ autoUpdatesChannel: 'stable' }),
      'utf8',
    )

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const checkedUrls: string[][] = []
    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: path.dirname(claudeBin), HOME: home }, platform),
      homeDir: home,
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockSpawned() },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        state: 'available',
        spec: {
          command: path.join(root, 'sdk.mjs'),
          args: [],
          env: { CLAUDE_CODE_EXECUTABLE: claudeBin },
          shell: false,
          display: { command: claudeBin, args: [], env: {} },
          cli: claudeBin,
        },
        adapter: null,
        cli: { path: claudeBin, version: '2.1.100', variable: null, problem: null },
      }),
      fetchLatest: async () => ({ adapterVersion: '0.3.400', cliVersion: '2.1.100' }),
      fetchProgramLatest: async ({ urls, parse }) => {
        checkedUrls.push([...urls])
        return parse('2.1.120\n') ?? ''
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      await agents.checkUpdates()
      expect(checkedUrls).toHaveLength(1)
      expect(checkedUrls[0]?.[0]).toMatch(/\/stable$/)
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.120',
          command: 'claude install 2.1.120',
        })
      })
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })
})

describe('pnpm 12 global install detection (#7053)', () => {
  it('detects pnpm 12 shell shims, symlink hops into global/v11, and native shim sidecars', async () => {
    if (process.platform === 'win32') return
    const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'
    const root = await realpath(await tempFolder('sarto-pnpm12-'))
    const pnpmHome = path.join(root, 'Library', 'pnpm')
    const pnpmBinDir = path.join(pnpmHome, 'bin')
    const pnpmGlobalDir = path.join(pnpmHome, 'global')
    const storeLinkBin = path.join(
      pnpmHome,
      'store',
      'v11',
      'links',
      '@opencode+cli@2.5.1',
      'node_modules',
      '@opencode',
      'cli',
      'bin',
      'opencode.exe',
    )
    const groupPkgDir = path.join(pnpmGlobalDir, 'v11', hash, 'node_modules', '@opencode')
    const groupPkgLink = path.join(groupPkgDir, 'cli')
    await mkdir(path.dirname(storeLinkBin), { recursive: true })
    await mkdir(groupPkgDir, { recursive: true })
    await mkdir(pnpmBinDir, { recursive: true })
    await writeFile(storeLinkBin, '#!/bin/sh\necho 2.5.1\n', 'utf8')
    await chmod(storeLinkBin, 0o755)
    await symlink(path.dirname(path.dirname(storeLinkBin)), groupPkgLink)

    // 1. Direct symlink through global/v11/<hash> -> store/v11/links
    const directSymlink = path.join(pnpmBinDir, 'opencode-link')
    await symlink(
      `../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
      directSymlink,
    )

    // 2. Native shim binary (> 64 KB) with `.pnpm-shim-v1-<name>-target` sidecar
    const nativeShim = path.join(pnpmBinDir, 'opencode-native')
    await writeFile(nativeShim, Buffer.alloc(70 * 1024, 0x7f))
    await chmod(nativeShim, 0o755)
    await writeFile(
      path.join(pnpmBinDir, '.pnpm-shim-v1-opencode-native-target'),
      `exe:../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
      'utf8',
    )

    const expectedCmd = formatCommand(
      {
        command: 'pnpm',
        args: ['add', '-g', '--global-dir', pnpmGlobalDir, '@opencode/cli@latest'],
      },
      'linux',
    )

    for (const cliPath of [directSymlink, nativeShim]) {
      const agents = new AgentManager({
        catalog: [OPENCODE],
        platform: 'linux',
        nodeRuntime: { command: process.execPath, env: {} },
        appVersion: '0.1.87',
        env: makeEnv({ PATH: '/nonexistent', HOME: root }, 'linux'),
        diagnostics: new Diagnostics(),
        launcher: { launch: () => mockSpawned() },
        settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
        reportsDir: path.join(root, 'reports'),
        adaptersDir: root,
        detect: async () => ({
          ...availableBinaryDetection(cliPath),
          cli: { path: cliPath, version: '2.5.1', variable: null, problem: null },
        }),
        fetchLatest: async () => ({ adapterVersion: '2.6.0', cliVersion: null }),
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })
      try {
        await agents.list()
        expect(agents.status('opencode').cli?.method).toBe('pnpm')
        await agents.checkUpdates()
        await vi.waitFor(() => {
          expect(agents.status('opencode').cli?.update).toEqual({
            version: '2.6.0',
            command: expectedCmd,
          })
        })
      } finally {
        await agents.stopAll()
      }
    }
  })
})

describe('Transient spawn EBUSY retry & abort cancellation (#7028)', () => {
  it('retries transient EBUSY via launchAsync and cleanly aborts pending launch on stopAll', async () => {
    const root = await tempFolder('sarto-spawn-retry-')
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

    // 1. Succeeds after transient EBUSY attempts.
    let attempts = 0
    const retrying = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      timings: { spawnRetryDelaysMs: [5, 10] },
      launcher: {
        launch: () => {
          attempts++
          if (attempts < 3) {
            throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY', syscall: 'spawn' })
          }
          return mockSpawned()
        },
      },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          reads: { limits: true },
          connect: () =>
            ({
              closed: new Promise<void>(() => {}),
              isClosed: false,
              initialize: async () => mockInit({ name: 'codex', version: '0.175.0' }),
              readLimits: async () => [],
              close: () => {},
            }) as unknown as AgentConnection,
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection('/usr/bin/codex', ['app-server']),
        cli: { path: '/usr/bin/codex', version: '0.175.0', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    try {
      await retrying.list()
      await retrying.ensureReady('codex')
      expect(attempts).toBe(3)
      expect(retrying.status('codex').state).toBe('ready')
    } finally {
      await retrying.stopAll()
    }

    // 2. Aborting launchAsync on stopAll leaves slot stopped/available (not failed).
    let waitingSignal: AbortSignal | undefined
    let markWaiting!: () => void
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve
    })
    const aborting = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should use launchAsync')
        },
        launchAsync: (_def, _spec, _env, _output, signal) => {
          waitingSignal = signal
          markWaiting()
          return new Promise<SpawnedAgent>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new SpawnRetryAbortedError())
            })
          })
        },
      },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          connect: () =>
            ({
              closed: new Promise<void>(() => {}),
              isClosed: false,
              initialize: async () => mockInit({ name: 'codex', version: '0.175.0' }),
              close: () => {},
            }) as unknown as AgentConnection,
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection('/usr/bin/codex', ['app-server']),
        cli: { path: '/usr/bin/codex', version: '0.175.0', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    await aborting.list()
    const starting = aborting.ensureReady('codex')
    await waiting
    await aborting.stopAll()
    await expect(starting).rejects.toThrow()
    expect(waitingSignal?.aborted).toBe(true)
    expect(aborting.status('codex').state).toBe('available')
  })
})

describe('Restoring an uninstalled harness via custom binary (#6538)', () => {
  it('re-detects and re-registers a previously uninstalled harness when uninstalled is cleared and binaryPath is set', async () => {
    const root = await tempFolder('sarto-restore-uninstalled-')
    const customBin = path.join(root, 'cline')
    await writeFile(customBin, '#!/bin/sh\necho 3.0.76\n', 'utf8')
    await chmod(customBin, 0o755)
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

    let currentSettings = makeSettings({
      agents: { cline: { enabled: false, uninstalled: true, autoUpdate: false } },
    })
    const seenOverrides: Array<string | null> = []

    const agents = new AgentManager({
      catalog: [CLINE],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      launcher: { launch: () => mockSpawned() },
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async (_def: AgentDefinition, ctx: DetectContext) => {
        seenOverrides.push(ctx.binaryOverride ?? null)
        return {
          ...availableBinaryDetection(ctx.binaryOverride ?? customBin, ['--acp']),
          cli: {
            path: ctx.binaryOverride ?? customBin,
            version: '3.0.76',
            variable: null,
            problem: null,
          },
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.detectAll()
      expect(seenOverrides).toEqual([])
      expect(agents.status('cline')).toMatchObject({
        state: 'not-installed',
        uninstalled: true,
        registered: false,
      })

      const prev = currentSettings
      currentSettings = makeSettings({
        agents: {
          cline: { enabled: true, autoUpdate: false, binaryPath: customBin },
        },
      })
      await agents.settingsChanged(prev, currentSettings)

      expect(seenOverrides).toEqual([customBin])
      expect(agents.status('cline')).toMatchObject({
        state: 'available',
        uninstalled: false,
        registered: true,
      })
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Process driver DriverContext wiring', () => {
  it('passes platform, launched process pid, and merged launchEnv with addedEnv into process driver connect', async () => {
    const root = await tempFolder('sarto-process-driver-ctx-')
    const ownHome = path.join(root, 'agy-home')
    await mkdir(ownHome, { recursive: true })
    const platform: Platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

    const captured: {
      context?: DriverContext
      launchedEnv?: Record<string, string | undefined>
    } = {}
    const spawned = mockSpawned()
    Object.defineProperty(spawned, 'pid', { value: 42424, configurable: true })

    const testDef: AgentDefinition = {
      ...ANTIGRAVITY,
      // Give the built-in slot a configVariable so ownHome(slot) resolves without slot.added,
      // exercising connect()'s launchEnv merge of slot.def.addedEnv directly.
      configVariable: 'AGY_TEST_CONFIG_DIR',
    }
    const agents = new AgentManager({
      catalog: [testDef],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.87',
      env: makeEnv({ PATH: '/usr/bin', HOME: root }, platform),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: (_def, _spec, env) => {
          captured.launchedEnv = { ...env }
          return spawned
        },
      },
      drivers: {
        acp: {
          kind: 'process',
          connect: (_transport, ctx) => {
            captured.context = ctx
            return {
              closed: new Promise<void>(() => {}),
              isClosed: false,
              initialize: async () => mockInit({ name: 'agy', version: '1.5.31' }),
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      settings: () =>
        makeSettings({
          agents: { antigravity: { enabled: true, configDir: ownHome } },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection('/usr/bin/agy'),
        cli: { path: '/usr/bin/agy', version: '1.5.31', variable: null, problem: null },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      await agents.ensureReady('antigravity')
      expect(captured.context).toBeDefined()
      expect(captured.context?.home).toBe(ownHome)
      expect(captured.context?.platform).toBe(platform)
      expect(captured.context?.process).toEqual({ pid: 42424 })
      expect(captured.context?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(captured.launchedEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    } finally {
      await agents.stopAll()
    }
  })
})
