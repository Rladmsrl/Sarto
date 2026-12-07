// When a session's prompt cache expires: from the lifetime the agent's own transcript gives,
// else estimated from the shortest retention the agent's provider documents for its model.

import type { AgentAccount } from './agent-host'
import type { LastRequest } from './model-requests'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type PromptCache,
  type SessionView,
} from './thread'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** Below this many tokens read again, an expired cache costs too little to warn about. */
export const CACHE_NOTICE_MIN_TOKENS = 20_000

/**
 * The shortest time a provider documents keeping a prompt cache after its last use, or null.
 * Checked on 2026-10-24: OpenAI keeps it at least 30 minutes for GPT-5.5 and later, and 5 to 10
 * minutes of inactivity for earlier models; Anthropic 5 minutes unless a request asks for an hour.
 */
function documentedTtl(provider: string | null, model: string | null): number | null {
  if (provider === 'anthropic') return 5 * MINUTE
  if (provider !== 'openai') return null
  return model !== null && isGpt55OrLater(model) ? 30 * MINUTE : 5 * MINUTE
}

/**
 * From the version in the model's name, after OpenCode's provider if any: "gpt-5.6-sol/high",
 * "openai/gpt-6".
 */
function isGpt55OrLater(model: string): boolean {
  const version = /^(?:[^/]+\/)?gpt-(\d+)(?:\.(\d+))?/i.exec(model)
  if (!version) return false
  const major = Number(version[1])
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 5)
}

function isClaudeModel(model: string): boolean {
  return /^(?:[^/]+\/)?claude-/i.test(model)
}

/** Built-in Claude Code model aliases (e.g. "default", "opus", "sonnet[1m]"). */
function isClaudeCodeAlias(model: string): boolean {
  return /^(?:default|opus|sonnet|haiku|fable|opusplan)(?:\[[^\]]*\])?$/i.test(model)
}

export interface CacheExpiry {
  lastRequestAt: number
  /** How long the cache lasts after a request, or null when nothing says. */
  ttl: number | null
  expiresAt: number | null
  /** The lifetime is the provider's documented minimum, not the agent's own. */
  estimate: boolean
}

/** A cache whose lifetime is known, so it has a moment it expires. */
export type KnownExpiry = CacheExpiry & { ttl: number; expiresAt: number }

export interface CacheHit {
  at: number
  cacheRead: number
  cacheWrite: number | null
  uncachedInput: number
  totalInput: number
  share: number
}

/** Last step folded into `TurnCacheTotals`, used to replace incremental updates for the same request. */
export interface TurnCacheStep {
  at: number
  input: number
  cacheRead: number
  cacheWrite: number | null
}

/**
 * Cumulative main-thread prompt cache totals across requests in a single turn. Aggregating across
 * the whole turn exposes cold initial steps that a last-request-only reading hides behind a late
 * tool-call hit.
 */
export interface TurnCacheTotals {
  /** Session `turnStartedAt` this accumulator belongs to. */
  since: number | null
  /** Timestamp of the latest request folded into these totals. */
  at: number
  /** Sum of uncached input tokens across requests in the turn. */
  input: number
  /** Sum of cache-read tokens across requests in the turn. */
  cacheRead: number
  /** Sum of cache-write tokens across requests in the turn, or null when unreported. */
  cacheWrite: number | null
  /** Distinct model requests folded into this turn. */
  requests: number
  /** Latest folded step so in-flight patches for the same `at` replace instead of double-counting. */
  lastStep?: TurnCacheStep
}

export type CachePhase = 'warm' | 'ending' | 'expired'

/** The cache's last minutes, when the session warns: five of an hour, one of less. */
export function endingWindow(ttl: number): number {
  return ttl >= HOUR ? 5 * MINUTE : MINUTE
}

