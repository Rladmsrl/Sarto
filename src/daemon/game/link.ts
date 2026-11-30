// The daemon's side of the idle game. It turns this computer's agent work into game facts, queues
// them on disk while the game service is out of reach (7 days at most, as the service accepts),
// and sends them over its own socket, which also tells the service this computer is online. While
// an app watches, a second socket follows the account as a viewer and its frames go on to the app.
//
// The game service is reached only when one is configured: SARTO_GAME_URL, or `server` in
// <data>/game.json. Tokens come from the account service (`gameToken`); without it, only a
// development service on this computer can be used, with development tokens.
//
// Nothing of this runs until the owner turns the game on for this computer, a choice kept in
// <data>/state/game-consent.json: until then the link reads none of its files, follows no work
// and opens no socket. Turning it off stops all of that again and deletes every fact not sent
// yet; the upload log, the owner's record of what was sent, stays.

import { randomBytes, randomUUID } from 'node:crypto'
import { appendFile, mkdir, open, readFile, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { WebSocket } from 'ws'
import {
  GAME_PROTOCOL_VERSION,
  type Command,
  type CommandResult,
  type FactBatchResult,
  type GameFact,
  type GameStateView,
  type ServerFrame,
} from '@sarto/wire/game'
import type { HostEvent } from '@shared/agent-host'
import type { WorkFact } from '@shared/work-facts'
import type { Logger } from '../../core/log'
import { toGameFacts } from './facts'

export const GAME_URL_ENV = 'SARTO_GAME_URL'

const FACT_MAX_AGE_MS = 7 * 24 * 60 * 60_000
const MAX_QUEUE = 5000
const BATCH = 200
const RETRY_MS = 10_000
const MAX_BACKOFF_MS = 5 * 60_000
const BATCH_TIMEOUT_MS = 30_000
/** Rejections of the same batch in a row after which it is dropped. */
const MAX_REJECTIONS = 5
const SAVE_DELAY_MS = 1_000
const PING_MS = 30_000
const COMMAND_TIMEOUT_MS = 15_000
const MAX_PENDING_COMMANDS = 32
const MAX_WS_PAYLOAD = 4 * 1024 * 1024
const UPLOAD_LOG_MAX_BYTES = 1024 * 1024
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const QUEUE_FILE = 'game-queue.json'
const CONSENT_FILE = 'game-consent.json'
const UPLOAD_LOG = 'game-uploads.jsonl'

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Why the link last failed, for the app to say in its own words. */
export type GameLinkErrorCode = 'needs_tokens' | 'unreachable' | 'rejected'

export interface GameLinkStatus {
  /** A game service is configured for this computer. */
  available: boolean
  /** The owner turned the game on for this computer. */
  optedIn: boolean
  /** Available, turned on and signed in: facts go to the game service and the game shows. */
  enabled: boolean
  server: string | null
  connected: boolean
  queued: number
  lastError: string | null
  lastErrorCode: GameLinkErrorCode | null
  /** Where every batch sent is recorded, for the owner to read. */
  uploadLog: string
}

export interface GameLinkOptions {
  dataPath: string
  env: NodeJS.ProcessEnv
  /** Daemon version stamped into fact batches. */
  version?: string
  /** Fallback game service base URL (e.g. `${cloudOrigin}/game`) when no local override is set. */
  defaultServer?(): string | null
  /** Exchanges the signed-in account's access token for a short-lived game service token. */
  gameToken?(
    kind: 'daemon' | 'app',
  ): Promise<{ token: string; expiresAt: number; url?: string } | null>
  /** Proxy-aware fetch implementation for HTTP calls to the game service. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** The signed-in account, or null. */
  account(): { id: string } | null
  /** Follows the agent host's work facts, from the call until the returned function's. */
  onHostEvent(listener: (event: HostEvent | null) => void): () => void
  /** Model names the public price snapshot lists. */
  knownModels(): Promise<ReadonlySet<string>>
  log: Logger
  onFrame(frame: ServerFrame): void
  onStatus(status: GameLinkStatus): void
  /** The first retry's delay; later ones double up to five minutes. */
  retryMs?: number
  batchTimeoutMs?: number
  saveDelayMs?: number
}

interface AccountQueue {
  seq: number
  queue: GameFact[]
}

interface PersistedFile {
  accounts: Record<string, AccountQueue>
}

interface ConsentFile {
  optedIn: boolean
  /** When the owner last changed it, in ms since the epoch; no fact from before goes. */
  at: number
}

/** Replaces `file` in one step, so a crash leaves the old contents or the new ones. */
async function writeAtomically(file: string, data: string): Promise<void> {
  const temp = `${file}.tmp`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, file)
}

