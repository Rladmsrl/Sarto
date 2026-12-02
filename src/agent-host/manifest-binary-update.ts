// Direct release-manifest installer and in-place updater for single-binary CLIs (such as
// Antigravity's `agy`). Fetches the vendor's platform JSON manifest (`{ version, url, sha512 }`),
// streams the payload through the host's proxy-aware fetch while verifying SHA-512, extracts the
// binary in memory when shipped as a `.tar.gz`, and atomically replaces the active target path.

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import { gunzip as gunzipCallback } from 'node:zlib'
import type { Platform } from '@shared/platform'
import { renameWithRetry } from './adapter-install'
import type { Env } from './find-command'
import { t } from './i18n'
import { proxyFetch, type Fetch } from './proxy-fetch'
import { readLimited } from './registry'
import { normalizeVersion } from './versions'

const gunzip = promisify(gunzipCallback)

const MIB = 1024 * 1024
/** How many bytes a download grows between two progress lines. */
const REPORT_BYTES = 4 * MIB
/** Release manifests are tiny JSON documents; refuse anything far larger. */
const MAX_MANIFEST_BYTES = 256 * 1024
/** Hard byte ceiling for both the downloaded payload and the unpacked `.tar.gz` tar stream. */
export const MAX_MANIFEST_BINARY_BYTES = 512 * MIB
/** Maximum redirect hops followed manually while checking protocol and host on every hop. */
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** Exact lowercase/uppercase hex length of a SHA-512 digest. */
const SHA512_HEX = /^[0-9a-f]{128}$/i
/** Archive or package formats that must be refused rather than renamed into an executable. */
const UNSUPPORTED_ARCHIVE_EXT =
  /\.(?:zip|tar|tar\.xz|txz|tar\.bz2|tbz2|tbz|tar\.zst|tzst|gz|bz2|xz|zst|7z|rar|dmg|pkg|msi|deb|rpm)$/i

const AGY_MANIFEST_ORIGIN = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
const AGY_MANIFEST_HOST = new URL(AGY_MANIFEST_ORIGIN).hostname
export const AGY_ALLOWED_MANIFEST_HOSTS: ReadonlySet<string> = new Set([AGY_MANIFEST_HOST])
export const AGY_ALLOWED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'storage.googleapis.com',
  AGY_MANIFEST_HOST,
])

export interface ManifestBinaryRelease {
  version: string
  url: string
  sha512: string
}

export interface ManifestBinarySpec {
  /** HTTPS release manifest URLs for this platform and architecture, tried in order. */
  urls(platform: Platform, arch: string, musl?: boolean): readonly string[]
  /** Allowed hostnames when fetching manifests and following redirects. */
  allowedManifestHosts?: ReadonlySet<string>
  /** Allowed hostnames when fetching release binaries and following redirects. */
  allowedDownloadHosts?: ReadonlySet<string>
  /** Parses `{ version, url, sha512 }` from a manifest JSON body. */
  parse(body: string): ManifestBinaryRelease | null
  /** Executable filename inside `.tar.gz` archives (e.g. `antigravity`). */
  archiveEntry: string
}

export interface ManifestBinaryInstallOptions {
  /** Display name of the agent, used in error messages. */
  name: string
  spec: ManifestBinarySpec
  /** Absolute path to the binary file to replace in place. */
  targetPath: string
  platform: Platform
  arch?: string
  env: Env
  timeoutMs: number
  signal?: AbortSignal
  /** The host's proxy-aware fetch; defaults to `proxyFetch(() => env, platform)`. */
  fetch?: Fetch
  /** Maximum bytes accepted for the download and unpacked tar stream; defaults to 512 MiB. */
  maxBytes?: number
  /** Explicit Linux musl probe result; when omitted on Linux, probed asynchronously. */
  musl?: boolean
  onOutput?(text: string): void
}

export interface InstalledManifestBinary {
  version: string
  path: string
  url: string
  sha512: string
}

interface DecompressEntry {
  path: string
  type: string
  data?: Buffer
}

type DecompressBuffer = (input: Buffer) => Promise<DecompressEntry[]>

/**
 * Verifies that a gunzipped buffer is a plain USTAR tar archive and not a nested compressed
 * archive (gzip, bzip2, zip) that `decompress`'s default plugins would unpack without size limits.
 */
