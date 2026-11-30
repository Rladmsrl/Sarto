import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChannelMessage } from '@shared/remote/channel'
import { Outbox, type OutboxOptions, type OutboxWriteTiming } from './outbox'

function event(value: Record<string, unknown>): ChannelMessage {
  return { kind: 'json', value: { type: 'event', event: value } }
}

const summary = (id: string, n: number) => event({ type: 'session.summary', summary: { id, n } })
const patches = (sessionId: string, seq: number) =>
  event({
    type: 'session.patches',
    batch: { sessionId, seq, patches: [{ op: 'entry.appendText', id: 'e', text: `${seq}` }] },
  })
const removed = (sessionId: string) => event({ type: 'session.removed', sessionId })

/** What a sent message was, as `summary:<id>:<n>`, `patches:<id>:<from>-<seq>` or its type. */
function label(message: ChannelMessage): string {
  if (message.kind !== 'json') return 'bytes'
  const value = message.value as { type: string; event?: Record<string, unknown> }
  const { event: e } = value
  if (!e) return value.type
  if (e.type === 'session.summary') {
    const s = e.summary as { id: string; n: number }
    return `summary:${s.id}:${s.n}`
  }
  if (e.type === 'session.patches') {
    const b = e.batch as { sessionId: string; seq: number; from?: number }
    return `patches:${b.sessionId}:${b.from ?? b.seq}-${b.seq}`
  }
  return e.type as string
}

function setup(options: Partial<OutboxOptions> = {}) {
  vi.useFakeTimers()
  let now = 10_000
  const sent: string[] = []
  const outbox = new Outbox({
    acks: true,
    overflowed: () => {},
    dropped: () => {},
    now: () => now,
    ...options,
  })
  outbox.attach({
    channel: {
      send: (message) => {
        sent.push(label(message))
        return Promise.resolve()
      },
    },
    transport: { buffered: () => 0, drained: () => Promise.resolve() },
  })
  return {
    outbox,
    sent,
    advance(ms: number) {
      now += ms
      vi.advanceTimersByTime(ms)
    },
  }
}

describe('a paced device session', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends each session its latest summary with the patches, all that waits once a pace', () => {
    const { outbox, sent, advance } = setup()
    outbox.pace(1000)
    void outbox.push(summary('a', 1))
    expect(sent).toEqual(['summary:a:1'])

    void outbox.push(patches('a', 1))
    void outbox.push(summary('a', 2))
    void outbox.push(patches('b', 1))
    void outbox.push(removed('c'))
    void outbox.push(patches('a', 2))
    void outbox.push(summary('a', 3))
    expect(sent).toEqual(['summary:a:1'])

    advance(999)
    expect(sent).toEqual(['summary:a:1'])
    advance(1)
    expect(sent).toEqual([
      'summary:a:1',
      'patches:a:1-1',
      'patches:b:1-1',
      'session.removed',
      'patches:a:2-2',
      'summary:a:3',
    ])
  })

  it('merges a session patches past other sessions summaries', () => {
    const { outbox, sent, advance } = setup()
    outbox.pace(1000)
    void outbox.push(summary('z', 1))
    void outbox.push(patches('a', 1))
    void outbox.push(summary('b', 1))
    void outbox.push(patches('a', 2))
    advance(1000)
    expect(sent).toEqual(['summary:z:1', 'patches:a:1-2', 'summary:b:1'])
  })

  it('sends what waits at once when a message that does not wait comes', () => {
    const { outbox, sent } = setup()
    outbox.pace(1000)
    void outbox.push(summary('a', 1))
    void outbox.push(patches('a', 1))
    void outbox.push(summary('a', 2))
    void outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })
    // What waits goes at once rather than at the next pace, keeping the summary ahead of a global answer.
    expect(sent).toEqual(['summary:a:1', 'patches:a:1-1', 'summary:a:2', 'response'])
  })

  it('keeps every summary of a device that asks for no pace', () => {
    const { outbox, sent } = setup()
    void outbox.push(summary('a', 1))
    void outbox.push(summary('a', 2))
    expect(sent).toEqual(['summary:a:1', 'summary:a:2'])
  })
})

