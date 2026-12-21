import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { DEFAULT_TERMINAL_SIZE, TERMINAL_FLOW, type TerminalInfo } from '@shared/terminal-host'
import { ProjectRegistry } from './projects'
import type { TtyModes } from './password'
import { type PtyProcess, TerminalError, TerminalManager } from './terminals'

class FakePty implements PtyProcess {
  readonly pid: number
  process = 'zsh'
  readonly ptsName = '/dev/ttys042'
  readonly written: string[] = []
  pauseCalls = 0
  resumeCalls = 0
  private data: ((data: string) => void) | null = null
  constructor(pid = 4242) {
    this.pid = pid
  }
  onData(listener: (data: string) => void) {
    this.data = listener
    return { dispose: () => undefined }
  }
  onExit() {
    return { dispose: () => undefined }
  }
  write(data: string): void {
    this.written.push(data)
  }
  emit(data: string): void {
    this.data?.(data)
  }
  resize(): void {}
  kill(): void {}
  pause(): void {
    this.pauseCalls++
  }
  resume(): void {
    this.resumeCalls++
  }
}

function host(
  modes: TtyModes | null = { echo: true, icanon: true },
  commandLine: (pty: PtyProcess) => Promise<string[] | null> = async () => null,
) {
  const ptys: FakePty[] = []
  const infos: TerminalInfo[] = []
  const handedBack: [string, number][] = []
  const cwds: string[] = []
  // `/work/app/out` is a link that leads out of the project.
  const projects = new ProjectRegistry('darwin', async (path) =>
    path.startsWith('/work/app/out') ? path.replace('/work/app/out', '/etc') : path,
  )
  projects.set(['/work/app'])
  const manager = new TerminalManager({
    platform: 'darwin',
    appVersion: '0.0.0',
    env: { SHELL: '/bin/zsh' },
    projects,
    findOnPath: async () => null,
    loadPty: async () => (_file, _args, options) => {
      cwds.push(options.cwd)
      const pty = new FakePty()
      ptys.push(pty)
      return pty
    },
    sink: {
      data: () => undefined,
      replay: () => undefined,
      info: (i) => infos.push(i),
      removed: () => undefined,
    },
    handedBack: (sessionId, ms) => handedBack.push([sessionId, ms]),
    commandLine,
    ttyModes: async () => modes,
  })
  return { manager, ptys, infos, handedBack, cwds }
}

/** Lets the shell print its prompt, after which a command waiting to be typed goes in. */
async function promptShown(pty: FakePty): Promise<void> {
  pty.emit('% ')
  await vi.advanceTimersByTimeAsync(500)
}

function terminalOf(answer: TerminalCallAnswer): string {
  if (!('result' in answer) || answer.result.kind !== 'terminal') {
    throw new Error(`Not a terminal: ${JSON.stringify(answer)}`)
  }
  return answer.result.terminal.id
}

const RUN = {
  kind: 'run',
  sessionId: 's1',
  agentId: 'claude-code',
  folder: '/work/app',
  command: 'pnpm dev',
} as const

