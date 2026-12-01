import { describe, expect, it } from 'vitest'
import { currentPrimitives } from '@shared/remote/primitives'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V2,
  MIN_ACTIVITY_STALE_S,
  decodeSealed,
  encodeSealed,
  openPush,
  parsePushRequest,
  pushRequestText,
  pushTag,
  type DevicePush,
  type PushContent,
} from '@shared/remote/push'
import {
  importRelayKey,
  newRelaySeed,
  relayHostId,
  verifyRelaySignature,
} from '@shared/remote/relay'
import type { PushJob } from './notifier'
import {
  ENDED_ACTIVITY_STALE_S,
  ERROR_ACTIVITY_STALE_S,
  IMPORTANT_ALERT_TTL_S,
  LIMIT_ACTIVITY_STALE_S,
  PushSender,
  START_ACTIVITY_STALE_S,
  TURN_ALERT_TTL_S,
  activityStaleSeconds,
  type PushSenderOptions,
} from './push-sender'

const URL = 'https://push.example.test'
const DEVICE_TOKEN = 'a1'.repeat(32)
const ACCESS_TOKEN = 'secret-access-token'

async function setup(
  answers: (number | Error)[],
  push: Partial<DevicePush> = {},
  options: Partial<PushSenderOptions> = {},
) {
  const key = await importRelayKey(await newRelaySeed())
  const hostId = await relayHostId(key.publicKey)
  const device = await currentPrimitives().generateKeyPair(false)
  const devicePush: DevicePush = {
    target: { apns: { token: DEVICE_TOKEN, environment: 'sandbox' } },
    choices: DEFAULT_CHOICES,
    ...push,
  }
  const requests: { url: string; headers: Record<string, string>; body: string }[] = []
  const logs: string[] = []
  let done: () => void = () => {}
  const finished = new Promise<void>((resolve) => (done = resolve))
  const sender = new PushSender({
    url: URL,
    key,
    hostId,
    hostName: () => 'Studio',
    token: () => ACCESS_TOKEN,
    device: (id) =>
      id === 'phone'
        ? { publicKey: Buffer.from(device.publicKey).toString('base64'), push: devicePush }
        : null,
    unregistered: () => {},
    log: (level, message) => logs.push(`${level}: ${message}`),
    retry: { firstMs: 1, maxMs: 5, attempts: 3 },
    fetch: async (input, init) => {
      requests.push({
        url: String(input),
        headers: init!.headers as Record<string, string>,
        body: init!.body as string,
      })
      const answer = answers.shift() ?? 200
      if (answers.length === 0) done()
      if (answer instanceof Error) throw answer
      const error = answer === 410 ? 'unregistered' : answer === 502 ? 'apns' : 'malformed'
      return Response.json(answer === 200 ? { ok: true } : { error }, { status: answer })
    },
    ...options,
  })
  return { sender, key, hostId, device, requests, logs, finished }
}

const job: PushJob = {
  deviceId: 'phone',
  subject: 's1',
  type: 'alert',
  event: {
    kind: 'permission',
    sessionId: 's1',
    requestId: 'r1',
    actions: { allow: { optionId: 'allow', label: 'Allow' } },
  },
  title: 'Fix the login form',
  body: 'Wants to run pnpm test',
}

async function opened(t: Awaited<ReturnType<typeof setup>>, body: string): Promise<PushContent> {
  const request = parsePushRequest(body)!
  const envelope = decodeSealed(request.push.sealed)!
  const content = (await openPush(envelope, t.device))!
  expect(await verifyRelaySignature(t.key.publicKey, content.signature, content.signed)).toBe(true)
  return JSON.parse(new TextDecoder().decode(content.body)) as PushContent
}

