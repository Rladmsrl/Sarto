// Regression coverage for desktop GUI binary and uninstalled harness guards:
// 1. Static detection of Windows PE GUI executables (e.g. Antigravity.exe) and macOS .app GUI
//    binaries without spawning them.
// 2. Uninstalled harnesses must never execute binaries during startup detection, Settings checks,
//    redetect, or update checks — even when a stale binaryPath remains in settings.json.
// 3. Picking, probing, or detecting a desktop GUI app executable is rejected before spawning.

import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { runnableProgram } from '../core/host-admin'
import { AgentManager } from './agents'
import { ANTIGRAVITY } from './agents/antigravity'
import { CLAUDE_CODE } from './agents/claude-code'
import { CURSOR } from './agents/cursor'
import { JUNIE } from './agents/junie'
import { detectAgent, type DetectContext } from './catalog'
import {
  isDesktopAppBinary,
  isMacAppBundleExecutable,
  isWindowsGuiExecutable,
} from './desktop-app-binary'
import { Diagnostics } from './diagnostics'
import { CLAUDE_CLI, CliVersions, findInstalledCli, type AdapterCli } from './installed-cli'
import { EnvironmentService } from './shell-env'
import { tempFolder } from './testing/temp'

const AGY_CLI: AdapterCli = {
  command: 'agy',
  pinsVersion: false,
  resolve: async (found) => ({ path: found, env: {} }),
}

/** Builds a minimal valid Windows PE32 or PE32+ header buffer with the given Subsystem value. */
function makePeHeader({
  pe32Plus = true,
  subsystem,
  peOffset = 0x80,
}: {
  pe32Plus?: boolean
  subsystem: number
  peOffset?: number
}): Buffer {
  const buf = Buffer.alloc(peOffset + 128, 0)
  // DOS header: 'MZ' + e_lfanew
  buf.writeUInt16LE(0x5a4d, 0)
  buf.writeUInt32LE(peOffset, 0x3c)
  // PE signature: 'PE\0\0'
  buf.writeUInt32LE(0x00004550, peOffset)
  // COFF FileHeader: SizeOfOptionalHeader at peOffset + 20
  buf.writeUInt16LE(pe32Plus ? 240 : 224, peOffset + 20)
  // OptionalHeader: Magic at peOffset + 24, Subsystem at peOffset + 24 + 68 = peOffset + 92
  buf.writeUInt16LE(pe32Plus ? 0x020b : 0x010b, peOffset + 24)
  buf.writeUInt16LE(subsystem, peOffset + 92)
  return buf
}

