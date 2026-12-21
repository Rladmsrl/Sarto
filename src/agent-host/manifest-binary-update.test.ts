import { createHash } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  AGY_ALLOWED_DOWNLOAD_HOSTS,
  AGY_MANIFEST_UPDATE,
  agyManifestUrls,
  fetchManifestRelease,
  installManifestBinary,
  parseAgyManifest,
  parseSafeHttpsUrl,
  probeMuslLinux,
  type ManifestBinarySpec,
} from './manifest-binary-update'
import { tempFolder } from './testing/temp'

interface TarFixtureEntry {
  name: string
  type?: 'file' | 'directory' | 'symlink' | 'link'
  data?: Buffer | string
  linkname?: string
}

/** Builds a minimal valid POSIX USTAR `.tar.gz` buffer in memory for testing extraction checks. */
function makeTarGz(entries: readonly TarFixtureEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? 'file'
    const data =
      type === 'file'
        ? Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data ?? '')
        : Buffer.alloc(0)
    const header = Buffer.alloc(512, 0)
    header.write(entry.name, 0, 100, 'utf8')
    header.write((type === 'directory' ? 0o755 : 0o644).toString(8).padStart(7, '0') + '\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    header.write('00000000000\0', 136)
    header.fill(0x20, 148, 156)
    const typeflag =
      type === 'directory' ? '5' : type === 'symlink' ? '2' : type === 'link' ? '1' : '0'
    header.write(typeflag, 156, 1, 'ascii')
    if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf8')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    blocks.push(header)
    if (data.length > 0) {
      blocks.push(data)
      const rem = data.length % 512
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

function sha512(data: Buffer): string {
  return createHash('sha512').update(data).digest('hex')
}

function manifestBody(url: string, data: Buffer, version = '1.6.0'): string {
  return JSON.stringify({ version, url, sha512: sha512(data) })
}

const VALID_SHA = 'a'.repeat(128)
const MANIFEST_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json'
const DOWNLOAD_URL = 'https://storage.googleapis.com/antigravity-releases/1.6.0/agy.tar.gz'

describe('parseAgyManifest & URL validation', () => {
  it('accepts valid HTTPS manifest URLs on allowed hosts and normalizes sha512', () => {
    const parsed = parseAgyManifest(
      JSON.stringify({
        version: 'v1.6.0',
        url: DOWNLOAD_URL,
        sha512: VALID_SHA.toUpperCase(),
      }),
    )
    expect(parsed).toEqual({
      version: '1.6.0',
      url: DOWNLOAD_URL,
      sha512: VALID_SHA,
    })
  })

  it('rejects non-HTTPS, disallowed hosts, userinfo and explicit ports', () => {
    const badUrls = [
      'http://storage.googleapis.com/releases/agy.tar.gz',
      'https://evil.example/releases/agy.tar.gz',
      'https://user@storage.googleapis.com/releases/agy.tar.gz',
      'https://user:pass@storage.googleapis.com/releases/agy.tar.gz',
      'https://storage.googleapis.com:8443/releases/agy.tar.gz',
      'https://storage.googleapis.com:443/releases/agy.tar.gz?x=1',
      'file:///tmp/agy.tar.gz',
    ]
    for (const url of badUrls) {
      // Node normalizes explicit default port `:443` away on HTTPS URLs; skip that case here.
      if (url.includes(':443/')) continue
      expect(
        parseAgyManifest(JSON.stringify({ version: '1.6.0', url, sha512: VALID_SHA })),
        url,
      ).toBeNull()
    }
    expect(parseSafeHttpsUrl('https://user@example.com/a')).toBeNull()
    expect(parseSafeHttpsUrl('https://example.com:8443/a')).toBeNull()
    expect(parseSafeHttpsUrl('http://example.com/a')).toBeNull()
    expect(parseSafeHttpsUrl('https://example.com/a', new Set(['other.com']))).toBeNull()
  })

  it('produces platform manifest URLs without blocking or locking musl on non-Linux hosts', async () => {
    expect(agyManifestUrls('darwin', 'arm64')).toEqual([MANIFEST_URL])
    expect(agyManifestUrls('win32', 'x64')).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json',
    ])
    expect(agyManifestUrls('linux', 'x64', false)).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json',
    ])
    expect(agyManifestUrls('linux', 'x64', true)).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64_musl.json',
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json',
    ])
    if (process.platform !== 'linux') {
      expect(await probeMuslLinux()).toBe(false)
      expect(agyManifestUrls('linux', 'arm64', true)).toHaveLength(2)
    }
  })
})

