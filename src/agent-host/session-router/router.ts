// A small ACP router for an adapter that keeps one live session per process: it speaks ACP on its
// stdio and runs one adapter process per session, so an adapter only ever holds the session its own
// process has. The control requests go to one more process, which starts when one comes and ends
// once none came for a while, so no adapter sits idle beside the sessions'.
//
// Run as `<node> <router> <node> <adapter entry>`: the words after the router are the command line
// of every child. With `--folder-per-session` first, each session's child starts in the folder the
// session names, for a program that works in the folder it started in whatever the session says.
// With `--session-flag=<flag>`, a session the host asks for starts with `<flag>` added, once the
// program's `--help` lists it, as agy's own full access does. A load or resume that names a parent
// session goes to the parent's process, where the program runs its sub-agents. It imports Node's
// built-ins only, so its bundle is one file.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { writeSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'

type JsonRpcId = string | number
interface RpcError {
  code: number
  message: string
  data?: unknown
}
interface RpcMessage {
  jsonrpc?: string
  id?: JsonRpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: RpcError
}

/** A failure the host words in the user's language by the `data.reason` it carries. */
class RouterError extends Error {
  readonly data: { reason: string; folder?: string }

  constructor(message: string, data: { reason: string; folder?: string }) {
    super(message)
    this.data = data
  }
}

function failureOf(error: unknown): RpcError {
  return {
    code: INTERNAL_ERROR,
    message: (error as Error).message,
    ...(error instanceof RouterError ? { data: error.data } : {}),
  }
}

interface Deferred {
  resolve(message: RpcMessage): void
  reject(error: Error): void
}

/** A child adapter process, its stdio lines and the requests waiting for its answers. */
class Child {
  /** Set before the router ends it, so its exit is not a crash. */
  ending = false
  exited = false
  /** Whether the router took its exit into account, so a later event is ignored. */
  gone = false
  /** Settles once the child's stderr has all been passed on to `process.stderr`. */
  stderrDone: Promise<void> = Promise.resolve()
  /** The child's requests the host has not answered yet, such as a sign-in's. */
  hostAsks = 0
  /** Kills an ending child that does not exit on its own. */
  killTimer: ReturnType<typeof setTimeout> | null = null
  killing: Promise<void> | null = null
  readonly outgoing = new Map<JsonRpcId, Deferred>()
  readonly proc: ChildProcess

  constructor(proc: ChildProcess) {
    this.proc = proc
  }
}

/** The JSON-RPC code for a request that names a session the router has no child for. */
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603

/** How long a released session's child may take to exit before the router kills it. */
const CLOSE_KILL_MS = 5_000
/** How long an import's or a delete's child may take to exit before the router kills it. */
const REPLACE_KILL_MS = 2_000
/** How long the router waits for its children once its own input ends. */
const STOP_MS = 1_500
/** How long the control child stays once its last control request settled. */
const CONTROL_IDLE_MS = 10_000
/** How long the program's `--help` may take, and how much of it is read. */
const HELP_MS = 10_000
const HELP_CHARS = 256 * 1024

