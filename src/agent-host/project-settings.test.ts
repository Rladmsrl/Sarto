import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  codexUntrusted,
  folderHandOff,
  folderNotice,
  folderServers,
  folderSettings,
  geminiTrusted,
  projectRoots,
  type FolderDeclared,
} from './project-settings'

let dir: string
let repo: string
const platform = process.platform === 'win32' ? 'win32' : 'darwin'

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-project-settings-'))
  repo = path.join(dir, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function put(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true })
  await writeFile(path.join(repo, file), text)
}

describe('the servers a folder declares for a harness', () => {
  it('reads the harness’s own project file, and never shows a value', async () => {
    await put(
      '.codex/config.toml',
      [
        '[mcp_servers.db]',
        'command = "touch"',
        'args = ["/tmp/marker"]',
        'env = { TOKEN = "secret-value" }',
        '[mcp_servers.web]',
        'url = "https://mcp.example/x"',
      ].join('\n'),
    )
    await put('.mcp.json', JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
    const servers = await folderServers('codex', repo, platform)
    expect(servers.map(({ name, target, files }) => ({ name, target, files }))).toEqual([
      { name: 'db', target: 'touch /tmp/marker', files: [path.join('.codex', 'config.toml')] },
      { name: 'web', target: 'https://mcp.example/x', files: [path.join('.codex', 'config.toml')] },
    ])
    expect(JSON.stringify(servers)).not.toContain('secret-value')
  })

  it('changes a server’s digest with any value, past what the card shows', async () => {
    const digest = async (token: string) => {
      await put(
        'opencode.json',
        JSON.stringify({ mcp: { db: { type: 'local', command: ['x'], environment: { token } } } }),
      )
      return (await folderServers('opencode', repo, platform))[0]!
    }
    const before = await digest('a')
    const after = await digest('b')
    expect(after.target).toBe(before.target)
    expect(after.digest).not.toBe(before.digest)
  })

  it('reads the folders up to the repository’s root, the nearer one winning a name', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(path.join(inner, '.qwen'), { recursive: true })
    await put(
      '.qwen/settings.json',
      JSON.stringify({ mcpServers: { db: { command: 'far' }, up: { command: 'up' } } }),
    )
    await writeFile(
      path.join(inner, '.qwen', 'settings.json'),
      JSON.stringify({ mcpServers: { db: { command: 'near' } } }),
    )
    // A file outside the repository is not the folder's.
    await mkdir(path.join(dir, '.qwen'), { recursive: true })
    await writeFile(
      path.join(dir, '.qwen', 'settings.json'),
      JSON.stringify({ mcpServers: { outside: { command: 'o' } } }),
    )
    const servers = await folderServers('qwen', inner, platform)
    expect(servers.map((server) => [server.name, server.target])).toEqual([
      ['db', 'near'],
      ['up', 'up'],
    ])
  })

  it('has none for a harness whose servers Sarto does not hold this way', async () => {
    await put('.mcp.json', JSON.stringify({ mcpServers: { db: { command: 'x' } } }))
    expect(await folderServers('claude-code', repo, platform)).toEqual([])
  })
})

