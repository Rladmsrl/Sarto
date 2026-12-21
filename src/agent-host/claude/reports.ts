// What Claude Code answers about the account, its plan limits and a session's context, in
// Sarto's terms. Claude Code works each out itself, without a request to the model.

import { isAbsolute, relative, sep } from 'node:path'
import type { AgentAccount, ContextBreakdown, ContextList, PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { WINDOW_LABELS } from '../session-updates'
import type { AccountInfo, ContextUsageAnswer, UsageAnswer, UsageWindow } from './sdk'

type ContextBreakdownWithAutoCompact = ContextBreakdown & { autoCompactWindow?: number }

function settingsEnvValue(
  settings: Record<string, unknown>,
  name: string,
  platform: Platform,
): { found: boolean; value: string | null } {
  const raw = settings.env
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { found: false, value: null }
  }
  const record = raw as Record<string, unknown>
  let entry: unknown = undefined
  let found = false
  if (Object.prototype.hasOwnProperty.call(record, name) && record[name] !== undefined) {
    found = true
    entry = record[name]
  } else if (platform === 'win32') {
    const upper = name.toUpperCase()
    for (const [key, value] of Object.entries(record)) {
      if (key.toUpperCase() === upper && value !== undefined) {
        found = true
        entry = value
        break
      }
    }
  }
  if (!found) return { found: false, value: null }
  if (typeof entry !== 'string') return { found: true, value: null }
  const trimmed = entry.trim()
  return { found: true, value: trimmed !== '' ? trimmed : null }
}

function effectiveClaudeEnv(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  name: string,
  platform: Platform,
): string | null {
  const fromSettings = settingsEnvValue(settings, name, platform)
  if (fromSettings.found) return fromSettings.value
  const fromEnv = getEnv(env, name, platform)
  if (typeof fromEnv !== 'string') return null
  const trimmed = fromEnv.trim()
  return trimmed !== '' ? trimmed : null
}

/**
 * Whether Claude Code's effective environment supplies an OAuth token directly
 * (`CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`).
 */
export function hasClaudeOAuthToken(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  return (
    effectiveClaudeEnv(env, settings, 'CLAUDE_CODE_OAUTH_TOKEN', platform) !== null ||
    effectiveClaudeEnv(env, settings, 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', platform) !== null
  )
}

const EXTERNAL_PROVIDERS: Record<string, string> = {
  bedrock: 'AWS Bedrock',
  vertex: 'Google Vertex AI',
  foundry: 'Azure AI Foundry',
  anthropicAws: 'Anthropic on AWS',
  anthropicGoogleCloud: 'Anthropic on Google Cloud',
  mantle: 'Mantle',
}

/** The plan with exactly one "Claude": an older CLI reports `max`, a newer one `Claude Max`. */
function planLabel(plan: string): string {
  const titled = plan.replace(/\S+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1))
  return /^claude(\s|$)/i.test(plan) ? titled : `Claude ${titled}`
}

/**
 * The account a session runs under, or null when Claude Code names none: a provider other than
 * Anthropic, then an API key or a bearer token, which pay before a subscription sign-in, then the
 * subscription.
 */
export function mapAccount(info: AccountInfo | undefined): AgentAccount | null {
  if (!info) return null
  const { apiProvider, apiKeySource, subscriptionType, tokenSource } = info
  const email =
    typeof info.email === 'string' && info.email.trim() !== '' ? info.email.trim() : null
  if (apiProvider === 'gateway')
    return { kind: 'gateway', label: t('claude.account.gateway'), email: null }
  if (apiProvider && apiProvider !== 'firstParty') {
    return { kind: 'external', label: EXTERNAL_PROVIDERS[apiProvider] ?? apiProvider, email: null }
  }
  if (apiKeySource && apiKeySource !== 'none') {
    return { kind: 'api_key', label: t('claude.account.apiKey'), email: null }
  }
  // The answer names no plan for this token, and `auth status` would name the stored sign-in.
  if (tokenSource === 'ANTHROPIC_AUTH_TOKEN') {
    return { kind: 'gateway', label: t('claude.account.gateway'), email: null }
  }
  if (subscriptionType) {
    return { kind: 'account', label: planLabel(subscriptionType), email }
  }
  if (tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN') {
    return { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email }
  }
  return null
}

