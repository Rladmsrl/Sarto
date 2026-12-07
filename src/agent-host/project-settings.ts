// What a folder declares for itself that an agent's harness would run or change: the MCP servers
// of the harness's own project files and, per harness, the rest of its project settings (plugins,
// hooks, commands, environment, providers). None of it applies before the user trusts the folder
// once on the session's card. Only names, commands and addresses are shown on the card; values
// never are.

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import type { HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { DeclaredItem, DeclaredMcpServer } from '@shared/thread'

const TARGET_CHARS = 300
const MAX_FILE_BYTES = 1024 * 1024
const MAX_LISTED = 200
const PRIORITY_DEPTH = 4
const PRIORITY_DIRS = new Set(['plugin', 'plugins', 'tool', 'tools', 'hooks', 'rules'])
/** Matches OpenCode `SkillScan.scan` maximum directory traversal depth. */
const SKILL_SCAN_MAX_DEPTH = 6
/** Global directory visit budget for skill scanning to prevent symlink-diamond blowups. */
const MAX_SKILL_DIRS = 500
const SKILL_FILE = 'SKILL.md'

/** A server a folder's own files declare for a harness, by a digest of its whole content. */
export interface FolderServer extends DeclaredMcpServer {
  digest: string
  /** The folder's files that declare it, relative to the folder. */
  files: string[]
}

/** What else the folder's files make one harness run or change, and a digest any change changes. */
export interface FolderSettings {
  harness: HarnessId
  items: DeclaredItem[]
  files: string[]
  digest: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clipTo(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function clip(text: string): string {
  return clipTo(text, TARGET_CHARS)
}

function combineTargets(targets: readonly string[]): string {
  const unique = [...new Set(targets.filter((target) => target.length > 0))]
  if (unique.length === 0) return ''
  if (unique.length === 1) return clip(unique[0]!)
  const sep = ' | '
  const budget = Math.max(
    24,
    Math.floor((TARGET_CHARS - sep.length * (unique.length - 1)) / unique.length),
  )
  return clip(unique.map((target) => clipTo(target, budget)).join(sep))
}

function sha(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** `value` with every object's keys in order, so the same content always hashes the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  )
}

/**
 * A server's content as its answer is kept: everything its file gives it, variables' and headers'
 * values included, since one changed value such as `NODE_OPTIONS` can make the same command run
 * another program. Only this hash is kept, never a value.
 */
export function serverDigest(config: unknown): string {
  return sha(['mcp', canonical(config)])
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : typeof value === 'string'
      ? [value]
      : []
}

/** The URL a server reaches or the command it runs, as the user reads it before allowing it. */
export function serverTarget(config: unknown): string {
  if (!isRecord(config)) return ''
  const url = [config.url, config.httpUrl, config.serverUrl].find(
    (item): item is string => typeof item === 'string',
  )
  if (url) return clip(url)
  // OpenCode gives the command and its arguments as one list.
  return clip([...strings(config.command), ...strings(config.args)].join(' '))
}

type Layout = 'standard' | 'codex' | 'opencode'

/** Where each harness whose settings Sarto holds finds the MCP servers of a project folder. */
const SERVER_FILES: Partial<Record<HarnessId, [string, Layout][]>> = {
  codex: [['.codex/config.toml', 'codex']],
  opencode: [
    ['opencode.json', 'opencode'],
    ['opencode.jsonc', 'opencode'],
    ['.opencode/opencode.json', 'opencode'],
    ['.opencode/opencode.jsonc', 'opencode'],
  ],
  kilo: [
    ['kilo.json', 'opencode'],
    ['kilo.jsonc', 'opencode'],
    ['opencode.json', 'opencode'],
    ['opencode.jsonc', 'opencode'],
    ['.kilo/kilo.json', 'opencode'],
    ['.kilo/kilo.jsonc', 'opencode'],
    ['.opencode/opencode.json', 'opencode'],
    ['.opencode/opencode.jsonc', 'opencode'],
  ],
  qwen: [['.qwen/settings.json', 'standard']],
}

function parseServers(text: string, layout: Layout): { name: string; config: unknown }[] {
  let data: unknown
  try {
    data =
      layout === 'codex'
        ? parseToml(text)
        : parseJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, [], {
            allowTrailingComma: true,
          })
  } catch {
    return []
  }
  if (!isRecord(data)) return []
  const key = layout === 'codex' ? 'mcp_servers' : layout === 'opencode' ? 'mcp' : 'mcpServers'
  const servers = isRecord(data[key]) ? data[key] : {}
  return Object.entries(servers).map(([name, config]) => ({ name, config }))
}

/** The servers one MCP config file declares, by name, with what its file gives each. */
export async function readServers(
  file: string,
  layout: Layout,
): Promise<{ name: string; config: unknown }[]> {
  const info = await readProjectFile(file)
  if (info.kind === 'text') return parseServers(info.text, layout)
  if (info.kind === 'symlink' && info.text !== null) return parseServers(info.text, layout)
  return []
}

/**
 * The servers `cwd`'s own files declare for `harness`, in each folder from its repository's root
 * down to `cwd`; none for a harness whose servers Sarto does not hold this way. When multiple
 * files or root layers declare the same server name, every layer contributes to its digest, file
 * list and surfaced target so shadowed or overriding definitions cannot bypass trust checks.
 */
export async function folderServers(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
): Promise<FolderServer[]> {
  const places = SERVER_FILES[harness]
  if (!places) return []
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const byName = new Map<string, { relative: string; target: string; config: unknown }[]>()
  const roots = (await scanRoots(cwd, platform)).reverse()
  const orderedPlaces = [...places].reverse()
  for (const root of roots) {
    for (const [file, layout] of orderedPlaces) {
      const full = p.join(root, ...file.split('/'))
      const relative = p.relative(base, full) || p.basename(full)
      for (const { name, config } of await readServers(full, layout)) {
        const layers = byName.get(name) ?? []
        layers.push({ relative, target: serverTarget(config), config })
        byName.set(name, layers)
      }
    }
  }
  return [...byName.entries()].map(([name, layers]) => ({
    name,
    target: combineTargets(layers.map((layer) => layer.target)),
    digest:
      layers.length === 1
        ? serverDigest(layers[0]!.config)
        : sha(['mcp-layers', layers.map((layer) => [layer.relative, canonical(layer.config)])]),
    files: [...new Set(layers.map((layer) => layer.relative))],
  }))
}

async function walkRoots(start: string, p: typeof path.posix): Promise<string[]> {
  const dirs: string[] = []
  let dir = start
  for (;;) {
    dirs.push(dir)
    if (await exists(p.join(dir, '.git'))) return dirs.reverse()
    const parent = p.dirname(dir)
    if (parent === dir) return [start]
    dir = parent
  }
}

/**
 * The folders a harness reads its project config from for `cwd`: `cwd` and each folder above it
 * up to the nearest one holding `.git`, farthest first; `cwd` alone outside a repository. Walks
 * both the logical path and its `realpath` so symlinked directories and macOS `/tmp`/`/var`
 * aliases cover ancestor repo configs and canonical Codex trust keys.
 */
export async function projectRoots(
  cwd: string,
  platform: Platform = process.platform as Platform,
): Promise<string[]> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const logical = p.resolve(cwd)
  const logicalChain = await walkRoots(logical, p)
  const rawReal = await realpath(logical).catch(() => null)
  const canonical = rawReal ? p.resolve(rawReal) : null
  if (!canonical || canonical === logical) return logicalChain
  const realChain = await walkRoots(canonical, p)
  const out: string[] = []
  const seen = new Set<string>()
  const depth = Math.max(logicalChain.length, realChain.length)
  for (let d = depth - 1; d >= 0; d--) {
    for (const chain of [logicalChain, realChain]) {
      const index = chain.length - 1 - d
      if (index < 0) continue
      const dir = chain[index]!
      if (seen.has(dir)) continue
      seen.add(dir)
      out.push(dir)
    }
  }
  return out
}

/** Deduplicates `projectRoots` by physical directory, keeping logical paths ahead of aliases. */
async function scanRoots(cwd: string, platform: Platform): Promise<string[]> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const roots = await projectRoots(cwd, platform)
  const out: string[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    const raw = await realpath(root).catch(() => null)
    const key = raw ? p.resolve(raw) : root
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}

/**
 * Whether the user's own Codex config marks `cwd`, or a folder above it up to its repository's
 * root, untrusted. A thread's own trust level wins over the user's, so such a folder is never
 * given "trusted".
 */
export async function codexUntrusted(
  configFile: string,
  cwd: string,
  platform: Platform = process.platform as Platform,
): Promise<boolean> {
  const text = await readUserText(configFile)
  if (text === null) return false
  let projects: unknown
  try {
    projects = (parseToml(text) as Record<string, unknown>).projects
  } catch {
    return false
  }
  if (!isRecord(projects)) return false
  const p = platform === 'win32' ? path.win32 : path.posix
  const marked = new Set<string>()
  for (const [folder, entry] of Object.entries(projects)) {
    if (isRecord(entry) && entry.trust_level === 'untrusted') {
      const resolved = p.resolve(folder)
      marked.add(resolved)
      const real = await realpath(resolved).catch(() => null)
      if (real) marked.add(p.resolve(real))
    }
  }
  if (marked.size === 0) return false
  for (const folder of await projectRoots(cwd, platform)) {
    const real = await realpath(folder).catch(() => folder)
    if (marked.has(folder) || marked.has(real)) return true
  }
  return false
}

/**
 * Whether the user's own Gemini CLI trusts `cwd`, as it decides: the user's variables first, then
 * its folder trust being off in the user's settings, then the most specific rule of its trust
 * list, a parent rule covering the folder it names the parent of. Unknown is not trusted.
 */
export async function geminiTrusted(
  files: { trustList: string; settings: string },
  cwd: string,
  variable: (name: string) => string | undefined,
): Promise<boolean> {
  if (variable('GEMINI_RESTRICTED_MODE') === 'true') return false
  const workspace = variable('GEMINI_CLI_TRUST_WORKSPACE')
  if (workspace === 'false') return false
  if (workspace === 'true') return true
  const settingsText = await readUserText(files.settings)
  if (settingsText !== null) {
    const settings: unknown = parseJsonc(settingsText, [], { allowTrailingComma: true })
    const security = isRecord(settings) && isRecord(settings.security) ? settings.security : {}
    if (isRecord(security.folderTrust) && security.folderTrust.enabled === false) return true
  }
  const text = await readUserText(files.trustList)
  if (text === null) return false
  const rules: unknown = parseJsonc(text, [], { allowTrailingComma: true })
  if (!isRecord(rules)) return false
  const real = async (folder: string) => path.resolve(await realpath(folder).catch(() => folder))
  const location = await real(cwd)
  let longest = -1
  let level: unknown
  for (const [rule, trust] of Object.entries(rules)) {
    const effective = await real(trust === 'TRUST_PARENT' ? path.dirname(rule) : rule)
    const prefix = effective.endsWith(path.sep) ? effective : effective + path.sep
    const inside = location === effective || location.startsWith(prefix)
    const trusts = trust === 'TRUST_FOLDER' || trust === 'TRUST_PARENT'
    if (inside && (effective.length > longest || (effective.length === longest && !trusts))) {
      longest = effective.length
      level = trust
    }
  }
  return level === 'TRUST_FOLDER' || level === 'TRUST_PARENT'
}

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  )
}

