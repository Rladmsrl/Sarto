// agy's tool calls in the shape the ACP mapper reads every agent's. agy 1.5.9 sends its tool's own
// name beside each call, a command's input as `{ CommandLine, toolSummary }`, its output under a
// header of times and the exit code, and an MCP server's tool as `mcp_<server>_<tool>` (or wrapped
// in `call_mcp_tool` on 1.5.26+). A command that went on in the background ends without the times
// (1.5.15), and one a signal ended says so in place of its exit code. It keeps what it writes for
// itself, such as a Plan mode plan, in `~/.gemini/antigravity-cli/brain/`.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import { fenced } from '../codex/mapper'
import { unsafeCommand, type Shell } from '../command-safety'
import type { McpServer } from '../connection'
import { GUIDE_TOOL } from '../guide/guide'
import { SERVICE_NAME } from '../service-name'
import { toLf, type MapperContext, type TurnScope } from '../session-updates'
import { GATEWAY_TOOL } from '../tool-gateway'

const RESULT =
  /^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?(Command exited with code (-?\d+)\.|Command was terminated by signal or canceled\.)\n\n/
const OUTPUT = 'Command output:\n'
const NO_OUTPUT = 'No output from the command.'
const OWN_FOLDER = /(?:^|\/)\.gemini\/antigravity-cli\/brain\//
const OWN_PREFIX = `mcp_${SERVICE_NAME}_`
const GATEWAY_NAME = `${OWN_PREFIX}${GATEWAY_TOOL}`
const TERMINAL_RUN_NAME = `${OWN_PREFIX}terminal_run`
const LAZY_MCP_TOOL = 'call_mcp_tool'
const AGY_MCP_ORIGIN = Symbol('agyMcpOrigin')
const DOUBLE_UNDERSCORE_MCP = /^mcp__(\S+?)__(\S+)$/
const TITLE_MCP_NAME = /^(?:run\s+)?(mcp_\S+)$/i
const LAZY_WRAPPER_TITLE = /^(?:run\s+)?call_mcp_tool$/i
const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set(['list_resources', 'read_resource'])

/** Authoritative MCP server/tool origin after unwrapping `call_mcp_tool` or Sarto's gateway. */
export interface AgyMcpOrigin {
  readonly server: string
  readonly tool: string
}

interface RememberedUnwrapped {
  readonly name: string
  readonly title: string
  readonly origin: AgyMcpOrigin | null
}

/** Per-turn memory of unwrapped MCP calls so follow-up frames omitting name/rawInput stay shaped. */
const unwrappedCalls = new WeakMap<TurnScope, Map<string, RememberedUnwrapped>>()

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

/** Attaches an authoritative unwrapped MCP origin symbol without mutating the source object. */
function withAgyMcpOrigin<T extends acp.ToolCallUpdate>(update: T, origin: AgyMcpOrigin): T {
  Object.defineProperty(update, AGY_MCP_ORIGIN, {
    value: origin,
    enumerable: false,
    configurable: true,
  })
  return update
}

/** Reads the authoritative unwrapped MCP origin when attached to an update. */
export function agyMcpOrigin(update: acp.ToolCallUpdate): AgyMcpOrigin | null {
  const origin = (update as unknown as Record<symbol, unknown>)[AGY_MCP_ORIGIN]
  if (typeof origin !== 'object' || origin === null) return null
  const { server, tool } = origin as { server?: unknown; tool?: unknown }
  return typeof server === 'string' && typeof tool === 'string' ? { server, tool } : null
}

/** Reads the tool name agy attaches beside the call, which standard ACP has no field for. */
function toolName(update: acp.ToolCallUpdate): string | null {
  const name = (update as { name?: unknown }).name
  return nonEmptyString(name)
}

