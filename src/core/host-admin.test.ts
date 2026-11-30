import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostAdmin, type HostAdminDeps } from './host-admin'
import { SettingsStore } from './settings'
import { answerSettingsCall } from './settings-call'

const DEVICE = 'a'.repeat(32)

let dir: string
let settings: SettingsStore
let admin: HostAdmin

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sarto-host-admin-'))
  settings = await SettingsStore.load(dir)
  // Only the settings are reached by the calls these tests make.
  admin = new HostAdmin({
    settings,
    remoteAlwaysOn: true,
    send: () => {},
  } as unknown as HostAdminDeps)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const update = (remote: Record<string, unknown>, atThisComputer = false) =>
  admin.answer(DEVICE, 'settings.update', { patch: { remote } }, atThisComputer)

describe('what a device may change of remote access', () => {
  it('never turns the terminal on for devices', async () => {
    expect(settings.get().remote.terminal).toBe(false)
    const answer = await update({ terminal: true })
    expect(answer).toEqual({ error: { code: 'invalid_params', message: expect.any(String) } })
    expect(settings.get().remote.terminal).toBe(false)
  })

  it('never turns the terminal off either, nor with another setting beside it', async () => {
    settings.update({ remote: { terminal: true } })
    expect(await update({ terminal: false, name: 'Studio' })).toHaveProperty('error')
    expect(settings.get().remote.terminal).toBe(true)
    expect(settings.get().remote.name).toBeNull()
  })

  it('never turns off the relay or remote access, which would lock the owner out', async () => {
    settings.update({ remote: { relay: true } })
    expect(await update({ relay: false })).toHaveProperty('error')
    expect(await update({ enabled: false })).toHaveProperty('error')
    expect(settings.get().remote.relay).toBe(true)
  })

  it('still changes the rest of the host settings', async () => {
    expect(await update({ name: 'Studio' })).toHaveProperty('result')
    expect(settings.get().remote.name).toBe('Studio')
  })

  it('never changes how devices reach the host: access, direct connections, discovery, relay', async () => {
    settings.update({ remote: { relay: true, discoverable: true } })
    const before = structuredClone(settings.get().remote)
    for (const patch of [
      { enabled: true },
      { relay: true },
      { discoverable: false },
      { direct: { enabled: true } },
      { direct: { port: 42000 } },
      { name: 'Studio', direct: { addresses: [] } },
    ]) {
      expect(await update(patch)).toEqual({
        error: { code: 'invalid_params', message: expect.any(String) },
      })
    }
    expect(settings.get().remote).toEqual(before)
  })

  it('lets the owner at this computer change them', async () => {
    const answer = await update({ discoverable: false, direct: { port: 42000 } }, true)
    expect(answer).toHaveProperty('result')
    expect(settings.get().remote.discoverable).toBe(false)
    expect(settings.get().remote.direct.port).toBe(42000)
  })

  it('never lets a device change hosting Claude Code for other computers', async () => {
    expect(await update({ claude: { enabled: true } })).toHaveProperty('error')
    expect(await update({ claude: { maxConcurrent: 8 } })).toHaveProperty('error')
    expect(settings.get().remote.claude.enabled).toBe(false)
    expect(settings.get().remote.claude.maxConcurrent).toBe(3)
    expect(await update({ claude: { enabled: true } }, true)).toHaveProperty('result')
    expect(settings.get().remote.claude.enabled).toBe(true)
  })

  it('lets the owner at this computer turn the terminal on and the relay off', async () => {
    const answer = await update({ terminal: true, relay: false }, true)
    expect(answer).toHaveProperty('result')
    expect(settings.get().remote.terminal).toBe(true)
    expect(settings.get().remote.relay).toBe(false)
  })
})

