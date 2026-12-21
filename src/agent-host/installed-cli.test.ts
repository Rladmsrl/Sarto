import { describe, expect, it } from 'vitest'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { DEEPSEEK } from './agents/deepseek'
import { detectAgent, type DetectContext } from './catalog'
import { BUNDLED, acceptsVersion } from './harness-versions'
import {
  CliVersions,
  asarArchiveOf,
  electronCmdShim,
  findInstalledCli,
  packageCli,
  shimTarget,
  type AdapterCli,
  type CliFiles,
} from './installed-cli'
import { TextRing } from './ring'

function makeProgramRun(overrides: Partial<ProgramRun> = {}): ProgramRun {
  return {
    code: 0,
    signal: null,
    stdout: '',
    output: new TextRing(1024),
    timedOut: false,
    aborted: false,
    ...overrides,
  }
}

function winDetectContext(
  entries: Record<string, string>,
  overrides: Partial<DetectContext> = {},
): DetectContext {
  const byLower = new Map<string, string>()
  for (const [k, v] of Object.entries(entries)) {
    byLower.set(k.toLowerCase(), v)
  }
  const files: CliFiles = {
    isFile: async (file) => byLower.has(file.toLowerCase()),
    realpath: async (file) => file,
    readText: async (file) => {
      const value = byLower.get(file.toLowerCase())
      if (value === undefined) throw new Error(`ENOENT: ${file}`)
      return value
    },
  }
  return {
    platform: 'win32',
    env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
    nodeRuntime: { command: 'C:\\Program Files\\nodejs\\node.exe', env: {} },
    binaryOverride: null,
    node: {
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      nodeVersion: '24.22.3',
      npmPath: 'C:\\Program Files\\nodejs\\npm.cmd',
    },
    adaptersDir: 'C:\\Users\\alice\\.sarto\\harnesses',
    versions: null,
    isExecutable: async (file) => byLower.has(file.toLowerCase()),
    isDesktopApp: async () => false,
    installed: async () => [],
    cliFiles: files,
    probeCli: async () => ({ error: 'not found' }),
    ...overrides,
  }
}

