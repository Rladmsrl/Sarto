// Tests for CodeBuddy hidden option probing, legacy SessionModelState fallback, and initial
// runtime model synchronization over ACP v1.

import { agent, methods, type AnyMessage } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { AcpConnection, inProcessTransport, type AcpTransport } from './connection'
import { CODEBUDDY_NO_PERSIST_FLAG, hiddenRemoval, removesHiddenSessions } from './hidden-sessions'

function rawJsonRpcTransport(
  onRequest: (method: string, params: Record<string, unknown>) => unknown,
): AcpTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const writer = toClient.writable.getWriter()

  void (async () => {
    const reader = toAgent.readable.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value || typeof value !== 'object' || !('method' in value) || !('id' in value)) {
          continue
        }
        const req = value as {
          id: string | number
          method: string
          params?: Record<string, unknown>
        }
        try {
          const result = await onRequest(req.method, req.params ?? {})
          await writer.write({ jsonrpc: '2.0', id: req.id, result } as AnyMessage)
        } catch (err) {
          const errorObj =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code: number; message: string })
              : { code: -32603, message: err instanceof Error ? err.message : String(err) }
          await writer.write({ jsonrpc: '2.0', id: req.id, error: errorObj } as AnyMessage)
        }
      }
    } finally {
      await writer.close().catch(() => {})
    }
  })()

  return {
    stream: {
      readable: toClient.readable,
      writable: toAgent.writable,
    },
    close: () => {
      void toAgent.writable.abort().catch(() => {})
      void toClient.writable.abort().catch(() => {})
    },
  }
}

describe('CodeBuddy unprompted model probing and hidden removal', () => {
  it('enables close-unprompted removal only when closeSession and --no-session-persistence are advertised', () => {
    expect(removesHiddenSessions('codebuddy')).toBe(false)

    const advertisedMeta = { 'dev.sarto/session-flag': CODEBUDDY_NO_PERSIST_FLAG }
    expect(
      hiddenRemoval(
        'codebuddy',
        { closeSession: true, deleteSession: false },
        null,
        advertisedMeta,
      ),
    ).toBe('close-unprompted')
    expect(
      hiddenRemoval(
        'codebuddy~work',
        { closeSession: true, deleteSession: false },
        '2.191.1',
        advertisedMeta,
      ),
    ).toBe('close-unprompted')

    // Without the router-verified --no-session-persistence flag or closeSession, refuse hidden probes.
    expect(
      hiddenRemoval('codebuddy', { closeSession: true, deleteSession: false }, null),
    ).toBeNull()
    expect(
      hiddenRemoval('codebuddy', { closeSession: true, deleteSession: false }, null, {
        'dev.sarto/session-flag': '--other-flag',
      }),
    ).toBeNull()
    expect(
      hiddenRemoval(
        'codebuddy',
        { closeSession: false, deleteSession: false },
        null,
        advertisedMeta,
      ),
    ).toBeNull()
  })

  it('sends dev.sarto/session-flag on hidden probes, keeps normal sessions persistent, and falls back to response.models when model options are empty', async () => {
    const newSessionMetas: Array<Record<string, unknown> | undefined> = []
    const closedSessions: string[] = []
    let seq = 0

    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {} },
          },
          authMethods: [{ id: 'external', name: 'Login with Google/Github' }],
          _meta: { 'dev.sarto/session-flag': CODEBUDDY_NO_PERSIST_FLAG },
        }
      }
      if (method === 'session/new') {
        newSessionMetas.push(params._meta as Record<string, unknown> | undefined)
        const id = `cb-probe-${++seq}`
        if (seq === 1) {
          return {
            sessionId: id,
            configOptions: [
              {
                type: 'select',
                id: 'mode',
                name: 'Permission Mode',
                category: 'mode',
                currentValue: 'default',
                options: [{ value: 'default', name: 'Always Ask' }],
              },
              {
                type: 'select',
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'default-model',
                options: [
                  { value: 'default-model', name: 'Auto' },
                  { value: 'fast-model', name: 'Fast' },
                ],
              },
            ],
          }
        }
        return {
          sessionId: id,
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'balanced-model',
            availableModels: [
              { modelId: 'balanced-model', name: 'Balanced' },
              { modelId: 'deep-model', name: 'Deep' },
            ],
          },
        }
      }
      if (method === 'session/close') {
        closedSessions.push(String(params.sessionId))
        return {}
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const connection = AcpConnection.connect(transport, {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.80')
      expect(init.version).toBeNull()
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      const hidden = await connection.newSession('/tmp/reports', { hidden: 'options' })
      expect(newSessionMetas[0]).toEqual({ 'dev.sarto/session-flag': true })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'default-model', name: 'Auto' },
        { value: 'fast-model', name: 'Fast' },
      ])
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)
      await connection.removeHidden(hidden.sessionId, () => {})
      expect(closedSessions).toEqual([hidden.sessionId])

      const regular = await connection.newSession('/repo')
      expect(newSessionMetas[1]).toBeUndefined()
      expect(regular.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'balanced-model', name: 'Balanced' },
        { value: 'deep-model', name: 'Deep' },
      ])
    } finally {
      connection.close()
    }
  })

  it('keeps unpromptedSessions disabled when session-router does not advertise --no-session-persistence', async () => {
    const app = agent({ name: 'codebuddy-legacy' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.80')
      expect(connection.unpromptedSessions).toBe(false)
      expect(connection.hiddenSessions).toBe(false)
    } finally {
      connection.close()
    }
  })
})

