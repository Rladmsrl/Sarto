// Where a session's browser calls run: on the page of the desktop app that sent its latest turn,
// through that app's port; for a turn from a device without a browser (a phone) or from nobody, on
// this host's own desktop app when it is open, else in main. A navigation to a dev server on this
// host names the forward the app's page needs to reach it.

import type { HostEvent } from '@shared/agent-host'
import {
  loopbackForward,
  type BrowserCallAnswer,
  type BrowserCallRequest,
  type BrowserDeviceCall,
} from '@shared/browser'
import type { PortDevice } from '@shared/remote/device'
import type { TurnSender } from './sessions'

const ERROR_CODES = new Set([
  'user_has_control',
  'stopped',
  'not_allowed',
  'needs_allow',
  'stale_ref',
  'timeout',
  'navigation_failed',
  'no_page',
  'invalid',
  'unavailable',
])

/** What an agent is told when the desktop app that sent the turn is no longer connected. */
export const BROWSER_GONE =
  'The browser is unavailable: the Sarto desktop app that sent this turn is not connected to ' +
  'this host now. Ask the user to check the page themselves, or try again once they are back.'

/** What main or a desktop app answered a browser call: its result, or the error that refused it. */
export function answerOf(result: unknown, problem: unknown): BrowserCallAnswer {
  const error = problem as { code?: unknown; message?: unknown; tab?: unknown } | undefined
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' && ERROR_CODES.has(error.code) ? error.code : null
    if (code) {
      const tab = code === 'needs_allow' ? tabOf(error.tab) : null
      // A tab of the user's that cannot be named cannot be asked about either.
      if (code === 'needs_allow' && !tab) {
        return { error: { code: 'invalid', message: 'Main gave no answer to the call.' } }
      }
      return {
        error: {
          code: code as Extract<BrowserCallAnswer, { error: unknown }>['error']['code'],
          message: typeof error.message === 'string' ? error.message : 'The call failed.',
          ...(tab ? { tab } : {}),
        },
      }
    }
  }
  const value = result as { text?: unknown; value?: unknown; image?: unknown } | undefined
  if (
    value &&
    typeof value === 'object' &&
    typeof value.text === 'string' &&
    typeof value.value === 'object' &&
    value.value !== null
  ) {
    return {
      result: {
        text: value.text,
        value: value.value as Record<string, unknown>,
        ...(typeof value.image === 'string' ? { image: value.image } : {}),
      },
    }
  }
  return { error: { code: 'invalid', message: 'Main gave no answer to the call.' } }
}

const MAX_TAB_ID = 64
const MAX_TAB_TITLE = 200

/** The user's tab a `needs_allow` names, as far as it can be one. */
function tabOf(value: unknown): { id: string; title: string } | null {
  const { id, title } = (value ?? {}) as { id?: unknown; title?: unknown }
  if (typeof id !== 'string' || id === '' || id.length > MAX_TAB_ID) return null
  return { id, title: typeof title === 'string' ? title.slice(0, MAX_TAB_TITLE) : id }
}

/** The ports the host serves, as far as the browser's routing reads them. */
export interface BrowserPorts {
  deviceOf(portId: string): PortDevice | null
  browserPort(deviceId: string): string | null
  /** The latest open port of this host's own desktop app that runs browser calls, if any. */
  localBrowserPort(): string | null
}

/** Main, a desktop app's port, or none: the app that sent the turn has gone. */
export type BrowserTarget = { kind: 'main' } | { kind: 'device'; portId: string } | { kind: 'gone' }

/**
 * Sticky browser route bound to a session: either this host's own desktop browser (`main`) or a
 * desktop device (`device`, keyed by stable `deviceId` with its last observed `portId`).
 */
export type BrowserRoute = { kind: 'main' } | { kind: 'device'; deviceId: string; portId: string }

/** Resolves a bound browser route to a live execution target, or null when unreachable. */
export function resolveBoundRoute(
  bound: BrowserRoute,
  ports: BrowserPorts,
  hasMainBrowser = false,
): Exclude<BrowserTarget, { kind: 'gone' }> | null {
  if (bound.kind === 'main') {
    const local = ports.localBrowserPort()
    if (local) return { kind: 'device', portId: local }
    return hasMainBrowser ? { kind: 'main' } : null
  }
  const direct = ports.deviceOf(bound.portId)
  if (direct?.browser && direct.id === bound.deviceId) {
    return { kind: 'device', portId: bound.portId }
  }
  const portId = ports.browserPort(bound.deviceId)
  return portId ? { kind: 'device', portId } : null
}

function resolveSenderBrowserTarget(
  sender: TurnSender | null,
  ports: BrowserPorts,
  hasMainBrowser: boolean,
): BrowserTarget {
  if (!sender?.device?.browser) {
    const local = ports.localBrowserPort()
    return local ? { kind: 'device', portId: local } : { kind: 'main' }
  }
  const direct = ports.deviceOf(sender.portId)
  if (direct?.browser && direct.id === sender.device.id) {
    return { kind: 'device', portId: sender.portId }
  }
  const portId = ports.browserPort(sender.device.id)
  if (portId) return { kind: 'device', portId }
  return hasMainBrowser ? { kind: 'main' } : { kind: 'gone' }
}

