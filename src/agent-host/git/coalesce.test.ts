import { describe, expect, it } from 'vitest'
import { createCoalescer } from './coalesce'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createCoalescer', () => {
  it('reuses the in-flight promise for joinOrRun when no invalidation occurred', async () => {
    const runs: ReturnType<typeof deferred<number>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<number>()
      runs.push(d)
      return d.promise
    })

    const first = coalescer.joinOrRun()
    const second = coalescer.joinOrRun()
    const third = coalescer.joinOrRun()

    expect(runs).toHaveLength(1)
    expect(second).toBe(first)
    expect(third).toBe(first)

    runs[0]!.resolve(42)
    await expect(Promise.all([first, second, third])).resolves.toEqual([42, 42, 42])
    await Promise.resolve()
    expect(runs).toHaveLength(1)
  })

  it('merges multiple invalidations into one follow-up run and makes later joinOrRun join it', async () => {
    const runs: ReturnType<typeof deferred<number>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<number>()
      runs.push(d)
      return d.promise
    })

    const initial = coalescer.joinOrRun()
    expect(runs).toHaveLength(1)

    const inv1 = coalescer.invalidateAndRun()
    const inv2 = coalescer.invalidateAndRun()
    const joinedAfterInv = coalescer.joinOrRun()
    expect(inv1).not.toBe(initial)
    expect(inv2).toBe(inv1)
    expect(joinedAfterInv).toBe(inv1)

    runs[0]!.resolve(1)
    expect(await initial).toBe(1)
    expect(runs).toHaveLength(2)

    const joinedRun2 = coalescer.joinOrRun()
    runs[1]!.resolve(2)
    await expect(Promise.all([inv1, inv2, joinedAfterInv, joinedRun2])).resolves.toEqual([
      2, 2, 2, 2,
    ])
    expect(runs).toHaveLength(2)
  })

  it('starts the queued follow-up even when the in-flight run rejects', async () => {
    const runs: ReturnType<typeof deferred<string>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<string>()
      runs.push(d)
      return d.promise
    })

    const first = coalescer.invalidateAndRun()
    const second = coalescer.invalidateAndRun()

    runs[0]!.reject(new Error('boom'))
    await expect(first).rejects.toThrow('boom')
    expect(runs).toHaveLength(2)

    runs[1]!.resolve('recovered')
    await expect(second).resolves.toBe('recovered')
  })
})
