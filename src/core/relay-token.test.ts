import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { CLOCK_JUMP_POLL_MS, CLOCK_JUMP_THRESHOLD_MS, watchClockJump } from './clock-jump'
import {
  RELAY_TOKEN_RENEW_MS,
  RelayFeatures,
  RelayToken,
  UNAUTHORIZED_COOLDOWN_MS,
  type Expiring,
} from './relay-token'

const HOUR = 60 * 60_000

describe('the tokens the remote host holds', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function tokens(options: { relayTokens: boolean; exchange?: () => Promise<Expiring | null> }) {
    let accessCount = 0
    let relayCount = 0
    const sent: [string | null, string | null][] = []
    const current = vi.fn(async (): Promise<Expiring> => ({
      token: `access-${++accessCount}`,
      expiresAt: Date.now() + HOUR,
    }))
    const exchange = vi.fn(
      options.exchange ??
        (async (): Promise<Expiring | null> =>
          options.relayTokens
            ? { token: `relay-${++relayCount}`, expiresAt: Date.now() + HOUR }
            : null),
    )
    const token = new RelayToken({
      current,
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    return { token, sent, current, exchange }
  }

  it('gives the relays a relay token once the main relay takes them, renewed 10 minutes early', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', 'relay-1']])

    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS - 1)
    expect(t.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-2'])
    t.token.stop()
  })

  it('gives the relays the access token where the main relay takes no relay token', async () => {
    const t = tokens({ relayTokens: false })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', null]])
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(t.sent.at(-1)).toEqual(['access-2', null])
    t.token.stop()
  })

  it('keeps a relay token that still lasts when a new one cannot be had, and tries again soon', async () => {
    let fail = false
    let count = 0
    const t = tokens({
      relayTokens: true,
      exchange: async () => {
        if (fail) throw new Error('offline')
        return { token: `relay-${++count}`, expiresAt: Date.now() + HOUR }
      },
    })
    await t.token.ready()
    fail = true
    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-1'])

    // Once it has lapsed the relays get the access token, which the main relay alone takes.
    await vi.advanceTimersByTimeAsync(RELAY_TOKEN_RENEW_MS)
    expect(t.sent.at(-1)).toEqual([expect.stringMatching(/^access-/), null])

    fail = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.sent.at(-1)?.[1]).toBe('relay-2')
    t.token.stop()
  })

  it('hands on neither once signed out', async () => {
    let signedIn = true
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: 'access', expiresAt: Date.now() + HOUR }),
      exchange: async () => ({ token: 'relay', expiresAt: Date.now() + HOUR }),
      signedIn: () => signedIn,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    signedIn = false
    token.update()
    expect(sent).toEqual([
      ['access', 'relay'],
      [null, null],
    ])
    token.stop()
  })

  it('stays signed out when the sign-out comes while a relay token is asked for', async () => {
    let signedIn = true
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: 'access', expiresAt: Date.now() + HOUR }),
      exchange: async () => {
        await gate
        return { token: 'relay', expiresAt: Date.now() + HOUR }
      },
      signedIn: () => signedIn,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    token.update()
    await vi.advanceTimersByTimeAsync(10)
    signedIn = false
    token.update()
    release()
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every(([access, relay]) => access === null && relay === null)).toBe(true)
    token.stop()
  })

  it('never hands on the tokens of an account that was replaced while they were read', async () => {
    let account = 'one'
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${account}`, expiresAt: Date.now() + HOUR }),
      exchange: async (access) => {
        if (access === 'access-one') await gate
        return { token: access.replace('access', 'relay'), expiresAt: Date.now() + HOUR }
      },
      signedIn: () => true,
      account: () => account,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    token.update()
    await vi.advanceTimersByTimeAsync(10)
    account = 'two'
    token.update()
    release()
    await vi.advanceTimersByTimeAsync(10)
    expect(sent).toEqual([['access-two', 'relay-two']])
    token.stop()
  })

  it('reads tokens again at once when another account takes the place of the one signed in', async () => {
    let account = 'one'
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${account}`, expiresAt: Date.now() + HOUR }),
      signedIn: () => true,
      account: () => account,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    account = 'two'
    await token.ready()
    expect(sent).toEqual([
      ['access-one', null],
      ['access-two', null],
    ])
    token.stop()
  })

  it("reads the main relay's features at most every 10 minutes, keeping the last answer", async () => {
    let answer: string[] | Error = ['hosts', 'relay-tokens']
    const read = vi.fn(async () => {
      if (answer instanceof Error) throw answer
      return answer
    })
    const features = new RelayFeatures(read)
    expect(await features.has('relay-tokens')).toBe(true)
    answer = new Error('offline')
    expect(await features.has('relay-tokens')).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await features.has('relay-tokens')).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('refreshes immediately when a relay refuses the active relay token and ignores stale refusals', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', 'relay-1']])

    // Multiple regions reporting 4401 for the same stale token coalesce into a single refresh.
    t.token.unauthorized('relay-1')
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    expect(t.exchange).toHaveBeenCalledTimes(2)

    // A late 4401 for the superseded token does not trigger another refresh.
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.exchange).toHaveBeenCalledTimes(2)
    t.token.stop()
  })

  it('passes the refused access token to current() when relays take access tokens directly', async () => {
    const refusedArgs: Array<string | null | undefined> = []
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async (refused) => {
        refusedArgs.push(refused)
        return { token: `access-${++count}`, expiresAt: Date.now() + HOUR }
      },
      exchange: async () => null,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', null]])

    token.unauthorized('access-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(refusedArgs).toEqual([undefined, 'access-1'])
    expect(sent).toEqual([
      ['access-1', null],
      ['access-2', null],
    ])
    token.stop()
  })

  it('rate-limits repeated 4401 refusals to avoid spin-looping the account service', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()

    // First refusal refreshes immediately.
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-2'])

    // Immediate refusal of the freshly minted token waits out the cooldown.
    t.token.unauthorized('relay-2')
    t.token.unauthorized('relay-2')
    await vi.advanceTimersByTimeAsync(UNAUTHORIZED_COOLDOWN_MS - 1)
    expect(t.sent).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(t.sent).toHaveLength(3)
    expect(t.sent.at(-1)).toEqual(['access-3', 'relay-3'])
    t.token.stop()
  })

  it('preserves the refused token when a cooldown refusal finds an earlier scheduled renewal timer', async () => {
    const refusedSeen: Array<string | null | undefined> = []
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async (refused) => {
        refusedSeen.push(refused)
        // Expire in 30s (`MIN_WAIT_MS`) so the renewal timer (30s) is sooner than the 60s cooldown.
        return { token: `access-${++count}`, expiresAt: Date.now() + 30_000 }
      },
      exchange: async () => null,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', null]])

    // First 4401 triggers an immediate refresh -> mints access-2 with a 30s renewal timer.
    token.unauthorized('access-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.at(-1)).toEqual(['access-2', null])

    // Immediate 4401 for access-2 falls inside the 60s cooldown while the 30s timer is already set.
    token.unauthorized('access-2')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(refusedSeen).toEqual([undefined, 'access-1', 'access-2'])
    expect(sent.at(-1)).toEqual(['access-3', null])
    token.stop()
  })

  it('still recovers on 4401 after a transient offline read failure', async () => {
    let offline = false
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => {
        if (offline) return null
        return { token: `access-${++count}`, expiresAt: Date.now() + HOUR }
      },
      exchange: async () => ({ token: `relay-${count}`, expiresAt: Date.now() + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    offline = true
    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS)
    expect(sent).toHaveLength(1)

    offline = false
    await vi.advanceTimersByTimeAsync(5_000)
    token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    token.stop()
  })

  it('does not keep a refused relay token when exchange fails transiently', async () => {
    let failExchange = false
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: Date.now() + HOUR }),
      exchange: async () => {
        if (failExchange) throw new Error('offline')
        return { token: `relay-${count}`, expiresAt: Date.now() + HOUR }
      },
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    failExchange = true
    token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.at(-1)).toEqual(['access-2', null])
    token.stop()
  })

  it('refreshes immediately on resume() when the wall clock jumped past renewal without timers advancing', async () => {
    let wallNow = 1_000_000
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: wallNow + HOUR }),
      exchange: async () => ({ token: `relay-${count}`, expiresAt: wallNow + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
      now: () => wallNow,
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    wallNow += 2 * HOUR
    token.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    token.stop()
  })

  it('re-arms the renewal timer for remaining wall-clock time after a shorter suspend', async () => {
    let wallNow = 1_000_000
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: wallNow + HOUR }),
      exchange: async () => ({ token: `relay-${count}`, expiresAt: wallNow + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
      now: () => wallNow,
    })
    await token.ready()
    expect(sent).toHaveLength(1)

    wallNow += 20 * 60_000
    token.resume()
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1)
    expect(sent).toHaveLength(1)

    wallNow += 30 * 60_000
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(2)
    expect(sent.at(-1)).toEqual(['access-2', 'relay-2'])
    token.stop()
  })
})

