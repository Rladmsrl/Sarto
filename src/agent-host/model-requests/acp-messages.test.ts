import { describe, expect, it } from 'vitest'
import {
  AcpMessages,
  SESSION_BYTES,
  SESSION_MESSAGES,
  SESSIONS,
  acpModelRequests,
  acpTurns,
} from './acp-messages'

const AGENT = 'pi' as const

function feed(
  store: AcpMessages,
  sessionId: string,
  rpcId: number,
  text: string,
  stop = 'end_turn',
) {
  const update = (u: object) => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: u },
  })
  store.add(AGENT, 'out', {
    jsonrpc: '2.0',
    id: rpcId,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text }] },
  })
  store.add(
    AGENT,
    'in',
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan' } }),
  )
  store.add(
    AGENT,
    'in',
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a.ts', kind: 'read' }),
  )
  store.add(
    AGENT,
    'in',
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
  )
  // The agent asks; Sarto answers with no session in its response.
  store.add(AGENT, 'in', {
    jsonrpc: '2.0',
    id: 90 + rpcId,
    method: 'session/request_permission',
    params: { sessionId },
  })
  store.add(AGENT, 'out', {
    jsonrpc: '2.0',
    id: 90 + rpcId,
    result: { outcome: { outcome: 'selected' } },
  })
  store.add(
    AGENT,
    'in',
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Do' } }),
  )
  store.add(
    AGENT,
    'in',
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ne.' } }),
  )
  store.add(AGENT, 'in', {
    jsonrpc: '2.0',
    id: rpcId,
    result: {
      stopReason: stop,
      usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 1000 },
    },
  })
}