function isPlainTarBuffer(buf: Buffer): boolean {
  if (buf.length < 512) return false
  if (buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08) return false // nested gzip
  if (buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68 && buf[3]! >= 0x31 && buf[3]! <= 0x39) {
    return false // nested bzip2
  }
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) &&
    (buf[3] === 0x04 || buf[3] === 0x06 || buf[3] === 0x08)
  ) {
    return false // nested zip
  }
  return buf.subarray(257, 262).toString('ascii') === 'ustar'
}

/** Reads and gunzips a file under a strict byte ceiling, letting the compressed buffer be GC'd. */
async function gunzipFile(filePath: string, maxBytes: number): Promise<Buffer> {
  const gzBuffer = await readFile(filePath)
  try {
    return await gunzip(gzBuffer, { maxOutputLength: maxBytes })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`Unpacked archive exceeds limit of ${formatSize(maxBytes)}`, {
        cause: error,
      })
    }
    throw new Error(`Could not unpack archive: ${(error as Error).message}`, { cause: error })
  }
}

class PolicyError extends Error {}

let cachedMusl: boolean | null = null
let muslProbe: Promise<boolean> | null = null

/** Probes once on Linux hosts whether musl libc is present, without blocking the event loop. */
export function probeMuslLinux(): Promise<boolean> {
  if (process.platform !== 'linux') return Promise.resolve(false)
  if (cachedMusl !== null) return Promise.resolve(cachedMusl)
  muslProbe ??= Promise.all([
    access('/lib/libc.musl-x86_64.so.1').then(
      () => true,
      () => false,
    ),
    access('/lib/libc.musl-aarch64.so.1').then(
      () => true,
      () => false,
    ),
  ]).then(([x64, arm64]) => {
    cachedMusl = x64 || arm64
    return cachedMusl
  })
  return muslProbe
}

function isCachedMuslLinux(): boolean {
  return process.platform === 'linux' && cachedMusl === true
}

/** Parses an HTTPS URL without userinfo or an explicit port, optionally constrained to `allowedHosts`. */
export function parseSafeHttpsUrl(raw: string, allowedHosts?: ReadonlySet<string>): URL | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password || parsed.port) return null
  if (allowedHosts && !allowedHosts.has(parsed.hostname)) return null
  return parsed
}

/**
 * Official Antigravity CLI release manifest URLs for the given platform and architecture, matching
 * the official `install.sh` and `install.ps1` installers.
 */
export function agyManifestUrls(platform: Platform, arch: string, musl?: boolean): string[] {
  const osName = platform === 'win32' ? 'windows' : platform
  const machine = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null
  if (!machine || (osName !== 'darwin' && osName !== 'linux' && osName !== 'windows')) {
    return []
  }
  if (osName === 'linux' && (musl ?? isCachedMuslLinux())) {
    return [
      `${AGY_MANIFEST_ORIGIN}/manifests/linux_${machine}_musl.json`,
      `${AGY_MANIFEST_ORIGIN}/manifests/linux_${machine}.json`,
    ]
  }
  return [`${AGY_MANIFEST_ORIGIN}/manifests/${osName}_${machine}.json`]
}

/** Parses and validates an Antigravity release manifest `{ version, url, sha512 }`. */
export function parseAgyManifest(body: string): ManifestBinaryRelease | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const version = normalizeVersion(record.version)
  if (!version) return null
  if (typeof record.url !== 'string') return null
  const parsedUrl = parseSafeHttpsUrl(record.url, AGY_ALLOWED_DOWNLOAD_HOSTS)
  if (!parsedUrl) return null
  if (typeof record.sha512 !== 'string' || !SHA512_HEX.test(record.sha512)) return null
  return {
    version,
    url: parsedUrl.href,
    sha512: record.sha512.toLowerCase(),
  }
}

export const AGY_MANIFEST_UPDATE: ManifestBinarySpec = {
  urls: (platform, arch, musl) => agyManifestUrls(platform, arch, musl),
  allowedManifestHosts: AGY_ALLOWED_MANIFEST_HOSTS,
  allowedDownloadHosts: AGY_ALLOWED_DOWNLOAD_HOSTS,
  parse: parseAgyManifest,
  archiveEntry: 'antigravity',
}

/** Human-readable command line describing an in-place manifest update to `targetPath`. */
export function manifestUpdateCommand(manifestUrl: string, targetPath: string): string {
  return `${manifestUrl} -> ${targetPath}`
}

function platformPath(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function downloadName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url) || url
  } catch {
    return url
  }
}

function formatSeconds(ms: number): string {
  return String(Math.round(ms / 100) / 10)
}

