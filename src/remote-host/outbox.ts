// What the host sends one device session, in order. A device of version 2 acknowledges what it
// applies: each message is numbered as it is written and kept until then, so the connection that
// takes the session over gets again what the last one may have lost. Past a window of messages it
// has not acknowledged the rest wait; session patches waiting merge, go at the pace the device asks
// for, and are dropped once too much waits, the device told to fetch its sessions again. Under a
// pace a session's summary waits with them, only its latest kept, and so do work facts: what waits
// goes together once each pace. Without acknowledgements, as with a version 1 device, messages go
// straight to the channel.

import { MAX_MESSAGE, type Channel, type ChannelMessage } from '@shared/remote/channel'
import { MAX_PACE_MS, type Resync } from '@shared/remote/protocol'
import type { Transport } from '@shared/remote/transport'
import { coalescePatches, type Patch } from '@shared/thread'

export interface OutboxLimits {
  /** Messages written and not acknowledged, past which the next ones wait. */
  inFlight: number
  /** Bytes written and not acknowledged, past which the next ones wait. */
  inFlightBytes: number
  /** Bytes past `inFlightBytes` that small, urgent messages may still have on their way. */
  highPriorityReserveBytes: number
  /** An answer or a batch of patches up to this size is urgent. */
  smallMessageBytes: number
  /** Messages waiting, past which the patches among them are dropped. */
  queued: number
  /** Bytes waiting, past which the patches among them are dropped. */
  queuedBytes: number
  /** Messages waiting or not acknowledged, past which the device cannot keep up at all. */
  kept: number
  /** Bytes of patches that merge into one batch at most. */
  mergedBytes: number
}

export const OUTBOX_LIMITS: OutboxLimits = {
  inFlight: 256,
  // As much as downloads may have on their way, so a byte window never slows them.
  inFlightBytes: 1024 * 1024,
  highPriorityReserveBytes: 64 * 1024,
  smallMessageBytes: 16 * 1024,
  queued: 1024,
  queuedBytes: 8 * 1024 * 1024,
  kept: 4096,
  mergedBytes: 256 * 1024,
}

/** A JSON message past this size is bulk, which goes after the rest. */
const BULK_MESSAGE_BYTES = 64 * 1024

/** How far into the queue an urgent message is looked for, so a long queue costs little. */
const OVERTAKE_SCAN = 64

/** How many urgent entries may pass the head of the queue before it gets its turn. */
const MAX_OVERTAKES = 8

/** Stream bytes a device of version 2 may have on their way before downloads wait. */
export const IN_FLIGHT_BYTES = 1024 * 1024

export interface OutboxConnection {
  channel: Pick<Channel, 'send'>
  transport: Pick<Transport, 'buffered' | 'drained'>
}

/** What a message is, for the time its delivery took: a request's answer or a live update. */
export type OutboxTrace =
  | {
      kind: 'answer'
      method: string
      /** The session the request named, whose earlier messages its answer never passes. */
      sessionId?: string
      /** When the request was read, in milliseconds. */
      startedAt: number
      error?: string
    }
  | {
      kind: 'live'
      eventType: string
      sessionId?: string
      /** When the update was handed to the outbox, in milliseconds. */
      startedAt: number
    }

/** How a traced message went, once its last frame was first written. */
export interface OutboxWriteTiming {
  trace: OutboxTrace
  enqueuedAt: number
  sendStartedAt: number
  writtenAt: number
  /** Bytes waiting or being written ahead of it when it was queued. */
  queuedBytes: number
  bytes: number
  /** Batches of patches merged into it; 1 for any other message. */
  merged: number
}

export interface OutboxOptions {
  /** Whether the device acknowledges what it applies, as it does from version 2. */
  acks: boolean
  /** Even what is kept after dropping the patches is too much: the device cannot keep up. */
  overflowed(): void
  /** Messages dropped for a device that fell behind, for the log. */
  dropped(count: number): void
  /** A traced message's last frame was written, the first time only. */
  onWritten?: (timing: OutboxWriteTiming) => void
  limits?: Partial<OutboxLimits>
  now?: () => number
}

