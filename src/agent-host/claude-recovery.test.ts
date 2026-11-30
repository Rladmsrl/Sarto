import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { ClaudeConnection } from './claude/connection'
import type { TranscriptRecord } from './claude/rewind'
import type { HostedDriver } from './driver'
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

const entryOf = (window: TestPort, id: string, text: string): ThreadEntry =>
  window.entries(id).find((entry) => textOf(entry) === text)!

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

const fullPromptTextOf = (input: Parameters<FakeClaudeSdk['script']>[1]): string => {
  const content = input.message.content
  return typeof content === 'string'
    ? content
    : content
        .flatMap((block) =>
          block.type === 'text' && 'text' in block && typeof block.text === 'string'
            ? [block.text]
            : [],
        )
        .join('\n')
}

const promptTextOf = (input: Parameters<FakeClaudeSdk['script']>[1]): string =>
  fullPromptTextOf(input).split('\n').at(-1) ?? ''

it('unsticks a wedged Claude parallel session when interrupt hangs, tears down the hung query, and recovers on retry', async () => {
  const hungQueries: FakeClaudeSdk['queries'][number][] = []
  const receivedPrompts: { sessionId: string; text: string }[] = []
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      receivedPrompts.push({ sessionId: query.sessionId, text: fullPromptTextOf(input) })
      if (text === 'hang forever') {
        query.running()
        hungQueries.push(query)
        // Stream partial work then stall without finishing or writing a transcript file.
        query.emit({
          type: 'assistant',
          message: {
            id: 'msg_hang_partial',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'Working on task B...' }],
          },
          parent_tool_use_id: null,
          uuid: 'u-hang-partial',
          session_id: query.sessionId,
        })
        return
      }
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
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
    },
  })
  // Simulate a wedged Claude CLI that never responds to the SDK `interrupt` control request.
  claude.sdk.onInterrupt = (query) => {
    if (hungQueries.includes(query)) return new Promise<void>(() => {})
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { cancelFallbackMs: 80, checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()

  // Run two parallel Claude sessions A and B at the same time.
  const sessionA = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  const sessionB = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(sessionA.id)
  await window.open(sessionB.id)
  await window.untilStatus(sessionA.id, 'ready')
  await window.untilStatus(sessionB.id, 'ready')

  await window.request('sessions.queue', {
    sessionId: sessionA.id,
    content: [{ type: 'text', text: 'task A' }],
  })
  await window.request('sessions.queue', {
    sessionId: sessionB.id,
    content: [{ type: 'text', text: 'hang forever' }],
  })

  // Session A finishes normally while Session B streams partial text and stalls.
  await window.until(
    () =>
      said(window.entries(sessionA.id)).includes('task A') &&
      window.summary(sessionA.id)?.status === 'ready',
  )
  await window.untilEntry(sessionB.id, (entry) => entry.kind === 'agent')
  expect(hungQueries).toHaveLength(1)
  const wedgedQuery = hungQueries[0]!

  // Stopping Session B must NOT hang even though query.interrupt() never resolves.
  await window.request('sessions.cancel', { sessionId: sessionB.id })
  await window.until(
    () =>
      window.summary(sessionB.id)?.status === 'ready' &&
      window
        .entries(sessionB.id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )
  // The unresponsive Claude query is torn down so the session is never stranded on `turnRunning`.
  expect(wedgedQuery.closed).toBe(true)

  // Follow-up on Session B renews cleanly (old session never flushed a transcript) and carries
  // Session B's earlier work from Sarto's thread without duplicating the new message.
  await window.request('sessions.queue', {
    sessionId: sessionB.id,
    content: [{ type: 'text', text: 'continue B' }],
  })
  await window.until(
    () =>
      said(window.entries(sessionB.id)).includes('continue B') &&
      window.summary(sessionB.id)?.status === 'ready',
  )
  const lastPrompt = receivedPrompts.at(-1)!
  expect(lastPrompt.sessionId).not.toBe(wedgedQuery.sessionId)
  expect(lastPrompt.text).toContain('<earlier_conversation>')
  expect(lastPrompt.text).toContain('hang forever')
  expect(lastPrompt.text).toContain('Working on task B...')
  expect(lastPrompt.text.match(/continue B/g)).toHaveLength(1)

  // Parallel Session A remains completely unaffected and keeps answering.
  await window.request('sessions.queue', {
    sessionId: sessionA.id,
    content: [{ type: 'text', text: 'task A2' }],
  })
  await window.until(
    () =>
      said(window.entries(sessionA.id)).includes('task A2') &&
      window.summary(sessionA.id)?.status === 'ready',
  )
})

it('resets cancelRequested when connection.cancel rejects so a second Stop attempt succeeds', async () => {
  let interruptAttempts = 0
  let heldQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query) => {
      query.running()
      heldQuery = query
    },
  })
  claude.sdk.onInterrupt = (query) => {
    interruptAttempts += 1
    if (interruptAttempts === 1) return Promise.reject(new Error('transient interrupt error'))
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { cancelFallbackMs: 5_000, checkpointMs: 10 },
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
    content: [{ type: 'text', text: 'slow turn' }],
  })
  await vi.waitFor(() => expect(heldQuery).not.toBeNull())

  await expect(window.request('sessions.cancel', { sessionId: id })).rejects.toThrow(
    /transient interrupt error/,
  )
  // Second Stop attempt must actually invoke interrupt() again instead of returning early.
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )
  expect(interruptAttempts).toBe(2)
})

