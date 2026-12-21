// Codex's account and plan limits in Sarto's terms, with the labels codex-acp gave them.

import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { windowParts } from '@shared/plan-limits'
import { t } from '../i18n'
import type {
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  RateLimitSnapshot,
  RateLimitWindow,
} from './protocol'

const PLANS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
}

export function planName(plan: string | null | undefined): string | null {
  if (!plan || plan === 'unknown') return null
  return PLANS[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1)
}

export function chatGptPlanLabel(plan: string | null | undefined): string {
  const name = planName(plan)
  return name ? `ChatGPT ${name}` : 'ChatGPT'
}

export function mapAccount(response: GetAccountResponse): AgentAccount {
  const account = response.account
  if (!account) {
    return response.requiresOpenaiAuth
      ? { kind: 'none', label: t('codex.account.none'), email: null }
      : { kind: 'gateway', label: t('codex.account.gateway'), email: null }
  }
  switch (account.type) {
    case 'chatgpt': {
      return { kind: 'account', label: chatGptPlanLabel(account.planType), email: account.email }
    }
    case 'apiKey':
      return { kind: 'api_key', label: t('codex.account.apiKey'), email: null }
    case 'amazonBedrock':
      return { kind: 'external', label: 'AWS Bedrock', email: null }
    case 'gcp':
      return { kind: 'external', label: 'Google Cloud', email: null }
    default:
      return { kind: 'external', label: (account as { type: string }).type, email: null }
  }
}

export interface MappedRateLimits {
  limits: PlanLimit[]
  balances: ProviderBalance[]
  /** Whether the snapshot carried an explicit non-null `credits` object. */
  hasCreditsField: boolean
  /** Snapshot explicitly confirms usable credits (positive balance or unlimited, not depleted/capped). */
  creditsAvailable?: boolean
  /** Snapshot explicitly confirms credits cannot cover overage (none, zero, depleted, or spend-capped). */
  creditsUnavailable?: boolean
  /** Whether the snapshot explicitly reported the plan as blocked (e.g. `allowed === false` or `limitReached === true`). */
  planBlocked?: boolean
  /** Whether the snapshot comes from an authoritative full usage response (such as `/backend-api/wham/usage`). */
  authoritativeSpendControl?: boolean
}

const DAY_MINUTES = 24 * 60
const DEFAULT_POOL = 'codex'

const INCLUDED_PLAN_WINDOW_KINDS = new Set([
  'five_hour',
  'seven_day',
  'daily',
  'minutes',
  'hours',
  'days',
])

export function isIncludedPlanLimit(limit: Pick<PlanLimit, 'window' | 'label'>): boolean {
  const kind = windowParts(limit).kind
  return kind !== null && INCLUDED_PLAN_WINDOW_KINDS.has(kind)
}

function isSpendControlLimit(limit: Pick<PlanLimit, 'window' | 'label'>): boolean {
  const kind = windowParts(limit).kind
  return kind === 'monthly' || kind === 'budget'
}

