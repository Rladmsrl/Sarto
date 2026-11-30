// Resolves the system's preferred interface locale for Node.js processes. On macOS, a background
// daemon often inherits `LANG=C.UTF-8` or no locale env at all, so `Intl` falls back to `en-US`
// even when macOS's preferred language is Simplified Chinese.

import { execFile } from 'node:child_process'
import { matchLocale, type Locale } from '@shared/locale'
import type { Platform } from '@shared/platform'

const DEFAULTS_TIMEOUT_MS = 2_000

/** Parses `defaults read -g AppleLanguages` plist array output into BCP-47 language tags. */
export function parseAppleLanguages(output: string): string[] {
  const start = output.indexOf('(')
  const end = output.lastIndexOf(')')
  if (start < 0 || end <= start) return []
  const body = output.slice(start + 1, end)
  const tags: string[] = []
  for (const raw of body.split(',')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const unquoted = /^"(.*)"$/.exec(trimmed)?.[1] ?? trimmed
    if (unquoted) tags.push(unquoted)
  }
  return tags
}

function readAppleLanguages(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/defaults',
      ['read', '-g', 'AppleLanguages'],
      { timeout: DEFAULTS_TIMEOUT_MS },
      (error, stdout) => resolve(error ? [] : parseAppleLanguages(stdout)),
    )
  })
}

export interface SystemLocaleDeps {
  platform?: Platform
  readAppleLanguages?: () => Promise<string[]>
  intlLocale?: () => string
}

/** Preferred system language tags, ordered from highest to lowest priority. */
export async function preferredSystemLanguages(deps: SystemLocaleDeps = {}): Promise<string[]> {
  const platform = deps.platform ?? process.platform
  const intlLocale = deps.intlLocale ?? (() => Intl.DateTimeFormat().resolvedOptions().locale)
  const tags: string[] = []
  if (platform === 'darwin') {
    const macLanguages = await (deps.readAppleLanguages ?? readAppleLanguages)().catch(() => [])
    tags.push(...macLanguages)
  }
  const fallback = intlLocale()
  if (fallback) tags.push(fallback)
  return tags
}

/** The supported Sarto locale that best matches the host OS's preferred languages. */
export async function resolveSystemLocale(deps: SystemLocaleDeps = {}): Promise<Locale> {
  return matchLocale(await preferredSystemLanguages(deps))
}