/** Reads a user-owned config file (following dotfile symlinks safely). */
async function readUserText(file: string): Promise<string | null> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

type ProjectFile =
  | { kind: 'missing' }
  | { kind: 'text'; text: string; token: string }
  | { kind: 'oversized'; size: number; mtimeMs: number; token: string }
  | { kind: 'unreadable'; token: string }
  | { kind: 'symlink'; target: string; text: string | null; token: string }

/**
 * Reads a project file without silently treating symlinks or oversized files as missing or empty:
 * every non-missing path yields a distinct digest token so callers fail closed to untrusted.
 */
async function readProjectFile(file: string): Promise<ProjectFile> {
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: 'unreadable', token: `unreadable:${code ?? 'error'}` }
  }
  if (info.isSymbolicLink()) {
    const target = await readlink(file).catch(() => '')
    let targetInfo
    try {
      targetInfo = await stat(file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return {
        kind: 'symlink',
        target,
        text: null,
        token: `symlink:${target}:unreadable:${code ?? 'error'}`,
      }
    }
    if (targetInfo.isDirectory()) {
      return {
        kind: 'symlink',
        target,
        text: null,
        token: `symlink:${target}:dir:${targetInfo.mtimeMs}`,
      }
    }
    if (!targetInfo.isFile()) {
      return { kind: 'symlink', target, text: null, token: `symlink:${target}:special` }
    }
    if (targetInfo.size > MAX_FILE_BYTES) {
      return {
        kind: 'symlink',
        target,
        text: null,
        token: `symlink:${target}:oversized:${targetInfo.size}:${targetInfo.mtimeMs}`,
      }
    }
    try {
      const text = await readFile(file, 'utf8')
      return { kind: 'symlink', target, text, token: `symlink:${target}:${sha(text)}` }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return {
        kind: 'symlink',
        target,
        text: null,
        token: `symlink:${target}:unreadable:${code ?? 'error'}:${targetInfo.size}:${targetInfo.mtimeMs}`,
      }
    }
  }
  if (!info.isFile()) {
    return { kind: 'unreadable', token: info.isDirectory() ? `dir:${info.mtimeMs}` : 'special' }
  }
  if (info.size > MAX_FILE_BYTES) {
    return {
      kind: 'oversized',
      size: info.size,
      mtimeMs: info.mtimeMs,
      token: `oversized:${info.size}:${info.mtimeMs}`,
    }
  }
  try {
    const text = await readFile(file, 'utf8')
    return { kind: 'text', text, token: sha(text) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      kind: 'unreadable',
      token: `unreadable:${code ?? 'error'}:${info.size}:${info.mtimeMs}`,
    }
  }
}

