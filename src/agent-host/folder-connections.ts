// A harness whose one process applies a folder's own config to every session it serves, and has a
// switch only for all of them, runs two: one with the folder config turned off for every session,
// and, once the user let a folder's own settings apply, another without the switch for that
// folder's sessions. Both read and write the same stored sessions, so a session moves between
// them by attaching again.

import type { ConfigOption } from '@shared/thread'
import type {
  AgentConnection,
  AgentInit,
  ForkPoint,
  ListedSession,
  OpenedSession,
  PromptBlock,
  PromptOptions,
  PromptResult,
  SessionOptions,
  SessionSetup,
  SessionTarget,
  SignInClient,
} from './connection'

const DEFAULT_INITIALIZE_MS = 30_000

export interface FolderConnectionsOptions<C extends AgentConnection> {
  /** A connection that loads no folder's own config (`held`), or one that does. */
  make(held: boolean): C
  /** Whether a connection runs a session, for ids the host never attached, such as a subagent's. */
  has?(connection: C, sessionId: string): boolean
  /** How long the lazily opened trusted connection's `initialize` may take; defaults to 30 s. */
  initializeMs?: number
}

type Optional<K extends keyof AgentConnection> = NonNullable<AgentConnection[K]>

export class FolderConnections<C extends AgentConnection> implements AgentConnection {
  readonly closed: Promise<void>
  readonly ownInstructions?: boolean
  readonly systemPromptAppend?: boolean
  readonly reportsBack?: boolean
  readonly rewindsOpen?: boolean
  readAuthStatus?: Optional<'readAuthStatus'>
  archiveSession?: Optional<'archiveSession'>
  unarchiveSession?: Optional<'unarchiveSession'>
  copySession?: Optional<'copySession'>
  canRewind?: Optional<'canRewind'>
  canForkRewind?: Optional<'canForkRewind'>
  rewindSession?: Optional<'rewindSession'>
  stageRewind?: Optional<'stageRewind'>
  unstageRewind?: Optional<'unstageRewind'>
  stopTask?: Optional<'stopTask'>
  taskOutput?: Optional<'taskOutput'>
  injectHistory?: Optional<'injectHistory'>
  readLimits?: Optional<'readLimits'>
  readLiveLimits?: Optional<'readLiveLimits'>
  readContext?: Optional<'readContext'>
  readContextEstimates?: Optional<'readContextEstimates'>
  readLatestTurnReplies?: Optional<'readLatestTurnReplies'>
  protected readonly held: C
  private open: C | null = null
  private opening: Promise<C> | null = null
  private openingAbort: AbortController | null = null
  private openingConn: C | null = null
  private closedFlag = false
  private appVersion = ''
  /** Which connection runs each session the host opened through this one. */
  private readonly on = new Map<string, C>()
  private readonly targets = new Map<string, SessionTarget>()

  constructor(private readonly options: FolderConnectionsOptions<C>) {
    const held = options.make(true)
    this.held = held
    this.closed = held.closed
    if (held.ownInstructions !== undefined) this.ownInstructions = held.ownInstructions
    if (held.systemPromptAppend !== undefined) this.systemPromptAppend = held.systemPromptAppend
    if (held.reportsBack !== undefined) this.reportsBack = held.reportsBack
    if (held.rewindsOpen !== undefined) this.rewindsOpen = held.rewindsOpen
    // What the process answers for itself, outside any session, comes from the held one.
    if (held.readAuthStatus) this.readAuthStatus = () => held.readAuthStatus!()
    if (held.readLimits) this.readLimits = () => held.readLimits!()
    if (held.readLiveLimits) this.readLiveLimits = (...a) => held.readLiveLimits!(...a)
    // What a session asks goes to the connection that runs it.
    if (held.archiveSession) this.archiveSession = (id) => this.of(id).archiveSession!(id)
    if (held.unarchiveSession) this.unarchiveSession = (id) => this.of(id).unarchiveSession!(id)
    if (held.copySession) this.copySession = (id, ...a) => this.of(id).copySession!(id, ...a)
    if (held.canRewind) this.canRewind = (id, ...a) => this.of(id).canRewind!(id, ...a)
    if (held.canForkRewind) this.canForkRewind = (id, ...a) => this.of(id).canForkRewind!(id, ...a)
    if (held.rewindSession) this.rewindSession = (id, ...a) => this.of(id).rewindSession!(id, ...a)
    if (held.stageRewind) this.stageRewind = (id, ...a) => this.of(id).stageRewind!(id, ...a)
    if (held.unstageRewind) this.unstageRewind = (id, ...a) => this.of(id).unstageRewind!(id, ...a)
    if (held.stopTask) this.stopTask = (id, ...a) => this.of(id).stopTask!(id, ...a)
    if (held.taskOutput) this.taskOutput = (id, ...a) => this.of(id).taskOutput!(id, ...a)
    if (held.injectHistory) this.injectHistory = (id, ...a) => this.of(id).injectHistory!(id, ...a)
    if (held.readContext) this.readContext = (id, ...a) => this.of(id).readContext!(id, ...a)
    if (held.readContextEstimates) {
      this.readContextEstimates = (id, ...a) => this.of(id).readContextEstimates!(id, ...a)
    }
    if (held.readLatestTurnReplies) {
      this.readLatestTurnReplies = (id) => this.of(id).readLatestTurnReplies!(id)
    }
  }

  get supportsCompact(): boolean | undefined {
    return this.held.supportsCompact
  }

  get isClosed(): boolean {
    return this.closedFlag || this.held.isClosed
  }

  get hiddenSessions(): boolean {
    return this.held.hiddenSessions
  }

  get unpromptedSessions(): boolean {
    return this.held.unpromptedSessions
  }