function formatSize(bytes: number): string {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function isTarGzUrl(url: URL): boolean {
  const pathname = url.pathname.toLowerCase()
  return pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')
}

function isUnsupportedArchiveUrl(url: URL): boolean {
  return UNSUPPORTED_ARCHIVE_EXT.test(url.pathname)
}

async function loadDecompress(): Promise<DecompressBuffer> {
  const module = (await import('decompress')) as unknown as { default?: unknown }
  return (module.default ?? module) as DecompressBuffer
}

function normalizeArchiveEntryPath(raw: string): string | null {
  if (raw === '' || raw.includes('\0') || raw.includes('\\')) return null
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null
  const trimmed = raw.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return ''
  const parts = trimmed.split('/')
  const normalized: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    normalized.push(part)
  }
  return normalized.join('/')
}

function matchesArchiveEntryName(actual: string, expected: string, platform: Platform): boolean {
  if (platform !== 'win32') return actual === expected
  const lowerActual = actual.toLowerCase()
  const lowerExpected = expected.toLowerCase()
  if (lowerActual === lowerExpected) return true
  return !lowerExpected.endsWith('.exe') && lowerActual === `${lowerExpected}.exe`
}

/** Validates every archive entry in memory and returns the matching executable bytes. */
function extractValidatedBinary(
  entries: readonly DecompressEntry[],
  entryName: string,
  platform: Platform,
): Buffer | null {
  let topMatch: Buffer | null = null
  let nestedMatch: Buffer | null = null
  for (const entry of entries) {
    if (entry.type === 'symlink' || entry.type === 'link') {
      throw new Error(`Unsafe archive link entry: ${entry.path}`)
    }
    const normalized = normalizeArchiveEntryPath(entry.path)
    if (normalized === null || (normalized === '' && entry.type !== 'directory')) {
      throw new Error(`Unsafe archive entry path: ${entry.path}`)
    }
    if (entry.type !== 'file') continue
    const parts = normalized.split('/')
    if (parts.length === 1 && matchesArchiveEntryName(parts[0]!, entryName, platform)) {
      topMatch ??= entry.data ?? Buffer.alloc(0)
    } else if (parts.length === 2 && matchesArchiveEntryName(parts[1]!, entryName, platform)) {
      nestedMatch ??= entry.data ?? Buffer.alloc(0)
    }
  }
  return topMatch ?? nestedMatch
}

async function fetchValidatedHttps(
  initialUrl: string,
  options: {
    allowedHosts: ReadonlySet<string>
    signal: AbortSignal
    fetch: Fetch
  },
): Promise<Response> {
  let current = parseSafeHttpsUrl(initialUrl, options.allowedHosts)
  if (!current) {
    throw new PolicyError(`Disallowed URL: ${initialUrl}`)
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await options.fetch(current.href, {
      signal: options.signal,
      redirect: 'manual',
    })
    if (response.url && !parseSafeHttpsUrl(response.url, options.allowedHosts)) {
      void response.body?.cancel()
      throw new PolicyError(`Disallowed redirect target: ${response.url}`)
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response
    }
    void response.body?.cancel()
    if (hop === MAX_REDIRECTS) {
      throw new PolicyError(`Too many redirects (${MAX_REDIRECTS})`)
    }
    const location = response.headers.get('location')
    if (!location) {
      throw new PolicyError(`Redirect (${response.status}) missing Location header`)
    }
    let resolved: string
    try {
      resolved = new URL(location, current).href
    } catch {
      throw new PolicyError(`Invalid redirect URL: ${location}`)
    }
    const next = parseSafeHttpsUrl(resolved, options.allowedHosts)
    if (!next) {
      throw new PolicyError(`Disallowed redirect target: ${resolved}`)
    }
    current = next
  }
  throw new PolicyError(`Too many redirects (${MAX_REDIRECTS})`)
}

function downloadFailure(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeout: AbortSignal,
  error: unknown,
): Error {
  if (signal?.aborted) return new Error(t('agent.installStopped'))
  if (timeout.aborted) {
    return new Error(
      t('agent.binaryInstall.downloadTimedOut', {
        name: downloadName(url),
        seconds: formatSeconds(timeoutMs),
      }),
    )
  }
  return new Error(
    t('agent.binaryInstall.downloadError', {
      name: downloadName(url),
      reason: (error as Error).message,
    }),
  )
}

