// The host's JSON files: versioned, migrated at load, written atomically and debounced.

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  isPinnedSessionSortMode,
  isSessionSortMode,
  MAX_PINNED_PROJECT_KEY_CHARS,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ID_CHARS,
  MAX_SESSION_ORDER,
  PROJECT_DEFAULT_MODEL_CHARS,
  type AgentAccount,
  type AgentUpdate,
  type LastTurn,
  type PinnedSessionSortMode,
  type PlanLimit,
  type ProjectDefaultModel,
  type SessionSortMode,
  type VersionMoveReason,
} from '@shared/agent-host'
import { isStoredAgentId } from '@shared/agents'
import { isBotSessionRef, type BotSessionRef } from '@shared/bots'
import { GITHUB_PULL_REQUEST_URL, type ProjectWorktreeSettings } from '@shared/git'
import type { ModelHostRef } from '@shared/remote-claude'
import {
  isAgentId,
  isQueuedComments,
  isUserContent,
  parseFromSession,
  type AgentId,
  type PromptCache,
  type QueuedPrompt,
  type UserContent,
} from '@shared/thread'
import type { AgentInit, RewindPoint } from './connection'
import type { StorageWriteOutcome } from './disk-full'
import { isVersion } from './versions'

export type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void

/** Upgrades data of version `n` to version `n + 1`. Pure, so it can be unit-tested. */
export type Migration = (data: Record<string, unknown>) => Record<string, unknown>

export type MigrationResult =
  | { kind: 'ok'; data: Record<string, unknown>; from: number }
  | { kind: 'newer'; version: number }
  | { kind: 'invalid'; reason: string }

/** Runs the migrations from the file's version up to `current`. */
export function migrate(
  raw: unknown,
  current: number,
  migrations: Readonly<Record<number, Migration>>,
): MigrationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'invalid', reason: 'not a JSON object' }
  }
  const version = (raw as { version?: unknown }).version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { kind: 'invalid', reason: 'missing or invalid version' }
  }
  if (version > current) return { kind: 'newer', version }
  let data = raw as Record<string, unknown>
  for (let v = version; v < current; v++) {
    const step = migrations[v]
    if (!step) return { kind: 'invalid', reason: `no migration from version ${v}` }
    data = { ...step(data), version: v + 1 }
  }
  return { kind: 'ok', data, from: version }
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY'])

interface StorageWriteObserver {
  root: string
  listener: (outcome: StorageWriteOutcome) => void
}

const storageWriteObservers = new Set<StorageWriteObserver>()

function isWithinRoot(file: string, root: string): boolean {
  const rel = path.relative(root, path.resolve(file))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Hears how each write of a state file under `rootDir`, a host's data folder, ended; returns the
 * call that stops it. Kept per folder, so hosts that run side by side in tests never cross.
 */
export function observeStorageWrites(
  rootDir: string,
  listener: (outcome: StorageWriteOutcome) => void,
): () => void {
  const observer: StorageWriteObserver = { root: path.resolve(rootDir), listener }
  storageWriteObservers.add(observer)
  return () => {
    storageWriteObservers.delete(observer)
  }
}

/** Tells the observers of the file's folder how a write of the file ended. */
export function notifyStorageWrite(file: string, ok: boolean, error?: unknown): void {
  if (storageWriteObservers.size === 0) return
  const outcome: StorageWriteOutcome = ok ? { file, ok: true } : { file, ok: false, error }
  for (const observer of [...storageWriteObservers]) {
    if (isWithinRoot(file, observer.root)) observer.listener(outcome)
  }
}

/** Writes to `<file>.tmp`, flushes it to disk and renames it over the file. */
export async function writeFileAtomic(file: string, contents: string): Promise<void> {
  const tmp = `${file}.tmp`
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const handle = await open(tmp, 'w')
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    notifyStorageWrite(file, false, error)
    throw error
  }
  // On Windows a scanner or indexer can hold the target open for a moment.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file)
      notifyStorageWrite(file, true)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 4 || !RETRYABLE.has(code)) {
        await rm(tmp, { force: true }).catch(() => {})
        notifyStorageWrite(file, false, error)
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}

export type LoadStatus = 'missing' | 'ok' | 'migrated' | 'corrupt' | 'newer'

export interface JsonFileOptions<T> {
  file: string
  version: number
  migrations: Readonly<Record<number, Migration>>
  /** Returns the parsed data, or an error message when the data is not valid. */
  parse(data: Record<string, unknown>): T | string
  empty(): T
  log: LogFn
  debounceMs?: number
  /** Written without indentation, for a large file that is rewritten often. */
  compact?: boolean
  /** What is written for the data, when the file keeps it in another shape than `parse` gives. */
  serialize?(data: T): unknown
  /** Returns complete JSON text directly (skipping `JSON.stringify`) for incremental serialization; a trailing newline is still appended. */
  serializeRaw?(data: T): string
  /** The first wait before a failed write is tried again; each failure after it doubles it. */
  retryMs?: number
  now?: () => number
  /** Takes the place of `writeFileAtomic`, for tests that make writes fail, as with ENOSPC. */
  writeFile?: (file: string, contents: string) => Promise<void>
  /** Hears how each write ended: on disk or failed. */
  onWrite?: (outcome: StorageWriteOutcome) => void
}

/** The longest a failed write waits before it is tried again. */
const MAX_RETRY_MS = 60_000

/** The file name a corrupt file is moved to, safe on every platform. */
export function corruptName(file: string, at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-')
  return `${file}.corrupt-${stamp}.json`
}

export interface JsonFileSaveOptions {
  /** Custom debounce delay in milliseconds for this save; falls back to `options.debounceMs`. */
  delayMs?: number
}

export class JsonFile<T> {
  private pending: T | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Scheduled fire timestamp for the active debounce timer, so a shorter delay can pull it forward. */
  private timerDueAt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Writes that failed in a row. */
  private failures = 0
  /** The writes in turn; each settles to whether it reached the disk. */
  private writing: Promise<boolean> = Promise.resolve(true)
  private readonly writeListeners = new Set<(outcome: StorageWriteOutcome) => void>()
  /** Dynamically injected raw JSON serializer; takes precedence over `options.serializeRaw`. */
  private serializeRawFn?: (data: T) => string
  /** A file from a newer version of the app is never overwritten. */
  readOnly = false
  status: LoadStatus = 'missing'
  backupPath: string | null = null

  constructor(private readonly options: JsonFileOptions<T>) {
    if (options.onWrite) this.writeListeners.add(options.onWrite)
  }

  get file(): string {
    return this.options.file
  }

  /** Dynamically sets or clears the raw JSON serializer callback for incremental serialization caches. */
  setSerializeRaw(fn: ((data: T) => string) | undefined): void {
    this.serializeRawFn = fn
  }

  /** Hears how each write of this file ends; returns the call that stops it. */
  onWrite(listener: (outcome: StorageWriteOutcome) => void): () => void {
    this.writeListeners.add(listener)
    return () => {
      this.writeListeners.delete(listener)
    }
  }

  private emitWrite(outcome: StorageWriteOutcome): void {
    for (const listener of [...this.writeListeners]) listener(outcome)
  }

