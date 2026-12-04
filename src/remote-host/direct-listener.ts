// Direct connections: TCP on every interface, which devices on the same local network or VPN dial
// instead of the relay. Only a source on such a network gets a handshake, and each handshake
// spends a token of HandshakeLimits, so the port gives a stranger nothing to work with: the Noise
// IK that follows takes only a paired device's key, and asking to be added stays relay-only.

import { createServer, type Server, type Socket } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import {
  addressKey,
  isLocalHost,
  isPort,
  MAX_OWN_ADDRESSES,
  parseDirectAddress,
} from '@shared/remote/address'
import type { DirectStatus } from '@shared/host-control'
import type { DirectAddress } from '@shared/remote/protocol'
import type { Transport } from '@shared/remote/transport'
import type { DirectSettings } from '@shared/settings'
import type { LogFn } from '../agent-host/storage'
import { CLOSE_GRACE_MS, HandshakeLimits } from './limits'
import { streamTransport } from './stream-transport'

/** How often the interfaces are read for a change of network, which devices are told of. */
const NETWORK_CHECK_MS = 10_000

/** The most addresses of its own interfaces the host lists. */
const MAX_FOUND = 16

/**
 * Interfaces of containers, virtual machines and Internet Sharing, whose private addresses other
 * devices on the network cannot reach.
 */
const VIRTUAL_INTERFACE =
  /^(?:docker|br-|veth|virbr|vmnet|vboxnet|bridge|cni|flannel|cali|podman|lxcbr|lxdbr|vnic|tap)/i

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>

export interface DirectListenerOptions {
  /** Takes a connection that passed the checks, as RemoteServer.accept does. */
  accept(transport: Transport): void
  /** Counts a connection refused before its handshake. */
  refused(): void
  /** The status or the addresses changed. */
  changed(): void
  log: LogFn
  interfaces?: () => Interfaces
  limits?: HandshakeLimits
  /** Where it listens; tests pass 127.0.0.1. */
  host?: string
  /** How long close waits for a peer to end its side before destroying the socket. */
  closeGraceMs?: number
}

/** Direct settings as main sends them, or null when they are not valid. */
export function parseDirectSettings(value: unknown): DirectSettings | null {
  if (typeof value !== 'object' || value === null) return null
  const { enabled, port, addresses } = value as Record<string, unknown>
  if (typeof enabled !== 'boolean' || (port !== null && !isPort(port))) return null
  if (!Array.isArray(addresses) || addresses.length > MAX_OWN_ADDRESSES) return null
  const own: DirectAddress[] = []
  for (const address of addresses) {
    const parsed = parseDirectAddress(address)
    if (!parsed) return null
    own.push(parsed)
  }
  return { enabled, port: port as number | null, addresses: own }
}

/** The address a socket came from, without the IPv4-mapped prefix or an IPv6 zone. */
export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return mapped[1]!
  return address.split('%')[0]!
}

/** Whether a connection from `address` may start a handshake: a local network, a VPN or this machine. */
export function isAllowedSource(address: string | undefined): boolean {
  if (!address) return false
  const plain = plainAddress(address)
  return isLoopback(plain) || isLocalHost(plain)
}

function isLoopback(address: string): boolean {
  return /^127\./.test(address) || address === '::1'
}

/**
 * The addresses devices are told to dial: the owner's own first, then this computer's on local
 * networks and VPNs, IPv4 before IPv6. Link-local IPv6 addresses are left out, since dialing one
 * needs the interface on the device's side.
 */
export function directAddresses(
  interfaces: Interfaces,
  port: number,
  own: readonly DirectAddress[],
): DirectAddress[] {
  const found: DirectAddress[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      const host = plainAddress(entry.address)
      if (!isLocalHost(host) || /^fe[89ab][0-9a-f]:/i.test(host)) continue
      found.push({ host, port })
    }
  }
  found.sort((a, b) => Number(a.host.includes(':')) - Number(b.host.includes(':')))
  const seen = new Set<string>()
  const list: DirectAddress[] = []
  for (const address of [...own, ...found.slice(0, MAX_FOUND)]) {
    const key = addressKey(address)
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ host: address.host, port: address.port })
  }
  return list
}

function failure(error: unknown): 'port_in_use' | 'not_permitted' | 'other' {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EADDRINUSE') return 'port_in_use'
  if (code === 'EACCES' || code === 'EPERM') return 'not_permitted'
  return 'other'
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port, host, ipv6Only: false }, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

/**
 * A socket's transport whose handshake settles once the host answers its first message or ends
 * the connection, and whose close destroys the socket if the peer holds its side open.
 */
