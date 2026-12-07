import { describe, expect, it } from 'vitest'
import type { AgentAccount } from './agent-host'
import {
  addTurnCacheSample,
  authoritativeExpiry,
  cacheExpiry,
  cacheHitOf,
  cachePhase,
  endingWindow,
  expiryOf,
  knownExpiry,
  nextPhaseIn,
  turnCacheHitOf,
} from './prompt-cache'

const MINUTE = 60_000
const AT = 1_700_000_000_000

const account = (kind: AgentAccount['kind']): AgentAccount => ({
  kind,
  label: kind,
  email: null,
})

describe('prompt cache expiry', () => {
  it('uses the agent-reported TTL without marking it an estimate', () => {
    for (const model of ['claude-opus-5-5', 'default', 'deepseek-chat', null]) {
      const expiry = expiryOf(
        'claude-code',
        { lastRequestAt: AT, ttl: 60 * MINUTE },
        model,
        account('account'),
      )
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: 60 * MINUTE,
        expiresAt: AT + 60 * MINUTE,
        estimate: false,
      })
    }
  })

  it('estimates a 5-minute TTL for Claude Code on Claude models, built-in aliases, or unknown model when ttl is null', () => {
    for (const model of [
      null,
      'claude-opus-5-5',
      'claude-sonnet-4-6',
      'claude-opus-5-5[1m]',
      'anthropic/claude-sonnet-4-6',
      'default',
      'opus',
      'sonnet',
      'haiku',
      'fable',
      'opusplan',
      'opus[1m]',
    ]) {
      const expiry = expiryOf('claude-code', { lastRequestAt: AT, ttl: null }, model, null)
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: 5 * MINUTE,
        expiresAt: AT + 5 * MINUTE,
        estimate: true,
      })
      expect(knownExpiry(expiry)).not.toBeNull()
    }
  })

  it('does not apply the Anthropic 5-minute fallback to non-Claude gateway models on Claude Code', () => {
    for (const model of [
      'deepseek-chat',
      'glm-5',
      'kimi-k2',
      'gpt-5.4',
      'gemini-2.5-pro',
      'openai/gpt-5.4',
    ]) {
      const expiry = expiryOf(
        'claude-code',
        { lastRequestAt: AT, ttl: null },
        model,
        account('gateway'),
      )
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: null,
        expiresAt: null,
        estimate: false,
      })
      expect(knownExpiry(expiry)).toBeNull()
    }
    // Gateway accounts on Claude Code do not assume Anthropic's 5m fallback when TTL is unreported.
    const claudeGateway = expiryOf(
      'claude-code',
      { lastRequestAt: AT, ttl: null },
      'claude-sonnet-4-6',
      account('gateway'),
    )
    expect(claudeGateway).toEqual({
      lastRequestAt: AT,
      ttl: null,
      expiresAt: null,
      estimate: false,
    })
    expect(authoritativeExpiry(claudeGateway)).toBeNull()
    // Authoritative TTL still wins over estimates, while estimated TTLs are filtered out by authoritativeExpiry.
    expect(
      authoritativeExpiry(
        expiryOf('claude-code', { lastRequestAt: AT, ttl: 60 * MINUTE }, 'claude-opus-5-5', null),
      ),
    ).not.toBeNull()
    expect(
      authoritativeExpiry(
        expiryOf('claude-code', { lastRequestAt: AT, ttl: null }, 'claude-opus-5-5', null),
      ),
    ).toBeNull()
  })

  it('estimates a 5-minute TTL for Claude models on Antigravity', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'anthropic/claude-sonnet-4-6']) {
      const expiry = expiryOf('antigravity', { lastRequestAt: AT, ttl: null }, model, null)
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: 5 * MINUTE,
        expiresAt: AT + 5 * MINUTE,
        estimate: true,
      })
      expect(knownExpiry(expiry)).not.toBeNull()
    }
  })

  it('returns no fixed TTL for Gemini or unknown models on Antigravity', () => {
    for (const model of ['gemini-4-neon', 'gemini-4-neon-xhigh', 'gemini-3.8-flash', null]) {
      const expiry = expiryOf('antigravity', { lastRequestAt: AT, ttl: null }, model, null)
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: null,
        expiresAt: null,
        estimate: false,
      })
      expect(knownExpiry(expiry)).toBeNull()
    }
  })

  it('matches added multi-account agents by harness', () => {
    expect(
      expiryOf('claude-code~work', { lastRequestAt: AT, ttl: null }, 'claude-opus-5-5', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('claude-code~work', { lastRequestAt: AT, ttl: null }, 'deepseek-chat', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: null,
      expiresAt: null,
      estimate: false,
    })
    expect(
      expiryOf('codex~work', { lastRequestAt: AT, ttl: null }, 'gpt-5.5', account('account')),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('codex~work', { lastRequestAt: AT, ttl: null }, 'gpt-5.4', account('api_key')),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('codex~work', { lastRequestAt: AT, ttl: null }, 'gpt-5.5', account('gateway')),
    ).toEqual({
      lastRequestAt: AT,
      ttl: null,
      expiresAt: null,
      estimate: false,
    })
    expect(
      expiryOf(
        'opencode~work',
        { lastRequestAt: AT, ttl: null },
        'anthropic/claude-sonnet-5-5',
        null,
      ),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('opencode~work', { lastRequestAt: AT, ttl: null }, 'openai/gpt-5.6-sol/high', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('antigravity~work', { lastRequestAt: AT, ttl: null }, 'claude-opus-5-5', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('antigravity~work', { lastRequestAt: AT, ttl: null }, 'gemini-4-neon', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: null,
      expiresAt: null,
      estimate: false,
    })
    expect(
      expiryOf('pi~work', { lastRequestAt: AT, ttl: null }, 'anthropic/claude-sonnet-5-5', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('pi~work', { lastRequestAt: AT, ttl: null }, 'openai-codex/gpt-5.6-sol', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
  })

  it('estimates documented TTLs for Pi Anthropic, OpenAI, and OpenAI Codex models and skips non-TTL providers', () => {
    expect(
      expiryOf('pi', { lastRequestAt: AT, ttl: null }, 'anthropic/claude-sonnet-4-6', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(expiryOf('pi', { lastRequestAt: AT, ttl: null }, 'openai/gpt-5.4', null)).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(expiryOf('pi', { lastRequestAt: AT, ttl: null }, 'openai/gpt-5.5', null)).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
    expect(expiryOf('pi', { lastRequestAt: AT, ttl: null }, 'openai-codex/gpt-5.4', null)).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })
    expect(
      expiryOf('pi', { lastRequestAt: AT, ttl: null }, 'openai-codex/gpt-5.6-sol', null),
    ).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
    for (const model of [
      null,
      'google/gemini-2.5-pro',
      'deepseek/deepseek-v4',
      'openrouter/anthropic/claude-opus-4-8',
      'claude-sonnet-4-6',
    ]) {
      const expiry = expiryOf('pi', { lastRequestAt: AT, ttl: null }, model, null)
      expect(expiry).toEqual({
        lastRequestAt: AT,
        ttl: null,
        expiresAt: null,
        estimate: false,
      })
      expect(knownExpiry(expiry)).toBeNull()
    }
  })

  it('reads the model option from a session view in cacheExpiry', () => {
    const expiry = cacheExpiry(
      {
        agentId: 'antigravity~work',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'claude-sonnet-5-5',
          },
        ],
        usage: {
          used: 40_000,
          size: 200_000,
          cost: null,
          tokens: null,
          cache: { lastRequestAt: AT, ttl: null },
        },
      },
      null,
    )
    expect(expiry).toEqual({
      lastRequestAt: AT,
      ttl: 5 * MINUTE,
      expiresAt: AT + 5 * MINUTE,
      estimate: true,
    })

    const piExpiry = cacheExpiry(
      {
        agentId: 'pi',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'openai/gpt-5.5',
          },
        ],
        usage: {
          used: 40_000,
          size: 200_000,
          cost: null,
          tokens: null,
          cache: { lastRequestAt: AT, ttl: null },
        },
      },
      null,
    )
    expect(piExpiry).toEqual({
      lastRequestAt: AT,
      ttl: 30 * MINUTE,
      expiresAt: AT + 30 * MINUTE,
      estimate: true,
    })
  })

  it('tracks warm, ending, and expired phases with ending windows', () => {
    expect(endingWindow(60 * MINUTE)).toBe(5 * MINUTE)
    expect(endingWindow(5 * MINUTE)).toBe(MINUTE)

    const expiresAt = AT + 5 * MINUTE
    const ending = endingWindow(5 * MINUTE)
    expect(cachePhase(expiresAt, ending, AT)).toBe('warm')
    expect(nextPhaseIn(expiresAt, ending, AT)).toBe(4 * MINUTE)
    expect(cachePhase(expiresAt, ending, AT + 4 * MINUTE)).toBe('ending')
    expect(nextPhaseIn(expiresAt, ending, AT + 4 * MINUTE)).toBe(MINUTE)
    expect(cachePhase(expiresAt, ending, expiresAt)).toBe('expired')
    expect(nextPhaseIn(expiresAt, ending, expiresAt)).toBeNull()
  })
})