  async load(): Promise<T> {
    const { file, log } = this.options
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.status = 'missing'
        return this.options.empty()
      }
      throw error
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return this.recover('it is not valid JSON')
    }
    const migrated = migrate(raw, this.options.version, this.options.migrations)
    if (migrated.kind === 'newer') {
      this.readOnly = true
      this.status = 'newer'
      log(
        'warn',
        `${path.basename(file)} has version ${migrated.version}, newer than this app understands (${this.options.version}); it is left untouched and changes are not saved this run`,
      )
      return this.options.empty()
    }
    if (migrated.kind === 'invalid') return this.recover(migrated.reason)
    const parsed = this.options.parse(migrated.data)
    if (typeof parsed === 'string') return this.recover(parsed)
    this.status = migrated.from === this.options.version ? 'ok' : 'migrated'
    if (this.status === 'migrated') {
      log('info', `Migrated ${path.basename(file)} from version ${migrated.from}`)
      this.save(parsed)
    }
    return parsed
  }

  private async recover(reason: string): Promise<T> {
    const { file, log } = this.options
    const backup = corruptName(file, (this.options.now ?? Date.now)())
    await rename(file, backup)
    this.status = 'corrupt'
    this.backupPath = backup
    log(
      'error',
      `${path.basename(file)} could not be read (${reason}); it was moved to ${path.basename(backup)} and Sarto started from an empty state`,
    )
    return this.options.empty()
  }

  /**
   * Schedules a write; changes within the debounce window share one write.
   * Supports tiered debounce delays via `options.delayMs`: a shorter delay pulls a longer pending
   * timer forward, while a longer delay never postpones an earlier timer.
   */
  save(data: T, options?: JsonFileSaveOptions): void {
    if (this.readOnly) return
    this.pending = data
    const delay = Math.max(0, options?.delayMs ?? this.options.debounceMs ?? 500)
    const dueAt = Date.now() + delay
    if (this.timer !== null) {
      if (dueAt >= this.timerDueAt) return
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerDueAt = 0
      void this.writePending()
    }, delay)
  }

  private writePending(): Promise<boolean> {
    const data = this.pending
    if (data === null) return this.writing
    this.pending = null
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const { serialize, compact } = this.options
    const serializeRaw = this.serializeRawFn ?? this.options.serializeRaw
    const json = serializeRaw
      ? serializeRaw(data)
      : JSON.stringify(serialize ? serialize(data) : data, null, compact ? undefined : 2)
    const contents = `${json}\n`
    const writer = this.options.writeFile ?? writeFileAtomic
    // `writeFileAtomic` tells the folder's observers itself; another writer does not.
    const customWriter = this.options.writeFile !== undefined
    this.writing = this.writing
      .then(() => writer(this.options.file, contents))
      .then(
        () => {
          this.failures = 0
          if (customWriter) notifyStorageWrite(this.options.file, true)
          this.emitWrite({ file: this.options.file, ok: true })
          return true
        },
        (error: unknown) => {
          this.options.log(
            'error',
            `Could not write ${this.options.file}: ${(error as Error).message}`,
          )
          if (customWriter) notifyStorageWrite(this.options.file, false, error)
          this.emitWrite({ file: this.options.file, ok: false, error })
          // Kept for the next try, unless a later save has replaced it.
          this.pending ??= data
          this.retryLater()
          return false
        },
      )
    return this.writing
  }

  private retryLater(): void {
    if (this.timer || this.retryTimer) return
    const delay = Math.min((this.options.retryMs ?? 5_000) * 2 ** this.failures, MAX_RETRY_MS)
    this.failures++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.writePending()
    }, delay)
    this.retryTimer.unref?.()
  }

  /** Writes what is pending now, and waits for writes in flight. */
  async flush(): Promise<void> {
    await this.flushWritten()
  }

  /** `flush`, resolving to whether the last write reached the disk. */
  flushWritten(): Promise<boolean> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
      this.timerDueAt = 0
    }
    return this.writePending()
  }
}

// The files and their validators.

export interface ProjectRecord {
  path: string
  name: string
  addedAt: number
  lastOpenedAt: number
  pinnedAt?: number
  order?: number // its place once the user moved a project on this host; earlier ones come first
  sessionSort?: SessionSortMode
  sessionOrder?: string[]
  defaultModel?: ProjectDefaultModel
  worktree?: Partial<ProjectWorktreeSettings> // only what differs from the defaults
}

/**
 * The worktree Sarto made for a session. `removed`: Sarto removed the folder and kept the branch,
 * or removed both; a record that does not read keeps the session read-only as `branch`.
 */
export interface WorktreeRecord {
  path: string
  branch: string
  base: string
  baseOid: string
  removed?: 'worktree' | 'branch'
  pending?: true // its preparation has not finished, so a restart shows it as failed
}

export interface ProjectsFile {
  version: 1
  projects: ProjectRecord[]
  noProjectPinnedAt?: number // when the user pinned the No project group
  noProjectSessionSort?: SessionSortMode
  noProjectSessionOrder?: string[]
  pinnedSessionSort?: PinnedSessionSortMode
  pinnedSessionOrder?: string[]
  pinnedProjectOrder?: string[]
}

/** How many opened pull requests a session keeps; the oldest go first. */
export const MAX_SESSION_PULL_REQUESTS = 20

export interface SessionRecord {
  id: string
  agentId: AgentId
  acpSessionId: string
  projectPath: string
  title: string | null
  // absent: the cut first line (or none); 'given': set by an agent or a caller, which the titles
  // an agent writes do not replace
  titleSource?: 'agent' | 'written' | 'given'
  createdAt: number
  updatedAt: number
  lastViewedAt: number | null
  parentId: string | null
  origin: 'user' | 'subagent'
  description: string | null
  branch: string | null
  queue?: QueuedPrompt[] // prompts that were waiting when it was saved
  /** Other sessions' messages and reports waiting apart from the user's queue. */
  pendingInterSession?: QueuedPrompt[]
  ultracode?: boolean // legacy override, read only when migrating an old thread
  customTitle?: string // the user's own title, which wins over the agent's
  cache?: PromptCache // the main thread's prompt cache as its last turn left it, for the sidebar
  model?: string // the model option as its last turn left it, which an estimate of the cache needs
  /** Last known config option values (mode, model, effort, etc.), kept across wakes without a stored thread. */
  config?: Record<string, string | boolean>
  pinnedAt?: number // when the user pinned it, which orders the Pinned group
  archivedAt?: number // when the user archived it; off the sidebar while set
  /** Archived alone: the sub-sessions it left in the list, which restoring it puts back under it. */
  leftSubSessions?: string[]
  startedBy?: string // the session whose agent started it through start_session
  userWrote?: true // the user sent a session an agent started a message, which makes it theirs
  configDir?: string // the configuration folder picked for its agent when it was created
  pullRequests?: string[] // the pull requests it opened, oldest first, by their github.com URL
  /** The agents that had the session before its current one took over, oldest first. */
  earlier?: EarlierAgent[]
  /** A takeover whose first turn has not gone to its agent yet. */
  carry?: PendingCarry
  /** The worktree it works in; absent when it works in its project's folder. */
  worktree?: WorktreeRecord
  /** A worktree its agent made for a subagent, which Sarto shows and never removes. */
  agentWorktree?: { path: string; branch: string | null }
  /**
   * The agent's own session that got Sarto's guide and memory ahead of a prompt, for an agent that
   * takes them no other way; cleared when that session's context is compacted, so the next prompt
   * carries them.
   */
  memorySentTo?: string
  /**
   * The agent's own session whose creation carried Sarto's guide and memory in its system prompt,
   * which that session keeps: nothing of theirs goes ahead of its prompts.
   */
  systemPromptSentTo?: string
  /**
   * How its agent's own session last ran outside Sarto, as in a terminal: its first attach here
   * takes the same values, so the prompt cache that run left still matches; cleared once taken.
   */
  outside?: OutsideValues
  /**
   * The last message of its agent's own session that a program outside Sarto wrote and its thread
   * already holds, so a thread is rebuilt only when that program wrote more.
   */
  outsideTail?: string
  /**
   * Its agent's own session recorded its instructions outside Sarto, which it then keeps: Sarto's
   * guide and memory go ahead of its prompts instead.
   */
  instructionsAhead?: true
  /** How its last turn ended; cleared when a turn starts. */
  lastTurn?: LastTurn
  /** An edit from a message set the turns from it aside; its agent's session is cut at the next send. */
  rewound?: RewoundRecord
  /** The latest takeover's carry and the prompt it went with, for an edit from that prompt. */
  carried?: { entryId: string; carry: PendingCarry }
  /** The prompt Sarto's guide and memory last went ahead of, by its entry id. */
  memorySentAt?: string
  /** Its agent said the conversation cannot be cut, as for an older Codex thread. */
  noRewind?: true
  /** When set, this local session runs its Claude Code process on another same-account computer. */
  modelHost?: ModelHostRef
  /** When set, this session belongs to a Commander Bot (`main` chat or dispatched `work`). */
  bot?: BotSessionRef
}

