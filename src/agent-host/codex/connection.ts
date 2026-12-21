// One connection to `codex app-server`, which serves every Codex session of the agent. A Sarto
// session is a Codex thread under the thread's own id; its settings live here and go with each
// turn, since app-server keeps none between them that Sarto could read back.

import os from 'node:os'
import { fileURLToPath } from 'node:url'
import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { ContextEstimates } from '@shared/context'
import type { Platform } from '@shared/platform'
import type { ConfigOption, PermissionOption, TokenTotals } from '@shared/thread'
import {
  programFailure,
  runProgram,
  type ProgramOptions,
  type ProgramRun,
} from '../adapter-install'
import type { LaunchSpec } from '../catalog'
import {
  AgentRequestError,
  optionAnswer,
  RewindPointMissingError,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type ConnectionHooks,
  type ForkPoint,
  type HistoryMessage,
  type ListedSession,
  type McpServer,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import type { AgentTransport } from '../driver'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { planMarkdown } from '../plan-revision'
import { projectRoots } from '../project-settings'
import { SERVICE_NAME } from '../service-name'
import { mergeConfig, type MapperEffect, type MapperOutput } from '../session-updates'
import { mapAccount, mapRateLimitsResponse, mapRateLimitsSnapshot } from './account'
import { isAsyncQuestion, type AsyncQuestionItem } from './async-questions'
import {
  asyncQuestionApproval,
  commandApproval,
  elicitationApproval,
  fileChangeApproval,
  permissionsApproval,
  refusal,
  userInputApproval,
  type Approval,
} from './approvals'
import {
  commandList,
  parseCommand,
  parseFastArg,
  skillsMessage,
  statusMessage,
  usageMessage,
  type ParsedCommand,
} from './commands'
import {
  applyOption,
  buildConfig,
  COLLABORATION_ID,
  ConfigValueError,
  DEFAULT_MODE,
  effortFor,
  fastTier,
  initialServiceTier,
  MODEL_ID,
  modeFromPolicy,
  modeOf,
  resolveServiceTier,
  SERVICE_TIER_ID,
  serviceTierParam,
  STANDARD_SERVICE_TIER,
  ultrafastTier,
  type Settings,
} from './config'
import { estimateMcpServers, estimateSkills } from './context'
import {
  childThreads,
  childTurnEffect,
  cleanCodexTitle,
  isReservedCodexTitle,
  normalizeSubagentTitle,
  ThreadMapper,
} from './mapper'
import {
  errorDetail,
  inlineCode,
  McpStartup,
  mcpStatusMessage,
  reconnectMessage,
  type StartupResult,
} from './mcp-status'
import type {
  CollaborationMode,
  ConfigReadResponse,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  InitializeResponse,
  JsonValue,
  ListMcpServerStatusResponse,
  McpServerStartupNotification,
  McpServerStatus,
  Model,
  ModelListResponse,
  RateLimitSnapshot,
  RequestId,
  ReviewStartResponse,
  ReviewTarget,
  SandboxMode,
  SandboxPolicy,
  SkillMetadata,
  SkillsListResponse,
  Thread,
  ThreadGoalSetResponse,
  ThreadItem,
  ThreadItemsListResponse,
  ThreadListResponse,
  ThreadReadResponse,
  ThreadResponse,
  ThreadRevertResponse,
  ThreadStatus,
  ThreadTokenUsage,
  ThreadTurnsListResponse,
  TokenUsageBreakdown,
  Turn,
  TurnError,
  UserInput,
} from './protocol'
import {
  releaseOrphanDaemonThread,
  type DaemonHandoffOptions,
  type DaemonHandoffResult,
} from './daemon-handoff'
import { messageStream, methodNotFound, RpcClosed, RpcError, RpcPeer } from './rpc'
import { unwrapSubagentNotification, wrapSubagentNotification } from './subagent-notification'

/** What the driver knows of the launch, for the sign-in and sign-out Codex runs in a terminal. */
export interface CodexLaunch {
  spec: LaunchSpec
  env: Env
  platform: Platform
  /** Runs `codex logout`; tests pass their own. */
  run?(options: ProgramOptions): Promise<ProgramRun>
  /** Releases an orphaned thread held by Codex's shared background daemon; tests pass their own. */
  releaseDaemonThread?(options: DaemonHandoffOptions): Promise<DaemonHandoffResult>
}

export interface CodexProviderLaunch {
  codexThreadConfig?: {
    modelProvider: string
    model: string
    config?: Record<string, JsonValue>
  }
}

export interface CodexSessionOptions extends SessionOptions {
  /** Explicit initial model override when creating a fresh Codex thread on `thread/start`. */
  initialModel?: string
  /** Optional custom model provider launch config when opening a thread without official OpenAI auth. */
  providerLaunch?: CodexProviderLaunch
}

export interface CodexConnectionHooks extends ConnectionHooks {
  /** The account's balances read alongside its plan limits (such as Codex credits). */
  balances?(balances: ProviderBalance[]): void
  /** Reports Codex credit availability from rate-limit reads or rolling updates. */
  codexCredits?(state: 'available' | 'unavailable', observedAt: number): void
}

const RESOURCE_NOT_FOUND = -32002
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601

// Updates for a thread nobody registered yet wait here, as ACP's do.
const PENDING_THREADS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000
const CLOSED_THREADS = 256
const KNOWN_CHILDREN = 1_000

// Codex starts the turn of a goal set on an idle thread by itself, right after the goal.
const GOAL_TURN_GRACE_MS = 1_000
const GOAL_MAX_LENGTH = 4_000
/** What codex-acp sent, as a turn of its own, for a goal Codex started no turn for. */
const GOAL_CONTINUATION = 'Continue working toward the active goal.'
/** What Codex's own client sends when the user chooses to implement a proposed plan. */
const IMPLEMENT_PLAN = 'Implement the plan.'
const PLAN_OPTION = { implement: 'implement', keepPlanning: 'keep_planning' } as const
const MCP_STARTUP_TIMEOUT_MS = 30_000
// A thread opened after this long reads the models again, in the background.
const MODELS_REREAD_MS = 60_000

/** The kinds of thread `thread/list` names, as codex-acp listed them; subagents are left out. */
const LISTED_SOURCES = ['cli', 'vscode', 'exec', 'appServer', 'unknown']

// Notifications that change nothing Sarto shows.
const QUIET = new Set([
  'turn/started',
  'turn/completed',
  'turn/diff/updated',
  'thread/status/changed',
  'thread/settings/updated',
  'thread/readState/changed',
  'thread/closed',
  'thread/archived',
  'thread/unarchived',
  'thread/deleted',
  'thread/compacted',
  'thread/goal/updated',
  'thread/goal/cleared',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'item/commandExecution/terminalInteraction',
  'remoteControl/status/changed',
  'turn/moderationMetadata',
])

// Opted out of at `initialize`, so they never cross the pipe.
const OPTED_OUT = ['turn/moderationMetadata']

const NOT_FOUND = /no rollout found|thread not loaded|thread not found|unknown thread/i
// Another process on the same Codex home holds the thread's writer lock: the Codex app, a CLI or
// an editor that has it loaded, which app-server keeps for a minute after its last client leaves.
const HELD_ELSEWHERE = /already has an active writer/i
// A thread Sarto let go of a moment ago and app-server still unloads, until `thread/closed`.
const CLOSING = /is closing; retry/i
const CLOSING_WAIT_MS = 10_000
// `thread/closed` can come before the refusal, so it is not waited for alone.
const CLOSING_RETRY_MS = 200
// Brief grace window after the shared daemon unloads an orphan thread so its writer flock drops.
const RELEASE_WAIT_MS = 2_000
const RELEASE_RETRY_MS = 100
const ALREADY_ARCHIVED = /already archived/i
const NOT_ARCHIVED = /not archived|already unarchived/i
const THREAD_ARCHIVED =
  /(?:\b(?:session|thread)\b[^.\n]{0,128}\bis\s+(?:already\s+)?archived\b|\bcannot\s+resume\s+(?:an?\s+)?archived\s+(?:session|thread)\b)/i
const UNSUPPORTED_RPC_METHOD =
  /\bmethod not found\b|\bunknown method\b|\bunhandled method\b|\bnot supported(?:\s+yet)?\b|\bunsupported\b|\bnot implemented\b/i

function isUnsupportedRpcError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    (error.code === METHOD_NOT_FOUND || UNSUPPORTED_RPC_METHOD.test(error.message))
  )
}

function isArchivedThreadError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    !NOT_ARCHIVED.test(error.message) &&
    THREAD_ARCHIVED.test(error.message)
  )
}

function isCustomModelProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== 'string') return false
  const normalized = provider.trim().toLowerCase()
  return normalized !== '' && normalized !== 'openai'
}

function totals(usage: TokenUsageBreakdown): TokenTotals {
  return {
    total: usage.totalTokens,
    // Codex counts the cached and cache-written input in its input; Sarto counts them apart.
    input: Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens),
    output: usage.outputTokens,
    thought: usage.reasoningOutputTokens,
    cacheRead: usage.cachedInputTokens,
    cacheWrite: usage.cacheWriteInputTokens,
  }
}

function addUsage(sum: TokenUsageBreakdown | null, next: TokenUsageBreakdown): TokenUsageBreakdown {
  if (!sum) return { ...next }
  return {
    totalTokens: sum.totalTokens + next.totalTokens,
    inputTokens: sum.inputTokens + next.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + next.cachedInputTokens,
    cacheWriteInputTokens: sum.cacheWriteInputTokens + next.cacheWriteInputTokens,
    outputTokens: sum.outputTokens + next.outputTokens,
    reasoningOutputTokens: sum.reasoningOutputTokens + next.reasoningOutputTokens,
  }
}

/** `[@name](uri)`, as codex-acp sent a file link, which a replay reads back as an attachment. */
function fileLink(name: string | null, uri: string): string {
  if (name) return `[@${name}](${uri})`
  if (uri.startsWith('file://')) {
    let file: string
    try {
      file = fileURLToPath(uri)
    } catch {
      file = uri.slice('file://'.length)
    }
    return `[@${file.split(/[\\/]/).pop() ?? file}](${uri})`
  }
  return uri
}

/** Sarto's prompt blocks as Codex's input, in the forms codex-acp sent them. */
/** Earlier messages as the Responses API items `thread/inject_items` appends to the history. */
export function historyItems(messages: readonly HistoryMessage[]): JsonValue[] {
  return messages.map((message) => ({
    type: 'message',
    role: message.role,
    content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }],
  }))
}

export function userInputs(prompt: readonly PromptBlock[], options?: PromptOptions): UserInput[] {
  const inputs = prompt.map((block): UserInput => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text, text_elements: [] }
      case 'image':
        return { type: 'image', url: `data:${block.mimeType};base64,${block.data}` }
      case 'resource_link':
        return { type: 'text', text: fileLink(block.name, block.uri), text_elements: [] }
      case 'resource': {
        const { uri, text } = block.resource
        return {
          type: 'text',
          text: `${fileLink(null, uri)}\n<context ref="${uri}">\n${text}\n</context>`,
          text_elements: [],
        }
      }
    }
  })
  if (!options?.interSession) return inputs
  return inputs.map((input) =>
    input.type === 'text' && input.text !== ''
      ? { ...input, text: wrapSubagentNotification(input.text) }
      : input,
  )
}

function sandboxMode(policy: SandboxPolicy): SandboxMode {
  if (policy.type === 'readOnly') return 'read-only'
  if (policy.type === 'dangerFullAccess') return 'danger-full-access'
  return 'workspace-write'
}

interface ConfiguredMcpServers {
  /** Every `mcp_servers` key present in the layers Codex will load for this thread. */
  names: ReadonlySet<string>
  /** Subset of `names` that are enabled (not explicitly `enabled: false`) in those layers. */
  enabled: ReadonlySet<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mcpServerTable(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.mcp_servers)) return {}
  return value.mcp_servers
}

/**
 * Extracts the `mcp_servers` keys Codex will load for a thread from `config/read`: all non-project
 * layers (user, system, MDM, CLI) always apply, while `project` layers apply only when the thread
 * trusts the folder. Includes disabled entries because Codex still deep-merges overrides into them.
 */