describe('cacheHitOf', () => {
  it('computes hit share and token counts for completed requests', () => {
    expect(
      cacheHitOf({
        at: AT,
        input: 800,
        cacheRead: 39_200,
        cacheWrite: null,
        output: 350,
        ms: 2_400,
      }),
    ).toEqual({
      at: AT,
      cacheRead: 39_200,
      cacheWrite: null,
      uncachedInput: 800,
      totalInput: 40_000,
      share: 0.98,
    })

    // Cold cache (0% hit) is still reported when input tokens are present.
    expect(
      cacheHitOf({
        at: AT,
        input: 12_000,
        cacheRead: 0,
        cacheWrite: null,
        output: 200,
        ms: 1_500,
      }),
    ).toEqual({
      at: AT,
      cacheRead: 0,
      cacheWrite: null,
      uncachedInput: 12_000,
      totalInput: 12_000,
      share: 0,
    })

    // Includes cacheWrite in total input when reported.
    expect(
      cacheHitOf({
        at: AT,
        input: 1_000,
        cacheRead: 7_000,
        cacheWrite: 2_000,
        output: 100,
        ms: 1_000,
      }),
    ).toEqual({
      at: AT,
      cacheRead: 7_000,
      cacheWrite: 2_000,
      uncachedInput: 1_000,
      totalInput: 10_000,
      share: 0.7,
    })
  })

  it('returns hit share for in-flight requests with positive input and null when incomplete or empty', () => {
    expect(cacheHitOf(null)).toBeNull()
    expect(cacheHitOf(undefined)).toBeNull()
    // In-flight request with real input and cacheRead stays visible (prevents tray flicker while streaming).
    expect(
      cacheHitOf({
        at: AT,
        input: 1_000,
        cacheRead: 9_000,
        cacheWrite: null,
        output: null,
        ms: null,
      }),
    ).toEqual({
      at: AT,
      cacheRead: 9_000,
      cacheWrite: null,
      uncachedInput: 1_000,
      totalInput: 10_000,
      share: 0.9,
    })
    // Missing cacheRead or input is skipped.
    expect(
      cacheHitOf({
        at: AT,
        input: 1_000,
        cacheRead: null,
        cacheWrite: null,
        output: 100,
        ms: 500,
      }),
    ).toBeNull()
    expect(
      cacheHitOf({
        at: AT,
        input: null,
        cacheRead: 1_000,
        cacheWrite: null,
        output: 100,
        ms: 500,
      }),
    ).toBeNull()
    // Zero total input is skipped.
    expect(
      cacheHitOf({
        at: AT,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 100,
        ms: 500,
      }),
    ).toBeNull()
  })
})