/** An edit from a message, until the next send cuts the agent's own session or Put back undoes it. */
export interface RewoundRecord {
  /** The edited message, the first of the entries set aside. */
  entryId: string
  turns: number
  /** What the composer held before, which Put back gives back. */
  draft: UserContent[]
  /** The context in tokens before, which Put back restores. */
  used: number | null
  /** Where the agent's own session is cut. */
  point: RewindPoint
  /** The takeover's carry the edited prompt took, which goes again with the next one. */
  carry?: PendingCarry
  /** How the last turn set aside ended, which Put back restores. */
  lastTurn?: LastTurn
}

/** The values of the last request a session made outside Sarto, as its agent recorded them. */
export interface OutsideValues {
  /** The model id, with a context suffix such as `[1m]`. */
  model?: string
  effort?: string
  fast?: boolean
  mode?: string
}

/** What a session's new agent is to be given with its first turn, kept until that turn goes. */
export interface PendingCarry {
  /** The takeover entry; the conversation carried is the one before it. */
  entryId: string
  /** The first turn the agent has not seen: 1 for one that never had the session. */
  fromTurn: number
  summarize?: boolean
  /** The values chosen for it, set once its session opens. */
  values?: Record<string, string | boolean>
}

/** An agent that had a session before another took it over, and its own session for it. */
export interface EarlierAgent {
  agentId: AgentId
  /** Its own session id; empty once it no longer resumes, as in a fork. */
  acpSessionId: string
  configDir?: string
  /** The takeover entry that ended its turns, so it has seen every entry before it. */
  endedAt: string
}

export interface SessionsFile {
  version: 1
  sessions: SessionRecord[]
  emptySessionsRemovedAt?: number // when the one-time removal of sessions with no message ran
}

/**
 * What each agent last reported about its account and plan, shown until it reports again, and the
 * capabilities its last `initialize` gave with the version that gave them.
 */
export interface AgentsFile {
  version: 1
  /**
   * `apiKey`: Sarto handed the agent's harness an API key, which only it keeps. `signIn`: the
   * sign-in method the agent's last answer showed, for one that names it only that way.
   */
  agents: Partial<
    Record<
      AgentId,
      {
        account: AgentAccount | null
        limits: PlanLimit[]
        init?: RememberedInit
        apiKey?: true
        signIn?: string
      }
    >
  >
}

export interface RememberedInit {
  version: string
  capabilities: Partial<AgentInit['capabilities']>
}

/**
 * What the last update check found for each package agent: the newest adapter and the CLI it
 * carries. Whether that is an update follows from what is installed, so it is not stored. Beside
 * it, which version of Sarto's own install runs, and what moved it.
 */
export interface AgentUpdatesFile {
  version: 1
  /**
   * `attemptedAt`: when a check last ran, found or failed, null before any; `checkedAt` and
   * `latest`: the last one that found something, or null. Files written before `attemptedAt` take
   * `checkedAt` for it.
   */
  agents: Partial<
    Record<
      AgentId,
      {
        checkedAt: number | null
        attemptedAt: number | null
        latest: AgentUpdate | null
        /** The newest version of the user's own CLI on npm. */
        cli?: string
        /** The update whose notice the user dismissed, until a newer one is found. */
        skipped?: AgentUpdate
        /** The version of the user's CLI whose notice the user dismissed. */
        skippedCli?: string
        /** The version of Sarto's own install that last started and answered. */
        ran?: string
        /** With automatic updates off, the version the user last moved to. */
        stay?: string
        /** A new version that failed to start in place of the one before it, and why. */
        failed?: { version: string; reason: string }
        /**
         * The last move automatic updates made, when and why; `withdrawn` when it went to an older
         * version than the one it had. Files written before `reason` moved only for the Registry.
         */
        moved?: {
          from: string
          to: string
          at: number
          withdrawn: boolean
          reason?: VersionMoveReason
        }
      }
    >
  >
}

/**
 * Sarto's harness compatibility manifest as last read, in the envelope it came in, so it is
 * verified again before it is used; empty while none was.
 */
export interface HarnessManifestFile {
  version: 1
  /** When it was last read; 0 while none was. */
  readAt: number
  payload: string
  signature: string
}

/** The ACP Registry's listing as last read, cut to what Sarto reads, for a start offline. */
export interface RegistryListingFile {
  version: 1
  /** When it was read; 0 while none was. */
  readAt: number
  agents: unknown[]
}

/** Messages no session took, kept for a window to take back; `sessionId` is null for New session. */
export interface ReturnedFile {
  version: 1
  messages: { sessionId: string | null; content: UserContent[]; at: number }[]
}

/** Agent processes, and what they left behind, not yet seen gone; the next host stops them. */
export interface AgentProcessesFile {
  version: 1
  /** `seenAt`: when each was last known to run. */
  processes: { pid: number; startedAt: number; seenAt?: number }[]
}

/**
 * The user's answers about the MCP servers each folder declares itself, by the folder's path key:
 * by each server's content digest, whether it may start (`all`: every one, later ones too).
 * `named` holds answers an older version kept by server name, which the server of that name takes
 * over the next time it is seen.
 */
export interface ProjectMcpFile {
  version: 2
  folders: Record<string, ProjectMcpFolder>
}

export interface ProjectMcpFolder {
  all?: true
  servers: Record<string, boolean>
  named?: { use: string[]; skip: string[] }
}

/**
 * The user's answers about what each folder's own settings make an agent run or change (hooks,
 * plugins, commands, environment), by the folder's path key and then the harness: those settings,
 * by their digest (`use`, or `skip` to refuse them), every one, later ones too (`all`), or, as an
 * older version kept it, every one refused (`skip` without a digest).
 */
export interface ProjectHooksFile {
  version: 2
  folders: Record<string, Record<string, ProjectHooksAnswer>>
}

export type ProjectHooksAnswer =
  { decision: 'use' | 'skip'; digest: string } | { decision: 'all' | 'skip' }

