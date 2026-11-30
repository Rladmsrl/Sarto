// Headless self-updater for standalone installed Sarto daemons (Linux systemd and macOS
// LaunchAgent). Reuses the signed manifest and install.sh verification from `./update`, installs
// the new version with `--no-service` while the current daemon stays healthy, and hands off
// `sarto service install` to an independent supervisor job outside the current service's cgroup or
// launchd job so restarting the daemon cannot terminate the installer mid-flight.

import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  AppUpdateRequestAction,
  AppUpdateRequestResult,
  AppUpdateStatus,
} from '@shared/agent-host'
import type { ProxySettings } from '@shared/settings'
import { applyProxy } from '../agent-host/shell-env'
import type { Logger } from '../core/log'
import { isBetaVersion, type UpdateChannel } from '../core/versions'
import { DATA_ENV } from './paths'
import {
  checkDaemonUpdate,
  daemonUserAgent,
  installedVersions,
  prepareDaemonUpdate,
  RELEASES_ENV,
  RELEASE_KEYS,
  releaseSources,
  type DaemonUpdateCheck,
  type PreparedDaemonUpdate,
} from './update'

const MAX_ERROR_CHARS = 480
const MAX_DIAGNOSTIC_LINES = 12
const INSTALL_SCRIPT_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_FLUSH_MS = 150
const DEFAULT_RESTART_TIMEOUT_MS = 60_000
const MACOS_UPDATER_LABEL = 'dev.sarto.daemon.self-update'

export interface HeadlessInstallResult {
  code: number
  diagnostic: string
}

export interface DaemonSelfUpdaterDeps {
  version: string
  channel?: UpdateChannel
  platform: NodeJS.Platform
  arch: string
  bundleDir: string
  dataPath: string
  env: NodeJS.ProcessEnv
  /** Whether this daemon runs under its installed system service (systemd or launchd). */
  service: boolean
  fetch: typeof fetch
  proxy?: () => ProxySettings
  log: Logger
  onStatus(status: AppUpdateStatus): void
  releaseKeys?: readonly string[]
  now?: () => number
  flushMs?: number
  restartTimeoutMs?: number
  /** Test seam for checking the latest release. */
  checkRelease?: () => Promise<DaemonUpdateCheck>
  /** Test seam for preparing a verified install script and pinned hashes. */
  prepareRelease?: () => Promise<PreparedDaemonUpdate | null>
  /** Test seam for executing the verified install script with `--no-service`. */
  runInstall?: (
    script: string,
    args: string[],
    onProgress: (progress: number) => void,
  ) => Promise<HeadlessInstallResult>
  /** Test seam for verifying the newly installed `sarto` executable exists. */
  verifyInstalledBinary?: (binaryPath: string) => Promise<void>
  /** Test seam for handing off `<newSartoBin> service install` outside this service's cgroup/job. */
  handoffRestart?: (binaryPath: string) => Promise<void>
}

function clampError(message: string): string {
  const clean = message.replace(/\s+/g, ' ').trim()
  if (!clean) return 'The remote daemon update failed.'
  return clean.length <= MAX_ERROR_CHARS ? clean : `${clean.slice(0, MAX_ERROR_CHARS - 1)}...`
}

function xdgDataHomeForVersions(versionsDir: string): string | null {
  const sartoDir = path.dirname(versionsDir)
  if (path.basename(sartoDir) !== 'sarto') return null
  return path.dirname(sartoDir)
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return false
  }
}

