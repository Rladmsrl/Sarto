import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sealItemJson, sealScopeJson } from '@shared/sync/crypto'
import {
  emptyLwwMap,
  putLwwItem,
  type HostConfigScopeDoc,
  type SyncScope,
  type SyncedUsageRecord,
} from '@shared/sync/protocol'
import { createLogger } from '../../core/log'
import { MarketKeys, marketKeysFile } from '../../core/market-keys'
import { SettingsStore } from '../../core/settings'
import { ThemeStore, readThemeFolder } from '../../core/themes'
import { NO_SYSTEM_ENCRYPTION } from '../key'
import { SartoSyncService, type SyncAccountLink, type SyncSocketLike } from './service'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function noopSocket(): SyncSocketLike {
  return {
    send: () => {},
    close: () => {},
    addEventListener: () => {},
  }
}

describe('SartoSyncService conflict retry exhaustion & persistence (#7465)', () => {
  it('throws on 409 retry exhaustion, preserves applied remote baseline and dirty scope, and succeeds on next sync', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sarto-sync-conflict-'))
    const dataPath = path.join(root, 'data')
    const homeDir = path.join(root, 'home')
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const log = createLogger('sync-conflict')
    const settings = await SettingsStore.load(dataPath)
    const marketKeys = await MarketKeys.load({
      file: marketKeysFile(dataPath),
      cipher: NO_SYSTEM_ENCRYPTION,
      plainTextAllowed: true,
      servers: () => settings.get().marketplace.mcp,
      changed: () => {},
      log,
    })
    const themesDir = path.join(dataPath, 'themes')
    const themes = new ThemeStore(await readThemeFolder(themesDir), 'sarto', {
      dir: themesDir,
      select: () => {},
      changed: () => {},
    })

    let keybag: unknown = null
    const scopeRevs: Partial<Record<SyncScope, { rev: number; envelope: unknown }>> = {}
    const usageRevs: Record<string, { rev: number; envelope: unknown }> = {}
    let conflictCount = 0
    let serverMasterKey: Uint8Array | null = null
    let hostConfigPuts = 0

    const accountLink: SyncAccountLink = {
      origin: () => 'https://sync.test',
      profile: () => ({ id: 'acc-1', email: 'test@example.com', name: 'Tester' }),
      token: async () => 'access-token-1',
      signOut: async () => {},
    }

    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null

      if (parsed.pathname === '/v1/sync/manifest' && method === 'GET') {
        const scopes: Record<string, { rev: number; updatedAt: number; updatedBy: string }> = {}
        for (const [scope, entry] of Object.entries(scopeRevs)) {
          if (entry) scopes[scope] = { rev: entry.rev, updatedAt: Date.now(), updatedBy: 'other' }
        }
        const usage: Record<string, { rev: number; updatedAt: number; updatedBy: string }> = {}
        for (const [k, entry] of Object.entries(usageRevs)) {
          usage[k] = { rev: entry.rev, updatedAt: Date.now(), updatedBy: 'other' }
        }
        return Response.json({
          keybag,
          scopes,
          items: { usage },
          pendingApprovals: [],
        })
      }

      if (parsed.pathname === '/v1/sync/keybag' && method === 'PUT') {
        keybag = body?.keybag ?? null
        return Response.json({ ok: true })
      }

      if (parsed.pathname === '/v1/sync/approvals' && method === 'GET') {
        return Response.json({ approvals: [] })
      }

      const scopeMatch = /^\/v1\/sync\/scopes\/([^/]+)$/.exec(parsed.pathname)
      if (scopeMatch && method === 'PUT') {
        const scope = scopeMatch[1] as SyncScope
        if (scope === 'host-config') {
          hostConfigPuts++
          if (conflictCount > 0 && serverMasterKey) {
            conflictCount--
            const currentRev = (scopeRevs['host-config']?.rev ?? 0) + 1
            let remoteDoc: HostConfigScopeDoc = emptyLwwMap()
            remoteDoc = putLwwItem(
              remoteDoc,
              'defaultAgent',
              'codex',
              Date.now() + 10_000,
              'remote-node',
            )
            const remoteEnv = await sealScopeJson(
              serverMasterKey,
              'host-config',
              currentRev,
              remoteDoc,
            )
            scopeRevs['host-config'] = { rev: currentRev, envelope: remoteEnv }
            return Response.json(
              {
                error: 'conflict',
                current: {
                  scope: 'host-config',
                  rev: currentRev,
                  updatedAt: Date.now(),
                  updatedBy: 'remote-node',
                  envelope: remoteEnv,
                },
              },
              { status: 409 },
            )
          }
        }
        const nextRev = (scopeRevs[scope]?.rev ?? 0) + 1
        scopeRevs[scope] = { rev: nextRev, envelope: body?.envelope }
        return Response.json({ rev: nextRev })
      }

      if (scopeMatch && method === 'GET') {
        const scope = scopeMatch[1] as SyncScope
        const entry = scopeRevs[scope]
        if (!entry) return new Response('', { status: 404 })
        return Response.json({
          scope,
          rev: entry.rev,
          updatedAt: Date.now(),
          updatedBy: 'remote-node',
          envelope: entry.envelope,
        })
      }

      const usageMatch = /^\/v1\/sync\/scopes\/usage\/items\/([^/]+)$/.exec(parsed.pathname)
      if (usageMatch && method === 'PUT') {
        const key = decodeURIComponent(usageMatch[1]!)
        const nextRev = (usageRevs[key]?.rev ?? 0) + 1
        usageRevs[key] = { rev: nextRev, envelope: body?.envelope }
        return Response.json({ rev: nextRev })
      }

      return Response.json({ ok: true })
    }

    const sync = await SartoSyncService.start({
      dataPath,
      homeDir,
      account: accountLink,
      cipher: NO_SYSTEM_ENCRYPTION,
      settings,
      marketKeys,
      themes,
      relaySeedBase64: null,
      hostPublicKey: () => null,
      hostName: () => 'Test Mac',
      configureRelay: () => {},
      addTrustedDevice: async () => {},
      knownDeviceIds: () => new Set(),
      reloadMemory: () => {},
      fetchImpl,
      openSocket: noopSocket,
      log,
    })
    cleanups.push(() => sync.stop())

    await sync.accountChanged()
    await sync.setupVault()
    await sync.syncNow()

    // Read the master key stored in plaintext config so the mock server can seal valid 409 records.
    const cfgRaw = JSON.parse(await readFile(path.join(dataPath, 'sarto-sync.json'), 'utf8')) as {
      masterKeyBase64: string
    }
    serverMasterKey = Buffer.from(cfgRaw.masterKeyBase64, 'base64url')

    // Dirty host-config locally and force 4 consecutive 409 conflicts (exhausting all 4 attempts).
    conflictCount = 4
    hostConfigPuts = 0
    settings.update({ git: { backgroundFetch: !settings.get().git.backgroundFetch } })
    await expect(sync.syncNow()).rejects.toThrow(
      /Failed to push scope "host-config" after conflict retries/,
    )
    expect(hostConfigPuts).toBe(4)

    // Remote winner ('codex') from the 409 responses was applied locally and persisted in replica,
    // AND host-config stayed dirty on disk so the next sync pushes cleanly!
    expect(settings.get().general.defaultAgent).toBe('codex')
    const replicaOnDisk = JSON.parse(
      await readFile(path.join(dataPath, 'state', 'sarto-sync-replica.json'), 'utf8'),
    ) as { revisions: Record<string, number>; dirtyScopes?: string[] }
    expect(replicaOnDisk.revisions['host-config']).toBeGreaterThanOrEqual(5)
    expect(replicaOnDisk.dirtyScopes).toContain('host-config')

    // Next sync succeeds and clears the dirty scope.
    hostConfigPuts = 0
    await sync.syncNow()
    expect(hostConfigPuts).toBe(1)
    const replicaAfter = JSON.parse(
      await readFile(path.join(dataPath, 'state', 'sarto-sync-replica.json'), 'utf8'),
    ) as { dirtyScopes?: string[] }
    expect(replicaAfter.dirtyScopes ?? []).not.toContain('host-config')
  })

  it('throws on 409 retry exhaustion for usage items and preserves dirty usage key', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sarto-sync-usage-conflict-'))
    const dataPath = path.join(root, 'data')
    const homeDir = path.join(root, 'home')
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const log = createLogger('sync-usage-conflict')
    const settings = await SettingsStore.load(dataPath)
    const marketKeys = await MarketKeys.load({
      file: marketKeysFile(dataPath),
      cipher: NO_SYSTEM_ENCRYPTION,
      plainTextAllowed: true,
      servers: () => settings.get().marketplace.mcp,
      changed: () => {},
      log,
    })
    const themesDir = path.join(dataPath, 'themes')
    const themes = new ThemeStore(await readThemeFolder(themesDir), 'sarto', {
      dir: themesDir,
      select: () => {},
      changed: () => {},
    })

    let keybag: unknown = null
    const scopeRevs: Partial<Record<SyncScope, { rev: number; envelope: unknown }>> = {}
    let usageRev = 0
    let usageConflicts = 0
    let usagePuts = 0
    let serverMasterKey: Uint8Array | null = null
    const ownDeviceId = '0123456789abcdef'

    const accountLink: SyncAccountLink = {
      origin: () => 'https://sync.test',
      profile: () => ({ id: 'acc-1', email: 'test@example.com', name: 'Tester' }),
      token: async () => 'access-token-1',
      signOut: async () => {},
    }

    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null

      if (parsed.pathname === '/v1/sync/manifest' && method === 'GET') {
        const scopes: Record<string, { rev: number; updatedAt: number; updatedBy: string }> = {}
        for (const [scope, entry] of Object.entries(scopeRevs)) {
          if (entry) scopes[scope] = { rev: entry.rev, updatedAt: Date.now(), updatedBy: 'other' }
        }
        return Response.json({
          keybag,
          scopes,
          items: {
            usage:
              usageRev > 0
                ? { [ownDeviceId]: { rev: usageRev, updatedAt: Date.now(), updatedBy: 'other' } }
                : {},
          },
          pendingApprovals: [],
        })
      }

      if (parsed.pathname === '/v1/sync/keybag' && method === 'PUT') {
        keybag = body?.keybag ?? null
        return Response.json({ ok: true })
      }
      if (parsed.pathname === '/v1/sync/approvals' && method === 'GET') {
        return Response.json({ approvals: [] })
      }

      const scopeMatch = /^\/v1\/sync\/scopes\/([^/]+)$/.exec(parsed.pathname)
      if (scopeMatch && method === 'PUT') {
        const scope = scopeMatch[1] as SyncScope
        const nextRev = (scopeRevs[scope]?.rev ?? 0) + 1
        scopeRevs[scope] = { rev: nextRev, envelope: body?.envelope }
        return Response.json({ rev: nextRev })
      }

      const usageMatch = /^\/v1\/sync\/scopes\/usage\/items\/([^/]+)$/.exec(parsed.pathname)
      if (usageMatch && method === 'PUT') {
        const key = decodeURIComponent(usageMatch[1]!)
        usagePuts++
        if (usageConflicts > 0 && serverMasterKey) {
          usageConflicts--
          usageRev++
          const remoteRecord: SyncedUsageRecord = {
            v: 1,
            deviceId: key,
            deviceName: 'Test Mac',
            updatedAt: Date.now() - 1000,
          }
          const remoteEnv = await sealItemJson(
            serverMasterKey,
            'usage',
            key,
            usageRev,
            remoteRecord,
            {
              compress: true,
            },
          )
          return Response.json(
            {
              error: 'conflict',
              current: {
                scope: 'usage',
                key,
                rev: usageRev,
                updatedAt: Date.now(),
                updatedBy: 'other',
                envelope: remoteEnv,
              },
            },
            { status: 409 },
          )
        }
        usageRev++
        return Response.json({ rev: usageRev })
      }

      if (usageMatch && method === 'GET') {
        const key = decodeURIComponent(usageMatch[1]!)
        const remoteRecord: SyncedUsageRecord = {
          v: 1,
          deviceId: key,
          deviceName: 'Test Mac',
          updatedAt: Date.now() - 2000,
        }
        const remoteEnv = await sealItemJson(
          serverMasterKey!,
          'usage',
          key,
          usageRev,
          remoteRecord,
          {
            compress: true,
          },
        )
        return Response.json({
          scope: 'usage',
          key,
          rev: usageRev,
          updatedAt: Date.now(),
          updatedBy: 'other',
          envelope: remoteEnv,
        })
      }

      return Response.json({ ok: true })
    }

    let exportedBuckets = 1
    const sync = await SartoSyncService.start({
      dataPath,
      homeDir,
      usageDeviceId: ownDeviceId,
      account: accountLink,
      cipher: NO_SYSTEM_ENCRYPTION,
      settings,
      marketKeys,
      themes,
      relaySeedBase64: null,
      hostPublicKey: () => null,
      hostName: () => 'Test Mac',
      configureRelay: () => {},
      addTrustedDevice: async () => {},
      knownDeviceIds: () => new Set(),
      reloadMemory: () => {},
      exportHostUsage: async () => ({
        updatedAt: Date.now(),
        fromComputer: true,
        computerSources: { 'claude-code': 'sarto' },
        buckets: [
          {
            quarter: 1,
            source: 'sarto',
            agentId: 'claude-code',
            model: 'claude-sonnet-4',
            project: '',
            rows: exportedBuckets,
            input: exportedBuckets * 100,
            output: 50,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
            turns: exportedBuckets,
          },
        ],
      }),
      fetchImpl,
      openSocket: noopSocket,
      log,
    })
    cleanups.push(() => sync.stop())

    await sync.accountChanged()
    await sync.setupVault()
    await sync.syncNow()

    const cfgRaw = JSON.parse(await readFile(path.join(dataPath, 'sarto-sync.json'), 'utf8')) as {
      masterKeyBase64: string
    }
    serverMasterKey = Buffer.from(cfgRaw.masterKeyBase64, 'base64url')

    // Change usage and force 4 consecutive 409 conflicts.
    exportedBuckets = 2
    usageConflicts = 4
    usagePuts = 0
    await expect(sync.syncNow()).rejects.toThrow(
      new RegExp(`Failed to push usage item "${ownDeviceId}" after conflict retries`),
    )
    expect(usagePuts).toBe(4)

    const replicaOnDisk = JSON.parse(
      await readFile(path.join(dataPath, 'state', 'sarto-sync-replica.json'), 'utf8'),
    ) as { dirtyUsageKeys?: string[] }
    expect(replicaOnDisk.dirtyUsageKeys).toContain(ownDeviceId)

    // Next sync pushes cleanly and clears dirtyUsageKeys.
    usagePuts = 0
    await sync.syncNow()
    expect(usagePuts).toBe(1)
    const replicaAfter = JSON.parse(
      await readFile(path.join(dataPath, 'state', 'sarto-sync-replica.json'), 'utf8'),
    ) as { dirtyUsageKeys?: string[] }
    expect(replicaAfter.dirtyUsageKeys ?? []).not.toContain(ownDeviceId)
  })
})