interface Batch {
  sessionId: string
  from: number
  seq: number
  patches: Patch[]
}

/**
 * How soon a message goes: an urgent one may pass the normal and bulk ones before it, as far as
 * the order of its session and of its state allows.
 */
type Priority = 'high' | 'normal' | 'bulk'

interface Entry {
  message: ChannelMessage
  /** A JSON message's length as text, or a bytes message's bytes. */
  size: number
  stream: boolean
  priority: Priority
  /** The session it is about, a batch's, an event's or the request's its answer is to. */
  sessionId: string | null
  /** Its number once written, counted from 1. */
  seq: number
  /** A `session.patches` event's batch, which later ones of its session may merge into. */
  batch: Batch | null
  /** For a message that says the whole of some state: only the latest of its key is kept. */
  key: string | null
  /** A request answer (`response` or `error`), which without a session must not pass state events. */
  response: boolean
  resync: boolean
  /** Waits for the pace with the patches, as a summary or work facts queued under a pace do. */
  paced: boolean
  trace: OutboxTrace | null
  enqueuedAt: number
  /** Bytes waiting or being written ahead of it when it was queued. */
  queuedBytes: number
  /** Batches merged into it. */
  merged: number
  /** Its write was reported, so a resend on the next connection is not reported again. */
  recorded: boolean
}

export class Outbox {
  private connection: OutboxConnection | null = null
  private readonly limits: OutboxLimits
  private readonly now: () => number
  /** Written and not acknowledged, oldest first. */
  private unacked: Entry[] = []
  /** Not written yet, in order. */
  private queued: Entry[] = []
  /** Entries waiting that do not wait for the pace, whose turn ends a wait for it. */
  private queuedOther = 0
  /** Bytes of the entries waiting to be written. */
  private queuedBytes = 0
  /** Bytes given to the channel whose last frame is not written yet. */
  private writingBytes = 0
  /** Bytes written and not acknowledged, and of them the urgent ones'. */
  private unackedBytes = 0
  private unackedHighBytes = 0
  private written = 0
  private acked = 0
  /** Stream bytes waiting or not acknowledged. */
  private streamBytes = 0
  private paceMs = 0
  /** When the last entry that waits for the pace was written. */
  private lastPaced = Number.NEGATIVE_INFINITY
  private paceTimer: ReturnType<typeof setTimeout> | null = null
  private overflowAt: number
  private overflowBytesAt: number
  /** How many urgent entries have passed the current `queued[0]` since it became the head. */
  private overtakes = 0
  private readonly drains = new Set<() => void>()
  private closed = false

  constructor(private readonly options: OutboxOptions) {
    this.limits = { ...OUTBOX_LIMITS, ...options.limits }
    this.now = options.now ?? Date.now
    this.overflowAt = this.limits.queued
    this.overflowBytesAt = this.limits.queuedBytes
  }

  /**
   * Whether a connection whose device received the first `received` messages can take over: it
   * acknowledged no fewer before and cannot have more than were written.
   */
  canResume(received: number): boolean {
    return this.options.acks && received >= this.acked && received <= this.written
  }

  /** Writes through a connection from now on, first again what it wrote after `received`. */
  attach(connection: OutboxConnection, received = 0): void {
    if (this.closed) return
    this.connection = connection
    if (!this.options.acks) return
    this.trim(received)
    for (const entry of this.unacked) this.transmit(connection, entry)
    this.pump()
  }

  /** The connection is gone; what comes waits for the next. */
  detach(): void {
    this.connection = null
    this.stopPace()
  }

  /** Bytes waiting, being written or in the transport's buffer. */
  private pendingBytes(): number {
    return this.queuedBytes + this.writingBytes + (this.connection?.transport.buffered() ?? 0)
  }

