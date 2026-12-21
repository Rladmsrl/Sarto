// What the Claude Code mapper makes of the SDK's messages, against the same thread model ACP fills.

import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { applyPatches, threadEntries, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { ClaudeMapper } from './mapper'
import type { SdkMessage } from './sdk'

function run(messages: Record<string, unknown>[]) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'claude-code',
      projectPath: os.tmpdir(),
      acpSessionId: 'claude-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const mapper = new ClaudeMapper('claude-1', os.tmpdir())
  const scope = newTurnScope()
  let n = 0
  const patches: unknown[] = []
  const effects: MapperEffect[] = []
  for (const message of messages) {
    for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
      const ctx: MapperContext = {
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      const out = delivery.map(ctx)
      patches.push(...out.patches)
      effects.push(...out.effects)
      thread = applyPatches(thread, out.patches)
    }
  }
  return { entries: threadEntries(thread), patches, effects }
}

const status = (uuid: string, extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'status',
  uuid,
  status: null,
  ...extra,
})
const compacting = (uuid: string) => status(uuid, { status: 'compacting' })
const settled = (uuid: string, result: 'success' | 'failed' = 'success', error?: string) =>
  status(uuid, { compact_result: result, ...(error ? { compact_error: error } : {}) })
const boundary = (uuid: string) => ({
  type: 'system',
  subtype: 'compact_boundary',
  uuid,
  compact_metadata: { trigger: 'manual', pre_tokens: 1_000 },
})

describe('a compaction', () => {
  it('is one entry when the result comes before the boundary', () => {
    const { entries } = run([compacting('a'), settled('b'), boundary('c')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:a', status: 'completed' }])
  })

  it('is one entry when the boundary comes before the result', () => {
    const { entries } = run([compacting('a'), boundary('c'), settled('b')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:a', status: 'completed' }])
  })

  it('is one entry from a boundary alone, as older Claude Code sends it', () => {
    const { entries } = run([boundary('c')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:c', status: 'completed' }])
  })

  it('stays one entry when the status repeats', () => {
    const { entries } = run([compacting('a'), compacting('a2'), settled('b'), boundary('c')])
    expect(entries).toHaveLength(1)
  })

  it('completes once, so a count of completed compactions is not raised twice', () => {
    const { patches } = run([compacting('a'), settled('b'), boundary('c')])
    expect(patches.filter((patch) => JSON.stringify(patch).includes('completed'))).toHaveLength(1)
  })

  it('keeps each of two in a row as its own entry', () => {
    const { entries } = run([
      compacting('a'),
      settled('b'),
      boundary('c'),
      compacting('d'),
      settled('e'),
      boundary('f'),
    ])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'completed' },
      { kind: 'compaction', id: 'c:d', status: 'completed' },
    ])
  })

  it('does not let a boundary alone after one that ended join it', () => {
    const { entries } = run([compacting('a'), settled('b'), boundary('c'), boundary('d')])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'completed' },
      { kind: 'compaction', id: 'c:d', status: 'completed' },
    ])
  })

  it('ends as failed, with the error, and adds nothing else', () => {
    const { entries } = run([compacting('a'), settled('b', 'failed', 'too long')])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'failed', summary: 'too long' },
    ])
  })
})

describe('holdsIdleBack', () => {
  it('treats running non-shell background tasks as holding idle back, but not shell tasks', () => {
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    expect(mapper.holdsIdleBack()).toBe(false)

    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sh-1',
      task_type: 'local_bash',
      description: 'Dev server',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(false)

    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'mon-1',
      task_type: 'monitor_mcp',
      description: 'Watch logs',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(true)

    mapper.live({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'mon-1',
      status: 'completed',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(false)

    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'rem-1',
      task_type: 'remote_agent',
      description: 'Remote worker',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(true)
  })

  it('registers fallback background work when a streamed preview finishes with run_in_background', () => {
    const { entries, effects } = run([
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm-bg' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu-bg', name: 'Bash', input: {} },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'm-bg',
          content: [
            {
              type: 'tool_use',
              id: 'tu-bg',
              name: 'Bash',
              input: { command: 'sleep 60', run_in_background: true },
            },
          ],
        },
      },
    ])
    expect(entries).toMatchObject([
      { kind: 'tool', id: 't:tu-bg', title: 'sleep 60', status: 'pending' },
    ])
    expect(effects.filter((effect) => effect.kind === 'background')).toHaveLength(1)
  })

  it('matches final task status for failed and stopped outcomes regardless of list-removal order', () => {
    for (const reported of ['failed', 'stopped'] as const) {
      for (const listFirst of [false, true]) {
        const listRemoval = {
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [],
        }
        const terminal = {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'b1',
          status: reported,
          summary: `${reported} summary`,
          usage: { duration_ms: 5_000 },
        }
        const { effects } = run([
          {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Build' }],
          },
          ...(listFirst ? [listRemoval, terminal] : [terminal, listRemoval]),
        ])
        const snapshots = effects.flatMap((effect) =>
          effect.kind === 'tasks' ? [effect.tasks] : [],
        )
        expect(snapshots.at(-1)).toMatchObject([
          { id: 'b1', status: reported, summary: `${reported} summary` },
        ])
        expect(effects.filter((effect) => effect.kind === 'backgroundRunning')).toEqual([
          { kind: 'backgroundRunning', running: true, listed: true },
          { kind: 'backgroundRunning', running: false, listed: true },
        ])
      }
    }
  })

  it('allows explicit task_updated without summary to correct inferred status and timing, then locks it', () => {
    const { effects } = run([
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Build' }],
      },
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
      },
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'b1',
        patch: { status: 'failed', end_time: 123_456 },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'b1',
        status: 'completed',
        summary: 'Exit code 2',
      },
    ])
    const snapshots = effects.flatMap((effect) => (effect.kind === 'tasks' ? [effect.tasks] : []))
    expect(snapshots.at(-1)).toMatchObject([
      { id: 'b1', status: 'failed', endedAt: 123_456, summary: 'Exit code 2' },
    ])
  })
})
