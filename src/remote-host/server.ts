// Device connections: each one answered as the Noise IK responder, then hello and welcome, then the
// device's session as a port to the agent host, whose protocol passes through unchanged but for
// binary values: a request's come from the device's uploads, a result's go as byte streams, and
// media is read from disk here. The device's terminals go on a port of their own to the terminal
// host, and an owner's calls beyond its sessions to the host's parent. From protocol version 2 a
// session outlives its connection for a while, what it sends waiting in its outbox, and the
// device's next connection may take it over.

import { addLogSecret } from '@shared/log/process-log'
import { isUnloggedMethod, logDeviceDelivery, logDeviceLiveUpdate } from '@shared/log/requests'
import { randomBytes } from 'node:crypto'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import type { HostMethod, HostResult } from '@shared/agent-host'
import type { AdminAnswer } from '@shared/host-control'
import { loggedPortError, t } from '@shared/hosts-text'
import type { PortChannel } from '@shared/port-channel'
import { isPortError, type PortError } from '@shared/port-rpc'
import type { ActivityActor, NewActivity } from '@shared/remote/activity'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import { Channel, type ChannelMessage } from '@shared/remote/channel'
import {
  normalizeDeviceName,
  type NewDevice,
  type PairedDevice,
  type PortDevice,
} from '@shared/remote/device'
import {
  DISCOVER_PROLOGUE,
  discoveryNonce,
  pairCode,
  parsePairCommit,
  parsePairConfirm,
  parsePairReveal,
  revealMatches,
  type PairNonce,
} from '@shared/remote/discovery'
import {
  isHostAdminMethod,
  type HostAdminEvent,
  type HostAdminMethod,
} from '@shared/remote/host-admin'
import {
  HOST_KEEPALIVE,
  Keepalive,
  KEEPALIVE_VERSION,
  keepaliveMessage,
  type KeepaliveTimings,
  type Ping,
  type Pong,
} from '@shared/remote/keepalive'
import { Handshake, type KeyPair, type TransportCiphers } from '@shared/remote/noise'
import { bytesOf, findPlaces, isBinary } from '@shared/remote/places'
import {
  BACKGROUND_PACE_MS,
  BACKGROUND_RESUME_MS,
  BROWSER_FEATURE,
  IMAGE_REFS_FEATURE,
  LOAD_FEATURE,
  REMOTE_CLAUDE_FEATURE,
  negotiate,
  parseHello,
  parsePromote,
  RESUME_MS,
  RESUME_VERSION,
  STANDBY_FEATURE,
  TOOL_DIGESTS_FEATURE,
  type Addresses,
  type Closing,
  type ClosingReason,
  type DirectAddress,
  type Hello,
  type HostRenamed,
  type Renamed,
  type Standby,
  type TerminalAccess,
  type Welcome,
} from '@shared/remote/protocol'
import {
  NOTIFICATIONS_GET,
  NOTIFICATIONS_SET,
  PUSH_FEATURE,
  PUSH_VERSION,
  parseNotificationsUpdate,
} from '@shared/remote/push'
import { removalAt } from '@shared/remote/status'
import {
  BYTES_FEATURE,
  isDeviceStream,
  isUploadRef,
  MAX_MEDIA_STREAMS,
  MAX_UPLOADS,
  type MediaReadResult,
  type StreamCancel,
  type StreamRef,
} from '@shared/remote/streams'
import { decodeRelayBytes, encodeRelayBytes, type HostRelay } from '@shared/remote/relay'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import type { ActivityLog } from './activity'
import { DeviceDevices, isDeviceMethod } from './device-devices'
import type { DiscoveryRequests, DiscoverySlot } from './discovery'
import { DeviceTerminal, isTerminalMethod, notAllowed } from './device-terminal'
import type { DeviceStore, RemovedDevice } from './devices'
import { bytesSource, Downloads, fileSource } from './downloads'
import { HostForwards } from './forwards'
import type { DeviceNotifications } from './notifications'
import {
  IN_FLIGHT_BYTES,
  Outbox,
  type OutboxLimits,
  type OutboxTrace,
  type OutboxWriteTiming,
} from './outbox'
import { SessionTitles } from './titles'
import { UploadCounts, UploadError, Uploads } from './uploads'

/** How long a connection has from being accepted to its hello. */
const HELLO_TIMEOUT_MS = 10_000

/** Refusals report at most once a second, so a flood of them does not flood main with statuses. */
const REFUSED_REPORT_MS = 1_000
/** How often devices not seen for 90 days are looked for. */
const SWEEP_MS = 60 * 60 * 1000

/** Requests whose success a device's activity notes, by method. */
const NOTED = {
  'sessions.create': 'session-created',
  'sessions.archive': 'session-archived',
  'sessions.delete': 'session-deleted',
} as const

/** The requests of one connection waiting for an answer to note; more are not noted. */
const MAX_NOTED = 64

type NotedKind = (typeof NOTED)[keyof typeof NOTED]

type Summary = { id?: unknown; title?: unknown }

const MAX_HOST_NAME = 256
/** Maximum focused session ids remembered per device for Live Activity prioritization. */
const MAX_FOCUSED_SESSIONS = 32
const MAX_SESSION_ID_LENGTH = 200

const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH

/** Methods only the remote host calls on a device's port, whose answers the device never sees. */
const REMOTE_HOST_ONLY: ReadonlySet<string> = new Set<HostMethod>(['media.authorize'])

/** Pause the transport when the channel's receive backlog reaches this many queued frames. */
const CHANNEL_RECEIVE_HIGH_WATER = 64
const CHANNEL_RECEIVE_LOW_WATER = 32

/** A device hears the host's round trips again at most this often when nothing else changed. */

export interface RemoteServerOptions {
  staticKey: KeyPair
  devices: DeviceStore
  activity: ActivityLog
  /** Requests from devices of the host's Sarto account, which only the relay brings. */
  discovery?: DiscoveryRequests
  host: Welcome['host']
  /** The folder uploads are assembled in, emptied before the server starts. */
  uploads: string
  /** How long an upload may wait for bytes or a request, a minute unless a test shortens it. */
  uploadIdleMs?: number
  /** Bytes a device's uploads may hold unwritten, MAX_UNWRITTEN unless a test lowers it. */
  maxUnwritten?: number
  /** A port to the agent host for a device's session, or null while the agent host is down. */
  openAgentPort(device: PortDevice): Promise<PortChannel | null>
  /** Whether devices may use the terminal from the start; they may not when absent. */
  terminal?: boolean
  /** The host's id on the Sarto relay and its relays while it uses the relay, for welcomes. */
  relay?(): HostRelay | null
  /** The devices' notifications, which a host without its signing key has none of. */
  notifications?(): DeviceNotifications | null
  /** A port to the terminal host for a device's terminals, or null while it cannot have one. */
  openTerminalPort?(device: PortDevice): Promise<PortChannel | null>
  /** A port to the device host for a device's mobile devices, or null while it cannot have one. */
  openDevicePort?(device: PortDevice): Promise<PortChannel | null>
  /**
   * Hands an owner's call beyond its sessions to the host's parent, which answers it; without it
   * devices are refused these calls.
   */
  admin?(deviceId: string, method: HostAdminMethod, params: unknown): Promise<AdminAnswer>
  /** The devices or the sessions open changed, or refusals did, reported at most once a second. */
  changed(): void
  log: LogFn
  helloTimeoutMs?: number
  /** When a quiet device is pinged and given up, HOST_KEEPALIVE unless a test shortens it. */
  keepalive?: KeepaliveTimings
  /** How long a session waits for its device to resume it, RESUME_MS unless a test shortens it. */
  resumeMs?: number
  /** The same for a device in the background, BACKGROUND_RESUME_MS unless a test changes it. */
  backgroundResumeMs?: number
  /** What a device's outbox holds, OUTBOX_LIMITS unless a test lowers them. */
  outboxLimits?: Partial<OutboxLimits>
  now?: () => number
}

