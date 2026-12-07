// The stored form of a session's thread: what is kept beside the entries, where turns start,
// and the content refs that large images are moved out of.

import type { SessionOutputs } from '@shared/agent-host'
import type { ContextBreakdown } from '@shared/context'
import type { LastRequest } from '@shared/model-requests'
import type { OutputSpeed, SpeedReading, SpeedSample, SpeedTotals } from '@shared/output-speed'
import type { TurnCacheStep, TurnCacheTotals } from '@shared/prompt-cache'
import type {
  AgentId,
  ConfigOption,
  SessionUsage,
  SessionView,
  SlashCommand,
  SubagentInfo,
  ThreadEntry,
} from '@shared/thread'

/** A page reaches back at least this many entries, then on to the start of their turn... */
export const PAGE_ENTRIES = 60
/** ...unless that turn is longer than this, which is then cut. */
export const PAGE_LIMIT = 500
/**
 * Soft UTF-8 byte ceiling for the entries in one remote device page, well below the 32 MiB
 * channel limit (`MAX_MESSAGE`) so session metadata and older devices without `tool-digests`
 * never fail with `remote.answerTooLong`.
 */
export const REMOTE_PAGE_BYTES = 12 * 1024 * 1024
/** Soft UTF-8 byte ceiling for one entry read over a remote device channel (`sessions.entry`). */
export const REMOTE_ENTRY_BYTES = 24 * 1024 * 1024
/** Base64 media data longer than this is stored once per session as bytes of its own. */
export const INLINE_MEDIA_LIMIT = 32 * 1024

/** How a read gives an image the store keeps apart: by its hash, or with its bytes. */
export type ImageMode = 'refs' | 'inline'

/** Optional byte budget / worker-side digesting for a page or snapshot read. */
export interface PageBudget {
  /** Digest long tool outputs and inputs in the reader worker (sets `ThreadPage.digested`). */
  digest?: boolean
  /** Maximum UTF-8 JSON bytes for `entries`; older entries are cut with `older` updated. */
  maxBytes?: number
}

export interface ThreadHead {
  agentId: AgentId
  acpSessionId: string
}

/** The parts of a session's view that are shown before its agent connects. */
export type StoredSession = Pick<
  SessionView,
  'title' | 'config' | 'commands' | 'usage' | 'subagent'
> & {
  /** The last context breakdown read, so a closed session shows it without asking its agent. */
  context: ContextBreakdown | null
  /** The latest output speed readings, preserved across session releases and restarts. */
  speed?: OutputSpeed | null
  /** The latest completed main-thread request, preserved for cache hit rate and usage details. */
  lastRequest?: LastRequest | null
  /** Cumulative prompt cache totals for the latest turn, preserved across restarts. */
  turnCache?: TurnCacheTotals | null
}

export const EMPTY_SESSION: StoredSession = {
  title: null,
  config: [],
  commands: [],
  usage: null,
  subagent: null,
  context: null,
  speed: null,
  lastRequest: null,
  turnCache: null,
}

export function storedSession(
  view: SessionView,
  fallbackLastRequest: LastRequest | null = null,
  fallbackTurnCache: TurnCacheTotals | null = null,
): StoredSession {
  const { title, config, commands, usage, subagent } = view
  const inFlight =
    view.lastRequest !== null && view.lastRequest !== undefined && view.lastRequest.output === null
  // Never persist an in-flight request (`output === null`); keep the previous completed one instead.
  const lastRequest =
    view.lastRequest === null || view.lastRequest === undefined
      ? null
      : !inFlight
        ? view.lastRequest
        : fallbackLastRequest !== null && fallbackLastRequest.output !== null
          ? fallbackLastRequest
          : null
  const turnCache = inFlight ? (fallbackTurnCache ?? null) : (view.turnCache ?? null)
  return {
    title,
    // Pending switches only live in memory; strip them on save so reopened sessions stay clean.
    config: config.map((option) => {
      if (!option.pending) return option
      const copy = { ...option }
      delete copy.pending
      return copy
    }),
    commands,
    usage,
    subagent,
    context: view.context?.breakdown ?? null,
    speed: view.speed ?? null,
    lastRequest,
    turnCache,
  }
}

