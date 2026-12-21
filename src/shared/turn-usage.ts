// A turn's cost and its tokens by model, stored on the turn's `turn_end` entry.

import type { AgentAccount, PlanLimit } from './agent-host'
import { harnessOf, type AgentId } from './agents'

/** One model's tokens and cost in a turn. */
export interface TurnModelUsage {
  /** Normalized, as the usage database names it; '' when unknown. */
  model: string
  /** Input tokens neither read from nor written to the prompt cache. */
  input: number
  output: number
  /** Only where the agent reports reasoning apart from output. */
  reasoning?: number
  cacheRead: number
  cacheWrite: number
  /** In dollars at API prices; null when the model has no price. */
  costUsd: number | null
}

export interface TurnUsage {
  /** One per model the turn used, the costliest first. */
  models: TurnModelUsage[]
  /** The priced models' sum; null when none has a price. */
  costUsd: number | null
  /** Some models were priced and at least one was not, so `costUsd` leaves it out. */
  partialCost?: true
  /**
   * Whether the turn ran on a subscription, so the cost is an estimate rather than a charge.
   * Absent when unknown, as for a turn read back from the usage database.
   */
  subscription?: boolean
  /** The day of the price list the costs come from, as YYYY-MM-DD. */
  pricesAsOf?: string
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isTurnModelUsage(value: unknown): value is TurnModelUsage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return (
    typeof raw.model === 'string' &&
    isCount(raw.input) &&
    isCount(raw.output) &&
    (raw.reasoning === undefined || isCount(raw.reasoning)) &&
    isCount(raw.cacheRead) &&
    isCount(raw.cacheWrite) &&
    (raw.costUsd === null || isCount(raw.costUsd))
  )
}

export function isTurnUsage(value: unknown): value is TurnUsage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.models) || raw.models.length === 0) return false
  if (!raw.models.every(isTurnModelUsage)) return false
  if (raw.costUsd !== null && !isCount(raw.costUsd)) return false
  if (raw.partialCost !== undefined && raw.partialCost !== true) return false
  if (raw.subscription !== undefined && typeof raw.subscription !== 'boolean') return false
  if (raw.pricesAsOf !== undefined && typeof raw.pricesAsOf !== 'string') return false
  return true
}

/** A model's tokens, with reasoning reported apart from output. */
export function turnModelTotalTokens(
  model: Pick<TurnModelUsage, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
): number {
  return model.input + model.output + (model.reasoning ?? 0) + model.cacheRead + model.cacheWrite
}

/**
 * Whether the agent bills a subscription rather than API rates; undefined when it cannot tell.
 * A DeepSeek platform account is a pay-as-you-go balance, not a subscription.
 */
export function isSubscriptionAccount(
  agentId: AgentId,
  account: Pick<AgentAccount, 'kind'> | null | undefined,
  limits?: readonly Pick<PlanLimit, 'window'>[] | null,
): boolean | undefined {
  if (account && account.kind !== 'none') {
    return account.kind === 'account' ? harnessOf(agentId) !== 'deepseek' : false
  }
  if (limits && limits.length > 0) return true
  return undefined
}

export interface SessionCostLike {
  amount: number
  currency: string
  source?: 'reported' | 'estimated'
}

/** Whether a session cost carries a finite non-negative amount and a non-empty currency/unit. */
export function hasValidSessionCost(
  cost: SessionCostLike | null | undefined,
): cost is SessionCostLike {
  return (
    cost !== null &&
    cost !== undefined &&
    typeof cost.amount === 'number' &&
    Number.isFinite(cost.amount) &&
    cost.amount >= 0 &&
    typeof cost.currency === 'string' &&
    cost.currency.trim() !== ''
  )
}

/**
 * Whether a session cost is a protocol-level zero placeholder rather than a real billed zero:
 * OpenCode always emits `cost: 0` for unpriced models, custom providers, or subscriptions, so it
 * must not be treated as a confirmed `$0.00` reported cost.
 */
export function isPlaceholderSessionCost(
  cost: SessionCostLike | null | undefined,
  agentId?: AgentId | null,
): boolean {
  if (!hasValidSessionCost(cost)) return false
  if (cost.source === 'estimated') return false
  return Boolean(agentId && harnessOf(agentId) === 'opencode' && cost.amount === 0)
}

/** Whether a session cost is a trusted protocol-reported cost (excluding estimates and OpenCode zero placeholders). */
export function hasReportedSessionCost(
  cost: SessionCostLike | null | undefined,
  agentId?: AgentId | null,
): cost is SessionCostLike {
  return (
    hasValidSessionCost(cost) &&
    cost.source !== 'estimated' &&
    !isPlaceholderSessionCost(cost, agentId)
  )
}
