// agy's sub-agents as Sarto's. agy 1.5.15 starts one with `invoke_subagent`, whose call ends at once
// and says nothing of the child over ACP, even to a client that declares `subagents`; the turn that
// started it stays open until the child reports back with `send_message`. agy keeps each child in
// its conversation store under the parent's session id, with its run status. A `session/load` of a
// running child on the parent's own process streams the child's updates from then on and asks a
// question it waits on again, tied to the child's session; of a finished child, it replays it. So
// Sarto reads the store while a session's turn starts or messages sub-agents and while its children
// run, shows each child it finds as a sub-agent, and loads it in the parent's process.

import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { SessionTarget } from '../connection'
import { addEntry, toLf, type MapperOutput, type SubagentState } from '../session-updates'
import { compareVersions } from '../versions'
import { agyReadSubagentChildren } from './agy-sqlite-worker'

export const AGY_SUBAGENTS_VERSION = '1.5.15'

// Where a `session/load` names the session whose process runs the one it opens, as the session
// router reads it.
export const PARENT_SESSION_META = 'dev.sarto/parent-session'

/** Whether Sarto follows agy's sub-agents: a version they were measured on. */
export function followsSubagents(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_SUBAGENTS_VERSION) >= 0
}

/** A child agy keeps in its store. */
export interface AgyChild {
  id: string
  parentId: string
  /** agy's run status, such as `CASCADE_RUN_STATUS_RUNNING`. */
  status: string
  killed: boolean
  /** The type it was started as, such as `self` or `teamwork`. */
  agent: string
  title: string
}

/** The children of `parentIds` in agy's store, in the order agy started them. */
export type AgyStore = (parentIds: readonly string[]) => Promise<AgyChild[]>

// agy's tools that start, message or stop sub-agents, after which its store is read.
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'swarm',
  'run_workflow',
])
const RUNNING: ReadonlySet<string> = new Set([
  'CASCADE_RUN_STATUS_RUNNING',
  'CASCADE_RUN_STATUS_BUSY',
  'CASCADE_RUN_STATUS_CANCELING',
])
const IDLE = 'CASCADE_RUN_STATUS_IDLE'
/** The type agy gives a child started as a copy of its parent, which names nothing. */
const SELF = 'self'

/** How soon the store is read after such a call, and how often while the work runs. */
export const FIRST_READ_MS = 300
export const READ_MS = 1_000
/** Consecutive non-RUNNING SQLite polls required before marking a running subagent ended. */
export const NON_RUNNING_CONFIRM_POLLS = 2
/** Grace period after live ACP child activity during which a non-RUNNING SQLite read is deferred. */
export const CHILD_ACTIVITY_GRACE_MS = 2_000
/** Poll backoff ladder (ms) when consecutive reads show no state changes: 1s -> 2s -> 4s -> 6s. */
export const IDLE_BACKOFF_MS = [1_000, 2_000, 4_000, 6_000] as const
/** Poll backoff ladder (ms) on SQLITE_BUSY or read failures: 1s -> 2s -> 4s -> 8s. */
export const ERROR_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const
/** How far below a session a replay looks for children of children. */
const REPLAY_DEPTH = 4
const DESCRIPTION_LIMIT = 200

/** agy's conversation store, under the home folder (1.5.15). */
export function agyStoreFile(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
}

/**
 * Reads agy's store on a read-only worker connection, which takes agy's write-ahead log as it is
 * and never blocks the host's event loop or writes the database.
 */
