import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from './agents'
import { ClaudeConnection } from './claude/connection'
import type { TranscriptRecord } from './claude/rewind'
import { AgentRequestError, type AgentConnection } from './connection'
import { Diagnostics } from './diagnostics'
import type { HostedDriver } from './driver'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager, type SessionEvents } from './sessions'
import { returnedFile, sessionsFile } from './storage'
import { FakeAppServer, FakeRpcError, threadResponse, turn } from './testing/fake-app-server'
import { FakeChild, FakeClaudeSdk } from './testing/fake-claude-sdk'
import { startTestHost, type TestHost, type TestPort } from './testing/harness'
import { tempFolder } from './testing/temp'

// A host starts more than once; a busy machine takes longer than the 5 s default.
vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
let dir: string | null = null
const extraDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  dir = null
  for (const extra of extraDirs.splice(0)) {
    await rm(extra, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const textOf = (entry: ThreadEntry): string | null =>
  entry.kind === 'user' && entry.content[0]?.type === 'text' ? entry.content[0].text : null

const said = (entries: ThreadEntry[]) => entries.flatMap((entry) => textOf(entry) ?? [])

/** A Codex app-server whose turns are found by their prompt, and which cuts a thread on revert. */
function appServer() {
  const server = new FakeAppServer()
  const started = new Map<string, { threadId: string; turnId: string }>()
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const text = (params.input as { text?: string }[])[0]?.text
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })
  server.on('thread/turns/list', (params) => ({
    data: [...started.values()]
      .filter((sent) => sent.threadId === params.threadId)
      .map((sent) => turn(sent.turnId, 'completed')),
    nextCursor: null,
  }))
  server.on('thread/revert', (params) => {
    const order = [...started]
    const at = order.findIndex(([, sent]) => sent.turnId === params.beforeTurnId)
    for (const [text] of order.slice(at)) started.delete(text)
    return { thread: threadResponse(params.threadId as string).thread }
  })
  return { server, started }
}

async function start(server: FakeAppServer): Promise<TestHost> {
  const host = await startTestHost({
    ...(dir ? { userDataPath: dir } : {}),
    fakeAppServer: server,
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  return host
}

/** A Codex session with a turn for each of `texts`, each ended before the next is sent. */
async function session(texts: string[]) {
  const { server, started } = appServer()
  const host = await start(server)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() => expect(started.has(text)).toBe(true))
    const { threadId, turnId } = started.get(text)!
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  for (const text of texts) await send(text)
  return { server, started, host, window, id, send }
}

const entryOf = (window: TestPort, id: string, text: string): ThreadEntry =>
  window.entries(id).find((entry) => textOf(entry) === text)!

it('sets the turns from an edited message aside and cuts the agent there at the next send', async () => {
  const { server, started, window, id, send } = await session(['one', 'two', 'three'])
  const two = entryOf(window, id, 'two')
  const turnOfTwo = started.get('two')!.turnId
  // The agent's own id for each prompt is kept with its message, for a cut that finds it.
  expect(two).toMatchObject({ agentRef: turnOfTwo })
  const before = window.entries(id).map((entry) => entry.id)

  const { content } = await window.request('sessions.rewind', {
    sessionId: id,
    entryId: two.id,
    draft: [],
  })
  expect(content).toEqual([{ type: 'text', text: 'two' }])
  await window.until(() => !said(window.entries(id)).includes('two'))
  expect(window.entries(id).map((entry) => entry.id)).toEqual(
    before.slice(0, before.indexOf(two.id)),
  )
  expect(window.thread(id).session.rewound).toEqual({ turns: 2 })
  // Until the next send only Sarto holds the turns aside; the agent still has them.
  expect(server.sent('thread/revert')).toEqual([])

  await send('two again')
  expect(server.sent('thread/revert')).toEqual([
    { threadId: started.get('one')!.threadId, beforeTurnId: turnOfTwo },
  ])
  const methods = server.requests.map((request) => request.method)
  // Codex reverts only a loaded thread: the session is resumed with its own options first.
  const resumed = methods.indexOf('thread/resume', methods.lastIndexOf('thread/unsubscribe'))
  const reverted = methods.lastIndexOf('thread/revert')
  expect(resumed).toBeGreaterThan(-1)
  expect(reverted).toBeGreaterThan(resumed)
  expect(methods.lastIndexOf('turn/start')).toBeGreaterThan(reverted)
  expect(said(window.entries(id))).toEqual(['one', 'two again'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('puts the set-aside turns back as they were, also after a restart', async () => {
  dir = await tempFolder('sarto-rewind-')
  const { server, host, window, id } = await session(['one', 'two'])
  const before = window.entries(id)
  const two = entryOf(window, id, 'two')
  const draft = [{ type: 'text' as const, text: 'half written' }]
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft })
  await host.stop()
  hosts.splice(0)

  const again = await start(appServer().server)
  const reopened = again.connect()
  const opened = await reopened.open(id)
  expect(said(opened.entries)).toEqual(['one'])
  expect(opened.session.rewound).toEqual({ turns: 1 })
  expect(await reopened.request('sessions.putBack', { sessionId: id })).toEqual({ draft })
  await reopened.until(() => said(reopened.entries(id)).includes('two'))
  expect(reopened.entries(id)).toEqual(before)
  expect(reopened.thread(id).session.rewound).toBeNull()
  expect(server.sent('thread/revert')).toEqual([])
  await again.stop()
  hosts.splice(0)

  const third = await start(appServer().server)
  const stored = await third.connect().open(id)
  expect(stored.entries).toEqual(before)
  expect(stored.session.rewound).toBeUndefined()
})

it('loses nothing when the agent cannot cut its session, and puts the turns back', async () => {
  const { server, started, window, id } = await session(['one', 'two'])
  server.on('thread/revert', () => {
    throw new FakeRpcError(-32603, 'revert failed')
  })
  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two again' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const notice = window.entries(id).find((entry) => entry.kind === 'notice')
  expect(notice).toMatchObject({ description: expect.stringContaining('revert failed') })
  expect(started.has('two again')).toBe(false)
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })

  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('two'))
  expect(said(window.entries(id))).toEqual(['one', 'two', 'two again'])
})

