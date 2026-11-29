// What leaves the computer for the game service: the agent host's work facts, cut down to the game's
// facts. Session and plan ids become opaque references keyed by a secret that never leaves this
// computer, model names the price snapshot does not list become `custom`, and nothing else of the
// session goes with them.

import { createHmac } from 'node:crypto'
import type { GameFact, TodoFact, TurnFact, WorkInterval } from '@sarto/wire/game'
import { priceKey } from '@sarto/wire/prices'
import { harnessOf, isHarnessId } from '@shared/agents'
import type { WorkFact } from '@shared/work-facts'

export interface FactContext {
  /** The secret the opaque references are made with; per data folder, never sent. */
  secret: string
  /** Model names the public price snapshot lists. */
  knownModels: ReadonlySet<string>
  nextSeq(): number
  /** The local hour of a time, for the late-night easter egg; no time zone is sent. */
  localHour(at: number): number
}

function ref(secret: string, kind: string, value: string): string {
  return createHmac('sha256', secret).update(`${kind}\0${value}`).digest('base64url').slice(0, 22)
}

/** The turn's time from start to end, with the waits cut out and marked as waiting. */
export function intervalsOf(
  start: number,
  end: number,
  waits: { start: number; end: number }[],
): WorkInterval[] {
  const out: WorkInterval[] = []
  let cursor = start
  const sorted = waits
    .map((w) => ({ start: Math.max(start, w.start), end: Math.min(end, w.end) }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start)
  for (const wait of sorted) {
    if (wait.start > cursor) out.push({ start: cursor, end: wait.start, state: 'work' })
    const from = Math.max(cursor, wait.start)
    if (wait.end > from) out.push({ start: from, end: wait.end, state: 'waiting' })
    cursor = Math.max(cursor, wait.end)
  }
  if (end > cursor) out.push({ start: cursor, end, state: 'work' })
  return out
}

const MAX_INTERVALS = 500
const MAX_MODELS = 32
const MAX_STEP_INDEX = 10_000

/** Coalesces adjacent intervals of the same state and trims excess entries to stay wire-valid. */
function capIntervals(intervals: WorkInterval[]): WorkInterval[] {
  if (intervals.length <= MAX_INTERVALS) return intervals
  const kept = intervals.slice(0, MAX_INTERVALS - 1)
  const tail = intervals.slice(MAX_INTERVALS - 1)
  const last = tail[tail.length - 1]!
  kept.push({ start: tail[0]!.start, end: last.end, state: 'work' })
  return kept
}

function safeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(value))
}

export function toGameFacts(facts: WorkFact[], context: FactContext): GameFact[] {
  const out: GameFact[] = []
  for (const fact of facts) {
    if (fact.kind !== 'turn.completed' && fact.kind !== 'todo.step') continue
    const harness = harnessOf(fact.agentId)
    if (!isHarnessId(harness)) continue
    if (fact.kind === 'todo.step') {
      const at = safeInt(fact.at)
      const stepIndex = safeInt(fact.stepIndex)
      if (at <= 0 || stepIndex > MAX_STEP_INDEX) continue
      const hour = context.localHour(at)
      const todo: TodoFact = {
        id: ref(context.secret, 'fact', fact.id),
        at,
        seq: context.nextSeq(),
        sessionRef: ref(context.secret, 'session', fact.sessionId),
        harness,
        nightLocal: hour >= 1 && hour < 5,
        type: 'todo',
        planRef: ref(context.secret, 'plan', `${fact.sessionId}\0${fact.planRef}`),
        planVersion: 1,
        stepIndex,
        ...(fact.planCompleted ? { planCompleted: true } : {}),
      }
      out.push(todo)
      continue
    }
    const start = safeInt(fact.start)
    const end = safeInt(fact.end)
    if (start <= 0 || end <= start) continue
    const intervals = capIntervals(
      intervalsOf(
        start,
        end,
        fact.waits
          .map((w) => ({ start: safeInt(w.start), end: safeInt(w.end) }))
          .filter((w) => w.start > 0 && w.end > w.start),
      ),
    )
    if (intervals.length === 0) continue
    const mergedModels = new Map<
      string,
      { input: number; output: number; thought: number; cacheRead: number; cacheWrite: number }
    >()
    for (const m of fact.models) {
      const key = priceKey(m.model)
      const modelName = key && context.knownModels.has(key) ? key : 'custom'
      const prev = mergedModels.get(modelName) ?? {
        input: 0,
        output: 0,
        thought: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }
      prev.input = safeInt(prev.input + safeInt(m.tokens.input))
      prev.output = safeInt(prev.output + safeInt(m.tokens.output))
      prev.thought = safeInt(prev.thought + safeInt(m.tokens.thought))
      prev.cacheRead = safeInt(prev.cacheRead + safeInt(m.tokens.cacheRead))
      prev.cacheWrite = safeInt(prev.cacheWrite + safeInt(m.tokens.cacheWrite))
      mergedModels.set(modelName, prev)
    }
    const models = [...mergedModels.entries()]
      .slice(0, MAX_MODELS)
      .map(([model, tokens]) => ({ model, tokens }))
    const hour = context.localHour(end)
    const turn: TurnFact = {
      id: ref(context.secret, 'fact', fact.id),
      at: end,
      seq: context.nextSeq(),
      sessionRef: ref(context.secret, 'session', fact.sessionId),
      harness,
      nightLocal: hour >= 1 && hour < 5,
      type: 'turn',
      ok: fact.ok,
      intervals,
      workSeconds: {
        think: safeInt(fact.workSeconds.think),
        scan: safeInt(fact.workSeconds.scan),
        command: safeInt(fact.workSeconds.command),
        edit: safeInt(fact.workSeconds.edit),
      },
      models,
    }
    out.push(turn)
  }
  return out
}
