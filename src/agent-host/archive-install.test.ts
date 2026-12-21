import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, readlink, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { crc32, gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractArchive,
  extractSingleTarGzEntry,
  installArchive,
  listArchiveInstalls,
  MAX_ARCHIVE_DOWNLOAD_BYTES,
  normalizeArchiveEntry,
  removeStaleArchives,
  type InstalledArchive,
} from './archive-install'
import { detectAgent, type AgentDefinition, type DetectContext } from './catalog'
import { orderInstalls, type VersionChoice } from './harness-versions'
import { tempFolder } from './testing/temp'

const PROGRAM = '#!/bin/sh\necho tool\n'
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

let server: Server | null = null

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = null
})

/** Serves `body` as the program a registry entry names. */
async function serve(body: string): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(body)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/tool`
}

/** An archive install as Sarto records it, written straight to disk. */
async function installed(root: string, version: string, installedAt: number): Promise<string> {
  const dir = path.join(root, 'harn', version)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'tool'), PROGRAM, { mode: 0o755 })
  const record = { version, url: 'https://example.com/tool', sha256: sha256(PROGRAM) }
  await writeFile(
    path.join(dir, 'installed.json'),
    JSON.stringify({ ...record, cmd: './tool', installedAt }),
  )
  return dir
}

const archive = (version: string, installedAt: number): InstalledArchive => ({
  version,
  dir: `/sarto/harnesses/harn/${version}`,
  url: 'https://example.com/tool',
  sha256: 'ab'.repeat(32),
  cmd: './tool',
  args: [],
  installedAt,
})

describe('an update from a registry archive', () => {
  it('installs beside the current version, which a start runs once it is wanted', async () => {
    const root = await tempFolder('sarto-archive-')
    await installed(root, '1.0.0', 1)
    const url = await serve(PROGRAM)
    const update = await installArchive({
      root,
      agentId: 'harn',
      version: '1.1.0',
      url,
      sha256: sha256(PROGRAM),
      cmd: './tool',
      bare: true,
      platform: process.platform,
      env: {},
      timeoutMs: 10_000,
    })
    expect(update.version).toBe('1.1.0')
    const installs = await listArchiveInstalls(root, 'harn')
    expect(installs.map((install) => install.version).sort()).toEqual(['1.0.0', '1.1.0'])
    expect(orderInstalls(installs, { wanted: '1.1.0', ran: '1.0.0' }).runs[0]?.version).toBe(
      '1.1.0',
    )
  })

  it('installs nothing when the download does not match the hash, and the current one stays', async () => {
    const root = await tempFolder('sarto-archive-')
    const current = await installed(root, '1.0.0', 1)
    const before = await readFile(path.join(current, 'installed.json'), 'utf8')
    const url = await serve('#!/bin/sh\necho tampered\n')
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '1.1.0',
        url,
        sha256: sha256(PROGRAM),
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/does not match its SHA-256/)
    expect(await readdir(path.join(root, 'harn'))).toEqual(['1.0.0'])
    expect(await readFile(path.join(current, 'installed.json'), 'utf8')).toBe(before)
  })

  it('enforces download size limits on both Content-Length pre-check and chunked streaming', async () => {
    const root = await tempFolder('sarto-archive-size-')

    // 1. Oversized Content-Length rejected before streaming body.
    let bodySent = false
    server = createServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(MAX_ARCHIVE_DOWNLOAD_BYTES + 1),
      })
      bodySent = true
      response.end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const oversizedHeaderUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/huge`
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '1.1.0',
        url: oversizedHeaderUrl,
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/maximum allowed size/i)
    expect(bodySent).toBe(true)
    expect(await readdir(path.join(root, 'harn'))).toEqual([])
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null

    // 2. Chunked stream without Content-Length exceeding maxDownloadBytes is aborted mid-stream.
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.write(Buffer.alloc(256, 0x61))
      response.write(Buffer.alloc(256, 0x62))
      response.end(Buffer.alloc(256, 0x63))
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const chunkedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chunked`
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '1.1.1',
        url: chunkedUrl,
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        maxDownloadBytes: 512,
      }),
    ).rejects.toThrow(/maximum allowed size/i)
    expect(await readdir(path.join(root, 'harn'))).toEqual([])
  })

  it('guards archive download redirects against downgrades, private hosts, userinfo, and redirect loops', async () => {
    const root = await tempFolder('sarto-archive-redirect-')

    // 1. Valid HTTPS -> HTTPS public redirect succeeds.
    const validUrls: string[] = []
    const validFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(init?.redirect).toBe('manual')
      const url = String(input)
      validUrls.push(url)
      if (url === 'https://releases.example.com/tool') {
        return new Response('', {
          status: 302,
          headers: { Location: 'https://cdn.example.com/assets/tool' },
        })
      }
      return new Response(PROGRAM, { status: 200 })
    }) as typeof fetch
    const ok = await installArchive({
      root,
      agentId: 'harn',
      version: '2.0.0',
      url: 'https://releases.example.com/tool',
      sha256: sha256(PROGRAM),
      cmd: './tool',
      bare: true,
      platform: process.platform,
      env: {},
      timeoutMs: 10_000,
      fetch: validFetch,
    })
    expect(ok.version).toBe('2.0.0')
    expect(validUrls).toEqual([
      'https://releases.example.com/tool',
      'https://cdn.example.com/assets/tool',
    ])

    // 2. HTTPS -> HTTP downgrade rejected.
    const downgradeCalls: string[] = []
    const downgradeFetch = (async (input: Parameters<typeof fetch>[0]) => {
      downgradeCalls.push(String(input))
      return new Response('', {
        status: 302,
        headers: { Location: 'http://cdn.example.com/assets/tool' },
      })
    }) as typeof fetch
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '2.0.1',
        url: 'https://releases.example.com/tool',
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: downgradeFetch,
      }),
    ).rejects.toThrow(/downgrade/i)
    expect(downgradeCalls).toEqual(['https://releases.example.com/tool'])

    // 3. HTTPS -> private/loopback/metadata redirect rejected.
    for (const privateTarget of [
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/tool',
      'https://internal.local/tool',
    ]) {
      const calls: string[] = []
      const ssrfFetch = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input))
        return new Response('', {
          status: 302,
          headers: { Location: privateTarget },
        })
      }) as typeof fetch
      await expect(
        installArchive({
          root,
          agentId: 'harn',
          version: '2.0.2',
          url: 'https://releases.example.com/tool',
          cmd: './tool',
          bare: true,
          platform: process.platform,
          env: {},
          timeoutMs: 10_000,
          fetch: ssrfFetch,
        }),
        privateTarget,
      ).rejects.toThrow(/non-public host/i)
      expect(calls).toEqual(['https://releases.example.com/tool'])
    }

    // 4. Userinfo in initial URL or redirect target rejected.
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '2.0.3',
        url: 'https://user:pass@releases.example.com/tool',
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: validFetch,
      }),
    ).rejects.toThrow(/credentials/i)

    const userinfoRedirectFetch = (async () =>
      new Response('', {
        status: 302,
        headers: { Location: 'https://user:secret@cdn.example.com/tool' },
      })) as typeof fetch
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '2.0.4',
        url: 'https://releases.example.com/tool',
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: userinfoRedirectFetch,
      }),
    ).rejects.toThrow(/credentials/i)

    // 5. Redirect limit (> 5 hops) rejected.
    let hops = 0
    const loopFetch = (async () => {
      hops++
      return new Response('', {
        status: 302,
        headers: { Location: `https://releases.example.com/hop-${hops}` },
      })
    }) as typeof fetch
    await expect(
      installArchive({
        root,
        agentId: 'harn',
        version: '2.0.5',
        url: 'https://releases.example.com/start',
        cmd: './tool',
        bare: true,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: loopFetch,
      }),
    ).rejects.toThrow(/maximum redirects/i)
    expect(hops).toBe(6)
  })
})

