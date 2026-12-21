// The desktop app's Sarto account: signing in through the system browser with a loopback redirect
// and PKCE (RFC 8252), refreshing tokens when needed, and signing out. Main alone holds the tokens:
// the access token only in memory, the refresh token as `store.ts` keeps it.

import type { AccountStatus, SignedOutReason, SignInFailure } from '@shared/account'
import type { Locale } from '@shared/locale'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { listenLoopback, type Loopback, type LoopbackTexts } from './loopback'
import {
  AccountNetworkError,
  AccountServiceError,
  DESKTOP_CLIENT,
  DEVICE_LIMIT,
  isTransientRefreshError,
  newPkce,
  newState,
  REFRESH_FAILURE_COOLDOWN_MS,
  REFRESH_RETRY_WINDOW_MS,
  REFRESH_TIMEOUT_MS,
  retryRefresh,
  signedOutReason,
  signInFailure,
  type AccountApi,
  type ClientInfo,
  type Me,
  type TokenSet,
} from './service'
import {
  openToken,
  peekAccount,
  readAccount,
  removeAccount,
  sealToken,
  withAccountRefreshLock,
  writeAccount,
  type StoredAccount,
} from './store'

/** How long the browser has to come back before the loopback port closes. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000
/** Short backoff delays (ms) when retrying a failed atomic write of a rotated refresh token. */
const PERSIST_RETRY_DELAYS_MS: readonly number[] = [50, 150]
/** Escalating backoff delays (ms) for background retries when flushing an unpersisted rotated token. */
const PENDING_PERSIST_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 30_000, 60_000]
/** Default upper bound (ms) for waiting on local persistence during shutdown. */
export const DEFAULT_FLUSH_TIMEOUT_MS = 3_000
/** Maximum transient refresh failure cooldown (ms). */
const MAX_REFRESH_COOLDOWN_MS = 60_000

export interface AccountOptions {
  file: string
  api: AccountApi
  /** The OAuth client this sign-in belongs to, the desktop app's unless the daemon runs it. */
  client?: string
  cipher: IdentityCipher
  clientInfo: () => Promise<ClientInfo>
  locale: () => Locale
  openBrowser: (url: string) => Promise<void>
  bringToFront: () => void
  /** The picture at an avatar URL as a data: URL; null when it is none or did not load. */
  avatar: (url: string) => Promise<string | null>
  /** What the browser shows when the sign-in failed after it came back to Sarto. */
  failureText: () => string
  /** What the loopback port tells a browser that comes back wrong or too late; Sarto's otherwise. */
  loopbackTexts?: () => Partial<LoopbackTexts>
  /** Whether Sarto's services are on for this computer; while off, nothing here reaches them. */
  cloud: () => boolean
  changed: (status: AccountStatus) => void
  log: Logger
  timeoutMs?: number
  now?: () => number
  /** Retry delays (ms) for transient refresh failures; defaults to `REFRESH_RETRY_DELAYS_MS`. */
  refreshRetryDelaysMs?: readonly number[]
  /** Grace window (ms) for transient refresh retries; defaults to `REFRESH_RETRY_WINDOW_MS`. */
  refreshRetryWindowMs?: number
  /** Per-request refresh timeout (ms) used to bound `flush()`; defaults to `REFRESH_TIMEOUT_MS`. */
  refreshTimeoutMs?: number
  /** Optional `writeAccount` override for deterministic persistence-failure tests. */
  writeAccount?: (path: string, stored: StoredAccount) => Promise<void>
  /** Backoff delays (ms) when retrying a failed `writeAccount` during refresh rotation. */
  persistRetryDelaysMs?: readonly number[]
  /** Backoff delays (ms) for background retries when flushing an unpersisted rotated token. */
  pendingPersistRetryDelaysMs?: readonly number[]
}

/** The stored sign-in went while a request was out, as by Sign out. */
class SignedOut extends Error {}

/** Shutdown already started before a new refresh request was dispatched. */
class AccountStopped extends Error {}

/** The refresh token could not be decrypted, as in a data folder copied from another computer. */
class TokenUnreadable extends Error {}

/** System encryption (such as macOS Keychain) is temporarily locked/unavailable right now. */
class CipherUnavailable extends Error {}

interface PendingTokenPersist {
  generation: number
  accountId: string
  /** Plaintext rotated refresh token retained in memory until disk catches up or is superseded. */
  refreshToken: string
  /** True once `this.stored` holds the sealed form of `refreshToken`. */
  sealed: boolean
  retryAttempts: number
}

type DiskWriteCheck =
  | { kind: 'writable' }
  | { kind: 'already-persisted' }
  | { kind: 'external'; account: StoredAccount }
  | { kind: 'stale' }

/** A call that needs the Sarto account found the client signed out, or the service ended it. */
export class NotSignedIn extends Error {
  constructor() {
    super('Not signed in to a Sarto account')
    this.name = 'NotSignedIn'
  }
}

