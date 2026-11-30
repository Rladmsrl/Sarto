import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHOICES, type NotificationChoices } from '@shared/remote/push'
import { Notifier, STALE_TURN_ALERT_MS, type NotifierDevice, type PushJob } from './notifier'

const TARGET = { apns: { token: 'a1'.repeat(32), environment: 'sandbox' as const } }

function setup(options: { choices?: Partial<NotificationChoices>; showing?: boolean } = {}) {
  vi.useFakeTimers()
  let now = 100_000
  let choices: NotificationChoices = { ...DEFAULT_CHOICES, routines: true, ...options.choices }
  let showing = options.showing ?? false
  const sent: PushJob[] = []
  const devices = (): NotifierDevice[] => [{ id: 'phone', push: { target: TARGET, choices } }]
  const notifier = new Notifier({
    devices,
    showing: () => showing,
    send: (job) => sent.push(job),
    mergeMs: 10,
    now: () => now,
  })
  return {
    notifier,
    sent,
    setChoices: (patch: Partial<NotificationChoices>) => {
      choices = { ...choices, ...patch }
    },
    setShowing: (next: boolean) => {
      showing = next
    },
    advance: (ms: number) => {
      now += ms
      vi.advanceTimersByTime(ms)
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Notifier.isJobValid', () => {
  it('suppresses retries when the session is muted, shown in front, or the kind is disabled', () => {
    const t = setup()
    t.notifier.setWaiting({ s1: ['r1'] })
    t.notifier.attention({
      kind: 'permission',
      sessionId: 's1',
      requestId: 'r1',
      title: 'Session',
      body: 'Approve tool',
      inFront: false,
      devices: [],
    })
    t.advance(10)
    expect(t.sent).toHaveLength(1)
    const job = t.sent[0]!
    expect(t.notifier.isJobValid(job)).toBe(true)

    // Muted session suppresses retry.
    t.setChoices({ muted: ['s1'] })
    expect(t.notifier.isJobValid(job)).toBe(false)
    t.setChoices({ muted: [] })
    expect(t.notifier.isJobValid(job)).toBe(true)

    // Session now showing in front on this device suppresses retry.
    t.setShowing(true)
    expect(t.notifier.isJobValid(job)).toBe(false)
    t.setShowing(false)
    expect(t.notifier.isJobValid(job)).toBe(true)

    // Disabling the notification kind suppresses retry.
    t.setChoices({ permission: false })
    expect(t.notifier.isJobValid(job)).toBe(false)
    t.setChoices({ permission: true })
    expect(t.notifier.isJobValid(job)).toBe(true)
  })

  it('suppresses routine-paused retries when routines notifications are disabled', () => {
    const t = setup()
    t.notifier.attention({
      kind: 'routine-paused',
      agentId: 'codex',
      title: 'Routines paused',
      body: 'Plan limit reached',
      inFront: false,
      devices: [],
    })
    t.advance(10)
    expect(t.sent).toHaveLength(1)
    const job = t.sent[0]!
    expect(t.notifier.isJobValid(job)).toBe(true)
    t.setChoices({ routines: false })
    expect(t.notifier.isJobValid(job)).toBe(false)
  })

  it('suppresses retries when the open attention kind changed for the subject', () => {
    const t = setup()
    t.notifier.attention({
      kind: 'turn-ended',
      sessionId: 's1',
      title: 'Session',
      body: 'Done',
      inFront: false,
      devices: [],
    })
    t.advance(10)
    const turnEndedJob = t.sent[0]!
    expect(t.notifier.isJobValid(turnEndedJob)).toBe(true)

    // A newer error on the same session replaces the open attention kind.
    t.notifier.attention({
      kind: 'error',
      sessionId: 's1',
      title: 'Session',
      body: 'Failed',
      inFront: false,
      devices: [],
    })
    t.advance(10)
    const errorJob = t.sent[1]!
    expect(t.notifier.isJobValid(turnEndedJob)).toBe(false)
    expect(t.notifier.isJobValid(errorJob)).toBe(true)

    // Disabling errors suppresses the error retry.
    t.setChoices({ errors: false })
    expect(t.notifier.isJobValid(errorJob)).toBe(false)
    t.setChoices({ errors: true })
    expect(t.notifier.isJobValid(errorJob)).toBe(true)
  })

  it('applies STALE_TURN_ALERT_MS to error alerts as well as turn-ended and routine-ended', () => {
    const t = setup()
    t.notifier.attention({
      kind: 'error',
      sessionId: 's1',
      title: 'Session',
      body: 'Crash',
      inFront: false,
      devices: [],
    })
    t.advance(10)
    const errorJob = t.sent[0]!
    expect(t.notifier.isJobValid(errorJob)).toBe(true)

    t.advance(STALE_TURN_ALERT_MS - 10)
    expect(t.notifier.isJobValid(errorJob)).toBe(true)

    t.advance(1)
    expect(t.notifier.isJobValid(errorJob)).toBe(false)
  })
})
