import { describe, expect, it } from 'vitest'
import { canEditAt, hasAgentOutput, isEditablePrompt, isForkRewindBlockedAt } from './rewind'
import type { AgentId, StopReason, ThreadEntry } from './thread'

const userEntry = (id = 'e:1', text = 'hello'): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})

const noticeEntry = (id = 'e:2'): ThreadEntry => ({
  kind: 'notice',
  id,
  severity: 'warning',
  title: 'Stopped',
})

const turnEnd = (stopReason: StopReason, id = 'e:3'): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason,
  durationMs: 120,
})

describe('hasAgentOutput', () => {
  it('returns false for empty, user-only, notice-only, and zero-output cancelled turns', () => {
    expect(hasAgentOutput([])).toBe(false)
    expect(hasAgentOutput([userEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), noticeEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), turnEnd('cancelled')])).toBe(false)
    expect(
      hasAgentOutput([
        userEntry(),
        noticeEntry(),
        {
          kind: 'turn_end',
          id: 'e:4',
          stopReason: 'cancelled',
          durationMs: 250,
          used: 4096,
        },
      ]),
    ).toBe(false)
  })

  it.each<StopReason>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'])(
    'returns true for a completed turn_end with stopReason %s',
    (stopReason) => {
      expect(hasAgentOutput([userEntry(), turnEnd(stopReason)])).toBe(true)
    },
  )

  it('returns true when a cancelled turn contains any recorded agent output entry', () => {
    const outputs: ThreadEntry[] = [
      { kind: 'agent', id: 'a:1', markdown: 'partial', attachments: [], streaming: false },
      { kind: 'thought', id: 'th:1', markdown: 'thinking', streaming: false },
      {
        kind: 'tool',
        id: 't:1',
        title: 'Read',
        toolKind: 'read',
        status: 'cancelled',
        content: [],
        locations: [],
        permission: null,
        permissionResult: null,
      },
      {
        kind: 'plan',
        id: 'p:1',
        items: [{ content: 'step', status: 'pending', priority: 'medium' }],
      },
      { kind: 'subagent', id: 's:1', sessionId: 'child-1' },
      { kind: 'compaction', id: 'c:1', status: 'completed', summary: 'compacted' },
    ]
    for (const output of outputs) {
      expect(hasAgentOutput([userEntry(), output, turnEnd('cancelled')])).toBe(true)
    }
  })

  it('returns false when a failed or cancelled turn holds only Sarto cards', () => {
    const cards: ThreadEntry[] = [
      {
        kind: 'project_mcp',
        id: 'pm:1',
        servers: [{ name: 'db', target: 'node db.js' }],
        decision: 'skip',
        after: null,
      },
      {
        kind: 'project_hooks',
        id: 'ph:1',
        hooks: [{ event: 'PreToolUse', target: 'echo hi' }],
        decision: 'skip',
        after: null,
      },
      { kind: 'git', id: 'g:1', event: 'branch', branch: 'main', after: null },
      {
        kind: 'memory',
        id: 'm:1',
        layer: 'project',
        action: 'remember',
        memoryId: 'mem-1',
        title: 'Preference',
        status: 'written',
        undo: null,
        draft: null,
        after: null,
      },
      {
        kind: 'settings_change',
        id: 'sc:1',
        items: [],
        asked: true,
        expiresAt: null,
        outcome: { kind: 'declined' },
        after: null,
      },
    ]
    expect(hasAgentOutput([userEntry(), ...cards, noticeEntry(), turnEnd('cancelled')])).toBe(false)
    for (const card of cards) {
      expect(hasAgentOutput([userEntry(), card])).toBe(false)
    }
  })
})

describe('Antigravity subagent fork-rewind blocking', () => {
  const makeThread = (agentId: AgentId, entries: ThreadEntry[], noForkRewind = false) => ({
    order: entries.map((e) => e.id),
    byId: Object.fromEntries(entries.map((e) => [e.id, e])),
    session: { agentId, ...(noForkRewind ? { noForkRewind: true } : {}) },
  })

  const agentReply = (id: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown: 'ok',
    attachments: [],
    streaming: false,
  })

  const subagentEntry = (id: string): ThreadEntry => ({
    kind: 'subagent',
    id,
    sessionId: `child-${id}`,
  })

  const takeoverEntry = (id: string, agentId: AgentId): ThreadEntry => ({
    kind: 'takeover',
    id,
    agentId,
    turns: 1,
    omitted: 0,
    carried: '',
    after: null,
  })

  it('allows turn 1 reset and blocks turn 2+ when an Antigravity session has invoked subagents', () => {
    const thread = makeThread('antigravity', [
      userEntry('u:1', 'first'),
      subagentEntry('s:1'),
      agentReply('a:1'),
      userEntry('u:2', 'second'),
      agentReply('a:2'),
    ])
    expect(isEditablePrompt(thread, 0)).toBe(true)
    expect(isEditablePrompt(thread, 3)).toBe(true)
    expect(isForkRewindBlockedAt(thread, 0)).toBe(false)
    expect(isForkRewindBlockedAt(thread, 3)).toBe(true)
    expect(canEditAt(thread, 0)).toBe(true)
    expect(canEditAt(thread, 3)).toBe(false)
    // When older pages exist before index 0, index 0 is not the first turn.
    expect(canEditAt(thread, 0, -1, true)).toBe(false)
  })

  it('scopes subagent blocking to the current native session after a takeover', () => {
    const beforeOnly = makeThread('antigravity', [
      userEntry('u:1', 'claude turn'),
      subagentEntry('s:old'),
      agentReply('a:1'),
      takeoverEntry('tk:1', 'antigravity'),
      userEntry('u:2', 'agy first'),
      agentReply('a:2'),
      userEntry('u:3', 'agy second'),
      agentReply('a:3'),
    ])
    expect(canEditAt(beforeOnly, 0)).toBe(false)
    expect(canEditAt(beforeOnly, 4)).toBe(true)
    expect(canEditAt(beforeOnly, 6)).toBe(true)

    const afterTakeover = makeThread('antigravity', [
      userEntry('u:1', 'claude turn'),
      agentReply('a:1'),
      takeoverEntry('tk:1', 'antigravity'),
      userEntry('u:2', 'agy first'),
      subagentEntry('s:new'),
      agentReply('a:2'),
      userEntry('u:3', 'agy second'),
      agentReply('a:3'),
    ])
    expect(canEditAt(afterTakeover, 3, 2, true)).toBe(true)
    expect(canEditAt(afterTakeover, 6, 2, true)).toBe(false)
  })
})
