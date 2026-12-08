// The git service: repository status, pull requests and git events for the agent host.

import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import {
  GITHUB_ISSUE_URL,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  type BranchList,
  type ChangedFile,
  type CommitDetails,
  type FileDiff,
  type GitOperation,
  type GitRemote,
  type GitStatus,
  type GitTools,
  type IssueLookup,
  type LogCommit,
  type PullRequest,
  type PullRequestState,
  type PushTarget,
} from '@shared/git'
import type {
  BranchPullRequest,
  GitEventDraft,
  GitServiceApi,
  GitServiceDeps,
  ToolCallOutcome,
} from './api'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { readBranches, readRemoteBranches, readRemotes, remotesFromConfigEntries } from './branches'
import { createCoalescer, type Coalescer } from './coalesce'
import { readCommitContext } from './commit-context'
import { readPullRequestContext } from './pull-request-context'
import { readChanges, readCommitDetails, readFileDiff, readIncoming } from './details'
import { canChangeRepository, computeGitEvents, listNewCommits } from './events'
import { CommandError, createExec, failureText, FETCH_TIMEOUT_MS, type Exec } from './exec'
import {
  listBranchPullRequests,
  probeTools,
  viewAvatarUrl,
  viewCurrentPullRequest,
  viewIssueByUrl,
  viewPullRequestByUrl,
} from './gh'
import { nextPollDelayMs } from './github'
import {
  commitFiles,
  createdPullRequest,
  createPullRequest,
  discardFiles,
  logOf,
  publishRepository,
  pull,
  push,
  switchBranch,
} from './operations'
import { createReferenceWatcher, REFERENCE_REFRESH_MS } from './references'
import {
  createRepoCache,
  emptyStatus,
  readCachedConfig,
  readStatus,
  type RepoCache,
} from './status'
import { watchGitDir, type GitDirChange, type GitDirWatch, type WatchFn } from './watch'

export interface GitServiceOptions {
  /** Replaces the process runner. */
  exec?: Exec
  watch?: WatchFn
  debounceMs?: number
  now?: () => number
}

const PULL_REQUEST_MIN_INTERVAL_MS = 30_000
/** Exponential backoff base & cap (ms) for consecutive gh poll failures. */
const GH_POLL_FAILURE_BASE_MS = 60_000
const GH_POLL_FAILURE_MAX_MS = 10 * 60_000
/** Cap concurrent background gh loads triggered by synchronous `knownPullRequest` lookups. */
const MAX_KNOWN_PR_BACKGROUND_LOADS = 2
/** Debounce window (ms) coalescing git status refreshes after pure file-edit tool calls. */
const EDIT_TOOL_REFRESH_DEBOUNCE_MS = 1_500
/** Idle eviction delay (ms) after all retainers release a project, freeing closed worktrees. */
const IDLE_PROJECT_EVICT_MS = 5 * 60_000
const PULL_REQUEST_CACHE_MS = 60_000
const PULL_REQUEST_CACHE_SIZE = 200
const AVATAR_URL_CACHE_SIZE = 200
const UNREADABLE_RETRY_MS = 10 * 60_000
const BACKGROUND_FETCH_INTERVAL_MS = 5 * 60_000
/** Short freshness reuse window (ms) for status/changes when watcher is live and epochs match. */
const STATUS_FRESH_MS = 800
/** Bounded LRU cache limits for immutable commit details and historical file diffs. */
const COMMIT_CACHE_SIZE = 64
const FILE_DIFF_CACHE_SIZE = 64
const HEX_40_RE = /^[0-9a-f]{40}$/i
// A tool call that never ended, such as one of a crashed agent, stops blocking attribution.
const STALE_CALL_MS = 30 * 60_000
const EMPTY_BRANCH_PULL_REQUESTS: ReadonlyMap<string, BranchPullRequest> = new Map()

/** The key a project is stored under: absolute, normalized, and case-folded on Windows. */
export function projectKey(
  projectPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(projectPath))
    throw new Error(`Project path must be absolute: ${projectPath}`)
  const resolved = path.resolve(projectPath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

interface Snapshot {
  status: GitStatus
  /** Orders snapshots of one project; a larger number is a later refresh. */
  seq: number
}

interface ToolCall {
  sessionId: string
  startedAt: number
  before: Snapshot | null
  /** Another session had a tool call running at some point in the interval. */
  contested: boolean
}

interface ProjectState {
  projectPath: string
  cache: RepoCache
  status: GitStatus | null
  /** Tells apart edits that leave `status` the same; see `readStatus`. */
  fingerprint: string
  seq: number
  /** Refs epoch: bumped on HEAD/refs/packed-refs/FETCH_HEAD/operation/write/observed-ref changes. */
  refsEpoch: number
  /** Worktree epoch: bumped on index/worktree/toolCallEnded/turnEnded/write changes. */
  worktreeEpoch: number
  /** Timestamp and epochs of the latest successful status commit. */
  statusAt: number
  statusRefsEpoch: number
  statusWorktreeEpoch: number
  refresher: Coalescer<Snapshot>
  retainers: Set<string>
  watcher: GitDirWatch | null
  watcherGitDir: string | null
  watcherStarting: boolean
  fetching: Promise<GitOperation> | null
  /** The pull, push or publish that is running; one at a time. */
  operation: Promise<unknown> | null
  /** Read-RPC in-flight deduplication maps and bounded caches. */
  commitLoads: Map<string, Promise<CommitDetails>>
  commitCache: Map<string, CommitDetails>
  fileDiffLoads: Map<string, Promise<FileDiff>>
  fileDiffCache: Map<string, FileDiff>
  changesLoads: Map<string, Promise<ChangedFile[]>>
  changesCache: {
    seq: number
    fingerprint: string
    refsEpoch: number
    worktreeEpoch: number
    at: number
    files: ChangedFile[]
  } | null
  branchesLoads: Map<string, Promise<BranchList>>
  branchesCache: { refsEpoch: number; configSignature: string; value: BranchList } | null
  incomingLoads: Map<string, Promise<LogCommit[]>>
  incomingCache: { refsEpoch: number; entries: Map<string, LogCommit[]> }
  calls: Map<string, ToolCall>
  /** The last snapshot that tool call comparisons have already accounted for. */
  baseline: Snapshot | null
  reportedPullRequests: Set<string>
  /** The current branch's pull request; null while unknown. */
  pullRequest: { branch: string | null; value: PullRequest | null } | null
  announcedPullRequest: PullRequest | null
  branchPullRequests: ReadonlyMap<string, BranchPullRequest>
  poller: Coalescer<void>
  /** Whether the next poll should bypass the shared 30s `gh pr list` cache. */
  pollForce: boolean
  lastPollAt: number
  pollTimer: ReturnType<typeof setTimeout> | null
  /** Consecutive gh poll failures for exponential backoff; reset on any healthy cycle. */
  pollFailures: number
  /** Debounced refresh timer for pure file-edit tool calls. */
  editRefreshTimer: ReturnType<typeof setTimeout> | null
  /** Idle eviction timer armed when all retainers release the project. */
  evictTimer: ReturnType<typeof setTimeout> | null
  logged: Map<string, string>
}

function createEmitter<A extends unknown[]>(onError: (error: unknown) => void) {
  const listeners = new Set<(...args: A) => void>()
  return {
    on(listener: (...args: A) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(...args: A): void {
      for (const listener of [...listeners]) {
        try {
          listener(...args)
        } catch (error) {
          onError(error)
        }
      }
    },
  }
}

function sameStatus(a: GitStatus, b: GitStatus): boolean {
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 })
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key)!
  cache.delete(key)
  cache.set(key, value)
  return value
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function hasObservedRefsChange(previous: GitStatus | null, next: GitStatus): boolean {
  if (previous === null) return false
  return (
    previous.head.oid !== next.head.oid ||
    previous.head.branch !== next.head.branch ||
    previous.head.detached !== next.head.detached ||
    previous.upstream?.name !== next.upstream?.name ||
    previous.upstream?.ahead !== next.upstream?.ahead ||
    previous.upstream?.behind !== next.upstream?.behind ||
    previous.lastFetchedAt !== next.lastFetchedAt ||
    previous.remote?.name !== next.remote?.name ||
    previous.remote?.url !== next.remote?.url ||
    !sameJson(previous.operation, next.operation)
  )
}