describe('desktop-app-binary static checks', () => {
  it('identifies Windows PE32 and PE32+ GUI executables while allowing console CLIs and non-PE files', async () => {
    const dir = await tempFolder('sarto-pe-check-')
    const gui64 = path.join(dir, 'Antigravity.exe')
    const gui32 = path.join(dir, 'LegacyGui.exe')
    const cui64 = path.join(dir, 'agy.exe')
    const cui32 = path.join(dir, 'agy32.exe')
    const stub = path.join(dir, 'stub.exe')
    const cmd = path.join(dir, 'agy.cmd')

    await writeFile(gui64, makePeHeader({ pe32Plus: true, subsystem: 2 }))
    await writeFile(gui32, makePeHeader({ pe32Plus: false, subsystem: 2 }))
    await writeFile(cui64, makePeHeader({ pe32Plus: true, subsystem: 3 }))
    await writeFile(cui32, makePeHeader({ pe32Plus: false, subsystem: 3 }))
    await writeFile(stub, '')
    await writeFile(cmd, '@echo off\r\n')

    expect(await isWindowsGuiExecutable(gui64)).toBe(true)
    expect(await isWindowsGuiExecutable(gui32)).toBe(true)
    expect(await isWindowsGuiExecutable(cui64)).toBe(false)
    expect(await isWindowsGuiExecutable(cui32)).toBe(false)
    expect(await isWindowsGuiExecutable(stub)).toBe(false)
    expect(await isWindowsGuiExecutable(cmd)).toBe(false)
    expect(await isWindowsGuiExecutable(path.join(dir, 'missing.exe'))).toBe(false)

    expect(await isDesktopAppBinary(gui64, 'win32')).toBe(true)
    expect(await isDesktopAppBinary(cui64, 'win32')).toBe(false)
    expect(await isDesktopAppBinary(gui64, 'linux')).toBe(false)
  })

  it('catches symlinks targeting a Windows GUI executable', async () => {
    const dir = await tempFolder('sarto-pe-link-')
    const gui = path.join(dir, 'Antigravity.exe')
    const link = path.join(dir, 'agy-link')
    await writeFile(gui, makePeHeader({ subsystem: 2 }))
    await symlink(gui, link)

    expect(await isDesktopAppBinary(link, 'win32')).toBe(true)
  })

  it('flags macOS .app/Contents/MacOS binaries while allowing regular CLIs and Contents/Resources helpers', async () => {
    expect(
      isMacAppBundleExecutable('/Applications/Antigravity.app/Contents/MacOS/Antigravity'),
    ).toBe(true)
    expect(
      isMacAppBundleExecutable('/Applications/Antigravity.app/Contents/Resources/app/bin/agy'),
    ).toBe(false)
    expect(isMacAppBundleExecutable('/Users/me/.local/bin/agy')).toBe(false)

    const dir = await tempFolder('sarto-mac-app-')
    const appBin = path.join(dir, 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity')
    await mkdir(path.dirname(appBin), { recursive: true })
    await writeFile(appBin, '#!/bin/sh\n')
    await chmod(appBin, 0o755)
    const link = path.join(dir, 'agy')
    await symlink(appBin, link)

    expect(await isDesktopAppBinary(appBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(link, 'darwin')).toBe(true)

    // Official JetBrains Junie CLI ships inside junie.app/Contents/MacOS/junie and must not be blocked.
    expect(isMacAppBundleExecutable('./Applications/junie.app/Contents/MacOS/junie')).toBe(false)
    expect(isMacAppBundleExecutable('/Applications/junie.app/Contents/MacOS/junie')).toBe(false)
    const junieBin = path.join(dir, 'Applications', 'junie.app', 'Contents', 'MacOS', 'junie')
    await mkdir(path.dirname(junieBin), { recursive: true })
    await writeFile(junieBin, '#!/bin/sh\n')
    await chmod(junieBin, 0o755)
    const junieLink = path.join(dir, 'junie')
    await symlink(junieBin, junieLink)
    expect(await isDesktopAppBinary(junieBin, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(junieLink, 'darwin')).toBe(false)

    // Any macOS .app bundle declaring LSBackgroundOnly=true in Info.plist is allowed as a CLI.
    const bgAppDir = path.join(dir, 'HeadlessTool.app', 'Contents')
    const bgBin = path.join(bgAppDir, 'MacOS', 'headless-tool')
    await mkdir(path.dirname(bgBin), { recursive: true })
    await writeFile(bgBin, '#!/bin/sh\n')
    await chmod(bgBin, 0o755)
    await writeFile(
      path.join(bgAppDir, 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>LSBackgroundOnly</key><true/></dict></plist>',
    )
    expect(await isDesktopAppBinary(bgBin, 'darwin')).toBe(false)

    // A regular GUI Info.plist without LSBackgroundOnly=true stays blocked.
    const guiPlistDir = path.join(dir, 'DesktopIde.app', 'Contents')
    const guiPlistBin = path.join(guiPlistDir, 'MacOS', 'DesktopIde')
    await mkdir(path.dirname(guiPlistBin), { recursive: true })
    await writeFile(guiPlistBin, '#!/bin/sh\n')
    await chmod(guiPlistBin, 0o755)
    await writeFile(
      path.join(guiPlistDir, 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>LSBackgroundOnly</key><false/></dict></plist>',
    )
    expect(await isDesktopAppBinary(guiPlistBin, 'darwin')).toBe(true)
  })

  it('rejects desktop GUI binaries in runnableProgram before saving binaryPath', async () => {
    const dir = await tempFolder('sarto-runnable-')
    const gui = path.join(dir, 'Antigravity.exe')
    const cui = path.join(dir, 'agy.exe')
    await writeFile(gui, makePeHeader({ subsystem: 2 }))
    await writeFile(cui, makePeHeader({ subsystem: 3 }))

    await expect(runnableProgram(gui, 'win32')).rejects.toThrow(/desktop app/i)
    await expect(runnableProgram(cui, 'win32')).resolves.toBe(cui)
  })
})

describe('CliVersions and detectAgent desktop app guards', () => {
  it('CliVersions.probe refuses to spawn a Windows GUI executable', async () => {
    const dir = await tempFolder('sarto-cliversions-gui-')
    const gui = path.join(dir, 'Antigravity.exe')
    await writeFile(gui, makePeHeader({ subsystem: 2 }))

    const run = vi.fn()
    const versions = new CliVersions({ platform: 'win32', run })
    const result = await versions.probe(gui, {})

    expect(run).not.toHaveBeenCalled()
    expect(result).toHaveProperty('error', expect.stringContaining('desktop app'))
  })

  it('detectAgent rejects a Windows GUI binaryOverride without calling probeCli', async () => {
    const dir = await tempFolder('sarto-detect-gui-')
    const gui = path.join(dir, 'Antigravity.exe')
    await writeFile(gui, makePeHeader({ subsystem: 2 }))

    const probeCli = vi.fn(async () => ({ version: '1.5.20' }))
    const ctx: DetectContext = {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.EXE' },
      nodeRuntime: { command: 'node', env: {} },
      binaryOverride: gui,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      adaptersDir: dir,
      versions: null,
      sessionRouterPath: '/sarto/router.js',
      isExecutable: async (file) => file === gui,
      probeCli,
    }

    const result = await detectAgent(ANTIGRAVITY, ctx)
    expect(probeCli).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      state: 'not-installed',
      reason: { kind: 'cannot-run' },
    })
    expect(result).toHaveProperty('detail', expect.stringContaining('agy'))
  })

  it('detectAgent skips a desktop app shadowing a binary command on PATH in favor of a later CLI', async () => {
    const dir = await tempFolder('sarto-detect-path-gui-')
    const guiFile = path.join(dir, 'gui-cursor-agent.exe')
    const cliFile = path.join(dir, 'cli-cursor-agent.exe')
    await writeFile(guiFile, makePeHeader({ subsystem: 2 }))
    await writeFile(cliFile, makePeHeader({ subsystem: 3 }))

    const winGuiBin = 'C:\\Tools\\gui\\cursor-agent.exe'
    const winCliBin = 'C:\\Tools\\cli\\cursor-agent.exe'
    const backing: Record<string, string> = {
      [winGuiBin]: guiFile,
      [winCliBin]: cliFile,
    }

    const ctx: DetectContext = {
      platform: 'win32',
      env: { PATH: 'C:\\Tools\\gui;C:\\Tools\\cli', PATHEXT: '.EXE' },
      nodeRuntime: { command: 'node', env: {} },
      binaryOverride: null,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      adaptersDir: dir,
      versions: null,
      isExecutable: async (file) => file in backing,
      isDesktopApp: async (file) =>
        file in backing ? isWindowsGuiExecutable(backing[file]!) : false,
    }

    const result = await detectAgent(CURSOR, ctx)
    expect(result).toMatchObject({
      state: 'available',
      spec: { command: winCliBin },
    })
  })

  it('detectAgent falls back to Sarto archive install when PATH only has a desktop .app binary', async () => {
    const dir = await tempFolder('sarto-detect-archive-fallback-')
    const archiveDir = path.join(dir, 'junie', '4020.10.0')
    const archiveBin = path.join(
      archiveDir,
      'Applications',
      'junie.app',
      'Contents',
      'MacOS',
      'junie',
    )
    const desktopShadow = '/Applications/SomeGui.app/Contents/MacOS/junie'

    const baseCtx: DetectContext = {
      platform: 'darwin',
      env: { PATH: '/usr/local/bin' },
      nodeRuntime: { command: 'node', env: {} },
      binaryOverride: null,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      adaptersDir: dir,
      versions: { wanted: '4020.10.0' },
      isExecutable: async (file) => file === '/usr/local/bin/junie' || file === archiveBin,
      isDesktopApp: async (file) => file === '/usr/local/bin/junie' || file === desktopShadow,
      installedArchives: async () => [
        {
          version: '4020.10.0',
          dir: archiveDir,
          url: 'https://example.com/junie.zip',
          sha256: '0'.repeat(64),
          cmd: './Applications/junie.app/Contents/MacOS/junie',
          args: ['--acp=true'],
          installedAt: 1,
        },
      ],
    }

    const withArchive = await detectAgent(JUNIE, baseCtx)
    expect(withArchive).toMatchObject({
      state: 'available',
      spec: { command: archiveBin, args: ['--acp=true'] },
      release: { version: '4020.10.0', dir: archiveDir },
    })

    // Without an archive install, the desktop app diagnostic is still surfaced.
    const withoutArchive = await detectAgent(JUNIE, {
      ...baseCtx,
      installedArchives: async () => [],
    })
    expect(withoutArchive).toMatchObject({
      state: 'not-installed',
      reason: { kind: 'cannot-run' },
    })
  })

  it('findInstalledCli skips a Windows GUI executable on PATH and rejects desktop apps named by env vars without probing', async () => {
    const dir = await tempFolder('sarto-find-cli-gui-')
    const guiFile = path.join(dir, 'gui-agy.exe')
    const cliFile = path.join(dir, 'cli-agy.exe')
    await writeFile(guiFile, makePeHeader({ subsystem: 2 }))
    await writeFile(cliFile, makePeHeader({ subsystem: 3 }))

    const winGuiBin = 'C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\agy.exe'
    const winCliBin = 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe'
    const backing: Record<string, string> = {
      [winGuiBin]: guiFile,
      [winCliBin]: cliFile,
    }
    const probed: string[] = []
    const found = await findInstalledCli(AGY_CLI, {
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\me\\AppData\\Local\\Programs\\antigravity;C:\\Users\\me\\AppData\\Local\\agy\\bin',
        PATHEXT: '.EXE',
      },
      isExecutable: async (file) => file in backing,
      isDesktopApp: async (file) =>
        file in backing ? isWindowsGuiExecutable(backing[file]!) : false,
      files: {
        isFile: async (file) => file in backing,
        realpath: async (file) => file,
        readText: async () => '',
      },
      probe: async (program) => {
        probed.push(program)
        return { version: '1.5.20' }
      },
    })

    expect(probed).toEqual([winCliBin])
    expect(found?.installed).toMatchObject({ path: winCliBin, version: '1.5.20', problem: null })

    const envProbed: string[] = []
    const envFound = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: { [CLAUDE_CODE.cli!.variable!]: winGuiBin },
      isExecutable: async (file) => file in backing,
      isDesktopApp: async (file) =>
        file in backing ? isWindowsGuiExecutable(backing[file]!) : false,
      files: {
        isFile: async (file) => file in backing,
        realpath: async (file) => file,
        readText: async () => '',
      },
      probe: async (program) => {
        envProbed.push(program)
        return { version: '2.1.400' }
      },
    })

    expect(envProbed).toEqual([])
    expect(envFound?.installed.problem).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('desktop app'),
    })
  })
})

