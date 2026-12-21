// The proxy agents reach an OAuth server through: one path per server on the loopback MCP
// service, behind the session's bearer, that forwards each request with a fresh token of the
// user's sign-in in place of the agent's, enforces SSRF/redirect/DNS-rebinding bounds, conforms
// 2026-07-28 cacheable results, and streams the answer back, JSON or SSE alike.

import { createHash } from 'node:crypto'
import type http from 'node:http'
import { Readable, Transform } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { MarketServer } from '@shared/marketplace'
import {
  allowsLocalMcpFetch,
  defaultPublicFetch,
  isPrivateDnsError,
  McpEndpointError,
  parseMcpUrl,
  REDIRECT_STATUSES,
} from './mcp-fetch'

export const PROXY_PREFIX = '/proxy/'
/** The most a request or normalized JSON answer may carry, as the service's own requests. */
const BODY_BYTES = 16 * 1024 * 1024
/** How long the server has to start answering; an answer's stream then runs as long as it lasts. */
const ANSWER_MS = 60_000

export const MODERN_VERSION = '2026-07-28'
export const LEGACY_VERSION = '2025-11-25'
export const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
export const META_SERVER = 'io.modelcontextprotocol/serverInfo'
/** MCP 2026-07-28 `UnsupportedProtocolVersionError` code. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022

export const DEFAULT_TTL_MS = 0
export const DEFAULT_CACHE_SCOPE = 'private' as const
export type CacheScope = 'public' | 'private'

/** Methods whose complete 2026-07-28 results implement `CacheableResult` (`ttlMs`, `cacheScope`). */
export const CACHEABLE_METHODS = [
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
] as const

const REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]
const ANSWER_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'cache-control']

export function isValidTtlMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function isValidCacheScope(value: unknown): value is CacheScope {
  return value === 'public' || value === 'private'
}

export function isCacheableMethod(method: string): boolean {
  return (CACHEABLE_METHODS as readonly string[]).includes(method)
}

