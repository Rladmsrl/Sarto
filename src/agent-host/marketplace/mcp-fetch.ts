// Shared SSRF, DNS-rebinding, and redirect guards for remote MCP and OAuth HTTP requests.
// Non-local servers are pinned to public HTTPS addresses resolved through `publicLookup()`, while
// manual local MCP servers may still reach user-intended localhost or LAN endpoints.

import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { pipeline, Readable, type Transform } from 'node:stream'
import zlib from 'node:zlib'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import { proxyEnvFor, type Fetch } from '../proxy-fetch'
import { isPrivateNetworkHost, isPublicHost, publicLookup } from './network-host'

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304])
const MAX_REDIRECTS = 20
const DEFAULT_MAX_OAUTH_REDIRECTS = 5

const DEFAULT_HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': '*',
  'sec-fetch-mode': 'cors',
  'user-agent': 'node',
  'accept-encoding': 'gzip, deflate',
}

// Standard non-secret headers that may survive a cross-origin redirect. Everything else --
// including Authorization, Cookie, Host, and custom secret headers such as X-API-Key -- is
// stripped whenever a redirect changes origin.
const CROSS_ORIGIN_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'range',
  'sec-fetch-mode',
  'user-agent',
])

const BODY_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
]

/**
 * Removes all origin-bound headers (credentials, cookies, Host, and custom headers such as
 * X-API-Key) before following a redirect to a different origin.
 */
export function stripCrossOriginHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.delete(name)
  }
}

/**
 * Thrown when an MCP or OAuth endpoint violates scheme, host, DNS-rebinding, or redirect bounds.
 * Kept as a plain `Error` (never `TypeError`) so the MCP SDK's CORS retry helper never swallows it.
 */
export class McpEndpointError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'McpEndpointError'
  }
}

/** Whether `server` is allowed to connect to local/LAN or plain HTTP MCP addresses. */
export function allowsLocalMcpFetch(server: Pick<MarketServer, 'id' | 'source' | 'spec'>): boolean {
  if (server.source !== 'manual' || server.spec.type !== 'http') return false
  const parsed = URL.parse(server.spec.url)
  return (
    parsed !== null &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    isPrivateNetworkHost(parsed.hostname)
  )
}

/** Whether `url` is a public HTTPS address without embedded userinfo. */
export function isPublicHttpsUrl(url: URL): boolean {
  return url.protocol === 'https:' && isPublicHost(url.hostname) && !url.username && !url.password
}

/** Validates an MCP or OAuth target URL against local-vs-public policy. */
export function assertMcpUrl(url: URL, allowLocalFetch: boolean, context = 'MCP endpoint'): void {
  if (!allowLocalFetch) {
    if (!isPublicHttpsUrl(url)) {
      throw new McpEndpointError(`The ${context} must use a public HTTPS address.`)
    }
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpEndpointError(`The ${context} must use an http or https address.`)
  }
}

/** Parses and validates a string or URL endpoint, throwing `McpEndpointError` on violation. */
export function parseMcpUrl(
  input: string | URL,
  allowLocalFetch: boolean,
  context = 'MCP endpoint',
): URL {
  const url = input instanceof URL ? input : URL.parse(input)
  if (!url) throw new McpEndpointError(`The ${context} is not a valid URL.`)
  assertMcpUrl(url, allowLocalFetch, context)
  return url
}

/** Whether an error was raised by `publicLookup()` rejecting a private/loopback DNS answer. */
export function isPrivateDnsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES') return true
  const cause = (error as { cause?: unknown }).cause
  return (
    typeof cause === 'object' &&
    cause !== null &&
    (cause as NodeJS.ErrnoException).code === 'EACCES'
  )
}

export interface PublicFetchOptions {
  env?: () => Env | undefined
  platform?: Platform
  lookup?: LookupFunction
}

function discard(answer: IncomingMessage): void {
  answer.on('error', () => {})
  answer.resume()
}

function decodersFor(encoding: string | undefined): Transform[] {
  if (!encoding) return []
  const codings = encoding
    .toLowerCase()
    .split(',')
    .map((coding) => coding.trim())
    .filter((coding) => coding !== '' && coding !== 'identity')
    .reverse()
  const decoders: Transform[] = []
  const flush = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }
  for (const coding of codings) {
    if (coding === 'gzip' || coding === 'x-gzip') decoders.push(zlib.createGunzip(flush))
    else if (coding === 'deflate') decoders.push(zlib.createInflate(flush))
    else if (coding === 'br') {
      decoders.push(
        zlib.createBrotliDecompress({
          flush: zlib.constants.BROTLI_OPERATION_FLUSH,
          finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
        }),
      )
    } else return []
  }
  return decoders
}

