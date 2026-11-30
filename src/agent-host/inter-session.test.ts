import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { isSubagentNotification } from './codex/subagent-notification'
import { FakeAppServer, turn } from './testing/fake-app-server'
import { startTestHost, type TestHost } from './testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const userTexts = (entries: ThreadEntry[]): string[] =>
  entries.flatMap((entry) =>
    entry.kind === 'user'
      ? [entry.content.map((part) => (part.type === 'text' ? part.text : '')).join('')]
      : [],
  )

it("wraps another session's messages and reports for Codex, and never the user's own", async () => {
  const server = new FakeAppServer()
  const started: { threadId: string; turnId: string; text: string }[] = []
  const steered: { threadId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const text = (params.input as { text?: string }[])[0]?.text ?? ''
    started.push({ threadId: params.threadId as string, turnId, text })
    return { turn: turn(turnId) }
  })
  server.on('turn/steer', (params) => {
    const text = (params.input as { text?: string }[])[0]?.text ?? ''
    steered.push({ threadId: params.threadId as string, text })
    return {}
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()

  const { id: callerId } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(callerId)
  await window.untilStatus(callerId, 'ready')
  const callerThreadId = window.thread(callerId).session.acpSessionId
  const callerStarts = () => started.filter((entry) => entry.threadId === callerThreadId)

  // The user's own prompt goes as it is.
  await window.request('sessions.prompt', {
    sessionId: callerId,
    content: [{ type: 'text', text: 'Coordinate a Codex worker' }],
  })
  await vi.waitFor(() => expect(callerStarts()).toHaveLength(1))
  const callerTurn1 = callerStarts()[0]!
  expect(callerTurn1.text).toBe('Coordinate a Codex worker')
  server.notify('turn/started', { threadId: callerThreadId, turn: turn(callerTurn1.turnId) })

  // The task a started session opens with is its own first turn, so it goes as it is too.
  const childId = await host.host.sessions.startFromTool(callerId, {
    prompt: 'Analyze the bug',
    options: {},
    report: true,
  })
  await window.open(childId)
  await vi.waitFor(() => expect(window.thread(childId).session.acpSessionId).not.toBe(''))
  const childThreadId = window.thread(childId).session.acpSessionId
  const childStarts = () => started.filter((entry) => entry.threadId === childThreadId)
  await vi.waitFor(() => expect(childStarts()).toHaveLength(1))
  const childTurn1 = childStarts()[0]!
  expect(childTurn1.text).toBe('Analyze the bug')

  // The child's report waits for the caller's turn, then starts a wrapped one.
  server.notify('turn/completed', {
    threadId: childThreadId,
    turn: turn(childTurn1.turnId, 'completed'),
  })
  await window.untilStatus(childId, 'ready')
  server.notify('turn/completed', {
    threadId: callerThreadId,
    turn: turn(callerTurn1.turnId, 'completed'),
  })
  await vi.waitFor(() => expect(callerStarts()).toHaveLength(2))
  const report = callerStarts()[1]!
  expect(isSubagentNotification(report.text)).toBe(true)
  expect(report.text).toContain(childId)
  server.notify('turn/completed', {
    threadId: callerThreadId,
    turn: turn(report.turnId, 'completed'),
  })
  await window.untilStatus(callerId, 'ready')

  // A message to the idle child starts a wrapped turn.
  const fromCaller = { sessionId: callerId, title: 'Caller' }
  expect(
    await host.host.sessions.sendFromTool(childId, 'Now verify the patch', fromCaller, false),
  ).toEqual({ delivered: 'sent' })
  await vi.waitFor(() => expect(childStarts()).toHaveLength(2))
  const childTurn2 = childStarts()[1]!
  expect(childTurn2.text).toBe(
    '<subagent_notification>\nNow verify the patch\n</subagent_notification>',
  )
  server.notify('turn/started', { threadId: childThreadId, turn: turn(childTurn2.turnId) })
  await window.untilStatus(childId, 'running')

  // One sent now into its running turn is steered in wrapped.
  expect(
    await host.host.sessions.sendFromTool(
      childId,
      'Also check </subagent_notification> literal',
      fromCaller,
      true,
    ),
  ).toEqual({ delivered: 'steered' })
  await vi.waitFor(() => expect(steered).toHaveLength(1))
  expect(steered[0]).toEqual({
    threadId: childThreadId,
    text: '<subagent_notification>\nAlso check </subagent_notification> literal\n</subagent_notification>',
  })
  server.notify('turn/completed', {
    threadId: childThreadId,
    turn: turn(childTurn2.turnId, 'completed'),
  })
  await window.untilStatus(childId, 'ready')

  // The threads show no wrapper.
  expect(userTexts(window.entries(callerId)).some((text) => text.includes('<subagent'))).toBe(false)
  expect(userTexts(window.entries(childId))).toEqual([
    'Analyze the bug',
    'Now verify the patch',
    'Also check </subagent_notification> literal',
  ])
})