export const PROJECTS_VERSION = 1
export const SESSIONS_VERSION = 1
export const AGENTS_VERSION = 1
export const RETURNED_VERSION = 1
export const PROJECT_MCP_VERSION = 2
export const PROJECT_HOOKS_VERSION = 2
export const AGENT_PROCESSES_VERSION = 1
export const AGENT_UPDATES_VERSION = 1
export const REGISTRY_LISTING_VERSION = 1
export const HARNESS_MANIFEST_VERSION = 1
// No older formats exist yet; each future version adds its step here, with a test.
export const PROJECTS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const SESSIONS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const AGENTS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const RETURNED_MIGRATIONS: Readonly<Record<number, Migration>> = {}
// Answers were kept by server name, which a repository could keep while changing the command.
export const PROJECT_MCP_MIGRATIONS: Readonly<Record<number, Migration>> = {
  1: (data) => {
    const folders: Record<string, unknown> = {}
    for (const [folder, value] of Object.entries(isRecord(data.folders) ? data.folders : {})) {
      if (!isRecord(value)) continue
      const names = (list: unknown) => (Array.isArray(list) ? list.filter(isString) : [])
      const use = names(value.use)
      const skip = names(value.skip)
      folders[folder] = {
        ...(value.all === true ? { all: true } : {}),
        servers: {},
        ...(use.length > 0 || skip.length > 0 ? { named: { use, skip } } : {}),
      }
    }
    return { folders }
  },
}
// Answers were Claude Code's alone; every harness now keeps its own under the folder.
export const PROJECT_HOOKS_MIGRATIONS: Readonly<Record<number, Migration>> = {
  1: (data) => {
    const folders: Record<string, unknown> = {}
    for (const [folder, value] of Object.entries(isRecord(data.folders) ? data.folders : {})) {
      folders[folder] = { 'claude-code': value }
    }
    return { folders }
  },
}
export const AGENT_PROCESSES_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const AGENT_UPDATES_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const REGISTRY_LISTING_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const HARNESS_MANIFEST_MIGRATIONS: Readonly<Record<number, Migration>> = {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const isNullable =
  <V>(guard: (value: unknown) => value is V) =>
  (value: unknown): value is V | null =>
    value === null || guard(value)

export function parseProjectsFile(data: Record<string, unknown>): ProjectsFile | string {
  if (!Array.isArray(data.projects)) return 'projects is not a list'
  const projects: ProjectRecord[] = []
  for (const [index, item] of data.projects.entries()) {
    if (
      !isRecord(item) ||
      !isString(item.path) ||
      !isString(item.name) ||
      !isTime(item.addedAt) ||
      !isTime(item.lastOpenedAt)
    ) {
      return `project ${index} is malformed`
    }
    const sessionOrder = parseSessionOrder(item.sessionOrder)
    projects.push({
      path: item.path,
      name: item.name,
      addedAt: item.addedAt,
      lastOpenedAt: item.lastOpenedAt,
      ...(isTime(item.pinnedAt) ? { pinnedAt: item.pinnedAt } : {}),
      ...(Number.isSafeInteger(item.order) && (item.order as number) >= 0
        ? { order: item.order as number }
        : {}),
      ...(isSessionSortMode(item.sessionSort) && item.sessionSort !== 'activity'
        ? { sessionSort: item.sessionSort }
        : {}),
      ...(sessionOrder.length > 0 ? { sessionOrder } : {}),
      ...parseProjectDefaultModel(item.defaultModel),
      ...projectWorktreeOf(item.worktree),
    })
  }
  const noProjectSessionOrder = parseSessionOrder(data.noProjectSessionOrder)
  const pinnedSessionOrder = parseSessionOrder(data.pinnedSessionOrder)
  const pinnedProjectOrder = parsePinnedProjectOrder(data.pinnedProjectOrder)
  return {
    version: 1,
    projects,
    ...(isTime(data.noProjectPinnedAt) ? { noProjectPinnedAt: data.noProjectPinnedAt } : {}),
    ...(isSessionSortMode(data.noProjectSessionSort) && data.noProjectSessionSort !== 'activity'
      ? { noProjectSessionSort: data.noProjectSessionSort }
      : {}),
    ...(noProjectSessionOrder.length > 0 ? { noProjectSessionOrder } : {}),
    ...(isPinnedSessionSortMode(data.pinnedSessionSort) && data.pinnedSessionSort !== 'pin'
      ? { pinnedSessionSort: data.pinnedSessionSort }
      : {}),
    ...(pinnedSessionOrder.length > 0 ? { pinnedSessionOrder } : {}),
    ...(pinnedProjectOrder.length > 0 ? { pinnedProjectOrder } : {}),
  }
}

function parsePinnedProjectOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (
      !isString(entry) ||
      entry === '' ||
      entry.length > MAX_PINNED_PROJECT_KEY_CHARS ||
      entry.includes('\0') ||
      seen.has(entry)
    ) {
      continue
    }
    seen.add(entry)
    out.push(entry)
    if (out.length >= MAX_PINNED_PROJECT_ORDER) break
  }
  return out
}

function parseSessionOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (
      !isString(entry) ||
      entry === '' ||
      entry.length > MAX_SESSION_ID_CHARS ||
      entry.includes('\0') ||
      seen.has(entry)
    ) {
      continue
    }
    seen.add(entry)
    out.push(entry)
    if (out.length >= MAX_SESSION_ORDER) break
  }
  return out
}

function parseProjectDefaultModel(
  value: unknown,
): { defaultModel: ProjectDefaultModel } | Record<string, never> {
  if (!isRecord(value)) return {}
  const agentId = value.agentId
  const model = value.model
  if (
    !isAgentId(agentId) ||
    !isString(model) ||
    model.trim() !== model ||
    model.length === 0 ||
    model.length > PROJECT_DEFAULT_MODEL_CHARS ||
    model.includes('\0')
  ) {
    return {}
  }
  return { defaultModel: { agentId, model } }
}

// A queue that does not parse is dropped rather than failing the whole index.
function queuedItemsOf(value: unknown): QueuedPrompt[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (item): item is QueuedPrompt =>
        isRecord(item) &&
        isString(item.id) &&
        isTime(item.at) &&
        Array.isArray(item.content) &&
        item.content.every(
          (c) =>
            isRecord(c) &&
            ((c.type === 'text' && isString(c.text)) || (c.type === 'ref' && isRecord(c.ref))),
        ),
    )
    .map(withFrom)
}

function queueOf(value: unknown): { queue?: QueuedPrompt[] } {
  const queue = queuedItemsOf(value)
  return queue.length > 0 ? { queue } : {}
}

function pendingInterSessionOf(value: unknown): { pendingInterSession?: QueuedPrompt[] } {
  const pendingInterSession = queuedItemsOf(value)
  return pendingInterSession.length > 0 ? { pendingInterSession } : {}
}

/**
 * A queued prompt another session's agent sent keeps whose it is, for its label, and one built
 * from comments keeps their summary, for its row.
 */
function withFrom(item: QueuedPrompt): QueuedPrompt {
  const { from, comments, ...kept } = item as QueuedPrompt & { from?: unknown; comments?: unknown }
  const rest = isQueuedComments(comments) ? { ...kept, comments } : kept
  const parsedFrom = parseFromSession(from)
  return parsedFrom ? { ...rest, from: parsedFrom } : rest
}

function cacheOf(value: unknown): { cache?: PromptCache } {
  if (!isRecord(value) || !isTime(value.lastRequestAt) || !isNullable(isTime)(value.ttl)) return {}
  return { cache: { lastRequestAt: value.lastRequestAt, ttl: value.ttl } }
}

