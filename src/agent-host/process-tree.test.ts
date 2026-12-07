import { describe, expect, it } from 'vitest'
import { AgentTrees } from './agent-trees'
import {
  processControl,
  terminateTrees,
  type ProcessControl,
  type ToolOptions,
} from './process-tree'
import type { AgentProcessesFile, JsonFile } from './storage'

function fakeFile(): JsonFile<AgentProcessesFile> {
  return {
    load: async () => ({ version: 1, processes: [] }),
    save: () => {},
    flush: async () => {},
  } as unknown as JsonFile<AgentProcessesFile>
}

describe('processControl list happens-before guarantees and AgentTrees monitoring', () => {
  it('only reuses an in-flight ps listing when allowStaleInFlight is true, never for termination', async () => {
    let runCount = 0
    let releaseFirst!: () => void
    let markFirstStarted!: () => void
    const firstInFlight = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    const run = async (): Promise<string> => {
      runCount += 1
      if (runCount === 1) {
        markFirstStarted()
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        // First snapshot predates child 202.
        return '100 1 100 00:10\n'
      }
      // Second snapshot started after termination request and sees newly spawned child 202.
      return '100 1 100 00:10\n202 100 202 00:01\n'
    }

    const base = processControl('darwin', { run })
    const killed: Array<{ target: number; signal: NodeJS.Signals | 0 }> = []
    const control: ProcessControl = {
      ...base,
      kill(target, signal) {
        killed.push({ target, signal })
      },
    }

    // Start an initial listing and wait until its `ps` invocation is actively in flight.
    const advisory1 = control.list({ allowStaleInFlight: true })
    await firstInFlight
    expect(runCount).toBe(1)

    // Another advisory caller with allowStaleInFlight: true shares the in-flight listing (no extra ps run).
    const advisory2 = control.list({ allowStaleInFlight: true })
    expect(runCount).toBe(1)

    // Termination must NOT reuse the stale in-flight listing; it must start a fresh `ps` snapshot.
    const terminatedPromise = terminateTrees(control, [
      { pid: 100, startedAt: Date.now() - 10_000 },
    ])
    const terminated = await terminatedPromise
    expect(runCount).toBe(2)
    expect(terminated.members.map((m) => m.pid).sort((a, b) => a - b)).toEqual([100, 202])
    expect(killed).toContainEqual({ target: -202, signal: 'SIGTERM' })

    releaseFirst()
    const [staleRows1, staleRows2] = await Promise.all([advisory1, advisory2])
    expect(staleRows1.map((r) => r.pid)).toEqual([100])
    expect(staleRows2).toBe(staleRows1)
    expect(runCount).toBe(2)
  })

  it('passes allowStaleInFlight: true only from periodic AgentTrees active monitoring, not direct note or reap', async () => {
    const calls: Array<ToolOptions | undefined> = []
    const control: ProcessControl = {
      platform: 'darwin',
      async list(options) {
        calls.push(options)
        return []
      },
      kill: () => {},
      delay: async () => {},
    }
    const trees = new AgentTrees({
      file: fakeFile(),
      control,
      graceMs: 10,
      noteMs: 10,
      log: () => {},
    })

    const root = { pid: 500, startedAt: Date.now() - 1_000 }
    trees.launched(root)

    // Periodic talking flush passes { allowStaleInFlight: true }.
    trees.active(root)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(calls).toEqual([{ allowStaleInFlight: true }])

    // Direct pre-stop note() leaves allowStaleInFlight unset.
    await trees.note(root, { quitting: false })
    expect(calls[1]).toEqual({ quitting: false })
    expect(calls[1]?.allowStaleInFlight).toBeUndefined()

    // reap() leaves allowStaleInFlight unset.
    await trees.reap(root, 'agent', { quitting: false })
    expect(calls[2]).toEqual({ quitting: false })
    expect(calls[2]?.allowStaleInFlight).toBeUndefined()

    await trees.close()
  })
})
