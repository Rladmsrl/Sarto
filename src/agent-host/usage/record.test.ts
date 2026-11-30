import { describe, expect, it } from 'vitest'
import type { ModelPrices } from '@shared/usage-prices'
import { Pricing } from './pricing'
import { buildTurnUsage, parseTurnEntryId, recordRows, rowCost } from './record'

const TABLE: Record<string, ModelPrices> = {
  'model-a': {
    input: 3e-6,
    output: 15e-6,
    cacheRead: 0.3e-6,
    cacheWrite: 3.75e-6,
    cacheWrite1h: 6e-6,
  },
  'model-b': { input: 1e-6, output: 5e-6, cacheRead: 0.1e-6, cacheWrite: 1.25e-6 },
}
const price = (model: string): ModelPrices | null => TABLE[model] ?? null

describe('parseTurnEntryId', () => {
  it('extracts entry ids containing colons cleanly using the stored model column', () => {
    expect(
      parseTurnEntryId('ob:sess-1:e:42:claude-sonnet-4-6', 'sess-1', 'claude-sonnet-4-6'),
    ).toBe('e:42')
    expect(parseTurnEntryId('ob:sess-1:e:7:', 'sess-1', '')).toBe('e:7')
    expect(parseTurnEntryId('ob:sess-1:e:9:provider:model-v1', 'sess-1', 'provider:model-v1')).toBe(
      'e:9',
    )
    expect(parseTurnEntryId('ob:other:e:1:gpt-5.4', 'sess-1', 'gpt-5.4')).toBeNull()
    expect(parseTurnEntryId('ob:sess-1::gpt-5.4', 'sess-1', 'gpt-5.4')).toBeNull()
  })

  it('reads back the keys recordRows writes', () => {
    const [row] = recordRows({
      sessionId: 'sess-1',
      acpSessionId: 'acp-1',
      agentId: 'claude-code',
      project: null,
      turnEntryId: 'e:5',
      at: 1,
      tokens: { total: 3, input: 1, output: 2, thought: null, cacheRead: 0, cacheWrite: 0 },
      models: [],
      model: 'model-a',
    })
    expect(parseTurnEntryId(row!.key, 'sess-1', row!.model)).toBe('e:5')
  })
})

describe('rowCost', () => {
  it('values 5-minute and hour cache writes apart, as the usage database does', () => {
    const cost = rowCost(
      {
        model: 'model-a',
        input: 1000,
        output: 500,
        reasoning: 100,
        cacheRead: 4000,
        cacheWrite: 1500,
        cacheWrite1h: 500,
      },
      TABLE['model-a']!,
    )
    expect(cost).toBeCloseTo(
      1000 * 3e-6 + 600 * 15e-6 + 4000 * 0.3e-6 + 1000 * 3.75e-6 + 500 * 6e-6,
      12,
    )
  })

  it('values hour writes at the 5-minute price when the model has no hour price', () => {
    const cost = rowCost(
      {
        model: 'model-b',
        input: 0,
        output: 0,
        reasoning: null,
        cacheRead: 0,
        cacheWrite: 1000,
        cacheWrite1h: 400,
      },
      TABLE['model-b']!,
    )
    expect(cost).toBeCloseTo(1000 * 1.25e-6, 12)
  })
})