const LAST_TURN_REASONS: ReadonlySet<unknown> = new Set<LastTurn['reason']>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
  'failed',
  'limit',
])

function lastTurnOf(value: unknown): { lastTurn?: LastTurn } {
  if (!isRecord(value) || !LAST_TURN_REASONS.has(value.reason) || !isTime(value.endedAt)) return {}
  const limit = value.limit
  return {
    lastTurn: {
      reason: value.reason as LastTurn['reason'],
      endedAt: value.endedAt,
      ...(typeof value.workedMs === 'number' &&
      Number.isFinite(value.workedMs) &&
      value.workedMs >= 0
        ? { workedMs: value.workedMs }
        : {}),
      ...(typeof value.changedFiles === 'number' &&
      Number.isInteger(value.changedFiles) &&
      value.changedFiles > 0
        ? { changedFiles: value.changedFiles }
        : {}),
      ...(isString(value.summary) ? { summary: value.summary } : {}),
      ...(typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)
        ? { exitCode: value.exitCode }
        : {}),
      ...(isString(value.error) ? { error: value.error } : {}),
      ...(isNullable(isTime)(value.continuesAt) ? { continuesAt: value.continuesAt } : {}),
      ...(isRecord(limit) &&
      isString(limit.window) &&
      isString(limit.label) &&
      isString(limit.account) &&
      isNullable(isTime)(limit.resetsAt)
        ? {
            limit: {
              window: limit.window,
              label: limit.label,
              account: limit.account,
              resetsAt: limit.resetsAt,
            },
          }
        : {}),
    },
  }
}

/** The earlier agents a session lists; one that does not read is dropped, not the session. */
function earlierOf(value: unknown): { earlier?: EarlierAgent[] } {
  if (!Array.isArray(value)) return {}
  const earlier = value.flatMap((item): EarlierAgent[] =>
    isRecord(item) &&
    isStoredAgentId(item.agentId) &&
    isString(item.acpSessionId) &&
    isString(item.endedAt) &&
    item.endedAt !== ''
      ? [
          {
            agentId: item.agentId as AgentId,
            acpSessionId: item.acpSessionId,
            ...(isString(item.configDir) && item.configDir !== ''
              ? { configDir: item.configDir }
              : {}),
            endedAt: item.endedAt,
          },
        ]
      : [],
  )
  return earlier.length > 0 ? { earlier } : {}
}

function outsideOf(value: unknown): { outside?: OutsideValues } {
  if (!isRecord(value)) return {}
  const text = (field: unknown): field is string => isString(field) && field !== ''
  const outside: OutsideValues = {
    ...(text(value.model) ? { model: value.model } : {}),
    ...(text(value.effort) ? { effort: value.effort } : {}),
    ...(typeof value.fast === 'boolean' ? { fast: value.fast } : {}),
    ...(text(value.mode) ? { mode: value.mode } : {}),
  }
  return Object.keys(outside).length > 0 ? { outside } : {}
}

const isContentList = (value: unknown): value is UserContent[] =>
  Array.isArray(value) && value.every(isUserContent)

function rewoundOf(value: unknown): { rewound?: RewoundRecord } {
  if (
    !isRecord(value) ||
    !isString(value.entryId) ||
    value.entryId === '' ||
    typeof value.turns !== 'number' ||
    !Number.isInteger(value.turns) ||
    value.turns < 1 ||
    !isContentList(value.draft) ||
    !(value.used === null || typeof value.used === 'number') ||
    !isRecord(value.point) ||
    !(value.point.ref === null || isString(value.point.ref)) ||
    !isString(value.point.text) ||
    typeof value.point.occurrence !== 'number' ||
    !Number.isInteger(value.point.occurrence) ||
    value.point.occurrence < 1
  ) {
    return {}
  }
  const { carry } = carryOf(value.carry)
  return {
    rewound: {
      entryId: value.entryId,
      turns: value.turns,
      draft: value.draft,
      used: value.used,
      point: {
        ref: value.point.ref,
        text: value.point.text,
        occurrence: value.point.occurrence,
      },
      ...(carry ? { carry } : {}),
      ...lastTurnOf(value.lastTurn),
    },
  }
}

function carriedOf(value: unknown): { carried?: SessionRecord['carried'] } {
  if (!isRecord(value) || !isString(value.entryId) || value.entryId === '') return {}
  const { carry } = carryOf(value.carry)
  return carry ? { carried: { entryId: value.entryId, carry } } : {}
}

function carryOf(value: unknown): { carry?: PendingCarry } {
  if (
    !isRecord(value) ||
    !isString(value.entryId) ||
    value.entryId === '' ||
    typeof value.fromTurn !== 'number' ||
    !Number.isInteger(value.fromTurn) ||
    value.fromTurn < 1
  ) {
    return {}
  }
  const values = isRecord(value.values)
    ? Object.fromEntries(
        Object.entries(value.values).filter(
          (entry): entry is [string, string | boolean] =>
            typeof entry[1] === 'string' || typeof entry[1] === 'boolean',
        ),
      )
    : null
  return {
    carry: {
      entryId: value.entryId,
      fromTurn: value.fromTurn,
      ...(value.summarize === true ? { summarize: true } : {}),
      ...(values && Object.keys(values).length > 0 ? { values } : {}),
    },
  }
}

export const MAX_WORKTREE_COPY_PATHS = 100
const MAX_BRANCH_TEMPLATE = 200
const MAX_SETUP_COMMAND = 8192
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** A project's worktree settings, key by key; one that does not read is dropped alone. */
function projectWorktreeOf(value: unknown): { worktree?: Partial<ProjectWorktreeSettings> } {
  if (!isRecord(value)) return {}
  const worktree: Partial<ProjectWorktreeSettings> = {}
  const { branchTemplate, copy, setup, waitForSetup } = value
  if (isString(branchTemplate) && branchTemplate.length <= MAX_BRANCH_TEMPLATE) {
    worktree.branchTemplate = branchTemplate
  }
  if (Array.isArray(copy)) {
    worktree.copy = copy
      .filter((item): item is string => isString(item) && item !== '' && item.length <= 1024)
      .slice(0, MAX_WORKTREE_COPY_PATHS)
  }
  if (setup === null || (isString(setup) && setup.length <= MAX_SETUP_COMMAND)) {
    worktree.setup = setup
  }
  if (typeof waitForSetup === 'boolean') worktree.waitForSetup = waitForSetup
  return Object.keys(worktree).length > 0 ? { worktree } : {}
}

// A worktree that does not read must never let the session fall back to its project's folder.
const UNREADABLE_WORKTREE: WorktreeRecord = {
  path: '',
  branch: '',
  base: '',
  baseOid: '',
  removed: 'branch',
}

function worktreeOf(value: unknown): { worktree?: WorktreeRecord } {
  if (value === undefined) return {}
  if (
    !isRecord(value) ||
    !isString(value.path) ||
    value.path === '' ||
    !isString(value.branch) ||
    value.branch === '' ||
    !isString(value.base) ||
    !isString(value.baseOid) ||
    !OBJECT_ID.test(value.baseOid) ||
    (value.removed !== undefined && value.removed !== 'worktree' && value.removed !== 'branch')
  ) {
    return { worktree: { ...UNREADABLE_WORKTREE } }
  }
  return {
    worktree: {
      path: value.path,
      branch: value.branch,
      base: value.base,
      baseOid: value.baseOid,
      ...(value.removed === undefined ? {} : { removed: value.removed }),
      ...(value.pending === true ? { pending: true as const } : {}),
    },
  }
}

