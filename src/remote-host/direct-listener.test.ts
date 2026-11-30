import { createServer, connect, type Server, type Socket } from 'node:net'
import type { NetworkInterfaceInfo } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isLocalHost } from '@shared/remote/address'
import type { Transport } from '@shared/remote/transport'
import {
  DirectListener,
  directAddresses,
  isAllowedSource,
  parseDirectSettings,
  plainAddress,
} from './direct-listener'
import { HandshakeLimits, MAX_IN_FLIGHT_PER_SOURCE, SOURCE_BURST } from './limits'

function entry(address: string, internal = false): NetworkInterfaceInfo {
  const family = address.includes(':') ? 'IPv6' : 'IPv4'
  return {
    address,
    family,
    internal,
    netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
    mac: '00:00:00:00:00:00',
    cidr: null,
    ...(family === 'IPv6' ? { scopeid: 0 } : {}),
  } as NetworkInterfaceInfo
}

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function dial(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve()
    socket.once('close', () => resolve())
  })
}

describe('isAllowedSource', () => {
  it('takes local networks, VPNs and this machine', () => {
    for (const address of [
      '192.168.1.20',
      '10.0.0.8',
      '172.20.1.1',
      '100.84.12.7',
      '::ffff:192.168.1.20',
      'fd7a:115c:a1e0::1',
      'fe80::1%en0',
      '127.0.0.1',
      '::1',
    ]) {
      expect(isAllowedSource(address), address).toBe(true)
    }
  })

  it('refuses the internet and a missing address', () => {
    for (const address of [
      '8.8.8.8',
      '::ffff:1.2.3.4',
      '2001:db8::1',
      '172.32.0.1',
      'fc::1',
      'fd0::1',
      'fe8::1',
      '10.999.0.1',
      '',
    ]) {
      expect(isAllowedSource(address), address).toBe(false)
    }
    expect(isAllowedSource(undefined)).toBe(false)
  })

  it('requires full 4-hex-digit IPv6 prefixes and valid IPv4 octets in isLocalHost', () => {
    for (const host of ['fc00::1', 'fd12::1', 'fe80::1', '10.0.0.1', '192.168.1.2']) {
      expect(isLocalHost(host), host).toBe(true)
    }
    for (const host of ['fc::1', 'fd0::1', 'fe8::1', '10.999.0.1', '10.0.0.256', '192.168.300.1']) {
      expect(isLocalHost(host), host).toBe(false)
    }
  })

  it('reads an IPv4-mapped address and drops an IPv6 zone', () => {
    expect(plainAddress('::ffff:10.1.2.3')).toBe('10.1.2.3')
    expect(plainAddress('fe80::1%en0')).toBe('fe80::1')
  })
})

describe('directAddresses', () => {
  it('lists the owner’s first, then local IPv4 before IPv6, once each', () => {
    const list = directAddresses(
      {
        lo0: [entry('127.0.0.1', true), entry('::1', true)],
        en0: [entry('fd00::5'), entry('192.168.1.20'), entry('fe80::1')],
        utun4: [entry('100.84.12.7')],
      },
      52814,
      [
        { host: 'studio.example.ts.net', port: 443 },
        { host: '192.168.1.20', port: 52814 },
      ],
    )
    expect(list).toEqual([
      { host: 'studio.example.ts.net', port: 443 },
      { host: '192.168.1.20', port: 52814 },
      { host: '100.84.12.7', port: 52814 },
      { host: 'fd00::5', port: 52814 },
    ])
  })

  it('leaves out public addresses and those of containers and virtual machines', () => {
    const list = directAddresses(
      {
        en0: [entry('203.0.113.7'), entry('2001:db8::7')],
        docker0: [entry('172.17.0.1')],
        'br-1a2b': [entry('172.18.0.1')],
        veth12: [entry('10.0.3.1')],
        virbr0: [entry('192.168.122.1')],
        bridge100: [entry('192.168.64.1')],
        vmnet8: [entry('172.16.5.1')],
      },
      52814,
      [],
    )
    expect(list).toEqual([])
  })
})