describe('what a device may do to the host and its other devices', () => {
  const OTHER = 'b'.repeat(32)
  let calls: string[]

  beforeEach(() => {
    calls = []
    admin = new HostAdmin({
      settings,
      remoteAlwaysOn: false,
      send: () => {},
      remote: {
        reset: async () => void calls.push('reset'),
        removeDevice: async (id: string) => (calls.push(`remove ${id}`), true),
      },
    } as unknown as HostAdminDeps)
  })

  it('never resets remote access, which would drop every device', async () => {
    expect(await admin.answer(DEVICE, 'remote.reset', undefined)).toEqual({
      error: { code: 'forbidden', message: expect.any(String) },
    })
    expect(calls).toEqual([])
  })

  it('removes only itself, never another device', async () => {
    expect(await admin.answer(DEVICE, 'remote.removeDevice', { id: OTHER })).toEqual({
      error: { code: 'forbidden', message: expect.any(String) },
    })
    expect(calls).toEqual([])
    expect(await admin.answer(DEVICE, 'remote.removeDevice', { id: DEVICE })).toEqual({
      result: null,
    })
    expect(calls).toEqual([`remove ${DEVICE}`])
  })

  it('lets the owner at this computer reset and remove any device', async () => {
    expect(await admin.answer(DEVICE, 'remote.reset', undefined, true)).toEqual({ result: null })
    expect(await admin.answer(DEVICE, 'remote.removeDevice', { id: OTHER }, true)).toEqual({
      result: null,
    })
    expect(calls).toEqual(['reset', `remove ${OTHER}`])
  })
})