export class Account {
  private access: { token: string; expiresAt: number } | null = null
  private refreshing: { generation: number; promise: Promise<string> } | null = null
  private reloadPending: Promise<void> | null = null
  private reloading: Promise<void> | null = null
  private refreshBackoffAbort: AbortController | null = null
  private refreshStartedAt: number | null = null
  private refreshPhase: 'idle' | 'starting' | 'request' | 'persisting' = 'idle'
  private refreshAttemptStartedAt: number | null = null
  private lastPersistedToken: string | null = null
  private pendingPersist: PendingTokenPersist | null = null
  private pendingPersistTimer: ReturnType<typeof setTimeout> | null = null
  private flushingPendingPersist: Promise<void> | null = null
  private persisting: Promise<void> = Promise.resolve()
  private refreshFailures = 0
  private refreshCooldownUntil = 0
  private lastTransientError: Error | null = null
  private stopped = false
  private signingIn: Loopback | null = null
  private signedOut: { reason: SignedOutReason | null; failure: SignInFailure | null } = {
    reason: null,
    failure: null,
  }
  private avatar: { url: string; picture: string | null } | null = null
  /** Changes whenever the stored sign-in is replaced or forgotten, so late answers are dropped. */
  private generation = 0
  private readonly now: () => number
  private readonly client: string

  private constructor(
    private readonly options: AccountOptions,
    private stored: StoredAccount | null,
  ) {
    this.now = options.now ?? Date.now
    this.client = options.client ?? DESKTOP_CLIENT
    this.lastPersistedToken = stored?.token ?? null
  }

  /** Reads the stored sign-in, without the network or decrypting its token. */
  static async load(options: AccountOptions): Promise<Account> {
    const stored = await readAccount(options.file, (message) => options.log.warn(message)).catch(
      (error: unknown) => {
        options.log.error(`Could not read ${options.file}`, error)
        return null
      },
    )
    return new Account(options, stored)
  }

  status(): AccountStatus {
    if (this.signingIn) return { state: 'signing-in' }
    const stored = this.stored
    if (!stored) {
      return {
        state: 'signed-out',
        ...this.signedOut,
        ...(this.signedOut.failure === 'device-limit'
          ? { devicesUrl: this.page('/account/devices/') }
          : {}),
      }
    }
    const avatar = this.avatar?.url === stored.profile.avatarUrl ? this.avatar.picture : null
    return {
      state: 'signed-in',
      account: {
        id: stored.profile.id,
        email: stored.profile.email,
        name: stored.profile.name,
        avatar,
      },
      manageUrl: this.page('/account/'),
      plainText: stored.plainText,
    }
  }

  /** The signed-in account's id and email, for what it publishes; null when signed out. */
  signedIn(): { id: string; email: string } | null {
    const profile = this.stored?.profile
    return profile ? { id: profile.id, email: profile.email } : null
  }

  /** Aborts scheduled retry backoff before sleep so stale retries do not fire after suspend. */
  onSuspend(): void {
    this.refreshBackoffAbort?.abort()
  }

  /**
   * Aborts retry backoff after wake or a forward wall-clock jump when the current retry round has
   * outlived the server grace window, without cancelling an in-flight HTTP request.
   */
  onResume(jumpMs?: number): void {
    if (this.refreshStartedAt === null || !this.refreshBackoffAbort) return
    const windowMs = this.options.refreshRetryWindowMs ?? REFRESH_RETRY_WINDOW_MS
    const elapsed = this.now() - this.refreshStartedAt
    if (elapsed < 0 || elapsed >= windowMs || (jumpMs !== undefined && jumpMs >= windowMs)) {
      this.refreshBackoffAbort.abort()
    }
  }

  /**
   * Runs `call` with an access token of the signed-in account, for another of the account's
   * services: when `refused` says the service did not take the token, it is refreshed and `call`
   * runs once more. Throws `NotSignedIn` when signed out or once the service ended the sign-in.
   */
  async withAccessToken<T>(
    call: (token: string) => Promise<T>,
    refused: (error: unknown) => boolean,
  ): Promise<T> {
    if (!this.stored || !this.options.cloud()) throw new NotSignedIn()
    const generation = this.generation
    const token = await this.serviceToken(null)
    try {
      return await call(token)
    } catch (error) {
      if (!refused(error)) throw error
    }
    if (generation !== this.generation) throw new NotSignedIn()
    const fresh = await this.serviceToken(token)
    try {
      return await call(fresh)
    } catch (error) {
      // Refused right after a refresh: reading the account tells whether the sign-in is gone.
      if (generation === this.generation && refused(error)) void this.check()
      throw error
    }
  }

  /** An access token for `withAccessToken`, signing out here when the service ended the sign-in. */
  private async serviceToken(refused: string | null): Promise<string> {
    const generation = this.generation
    try {
      return await this.accessToken(refused)
    } catch (error) {
      if (error instanceof AccountNetworkError || error instanceof AccountStopped) throw error
      await this.failed(error, generation)
      throw this.stored ? error : new NotSignedIn()
    }
  }

  /**
   * Reads the account again, refreshing the access token when needed, as Settings › Account does
   * when it shows. A sign-in the service ended signs out here and says why.
   */
  async check(): Promise<AccountStatus> {
    if (!this.stored || this.signingIn || !this.options.cloud()) return this.status()
    const generation = this.generation
    try {
      const me = await this.withToken((token) => this.options.api.me(token))
      if (generation === this.generation) await this.update(me, generation)
    } catch (error) {
      await this.failed(error, generation)
    }
    this.loadAvatar()
    return this.status()
  }