function agentWorktreeOf(value: unknown): { agentWorktree?: SessionRecord['agentWorktree'] } {
  if (!isRecord(value) || !isString(value.path) || value.path === '') return {}
  return {
    agentWorktree: {
      path: value.path,
      branch: isString(value.branch) && value.branch !== '' ? value.branch : null,
    },
  }
}

function configValuesOf(value: unknown): { config?: Record<string, string | boolean> } {
  if (!isRecord(value)) return {}
  const config = Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string | boolean] =>
        entry[0] !== '' && (typeof entry[1] === 'string' || typeof entry[1] === 'boolean'),
    ),
  )
  return Object.keys(config).length > 0 ? { config } : {}
}

export function parseSessionsFile(data: Record<string, unknown>): SessionsFile | string {
  if (!Array.isArray(data.sessions)) return 'sessions is not a list'
  const sessions: SessionRecord[] = []
  const nullableString = isNullable(isString)
  for (const [index, item] of data.sessions.entries()) {
    // Drop retired routine and workflow task sessions from older index files.
    if (isRecord(item) && (item.origin === 'routine' || item.origin === 'task')) continue
    if (
      !isRecord(item) ||
      !isString(item.id) ||
      !isStoredAgentId(item.agentId) ||
      !isString(item.acpSessionId) ||
      !isString(item.projectPath) ||
      !nullableString(item.title) ||
      !isTime(item.createdAt) ||
      !isTime(item.updatedAt) ||
      !isNullable(isTime)(item.lastViewedAt) ||
      !nullableString(item.parentId) ||
      (item.origin !== 'user' && item.origin !== 'subagent') ||
      !nullableString(item.description) ||
      !nullableString(item.branch)
    ) {
      return `session ${index} is malformed`
    }
    sessions.push({
      id: item.id,
      agentId: item.agentId as AgentId,
      acpSessionId: item.acpSessionId,
      projectPath: item.projectPath,
      title: item.title,
      ...(item.titleSource === 'agent' ||
      item.titleSource === 'written' ||
      item.titleSource === 'given'
        ? { titleSource: item.titleSource }
        : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastViewedAt: item.lastViewedAt,
      parentId: item.parentId,
      origin: item.origin,
      description: item.description,
      branch: item.branch,
      ...queueOf(item.queue),
      ...pendingInterSessionOf(item.pendingInterSession),
      ...(typeof item.ultracode === 'boolean' ? { ultracode: item.ultracode } : {}),
      ...(isString(item.customTitle) ? { customTitle: item.customTitle } : {}),
      ...cacheOf(item.cache),
      ...(isString(item.model) ? { model: item.model } : {}),
      ...configValuesOf(item.config),
      ...(isTime(item.pinnedAt) ? { pinnedAt: item.pinnedAt } : {}),
      ...(isTime(item.archivedAt) ? { archivedAt: item.archivedAt } : {}),
      ...leftSubSessionsOf(item.leftSubSessions),
      ...(isString(item.startedBy) ? { startedBy: item.startedBy } : {}),
      ...(item.userWrote === true ? { userWrote: true as const } : {}),
      ...(isString(item.configDir) && item.configDir !== '' ? { configDir: item.configDir } : {}),
      ...pullRequestsOf(item.pullRequests),
      ...earlierOf(item.earlier),
      ...carryOf(item.carry),
      ...worktreeOf(item.worktree),
      ...agentWorktreeOf(item.agentWorktree),
      ...(isString(item.memorySentTo) && item.memorySentTo !== ''
        ? { memorySentTo: item.memorySentTo }
        : {}),
      ...(isString(item.systemPromptSentTo) && item.systemPromptSentTo !== ''
        ? { systemPromptSentTo: item.systemPromptSentTo }
        : {}),
      ...outsideOf(item.outside),
      ...(isString(item.outsideTail) && item.outsideTail !== ''
        ? { outsideTail: item.outsideTail }
        : {}),
      ...(item.instructionsAhead === true ? { instructionsAhead: true as const } : {}),
      ...lastTurnOf(item.lastTurn),
      ...rewoundOf(item.rewound),
      ...carriedOf(item.carried),
      ...(isString(item.memorySentAt) && item.memorySentAt !== ''
        ? { memorySentAt: item.memorySentAt }
        : {}),
      ...(item.noRewind === true ? { noRewind: true as const } : {}),
      ...(isRecord(item.modelHost) &&
      isString(item.modelHost.hostId) &&
      item.modelHost.hostId !== '' &&
      isString(item.modelHost.hostName) &&
      item.modelHost.hostName !== ''
        ? {
            modelHost: {
              hostId: item.modelHost.hostId,
              hostName: item.modelHost.hostName,
            },
          }
        : {}),
      ...(isBotSessionRef(item.bot) ? { bot: item.bot } : {}),
    })
  }
  return {
    version: 1,
    sessions,
    ...(isTime(data.emptySessionsRemovedAt)
      ? { emptySessionsRemovedAt: data.emptySessionsRemovedAt }
      : {}),
  }
}

// A folder or an answer that does not parse is dropped, which only asks again.
export function parseProjectMcpFile(data: Record<string, unknown>): ProjectMcpFile | string {
  if (!isRecord(data.folders)) return 'folders is not an object'
  const folders: ProjectMcpFile['folders'] = {}
  const names = (list: unknown) => (Array.isArray(list) ? list.filter(isString) : [])
  for (const [folder, value] of Object.entries(data.folders)) {
    if (!isRecord(value)) continue
    const servers: Record<string, boolean> = {}
    for (const [digest, allowed] of Object.entries(isRecord(value.servers) ? value.servers : {})) {
      if (typeof allowed === 'boolean') servers[digest] = allowed
    }
    const named = isRecord(value.named)
      ? { use: names(value.named.use), skip: names(value.named.skip) }
      : null
    folders[folder] = {
      ...(value.all === true ? { all: true as const } : {}),
      servers,
      ...(named && (named.use.length > 0 || named.skip.length > 0) ? { named } : {}),
    }
  }
  return { version: 2, folders }
}

// An answer that does not parse is dropped, which only asks again.
export function parseProjectHooksFile(data: Record<string, unknown>): ProjectHooksFile | string {
  if (!isRecord(data.folders)) return 'folders is not an object'
  const folders: ProjectHooksFile['folders'] = {}
  for (const [folder, harnesses] of Object.entries(data.folders)) {
    if (!isRecord(harnesses)) continue
    const answers: Record<string, ProjectHooksAnswer> = {}
    for (const [harness, value] of Object.entries(harnesses)) {
      if (!isRecord(value)) continue
      if ((value.decision === 'use' || value.decision === 'skip') && isString(value.digest)) {
        answers[harness] = { decision: value.decision, digest: value.digest }
      } else if (value.decision === 'all' || value.decision === 'skip') {
        answers[harness] = { decision: value.decision }
      }
    }
    folders[folder] = answers
  }
  return { version: 2, folders }
}

export function parseReturnedFile(data: Record<string, unknown>): ReturnedFile | string {
  if (!Array.isArray(data.messages)) return 'messages is not a list'
  const nullableString = isNullable(isString)
  const messages = data.messages.filter(
    (item): item is ReturnedFile['messages'][number] =>
      isRecord(item) &&
      nullableString(item.sessionId) &&
      isTime(item.at) &&
      Array.isArray(item.content) &&
      item.content.every(isUserContent),
  )
  return { version: 1, messages }
}

// Not 'none': whether a signed-out agent is still signed out is known only once it runs.
const ACCOUNT_KINDS: ReadonlySet<unknown> = new Set(['account', 'api_key', 'external', 'gateway'])
const LIMIT_STATES: ReadonlySet<unknown> = new Set(['ok', 'warning', 'reached'])
const isNullableNumber = isNullable(
  (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value),
)

function accountOf(value: unknown): AgentAccount | null {
  if (!isRecord(value) || !ACCOUNT_KINDS.has(value.kind) || !isString(value.label)) return null
  return {
    kind: value.kind as AgentAccount['kind'],
    label: value.label,
    email: isString(value.email) ? value.email : null,
    ...(isString(value.tier) ? { tier: value.tier } : {}),
  }
}

function limitOf(value: unknown): PlanLimit | null {
  if (
    !isRecord(value) ||
    !isString(value.window) ||
    !isString(value.label) ||
    !isNullableNumber(value.usedPercent) ||
    !isNullableNumber(value.resetsAt) ||
    !LIMIT_STATES.has(value.state) ||
    !isTime(value.observedAt)
  ) {
    return null
  }
  const amount =
    isRecord(value.amount) &&
    typeof value.amount.used === 'number' &&
    Number.isFinite(value.amount.used) &&
    typeof value.amount.total === 'number' &&
    Number.isFinite(value.amount.total) &&
    isString(value.amount.unit)
      ? { used: value.amount.used, total: value.amount.total, unit: value.amount.unit }
      : undefined
  const models =
    Array.isArray(value.models) && value.models.length > 0 && value.models.every(isString)
      ? value.models.slice(0, 32)
      : undefined
  return {
    window: value.window,
    label: value.label,
    usedPercent: value.usedPercent,
    resetsAt: value.resetsAt,
    state: value.state as PlanLimit['state'],
    observedAt: value.observedAt,
    ...(amount ? { amount } : {}),
    ...(models ? { models } : {}),
    ...(value.extraUsage === true ? { extraUsage: true as const } : {}),
  }
}

// A cache of what the agents report: an entry that does not parse is dropped, not the file.
export function parseAgentsFile(data: Record<string, unknown>): AgentsFile | string {
  if (!isRecord(data.agents)) return 'agents is not an object'
  const agents: AgentsFile['agents'] = {}
  for (const id of Object.keys(data.agents).filter(isAgentId)) {
    const entry = data.agents[id]
    if (!isRecord(entry)) continue
    const limits = Array.isArray(entry.limits)
      ? entry.limits.map(limitOf).filter((l): l is PlanLimit => l !== null)
      : []
    const account = accountOf(entry.account)
    const init = initOf(entry.init)
    const apiKey = entry.apiKey === true
    const signIn =
      typeof entry.signIn === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(entry.signIn)
        ? entry.signIn
        : null
    if (account || limits.length > 0 || init || apiKey || signIn) {
      agents[id] = {
        account,
        limits,
        ...(init ? { init } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(signIn ? { signIn } : {}),
      }
    }
  }
  return { version: 1, agents }
}

function initOf(value: unknown): RememberedInit | null {
  if (!isRecord(value) || !isVersion(value.version) || !isRecord(value.capabilities)) return null
  const capabilities: RememberedInit['capabilities'] = Object.fromEntries(
    Object.entries(value.capabilities).filter(([, on]) => typeof on === 'boolean'),
  )
  const prompt = value.capabilities.prompt
  if (
    isRecord(prompt) &&
    typeof prompt.image === 'boolean' &&
    typeof prompt.audio === 'boolean' &&
    typeof prompt.embeddedContext === 'boolean'
  ) {
    capabilities.prompt = {
      image: prompt.image,
      audio: prompt.audio,
      embeddedContext: prompt.embeddedContext,
    }
  }
  return { version: value.version, capabilities }
}

// A cache of the registry's answers: an entry that does not parse is dropped, not the file. Only
// versions pass, since an update's version names its install directory.
export function parseAgentUpdatesFile(data: Record<string, unknown>): AgentUpdatesFile | string {
  if (!isRecord(data.agents)) return 'agents is not an object'
  const agents: AgentUpdatesFile['agents'] = {}
  for (const id of Object.keys(data.agents).filter(isAgentId)) {
    const entry = data.agents[id]
    if (!isRecord(entry)) continue
    const latest = isRecord(entry.latest) ? entry.latest : null
    const found =
      latest &&
      isTime(entry.checkedAt) &&
      isVersion(latest.adapterVersion) &&
      (latest.cliVersion === null || isVersion(latest.cliVersion))
        ? { adapterVersion: latest.adapterVersion, cliVersion: latest.cliVersion }
        : null
    const checkedAt = found && isTime(entry.checkedAt) ? entry.checkedAt : null
    const attemptedAt = isTime(entry.attemptedAt) ? entry.attemptedAt : checkedAt
    const skippedEntry = isRecord(entry.skipped) ? entry.skipped : null
    const skipped =
      skippedEntry &&
      isVersion(skippedEntry.adapterVersion) &&
      (skippedEntry.cliVersion === null || isVersion(skippedEntry.cliVersion))
        ? {
            adapterVersion: skippedEntry.adapterVersion,
            cliVersion: skippedEntry.cliVersion,
          }
        : null
    const cli = isVersion(entry.cli) ? entry.cli : null
    const skippedCli = isVersion(entry.skippedCli) ? entry.skippedCli : null
    const versions = parseRunVersions(entry)
    if (attemptedAt === null && Object.keys(versions).length === 0) continue
    agents[id] = {
      checkedAt,
      attemptedAt,
      latest: found,
      ...(cli ? { cli } : {}),
      ...(skipped ? { skipped } : {}),
      ...(skippedCli ? { skippedCli } : {}),
      ...versions,
    }
  }
  return { version: 1, agents }
}

/** Longer reasons are cut, so a program's long error does not grow the file. */
const MAX_REASON = 2000

type RunVersions = Pick<
  NonNullable<AgentUpdatesFile['agents'][AgentId]>,
  'ran' | 'stay' | 'failed' | 'moved'
>

/** Which version runs and what moved it; only versions pass, since one names an install folder. */
function parseRunVersions(entry: Record<string, unknown>): RunVersions {
  const failed = isRecord(entry.failed) ? entry.failed : null
  const moved = isRecord(entry.moved) ? entry.moved : null
  return {
    ...(isVersion(entry.ran) ? { ran: entry.ran } : {}),
    ...(isVersion(entry.stay) ? { stay: entry.stay } : {}),
    ...(failed && isVersion(failed.version) && typeof failed.reason === 'string'
      ? { failed: { version: failed.version, reason: failed.reason.slice(0, MAX_REASON) } }
      : {}),
    ...(moved &&
    isVersion(moved.from) &&
    isVersion(moved.to) &&
    isTime(moved.at) &&
    typeof moved.withdrawn === 'boolean'
      ? {
          moved: {
            from: moved.from,
            to: moved.to,
            at: moved.at,
            withdrawn: moved.withdrawn,
            ...(isMoveReason(moved.reason) ? { reason: moved.reason } : {}),
          },
        }
      : {}),
  }
}

const MOVE_REASONS: readonly string[] = ['registry', 'manifest', 'broken', 'bundled']

function isMoveReason(value: unknown): value is VersionMoveReason {
  return typeof value === 'string' && MOVE_REASONS.includes(value)
}

/** The kept manifest; its signature is checked where it is used, as a live one's is. */
export function parseHarnessManifestFile(
  data: Record<string, unknown>,
): HarnessManifestFile | string {
  if (!isTime(data.readAt)) return 'readAt is not a time'
  if (typeof data.payload !== 'string' || typeof data.signature !== 'string') {
    return 'it holds no signed manifest'
  }
  return { version: 1, readAt: data.readAt, payload: data.payload, signature: data.signature }
}

/** The cached listing; the entries are checked as they are read, like the live listing's. */
export function parseRegistryListingFile(
  data: Record<string, unknown>,
): RegistryListingFile | string {
  if (!isTime(data.readAt)) return 'readAt is not a time'
  if (!Array.isArray(data.agents)) return 'agents is not a list'
  return { version: 1, readAt: data.readAt, agents: data.agents.filter(isRecord) }
}

const MAX_AGENT_PROCESSES = 10_000

export function parseAgentProcessesFile(
  data: Record<string, unknown>,
): AgentProcessesFile | string {
  if (!Array.isArray(data.processes)) return 'processes is not a list'
  const processes: AgentProcessesFile['processes'] = []
  for (const entry of data.processes.slice(0, MAX_AGENT_PROCESSES)) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.pid) || (entry.pid as number) <= 1) continue
    if (typeof entry.startedAt !== 'number' || !Number.isFinite(entry.startedAt)) continue
    const { pid, startedAt, seenAt } = entry as { pid: number; startedAt: number; seenAt?: unknown }
    processes.push(
      typeof seenAt === 'number' && Number.isFinite(seenAt)
        ? { pid, startedAt, seenAt }
        : { pid, startedAt },
    )
  }
  return { version: 1, processes }
}