  /**
   * Sends a message after every one before it; rejects when it cannot go, as when too long. A
   * `trace` has its delivery's time reported once its last frame is written.
   */
  push(message: ChannelMessage, trace?: OutboxTrace): Promise<void> {
    if (this.closed) return Promise.reject(new Error('The device session ended'))
    let size: number
    if (message.kind === 'bytes') {
      size = message.data.length
    } else {
      const text = JSON.stringify(message.value) as string | undefined
      if (text === undefined) return Promise.reject(new TypeError('Channel message is not JSON'))
      // Checked here, as the channel would, so a message that cannot go never takes a number.
      size = Buffer.byteLength(text)
      if (size > MAX_MESSAGE) {
        return Promise.reject(new RangeError('Channel message is longer than 32 MiB'))
      }
    }
    const enqueuedAt = this.now()
    const aheadBytes = this.pendingBytes()
    if (!this.options.acks) {
      const connection = this.connection
      if (!connection) return Promise.reject(new Error('The device is not connected'))
      this.writingBytes += size
      const sent = connection.channel.send(message)
      sent.then(
        () => {
          this.writingBytes = Math.max(0, this.writingBytes - size)
          if (!trace) return
          this.options.onWritten?.({
            trace,
            enqueuedAt,
            sendStartedAt: enqueuedAt,
            writtenAt: this.now(),
            queuedBytes: aheadBytes,
            bytes: size,
            merged: 1,
          })
        },
        () => {
          this.writingBytes = Math.max(0, this.writingBytes - size)
        },
      )
      return sent
    }
    this.enqueue(
      entryOf(message, size, trace ?? null, enqueuedAt, aheadBytes, this.limits.smallMessageBytes),
    )
    return Promise.resolve()
  }

  /** The device applied the first `received` messages. */
  ack(received: unknown): void {
    if (!this.options.acks || typeof received !== 'number' || !Number.isSafeInteger(received)) {
      return
    }
    if (this.trim(received)) this.pump()
  }

  /** Forgets what the device has; whether that was more than it said before. */
  private trim(received: number): boolean {
    if (received <= this.acked || received > this.written) return false
    this.acked = received
    let done = 0
    let freed = false
    while (done < this.unacked.length && this.unacked[done]!.seq <= received) {
      const entry = this.unacked[done++]!
      this.unackedBytes -= entry.size
      if (entry.priority === 'high') this.unackedHighBytes -= entry.size
      if (entry.stream) {
        this.streamBytes -= entry.size
        freed = true
      }
    }
    this.unacked = this.unacked.slice(done)
    if (freed) this.wake()
    return true
  }

  /** The device wants patches at most every `ms`; 0 sends them as they come. */
  pace(ms: unknown): void {
    if (!this.options.acks || typeof ms !== 'number' || !Number.isFinite(ms)) return
    this.paceMs = Math.min(MAX_PACE_MS, Math.max(0, Math.round(ms)))
    this.stopPace()
    this.pump()
  }

  /** Stream bytes on their way, as a transport's buffered says, which downloads pace on. */
  buffered(): number {
    if (this.options.acks) return this.streamBytes
    return this.connection?.transport.buffered() ?? 0
  }

  /** Settles once some stream bytes on their way have arrived, or the session ended. */
  drained(): Promise<void> {
    if (!this.options.acks) return this.connection?.transport.drained() ?? Promise.resolve()
    if (this.closed || this.streamBytes === 0) return Promise.resolve()
    return new Promise((resolve) => this.drains.add(resolve))
  }

  /** The session ended: nothing more is sent, and what waited goes. */
  close(): void {
    this.closed = true
    this.detach()
    this.queued = []
    this.unacked = []
    this.queuedOther = 0
    this.queuedBytes = 0
    this.writingBytes = 0
    this.unackedBytes = 0
    this.unackedHighBytes = 0
    this.streamBytes = 0
    this.overtakes = 0
    this.wake()
  }