  /**
   * Opens the browser at the sign-in page and resolves once it opened; the browser hands back to
   * the loopback port later, and the status follows.
   */
  async signIn(): Promise<AccountStatus> {
    if (this.signingIn || this.stored || !this.options.cloud()) return this.status()
    const pkce = newPkce()
    const state = newState()
    let loopback: Loopback
    try {
      loopback = await listenLoopback({
        state,
        timeoutMs: this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
        ...(this.options.loopbackTexts ? { texts: this.options.loopbackTexts() } : {}),
      })
    } catch (error) {
      this.options.log.error('Could not listen for the sign-in to come back', error)
      return this.fail('local')
    }
    this.signingIn = loopback
    this.signedOut = { reason: null, failure: null }
    this.emit()
    const url = new URL(this.page('/signin/app/'))
    url.search = new URLSearchParams({
      client_id: DESKTOP_CLIENT,
      redirect_uri: loopback.redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
      client_info: JSON.stringify(await this.options.clientInfo()),
    }).toString()
    try {
      await this.options.openBrowser(url.href)
    } catch (error) {
      this.options.log.error('Could not open the browser to sign in', error)
      this.signingIn = null
      loopback.close()
      return this.fail('local')
    }
    void loopback.result.then((result) => this.cameBack(loopback, result, pkce.verifier))
    return this.status()
  }

  cancelSignIn(): void {
    const loopback = this.signingIn
    if (!loopback) return
    this.signingIn = null
    loopback.close()
    this.emit()
  }

  /**
   * Signs out at the service, then forgets the sign-in here, even when the service is away; with
   * Sarto's services off, here alone.
   */
  async signOut(): Promise<AccountStatus> {
    if (this.signingIn) {
      this.cancelSignIn()
      return this.status()
    }
    // Stop any scheduled retry backoff immediately, then wait for an in-flight HTTP refresh or
    // reload so the token revoked is the newest.
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersistTimer()
    await this.reloadPending?.catch(() => undefined)
    await this.refreshing?.promise.catch(() => undefined)
    await this.flushingPendingPersist?.catch(() => undefined)
    const stored = this.stored
    if (!stored) return this.status()
    const generation = this.generation
    if (this.options.cloud()) {
      try {
        const refreshToken =
          this.pendingPersist && this.pendingPersist.generation === generation
            ? this.pendingPersist.refreshToken
            : await openToken(stored, this.options.cipher)
        await this.options.api.revoke(this.client, refreshToken)
      } catch (error) {
        this.options.log.warn(
          `Signed out here, but could not sign out at the account service: ${(error as Error).message}`,
        )
      }
    }
    if (this.stored === stored && this.generation === generation) await this.forget(null)
    return this.status()
  }

  /**
   * An access token to send to Sarto's services and when to stop using it, refreshed when needed
   * (or when `refused` matches the cached access token); null while signed out, or when none can
   * be had now, as without the network. A sign-in the service ended signs out here, which
   * `changed` reports.
   */
  async currentToken(
    refused?: string | null,
  ): Promise<{ token: string; expiresAt: number } | null> {
    if (!this.stored || this.signingIn || !this.options.cloud()) return null
    const generation = this.generation
    try {
      const token = await this.accessToken(refused ?? null)
      const access = this.access
      return access?.token === token ? { token, expiresAt: access.expiresAt } : null
    } catch (error) {
      await this.failed(error, generation)
      return null
    }
  }

  /**
   * A relay token of the signed-in account, which only the relays take, for about an hour.
   * Rejects when none can be had now; throws `NotSignedIn` when signed out.
   */
  relayToken(): Promise<{ token: string; expiresAt: number }> {
    return this.withAccessToken(
      (token) => this.options.api.relayToken(token),
      (error) => error instanceof AccountServiceError && error.code === 'invalid_token',
    )
  }

  /** Reads the stored sign-in again, as after `sarto login` or `sarto logout` wrote it. */
  async reload(): Promise<void> {
    if (this.signingIn) return
    if (this.reloadPending) return this.reloadPending
    const run = (async () => {
      this.refreshBackoffAbort?.abort()
      // If disk already replaced or removed the account externally, switch immediately without
      // blocking on the superseded account's in-flight refresh. For the same account, drain active
      // refresh/flush work first so lock ordering stays acyclic with `accessToken()`.
      const initialPeek = await peekAccount(this.options.file)
      const sameAccount =
        initialPeek.kind === 'ok' &&
        this.stored !== null &&
        initialPeek.account.profile.id === this.stored.profile.id
      if (sameAccount) {
        while (this.refreshing?.generation === this.generation || this.flushingPendingPersist) {
          const active =
            this.refreshing?.generation === this.generation
              ? this.refreshing.promise
              : this.flushingPendingPersist
          await active?.catch(() => undefined)
        }
      }
      const apply = (async () => {
        const stored = await readAccount(this.options.file, (message) =>
          this.options.log.warn(message),
        ).catch(() => null)
        const same =
          stored?.profile.id === this.stored?.profile.id && stored?.token === this.stored?.token
        if (same && (!this.hasPendingPersist() || this.pendingPersist?.sealed)) {
          this.lastPersistedToken = stored?.token ?? null
          this.clearPendingPersist()
          return
        }
        // Disk still holds the pre-rotation token from before a failed write: retain the rotated
        // in-memory credentials and retry flushing them instead of reverting to the consumed token.
        if (
          this.hasPendingPersist() &&
          stored !== null &&
          this.stored !== null &&
          stored.profile.id === this.stored.profile.id &&
          stored.token === this.lastPersistedToken
        ) {
          await this.flushPendingPersist({ retries: false })
          return
        }
        this.generation++
        this.stored = stored
        this.lastPersistedToken = stored?.token ?? null
        this.clearPendingPersist()
        this.access = null
        this.resetRefreshCooldown()
        this.emit()
      })().finally(() => {
        this.reloading = null
      })
      this.reloading = apply
      await apply
    })().finally(() => {
      this.reloadPending = null
    })
    this.reloadPending = run
    return run
  }