/** Reads a fallback tool name from ACP `_meta` when `name` is absent. */
function readAgyMetaToolName(update: acp.ToolCallUpdate): string | null {
  const meta = record(update._meta)
  if (!meta) return null
  return (
    nonEmptyString(meta.toolName) ??
    nonEmptyString(record(meta.antigravity)?.toolName) ??
    nonEmptyString(record(meta.claudeCode)?.toolName)
  )
}

/** Reads explicit MCP server/tool identity from ACP `_meta` when present. */
function readAgyMetaMcpOrigin(update: acp.ToolCallUpdate): AgyMcpOrigin | null {
  const meta = record(update._meta)
  if (!meta) return null
  const mcp = record(meta.mcp)
  if (mcp) {
    const server = nonEmptyString(mcp.server) ?? nonEmptyString(mcp.serverName)
    const tool = nonEmptyString(mcp.tool) ?? nonEmptyString(mcp.toolName)
    if (server && tool) return { server, tool }
  }
  const server = nonEmptyString(meta.serverName) ?? nonEmptyString(meta.server)
  const tool = nonEmptyString(meta.toolName) ?? nonEmptyString(meta.tool)
  if (server && tool) return { server, tool }
  return null
}

function isLazyWrapperTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && LAZY_WRAPPER_TITLE.test(title.trim())
}

function titleMcpName(title: string | null | undefined): string | null {
  if (typeof title !== 'string') return null
  const match = TITLE_MCP_NAME.exec(title.trim())
  return match?.[1] ?? null
}

/** Splits an agy flat MCP tool name (`mcp_<server>_<tool>` or `mcp__<server>__<tool>`). */
function splitAgyFlatMcpName(
  flatName: string,
  knownServers?: readonly string[],
): AgyMcpOrigin | null {
  const double = DOUBLE_UNDERSCORE_MCP.exec(flatName)
  if (double) return { server: double[1]!, tool: double[2]! }
  if (!flatName.startsWith('mcp_')) return null
  const rest = flatName.slice('mcp_'.length)
  if (knownServers && knownServers.length > 0) {
    const sorted = [...new Set(knownServers)]
      .filter((server) => server !== '')
      .sort((a, b) => b.length - a.length)
    for (const server of sorted) {
      if (rest.startsWith(`${server}_`) && rest.length > server.length + 1) {
        return { server, tool: rest.slice(server.length + 1) }
      }
    }
    for (const server of sorted) {
      const sanitized = server.replace(/[^A-Za-z0-9_]/g, '_')
      if (
        sanitized !== server &&
        sanitized !== '' &&
        sanitized !== SERVICE_NAME &&
        rest.startsWith(`${sanitized}_`) &&
        rest.length > sanitized.length + 1
      ) {
        return { server, tool: rest.slice(sanitized.length + 1) }
      }
    }
  }
  const split = rest.indexOf('_')
  if (split > 0 && split < rest.length - 1) {
    return { server: rest.slice(0, split), tool: rest.slice(split + 1) }
  }
  return null
}

/**
 * Resolves the concrete MCP `{ server, tool }` identity for an agy tool call update, preferring
 * authoritative unwrapped origin over flat `mcp_<server>_<tool>` splitting and `_meta`/`title`
 * fallbacks so underscore-containing server names never spoof `sarto`.
 */
export function resolveAgyMcpIdentity(
  update: acp.ToolCallUpdate,
  knownServers?: readonly string[],
): AgyMcpOrigin | null {
  const origin = agyMcpOrigin(update)
  if (origin) return origin
  const rawName = toolName(update) ?? readAgyMetaToolName(update)
  if (rawName !== null) {
    if (rawName === LAZY_MCP_TOOL) return null
    if (rawName.startsWith('mcp_')) return splitAgyFlatMcpName(rawName, knownServers)
    return null
  }
  const metaOrigin = readAgyMetaMcpOrigin(update)
  if (metaOrigin) return metaOrigin
  const fromTitle = titleMcpName(update.title)
  if (fromTitle !== null) return splitAgyFlatMcpName(fromTitle, knownServers)
  return null
}