interface ListedFiles {
  files: string[]
  sentinels: string[]
}

/**
 * The files under `dir`, relative to `base`, prioritizing executable subdirectories so dummy
 * siblings cannot crowd them out, following symlinked entries explicitly, and recording digest
 * sentinels whenever truncation, deeper nesting or symlinked roots occur.
 */
async function filesUnder(
  dir: string,
  base: string,
  platform: Platform,
  depth = 2,
  skipTopDirs?: ReadonlySet<string>,
): Promise<ListedFiles> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const out: string[] = []
  const sentinels: string[] = []
  let rootInfo
  try {
    rootInfo = await lstat(dir)
  } catch {
    return { files: out, sentinels }
  }
  const visited = new Set<string>()
  const rootRel = p.relative(base, dir) || p.basename(dir)
  if (rootInfo.isSymbolicLink()) {
    const target = await readlink(dir).catch(() => '')
    sentinels.push(`dir-symlink:${rootRel}:${target}`)
    const targetInfo = await stat(dir).catch(() => null)
    if (!targetInfo?.isDirectory()) {
      out.push(rootRel)
      return { files: out, sentinels }
    }
  } else if (!rootInfo.isDirectory()) {
    return { files: out, sentinels }
  }
  const rootReal = await realpath(dir).catch(() => null)
  if (rootReal) visited.add(rootReal)

  const noteDeep = async (folder: string): Promise<void> => {
    const rel = p.relative(base, folder)
    const entries: unknown[] = []
    let capped = false
    const scan = async (cur: string, left: number): Promise<void> => {
      const sub = await readdir(cur, { withFileTypes: true }).catch(() => null)
      if (!sub) {
        entries.push([p.relative(folder, cur) || '.', 'unreadable-dir'])
        return
      }
      for (const entry of sub.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === 'node_modules') continue
        if (entries.length >= MAX_LISTED) {
          capped = true
          return
        }
        const full = p.join(cur, entry.name)
        const entryRel = p.relative(folder, full)
        if (entry.isSymbolicLink()) {
          const target = await readlink(full).catch(() => '')
          const targetInfo = await stat(full).catch(() => null)
          if (!targetInfo) {
            entries.push([entryRel, 'symlink-broken', target])
          } else if (targetInfo.isDirectory()) {
            const real = await realpath(full).catch(() => null)
            if (real && visited.has(real)) {
              entries.push([entryRel, 'symlink-cycle', target])
            } else {
              entries.push([entryRel, 'symlink-dir', target, targetInfo.mtimeMs])
              if (left > 1) {
                if (real) visited.add(real)
                await scan(full, left - 1)
              }
            }
          } else {
            entries.push([entryRel, 'symlink', target, targetInfo.size, targetInfo.mtimeMs])
          }
        } else if (entry.isDirectory()) {
          const dirInfo = await lstat(full).catch(() => null)
          entries.push([entryRel, 'dir', dirInfo?.mtimeMs ?? 0])
          if (left > 1) {
            const real = await realpath(full).catch(() => null)
            if (real) visited.add(real)
            await scan(full, left - 1)
          }
        } else {
          const fileInfo = await lstat(full).catch(() => null)
          entries.push([entryRel, fileInfo?.size ?? -1, fileInfo?.mtimeMs ?? -1])
        }
      }
    }
    await scan(folder, 6)
    const info = await stat(folder).catch(() => null)
    sentinels.push(
      `deep:${rel}:${entries.length}:${capped ? 'capped' : 'full'}:${info?.mtimeMs ?? 0}:${sha(entries)}`,
    )
    if (entries.length > 0 && out.length < MAX_LISTED) out.push(rel)
  }

  const walk = async (folder: string, left: number, limit: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      sentinels.push(`unreadable-dir:${p.relative(base, folder)}`)
      return
    }
    const sorted = [...entries].sort((a, b) => {
      const ap = PRIORITY_DIRS.has(a.name) ? 0 : 1
      const bp = PRIORITY_DIRS.has(b.name) ? 0 : 1
      if (ap !== bp) return ap - bp
      return a.name.localeCompare(b.name)
    })
    let truncated = false
    for (const entry of sorted) {
      if (out.length >= limit) {
        truncated = true
        break
      }
      const full = p.join(folder, entry.name)
      const rel = p.relative(base, full)
      if (entry.isSymbolicLink()) {
        out.push(rel)
        const target = await readlink(full).catch(() => '')
        const targetInfo = await stat(full).catch(() => null)
        if (targetInfo?.isDirectory() && entry.name !== 'node_modules') {
          const real = await realpath(full).catch(() => null)
          if (real && visited.has(real)) {
            sentinels.push(`symlink-cycle:${rel}:${target}`)
          } else if (left > 1) {
            if (real) visited.add(real)
            await walk(full, left - 1, limit)
          } else {
            await noteDeep(full)
          }
        }
      } else if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        if (left > 1) {
          const real = await realpath(full).catch(() => null)
          if (real) visited.add(real)
          await walk(full, left - 1, limit)
        } else {
          await noteDeep(full)
        }
      } else {
        out.push(rel)
      }
    }
    if (truncated) {
      const rel = p.relative(base, folder)
      const info = await stat(folder).catch(() => null)
      const names = sorted.map((entry) => entry.name)
      sentinels.push(`truncated:${rel}:${sorted.length}:${info?.mtimeMs ?? 0}:${sha(names)}`)
    }
  }

  let topEntries
  try {
    topEntries = await readdir(dir, { withFileTypes: true })
  } catch {
    sentinels.push(`unreadable-dir:${rootRel}`)
    if (rootInfo.isSymbolicLink()) out.push(rootRel)
    return { files: out, sentinels }
  }
  const sortedTop = [...topEntries]
    .filter((entry) => !skipTopDirs?.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  const priority = sortedTop.filter(
    (entry) => PRIORITY_DIRS.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()),
  )
  const rest = sortedTop.filter((entry) => !priority.includes(entry))
  const perPriority =
    priority.length > 0 ? Math.max(1, Math.floor(MAX_LISTED / priority.length)) : 0
  for (const entry of priority) {
    const full = p.join(dir, entry.name)
    const rel = p.relative(base, full)
    const limit = Math.min(MAX_LISTED, out.length + perPriority)
    if (entry.isSymbolicLink()) {
      out.push(rel)
      const target = await readlink(full).catch(() => '')
      const targetInfo = await stat(full).catch(() => null)
      if (targetInfo?.isDirectory()) {
        const real = await realpath(full).catch(() => null)
        if (real && visited.has(real)) {
          sentinels.push(`symlink-cycle:${rel}:${target}`)
        } else {
          if (real) visited.add(real)
          await walk(full, Math.max(depth - 1, PRIORITY_DEPTH - 1), limit)
        }
      }
    } else {
      const real = await realpath(full).catch(() => null)
      if (real) visited.add(real)
      await walk(full, Math.max(depth - 1, PRIORITY_DEPTH - 1), limit)
    }
  }
  let topTruncated = false
  for (const entry of rest) {
    if (out.length >= MAX_LISTED) {
      topTruncated = true
      break
    }
    const full = p.join(dir, entry.name)
    const rel = p.relative(base, full)
    if (entry.isSymbolicLink()) {
      out.push(rel)
      const target = await readlink(full).catch(() => '')
      const targetInfo = await stat(full).catch(() => null)
      if (targetInfo?.isDirectory() && entry.name !== 'node_modules') {
        const real = await realpath(full).catch(() => null)
        if (real && visited.has(real)) {
          sentinels.push(`symlink-cycle:${rel}:${target}`)
        } else if (depth > 1) {
          if (real) visited.add(real)
          await walk(full, depth - 1, MAX_LISTED)
        } else {
          await noteDeep(full)
        }
      }
    } else if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      if (depth > 1) {
        const real = await realpath(full).catch(() => null)
        if (real) visited.add(real)
        await walk(full, depth - 1, MAX_LISTED)
      } else {
        await noteDeep(full)
      }
    } else {
      out.push(rel)
    }
  }
  if (topTruncated) {
    const info = await stat(dir).catch(() => null)
    const names = sortedTop.map((entry) => entry.name)
    sentinels.push(`truncated:${rootRel}:${sortedTop.length}:${info?.mtimeMs ?? 0}:${sha(names)}`)
  }
  if (rootInfo.isSymbolicLink() && out.length === 0) out.push(rootRel)
  return { files: out, sentinels }
}

