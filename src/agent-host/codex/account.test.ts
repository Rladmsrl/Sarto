import { describe, expect, it } from 'vitest'
import { holdingLimit } from '@shared/plan-limits'
import {
  chatGptPlanLabel,
  isCodexLimitRejectionError,
  mapAccount,
  mapRateLimits,
  mapRateLimitsResponse,
  mapRateLimitsSnapshot,
  mergeCodexWhamSupplement,
  planName,
  pruneStaleCodexSpendLimits,
} from './account'

const NOW = 1_800_000_000_000
const NEXT_WEEK_SEC = Math.floor((NOW + 7 * 24 * 60 * 60 * 1000) / 1000)
const NEXT_WEEK_MS = NEXT_WEEK_SEC * 1000
const FIVE_HOUR_SEC = Math.floor((NOW + 5 * 60 * 60 * 1000) / 1000)

describe('Codex account mapping', () => {
  it('maps ChatGPT plans, API keys, external clouds, and missing auth', () => {
    expect(planName('pro')).toBe('Pro')
    expect(planName('unknown')).toBeNull()
    expect(chatGptPlanLabel('plus')).toBe('ChatGPT Plus')
    expect(chatGptPlanLabel(null)).toBe('ChatGPT')
    expect(
      mapAccount({
        account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro' },
        requiresOpenaiAuth: true,
      }),
    ).toEqual({ kind: 'account', label: 'ChatGPT Pro', email: 'dev@example.com' })
    expect(mapAccount({ account: null, requiresOpenaiAuth: false }).kind).toBe('gateway')
    expect(mapAccount({ account: null, requiresOpenaiAuth: true }).kind).toBe('none')
  })
})

