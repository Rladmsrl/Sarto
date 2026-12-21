import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { AcpConnection, inProcessTransport } from './connection'
import { hiddenRemoval, promptsHidden, removesHiddenSessions } from './hidden-sessions'

const both = { closeSession: true, deleteSession: true }

describe('hidden session removal', () => {
  it("deletes Junie's hidden sessions only on the build that was checked", () => {
    expect(hiddenRemoval('junie', both, '26.10.27 (3893.5)')).toBe('delete')
    expect(hiddenRemoval('junie', both, '26.11.13 (4020.10)')).toBeNull()
    expect(hiddenRemoval('junie', both, null)).toBeNull()
    expect(
      hiddenRemoval('junie', { ...both, deleteSession: false }, '26.10.27 (3893.5)'),
    ).toBeNull()
  })

  it('opens none for an agent whose removal was not checked', () => {
    expect(hiddenRemoval('gemini', both, '0.40.0')).toBeNull()
  })

  it("closes agy's hidden sessions from 1.5.9 on, and never lets them be prompted", () => {
    expect(hiddenRemoval('antigravity', both, '1.5.9')).toBe('close-unprompted')
    expect(hiddenRemoval('antigravity', both, '1.6.0')).toBe('close-unprompted')
    expect(hiddenRemoval('antigravity', both, '1.4.3')).toBeNull()
    expect(hiddenRemoval('antigravity', both, null)).toBeNull()
    expect(hiddenRemoval('antigravity', { ...both, closeSession: false }, '1.5.9')).toBeNull()
    expect(promptsHidden('close-unprompted')).toBe(false)
    expect(promptsHidden('delete')).toBe(true)
    expect(promptsHidden(null)).toBe(false)
  })
})

describe('Devin unprompted hidden-session probing', () => {
  it('enables delete-unprompted removal only when deleteSession is advertised while keeping prompted hidden sessions off', () => {
    expect(promptsHidden('delete-unprompted')).toBe(false)
    expect(removesHiddenSessions('devin')).toBe(false)

    expect(hiddenRemoval('devin', { closeSession: true, deleteSession: true }, '3000.17.21')).toBe(
      'delete-unprompted',
    )
    expect(hiddenRemoval('devin~work', { closeSession: false, deleteSession: true }, null)).toBe(
      'delete-unprompted',
    )

    // Devin's session/close keeps rows in sessions.db, so close-only must never enable hidden probes.
    expect(
      hiddenRemoval('devin', { closeSession: true, deleteSession: false }, '3000.17.21'),
    ).toBeNull()
    expect(hiddenRemoval('devin', { closeSession: false, deleteSession: false }, null)).toBeNull()
  })

  it('probes Devin models via session/new, rejects prompting the hidden session, and cleans up via session/delete', async () => {
    const deletedSessions: string[] = []
    const closedSessions: string[] = []
    let seq = 0

    const app = agent({ name: 'affogato' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.17.21' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            list: {},
            delete: {},
            close: {},
          },
        },
        authMethods: [{ id: 'devin-browser', name: 'Log in with browser' }],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `devin-probe-${++seq}`,
        configOptions: [
          {
            type: 'select' as const,
            id: 'mode',
            name: 'Session Mode',
            category: 'mode' as const,
            currentValue: 'accept-edits',
            options: [{ value: 'accept-edits', name: 'Code' }],
          },
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'swe-2-1-max',
            options: [
              { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
              { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.delete, (ctx) => {
        deletedSessions.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.82')
      expect(init.version).toBe('3000.17.21')
      expect(init.capabilities.deleteSession).toBe(true)
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      const hidden = await connection.newSession('/tmp/reports', { hidden: 'options' })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ])
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)

      await connection.removeHidden(hidden.sessionId, () => {})
      expect(deletedSessions).toEqual([hidden.sessionId])
      expect(closedSessions).toEqual([])
    } finally {
      connection.close()
    }
  })

  it('keeps unpromptedSessions disabled when an older Devin CLI does not advertise sessionCapabilities.delete', async () => {
    const app = agent({ name: 'affogato' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.13.4' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, close: {} },
      },
      authMethods: [],
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      expect(connection.unpromptedSessions).toBe(false)
      expect(connection.hiddenSessions).toBe(false)
    } finally {
      connection.close()
    }
  })
})