it('refuses a message of an older thread its agent cannot cut', async () => {
  dir = await tempFolder('sarto-rewind-')
  const { host, window, id } = await session(['one'])
  const one = entryOf(window, id, 'one')
  await host.stop()
  hosts.splice(0)

  // The thread is asked as the session attaches again, here for its next message.
  const { server, started } = appServer()
  server.on('thread/read', (params) => ({
    thread: { ...threadResponse(params.threadId as string).thread, historyMode: 'legacy' },
  }))
  const again = await start(server)
  const reopened = again.connect()
  await reopened.open(id)
  await reopened.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two' }],
  })
  await vi.waitFor(() => expect(started.has('two')).toBe(true))
  await reopened.until(() => reopened.thread(id).session.noRewind === true)
  await expect(
    reopened.request('sessions.rewind', { sessionId: id, entryId: one.id, draft: [] }),
  ).rejects.toMatchObject({ code: 'restricted' })
})

it('refuses a concurrent rewind while another rewind is in flight', async () => {
  const { server, window, id } = await session(['one', 'two'])
  const two = entryOf(window, id, 'two')
  let releaseUnsubscribe!: () => void
  const holdUnsubscribe = new Promise<void>((resolve) => {
    releaseUnsubscribe = resolve
  })
  server.on('thread/unsubscribe', async () => {
    await holdUnsubscribe
    return {}
  })
  const first = window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await vi.waitFor(() =>
    expect(server.requests.some((req) => req.method === 'thread/unsubscribe')).toBe(true),
  )
  await expect(
    window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] }),
  ).rejects.toMatchObject({ code: 'busy' })
  releaseUnsubscribe()
  await expect(first).resolves.toMatchObject({ content: [{ type: 'text', text: 'two' }] })
})

/** A Codex session helper whose completed turns also emit an agent message with a forkable id. */
async function sessionWithReplies(texts: string[]) {
  const { server, started } = appServer()
  let nextReply = 0
  const host = await start(server)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() => expect(started.has(text)).toBe(true))
    const { threadId, turnId } = started.get(text)!
    const replyId = `msg-${++nextReply}`
    const replyText = `reply:${text}`
    const items = server.history.get(threadId) ?? []
    items.push(
      {
        turnId,
        item: {
          type: 'userMessage',
          id: `u-${nextReply}`,
          content: [{ type: 'text', text, text_elements: [] }],
        },
      },
      { turnId, item: { type: 'agentMessage', id: replyId, text: replyText, phase: null } },
    )
    server.history.set(threadId, items)
    server.notify('item/completed', {
      threadId,
      turnId,
      item: { type: 'agentMessage', id: replyId, text: replyText },
    })
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
    await window.until(
      () =>
        window
          .entries(id)
          .some((entry) => entry.kind === 'agent' && entry.markdown === replyText) &&
        window.summary(id)?.status === 'ready',
    )
    return {
      threadId,
      turnId,
      reply: window
        .entries(id)
        .find((entry) => entry.kind === 'agent' && entry.markdown === replyText)!,
    }
  }
  const replies: Record<string, { threadId: string; turnId: string; reply: ThreadEntry }> = {}
  for (const text of texts) replies[text] = await send(text)
  return { server, started, host, window, id, send, replies }
}

