import { describe, expect, it } from 'vitest'
import { applyTerminalProxy } from './shell'

describe('applyTerminalProxy', () => {
  it('leaves environment unchanged when proxy mode is environment', () => {
    const base = { PATH: '/usr/bin', HTTPS_PROXY: 'http://existing:8080' }
    expect(applyTerminalProxy(base, { mode: 'environment' }, 'darwin')).toBe(base)
  })

  it('injects custom HTTP/HTTPS proxy with loopback NO_PROXY safeguard on POSIX', () => {
    const result = applyTerminalProxy(
      {
        PATH: '/usr/bin',
        http_proxy: 'http://old:1080',
        ALL_PROXY: 'socks5://old:1081',
      },
      { mode: 'custom', url: 'http://user:pass@127.0.0.1:7890', noProxy: '.internal, localhost' },
      'darwin',
    )
    expect(result.HTTP_PROXY).toBe('http://user:pass@127.0.0.1:7890')
    expect(result.HTTPS_PROXY).toBe('http://user:pass@127.0.0.1:7890')
    expect(result.http_proxy).toBe('http://user:pass@127.0.0.1:7890')
    expect(result.https_proxy).toBe('http://user:pass@127.0.0.1:7890')
    expect(result.ALL_PROXY).toBeUndefined()
    expect(result.all_proxy).toBeUndefined()
    expect(result.NO_PROXY).toBe('.internal,localhost,127.0.0.1,::1')
    expect(result.no_proxy).toBe('.internal,localhost,127.0.0.1,::1')
  })

  it('sets ALL_PROXY for SOCKS proxies and writes only upper-case vars on Windows', () => {
    const result = applyTerminalProxy(
      { SystemRoot: 'C:\\Windows', http_proxy: 'http://old:8080', No_Proxy: 'old.local' },
      { mode: 'custom', url: 'socks5://127.0.0.1:7891', noProxy: '' },
      'win32',
    )
    expect(result.HTTP_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(result.HTTPS_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(result.ALL_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(result.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(result.http_proxy).toBeUndefined()
    expect(result.https_proxy).toBeUndefined()
    expect(result.all_proxy).toBeUndefined()
    expect(result.no_proxy).toBeUndefined()
    expect(result.No_Proxy).toBeUndefined()
  })
})
