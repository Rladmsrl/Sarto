// OMP formDialog & askDialog elicitation bridging tests over ACP v1.

import {
  agent,
  methods,
  type AgentContext,
  type CreateElicitationResponse,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadFromSnapshot,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import type {
  ConnectionHooks,
  PermissionAnswer,
  PermissionRequest,
  SessionTarget,
} from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport } from './connection'
import { ompAskContent, parseOmpAskForm } from './omp-elicitation'

function makeTarget(
  sessionId: string,
  config: ConfigOption[],
  onPermission: (req: PermissionRequest) => Promise<PermissionAnswer>,
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: `sarto-${sessionId}`,
      agentId: 'omp',
      projectPath: '/workspace/app',
      acpSessionId: sessionId,
      status: 'running',
      title: null,
      config,
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  let seq = 0
  const asked: PermissionRequest[] = []
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (req) => {
      asked.push(req)
      target.apply(req.output)
      return onPermission(req)
    },
    send: () => {},
    startMode: () => null,
  }
  return { target, asked }
}

function connectOmp(
  opts: {
    onAuthenticate?: (ctx: {
      requestId: string | number | null
      client: AgentContext
    }) => Promise<Record<string, unknown>>
  } = {},
) {
  const ignored: { sessionId: string | null; reason: string }[] = []
  const logs: { level: string; message: string }[] = []
  let initCapabilities: unknown = null
  let agentCtx: AgentContext | null = null
  let next = 0

  const app = agent({ name: 'omp-test' })
    .onRequest(methods.agent.initialize, (ctx) => {
      initCapabilities = ctx.params.clientCapabilities
      return {
        protocolVersion: 1,
        agentInfo: { name: 'omp', version: '19.5.0' },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      }
    })
    .onRequest(methods.agent.session.new, (ctx) => {
      agentCtx = ctx.client
      return { sessionId: `omp-${++next}`, configOptions: [] }
    })
    .onRequest(methods.agent.authenticate, async (ctx) => {
      if (opts.onAuthenticate) {
        return opts.onAuthenticate({ requestId: ctx.requestId, client: ctx.client })
      }
      return {}
    })

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: (sessionId, reason) => ignored.push({ sessionId, reason }),
    log: (level, message) => logs.push({ level, message }),
  }

  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'omp',
    name: 'OMP',
  })

  return {
    connection,
    ignored,
    logs,
    clientCapabilities: () => initCapabilities,
    sendElicitation: (params: Record<string, unknown>) =>
      agentCtx!.request(methods.client.elicitation.create, params as never),
  }
}