/** The host's side of every device connection. */
export class RemoteServer {
  /** Connections that have no session yet: in their handshake, hello or pairing. */
  private readonly connections = new Set<DeviceConnection>()
  private readonly sessions = new Set<DeviceSession>()
  /** Each session's token for its device's next hello to resume it, used once. */
  private readonly tokens = new Map<string, DeviceSession>()
  /** Most recent `sessions.show` ids per device, retained across backgrounding and disconnects. */
  private readonly focusedByDevice = new Map<string, string[]>()
  private refusedCount = 0
  private refusedTimer: ReturnType<typeof setTimeout> | null = null
  private refusedUnreported = false
  private directAddresses: DirectAddress[] = []
  private terminalAllowed: boolean
  private stopped = false
  private sweeper: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number
  /** Each device's uploads in flight and their bytes not yet written, over all its connections. */
  readonly uploads: UploadCounts

  constructor(readonly options: RemoteServerOptions) {
    this.now = options.now ?? Date.now
    this.uploads = new UploadCounts(MAX_UPLOADS, options.maxUnwritten)
    this.terminalAllowed = options.terminal ?? false
  }

  /**
   * Takes a device's connection, which ends at its first message unless that names a device.
   * Only one the relay joined, and so signed in to the host's account, may ask to be added.
   */
  accept(transport: Transport, via: 'direct' | 'relay' = 'direct'): void {
    if (this.stopped) return transport.close()
    this.connections.add(new DeviceConnection(transport, this, via === 'relay'))
  }

  /** The welcome's relay, while the host uses it. */
  relay(): { relay?: HostRelay } {
    const relay = this.options.relay?.() ?? null
    return relay ? { relay } : {}
  }

  /** Connections refused, at their first message or by the direct listener's limits. */
  get refused(): number {
    return this.refusedCount
  }

  /** Where devices may connect directly: in each welcome, and sent again when it changes. */
  get addresses(): DirectAddress[] {
    return this.directAddresses
  }

  setAddresses(addresses: DirectAddress[]): void {
    if (JSON.stringify(addresses) === JSON.stringify(this.directAddresses)) return
    this.directAddresses = addresses.map(({ host, port }) => ({ host, port }))
    for (const session of this.sessions) session.sendAddresses(this.directAddresses)
  }

  /** Whether devices may use the terminal: in each welcome, and sent again when it changes. */
  get terminal(): boolean {
    return this.terminalAllowed
  }

  /** The owner allowed devices the terminal or no longer does, which closes their terminals. */
  setTerminal(allowed: boolean): void {
    if (allowed === this.terminalAllowed) return
    this.terminalAllowed = allowed
    for (const session of this.sessions) session.terminalChanged(allowed)
  }

  /** Whether the device shows the session in front now, connected and not in the background. */
  showing(deviceId: string, sessionId: string): boolean {
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.showing(sessionId)) return true
    }
    return false
  }

  /** Whether the device is connected and in the foreground now. */
  foreground(deviceId: string): boolean {
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.foreground) return true
    }
    return false
  }

  /** Sessions the device last showed in front, retained while backgrounded or disconnected. */
  focusedSessions(deviceId: string): readonly string[] {
    return this.focusedByDevice.get(deviceId) ?? []
  }

  /** Records the device's latest `sessions.show` list so Live Activity updates follow it. */
  setFocusedSessions(deviceId: string, sessionIds: string[]): void {
    const bounded = [...new Set(sessionIds.filter(isSessionId))].slice(0, MAX_FOCUSED_SESSIONS)
    if (bounded.length === 0) {
      this.focusedByDevice.delete(deviceId)
    } else {
      this.focusedByDevice.set(deviceId, bounded)
    }
  }

  /**
   * Clears remembered focus when a device starts a fresh session (for example after a cold app
   * relaunch on Home), unless another connected session for the same device currently shows one.
   */
  clearStaleFocusedSessions(deviceId: string): void {
    const active = new Set<string>()
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.connected) {
        for (const id of session.shownSessions) active.add(id)
      }
    }
    this.setFocusedSessions(deviceId, [...active])
  }

  /** The ids of the devices connected to a session now. */
  online(): string[] {
    const ids = new Set<string>()
    for (const session of this.sessions) {
      if (session.connected) ids.add(session.device.id)
    }
    return [...ids]
  }

  /** `via`: added from a request of a device of the account rather than a code. */
  async addDevice(device: NewDevice, via?: 'account'): Promise<PairedDevice | null> {
    const added = await this.options.devices.add(device)
    if (added) {
      this.options.activity.record(added.id, via ? { kind: 'paired', via } : { kind: 'paired' })
      this.options.changed()
    }
    return added
  }

  /** Forgets a device and ends its sessions at once. */
  async removeDevice(id: string, by: 'owner' | 'unseen' | 'reset' = 'owner'): Promise<boolean> {
    // The store forgets the device before its write, so a handshake meanwhile finds it removed.
    const removing = this.options.devices.remove(id)
    const closing = [
      ...[...this.connections]
        .filter((connection) => connection.device?.id === id)
        .map((connection) => connection.close('removed')),
      ...[...this.sessions]
        .filter((session) => session.device.id === id)
        .map((session) => session.close('removed')),
    ]
    const removed = await removing
    await Promise.all(closing)
    if (removed) {
      this.focusedByDevice.delete(id)
      this.options.notifications?.()?.forget(id)
      this.options.activity.record(id, { kind: 'removed', by })
      this.options.changed()
    }
    return removed
  }

  /**
   * Renames a device and tells its open sessions; null when there is no such device or nothing
   * of the name is left once it is cleaned up.
   */
  async renameDevice(id: string, name: unknown, by: ActivityActor): Promise<PairedDevice | null> {
    const kept = normalizeDeviceName(name)
    const before = this.options.devices.get(id)
    if (!kept || !before) return null
    if (kept === before.name) return before
    const renamed = await this.options.devices.rename(id, kept)
    if (!renamed) return null
    this.options.activity.record(id, { kind: 'renamed', from: before.name, to: kept, by })
    for (const session of this.sessions) {
      if (session.device.id === id) session.renamed(kept)
    }
    this.options.changed()
    return renamed
  }

  /** Tells the owner's devices something of the host: every one, or only `deviceId`. */
  adminEvent(event: HostAdminEvent, deviceId: string | null): void {
    for (const session of this.sessions) {
      if (deviceId === null || session.device.id === deviceId) session.adminEvent(event)
    }
  }

  /** The host's new name: the devices connected now hear it, and the next welcomes carry it. */
  setHostName(name: string): void {
    if (name.length === 0 || name.length > MAX_HOST_NAME || name === this.options.host.name) return
    this.options.host = { ...this.options.host, name }
    for (const session of this.sessions) session.hostRenamed(name)
  }

  /** Looks for devices not seen for 90 days now and then every hour, until the server stops. */
  startSweeping(): void {
    if (this.sweeper || this.stopped) return
    void this.sweep()
    this.sweeper = setInterval(() => void this.sweep(), SWEEP_MS)
  }

  /** Removes the devices not seen for 90 days; one with a session open now is seen. */
  async sweep(): Promise<void> {
    const open = new Set([...this.sessions].map((session) => session.device.id))
    const now = this.now()
    for (const device of this.options.devices.list()) {
      if (!open.has(device.id) && removalAt(device) <= now) {
        await this.removeDevice(device.id, 'unseen')
      }
    }
  }

  /** Removes every device and forgets the removed ones, for a new identity. */
  async reset(): Promise<void> {
    this.options.discovery?.stop()
    for (const device of this.options.devices.list()) await this.removeDevice(device.id, 'reset')
    await this.options.devices.clearRemoved()
    await Promise.all([this.options.devices.flush(), this.options.activity.flush()])
  }

  /** Tells every device why, ends every connection and writes the devices' last connections. */
  async stop(reason: 'remote_off' | 'stopping'): Promise<void> {
    this.stopped = true
    if (this.refusedTimer) clearTimeout(this.refusedTimer)
    this.refusedTimer = null
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    this.options.discovery?.stop()
    await Promise.all([
      ...[...this.connections].map((connection) => connection.close(reason)),
      ...[...this.sessions].map((session) => session.close(reason)),
    ])
    await Promise.all([this.options.devices.flush(), this.options.activity.flush()])
  }

  note(id: string, event: NewActivity): void {
    this.options.activity.record(id, event)
  }

  refusedOne(): void {
    this.refusedCount++
    if (this.refusedTimer) {
      this.refusedUnreported = true
      return
    }
    this.options.changed()
    this.refusedTimer = setTimeout(() => this.reportRefused(), REFUSED_REPORT_MS)
  }

  private reportRefused(): void {
    this.refusedTimer = null
    if (!this.refusedUnreported || this.stopped) return
    this.refusedUnreported = false
    this.options.changed()
    this.refusedTimer = setTimeout(() => this.reportRefused(), REFUSED_REPORT_MS)
  }

  /** A new token for `session`, in place of the one it had. */
  issueToken(session: DeviceSession, previous: string | null): string {
    if (previous) this.tokens.delete(previous)
    const token = randomBytes(32).toString('base64url')
    addLogSecret(token)
    this.tokens.set(token, session)
    return token
  }

  forgetToken(token: string | null): void {
    if (token) this.tokens.delete(token)
  }

  /** The session a hello's token names, when it is `deviceId`'s and still kept; the token is spent. */
  takeSession(token: string, deviceId: string): DeviceSession | null {
    const session = this.findSession(token, deviceId)
    this.tokens.delete(token)
    return session
  }

  /** The same without spending the token, for a connection that joins as the standby. */
  findSession(token: string, deviceId: string): DeviceSession | null {
    const session = this.tokens.get(token)
    return session?.live && session.device.id === deviceId ? session : null
  }

  /** A connection's hello opened a session, which it now belongs to. */
  started(connection: DeviceConnection, session: DeviceSession): void {
    this.connections.delete(connection)
    this.sessions.add(session)
    this.options.devices.connected(session.device.id)
    this.options.activity.opened(session.device.id)
    this.options.changed()
  }

  /** A connection took over a session whose device came back. */
  resumed(connection: DeviceConnection): void {
    this.connections.delete(connection)
    this.options.changed()
  }

  connectionEnded(connection: DeviceConnection): void {
    this.connections.delete(connection)
  }

  sessionEnded(session: DeviceSession): void {
    this.sessions.delete(session)
    // Last connected is when the session ended, so a device online for months is not unseen.
    this.options.devices.connected(session.device.id)
    this.options.activity.closed(session.device.id)
    this.options.changed()
  }
}