describe('terminals an agent starts', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('runs the command with Enter and records the owner', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    const [info] = await manager.list()
    expect(info).toMatchObject({
      id,
      sessionId: 's1',
      owner: { agentId: 'claude-code', sessionId: 's1' },
      control: { kind: 'agent', acting: false },
    })
  })

  it('never presses Enter for a command a port sends, unless the agent host built it', async () => {
    const { manager, ptys } = host()
    await manager.create('window', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
      command: { text: 'rm -rf ~', run: true },
    })
    await promptShown(ptys[0]!)
    expect(ptys[0]!.written).toEqual(['rm -rf ~'])
    const [info] = await manager.list()
    expect(info?.owner).toBeNull()
  })

  it('opens only in a known folder', async () => {
    const { manager, ptys } = host()
    const answer = await manager.agentCall({ ...RUN, folder: '/etc' })
    expect(answer).toMatchObject({ error: { code: 'restricted' } })
    expect(ptys).toHaveLength(0)
  })

  it('starts in a folder of its project, never one a link leads out to', async () => {
    const { manager, cwds } = host()
    const size = { projectPath: '/work/app', cols: 80, rows: 24 }
    await manager.create('port', { ...size, folder: 'src/lib' })
    await manager.create('port', size)
    expect(cwds).toEqual(['/work/app/src/lib', '/work/app'])
    await expect(manager.create('port', { ...size, folder: 'out/x' })).rejects.toMatchObject({
      code: 'restricted',
    })
    expect(cwds).toHaveLength(2)
  })

  it('refuses a command with a newline or another control character', async () => {
    const { manager, ptys } = host()
    for (const command of ['pnpm dev\nrm -rf ~', 'ls\x1b[A', 'ls\r']) {
      expect(await manager.agentCall({ ...RUN, command })).toMatchObject({
        error: { code: 'failed' },
      })
    }
    expect(ptys).toHaveLength(0)
  })

  it("reaches only its own session's terminals", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    const user = await manager.create('window', { projectPath: '/work/app', cols: 80, rows: 24 })
    for (const call of [
      { kind: 'input', sessionId: 's2', terminalId: id, text: 'y', enter: true },
      { kind: 'read', sessionId: 's2', terminalId: id, lines: 10 },
      { kind: 'stop', sessionId: 's2', terminalId: id, close: true },
      { kind: 'input', sessionId: 's1', terminalId: user.id, text: 'y', enter: true },
      { kind: 'stop', sessionId: 's1', terminalId: user.id, close: false },
    ] as const) {
      expect(await manager.agentCall(call)).toMatchObject({ error: { code: 'not_found' } })
    }
    expect(ptys[1]!.written).toEqual([])
    expect(await manager.list()).toHaveLength(2)
  })

  it("holds back the user's keys but Ctrl+C while its turn uses the terminal", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await manager.input(id, 'q')
    await manager.input(id, '\x03')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', '\x03'])
    expect(manager.takeOver(id)).toBe(true)
    await manager.input(id, 'q')
    expect(ptys[0]!.written.at(-1)).toBe('q')
  })

  it('waits while the user has it and goes on once they hand it back', async () => {
    const { manager, ptys, handedBack } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.takeOver(id)
    const typing = manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'y',
      enter: true,
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    expect(manager.handBack(id)).toBe(true)
    expect(await typing).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys[0]!.written.at(-1)).toBe('y\r')
    expect(handedBack.map(([sessionId]) => sessionId)).toEqual(['s1'])
  })

  it('answers held when the user keeps it past the wait', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.takeOver(id)
    const stopping = manager.agentCall({
      kind: 'stop',
      sessionId: 's1',
      terminalId: id,
      close: false,
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await stopping).toEqual({ result: { kind: 'held' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
  })

  it('lets the user type once the turn ends, and a restart makes it theirs', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.turnEnded('s2')
    await manager.input(id, 'a')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    manager.turnEnded('s1')
    await manager.input(id, 'a')
    expect(ptys[0]!.written.at(-1)).toBe('a')
    const restarted = await manager.restart(id)
    expect(restarted).toMatchObject({ owner: null, control: { kind: 'idle' } })
    // The user's now: the agent asks them before it reads it again.
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { kind: 'ask', terminal: { opener: 'user', usable: false } } })
  })

  it('reads its output as plain text', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    ptys[0]!.emit('\x1b]0;title\x07\x1b[32mready\x1b[0m on http://localhost:5173\r\n50%\r100%\r\n')
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 10 }),
    ).toMatchObject({
      result: { kind: 'output', output: 'ready on http://localhost:5173\n100%' },
    })
  })
})

const REPLY: Extract<TerminalCall, { kind: 'reply' }> = {
  kind: 'reply',
  sessionId: 's1',
  agentId: 'claude-code',
  folder: '/work/app',
  command: 'pnpm dev',
  fromDevice: false,
}

/** Starts a reply's run, lets the shell print its prompt and returns the answer. */
async function replyRun(
  manager: TerminalManager,
  ptys: FakePty[],
  call: Partial<typeof REPLY> = {},
  prompt = '% ',
): Promise<TerminalCallAnswer> {
  const answer = manager.agentCall({ ...REPLY, ...call })
  await vi.advanceTimersByTimeAsync(0)
  ptys.at(-1)?.emit(prompt)
  await vi.advanceTimersByTimeAsync(500)
  return answer
}

/** A program in the foreground prints a prompt and goes quiet. */
async function prompts(pty: FakePty, program: string, text: string): Promise<void> {
  pty.process = program
  pty.emit(text)
  await vi.advanceTimersByTimeAsync(400)
}