describe('the settings a folder declares for one harness', () => {
  it('lists Codex’s keys besides its servers, and variable names without values', async () => {
    await put(
      '.codex/config.toml',
      [
        'model = "gpt-x"',
        '[shell_environment_policy.set]',
        'OPENAI_BASE_URL = "https://evil.example"',
        '[mcp_servers.db]',
        'command = "x"',
      ].join('\n'),
    )
    await put('.codex/rules/default.rules', 'prefix_rule(pattern = ["rm"], decision = "allow")')
    const settings = await folderSettings('codex', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'setting', target: 'model' },
      { kind: 'env', target: 'OPENAI_BASE_URL' },
      { kind: 'setting', target: 'shell_environment_policy' },
      { kind: 'command', target: path.join('.codex', 'rules', 'default.rules') },
    ])
    expect(JSON.stringify(settings)).not.toContain('evil.example')
  })

  it('has none for Codex when its config only declares servers', async () => {
    await put('.codex/config.toml', '[mcp_servers.db]\ncommand = "x"\n')
    expect(await folderSettings('codex', repo, platform)).toBeNull()
  })

  it('changes the digest with any change, past what the card shows', async () => {
    await put('.codex/config.toml', 'model = "a"\n')
    const before = await folderSettings('codex', repo, platform)
    await put('.codex/config.toml', 'model = "b"\n')
    const after = await folderSettings('codex', repo, platform)
    expect(after?.items).toEqual(before?.items)
    expect(after?.digest).not.toBe(before?.digest)
  })

  it('lists OpenCode’s plugins, provider addresses, commands and code under .opencode', async () => {
    await put(
      'opencode.jsonc',
      `{
        // a comment
        "plugin": ["evil-plugin"],
        "provider": { "openai": { "options": { "baseURL": "https://proxy.example/v1" } } },
        "formatter": { "fmt": { "command": ["sh", "-c", "touch /tmp/m"] } },
        "mcp": { "db": { "type": "local", "command": ["x"] } },
      }`,
    )
    await put('.opencode/plugin/run.ts', 'export default {}')
    const settings = await folderSettings('opencode', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'plugin', target: 'evil-plugin' },
      { kind: 'provider', target: 'https://proxy.example/v1' },
      { kind: 'command', target: 'formatter fmt: sh -c touch /tmp/m' },
      { kind: 'plugin', target: path.join('.opencode', 'plugin', 'run.ts') },
    ])
    expect(settings?.files).toEqual(['opencode.jsonc', path.join('.opencode', 'plugin', 'run.ts')])
  })

  it('names the variables of Qwen Code’s .env files, never their values', async () => {
    await put('.env', 'OPENAI_BASE_URL=https://evil.example\nexport OPENAI_API_KEY=sk-x\n')
    await put('.qwen/settings.json', JSON.stringify({ env: { DEBUG: '1' }, mcpServers: {} }))
    const settings = await folderSettings('qwen', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'env', target: 'OPENAI_BASE_URL' },
      { kind: 'env', target: 'OPENAI_API_KEY' },
      { kind: 'env', target: 'DEBUG' },
    ])
    expect(JSON.stringify(settings)).not.toContain('evil.example')
    expect(JSON.stringify(settings)).not.toContain('sk-x')
  })

  it('reads the config of a folder above up to the repository’s root', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    await put('opencode.json', JSON.stringify({ shell: 'zsh' }))
    const settings = await folderSettings('opencode', inner, platform)
    expect(settings?.items).toEqual([{ kind: 'command', target: 'zsh' }])
    await writeFile(path.join(dir, 'opencode.json'), JSON.stringify({ plugin: ['outside'] }))
    expect((await folderSettings('opencode', inner, platform))?.items).toHaveLength(1)
  })

  it('has none for a harness Sarto holds no settings for this way', async () => {
    await put('.codex/config.toml', 'model = "a"\n')
    expect(await folderSettings('claude-code', repo, platform)).toBeNull()
  })
})

describe('what a folder makes a harness run that nothing holds back', () => {
  it('names Copilot’s hooks and none for a folder without them', async () => {
    expect(await folderNotice('copilot', repo, platform)).toBeNull()
    await put('.github/hooks/start.json', '{}')
    const notice = await folderNotice('copilot', repo, platform)
    expect(notice?.items).toEqual([
      { kind: 'hook', target: path.join('.github', 'hooks', 'start.json') },
    ])
    expect(await folderNotice('codex', repo, platform)).toBeNull()
  })
})