const messageOf = logText

type KnownPullRequest = { state: PullRequestState; failing: boolean }

function isLivePullRequest(pr: PullRequest): boolean {
  return pr.state === 'open' || pr.state === 'draft'
}

export function createGitService(
  deps: GitServiceDeps,
  options: GitServiceOptions = {},
): GitServiceApi {
  let env = deps.env
  const now = options.now ?? Date.now
  const runner = options.exec ? { exec: options.exec, killAll() {} } : createExec(() => env)
  const exec = runner.exec
  const log = deps.log
  const reportListenerError = (error: unknown): void =>
    log('error', `A git service listener threw: ${messageOf(error)}`)

  const projects = new Map<string, ProjectState>()
  const pending = new Set<Promise<unknown>>()
  const pullRequestCache = new Map<string, { at: number; value: PullRequest }>()
  const pullRequestLoads = new Map<string, Promise<PullRequest>>()
  /** Shared 30s cache & single-flight map for `gh pr list` per owner/repo across worktrees. */
  const branchListCache = new Map<string, { at: number; value: Map<string, BranchPullRequest> }>()
  const branchListLoads = new Map<
    string,
    { epoch: number; promise: Promise<Awaited<ReturnType<typeof listBranchPullRequests>>> }
  >()
  const branchListEpoch = new Map<string, number>()

  function invalidateBranchListCache(repoKey: string | null): void {
    if (repoKey === null) return
    branchListCache.delete(repoKey)
    branchListEpoch.set(repoKey, (branchListEpoch.get(repoKey) ?? 0) + 1)
  }
  const issueCache = new Map<string, { at: number; value: IssueLookup }>()
  const issueLoads = new Map<string, Promise<IssueLookup>>()
  // Session rows' pull requests gh could not read, so a row does not ask again on every render.
  const unreadablePullRequests = new Map<string, number>()
  // Kept for the run: an avatar URL changes only when its user uploads a new picture.
  const avatarUrls = new Map<string, string | null>()
  const avatarUrlLoads = new Map<string, Promise<string | null>>()
  const references = createReferenceWatcher({
    now,
    cached(url) {
      if (GITHUB_PULL_REQUEST_URL.test(url)) {
        const entry = pullRequestCache.get(url)
        return entry && { at: entry.at, live: isLivePullRequest(entry.value) }
      }
      const entry = issueCache.get(url)
      if (!entry) return undefined
      const found = entry.value
      return {
        at: entry.at,
        live:
          found.kind === 'pull'
            ? isLivePullRequest(found.pullRequest)
            : found.issue.state === 'open',
      }
    },
    read: (url) => (GITHUB_PULL_REQUEST_URL.test(url) ? api.pullRequest(url) : api.issue(url)),
  })
  let disposed = false
  let backgroundFetch: ReturnType<typeof setInterval> | null = null
  let backgroundFetching = false
  let toolsPromise: Promise<GitTools> | null = null
  let currentTools: GitTools | null = null

  const changed = createEmitter<[GitStatus]>(reportListenerError)
  const pullRequestChanged = createEmitter<[string, PullRequest | null]>(reportListenerError)
  const branchPullRequestsChanged = createEmitter<[string]>(reportListenerError)
  const referenceChanged = createEmitter<[string, IssueLookup]>(reportListenerError)
  const sessionEvents = createEmitter<[string, GitEventDraft[]]>(reportListenerError)
  const toolsChanged = createEmitter<[GitTools]>(reportListenerError)

  // Fire-and-forget work must never leave a rejection unhandled in the host.
  function background(promise: Promise<unknown>): void {
    promise.catch((error: unknown) =>
      log('error', `Background git work failed: ${messageOf(error)}`),
    )
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    const done = promise.then(
      () => undefined,
      () => undefined,
    )
    pending.add(done)
    void done.then(() => pending.delete(done))
    return promise
  }

  // Logs a message once per change, so a persistent failure does not fill the log.
  function logChange(
    state: ProjectState,
    key: string,
    level: 'info' | 'warn' | 'error',
    message: string | null,
  ): void {
    if (message === null) {
      state.logged.delete(key)
      return
    }
    if (state.logged.get(key) === message) return
    state.logged.set(key, message)
    log(level, `${state.projectPath}: ${message}`)
  }

  function lookup(projectPath: string): ProjectState | undefined {
    try {
      return projects.get(projectKey(projectPath))
    } catch {
      return undefined
    }
  }

  function projectFor(projectPath: string): ProjectState {
    if (disposed) throw new Error('The git service is disposed')
    const key = projectKey(projectPath)
    let state = projects.get(key)
    if (!state) {
      const created: ProjectState = {
        projectPath,
        cache: createRepoCache(),
        status: null,
        fingerprint: '',
        seq: 0,
        refsEpoch: 0,
        worktreeEpoch: 0,
        statusAt: 0,
        statusRefsEpoch: -1,
        statusWorktreeEpoch: -1,
        refresher: createCoalescer(() => track(runRefresh(created))),
        retainers: new Set(),
        watcher: null,
        watcherGitDir: null,
        watcherStarting: false,
        fetching: null,
        operation: null,
        commitLoads: new Map(),
        commitCache: new Map(),
        fileDiffLoads: new Map(),
        fileDiffCache: new Map(),
        changesLoads: new Map(),
        changesCache: null,
        branchesLoads: new Map(),
        branchesCache: null,
        incomingLoads: new Map(),
        incomingCache: { refsEpoch: -1, entries: new Map() },
        calls: new Map(),
        baseline: null,
        reportedPullRequests: new Set(),
        pullRequest: null,
        announcedPullRequest: null,
        branchPullRequests: EMPTY_BRANCH_PULL_REQUESTS,
        poller: createCoalescer(() => track(runPoll(created))),
        pollForce: false,
        lastPollAt: 0,
        pollTimer: null,
        pollFailures: 0,
        editRefreshTimer: null,
        evictTimer: null,
        logged: new Map(),
      }
      projects.set(key, created)
      state = created
    }
    return state
  }

  const isLive = (state: ProjectState): boolean => !disposed && state.retainers.size > 0

  // Tools

  function getTools(): Promise<GitTools> {
    if (toolsPromise) return toolsPromise
    const probe = probeTools(exec, homedir()).then((tools) => {
      // A probe outdated by a new environment while it ran keeps out of the newer one's way.
      if (toolsPromise === probe) currentTools = tools
      return tools
    })
    toolsPromise = probe
    return probe
  }

  function setTools(tools: GitTools): void {
    const differs = currentTools === null || !sameJson(currentTools, tools)
    currentTools = tools
    toolsPromise = Promise.resolve(tools)
    if (differs) toolsChanged.emit(tools)
  }

  function markGitMissing(): void {
    if (currentTools && currentTools.git.found) {
      setTools({ ...currentTools, git: { found: false, version: null } })
    }
  }

  // Status

  function dedupeInFlight<T>(
    loads: Map<string, Promise<T>>,
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const existing = loads.get(key)
    if (existing) return existing
    const promise = track(run()).finally(() => {
      if (loads.get(key) === promise) loads.delete(key)
    })
    loads.set(key, promise)
    return promise
  }

  function bumpRefsEpoch(state: ProjectState): void {
    state.refsEpoch += 1
    state.branchesCache = null
    if (state.incomingCache.entries.size > 0) state.incomingCache.entries.clear()
    state.incomingCache.refsEpoch = -1
  }

  function bumpWorktreeEpoch(state: ProjectState): void {
    state.worktreeEpoch += 1
    state.changesCache = null
  }

  function hasLiveRecursiveWatcher(state: ProjectState): boolean {
    return state.watcher?.alive === true && state.watcher.mode === 'recursive'
  }

  function repoKeyOf(state: ProjectState): string | null {
    const github = state.status?.remote?.github
    return github ? `${github.owner.toLowerCase()}/${github.repo.toLowerCase()}` : null
  }

  function isStatusFresh(state: ProjectState): boolean {
    return (
      state.status !== null &&
      !state.status.stale &&
      hasLiveRecursiveWatcher(state) &&
      state.statusRefsEpoch === state.refsEpoch &&
      state.statusWorktreeEpoch === state.worktreeEpoch &&
      now() - state.statusAt < STATUS_FRESH_MS
    )
  }

  function snapshotOf(state: ProjectState): Snapshot | null {
    return state.status ? { status: state.status, seq: state.seq } : null
  }

  async function runRefresh(state: ProjectState): Promise<Snapshot> {
    const startRefsEpoch = state.refsEpoch
    const startWorktreeEpoch = state.worktreeEpoch
    const watcherAlive = hasLiveRecursiveWatcher(state)
    let next: GitStatus
    let fingerprint = state.fingerprint
    let failed = false
    try {
      const read = await readStatus({
        projectPath: state.projectPath,
        exec,
        cache: state.cache,
        now,
        refsEpoch: startRefsEpoch,
        watcherAlive,
      })
      next = read.status
      fingerprint = read.fingerprint
      logChange(state, 'status', 'warn', null)
    } catch (error) {
      if (disposed)
        return snapshotOf(state) ?? { status: emptyStatus(state.projectPath, now()), seq: 0 }
      failed = true
      next = failedStatus(state, error)
    }
    return commitStatus(state, next, fingerprint, startRefsEpoch, startWorktreeEpoch, failed)
  }

  function failedStatus(state: ProjectState, error: unknown): GitStatus {
    const missing = error instanceof CommandError && error.result.failure === 'not-found'
    if (missing) markGitMissing()
    logChange(state, 'status', 'warn', `Could not read the git status: ${messageOf(error)}`)
    if (state.status) return { ...state.status, stale: true, updatedAt: now() }
    return { ...emptyStatus(state.projectPath, now()), stale: !missing }
  }

  function commitStatus(
    state: ProjectState,
    next: GitStatus,
    fingerprint: string,
    startRefsEpoch: number,
    startWorktreeEpoch: number,
    failed: boolean,
  ): Snapshot {
    const previous = state.status
    const edited = fingerprint !== state.fingerprint
    const refsChanged = !failed && hasObservedRefsChange(previous, next)
    const worktreeChanged =
      !failed && previous !== null && (edited || !sameJson(previous.changes, next.changes))

    if (refsChanged) {
      if (state.refsEpoch === startRefsEpoch) {
        bumpRefsEpoch(state)
        state.statusRefsEpoch = state.refsEpoch
      } else {
        state.statusRefsEpoch = startRefsEpoch
      }
    } else {
      state.statusRefsEpoch = startRefsEpoch
    }

    if (worktreeChanged) {
      if (state.worktreeEpoch === startWorktreeEpoch) {
        bumpWorktreeEpoch(state)
        state.statusWorktreeEpoch = state.worktreeEpoch
      } else {
        state.statusWorktreeEpoch = startWorktreeEpoch
      }
    } else {
      state.statusWorktreeEpoch = startWorktreeEpoch
    }

    state.statusAt = failed ? 0 : now()
    state.status = next
    state.fingerprint = fingerprint
    state.seq += 1
    const snapshot = { status: next, seq: state.seq }
    if (previous === null || edited || !sameStatus(previous, next)) changed.emit(next)
    if (isLive(state)) {
      ensureWatcher(state, next)
      triggerPullRequests(state, previous, next)
    }
    return snapshot
  }

  /** Read-only join: reuses an in-flight refresh when no invalidation happened since it began. */
  function joinRefresh(state: ProjectState): Promise<Snapshot> {
    return state.refresher.joinOrRun()
  }

  /** Change-triggered refresh: advances version and schedules a follow-up if one is in flight. */
  function invalidateRefresh(state: ProjectState): Promise<Snapshot> {
    return state.refresher.invalidateAndRun()
  }

  function refreshInBackground(state: ProjectState): void {
    background(invalidateRefresh(state))
  }

  // Watching

  function applyWatcherDirty(state: ProjectState, change: GitDirChange): void {
    if (change.refs) bumpRefsEpoch(state)
    if (change.worktree) bumpWorktreeEpoch(state)
  }

  function ensureWatcher(state: ProjectState, status: GitStatus): void {
    if (!status.repo) {
      closeWatcher(state)
      return
    }
    const gitDir = status.repo.gitDir
    if (state.watcher?.alive && state.watcherGitDir === gitDir) return
    if (state.watcherStarting) return
    closeWatcher(state)
    state.watcherStarting = true
    const commonDir = state.cache.repo?.commonDir ?? gitDir
    void watchGitDir({
      gitDir,
      commonDir,
      debounceMs: options.debounceMs,
      watch: options.watch,
      onDirty: (change) => applyWatcherDirty(state, change),
      onChange: () => refreshInBackground(state),
      onError: (error) =>
        logChange(state, 'watch', 'warn', `Watching the git dir failed: ${error.message}`),
    })
      .then((watcher) => {
        if (isLive(state)) {
          state.watcher = watcher
          state.watcherGitDir = gitDir
          // Invalidate pre-watcher caches so entries read before attach are not trusted as watcher-verified.
          bumpRefsEpoch(state)
          bumpWorktreeEpoch(state)
        } else {
          watcher.close()
        }
      })
      .catch((error: unknown) =>
        logChange(state, 'watch', 'warn', `Could not watch the git dir: ${messageOf(error)}`),
      )
      .finally(() => {
        state.watcherStarting = false
      })
  }

  function closeWatcher(state: ProjectState): void {
    state.watcher?.close()
    state.watcher = null
    state.watcherGitDir = null
  }

  function clearEvictTimer(state: ProjectState): void {
    if (state.evictTimer !== null) {
      clearTimeout(state.evictTimer)
      state.evictTimer = null
    }
  }

  function scheduleEvict(state: ProjectState): void {
    clearEvictTimer(state)
    if (disposed) return
    state.evictTimer = setTimeout(() => {
      state.evictTimer = null
      evictIfIdle(state)
    }, IDLE_PROJECT_EVICT_MS)
    state.evictTimer.unref()
  }

  function clearEditRefreshTimer(state: ProjectState): void {
    if (state.editRefreshTimer !== null) {
      clearTimeout(state.editRefreshTimer)
      state.editRefreshTimer = null
    }
  }

  /** Drops heavy per-project caches when a project goes idle so closed worktrees stay slim. */
  function clearHeavyCaches(state: ProjectState): void {
    state.commitCache.clear()
    state.fileDiffCache.clear()
    state.changesCache = null
    state.branchesCache = null
    state.incomingCache.entries.clear()
  }

  /** Reclaims unretained idle project entries after the idle grace period. */
  function evictIfIdle(state: ProjectState): void {
    if (disposed || state.retainers.size > 0) return
    pruneCalls(state)
    if (state.operation !== null || state.fetching !== null || state.calls.size > 0) {
      scheduleEvict(state)
      return
    }
    clearEditRefreshTimer(state)
    clearHeavyCaches(state)
    state.logged.clear()
    state.reportedPullRequests.clear()
    for (const [key, entry] of projects) {
      if (entry === state) projects.delete(key)
    }
  }

  function scheduleEditRefresh(state: ProjectState): void {
    if (disposed) return
    bumpWorktreeEpoch(state)
    clearEditRefreshTimer(state)
    state.editRefreshTimer = setTimeout(() => {
      state.editRefreshTimer = null
      if (disposed) return
      bumpWorktreeEpoch(state)
      refreshInBackground(state)
    }, EDIT_TOOL_REFRESH_DEBOUNCE_MS)
    state.editRefreshTimer.unref()
  }

  function goLive(state: ProjectState): void {
    clearEvictTimer(state)
    if (state.status?.repo) ensureWatcher(state, state.status)
    // First retain -> goLive uses read-only join so an immediate status() shares the same run.
    background(joinRefresh(state).then(() => requestPoll(state, false)))
  }

  function stopLive(state: ProjectState): void {
    closeWatcher(state)
    if (state.pollTimer !== null) clearTimeout(state.pollTimer)
    state.pollTimer = null
    clearEditRefreshTimer(state)
    clearHeavyCaches(state)
    scheduleEvict(state)
  }

  // Pull requests

  function triggerPullRequests(
    state: ProjectState,
    previous: GitStatus | null,
    next: GitStatus,
  ): void {
    const branchChanged = previous !== null && previous.head.branch !== next.head.branch
    const githubChanged =
      previous !== null && !sameJson(previous.remote?.github ?? null, next.remote?.github ?? null)
    if (branchChanged || githubChanged) resetPullRequest(state)
    const pushed =
      previous?.upstream != null &&
      next.upstream?.name === previous.upstream.name &&
      next.upstream.ahead < previous.upstream.ahead
    if (previous === null || branchChanged || githubChanged || pushed) {
      background(requestPoll(state, true))
    }
  }

  function requestPoll(state: ProjectState, force: boolean): Promise<void> {
    if (disposed) return Promise.resolve()
    if (!force && now() - state.lastPollAt < PULL_REQUEST_MIN_INTERVAL_MS) return Promise.resolve()
    if (force) {
      state.pollForce = true
      const repoKey = repoKeyOf(state)
      if (repoKey !== null && (branchListCache.has(repoKey) || branchListLoads.has(repoKey))) {
        invalidateBranchListCache(repoKey)
      }
    }
    return state.poller.request()
  }

  /** Shares a 30s cache & single-flight `gh pr list` across worktrees of the same GitHub repo. */
  async function loadSharedBranchPullRequests(
    repoKey: string,
    projectPath: string,
    force = false,
  ): Promise<Awaited<ReturnType<typeof listBranchPullRequests>>> {
    const currentEpoch = branchListEpoch.get(repoKey) ?? 0
    if (!force) {
      const cached = branchListCache.get(repoKey)
      if (cached && now() - cached.at < PULL_REQUEST_MIN_INTERVAL_MS) {
        return { ok: true, value: cached.value }
      }
    }
    const existing = branchListLoads.get(repoKey)
    if (existing && (!force || existing.epoch >= currentEpoch)) {
      return existing.promise
    }
    const epoch = currentEpoch
    const load = listBranchPullRequests(exec, projectPath)
      .then((outcome) => {
        if (outcome.ok && (branchListEpoch.get(repoKey) ?? 0) === epoch) {
          branchListCache.set(repoKey, { at: now(), value: outcome.value })
          while (branchListCache.size > 64) {
            const oldest = branchListCache.keys().next().value
            if (oldest === undefined) break
            branchListCache.delete(oldest)
          }
        }
        return outcome
      })
      .finally(() => {
        if (branchListLoads.get(repoKey)?.promise === load) branchListLoads.delete(repoKey)
      })
    branchListLoads.set(repoKey, { epoch, promise: load })
    return load
  }

  async function runPoll(state: ProjectState): Promise<void> {
    const force = state.pollForce
    state.pollForce = false
    state.lastPollAt = now()
    const status = state.status
    const github = status?.remote?.github
    if (!status?.repo || !github) {
      clearPullRequests(state)
      return
    }
    const tools = await getTools()
    if (tools.gh.state !== 'ready' || disposed) return

    const branch = status.head.branch
    const repoKey = `${github.owner.toLowerCase()}/${github.repo.toLowerCase()}`
    const [view, list] = await Promise.all([
      branch === null ? null : viewCurrentPullRequest(exec, state.projectPath),
      loadSharedBranchPullRequests(repoKey, state.projectPath, force),
    ])
    if (disposed) return

    const sameBranch = state.status?.head.branch === branch
    if (branch === null) {
      applyCurrentPullRequest(state, null, null)
    } else if (view?.ok && sameBranch) {
      applyCurrentPullRequest(state, branch, view.value)
    }
    if (view?.ok === false) noteGhFailure(state, 'pr view', view)
    else if (view) logChange(state, 'gh pr view', 'warn', null)
    if (list.ok) {
      logChange(state, 'gh pr list', 'warn', null)
      setBranchPullRequests(state, list.value)
    } else {
      noteGhFailure(state, 'pr list', list)
    }

    const failed = view?.ok === false || !list.ok
    state.pollFailures = failed ? state.pollFailures + 1 : 0

    if (isLive(state)) {
      if (state.pollTimer !== null) clearTimeout(state.pollTimer)
      const delay =
        state.pollFailures > 0
          ? Math.min(
              GH_POLL_FAILURE_BASE_MS * 2 ** (state.pollFailures - 1),
              GH_POLL_FAILURE_MAX_MS,
            )
          : nextPollDelayMs(state.pullRequest?.value ?? null)
      state.pollTimer = setTimeout(() => {
        state.pollTimer = null
        background(requestPoll(state, true))
      }, delay)
      state.pollTimer.unref()
    }
  }

  function noteGhFailure(
    state: ProjectState,
    what: string,
    outcome: { ok: false; reason: 'not-installed' | 'failed'; log: string },
  ): void {
    if (outcome.reason === 'not-installed' && currentTools?.gh.state === 'ready') {
      setTools({ ...currentTools, gh: { state: 'not-installed', version: null, account: null } })
    }
    logChange(state, `gh ${what}`, 'warn', `gh ${what} failed: ${outcome.log}`)
  }

  function applyCurrentPullRequest(
    state: ProjectState,
    branch: string | null,
    value: PullRequest | null,
  ): void {
    state.pullRequest = { branch, value }
    announcePullRequest(state, value)
  }

  function announcePullRequest(state: ProjectState, value: PullRequest | null): void {
    if (sameJson(state.announcedPullRequest, value)) return
    state.announcedPullRequest = value
    pullRequestChanged.emit(state.projectPath, value)
  }

  // The previous branch's pull request must not show on the new branch while gh answers.
  function resetPullRequest(state: ProjectState): void {
    state.pullRequest = null
    announcePullRequest(state, null)
  }

  function setBranchPullRequests(state: ProjectState, map: Map<string, BranchPullRequest>): void {
    if (sameJson([...state.branchPullRequests], [...map])) return
    state.branchPullRequests = map
    branchPullRequestsChanged.emit(state.projectPath)
  }

  function clearPullRequests(state: ProjectState): void {
    resetPullRequest(state)
    if (state.branchPullRequests.size > 0) {
      state.branchPullRequests = EMPTY_BRANCH_PULL_REQUESTS
      branchPullRequestsChanged.emit(state.projectPath)
    }
  }

  async function loadPullRequest(url: string): Promise<PullRequest> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') {
      throw new Error(t('git.ghSignedOut'))
    }
    const outcome = await viewPullRequestByUrl(exec, url, homedir())
    if (!outcome.ok) throw new Error(outcome.message)
    const previous = pullRequestCache.get(url)?.value
    pullRequestCache.set(url, { at: now(), value: outcome.value })
    trimCache(pullRequestCache)
    if (!previous || !sameJson(previous, outcome.value)) {
      referenceChanged.emit(url, { kind: 'pull', pullRequest: outcome.value })
    }
    return outcome.value
  }

  async function loadIssue(url: string): Promise<IssueLookup> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
    const outcome = await viewIssueByUrl(exec, url, homedir())
    if (!outcome.ok) throw new Error(outcome.message)
    const value: IssueLookup =
      'pullRequestUrl' in outcome.value
        ? { kind: 'pull', pullRequest: await api.pullRequest(outcome.value.pullRequestUrl) }
        : { kind: 'issue', issue: outcome.value }
    const previous = issueCache.get(url)?.value
    issueCache.set(url, { at: now(), value })
    trimCache(issueCache)
    if (!previous || !sameJson(previous, value)) referenceChanged.emit(url, value)
    return value
  }

  function trimCache(cache: Map<string, unknown>): void {
    while (cache.size > PULL_REQUEST_CACHE_SIZE) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function knownPullRequest(url: string): KnownPullRequest | null {
    const of = (pr: PullRequest): KnownPullRequest => ({
      state: pr.state,
      failing: isLivePullRequest(pr) && pr.checks.state === 'failing',
    })
    // The newest answer wins; on a tie, the branch's own, then the cache, then the list.
    let best: { at: number; known: KnownPullRequest } | null = null
    const consider = (at: number, known: KnownPullRequest): void => {
      if (best === null || at > best.at) {
        best = { at, known }
      }
    }
    for (const state of projects.values()) {
      const current = state.pullRequest?.value
      if (current?.url === url) consider(state.lastPollAt, of(current))
    }
    const cached = pullRequestCache.get(url)
    if (cached) consider(cached.at, of(cached.value))
    for (const state of projects.values()) {
      for (const pr of state.branchPullRequests.values()) {
        if (pr.url === url) {
          consider(state.lastPollAt, { state: pr.state, failing: pr.failing })
        }
      }
    }
    const newest = best as { at: number; known: KnownPullRequest } | null
    const stale =
      newest !== null &&
      (newest.known.state === 'open' || newest.known.state === 'draft') &&
      now() - newest.at >= REFERENCE_REFRESH_MS
    if (newest !== null && !stale) return newest.known
    const missed = unreadablePullRequests.get(url)
    if (
      !disposed &&
      currentTools?.gh.state !== 'not-installed' &&
      currentTools?.gh.state !== 'signed-out' &&
      pullRequestLoads.size < MAX_KNOWN_PR_BACKGROUND_LOADS &&
      !pullRequestLoads.has(url) &&
      (missed === undefined || now() - missed >= UNREADABLE_RETRY_MS)
    ) {
      api.pullRequest(url).then(
        () => unreadablePullRequests.delete(url),
        () => unreadablePullRequests.set(url, now()),
      )
    }
    return newest?.known ?? null
  }

  async function loadAvatarUrl(login: string): Promise<string | null> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
    const outcome = await viewAvatarUrl(exec, login, homedir())
    if (!outcome.ok) throw new Error(outcome.message)
    avatarUrls.set(login, outcome.value)
    while (avatarUrls.size > AVATAR_URL_CACHE_SIZE) {
      const oldest = avatarUrls.keys().next().value
      if (oldest === undefined) break
      avatarUrls.delete(oldest)
    }
    return outcome.value
  }

  // Fetch

  function fetchProject(state: ProjectState): Promise<GitOperation> {
    if (state.operation) return Promise.reject(busy())
    state.fetching ??= track(runFetch(state)).finally(() => {
      state.fetching = null
    })
    return state.fetching
  }

  async function runFetch(state: ProjectState): Promise<GitOperation> {
    const result = await exec('git', ['fetch', '--prune'], {
      cwd: state.projectPath,
      timeoutMs: FETCH_TIMEOUT_MS,
    })
    bumpRefsEpoch(state)
    if (result.failure !== null || result.code !== 0) {
      throw new Error(
        result.failure === 'timeout'
          ? `git fetch timed out after ${FETCH_TIMEOUT_MS / 1000} s`
          : result.stderr.trim() || failureText(result),
      )
    }
    return { status: (await invalidateRefresh(state)).status, log: logOf(result) }
  }

  // Writes

  function busy(): HostError {
    return new HostError('busy', t('git.busy'))
  }

  /** Runs one write at a time per project, then refreshes and returns the status with its value. */
  function locked<T>(
    state: ProjectState,
    run: (status: GitStatus) => Promise<T>,
  ): Promise<{ status: GitStatus; value: T }> {
    if (state.operation || state.fetching) return Promise.reject(busy())
    const work = (async (): Promise<{ status: GitStatus; value: T }> => {
      const before = (await invalidateRefresh(state)).status
      try {
        const value = await run(before)
        bumpRefsEpoch(state)
        bumpWorktreeEpoch(state)
        const after = await invalidateRefresh(state)
        const repoKey = repoKeyOf(state)
        invalidateBranchListCache(repoKey)
        if (isLive(state)) background(requestPoll(state, true))
        return { status: after.status, value }
      } catch (error) {
        // What the failure left behind, such as a half-made remote, shows at once.
        bumpRefsEpoch(state)
        bumpWorktreeEpoch(state)
        refreshInBackground(state)
        throw error
      } finally {
        // Released before the caller hears back, so its next request is not refused.
        state.operation = null
      }
    })()
    // The caller handles the rejection; the lock only needs to know that one is running.
    state.operation = track(work).then(
      () => undefined,
      () => undefined,
    )
    return work
  }

  function exclusive(
    state: ProjectState,
    run: (status: GitStatus) => Promise<string>,
  ): Promise<GitOperation> {
    return locked(state, run).then(({ status, value }) => ({ status, log: value }))
  }

  /** Refuses what the interface never offers: a detached or unborn head, a merge in progress. */
  function checkBranch(status: GitStatus): string {
    if (!status.repo) throw new Error(t('git.notRepository'))
    if (status.operation) throw new Error(t('git.operationInProgress'))
    if (status.head.detached || status.head.branch === null) throw new Error(t('git.noBranch'))
    return status.head.branch
  }

  /** Refuses to touch the working tree while a merge, a rebase or a conflict is unfinished. */
  function checkWorkingTree(status: GitStatus): string {
    if (!status.repo) throw new Error(t('git.notRepository'))
    if (status.operation) throw new Error(t('git.operationInProgress'))
    if (status.changes.conflicted > 0) throw new Error(t('git.conflicts'))
    return status.repo.root
  }

  /**
   * The current changes `paths` name, each by its path or by a rename's old path, as the host
   * reads them now; refuses a path that names none, a conflicted file, a nested repository and
   * a submodule.
   */
  async function selectChanges(status: GitStatus, paths: string[]): Promise<ChangedFile[]> {
    const { files: changes, submodules } = await readChanges(
      exec,
      status.projectPath,
      status.head.oid === null,
    )
    const byPath = new Map(changes.map((file) => [file.path, file]))
    const byOldPath = new Map(
      changes.flatMap((file) =>
        file.status === 'renamed' && file.oldPath !== null ? [[file.oldPath, file] as const] : [],
      ),
    )
    const selected = new Set<ChangedFile>()
    for (const path of paths) {
      const file = byPath.get(path) ?? byOldPath.get(path)
      if (!file) throw new Error(t('git.notAChange', { path }))
      if (file.status === 'conflicted') throw new Error(t('git.conflicts'))
      // git status lists a repository inside the working tree as its folder. A submodule is one
      // too: removing a new one's entry would delete its working tree, uncommitted work included.
      if ((file.status === 'untracked' && file.path.endsWith('/')) || submodules.has(file.path)) {
        throw new Error(t('git.nestedRepository', { path: file.path }))
      }
      selected.add(file)
    }
    return [...selected]
  }

  /** The status's push target, or why there is none, as the interface says it. */
  function pushTarget(status: GitStatus): Extract<PushTarget, { kind: 'remote' }> {
    const to = status.push
    switch (to?.kind) {
      case 'remote':
        return to
      case 'localUpstream':
        throw new Error(t('git.localUpstream'))
      case 'otherName':
        throw new Error(t('git.otherName', { upstream: to.upstream }))
      case 'unknownRemote':
        throw new Error(t('git.unknownRemote'))
      default:
        throw new Error(t('git.noRemote'))
    }
  }

  async function requireGh(): Promise<void> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
  }

  async function knownStatus(state: ProjectState): Promise<GitStatus> {
    return state.status ?? (await joinRefresh(state)).status
  }

  async function runBackgroundFetch(): Promise<void> {
    if (backgroundFetching) return
    backgroundFetching = true
    try {
      for (const state of [...projects.values()]) {
        if (disposed || !isLive(state) || !state.status?.remote || state.operation) continue
        try {
          await fetchProject(state)
          logChange(state, 'fetch', 'info', null)
        } catch (error) {
          logChange(state, 'fetch', 'info', `Background fetch failed: ${messageOf(error)}`)
        }
      }
    } finally {
      backgroundFetching = false
    }
  }

  // Tool calls

  const callKey = (sessionId: string, toolCallId: string): string => `${sessionId}\0${toolCallId}`

  function pruneCalls(state: ProjectState): void {
    const cutoff = now() - STALE_CALL_MS
    for (const [key, call] of state.calls) {
      if (call.startedAt < cutoff) state.calls.delete(key)
    }
  }

  async function handleToolEnd(
    state: ProjectState,
    call: ToolCall | undefined,
    sessionId: string,
    outcome: ToolCallOutcome,
  ): Promise<void> {
    const knownNoPullRequest =
      state.pullRequest?.value === null ? state.pullRequest.branch : undefined
    bumpWorktreeEpoch(state)
    const after = await invalidateRefresh(state)
    if (disposed || !call?.before || call.contested) return

    // Parallel calls of one session share the baseline so a change is reported once.
    const prior = state.baseline
    const before = prior && prior.seq > call.before.seq ? prior : call.before
    if (!prior || after.seq > prior.seq) state.baseline = after
    if (after.seq <= before.seq) return

    let newCommits: Awaited<ReturnType<typeof listNewCommits>> = []
    const to = after.status.head.oid
    if (to !== null && to !== before.status.head.oid) {
      try {
        newCommits = await listNewCommits(
          exec,
          state.projectPath,
          before.status.head.oid,
          to,
          Math.floor(call.startedAt / 1000),
        )
      } catch (error) {
        logChange(state, 'commits', 'warn', `Could not list new commits: ${messageOf(error)}`)
      }
    }

    const events = computeGitEvents({
      before: before.status,
      after: after.status,
      newCommits,
      output: outcome.output,
      tool: {
        toolKind: outcome.toolKind,
        status: outcome.status,
        title: outcome.title,
        rawInput: outcome.rawInput,
      },
    })
    const fresh = events.filter((event) => {
      if (event.event !== 'pull_request') return true
      if (state.reportedPullRequests.has(event.url)) return false
      state.reportedPullRequests.add(event.url)
      return true
    })
    if (fresh.length > 0 && !disposed) sessionEvents.emit(sessionId, fresh)

    // A pull request opened some other way shows up only once gh has been asked.
    const branch = after.status.head.branch
    if (branch !== null && knownNoPullRequest === branch && fresh.some((e) => e.event === 'push')) {
      await requestPoll(state, true)
      const opened = state.pullRequest
      if (
        !disposed &&
        opened?.branch === branch &&
        opened.value &&
        !state.reportedPullRequests.has(opened.value.url)
      ) {
        state.reportedPullRequests.add(opened.value.url)
        sessionEvents.emit(sessionId, [
          { kind: 'git', event: 'pull_request', url: opened.value.url },
        ])
      }
    }
  }

  const api: GitServiceApi = {
    async status(projectPath) {
      const state = projectFor(projectPath)
      if (isStatusFresh(state)) {
        if (isLive(state)) background(requestPoll(state, false))
        return state.status!
      }
      const snapshot = await joinRefresh(state)
      if (isLive(state)) background(requestPoll(state, false))
      return snapshot.status
    },

    retain(projectPath, subscriberId) {
      try {
        const state = projectFor(projectPath)
        const wasLive = isLive(state)
        state.retainers.add(subscriberId)
        if (!wasLive) goLive(state)
      } catch (error) {
        log('warn', `Could not retain ${projectPath}: ${messageOf(error)}`)
      }
    },

    release(projectPath, subscriberId) {
      const state = lookup(projectPath)
      if (!state?.retainers.delete(subscriberId)) return
      if (state.retainers.size === 0) stopLive(state)
    },

    watchReferences(subscriberId, urls) {
      if (disposed) return
      references.watch(
        subscriberId,
        urls.filter((url) => GITHUB_PULL_REQUEST_URL.test(url) || GITHUB_ISSUE_URL.test(url)),
      )
    },

    referenceWatchers: references.watchers,

    releaseAll(subscriberId) {
      references.release(subscriberId)
      for (const state of projects.values()) {
        if (state.retainers.delete(subscriberId) && state.retainers.size === 0) stopLive(state)
      }
    },

    fetch(projectPath) {
      try {
        return fetchProject(projectFor(projectPath))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },

    pull(projectPath) {
      return exclusive(projectFor(projectPath), (status) => {
        checkBranch(status)
        if (!status.upstream) throw new Error(t('git.noUpstream'))
        if (status.upstream.ahead > 0 && status.upstream.behind > 0) {
          throw new Error(t('git.diverged', { upstream: status.upstream.name }))
        }
        return pull(exec, status.projectPath)
      })
    },

    push(projectPath, expected) {
      return exclusive(projectFor(projectPath), (status) => {
        const branch = checkBranch(status)
        const to = pushTarget(status)
        if (to.remote !== expected.remote || to.branch !== expected.branch) {
          throw new Error(t('git.pushTargetChanged', { target: `${to.remote}/${to.branch}` }))
        }
        // Behind matters only when the push goes to the upstream itself.
        const upstream = status.upstream
        if (upstream && upstream.name === `${to.remote}/${to.branch}` && upstream.behind > 0) {
          throw new Error(
            t(upstream.ahead > 0 ? 'git.diverged' : 'git.pullFirst', { upstream: upstream.name }),
          )
        }
        return push(exec, status.projectPath, branch, to)
      })
    },

    publish(projectPath, name, visibility) {
      return exclusive(projectFor(projectPath), async (status) => {
        checkBranch(status)
        if (status.push?.kind !== 'noRemote') throw new Error(t('git.remoteExists'))
        await requireGh()
        return publishRepository(exec, status.repo!.root, name, visibility)
      })
    },

    switchBranch(projectPath, branch, create) {
      return exclusive(projectFor(projectPath), (status) => {
        checkWorkingTree(status)
        return switchBranch(exec, status.projectPath, branch, create)
      })
    },

    publishBranch(projectPath, remote) {
      return exclusive(projectFor(projectPath), async (status) => {
        const branch = checkBranch(status)
        if (status.upstream) {
          throw new Error(t('git.alreadyPublished', { upstream: status.upstream.name }))
        }
        const remotes = await readRemotes(exec, status.projectPath)
        if (!remotes.some((known) => known.name === remote)) {
          throw new Error(t('git.remoteNotFound', { remote }))
        }
        return push(exec, status.projectPath, branch, { remote, branch, setUpstream: true })
      })
    },

    commitChanges(projectPath, message, paths) {
      return exclusive(projectFor(projectPath), async (status) => {
        const root = checkWorkingTree(status)
        return commitFiles(exec, root, message, await selectChanges(status, paths))
      })
    },

    discardChanges(projectPath, paths) {
      return exclusive(projectFor(projectPath), async (status) => {
        const root = checkWorkingTree(status)
        return discardFiles(exec, root, await selectChanges(status, paths))
      })
    },

    async createPullRequest(projectPath, draft) {
      const state = projectFor(projectPath)
      const { value } = await locked(state, async (status) => {
        await requireGh()
        checkBranch(status)
        const base = status.remote?.github
        const to = status.push
        if (!base || to?.kind !== 'remote' || to.setUpstream || !to.github) {
          throw new Error(t('git.notOnGithub'))
        }
        const sameRepo = to.github.owner === base.owner && to.github.repo === base.repo
        if (sameRepo && to.branch === draft.base) throw new Error(t('git.sameBranch'))
        const created = await createPullRequest(exec, state.projectPath, {
          ...draft,
          repo: `${base.owner}/${base.repo}`,
          head: sameRepo ? to.branch : `${to.github.owner}:${to.branch}`,
        })
        return { url: created.url, head: to.branch }
      })
      try {
        return await api.pullRequest(value.url)
      } catch (error) {
        // The pull request exists; only its details are missing until the next poll.
        logChange(state, 'gh pr view', 'warn', `gh pr view failed: ${messageOf(error)}`)
        return createdPullRequest(value.url, value.head, draft, now())
      }
    },

    async commit(projectPath, oid) {
      const state = projectFor(projectPath)
      await knownStatus(state)
      const immutableKey = HEX_40_RE.test(oid) ? oid.toLowerCase() : null
      if (immutableKey !== null) {
        const cached = lruGet(state.commitCache, immutableKey)
        if (cached) return cached
      }
      const loadKey = immutableKey ?? `ref:${state.refsEpoch}:${oid}`
      return dedupeInFlight(state.commitLoads, loadKey, async () => {
        const details = await readCommitDetails(exec, state.projectPath, oid)
        if (immutableKey !== null) {
          lruSet(state.commitCache, immutableKey, details, COMMIT_CACHE_SIZE)
        }
        return details
      })
    },

    async changes(projectPath) {
      const state = projectFor(projectPath)
      const status = await knownStatus(state)
      if (!status.repo) return []
      const { seq, fingerprint, refsEpoch, worktreeEpoch } = state
      const watcherLiveAtStart = hasLiveRecursiveWatcher(state)
      const cached = state.changesCache
      if (
        watcherLiveAtStart &&
        cached &&
        cached.seq === seq &&
        cached.fingerprint === fingerprint &&
        cached.refsEpoch === refsEpoch &&
        cached.worktreeEpoch === worktreeEpoch &&
        now() - cached.at < STATUS_FRESH_MS
      ) {
        return cached.files
      }
      const loadKey = `${seq}\0${fingerprint}\0${refsEpoch}\0${worktreeEpoch}`
      return dedupeInFlight(state.changesLoads, loadKey, async () => {
        const files = (await readChanges(exec, state.projectPath, status.head.oid === null)).files
        if (
          watcherLiveAtStart &&
          hasLiveRecursiveWatcher(state) &&
          state.seq === seq &&
          state.fingerprint === fingerprint &&
          state.refsEpoch === refsEpoch &&
          state.worktreeEpoch === worktreeEpoch
        ) {
          state.changesCache = {
            seq,
            fingerprint,
            refsEpoch,
            worktreeEpoch,
            at: now(),
            files,
          }
        }
        return files
      })
    },

    async commitContext(projectPath, paths) {
      const state = projectFor(projectPath)
      const status = await knownStatus(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const files = await selectChanges(status, paths)
      return readCommitContext(exec, status.repo.root, files, status.head.oid === null)
    },

    async pullRequestContext(projectPath, base) {
      const state = projectFor(projectPath)
      const status = await knownStatus(state)
      if (!status.repo || status.head.oid === null) throw new Error(t('git.notRepository'))
      const baseRef =
        base === status.defaultBranch && status.base !== null ? status.base.name : base
      return readPullRequestContext(exec, status.repo.root, {
        branch: status.head.branch ?? status.head.oid.slice(0, 7),
        base,
        baseRef,
      })
    },

    async incoming(projectPath, from) {
      const state = projectFor(projectPath)
      const status =
        state.status !== null && state.statusRefsEpoch === state.refsEpoch
          ? state.status
          : (await joinRefresh(state)).status
      const ref = from === 'upstream' ? status.upstream?.name : status.base?.name
      if (!status.repo || !ref || status.head.oid === null) return []
      const epoch = state.refsEpoch
      const watcherLiveAtStart = hasLiveRecursiveWatcher(state)
      const entryKey = `${from}\0${ref}\0${status.head.oid}`
      if (watcherLiveAtStart && state.incomingCache.refsEpoch === epoch) {
        const cached = state.incomingCache.entries.get(entryKey)
        if (cached) return cached
      }
      return dedupeInFlight(state.incomingLoads, `${epoch}\0${entryKey}`, async () => {
        const commits = await readIncoming(exec, state.projectPath, ref)
        if (watcherLiveAtStart && hasLiveRecursiveWatcher(state) && state.refsEpoch === epoch) {
          if (state.incomingCache.refsEpoch !== epoch) {
            state.incomingCache.entries.clear()
            state.incomingCache.refsEpoch = epoch
          }
          state.incomingCache.entries.set(entryKey, commits)
        }
        return commits
      })
    },

    async fileDiff(projectPath, path, oldPath, ref) {
      const state = projectFor(projectPath)
      const status = await knownStatus(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const unborn = status.head.oid === null
      if (ref !== null) {
        const immutable = HEX_40_RE.test(ref)
        const startEpoch = state.refsEpoch
        const watcherLiveAtStart = hasLiveRecursiveWatcher(state)
        const cacheKey = immutable
          ? `${ref.toLowerCase()}\0${path}\0${oldPath ?? ''}`
          : `ref:${startEpoch}\0${ref}\0${path}\0${oldPath ?? ''}`
        if (immutable || watcherLiveAtStart) {
          const cached = lruGet(state.fileDiffCache, cacheKey)
          if (cached) return cached
        }
        return dedupeInFlight(state.fileDiffLoads, cacheKey, async () => {
          const diff = await readFileDiff(exec, status.repo!.root, path, oldPath, ref, unborn)
          if (
            immutable ||
            (watcherLiveAtStart && hasLiveRecursiveWatcher(state) && state.refsEpoch === startEpoch)
          ) {
            lruSet(state.fileDiffCache, cacheKey, diff, FILE_DIFF_CACHE_SIZE)
          }
          return diff
        })
      }
      const loadKey = `wt:${state.seq}\0${state.worktreeEpoch}\0${path}\0${oldPath ?? ''}`
      return dedupeInFlight(state.fileDiffLoads, loadKey, () =>
        readFileDiff(exec, status.repo!.root, path, oldPath, null, unborn),
      )
    },

    async branches(projectPath) {
      const state = projectFor(projectPath)
      const status = await knownStatus(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const epoch = state.refsEpoch
      const watcherLiveAtStart = hasLiveRecursiveWatcher(state)
      if (
        watcherLiveAtStart &&
        state.branchesCache &&
        state.branchesCache.refsEpoch === epoch &&
        state.cache.config !== null &&
        state.branchesCache.configSignature === state.cache.config.signature
      ) {
        return state.branchesCache.value
      }
      return dedupeInFlight(state.branchesLoads, `branches:${epoch}`, async () => {
        const readRemotesFromCache = async (): Promise<{
          remotes: GitRemote[]
          configSignature: string
        }> => {
          if (state.cache.repo) {
            const cfg = await readCachedConfig(
              { projectPath: status.repo!.root, exec, cache: state.cache },
              state.cache.repo,
            )
            return {
              remotes: remotesFromConfigEntries(cfg.entries),
              configSignature: cfg.signature,
            }
          }
          const remotes = await readRemotes(exec, status.repo!.root)
          return { remotes, configSignature: state.cache.config?.signature ?? '' }
        }
        const [branches, remoteBranches, remotesRead] = await Promise.all([
          readBranches(exec, status.repo!.root),
          readRemoteBranches(exec, status.repo!.root),
          readRemotesFromCache(),
        ])
        const value: BranchList = { branches, remoteBranches, remotes: remotesRead.remotes }
        if (watcherLiveAtStart && hasLiveRecursiveWatcher(state) && state.refsEpoch === epoch) {
          state.branchesCache = {
            refsEpoch: epoch,
            configSignature: remotesRead.configSignature,
            value,
          }
        }
        return value
      })
    },

    async pullRequest(url) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_PULL_REQUEST_URL.test(url)) throw new Error('Not a GitHub pull request URL')
      const cached = pullRequestCache.get(url)
      if (cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
      let load = pullRequestLoads.get(url)
      if (!load) {
        load = track(loadPullRequest(url)).finally(() => pullRequestLoads.delete(url))
        pullRequestLoads.set(url, load)
      }
      return load
    },

    async issue(url) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_ISSUE_URL.test(url)) throw new Error('Not a GitHub issue URL')
      const cached = issueCache.get(url)
      if (cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
      let load = issueLoads.get(url)
      if (!load) {
        load = track(loadIssue(url)).finally(() => issueLoads.delete(url))
        issueLoads.set(url, load)
      }
      return load
    },

    knownPullRequest,

    async avatarUrl(login) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_LOGIN.test(login)) throw new Error('Not a GitHub login')
      if (avatarUrls.has(login)) return avatarUrls.get(login) ?? null
      let load = avatarUrlLoads.get(login)
      if (!load) {
        load = track(loadAvatarUrl(login)).finally(() => avatarUrlLoads.delete(login))
        avatarUrlLoads.set(login, load)
      }
      return load
    },

    async currentPullRequest(projectPath) {
      const state = projectFor(projectPath)
      if (!state.status) await joinRefresh(state)
      // Undefined while gh has not answered for the branch that is checked out.
      const known = (): PullRequest | null | undefined => {
        const known = state.pullRequest
        return known && known.branch === (state.status?.head.branch ?? null)
          ? known.value
          : undefined
      }
      if (known() === undefined) await requestPoll(state, true)
      return known() ?? null
    },

    branchPullRequests(projectPath) {
      return lookup(projectPath)?.branchPullRequests ?? EMPTY_BRANCH_PULL_REQUESTS
    },

    currentBranch(projectPath) {
      return lookup(projectPath)?.status?.head.branch ?? null
    },

    tools: getTools,

    async reloadTools() {
      const tools = await track(probeTools(exec, homedir()))
      if (!disposed) {
        setTools(tools)
        branchListCache.clear()
        for (const key of new Set([...branchListEpoch.keys(), ...branchListLoads.keys()])) {
          branchListEpoch.set(key, (branchListEpoch.get(key) ?? 0) + 1)
        }
        for (const state of projects.values()) {
          if (isLive(state)) background(requestPoll(state, true))
        }
      }
      return tools
    },

    setEnvironment(next) {
      const changed = !sameJson(env, next)
      env = next
      // Tools probed in the previous environment, as before the login shell's was read, may have
      // missed git or gh; later calls wait for the new probe, which clients get as on Reload.
      if (changed && toolsPromise !== null && !disposed) {
        const reload = api.reloadTools()
        toolsPromise = reload
        background(reload)
      }
    },

    setBackgroundFetch(enabled) {
      if (enabled && backgroundFetch === null && !disposed) {
        backgroundFetch = setInterval(
          () => background(track(runBackgroundFetch())),
          BACKGROUND_FETCH_INTERVAL_MS,
        )
        backgroundFetch.unref()
      } else if (!enabled && backgroundFetch !== null) {
        clearInterval(backgroundFetch)
        backgroundFetch = null
      }
    },

    toolCallStarted(projectPath, sessionId, toolCallId) {
      let state: ProjectState
      try {
        state = projectFor(projectPath)
      } catch (error) {
        log('warn', `Ignoring a tool call in ${projectPath}: ${messageOf(error)}`)
        return
      }
      pruneCalls(state)
      const call: ToolCall = {
        sessionId,
        startedAt: now(),
        before: snapshotOf(state),
        contested: false,
      }
      for (const other of state.calls.values()) {
        if (other.sessionId !== sessionId) {
          other.contested = true
          call.contested = true
        }
      }
      state.calls.set(callKey(sessionId, toolCallId), call)
      // Without any status there is nothing to compare against until one arrives.
      if (call.before === null) {
        background(
          joinRefresh(state).then((snapshot) => {
            call.before ??= snapshot
          }),
        )
      }
    },

    toolCallEnded(projectPath, sessionId, toolCallId, outcome) {
      const state = lookup(projectPath)
      if (!state || disposed) return
      const key = callKey(sessionId, toolCallId)
      const call = state.calls.get(key)
      state.calls.delete(key)
      if (!canChangeRepository(outcome.toolKind)) return
      // Pure file edits cannot create commits/pushes/PRs; debounce status refreshes per repo.
      if (
        outcome.toolKind === 'edit' ||
        outcome.toolKind === 'delete' ||
        outcome.toolKind === 'move'
      ) {
        scheduleEditRefresh(state)
        return
      }
      void track(handleToolEnd(state, call, sessionId, outcome)).catch((error: unknown) =>
        log(
          'error',
          `Could not handle the end of a tool call in ${projectPath}: ${messageOf(error)}`,
        ),
      )
    },

    turnEnded(projectPath, sessionId) {
      const state = lookup(projectPath)
      if (!state || disposed) return
      for (const [key, call] of state.calls) {
        if (call.sessionId === sessionId) state.calls.delete(key)
      }
      clearEditRefreshTimer(state)
      bumpWorktreeEpoch(state)
      refreshInBackground(state)
    },

    onChanged: changed.on,
    onPullRequest: pullRequestChanged.on,
    onBranchPullRequests: branchPullRequestsChanged.on,
    onReferenceChanged: referenceChanged.on,
    onSessionEvents: sessionEvents.on,
    onTools: toolsChanged.on,

    async dispose() {
      disposed = true
      references.stop()
      if (backgroundFetch !== null) clearInterval(backgroundFetch)
      backgroundFetch = null
      for (const state of projects.values()) {
        state.retainers.clear()
        clearEvictTimer(state)
        stopLive(state)
      }
      runner.killAll()
      await Promise.allSettled([...pending])
    },
  }
  return api
}
