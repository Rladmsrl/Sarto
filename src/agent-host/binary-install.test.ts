import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY } from './agents/antigravity'
import { CLAUDE_CODE } from './agents/claude-code'
import { CODEX } from './agents/codex'
import { GEMINI } from './agents/gemini'
import { OPENCODE } from './agents/opencode'
import { PI } from './agents/pi'
import {
  decodePnpmNativeShimTarget,
  globalInstallOf,
  installMethodOf,
  installPlans,
  npmPrefixOf,
  packageGlobalInstallOf,
  pnpmNativeShimSidecars,
  selfUpdatePlan,
  shellShimTarget,
  uninstallPlan,
  updatePlan,
  type BinaryInstalls,
  type PlanContext,
} from './binary-install'

const context: PlanContext = {
  platform: 'darwin',
  env: {},
  npm: '/usr/local/bin/npm',
  root: '/data/agents',
  agentId: 'pi',
  isExecutable: async () => false,
}

describe.each(['bash', 'sh'] as const)('the %s script route', (shell) => {
  it('quotes script arguments and preserves them on update', async () => {
    const installs = {
      script: 'https://vendor.example/install.sh',
      scriptShell: shell,
      scriptArgs: ['--non-interactive', 'two words', "it's $(false); exit 1"],
    }
    const ctx: PlanContext = {
      ...context,
      env: { PATH: '/bin' },
      isExecutable: async (file) => file === `/bin/${shell}` || file === '/bin/curl',
    }
    const [plan] = await installPlans(installs, ctx)
    const invocation = `${shell} -s -- --non-interactive 'two words' 'it'\\''s $(false); exit 1'`
    const download = 'curl -fsSL https://vendor.example/install.sh'
    expect(plan?.command).toBe(`${download} | ${invocation}`)
    expect(plan?.run).toEqual({
      program: `/bin/${shell}`,
      args: [
        '-c',
        shell === 'bash'
          ? `set -o pipefail; ${download} | ${invocation}`
          : `script="$(${download})" && printf '%s\\n' "$script" | ${invocation}`,
      ],
    })
    const update = await updatePlan(installs, 'script', { ...ctx, program: '/bin/vendor' })
    expect(update).toEqual({ command: plan?.command, run: plan?.run })
  })
})