describe('the archive install a start runs', () => {
  const versions = (installs: InstalledArchive[], choice: VersionChoice): string[] =>
    orderInstalls(installs, choice).runs.map((install) => install.version)

  it('is the version wanted, then the one that ran, then the newest', () => {
    const installs = [archive('1.2.0', 1), archive('0.9.0', 2), archive('1.0.0', 3)]
    expect(versions(installs, { wanted: '1.0.0', ran: '0.9.0' })).toEqual([
      '1.0.0',
      '0.9.0',
      '1.2.0',
    ])
    expect(versions(installs, { wanted: '2.0.0', ran: '0.9.0' })[0]).toBe('0.9.0')
    const again = { ...archive('1.0.0', 9), dir: '/sarto/harnesses/harn/again' }
    expect(orderInstalls([...installs, again], { wanted: '1.0.0' }).runs[0]?.dir).toBe(again.dir)
  })

  it('follows a downgrade to an older version that is installed', () => {
    const installs = [archive('1.0.0', 1), archive('1.1.0', 2)]
    expect(versions(installs, { wanted: '1.0.0', ran: '1.1.0' })[0]).toBe('1.0.0')
  })

  it('never runs a version that failed to start, or one below the catalog minimum', () => {
    const installs = [archive('0.9.0', 1), archive('1.0.0', 2), archive('1.1.0', 3)]
    expect(versions(installs, { wanted: '1.1.0', failed: '1.1.0', ran: '1.0.0' })).toEqual([
      '1.0.0',
      '0.9.0',
    ])
    expect(versions(installs, { wanted: '1.1.0', minimum: '1.0.0' })).toEqual(['1.1.0', '1.0.0'])
  })

  it('runs a vendor release from the bundled version up, the newest first', () => {
    const installs = [archive('1.2.0', 1), archive('0.9.0', 2), archive('1.0.0', 3)]
    const { runs, below } = orderInstalls(installs, { wanted: '1.0.0', floor: true })
    expect(runs.map((install) => install.version)).toEqual(['1.2.0', '1.0.0'])
    expect(below?.version).toBe('0.9.0')
  })

  const def: AgentDefinition = {
    id: 'harn',
    name: 'Harn',
    registryId: 'harn',
    launch: { kind: 'binary', command: 'harn', args: ['serve', 'acp'] },
    install: { hint: 'detect.hint.archive', url: 'https://harnlang.com' },
    installs: { archive: {} },
  }

  const context = (
    installs: InstalledArchive[],
    executable: (file: string) => boolean,
  ): DetectContext => ({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    nodeRuntime: { command: '/usr/bin/node', env: {} },
    binaryOverride: null,
    node: { nodeVersion: null, npmPath: null, nodePath: null },
    adaptersDir: '/sarto/harnesses',
    versions: { wanted: '1.1.0', ran: '1.0.0' },
    isExecutable: async (file) => executable(file),
    installedArchives: async () => installs,
  })

  it('runs the wanted version Sarto installed, and names the release it runs', async () => {
    const installs = [archive('1.0.0', 1), archive('1.1.0', 2)]
    const found = await detectAgent(
      def,
      context(installs, (file) => file.includes('/harn/')),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/sarto/harnesses/harn/1.1.0/tool', version: '1.1.0' },
      release: { version: '1.1.0', dir: '/sarto/harnesses/harn/1.1.0' },
    })
  })

  it('runs the version before when the update cannot run', async () => {
    const installs = [archive('1.0.0', 1), archive('1.1.0', 2)]
    const found = await detectAgent(
      def,
      context(installs, (file) => file.includes('/1.0.0/')),
    )
    expect(found).toMatchObject({ release: { version: '1.0.0' } })
  })

  it('names no release when the user program on PATH runs', async () => {
    const installs = [archive('1.0.0', 1)]
    const found = await detectAgent(
      def,
      context(installs, (file) => file === '/usr/bin/harn'),
    )
    expect(found).toMatchObject({ state: 'available', spec: { command: '/usr/bin/harn' } })
    expect(found).not.toHaveProperty('release')
  })
})