describe('CodeBuddy initial runtime model sync', () => {
  it('explicitly syncs CodeBuddy reported currentModelId once before prompt on new, load, resume, and fork sessions', async () => {
    const events: string[] = []
    const runtimeModels = new Map<string, string>()
    const resolvedModels: Array<{ sessionId: string; model: string }> = []
    let seq = 0

    const modelConfig = (value: string) => [
      {
        type: 'select' as const,
        id: 'mode',
        name: 'Permission Mode',
        category: 'mode' as const,
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Always Ask' },
          { value: 'acceptEdits', name: 'Accept Edits' },
        ],
      },
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: value,
        options: [
          { value: 'hy4std', name: 'Hy4' },
          { value: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
        ],
      },
    ]

    const app = agent({ name: 'codebuddy-hy4' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {} },
        },
      }))
      .onRequest(methods.agent.session.new, () => {
        const sessionId = `cb-new-${++seq}`
        runtimeModels.delete(sessionId)
        return { sessionId, configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.load, (ctx) => {
        runtimeModels.delete(ctx.params.sessionId)
        return { configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        runtimeModels.delete(ctx.params.sessionId)
        return { configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.fork, () => {
        const sessionId = `cb-fork-${++seq}`
        runtimeModels.delete(sessionId)
        return { sessionId, configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        events.push(
          `set:${ctx.params.sessionId}:${ctx.params.configId}=${String(ctx.params.value)}`,
        )
        if (ctx.params.configId === 'model') {
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
        }
        return { configOptions: modelConfig(runtimeModels.get(ctx.params.sessionId) ?? 'hy4std') }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        const sid = ctx.params.sessionId
        const resolved = runtimeModels.get(sid) ?? 'hy4flash-free'
        events.push(`prompt:${sid}:${resolved}`)
        resolvedModels.push({ sessionId: sid, model: resolved })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy~work',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')

      // 1. New session syncs once on first prompt, never repeats on second.
      const created = await connection.newSession('/repo')
      expect(events).toEqual([])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'first turn' }])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'second turn' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 2. Reloaded via session/load re-syncs once before its resumed prompt.
      events.length = 0
      await connection.loadSession(created.sessionId, '/repo')
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after load' }])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after load 2' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 3. Reattached via session/resume re-syncs once before its resumed prompt.
      events.length = 0
      await connection.resumeSession(created.sessionId, '/repo')
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after resume' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 4. Forked session syncs once before its first prompt.
      events.length = 0
      const forked = await connection.forkSession(created.sessionId, '/repo')
      await connection.prompt(forked.sessionId, [{ type: 'text', text: 'after fork' }])
      expect(events).toEqual([
        `set:${forked.sessionId}:model=hy4std`,
        `prompt:${forked.sessionId}:hy4std`,
      ])

      // 5. Explicit model switch before first prompt avoids redundant initial model sync.
      events.length = 0
      const switched = await connection.newSession('/repo')
      await connection.setConfigOption(switched.sessionId, 'mode', 'acceptEdits')
      await connection.setConfigOption(switched.sessionId, 'model', 'glm-5.3-flash')
      await connection.prompt(switched.sessionId, [{ type: 'text', text: 'after switch' }])
      expect(events).toEqual([
        `set:${switched.sessionId}:mode=acceptEdits`,
        `set:${switched.sessionId}:model=glm-5.3-flash`,
        `prompt:${switched.sessionId}:glm-5.3-flash`,
      ])

      expect(resolvedModels.every((entry) => entry.model !== 'hy4flash-free')).toBe(true)
    } finally {
      connection.close()
    }
  })

  it('pins CodeBuddy initial model before model-dependent options such as context_window', async () => {
    const calls: string[] = []
    let runtimeModel: string | null = null

    const configOptions = (windowSize = '300000') => [
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: runtimeModel ?? 'hy4std',
        options: [{ value: 'hy4std', name: 'Hy4' }],
      },
      {
        type: 'select' as const,
        id: 'context_window',
        name: 'Context',
        category: 'context_window',
        currentValue: windowSize,
        options: [
          { value: '300000', name: '300K' },
          { value: '1000000', name: '1M' },
        ],
      },
    ]

    const app = agent({ name: 'codebuddy-cw-order' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'cb-cw-1',
        configOptions: configOptions(),
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        calls.push(`${ctx.params.configId}=${String(ctx.params.value)}`)
        if (ctx.params.configId === 'model') runtimeModel = String(ctx.params.value)
        if (ctx.params.configId === 'context_window') {
          expect(runtimeModel).toBe('hy4std')
          return { configOptions: configOptions(String(ctx.params.value)) }
        }
        return { configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.prompt, () => {
        calls.push(`prompt:${runtimeModel ?? 'hy4flash-free'}`)
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      const opened = await connection.newSession('/repo')
      await connection.setConfigOption(opened.sessionId, 'context_window', '1000000')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      expect(calls).toEqual(['model=hy4std', 'context_window=1000000', 'prompt:hy4std'])
    } finally {
      connection.close()
    }
  })

  it('syncs CodeBuddy initial model via legacy session/set_model when models arrive via SessionModelState', async () => {
    const calls: string[] = []
    let runtimeModel: string | null = null

    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
        }
      }
      if (method === 'session/new') {
        runtimeModel = null
        return {
          sessionId: 'cb-legacy-1',
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4' },
              { modelId: 'hy4flash-free', name: 'Hy4 Flash' },
            ],
          },
        }
      }
      if (method === 'session/load') {
        runtimeModel = null
        return {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'hy4std',
            availableModels: [{ modelId: 'hy4std', name: 'Hy4' }],
          },
        }
      }
      if (method === 'session/set_model') {
        runtimeModel = String(params.modelId)
        calls.push(`set_model:${String(params.sessionId)}:${runtimeModel}`)
        return { modelId: runtimeModel }
      }
      if (method === 'session/prompt') {
        calls.push(`prompt:${String(params.sessionId)}:${runtimeModel ?? 'hy4flash-free'}`)
        return { stopReason: 'end_turn' }
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const connection = AcpConnection.connect(transport, {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      const opened = await connection.newSession('/repo')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
      await connection.loadSession(opened.sessionId, '/repo')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'reloaded' }])
      expect(calls).toEqual([
        'set_model:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
        'set_model:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
      ])
    } finally {
      connection.close()
    }
  })

  it('aborts prompt before sending session/prompt when cancelled during CodeBuddy model sync and leaves non-CodeBuddy agents untouched', async () => {
    let enteredSync!: () => void
    let releaseSync!: () => void
    const syncStarted = new Promise<void>((resolve) => {
      enteredSync = resolve
    })
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    const codebuddyPrompts: string[] = []

    const cbApp = agent({ name: 'codebuddy-cancel-sync' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'cb-cancel-1',
        configOptions: [
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'hy4std',
            options: [{ value: 'hy4std', name: 'Hy4' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, async () => {
        enteredSync()
        await syncGate
        return { configOptions: [] }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        codebuddyPrompts.push(ctx.params.sessionId)
        return { stopReason: 'end_turn' as const }
      })

    const cbConn = AcpConnection.connect(inProcessTransport(cbApp), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await cbConn.initialize('0.1.82')
      const opened = await cbConn.newSession('/repo')
      const prompting = cbConn.prompt(opened.sessionId, [{ type: 'text', text: 'cancel me' }])
      await syncStarted
      await cbConn.cancel(opened.sessionId)
      const outcome = await prompting
      expect(outcome.stopReason).toBe('cancelled')
      expect(codebuddyPrompts).toEqual([])
      releaseSync()
    } finally {
      releaseSync()
      cbConn.close()
    }

    // Non-CodeBuddy ACP agents must not receive an unsolicited set_config_option before prompt.
    const otherSetCalls: string[] = []
    const otherApp = agent({ name: 'goose-acp' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'goose-s1',
        configOptions: [
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'hy4std',
            options: [{ value: 'hy4std', name: 'Hy4' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        otherSetCalls.push(`${ctx.params.configId}=${String(ctx.params.value)}`)
        return { configOptions: [] }
      })
      .onRequest(methods.agent.session.prompt, () => ({ stopReason: 'end_turn' as const }))

    const otherConn = AcpConnection.connect(inProcessTransport(otherApp), {
      agentId: 'goose',
      name: 'Goose',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await otherConn.initialize('0.1.82')
      const opened = await otherConn.newSession('/repo')
      await otherConn.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      expect(otherSetCalls).toEqual([])
    } finally {
      otherConn.close()
    }
  })
})
