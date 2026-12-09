// One ACP v1 connection to an agent process, through the official SDK.
//
// The host uses the SDK's `unstable` entrypoint: its client validates every
// `session/update` against the schema of the entrypoint before any handler runs, and the
// stable schema has no `subagent_update` or `session_message`, which sub-sessions need.
// Only the unstable features the architecture allows are used (subagents, the prompt
// response's `usage`, and `session/fork` with its fork point in `_meta`); nothing else
// unstable is advertised or called.

import { Readable, Writable } from 'node:stream'
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AnyMessage,
  type AuthMethod,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type McpServer as AcpMcpServer,
  type PromptResponse,
  type SessionUpdate,
  type Stream,
} from '@agentclientprotocol/sdk/unstable'
import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import type {
  AgentId,
  ConfigOption,
  PendingConfig,
  PermissionOption,
  TokenTotals,
} from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type ConnectionHooks,
  type ForkPoint,
  type ListedSession,
  type McpServer,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
} from '../connection'
import { agentEntryBefore } from '../own-entries'
import type { LaunchSpec, MovedAccounts } from '../catalog'
import type { AgentTransport, MessageTransport } from '../driver'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { planRevision } from '../plan-revision'
import {
  addEntry,
  addTokenTotals,
  isStopReason,
  mergeConfig,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import { compareVersions } from '../versions'
import {
  ANTIGRAVITY_TIER_VERSION,
  antigravityTier,
  antigravityTierSignIn,
} from '../vendor-usage/antigravity'
import {
  GOOSE_SESSION_UPDATE,
  KNOWN_UPDATES,
  chunkTokens,
  gooseCallUsage,
  mapAuthStatus,
  mapReportedAuthStatus,
  mapConfig,
  mapModelUsage,
  mapPermissionOptions,
  mapPermissionToolCall,
  mapSessionUpdate,
  mapTokenTotals,
} from './mapper'
import { compactsAgy, sentCompact } from './agy-compact'
import {
  approved,
  buildMode,
  currentMode,
  KEEP_PLANNING,
  MODE_OPTION,
  PLAN_MODE,
  planOptions,
  plansAgy,
  planWrite,
} from './agy-plan'
import {
  FULL_ACCESS,
  HELD_MODE,
  SESSION_FLAG_META,
  lacks,
  offersFullAccess,
  restoreOrder,
  withFullAccess,
} from './agy-access'
import { AgyCommands } from './agy-commands'
import { buildAgyContextBreakdown, readAgyContextEstimates } from './agy-context'
import { systemPromptMeta, takesSystemPromptAppend } from './agy-prompt'
import { AGY_ELICITATION, askInCard, asksQuestions, OpenAsks } from './agy-questions'
import {
  AgySubagents,
  agyStore,
  agyStoreFile,
  followsSubagents,
  PARENT_SESSION_META,
  type AgyStore,
} from './agy-subagents'
import { addModels, PromptChain, steersAgy, type ChainAnswer } from './agy-steering'
import {
  DEFAULT_AGY_RETRY_DELAY_MS,
  MAX_AGY_AUTO_RECOVERIES,
  parseAgyInlineError,
  recoveryPromptFor,
  waitForRetryDelay,
  type AgyInlineError,
} from './agy-recovery'
import { AcpMetrics } from './acp-metrics'
import {
  AgyTelemetry,
  agyConversationsFolder,
  agyGenerationReader,
  readsAgyTelemetry,
  type AgyGenerationReader,
} from './agy-telemetry'
import {
  agyAllowOnce,
  agyAutoAllowed,
  fromAgy,
  inWholeFile,
  onAgyOwnFiles,
  throughGateway,
  type AgyAutoAllow,
} from './agy-tools'
import { fromCodeMode } from './code-mode'
import { forkPointMeta, forksAtMessage } from './fork-point'
import {
  DELETE_AGAIN_MS,
  hiddenRemoval,
  promptsHidden,
  sessionMeta,
  type Removal,
} from './hidden-sessions'
import { askedCall, mcpNaming, ownCall, type McpNaming } from './sarto-calls'
import { ownTitles } from './own-titles'
import { DELEGATED_SIGN_IN, delegatedSignInStart, requestUrlElicitation } from './sign-in'

/** A message-level stream to an agent, from a process's stdio or an in-process agent. */
export interface AcpTransport {
  readonly stream: Stream
  close(): void
}

export function processTransport(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
): AcpTransport {
  const stream = ndJsonStream(
    Writable.toWeb(stdin as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(stdout as Readable) as ReadableStream<Uint8Array>,
  )
  return { stream, close: () => {} }
}

/** Connects an SDK `AgentApp` through an in-memory stream pair, for tests and development. */
export function inProcessTransport(app: AgentApp): AcpTransport & MessageTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const agentConnection = app.connect({ readable: toAgent.readable, writable: toClient.writable })
  return {
    kind: 'messages',
    stream: { readable: toClient.readable, writable: toAgent.writable },
    close: () => agentConnection.close(),
  }
}

/** The words for what the session router reports with a `data.reason`; the agent's own otherwise. */
function routerText(error: RequestError): string {
  const data = error.data as { reason?: unknown; folder?: unknown } | null
  if (data?.reason === 'folder_missing') {
    return t('agent.sessionFolderMissing', { folder: String(data.folder ?? '(none)') })
  }
  if (data?.reason === 'no_session_flag') return t('agent.noSessionFlag')
  return error.message
}

/** The ACP messages over what the launcher gave the driver. */
function acpTransport(transport: AcpTransport | AgentTransport): AcpTransport {
  if ('kind' in transport && transport.kind === 'stdio') {
    return processTransport(transport.stdin, transport.stdout)
  }
  return { stream: transport.stream as Stream, close: () => transport.close() }
}

/** What ACP needs to know of the agent behind it, besides the neutral hooks. */
export interface AcpOptions {
  /** The catalog's agent, whose adapter's `_meta` and hidden-session removal apply. */
  agentId?: AgentId
  /** Its name, for an error about it. */
  name?: string
  /** Accounts its vendor moved to another harness, whose refusal is no sign-in to ask for. */
  movedAccounts?: MovedAccounts
  /** Launch spec of this agent, when started through the catalog. */
  spec?: LaunchSpec
  /** Environment passed when launching this agent. */
  env?: Env
  /**
   * An added agy agent's own folder, given to its process with `--gemini-dir`: agy's files are
   * read under it.
   */
  home?: string
  /** Where agy's sub-agents are read from, its own conversation store unless given. */
  agyStore?: AgyStore
  /** Where agy's per-request generation telemetry is read from, its conversation folder unless given. */
  agyTelemetry?: AgyGenerationReader
  /** Overrides the user home directory when reading agy's local instructions and skills. */
  agyHome?: string
  /** Backoff before auto-continuing a transient agy inline error; defaults to 1.5 s. */
  agyRetryDelayMs?: number
}

export type AcpHooks = ConnectionHooks & AcpOptions

const AUTH_REQUIRED = -32000

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: true },
  session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
  subagents: {},
  // Only pages a sign-in hands over: Sarto opens them on the client that asked for the sign-in.
  elicitation: { url: {} },
  // Kilo publishes its terminal sign-in command only to a client that advertises this, and Mistral
  // Vibe its sign-in whose page the client opens.
  _meta: { 'terminal-auth': true, [DELEGATED_SIGN_IN]: true },
}

const GOOSE_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: { ...CLIENT_CAPABILITIES._meta, goose: { customNotifications: true } },
}

type AuthMethodMeta = {
  type?: unknown
  args?: unknown
  env?: unknown
  'env-var'?: unknown
  'terminal-auth'?: { command?: unknown; args?: unknown } | null
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function stringMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/** `_meta["terminal-auth"]`'s command, which runs as given rather than after the launch command. */
function namedCommand(meta: AuthMethodMeta | null | undefined): {
  command: string
  args: string[]
} | null {
  const named = meta?.['terminal-auth']
  if (typeof named !== 'object' || named === null) return null
  if (typeof named.command !== 'string' || named.command === '') return null
  return { command: named.command, args: stringList(named.args) }
}

// Agents that take HTTP MCP servers in `session/new` without declaring `mcpCapabilities`, from
// the version checked: agy 1.5.9 discovers, initializes and lists tools with the given headers.
const UNDECLARED_HTTP: Partial<Record<AgentId, string>> = {
  antigravity: '1.5.9',
}

function takesHttpUndeclared(agentId: AgentId | undefined, init: InitializeResponse): boolean {
  const since = agentId ? UNDECLARED_HTTP[agentId] : undefined
  const version = init.agentInfo?.version
  return since !== undefined && typeof version === 'string' && compareVersions(version, since) >= 0
}

/** One of `init.authMethods`, reading the metadata forms agents publish a terminal sign-in in. */
function authMethod(method: AuthMethod): AuthMethodInfo {
  const meta = method._meta as AuthMethodMeta | null | undefined
  const named = namedCommand(meta)
  const declaredType = (method as AuthMethod & { type?: unknown }).type
  const declared = declaredType === 'terminal'
  const envDeclared =
    declaredType === 'env_var' || meta?.type === 'env_var' || meta?.type === 'env-var'
  const terminal = declared || named !== null || meta?.type === 'terminal'
  const declaredArgs = (method as { args?: string[] }).args ?? []
  const args = named?.args ?? (declared ? declaredArgs : stringList(meta?.args))
  const env = declared
    ? { ...((method as { env?: Record<string, string> }).env ?? {}) }
    : stringMap(meta?.env)
  return {
    id: method.id,
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    type: terminal ? 'terminal' : envDeclared ? 'env' : 'agent',
    ...(named ? { command: named.command } : {}),
    args: terminal ? args : [],
    env: terminal ? env : {},
    ...(envDeclared
      ? {
          envVars: Object.entries(stringMap(meta?.env ?? (method as { env?: unknown }).env)).map(
            ([name, value]) => ({
              name,
              optional: value === 'optional',
            }),
          ),
        }
      : {}),
  }
}

// Updates for a session id nobody registered yet, such as the commands an agent sends right
// after answering `session/new`, wait here for the session to register.
const PENDING_SESSIONS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000
// OpenCode marks a subagent's updates, which it sends on the session the subagent runs under.
const CHILD_SESSION_META = 'opencode/child-session'
const CHILD_SESSIONS = 1_000
// Sessions Sarto closed: their late updates are dropped, not kept for a later register.
const CLOSED_SESSIONS = 256

/** agy's plan files in a session: the calls of this turn that write one, and what they wrote. */
interface AgyPlans {
  calls: Map<string, string>
  written: { toolCallId: string; file: string } | null
  /** The plan an earlier turn wrote, which a rewrite need not mark for review again. */
  last: string | null
}

/** An agy session as it was opened, to start its process again with or without agy's flag. */
interface AgyAccess {
  cwd: string
  options: SessionOptions
  /** Its process runs with the flag. */
  full: boolean
  /** Its options as Sarto last showed them, Full access among them. */
  config: ConfigOption[]
  /** The mode chosen while a turn or background work ran that needs a restart. */
  pending: string | null
  /** Target mode while the agy process is restarting to switch. */
  switching: string | null
  /** The restart under way, which the session's next requests wait for. */
  restarting: Promise<void> | null
}

/** A plan agy wrote in a turn, as the entry that shows it. */
interface AgyPlan {
  entryId: string
  toolCallId: string
  file: string
  markdown: string
  options: PermissionOption[]
}

/** Sarto's prompt blocks as ACP content blocks. */
function contentBlocks(prompt: readonly PromptBlock[]): ContentBlock[] {
  return prompt.map((block): ContentBlock => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'image':
        return {
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
          ...(block.uri !== undefined ? { uri: block.uri } : {}),
        }
      case 'resource_link':
        return {
          type: 'resource_link',
          uri: block.uri,
          name: block.name,
          ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
          ...(block.size !== undefined ? { size: block.size } : {}),
        }
      case 'resource':
        return {
          type: 'resource',
          resource: {
            uri: block.resource.uri,
            mimeType: block.resource.mimeType,
            text: block.resource.text,
          },
        }
    }
  })
}