describe('the archive installs an update replaces', () => {
  it('keeps the one before the version that runs to fall back to, and removes the older', async () => {
    const root = await tempFolder('sarto-archive-')
    await installed(root, '0.9.0', 1)
    await installed(root, '1.0.0', 2)
    const keep = await installed(root, '1.1.0', 3)
    await installed(root, '1.2.0', 4)
    await mkdir(path.join(root, 'harn', '.extensions'))
    const [current] = (await listArchiveInstalls(root, 'harn')).filter((i) => i.dir === keep)
    expect(await removeStaleArchives(root, 'harn', current!)).toEqual(['0.9.0'])
    expect((await readdir(path.join(root, 'harn'))).sort()).toEqual([
      '.extensions',
      '1.0.0',
      '1.1.0',
      '1.2.0',
    ])
  })
})

interface TestTarEntry {
  name: string
  type?: '0' | '1' | '2' | '5'
  content?: Buffer | string
  mode?: number
  linkname?: string
}

/** Builds a raw POSIX tar buffer without path sanitization so security tests can craft malicious entries. */
function buildTar(entries: readonly TestTarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    const data =
      type === '0'
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8')
        : Buffer.alloc(0)
    const header = Buffer.alloc(512, 0)
    Buffer.from(entry.name, 'utf8').copy(header, 0, 0, 100)
    const mode = entry.mode ?? (type === '5' ? 0o755 : 0o644)
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header[156] = type.charCodeAt(0)
    if (entry.linkname) {
      Buffer.from(entry.linkname, 'utf8').copy(header, 157, 0, 100)
    }
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (data.length > 0) {
      blocks.push(data)
      const pad = (512 - (data.length % 512)) % 512
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

interface TestZipEntry {
  name: string
  content?: Buffer | string
  unixMode?: number
}

/** Builds a raw stored ZIP buffer preserving exact filenames and Unix mode bits (including `..` and symlinks). */
function buildRawZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf8')
    const crc = crc32(data) >>> 0
    const unixMode = entry.unixMode ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644)
    const externalAttrs = (unixMode << 16) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(0, 8) // store
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, data)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE((3 << 8) | 20, 4) // Unix made-by
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(externalAttrs, 38)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

