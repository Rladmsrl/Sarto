// Stage timings of opening a remote Claude Code run, logged as one line, so a slow start shows
// whether the project snapshot, the link or Claude Code on the model host took the time. Only
// fixed stage names, durations and counts go in: never paths, file contents or error text.

import { performance } from 'node:perf_hooks'
import type { LogFn } from '../storage'

export interface StartupTiming {
  measure<T>(stage: string, operation: () => Promise<T> | T): Promise<T>
  note(key: string, value: number): void
  finish(ok: boolean): void
}

export function startupTiming(
  log: LogFn,
  side: 'controller' | 'host',
  runId: string,
  resume: boolean,
): StartupTiming {
  const started = performance.now()
  const stages: string[] = []
  const notes: string[] = []
  let done = false
  return {
    async measure(stage, operation) {
      const begin = performance.now()
      let status = ''
      try {
        return await operation()
      } catch (error) {
        status = ' failed'
        throw error
      } finally {
        stages.push(`${stage} ${Math.round(performance.now() - begin)} ms${status}`)
      }
    },
    note(key, value) {
      notes.push(`${key}=${value}`)
    },
    finish(ok) {
      if (done) return
      done = true
      const total = Math.round(performance.now() - started)
      const ref = runId.replace(/^rc-/, '').slice(0, 8)
      const parts = [stages.join(', '), notes.join(' ')].filter((part) => part !== '')
      try {
        log(
          'info',
          `Remote Claude ${resume ? 'resume' : 'open'} (${side}, run ${ref}) ${ok ? 'ok' : 'failed'} in ${total} ms${parts.length > 0 ? `: ${parts.join('; ')}` : ''}`,
        )
      } catch {
        // A diagnostic line never changes how the open ends.
      }
    },
  }
}

/** UTF-8 bytes of the snapshot files sent with an open. */
export function snapshotBytes(files: readonly { content: string }[]): number {
  let total = 0
  for (const file of files) total += Buffer.byteLength(file.content, 'utf8')
  return total
}