export function isExhaustedPlanLimit(limit: Pick<PlanLimit, 'state' | 'usedPercent'>): boolean {
  return limit.state === 'reached' || (limit.usedPercent !== null && limit.usedPercent >= 100)
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function parseAmountString(
  value: string | null | undefined,
): { value: number; unit: string } | null {
  const text = nonEmptyString(value)
  if (!text) return null
  const match = /^\s*([$€£¥])?\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([A-Za-z]+)?\s*$/.exec(text)
  if (!match) return null
  const num = Number(match[2]!.replaceAll(',', ''))
  if (!Number.isFinite(num)) return null
  const symbol = match[1]
  const suffix = match[3]
  const unit =
    suffix ??
    (symbol === '$'
      ? 'USD'
      : symbol === '€'
        ? 'EUR'
        : symbol === '£'
          ? 'GBP'
          : symbol === '¥'
            ? 'CNY'
            : 'credits')
  return { value: num, unit }
}

function isPlanExplicitlyBlocked(snapshot: RateLimitSnapshot): boolean {
  return snapshot.allowed === false || snapshot.limitReached === true
}

function isPlanExplicitlyAllowed(snapshot: RateLimitSnapshot): boolean {
  return (
    snapshot.allowed === true &&
    snapshot.limitReached !== true &&
    !nonEmptyString(snapshot.rateLimitReachedType)
  )
}

function isSpendControlReached(snapshot: RateLimitSnapshot): boolean {
  return snapshot.spendControlReached === true
}

function isCreditsDepleted(snapshot: RateLimitSnapshot): boolean {
  return snapshot.credits?.overageLimitReached === true
}

function hasAvailableCredits(snapshot: RateLimitSnapshot): boolean {
  const credits = snapshot.credits
  if (
    !credits ||
    isCreditsDepleted(snapshot) ||
    isSpendControlReached(snapshot) ||
    nonEmptyString(snapshot.rateLimitReachedType) !== null
  ) {
    return false
  }
  if (credits.unlimited) return true
  if (!credits.hasCredits) return false
  const parsed = parseAmountString(credits.balance)
  // If balance is reported numerically, require > 0; if omitted while hasCredits is true, trust hasCredits.
  return parsed === null ? true : parsed.value > 0
}

function isCreditsExplicitlyUnavailable(snapshot: RateLimitSnapshot): boolean {
  if (isCreditsDepleted(snapshot) || isSpendControlReached(snapshot)) return true
  const credits = snapshot.credits
  if (!credits) return false
  if (credits.unlimited) return false
  if (!credits.hasCredits) return true
  const parsed = parseAmountString(credits.balance)
  return parsed !== null && parsed.value <= 0
}

/**
 * Covers exhausted included plan windows with `extraUsage: true` only when official quota data
 * confirms requests can continue on credits (explicitly allowed or unlimited credits) and neither
 * credits nor spend controls are depleted. Never suppresses blocks from a balance alone.
 */
function shouldCoverIncludedWithCredits(
  snapshot: RateLimitSnapshot,
  creditsAvailable: boolean,
): boolean {
  if (
    !creditsAvailable ||
    isPlanExplicitlyBlocked(snapshot) ||
    nonEmptyString(snapshot.rateLimitReachedType) !== null
  ) {
    return false
  }
  return isPlanExplicitlyAllowed(snapshot) || snapshot.credits?.unlimited === true
}

function applyCreditCoverage(limits: PlanLimit[]): void {
  for (let i = 0; i < limits.length; i += 1) {
    const item = limits[i]!
    if (isIncludedPlanLimit(item) && isExhaustedPlanLimit(item) && !item.extraUsage) {
      limits[i] = { ...item, state: 'reached', extraUsage: true }
    }
  }
}

const CODEX_LIMIT_ERROR_INFOS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
])

const CODEX_NON_LIMIT_ERROR_INFOS = new Set([
  'contextWindowExceeded',
  'unauthorized',
  'badRequest',
  'invalidRequest',
])

const NON_LIMIT_TURN_ERROR_RE =
  /\b(?:context_length_exceeded|context\s+window\s+exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|token\s+limit\s+exceeded\s+for\s+context|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket\s+hang\s+up|unauthorized|invalid\s+api\s+key)\b/i

const CODEX_LIMIT_REJECTION_MESSAGE_RE =
  /\b(?:usage\s+limit(?:\s+(?:reached|exceeded))?|rate\s+limit(?:\s+(?:reached|exceeded))?|quota\s+(?:reached|exceeded|exhausted)|insufficient_quota|exceeded\s+your\s+current\s+quota|out\s+of\s+credits?|credits?\s+(?:depleted|exhausted)|overage\s+limit(?:\s+(?:reached|exceeded))?|weekly\s+limit|5[- ]?hour\s+limit)\b|已达.*限额|限额已用完|积分(?:已用完|不足|耗尽)/i

const QUOTA_ERROR_TYPE_RE =
  /\b(?:rate_limit_error|rate_limit_exceeded|usage_limit_exceeded|insufficient_quota|quota_exceeded|overage_limit_reached)\b/i

