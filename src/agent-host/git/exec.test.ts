import { describe, expect, it } from 'vitest'
import { createExec } from './exec'

describe('createExec concurrency semaphore and cancellation', () => {
  it('caps concurrent child processes to maxConcurrency and releases slots on exit', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 2 })
    const script =
      'const s=Date.now(); setTimeout(() => { process.stdout.write(s + ":" + Date.now()); }, 80)'
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        runner.exec(process.execPath, ['-e', script], { timeoutMs: 5_000 }),
      ),
    )

    expect(results.every((r) => r.failure === null && r.code === 0)).toBe(true)
    const intervals = results.map((r) => {
      const [start, end] = r.stdout.split(':').map(Number)
      return { start: start!, end: end! }
    })
    for (const item of intervals) {
      const mid = (item.start + item.end) / 2
      const overlapping = intervals.filter((other) => other.start <= mid && other.end >= mid)
      expect(overlapping.length).toBeLessThanOrEqual(2)
    }
    runner.killAll()
  })

  it('honors AbortSignal while queued and while running without deadlocking later work', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 1 })
    const runningAbort = new AbortController()
    const queuedAbort = new AbortController()

    const first = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
      signal: runningAbort.signal,
    })
    const second = runner.exec(process.execPath, ['-e', 'process.stdout.write("never")'], {
      timeoutMs: 5_000,
      signal: queuedAbort.signal,
    })
    const third = runner.exec(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      timeoutMs: 5_000,
    })

    queuedAbort.abort()
    expect((await second).failure).toBe('killed')

    runningAbort.abort()
    expect((await first).failure).toBe('killed')
    const thirdResult = await third
    expect(thirdResult.failure).toBeNull()
    expect(thirdResult.code).toBe(0)
    expect(thirdResult.stdout).toBe('ok')
    runner.killAll()
  })

  it('does not leak slots on queued timeout and cancels queued waiters on killAll', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 1 })
    const blocker = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 250)'], {
      timeoutMs: 5_000,
    })
    const shortWait = runner.exec(process.execPath, ['-e', 'process.stdout.write("late")'], {
      timeoutMs: 40,
    })
    const afterTimeout = runner.exec(process.execPath, ['-e', 'process.stdout.write("after")'], {
      timeoutMs: 5_000,
    })

    expect((await shortWait).failure).toBe('timeout')
    expect((await blocker).code).toBe(0)
    const afterRes = await afterTimeout
    expect(afterRes.code).toBe(0)
    expect(afterRes.stdout).toBe('after')

    const long1 = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
    })
    const long2 = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    runner.killAll()
    expect((await long1).failure).toBe('killed')
    expect((await long2).failure).toBe('killed')
  })
})
