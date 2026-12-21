import { describe, expect, it } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import {
  answerOf,
  browserTarget,
  resolveBoundRoute,
  SessionBrowserRoutes,
  shouldBindBrowserRoute,
  type BrowserPorts,
  type BrowserRoute,
} from './device-browser'

describe('answerOf', () => {
  it('keeps the codes that tell the agent how a wait on the user ended', () => {
    for (const code of ['user_has_control', 'stopped'] as const) {
      expect(answerOf(undefined, { code, message: 'The user stopped.' })).toEqual({
        error: { code, message: 'The user stopped.' },
      })
    }
  })

  it("keeps the user's tab a call needs, and nothing else of it", () => {
    expect(
      answerOf(undefined, {
        code: 'needs_allow',
        message: 'Theirs',
        tab: { id: 't2', title: 'x'.repeat(300), url: 'https://mail.example/' },
      }),
    ).toEqual({
      error: { code: 'needs_allow', message: 'Theirs', tab: { id: 't2', title: 'x'.repeat(200) } },
    })
    expect(answerOf(undefined, { code: 'needs_allow', message: 'Theirs' })).toMatchObject({
      error: { code: 'invalid' },
    })
    expect(
      answerOf(undefined, { code: 'needs_allow', message: 'x', tab: { id: 'i'.repeat(65) } }),
    ).toMatchObject({ error: { code: 'invalid' } })
  })

  it('refuses a code it does not know', () => {
    expect(answerOf(undefined, { code: 'made_up', message: 'x' })).toEqual({
      error: { code: 'invalid', message: 'Main gave no answer to the call.' },
    })
  })
})

describe('browserTarget', () => {
  const mac: PortDevice = { id: 'mac', name: 'Mac', local: true, browser: true }
  const phone: PortDevice = { id: 'phone', name: 'iPhone' }
  const ports = (devices: Record<string, PortDevice>): BrowserPorts => ({
    deviceOf: (portId) => devices[portId] ?? null,
    browserPort: (deviceId) =>
      Object.keys(devices).findLast(
        (portId) => devices[portId].id === deviceId && devices[portId].browser,
      ) ?? null,
    localBrowserPort: () =>
      Object.keys(devices).findLast(
        (portId) => devices[portId].local === true && devices[portId].browser === true,
      ) ?? null,
  })

  it("runs a phone's turn in this host's desktop app when it is open", () => {
    const open = ports({ p1: mac, p2: phone })
    expect(browserTarget({ portId: 'p2', device: phone }, open)).toEqual({
      kind: 'device',
      portId: 'p1',
    })
    expect(browserTarget(null, open)).toEqual({ kind: 'device', portId: 'p1' })
  })

  it('falls back to main when no desktop app is open', () => {
    const closed = ports({ p2: phone })
    expect(browserTarget({ portId: 'p2', device: phone }, closed)).toEqual({ kind: 'main' })
    expect(browserTarget(null, closed)).toEqual({ kind: 'main' })
  })

  it("keeps a desktop app's turn on its own port", () => {
    const open = ports({ p1: mac, p3: { ...mac } })
    expect(browserTarget({ portId: 'p1', device: mac }, open)).toEqual({
      kind: 'device',
      portId: 'p1',
    })
    expect(browserTarget({ portId: 'gone', device: { ...mac, id: 'other' } }, open)).toEqual({
      kind: 'gone',
    })
  })

  it('keeps a bound paired desktop route even when another paired device sends a follow-up turn', () => {
    const macA: PortDevice = { id: 'mac-a', name: 'Mac A', browser: true }
    const macB: PortDevice = { id: 'mac-b', name: 'Mac B', browser: true }
    const open = ports({ pA: macA, pB: macB, pPhone: phone })
    const boundA: BrowserRoute = { kind: 'device', deviceId: 'mac-a', portId: 'pA' }

    // Another desktop or phone sending a turn does not hijack the bound route.
    expect(browserTarget({ portId: 'pB', device: macB }, open, false, boundA)).toEqual({
      kind: 'device',
      portId: 'pA',
    })
    expect(browserTarget({ portId: 'pPhone', device: phone }, open, false, boundA)).toEqual({
      kind: 'device',
      portId: 'pA',
    })

    // Reconnecting mac-a on a new port resolves via deviceId.
    const reconnected = ports({ pA2: macA, pB: macB })
    expect(browserTarget({ portId: 'pB', device: macB }, reconnected, false, boundA)).toEqual({
      kind: 'device',
      portId: 'pA2',
    })

    // When bound paired desktop is offline, falls back to online desktop sender or gone/local.
    const offlineA = ports({ pB: macB, pPhone: phone })
    expect(browserTarget({ portId: 'pB', device: macB }, offlineA, false, boundA)).toEqual({
      kind: 'device',
      portId: 'pB',
    })
    expect(browserTarget({ portId: 'pPhone', device: phone }, offlineA, false, boundA)).toEqual({
      kind: 'gone',
    })
    expect(browserTarget({ portId: 'pPhone', device: phone }, offlineA, true, boundA)).toEqual({
      kind: 'main',
    })
  })

  it('tracks sticky routes in SessionBrowserRoutes without letting passive reports hijack active bindings', () => {
    const macA: PortDevice = { id: 'mac-a', name: 'Mac A', browser: true }
    const macB: PortDevice = { id: 'mac-b', name: 'Mac B', browser: true }
    const open = ports({ pA: macA, pB: macB })
    const routes = new SessionBrowserRoutes()

    const routeA: BrowserRoute = { kind: 'device', deviceId: 'mac-a', portId: 'pA' }
    const routeB: BrowserRoute = { kind: 'device', deviceId: 'mac-b', portId: 'pB' }

    expect(routes.bindIfUnbound('s1', routeA, open, false)).toBe(true)
    expect(routes.get('s1')).toEqual(routeA)
    // Passive bind attempt from mac-b must not overwrite live routeA.
    expect(routes.bindIfUnbound('s1', routeB, open, false)).toBe(false)
    expect(routes.get('s1')).toEqual(routeA)

    // Once mac-a goes offline, bindIfUnbound allows rebinding to mac-b.
    const offlineA = ports({ pB: macB })
    expect(resolveBoundRoute(routeA, offlineA, false)).toBeNull()
    expect(routes.bindIfUnbound('s1', routeB, offlineA, false)).toBe(true)
    expect(routes.get('s1')).toEqual(routeB)

    routes.removeSessions(['s1'])
    expect(routes.get('s1')).toBeNull()

    expect(shouldBindBrowserRoute({ result: { text: 'ok', value: {} } })).toBe(true)
    expect(
      shouldBindBrowserRoute({
        error: { code: 'needs_allow', message: 'ask', tab: { id: 't1', title: 'T' } },
      }),
    ).toBe(true)
    expect(shouldBindBrowserRoute({ error: { code: 'user_has_control', message: 'held' } })).toBe(
      true,
    )
    expect(shouldBindBrowserRoute({ error: { code: 'unavailable', message: 'gone' } })).toBe(false)
  })
})
