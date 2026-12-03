import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  connectControl,
  serveControl,
  type ControlClient,
  type ControlHandlers,
  type ControlServer,
} from './control'

describe('control socket windows.set', () => {
  let dir: string
  let server: ControlServer
  let client: ControlClient
  const calls: { method: string; params: unknown }[] = []

  beforeEach(async () => {
    calls.length = 0
    dir = await mkdtemp(path.join(tmpdir(), 'sarto-control-'))
    const socketPath = path.join(dir, 'control.sock')
    const handlers = new Proxy({} as ControlHandlers, {
      get:
        (_, method) =>
        async (params: unknown): Promise<null> => {
          calls.push({ method: String(method), params })
          return null
        },
    })
    server = await serveControl(socketPath, handlers, () => undefined)
    client = await connectControl(socketPath)
  })

  afterEach(async () => {
    client.close()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('passes a boolean visible to its handler', async () => {
    await expect(client.call('windows.set', { visible: false })).resolves.toBeNull()
    expect(calls).toEqual([{ method: 'windows.set', params: { visible: false } }])
  })

  it.each([
    ['no params', undefined],
    ['an array', [true]],
    ['a missing visible', {}],
    ['a string visible', { visible: 'false' }],
    ['a numeric visible', { visible: 0 }],
  ])('refuses %s without calling its handler', async (_, params) => {
    await expect(
      client.call('windows.set', params as unknown as { visible: boolean }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(calls).toEqual([])
  })
})
