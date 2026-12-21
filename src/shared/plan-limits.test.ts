import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import { holdingLimit, windowParts } from './plan-limits'
import { tightestLimit } from './session-groups'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

describe('plan-limits', () => {
  it('prefers genuinely blocking reached windows over extraUsage-covered windows in holdingLimit and tightestLimit', () => {
    const fiveHourBlocked: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: NOW + 2 * HOUR,
      state: 'reached',
      observedAt: NOW,
    }
    const weeklyExtraUsage: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: NOW + 5 * DAY,
      state: 'reached',
      extraUsage: true,
      observedAt: NOW,
    }

    expect(holdingLimit([weeklyExtraUsage, fiveHourBlocked], undefined, NOW)).toEqual({
      limit: fiveHourBlocked,
      reached: true,
    })
    expect(holdingLimit([weeklyExtraUsage], undefined, NOW)).toEqual({
      limit: weeklyExtraUsage,
      reached: true,
    })

    expect(tightestLimit([weeklyExtraUsage, fiveHourBlocked], NOW)).toEqual(fiveHourBlocked)
    expect(tightestLimit([weeklyExtraUsage], NOW)).toEqual(weeklyExtraUsage)
  })

  it('parses untimed <scope>_usage and bare usage windows in windowParts', () => {
    expect(
      windowParts({
        window: 'gemini_teams_quota_usage',
        label: 'Usage · Gemini Teams Quota',
      }),
    ).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: 'Gemini Teams Quota',
    })

    expect(
      windowParts({
        window: 'workspace_ai_credits_usage',
        label: 'Usage · Workspace AI Credits',
      }),
    ).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: 'Workspace AI Credits',
    })

    expect(
      windowParts({
        window: 'gemini_teams_quota_usage',
        label: '',
      }),
    ).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: 'Gemini Teams Quota',
    })

    expect(windowParts({ window: 'usage', label: 'Usage' })).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: null,
    })

    expect(
      windowParts({ window: null as unknown as string, label: null as unknown as string }),
    ).toEqual({
      provider: null,
      kind: null,
      count: null,
      scope: null,
    })
  })
})
