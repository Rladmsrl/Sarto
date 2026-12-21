import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasSelectedSimctl, hasXcode } from './discovery'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('hasXcode first-launch and simctl pre-checks (#6566)', () => {
  it('returns null without spawning any subprocess when no selected simctl exists on disk', async () => {
    const access = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const run = vi.fn<() => Promise<string>>().mockResolvedValue('')

    const result = await hasXcode(
      {},
      {
        hasSelectedSimctl: async () => false,
        access,
        run,
      },
    )

    expect(result).toBeNull()
    expect(access).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('aborts before invoking xcrun simctl help when xcodebuild -checkFirstLaunchStatus exits non-zero (e.g. 69)', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const run = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args })
      if (file === '/usr/bin/xcodebuild' && args[0] === '-checkFirstLaunchStatus') {
        const error = Object.assign(new Error('First launch components required'), { code: 69 })
        throw error
      }
      return ''
    })

    const result = await hasXcode(
      { DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' },
      {
        hasSelectedSimctl: async () => true,
        access: async () => undefined,
        run,
      },
    )

    expect(result).toBeNull()
    expect(calls).toEqual([{ file: '/usr/bin/xcodebuild', args: ['-checkFirstLaunchStatus'] }])
  })

  it('returns /usr/bin/xcrun only after xcodebuild -checkFirstLaunchStatus and xcrun simctl help both succeed', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const env = { DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' }
    const access = vi.fn(async () => undefined)
    const run = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args })
      return ''
    })

    const result = await hasXcode(env, {
      hasSelectedSimctl: async () => true,
      access,
      run,
    })

    expect(result).toBe('/usr/bin/xcrun')
    expect(access).toHaveBeenCalledWith('/usr/bin/xcrun')
    expect(access).toHaveBeenCalledWith('/usr/bin/xcodebuild')
    expect(calls).toEqual([
      { file: '/usr/bin/xcodebuild', args: ['-checkFirstLaunchStatus'] },
      { file: '/usr/bin/xcrun', args: ['simctl', 'help'] },
    ])
  })

  it('returns null when xcodebuild -checkFirstLaunchStatus succeeds but xcrun simctl help fails', async () => {
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file === '/usr/bin/xcrun' && args[0] === 'simctl') {
        throw new Error('simctl failed')
      }
      return ''
    })

    const result = await hasXcode(
      {},
      {
        hasSelectedSimctl: async () => true,
        access: async () => undefined,
        run,
      },
    )

    expect(result).toBeNull()
  })

  it('checks usr/bin/simctl under DEVELOPER_DIR', async () => {
    const devDir = await mkdtemp(path.join(tmpdir(), 'sarto-devdir-'))
    tempDirs.push(devDir)
    expect(await hasSelectedSimctl({ DEVELOPER_DIR: devDir })).toBe(false)

    const binDir = path.join(devDir, 'usr', 'bin')
    await mkdir(binDir, { recursive: true })
    const simctl = path.join(binDir, 'simctl')
    await writeFile(simctl, '#!/bin/sh\n')
    await chmod(simctl, 0o755)
    expect(await hasSelectedSimctl({ DEVELOPER_DIR: devDir })).toBe(true)
  })
})