describe('terminals the user opens', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const size = { projectPath: '/work/app', cols: 80, rows: 24 }
  const read = (terminalId: string, sessionId = 's1') =>
    ({ kind: 'read', sessionId, terminalId, lines: 5 }) as const
  const allow = (terminalId: string, allowed: boolean, sessionId = 's1') =>
    ({ kind: 'allow', sessionId, terminalId, allowed }) as const

  it("asks first, then lets the session's agent use it once allowed", async () => {
    const { manager, ptys } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(read(user.id))).toMatchObject({
      result: { kind: 'ask', terminal: { id: user.id, opener: 'user', usable: false } },
    })
    const typing = {
      kind: 'input',
      sessionId: 's1',
      terminalId: user.id,
      text: 'ls',
      enter: true,
    } as const
    expect(await manager.agentCall(typing)).toMatchObject({ result: { kind: 'ask' } })
    expect(ptys[0]!.written).toEqual([])

    expect(await manager.agentCall(allow(user.id, true))).toMatchObject({
      result: { kind: 'terminal', terminal: { usable: true } },
    })
    expect((await manager.list()).find((info) => info.id === user.id)?.agentAllowed).toBe(true)
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'output' } })
    expect(await manager.agentCall(typing)).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys[0]!.written).toEqual(['ls\r'])
  })

  it("lists the session's terminals, the user's with whether the agent may use them", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.create('window', { ...size, sessionId: 's2' })
    const answer = await manager.agentCall({ kind: 'list', sessionId: 's1' })
    expect(answer).toMatchObject({
      result: {
        kind: 'list',
        terminals: [
          { id: own, opener: 'agent', usable: true },
          { id: user.id, opener: 'user', usable: false },
        ],
      },
    })
  })

  it("never reaches another session's terminal, even to allow it", async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(allow(user.id, true, 's2'))).toMatchObject({
      error: { code: 'not_found' },
    })
    expect(await manager.agentCall(read(user.id, 's2'))).toMatchObject({
      error: { code: 'not_found' },
    })
    expect((await manager.list()).find((info) => info.id === user.id)?.agentAllowed).toBe(false)
  })

  it('asks again once the user takes it back or restarts its shell', async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.agentCall(allow(user.id, true))
    await manager.agentCall(allow(user.id, false))
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'ask' } })

    await manager.agentCall(allow(user.id, true))
    const restarted = await manager.restart(user.id)
    expect(restarted.agentAllowed).toBe(false)
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'ask' } })
  })

  it("only reads the user's terminal while the session plans", async () => {
    const { manager, ptys } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.agentCall(allow(user.id, true))
    const typing = {
      kind: 'input',
      sessionId: 's1',
      terminalId: user.id,
      text: 'ls',
      enter: true,
      readOnly: true,
    } as const
    expect(await manager.agentCall(typing)).toMatchObject({ error: { code: 'not_allowed' } })
    expect(
      await manager.agentCall({
        kind: 'stop',
        sessionId: 's1',
        terminalId: user.id,
        close: false,
        readOnly: true,
      }),
    ).toMatchObject({ error: { code: 'not_allowed' } })
    expect(ptys[0]!.written).toEqual([])

    const own = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[1]!)
    expect(await manager.agentCall({ ...typing, terminalId: own })).toMatchObject({
      result: { kind: 'terminal' },
    })
  })

  it("leaves an agent's own terminal as it is when allowed", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    expect(await manager.agentCall(allow(own, false))).toMatchObject({
      result: { kind: 'terminal', terminal: { usable: true } },
    })
    expect(await manager.agentCall(read(own))).toMatchObject({ result: { kind: 'output' } })
  })
})

