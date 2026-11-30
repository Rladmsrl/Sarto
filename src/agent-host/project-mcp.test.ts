import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectMcpAnswers } from './project-mcp'
import { migrate, parseProjectMcpFile, PROJECT_MCP_MIGRATIONS, projectMcpFile } from './storage'

let dir: string
const stores: ProjectMcpAnswers[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sarto-project-mcp-'))
})

afterEach(async () => {
  // An answer's write may still be on its way to the folder.
  await Promise.all(stores.splice(0).map((store) => store.flush()))
  await rm(dir, { recursive: true, force: true })
})

async function answers(): Promise<ProjectMcpAnswers> {
  const store = new ProjectMcpAnswers(projectMcpFile(dir, () => {}))
  stores.push(store)
  await store.load()
  return store
}

const db = { name: 'db', digest: 'd-db' }
const web = { name: 'web', digest: 'd-web' }
const old = { name: 'old', digest: 'd-old' }

describe("a folder's own MCP servers", () => {
  it('hold every server nobody answered for', async () => {
    const store = await answers()
    expect(store.allowed('/repo', db)).toBeNull()
    expect(store.held('/repo', [db, web])).toEqual([db, web])
  })

  it('let the servers the user allowed start, in that folder only', async () => {
    const store = await answers()
    store.answer('/repo', [db], 'use')
    expect(store.held('/repo', [db, web])).toEqual([web])
    expect(store.allowed('/repo', web)).toBeNull()
    expect(store.held('/other', [db])).toEqual([db])
  })

  it('ask again for a server whose content changed under the same name', async () => {
    const store = await answers()
    store.answer('/repo', [db], 'use')
    expect(store.allowed('/repo', { name: 'db', digest: 'd-changed' })).toBeNull()
  })

  it('let every server of the folder start after all, later ones too, but not a refused one', async () => {
    const store = await answers()
    store.answer('/repo', [old], 'skip')
    store.answer('/repo', [db], 'all')
    const later = { name: 'added-later', digest: 'd-later' }
    expect(store.held('/repo', [db, later, old])).toEqual([old])
  })

  it('keep a refused server off, and an answer replaces the one before it', async () => {
    const store = await answers()
    store.answer('/repo', [db], 'skip')
    expect(store.allowed('/repo', db)).toBe(false)
    store.answer('/repo', [db], 'use')
    expect(store.allowed('/repo', db)).toBe(true)
    store.answer('/repo', [db], 'skip')
    expect(store.allowed('/repo', db)).toBe(false)
  })

  it('keep the answers on disk, by digest', async () => {
    const store = await answers()
    store.answer('/repo', [db], 'use')
    store.answer('/repo', [web], 'skip')
    await store.flush()
    const again = await answers()
    expect(again.allowed('/repo', db)).toBe(true)
    expect(again.allowed('/repo', web)).toBe(false)
    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'project-mcp.json'), 'utf8'))
    expect(saved).toEqual({
      version: 2,
      folders: { '/repo': { servers: { 'd-db': true, 'd-web': false } } },
    })
  })

  it('carry over the answers an older version kept by name, and keep them by digest', async () => {
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'project-mcp.json'),
      JSON.stringify({
        version: 1,
        folders: {
          '/repo': { use: ['db'], skip: ['web'] },
          '/all': { all: true, use: [], skip: ['web'] },
        },
      }),
    )
    const store = await answers()
    expect(store.allowed('/repo', db)).toBe(true)
    expect(store.allowed('/repo', web)).toBe(false)
    expect(store.allowed('/repo', old)).toBeNull()
    expect(store.allowed('/all', db)).toBe(true)
    // A refusal still stands for a folder whose every server was allowed.
    expect(store.allowed('/all', web)).toBe(false)
    await store.flush()
    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'project-mcp.json'), 'utf8'))
    expect(saved.folders['/repo']).toEqual({ servers: { 'd-db': true, 'd-web': false } })
    // Taken over once, the name no longer stands for another server of it.
    const again = await answers()
    expect(again.allowed('/repo', { name: 'db', digest: 'd-other' })).toBeNull()
  })

  it('prunes answered legacy v1 names on answer() and clears named on all', async () => {
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'project-mcp.json'),
      JSON.stringify({
        version: 1,
        folders: {
          '/repo': { use: ['db', 'old'], skip: ['web'] },
          '/clear': { use: ['db'], skip: ['web'] },
        },
      }),
    )
    const store = await answers()
    // Answer by digest without calling allowed() first; stale v1 name entry must be pruned.
    store.answer('/repo', [db, web], 'skip')
    expect(store.allowed('/repo', { name: 'db', digest: 'd-changed' })).toBeNull()
    expect(store.allowed('/repo', { name: 'web', digest: 'd-web-changed' })).toBeNull()
    // Unanswered legacy names still carry over once.
    expect(store.allowed('/repo', old)).toBe(true)

    // Decision 'all' clears legacy named entries completely.
    store.answer('/clear', [db], 'all')
    await store.flush()
    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'project-mcp.json'), 'utf8'))
    expect(saved.folders['/repo'].named).toBeUndefined()
    expect(saved.folders['/clear'].named).toBeUndefined()
    expect(store.allowed('/clear', { name: 'web', digest: 'd-web-new' })).toBe(true)
  })

  it('migrate a version 1 file without losing a folder', () => {
    const migrated = migrate(
      { version: 1, folders: { '/a': { all: true, use: ['x'], skip: [] }, '/b': 'bad' } },
      2,
      PROJECT_MCP_MIGRATIONS,
    )
    expect(migrated.kind === 'ok' && migrated.data).toEqual({
      version: 2,
      folders: { '/a': { all: true, servers: {}, named: { use: ['x'], skip: [] } } },
    })
  })

  it('read a file another version wrote without trusting what it cannot read', async () => {
    expect(
      parseProjectMcpFile({
        folders: {
          '/repo': { all: true, servers: { a: true, b: 'yes' }, named: { use: ['db', 3] } },
          '/bad': 'yes',
          '/other': { all: 'yes', servers: [], named: { use: [], skip: [] } },
        },
      }),
    ).toEqual({
      version: 2,
      folders: {
        '/repo': { all: true, servers: { a: true }, named: { use: ['db'], skip: [] } },
        '/other': { servers: {} },
      },
    })
    expect(typeof parseProjectMcpFile({ folders: [] })).toBe('string')
  })

  it('never let a folder named like an object property through', async () => {
    const store = await answers()
    expect(store.allowed('constructor', { name: 'toString', digest: 'x' })).toBeNull()
    expect(store.held('__proto__', [db])).toEqual([db])
  })
})
