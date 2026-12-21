import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { describeError, type Logger } from './log'

export type JsonReadResult =
  { kind: 'missing' } | { kind: 'ok'; value: unknown } | { kind: 'unreadable'; reason: string }

/** Reads and parses a JSON file. A missing file is not an error; a malformed one is reported. */
export async function readJsonFile(path: string): Promise<JsonReadResult> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unreadable', reason: describeError(error) }
  }
  try {
    return { kind: 'ok', value: JSON.parse(text) as unknown }
  } catch (error) {
    return { kind: 'unreadable', reason: `Invalid JSON: ${(error as Error).message}` }
  }
}

/** Moves a file that failed to parse or validate aside, as `<name>.corrupt-<timestamp>.json`. */
export async function quarantineFile(path: string, now = Date.now()): Promise<string> {
  const extension = extname(path)
  const target = join(dirname(path), `${basename(path, extension)}.corrupt-${now}${extension}`)
  await rename(path, target)
  return target
}

const RENAME_RETRIES = 5

/**
 * Writes through `<file>.tmp`, fsync and rename, so a crash mid-write keeps the previous file.
 * With `mode`, as 0o600 for a file only the user may read, the file has it before any data does.
 */
export async function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  const handle = await open(temporary, 'w', mode)
  try {
    // A temporary file left by a crash keeps its own mode, which open does not change.
    if (mode !== undefined) await handle.chmod(mode)
    await handle.writeFile(data, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      // Windows refuses the rename while a scanner or indexer briefly holds the target open.
      const code = (error as NodeJS.ErrnoException).code
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRIES) throw error
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
    }
  }
}

const MAX_RETRY_MS = 60_000

/**
 * Debounces writes of one JSON file and serializes them, so only the latest value lands. A write
 * that fails is kept and tried again, each wait twice the last, until it lands or a newer value
 * replaces it.
 */
export class JsonFileWriter {
  private pending: { value: unknown; generation: number } | null = null
  /** Monotonic generation incremented on every `schedule()` call to reject stale retries. */
  private generation = 0
  /** Generation of the snapshot currently waiting in `pending`. */
  private pendingGeneration = 0
  /** Highest generation confirmed written to disk. */
  private persistedGeneration = 0
  private timer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private failures = 0
  private running: Promise<void> | null = null

  constructor(
    private readonly path: string,
    private readonly log: Logger,
    private readonly delayMs = 500,
    private readonly retryMs = 5_000,
    private readonly writeFile: (path: string, data: string) => Promise<void> = writeFileAtomic,
  ) {}

  schedule(value: unknown): void {
    this.generation += 1
    this.pending = { value, generation: this.generation }
    this.pendingGeneration = this.generation
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.drain()
    }, this.delayMs)
  }

  /** Writes a pending value at once and resolves when nothing is left to write. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    await this.drain()
  }

  private async drain(): Promise<void> {
    while (this.running) await this.running
    const pending = this.pending
    if (!pending) return
    const writeGen = pending.generation
    this.pending = null
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.running = this.writeFile(this.path, `${JSON.stringify(pending.value, null, 2)}\n`)
      .then(
        () => {
          if (writeGen > this.persistedGeneration) {
            this.persistedGeneration = writeGen
          }
          this.failures = 0
          if (this.pending !== null && this.pendingGeneration <= this.persistedGeneration) {
            this.pending = null
          }
          if (this.retryTimer && this.pending === null) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
          }
        },
        (error: unknown) => {
          this.log.error(`Could not write ${this.path}`, error)
          // Only retry if this failed write is still the latest snapshot and has not been
          // superseded by a newer queued or persisted save.
          if (writeGen === this.generation && writeGen > this.persistedGeneration) {
            this.pending = pending
            this.pendingGeneration = writeGen
            this.retryLater()
          }
        },
      )
      .finally(() => {
        this.running = null
      })
    await this.running
    if (this.pending && !this.timer && !this.retryTimer) await this.drain()
  }

  private retryLater(): void {
    if (this.timer || this.retryTimer) return
    const delay = Math.min(this.retryMs * 2 ** this.failures, MAX_RETRY_MS)
    this.failures++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.drain()
    }, delay)
    this.retryTimer.unref?.()
  }
}