  private enqueue(entry: Entry): void {
    if (entry.batch && this.merge(entry.batch, entry.size, entry.trace)) {
      if (this.queuedBytes > this.overflowBytesAt) this.overflow()
      return this.pump()
    }
    if (!entry.batch && this.paceMs > 0 && pacedEvent(entry.message)) {
      entry.paced = true
      // A session's newer summary or its removal makes the summary waiting for it worthless; the
      // newer goes last, after the patches that came before it.
      if (entry.key) {
        const older = this.queued.findIndex((e) => e.paced && e.key === entry.key)
        if (older >= 0) {
          this.queuedBytes -= this.queued.splice(older, 1)[0]!.size
          if (older === 0) this.overtakes = 0
        }
      }
    }
    this.queued.push(entry)
    this.queuedBytes += entry.size
    if (!entry.batch && !entry.paced) this.queuedOther++
    if (entry.stream) this.streamBytes += entry.size
    if (this.queued.length > this.overflowAt || this.queuedBytes > this.overflowBytesAt) {
      this.overflow()
    }
    if (this.queued.length + this.unacked.length > this.limits.kept) {
      return this.options.overflowed()
    }
    this.pump()
  }

  /**
   * Adds a batch to the waiting one of its session it follows, when only patches wait after that
   * one, so nothing else changes places with it.
   */
  private merge(batch: Batch, size: number, trace: OutboxTrace | null): boolean {
    for (let i = this.queued.length - 1; i >= 0; i--) {
      const waiting = this.queued[i]!
      if (!waiting.batch) {
        // Another session's summary or work facts may come after these patches as well.
        if (waiting.paced && waiting.key !== `session:${batch.sessionId}`) continue
        return false
      }
      if (waiting.batch.sessionId !== batch.sessionId) continue
      if (waiting.batch.seq + 1 !== batch.from) return false
      if (waiting.size + size > this.limits.mergedBytes) return false
      waiting.batch.seq = batch.seq
      for (const patch of batch.patches) waiting.batch.patches.push(patch)
      waiting.size += size
      waiting.merged++
      waiting.trace ??= trace
      waiting.priority = priorityOf(
        waiting.message,
        waiting.size,
        waiting.batch,
        this.limits.smallMessageBytes,
      )
      this.queuedBytes += size
      return true
    }
    return false
  }

  /**
   * Too much waits: the patches go, each state keeps only its latest, and the device is told to
   * fetch its sessions again.
   */
  private overflow(): void {
    const head = this.queued[0]
    const latest = new Map<string, Entry>()
    for (const entry of this.queued) if (entry.key) latest.set(entry.key, entry)
    let patches = 0
    const kept = this.queued.filter((entry) => {
      if (entry.batch) {
        patches++
        return false
      }
      return entry.key === null || latest.get(entry.key) === entry
    })
    const dropped = this.queued.length - kept.length
    this.queued = kept
    if (this.queued[0] !== head) this.overtakes = 0
    if (patches > 0 && !kept.some((entry) => entry.resync)) {
      const resync: Resync = { type: 'resync' }
      const size = JSON.stringify(resync).length
      kept.push({
        ...entryOf(
          { kind: 'json', value: resync },
          size,
          null,
          this.now(),
          0,
          this.limits.smallMessageBytes,
        ),
        priority: 'high',
        resync: true,
      })
    }
    this.queuedOther = kept.filter((entry) => !entry.paced).length
    this.queuedBytes = kept.reduce((sum, entry) => sum + entry.size, 0)
    if (dropped > 0) this.options.dropped(dropped)
    // What is left stays until the device reads it, so the next look waits for twice as much.
    this.overflowAt = Math.max(this.limits.queued, this.queued.length * 2)
    this.overflowBytesAt = Math.max(this.limits.queuedBytes, this.queuedBytes * 2)
  }

