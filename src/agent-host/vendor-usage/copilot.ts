import type { AgentAccount } from '@shared/agent-host'
import { amountLimit, number, object, percentLimit, time, type VendorUsage } from './common'
import { requestBatchOverStdio } from './stdio-rpc'

/** Headless flags required by Copilot CLI's stdio JSON-RPC server. */
export const COPILOT_RPC_ARGS = ['--headless', '--no-auto-update', '--stdio'] as const

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const STDERR_SECRET_PATTERN =
  /\b(?:gh[pouasr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,})\b|Bearer\s+\S+/gi
const MAX_STDERR_LOG_CHARS = 300

/** Redacts common credentials from Copilot RPC stderr and collapses it to a bounded single line. */
export function sanitizeCopilotStderr(stderr: string): string {
  const cleaned = stderr.replace(STDERR_SECRET_PATTERN, '<redacted>').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= MAX_STDERR_LOG_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_STDERR_LOG_CHARS)}…`
}

export interface CopilotAuthSnapshot {
  account: AgentAccount | null
  signedOut: boolean
  /** `authInfo.copilotUser` object (without credentials), usable as a quota fallback when needed. */
  copilotUser: Record<string, unknown> | null
}

export interface CopilotStatusRead {
  usage: VendorUsage | null
  account: AgentAccount | null
  signedOut: boolean
  quotaError: string | null
  stderr: string
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function formatCopilotPlan(planValue: unknown, skuValue: unknown): string | null {
  const rawPlan = nonEmptyString(planValue)?.toLowerCase() ?? ''
  const rawSku = nonEmptyString(skuValue)?.toLowerCase() ?? ''
  const combined = rawPlan || rawSku
  if (!combined) return null
  if (
    rawPlan === 'free' ||
    rawPlan === 'free_limited' ||
    rawSku.includes('free_limited') ||
    rawSku.includes('copilot_free')
  ) {
    return 'Copilot Free'
  }
  if (
    rawPlan === 'pro_plus' ||
    rawPlan === 'individual_pro_plus' ||
    rawPlan === 'pro+' ||
    rawSku.includes('pro_plus')
  ) {
    return 'Copilot Pro+'
  }
  if (
    rawPlan === 'individual' ||
    rawPlan === 'pro' ||
    rawPlan === 'individual_pro' ||
    rawSku.includes('individual_pro')
  ) {
    return 'Copilot Pro'
  }
  if (rawPlan === 'business' || rawSku.includes('business')) {
    return 'Copilot Business'
  }
  if (rawPlan === 'enterprise' || rawSku.includes('enterprise')) {
    return 'Copilot Enterprise'
  }
  if (!rawPlan) return null
  const titled = rawPlan
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
  return titled.toLowerCase().startsWith('copilot') ? titled : `Copilot ${titled}`
}

/** Builds Copilot stdio RPC argv: strips `--acp` and appends headless flags without duplicates. */
export function copilotRpcArgs(baseArgs: string[]): string[] {
  const cleaned = baseArgs.filter((arg) => arg !== '--acp')
  const result = [...cleaned]
  for (const flag of COPILOT_RPC_ARGS) {
    if (!result.includes(flag)) result.push(flag)
  }
  return result
}

/**
 * Extracts non-sensitive account display info (plan, auth source, login/email) from
 * `account.getCurrentAuth`. Never reads, keeps, or forwards `token`, `apiKey`, `hmac`, etc.
 */
export function parseCopilotAuth(value: unknown): CopilotAuthSnapshot | null {
  const body = object(value)
  if (!body) return null
  const authInfo = object(body.authInfo)
  if (!authInfo) {
    if ('authInfo' in body || 'authErrors' in body || Object.keys(body).length === 0) {
      return { account: null, signedOut: true, copilotUser: null }
    }
    return null
  }

  const type = nonEmptyString(authInfo.type)
  const copilotUser = object(authInfo.copilotUser)
  const rawLogin = nonEmptyString(authInfo.login) ?? nonEmptyString(copilotUser?.login)
  const cleanedLogin = rawLogin?.replace(/^@+/, '') ?? null
  const email = cleanedLogin && EMAIL_PATTERN.test(cleanedLogin) ? cleanedLogin : null
  const handle = cleanedLogin && !email ? `@${cleanedLogin}` : null

  if (type === 'api-key') {
    return {
      account: { kind: 'api_key', label: 'API key', email },
      signedOut: false,
      copilotUser,
    }
  }

  const plan = formatCopilotPlan(copilotUser?.copilot_plan, copilotUser?.access_type_sku)
  if (plan) {
    return {
      account: {
        kind: 'account',
        label: handle ? `${plan} · ${handle}` : plan,
        email,
      },
      signedOut: false,
      copilotUser,
    }
  }

  const envVar = nonEmptyString(authInfo.envVar)
  let source: string
  if (type === 'gh-cli') {
    source = 'GitHub CLI'
  } else if (type === 'env') {
    source = envVar ?? 'GitHub Token'
  } else if (
    type === 'token' ||
    type === 'token-provider' ||
    type === 'copilot-api-token' ||
    type === 'hmac'
  ) {
    source = 'GitHub Token'
  } else {
    source = 'GitHub'
  }

  if (!type && !handle && !email) return null
  return {
    account: {
      kind: 'external',
      label: handle ? `${source} · ${handle}` : source,
      email,
    },
    signedOut: false,
    copilotUser,
  }
}

/**
 * Parses Copilot quota snapshots, supporting both Copilot SDK `account.getQuota` camelCase
 * fields (`quotaSnapshots` / `entitlementRequests` / `usedRequests` / `resetDate`) and legacy
 * snake_case fields (`quota_snapshots` / `entitlement` / `quota_remaining`).
 */
export function parseCopilotQuota(value: unknown, now: number): VendorUsage | null {
  const body = object(value)
  if (!body) return null
  const quota =
    object(body.quotaSnapshots) ?? object(body.quota_snapshots) ?? object(body.quota) ?? body
  const premium = object(quota.premium_interactions) ?? object(quota.premiumRequests)
  const credits = object(quota.ai_credits) ?? object(quota.aiCredits)

  const isUnlimited = (snapshot: Record<string, unknown> | null): boolean => {
    if (!snapshot) return false
    if (snapshot.isUnlimitedEntitlement === true || snapshot.unlimited === true) return true
    const entitlement = number(snapshot.entitlementRequests ?? snapshot.entitlement)
    return entitlement !== null && entitlement < 0
  }

  const selected = premium && (!isUnlimited(premium) || !credits) ? premium : credits
  if (!selected) return null
  const unit = selected === credits ? 'credits' : 'requests'

  if (isUnlimited(selected)) {
    return { limits: [], balances: [] }
  }

  const resetsAt = time(
    selected.resetDate ??
      selected.reset_date ??
      selected.quota_reset_at ??
      body.quota_reset_date_utc ??
      body.quota_reset_date ??
      body.resetDate,
  )
  const total = number(
    selected.entitlementRequests ?? selected.entitlement ?? selected.total ?? selected.limit,
  )
  const remainingPercent = number(selected.remainingPercentage ?? selected.percent_remaining)
  const used =
    number(selected.usedRequests ?? selected.used ?? selected.consumed) ??
    (() => {
      const remaining = number(selected.quota_remaining ?? selected.remaining)
      if (total !== null && remaining !== null) return Math.max(0, total - remaining)
      if (total !== null && total > 0 && remainingPercent !== null) {
        return Math.max(0, Math.min(total, Math.round(total * (1 - remainingPercent / 100))))
      }
      return null
    })()

  if (used !== null && total !== null && total > 0) {
    return {
      limits: [amountLimit('monthly', 'Monthly', used, total, unit, now, resetsAt)],
      balances: [],
    }
  }
  if (remainingPercent !== null) {
    return {
      limits: [percentLimit('monthly', 'Monthly', 100 - remainingPercent, now, resetsAt)],
      balances: [],
    }
  }
  return null
}

/**
 * Reads GitHub Copilot account info and monthly quota in a single short-lived
 * `--headless --no-auto-update --stdio` JSON-RPC session.
 */
export async function readCopilotStatus(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  timeoutMs = 20_000,
): Promise<CopilotStatusRead> {
  const { results, stderr } = await requestBatchOverStdio(
    command,
    copilotRpcArgs(args),
    env,
    [
      {
        method: 'connect',
        params: { clientInfo: { name: 'Sarto', version: '0.1.0' }, supportedTaskKinds: ['agent'] },
        fallbackOnMethodNotFound: { method: 'ping', params: {} },
      },
      { method: 'account.getCurrentAuth', params: {}, optional: true },
      { method: 'account.getQuota', params: {}, optional: true },
    ],
    timeoutMs,
  )

  const authStep = results[1]
  const quotaStep = results[2]
  const auth = authStep?.ok ? parseCopilotAuth(authStep.result) : null
  const quotaError = quotaStep && !quotaStep.ok ? quotaStep.error.message : null

  let usage: VendorUsage | null = null
  if (quotaStep?.ok) {
    usage = parseCopilotQuota(quotaStep.result, now)
  }
  if (!usage && auth?.copilotUser) {
    usage = parseCopilotQuota(auth.copilotUser, now)
  }

  const account = auth?.account ?? null
  if (usage && account) {
    usage = { ...usage, account }
  } else if (!usage && account?.kind === 'api_key') {
    // Non-GitHub BYOM API key auth has no Copilot plan quota; return empty quota with account.
    usage = { account, limits: [], balances: [] }
  }

  return {
    usage,
    account,
    signedOut: auth?.signedOut === true && !usage,
    quotaError,
    stderr,
  }
}

/** Compatibility entry point returning `VendorUsage` with quota and account info. */
export async function readCopilotQuota(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  timeoutMs = 20_000,
): Promise<VendorUsage | null> {
  const status = await readCopilotStatus(command, args, env, now, timeoutMs)
  if (status.usage) return status.usage
  if (status.quotaError) throw new Error(status.quotaError)
  return null
}
