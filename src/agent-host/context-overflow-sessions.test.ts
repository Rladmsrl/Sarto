// End-to-end host tests for context-window overflow (>= 100% usage or provider overflow errors)
// with queued messages across Antigravity (agy) and generic ACP harnesses.

import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { inProcessTransport } from './acp/connection'
import type { ExitInfo } from './agent-process'
import type { AgentLauncher } from './agents'
import { startTestHost, type TestHost } from './testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const WINDOW_SIZE = 1_048_576
const OVERFLOW_USED = 1_062_312
const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface ScriptedPrompt {
  text: string
  client: AgentContext
  sessionId: string
  resolve: (reason: 'end_turn' | 'max_tokens' | 'cancelled') => void
  reject: (error: Error) => void
}

function makeLauncher(app: ReturnType<typeof agent>): AgentLauncher {
  return {
    launch: () => {
      const transport = inProcessTransport(app)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }
}

function createScriptedAgy(options?: { onPrompt?: (text: string, index: number) => Error | null }) {
  const prompts: ScriptedPrompt[] = []
  let active: ScriptedPrompt | null = null
  let cancelled = 0

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: 'agy-overflow-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-ovf-1' }))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      const immediateError = options?.onPrompt?.(text, prompts.length)
      if (immediateError) throw immediateError
      active?.resolve('end_turn')
      const stopReason = await new Promise<'end_turn' | 'max_tokens' | 'cancelled'>(
        (resolve, reject) => {
          const entry: ScriptedPrompt = {
            text,
            client: ctx.client,
            sessionId: ctx.params.sessionId,
            resolve,
            reject,
          }
          active = entry
          prompts.push(entry)
        },
      )
      return { stopReason, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, () => {
      cancelled++
      active?.resolve('cancelled')
      active = null
    })

  return {
    launcher: makeLauncher(app),
    prompts,
    get cancelled() {
      return cancelled
    },
    async sendText(text: string) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      })
    },
    async sendErrorNotice(title: string, description: string) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'notice',
        severity: 'error',
        title,
        description,
      })
    },
    async sendUsage(used: number, size = WINDOW_SIZE) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'usage_update',
        used,
        size,
      })
    },
    finish(reason: 'end_turn' | 'max_tokens' | 'cancelled' = 'end_turn') {
      const cur = active
      active = null
      cur?.resolve(reason)
    },
    fail(error: Error) {
      const cur = active
      active = null
      cur?.reject(error)
    },
  }
}

function createScriptedAcpAgent(options: {
  name: string
  advertisesCompact: boolean
  handler: (
    text: string,
    index: number,
    client: AgentContext,
    sessionId: string,
  ) => Promise<'end_turn' | 'max_tokens' | 'cancelled'>
}) {
  const prompts: string[] = []
  const app = agent({ name: options.name })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { close: {} },
      },
      agentInfo: { name: options.name, version: '1.0.0' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async (ctx) => {
      const sessionId = `${options.name}-s-1`
      if (options.advertisesCompact) {
        queueMicrotask(() => {
          void ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'compact', description: 'Compact conversation context' }],
            } as unknown as SessionUpdate,
          })
        })
      }
      return { sessionId }
    })
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      const index = prompts.length
      prompts.push(text)
      const stopReason = await options.handler(text, index, ctx.client, ctx.params.sessionId)
      return { stopReason, usage: USAGE }
    })

  return { launcher: makeLauncher(app), prompts }
}

