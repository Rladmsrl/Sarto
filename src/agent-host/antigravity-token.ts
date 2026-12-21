// Google Antigravity (`agy`) local OAuth token storage, probe-home paths, observed identity,
// and auth vs transient-network error classification.
//
// Keeps file-backed tokens isolated under `<home>/.gemini/antigravity-cli/antigravity-oauth-token`,
// lets `agy usage --json` run inside `<home>/.sarto-usage-probe` without `conversations/` to avoid
// upstream `antigravity-cli#1884` races, and inspects recent account-scoped `acp-*.log` tails so
// transient OAuth refresh network EOFs on `-32000` never falsely flip signed-in state.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { versionAtLeast } from './versions'

/** Forces `agy` to read/write OAuth tokens in `<home>/.gemini/antigravity-cli/` instead of the OS keyring. */
export const AGY_FILE_TOKEN_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'
/** Minimum `agy` CLI version supporting file-based token isolation and `--gemini-dir`. */
export const AGY_ISOLATION_MIN_VERSION = '1.5.16'
export const AGY_TOKEN_FILENAME = 'antigravity-oauth-token'
export const AGY_LEGACY_TOKEN_FILENAME = 'jetski-standalone-oauth-token'
const USAGE_PROBE_DIR_NAME = '.sarto-usage-probe'

const MAX_TOKEN_FILE_BYTES = 1024 * 1024
const MAX_LOG_READ_BYTES = 64 * 1024
const MAX_LOG_CANDIDATES_PER_KIND = 6
const MAX_ACP_LOG_TAIL_BYTES = 32 * 1024
const MAX_ACP_LOG_CANDIDATES = 8
const ACP_LOG_LOOKBACK_MS = 2_000
const LOG_FILENAME_TS_RE = /(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/
const GLOG_LINE_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s/
const ISO_LOG_LINE_TS_RE =
  /^\[?(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?\]?\s/
const GO_STD_LOG_LINE_TS_RE = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s/
const TIME_ONLY_BRACKET_TS_RE = /^\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\]\s/
const GLOG_PREFIX_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d+\s+[^\]]+\]\s*/
const AGY_AUTH_LOG_CONTEXT_RE =
  /\b(?:oauth2?|keyring(?:auth)?|auth|token|credentials?)\b|oauth2\.googleapis\.com|server_oauth\.go|auth\.go/i

const EXPLICIT_AUTH_REJECTION_RE =
  /\binvalid_grant\b|\binvalid_client\b|\binvalid_token\b|\bHTTP\s+401\b|\b401\s+Unauthorized\b|\btoken has been expired or revoked\b|\baccess_denied\b|\baccount has been disabled\b|\brefresh token.*(?:revoked|expired|invalid)\b/i

const TOKEN_REFRESH_FAILURE_RE =
  /\btoken refresh failed\b.*(?:\binvalid_grant\b|\binvalid_token\b|\b401\b|\bUnauthorized\b|\brevoked\b|\bexpired\b)|\boauth2:\s*["']?invalid_grant["']?/i

const TRANSIENT_NETWORK_ERROR_RE =
  /\btoken refresh failed due to network error\b|\bunexpected EOF\b|:\s*EOF(?:\s|$|\))|\bdial tcp\b|\bno such host\b|\bconnection reset by peer\b|\bconnection refused\b|\bi\/o timeout\b|\bTLS handshake timeout\b|\bcontext deadline exceeded\b|\bETIMEDOUT\b|\bECONNRESET\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bnetwork is unreachable\b|\bproxyconnect tcp\b|\bremote error:\s*tls\b/i

const EMAIL_LOG_RE = /\bapplyAuthResult:\s*email=([^\s,;]+@[^\s,;]+)/i
const FILE_STORAGE_LOG_RE = /\bUsing file-based token storage\b/i
const KEYRING_STORAGE_LOG_RE = /\bauthenticated via keyring\b|\bUsing keyring token storage\b/i

export interface AgyTokenSummary {
  exists: boolean
  usable: boolean
  email: string | null
  authMethod: string | null
  expired: boolean
}

export interface AgyLogIdentity {
  email: string | null
  usesFileStorage: boolean | null
}