/** Whether a `session.update` changes what is stored of the session. */
export function changesStored(changes: Partial<SessionView>): boolean {
  const inFlightRequest = 'lastRequest' in changes && changes.lastRequest?.output === null
  return (
    'title' in changes ||
    'config' in changes ||
    'commands' in changes ||
    'usage' in changes ||
    'subagent' in changes ||
    'speed' in changes ||
    // An in-flight request (`output === null`) and its provisional turnCache are not persisted until it finishes.
    ('turnCache' in changes && !inFlightRequest) ||
    ('lastRequest' in changes && !inFlightRequest) ||
    // A read that starts or fails keeps the breakdown it had.
    ('context' in changes && !changes.context?.loading && !changes.context?.error)
  )
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isOption = (value: unknown): value is ConfigOption =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  (value.type === 'select' || value.type === 'boolean') &&
  (typeof value.value === 'string' || typeof value.value === 'boolean')

const isCommand = (value: unknown): value is SlashCommand =>
  isRecord(value) && typeof value.name === 'string' && typeof value.description === 'string'

const isBreakdown = (value: unknown): value is ContextBreakdown =>
  isRecord(value) &&
  (value.model === null || typeof value.model === 'string') &&
  typeof value.used === 'number' &&
  typeof value.size === 'number' &&
  typeof value.observedAt === 'number' &&
  Array.isArray(value.categories) &&
  value.categories.every(
    (c) => isRecord(c) && typeof c.name === 'string' && typeof c.tokens === 'number',
  ) &&
  Array.isArray(value.lists) &&
  value.lists.every(
    (l) =>
      isRecord(l) &&
      typeof l.name === 'string' &&
      Array.isArray(l.items) &&
      l.items.every(
        (i) => isRecord(i) && typeof i.name === 'string' && typeof i.tokens === 'string',
      ),
  )

const isFiniteNonNeg = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isFinitePos = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const isNullableFiniteNonNeg = (value: unknown): value is number | null =>
  value === null || isFiniteNonNeg(value)

const isSpeedSample = (value: unknown): value is SpeedSample =>
  isRecord(value) &&
  isFinitePos(value.tokens) &&
  isFinitePos(value.ms) &&
  typeof value.approx === 'boolean' &&
  isNullableFiniteNonNeg(value.firstTokenMs)

const isSpeedReading = (value: unknown): value is SpeedReading =>
  isRecord(value) && isFiniteNonNeg(value.rate) && typeof value.approx === 'boolean'

const isSpeedTotals = (value: unknown): value is SpeedTotals =>
  isRecord(value) &&
  isFiniteNonNeg(value.tokens) &&
  isFinitePos(value.ms) &&
  isFinitePos(value.requests) &&
  Number.isSafeInteger(value.requests) &&
  isFiniteNonNeg(value.approx) &&
  Number.isSafeInteger(value.approx)

const isTurnSpeedTotals = (value: unknown): value is OutputSpeed['turn'] =>
  isRecord(value) &&
  (value.since === null || (typeof value.since === 'number' && Number.isFinite(value.since))) &&
  isSpeedTotals(value)

const isOutputSpeed = (value: unknown): value is OutputSpeed =>
  isRecord(value) &&
  isSpeedSample(value.last) &&
  Array.isArray(value.recent) &&
  value.recent.length > 0 &&
  value.recent.every(isSpeedReading) &&
  isTurnSpeedTotals(value.turn) &&
  isSpeedTotals(value.session)

const isCompletedLastRequest = (value: unknown): value is LastRequest =>
  isRecord(value) &&
  isFiniteNonNeg(value.at) &&
  isNullableFiniteNonNeg(value.input) &&
  isNullableFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite) &&
  isFiniteNonNeg(value.output) &&
  isNullableFiniteNonNeg(value.ms)

const isTurnCacheStep = (value: unknown): value is TurnCacheStep =>
  isRecord(value) &&
  isFiniteNonNeg(value.at) &&
  isFiniteNonNeg(value.input) &&
  isFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite)

const isTurnCacheTotals = (value: unknown): value is TurnCacheTotals =>
  isRecord(value) &&
  (value.since === null || (typeof value.since === 'number' && Number.isFinite(value.since))) &&
  isFiniteNonNeg(value.at) &&
  isFiniteNonNeg(value.input) &&
  isFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite) &&
  isFinitePos(value.requests) &&
  Number.isSafeInteger(value.requests) &&
  (value.lastStep === undefined || isTurnCacheStep(value.lastStep))

export function parseStoredSession(value: unknown): StoredSession | null {
  if (
    !isRecord(value) ||
    !(value.title === null || typeof value.title === 'string') ||
    !Array.isArray(value.config) ||
    !value.config.every(isOption) ||
    !Array.isArray(value.commands) ||
    !value.commands.every(isCommand) ||
    !(value.usage === null || isRecord(value.usage)) ||
    !(value.subagent === null || isRecord(value.subagent))
  ) {
    return null
  }
  return {
    title: value.title,
    config: value.config,
    commands: value.commands,
    usage: value.usage as SessionUsage | null,
    subagent: value.subagent as SubagentInfo | null,
    // Absent from sessions stored before it was kept; only a cache, so a damaged one is dropped.
    context: isBreakdown(value.context) ? value.context : null,
    // Absent from sessions stored before metrics were kept; damaged or in-flight ones are dropped.
    speed: isOutputSpeed(value.speed) ? value.speed : null,
    lastRequest: isCompletedLastRequest(value.lastRequest) ? value.lastRequest : null,
    turnCache: isTurnCacheTotals(value.turnCache) ? value.turnCache : null,
  }
}