async function resolveSystemdEnv(
  baseEnv: NodeJS.ProcessEnv,
  uid: number,
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  let runtimeDir = env.XDG_RUNTIME_DIR?.trim()
  if (!runtimeDir) {
    const candidate = `/run/user/${uid}`
    if (await pathExists(candidate)) {
      runtimeDir = candidate
      env.XDG_RUNTIME_DIR = candidate
    }
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS?.trim() && runtimeDir) {
    const bus = path.join(runtimeDir, 'bus')
    if (await pathExists(bus)) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`
    }
  }
  return env
}

function runCommand(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): Promise<{ code: number; stdout: string; stderr: string; enoent?: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    timer.unref()
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString('utf8')
      return next.length > 4096 ? next.slice(-4096) : next
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ code: 127, stdout, stderr, enoent: true })
        return
      }
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr })
    })
  })
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function macosUpdaterPlist(
  label: string,
  domainTarget: string,
  newSartoBin: string,
  plistPath: string,
  env: Record<string, string>,
): string {
  const args = [
    '/bin/sh',
    '-c',
    // Remove the transient plist before bootout terminates this LaunchAgent job.
    '"$1" service install >/dev/null 2>&1; rm -f "$3"; launchctl bootout "$2" >/dev/null 2>&1 || true',
    '_',
    newSartoBin,
    domainTarget,
    plistPath,
  ]
    .map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`)
    .join('\n')
  const envEntries = Object.entries(env)
    .map(
      ([key, value]) =>
        `\t\t<key>${xmlEscape(key)}</key>\n\t\t<string>${xmlEscape(value)}</string>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xmlEscape(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${args}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envEntries}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<false/>
</dict>
</plist>
`
}

/** Runs a verified install script headlessly with `--no-service`, reporting stage progress. */
async function runHeadlessInstallScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onProgress: (progress: number) => void,
): Promise<HeadlessInstallResult> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-self-update-'))
  try {
    await chmod(dir, 0o700)
    const file = path.join(dir, 'install.sh')
    await writeFile(file, script, { mode: 0o600 })
    return await new Promise<HeadlessInstallResult>((resolve, reject) => {
      const child = spawn('/bin/sh', [file, ...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const tail: string[] = []
      let partial = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGTERM')
        resolve({ code: 124, diagnostic: 'The installer timed out while downloading the update.' })
      }, INSTALL_SCRIPT_TIMEOUT_MS)
      timer.unref()

      const handleLine = (raw: string): void => {
        const line = raw.trim()
        if (!line) return
        tail.push(line)
        if (tail.length > MAX_DIAGNOSTIC_LINES) tail.shift()
        if (line.startsWith('Downloading sarto-daemon-')) onProgress(45)
        else if (line.startsWith('Installed the Sarto daemon')) onProgress(90)
      }
      const onChunk = (chunk: Buffer): void => {
        partial += chunk.toString('utf8')
        const lines = partial.split(/\r?\n/)
        partial = lines.pop() ?? ''
        for (const line of lines) handleLine(line)
      }
      child.stdout?.on('data', onChunk)
      child.stderr?.on('data', onChunk)
      child.once('error', (error) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        reject(error)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        if (partial) handleLine(partial)
        const exitCode = code ?? (signal ? 128 : 1)
        const errorLine = [...tail].reverse().find((l) => l.startsWith('sarto install:'))
        const diagnostic = errorLine ?? tail.slice(-2).join(' ')
        resolve({ code: exitCode, diagnostic })
      })
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Hands off `<newSartoBin> service install` to a separate transient supervisor job so restarting the
 * daemon's service cannot terminate the installer mid-flight.
 */
async function defaultHandoffRestart(
  newSartoBin: string,
  options: {
    platform: NodeJS.Platform
    dataPath: string
    versionsDir: string
    env: NodeJS.ProcessEnv
  },
): Promise<void> {
  const uid = os.userInfo().uid
  const share = xdgDataHomeForVersions(options.versionsDir)
  const forwardedEnv: Record<string, string> = {}
  const keys = ['HOME', 'PATH', 'XDG_CONFIG_HOME', DATA_ENV, RELEASES_ENV] as const
  for (const key of keys) {
    const val = options.env[key]?.trim()
    if (val) forwardedEnv[key] = val
  }
  if (!forwardedEnv.HOME) forwardedEnv.HOME = os.homedir()
  if (share) forwardedEnv.XDG_DATA_HOME = share

  if (options.platform === 'darwin') {
    const domain = `gui/${uid}`
    const probe = await runCommand('launchctl', ['print', domain], options.env)
    if (probe.code !== 0) {
      throw new Error(
        'Cannot restart the LaunchAgent without an active desktop session; run sarto service install locally.',
      )
    }
    const target = `${domain}/${MACOS_UPDATER_LABEL}`
    const plistPath = path.join(options.dataPath, 'self-update.plist')
    await writeFile(
      plistPath,
      macosUpdaterPlist(MACOS_UPDATER_LABEL, target, newSartoBin, plistPath, forwardedEnv),
      { mode: 0o600 },
    )
    await runCommand('launchctl', ['bootout', target], options.env)
    const booted = await runCommand('launchctl', ['bootstrap', domain, plistPath], options.env)
    if (booted.code !== 0) {
      await rm(plistPath, { force: true }).catch(() => {})
      const detail = (booted.stderr || booted.stdout).trim()
      throw new Error(
        `Could not start the update handoff job (launchctl ${booted.code})${detail ? `: ${detail}` : ''}`,
      )
    }
    return
  }

  if (!(await pathExists('/run/systemd/system'))) {
    throw new Error('systemd is not running on this host; run sarto service install locally.')
  }
  const sysEnv = await resolveSystemdEnv(options.env, uid)
  const unitName = `sarto-update-${Date.now()}`
  const setEnvArgs = Object.entries(forwardedEnv).map(([k, v]) => `--setenv=${k}=${v}`)
  const launched = await runCommand(
    'systemd-run',
    [
      '--user',
      '--collect',
      '--no-block',
      `--unit=${unitName}`,
      ...setEnvArgs,
      '--',
      newSartoBin,
      'service',
      'install',
    ],
    sysEnv,
  )
  if (!launched.enoent) {
    if (launched.code !== 0) {
      const detail = (launched.stderr || launched.stdout).trim()
      throw new Error(
        `Could not queue the daemon restart (${launched.code})${detail ? `: ${detail}` : ''}`,
      )
    }
    return
  }
  // Fallback when systemd-run is absent: detach `sarto service install`, which enqueues
  // `systemctl --user restart sarto.service` before systemd stops the old unit.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(newSartoBin, ['service', 'install'], {
      env: { ...sysEnv, ...forwardedEnv },
      detached: true,
      stdio: 'ignore',
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.off('error', reject)
      // Keep an error listener attached so any post-spawn error never becomes uncaught.
      child.on('error', () => {})
      child.unref()
      resolve()
    })
  })
}