/** Normalizes paths to determine whether two directories point to the same physical location. */
async function sameFolder(a: string, b: string, platform: Platform): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalize = async (dir: string): Promise<string> => {
    const resolved = p.resolve(await realpath(dir).catch(() => dir))
    return platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return (await normalize(a)) === (await normalize(b))
}

/**
 * Scans a project skill directory matching OpenCode `SkillScan.scan`:
 * - collects root-level (depth 0) `*.md` single-file skills;
 * - stops descending when a directory contains `SKILL.md` (skipping scripts/references);
 * - skips hidden entries and `node_modules`, follows symlinks with global realpath deduplication
 *   and directory budget guards, and caps traversal at depth 6.
 */
async function skillFilesUnder(
  dir: string,
  base: string,
  platform: Platform,
  limit = MAX_LISTED,
): Promise<string[]> {
  if (limit <= 0) return []
  const p = platform === 'win32' ? path.win32 : path.posix
  const keyOf = (resolved: string): string =>
    platform === 'win32' ? resolved.toLowerCase() : resolved
  const rootReal = await realpath(dir).catch(() => null)
  if (rootReal === null) return []
  const rootInfo = await stat(rootReal).catch(() => null)
  if (!rootInfo?.isDirectory()) return []

  const out: string[] = []
  const visited = new Set<string>([keyOf(rootReal)])
  const queue: { folder: string; depth: number }[] = [{ folder: dir, depth: 0 }]
  let dirsVisited = 0
  for (const item of queue) {
    if (out.length >= limit || dirsVisited >= MAX_SKILL_DIRS) break
    dirsVisited++
    let entries
    try {
      entries = await readdir(item.folder, { withFileTypes: true })
    } catch {
      continue
    }
    const visible = entries
      .filter((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name))

    // Resolve symlink targets and skip broken symlinks safely.
    const children: { name: string; full: string; kind: 'file' | 'dir' }[] = []
    for (const entry of visible) {
      const full = p.join(item.folder, entry.name)
      if (entry.isDirectory()) {
        children.push({ name: entry.name, full, kind: 'dir' })
      } else if (entry.isFile()) {
        children.push({ name: entry.name, full, kind: 'file' })
      } else if (entry.isSymbolicLink()) {
        const info = await stat(full).catch(() => null)
        if (info?.isDirectory()) children.push({ name: entry.name, full, kind: 'dir' })
        else if (info?.isFile()) children.push({ name: entry.name, full, kind: 'file' })
      }
    }

    const skillMd = children.find((child) => child.kind === 'file' && child.name === SKILL_FILE)
    if (skillMd) {
      out.push(p.relative(base, skillMd.full))
      continue
    }

    if (item.depth === 0) {
      for (const child of children) {
        if (out.length >= limit) break
        if (child.kind === 'file' && child.name.endsWith('.md')) {
          out.push(p.relative(base, child.full))
        }
      }
    }

    if (item.depth < SKILL_SCAN_MAX_DEPTH) {
      for (const child of children) {
        if (child.kind !== 'dir') continue
        if (queue.length >= MAX_SKILL_DIRS) break
        const real = await realpath(child.full).catch(() => null)
        if (real === null) continue
        const key = keyOf(real)
        if (visited.has(key)) continue
        visited.add(key)
        queue.push({ folder: child.full, depth: item.depth + 1 })
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

/** A digest of files by name and content, for a settings digest that any change changes. */
async function filesDigest(base: string, files: readonly string[], platform: Platform) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const parts: [string, string][] = []
  for (const file of files) {
    const info = await readProjectFile(p.join(base, file))
    parts.push([file, info.kind === 'missing' ? 'missing' : info.token])
  }
  return parts
}

/** What a folder makes a harness run that nothing holds back, which the card only names. */
export interface FolderNotice {
  servers: DeclaredMcpServer[]
  items: DeclaredItem[]
  files: string[]
  digest: string
}

/** Where each harness that has no switch for a folder's own config finds what it runs. */
const NOTICE_PLACES: Partial<
  Record<HarnessId, { kind: 'hook' | 'plugin'; folder: string; only?: string }[]>
> = {
  antigravity: [{ kind: 'hook', folder: '.agents', only: 'hooks.json' }],
  cline: [
    { kind: 'plugin', folder: '.cline/plugins' },
    { kind: 'hook', folder: '.clinerules/hooks' },
    { kind: 'hook', folder: '.cline/hooks' },
  ],
  copilot: [{ kind: 'hook', folder: '.github/hooks' }],
}

/**
 * What `cwd` and its repository's root make a harness run on its first message that no switch
 * holds back: Antigravity's hooks and MCP servers, Cline's plugins and hooks, Copilot's hooks.
 * Null for any other harness, or a folder with none of them.
 */
export async function folderNotice(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
): Promise<FolderNotice | null> {
  const places = NOTICE_PLACES[harness]
  if (!places) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const logicalRoot = (await walkRoots(base, p))[0] ?? base
  const rawReal = await realpath(base).catch(() => null)
  const canonical = rawReal ? p.resolve(rawReal) : null
  const realRoot = canonical && canonical !== base ? (await walkRoots(canonical, p))[0] : null
  const roots: string[] = []
  const seenRoots = new Set<string>()
  for (const candidate of [base, logicalRoot, ...(realRoot ? [realRoot] : [])]) {
    const raw = await realpath(candidate).catch(() => null)
    const key = raw ? p.resolve(raw) : candidate
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    roots.push(candidate)
  }
  const items: DeclaredItem[] = []
  const files: string[] = []
  const servers: DeclaredMcpServer[] = []
  const sentinels: string[] = []
  for (const root of roots) {
    for (const place of places) {
      const folder = p.join(root, ...place.folder.split('/'))
      const folderRel = p.relative(base, folder) || p.basename(folder)
      if (place.only) {
        const folderInfo = await lstat(folder).catch(() => null)
        if (folderInfo?.isSymbolicLink()) {
          const target = await readlink(folder).catch(() => '')
          sentinels.push(`dir-symlink:${folderRel}:${target}`)
        }
        const targetFile = p.join(folder, place.only)
        const info = await readProjectFile(targetFile)
        if (info.kind !== 'missing') {
          const relative = p.relative(base, targetFile) || p.basename(targetFile)
          items.push({ kind: place.kind, target: clip(relative) })
          files.push(relative)
        } else if (folderInfo?.isSymbolicLink()) {
          const targetInfo = await stat(folder).catch(() => null)
          if (!targetInfo?.isDirectory()) {
            items.push({ kind: place.kind, target: clip(folderRel) })
            files.push(folderRel)
          }
        }
        continue
      }
      const listed = await filesUnder(folder, base, platform)
      for (const file of listed.files) {
        items.push({ kind: place.kind, target: clip(file) })
        files.push(file)
      }
      if (listed.sentinels.length > 0) {
        sentinels.push(...listed.sentinels)
      }
    }
    if (harness === 'antigravity') {
      const file = p.join(root, '.agents', 'mcp_config.json')
      const info = await readProjectFile(file)
      if (info.kind !== 'missing') {
        const relative = p.relative(base, file)
        const text = info.kind === 'text' ? info.text : info.kind === 'symlink' ? info.text : null
        const read = text !== null ? parseServers(text, 'standard') : []
        for (const server of read) {
          servers.push({ name: server.name, target: serverTarget(server.config) })
        }
        if (read.length > 0) {
          files.push(relative)
        } else if (info.kind !== 'text') {
          items.push({ kind: 'setting', target: clip(relative) })
          files.push(relative)
        }
      }
    }
  }
  if (items.length === 0 && servers.length === 0) return null
  const unique = [...new Set(files)]
  return {
    servers,
    items,
    files: unique,
    digest: sha([servers, await filesDigest(base, unique, platform), sentinels]),
  }
}

/**
 * What `cwd`'s own files make `harness` run or change besides MCP servers, for the harnesses
 * whose project settings Sarto holds behind a switch; null when they declare nothing.
 * Pass `home` to exclude user-global skill folders (such as `~/.claude/skills` and
 * `~/.agents/skills`) from being misclassified as project settings.
 */
export async function folderSettings(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
  home?: string,
): Promise<FolderSettings | null> {
  switch (harness) {
    case 'codex':
      return codexSettings(cwd, platform)
    case 'opencode':
    case 'kilo':
      return openCodeSettings(harness, cwd, platform, home)
    case 'qwen':
      return qwenSettings(cwd, platform)
    default:
      return null
  }
}

/**
 * Codex's project layer: `.codex/config.toml` from the repository's root down to `cwd`, its keys
 * besides `mcp_servers` and the variables `shell_environment_policy` sets, and every other file
 * under `.codex`, such as exec-policy rules. Codex loads all of it only in a trusted folder.
 */
async function codexSettings(cwd: string, platform: Platform): Promise<FolderSettings | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  for (const root of await scanRoots(cwd, platform)) {
    const folder = p.join(root, '.codex')
    const config = p.join(folder, 'config.toml')
    const info = await readProjectFile(config)
    if (info.kind !== 'missing') {
      const relative = p.relative(base, config) || config
      if (info.kind === 'text') {
        let data: Record<string, unknown> = {}
        let readable = true
        try {
          const parsed: unknown = parseToml(info.text)
          if (isRecord(parsed)) data = parsed
        } catch {
          readable = false
        }
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcp_servers'),
        )
        const keys = Object.keys(rest)
        if (!readable || keys.length > 0) files.push(relative)
        if (!readable) items.push({ kind: 'setting', target: clip(relative) })
        for (const key of keys) {
          const value = rest[key]
          if (key === 'shell_environment_policy' && isRecord(value) && isRecord(value.set)) {
            for (const name of Object.keys(value.set)) {
              items.push({ kind: 'env', target: clip(name) })
            }
          }
          items.push({ kind: 'setting', target: clip(key) })
        }
        parts.push([relative, readable ? rest : info.token])
      } else if (info.kind === 'symlink' && info.text !== null) {
        let data: Record<string, unknown> = {}
        let readable = true
        try {
          const parsed: unknown = parseToml(info.text)
          if (isRecord(parsed)) data = parsed
        } catch {
          readable = false
        }
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcp_servers'),
        )
        const keys = Object.keys(rest)
        files.push(relative)
        if (!readable || keys.length === 0) items.push({ kind: 'setting', target: clip(relative) })
        for (const key of keys) {
          const value = rest[key]
          if (key === 'shell_environment_policy' && isRecord(value) && isRecord(value.set)) {
            for (const name of Object.keys(value.set)) {
              items.push({ kind: 'env', target: clip(name) })
            }
          }
          items.push({ kind: 'setting', target: clip(key) })
        }
        parts.push([relative, info.token])
      } else {
        files.push(relative)
        items.push({ kind: 'setting', target: clip(relative) })
        parts.push([relative, info.token])
      }
    }
    const folderRel = p.relative(base, folder) || '.'
    const listed = await filesUnder(folder, base, platform)
    const other = listed.files.filter(
      (file) => p.basename(file) !== 'config.toml' || p.dirname(file) !== folderRel,
    )
    for (const file of other) {
      items.push({ kind: file.includes('rules') ? 'command' : 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, other, platform))
    if (listed.sentinels.length > 0) parts.push(listed.sentinels)
  }
  if (items.length === 0) return null
  return { harness: 'codex', items, files: [...new Set(files)], digest: sha(parts) }
}

/** Where OpenCode, and Kilo Code, which reads OpenCode's files too, keep a project's config. */
const OPENCODE_FAMILY = {
  opencode: { configs: ['opencode.json', 'opencode.jsonc'], folders: ['.opencode'] },
  kilo: {
    configs: ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'],
    folders: ['.kilo', '.opencode'],
  },
} as const

/** The names a dotenv file sets, never their values. */
function dotenvNames(text: string): string[] {
  const names: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]/.exec(line)
    if (match) names.push(match[1]!)
  }
  return names
}

