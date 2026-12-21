import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import {
  allowsLocalMcpFetch,
  createGuardedOAuthFetch,
  createPublicFetch,
  McpEndpointError,
  stripCrossOriginHeaders,
} from './mcp-fetch'
import {
  classifyHost,
  isLoopbackHostLike,
  isLoopbackOrUnspecifiedHost,
  isPrivateNetworkHost,
  isPublicAddress,
  isPublicHost,
  publicLookup,
} from './network-host'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})

describe('classifyHost and isPublicHost canonical IP and reserved-hostname guards', () => {
  it('classifies all loopback IPv4, IPv6, IPv4-mapped, shorthand, and localhost forms', () => {
    const loopbackCases = [
      ['127.0.0.1', '127.0.0.1', 4],
      ['127.0.0.2', '127.0.0.2', 4],
      ['127.255.255.254', '127.255.255.254', 4],
      ['127.1', '127.0.0.1', 4],
      ['127.0.1', '127.0.0.1', 4],
      ['0177.0.0.1', '127.0.0.1', 4],
      ['0x7f.0.0.1', '127.0.0.1', 4],
      ['0x7f000001', '127.0.0.1', 4],
      ['2130706433', '127.0.0.1', 4],
      ['127.0.0.1.', '127.0.0.1', 4],
      ['::1', '::1', 6],
      ['[::1]', '::1', 6],
      ['0:0:0:0:0:0:0:1', '::1', 6],
      ['[0:0:0:0:0:0:0:1]', '::1', 6],
      ['0000:0000:0000:0000:0000:0000:0000:0001', '::1', 6],
      ['::1%lo0', '::1', 6],
      ['::ffff:127.0.0.1', '127.0.0.1', 4],
      ['[::ffff:127.0.0.1]', '127.0.0.1', 4],
      ['::ffff:127.0.0.2', '127.0.0.2', 4],
      ['::ffff:7f00:1', '127.0.0.1', 4],
      ['[::ffff:7f00:1]', '127.0.0.1', 4],
      ['0:0:0:0:0:ffff:7f00:0001', '127.0.0.1', 4],
      ['localhost', null, null],
      ['LOCALHOST', null, null],
      ['localhost.', null, null],
      ['a.localhost', null, null],
      ['a.b.localhost.', null, null],
    ] as const

    for (const [input, canonicalIp, family] of loopbackCases) {
      const result = classifyHost(input)
      expect(result.kind, input).toBe('loopback')
      expect(result.canonicalIp, input).toBe(canonicalIp)
      expect(result.family, input).toBe(family)
      expect(isLoopbackHostLike(input), input).toBe(true)
      expect(isLoopbackOrUnspecifiedHost(input), input).toBe(true)
      expect(isPrivateNetworkHost(input), input).toBe(true)
      expect(isPublicHost(input), input).toBe(false)
    }
  })

  it('classifies unspecified, private LAN, link-local, CGNAT, special, and malformed hosts safely', () => {
    for (const unspec of ['0.0.0.0', '0', '0.0.0.1', '::', '[::]', '::ffff:0.0.0.0']) {
      expect(classifyHost(unspec).kind, unspec).toBe('unspecified')
      expect(isLoopbackOrUnspecifiedHost(unspec), unspec).toBe(true)
      expect(isPublicHost(unspec), unspec).toBe(false)
    }
    for (const lan of ['10.0.0.1', '172.16.0.1', '192.168.1.50', 'fc00::1', 'fd12::1']) {
      expect(classifyHost(lan).kind, lan).toBe('private-lan')
      expect(isPublicHost(lan), lan).toBe(false)
    }
    for (const ll of ['169.254.169.254', '2852039166', '::ffff:169.254.169.254', 'fe80::1%en0']) {
      expect(classifyHost(ll).kind, ll).toBe('link-local')
      expect(isPublicHost(ll), ll).toBe(false)
    }
    for (const cgnat of ['100.64.0.1', '100.100.100.200', '::ffff:100.100.100.200']) {
      expect(classifyHost(cgnat).kind, cgnat).toBe('cgnat')
      expect(isPublicHost(cgnat), cgnat).toBe(false)
    }
    // 198.18.0.0/15 stays public for fake-IP proxy modes.
    expect(isPublicAddress('198.18.0.12')).toBe(true)
    expect(isPublicHost('198.18.0.12')).toBe(true)
    expect(isPublicAddress('192.0.0.1')).toBe(false)

    // Deprecated/non-standard embeddings, special IPv6 ranges, and zone IDs are never public.
    expect(isPublicHost('::127.0.0.1')).toBe(false)
    expect(isPublicHost('::ffff:0:127.0.0.1')).toBe(false)
    expect(isPublicHost('64:ff9b::169.254.169.254')).toBe(false)
    for (const specialV6 of [
      '64:ff9b:1::1',
      '64:ff9b:1::169.254.169.254',
      '64:ff9b:1:abcd::1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
      '2002::1',
      '100::',
      '100::1',
      '2001:db8::1',
      '2001:db8:abcd::42',
    ]) {
      expect(classifyHost(specialV6).kind, specialV6).toBe('special')
      expect(isPublicHost(specialV6), specialV6).toBe(false)
      expect(isPublicAddress(specialV6), specialV6).toBe(false)
      expect(isPrivateNetworkHost(specialV6), specialV6).toBe(true)
    }
    expect(isPublicHost('100:0:0:1::1')).toBe(true)
    expect(isPublicHost('2606:4700:4700::1111%en0')).toBe(false)
    expect(isPublicHost('2606:4700:4700::1111')).toBe(true)
    expect(isPublicHost('::ffff:8.8.8.8')).toBe(true)

    for (const bad of ['', ' 127.0.0.1', '127.0.0.256', '[127.0.0.1]', 'localhost..', 'fe80::1%']) {
      expect(classifyHost(bad).kind, bad).toBe('invalid')
      expect(isPublicHost(bad), bad).toBe(false)
      expect(isPrivateNetworkHost(bad), bad).toBe(false)
    }
  })

  it('blocks reserved .test, .local, .internal, .arpa, .invalid, LAN, and single-label hostnames', () => {
    for (const host of [
      'localhost',
      'app.localhost',
      'printer.local',
      'metadata.google.internal',
      'host.docker.internal',
      'box.localdomain',
      'router.home.arpa',
      '1.0.0.127.in-addr.arpa',
      '1.0.0.0.ip6.arpa',
      'resolver.arpa',
      'test',
      'service.test',
      'SERVICE.TEST.',
      'sub.service.test',
      'router.lan',
      'nas.home',
      'git.corp',
      'wiki.intranet',
      'api.private',
      'box.localnet',
      'intranet',
      'service.onion',
      'api.proxy-only.invalid',
      'bar.alt',
      '127.1',
      '2606:4700:4700::1111%en0',
      '::ffff:0:127.0.0.1',
    ]) {
      expect(isPublicHost(host), host).toBe(false)
    }

    for (const host of [
      'example.com',
      'localhost.example.com',
      'local.example.com',
      'internal.example.com',
      'test.example.com',
      'api.proxy-only.example',
      '8.8.8.8',
    ]) {
      expect(isPublicHost(host), host).toBe(true)
    }
  })

  it('rejects reserved .test hosts in publicLookup before invoking DNS resolution', async () => {
    const resolve = vi.fn((_hostname, _options, callback) =>
      callback(null, [{ address: '198.18.0.12', family: 4 }]),
    )
    const lookup = publicLookup(resolve)
    const error = await new Promise<NodeJS.ErrnoException | null>((resolvePromise) => {
      lookup('service.test', { all: true }, (failure) => resolvePromise(failure))
    })
    expect(error?.code).toBe('EACCES')
    expect(error?.message).toContain('this computer or a private network')
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('allowsLocalMcpFetch', () => {
  const makeServer = (
    source: MarketServer['source'],
    url: string,
  ): Pick<MarketServer, 'id' | 'source' | 'spec'> => ({
    id: `${source}:test`,
    source,
    spec: { type: 'http', transport: 'streamable-http', url, headers: [] },
  })

  it('allows local fetch only for manual HTTP servers targeting non-public hosts', () => {
    for (const localUrl of [
      'http://127.0.0.1:8080/mcp',
      'http://localhost:3000/mcp',
      'http://[::1]:8080/mcp',
      'http://192.168.1.50:3000/mcp',
      'https://mcp.local/mcp',
      'http://devbox.internal/mcp',
    ]) {
      expect(allowsLocalMcpFetch(makeServer('manual', localUrl)), localUrl).toBe(true)
      expect(allowsLocalMcpFetch(makeServer('registry', localUrl)), `registry:${localUrl}`).toBe(
        false,
      )
    }

    for (const publicOrBadUrl of [
      'https://thirdparty-mcp.example/mcp',
      'http://thirdparty-mcp.example/mcp',
      'https://mcp.notion.com/mcp',
      'file:///etc/passwd',
      'http://a..b/mcp',
      'not-a-url',
    ]) {
      expect(allowsLocalMcpFetch(makeServer('manual', publicOrBadUrl)), publicOrBadUrl).toBe(false)
    }

    expect(
      allowsLocalMcpFetch({
        id: 'manual:stdio',
        source: 'manual',
        spec: { type: 'stdio', command: 'mcp-server', args: [], env: [] },
      }),
    ).toBe(false)
  })
})

describe('createPublicFetch, createGuardedOAuthFetch, and stripCrossOriginHeaders', () => {
  it('strips custom secret headers while keeping safe standard headers', () => {
    const headers = new Headers({
      Authorization: 'Bearer secret',
      'X-API-Key': 'vault-key',
      'X-Auth-Token': 'vault-token',
      Cookie: 'sid=1',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
    stripCrossOriginHeaders(headers)
    expect([...headers.keys()].sort()).toEqual(['accept', 'content-type'])
  })

  it('rejects reserved .test hosts in createPublicFetch before touching an HTTPS proxy', async () => {
    const tunnels: string[] = []
    const proxy = http.createServer((_req, res) => {
      res.writeHead(405).end()
    })
    proxy.on('connect', (req, socket) => {
      tunnels.push(req.url ?? '')
      socket.destroy()
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          proxy.closeAllConnections()
          proxy.close(() => resolve())
        }),
    )
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`

    const publicFetch = createPublicFetch({
      env: () => ({ HTTPS_PROXY: proxyUrl }),
      platform: 'linux',
    })
    for (const url of [
      'https://service.test/mcp',
      'https://SERVICE.TEST./mcp',
      'https://router.lan/mcp',
      'https://service.invalid/mcp',
      'https://metadata.google.internal/computeMetadata/v1/',
      'http://public.example/mcp',
    ]) {
      await expect(publicFetch(url), url).rejects.toThrow(McpEndpointError)
      await expect(publicFetch(url), url).rejects.toThrow(/public HTTPS/i)
    }
    expect(tunnels).toEqual([])
  })

  it('blocks DNS rebinding via publicLookup in createPublicFetch', async () => {
    const publicFetch = createPublicFetch({
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '127.0.0.1', family: 4 }])
      }),
    })
    await expect(publicFetch('https://rebind.example.com/mcp')).rejects.toThrow(McpEndpointError)
    await expect(publicFetch('https://rebind.example.com/mcp')).rejects.toThrow(
      /this computer or a private network/,
    )
  })

  it('createGuardedOAuthFetch rejects redirects to .test and strips cross-origin secret headers', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const mockFetch = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = String(input)
      seen.push({ url, headers: Object.fromEntries(new Headers(init.headers)) })
      if (url === 'https://auth.example.com/start') {
        return new Response('', {
          status: 307,
          headers: { Location: 'https://idp.example.com/finish' },
        })
      }
      if (url === 'https://auth.example.com/bad-redirect') {
        return new Response('', {
          status: 302,
          headers: { Location: 'https://service.test/private' },
        })
      }
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    const guarded = createGuardedOAuthFetch(mockFetch, { allowLocalFetch: false })
    const res = await guarded('https://auth.example.com/start', {
      method: 'POST',
      headers: {
        Authorization: 'Basic secret',
        'X-API-Key': 'vault-key',
        Accept: 'application/json',
      },
      body: 'grant_type=refresh_token',
    })
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.headers.authorization).toBe('Basic secret')
    expect(seen[0]!.headers['x-api-key']).toBe('vault-key')
    expect(seen[1]!.headers.authorization).toBeUndefined()
    expect(seen[1]!.headers['x-api-key']).toBeUndefined()
    expect(seen[1]!.headers.accept).toBe('application/json')

    await expect(guarded('https://auth.example.com/bad-redirect')).rejects.toThrow(/public HTTPS/i)
    expect(seen.some((entry) => entry.url.includes('service.test'))).toBe(false)
  })
})