/**
 * Formats an agy MCP tool call into Sarto's canonical `mcp__<server>__<tool>` title when safe
 * (no whitespace and no `__` inside `server` that could alias another server), else `server: tool`.
 */
export function formatAgyMcpTitle(server: string, tool: string): string {
  if (!/\s/.test(server) && !/\s/.test(tool) && !server.includes('__')) {
    return `mcp__${server}__${tool}`
  }
  return `${server}: ${tool}`
}

/** Reads the argument object carried by a tool call (preferring `rawInput`, falling back to `args`). */
function toolInput(update: acp.ToolCallUpdate): Record<string, unknown> | null {
  return record(update.rawInput) ?? record((update as { args?: unknown }).args)
}

function parseObjectArgument(value: unknown): Record<string, unknown> | null {
  const direct = record(value)
  if (direct) return direct
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    return record(JSON.parse(trimmed))
  } catch {
    return null
  }
}

function parseLazyArguments(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null || value === '') return {}
  return parseObjectArgument(value)
}

function isWrapperOrEmptyTitle(title: string | null | undefined): boolean {
  if (!title) return true
  const trimmed = title.trim()
  const lower = trimmed.toLowerCase()
  return (
    trimmed === '' ||
    lower === LAZY_MCP_TOOL ||
    lower === `run ${LAZY_MCP_TOOL}` ||
    lower === GATEWAY_NAME ||
    lower === `run ${GATEWAY_NAME}`
  )
}

function rememberUnwrapped(scope: TurnScope, toolCallId: string, entry: RememberedUnwrapped): void {
  let calls = unwrappedCalls.get(scope)
  if (!calls) {
    calls = new Map()
    unwrappedCalls.set(scope, calls)
  }
  calls.set(toolCallId, entry)
}

function restoreRemembered<T extends acp.ToolCallUpdate>(
  update: T,
  remembered: RememberedUnwrapped,
): T {
  const restored = {
    ...update,
    name: remembered.name,
    title: isWrapperOrEmptyTitle(update.title) ? remembered.title : update.title,
  }
  return remembered.origin ? withAgyMcpOrigin(restored, remembered.origin) : restored
}

/** Layered MCP tool auto-allow sets for an agy session by permission mode. */
export interface AgyAutoAllow {
  /** MCP tool names allowed in every permission mode (read-only and built-in session tools). */
  readonly always: ReadonlySet<string>
  /** Reversible built-in MCP tool names additionally allowed in Auto mode. */
  readonly onAuto: ReadonlySet<string>
  /** Always-allowed tools keyed by exact server name (prevents underscore server-name spoofing). */
  readonly byServer: ReadonlyMap<string, ReadonlySet<string>>
  /** Auto-mode-allowed tools keyed by exact server name. */
  readonly onAutoByServer: ReadonlyMap<string, ReadonlySet<string>>
  /** Whether Sarto's built-in MCP server is attached, scoping dynamic command safety checks. */
  readonly hasOwnService: boolean
}

/**
 * Collects auto-allowed MCP tool names for an agy session, split between always-allowed and
 * Auto-mode-only sets.
 */
export function agyAutoAllowed(servers: readonly McpServer[] | undefined): AgyAutoAllow {
  const always = new Set<string>()
  const onAuto = new Set<string>()
  const byServer = new Map<string, Set<string>>()
  const onAutoByServer = new Map<string, Set<string>>()
  let hasOwnService = false
  for (const server of servers ?? []) {
    if (server.type === 'stdio') continue
    if (server.name === SERVICE_NAME) hasOwnService = true
    let serverAlways = byServer.get(server.name)
    if (!serverAlways) {
      serverAlways = new Set<string>()
      byServer.set(server.name, serverAlways)
    }
    let serverAuto = onAutoByServer.get(server.name)
    if (!serverAuto) {
      serverAuto = new Set<string>()
      onAutoByServer.set(server.name, serverAuto)
    }
    for (const tool of server.autoAllow ?? []) {
      always.add(`mcp_${server.name}_${tool}`)
      serverAlways.add(tool)
    }
    for (const tool of server.autoModeAllow ?? []) {
      onAuto.add(`mcp_${server.name}_${tool}`)
      serverAuto.add(tool)
    }
  }
  return { always, onAuto, byServer, onAutoByServer, hasOwnService }
}