function extractConfiguredMcp(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): ConfiguredMcpServers {
  const names = new Set<string>()
  const enabledState = new Map<string, boolean>()
  const effective = mcpServerTable(response.config)
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    const allLayerNames = new Set<string>()
    // Layers are returned highest precedence first; walk lowest-to-highest so overrides win.
    for (const layer of [...response.layers].reverse()) {
      const table = mcpServerTable(layer.config)
      const active = projectTrusted || layer.name?.type !== 'project'
      for (const [name, raw] of Object.entries(table)) {
        allLayerNames.add(name)
        if (!active) continue
        names.add(name)
        if (isRecord(raw) && typeof raw.enabled === 'boolean') {
          enabledState.set(name, raw.enabled)
        } else if (!enabledState.has(name)) {
          enabledState.set(name, true)
        }
      }
    }
    // Include keys from `config.mcp_servers` that did not originate from any reported layer.
    for (const [name, raw] of Object.entries(effective)) {
      if (allLayerNames.has(name)) continue
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
    }
  } else {
    for (const [name, raw] of Object.entries(effective)) {
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
    }
  }
  const enabled = new Set([...names].filter((name) => enabledState.get(name) !== false))
  return { names, enabled }
}

/**
 * Per-session config Codex takes at start: the folder trusted only once the user let its own
 * `.codex` settings apply, and otherwise untrusted, which loads none of them and keeps app-server
 * from writing the folder as trusted into the user's own `config.toml`; Sarto's MCP, with the
 * folder's own servers the user has not let start off; the question tool in Default mode, where
 * Codex otherwise asks in plain text; and with Sarto's memory Codex's own off, so it neither reads
 * its memories nor makes them from it.
 */
interface BuiltSessionConfig {
  config: Record<string, JsonValue>
  builtinServerName: string
}

function sessionConfig(
  cwd: string,
  options: SessionOptions,
  folders: readonly string[] = [cwd],
  configured: ConfiguredMcpServers | null = null,
): BuiltSessionConfig {
  const features: Record<string, JsonValue> = { default_mode_request_user_input: true }
  const trust_level = options.projectTrusted ? 'trusted' : 'untrusted'
  const config: Record<string, JsonValue> = {
    // Codex keeps a folder's trust by its repository's root, which the user may have trusted.
    projects: Object.fromEntries([cwd, ...folders].map((folder) => [folder, { trust_level }])),
    features,
    // Codex warns in the thread that an under-development feature is on.
    suppress_unstable_features_warning: true,
    // app-server otherwise keeps a thread loaded, and its writer lock held, for 60 s after Sarto
    // lets go of it, so the user's own Codex cannot open it for that minute.
    thread_unload_delay_secs: 0,
  }
  const reserved = new Set<string>([
    ...(configured?.names ?? []),
    ...(options.projectServers ?? []),
  ])
  const used = new Set<string>()
  const entries: (readonly [string, JsonValue])[] = []
  const autoReplaced: string[] = []
  let builtinServerName = SERVICE_NAME
  for (const server of options.mcpServers ?? []) {
    const entry = codexServer(server)
    if (!entry) continue
    const base = server.name.replace(/\s+/g, '_')
    const taken = (candidate: string) => reserved.has(candidate) || used.has(candidate)
    let name = base
    if (taken(name)) {
      if (configured?.enabled.has(base)) autoReplaced.push(base)
      name = `${base}-sarto`
      for (let n = 2; taken(name); n++) name = `${base}-sarto-${n}`
    }
    used.add(name)
    if (server.name === SERVICE_NAME) builtinServerName = name
    entries.push([name, entry])
  }
  // Codex merges an entry into its own one of the same name, so its own copy is only turned off.
  // When Codex reported its active layers, omit `{ enabled: false }` for keys absent from those
  // layers (such as an untrusted `.codex/config.toml`), since Codex rejects a transport-less
  // `{ enabled: false }` override with no base server definition.
  const off = [...(options.projectServers ?? []), ...autoReplaced].filter(
    (name) => !used.has(name) && (configured === null || configured.names.has(name)),
  )
  for (const name of new Set(off)) entries.push([name, { enabled: false }])
  if (entries.length > 0) config.mcp_servers = Object.fromEntries(entries)
  if (options.memory) {
    features.memories = false
    config.memories = { use_memories: false, generate_memories: false }
  }
  return { config, builtinServerName }
}

/** A server as a thread's `mcp_servers` entry; none for SSE, which Codex cannot speak. */
function codexServer(server: McpServer): JsonValue | null {
  if (server.type === 'stdio') {
    return {
      command: server.command,
      args: [...server.args],
      ...(server.env.length > 0
        ? { env: Object.fromEntries(server.env.map((v) => [v.name, v.value])) }
        : {}),
    }
  }
  if (server.type === 'sse') return null
  return {
    url: server.url,
    http_headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    ...(server.autoAllow && server.autoAllow.length > 0
      ? {
          tools: Object.fromEntries(
            server.autoAllow.map((tool) => [tool, { approval_mode: 'approve' }]),
          ),
        }
      : {}),
  }
}

function rewriteBuiltinServerPrompt(prompt: string, builtinServerName: string): string {
  if (builtinServerName === SERVICE_NAME) return prompt
  return prompt
    .replaceAll(`\`${SERVICE_NAME}\` MCP server`, `\`${builtinServerName}\` MCP server`)
    .replaceAll(`the ${SERVICE_NAME} MCP server`, `the ${builtinServerName} MCP server`)
}

/** The servers' paragraphs and Sarto's memory for the model, as a thread takes them. */
function developerInstructions(
  options: SessionOptions,
  builtinServerName = SERVICE_NAME,
): { developerInstructions: string } | Record<string, never> {
  const prompts = [
    ...(options.mcpServers ?? []).flatMap((server) => {
      if (server.type === 'stdio' || !server.prompt) return []
      return [
        server.name === SERVICE_NAME && builtinServerName !== SERVICE_NAME
          ? rewriteBuiltinServerPrompt(server.prompt, builtinServerName)
          : server.prompt,
      ]
    }),
    ...(options.memory ? [options.memory.text] : []),
  ]
  return prompts.length > 0 ? { developerInstructions: prompts.join('\n\n') } : {}
}

interface Prompting {
  turnId: string | null
  cancel: boolean
  /** Turn id for which `turn/interrupt` has already been dispatched for this prompt. */
  interruptedTurnId: string | null
  /** True when settled as cancelled before dispatching an outbound turn RPC. */
  cancelledBeforeDispatch: boolean
  resolve(result: PromptResult): void
  reject(error: Error): void
}

interface Running {
  id: string
  usage: TokenUsageBreakdown | null
  error: TurnError | null
}

type ThreadEvent = 'turn' | 'active' | 'inactive'

interface ThreadRecord {
  id: string
  /** The folder the session was opened in; null for a thread Sarto only saw. */
  cwd: string | null
  /** `legacy` for a thread whose history only `thread/read` serves, as its open reported. */
  historyMode?: string
  /** Provider name reported by app-server for this thread (e.g. `openai` or custom id). */
  modelProvider: string | null
  /** Whether this thread runs against a custom (non-OpenAI) model provider. */
  customProvider: boolean
  settings: Settings
  /** The settings are the session's own, from its open, not a guess for a thread Sarto saw. */
  known: boolean
  /** Opened for Sarto itself and kept by nobody: an ephemeral thread. */
  hidden: boolean
  prompted: boolean
  mapper: ThreadMapper
  running: Running | null
  prompting: Prompting | null
  /** Turns already settled locally after a failed deferred interrupt, so late notifications are ignored. */
  abandonedTurnIds: Set<string>
  /** The latest token use Codex reported. */
  usage: ThreadTokenUsage | null
  /** The skills last read for this thread's folder; null until the first read completes. */
  skills: SkillMetadata[] | null
  /** Monotonic sequence for `skills/list` reads so an older response never overwrites a newer one. */
  skillsSeq: number
  /** The commands last sent to the session, as JSON. */
  commands: string | null
  /** A command that answers without a turn, while it runs. */
  command: AbortController | null
  /** Told of the thread's turns and status, while a goal waits for its turn. */
  watch: ((event: ThreadEvent) => void) | null
  /** The item of the plan the running turn proposed, which the user is asked about once it ends. */
  plan: string | null
  /** Deferred timer scheduled to present `plan` after the host closes the planning turn. */
  planProposeTimer: ReturnType<typeof setTimeout> | null
  /** The items of questions Codex asked without waiting, each asked of the user once. */
  asked: Set<string>
}

function threadRecord(
  id: string,
  settings: Settings,
  fields: Pick<ThreadRecord, 'cwd' | 'known' | 'hidden' | 'prompted' | 'mapper'>,
): ThreadRecord {
  return {
    id,
    modelProvider: null,
    customProvider: false,
    settings,
    ...fields,
    running: null,
    prompting: null,
    abandonedTurnIds: new Set(),
    usage: null,
    skills: null,
    skillsSeq: 0,
    commands: null,
    command: null,
    watch: null,
    plan: null,
    planProposeTimer: null,
    asked: new Set(),
  }
}

const UNKNOWN_SETTINGS: Settings = {
  mode: DEFAULT_MODE,
  collaboration: 'default',
  model: '',
  effort: null,
  serviceTier: null,
}

function stopped(stopReason: PromptResult['stopReason']): PromptResult {
  return { stopReason, tokens: null, models: [] }
}

type Delivery = { method: string; params: unknown }

export class CodexConnection implements AgentConnection {
  private readonly rpc: RpcPeer
  private readonly closeTransport: () => void
  private readonly threads = new Map<string, ThreadRecord>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, { at: number; updates: Delivery[] }>()
  private readonly unregistered = new Set<string>()
  private readonly collectors = new Map<string, (delivery: Delivery) => void>()
  /** Subagent threads, to the thread each runs under. */
  private readonly parents = new Map<string, string>()
  /** The approvals waiting for the user, by thread, which a mode update must not wait behind. */
  private readonly openApprovals = new Map<string, number>()
  /** Serializes mode updates per root thread and coalesces rapid switches to the latest mode. */
  private readonly modeSyncs = new Map<
    string,
    { gen: number; record: ThreadRecord; running: Promise<void> | null }
  >()
  /** Who waits for `thread/closed`, by thread. */
  private readonly closedWaiters = new Map<string, Set<() => void>>()
  /** The models as last listed, which each turn's service tier is read from. */
  private knownModels: Model[] = []
  private modelsReadAt: number | null = null
  private modelsRead: Promise<Model[]> | null = null
  private initialized = false
  /** Set once this Codex process refuses `thread/archive`, skipping further archive sync calls. */
  private threadArchiveUnsupported = false
  /** Set once this Codex process refuses `thread/unarchive`, skipping further unarchive sync calls. */
  private threadUnarchiveUnsupported = false
  private appVersion = ''
  /** The skill folders last set on app-server, as JSON. */
  private skillRoots: string | null = null
  private account: AgentAccount | null = null
  private readonly startup = new McpStartup()

  constructor(
    transport: AgentTransport,
    private readonly hooks: CodexConnectionHooks,
    private readonly launch: CodexLaunch | null = null,
  ) {
    const { stream, close } = messageStream(transport)
    this.closeTransport = close
    this.rpc = new RpcPeer(stream, {
      notification: (method, params) => this.onNotification(method, params),
      request: (method, params, id, signal) => this.onRequest(method, params, id, signal),
      traffic: (direction, message) => hooks.traffic(direction, message),
      log: (level, message) => hooks.log(level, message),
    })
    void this.rpc.closed.then(() => this.startup.close())
  }

  get closed(): Promise<void> {
    return this.rpc.closed
  }

  get isClosed(): boolean {
    return this.rpc.isClosed
  }

  get ownInstructions(): boolean {
    return true
  }

  close(): void {
    for (const record of this.threads.values()) this.clearPlanProposeTimer(record)
    this.rpc.close()
    this.closeTransport()
  }

  private clearPlanProposeTimer(record: ThreadRecord): void {
    if (record.planProposeTimer === null) return
    clearTimeout(record.planProposeTimer)
    record.planProposeTimer = null
  }

  // Requests to app-server.