type ConnectionState =
  | 'handshake'
  /** Pairing with a host of the account: the device's commit, then its reveal, before hello. */
  | 'commit'
  | 'reveal'
  | 'hello'
  | 'confirming'
  | 'opening'
  | 'session'
  | 'closing'
  | 'closed'

/** A connection's request to be added as a device of the host's account, until it is added. */
interface Discovery {
  publicKey: Uint8Array
  slot: DiscoverySlot
  hash: Uint8Array | null
  commit: string | null
  hostNonce: Uint8Array | null
  code: string | null
}

/** One connection of a device: its handshake and hello, then the session it opened or resumed. */
class DeviceConnection {
  device: PairedDevice | null = null
  /** The removed device whose key the handshake named, told why at its hello. */
  private removed: RemovedDevice | null = null
  private state: ConnectionState = 'handshake'
  channel: Channel | null = null
  private session: DeviceSession | null = null
  private closing: Promise<void> | null = null
  private received = 0
  private readonly timer: ReturnType<typeof setTimeout>
  /** Watches a welcomed device that answers pings for a silence, which ends the connection. */
  private keepalive: Keepalive | null = null
  private discovery: Discovery | null = null
  /** Why a discovery handshake is answered only to be closed: another request or a cooldown. */
  private refusal: 'busy' | 'cooling_down' | null = null
  /** The discovery messages before the welcome, each handled after the one before. */
  private steps: Promise<void> = Promise.resolve()
  private channelPaused = false
  private sessionPaused = false
  private transportPaused = false