export function projectsFile(userDataPath: string, log: LogFn): JsonFile<ProjectsFile> {
  return new JsonFile<ProjectsFile>({
    file: path.join(userDataPath, 'state', 'projects.json'),
    version: PROJECTS_VERSION,
    migrations: PROJECTS_MIGRATIONS,
    parse: parseProjectsFile,
    empty: () => ({ version: 1, projects: [] }),
    log,
  })
}

/** A session's opened pull requests; an address that is not one is dropped, as are repeats. */
function pullRequestsOf(value: unknown): { pullRequests?: string[] } {
  if (!Array.isArray(value)) return {}
  const urls = [
    ...new Set(
      value.filter((url): url is string => isString(url) && GITHUB_PULL_REQUEST_URL.test(url)),
    ),
  ].slice(-MAX_SESSION_PULL_REQUESTS)
  return urls.length > 0 ? { pullRequests: urls } : {}
}

function leftSubSessionsOf(value: unknown): { leftSubSessions?: string[] } {
  if (!Array.isArray(value)) return {}
  const ids = [...new Set(value.filter((id): id is string => isString(id) && id !== ''))]
  return ids.length > 0 ? { leftSubSessions: ids } : {}
}

export function sessionsFile(
  userDataPath: string,
  log: LogFn,
  options?: Pick<JsonFileOptions<SessionsFile>, 'serializeRaw'>,
): JsonFile<SessionsFile> {
  return new JsonFile<SessionsFile>({
    file: path.join(userDataPath, 'state', 'sessions.json'),
    version: SESSIONS_VERSION,
    migrations: SESSIONS_MIGRATIONS,
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log,
    // Every change of any session rewrites the whole index: the changes of 2 s share one write.
    debounceMs: 2_000,
    compact: true,
    ...(options?.serializeRaw ? { serializeRaw: options.serializeRaw } : {}),
  })
}