  private pump(): void {
    const connection = this.connection
    if (!connection || this.closed || !this.options.acks) return
    // Once the pace's time comes, all that waits goes, a batch and a summary per session at most.
    let due = this.paceMs === 0
    // Before then, what waits ahead of a message that does not wait goes with it: these first ones.
    let flushable = 0
    while (this.queued.length > 0 && this.unacked.length < this.limits.inFlight) {
      if (!due && flushable === 0) {
        if (this.queuedOther > 0) {
          flushable = this.queued.findLastIndex((entry) => !entry.batch && !entry.paced) + 1
        } else {
          const wait = this.lastPaced + this.paceMs - this.now()
          if (wait > 0) return this.schedulePace(wait)
          due = true
        }
      }
      const index = this.pick(due ? this.queued.length : flushable)
      // The byte window is full: the device's acknowledgements make room.
      if (index < 0) break
      if (index > 0) this.overtakes++
      else this.overtakes = 0
      if (!due) flushable--
      const entry = this.queued.splice(index, 1)[0]!
      this.queuedBytes = Math.max(0, this.queuedBytes - entry.size)
      if (entry.batch || entry.paced) this.lastPaced = this.now()
      else this.queuedOther--
      entry.message = finished(entry)
      entry.seq = ++this.written
      this.unacked.push(entry)
      this.unackedBytes += entry.size
      if (entry.priority === 'high') this.unackedHighBytes += entry.size
      this.transmit(connection, entry)
    }
    if (this.queued.length <= this.limits.queued) this.overflowAt = this.limits.queued
    if (this.queuedBytes <= this.limits.queuedBytes) this.overflowBytesAt = this.limits.queuedBytes
  }

  /**
   * The index of the next entry to write among the first `limit`: the first urgent one that fits
   * the byte window and may pass those before it, else the first one when it fits; -1 while none
   * does.
   */
  private pick(limit: number): number {
    if (this.overtakes < MAX_OVERTAKES) {
      const scan = Math.min(limit, OVERTAKE_SCAN)
      for (let i = 0; i < scan; i++) {
        const entry = this.queued[i]!
        if (entry.priority !== 'high' || !this.fits(entry)) continue
        if (i === 0 || this.canOvertake(i, entry)) return i
      }
    }
    return this.fits(this.queued[0]!) ? 0 : -1
  }

  /** Whether the entry fits the bytes on their way: always when none are, urgent ones in reserve. */
  private fits(entry: Entry): boolean {
    if (this.unacked.length === 0) return true
    if (this.unackedBytes + entry.size <= this.limits.inFlightBytes) return true
    return (
      entry.priority === 'high' &&
      this.unackedHighBytes + entry.size <= this.limits.highPriorityReserveBytes
    )
  }

  /**
   * Whether the entry at `index` may go before all those waiting ahead of it: never past a message
   * of its own session or of its own state, past a resync, a resync past any urgent, state or
   * session message, nor a global answer past a state event.
   */
  private canOvertake(index: number, entry: Entry): boolean {
    for (let i = 0; i < index; i++) {
      const earlier = this.queued[i]!
      if (earlier.resync) return false
      if (entry.sessionId !== null && earlier.sessionId === entry.sessionId) return false
      if (entry.key !== null && earlier.key === entry.key) return false
      if (
        entry.resync &&
        (earlier.priority === 'high' || earlier.key !== null || earlier.sessionId !== null)
      ) {
        return false
      }
      if (entry.response && entry.sessionId === null && earlier.key !== null) return false
    }
    return true
  }

  private transmit(connection: OutboxConnection, entry: Entry): void {
    const sendStartedAt = this.now()
    const bytes = entry.size
    this.writingBytes += bytes
    // A channel fails only as its connection ends, and the entry waits for the next one.
    connection.channel.send(entry.message).then(
      () => {
        this.writingBytes = Math.max(0, this.writingBytes - bytes)
        if (entry.recorded || !entry.trace) return
        entry.recorded = true
        this.options.onWritten?.({
          trace: entry.trace,
          enqueuedAt: entry.enqueuedAt,
          sendStartedAt,
          writtenAt: this.now(),
          queuedBytes: entry.queuedBytes,
          bytes,
          merged: entry.merged,
        })
      },
      () => {
        this.writingBytes = Math.max(0, this.writingBytes - bytes)
      },
    )
  }

