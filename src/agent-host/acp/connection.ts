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
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import type { Platform } from '@shared/platform'
import type {
  AgentId,
  ConfigOption,
  PendingConfig,
  PermissionOption,
  TokenTotals,
} from '@shared/thread'
import {
  AGY_FILE_TOKEN_ENV,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
} from '../antigravity-token'
import {
  AgentRequestError,
  ForkSubagentUnsupportedError,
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
import { getEnv, type Env } from '../find-command'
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
  ANTIGRAVITY_ACP_USAGE_VERSION,
  ANTIGRAVITY_TIER_VERSION,
  antigravityTier,
  antigravityTierMultiple,
  antigravityTierSignIn,
  parseAntigravityAcpUsage,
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
import { isAgyForkSubagentUnsupportedError } from './agy-fork'
import { sanitizeAgyModelChoices } from './agy-model'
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
import { PromptChain, steersAgy, type ChainAnswer } from './agy-steering'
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
  unwrapAgyMcpTool,
  type AgyAutoAllow,
} from './agy-tools'
import { fromCodeMode } from './code-mode'
import {
  codebuddyModelSelection,
  isCodebuddyModelDependentOption,
  type CodebuddyInitialModel,
} from './codebuddy-tools'
import { runWithCursorWorkspaceTrust } from './cursor-trust'
import { forkPointMeta, forksAtMessage } from './fork-point'
import {
  CODEBUDDY_NO_PERSIST_FLAG,
  DELETE_AGAIN_MS,
  hiddenRemoval,
  offersSessionFlag,
  promptsHidden,
  sessionMeta,
  type Removal,
} from './hidden-sessions'
import { OMP_ELICITATION, askOmpInCard, describeOmpForm } from './omp-elicitation'
import { formatRpcErrorMessage } from './rpc-error'
import { askedCall, mcpNaming, ownCall, type McpNaming } from './sarto-calls'
import { ownTitles } from './own-titles'
import {
  SESSION_MODELS_META,
  readSessionModelState,
  sessionModelStateConfigOption,
} from './session-models'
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

/** Extracts an Antigravity token-refresh failure from a JSON-RPC error, if present. */
function agyRefreshFailureText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  const formatted = formatRpcErrorMessage(error)
  const routed = routerText(error)
  const candidates = [
    ...(typeof details === 'string' ? [details] : []),
    formatted,
    routed,
    error.message,
  ]
  for (const text of candidates) {
    if (isAgyTokenRefreshFailure(text)) return text
  }
  return null
}

/** Extracts an Antigravity transient network error from a JSON-RPC error, excluding explicit auth rejections. */
function agyTransientNetworkText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  const formatted = formatRpcErrorMessage(error)
  const routed = routerText(error)
  const candidates = [
    ...(typeof details === 'string' ? [details] : []),
    formatted,
    routed,
    error.message,
  ]
  if (candidates.some((text) => isAgyExplicitAuthRejection(text))) return null
  for (const text of candidates) {
    if (isAgyTransientNetworkError(text)) return text
  }
  return null
}

/** Internal `_meta` key used to open a temporary guest session on an active agy process. */
const GUEST_SESSION_META = 'dev.sarto/guest-session'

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
  /** Host OS platform for path/token helpers; defaults to `process.platform`. */
  platform?: Platform
  /** Live agent process handle (for correlating recent ACP logs on transient errors). */
  process?: { pid?: number | null }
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
  /** Called when an in-process ACP `/usage` reply observes refreshed account plan limits. */
  limitsObserved?: (limits: PlanLimit[], observedAt: number) => void
  /** Called when an in-process ACP `/usage` reply observes provider credit balances. */
  balances?: (balances: ProviderBalance[]) => void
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
  const harness = agentId ? harnessOf(agentId) : undefined
  const since = harness ? UNDECLARED_HTTP[harness] : undefined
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

function matchesAgyServerRestartUpdate(update: SessionUpdate): boolean {
  const raw = update as unknown as Record<string, unknown>
  switch (raw.sessionUpdate) {
    case 'notice':
      return (
        (typeof raw.title === 'string' && isAgyServerRestartNotice(raw.title)) ||
        (typeof raw.description === 'string' && isAgyServerRestartNotice(raw.description))
      )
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
      return isAgyServerRestartNotice(text)
    }
    case 'session_message_chunk':
    case 'user_message_chunk':
    case 'agent_message_chunk': {
      const content = raw.content as { type?: unknown; text?: unknown } | undefined
      return (
        content?.type === 'text' &&
        typeof content.text === 'string' &&
        isAgyServerRestartNotice(content.text)
      )
    }
    default:
      return false
  }
}

