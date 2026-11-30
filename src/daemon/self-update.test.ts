import { generateKeyPairSync, sign as signMessage } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { AppUpdateStatus } from '@shared/agent-host'
import { createLogger } from '../core/log'
import { DaemonSelfUpdater } from './self-update'
import { updateFileMessage } from './update'

const ORIGIN = 'https://releases.test'
const INSTALLED_BUNDLE = '/home/dev/.local/share/sarto/versions/0.3.4/daemon'
const SCRIPT = '#!/bin/sh\necho ok\n'
const SCRIPT_BYTES = Buffer.from(SCRIPT, 'utf8')

function keyPair(): { raw: string; sign(message: Buffer): string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  return {
    raw: Buffer.from(spki.subarray(spki.length - 32)).toString('base64'),
    sign: (message) => signMessage(null, message, privateKey).toString('base64'),
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('DaemonSelfUpdater', () => {
  it('returns null for bundled app or dev checkout paths', () => {
    const base = {
      version: '0.3.5',
      platform: 'linux' as const,
      arch: 'x64',
      dataPath: '/tmp/sarto-data',
      env: {},
      service: true,
      fetch: vi.fn<typeof fetch>(),
      log: createLogger('test-self-update'),
      onStatus: vi.fn(),
    }
    expect(
      DaemonSelfUpdater.create({
        ...base,
        bundleDir: '/Applications/Sarto.app/Contents/Resources/runtime/daemon',
      }),
    ).toBeNull()
    expect(
      DaemonSelfUpdater.create({ ...base, bundleDir: '/Users/dev/Sarto/out/daemon' }),
    ).toBeNull()
    expect(DaemonSelfUpdater.create({ ...base, bundleDir: INSTALLED_BUNDLE })).not.toBeNull()
  })

  it('checks signed latest-daemon.json and transitions checking -> available or idle', async () => {
    const signer = keyPair()
    const sha = 'a'.repeat(64)
    let manifestVersion = '0.3.5'
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      const body = JSON.stringify({
        version: manifestVersion,
        channel: 'stable',
        tag: `daemon-v${manifestVersion}`,
        files: [
          {
            platform: 'linux',
            arch: 'x64',
            name: 'sarto-daemon-linux-x64.tar.gz',
            sha256: sha,
          },
        ],
      })
      if (url === `${ORIGIN}/latest/download/latest-daemon.json`) return new Response(body)
      if (url === `${ORIGIN}/latest/download/latest-daemon.json.sig`) {
        return new Response(
          `${signer.sign(updateFileMessage('latest-daemon.json', Buffer.from(body)))}\n`,
        )
      }
      return new Response('not found', { status: 404 })
    }

    const events: AppUpdateStatus[] = []
    let clock = 1_000
    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: { SARTO_RELEASES_URL: ORIGIN },
      service: true,
      fetch: fetchImpl,
      log: createLogger('test-self-update'),
      releaseKeys: [signer.raw],
      now: () => (clock += 10),
      onStatus: (status) => events.push(status),
    })!

    expect(updater.status()).toMatchObject({
      currentVersion: '0.3.4',
      state: 'idle',
      mode: 'install',
      canInstall: true,
    })

    const initial = updater.request('check')
    expect(initial.accepted).toBe(true)
    expect(initial.status.state).toBe('checking')
    // Coalesces concurrent check while already checking.
    expect(updater.request('check').status.state).toBe('checking')

    await waitFor(() => updater.status().state === 'available')
    expect(updater.status()).toMatchObject({
      state: 'available',
      availableVersion: '0.3.5',
      mode: 'install',
      canInstall: true,
    })

    // Already up to date settles back to idle with strictly newer updatedAt.
    manifestVersion = '0.3.4'
    const beforeUpToDate = updater.status().updatedAt
    const second = updater.request('check')
    expect(second.accepted).toBe(true)
    expect(second.status.state).toBe('checking')
    await waitFor(() => updater.status().state === 'idle')
    expect(updater.status().updatedAt).toBeGreaterThan(beforeUpToDate)
    expect(updater.status().availableVersion).toBeUndefined()
    expect(events.map((e) => e.state)).toEqual(['checking', 'available', 'checking', 'idle'])
    updater.stop()
  })

  it('reports error on invalid manifest signature instead of claiming up to date', async () => {
    const trusted = keyPair()
    const untrusted = keyPair()
    const body = JSON.stringify({ version: '0.3.5', channel: 'stable', tag: 'v0.3.5' })
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === `${ORIGIN}/latest/download/latest-daemon.json`) return new Response(body)
      if (url === `${ORIGIN}/latest/download/latest-daemon.json.sig`) {
        return new Response(
          `${untrusted.sign(updateFileMessage('latest-daemon.json', Buffer.from(body)))}\n`,
        )
      }
      return new Response('not found', { status: 404 })
    }

    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: { SARTO_RELEASES_URL: ORIGIN },
      service: true,
      fetch: fetchImpl,
      log: createLogger('test-self-update'),
      releaseKeys: [trusted.raw],
      onStatus: vi.fn(),
    })!

    updater.request('check')
    await waitFor(() => updater.status().state === 'error')
    expect(updater.status().error).toContain('Signature verification failed')
    updater.stop()
  })

  it('refuses remote install when running in foreground without a service', () => {
    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: {},
      service: false,
      fetch: vi.fn<typeof fetch>(),
      log: createLogger('test-self-update'),
      onStatus: vi.fn(),
    })!

    expect(updater.status()).toMatchObject({ mode: 'link', canInstall: false })
    const answer = updater.request('install')
    expect(answer.accepted).toBe(false)
    expect(answer.reason).toBe('install_unavailable')
    updater.stop()
  })

  it('runs verified install.sh with --no-service and hands off restart outside the service', async () => {
    const signer = keyPair()
    const linuxSha = 'b'.repeat(64)
    const darwinSha = 'c'.repeat(64)
    const manifestBody = JSON.stringify({
      version: '0.3.6',
      channel: 'stable',
      tag: 'daemon-v0.3.6',
      files: [
        {
          platform: 'linux',
          arch: 'x64',
          name: 'sarto-daemon-linux-x64.tar.gz',
          sha256: linuxSha,
        },
        {
          platform: 'darwin',
          arch: 'arm64',
          name: 'sarto-daemon-darwin-arm64.tar.gz',
          sha256: darwinSha,
        },
      ],
    })
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === `${ORIGIN}/latest/download/latest-daemon.json`) return new Response(manifestBody)
      if (url === `${ORIGIN}/latest/download/latest-daemon.json.sig`) {
        return new Response(
          `${signer.sign(updateFileMessage('latest-daemon.json', Buffer.from(manifestBody)))}\n`,
        )
      }
      if (url === `${ORIGIN}/download/daemon-v0.3.6/install.sh`) return new Response(SCRIPT)
      if (url === `${ORIGIN}/download/daemon-v0.3.6/install.sh.sig`) {
        return new Response(`${signer.sign(updateFileMessage('install.sh', SCRIPT_BYTES))}\n`)
      }
      return new Response('not found', { status: 404 })
    }

    const events: AppUpdateStatus[] = []
    const runInstall = vi.fn(
      async (_script: string, _args: string[], onProgress: (pct: number) => void) => {
        onProgress(45)
        onProgress(90)
        return { code: 0, diagnostic: '' }
      },
    )
    const verifyInstalledBinary = vi.fn(async () => {})
    const handoffRestart = vi.fn(async () => {})

    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: { SARTO_RELEASES_URL: ORIGIN },
      service: true,
      fetch: fetchImpl,
      log: createLogger('test-self-update'),
      releaseKeys: [signer.raw],
      flushMs: 0,
      restartTimeoutMs: 50,
      runInstall,
      verifyInstalledBinary,
      handoffRestart,
      onStatus: (status) => events.push(status),
    })!

    const accepted = updater.request('install')
    expect(accepted.accepted).toBe(true)
    expect(accepted.status.state).toBe('downloading')

    await waitFor(() => handoffRestart.mock.calls.length === 1)
    expect(runInstall).toHaveBeenCalledWith(
      SCRIPT,
      ['--version', '0.3.6', '--tag', 'daemon-v0.3.6', '--sha256', linuxSha, '--no-service'],
      expect.any(Function),
    )
    expect(verifyInstalledBinary).toHaveBeenCalledWith(
      '/home/dev/.local/share/sarto/versions/0.3.6/bin/sarto',
    )
    expect(handoffRestart).toHaveBeenCalledWith(
      '/home/dev/.local/share/sarto/versions/0.3.6/bin/sarto',
    )
    expect(events.map((e) => `${e.state}:${e.progress ?? '-'}`)).toEqual([
      'downloading:10',
      'downloading:25',
      'downloading:45',
      'downloading:90',
      'restarting:-',
    ])

    // If the old daemon is still alive past the safety timeout, surface an error instead of spinning.
    await waitFor(() => updater.status().state === 'error')
    expect(updater.status().error).toContain('did not restart in time')
    updater.stop()
  })

  it('surfaces installer failure without invoking restart handoff', async () => {
    const handoffRestart = vi.fn(async () => {})
    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: {},
      service: true,
      fetch: vi.fn<typeof fetch>(),
      log: createLogger('test-self-update'),
      flushMs: 0,
      prepareRelease: async () => ({
        version: '0.3.6',
        tag: 'v0.3.6',
        script: SCRIPT,
        pinnedSha256: ['d'.repeat(64)],
      }),
      runInstall: async () => ({
        code: 1,
        diagnostic: 'sarto install: checksum mismatch',
      }),
      handoffRestart,
      onStatus: vi.fn(),
    })!

    updater.request('install')
    await waitFor(() => updater.status().state === 'error')
    expect(updater.status().error).toBe('sarto install: checksum mismatch')
    expect(handoffRestart).not.toHaveBeenCalled()
    updater.stop()
  })

  it('rejects 404 on latest-daemon.json instead of running install.sh without --sha256', async () => {
    const signer = keyPair()
    const runInstall = vi.fn(async () => ({ code: 0, diagnostic: '' }))
    const handoffRestart = vi.fn(async () => {})
    const urls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      urls.push(url)
      if (url === `${ORIGIN}/latest`) {
        return new Response(null, { status: 302, headers: { location: `${ORIGIN}/tag/v0.3.6` } })
      }
      if (url === `${ORIGIN}/download/v0.3.6/install.sh`) return new Response(SCRIPT)
      if (url === `${ORIGIN}/download/v0.3.6/install.sh.sig`) {
        return new Response(`${signer.sign(updateFileMessage('install.sh', SCRIPT_BYTES))}\n`)
      }
      return new Response('not found', { status: 404 })
    }

    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: { SARTO_RELEASES_URL: ORIGIN },
      service: true,
      fetch: fetchImpl,
      log: createLogger('test-self-update'),
      releaseKeys: [signer.raw],
      flushMs: 0,
      runInstall,
      handoffRestart,
      onStatus: vi.fn(),
    })!

    updater.request('check')
    await waitFor(() => updater.status().state === 'error')
    expect(urls).toEqual([`${ORIGIN}/latest/download/latest-daemon.json`])

    updater.request('install')
    await waitFor(() => updater.status().state === 'error')
    expect(runInstall).not.toHaveBeenCalled()
    expect(handoffRestart).not.toHaveBeenCalled()
    expect(urls.some((url) => url === `${ORIGIN}/latest`)).toBe(false)
    updater.stop()
  })

  it('refuses to run install.sh when prepared release has no pinned checksums', async () => {
    const runInstall = vi.fn(async () => ({ code: 0, diagnostic: '' }))
    const handoffRestart = vi.fn(async () => {})
    const updater = DaemonSelfUpdater.create({
      version: '0.3.4',
      platform: 'linux',
      arch: 'x64',
      bundleDir: INSTALLED_BUNDLE,
      dataPath: '/tmp/sarto-data',
      env: {},
      service: true,
      fetch: vi.fn<typeof fetch>(),
      log: createLogger('test-self-update'),
      flushMs: 0,
      prepareRelease: async () => ({
        version: '0.3.6',
        tag: 'v0.3.6',
        script: SCRIPT,
        pinnedSha256: [],
      }),
      runInstall,
      handoffRestart,
      onStatus: vi.fn(),
    })!

    updater.request('install')
    await waitFor(() => updater.status().state === 'error')
    expect(runInstall).not.toHaveBeenCalled()
    expect(handoffRestart).not.toHaveBeenCalled()
    updater.stop()
  })
})
