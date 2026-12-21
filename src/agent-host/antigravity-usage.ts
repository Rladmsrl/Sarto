// Google Antigravity's plan limits and G1 credits, read with the user's own `agy`. agy 1.5.22+
// exposes a standalone `agy usage --json` subcommand; older versions fall back to print mode
// `agy -p "/usage" --output-format json` (see vendor-usage/antigravity.ts). Signed out, older agy
// print mode opens a browser to sign in while `agy usage --json` prints a sign-in error, so any
// auth prompt aborts the process immediately and surfaces `auth_required`.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import {
  AGY_FILE_TOKEN_ENV,
  antigravityTokenFile,
  antigravityUsageProbeHome,
  writeAgyTokenFile,
} from './antigravity-token'
import { AgentRequestError } from './connection'
import type { Env } from './find-command'
import { t } from './i18n'
import { withHome } from './shell-env'
import type { VendorUsage } from './vendor-usage/common'
import {
  ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION,
  parseAntigravityCredits,
  parseAntigravityUsage,
  replyError,
} from './vendor-usage/antigravity'
import { versionAtLeast } from './versions'

/** Lines agy prints when signed out (`-p` browser flow or `agy usage --json` error). */
const SIGN_IN_PROMPT = /Authentication required|Please sign in to view account usage/i

/** Errors older agy builds emit when the standalone `usage` subcommand or `--json` is missing. */
const UNSUPPORTED_USAGE_SUBCOMMAND =
  /unexpected argument\s+["']?usage["']?|unknown (?:sub)?command|unknown flag|flags? provided but not defined|unrecognized (?:sub)?command|unrecognized (?:option|flag)/i

const USAGE_SUBCOMMAND_ARGS = ['usage', '--json'] as const
const PRINT_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json'] as const

/**
 * agy spawns a detached `--bg-updater` every 15 minutes; agy checks this variable for
 * the exact value `'true'` (not `'1'`), so silent background polls always disable it.
 */
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

function pollEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === DISABLE_AUTO_UPDATE) continue
    next[key] = value
  }
  next[DISABLE_AUTO_UPDATE] = 'true'
  return next
}

/**
 * Forces `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` in the isolated probe environment so file-backed
 * default accounts (whose normal launch env strips this variable) read `probeTokenPath` instead of
 * touching the OS keyring.
 */
export function withForcedFileTokenEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === AGY_FILE_TOKEN_ENV) continue
    next[key] = value
  }
  next[AGY_FILE_TOKEN_ENV] = '1'
  return next
}

export interface AntigravityUsageDeps {
  /** The agent's name, for the errors. */
  name: string
  /** The user's `agy`. */
  program: string
  /** What goes before the usage/print flags. */
  args: readonly string[]
  /** The agent's environment. */
  env: Env
  /** A folder of Sarto's own, so no project of the user's is involved. */
  cwd: string
  platform: Platform
  timeoutMs: number
  /** Detected `agy` CLI version, when known; versions below 1.5.22 skip `agy usage --json`. */
  version?: string | null
  /**
   * Home directory of a file-backed Antigravity account (either an added isolated account or a
   * file-backed default account). When set, `agy usage --json` runs inside a dedicated probe home
   * without `conversations/` to avoid upstream `antigravity-cli#1884` races with active sessions.
   */
  isolatedTokenHome?: string | null
  /** Runs the program; tests pass their own. */
  run?: (options: ProgramOptions) => Promise<ProgramRun>
}

function shouldPreferUsageSubcommand(version?: string | null): boolean {
  if (version && !versionAtLeast(version, ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION)) return false
  return true
}

function cliErrorLine(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const match = /^error:\s*(.+)$/i.exec(raw.trim())
    if (match?.[1]) return match[1].trim()
  }
  return null
}

type UsageAttempt = { ok: true; payload: unknown } | { ok: false; fallback: true }