function sentUsage(prompt: readonly PromptBlock[]): boolean {
  if (prompt.length !== 1) return false
  const [block] = prompt
  return block?.type === 'text' && /^\/usage\s*$/i.test(block.text.trim())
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
  private readonly agyPlanTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** The mode each agy session was in before it entered Plan mode, which a plan builds in. */
  private readonly agyBuildModes = new Map<string, string>()
  /** agy offers full access, once `initialize` has answered. */
  private fullAccess = false
  /** CodeBuddy's session router advertised `--no-session-persistence` for hidden option probes. */
  private codebuddyNoPersist = false
  /** agy 1.5.31+ supports in-process ACP `/usage` quota queries without spawning a second CLI. */
  private agyUsageOverAcp = false
  /** Cached temporary guest session reused for in-process ACP `/usage` queries on agy 1.5.31+. */
  private agyUsageGuest: { hostSessionId: string; guestSessionId: string; cwd: string } | null =
    null
  /** Coalesces concurrent `readLiveLimits()` calls on agy 1.5.31+. */
  private agyUsageRun: Promise<PlanLimit[] | null> | null = null
  /** Captures streamed `/usage` markdown text during a user-initiated agy `/usage` turn. */
  private readonly agyUsageCapture = new Map<string, string>()
  /** agy takes a system prompt addition for a new session, once `initialize` has answered. */
  private appendsSystemPrompt = false
  /** Agent advertised `sessionCapabilities.additionalDirectories` in `initialize`. */
  private supportsAdditionalDirectories = false
  /** agy's sessions while it offers full access. */
  private readonly agyAccess = new Map<string, AgyAccess>()
  /** The last config change queued for each session, which the next one waits for. */
  private readonly configQueues = new Map<string, Promise<void>>()
  /** Waiters blocked in `prompt()` on `configQueues`, resolved false immediately on `cancel()`. */
  private readonly promptConfigWaiters = new Map<string, Set<() => void>>()
  /** Sessions whose model list came from legacy `SessionModelState` (`models`) instead of `configOptions`. */
  private readonly legacyModelSessions = new Set<string>()
  /** Last known mapped session config per session (for model option lookup before `register()`). */
  private readonly sessionModelConfigs = new Map<string, ConfigOption[]>()
  /** CodeBuddy sessions whose reported initial model has not yet been sent back explicitly. */
  private readonly codebuddyUnsyncedModels = new Map<string, CodebuddyInitialModel>()
  /** CodeBuddy sessions whose runtime model has already been explicitly synced in this attachment. */
  private readonly codebuddySyncedModels = new Set<string>()
  /** Sequence counter for synthetic OMP elicitation toolCallIds. */
  private ompElicitationSeq = 0
  /** The prompts of each agy turn running, for an agy that takes a message into one. */
  private readonly chains = new Map<string, PromptChain>()
  /** agy sessions resumed right after Sarto's own clean idle release, cleared after the first prompt. */
  private readonly agyCleanResumes = new Set<string>()
  /** Trailing error notice observed during the current agy prompt. */
  private readonly agyTurnNotice = new Map<string, { id: string | null; message: string }>()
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
  /** Where each agy session was opened and with which servers, for sub-agents and context estimates. */
  private readonly agyOpened = new Map<string, { cwd: string; options: SessionOptions }>()
  /** The session each of agy's sub-agents was loaded under. */
  private readonly subagentParents = new Map<string, string>()
  /** Sub-agents opened again whose replay Sarto already shows. */
  private readonly muted = new Set<string>()
  /** In-process live limits reader for agy 1.5.31+; undefined for other ACP agents. */
  readonly readLiveLimits?: (existingLimits?: readonly PlanLimit[]) => Promise<PlanLimit[] | null>
  /** Native fork-rewind eligibility check for agy (false after subagents); undefined for others. */
  readonly canForkRewind?: (sessionId: string, cwd: string) => Promise<boolean>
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
    if (this.agy) {
      this.readLiveLimits = (existingLimits) => this.readAgyLiveLimits(existingLimits)
      this.canForkRewind = (sessionId) => this.canAgyForkRewind(sessionId)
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
        const context = target.context()
        // A call through `call_mcp_tool` or Sarto's gateway asks and shows as the tool it runs.
        const asked = this.agy
          ? unwrapAgyMcpTool(ctx.params.toolCall, context.scope)
          : ctx.params.toolCall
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
        const knownMcpServers = this.agy ? this.agyKnownMcpServers(ctx.params.sessionId) : undefined
        const shaped = this.agy
          ? await inWholeFile(
              fromAgy(asked, knownMcpServers),
              (file) => target.readProjectFile?.(file) ?? Promise.resolve(null),
            )
          : ctx.params.toolCall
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
        if (this.omp && asked && typeof sessionId === 'string') {
          const ompResponse = await askOmpInCard(ctx.params, {
            toolCallId: `omp-elicit-${++this.ompElicitationSeq}`,
            target: asked,
            signal: ctx.signal,
            agentName: this.hooks.name,
          })
          if (ompResponse) return ompResponse
          if (ctx.params.mode === 'form') {
            const info = describeOmpForm(ctx.params)
            const detail = `unrecognized omp form elicitation (keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail)
            // Returning an RPC error lets OMP surface the schema mismatch as a tool error instead
            // of falsely aborting the turn as "Ask tool was cancelled by the user".
            throw RequestError.invalidParams(undefined, detail)
          }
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
  }

  static connect(transport: AcpTransport | AgentTransport, hooks: AcpHooks): AcpConnection {
    return new AcpConnection(acpTransport(transport), hooks)
  }

  /** Records traffic, preserves legacy `models` into `_meta`, and drops unknown update variants. */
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
          controller.enqueue(preserveSessionModels(message))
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

  /** Known MCP server names configured on an agy session (HTTP and stdio), for flat-name splitting. */
  private agyKnownMcpServers(sessionId: string): string[] {
    const names = new Set<string>()
    const rootId = this.agyRootOf(sessionId)
    for (const server of this.agyOpened.get(rootId)?.options.mcpServers ?? []) {
      if (server.name) names.add(server.name)
    }
    for (const server of this.autoAllowed.get(sessionId)?.byServer.keys() ?? []) {
      if (server) names.add(server)
    }
    if (rootId !== sessionId) {
      for (const server of this.autoAllowed.get(rootId)?.byServer.keys() ?? []) {
        if (server) names.add(server)
      }
    }
    return [...names]
  }

  /** Walks subagent parent links to find the root agy session id. */
  private agyRootOf(sessionId: string): string {
    let root = sessionId
    const seen = new Set<string>()
    while (!seen.has(root)) {
      seen.add(root)
      const parent = this.subagentParents.get(root) ?? this.subagents?.parentOf(root)
      if (!parent) break
      root = parent
    }
    return root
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

  /** Whether the agent is agy (including added profiles), whose tool calls take a shape of their own. */
  private get agy(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'antigravity'
  }

  /** Whether the agent is Goose, which reports per-model-call usage on custom notifications. */
  private get goose(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'goose'
  }

  /** Whether the agent is Cursor (including custom profiles). */
  private get cursor(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'cursor'
  }

  /** Whether the agent is CodeBuddy Code (including custom profiles). */
  private get codebuddy(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'codebuddy'
  }

  /** Whether the agent is OMP (including custom profiles). */
  private get omp(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'omp'
  }

  /** Sums usage reported on streamed chunks during a turn when the prompt response omits it. */
  private countChunk(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    if (replaying || !this.prompting.has(sessionId)) return
    const tokens = chunkTokens(update)
    if (!tokens) return
    this.chunkUsage.set(sessionId, addTokenTotals(this.chunkUsage.get(sessionId) ?? null, tokens))
  }

  /** Sums per-model-call usage reported on goose's custom session notifications. */
  private countGooseCall(params: unknown): void {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !this.prompting.has(sessionId)) return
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
  }

  private map(sessionId: string, update: SessionUpdate, ctx: MapperContext): MapperOutput {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      if (
        this.codebuddy &&
        update.sessionUpdate === 'config_option_update' &&
        !this.codebuddySyncedModels.has(sessionId)
      ) {
        const selection = codebuddyModelSelection(this.config(update.configOptions, null))
        if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
      }
      if (
        (this.agy || this.legacyModelSessions.has(sessionId)) &&
        update.sessionUpdate === 'config_option_update'
      ) {
        const mapped = this.config(update.configOptions, null)
        const prev = ctx.thread.session.config
        const next = mergeConfig(prev, mapped)
        this.sessionModelConfigs.set(sessionId, next)
        return { patches: [{ op: 'session.update', changes: { config: next } }], effects: [] }
      }
      return mapSessionUpdate(update, ctx)
    }
    if (this.agy && onAgyOwnFiles(update, ctx)) return { patches: [], effects: [] }
    const shaped = this.agy
      ? fromAgy(unwrapAgyMcpTool(update, ctx.scope), this.agyKnownMcpServers(sessionId))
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
    const inPrompt = !fromEarlyBuffer && this.prompting.has(sessionId)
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

  private deliver(sessionId: string, update: SessionUpdate): void {
    if (this.muted.has(sessionId)) return
    if (this.shouldSuppressAgyRestartUpdate(sessionId, update)) return
    this.learnChild(sessionId, update)
    const target = this.targets.get(sessionId)
    if (target) {
      if (this.agy && !target.context().replaying && matchesAgyServerRestartUpdate(update)) {
        // agy stopped all subagents when its server restarted; converge tracked running children.
        void this.subagents?.reconcileRestarted(this.agyRootOf(sessionId))
      }
      if (
        this.agy &&
        this.agyUsageCapture.has(sessionId) &&
        !target.context().replaying &&
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text'
      ) {
        this.agyUsageCapture.set(
          sessionId,
          (this.agyUsageCapture.get(sessionId) ?? '') + update.content.text,
        )
      }
      this.notePlanWrite(sessionId, update)
      const ctx = target.context()
      const replaying = ctx.replaying
      this.countChunk(sessionId, update, replaying)
      const out = this.withAccess(sessionId, this.map(sessionId, update, ctx))
      target.apply(out)
      if (!replaying && this.agy) {
        if (
          (update.sessionUpdate === 'agent_message_chunk' &&
            update.content.type === 'text' &&
            update.content.text !== '') ||
          AGY_PROGRESS_UPDATES.has(update.sessionUpdate)
        ) {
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
    const replaying = target.context().replaying
    for (const update of early.updates) {
      if (this.shouldSuppressAgyRestartUpdate(sessionId, update, true)) continue
      target.apply(this.withAccess(sessionId, this.map(sessionId, update, target.context())))
      this.subagents?.noted(sessionId, update, replaying)
    }
  }

  unregister(sessionId: string, target?: SessionTarget): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    this.pending.delete(sessionId)
    this.agyPlans.delete(sessionId)
    this.clearAgyPlanTimer(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.agyCommands.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agyUsageCapture.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.cancelPromptConfigWaiters(sessionId)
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
    for (const timer of this.agyPlanTimers.values()) clearTimeout(timer)
    this.agyPlanTimers.clear()
    for (const sessionId of [...this.promptConfigWaiters.keys()]) {
      this.cancelPromptConfigWaiters(sessionId)
    }
    this.legacyModelSessions.clear()
    this.sessionModelConfigs.clear()
    this.codebuddyUnsyncedModels.clear()
    this.codebuddySyncedModels.clear()
    this.agyUsageGuest = null
    this.agyUsageCapture.clear()
    this.agyCleanResumes.clear()
    this.agyTurnNotice.clear()
    this.agyPendingCompact.clear()
    this.agySuppressedMessages.clear()
    this.connection.close()
    this.transport.close()
  }

  private config(
    options: Parameters<typeof mapConfig>[0],
    modes: Parameters<typeof mapConfig>[1],
    meta?: Record<string, unknown> | null,
  ): ConfigOption[] {
    const mapped = mapConfig(options, modes)
    if (meta) {
      const modelIndex = mapped.findIndex((option) => option.category === 'model')
      const existingModel = modelIndex >= 0 ? mapped[modelIndex] : undefined
      const missingModelChoices =
        !existingModel ||
        existingModel.type !== 'select' ||
        (existingModel.choices?.length ?? 0) === 0
      if (missingModelChoices) {
        const modelOption = sessionModelStateConfigOption(
          readSessionModelState(meta[SESSION_MODELS_META]),
        )
        if (modelOption) {
          if (modelIndex >= 0) mapped[modelIndex] = modelOption
          else mapped.push(modelOption)
        }
      }
    }
    if (this.agy) return sanitizeAgyModelChoices(mapped)
    return mapped
  }

  private withCursorWorkspaceTrust<T>(
    cwd: string,
    options: SessionOptions,
    run: () => Promise<T>,
  ): Promise<T> {
    return runWithCursorWorkspaceTrust(
      {
        isCursor: this.cursor,
        cwd,
        hidden: options.hidden,
        env: this.hooks.env,
        home: this.hooks.home,
        platform: this.hooks.platform,
        log: (level, message) => this.hooks.log(level, message),
      },
      run,
    )
  }

  private async call<T>(run: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
      return await run()
    } catch (error) {
      throw await this.toAsyncError(error, startedAt)
    }
  }

  private async toAsyncError(error: unknown, sinceMs: number): Promise<AgentRequestError> {
    return this.verifyAgyAuthError(this.toError(error), sinceMs)
  }

  private async verifyAgyAuthError(
    mapped: AgentRequestError,
    sinceMs: number,
  ): Promise<AgentRequestError> {
    if (!this.agy || mapped.kind !== 'auth_required' || mapped.code !== AUTH_REQUIRED) {
      return mapped
    }
    if (isAgyExplicitAuthRejection(mapped.message)) return mapped
    const platform = this.hooks.platform ?? (process.platform as Platform)
    const home =
      this.hooks.home ??
      (this.hooks.env
        ? (getEnv(this.hooks.env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? null)
        : null)
    if (!home) return mapped
    const fileTokenRequired =
      this.hooks.home !== undefined ||
      (this.hooks.env !== undefined && getEnv(this.hooks.env, AGY_FILE_TOKEN_ENV, platform) === '1')
    const pids: number[] = []
    if (this.hooks.process?.pid) pids.push(this.hooks.process.pid)
    const transient = await detectAgyRecentAcpTransientNetworkError({
      home,
      platform,
      sinceMs,
      fileTokenRequired,
      pids,
    })
    if (transient === null) return mapped
    this.hooks.log(
      'warn',
      `agy returned bare -32000 while recent acp-server log recorded a transient network error; keeping signed-in state: ${transient}`,
    )
    return new AgentRequestError('agent_error', transient, mapped.code, mapped.data)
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
      if (this.agy && error.code === AUTH_REQUIRED) {
        const refreshFailure = agyRefreshFailureText(error)
        if (refreshFailure !== null) {
          return new AgentRequestError('auth_required', refreshFailure, error.code, error.data)
        }
        const transientError = agyTransientNetworkText(error)
        if (transientError !== null) {
          return new AgentRequestError('agent_error', transientError, error.code, error.data)
        }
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
            : this.omp
              ? { ...CLIENT_CAPABILITIES, elicitation: OMP_ELICITATION }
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
    this.agyUsageOverAcp =
      this.agy &&
      result.version !== null &&
      compareVersions(result.version, ANTIGRAVITY_ACP_USAGE_VERSION) >= 0
    this.fullAccess = this.agy && offersFullAccess(result.version, init._meta)
    this.codebuddyNoPersist =
      this.codebuddy && offersSessionFlag(init._meta, CODEBUDDY_NO_PERSIST_FLAG)
    this.appendsSystemPrompt = this.agy && takesSystemPromptAppend(result.version, caps)
    this.supportsAdditionalDirectories = session.additionalDirectories != null
    this.naming = mcpNaming(init.agentInfo)
    this.removal = hiddenRemoval(
      this.hooks.agentId,
      result.capabilities,
      result.version,
      init._meta,
    )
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
      void this.connection.closed.then(() => subagents.stop({ converge: true }))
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
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.call(() =>
          this.connection.agent.request(methods.agent.session.new, {
            cwd,
            mcpServers: mcpServers(options.mcpServers),
            ...extraDirs,
            ...(sent ? { _meta: sent } : {}),
          }),
        ),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    const noPersist = this.codebuddyNoPersist && options.hidden !== undefined
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full || noPersist)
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
    const hasNativeModel = this.hasNativeModelOption(response.configOptions)
    const config = this.opened(
      response.sessionId,
      cwd,
      options,
      this.config(response.configOptions, response.modes, response._meta),
      full,
    )
    this.noteSessionModelState(response.sessionId, config, hasNativeModel, response._meta)
    this.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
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
      response = await this.withCursorWorkspaceTrust(cwd, options, () =>
        this.call(() =>
          this.connection.agent.request(methods.agent.session.load, {
            sessionId,
            cwd,
            mcpServers: mcpServers(options.mcpServers),
            ...this.additionalDirs(options),
            ...(meta ? { _meta: meta } : {}),
          }),
        ),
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
    const hasNativeModel = this.hasNativeModelOption(response.configOptions)
    const config = this.opened(
      sessionId,
      cwd,
      options,
      this.config(response.configOptions, response.modes, response._meta),
    )
    this.noteSessionModelState(sessionId, config, hasNativeModel, response._meta)
    this.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return { config }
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
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.call(() =>
          this.connection.agent.request(methods.agent.session.resume, {
            sessionId,
            cwd,
            mcpServers: mcpServers(options.mcpServers),
            ...extraDirs,
            ...(sent ? { _meta: sent } : {}),
          }),
        ),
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
    await this.subagents?.reconcileRestarted(sessionId)
    const hasNativeModel = this.hasNativeModelOption(response.configOptions)
    const config = this.opened(
      sessionId,
      cwd,
      options,
      this.config(response.configOptions, response.modes, response._meta),
      full,
    )
    this.noteSessionModelState(sessionId, config, hasNativeModel, response._meta)
    this.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return { config }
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

  private agyForkSubagentUnsupportedError(error: unknown): ForkSubagentUnsupportedError {
    const agent = this.hooks.name ?? t('agent.theAgent')
    const candidate = error as { code?: unknown; data?: unknown } | null | undefined
    const code = typeof candidate?.code === 'number' ? candidate.code : null
    return new ForkSubagentUnsupportedError(
      t('session.cannotForkAgySubagent', { agent }),
      code,
      candidate?.data,
    )
  }

  private async canAgyForkRewind(sessionId: string): Promise<boolean> {
    if (this.subagents) {
      return !(await this.subagents.hasStoredChildren(sessionId))
    }
    for (const parentId of this.subagentParents.values()) {
      if (parentId === sessionId) return false
    }
    const store = this.hooks.agyStore ?? agyStore(agyStoreFile(this.hooks.home))
    try {
      const rows = await store([sessionId])
      return rows.length === 0
    } catch {
      return true
    }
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
    let response
    try {
      response = await this.withCursorWorkspaceTrust(cwd, options, () =>
        this.call(() =>
          this.connection.agent.request(methods.agent.session.fork, {
            sessionId,
            cwd,
            mcpServers: mcpServers(options.mcpServers),
            ...this.additionalDirs(options),
            ...(forkMeta ? { _meta: forkMeta } : {}),
          }),
        ),
      )
    } catch (error) {
      if (this.agy && isAgyForkSubagentUnsupportedError(error)) {
        throw this.agyForkSubagentUnsupportedError(error)
      }
      throw error
    }
    this.readPlan(response._meta)
    this.allowWithoutAsking(response.sessionId, options)
    if (options.hidden && !promptsHidden(this.removal)) this.unprompted.add(response.sessionId)
    else {
      this.openedAgy(response.sessionId, cwd, options)
      this.telemetry?.initNew(response.sessionId)
    }
    const hasNativeModel = this.hasNativeModelOption(response.configOptions)
    const config = this.opened(
      response.sessionId,
      cwd,
      options,
      this.config(response.configOptions, response.modes, response._meta),
    )
    this.noteSessionModelState(response.sessionId, config, hasNativeModel, response._meta)
    this.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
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
    if (this.agyUsageGuest?.hostSessionId === sessionId) {
      this.agyUsageGuest = null
    }
    this.pending.delete(sessionId)
    this.prompting.delete(sessionId)
    this.unprompted.delete(sessionId)
    this.muted.delete(sessionId)
    this.autoAllowed.delete(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.agyAccess.delete(sessionId)
    this.agyPlans.delete(sessionId)
    this.clearAgyPlanTimer(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.configQueues.delete(sessionId)
    this.cancelPromptConfigWaiters(sessionId)
    this.legacyModelSessions.delete(sessionId)
    this.sessionModelConfigs.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.agyCommands.delete(sessionId)
    this.agyOpened.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agyUsageCapture.delete(sessionId)
    this.agySuppressedMessages.delete(sessionId)
    this.clearAgyCleanResume(sessionId)
    this.subagentParents.delete(sessionId)
    this.subagents?.forget(sessionId)
    this.telemetry?.forget(sessionId)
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

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    // Prompted, it would stay in the agent's history after its removal.
    if (this.unprompted.has(sessionId)) {
      throw new Error(`${this.hooks.name ?? 'The agent'}'s hidden sessions are never prompted`)
    }
    if (!(await this.waitForPendingConfig(sessionId))) {
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    if (
      this.codebuddy &&
      this.codebuddyUnsyncedModels.has(sessionId) &&
      !(await this.ensureCodebuddyModelBeforePrompt(sessionId))
    ) {
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    await this.agyAccess.get(sessionId)?.restarting
    const planning = this.agy && plansAgy(this.version) && this.targets.has(sessionId)
    if (planning) {
      const plans = this.agyPlans.get(sessionId)
      this.agyPlans.set(sessionId, { calls: new Map(), written: null, last: plans?.last ?? null })
    }
    this.prompting.add(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    if (this.agy) {
      this.agyTurnNotice.delete(sessionId)
      if (sentCompact(prompt)) this.agyPendingCompact.add(sessionId)
      else this.agyPendingCompact.delete(sessionId)
      if (this.agyUsageOverAcp && sentUsage(prompt)) this.agyUsageCapture.set(sessionId, '')
      else this.agyUsageCapture.delete(sessionId)
    }
    let answer: ChainAnswer | null = null
    let failed = false
    let ranCompact: boolean
    let capturedUsageText: string | undefined
    let chunked: TokenTotals | null
    let called: TokenTotals | null
    try {
      const sent = this.sendPrompt(sessionId, prompt)
      if (this.agy && steersAgy(this.version)) {
        const chain = new PromptChain(sent)
        this.chains.set(sessionId, chain)
        try {
          answer = await chain.settle()
        } finally {
          if (this.chains.get(sessionId) === chain) this.chains.delete(sessionId)
        }
      } else {
        const response = await sent
        answer = {
          response,
          tokens: mapTokenTotals(response.usage),
          models: mapModelUsage(response._meta),
        }
      }
      if (this.agy) {
        const resolvedStop = isStopReason(answer.response.stopReason)
          ? answer.response.stopReason
          : 'end_turn'
        const trailingNotice = this.agyTurnNotice.get(sessionId) ?? null
        this.agyTurnNotice.delete(sessionId)
        if (resolvedStop === 'end_turn' && trailingNotice) {
          throw new AgentRequestError(
            'agent_error',
            trailingNotice.message,
            null,
            undefined,
            trailingNotice.id,
          )
        }
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      ranCompact = this.agyPendingCompact.delete(sessionId)
      capturedUsageText = this.agyUsageCapture.get(sessionId)
      this.agyUsageCapture.delete(sessionId)
      this.agyTurnNotice.delete(sessionId)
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
      await this.switchPending(sessionId)
    }
    const { response, tokens, models } = answer!
    const result: PromptResult = {
      stopReason: isStopReason(response.stopReason) ? response.stopReason : 'end_turn',
      tokens: (this.goose ? called : null) ?? tokens ?? (models.length === 0 ? chunked : null),
      models,
    }
    if (this.agy && result.stopReason === 'end_turn' && capturedUsageText) {
      const observedAt = Date.now()
      const parsed = parseAntigravityAcpUsage(capturedUsageText, observedAt)
      if (parsed) {
        if (parsed.usage.balances.length > 0) {
          this.hooks.balances?.(parsed.usage.balances)
        }
        if (parsed.usage.limits.length > 0) {
          this.hooks.limitsObserved?.(parsed.usage.limits, observedAt)
        }
        if (parsed.context) {
          const target = this.targets.get(sessionId)
          if (target) {
            const prev = target.context().thread.session.usage
            target.apply({
              patches: [
                {
                  op: 'session.update',
                  changes: {
                    usage: {
                      used: parsed.context.used,
                      size: parsed.context.size,
                      cost: prev?.cost ?? null,
                      tokens: prev?.tokens ?? null,
                      ...(prev?.cache ? { cache: prev.cache } : {}),
                    },
                  },
                },
              ],
              effects: [],
            })
          }
        }
      }
    }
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
    this.clearAgyPlanTimer(sessionId)
    const timer = setTimeout(() => {
      if (this.agyPlanTimers.get(sessionId) === timer) this.agyPlanTimers.delete(sessionId)
      void this.proposePlan(sessionId, target, plan)
    }, 0)
    this.agyPlanTimers.set(sessionId, timer)
  }

  private clearAgyPlanTimer(sessionId: string): void {
    const timer = this.agyPlanTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.agyPlanTimers.delete(sessionId)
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
      let hadPendingCompact = false
      let completedPriorCompact = false
      let attempted = false
      const restoreState = (): void => {
        if (!attempted || !this.prompting.has(sessionId)) return
        if (prevNotice !== undefined && !this.agyTurnNotice.has(sessionId)) {
          this.agyTurnNotice.set(sessionId, prevNotice)
        }
        if (hadPendingCompact) this.agyPendingCompact.add(sessionId)
        else this.agyPendingCompact.delete(sessionId)
      }
      try {
        const outcome = await chain.steer(() => {
          attempted = true
          prevNotice = this.agyTurnNotice.get(sessionId)
          hadPendingCompact = this.agyPendingCompact.has(sessionId)
          this.agyTurnNotice.delete(sessionId)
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
    this.clearAgyPlanTimer(sessionId)
    if (this.agy) this.agyPendingCompact.delete(sessionId)
    this.cancelPromptConfigWaiters(sessionId)
    await this.call(() => this.connection.agent.notify(methods.agent.session.cancel, { sessionId }))
  }

  /**
   * Waits for any queued config updates on `sessionId` before sending `session/prompt`, returning
   * `false` immediately if `cancel(sessionId)` interrupts the wait.
   */
  private async waitForPendingConfig(sessionId: string): Promise<boolean> {
    let pending = this.configQueues.get(sessionId)
    while (pending) {
      let cancelled = false
      let wakeCancel!: () => void
      const onCancel = new Promise<void>((resolve) => {
        wakeCancel = () => {
          cancelled = true
          resolve()
        }
      })
      let waiters = this.promptConfigWaiters.get(sessionId)
      if (!waiters) {
        waiters = new Set()
        this.promptConfigWaiters.set(sessionId, waiters)
      }
      waiters.add(wakeCancel)
      try {
        await Promise.race([pending, onCancel])
      } finally {
        waiters.delete(wakeCancel)
        if (waiters.size === 0) this.promptConfigWaiters.delete(sessionId)
      }
      if (cancelled || this.isClosed) return false
      const next = this.configQueues.get(sessionId)
      pending = next && next !== pending ? next : undefined
    }
    return true
  }

  private cancelPromptConfigWaiters(sessionId: string): void {
    const waiters = this.promptConfigWaiters.get(sessionId)
    if (!waiters) return
    this.promptConfigWaiters.delete(sessionId)
    for (const wake of waiters) wake()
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
      if (
        this.codebuddy &&
        this.codebuddyUnsyncedModels.has(sessionId) &&
        !this.isModelOption(sessionId, optionId) &&
        isCodebuddyModelDependentOption(
          optionId,
          this.targets.get(sessionId)?.context().thread.session.config ??
            this.sessionModelConfigs.get(sessionId) ??
            [],
        )
      ) {
        await this.syncCodebuddyModel(sessionId)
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
    const isModelSwitch = typeof value === 'string' && this.isModelOption(sessionId, optionId)
    if (isModelSwitch && this.legacyModelSessions.has(sessionId)) {
      try {
        const updated = await this.requestSessionModel(sessionId, optionId, value)
        if (this.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      } catch (error) {
        if (!(error instanceof AgentRequestError && error.code === -32601)) throw error
        // Agent did not accept legacy `session/set_model`; fall back to `session/set_config_option`.
        this.legacyModelSessions.delete(sessionId)
      }
    }
    let response
    try {
      response = await this.call(() =>
        this.connection.agent.request(
          methods.agent.session.setConfigOption,
          typeof value === 'boolean'
            ? { sessionId, configId: optionId, type: 'boolean', value }
            : { sessionId, configId: optionId, value },
        ),
      )
    } catch (error) {
      if (
        isModelSwitch &&
        (this.codebuddy || optionId === 'model') &&
        error instanceof AgentRequestError &&
        error.code === -32601
      ) {
        this.legacyModelSessions.add(sessionId)
        const updated = await this.requestSessionModel(sessionId, optionId, value)
        if (this.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      }
      throw error
    }
    if (this.codebuddy && isModelSwitch) {
      this.markCodebuddyModelSynced(sessionId)
    }
    const mapped = this.config(response.configOptions, null)
    if (mapped.length > 0) this.sessionModelConfigs.set(sessionId, mapped)
    return mapped
  }

  private hasNativeModelOption(configOptions: Parameters<typeof mapConfig>[0]): boolean {
    return (configOptions ?? []).some(
      (option) =>
        option.category === 'model' &&
        (option.type !== 'select' || (option.options?.length ?? 0) > 0),
    )
  }

  private noteSessionModelState(
    sessionId: string,
    config: ConfigOption[],
    hasNativeModel: boolean,
    meta: Record<string, unknown> | null | undefined,
  ): void {
    this.sessionModelConfigs.set(sessionId, config)
    const hasLegacyModel =
      !hasNativeModel && readSessionModelState(meta?.[SESSION_MODELS_META]) !== null
    if (hasLegacyModel) this.legacyModelSessions.add(sessionId)
    else this.legacyModelSessions.delete(sessionId)
  }

  private isModelOption(sessionId: string, optionId: string): boolean {
    if (optionId === 'model') return true
    if (this.codebuddyUnsyncedModels.get(sessionId)?.optionId === optionId) return true
    const known =
      this.targets.get(sessionId)?.context().thread.session.config ??
      this.sessionModelConfigs.get(sessionId) ??
      []
    return known.some((option) => option.id === optionId && option.category === 'model')
  }

  private noteCodebuddyUnsyncedModel(
    sessionId: string,
    config: readonly ConfigOption[],
    options: SessionOptions,
  ): void {
    if (!this.codebuddy) return
    if (options.hidden === 'options' || options.hidden === 'limits') {
      this.codebuddyUnsyncedModels.delete(sessionId)
      this.codebuddySyncedModels.add(sessionId)
      return
    }
    this.codebuddySyncedModels.delete(sessionId)
    const selection = codebuddyModelSelection(config)
    if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
    else this.codebuddyUnsyncedModels.delete(sessionId)
  }

  private markCodebuddyModelSynced(sessionId: string): void {
    this.codebuddySyncedModels.add(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
  }

  private async syncCodebuddyModel(sessionId: string): Promise<ConfigOption[] | null> {
    if (!this.codebuddy || this.isClosed) return null
    const pending = this.codebuddyUnsyncedModels.get(sessionId)
    if (!pending) return null
    try {
      return await this.requestConfig(sessionId, pending.optionId, pending.value)
    } catch (error) {
      if (this.isClosed) return null
      if (error instanceof AgentRequestError && error.code === -32601) {
        this.markCodebuddyModelSynced(sessionId)
      }
      this.hooks.log(
        'warn',
        `CodeBuddy session ${sessionId} failed to sync initial model ${pending.value}: ${(error as Error).message}`,
      )
      return null
    }
  }

  private async ensureCodebuddyModelBeforePrompt(sessionId: string): Promise<boolean> {
    if (!this.codebuddy || !this.codebuddyUnsyncedModels.has(sessionId)) return true
    // Queue the initial model sync on the per-session config tail so prompt cancellation interrupts
    // waiting via `waitForPendingConfig` and concurrent config calls stay strictly ordered.
    void this.serializeConfig(sessionId, async () => {
      const updated = await this.syncCodebuddyModel(sessionId)
      if (!updated || updated.length === 0 || this.isClosed) return
      const target = this.targets.get(sessionId)
      if (!target) return
      const current = target.context().thread.session.config
      const merged = mergeConfig(current, updated)
      if (JSON.stringify(current) !== JSON.stringify(merged)) {
        target.apply({
          patches: [{ op: 'session.update', changes: { config: merged } }],
          effects: [],
        })
      }
    })
    return this.waitForPendingConfig(sessionId)
  }

  /**
   * Sends legacy ACP `session/set_model` for adapters exposing models via `SessionModelState`
   * rather than populated `configOptions`, returning the updated `ConfigOption[]`.
   */
  private async requestSessionModel(
    sessionId: string,
    optionId: string,
    modelId: string,
  ): Promise<ConfigOption[]> {
    await this.call(() =>
      this.connection.agent.request('session/set_model', { sessionId, modelId }),
    )
    const known =
      this.targets.get(sessionId)?.context().thread.session.config ??
      this.sessionModelConfigs.get(sessionId) ??
      []
    const updated = known.map((option) =>
      option.id === optionId && option.type === 'select' ? { ...option, value: modelId } : option,
    )
    this.sessionModelConfigs.set(sessionId, updated)
    return updated
  }

  /**
   * Reads refreshed Antigravity plan limits in-process over ACP `/usage` (agy 1.5.31+) using a
   * temporary guest session anchored on an open agy session, without spawning a second CLI.
   * Returns `[]` for session-only or credits-only replies, or `null` when unavailable/unreadable.
   */
  private readAgyLiveLimits(existingLimits?: readonly PlanLimit[]): Promise<PlanLimit[] | null> {
    if (!this.agyUsageOverAcp || this.isClosed) return Promise.resolve(null)
    if (this.agyUsageRun) return this.agyUsageRun
    const run = (async (): Promise<PlanLimit[] | null> => {
      const activeHost =
        [...this.agyOpened.entries()].find(([id]) => this.targets.has(id)) ??
        [...this.agyOpened.entries()][0]
      if (!activeHost) return null
      const [hostSessionId, opened] = activeHost
      const queryGuest = async (guestId: string): Promise<string> => {
        let text = ''
        this.pending.delete(guestId)
        this.collectors.set(guestId, (update) => {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            text += update.content.text
          }
        })
        try {
          await this.sendPrompt(guestId, [{ type: 'text', text: '/usage' }])
        } finally {
          this.collectors.delete(guestId)
        }
        return text
      }
      const ensureGuest = async (): Promise<string> => {
        if (
          this.agyUsageGuest &&
          this.agyUsageGuest.hostSessionId === hostSessionId &&
          this.agyOpened.has(hostSessionId)
        ) {
          return this.agyUsageGuest.guestSessionId
        }
        const response = await this.call(() =>
          this.connection.agent.request(methods.agent.session.new, {
            cwd: opened.cwd,
            mcpServers: [],
            _meta: { [GUEST_SESSION_META]: hostSessionId },
          }),
        )
        this.agyUsageGuest = {
          hostSessionId,
          guestSessionId: response.sessionId,
          cwd: opened.cwd,
        }
        return response.sessionId
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        let guestId: string
        try {
          guestId = await ensureGuest()
          const text = await queryGuest(guestId)
          const now = Date.now()
          const parsed = parseAntigravityAcpUsage(text, now, existingLimits)
          if (!parsed) return null
          if (parsed.usage.balances.length > 0) {
            this.hooks.balances?.(parsed.usage.balances)
          }
          if (parsed.usage.limits.length === 0) {
            if (parsed.usage.balances.length > 0) return []
            return parsed.hasQuotaSection ? null : []
          }
          return parsed.usage.limits
        } catch (error) {
          this.agyUsageGuest = null
          if (this.isClosed || attempt === 1) {
            if (!this.isClosed) {
              this.hooks.log(
                'warn',
                `agy in-process ACP /usage failed: ${(error as Error).message}`,
              )
            }
            return null
          }
        }
      }
      return null
    })().finally(() => {
      if (this.agyUsageRun === run) this.agyUsageRun = null
    })
    this.agyUsageRun = run
    return run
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
    const switchStartedAt = Date.now()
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
        throw await this.toAsyncError(error, switchStartedAt)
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
    access.full = full
    await this.subagents?.reconcileRestarted(sessionId)
    this.readPlan(response._meta)
    this.allowWithoutAsking(sessionId, access.options)
    let config = this.config(response.configOptions, response.modes, response._meta)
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
    if (!this.agy) return
    if (this.version === null || compareVersions(this.version, ANTIGRAVITY_TIER_VERSION) < 0) return
    const plan = antigravityTier(meta)
    const tier = antigravityTierMultiple(meta)
    if (plan) {
      this.hooks.account({ kind: 'account', label: plan, email: null, ...(tier ? { tier } : {}) })
    }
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

/**
 * Copies legacy top-level `result.models` (`SessionModelState`) into `result._meta` before the
 * SDK's Zod response schema strips unknown fields from `session/new`, `load`, `resume`, or `fork`.
 */
function preserveSessionModels(message: AnyMessage): AnyMessage {
  if (!('result' in message) || typeof message.result !== 'object' || message.result === null) {
    return message
  }
  const result = message.result as Record<string, unknown>
  if (!('models' in result) || typeof result.models !== 'object' || result.models === null) {
    return message
  }
  const existingMeta =
    typeof result._meta === 'object' && result._meta !== null && !Array.isArray(result._meta)
      ? (result._meta as Record<string, unknown>)
      : {}
  return {
    ...message,
    result: {
      ...result,
      _meta: { ...existingMeta, [SESSION_MODELS_META]: result.models },
    },
  } as AnyMessage
}
