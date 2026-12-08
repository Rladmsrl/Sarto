// Local disk persistence for the Singleton Sarto Commander Bot:
// stored in `<userData>/bots/<botId>/` (`bot.json`, `SOUL.md`, `workspace/`), while structured
// Bot exclusive memories live in Sarto's `MemoryService` (`<userData>/memory/bot/`).
// Runtime watches / escalations are persisted atomically in `<userData>/state/bot-runtime.json`.

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_DESCRIPTION_MAX_CHARS,
  BOT_FILE_MAX_CHARS,
  BOT_NAME_MAX_CHARS,
  isBotHandle,
  isBotId,
  isValidBotAgent,
  slugifyBotHandle,
  starterSoulMarkdown,
  type BotConfig,
  type BotEscalation,
  type BotWatchTarget,
} from '@shared/bots'
import { writeFileAtomic, type LogFn } from '../storage'

export interface StoredBot {
  config: BotConfig
  soulMarkdown: string
  workspacePath: string
}

export interface PersistedBotRuntime {
  version: 1
  watches: BotWatchTarget[]
  escalations: BotEscalation[]
}

export function newBotId(): string {
  return `bot-${randomBytes(6).toString('hex')}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBotConfig(raw: unknown): BotConfig | null {
  if (!isRecord(raw)) return null
  if (!isBotId(raw.id)) return null
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null
  if (!isValidBotAgent(raw.agentId)) return null
  const name = raw.name.trim().slice(0, BOT_NAME_MAX_CHARS)
  const handle = isBotHandle(raw.handle) ? raw.handle : slugifyBotHandle(name)
  const description =
    typeof raw.description === 'string'
      ? raw.description.trim().slice(0, BOT_DESCRIPTION_MAX_CHARS)
      : ''
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null
  const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : null
  const mode = typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : null
  const paused = raw.paused === true
  const rawActive =
    typeof raw.activeSessionId === 'string' && raw.activeSessionId.trim()
      ? raw.activeSessionId.trim()
      : typeof raw.mainSessionId === 'string' && raw.mainSessionId.trim()
        ? raw.mainSessionId.trim()
        : null
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt
  return {
    id: raw.id,
    name,
    handle,
    description,
    agentId: raw.agentId,
    model,
    effort,
    mode,
    paused,
    activeSessionId: rawActive,
    createdAt,
    updatedAt,
  }
}

export class BotStorage {
  readonly botsRoot: string
  private readonly runtimeFile: string

  constructor(
    userDataPath: string,
    private readonly log: LogFn,
  ) {
    this.botsRoot = path.join(userDataPath, 'bots')
    this.runtimeFile = path.join(userDataPath, 'state', 'bot-runtime.json')
  }

  botDir(botId: string): string {
    return path.join(this.botsRoot, botId)
  }

  workspaceDir(botId: string): string {
    return path.join(this.botDir(botId), 'workspace')
  }

  soulFile(botId: string): string {
    return path.join(this.botDir(botId), 'SOUL.md')
  }

  legacyMemoryFile(botId: string): string {
    return path.join(this.botDir(botId), 'MEMORY.md')
  }

  configFile(botId: string): string {
    return path.join(this.botDir(botId), 'bot.json')
  }

  /** Loads the singleton Bot (earliest created if multiple legacy directories exist). */
  async loadAllBots(): Promise<StoredBot[]> {
    const entries = await readdir(this.botsRoot, { withFileTypes: true }).catch(() => [])
    const bots: StoredBot[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !isBotId(entry.name)) continue
      const loaded = await this.loadBot(entry.name)
      if (loaded) bots.push(loaded)
    }
    bots.sort((a, b) => a.config.createdAt - b.config.createdAt)
    return bots.slice(0, 1)
  }

  async loadBot(botId: string): Promise<StoredBot | null> {
    if (!isBotId(botId)) return null
    const rawText = await readFile(this.configFile(botId), 'utf8').catch(() => null)
    if (rawText === null) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      this.log('warn', `Could not parse bot.json for ${botId}`)
      return null
    }
    const config = parseBotConfig(parsed)
    if (!config || config.id !== botId) return null
    const workspacePath = this.workspaceDir(botId)
    await mkdir(workspacePath, { recursive: true, mode: 0o700 })
    const soulMarkdown =
      (await readFile(this.soulFile(botId), 'utf8').catch(() => null)) ??
      starterSoulMarkdown(config.name)
    return {
      config,
      soulMarkdown: soulMarkdown.slice(0, BOT_FILE_MAX_CHARS),
      workspacePath,
    }
  }

  async readLegacyMemory(botId: string): Promise<string | null> {
    return readFile(this.legacyMemoryFile(botId), 'utf8').catch(() => null)
  }

  async archiveLegacyMemory(botId: string): Promise<void> {
    const from = this.legacyMemoryFile(botId)
    const to = path.join(this.botDir(botId), 'MEMORY.md.migrated')
    await rename(from, to).catch(() => {})
  }

  async saveBot(stored: StoredBot): Promise<void> {
    const dir = this.botDir(stored.config.id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await mkdir(stored.workspacePath, { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.configFile(stored.config.id), JSON.stringify(stored.config, null, 2))
    await writeFileAtomic(this.soulFile(stored.config.id), stored.soulMarkdown)
  }

  async saveConfig(config: BotConfig): Promise<void> {
    await mkdir(this.botDir(config.id), { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.configFile(config.id), JSON.stringify(config, null, 2))
  }

  async saveSoulFile(botId: string, content: string): Promise<void> {
    await mkdir(this.botDir(botId), { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.soulFile(botId), content.slice(0, BOT_FILE_MAX_CHARS))
  }

  async removeBot(botId: string): Promise<void> {
    if (!isBotId(botId)) return
    await rm(this.botDir(botId), { recursive: true, force: true })
  }

  async loadRuntime(): Promise<PersistedBotRuntime> {
    const empty: PersistedBotRuntime = { version: 1, watches: [], escalations: [] }
    const rawText = await readFile(this.runtimeFile, 'utf8').catch(() => null)
    if (rawText === null) return empty
    try {
      const parsed = JSON.parse(rawText) as unknown
      if (!isRecord(parsed) || parsed.version !== 1) return empty
      const watches = Array.isArray(parsed.watches)
        ? (parsed.watches as BotWatchTarget[]).map((w) => ({
            ...w,
            botSessionId: typeof w.botSessionId === 'string' ? w.botSessionId : null,
          }))
        : []
      const escalations = Array.isArray(parsed.escalations)
        ? (parsed.escalations as BotEscalation[]).map((e) => ({
            ...e,
            botSessionId: typeof e.botSessionId === 'string' ? e.botSessionId : null,
          }))
        : []
      return { version: 1, watches, escalations }
    } catch {
      this.log('warn', 'Could not parse bot-runtime.json; starting with empty watches.')
      return empty
    }
  }

  async saveRuntime(runtime: PersistedBotRuntime): Promise<void> {
    await writeFileAtomic(this.runtimeFile, JSON.stringify(runtime, null, 2))
  }
}