interface Socket {
  ws: WebSocket
  open: boolean
  ping: ReturnType<typeof setInterval> | null
}

interface Flight {
  accountId: string
  batch: string
  ids: Set<string>
  timer: ReturnType<typeof setTimeout>
}

/** The failures in a row of the batch at the head of an account's queue. */
interface HeadFailures {
  accountId: string
  head: string
  attempts: number
  rejections: number
}

interface CachedGameToken {
  accountId: string
  token: string
  expiresAt: number
}

const TOKEN_REFRESH_MARGIN_MS = 60_000

function normalizeGameBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const cleanPath = url.pathname.replace(/\/+$/, '')
    return `${url.origin}${cleanPath}`
  } catch {
    return null
  }
}

export class GameLink {
  private server: string | null = null
  private explicitOverride = false
  private secret = ''
  private accounts: Record<string, AccountQueue> = {}
  private activeAccountId: string | null = null
  private inFlight: Flight | null = null
  private failures: HeadFailures | null = null
  /** Holds the next batch back after a failure. */
  private backoff: ReturnType<typeof setTimeout> | null = null
  private daemon: Socket | null = null
  private viewer: Socket | null = null
  private opening = { daemon: false, app: false }
  private connectGen = 0
  private tokens: { daemon: CachedGameToken | null; app: CachedGameToken | null } = {
    daemon: null,
    app: null,
  }
  private viewers = 0
  private state: GameStateView | null = null
  private lastError: string | null = null
  private lastErrorCode: GameLinkErrorCode | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private retryAttempts = 0
  private awaitingRegistration = false
  private accountDeleted = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private dirty = false
  private saving: Promise<void> = Promise.resolve()
  private uploads: Promise<void> = Promise.resolve()
  private knownModels: ReadonlySet<string> = new Set()
  private readonly commands = new Map<
    string,
    { socket: Socket; done: (result: CommandResult) => void }
  >()
  private unsubscribe: (() => void) | null = null
  private stopped = false
  private optedIn = false
  private consentAt = 0
  private starting: Promise<void> | null = null
  private switching: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: GameLinkOptions) {}

  start(): Promise<void> {
    this.starting ??= this.begin()
    return this.starting
  }

  private async begin(): Promise<void> {
    this.server = await this.configuredServer()
    const consent = await this.loadConsent()
    this.optedIn = consent.optedIn
    this.consentAt = consent.at
    if (this.optedIn) await this.wake()
    this.publishStatus()
  }

  /** Loads the game's files and follows this computer's work; only while the game is on. */
  private async wake(): Promise<void> {
    if (!this.server || this.unsubscribe || this.stopped) return
    await mkdir(this.stateDir(), { recursive: true })
    this.secret = await this.loadSecret()
    const { accounts, dropped } = await this.loadQueues()
    this.accounts = accounts
    if (dropped) this.save()
    this.activeAccountId = this.options.account()?.id ?? null
    await this.refreshModels()
    if (this.stopped || !this.optedIn) return
    this.unsubscribe = this.options.onHostEvent((event) => {
      if (event?.type === 'work.facts') this.received(event.facts)
    })
    this.connect()
  }

  /** Stops following this computer's work, closes the sockets and deletes the unsent facts. */
  private async sleep(): Promise<void> {
    this.connectGen += 1
    this.opening = { daemon: false, app: false }
    this.tokens = { daemon: null, app: null }
    this.unsubscribe?.()
    this.unsubscribe = null
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
    }
    this.clearBackoff()
    this.clearPendingCommands('link stopped')
    this.endFlight()
    this.failures = null
    this.close(this.daemon)
    this.close(this.viewer)
    this.daemon = this.viewer = null
    this.state = null
    this.awaitingRegistration = false
    this.accountDeleted = false
    this.retryAttempts = 0
    this.setError(null)
    await this.dropQueues()
    this.accounts = {}
    this.secret = ''
  }

  /**
   * Turns the game on or off for this computer, as its owner chose in the app. Off closes the
   * sockets and deletes the facts not sent yet, of every account; the upload log stays.
   */
  setEnabled(enabled: boolean): Promise<GameLinkStatus> {
    const next = this.switching.then(() => this.switchTo(enabled))
    this.switching = next.catch(() => {})
    return next
  }

  private async switchTo(enabled: boolean): Promise<GameLinkStatus> {
    if (!this.starting) void this.start().catch(() => {})
    await this.starting?.catch(() => {})
    if (this.stopped || enabled === this.optedIn) return this.status()
    const at = Date.now()
    await mkdir(this.stateDir(), { recursive: true })
    await writeAtomically(
      path.join(this.stateDir(), CONSENT_FILE),
      JSON.stringify({ optedIn: enabled, at } satisfies ConsentFile),
    )
    this.optedIn = enabled
    this.consentAt = at
    if (enabled) await this.wake()
    else await this.sleep()
    this.publishStatus()
    return this.status()
  }

  async refreshModels(): Promise<void> {
    if (!this.optedIn) return
    const models = await this.options.knownModels().catch(() => null)
    if (models && models.size > 0) this.knownModels = models
  }

  /** Closes the sockets; resolves once the queue is on disk. */
  async stop(): Promise<void> {
    this.stopped = true
    this.unsubscribe?.()
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
    }
    this.clearBackoff()
    this.clearPendingCommands('link stopped')
    this.endFlight()
    this.close(this.daemon)
    this.close(this.viewer)
    this.daemon = this.viewer = null
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.dirty) this.persist()
    await Promise.all([
      this.starting?.catch(() => {}),
      this.switching.catch(() => {}),
      this.saving,
      this.uploads,
    ])
  }

  status(): GameLinkStatus {
    const account = this.options.account()
    const queued = account ? (this.accounts[account.id]?.queue.length ?? 0) : 0
    return {
      available: this.server !== null,
      optedIn: this.optedIn,
      enabled: this.server !== null && account !== null && this.optedIn,
      server: this.server,
      connected: this.daemon?.open ?? false,
      queued,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      uploadLog: path.join(this.stateDir(), UPLOAD_LOG),
    }
  }

  latestState(): GameStateView | null {
    return this.state
  }

  /** The signed-in account changed: start again as it. */
  accountChanged(): void {
    const nextId = this.options.account()?.id ?? null
    if (!this.explicitOverride && this.options.defaultServer) {
      const nextDefault = this.options.defaultServer()
      const normalized = nextDefault ? normalizeGameBaseUrl(nextDefault) : null
      if (normalized) this.server = normalized
    }
    if (nextId === this.activeAccountId) {
      if (nextId && !this.accountDeleted && !this.daemon) {
        if (this.retry) {
          clearTimeout(this.retry)
          this.retry = null
        }
        this.retryAttempts = 0
        this.connect()
      }
      return
    }
    this.connectGen += 1
    this.opening = { daemon: false, app: false }
    this.tokens = { daemon: null, app: null }
    this.activeAccountId = nextId
    this.state = null
    this.awaitingRegistration = false
    this.accountDeleted = false
    this.retryAttempts = 0
    this.setError(null)
    this.endFlight()
    this.failures = null
    this.clearBackoff()
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
    }
    this.clearPendingCommands('account changed')
    this.close(this.daemon)
    this.close(this.viewer)
    this.daemon = this.viewer = null
    this.connect()
  }

  /** An app began (+1) or stopped (-1) watching; the viewer socket is open while any does. */
  watch(delta: 1 | -1): void {
    this.viewers = Math.max(0, this.viewers + delta)
    if (
      this.viewers > 0 &&
      !this.viewer &&
      !this.opening.app &&
      this.optedIn &&
      !this.stopped &&
      !this.accountDeleted
    ) {
      this.open('app')
    }
    if (this.viewers === 0 && this.viewer) {
      this.close(this.viewer)
      this.viewer = null
    }
  }

  /** Requests a short-lived registration ticket and returns the browser URL to create/edit a hero. */
  async registrationUrl(options?: {
    theme?: string
    lang?: string
  }): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    if (!this.starting) void this.start().catch(() => {})
    await this.starting?.catch(() => {})
    if (this.stopped || !this.optedIn) return { ok: false, error: 'not enabled' }
    if (this.accountDeleted) return { ok: false, error: 'account deleted' }
    if (!this.server) return { ok: false, error: 'no server' }
    const token = await this.resolveToken('app')
    if (!token) {
      this.publishStatus()
      return { ok: false, error: this.lastErrorCode ?? 'not signed in' }
    }
    try {
      const fetchImpl = this.options.fetch ?? fetch
      const res = await fetchImpl(`${this.server}/v1/registration/ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      if (res.status === 401) {
        this.tokens.app = null
      }
      const body = (await res.json().catch(() => null)) as {
        ticket?: unknown
        path?: unknown
        error?: unknown
      } | null
      if (!res.ok || !body || typeof body.ticket !== 'string' || !body.ticket) {
        return {
          ok: false,
          error: typeof body?.error === 'string' ? body.error : `http ${res.status}`,
        }
      }
      const rawPath = typeof body.path === 'string' ? body.path : '/register'
      const route = rawPath.startsWith('/') && !rawPath.startsWith('//') ? rawPath : '/register'
      const base = new URL(this.server)
      const basePath = base.pathname.replace(/\/+$/, '')
      const target = new URL(`${basePath}${route}`, base.origin)
      if (target.origin !== base.origin) {
        return { ok: false, error: 'invalid registration route' }
      }
      if (options?.theme) target.searchParams.set('theme', options.theme)
      if (options?.lang) target.searchParams.set('lang', options.lang)
      // Carry the one-time ticket in the URL fragment so reverse proxies and logs never record it.
      target.hash = `ticket=${encodeURIComponent(body.ticket)}`
      return { ok: true, url: target.toString() }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'unreachable',
      }
    }
  }

  // Errors are short codes, like the game service's own, which the app puts in its own words.
  async command(command: Omit<Command, 'v' | 'actionId' | 'actor'>): Promise<CommandResult> {
    const socket = this.viewer?.open ? this.viewer : this.daemon?.open ? this.daemon : null
    if (!socket || socket.ws.readyState !== WebSocket.OPEN) {
      return { ok: false, error: 'unreachable' }
    }
    if (this.commands.size >= MAX_PENDING_COMMANDS) {
      return { ok: false, error: 'slow down' }
    }
    const actionId = randomUUID()
    const full = { ...command, v: GAME_PROTOCOL_VERSION, actionId, actor: 'player' }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.commands.delete(actionId)
        resolve({ ok: false, error: 'no answer' })
      }, COMMAND_TIMEOUT_MS)
      timer.unref()
      const finish = (result: CommandResult) => {
        clearTimeout(timer)
        resolve(result)
      }
      this.commands.set(actionId, { socket, done: finish })
      try {
        socket.ws.send(JSON.stringify({ type: 'command', command: full }), (err) => {
          if (!err) return
          const pending = this.commands.get(actionId)
          if (!pending) return
          this.commands.delete(actionId)
          pending.done({ ok: false, error: 'unreachable' })
        })
      } catch {
        this.commands.delete(actionId)
        finish({ ok: false, error: 'unreachable' })
      }
    })
  }

  private clearPendingCommands(error: string): void {
    for (const entry of this.commands.values()) entry.done({ ok: false, error })
    this.commands.clear()
  }

  private failCommandsFor(socket: Socket, error: string): void {
    for (const [id, entry] of [...this.commands.entries()]) {
      if (entry.socket !== socket) continue
      this.commands.delete(id)
      entry.done({ ok: false, error })
    }
  }

  private bucket(accountId: string): AccountQueue {
    let entry = this.accounts[accountId]
    if (!entry) {
      entry = { seq: 0, queue: [] }
      this.accounts[accountId] = entry
    }
    return entry
  }

  // ---- configuration ----

  private stateDir(): string {
    return path.join(this.options.dataPath, 'state')
  }

  private async configuredServer(): Promise<string | null> {
    let server = this.options.env[GAME_URL_ENV]?.trim() || null
    if (!server) {
      try {
        const file = JSON.parse(
          await readFile(path.join(this.options.dataPath, 'game.json'), 'utf8'),
        ) as { server?: unknown }
        if (typeof file.server === 'string' && file.server.trim()) server = file.server.trim()
      } catch {
        // No local override configured.
      }
    }
    if (server) {
      this.explicitOverride = true
      const normalized = normalizeGameBaseUrl(server)
      if (normalized) return normalized
      this.options.log.warn(`The game server ${server} is not an http(s) URL; the game stays off`)
      return null
    }
    this.explicitOverride = false
    const fallback = this.options.defaultServer?.()?.trim() || null
    return fallback ? normalizeGameBaseUrl(fallback) : null
  }

  private async resolveToken(kind: 'daemon' | 'app'): Promise<string | null> {
    const account = this.options.account()
    if (!account || !this.server) return null
    const host = new URL(this.server).hostname
    if (LOOPBACK.has(host)) {
      return `dev.${account.id}.${kind}`
    }
    const cached = this.tokens[kind]
    if (
      cached &&
      cached.accountId === account.id &&
      cached.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS
    ) {
      return cached.token
    }
    if (!this.options.gameToken) {
      this.setError(
        'needs_tokens',
        'This game server needs game tokens, which the account service does not issue yet',
      )
      return null
    }
    try {
      const issued = await this.options.gameToken(kind)
      if (!issued?.token) {
        this.setError('needs_tokens', 'Could not obtain a game token from the account service')
        return null
      }
      if (!this.explicitOverride && issued.url) {
        const normalized = normalizeGameBaseUrl(issued.url)
        if (normalized) this.server = normalized
      }
      this.tokens[kind] = {
        accountId: account.id,
        token: issued.token,
        expiresAt: issued.expiresAt,
      }
      return issued.token
    } catch (error) {
      this.setError('unreachable', error instanceof Error ? error.message : 'game token failed')
      return null
    }
  }

  private async loadSecret(): Promise<string> {
    const file = path.join(this.stateDir(), 'game-secret')
    try {
      const secret = (await readFile(file, 'utf8')).trim()
      if (secret.length >= 32) return secret
    } catch {
      // Made below.
    }
    const secret = randomBytes(32).toString('hex')
    await writeAtomically(file, secret)
    return secret
  }

  private async loadConsent(): Promise<ConsentFile> {
    try {
      const raw = JSON.parse(
        await readFile(path.join(this.stateDir(), CONSENT_FILE), 'utf8'),
      ) as Partial<ConsentFile>
      const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0
      return { optedIn: raw.optedIn === true, at }
    } catch {
      return { optedIn: false, at: 0 }
    }
  }

  private async loadQueues(): Promise<{
    accounts: Record<string, AccountQueue>
    dropped: boolean
  }> {
    try {
      const raw = JSON.parse(
        await readFile(path.join(this.stateDir(), QUEUE_FILE), 'utf8'),
      ) as Partial<PersistedFile>
      // Nothing from before the owner turned the game on goes, nor anything older than it takes.
      const floor = Math.max(Date.now() - FACT_MAX_AGE_MS, this.consentAt)
      const out: Record<string, AccountQueue> = {}
      let dropped = false
      if (raw.accounts && typeof raw.accounts === 'object') {
        for (const [accountId, item] of Object.entries(raw.accounts)) {
          if (!item || typeof item !== 'object') continue
          const queue = Array.isArray(item.queue) ? item.queue : []
          const kept = queue.filter(
            (f): f is GameFact =>
              isObj(f) && typeof f.at === 'number' && Number.isFinite(f.at) && f.at >= floor,
          )
          dropped ||= kept.length < queue.length
          const seq = Number.isSafeInteger(item.seq) && item.seq >= 0 ? item.seq : 0
          out[accountId] = { seq, queue: kept }
        }
      }
      return { accounts: out, dropped }
    } catch {
      return { accounts: {}, dropped: false }
    }
  }

  /** Writes the queue soon, once for all the changes until then. */
  private save(): void {
    this.dirty = true
    if (this.saveTimer || this.stopped) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.persist()
    }, this.options.saveDelayMs ?? SAVE_DELAY_MS)
    this.saveTimer.unref()
  }

  private persist(): void {
    this.saving = this.saving
      .then(() => this.writeQueue())
      .catch((error: unknown) => {
        this.options.log.warn(`Could not keep the game queue: ${(error as Error).message}`)
      })
  }

  private async writeQueue(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    await writeAtomically(
      path.join(this.stateDir(), QUEUE_FILE),
      JSON.stringify({ accounts: this.accounts } satisfies PersistedFile),
    )
  }

  /**
   * Deletes every fact not sent yet, of every account, and writes that out now. The counters go
   * on, so facts sent after the game is on again do not look like a replay.
   */
  private async dropQueues(): Promise<void> {
    for (const entry of Object.values(this.accounts)) {
      if (entry.queue.length === 0) continue
      entry.queue = []
      this.dirty = true
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.dirty) this.persist()
    await this.saving
  }

  /** Keeps every batch sent, so the user can see what left the computer. */
  private logUpload(batch: string, facts: GameFact[]): void {
    const file = path.join(this.stateDir(), UPLOAD_LOG)
    const line = `${JSON.stringify({ at: Date.now(), batch, facts })}\n`
    this.uploads = this.uploads
      .then(async () => {
        const size = await stat(file)
          .then((s) => s.size)
          .catch(() => 0)
        if (size > UPLOAD_LOG_MAX_BYTES) await rename(file, `${file}.1`)
        await appendFile(file, line, { mode: 0o600 })
      })
      .catch(() => {})
  }

  // ---- facts ----

  private received(facts: WorkFact[]): void {
    const account = this.options.account()
    if (!account || !this.optedIn) return
    if (this.state && this.state.hero.registered === false) return
    const bucket = this.bucket(account.id)
    const game = toGameFacts(facts, {
      secret: this.secret,
      knownModels: this.knownModels,
      nextSeq: () => ++bucket.seq,
      localHour: (at) => new Date(at).getHours(),
    })
    if (game.length === 0) return
    bucket.queue.push(...game)
    if (bucket.queue.length > MAX_QUEUE) bucket.queue.splice(0, bucket.queue.length - MAX_QUEUE)
    this.save()
    this.flush()
    this.publishStatus()
  }

  private flush(): void {
    const account = this.options.account()
    const socket = this.daemon
    if (
      !account ||
      !socket?.open ||
      socket.ws.readyState !== WebSocket.OPEN ||
      this.inFlight ||
      this.backoff ||
      this.awaitingRegistration ||
      (this.state && this.state.hero.registered === false)
    ) {
      return
    }
    const bucket = this.accounts[account.id]
    if (!bucket || bucket.queue.length === 0) return
    const floor = Date.now() - FACT_MAX_AGE_MS
    const beforeLen = bucket.queue.length
    bucket.queue = bucket.queue.filter((f) => f.at >= floor)
    const facts = bucket.queue.slice(0, BATCH)
    if (facts.length === 0) {
      if (bucket.queue.length < beforeLen) {
        this.save()
        this.publishStatus()
      }
      return
    }
    const batch = randomUUID()
    const flight: Flight = {
      accountId: account.id,
      batch,
      ids: new Set(facts.map((f) => f.id)),
      timer: setTimeout(
        () => this.unanswered(flight, socket),
        this.options.batchTimeoutMs ?? BATCH_TIMEOUT_MS,
      ),
    }
    flight.timer.unref()
    this.inFlight = flight
    try {
      socket.ws.send(
        JSON.stringify({
          type: 'facts',
          batch: { v: GAME_PROTOCOL_VERSION, batch, daemonVersion: this.daemonVersion(), facts },
        }),
        (err) => {
          if (!err) return
          if (this.inFlight === flight) this.endFlight()
        },
      )
      this.logUpload(batch, facts)
    } catch {
      if (this.inFlight === flight) this.endFlight()
    }
  }

  private endFlight(): Flight | null {
    const flight = this.inFlight
    if (flight) clearTimeout(flight.timer)
    this.inFlight = null
    return flight
  }

  private acknowledged(result?: FactBatchResult): void {
    const flight = this.endFlight()
    if (!flight) return
    const rejectedList = Array.isArray(result?.rejected) ? result.rejected : []
    const keepForReg = new Set(
      rejectedList
        .filter(
          (r): r is { id: string; reason: string } =>
            isObj(r) && typeof r.id === 'string' && r.reason === 'registration required',
        )
        .map((r) => r.id),
    )
    const bucket = this.accounts[flight.accountId]
    if (bucket) {
      bucket.queue = bucket.queue.filter((f) => !flight.ids.has(f.id) || keepForReg.has(f.id))
    }
    if (keepForReg.size > 0) {
      this.awaitingRegistration = true
      this.failures = null
      this.save()
      this.publishStatus()
      return
    }
    this.failures = null
    this.save()
    this.publishStatus()
    this.flush()
  }

  /**
   * The service refused the batch in flight. Transient rate-limit frames back off without
   * burning the rejection budget; other errors drop the batch after repeated rejections.
   */
  private rejected(error: string): void {
    const flight = this.endFlight()
    if (!flight) return
    const failures = this.failed(flight)
    if (error === 'slow down') {
      this.holdBack(failures.attempts)
      return
    }
    failures.rejections += 1
    if (failures.rejections < MAX_REJECTIONS) {
      this.holdBack(failures.attempts)
      return
    }
    const bucket = this.accounts[flight.accountId]
    if (bucket) bucket.queue = bucket.queue.filter((f) => !flight.ids.has(f.id))
    this.failures = null
    this.options.log.warn(
      `The game service refused a batch of ${flight.ids.size} fact(s) ${MAX_REJECTIONS} times ` +
        `(${error}); dropping it`,
    )
    this.save()
    this.publishStatus()
    this.holdBack(1)
  }

  /** No answer in time: the socket is likely dead, so start it again and send the batch then. */
  private unanswered(flight: Flight, socket: Socket): void {
    if (this.inFlight !== flight) return
    this.endFlight()
    this.holdBack(this.failed(flight).attempts)
    this.options.log.warn('The game service did not answer a batch of facts; reconnecting')
    if (this.daemon === socket) socket.ws.terminate()
  }

  private failed(flight: Flight): HeadFailures {
    const head = this.accounts[flight.accountId]?.queue[0]?.id ?? ''
    const same = this.failures?.accountId === flight.accountId && this.failures.head === head
    if (!same || !this.failures) {
      this.failures = { accountId: flight.accountId, head, attempts: 0, rejections: 0 }
    }
    this.failures.attempts += 1
    return this.failures
  }

  private holdBack(attempts: number): void {
    this.clearBackoff()
    const base = this.options.retryMs ?? RETRY_MS
    const delay = Math.min(MAX_BACKOFF_MS, base * 2 ** Math.max(0, attempts - 1))
    this.backoff = setTimeout(() => {
      this.backoff = null
      this.flush()
    }, delay)
    this.backoff.unref()
  }

  private clearBackoff(): void {
    if (this.backoff) clearTimeout(this.backoff)
    this.backoff = null
  }

  private daemonVersion(): string {
    return (this.options.version ?? this.options.env.SARTO_DAEMON_VERSION ?? 'dev').slice(0, 64)
  }

  // ---- sockets ----

  private connect(): void {
    if (this.stopped || this.accountDeleted) return
    if (this.optedIn) {
      if (!this.daemon && !this.opening.daemon) this.open('daemon')
      if (this.viewers > 0 && !this.viewer && !this.opening.app) this.open('app')
    }
    this.publishStatus()
  }

  private open(kind: 'daemon' | 'app'): void {
    if (this.opening[kind] || this.stopped || this.accountDeleted || !this.optedIn) return
    const gen = this.connectGen
    this.opening[kind] = true
    void this.resolveToken(kind)
      .then((token) => {
        this.opening[kind] = false
        if (
          gen !== this.connectGen ||
          this.stopped ||
          this.accountDeleted ||
          !this.optedIn ||
          !this.server
        ) {
          return
        }
        if (kind === 'daemon' && this.daemon) return
        if (kind === 'app' && (this.viewer || this.viewers <= 0)) return
        if (!token) {
          this.publishStatus()
          if (this.lastErrorCode === 'unreachable') this.scheduleRetry()
          return
        }
        const socket = this.openSocket(kind, token)
        if (kind === 'daemon') this.daemon = socket
        else this.viewer = socket
      })
      .catch(() => {
        this.opening[kind] = false
        if (gen === this.connectGen && !this.stopped && this.optedIn) {
          this.scheduleRetry()
        }
      })
  }

  private openSocket(kind: 'daemon' | 'app', token: string): Socket {
    const url = `${this.server!.replace(/^http/, 'ws')}/v1/stream`
    const socket: Socket = {
      ws: new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
        maxPayload: MAX_WS_PAYLOAD,
      }),
      open: false,
      ping: null,
    }
    socket.ws.on('open', () => {
      socket.open = true
      this.setError(null)
      socket.ping = setInterval(() => {
        if (socket.ws.readyState === WebSocket.OPEN) {
          try {
            socket.ws.send(JSON.stringify({ type: 'ping' }), () => {})
          } catch {
            // Close handler will reconnect.
          }
        }
      }, PING_MS)
      socket.ping.unref()
      if (kind === 'daemon') this.flush()
      this.publishStatus()
    })
    socket.ws.on('message', (data) => this.frame(kind, String(data)))
    socket.ws.on('error', (error) => {
      if (error.message.includes('401')) this.tokens[kind] = null
      this.setError('unreachable', error.message)
    })
    socket.ws.on('close', (code) => {
      socket.open = false
      if (socket.ping) clearInterval(socket.ping)
      this.failCommandsFor(socket, 'connection closed')
      if (code === 4001) {
        // Server confirmed account deletion: stop reconnecting so it is never resurrected.
        this.accountDeleted = true
        this.state = null
        this.endFlight()
        this.clearBackoff()
        if (this.retry) {
          clearTimeout(this.retry)
          this.retry = null
        }
        if (this.daemon === socket) this.daemon = null
        if (this.viewer === socket) this.viewer = null
        if (this.daemon) {
          this.close(this.daemon)
          this.daemon = null
        }
        if (this.viewer) {
          this.close(this.viewer)
          this.viewer = null
        }
        this.setError('rejected', 'account deleted')
        this.publishStatus()
        return
      }
      if (kind === 'daemon' && this.daemon === socket) {
        this.daemon = null
        this.endFlight()
        this.scheduleRetry()
      }
      if (kind === 'app' && this.viewer === socket) {
        this.viewer = null
        if (this.viewers > 0) this.scheduleRetry()
      }
      this.publishStatus()
    })
    return socket
  }

  private close(socket: Socket | null): void {
    if (!socket) return
    socket.open = false
    if (socket.ping) clearInterval(socket.ping)
    socket.ws.removeAllListeners('open')
    socket.ws.removeAllListeners('close')
    socket.ws.removeAllListeners('message')
    socket.ws.removeAllListeners('error')
    socket.ws.on('error', () => {})
    socket.ws.close()
  }

  private scheduleRetry(): void {
    if (this.stopped || this.accountDeleted || this.retry) return
    const base = this.options.retryMs ?? RETRY_MS
    const exp = Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(6, this.retryAttempts))
    this.retryAttempts += 1
    const delay =
      this.options.retryMs !== undefined ? base : Math.round(exp * (0.85 + Math.random() * 0.3))
    this.retry = setTimeout(() => {
      this.retry = null
      this.connect()
    }, delay)
    this.retry.unref()
  }

  private frame(kind: 'daemon' | 'app', text: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!isObj(parsed) || typeof parsed.type !== 'string') return
    const frame = parsed as ServerFrame
    switch (frame.type) {
      case 'factsResult':
        if (
          kind === 'daemon' &&
          typeof parsed.batch === 'string' &&
          this.inFlight?.batch === parsed.batch
        ) {
          this.acknowledged(
            isObj(parsed.result) ? (parsed.result as unknown as FactBatchResult) : undefined,
          )
        }
        return
      case 'commandResult': {
        if (typeof parsed.actionId !== 'string') return
        const pending = this.commands.get(parsed.actionId)
        this.commands.delete(parsed.actionId)
        if (!pending) return
        const res = parsed.result
        if (isObj(res) && typeof res.ok === 'boolean') {
          pending.done(res as unknown as CommandResult)
        } else {
          pending.done({ ok: false, error: 'bad response' })
        }
        return
      }
      case 'error': {
        const error = typeof parsed.error === 'string' ? parsed.error.slice(0, 200) : 'error'
        this.setError('rejected', error)
        let daemonHasPendingCommand = false
        for (const pending of this.commands.values()) {
          if (pending.socket === this.daemon) {
            daemonHasPendingCommand = true
            break
          }
        }
        if (kind === 'daemon' && this.inFlight && !daemonHasPendingCommand) {
          this.rejected(error)
        }
        this.publishStatus()
        return
      }
      case 'hello':
      case 'state': {
        if (!isObj(parsed.state) || !isObj(parsed.state.hero)) return
        if (frame.type === 'hello') this.retryAttempts = 0
        const nextState = parsed.state as unknown as GameStateView
        this.state = nextState
        if (nextState.hero.registered === false) {
          this.awaitingRegistration = true
        } else if (this.awaitingRegistration) {
          this.awaitingRegistration = false
          this.flush()
        }
        // Both sockets get every state; while a viewer is open, its copy goes on, in order with
        // its battle events.
        if (kind === 'app' || !this.viewer?.open) {
          this.options.onFrame({ type: 'state', state: nextState })
        }
        return
      }
      default:
        // Battle events and notices reach the app from the viewer socket alone, once each.
        if (kind === 'app' || !this.viewer?.open) this.options.onFrame(frame)
    }
  }

  private setError(code: GameLinkErrorCode | null, message: string | null = null): void {
    this.lastErrorCode = code
    this.lastError = code ? message : null
  }

  private publishStatus(): void {
    this.options.onStatus(this.status())
  }
}