/**
 * Manages remote `app.updateStatus` and `app.requestUpdate` for a standalone installed daemon when
 * no local desktop app is connected.
 */
export class DaemonSelfUpdater {
  private readonly versionsDir: string
  private readonly canInstall: boolean
  private readonly now: () => number
  private readonly flushMs: number
  private readonly restartTimeoutMs: number
  private current: AppUpdateStatus
  private runId = 0
  private stopped = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null

  private constructor(
    private readonly deps: DaemonSelfUpdaterDeps,
    versionsDir: string,
  ) {
    this.versionsDir = versionsDir
    this.canInstall = deps.service
    this.now = deps.now ?? (() => Date.now())
    this.flushMs = deps.flushMs ?? DEFAULT_FLUSH_MS
    this.restartTimeoutMs = deps.restartTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS
    this.current = {
      currentVersion: deps.version,
      state: 'idle',
      mode: this.canInstall ? 'install' : 'link',
      canInstall: this.canInstall,
      updatedAt: this.now(),
    }
  }

  /** Returns a self-updater for a standalone install-script daemon, or `null` otherwise. */
  static create(deps: DaemonSelfUpdaterDeps): DaemonSelfUpdater | null {
    const versionsDir = installedVersions(deps.bundleDir)
    if (!versionsDir) return null
    return new DaemonSelfUpdater(deps, versionsDir)
  }

  status(): AppUpdateStatus {
    return { ...this.current }
  }