/**
 * A call of Sarto's gateway as the call of the tool it runs, so it asks, shows and is held as a
 * direct call of that tool is. agy 1.5.14 repeats the name and input on every update of a call. A
 * call without `arguments`, which only describes a tool, stays the gateway's.
 */
export function throughGateway<T extends acp.ToolCallUpdate>(update: T): T {
  const origin = agyMcpOrigin(update)
  if (origin !== null) {
    if (origin.server !== SERVICE_NAME || origin.tool !== GATEWAY_TOOL) return update
  } else if (toolName(update) !== GATEWAY_NAME) {
    return update
  }
  const input = toolInput(update)
  const tool = nonEmptyString(input?.tool)
  const args = parseObjectArgument(input?.arguments)
  if (!tool || !args) return update
  const server = nonEmptyString(input?.server) ?? SERVICE_NAME
  const name = `mcp_${server}_${tool}`
  const summary = input!.toolSummary
  const rawInput =
    typeof summary === 'string' && !('toolSummary' in args)
      ? { ...args, toolSummary: summary }
      : args
  return withAgyMcpOrigin(
    {
      ...update,
      name,
      title: `Run ${name}`,
      rawInput,
      ...('args' in update ? { args: rawInput } : {}),
    },
    { server, tool },
  )
}

function unwrapLazyWrapper<T extends acp.ToolCallUpdate>(update: T, scope?: TurnScope): T | null {
  const input = toolInput(update)
  const server =
    nonEmptyString(input?.ServerName) ??
    nonEmptyString(input?.serverName) ??
    nonEmptyString(input?.server_name)
  const tool =
    nonEmptyString(input?.ToolName) ??
    nonEmptyString(input?.toolName) ??
    nonEmptyString(input?.tool_name)
  if (!input || !server || !tool) return null
  const rawArgs = 'Arguments' in input ? input.Arguments : input.arguments
  const args = parseLazyArguments(rawArgs)
  if (!args) return null
  const name = `mcp_${server}_${tool}`
  const summary = input.toolSummary
  const rawInput =
    typeof summary === 'string' && !('toolSummary' in args)
      ? { ...args, toolSummary: summary }
      : args
  const unwrapped = withAgyMcpOrigin(
    {
      ...update,
      name,
      title: `Run ${name}`,
      rawInput,
      ...('args' in update ? { args: rawInput } : {}),
    },
    { server, tool },
  )
  const resolved = throughGateway(unwrapped)
  const resolvedName = toolName(resolved)
  const resolvedOrigin = agyMcpOrigin(resolved)
  if (scope && resolvedName && resolvedOrigin) {
    rememberUnwrapped(scope, update.toolCallId, {
      name: resolvedName,
      title: resolved.title ?? `Run ${resolvedName}`,
      origin: resolvedOrigin,
    })
  }
  return resolved
}

/**
 * Unwraps agy's lazy MCP wrapper (`call_mcp_tool`) and Sarto's gateway (`call_sarto_tool`),
 * attaching authoritative `AgyMcpOrigin` metadata and remembering unwrapped calls across frames
 * within `scope` so follow-up updates omitting `name` or `rawInput` retain their resolved identity.
 */