export function returnedFile(userDataPath: string, log: LogFn): JsonFile<ReturnedFile> {
  return new JsonFile<ReturnedFile>({
    file: path.join(userDataPath, 'state', 'returned.json'),
    version: RETURNED_VERSION,
    migrations: RETURNED_MIGRATIONS,
    parse: parseReturnedFile,
    empty: () => ({ version: 1, messages: [] }),
    log,
    // Written at once: a quit right after the message was kept must not lose it.
    debounceMs: 0,
  })
}

export function projectMcpFile(userDataPath: string, log: LogFn): JsonFile<ProjectMcpFile> {
  return new JsonFile<ProjectMcpFile>({
    file: path.join(userDataPath, 'state', 'project-mcp.json'),
    version: PROJECT_MCP_VERSION,
    migrations: PROJECT_MCP_MIGRATIONS,
    parse: parseProjectMcpFile,
    empty: () => ({ version: 2, folders: {} }),
    log,
    // Written at once: a refusal lost to a quit would start the server next time.
    debounceMs: 0,
  })
}

export function projectHooksFile(userDataPath: string, log: LogFn): JsonFile<ProjectHooksFile> {
  return new JsonFile<ProjectHooksFile>({
    file: path.join(userDataPath, 'state', 'project-hooks.json'),
    version: PROJECT_HOOKS_VERSION,
    migrations: PROJECT_HOOKS_MIGRATIONS,
    parse: parseProjectHooksFile,
    empty: () => ({ version: 2, folders: {} }),
    log,
    // Written at once: a refusal lost to a quit would run the hooks next time.
    debounceMs: 0,
  })
}

export function agentsFile(userDataPath: string, log: LogFn): JsonFile<AgentsFile> {
  return new JsonFile<AgentsFile>({
    file: path.join(userDataPath, 'state', 'agents.json'),
    version: AGENTS_VERSION,
    migrations: AGENTS_MIGRATIONS,
    parse: parseAgentsFile,
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}

export function agentProcessesFile(userDataPath: string, log: LogFn): JsonFile<AgentProcessesFile> {
  return new JsonFile<AgentProcessesFile>({
    file: path.join(userDataPath, 'state', 'agent-processes.json'),
    version: AGENT_PROCESSES_VERSION,
    migrations: AGENT_PROCESSES_MIGRATIONS,
    parse: parseAgentProcessesFile,
    empty: () => ({ version: 1, processes: [] }),
    log,
    // Written at once: a launch the file misses is a process no later host can stop.
    debounceMs: 0,
  })
}

export function registryListingFile(
  userDataPath: string,
  log: LogFn,
): JsonFile<RegistryListingFile> {
  return new JsonFile<RegistryListingFile>({
    file: path.join(userDataPath, 'state', 'acp-registry.json'),
    version: REGISTRY_LISTING_VERSION,
    migrations: REGISTRY_LISTING_MIGRATIONS,
    parse: parseRegistryListingFile,
    empty: () => ({ version: 1, readAt: 0, agents: [] }),
    log,
  })
}

export function harnessManifestFile(
  userDataPath: string,
  log: LogFn,
): JsonFile<HarnessManifestFile> {
  return new JsonFile<HarnessManifestFile>({
    file: path.join(userDataPath, 'state', 'harness-manifest.json'),
    version: HARNESS_MANIFEST_VERSION,
    migrations: HARNESS_MANIFEST_MIGRATIONS,
    parse: parseHarnessManifestFile,
    empty: () => ({ version: 1, readAt: 0, payload: '', signature: '' }),
    log,
  })
}

export function agentUpdatesFile(userDataPath: string, log: LogFn): JsonFile<AgentUpdatesFile> {
  return new JsonFile<AgentUpdatesFile>({
    file: path.join(userDataPath, 'state', 'agent-updates.json'),
    version: AGENT_UPDATES_VERSION,
    migrations: AGENT_UPDATES_MIGRATIONS,
    parse: parseAgentUpdatesFile,
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}
