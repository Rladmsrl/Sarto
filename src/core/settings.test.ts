import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { splitSettingsPatch } from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { SettingsStore } from './settings'
import {
  hostSettings,
  mergeSettings,
  parseSettingsFile,
  validateSettingsPatch,
} from './settings-schema'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sarto-settings-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const save = (value: unknown): Promise<void> =>
  writeFile(join(dir, 'settings.json'), typeof value === 'string' ? value : JSON.stringify(value))

describe('the first start record on load', () => {
  it('leaves a host without a settings file to run its first start', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup).toEqual({ done: false })
  })

  it('counts a file from before the record as a host set up by hand', async () => {
    await save({ version: 1, general: { language: 'en' } })
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup).toEqual({ done: true })
  })

  it('counts an unreadable file the same, since it has history', async () => {
    await save('{ not json')
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup.done).toBe(true)
  })

  it('keeps a record that says the first start has not run', async () => {
    await save({ version: 1, initialSetup: { done: false } })
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup.done).toBe(false)
  })
})

describe('the onboarding on load', () => {
  it('starts the onboarding on a fresh install', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding).toEqual({ done: false, step: 'welcome' })
  })

  it('skips the onboarding for a file from before it', async () => {
    await save({ version: 1, initialSetup: { done: true }, general: { language: 'en' } })
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding.done).toBe(true)
  })

  it('skips it for an unreadable file too, since it has history', async () => {
    await save('{ not json')
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding.done).toBe(true)
  })

  it('resumes an unfinished onboarding at its step, dropping a section it no longer has', async () => {
    await save({
      version: 1,
      initialSetup: { done: true },
      onboarding: { done: false, step: 'agents' },
      cloud: { enabled: false },
    })
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding).toEqual({ done: false, step: 'agents' })
    expect(store.get()).not.toHaveProperty('cloud')
  })

  it('falls back to the defaults for values it does not know', async () => {
    await save({ version: 1, onboarding: { done: 'no', step: 'nowhere' }, cloud: { enabled: 0 } })
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding).toEqual({ done: false, step: 'welcome' })
  })
})

describe('the MCP section on load', () => {
  it('reads the agents without the Sarto MCP server', async () => {
    await save({ version: 1, mcp: { sarto: { off: ['pi', 'nope'] } } })
    const store = await SettingsStore.load(dir)
    expect(store.get().mcp).toEqual({ sarto: { off: ['pi'] } })
  })
})

it('ignores the retired notification switches on load and rejects them in new settings', () => {
  const notifications = { permission: false, sound: true, badge: false, island: false }
  const { settings, problems } = parseSettingsFile({ version: 1, notifications })
  expect(problems).toEqual([])
  expect(settings).not.toHaveProperty('notifications')
  expect(settings).toEqual(DEFAULT_SETTINGS)
  expect(() => validateSettingsPatch({ notifications } as never)).toThrow()
})

it('drops retired harness choices on load and rejects them in new settings', () => {
  const general = {
    defaultAgent: 'fast-agent',
    lightModel: { mode: 'pinned', agentId: 'minion', model: 'old' },
  }
  const { settings, problems } = parseSettingsFile({
    version: 1,
    general,
    agents: { 'fast-agent': { enabled: true }, codex: { enabled: true } },
    disabledAgents: ['minion', 'pi'],
    mcp: { sarto: { off: ['fast-agent', 'codex'] } },
  })
  expect(problems).toEqual([])
  expect(settings.general.defaultAgent).toBeNull()
  expect(settings.general.lightModel).toEqual({ mode: 'small' })
  expect(settings.agents).toEqual({ codex: { enabled: true } })
  expect(settings.disabledAgents).toEqual(['pi'])
  expect(settings.mcp.sarto.off).toEqual(['codex'])
  expect(() => validateSettingsPatch({ general })).toThrow()
})

