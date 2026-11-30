import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { ConfigOption, ThreadEntry, TurnUsage } from '@shared/thread'
import type { AgentManager } from './agents'
import type { PromptResult, SessionTarget } from './connection'
import { Diagnostics } from './diagnostics'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager, type SessionEvents } from './sessions'
import { returnedFile, sessionsFile } from './storage'
import type { ThreadPage } from './threads/model'
import type { ThreadStore } from './threads/store'
import type { UsageRow } from './usage/model'
import { Pricing } from './usage/pricing'
import { buildTurnUsage, type TurnRow } from './usage/record'

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-turn-usage-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

const log = () => {}
const pricing = new Pricing()

function modelConfig(value: string): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value,
      choices: [
        { value: 'sonnet', name: 'Sonnet', modelId: 'claude-sonnet-4-5' },
        { value: 'custom', name: 'Custom', modelId: 'custom-unpriced-model' },
      ],
    },
  ]
}

async function setupSession(options: {
  account?: AgentAccount | null
  initialModel?: string
  turns?: PromptResult[]
  storedPage?: ThreadPage | null
  sessionTurnUsage?: (
    sessionId: string,
    turnEntryIds?: readonly string[],
  ) => Promise<Record<string, TurnUsage>>
}) {
  const repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
  let clock = 1_700_000_000_000
  const config = modelConfig(options.initialModel ?? 'sonnet')
  const targets = new Map<string, SessionTarget>()
  const queue = [...(options.turns ?? [])]
  const recorded: UsageRow[] = []

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (acpId: string, target: SessionTarget) => {
      targets.set(acpId, target)
    },
    unregister: (acpId: string) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    newSession: async () => ({ sessionId: 'acp-1', config }),
    setConfigOption: async () => config,
    prompt: async (): Promise<PromptResult> => {
      clock += 2500
      const next = queue.shift()
      if (!next) throw new Error('Unexpected prompt call')
      return next
    },
    cancel: async () => {},
    closeSession: async () => {},
  }
  const runtime = {
    init: {
      name: 'Agent',
      version: '1.0.0',
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: false,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: 'sent' as const,
        logout: false,
        steering: false,
        mcpHttp: false,
        mcpSse: false,
        mcpStdio: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
      authMethods: [],
      raw: {},
    },
    connection,
  }
  const agents = {
    has: () => true,
    name: () => 'Agent',
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    authRequired: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, c: ConfigOption[]) => c,
    status: () => ({
      capabilities: runtime.init.capabilities,
      limits: [],
      account: options.account ?? null,
    }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    hasContext: () => false,
    refreshLimits: async () => {},
    runtime: () => runtime,
    ensureReady: async () => runtime,
  } as unknown as AgentManager

  const threadStore =
    options.storedPage !== undefined
      ? ({
          load: async () => null,
          page: async () => options.storedPage ?? null,
          tail: async () => options.storedPage ?? null,
          write: async () => {},
          delete: async () => {},
        } as unknown as ThreadStore)
      : null

  const sessionTurnUsage = vi.fn(options.sessionTurnUsage ?? (async () => ({})))
  // As the usage worker answers, at the bundled prices.
  const priceTurn = vi.fn(async (rows: TurnRow[], subscription: boolean | undefined) =>
    buildTurnUsage(rows, (model) => pricing.resolve(model)?.prices ?? null, {
      ...(subscription !== undefined ? { subscription } : {}),
      pricesAsOf: pricing.asOf,
    }),
  )

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: threadStore,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    usage: {
      record: (rows) => recorded.push(...rows),
      syncAgents: async () => {},
      priceTurn,
      sessionTurnUsage,
    },
    events: new Proxy(
      {},
      {
        get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
      },
    ) as unknown as SessionEvents,
    settings: () => ({ startModes: {}, promptSuggestions: false, sessionTitles: false }) as never,
    now: () => clock,
  })
  managers.push(sessions)
  await sessions.load()

  return { sessions, repo, recorded, sessionTurnUsage, priceTurn }
}

type TurnEnd = Extract<ThreadEntry, { kind: 'turn_end' }>

async function pricedTurnEnd(sessions: SessionManager, sessionId: string): Promise<TurnEnd> {
  let end: TurnEnd | undefined
  await vi.waitFor(async () => {
    const snap = await sessions.snapshot(sessionId)
    end = snap.entries.find((entry): entry is TurnEnd => entry.kind === 'turn_end')
    expect(end?.usage).toBeDefined()
  })
  return end!
}