async function withIsolatedProbeHome<T>(
  deps: AntigravityUsageDeps,
  baseEnv: Env,
  runWithEnv: (env: Env) => Promise<T>,
): Promise<T> {
  const sourceHome = deps.isolatedTokenHome
  if (!sourceHome) return runWithEnv(baseEnv)

  const sourceTokenPath = antigravityTokenFile(sourceHome, deps.platform)
  const initialToken = await readFile(sourceTokenPath, 'utf8').catch(() => null)
  if (initialToken === null) return runWithEnv(baseEnv)

  const p = deps.platform === 'win32' ? path.win32 : path.posix
  const probeHome = antigravityUsageProbeHome(sourceHome, deps.platform)
  const probeCliDir = p.join(probeHome, '.gemini', 'antigravity-cli')
  const probeTokenPath = antigravityTokenFile(probeHome, deps.platform)
  const probeConversations = p.join(probeCliDir, 'conversations')
  const probeAuthState = p.join(probeCliDir, 'cache', 'acp-auth-state.json')

  await mkdir(probeCliDir, { recursive: true, mode: 0o700 })
  await rm(probeConversations, { recursive: true, force: true }).catch(() => {})
  await rm(probeAuthState, { force: true }).catch(() => {})
  await writeFile(probeTokenPath, initialToken, { encoding: 'utf8', mode: 0o600 })

  const probeEnv = withForcedFileTokenEnv(
    withHome(baseEnv, probeHome, deps.platform),
    deps.platform,
  )
  try {
    return await runWithEnv(probeEnv)
  } finally {
    try {
      const updatedToken = await readFile(probeTokenPath, 'utf8').catch(() => null)
      if (updatedToken !== null && updatedToken !== initialToken) {
        // Only write back a refreshed token when the source token was not externally replaced
        // while `agy usage --json` was in flight.
        const currentSource = await readFile(sourceTokenPath, 'utf8').catch(() => null)
        if (currentSource === initialToken) {
          await writeAgyTokenFile(sourceHome, updatedToken, deps.platform)
        }
      }
    } catch {
      // Best-effort token refresh write-back; never mask the usage result or primary error.
    } finally {
      await rm(probeTokenPath, { force: true }).catch(() => {})
    }
  }
}

async function runInvocation(
  deps: AntigravityUsageDeps,
  env: Env,
  command: 'usage' | 'credits',
  invocationArgs: readonly string[],
  allowSubcommandFallback: boolean,
): Promise<UsageAttempt> {
  const abort = new AbortController()
  let signIn = false
  const run = await (deps.run ?? runProgram)({
    program: deps.program,
    args: [...deps.args, ...invocationArgs],
    cwd: deps.cwd,
    env: pollEnv(env, deps.platform),
    platform: deps.platform,
    timeoutMs: deps.timeoutMs,
    signal: abort.signal,
    onOutput: (text) => {
      if (signIn || !SIGN_IN_PROMPT.test(text)) return
      signIn = true
      abort.abort()
    },
  })
  const outputText = run.output.toString()
  if (signIn || SIGN_IN_PROMPT.test(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
    )
  }
  if (run.timedOut) {
    throw new Error(t('agent.antigravity.noAnswer', { command, seconds: deps.timeoutMs / 1000 }))
  }
  if (run.error) throw new Error(t('agent.program.notStarted', { name: 'agy', error: run.error }))
  try {
    return { ok: true, payload: JSON.parse(run.stdout) as unknown }
  } catch {
    if (allowSubcommandFallback && UNSUPPORTED_USAGE_SUBCOMMAND.test(outputText)) {
      return { ok: false, fallback: true }
    }
    const cliError = cliErrorLine(outputText)
    if (cliError) {
      throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: cliError }))
    }
    throw new Error(t('agent.antigravity.noJson', { command, code: String(run.code) }))
  }
}

/** agy's JSON reply to `usage` (preferring `agy usage --json` on 1.5.22+) or `/credits`. */
async function ask(
  deps: AntigravityUsageDeps,
  env: Env,
  command: 'usage' | 'credits',
): Promise<unknown> {
  if (command === 'usage') {
    if (shouldPreferUsageSubcommand(deps.version)) {
      const attempt = await runInvocation(deps, env, 'usage', USAGE_SUBCOMMAND_ARGS, true)
      if (attempt.ok) return attempt.payload
    }
    const fallback = await runInvocation(deps, env, 'usage', PRINT_USAGE_ARGS, false)
    if (!fallback.ok) {
      throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: 'null' }))
    }
    return fallback.payload
  }
  const credits = await runInvocation(
    deps,
    env,
    'credits',
    ['-p', '/credits', '--output-format', 'json'],
    false,
  )
  if (!credits.ok) {
    throw new Error(t('agent.antigravity.noJson', { command: 'credits', code: 'null' }))
  }
  return credits.payload
}

/**
 * Reads the account's quota groups with `agy usage --json` (falling back to `agy -p "/usage"` on
 * older versions), then its G1 credits with `/credits`; only for a Google or Gemini Enterprise
 * sign-in. Credits that cannot be read leave the limits.
 */
export async function readAntigravityUsage(
  deps: AntigravityUsageDeps,
  now: number,
): Promise<VendorUsage> {
  return withIsolatedProbeHome(deps, deps.env, async (env) => {
    const reply = await ask(deps, env, 'usage')
    const failed = replyError(reply)
    if (failed !== null) {
      throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }))
    }
    const usage = parseAntigravityUsage(reply, now)
    if (!usage) {
      throw new Error(t('agent.unreadableLimits', { agent: deps.name, command: '/usage' }))
    }
    const credits = await ask(deps, env, 'credits').then(parseAntigravityCredits, () => null)
    return credits ? { ...usage, balances: [...usage.balances, credits] } : usage
  })
}