describe('adding the agents the first start found', () => {
  it('adds the default agents in the list order and records them once', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['codex', 'not-a-harness', 'claude-code', 'codex'])
    expect(next.initialSetup).toEqual({ done: true })
    expect(next.agents['claude-code']).toEqual({ enabled: true })
    expect(next.agents.codex).toEqual({ enabled: true })
    expect(store.firstStart(['opencode']).agents.opencode).toBeUndefined()
    await store.flush()
  })

  it('makes the first agent added the default when none is chosen', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.firstStart(['codex', 'claude-code']).general.defaultAgent).toBe('claude-code')
    await store.flush()
  })

  it('keeps a default agent that was chosen', async () => {
    await save({
      version: 1,
      initialSetup: { done: false },
      general: { defaultAgent: 'pi' },
    })
    const store = await SettingsStore.load(dir)
    expect(store.firstStart(['claude-code']).general.defaultAgent).toBe('pi')
    await store.flush()
  })

  it('is done even when it found nothing', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.firstStart([]).initialSetup).toEqual({ done: true })
    await store.flush()
  })

  it('adds every harness whose own program was found, npm packages included', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['deepseek', 'gemini', 'opencode'])
    expect(next.agents.deepseek).toEqual({ enabled: true })
    expect(next.agents.gemini).toEqual({ enabled: true })
    expect(next.agents.opencode).toEqual({ enabled: true })
    expect(next.general.defaultAgent).toBe('opencode')
    await store.flush()
  })

  it('never adds the development agent, which needs no adding', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.firstStart(['fake-agent']).agents['fake-agent']).toBeUndefined()
    await store.flush()
  })

  it('adds Antigravity, which runs the user agy, after the others', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['antigravity', 'codex'])
    expect(next.agents.antigravity).toEqual({ enabled: true })
    expect(next.general.defaultAgent).toBe('codex')
    await store.flush()
  })

  it('leaves a harness the user removed before as it is', async () => {
    await save({
      version: 1,
      initialSetup: { done: false },
      agents: { codex: { enabled: false } },
    })
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['claude-code', 'codex'])
    expect(next.agents['claude-code']).toEqual({ enabled: true })
    expect(next.agents.codex).toEqual({ enabled: false })
    await store.flush()
  })
})

describe('where worktrees go', () => {
  it('puts them beside each project until a folder is chosen', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().git.worktreeRoot).toBeNull()
  })

  it('keeps an absolute folder and drops anything else on load', async () => {
    const root = join(dir, 'worktrees')
    await save({ version: 1, git: { backgroundFetch: true, worktreeRoot: root } })
    expect((await SettingsStore.load(dir)).get().git).toEqual({
      backgroundFetch: true,
      worktreeRoot: root,
    })
    for (const bad of ['relative/worktrees', '', 7, `${root}\0x`]) {
      await save({ version: 1, git: { worktreeRoot: bad } })
      expect((await SettingsStore.load(dir)).get().git.worktreeRoot).toBeNull()
    }
  })

  it('takes an absolute folder or null in a change and refuses the rest', () => {
    const root = join(dir, 'worktrees')
    expect(validateSettingsPatch({ git: { worktreeRoot: root } })).toEqual({
      git: { worktreeRoot: root },
    })
    expect(validateSettingsPatch({ git: { worktreeRoot: null } })).toEqual({
      git: { worktreeRoot: null },
    })
    for (const bad of ['relative', '', 3, `${root}\0x`]) {
      expect(() => validateSettingsPatch({ git: { worktreeRoot: bad } })).toThrow()
    }
  })
})

describe('the mode new sessions start in', () => {
  const modes = {
    'claude-code': 'bypassPermissions',
    codex: 'agent-full-access',
    deepseek: 'danger-full-access',
    antigravity: 'dangerously-skip-permissions',
  }

  it('keeps any mode the user chose on load, full access included', async () => {
    await save({ version: 1, startModes: { ...modes, opencode: 'build' } })
    expect((await SettingsStore.load(dir)).get().startModes).toEqual(modes)
  })

  it('takes full access in a change, and refuses an agent that takes no mode', () => {
    expect(validateSettingsPatch({ startModes: modes })).toEqual({ startModes: modes })
    expect(validateSettingsPatch({ startModes: { codex: null } })).toEqual({
      startModes: { codex: null },
    })
    for (const bad of [{ opencode: 'build' }, { codex: '' }, { codex: 7 }]) {
      expect(() => validateSettingsPatch({ startModes: bad })).toThrow()
    }
  })
})