export function unwrapAgyMcpTool<T extends acp.ToolCallUpdate>(update: T, scope?: TurnScope): T {
  const currentName = toolName(update)
  if (currentName === null) {
    if (isLazyWrapperTitle(update.title)) {
      const unwrapped = unwrapLazyWrapper(update, scope)
      if (unwrapped) return unwrapped
    }
    const remembered = scope ? unwrappedCalls.get(scope)?.get(update.toolCallId) : undefined
    if (remembered) return restoreRemembered(update, remembered)
    const fallbackName = readAgyMetaToolName(update) ?? titleMcpName(update.title)
    const metaOrigin = readAgyMetaMcpOrigin(update)
    if (scope && !unwrappedCalls.get(scope)?.has(update.toolCallId)) {
      if (fallbackName && fallbackName.startsWith('mcp_')) {
        rememberUnwrapped(scope, update.toolCallId, {
          name: fallbackName,
          title: update.title ?? `Run ${fallbackName}`,
          origin: metaOrigin,
        })
      } else if (metaOrigin) {
        const synthesized = `mcp_${metaOrigin.server}_${metaOrigin.tool}`
        rememberUnwrapped(scope, update.toolCallId, {
          name: synthesized,
          title: update.title ?? `Run ${synthesized}`,
          origin: metaOrigin,
        })
      }
    }
    return update
  }
  if (currentName === LAZY_MCP_TOOL) {
    const unwrapped = unwrapLazyWrapper(update, scope)
    if (unwrapped) return unwrapped
    const remembered = scope ? unwrappedCalls.get(scope)?.get(update.toolCallId) : undefined
    if (remembered) return restoreRemembered(update, remembered)
    return update
  }
  const resolved = throughGateway(update)
  if (scope && resolved !== update) {
    const resolvedName = toolName(resolved)
    const resolvedOrigin = agyMcpOrigin(resolved)
    if (resolvedName && resolvedOrigin) {
      rememberUnwrapped(scope, update.toolCallId, {
        name: resolvedName,
        title: resolved.title ?? `Run ${resolvedName}`,
        origin: resolvedOrigin,
      })
    }
  }
  return resolved
}

/** Whether a call of the gateway only describes a tool, which runs nothing. */
function describesOnly(toolCall: acp.ToolCallUpdate): boolean {
  const origin = agyMcpOrigin(toolCall)
  if (origin !== null) {
    if (origin.server !== SERVICE_NAME || origin.tool !== GATEWAY_TOOL) return false
  } else if (toolName(toolCall) !== GATEWAY_NAME) {
    return false
  }
  const input = toolInput(toolCall)
  return typeof input?.tool === 'string' && input.arguments === undefined
}

/** Whether a `terminal_run` call in Auto mode runs a non-destructive command. */
function isSafeTerminalRun(toolCall: acp.ToolCallUpdate, shell: Shell): boolean {
  const command = toolInput(toolCall)?.command
  return typeof command === 'string' && command.trim() !== '' && !unsafeCommand(command, shell)
}

/**
 * The option that allows a call once for an agy MCP tool call:
 * - always allows tools in `allowed.always` and gateway schema lookups;
 * - in Auto mode, also allows reversible built-in tools in `allowed.onAuto` and safe `terminal_run`;
 * - returns null for destructive operations, desktop clicks/typing, and third-party MCP tools.
 */
export function agyAllowOnce(
  toolCall: acp.ToolCallUpdate,
  options: readonly acp.PermissionOption[],
  allowed: AgyAutoAllow | undefined,
  autoMode = false,
  shell: Shell = process.platform === 'win32' ? 'powershell' : 'posix',
): string | null {
  if (!allowed) return null
  const origin = agyMcpOrigin(toolCall)
  let allow: boolean
  if (origin !== null) {
    const lookup =
      describesOnly(toolCall) && allowed.byServer.get(SERVICE_NAME)?.has(GUIDE_TOOL) === true
    allow =
      lookup ||
      allowed.byServer.get(origin.server)?.has(origin.tool) === true ||
      (autoMode &&
        (allowed.onAutoByServer.get(origin.server)?.has(origin.tool) === true ||
          (origin.server === SERVICE_NAME &&
            origin.tool === 'terminal_run' &&
            allowed.hasOwnService &&
            isSafeTerminalRun(toolCall, shell))))
  } else {
    const name = toolName(toolCall)
    if (name === null) return null
    const lookup = describesOnly(toolCall) && allowed.always.has(`${OWN_PREFIX}${GUIDE_TOOL}`)
    allow =
      lookup ||
      allowed.always.has(name) ||
      (autoMode &&
        (allowed.onAuto.has(name) ||
          (name === TERMINAL_RUN_NAME &&
            allowed.hasOwnService &&
            isSafeTerminalRun(toolCall, shell))))
  }
  if (!allow) return null
  return options.find((option) => option.kind === 'allow_once')?.optionId ?? null
}