describe('normalizeArchiveEntry', () => {
  it('reclassifies empty file entries with trailing slash or directory mode as directories', () => {
    expect(
      normalizeArchiveEntry({ path: 'pkg/dir/', type: 'file', data: Buffer.alloc(0) }).type,
    ).toBe('directory')
    expect(
      normalizeArchiveEntry({
        path: 'pkg/dir',
        type: 'file',
        mode: 0o040755,
        data: Buffer.alloc(0),
      }).type,
    ).toBe('directory')
    expect(
      normalizeArchiveEntry({ path: 'pkg/file.txt', type: 'file', data: Buffer.from('ok') }).type,
    ).toBe('file')
  })
})

describe('extractArchive', () => {
  it('rejects Zip Slip and Tar Slip traversal, absolute, drive, backslash, hardlink, and collision entries leaving zero outside files', async () => {
    const dir = await tempFolder('sarto-extract-')
    const out = path.join(dir, 'nested', 'out')
    const outsideTarget = path.join(dir, 'outside-target.txt')

    const maliciousPaths = [
      '../../outside-target.txt',
      'a/../../../outside-target.txt',
      '/tmp/sarto-abs-escape.txt',
      'C:\\Windows\\evil.exe',
      'C:/Windows/evil.exe',
      'sub\\..\\..\\outside-target.txt',
      'sub\\nested.txt',
    ]

    for (const [idx, badPath] of maliciousPaths.entries()) {
      const zipFile = path.join(dir, `bad-${idx}.zip`)
      await writeFile(zipFile, buildRawZip([{ name: badPath, content: 'pwn' }]))
      await expect(extractArchive(zipFile, out), `zip:${badPath}`).rejects.toThrow()

      const tgzFile = path.join(dir, `bad-${idx}.tar.gz`)
      await writeFile(tgzFile, gzipSync(buildTar([{ name: badPath, content: 'pwn' }])))
      await expect(extractArchive(tgzFile, out), `tgz:${badPath}`).rejects.toThrow()
    }

    // Hardlink in tar.gz is rejected.
    const hardlinkTgz = path.join(dir, 'hardlink.tar.gz')
    await writeFile(
      hardlinkTgz,
      gzipSync(
        buildTar([
          { name: 'good.txt', content: 'ok' },
          { name: 'link.txt', type: '1', linkname: '/etc/passwd' },
        ]),
      ),
    )
    await expect(extractArchive(hardlinkTgz, path.join(dir, 'hl-out'))).rejects.toThrow(/hardlink/i)

    // Case-insensitive collisions are rejected in both zip and tar.gz.
    const collisionZip = path.join(dir, 'collision.zip')
    await writeFile(
      collisionZip,
      buildRawZip([
        { name: 'Bin/agent', content: 'a' },
        { name: 'bin/agent', content: 'b' },
      ]),
    )
    await expect(extractArchive(collisionZip, path.join(dir, 'col-zip-out'))).rejects.toThrow(
      /conflicting|duplicate/i,
    )

    const collisionTgz = path.join(dir, 'collision.tar.gz')
    await writeFile(
      collisionTgz,
      gzipSync(
        buildTar([
          { name: 'Bin/agent', content: 'a' },
          { name: 'bin/agent', content: 'b' },
        ]),
      ),
    )
    await expect(extractArchive(collisionTgz, path.join(dir, 'col-tgz-out'))).rejects.toThrow(
      /conflicting|duplicate/i,
    )

    // Traversal directory entry in zip is rejected even though JSZip strips `..` on directories.
    const dirSlipZip = path.join(dir, 'dir-slip.zip')
    await writeFile(dirSlipZip, buildRawZip([{ name: '../../outside-dir/', unixMode: 0o040755 }]))
    await expect(extractArchive(dirSlipZip, out)).rejects.toThrow()

    await expect(stat(outsideTarget)).rejects.toThrow()
    await expect(stat(path.join(dir, 'outside-dir'))).rejects.toThrow()
  })

  it('rejects escaping, absolute, chained, and parent-traversal symlinks in both zip and tar.gz', async () => {
    const dir = await tempFolder('sarto-extract-sym-')
    const outsideTarget = path.join(dir, 'outside-pwn.txt')

    // 1. Direct relative escaping symlink + write through it (tar.gz & zip).
    const tgzEscape = path.join(dir, 'sym-escape.tar.gz')
    await writeFile(
      tgzEscape,
      gzipSync(
        buildTar([
          { name: 'escape', type: '2', linkname: '../..' },
          { name: 'escape/outside-pwn.txt', content: 'pwn' },
        ]),
      ),
    )
    await expect(extractArchive(tgzEscape, path.join(dir, 'nest', 'out1'))).rejects.toThrow(
      /escapes|traverses/i,
    )

    const zipEscape = path.join(dir, 'sym-escape.zip')
    await writeFile(
      zipEscape,
      buildRawZip([{ name: 'escape', content: '../../outside-pwn.txt', unixMode: 0o120777 }]),
    )
    await expect(extractArchive(zipEscape, path.join(dir, 'nest', 'out2'))).rejects.toThrow(
      /escapes/i,
    )

    // 2. Absolute symlink target is rejected.
    const tgzAbsSym = path.join(dir, 'sym-abs.tar.gz')
    await writeFile(
      tgzAbsSym,
      gzipSync(buildTar([{ name: 'bin/agent', type: '2', linkname: '/etc/passwd' }])),
    )
    await expect(extractArchive(tgzAbsSym, path.join(dir, 'nest', 'out3'))).rejects.toThrow(
      /absolute/i,
    )

    // 3. Chained symlink that looks lexical-inside but resolves outside via a prior relative symlink.
    const tgzChain = path.join(dir, 'sym-chain.tar.gz')
    await writeFile(
      tgzChain,
      gzipSync(
        buildTar([
          { name: 'a/b/c/sub', type: '2', linkname: '../..' },
          { name: 'a/b/c/escape', type: '2', linkname: 'sub/../../outside-pwn.txt' },
        ]),
      ),
    )
    await expect(extractArchive(tgzChain, path.join(dir, 'nest', 'out4'))).rejects.toThrow(
      /escapes/i,
    )

    // 4. Writing a file through an otherwise intra-archive relative symlink parent is rejected.
    const tgzParentSym = path.join(dir, 'sym-parent.tar.gz')
    await writeFile(
      tgzParentSym,
      gzipSync(
        buildTar([
          { name: 'real/', type: '5' },
          { name: 'alias', type: '2', linkname: 'real' },
          { name: 'alias/file.txt', content: 'blocked' },
        ]),
      ),
    )
    await expect(extractArchive(tgzParentSym, path.join(dir, 'nest', 'out5'))).rejects.toThrow(
      /non-directory|symlink/i,
    )

    await expect(stat(outsideTarget)).rejects.toThrow()
  })

  it('rejects archives exceeding entry-count or total decompressed byte limits', async () => {
    const dir = await tempFolder('sarto-extract-limits-')

    const manyZip = path.join(dir, 'many.zip')
    await writeFile(
      manyZip,
      buildRawZip([
        { name: 'a.txt', content: '1' },
        { name: 'b.txt', content: '2' },
        { name: 'c.txt', content: '3' },
      ]),
    )
    await expect(
      extractArchive(manyZip, path.join(dir, 'many-zip-out'), { maxEntries: 2 }),
    ).rejects.toThrow(/entry count/i)

    const manyTgz = path.join(dir, 'many.tar.gz')
    await writeFile(
      manyTgz,
      gzipSync(
        buildTar([
          { name: 'a.txt', content: '1' },
          { name: 'b.txt', content: '2' },
          { name: 'c.txt', content: '3' },
        ]),
      ),
    )
    await expect(
      extractArchive(manyTgz, path.join(dir, 'many-tgz-out'), { maxEntries: 2 }),
    ).rejects.toThrow(/entry count/i)

    const bigZip = path.join(dir, 'big.zip')
    const zip = new JSZip()
    zip.file('bomb.bin', Buffer.alloc(64 * 1024, 0x41))
    await writeFile(bigZip, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    await expect(
      extractArchive(bigZip, path.join(dir, 'big-zip-out'), { maxTotalBytes: 4096 }),
    ).rejects.toThrow(/size limit/i)

    const bigTgz = path.join(dir, 'big.tar.gz')
    await writeFile(
      bigTgz,
      gzipSync(buildTar([{ name: 'bomb.bin', content: Buffer.alloc(64 * 1024, 0x42) }])),
    )
    await expect(
      extractArchive(bigTgz, path.join(dir, 'big-tgz-out'), { maxTotalBytes: 4096 }),
    ).rejects.toThrow(/size limit/i)

    // Oversized ZIP and tar.bz2 files are rejected via stat() BEFORE readFile()/parsing.
    const oversizedRawZip = path.join(dir, 'oversized-raw.zip')
    await writeFile(
      oversizedRawZip,
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2048)]),
    )
    await expect(
      extractArchive(oversizedRawZip, path.join(dir, 'oversized-zip-out'), { maxTotalBytes: 512 }),
    ).rejects.toThrow(/size limit/i)

    const oversizedBz2 = path.join(dir, 'oversized.tar.bz2')
    await writeFile(oversizedBz2, Buffer.concat([Buffer.from('BZh'), Buffer.alloc(2048)]))
    await expect(
      extractArchive(oversizedBz2, path.join(dir, 'oversized-bz2-out'), { maxTotalBytes: 512 }),
    ).rejects.toThrow(/size limit/i)
  })

  it('preserves valid nested archives, executable mode bits, and intra-archive relative symlinks', async () => {
    const dir = await tempFolder('sarto-extract-valid-')

    const validTgz = path.join(dir, 'valid.tar.gz')
    await writeFile(
      validTgz,
      gzipSync(
        buildTar([
          { name: './', type: '5' },
          { name: './libexec/agent-bin', content: '#!/bin/sh\necho ok\n', mode: 0o755 },
          { name: './lib/libdemo.so.1', content: 'so-bytes', mode: 0o644 },
          { name: './lib/libdemo.so', type: '2', linkname: 'libdemo.so.1' },
          { name: './bin/agent', type: '2', linkname: '../libexec/agent-bin' },
        ]),
      ),
    )
    const tgzOut = path.join(dir, 'valid-tgz-out')
    await extractArchive(validTgz, tgzOut)

    expect(await readFile(path.join(tgzOut, 'libexec', 'agent-bin'), 'utf8')).toContain('echo ok')
    expect((await lstat(path.join(tgzOut, 'bin', 'agent'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(tgzOut, 'bin', 'agent'))).toBe(
      process.platform === 'win32' ? '..\\libexec\\agent-bin' : '../libexec/agent-bin',
    )
    expect(await readFile(path.join(tgzOut, 'bin', 'agent'), 'utf8')).toContain('echo ok')
    expect(await readFile(path.join(tgzOut, 'lib', 'libdemo.so'), 'utf8')).toBe('so-bytes')
    if (process.platform !== 'win32') {
      expect((await stat(path.join(tgzOut, 'libexec', 'agent-bin'))).mode & 0o777).toBe(0o755)
      expect((await stat(path.join(tgzOut, 'lib', 'libdemo.so.1'))).mode & 0o777).toBe(0o644)
    }

    const validZip = path.join(dir, 'valid.zip')
    await writeFile(
      validZip,
      buildRawZip([
        { name: 'libexec/agent-bin', content: '#!/bin/sh\necho zip\n', unixMode: 0o100755 },
        { name: 'bin/agent', content: '../libexec/agent-bin', unixMode: 0o120777 },
      ]),
    )
    const zipOut = path.join(dir, 'valid-zip-out')
    await extractArchive(validZip, zipOut)

    expect((await lstat(path.join(zipOut, 'bin', 'agent'))).isSymbolicLink()).toBe(true)
    expect(await readFile(path.join(zipOut, 'bin', 'agent'), 'utf8')).toContain('echo zip')
    if (process.platform !== 'win32') {
      expect((await stat(path.join(zipOut, 'libexec', 'agent-bin'))).mode & 0o777).toBe(0o755)
    }
  })

  it('extractSingleTarGzEntry extracts only the requested binary entry and rejects malicious entries', async () => {
    const dir = await tempFolder('sarto-single-tgz-')
    const archiveFile = path.join(dir, 'release.tar.gz')
    const stagedFile = path.join(dir, 'staged-bin')
    await writeFile(
      archiveFile,
      gzipSync(
        buildTar([
          { name: 'pkg-1.0/', type: '5' },
          { name: 'pkg-1.0/agent', content: '#!/bin/sh\necho nested\n', mode: 0o755 },
          { name: 'pkg-1.0/README.md', content: 'ignored' },
        ]),
      ),
    )
    expect(await extractSingleTarGzEntry(archiveFile, stagedFile, 'agent')).toBe(true)
    expect(await readFile(stagedFile, 'utf8')).toBe('#!/bin/sh\necho nested\n')

    const malicious = path.join(dir, 'bad.tar.gz')
    const badStaged = path.join(dir, 'bad-staged')
    await writeFile(
      malicious,
      gzipSync(
        buildTar([
          { name: 'agent', content: 'trojan', mode: 0o755 },
          { name: '../../escape.txt', content: 'pwn' },
        ]),
      ),
    )
    await expect(extractSingleTarGzEntry(malicious, badStaged, 'agent')).rejects.toThrow()
    await expect(stat(badStaged)).rejects.toThrow()
  })
})
