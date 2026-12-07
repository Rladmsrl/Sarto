import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  installService,
  restartService,
  runTool,
  SERVICE_STOP_TIMEOUT_MS,
  ServiceError,
  SYSTEMD_STOP_TIMEOUT_S,
  SYSTEMD_UNIT,
  systemdUnit,
  uninstallService,
  type CommandResult,
  type RunToolOptions,
  type ServiceDeps,
} from './service'

const OK: CommandResult = { code: 0, stdout: '', stderr: '' }
const COMMAND = {
  program: '/bin/node',
  args: ['/app/main.cjs', 'run'],
  env: { SARTO_DAEMON_SERVICE: '1' },
}

describe('Linux systemd user service management', () => {
  it('writes TimeoutStopSec shorter than the stop tool timeout and escapes unit words', () => {
    const unit = systemdUnit({
      program: '/home/u/.local/share/sarto/node/bin/node',
      args: ['/home/u/.local/share/sarto/daemon/main.cjs', 'run'],
      env: { SARTO_DAEMON_SERVICE: '1' },
    })
    expect(unit).toContain(`TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_S}s`)
    expect(unit).toContain('KillMode=mixed')
    expect(unit).toContain('Restart=always')
    expect(SERVICE_STOP_TIMEOUT_MS).toBeGreaterThan(SYSTEMD_STOP_TIMEOUT_S * 1000)
    // Also exceeds systemd's 90s default in case an older unit or drop-in overrides TimeoutStopSec.
    expect(SERVICE_STOP_TIMEOUT_MS).toBeGreaterThan(90_000)
  })

  it('fails with a clear ServiceError when systemd is not running', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const run = vi.fn(async () => OK)
      const deps: ServiceDeps = {
        platform: 'linux',
        home: dir,
        env: { USER: 'alice' },
        uid: 1000,
        dir,
        run,
        pathExists: async () => false,
      }
      await expect(
        installService(
          deps,
          {
            program: '/bin/node',
            args: ['/app/main.cjs', 'run'],
            env: { SARTO_DAEMON_SERVICE: '1' },
          },
          path.join(dir, 'data'),
        ),
      ).rejects.toThrow(ServiceError)
      expect(run).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('populates XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS when omitted in headless shells', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = []
      const run = vi.fn(async (command: string, args: string[], options?: RunToolOptions) => {
        seenEnvs.push(options?.env)
        if (command === 'loginctl' && args[0] === 'show-user') {
          return { code: 0, stdout: 'no\n', stderr: '' }
        }
        if (command === 'loginctl' && args[0] === 'enable-linger') {
          return { code: 1, stdout: '', stderr: 'Interactive authentication required.' }
        }
        return OK
      })
      const existing = new Set(['/run/systemd/system', '/run/user/1001', '/run/user/1001/bus'])
      const deps: ServiceDeps = {
        platform: 'linux',
        home: dir,
        // `su` without `-` keeps the caller's USER: linger goes to the account of the uid.
        env: { USER: 'root', LOGNAME: 'root' },
        uid: 1001,
        user: 'alice',
        dir,
        lingerDir: path.join(dir, 'linger'),
        run,
        pathExists: async (file) => existing.has(file),
      }
      const installed = await installService(deps, COMMAND, path.join(dir, 'data'))

      expect(installed.file).toBe(path.join(dir, SYSTEMD_UNIT))
      expect(installed.warning).toBe(
        'loginctl enable-linger alice failed with 1: Interactive authentication required.\n' +
          'The service stops when you log out until linger is on: sudo loginctl enable-linger alice',
      )
      expect(run).toHaveBeenCalledWith(
        'loginctl',
        ['enable-linger', 'alice'],
        expect.objectContaining({ env: expect.any(Object) }),
      )
      const content = await readFile(installed.file, 'utf8')
      expect(content).toContain(`TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_S}s`)
      expect(seenEnvs).toHaveLength(5)
      for (const env of seenEnvs) {
        expect(env?.XDG_RUNTIME_DIR).toBe('/run/user/1001')
        expect(env?.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1001/bus')
      }

      expect(await restartService(deps)).toBe(true)
      expect(await uninstallService(deps)).toBe(true)
      expect(await uninstallService(deps)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('removes a disabled or broken systemd unit on uninstall unless still active', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      // systemctl is-active: 0 active, 3 not active, 4 no such unit, 1 could not ask (no bus).
      const makeDeps = (activeCode: number): ServiceDeps => ({
        platform: 'linux',
        home: dir,
        env: { USER: 'alice', XDG_RUNTIME_DIR: '/run/user/1000' },
        uid: 1000,
        dir,
        run: async (command, args) => {
          if (command === 'systemctl' && args.includes('disable')) {
            return { code: 1, stdout: '', stderr: 'Unit sarto.service not loaded.' }
          }
          if (command === 'systemctl' && args.includes('is-active')) {
            return {
              code: activeCode,
              stdout: '',
              stderr: activeCode === 1 ? 'Failed to connect to bus: No medium found' : '',
            }
          }
          return OK
        },
        pathExists: async (file) => file === '/run/systemd/system',
      })
      const command = {
        program: '/bin/node',
        args: ['/app/main.cjs', 'run'],
        env: { SARTO_DAEMON_SERVICE: '1' },
      }
      const unit = path.join(dir, SYSTEMD_UNIT)
      await installService(makeDeps(3), command, path.join(dir, 'data'))
      await expect(uninstallService(makeDeps(0))).rejects.toThrow(ServiceError)
      await expect(uninstallService(makeDeps(1))).rejects.toThrow(ServiceError)
      // A unit whose state could not be read stays, as one still running would.
      await expect(readFile(unit, 'utf8')).resolves.toContain('ExecStart=')
      expect(await uninstallService(makeDeps(3))).toBe(true)
      expect(await uninstallService(makeDeps(3))).toBe(false)
      await installService(makeDeps(3), command, path.join(dir, 'data'))
      expect(await uninstallService(makeDeps(4))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves explicit XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS values', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = []
      const deps: ServiceDeps = {
        platform: 'linux',
        home: dir,
        env: {
          USER: 'bob',
          XDG_RUNTIME_DIR: '/custom/runtime',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom/bus',
        },
        uid: 1002,
        dir,
        run: async (_cmd, _args, options) => {
          seenEnvs.push(options?.env)
          return OK
        },
        pathExists: async (file) => file === '/run/systemd/system',
      }
      const installed = await installService(deps, COMMAND, path.join(dir, 'data'))
      expect(installed.warning).toBeNull()
      for (const env of seenEnvs) {
        expect(env?.XDG_RUNTIME_DIR).toBe('/custom/runtime')
        expect(env?.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/custom/bus')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('passes SERVICE_STOP_TIMEOUT_MS to systemctl restart and disable --now calls', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const calls: Array<{ command: string; args: string[]; timeoutMs?: number }> = []
      const deps: ServiceDeps = {
        platform: 'linux',
        home: dir,
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        uid: 1000,
        user: 'alice',
        dir,
        lingerDir: path.join(dir, 'linger'),
        run: async (command, args, options) => {
          calls.push({ command, args, timeoutMs: options?.timeoutMs })
          return OK
        },
        pathExists: async (file) => file === '/run/systemd/system',
      }
      await installService(deps, COMMAND, path.join(dir, 'data'))
      const installRestart = calls.find(
        (call) => call.command === 'systemctl' && call.args.includes('restart'),
      )
      const installReload = calls.find(
        (call) => call.command === 'systemctl' && call.args.includes('daemon-reload'),
      )
      expect(installRestart?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)
      expect(installReload?.timeoutMs).toBeUndefined()

      calls.length = 0
      await restartService(deps)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args).toEqual(['--user', 'restart', SYSTEMD_UNIT])
      expect(calls[0]?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)

      calls.length = 0
      await uninstallService(deps)
      const disableCall = calls.find(
        (call) => call.command === 'systemctl' && call.args.includes('disable'),
      )
      expect(disableCall?.args).toEqual(['--user', 'disable', '--now', SYSTEMD_UNIT])
      expect(disableCall?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('surfaces timeout and signal failures clearly without misreporting exit code 127', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const baseDeps = (
        handler: (command: string, args: string[]) => CommandResult,
      ): ServiceDeps => ({
        platform: 'linux',
        home: dir,
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        uid: 1000,
        user: 'alice',
        dir,
        lingerDir: path.join(dir, 'linger'),
        run: async (command, args) => handler(command, args),
        pathExists: async (file) => file === '/run/systemd/system',
      })

      const timedOutErr = await installService(
        baseDeps((command, args) =>
          command === 'systemctl' && args.includes('restart')
            ? {
                code: null,
                stdout: '',
                stderr: '',
                signal: 'SIGTERM',
                timedOut: true,
                timeoutMs: SERVICE_STOP_TIMEOUT_MS,
              }
            : OK,
        ),
        COMMAND,
        path.join(dir, 'data'),
      ).catch((err: unknown) => err)
      expect(timedOutErr).toBeInstanceOf(ServiceError)
      expect((timedOutErr as Error).message).toBe(
        `systemctl --user restart ${SYSTEMD_UNIT} timed out after ${SERVICE_STOP_TIMEOUT_MS / 1000}s`,
      )
      expect((timedOutErr as Error).message).not.toContain('127')

      const signalErr = await restartService(
        baseDeps((command, args) =>
          command === 'systemctl' && args.includes('restart')
            ? {
                code: null,
                stdout: '',
                stderr: '',
                signal: 'SIGKILL',
              }
            : OK,
        ),
      ).catch((err: unknown) => err)
      expect(signalErr).toBeInstanceOf(ServiceError)
      expect((signalErr as Error).message).toBe(
        `systemctl --user restart ${SYSTEMD_UNIT} terminated by signal SIGKILL`,
      )
      expect((signalErr as Error).message).not.toContain('127')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips loginctl enable-linger when show-user or the linger marker file confirms linger is enabled', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      const lingerDir = path.join(dir, 'linger')
      const callsA: Array<{ command: string; args: string[] }> = []
      const depsA: ServiceDeps = {
        platform: 'linux',
        home: dir,
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        uid: 1000,
        user: 'alice',
        dir,
        lingerDir,
        run: async (command, args) => {
          callsA.push({ command, args })
          if (command === 'loginctl' && args[0] === 'show-user') {
            return { code: 0, stdout: 'yes\n', stderr: '' }
          }
          if (command === 'loginctl' && args[0] === 'enable-linger') {
            return { code: 1, stdout: '', stderr: 'Should not have been called\n' }
          }
          return OK
        },
        pathExists: async (file) => file === '/run/systemd/system',
      }
      const installedA = await installService(depsA, COMMAND, path.join(dir, 'data'))
      expect(installedA.warning).toBeNull()
      expect(callsA.filter((c) => c.command === 'loginctl').map((c) => c.args)).toEqual([
        ['show-user', 'alice', '-p', 'Linger', '--value'],
      ])

      await mkdir(lingerDir, { recursive: true })
      await writeFile(path.join(lingerDir, 'alice'), '')
      const callsB: Array<{ command: string; args: string[] }> = []
      const depsB: ServiceDeps = {
        ...depsA,
        run: async (command, args) => {
          callsB.push({ command, args })
          if (command === 'loginctl' && args[0] === 'show-user') {
            return { code: 1, stdout: '', stderr: 'User alice not logged in or lingering\n' }
          }
          if (command === 'loginctl' && args[0] === 'enable-linger') {
            return { code: 1, stdout: '', stderr: 'Should not have been called\n' }
          }
          return OK
        },
      }
      const installedB = await installService(depsB, COMMAND, path.join(dir, 'data'))
      expect(installedB.warning).toBeNull()
      expect(callsB.filter((c) => c.command === 'loginctl').map((c) => c.args)).toEqual([
        ['show-user', 'alice', '-p', 'Linger', '--value'],
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to argumentless loginctl enable-linger when user is absent or unsafe', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-service-test-'))
    try {
      for (const unsafeUser of [undefined, '  ', '..', '-alice', 'alice/bob']) {
        const calls: Array<{ command: string; args: string[] }> = []
        const deps: ServiceDeps = {
          platform: 'linux',
          home: dir,
          env: { USER: 'root', XDG_RUNTIME_DIR: '/run/user/1000' },
          uid: 1000,
          user: unsafeUser,
          dir,
          lingerDir: path.join(dir, 'linger'),
          run: async (command, args) => {
            calls.push({ command, args })
            if (command === 'loginctl' && args[0] === 'enable-linger') {
              return { code: 1, stdout: '', stderr: 'Access denied' }
            }
            return OK
          },
          pathExists: async (file) => file === '/run/systemd/system',
        }
        const installed = await installService(deps, COMMAND, path.join(dir, 'data'))
        expect(calls.filter((c) => c.command === 'loginctl').map((c) => c.args)).toEqual([
          ['enable-linger'],
        ])
        expect(installed.warning).toContain('loginctl enable-linger failed with 1: Access denied')
        expect(installed.warning).toContain('sudo loginctl enable-linger $USER')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('runTool', () => {
  it('captures zero and non-zero exit codes accurately', async () => {
    const ok = await runTool(process.execPath, ['-e', 'process.stdout.write("hello")'])
    expect(ok).toEqual({ code: 0, stdout: 'hello', stderr: '' })

    const failed = await runTool(process.execPath, [
      '-e',
      'process.stderr.write("bad"); process.exit(42)',
    ])
    expect(failed).toEqual({ code: 42, stdout: '', stderr: 'bad' })
  })

  it('reports timed-out commands with timedOut=true and code=null rather than 127', async () => {
    const result = await runTool(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
      timeoutMs: 100,
    })
    expect(result.code).toBeNull()
    expect(result.timedOut).toBe(true)
    expect(result.timeoutMs).toBe(100)
    expect(result.signal).toBe('SIGTERM')
  })

  it('reports signal-terminated commands with signal and code=null rather than 127', async () => {
    const result = await runTool(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'])
    expect(result.code).toBeNull()
    expect(result.timedOut).toBeUndefined()
    expect(result.signal).toBe('SIGKILL')
  })

  it('reports ENOENT as exit code 127 with the spawn error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-runtool-test-'))
    try {
      const result = await runTool(path.join(dir, 'does-not-exist-tool'), [])
      expect(result.code).toBe(127)
      expect(result.timedOut).toBeUndefined()
      expect(result.signal).toBeUndefined()
      expect(result.stderr).toContain('ENOENT')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