describe('buildTurnUsage', () => {
  it('groups multi-model turns from recordRows and computes per-model and total API costs', () => {
    const rows = recordRows({
      sessionId: 's1',
      acpSessionId: 'acp1',
      agentId: 'claude-code',
      project: '/repo',
      turnEntryId: 'e:4',
      at: 1_700_000_000_000,
      tokens: null,
      models: [
        {
          model: 'model-a-20260101',
          tokens: {
            total: 10_500,
            input: 1000,
            output: 500,
            thought: null,
            cacheRead: 8000,
            cacheWrite: 1000,
          },
        },
        {
          model: 'model-a[1m]',
          tokens: {
            total: 2500,
            input: 500,
            output: 200,
            thought: null,
            cacheRead: 1800,
            cacheWrite: 0,
          },
        },
        {
          model: 'model-b',
          tokens: {
            total: 600,
            input: 200,
            output: 100,
            thought: null,
            cacheRead: 300,
            cacheWrite: 0,
          },
        },
      ],
      model: 'model-a',
    })

    const usage = buildTurnUsage(rows, price, { subscription: true, pricesAsOf: '2026-11-25' })
    expect(usage).not.toBeNull()
    expect(usage!.subscription).toBe(true)
    expect(usage!.pricesAsOf).toBe('2026-11-25')
    expect(usage!.partialCost).toBeUndefined()
    expect(usage!.models.map((m) => m.model)).toEqual(['model-a', 'model-b'])

    const [a, b] = usage!.models
    expect(a).toMatchObject({ input: 1500, output: 700, cacheRead: 9800, cacheWrite: 1000 })
    expect(a!.costUsd).toBeCloseTo(1500 * 3e-6 + 700 * 15e-6 + 9800 * 0.3e-6 + 1000 * 3.75e-6, 12)
    expect(b).toMatchObject({ input: 200, output: 100, cacheRead: 300, cacheWrite: 0 })
    expect(b!.costUsd).toBeGreaterThan(0)
    expect(usage!.costUsd).toBeCloseTo(a!.costUsd! + b!.costUsd!, 12)
  })

  it('never fabricates $0.00 for unpriced models and marks mixed turns as partialCost', () => {
    const unpricedOnly = buildTurnUsage(
      [
        {
          model: 'custom-unpriced-model',
          input: 1000,
          output: 400,
          reasoning: null,
          cacheRead: 2000,
          cacheWrite: 0,
          cacheWrite1h: 0,
        },
      ],
      price,
      { pricesAsOf: '2026-11-25' },
    )
    expect(unpricedOnly).toEqual({
      models: [
        {
          model: 'custom-unpriced-model',
          input: 1000,
          output: 400,
          cacheRead: 2000,
          cacheWrite: 0,
          costUsd: null,
        },
      ],
      costUsd: null,
    })

    const mixed = buildTurnUsage(
      [
        {
          model: 'custom-unpriced-model',
          input: 2000,
          output: 500,
          reasoning: null,
          cacheRead: 1000,
          cacheWrite: 0,
          cacheWrite1h: 0,
        },
        {
          model: 'model-b',
          input: 1000,
          output: 300,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
        },
      ],
      price,
    )
    expect(mixed!.costUsd).toBeCloseTo(1000 * 1e-6 + 300 * 5e-6, 12)
    expect(mixed!.partialCost).toBe(true)
    expect(mixed!.models[0]!.model).toBe('model-b')
    expect(mixed!.models[1]!.costUsd).toBeNull()
  })

  it('preserves separate reasoning tokens for OpenCode turns and returns null for empty turns', () => {
    const rows = recordRows({
      sessionId: 's1',
      acpSessionId: 'acp1',
      agentId: 'opencode',
      project: '/repo',
      turnEntryId: 'e:9',
      at: 1_700_000_000_000,
      tokens: { total: 1700, input: 800, output: 500, thought: 400, cacheRead: 0, cacheWrite: 0 },
      models: [],
      model: 'custom-opencode-model',
    })
    expect(buildTurnUsage(rows, price, { subscription: false })).toEqual({
      models: [
        {
          model: 'custom-opencode-model',
          input: 800,
          output: 500,
          reasoning: 400,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: null,
        },
      ],
      costUsd: null,
      subscription: false,
    })

    expect(buildTurnUsage([], price)).toBeNull()
    expect(
      buildTurnUsage(
        [
          {
            model: 'gpt-5.4',
            input: 0,
            output: 0,
            reasoning: null,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
          },
        ],
        price,
      ),
    ).toBeNull()
  })

  it('prices a known model at the bundled prices', () => {
    const pricing = new Pricing()
    const usage = buildTurnUsage(
      [
        {
          model: 'claude-sonnet-4-5',
          input: 1000,
          output: 500,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
        },
      ],
      (model) => pricing.resolve(model)?.prices ?? null,
      { pricesAsOf: pricing.asOf },
    )
    expect(usage!.costUsd).toBeGreaterThan(0)
    expect(usage!.pricesAsOf).toBe(pricing.asOf)
  })
})