describe('the model of lightweight tasks', () => {
  const pinned = { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' }

  it('picks a small model until another is chosen, and keeps a valid choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual({ mode: 'small' })
    for (const choice of [{ mode: 'session' }, pinned]) {
      await save({ version: 1, general: { lightModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual(choice)
    }
  })

  const bad = [
    'small',
    { mode: 'other' },
    { mode: 'small', agentId: 'codex' },
    { mode: 'pinned', agentId: 'codex' },
    { mode: 'pinned', agentId: 'not an agent', model: 'm' },
    { mode: 'pinned', agentId: 'codex', model: ' ' },
    { mode: 'pinned', agentId: 'codex', model: 'm\0' },
    { mode: 'pinned', agentId: 'codex', model: 'm'.repeat(201) },
    { ...pinned, extra: true },
  ]

  it('drops anything else on load', async () => {
    for (const choice of bad) {
      await save({ version: 1, general: { lightModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual({ mode: 'small' })
    }
  })

  it('takes one of the three in a change, replaced whole, and refuses the rest', () => {
    const patch = validateSettingsPatch({ general: { lightModel: pinned } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.lightModel).toEqual(pinned)
    const back = mergeSettings(
      next,
      validateSettingsPatch({ general: { lightModel: { mode: 'session' } } }),
    )
    expect(back.general.lightModel).toEqual({ mode: 'session' })
    for (const choice of bad) {
      expect(() => validateSettingsPatch({ general: { lightModel: choice } })).toThrow()
    }
  })

  it('is kept by the host and reaches its agent host', () => {
    expect(splitSettingsPatch({ general: { lightModel: { mode: 'session' } } })).toEqual({
      host: { general: { lightModel: { mode: 'session' } } },
      client: null,
    })
    const settings = mergeSettings(DEFAULT_SETTINGS, {
      general: { lightModel: { mode: 'session' } },
    })
    expect(hostSettings(settings, 'en').lightModel).toEqual({ mode: 'session' })
  })
})

describe('letting agents type passwords', () => {
  it('is off until the user turns it on', () => {
    expect(DEFAULT_SETTINGS.general.agentPasswords).toBe(false)
    expect(hostSettings(DEFAULT_SETTINGS, 'en').agentPasswords).toBe(false)
  })

  it('is kept by the host, so a client never turns it on for its own computer instead', () => {
    expect(splitSettingsPatch({ general: { agentPasswords: true } })).toEqual({
      host: { general: { agentPasswords: true } },
      client: null,
    })
    const settings = mergeSettings(DEFAULT_SETTINGS, { general: { agentPasswords: true } })
    expect(hostSettings(settings, 'en').agentPasswords).toBe(true)
  })
})

describe('when idle sessions let their agent go', () => {
  it('releases by memory until the user picks, with Custom at 5 and 30 minutes and no limit', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().idleSessions).toEqual({
      release: 'auto',
      outOfView: 5,
      inView: 30,
      limit: null,
    })
    expect(hostSettings(store.get(), 'en').idleSessions).toEqual(store.get().idleSessions)
  })

  it('takes only the listed modes, minutes and limits in a change', () => {
    for (const release of ['auto', 'custom', 'never']) {
      expect(validateSettingsPatch({ idleSessions: { release } })).toEqual({
        idleSessions: { release },
      })
    }
    for (const outOfView of [1, 5, 15, 30, 60]) {
      expect(() => validateSettingsPatch({ idleSessions: { outOfView } })).not.toThrow()
    }
    for (const inView of [5, 15, 30, 60]) {
      expect(() => validateSettingsPatch({ idleSessions: { inView } })).not.toThrow()
    }
    for (const limit of [null, 1, 2, 3, 5]) {
      expect(() => validateSettingsPatch({ idleSessions: { limit } })).not.toThrow()
    }
    for (const bad of [
      { release: 'always' },
      { release: null },
      { outOfView: 0 },
      { outOfView: 2 },
      { outOfView: '5' },
      { outOfView: 120 },
      { inView: 1 },
      { inView: 45 },
      { limit: 0 },
      { limit: 4 },
      { limit: 'none' },
      { limit: 1.5 },
      { other: true },
    ]) {
      expect(() => validateSettingsPatch({ idleSessions: bad })).toThrow()
    }
    expect(() => validateSettingsPatch({ idleSessions: 'never' })).toThrow()
  })

  it('merges a change key by key and keeps it the host’s', () => {
    const before = structuredClone(DEFAULT_SETTINGS)
    const patch = validateSettingsPatch({ idleSessions: { release: 'custom', limit: 2 } })
    expect(mergeSettings(before, patch).idleSessions).toEqual({
      release: 'custom',
      outOfView: 5,
      inView: 30,
      limit: 2,
    })
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })
  })

  it('keeps the valid values of a stored section and drops the rest', async () => {
    await save({
      version: 1,
      idleSessions: { release: 'custom', outOfView: 60, inView: 7, limit: 3, extra: 1 },
    })
    expect((await SettingsStore.load(dir)).get().idleSessions).toEqual({
      release: 'custom',
      outOfView: 60,
      inView: 30,
      limit: 3,
    })
    await save({ version: 1, idleSessions: 'never' })
    expect((await SettingsStore.load(dir)).get().idleSessions.release).toBe('auto')
  })
})

describe('edits to the servers and skills Sarto keeps', () => {
  const server = (id: string, name = id, over: Record<string, unknown> = {}) => ({
    id: `io.example/${id}`,
    name,
    title: name,
    source: 'registry',
    version: '1.0.0',
    spec: { type: 'stdio', command: 'npx', args: ['-y', `${name}@1.0.0`], env: [] },
    agents: 'all',
    on: true,
    ...over,
  })
  const skill = (id: string, name = id) => ({
    id: `github:example/${id}`,
    name,
    description: 'A skill.',
    source: 'github',
    origin: `https://github.com/example/${id}`,
    version: '1.0.0',
    agents: 'all',
    on: true,
  })
  const names = (list: { name: string }[]) => list.map((item) => item.name)

  it('adds each server to the list the host holds, not the one its sender read', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first')] } })
    // Two installs that began from a list holding only the first server.
    store.update({ marketplace: { mcpEdit: { put: [server('second')] } } })
    store.update({ marketplace: { mcpEdit: { put: [server('third')] } } })
    expect(names(store.get().marketplace.mcp)).toEqual(['first', 'second', 'third'])
  })

  it('adds each skill to the list the host holds', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { skillsEdit: { put: [skill('one')] } } })
    store.update({ marketplace: { skillsEdit: { put: [skill('two')] } } })
    expect(names(store.get().marketplace.skills)).toEqual(['one', 'two'])
  })

  it('replaces an entry in place by its id and removes by id', async () => {
    const store = await SettingsStore.load(dir)
    store.update({
      marketplace: { mcp: [server('first'), server('second'), server('third')] },
    })
    store.update({
      marketplace: { mcpEdit: { put: [server('second', 'second', { on: false })] } },
    })
    expect(store.get().marketplace.mcp.map((s) => [s.name, s.on])).toEqual([
      ['first', true],
      ['second', false],
      ['third', true],
    ])
    store.update({ marketplace: { mcpEdit: { remove: [server('first').id, 'io.example/gone'] } } })
    expect(names(store.get().marketplace.mcp)).toEqual(['second', 'third'])
  })

  it('refuses an edit that repeats another entry’s name and changes nothing', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first', 'notes')] } })
    expect(() =>
      store.update({ marketplace: { mcpEdit: { put: [server('second', 'notes')] } } }),
    ).toThrow(/repeats/)
    expect(names(store.get().marketplace.mcp)).toEqual(['notes'])
    store.update({ marketplace: { skillsEdit: { put: [skill('one', 'greeter')] } } })
    expect(() =>
      store.update({ marketplace: { skillsEdit: { put: [skill('two', 'greeter')] } } }),
    ).toThrow(/repeats/)
    expect(names(store.get().marketplace.skills)).toEqual(['greeter'])
  })

  it('still takes a whole list from a client that sends one', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first'), server('second')] } })
    store.update({ marketplace: { mcp: [server('third')] } })
    expect(names(store.get().marketplace.mcp)).toEqual(['third'])
  })

  it('checks the entries and ids an edit carries', () => {
    expect(() =>
      validateSettingsPatch({ marketplace: { mcpEdit: { put: [{ ...server('a'), id: 'x' }] } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ marketplace: { mcpEdit: { put: [server('a'), server('a')] } } }),
    ).toThrow(/repeats/)
    expect(() => validateSettingsPatch({ marketplace: { mcpEdit: { remove: [3] } } })).toThrow()
    expect(() => validateSettingsPatch({ marketplace: { mcpEdit: { drop: [] } } })).toThrow()
    expect(() => validateSettingsPatch({ marketplace: { skillsEdit: 'all' } })).toThrow()
  })
})