/** Sarto's MCP servers as ACP's. */
export function mcpServers(servers: readonly McpServer[] | undefined): AcpMcpServer[] {
  return (servers ?? []).map((server): AcpMcpServer => {
    if (server.type === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: server.env.map(({ name, value }) => ({ name, value })),
      }
    }
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers: server.headers.map(({ name, value }) => ({ name, value })),
    }
  })
}

const AGY_SERVER_RESTART_NOTICE =
  /All your subagents and background tasks have been stopped due to server restart\./i

const AGY_PROGRESS_UPDATES = new Set<string>([
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
])

/** Matches Antigravity's server-restart notice emitted when a fresh process resumes a session. */
export function isAgyServerRestartNotice(text: string): boolean {
  return AGY_SERVER_RESTART_NOTICE.test(text)
}

export class AcpConnection implements AgentConnection {
  private readonly connection: ClientConnection
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, { at: number; updates: SessionUpdate[] }>()
  private readonly unregistered = new Set<string>()
  /** Sessions Sarto runs a report in, which no thread shows. */
  private readonly collectors = new Map<string, (update: SessionUpdate) => void>()
  /** OpenCode's subagent sessions, to the session each runs under. */
  private readonly children = new Map<string, string>()
  /** How its hidden sessions go, once `initialize` has answered. */
  private removal: Removal | null = null
  /** Hidden sessions an agent keeps once prompted: open to read, never to prompt. */
  private readonly unprompted = new Set<string>()
  /** Layered MCP tool auto-allow sets for each agy session. */
  private readonly autoAllowed = new Map<string, AgyAutoAllow>()
  /** Token usage reported on streamed chunks during a turn, by session. */
  private readonly chunkUsage = new Map<string, TokenTotals>()
  /** Per-call usage reported by goose custom session notifications during a turn, by session. */
  private readonly gooseCalls = new Map<string, { tokens: TokenTotals | null; ids: Set<string> }>()
  /** The version the agent named in `initialize`. */
  private version: string | null = null
  /** How the agent names the MCP tools it calls, once `initialize` has answered. */
  private naming: McpNaming | null = null
  /** The sign-in in progress, which the next `authenticate` written out runs for. */
  private signIn: SignInClient | null = null
  /** The sign-in each `authenticate` in flight runs for, by its JSON-RPC id as a string. */
  private readonly signInRequests = new Map<string, SignInClient>()
  private readonly openAsks = new OpenAsks()
  /** Sessions with a prompt in flight. */
  private readonly prompting = new Set<string>()
  /** agy's plan files, by session. */
  private readonly agyPlans = new Map<string, AgyPlans>()
  /** The mode each agy session was in before it entered Plan mode, which a plan builds in. */
  private readonly agyBuildModes = new Map<string, string>()
  /** agy offers full access, once `initialize` has answered. */
  private fullAccess = false
  /** agy takes a system prompt addition for a new session, once `initialize` has answered. */
  private appendsSystemPrompt = false
  /** Agent advertised `sessionCapabilities.additionalDirectories` in `initialize`. */
  private supportsAdditionalDirectories = false
  /** agy's sessions while it offers full access. */
  private readonly agyAccess = new Map<string, AgyAccess>()
  /** The last config change queued for each session, which the next one waits for. */
  private readonly configQueues = new Map<string, Promise<void>>()
  /** The prompts of each agy turn running, for an agy that takes a message into one. */
  private readonly chains = new Map<string, PromptChain>()
  /** agy sessions resumed right after Sarto's own clean idle release, cleared after the first prompt. */
  private readonly agyCleanResumes = new Set<string>()
  /** Trailing error notice observed during the current agy prompt. */
  private readonly agyTurnNotice = new Map<string, { id: string | null; message: string }>()
  /** Held trailing inline `⚠ ...` error chunk observed during the current agy prompt. */
  private readonly agyTurnError = new Map<
    string,
    { update: SessionUpdate; error: AgyInlineError }
  >()
  /** agy sessions that emitted real progress (text/thought/tool) during the current prompt. */
  private readonly agyTurnProgress = new Set<string>()
  /** Most recent user prompt (initial or steered) running in the current agy turn. */
  private readonly agyActivePrompt = new Map<string, readonly PromptBlock[]>()
  /** agy sessions whose process needs a restart before their next prompt (e.g. deferred while busy). */
  private readonly agyNeedsRestart = new Set<string>()
  /** Abort controllers for active agy auto-recovery waits/restarts, cancelled on user stop or close. */
  private readonly agyRecoveryAborts = new Map<string, AbortController>()
  /** agy sessions whose current prompt or steered segment is a `/compact` awaiting completion. */
  private readonly agyPendingCompact = new Set<string>()
  /** Suppressed restart message ids per session for the active clean-resume window. */
  private readonly agySuppressedMessages = new Map<string, Set<string>>()
  /** agy's commands, by session: the turn's, and those that outlived theirs. */
  private readonly agyCommands = new Map<string, AgyCommands>()
  /** agy's sub-agents, once `initialize` named a version they were measured on. */
  private subagents: AgySubagents | null = null
  /** agy's per-request speed and cache telemetry from its local conversation database. */
  private telemetry: AgyTelemetry | null = null
  /** Generic stream timing and token metrics tracker for all non-agy ACP harnesses. */
  private readonly acpMetrics: AcpMetrics | null = null
  /** Where each agy session was opened and with which servers, for sub-agents and context estimates. */
  private readonly agyOpened = new Map<string, { cwd: string; options: SessionOptions }>()
  /** The session each of agy's sub-agents was loaded under. */
  private readonly subagentParents = new Map<string, string>()
  /** Sub-agents opened again whose replay Sarto already shows. */
  private readonly muted = new Set<string>()
  /** Non-invasive context breakdown for agy; undefined for other ACP agents. */
  readonly readContext?: (
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ) => Promise<ContextBreakdown>
  /** Non-invasive context definition estimates for agy; undefined for other ACP agents. */
  readonly readContextEstimates?: (sessionId: string, cwd: string) => Promise<ContextEstimates>