/** Fetches and parses the first valid release manifest from `urls`. */
export async function fetchManifestRelease(options: {
  name: string
  urls: readonly string[]
  allowedHosts?: ReadonlySet<string>
  parse(body: string): ManifestBinaryRelease | null
  timeoutMs: number
  signal?: AbortSignal
  fetch?: Fetch
}): Promise<ManifestBinaryRelease> {
  const validUrls = options.urls
    .map((url) => parseSafeHttpsUrl(url, options.allowedHosts))
    .filter((url): url is URL => url !== null)
  if (validUrls.length === 0) {
    throw new Error(t('agent.update.noVersion', { package: options.name }))
  }
  const allowedHosts = options.allowedHosts ?? new Set(validUrls.map((url) => url.hostname))
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let lastError: Error | null = null
  for (const url of validUrls) {
    if (options.signal?.aborted) throw new Error(t('agent.update.stopped'))
    if (timeout.aborted) {
      throw new Error(t('agent.update.timeout', { seconds: String(options.timeoutMs / 1000) }))
    }
    let response: Response
    try {
      response = await fetchValidatedHttps(url.href, {
        allowedHosts,
        signal,
        fetch: options.fetch ?? fetch,
      })
    } catch (error) {
      if (options.signal?.aborted) throw new Error(t('agent.update.stopped'), { cause: error })
      if (timeout.aborted) {
        throw new Error(t('agent.update.timeout', { seconds: String(options.timeoutMs / 1000) }), {
          cause: error,
        })
      }
      lastError = error instanceof PolicyError ? error : new Error(t('agent.update.offline'))
      continue
    }
    if (!response.ok) {
      void response.body?.cancel()
      lastError = new Error(
        t('agent.binaryInstall.downloadFailed', {
          url: url.href,
          status: String(response.status),
        }),
      )
      continue
    }
    let body: string | null
    try {
      body = await readLimited(response, MAX_MANIFEST_BYTES)
    } catch {
      if (options.signal?.aborted) throw new Error(t('agent.update.stopped'))
      if (timeout.aborted) {
        throw new Error(t('agent.update.timeout', { seconds: String(options.timeoutMs / 1000) }))
      }
      lastError = new Error(t('agent.update.offline'))
      continue
    }
    const release = body === null ? null : options.parse(body)
    if (release) return release
    lastError = new Error(t('agent.update.noVersion', { package: options.name }))
  }
  throw lastError ?? new Error(t('agent.update.noVersion', { package: options.name }))
}

/**
 * Downloads the latest release from the vendor's manifest, checks its SHA-512 digest, and replaces
 * `targetPath` atomically. On Windows, renames an existing executable aside first so an in-use
 * binary can be replaced safely and rolls back if moving the new file into place fails.
 */
