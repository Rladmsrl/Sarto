import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Attachments } from './attachments'

const roots: string[] = []

// Minimal valid 1x1 PNG header + bytes recognized by `modelImageType`.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

async function makeStore(): Promise<{ root: string; store: Attachments }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sarto-attachments-'))
  roots.push(root)
  const store = new Attachments({
    userDataPath: path.join(root, 'user-data'),
    log: () => {},
  })
  await store.load()
  return { root, store }
}

afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true })
  }
})

describe('Attachments concurrent duplicate add/remove serialization', () => {
  it('preserves newly added bytes when a duplicate record is released concurrently', async () => {
    const { root, store } = await makeStore()
    const pastedText = 'normal pasted text\n'.repeat(1000)
    const textBytes = new TextEncoder().encode(pastedText).buffer
    const textSource = { name: 'Pasted text 1', mimeType: 'text/plain', bytes: textBytes }

    // Repeatedly race adding identical pasted text against removing the older duplicate record.
    for (let i = 0; i < 50; i++) {
      const old = await store.add(textSource, null)
      store.held([old.id])
      const [fresh] = await Promise.all([
        store.add({ ...textSource, name: 'Pasted text 2' }, null),
        store.remove(old.id),
      ])
      store.held([fresh.id])
      expect(store.get(fresh.id)).toBeDefined()
      const readBack = await store.read(fresh.id)
      expect(Buffer.from(readBack.bytes).toString('utf8')).toBe(pastedText)
      await store.release([fresh.id])
    }

    // Same protection applies to image byte uploads, path-backed images, and scaled updates.
    const pngSource = {
      name: 'shot.png',
      mimeType: 'image/png',
      bytes: PNG_BYTES.buffer.slice(
        PNG_BYTES.byteOffset,
        PNG_BYTES.byteOffset + PNG_BYTES.byteLength,
      ),
    }
    for (let i = 0; i < 20; i++) {
      const old = await store.add(pngSource, null)
      const [fresh] = await Promise.all([
        store.add({ ...pngSource, name: 'shot-2.png' }, null),
        store.remove(old.id),
      ])
      const readBack = await store.read(fresh.id)
      expect(Buffer.from(readBack.bytes)).toEqual(PNG_BYTES)
      await store.release([fresh.id])
    }

    const imgFile = path.join(root, 'dup.png')
    await writeFile(imgFile, PNG_BYTES)
    const oldFileImg = await store.addPath(imgFile, 'file', null)
    const [freshFileImg] = await Promise.all([
      store.addPath(imgFile, 'file', null),
      store.remove(oldFileImg.id),
    ])
    expect(Buffer.from((await store.read(freshFileImg.id)).bytes)).toEqual(PNG_BYTES)
    await store.release([freshFileImg.id])

    const otherPng = Buffer.concat([PNG_BYTES, Buffer.from([1, 2, 3, 4])])
    const otherSource = {
      name: 'other.png',
      mimeType: 'image/png',
      bytes: otherPng.buffer.slice(otherPng.byteOffset, otherPng.byteOffset + otherPng.byteLength),
    }
    for (let i = 0; i < 10; i++) {
      const dup = await store.add(pngSource, null)
      const target = await store.add(otherSource, null)
      await Promise.all([
        store.update(target.id, null, { bytes: pngSource.bytes, mimeType: 'image/png' }),
        store.remove(dup.id),
      ])
      expect(Buffer.from((await store.read(target.id)).bytes)).toEqual(PNG_BYTES)
      await store.release([target.id])
    }

    // Once all records are released, no stale content-addressed byte files remain on disk.
    const remaining = (await readdir(path.join(root, 'user-data', 'attachments'))).filter(
      (entry) => entry !== 'sent',
    )
    expect(remaining).toEqual([])
    await store.flush()
  })
})
