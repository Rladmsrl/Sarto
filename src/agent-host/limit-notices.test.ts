import { describe, expect, it } from 'vitest'
import type { AgentAccount, AgentStatus, PlanLimit } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { LimitNotices } from './limit-notices'

function makeStatus(
  id: AgentId,
  limits: PlanLimit[],
  account: AgentAccount | null = {
    kind: 'account',
    label: 'Claude Max',
    email: 'dev@example.com',
  },
): AgentStatus {
  return {
    id,
    name: id === 'codex' ? 'Codex' : 'Claude Code',
    state: 'ready',
    detail: null,
    account,
    limits,
  } as unknown as AgentStatus
}

describe('LimitNotices extraUsage suppression (#6812)', () => {
  it('suppresses reached notices while extraUsage covers an exhausted window without falsely emitting reset', () => {
    const notices = new LimitNotices()
    const now = 1_800_000_000_000
    const resetsAt = now + 3_600_000
    const ok: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 40,
      resetsAt,
      state: 'ok',
      observedAt: now,
    }
    const covered: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: now + 1_000,
      extraUsage: true,
    }
    const blocked: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: now + 2_000,
    }

    // Initial ok observation is quiet.
    expect(notices.observe(makeStatus('codex', [ok]), now)).toEqual([])
    // Entering extra-usage coverage suppresses the "reached" notice.
    expect(notices.observe(makeStatus('codex', [covered]), now + 1_000)).toEqual([])
    // Revoking extra usage while still reached emits "reached" immediately.
    expect(notices.observe(makeStatus('codex', [blocked]), now + 2_000)).toMatchObject([
      { agentId: 'codex', level: 'reached' },
    ])
    // Re-entering extra-usage coverage does NOT falsely announce "reset".
    expect(notices.observe(makeStatus('codex', [covered]), now + 3_000)).toEqual([])
    // Recovering from extraUsage back to ok does not falsely emit "reset" either.
    expect(
      notices.observe(
        makeStatus('codex', [{ ...ok, observedAt: now + 4_000, resetsAt: resetsAt + 86_400_000 }]),
        now + 4_000,
      ),
    ).toEqual([])
  })
})

describe('LimitNotices accountKey isolation (#8060)', () => {
  it('keys email-less agents by their own agent id while deduplicating confirmed matching emails', () => {
    const notices = new LimitNotices()
    const now = 1_800_000_000_000
    const resetsAt = now + 3_600_000
    const ok: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 50,
      resetsAt,
      state: 'ok',
      observedAt: now,
    }
    const reached: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: now + 1_000,
    }

    const tokenAccount: AgentAccount = { kind: 'account', label: 'Claude', email: null }
    // Seed both email-less Claude agents (same label, different agent ids).
    expect(notices.observe(makeStatus('claude-code', [ok], tokenAccount), now)).toEqual([])
    expect(notices.observe(makeStatus('claude-code~token', [ok], tokenAccount), now)).toEqual([])

    // Both reach 100% independently and neither suppresses the other.
    const first = notices.observe(makeStatus('claude-code', [reached], tokenAccount), now + 1_000)
    const second = notices.observe(
      makeStatus('claude-code~token', [reached], tokenAccount),
      now + 1_000,
    )
    expect(first).toHaveLength(1)
    expect(second).toHaveLength(1)
    expect(first[0]!.key).toBe('claude-code:claude-code:seven_day')
    expect(second[0]!.key).toBe('claude-code:claude-code~token:seven_day')

    // Confirmed accounts with the same email (case-insensitive) share one key and dedupe.
    const aliceA: AgentAccount = {
      kind: 'account',
      label: 'Claude Max',
      email: 'Alice@Example.com',
    }
    const aliceB: AgentAccount = {
      kind: 'account',
      label: 'Claude Max',
      email: 'alice@example.com',
    }
    expect(notices.observe(makeStatus('claude-code~a', [ok], aliceA), now + 2_000)).toEqual([])
    expect(notices.observe(makeStatus('claude-code~b', [ok], aliceB), now + 2_000)).toEqual([])
    const dedupedA = notices.observe(makeStatus('claude-code~a', [reached], aliceA), now + 3_000)
    const dedupedB = notices.observe(makeStatus('claude-code~b', [reached], aliceB), now + 3_000)
    expect(dedupedA).toHaveLength(1)
    expect(dedupedA[0]!.key).toBe('claude-code:alice@example.com:seven_day')
    expect(dedupedB).toEqual([])

    // Gateway accounts key by agent id even if an email field is populated.
    const gateway: AgentAccount = {
      kind: 'gateway',
      label: 'Gateway',
      email: 'alice@example.com',
    }
    expect(notices.observe(makeStatus('claude-code~gw', [ok], gateway), now + 4_000)).toEqual([])
    const gwNotice = notices.observe(makeStatus('claude-code~gw', [reached], gateway), now + 5_000)
    expect(gwNotice).toHaveLength(1)
    expect(gwNotice[0]!.key).toBe('claude-code:claude-code~gw:seven_day')
  })
})