describe('findInstalledCli runnerArgs threading (#6435)', () => {
  it('passes runnerArgs ahead of the script path when probing and returns runnerArgs on FoundCli', async () => {
    const cliPath = '/Applications/Vendor.app/Contents/Resources/cli.cjs'
    const helperPath = '/Applications/Vendor.app/Contents/Frameworks/Helper'
    const cli: AdapterCli = {
      command: 'vendor-cli',
      pinsVersion: false,
      resolve: async () => ({
        path: cliPath,
        runner: helperPath,
        runnerArgs: ['--import', 'file:///preload.mjs'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      }),
    }
    const probed: Array<{ program: string; words?: readonly string[] }> = []
    const found = await findInstalledCli(cli, {
      platform: 'darwin',
      env: { PATH: '/usr/local/bin' },
      isExecutable: async (file) => file === '/usr/local/bin/vendor-cli',
      isDesktopApp: async () => false,
      files: {
        isFile: async () => true,
        realpath: async (file) => file,
        readText: async () => '',
      },
      probe: async (program, _env, words) => {
        probed.push({ program, words })
        return { version: '1.2.3' }
      },
    })

    expect(found).toMatchObject({
      runner: helperPath,
      runnerArgs: ['--import', 'file:///preload.mjs'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      installed: { path: cliPath, version: '1.2.3', problem: null },
    })
    expect(probed).toEqual([
      {
        program: helperPath,
        words: ['--import', 'file:///preload.mjs', cliPath],
      },
    ])
  })
})

describe('DeepSeek Harness v0.2/v0.3 compatibility and Windows Desktop dsh.cmd (#6876)', () => {
  const dshDir = 'E:\\Softw\\dsh\\resources\\runtime\\cli\\bin'
  const dshCmd = `${dshDir}\\dsh.cmd`
  const dshExe = 'E:\\Softw\\dsh\\DeepSeek Harness.exe'
  const dshAsar = 'E:\\Softw\\dsh\\resources\\app.asar'
  const dshCliJs = `${dshAsar}\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js`

  const relativeDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0\\..\\..\\..\\..\\DeepSeek Harness.exe" "%~dp0\\..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  ].join('\r\n')

  const absoluteDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"${dshExe}" "${dshCliJs}" %*`,
  ].join('\r\n')

  const forVarDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'for %%I in ("%~dp0\\..\\..\\..\\..") do set "APP_DIR=%%~fI"',
    '"%APP_DIR%\\DeepSeek Harness.exe" "%APP_DIR%\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  ].join('\r\n')

  it('extracts .asar archive paths and parses ELECTRON_RUN_AS_NODE .cmd shims', () => {
    expect(asarArchiveOf(dshCliJs, 'win32')).toBe(dshAsar)
    expect(asarArchiveOf(dshAsar, 'win32')).toBeNull()
    expect(
      asarArchiveOf('/Applications/DeepSeek.app/Contents/Resources/app.asar/cli.js', 'darwin'),
    ).toBe('/Applications/DeepSeek.app/Contents/Resources/app.asar')
    expect(asarArchiveOf('/usr/local/bin/dsh', 'darwin')).toBeNull()

    for (const shimText of [relativeDesktopShim, absoluteDesktopShim, forVarDesktopShim]) {
      expect(electronCmdShim(shimText, dshCmd)).toEqual({
        path: dshCliJs,
        runner: dshExe,
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
    }

    // Without ELECTRON_RUN_AS_NODE=1, a generic wrapper is not treated as an Electron shim.
    expect(electronCmdShim(`@echo off\r\n"${dshExe}" "${dshCliJs}" %*\r\n`, dshCmd)).toBeNull()
  })

  it('resolves Windows Desktop dsh.cmd via packageCli when .asar archive exists', async () => {
    const entries = new Map<string, string>([
      [dshCmd.toLowerCase(), relativeDesktopShim],
      [dshExe.toLowerCase(), 'MZ'],
      [dshAsar.toLowerCase(), 'ASAR'],
    ])
    const files: CliFiles = {
      isFile: async (file) => entries.has(file.toLowerCase()),
      realpath: async (file) => file,
      readText: async (file) => entries.get(file.toLowerCase()) ?? '',
    }
    const resolved = await packageCli('dsh').resolve(dshCmd, 'win32', files, null, {})
    expect(resolved).toEqual({
      path: dshCliJs,
      runner: dshExe,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  })

  it('stats the enclosing .asar archive in CliVersions.probe for packed Electron scripts', async () => {
    const statCalls: string[] = []
    const runCalls: ProgramOptions[] = []
    const versions = new CliVersions({
      platform: 'win32',
      stat: async (file) => {
        statCalls.push(file)
        return file === dshAsar ? { size: 4096, mtimeMs: 1234 } : null
      },
      run: async (options): Promise<ProgramRun> => {
        runCalls.push(options)
        return makeProgramRun({ stdout: '0.3.0-rc.2\n' })
      },
      isDesktopApp: async () => false,
    })

    const result = await versions.probe(dshExe, { ELECTRON_RUN_AS_NODE: '1' }, [dshCliJs])
    expect(result).toEqual({ version: '0.3.0-rc.2' })
    expect(statCalls).toEqual([dshCliJs, dshAsar])
    expect(runCalls[0]).toMatchObject({
      program: dshExe,
      args: [dshCliJs, '--version'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  })

  it('accepts both v0.2 and v0.3 DeepSeek Harness versions and rejects unrelated versions', async () => {
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.2-rc.2')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.2-rc.5')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.3.0-rc.2')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.3.0-rc.4')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.1')).toBe(false)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.4.0')).toBe(false)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.25.10')).toBe(false)

    for (const version of ['0.2.2-rc.5', '0.3.0-rc.2', '0.3.0-rc.4']) {
      const detected = await detectAgent(DEEPSEEK, {
        platform: 'darwin',
        env: { PATH: '/Users/alice/.nvm/versions/node/v24.22.0/bin' },
        nodeRuntime: { command: '/Users/alice/.nvm/versions/node/v24.22.0/bin/node', env: {} },
        binaryOverride: null,
        node: {
          nodePath: '/Users/alice/.nvm/versions/node/v24.22.0/bin/node',
          nodeVersion: '24.22.0',
          npmPath: '/Users/alice/.nvm/versions/node/v24.22.0/bin/npm',
        },
        adaptersDir: '/Users/alice/.sarto/harnesses',
        versions: { wanted: '0.3.0-rc.2', floor: true },
        isExecutable: async (file) => file === '/Users/alice/.nvm/versions/node/v24.22.0/bin/dsh',
        isDesktopApp: async () => false,
        installed: async () => [],
        probeCli: async () => ({ version }),
      })
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.cli?.version).toBe(version)
        expect(detected.spec?.command).toBe('/Users/alice/.nvm/versions/node/v24.22.0/bin/dsh')
        expect(detected.adapter).toBeNull()
      }
    }

    // Unrelated dsh (e.g. Homebrew Dancer's shell 0.25.10) is marked unused out of range.
    const unrelated = await detectAgent(DEEPSEEK, {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '24.22.3',
        npmPath: '/usr/local/bin/npm',
      },
      adaptersDir: '/Users/alice/.sarto/harnesses',
      versions: { wanted: '0.3.0-rc.2', floor: true },
      isExecutable: async (file) => file === '/opt/homebrew/bin/dsh',
      isDesktopApp: async () => false,
      installed: async () => [],
      probeCli: async () => ({ version: '0.25.10' }),
    })
    expect(unrelated.unused).toMatchObject({
      installed: { path: '/opt/homebrew/bin/dsh', version: '0.25.10' },
      why: { kind: 'range', range: '~0.2.2-rc.2 || ~0.3.0-rc.2' },
    })
  })

  it('auto-detects and unwraps Windows DeepSeek Harness Desktop dsh.cmd on PATH', async () => {
    const entries = {
      [dshCmd]: relativeDesktopShim,
      [dshExe]: 'MZ',
      [dshAsar]: 'ASAR',
    }
    const probed: Array<{
      program: string
      env: Record<string, string | undefined>
      words?: readonly string[]
    }> = []
    const makeProbe =
      (version: string) =>
      async (
        program: string,
        env: Record<string, string | undefined>,
        words?: readonly string[],
      ) => {
        probed.push({ program, env, words })
        return { version }
      }

    for (const version of ['0.2.2-rc.3', '0.3.0-rc.2']) {
      const detected = await detectAgent(
        DEEPSEEK,
        winDetectContext(entries, {
          env: { PATH: dshDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
          versions: { wanted: '0.3.0-rc.2', floor: true },
          probeCli: makeProbe(version),
        }),
      )
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.spec).toMatchObject({
          command: dshExe,
          args: [dshCliJs],
          shell: false,
          env: { ELECTRON_RUN_AS_NODE: '1' },
        })
        expect(detected.cli).toMatchObject({ path: dshCliJs, version })
        expect(detected.adapter).toBeNull()
      }
      expect(probed.at(-1)).toMatchObject({
        program: dshExe,
        words: [dshCliJs],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
    }
  })

  it('does not permanently cache persistent spawn EBUSY failures in CliVersions (#7028)', async () => {
    const codexExe = 'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe'
    let callCount = 0
    const versions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 1024, mtimeMs: 99 }),
      isDesktopApp: async () => false,
      run: async () => {
        callCount++
        if (callCount <= 2) {
          return makeProgramRun({ code: null, error: 'spawn EBUSY', errorCode: 'EBUSY' })
        }
        return makeProgramRun({ stdout: 'codex-cli 0.166.0\n' })
      },
    })

    const first = await versions.probe(codexExe, {})
    expect('error' in first).toBe(true)
    if ('error' in first) expect(first.error).toContain('spawn EBUSY')
    expect(callCount).toBe(2)

    // Subsequent probe must retry instead of serving a stale cached EBUSY failure.
    const second = await versions.probe(codexExe, {})
    expect(second).toEqual({ version: '0.166.0' })
    expect(callCount).toBe(3)
  })
})

describe('Windows pnpm 12 .cmd shim target extraction (#7053)', () => {
  const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'
  const pnpmBin = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin'
  const opencodeCmd = `${pnpmBin}\\opencode.cmd`
  const codexCmd = `${pnpmBin}\\codex.cmd`

  it('extracts relative and cross-drive absolute targets from pnpm 12 batchless and Kept .cmd shims', () => {
    const batchlessRelative = [
      '@SETLOCAL',
      '@SET "_PNPM_RESTORE_TITLE="',
      '@SETLOCAL EnableDelayedExpansion',
      '@SET "_PNPM_CMDLINE=!CMDCMDLINE:/c=!"',
      '@IF "!_PNPM_CMDLINE!"=="!CMDCMDLINE!" (ENDLOCAL & SET "_PNPM_RESTORE_TITLE=1") ELSE ENDLOCAL',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "%~dp0\\..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessRelative, opencodeCmd)).toBe(
      `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    )

    const batchlessAbsolute = [
      '@SETLOCAL',
      '@SET "_PNPM_RESTORE_TITLE="',
      '@SETLOCAL EnableDelayedExpansion',
      '@SET "_PNPM_CMDLINE=!CMDCMDLINE:/c=!"',
      '@IF "!_PNPM_CMDLINE!"=="!CMDCMDLINE!" (ENDLOCAL & SET "_PNPM_RESTORE_TITLE=1") ELSE ENDLOCAL',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessAbsolute, opencodeCmd)).toBe(
      `D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    )

    const batchlessWithBangEscape = [
      '@SETLOCAL',
      '@IF "!"=="" (SET "_PNPM_ESC=^") ELSE SET "_PNPM_ESC="',
      '@SETLOCAL DisableDelayedExpansion',
      '@SET "_PNPM_RESTORE_TITLE="',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "%~dp0\\..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\open%_PNPM_ESC%!code.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessWithBangEscape, opencodeCmd)).toBe(
      `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\open!code.exe`,
    )

    const keptCrossDriveJs = [
      '@SETLOCAL',
      '@IF NOT DEFINED NODE_PATH (',
      `  @SET "NODE_PATH=D:\\pnpm\\global\\v11\\${hash}\\node_modules\\.pnpm\\node_modules"`,
      ') ELSE (',
      `  @SET "NODE_PATH=D:\\pnpm\\global\\v11\\${hash}\\node_modules\\.pnpm\\node_modules;%NODE_PATH%"`,
      ')',
      '@IF EXIST "%~dp0\\node.exe" (',
      `  "%~dp0\\node.exe"  "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js" %*`,
      ') ELSE (',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      `  node  "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js" %*`,
      ')',
    ].join('\r\n')
    expect(shimTarget(keptCrossDriveJs, codexCmd)).toBe(
      `D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js`,
    )

    // Custom wrapper scripts with non-pnpm SET assignments must still be rejected.
    const customEnvWrapper = [
      '@ECHO off',
      'SET "NODE_PATH=C:\\custom\\libs"',
      `"D:\\tools\\opencode.exe" %*`,
    ].join('\r\n')
    expect(shimTarget(customEnvWrapper, opencodeCmd)).toBeNull()
  })
})