describe('parseDirectSettings', () => {
  it('takes valid settings', () => {
    expect(
      parseDirectSettings({
        enabled: true,
        port: 52814,
        addresses: [{ host: '192.168.1.2', port: 4000, extra: 1 }],
      }),
    ).toEqual({ enabled: true, port: 52814, addresses: [{ host: '192.168.1.2', port: 4000 }] })
    expect(parseDirectSettings({ enabled: false, port: null, addresses: [] })).toEqual({
      enabled: false,
      port: null,
      addresses: [],
    })
  })

  it('refuses anything else', () => {
    for (const value of [
      null,
      'on',
      { enabled: 'yes', port: 52814, addresses: [] },
      { enabled: true, port: 70000, addresses: [] },
      { enabled: true, port: 52814, addresses: [{ host: 'not a host', port: 1 }] },
      { enabled: true, port: 52814, addresses: Array(11).fill({ host: '10.0.0.1', port: 1 }) },
      { enabled: true, port: 52814 },
    ]) {
      expect(parseDirectSettings(value)).toBeNull()
    }
  })
})

describe('DirectListener', () => {
  const listeners: DirectListener[] = []
  const sockets: Socket[] = []
  const servers: Server[] = []

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy()
    await Promise.all(listeners.splice(0).map((listener) => listener.stop()))
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    )
  })

  function start(limits?: HandshakeLimits, closeGraceMs?: number) {
    const accepted: Transport[] = []
    const options = {
      accept: vi.fn((transport: Transport) => accepted.push(transport)),
      refused: vi.fn(),
      changed: vi.fn(),
      log: vi.fn(),
      interfaces: () => ({ en0: [entry('192.168.1.20')] }),
      host: '127.0.0.1',
      ...(limits ? { limits } : {}),
      ...(closeGraceMs !== undefined ? { closeGraceMs } : {}),
    }
    const listener = new DirectListener(options)
    listeners.push(listener)
    return { listener, options, accepted }
  }

  it('listens while on and tells devices this computer’s addresses', async () => {
    const port = await freePort()
    const { listener, options } = start()
    await listener.apply({ enabled: true, port, addresses: [] })
    expect(listener.status()).toEqual({
      state: 'listening',
      port,
      addresses: [{ host: '192.168.1.20', port }],
    })
    expect(listener.addresses()).toEqual([{ host: '192.168.1.20', port }])
    expect(options.changed).toHaveBeenCalled()

    await listener.apply({ enabled: false, port, addresses: [] })
    expect(listener.status()).toEqual({ state: 'off' })
    expect(listener.addresses()).toEqual([])
    await expect(dial(port)).rejects.toThrow()
  })

  it('says why a port it cannot take failed', async () => {
    const taken = createServer()
    servers.push(taken)
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const { port } = taken.address() as { port: number }
    const { listener } = start()
    await listener.apply({ enabled: true, port, addresses: [] })
    expect(listener.status()).toEqual({ state: 'failed', port, reason: 'port_in_use' })
    expect(listener.addresses()).toEqual([])
  })

  it('hands a connection to the server, and settles its handshake once the host answers', async () => {
    const port = await freePort()
    const limits = new HandshakeLimits()
    const { listener, accepted } = start(limits)
    await listener.apply({ enabled: true, port, addresses: [] })
    const socket = await dial(port)
    sockets.push(socket)
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    expect(limits.inFlight).toBe(1)
    accepted[0]!.send(new Uint8Array([1]))
    expect(limits.inFlight).toBe(0)
  })

  it('refuses connections past the handshake limits without handing them over', async () => {
    const port = await freePort()

    const limits = new HandshakeLimits({ now: () => 0 })
    const { listener, options, accepted } = start(limits)
    await listener.apply({ enabled: true, port, addresses: [] })
    // One source's burst, each handshake answered before the next.
    for (let i = 0; i < SOURCE_BURST; i++) {
      sockets.push(await dial(port))
      await vi.waitFor(() => expect(accepted).toHaveLength(i + 1))
      accepted[i]!.send(new Uint8Array([1]))
    }
    const extra = await dial(port)
    sockets.push(extra)
    await closed(extra)
    expect(accepted).toHaveLength(SOURCE_BURST)
    expect(options.refused).toHaveBeenCalledTimes(1)
  })

  it('refuses a source past its handshakes at once, and takes it again once one settles', async () => {
    const port = await freePort()
    const limits = new HandshakeLimits({ now: () => 0 })
    const { listener, options, accepted } = start(limits)
    await listener.apply({ enabled: true, port, addresses: [] })
    // Each handshake left hanging, as a peer that holds sockets open would.
    for (let i = 0; i < MAX_IN_FLIGHT_PER_SOURCE; i++) sockets.push(await dial(port))
    await vi.waitFor(() => expect(accepted).toHaveLength(MAX_IN_FLIGHT_PER_SOURCE))
    const extra = await dial(port)
    sockets.push(extra)
    await closed(extra)
    expect(accepted).toHaveLength(MAX_IN_FLIGHT_PER_SOURCE)
    expect(options.refused).toHaveBeenCalledTimes(1)

    accepted[0]!.send(new Uint8Array([1]))
    sockets.push(await dial(port))
    await vi.waitFor(() => expect(accepted).toHaveLength(MAX_IN_FLIGHT_PER_SOURCE + 1))
    expect(options.refused).toHaveBeenCalledTimes(1)
  })

  it('ends the connections it took when turned off', async () => {
    const port = await freePort()
    const { listener, accepted } = start()
    await listener.apply({ enabled: true, port, addresses: [] })
    const socket = await dial(port)
    sockets.push(socket)
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    await listener.apply({ enabled: false, port, addresses: [] })
    await closed(socket)
    expect(listener.status()).toEqual({ state: 'off' })
  })

  it('stops at once and leaves the connections it took for the server to end', async () => {
    const port = await freePort()
    const { listener, accepted } = start()
    await listener.apply({ enabled: true, port, addresses: [] })
    const socket = await dial(port)
    sockets.push(socket)
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    await listener.stop()
    expect(socket.destroyed).toBe(false)
    await expect(dial(port)).rejects.toThrow()
  })

  it('frees a handshake whose connection closes before the host answers', async () => {
    const port = await freePort()
    const limits = new HandshakeLimits()
    const { listener, accepted } = start(limits)
    await listener.apply({ enabled: true, port, addresses: [] })
    const socket = await dial(port)
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    socket.destroy()
    await vi.waitFor(() => expect(limits.inFlight).toBe(0))
  })

  it('frees handshake limits and destroys the socket when a half-open peer holds its write side open', async () => {
    const port = await freePort()
    const limits = new HandshakeLimits()
    const { listener, accepted } = start(limits, 50)
    await listener.apply({ enabled: true, port, addresses: [] })
    const peer = await new Promise<Socket>((resolve, reject) => {
      const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
      socket.on('error', () => {})
      socket.once('connect', () => resolve(socket))
      socket.once('error', reject)
    })
    sockets.push(peer)
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    expect(limits.inFlight).toBe(1)

    let transportClosed = false
    accepted[0]!.onClose(() => {
      transportClosed = true
    })
    accepted[0]!.close()
    // The handshake limit slot is freed immediately on close(), not held by the half-open peer.
    expect(limits.inFlight).toBe(0)
    // The close grace timer forces socket.destroy() even while the peer keeps its write side open.
    await vi.waitFor(() => expect(transportClosed).toBe(true), { timeout: 1_000 })
  })
})