describe('the terminal font', () => {
  it('uses the theme’s code font until a face is named', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().terminal.fontFamily).toBeUndefined()
  })

  it('keeps a stored face and drops one that could break out of a font stack on load', async () => {
    await save({ version: 1, terminal: { fontSize: 14, fontFamily: 'Maple Mono NF CN' } })
    expect((await SettingsStore.load(dir)).get().terminal).toEqual({
      fontSize: 14,
      fontFamily: 'Maple Mono NF CN',
    })
    for (const bad of ['', ' padded ', 'A", evil', "A'; x", 'A\nB', 'a{b}', 7, 'x'.repeat(101)]) {
      await save({ version: 1, terminal: { fontSize: 14, fontFamily: bad } })
      expect((await SettingsStore.load(dir)).get().terminal).toEqual({ fontSize: 14 })
    }
  })

  it('takes one face name or null in a change and refuses the rest', () => {
    expect(validateSettingsPatch({ terminal: { fontFamily: 'Maple Mono NF CN' } })).toEqual({
      terminal: { fontFamily: 'Maple Mono NF CN' },
    })
    expect(validateSettingsPatch({ terminal: { fontFamily: null } })).toEqual({
      terminal: { fontFamily: null },
    })
    for (const bad of ['', ' padded ', 'A", evil', 'A, B', 'url(x)', 'A;B', 3]) {
      expect(() => validateSettingsPatch({ terminal: { fontFamily: bad } })).toThrow()
    }
  })

  it('sets the face in a change and clears it with null', () => {
    const named = mergeSettings(DEFAULT_SETTINGS, { terminal: { fontFamily: 'Menlo' } })
    expect(named.terminal.fontFamily).toBe('Menlo')
    const cleared = mergeSettings(named, { terminal: { fontFamily: null } })
    expect('fontFamily' in cleared.terminal).toBe(false)
  })

  it('stays with the window that draws the terminal, never on the host', () => {
    const { host, client } = splitSettingsPatch({ terminal: { fontFamily: 'Menlo' } })
    expect(host).toBeNull()
    expect(client).toEqual({ terminal: { fontFamily: 'Menlo' } })
  })
})

