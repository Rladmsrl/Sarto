import { access, constants, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { withLongPaths } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { ProxySettings } from '@shared/settings'

export interface ShellSpec {
  file: string
  args: string[]
  name: string // the program name, such as "zsh" or "bash"
}

export type Environment = Record<string, string | undefined>

/** Finds a program on PATH, returning its full path; injected so tests need no real PATH. */
export type FindOnPath = (program: string) => Promise<string | null>

export function programName(file: string): string {
  return posix.basename(file)
}

/**
 * The shell a new terminal runs: the program picked in Settings, else `$SHELL` as a login shell
 * on macOS and Linux.
 */
export async function resolveShell(
  platform: Platform,
  env: Environment,
  override: string | null,
): Promise<ShellSpec> {
  if (override) return { file: override, args: ['-l'], name: programName(override) }
  const fallback = platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  const shell = env.SHELL && posix.isAbsolute(env.SHELL) ? env.SHELL : fallback
  return { file: shell, args: ['-l'], name: programName(shell) }
}

async function isFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Looks a program up on PATH as the shell would, without running anything. */
export function pathLookup(env: Environment): FindOnPath {
  const entries = (env.PATH ?? '')
    .split(posix.delimiter)
    .map((entry) => entry.replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0 && posix.isAbsolute(entry))
  return async (program) => {
    for (const entry of entries) {
      const candidate = posix.join(entry, program)
      if (await isFile(candidate)) return candidate
    }
    return null
  }
}

/**
 * The environment of a shell: main's own without Electron's variables, plus what terminal
 * programs look for. LANG is set on macOS when unset, as it is for apps started from the Dock,
 * so programs print UTF-8.
 */
export function shellEnvironment(
  base: Environment,
  platform: Platform,
  appVersion: string,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.toUpperCase().startsWith('ELECTRON_')) continue
    env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'Sarto'
  env.TERM_PROGRAM_VERSION = appVersion
  if (platform === 'darwin' && !env.LANG) env.LANG = 'en_US.UTF-8'
  return withLongPaths(env, platform)
}

const PROXY_ENV_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'] as const

function deleteEnvKey(env: Record<string, string>, name: string, platform: Platform): void {
  if (platform !== 'win32') {
    delete env[name]
    return
  }
  const target = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === target) delete env[key]
  }
}

/** Merges user NO_PROXY with loopback addresses so local OAuth callbacks (e.g. localhost:1455) stay direct. */
function mergeLoopbackNoProxy(noProxy: string): string {
  const entries: string[] = []
  const seen = new Set<string>()
  const add = (value: string): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    const normalized = trimmed.toLowerCase()
    if (seen.has(normalized)) return
    seen.add(normalized)
    entries.push(trimmed)
  }
  for (const entry of noProxy.split(/[,;\r\n]+/)) add(entry)
  for (const loopback of LOOPBACK_NO_PROXY) add(loopback)
  return entries.join(',')
}

/**
 * Injects Sarto's custom proxy variables into an agent login terminal via child process
 * environment only (never exposed in command text or history), keeping loopback addresses in
 * NO_PROXY so local OAuth callbacks are never forwarded through the proxy.
 */
export function applyTerminalProxy(
  env: Record<string, string>,
  proxy: ProxySettings,
  platform: Platform,
): Record<string, string> {
  if (proxy.mode !== 'custom') return env
  const url = proxy.url.trim()
  if (!url) return env
  const out = { ...env }
  for (const name of PROXY_ENV_NAMES) {
    deleteEnvKey(out, name, platform)
    deleteEnvKey(out, name.toLowerCase(), platform)
  }
  const values: [string, string][] = [
    ['HTTP_PROXY', url],
    ['HTTPS_PROXY', url],
    ['NO_PROXY', mergeLoopbackNoProxy(proxy.noProxy)],
  ]
  if (/^socks/i.test(url)) values.push(['ALL_PROXY', url])
  for (const [name, value] of values) {
    out[name] = value
    if (platform !== 'win32') out[name.toLowerCase()] = value
  }
  return out
}