/**
 * What a finished command printed, the line that says how it ended, and its exit code, null for
 * one a signal ended; null for a result of another shape.
 */
function commandResult(
  text: string,
): { output: string; ending: string; exitCode: number | null } | null {
  const match = RESULT.exec(toLf(text))
  if (!match) return null
  const rest = toLf(text).slice(match[0].length)
  const output = rest.startsWith(OUTPUT)
    ? rest.slice(OUTPUT.length)
    : rest === NO_OUTPUT
      ? ''
      : null
  if (output === null) return null
  return {
    output: output.replace(/\n+$/, ''),
    ending: match[1]!,
    exitCode: match[2] === undefined ? null : Number(match[2]),
  }
}

/** The text of a command call's result, when it carries one. */
function resultText(update: acp.ToolCallUpdate): string | null {
  const block = update.content?.length === 1 ? update.content[0] : undefined
  return block?.type === 'content' && block.content.type === 'text' ? block.content.text : null
}

/** Extracts displayable text from a completed/failed MCP tool's `rawOutput` when `content` is empty. */
function mcpRawOutputText(rawOutput: unknown): string | null {
  if (typeof rawOutput === 'string') {
    return rawOutput.trim() !== '' ? rawOutput : null
  }
  const obj = record(rawOutput)
  if (!obj) return null
  if (Array.isArray(obj.content)) {
    const texts = obj.content
      .map((item) => {
        const block = record(item)
        return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
      })
      .filter((text) => text !== '')
    if (texts.length > 0) return texts.join('\n')
  }
  for (const key of ['text', 'output', 'result', 'error', 'message'] as const) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val
  }
  return null
}

/** The line that says how a finished command of agy's ended, such as its exit code; null for none. */
export function commandEnding(update: acp.ToolCallUpdate): string | null {
  const text = resultText(update)
  return text === null ? null : (commandResult(text)?.ending ?? null)
}

/** A command's call: its command line with what it says it does, and what it printed. */
function command(update: acp.ToolCallUpdate, line: string, summary: unknown): acp.ToolCallUpdate {
  const shaped: acp.ToolCallUpdate = {
    ...update,
    rawInput:
      typeof summary === 'string' ? { command: line, description: summary } : { command: line },
  }
  const text = resultText(update)
  const result = text === null ? null : commandResult(text)
  if (!result) return shaped
  shaped.content = result.output
    ? [{ type: 'content', content: { type: 'text', text: fenced(result.output) } }]
    : []
  // agy reports a command that exited non-zero as completed; Claude Code and Codex fail it.
  if (update.status === 'completed' && result.exitCode !== 0) shaped.status = 'failed'
  return shaped
}