describe('the fonts the user picks', () => {
  it('keeps the theme’s faces until one is named', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().appearance.fonts).toEqual({})
  })

  it('keeps stored faces and drops a set that could break out of a font stack on load', async () => {
    const fonts = { ui: 'Segoe UI', prose: 'Microsoft YaHei', code: 'Maple Mono NF CN' }
    await save({ version: 1, appearance: { fonts } })
    expect((await SettingsStore.load(dir)).get().appearance.fonts).toEqual(fonts)
    for (const bad of [
      { code: 'A", evil' },
      { ui: '' },
      { prose: "A'; x" },
      { code: 7 },
      { heading: 'Inter' },
      ['Inter'],
      'Inter',
      null,
    ]) {
      await save({ version: 1, appearance: { fonts: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.fonts).toEqual({})
    }
  })

  it('takes a set of face names in a change and refuses the rest', () => {
    expect(validateSettingsPatch({ appearance: { fonts: { code: 'Maple Mono NF CN' } } })).toEqual({
      appearance: { fonts: { code: 'Maple Mono NF CN' } },
    })
    expect(validateSettingsPatch({ appearance: { fonts: {} } })).toEqual({
      appearance: { fonts: {} },
    })
    for (const bad of [
      { code: 'A, B' },
      { ui: 'url(x)' },
      { prose: null },
      { mono: 'Menlo' },
      null,
      'Menlo',
    ]) {
      expect(() => validateSettingsPatch({ appearance: { fonts: bad } })).toThrow()
    }
  })

  it('replaces the whole set in a change', () => {
    const both = mergeSettings(DEFAULT_SETTINGS, {
      appearance: { fonts: { ui: 'Segoe UI', code: 'Menlo' } },
    })
    expect(both.appearance.fonts).toEqual({ ui: 'Segoe UI', code: 'Menlo' })
    const one = mergeSettings(both, { appearance: { fonts: { code: 'Menlo' } } })
    expect(one.appearance.fonts).toEqual({ code: 'Menlo' })
  })

  it('stays with the window that draws them, never on the host', () => {
    const { host, client } = splitSettingsPatch({ appearance: { fonts: { code: 'Menlo' } } })
    expect(host).toBeNull()
    expect(client).toEqual({ appearance: { fonts: { code: 'Menlo' } } })
  })
})