  private schedulePace(due: number): void {
    if (this.paceTimer) return
    this.paceTimer = setTimeout(() => {
      this.paceTimer = null
      this.pump()
    }, due)
  }

  private stopPace(): void {
    if (this.paceTimer) clearTimeout(this.paceTimer)
    this.paceTimer = null
  }

  private wake(): void {
    const drains = [...this.drains]
    this.drains.clear()
    for (const resolve of drains) resolve()
  }
}

function entryOf(
  message: ChannelMessage,
  size: number,
  trace: OutboxTrace | null,
  enqueuedAt: number,
  queuedBytes: number,
  smallMessageBytes: number,
): Entry {
  const value = message.kind === 'json' ? message.value : null
  const batch = batchOf(value)
  const answerSession = trace?.kind === 'answer' ? (trace.sessionId ?? null) : null
  const type =
    typeof value === 'object' && value !== null ? (value as { type?: unknown }).type : undefined
  return {
    message,
    size,
    stream: message.kind === 'bytes',
    priority: priorityOf(message, size, batch, smallMessageBytes),
    sessionId: batch?.sessionId ?? answerSession ?? eventSessionId(value),
    seq: 0,
    batch,
    key: stateKey(value),
    response: type === 'response' || type === 'error',
    resync: type === 'resync',
    paced: false,
    trace,
    enqueuedAt,
    queuedBytes,
    merged: 1,
    recorded: false,
  }
}

/** The channel's own messages that are urgent. */
const URGENT_TYPES: ReadonlySet<unknown> = new Set([
  'resync',
  'addresses',
  'terminal',
  'renamed',
  'host.renamed',
  'notifications.withdrawn',
])

/**
 * How soon a message goes: the channel's own state, small answers and patches, a session's
 * removal and a summary that asks for a permission are urgent; bytes and large JSON are bulk.
 */
function priorityOf(
  message: ChannelMessage,
  size: number,
  batch: Batch | null,
  smallMessageBytes: number,
): Priority {
  if (message.kind === 'bytes') return 'bulk'
  const bySize: Priority = size > BULK_MESSAGE_BYTES ? 'bulk' : 'normal'
  const value = message.value
  if (typeof value !== 'object' || value === null) return bySize
  const { type, event } = value as { type?: unknown; event?: unknown }
  if (URGENT_TYPES.has(type)) return 'high'
  if (type === 'response' || type === 'error' || batch !== null) {
    return size <= smallMessageBytes ? 'high' : bySize
  }
  if (type === 'event' && typeof event === 'object' && event !== null) {
    const fields = event as Record<string, unknown>
    if (fields.type === 'session.removed') return 'high'
    if (fields.type === 'session.summary' && typeof fields.summary === 'object') {
      const summary = (fields.summary ?? {}) as { permissionCount?: unknown; attention?: unknown }
      const asks =
        (typeof summary.permissionCount === 'number' && summary.permissionCount > 0) ||
        summary.attention === 'permission'
      if (asks) return 'high'
    }
  }
  return bySize
}

/** The session an event is about, when it names one. */
function eventSessionId(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, event } = value as { type?: unknown; event?: unknown }
  if (type !== 'event' || typeof event !== 'object' || event === null) return null
  const fields = event as Record<string, unknown>
  if (typeof fields.sessionId === 'string') return fields.sessionId
  const summary = fields.summary as { id?: unknown } | null | undefined
  if (fields.type === 'session.summary' && typeof summary?.id === 'string') return summary.id
  return null
}