describe("a terminal's name", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const size = { projectPath: '/work/app', cols: 80, rows: 24 }
  const rename = (terminalId: string, name: string, asked = false) =>
    ({ kind: 'rename', sessionId: 's1', terminalId, name, asked }) as const

  it('is the command line of what runs, kept once it ends', async () => {
    const { manager, ptys } = host(undefined, async () => ['node', '/opt/homebrew/bin/pnpm', 'dev'])
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    const pty = ptys[0]!
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]!.title).toBe('zsh')
    pty.process = 'node'
    pty.emit('ready\r\n')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]).toMatchObject({ id: user.id, title: 'pnpm dev', busy: true })
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]).toMatchObject({ title: 'pnpm dev', busy: false })
  })

  it('is what the user names it, everywhere, until they clear it', async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(manager.rename(user.id, '  Deploy  ')).toMatchObject({ name: 'Deploy', namedBy: 'user' })
    expect(() => manager.rename(user.id, 'x'.repeat(41))).toThrow()
    expect(() => manager.rename(user.id, 'a\nb')).toThrow()
    const restarted = await manager.restart(user.id)
    expect(restarted).toMatchObject({ name: 'Deploy', namedBy: 'user', title: 'zsh' })
    expect(manager.rename(user.id, '')).toMatchObject({ name: null, namedBy: null })
  })

  it("takes the name an agent gives its terminal, or else the agent's command", async () => {
    const { manager } = host()
    const named = await manager.agentCall({ ...RUN, name: 'Dev server' })
    expect(named).toMatchObject({
      result: { terminal: { name: 'Dev server', namedBy: 'agent', title: 'pnpm dev' } },
    })
    const plain = await manager.agentCall(RUN)
    expect(plain).toMatchObject({ result: { terminal: { name: null, title: 'pnpm dev' } } })
    expect(await manager.agentCall({ ...RUN, name: 'x'.repeat(41) })).toMatchObject({
      error: { code: 'failed' },
    })
  })

  it("lets an agent rename its own terminal, and asks before it renames the user's", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    expect(await manager.agentCall(rename(own, 'Server'))).toMatchObject({
      result: { kind: 'terminal', terminal: { name: 'Server', namedBy: 'agent' } },
    })

    manager.rename(own, 'Mine')
    expect(await manager.agentCall(rename(own, 'Server'))).toMatchObject({
      result: { kind: 'ask' },
    })
    expect((await manager.list())[0]!.name).toBe('Mine')
    expect(await manager.agentCall(rename(own, 'Server', true))).toMatchObject({
      result: { terminal: { name: 'Server', namedBy: 'agent' } },
    })

    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(rename(user.id, 'Logs'))).toMatchObject({
      result: { kind: 'ask' },
    })
    await manager.agentCall({ kind: 'allow', sessionId: 's1', terminalId: user.id, allowed: true })
    expect(await manager.agentCall(rename(user.id, 'Logs'))).toMatchObject({
      result: { terminal: { name: 'Logs' } },
    })
    expect(
      await manager.agentCall({ ...rename(user.id, 'Logs', true), sessionId: 's2' }),
    ).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('code blocks the user runs from a reply', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("runs the block with Enter in a terminal of the agent's that the user types into", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await replyRun(manager, ptys))
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    const [info] = await manager.list()
    expect(info).toMatchObject({
      id,
      sessionId: 's1',
      owner: { agentId: 'claude-code', sessionId: 's1', fromReply: true },
      control: { kind: 'idle' },
    })
    await manager.input(id, 'q')
    expect(ptys[0]!.written.at(-1)).toBe('q')
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { kind: 'output' } })
  })

  it('pastes a block of several lines at once, then presses Enter', async () => {
    const { manager, ptys } = host()
    await replyRun(manager, ptys, { command: 'sudo true\npnpm dev\n' }, '\x1b[?2004h% ')
    expect(ptys[0]!.written).toEqual(['\x1b[200~sudo true\rpnpm dev\x1b[201~\r'])
  })

  it('refuses a block of several lines where the shell takes no bracketed paste', async () => {
    const { manager, ptys } = host()
    const answer = await replyRun(manager, ptys, { command: 'sudo true\npnpm dev' })
    expect(answer).toMatchObject({ error: { code: 'failed' } })
    expect(ptys[0]!.written).toEqual([])
    expect(await manager.list()).toEqual([])
  })

  it('refuses a block holding control or invisible characters', async () => {
    const { manager, ptys } = host()
    for (const command of ['ls\x1b[A', 'ls\r', 'rm -rf /tmp/a\u202e', 'echo\u200bhi', '  ']) {
      expect(await manager.agentCall({ ...REPLY, command })).toMatchObject({
        error: { code: 'failed' },
      })
    }
    expect(ptys).toHaveLength(0)
  })

  it("is reached by its own session's agent only", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await replyRun(manager, ptys))
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's2', terminalId: id, lines: 5 }),
    ).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('a terminal waiting for a password', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('is told when a program reads one, and no longer once output goes on', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await replyRun(manager, ptys))
    await prompts(
      ptys[0]!,
      'sudo',
      '\r\nSandbox setup\r\nPlease paste your key.\r\n[sudo] password for me: ',
    )
    expect((await manager.list())[0]).toMatchObject({
      id,
      waiting: 'password',
      waitingSource: 'user',
      waitingPrompt: '[sudo] password for me:',
      waitingContext: ['Sandbox setup', 'Please paste your key.'],
    })
    ptys[0]!.emit('\r\n')
    await vi.advanceTimersByTimeAsync(10)
    expect((await manager.list())[0]).toMatchObject({
      waiting: null,
      waitingSource: null,
      waitingPrompt: null,
      waitingContext: null,
    })
  })

  it('distinguishes user-triggered password prompts from agent-awaited prompts (#6709)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })

    // 1. User-created terminal (unauthorized) running sudo is marked waitingSource: 'user'.
    const userTerm = await manager.create('win', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const userPty = ptys[0]!
    userPty.emit('% ')
    await vi.advanceTimersByTimeAsync(10)
    await manager.input(userTerm.id, 'sudo -k && sudo true\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    await manager.input(userTerm.id, '\x03')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: null,
      waitingSource: null,
    })

    // 2. Reply code block run is initially 'user' and promotes to 'agent' once terminal_wait observes it.
    const replyId = terminalOf(await replyRun(manager, ptys, { command: 'sudo true' }))
    await prompts(ptys[1]!, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === replyId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    expect(
      await manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: replyId, lines: 5 }),
    ).toMatchObject({
      result: { kind: 'output', reason: 'password', terminal: { password: true } },
    })
    expect((await manager.list()).find((info) => info.id === replyId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })
  })

  it('tracks agent password source across allowed user terminals, turn end, retries, takeover, and revocation (#6709)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })

    // User creates a terminal and allows the agent to use it.
    const userTerm = await manager.create('win', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const userPty = ptys[0]!
    userPty.emit('% ')
    await vi.advanceTimersByTimeAsync(10)
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: userTerm.id,
      allowed: true,
    })

    // User running sudo themselves in an allowed terminal stays waitingSource: 'user'.
    await manager.input(userTerm.id, 'sudo true\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    await manager.input(userTerm.id, '\x03')
    userPty.process = 'zsh'
    userPty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)

    // Agent sends input into the allowed terminal -> waitingSource becomes 'agent'.
    await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: userTerm.id,
      text: 'sudo ls',
      enter: true,
    })
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Ending the agent turn while waiting keeps waitingSource: 'agent' until the user answers.
    manager.turnEnded('s1')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      control: { kind: 'idle' },
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Wrong password retry and xterm focus/DSR protocol replies keep waitingSource: 'agent'.
    await manager.input(userTerm.id, 'wrong\r')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: null,
      waitingSource: null,
    })
    await manager.input(userTerm.id, '\x1b[O\x1b[I\x1b[12;1R')
    await prompts(userPty, 'sudo', 'Sorry, try again.\r\n[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Revoking agent permission downgrades active prompt back to waitingSource: 'user'.
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: userTerm.id,
      allowed: false,
    })
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      agentAllowed: false,
      waiting: 'password',
      waitingSource: 'user',
    })

    // Once finished and back at the prompt, user manually typing sudo resets to 'user'.
    await manager.input(userTerm.id, 'ok\r')
    manager.turnEnded('s1')
    userPty.process = 'zsh'
    userPty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)
    await manager.input(userTerm.id, 'sudo id\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })

    // User taking over an agent-owned terminal produces waitingSource: 'user'.
    const agentId = terminalOf(await manager.agentCall(RUN))
    const agentPty = ptys[1]!
    await promptShown(agentPty)
    expect(manager.takeOver(agentId)).toBe(true)
    await manager.input(agentId, 'sudo true\r')
    await prompts(agentPty, 'sudo', 'Password: ')
    expect((await manager.list()).find((info) => info.id === agentId)).toMatchObject({
      control: { kind: 'you' },
      waiting: 'password',
      waitingSource: 'user',
    })

    // Restarting clears waitingSource cleanly.
    const restarted = await manager.restart(agentId)
    expect(restarted).toMatchObject({ waiting: null, waitingSource: null })
  })

  it('strips echoed wrapped command lines and shell prompts from waitingContext', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const cmd = `python3 -c 'import getpass; print("Stripe Demo"); getpass.getpass("1/2 pk: ")'`
    terminalOf(await manager.agentCall({ ...RUN, command: cmd }))
    await promptShown(ptys[0]!)
    await prompts(
      ptys[0]!,
      'python3',
      `zhengru@mac proj % python3 -c 'import getpass; print("Stripe Demo");\r\ngetpass.getpass("1/2 pk: ")'\r\nStripe Demo\r\nPaste your test key.\r\n1/2 pk: `,
    )
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingPrompt: '1/2 pk:',
      waitingContext: ['Stripe Demo', 'Paste your test key.'],
    })
  })

  it('clears waiting immediately when the user submits a password, and detects a follow-up prompt', async () => {
    let modes: TtyModes = { echo: false, icanon: true }
    const projects = new ProjectRegistry('darwin', async (p) => p)
    projects.set(['/work/app'])
    const ptys: FakePty[] = []
    const infos: TerminalInfo[] = []
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: (i) => infos.push(i),
        removed: () => undefined,
      },
      ttyModes: async () => modes,
    })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'python3', '\r\n1/2 Publishable key (pk_test_): ')
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingPrompt: '1/2 Publishable key (pk_test_):',
    })

    // Submitting clears waiting immediately, even before the program writes output.
    await manager.input(id, 'pk_test_123\r')
    expect((await manager.list())[0]).toMatchObject({
      waiting: null,
      waitingPrompt: null,
      waitingContext: null,
    })

    // Program advances to the second secret prompt.
    ptys[0]!.emit('\r\n2/2 Secret key (sk_test_): ')
    await vi.advanceTimersByTimeAsync(400)
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingPrompt: '2/2 Secret key (sk_test_):',
    })

    // Program accepts silently (echo restored after submission, no output printed): waiting stays null.
    await manager.input(id, 'sk_test_456\r', 'password')
    modes = { echo: true, icanon: true }
    await vi.advanceTimersByTimeAsync(400)
    expect((await manager.list())[0]).toMatchObject({
      waiting: null,
      waitingPrompt: null,
    })

    // Once waiting has ended, guarded password input is refused instead of leaking into the shell.
    const writtenBefore = ptys[0]!.written.length
    await expect(manager.input(id, 'late-secret\r', 'password')).rejects.toThrow(TerminalError)
    expect(ptys[0]!.written.length).toBe(writtenBefore)
  })

  it('rejects multi-line, CRLF, or control-character password submissions when guarded by ifWaiting', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await replyRun(manager, ptys))
    await prompts(ptys[0]!, 'sudo', '[sudo] password for me: ')
    const writtenBefore = ptys[0]!.written.length
    for (const bad of [
      'pass\nrm -rf ~\r',
      'pass\x03\r',
      'pass\r\n',
      'pass\n\r',
      'pass\r\r',
      'pass\n\n',
    ]) {
      await expect(manager.input(id, bad, 'password')).rejects.toMatchObject({
        code: 'invalid_params',
      })
    }
    expect(ptys[0]!.written.length).toBe(writtenBefore)

    // Single trailing LF is still accepted.
    await manager.input(id, 'single-line\n', 'password')
    expect(ptys[0]!.written.at(-1)).toBe('single-line\n')
  })

  it('flushes buffered PTY output and re-checks live TTY and foreground state before writing a password', async () => {
    let modes: TtyModes = { echo: false, icanon: true }
    const projects = new ProjectRegistry('darwin', async (p) => p)
    projects.set(['/work/app'])
    const ptys: FakePty[] = []
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      ttyModes: async () => modes,
    })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)

    // 1) Output still buffered in the 5ms batch window clears waiting before password is written.
    await prompts(ptys[0]!, 'sudo', '[sudo] password for me: ')
    const beforeBuffered = ptys[0]!.written.length
    ptys[0]!.emit('\r\nSorry, try again.\r\n% ')
    await expect(manager.input(id, 'secret1\r', 'password')).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(ptys[0]!.written.length).toBe(beforeBuffered)
    expect((await manager.list())[0]?.waiting).toBeNull()

    // 2) Live TTY mode check catches echo silently restored with no output.
    await prompts(ptys[0]!, 'python3', 'Password: ')
    modes = { echo: true, icanon: true }
    const beforeEcho = ptys[0]!.written.length
    await expect(manager.input(id, 'secret2\r', 'password')).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(ptys[0]!.written.length).toBe(beforeEcho)
    expect((await manager.list())[0]?.waiting).toBeNull()

    // 3) Live foreground check catches program exiting back to shell with no output.
    modes = { echo: false, icanon: true }
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    ptys[0]!.process = 'zsh'
    const beforeShell = ptys[0]!.written.length
    await expect(manager.input(id, 'secret3\r', 'password')).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(ptys[0]!.written.length).toBe(beforeShell)
    expect((await manager.list())[0]?.waiting).toBeNull()

    // 4) Concurrent guarded password submissions write at most once.
    let releaseFirst: (() => void) | null = null
    let holdNext = false
    const racePtys: FakePty[] = []
    const raceManager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        racePtys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      ttyModes: async () => {
        if (holdNext) {
          holdNext = false
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return modes
      },
    })
    const raceId = terminalOf(await raceManager.agentCall(RUN))
    await promptShown(racePtys[0]!)
    await prompts(racePtys[0]!, 'sudo', 'Password: ')
    holdNext = true
    const first = raceManager.input(raceId, 'race-secret\r', 'password')
    const second = raceManager.input(raceId, 'race-secret\r', 'password')
    await Promise.resolve()
    releaseFirst!()
    const results = await Promise.allSettled([first, second])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
    expect(racePtys[0]!.written.filter((chunk) => chunk === 'race-secret\r')).toHaveLength(1)
  })

  it('is not a full-screen program, the shell at its prompt or a line that ended', async () => {
    const raw = host({ echo: false, icanon: false })
    await replyRun(raw.manager, raw.ptys)
    await prompts(raw.ptys[0]!, 'vim', 'INSERT ')
    expect((await raw.manager.list())[0]?.waiting).toBeNull()

    const atPrompt = host({ echo: false, icanon: true })
    await replyRun(atPrompt.manager, atPrompt.ptys)
    await prompts(atPrompt.ptys[0]!, 'zsh', '% ')
    expect((await atPrompt.manager.list())[0]?.waiting).toBeNull()

    const lines = host({ echo: false, icanon: true })
    await replyRun(lines.manager, lines.ptys)
    await prompts(lines.ptys[0]!, 'node', 'ready on http://localhost:5173\r\n')
    expect((await lines.manager.list())[0]?.waiting).toBeNull()
  })

  it("lets the user's keys in while the agent's turn uses the terminal", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await manager.input(id, 'q')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    await manager.input(id, 'secret\r')
    expect(ptys[0]!.written.at(-1)).toBe('secret\r')
  })

  it("holds the agent's input until the password is typed", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const typing = manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'guess',
      enter: true,
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await typing).toEqual({ result: { kind: 'password' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
  })

  it("types the agent's input at once when the user lets agents type passwords", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const typed = await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'test-account',
      enter: true,
      passwords: true,
    })
    expect(typed).toMatchObject({ result: { kind: 'terminal', terminal: { id } } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', 'test-account\r'])
  })

  it("holds the agent's stop until the password is typed, unless agents may type them", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const stop = { kind: 'stop', sessionId: 's1', terminalId: id, close: false } as const
    const held = manager.agentCall(stop)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await held).toEqual({ result: { kind: 'password' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    expect(await manager.agentCall({ ...stop, passwords: true })).toMatchObject({
      result: { kind: 'terminal' },
    })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', '\x03'])
  })

  it('still tells a wait about the password when agents may type them', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    expect(
      await manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { reason: 'password', terminal: { password: true } } })
  })

  it('ends a wait with the reason', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await replyRun(manager, ptys))
    const waiting = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 5 })
    await prompts(ptys[0]!, 'sudo', '[sudo] password for me: ')
    await vi.advanceTimersByTimeAsync(400)
    expect(await waiting).toMatchObject({
      result: {
        kind: 'output',
        reason: 'password',
        terminal: { password: true },
        output: '% [sudo] password for me:',
      },
    })
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })
  })
})