export interface AgyObservedIdentity extends AgyLogIdentity {
  /** Opaque fingerprint of the local file/log state that produced this observation, or null. */
  sourceKey: string | null
  /** Whether `<home>/.gemini/antigravity-cli/antigravity-oauth-token` holds a usable file token. */
  tokenUsable?: boolean
}

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function hashIdentityValue(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

/** Whether `version` supports `--gemini-dir` and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. */
export function supportsAgyIsolation(version: string | null | undefined): boolean {
  return typeof version === 'string' && versionAtLeast(version, AGY_ISOLATION_MIN_VERSION)
}

/** Path to agy's file-backed OAuth token under `home`. */
export function antigravityTokenFile(
  home: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(home, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME)
}

/** Dedicated probe home without `conversations/` for isolated `agy usage --json` runs. */
export function antigravityUsageProbeHome(
  home: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(home, USAGE_PROBE_DIR_NAME)
}

/** Whether `text` reports an explicit OAuth/HTTP rejection (revoked/expired/401). */
export function isAgyExplicitAuthRejection(text: string): boolean {
  return text !== '' && EXPLICIT_AUTH_REJECTION_RE.test(text)
}

/** Whether `text` reports a non-transient OAuth token refresh failure requiring re-sign-in. */
export function isAgyTokenRefreshFailure(text: string): boolean {
  if (text === '') return false
  if (TRANSIENT_NETWORK_ERROR_RE.test(text) && !EXPLICIT_AUTH_REJECTION_RE.test(text)) {
    return false
  }
  return TOKEN_REFRESH_FAILURE_RE.test(text)
}

/** Whether `text` reports a transient network/TLS/DNS/proxy failure (excluding explicit auth rejections). */
export function isAgyTransientNetworkError(text: string): boolean {
  if (text === '' || EXPLICIT_AUTH_REJECTION_RE.test(text)) return false
  return TRANSIENT_NETWORK_ERROR_RE.test(text)
}

/** Atomically writes an agy file-backed OAuth token under `home` with mode 0600. */
export async function writeAgyTokenFile(
  home: string,
  content: string,
  platform: Platform = process.platform as Platform,
): Promise<string> {
  const tokenPath = antigravityTokenFile(home, platform)
  const dir = pathMod(platform).dirname(tokenPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = `${tokenPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tempPath, tokenPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
  return tokenPath
}

/** Removes local file-backed OAuth tokens and cached ACP auth state under `home`. */
export async function removeAgyLocalSignIn(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<void> {
  const p = pathMod(platform)
  const cliDir = p.join(home, '.gemini', 'antigravity-cli')
  await Promise.all([
    rm(p.join(cliDir, AGY_TOKEN_FILENAME), { force: true }).catch(() => {}),
    rm(p.join(cliDir, AGY_LEGACY_TOKEN_FILENAME), { force: true }).catch(() => {}),
    rm(p.join(cliDir, 'cache', 'acp-auth-state.json'), { force: true }).catch(() => {}),
  ])
}

/** Inspects a file-backed Antigravity OAuth token file without leaking credential values. */
export async function readAgyTokenSummary(
  tokenPath: string,
  now = Date.now(),
): Promise<AgyTokenSummary> {
  const info = await stat(tokenPath).catch(() => null)
  if (!info || !info.isFile() || info.size <= 0 || info.size > MAX_TOKEN_FILE_BYTES) {
    return {
      exists: Boolean(info?.isFile()),
      usable: false,
      email: null,
      authMethod: null,
      expired: false,
    }
  }
  const raw = await readFile(tokenPath, 'utf8').catch(() => null)
  if (raw === null) {
    return { exists: true, usable: false, email: null, authMethod: null, expired: false }
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const token =
      typeof parsed.token === 'object' && parsed.token !== null && !Array.isArray(parsed.token)
        ? (parsed.token as Record<string, unknown>)
        : parsed
    const accessToken = typeof token.access_token === 'string' ? token.access_token.trim() : ''
    const refreshToken = typeof token.refresh_token === 'string' ? token.refresh_token.trim() : ''
    const expiryRaw = typeof token.expiry === 'string' ? token.expiry.trim() : ''
    const expiryMs = expiryRaw ? Date.parse(expiryRaw) : Number.NaN
    const expired = Number.isFinite(expiryMs) && expiryMs <= now
    const usable = refreshToken !== '' || (accessToken !== '' && !expired)
    const emailRaw =
      typeof parsed.id_token_email === 'string'
        ? parsed.id_token_email.trim()
        : typeof parsed.email === 'string'
          ? parsed.email.trim()
          : ''
    const authMethod =
      typeof parsed.auth_method === 'string' && parsed.auth_method.trim() !== ''
        ? parsed.auth_method.trim()
        : null
    return {
      exists: true,
      usable,
      email: emailRaw !== '' ? emailRaw : null,
      authMethod,
      expired,
    }
  } catch {
    return { exists: true, usable: false, email: null, authMethod: null, expired: false }
  }
}

function filenameTimestampMs(name: string): number | null {
  const match = LOG_FILENAME_TS_RE.exec(name)
  if (!match) return null
  const ts = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ).getTime()
  return Number.isFinite(ts) ? ts : null
}

function compareCandidateNames(a: string, b: string): number {
  const ta = filenameTimestampMs(a) ?? -1
  const tb = filenameTimestampMs(b) ?? -1
  if (ta !== tb) return tb - ta
  return b.localeCompare(a)
}

function parseFracMs(raw: string | undefined): number {
  return raw ? Math.floor(Number(raw.slice(0, 3).padEnd(3, '0'))) : 0
}

function parseGlogLineTimestamp(line: string, refYear: number, refMonth: number): number | null {
  const match = GLOG_LINE_TS_RE.exec(line)
  if (!match) return null
  const month = Number(match[1])
  const day = Number(match[2])
  const hour = Number(match[3])
  const minute = Number(match[4])
  const second = Number(match[5])
  const ms = parseFracMs(match[6])
  let year = refYear
  if (month === 12 && refMonth === 1) year -= 1
  else if (month === 1 && refMonth === 12) year += 1
  const ts = new Date(year, month - 1, day, hour, minute, second, ms).getTime()
  return Number.isFinite(ts) ? ts : null
}

function parseAgyLogLineTimestamp(
  line: string,
  refYear: number,
  refMonth: number,
  refDay: number,
): number | null {
  const glog = parseGlogLineTimestamp(line, refYear, refMonth)
  if (glog !== null) return glog

  const iso = ISO_LOG_LINE_TS_RE.exec(line)
  if (iso) {
    const [, y, mo, d, h, mi, s, frac, tz] = iso
    if (tz) {
      const parsed = Date.parse(
        `${y}-${mo}-${d}T${h}:${mi}:${s}.${(frac ?? '0').slice(0, 3).padEnd(3, '0')}${tz}`,
      )
      return Number.isFinite(parsed) ? parsed : null
    }
    const ts = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  const goStd = GO_STD_LOG_LINE_TS_RE.exec(line)
  if (goStd) {
    const [, y, mo, d, h, mi, s, frac] = goStd
    const ts = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  const timeOnly = TIME_ONLY_BRACKET_TS_RE.exec(line)
  if (timeOnly) {
    const [, h, mi, s, frac] = timeOnly
    const ts = new Date(
      refYear,
      refMonth - 1,
      refDay,
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  return null
}

async function readLogRange(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<string> {
  const buf = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(buf, read, length - read, position + read)
    if (bytesRead <= 0) break
    read += bytesRead
  }
  return buf.subarray(0, read).toString('utf8')
}

async function readLogHeadAndTail(file: string, size: number): Promise<string | null> {
  if (size <= MAX_LOG_READ_BYTES) {
    return readFile(file, 'utf8').catch(() => null)
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(file, 'r')
    const half = Math.floor(MAX_LOG_READ_BYTES / 2)
    const [head, tail] = await Promise.all([
      readLogRange(handle, 0, half),
      readLogRange(handle, Math.max(0, size - half), half),
    ])
    return `${head}\n${tail}`
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

interface LogObservation extends AgyLogIdentity {
  observedAtMs: number | null
  mtimeMs: number | null
  sourceKey: string | null
}

async function readAgyLogObservation(home: string, platform: Platform): Promise<LogObservation> {
  const p = pathMod(platform)
  const logDir = p.join(home, '.gemini', 'antigravity-cli', 'log')
  let entries: string[]
  try {
    entries = await readdir(logDir)
  } catch {
    return {
      email: null,
      usesFileStorage: null,
      observedAtMs: null,
      mtimeMs: null,
      sourceKey: null,
    }
  }
  const cliLogs = entries
    .filter((name) => name.startsWith('cli-') && name.endsWith('.log'))
    .sort(compareCandidateNames)
    .slice(0, MAX_LOG_CANDIDATES_PER_KIND)
  const acpLogs = entries
    .filter((name) => name.startsWith('acp-') && name.endsWith('.log'))
    .sort(compareCandidateNames)
    .slice(0, MAX_LOG_CANDIDATES_PER_KIND)

  const candidates: Array<{
    file: string
    name: string
    mtimeMs: number
    size: number
    fileTs: number | null
  }> = []
  for (const name of [...cliLogs, ...acpLogs]) {
    const file = p.join(logDir, name)
    const info = await stat(file).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) continue
    candidates.push({
      file,
      name,
      mtimeMs: info.mtimeMs,
      size: info.size,
      fileTs: filenameTimestampMs(name),
    })
  }
  candidates.sort(
    (a, b) => (b.fileTs ?? b.mtimeMs) - (a.fileTs ?? a.mtimeMs) || b.mtimeMs - a.mtimeMs,
  )

  let bestEmail: { value: string; sortMs: number; mtimeMs: number; key: string } | null = null
  let bestStorage: { value: boolean; sortMs: number } | null = null

  for (const candidate of candidates) {
    const text = await readLogHeadAndTail(candidate.file, candidate.size)
    if (!text) continue
    const refDate = new Date(candidate.fileTs ?? candidate.mtimeMs)
    const refYear = refDate.getFullYear()
    const refMonth = refDate.getMonth() + 1
    const refDay = refDate.getDate()
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const lineTs = parseAgyLogLineTimestamp(line, refYear, refMonth, refDay)
      const sortMs = lineTs ?? candidate.fileTs ?? candidate.mtimeMs
      const emailMatch = EMAIL_LOG_RE.exec(line)
      if (emailMatch?.[1]) {
        const value = emailMatch[1].trim()
        if (!bestEmail || sortMs >= bestEmail.sortMs) {
          bestEmail = {
            value,
            sortMs,
            mtimeMs: candidate.mtimeMs,
            key: `log:${candidate.name}:${candidate.mtimeMs}:${hashIdentityValue(value)}`,
          }
        }
      }
      if (FILE_STORAGE_LOG_RE.test(line)) {
        if (!bestStorage || sortMs >= bestStorage.sortMs) {
          bestStorage = { value: true, sortMs }
        }
      } else if (KEYRING_STORAGE_LOG_RE.test(line)) {
        if (!bestStorage || sortMs >= bestStorage.sortMs) {
          bestStorage = { value: false, sortMs }
        }
      }
    }
  }

  return {
    email: bestEmail?.value ?? null,
    usesFileStorage: bestStorage?.value ?? null,
    observedAtMs: bestEmail?.sortMs ?? bestStorage?.sortMs ?? null,
    mtimeMs: bestEmail?.mtimeMs ?? candidates[0]?.mtimeMs ?? null,
    sourceKey: bestEmail?.key ?? null,
  }
}

/**
 * Read-only local observation of the default Antigravity account's email, storage mode, and
 * file-token usability, without triggering OS keyring prompts.
 */
export async function readDefaultAgyObservedIdentity(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyObservedIdentity> {
  const tokenPath = antigravityTokenFile(home, platform)
  const [log, tokenInfo, tokenSummary] = await Promise.all([
    readAgyLogObservation(home, platform),
    stat(tokenPath).catch(() => null),
    readAgyTokenSummary(tokenPath),
  ])

  const tokenFileUsable = Boolean(tokenInfo?.isFile() && tokenSummary.usable)
  if (tokenFileUsable && tokenInfo && tokenSummary.email) {
    const tokenMtimeMs = tokenInfo.mtimeMs
    const latestLogTimeMs = Math.max(log.observedAtMs ?? 0, log.mtimeMs ?? 0)
    const preferTokenFile =
      log.usesFileStorage === true ||
      (log.usesFileStorage === null && (log.email === null || tokenMtimeMs >= latestLogTimeMs))
    if (preferTokenFile) {
      return {
        email: tokenSummary.email,
        usesFileStorage: true,
        sourceKey: `token:${tokenMtimeMs}:${tokenInfo.size}:${hashIdentityValue(tokenSummary.email)}`,
        tokenUsable: true,
      }
    }
  }

  // When a file-backed default account runs `agy usage --json` in the isolated probe home and the
  // local token file carries no embedded email, read newer CLI-log email updates from the probe
  // home without letting the probe's forced file-storage flag override `usesFileStorage`.
  if (tokenFileUsable && log.usesFileStorage === true) {
    const probeLog = await readAgyLogObservation(
      antigravityUsageProbeHome(home, platform),
      platform,
    )
    if (probeLog.email !== null) {
      const probeSort = probeLog.observedAtMs ?? probeLog.mtimeMs ?? -1
      const logSort = log.observedAtMs ?? log.mtimeMs ?? -1
      if (log.email === null || probeSort > logSort) {
        return {
          email: probeLog.email,
          usesFileStorage: true,
          sourceKey: probeLog.sourceKey ? `probe-${probeLog.sourceKey}` : null,
          tokenUsable: true,
        }
      }
    }
  }

  return {
    email: log.email,
    usesFileStorage: log.usesFileStorage,
    sourceKey: log.sourceKey,
    tokenUsable: tokenFileUsable,
  }
}

export interface AgyRecentAcpTransientOptions {
  home: string | null
  platform?: Platform
  sinceMs: number
  /** Whether file-backed OAuth token storage is required for this account (isolated ownHome or forced file storage). */
  fileTokenRequired?: boolean
  /** Optional active `agy acp` process PIDs to prioritize matching `acp-*-<pid>.log` files. */
  pids?: readonly number[]
  /** Optional non-default `<home>/.gemini/<dir>` folder names to also inspect. */
  appDataDirs?: readonly string[]
  now?: number
}

function cleanAgyTransientLogLine(line: string): string {
  const stripped = line
    .replace(GLOG_PREFIX_RE, '')
    .replace(ISO_LOG_LINE_TS_RE, '')
    .replace(GO_STD_LOG_LINE_TS_RE, '')
    .replace(TIME_ONLY_BRACKET_TS_RE, '')
    .trim()
  return (stripped || line.trim()).slice(0, 180)
}

function isSafeGeminiSubdir(dir: string): boolean {
  return dir.length > 0 && dir !== '.' && dir !== '..' && !/[/\\]/.test(dir)
}

async function readAcpLogTail(file: string, size: number): Promise<string | null> {
  if (size <= MAX_ACP_LOG_TAIL_BYTES) {
    return readFile(file, 'utf8').catch(() => null)
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(file, 'r')
    const tail = await readLogRange(
      handle,
      Math.max(0, size - MAX_ACP_LOG_TAIL_BYTES),
      MAX_ACP_LOG_TAIL_BYTES,
    )
    const firstNewline = tail.indexOf('\n')
    return firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

function extractRecentLogLines(tail: string, mtimeMs: number, cutoffMs: number): string[] {
  const refDate = new Date(mtimeMs)
  const refYear = refDate.getFullYear()
  const refMonth = refDate.getMonth() + 1
  const refDay = refDate.getDate()
  const parsed: Array<{ line: string; ts: number | null }> = []
  let sawAnyTimestamp = false
  let currentTs: number | null = null
  for (const rawLine of tail.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const ts = parseAgyLogLineTimestamp(line, refYear, refMonth, refDay)
    if (ts !== null) {
      sawAnyTimestamp = true
      currentTs = ts
    }
    parsed.push({ line, ts: currentTs })
  }
  if (!sawAnyTimestamp) return parsed.map((item) => item.line)
  return parsed.filter((item) => item.ts !== null && item.ts >= cutoffMs).map((item) => item.line)
}

/**
 * Verifies whether a bare `-32000 Authentication required` returned by `agy acp` was caused by a
 * transient OAuth refresh network/proxy error recorded in the account's own recent `acp-*.log`
 * files during the failed request window.
 *
 * Strictly scoped to `options.home` and `[sinceMs - 2s, now]`. Never downgrades when:
 * - a file-backed account has no usable local OAuth token (`readAgyTokenSummary().usable === false`),
 * - any line in the recent log window carries an explicit auth rejection (`invalid_grant`, `401`, etc.), or
 * - a keyring account without a file token only shows non-auth log noise.
 */
export async function detectAgyRecentAcpTransientNetworkError(
  options: AgyRecentAcpTransientOptions,
): Promise<string | null> {
  if (!options.home) return null
  const platform = options.platform ?? (process.platform as Platform)
  const now = options.now ?? Date.now()
  const tokenSummary = await readAgyTokenSummary(antigravityTokenFile(options.home, platform), now)
  if (options.fileTokenRequired && !tokenSummary.usable) return null
  if (tokenSummary.exists && !tokenSummary.usable) return null

  const p = pathMod(platform)
  const subdirs = new Set<string>(['antigravity-cli'])
  for (const extra of options.appDataDirs ?? []) {
    if (isSafeGeminiSubdir(extra)) subdirs.add(extra)
  }

  const cutoffMs = options.sinceMs - ACP_LOG_LOOKBACK_MS
  const pidSuffixes = (options.pids ?? [])
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .map((pid) => `-${pid}.log`)

  let authTransientMatch: { mtimeMs: number; line: string } | null = null
  let genericTransientMatch: { mtimeMs: number; line: string } | null = null

  for (const subdir of subdirs) {
    const logDir = p.join(options.home, '.gemini', subdir, 'log')
    let entries: string[]
    try {
      entries = await readdir(logDir)
    } catch {
      continue
    }
    const acpLogs = entries.filter((name) => name.startsWith('acp-') && name.endsWith('.log'))
    if (acpLogs.length === 0) continue

    const picked = new Set<string>()
    for (const suffix of pidSuffixes) {
      for (const name of acpLogs) {
        if (name.endsWith(suffix)) picked.add(name)
      }
    }
    for (const name of [...acpLogs].sort(compareCandidateNames).slice(0, MAX_ACP_LOG_CANDIDATES)) {
      picked.add(name)
    }

    const candidates: Array<{ file: string; mtimeMs: number; size: number }> = []
    for (const name of picked) {
      const file = p.join(logDir, name)
      const info = await stat(file).catch(() => null)
      if (!info || !info.isFile() || info.size <= 0 || info.mtimeMs < cutoffMs) continue
      candidates.push({ file, mtimeMs: info.mtimeMs, size: info.size })
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const candidate of candidates) {
      const tail = await readAcpLogTail(candidate.file, candidate.size)
      if (!tail) continue
      const recentLines = extractRecentLogLines(tail, candidate.mtimeMs, cutoffMs)
      if (recentLines.length === 0) continue

      let fileAuthLine: string | null = null
      let fileGenericLine: string | null = null
      for (const line of recentLines) {
        // Explicit OAuth/HTTP rejection on any recent line takes absolute precedence over transient errors.
        if (isAgyExplicitAuthRejection(line)) return null
        if (!isAgyTransientNetworkError(line)) continue
        if (AGY_AUTH_LOG_CONTEXT_RE.test(line)) {
          fileAuthLine = line
        } else if (tokenSummary.usable) {
          fileGenericLine = line
        }
      }
      if (
        fileAuthLine !== null &&
        (!authTransientMatch || candidate.mtimeMs > authTransientMatch.mtimeMs)
      ) {
        authTransientMatch = { mtimeMs: candidate.mtimeMs, line: fileAuthLine }
      } else if (
        fileGenericLine !== null &&
        (!genericTransientMatch || candidate.mtimeMs > genericTransientMatch.mtimeMs)
      ) {
        genericTransientMatch = { mtimeMs: candidate.mtimeMs, line: fileGenericLine }
      }
    }
  }

  const best = authTransientMatch ?? (tokenSummary.usable ? genericTransientMatch : null)
  return best ? cleanAgyTransientLogLine(best.line) : null
}