export async function installManifestBinary(
  options: ManifestBinaryInstallOptions,
): Promise<InstalledManifestBinary> {
  const { platform, spec } = options
  const arch = options.arch ?? process.arch
  const musl =
    options.musl ??
    (platform === 'linux' && process.platform === 'linux' ? await probeMuslLinux() : undefined)
  const urls = spec.urls(platform, arch, musl)
  const net = options.fetch ?? proxyFetch(() => options.env, platform)
  const release = await fetchManifestRelease({
    name: options.name,
    urls,
    allowedHosts: spec.allowedManifestHosts,
    parse: spec.parse,
    timeoutMs: Math.min(options.timeoutMs, 30_000),
    signal: options.signal,
    fetch: net,
  })
  if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

  const parsedReleaseUrl = parseSafeHttpsUrl(release.url, spec.allowedDownloadHosts)
  if (!parsedReleaseUrl) {
    throw new PolicyError(`Disallowed download URL: ${release.url}`)
  }
  const allowedDownloadHosts = spec.allowedDownloadHosts ?? new Set([parsedReleaseUrl.hostname])
  const tarGz = isTarGzUrl(parsedReleaseUrl)
  if (!tarGz && isUnsupportedArchiveUrl(parsedReleaseUrl)) {
    throw new Error(`Unsupported archive format: ${downloadName(release.url)}`)
  }

  // Follow symlinks when updating an existing file so the real binary is replaced cleanly.
  const dest = await realpath(options.targetPath).catch(() => options.targetPath)
  const existingDest = await stat(dest).catch(() => null)
  if (existingDest?.isDirectory()) {
    throw new Error(`Target path is a directory: ${dest}`)
  }
  const p = platformPath(platform)
  const dir = p.dirname(dest)
  await mkdir(dir, { recursive: true })

  const maxBytes = options.maxBytes ?? MAX_MANIFEST_BINARY_BYTES
  const token = randomBytes(6).toString('hex')
  const downloadFile = p.join(dir, `.sarto-update-${token}.download`)
  const stagedFile = p.join(dir, `.sarto-update-${token}.staged`)
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  try {
    options.onOutput?.(
      `${t('agent.binaryInstall.downloadStart', { name: downloadName(release.url) })}\n`,
    )
    let response: Response
    try {
      response = await fetchValidatedHttps(parsedReleaseUrl.href, {
        allowedHosts: allowedDownloadHosts,
        signal,
        fetch: net,
      })
    } catch (error) {
      throw downloadFailure(release.url, options.timeoutMs, options.signal, timeout, error)
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel()
      throw new Error(
        t('agent.binaryInstall.downloadFailed', {
          url: release.url,
          status: String(response.status),
        }),
      )
    }

    const rawLength = response.headers.get('content-length')
    if (rawLength !== null) {
      const declared = Number(rawLength)
      if (Number.isFinite(declared) && declared > maxBytes) {
        void response.body.cancel()
        throw new Error(
          t('agent.binaryInstall.downloadError', {
            name: downloadName(release.url),
            reason: `File size exceeds limit of ${formatSize(maxBytes)}`,
          }),
        )
      }
    }

    const hash = createHash('sha512')
    let bytes = 0
    let reported = 0
    const source = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
    const meter = new Transform({
      transform(chunk: Uint8Array, _encoding, callback) {
        bytes += chunk.byteLength
        if (bytes > maxBytes) {
          callback(new Error(`File size exceeds limit of ${formatSize(maxBytes)}`))
          return
        }
        hash.update(chunk)
        if (bytes - reported >= REPORT_BYTES) {
          reported = bytes
          options.onOutput?.(
            `${t('agent.binaryInstall.downloading', { size: formatSize(bytes) })}\n`,
          )
        }
        callback(null, chunk)
      },
    })
    try {
      await pipeline(source, meter, createWriteStream(downloadFile, { mode: 0o600 }))
    } catch (error) {
      throw downloadFailure(release.url, options.timeoutMs, options.signal, timeout, error)
    }

    const actualSha512 = hash.digest('hex')
    if (actualSha512 !== release.sha512) {
      throw new Error(
        t('agent.binaryInstall.sha512Mismatch', {
          expected: release.sha512,
          actual: actualSha512,
        }),
      )
    }

    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

    if (tarGz) {
      options.onOutput?.(`${t('agent.binaryInstall.extracting')}\n`)
      const tarBuffer = await gunzipFile(downloadFile, maxBytes)
      if (!isPlainTarBuffer(tarBuffer)) {
        throw new Error('Could not unpack archive: expected a plain tar archive')
      }
      const decompress = await loadDecompress()
      const entries = await decompress(tarBuffer)
      const binaryData = extractValidatedBinary(entries, spec.archiveEntry, platform)
      if (!binaryData) {
        throw new Error(t('agent.binaryInstall.programMissing', { command: spec.archiveEntry }))
      }
      await writeFile(stagedFile, binaryData, { mode: platform === 'win32' ? 0o644 : 0o755 })
      if (platform !== 'win32') await chmod(stagedFile, 0o755)
    } else {
      await rename(downloadFile, stagedFile)
      if (platform !== 'win32') await chmod(stagedFile, 0o755)
    }

    if (timeout.aborted) {
      throw new Error(
        t('agent.binaryInstall.downloadTimedOut', {
          name: downloadName(release.url),
          seconds: formatSeconds(options.timeoutMs),
        }),
      )
    }
    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

    const existed = existingDest?.isFile() ?? false
    if (platform === 'win32' && existed) {
      const backup = `${dest}.${token}.old`
      await rm(backup, { force: true }).catch(() => {})
      await renameWithRetry(dest, backup, platform)
      try {
        await renameWithRetry(stagedFile, dest, platform)
      } catch (error) {
        await renameWithRetry(backup, dest, platform).catch(() => {})
        throw error
      }
      await rm(backup, { force: true }).catch(() => {})
    } else {
      await renameWithRetry(stagedFile, dest, platform)
    }

    return {
      version: release.version,
      path: dest,
      url: release.url,
      sha512: release.sha512,
    }
  } finally {
    await rm(downloadFile, { force: true }).catch(() => {})
    await rm(stagedFile, { force: true }).catch(() => {})
  }
}
