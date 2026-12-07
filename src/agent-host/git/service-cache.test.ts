import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'
import { classifyGitDirChange, shouldIgnore, type WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const REPO = '/mock/repo'
const REPO_WORKTREE = '/mock/repo-wt'
const GIT_DIR = '/mock/repo/.git'

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

interface FakeWatchHarness {
  watch: WatchFn
  emit(filename: string | null): void
}

function createFakeWatch(opts: { failRecursive?: boolean } = {}): FakeWatchHarness {
  const listeners: Array<(event: string, filename: string | Buffer | null) => void> = []
  const watch: WatchFn = (_path, options, listener) => {
    if (opts.failRecursive && options.recursive) {
      throw new Error('Recursive watching is not supported')
    }
    listeners.push(listener)
    const emitter = new EventEmitter()
    return Object.assign(emitter, {
      close() {},
      ref() {
        return this
      },
      unref() {
        return this
      },
    }) as unknown as ReturnType<WatchFn>
  }
  return {
    watch,
    emit(filename) {
      for (const listener of listeners) listener('change', filename)
    },
  }
}

function createMockGitExec(
  opts: { delayMs?: number; onCatFile?: () => Promise<void> | void } = {},
) {
  const calls: Array<{ file: string; args: string[]; cwd?: string }> = []
  let headOid = OID_1
  let branch = 'feat/perf'
  let modified = false
  let prListJson = '[]\n'

  const exec: Exec = async (file, args, options) => {
    calls.push({ file, args: [...args], cwd: options.cwd })
    if (opts.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, opts.delayMs))
    }
    if (file === 'gh') {
      if (args[0] === '--version') return ok('gh version 2.105.0 (2026-11-17)\n')
      if (args[0] === 'auth') return ok('github.com\n  Logged in to github.com account octocat\n')
      if (args[0] === 'pr' && args[1] === 'list') return ok(prListJson)
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          code: 1,
          stdout: '',
          stderr: 'no pull requests found for branch',
          failure: null,
          message: '',
        }
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return ok('https://github.com/acme/demo/pull/99\n')
      }
      return ok('')
    }
    if (file !== 'git') return ok('')
    const cmd = args[0]
    if (cmd === '--version') return ok('git version 2.50.0\n')
    if (cmd === 'rev-parse') {
      if (args.includes('--show-toplevel')) {
        const root = options.cwd ?? REPO
        const gitDir = root === REPO_WORKTREE ? `${GIT_DIR}/worktrees/wt` : GIT_DIR
        return ok(`${root}\n${gitDir}\n${GIT_DIR}\n`)
      }
      return ok(`${headOid}\n`)
    }
    if (cmd === 'status') {
      if (args.includes('--branch')) {
        const dirty = modified ? '1 .M N... 100644 100644 100644 0 0 a.ts\0' : ''
        return ok(
          `# branch.oid ${headOid}\0# branch.head ${branch}\0# branch.upstream origin/${branch}\0# branch.ab +1 -0\0${dirty}`,
        )
      }
      return ok(modified ? '1 .M N... 100644 100644 100644 0 0 a.ts\0' : '')
    }
    if (cmd === 'config') {
      return ok('remote.origin.url\ngit@github.com:acme/demo.git\0')
    }
    if (cmd === 'diff') {
      if (args.includes('--shortstat'))
        return ok(' 1 file changed, 3 insertions(+), 1 deletion(-)\n')
      return ok('3\t1\ta.ts\0')
    }
    if (cmd === 'for-each-ref') {
      if (args.some((a) => a.includes('refs/heads/main'))) {
        return ok(
          'refs/remotes/origin/HEAD\x00refs/remotes/origin/main\nrefs/remotes/origin/main\x00\n',
        )
      }
      if (args.includes('refs/heads/')) {
        return ok(`refs/heads/${branch}\x00${headOid}\x001700000000\x00${REPO}\x00\n`)
      }
      if (args.includes('refs/remotes/')) {
        return ok(`refs/remotes/origin/main\x00${OID_2}\x001700000000\x00\n`)
      }
      return ok(`refs/heads/${branch}\x00${headOid}\x00\x00\x00\n`)
    }
    if (cmd === 'symbolic-ref') {
      return ok(`refs/heads/${branch}\n`)
    }
    if (cmd === 'rev-list') {
      if (args.includes('--left-right')) return ok('0\t1\n')
      return ok(`${headOid}\n`)
    }
    if (cmd === 'log') {
      if (args.some((a) => a.startsWith('HEAD..'))) {
        return ok(`${OID_2}\x00upstream commit\x001700000000\x00Dev\n`)
      }
      return ok(`${headOid}\x00feat: perf\x001700000000\n`)
    }
    if (cmd === 'show') {
      if (args.includes('-s')) {
        return ok(`${headOid}\x00${OID_2}\x00Dev\x00dev@example.com\x001700000000\x00feat: perf\n`)
      }
      if (args.includes('--name-status')) return ok('M\x00a.ts\x00')
      return ok('3\t1\ta.ts\0')
    }
    if (cmd === 'cat-file') {
      await opts.onCatFile?.()
      if (args.includes('-s')) return ok('5\n')
      return ok('hello')
    }
    if (cmd === 'fetch' || cmd === 'push') return ok('')
    return ok('')
  }

  return {
    exec,
    calls,
    count: (cmd: string) => calls.filter((c) => c.file === 'git' && c.args[0] === cmd).length,
    countIncomingLog: () =>
      calls.filter(
        (c) =>
          c.file === 'git' && c.args[0] === 'log' && c.args.some((a) => a.startsWith('HEAD..')),
      ).length,
    incomingRanges: () =>
      calls
        .filter((c) => c.file === 'git' && c.args[0] === 'log')
        .flatMap((c) => c.args.filter((a) => a.startsWith('HEAD..'))),
    countGh: (sub1: string, sub2: string) =>
      calls.filter((c) => c.file === 'gh' && c.args[0] === sub1 && c.args[1] === sub2).length,
    setModified: (v: boolean) => {
      modified = v
    },
    setHeadOid: (oid: string) => {
      headOid = oid
    },
    setBranch: (name: string) => {
      branch = name
    },
    setPrListJson: (json: string) => {
      prListJson = json
    },
  }
}