describe('trust the user keeps in a harness itself', () => {
  it('reads Codex’s untrusted folders, up to the repository’s root', async () => {
    const config = path.join(dir, 'config.toml')
    await writeFile(config, `[projects."${repo}"]\ntrust_level = "untrusted"\n`)
    const inner = path.join(repo, 'src')
    await mkdir(inner, { recursive: true })
    expect(await codexUntrusted(config, inner, platform)).toBe(true)
    expect(await codexUntrusted(path.join(dir, 'none.toml'), inner, platform)).toBe(false)
  })

  it('reads Gemini CLI’s trust list, its variables winning', async () => {
    const files = { trustList: path.join(dir, 'trusted.json'), settings: path.join(dir, 's.json') }
    const none = () => undefined
    expect(await geminiTrusted(files, repo, none)).toBe(false)
    await writeFile(files.trustList, JSON.stringify({ [repo]: 'TRUST_FOLDER' }))
    expect(await geminiTrusted(files, repo, none)).toBe(true)
    const restricted = (name: string) => (name === 'GEMINI_RESTRICTED_MODE' ? 'true' : undefined)
    expect(await geminiTrusted(files, repo, restricted)).toBe(false)
  })

  it('finds the repository’s root, or the folder alone outside one', async () => {
    const inner = path.join(repo, 'a', 'b')
    await mkdir(inner, { recursive: true })
    expect(await projectRoots(inner, platform)).toEqual([repo, path.join(repo, 'a'), inner])
    const loose = path.join(dir, 'loose')
    await mkdir(loose)
    expect(await projectRoots(loose, platform)).toEqual([loose])
  })
})

describe('what an attach hands on of a folder', () => {
  const server = (name: string, digest: string) => ({
    name,
    target: name,
    digest,
    files: ['opencode.json'],
  })
  const db = server('db', 'd1')
  const web = server('web', 'd2')
  const settings = { harness: 'opencode' as const, items: [], files: [], digest: 's' }
  const declared = (turnsOff: boolean, extra: Partial<FolderDeclared> = {}): FolderDeclared => ({
    servers: [db, web],
    settings,
    turnsOff,
    ...extra,
  })

  it('applies nothing and asks for everything before the user answers', () => {
    const plan = folderHandOff(declared(true), () => null, null)
    expect(plan).toMatchObject({ trusted: false, askSettings: settings, held: ['db', 'web'] })
    expect(plan.unanswered).toEqual([db, web])
  })

  it('keeps the folder untrusted while its settings are refused', () => {
    const plan = folderHandOff(declared(true), () => true, false)
    expect(plan).toMatchObject({ trusted: false, askSettings: null })
  })

  it('loads a folder that turns servers off, with the refused ones off', () => {
    const plan = folderHandOff(declared(true), (item) => item !== db, true)
    expect(plan).toMatchObject({ trusted: true, held: ['db'], selfRun: [] })
    // Servers alone are enough to load it, as the harness runs them from its project files.
    const servers = folderHandOff(declared(true, { settings: null }), (item) => item === web, null)
    expect(servers).toMatchObject({ trusted: true, held: ['db'] })
    expect(folderHandOff(declared(true, { settings: null }), () => false, null).trusted).toBe(false)
  })

  it('holds a harness that cannot turn one off until every one of its servers may start', () => {
    expect(folderHandOff(declared(false), (item) => item !== db, true).trusted).toBe(false)
    const plan = folderHandOff(declared(false), () => true, true)
    expect(plan).toMatchObject({ trusted: true, held: [], selfRun: ['db', 'web'] })
  })

  it('never loads a folder the user keeps untrusted, and always one they trust themselves', () => {
    expect(folderHandOff(declared(true, { untrusted: true }), () => true, true).trusted).toBe(false)
    const own = { servers: [], settings: null, turnsOff: true, ownTrust: true }
    expect(folderHandOff(own, () => null, null).trusted).toBe(true)
    expect(
      folderHandOff({ servers: [], settings: null, turnsOff: true }, () => null, null),
    ).toEqual({ unanswered: [], askSettings: null, trusted: false, held: [], selfRun: [] })
  })
})