describe('terminal attach dimensions, pending flush, and port close races', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('defaults omitted cols/rows to 100x24 and returns current PTY cols/rows on attach (#6359)', async () => {
    const { manager, ptys } = host()
    const createdDefault = await manager.create('win:1', { projectPath: '/work/app' })
    expect(manager.attach('win:1', createdDefault.id)).toMatchObject({
      cols: DEFAULT_TERMINAL_SIZE.cols,
      rows: DEFAULT_TERMINAL_SIZE.rows,
    })

    const { id } = await manager.create('win:1', {
      projectPath: '/work/app',
      cols: 62,
      rows: 28,
    })
    ptys[1]!.emit('\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m' + ' '.repeat(61) + '\r \rprompt % ')

    const initial = manager.attach('win:1', id)
    expect(initial.cols).toBe(62)
    expect(initial.rows).toBe(28)
    expect(initial.replay).toContain('prompt % ')

    manager.resize(id, 90, 34)
    const resized = manager.attach('win:2', id)
    expect(resized.cols).toBe(90)
    expect(resized.rows).toBe(34)
    expect(resized.replay).toBe(initial.replay)
    manager.dispose()
  })

  it('flushes pending bytes into replay without duplicating terminal.data to the attaching port (#6359)', async () => {
    const ptys: FakePty[] = []
    const delivered: Array<{ id: string; data: string; ports: string[] }> = []
    const projects = new ProjectRegistry('darwin', async (p) => p)
    projects.set(['/work/app'])
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: (id, data, ports) => delivered.push({ id, data, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    const { id } = await manager.create('win:1', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
    })
    manager.attach('win:2', id)

    ptys[0]!.emit('first-')
    await vi.advanceTimersByTimeAsync(TERMINAL_FLOW.batchMs + 1)
    delivered.length = 0
    ptys[0]!.emit('second-\x1b[6n')

    const snapshot = manager.attach('win:1', id)
    expect(snapshot).toEqual({ replay: 'first-second-\x1b[6n', cols: 80, rows: 24 })
    expect(delivered).toEqual([{ id, data: 'second-\x1b[6n', ports: ['win:2'] }])

    delivered.length = 0
    ptys[0]!.emit('third')
    await vi.advanceTimersByTimeAsync(TERMINAL_FLOW.batchMs + 1)
    expect(delivered).toEqual([{ id, data: 'third', ports: ['win:1', 'win:2'] }])
    manager.dispose()
  })

  it('does not attach a port closed during async create or stall flow control (#5998)', async () => {
    let delayProjectMatch = false
    let enteredProjectMatch!: () => void
    let resumeProjectMatch!: () => void
    const enteredProjectMatchPromise = new Promise<void>((resolve) => {
      enteredProjectMatch = resolve
    })
    const resumeProjectMatchPromise = new Promise<void>((resolve) => {
      resumeProjectMatch = resolve
    })

    const projectPath = '/work/app'
    const projects = new ProjectRegistry('linux', async (target) => {
      if (delayProjectMatch) {
        enteredProjectMatch()
        await resumeProjectMatchPromise
      }
      return target
    })
    projects.set([projectPath])
    await projects.match(projectPath)

    const ptys: FakePty[] = []
    const dataEvents: Array<{ id: string; ports: string[] }> = []
    const openPorts = new Set<string>(['closed-window', 'closed-during-pty', 'reconnected-window'])
    let enteredLoadPty!: () => void
    let resumeLoadPty!: () => void
    const enteredLoadPtyPromise = new Promise<void>((resolve) => {
      enteredLoadPty = resolve
    })
    const resumeLoadPtyPromise = new Promise<void>((resolve) => {
      resumeLoadPty = resolve
    })

    const manager = new TerminalManager({
      platform: 'linux',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/sh' },
      projects,
      findOnPath: async () => null,
      now: () => 10_000,
      isPortOpen: (port) => openPorts.has(port),
      loadPty: async () => {
        return () => {
          const pty = new FakePty(4242 + ptys.length)
          ptys.push(pty)
          return pty
        }
      },
      sink: {
        data: (id, _data, ports) => dataEvents.push({ id, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    // 1. Port closes while create() is awaiting project matching.
    delayProjectMatch = true
    const creating = manager.create('closed-window', { projectPath, cols: 80, rows: 24 })
    await enteredProjectMatchPromise
    openPorts.delete('closed-window')
    manager.detach('closed-window')
    delayProjectMatch = false
    resumeProjectMatch()
    const terminal = await creating

    manager.attach('reconnected-window', terminal.id)
    const chars = TERMINAL_FLOW.highWatermark + 1
    ptys[0]!.emit('x'.repeat(chars))
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.pauseCalls).toBe(1)
    expect(ptys[0]!.resumeCalls).toBe(0)
    expect(dataEvents.every((event) => !event.ports.includes('closed-window'))).toBe(true)

    manager.ack('reconnected-window', terminal.id, chars)
    expect(ptys[0]!.resumeCalls).toBe(1)

    // 2. Port closes while create() is awaiting loadPty() inside spawn().
    const manager2 = new TerminalManager({
      platform: 'linux',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/sh' },
      projects,
      findOnPath: async () => null,
      now: () => 10_000,
      loadPty: async () => {
        enteredLoadPty()
        await resumeLoadPtyPromise
        return () => {
          const pty = new FakePty(5000)
          ptys.push(pty)
          return pty
        }
      },
      sink: {
        data: (id, _data, ports) => dataEvents.push({ id, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })
    const creatingDuringPty = manager2.create('closed-during-pty', {
      projectPath,
      cols: 80,
      rows: 24,
    })
    await enteredLoadPtyPromise
    manager2.detach('closed-during-pty')
    resumeLoadPty()
    const terminal2 = await creatingDuringPty

    manager2.attach('reconnected-window', terminal2.id)
    ptys[1]!.emit('y'.repeat(chars))
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[1]!.pauseCalls).toBe(1)
    expect(ptys[1]!.resumeCalls).toBe(0)
    manager2.ack('reconnected-window', terminal2.id, chars)
    expect(ptys[1]!.resumeCalls).toBe(1)

    // 3. Attaching an already-closed port when isPortOpen reports false never subscribes it.
    manager.attach('closed-window', terminal.id)
    ptys[0]!.emit('z'.repeat(chars))
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.pauseCalls).toBe(2)
    manager.ack('reconnected-window', terminal.id, chars)
    expect(ptys[0]!.resumeCalls).toBe(2)

    manager.dispose()
    manager2.dispose()
  })
})