/** Earlier of two YYYY-MM-DD MCP protocol versions. */
export function earlierVersion(a: string, b: string): string {
  return a <= b ? a : b
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function metaOf(container: unknown): Record<string, unknown> {
  return isRecord(container) && isRecord(container._meta) ? container._meta : {}
}

/**
 * Normalizes a result payload for a modern 2026-07-28 client: ensures `resultType`, attaches
 * required `CacheableResult` fields (`ttlMs`, `cacheScope`) on complete cacheable results, and
 * fills `io.modelcontextprotocol/serverInfo` when known.
 */
export function modernResult(
  method: string,
  result: Record<string, unknown>,
  options: {
    serverInfo?: Record<string, unknown> | null
    /** Force conservative cache hints when Sarto filtered or synthesized the payload. */
    forcePrivateNoCache?: boolean
  } = {},
): Record<string, unknown> {
  const resultType = typeof result.resultType === 'string' ? result.resultType : 'complete'
  const out: Record<string, unknown> = { ...result, resultType }
  if (resultType === 'complete' && isCacheableMethod(method)) {
    out.ttlMs =
      !options.forcePrivateNoCache && isValidTtlMs(result.ttlMs) ? result.ttlMs : DEFAULT_TTL_MS
    out.cacheScope =
      !options.forcePrivateNoCache && isValidCacheScope(result.cacheScope)
        ? result.cacheScope
        : DEFAULT_CACHE_SCOPE
  }
  const existingMeta = metaOf(result)
  if (isRecord(options.serverInfo) && existingMeta[META_SERVER] === undefined) {
    out._meta = { [META_SERVER]: options.serverInfo, ...existingMeta }
  }
  return out
}

/** Strips 2026-07-28-only result envelope fields when answering a legacy client. */
export function legacyResult(result: Record<string, unknown>): Record<string, unknown> {
  if (!('resultType' in result) && !('ttlMs' in result) && !('cacheScope' in result)) {
    return result
  }
  const out = { ...result }
  delete out.resultType
  delete out.ttlMs
  delete out.cacheScope
  return out
}

type TrackedRequest =
  { era: 'modern'; method: string } | { era: 'legacy'; method: 'initialize'; askedVersion: string }

function idKey(id: string | number): string {
  return `${typeof id}:${String(id)}`
}

interface AnalyzedPost {
  payload: Buffer | null
  tracked: Map<string, TrackedRequest>
  cappedLegacyHeader: boolean
  unsupportedVersion?: { id: string | number; requested: string }
}

/**
 * Inspects a JSON-RPC POST payload for 2026-07-28 version bounds, legacy `initialize` version
 * capping, and requests whose responses need 2026-07-28 result conformance.
 */
function analyzePostPayload(payload: Buffer, protocolHeader: string | undefined): AnalyzedPost {
  const tracked = new Map<string, TrackedRequest>()
  let parsed: unknown
  try {
    parsed = JSON.parse(payload.toString('utf8')) as unknown
  } catch {
    return { payload, tracked, cappedLegacyHeader: false }
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  let rewritten = false
  let cappedLegacyHeader = false

  for (const item of items) {
    if (!isRecord(item) || typeof item.method !== 'string') continue
    const id = item.id
    if (typeof id !== 'string' && typeof id !== 'number') continue
    const requestedVersion = metaOf(item.params)[META_VERSION]
    if (typeof requestedVersion === 'string' && requestedVersion !== MODERN_VERSION) {
      return {
        payload,
        tracked,
        cappedLegacyHeader: false,
        unsupportedVersion: { id, requested: requestedVersion },
      }
    }
    if (item.method === 'initialize') {
      const asked =
        isRecord(item.params) && typeof item.params.protocolVersion === 'string'
          ? item.params.protocolVersion
          : null
      if (asked !== null && earlierVersion(asked, LEGACY_VERSION) !== asked) {
        ;(item.params as Record<string, unknown>).protocolVersion = LEGACY_VERSION
        rewritten = true
        cappedLegacyHeader = true
        tracked.set(idKey(id), { era: 'legacy', method: 'initialize', askedVersion: asked })
      }
      continue
    }
    const modern =
      item.method === 'server/discover' ||
      requestedVersion === MODERN_VERSION ||
      protocolHeader === MODERN_VERSION
    if (modern) {
      tracked.set(idKey(id), { era: 'modern', method: item.method })
    }
  }

  return {
    payload: rewritten ? Buffer.from(JSON.stringify(parsed)) : payload,
    tracked,
    cappedLegacyHeader,
  }
}

function shapeJsonRpcMessage(
  message: unknown,
  tracked: ReadonlyMap<string, TrackedRequest>,
): unknown {
  if (!isRecord(message) || !('result' in message) || !isRecord(message.result)) return message
  const id = message.id
  if (typeof id !== 'string' && typeof id !== 'number') return message
  const info = tracked.get(idKey(id))
  if (!info) return message
  if (info.era === 'modern') {
    const base =
      info.method === 'server/discover' && Array.isArray(message.result.supportedVersions)
        ? { ...message.result, supportedVersions: [MODERN_VERSION] }
        : message.result
    return { ...message, result: modernResult(info.method, base) }
  }
  const version =
    typeof message.result.protocolVersion === 'string'
      ? earlierVersion(
          earlierVersion(info.askedVersion, message.result.protocolVersion),
          LEGACY_VERSION,
        )
      : LEGACY_VERSION
  return { ...message, result: { ...message.result, protocolVersion: version } }
}

function shapeJsonRpcPayload(text: string, tracked: ReadonlyMap<string, TrackedRequest>): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return text
  }
  const shaped = Array.isArray(parsed)
    ? parsed.map((item) => shapeJsonRpcMessage(item, tracked))
    : shapeJsonRpcMessage(parsed, tracked)
  return JSON.stringify(shaped)
}