describe('sending a push', () => {
  it('posts the content sealed to the device, the request signed with the host key', async () => {
    const t = await setup([200])
    t.sender.send(job)
    await t.finished
    const [request] = t.requests
    expect(request!.url).toBe(`${URL}/v1/push`)
    expect(request!.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    const signature = Buffer.from(request!.headers['Sarto-Signature']!, 'base64url')
    const signed = pushRequestText(URL, t.hostId, request!.body)
    expect(await verifyRelaySignature(t.key.publicKey, signature, signed)).toBe(true)
    const parsed = parsePushRequest(request!.body)!
    const tag = await pushTag(t.device.publicKey, t.hostId, 's1')
    expect(parsed).toMatchObject({
      token: DEVICE_TOKEN,
      environment: 'sandbox',
      push: { type: 'alert', collapse: tag },
    })
    expect(await opened(t, request!.body)).toMatchObject({
      v: 1,
      host: t.hostId,
      hostName: 'Studio',
      tag,
      title: 'Fix the login form',
      body: 'Wants to run pnpm test',
      kind: 'permission',
      sessionId: 's1',
      requestId: 'r1',
      actions: { allow: { optionId: 'allow', label: 'Allow' } },
    })
  })

  it('leaves out the title, the text and the answers for a device without details', async () => {
    const t = await setup([200], { choices: { ...DEFAULT_CHOICES, details: false } })
    t.sender.send(job)
    await t.finished
    const content = await opened(t, t.requests[0]!.body)
    expect(content).not.toHaveProperty('title')
    expect(content).not.toHaveProperty('body')
    expect(content).not.toHaveProperty('actions')
    expect(content).toMatchObject({ kind: 'permission', sessionId: 's1', requestId: 'r1' })
  })

  it('tries again after the gateway or the network fails, and logs nothing of the push', async () => {
    const t = await setup([502, new TypeError('fetch failed'), 200])
    t.sender.send(job)
    await t.finished
    await expect.poll(() => t.requests.length).toBe(3)
    expect(t.logs).toEqual([])
    const t2 = await setup([502, 502, 502])
    t2.sender.send(job)
    await expect.poll(() => t2.logs.length).toBe(1)
    expect(t2.logs).toEqual(['warn: Gave up a notification for device phone after 3 tries: apns'])
  })
})

describe('a push that no longer applies', () => {
  it('is checked again before each try, and given up once it no longer applies', async () => {
    // It applies for the first try only, as a request answered on the desktop meanwhile.
    const checks: PushJob[] = []
    const t = await setup([502, 200], undefined, {
      shouldSend: (checked) => checks.push(checked) === 1,
    })
    t.sender.send(job)
    await expect.poll(() => checks.length).toBe(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.requests).toHaveLength(1)
    expect(checks).toEqual([job, job])
  })

  it('is cut short by a newer push of the same subject, even while it waits to try again', async () => {
    const t = await setup([502, 200], undefined, {
      retry: { firstMs: 60_000, maxMs: 60_000, attempts: 3 },
    })
    t.sender.send(job)
    await expect.poll(() => t.requests.length).toBe(1)
    t.sender.send({ ...job, title: 'Newer' })
    await expect.poll(() => t.requests.length).toBe(2)
    expect(await opened(t, t.requests[1]!.body)).toMatchObject({ title: 'Newer' })
    t.sender.stop()
  })

  it('gives up a Live Activity start or update that is too old to show', async () => {
    // Each reading of the clock is 20 s later, so the retry finds the start too old.
    let clock = 0
    let dropped = 0
    const t = await setup(
      [502, 200],
      {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: 'b2'.repeat(32) },
        },
      },
      {
        now: () => (clock += 20_000),
        activityStartNotSent: () => {
          dropped++
        },
      },
    )
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's1',
      title: 'Fix the login form',
    })
    await expect.poll(() => dropped).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.requests).toHaveLength(1)
  })

  it('calls activityStartNotSent when shouldSend suppresses a Live Activity start', async () => {
    let dropped = 0
    const t = await setup(
      [200],
      {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: 'b2'.repeat(32) },
        },
      },
      {
        shouldSend: () => false,
        activityStartNotSent: () => {
          dropped++
        },
      },
    )
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's1',
      title: 'Fix the login form',
    })
    await expect.poll(() => dropped).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.requests).toHaveLength(0)
  })

  it('bounds alert TTL and Live Activity staleAfter by event kind', async () => {
    const startToken = 'b2'.repeat(32)
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200, 200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
    })
    t.sender.send(job)
    t.sender.send({
      deviceId: 'phone',
      subject: 's2',
      type: 'alert',
      event: { kind: 'turn-ended', sessionId: 's2' },
      title: 'Done',
      body: 'Completed',
    })
    await expect.poll(() => t.requests.length).toBe(2)
    expect(parsePushRequest(t.requests[0]!.body)?.push).toMatchObject({
      type: 'alert',
      ttl: IMPORTANT_ALERT_TTL_S,
    })
    expect(parsePushRequest(t.requests[1]!.body)?.push).toMatchObject({
      type: 'alert',
      ttl: TURN_ALERT_TTL_S,
    })
    t.sender.stop()

    // Send each Live Activity kind in isolation so coalescing does not merge them.
    const t2 = await setup([200, 200, 200, 200, 200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
    })
    const sendActivity = async (j: PushJob, expectedCount: number) => {
      t2.sender.send(j)
      await expect.poll(() => t2.requests.length).toBe(expectedCount)
    }
    await sendActivity(
      {
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'start',
        count: 1,
        sessionId: 's1',
        title: 'Approve',
        payload: { kind: 'waiting', count: 1, sessionId: 's1', title: 'Approve' },
      },
      1,
    )
    await sendActivity(
      {
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 0,
        sessionId: 's1',
        title: 'Error',
        payload: { kind: 'error', sessionId: 's1', title: 'Error' },
      },
      2,
    )
    await sendActivity(
      {
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 0,
        sessionId: 's1',
        title: 'Done',
        payload: { kind: 'turn-ended', sessionId: 's1', title: 'Done' },
      },
      3,
    )
    await sendActivity(
      {
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 0,
        sessionId: null,
        title: null,
        payload: {
          kind: 'limit',
          agentId: 'codex',
          label: '5-hour',
          pausedSessions: 1,
          resetsAt: Date.now() + 2 * 60 * 60_000,
        },
      },
      4,
    )
    await sendActivity(
      {
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'end',
        count: 0,
        sessionId: null,
        title: null,
      },
      5,
    )
    expect(parsePushRequest(t2.requests[0]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'start',
      staleAfter: START_ACTIVITY_STALE_S,
    })
    expect(parsePushRequest(t2.requests[1]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
      staleAfter: ERROR_ACTIVITY_STALE_S,
    })
    expect(parsePushRequest(t2.requests[2]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
      staleAfter: ENDED_ACTIVITY_STALE_S,
    })
    expect(
      (parsePushRequest(t2.requests[3]!.body)?.push as { staleAfter?: number })?.staleAfter,
    ).toBeLessThanOrEqual(LIMIT_ACTIVITY_STALE_S)
    expect(parsePushRequest(t2.requests[4]!.body)?.push).not.toHaveProperty('staleAfter')
    t2.sender.stop()
  })

  it('seals Live Activity payloads to dedicated activity.key when present while keeping alerts on device key', async () => {
    const dedicated = await currentPrimitives().generateKeyPair(false)
    const activityKey = encodeSealed(dedicated.publicKey)
    const startToken = 'b2'.repeat(32)
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200, 200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: {
          start: startToken,
          update: updateToken,
          version: LIVE_ACTIVITY_V2,
          key: activityKey,
        },
      },
    })

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's-1',
      title: 'Deploy check',
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's-1',
        title: 'Deploy check',
        body: 'Run pnpm test',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow', label: 'Allow' } },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 's-1',
      type: 'alert',
      event: { kind: 'turn-ended', sessionId: 's-1' },
      title: 'Done',
      body: 'All good',
    })
    await expect.poll(() => t.requests.length).toBe(2)
    t.sender.stop()

    const activityPush = parsePushRequest(t.requests[0]!.body)!.push
    expect(activityPush.type).toBe('liveactivity')
    expect(await openPush(decodeSealed(activityPush.sealed)!, t.device)).toBeNull()
    const openedActivity = await openPush(decodeSealed(activityPush.sealed)!, dedicated)
    expect(openedActivity).not.toBeNull()
    expect(JSON.parse(new TextDecoder().decode(openedActivity!.body))).toMatchObject({
      kind: 'waiting',
      requestId: 'req-1',
    })

    const alertPush = parsePushRequest(t.requests[1]!.body)!.push
    expect(alertPush.type).toBe('alert')
    expect(await openPush(decodeSealed(alertPush.sealed)!, t.device)).not.toBeNull()
    expect(await openPush(decodeSealed(alertPush.sealed)!, dedicated)).toBeNull()
  })

  it('preserves requestId, actions, and quickOptions under graduated compression when body is long', async () => {
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
    })
    const longBody =
      'Confirm database migration script and update all dependent configs: ' +
      'detail-block-'.repeat(180)
    const longOption =
      'Recommended plan with full rollback verification and staged canary rollout '.repeat(5)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's-long',
      title: 'Production migration approval '.repeat(8),
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's-long',
        title: 'Production migration approval '.repeat(8),
        body: longBody,
        requestId: 'req-long-1',
        actionKind: 'question',
        actions: {
          allow: { optionId: 'allow-1', label: 'Allow once for this command '.repeat(4) },
          deny: { optionId: 'deny-1', label: 'Deny this operation '.repeat(4) },
        },
        quickOptions: {
          target: 'question',
          total: 3,
          questionCount: 1,
          multiSelect: false,
          items: [
            { id: '0', label: longOption, style: 'recommended' },
            { id: '1', label: longOption, style: 'normal' },
            { id: '2', label: longOption, style: 'normal' },
          ],
        },
      },
    })
    await expect.poll(() => t.requests.length).toBe(1)
    t.sender.stop()

    const req = parsePushRequest(t.requests[0]!.body)!
    expect(req.push.type).toBe('liveactivity')
    const opened = await openPush(decodeSealed(req.push.sealed)!, t.device)
    expect(opened).not.toBeNull()
    const content = JSON.parse(new TextDecoder().decode(opened!.body)) as PushContent
    expect(content).toMatchObject({
      kind: 'waiting',
      requestId: 'req-long-1',
      actions: { allow: { optionId: 'allow-1' }, deny: { optionId: 'deny-1' } },
      quickOptions: { target: 'question', total: 3 },
    })
    expect((content as { quickOptions?: { items: unknown[] } }).quickOptions?.items).toHaveLength(3)
  })

  it('keeps sessionId on waiting Live Activity payloads in privacy mode while stripping details', async () => {
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, details: false },
    })

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's-private',
      title: 'Secret repo',
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's-private',
        title: 'Secret repo',
        body: 'Wants to run secret cmd',
        agentId: 'codex',
        requestId: 'req-secret',
        actions: { allow: { optionId: 'allow', label: 'Allow' } },
      },
    })
    await expect.poll(() => t.requests.length).toBe(1)
    t.sender.stop()

    const content = await opened(t, t.requests[0]!.body)
    expect(content).toMatchObject({ kind: 'waiting', count: 1, sessionId: 's-private' })
    expect(content).not.toHaveProperty('title')
    expect(content).not.toHaveProperty('body')
    expect(content).not.toHaveProperty('actions')
    expect(content).not.toHaveProperty('requestId')
    expect(content).not.toHaveProperty('agentId')
  })

  it('degrades oversized alerts by stripping actions/quickOptions before context text', async () => {
    const t = await setup([200], undefined, {
      hostName: () => 'Studio',
    })
    // Construct an alert whose quickOptions + actions + body push the sealed envelope past MAX_SEALED.
    const hugeOptionId = 'opt-'.repeat(350)
    const hugeLabel = 'Approve sensitive production command '.repeat(30)
    t.sender.send({
      deviceId: 'phone',
      subject: 's-big',
      type: 'alert',
      event: {
        kind: 'permission',
        sessionId: 's-big',
        requestId: 'req-big',
        actions: {
          allow: { optionId: hugeOptionId, label: hugeLabel },
          deny: { optionId: `${hugeOptionId}-deny`, label: hugeLabel },
        },
        quickOptions: {
          target: 'permission',
          total: 2,
          questionCount: 1,
          multiSelect: false,
          items: [
            { id: hugeOptionId, label: hugeLabel, style: 'allow' },
            { id: `${hugeOptionId}-2`, label: hugeLabel, style: 'deny' },
          ],
        },
      },
      title: 'Production deploy',
      body: 'Wants to run terraform apply',
    })
    await expect.poll(() => t.requests.length).toBe(1)
    t.sender.stop()

    const content = await opened(t, t.requests[0]!.body)
    expect(content).toMatchObject({
      kind: 'permission',
      sessionId: 's-big',
      requestId: 'req-big',
      title: 'Production deploy',
      body: 'Wants to run terraform apply',
    })
    expect(content).not.toHaveProperty('actions')
    expect(content).not.toHaveProperty('quickOptions')
  })

  it('guards activityStaleSeconds against NaN and Infinity timestamps', () => {
    const base = { kind: 'limit' as const, agentId: 'codex', label: '5-hour', pausedSessions: 1 }
    const cases = [
      activityStaleSeconds({ ...base, pausedAt: Number.NaN }, 1_000_000),
      activityStaleSeconds({ ...base, pausedAt: Number.POSITIVE_INFINITY }, 1_000_000),
      activityStaleSeconds({ ...base, resetsAt: Number.NaN }, 1_000_000),
      activityStaleSeconds({ ...base, resetsAt: Number.NEGATIVE_INFINITY }, 1_000_000),
      activityStaleSeconds({ ...base, pausedAt: 1_000_000, resetsAt: 2_000_000 }, Number.NaN),
    ]
    for (const staleAfter of cases) {
      expect(Number.isSafeInteger(staleAfter)).toBe(true)
      expect(staleAfter).toBeGreaterThanOrEqual(MIN_ACTIVITY_STALE_S)
      expect(staleAfter).toBeLessThanOrEqual(LIMIT_ACTIVITY_STALE_S)
    }
  })

  it('returns false when signed out and cancels a retrying orphan activity withdraw on new activity start', async () => {
    const startToken = 'b2'.repeat(32)
    const signedOut = await setup([200], undefined, { token: () => null })
    expect(signedOut.sender.send(job)).toBe(false)
    signedOut.sender.stop()

    const t = await setup(
      [502, 200],
      {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: startToken, version: LIVE_ACTIVITY_V2 },
        },
      },
      { retry: { firstMs: 60_000, maxMs: 60_000, attempts: 3 } },
    )
    // Enqueue an orphan-activity background withdraw that fails and enters retry backoff.
    expect(
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'background',
        event: { kind: 'withdraw' },
      }),
    ).toBe(true)
    await expect.poll(() => t.requests.length).toBe(1)

    // Sending a fresh activity start must cancel the retrying withdraw immediately and proceed.
    expect(
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'start',
        count: 1,
        sessionId: 's1',
        title: 'Approve',
        payload: { kind: 'waiting', count: 1, sessionId: 's1', title: 'Approve' },
      }),
    ).toBe(true)
    await expect.poll(() => t.requests.length).toBe(2)
    expect(parsePushRequest(t.requests[1]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'start',
    })
    t.sender.stop()
  })
})