/**
 * Whether `claude auth status --json` reports direct OAuth token authentication
 * (`authMethod: "oauth_token"` or `tokenSource: "CLAUDE_CODE_OAUTH_TOKEN"`), whose active
 * account is independent of any cached `.claude.json` `oauthAccount` profile.
 */
export function isOAuthTokenAuthStatus(stdout: string): boolean {
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return false
  }
  if (typeof status !== 'object' || status === null || Array.isArray(status)) return false
  const fields = status as Record<string, unknown>
  return (
    fields.loggedIn === true &&
    (fields.authMethod === 'oauth_token' || fields.tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN')
  )
}

/**
 * What `auth status` can say for an OAuth sign-in that names no plan. Claude Code 2.1 reports a
 * finished sign-in that way; the plan and address are in `.claude.json`.
 */
export const OAUTH_ACCOUNT_LABEL = 'Claude'

/**
 * The account `claude auth status --json` names, which also tells when Claude Code is signed out:
 * no login, no key and no other provider. A login that names no plan still counts.
 */
export function mapAuthStatus(stdout: string): AgentAccount | null {
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof status !== 'object' || status === null || Array.isArray(status)) return null
  const fields = status as Record<string, unknown>
  if (typeof fields.loggedIn !== 'boolean') return null
  const text = (name: string): string | undefined =>
    typeof fields[name] === 'string' ? fields[name] : undefined
  const info: AccountInfo = {}
  for (const name of [
    'apiProvider',
    'apiKeySource',
    'subscriptionType',
    'tokenSource',
    'email',
  ] as const) {
    const value = text(name)
    if (value !== undefined) info[name] = value
  }
  const account = mapAccount(info)
  if (account && (fields.loggedIn || account.kind !== 'account')) return account
  const method = text('authMethod')
  if (fields.loggedIn && method && method !== 'none') {
    const email = info.email?.trim() || null
    return { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email }
  }
  // Logged in, but not in a way this knows: leave the account unknown rather than signed out.
  if (fields.loggedIn) return null
  return { kind: 'none', label: t('claude.account.none'), email: null }
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')

function limit(window: string, label: string, value: UsageWindow, now: number): PlanLimit | null {
  const used =
    typeof value.utilization === 'number' && Number.isFinite(value.utilization)
      ? Math.min(100, Math.max(0, value.utilization))
      : null
  const resets = value.resets_at ? Date.parse(value.resets_at) : NaN
  if (used === null && !Number.isFinite(resets)) return null
  return {
    window,
    label,
    usedPercent: used,
    resetsAt: Number.isFinite(resets) ? resets : null,
    state: used !== null && used >= 100 ? 'reached' : 'ok',
    observedAt: now,
  }
}

/**
 * The plan limits from Claude Code's usage answer. Window ids match the rate-limit events', so
 * the two merge; a per-model weekly window gets `seven_day_<model>`, as Claude Code's `/usage`
 * named it. An account without plan limits, such as an API key, gives none.
 */
export function mapUsageLimits(answer: UsageAnswer, now: number): PlanLimit[] {
  const limits = answer.rate_limits
  if (!answer.rate_limits_available || !limits) return []
  const out: PlanLimit[] = []
  const add = (item: PlanLimit | null): void => {
    if (item && !out.some((known) => known.window === item.window)) out.push(item)
  }
  for (const window of ['five_hour', 'seven_day'] as const) {
    const value = limits[window]
    if (value) add(limit(window, WINDOW_LABELS[window]!, value, now))
  }
  for (const scoped of limits.model_scoped ?? []) {
    if (!scoped?.display_name) continue
    const window = `seven_day_${slug(scoped.display_name)}`
    add(limit(window, WINDOW_LABELS[window] ?? `Weekly · ${scoped.display_name}`, scoped, now))
  }
  for (const window of ['seven_day_opus', 'seven_day_sonnet'] as const) {
    const value = limits[window]
    if (value) add(limit(window, WINDOW_LABELS[window]!, value, now))
  }
  return out
}