describe('the time a message took', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is reported once its last frame is written, merged batches as one, never twice', async () => {
    const timings: OutboxWriteTiming[] = []
    const t = setup({ onWritten: (timing) => timings.push(timing) })
    t.outbox.pace(100)
    t.outbox.push(patches('a', 1))
    t.advance(50)
    t.outbox.push(patches('a', 2), { kind: 'live', eventType: 'session.patches', startedAt: 0 })
    t.outbox.push(patches('a', 3))
    t.advance(50)
    await vi.waitFor(() => expect(timings).toHaveLength(1))
    expect(t.sent).toEqual(['patches:a:1-1', 'patches:a:2-3'])
    expect(timings[0]).toMatchObject({ merged: 2, enqueuedAt: 10_050 })
    expect(timings[0]!.sendStartedAt).toBe(10_100)

    // A new connection gets it again, which is not reported again.
    t.outbox.attach({
      channel: { send: () => Promise.resolve() },
      transport: { buffered: () => 0, drained: () => Promise.resolve() },
    })
    await Promise.resolve()
    expect(timings).toHaveLength(1)
  })
})

describe('a device behind on its acknowledgements', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const answer = (id: number, size = 0): ChannelMessage => ({
    kind: 'json',
    value: { type: 'response', id, result: 'x'.repeat(size) },
  })
  const limits = {
    inFlightBytes: 1000,
    highPriorityReserveBytes: 400,
    smallMessageBytes: 200,
  }

  it('holds back what passes the byte window until acknowledged', () => {
    const t = setup({ limits })
    void t.outbox.push(answer(1, 900))
    void t.outbox.push(answer(2, 900))
    expect(t.sent).toEqual(['response'])
    t.outbox.ack(1)
    expect(t.sent).toEqual(['response', 'response'])
  })

  it('lets a small answer pass a large one in the reserve, and keeps a session in order', () => {
    const sent: unknown[] = []
    const t = setup({ limits })
    t.outbox.attach({
      channel: {
        send: (message) => {
          const value = message.kind === 'json' ? (message.value as { id?: number }) : null
          sent.push(value?.id ?? label(message))
          return Promise.resolve()
        },
      },
      transport: { buffered: () => 0, drained: () => Promise.resolve() },
    })
    void t.outbox.push(answer(1, 900))
    void t.outbox.push(answer(2, 900))
    // Too large to pass anything, as the answer asked of its session is not.
    void t.outbox.push(
      event({
        type: 'session.patches',
        batch: { sessionId: 'a', seq: 1, patches: [{ op: 'x', text: 'y'.repeat(300) }] },
      }),
    )
    void t.outbox.push(answer(3), { kind: 'answer', method: 'm', sessionId: 'a', startedAt: 0 })
    void t.outbox.push(answer(4))
    // 4 passes in the reserve; 3 waits for its session's patches, which wait for the window.
    expect(sent).toEqual([1, 4])
    t.outbox.ack(2)
    expect(sent).toEqual([1, 4, 2])
    t.outbox.ack(3)
    expect(sent).toEqual([1, 4, 2, 'patches:a:1-1', 3])
  })

  it('does not starve an entry larger than inFlightBytes under continuous urgent traffic', () => {
    const sent: unknown[] = []
    const t = setup({
      limits: {
        inFlightBytes: 1024 * 1024,
        highPriorityReserveBytes: 64 * 1024,
        smallMessageBytes: 16 * 1024,
      },
    })
    t.outbox.attach({
      channel: {
        send: (message) => {
          const value = message.kind === 'json' ? (message.value as { id?: number }) : null
          sent.push(value?.id ?? label(message))
          return Promise.resolve()
        },
      },
      transport: { buffered: () => 0, drained: () => Promise.resolve() },
    })

    // First message occupies unacked so the >1 MiB entry queues at head.
    void t.outbox.push(answer(1, 100))
    const oversized = answer(2, 1024 * 1024 + 512)
    void t.outbox.push(oversized)
    expect(sent).toEqual([1])

    // Push more than 8 urgent answers while acknowledging one by one so unacked never hits 0 on its own.
    let acked = 0
    for (let id = 10; id < 25; id++) {
      void t.outbox.push(answer(id, 10))
      if (sent.length > acked + 1) t.outbox.ack(++acked)
    }
    // Overtaking stops after 8 urgent entries so unacked can drain to 0 and oversized sends next.
    expect(sent).not.toContain(2)
    expect(sent.length).toBeLessThanOrEqual(1 + 8)

    // Draining remaining unacked entries sends the >1 MiB entry before any further urgent answers.
    while (acked < sent.length) t.outbox.ack(++acked)
    expect(sent).toContain(2)
    const oversizedPos = sent.indexOf(2)
    expect(oversizedPos).toBeLessThanOrEqual(9)
    expect(sent.slice(oversizedPos + 1)).toEqual(
      Array.from({ length: 25 - (10 + oversizedPos - 1) }, (_, i) => 10 + oversizedPos - 1 + i),
    )
  })

  it('keeps resync and global responses behind queued state and session events', () => {
    const sent: string[] = []
    const t = setup({
      limits: {
        inFlightBytes: 1000,
        highPriorityReserveBytes: 400,
        smallMessageBytes: 200,
      },
    })
    t.outbox.attach({
      channel: {
        send: (message) => {
          if (message.kind === 'json') {
            const value = message.value as { type: string; id?: number }
            if (value.type === 'response') {
              sent.push(`response:${value.id}`)
              return Promise.resolve()
            }
          }
          sent.push(label(message))
          return Promise.resolve()
        },
      },
      transport: { buffered: () => 0, drained: () => Promise.resolve() },
    })

    // Fill the byte window with a large answer.
    void t.outbox.push(answer(1, 900))
    // Queue a session.summary, then a global sessions.list response, then a resync.
    void t.outbox.push(summary('a', 2))
    void t.outbox.push(answer(2), { kind: 'answer', method: 'sessions.list', startedAt: 0 })
    void t.outbox.push({ kind: 'json', value: { type: 'resync' } })
    // Neither sessions.list nor resync may overtake summary('a', 2) in the reserve.
    expect(sent).toEqual(['response:1'])

    t.outbox.ack(1)
    expect(sent).toEqual(['response:1', 'summary:a:2', 'response:2', 'resync'])
  })

  it('does not let resync overtake queued session events or state events', () => {
    const sent: string[] = []
    const t = setup({
      limits: {
        inFlightBytes: 1000,
        highPriorityReserveBytes: 400,
        smallMessageBytes: 200,
      },
    })
    t.outbox.attach({
      channel: {
        send: (message) => {
          sent.push(label(message))
          return Promise.resolve()
        },
      },
      transport: { buffered: () => 0, drained: () => Promise.resolve() },
    })

    void t.outbox.push(answer(1, 900))
    void t.outbox.push(event({ type: 'projects.changed', projects: [] }))
    void t.outbox.push({ kind: 'json', value: { type: 'resync' } })
    expect(sent).toEqual(['response'])

    t.outbox.ack(1)
    expect(sent).toEqual(['response', 'projects.changed', 'resync'])
  })

  it('triggers overflow when merging patches pushes queuedBytes past queuedBytes limit', () => {
    const dropped: number[] = []
    const t = setup({
      dropped: (count) => dropped.push(count),
      limits: {
        inFlight: 1,
        queuedBytes: 300,
        mergedBytes: 1000,
      },
    })
    void t.outbox.push(summary('z', 1))
    expect(t.sent).toEqual(['summary:z:1'])

    void t.outbox.push(patches('a', 1))
    expect(dropped).toEqual([])

    void t.outbox.push(
      event({
        type: 'session.patches',
        batch: {
          sessionId: 'a',
          seq: 2,
          patches: [{ op: 'entry.appendText', id: 'e', text: 'x'.repeat(250) }],
        },
      }),
    )
    expect(dropped).toEqual([1])

    t.outbox.ack(1)
    expect(t.sent).toEqual(['summary:z:1', 'resync'])
  })
})