function collectErrorMeta(
  value: unknown,
  out: { infos: unknown[]; statuses: number[]; texts: string[] },
  depth = 0,
): void {
  if (depth > 3 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value.trim()) out.texts.push(value)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if ('codexErrorInfo' in record && record.codexErrorInfo !== undefined) {
    out.infos.push(record.codexErrorInfo)
  }
  for (const statusKey of ['status', 'statusCode', 'httpStatusCode'] as const) {
    const status = record[statusKey]
    if (typeof status === 'number' && Number.isFinite(status)) out.statuses.push(status)
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    out.texts.push(record.message)
  }
  if (record.data !== undefined) {
    collectErrorMeta(record.data, out, depth + 1)
  }
  if (record.error !== undefined && typeof record.error === 'object') {
    collectErrorMeta(record.error, out, depth + 1)
  }
}

function matchesErrorInfoSet(info: unknown, set: ReadonlySet<string>): boolean {
  if (typeof info === 'string') return set.has(info)
  if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
    return Object.keys(info as Record<string, unknown>).some((key) => set.has(key))
  }
  return false
}

function matchesQuotaErrorData(data: unknown, depth = 0): boolean {
  if (depth > 3 || data === null || data === undefined) return false
  if (typeof data === 'string') return QUOTA_ERROR_TYPE_RE.test(data)
  if (typeof data !== 'object') return false
  const record = data as Record<string, unknown>
  for (const key of ['type', 'code', 'errorCode', 'reason'] as const) {
    if (typeof record[key] === 'string' && QUOTA_ERROR_TYPE_RE.test(record[key])) return true
  }
  if (record.error !== undefined && matchesQuotaErrorData(record.error, depth + 1)) return true
  if (record.data !== undefined && matchesQuotaErrorData(record.data, depth + 1)) return true
  return false
}

/**
 * Recognizes genuine Codex quota, rate-limit, or credit-exhaustion turn rejections so active
 * extra-usage coverage is revoked immediately when the backend starts rejecting requests again.
 */
export function isCodexLimitRejectionError(
  error: unknown,
  mapped?: { code?: string; message?: string; data?: unknown },
): boolean {
  if (mapped?.code === 'auth_required') return false
  const meta = { infos: [] as unknown[], statuses: [] as number[], texts: [] as string[] }
  collectErrorMeta(error, meta)
  if (mapped) collectErrorMeta(mapped, meta)

  if (meta.infos.some((info) => matchesErrorInfoSet(info, CODEX_LIMIT_ERROR_INFOS))) return true
  if (meta.infos.some((info) => matchesErrorInfoSet(info, CODEX_NON_LIMIT_ERROR_INFOS))) {
    return false
  }

  const combined = meta.texts.join('\n')
  if (combined && NON_LIMIT_TURN_ERROR_RE.test(combined)) return false

  if (meta.statuses.some((status) => status === 429 || status === 402)) return true
  if (matchesQuotaErrorData(mapped?.data)) return true
  return combined !== '' && CODEX_LIMIT_REJECTION_MESSAGE_RE.test(combined)
}

/** A window's id and label by its length, as Codex's own `/status` names it. */
function windowOf(minutes: number | null): { window: string; label: string } | null {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return null
  if (minutes === 300) return { window: 'five_hour', label: t('planWindow.five_hour') }
  if (minutes === 7 * DAY_MINUTES) return { window: 'seven_day', label: t('planWindow.seven_day') }
  if (minutes < 60) return { window: `${minutes}_minute`, label: `${minutes}-minute` }
  if (minutes < DAY_MINUTES) {
    const hours = Math.round(minutes / 60)
    return { window: `${hours}_hour`, label: `${hours}-hour` }
  }
  if (minutes < 7 * DAY_MINUTES) {
    const days = Math.round(minutes / DAY_MINUTES)
    return { window: `${days}_day`, label: `${days}-day` }
  }
  if (minutes <= 31 * DAY_MINUTES) return { window: 'monthly', label: t('planWindow.monthly') }
  return { window: 'annual', label: t('planWindow.annual') }
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
}

