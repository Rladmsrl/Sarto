// Watches a repository's git dir and says when something in it changed.

import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

export type WatchFn = (
  path: string,
  options: { recursive?: boolean; persistent: boolean },
  listener: (event: string, filename: string | Buffer | null) => void,
) => FSWatcher

/** Which invalidation dimensions a git-dir change affects. */
export interface GitDirChange {
  /** HEAD, refs, packed-refs, FETCH_HEAD, MERGE_HEAD, REBASE_HEAD, config, etc. */
  refs: boolean
  /** Index or working-tree staging state. */
  worktree: boolean
}

export interface GitDirWatchOptions {
  gitDir: string
  /** Shared refs and config; differs from `gitDir` in a linked worktree. */
  commonDir: string
  /** Quiet time before a change is reported. */
  debounceMs?: number
  /** A burst of changes is reported at the latest after this long. */
  maxWaitMs?: number
  /** Immediate pre-debounce callback so callers can bump cache epochs right away. */
  onDirty?(change: GitDirChange): void
  /** Called once per burst of relevant changes, and once when a watcher fails. */
  onChange(change?: GitDirChange): void
  onError(error: Error): void
  watch?: WatchFn
}

export interface GitDirWatch {
  readonly mode: 'recursive' | 'fallback'
  /** False after a watcher failed; the owner should start a new one. */
  readonly alive: boolean
  close(): void
}

const DEBOUNCE_MS = 300
const MAX_WAIT_MS = 2000

const REFS_ENTRIES: ReadonlySet<string> = new Set([
  'HEAD',
  'refs',
  'packed-refs',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'ORIG_HEAD',
  'rebase-merge',
  'rebase-apply',
  'config',
])

/** Objects, logs, and linked worktree private metadata should not wake unrelated repos. */
export function shouldIgnore(filename: string | null): boolean {
  if (filename === null || filename === '') return false
  const segments = filename.split(/[\\/]/).filter(Boolean)
  if ((segments[segments.length - 1] ?? '').endsWith('.lock')) return true
  const first = segments[0]
  if (first === 'objects' || first === 'logs') return true
  if (first === 'worktrees') {
    // Allow worktrees / worktrees/<name> add/remove and worktrees/<name>/HEAD so branchesCache
    // worktree annotations stay fresh; ignore private index, logs, objects, etc.
    return !(segments.length <= 2 || (segments.length === 3 && segments[2] === 'HEAD'))
  }
  return false
}

/** Classifies a git-dir watch event into refs / worktree invalidation dimensions. */
export function classifyGitDirChange(filename: string | null, isRefsDir: boolean): GitDirChange {
  if (isRefsDir) return { refs: true, worktree: false }
  if (filename === null || filename === '') return { refs: true, worktree: true }
  const segments = filename.split(/[\\/]/).filter(Boolean)
  const first = segments[0] ?? ''
  if (first === 'index') return { refs: false, worktree: true }
  if (first === 'worktrees') return { refs: true, worktree: false }
  if (REFS_ENTRIES.has(first)) {
    return {
      refs: true,
      worktree: first !== 'FETCH_HEAD' && first !== 'refs' && first !== 'packed-refs',
    }
  }
  return { refs: false, worktree: true }
}

export async function watchGitDir(options: GitDirWatchOptions): Promise<GitDirWatch> {
  const watch = options.watch ?? (fsWatch as unknown as WatchFn)
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS
  const watchers: FSWatcher[] = []
  let closed = false
  let alive = true
  let timer: ReturnType<typeof setTimeout> | null = null
  let burstStart = 0
  let pendingRefs = false
  let pendingWorktree = false

  const fire = (): void => {
    timer = null
    const change: GitDirChange = { refs: pendingRefs, worktree: pendingWorktree }
    pendingRefs = false
    pendingWorktree = false
    if (!closed) options.onChange(change)
  }
  const trigger = (change: GitDirChange): void => {
    if (closed) return
    pendingRefs = pendingRefs || change.refs
    pendingWorktree = pendingWorktree || change.worktree
    options.onDirty?.(change)
    const now = Date.now()
    if (timer === null) burstStart = now
    else clearTimeout(timer)
    timer = setTimeout(fire, Math.max(0, Math.min(debounceMs, burstStart + maxWaitMs - now)))
    timer.unref()
  }

  const add = (
    path: string,
    recursive: boolean,
    isRefsDir: boolean,
    prefix: string | null = null,
  ): void => {
    const watcher = watch(path, { recursive, persistent: false }, (_event, filename) => {
      const raw = filename === null ? null : filename.toString()
      const name =
        prefix === null
          ? raw
          : raw === null || raw === ''
            ? prefix
            : `${prefix}/${raw.replace(/^[\\/]+/, '')}`
      if (!shouldIgnore(name)) trigger(classifyGitDirChange(name, isRefsDir))
    })
    watcher.on('error', (error) => {
      alive = false
      watcher.close()
      options.onError(error)
      trigger({ refs: true, worktree: true })
    })
    watchers.push(watcher)
  }

  const closeAll = (): void => {
    for (const watcher of watchers.splice(0)) watcher.close()
  }

  const dirs = [...new Set([options.gitDir, options.commonDir])]
  let mode: GitDirWatch['mode'] = 'recursive'
  try {
    add(options.gitDir, true, false)
    if (options.commonDir !== options.gitDir) {
      add(join(options.commonDir, 'refs'), true, true)
      try {
        // Watch sibling worktree add/remove and HEAD switches so `branchesCache` annotations stay fresh.
        add(join(options.commonDir, 'worktrees'), true, false, 'worktrees')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }
      add(options.commonDir, false, false)
    }
  } catch {
    // Recursive watching is not available here.
    closeAll()
    mode = 'fallback'
    for (const dir of dirs) {
      for (const target of await fallbackTargets(dir)) {
        try {
          add(target.path, false, target.isRefsDir)
        } catch (error) {
          options.onError(error instanceof Error ? error : new Error(String(error)))
        }
      }
    }
  }

  return {
    mode,
    get alive() {
      return alive
    },
    close() {
      closed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
      closeAll()
    },
  }
}

// The git dir itself plus the directories where branch refs live, one level at a time.
async function fallbackTargets(dir: string): Promise<Array<{ path: string; isRefsDir: boolean }>> {
  const targets: Array<{ path: string; isRefsDir: boolean }> = [
    { path: dir, isRefsDir: false },
    { path: join(dir, 'refs', 'heads'), isRefsDir: true },
    { path: join(dir, 'refs', 'remotes'), isRefsDir: true },
  ]
  try {
    const remotes = await readdir(join(dir, 'refs', 'remotes'), { withFileTypes: true })
    for (const entry of remotes) {
      if (entry.isDirectory()) {
        targets.push({ path: join(dir, 'refs', 'remotes', entry.name), isRefsDir: true })
      }
    }
  } catch {
    // No remote has been fetched yet.
  }
  return targets
}