function shapeSseEvent(event: string, tracked: ReadonlyMap<string, TrackedRequest>): string {
  const eol = event.includes('\r\n') ? '\r\n' : '\n'
  const lines = event.split(/\r?\n/)
  const dataLines: string[] = []
  const otherLines: string[] = []
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''))
    } else {
      otherLines.push(line)
    }
  }
  if (dataLines.length === 0) return event
  const raw = dataLines.join('\n')
  const shaped = shapeJsonRpcPayload(raw, tracked)
  if (shaped === raw) return event
  return [...otherLines, `data: ${shaped}`].join(eol)
}

/**
 * Incrementally normalizes SSE `data:` payloads matching `tracked` requests without buffering the
 * full response stream, so progress notifications continue streaming as they arrive.
 */
function createSseConformanceTransform(tracked: ReadonlyMap<string, TrackedRequest>): Transform {
  let pending = ''
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending += chunk.toString('utf8')
      if (pending.length > BODY_BYTES) {
        this.push(pending)
        pending = ''
        callback()
        return
      }
      let out = ''
      for (;;) {
        const match = /\r?\n\r?\n/.exec(pending)
        if (!match) break
        const event = pending.slice(0, match.index)
        const sep = match[0]!
        pending = pending.slice(match.index + sep.length)
        out += shapeSseEvent(event, tracked) + sep
      }
      if (out.length > 0) this.push(out)
      callback()
    },
    flush(callback) {
      if (pending.length > 0) {
        this.push(shapeSseEvent(pending, tracked))
        pending = ''
      }
      callback()
    },
  })
}

/** The proxy's path for a server: a digest of its id, which leaks nothing and needs no escaping. */
export function proxyPath(serverId: string): string {
  return `${PROXY_PREFIX}${createHash('sha256').update(serverId).digest('hex').slice(0, 24)}`
}

export interface ProxyDeps {
  servers(): readonly MarketServer[]
  /** The server's fixed headers and filled inputs. */
  headers(server: MarketServer): Record<string, string>
  /** A fresh token, or null when the server is not connected. */
  token(serverId: string): Promise<string | null>
  /** The server refused `used`: a renewed token, or null when it cannot be renewed. */
  refused(serverId: string, used: string): Promise<string | null>
  fetch?: typeof fetch
  /** Anti-DNS-rebinding public HTTPS fetch used for non-local remote servers. */
  publicFetch?: typeof fetch
}

function refuse(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function refuseVersion(res: http.ServerResponse, id: string | number, requested: string): void {
  res.writeHead(400, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: {
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        data: { supported: [MODERN_VERSION, LEGACY_VERSION], requested },
      },
    }),
  )
}