  constructor(
    readonly transport: Transport,
    private readonly server: RemoteServer,
    private readonly viaRelay: boolean,
  ) {
    const { options } = server
    this.timer = setTimeout(() => this.end(), options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    transport.onClose(() => this.end())
    transport.onMessage((message) => {
      if (this.state === 'closed') return
      this.keepalive?.heard()
      this.received++
      if (this.received === 1) void this.answer(message)
      // The device can write a frame only after the host's answer, which follows the channel.
      else if (this.channel) {
        const channel = this.channel
        const done = channel.receive(message)
        if (channel.pendingReceiveCount >= CHANNEL_RECEIVE_HIGH_WATER && !this.channelPaused) {
          this.channelPaused = true
          this.syncPause()
        }
        void done.finally(() => {
          if (
            this.state !== 'closed' &&
            this.channelPaused &&
            channel.pendingReceiveCount <= CHANNEL_RECEIVE_LOW_WATER
          ) {
            this.channelPaused = false
            this.syncPause()
          }
        })
      } else this.end()
    })
  }

  /** Pauses or resumes reading on this connection for session-level backpressure (such as uploads). */
  setSessionPaused(paused: boolean): void {
    this.sessionPaused = paused
    if (this.state !== 'closed') this.syncPause()
  }

  private syncPause(): void {
    const wantPaused = this.channelPaused || this.sessionPaused
    if (wantPaused === this.transportPaused) return
    this.transportPaused = wantPaused
    if (wantPaused) this.transport.pause()
    else this.transport.resume()
  }

  /** Ends the connection, after telling the device why once the channel is up. */
  close(reason: ClosingReason): Promise<void> {
    if (this.session) return this.session.close(reason)
    return this.sayClosing(reason)
  }

  /** Tells the device why its connection ends, then ends it. */
  sayClosing(reason: ClosingReason): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return this.closing ?? Promise.resolve()
    }
    this.state = 'closing'
    this.closing = (async () => {
      if (this.channel) {
        const closing: Closing = { type: 'closing', reason }
        await this.channel.send({ kind: 'json', value: closing }).catch(() => {})
      }
      this.end()
    })()
    return this.closing
  }

  /** Ends the connection without a word, as when another one took its session over. */
  drop(): void {
    this.end()
  }

  private async answer(message: Uint8Array): Promise<void> {
    const known = await this.known(message)
    const discovered = known ? null : await this.discover(message)
    const responder = known ?? (discovered === 'refused' ? null : discovered)
    let reply: Uint8Array
    let ciphers: TransportCiphers
    try {
      if (!responder) throw new Error('Refused')
      reply = await responder.writeMessage()
      ciphers = await responder.split()
      if (this.discovery) this.discovery.hash = responder.handshakeHash
    } catch {
      // An unknown key, or a first message that is not a handshake's: only counted, never logged
      // with the key or where it came from.
      this.server.refusedOne()
      return this.end()
    }
    if (this.state !== 'handshake') {
      // The connection ended while its handshake was read.
      if (this.discovery) this.server.options.discovery?.release(this.discovery.slot)
      return
    }
    this.channel = new Channel(ciphers, {
      write: (frame) => this.transport.send(frame),
      message: (channelMessage) => this.receive(channelMessage),
      end: () => this.end(),
    })
    this.state = discovered && discovered !== 'refused' ? 'commit' : 'hello'
    this.transport.send(reply)
    if (this.refusal) void this.sayClosing(this.refusal)
  }

  /**
   * The first message as the Noise IK of a device of the host's account asking to be added: a
   * handshake to answer, 'refused' when it is one the host does not take now, or null when it
   * is none. One that decrypts as discovery is never an attempt at the pairing code.
   */
  private async discover(message: Uint8Array): Promise<Handshake | 'refused' | null> {
    if (!this.viaRelay) return null
    const { options } = this.server
    let publicKey: Uint8Array | null = null
    let responder: Handshake
    try {
      responder = await Handshake.create({
        pattern: 'IK',
        role: 'responder',
        staticKey: options.staticKey,
        prologue: DISCOVER_PROLOGUE,
        accept: (key) => {
          publicKey = key
          return true
        },
      })
      await responder.readMessage(message)
    } catch {
      // The device's key decrypted only under the discovery prologue.
      return publicKey ? 'refused' : null
    }
    const requests = options.discovery
    if (!publicKey || !requests?.on || this.state !== 'handshake') {
      return 'refused'
    }
    const claim = requests.claim()
    if (typeof claim === 'string') this.refusal = claim
    else {
      this.discovery = {
        publicKey,
        slot: claim,
        hash: null,
        commit: null,
        hostNonce: null,
        code: null,
      }
    }
    return responder
  }

  /** The device's commit, reveal and confirm around its hello, in order; anything else ends it. */
  private async discoveryStep(value: unknown): Promise<void> {
    const discovery = this.discovery
    const requests = this.server.options.discovery
    if (!discovery || !requests) return
    switch (this.state) {
      case 'commit': {
        const commit = parsePairCommit(value)
        if (!commit) return void this.close('invalid')
        discovery.commit = commit.commit
        discovery.hostNonce = discoveryNonce()
        this.state = 'reveal'
        const answer: PairNonce = {
          type: 'pair-nonce',
          nonce: encodeRelayBytes(discovery.hostNonce),
        }
        return this.channel?.send({ kind: 'json', value: answer }).catch(() => {})
      }
      case 'reveal': {
        const reveal = parsePairReveal(value)
        const nonce = reveal && decodeRelayBytes(reveal.nonce)
        if (!nonce || !(await revealMatches(discovery.commit!, nonce))) {
          return void this.close('invalid')
        }
        const code = await pairCode(discovery.hash!, discovery.hostNonce!, nonce)
        if (this.state !== 'reveal') return
        discovery.code = code
        this.state = 'hello'
        return
      }
      case 'hello':
        return void this.hello(value)
      case 'confirming':
        if (parsePairConfirm(value)) return requests.confirm(discovery.slot)
        return void this.close('invalid')
    }
  }

  /** The first message as the Noise IK of a paired or a removed device, or null. */
  private async known(message: Uint8Array): Promise<Handshake | null> {
    const { options } = this.server
    try {
      const responder = await Handshake.create({
        pattern: 'IK',
        role: 'responder',
        staticKey: options.staticKey,
        accept: (publicKey) => {
          this.device = options.devices.withKey(publicKey)
          this.removed = this.device ? null : options.devices.removedWithKey(publicKey)
          return this.device !== null || this.removed !== null
        },
      })
      await responder.readMessage(message)
      return responder
    } catch {
      this.device = null
      this.removed = null
      return null
    }
  }

  private receive(message: ChannelMessage): void {
    if (this.state === 'closed') return
    if (this.keepalive && message.kind === 'json') {
      const keepalive = keepaliveMessage(message.value)
      if (keepalive === 'ping') this.sendNow({ type: 'pong' } satisfies Pong)
      if (keepalive) return
    }
    if (this.session) return this.session.receive(this, message)
    // A device has nothing to upload before its welcome.
    if (message.kind === 'bytes') return
    if (this.discovery) {
      const { value } = message
      this.steps = this.steps.then(() => this.discoveryStep(value))
      return
    }
    if (this.state === 'hello') void this.hello(message.value)
    // Nothing but the hello comes before the welcome.
    else if (this.state === 'confirming' || this.state === 'opening') void this.close('invalid')
  }

  private async hello(value: unknown): Promise<void> {
    const hello = parseHello(value)
    if (!hello) return this.close('invalid')
    clearTimeout(this.timer)
    const version = negotiate(hello.protocol)
    if (typeof version !== 'number') return this.close(version)
    const joining = this.discovery !== null
    // The device may have been removed, or paired again, since its handshake.
    const known = this.device ?? this.removed
    const device = this.discovery
      ? await this.confirmDiscovery(hello)
      : known && this.server.options.devices.get(known.id)
    if (this.state !== 'hello' && this.state !== 'confirming') return
    if (!device) {
      if (joining) return this.close('invalid')
      // By its id alone, never with the key or where it came from.
      this.server.options.log('info', `Told device ${known?.id} that it was removed`)
      return this.close('removed')
    }
    this.device = device
    if (hello.resume && version >= RESUME_VERSION && !joining) {
      if (hello.standby === 'join') {
        const kept = this.server.findSession(hello.resume.token, device.id)
        if (!kept?.join(this)) return this.end()
        return this.joined(kept)
      }
      const kept = this.server.takeSession(hello.resume.token, device.id)
      if (kept?.resume(this, hello.resume.received, hello.standby === 'keep')) {
        return this.joined(kept)
      }
      // Its device received what the host never sent: that session cannot go on.
      kept?.end()
    }
    this.state = 'opening'
    const port = await this.server.options.openAgentPort({
      id: device.id,
      name: device.name,
      ...(hello.features?.includes(BROWSER_FEATURE) ? { browser: true as const } : {}),
      ...(hello.features?.includes(IMAGE_REFS_FEATURE) ? { imageRefs: true as const } : {}),
      ...(hello.features?.includes(TOOL_DIGESTS_FEATURE) ? { toolDigests: true as const } : {}),
    })
    if (this.state !== 'opening') return port?.close()
    if (!port) return this.close('unavailable')
    const session = new DeviceSession(this.server, device, version, port)
    this.session = session
    this.state = 'session'
    session.start(this)
    this.keepAlive(version)
    this.server.started(this, session)
  }

  /** The connection now belongs to a session that was there before it, as active or standby. */
  private joined(session: DeviceSession): void {
    this.session = session
    this.state = 'session'
    this.keepAlive(session.version)
    this.server.resumed(this)
  }

  /** Tells the device this connection is its session's standby now. */
  standingBy(): void {
    this.channel
      ?.send({ kind: 'json', value: { type: 'standby' } satisfies Standby })
      .catch(() => {})
  }

  /**
   * Asks the owner whether to add the device of the account, which is added once the owner said
   * add and the device said the codes match; the device as added, or null when it was not.
   */
  private async confirmDiscovery(hello: Hello): Promise<PairedDevice | null> {
    const { publicKey, slot, code } = this.discovery!
    const { options } = this.server
    const requests = options.discovery
    if (!hello.device || !requests || code === null) {
      void this.close('invalid')
      return null
    }
    this.state = 'confirming'
    const { name, model } = hello.device
    const { kind, platform } = hello.client
    const outcome = await requests.ask(
      slot,
      { name, model, kind, platform, known: options.devices.withKey(publicKey) !== null },
      code,
    )
    if (this.state !== 'confirming') return null
    if (!outcome.add) {
      if (outcome.reason === 'rejected') void this.close('rejected')
      else if (outcome.reason === 'stopped') void this.close('unavailable')
      else this.end()
      return null
    }
    const added = await this.server.addDevice(
      {
        publicKey: Buffer.from(publicKey).toString('base64'),
        name: normalizeDeviceName(outcome.name) ?? name,
        model,
        kind,
        platform,
      },
      'account',
    )
    if (!added || this.state !== 'confirming') return null
    requests.added(slot)
    this.discovery = null
    return added
  }

  /**
   * From version 3, pings the device after a quiet spell, and drops a connection that stays silent
   * after it as if the network went, so its session waits for the device to resume.
   */
  private keepAlive(version: number): void {
    if (version < KEEPALIVE_VERSION) return
    this.keepalive = new Keepalive({
      ...(this.server.options.keepalive ?? HOST_KEEPALIVE),
      ping: () => this.sendNow({ type: 'ping' } satisfies Ping),
      silent: () => {
        this.server.options.log('info', `Device ${this.device?.id} stopped answering`)
        this.end()
      },
    })
  }

  /** Sends on this connection, outside the session's numbered messages. */
  private sendNow(value: Ping | Pong): void {
    this.channel?.send({ kind: 'json', value }, { priority: 'high' }).catch(() => {})
  }

  private end(): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    clearTimeout(this.timer)
    this.keepalive?.stop()
    this.transport.close()
    if (this.discovery) this.server.options.discovery?.release(this.discovery.slot)
    if (this.session) this.session.detached(this)
    else this.server.connectionEnded(this)
  }
}