describe('the pages the sidebar lists', () => {
  const ALL = ['overview', 'artifacts', 'marketplace', 'usage']

  it('shows every page in its default order until the user changes them', async () => {
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual(ALL)
    expect(appearance.sidebarHidden).toEqual([])
  })

  it('keeps a stored order and hidden pages on load', async () => {
    const order = ['usage', 'marketplace', 'overview', 'artifacts']
    await save({ version: 1, appearance: { sidebarOrder: order, sidebarHidden: ['usage'] } })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual(order)
    expect(appearance.sidebarHidden).toEqual(['usage'])
  })

  it('drops unknown and repeated pages and puts a missing one at its default place', async () => {
    await save({
      version: 1,
      appearance: {
        sidebarOrder: ['usage', 'later-page', 'overview', 'usage', 7, 'marketplace'],
        sidebarHidden: ['artifacts', 'later-page', 'artifacts', null],
      },
    })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual(['usage', 'overview', 'artifacts', 'marketplace'])
    expect(appearance.sidebarHidden).toEqual(['artifacts'])
  })

  it('places pages missing before every kept one at the start', async () => {
    await save({ version: 1, appearance: { sidebarOrder: ['marketplace', 'usage'] } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarOrder).toEqual(ALL)
  })

  it('goes back to the defaults for a value that is not a list', async () => {
    for (const bad of ['usage', { usage: true }, null, 3]) {
      await save({ version: 1, appearance: { sidebarOrder: bad, sidebarHidden: bad } })
      const { appearance } = (await SettingsStore.load(dir)).get()
      expect(appearance.sidebarOrder).toEqual(ALL)
      expect(appearance.sidebarHidden).toEqual([])
    }
  })

  it('takes an order of every page once and hidden pages in a change', () => {
    const order = ['overview', 'usage', 'artifacts', 'marketplace']
    expect(
      validateSettingsPatch({ appearance: { sidebarOrder: order, sidebarHidden: ['overview'] } }),
    ).toEqual({ appearance: { sidebarOrder: order, sidebarHidden: ['overview'] } })
    expect(validateSettingsPatch({ appearance: { sidebarHidden: ALL } })).toEqual({
      appearance: { sidebarHidden: ALL },
    })
    expect(validateSettingsPatch({ appearance: { sidebarHidden: [] } })).toEqual({
      appearance: { sidebarHidden: [] },
    })
  })

  it('refuses an order that leaves out, repeats or adds a page', () => {
    for (const bad of [
      ['overview', 'artifacts', 'marketplace'],
      ['overview', 'artifacts', 'marketplace', 'usage', 'usage'],
      ['overview', 'artifacts', 'marketplace', 'newSession'],
      ['overview', 'artifacts', 'marketplace', 'usage', 'later-page'],
      'overview',
      null,
    ]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarOrder: bad } })).toThrow()
    }
  })

  it('refuses hidden pages that repeat or name what the sidebar cannot hide', () => {
    for (const bad of [['usage', 'usage'], ['newSession'], ['later-page'], [3], 'usage', null]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarHidden: bad } })).toThrow()
    }
  })

  it('replaces each list whole in a change', () => {
    const hidden = mergeSettings(DEFAULT_SETTINGS, {
      appearance: { sidebarHidden: ['usage', 'overview'] },
    })
    expect(hidden.appearance.sidebarHidden).toEqual(['usage', 'overview'])
    const shown = mergeSettings(hidden, { appearance: { sidebarHidden: ['overview'] } })
    expect(shown.appearance.sidebarHidden).toEqual(['overview'])
    expect(shown.appearance.sidebarOrder).toEqual(ALL)
  })
})