  private constructor(
    private readonly transport: AcpTransport,
    private readonly hooks: AcpHooks,
  ) {
    if (hooks.agentId === 'antigravity') {
      this.readContext = (sessionId, cwd, options) => this.readAgyContext(sessionId, cwd, options)
      this.readContextEstimates = (sessionId, cwd) => this.readAgyEstimates(sessionId, cwd)
    }
    const app = client({ name: 'Sarto' })
      .onNotification(methods.client.session.update, (ctx) => {
        this.openAsks.ended(ctx.params.sessionId, ctx.params.update)
        this.deliver(ctx.params.sessionId, ctx.params.update)
      })
      .onRequest(methods.client.session.requestPermission, async (ctx) => {
        const target = this.targets.get(ctx.params.sessionId)
        if (!target) {
          // Never approve without the user: a request for an unknown session is declined.
          hooks.log('warn', `Permission request for unknown session ${ctx.params.sessionId}`)
          return { outcome: { outcome: 'cancelled' } }
        }
        // A call through Sarto's gateway asks and shows as the tool it runs.
        const asked = this.agy ? throughGateway(ctx.params.toolCall) : ctx.params.toolCall
        if (this.agy) {
          // Full access the user chose while a turn runs waits for a restart; until then its turn
          // and subagents still ask, and the choice already answers for them.
          if (this.agyFullAccess(ctx.params.sessionId)) {
            const allow = ctx.params.options.find((option) => option.kind === 'allow_once')
            if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } }
          }
          // agy asks for every MCP tool; Sarto auto-allows always-safe tools and Auto-mode reversible tools.
          const optionId = agyAllowOnce(
            asked,
            ctx.params.options,
            this.autoAllowed.get(ctx.params.sessionId),
            this.agyMode(ctx.params.sessionId) === 'auto',
          )
          if (optionId) return { outcome: { outcome: 'selected', optionId } }
        }
        const shaped = this.agy
          ? await inWholeFile(
              fromAgy(asked),
              (file) => target.readProjectFile?.(file) ?? Promise.resolve(null),
            )
          : ctx.params.toolCall
        const context = target.context()
        const toolCall = askedCall(shaped, this.naming, context)
        const { entryId, output } = mapPermissionToolCall(toolCall, context)
        const answer = await target.requestPermission(
          {
            toolCallId: ctx.params.toolCall.toolCallId,
            toolEntryId: entryId,
            output,
            options: mapPermissionOptions(ctx.params.options),
          },
          ctx.signal,
        )
        const picked = optionAnswer(answer)
        return picked === 'cancelled'
          ? { outcome: { outcome: 'cancelled' } }
          : { outcome: { outcome: 'selected', optionId: picked.optionId } }
      })
      .onRequest(methods.client.elicitation.create, async (ctx) => {
        const sessionId = (ctx.params as { sessionId?: unknown }).sessionId
        // agy's questions are shown in the question card, in the session they were asked in.
        const asked = typeof sessionId === 'string' ? this.targets.get(sessionId) : undefined
        if (this.agy && asksQuestions(this.version) && asked) {
          const answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
            askInCard(ctx.params, asked, signal),
          )
          if (answer) return answer
        }
        // Otherwise only a sign-in's page is taken, on the client that asked for that sign-in.
        const page = requestUrlElicitation(ctx.params)
        const signIn = page ? this.signInRequests.get(page.requestId) : undefined
        if (!page || !signIn) {
          hooks.ignored(
            typeof sessionId === 'string' ? sessionId : null,
            `elicitation/create (${String(ctx.params.mode)}) outside a sign-in`,
          )
          return { action: 'decline' }
        }
        if (signIn.signal.aborted) return { action: 'cancel' }
        signIn.openLink(page.url)
        return { action: 'accept' }
      })
      // The sign-in's own `authenticate` answers once it is done.
      .onNotification(methods.client.elicitation.complete, () => {})
      .onNotification(
        'auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const status = mapReportedAuthStatus(ctx.params)
          if (!status) hooks.ignored(null, 'auth/status_update with an unknown shape')
          else {
            hooks.authState?.(status.state)
            if (status.account) hooks.account(status.account)
          }
        },
      )
      .onNotification(
        '_auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const account = mapAuthStatus(ctx.params)
          if (account) hooks.account(account)
          else hooks.ignored(null, '_auth/status_update with an unknown shape')
        },
      )
      .onNotification(
        GOOSE_SESSION_UPDATE,
        (params: unknown) => params,
        (ctx) => this.countGooseCall(ctx.params),
      )
      .onNotification('*', (ctx) => {
        // `$/cancel_request` is handled by the SDK itself before it reaches here.
        if (!ctx.method.startsWith('$/')) hooks.ignored(null, `notification ${ctx.method}`)
      })
    this.connection = app.connect(this.tap(transport.stream))
    if (!this.agy) {
      this.acpMetrics = new AcpMetrics({
        target: (id) => this.targets.get(id),
      })
    }
  }

  static connect(transport: AcpTransport | AgentTransport, hooks: AcpHooks): AcpConnection {
    return new AcpConnection(acpTransport(transport), hooks)
  }

  /** Records traffic, and drops update variants the SDK's schema would reject noisily. */
  private tap(stream: Stream): Stream {
    const hooks = this.hooks
    const readable = stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform: (message, controller) => {
          hooks.traffic('in', message)
          const variant = unknownVariant(message)
          if (variant) {
            const sessionId = (message as { params: { sessionId?: unknown } }).params.sessionId
            hooks.ignored(
              typeof sessionId === 'string' ? sessionId : null,
              `session update ${variant}`,
            )
            return
          }
          controller.enqueue(message)
        },
      }),
    )
    const writer = stream.writable.getWriter()
    const writable = new WritableStream<AnyMessage>({
      write: (message) => {
        hooks.traffic('out', message)
        if (this.signIn && 'method' in message && message.method === methods.agent.authenticate) {
          if ('id' in message) this.signInRequests.set(String(message.id), this.signIn)
        }
        return writer.write(message)
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    })
    return { readable, writable }
  }

  private allowWithoutAsking(sessionId: string, options: SessionOptions): void {
    if (this.agy) this.autoAllowed.set(sessionId, agyAutoAllowed(options.mcpServers))
  }

  /** Whether the user chose full access for an agy session or its parent, running or pending. */
  private agyFullAccess(sessionId: string): boolean {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const access = this.agyAccess.get(id)
      // A mode chosen since, either way, wins over the one the process runs with.
      if (access) return access.pending !== null ? access.pending === FULL_ACCESS : access.full
      id = this.subagentParents.get(id)
    }
    return false
  }

  /** Effective permission mode of an agy session (subagents inherit from their parent). */
  private agyMode(sessionId: string): string | null {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const mode =
        currentMode(this.targets.get(id)?.context().thread.session.config ?? []) ??
        currentMode(this.agyAccess.get(id)?.config ?? [])
      if (mode !== null) return mode
      id = this.subagentParents.get(id)
    }
    return null
  }

  /** Whether the agent is agy, whose tool calls take a shape of their own. */
  private get agy(): boolean {
    return this.hooks.agentId === 'antigravity'
  }

  /** Whether the agent is Goose, which reports per-model-call usage on custom notifications. */
  private get goose(): boolean {
    return this.hooks.agentId === 'goose'
  }

  /** Sums usage reported on streamed chunks during a turn when the prompt response omits it. */
  private countChunk(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    if (replaying || !this.prompting.has(sessionId)) return
    const tokens = chunkTokens(update)
    if (!tokens) return
    this.chunkUsage.set(sessionId, addTokenTotals(this.chunkUsage.get(sessionId) ?? null, tokens))
    this.acpMetrics?.onStepTokens(sessionId, tokens)
  }

  /** Sums per-model-call usage reported on goose's custom session notifications. */
  private countGooseCall(params: unknown): void {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !this.prompting.has(sessionId)) return
    if (this.targets.get(sessionId)?.context().replaying) return
    const call = gooseCallUsage(params)
    if (!call) return
    const tokens = mapTokenTotals(call.usage)
    if (!tokens) return
    let state = this.gooseCalls.get(sessionId)
    if (!state) {
      state = { tokens: null, ids: new Set() }
      this.gooseCalls.set(sessionId, state)
    }
    if (call.messageId !== null) {
      if (state.ids.has(call.messageId)) return
      state.ids.add(call.messageId)
    }
    state.tokens = addTokenTotals(state.tokens, tokens)
    this.acpMetrics?.onStepTokens(sessionId, tokens)
  }

  private map(update: SessionUpdate, ctx: MapperContext): MapperOutput {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      return mapSessionUpdate(update, ctx)
    }
    if (this.agy && onAgyOwnFiles(update, ctx)) return { patches: [], effects: [] }
    const shaped = this.agy
      ? fromAgy(throughGateway(update))
      : this.naming === 'code'
        ? fromCodeMode(update)
        : update
    const call = ownCall(shaped, this.naming, ctx)
    return call ? mapSessionUpdate(call, ctx) : { patches: [], effects: [] }
  }

  private clearAgyCleanResume(sessionId: string): void {
    this.agyCleanResumes.delete(sessionId)
    this.agySuppressedMessages.delete(sessionId)
  }

  /**
   * Suppresses Antigravity's spurious server-restart notice only when the session was resumed
   * directly after Sarto's own clean idle release (where no local tasks or subagents were active).
   * Closes the window as soon as the first restart notice is suppressed or live prompt output begins.
   */
  private shouldSuppressAgyRestartUpdate(
    sessionId: string,
    update: SessionUpdate,
    fromEarlyBuffer = false,
  ): boolean {
    if (!this.agy) return false
    const raw = update as unknown as Record<string, unknown>
    const kind = raw.sessionUpdate
    const ids = this.agySuppressedMessages.get(sessionId)
    if (
      kind === 'session_message_chunk' &&
      typeof raw.messageId === 'string' &&
      ids?.has(raw.messageId)
    ) {
      return true
    }
    if (!this.agyCleanResumes.has(sessionId)) {
      if (ids) this.agySuppressedMessages.delete(sessionId)
      return false
    }
    const inPrompt =
      !fromEarlyBuffer &&
      this.prompting.has(sessionId) &&
      !this.agyAccess.get(sessionId)?.restarting
    switch (kind) {
      case 'notice': {
        const matched =
          (typeof raw.title === 'string' && isAgyServerRestartNotice(raw.title)) ||
          (typeof raw.description === 'string' && isAgyServerRestartNotice(raw.description))
        if (matched) this.agyCleanResumes.delete(sessionId)
        return matched
      }
      case 'session_message': {
        const blocks = Array.isArray(raw.content) ? raw.content : []
        const text = blocks
          .map((block: unknown) =>
            typeof block === 'object' &&
            block !== null &&
            (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
              ? (block as { text: string }).text
              : '',
          )
          .join('')
        if (!isAgyServerRestartNotice(text)) return false
        if (typeof raw.messageId === 'string') {
          let set = this.agySuppressedMessages.get(sessionId)
          if (!set) {
            set = new Set()
            this.agySuppressedMessages.set(sessionId, set)
          }
          set.add(raw.messageId)
        }
        this.agyCleanResumes.delete(sessionId)
        return true
      }
      case 'session_message_chunk': {
        const content = raw.content as { type?: unknown; text?: unknown } | undefined
        if (
          content?.type === 'text' &&
          typeof content.text === 'string' &&
          isAgyServerRestartNotice(content.text)
        ) {
          if (typeof raw.messageId === 'string') {
            if (ids) ids.add(raw.messageId)
            else this.agySuppressedMessages.set(sessionId, new Set([raw.messageId]))
          }
          this.agyCleanResumes.delete(sessionId)
          return true
        }
        return false
      }
      case 'user_message_chunk':
      case 'agent_message_chunk': {
        // Never swallow live user or agent messages during a prompt; only suppress replayed
        // restart chunks before the prompt starts, closing the window on the first match or output.
        if (inPrompt) {
          this.clearAgyCleanResume(sessionId)
          return false
        }
        const content = raw.content as { type?: unknown; text?: unknown } | undefined
        if (
          content?.type === 'text' &&
          typeof content.text === 'string' &&
          isAgyServerRestartNotice(content.text)
        ) {
          this.agyCleanResumes.delete(sessionId)
          return true
        }
        return false
      }
      case 'agent_thought_chunk':
      case 'tool_call': {
        if (inPrompt) this.clearAgyCleanResume(sessionId)
        return false
      }
      default:
        return false
    }
  }

  /** Flushes a held inline `⚠` chunk when real progress arrives after it, preventing lost text. */
  private flushHeldAgyError(sessionId: string, target: SessionTarget): boolean {
    const held = this.agyTurnError.get(sessionId)
    if (!held) return false
    this.agyTurnError.delete(sessionId)
    const ctx = target.context()
    target.apply(this.withAccess(sessionId, this.map(held.update, ctx)))
    this.countChunk(sessionId, held.update, ctx.replaying)
    return true
  }

  /** Creates or updates an info notice on the thread while agy auto-recovery runs or completes. */
  private upsertAgyRecoveryNotice(
    sessionId: string,
    existingId: string | null,
    title: string,
    description: string,
  ): string | null {
    const target = this.targets.get(sessionId)
    if (!target) return existingId
    const ctx = target.context()
    if (existingId !== null && ctx.thread.byId[existingId]?.kind === 'notice') {
      target.apply({
        patches: [
          {
            op: 'entry.update',
            id: existingId,
            changes: { severity: 'info', title, description },
          },
        ],
        effects: [],
      })
      return existingId
    }
    const id = ctx.nextId()
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'notice',
      id,
      severity: 'info',
      title,
      description,
      after: agentEntryBefore(ctx.thread),
    })
    target.apply(out)
    return id
  }

  private deliver(sessionId: string, update: SessionUpdate): void {
    if (this.muted.has(sessionId)) return
    if (this.shouldSuppressAgyRestartUpdate(sessionId, update)) return
    this.learnChild(sessionId, update)
    const target = this.targets.get(sessionId)
    if (target) {
      this.notePlanWrite(sessionId, update)
      let ctx = target.context()
      const replaying = ctx.replaying
      const isProgress =
        (update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          update.content.text !== '') ||
        AGY_PROGRESS_UPDATES.has(update.sessionUpdate)
      if (!replaying && this.agy && this.prompting.has(sessionId)) {
        const inlineError =
          update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
            ? parseAgyInlineError(update.content.text)
            : null
        if (inlineError) {
          this.agyTurnError.set(sessionId, { update, error: inlineError })
          return
        }
        if (isProgress) {
          if (this.flushHeldAgyError(sessionId, target)) ctx = target.context()
          this.agyTurnProgress.add(sessionId)
        }
      }
      const out = this.withAccess(sessionId, this.map(update, ctx))
      target.apply(out)
      if (!replaying && this.agy) {
        if (isProgress) {
          this.agyTurnNotice.delete(sessionId)
        } else if (this.prompting.has(sessionId)) {
          const raw = update as unknown as Record<string, unknown>
          if (raw.sessionUpdate === 'notice' && raw.severity === 'error') {
            const added = out.patches.find(
              (patch): patch is Extract<typeof patch, { op: 'entry.add' }> =>
                patch.op === 'entry.add' && patch.entry.kind === 'notice',
            )
            const title = typeof raw.title === 'string' ? raw.title : ''
            const description = typeof raw.description === 'string' ? raw.description : ''
            const message = description ? `${title}: ${description}` : title
            if (message.trim()) {
              this.agyTurnNotice.set(sessionId, { id: added?.entry.id ?? null, message })
            }
          }
        }
      }
      this.noteCommand(sessionId, update, target)
      this.subagents?.noted(sessionId, update, replaying)
      if (!replaying && this.acpMetrics) {
        if (
          (update.sessionUpdate === 'agent_message_chunk' ||
            update.sessionUpdate === 'agent_thought_chunk') &&
          (update.content.type !== 'text' || update.content.text !== '')
        ) {
          this.acpMetrics.onOutput(sessionId)
        } else if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update'
        ) {
          const done = update.status === 'completed' || update.status === 'failed'
          this.acpMetrics.onToolState(sessionId, update.toolCallId, done)
        }
      }
      this.countChunk(sessionId, update, replaying)
      if (
        this.telemetry &&
        update.sessionUpdate === 'usage_update' &&
        !replaying &&
        out.effects.some((effect) => effect.kind === 'request')
      ) {
        void this.telemetry.sync(sessionId, target)
      }
      return
    }
    const collector = this.collectors.get(sessionId)
    if (collector) {
      collector(update)
      return
    }
    if (this.unregistered.has(sessionId)) {
      this.hooks.ignored(sessionId, 'update for a session Sarto closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.hooks.ignored(id, `${entry.updates.length} updates for a session Sarto does not have`)
      }
    }
    let entry = this.pending.get(sessionId)
    if (!entry) {
      if (this.pending.size >= PENDING_SESSIONS) {
        this.hooks.ignored(sessionId, 'update for an unknown session')
        return
      }
      entry = { at: now, updates: [] }
      this.pending.set(sessionId, entry)
    }
    if (entry.updates.length < PENDING_UPDATES) entry.updates.push(update)
  }

  private learnChild(sessionId: string, update: SessionUpdate): void {
    const child = (
      update._meta as Record<string, { id?: unknown } | undefined> | null | undefined
    )?.[CHILD_SESSION_META]
    const id = child?.id
    if (typeof id !== 'string' || id === sessionId || this.children.get(id) === sessionId) {
      return
    }
    this.children.delete(id)
    this.children.set(id, sessionId)
    if (this.children.size > CHILD_SESSIONS) {
      this.children.delete(this.children.keys().next().value!)
    }
  }

  /** The session `id` runs under: its own if Sarto has it, else as OpenCode reported it. */
  rootOf(id: string): string {
    return this.targets.has(id) ? id : (this.children.get(id) ?? id)
  }

  /** Routes a session's updates to `target`, first replaying any that arrived early. */
  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    this.telemetry?.attach(sessionId, target)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    for (const update of early.updates) {
      if (this.shouldSuppressAgyRestartUpdate(sessionId, update, true)) continue
      target.apply(this.withAccess(sessionId, this.map(update, target.context())))
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.agyPlans.delete(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.agyCommands.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyTurnError.delete(sessionId)
    this.agyTurnProgress.delete(sessionId)
    this.agyActivePrompt.delete(sessionId)
    this.agyNeedsRestart.delete(sessionId)
    this.agyRecoveryAborts.get(sessionId)?.abort()
    this.agyRecoveryAborts.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.clearAgyCleanResume(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
    // Clean up per-session state unless `reopen()`/`register()` immediately re-attaches it.
    queueMicrotask(() => {
      if (this.unregistered.has(sessionId) && !this.targets.has(sessionId)) {
        this.forgetSession(sessionId)
      }
    })
  }

  /** Updates for a session Sarto closed wait for its next register again, like early ones. */
  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  get closed(): Promise<void> {
    return this.connection.closed
  }

  get isClosed(): boolean {
    return this.connection.signal.aborted
  }

  get systemPromptAppend(): boolean {
    return this.appendsSystemPrompt
  }

  close(): void {
    this.configQueues.clear()
    this.agyCleanResumes.clear()
    this.agyTurnNotice.clear()
    this.agyTurnError.clear()
    this.agyTurnProgress.clear()
    this.agyActivePrompt.clear()
    this.agyNeedsRestart.clear()
    for (const controller of this.agyRecoveryAborts.values()) controller.abort()
    this.agyRecoveryAborts.clear()
    this.agyPendingCompact.clear()
    this.agySuppressedMessages.clear()
    this.acpMetrics?.stop()
    this.connection.close()
    this.transport.close()
  }

  private config(
    options: Parameters<typeof mapConfig>[0],
    modes: Parameters<typeof mapConfig>[1],
  ): ConfigOption[] {
    return mapConfig(options, modes)
  }

  private async call<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      throw this.toError(error)
    }
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RequestError) {
      const moved = this.hooks.movedAccounts
      if (moved?.refusal.test(error.message)) {
        this.hooks.accountRefused?.()
        return new AgentRequestError('agent_error', t(moved.refused), error.code, {
          movedTo: moved.to,
          refusal: error.message,
        })
      }
      if (error.code === AUTH_REQUIRED) {
        return new AgentRequestError('auth_required', error.message, error.code, error.data)
      }
      return new AgentRequestError('agent_error', routerText(error), error.code, error.data)
    }
    if (this.connection.signal.aborted) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  async initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    const init: InitializeResponse = await this.call(() =>
      this.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'Sarto', title: 'Sarto', version: appVersion },
          clientCapabilities: this.agy
            ? { ...CLIENT_CAPABILITIES, elicitation: AGY_ELICITATION }
            : this.goose
              ? GOOSE_CLIENT_CAPABILITIES
              : CLIENT_CAPABILITIES,
        },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
    if (init.protocolVersion !== 1) {
      throw new Error(
        t('agent.protocolVersion', {
          agent: this.hooks.name ?? t('agent.theAgent'),
          version: String(init.protocolVersion),
        }),
      )
    }
    const caps = init.agentCapabilities ?? {}
    const session = caps.sessionCapabilities ?? {}
    const result: AgentInit = {
      protocolVersion: init.protocolVersion,
      name: init.agentInfo?.title ?? init.agentInfo?.name ?? null,
      version: init.agentInfo?.version ?? null,
      capabilities: {
        loadSession: caps.loadSession === true,
        listSessions: session.list != null,
        resumeSession: session.resume != null,
        closeSession: session.close != null,
        deleteSession: session.delete != null,
        forkSession: session.fork != null,
        forkAtMessage: session.fork != null && forksAtMessage(init.agentInfo),
        additionalDirectories: session.additionalDirectories != null,
        ownTitles: ownTitles(init.agentInfo),
        logout: caps.auth?.logout != null,
        authStatus: caps.auth?.status != null,
        // `_session/steering`, an extension advertised in the response's own `_meta`; agy takes a
        // prompt into the running turn instead.
        steering:
          (init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering
            ?.supported === true ||
          (this.agy && steersAgy(init.agentInfo?.version ?? null)),
        mcpHttp:
          caps.mcpCapabilities?.http === true || takesHttpUndeclared(this.hooks.agentId, init),
        mcpSse: caps.mcpCapabilities?.sse === true,
        // Every ACP agent takes stdio servers; the others it declares.
        mcpStdio: true,
        prompt: {
          image: caps.promptCapabilities?.image === true,
          audio: caps.promptCapabilities?.audio === true,
          embeddedContext: caps.promptCapabilities?.embeddedContext === true,
        },
      },
      authMethods: (init.authMethods ?? []).map(authMethod),
      raw: init.agentCapabilities ?? null,
    }
    this.version = result.version
    this.fullAccess = this.agy && offersFullAccess(result.version, init._meta)
    this.appendsSystemPrompt = this.agy && takesSystemPromptAppend(result.version, caps)
    this.supportsAdditionalDirectories = session.additionalDirectories != null
    this.naming = mcpNaming(init.agentInfo)
    this.removal = hiddenRemoval(this.hooks.agentId, result.capabilities, result.version)
    this.telemetry =
      this.agy && readsAgyTelemetry(result.version)
        ? new AgyTelemetry(
            this.hooks.agyTelemetry ?? agyGenerationReader(agyConversationsFolder(this.hooks.home)),
          )
        : null
    this.subagents?.stop()
    this.subagents =
      this.agy && followsSubagents(result.version)
        ? new AgySubagents(this.hooks.agyStore ?? agyStore(agyStoreFile(this.hooks.home)), {
            target: (id) => this.targets.get(id),
            prompting: (id) => this.prompting.has(id),
            load: (childId, parentId, quiet) => this.loadSubagent(childId, parentId, quiet),
            settled: (id) => void this.switchPending(id),
            log: (level, message) => this.hooks.log(level, message),
          })
        : null
    if (this.subagents) {
      const subagents = this.subagents
      void this.connection.closed.then(() => subagents.stop())
    }
    return result
  }

  /**
   * Opens one of agy's sub-agents in the process of the session that started it, with the servers
   * and folder of the session it all runs under, and the same tools allowed without asking.
   */
  private async loadSubagent(childId: string, parentId: string, quiet: boolean): Promise<void> {
    if (childId === parentId) throw new Error(`${childId} cannot be its own parent`)
    const visited = new Set<string>([childId])
    let root = parentId
    while (!this.agyOpened.has(root) && this.subagentParents.has(root)) {
      if (visited.has(root)) throw new Error(`Cyclic sub-agent parent chain for ${childId}`)
      visited.add(root)
      root = this.subagentParents.get(root)!
    }
    const opened = this.agyOpened.get(root)
    if (!opened) throw new Error(`${parentId} was not opened here`)
    this.subagentParents.set(childId, parentId)
    const allowed = this.autoAllowed.get(root)
    if (allowed) this.autoAllowed.set(childId, allowed)
    // The replay comes before the answer, and what agy sends after it is new.
    if (quiet) this.muted.add(childId)
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.load, {
          sessionId: childId,
          cwd: opened.cwd,
          mcpServers: mcpServers(opened.options.mcpServers),
          _meta: { [PARENT_SESSION_META]: parentId },
        }),
      )
    } finally {
      this.muted.delete(childId)
    }
  }

  private meta(options: SessionOptions): Record<string, unknown> | undefined {
    return sessionMeta(this.hooks.agentId, options)
  }

  private additionalDirs(options: SessionOptions): { additionalDirectories?: string[] } {
    return this.supportsAdditionalDirectories && options.additionalDirectories?.length
      ? { additionalDirectories: [...options.additionalDirectories] }
      : {}
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    const started = this.meta(options)
    const meta =
      this.appendsSystemPrompt && options.systemPromptAppend
        ? { ...started, ...systemPromptMeta(options.systemPromptAppend) }
        : started
    const extraDirs = this.additionalDirs(options)
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.call(() =>
        this.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers: mcpServers(options.mcpServers),
          ...extraDirs,
          ...(sent ? { _meta: sent } : {}),
        }),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (!full) throw error
      // Opened without the flag, the session enters full access by a restart as its mode is set.
      this.hooks.log('warn', `agy did not start with full access: ${(error as Error).message}`)
      full = false
      response = await open(false)
    }
    this.readPlan(response._meta)
    this.allowWithoutAsking(response.sessionId, options)
    if (options.hidden && !promptsHidden(this.removal)) this.unprompted.add(response.sessionId)
    else {
      this.openedAgy(response.sessionId, cwd, options)
      this.telemetry?.initNew(response.sessionId)
    }
    return {
      sessionId: response.sessionId,
      config: this.opened(
        response.sessionId,
        cwd,
        options,
        this.config(response.configOptions, response.modes),
        full,
      ),
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const meta = this.meta(options)
    // The replay shows its sub-agents again, below.
    this.subagents?.forget(sessionId)
    if (this.agy && options.afterCleanIdleRelease === true) {
      this.agyCleanResumes.add(sessionId)
      this.agySuppressedMessages.delete(sessionId)
    } else {
      this.clearAgyCleanResume(sessionId)
    }
    let response
    try {
      response = await this.call(() =>
        this.connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          mcpServers: mcpServers(options.mcpServers),
          ...this.additionalDirs(options),
          ...(meta ? { _meta: meta } : {}),
        }),
      )
    } catch (error) {
      this.clearAgyCleanResume(sessionId)
      throw error
    }
    this.readPlan(response._meta)
    this.allowWithoutAsking(sessionId, options)
    this.openedAgy(sessionId, cwd, options)
    void this.telemetry?.seed(sessionId, this.targets.get(sessionId))
    await this.subagents?.replay(sessionId)
    return {
      config: this.opened(
        sessionId,
        cwd,
        options,
        this.config(response.configOptions, response.modes),
      ),
    }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const meta = this.meta(options)
    const extraDirs = this.additionalDirs(options)
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.call(() =>
        this.connection.agent.request(methods.agent.session.resume, {
          sessionId,
          cwd,
          mcpServers: mcpServers(options.mcpServers),
          ...extraDirs,
          ...(sent ? { _meta: sent } : {}),
        }),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    if (this.agy && options.afterCleanIdleRelease === true) {
      this.agyCleanResumes.add(sessionId)
      this.agySuppressedMessages.delete(sessionId)
    } else {
      this.clearAgyCleanResume(sessionId)
    }
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (!full) {
        this.clearAgyCleanResume(sessionId)
        throw error
      }
      // Fallback to a plain resume when full-access resume fails; mode switch handles it later.
      this.hooks.log('warn', `agy did not resume with full access: ${(error as Error).message}`)
      full = false
      try {
        response = await open(false)
      } catch (fallbackError) {
        this.clearAgyCleanResume(sessionId)
        throw fallbackError
      }
    }
    this.readPlan(response._meta)
    this.allowWithoutAsking(sessionId, options)
    this.openedAgy(sessionId, cwd, options)
    void this.telemetry?.seed(sessionId, this.targets.get(sessionId))
    // Its process started again, without the sub-agents it ran.
    this.subagents?.restarted(sessionId)
    return {
      config: this.opened(
        sessionId,
        cwd,
        options,
        this.config(response.configOptions, response.modes),
        full,
      ),
    }
  }

  /** Notes where an agy session opened, for its sub-agents and context estimates. */
  private openedAgy(sessionId: string, cwd: string, options: SessionOptions): void {
    if (this.agy) this.agyOpened.set(sessionId, { cwd, options })
  }

  private async readAgyContext(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<ContextBreakdown> {
    const target = this.targets.get(sessionId)
    const session = target?.context().thread.session
    const modelOption = session?.config.find(
      (opt) => opt.category === 'model' || opt.id === 'model',
    )
    const model =
      modelOption && modelOption.type !== 'boolean' && typeof modelOption.value === 'string'
        ? (modelOption.choices?.find((item) => item.value === modelOption.value)?.name ??
          modelOption.value)
        : null
    const agyHome = this.hooks.agyHome ?? this.hooks.home
    return buildAgyContextBreakdown({
      cwd,
      ...(agyHome ? { home: agyHome } : {}),
      model,
      used: session?.usage?.used ?? 0,
      size: session?.usage?.size ?? 0,
      servers: options.mcpServers ?? this.agyOpened.get(sessionId)?.options.mcpServers,
      commands: this.agySlashCommands(sessionId),
    })
  }

  private readAgyEstimates(sessionId: string, cwd: string): Promise<ContextEstimates> {
    return readAgyContextEstimates(
      cwd,
      this.agyOpened.get(sessionId)?.options.mcpServers,
      this.hooks.agyHome ?? this.hooks.home,
      this.agySlashCommands(sessionId),
    )
  }

  /** The slash commands agy reported for the session, or none before it reported any. */
  private agySlashCommands(sessionId: string): string[] | undefined {
    const commands = this.targets.get(sessionId)?.context().thread.session.commands
    return commands && commands.length > 0 ? commands.map((command) => command.name) : undefined
  }

  /**
   * `session/fork`, from ACP's unstable schema: a new session that starts from this one, up to
   * `point` for an agent with `forkAtMessage`.
   */
  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const meta = this.meta(options)
    const forkMeta = point ? { ...meta, ...forkPointMeta(point) } : meta
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.session.fork, {
        sessionId,
        cwd,
        mcpServers: mcpServers(options.mcpServers),
        ...this.additionalDirs(options),
        ...(forkMeta ? { _meta: forkMeta } : {}),
      }),
    )
    this.readPlan(response._meta)
    this.allowWithoutAsking(response.sessionId, options)
    if (options.hidden && !promptsHidden(this.removal)) this.unprompted.add(response.sessionId)
    else {
      this.openedAgy(response.sessionId, cwd, options)
      this.telemetry?.initNew(response.sessionId)
    }
    return {
      sessionId: response.sessionId,
      config: this.opened(
        response.sessionId,
        cwd,
        options,
        this.config(response.configOptions, response.modes),
      ),
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.close, { sessionId }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.delete, { sessionId }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  private forgetSession(sessionId: string): void {
    this.pending.delete(sessionId)
    this.prompting.delete(sessionId)
    this.unprompted.delete(sessionId)
    this.muted.delete(sessionId)
    this.autoAllowed.delete(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.agyAccess.delete(sessionId)
    this.agyPlans.delete(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.configQueues.delete(sessionId)
    this.agyCommands.delete(sessionId)
    this.agyOpened.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyTurnError.delete(sessionId)
    this.agyTurnProgress.delete(sessionId)
    this.agyActivePrompt.delete(sessionId)
    this.agyNeedsRestart.delete(sessionId)
    this.agyRecoveryAborts.get(sessionId)?.abort()
    this.agyRecoveryAborts.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agySuppressedMessages.delete(sessionId)
    this.clearAgyCleanResume(sessionId)
    this.subagentParents.delete(sessionId)
    this.subagents?.forget(sessionId)
    this.telemetry?.forget(sessionId)
    this.acpMetrics?.forget(sessionId)
  }

  async listSessions(
    cwd: string,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.session.list, {
        cwd,
        ...(cursor ? { cursor } : {}),
      }),
    )
    return {
      sessions: response.sessions.map((info) => ({
        sessionId: info.sessionId,
        title: info.title ?? null,
        updatedAt: info.updatedAt ?? null,
        cwd: info.cwd,
      })),
      nextCursor: response.nextCursor ?? null,
    }
  }

  private async runPromptSegment(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<ChainAnswer> {
    const sent = this.sendPrompt(sessionId, prompt)
    if (this.agy && steersAgy(this.version)) {
      const chain = new PromptChain(sent)
      this.chains.set(sessionId, chain)
      try {
        return await chain.settle()
      } finally {
        if (this.chains.get(sessionId) === chain) this.chains.delete(sessionId)
      }
    }
    const response = await sent
    return {
      response,
      tokens: mapTokenTotals(response.usage),
      models: mapModelUsage(response._meta),
    }
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    // Prompted, it would stay in the agent's history after its removal.
    if (this.unprompted.has(sessionId)) {
      throw new Error(`${this.hooks.name ?? 'The agent'}'s hidden sessions are never prompted`)
    }
    for (let pending = this.configQueues.get(sessionId); pending;) {
      await pending
      const next = this.configQueues.get(sessionId)
      pending = next && next !== pending ? next : undefined
    }
    await this.agyAccess.get(sessionId)?.restarting
    const recoveryAbort = this.agy ? new AbortController() : null
    if (recoveryAbort) this.agyRecoveryAborts.set(sessionId, recoveryAbort)
    // Apply any deferred agy recovery restart once previous background commands/subagents have ended.
    if (this.agy && this.agyNeedsRestart.has(sessionId) && !this.hasActiveWork(sessionId)) {
      const access = this.agyAccess.get(sessionId)
      if (access) {
        this.agyNeedsRestart.delete(sessionId)
        try {
          await this.restartAgyForRecovery(sessionId, access)
        } catch (error) {
          if (recoveryAbort?.signal.aborted && !this.isClosed) {
            if (this.agyRecoveryAborts.get(sessionId) === recoveryAbort) {
              this.agyRecoveryAborts.delete(sessionId)
            }
            return { stopReason: 'cancelled', tokens: null, models: [] }
          }
          this.hooks.log(
            'warn',
            `Deferred agy restart for session ${sessionId} failed: ${(error as Error).message}`,
          )
        }
        if (recoveryAbort?.signal.aborted) {
          if (this.agyRecoveryAborts.get(sessionId) === recoveryAbort) {
            this.agyRecoveryAborts.delete(sessionId)
          }
          if (this.isClosed) throw new AgentRequestError('closed', 'Connection closed')
          return { stopReason: 'cancelled', tokens: null, models: [] }
        }
      }
    }
    const planning = this.agy && plansAgy(this.version) && this.targets.has(sessionId)
    if (planning) {
      const plans = this.agyPlans.get(sessionId)
      this.agyPlans.set(sessionId, { calls: new Map(), written: null, last: plans?.last ?? null })
    }
    this.prompting.add(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.acpMetrics?.onPromptStart(sessionId)
    if (this.agy) {
      this.agyTurnNotice.delete(sessionId)
      this.agyTurnError.delete(sessionId)
      this.agyTurnProgress.delete(sessionId)
      this.agyActivePrompt.set(sessionId, prompt)
      if (sentCompact(prompt)) this.agyPendingCompact.add(sessionId)
      else this.agyPendingCompact.delete(sessionId)
    }
    let answer: ChainAnswer | null = null
    let failed = false
    let ranCompact: boolean
    let chunked: TokenTotals | null
    let called: TokenTotals | null
    let recoveryNoticeId: string | null = null
    let recoveryAction: 'restart' | 'continue' | null = null
    let initialRecoveryMessage = ''
    const withRecoveryNotice = (error: unknown): unknown => {
      if (recoveryNoticeId === null) return error
      if (error instanceof AgentRequestError) {
        return error.noticeId
          ? error
          : new AgentRequestError(
              error.kind,
              error.message,
              error.code,
              error.data,
              recoveryNoticeId,
            )
      }
      const message = error instanceof Error ? error.message : String(error)
      return new AgentRequestError('agent_error', message, null, undefined, recoveryNoticeId)
    }
    try {
      let currentPrompt = prompt
      let totalTokens: TokenTotals | null = null
      let totalModels: ReturnType<typeof mapModelUsage> = []
      for (let attempt = 0; ; attempt++) {
        if (this.agy && attempt > 0) {
          this.agyTurnNotice.delete(sessionId)
          this.agyTurnError.delete(sessionId)
          this.agyTurnProgress.delete(sessionId)
          this.agyActivePrompt.set(sessionId, currentPrompt)
          if (sentCompact(currentPrompt)) this.agyPendingCompact.add(sessionId)
          else this.agyPendingCompact.delete(sessionId)
        }
        const segment = await this.runPromptSegment(sessionId, currentPrompt)
        if (segment.tokens) totalTokens = addTokenTotals(totalTokens, segment.tokens)
        totalModels = addModels(totalModels, segment.models)
        answer = { response: segment.response, tokens: totalTokens, models: totalModels }
        if (!this.agy) break

        const resolvedStop = isStopReason(segment.response.stopReason)
          ? segment.response.stopReason
          : 'end_turn'
        const trailingNotice = this.agyTurnNotice.get(sessionId) ?? null
        const trailingError = this.agyTurnError.get(sessionId) ?? null
        this.agyTurnNotice.delete(sessionId)
        this.agyTurnError.delete(sessionId)

        if (resolvedStop !== 'end_turn') {
          if (recoveryNoticeId !== null && resolvedStop === 'cancelled') {
            this.upsertAgyRecoveryNotice(
              sessionId,
              recoveryNoticeId,
              t('antigravity.recovery.cancelledTitle'),
              initialRecoveryMessage,
            )
          }
          break
        }
        if (trailingNotice) {
          // If agy emitted its own separate error notice during recovery, finalize our info notice
          // so it is not left stuck in a "retrying/restarting" state.
          if (
            recoveryNoticeId !== null &&
            trailingNotice.id !== null &&
            trailingNotice.id !== recoveryNoticeId
          ) {
            this.upsertAgyRecoveryNotice(
              sessionId,
              recoveryNoticeId,
              t('antigravity.recovery.failedTitle'),
              initialRecoveryMessage,
            )
          }
          throw new AgentRequestError(
            'agent_error',
            trailingNotice.message,
            null,
            undefined,
            trailingNotice.id ?? recoveryNoticeId,
          )
        }
        if (!trailingError) {
          if (recoveryNoticeId !== null && recoveryAction !== null) {
            this.upsertAgyRecoveryNotice(
              sessionId,
              recoveryNoticeId,
              recoveryAction === 'restart'
                ? t('antigravity.recovery.restartedTitle')
                : t('antigravity.recovery.recoveredTitle'),
              initialRecoveryMessage,
            )
          }
          break
        }

        const { error } = trailingError
        const activePrompt = this.agyActivePrompt.get(sessionId) ?? prompt
        const hadProgress = this.agyTurnProgress.has(sessionId)
        const nextPrompt = recoveryPromptFor(activePrompt, hadProgress, sentCompact(activePrompt))
        const canRecover =
          attempt < MAX_AGY_AUTO_RECOVERIES &&
          nextPrompt !== null &&
          recoveryAbort !== null &&
          !recoveryAbort.signal.aborted &&
          !this.isClosed

        if (error.action === 'restart') {
          const access = this.agyAccess.get(sessionId)
          const busy = this.hasActiveWork(sessionId)
          if (!canRecover || !access || busy) {
            if (access) this.agyNeedsRestart.add(sessionId)
            const detail =
              access && busy
                ? t('antigravity.recovery.restartDeferred', { error: error.message })
                : error.message
            throw new AgentRequestError('agent_error', detail, null, undefined, recoveryNoticeId)
          }
          this.hooks.log(
            'warn',
            `agy session ${sessionId} hit inline error (${error.message}); restarting process to recover`,
          )
          initialRecoveryMessage = error.message
          recoveryAction = 'restart'
          recoveryNoticeId = this.upsertAgyRecoveryNotice(
            sessionId,
            recoveryNoticeId,
            t('antigravity.recovery.restartingTitle'),
            error.message,
          )
          try {
            await this.restartAgyForRecovery(sessionId, access)
          } catch (restartError) {
            if (this.isClosed) throw restartError
            if (recoveryAbort.signal.aborted) {
              this.upsertAgyRecoveryNotice(
                sessionId,
                recoveryNoticeId,
                t('antigravity.recovery.cancelledTitle'),
                initialRecoveryMessage,
              )
              answer = {
                response: { stopReason: 'cancelled' },
                tokens: totalTokens,
                models: totalModels,
              }
              break
            }
            throw restartError
          }
          if (this.isClosed) {
            throw new AgentRequestError(
              'closed',
              'Connection closed',
              null,
              undefined,
              recoveryNoticeId,
            )
          }
          if (recoveryAbort.signal.aborted) {
            this.upsertAgyRecoveryNotice(
              sessionId,
              recoveryNoticeId,
              t('antigravity.recovery.cancelledTitle'),
              initialRecoveryMessage,
            )
            answer = {
              response: { stopReason: 'cancelled' },
              tokens: totalTokens,
              models: totalModels,
            }
            break
          }
          currentPrompt = nextPrompt
          continue
        }

        if (error.action === 'continue') {
          if (!canRecover) {
            throw new AgentRequestError(
              'agent_error',
              error.message,
              null,
              undefined,
              recoveryNoticeId,
            )
          }
          this.hooks.log(
            'warn',
            `agy session ${sessionId} hit transient inline error (${error.message}); continuing automatically`,
          )
          initialRecoveryMessage = error.message
          recoveryAction = 'continue'
          recoveryNoticeId = this.upsertAgyRecoveryNotice(
            sessionId,
            recoveryNoticeId,
            t('antigravity.recovery.retryingTitle'),
            error.message,
          )
          const delayMs = this.hooks.agyRetryDelayMs ?? DEFAULT_AGY_RETRY_DELAY_MS
          const waited = await waitForRetryDelay(delayMs, recoveryAbort.signal)
          if (!waited) {
            if (this.isClosed) {
              throw new AgentRequestError(
                'closed',
                'Connection closed',
                null,
                undefined,
                recoveryNoticeId,
              )
            }
            this.upsertAgyRecoveryNotice(
              sessionId,
              recoveryNoticeId,
              t('antigravity.recovery.cancelledTitle'),
              initialRecoveryMessage,
            )
            answer = {
              response: { stopReason: 'cancelled' },
              tokens: totalTokens,
              models: totalModels,
            }
            break
          }
          currentPrompt = nextPrompt
          continue
        }

        throw new AgentRequestError('agent_error', error.message, null, undefined, recoveryNoticeId)
      }
    } catch (error) {
      failed = true
      throw withRecoveryNotice(error)
    } finally {
      ranCompact = this.agyPendingCompact.delete(sessionId)
      this.agyTurnNotice.delete(sessionId)
      this.agyTurnError.delete(sessionId)
      this.agyTurnProgress.delete(sessionId)
      this.agyActivePrompt.delete(sessionId)
      if (recoveryAbort && this.agyRecoveryAborts.get(sessionId) === recoveryAbort) {
        this.agyRecoveryAborts.delete(sessionId)
      }
      chunked = this.chunkUsage.get(sessionId) ?? null
      this.chunkUsage.delete(sessionId)
      called = this.gooseCalls.get(sessionId)?.tokens ?? null
      this.gooseCalls.delete(sessionId)
      this.clearAgyCleanResume(sessionId)
      this.prompting.delete(sessionId)
      const aborted = failed || answer?.response.stopReason === 'cancelled'
      this.carryCommands(sessionId, aborted)
      this.subagents?.turnEnded(sessionId)
      if (this.telemetry) {
        await this.telemetry.sync(sessionId, this.targets.get(sessionId)).catch(() => {})
      }
      if (failed) this.acpMetrics?.onPromptEnd(sessionId, 'cancelled', null)
      await this.switchPending(sessionId)
    }
    const { response, tokens, models } = answer!
    const result: PromptResult = {
      stopReason: isStopReason(response.stopReason) ? response.stopReason : 'end_turn',
      tokens: (this.goose ? called : null) ?? tokens ?? (models.length === 0 ? chunked : null),
      models,
    }
    this.acpMetrics?.onPromptEnd(sessionId, result.stopReason, result.tokens)
    if (planning && result.stopReason === 'end_turn') await this.showPlan(sessionId)
    if (this.agy && result.stopReason === 'end_turn' && compactsAgy(this.version)) {
      if (ranCompact) this.showCompaction(sessionId)
    }
    return result
  }

  private sendPrompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResponse> {
    return this.call(() =>
      this.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: contentBlocks(prompt),
      }),
    )
  }

  /**
   * Follows agy's commands in a session, and shows those that outlived their turn on its board
   * while they run on. Once the last ends, a full access switch that waited for it is made.
   */
  private noteCommand(sessionId: string, update: SessionUpdate, target: SessionTarget): void {
    if (!this.agy) return
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (target.context().replaying) return
    const inTurn = this.prompting.has(sessionId)
    let commands = this.agyCommands.get(sessionId)
    if (!commands) {
      if (!inTurn) return
      commands = new AgyCommands()
      this.agyCommands.set(sessionId, commands)
    }
    if (!commands.follow(update, inTurn, Date.now())) return
    this.showCommands(target, commands)
    if (!inTurn && !commands.running) void this.switchPending(sessionId)
  }

  /** The turn ended: the commands still running carry on, on the session board. */
  private carryCommands(sessionId: string, aborted = false): void {
    const commands = this.agyCommands.get(sessionId)
    const target = this.targets.get(sessionId)
    if (!commands || !target || !commands.turnEnded(aborted)) return
    this.showCommands(target, commands)
  }

  private showCommands(target: SessionTarget, commands: AgyCommands): void {
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: commands.tasks() },
        { kind: 'backgroundRunning', running: commands.running, listed: false },
      ],
    })
  }

  /**
   * Whether any command (including one started during the current turn) or sub-agent is currently
   * active, which an immediate recovery restart would kill.
   */
  private hasActiveWork(sessionId: string): boolean {
    return (
      this.agyCommands.get(sessionId)?.active === true ||
      this.subagents?.running(sessionId) === true
    )
  }

  /**
   * Whether one of agy's commands outlived its turn and runs on, or one of its sub-agents runs,
   * which a restart would stop.
   */
  private runsCommands(sessionId: string): boolean {
    return (
      this.agyCommands.get(sessionId)?.running === true ||
      this.subagents?.running(sessionId) === true
    )
  }

  /** The divider for a compaction agy ran without saying so, as the entry every agent gets. */
  private showCompaction(sessionId: string): void {
    const target = this.targets.get(sessionId)
    if (!target) return
    const ctx = target.context()
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'compaction',
      id: `c:${ctx.nextId()}`,
      status: 'completed',
      summary: '',
    })
    target.apply(out)
  }

  /** Notes a call of agy's that writes the session's plan, once it has written it. */
  private notePlanWrite(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const plans = this.agyPlans.get(sessionId)
    if (!plans || !this.prompting.has(sessionId)) return
    const file = plans.calls.get(update.toolCallId) ?? planWrite(update, sessionId, plans.last)
    if (file === null) return
    plans.calls.set(update.toolCallId, file)
    if (update.status === 'completed') plans.written = { toolCallId: update.toolCallId, file }
  }

  /**
   * Ends a Plan mode turn that wrote agy's plan with the plan, read from agy's file, as an entry
   * that the user is asked to approve once the turn is over.
   */
  private async showPlan(sessionId: string): Promise<void> {
    const plans = this.agyPlans.get(sessionId)
    const written = plans?.written
    const target = this.targets.get(sessionId)
    if (!plans || !written || !target?.readAgentFile) return
    plans.last = written.file
    const { config } = target.context().thread.session
    if (currentMode(config) !== PLAN_MODE) return
    const options = planOptions(config, [
      this.agyBuildModes.get(sessionId) ?? null,
      target.startMode(),
    ])
    if (!options) return
    const markdown = await target.readAgentFile(written.file)
    if (markdown === null || markdown.trim() === '' || this.targets.get(sessionId) !== target) {
      return
    }
    const ctx = target.context()
    // Its own entry: the call that wrote the file keeps its row when agy asked to write it.
    const entryId = `t:${written.toolCallId}#plan`
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'tool',
      id: entryId,
      title: t('antigravity.plan.title'),
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown }],
      locations: [],
      permission: null,
      permissionResult: null,
      planVersion: planRevision(ctx.thread, entryId).version,
    })
    target.apply(out)
    const plan = { entryId, toolCallId: written.toolCallId, file: written.file, markdown, options }
    // The host ends the turn once the prompt has answered.
    setTimeout(() => void this.proposePlan(sessionId, target, plan), 0)
  }

  /**
   * Asks the user about agy's plan: build in a mode, which switches to it and sends what agy's
   * own terminal sends on approval, or keep planning in Plan mode with a note as the next message.
   */
  private async proposePlan(
    sessionId: string,
    target: SessionTarget,
    plan: AgyPlan,
  ): Promise<void> {
    // A turn that started meanwhile means the user went on without answering.
    if (this.targets.get(sessionId) !== target || this.isClosed || this.prompting.has(sessionId)) {
      return
    }
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: plan.toolCallId,
          toolEntryId: plan.entryId,
          output: { patches: [], effects: [] },
          options: plan.options,
          plan: plan.markdown,
        },
        // Nothing of agy's waits on the answer; the host settles the request when it must.
        new AbortController().signal,
      )
    } catch {
      return
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return
    const mode = buildMode(picked.optionId)
    if (mode !== null) {
      try {
        const config = await this.setConfigOption(sessionId, MODE_OPTION, mode)
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: { config: mergeConfig(target.context().thread.session.config, config) },
            },
          ],
          effects: [],
        })
      } catch (error) {
        // The build still runs, in Plan mode, which asks before each change as Default does.
        this.hooks.log('warn', `Could not switch agy to ${mode}: ${(error as Error).message}`)
      }
      target.send(approved(plan.file), { approval: true })
    } else if (picked.optionId === KEEP_PLANNING && picked.note) {
      target.send(picked.note)
    }
  }

  async collect(sessionId: string, text: string): Promise<string[]> {
    const messages: { id: string | null; text: string }[] = []
    this.pending.delete(sessionId)
    this.collectors.set(sessionId, (update) => {
      if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return
      const id = update.messageId ?? null
      const last = messages.at(-1)
      if (last && (id === null || last.id === id)) last.text += update.content.text
      else messages.push({ id, text: update.content.text })
    })
    try {
      await this.prompt(sessionId, [{ type: 'text', text }])
    } finally {
      this.collectors.delete(sessionId)
      this.unregister(sessionId)
    }
    return messages.map((message) => message.text)
  }

  /**
   * `_session/steering`: sends a message into the running turn. With `promptRequired`, an agent
   * with no turn running answers so instead of starting one, and the message stays Sarto's.
   */
  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<'injected' | 'promptRequired'> {
    if (this.agy && steersAgy(this.version)) {
      // agy takes the message as a prompt of its own, which ends the one before it.
      const chain = this.chains.get(sessionId)
      if (!chain) return 'promptRequired'
      let prevNotice: { id: string | null; message: string } | undefined
      let prevError: { update: SessionUpdate; error: AgyInlineError } | undefined
      let prevPrompt: readonly PromptBlock[] | undefined
      let hadProgress = false
      let hadPendingCompact = false
      let completedPriorCompact = false
      let attempted = false
      const restoreState = (): void => {
        if (!attempted || !this.prompting.has(sessionId)) return
        if (prevNotice !== undefined && !this.agyTurnNotice.has(sessionId)) {
          this.agyTurnNotice.set(sessionId, prevNotice)
        }
        if (prevError !== undefined && !this.agyTurnError.has(sessionId)) {
          this.agyTurnError.set(sessionId, prevError)
        }
        if (prevPrompt !== undefined) this.agyActivePrompt.set(sessionId, prevPrompt)
        if (hadProgress) this.agyTurnProgress.add(sessionId)
        if (hadPendingCompact) this.agyPendingCompact.add(sessionId)
        else this.agyPendingCompact.delete(sessionId)
      }
      try {
        const outcome = await chain.steer(() => {
          attempted = true
          prevNotice = this.agyTurnNotice.get(sessionId)
          prevError = this.agyTurnError.get(sessionId)
          prevPrompt = this.agyActivePrompt.get(sessionId)
          hadProgress = this.agyTurnProgress.has(sessionId)
          hadPendingCompact = this.agyPendingCompact.has(sessionId)
          this.agyTurnNotice.delete(sessionId)
          this.agyTurnError.delete(sessionId)
          this.agyTurnProgress.delete(sessionId)
          this.agyActivePrompt.set(sessionId, prompt)
          if (sentCompact(prompt)) {
            this.agyPendingCompact.add(sessionId)
          } else if (this.agyPendingCompact.delete(sessionId)) {
            completedPriorCompact = true
          }
          return this.sendPrompt(sessionId, prompt)
        })
        if (outcome === 'injected') {
          if (completedPriorCompact && compactsAgy(this.version)) {
            this.showCompaction(sessionId)
          }
        } else {
          restoreState()
        }
        return outcome
      } catch (error) {
        restoreState()
        throw error
      }
    }
    const response = await this.call(() =>
      this.connection.agent.request<{ outcome?: unknown }>('_session/steering', {
        sessionId,
        prompt: contentBlocks(prompt),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }),
    )
    if (response?.outcome === 'injected' || response?.outcome === 'promptRequired') {
      return response.outcome
    }
    throw new AgentRequestError(
      'agent_error',
      `Unexpected steering outcome ${JSON.stringify(response?.outcome)}`,
    )
  }

  async cancel(sessionId: string): Promise<void> {
    if (this.agy) {
      this.agyPendingCompact.delete(sessionId)
      const recovery = this.agyRecoveryAborts.get(sessionId)
      if (recovery && !recovery.signal.aborted) recovery.abort()
      // Avoid notifying a session process currently mid-restart; the aborted recovery stops cleanly.
      if (this.agyAccess.get(sessionId)?.restarting) return
    }
    await this.call(() => this.connection.agent.notify(methods.agent.session.cancel, { sessionId }))
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.call(() =>
      this.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
    )
  }

  /**
   * Runs a session's config changes one at a time, so a restart for full access sets again the
   * values the changes before it settled on. A change that fails holds up none after it.
   */
  private serializeConfig<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.configQueues.get(sessionId)
    const result = previous ? previous.then(run) : run()
    const tail = result.then(
      () => {},
      () => {},
    )
    this.configQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (this.configQueues.get(sessionId) === tail) this.configQueues.delete(sessionId)
    })
    return result
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.serializeConfig(sessionId, async () => {
      const access = this.agyAccess.get(sessionId)
      if (access) {
        await access.restarting
        if (optionId === MODE_OPTION && typeof value === 'string') {
          const switched = await this.switchAccess(sessionId, access, value)
          if (switched) return switched
        }
      }
      if (this.agy && optionId === MODE_OPTION && value === PLAN_MODE) {
        const config = this.targets.get(sessionId)?.context().thread.session.config ?? []
        const mode = currentMode(config)
        if (mode !== null && mode !== PLAN_MODE) this.agyBuildModes.set(sessionId, mode)
      }
      const config = await this.requestConfig(sessionId, optionId, value)
      if (!access) return config
      if (optionId === MODE_OPTION && typeof value === 'string' && access.pending !== null) {
        access.pending = null
      }
      access.config = withFullAccess(config, access.full, this.pendingState(sessionId, access))
      return access.config
    })
  }

  private async requestConfig(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const response = await this.call(() =>
      this.connection.agent.request(
        methods.agent.session.setConfigOption,
        typeof value === 'boolean'
          ? { sessionId, configId: optionId, type: 'boolean', value }
          : { sessionId, configId: optionId, value },
      ),
    )
    return this.config(response.configOptions, null)
  }

  // agy's full access.

  /** Current pending or restarting state of a full-access switch for this session. */
  private pendingState(sessionId: string, access: AgyAccess): PendingConfig | null {
    if (access.switching !== null) return { value: access.switching, wait: 'restarting' }
    if (access.pending !== null) {
      return {
        value: access.pending,
        wait: this.prompting.has(sessionId) ? 'turn' : 'background',
      }
    }
    return null
  }

  /**
   * Notes an agy session that was just opened, its process started with the flag when `full`, and
   * returns its options with Full access among them.
   */
  private opened(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    config: ConfigOption[],
    full = false,
  ): ConfigOption[] {
    if (!this.fullAccess) return config
    const shown = withFullAccess(config, full)
    this.agyAccess.set(sessionId, {
      cwd,
      options,
      full,
      config: shown,
      pending: null,
      switching: null,
      restarting: null,
    })
    return shown
  }

  /** Merges full-access and pending switch state into agy config updates without flickering during restart. */
  private withAccess(sessionId: string, out: MapperOutput): MapperOutput {
    const access = this.agyAccess.get(sessionId)
    if (!access) return out
    const pending = this.pendingState(sessionId, access)
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      // While restarting, agy emits `default` before session/resume finishes; keep the prior mode and restarting hint.
      if (access.switching !== null) {
        const keptMode = currentMode(access.config)
        const stabilized =
          keptMode !== null && !access.full
            ? patch.changes.config.map((option) =>
                option.id === MODE_OPTION && option.type === 'select'
                  ? { ...option, value: keptMode }
                  : option,
              )
            : patch.changes.config
        patch.changes.config = withFullAccess(stabilized, access.full, pending)
        continue
      }
      access.config = withFullAccess(patch.changes.config, access.full, pending)
      patch.changes.config = access.config
    }
    return out
  }

  /**
   * Handles mode changes for an agy session with full access: restarts immediately when idle, or
   * queues the switch with a visible pending wait reason when a turn or background work is active.
   */
  private async switchAccess(
    sessionId: string,
    access: AgyAccess,
    mode: string,
  ): Promise<ConfigOption[] | null> {
    const full = mode === FULL_ACCESS
    if (full === access.full) {
      if (full) {
        access.pending = null
        access.config = withFullAccess(access.config, true)
        return access.config
      }
      // Cancelling a pending switch by re-selecting the active mode clears pending without an RPC.
      if (access.pending !== null && currentMode(access.config) === mode) {
        access.pending = null
        access.config = withFullAccess(access.config, false)
        return access.config
      }
      return null
    }
    // Restarting would interrupt the running turn, background commands, or subagents; defer with wait reason.
    if (this.prompting.has(sessionId) || this.runsCommands(sessionId)) {
      access.pending = mode
      access.config = withFullAccess(
        access.config,
        access.full,
        this.pendingState(sessionId, access),
      )
      return access.config
    }
    access.pending = null
    return this.restartAgy(sessionId, access, full, mode)
  }

  /**
   * Applies a queued mode switch once turn and background work finish, after any config change in
   * flight; updates the wait reason if background work still holds it, and rolls back with a
   * thread notice on failure.
   */
  private async switchPending(sessionId: string): Promise<void> {
    if (!this.agyAccess.get(sessionId)?.pending) return
    await this.serializeConfig(sessionId, async () => {
      const access = this.agyAccess.get(sessionId)
      const mode = access?.pending
      if (!access || !mode) return
      if (this.prompting.has(sessionId) || this.runsCommands(sessionId)) {
        const next = this.pendingState(sessionId, access)
        const prev = access.config.find((option) => option.id === MODE_OPTION)?.pending
        if (next && (prev?.wait !== next.wait || prev?.value !== next.value)) {
          access.config = withFullAccess(access.config, access.full, next)
          this.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
        }
        return
      }
      access.pending = null
      const full = mode === FULL_ACCESS
      if (full === access.full || this.isClosed) return
      try {
        const config = await this.restartAgy(sessionId, access, full, mode)
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config } }],
          effects: [],
        })
      } catch (error) {
        const message = (error as Error).message
        this.hooks.log('warn', `Could not switch agy session ${sessionId} to ${mode}: ${message}`)
        const target = this.targets.get(sessionId)
        if (!target) return
        const ctx = target.context()
        const out: MapperOutput = {
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        }
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'error',
          title: t(
            full ? 'antigravity.fullAccess.enterFailed' : 'antigravity.fullAccess.leaveFailed',
          ),
          description: message,
          after: agentEntryBefore(ctx.thread),
        })
        target.apply(out)
      }
    })
  }

  /**
   * Restarts the agy session process to enter or leave full access, restoring other options.
   * Emits a restarting pending state while in flight and rolls back cleanly on failure.
   */
  private async restartAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string,
  ): Promise<ConfigOption[]> {
    const before = { full: access.full, config: withFullAccess(access.config, access.full) }
    const was = currentMode(before.config)
    access.switching = mode
    this.targets.get(sessionId)?.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            config: withFullAccess(before.config, before.full, {
              value: mode,
              wait: 'restarting',
            }),
          },
        },
      ],
      effects: [],
    })
    const run = this.resumeAgy(sessionId, access, full, mode, before.config)
      .then((config) => {
        access.switching = null
        return config
      })
      .catch(async (error: unknown) => {
        try {
          access.config = await this.resumeAgy(
            sessionId,
            access,
            before.full,
            was === null || was === FULL_ACCESS ? HELD_MODE : was,
            before.config,
          )
        } catch {
          access.full = before.full
          access.config = before.config
        } finally {
          access.switching = null
        }
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        })
        throw this.toError(error)
      })
    const restarting = run.then(
      () => {},
      () => {},
    )
    access.restarting = restarting
    try {
      return await run
    } finally {
      if (access.restarting === restarting) access.restarting = null
    }
  }

  /**
   * Restarts the agy session process in place to recover from a broken in-process state (such as
   * `unknown model key`), keeping the current access flag, mode, model, and thought level.
   */
  private async restartAgyForRecovery(
    sessionId: string,
    access: AgyAccess,
  ): Promise<ConfigOption[]> {
    for (let pending = this.configQueues.get(sessionId); pending;) {
      await pending
      const next = this.configQueues.get(sessionId)
      pending = next && next !== pending ? next : undefined
    }
    const before = { full: access.full, config: withFullAccess(access.config, access.full) }
    const was = currentMode(before.config)
    const mode = was === null || was === FULL_ACCESS ? HELD_MODE : was
    access.switching = was ?? mode
    const run = this.resumeAgy(sessionId, access, before.full, mode, before.config)
      .then((config) => {
        access.switching = null
        if (this.agyAccess.get(sessionId) !== access) return config
        access.config = withFullAccess(config, access.full, this.pendingState(sessionId, access))
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        })
        return access.config
      })
      .catch((error: unknown) => {
        access.full = before.full
        access.config = before.config
        access.switching = null
        if (this.agyAccess.get(sessionId) === access) this.agyNeedsRestart.add(sessionId)
        throw this.toError(error)
      })
    const restarting = run.then(
      () => {},
      () => {},
    )
    access.restarting = restarting
    try {
      return await run
    } finally {
      if (access.restarting === restarting) access.restarting = null
    }
  }

  private async resumeAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string,
    values: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    const meta = { ...this.meta(access.options), ...(full ? { [SESSION_FLAG_META]: true } : {}) }
    if (!this.runsCommands(sessionId)) {
      this.agyCleanResumes.add(sessionId)
      this.agySuppressedMessages.delete(sessionId)
    } else {
      this.clearAgyCleanResume(sessionId)
    }
    let response
    try {
      response = await this.connection.agent.request(methods.agent.session.resume, {
        sessionId,
        cwd: access.cwd,
        mcpServers: mcpServers(access.options.mcpServers),
        ...this.additionalDirs(access.options),
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      })
    } catch (error) {
      this.clearAgyCleanResume(sessionId)
      throw error
    }
    this.agyNeedsRestart.delete(sessionId)
    access.full = full
    this.subagents?.restarted(sessionId)
    this.readPlan(response._meta)
    this.allowWithoutAsking(sessionId, access.options)
    let config = this.config(response.configOptions, response.modes)
    for (const option of restoreOrder(values)) {
      if (!lacks(config, option)) continue
      try {
        config = await this.requestConfig(sessionId, option.id, option.value)
      } catch (error) {
        this.hooks.log(
          'warn',
          `agy session ${sessionId} kept ${option.id} after a restart: ${(error as Error).message}`,
        )
      }
    }
    const wanted = full ? HELD_MODE : mode
    if (currentMode(config) !== wanted) {
      config = await this.requestConfig(sessionId, MODE_OPTION, wanted)
    }
    access.config = withFullAccess(config, full)
    return access.config
  }

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    const options = client
      ? { cancellationSignal: client.signal, stopWaitingOnCancel: true }
      : undefined
    const request = (meta?: Record<string, unknown>) =>
      this.call(() =>
        this.connection.agent.request(
          methods.agent.authenticate,
          meta ? { methodId, _meta: meta } : { methodId },
          options,
        ),
      )
    this.signIn = client ?? null
    try {
      if (methodId !== DELEGATED_SIGN_IN || !client) {
        this.readPlan((await request())._meta)
        return
      }
      // Mistral Vibe: `start` answers with the page and an attempt; `complete` waits for the
      // browser to finish it.
      const started = delegatedSignInStart(await request({ action: 'start' }))
      if (!started) throw new AgentRequestError('agent_error', t('agent.noSignInPage'))
      client.openLink(started.url)
      await request({ action: 'complete', attemptId: started.attemptId })
    } finally {
      if (this.signIn === client) this.signIn = null
      for (const [id, signIn] of this.signInRequests) {
        if (signIn === client) this.signInRequests.delete(id)
      }
    }
  }

  async readAuthStatus(): Promise<void> {
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.auth.status, {}),
    )
    const status = mapReportedAuthStatus(response)
    if (!status) {
      this.hooks.ignored(null, 'auth/status with an unknown shape')
      return
    }
    this.hooks.authState?.(status.state)
    if (status.account) this.hooks.account(status.account)
  }

  /**
   * Google Antigravity names its plan in the `_meta` of its sign-in's and sessions' answers while
   * signed in with Google, and none on an API key or a cloud project; the plan's id shows which
   * Google sign-in it is.
   */
  private readPlan(meta: unknown): void {
    if (this.hooks.agentId !== 'antigravity') return
    if (this.version === null || compareVersions(this.version, ANTIGRAVITY_TIER_VERSION) < 0) return
    const plan = antigravityTier(meta)
    if (plan) this.hooks.account({ kind: 'account', label: plan, email: null })
    this.hooks.signInShown?.(plan ? antigravityTierSignIn(meta) : null)
  }

  async logout(): Promise<void> {
    await this.call(() => this.connection.agent.request(methods.agent.logout, {}))
  }

  /** Sends a vendor-specific ACP extension request on this connection. */
  async request<T>(method: string, params?: unknown): Promise<T> {
    return this.call(() => this.connection.agent.request(method, params ?? {})) as Promise<T>
  }

  get hiddenSessions(): boolean {
    return promptsHidden(this.removal)
  }

  get unpromptedSessions(): boolean {
    return this.removal !== null
  }

  /** agy asks for every MCP tool, and Sarto answers for those it allows; other agents ask the user. */
  get allowsOwnTools(): boolean {
    return this.agy
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    this.unregister(sessionId)
    this.unprompted.delete(sessionId)
    const removal = this.removal
    if (!removal) return
    const failed = (error: unknown): void => {
      if (!this.isClosed) log((error as Error).message)
    }
    if (removal === 'close' || removal === 'close-unprompted') {
      await this.closeSession(sessionId).catch(failed)
      return
    }
    await this.deleteSession(sessionId).catch(failed)
    for (const delay of removal === 'delete-again' ? DELETE_AGAIN_MS : []) {
      setTimeout(() => void this.deleteSession(sessionId).catch(failed), delay).unref()
    }
  }
}

/** The `sessionUpdate` of a `session/update` notification the SDK does not know, or null. */
function unknownVariant(message: AnyMessage): string | null {
  if (!('method' in message) || message.method !== 'session/update' || 'id' in message) return null
  const params = message.params as { update?: { sessionUpdate?: unknown } } | undefined
  const variant = params?.update?.sessionUpdate
  if (typeof variant !== 'string') return null
  return KNOWN_UPDATES.has(variant) ? null : variant
}