/** The events that wait for the pace with the patches: summaries and removals. */
const PACED_EVENTS: ReadonlySet<unknown> = new Set(['session.summary', 'session.removed'])

function pacedEvent(message: ChannelMessage): boolean {
  if (message.kind !== 'json') return false
  const { type, event } = (message.value ?? {}) as { type?: unknown; event?: unknown }
  if (type !== 'event' || typeof event !== 'object' || event === null) return false
  return PACED_EVENTS.has((event as { type?: unknown }).type)
}

/** The message an entry sends: a merged batch says the first seq it covers. */
function finished(entry: Entry): ChannelMessage {
  const { batch } = entry
  if (!batch || batch.from === batch.seq) return entry.message
  const { sessionId, from, seq } = batch
  const merged = { sessionId, seq, from, patches: coalescePatches(batch.patches) }
  return {
    kind: 'json',
    value: { type: 'event', event: { type: 'session.patches', batch: merged } },
  }
}

/** The batch of a `session.patches` event, copied so merging leaves the message as it was. */
function batchOf(value: unknown): Batch | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, event } = value as { type?: unknown; event?: unknown }
  if (type !== 'event' || typeof event !== 'object' || event === null) return null
  const { type: kind, batch } = event as { type?: unknown; batch?: unknown }
  if (kind !== 'session.patches' || typeof batch !== 'object' || batch === null) return null
  const { sessionId, seq, from, patches } = batch as Record<string, unknown>
  if (typeof sessionId !== 'string' || !Number.isSafeInteger(seq) || from !== undefined) {
    return null
  }
  if (!Array.isArray(patches)) return null
  return { sessionId, from: seq as number, seq: seq as number, patches: [...(patches as Patch[])] }
}

/** Events whose newest one says all their kind does, of the agent host's and the host's own. */
const WHOLE_STATES: ReadonlySet<string> = new Set([
  'projects.changed',
  'environment.changed',
  'git.tools',
  'star.changed',
  'usage.changed',
  'usage.status',
  'idleRelease.changed',
  'memory.changed',
  'remote.changed',
  'sharing.changed',
  'updates.changed',
  'themes.changed',
])

/** The channel's own messages whose newest one says all their kind does. */
const CHANNEL_STATES: ReadonlySet<string> = new Set([
  'addresses',
  'terminal',
  'renamed',
  'host.renamed',
])

function idKey(kind: string, id: unknown): string | null {
  return typeof id === 'string' ? `${kind}:${id}` : null
}

/** What a message says the whole of, when the newest one makes the ones before it worthless. */
function stateKey(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, event } = value as { type?: unknown; event?: unknown }
  if (typeof type === 'string' && CHANNEL_STATES.has(type)) return type
  if (type !== 'event' || typeof event !== 'object' || event === null) return null
  const fields = event as Record<string, unknown>
  const of = (key: string): Record<string, unknown> =>
    (typeof fields[key] === 'object' && fields[key] !== null ? fields[key] : {}) as Record<
      string,
      unknown
    >
  const kind = fields.type
  switch (kind) {
    case 'session.summary':
      return idKey('session', of('summary').id)
    case 'session.removed':
      return idKey('session', fields.sessionId)
    case 'session.returned':
      return fields.sessionId === null ? 'returned' : idKey('returned', fields.sessionId)
    case 'session.viewers':
      return idKey('viewers', fields.sessionId)
    case 'agent.status':
      return idKey('agent', of('status').id)
    case 'agent.removed':
      return idKey('agent', fields.agentId)
    case 'agent.options':
      return idKey('agent.options', of('options').agentId)
    case 'git.changed':
      return idKey('git', of('status').projectPath)
    case 'git.pr':
      return idKey('git.pr', fields.projectPath)
    case 'git.reference':
      return idKey('git.reference', fields.url)
    case 'files.changed':
      return idKey('files', fields.projectPath)
    default:
      return typeof kind === 'string' && WHOLE_STATES.has(kind) ? kind : null
  }
}
