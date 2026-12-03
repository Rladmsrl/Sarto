import { describe, expect, it } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import { answerOf, browserTarget, type BrowserPorts } from './device-browser'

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
})
