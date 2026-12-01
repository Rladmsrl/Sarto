import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentPrimitives } from '@shared/remote/primitives'
import { DEFAULT_CHOICES, type DevicePush, type NotificationChoices } from '@shared/remote/push'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import {
  ACTIVITY_SUBJECT,
  Notifier,
  STALE_TURN_ALERT_MS,
  type NotifierDevice,
  type PushJob,
} from './notifier'
import { PushSender } from './push-sender'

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

  it('rejects a stale orphan-activity background withdraw once a Live Activity is running again', () => {
    vi.useFakeTimers()
    const push: DevicePush = {
      target: {
        apns: { token: 'a1'.repeat(32), environment: 'sandbox' },
        activity: { start: 'b2'.repeat(32) },
      },
      choices: { ...DEFAULT_CHOICES, onlyAway: false },
    }
    const sent: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [{ id: 'phone', push }],
      showing: () => false,
      send: (job) => sent.push(job),
      mergeMs: 10,
    })

    notifier.setWaiting({ s1: ['r1'] })
    vi.advanceTimersByTime(10)
    // Clearing before an update token arrives emits a background withdraw for `activity`.
    notifier.setWaiting({})
    vi.advanceTimersByTime(10)
    const activityWithdraw = sent.find(
      (job) => job.type === 'background' && job.subject === ACTIVITY_SUBJECT,
    )!
    expect(activityWithdraw).toBeDefined()
    expect(notifier.isJobValid(activityWithdraw)).toBe(true)

    // A new permission starts a fresh Live Activity -> the old orphan withdraw is now invalid,
    // while unrelated session notification withdrawals remain valid.
    notifier.setWaiting({ s2: ['r2'] })
    vi.advanceTimersByTime(10)
    expect(notifier.isJobValid(activityWithdraw)).toBe(false)
    expect(
      notifier.isJobValid({
        deviceId: 'phone',
        subject: 's1',
        type: 'background',
        event: { kind: 'withdraw', sessionId: 's1' },
      }),
    ).toBe(true)
    notifier.stop()
  })
})