  stop(): void {
    this.stopped = true
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersistTimer()
    this.cancelSignIn()
  }

  /**
   * Aborts any scheduled retry backoff and waits for an in-flight refresh exchange and pending
   * `account.json` write to finish so shutdown or update restarts do not strand a rotated refresh
   * token in memory. When `timeoutMs` is omitted, an idle or local-only drain uses
   * `DEFAULT_FLUSH_TIMEOUT_MS`, while an active refresh exchange extends the bound to cover the
   * remaining refresh request timeout plus `DEFAULT_FLUSH_TIMEOUT_MS` for persistence.
   */
  async flush(timeoutMs?: number): Promise<void> {
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersistTimer()
    const effectiveTimeoutMs = timeoutMs ?? this.defaultFlushTimeoutMs()
    const drain = async (): Promise<void> => {
      await this.reloadPending?.catch(() => undefined)
      await this.refreshing?.promise.catch(() => undefined)
      await this.flushingPendingPersist?.catch(() => undefined)
      await this.persisting.catch(() => undefined)
      if (this.hasPendingPersist()) {
        await this.flushPendingPersist({ retries: true })
      }
      await this.persisting.catch(() => undefined)
    }
    if (effectiveTimeoutMs <= 0) {
      await drain()
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  private defaultFlushTimeoutMs(): number {
    const configured =
      this.options.refreshTimeoutMs ??
      (this.options.api as { refreshTimeoutMs?: unknown }).refreshTimeoutMs
    const refreshTimeoutMs =
      typeof configured === 'number' && Number.isFinite(configured)
        ? Math.max(0, configured)
        : REFRESH_TIMEOUT_MS
    if (this.refreshPhase === 'request' && this.refreshAttemptStartedAt !== null) {
      const elapsed = Math.max(0, this.now() - this.refreshAttemptStartedAt)
      return Math.max(0, refreshTimeoutMs - elapsed) + DEFAULT_FLUSH_TIMEOUT_MS
    }
    if (this.refreshPhase === 'starting' && !this.stopped) {
      return refreshTimeoutMs + DEFAULT_FLUSH_TIMEOUT_MS
    }
    return DEFAULT_FLUSH_TIMEOUT_MS
  }

  private async cameBack(
    loopback: Loopback,
    result: Awaited<Loopback['result']>,
    verifier: string,
  ): Promise<void> {
    if (this.signingIn !== loopback) return
    // Sarto's services were turned off while the browser had the sign-in page.
    if (!this.options.cloud()) {
      this.cancelSignIn()
      return
    }
    switch (result.kind) {
      case 'closed':
        return
      case 'timeout':
        this.signingIn = null
        this.fail('timeout')
        return
      case 'denied':
        loopback.answer({ location: this.page('/signin/app/?cancelled=1') })
        this.signingIn = null
        this.emit()
        this.options.bringToFront()
        return
      case 'error':
        // The website hands this back when the user leaves its full-devices step.
        if (result.error === DEVICE_LIMIT) {
          loopback.answer({ location: this.page('/signin/app/?cancelled=1') })
          this.signingIn = null
          this.fail('device-limit')
          this.options.bringToFront()
          return
        }
        this.options.log.warn(`The sign-in came back with ${result.error}`)
        loopback.answer({ status: 400, text: this.options.failureText() })
        this.signingIn = null
        this.fail('service')
        this.options.bringToFront()
        return
      case 'code':
        break
    }
    const { api } = this.options
    let tokens: TokenSet | null = null
    try {
      tokens = await api.exchangeCode({
        code: result.code,
        redirectUri: loopback.redirectUri,
        verifier,
      })
      const me = await api.me(tokens.accessToken)
      // Cancelled while the code was exchanged: the new sign-in is ended at once.
      if (this.signingIn !== loopback) throw new SignedOut()
      await this.keep(tokens, me)
    } catch (error) {
      if (tokens) void api.revoke(DESKTOP_CLIENT, tokens.refreshToken).catch(() => undefined)
      if (error instanceof SignedOut) return
      this.options.log.error('Could not finish signing in', error)
      loopback.answer({ status: 502, text: this.options.failureText() })
      this.signingIn = null
      this.fail(signInFailure(error))
      this.options.bringToFront()
      return
    }
    loopback.answer({ location: this.page('/signin/app/?done=1') })
    this.signingIn = null
    this.loadAvatar()
    this.emit()
    this.options.bringToFront()
  }

  /** A page of the website, in the app's language. */
  private page(path: string): string {
    const prefix = this.options.locale() === 'zh-CN' ? '/zh-CN' : ''
    return `${this.options.api.base}${prefix}${path}`
  }

  private async keep(tokens: TokenSet, me: Me): Promise<void> {
    const stored: StoredAccount = {
      profile: me.account,
      ...(await sealToken(tokens.refreshToken, this.options.cipher)),
    }
    await this.enqueuePersist(() => this.writeStoredAccount(stored))
    this.generation++
    this.stored = stored
    this.lastPersistedToken = stored.token
    this.clearPendingPersist()
    this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
    this.resetRefreshCooldown()
  }

  /** The account as the service has it now, kept when it changed. */
  private async update(me: Me, generation: number): Promise<void> {
    const stored = this.stored
    if (!stored || generation !== this.generation) return
    const { profile } = stored
    if (
      profile.id === me.account.id &&
      profile.email === me.account.email &&
      profile.name === me.account.name &&
      profile.avatarUrl === me.account.avatarUrl
    ) {
      if (this.hasPendingPersist()) {
        await this.flushPendingPersist({ retries: false })
      }
      return
    }
    this.stored = { ...stored, profile: me.account }
    this.emit()
    let needsRetry = false
    await withAccountRefreshLock(this.options.file, () =>
      this.enqueuePersist(async () => {
        if (generation !== this.generation || !this.stored) return
        const pending =
          this.pendingPersist && this.pendingPersist.generation === generation
            ? this.pendingPersist
            : null
        const disk = await this.inspectDiskBeforeWrite(generation, null, this.stored.token)
        if (generation !== this.generation || !this.stored) return
        if (disk.kind === 'stale') {
          if (pending && this.pendingPersist === pending) this.clearPendingPersist()
          return
        }
        // Re-read `this.stored` inside the write queue so a concurrent refresh rotation is
        // preserved, and adopt a newer token written by another process instead of clobbering it.
        let base = this.stored
        let adoptedExternal = false
        if (disk.kind === 'external') {
          adoptedExternal = true
          base = disk.account
          this.lastPersistedToken = disk.account.token
          this.clearPendingPersist()
        } else if (pending && !pending.sealed) {
          try {
            const sealed = await sealToken(pending.refreshToken, this.options.cipher)
            if (generation !== this.generation || !this.stored) return
            base = { ...this.stored, ...sealed }
            pending.sealed = true
          } catch (error) {
            this.options.log.error(
              `Could not encrypt rotated refresh token for ${this.options.file}`,
              error,
            )
            this.stored = { ...this.stored, profile: me.account }
            needsRetry = true
            return
          }
        }
        const next: StoredAccount = { ...base, profile: me.account }
        this.stored = next
        let persisted = true
        await this.writeStoredAccount(next).catch((error: unknown) => {
          persisted = false
          this.options.log.error(`Could not write ${this.options.file}`, error)
        })
        if (persisted && generation === this.generation && this.stored) {
          this.lastPersistedToken = next.token
          if (!adoptedExternal && pending && this.pendingPersist === pending) {
            this.clearPendingPersist()
          }
        } else if (!persisted && this.hasPendingPersist()) {
          needsRetry = true
        }
      }),
    )
    if (needsRetry) this.schedulePendingPersistRetry()
  }

  /** Runs `call` with an access token, refreshing it once more if the service refused it. */
  private async withToken<T>(call: (token: string) => Promise<T>): Promise<T> {
    const generation = this.generation
    const token = await this.accessToken(null)
    try {
      return await call(token)
    } catch (error) {
      if (!(error instanceof AccountServiceError) || error.code !== 'invalid_token') throw error
      if (generation !== this.generation) throw new SignedOut()
      return call(await this.accessToken(token))
    }
  }

  /** The access token, refreshed when it expired or is the one the service just refused. */
  private accessToken(refused: string | null): Promise<string> {
    // Not even a token held from before: it is sent only to Sarto's services.
    if (!this.options.cloud()) return Promise.reject(new SignedOut())
    // One refresh at a time: each use of the refresh token replaces it, and a second use of the
    // old one makes the service sign this client out. Join an active refresh for the current
    // sign-in generation before inspecting `this.access` so concurrent callers never receive a
    // token that is already being replaced.
    const generation = this.generation
    if (this.refreshing?.generation === generation) return this.refreshing.promise
    if (!this.reloading) {
      const access = this.access
      if (access && access.token !== refused && access.expiresAt > this.now()) {
        if (this.hasPendingPersist()) {
          return this.flushPendingPersist({ retries: false }).then(() => {
            if (!this.options.cloud() || !this.stored || this.access?.token !== access.token) {
              throw new SignedOut()
            }
            return access.token
          })
        }
        return Promise.resolve(access.token)
      }
      if (this.refreshCooldownUntil > this.now()) {
        return Promise.reject(
          this.lastTransientError ??
            new AccountNetworkError('Could not reach the account service; retrying shortly'),
        )
      }
    }
    if (this.stopped) return Promise.reject(new AccountStopped())
    this.refreshPhase = 'starting'
    const entry = { generation, promise: null as unknown as Promise<string> }
    const run = (async () => {
      try {
        if (this.reloading) {
          await this.reloading.catch(() => undefined)
          if (!this.options.cloud()) throw new SignedOut()
          const reloadedAccess = this.access
          if (
            reloadedAccess &&
            reloadedAccess.token !== refused &&
            reloadedAccess.expiresAt > this.now()
          ) {
            if (this.hasPendingPersist()) {
              this.refreshPhase = 'persisting'
              await this.flushPendingPersist({ retries: false })
              if (
                !this.options.cloud() ||
                !this.stored ||
                this.access?.token !== reloadedAccess.token
              ) {
                throw new SignedOut()
              }
            }
            return reloadedAccess.token
          }
          if (this.refreshCooldownUntil > this.now()) {
            throw (
              this.lastTransientError ??
              new AccountNetworkError('Could not reach the account service; retrying shortly')
            )
          }
        }
        return await this.refresh(refused)
      } finally {
        if (this.refreshing === entry) {
          this.refreshing = null
          this.refreshPhase = 'idle'
          this.refreshAttemptStartedAt = null
        }
      }
    })()
    entry.promise = run
    this.refreshing = entry
    return run
  }

  /**
   * Re-reads `account.json` before a refresh attempt or retry so a refresh token rotated or
   * removed by another local process is observed before spending a stale token.
   */
  private async loadLatestRefreshToken(generation: number): Promise<string> {
    if (!this.options.cloud() || generation !== this.generation || !this.stored) {
      throw new SignedOut()
    }
    const peek = await peekAccount(this.options.file)
    if (!this.options.cloud() || generation !== this.generation || !this.stored) {
      throw new SignedOut()
    }
    if (peek.kind === 'missing') {
      if (this.lastPersistedToken !== null) throw new SignedOut()
    } else if (peek.kind === 'newer-version') {
      throw new SignedOut()
    } else if (peek.kind === 'ok') {
      const disk = peek.account
      if (disk.profile.id !== this.stored.profile.id) throw new SignedOut()
      if (disk.token !== this.lastPersistedToken && disk.token !== this.stored.token) {
        this.stored = disk
        this.lastPersistedToken = disk.token
        this.clearPendingPersist()
      } else if (
        this.pendingPersist &&
        this.pendingPersist.generation === generation &&
        this.pendingPersist.sealed &&
        disk.token === this.stored.token
      ) {
        this.lastPersistedToken = disk.token
        this.clearPendingPersist()
      }
    }
    if (this.pendingPersist && this.pendingPersist.generation === generation) {
      return this.pendingPersist.refreshToken
    }
    if (this.stored.encrypted && !(await this.options.cipher.available())) {
      throw new CipherUnavailable('System encryption is temporarily unavailable')
    }
    try {
      return await openToken(this.stored, this.options.cipher)
    } catch (error) {
      if (this.stored.encrypted && !(await this.options.cipher.available())) {
        throw new CipherUnavailable((error as Error).message)
      }
      throw new TokenUnreadable((error as Error).message)
    }
  }

  private async refresh(refused: string | null): Promise<string> {
    if (!this.stored) throw new SignedOut()
    if (this.stopped) throw new AccountStopped()
    const generation = this.generation
    let scheduleRetry = false
    const accessToken = await withAccountRefreshLock(this.options.file, async () => {
      if (!this.options.cloud() || generation !== this.generation || !this.stored) {
        throw new SignedOut()
      }
      const cached = this.access
      if (cached && cached.token !== refused && cached.expiresAt > this.now()) {
        return cached.token
      }
      if (this.stopped) throw new AccountStopped()
      const abort = new AbortController()
      this.refreshBackoffAbort = abort
      this.refreshStartedAt = this.now()
      let result: { kind: 'cached'; token: string } | { kind: 'rotated'; tokens: TokenSet }
      try {
        result = await retryRefresh(
          async () => {
            if (!this.options.cloud() || generation !== this.generation || !this.stored) {
              throw new SignedOut()
            }
            const currentAccess = this.access
            if (
              currentAccess &&
              currentAccess.token !== refused &&
              currentAccess.expiresAt > this.now()
            ) {
              return { kind: 'cached' as const, token: currentAccess.token }
            }
            if (this.stopped) throw new AccountStopped()
            const token = await this.loadLatestRefreshToken(generation)
            const info = await this.options.clientInfo().catch(() => undefined)
            if (this.stopped) throw new AccountStopped()
            let rotated = false
            this.refreshPhase = 'request'
            this.refreshAttemptStartedAt = this.now()
            try {
              const tokens = await this.options.api.refresh(this.client, token, info)
              rotated = true
              return { kind: 'rotated' as const, tokens }
            } finally {
              this.refreshAttemptStartedAt = null
              this.refreshPhase = rotated ? 'persisting' : 'starting'
            }
          },
          {
            delaysMs: this.options.refreshRetryDelaysMs,
            windowMs: this.options.refreshRetryWindowMs,
            now: this.now,
            signal: abort.signal,
          },
        )
      } catch (error) {
        if (isTransientRefreshError(error) && generation === this.generation && this.stored) {
          this.recordTransientRefreshFailure(error as Error)
        }
        throw error
      } finally {
        if (this.refreshBackoffAbort === abort) {
          this.refreshBackoffAbort = null
          this.refreshStartedAt = null
        }
      }
      if (result.kind === 'cached') return result.token
      const { tokens } = result
      if (generation !== this.generation || !this.stored) {
        if (this.options.cloud()) {
          void this.options.api.revoke(this.client, tokens.refreshToken).catch(() => undefined)
        }
        throw new SignedOut()
      }
      let sealed: Pick<StoredAccount, 'token' | 'encrypted' | 'plainText'> | null = null
      let sealError: unknown = null
      try {
        sealed = await sealToken(tokens.refreshToken, this.options.cipher)
      } catch (error) {
        sealError = error
      }
      const committed = await this.enqueuePersist(async () => {
        if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
        const disk = await this.inspectDiskBeforeWrite(
          generation,
          sealed?.token ?? null,
          this.stored.token,
        )
        if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
        if (disk.kind === 'stale') {
          this.clearPendingPersist()
          return { kind: 'stale' as const }
        }
        if (disk.kind === 'external') {
          this.stored = disk.account
          this.lastPersistedToken = disk.account.token
          this.clearPendingPersist()
          return { kind: 'external' as const }
        }
        if (!sealed) {
          this.options.log.error(
            `Could not encrypt rotated refresh token for ${this.options.file}; keeping rotated credentials in memory for retry`,
            sealError,
          )
          this.setPendingPersist(generation, this.stored.profile.id, tokens.refreshToken, false)
          return { kind: 'retained' as const }
        }
        const next: StoredAccount = { ...this.stored, ...sealed }
        if (disk.kind === 'already-persisted') {
          this.stored = next
          this.lastPersistedToken = next.token
          this.clearPendingPersist()
          return { kind: 'ok' as const }
        }
        // Persist the rotated refresh token atomically before exposing the new access token or
        // releasing the single-flight lock, so concurrent callers and restarts stay aligned with
        // disk. Once the server has rotated the token, a local write failure must never discard
        // the new pair or fall back to the already-consumed refresh token.
        try {
          await this.persistAccountWithRetry(next)
        } catch (error) {
          this.options.log.error(
            `Could not persist rotated refresh token to ${this.options.file}; keeping rotated credentials in memory for retry`,
            error,
          )
          if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
          this.stored = next
          this.setPendingPersist(generation, next.profile.id, tokens.refreshToken, true)
          return { kind: 'retained' as const }
        }
        if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
        this.stored = next
        this.lastPersistedToken = next.token
        this.clearPendingPersist()
        return { kind: 'ok' as const }
      })
      if (committed.kind === 'stale') {
        if (this.options.cloud()) {
          void this.options.api.revoke(this.client, tokens.refreshToken).catch(() => undefined)
        }
        throw new SignedOut()
      }
      this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
      this.resetRefreshCooldown()
      if (committed.kind === 'retained') {
        scheduleRetry = true
      }
      return tokens.accessToken
    })
    if (scheduleRetry) {
      this.schedulePendingPersistRetry()
    }
    return accessToken
  }

  private hasPendingPersist(): boolean {
    return (
      this.pendingPersist !== null &&
      this.stored !== null &&
      this.pendingPersist.generation === this.generation &&
      this.pendingPersist.accountId === this.stored.profile.id
    )
  }

  private clearPendingPersistTimer(): void {
    if (this.pendingPersistTimer !== null) {
      clearTimeout(this.pendingPersistTimer)
      this.pendingPersistTimer = null
    }
  }

  private clearPendingPersist(): void {
    this.pendingPersist = null
    this.clearPendingPersistTimer()
  }

  private setPendingPersist(
    generation: number,
    accountId: string,
    refreshToken: string,
    sealed: boolean,
  ): void {
    this.clearPendingPersistTimer()
    this.pendingPersist = {
      generation,
      accountId,
      refreshToken,
      sealed,
      retryAttempts: 0,
    }
  }

  private schedulePendingPersistRetry(): void {
    if (this.stopped || this.pendingPersistTimer !== null || !this.hasPendingPersist()) return
    const pending = this.pendingPersist!
    const delays = this.options.pendingPersistRetryDelaysMs ?? PENDING_PERSIST_RETRY_DELAYS_MS
    if (delays.length === 0) return
    const delay = delays[Math.min(pending.retryAttempts, delays.length - 1)]!
    // Avoid rescheduling a zero-delay timer indefinitely when tests pass zero backoff.
    if (delay <= 0 && pending.retryAttempts >= delays.length) return
    const generation = pending.generation
    const timer = setTimeout(
      () => {
        if (this.pendingPersistTimer === timer) this.pendingPersistTimer = null
        if (
          this.stopped ||
          !this.hasPendingPersist() ||
          this.pendingPersist?.generation !== generation
        ) {
          return
        }
        this.pendingPersist.retryAttempts++
        void this.flushPendingPersist({ retries: false })
      },
      Math.max(0, delay),
    )
    timer.unref?.()
    this.pendingPersistTimer = timer
  }

  private async inspectDiskBeforeWrite(
    generation: number,
    targetToken: string | null,
    currentStoredToken: string,
  ): Promise<DiskWriteCheck> {
    if (generation !== this.generation || !this.stored) return { kind: 'stale' }
    const peek = await peekAccount(this.options.file)
    if (generation !== this.generation || !this.stored) return { kind: 'stale' }
    if (peek.kind === 'missing') {
      return this.lastPersistedToken !== null ? { kind: 'stale' } : { kind: 'writable' }
    }
    if (peek.kind === 'newer-version') return { kind: 'stale' }
    if (peek.kind === 'unreadable') return { kind: 'writable' }
    const disk = peek.account
    if (disk.profile.id !== this.stored.profile.id) return { kind: 'stale' }
    if (targetToken !== null && disk.token === targetToken) return { kind: 'already-persisted' }
    if (disk.token !== this.lastPersistedToken && disk.token !== currentStoredToken) {
      return { kind: 'external', account: disk }
    }
    return { kind: 'writable' }
  }

  private flushPendingPersist(options: { retries: boolean }): Promise<void> {
    if (!this.hasPendingPersist()) return Promise.resolve()
    if (this.flushingPendingPersist) {
      if (!options.retries) return this.flushingPendingPersist
      return this.flushingPendingPersist.then(() =>
        this.hasPendingPersist() ? this.flushPendingPersist(options) : undefined,
      )
    }
    let reschedule = false
    const run = this.runPendingPersistFlush(options.retries)
      .then((stillPending) => {
        reschedule = stillPending
      })
      .finally(() => {
        if (this.flushingPendingPersist === run) this.flushingPendingPersist = null
        if (reschedule) this.schedulePendingPersistRetry()
      })
    this.flushingPendingPersist = run
    return run
  }

  private async runPendingPersistFlush(withRetries: boolean): Promise<boolean> {
    if (!this.hasPendingPersist()) return false
    return withAccountRefreshLock(this.options.file, () =>
      this.enqueuePersist(async () => {
        if (!this.hasPendingPersist() || !this.stored) return false
        const pending = this.pendingPersist!
        const { generation } = pending
        const targetToken = pending.sealed ? this.stored.token : null
        const disk = await this.inspectDiskBeforeWrite(generation, targetToken, this.stored.token)
        if (!this.hasPendingPersist() || !this.stored || this.pendingPersist !== pending) {
          return false
        }
        if (disk.kind === 'stale') {
          this.clearPendingPersist()
          return false
        }
        if (disk.kind === 'external') {
          this.stored = disk.account
          this.lastPersistedToken = disk.account.token
          this.clearPendingPersist()
          return false
        }
        if (disk.kind === 'already-persisted') {
          this.lastPersistedToken = this.stored.token
          this.clearPendingPersist()
          return false
        }
        if (!pending.sealed) {
          try {
            const sealed = await sealToken(pending.refreshToken, this.options.cipher)
            if (!this.hasPendingPersist() || !this.stored || this.pendingPersist !== pending) {
              return false
            }
            this.stored = { ...this.stored, ...sealed }
            pending.sealed = true
          } catch (error) {
            this.options.log.error(
              `Could not encrypt rotated refresh token for ${this.options.file}; keeping rotated credentials in memory for retry`,
              error,
            )
            return this.pendingPersist === pending
          }
        }
        const next = this.stored
        try {
          if (withRetries) {
            await this.persistAccountWithRetry(next)
          } else {
            await this.writeStoredAccount(next)
          }
        } catch (error) {
          this.options.log.error(
            `Could not persist rotated refresh token to ${this.options.file}; keeping rotated credentials in memory for retry`,
            error,
          )
          return this.pendingPersist === pending
        }
        if (generation === this.generation && this.stored) {
          this.lastPersistedToken = next.token
          if (this.pendingPersist === pending) {
            this.clearPendingPersist()
          }
        }
        return false
      }),
    )
  }

  private enqueuePersist<T>(work: () => Promise<T>): Promise<T> {
    const run = this.persisting.then(work, work)
    this.persisting = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private writeStoredAccount(stored: StoredAccount): Promise<void> {
    return (this.options.writeAccount ?? writeAccount)(this.options.file, stored)
  }

  private async persistAccountWithRetry(stored: StoredAccount): Promise<void> {
    const delays = this.options.persistRetryDelaysMs ?? PERSIST_RETRY_DELAYS_MS
    for (let attempt = 0; ; attempt++) {
      try {
        await this.writeStoredAccount(stored)
        return
      } catch (error) {
        if (attempt >= delays.length) throw error
        const delay = delays[attempt]!
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay)
            timer.unref?.()
          })
        }
      }
    }
  }

  private recordTransientRefreshFailure(error: Error): void {
    const delay = Math.min(
      REFRESH_FAILURE_COOLDOWN_MS * 2 ** this.refreshFailures,
      MAX_REFRESH_COOLDOWN_MS,
    )
    this.refreshFailures++
    this.refreshCooldownUntil = this.now() + delay
    this.lastTransientError = error
  }

  private resetRefreshCooldown(): void {
    this.refreshFailures = 0
    this.refreshCooldownUntil = 0
    this.lastTransientError = null
  }

  private async failed(error: unknown, generation: number): Promise<void> {
    if (
      generation !== this.generation ||
      error instanceof SignedOut ||
      error instanceof AccountStopped
    ) {
      return
    }
    if (error instanceof CipherUnavailable) {
      this.options.log.warn(
        `The sign-in in ${this.options.file} is protected by locked system encryption; keeping it until unlocked`,
      )
      return
    }
    if (error instanceof TokenUnreadable) {
      this.options.log.error(`The sign-in in ${this.options.file} cannot be decrypted`, error)
      await this.forget('invalid')
      return
    }
    if (error instanceof AccountServiceError) {
      if (error.code === 'invalid_grant') {
        this.options.log.warn(`The account service ended the sign-in: ${error.message}`)
        await this.forget(signedOutReason(error.reason))
        return
      }
      if (error.code === 'account_disabled') {
        await this.forget('disabled')
        return
      }
      // Refused right after a refresh: the service no longer knows this sign-in.
      if (error.code === 'invalid_token') {
        await this.forget('invalid')
        return
      }
    }
    this.options.log.warn(`Could not read the account: ${(error as Error).message}`)
  }

  private async forget(reason: SignedOutReason | null): Promise<void> {
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersist()
    this.resetRefreshCooldown()
    this.generation++
    this.stored = null
    this.lastPersistedToken = null
    this.access = null
    this.avatar = null
    this.signedOut = { reason, failure: null }
    this.emit()
    await removeAccount(this.options.file).catch((error: unknown) =>
      this.options.log.error(`Could not remove ${this.options.file}`, error),
    )
  }

  private fail(failure: SignInFailure): AccountStatus {
    this.signedOut = { reason: null, failure }
    this.emit()
    return this.status()
  }

  private loadAvatar(): void {
    if (!this.options.cloud()) return
    const url = this.stored?.profile.avatarUrl ?? null
    if (!url) {
      this.avatar = null
      return
    }
    if (this.avatar?.url === url) return
    this.avatar = { url, picture: null }
    void this.options.avatar(url).then((picture) => {
      if (this.avatar?.url !== url || !picture) return
      this.avatar = { url, picture }
      this.emit()
    })
  }

  private emit(): void {
    this.options.changed(this.status())
  }
}