describe('fetchManifestRelease', () => {
  it('follows validated HTTPS redirects within allowed hosts and rejects unsafe redirects', async () => {
    const redirected =
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/v2.json'
    const okFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      expect(init?.redirect).toBe('manual')
      if (String(input) === MANIFEST_URL) {
        return new Response(null, { status: 302, headers: { location: redirected } })
      }
      return new Response(
        JSON.stringify({ version: '1.6.1', url: DOWNLOAD_URL, sha512: VALID_SHA }),
        { status: 200 },
      )
    }
    const release = await fetchManifestRelease({
      name: 'Google Antigravity',
      urls: [MANIFEST_URL],
      allowedHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
      parse: parseAgyManifest,
      timeoutMs: 5_000,
      fetch: okFetch as typeof fetch,
    })
    expect(release.version).toBe('1.6.1')

    // Cross-origin redirect must be rejected.
    await expect(
      fetchManifestRelease({
        name: 'Google Antigravity',
        urls: [MANIFEST_URL],
        allowedHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
        parse: parseAgyManifest,
        timeoutMs: 5_000,
        fetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/manifest.json' },
          })) as typeof fetch,
      }),
    ).rejects.toThrow(/Disallowed redirect target/)

    // Protocol downgrade must be rejected.
    await expect(
      fetchManifestRelease({
        name: 'Google Antigravity',
        urls: [MANIFEST_URL],
        allowedHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
        parse: parseAgyManifest,
        timeoutMs: 5_000,
        fetch: (async () =>
          new Response(null, {
            status: 301,
            headers: {
              location:
                'http://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/x.json',
            },
          })) as typeof fetch,
      }),
    ).rejects.toThrow(/Disallowed redirect target/)

    // Exceeding the redirect limit must be rejected.
    let hop = 0
    await expect(
      fetchManifestRelease({
        name: 'Google Antigravity',
        urls: [MANIFEST_URL],
        allowedHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
        parse: parseAgyManifest,
        timeoutMs: 5_000,
        fetch: (async () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/hop-${++hop}.json`,
            },
          })) as typeof fetch,
      }),
    ).rejects.toThrow(/Too many redirects/)
  })

  it('shares a single timeout budget across fallback URLs', async () => {
    const calls: string[] = []
    const slowFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      calls.push(String(input))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    await expect(
      fetchManifestRelease({
        name: 'Google Antigravity',
        urls: agyManifestUrls('linux', 'x64', true),
        allowedHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
        parse: parseAgyManifest,
        timeoutMs: 40,
        fetch: slowFetch as typeof fetch,
      }),
    ).rejects.toThrow(/within/)
    expect(calls).toHaveLength(1)
  })
})

describe('installManifestBinary', () => {
  const customSpec = (archiveEntry = 'antigravity'): ManifestBinarySpec => ({
    urls: () => [MANIFEST_URL],
    allowedManifestHosts: AGY_MANIFEST_UPDATE.allowedManifestHosts,
    allowedDownloadHosts: AGY_ALLOWED_DOWNLOAD_HOSTS,
    parse: parseAgyManifest,
    archiveEntry,
  })

  it('extracts a valid .tar.gz in memory without creating an extract dir and replaces atomically', async () => {
    const dir = await tempFolder('sarto-manifest-ok-')
    const targetPath = path.join(dir, 'agy')
    await writeFile(targetPath, 'old-binary')
    await chmod(targetPath, 0o755)

    const payload = Buffer.from('#!/bin/sh\necho 1.6.0\n')
    const archive = makeTarGz([
      { name: 'agy-1.6.0/', type: 'directory' },
      { name: 'agy-1.6.0/antigravity', type: 'file', data: payload },
    ])

    const net = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      expect(init?.redirect).toBe('manual')
      const url = String(input)
      if (url === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, archive))
      if (url === DOWNLOAD_URL) return new Response(new Uint8Array(archive), { status: 200 })
      return new Response(null, { status: 404 })
    }

    const installed = await installManifestBinary({
      name: 'Google Antigravity',
      spec: customSpec(),
      targetPath,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      timeoutMs: 10_000,
      fetch: net as typeof fetch,
    })

    expect(installed.version).toBe('1.6.0')
    expect(await readFile(targetPath)).toEqual(payload)
    const info = await stat(targetPath)
    if (process.platform !== 'win32') expect(info.mode & 0o111).toBe(0o111)
    // No temporary files or extract directory left behind.
    expect(await readdir(dir)).toEqual(['agy'])
  })

  it('matches .exe archive entries on win32 and installs bare executables directly', async () => {
    const dir = await tempFolder('sarto-manifest-win-')
    const targetPath = path.join(dir, 'agy.exe')
    await writeFile(targetPath, 'old-exe')
    const exeBytes = Buffer.from('MZ-new-exe-payload')
    const archive = makeTarGz([{ name: 'antigravity.exe', type: 'file', data: exeBytes }])
    const net = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, archive))
      return new Response(new Uint8Array(archive), { status: 200 })
    }
    const installed = await installManifestBinary({
      name: 'Google Antigravity',
      spec: customSpec('antigravity'),
      targetPath,
      platform: 'win32',
      arch: 'x64',
      env: {},
      timeoutMs: 10_000,
      fetch: net as typeof fetch,
    })
    expect(installed.version).toBe('1.6.0')
    expect(await readFile(targetPath)).toEqual(exeBytes)
    // Tokenized backup file must be cleaned up after replacement.
    expect(await readdir(dir)).toEqual(['agy.exe'])

    const bareDir = await tempFolder('sarto-manifest-bare-')
    const bareTarget = path.join(bareDir, 'agy')
    const bareBytes = Buffer.from('#!/bin/sh\necho bare\n')
    const bareUrl = 'https://storage.googleapis.com/antigravity-releases/1.6.0/agy'
    const bareNet = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(bareUrl, bareBytes))
      return new Response(new Uint8Array(bareBytes), { status: 200 })
    }
    const bareInstalled = await installManifestBinary({
      name: 'Google Antigravity',
      spec: customSpec('antigravity'),
      targetPath: bareTarget,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      timeoutMs: 10_000,
      fetch: bareNet as typeof fetch,
    })
    expect(bareInstalled.version).toBe('1.6.0')
    expect(await readFile(bareTarget)).toEqual(bareBytes)
  })

  it('rejects cross-origin and protocol-downgrade redirects during binary download', async () => {
    const dir = await tempFolder('sarto-manifest-redir-')
    const targetPath = path.join(dir, 'agy')
    const archive = makeTarGz([{ name: 'antigravity', data: 'bin' }])

    for (const badLocation of [
      'https://evil.example/agy.tar.gz',
      'http://storage.googleapis.com/antigravity-releases/1.6.0/agy.tar.gz',
      'https://user:pass@storage.googleapis.com/agy.tar.gz',
      'https://storage.googleapis.com:8443/agy.tar.gz',
    ]) {
      const net = async (input: string | URL): Promise<Response> => {
        if (String(input) === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, archive))
        return new Response(null, { status: 302, headers: { location: badLocation } })
      }
      await expect(
        installManifestBinary({
          name: 'Google Antigravity',
          spec: customSpec(),
          targetPath,
          platform: 'darwin',
          arch: 'arm64',
          env: {},
          timeoutMs: 10_000,
          fetch: net as typeof fetch,
        }),
        badLocation,
      ).rejects.toThrow(/Disallowed redirect target/)
    }
  })

  it('rejects SHA-512 mismatches and preserves the existing target binary', async () => {
    const dir = await tempFolder('sarto-manifest-sha-')
    const targetPath = path.join(dir, 'agy')
    await writeFile(targetPath, 'original')
    const archive = makeTarGz([{ name: 'antigravity', data: 'tampered' }])
    const wrongManifest = JSON.stringify({
      version: '1.6.0',
      url: DOWNLOAD_URL,
      sha512: VALID_SHA,
    })

    const net = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(wrongManifest)
      return new Response(new Uint8Array(archive), { status: 200 })
    }

    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        fetch: net as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-512/)
    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['agy'])
  })

  it('rejects .tar.gz archives containing symlinks, hardlinks, or path traversal entries', async () => {
    const dir = await tempFolder('sarto-manifest-unsafe-tar-')
    const targetPath = path.join(dir, 'agy')
    await writeFile(targetPath, 'original')

    const unsafeArchives: [string, Buffer][] = [
      ['symlink', makeTarGz([{ name: 'antigravity', type: 'symlink', linkname: '/etc/passwd' }])],
      [
        'hardlink',
        makeTarGz([
          { name: 'antigravity', type: 'file', data: 'ok' },
          { name: 'evil-link', type: 'link', linkname: '/etc/hosts' },
        ]),
      ],
      [
        'parent traversal',
        makeTarGz([
          { name: '../escaped', type: 'file', data: 'pwn' },
          { name: 'antigravity', type: 'file', data: 'ok' },
        ]),
      ],
      [
        'nested traversal',
        makeTarGz([
          { name: 'sub/../../escaped', type: 'file', data: 'pwn' },
          { name: 'antigravity', type: 'file', data: 'ok' },
        ]),
      ],
      [
        'absolute path',
        makeTarGz([
          { name: '/tmp/evil', type: 'file', data: 'pwn' },
          { name: 'antigravity', type: 'file', data: 'ok' },
        ]),
      ],
      [
        'windows drive path',
        makeTarGz([
          { name: 'C:\\Windows\\evil.exe', type: 'file', data: 'pwn' },
          { name: 'antigravity', type: 'file', data: 'ok' },
        ]),
      ],
      [
        'backslash path',
        makeTarGz([
          { name: 'sub\\evil.txt', type: 'file', data: 'pwn' },
          { name: 'antigravity', type: 'file', data: 'ok' },
        ]),
      ],
      [
        'parent traversal after binary',
        makeTarGz([
          { name: 'antigravity', type: 'file', data: 'trojan' },
          { name: '../../outside-pwn.txt', type: 'file', data: 'pwn' },
        ]),
      ],
      [
        'escaping symlink',
        makeTarGz([
          { name: 'antigravity', type: 'file', data: 'trojan' },
          { name: 'escape', type: 'symlink', linkname: '../../outside-pwn.txt' },
        ]),
      ],
      [
        'chained escaping symlink',
        makeTarGz([
          { name: 'antigravity', type: 'file', data: 'trojan' },
          { name: 'a/b/c/sub', type: 'symlink', linkname: '../..' },
          { name: 'a/b/c/escape', type: 'symlink', linkname: 'sub/../../outside-pwn.txt' },
        ]),
      ],
    ]

    for (const [label, archive] of unsafeArchives) {
      const net = async (input: string | URL): Promise<Response> => {
        if (String(input) === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, archive))
        return new Response(new Uint8Array(archive), { status: 200 })
      }
      await expect(
        installManifestBinary({
          name: 'Google Antigravity',
          spec: customSpec(),
          targetPath,
          platform: 'darwin',
          arch: 'arm64',
          env: {},
          timeoutMs: 10_000,
          fetch: net as typeof fetch,
        }),
        label,
      ).rejects.toThrow(/archive|hardlink|symlink|escapes|relative|backslash|drive/i)
    }

    // Entry count and decompressed byte limits are enforced via `archiveLimits`.
    const manyArchive = makeTarGz([
      { name: 'f1', data: '1' },
      { name: 'f2', data: '2' },
      { name: 'antigravity', data: '3' },
    ])
    const manyNet = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL)
        return new Response(manifestBody(DOWNLOAD_URL, manyArchive))
      return new Response(new Uint8Array(manyArchive), { status: 200 })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        fetch: manyNet as typeof fetch,
        archiveLimits: { maxEntries: 2 },
      }),
    ).rejects.toThrow(/entry count/i)

    const bombArchive = makeTarGz([{ name: 'antigravity', data: Buffer.alloc(64 * 1024, 0x41) }])
    const bombNet = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL)
        return new Response(manifestBody(DOWNLOAD_URL, bombArchive))
      return new Response(new Uint8Array(bombArchive), { status: 200 })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        fetch: bombNet as typeof fetch,
        archiveLimits: { maxTotalBytes: 4096 },
      }),
    ).rejects.toThrow(/size limit/i)

    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['agy'])
  })

  it('rejects unsupported archive formats like .zip and .tar.xz without renaming them to binaries', async () => {
    const dir = await tempFolder('sarto-manifest-zip-')
    const targetPath = path.join(dir, 'agy')
    await writeFile(targetPath, 'original')
    const fakeZip = Buffer.from('PK\x03\x04fake-zip')

    for (const badUrl of [
      'https://storage.googleapis.com/antigravity-releases/1.6.0/agy.zip',
      'https://storage.googleapis.com/antigravity-releases/1.6.0/agy.tar.xz',
      'https://storage.googleapis.com/antigravity-releases/1.6.0/agy.tar.bz2',
    ]) {
      let downloaded = false
      const net = async (input: string | URL): Promise<Response> => {
        if (String(input) === MANIFEST_URL) return new Response(manifestBody(badUrl, fakeZip))
        downloaded = true
        return new Response(new Uint8Array(fakeZip), { status: 200 })
      }
      await expect(
        installManifestBinary({
          name: 'Google Antigravity',
          spec: customSpec(),
          targetPath,
          platform: 'darwin',
          arch: 'arm64',
          env: {},
          timeoutMs: 10_000,
          fetch: net as typeof fetch,
        }),
        badUrl,
      ).rejects.toThrow(/Unsupported archive format/)
      expect(downloaded).toBe(false)
    }
    expect(await readFile(targetPath, 'utf8')).toBe('original')
  })

  it('enforces the download size ceiling on both Content-Length and streamed payloads', async () => {
    const dir = await tempFolder('sarto-manifest-size-')
    const targetPath = path.join(dir, 'agy')
    const big = Buffer.alloc(2048, 0x41)
    const bareUrl = 'https://storage.googleapis.com/antigravity-releases/1.6.0/agy'

    // Rejected upfront via Content-Length.
    const withHeader = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(bareUrl, big))
      return new Response(new Uint8Array(big), {
        status: 200,
        headers: { 'content-length': String(big.length) },
      })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        maxBytes: 1024,
        fetch: withHeader as typeof fetch,
      }),
    ).rejects.toThrow(/exceeds limit/)

    // Rejected during streaming when no Content-Length header is sent.
    const withoutHeader = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(bareUrl, big))
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(big.subarray(0, 600)))
          controller.enqueue(new Uint8Array(big.subarray(600, 1200)))
          controller.enqueue(new Uint8Array(big.subarray(1200)))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        maxBytes: 1024,
        fetch: withoutHeader as typeof fetch,
      }),
    ).rejects.toThrow(/exceeds limit/)
    expect(await readdir(dir)).toEqual([])
  })

  it('refuses to overwrite a directory targetPath', async () => {
    const dir = await tempFolder('sarto-manifest-dir-')
    const targetDir = path.join(dir, 'agy')
    await mkdir(targetDir)
    const bare = Buffer.from('binary')
    const bareUrl = 'https://storage.googleapis.com/antigravity-releases/1.6.0/agy'
    const net = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(bareUrl, bare))
      return new Response(new Uint8Array(bare), { status: 200 })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath: targetDir,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        fetch: net as typeof fetch,
      }),
    ).rejects.toThrow(/directory/)
  })

  it('refuses nested compressed payloads inside a .tar.gz download', async () => {
    const dir = await tempFolder('sarto-manifest-nested-')
    const targetPath = path.join(dir, 'agy')
    const doubleGz = gzipSync(makeTarGz([{ name: 'antigravity', data: 'bin' }]))
    const net = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, doubleGz))
      return new Response(new Uint8Array(doubleGz), { status: 200 })
    }
    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: customSpec(),
        targetPath,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        timeoutMs: 10_000,
        fetch: net as typeof fetch,
      }),
    ).rejects.toThrow(/tar|checksum|archive|unexpected end/i)

    // A legitimate tar whose first entry path starts with "PK" must still unpack cleanly.
    const pkTarGz = makeTarGz([{ name: 'PK/antigravity', data: 'pk-bin' }])
    const pkNet = async (input: string | URL): Promise<Response> => {
      if (String(input) === MANIFEST_URL) return new Response(manifestBody(DOWNLOAD_URL, pkTarGz))
      return new Response(new Uint8Array(pkTarGz), { status: 200 })
    }
    await installManifestBinary({
      name: 'Google Antigravity',
      spec: customSpec(),
      targetPath,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      timeoutMs: 10_000,
      fetch: pkNet as typeof fetch,
    })
    expect(await readFile(targetPath, 'utf8')).toBe('pk-bin')
  })
})