describe('AcpMessages', () => {
  it('keeps each session its own messages, responses found by their request', () => {
    const store = new AcpMessages()
    feed(store, 's1', 1, 'First')
    feed(store, 's2', 2, 'Other')
    expect(store.of(AGENT, 's1')).toHaveLength(9)
    expect(store.of(AGENT, 's2')).toHaveLength(9)
    expect(
      store
        .of(AGENT, 's1')
        .map((m) => m.direction[0])
        .join(''),
    ).toBe('oiiiioiii')
  })

  it('reads a turn from its prompt to its answer', () => {
    const store = new AcpMessages()
    feed(store, 's1', 1, '<sarto-guide>You are working in Sarto.</sarto-guide> Sketch the dialog')
    const [turn] = acpTurns(store.of(AGENT, 's1'))
    expect(turn).toMatchObject({ prompt: 'Sketch the dialog', index: null })
    const [request] = turn.requests
    expect(request).toMatchObject({
      status: 'done',
      stop: 'end_turn',
      records: 9,
      tokens: { input: 1200, cacheRead: 1000, output: 80 },
    })
    expect(request.actions).toEqual([
      { kind: 'thinking', label: 'Thinking', count: 1 },
      { kind: 'read', label: 'Read a.ts', count: 1 },
      { kind: 'reply', label: 'Reply', count: 1 },
    ])
    expect(request.received.map((p) => [p.label, p.count, p.preview])).toEqual([
      ['agent_thought_chunk', 1, 'Plan'],
      ['tool_call', 1, 'Read a.ts'],
      ['tool_call_update', 1, ''],
      ['session/request_permission', 1, ''],
      ['agent_message_chunk', 2, 'Done.'],
      ['result', 1, 'end_turn'],
    ])
    expect(request.sent.map((p) => [p.label, p.count])).toEqual([
      ['session/prompt', 1],
      ['result', 1],
    ])
  })

  it("sums the model calls a turn's chunks carry when its answer reports no usage", () => {
    // Qwen Code 0.28.4: an empty chunk per model call, and a prompt answer without usage.
    const store = new AcpMessages()
    const usage = (u: object) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: u },
        },
      },
    })
    store.add('qwen', 'out', {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [{ type: 'text', text: 'Go' }] },
    })
    store.add(
      'qwen',
      'in',
      usage({ inputTokens: 12000, outputTokens: 300, totalTokens: 12300, cachedReadTokens: 10000 }),
    )
    store.add(
      'qwen',
      'in',
      usage({ inputTokens: 12800, outputTokens: 150, totalTokens: 12950, cachedReadTokens: 12000 }),
    )
    store.add('qwen', 'in', { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
    const [turn] = acpTurns(store.of('qwen', 's1'))
    expect(turn!.requests[0]!.tokens).toEqual({
      input: 2800,
      cacheRead: 22000,
      cacheWrite: null,
      cacheWrite1h: null,
      output: 450,
      reasoning: null,
    })
  })

  it("sums goose's model calls from its own notifications, each message once", () => {
    const store = new AcpMessages()
    const call = (messageId: string, usage: object) => ({
      jsonrpc: '2.0',
      method: '_goose/unstable/session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'message_usage', messageId, usage } },
    })
    const first = {
      inputTokens: 12000,
      outputTokens: 300,
      totalTokens: 12300,
      cacheReadTokens: 10000,
    }
    store.add('goose', 'out', {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [{ type: 'text', text: 'Go' }] },
    })
    store.add('goose', 'in', call('m1', first))
    store.add(
      'goose',
      'in',
      call('m2', {
        inputTokens: 12800,
        outputTokens: 150,
        totalTokens: 12950,
        cacheReadTokens: 12000,
      }),
    )
    store.add('goose', 'in', call('m1', first))
    store.add('goose', 'in', {
      jsonrpc: '2.0',
      id: 1,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 12800, outputTokens: 150, totalTokens: 12950 },
      },
    })
    const [turn] = acpTurns(store.of('goose', 's1'))
    expect(turn!.requests[0]!.tokens).toEqual({
      input: 2800,
      cacheRead: 22000,
      cacheWrite: null,
      cacheWrite1h: null,
      output: 450,
      reasoning: null,
    })
  })

  it('drops the oldest messages and the least recent sessions past their bounds', () => {
    const store = new AcpMessages()
    for (let i = 0; i < SESSION_MESSAGES + 5; i++) {
      store.add(AGENT, 'in', {
        method: 'session/update',
        params: { sessionId: 's1', update: { n: i } },
      })
    }
    const kept = store.of(AGENT, 's1')
    expect(kept).toHaveLength(SESSION_MESSAGES)
    expect(JSON.parse(kept[0].text).params.update.n).toBe(5)
    for (let i = 0; i < SESSIONS; i++) {
      store.add(AGENT, 'in', {
        method: 'session/update',
        params: { sessionId: `x${i}`, update: {} },
      })
    }
    expect(store.of(AGENT, 's1')).toHaveLength(0)
  })

  it('reads a turn back as the messages Sarto exchanged', async () => {
    const store = new AcpMessages()
    feed(store, 's1', 1, 'First')
    const reader = acpModelRequests(store)
    const target = {
      agentId: AGENT,
      cwd: '/',
      acpSessionId: 's1',
      configDir: null,
      parentAcpSessionId: null,
    }
    const page = await reader.page(target, null)
    const raw = await reader.raw(target, page!.turns[0].requests[0].raw, false)
    expect(raw.records).toHaveLength(9)
    expect((raw.records[0] as { method: string }).method).toBe('session/prompt')
    expect(await reader.summary(target)).toMatchObject({
      source: 'acp',
      requests: 1,
      tokens: { input: 1200 },
    })
  })

  it('keeps log.bytes exact after lazy .text reads and clears evicted slots immediately', () => {
    const store = new AcpMessages()
    const sessions = (
      store as unknown as {
        sessions: Map<
          string,
          {
            messages: Array<
              { accountedBytes: number; raw: unknown; serialized: string | null } | undefined
            >
            head: number
            bytes: number
          }
        >
      }
    ).sessions

    // Mix messages where estimated size differs from actual JSON length (small ints vs long floats/escapes).
    for (let i = 0; i < SESSION_MESSAGES; i++) {
      store.add(AGENT, 'in', {
        method: 'session/update',
        params: {
          sessionId: 's-exact',
          update: { n: i, flag: i % 2 === 0, ratio: 0.1234567890123456, quote: '"\\"\\n' },
        },
      })
    }

    // Trigger lazy JSON serialization on every message before eviction.
    for (const msg of store.of(AGENT, 's-exact')) {
      expect(msg.text.length).toBeGreaterThan(0)
    }

    // Push 10 more messages (below the 256 compaction threshold) to evict the oldest 10.
    for (let i = 0; i < 10; i++) {
      store.add(AGENT, 'in', {
        method: 'session/update',
        params: { sessionId: 's-exact', update: { extra: i } },
      })
    }

    const log = sessions.get(`${AGENT}\ns-exact`)!
    expect(log.head).toBe(10)
    for (let i = 0; i < log.head; i++) {
      expect(log.messages[i]).toBeUndefined()
    }
    const liveEntries = log.messages.slice(log.head)
    expect(liveEntries).toHaveLength(SESSION_MESSAGES)
    const expectedBytes = liveEntries.reduce((sum, entry) => sum + entry!.accountedBytes, 0)
    expect(log.bytes).toBe(expectedBytes)
    expect(log.bytes).toBeGreaterThan(0)
    expect(store.of(AGENT, 's-exact')).toHaveLength(SESSION_MESSAGES)
  })

  it('eagerly folds deeply nested and overly wide oversized payloads instead of bypassing byte limits', () => {
    const store = new AcpMessages()
    const sessions = (
      store as unknown as {
        sessions: Map<
          string,
          {
            messages: Array<
              { accountedBytes: number; raw: unknown; serialized: string | null } | undefined
            >
            head: number
            bytes: number
          }
        >
      }
    ).sessions

    // 1. Deeply nested (>12 levels) object hiding a 400 KiB string leaf.
    let nested: Record<string, unknown> = { payload: 'x'.repeat(400 * 1024) }
    for (let d = 0; d < 14; d++) nested = { child: nested }
    store.add(AGENT, 'in', {
      method: 'session/update',
      params: { sessionId: 's-deep', update: nested },
    })

    const deepLog = sessions.get(`${AGENT}\ns-deep`)!
    const deepEntry = deepLog.messages[0]!
    // Eagerly folded at add() time so the multi-hundred-KB raw object is released immediately.
    expect(deepEntry.raw).toBeNull()
    expect(deepEntry.serialized).not.toBeNull()
    expect(deepEntry.serialized!.length).toBeLessThan(10_000)
    expect(deepLog.bytes).toBe(deepEntry.accountedBytes)
    expect(deepLog.bytes).toBeLessThan(SESSION_BYTES)

    // 2. Wide object (>64 keys) hiding a 400 KiB string in key #70.
    const wideObj: Record<string, unknown> = {}
    for (let i = 0; i < 70; i++) wideObj[`k${i}`] = i === 69 ? 'y'.repeat(400 * 1024) : i
    store.add(AGENT, 'in', {
      method: 'session/update',
      params: { sessionId: 's-wide', update: wideObj },
    })

    const wideLog = sessions.get(`${AGENT}\ns-wide`)!
    const wideEntry = wideLog.messages[0]!
    expect(wideEntry.raw).toBeNull()
    expect(wideEntry.serialized).not.toBeNull()
    expect(wideEntry.serialized!.length).toBeLessThan(10_000)

    // 3. Wide array (>64 items) hiding a 400 KiB string at index 68.
    const wideArr: unknown[] = Array.from({ length: 70 }, (_, i) =>
      i === 68 ? 'z'.repeat(400 * 1024) : i,
    )
    store.add(AGENT, 'in', {
      method: 'session/update',
      params: { sessionId: 's-wide-arr', update: wideArr },
    })
    const wideArrEntry = sessions.get(`${AGENT}\ns-wide-arr`)!.messages[0]!
    expect(wideArrEntry.raw).toBeNull()
    expect(wideArrEntry.serialized).not.toBeNull()
    expect(wideArrEntry.serialized!.length).toBeLessThan(10_000)
  })
})
