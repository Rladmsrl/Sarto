import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JsonFileWriter, writeFileAtomic } from './json-file'
import type { Logger } from './log'

let dir: string
let errors: string[]

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: (message) => errors.push(message),
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sarto-json-file-'))
  errors = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'))

describe('JsonFileWriter', () => {
  it('keeps a write that failed and makes it once the file can be written again', async () => {
    const file = join(dir, 'settings.json')
    const writer = new JsonFileWriter(file, log, 0, 20)
    // A folder where the temporary file goes makes every write fail, as a full disk would.
    await mkdir(`${file}.tmp`)
    writer.schedule({ value: 1 })
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0))
    await rm(`${file}.tmp`, { recursive: true })
    await vi.waitFor(async () => expect(await read(file)).toEqual({ value: 1 }), {
      timeout: 5_000,
      interval: 20,
    })
  })

  it('writes the newer value when one came while a failed write waited', async () => {
    const file = join(dir, 'settings.json')
    const writer = new JsonFileWriter(file, log, 0, 20)
    await mkdir(`${file}.tmp`)
    writer.schedule({ value: 1 })
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0))
    writer.schedule({ value: 2 })
    await rm(`${file}.tmp`, { recursive: true })
    await writer.flush()
    expect(await read(file)).toEqual({ value: 2 })
  })

  it('discards a failed older write when a newer snapshot succeeds so stale retry never rolls back disk (#5950)', async () => {
    const file = join(dir, 'first-failed-second-ok.json')
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    let attempts = 0
    const attemptedValues: number[] = []
    const writer = new JsonFileWriter(file, log, 60_000, 20, async (target, contents) => {
      attempts += 1
      attemptedValues.push((JSON.parse(contents) as { value: number }).value)
      if (attempts === 1) {
        markFirstStarted()
        await firstGate
        throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' })
      }
      await writeFileAtomic(target, contents)
    })

    writer.schedule({ value: 1 })
    const first = writer.flush()
    await firstStarted

    writer.schedule({ value: 2 })
    const second = writer.flush()

    unblockFirst()
    await first
    await second
    expect(await read(file)).toEqual({ value: 2 })

    // Subsequent flush and retry timer window must not overwrite snapshot 2 with stale snapshot 1.
    await writer.flush()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(attemptedValues).toEqual([1, 2])
    expect(await read(file)).toEqual({ value: 2 })
  })

  it('retries only the latest snapshot when two consecutive queued writes fail (#5950)', async () => {
    const file = join(dir, 'both-failed.json')
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    let attempts = 0
    const attemptedValues: number[] = []
    const writer = new JsonFileWriter(file, log, 60_000, 60_000, async (target, contents) => {
      attempts += 1
      attemptedValues.push((JSON.parse(contents) as { value: number }).value)
      if (attempts === 1) {
        markFirstStarted()
        await firstGate
        throw Object.assign(new Error('first transient failure'), { code: 'EBUSY' })
      }
      if (attempts === 2) {
        throw Object.assign(new Error('second transient failure'), { code: 'EBUSY' })
      }
      await writeFileAtomic(target, contents)
    })

    writer.schedule({ value: 1 })
    const first = writer.flush()
    await firstStarted

    writer.schedule({ value: 2 })
    const second = writer.flush()

    unblockFirst()
    await first
    await second

    // Recovery flush must write the newer snapshot 2 rather than obsolete snapshot 1.
    await writer.flush()
    expect(attemptedValues).toEqual([1, 2, 2])
    expect(await read(file)).toEqual({ value: 2 })
  })
})