describe('the npm route', () => {
  it('skips the package install scripts when the vendor does, on install and update', async () => {
    const installs: BinaryInstalls = { npm: 'vendor-pkg', ignoreScripts: true }
    const [plan] = await installPlans(installs, context)
    expect(plan?.id).toBe('npm')
    expect(plan?.command).toBe('npm install -g --ignore-scripts vendor-pkg')
    expect(plan?.run?.args).toContain('--ignore-scripts')

    const update = await updatePlan(installs, 'npm', { ...context, program: '/bin/pi' })
    expect(update?.command).toBe('npm install -g --ignore-scripts vendor-pkg@latest')
    expect(update?.run?.args).toContain('--ignore-scripts')
  })

  it('leaves the install scripts running when the vendor does not skip them', async () => {
    const installs: BinaryInstalls = { npm: 'vendor-pkg' }
    const [plan] = await installPlans(installs, context)
    expect(plan?.run?.args).not.toContain('--ignore-scripts')
  })

  it('updates the copy under the prefix the program was found in, whichever npm runs', async () => {
    const installs: BinaryInstalls = { npm: '@vendor/cli' }
    const update = await updatePlan(installs, 'npm', {
      ...context,
      program: '/Users/ann/.local/bin/cli',
      npmPrefix: '/Users/ann/.local',
    })
    expect(update?.command).toBe('npm install -g --prefix /Users/ann/.local @vendor/cli@latest')
    expect(update?.run?.program).toBe('/usr/local/bin/npm')
    expect(update?.run?.args.slice(0, 5)).toEqual([
      'install',
      '-g',
      '--prefix',
      '/Users/ann/.local',
      '@vendor/cli@latest',
    ])
  })

  it('installs and updates at the dist-tag the vendor documents, and removes by the bare name', async () => {
    const installs: BinaryInstalls = { npm: '@vendor/cli', npmTag: 'prerelease' }
    const [plan] = await installPlans(installs, context)
    expect(plan?.command).toBe('npm install -g @vendor/cli@prerelease')
    expect(plan?.run?.args.slice(0, 3)).toEqual(['install', '-g', '@vendor/cli@prerelease'])

    const update = await updatePlan(installs, 'npm', {
      ...context,
      program: '/Users/ann/.local/bin/cli',
      npmPrefix: '/Users/ann/.local',
    })
    expect(update?.command).toBe('npm install -g --prefix /Users/ann/.local @vendor/cli@prerelease')
    const pinned = await updatePlan(installs, 'npm', {
      ...context,
      program: '/bin/cli',
      version: '2.0.0-rc.1',
    })
    expect(pinned?.command).toBe('npm install -g @vendor/cli@2.0.0-rc.1')
    const bun = await updatePlan(installs, 'bun', { ...context, program: '/bin/cli' })
    expect(bun?.command).toBe('bun add -g @vendor/cli@prerelease')

    expect(uninstallPlan('npm', '@vendor/cli', '/Users/ann/.local', 'darwin')?.command).toBe(
      'npm uninstall -g --prefix /Users/ann/.local @vendor/cli',
    )
    expect(
      installMethodOf(installs, '/opt/homebrew/lib/node_modules/@vendor/cli/bin/cli.js', {
        platform: 'darwin',
        home: '/Users/ann',
      }),
    ).toBe('npm')
  })

  it('reads the npm prefix from where the package lives', () => {
    const pkg = '@anthropic-ai/claude-code'
    expect(
      npmPrefixOf(
        '/Users/ann/.local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
        pkg,
        'darwin',
      ),
    ).toBe('/Users/ann/.local')
    expect(
      npmPrefixOf(
        'C:\\Users\\Ann\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
        pkg,
        'win32',
      ),
    ).toBe('C:\\Users\\Ann\\AppData\\Roaming\\npm')
    expect(npmPrefixOf('/Users/ann/.local/share/claude/versions/2.1.326', pkg, 'darwin')).toBeNull()
  })
})

const CLAUDE = '@anthropic-ai/claude-code'