function mapWindow(
  window: RateLimitWindow | null,
  pool: string | null,
  now: number,
): PlanLimit | null {
  if (!window) return null
  const named = windowOf(window.windowDurationMins)
  if (!named) return null
  const used = Math.min(100, Math.max(0, window.usedPercent))
  return {
    window: pool ? `${slug(pool)}_${named.window}` : named.window,
    label: pool ? `${named.label} · ${pool}` : named.label,
    usedPercent: used,
    resetsAt: window.resetsAt === null ? null : window.resetsAt * 1000,
    state: used >= 100 ? 'reached' : 'ok',
    observedAt: now,
  }
}

function mapCreditsBalance(snapshot: RateLimitSnapshot): ProviderBalance | null {
  const credits = snapshot.credits
  if (!credits || credits.unlimited || !credits.hasCredits) return null
  const parsed = parseAmountString(credits.balance)
  if (!parsed || parsed.value <= 0) return null
  return { label: 'Balance', amount: parsed.value, currency: parsed.unit }
}

function mergeLimitList(target: PlanLimit[], incoming: readonly PlanLimit[]): void {
  for (const item of incoming) {
    const idx = target.findIndex((existing) => existing.window === item.window)
    if (idx === -1) target.push(item)
    else target[idx] = item
  }
}

function mergeBalanceList(target: ProviderBalance[], incoming: readonly ProviderBalance[]): void {
  for (const item of incoming) {
    const idx = target.findIndex(
      (existing) => existing.label === item.label && existing.currency === item.currency,
    )
    if (idx === -1) target.push(item)
    else target[idx] = item
  }
}

/** Maps one rate-limit snapshot into Sarto limits, credit balances, and credit coverage signals. */
export function mapRateLimitsSnapshot(snapshot: RateLimitSnapshot, now: number): MappedRateLimits {
  const id = snapshot.limitId ?? DEFAULT_POOL
  const pool = id === DEFAULT_POOL ? null : (snapshot.limitName ?? id)
  const limits: PlanLimit[] = []
  const pushUnique = (limit: PlanLimit | null): void => {
    if (!limit) return
    if (!limits.some((existing) => existing.window === limit.window)) limits.push(limit)
  }
  pushUnique(mapWindow(snapshot.primary, pool, now))
  pushUnique(mapWindow(snapshot.secondary, pool, now))

  const balance = mapCreditsBalance(snapshot)
  const creditsAvailable = hasAvailableCredits(snapshot)
  const creditsUnavailable = isCreditsExplicitlyUnavailable(snapshot)
  if (shouldCoverIncludedWithCredits(snapshot, creditsAvailable)) {
    applyCreditCoverage(limits)
  }
  return {
    limits,
    balances: balance ? [balance] : [],
    hasCreditsField: snapshot.credits !== undefined && snapshot.credits !== null,
    ...(creditsAvailable ? { creditsAvailable: true } : {}),
    ...(creditsUnavailable ? { creditsUnavailable: true } : {}),
    ...(isPlanExplicitlyBlocked(snapshot) ? { planBlocked: true } : {}),
  }
}

/** The windows of one limit pool; pools other than Codex's own are named in the label. */
export function mapRateLimits(snapshot: RateLimitSnapshot, now: number): PlanLimit[] {
  return mapRateLimitsSnapshot(snapshot, now).limits
}