async function body(req: http.IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > BODY_BYTES) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readResponseBuffer(response: Response, limit: number): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export class McpProxy {
  private readonly fetch: typeof fetch
  private readonly publicFetch: typeof fetch

  constructor(private readonly deps: ProxyDeps) {
    this.fetch = deps.fetch ?? fetch
    this.publicFetch =
      deps.publicFetch ?? (deps.fetch && deps.fetch !== fetch ? deps.fetch : defaultPublicFetch)
  }

  /** A request to `path` that the service has already checked the session's bearer of. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<void> {
    const server = this.deps
      .servers()
      .find((item) => item.spec.type === 'http' && item.spec.oauth && proxyPath(item.id) === path)
    if (!server || server.spec.type !== 'http') return refuse(res, 404, 'Not found')
    const method = req.method ?? 'GET'
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return refuse(res, 405, 'Method not allowed', { Allow: 'GET, POST, DELETE' })
    }
    const rawPayload = method === 'POST' ? await body(req) : null
    if (method === 'POST' && rawPayload === null)
      return refuse(res, 413, 'The request is too large')

    const protocolHeader =
      typeof req.headers['mcp-protocol-version'] === 'string'
        ? req.headers['mcp-protocol-version']
        : undefined
    const analyzed: AnalyzedPost = rawPayload
      ? analyzePostPayload(rawPayload, protocolHeader)
      : { payload: null, tracked: new Map<string, TrackedRequest>(), cappedLegacyHeader: false }
    if (analyzed.unsupportedVersion) {
      return refuseVersion(
        res,
        analyzed.unsupportedVersion.id,
        analyzed.unsupportedVersion.requested,
      )
    }

    const allowLocalFetch = allowsLocalMcpFetch(server)
    let target: URL
    try {
      target = parseMcpUrl(server.spec.url, allowLocalFetch, 'MCP endpoint')
    } catch (error) {
      return refuse(res, 502, `The server could not be reached: ${(error as Error).message}`)
    }
    const baseFetch = allowLocalFetch ? this.fetch : this.publicFetch

    let token = await this.deps.token(server.id)
    if (token === null) return this.signIn(res)
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    const headers: Record<string, string> = { ...this.deps.headers(server) }
    for (const name of REQUEST_HEADERS) {
      const value = req.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    if (
      analyzed.cappedLegacyHeader &&
      headers['mcp-protocol-version'] &&
      earlierVersion(headers['mcp-protocol-version'], LEGACY_VERSION) !==
        headers['mcp-protocol-version']
    ) {
      headers['mcp-protocol-version'] = LEGACY_VERSION
    }
    const payload = analyzed.payload
    const send = async (bearer: string): Promise<Response> => {
      const timer = setTimeout(() => abort.abort(), ANSWER_MS)
      try {
        const response = await baseFetch(target.href, {
          method,
          headers: { ...headers, Authorization: `Bearer ${bearer}` },
          ...(payload ? { body: new Uint8Array(payload) } : {}),
          redirect: 'manual',
          signal: abort.signal,
        })
        if (REDIRECT_STATUSES.has(response.status)) {
          void response.body?.cancel()
          throw new McpEndpointError('MCP endpoint redirects are not allowed.')
        }
        return response
      } catch (error) {
        if (isPrivateDnsError(error)) {
          const message =
            error instanceof Error ? error.message : 'MCP host resolved to a private address.'
          throw new McpEndpointError(message, { cause: error })
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
    }
    let answer: Response
    try {
      answer = await send(token)
      if (answer.status === 401) {
        void answer.body?.cancel()
        token = await this.deps.refused(server.id, token)
        if (token === null) return this.signIn(res)
        answer = await send(token)
        if (answer.status === 401) {
          void answer.body?.cancel()
          await this.deps.refused(server.id, token)
          return this.signIn(res)
        }
      }
    } catch (error) {
      if (abort.signal.aborted && res.destroyed) return
      return refuse(res, 502, `The server could not be reached: ${(error as Error).message}`)
    }
    const out: Record<string, string> = {}
    for (const name of ANSWER_HEADERS) {
      const value = answer.headers.get(name)
      if (value !== null) out[name] = value
    }
    if (!answer.body) {
      res.writeHead(answer.status, out)
      res.end()
      return
    }
    const contentType = (answer.headers.get('content-type') ?? '').toLowerCase()
    if (analyzed.tracked.size > 0 && answer.status >= 200 && answer.status < 300) {
      if (contentType.includes('application/json')) {
        const raw = await readResponseBuffer(answer, BODY_BYTES)
        if (raw === null) return refuse(res, 502, 'The server response is too large')
        const shaped = shapeJsonRpcPayload(raw.toString('utf8'), analyzed.tracked)
        res.writeHead(answer.status, out)
        res.end(shaped)
        return
      }
      if (contentType.includes('text/event-stream')) {
        res.writeHead(answer.status, out)
        const stream = Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>)
        const transform = createSseConformanceTransform(analyzed.tracked)
        stream.on('error', () => res.destroy())
        transform.on('error', () => res.destroy())
        stream.pipe(transform).pipe(res)
        return
      }
    }
    res.writeHead(answer.status, out)
    const stream = Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  private signIn(res: http.ServerResponse): void {
    refuse(res, 401, 'The server needs connecting again in Sarto')
  }
}