describe('Codex credit overage coverage and limit rejection classification (#6812)', () => {
  it('marks exhausted included windows as extraUsage only when official status confirms allowance with usable credits', () => {
    const covered = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: FIVE_HOUR_SEC },
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: {
          hasCredits: true,
          unlimited: false,
          overageLimitReached: false,
          balance: '125.40',
        },
      },
      NOW,
    )

    expect(covered.creditsAvailable).toBe(true)
    expect(covered.creditsUnavailable).toBeUndefined()
    expect(covered.balances).toEqual([{ label: 'Balance', amount: 125.4, currency: 'credits' }])
    expect(covered.limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 32, state: 'ok' }),
      expect.objectContaining({
        window: 'seven_day',
        usedPercent: 100,
        resetsAt: NEXT_WEEK_MS,
        state: 'reached',
        extraUsage: true,
      }),
    ])
    expect(covered.limits[0]?.extraUsage).toBeUndefined()
    expect(holdingLimit(covered.limits, undefined, NOW)).toEqual({
      limit: expect.objectContaining({ window: 'seven_day', extraUsage: true }),
      reached: true,
    })

    // Balance omitted while hasCredits=true and allowed=true still covers the exhausted window.
    const omittedBalance = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, overageLimitReached: false },
      },
      NOW,
    )
    expect(omittedBalance.creditsAvailable).toBe(true)
    expect(omittedBalance.limits[0]).toMatchObject({
      window: 'seven_day',
      state: 'reached',
      extraUsage: true,
    })

    // app-server ordinaryUsageAllowed=true + top-level credits covers exhausted windows in rateLimitsByLimitId.
    const appAllowed = mapRateLimitsResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'pro',
          primary: null,
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: '80.00' },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'pro',
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: FIVE_HOUR_SEC },
            secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
          },
        },
      },
      NOW,
    )
    expect(appAllowed.creditsAvailable).toBe(true)
    expect(appAllowed.limits).toEqual([
      expect.objectContaining({ window: 'five_hour', state: 'ok' }),
      expect.objectContaining({ window: 'seven_day', state: 'reached', extraUsage: true }),
    ])
  })

  it('never disables blocking notices from a credit balance alone when blocked, unconfirmed, or depleted', () => {
    // Positive balance with allowed: false / limitReached: true (e.g. overage toggle disabled).
    const blockedWithBalance = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: false,
        limitReached: true,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '50.00' },
      },
      NOW,
    )
    expect(blockedWithBalance.creditsAvailable).toBe(true)
    expect(blockedWithBalance.planBlocked).toBe(true)
    expect(blockedWithBalance.limits[0]?.extraUsage).toBeUndefined()

    // app-server snapshot without ordinaryUsageAllowed/allowed must not infer extraUsage from balance alone.
    const unconfirmed = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '50.00' },
      },
      NOW,
    )
    expect(unconfirmed.creditsAvailable).toBe(true)
    expect(unconfirmed.limits[0]?.extraUsage).toBeUndefined()
    expect(
      mapRateLimits(
        {
          limitId: 'codex',
          limitName: null,
          primary: null,
          secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
          credits: { hasCredits: true, unlimited: false, balance: '50.00' },
        },
        NOW,
      )[0]?.extraUsage,
    ).toBeUndefined()

    // Zero balance, overageLimitReached, or rateLimitReachedType all stay uncovered and report creditsUnavailable.
    const zeroBalance = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '0' },
      },
      NOW,
    )
    expect(zeroBalance.creditsUnavailable).toBe(true)
    expect(zeroBalance.creditsAvailable).toBeUndefined()
    expect(zeroBalance.limits[0]?.extraUsage).toBeUndefined()

    const reachedTypeBlocked = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '100' },
        rateLimitReachedType: 'rate_limit_reached',
      },
      NOW,
    )
    expect(reachedTypeBlocked.limits[0]?.extraUsage).toBeUndefined()
  })

  it('syncs extraUsage upgrades, revocations, S3b preservation, and window recovery in mergeCodexWhamSupplement', () => {
    const appReached = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '90.00' },
      },
      NOW,
    )

    // 1. Authoritative wham/usage with allowed=true + credits upgrades app-server's seven_day to extraUsage.
    const whamCovered = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '90.00' },
      },
      NOW + 1_000,
    )
    const upgraded = mergeCodexWhamSupplement(appReached.limits, appReached.balances, whamCovered)
    expect(upgraded.limits).toEqual([
      expect.objectContaining({
        window: 'seven_day',
        state: 'reached',
        extraUsage: true,
        observedAt: NOW + 1_000,
      }),
    ])

    // 2. When wham/usage reports planBlocked while credits remain available:
    //    - with preserveExtraUsageWhenCreditsAvailable=true (turn-confirmed S3b), extraUsage stays;
    //    - without it (S3a -> toggle disabled), extraUsage is revoked.
    const whamBlockedWithCredits = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: false,
        limitReached: true,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '85.00' },
      },
      NOW + 2_000,
    )
    const preserved = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamBlockedWithCredits,
      { preserveExtraUsageWhenCreditsAvailable: true },
    )
    expect(preserved.limits[0]?.extraUsage).toBe(true)

    const revokedOnToggleOff = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamBlockedWithCredits,
      { preserveExtraUsageWhenCreditsAvailable: false },
    )
    expect(revokedOnToggleOff.limits[0]?.extraUsage).toBeUndefined()
    expect(revokedOnToggleOff.limits[0]?.observedAt).toBe(NOW + 2_000)

    // 3. When credits run out, extraUsage and stale positive balance are cleared even if preserve flag is set.
    const whamDepleted = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: false,
        limitReached: true,
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: {
          hasCredits: false,
          unlimited: false,
          balance: '0',
          overageLimitReached: true,
        },
      },
      NOW + 3_000,
    )
    const revokedOnDepleted = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamDepleted,
      { preserveExtraUsageWhenCreditsAvailable: true },
    )
    expect(revokedOnDepleted.limits[0]?.extraUsage).toBeUndefined()
    expect(revokedOnDepleted.balances).toEqual([])

    // 4. When the weekly window resets in a fresher wham/usage, seven_day recovers to ok without extraUsage.
    const whamReset = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        allowed: true,
        limitReached: false,
        primary: null,
        secondary: {
          usedPercent: 4,
          windowDurationMins: 10_080,
          resetsAt: NEXT_WEEK_SEC + 7 * 86_400,
        },
        credits: { hasCredits: true, unlimited: false, balance: '85.00' },
      },
      NOW + 4_000,
    )
    const recovered = mergeCodexWhamSupplement(upgraded.limits, upgraded.balances, whamReset)
    expect(recovered.limits[0]).toMatchObject({
      window: 'seven_day',
      usedPercent: 4,
      state: 'ok',
    })
    expect(recovered.limits[0]?.extraUsage).toBeUndefined()

    // 5. pruneStaleCodexSpendLimits drops stale monthly spend caps while included windows have capacity.
    const staleMonthly = {
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      resetsAt: NEXT_WEEK_MS,
      state: 'reached' as const,
      observedAt: NOW,
    }
    expect(pruneStaleCodexSpendLimits([staleMonthly, ...recovered.limits], { now: NOW })).toEqual(
      recovered.limits,
    )
    expect(pruneStaleCodexSpendLimits([staleMonthly])).toEqual([staleMonthly])
  })

  it('classifies Codex quota and credit exhaustion errors without false positives on network/auth/context errors', () => {
    expect(
      isCodexLimitRejectionError(
        { message: 'Quota exceeded', data: { codexErrorInfo: 'usageLimitExceeded' } },
        { code: 'agent_error', message: 'Quota exceeded' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'Too many requests', data: { status: 429 } },
        { code: 'agent_error', message: 'Too many requests' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(new Error('You have exceeded your current quota'), {
        code: 'agent_error',
        message: 'You have exceeded your current quota',
      }),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'Out of credits', data: { status: 402 } },
        { code: 'agent_error', message: 'Out of credits' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'ECONNRESET', data: { status: 502 } },
        { code: 'agent_error', message: 'Connection reset by peer' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        { message: 'Unauthorized', data: { codexErrorInfo: 'unauthorized', status: 401 } },
        { code: 'auth_required', message: 'Unauthorized' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        { message: 'context_length_exceeded', data: { codexErrorInfo: 'contextWindowExceeded' } },
        { code: 'agent_error', message: 'maximum context length exceeded' },
      ),
    ).toBe(false)
  })
})