describe('the package manager that installed a program globally', () => {
  const mac = { platform: 'darwin' as const, home: '/Users/ann' }
  const windows = { platform: 'win32' as const, home: 'C:\\Users\\Ann' }
  const installs: BinaryInstalls = { npm: CLAUDE }

  it('tells pnpm, bun and yarn apart from npm by where the package lives', () => {
    const at = (file: string) => installMethodOf(installs, file, mac)
    expect(
      at(
        '/Users/ann/Library/pnpm/global/5/.pnpm/@anthropic-ai+claude-code@2.1.0/node_modules/@anthropic-ai/claude-code/cli.js',
      ),
    ).toBe('pnpm')
    expect(
      at('/Users/ann/Library/pnpm/global/v11/1f3a/node_modules/@anthropic-ai/claude-code/cli.js'),
    ).toBe('pnpm')
    expect(at('/Users/ann/.bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js')).toBe(
      'bun',
    )
    expect(at('/Users/ann/.config/yarn/global/node_modules/@anthropic-ai/claude-code/cli.js')).toBe(
      'yarn',
    )
    expect(at('/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe('npm')
  })

  it('tells them apart on Windows', () => {
    const at = (file: string) => installMethodOf(installs, file, windows)
    expect(
      at(
        'C:\\Users\\Ann\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      ),
    ).toBe('pnpm')
    expect(
      at(
        'C:\\Users\\Ann\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      ),
    ).toBe('yarn')
    expect(
      at(
        'C:\\Users\\Ann\\.bun\\install\\global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      ),
    ).toBe('bun')
    expect(
      at(
        'C:\\Users\\Ann\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      ),
    ).toBe('npm')
  })

  it('reads the folder each keeps its global packages in', () => {
    expect(
      globalInstallOf(
        '/Users/ann/Library/pnpm/global/5/.pnpm/@anthropic-ai+claude-code@2.1.0/node_modules/@anthropic-ai/claude-code/cli.js',
        CLAUDE,
        'darwin',
      ),
    ).toEqual({ manager: 'pnpm', dir: '/Users/ann/Library/pnpm/global' })
    expect(
      globalInstallOf(
        '/Users/ann/.config/yarn/global/node_modules/@anthropic-ai/claude-code/cli.js',
        CLAUDE,
        'darwin',
      ),
    ).toEqual({ manager: 'yarn', dir: '/Users/ann/.config/yarn/global' })
    expect(
      globalInstallOf(
        '/Users/ann/.bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js',
        CLAUDE,
        'darwin',
      ),
    ).toEqual({ manager: 'bun', dir: null })
    expect(
      globalInstallOf(
        '/Users/ann/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
        CLAUDE,
        'darwin',
      ),
    ).toEqual({ manager: 'npm', dir: '/Users/ann/.local' })
    expect(
      globalInstallOf(
        'C:\\Users\\Ann\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
        CLAUDE,
        'win32',
      ),
    ).toEqual({ manager: 'pnpm', dir: 'C:\\Users\\Ann\\AppData\\Local\\pnpm\\global' })
    // A project's own copy is no global install any tool updates.
    expect(
      globalInstallOf(
        '/Users/ann/app/node_modules/@anthropic-ai/claude-code/cli.js',
        CLAUDE,
        'darwin',
      ),
    ).toEqual({ manager: 'npm', dir: null })
    expect(globalInstallOf('/Users/ann/.local/bin/claude', CLAUDE, 'darwin')).toBeNull()
  })

  it("follows pnpm's shell shim to the package file it starts", () => {
    const shim = [
      '#!/bin/sh',
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'if [ -x "$basedir/node" ]; then',
      '  exec "$basedir/node"  "$basedir/global/5/node_modules/@anthropic-ai/claude-code/cli.js" "$@"',
      'else',
      '  exec node  "$basedir/global/5/node_modules/@anthropic-ai/claude-code/cli.js" "$@"',
      'fi',
    ].join('\n')
    expect(shellShimTarget(shim, '/Users/ann/Library/pnpm/claude')).toBe(
      '/Users/ann/Library/pnpm/global/5/node_modules/@anthropic-ai/claude-code/cli.js',
    )
    expect(shellShimTarget('#!/usr/bin/env node\nrequire("./cli")', '/usr/bin/claude')).toBeNull()
  })
})

describe('updating and removing a global package', () => {
  const tools: PlanContext = {
    ...context,
    env: { PATH: '/bin' },
    isExecutable: async (file) => ['/bin/pnpm', '/bin/bun', '/bin/yarn'].includes(file),
  }
  const installs: BinaryInstalls = { npm: '@vendor/cli', ignoreScripts: true }

  it('updates with the tool that installed it, in the folder it was found in', async () => {
    const pnpm = await updatePlan(installs, 'pnpm', {
      ...tools,
      program: '/Users/ann/Library/pnpm/cli',
      globalDir: '/Users/ann/Library/pnpm/global',
    })
    expect(pnpm).toEqual({
      command:
        'pnpm add -g --global-dir /Users/ann/Library/pnpm/global --ignore-scripts @vendor/cli@latest',
      run: {
        program: '/bin/pnpm',
        args: [
          'add',
          '-g',
          '--global-dir',
          '/Users/ann/Library/pnpm/global',
          '--ignore-scripts',
          '@vendor/cli@latest',
        ],
      },
    })
    const bun = await updatePlan(installs, 'bun', { ...tools, program: '/Users/ann/.bun/bin/cli' })
    expect(bun?.command).toBe('bun add -g --ignore-scripts @vendor/cli@latest')
    expect(bun?.run?.program).toBe('/bin/bun')
    const yarn = await updatePlan({ npm: '@vendor/cli' }, 'yarn', {
      ...tools,
      program: '/Users/ann/.yarn/bin/cli',
      globalDir: '/Users/ann/.config/yarn/global',
    })
    expect(yarn?.command).toBe(
      'yarn global add --global-folder /Users/ann/.config/yarn/global @vendor/cli@latest',
    )
    expect(yarn?.run?.program).toBe('/bin/yarn')
  })

  it('has no command to run while the tool is missing', async () => {
    const plan = await updatePlan(installs, 'pnpm', {
      ...context,
      program: '/Users/ann/Library/pnpm/cli',
      globalDir: '/Users/ann/Library/pnpm/global',
    })
    expect(plan?.run).toBeNull()
  })

  it('removes it with the same tool and folder', () => {
    expect(uninstallPlan('npm', '@vendor/cli', '/Users/ann/.local', 'darwin')).toEqual({
      command: 'npm uninstall -g --prefix /Users/ann/.local @vendor/cli',
      tool: 'npm',
      args: ['uninstall', '-g', '--prefix', '/Users/ann/.local', '@vendor/cli'],
    })
    expect(
      uninstallPlan('pnpm', '@vendor/cli', '/Users/ann/Library/pnpm/global', 'darwin'),
    ).toEqual({
      command: 'pnpm remove -g --global-dir /Users/ann/Library/pnpm/global @vendor/cli',
      tool: 'pnpm',
      args: ['remove', '-g', '--global-dir', '/Users/ann/Library/pnpm/global', '@vendor/cli'],
    })
    expect(uninstallPlan('bun', '@vendor/cli', null, 'darwin')?.command).toBe(
      'bun remove -g @vendor/cli',
    )
    expect(
      uninstallPlan('yarn', '@vendor/cli', '/Users/ann/.config/yarn/global', 'darwin')?.command,
    ).toBe('yarn global remove --global-folder /Users/ann/.config/yarn/global @vendor/cli')
    // npm's PATH prefix may hold another copy than the one found, so none is removed blind.
    expect(uninstallPlan('npm', '@vendor/cli', null, 'darwin')).toBeNull()
  })
})

describe('script install detection for Antigravity', () => {
  const installs = ANTIGRAVITY.installs!

  it('recognizes .local/bin, .gemini/bin, and Windows AppData/LOCALAPPDATA script folders', () => {
    expect(
      installMethodOf(installs, '/Users/ann/.local/bin/agy', {
        platform: 'darwin',
        home: '/Users/ann',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/Users/ann/.gemini/bin/agy', {
        platform: 'linux',
        home: '/Users/ann',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, 'C:\\Users\\Ann\\AppData\\Local\\agy\\bin\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\Ann',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, 'D:\\CustomLocal\\agy\\bin\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\Ann',
        env: { LOCALAPPDATA: 'D:\\CustomLocal' },
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, 'C:\\Users\\Ann\\.gemini\\bin\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\Ann',
      }),
    ).toBe('script')
  })

  it('does not classify Homebrew, Nix, or system binaries as script installs', () => {
    expect(
      installMethodOf(installs, '/opt/homebrew/bin/agy', {
        platform: 'darwin',
        home: '/Users/ann',
      }),
    ).toBeNull()
    expect(
      installMethodOf(installs, '/usr/local/bin/agy', { platform: 'linux', home: '/Users/ann' }),
    ).toBeNull()
    expect(
      installMethodOf(installs, '/nix/store/abc-agy/bin/agy', {
        platform: 'linux',
        home: '/Users/ann',
      }),
    ).toBeNull()
    expect(
      installMethodOf(installs, 'C:\\Program Files\\agy\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\Ann',
      }),
    ).toBeNull()
  })
})

describe('version-pinned selfUpdatePlan (#6044)', () => {
  it('pins selfUpdateVersion when a valid target version is supplied and falls back on unsafe values', async () => {
    const installs: BinaryInstalls = {
      selfUpdate: ['update'],
      selfUpdateVersion: (version) => ['install', version],
    }

    const linuxPinned = await updatePlan(installs, 'script', {
      ...context,
      platform: 'linux',
      program: '/home/alice/.local/bin/claude',
      version: '2.1.347',
    })
    expect(linuxPinned).toEqual({
      command: 'claude install 2.1.347',
      run: { program: '/home/alice/.local/bin/claude', args: ['install', '2.1.347'] },
    })

    const winPinned = await updatePlan(installs, 'script', {
      ...context,
      platform: 'win32',
      program: 'C:\\Users\\alice\\.local\\bin\\claude.exe',
      version: '2.1.345',
    })
    expect(winPinned).toEqual({
      command: 'claude.exe install 2.1.345',
      run: { program: 'C:\\Users\\alice\\.local\\bin\\claude.exe', args: ['install', '2.1.345'] },
    })

    const customPinned = selfUpdatePlan(
      installs,
      '/opt/custom/bin/claude',
      'linux',
      true,
      '2.1.345',
    )
    expect(customPinned).toEqual({
      command: '/opt/custom/bin/claude install 2.1.345',
      run: { program: '/opt/custom/bin/claude', args: ['install', '2.1.345'] },
    })

    // Rejects non-semver strings and falls back safely to `claude update`.
    const unsafeFallback = selfUpdatePlan(
      installs,
      '/home/alice/.local/bin/claude',
      'linux',
      false,
      '2.1.347; rm -rf /',
    )
    expect(unsafeFallback).toEqual({
      command: 'claude update',
      run: { program: '/home/alice/.local/bin/claude', args: ['update'] },
    })
  })
})

describe('pnpm 12 global install detection across Linux, macOS, and Windows (#7053)', () => {
  const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'

  it('parses pnpm 12 POSIX shell shims with # cmd-shim-target= and $basedir_abs across native and JS CLIs', () => {
    const linuxShim = '/home/alice/.local/share/pnpm/bin/opencode'
    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const pnpm12NativeShim = [
      '#!/bin/sh',
      'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
      'basedir="$basedir_abs"',
      'basedir_win="$basedir"',
      `export NODE_PATH='/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/.pnpm/node_modules'`,
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      'exit $?',
      `# cmd-shim-target=${linuxTarget}`,
      '',
    ].join('\n')

    expect(shellShimTarget(pnpm12NativeShim, linuxShim)).toBe(linuxTarget)
    // Also works when `# cmd-shim-target=` trailer is absent (relies on `$basedir_abs` single-quoted path).
    const withoutMarker = pnpm12NativeShim.replace(`# cmd-shim-target=${linuxTarget}\n`, '')
    expect(shellShimTarget(withoutMarker, linuxShim)).toBe(linuxTarget)

    // macOS pnpm 12 layout under ~/Library/pnpm.
    const macShim = '/Users/alice/Library/pnpm/bin/opencode'
    const macTarget = `/Users/alice/Library/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const macNativeShim = [
      '#!/bin/sh',
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      'exit $?',
      `# cmd-shim-target=${macTarget}`,
    ].join('\n')
    expect(shellShimTarget(macNativeShim, macShim)).toBe(macTarget)

    // JS CLI shim (e.g. codex/gemini/claude/pi): must ignore "$basedir/node.exe" and "$basedir/node".
    const jsShimPath = '/home/alice/.local/share/pnpm/bin/codex'
    const jsTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@openai/codex/bin/codex.js`
    const pnpm12JsShimWithoutMarker = [
      '#!/bin/sh',
      'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
      `  exec "$basedir/node.exe"  "$basedir_win"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'elif [ -x "$basedir/node" ]; then',
      `  exec "$basedir/node"  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'else',
      `  exec node  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'fi',
    ].join('\n')
    expect(shellShimTarget(pnpm12JsShimWithoutMarker, jsShimPath)).toBe(jsTarget)

    // Shell-script target shim (`#!/bin/sh` runtime): must ignore "$basedir//bin/sh.exe" and "$basedir//bin/sh".
    const shRuntimeShim = [
      '#!/bin/sh',
      'if [ -n "$exe" ] && [ -x "$basedir//bin/sh.exe" ]; then',
      `  exec "$basedir//bin/sh.exe"  "$basedir_win"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode' "$@"`,
      'elif [ -x "$basedir//bin/sh" ]; then',
      `  exec "$basedir//bin/sh"  "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode' "$@"`,
      'fi',
    ].join('\n')
    expect(shellShimTarget(shRuntimeShim, linuxShim)).toBe(
      `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode`,
    )

    // Relocatable shim: relative `# cmd-shim-target=` and relative `export NODE_PATH=`.
    const relocatableShim = [
      '#!/bin/sh',
      `export NODE_PATH="$basedir_abs"/'../global/v11/${hash}/node_modules/.pnpm/node_modules'`,
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      `# cmd-shim-target=../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
    ].join('\n')
    expect(shellShimTarget(relocatableShim, linuxShim)).toBe(linuxTarget)

    // Paths containing spaces and single quotes (shell-escaped as '\'' in exec lines).
    const quotedShim = "/Users/alice/pnpm's home/bin/my-cli"
    const quotedTarget = `/Users/alice/pnpm's home/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode's.exe`
    const quotedShimText = [
      '#!/bin/sh',
      `exec node  "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode'\\''s.exe' "$@"`,
    ].join('\n')
    expect(shellShimTarget(quotedShimText, quotedShim)).toBe(quotedTarget)

    // Earlier pnpm 12 double-quoted "$basedir_abs/..." and legacy pnpm 10 "$basedir/..." shims.
    const doubleQuotedAbs = [
      '#!/bin/sh',
      `exec "$basedir_abs/../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe" "$@"`,
    ].join('\n')
    expect(shellShimTarget(doubleQuotedAbs, linuxShim)).toBe(linuxTarget)

    const legacyPnpm10 = [
      '#!/bin/sh',
      'if [ -x "$basedir/node" ]; then',
      '  exec "$basedir/node"  "$basedir/global/5/node_modules/@opencode/cli/bin/opencode" "$@"',
      'else',
      '  exec node  "$basedir/global/5/node_modules/@opencode/cli/bin/opencode" "$@"',
      'fi',
    ].join('\n')
    expect(shellShimTarget(legacyPnpm10, '/home/alice/.local/share/pnpm/opencode')).toBe(
      '/home/alice/.local/share/pnpm/global/5/node_modules/@opencode/cli/bin/opencode',
    )

    // Windows-generated pnpm 12 sh shim opened from WSL: skips `C:/...` marker and resolves `$basedir_abs`.
    const wslShim = '/mnt/c/Users/alice/AppData/Local/pnpm/bin/opencode'
    const winHostShShim = [
      '#!/bin/sh\r',
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"\r`,
      `# cmd-shim-target=C:/Users/alice/AppData/Local/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe\r`,
    ].join('\n')
    expect(shellShimTarget(winHostShShim, wslShim)).toBe(
      `/mnt/c/Users/alice/AppData/Local/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
    )

    // Cross-mount absolute exec target with `# cmd-shim-target=`.
    const absTarget = `/mnt/data/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const crossMountShim = [
      '#!/bin/sh',
      `exec '${absTarget}'  "$@"`,
      `# cmd-shim-target=${absTarget}`,
    ].join('\n')
    expect(shellShimTarget(crossMountShim, linuxShim)).toBe(absTarget)

    // Context-aware legacy shims: installed target resolves, virtual `pkg:` target returns null.
    const virtualContextShim = [
      '#!/bin/sh',
      '# pnpm-shim-style=context-aware',
      'exec "$basedir/.pnpm-shim-v1" --shim opencode "$0" "pkg:@opencode/cli" -- "$@"',
      '# cmd-shim-target=pkg:@opencode/cli',
    ].join('\n')
    expect(shellShimTarget(virtualContextShim, linuxShim)).toBeNull()

    const installedContextShim = [
      '#!/bin/sh',
      '# pnpm-shim-style=context-aware',
      `exec "$basedir/.pnpm-shim-v1" --shim opencode "$0" "${linuxTarget}" -- "$@"`,
      `# cmd-shim-target=${linuxTarget}`,
    ].join('\n')
    expect(shellShimTarget(installedContextShim, linuxShim)).toBe(linuxTarget)

    // Custom wrapper scripts and NODE_PATH-only `$basedir_abs` references must return null.
    expect(
      shellShimTarget(
        [
          '#!/bin/sh',
          `export NODE_PATH="$basedir_abs"/'../global/v11/${hash}/node_modules/.pnpm/node_modules'`,
          'exec /opt/custom/opencode "$@"',
        ].join('\n'),
        linuxShim,
      ),
    ).toBeNull()
    expect(
      shellShimTarget('#!/usr/bin/env bash\nexec /opt/custom/opencode "$@"\n', linuxShim),
    ).toBeNull()
  })

  it('decodes pnpm 12 native shim sidecar paths and payloads across POSIX and Windows', () => {
    const linuxBin = '/home/alice/.local/share/pnpm/bin/opencode'
    expect(pnpmNativeShimSidecars(linuxBin, 'linux')).toEqual({
      targetSidecar: '/home/alice/.local/share/pnpm/bin/.pnpm-shim-v1-opencode-target',
      exeLinkRecord: null,
      cmdSibling: null,
    })

    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    expect(decodePnpmNativeShimTarget(Buffer.from(linuxTarget, 'utf8'), linuxBin, 'linux')).toBe(
      linuxTarget,
    )
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(
          `exe:../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
          'utf8',
        ),
        linuxBin,
        'linux',
      ),
    ).toBe(linuxTarget)
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(`rustup:/home/alice/.rustup\0${linuxTarget}`, 'utf8'),
        linuxBin,
        'linux',
      ),
    ).toBe(linuxTarget)
    expect(
      decodePnpmNativeShimTarget(Buffer.from('pkg:@opencode/cli', 'utf8'), linuxBin, 'linux'),
    ).toBeNull()
    expect(decodePnpmNativeShimTarget(Buffer.alloc(0), linuxBin, 'linux')).toBeNull()

    const winBin = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.exe'
    expect(pnpmNativeShimSidecars(winBin, 'win32')).toEqual({
      targetSidecar: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\.pnpm-shim-v1-opencode-target',
      exeLinkRecord: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\.pnpm-exe-link-v1-opencode',
      cmdSibling: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.cmd',
    })
    expect(
      pnpmNativeShimSidecars('C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.cmd', 'win32'),
    ).toBeNull()

    const winTarget = `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(
          `exe:..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
          'utf16le',
        ),
        winBin,
        'win32',
      ),
    ).toBe(winTarget)
    // Strips Rust Windows verbatim `\\?\` prefix so `--global-dir` stays clean.
    expect(
      decodePnpmNativeShimTarget(Buffer.from(`\\\\?\\${winTarget}`, 'utf16le'), winBin, 'win32'),
    ).toBe(winTarget)
    expect(
      decodePnpmNativeShimTarget(Buffer.from('pkg:@opencode/cli', 'utf16le'), winBin, 'win32'),
    ).toBeNull()
    // Rejects odd-byte buffers on Windows (invalid UTF-16LE).
    expect(decodePnpmNativeShimTarget(Buffer.from([0x61, 0x00, 0x62]), winBin, 'win32')).toBeNull()
  })

  it('detects pnpm 12 global layouts and generates update/uninstall plans on Linux, macOS, and Windows', async () => {
    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const linuxRealTarget =
      '/home/alice/.local/share/pnpm/global/v11/1cbb-18f31ded22b54aa8-0/node_modules/.pnpm/@opencode+cli@2.5.1/node_modules/@opencode/cli/bin/opencode.exe'
    const macTarget = `/Users/alice/Library/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const winTarget = `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`
    const customLinuxTarget = `/opt/pnpm-pkgs/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const customWinTarget = `D:\\pnpm-pkgs\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`

    expect(
      installMethodOf(OPENCODE.installs!, linuxTarget, { platform: 'linux', home: '/home/alice' }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, linuxTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/home/alice/.local/share/pnpm/global',
    })
    expect(packageGlobalInstallOf(OPENCODE.installs!, linuxRealTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/home/alice/.local/share/pnpm/global',
    })

    expect(
      installMethodOf(OPENCODE.installs!, macTarget, { platform: 'darwin', home: '/Users/alice' }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, macTarget, 'darwin')).toEqual({
      manager: 'pnpm',
      dir: '/Users/alice/Library/pnpm/global',
    })

    expect(
      installMethodOf(OPENCODE.installs!, winTarget, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, winTarget, 'win32')).toEqual({
      manager: 'pnpm',
      dir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
    })

    // Custom --global-dir whose folder name is not literally `global`.
    expect(packageGlobalInstallOf(OPENCODE.installs!, customLinuxTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/opt/pnpm-pkgs',
    })
    expect(packageGlobalInstallOf(OPENCODE.installs!, customWinTarget, 'win32')).toEqual({
      manager: 'pnpm',
      dir: 'D:\\pnpm-pkgs',
    })

    // Local project under a folder named `v11/app` must NOT be misclassified as pnpm global.
    expect(
      globalInstallOf(
        '/work/v11/my-app/node_modules/.pnpm/@opencode+cli@2.5.1/node_modules/@opencode/cli/bin/opencode.exe',
        '@opencode/cli',
        'linux',
      ),
    ).toEqual({ manager: 'npm', dir: null })

    // Sibling CLIs installed globally via pnpm 12 (including inside ~/.local/bin).
    for (const [installs, pkg, relBin] of [
      [CODEX.installs!, '@openai/codex', 'bin/codex.js'],
      [CLAUDE_CODE.installs!, '@anthropic-ai/claude-code', 'cli.js'],
      [GEMINI.installs!, '@google/gemini-cli', 'dist/index.js'],
      [PI.installs!, '@earendil-works/pi-coding-agent', 'dist/cli.js'],
    ] as const) {
      const target = `/home/alice/.local/bin/global/v11/${hash}/node_modules/${pkg}/${relBin}`
      expect(installMethodOf(installs, target, { platform: 'linux', home: '/home/alice' })).toBe(
        'pnpm',
      )
      expect(packageGlobalInstallOf(installs, target, 'linux')).toEqual({
        manager: 'pnpm',
        dir: '/home/alice/.local/bin/global',
      })
    }

    // Update plans work both when pnpm is found on PATH and when only manual commands can be shown.
    const linuxUpdateWithPnpm = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...context,
      platform: 'linux',
      env: { PATH: '/home/alice/.local/share/pnpm:/usr/bin' },
      isExecutable: async (file) => file === '/home/alice/.local/share/pnpm/pnpm',
      program: '/home/alice/.local/share/pnpm/bin/opencode',
      globalDir: '/home/alice/.local/share/pnpm/global',
    })
    expect(linuxUpdateWithPnpm).toEqual({
      command: 'pnpm add -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli@latest',
      run: {
        program: '/home/alice/.local/share/pnpm/pnpm',
        args: [
          'add',
          '-g',
          '--global-dir',
          '/home/alice/.local/share/pnpm/global',
          '@opencode/cli@latest',
        ],
      },
    })

    const linuxUpdateManualOnly = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...context,
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      isExecutable: async () => false,
      program: '/home/alice/.local/share/pnpm/bin/opencode',
      globalDir: '/home/alice/.local/share/pnpm/global',
    })
    expect(linuxUpdateManualOnly).toEqual({
      command: 'pnpm add -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli@latest',
      run: null,
    })

    const winUpdate = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...context,
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\alice\\AppData\\Local\\pnpm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      isExecutable: async (file) => file === 'C:\\Users\\alice\\AppData\\Local\\pnpm\\pnpm.exe',
      program: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.exe',
      globalDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
    })
    expect(winUpdate).toEqual({
      command:
        'pnpm add -g --global-dir C:\\Users\\alice\\AppData\\Local\\pnpm\\global @opencode/cli@latest',
      run: {
        program: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\pnpm.exe',
        args: [
          'add',
          '-g',
          '--global-dir',
          'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
          '@opencode/cli@latest',
        ],
      },
    })

    expect(
      uninstallPlan('pnpm', '@opencode/cli', '/home/alice/.local/share/pnpm/global', 'linux'),
    ).toEqual({
      command: 'pnpm remove -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli',
      tool: 'pnpm',
      args: [
        'remove',
        '-g',
        '--global-dir',
        '/home/alice/.local/share/pnpm/global',
        '@opencode/cli',
      ],
    })
  })
})