describe('SessionManager turn_end usage', () => {
  it('puts the priced usage by model, with the subscription flag, on a finished turn', async () => {
    const { sessions, repo, recorded } = await setupSession({
      account: { kind: 'account', label: 'Claude Max', email: 'dev@example.com' },
      turns: [
        {
          stopReason: 'end_turn',
          tokens: null,
          models: [
            {
              model: 'claude-sonnet-4-5',
              tokens: {
                total: 10_500,
                input: 1000,
                output: 500,
                thought: null,
                cacheRead: 8000,
                cacheWrite: 1000,
              },
            },
          ],
        },
      ],
    })

    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    await sessions.prompt(created.id, [{ type: 'text', text: 'Summarize the changes.' }])
    const end = await pricedTurnEnd(sessions, created.id)

    expect(end.usage!.subscription).toBe(true)
    expect(end.usage!.costUsd).toBeGreaterThan(0)
    expect(end.usage!.models).toHaveLength(1)
    expect(end.usage!.models[0]).toMatchObject({
      model: 'claude-sonnet-4-5',
      input: 1000,
      output: 500,
      cacheRead: 8000,
      cacheWrite: 1000,
    })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.key).toBe(`ob:${created.id}:${end.id}:claude-sonnet-4-5`)
  })

  it("prices by the chosen option's modelId when the agent reports only the turn's tokens", async () => {
    const { sessions, repo, recorded } = await setupSession({
      account: { kind: 'api_key', label: 'Anthropic API key', email: null },
      turns: [
        {
          stopReason: 'end_turn',
          tokens: {
            total: 3500,
            input: 1000,
            output: 500,
            thought: null,
            cacheRead: 2000,
            cacheWrite: 0,
          },
          models: [],
        },
      ],
    })

    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    await sessions.prompt(created.id, [{ type: 'text', text: 'Hi' }])
    const end = await pricedTurnEnd(sessions, created.id)

    expect(end.usage!.subscription).toBe(false)
    expect(end.usage!.models[0]!.model).toBe('claude-sonnet-4-5')
    expect(end.usage!.costUsd).toBeGreaterThan(0)
    expect(recorded[0]!.model).toBe('claude-sonnet-4-5')
  })

  const hydratedUsage: TurnUsage = {
    models: [
      {
        model: 'claude-sonnet-4-5',
        input: 1200,
        output: 300,
        cacheRead: 4000,
        cacheWrite: 500,
        costUsd: 0.014,
      },
    ],
    costUsd: 0.014,
  }

  /** A session stored before its turn_end carried usage, which the record still has. */
  async function legacySession(account: AgentAccount | null = null) {
    const storedPage = {
      head: { agentId: 'claude-code', acpSessionId: 'acp-legacy' },
      session: { title: 'Legacy', config: [], commands: [], usage: null },
      entries: [
        { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Old prompt' }], at: 100 },
        {
          kind: 'agent',
          id: 'e:2',
          markdown: 'Old answer',
          attachments: [],
          streaming: false,
          at: 200,
        },
        { kind: 'turn_end', id: 'e:3', stopReason: 'end_turn', durationMs: 4000 },
      ],
      from: 0,
      older: null,
      plan: null,
    } as unknown as ThreadPage

    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        {
          id: 'legacy-session',
          agentId: 'claude-code',
          acpSessionId: 'acp-legacy',
          projectPath: repo,
          title: 'Legacy',
          createdAt: 100,
          updatedAt: 200,
          lastViewedAt: 200,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    } as never)
    await file.flush()

    const setup = await setupSession({
      account,
      storedPage,
      sessionTurnUsage: async () => ({ 'e:3': hydratedUsage }),
    })
    return { ...setup, storedPage }
  }

  it('fills stored turn_end entries without usage from the record, and asks only for missing page ids', async () => {
    const { sessions, sessionTurnUsage, storedPage } = await legacySession()

    const snap = await sessions.snapshot('legacy-session')
    expect(sessionTurnUsage).toHaveBeenCalledTimes(1)
    expect(sessionTurnUsage).toHaveBeenCalledWith('legacy-session', ['e:3'])
    const end = snap.entries.find((entry): entry is TurnEnd => entry.kind === 'turn_end')
    expect(end?.usage).toEqual(hydratedUsage)

    sessionTurnUsage.mockClear()
    const older = await sessions.page('legacy-session', 10)
    expect(sessionTurnUsage).toHaveBeenCalledWith('legacy-session', ['e:3'])
    expect(older.entries.find((entry) => entry.kind === 'turn_end')).toMatchObject({
      usage: hydratedUsage,
    })

    sessionTurnUsage.mockClear()
    storedPage.entries[2] = {
      kind: 'turn_end',
      id: 'e:3',
      stopReason: 'end_turn',
      durationMs: 4000,
      usage: hydratedUsage,
    }
    await sessions.snapshot('legacy-session')
    expect(sessionTurnUsage).not.toHaveBeenCalled()
  })

  it("marks filled usage as a subscription's from the agent's account now", async () => {
    const { sessions } = await legacySession({
      kind: 'account',
      label: 'Claude Max',
      email: 'dev@example.com',
    })
    const snap = await sessions.snapshot('legacy-session')
    const end = snap.entries.find((entry): entry is TurnEnd => entry.kind === 'turn_end')
    expect(end?.usage).toEqual({ ...hydratedUsage, subscription: true })
  })
})