export function agyStore(file = agyStoreFile()): AgyStore {
  return async (parentIds) => {
    if (parentIds.length === 0) return []
    return agyReadSubagentChildren(file, parentIds)
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function oneLine(value: string): string {
  const line = [...value.replace(/\s+/g, ' ').trim()]
  return line.length > DESCRIPTION_LIMIT
    ? `${line.slice(0, DESCRIPTION_LIMIT).join('').trimEnd()}…`
    : line.join('')
}

/** The name agy gives the tool beside a call, which ACP has no field for. */
function toolName(update: acp.SessionUpdate): string | null {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    return null
  }
  const name = (update as { name?: unknown }).name
  if (typeof name === 'string') return name
  return update.title?.startsWith('Run ') ? update.title.slice('Run '.length) : null
}

/**
 * Whether a live ACP `session/update` reflects active ongoing execution by a subagent (as opposed
 * to metadata refreshes, empty chunks, `swarm_wait`, or trailing tool completion updates).
 */
export function isActiveSubagentUpdate(update: acp.SessionUpdate): boolean {
  if (update.sessionUpdate === 'tool_call') {
    return toolName(update) !== 'swarm_wait'
  }
  if (update.sessionUpdate === 'tool_call_update') {
    if (toolName(update) === 'swarm_wait') return false
    return (
      update.status === undefined || update.status === 'pending' || update.status === 'in_progress'
    )
  }
  if (
    update.sessionUpdate === 'agent_thought_chunk' ||
    update.sessionUpdate === 'agent_message_chunk'
  ) {
    return update.content.type === 'text' ? update.content.text.trim() !== '' : true
  }
  return update.sessionUpdate === 'plan'
}

/** An `invoke_subagent` call: what the child is to do, which names and describes it. */
interface StartCall {
  toolCallId: string
  role: string | null
  prompt: string | null
  type: string | null
  /** The child it started, once the store showed one. */
  child: string | null
  failed?: boolean
}

interface Known {
  parentId: string
  running: boolean
  killed: boolean
  /** Opened in the process that runs it now. */
  loaded: boolean
  /**
   * True when the child was already running in an earlier process that exited or restarted:
   * SQLite may still show `CASCADE_RUN_STATUS_RUNNING` until agy rewrites it, so it must not be
   * resurrected unless explicitly messaged or revived by live updates.
   */
  staleRunning: boolean
  /** Consecutive SQLite polls that reported this running child as non-RUNNING or missing. */
  nonRunningStreak: number
  /** Timestamp of the most recent live non-replay ACP execution update observed for this child. */
  lastActivityAt: number
}

/** What the tracker needs of the connection. */
export interface SubagentHost {
  /** The thread of a session Sarto shows, or undefined. */
  target(sessionId: string): SessionTarget | undefined
  /** Whether Sarto's prompt in the session runs. */
  prompting(sessionId: string): boolean
  /** Whether the session is currently idle waiting on background work (open prompt in agy). */
  waitingBackground?(sessionId: string): boolean
  /** Whether the host already persisted this historical child session (even if unloaded). */
  hasStored?(childId: string, parentId: string): boolean
  /**
   * Opens a child in its parent's process, which replays it and streams it from then on; `quiet`
   * leaves out the replay, of a child whose thread Sarto has.
   */
  load(childId: string, parentId: string, quiet: boolean): Promise<void>
  /** The sub-agents under a session all stopped running. */
  settled(sessionId: string): void
  /** Called whenever a tracked child changes running/killed state. */
  childStateChanged?(parentId: string, childId: string): void
  /** Called whenever a tracked child transitions out of running. */
  childEnded?(parentId: string, childId: string): void
  log(level: 'info' | 'warn', message: string): void
}

/** Follows the sub-agents of one connection's agy sessions. */
export class AgySubagents {
  private readonly calls = new Map<string, StartCall[]>()
  private readonly known = new Map<string, Known>()
  /** Sessions whose running turn called one of the tools that start or message sub-agents. */
  private readonly watching = new Set<string>()
  /**
   * Root sessions whose post-restart SQLite baseline seed failed (e.g. SQLITE_BUSY); until a
   * subsequent read succeeds, pre-existing stored children reporting RUNNING are treated as stale
   * unless explicitly messaged via `send_message`.
   */
  private readonly pendingRestartSeeds = new Set<string>()
  /** Subagents explicitly messaged since the latest process restart. */
  private readonly messagedSinceRestart = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerDueAt = 0
  private reading = false
  private failed = false
  private stopped = false
  private idleStreak = 0
  private errorStreak = 0
  private fastProbeRequested = false
  /** Set during a tick when any running child deferred a non-RUNNING read awaiting confirmation. */
  private pendingConfirm = false

  constructor(
    private readonly store: AgyStore,
    private readonly host: SubagentHost,
  ) {}

  /**
   * Notes a session's update: live activity on a tracked child resets its confirmation streak and
   * revives prematurely ended children; a start of a sub-agent names and describes it, and in a
   * running turn the store is read soon; a replay's calls name the children the replay shows after.
   */
  noted(sessionId: string, update: acp.SessionUpdate, replaying: boolean): void {
    if (!replaying) {
      const selfKnown = this.known.get(sessionId)
      if (selfKnown && isActiveSubagentUpdate(update)) {
        selfKnown.nonRunningStreak = 0
        selfKnown.lastActivityAt = Date.now()
        if (!selfKnown.running && !selfKnown.killed && selfKnown.loaded) {
          this.reviveRunningChild(sessionId, selfKnown)
        }
      }
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const name = toolName(update)
    if (name === null || !SUBAGENT_TOOLS.has(name)) return
    if (name === 'invoke_subagent') this.noteStart(sessionId, update)
    if (!replaying && name === 'send_message') this.noteSendMessage(update)
    if (replaying || !this.host.prompting(sessionId)) return
    this.watching.add(sessionId)
    this.requestFastProbe()
  }

  private noteSendMessage(update: acp.ToolCallUpdate): void {
    const input = record(update.rawInput) ?? record((update as { args?: unknown }).args)
    const recipient = text(input?.Recipient)?.trim() ?? text(input?.recipient)?.trim()
    if (!recipient) return
    this.messagedSinceRestart.add(recipient)
    const known = this.known.get(recipient)
    if (known && !known.killed) {
      known.staleRunning = false
    }
  }

  private noteStart(sessionId: string, update: acp.ToolCallUpdate): void {
    const calls = this.calls.get(sessionId) ?? []
    if (!this.calls.has(sessionId)) this.calls.set(sessionId, calls)
    const input = record(update.rawInput) ?? record((update as { args?: unknown }).args)
    const existing = calls.find((call) => call.toolCallId === update.toolCallId)
    const call = existing ?? {
      toolCallId: update.toolCallId,
      role: null,
      prompt: null,
      type: null,
      child: null,
    }
    if (!existing) calls.push(call)
    call.role = text(input?.Role) ?? call.role
    call.prompt = text(input?.Prompt) ?? call.prompt
    call.type = text(input?.TypeName) ?? call.type
    if (update.status === 'failed') call.failed = true
    else if (update.status === 'completed' || update.status === 'in_progress') call.failed = false
  }

  /** The session's turn ended: the store is read once more for what it started late. */
  turnEnded(sessionId: string): void {
    if (this.watching.has(sessionId)) this.requestFastProbe()
  }

  /** Whether a sub-agent under the session runs. */
  running(sessionId: string): boolean {
    for (const [id, known] of this.known) {
      if (known.running && this.rootOf(id) === sessionId) return true
    }
    return false
  }

  /** Returns the tracked `{ running, killed }` state of `childId`, or null when unknown. */
  memberState(childId: string): { running: boolean; killed: boolean } | null {
    const known = this.known.get(childId)
    return known ? { running: known.running, killed: known.killed } : null
  }

  /** Returns the tracked parent ACP session id of `childId`, or null when unknown. */
  parentOf(childId: string): string | null {
    return this.known.get(childId)?.parentId ?? null
  }

  /** Whether `childId` is known to have been explicitly killed. */
  isKilled(childId: string): boolean {
    return this.known.get(childId)?.killed === true
  }

  /** Whether `sessionId` has invoked any subagent in memory. */
  hasInvoked(sessionId: string): boolean {
    if (this.calls.get(sessionId)?.some((call) => call.child !== null || !call.failed)) {
      return true
    }
    for (const [childId, known] of this.known) {
      if (known.parentId === sessionId || this.rootOf(childId) === sessionId) return true
    }
    return false
  }

  /** Whether `sessionId` has any tracked or persisted child subagents in agy's store. */
  async hasStoredChildren(sessionId: string): Promise<boolean> {
    if (this.hasInvoked(sessionId)) return true
    try {
      const rows = await this.store([sessionId])
      return rows.length > 0
    } catch {
      return false
    }
  }

  /**
   * Re-activates tracking and resumes polling when a live ACP stream update arrives for a known
   * subagent that was prematurely marked ended or unloaded.
   */
  reviveFromLiveUpdate(childId: string, parentId: string): void {
    if (this.stopped) return
    let known = this.known.get(childId)
    if (known?.killed) return
    if (!known) {
      known = {
        parentId,
        running: false,
        killed: false,
        loaded: true,
        staleRunning: false,
        nonRunningStreak: 0,
        lastActivityAt: 0,
      }
      this.known.set(childId, known)
    }
    known.loaded = true
    known.staleRunning = false
    known.nonRunningStreak = 0
    known.lastActivityAt = Date.now()
    if (!known.running) {
      this.reviveRunningChild(childId, known)
    } else if (!this.timer && !this.reading) {
      this.requestFastProbe()
    }
  }

  private reviveRunningChild(childId: string, known: Known): void {
    if (known.running || known.killed) return
    known.running = true
    known.staleRunning = false
    known.nonRunningStreak = 0
    this.host.target(known.parentId)?.apply(subagent(childId, { state: { kind: 'running' } }))
    this.host.childStateChanged?.(known.parentId, childId)
    this.requestFastProbe()
  }

  /**
   * After a session's replay: its children and theirs, as agy's store has them, each replayed in
   * the session's process. A child of an earlier process no longer runs.
   */
  async replay(sessionId: string): Promise<void> {
    let level = [sessionId]
    for (let depth = 0; depth < REPLAY_DEPTH && level.length > 0; depth++) {
      const rows = await this.read(level)
      if (!rows) return
      for (const row of rows) await this.see(row, true)
      level = rows.filter((row) => this.known.has(row.id)).map((row) => row.id)
    }
  }

  /**
   * The session's process started again: any children that were running in the previous process
   * stopped with it, are converged to cancelled, and marked stale so leftover RUNNING rows in
   * SQLite are not resurrected unless explicitly messaged.
   */
  restarted(sessionId: string): void {
    const root = this.rootOf(sessionId)
    const stoppedIds: Array<{ id: string; parentId: string }> = []
    for (const [id, known] of this.known) {
      if (this.rootOf(id) !== root) continue
      this.messagedSinceRestart.delete(id)
      known.loaded = false
      if (!known.running) continue
      known.running = false
      known.staleRunning = true
      known.nonRunningStreak = 0
      stoppedIds.push({ id, parentId: known.parentId })
    }
    for (const { id, parentId } of stoppedIds) {
      this.host.target(parentId)?.apply(subagent(id, { state: cancelledState() }))
      this.host.childStateChanged?.(parentId, id)
      this.host.childEnded?.(parentId, id)
    }
    if (stoppedIds.length > 0 && !this.running(root)) {
      this.host.settled(root)
    }
  }

  /**
   * Converges in-memory children and seeds pre-restart rows from agy's SQLite store so a fresh
   * `AgySubagents` instance after a process crash/reconnect never resurrects orphaned
   * `CASCADE_RUN_STATUS_RUNNING` rows from the dead process.
   */
  async reconcileRestarted(sessionId: string): Promise<void> {
    const root = this.rootOf(sessionId)
    this.restarted(root)
    if (this.stopped) return
    let level = [root]
    const visited = new Set<string>(level)
    for (let depth = 0; depth < REPLAY_DEPTH && level.length > 0; depth++) {
      const rows = await this.read(level)
      if (this.stopped) return
      if (rows === null) {
        this.pendingRestartSeeds.add(root)
        return
      }
      const nextLevel: string[] = []
      for (const row of rows) {
        if (!visited.has(row.id)) {
          visited.add(row.id)
          nextLevel.push(row.id)
        }
        this.seedPreRestartRow(row, root)
      }
      level = nextLevel
    }
    this.pendingRestartSeeds.delete(root)
  }

  private seedPreRestartRow(row: AgyChild, root: string): void {
    if (row.id === '' || row.id === row.parentId) return
    const existing = this.known.get(row.id)
    if (existing) {
      existing.loaded = false
      if (row.killed) {
        existing.killed = true
        existing.running = false
        existing.staleRunning = false
      } else if (!existing.running && RUNNING.has(row.status)) {
        existing.staleRunning = true
      }
      return
    }
    if (this.isAncestor(row.id, row.parentId)) return
    const killed = row.killed
    const staleRunning = !killed && RUNNING.has(row.status)
    const parent = this.host.target(row.parentId)
    const childTarget = this.host.target(row.id)
    const childSession = childTarget?.context().thread.session
    const stored = this.host.hasStored?.(row.id, row.parentId) === true
    const childNeedsConverge =
      childTarget !== undefined &&
      (childSession?.status === 'running' ||
        childSession?.status === 'awaiting_permission' ||
        (staleRunning && childSession?.subagent?.stopReason === null) ||
        hasOpenTargetEntries(childTarget))
    if (!staleRunning && !killed && !childNeedsConverge) return
    this.known.set(row.id, {
      parentId: row.parentId,
      running: false,
      killed,
      loaded: false,
      staleRunning,
      nonRunningStreak: 0,
      lastActivityAt: 0,
    })
    if (!parent) return
    if (!childNeedsConverge && !(staleRunning && !stored)) return
    parent.apply(subagent(row.id, { state: cancelledState() }))
    this.host.childStateChanged?.(row.parentId, row.id)
    this.host.childEnded?.(row.parentId, row.id)
    if (!this.running(root)) this.host.settled(root)
  }

  /** Forgets a session and what is below it, as it closes or before it is replayed again. */
  forget(sessionId: string, visited = new Set<string>()): void {
    if (visited.has(sessionId)) return
    visited.add(sessionId)
    this.calls.delete(sessionId)
    this.watching.delete(sessionId)
    this.pendingRestartSeeds.delete(sessionId)
    this.messagedSinceRestart.delete(sessionId)
    this.known.delete(sessionId)
    for (const [id, known] of [...this.known]) {
      if (known.parentId === sessionId) this.forget(id, visited)
    }
  }

  stop(options?: { converge?: boolean }): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.timerDueAt = 0
    this.watching.clear()
    this.pendingRestartSeeds.clear()
    this.messagedSinceRestart.clear()
    if (options?.converge !== true) return
    const stoppedIds: Array<{ id: string; parentId: string; root: string }> = []
    for (const [id, known] of this.known) {
      known.loaded = false
      if (!known.running) continue
      const root = this.rootOf(id)
      known.running = false
      known.staleRunning = true
      known.nonRunningStreak = 0
      stoppedIds.push({ id, parentId: known.parentId, root })
    }
    const affectedRoots = new Set<string>()
    for (const { id, parentId, root } of stoppedIds) {
      affectedRoots.add(root)
      this.host.target(parentId)?.apply(subagent(id, { state: cancelledState() }))
      this.host.childStateChanged?.(parentId, id)
      this.host.childEnded?.(parentId, id)
    }
    for (const root of affectedRoots) {
      if (!this.running(root)) this.host.settled(root)
    }
  }

  private rootOf(sessionId: string): string {
    const visited = new Set<string>()
    let id = sessionId
    while (!visited.has(id)) {
      visited.add(id)
      const known = this.known.get(id)
      if (!known) break
      id = known.parentId
    }
    return id
  }

  /** Whether `ancestor` already appears in `sessionId`'s parent chain. */
  private isAncestor(ancestor: string, sessionId: string): boolean {
    const visited = new Set<string>()
    let id = sessionId
    while (!visited.has(id)) {
      if (id === ancestor) return true
      visited.add(id)
      const known = this.known.get(id)
      if (!known) break
      id = known.parentId
    }
    return false
  }

  private requestFastProbe(): void {
    if (this.stopped) return
    this.idleStreak = 0
    if (this.reading) {
      this.fastProbeRequested = true
      return
    }
    this.schedule(FIRST_READ_MS)
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    const dueAt = Date.now() + ms
    if (this.timer) {
      if (dueAt >= this.timerDueAt) return
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerDueAt = 0
      void this.tick()
    }, ms)
    this.timer.unref?.()
  }

  /** The sessions whose children are read: those watched, around running children, or waiting background. */
  private parents(): string[] {
    const ids = new Set<string>()
    for (const id of this.watching) if (this.host.target(id)) ids.add(id)
    for (const [id, known] of this.known) {
      if (known.running) {
        if (this.host.target(known.parentId)) ids.add(known.parentId)
        if (this.host.target(id)) ids.add(id)
      } else if (
        !known.killed &&
        !known.staleRunning &&
        this.host.waitingBackground?.(this.rootOf(id)) === true &&
        this.host.target(known.parentId)
      ) {
        ids.add(known.parentId)
      }
    }
    return [...ids]
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    if (this.reading) {
      this.schedule(READ_MS)
      return
    }
    const parents = this.parents()
    if (parents.length === 0) {
      this.watching.clear()
      return
    }
    // A turn that ended before this read started everything it started by now.
    const ended = [...this.watching].filter((id) => !this.host.prompting(id))
    this.reading = true
    this.pendingConfirm = false
    let nextDelay: number
    try {
      const rows = await this.read(parents)
      if (rows !== null) {
        this.errorStreak = 0
        const seen = new Set(rows.map((row) => row.id))
        let changed = false
        let hasInitializing = false
        for (const row of rows) {
          if (
            !this.known.has(row.id) &&
            !row.killed &&
            !RUNNING.has(row.status) &&
            row.status !== IDLE
          ) {
            hasInitializing = true
          }
          if (await this.see(row, false)) changed = true
        }
        // After consecutive confirmations that a previously running child row is gone from the store,
        // settle its running state so mode switches are not blocked forever.
        const queried = new Set(parents)
        for (const parentId of parents) {
          this.pendingRestartSeeds.delete(this.rootOf(parentId))
        }
        const now = Date.now()
        for (const [id, known] of this.known) {
          if (!known.running || !queried.has(known.parentId) || seen.has(id)) continue
          if (!known.killed) {
            if (known.lastActivityAt > 0 && now - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS) {
              known.nonRunningStreak = 0
              this.pendingConfirm = true
              continue
            }
            known.nonRunningStreak += 1
            if (known.nonRunningStreak < NON_RUNNING_CONFIRM_POLLS) {
              this.pendingConfirm = true
              continue
            }
          }
          known.nonRunningStreak = 0
          known.running = false
          changed = true
          this.host.target(known.parentId)?.apply(subagent(id, { state: cancelledState() }))
          this.host.childStateChanged?.(known.parentId, id)
          this.host.childEnded?.(known.parentId, id)
          const root = this.rootOf(id)
          if (!this.running(root)) this.host.settled(root)
        }
        if (changed || hasInitializing || this.pendingConfirm) {
          nextDelay = IDLE_BACKOFF_MS[0]
          this.idleStreak = 1
        } else {
          const idx = Math.min(this.idleStreak, IDLE_BACKOFF_MS.length - 1)
          nextDelay = IDLE_BACKOFF_MS[idx]!
          this.idleStreak = Math.min(this.idleStreak + 1, IDLE_BACKOFF_MS.length - 1)
        }
      } else {
        const idx = Math.min(this.errorStreak, ERROR_BACKOFF_MS.length - 1)
        nextDelay = ERROR_BACKOFF_MS[idx]!
        this.errorStreak = Math.min(this.errorStreak + 1, ERROR_BACKOFF_MS.length - 1)
      }
    } finally {
      this.reading = false
    }
    for (const id of ended) if (!this.host.prompting(id)) this.watching.delete(id)
    if (this.fastProbeRequested) {
      this.fastProbeRequested = false
      if (this.parents().length > 0) this.schedule(FIRST_READ_MS)
    } else if (this.parents().length > 0) {
      this.schedule(nextDelay)
    }
  }

  private async read(parents: readonly string[]): Promise<AgyChild[] | null> {
    try {
      const rows = await this.store(parents)
      this.failed = false
      return rows
    } catch (error) {
      // Logged once while it keeps failing, since it is read again every second.
      if (!this.failed) {
        this.host.log('warn', `Could not read agy's sub-agents: ${(error as Error).message}`)
      }
      this.failed = true
      return null
    }
  }

  /** The `invoke_subagent` call that started a child: the first open one of its type, or any. */
  private startOf(row: AgyChild): StartCall | null {
    const open = (this.calls.get(row.parentId) ?? []).filter(
      (call) => call.child === null && !call.failed,
    )
    const call = open.find((item) => item.type === row.agent) ?? open[0] ?? null
    if (call) call.child = row.id
    return call
  }

  /** Shows a child the store has, or the change of its run since it was shown. */
  private async see(row: AgyChild, replay: boolean): Promise<boolean> {
    if (row.id === '' || row.id === row.parentId) return false
    const killed = row.killed
    const known = this.known.get(row.id)
    if (known) {
      if (known.staleRunning && !RUNNING.has(row.status)) {
        known.staleRunning = false
      }
      const running = !killed && !known.staleRunning && RUNNING.has(row.status)
      if (running) known.nonRunningStreak = 0
      const killedChanged = killed && !known.killed
      const runningChanged = known.running !== running
      // Clear running state for tracked subagents once they reach any non-empty terminal state or killed.
      if (!running && row.status === '' && !killed && !killedChanged) return false
      if ((!runningChanged && !killedChanged) || replay) return false
      if (runningChanged && !running && !killed && !known.staleRunning) {
        // Require consecutive non-RUNNING SQLite polls (and no recent live ACP activity) before
        // settling a running child, guarding against transient shared-SQLite clobbers.
        const now = Date.now()
        if (known.lastActivityAt > 0 && now - known.lastActivityAt < CHILD_ACTIVITY_GRACE_MS) {
          known.nonRunningStreak = 0
          this.pendingConfirm = true
          return false
        }
        known.nonRunningStreak += 1
        if (known.nonRunningStreak < NON_RUNNING_CONFIRM_POLLS) {
          this.pendingConfirm = true
          return false
        }
        known.nonRunningStreak = 0
      } else if (!running) {
        known.nonRunningStreak = 0
      }
      known.running = running
      if (killed) known.killed = true
      this.host
        .target(known.parentId)
        ?.apply(subagent(row.id, { state: running ? { kind: 'running' } : stopped(row) }))
      this.host.childStateChanged?.(known.parentId, row.id)
      if (running && !known.loaded) await this.open(row, known, true)
      if (!running) {
        this.host.childEnded?.(known.parentId, row.id)
        if (!this.running(this.rootOf(row.id))) this.host.settled(this.rootOf(row.id))
      }
      return true
    }
    const running = !killed && RUNNING.has(row.status)
    // A child agy has not given a status yet is read again.
    if (!running && row.status !== IDLE && !killed) return false
    if (this.isAncestor(row.id, row.parentId)) return false
    const parent = this.host.target(row.parentId)
    if (!parent) return false
    const stored = this.host.hasStored?.(row.id, row.parentId) === true
    const staleAfterRestart =
      !replay &&
      running &&
      stored &&
      this.pendingRestartSeeds.has(this.rootOf(row.parentId)) &&
      !this.messagedSinceRestart.has(row.id)
    const runs = running && !replay && !staleAfterRestart
    const liveTarget = this.host.target(row.id)
    const liveSession = liveTarget?.context().thread.session
    const needsLiveConverge =
      liveSession !== undefined &&
      (liveSession.status === 'running' ||
        liveSession.status === 'awaiting_permission' ||
        (staleAfterRestart &&
          (liveSession.subagent?.stopReason === null ||
            (liveTarget !== undefined && hasOpenTargetEntries(liveTarget)))))
    if (!runs && !replay && stored && !needsLiveConverge) {
      this.known.set(row.id, {
        parentId: row.parentId,
        running: false,
        killed,
        loaded: false,
        staleRunning: staleAfterRestart,
        nonRunningStreak: 0,
        lastActivityAt: 0,
      })
      return false
    }
    const call = staleAfterRestart ? null : this.startOf(row)
    const shown: Known = {
      parentId: row.parentId,
      running: runs,
      killed,
      loaded: false,
      staleRunning: (replay || staleAfterRestart) && running,
      nonRunningStreak: 0,
      lastActivityAt: 0,
    }
    this.known.set(row.id, shown)
    const agent = row.agent !== '' && row.agent !== SELF ? row.agent : null
    const title = call?.role ?? text(row.title) ?? agent
    // What is not known is left out, so a child Sarto shows from before keeps its name.
    parent.apply(
      subagent(row.id, {
        ...(title !== null ? { title } : {}),
        ...(call?.prompt ? { description: oneLine(call.prompt) } : {}),
        canCancel: false,
        // A child that ran in an earlier process stopped with it.
        state: runs ? { kind: 'running' } : stopped(row, (replay || staleAfterRestart) && running),
      }),
    )
    this.host.childStateChanged?.(row.parentId, row.id)
    if (!runs && staleAfterRestart) {
      this.host.childEnded?.(row.parentId, row.id)
    }
    const child = this.host.target(row.id)
    if (!child) return true
    // A child whose thread Sarto kept, as after its parent was let go, is not replayed into it.
    const kept = child.context().thread.order.length > 0
    if (call?.prompt && !kept) {
      child.apply(instruction(child, call.toolCallId, row.parentId, call.prompt))
    }
    await this.open(row, shown, kept)
    return true
  }

  private async open(row: AgyChild, known: Known, quiet: boolean): Promise<void> {
    if (!this.host.target(row.id)) return
    try {
      await this.host.load(row.id, row.parentId, quiet)
      known.loaded = true
    } catch (error) {
      this.host.log('warn', `Could not open agy's sub-agent ${row.id}: ${(error as Error).message}`)
    }
  }
}

