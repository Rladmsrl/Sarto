// An agent's settings tools reach the settings through the daemon, which keeps the file: a read, or
// a change that goes through the same checks as the Settings page.

import type { SettingFacts, SettingsCallAnswer } from '@shared/host-control'
import type { MarketServer } from '@shared/marketplace'
import { ownerOnlySetting } from '@shared/remote/host-admin'
import type { SettingsPatch } from '@shared/settings'
import { t } from './i18n'
import type { SettingsStore } from './settings'

export interface SettingsOwner {
  settings: Pick<SettingsStore, 'get' | 'update'>
  /** What the owner reads beyond the file; never a secret's value. */
  facts(): SettingFacts
  /** A change was applied, for the action records. */
  changed?(patch: unknown): void
  /** Remote access is always on, as under the daemon, so remote.enabled cannot be turned off. */
  remoteAlwaysOn?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameJsonValue(item, b[index]))
  }
  if (!isRecord(a) || !isRecord(b)) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.hasOwn(b, key) && sameJsonValue(a[key], b[key]))
}

function broadensAgents(prev: MarketServer['agents'], next: unknown): boolean {
  if (next === 'all') return prev !== 'all'
  if (!Array.isArray(next)) return true
  if (prev === 'all') return !next.every((id) => typeof id === 'string')
  const allowed = new Set<string>(prev)
  return next.some((id) => typeof id !== 'string' || !allowed.has(id))
}

function isStdioSpec(spec: unknown): spec is Record<string, unknown> {
  return isRecord(spec) && (spec.type === 'stdio' || spec.transport === 'stdio')
}

/**
 * Whether `patch` adds a stdio MCP server, changes its command/spec, re-enables a disabled one,
 * or widens which agents run it, via either `marketplace.mcp` or `marketplace.mcpEdit.put`.
 */
export function modifiesStdioMcp(current: readonly MarketServer[], patch: SettingsPatch): boolean {
  const marketplace: unknown = patch.marketplace
  if (!isRecord(marketplace)) return false
  const candidates: unknown[] = []
  if (Object.hasOwn(marketplace, 'mcp') && Array.isArray(marketplace.mcp)) {
    candidates.push(...marketplace.mcp)
  }
  if (Object.hasOwn(marketplace, 'mcpEdit') && isRecord(marketplace.mcpEdit)) {
    if (Object.hasOwn(marketplace.mcpEdit, 'put') && Array.isArray(marketplace.mcpEdit.put)) {
      candidates.push(...marketplace.mcpEdit.put)
    }
  }
  if (candidates.length === 0) return false
  const existingStdio = new Map<string, MarketServer>()
  for (const server of current) {
    if (server.spec.type === 'stdio') existingStdio.set(server.id, server)
  }
  for (const entry of candidates) {
    if (!isRecord(entry) || !isStdioSpec(entry.spec)) continue
    const prev = typeof entry.id === 'string' ? existingStdio.get(entry.id) : undefined
    if (!prev) return true
    if (!sameJsonValue(prev.spec, entry.spec)) return true
    if (!prev.on && entry.on !== false) return true
    if (broadensAgents(prev.agents, entry.agents)) return true
  }
  return false
}

export function answerSettingsCall(call: unknown, owner: SettingsOwner): SettingsCallAnswer {
  if (!isRecord(call) || (call.kind !== 'read' && call.kind !== 'change')) {
    return { error: 'Not a settings call.' }
  }
  if (call.kind === 'change') {
    if (call.fromDevice !== undefined && typeof call.fromDevice !== 'boolean') {
      return { error: 'Not a settings call.' }
    }
    if (isRecord(call.patch)) {
      const patch = call.patch as SettingsPatch
      if (call.fromDevice === true) {
        if (Object.hasOwn(patch, 'computerUse')) {
          return {
            error: 'A device cannot change computerUse; its owner changes it on that computer',
          }
        }
        const ownerOnly = ownerOnlySetting(patch)
        if (ownerOnly) {
          return {
            error: `A device cannot change ${ownerOnly}; its owner changes it on that computer`,
          }
        }
        const current = owner.settings.get()
        if (!current.remote.terminal && modifiesStdioMcp(current.marketplace.mcp, patch)) {
          return {
            error:
              'A device cannot add or modify stdio MCP servers while remote terminal access is off',
          }
        }
      }
      if (owner.remoteAlwaysOn && isRecord(patch.remote) && patch.remote.enabled === false) {
        return { error: t('hostAdmin.remoteAlwaysOn') }
      }
    }
    try {
      owner.settings.update(call.patch)
    } catch (error) {
      return { error: (error as Error).message }
    }
    owner.changed?.(call.patch)
  }
  let facts: SettingFacts = {}
  try {
    facts = owner.facts()
  } catch {
    // The rows the facts name read as not read here.
  }
  return { result: { file: owner.settings.get(), facts } }
}