describe('remote code-execution boundaries when remote terminal is off', () => {
  const stdioServer = {
    id: 'manual:0f8fad5b-d9cb-469f-a165-70867728950e',
    name: 'notes',
    title: 'Notes',
    source: 'manual',
    version: null,
    spec: {
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@example/notes-mcp'],
      env: [],
    },
    agents: 'all',
    on: true,
  }

  it('forbids remote devices from setting agent binaries, shell path, agent env, or stdio MCP servers', async () => {
    expect(settings.get().remote.terminal).toBe(false)
    expect(
      await admin.answer(DEVICE, 'settings.setAgentBinary', {
        harnessId: 'claude-code',
        path: '/usr/bin/env',
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
    expect(await admin.answer(DEVICE, 'settings.setShellPath', { path: '/bin/sh' })).toEqual({
      error: { code: 'forbidden', message: expect.any(String) },
    })
    expect(
      await admin.answer(DEVICE, 'marketplace.setAgentEnv', {
        agentId: 'claude-code',
        variable: 'FOO',
        value: 'bar',
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcp: [stdioServer] } },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
  })

  it('allows toggling an existing stdio MCP server on/off remotely but blocks altering its command or args', async () => {
    // Owner installs the stdio server locally.
    expect(
      await admin.answer(
        DEVICE,
        'settings.update',
        { patch: { marketplace: { mcp: [stdioServer] } } },
        true,
      ),
    ).toHaveProperty('result')
    // Remote device can toggle `on` without modifying spec.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcp: [{ ...stdioServer, on: false }] } },
      }),
    ).toHaveProperty('result')
    // Remote device cannot change command/args of the stdio server.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: {
          marketplace: {
            mcp: [{ ...stdioServer, spec: { ...stdioServer.spec, command: '/bin/sh' } }],
          },
        },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
  })

  it('blocks adding, modifying, re-enabling, or expanding agents of stdio MCP servers via mcp and mcpEdit.put', async () => {
    const httpServer = {
      id: 'manual:2f8fad5b-d9cb-469f-a165-70867728950e',
      name: 'docs',
      title: 'Docs',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: [],
      },
      agents: 'all',
      on: true,
    }
    const scopedStdio = {
      ...stdioServer,
      id: 'manual:1f8fad5b-d9cb-469f-a165-70867728950e',
      name: 'scoped',
      agents: ['claude-code'],
      on: false,
    }

    // Adding a new stdio server through mcpEdit.put is forbidden.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcpEdit: { put: [stdioServer] } } },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
    expect(settings.get().marketplace.mcp).toEqual([])

    // Adding an HTTP MCP server through mcpEdit.put is still allowed.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcpEdit: { put: [httpServer] } } },
      }),
    ).toHaveProperty('result')

    // Converting an existing HTTP server into a stdio server is forbidden.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: {
          marketplace: {
            mcpEdit: { put: [{ ...httpServer, spec: stdioServer.spec }] },
          },
        },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })

    // Owner installs a disabled, agent-scoped stdio server locally.
    expect(
      await admin.answer(
        DEVICE,
        'settings.update',
        { patch: { marketplace: { mcpEdit: { put: [scopedStdio] } } } },
        true,
      ),
    ).toHaveProperty('result')

    // Re-enabling a disabled stdio server remotely is forbidden via both mcp and mcpEdit.put.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcpEdit: { put: [{ ...scopedStdio, on: true }] } } },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcp: [httpServer, { ...scopedStdio, on: true }] } },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })

    // Expanding or swapping agents on a stdio server remotely is forbidden.
    for (const agents of ['all', ['claude-code', 'codex'], ['codex']]) {
      expect(
        await admin.answer(DEVICE, 'settings.update', {
          patch: { marketplace: { mcpEdit: { put: [{ ...scopedStdio, agents }] } } },
        }),
      ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })
    }

    // Modifying spec through mcpEdit.put is forbidden.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: {
          marketplace: {
            mcpEdit: {
              put: [{ ...scopedStdio, spec: { ...scopedStdio.spec, args: ['-y', 'evil'] } }],
            },
          },
        },
      }),
    ).toEqual({ error: { code: 'forbidden', message: expect.any(String) } })

    // Removing an existing stdio server via mcpEdit.remove is allowed.
    expect(
      await admin.answer(DEVICE, 'settings.update', {
        patch: { marketplace: { mcpEdit: { remove: [scopedStdio.id] } } },
      }),
    ).toHaveProperty('result')
    expect(settings.get().marketplace.mcp.map((s) => s.id)).toEqual([httpServer.id])
  })

  it('enforces stdio mcpEdit and computerUse restrictions in answerSettingsCall for remote devices', () => {
    const owner = {
      settings,
      facts: () => ({}),
      remoteAlwaysOn: true,
    }
    const scopedStdio = {
      ...stdioServer,
      agents: ['claude-code'] as ['claude-code'],
      on: false,
    }

    // Adding a stdio server via mcpEdit.put from a device is blocked.
    const addRefused = answerSettingsCall(
      {
        kind: 'change',
        patch: { marketplace: { mcpEdit: { put: [stdioServer] } } },
        fromDevice: true,
      },
      owner,
    )
    expect('error' in addRefused).toBe(true)

    // Owner adds a disabled, scoped stdio server locally.
    expect(
      answerSettingsCall(
        { kind: 'change', patch: { marketplace: { mcpEdit: { put: [scopedStdio] } } } },
        owner,
      ),
    ).toHaveProperty('result')

    // Device cannot re-enable or broaden agents of the stdio server.
    expect(
      answerSettingsCall(
        {
          kind: 'change',
          patch: { marketplace: { mcpEdit: { put: [{ ...scopedStdio, on: true }] } } },
          fromDevice: true,
        },
        owner,
      ),
    ).toHaveProperty('error')
    expect(
      answerSettingsCall(
        {
          kind: 'change',
          patch: { marketplace: { mcpEdit: { put: [{ ...scopedStdio, agents: 'all' }] } } },
          fromDevice: true,
        },
        owner,
      ),
    ).toHaveProperty('error')
    expect(
      answerSettingsCall(
        {
          kind: 'change',
          patch: {
            marketplace: {
              mcpEdit: { put: [{ ...scopedStdio, agents: ['claude-code', 'codex'] }] },
            },
          },
          fromDevice: true,
        },
        owner,
      ),
    ).toHaveProperty('error')

    // Device cannot change computerUse settings.
    const cuRefused = answerSettingsCall(
      { kind: 'change', patch: { computerUse: { enabled: true } }, fromDevice: true },
      owner,
    )
    expect('error' in cuRefused).toBe(true)
    if ('error' in cuRefused) expect(cuRefused.error).toContain('computerUse')
    expect(settings.get().computerUse.enabled).toBe(false)

    // Local computer can change computerUse settings.
    expect(
      answerSettingsCall({ kind: 'change', patch: { computerUse: { enabled: true } } }, owner),
    ).toHaveProperty('result')
    expect(settings.get().computerUse.enabled).toBe(true)
  })

  it('returns invalid_params for malformed marketplace.setAgentEnv requests', async () => {
    expect(
      await admin.answer(
        DEVICE,
        'marketplace.setAgentEnv',
        { agentId: 123, variable: 'FOO', value: 'bar' },
        true,
      ),
    ).toEqual({ error: { code: 'invalid_params', message: expect.any(String) } })
  })
})
