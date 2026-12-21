import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { FolderMcpServer } from '../connection'
import { serverDigest, serverTarget } from '../project-settings'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The servers the `.mcp.json` files of `cwd` and of every folder above it declare, which Claude
 * Code starts for a session there; the nearer file's server wins a name. Each is kept by a digest
 * of all its content, values included, which an answer is kept for; only names and what each runs
 * are shown. Claude Code parses the config itself.
 */
export async function declaredServers(
  cwd: string,
  log?: (message: string) => void,
): Promise<FolderMcpServer[]> {
  const byName = new Map<string, FolderMcpServer>()
  let dir = path.resolve(cwd)
  for (;;) {
    for (const server of await read(path.join(dir, '.mcp.json'), log)) {
      if (!byName.has(server.name)) byName.set(server.name, server)
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return [...byName.values()]
}

async function read(file: string, log?: (message: string) => void): Promise<FolderMcpServer[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (content.trim() === '') return []
  let data: unknown
  try {
    data = JSON.parse(content)
  } catch (error) {
    log?.(`Could not read the MCP servers of ${file}: ${(error as Error).message}`)
    return []
  }
  const servers = isRecord(data) && isRecord(data.mcpServers) ? data.mcpServers : {}
  return Object.entries(servers).map(([name, config]) => ({
    name,
    target: serverTarget(config),
    digest: serverDigest(config),
  }))
}