describe('direct connections', () => {
  it('stay off once the owner turns them off, whether or not the relay can stand in', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ remote: { enabled: true, relay: false } })
    store.update({ remote: { direct: { enabled: false } } })
    expect(store.get().remote.direct.enabled).toBe(false)
    store.update({ remote: { relay: true } })
    store.update({ remote: { relay: false } })
    expect(store.get().remote.direct.enabled).toBe(false)
  })

  it('upgrades a v1 stored off once when moving past the forced-off hold', async () => {
    const direct = { enabled: false, port: 50555, addresses: [] }
    await save({
      version: 1,
      remoteDirectVersion: 1,
      remote: { enabled: true, relay: false, direct },
    })
    const loaded = (await SettingsStore.load(dir)).get()
    expect(loaded.remoteDirectVersion).toBe(2)
    expect(loaded.remote.direct).toEqual({ ...direct, enabled: true })
  })

  it('keep a stored off on load without the relay', async () => {
    const direct = { enabled: false, port: 50555, addresses: [] }
    await save({
      version: 1,
      remoteDirectVersion: 2,
      remote: { enabled: true, relay: false, direct },
    })
    expect((await SettingsStore.load(dir)).get().remote.direct).toEqual(direct)
  })
})

describe('session title localization and naming constraints settings', () => {
  it('validates, merges, and forwards localizeUpstreamTitles and sessionTitleConstraints to hostSettings', () => {
    const patch = validateSettingsPatch({
      general: {
        localizeUpstreamTitles: false,
        sessionTitleConstraints: 'Always use Simplified Chinese, max 12 chars',
      },
    })
    const merged = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(merged.general.localizeUpstreamTitles).toBe(false)
    expect(merged.general.sessionTitleConstraints).toBe(
      'Always use Simplified Chinese, max 12 chars',
    )
    const host = hostSettings(merged, 'zh-CN')
    expect(host.localizeUpstreamTitles).toBe(false)
    expect(host.sessionTitleConstraints).toBe('Always use Simplified Chinese, max 12 chars')
  })

  it('rejects untrimmed, multiline, control-character, or overlong sessionTitleConstraints', () => {
    for (const bad of [' leading', 'line1\nline2', 'bad\u0007bell', 'a'.repeat(501), 123]) {
      expect(() => validateSettingsPatch({ general: { sessionTitleConstraints: bad } })).toThrow()
    }
  })
})