/**
 * The provider whose retention applies. Claude Code runs on Anthropic's prompt cache unless
 * pointed at a non-Claude model through a third-party gateway, so it falls back to Anthropic's
 * documented minimum when the transcript has no explicit ephemeral TTL. Codex reports a model
 * provider other than OpenAI as a gateway account, and Bedrock as an external one, so Codex is
 * OpenAI only on a ChatGPT account or an OpenAI API key. Antigravity runs Claude models on
 * Anthropic's prompt cache; Gemini uses implicit server-managed caching with no fixed TTL.
 * OpenCode and Pi name the provider in the model (`provider/model`).
 */
function providerOf(
  agentId: AgentId,
  model: string | null,
  account: AgentAccount | null,
): string | null {
  const harness = harnessOf(agentId)
  if (harness === 'claude-code') {
    if (account?.kind === 'gateway') return null
    return model === null || isClaudeModel(model) || isClaudeCodeAlias(model) ? 'anthropic' : null
  }
  if (harness === 'codex') {
    return account?.kind === 'account' || account?.kind === 'api_key' ? 'openai' : null
  }
  if (harness === 'antigravity') {
    return model !== null && isClaudeModel(model) ? 'anthropic' : null
  }
  if ((harness !== 'opencode' && harness !== 'pi') || model === null) return null
  const slash = model.indexOf('/')
  if (slash <= 0) return null
  const provider = model.slice(0, slash).toLowerCase()
  return provider === 'openai-codex' ? 'openai' : provider
}

/**
 * Cache hit breakdown from a main-thread request, or null when the request lacks reliable input
 * and cache-read counts. Works both for in-flight requests once input counts arrive (preventing
 * tray flicker during streaming) and completed requests.
 */
export function cacheHitOf(lastRequest: LastRequest | null | undefined): CacheHit | null {
  if (!lastRequest || lastRequest.input === null || lastRequest.cacheRead === null) {
    return null
  }
  const cacheWrite = lastRequest.cacheWrite
  const totalInput = lastRequest.input + lastRequest.cacheRead + (cacheWrite ?? 0)
  if (totalInput <= 0) return null
  return {
    at: lastRequest.at,
    cacheRead: lastRequest.cacheRead,
    cacheWrite,
    uncachedInput: lastRequest.input,
    totalInput,
    share: lastRequest.cacheRead / totalInput,
  }
}

/**
 * Folds a main-thread request into the turn's cumulative cache totals, replacing the previous
 * contribution when an incremental update arrives for the same request (`at`). Returns null when
 * the request carries no usable cache-read count.
 */
export function addTurnCacheSample(
  previous: TurnCacheTotals | null | undefined,
  request: LastRequest | null | undefined,
  turnSince: number | null,
): TurnCacheTotals | null {
  const hit = cacheHitOf(request)
  if (!hit || !request) return null
  const step: TurnCacheStep = {
    at: request.at,
    input: hit.uncachedInput,
    cacheRead: hit.cacheRead,
    cacheWrite: hit.cacheWrite,
  }
  const sameTurn =
    previous !== null &&
    previous !== undefined &&
    (turnSince !== null
      ? previous.since === turnSince
      : previous.since === null && previous.lastStep?.at === step.at)
  if (!sameTurn) {
    return {
      since: turnSince,
      at: step.at,
      input: step.input,
      cacheRead: step.cacheRead,
      cacheWrite: step.cacheWrite,
      requests: 1,
      lastStep: step,
    }
  }
  if (previous.lastStep && previous.lastStep.at === step.at) {
    if (previous.requests === 1) {
      return {
        since: turnSince,
        at: step.at,
        input: step.input,
        cacheRead: step.cacheRead,
        cacheWrite: step.cacheWrite,
        requests: 1,
        lastStep: step,
      }
    }
    const baseInput = Math.max(0, previous.input - previous.lastStep.input)
    const baseRead = Math.max(0, previous.cacheRead - previous.lastStep.cacheRead)
    const baseWrite =
      previous.cacheWrite !== null
        ? Math.max(0, previous.cacheWrite - (previous.lastStep.cacheWrite ?? 0))
        : null
    const nextWrite =
      baseWrite === null && step.cacheWrite === null
        ? null
        : (baseWrite ?? 0) + (step.cacheWrite ?? 0)
    return {
      since: turnSince,
      at: step.at,
      input: baseInput + step.input,
      cacheRead: baseRead + step.cacheRead,
      cacheWrite: nextWrite,
      requests: previous.requests,
      lastStep: step,
    }
  }
  const nextWrite =
    previous.cacheWrite === null && step.cacheWrite === null
      ? null
      : (previous.cacheWrite ?? 0) + (step.cacheWrite ?? 0)
  return {
    since: turnSince,
    at: step.at,
    input: previous.input + step.input,
    cacheRead: previous.cacheRead + step.cacheRead,
    cacheWrite: nextWrite,
    requests: previous.requests + 1,
    lastStep: step,
  }
}