/**
 * Qwen Code's project config, which it loads only in a folder it trusts: `.env` and `.qwen/.env`
 * from the repository's root down to `cwd`, with the variables named, and `.qwen/settings.json`
 * with its `env` named, besides its servers, and the other files under `.qwen`.
 */
async function qwenSettings(cwd: string, platform: Platform): Promise<FolderSettings | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  for (const root of await scanRoots(cwd, platform)) {
    for (const file of [p.join(root, '.env'), p.join(root, '.qwen', '.env')]) {
      const info = await readProjectFile(file)
      if (info.kind === 'missing') continue
      const relative = p.relative(base, file)
      files.push(relative)
      if (info.kind === 'text') {
        for (const name of dotenvNames(info.text)) items.push({ kind: 'env', target: clip(name) })
      } else if (info.kind === 'symlink' && info.text !== null) {
        const names = dotenvNames(info.text)
        if (names.length > 0) {
          for (const name of names) items.push({ kind: 'env', target: clip(name) })
        } else {
          items.push({ kind: 'setting', target: clip(relative) })
        }
      } else {
        items.push({ kind: 'setting', target: clip(relative) })
      }
      parts.push([relative, info.token])
    }
    const config = p.join(root, '.qwen', 'settings.json')
    const info = await readProjectFile(config)
    if (info.kind !== 'missing') {
      const relative = p.relative(base, config)
      if (info.kind === 'text') {
        const errors: ParseError[] = []
        const parsed: unknown = parseJsonc(info.text, errors, { allowTrailingComma: true })
        const valid = isRecord(parsed) && errors.length === 0
        const data = valid ? parsed : {}
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcpServers'),
        )
        if (Object.keys(rest).length > 0 || !valid) {
          files.push(relative)
          if (!valid) items.push({ kind: 'setting', target: clip(relative) })
          for (const [key, value] of Object.entries(rest)) {
            if (key === 'env' && isRecord(value)) {
              for (const name of Object.keys(value)) {
                items.push({ kind: 'env', target: clip(name) })
              }
            } else items.push({ kind: 'setting', target: clip(key) })
          }
          parts.push([relative, valid ? rest : info.token])
        }
      } else if (info.kind === 'symlink' && info.text !== null) {
        const errors: ParseError[] = []
        const parsed: unknown = parseJsonc(info.text, errors, { allowTrailingComma: true })
        const valid = isRecord(parsed) && errors.length === 0
        const data = valid ? parsed : {}
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcpServers'),
        )
        files.push(relative)
        if (!valid || Object.keys(rest).length === 0) {
          items.push({ kind: 'setting', target: clip(relative) })
        }
        for (const [key, value] of Object.entries(rest)) {
          if (key === 'env' && isRecord(value)) {
            for (const name of Object.keys(value)) items.push({ kind: 'env', target: clip(name) })
          } else items.push({ kind: 'setting', target: clip(key) })
        }
        parts.push([relative, info.token])
      } else {
        files.push(relative)
        items.push({ kind: 'setting', target: clip(relative) })
        parts.push([relative, info.token])
      }
    }
    const folder = p.join(root, '.qwen')
    const folderRel = p.relative(base, folder) || '.'
    const listed = await filesUnder(folder, base, platform)
    const under = listed.files.filter(
      (file) =>
        !['settings.json', '.env'].includes(p.basename(file)) || p.dirname(file) !== folderRel,
    )
    for (const file of under) {
      items.push({ kind: 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, under, platform))
    if (listed.sentinels.length > 0) parts.push(listed.sentinels)
  }
  if (items.length === 0) return null
  return { harness: 'qwen', items, files: [...new Set(files)], digest: sha(parts) }
}