async function openSession(agentId: AgentId, launcher: AgentLauncher) {
  const host = await startTestHost({
    fakeAs: [agentId],
    launcher,
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId,
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return { host, window, id }
}

const notices = (entries: ThreadEntry[]) =>
  entries.filter(
    (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
  )

const users = (entries: ThreadEntry[]) =>
  entries.filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user')

describe('context-window overflow recovery and queue handling', () => {
  it('auto-compacts once on Antigravity when context exceeds 100% and drains a queued message cleanly', async () => {
    const agy = createScriptedAgy()
    const { window, id } = await openSession('antigravity', agy.launcher)

    // Turn 1 starts streaming and pushes reported usage past 100%.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Analyze the entire repository' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.sendText('Working through all modules...')
    await agy.sendUsage(OVERFLOW_USED, WINDOW_SIZE)

    // User queues a follow-up message while Turn 1 is actively running.
    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Now summarize the top 3 issues' }],
    })
    expect(queued.itemId).not.toBeNull()
    await window.until(() => window.thread(id).session.queue.length === 1)

    // Turn 1 finishes at >100% context -> host runs /compact before draining the queued follow-up.
    agy.finish('end_turn')
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    expect(agy.prompts[1]!.text).toBe('/compact')
    expect(window.thread(id).session.queue).toHaveLength(1)

    // /compact completes -> compaction divider appears and queued follow-up drains automatically.
    await agy.sendUsage(42_000, WINDOW_SIZE)
    agy.finish('end_turn')

    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    expect(agy.prompts[2]!.text).toContain('Now summarize the top 3 issues')
    await window.until(() => window.thread(id).session.queue.length === 0)
    expect(window.entries(id).filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    await agy.sendText('Here are the top 3 issues.')
    await agy.sendUsage(55_000, WINDOW_SIZE)
    agy.finish('end_turn')
    await window.untilStatus(id, 'ready')

    expect(window.thread(id).session.queuePaused).toBe(false)
    expect(notices(window.entries(id))).toEqual([])
  })

  it('auto-compacts once and replays after an Antigravity context-overflow error notice', async () => {
    const agy = createScriptedAgy()
    const { window, id } = await openSession('antigravity', agy.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Inspect full git history' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.sendErrorNotice(
      'Context window exceeded',
      'The input token count (1062312) exceeds the maximum number of tokens allowed (1048576).',
    )
    agy.finish('end_turn')

    // Host recognizes the overflow notice, updates it to compacting, and runs /compact once.
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    expect(agy.prompts[1]!.text).toBe('/compact')
    await agy.sendUsage(32_000, WINDOW_SIZE)
    agy.finish('end_turn')

    // Replays original prompt without duplicating user entries.
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    expect(agy.prompts[2]!.text).toContain('Inspect full git history')
    await agy.sendText('Done inspecting git history.')
    await agy.sendUsage(48_000, WINDOW_SIZE)
    agy.finish('end_turn')
    await window.untilStatus(id, 'ready')

    expect(users(window.entries(id))).toHaveLength(1)
    expect(window.entries(id).filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
    expect(window.thread(id).session.error).toBeNull()
  })

  it('pauses queued messages cleanly with an actionable notice when the agent does not support /compact', async () => {
    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const acp = createScriptedAcpAgent({
      name: 'NoCompact Agent',
      advertisesCompact: false,
      handler: async (_text, index, client, sessionId) => {
        if (index === 0) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Finished initial pass.' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 210_000,
              size: 200_000,
            } as SessionUpdate,
          })
          await firstTurnDone
        }
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'First prompt' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(1))

    // Queue a second prompt while the first turn is still running.
    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Second prompt that must not loop' }],
    })
    expect(queued.itemId).not.toBeNull()

    releaseFirst()
    await window.untilStatus(id, 'ready')
    await window.until(
      () =>
        window.thread(id).session.queuePaused === true &&
        notices(window.entries(id)).some((entry) => entry.severity === 'error'),
    )

    // Second prompt was never sent into the full context window; it is preserved paused.
    expect(acp.prompts).toHaveLength(1)
    expect(window.thread(id).session.queue).toHaveLength(1)
    expect(window.thread(id).session.queuePaused).toBe(true)
    const errorNotices = notices(window.entries(id)).filter((entry) => entry.severity === 'error')
    expect(errorNotices).toHaveLength(1)
    expect(errorNotices[0]!.title).toBe('Context window is full')
    expect(errorNotices[0]!.description).toContain('cannot compact it automatically')
  })

  it('auto-compacts once and replays a zero-output prompt after a provider context-overflow error without duplicating user entries', async () => {
    let followUpAttempts = 0
    const acp = createScriptedAcpAgent({
      name: 'Compactable Agent',
      advertisesCompact: true,
      handler: async (text, _index, client, sessionId) => {
        if (text === '/compact') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 25_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        if (text.includes('Build the feature')) {
          followUpAttempts++
          if (followUpAttempts === 1) {
            throw new RequestError(-32603, 'Prompt is too long', {
              codexErrorInfo: 'contextWindowExceeded',
            })
          }
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Feature built after compaction.' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 45_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Initial reply.' },
          } as SessionUpdate,
        })
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)
    await window.until(() =>
      window.thread(id).session.commands.some((command) => command.name === 'compact'),
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Warm up session' }],
    })
    await window.untilStatus(id, 'ready')

    // Turn 2 fails with contextWindowExceeded -> auto-compacts once -> replays Turn 2 cleanly.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Build the feature' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(4))
    await window.untilStatus(id, 'ready')

    expect(acp.prompts[1]).toContain('Build the feature')
    expect(acp.prompts[2]).toBe('/compact')
    expect(acp.prompts[3]).toContain('Build the feature')
    // User entry must NOT be duplicated on replay.
    expect(users(window.entries(id))).toHaveLength(2)
    expect(window.thread(id).session.error).toBeNull()
    expect(notices(window.entries(id))).toEqual([])
  })

  it('stops after one auto-compact attempt when compaction still leaves context >= 100% or fails on max_tokens', async () => {
    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const acp = createScriptedAcpAgent({
      name: 'Stubborn Overflow Agent',
      advertisesCompact: true,
      handler: async (text, index, client, sessionId) => {
        if (index === 0) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Truncated output...' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 205_000,
              size: 200_000,
            } as SessionUpdate,
          })
          await firstTurnDone
          return 'max_tokens'
        }
        if (text === '/compact') {
          // Compaction finishes but context stays >= 100%.
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 201_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)
    await window.until(() =>
      window.thread(id).session.commands.some((command) => command.name === 'compact'),
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Generate massive report' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(1))

    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Queued follow-up' }],
    })
    expect(queued.itemId).not.toBeNull()

    releaseFirst()
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(2))
    await window.untilStatus(id, 'ready')

    // Tried /compact exactly once, detected it did not free room, paused queue, and surfaced notice.
    expect(acp.prompts[1]).toBe('/compact')
    expect(acp.prompts).toHaveLength(2)
    expect(window.thread(id).session.queue).toHaveLength(1)
    expect(window.thread(id).session.queuePaused).toBe(true)
    const errorNotices = notices(window.entries(id)).filter((entry) => entry.severity === 'error')
    expect(errorNotices).toHaveLength(1)
    expect(errorNotices[0]!.title).toBe('Context window is full')
    expect(errorNotices[0]!.description).toContain('automatic compaction did not free enough room')
  })

  it('releases replayed attachments after successful auto-compact, gives back draft+attachments when /compact emits output yet stays full, and releases attachments if closed mid-compact', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer

    // Case A: /compact succeeds -> replayed turn resends image and releases AttachmentStore record on completion.
    let caseAAttempts = 0
    const acpSuccess = createScriptedAcpAgent({
      name: 'Replay Attachment Success Agent',
      advertisesCompact: true,
      handler: async (text, _index, client, sessionId) => {
        if (text === '/compact') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 20_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        caseAAttempts++
        if (caseAAttempts === 1) {
          throw new RequestError(-32603, 'Context window exceeded', {
            codexErrorInfo: 'contextWindowExceeded',
          })
        }
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Reviewed attached screenshot.' },
          } as SessionUpdate,
        })
        return 'end_turn'
      },
    })
    const { window: winA, id: idA } = await openSession('opencode', acpSuccess.launcher)
    await winA.until(() => winA.thread(idA).session.commands.some((c) => c.name === 'compact'))
    const attA = await winA.request('attachments.add', {
      source: { bytes: pngBytes, mimeType: 'image/png', name: 'screen-a.png' },
      thumb: null,
    })
    expect(await winA.request('attachments.held', { ids: [attA.id] })).toEqual([attA.id])

    await winA.request('sessions.queue', {
      sessionId: idA,
      content: [
        { type: 'text', text: 'Inspect screenshot A' },
        { type: 'ref', ref: { kind: 'attachment', attachment: attA } },
      ],
    })
    await vi.waitFor(() => expect(acpSuccess.prompts).toHaveLength(3))
    await winA.untilStatus(idA, 'ready')
    await vi.waitFor(async () => {
      expect(await winA.request('attachments.held', { ids: [attA.id] })).toEqual([])
    })

    // Case B: /compact emits an agent summary message AFTER replay.entryId yet leaves context >= 100% ->
    // original draft + held attachment are still returned via takeReturned!
    const acpStillFull = createScriptedAcpAgent({
      name: 'Replay Attachment GiveBack Agent',
      advertisesCompact: true,
      handler: async (text, _index, client, sessionId) => {
        if (text === '/compact') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Compaction ran, but transcript is still huge.' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 205_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        throw new RequestError(-32603, 'Context window exceeded', {
          codexErrorInfo: 'contextWindowExceeded',
        })
      },
    })
    const { window: winB, id: idB } = await openSession('opencode', acpStillFull.launcher)
    await winB.until(() => winB.thread(idB).session.commands.some((c) => c.name === 'compact'))
    const attB = await winB.request('attachments.add', {
      source: { bytes: pngBytes, mimeType: 'image/png', name: 'screen-b.png' },
      thumb: null,
    })
    await winB.request('sessions.queue', {
      sessionId: idB,
      content: [
        { type: 'text', text: 'Inspect screenshot B' },
        { type: 'ref', ref: { kind: 'attachment', attachment: attB } },
      ],
    })
    await vi.waitFor(() => expect(acpStillFull.prompts).toHaveLength(2))
    await winB.untilStatus(idB, 'ready')
    const returnedB = await winB.request('sessions.takeReturned', { sessionId: idB })
    expect(returnedB).toHaveLength(1)
    expect(returnedB[0]!.content).toEqual([
      { type: 'text', text: 'Inspect screenshot B' },
      { type: 'ref', ref: { kind: 'attachment', attachment: attB } },
    ])
    expect(await winB.request('attachments.held', { ids: [attB.id] })).toEqual([attB.id])

    // Case C: session is closed while /compact is still in flight -> unconsumed replay's attachment is released.
    let holdCompact!: () => void
    const acpClosing = createScriptedAcpAgent({
      name: 'Replay Attachment Close Agent',
      advertisesCompact: true,
      handler: async (text) => {
        if (text === '/compact') {
          await new Promise<void>((resolve) => {
            holdCompact = resolve
          })
          return 'cancelled'
        }
        throw new RequestError(-32603, 'Context window exceeded', {
          codexErrorInfo: 'contextWindowExceeded',
        })
      },
    })
    const { window: winC, id: idC } = await openSession('opencode', acpClosing.launcher)
    await winC.until(() => winC.thread(idC).session.commands.some((c) => c.name === 'compact'))
    const attC = await winC.request('attachments.add', {
      source: { bytes: pngBytes, mimeType: 'image/png', name: 'screen-c.png' },
      thumb: null,
    })
    await winC.request('sessions.queue', {
      sessionId: idC,
      content: [
        { type: 'text', text: 'Inspect screenshot C' },
        { type: 'ref', ref: { kind: 'attachment', attachment: attC } },
      ],
    })
    await vi.waitFor(() => {
      expect(acpClosing.prompts).toHaveLength(2)
      expect(acpClosing.prompts[0]).toContain('Inspect screenshot C')
      expect(acpClosing.prompts[1]).toBe('/compact')
    })
    const closing = winC.request('sessions.close', { sessionId: idC })
    holdCompact()
    await closing
    await vi.waitFor(async () => {
      expect(await winC.request('attachments.held', { ids: [attC.id] })).toEqual([])
    })
  })

  it('recovers from context overflow when sendFromTool steers into a running Antigravity turn', async () => {
    let steerCompactAttempted = false
    const agy = createScriptedAgy({
      onPrompt: (text) => {
        if (text.includes('Child report payload') && !steerCompactAttempted) {
          return new RequestError(-32603, 'Context window exceeded', {
            codexErrorInfo: 'contextWindowExceeded',
          })
        }
        if (text === '/compact') steerCompactAttempted = true
        return null
      },
    })
    const { host, window, id } = await openSession('antigravity', agy.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Parent coordination work' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.sendText('Waiting for child results...')

    // Inter-session sendFromTool hits context overflow during steer -> triggers steered /compact and queues message!
    const delivery = await host.host.sessions.sendFromTool(
      id,
      'Child report payload',
      { sessionId: 'child-1', title: 'Worker' },
      true,
    )
    expect(delivery.delivered).toBe('queued')
    await vi.waitFor(() => expect(agy.prompts.map((p) => p.text)).toContain('/compact'))

    // /compact reports reduced usage and ends -> queued inter-session message is delivered automatically!
    await agy.sendUsage(30_000, WINDOW_SIZE)
    agy.finish('end_turn')
    await vi.waitFor(() =>
      expect(agy.prompts.some((p) => p.text.includes('Child report payload'))).toBe(true),
    )
    agy.finish('end_turn')
    await window.untilStatus(id, 'ready')
  })
})