/** Cumulative cache hit breakdown for the active/latest turn, or null when empty. */
export function turnCacheHitOf(
  turnCache: TurnCacheTotals | null | undefined,
): (CacheHit & { requests: number }) | null {
  if (!turnCache || turnCache.requests <= 0) return null
  const totalInput = turnCache.input + turnCache.cacheRead + (turnCache.cacheWrite ?? 0)
  if (totalInput <= 0) return null
  return {
    at: turnCache.at,
    cacheRead: turnCache.cacheRead,
    cacheWrite: turnCache.cacheWrite,
    uncachedInput: turnCache.input,
    totalInput,
    share: turnCache.cacheRead / totalInput,
    requests: turnCache.requests,
  }
}

/** `model` is the session's model option and `account` the one its agent last reported. */
export function expiryOf(
  agentId: AgentId,
  cache: PromptCache | null | undefined,
  model: string | null,
  account: AgentAccount | null,
): CacheExpiry | null {
  if (!cache) return null
  const { lastRequestAt, ttl } = cache
  if (ttl !== null) return { lastRequestAt, ttl, expiresAt: lastRequestAt + ttl, estimate: false }
  const documented = documentedTtl(providerOf(agentId, model, account), model)
  if (documented === null) return { lastRequestAt, ttl: null, expiresAt: null, estimate: false }
  return { lastRequestAt, ttl: documented, expiresAt: lastRequestAt + documented, estimate: true }
}

/** The session's model option, as `expiryOf` takes it. */
export function modelOption(config: readonly ConfigOption[]): string | null {
  const model = config.find((option) => option.category === 'model')?.value
  return typeof model === 'string' ? model : null
}

export function cacheExpiry(
  session: Pick<SessionView, 'agentId' | 'config' | 'usage'>,
  account: AgentAccount | null,
): CacheExpiry | null {
  return expiryOf(session.agentId, session.usage?.cache, modelOption(session.config), account)
}

export function knownExpiry(expiry: CacheExpiry | null): KnownExpiry | null {
  if (!expiry || expiry.ttl === null || expiry.expiresAt === null) return null
  return { ...expiry, ttl: expiry.ttl, expiresAt: expiry.expiresAt }
}

/**
 * Only returns a known expiry when backed by an authoritative agent-reported TTL (`estimate: false`),
 * used by the composer tray so estimated provider minimums do not display a misleading live stopwatch.
 */
export function authoritativeExpiry(expiry: CacheExpiry | null): KnownExpiry | null {
  const known = knownExpiry(expiry)
  return known && !known.estimate ? known : null
}

/** `ending` is the cache's `endingWindow`. */
export function cachePhase(expiresAt: number, ending: number, now: number): CachePhase {
  if (now >= expiresAt) return 'expired'
  return expiresAt - now <= ending ? 'ending' : 'warm'
}

/** How long until the phase changes, or null once the cache has expired. */
export function nextPhaseIn(expiresAt: number, ending: number, now: number): number | null {
  const left = expiresAt - now
  if (left <= 0) return null
  return left > ending ? left - ending : left
}
