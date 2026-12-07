// What the Claude Code mapper makes of the SDK's messages, against the same thread model ACP fills.

import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { applyPatches, threadEntries, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { newTurnScope, type MapperContext } from '../session-updates'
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
      thread = applyPatches(thread, out.patches)
    }
  }
  return { entries: threadEntries(thread), patches }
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
})

describe('prompt cache anchoring', () => {
  it('advances usage.cache.lastRequestAt to message_stop after long generation', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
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
          turnStartedAt: 1_000,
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
      const emitAt = (now: number, message: Record<string, unknown>) => {
        vi.setSystemTime(now)
        for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
          const out = delivery.map({
            thread,
            replaying: false,
            cancelling: false,
            scope,
            now,
            nextId: () => `e:${++n}`,
            sessionIdFor: () => null,
          })
          thread = applyPatches(thread, out.patches)
        }
      }

      emitAt(2_000, {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 9_000,
              cache_creation_input_tokens: 0,
              output_tokens: 1,
            },
          },
        },
      })
      expect(thread.session.usage?.cache?.lastRequestAt).toBe(2_000)

      emitAt(32_000, {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'message_delta', usage: { output_tokens: 250 } },
      })
      emitAt(32_000, {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'message_stop' },
      })
      expect(thread.session.usage?.cache?.lastRequestAt).toBe(32_000)
      expect(thread.session.lastRequest).toMatchObject({
        at: 1_000,
        input: 1_000,
        cacheRead: 9_000,
        output: 250,
        ms: 31_000,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores message_stop timing and cache anchoring while cancelling', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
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
          turnStartedAt: 1_000,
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
      const emitAt = (now: number, message: Record<string, unknown>, cancelling = false) => {
        vi.setSystemTime(now)
        for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
          const out = delivery.map({
            thread,
            replaying: false,
            cancelling,
            scope,
            now,
            nextId: () => `e:${++n}`,
            sessionIdFor: () => null,
          })
          thread = applyPatches(thread, out.patches)
        }
      }

      emitAt(2_000, {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 9_000,
              cache_creation_input_tokens: 0,
              output_tokens: 1,
            },
          },
        },
      })
      expect(thread.session.usage?.cache?.lastRequestAt).toBe(2_000)

      emitAt(25_000, {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'message_delta', usage: { output_tokens: 200 } },
      })
      emitAt(
        25_000,
        {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'message_stop' },
        },
        true,
      )
      expect(thread.session.usage?.cache?.lastRequestAt).toBe(2_000)
      expect(thread.session.speed).toBeUndefined()
      expect(thread.session.lastRequest?.output).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
