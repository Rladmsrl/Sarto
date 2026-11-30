// Sarto's own record: a turn's rows, one per model, from what its agent reported.

import type { AgentId, TokenTotals, TurnModelUsage, TurnUsage } from '@shared/thread'
import { turnModelTotalTokens } from '@shared/turn-usage'
import type { ModelPrices } from '@shared/usage-prices'
import type { ModelTokens } from '../connection'
import { normalizeModel, type UsageRow } from './model'

/** Agents whose output leaves the reasoning out, so the total adds it (OpenCode's own does). */
const REASONING_APART: ReadonlySet<AgentId> = new Set(['opencode'])

export interface RecordedTurn {
  /** Sarto's session id. */
  sessionId: string
  acpSessionId: string
  agentId: AgentId
  project: string | null
  /** The turn's `turn_end` entry, which makes the key unique. */
  turnEntryId: string
  at: number
  tokens: TokenTotals | null
  /** `_meta.quota.model_usage`; preferred, since it counts Claude Code's subagents. */
  models: ModelTokens[]
  /** The session's model at the turn's end, for an agent that names none per turn. */
  model: string | null
}

/** What every key of a session's rows starts with. */
export function turnKeyPrefix(sessionId: string): string {
  return `ob:${sessionId}:`
}

export function recordRows(turn: RecordedTurn): UsageRow[] {
  const reported: ModelTokens[] =
    turn.models.length > 0
      ? turn.models
      : turn.tokens
        ? [{ model: turn.model ?? '', tokens: turn.tokens }]
        : []
  const apart = REASONING_APART.has(turn.agentId)
  const rows = new Map<string, UsageRow>()
  for (const { model: name, tokens } of reported) {
    const model = normalizeModel(name)
    const key = turnKeyPrefix(turn.sessionId) + `${turn.turnEntryId}:${model}`
    const row = rows.get(key) ?? {
      key,
      source: 'sarto' as const,
      agentId: turn.agentId,
      sessionId: turn.acpSessionId,
      project: turn.project,
      model,
      at: turn.at,
      input: 0,
      output: 0,
      reasoning: apart ? 0 : null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 0,
    }
    row.input += tokens.input
    row.output += tokens.output
    if (row.reasoning !== null) row.reasoning += tokens.thought ?? 0
    row.cacheRead += tokens.cacheRead ?? 0
    row.cacheWrite += tokens.cacheWrite ?? 0
    rows.set(key, row)
  }
  const recorded = [...rows.values()].filter(
    (row) => row.input + row.output + (row.reasoning ?? 0) + row.cacheRead + row.cacheWrite > 0,
  )
  // The page counts turns by one row each; the models of a turn share its time and key prefix.
  if (recorded[0]) recorded[0].turn = 1
  return recorded
}

/**
 * The `turn_end` entry id in a row's key, `ob:<sessionId>:<turnEntryId>:<model>`, cut by the row's
 * model, so a colon in the entry id or the model name stays where it is.
 */
export function parseTurnEntryId(key: string, sessionId: string, model: string): string | null {
  const prefix = turnKeyPrefix(sessionId)
  const suffix = `:${model}`
  if (!key.startsWith(prefix) || !key.endsWith(suffix)) return null
  if (key.length <= prefix.length + suffix.length) return null
  return key.slice(prefix.length, key.length - suffix.length)
}

export type TurnRow = Pick<
  UsageRow,
  'model' | 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h'
>

/** A row's cost in dollars at these prices, as the usage database's sums value it. */
export function rowCost(row: TurnRow, prices: ModelPrices): number | null {
  const write1h = Math.min(Math.max(0, row.cacheWrite1h), Math.max(0, row.cacheWrite))
  const cost =
    row.input * prices.input +
    (row.output + (row.reasoning ?? 0)) * prices.output +
    row.cacheRead * prices.cacheRead +
    (row.cacheWrite - write1h) * prices.cacheWrite +
    write1h * (prices.cacheWrite1h ?? prices.cacheWrite)
  return Number.isFinite(cost) && cost >= 0 ? cost : null
}

/**
 * A turn's usage from its rows: one entry per model, priced by `price`, the costliest first;
 * null when the turn used no tokens.
 */
export function buildTurnUsage(
  rows: readonly TurnRow[],
  price: (model: string) => ModelPrices | null,
  options: { subscription?: boolean; pricesAsOf?: string } = {},
): TurnUsage | null {
  const grouped = new Map<string, TurnModelUsage & { reasoning: number; unpriced: boolean }>()
  for (const row of rows) {
    const reasoning = row.reasoning ?? 0
    if (row.input + row.output + reasoning + row.cacheRead + row.cacheWrite <= 0) continue
    const prices = price(row.model)
    const cost = prices ? rowCost(row, prices) : null
    const item = grouped.get(row.model)
    if (!item) {
      grouped.set(row.model, {
        model: row.model,
        input: row.input,
        output: row.output,
        reasoning,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        costUsd: cost,
        unpriced: cost === null,
      })
      continue
    }
    item.input += row.input
    item.output += row.output
    item.reasoning += reasoning
    item.cacheRead += row.cacheRead
    item.cacheWrite += row.cacheWrite
    if (cost === null) item.unpriced = true
    else item.costUsd = (item.costUsd ?? 0) + cost
  }
  if (grouped.size === 0) return null

  let total: number | null = null
  let unpriced = false
  const models: TurnModelUsage[] = []
  for (const { reasoning, unpriced: missing, ...item } of grouped.values()) {
    if (missing) unpriced = true
    if (item.costUsd !== null) total = (total ?? 0) + item.costUsd
    models.push({ ...item, ...(reasoning > 0 ? { reasoning } : {}) })
  }
  models.sort(
    (a, b) =>
      (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
      turnModelTotalTokens(b) - turnModelTotalTokens(a) ||
      a.model.localeCompare(b.model),
  )
  return {
    models,
    costUsd: total,
    ...(total !== null && unpriced ? { partialCost: true as const } : {}),
    ...(options.subscription !== undefined ? { subscription: options.subscription } : {}),
    ...(total !== null && options.pricesAsOf ? { pricesAsOf: options.pricesAsOf } : {}),
  }
}
