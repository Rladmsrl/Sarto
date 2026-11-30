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

function modifiesStdioMcp(current: readonly MarketServer[], patch: SettingsPatch): boolean {
  const marketplace: unknown = patch.marketplace
  if (!isRecord(marketplace) || !Object.hasOwn(marketplace, 'mcp')) return false
  const next = marketplace.mcp
  if (!Array.isArray(next)) return false
  const existingStdio = new Map<string, MarketServer>()
  for (const server of current) {
    if (server.spec.type === 'stdio') existingStdio.set(server.id, server)
  }
  for (const entry of next) {
    if (!isRecord(entry) || !isRecord(entry.spec)) continue
    const { id, spec } = entry
    if (spec.type !== 'stdio' && spec.transport !== 'stdio') continue
    const prev = typeof id === 'string' ? existingStdio.get(id) : undefined
    if (!prev || JSON.stringify(prev.spec) !== JSON.stringify(spec)) return true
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