it('does not deadlock when rewinding a trailing failed turn that never entered agent history', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one'])
  server.on('turn/start', (params, self) => {
    const text = (params.input as { text?: string }[])[0]?.text
    if (text === 'bad image') throw new FakeRpcError(-32603, 'Invalid image')
    const turnId = self.nextTurnId()
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'bad image' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  expect(started.has('bad image')).toBe(false)

  const bad = entryOf(window, id, 'bad image')
  await window.request('sessions.rewind', { sessionId: id, entryId: bad.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(said(window.entries(id))).toEqual(['one'])

  // Next send must recover cleanly instead of deadlocking on rewind.noPoint.
  await send('two fixed')
  expect(server.sent('thread/revert')).toEqual([])
  expect(said(window.entries(id))).toEqual(['one', 'two fixed'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('recovers status and sends cleanly after rewinding a connect-failed trailing turn', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one'])
  // Release the connection cleanly (closed status) so the next send must reconnect via thread/resume.
  const one = entryOf(window, id, 'one')
  await window.request('sessions.rewind', { sessionId: id, entryId: one.id, draft: [] })
  await window.request('sessions.putBack', { sessionId: id })
  await window.untilStatus(id, 'closed')

  let failResume = true
  server.on('thread/resume', (params) => {
    if (failResume) throw new FakeRpcError(-32603, 'upstream unavailable')
    return threadResponse(params.threadId as string)
  })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'lost on connect' }],
  })
  await window.untilStatus(id, 'failed')
  expect(started.has('lost on connect')).toBe(false)

  const failed = entryOf(window, id, 'lost on connect')
  await window.request('sessions.rewind', { sessionId: id, entryId: failed.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(window.summary(id)?.status).toBe('closed')

  failResume = false
  await send('recovered')
  expect(server.sent('thread/revert')).toEqual([])
  expect(said(window.entries(id))).toEqual(['one', 'recovered'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('allows whole-session fork after rewinding a trailing failed turn', async () => {
  const { server, started, window, id } = await sessionWithReplies(['one'])
  server.on('turn/start', (params, self) => {
    const text = (params.input as { text?: string }[])[0]?.text
    if (text === 'rejected') throw new FakeRpcError(-32603, 'Request rejected')
    const turnId = self.nextTurnId()
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'rejected' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const rejected = entryOf(window, id, 'rejected')
  await window.request('sessions.rewind', { sessionId: id, entryId: rejected.id, draft: [] })

  const forked = await window.request('sessions.fork', { sessionId: id })
  expect(forked.id).not.toBe(id)
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork')).toHaveLength(1)
  expect(window.thread(id).session.rewound).toBeNull()
  const openedFork = await window.open(forked.id)
  expect(said(openedFork.entries)).toEqual(['one'])
})

it('forks from an earlier reply without committing or being blocked by a pending rewind', async () => {
  const { server, window, id, replies } = await sessionWithReplies(['one', 'two', 'three'])
  // Make revert fail so any attempt to applyRewind on source during an explicit-reply fork fails.
  server.on('thread/revert', () => {
    throw new FakeRpcError(-32603, 'revert should not run')
  })

  const three = entryOf(window, id, 'three')
  await window.request('sessions.rewind', { sessionId: id, entryId: three.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  // 1) Fork from an earlier reply in the middle of source.thread (reply to 'one').
  const forkOne = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.one!.reply.id,
  })
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork').at(-1)).toMatchObject({ lastTurnId: replies.one!.turnId })
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkOne.id)).entries)).toEqual(['one'])

  // 2) Fork from the latest visible reply before the pending rewind (reply to 'two'):
  // must still pass lastTurnId so the unapplied set-aside turn ('three') is not leaked into the fork.
  const forkTwo = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.two!.reply.id,
  })
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork').at(-1)).toMatchObject({ lastTurnId: replies.two!.turnId })
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkTwo.id)).entries)).toEqual(['one', 'two'])

  // 3) Even after a failed send (applyRewind failure leaves status='ready' and connection=null),
  // forking from an earlier reply still succeeds and leaves source's pending rewind intact.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'three retry' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const revertsBefore = server.sent('thread/revert').length
  const forkAfterFail = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.one!.reply.id,
  })
  expect(server.sent('thread/revert')).toHaveLength(revertsBefore)
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkAfterFail.id)).entries)).toEqual(['one'])

  // Source's pending rewind can still be put back untouched.
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('three'))
})

it('still fails with rewind.noPoint when set-aside turns contain completed agent output', async () => {
  const { server, started, window, id } = await sessionWithReplies(['one', 'two'])
  const two = entryOf(window, id, 'two')
  // Simulate the agent losing 'two' from its history even though Kettu recorded a full turn for it.
  const { threadId, turnId } = started.get('two')!
  started.delete('two')
  server.history.set(
    threadId,
    (server.history.get(threadId) ?? []).filter((entry) => entry.turnId !== turnId),
  )

  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two replacement' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const notice = window.entries(id).find((entry) => entry.kind === 'notice')
  expect(notice).toMatchObject({
    description: expect.stringMatching(/no longer has this message/i),
  })
  expect(started.has('two replacement')).toBe(false)
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })

  // Set-aside turns remain intact for putBack.
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('two'))
})