describe('Live Activity start drop recovery', () => {
  it('resets running state when PushSender drops a stale activity start so future approvals send a fresh start', async () => {
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const devicePush: DevicePush = {
      target: {
        apns: { token: 'a1'.repeat(32), environment: 'sandbox' },
        activity: { start: 'b2'.repeat(32) },
      },
      choices: DEFAULT_CHOICES,
    }

    // First send returns 502; retry sees age > 45s and drops the stale start.
    // Subsequent approval gets a fresh start and succeeds with 200.
    let clock = 0
    let step = 20_000
    const answers = [502, 200]
    let fetchCount = 0
    const jobs: PushJob[] = []
    let startNotSent = 0
    const sender = new PushSender({
      url: 'https://push.example.test',
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => 'access-token',
      device: (id) =>
        id === 'phone'
          ? { publicKey: Buffer.from(deviceKey.publicKey).toString('base64'), push: devicePush }
          : null,
      unregistered: () => {},
      shouldSend: (job) => notifier.isJobValid(job),
      activityStartNotSent: (job) => {
        startNotSent++
        notifier.activityStartNotSent(job)
      },
      log: () => {},
      now: () => (clock += step),
      retry: { firstMs: 1, maxMs: 5, attempts: 3 },
      fetch: async () => {
        fetchCount++
        const status = answers.shift() ?? 200
        return Response.json(status === 200 ? { ok: true } : { error: 'apns' }, { status })
      },
    })
    const notifier = new Notifier({
      devices: () => [{ id: 'phone', push: devicePush }],
      showing: () => false,
      send: (job) => {
        jobs.push(job)
        // Forward only activity jobs to PushSender to keep clock steps deterministic.
        if (job.type === 'activity') sender.send(job)
      },
      mergeMs: 5,
    })

    notifier.setWaiting({ s1: ['r1'] })
    notifier.attention({
      kind: 'permission',
      sessionId: 's1',
      requestId: 'r1',
      title: 'Session 1',
      body: 'Approve 1',
      inFront: false,
      devices: [],
    })
    await expect
      .poll(() => jobs.filter((job) => job.type === 'activity' && job.action === 'start').length)
      .toBe(1)
    // Wait for first attempt (502) and stale retry drop (>45s).
    await expect.poll(() => fetchCount).toBe(1)
    await expect.poll(() => startNotSent).toBe(1)

    // With activity start dropped, a subsequent approval must trigger a fresh start push.
    step = 100
    notifier.setWaiting({ s1: ['r1'], s2: ['r2'] })
    notifier.attention({
      kind: 'permission',
      sessionId: 's2',
      requestId: 'r2',
      title: 'Session 2',
      body: 'Approve 2',
      inFront: false,
      devices: [],
    })
    await expect
      .poll(() => jobs.filter((job) => job.type === 'activity' && job.action === 'start').length)
      .toBe(2)
    await expect.poll(() => fetchCount).toBe(2)
    notifier.stop()
    sender.stop()
  })

  it('ignores an outdated start onDrop callback after the activity has moved on', () => {
    vi.useFakeTimers()
    let now = 100_000
    const push: DevicePush = {
      target: {
        apns: { token: 'a1'.repeat(32), environment: 'sandbox' },
        activity: { start: 'b2'.repeat(32) },
      },
      choices: DEFAULT_CHOICES,
    }
    const sent: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [{ id: 'phone', push }],
      showing: () => false,
      send: (job) => sent.push(job),
      mergeMs: 10,
      now: () => now,
    })

    notifier.setWaiting({ s1: ['r1'] })
    notifier.attention({
      kind: 'permission',
      sessionId: 's1',
      requestId: 'r1',
      title: 'Session 1',
      body: 'Approve 1',
      inFront: false,
      devices: [],
    })
    now += 10
    vi.advanceTimersByTime(10)
    const start1 = sent.find(
      (job): job is Extract<PushJob, { type: 'activity' }> =>
        job.type === 'activity' && job.action === 'start',
    )!
    expect(notifier.isJobValid(start1)).toBe(true)

    // While start1 is still awaiting a token for an active waiting request, adding a second
    // waiting request must not burst a duplicate start.
    notifier.setWaiting({ s1: ['r1'], s2: ['r2'] })
    notifier.attention({
      kind: 'permission',
      sessionId: 's2',
      requestId: 'r2',
      title: 'Session 2',
      body: 'Approve 2',
      inFront: false,
      devices: [],
    })
    now += 10
    vi.advanceTimersByTime(10)
    const starts = sent.filter(
      (job): job is Extract<PushJob, { type: 'activity' }> =>
        job.type === 'activity' && job.action === 'start',
    )
    expect(starts).toHaveLength(1)

    // After the original start is confirmed unsent, a new permission issues a fresh start, and a
    // stale activityStartNotSent for start1 must NOT clear the active start2 state.
    notifier.activityStartNotSent(start1)
    notifier.setWaiting({ s2: ['r2'] })
    notifier.attention({
      kind: 'permission',
      sessionId: 's2',
      requestId: 'r2',
      title: 'Session 2',
      body: 'Approve 2',
      inFront: false,
      devices: [],
    })
    now += 10
    vi.advanceTimersByTime(10)
    const afterRetry = sent.filter(
      (job): job is Extract<PushJob, { type: 'activity' }> =>
        job.type === 'activity' && job.action === 'start',
    )
    expect(afterRetry).toHaveLength(2)

    notifier.activityStartNotSent(start1)
    // Calling setWaiting again within the awaitingToken window must still suppress duplicates,
    // proving start2's awaitingToken state was not wiped by the stale start1 callback.
    notifier.setWaiting({ s2: ['r2'], s3: ['r3'] })
    now += 10
    vi.advanceTimersByTime(10)
    expect(sent.filter((job) => job.type === 'activity' && job.action === 'start')).toHaveLength(2)
    expect(notifier.isJobValid(afterRetry[1]!)).toBe(true)
    notifier.stop()
  })
})