function webBody(answer: IncomingMessage, signal: AbortSignal | null): ReadableStream<Uint8Array> {
  const decoders = decodersFor(answer.headers['content-encoding'])
  const stream: Readable =
    decoders.length === 0 ? answer : (pipeline([answer, ...decoders], () => {}) as Transform)
  if (signal) {
    const abort = (): void => {
      stream.destroy(signal.reason as Error)
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    stream.once('close', () => signal.removeEventListener('abort', abort))
  }
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
}

function toResponse(
  answer: IncomingMessage,
  url: URL,
  redirected: boolean,
  method: string,
  signal: AbortSignal | null,
): Response {
  const status = answer.statusCode ?? 0
  if (status < 200 || status > 599) {
    answer.destroy()
    throw new TypeError(`The server answered with status ${status}`)
  }
  const headers = new Headers()
  const raw = answer.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      headers.append(raw[i]!, raw[i + 1]!)
    } catch {
      // Skip headers rejected by WHATWG Headers.
    }
  }
  let body: ReadableStream<Uint8Array> | null = null
  if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) discard(answer)
  else body = webBody(answer, signal)
  let response: Response
  try {
    response = new Response(body, { status, statusText: answer.statusMessage ?? '', headers })
  } catch {
    response = new Response(body, { status, headers })
  }
  Object.defineProperties(response, {
    url: { value: url.href, configurable: true },
    redirected: { value: redirected, configurable: true },
  })
  return response
}

function exchangePublicHttps(options: {
  url: URL
  method: string
  headers: Headers
  body: Buffer | null
  proxyEnv: Env | null
  lookup: LookupFunction
  signal: AbortSignal | null
}): Promise<IncomingMessage> {
  const { url, method, body, proxyEnv, lookup, signal } = options
  const agent = proxyEnv ? new https.Agent({ proxyEnv }) : false
  const headers: Record<string, string> = { ...DEFAULT_HEADERS }
  options.headers.forEach((value, name) => {
    headers[name] = value
  })
  if (body !== null && !options.headers.has('content-length')) {
    headers['content-length'] = String(body.length)
  }
  return new Promise((resolve, reject) => {
    const outgoing = https.request(
      url,
      {
        method,
        headers,
        agent,
        ...(!agent ? { lookup } : {}),
      },
      (answer) => {
        if (signal) signal.removeEventListener('abort', abort)
        if (agent) answer.once('close', () => agent.destroy())
        resolve(answer)
      },
    )
    const abort = (): void => {
      outgoing.destroy(signal?.reason as Error)
      if (agent) agent.destroy()
    }
    if (signal) {
      if (signal.aborted) {
        abort()
        reject(signal.reason)
        return
      }
      signal.addEventListener('abort', abort, { once: true })
    }
    outgoing.on('error', (error) => {
      if (signal) signal.removeEventListener('abort', abort)
      if (agent) agent.destroy()
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      if (isPrivateDnsError(error)) {
        reject(new McpEndpointError(error.message, { cause: error }))
        return
      }
      reject(new TypeError(error.message, { cause: error }))
    })
    outgoing.end(body ?? undefined)
  })
}

async function readBodyBuffer(
  input: Parameters<Fetch>[0],
  init: RequestInit | undefined,
): Promise<Buffer | null> {
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') return Buffer.from(init.body)
    if (Buffer.isBuffer(init.body)) return init.body
    if (init.body instanceof Uint8Array) {
      return Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
    }
    if (init.body instanceof ArrayBuffer) return Buffer.from(init.body)
    if (init.body instanceof URLSearchParams) return Buffer.from(init.body.toString())
    return Buffer.from(await new Response(init.body).arrayBuffer())
  }
  if (input instanceof Request && input.body !== null) {
    return Buffer.from(await input.arrayBuffer())
  }
  return null
}

/**
 * Creates a proxy-aware fetch restricted to public HTTPS hosts, protected against DNS rebinding
 * via `publicLookup()` on direct connections, validating every redirect target before dispatching
 * the next hop, and stripping secret/custom headers on cross-origin redirects.
 */