  stop(): void {
    this.stopped = true
    this.runId += 1
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  request(action: AppUpdateRequestAction): AppUpdateRequestResult {
    if (this.stopped) {
      return { accepted: false, reason: 'app_not_running', status: this.status() }
    }
    if (action === 'check') {
      if (
        this.current.state === 'checking' ||
        this.current.state === 'downloading' ||
        this.current.state === 'restarting'
      ) {
        return { accepted: true, status: this.status() }
      }
      const id = ++this.runId
      this.setStatus({ state: 'checking' })
      void this.runCheck(id)
      return { accepted: true, status: this.status() }
    }

    if (!this.canInstall) {
      return { accepted: false, reason: 'install_unavailable', status: this.status() }
    }
    if (this.current.state === 'downloading' || this.current.state === 'restarting') {
      return { accepted: true, status: this.status() }
    }
    const id = ++this.runId
    const knownVersion = this.current.availableVersion
    this.setStatus({
      state: 'downloading',
      progress: 10,
      ...(knownVersion ? { availableVersion: knownVersion } : {}),
    })
    void this.runInstallFlow(id)
    return { accepted: true, status: this.status() }
  }

  private setStatus(
    patch: Pick<AppUpdateStatus, 'state'> & {
      availableVersion?: string
      progress?: number
      error?: string
    },
  ): void {
    if (this.stopped) return
    const nextNow = Math.max(this.now(), this.current.updatedAt + 1)
    this.current = {
      currentVersion: this.deps.version,
      state: patch.state,
      mode: this.canInstall ? 'install' : 'link',
      canInstall: this.canInstall,
      ...(patch.availableVersion !== undefined ? { availableVersion: patch.availableVersion } : {}),
      ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
      ...(patch.error !== undefined ? { error: clampError(patch.error) } : {}),
      updatedAt: nextNow,
    }
    this.deps.onStatus(this.status())
  }

  private checkDeps() {
    const channel: UpdateChannel =
      this.deps.channel ?? (isBetaVersion(this.deps.version) ? 'beta' : 'stable')
    return {
      version: this.deps.version,
      channel,
      platform: this.deps.platform,
      arch: this.deps.arch,
      releases: releaseSources(this.deps.env[RELEASES_ENV]),
      userAgent: daemonUserAgent(this.deps.version, this.deps.platform, this.deps.arch),
      fetch: this.deps.fetch,
      write: (text: string) => this.deps.log.info(text.trim()),
    }
  }

  private async runCheck(id: number): Promise<void> {
    try {
      const result = this.deps.checkRelease
        ? await this.deps.checkRelease()
        : await checkDaemonUpdate(this.checkDeps(), this.deps.releaseKeys ?? RELEASE_KEYS)
      if (this.stopped || this.runId !== id) return
      if (result.available) {
        this.setStatus({ state: 'available', availableVersion: result.version })
      } else {
        this.setStatus({ state: 'idle' })
      }
    } catch (error) {
      if (this.stopped || this.runId !== id) return
      const message = (error as Error)?.message ?? String(error)
      this.deps.log.warn(`Remote daemon update check failed: ${message}`)
      this.setStatus({ state: 'error', error: message })
    }
  }

  private async runInstallFlow(id: number): Promise<void> {
    try {
      const prepared = this.deps.prepareRelease
        ? await this.deps.prepareRelease()
        : await prepareDaemonUpdate(this.checkDeps(), this.deps.releaseKeys ?? RELEASE_KEYS)
      if (this.stopped || this.runId !== id) return
      if (!prepared) {
        this.setStatus({ state: 'idle' })
        return
      }
      const { version: latest, tag, script, pinnedSha256 } = prepared
      if (pinnedSha256.length === 0) {
        throw new Error(`Release ${latest} lists no pinned daemon package checksums`)
      }
      this.setStatus({ state: 'downloading', availableVersion: latest, progress: 25 })

      const args = [
        '--version',
        latest,
        ...(tag !== `v${latest}` ? ['--tag', tag] : []),
        ...pinnedSha256.flatMap((sha256) => ['--sha256', sha256]),
        '--no-service',
      ]
      const onProgress = (progress: number): void => {
        if (this.stopped || this.runId !== id || this.current.state !== 'downloading') return
        if ((this.current.progress ?? 0) >= progress) return
        this.setStatus({ state: 'downloading', availableVersion: latest, progress })
      }

      const installEnv = this.installScriptEnv()
      const outcome = this.deps.runInstall
        ? await this.deps.runInstall(script, args, onProgress)
        : await runHeadlessInstallScript(script, args, installEnv, onProgress)
      if (this.stopped || this.runId !== id) return
      if (outcome.code !== 0) {
        throw new Error(
          outcome.diagnostic || `The daemon installer exited with code ${outcome.code}.`,
        )
      }

      const newSartoBin = path.join(this.versionsDir, latest, 'bin', 'sarto')
      if (this.deps.verifyInstalledBinary) {
        await this.deps.verifyInstalledBinary(newSartoBin)
      } else {
        await access(newSartoBin, fsConstants.X_OK)
      }
      if (this.stopped || this.runId !== id) return

      this.setStatus({ state: 'restarting', availableVersion: latest })
      if (this.flushMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.flushMs))
      }
      if (this.stopped || this.runId !== id) return

      if (this.deps.handoffRestart) {
        await this.deps.handoffRestart(newSartoBin)
      } else {
        await defaultHandoffRestart(newSartoBin, {
          platform: this.deps.platform,
          dataPath: this.deps.dataPath,
          versionsDir: this.versionsDir,
          env: this.deps.env,
        })
      }
      if (this.stopped || this.runId !== id) return

      this.armRestartSafetyTimer(id, latest)
    } catch (error) {
      if (this.stopped || this.runId !== id) return
      const message = (error as Error)?.message ?? String(error)
      this.deps.log.warn(`Remote daemon update failed: ${message}`)
      this.setStatus({ state: 'error', error: message })
    }
  }

  private installScriptEnv(): NodeJS.ProcessEnv {
    const base = this.deps.proxy
      ? applyProxy(this.deps.env, this.deps.proxy(), this.deps.platform)
      : { ...this.deps.env }
    const share = xdgDataHomeForVersions(this.versionsDir)
    if (share) base.XDG_DATA_HOME = share
    return base
  }

  private armRestartSafetyTimer(id: number, latest: string): void {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped || this.runId !== id || this.current.state !== 'restarting') return
      this.setStatus({
        state: 'error',
        availableVersion: latest,
        error: `Installed v${latest}, but the service did not restart in time. Run sarto service install on this host.`,
      })
    }, this.restartTimeoutMs)
    this.restartTimer.unref()
  }
}