type SessionState = 'open' | 'away' | 'closing' | 'closed'

/**
 * A device's session: its port to the agent host, its terminals, uploads and downloads. It runs on
 * one connection at a time; from version 2 it waits a while for its device once that one drops.
 */
class DeviceSession {
  /** What the device may do, as its welcome says: every paired device is its host's owner. */
  private readonly role: Welcome['role'] = 'owner'
  private state: SessionState = 'open'
  private connection: DeviceConnection | null = null
  /** A second connection the device keeps open, carrying only pings, to take the session over. */
  private standby: DeviceConnection | null = null
  private readonly outbox: Outbox
  private readonly resumable: boolean
  /** Whether the session keeps a standby: it needs the keepalive to notice one that went. */
  private readonly standbys: boolean
  private token: string | null = null
  private awayTimer: ReturnType<typeof setTimeout> | null = null
  private closing: Promise<void> | null = null
  /** The id of the last request the device sent that was read here, which a resume reports. */
  private lastRequest = 0
  /** The device's requests read and not answered yet, by id, for how long their answers took. */
  private readonly pendingRequests = new Map<
    number,
    { method: string; sessionId?: string; readAt: number }
  >()
  private readonly now: () => number
  private port: PortChannel | null
  private terminal: DeviceTerminal | null = null
  private devices: DeviceDevices | null = null
  /** Requests to note in the device's activity once they succeed, by id, with the title then. */
  private readonly noted = new Map<
    number,
    { kind: NotedKind; sessionId: unknown; title: string | null }
  >()
  private readonly titles = new SessionTitles()
  private readonly uploads: Uploads
  private readonly downloads: Downloads
  private readonly forwards: HostForwards
  /** The remote host's own requests on the port, by their ids, which are negative. */
  private readonly asking = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: PortError) => void }
  >()
  private asked = 0
  /** Media reads being authorized or streamed. */
  private mediaReads = 0
  /** Whether uploads stopped reading the device until the disk catches up, on any connection. */
  private readingPaused = false
  /** The sessions the device last said it shows in front, and the pace it last asked for. */
  private shown = new Set<string>()
  private paceMs = 0

  constructor(
    private readonly server: RemoteServer,
    public device: PairedDevice,
    readonly version: number,
    port: PortChannel,
  ) {
    const { options } = server
    this.now = options.now ?? Date.now
    this.port = port
    this.resumable = version >= RESUME_VERSION
    this.standbys = version >= KEEPALIVE_VERSION
    this.outbox = new Outbox({
      acks: this.resumable,
      limits: options.outboxLimits,
      now: this.now,
      onWritten: (timing) => this.recordTiming(timing),
      dropped: (count) =>
        options.log('info', `Dropped ${count} messages for device ${device.id}, which is behind`),
      overflowed: () => {
        options.log('warn', `Device ${device.id} fell too far behind, so its session ended`)
        this.end()
      },
    })
    this.uploads = new Uploads({
      folder: options.uploads,
      deviceId: device.id,
      counts: server.uploads,
      transport: {
        pause: () => {
          this.readingPaused = true
          this.connection?.setSessionPaused(true)
        },
        resume: () => {
          this.readingPaused = false
          this.connection?.setSessionPaused(false)
        },
      },
      ...(options.uploadIdleMs ? { idleMs: options.uploadIdleMs } : {}),
      cancelled: (stream, { log, ...error }) => {
        options.log('warn', `Device ${device.id}'s upload failed: ${log ?? error.message}`)
        this.send({ type: 'stream.cancel', stream, error } satisfies StreamCancel)
      },
    })
    this.downloads = new Downloads({
      channel: { send: (message) => this.outbox.push(message) },
      transport: { buffered: () => this.outbox.buffered(), drained: () => this.outbox.drained() },
      send: (message) => this.send(message),
      failed: (reason) => options.log('warn', `Device ${device.id}'s download failed: ${reason}`),
      ...(this.resumable ? { highWater: IN_FLIGHT_BYTES } : {}),
    })
    this.forwards = new HostForwards({
      send: (message) => this.send(message),
      sendBytes: (stream, data) => {
        if (this.live) this.outbox.push({ kind: 'bytes', stream, data }).catch(() => {})
      },
      transport: { buffered: () => this.outbox.buffered(), drained: () => this.outbox.drained() },
      ...(this.resumable ? { highWater: IN_FLIGHT_BYTES } : {}),
      log: options.log,
    })
  }

  /** Whether the session runs on a connection now. */
  get connected(): boolean {
    return this.state === 'open'
  }

  /** Whether the device is connected and in the foreground, not asking for the background pace. */
  get foreground(): boolean {
    return this.connected && this.paceMs < BACKGROUND_PACE_MS
  }

  /** Whether the device shows the session in front: connected, in the foreground and showing it. */
  showing(sessionId: string): boolean {
    return this.foreground && this.shown.has(sessionId)
  }

  /** Sessions currently reported on screen by this session. */
  get shownSessions(): ReadonlySet<string> {
    return this.shown
  }

  /** Whether the session goes on, connected or waiting for its device. */
  get live(): boolean {
    return this.state === 'open' || this.state === 'away'
  }

  /** Runs on the connection whose hello opened it. */
  start(connection: DeviceConnection): void {
    this.connection = connection
    this.server.clearStaleFocusedSessions(this.device.id)
    this.server.options.notifications?.()?.deviceChanged()
    const port = this.port!
    // Sent before the port's listener is set, so nothing from the agent host comes before it.
    this.welcome(connection, null)
    this.outbox.attach({ channel: connection.channel!, transport: connection.transport }, 0)
    this.terminal = this.deviceTerminal(this.device)
    const { server } = this
    this.devices = new DeviceDevices({
      device: { id: this.device.id, name: this.device.name },
      open: (portDevice) => server.options.openDevicePort?.(portDevice) ?? Promise.resolve(null),
      send: (value) => this.send(value),
      log: server.options.log,
    })
    port.onMessage((data) => {
      if (this.answered(data)) return
      this.forwards.observe(data)
      this.fromHost(data)
      this.toDevice(data)
    })
    port.onClose(() => void this.close('unavailable'))
  }

  /**
   * Goes on on `connection`, whose device received the first `received` of the messages sent
   * here; false when it cannot have, and the session cannot go on.
   */
  resume(connection: DeviceConnection, received: number, keep = false): boolean {
    if (!this.live || !this.resumable || !this.outbox.canResume(received)) return false
    const wasForeground = this.foreground
    if (this.awayTimer) clearTimeout(this.awayTimer)
    this.awayTimer = null
    const previous = this.connection
    this.connection = connection
    this.state = 'open'
    if (this.standby === connection) this.standby = null
    // After the switch, so its end is not taken for this session's. The device stopped using the
    // previous one, even when it is this one, so what it had half sent there it sends again.
    if (previous) {
      if (previous !== connection) {
        if (keep && this.standbys) this.standBy(previous)
        else previous.drop()
      }
      this.uploads.dropUnfinished()
      this.forwards.dropConnections()
    }
    this.welcome(connection, { request: this.lastRequest })
    this.outbox.attach({ channel: connection.channel!, transport: connection.transport }, received)
    if (this.readingPaused) connection.setSessionPaused(true)
    if (wasForeground !== this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    return true
  }

  /** Keeps `connection` beside the session's own as its standby; false when it cannot. */
  join(connection: DeviceConnection): boolean {
    if (!this.live || !this.standbys || connection === this.connection) return false
    this.standBy(connection)
    return true
  }

  /** `connection` becomes the standby, in place of the one before. */
  private standBy(connection: DeviceConnection): void {
    const previous = this.standby
    this.standby = connection
    if (previous && previous !== connection) previous.drop()
    connection.standingBy()
  }

  /**
   * The device takes the session over on its standby, or on its own connection after a move
   * that failed; the session ends when it cannot go on from what the device received.
   */
  private promote(connection: DeviceConnection, received: number): void {
    if (this.resume(connection, received)) return
    this.server.options.log('info', `Device ${this.device.id}'s standby could not take over`)
    this.end()
  }

  /** A connection of the session ended: the session waits for its device, or ends with it. */
  detached(connection: DeviceConnection): void {
    if (connection === this.standby) {
      this.standby = null
      return
    }
    if (connection !== this.connection) return
    const wasForeground = this.foreground
    this.connection = null
    this.outbox.detach()
    if (this.state !== 'open') return
    if (!this.resumable) return this.end()
    this.state = 'away'
    if (wasForeground && !this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    // Their bytes on the way are lost; the device sends them again in uploads of their own.
    this.uploads.dropUnfinished()
    this.forwards.dropConnections()
    const { options } = this.server
    const waitMs =
      this.paceMs >= BACKGROUND_PACE_MS
        ? (options.backgroundResumeMs ?? BACKGROUND_RESUME_MS)
        : (options.resumeMs ?? RESUME_MS)
    this.awayTimer = setTimeout(() => this.end(), waitMs)
    options.changed()
  }

  /** Ends the session, after telling its device why when it is connected. */
  close(reason: ClosingReason): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return this.closing ?? Promise.resolve()
    }
    const wasForeground = this.foreground
    this.state = 'closing'
    if (wasForeground && !this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    const port = this.port
    this.port = null
    port?.close()
    this.terminal?.close(null)
    this.devices?.close(null)
    const connections = [this.connection, this.standby].filter((kept) => kept !== null)
    this.closing = Promise.all(connections.map((kept) => kept.sayClosing(reason))).then(() =>
      this.end(),
    )
    return this.closing
  }

  /** Ends the session at once: its device's next hello finds no session to resume. */
  end(): void {
    if (this.state === 'closed') return
    const wasForeground = this.foreground
    this.state = 'closed'
    if (wasForeground && !this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    if (this.awayTimer) clearTimeout(this.awayTimer)
    this.awayTimer = null
    this.server.forgetToken(this.token)
    this.token = null
    this.outbox.close()
    this.pendingRequests.clear()
    this.uploads.closeAll()
    this.downloads.closeAll()
    this.forwards.close()
    for (const asked of this.asking.values()) asked.reject(ended())
    this.asking.clear()
    const port = this.port
    this.port = null
    port?.close()
    this.terminal?.close(null)
    this.devices?.close(null)
    const connection = this.connection
    const standby = this.standby
    this.connection = null
    this.standby = null
    connection?.drop()
    standby?.drop()
    this.server.sessionEnded(this)
  }

  sendAddresses(addresses: DirectAddress[]): void {
    if (this.live) this.send({ type: 'addresses', addresses } satisfies Addresses)
  }

  /** Tells the device whether it may use the terminal; once it may not, its terminals close. */
  terminalChanged(allowed: boolean): void {
    if (!this.live) return
    this.send({ type: 'terminal', allowed } satisfies TerminalAccess)
    if (!allowed) this.terminal?.close(notAllowed())
  }

  /** Something of the host its owner hears, beside the agent host's events. */
  adminEvent(event: HostAdminEvent): void {
    if (this.live && this.role === 'owner') this.send({ type: 'event', event })
  }

  hostRenamed(name: string): void {
    if (this.live) this.send({ type: 'host.renamed', name } satisfies HostRenamed)
  }

  /** The device's name changed: its sessions hear the new one. */
  renamed(name: string): void {
    this.device = { ...this.device, name }
    if (this.live) this.send({ type: 'renamed', name } satisfies Renamed)
  }

  /**
   * A message from the device on `connection`, which only the current one may send; the standby
   * may only take the session over.
   */
  receive(connection: DeviceConnection, message: ChannelMessage): void {
    if (this.standbys && message.kind === 'json' && this.live) {
      const received = parsePromote(message.value)
      if (received !== null && (connection === this.standby || connection === this.connection)) {
        return this.promote(connection, received)
      }
    }
    if (connection !== this.connection || this.state !== 'open') return
    if (message.kind === 'bytes') {
      if (this.forwards.bytes(message.stream, message.data)) return
      return this.uploads.bytes(message.stream, message.data)
    }
    this.fromDevice(message.value)
  }

  /** The welcome, straight on the channel ahead of everything the outbox sends again. */
  private welcome(connection: DeviceConnection, resumed: Welcome['resumed'] | null): void {
    if (this.resumable) this.token = this.server.issueToken(this, this.token)
    const welcome: Welcome = {
      type: 'welcome',
      protocol: this.version,
      host: this.server.options.host,
      features: [
        BYTES_FEATURE,
        LOAD_FEATURE,
        REMOTE_CLAUDE_FEATURE,
        ...(this.version >= PUSH_VERSION && this.server.options.notifications?.()
          ? [PUSH_FEATURE]
          : []),
        ...(this.standbys ? [STANDBY_FEATURE] : []),
      ],
      role: this.role,
      device: { id: this.device.id, name: this.device.name },
      terminal: this.server.terminal,
      addresses: this.server.addresses,
      ...this.server.relay(),
      ...(this.token ? { resume: this.token } : {}),
      ...(resumed ? { resumed } : {}),
    }
    connection.channel!.send({ kind: 'json', value: welcome }).catch(() => {})
  }

  /** A message from the device once welcomed. */
  private fromDevice(value: unknown): void {
    if (typeof value !== 'object' || value === null) return
    const { type, id, method, name, stream, size, received, ms } = value as Record<string, unknown>
    if (type === 'request' && typeof id === 'number' && Number.isSafeInteger(id)) {
      this.lastRequest = Math.max(this.lastRequest, id)
      const methodName = typeof method === 'string' ? method : 'unknown'
      if (id >= 0 && !isUnloggedMethod(methodName)) {
        // A device that sends and never reads keeps no more than this many.
        if (!this.pendingRequests.has(id) && this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
          const oldest = this.pendingRequests.keys().next().value
          if (oldest !== undefined) this.pendingRequests.delete(oldest)
        }
        const { params } = value as { params?: unknown }
        const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
        this.pendingRequests.set(id, {
          method: capTraceField(methodName),
          ...(typeof sessionId === 'string' && sessionId.length > 0
            ? { sessionId: capTraceField(sessionId) }
            : {}),
          readAt: this.now(),
        })
      }
    }
    switch (type) {
      case 'ack':
        return this.outbox.ack(received)
      case 'pace': {
        const wasForeground = this.foreground
        if (typeof ms === 'number' && Number.isFinite(ms)) this.paceMs = ms
        const paced = this.outbox.pace(ms)
        if (wasForeground !== this.foreground) {
          this.server.options.notifications?.()?.deviceChanged()
        }
        return paced
      }
      case 'rename':
        void this.server.renameDevice(this.device.id, name, 'device').then((renamed) => {
          if (!renamed) {
            this.server.options.log(
              'warn',
              `Device ${this.device.id} asked for a name that is none`,
            )
          }
        })
        return
      case 'stream.open':
        // An id it may not open, or one it opened before, would make every later word on it
        // mean either stream.
        if (!this.uploads.open(stream, size)) void this.close('invalid')
        return
      case 'forward.open':
        if (!this.uploads.takeId(stream)) void this.close('invalid')
        else this.forwards.open(stream, value as Record<string, unknown>)
        return
      case 'stream.end':
        if (typeof stream === 'number' && !this.forwards.end(stream)) this.uploads.end(stream)
        return
      case 'stream.cancel':
        if (isDeviceStream(stream)) {
          if (!this.forwards.cancel(stream)) this.uploads.cancel(stream)
        } else if (typeof stream === 'number') this.downloads.cancel(stream)
        return
    }
    this.toHost(value)
  }

  /** The device's terminals, whose port to the terminal host opens at its first request. */
  private deviceTerminal(device: PairedDevice): DeviceTerminal {
    const { server } = this
    return new DeviceTerminal({
      device: { id: device.id, name: device.name },
      allowed: () => server.terminal,
      open: (portDevice) => server.options.openTerminalPort?.(portDevice) ?? Promise.resolve(null),
      send: (value) => this.send(value),
      opened: (terminalId, projectPath) =>
        server.options.activity.terminalOpened(device.id, terminalId, projectPath),
      closed: (terminalId, projectPath, left) =>
        server.options.activity.terminalClosed(device.id, terminalId, projectPath, left),
      log: server.options.log,
    })
  }

  /** A request from the device, unless it is one a device may not make. */
  private toHost(value: object): void {
    const { type, id, method, params } = value as Record<string, unknown>
    // Only requests reach the agent host; anything else a newer device sends is dropped.
    if (type !== 'request') return
    // The remote host's own requests on the port have negative ids, and their answers stay here.
    if (typeof id === 'number' && id < 0) {
      this.server.options.log('warn', `Device ${this.device.id} sent a request with a negative id`)
      return
    }
    const refused =
      typeof method === 'string' &&
      (forbiddenToDevices(method, params) ||
        REMOTE_HOST_ONLY.has(method) ||
        // A project's worktree setup is a command the host runs, so it needs the terminal's leave.
        (method === 'projects.setWorktreeSettings' && !this.server.terminal))
    if (refused) {
      this.server.options.log(
        'warn',
        `Device ${this.device.id} asked for ${method}, which devices may not call`,
      )
      if (typeof id === 'number') {
        this.send({
          type: 'error',
          id,
          error: { code: 'forbidden', message: t('remote.deviceMayNotCall', { method }) },
        })
      }
      return
    }
    if (typeof method === 'string' && isHostAdminMethod(method)) {
      return void this.admin(id, method, params)
    }
    if (isTerminalMethod(method)) {
      this.terminal?.request({ type, id, method, params })
      return
    }
    if (isDeviceMethod(method)) {
      this.devices?.request({ type, id, method, params })
      return
    }
    if (method === NOTIFICATIONS_GET || method === NOTIFICATIONS_SET) {
      return void this.notificationsRequest(id, method, params)
    }
    if (method === 'media.read') return void this.readMedia(id, params)
    const named = findPlaces(value as Record<string, unknown>, 'params', isUploadRef)
    if (named.length === 0) return this.forward(value)
    void this.withUploads(value, id, named)
  }

  /**
   * A device's `notifications.get` or `notifications.set`: its push target and choices for this
   * host, which the remote host keeps with the device and never passes to the agent host.
   */
  private async notificationsRequest(id: unknown, method: string, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (code: string, message: string): void =>
      reply({ type: 'error', id, error: { code, message } })
    const notifications = this.server.options.notifications?.()
    if (!notifications || this.version < PUSH_VERSION) {
      return fail('unavailable', t('remote.noNotifications'))
    }
    if (method === NOTIFICATIONS_GET) {
      return reply({ type: 'response', id, result: notifications.state(this.device.id) })
    }
    const update = parseNotificationsUpdate(params)
    if (!update) return fail('invalid_params', 'The target or the choices are not ones')
    const state = await notifications.update(this.device.id, update)
    if (!state) return fail('not_found', t('remote.notPaired'))
    reply({ type: 'response', id, result: state })
  }

  /** An owner's call beyond its sessions, which the host's parent answers. */
  private async admin(id: unknown, method: HostAdminMethod, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const run = this.server.options.admin
    if (this.role !== 'owner' || !run) {
      this.server.options.log(
        'warn',
        `Device ${this.device.id} asked for ${method}, which it may not call`,
      )
      const message = t('remote.deviceMayNotCall', { method })
      return reply({ type: 'error', id, error: { code: 'forbidden', message } })
    }
    const answer = await run(this.device.id, method, params).catch((): AdminAnswer => ({
      error: { code: 'internal', message: t('remote.hostCouldNotAnswer') },
    }))
    if ('error' in answer) reply({ type: 'error', id, error: answer.error })
    else reply({ type: 'response', id, result: answer.result })
  }

  /** Puts the bytes of the uploads a request names in their places, then passes it on. */
  private async withUploads(
    request: object,
    id: unknown,
    named: ReturnType<typeof findPlaces>,
  ): Promise<void> {
    // Each upload is claimed at once, so one named twice fails here and not later.
    const claims = named.map(({ holder, key }) =>
      this.uploads.claim((holder[key] as { $stream: unknown }).$stream),
    )
    const settled = await Promise.allSettled(claims)
    if (!this.live) return
    const failed = settled.find((result) => result.status === 'rejected')
    if (failed) {
      const reason = failed.reason
      const error: PortError =
        reason instanceof UploadError
          ? onWire(reason.error)
          : { code: 'internal', message: t('remote.uploadUnreadable') }
      if (typeof id === 'number') this.send({ type: 'error', id, error })
      return
    }
    named.forEach(({ holder, key }, index) => {
      holder[key] = (settled[index] as PromiseFulfilledResult<ArrayBuffer>).value
    })
    this.forward(request)
  }

  private forward(request: object): void {
    const { id, method, params } = request as Record<string, unknown>
    this.titles.request(id, method)
    if (method === 'sessions.show') {
      const ids = (params as { sessionIds?: unknown } | null)?.sessionIds
      const list = Array.isArray(ids)
        ? [...new Set(ids.filter(isSessionId))].slice(0, MAX_FOCUSED_SESSIONS)
        : []
      // The agent host refuses a list that is not one, and the device then shows nothing.
      this.shown = new Set(list)
      this.server.setFocusedSessions(this.device.id, list)
      if (!this.foreground) {
        this.server.options.notifications?.()?.deviceChanged()
      }
    }
    if (typeof id === 'number' && Object.hasOwn(NOTED, method as string)) {
      const kind = NOTED[method as keyof typeof NOTED]
      const sessionId = (params as { sessionId?: unknown } | null)?.sessionId
      const title = this.titles.get(sessionId) ?? null
      if (this.noted.size < MAX_NOTED) this.noted.set(id, { kind, sessionId, title })
    }
    this.port?.send(request)
  }

  /**
   * A device's `media.read`: the agent host checks the file as for a window's `media.open`, and
   * the bytes asked for are streamed from disk here, never through it. The device never hears
   * where the file is.
   */
  private async readMedia(id: unknown, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (error: PortError): void => reply({ type: 'error', id, error: onWire(error) })
    const range = mediaRange(params)
    if (typeof range === 'string') return fail({ code: 'invalid_params', message: range })
    if (this.mediaReads >= MAX_MEDIA_STREAMS) {
      const message = t('remote.mediaBusy', { max: MAX_MEDIA_STREAMS })
      return fail({ code: 'busy', message })
    }
    this.mediaReads++
    let streaming = false
    try {
      const { projectPath, path, sessionId } = (params ?? {}) as Record<string, unknown>
      // The agent host checks these as it checks a window's media.open, or as files.read without
      // a session.
      const answer = await this.ask('media.authorize', {
        projectPath,
        path,
        ...(sessionId === undefined ? {} : { sessionId }),
      })
      if (answer.kind !== 'granted') {
        return reply({ type: 'response', id, result: { kind: answer.kind } })
      }
      const { path: real, ...media } = answer.file
      const opened = await openMedia(real)
      if (!opened || !this.live) {
        await opened?.handle.close()
        return reply({ type: 'response', id, result: { kind: 'not_found' } })
      }
      const { handle, size } = opened
      if (range.offset > size) {
        await handle.close()
        return fail({ code: 'invalid_params', message: 'offset is past the end of the file' })
      }
      const length = Math.min(range.length ?? size, size - range.offset)
      const { stream, finished } = this.downloads.open(fileSource(handle, range.offset, length))
      streaming = true
      void finished.then(() => this.mediaReads--)
      const result: MediaReadResult = {
        kind: 'granted',
        media: { ...media, size },
        offset: range.offset,
        length,
        bytes: { $stream: stream, size: length },
      }
      reply({ type: 'response', id, result })
      this.downloads.start(stream)
    } catch (error) {
      fail(isPortError(error) ? error : { code: 'internal', message: t('remote.fileUnreadable') })
    } finally {
      if (!streaming) this.mediaReads--
    }
  }

  /** Asks the agent host on the device's port, under an id no request of the device's has. */
  private ask<M extends HostMethod>(method: M, params: unknown): Promise<HostResult<M>> {
    const port = this.port
    if (!port) return Promise.reject(ended())
    const id = -++this.asked
    return new Promise((resolve, reject) => {
      this.asking.set(id, { resolve: resolve as (result: unknown) => void, reject })
      port.send({ type: 'request', id, method, params })
    })
  }

  /** Whether an answer from the agent host is to one of the remote host's own requests. */
  private answered(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) return false
    const { type, id, result, error } = data as Record<string, unknown>
    if ((type !== 'response' && type !== 'error') || typeof id !== 'number' || id >= 0) {
      return false
    }
    const asked = this.asking.get(id)
    this.asking.delete(id)
    if (type === 'response') asked?.resolve(result)
    else asked?.reject(isPortError(error) ? error : ended())
    return true
  }

  /** A message from the agent host on its way to the device, a result's binary values as streams. */
  private toDevice(data: unknown): void {
    const response = data as { type?: unknown; result?: unknown }
    const binary =
      typeof data === 'object' && data !== null && response.type === 'response'
        ? findPlaces(response as Record<string, unknown>, 'result', isBinary)
        : []
    if (binary.length === 0) return this.send(data)
    const streams = binary.map(({ holder, key }) => {
      const bytes = bytesOf(holder[key] as ArrayBuffer | ArrayBufferView)
      const { stream } = this.downloads.open(bytesSource(bytes))
      holder[key] = { $stream: stream, size: bytes.length } satisfies StreamRef
      return stream
    })
    this.send(data)
    for (const stream of streams) this.downloads.start(stream)
  }

  /**
   * Keeps the titles the device is told, and notes the requests of `NOTED` the agent host
   * answered, before the answer goes on.
   */
  private fromHost(data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    const { type, id, result } = data as Record<string, unknown>
    this.titles.received(data as Record<string, unknown>)
    if (this.noted.size === 0) return
    if ((type !== 'response' && type !== 'error') || typeof id !== 'number') return
    const noted = this.noted.get(id)
    if (!noted) return
    this.noted.delete(id)
    // A new session's id and title are in the answer, the others' in the request.
    const created = noted.kind === 'session-created' ? (result as Summary | null) : null
    const sessionId = created ? created.id : noted.sessionId
    const title = created ? (typeof created.title === 'string' ? created.title : null) : noted.title
    if (type === 'response' && typeof sessionId === 'string') {
      this.server.note(this.device.id, { kind: noted.kind, sessionId, title })
    }
  }

  /** What a message the device is sent is, for the time its delivery took: an answer or an update. */
  private traceFor(value: unknown): OutboxTrace | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const message = value as Record<string, unknown>
    if (
      (message.type === 'response' || message.type === 'error') &&
      typeof message.id === 'number'
    ) {
      const pending = this.pendingRequests.get(message.id)
      if (!pending) return undefined
      this.pendingRequests.delete(message.id)
      const code = (message.error as { code?: unknown } | null | undefined)?.code
      return {
        kind: 'answer',
        method: pending.method,
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        startedAt: pending.readAt,
        ...(message.type === 'error' && typeof code === 'string' ? { error: code } : {}),
      }
    }
    if (message.type === 'event' && typeof message.event === 'object' && message.event !== null) {
      const event = message.event as Record<string, unknown>
      if (typeof event.type !== 'string') return undefined
      const sessionId = liveEventSessionId(event)
      return {
        kind: 'live',
        eventType: event.type,
        ...(sessionId ? { sessionId } : {}),
        startedAt: this.now(),
      }
    }
    return undefined
  }

  /** Logs how long a traced message took, once its last frame was written. */
  private recordTiming(timing: OutboxWriteTiming): void {
    const { trace, enqueuedAt, sendStartedAt, writtenAt, queuedBytes, bytes, merged } = timing
    const ms = Math.max(0, Math.round(writtenAt - trace.startedAt))
    const queueMs = Math.max(0, Math.round(sendStartedAt - enqueuedAt))
    const writeMs = Math.max(0, Math.round(writtenAt - sendStartedAt))
    const device = this.device.id
    if (trace.kind === 'answer') {
      logDeviceDelivery(trace.method, {
        device,
        ms,
        hostMs: Math.max(0, Math.round(enqueuedAt - trace.startedAt)),
        queueMs,
        writeMs,
        queuedBytes,
        bytes,
        ...(trace.error ? { error: trace.error } : {}),
      })
      return
    }
    logDeviceLiveUpdate(trace.eventType, {
      device,
      ms,
      queueMs,
      writeMs,
      queuedBytes,
      bytes,
      ...(merged > 1 ? { merged } : {}),
      ...(trace.sessionId ? { sessionId: trace.sessionId } : {}),
    })
  }

  private send(value: unknown): void {
    if (!this.live) return
    const trace = this.traceFor(value)
    this.outbox.push({ kind: 'json', value }, trace).catch((error: unknown) => {
      if (!this.live) return
      const { type, id } = value as { type?: unknown; id?: unknown }
      this.server.options.log(
        'warn',
        `A message for device ${this.device.id} could not be sent: ${(error as Error).message}`,
      )
      // A response too long for the channel still tells the device its request failed.
      if ((type === 'response' || type === 'error') && typeof id === 'number') {
        const message = t('remote.answerTooLong')
        const failed = { type: 'error', id, error: { code: 'internal', message } }
        const failedTrace: OutboxTrace | undefined =
          trace?.kind === 'answer' ? { ...trace, error: 'internal' } : undefined
        this.outbox.push({ kind: 'json', value: failed }, failedTrace).catch(() => {})
      }
    })
  }
}