/**
 * Resolves where a session's browser tool calls run:
 * - When `bound` is present and reachable (`main` / local desktop app, or an online paired desktop
 *   device, including after reconnecting on a new port), keeps that route so messages from another
 *   paired device do not silently hijack the session's browser.
 * - When a bound paired desktop is offline, routes to an online paired desktop sender if one sent
 *   the turn, otherwise falls back to this host's local desktop app, `main` (when `hasMainBrowser`
 *   is true), or `gone`.
 * - When unbound, prefers the turn sender's paired desktop browser (or its reconnected port),
 *   falling back to this host's own desktop app when open or `main` for phone/headless turns, and
 *   `gone` when a desktop sender disconnected.
 */
export function browserTarget(
  sender: TurnSender | null,
  ports: BrowserPorts,
  hasMainBrowser = false,
  bound: BrowserRoute | null = null,
): BrowserTarget {
  if (bound) {
    const boundTarget = resolveBoundRoute(bound, ports, hasMainBrowser)
    if (boundTarget) return boundTarget
    if (bound.kind === 'device') {
      if (sender?.device?.browser) {
        return resolveSenderBrowserTarget(sender, ports, hasMainBrowser)
      }
      const local = ports.localBrowserPort()
      if (local) return { kind: 'device', portId: local }
      return hasMainBrowser ? { kind: 'main' } : { kind: 'gone' }
    }
  }
  return resolveSenderBrowserTarget(sender, ports, hasMainBrowser)
}

/**
 * Whether a browser call answer proves the target holds live browser state or a pending approval
 * for the session, so subsequent cross-device messages must not overwrite its browser route.
 */
export function shouldBindBrowserRoute(answer: BrowserCallAnswer): boolean {
  if ('result' in answer) return true
  return answer.error.code === 'needs_allow' || answer.error.code === 'user_has_control'
}

/** Tracks each session's sticky browser route until the session is removed or ended. */
export class SessionBrowserRoutes {
  private readonly routes = new Map<string, BrowserRoute>()

  get(sessionId: string): BrowserRoute | null {
    return this.routes.get(sessionId) ?? null
  }

  /** Binds or refreshes `sessionId` to `route`. */
  bind(sessionId: string, route: BrowserRoute): void {
    this.routes.set(sessionId, route)
  }

  /**
   * Binds `sessionId` to `route` only when it does not already hold a reachable bound route, so
   * passive signals (such as tab reports from another device) never hijack an active binding.
   */
  bindIfUnbound(
    sessionId: string,
    route: BrowserRoute,
    ports: BrowserPorts,
    hasMainBrowser = false,
  ): boolean {
    const existing = this.routes.get(sessionId)
    if (existing && resolveBoundRoute(existing, ports, hasMainBrowser) !== null) {
      return false
    }
    this.routes.set(sessionId, route)
    return true
  }

  /** Drops bound routes for removed or ended sessions. */
  removeSessions(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.routes.delete(sessionId)
    }
  }

  clear(): void {
    this.routes.clear()
  }
}

export interface DeviceBrowserDeps {
  send(portId: string, event: HostEvent): void
  /** The artifacts service's port, which no page may reach. */
  servicePort(): number | null
}

/** Browser calls sent to desktop apps' ports, until each app answers or its port closes. */
export class DeviceBrowserCalls {
  private readonly calls = new Map<
    number,
    { portId: string; resolve: (answer: BrowserCallAnswer) => void }
  >()

  constructor(private readonly deps: DeviceBrowserDeps) {}

  /** Sends the call to the app's port; it settles with the app's answer. */
  call(portId: string, request: BrowserCallRequest): Promise<BrowserCallAnswer> {
    const url = request.tool === 'browser_navigate' ? request.args.url : undefined
    const forward = typeof url === 'string' ? loopbackForward(url) : null
    if (forward && forward.port === this.deps.servicePort()) {
      return Promise.resolve({
        error: {
          code: 'not_allowed',
          message: 'That port is Sarto’s own service on this host, which pages may not open.',
        },
      })
    }
    const call: BrowserDeviceCall = { ...request, ...(forward ? { forward } : {}) }
    return new Promise((resolve) => {
      this.calls.set(request.callId, { portId, resolve })
      this.deps.send(portId, { type: 'browser.call', call })
    })
  }

  /** Whether `callId` is a call sent to `portId` that waits for its answer. */
  owns(portId: string, callId: number): boolean {
    return this.calls.get(callId)?.portId === portId
  }

  /** The app's answer to a call; false when the port was sent no such call. */
  answer(portId: string, callId: number, answer: unknown): boolean {
    if (!this.owns(portId, callId)) return false
    const { resolve } = this.calls.get(callId)!
    this.calls.delete(callId)
    const { result, error } = (answer ?? {}) as { result?: unknown; error?: unknown }
    resolve(answerOf(result, error))
    return true
  }

  /** The app's port closed: its calls fail, as nothing can answer them now. */
  portClosed(portId: string): void {
    for (const [callId, call] of [...this.calls]) {
      if (call.portId !== portId) continue
      this.calls.delete(callId)
      call.resolve({ error: { code: 'unavailable', message: BROWSER_GONE } })
    }
  }
}