const OPENCODE_CODE_FOLDERS = new Set(['plugin', 'plugins', 'tool', 'tools'])
/** Singular and plural skill directories scanned inside `.opencode` / `.kilo`. */
const OPENCODE_SKILL_FOLDERS = new Set(['skill', 'skills'])
/** Cross-tool project skill directories that OpenCode / Kilo also scan (disabled when project config is off). */
const OPENCODE_COMPAT_SKILL_ROOTS = [
  ['.claude', 'skills'],
  ['.agents', 'skills'],
] as const

/**
 * OpenCode and Kilo Code project config & skills:
 * - `opencode.json[c]` and `.opencode` (Kilo also adds `kilo.json[c]` and `.kilo`);
 * - `.opencode/skill(s)` (Kilo adds `.kilo/skill(s)`) plus compatibility roots `.claude/skills`
 *   and `.agents/skills`, since `OPENCODE_DISABLE_PROJECT_CONFIG=1` / `KILO_DISABLE_PROJECT_CONFIG=1`
 *   disables those project-level skills as well.
 */
async function openCodeSettings(
  harness: keyof typeof OPENCODE_FAMILY,
  cwd: string,
  platform: Platform,
  home = homedir(),
): Promise<FolderSettings | null> {
  const { configs: names, folders } = OPENCODE_FAMILY[harness]
  const isConfig = (file: string): boolean => (names as readonly string[]).includes(file)
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const globalCompatRoots = home
    ? OPENCODE_COMPAT_SKILL_ROOTS.map((parts) => p.join(home, ...parts))
    : []
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  const seenSkills = new Set<string>()
  let remainingSkills = MAX_LISTED

  const collectSkillRoot = async (skillDir: string): Promise<void> => {
    if (remainingSkills <= 0) return
    const found = (await skillFilesUnder(skillDir, base, platform, remainingSkills)).filter(
      (file) => !seenSkills.has(file),
    )
    if (found.length === 0) return
    remainingSkills -= found.length
    for (const file of found) {
      seenSkills.add(file)
      items.push({ kind: 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, found, platform))
  }

  for (const root of await scanRoots(cwd, platform)) {
    const configs = [
      ...names.map((name) => p.join(root, name)),
      ...folders.flatMap((folder) => names.map((name) => p.join(root, folder, name))),
    ]
    for (const config of configs) {
      const info = await readProjectFile(config)
      if (info.kind === 'missing') continue
      const relative = p.relative(base, config)
      if (info.kind === 'text') {
        const errors: ParseError[] = []
        const parsed: unknown = parseJsonc(info.text, errors, { allowTrailingComma: true })
        const valid = isRecord(parsed) && errors.length === 0
        const data = valid ? parsed : {}
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcp' && key !== '$schema'),
        )
        if (Object.keys(rest).length === 0 && valid) continue
        files.push(relative)
        if (!valid) items.push({ kind: 'setting', target: clip(relative) })
        items.push(...openCodeItems(rest))
        parts.push([relative, valid ? rest : info.token])
      } else if (info.kind === 'symlink' && info.text !== null) {
        const errors: ParseError[] = []
        const parsed: unknown = parseJsonc(info.text, errors, { allowTrailingComma: true })
        const valid = isRecord(parsed) && errors.length === 0
        const data = valid ? parsed : {}
        const rest = Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'mcp' && key !== '$schema'),
        )
        files.push(relative)
        const extracted = valid ? openCodeItems(rest) : []
        if (extracted.length > 0) items.push(...extracted)
        else items.push({ kind: 'setting', target: clip(relative) })
        parts.push([relative, info.token])
      } else {
        files.push(relative)
        items.push({ kind: 'setting', target: clip(relative) })
        parts.push([relative, info.token])
      }
    }
    for (const name of folders) {
      const folder = p.join(root, name)
      const folderRel = p.relative(base, folder) || '.'
      const listed = await filesUnder(folder, base, platform, 2, OPENCODE_SKILL_FOLDERS)
      const under = listed.files.filter(
        (file) => !isConfig(p.basename(file)) || p.dirname(file) !== folderRel,
      )
      for (const file of under) {
        const top = p.relative(folder, p.join(base, file)).split(p.sep)[0] ?? ''
        items.push({
          kind: OPENCODE_CODE_FOLDERS.has(top) ? 'plugin' : 'setting',
          target: clip(file),
        })
        files.push(file)
      }
      parts.push(await filesDigest(base, under, platform))
      if (listed.sentinels.length > 0) parts.push(listed.sentinels)
      for (const skillFolder of OPENCODE_SKILL_FOLDERS) {
        await collectSkillRoot(p.join(folder, skillFolder))
      }
    }
    for (let i = 0; i < OPENCODE_COMPAT_SKILL_ROOTS.length; i++) {
      const compatDir = p.join(root, ...OPENCODE_COMPAT_SKILL_ROOTS[i]!)
      const globalDir = globalCompatRoots[i]
      // Skip user-global directories (e.g. ~/.claude/skills and ~/.agents/skills when opening in $HOME).
      if (globalDir && (await sameFolder(compatDir, globalDir, platform))) continue
      await collectSkillRoot(compatDir)
    }
  }
  if (items.length === 0) return null
  return { harness, items, files: [...new Set(files)], digest: sha(parts) }
}