export interface PositionedEntry {
  /** Arrival order in the thread, from 0; the cursor pages are read by. */
  pos: number
  entry: ThreadEntry
}

export interface ThreadWrite {
  head: ThreadHead
  /** Kept as it was when absent. */
  session?: StoredSession
  /** New and changed entries. A changed one must keep its position; a new one takes `pos`. */
  entries: PositionedEntry[]
  /** Drops everything stored for the session first, as after a replay from the agent. */
  replace?: boolean
  /** An edit from a message: the entries from this position on leave the thread first. */
  cut?: number
  /**
   * The entries an edit set aside, written whole; empty once they come back or go for good, when
   * the bytes only they named go too.
   */
  setAside?: PositionedEntry[]
  /** The bytes of attachments the entries name by hash: a sent image or pasted text. */
  blobs?: StoredBlob[]
}

export interface StoredBlob {
  hash: string
  mime: string
  data: Uint8Array
}

export interface ThreadPage {
  head: ThreadHead
  session: StoredSession
  entries: ThreadEntry[]
  /** The position of the first entry, or the bound the page was read below when it is empty. */
  from: number
  /** The cursor for the page before this one, or null when the page starts the thread. */
  older: number | null
  /** The latest plan when it lies before the page, for the plan in the top bar. */
  plan: Extract<ThreadEntry, { kind: 'plan' }> | null
  /** Set when entries were already digested in the reader worker, so the host can skip re-traversing. */
  digested?: true
}

export interface StoredEntry {
  head: ThreadHead
  entry: ThreadEntry
}

export interface OutlineRow {
  pos: number
  entryId: string
  /** As `outlineText` reads it. */
  text: string
  title: string | null
}

export interface StoredOutline {
  head: ThreadHead
  session: StoredSession
  entries: OutlineRow[]
}

export interface StoredOutputs {
  head: ThreadHead
  outputs: SessionOutputs
}

export interface StoredThread {
  head: ThreadHead
  session: StoredSession
  entries: PositionedEntry[]
  /** What an edit from a message set aside, until the next send. */
  setAside: PositionedEntry[]
}

/**
 * An entry as it stands with no agent attached to finish it: nothing streams, an unfinished tool
 * call or compaction was cut off, and a permission request has no one to answer it.
 */
export function settled(entry: ThreadEntry): ThreadEntry {
  switch (entry.kind) {
    case 'agent':
    case 'thought':
      return entry.streaming ? { ...entry, streaming: false } : entry
    case 'compaction':
      return entry.status === 'in_progress' ? { ...entry, status: 'cancelled' } : entry
    case 'browser_origin':
    case 'device_access':
    case 'surface_access':
      // A request still waiting went unanswered: its page is gone with the session.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'computer_app':
      // A request still waiting went unanswered: the call that asked ended with the session.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'project_mcp':
      // A notice asks nothing, so it never goes unanswered.
      if (entry.notice) return entry
      // A card still waiting went unanswered: the session's next start asks again.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'project_hooks':
      // A card still waiting went unanswered: the session's next start asks again.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'computer_setup':
      // A setup still waiting went unfinished: the call that asked ended with the session.
      return entry.outcome === null ? { ...entry, outcome: 'timeout' } : entry
    case 'control_ask':
      // A step still waiting ended with the turn that asked for it.
      return entry.outcome === null ? { ...entry, outcome: 'ended' } : entry
    case 'settings_change':
      // A card still waiting ended with the turn that asked, and changed nothing.
      return entry.outcome === null ? { ...entry, outcome: { kind: 'ended' } } : entry
    case 'tool': {
      const open = entry.status === 'pending' || entry.status === 'in_progress'
      if (!open && entry.permission === null) return entry
      return {
        ...entry,
        ...(open ? { status: 'cancelled' as const } : {}),
        ...(entry.permission ? { permission: null, permissionResult: 'withdrawn' as const } : {}),
      }
    }
    default:
      return entry
  }
}

/**
 * Tool entries stored with the artifact link of #156 become the tool entry without it and, for a
 * write, an artifact entry right after it; null when there is none.
 */