describe('addTurnCacheSample and turnCacheHitOf', () => {
  it('accumulates across steps in a turn, replaces same-at updates without double counting, and resets on new turn', () => {
    // Step 1: cold initial request (0% hit on 40k tokens).
    const step1Start = addTurnCacheSample(
      null,
      { at: AT, input: 40_000, cacheRead: 0, cacheWrite: 0, output: null, ms: null },
      AT,
    )!
    // Step 1 completion updates same `at`: must replace rather than double-count.
    const step1Done = addTurnCacheSample(
      step1Start,
      { at: AT, input: 40_000, cacheRead: 0, cacheWrite: 0, output: 500, ms: 2_000 },
      AT,
    )!
    expect(step1Done.requests).toBe(1)
    expect(turnCacheHitOf(step1Done)?.share).toBe(0)

    // Step 2: tool follow-up hits 98% on 40k tokens -> turn cumulative is 49%, exposing the cold start.
    const step2 = addTurnCacheSample(
      step1Done,
      { at: AT + 5_000, input: 800, cacheRead: 39_200, cacheWrite: 0, output: 300, ms: 1_500 },
      AT,
    )!
    expect(step2.requests).toBe(2)
    expect(turnCacheHitOf(step2)).toMatchObject({
      requests: 2,
      cacheRead: 39_200,
      uncachedInput: 40_800,
      totalInput: 80_000,
      share: 0.49,
    })

    // New turn (`since` changes) resets the accumulator.
    const nextTurn = addTurnCacheSample(
      step2,
      {
        at: AT + 20_000,
        input: 1_000,
        cacheRead: 39_000,
        cacheWrite: null,
        output: 200,
        ms: 1_000,
      },
      AT + 20_000,
    )!
    expect(nextTurn.requests).toBe(1)
    expect(turnCacheHitOf(nextTurn)?.share).toBeCloseTo(0.975)
  })

  it('does not accumulate distinct requests when turnSince is null and preserves cacheWrite null on single-request replacement', () => {
    const firstInFlight = addTurnCacheSample(
      null,
      { at: AT, input: 1_000, cacheRead: 9_000, cacheWrite: 500, output: null, ms: null },
      null,
    )!
    expect(firstInFlight.requests).toBe(1)
    expect(firstInFlight.cacheWrite).toBe(500)

    // Same-`at` replacement for the only request in the turn must keep `cacheWrite: null` (not 0).
    const firstCompleted = addTurnCacheSample(
      firstInFlight,
      { at: AT, input: 1_000, cacheRead: 9_000, cacheWrite: null, output: 300, ms: 1_500 },
      null,
    )!
    expect(firstCompleted).toEqual({
      since: null,
      at: AT,
      input: 1_000,
      cacheRead: 9_000,
      cacheWrite: null,
      requests: 1,
      lastStep: { at: AT, input: 1_000, cacheRead: 9_000, cacheWrite: null },
    })

    // A distinct request (`at` differs) with `turnSince === null` starts fresh instead of accumulating.
    const secondRequest = addTurnCacheSample(
      firstCompleted,
      { at: AT + 5_000, input: 2_000, cacheRead: 8_000, cacheWrite: null, output: 200, ms: 1_000 },
      null,
    )!
    expect(secondRequest).toEqual({
      since: null,
      at: AT + 5_000,
      input: 2_000,
      cacheRead: 8_000,
      cacheWrite: null,
      requests: 1,
      lastStep: { at: AT + 5_000, input: 2_000, cacheRead: 8_000, cacheWrite: null },
    })
  })
})