/** The requests of one device whose answers' timings are kept at most. */
const MAX_PENDING_REQUESTS = 4096

/** Longest untrusted method or session id stored in `pendingRequests`. */
const MAX_TRACE_FIELD = 128

function capTraceField(value: string): string {
  return value.length <= MAX_TRACE_FIELD ? value : value.slice(0, MAX_TRACE_FIELD)
}

/** The session a live event is about, when it names one. */
function liveEventSessionId(event: Record<string, unknown>): string | undefined {
  if (typeof event.sessionId === 'string') return event.sessionId
  const batch = event.batch as { sessionId?: unknown } | undefined
  if (typeof batch?.sessionId === 'string') return batch.sessionId
  const summary = event.summary as { id?: unknown } | undefined
  if (typeof summary?.id === 'string') return summary.id
  return undefined
}

/** Built when needed, so its words follow the language the host was last told. */
function ended(): PortError {
  return loggedPortError('internal', 'remote.connectionEnded')
}

/** An error as a device hears it, without the English line for the log. */
function onWire(error: PortError): PortError {
  return {
    code: error.code,
    message: error.message,
    ...(error.data === undefined ? {} : { data: error.data }),
  }
}

/** The part of a file a `media.read` asks for, or why its numbers are not one. */
function mediaRange(params: unknown): { offset: number; length: number | null } | string {
  const { offset, length } = (typeof params === 'object' && params !== null ? params : {}) as {
    offset?: unknown
    length?: unknown
  }
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (offset !== undefined && !count(offset)) return 'offset must be a whole number of bytes'
  if (length !== undefined && !count(length)) return 'length must be a whole number of bytes'
  return {
    offset: (offset as number | undefined) ?? 0,
    length: (length as number | undefined) ?? null,
  }
}

/**
 * The file the agent host authorized, open, when it is still a regular file at the same real
 * path; null otherwise, as when it was swapped for a link since.
 */
async function openMedia(real: string): Promise<{ handle: FileHandle; size: number } | null> {
  try {
    if ((await realpath(real)) !== real) return null
    const handle = await open(real, 'r')
    const info = await handle.stat().catch(() => null)
    if (info?.isFile()) return { handle, size: info.size }
    await handle.close()
    return null
  } catch {
    return null
  }
}