it('preserves the original earlier rewind point when rewinding a newly failed send while rewound', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one', 'two'])
  const two = entryOf(window, id, 'two')
  const turnOfTwo = started.get('two')!.turnId

  let failRevert = true
  server.on('thread/revert', (params) => {
    if (failRevert) throw new FakeRpcError(-32603, 'temporary revert failure')
    const order = [...started]
    const at = order.findIndex(([, sent]) => sent.turnId === params.beforeTurnId)
    if (at >= 0) {
      for (const [text] of order.slice(at)) started.delete(text)
    }
    return { thread: threadResponse(params.threadId as string).thread }
  })

  // 1) Rewind completed turn 'two'.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  // 2) Send 'two failed', which fails inside applyRewind and stays in thread after the cut.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two failed' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })

  // 3) Click Edit from here on 'two failed': must preserve 'two' as the agent rewind point.
  const twoFailed = entryOf(window, id, 'two failed')
  const { content } = await window.request('sessions.rewind', {
    sessionId: id,
    entryId: twoFailed.id,
    draft: [],
  })
  expect(content).toEqual([{ type: 'text', text: 'two failed' }])
  await window.until(() => !said(window.entries(id)).includes('two failed'))
  expect(said(window.entries(id))).toEqual(['one'])

  // 4) Once revert succeeds, the next send cuts at the original turnOfTwo and succeeds cleanly.
  failRevert = false
  await send('two finally works')
  expect(server.sent('thread/revert').at(-1)).toEqual({
    threadId: started.get('one')!.threadId,
    beforeTurnId: turnOfTwo,
  })
  expect(said(window.entries(id))).toEqual(['one', 'two finally works'])
  expect(window.thread(id).session.rewound).toBeNull()
})

/**
 * Scripted Claude Code SDK backed by real JSONL transcript files on disk, supporting
 * zero-output cancellation, partial-output cancellation, and real `forkSession` UUID remapping.
 */