it('recovers a multi-turn Claude session with carried context and preserved model when its transcript vanishes', async () => {
  dir = await tempFolder('sarto-claude-lost-history-')
  const received: { sessionId: string; text: string }[] = []
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      received.push({ sessionId: query.sessionId, text: fullPromptTextOf(input) })
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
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
    },
  })

  const startHost = async () => {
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

  const host1 = await startHost()
  const window1 = host1.connect()
  const { id } = await window1.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host1.project,
  })
  await window1.open(id)
  await window1.untilStatus(id, 'ready')
  await window1.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window1.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'turn one question' }],
  })
  await window1.until(
    () =>
      said(window1.entries(id)).includes('turn one question') &&
      window1.summary(id)?.status === 'ready',
  )
  const originalAcpId = window1.thread(id).session.acpSessionId!
  await host1.stop()
  hosts.splice(0)

  // Simulate Claude Code losing the session's transcript file on disk.
  claude.transcripts.delete(originalAcpId)

  const host2 = await startHost()
  const window2 = host2.connect()
  await window2.request('agents.list', undefined)
  await window2.open(id)
  await window2.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'turn two follow-up' }],
  })
  await window2.until(
    () =>
      said(window2.entries(id)).includes('turn two follow-up') &&
      window2.summary(id)?.status === 'ready',
  )

  const resumed = received.at(-1)!
  expect(resumed.sessionId).not.toBe(originalAcpId)
  expect(resumed.text).toContain('<earlier_conversation>')
  expect(resumed.text).toContain('turn one question')
  expect(resumed.text).toContain('reply:turn one question')
  expect(resumed.text.match(/turn two follow-up/g)).toHaveLength(1)
  expect(window2.thread(id).session.config.find((option) => option.id === 'model')?.value).toBe(
    'haiku',
  )
})

it('recovers editing the first turn when it streamed partial output before stopping without a transcript', async () => {
  let heldQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'first partial') {
        query.running()
        heldQuery = query
        query.emit({
          type: 'assistant',
          message: {
            id: 'msg_first_partial',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'partial output before stop' }],
          },
          parent_tool_use_id: null,
          uuid: 'a-first-partial',
          session_id: query.sessionId,
        })
        return
      }
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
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
    content: [{ type: 'text', text: 'first partial' }],
  })
  await vi.waitFor(() => expect(heldQuery).not.toBeNull())
  await window.untilEntry(id, (entry) => entry.kind === 'agent')
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  const first = entryOf(window, id, 'first partial')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first retried cleanly' }],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('first retried cleanly') &&
      window.summary(id)?.status === 'ready',
  )
  expect(said(window.entries(id))).toEqual(['first retried cleanly'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('detaches a stale attached Claude session after a mid-session unknown-session prompt error and carries history on retry', async () => {
  const received: { sessionId: string; text: string }[] = []
  let failOnceWithMissing = true
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      received.push({ sessionId: query.sessionId, text: fullPromptTextOf(input) })
      if (text === 'second turn' && failOnceWithMissing) {
        failOnceWithMissing = false
        claude.transcripts.delete(query.sessionId)
        query.running()
        query.finish({
          subtype: 'error_during_execution',
          is_error: true,
          errors: [`No conversation found with session ID: ${query.sessionId}`],
        })
        return
      }
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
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
    },
  })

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
    content: [{ type: 'text', text: 'first turn' }],
  })
  await window.until(
    () => said(window.entries(id)).includes('first turn') && window.summary(id)?.status === 'ready',
  )
  const originalAcpId = window.thread(id).session.acpSessionId!

  // Second turn hits a mid-session "No conversation found" error while still attached.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'second turn' }],
  })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window.entries(id).some((entry) => entry.kind === 'notice' && entry.severity === 'error'),
  )

  // Sending the follow-up must re-enter attachStored, renew the session, and carry earlier turns.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'third turn' }],
  })
  await window.until(
    () => said(window.entries(id)).includes('third turn') && window.summary(id)?.status === 'ready',
  )
  const recovered = received.at(-1)!
  expect(recovered.sessionId).not.toBe(originalAcpId)
  expect(recovered.text).toContain('<earlier_conversation>')
  expect(recovered.text).toContain('first turn')
  expect(recovered.text).toContain('reply:first turn')
  expect(recovered.text.match(/third turn/g)).toHaveLength(1)
})