describe('GitService coalescing, refs cache, read-RPC dedup, and watch ignores', () => {
  it('ignores objects, logs, worktree private files, and lock files while allowing worktree HEAD/dir events', () => {
    expect(shouldIgnore('objects/ab/1234')).toBe(true)
    expect(shouldIgnore('logs/HEAD')).toBe(true)
    expect(shouldIgnore('worktrees/wt-1/index')).toBe(true)
    expect(shouldIgnore('worktrees/wt-1/logs/HEAD')).toBe(true)
    expect(shouldIgnore('worktrees/wt-1/objects/ab/1234')).toBe(true)
    expect(shouldIgnore('worktrees/wt-1/HEAD.lock')).toBe(true)
    expect(shouldIgnore('index.lock')).toBe(true)
    expect(shouldIgnore('HEAD')).toBe(false)
    expect(shouldIgnore('index')).toBe(false)
    expect(shouldIgnore('worktrees')).toBe(false)
    expect(shouldIgnore('worktrees/wt-1')).toBe(false)
    expect(shouldIgnore('worktrees/wt-1/HEAD')).toBe(false)

    expect(classifyGitDirChange('worktrees', false)).toEqual({ refs: true, worktree: false })
    expect(classifyGitDirChange('worktrees/wt-1', false)).toEqual({ refs: true, worktree: false })
    expect(classifyGitDirChange('worktrees/wt-1/HEAD', false)).toEqual({
      refs: true,
      worktree: false,
    })
  })

  it('shares the initial retain->goLive->status run, invalidates pre-watcher cache on attach, and reuses post-watcher status within 800ms', async () => {
    const mock = createMockGitExec({ delayMs: 20 })
    const fakeWatch = createFakeWatch()
    let clock = 10_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 10, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    const [s1, s2] = await Promise.all([service.status(REPO), service.status(REPO)])
    expect(s1.head.oid).toBe(OID_1)
    expect(s2.head.oid).toBe(OID_1)
    expect(mock.count('status')).toBe(1)

    // Let async watcher attach finish: bumps epochs so pre-watcher status is not trusted as watcher-verified.
    await new Promise((resolve) => setTimeout(resolve, 10))
    clock += 100
    const sPostAttach = await service.status(REPO)
    expect(sPostAttach.head.oid).toBe(OID_1)
    expect(mock.count('status')).toBe(2)

    // Now that status was verified under the live recursive watcher, reuse it within 800ms.
    clock += 300
    const s3 = await service.status(REPO)
    expect(s3.head.oid).toBe(OID_1)
    expect(mock.count('status')).toBe(2)

    await service.dispose()
  })

  it('reuses refs cache on worktree-only edits and invalidates immediately on HEAD dirty', async () => {
    const mock = createMockGitExec()
    const fakeWatch = createFakeWatch()
    let clock = 10_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    // Wait for recursive watcher attachment, then establish the watcher-verified refs baseline.
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.status(REPO)

    const statusBefore = mock.count('status')
    const forEachBefore = mock.count('for-each-ref')
    const revListBefore = mock.count('rev-list')
    const logBefore = mock.count('log')
    expect(forEachBefore).toBe(2)
    expect(revListBefore).toBe(4)
    expect(logBefore).toBe(2)

    mock.setModified(true)
    clock += 1_000
    const afterEdit = await service.status(REPO)
    expect(afterEdit.changes.unstaged).toBe(1)
    expect(mock.count('status')).toBe(statusBefore + 1)
    expect(mock.count('for-each-ref')).toBe(forEachBefore)
    expect(mock.count('rev-list')).toBe(revListBefore)
    expect(mock.count('log')).toBe(logBefore)

    fakeWatch.emit('HEAD')
    mock.setHeadOid(OID_2)
    const afterRefChange = await service.status(REPO)
    expect(afterRefChange.head.oid).toBe(OID_2)
    expect(mock.count('for-each-ref')).toBe(forEachBefore + 1)
    expect(mock.count('rev-list')).toBe(revListBefore + 2)
    expect(mock.count('log')).toBe(logBefore + 1)

    await service.dispose()
  })

  it('dedupes read RPCs, caches immutable commits/diffs and branches/incoming, and evicts on release', async () => {
    const mock = createMockGitExec({ delayMs: 15 })
    const fakeWatch = createFakeWatch()
    const clock = 20_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Establish watcher-verified status baseline after attach bumps epochs.
    await service.status(REPO)

    // 1. commit(oid): concurrent dedup + immutable 40-hex LRU cache.
    const showBefore = mock.count('show')
    const [c1, c2] = await Promise.all([service.commit(REPO, OID_1), service.commit(REPO, OID_1)])
    expect(c1.oid).toBe(OID_1)
    expect(c2.oid).toBe(OID_1)
    expect(mock.count('show')).toBe(showBefore + 3)
    await service.commit(REPO, OID_1)
    expect(mock.count('show')).toBe(showBefore + 3)

    // 2. fileDiff: ref !== null concurrent dedup + LRU cache.
    const catBefore = mock.count('cat-file')
    await Promise.all([
      service.fileDiff(REPO, 'a.ts', null, OID_1),
      service.fileDiff(REPO, 'a.ts', null, OID_1),
    ])
    const catAfterFirst = mock.count('cat-file')
    expect(catAfterFirst).toBeGreaterThan(catBefore)
    await service.fileDiff(REPO, 'a.ts', null, OID_1)
    expect(mock.count('cat-file')).toBe(catAfterFirst)

    // 3. changes(): concurrent dedup + fresh cache hit.
    const statusBeforeChanges = mock.count('status')
    await Promise.all([service.changes(REPO), service.changes(REPO)])
    expect(mock.count('status')).toBe(statusBeforeChanges + 1)
    await service.changes(REPO)
    expect(mock.count('status')).toBe(statusBeforeChanges + 1)

    // 4. branches(): concurrent dedup + config reuse + refsEpoch cache.
    const configBeforeBranches = mock.count('config')
    const symBeforeBranches = mock.count('symbolic-ref')
    const [b1, b2] = await Promise.all([service.branches(REPO), service.branches(REPO)])
    expect(b1.remotes).toHaveLength(1)
    expect(b2.remotes).toHaveLength(1)
    expect(mock.count('config')).toBe(configBeforeBranches)
    expect(mock.count('symbolic-ref')).toBe(symBeforeBranches + 1)
    await service.branches(REPO)
    expect(mock.count('symbolic-ref')).toBe(symBeforeBranches + 1)

    // 5. incoming(): concurrent dedup + refsEpoch cache.
    const incomingBefore = mock.countIncomingLog()
    await Promise.all([service.incoming(REPO, 'base'), service.incoming(REPO, 'base')])
    expect(mock.countIncomingLog()).toBe(incomingBefore + 1)
    await service.incoming(REPO, 'base')
    expect(mock.countIncomingLog()).toBe(incomingBefore + 1)

    // 6. refs change invalidates branches & incoming caches (and worktrees/*/HEAD invalidates branchesCache).
    const symBeforeInvalidation = mock.count('symbolic-ref')
    fakeWatch.emit('refs/heads/feat/perf')
    await service.branches(REPO)
    expect(mock.count('symbolic-ref')).toBe(symBeforeInvalidation + 1)
    await service.incoming(REPO, 'base')
    expect(mock.countIncomingLog()).toBe(incomingBefore + 2)

    const symBeforeWorktreeHead = mock.count('symbolic-ref')
    fakeWatch.emit('worktrees/wt-1/HEAD')
    await service.branches(REPO)
    expect(mock.count('symbolic-ref')).toBe(symBeforeWorktreeHead + 1)

    // 7. release() clears heavy caches so commit() misses LRU afterwards.
    service.release(REPO, 'port-1')
    const showBeforeEvicted = mock.count('show')
    await service.commit(REPO, OID_1)
    expect(mock.count('show')).toBe(showBeforeEvicted + 3)

    await service.dispose()
  })

  it('does not trust watcher-backed caches in fallback mode or cache non-immutable fileDiff across ref changes', async () => {
    // 1. Non-recursive fallback watcher must never bypass disk verification for status/branches/incoming/symbolic fileDiff.
    const fallbackMock = createMockGitExec()
    const fallbackWatch = createFakeWatch({ failRecursive: true })
    let clock = 30_000
    const fallbackService = createGitService(
      { env: {}, log: () => {} },
      { exec: fallbackMock.exec, watch: fallbackWatch.watch, debounceMs: 500, now: () => clock },
    )

    fallbackService.retain(REPO, 'port-1')
    await fallbackService.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await fallbackService.status(REPO)

    const statusCount = fallbackMock.count('status')
    clock += 100
    await fallbackService.status(REPO)
    expect(fallbackMock.count('status')).toBe(statusCount + 1)

    const symBefore = fallbackMock.count('symbolic-ref')
    await fallbackService.branches(REPO)
    await fallbackService.branches(REPO)
    expect(fallbackMock.count('symbolic-ref')).toBe(symBefore + 2)

    const incBefore = fallbackMock.countIncomingLog()
    await fallbackService.incoming(REPO, 'base')
    await fallbackService.incoming(REPO, 'base')
    expect(fallbackMock.countIncomingLog()).toBe(incBefore + 2)

    const catBeforeSym = fallbackMock.count('cat-file')
    await fallbackService.fileDiff(REPO, 'a.ts', null, 'HEAD')
    const catAfterSym1 = fallbackMock.count('cat-file')
    await fallbackService.fileDiff(REPO, 'a.ts', null, 'HEAD')
    expect(fallbackMock.count('cat-file')).toBeGreaterThan(catAfterSym1)
    expect(catAfterSym1).toBeGreaterThan(catBeforeSym)

    // Immutable 40-hex commit diffs still cache even in fallback mode.
    const catBeforeImm = fallbackMock.count('cat-file')
    await fallbackService.fileDiff(REPO, 'a.ts', null, OID_1)
    const catAfterImm1 = fallbackMock.count('cat-file')
    expect(catAfterImm1).toBeGreaterThan(catBeforeImm)
    await fallbackService.fileDiff(REPO, 'a.ts', null, OID_1)
    expect(fallbackMock.count('cat-file')).toBe(catAfterImm1)
    await fallbackService.dispose()

    // 2. Non-immutable fileDiff whose refsEpoch changes mid-flight must not populate fileDiffCache.
    const fakeWatch = createFakeWatch()
    let emitOnFirstCatFile = true
    const raceMock = createMockGitExec({
      onCatFile: () => {
        if (emitOnFirstCatFile) {
          emitOnFirstCatFile = false
          fakeWatch.emit('HEAD')
        }
      },
    })
    const raceService = createGitService(
      { env: {}, log: () => {} },
      { exec: raceMock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )
    raceService.retain(REPO, 'port-1')
    await raceService.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await raceService.status(REPO)

    // First symbolic fileDiff triggers HEAD dirty mid-flight -> must not cache.
    const catBeforeRace = raceMock.count('cat-file')
    await raceService.fileDiff(REPO, 'a.ts', null, 'HEAD')
    const catAfterFirst = raceMock.count('cat-file')
    expect(catAfterFirst).toBeGreaterThan(catBeforeRace)
    // Second call runs under the new epoch and re-reads from git, then caches cleanly.
    await raceService.fileDiff(REPO, 'a.ts', null, 'HEAD')
    const catAfterSecond = raceMock.count('cat-file')
    expect(catAfterSecond).toBeGreaterThan(catAfterFirst)
    await raceService.fileDiff(REPO, 'a.ts', null, 'HEAD')
    expect(raceMock.count('cat-file')).toBe(catAfterSecond)
    await raceService.dispose()
  })

  it('refreshes stale knownStatus in incoming() during watcher debounce before running git log', async () => {
    const mock = createMockGitExec()
    const fakeWatch = createFakeWatch()
    const clock = 40_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.status(REPO)

    // Switch branch and fire HEAD dirty (500ms debounce has not fired onChange yet).
    mock.setBranch('feat/switched')
    mock.setHeadOid(OID_2)
    fakeWatch.emit('HEAD')

    // incoming() immediately sees statusRefsEpoch !== refsEpoch and refreshes status first.
    await service.incoming(REPO, 'upstream')
    expect(mock.incomingRanges().at(-1)).toBe('HEAD..origin/feat/switched')

    await service.dispose()
  })

  it('shares gh pr list across worktrees of the same GitHub repo within 30s and bypasses cache on forced polls', async () => {
    const mock = createMockGitExec({ delayMs: 10 })
    const fakeWatch = createFakeWatch()
    let clock = 50_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    await Promise.all([service.currentPullRequest(REPO), service.currentPullRequest(REPO_WORKTREE)])
    expect(mock.countGh('pr', 'list')).toBe(1)

    // Still cached after 10s.
    clock += 10_000
    await service.currentPullRequest(REPO_WORKTREE)
    expect(mock.countGh('pr', 'list')).toBe(1)

    // Retain REPO and verify forced polls (reloadTools / push) bypass the 30s branchListCache immediately.
    service.retain(REPO, 'port-1')
    await service.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 40))
    const listBeforeForced = mock.countGh('pr', 'list')

    clock += 5_000
    mock.setPrListJson(
      JSON.stringify([
        {
          headRefName: 'feat/perf',
          url: 'https://github.com/acme/demo/pull/42',
          number: 42,
          state: 'OPEN',
          isDraft: false,
          statusCheckRollup: [],
        },
      ]),
    )
    await service.reloadTools()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(mock.countGh('pr', 'list')).toBeGreaterThan(listBeforeForced)
    expect(service.branchPullRequests(REPO).get('feat/perf')?.number).toBe(42)

    // Push within 30s also invalidates branchListCache and runs a fresh gh pr list.
    const listBeforePush = mock.countGh('pr', 'list')
    clock += 5_000
    mock.setPrListJson(
      JSON.stringify([
        {
          headRefName: 'feat/perf',
          url: 'https://github.com/acme/demo/pull/43',
          number: 43,
          state: 'OPEN',
          isDraft: false,
          statusCheckRollup: [],
        },
      ]),
    )
    await service.push(REPO, { remote: 'origin', branch: 'feat/perf' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(mock.countGh('pr', 'list')).toBeGreaterThan(listBeforePush)
    expect(service.branchPullRequests(REPO).get('feat/perf')?.number).toBe(43)

    await service.dispose()
  })

  it('bumps worktreeEpoch immediately in scheduleEditRefresh, clears timer on turnEnded, and re-arms evictIfIdle when busy', async () => {
    vi.useFakeTimers()
    try {
      const mock = createMockGitExec()
      const fakeWatch = createFakeWatch()
      let clock = 60_000
      const service = createGitService(
        { env: {}, log: () => {} },
        { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
      )

      service.retain(REPO, 'port-1')
      await service.status(REPO)
      await Promise.resolve()
      await service.status(REPO)
      await service.changes(REPO)

      // 1. Edit tool end immediately bumps worktreeEpoch before the 1.5s debounce timer fires.
      const statusBeforeEdit = mock.count('status')
      service.toolCallStarted(REPO, 's1', 'tc1')
      service.toolCallEnded(REPO, 's1', 'tc1', {
        toolKind: 'edit',
        status: 'completed',
        title: 'Edit a.ts',
        output: '',
      })
      clock += 100
      await service.status(REPO)
      expect(mock.count('status')).toBe(statusBeforeEdit + 1)

      // 2. turnEnded clears the pending editRefreshTimer so no extra delayed refresh fires at 1.5s.
      const statusBeforeTurnEnd = mock.count('status')
      service.toolCallStarted(REPO, 's1', 'tc2')
      service.toolCallEnded(REPO, 's1', 'tc2', {
        toolKind: 'edit',
        status: 'completed',
        title: 'Edit b.ts',
        output: '',
      })
      service.turnEnded(REPO, 's1')
      // Join the refresh kicked off by turnEnded so its `git status` completes before checking the timer.
      await service.status(REPO)
      const statusAfterTurnEnd = mock.count('status')
      expect(statusAfterTurnEnd).toBe(statusBeforeTurnEnd + 1)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(mock.count('status')).toBe(statusAfterTurnEnd)

      // 3. evictIfIdle re-arms evictTimer while busy (active tool call), then evicts once idle.
      service.toolCallStarted(REPO, 's1', 'tc3')
      service.release(REPO, 'port-1')
      clock += 5 * 60_000
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(service.currentBranch(REPO)).toBe('feat/perf')

      service.turnEnded(REPO, 's1')
      await vi.advanceTimersByTimeAsync(0)
      clock += 5 * 60_000
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(service.currentBranch(REPO)).toBeNull()

      await service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
