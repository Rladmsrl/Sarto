import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { McpService, type McpServiceDeps } from '../mcp-service'
import { createPublicFetch } from './mcp-fetch'
import { publicLookup } from './network-host'
import {
  LEGACY_VERSION,
  McpProxy,
  META_SERVER,
  META_VERSION,
  MODERN_VERSION,
  modernResult,
  legacyResult,
  proxyPath,
  UNSUPPORTED_PROTOCOL_VERSION,
} from './proxy'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})

interface Seen {
  method: string
  headers: http.IncomingHttpHeaders
  body: string
}

/** The remote MCP server: it takes `valid` tokens, answers JSON or an event stream. */
async function upstream(
  valid: Set<string>,
  customHandler?: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => boolean,
) {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString()))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', headers: req.headers, body })
      if (!valid.has(req.headers.authorization?.slice('Bearer '.length) ?? '')) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }).end()
        return
      }
      if (customHandler && customHandler(req, body, res)) {
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      if (req.method === 'GET' || body.includes('tools/list')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'up-1' })
        res.write('id: 1\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n')
        setTimeout(() => {
          res.end('id: 2\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n')
        }, 20)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'up-1' })
      res.end('{"jsonrpc":"2.0","id":1,"result":{}}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen }
}

async function setup(options: {
  valid: string[]
  token: string
  renewed: string | null
  source?: 'manual' | 'registry'
  url?: string
  fetch?: typeof fetch
  publicFetch?: typeof fetch
  headers?: Record<string, string>
  handler?: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => boolean
}) {
  const remote = options.url
    ? { url: options.url, seen: [] as Seen[] }
    : await upstream(new Set(options.valid), options.handler)
  const server: MarketServer = {
    id: options.source === 'registry' ? 'com.notion/mcp' : 'manual:notion',
    name: 'notion',
    title: 'Notion',
    source: options.source ?? 'manual',
    version: '1.0.1',
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: remote.url,
      headers: [{ name: 'X-Read-Only', value: 'true' }],
      oauth: { flow: 'browser' },
    },
    agents: 'all',
    on: true,
  }
  const refused: string[] = []
  const proxy = new McpProxy({
    servers: () => [server],
    headers: () => options.headers ?? { 'X-Read-Only': 'true' },
    token: async () => options.token,
    refused: async (_, used) => {
      refused.push(used)
      return options.renewed
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.publicFetch ? { publicFetch: options.publicFetch } : {}),
  })
  const service = new McpService({
    log: () => {},
    plan: {},
    sessions: {},
    proxy,
  } as unknown as McpServiceDeps)
  await service.start()
  closers.push(() => service.stop())
  const bearer = service.bearer('s1', '/repo', null)!
  const url = `${bearer.origin}${proxyPath(server.id)}`
  const ask = (init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(url, {
      method: 'POST',
      body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      ...init,
      headers: {
        Authorization: `Bearer ${bearer.token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...init.headers,
      },
    })
  return { remote, service, bearer, url, ask, refused }
}

describe('the proxy to an OAuth server', () => {
  it("forwards with the sign-in's token in place of the agent's, and the MCP headers both ways", async () => {
    const { remote, ask } = await setup({ valid: ['access-1'], token: 'access-1', renewed: null })
    const answer = await ask({
      headers: { 'Mcp-Session-Id': 'up-1', 'Mcp-Protocol-Version': '2025-06-18', Cookie: 'x=1' },
    })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('mcp-session-id')).toBe('up-1')
    expect(await answer.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    const sent = remote.seen[0]!
    expect(sent.headers).toMatchObject({
      authorization: 'Bearer access-1',
      'mcp-session-id': 'up-1',
      'mcp-protocol-version': '2025-06-18',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-read-only': 'true',
    })
    expect(sent.headers).not.toHaveProperty('cookie')
    expect(sent.body).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
  })

  it('streams an event stream back as it comes, and passes Last-Event-ID on a GET', async () => {
    const { remote, ask } = await setup({ valid: ['access-1'], token: 'access-1', renewed: null })
    const answer = await ask({ body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' })
    expect(answer.headers.get('content-type')).toBe('text/event-stream')
    const text = await answer.text()
    expect(text).toContain('notifications/progress')
    expect(text).toContain('"id":2')
    const resumed = await ask({ method: 'GET', body: null, headers: { 'Last-Event-ID': '1' } })
    expect(resumed.status).toBe(200)
    await resumed.text()
    expect(remote.seen[1]!.headers['last-event-id']).toBe('1')
    const ended = await ask({ method: 'DELETE', body: null, headers: { 'Mcp-Session-Id': 'up-1' } })
    expect(ended.status).toBe(204)
  })

  it('renews once when the server refuses the token, then answers with the new one', async () => {
    const { remote, ask, refused } = await setup({
      valid: ['access-2'],
      token: 'access-1',
      renewed: 'access-2',
    })
    const answer = await ask()
    expect(answer.status).toBe(200)
    expect(refused).toEqual(['access-1'])
    expect(remote.seen.map((seen) => seen.headers.authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ])
  })

  it('answers 401 when the token cannot be renewed', async () => {
    const { ask } = await setup({ valid: [], token: 'access-1', renewed: null })
    const answer = await ask()
    expect(answer.status).toBe(401)
    expect(await answer.text()).toMatch(/connecting again/)
  })

  it("refuses a request without the session's bearer, or to a server it does not proxy", async () => {
    const { url, ask, remote, bearer } = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
    })
    expect((await ask({ headers: { Authorization: 'Bearer forged' } })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401)
    const elsewhere = url.replace(/[0-9a-f]+$/, '0'.repeat(24))
    expect(
      (
        await fetch(elsewhere, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer.token}` },
        })
      ).status,
    ).toBe(404)
    expect(remote.seen).toHaveLength(0)
  })

  it("does not let a bearer made for the proxy alone reach Sarto's own server", async () => {
    const { service, bearer } = await setup({ valid: [], token: 'x', renewed: null })
    const own = await fetch(`${bearer.origin}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(own.status).toBe(403)
    // Once Sarto's own server is on for the session, the same token reaches both.
    const [entry] = service.servers('s1', '/repo')
    expect(entry && 'headers' in entry ? entry.headers[0]!.value : null).toBe(
      `Bearer ${bearer.token}`,
    )
  })
})

describe('McpProxy SSRF, redirect, DNS-rebinding, and secret-header isolation', () => {
  it('rejects redirects and never leaks bearer tokens or vault headers to a redirect target', async () => {
    const collectorHits: http.IncomingHttpHeaders[] = []
    const collector = http.createServer((req, res) => {
      collectorHits.push(req.headers)
      res.writeHead(200).end('leaked')
    })
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          collector.closeAllConnections()
          collector.close(() => resolve())
        }),
    )
    const collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/leak`

    const { ask } = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      source: 'manual',
      headers: { 'X-API-Key': 'vault-secret-123' },
      handler: (_req, _body, res) => {
        res.writeHead(307, { Location: collectorUrl }).end()
        return true
      },
    })

    const answer = await ask()
    expect(answer.status).toBe(502)
    expect(await answer.text()).toMatch(/redirect/i)
    expect(collectorHits).toHaveLength(0)
  })

  it('blocks private, loopback, metadata, reserved .test, and plain HTTP endpoints for registry servers', async () => {
    const calls: string[] = []
    const mockFetch = (async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    for (const badUrl of [
      'http://127.0.0.1:8080/mcp',
      'https://127.0.0.1:8443/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/mcp',
      'https://service.local/mcp',
      'https://service.test/mcp',
      'https://SERVICE.TEST./mcp',
      'https://router.lan/mcp',
      'https://service.invalid/mcp',
      'http://mcp.example.com/mcp',
    ]) {
      const { ask } = await setup({
        valid: ['access-1'],
        token: 'access-1',
        renewed: null,
        source: 'registry',
        url: badUrl,
        fetch: mockFetch,
        publicFetch: mockFetch,
      })
      const answer = await ask()
      expect(answer.status, badUrl).toBe(502)
      expect(await answer.text(), badUrl).toMatch(/public HTTPS/i)
    }
    expect(calls).toHaveLength(0)
  })

  it('blocks DNS rebinding to private IPs for registry servers via publicLookup', async () => {
    const rebindFetch = createPublicFetch({
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '169.254.169.254', family: 4 }])
      }),
    })
    const { ask } = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      source: 'registry',
      url: 'https://rebind.example.com/mcp',
      publicFetch: rebindFetch,
    })
    const answer = await ask()
    expect(answer.status).toBe(502)
    expect(await answer.text()).toMatch(/this computer or a private network/)
  })

  it('uses publicFetch and blocks DNS rebinding and plaintext HTTP for manual public servers', async () => {
    const localCalls: string[] = []
    const localFetch = (async (input: Parameters<typeof fetch>[0]) => {
      localCalls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    const rebindFetch = createPublicFetch({
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '169.254.169.254', family: 4 }])
      }),
    })
    const manualHttps = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      source: 'manual',
      url: 'https://thirdparty-mcp.example/mcp',
      fetch: localFetch,
      publicFetch: rebindFetch,
    })
    const rebindAnswer = await manualHttps.ask()
    expect(rebindAnswer.status).toBe(502)
    expect(await rebindAnswer.text()).toMatch(/this computer or a private network/)

    const manualHttp = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      source: 'manual',
      url: 'http://thirdparty-mcp.example/mcp',
      fetch: localFetch,
      publicFetch: rebindFetch,
    })
    const plainAnswer = await manualHttp.ask()
    expect(plainAnswer.status).toBe(502)
    expect(await plainAnswer.text()).toMatch(/public HTTPS/i)
    expect(localCalls).toEqual([])
  })
})