describe('AgentManager uninstalled and desktop app binary guards', () => {
  async function createWindowsAntigravityManager(options: {
    binaryPath: string
    uninstalled: boolean
  }) {
    const root = await tempFolder('sarto-3847-')
    const nodeRuntime = { command: process.execPath, env: {} }
    let currentSettings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: {
        antigravity: {
          binaryPath: options.binaryPath,
          enabled: !options.uninstalled,
          ...(options.uninstalled ? { uninstalled: true } : {}),
        },
      },
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const probed: string[] = []
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.1.45-test',
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: {
          PATH: '',
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          LOCALAPPDATA: path.join(root, 'Local'),
          USERPROFILE: root,
        },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('no process should be launched')
        },
      },
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      sessionRouterPath: '/sarto/router.js',
      cliVersions: new CliVersions({
        platform: 'win32',
        run: async (opts) => {
          probed.push(opts.program)
          return {
            code: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            output: { toString: () => '1.5.20\n' } as never,
            stdout: '1.5.20\n',
          }
        },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    return {
      agents,
      probed,
      async setUninstalled(uninstalled: boolean) {
        const previous = currentSettings
        currentSettings = {
          ...currentSettings,
          agents: {
            antigravity: {
              binaryPath: options.binaryPath,
              enabled: !uninstalled,
              ...(uninstalled ? { uninstalled: true } : {}),
            },
          },
        }
        await agents.settingsChanged(previous, currentSettings)
      },
    }
  }

  it('never probes or spawns an uninstalled harness binary on startup, check, redetect, or update check', async () => {
    const dir = await tempFolder('sarto-3847-uninstalled-')
    const cliBin = path.join(dir, 'agy.exe')
    await writeFile(cliBin, makePeHeader({ subsystem: 3 }))

    const setup = await createWindowsAntigravityManager({
      binaryPath: cliBin,
      uninstalled: true,
    })

    await setup.agents.list()
    await setup.agents.check()
    await setup.agents.check('antigravity')
    await setup.agents.redetect()
    await setup.agents.checkUpdates().catch(() => {})

    expect(setup.probed).toEqual([])
    expect(setup.agents.status('antigravity')).toMatchObject({
      state: 'not-installed',
      uninstalled: true,
      binaryPath: null,
    })

    await setup.setUninstalled(false)
    expect(setup.probed).toEqual([cliBin])
    expect(setup.agents.status('antigravity')).toMatchObject({
      state: 'available',
      uninstalled: false,
      binaryPath: cliBin,
      version: '1.5.20',
    })
  })

  it('never spawns Antigravity.exe even if re-enabled with stale binaryPath', async () => {
    const dir = await tempFolder('sarto-3847-gui-exe-')
    const guiExe = path.join(dir, 'Antigravity.exe')
    await writeFile(guiExe, makePeHeader({ subsystem: 2 }))

    const setup = await createWindowsAntigravityManager({
      binaryPath: guiExe,
      uninstalled: true,
    })

    await setup.agents.list()
    await setup.agents.check()
    expect(setup.probed).toEqual([])

    await setup.setUninstalled(false)
    await setup.agents.check('antigravity')
    expect(setup.probed).toEqual([])
    expect(setup.agents.status('antigravity')).toMatchObject({
      state: 'not-installed',
      uninstalled: false,
      binaryPath: null,
      reason: { kind: 'cannot-run' },
    })
  })
})