describe('OMP formDialog elicitations over ACP v1', () => {
  it('parses OMP formDialog question schemas (named choices, __other collisions, booldeck, text) and defers rich forms', () => {
    const parsed = parseOmpAskForm(
      {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            title: 'Deploy target',
            oneOf: [
              { const: 'staging', title: 'Staging' },
              { const: 'prod', title: 'Production' },
            ],
            default: 'staging',
          },
          target__other_: {
            type: 'string',
            title: 'Deploy target — Other',
            description: 'Your own answer instead',
          },
          target__other: {
            type: 'string',
            title: 'Additional rollout tag',
          },
          checks: {
            type: 'array',
            title: 'Checks',
            items: {
              anyOf: [
                { const: 'lint', title: 'Lint' },
                { const: 'e2e', title: 'E2E' },
              ],
            },
            default: ['lint'],
          },
          checks__other: {
            type: 'string',
            title: 'Checks — Other',
            description: 'Another answer, added to those checked',
          },
          fix_n_plus_one: {
            type: 'boolean',
            title: 'Fix N+1 query?',
            description: '12 queries per page.',
          },
          ship_today: {
            type: 'boolean',
            title: 'Ship today?',
          },
        },
      },
      'Fill in the form',
    )

    expect(parsed?.questions).toEqual([
      {
        header: '',
        question: 'Deploy target',
        multiSelect: false,
        options: [{ label: 'Staging' }, { label: 'Production' }],
        allowsText: true,
        secret: false,
      },
      {
        header: '',
        question: 'Additional rollout tag',
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      },
      {
        header: '',
        question: 'Checks',
        multiSelect: true,
        options: [{ label: 'Lint' }, { label: 'E2E' }],
        allowsText: true,
        secret: false,
      },
      {
        header: '',
        question: 'Fix N+1 query? — 12 queries per page.',
        multiSelect: false,
        options: [{ label: 'Yes' }, { label: 'No' }],
        allowsText: false,
        secret: false,
      },
      {
        header: '',
        question: 'Ship today?',
        multiSelect: false,
        options: [{ label: 'Yes' }, { label: 'No' }],
        allowsText: false,
        secret: false,
      },
    ])

    // Skipping ship_today omits it from content (matching OMP booldeck skip semantics).
    expect(
      ompAskContent(parsed!, [
        { question: 0, choices: [], text: 'canary' },
        { question: 1, choices: [], text: 'v2' },
        { question: 2, choices: [0, 1], text: 'smoke' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      target__other_: 'canary',
      target__other: 'v2',
      checks: ['lint', 'e2e'],
      checks__other: 'smoke',
      fix_n_plus_one: true,
    })

    // Forms with numeric/format constraints return null so askOmpInCard uses ElicitationCard.
    expect(
      parseOmpAskForm({
        type: 'object',
        properties: {
          replicas: { type: 'number', title: 'Replicas', minimum: 1, maximum: 5 },
        },
        required: ['replicas'],
      }),
    ).toBeNull()
    expect(
      parseOmpAskForm({
        type: 'object',
        properties: {
          release_date: { type: 'string', title: 'Release date', format: 'date' },
        },
      }),
    ).toBeNull()
  })

  it('bridges OMP formDialog Ask elicitations (QuestionCard + ElicitationCard), errors on unrenderable schemas, and preserves sign-in URL boundaries', async () => {
    const signInAnswers: CreateElicitationResponse[] = []
    const omp = connectOmp({
      onAuthenticate: async ({ requestId, client }) => {
        signInAnswers.push(
          await client.request(methods.client.elicitation.create, {
            mode: 'url',
            requestId: requestId ?? 'missing',
            elicitationId: 'el-auth-1',
            message: 'Sign in to continue.',
            url: 'https://auth.example.test/device',
          }),
        )
        return {}
      },
    })
    await omp.connection.initialize('0.1.0')
    expect(omp.clientCapabilities()).toMatchObject({
      elicitation: { form: {}, url: {} },
    })

    const opened = await omp.connection.newSession('/workspace/app')
    let nextAnswer: PermissionAnswer = { answers: [] }
    const seen = makeTarget(opened.sessionId, opened.config, async () => nextAnswer)
    omp.connection.register(opened.sessionId, seen.target)

    // 1. Named formDialog choice + __other renders in QuestionCard and accepts custom "Other" text.
    nextAnswer = { answers: [{ question: 0, choices: [], text: 'DuckDB' }] }
    const choiceRes = await omp.sendElicitation({
      sessionId: opened.sessionId,
      mode: 'form',
      message: 'Sessions live in memory and are lost on restart.',
      requestedSchema: {
        type: 'object',
        properties: {
          store: {
            type: 'string',
            title: 'Session store',
            oneOf: [
              { const: 'sqlite', title: 'SQLite' },
              { const: 'redis', title: 'Redis' },
            ],
            default: 'sqlite',
          },
          store__other: {
            type: 'string',
            title: 'Session store — Other',
            description: 'Your own answer instead',
          },
        },
      },
    })
    expect(choiceRes).toEqual({ action: 'accept', content: { store__other: 'DuckDB' } })
    expect(seen.asked.at(-1)?.questions).toEqual([
      {
        header: '',
        question: 'Session store — Sessions live in memory and are lost on restart.',
        multiSelect: false,
        options: [{ label: 'SQLite' }, { label: 'Redis' }],
        allowsText: true,
        secret: false,
      },
    ])

    // 2. Cancelling QuestionCard returns { action: 'cancel' }; empty answers returns { action: 'decline' }.
    nextAnswer = 'cancelled'
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Fill in the form',
        requestedSchema: {
          type: 'object',
          properties: {
            env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] },
          },
        },
      }),
    ).toEqual({ action: 'cancel' })

    nextAnswer = { answers: [] }
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Fill in the form',
        requestedSchema: {
          type: 'object',
          properties: {
            env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] },
          },
        },
      }),
    ).toEqual({ action: 'decline' })

    // 3. Single `value` property with `oneOf` and boilerplate message uses `field.title`.
    nextAnswer = { answers: [{ question: 0, choices: [1] }] }
    const singleValueOneOf = await omp.sendElicitation({
      sessionId: opened.sessionId,
      mode: 'form',
      message: 'Fill in the form',
      requestedSchema: {
        type: 'object',
        properties: {
          value: {
            type: 'string',
            title: 'Target branch?',
            oneOf: [
              { const: 'main', title: 'Main' },
              { const: 'dev', title: 'Development' },
            ],
          },
        },
      },
    })
    expect(singleValueOneOf).toEqual({ action: 'accept', content: { value: 'dev' } })
    expect(seen.asked.at(-1)?.questions?.[0]?.question).toBe('Target branch?')

    // 4. Rich formDialog with number + required constraints routes to ElicitationCard.
    const deploySchema = {
      type: 'object',
      required: ['replicas'],
      properties: {
        target: {
          type: 'string',
          title: 'Target',
          oneOf: [
            { const: 'staging', title: 'Staging' },
            { const: 'prod', title: 'Production' },
          ],
          default: 'staging',
        },
        replicas: {
          type: 'number',
          title: 'Replicas',
          minimum: 1,
          maximum: 5,
          default: 2,
        },
        notify: {
          type: 'boolean',
          title: 'Notify the channel',
          default: false,
        },
      },
    }
    nextAnswer = { values: { target: 'prod', replicas: 3, notify: true } }
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Staging is green; production has a pending migration.',
        requestedSchema: deploySchema,
      }),
    ).toEqual({
      action: 'accept',
      content: { target: 'prod', replicas: 3, notify: true },
    })
    expect(seen.asked.at(-1)?.elicitation).toEqual({
      kind: 'form',
      server: 'OMP',
      message: 'Staging is green; production has a pending migration.',
      fields: [
        {
          key: 'target',
          title: 'Target',
          required: false,
          type: 'choice',
          choices: [
            { value: 'staging', label: 'Staging' },
            { value: 'prod', label: 'Production' },
          ],
          default: 'staging',
        },
        {
          key: 'replicas',
          title: 'Replicas',
          required: true,
          type: 'number',
          integer: false,
          minimum: 1,
          maximum: 5,
          default: 2,
        },
        {
          key: 'notify',
          title: 'Notify the channel',
          required: false,
          type: 'boolean',
          default: false,
        },
      ],
    })

    nextAnswer = { optionId: 'decline' }
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Deploy settings',
        requestedSchema: deploySchema,
      }),
    ).toEqual({ action: 'decline' })

    nextAnswer = 'cancelled'
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Deploy settings',
        requestedSchema: deploySchema,
      }),
    ).toEqual({ action: 'cancel' })

    // 5. Genuinely unrepresentable form schema throws RPC -32602 with diagnostics.
    await expect(
      omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'form',
        message: 'Nested form',
        requestedSchema: {
          type: 'object',
          properties: {
            nested: { type: 'object', properties: { a: { type: 'string' } } },
          },
        },
      }),
    ).rejects.toMatchObject({ code: -32602 })
    expect(omp.ignored).toContainEqual({
      sessionId: opened.sessionId,
      reason: 'unrecognized omp form elicitation (keys=nested)',
    })

    // 6. URL elicitation security boundaries stay intact alongside OMP form elicitations.
    const openedUrls: string[] = []
    await omp.connection.authenticate('oauth', {
      openLink: (url) => openedUrls.push(url),
      signal: new AbortController().signal,
    })
    expect(openedUrls).toEqual(['https://auth.example.test/device'])
    expect(signInAnswers).toEqual([{ action: 'accept' }])

    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'url',
        elicitationId: 'el-bad-1',
        message: 'Open page',
        url: 'https://evil.example.test/phish',
      }),
    ).toEqual({ action: 'decline' })
    expect(
      await omp.sendElicitation({
        sessionId: opened.sessionId,
        mode: 'url',
        elicitationId: 'el-bad-2',
        message: 'Run script',
        url: 'javascript:alert(1)',
      }),
    ).toEqual({ action: 'decline' })
    expect(openedUrls).toEqual(['https://auth.example.test/device'])

    omp.connection.close()
  })
})