  get allowsOwnTools(): boolean | undefined {
    return this.held.allowsOwnTools
  }

  close(): void {
    this.closedFlag = true
    this.openingAbort?.abort(new Error('Folder connection is closed'))
    this.openingConn?.close()
    this.open?.close()
    this.held.close()
  }

  initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    this.appVersion = appVersion
    return this.held.initialize(appVersion, signal)
  }

  authenticate(methodId: string, client?: SignInClient): Promise<void> {
    return this.held.authenticate(methodId, client)
  }

  logout(): Promise<void> {
    return this.held.logout()
  }

  /** The connection for a session attached with `options`: the second once the folder may load. */
  private async connectionFor(options: SessionOptions | undefined): Promise<C> {
    // Sarto's own hidden sessions never get a folder's own config.
    if (!options?.projectTrusted || options.hidden) return this.held
    if (this.closedFlag || this.held.isClosed) {
      throw new Error('Folder connection is closed')
    }
    if (this.open && !this.open.isClosed) return this.open
    this.opening ??= (async () => {
      const open = this.options.make(false)
      const controller = new AbortController()
      this.openingConn = open
      this.openingAbort = controller
      const timeoutMs = this.options.initializeMs ?? DEFAULT_INITIALIZE_MS
      const timer = setTimeout(() => {
        controller.abort(new Error('Timed out initializing trusted folder connection'))
        open.close()
      }, timeoutMs)
      timer.unref?.()
      const aborted = new Promise<never>((_, reject) => {
        const onAbort = (): void => {
          reject(
            controller.signal.reason instanceof Error
              ? controller.signal.reason
              : new Error('Folder connection initialization aborted'),
          )
        }
        if (controller.signal.aborted) onAbort()
        else controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      aborted.catch(() => {})
      try {
        await Promise.race([open.initialize(this.appVersion, controller.signal), aborted])
        if (this.closedFlag || this.held.isClosed) {
          throw new Error('Folder connection is closed')
        }
      } catch (error) {
        open.close()
        throw error
      } finally {
        clearTimeout(timer)
        if (this.openingConn === open) this.openingConn = null
        if (this.openingAbort === controller) this.openingAbort = null
      }
      for (const [id, target] of this.targets) open.register(id, target)
      // Its sessions end with it, as they do when the first one stops.
      void open.closed.then(() => {
        if (this.open === open) this.close()
      })
      this.open = open
      return open
    })().finally(() => {
      this.opening = null
    })
    return this.opening
  }

  protected of(sessionId: string): C {
    const known = this.on.get(sessionId)
    if (known) return known
    const open = this.open
    if (open && this.options.has?.(open, sessionId)) return open
    if (open) {
      const root = open.rootOf(sessionId)
      if (root !== sessionId && this.on.get(root) === open) return open
    }
    return this.held
  }

  private async attachOn(
    sessionId: string,
    connection: C,
    attach: () => Promise<SessionSetup>,
  ): Promise<SessionSetup> {
    const other = connection === this.held ? this.open : this.held
    // The other one lets go of it first, so the two never run one session at once.
    if (other && (this.on.get(sessionId) === other || this.options.has?.(other, sessionId))) {
      this.on.delete(sessionId)
      await other.closeSession(sessionId).catch(() => {})
    }
    const setup = await attach()
    this.on.set(sessionId, connection)
    return setup
  }

  async newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession> {
    const connection = await this.connectionFor(options)
    const opened = await connection.newSession(cwd, options)
    this.on.set(opened.sessionId, connection)
    return opened
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    const connection = await this.connectionFor(options)
    return this.attachOn(sessionId, connection, () =>
      connection.loadSession(sessionId, cwd, options),
    )
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    const connection = await this.connectionFor(options)
    return this.attachOn(sessionId, connection, () =>
      connection.resumeSession(sessionId, cwd, options),
    )
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const connection = await this.connectionFor(options)
    const opened = await connection.forkSession(sessionId, cwd, options, point)
    this.on.set(opened.sessionId, connection)
    return opened
  }

  async closeSession(sessionId: string): Promise<void> {
    const connection = this.of(sessionId)
    this.on.delete(sessionId)
    return connection.closeSession(sessionId)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const connection = this.of(sessionId)
    this.on.delete(sessionId)
    return connection.deleteSession(sessionId)
  }

  removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    return this.of(sessionId).removeHidden(sessionId, log)
  }

  listSessions(
    cwd: string,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return this.held.listSessions(cwd, cursor)
  }

  // A target goes to both, since a session resumed on the second registers first.
  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.held.register(sessionId, target)
    this.open?.register(sessionId, target)
  }

  unregister(sessionId: string, target?: SessionTarget): void {
    if (!target || this.targets.get(sessionId) === target) this.targets.delete(sessionId)
    this.held.unregister(sessionId, target)
    this.open?.unregister(sessionId, target)
  }

  reopen(sessionId: string): void {
    this.held.reopen(sessionId)
    this.open?.reopen(sessionId)
  }

  rootOf(id: string): string {
    return this.of(id).rootOf(id)
  }

  prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    heard?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    return this.of(sessionId).prompt(sessionId, prompt, heard, options)
  }

  collect(sessionId: string, text: string): Promise<string[]> {
    return this.of(sessionId).collect(sessionId, text)
  }

  steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    return this.of(sessionId).steer(sessionId, prompt, options)
  }

  cancel(sessionId: string): Promise<void> {
    return this.of(sessionId).cancel(sessionId)
  }

  setMode(sessionId: string, modeId: string): Promise<void> {
    return this.of(sessionId).setMode(sessionId, modeId)
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.of(sessionId).setConfigOption(sessionId, optionId, value)
  }
}
