import { describe, expect, it } from 'vitest'
import { currentPrimitives } from '@shared/remote/primitives'
import {
  DEFAULT_CHOICES,
  decodeSealed,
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
import { PushSender, type PushSenderOptions } from './push-sender'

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
    const t = await setup(
      [502, 200],
      {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: 'b2'.repeat(32) },
        },
      },
      { now: () => (clock += 20_000) },
    )
    let dropped = 0
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's1',
      title: 'Fix the login form',
      onDrop: () => {
        dropped++
      },
    })
    await expect.poll(() => dropped).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.requests).toHaveLength(1)
  })

  it('calls onDrop when shouldSend suppresses a Live Activity start', async () => {
    const t = await setup(
      [200],
      {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: 'b2'.repeat(32) },
        },
      },
      { shouldSend: () => false },
    )
    let dropped = 0
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's1',
      title: 'Fix the login form',
      onDrop: () => {
        dropped++
      },
    })
    await expect.poll(() => dropped).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.requests).toHaveLength(0)
  })
})