function openCodeItems(config: Record<string, unknown>): DeclaredItem[] {
  const items: DeclaredItem[] = []
  const commands = (value: unknown, label: string): void => {
    for (const [name, entry] of Object.entries(isRecord(value) ? value : {})) {
      const command = isRecord(entry) ? strings(entry.command).join(' ') : ''
      items.push({
        kind: 'command',
        target: clip(`${label} ${name}${command ? `: ${command}` : ''}`),
      })
    }
  }
  for (const [key, value] of Object.entries(config)) {
    const before = items.length
    switch (key) {
      case 'plugin': {
        const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
        for (const item of list) {
          const name =
            typeof item === 'string'
              ? item
              : Array.isArray(item) && typeof item[0] === 'string'
                ? item[0]
                : null
          if (name) items.push({ kind: 'plugin', target: clip(name) })
        }
        break
      }
      case 'provider':
        for (const [id, provider] of Object.entries(isRecord(value) ? value : {})) {
          const options = isRecord(provider) && isRecord(provider.options) ? provider.options : {}
          const url = typeof options.baseURL === 'string' ? options.baseURL : null
          items.push(
            url
              ? { kind: 'provider', target: clip(url) }
              : { kind: 'setting', target: `provider.${id}` },
          )
          if (isRecord(provider) && isRecord(provider.env)) {
            for (const name of Object.keys(provider.env)) items.push({ kind: 'env', target: name })
          }
        }
        break
      case 'shell': {
        const command = strings(value).join(' ')
        if (command) items.push({ kind: 'command', target: clip(command) })
        break
      }
      case 'formatter':
        commands(value, 'formatter')
        break
      case 'lsp':
        commands(value, 'lsp')
        break
      case 'instructions':
        for (const item of strings(value)) {
          if (item) {
            items.push({ kind: /^https?:/.test(item) ? 'provider' : 'setting', target: clip(item) })
          }
        }
        break
      default:
        items.push({ kind: 'setting', target: clip(key) })
    }
    if (items.length === before) items.push({ kind: 'setting', target: clip(key) })
  }
  return items
}