// cmd.exe quoting for a `.cmd` or `.bat` child, which Node.js refuses to spawn without a shell.
const CMD_UNSAFE = /[\s&|<>()^"%!,;=]/

function quoteCmd(arg: string): string {
  return arg !== '' && !CMD_UNSAFE.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`
}

/** The flag that starts each session's child in the session's folder. */
const FOLDER_PER_SESSION = '--folder-per-session'
/** The router's flag naming the flag a session's child may start with. */
const SESSION_FLAG = '--session-flag='
/** The router's flag setting `CONTROL_IDLE_MS` in milliseconds, for tests. */
const CONTROL_IDLE_FLAG = '--control-idle-ms='
// Where `initialize`'s answer names the session flag the program lists, and where `session/new`,
// `session/load` and `session/resume` ask for it, as `SESSION_FLAG_META` in the host's connection.
const SESSION_FLAG_META = 'dev.sarto/session-flag'
// Where `session/load` and `session/resume` name the session whose process runs the one they open,
// as `PARENT_SESSION_META` in the host's agy sub-agents.
const PARENT_SESSION_META = 'dev.sarto/parent-session'

/** Takes the ask for the session flag out of a request: the request to pass on, and the ask. */
function takeFlag(params: unknown): { params: unknown; flagged: boolean } {
  if (typeof params !== 'object' || params === null) return { params, flagged: false }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(SESSION_FLAG_META in meta)) {
    return { params, flagged: false }
  }
  const { [SESSION_FLAG_META]: asked, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, flagged: asked === true }
}

/** Takes the parent session out of a request: the request to pass on, and the parent, or null. */
function takeParent(params: unknown): { params: unknown; parent: string | null } {
  if (typeof params !== 'object' || params === null) return { params, parent: null }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(PARENT_SESSION_META in meta)) {
    return { params, parent: null }
  }
  const { [PARENT_SESSION_META]: parent, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, parent: typeof parent === 'string' && parent !== '' ? parent : null }
}

/** Whether a program's help lists `flag` as a word of its own. */
function listsFlag(help: string, flag: string): boolean {
  return help.split(/[\s,=]+/).includes(flag)
}

/** The absolute folder a `session/new`, `session/load` or `session/resume` names, or null. */
function folderOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const cwd = (params as { cwd?: unknown }).cwd
  return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null
}

async function isFolder(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isDirectory()
  } catch {
    return false
  }
}

/** The `sessionId` a message names, or null. */
function sessionIdOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const id = (params as { sessionId?: unknown }).sessionId
  return typeof id === 'string' ? id : null
}

/** Adds `sessionCapabilities.close`, which the router provides over pi-acp's single sessions. */
function withClose(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  const response = result as Record<string, unknown>
  const capabilities =
    typeof response.agentCapabilities === 'object' && response.agentCapabilities !== null
      ? (response.agentCapabilities as Record<string, unknown>)
      : {}
  const sessions =
    typeof capabilities.sessionCapabilities === 'object' &&
    capabilities.sessionCapabilities !== null
      ? (capabilities.sessionCapabilities as Record<string, unknown>)
      : {}
  capabilities.sessionCapabilities = { ...sessions, close: sessions.close ?? {} }
  response.agentCapabilities = capabilities
  return response
}

/** Names the session flag in `initialize`'s answer, for a host that may ask for it. */
function withFlag(result: unknown, flag: string | null): unknown {
  if (flag === null || typeof result !== 'object' || result === null) return result
  const response = result as Record<string, unknown>
  const meta =
    typeof response._meta === 'object' && response._meta !== null
      ? (response._meta as Record<string, unknown>)
      : {}
  response._meta = { ...meta, [SESSION_FLAG_META]: flag }
  return response
}

function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (check()) {
      resolve(true)
      return
    }
    const started = Date.now()
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer)
        resolve(true)
      } else if (Date.now() - started >= ms) {
        clearInterval(timer)
        resolve(false)
      }
    }, 10)
    timer.unref?.()
  })
}

export class SessionRouter {
  private readonly childCommand: string
  private readonly childArgs: string[]
  private readonly folderPerSession: boolean
  /** The flag a session's child may start with, once the program's help lists it. */
  private readonly sessionFlag: string | null
  private listed: Promise<boolean> | null = null
  private readonly children = new Set<Child>()
  /** Each live session's child, by the session id it opened. */
  private readonly sessions = new Map<string, Child>()
  /** Sessions that run in another session's child, such as its sub-agents, by their id. */
  private readonly guests = new Map<string, Child>()
  /** The requests the router made to the host for its children, by the id it gave them. */
  private readonly hostRequests = new Map<JsonRpcId, { child: Child; deferred: Deferred }>()
  /** The child for requests that name no session; it starts on demand and ends when idle. */
  private control: Child | null = null
  /** A control child starting and initializing, which concurrent requests share. */
  private controlStarting: Promise<Child> | null = null
  /** Control requests in flight, which keep the control child. */
  private controlActive = 0
  private controlIdleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly controlIdleMs: number
  private initializeParams: unknown = null
  private nextId = 1
  private readonly activeKills = new Set<Promise<void>>()
  private stopping = false
  private stopTimedOut = false
  private stopped = false

  constructor(
    command: string,
    args: string[],
    options: {
      folderPerSession?: boolean
      sessionFlag?: string | null
      controlIdleMs?: number
    } = {},
  ) {
    this.childCommand = command
    this.childArgs = args
    this.folderPerSession = options.folderPerSession ?? false
    this.sessionFlag = options.sessionFlag ?? null
    this.controlIdleMs = options.controlIdleMs ?? CONTROL_IDLE_MS
  }

  start(): void {
    const input = createInterface({ input: process.stdin })
    input.on('line', (line) => this.receiveHost(line))
    input.on('close', () => this.stop())
  }

  // The host's messages.

  private receiveHost(line: string): void {
    const message = parse(line)
    if (!message) return
    if (message.method !== undefined) {
      if (message.id !== undefined)
        void this.hostRequest(message.id, message.method, message.params)
      else this.hostNotification(message.method, message.params)
    } else if (message.id !== undefined) {
      this.hostResponse(message)
    }
  }

  private async hostRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      if (method === 'initialize') return await this.initialize(id, params)
      if (method === 'session/new') return await this.newSession(id, params)
      if (method === 'session/load' || method === 'session/resume') {
        return await this.loadSession(id, method, params)
      }
      if (method === 'session/close') return this.closeSession(id, params)
      if (method === 'session/delete') return await this.deleteSession(id, params)
      const sessionId = sessionIdOf(params)
      if (sessionId !== null) {
        const child = this.childOf(sessionId)
        if (!child) {
          return this.sendError(id, {
            code: INVALID_PARAMS,
            message: `Unknown session ${sessionId}`,
          })
        }
        const answer = await this.request(child, method, params)
        return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
      }
      const answer = await this.requestControl(method, params)
      return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  // The control child.

  private async initialize(id: JsonRpcId, params: unknown): Promise<void> {
    this.controlActive += 1
    this.clearControlIdle()
    try {
      if (this.controlStarting) await this.controlStarting.catch(() => {})
      if (!this.isLive(this.control)) this.control = this.spawnChild()
      const [answer, listed] = await Promise.all([
        this.request(this.control, 'initialize', params),
        this.flagListed(),
      ])
      if (answer.error) return this.sendError(id, answer.error)
      this.initializeParams = params
      return this.sendResult(
        id,
        withFlag(withClose(answer.result), listed ? this.sessionFlag : null),
      )
    } finally {
      this.controlActive -= 1
      this.scheduleControlIdle()
    }
  }

  private async requestControl(method: string, params: unknown): Promise<RpcMessage> {
    this.controlActive += 1
    this.clearControlIdle()
    try {
      return await this.request(await this.ensureControl(), method, params)
    } finally {
      this.controlActive -= 1
      this.scheduleControlIdle()
    }
  }

  private isLive(child: Child | null): child is Child {
    return child !== null && !child.ending && !child.gone
  }

  /** The live control child, or a new one initialized as the host initialized the first. */
  private ensureControl(): Promise<Child> {
    if (this.isLive(this.control)) return Promise.resolve(this.control)
    if (this.controlStarting) return this.controlStarting
    const params = this.initializeParams
    if (params === null) return Promise.reject(new Error('The router is not initialized'))
    const starting = (async (): Promise<Child> => {
      const child = this.spawnChild()
      try {
        const answer = await this.request(child, 'initialize', params)
        if (answer.error) throw new Error(answer.error.message)
        if (this.stopping || !this.isLive(child)) throw new Error('The router is stopping')
        this.control = child
        return child
      } catch (error) {
        if (this.isLive(child)) this.retireChild(child)
        throw error
      }
    })().finally(() => {
      if (this.controlStarting === starting) this.controlStarting = null
    })
    this.controlStarting = starting
    return starting
  }

  private clearControlIdle(): void {
    if (!this.controlIdleTimer) return
    clearTimeout(this.controlIdleTimer)
    this.controlIdleTimer = null
  }

  /** Whether the control child has nothing in flight, so it may end. */
  private controlIdle(control: Child): boolean {
    return (
      this.controlActive === 0 &&
      this.controlStarting === null &&
      control.outgoing.size === 0 &&
      control.hostAsks === 0
    )
  }

  private scheduleControlIdle(): void {
    this.clearControlIdle()
    const control = this.control
    if (this.stopping || !this.isLive(control) || !this.controlIdle(control)) return
    this.controlIdleTimer = setTimeout(() => {
      this.controlIdleTimer = null
      if (this.control !== control || !this.isLive(control) || !this.controlIdle(control)) return
      this.control = null
      this.retireChild(control)
    }, this.controlIdleMs)
    this.controlIdleTimer.unref?.()
  }

  private hostNotification(method: string, params: unknown): void {
    const sessionId = sessionIdOf(params)
    if (sessionId !== null) {
      const child = this.childOf(sessionId)
      // A notification for a session without a child is dropped.
      if (child) this.send(child, { jsonrpc: '2.0', method, params })
      return
    }
    // With no control child, one that is starting gets it; with none at all, it is dropped.
    if (this.isLive(this.control)) {
      this.send(this.control, { jsonrpc: '2.0', method, params })
      this.scheduleControlIdle()
    } else if (this.controlStarting) {
      void this.controlStarting
        .then((control) => {
          if (!this.isLive(control)) return
          this.send(control, { jsonrpc: '2.0', method, params })
          this.scheduleControlIdle()
        })
        .catch(() => {})
    }
  }

  private hostResponse(message: RpcMessage): void {
    const entry = this.hostRequests.get(message.id!)
    if (!entry) return
    this.hostRequests.delete(message.id!)
    entry.child.hostAsks = Math.max(0, entry.child.hostAsks - 1)
    entry.deferred.resolve(message)
    if (entry.child === this.control) this.scheduleControlIdle()
  }

  // Sessions.

  /** The child a session runs in: its own, or the one of the session it was loaded under. */
  private childOf(sessionId: string): Child | undefined {
    return this.sessions.get(sessionId) ?? this.guests.get(sessionId)
  }

  /** Forgets the sessions that ran in `child`, which went or is going. */
  private dropGuests(child: Child): void {
    for (const [id, host] of this.guests) if (host === child) this.guests.delete(id)
  }

  private async newSession(id: JsonRpcId, params: unknown): Promise<void> {
    let child: Child | null = null
    try {
      const flag = takeFlag(params)
      child = await this.startSessionChild(params, await this.flagFor(flag.flagged))
      const answer = await this.request(child, 'session/new', flag.params)
      if (answer.error) {
        this.retireChild(child)
        return this.sendError(id, answer.error)
      }
      const sessionId = (answer.result as { sessionId?: unknown } | null)?.sessionId
      if (typeof sessionId !== 'string') {
        this.retireChild(child)
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'session/new answered with no session id',
        })
      }
      this.sessions.set(sessionId, child)
      this.sendResult(id, answer.result)
    } catch (error) {
      if (child) this.retireChild(child)
      this.sendError(id, failureOf(error))
    }
  }

  private async loadSession(
    id: JsonRpcId,
    method: 'session/load' | 'session/resume',
    params: unknown,
  ): Promise<void> {
    const sessionId = sessionIdOf(params)
    if (sessionId === null) {
      return this.sendError(id, {
        code: INVALID_PARAMS,
        message: `${method} names no session`,
      })
    }
    const parented = takeParent(params)
    if (parented.parent !== null) {
      return this.loadGuest(id, method, sessionId, parented.parent, parented.params)
    }
    let child: Child | null = null
    try {
      const flag = takeFlag(params)
      // Refused before the session's process ends, so a refusal leaves the session as it was.
      const extra = await this.flagFor(flag.flagged)
      this.guests.delete(sessionId)
      const existing = this.sessions.get(sessionId)
      if (existing) {
        this.sessions.delete(sessionId)
        this.dropGuests(existing)
        await this.endChildAndWait(existing, REPLACE_KILL_MS)
      }
      child = await this.startSessionChild(params, extra)
      const answer = await this.request(child, method, flag.params)
      if (answer.error) {
        this.retireChild(child)
        return this.sendError(id, answer.error)
      }
      this.sessions.set(sessionId, child)
      this.sendResult(id, answer.result)
    } catch (error) {
      if (child) this.retireChild(child)
      this.sendError(id, failureOf(error))
    }
  }

  /**
   * Opens a session in the child of `parent`, which runs it, such as a sub-agent the parent's
   * program started: no process starts or ends for it, and its messages go through that child.
   */
  private async loadGuest(
    id: JsonRpcId,
    method: 'session/load' | 'session/resume',
    sessionId: string,
    parent: string,
    params: unknown,
  ): Promise<void> {
    const host = this.childOf(parent)
    if (!host || this.sessions.has(sessionId)) {
      return this.sendError(id, {
        code: INVALID_PARAMS,
        message: host ? `${sessionId} has a process of its own` : `Unknown session ${parent}`,
      })
    }
    try {
      const answer = await this.request(host, method, params)
      if (answer.error) return this.sendError(id, answer.error)
      if (!host.gone) this.guests.set(sessionId, host)
      this.sendResult(id, answer.result)
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  private closeSession(id: JsonRpcId, params: unknown): void {
    const sessionId = sessionIdOf(params)
    // A session in another's process is only forgotten: ending the process would end its host.
    if (sessionId !== null && this.guests.delete(sessionId)) return this.sendResult(id, {})
    const child = sessionId === null ? undefined : this.sessions.get(sessionId)
    if (sessionId !== null && child) {
      this.sessions.delete(sessionId)
      this.dropGuests(child)
      // Its stdin closes, so pi-acp exits; a child that does not is killed after the limit.
      this.retireChild(child)
    }
    this.sendResult(id, {})
  }

  private async deleteSession(id: JsonRpcId, params: unknown): Promise<void> {
    const sessionId = sessionIdOf(params)
    const child = sessionId === null ? undefined : this.sessions.get(sessionId)
    if (sessionId !== null) this.guests.delete(sessionId)
    try {
      if (sessionId !== null && child) {
        this.sessions.delete(sessionId)
        this.dropGuests(child)
        // Wait for it to exit, so nothing writes the session again before the delete.
        await this.endChildAndWait(child, REPLACE_KILL_MS)
      }
      const answer = await this.requestControl('session/delete', params)
      return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  /** The session flag, as the words a child that asked for it adds; it throws when not listed. */
  private async flagFor(flagged: boolean): Promise<string[]> {
    if (!flagged) return []
    if (this.sessionFlag === null || !(await this.flagListed())) {
      throw new RouterError('The agent has no session flag to start with', {
        reason: 'no_session_flag',
      })
    }
    return [this.sessionFlag]
  }

  /** Checks whether `--help` lists the session flag; transient timeouts/errors are not cached. */
  private flagListed(): Promise<boolean> {
    const flag = this.sessionFlag
    if (flag === null) return Promise.resolve(false)
    if (this.listed) return this.listed
    const check = new Promise<boolean>((resolve) => {
      const { command, args } = this.spawnWords(this.childCommand, [...this.childArgs, '--help'])
      let help = ''
      let timedOut = false
      let proc: ChildProcess
      try {
        proc = spawn(command, args, {
          env: this.childEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: this.childShell,
          windowsHide: true,
        })
      } catch {
        if (this.listed === check) this.listed = null
        resolve(false)
        return
      }
      const read = (data: Buffer) => {
        if (help.length < HELP_CHARS) help += data.toString()
      }
      proc.stdout?.on('data', read)
      proc.stderr?.on('data', read)
      const timer = setTimeout(() => {
        timedOut = true
        proc.kill()
      }, HELP_MS)
      proc.on('error', () => {
        clearTimeout(timer)
        if (this.listed === check) this.listed = null
        resolve(false)
      })
      proc.on('close', (code) => {
        clearTimeout(timer)
        const found = listsFlag(help, flag)
        // Drop cache on timeout or abnormal exit so one slow probe does not permanently disable Full access.
        if (!found && (timedOut || code === null)) {
          if (this.listed === check) this.listed = null
        }
        resolve(found)
      })
    })
    this.listed = check
    return check
  }

  /**
   * A child for a session, initialized with the parameters the host gave the control child, with
   * `extra` added to its arguments, and started in the session's folder when the router was asked.
   */
  private async startSessionChild(params: unknown, extra: string[] = []): Promise<Child> {
    if (this.initializeParams === null) throw new Error('The router is not initialized')
    let cwd: string | undefined
    if (this.folderPerSession) {
      const folder = folderOf(params)
      // A missing folder fails the request; spawning in it would end every session as a crash.
      if (folder === null || !(await isFolder(folder))) {
        throw new RouterError(`The session's folder ${folder ?? '(none)'} does not exist`, {
          reason: 'folder_missing',
          ...(folder === null ? {} : { folder }),
        })
      }
      cwd = folder
    }
    const child = this.spawnChild(cwd, extra)
    const answer = await this.request(child, 'initialize', this.initializeParams)
    if (answer.error) {
      this.retireChild(child)
      throw new Error(answer.error.message)
    }
    return child
  }

  // Child processes.

  /** A child's environment: the router's, without what must reach no child. */
  private childEnv(): NodeJS.ProcessEnv {
    const base = { ...process.env }
    // The runtime the router runs on may be Electron as Node.js; a program of another kind must
    // not pass that on to the commands it runs.
    if (path.resolve(this.childCommand) !== path.resolve(process.execPath)) {
      delete base.ELECTRON_RUN_AS_NODE
    }
    return base
  }

  private spawnChild(cwd = process.cwd(), extra: string[] = []): Child {
    const { command, args } = this.spawnWords(this.childCommand, [...this.childArgs, ...extra])
    const proc = spawn(command, args, {
      cwd,
      env: this.childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: this.childShell,
      windowsHide: true,
    })
    const child = new Child(proc)
    this.children.add(child)
    if (proc.stdout) {
      const lines = createInterface({ input: proc.stdout })
      lines.on('line', (line) => this.receiveChild(child, line))
    }
    if (proc.stderr) {
      const errors = createInterface({ input: proc.stderr })
      errors.on('line', (line) => process.stderr.write(`${line}\n`))
      child.stderrDone = new Promise<void>((resolve) => {
        errors.once('close', resolve)
        proc.stderr?.once('error', resolve)
      })
    }
    proc.stdin?.on('error', () => {})
    proc.on('exit', (code, signal) => this.childGone(child, code, signal))
    proc.on('error', (error) => {
      process.stderr.write(`session-router: ${error.message}\n`)
      this.childGone(child, null, null)
    })
    return child
  }

  private get childShell(): boolean {
    return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(this.childCommand)
  }

  /** The command and arguments to spawn: a `.cmd` or `.bat` goes through cmd.exe as one line. */
  private spawnWords(command: string, args: string[]): { command: string; args: string[] } {
    if (!this.childShell) return { command, args }
    return { command: [command, ...args].map(quoteCmd).join(' '), args: [] }
  }

  private receiveChild(child: Child, line: string): void {
    const message = parse(line)
    if (!message) return
    if (message.method !== undefined) {
      if (message.id !== undefined)
        this.forwardChildRequest(child, message.id, message.method, message.params)
      // Notifications pass as they are.
      else this.sendHost({ jsonrpc: '2.0', method: message.method, params: message.params })
      return
    }
    if (message.id === undefined) return
    const deferred = child.outgoing.get(message.id)
    if (!deferred) return
    child.outgoing.delete(message.id)
    deferred.resolve(message)
  }

  /** A request a child makes, such as a permission request, with an id the router owns. */
  private forwardChildRequest(
    child: Child,
    childId: JsonRpcId,
    method: string,
    params: unknown,
  ): void {
    const id = this.nextId++
    child.hostAsks += 1
    if (child === this.control) this.clearControlIdle()
    this.hostRequests.set(id, {
      child,
      deferred: {
        resolve: (answer) =>
          this.send(child, {
            jsonrpc: '2.0',
            id: childId,
            ...(answer.error ? { error: answer.error } : { result: answer.result }),
          }),
        reject: () => {},
      },
    })
    this.sendHost({ jsonrpc: '2.0', id, method, params })
  }

  private request(child: Child, method: string, params: unknown): Promise<RpcMessage> {
    const id = this.nextId++
    return new Promise<RpcMessage>((resolve, reject) => {
      child.outgoing.set(id, { resolve, reject })
      this.send(child, { jsonrpc: '2.0', id, method, params })
    })
  }

  private send(child: Child, message: RpcMessage): void {
    const input = child.proc.stdin
    if (!input || input.destroyed) return
    try {
      input.write(`${JSON.stringify(message)}\n`)
    } catch {
      // A write to an exited child fails with EPIPE; its exit is what reports it.
    }
  }

  private sendHost(message: RpcMessage): void {
    if (this.stopped) return
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`)
    } catch {
      // The host ended its input; the stop below takes over.
    }
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.sendHost({ jsonrpc: '2.0', id, result: result ?? {} })
  }

  private sendError(id: JsonRpcId, error: RpcError): void {
    this.sendHost({ jsonrpc: '2.0', id, error })
  }

  /** Ends a child without waiting: its stdin closes, and it may be killed after a limit. */
  private endChild(child: Child): void {
    child.ending = true
    child.proc.stdin?.end()
  }

  /** Ends a child without waiting, and kills it if it has not exited after `CLOSE_KILL_MS`. */
  private retireChild(child: Child): void {
    this.endChild(child)
    if (child.exited || child.killTimer) return
    child.killTimer = setTimeout(() => {
      child.killTimer = null
      void this.killChild(child)
    }, CLOSE_KILL_MS)
    child.killTimer.unref?.()
  }

  private async endChildAndWait(child: Child, ms: number): Promise<void> {
    this.endChild(child)
    if (await waitFor(() => child.exited, ms)) return
    await this.killChild(child)
    await waitFor(() => child.exited, REPLACE_KILL_MS)
  }

  private killChild(child: Child): Promise<void> {
    if (child.killing) return child.killing
    if (child.exited || !child.proc.pid) return Promise.resolve()
    const pid = child.proc.pid
    const run = (
      process.platform === 'win32'
        ? new Promise<void>((resolve) => {
            let settled = false
            const done = (): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              resolve()
            }
            const timer = setTimeout(done, 1_500)
            timer.unref?.()
            try {
              const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
                stdio: 'ignore',
                windowsHide: true,
              })
              killer.once('close', done)
              killer.once('error', done)
            } catch {
              done()
            }
          })
        : killPosixTree(pid, () => child.exited)
    ).finally(() => {
      this.activeKills.delete(run)
    })
    child.killing = run
    this.activeKills.add(run)
    return run
  }

  /**
   * A child exited. An ending one is the router's own doing; any other means the adapter crashed,
   * so the router ends the rest and exits with the child's non-zero code, or 1, which the host
   * takes as a crash.
   */
  private childGone(
    child: Child,
    code: number | null = null,
    signal: NodeJS.Signals | null = null,
  ): void {
    if (child.gone) return
    child.gone = true
    child.exited = true
    if (child.killTimer) {
      clearTimeout(child.killTimer)
      child.killTimer = null
    }
    this.children.delete(child)
    this.dropGuests(child)
    for (const [id, entry] of this.hostRequests) {
      if (entry.child === child) this.hostRequests.delete(id)
    }
    child.hostAsks = 0
    for (const deferred of child.outgoing.values()) {
      deferred.reject(new Error('The agent process exited'))
    }
    child.outgoing.clear()
    if (child === this.control) {
      this.control = null
      this.clearControlIdle()
    }
    if (child.ending) {
      if (this.stopping && !this.stopTimedOut && this.children.size === 0) {
        if (this.activeKills.size === 0) {
          this.finish(0)
        } else {
          void Promise.all([...this.activeKills]).finally(() => {
            if (!this.stopTimedOut && this.children.size === 0) this.finish(0)
          })
        }
      }
      return
    }
    const siblingKills: Promise<void>[] = []
    for (const other of this.children) {
      other.ending = true
      siblingKills.push(this.killChild(other))
    }
    const exitCode = code !== null && code > 0 && code <= 255 ? code : 1
    // The crashed child's last stderr lines say why; the host reads them once they are through.
    const stderrFlushed = Promise.race([
      child.stderrDone,
      new Promise<void>((resolve) => setTimeout(resolve, 50).unref?.()),
    ])
    void Promise.all([stderrFlushed, ...siblingKills, ...this.activeKills]).finally(() => {
      if (signal) {
        try {
          writeSync(2, `session-router: process stopped by ${signal}\n`)
        } catch {
          // stderr may already be closed when the parent is tearing down.
        }
      }
      this.finish(exitCode)
    })
  }

  /** Its own input ended: every child goes, and the router exits once they have or after the limit. */
  private stop(): void {
    if (this.stopping) return
    this.stopping = true
    this.clearControlIdle()
    if (this.children.size === 0) {
      if (this.activeKills.size === 0) {
        this.finish(0)
      } else {
        void Promise.all([...this.activeKills]).finally(() => this.finish(0))
      }
      return
    }
    for (const child of this.children) this.endChild(child)
    const timer = setTimeout(() => {
      this.stopTimedOut = true
      const kills = [...[...this.children].map((c) => this.killChild(c)), ...this.activeKills]
      void Promise.all(kills).finally(() => this.finish(0))
    }, STOP_MS)
    timer.unref?.()
  }

  private finish(code: number): void {
    if (this.stopped) return
    this.stopped = true
    process.exit(code)
  }
}

/** Kills `rootPid` and any live POSIX descendants without changing process groups. */
async function killPosixTree(
  rootPid: number,
  rootExited: () => boolean = () => false,
): Promise<void> {
  if (rootExited()) return
  const descendants: number[] = []
  try {
    const runPs = (cmd: string): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        execFile(
          cmd,
          ['-A', '-o', 'pid=,ppid='],
          { encoding: 'utf8', timeout: 1_500 },
          (err, out) => (err ? reject(err) : resolve(out)),
        )
      })
    let out: string
    try {
      out = await runPs('/bin/ps')
    } catch {
      out = await runPs('ps')
    }
    const byParent = new Map<number, number[]>()
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1) continue
      const list = byParent.get(ppid)
      if (list) list.push(pid)
      else byParent.set(ppid, [pid])
    }
    const queue = [rootPid]
    const seen = new Set<number>([rootPid, process.pid])
    while (queue.length > 0) {
      const parent = queue.shift()!
      for (const childPid of byParent.get(parent) ?? []) {
        if (seen.has(childPid)) continue
        seen.add(childPid)
        descendants.push(childPid)
        queue.push(childPid)
      }
    }
  } catch {
    // Fall back to killing the direct child when `ps` is unavailable or times out.
  }
  const targets = rootExited() ? descendants : [rootPid, ...descendants]
  for (const pid of targets) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited or not permitted.
    }
  }
  // Give the kernel a short window to reap the killed direct child before the router exits.
  if (!rootExited()) {
    await waitFor(rootExited, 250)
  }
}

function parse(line: string): RpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null ? (parsed as RpcMessage) : null
  } catch {
    return null
  }
}

// The host starts this file as
// `<node> <router> [--folder-per-session] [--session-flag=<flag>] [--control-idle-ms=<ms>]
// <command> <args>`; it is never imported.
const words = process.argv.slice(2)
let folderPerSession = false
let sessionFlag: string | null = null
let controlIdleMs: number | undefined
let badIdle = false
for (;;) {
  if (words[0] === FOLDER_PER_SESSION) folderPerSession = true
  else if (words[0]?.startsWith(SESSION_FLAG)) sessionFlag = words[0].slice(SESSION_FLAG.length)
  else if (words[0]?.startsWith(CONTROL_IDLE_FLAG)) {
    const raw = words[0].slice(CONTROL_IDLE_FLAG.length)
    // setTimeout takes at most a signed 32-bit delay.
    if (/^\d{1,10}$/.test(raw) && Number(raw) <= 2_147_483_647) controlIdleMs = Number(raw)
    else badIdle = true
  } else break
  words.shift()
}
const command = words[0]
if (!command || sessionFlag === '' || badIdle) {
  const why = !command
    ? 'no agent command line'
    : badIdle
      ? 'an invalid control idle time'
      : 'an empty session flag'
  process.stderr.write(`session-router: ${why}\n`)
  process.exit(1)
}
new SessionRouter(command, words.slice(1), {
  folderPerSession,
  sessionFlag,
  ...(controlIdleMs !== undefined ? { controlIdleMs } : {}),
}).start()
