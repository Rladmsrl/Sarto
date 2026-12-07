import { describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot } from '@shared/thread'
import { newTurnScope, type MapperOutput } from '../session-updates'
import type { SessionTarget } from '../connection'
import { AcpMetrics } from './acp-metrics'

function makeHost(startAt = 10_000) {
  let clock = startAt
  let thread = threadFromSnapshot({
    session: {
      id: 's1',
      agentId: 'gemini',
      projectPath: '/tmp/p',
      acpSessionId: 'acp-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: clock,
      turnStartUsed: null,
      createdAt: clock,
      updatedAt: clock,
      parentId: null,
      origin: 'user',
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const target: Pick<SessionTarget, 'context' | 'apply'> = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      now: clock,
      nextId: () => 'id',
      sessionIdFor: () => null,
      scope: newTurnScope(),
    }),
    apply: (out: MapperOutput) => {
      if (out.patches.length > 0) thread = applyPatches(thread, out.patches)
    },
  }
  return {
    host: {
      target: (id: string) => (id === 'acp-1' ? target : undefined),
      now: () => clock,
    },
    advance(ms: number) {
      clock += ms
    },
    session: () => thread.session,
  }
}

describe('AcpMetrics', () => {
  it('records per-step speed and lastRequest for chunk/goose usage while excluding tool time', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000) // TTFT = 1s
    metrics.onOutput('acp-1')
    advance(2_000) // 2s streaming
    metrics.onToolState('acp-1', 't1', false)
    advance(5_000) // 5s tool execution must not inflate model duration
    metrics.onStepTokens('acp-1', {
      total: 10_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 9_000,
      cacheWrite: null,
    })

    // Streamed 400 tokens over 2s -> 200 tok/s, approx false, TTFT 1s.
    expect(session().speed?.last).toEqual({
      tokens: 400,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({
      input: 1_000,
      cacheRead: 9_000,
      output: 400,
    })

    // Turn-end summary does not overwrite per-step metrics already recorded.
    const speedAfterStep = session().speed
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 10_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 9_000,
      cacheWrite: null,
    })
    expect(session().speed).toEqual(speedAfterStep)
  })

  it('falls back to turn-end PromptResult.tokens for agents without per-step updates and degrades gracefully without cache', () => {
    const { host, advance, session } = makeHost(5_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000)
    metrics.onOutput('acp-1')
    advance(3_000)
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 4_300,
      input: 4_000,
      output: 300,
      thought: null,
      cacheRead: null,
      cacheWrite: null,
    })

    // Pure streamed reply without tools -> 300 tokens / 3s = 100 tok/s; cacheRead stays null.
    expect(session().speed?.last).toEqual({
      tokens: 300,
      ms: 3_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({
      input: 4_000,
      cacheRead: null,
      output: 300,
    })
  })

  it('uses approximate end-to-end timing for turn-end summaries when tools ran mid-turn', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(500)
    metrics.onOutput('acp-1')
    advance(1_000)
    metrics.onToolState('acp-1', 't1', false)
    advance(2_500)
    metrics.onToolState('acp-1', 't1', true)
    advance(1_000)
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 10_500,
      input: 2_000,
      output: 500,
      thought: null,
      cacheRead: 8_000,
      cacheWrite: null,
    })

    // Total turn time 5s, marked approx: true because tool execution was included.
    expect(session().speed?.last).toEqual({
      tokens: 500,
      ms: 5_000,
      approx: true,
      firstTokenMs: null,
    })
  })

  it('times multi-step pre-tool onStepTokens sequences (e.g. Qwen Code) without corrupting step 2', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(500) // t=1500, TTFT = 500ms
    metrics.onOutput('acp-1')
    advance(1_000) // t=2500, 1s streaming
    metrics.onStepTokens('acp-1', {
      total: 1_200,
      input: 1_000,
      output: 200,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 200,
      ms: 1_000,
      approx: false,
      firstTokenMs: 500,
    })
    expect(session().lastRequest).toMatchObject({ at: 1_000, ms: 1_500, output: 200 })

    // Step 1's parallel tools run after Step 1's tokens were already reported.
    advance(100) // t=2600
    metrics.onToolState('acp-1', 't1', false)
    advance(100) // t=2700
    metrics.onToolState('acp-1', 't2', false)
    advance(2_300) // t=5000
    metrics.onToolState('acp-1', 't1', true)
    advance(2_600) // t=7600 (last tool ends -> Step 2 sentAt = 7600)
    metrics.onToolState('acp-1', 't2', true)

    advance(1_000) // t=8600, Step 2 TTFT = 1s
    metrics.onOutput('acp-1')
    advance(2_000) // t=10600, Step 2 streaming = 2s
    metrics.onStepTokens('acp-1', {
      total: 2_400,
      input: 2_000,
      output: 400,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 400,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({ at: 7_600, ms: 3_000, output: 400 })
  })

  it('times post-tool onStepTokens (Goose) across both text and textless subsequent tool steps', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000) // t=2000
    metrics.onOutput('acp-1')
    advance(2_000) // t=4000
    metrics.onToolState('acp-1', 't1', false)
    advance(5_000) // t=9000
    metrics.onToolState('acp-1', 't1', true)
    advance(100) // t=9100 (Goose reports Step 1 tokens after tool completes)
    metrics.onStepTokens('acp-1', {
      total: 1_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 400,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({ at: 1_000, ms: 3_000, output: 400 })

    // Step 2 is textless: goes straight to tool t2 after 1.5s of model thinking/tool-call generation.
    advance(1_400) // t=10500 (1500ms after t1 finished at 9000)
    metrics.onToolState('acp-1', 't2', false)
    advance(3_500) // t=14000
    metrics.onToolState('acp-1', 't2', true)
    advance(100) // t=14100
    metrics.onStepTokens('acp-1', {
      total: 1_150,
      input: 1_000,
      output: 150,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 150,
      ms: 1_500,
      approx: true,
      firstTokenMs: null,
    })
    expect(session().lastRequest).toMatchObject({ at: 9_000, ms: 1_500, output: 150 })

    // Step 3 streams text after t2 completed at 14000.
    advance(900) // t=15000 (TTFT = 1000ms)
    metrics.onOutput('acp-1')
    advance(2_000) // t=17000
    metrics.onStepTokens('acp-1', {
      total: 2_300,
      input: 2_000,
      output: 300,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 300,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({ at: 14_000, ms: 3_000, output: 300 })
  })

  it('promotes nextSentAt when a textless tool step starts after a completed tool batch without prior onStepTokens', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000) // t=2000
    metrics.onOutput('acp-1')
    advance(2_000) // t=4000
    metrics.onToolState('acp-1', 't1', false)
    advance(5_000) // t=9000
    metrics.onToolState('acp-1', 't1', true)

    // No onStepTokens for step 1; step 2 starts directly with tool t2 at t=10500.
    advance(1_500) // t=10500
    metrics.onToolState('acp-1', 't2', false)
    advance(3_500) // t=14000
    metrics.onToolState('acp-1', 't2', true)
    advance(100) // t=14100
    metrics.onStepTokens('acp-1', {
      total: 1_200,
      input: 1_000,
      output: 200,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 200,
      ms: 1_500,
      approx: true,
      firstTokenMs: null,
    })
    expect(session().lastRequest).toMatchObject({ at: 9_000, ms: 1_500, output: 200 })
  })

  it('advances sentAt when mid-tool onStepTokens is followed by tool completion and step 2', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000) // t=2000
    metrics.onOutput('acp-1')
    advance(2_000) // t=4000
    metrics.onToolState('acp-1', 't1', false)
    advance(5_000) // t=9000 (onStepTokens while t1 is still open)
    metrics.onStepTokens('acp-1', {
      total: 1_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    advance(1_000) // t=10000 (t1 completes -> Step 2 sentAt = 10000)
    metrics.onToolState('acp-1', 't1', true)
    advance(1_000) // t=11000 (TTFT = 1000ms)
    metrics.onOutput('acp-1')
    advance(2_000) // t=13000
    metrics.onStepTokens('acp-1', {
      total: 1_300,
      input: 1_000,
      output: 300,
      thought: null,
      cacheRead: 0,
      cacheWrite: null,
    })
    expect(session().speed?.last).toEqual({
      tokens: 300,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({ at: 10_000, ms: 3_000, output: 300 })
  })
})