/** Tokens as Claude Code's `/context` writes them: `671`, `32.1k`, `1.2M`. */
export function compactTokens(tokens: number): string {
  const round = (value: number): string => value.toFixed(1).replace(/\.0$/, '')
  if (tokens >= 1_000_000) return `${round(tokens / 1_000_000)}M`
  if (tokens >= 1000) return `${round(tokens / 1000)}k`
  return String(Math.round(tokens))
}

/** The folders a context's file paths are written from: the session's, then the home folder. */
export interface ContextPlaces {
  cwd: string
  home: string
}

/** A path from the session's folder, or as `~/...` from the home folder; else whole. */
function shortPath(path: string, { cwd, home }: ContextPlaces): string {
  const under = (root: string): string | null => {
    if (!root || !isAbsolute(path)) return null
    const rest = relative(root, path)
    return rest && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest) ? rest : null
  }
  const inProject = under(cwd)
  if (inProject) return inProject
  const inHome = under(home)
  return inHome ? `~${sep}${inHome}` : path
}

const FREE_SPACE = /^free space$/i

/** What fills a session's context, from Claude Code's summary of it. */
export function mapContextUsage(
  answer: ContextUsageAnswer,
  now: number,
  places?: ContextPlaces,
  override?: { size?: number | null; autoCompactWindow?: number | null },
): ContextBreakdown {
  const reportedSize = answer.rawMaxTokens ?? answer.maxTokens
  const size =
    override?.size != null && Number.isFinite(override.size) && override.size > 0
      ? override.size
      : reportedSize
  const autoCompactWindow =
    override?.autoCompactWindow != null &&
    Number.isFinite(override.autoCompactWindow) &&
    override.autoCompactWindow > 0 &&
    override.autoCompactWindow < size
      ? override.autoCompactWindow
      : undefined
  const share = (tokens: number): number | null => (size > 0 ? tokens / size : null)
  const visible = answer.categories.filter((category) => !category.isDeferred)
  const resized = size !== reportedSize
  const occupied = resized
    ? visible.reduce(
        (sum, category) => sum + (FREE_SPACE.test(category.name) ? 0 : category.tokens),
        0,
      )
    : 0
  const categories = visible.map((category) => {
    const tokens =
      resized && FREE_SPACE.test(category.name) ? Math.max(0, size - occupied) : category.tokens
    return {
      name: category.name,
      tokens,
      share: share(tokens),
    }
  })
  const lists: ContextList[] = []
  const list = (name: string, items: ContextList['items']): void => {
    if (items.length > 0) lists.push({ name, items })
  }
  list(
    'MCP Tools',
    (answer.mcpTools ?? [])
      .filter((tool) => tool.isLoaded !== false)
      .map((tool) => ({
        name: tool.name,
        detail: tool.serverName ?? null,
        tokens: compactTokens(tool.tokens),
      })),
  )
  list(
    'Custom Agents',
    (answer.agents ?? []).map((agent) => ({
      name: agent.agentType,
      detail: agent.source ?? null,
      tokens: compactTokens(agent.tokens),
    })),
  )
  list(
    'Memory Files',
    (answer.memoryFiles ?? []).map((file) => ({
      name: places ? shortPath(file.path, places) : file.path,
      detail: null,
      tokens: compactTokens(file.tokens),
    })),
  )
  list(
    'Skills',
    (answer.skills?.skillFrontmatter ?? []).map((skill) => ({
      name: skill.name,
      detail: skill.source ?? null,
      tokens: compactTokens(skill.tokens),
    })),
  )
  const breakdown: ContextBreakdownWithAutoCompact = {
    model: answer.model ?? null,
    used: answer.totalTokens,
    size,
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    categories,
    lists,
    observedAt: now,
  }
  return breakdown
}