function settling(
  socket: Socket,
  transport: Transport,
  settle: () => void,
  closeGraceMs: number,
): Transport {
  let closeTimer: ReturnType<typeof setTimeout> | null = null
  const clearCloseTimer = (): void => {
    if (!closeTimer) return
    clearTimeout(closeTimer)
    closeTimer = null
  }
  socket.once('close', clearCloseTimer)
  transport.onClose(settle)
  return {
    ...transport,
    send(message) {
      settle()
      transport.send(message)
    },
    close() {
      settle()
      transport.close()
      if (!socket.destroyed && !closeTimer) {
        closeTimer = setTimeout(() => {
          closeTimer = null
          socket.destroy()
        }, closeGraceMs)
        closeTimer.unref()
      }
    },
  }
}

export class DirectListener {
  private server: Server | null = null
  /** The connections it took, which turning direct connections off ends. */
  private readonly sockets = new Set<Socket>()
  private settings: DirectSettings = { enabled: false, port: null, addresses: [] }
  private current: DirectStatus = { state: 'off' }
  private network = ''
  private timer: ReturnType<typeof setInterval> | null = null
  /** The change being applied, so changes apply one after another. */
  private applying: Promise<void> = Promise.resolve()
  private stopped = false
  private readonly limits: HandshakeLimits
  private readonly interfaces: () => Interfaces

  constructor(private readonly options: DirectListenerOptions) {
    this.limits = options.limits ?? new HandshakeLimits()
    this.interfaces = options.interfaces ?? networkInterfaces
  }

  status(): DirectStatus {
    return this.current
  }

  /** What devices are told to dial while it listens; none otherwise. */
  addresses(): DirectAddress[] {
    return this.current.state === 'listening' ? this.current.addresses : []
  }

  /** Listens, moves or stops as the settings say; a port that failed is tried again on a change. */
  apply(settings: DirectSettings): Promise<void> {
    this.applying = this.applying.then(() => this.applyNow(settings))
    return this.applying
  }

  /** Stops listening; connections already taken stay for the remote host to end with a reason. */
  stop(): Promise<void> {
    this.stopped = true
    this.applying = this.applying.then(() => this.close())
    return this.applying
  }

  /** Re-reads local network interfaces immediately, such as after the computer wakes. */
  checkAddresses(): void {
    this.refresh(false)
  }

  private async applyNow(next: DirectSettings): Promise<void> {
    if (this.stopped) return
    const previous = this.settings
    this.settings = { ...next, addresses: next.addresses.map(({ host, port }) => ({ host, port })) }
    const port = next.enabled ? next.port : null
    const wasPort = previous.enabled ? previous.port : null
    if (port === wasPort && this.server) {
      this.refresh(true)
      return
    }
    this.close()
    if (port === null) {
      // Off means off: devices on a direct connection move to the relay, or go offline.
      for (const socket of this.sockets) socket.destroy()
      this.set({ state: 'off' })
      return
    }
    const server = createServer((socket) => this.take(socket))
    const host = this.options.host
    try {
      try {
        await listen(server, port, host ?? '::')
      } catch (error) {
        // A system without IPv6 cannot listen on '::'.
        const code = (error as NodeJS.ErrnoException).code
        if (host !== undefined || (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL')) throw error
        await listen(server, port, '0.0.0.0')
      }
    } catch (error) {
      server.close()
      const reason = failure(error)
      this.options.log('warn', `Direct connections cannot listen on port ${port}: ${reason}`)
      this.set({ state: 'failed', port, reason })
      return
    }
    server.on('error', (error) => this.options.log('warn', `Direct connections: ${error.message}`))
    this.server = server
    this.options.log('info', `Direct connections listen on port ${port}`)
    this.timer = setInterval(() => this.refresh(false), NETWORK_CHECK_MS)
    this.timer.unref()
    this.refresh(true)
  }

  private close(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const server = this.server
    this.server = null
    this.network = ''
    // close's callback waits for every connection taken to end, which the remote host ends later.
    server?.close()
    if (this.stopped) this.set({ state: 'off' })
  }

  /** Reads the interfaces again, and says so when the addresses changed or `force` asks. */
  private refresh(force: boolean): void {
    const port = this.settings.port
    if (!this.server || port === null) return
    let interfaces: Interfaces = {}
    try {
      interfaces = this.interfaces()
    } catch (error) {
      this.options.log('warn', `Cannot read the network interfaces: ${(error as Error).message}`)
    }
    const addresses = directAddresses(interfaces, port, this.settings.addresses)
    const network = JSON.stringify(addresses)
    if (!force && network === this.network) return
    this.network = network
    this.set({ state: 'listening', port, addresses })
  }

  private set(status: DirectStatus): void {
    if (JSON.stringify(status) === JSON.stringify(this.current)) return
    this.current = status
    this.options.changed()
  }

  private take(socket: Socket): void {
    socket.on('error', () => {})
    const source = socket.remoteAddress
    const settle = isAllowedSource(source) ? this.limits.admit(plainAddress(source!)) : null
    if (!settle) {
      this.options.refused()
      socket.destroy()
      return
    }
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)
    this.options.accept(
      settling(
        socket,
        streamTransport(socket),
        settle,
        this.options.closeGraceMs ?? CLOSE_GRACE_MS,
      ),
    )
  }
}