function hasOpenTargetEntries(target: SessionTarget): boolean {
  const { order, byId } = target.context().thread
  for (const id of order) {
    const entry = byId[id]
    if (!entry) continue
    if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
      return true
    }
    if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) {
      return true
    }
  }
  return false
}

function cancelledState(): SubagentState {
  return { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null }
}

function subagent(
  sessionId: string,
  changes: {
    title?: string | null
    description?: string | null
    canCancel?: boolean
    state?: SubagentState
  },
): MapperOutput {
  return { patches: [], effects: [{ kind: 'subagent', sessionId, ...changes }] }
}

function stopped(row: AgyChild, cut = false): SubagentState {
  return {
    kind: 'idle',
    stopReason: row.killed || cut ? 'cancelled' : 'end_turn',
    error: null,
    tokens: null,
  }
}

/** What the parent asked the child to do, at the top of the child's thread. */
function instruction(
  child: SessionTarget,
  toolCallId: string,
  parentId: string,
  prompt: string,
): MapperOutput {
  const ctx = child.context()
  const out: MapperOutput = { patches: [], effects: [] }
  const id = `sm:${toolCallId}`
  if (ctx.thread.byId[id]) return out
  addEntry(ctx, out, {
    kind: 'session_message',
    id,
    senderId: ctx.sessionIdFor(parentId),
    content: [{ type: 'text', text: toLf(prompt) }],
  })
  return out
}
