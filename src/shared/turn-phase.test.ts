import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ThreadState } from './thread'
import { turnPhase } from './turn-phase'

function running(entries: ThreadEntry[]): ThreadState {
  return {
    session: { status: 'running' } as ThreadState['session'],
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
}

const streamingReply: ThreadEntry = {
  kind: 'agent',
  id: 'a:1',
  markdown: 'Drafting response...',
  attachments: [],
  streaming: true,
}

const controlAsk = (outcome: 'done' | null): ThreadEntry => ({
  kind: 'control_ask',
  id: `ca:${outcome ?? 'pending'}`,
  surface: 'browser',
  step: 'sign_in',
  target: 'Tab 1',
  reason: 'Sign in required',
  outcome,
  after: 'a:1',
})

describe('turnPhase', () => {
  it('keeps writing when a started session or an answered control request follows the reply', () => {
    const started: ThreadEntry = {
      kind: 'session_started',
      id: 'ss:1',
      sessionId: 'child-1',
      after: 'a:1',
    }
    expect(turnPhase(running([streamingReply, started]))).toEqual({ phase: 'writing', count: 1 })
    expect(turnPhase(running([streamingReply, controlAsk('done')]))).toEqual({
      phase: 'writing',
      count: 1,
    })
  })

  it('works rather than writes while a control request waits for the user', () => {
    expect(turnPhase(running([streamingReply, controlAsk(null)]))).toEqual({
      phase: 'working',
      count: 1,
    })
  })
})