describe('watchClockJump', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('detects forward wall-clock jumps beyond the threshold and ignores steady ticks and backward steps', () => {
    let wallNow = 1_000_000
    const jumps: number[] = []
    const watcher = watchClockJump((drift) => jumps.push(drift), { now: () => wallNow })

    wallNow += CLOCK_JUMP_POLL_MS
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([])

    wallNow -= 120_000
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([])

    wallNow += CLOCK_JUMP_POLL_MS + CLOCK_JUMP_THRESHOLD_MS + 10_000
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([CLOCK_JUMP_THRESHOLD_MS + 10_000])

    wallNow += 2 * HOUR
    watcher.reset()
    wallNow += CLOCK_JUMP_POLL_MS
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toHaveLength(1)

    watcher.stop()
  })
})

describe('multi-relay recovery after stale sign-in refusal', () => {
  it('coalesces 4401 refusals across multiple relays into one refresh and reconnects all relays', async () => {
    const MAIN = 'https://relay.sarto.test'
    const NODE_A = 'https://a.relay.sarto.test'
    const NODE_B = 'https://b.relay.sarto.test'
    const relays = new FakeRelays()
    relays.relay(MAIN).regions = [
      { id: 'node-a', url: NODE_A },
      { id: 'node-b', url: NODE_B },
    ]
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)

    let mintCount = 0
    const mint = (): string => {
      const tok = `relay-${++mintCount}`
      relays.accounts.set(tok, 'acct-1')
      return tok
    }

    let host: RelayHost | null = null
    const exchange = vi.fn(async () => ({ token: mint(), expiresAt: Date.now() + HOUR }))
    const relayToken = new RelayToken({
      current: async () => ({ token: `access-${mintCount + 1}`, expiresAt: Date.now() + HOUR }),
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => host?.setToken(access ? (relay ?? access) : null),
    })

    host = new RelayHost({
      main: MAIN,
      id,
      key,
      regions: [
        { id: 'node-a', url: NODE_A },
        { id: 'node-b', url: NODE_B },
      ],
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      unauthorized: (_region, token) => relayToken.unauthorized(token),
      log: () => {},
      timings: { refusedMs: 60_000, retryMs: 10 },
    })

    try {
      host.start()
      await relayToken.ready()
      await expect
        .poll(() => host!.status.map((r) => r.connection.state))
        .toEqual(['connected', 'connected', 'connected'])
      expect(exchange).toHaveBeenCalledTimes(1)

      relays.accounts.delete('relay-1')
      for (const url of [MAIN, NODE_A, NODE_B]) {
        const entry = relays.relay(url).hosts.get(id)
        entry?.socket.closed(1006)
      }

      await expect
        .poll(() => host!.status.map((r) => r.connection.state), { timeout: 5_000 })
        .toEqual(['connected', 'connected', 'connected'])
      expect(exchange).toHaveBeenCalledTimes(2)
      expect(host.token).toBe('relay-2')
    } finally {
      host.stop()
      relayToken.stop()
    }
  })
})