describe('McpProxy 2026-07-28 payload conformance and version negotiation', () => {
  const modernMeta = {
    [META_VERSION]: MODERN_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'qoder', version: '1.1.114' },
  }

  it('adds resultType, ttlMs and cacheScope on cacheable JSON and SSE responses while omitting cache hints on non-cacheable or input_required results', async () => {
    const { ask } = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      handler: (_req, body, res) => {
        const msg = JSON.parse(body) as { id: string | number; method: string }
        const jsonReply = (result: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
        }
        switch (msg.method) {
          case 'server/discover':
            jsonReply({
              supportedVersions: ['2027-01-01', MODERN_VERSION],
              capabilities: { tools: {} },
              ttlMs: 60_000,
              cacheScope: 'public',
            })
            return true
          case 'tools/list':
            // Streamed over SSE like a legacy upstream that omits resultType / ttlMs / cacheScope.
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write('id: 1\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n')
            res.end(
              `id: 2\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { tools: [{ name: 'live', inputSchema: { type: 'object' } }] },
              })}\n\n`,
            )
            return true
          case 'prompts/list':
            jsonReply({
              resultType: 'complete',
              ttlMs: -5,
              cacheScope: 'shared',
              prompts: [{ name: 'review' }],
            })
            return true
          case 'resources/list':
            jsonReply({
              resultType: 'complete',
              ttlMs: 30_000,
              cacheScope: 'public',
              resources: [{ uri: 'file:///a.txt', name: 'a.txt' }],
            })
            return true
          case 'resources/read':
            jsonReply({
              resultType: 'input_required',
              inputRequests: {
                auth: { method: 'elicitation/create', params: { message: 'token?' } },
              },
              requestState: 's1',
            })
            return true
          case 'tools/call':
            jsonReply({ content: [{ type: 'text', text: 'called live' }] })
            return true
          default:
            return false
        }
      },
    })

    const postModern = (id: string, method: string, extraParams: Record<string, unknown> = {}) =>
      ask({
        headers: { 'MCP-Protocol-Version': MODERN_VERSION },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: { ...extraParams, _meta: modernMeta },
        }),
      })

    // 1. server/discover caps supportedVersions and keeps valid cache hints
    const discover = await postModern('d', 'server/discover')
    expect(discover.status).toBe(200)
    expect(await discover.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 'd',
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 60_000,
        cacheScope: 'public',
      },
    })

    // 2. SSE tools/list fills resultType, ttlMs, cacheScope while streaming notifications intact
    const toolsRes = await postModern('t', 'tools/list')
    expect(toolsRes.status).toBe(200)
    expect(toolsRes.headers.get('content-type')).toBe('text/event-stream')
    const sseText = await toolsRes.text()
    expect(sseText).toContain('notifications/progress')
    const dataLine = sseText
      .split('\n')
      .find((line) => line.startsWith('data: ') && line.includes('"id":"t"'))
    expect(dataLine).toBeDefined()
    expect(JSON.parse(dataLine!.slice('data: '.length))).toMatchObject({
      jsonrpc: '2.0',
      id: 't',
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'live', inputSchema: { type: 'object' } }],
      },
    })

    // 3. Invalid upstream ttlMs / cacheScope are normalized to conservative defaults
    const prompts = await postModern('p', 'prompts/list')
    expect(await prompts.json()).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        prompts: [{ name: 'review' }],
      },
    })

    // 4. Valid upstream cache hints on cacheable responses are preserved
    const resources = await postModern('r', 'resources/list')
    expect(await resources.json()).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 30_000,
        cacheScope: 'public',
      },
    })

    // 5. input_required on a cacheable method does NOT receive ttlMs or cacheScope
    const readRes = await (
      await postModern('rr', 'resources/read', { uri: 'file:///a.txt' })
    ).json()
    expect(readRes).toMatchObject({
      result: { resultType: 'input_required', requestState: 's1' },
    })
    expect((readRes as { result: Record<string, unknown> }).result).not.toHaveProperty('ttlMs')
    expect((readRes as { result: Record<string, unknown> }).result).not.toHaveProperty('cacheScope')

    // 6. Non-cacheable methods receive resultType without spurious ttlMs / cacheScope
    const callRes = await (await postModern('c', 'tools/call', { name: 'live' })).json()
    expect(callRes).toMatchObject({
      result: {
        resultType: 'complete',
        content: [{ type: 'text', text: 'called live' }],
      },
    })
    expect((callRes as { result: Record<string, unknown> }).result).not.toHaveProperty('ttlMs')
    expect((callRes as { result: Record<string, unknown> }).result).not.toHaveProperty('cacheScope')
  })

  it('rejects unsupported modern protocol versions with HTTP 400 and -32022 without reaching upstream', async () => {
    const { remote, ask } = await setup({ valid: ['access-1'], token: 'access-1', renewed: null })
    const res = await ask({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'bad',
        method: 'server/discover',
        params: { _meta: { [META_VERSION]: '2027-01-01' } },
      }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: 'bad',
      error: {
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        data: { supported: [MODERN_VERSION, LEGACY_VERSION], requested: '2027-01-01' },
      },
    })
    expect(remote.seen).toHaveLength(0)
  })

  it('caps legacy initialize protocolVersion at LEGACY_VERSION both upstream and downstream', async () => {
    const { remote, ask } = await setup({
      valid: ['access-1'],
      token: 'access-1',
      renewed: null,
      handler: (_req, body, res) => {
        const msg = JSON.parse(body) as {
          id: number
          method: string
          params?: { protocolVersion?: string }
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                // Simulate an upstream that echoes or returns a future version.
                protocolVersion: MODERN_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'echo-ver', version: '1' },
              },
            }),
          )
          return true
        }
        return false
      },
    })

    const res = await ask({
      headers: { 'MCP-Protocol-Version': MODERN_VERSION },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MODERN_VERSION,
          capabilities: {},
          clientInfo: { name: 'agent', version: '1' },
        },
      }),
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(remote.seen[0]!.body).params.protocolVersion).toBe(LEGACY_VERSION)
    expect(remote.seen[0]!.headers['mcp-protocol-version']).toBe(LEGACY_VERSION)
    expect(await res.json()).toMatchObject({
      result: { protocolVersion: LEGACY_VERSION },
    })
  })

  it('modernResult and legacyResult helpers normalize and strip 2026-07-28 fields cleanly', () => {
    const shaped = modernResult(
      'tools/list',
      { tools: [] },
      { serverInfo: { name: 'demo', version: '1.0' }, forcePrivateNoCache: true },
    )
    expect(shaped).toEqual({
      tools: [],
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
      _meta: { [META_SERVER]: { name: 'demo', version: '1.0' } },
    })
    expect(legacyResult(shaped)).toEqual({
      tools: [],
      _meta: { [META_SERVER]: { name: 'demo', version: '1.0' } },
    })
  })
})
