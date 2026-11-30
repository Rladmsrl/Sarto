import { describe, expect, it } from 'vitest'
import {
  isSubscriptionAccount,
  isTurnModelUsage,
  isTurnUsage,
  turnModelTotalTokens,
  type TurnModelUsage,
} from './turn-usage'

describe('turn-usage validation', () => {
  const validModel: TurnModelUsage = {
    model: 'claude-sonnet-4-6',
    input: 1200,
    output: 400,
    cacheRead: 8000,
    cacheWrite: 800,
    costUsd: 0.015,
  }

  it('accepts valid TurnModelUsage and TurnUsage payloads', () => {
    expect(isTurnModelUsage(validModel)).toBe(true)
    expect(isTurnModelUsage({ ...validModel, reasoning: 250, costUsd: null })).toBe(true)
    expect(
      isTurnUsage({
        models: [validModel],
        costUsd: 0.015,
        subscription: true,
        pricesAsOf: '2026-11-25',
      }),
    ).toBe(true)
    expect(isTurnUsage({ models: [{ ...validModel, costUsd: null }], costUsd: null })).toBe(true)
    expect(
      isTurnUsage({
        models: [validModel, { ...validModel, model: 'custom-model', costUsd: null }],
        costUsd: 0.015,
        partialCost: true,
      }),
    ).toBe(true)
  })

  it('rejects malformed payloads and negative or non-finite numbers', () => {
    expect(isTurnUsage(null)).toBe(false)
    expect(isTurnUsage([])).toBe(false)
    expect(isTurnUsage({ models: [], costUsd: null })).toBe(false)
    expect(isTurnUsage({ models: [{ ...validModel, input: -1 }], costUsd: 0.01 })).toBe(false)
    expect(isTurnUsage({ models: [validModel], costUsd: Number.NaN })).toBe(false)
    expect(isTurnUsage({ models: [validModel], costUsd: -0.01 })).toBe(false)
    expect(isTurnUsage({ models: [validModel], costUsd: 0.01, partialCost: false })).toBe(false)
    expect(isTurnUsage({ models: [validModel], costUsd: 0.01, subscription: 'yes' })).toBe(false)
    expect(isTurnUsage({ models: [validModel], costUsd: 0.01, pricesAsOf: 20261125 })).toBe(false)
    expect(isTurnUsage({ models: [{ ...validModel, reasoning: -5 }], costUsd: 0.01 })).toBe(false)
    expect(isTurnUsage({ models: [{ ...validModel, model: 4 }], costUsd: 0.01 })).toBe(false)
    expect(isTurnUsage({ models: [{ ...validModel, costUsd: Infinity }], costUsd: 0.01 })).toBe(
      false,
    )
  })

  it('counts reasoning reported apart in a model total', () => {
    expect(turnModelTotalTokens(validModel)).toBe(10_400)
    expect(turnModelTotalTokens({ ...validModel, reasoning: 100 })).toBe(10_500)
  })
})

describe('isSubscriptionAccount', () => {
  it('identifies subscription plans versus pay-per-use billing accounts', () => {
    expect(isSubscriptionAccount('claude-code', { kind: 'account' })).toBe(true)
    expect(isSubscriptionAccount('codex', { kind: 'account' })).toBe(true)
    expect(isSubscriptionAccount('antigravity', { kind: 'account' })).toBe(true)
    expect(isSubscriptionAccount('claude-code~work', { kind: 'account' })).toBe(true)

    // A DeepSeek platform account is a pay-as-you-go balance.
    expect(isSubscriptionAccount('deepseek', { kind: 'account' })).toBe(false)
    expect(isSubscriptionAccount('deepseek~work', { kind: 'account' })).toBe(false)

    expect(isSubscriptionAccount('claude-code', { kind: 'api_key' })).toBe(false)
    expect(isSubscriptionAccount('codex', { kind: 'gateway' })).toBe(false)
    expect(isSubscriptionAccount('claude-code', { kind: 'external' })).toBe(false)

    // Without an account, plan limits mean a subscription.
    expect(isSubscriptionAccount('claude-code', null, [{ window: 'five_hour' }])).toBe(true)
    expect(isSubscriptionAccount('claude-code', { kind: 'none' }, [{ window: 'seven_day' }])).toBe(
      true,
    )
    expect(isSubscriptionAccount('opencode', null, [])).toBeUndefined()
  })
})