/** Maps a full `account/rateLimits/read` response with multi-pool and top-level credits/allowance inheritance. */
export function mapRateLimitsResponse(
  response: Pick<
    GetAccountRateLimitsResponse,
    'rateLimits' | 'rateLimitsByLimitId' | 'ordinaryUsageAllowed'
  >,
  now: number,
): MappedRateLimits {
  const byId = response.rateLimitsByLimitId
    ? Object.values(response.rateLimitsByLimitId).filter((s) => s !== undefined)
    : []
  const rawSnapshots = byId.length > 0 ? byId : response.rateLimits ? [response.rateLimits] : []
  const top = response.rateLimits
  const topCredits = top?.credits ?? null
  const snapshots = rawSnapshots.map((snapshot) => {
    const id = snapshot.limitId ?? DEFAULT_POOL
    const shouldInheritAllowed =
      response.ordinaryUsageAllowed === true &&
      snapshot.allowed === undefined &&
      (byId.length === 0 || id === DEFAULT_POOL)
    const hasWindows = snapshot.primary != null || snapshot.secondary != null
    const shouldInheritCredits =
      byId.length > 0 && hasWindows && snapshot.credits == null && topCredits !== null
    const shouldInheritSpendControl =
      byId.length > 0 && snapshot.spendControlReached == null && top?.spendControlReached != null
    const shouldInheritReachedType =
      byId.length > 0 && snapshot.rateLimitReachedType == null && top?.rateLimitReachedType != null
    if (
      !shouldInheritAllowed &&
      !shouldInheritCredits &&
      !shouldInheritSpendControl &&
      !shouldInheritReachedType
    ) {
      return snapshot
    }
    return {
      ...snapshot,
      ...(shouldInheritAllowed ? { allowed: true } : {}),
      ...(shouldInheritCredits ? { credits: topCredits } : {}),
      ...(shouldInheritSpendControl ? { spendControlReached: top!.spendControlReached } : {}),
      ...(shouldInheritReachedType ? { rateLimitReachedType: top!.rateLimitReachedType } : {}),
    }
  })

  const limits: PlanLimit[] = []
  const balances: ProviderBalance[] = []
  let hasCreditsField = false
  let creditsAvailable = false
  let creditsUnavailable = false
  let planBlocked = false

  for (const snapshot of snapshots) {
    const mapped = mapRateLimitsSnapshot(snapshot, now)
    mergeLimitList(limits, mapped.limits)
    mergeBalanceList(balances, mapped.balances)
    if (mapped.hasCreditsField) hasCreditsField = true
    if (mapped.creditsAvailable) creditsAvailable = true
    if (mapped.creditsUnavailable) creditsUnavailable = true
    if (mapped.planBlocked) planBlocked = true
  }

  if (byId.length > 0 && top) {
    if (isPlanExplicitlyBlocked(top)) planBlocked = true
    if (isCreditsExplicitlyUnavailable(top)) creditsUnavailable = true
    else if (hasAvailableCredits(top)) creditsAvailable = true
    const hasTopPoolCredits = byId.some((s) => s.credits != null)
    if (!hasTopPoolCredits && top.credits != null) {
      hasCreditsField = true
      const topBalance = mapCreditsBalance(top)
      if (topBalance) mergeBalanceList(balances, [topBalance])
    }
  }

  if (creditsUnavailable) creditsAvailable = false

  return {
    limits,
    balances,
    hasCreditsField,
    ...(creditsAvailable ? { creditsAvailable: true } : {}),
    ...(creditsUnavailable ? { creditsUnavailable: true } : {}),
    ...(planBlocked ? { planBlocked: true } : {}),
  }
}

/** Prunes stale exhausted spend-control limits once included 5h/7d windows still have capacity. */
export function pruneStaleCodexSpendLimits(
  limits: readonly PlanLimit[],
  options?: { planBlocked?: boolean; now?: number },
): PlanLimit[] {
  if (options?.planBlocked === true) return [...limits]
  const now = options?.now
  const hasUsableIncluded = limits.some(
    (limit) =>
      isIncludedPlanLimit(limit) &&
      !isExhaustedPlanLimit(limit) &&
      (now === undefined || limit.resetsAt === null || limit.resetsAt > now),
  )
  if (!hasUsableIncluded) return [...limits]
  return limits.filter((limit) => !isSpendControlLimit(limit))
}

export interface MergeCodexWhamOptions {
  /**
   * Preserve previously confirmed `extraUsage: true` when `wham/usage` reports `planBlocked` for
   * included windows while usable credits are still available (for backends whose `rate_limit`
   * flags only reflect included quota rather than credit overage).
   */
  preserveExtraUsageWhenCreditsAvailable?: boolean
}

function withoutExtraUsage(limit: PlanLimit, observedAt?: number): PlanLimit {
  if (!limit.extraUsage) return limit
  const next = {
    ...limit,
    ...(observedAt !== undefined ? { observedAt: Math.max(limit.observedAt, observedAt) } : {}),
  }
  delete next.extraUsage
  return next
}

/**
 * Merges `/backend-api/wham/usage` limits, balances, and credit-coverage (`extraUsage`) updates
 * onto `account/rateLimits/read` results without dropping existing windows or injecting
 * non-blocking spend caps beside included 5h/7d windows that still have capacity.
 */