export function splitLinks(entries: readonly ThreadEntry[]): ThreadEntry[] | null {
  let out: ThreadEntry[] | null = null
  entries.forEach((entry, i) => {
    const link = entry.kind === 'tool' ? (entry as { artifact?: unknown }).artifact : undefined
    if (link === undefined) {
      out?.push(entry)
      return
    }
    out ??= entries.slice(0, i)
    const tool = { ...entry }
    delete (tool as { artifact?: unknown }).artifact
    out.push(tool)
    if (isRecord(link) && typeof link.id === 'string' && typeof link.title === 'string') {
      const { action, version } = link
      if (
        action === 'create' ||
        action === 'update' ||
        action === 'restore' ||
        action === 'delete'
      ) {
        out.push({
          kind: 'artifact',
          id: `a:${entry.id}`,
          artifactId: link.id,
          title: link.title,
          action,
          version: typeof version === 'number' && action !== 'delete' ? version : null,
          writes: 1,
          after: entry.id,
        })
      }
    }
  })
  return out
}

/** Whether `entry` starts a turn: a prompt of its own, or whatever follows the end of one. */
export function opensTurn(entry: ThreadEntry, previous: { kind: string } | null): boolean {
  if (entry.kind === 'user') return entry.steered !== true
  return previous?.kind === 'turn_end'
}

/**
 * The turn of an entry at `pos`, named by the position of the entry that opened it, so a page
 * that starts at a turn is one range of positions. `previous` is the entry stored just before.
 */
export function turnOf(
  entry: ThreadEntry,
  pos: number,
  previous: { kind: string; turn: number } | null,
): number {
  return previous === null || opensTurn(entry, previous) ? pos : previous.turn
}

/**
 * The index the page ending before index `end` of a thread in memory starts at, by the rules the
 * database pages by: back at least PAGE_ENTRIES entries to the start of their turn, at most
 * PAGE_LIMIT entries in all.
 */
export function pageStart(
  order: readonly string[],
  byId: Readonly<Record<string, ThreadEntry>>,
  end: number,
): number {
  let start = Math.max(0, end - PAGE_ENTRIES)
  while (start > 0 && !opensTurn(byId[order[start]!]!, byId[order[start - 1]!]!)) start--
  return Math.max(start, end - PAGE_LIMIT)
}

type Json = Record<string, unknown>

function mapList(list: unknown, map: (item: Json) => Json): unknown {
  if (!Array.isArray(list)) return list
  let changed = false
  const out = list.map((item: unknown) => {
    if (!isRecord(item)) return item
    const next = map(item)
    if (next !== item) changed = true
    return next
  })
  return changed ? out : list
}

const mapContent = (map: (ref: Json) => Json) => (item: Json) => {
  if (item.type !== 'ref' || !isRecord(item.ref)) return item
  const ref = map(item.ref)
  return ref === item.ref ? item : { ...item, ref }
}

/**
 * The hashes of the bytes the entries name in the thread store: their sent attachments', and the
 * images they hold as references.
 */
export function storedBlobs(entries: readonly ThreadEntry[]): Set<string> {
  const hashes = new Set<string>()
  for (const entry of entries) {
    const content =
      entry.kind === 'user' || entry.kind === 'session_message' ? entry.content : undefined
    for (const item of content ?? []) {
      if (item.type === 'ref' && item.ref.kind === 'attachment' && item.ref.attachment.blob) {
        hashes.add(item.ref.attachment.blob)
      }
    }
  }
  for (const hash of imageBlobs(entries)) hashes.add(hash)
  return hashes
}

/** The hashes of the images the entries hold as references to the thread store. */
export function imageBlobs(entries: readonly ThreadEntry[]): Set<string> {
  const hashes = new Set<string>()
  for (const entry of entries) {
    mapRefs(entry as unknown as Json, (ref) => {
      if (ref.kind === 'image' && typeof ref.blob === 'string') hashes.add(ref.blob)
      return ref
    })
  }
  return hashes
}

/**
 * The entry with the bytes of each image it holds as a reference, as base64 by hash, for a client
 * that reads only bytes; an image whose bytes are gone becomes one that cannot show.
 */
export function withImageBytes(
  entry: ThreadEntry,
  bytes: ReadonlyMap<string, string | null>,
): ThreadEntry {
  return mapRefs(entry as unknown as Json, (ref) => {
    if (ref.kind !== 'image' || typeof ref.blob !== 'string') return ref
    const data = bytes.get(ref.blob)
    return data
      ? { kind: 'image', mimeType: ref.mimeType, data }
      : { kind: 'unsupported', label: String(ref.mimeType) }
  }) as unknown as ThreadEntry
}

/**
 * Passes every content ref of an entry through `map`: the content of prompts, session messages
 * and tool calls, and an agent message's attachments. Parts `map` leaves alone are shared.
 */
export function mapRefs(entry: Json, map: (ref: Json) => Json): Json {
  const key =
    entry.kind === 'agent'
      ? 'attachments'
      : entry.kind === 'user' || entry.kind === 'session_message' || entry.kind === 'tool'
        ? 'content'
        : null
  if (key === null) return entry
  const list =
    key === 'attachments' ? mapList(entry[key], map) : mapList(entry[key], mapContent(map))
  return list === entry[key] ? entry : { ...entry, [key]: list }
}
