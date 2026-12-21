import type { ChildProcess, ExecFileException } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProcessControl } from '../process-tree'
import {
  classifyExecPool,
  createExec,
  GIT_TIMEOUT_MS,
  STATUS_GIT_POOL_LIMIT,
  type Exec,
  type ExecFileFn,
  type ExecResult,
} from './exec'
import { createGitService, editRefreshDelayMs, statusFreshMs, watcherCooldownMs } from './service'
import { createRepoCache, emptyStatus, readStatus } from './status'
import { shouldIgnore, type WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)

function ok(stdout = '', durationMs?: number): ExecResult {
  return {
    code: 0,
    stdout,
    stderr: '',
    failure: null,
    message: '',
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function porcelainOutput(opts?: {
  oid?: string
  branch?: string
  upstream?: string
  ahead?: number
  behind?: number
  entries?: string[]
}): string {
  const oid = opts?.oid ?? OID_1
  const branch = opts?.branch ?? 'main'
  const upstream = opts?.upstream ?? `origin/${branch}`
  const ahead = opts?.ahead ?? 0
  const behind = opts?.behind ?? 0
  const entries = (opts?.entries ?? []).map((e) => `${e}\0`).join('')
  return `# branch.oid ${oid}\0# branch.head ${branch}\0# branch.upstream ${upstream}\0# branch.ab +${ahead} -${behind}\0${entries}`
}

function createFakeProcessHarness(
  durationFor: (file: string, args: readonly string[], cwd: string | undefined) => number | 'hang',
) {
  let nextPid = 20_000
  const inFlightByKind = { status: 0, local: 0, other: 0 }
  const maxInFlightByKind = { status: 0, local: 0, other: 0 }
  const events: Array<{ kind: string; args: string[]; startedAt: number; cwd?: string }> = []
  const killHandlers = new Map<number, () => void>()

  const control: ProcessControl = {
    platform: 'darwin',
    async list() {
      return []
    },
    kill(pid) {
      killHandlers.get(pid)?.()
    },
    async delay() {},
  }

  const runFile: ExecFileFn = (file, args, options, callback) => {
    const pid = ++nextPid
    const pool = classifyExecPool(file, args)
    const bucket = pool === 'status' ? 'status' : pool === 'local' ? 'local' : 'other'
    inFlightByKind[bucket] += 1
    if (inFlightByKind[bucket] > maxInFlightByKind[bucket]) {
      maxInFlightByKind[bucket] = inFlightByKind[bucket]
    }
    events.push({ kind: pool, args: [...args], startedAt: Date.now(), cwd: options.cwd })
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (error: ExecFileException | null, stdout: string) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      killHandlers.delete(pid)
      inFlightByKind[bucket] -= 1
      callback(error, stdout, '')
    }

    const onKill = () => {
      const err = Object.assign(new Error('killed'), { killed: true }) as ExecFileException
      finish(err, '')
    }
    killHandlers.set(pid, onKill)

    const duration = durationFor(file, args, options.cwd)
    if (duration !== 'hang') {
      timer = setTimeout(() => finish(null, `ok:${args.join(' ')}`), duration)
    }

    return {
      pid,
      kill: () => {
        onKill()
        return true
      },
      stdin: null,
    } as unknown as ChildProcess
  }

  return {
    control,
    runFile,
    events,
    maxInFlightByKind,
  }
}

function createControllableWatch() {
  const listeners = new Map<
    string,
    Array<(event: string, filename: string | Buffer | null) => void>
  >()
  const watch: WatchFn = (path, _opts, listener) => {
    const emitter = new EventEmitter()
    const list = listeners.get(path) ?? []
    list.push(listener)
    listeners.set(path, list)
    return Object.assign(emitter, {
      close() {
        const arr = listeners.get(path)
        if (!arr) return
        const idx = arr.indexOf(listener)
        if (idx >= 0) arr.splice(idx, 1)
      },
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
    emit(path: string, filename: string) {
      for (const listener of [...(listeners.get(path) ?? [])]) {
        listener('change', filename)
      }
    },
  }
}

describe('createExec dedicated git status pool, queue budget, priority, and killAll', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('classifies git status separately from fast local git commands, network git, and gh', () => {
    expect(classifyExecPool('git', ['status', '--porcelain=v2'])).toBe('status')
    expect(classifyExecPool('/usr/bin/git', ['-C', '/repo', 'status', '-z'])).toBe('status')
    expect(classifyExecPool('C:\\Git\\cmd\\git.exe', ['--git-dir', '/repo/.git', 'status'])).toBe(
      'status',
    )
    expect(classifyExecPool('git', ['-c', 'core.quotepath=off', 'status'])).toBe('status')
    expect(classifyExecPool('git', ['config', '-z', '--get-regexp', 'remote'])).toBe('local')
    expect(classifyExecPool('git', ['rev-parse', '--show-toplevel'])).toBe('local')
    expect(classifyExecPool('git', ['fetch', '--prune'])).toBe('network')
    expect(classifyExecPool('gh', ['auth', 'status'])).toBe('gh')
  })

  it('caps git status at STATUS_GIT_POOL_LIMIT without blocking fast local git commands', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const harness = createFakeProcessHarness((_file, args) => (args[0] === 'status' ? 6_000 : 50))
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    // Launch 6 slow git status calls (3 waves of 2 = 18s > 10s GIT_TIMEOUT_MS) and 4 local config calls.
    const statusTasks = Array.from({ length: 6 }, (_, i) =>
      runner.exec('git', ['status', '--porcelain=v2', `--wave=${i}`], {
        cwd: `/repo-${i}`,
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    )
    const localTasks = Array.from({ length: 4 }, (_, i) =>
      runner.exec('git', ['config', '--get', `remote.origin.url.${i}`], {
        cwd: `/repo-${i}`,
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    )

    // Fast local commands must finish at 50ms even while all status slots are occupied for 6s.
    await vi.advanceTimersByTimeAsync(100)
    const localResults = await Promise.all(localTasks)
    expect(localResults.every((r) => r.failure === null && r.code === 0)).toBe(true)
    expect(harness.events.filter((e) => e.kind === 'local').every((e) => e.startedAt === 0)).toBe(
      true,
    )

    await vi.advanceTimersByTimeAsync(18_500)
    const statusResults = await Promise.all(statusTasks)

    expect(harness.maxInFlightByKind.status).toBe(STATUS_GIT_POOL_LIMIT)
    expect(statusResults.every((r) => r.failure === null && r.code === 0)).toBe(true)
    // Every status result measures actual execution time (6000ms), excluding queue wait time.
    expect(statusResults.map((r) => r.durationMs)).toEqual([
      6_000, 6_000, 6_000, 6_000, 6_000, 6_000,
    ])
    const statusStarts = harness.events.filter((e) => e.kind === 'status').map((e) => e.startedAt)
    expect(statusStarts).toEqual([0, 0, 6_000, 6_000, 12_000, 12_000])

    await runner.killAll()
  })

  it('schedules normal-priority git status ahead of queued low-priority background scans', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const harness = createFakeProcessHarness(() => 1_000)
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    // Occupy both status slots immediately.
    const active1 = runner.exec('git', ['status', 'active-1'], { timeoutMs: GIT_TIMEOUT_MS })
    const active2 = runner.exec('git', ['status', 'active-2'], { timeoutMs: GIT_TIMEOUT_MS })
    // Queue two low-priority background summaries.
    const bg1 = runner.exec('git', ['status', 'bg-1'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'low',
    })
    const bg2 = runner.exec('git', ['status', 'bg-2'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'low',
    })
    // Queue an interactive normal-priority status after the low-priority ones.
    const fg = runner.exec('git', ['status', 'fg-urgent'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'normal',
    })

    await vi.advanceTimersByTimeAsync(3_500)
    await Promise.all([active1, active2, bg1, bg2, fg])

    const order = harness.events.map((e) => e.args[1])
    expect(order.slice(0, 2)).toEqual(['active-1', 'active-2'])
    // fg-urgent must run in the second wave ahead of bg-1 and bg-2.
    expect(order[2]).toBe('fg-urgent')
    expect(order.slice(3)).toEqual(['bg-1', 'bg-2'])

    await runner.killAll()
  })

  it('killAll() terminates descendant processes on POSIX and reports killed (#6923)', async () => {
    const childPid = 41_001
    const grandchildPid = 41_002
    const killed: Array<{ target: number; signal: NodeJS.Signals | 0 }> = []
    let listOptions: { quitting?: boolean } | undefined
    let finishChild:
      ((error: ExecFileException | null, stdout: string, stderr: string) => void) | null = null

    const control: ProcessControl = {
      platform: 'darwin',
      async list(options) {
        listOptions = options
        return [
          { pid: childPid, ppid: process.pid, pgid: process.pid, startedAt: 1_000 },
          { pid: grandchildPid, ppid: childPid, pgid: process.pid, startedAt: 1_100 },
        ]
      },
      kill(target, signal) {
        killed.push({ target, signal })
        if (target === childPid) {
          finishChild?.(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
            }) as ExecFileException,
            '',
            '',
          )
        }
      },
      async delay() {},
    }

    const runFile: ExecFileFn = (_file, _args, _options, callback) => {
      finishChild = callback
      return {
        pid: childPid,
        kill: () => {
          throw new Error('direct child.kill() should not be used when pid is present')
        },
        stdin: null,
      } as unknown as ChildProcess
    }

    const runner = createExec(() => ({}), { platform: 'darwin', control, runFile })
    const running = runner.exec('gh', ['repo', 'create', '--push'], { timeoutMs: 120_000 })
    await vi.waitFor(() => expect(finishChild).not.toBeNull())

    await runner.killAll()
    const result = await running

    expect(listOptions).toEqual({ quitting: true })
    expect(killed).toEqual([
      { target: childPid, signal: 'SIGKILL' },
      { target: grandchildPid, signal: 'SIGKILL' },
    ])
    expect(result.failure).toBe('killed')
    expect(result.message).toBe('The git service was disposed')
  })
})

describe('watch.ts shouldIgnore', () => {
  it('ignores fsmonitor daemon files, gc files, lock files, and .DS_Store without hiding real git updates', () => {
    expect(shouldIgnore('fsmonitor--daemon/cookies/12345-1')).toBe(true)
    expect(shouldIgnore('fsmonitor--daemon.ipc')).toBe(true)
    expect(shouldIgnore('gc.pid')).toBe(true)
    expect(shouldIgnore('gc.log')).toBe(true)
    expect(shouldIgnore('.DS_Store')).toBe(true)
    expect(shouldIgnore('refs/heads/.DS_Store')).toBe(true)
    expect(shouldIgnore('index.lock')).toBe(true)
    expect(shouldIgnore('objects/pack/pack-abc.idx')).toBe(true)
    expect(shouldIgnore('logs/HEAD')).toBe(true)
    expect(shouldIgnore('worktrees/wt1/index')).toBe(true)

    expect(shouldIgnore('index')).toBe(false)
    expect(shouldIgnore('HEAD')).toBe(false)
    expect(shouldIgnore('refs/heads/main')).toBe(false)
    expect(shouldIgnore('packed-refs')).toBe(false)
    expect(shouldIgnore('config')).toBe(false)
    expect(shouldIgnore('MERGE_HEAD')).toBe(false)
  })
})

describe('readStatus untracked folder expansion (#7096)', () => {
  const REPO = '/mock/repo'
  const GIT_DIR = '/mock/repo/.git'

  it('expands untracked directories via ls-files so status.changes.untracked counts individual files', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? new/\0`
    let lsFilesCalls = 0
    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok(porcelain)
      if (cmd === 'ls-files') {
        lsFilesCalls += 1
        return ok('new/a.txt\0new/b.txt\0new/c.txt\0')
      }
      if (cmd === 'config') return ok('')
      if (cmd === 'for-each-ref') return ok('')
      if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    const result = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })

    expect(lsFilesCalls).toBe(1)
    expect(result.status.changes.untracked).toBe(3)
    expect(result.status.changes.untrackedExact).toBe(true)
    expect(result.untrackedExact).toBe(true)
    expect(result.changedCount).toBe(3)
    expect(emptyStatus(REPO, 1_700_000_000_000).changes.untrackedExact).toBe(true)
  })

  it('marks untrackedExact false when ls-files fails or encounters an untracked nested repo directory', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? new/\0`
    const baseExec =
      (lsResult: ExecResult): Exec =>
      async (_file, args) => {
        const cmd = args[0]
        if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
        if (cmd === 'status') return ok(porcelain)
        if (cmd === 'ls-files') return lsResult
        if (cmd === 'config') return ok('')
        if (cmd === 'for-each-ref') return ok('')
        if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
        return ok('')
      }

    const truncated = await readStatus({
      projectPath: REPO,
      exec: baseExec({
        code: null,
        stdout: '',
        stderr: '',
        failure: 'max-buffer',
        message: 'maxBuffer exceeded',
      }),
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })
    expect(truncated.status.changes.untracked).toBe(1)
    expect(truncated.status.changes.untrackedExact).toBe(false)
    expect(truncated.untrackedExact).toBe(false)

    const nestedRepo = await readStatus({
      projectPath: REPO,
      exec: baseExec(ok('nested/\0new/a.txt\0new/b.txt\0')),
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })
    expect(nestedRepo.status.changes.untracked).toBe(3)
    expect(nestedRepo.status.changes.untrackedExact).toBe(false)
    expect(nestedRepo.untrackedExact).toBe(false)
  })

  it('keeps root-level untracked files exact without invoking ls-files', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? a.txt\0? b.txt\0? c.txt\0`
    let lsFilesCalls = 0
    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok(porcelain)
      if (cmd === 'ls-files') {
        lsFilesCalls += 1
        return ok('')
      }
      if (cmd === 'config') return ok('')
      if (cmd === 'for-each-ref') return ok('')
      if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    const result = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })

    expect(lsFilesCalls).toBe(0)
    expect(result.status.changes.untracked).toBe(3)
    expect(result.status.changes.untrackedExact).toBe(true)
    expect(result.untrackedExact).toBe(true)
    expect(result.changedCount).toBe(3)
  })
})

describe('GitService adaptive freshness and slow-repo cooldowns', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes adaptive freshness, edit debounce, and watcher cooldown tiers', () => {
    expect(statusFreshMs(50)).toBe(800)
    expect(statusFreshMs(300)).toBe(5_000)
    expect(statusFreshMs(1_500)).toBe(15_000)
    expect(statusFreshMs(4_000)).toBe(30_000)

    expect(editRefreshDelayMs(1_500, 50)).toBe(1_500)
    expect(editRefreshDelayMs(1_500, 300)).toBe(4_000)
    expect(editRefreshDelayMs(1_500, 1_500)).toBe(8_000)
    expect(editRefreshDelayMs(1_500, 4_000)).toBe(15_000)

    expect(watcherCooldownMs(50)).toBe(0)
    expect(watcherCooldownMs(300)).toBe(2_000)
    expect(watcherCooldownMs(1_500)).toBe(5_000)
    expect(watcherCooldownMs(4_000)).toBe(10_000)
  })

  it('reuses slow live status within adaptive freshness window yet refreshes immediately on epoch bumps', async () => {
    const repo = '/slow/live'
    const gitDir = '/slow/live/.git'
    const fakeWatch = createControllableWatch()
    let clock = 1_000_000
    let statusCalls = 0
    let branch = 'main'

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch, oid: statusCalls > 1 ? OID_2 : OID_1 }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 10, now: () => clock },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    await vi.waitFor(() => expect(statusCalls).toBe(1))

    // 10s later (< 30s adaptive freshness for a 4000ms repo) with no watcher/epoch change: reuses cache!
    clock += 10_000
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // turnEnded bumps worktreeEpoch -> immediate refresh even inside the 30s window.
    branch = 'dev'
    service.turnEnded(repo, 's1')
    await vi.waitFor(() => expect(statusCalls).toBe(2))
    expect((await service.status(repo)).head.branch).toBe('dev')
    expect(statusCalls).toBe(2)

    // 31s later (> 30s adaptive freshness): refreshes again.
    clock += 31_000
    await service.status(repo)
    expect(statusCalls).toBe(3)

    await service.dispose()
  })

  it('throttles rapid watcher bursts on slow repos via cooldown while keeping idle changes immediate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/watch'
    const gitDir = '/slow/watch/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0
    let logCalls = 0

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') {
        logCalls += 1
        return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      }
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 50, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Immediate thrashing of .git/index right after a 4000ms refresh must wait for the 10s cooldown.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(1_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    // More .git/index touches during cooldown coalesce into the single pending refresh.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    // Once the 10s cooldown expires, exactly one refresh runs and settles.
    await vi.advanceTimersByTimeAsync(4_500)
    await vi.waitFor(() => expect(logCalls).toBe(2))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(2)

    // After being idle for >10s, a new external commit triggers immediately after debounce (no cooldown wait).
    await vi.advanceTimersByTimeAsync(15_000)
    fakeWatch.emit(gitDir, 'HEAD')
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    await service.dispose()
  })

  it('defers watcher updates arriving during an in-flight slow refresh until after the cooldown window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/inflight-watch'
    const gitDir = '/slow/inflight-watch/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0
    let releaseSecond: (() => void) | null = null

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        if (statusCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseSecond = resolve
          })
        }
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 50, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Advance past 10s so the next refresh starts immediately.
    await vi.advanceTimersByTimeAsync(15_000)
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(releaseSecond).not.toBeNull())
    expect(statusCalls).toBe(2)

    // While refresh #2 is still running, more watcher events arrive.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(100)
    releaseSecond!()
    await new Promise<void>((resolve) => setImmediate(resolve))

    // Must NOT immediately launch refresh #3 back-to-back; waits for 10s cooldown.
    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(2)

    // Once the 10s cooldown expires, runs exactly one deferred refresh.
    await vi.advanceTimersByTimeAsync(5_500)
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    await service.dispose()
  })

  it('backs off mid-turn edit refreshes on slow repos while keeping turnEnded immediate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/edit'
    const gitDir = '/slow/edit/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, editDebounceMs: 1_500, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Edit tool ends on a 4000ms repo -> debounced to 15s (not 1.5s).
    service.toolCallStarted(repo, 's1', 'edit-1')
    service.toolCallEnded(repo, 's1', 'edit-1', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })

    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(10_500)
    await vi.waitFor(() => expect(statusCalls).toBe(2))

    // Another edit followed immediately by turnEnded cancels the 15s timer and refreshes immediately.
    service.toolCallStarted(repo, 's1', 'edit-2')
    service.toolCallEnded(repo, 's1', 'edit-2', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })
    service.turnEnded(repo, 's1')
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    // No duplicate refresh after the cancelled 15s window elapses.
    await vi.advanceTimersByTimeAsync(20_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(3)

    await service.dispose()
  })
})