/** An agy tool call in the shape the mapper reads every agent's. */
export function fromAgy<T extends acp.ToolCallUpdate>(
  update: T,
  knownServers?: readonly string[],
): T {
  const origin = agyMcpOrigin(update)
  const rawName = toolName(update) ?? readAgyMetaToolName(update)
  const mcp = resolveAgyMcpIdentity(update, knownServers)
  const isMcp =
    origin !== null ||
    mcp !== null ||
    rawName === LAZY_MCP_TOOL ||
    rawName?.startsWith('mcp_') === true ||
    (rawName === null && (isLazyWrapperTitle(update.title) || titleMcpName(update.title) !== null))
  const input = record(update.rawInput)
  if (!isMcp && origin === null && typeof input?.CommandLine === 'string') {
    return command(update, input.CommandLine, input.toolSummary) as T
  }
  // An ask is titled by its first question, as Claude Code's is, not "Run ask_question".
  if (toolName(update) === 'ask_question' && Array.isArray(input?.questions)) {
    const first = record(input.questions[0])?.question
    if (typeof first === 'string' && first !== '') return { ...update, title: first }
  }
  if (rawName !== null && MCP_RESOURCE_TOOLS.has(rawName) && update.kind === 'execute') {
    return { ...update, kind: 'other' }
  }
  if (isMcp) {
    let next: T = update
    if (mcp !== null) {
      const canonical = formatAgyMcpTitle(mcp.server, mcp.tool)
      if (next.title !== canonical) next = { ...next, title: canonical }
    } else if (
      rawName !== null &&
      rawName.startsWith('mcp_') &&
      (isWrapperOrEmptyTitle(next.title) ||
        next.title?.trim().toLowerCase() === `run ${rawName.toLowerCase()}`)
    ) {
      next = { ...next, title: rawName }
    }
    // MCP tool calls are never shell commands; avoid terminal icons and `Run {}` command cards.
    if (next.kind === 'execute') {
      next = { ...next, kind: 'other' }
    }
    if (
      (next.status === 'completed' || next.status === 'failed') &&
      (!next.content || next.content.length === 0) &&
      next.rawOutput != null
    ) {
      const text = mcpRawOutputText(next.rawOutput)
      if (text !== null) {
        next = {
          ...next,
          content: [{ type: 'content', content: { type: 'text', text } }],
        }
      }
    }
    if (origin !== null) {
      next = withAgyMcpOrigin(next, origin)
    } else if (mcp !== null) {
      next = withAgyMcpOrigin(next, mcp)
    }
    return next
  }
  return update
}

/**
 * agy's `edit_file` request with the whole file in place of the snippet it names: agy's request
 * carries its `Target` and `Replacement` as the diff, which shows with wrong line numbers and a
 * changed last line, while the finished call carries the whole file's. `read` gives the file's
 * text; a file that cannot be read, or has the target not exactly once, leaves the snippet.
 */
export async function inWholeFile<T extends acp.ToolCallUpdate>(
  update: T,
  read: (path: string) => Promise<string | null>,
): Promise<T> {
  if (toolName(update) !== 'edit_file') return update
  const input = record(update.rawInput)
  const { Path: file, Target: target, Replacement: replacement } = input ?? {}
  if (typeof file !== 'string' || typeof target !== 'string' || typeof replacement !== 'string') {
    return update
  }
  if (target === '') return update
  const text = await read(file)
  if (text === null) return update
  const at = text.indexOf(target)
  if (at < 0 || text.indexOf(target, at + 1) >= 0) return update
  const edited = text.slice(0, at) + replacement + text.slice(at + target.length)
  return { ...update, content: [{ type: 'diff', path: file, oldText: text, newText: edited }] }
}

/** Calls on agy's own files that show no row, per turn, for their updates that name no file. */
const ownFileCalls = new WeakMap<TurnScope, Set<string>>()

/**
 * Whether a call works only on files agy keeps for itself, which are agy's, not the project's: it
 * shows no row and changes nothing in the project. A call whose row the thread has keeps it.
 */
export function onAgyOwnFiles(update: acp.ToolCallUpdate, ctx: MapperContext): boolean {
  if (ctx.thread.byId[`t:${update.toolCallId}`]) return false
  let calls = ownFileCalls.get(ctx.scope)
  if (calls?.has(update.toolCallId)) return true
  const paths = (update.locations ?? []).map((location) => location.path.replace(/\\/g, '/'))
  if (paths.length === 0 || !paths.every((path) => OWN_FOLDER.test(path))) return false
  if (!calls) {
    calls = new Set()
    ownFileCalls.set(ctx.scope, calls)
  }
  calls.add(update.toolCallId)
  return true
}