export function mergeCodexWhamSupplement(
  currentLimits: readonly PlanLimit[],
  currentBalances: readonly ProviderBalance[],
  supplement: MappedRateLimits,
  options?: MergeCodexWhamOptions,
): { limits: PlanLimit[]; balances: ProviderBalance[] } {
  let limits: PlanLimit[] = currentLimits.map((item) => ({ ...item }))
  const planBlocked = supplement.planBlocked === true
  const creditsUnavailable = supplement.creditsUnavailable === true
  const keepConfirmedExtraUsage =
    options?.preserveExtraUsageWhenCreditsAvailable === true &&
    supplement.creditsAvailable === true &&
    !creditsUnavailable
  const supplementObservedAt = supplement.limits.reduce(
    (max, item) => (item.observedAt > max ? item.observedAt : max),
    0,
  )

  if (
    creditsUnavailable ||
    (supplement.limits.length === 0 && planBlocked && !keepConfirmedExtraUsage)
  ) {
    limits = limits.map((item) =>
      withoutExtraUsage(item, supplementObservedAt > 0 ? supplementObservedAt : undefined),
    )
  }

  if (supplement.authoritativeSpendControl && !planBlocked) {
    const incomingWindows = new Set(supplement.limits.map((item) => item.window))
    limits = limits.filter(
      (existing) => !isSpendControlLimit(existing) || incomingWindows.has(existing.window),
    )
  }

  if (limits.length === 0) {
    limits = supplement.limits.map((item) => ({ ...item }))
  } else {
    for (const incoming of supplement.limits) {
      const exactIdx = limits.findIndex((existing) => existing.window === incoming.window)
      if (exactIdx !== -1) {
        const existing = limits[exactIdx]!
        if (isSpendControlLimit(incoming)) {
          if (incoming.observedAt >= existing.observedAt) {
            limits[exactIdx] = {
              ...existing,
              ...incoming,
              state:
                planBlocked && isExhaustedPlanLimit(incoming)
                  ? 'reached'
                  : !isExhaustedPlanLimit(incoming)
                    ? incoming.state
                    : existing.state,
            }
          }
        } else if (isIncludedPlanLimit(incoming)) {
          if (
            !isExhaustedPlanLimit(incoming) &&
            isExhaustedPlanLimit(existing) &&
            incoming.observedAt >= existing.observedAt
          ) {
            limits[exactIdx] = withoutExtraUsage(
              {
                ...existing,
                usedPercent: incoming.usedPercent,
                resetsAt: incoming.resetsAt ?? existing.resetsAt,
                state: incoming.state,
                observedAt: incoming.observedAt,
              },
              incoming.observedAt,
            )
          } else if (incoming.extraUsage === true && isExhaustedPlanLimit(existing)) {
            limits[exactIdx] = {
              ...existing,
              state: 'reached',
              extraUsage: true,
              observedAt: Math.max(existing.observedAt, incoming.observedAt),
            }
          } else if (
            existing.extraUsage === true &&
            !incoming.extraUsage &&
            planBlocked &&
            !keepConfirmedExtraUsage
          ) {
            limits[exactIdx] = withoutExtraUsage(existing, incoming.observedAt)
          }
        } else if (
          incoming.amount &&
          (!existing.amount || (!existing.amount.unit && incoming.amount.unit))
        ) {
          limits[exactIdx] = { ...existing, amount: incoming.amount }
        }
      } else if (!isSpendControlLimit(incoming) || planBlocked) {
        limits.push({ ...incoming })
      }
    }
  }

  limits = pruneStaleCodexSpendLimits(limits, { planBlocked })

  let balances: ProviderBalance[] = currentBalances.map((item) => ({ ...item }))
  if (supplement.balances.length > 0) {
    if (balances.length === 0) {
      balances = supplement.balances.map((item) => ({ ...item }))
    } else {
      mergeBalanceList(balances, supplement.balances)
    }
  } else if (supplement.hasCreditsField && (currentBalances.length === 0 || creditsUnavailable)) {
    balances = []
  }

  return { limits, balances }
}