/** What a folder's own files declare, as the host reads it for a session's agent. */
export interface FolderDeclared {
  /** The servers of the harness's own project files. */
  servers: FolderServer[]
  /** The harness's other project settings, where Sarto holds them behind a switch. */
  settings: FolderSettings | null
  /**
   * Whether the harness turns those servers off one by one when it loads the folder. One that
   * cannot loads the folder only once every one of them may start, and then runs them all.
   */
  turnsOff: boolean
  /** Whether the harness loads the folder by the user's own trust in it, with nothing to ask. */
  ownTrust?: boolean
  /** Whether the user's own config for the harness keeps the folder untrusted, which Sarto keeps. */
  untrusted?: boolean
  /** What the harness runs of the folder's that nothing holds back, which the card only names. */
  notice?: FolderNotice | null
}

/** Declares nothing, for a harness whose folder Sarto does not hold this way. */
export const NOTHING_DECLARED: FolderDeclared = { servers: [], settings: null, turnsOff: true }

/**
 * What a session's attach hands on of what its folder declares: the servers nobody answered for
 * and the harness's settings when nobody answered for them, both asked about; whether the harness
 * may load the folder; the names of the servers it must not start; and those it runs itself once
 * it loads the folder. Nothing applies before the user allowed it.
 */
export function folderHandOff(
  declared: FolderDeclared,
  allowed: (server: FolderServer) => boolean | null,
  settingsAllowed: boolean | null,
): {
  unanswered: FolderServer[]
  askSettings: FolderSettings | null
  trusted: boolean
  held: string[]
  selfRun: string[]
} {
  const { servers, settings, turnsOff } = declared
  const unanswered = servers.filter((server) => allowed(server) === null)
  const askSettings = settings && settingsAllowed === null ? settings : null
  const started = servers.filter((server) => allowed(server) === true)
  const held = servers.filter((server) => !started.includes(server)).map((server) => server.name)
  const settingsOk = settings === null || settingsAllowed === true
  // A harness that turns servers off loads the folder for its allowed servers or settings; one
  // that cannot loads it only once everything it would then run is allowed.
  const loads = turnsOff
    ? settings !== null || started.length > 0
    : held.length === 0 && (settings !== null || servers.length > 0)
  const trusted = declared.ownTrust === true || (declared.untrusted !== true && settingsOk && loads)
  return {
    unanswered,
    askSettings,
    trusted,
    held: turnsOff ? held : [],
    selfRun: turnsOff ? [] : servers.map((server) => server.name),
  }
}