async function scriptedClaude(
  options: {
    configDir?: string
    onPrompt?: (
      query: FakeClaudeSdk['queries'][number],
      input: Parameters<FakeClaudeSdk['script']>[1],
      helpers: {
        writeTranscript: (sessionId: string) => Promise<void>
        recordTurn: (
          sessionId: string,
          userUuid: string,
          text: string,
          replyText: string,
        ) => Promise<string>
      },
    ) => void
  } = {},
) {
  const configDir = options.configDir ?? (await tempFolder('sarto-claude-rewind-'))
  if (!options.configDir) extraDirs.push(configDir)
  const projectsDir = path.join(configDir, 'projects', 'test-project')
  const sdkDir = path.join(configDir, 'sdk')
  await mkdir(projectsDir, { recursive: true })
  await mkdir(sdkDir, { recursive: true })
  await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
  const sdkEntry = path.join(sdkDir, 'sdk.mjs')

  const sdk = new FakeClaudeSdk()
  const transcripts = new Map<string, TranscriptRecord[]>()
  const forks: { from: string; into: string; upToMessageId?: string }[] = []
  let nextReply = 0
  let nextFork = 0
  let nextCopyUuid = 0

  const writeTranscript = async (sessionId: string): Promise<void> => {
    const records = transcripts.get(sessionId) ?? []
    await writeFile(
      path.join(projectsDir, `${sessionId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n'),
    )
  }

  const recordTurn = async (
    sessionId: string,
    userUuid: string,
    text: string,
    replyText: string,
  ): Promise<string> => {
    const list = transcripts.get(sessionId) ?? []
    const lastUuid = (list.at(-1)?.uuid as string | undefined) ?? null
    const replyUuid = `a-${++nextReply}`
    list.push(
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: lastUuid,
        message: { role: 'user', content: [{ type: 'text', text }] },
      },
      {
        type: 'assistant',
        uuid: replyUuid,
        parentUuid: userUuid,
        message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
      },
    )
    transcripts.set(sessionId, list)
    await writeTranscript(sessionId)
    return replyUuid
  }

  // Real Claude Code rejects resuming a session whose transcript file was never created.
  const origQuery = sdk.query.bind(sdk)
  sdk.query = (params) => {
    const q = origQuery(params)
    const orig = q.initializationResult.bind(q)
    q.initializationResult = async () => {
      if (params.options.resume && !transcripts.has(params.options.resume)) {
        throw new Error(`No conversation found with session ID: ${params.options.resume}`)
      }
      return orig()
    }
    return q
  }

  sdk.forkSession = async (sessionId, forkOptions) => {
    sdk.calls.push({ method: 'forkSession', args: [sessionId, forkOptions] })
    const source = transcripts.get(sessionId) ?? []
    const cutIndex = forkOptions.upToMessageId
      ? source.findIndex((record) => record.uuid === forkOptions.upToMessageId)
      : source.length - 1
    const kept = cutIndex >= 0 ? source.slice(0, cutIndex + 1) : []
    const forkedId = `claude-fork-${++nextFork}`
    const uuidMap = new Map<string, string>()
    const copied: TranscriptRecord[] = kept.map((record) => {
      const oldUuid = String(record.uuid)
      const newUuid = `f${nextFork}-${++nextCopyUuid}`
      uuidMap.set(oldUuid, newUuid)
      const oldParent = typeof record.parentUuid === 'string' ? record.parentUuid : null
      return {
        ...record,
        uuid: newUuid,
        parentUuid: oldParent ? (uuidMap.get(oldParent) ?? null) : null,
        forkedFrom: { sessionId, messageUuid: oldUuid },
      }
    })
    transcripts.set(forkedId, copied)
    await writeTranscript(forkedId)
    forks.push({ from: sessionId, into: forkedId, upToMessageId: forkOptions.upToMessageId })
    return { sessionId: forkedId }
  }

  sdk.script = (query, input) => {
    if (options.onPrompt) {
      options.onPrompt(query, input, { writeTranscript, recordTurn })
      return
    }
    const text = promptTextOf(input)
    const replyText = `reply:${text}`
    query.running()
    void recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
      query.emit({
        type: 'assistant',
        message: {
          id: `msg_${replyUuid}`,
          model: 'claude-opus-5',
          content: [{ type: 'text', text: replyText }],
        },
        parent_tool_use_id: null,
        uuid: replyUuid,
        session_id: query.sessionId,
      })
      query.finish()
    })
  }

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new ClaudeConnection(
        {
          ...context,
          spec: { ...context.spec, command: sdkEntry },
          env: {
            ...context.env,
            CLAUDE_CONFIG_DIR: configDir,
            CLAUDE_CODE_EXECUTABLE: process.execPath,
          },
          claudeSettingsDir: path.join(configDir, 'settings'),
          spawn: () => new FakeChild() as never,
        },
        async () => sdk,
      ),
  }

  return { configDir, sdk, transcripts, forks, driver, recordTurn, writeTranscript }
}

const promptTextOf = (input: Parameters<FakeClaudeSdk['script']>[1]): string => {
  const content = input.message.content
  const full =
    typeof content === 'string'
      ? content
      : content
          .flatMap((block) =>
            block.type === 'text' && 'text' in block && typeof block.text === 'string'
              ? [block.text]
              : [],
          )
          .join('\n')
  return full.split('\n').at(-1) ?? ''
}

it('recovers cleanly when editing a zero-output cancelled turn and changing model before resending', async () => {
  let heldCancelQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'two cancelled') {
        // Turn starts running but is cancelled before Claude Code emits output or writes a transcript entry.
        query.running()
        heldCancelQuery = query
        return
      }
      query.running()
      void helpers
        .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
        .then((replyUuid) => {
          query.emit({
            type: 'assistant',
            message: {
              id: `msg_${replyUuid}`,
              model: 'claude-opus-5',
              content: [{ type: 'text', text: `reply:${text}` }],
            },
            parent_tool_use_id: null,
            uuid: replyUuid,
            session_id: query.sessionId,
          })
          query.finish()
        })
    },
  })
  claude.sdk.onInterrupt = (query) => {
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('one')
  const originalAcpId = window.thread(id).session.acpSessionId!

  // Send a second turn and cancel it before any output or transcript record exists.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two cancelled' }],
  })
  await vi.waitFor(() => expect(heldCancelQuery).not.toBeNull())
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  const cancelled = entryOf(window, id, 'two cancelled')
  await window.request('sessions.rewind', { sessionId: id, entryId: cancelled.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(said(window.entries(id))).toEqual(['one'])

  // Changing model while rewound must not break recovery on the next send.
  await window.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window.until(
    () =>
      window.thread(id).session.config.find((option) => option.id === 'model')?.value === 'haiku',
  )

  await send('two fixed')
  expect(claude.forks).toEqual([])
  expect(window.thread(id).session.acpSessionId).toBe(originalAcpId)
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toEqual(['one', 'two fixed'])
  expect(window.thread(id).session.config.find((option) => option.id === 'model')?.value).toBe(
    'haiku',
  )
  expect(
    claude.sdk.last.calls.some((call) => call.method === 'setModel' && call.args[0] === 'haiku'),
  ).toBe(true)
})

it('recovers when editing or putting back a zero-output cancelled first turn without a transcript', async () => {
  let heldCancelQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'first cancelled') {
        query.running()
        heldCancelQuery = query
        return
      }
      query.running()
      void helpers
        .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
        .then((replyUuid) => {
          query.emit({
            type: 'assistant',
            message: {
              id: `msg_${replyUuid}`,
              model: 'claude-opus-5',
              content: [{ type: 'text', text: `reply:${text}` }],
            },
            parent_tool_use_id: null,
            uuid: replyUuid,
            session_id: query.sessionId,
          })
          query.finish()
        })
    },
  })
  claude.sdk.onInterrupt = (query) => {
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first cancelled' }],
  })
  await vi.waitFor(() => expect(heldCancelQuery).not.toBeNull())
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  // Rewind and putBack leaves the session closed with only [user, turn_end(cancelled)] and no transcript.
  const first = entryOf(window, id, 'first cancelled')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.putBack', { sessionId: id })
  await window.untilStatus(id, 'closed')

  // Changing model renews cleanly instead of failing with "No conversation found".
  await window.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window.untilStatus(id, 'ready')

  // Editing the cancelled first prompt and resending also succeeds without deadlocking.
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first fixed' }],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('first fixed') && window.summary(id)?.status === 'ready',
  )
  expect(said(window.entries(id))).toEqual(['first fixed'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('still fails with rewind.noPoint when a cancelled turn already recorded partial agent or tool output', async () => {
  const modes = ['agent', 'tool'] as const
  for (const mode of modes) {
    let heldQuery: FakeClaudeSdk['queries'][number] | null = null
    const claude = await scriptedClaude({
      onPrompt: (query, input, helpers) => {
        const text = promptTextOf(input)
        if (text === 'two partial') {
          query.running()
          heldQuery = query
          if (mode === 'agent') {
            query.emit({
              type: 'assistant',
              message: {
                id: 'msg_partial_agent',
                model: 'claude-opus-5',
                content: [{ type: 'text', text: 'partial reply before stop' }],
              },
              parent_tool_use_id: null,
              uuid: 'a-partial',
              session_id: query.sessionId,
            })
          } else {
            query.emit({
              type: 'assistant',
              message: {
                id: 'msg_partial_tool',
                model: 'claude-opus-5',
                content: [
                  {
                    type: 'tool_use',
                    id: 'toolu_partial',
                    name: 'Read',
                    input: { file_path: '/repo/README.md' },
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: 'a-partial-tool',
              session_id: query.sessionId,
            })
          }
          return
        }
        query.running()
        void helpers
          .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
          .then((replyUuid) => {
            query.emit({
              type: 'assistant',
              message: {
                id: `msg_${replyUuid}`,
                model: 'claude-opus-5',
                content: [{ type: 'text', text: `reply:${text}` }],
              },
              parent_tool_use_id: null,
              uuid: replyUuid,
              session_id: query.sessionId,
            })
            query.finish()
          })
      },
    })
    claude.sdk.onInterrupt = (query) => {
      query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
    }

    const host = await startTestHost({
      fakeAs: ['claude-code'],
      protocols: { 'claude-code': 'claude-sdk' },
      drivers: { 'claude-sdk': claude.driver },
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'claude-code',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'one' }],
    })
    await window.until(
      () => said(window.entries(id)).includes('one') && window.summary(id)?.status === 'ready',
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'two partial' }],
    })
    await vi.waitFor(() => expect(heldQuery).not.toBeNull())
    await window.untilEntry(id, (entry) => entry.kind === mode)
    await window.request('sessions.cancel', { sessionId: id })
    await window.until(
      () =>
        window.summary(id)?.status === 'ready' &&
        window
          .entries(id)
          .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
    )

    const partial = entryOf(window, id, 'two partial')
    await window.request('sessions.rewind', { sessionId: id, entryId: partial.id, draft: [] })
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'two replacement' }],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
    const notice = window.entries(id).find((entry) => entry.kind === 'notice')
    expect(notice).toMatchObject({
      description: expect.stringMatching(/no longer has this message/i),
    })
    expect(window.thread(id).session.rewound).toEqual({ turns: 1 })

    // Recorded partial work stays intact for putBack.
    await window.request('sessions.putBack', { sessionId: id })
    await window.until(() => said(window.entries(id)).includes('two partial'))
  }
})

it('preserves remapped Claude Code agentRefs across consecutive rewinds, restarts, and session forks', async () => {
  dir = await tempFolder('kettu-claude-chained-')
  const claude = await scriptedClaude()

  const startClaudeHost = async () => {
    const host = await startTestHost({
      userDataPath: dir!,
      fakeAs: ['claude-code'],
      programVersions: { 'claude-code': '0.3.314' },
      protocols: { 'claude-code': 'claude-sdk' },
      drivers: { 'claude-sdk': claude.driver },
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    return host
  }

  const host1 = await startClaudeHost()
  const window1 = host1.connect()
  const { id } = await window1.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host1.project,
  })
  await window1.open(id)
  await window1.untilStatus(id, 'ready')

  const sendOn = async (win: TestPort, sessionId: string, text: string) => {
    await win.request('sessions.queue', { sessionId, content: [{ type: 'text', text }] })
    await win.until(
      () =>
        said(win.entries(sessionId)).includes(text) && win.summary(sessionId)?.status === 'ready',
    )
  }

  await sendOn(window1, id, 'one')
  await sendOn(window1, id, 'two')
  await sendOn(window1, id, 'three')

  const oneRef0 = (entryOf(window1, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  const twoRef0 = (entryOf(window1, id, 'two') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!

  // 1) First rewind cuts before 'three' into claude-fork-1 and remaps earlier user agentRefs.
  const three = entryOf(window1, id, 'three')
  await window1.request('sessions.rewind', { sessionId: id, entryId: three.id, draft: [] })
  await sendOn(window1, id, 'three v2')
  expect(claude.forks).toHaveLength(1)
  expect(window1.thread(id).session.acpSessionId).toBe('claude-fork-1')
  const oneRef1 = (entryOf(window1, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  const twoRef1 = (entryOf(window1, id, 'two') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  expect(oneRef1).not.toBe(oneRef0)
  expect(twoRef1).not.toBe(twoRef0)

  // Wait for checkpoint to persist remapped refs to SQLite, then restart the host.
  await host1.stop()
  hosts.splice(0)

  const host2 = await startClaudeHost()
  const window2 = host2.connect()
  await window2.request('agents.list', undefined)
  const reopened = await window2.open(id)
  expect(
    (
      reopened.entries.find((entry) => textOf(entry) === 'one') as Extract<
        ThreadEntry,
        { kind: 'user' }
      >
    ).agentRef,
  ).toBe(oneRef1)
  expect(
    (
      reopened.entries.find((entry) => textOf(entry) === 'two') as Extract<
        ThreadEntry,
        { kind: 'user' }
      >
    ).agentRef,
  ).toBe(twoRef1)

  // 2) Second consecutive rewind cuts before 'two' into claude-fork-2 using the persisted remapped ref.
  const twoAfterRestart = entryOf(window2, id, 'two')
  await window2.request('sessions.rewind', {
    sessionId: id,
    entryId: twoAfterRestart.id,
    draft: [],
  })
  await sendOn(window2, id, 'two v2')
  expect(claude.forks).toHaveLength(2)
  expect(window2.thread(id).session.acpSessionId).toBe('claude-fork-2')
  expect(said(window2.entries(id))).toEqual(['one', 'two v2'])
  const oneRef2 = (entryOf(window2, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  expect(oneRef2).not.toBe(oneRef1)

  // 3) Forking the session also remaps copied user agentRefs so subsequent rewinds in the fork succeed.
  const forked = await window2.request('sessions.fork', { sessionId: id })
  const openedFork = await window2.open(forked.id)
  const forkOneRef = (
    openedFork.entries.find((entry) => textOf(entry) === 'one') as Extract<
      ThreadEntry,
      { kind: 'user' }
    >
  ).agentRef!
  const forkTwo = openedFork.entries.find((entry) => textOf(entry) === 'two v2') as Extract<
    ThreadEntry,
    { kind: 'user' }
  >
  expect(forkOneRef).not.toBe(oneRef2)
  expect(forkTwo.agentRef).toBeTruthy()
  expect(forkTwo.agentRef).not.toBe(
    (entryOf(window2, id, 'two v2') as Extract<ThreadEntry, { kind: 'user' }>).agentRef,
  )

  await window2.request('sessions.rewind', { sessionId: forked.id, entryId: forkTwo.id, draft: [] })
  await sendOn(window2, forked.id, 'two v3 in fork')
  expect(said(window2.entries(forked.id))).toEqual(['one', 'two v3 in fork'])
  expect(window2.thread(forked.id).session.rewound).toBeNull()
})

it('starts a fresh session when cutting before the first prompt fails with a generic agent error, while still rethrowing auth_required', async () => {
  const { server, started, window, id } = await session(['first'])
  const firstThread = started.get('first')!.threadId
  const firstEntry = entryOf(window, id, 'first')

  // Simulate Codex/OpenCode throwing a generic RPC error on an unpersisted first turn.
  server.on('thread/turns/list', () => {
    throw new FakeRpcError(-32603, 'thread has no persisted turns')
  })

  await window.request('sessions.rewind', { sessionId: id, entryId: firstEntry.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first rewritten' }],
  })
  await vi.waitFor(() => expect(started.has('first rewritten')).toBe(true))
  const next = started.get('first rewritten')!
  expect(next.threadId).not.toBe(firstThread)
  server.notify('turn/completed', { threadId: next.threadId, turn: turn(next.turnId, 'completed') })
  await window.until(
    () =>
      said(window.entries(id)).includes('first rewritten') &&
      window.summary(id)?.status === 'ready',
  )
  expect(said(window.entries(id))).toEqual(['first rewritten'])
  expect(window.thread(id).session.rewound).toBeNull()

  // auth_required during cutAgentSession must still fail rather than silently starting anew.
  const unitDir = await tempFolder('sarto-rewind-auth-')
  extraDirs.push(unitDir)
  let seq = 0
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: [] }),
    resumeSession: async () => ({ config: [] }),
    prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    cancel: async () => {},
    rewindSession: async () => {
      throw new AgentRequestError('auth_required', 'Please sign in first')
    },
  } as unknown as AgentConnection
  const runtime = {
    agentId: 'codex' as const,
    sarto: false,
    init: {
      capabilities: {
        rewind: true,
        resumeSession: true,
        loadSession: false,
        closeSession: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: string, config: unknown[]) => config,
    status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
    whileOpening: (_id: string, p: Promise<unknown>) => p,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(unitDir, () => {}),
    returned: returnedFile(unitDir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(unitDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  try {
    await sessions.load()
    const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'first auth check' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    const user = (await sessions.open(created.id)).entries.find((e) => e.kind === 'user')!
    await sessions.rewind(created.id, user.id, [])
    await sessions.queue(created.id, [{ type: 'text', text: 'retry while signed out' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('auth_required'))
    expect((await sessions.open(created.id)).session.rewound).toEqual({ turns: 1 })
  } finally {
    sessions.shutdown()
  }
})

it('does not deadlock rewind when an in-flight cancel rejects, and serializes putBack with rewindingTurn', async () => {
  const unitDir = await tempFolder('sarto-rewind-lock-')
  extraDirs.push(unitDir)

  let resolvePrompt!: (value: { stopReason: StopReason; tokens: null; models: [] }) => void
  let rejectFirstCancel!: (error: Error) => void
  let resolveUnstage!: () => void
  let cancelCalls = 0
  let unstageCalls = 0

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    newSession: async () => ({ sessionId: 'acp-lock-1', config: [] }),
    resumeSession: async () => ({ config: [] }),
    prompt: () =>
      new Promise<{ stopReason: StopReason; tokens: null; models: [] }>((resolve) => {
        resolvePrompt = resolve
      }),
    cancel: () => {
      cancelCalls++
      if (cancelCalls === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirstCancel = reject
        })
      }
      resolvePrompt({ stopReason: 'cancelled', tokens: null, models: [] })
      return Promise.resolve()
    },
    stageRewind: async () => {},
    unstageRewind: () => {
      unstageCalls++
      return new Promise<void>((resolve) => {
        resolveUnstage = resolve
      })
    },
    rewindSession: async () => ({ sessionId: 'acp-lock-1' }),
  } as unknown as AgentConnection

  const runtime = {
    agentId: 'opencode' as const,
    sarto: false,
    init: {
      capabilities: {
        rewind: true,
        rewindFiles: true,
        resumeSession: true,
        loadSession: false,
        closeSession: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'OpenCode',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: string, config: unknown[]) => config,
    status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
    whileOpening: (_id: string, p: Promise<unknown>) => p,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(unitDir, () => {}),
    returned: returnedFile(unitDir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(unitDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })

  try {
    await sessions.load()
    const created = await sessions.create({ agentId: 'opencode', projectPath: '/repo' })
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn to stop' }])
    await vi.waitFor(() => expect(resolvePrompt).toBeDefined())
    const user = (await sessions.open(created.id)).entries.find((e) => e.kind === 'user')!

    // Start a cancel that is still in flight when rewind arrives.
    const cancelPromise = sessions.cancel(created.id)
    await vi.waitFor(() => expect(rejectFirstCancel).toBeDefined())
    const rewindWhileCancelling = sessions.rewind(created.id, user.id, [])

    // Failing the in-flight cancel must reject both callers cleanly without deadlocking rewind.
    rejectFirstCancel(new Error('interrupt failed'))
    await expect(cancelPromise).rejects.toThrow(/interrupt failed/)
    await expect(rewindWhileCancelling).rejects.toThrow(/interrupt failed/)

    // Now a subsequent rewind succeeds (rewindingTurn was released).
    await sessions.rewind(created.id, user.id, [])
    expect((await sessions.open(created.id)).session.rewound).toEqual({ turns: 1 })

    // While putBack awaits unstageRewind, concurrent putBack and rewind must be rejected as busy.
    const firstPutBack = sessions.putBack(created.id)
    await vi.waitFor(() => expect(resolveUnstage).toBeDefined())
    await expect(sessions.putBack(created.id)).rejects.toThrow()
    await expect(sessions.rewind(created.id, user.id, [])).rejects.toThrow()
    expect(unstageCalls).toBe(1)

    resolveUnstage()
    await firstPutBack
    expect((await sessions.open(created.id)).session.rewound).toBeNull()
  } finally {
    sessions.shutdown()
  }
})