  /** A request of app-server outside any thread, such as its plugins and skills. */
  request<T>(method: string, params?: unknown): Promise<T> {
    return this.call<T>(method, params)
  }

  /**
   * The folders of the skills Sarto adds, which app-server keeps for the whole process, so each
   * thread's start sets them only when they changed. A Codex without the request runs without them.
   */
  private async setSkillRoots(roots: readonly string[] | undefined): Promise<void> {
    if (roots === undefined) return
    const key = JSON.stringify(roots)
    if (key === this.skillRoots) return
    try {
      await this.call('skills/extraRoots/set', { extraRoots: [...roots] })
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log('warn', `Could not give Codex Sarto's skills: ${(error as Error).message}`)
    }
    this.skillRoots = key
  }

  private async call<T>(method: string, params?: unknown): Promise<T> {
    try {
      return await this.rpc.request<T>(method, params)
    } catch (error) {
      throw this.toError(error)
    }
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RpcClosed || this.rpc.isClosed) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    if (error instanceof RpcError) {
      // A thread with no rollout, which a thread never prompted is, counts as one Codex lacks.
      const code = NOT_FOUND.test(error.message) ? RESOURCE_NOT_FOUND : error.code
      const message = HELD_ELSEWHERE.test(error.message) ? t('codex.heldElsewhere') : error.message
      return new AgentRequestError('agent_error', message, code, error.data)
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  async initialize(
    appVersion: string,
    signal?: AbortSignal,
  ): Promise<AgentInit & { capabilities: AgentInit['capabilities'] & { archiveSession: true } }> {
    this.appVersion = appVersion
    const answer = this.call<InitializeResponse>('initialize', {
      clientInfo: { name: 'Sarto', title: 'Sarto', version: appVersion },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: OPTED_OUT,
      },
    })
    const response = await (signal
      ? Promise.race([
          answer,
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason as Error)
            signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
          }),
        ])
      : answer)
    this.rpc.notify('initialized')
    this.initialized = true
    // `<client>/<Codex version> (...)`, the only place app-server says its version.
    const version = /^[^/\s]+\/(\S+)/.exec(response.userAgent ?? '')?.[1] ?? null
    void this.refreshAccount()
    return {
      name: 'Codex',
      version,
      capabilities: {
        loadSession: true,
        listSessions: true,
        resumeSession: true,
        closeSession: true,
        deleteSession: true,
        archiveSession: true,
        forkSession: true,
        forkAtMessage: true,
        // app-server names no thread by itself; Codex's own clients write the titles.
        ownTitles: null,
        logout: this.launch !== null,
        steering: true,
        rewind: true,
        mcpHttp: true,
        // Codex speaks streamable HTTP and stdio to MCP servers; it has no SSE client.
        mcpSse: false,
        mcpStdio: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: this.authMethods(),
      raw: response,
    }
  }

  /** `codex login` in a terminal; app-server's own sign-in is not for other products to use. */
  private authMethods(): AuthMethodInfo[] {
    const program = this.launch?.spec.command
    if (!program) return []
    const method = (id: string, key: 'chatGpt' | 'deviceCode' | 'apiKey', args: string[]) => ({
      id,
      name: t(`codex.auth.${key}.name`),
      description: t(`codex.auth.${key}.description`),
      type: 'terminal' as const,
      command: program,
      args,
      env: {},
    })
    return [
      method('chat-gpt', 'chatGpt', ['login']),
      method('chat-gpt-device-code', 'deviceCode', ['login', '--device-auth']),
      method('api-key', 'apiKey', ['login', '--with-api-key']),
    ]
  }

  async authenticate(): Promise<void> {
    throw new AgentRequestError('agent_error', 'Codex signs in through `codex login` in a terminal')
  }

  /** `codex logout`, with the program and environment the agent runs with. */
  async logout(): Promise<void> {
    const launch = this.launch
    if (!launch) throw new AgentRequestError('agent_error', t('codex.cannotSignOut'))
    const timeoutMs = 30_000
    const run = await (launch.run ?? runProgram)({
      program: launch.spec.command,
      args: ['logout'],
      cwd: os.homedir(),
      env: { ...launch.env, ...launch.spec.env },
      platform: launch.platform,
      timeoutMs,
    })
    const failure = programFailure('codex logout', run, timeoutMs)
    if (failure) throw new AgentRequestError('agent_error', failure)
    void this.refreshAccount()
  }

  private async refreshAccount(): Promise<AgentAccount | null> {
    try {
      const account = mapAccount(
        await this.call<GetAccountResponse>('account/read', { refreshToken: false }),
      )
      this.account = account
      this.hooks.account(account)
      return account
    } catch (error) {
      if (!this.isClosed) {
        this.hooks.log('warn', `Could not read the Codex account: ${(error as Error).message}`)
      }
      return null
    }
  }

  /** Rejects with `auth_required` before a session opens on an install with no sign-in. */
  private async requireSignIn(): Promise<void> {
    let response: GetAccountResponse
    try {
      response = await this.call<GetAccountResponse>('account/read', { refreshToken: false })
    } catch (error) {
      // An answer without the login lets the session open; a missing login fails its first turn.
      if (error instanceof AgentRequestError && error.kind === 'closed') throw error
      return
    }
    this.account = mapAccount(response)
    this.hooks.account(this.account)
    if (response.requiresOpenaiAuth && !response.account) {
      throw new AgentRequestError('auth_required', t('codex.signInNeeded'))
    }
  }

  // Sessions.

  /** The models Codex lists, as last read; the first call reads them. */
  private listModels(): Promise<Model[]> {
    return this.modelsReadAt === null ? this.readModels() : Promise.resolve(this.knownModels)
  }

  /**
   * Reads the models Codex lists. It takes seconds when Codex cannot reach its server, so only a
   * read for the agent's options waits for it. A failed read keeps the last list.
   */
  private readModels(): Promise<Model[]> {
    this.modelsRead ??= (async () => {
      const models: Model[] = []
      let cursor: string | null = null
      do {
        const page: ModelListResponse = await this.call<ModelListResponse>('model/list', {
          cursor,
          limit: null,
        })
        models.push(...page.data)
        cursor = page.nextCursor
      } while (cursor)
      this.knownModels = models
      this.modelsReadAt = Date.now()
      for (const id of this.targets.keys()) {
        const record = this.threads.get(id)
        if (record && record.skills !== null) this.emitCommands(record, models)
      }
      return models
    })()
      .catch((error: unknown) => {
        this.hooks.log('warn', `Could not list Codex's models: ${(error as Error).message}`)
        return this.knownModels
      })
      .finally(() => {
        this.modelsRead = null
      })
    return this.modelsRead
  }

  /** Reads the models again in the background once the list held is old, for the next thread. */
  private rereadModels(): void {
    if (this.modelsReadAt === null || Date.now() - this.modelsReadAt < MODELS_REREAD_MS) return
    void this.readModels()
  }

  private async record(
    id: string,
    cwd: string,
    response: ThreadResponse,
    hidden: boolean,
    base?: Settings,
    builtinServerName = SERVICE_NAME,
    customProvider?: boolean,
  ): Promise<ThreadRecord> {
    const models = await this.listModels()
    this.rereadModels()
    const modelId = base?.model ?? response.model
    const model = models.find((item) => item.id === modelId)
    const settings: Settings = base
      ? { ...base, effort: effortFor(model, base.effort) }
      : {
          mode: modeFromPolicy(response),
          collaboration: response.collaborationMode?.mode ?? 'default',
          model: modelId,
          effort: effortFor(model, response.reasoningEffort),
          serviceTier: initialServiceTier(response.serviceTier, model),
        }
    const seen = this.threads.get(id)
    const isCustom =
      customProvider ??
      (isCustomModelProvider(response.modelProvider ?? response.thread.modelProvider) ||
        (seen?.customProvider ?? false))
    const mapper = seen?.mapper ?? new ThreadMapper(builtinServerName)
    mapper.setBuiltinServerName(builtinServerName)
    const record = threadRecord(id, settings, {
      cwd,
      hidden,
      known: true,
      prompted: false,
      mapper,
    })
    record.modelProvider =
      response.modelProvider ?? response.thread.modelProvider ?? seen?.modelProvider ?? null
    record.customProvider = isCustom
    record.historyMode = response.thread.historyMode ?? seen?.historyMode
    record.usage = seen?.usage ?? null
    this.threads.set(id, record)
    void this.publishCommands(id)
    return record
  }

  private async configuredMcpServers(
    cwd: string,
    options: SessionOptions,
  ): Promise<ConfiguredMcpServers | null> {
    if ((options.mcpServers?.length ?? 0) === 0 && (options.projectServers?.length ?? 0) === 0) {
      return null
    }
    try {
      const response = await this.call<ConfigReadResponse>('config/read', {
        includeLayers: true,
        cwd,
      })
      return extractConfiguredMcp(response, options.projectTrusted === true)
    } catch (error) {
      if (this.isClosed || (error instanceof AgentRequestError && error.kind === 'closed')) {
        throw error
      }
      // Older Codex releases without `config/read` fall back to disk-based collision detection.
      return null
    }
  }

  private async buildSessionConfig(
    cwd: string,
    options: SessionOptions,
  ): Promise<BuiltSessionConfig> {
    const [folders, configured] = await Promise.all([
      projectRoots(cwd, this.launch?.platform),
      this.configuredMcpServers(cwd, options),
    ])
    return sessionConfig(cwd, options, folders, configured)
  }

  private async config(record: ThreadRecord): Promise<ConfigOption[]> {
    return buildConfig(record.settings, await this.listModels())
  }

  async newSession(cwd: string, options: CodexSessionOptions = {}): Promise<OpenedSession> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    if (!codexProvider) await this.requireSignIn()
    // A read of the agent's options has nobody waiting on it, so it lists what Codex offers now.
    if (options.hidden === 'options') await this.readModels()
    const mode = modeOf(DEFAULT_MODE)!
    const hidden = options.hidden !== undefined
    await this.setSkillRoots(options.skillRoots)
    const { config: baseConfig, builtinServerName } = await this.buildSessionConfig(cwd, options)
    const config = codexProvider?.config ? { ...baseConfig, ...codexProvider.config } : baseConfig
    const rawInitialModel =
      !codexProvider && typeof options.initialModel === 'string' ? options.initialModel.trim() : ''
    const initialModel =
      rawInitialModel &&
      (this.knownModels.length === 0 ||
        this.knownModels.some((item) => item.id === rawInitialModel))
        ? rawInitialModel
        : null
    const response = await this.call<ThreadResponse>('thread/start', {
      cwd,
      approvalPolicy: mode.approvalPolicy,
      approvalsReviewer: mode.approvalsReviewer,
      sandbox: sandboxMode(mode.sandbox),
      config,
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : initialModel
          ? { model: initialModel }
          : {}),
      ...developerInstructions(options, builtinServerName),
      ephemeral: hidden,
      experimentalRawEvents: false,
    })
    const record = await this.record(
      response.thread.id,
      cwd,
      response,
      hidden,
      undefined,
      builtinServerName,
      Boolean(codexProvider) ||
        isCustomModelProvider(response.modelProvider ?? response.thread.modelProvider),
    )
    record.settings = { ...record.settings, mode: DEFAULT_MODE }
    return { sessionId: record.id, config: await this.config(record) }
  }

  private async resume(
    threadId: string,
    cwd: string,
    options: CodexSessionOptions,
  ): Promise<ThreadRecord> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    if (!codexProvider) await this.requireSignIn()
    const seen = this.threads.get(threadId)
    const known = seen?.known ? seen.settings : undefined
    const mode = known ? modeOf(known.mode) : null
    await this.setSkillRoots(options.skillRoots)
    const { config: baseConfig, builtinServerName } = await this.buildSessionConfig(cwd, options)
    const config = codexProvider?.config ? { ...baseConfig, ...codexProvider.config } : baseConfig
    const resumeKnownModel = !codexProvider && known?.model ? known.model : null
    const response = await this.resumeThread({
      threadId,
      cwd,
      ...(mode
        ? {
            approvalPolicy: mode.approvalPolicy,
            approvalsReviewer: mode.approvalsReviewer,
            sandbox: sandboxMode(mode.sandbox),
          }
        : {}),
      config,
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : resumeKnownModel
          ? { model: resumeKnownModel }
          : {}),
      ...developerInstructions(options, builtinServerName),
      excludeTurns: true,
    })
    const record = await this.record(
      threadId,
      cwd,
      response,
      options.hidden !== undefined,
      known,
      builtinServerName,
      Boolean(codexProvider) ||
        isCustomModelProvider(response.modelProvider ?? response.thread.modelProvider),
    )
    record.prompted = true
    return record
  }

  /**
   * `thread/resume`, retrying once via `thread/unarchive` if Codex reports the thread is still
   * archived, retrying while app-server still unloads a thread it just let go of (up to 10 s), and
   * releasing an orphaned writer lock held only by Codex's shared background daemon.
   */
  private async resumeThread(
    params: { threadId: string } & Record<string, unknown>,
  ): Promise<ThreadResponse> {
    let closingUntil: number | null = null
    let handoffTried = false
    let releaseUntil: number | null = null
    let unarchiveAttempted = false
    for (;;) {
      try {
        return await this.rpc.request<ThreadResponse>('thread/resume', params)
      } catch (error) {
        const mapped = this.toError(error)
        if (
          !unarchiveAttempted &&
          !this.isClosed &&
          !this.threadUnarchiveUnsupported &&
          isArchivedThreadError(mapped)
        ) {
          unarchiveAttempted = true
          this.hooks.log(
            'warn',
            `Codex thread/resume reported archived thread ${params.threadId}; unarchiving and retrying once`,
          )
          try {
            await this.callThreadLifecycle('thread/unarchive', params.threadId)
          } catch (unarchiveError) {
            if (isUnsupportedRpcError(unarchiveError)) {
              this.threadUnarchiveUnsupported = true
              this.hooks.log(
                'warn',
                `Codex does not support thread/unarchive: ${(unarchiveError as Error).message}`,
              )
              throw mapped
            }
            if (!(
              unarchiveError instanceof AgentRequestError &&
              NOT_ARCHIVED.test(unarchiveError.message)
            )) {
              this.hooks.log(
                'warn',
                `Codex thread/unarchive retry failed for ${params.threadId}: ${(unarchiveError as Error).message}`,
              )
              throw unarchiveError
            }
          }
          continue
        }
        if (this.isClosed || !(error instanceof RpcError)) throw mapped
        if (CLOSING.test(error.message)) {
          closingUntil ??= Date.now() + CLOSING_WAIT_MS
          if (Date.now() >= closingUntil) throw mapped
          await this.closedOrAfter(params.threadId, CLOSING_RETRY_MS)
          continue
        }
        if (HELD_ELSEWHERE.test(error.message)) {
          if (releaseUntil !== null) {
            if (Date.now() >= releaseUntil) throw mapped
            await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_MS))
            continue
          }
          if (!handoffTried && this.launch) {
            handoffTried = true
            const outcome = await this.releaseDaemonLock(params.threadId)
            if (this.isClosed) throw this.toError(new RpcClosed())
            if (outcome === 'released') {
              releaseUntil = Date.now() + RELEASE_WAIT_MS
              continue
            }
            if (outcome === 'held_by_daemon') {
              throw new AgentRequestError(
                'agent_error',
                t('codex.heldByDaemon'),
                error.code,
                error.data,
              )
            }
          }
        }
        throw mapped
      }
    }
  }

  private async releaseDaemonLock(threadId: string): Promise<DaemonHandoffResult> {
    const launch = this.launch
    if (!launch) return 'not_held_by_daemon'
    const release = launch.releaseDaemonThread ?? releaseOrphanDaemonThread
    try {
      return await release({
        threadId,
        env: { ...launch.env, ...launch.spec.env },
        platform: launch.platform,
        appVersion: this.appVersion,
        log: (level, message) => this.hooks.log(level, message),
      })
    } catch (error) {
      this.hooks.log(
        'warn',
        `Could not release Codex daemon lock for ${threadId}: ${(error as Error).message}`,
      )
      return 'not_held_by_daemon'
    }
  }

  private closedOrAfter(threadId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const waiters = this.closedWaiters.get(threadId) ?? new Set<() => void>()
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        if (waiters.size === 0) this.closedWaiters.delete(threadId)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waiters.add(done)
      this.closedWaiters.set(threadId, waiters)
    })
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: CodexSessionOptions = {},
  ): Promise<SessionSetup> {
    const record = await this.resume(sessionId, cwd, options)
    return { config: await this.config(record) }
  }

  /** `thread/resume`, then the thread's items to its target, as a replay. */
  async loadSession(
    sessionId: string,
    cwd: string,
    options: CodexSessionOptions = {},
  ): Promise<SessionSetup> {
    const record = await this.resume(sessionId, cwd, options)
    const children = await this.replay(record)
    for (const child of children) {
      // A subagent's own history, for a child Sarto shows; one it cannot read stays as it was.
      if (!this.targets.has(child)) continue
      const childRecord = this.threads.get(child) ?? this.child(child, record.id)
      await this.replay(childRecord).catch((error: unknown) => {
        this.hooks.log(
          'warn',
          `Could not replay Codex subagent ${child}: ${(error as Error).message}`,
        )
      })
    }
    return { config: await this.config(record) }
  }

  /** The thread's history, oldest first, each item with its turn. */
  private async items(threadId: string): Promise<ThreadItemsListResponse['data']> {
    const readTurns = async (): Promise<ThreadItemsListResponse['data']> => {
      const { thread } = await this.call<ThreadReadResponse>('thread/read', {
        threadId,
        includeTurns: true,
      })
      return (thread?.turns ?? []).flatMap((turn) =>
        (turn.items ?? []).map((item) => ({ turnId: turn.id, item })),
      )
    }
    const record = this.threads.get(threadId)
    // Legacy rollouts keep their history in one file and serve it only as `thread/read` turns.
    if (record?.historyMode === 'legacy') return readTurns()
    let pages = 0
    try {
      const entries: ThreadItemsListResponse['data'] = []
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        if (cursor !== null) {
          if (seen.has(cursor)) break
          seen.add(cursor)
        }
        const page: ThreadItemsListResponse = await this.call<ThreadItemsListResponse>(
          'thread/items/list',
          { threadId, cursor, limit: 200, sortDirection: 'asc' },
        )
        pages++
        entries.push(...page.data)
        cursor = page.nextCursor
      } while (cursor)
      return entries
    } catch (error) {
      if (error instanceof AgentRequestError) {
        if (error.code === METHOD_NOT_FOUND) return readTurns()
        if (
          record?.historyMode === undefined &&
          pages === 0 &&
          error.kind !== 'closed' &&
          error.code !== RESOURCE_NOT_FOUND
        ) {
          const turns = await readTurns()
          if (record) record.historyMode = 'legacy'
          return turns
        }
      }
      throw error
    }
  }

  /** Replays a thread's items to its target; returns the subagents they name. */
  private async replay(record: ThreadRecord): Promise<string[]> {
    const entries = await this.items(record.id)
    const children: string[] = []
    for (const { item } of entries) {
      for (const child of childThreads(item)) {
        this.learnChild(child, record.id)
        if (!children.includes(child)) children.push(child)
      }
      const target = this.targets.get(record.id)
      if (target) target.apply(record.mapper.replay(item, target.context()))
    }
    return children
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options: CodexSessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const from = this.threads.get(sessionId)
    const fromCustom =
      Boolean(codexProvider) ||
      (from?.customProvider ?? false) ||
      isCustomModelProvider(from?.modelProvider)
    if (!fromCustom) await this.requireSignIn()
    const source = from?.known ? from.settings : undefined
    const lastTurnId = point ? await this.turnOf(sessionId, point) : null
    const hidden = options.hidden !== undefined
    const mode = modeOf(source?.mode ?? DEFAULT_MODE)!
    await this.setSkillRoots(options.skillRoots)
    const { config: baseConfig, builtinServerName } = await this.buildSessionConfig(cwd, options)
    const config = codexProvider?.config ? { ...baseConfig, ...codexProvider.config } : baseConfig
    const response = await this.call<ThreadResponse>('thread/fork', {
      threadId: sessionId,
      ...(lastTurnId ? { lastTurnId } : {}),
      cwd,
      approvalPolicy: mode.approvalPolicy,
      approvalsReviewer: mode.approvalsReviewer,
      sandbox: sandboxMode(mode.sandbox),
      // A fork takes the model and effort of the configuration, not of its source.
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : source
          ? { model: source.model }
          : {}),
      config,
      ...developerInstructions(options, builtinServerName),
      ephemeral: hidden,
      excludeTurns: true,
    })
    const record = await this.record(
      response.thread.id,
      cwd,
      response,
      hidden,
      source,
      builtinServerName,
      Boolean(codexProvider) ||
        isCustomModelProvider(response.modelProvider ?? response.thread.modelProvider) ||
        (from?.customProvider ?? false),
    )
    record.prompted = true
    return { sessionId: record.id, config: await this.config(record) }
  }

  /**
   * The turn that ends at `point`: the turn of the agent message with its id, or of the nth agent
   * message with its text, for a message whose id Codex does not know.
   */
  private async turnOf(threadId: string, point: ForkPoint): Promise<string> {
    const entries = await this.items(threadId)
    const byId = entries.find((entry) => entry.item.id === point.messageId)
    if (byId) return byId.turnId
    const same = entries.filter(
      (entry) => entry.item.type === 'agentMessage' && entry.item.text === point.text,
    )
    const byText = same[point.occurrence - 1]
    if (byText) return byText.turnId
    throw new AgentRequestError('agent_error', t('codex.noForkPoint'))
  }

  // `thread/revert` finds only a thread the app-server has loaded; one it loaded itself would keep
  // the options it last ran with, without Sarto's MCP server.
  readonly rewindsOpen = true

  /** Only a paginated thread's history can be cut; a legacy one keeps it in one rollout. */
  async canRewind(sessionId: string): Promise<boolean> {
    const { thread } = await this.call<ThreadReadResponse>('thread/read', { threadId: sessionId })
    return thread.historyMode === 'paginated'
  }

  /** `thread/revert` before the turn the prompt `point` names started; the thread keeps its id. */
  async rewindSession(
    sessionId: string,
    _cwd: string,
    point: RewindPoint,
  ): Promise<RewoundSession> {
    const known = this.threads.get(sessionId)
    let readThread: Thread | null = null
    let customProvider =
      (known?.customProvider ?? false) || isCustomModelProvider(known?.modelProvider)
    if (!known && !customProvider) {
      const response = await this.call<ThreadReadResponse>('thread/read', { threadId: sessionId })
      readThread = response.thread
      customProvider = isCustomModelProvider(readThread.modelProvider)
    }
    if (!customProvider) await this.requireSignIn()
    const canRewind = readThread
      ? readThread.historyMode === 'paginated'
      : await this.canRewind(sessionId)
    if (!canRewind) {
      throw new AgentRequestError('agent_error', t('rewind.olderThread'))
    }
    const beforeTurnId = await this.turnStartedBy(sessionId, point)
    await this.call<ThreadRevertResponse>('thread/revert', { threadId: sessionId, beforeTurnId })
    return { sessionId }
  }

  /**
   * The turn a prompt started: the one `turn/start` answered with, when the thread still has it,
   * else the turn of the nth user message with the prompt's text.
   */
  private async turnStartedBy(threadId: string, point: RewindPoint): Promise<string> {
    if (point.ref !== null && (await this.turnIds(threadId)).has(point.ref)) return point.ref
    const text = point.text.trim()
    const entries = text ? await this.items(threadId) : []
    const match = (raw: boolean) =>
      entries.filter(
        ({ item }) =>
          item.type === 'userMessage' &&
          item.content.some(
            (input) =>
              input.type === 'text' &&
              (raw ? input.text : unwrapSubagentNotification(input.text)).includes(text),
          ),
      )
    const found = match(false)[point.occurrence - 1] ?? match(true)[point.occurrence - 1]
    if (found) return found.turnId
    throw new RewindPointMissingError(t('rewind.noPoint'))
  }

  private async turnIds(threadId: string): Promise<Set<string>> {
    const ids = new Set<string>()
    let cursor: string | null = null
    do {
      const page: ThreadTurnsListResponse = await this.call<ThreadTurnsListResponse>(
        'thread/turns/list',
        { threadId, cursor, limit: 200, itemsView: 'notLoaded' },
      )
      for (const turn of page.data) ids.add(turn.id)
      cursor = page.nextCursor
    } while (cursor)
    return ids
  }

  /** Runs a thread lifecycle RPC (`thread/archive`, `thread/unarchive`, `thread/delete`), retrying while Codex finishes closing the thread. */
  private async callThreadLifecycle<T>(method: string, threadId: string): Promise<T> {
    const until = Date.now() + CLOSING_WAIT_MS
    for (;;) {
      try {
        return await this.call<T>(method, { threadId })
      } catch (error) {
        const closing = error instanceof AgentRequestError && CLOSING.test(error.message)
        if (!closing || this.isClosed || Date.now() >= until) throw error
        await this.closedOrAfter(threadId, CLOSING_RETRY_MS)
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.call('thread/unsubscribe', { threadId: sessionId })
  }

  async archiveSession(sessionId: string): Promise<void> {
    if (this.threadArchiveUnsupported) return
    try {
      await this.callThreadLifecycle('thread/archive', sessionId)
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        this.threadArchiveUnsupported = true
        this.hooks.log('warn', `Codex does not support thread/archive: ${(error as Error).message}`)
        return
      }
      if (
        error instanceof AgentRequestError &&
        (error.code === RESOURCE_NOT_FOUND || ALREADY_ARCHIVED.test(error.message))
      ) {
        return
      }
      throw error
    }
  }

  async unarchiveSession(sessionId: string): Promise<void> {
    if (this.threadUnarchiveUnsupported) return
    try {
      await this.callThreadLifecycle('thread/unarchive', sessionId)
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        this.threadUnarchiveUnsupported = true
        this.hooks.log(
          'warn',
          `Codex does not support thread/unarchive: ${(error as Error).message}`,
        )
        return
      }
      if (
        error instanceof AgentRequestError &&
        (error.code === RESOURCE_NOT_FOUND || NOT_ARCHIVED.test(error.message))
      ) {
        return
      }
      throw error
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.callThreadLifecycle('thread/delete', sessionId)
    } catch (error) {
      if (error instanceof AgentRequestError && error.code === RESOURCE_NOT_FOUND) {
        this.threads.delete(sessionId)
        return
      }
      throw error
    }
    this.threads.delete(sessionId)
  }

  async listSessions(
    cwd: string,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    const response = await this.call<ThreadListResponse>('thread/list', {
      cwd,
      cursor,
      sourceKinds: LISTED_SOURCES,
    })
    return {
      sessions: response.data
        .filter((thread) => !thread.parentThreadId && !thread.ephemeral)
        .map((thread) => ({
          sessionId: thread.id,
          title: listedTitle(thread),
          updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
          cwd: thread.cwd,
        })),
      nextCursor: response.nextCursor,
    }
  }

  // Routing.

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (early) {
      this.pending.delete(sessionId)
      for (const update of early.updates) this.toTarget(sessionId, target, update)
    }
    void this.publishCommands(sessionId)
  }

  unregister(sessionId: string, target?: SessionTarget): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    this.pending.delete(sessionId)
    const record = this.threads.get(sessionId)
    if (record) {
      this.clearPlanProposeTimer(record)
      record.commands = null
    }
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_THREADS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    let current = id
    for (let depth = 0; depth < 16; depth++) {
      if (this.targets.has(current)) return current
      const parent = this.parents.get(current)
      if (!parent) break
      current = parent
    }
    return this.targets.has(current) ? current : (this.parents.get(id) ?? id)
  }

  private learnChild(child: string, parent: string): void {
    if (child === parent || this.parents.get(child) === parent) return
    this.parents.delete(child)
    this.parents.set(child, parent)
    if (this.parents.size > KNOWN_CHILDREN) this.parents.delete(this.parents.keys().next().value!)
  }

  private child(id: string, parent: string): ThreadRecord {
    const from = this.threads.get(parent)
    const record = threadRecord(id, from?.settings ?? UNKNOWN_SETTINGS, {
      cwd: from?.cwd ?? null,
      hidden: false,
      known: false,
      prompted: true,
      mapper: new ThreadMapper(from?.mapper.serviceName ?? SERVICE_NAME),
    })
    this.threads.set(id, record)
    return record
  }

  private thread(id: string): ThreadRecord {
    const record = this.threads.get(id)
    if (record) return record
    const parent = this.parents.get(id)
    if (parent) return this.child(id, parent)
    const created = threadRecord(id, UNKNOWN_SETTINGS, {
      cwd: null,
      hidden: false,
      known: false,
      prompted: true,
      mapper: new ThreadMapper(),
    })
    this.threads.set(id, created)
    return created
  }

  private toTarget(threadId: string, target: SessionTarget, { method, params }: Delivery): void {
    const record = this.thread(threadId)
    const mapped = record.mapper.notification(method, params, target.context())
    if (mapped) target.apply(mapped)
    else this.hooks.ignored(threadId, `notification ${method}`)
  }

  private deliver(threadId: string, delivery: Delivery): void {
    const collector = this.collectors.get(threadId)
    if (collector) {
      collector(delivery)
      return
    }
    const target = this.targets.get(threadId)
    if (target) {
      this.toTarget(threadId, target, delivery)
      return
    }
    if (this.unregistered.has(threadId)) {
      this.hooks.ignored(threadId, 'update for a session Sarto closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.hooks.ignored(id, `${entry.updates.length} updates for a session Sarto does not have`)
      }
    }
    let entry = this.pending.get(threadId)
    if (!entry) {
      if (this.pending.size >= PENDING_THREADS) {
        this.hooks.ignored(threadId, 'update for an unknown session')
        return
      }
      entry = { at: now, updates: [] }
      this.pending.set(threadId, entry)
    }
    if (entry.updates.length < PENDING_UPDATES) entry.updates.push(delivery)
  }

  /** Effects for the session a subagent runs under, which Sarto keeps the subagent's state on. */
  private toParent(childId: string, effects: MapperEffect[]): void {
    const parent = this.parents.get(childId)
    const target = parent ? this.targets.get(parent) : undefined
    if (target) target.apply({ patches: [], effects } satisfies MapperOutput)
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>
    switch (method) {
      case 'serverRequest/resolved':
        this.rpc.withdraw(p.requestId as RequestId)
        return
      case 'account/updated':
        this.modelsReadAt = null
        void this.refreshAccount()
        void this.readModels()
        return
      case 'account/rateLimits/updated':
        this.pushLimits(p.rateLimits as RateLimitSnapshot)
        return
      case 'thread/started':
        this.threadStarted(p.thread as Thread)
        return
      case 'skills/changed':
        for (const id of this.targets.keys()) void this.publishCommands(id)
        return
      case 'mcpServer/startupStatus/updated':
        this.startup.record(params as McpServerStartupNotification)
        return
      case 'error':
        this.turnError(p)
        return
      case 'deprecationNotice':
      case 'configWarning':
        this.hooks.log('warn', `Codex: ${String(p.summary ?? p.message ?? method)}`)
        return
    }
    const threadId = typeof p.threadId === 'string' ? p.threadId : null
    if (!threadId) {
      if (!QUIET.has(method)) this.hooks.ignored(null, `notification ${method}`)
      return
    }
    switch (method) {
      case 'turn/started':
        this.turnStarted(threadId, p.turn as Turn)
        break
      case 'thread/tokenUsage/updated':
        this.countTokens(threadId, p)
        break
      case 'thread/status/changed':
        this.threads
          .get(threadId)
          ?.watch?.((p.status as ThreadStatus).type === 'active' ? 'active' : 'inactive')
        break
      case 'thread/closed':
        for (const done of [...(this.closedWaiters.get(threadId) ?? [])]) done()
        break
      case 'thread/name/updated': {
        if (p.threadName === undefined) return
        if (typeof p.threadName === 'string' && isReservedCodexTitle(p.threadName)) return
        const renamed = normalizeSubagentTitle(
          typeof p.threadName === 'string' ? p.threadName : null,
        )
        if (renamed && this.parents.has(threadId)) {
          this.toParent(threadId, [
            { kind: 'subagent', sessionId: threadId, canCancel: true, title: renamed },
          ])
        }
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = p.item as ThreadItem
        for (const child of childThreads(item)) {
          this.learnChild(child, threadId)
        }
        if (method === 'item/completed' && item.type === 'plan')
          this.thread(threadId).plan = item.id
        break
      }
    }
    if (!QUIET.has(method)) this.deliver(threadId, { method, params })
    if (method === 'item/started' || method === 'item/completed') {
      const item = p.item as ThreadItem
      if (isAsyncQuestion(item)) void this.askAsync(threadId, item)
    }
    if (method === 'turn/completed') this.turnCompleted(threadId, p.turn as Turn)
  }

  /**
   * Asks the user a question Codex does not wait for, and sends the answer into the running turn,
   * or as a turn of its own once none runs, as Codex's own client does.
   */
  private async askAsync(threadId: string, item: AsyncQuestionItem): Promise<void> {
    const record = this.thread(threadId)
    const target = this.targets.get(threadId)
    if (!target || this.isClosed || record.asked.has(item.id)) return
    record.asked.add(item.id)
    const approval = asyncQuestionApproval(item, record.mapper, target.context())
    let answer: PermissionAnswer
    try {
      // Nothing of Codex's waits on the answer; the host settles the request when it must.
      answer = await target.requestPermission(approval.request, new AbortController().signal)
    } catch {
      return
    }
    const reply = approval.reply(answer)
    if (reply !== null) target.send(reply, { approval: true, now: true })
  }

  private threadStarted(thread: Thread | undefined): void {
    if (!thread?.parentThreadId) return
    this.learnChild(thread.id, thread.parentThreadId)
    const title = normalizeSubagentTitle(thread.agentNickname ?? thread.agentRole)
    this.toParent(thread.id, [
      {
        kind: 'subagent',
        sessionId: thread.id,
        canCancel: true,
        ...(title ? { title } : {}),
      },
    ])
  }

  private turnStarted(threadId: string, turn: Turn): void {
    const record = this.thread(threadId)
    const rootTurnId = turn.rootTurnId ?? turn.id
    if (record.abandonedTurnIds.has(rootTurnId) || record.abandonedTurnIds.has(turn.id)) return
    record.running = { id: turn.id, usage: null, error: null }
    record.plan = null
    this.clearPlanProposeTimer(record)
    const prompting = record.prompting
    if (prompting && prompting.turnId === null) {
      // The turn a review runs in has the one it started as its root, which is the one that ends.
      prompting.turnId = rootTurnId
      if (prompting.cancel) this.dispatchDeferredInterrupt(record, prompting, rootTurnId)
    }
    record.watch?.('turn')
    if (this.parents.has(threadId)) this.toParent(threadId, [childTurnEffect(threadId, null, null)])
  }

  private countTokens(threadId: string, params: Record<string, unknown>): void {
    const record = this.threads.get(threadId)
    const usage = params.tokenUsage as ThreadTokenUsage | undefined
    if (record && usage?.total) record.usage = usage
    const running = record?.running
    const last = usage?.last
    if (!running || !last || (params.turnId && params.turnId !== running.id)) return
    // Codex reports a compaction with a total but no input or output, and leaves it out of its own.
    if (last.inputTokens === 0 && last.outputTokens === 0) return
    running.usage = addUsage(running.usage, last)
  }

  private turnError(params: Record<string, unknown>): void {
    if (params.willRetry === true) return
    const threadId = typeof params.threadId === 'string' ? params.threadId : null
    const running = threadId ? this.threads.get(threadId)?.running : null
    if (running && (!params.turnId || params.turnId === running.id)) {
      running.error = params.error as TurnError
    }
  }

  private turnCompleted(threadId: string, turn: Turn): void {
    const record = this.thread(threadId)
    if (record.abandonedTurnIds.delete(turn.id)) {
      if (record.running?.id === turn.id) record.running = null
      return
    }
    const running = record.running?.id === turn.id ? record.running : null
    record.running = null
    const usage = running?.usage ?? null
    const tokens = usage ? totals(usage) : null
    if (this.parents.has(threadId)) {
      this.toParent(threadId, [childTurnEffect(threadId, turn, tokens)])
    }
    const plan = record.plan
    record.plan = null
    const prompting = record.prompting
    if (!prompting || (prompting.turnId !== null && prompting.turnId !== turn.id)) return
    const userCancelled = prompting.cancel || prompting.interruptedTurnId !== null
    record.prompting = null
    if (turn.status === 'failed') {
      prompting.reject(this.turnFailure(turn.error ?? running?.error ?? null))
      return
    }
    prompting.resolve({
      stopReason: turn.status === 'interrupted' ? 'cancelled' : 'end_turn',
      tokens,
      models: tokens && record.settings.model ? [{ model: record.settings.model, tokens }] : [],
    })
    if (
      plan &&
      !userCancelled &&
      turn.status === 'completed' &&
      record.settings.collaboration === 'plan'
    ) {
      // The host ends the turn, and with it the turn's requests, once the prompt has answered.
      this.clearPlanProposeTimer(record)
      record.planProposeTimer = setTimeout(() => {
        record.planProposeTimer = null
        void this.proposePlan(record, plan)
      }, 0)
    }
  }

  /**
   * Asks the user about the plan a turn in plan mode proposed: implement it, which leaves plan mode
   * and starts a turn that carries it out, or keep planning, with a note sent as the next message.
   */
  private async proposePlan(record: ThreadRecord, itemId: string): Promise<void> {
    const target = this.targets.get(record.id)
    // A turn that started meanwhile means the user went on without answering.
    if (!target || this.isClosed || record.prompting || record.running) return
    const entryId = `t:${itemId}`
    const entry = target.context().thread.byId[entryId]
    if (entry?.kind !== 'tool') return
    const mode = t(`codex.mode.${record.settings.mode}.name`)
    const options: PermissionOption[] = [
      {
        id: PLAN_OPTION.implement,
        name: t('codex.plan.implement'),
        description: t('codex.plan.implementDescription', { mode }),
        kind: 'allow_once',
        preferred: true,
      },
      {
        id: PLAN_OPTION.keepPlanning,
        name: t('codex.plan.keepPlanning'),
        kind: 'reject_once',
        note: true,
      },
    ]
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: itemId,
          toolEntryId: entryId,
          output: { patches: [], effects: [] },
          options,
          plan: planMarkdown(entry),
        },
        // Nothing of Codex's waits on the answer; the host settles the request when it must.
        new AbortController().signal,
      )
    } catch {
      return
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return
    if (picked.optionId === PLAN_OPTION.implement) {
      await this.setCollaboration(record, 'default')
      target.send(IMPLEMENT_PLAN, { approval: true })
    } else if (picked.optionId === PLAN_OPTION.keepPlanning && picked.note) {
      target.send(picked.note)
    }
  }

  private turnFailure(error: TurnError | null): AgentRequestError {
    const info = error?.codexErrorInfo ?? null
    const status =
      typeof info === 'object' && info !== null && !Array.isArray(info)
        ? (Object.values(info)[0] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode
        : undefined
    const message = error?.message ?? t('codex.turnFailed')
    if (info === 'unauthorized' || status === 401) {
      return new AgentRequestError('auth_required', message)
    }
    return new AgentRequestError('agent_error', error?.additionalDetails ?? message, null, {
      codexErrorInfo: info,
      ...(typeof status === 'number' ? { status } : {}),
      message,
    })
  }

  private pushLimits(snapshot: RateLimitSnapshot | undefined): void {
    if (!snapshot) return
    const now = Date.now()
    const mapped = mapRateLimitsSnapshot(snapshot, now)
    if (mapped.balances.length > 0 || mapped.hasCreditsField) {
      this.hooks.balances?.(mapped.balances)
    }
    if (mapped.creditsUnavailable) {
      this.hooks.codexCredits?.('unavailable', now)
    } else if (mapped.creditsAvailable) {
      this.hooks.codexCredits?.('available', now)
    }
    if (mapped.limits.length === 0) return
    // The limits are the account's, so any session can carry them; one with a turn first.
    const threadId =
      [...this.targets.keys()].find((id) => this.threads.get(id)?.running) ??
      this.targets.keys().next().value
    const target = threadId ? this.targets.get(threadId) : undefined
    if (!target) return
    target.apply({
      patches: [],
      effects: mapped.limits.map((limit) => ({ kind: 'limit', limit })),
    })
  }

  // Requests from app-server.

  private async onRequest(
    method: string,
    params: unknown,
    id: RequestId,
    signal: AbortSignal,
  ): Promise<unknown> {
    const p = params as { threadId?: string }
    const threadId = typeof p?.threadId === 'string' ? p.threadId : null
    const target = threadId ? this.targets.get(threadId) : undefined
    if (refusal(method) === null) throw methodNotFound(method)
    if (!target || !threadId) {
      // Never approve without the user: a request for an unknown session is declined.
      this.hooks.log('warn', `Codex request ${method} for unknown session ${threadId ?? ''}`)
      return refusal(method)
    }
    const record = this.thread(threadId)
    const ctx = target.context()
    let approval: Approval | null
    switch (method) {
      case 'item/commandExecution/requestApproval':
        approval = commandApproval(params as never, record.mapper, ctx)
        break
      case 'item/fileChange/requestApproval':
        approval = fileChangeApproval(params as never, record.mapper, ctx)
        break
      case 'item/permissions/requestApproval':
        approval = permissionsApproval(params as never, record.mapper, ctx)
        break
      case 'item/tool/requestUserInput':
        approval = userInputApproval(params as never, record.mapper, ctx)
        break
      default:
        approval = elicitationApproval(params as never, id, record.mapper, ctx)
    }
    if (!approval) {
      this.hooks.ignored(threadId, `${method} that Sarto cannot ask`)
      return refusal(method)
    }
    // A turn or subagent started before the user chose full access still asks for its tools: the
    // choice answers, once each. Questions and MCP servers' requests stay the user's.
    const toolApproval =
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval'
    if (toolApproval && this.effectiveMode(threadId) === 'agent-full-access') {
      const once = approval.request.options.find(
        (o) => o.id === 'allow_once' || o.id === 'allow_permissions_turn',
      )
      if (once) {
        target.apply(approval.request.output)
        // No item of Codex's settles a permissions request: its entry ends here.
        if (method === 'item/permissions/requestApproval') {
          const out: MapperOutput = { patches: [], effects: [] }
          record.mapper.tool(target.context(), out, approval.request.toolCallId, {
            status: 'completed',
            permission: null,
            permissionResult: { optionId: once.id, kind: once.kind },
          })
          target.apply(out)
        }
        return approval.respond({ optionId: once.id })
      }
    }
    this.openApprovals.set(threadId, (this.openApprovals.get(threadId) ?? 0) + 1)
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(approval.request, signal)
    } finally {
      const left = (this.openApprovals.get(threadId) ?? 1) - 1
      if (left > 0) this.openApprovals.set(threadId, left)
      else this.openApprovals.delete(threadId)
    }
    if (approval.settled) {
      const out: MapperOutput = { patches: [], effects: [] }
      const ctx = target.context()
      record.mapper.tool(ctx, out, approval.request.toolCallId, {
        status: approval.settled(answer),
      })
      target.apply(out)
    }
    if (answer !== 'cancelled' && 'answers' in answer && approval.answerQuestions) {
      return approval.answerQuestions(answer.answers)
    }
    if (answer !== 'cancelled' && 'values' in answer && approval.answerForm) {
      return approval.answerForm(answer.values)
    }
    return approval.respond(optionAnswer(answer))
  }

  // Turns.

  /** The session's settings as Codex takes them, for a turn or for the thread's next turns. */
  private settingsParams(
    record: ThreadRecord,
    options?: Settings['mode'] | { modeOverride?: Settings['mode']; omitPermissions?: boolean },
  ): Record<string, unknown> {
    const { settings } = record
    const modeOverride = typeof options === 'string' ? options : options?.modeOverride
    const omitPermissions = typeof options === 'object' && options?.omitPermissions === true
    const mode = modeOf(modeOverride ?? settings.mode) ?? modeOf(DEFAULT_MODE)!
    const collaborationMode: CollaborationMode | null = settings.model
      ? {
          mode: settings.collaboration,
          settings: {
            model: settings.model,
            reasoning_effort: settings.effort,
            developer_instructions: null,
          },
        }
      : null
    const model = this.knownModels.find((item) => item.id === settings.model)
    const serviceTier = serviceTierParam(settings, model)
    return {
      threadId: record.id,
      ...(omitPermissions
        ? {}
        : {
            approvalPolicy: mode.approvalPolicy,
            approvalsReviewer: mode.approvalsReviewer,
            sandboxPolicy: mode.sandbox,
          }),
      summary: 'auto',
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { effort: settings.effort } : {}),
      // Omit serviceTier when the model advertises no speed tiers or does not support the chosen tier.
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    }
  }

  private turnParams(record: ThreadRecord, input: UserInput[]): Record<string, unknown> {
    return { ...this.settingsParams(record), input }
  }

  async prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    const record = this.thread(sessionId)
    if (record.prompting || record.command) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const command = options?.interSession ? null : parseCommand(prompt)
    if (command) return this.runCommand(record, command)
    return this.runTurn(record, async (prompting) => {
      await this.listModels()
      if (this.cancelPendingTurn(record, prompting)) return null
      const response = await this.call<{ turn: Turn }>(
        'turn/start',
        this.turnParams(record, userInputs(prompt, options)),
      )
      sent?.(response.turn.id)
      return response.turn.id
    })
  }

  private cancelPendingTurn(record: ThreadRecord, prompting: Prompting): boolean {
    if (!prompting.cancel) return false
    prompting.cancelledBeforeDispatch = true
    if (record.prompting === prompting) record.prompting = null
    prompting.resolve(stopped('cancelled'))
    return true
  }

  private dispatchDeferredInterrupt(
    record: ThreadRecord,
    prompting: Prompting,
    turnId: string,
  ): void {
    if (prompting.interruptedTurnId === turnId) return
    prompting.interruptedTurnId = turnId
    void this.interrupt(record.id, turnId).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      this.hooks.log(
        'warn',
        `Codex deferred turn/interrupt failed for ${record.id}/${turnId}: ${detail}`,
      )
      if (record.prompting === prompting) {
        record.abandonedTurnIds.add(turnId)
        record.prompting = null
        if (record.running?.id === turnId) record.running = null
        prompting.resolve(stopped('cancelled'))
      }
    })
  }

  /**
   * Runs `start`, which begins a turn and answers its id when it knows it, then resolves once that
   * turn ends; a turn Codex starts by itself is the one when `start` answers null.
   */
  private async runTurn(
    record: ThreadRecord,
    start: (prompting: Prompting) => Promise<string | null>,
  ): Promise<PromptResult> {
    const done = new Promise<PromptResult>((resolve, reject) => {
      record.prompting = {
        turnId: null,
        cancel: false,
        interruptedTurnId: null,
        cancelledBeforeDispatch: false,
        resolve,
        reject,
      }
    })
    const prompting = record.prompting!
    try {
      const turnId = await start(prompting)
      if (prompting.cancelledBeforeDispatch) return done
      record.prompted = true
      if (record.prompting !== prompting) return done
      if (turnId !== null && prompting.turnId === null) {
        prompting.turnId = turnId
        if (prompting.cancel) this.dispatchDeferredInterrupt(record, prompting, turnId)
      }
    } catch (error) {
      if (record.prompting === prompting) record.prompting = null
      throw error
    }
    void this.closed.then(() => {
      if (record.prompting !== prompting) return
      record.prompting = null
      prompting.reject(new AgentRequestError('closed', 'The agent connection closed'))
    })
    return done
  }

  async collect(sessionId: string, text: string): Promise<string[]> {
    const messages: string[] = []
    this.pending.delete(sessionId)
    this.collectors.set(sessionId, ({ method, params }) => {
      const item = (params as { item?: ThreadItem }).item
      if (method === 'item/completed' && item?.type === 'agentMessage' && item.text !== '') {
        messages.push(item.text)
      }
    })
    try {
      await this.prompt(sessionId, [{ type: 'text', text }])
    } finally {
      this.collectors.delete(sessionId)
      this.unregister(sessionId)
    }
    return messages
  }

  /** `thread/inject_items`, as Responses API messages; false on a Codex that lacks it. */
  async injectHistory(sessionId: string, messages: readonly HistoryMessage[]): Promise<boolean> {
    const record = this.thread(sessionId)
    try {
      await this.rpc.request('thread/inject_items', {
        threadId: record.id,
        items: historyItems(messages),
      })
      return true
    } catch (error) {
      if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) return false
      throw this.toError(error)
    }
  }

  /** `turn/steer` into the running turn; with no turn, or another one now, the message stays. */
  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    // A command waits for the turn to end and runs as a prompt of its own.
    if (!options?.interSession && parseCommand(prompt)) return 'promptRequired'
    const record = this.threads.get(sessionId)
    const turnId = record?.running?.id ?? record?.prompting?.turnId ?? null
    if (!turnId) return 'promptRequired'
    try {
      await this.rpc.request('turn/steer', {
        threadId: sessionId,
        input: userInputs(prompt, options),
        expectedTurnId: turnId,
      })
      return 'injected'
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === INVALID_REQUEST &&
        /turn/i.test(error.message)
      ) {
        return 'promptRequired'
      }
      throw this.toError(error)
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const record = this.threads.get(sessionId)
    if (!record) return
    this.clearPlanProposeTimer(record)
    if (record.command) {
      record.command.abort()
      return
    }
    // A review's own turn runs inside the one it started, which is the one to stop.
    const turnId = record.prompting?.turnId ?? record.running?.id ?? null
    if (turnId) {
      const prompting = record.prompting
      if (prompting?.turnId === turnId) {
        if (prompting.interruptedTurnId === turnId) return
        prompting.interruptedTurnId = turnId
      }
      try {
        await this.interrupt(sessionId, turnId)
      } catch (error) {
        if (prompting?.interruptedTurnId === turnId) prompting.interruptedTurnId = null
        throw error
      }
      return
    }
    // A cancel before the turn has its id goes once it does.
    if (record.prompting) record.prompting.cancel = true
  }

  private async interrupt(threadId: string, turnId: string): Promise<void> {
    try {
      await this.rpc.request('turn/interrupt', { threadId, turnId })
    } catch (error) {
      // The turn ended meanwhile.
      if (error instanceof RpcError && /no active turn/i.test(error.message)) return
      throw this.toError(error)
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.setConfigOption(sessionId, 'mode', modeId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const record = this.threads.get(sessionId)
    if (!record) {
      throw new AgentRequestError('agent_error', t('agentRun.noSession', { id: sessionId }))
    }
    const models = await this.listModels()
    const previousModel = record.settings.model
    try {
      record.settings = applyOption(record.settings, models, optionId, value)
    } catch (error) {
      if (error instanceof ConfigValueError) {
        throw new AgentRequestError('agent_error', error.message, -32602)
      }
      throw error
    }
    if (record.settings.model !== previousModel) {
      if (record.skills !== null) this.emitCommands(record, models)
      else if (record.skillsSeq === 0) void this.publishCommands(sessionId)
    }
    if (optionId === 'mode') {
      // Codex takes the mode at once, its subagents' threads too. An approval that waits holds
      // app-server's answer, so then the update goes on without being waited for.
      const syncing = this.syncModeSettings(record)
      if (this.hasOpenApprovals(record.id)) {
        void syncing.catch((error: unknown) => {
          if (!this.isClosed) {
            this.hooks.log(
              'warn',
              `Could not sync Codex mode update for ${record.id}: ${(error as Error).message}`,
            )
          }
        })
      } else {
        await syncing
      }
    } else if (optionId === MODEL_ID && record.settings.model !== previousModel) {
      // Push model switches immediately so app-server thread settings stay in sync before the
      // next compaction, sample, or turn; defer when approvals are open to avoid RPC deadlock.
      const syncing = this.syncThreadSettings(record)
      if (this.hasOpenApprovals(record.id)) {
        void syncing.catch((error: unknown) => {
          if (!this.isClosed) {
            this.hooks.log(
              'warn',
              `Could not sync Codex model update for ${record.id}: ${(error as Error).message}`,
            )
          }
        })
      } else {
        await syncing
      }
    }
    return buildConfig(record.settings, models)
  }

  /** Pushes updated model settings to Codex app-server without changing permission mode policy. */
  private async syncThreadSettings(record: ThreadRecord): Promise<void> {
    try {
      await this.call(
        'thread/settings/update',
        this.settingsParams(record, { omitPermissions: true }),
      )
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log(
        'warn',
        `Could not update Codex thread settings for ${record.id}: ${(error as Error).message}`,
      )
    }
  }

  /** The thread a subagent's thread runs under, through its parents. */
  private rootThreadId(threadId: string): string {
    let current = threadId
    for (let depth = 0; depth < 16; depth++) {
      const parent = this.parents.get(current)
      if (!parent) break
      current = parent
    }
    return current
  }

  /** The mode a thread runs in now: a subagent's follows the thread it runs under. */
  private effectiveMode(threadId: string): Settings['mode'] {
    const rootId = this.rootThreadId(threadId)
    return (this.threads.get(rootId) ?? this.threads.get(threadId))?.settings.mode ?? DEFAULT_MODE
  }

  /** The subagents' threads known to run under `rootId`. */
  private descendantsOf(rootId: string): string[] {
    const children: string[] = []
    for (const childId of this.parents.keys()) {
      let current: string | undefined = childId
      for (let depth = 0; depth < 16 && current; depth++) {
        const parent = this.parents.get(current)
        if (!parent) break
        if (parent === rootId) {
          children.push(childId)
          break
        }
        current = parent
      }
    }
    return children
  }

  private hasOpenApprovals(rootId: string): boolean {
    if ((this.openApprovals.get(rootId) ?? 0) > 0) return true
    return this.descendantsOf(rootId).some((childId) => (this.openApprovals.get(childId) ?? 0) > 0)
  }

  /** Sends the thread's mode to app-server, and to its subagents' threads, serialized per root. */
  private syncModeSettings(record: ThreadRecord): Promise<void> {
    if (this.isClosed) return Promise.resolve()
    const rootId = this.rootThreadId(record.id)
    let state = this.modeSyncs.get(rootId)
    if (!state) {
      state = { gen: 0, record, running: null }
      this.modeSyncs.set(rootId, state)
    } else {
      state.record = record
    }
    state.gen += 1
    if (state.running) return state.running
    const run = (async (): Promise<void> => {
      let syncedGen = 0
      try {
        while (syncedGen < state.gen && !this.isClosed) {
          const gen = state.gen
          const current = state.record
          await this.applyModeSettings(current, () => state.gen !== gen || this.isClosed)
          syncedGen = gen
        }
      } finally {
        state.running = null
        if (this.modeSyncs.get(rootId) === state) this.modeSyncs.delete(rootId)
      }
    })()
    state.running = run
    return run
  }

  private async applyModeSettings(record: ThreadRecord, stale: () => boolean): Promise<void> {
    if (stale() || this.threads.get(record.id) !== record) return
    const modeName = record.settings.mode
    const mode = modeOf(modeName) ?? modeOf(DEFAULT_MODE)!
    try {
      await this.call('thread/settings/update', this.settingsParams(record, modeName))
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log(
        'warn',
        `Could not update Codex thread settings for ${record.id}: ${(error as Error).message}`,
      )
    }
    for (const childId of this.descendantsOf(record.id)) {
      if (stale() || this.threads.get(record.id) !== record) return
      const child = this.threads.get(childId)
      if (child) child.settings = { ...child.settings, mode: modeName }
      await this.call('thread/settings/update', {
        threadId: childId,
        approvalPolicy: mode.approvalPolicy,
        approvalsReviewer: mode.approvalsReviewer,
        sandboxPolicy: mode.sandbox,
      }).catch((error: unknown) => {
        if (!this.isClosed) {
          this.hooks.log(
            'warn',
            `Could not update Codex subagent settings for ${childId}: ${(error as Error).message}`,
          )
        }
      })
    }
  }

  // Commands: Codex's own, which run through app-server instead of going to the model as text.

  /** Emits the session's commands for its active model and last read skills, when they changed. */
  private emitCommands(record: ThreadRecord, models: readonly Model[]): void {
    if (record.hidden || record.cwd === null || this.parents.has(record.id)) return
    const target = this.targets.get(record.id)
    if (!target || this.threads.get(record.id) !== record) return
    const model = models.find((item) => item.id === record.settings.model)
    const commands = commandList(record.skills ?? [], model)
    const key = JSON.stringify(commands)
    if (record.commands === key) return
    record.commands = key
    target.apply({ patches: [{ op: 'session.update', changes: { commands } }], effects: [] })
  }

  /**
   * Sends the session its commands, Codex's for the active model and a `$name` for each skill,
   * when they changed.
   */
  private async publishCommands(threadId: string): Promise<void> {
    const record = this.threads.get(threadId)
    if (!record || record.hidden || record.cwd === null || this.parents.has(threadId)) return
    const seq = ++record.skillsSeq
    const [models, skills] = await Promise.all([
      this.listModels(),
      this.skills(record.cwd).catch((error: unknown) => {
        if (!this.isClosed) {
          this.hooks.log('warn', `Could not list Codex's skills: ${(error as Error).message}`)
        }
        return null
      }),
    ])
    if (this.isClosed || this.threads.get(threadId) !== record) return
    if (seq === record.skillsSeq) {
      if (skills !== null) record.skills = skills
      else if (record.skills === null) record.skills = []
    }
    // Prefer the latest catalog in case a model list refresh completed while skills were loading.
    const currentModels = this.knownModels.length > 0 ? this.knownModels : models
    this.emitCommands(record, currentModels)
  }

  private async skills(cwd: string | null): Promise<SkillMetadata[]> {
    const response = await this.call<SkillsListResponse>(
      'skills/list',
      cwd === null ? {} : { cwds: [cwd] },
    )
    return response.data.flatMap((entry) => entry.skills)
  }

  async readContextEstimates(sessionId: string, cwd: string): Promise<ContextEstimates> {
    const [skills, mcpServers] = await Promise.allSettled([
      this.skills(cwd).then(estimateSkills),
      this.mcpPages(sessionId).then(estimateMcpServers),
    ])
    return {
      skills: skills.status === 'fulfilled' ? skills.value : null,
      mcpServers: mcpServers.status === 'fulfilled' ? mcpServers.value : null,
    }
  }

  private runCommand(record: ThreadRecord, { name, rest }: ParsedCommand): Promise<PromptResult> {
    const usage = async () => usageMessage(name)
    switch (name) {
      case 'plan':
        return rest ? this.answer(record, usage) : this.togglePlan(record)
      case 'fast':
        return this.answer(record, () => this.speedAnswer(record, 'fast', rest))
      case 'ultrafast':
        return this.answer(record, () => this.speedAnswer(record, 'ultrafast', rest))
      case 'compact':
        return this.commandTurn(record, async () => {
          await this.call('thread/compact/start', { threadId: record.id })
          return null
        })
      case 'review':
        return this.review(
          record,
          rest ? { type: 'custom', instructions: rest } : { type: 'uncommittedChanges' },
        )
      case 'review-branch':
        return rest
          ? this.review(record, { type: 'baseBranch', branch: rest })
          : this.answer(record, usage)
      case 'review-commit':
        return rest
          ? this.review(record, { type: 'commit', sha: rest, title: null })
          : this.answer(record, usage)
      case 'goal':
        return this.goal(record, rest)
      case 'rename':
        // The new title comes back as `thread/name/updated`.
        return this.answer(record, async () => {
          if (!rest) return usageMessage(name)
          await this.call('thread/name/set', { threadId: record.id, name: rest })
          return null
        })
      case 'status':
        return this.answer(record, () => this.statusAnswer(record))
      case 'skills':
        return this.answer(record, async () => skillsMessage(await this.skills(record.cwd)))
      case 'mcp':
        return this.answer(record, (signal) => this.mcpAnswer(record, rest, signal))
    }
  }

  /** Runs a command that answers without a turn, and adds its answer to the thread. */
  private async answer(
    record: ThreadRecord,
    run: (signal: AbortSignal) => Promise<string | null>,
  ): Promise<PromptResult> {
    const controller = new AbortController()
    record.command = controller
    try {
      const text = await run(controller.signal)
      if (controller.signal.aborted) return stopped('cancelled')
      if (text !== null) this.say(record, text)
      return stopped('end_turn')
    } finally {
      record.command = null
    }
  }

  private say(record: ThreadRecord, markdown: string): void {
    const target = this.targets.get(record.id)
    if (target) target.apply(record.mapper.say(target.context(), markdown))
  }

  /** A command's turn, which takes the session's settings first, as a prompt's turn carries them. */
  private commandTurn(
    record: ThreadRecord,
    start: (prompting: Prompting) => Promise<string | null>,
  ): Promise<PromptResult> {
    return this.runTurn(record, async (prompting) => {
      await this.listModels()
      if (this.cancelPendingTurn(record, prompting)) return null
      await this.call('thread/settings/update', this.settingsParams(record))
      if (this.cancelPendingTurn(record, prompting)) return null
      return start(prompting)
    })
  }

  private review(record: ThreadRecord, target: ReviewTarget): Promise<PromptResult> {
    return this.commandTurn(record, async () => {
      const response = await this.call<ReviewStartResponse>('review/start', {
        threadId: record.id,
        target,
        delivery: 'inline',
      })
      return response.turn.id
    })
  }

  private goal(record: ThreadRecord, rest: string): Promise<PromptResult> {
    const threadId = record.id
    if (!rest) return this.answer(record, async () => usageMessage('goal'))
    switch (rest.toLowerCase()) {
      case 'pause':
        return this.answer(record, async () => {
          await this.call('thread/goal/set', { threadId, status: 'paused' })
          return null
        })
      case 'clear':
        return this.answer(record, async () => {
          await this.call('thread/goal/clear', { threadId })
          return null
        })
      case 'resume':
        return this.goalTurn(record, { status: 'active' })
    }
    if (rest.length > GOAL_MAX_LENGTH) {
      return this.answer(record, async () =>
        t('codex.command.goalTooLong', { max: GOAL_MAX_LENGTH }),
      )
    }
    return this.goalTurn(record, { objective: rest, status: 'active' })
  }

  /** Sets the goal, then follows the turn Codex starts for it, or starts one as codex-acp did. */
  private goalTurn(
    record: ThreadRecord,
    goal: { objective?: string; status: 'active' },
  ): Promise<PromptResult> {
    return this.commandTurn(record, async (prompting) => {
      await this.call<ThreadGoalSetResponse>('thread/goal/set', { threadId: record.id, ...goal })
      if (await this.goalStarted(record, prompting)) return null
      if (this.cancelPendingTurn(record, prompting)) return null
      const response = await this.call<{ turn: Turn }>(
        'turn/start',
        this.turnParams(record, [{ type: 'text', text: GOAL_CONTINUATION, text_elements: [] }]),
      )
      return response.turn.id
    })
  }

  /**
   * Whether Codex starts a turn for the goal: one that starts within the grace period, or later
   * while the thread stays active.
   */
  private goalStarted(record: ThreadRecord, prompting: Prompting): Promise<boolean> {
    if (prompting.turnId !== null) return Promise.resolve(true)
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      let active = false
      const finish = (started: boolean) => {
        if (timer) clearTimeout(timer)
        if (record.watch === watch) record.watch = null
        resolve(started)
      }
      const watch = (event: ThreadEvent) => {
        if (event === 'turn') finish(true)
        else if (event === 'active') {
          active = true
          if (timer) clearTimeout(timer)
          timer = null
        } else if (active) finish(false)
      }
      record.watch = watch
      timer = setTimeout(() => finish(false), GOAL_TURN_GRACE_MS)
      void this.closed.then(() => finish(false))
    })
  }

  /** `/plan` turns plan mode on, and off again. */
  private async togglePlan(record: ThreadRecord): Promise<PromptResult> {
    await this.setCollaboration(
      record,
      record.settings.collaboration === 'plan' ? 'default' : 'plan',
    )
    return stopped('end_turn')
  }

  /** `/fast` or `/ultrafast [on|off|status]`: toggles or inspects a speed tier for the current model. */
  private async speedAnswer(
    record: ThreadRecord,
    kind: 'fast' | 'ultrafast',
    rest: string,
  ): Promise<string> {
    const arg = parseFastArg(rest)
    if (arg === 'invalid') return t(`codex.${kind}.usage`)
    const models = await this.listModels()
    const model = models.find((item) => item.id === record.settings.model)
    const tier = kind === 'fast' ? fastTier(model) : ultrafastTier(model)
    if (!tier) {
      return record.settings.model
        ? t(`codex.${kind}.unsupported`, { model: record.settings.model })
        : t(`codex.${kind}.unsupportedNoModel`)
    }
    const active = resolveServiceTier(record.settings.serviceTier, model)
    const isOn = active !== null && active.toLowerCase() === tier.toLowerCase()
    if (arg === 'status') {
      return t(isOn ? `codex.${kind}.statusOn` : `codex.${kind}.statusOff`)
    }
    if (arg === 'off' && !isOn) {
      return t(`codex.${kind}.statusOff`)
    }
    const next = arg === 'toggle' ? !isOn : arg === 'on'
    record.settings = applyOption(
      record.settings,
      models,
      SERVICE_TIER_ID,
      next ? tier : STANDARD_SERVICE_TIER,
    )
    this.publishConfig(record, models)
    return t(next ? `codex.${kind}.on` : `codex.${kind}.off`)
  }

  /** Sets the collaboration mode of the session's next turns, and shows it in its options. */
  private async setCollaboration(record: ThreadRecord, value: 'default' | 'plan'): Promise<void> {
    const models = await this.listModels()
    record.settings = applyOption(record.settings, models, COLLABORATION_ID, value)
    this.publishConfig(record, models)
  }

  private publishConfig(record: ThreadRecord, models: readonly Model[]): void {
    const target = this.targets.get(record.id)
    if (!target) return
    const config = buildConfig(record.settings, models)
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { config: mergeConfig(target.context().thread.session.config, config) },
        },
      ],
      effects: [],
    })
  }

  private async statusAnswer(record: ThreadRecord): Promise<string> {
    const limits = await this.readLimits().catch((error: unknown) => {
      if (this.isClosed) throw error
      this.hooks.log('warn', `Could not read Codex's limits: ${(error as Error).message}`)
      return null
    })
    const account = this.account ?? (await this.refreshAccount())
    const mode = modeOf(record.settings.mode) ?? modeOf(DEFAULT_MODE)!
    return statusMessage({
      model: record.settings.model,
      effort: record.settings.effort,
      cwd: record.cwd ?? '',
      approval: String(mode.approvalPolicy),
      sandbox: sandboxMode(mode.sandbox),
      account,
      sessionId: record.id,
      usage: record.usage,
      limits,
      now: Date.now(),
    })
  }

  private async mcpAnswer(
    record: ThreadRecord,
    rest: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const args = rest.split(/\s+/).filter((arg) => arg !== '')
    if (args.length === 0) return mcpStatusMessage((await this.mcpServers(record.id)).servers)
    if (args.length === 1 && args[0]!.toLowerCase() === 'reconnect') {
      return this.mcpReconnect(record, signal)
    }
    return t('codex.mcp.arguments')
  }

  /** The MCP servers as the thread runs them; Codex's configured ones for a thread it lacks. */
  private async mcpServers(
    threadId: string,
  ): Promise<{ servers: McpServerStatus[]; live: boolean }> {
    try {
      return { servers: await this.mcpPages(threadId), live: true }
    } catch (error) {
      if (!(error instanceof AgentRequestError) || error.code !== RESOURCE_NOT_FOUND) throw error
      return { servers: await this.mcpPages(null), live: false }
    }
  }

  private async mcpPages(threadId: string | null): Promise<McpServerStatus[]> {
    const servers: McpServerStatus[] = []
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page: ListMcpServerStatusResponse = await this.call<ListMcpServerStatusResponse>(
        'mcpServerStatus/list',
        { cursor, detail: 'toolsAndAuthOnly', ...(threadId ? { threadId } : {}) },
      )
      servers.push(...page.data)
      cursor = page.nextCursor
      if (cursor !== null && seen.has(cursor)) break
      if (cursor !== null) seen.add(cursor)
    } while (cursor !== null)
    return servers
  }

  /** `/mcp reconnect`: reloads the MCP configuration, then waits for the servers to start. */
  private async mcpReconnect(record: ThreadRecord, signal: AbortSignal): Promise<string | null> {
    const before = await this.mcpServers(record.id)
    if (before.servers.length === 0) return t('codex.mcp.none')
    const after = this.startup.version()
    try {
      await this.call('config/mcpServer/reload')
    } catch (error) {
      if (this.isClosed) throw error
      const notes = [t('codex.mcp.reloadFailed', { error: errorDetail((error as Error).message) })]
      return reconnectMessage(notes, mcpStatusMessage((await this.mcpServers(record.id)).servers))
    }
    const notes = [t('codex.mcp.reloaded')]
    let list = await this.mcpServers(record.id)
    let startup: StartupResult | null = { failed: [] }
    const names = list.servers
      .filter((server) => server.runtimeStatus !== 'disabled')
      .map((server) => server.name)
    if (list.live && names.length > 0) {
      startup = await this.startup.wait(names, after, record.id, signal, MCP_STARTUP_TIMEOUT_MS)
      if (signal.aborted) return null
      list = await this.mcpServers(record.id)
    }
    // Sarto opens no sign-in page for an MCP server, as it did not for codex-acp.
    const signIn = new Set(
      list.servers
        .filter((server) => server.runtimeStatus === 'authenticationRequired')
        .map((server) => server.name),
    )
    for (const failure of startup?.failed ?? []) {
      if (failure.reauthenticate) signIn.add(failure.server)
    }
    for (const name of signIn) {
      notes.push(t('codex.mcp.signInUnsupported', { name: inlineCode(name) }))
    }
    if (startup === null) notes.push(t('codex.mcp.stillStarting'))
    const errors = new Map(
      (startup?.failed ?? []).map((failure) => [failure.server, failure.error]),
    )
    return reconnectMessage(notes, mcpStatusMessage(list.servers, errors))
  }

  // Hidden sessions: ephemeral threads, which app-server never writes to disk.

  get hiddenSessions(): boolean {
    return this.initialized
  }

  get unpromptedSessions(): boolean {
    return this.hiddenSessions
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    this.unregister(sessionId)
    const record = this.threads.get(sessionId)
    this.threads.delete(sessionId)
    const failed = (error: unknown): void => {
      if (!this.isClosed) log((error as Error).message)
    }
    // A thread from an earlier run was ephemeral, or never prompted, so nothing of it is left.
    if (!record) return
    // A prepared session that was never prompted has nothing on disk either.
    if (!record.hidden && record.prompted) {
      await this.deleteSession(sessionId).catch(failed)
      return
    }
    await this.closeSession(sessionId).catch(failed)
  }

  async readLimits(): Promise<PlanLimit[]> {
    const response = await this.call<GetAccountRateLimitsResponse>('account/rateLimits/read')
    const now = Date.now()
    const mapped = mapRateLimitsResponse(response, now)
    if (mapped.balances.length > 0 || mapped.hasCreditsField) {
      this.hooks.balances?.(mapped.balances)
    }
    if (mapped.creditsUnavailable) {
      this.hooks.codexCredits?.('unavailable', now)
    } else if (mapped.creditsAvailable) {
      this.hooks.codexCredits?.('available', now)
    }
    return mapped.limits
  }
}

function stripPreviewEnvelope(text: string): string {
  const unwrapped = unwrapSubagentNotification(text)
  if (unwrapped !== text) return unwrapped
  // Codex truncates long previews before the closing tag; strip the leading envelope opener too.
  return text.replace(/^\s*<subagent_notification>(?:\r?\n)?/i, '')
}

function listedTitle(thread: Thread): string | null {
  for (const title of [thread.name, thread.preview]) {
    if (!title) continue
    const collapsed = cleanCodexTitle(stripPreviewEnvelope(title)).replace(/\s+/g, ' ').trim()
    if (collapsed !== '' && !isReservedCodexTitle(collapsed)) return collapsed
  }
  return null
}