export function createPublicFetch(options: PublicFetchOptions = {}): Fetch {
  const platform = options.platform ?? (process.platform as Platform)
  const lookup = options.lookup ?? publicLookup()
  return (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    let url = parseMcpUrl(raw, false, 'MCP endpoint')
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
    signal?.throwIfAborted()

    let method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      for (const [name, value] of new Headers(init.headers)) {
        headers.set(name, value)
      }
    }
    let body = await readBodyBuffer(input, init)

    for (let redirects = 0; ; redirects++) {
      signal?.throwIfAborted()
      const env = options.env?.() ?? {}
      const proxyEnv = proxyEnvFor(url, env, platform)
      const answer = await exchangePublicHttps({
        url,
        method,
        headers,
        body,
        proxyEnv,
        lookup,
        signal,
      })
      const status = answer.statusCode ?? 0
      const location = answer.headers.location
      if (!REDIRECT_STATUSES.has(status) || location === undefined || redirectMode === 'manual') {
        return toResponse(answer, url, redirects > 0, method, signal)
      }
      discard(answer)
      if (redirectMode === 'error') {
        throw new McpEndpointError('MCP endpoint redirected unexpectedly.')
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new McpEndpointError('MCP endpoint exceeded the redirect limit.')
      }
      const next = URL.parse(location, url.href)
      if (!next) {
        throw new McpEndpointError('MCP redirect target is not a valid URL.')
      }
      assertMcpUrl(next, false, 'MCP endpoint')
      if (
        ((status === 301 || status === 302) && method === 'POST') ||
        (status === 303 && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET'
        body = null
        for (const name of BODY_HEADERS) headers.delete(name)
      }
      if (next.origin !== url.origin) {
        stripCrossOriginHeaders(headers)
      }
      url = next
    }
  }) as Fetch
}

/** Default anti-DNS-rebinding public HTTPS fetch used when callers do not inject a custom fetch. */
export const defaultPublicFetch: Fetch = createPublicFetch()

export interface GuardedOAuthFetchOptions {
  allowLocalFetch: boolean
  maxRedirects?: number
  /** Invoked whenever an SSRF, scheme, DNS-rebinding, or redirect-limit violation blocks a hop. */
  onBlocked?: (error: McpEndpointError) => void
}

/**
 * Wraps `baseFetch` for OAuth discovery, registration, and token requests:
 * - Validates every hop against `assertMcpUrl` (`https:` + `isPublicHost` when `!allowLocalFetch`).
 * - Always calls `baseFetch` with `redirect: 'manual'` so underlying transports never auto-follow.
 * - Follows bounded validated redirects (preserving legitimate public HTTPS IdP 301/302/307 hops)
 *   while stripping all custom and auth headers whenever a redirect changes origin.
 * - Normalizes `publicLookup` `EACCES` rejections into `McpEndpointError` so SDK retry helpers
 *   cannot swallow them as CORS errors.
 */
export function createGuardedOAuthFetch(
  baseFetch: Fetch,
  options: GuardedOAuthFetchOptions,
): Fetch {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_OAUTH_REDIRECTS
  const fail = (error: McpEndpointError): never => {
    options.onBlocked?.(error)
    throw error
  }
  return (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    let url: URL
    try {
      url = parseMcpUrl(raw, options.allowLocalFetch, 'OAuth endpoint')
    } catch (error) {
      if (error instanceof McpEndpointError) fail(error)
      throw error
    }

    let method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      for (const [name, value] of new Headers(init.headers)) {
        headers.set(name, value)
      }
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

    let body: RequestInit['body'] = init?.body
    if (body === undefined && input instanceof Request && input.body !== null) {
      body = new Uint8Array(await input.arrayBuffer())
    } else if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
      body = new Uint8Array(await new Response(body).arrayBuffer())
    }

    for (let hops = 0; ; hops++) {
      let response: Response
      try {
        response = await baseFetch(url.href, {
          method,
          headers,
          ...(body !== undefined && body !== null ? { body } : {}),
          ...(signal ? { signal } : {}),
          redirect: 'manual',
        })
      } catch (error) {
        if (error instanceof McpEndpointError) fail(error)
        if (isPrivateDnsError(error)) {
          const message =
            error instanceof Error ? error.message : 'OAuth host resolved to a private address.'
          fail(new McpEndpointError(message, { cause: error }))
        }
        throw error
      }

      const status = response.status
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(status) || location === null) {
        return response
      }

      void response.body?.cancel()
      if (init?.redirect === 'error') {
        fail(new McpEndpointError('OAuth endpoint redirected unexpectedly.'))
      }
      if (hops >= maxRedirects) {
        fail(new McpEndpointError('OAuth endpoint exceeded the redirect limit.'))
      }

      const next = URL.parse(location, url.href)
      if (!next) {
        const error = new McpEndpointError('OAuth redirect target is not a valid URL.')
        options.onBlocked?.(error)
        throw error
      }
      try {
        assertMcpUrl(next, options.allowLocalFetch, 'OAuth endpoint')
      } catch (error) {
        if (error instanceof McpEndpointError) fail(error)
        throw error
      }

      if (
        ((status === 301 || status === 302) && method === 'POST') ||
        (status === 303 && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET'
        body = undefined
        for (const name of BODY_HEADERS) headers.delete(name)
      }
      if (next.origin !== url.origin) {
        stripCrossOriginHeaders(headers)
      }
      url = next
    }
  }) as Fetch
}
