// Google Antigravity's plan limits read through the user's own `agy`, which must never be left to
// open a browser sign-in.

import { describe, expect, it } from 'vitest'
import { TextRing } from './ring'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { readAntigravityUsage, type AntigravityUsageDeps } from './antigravity-usage'
import { AgentRequestError } from './connection'
import credits from './vendor-usage/fixtures/agy-credits.json'
import usage from './vendor-usage/fixtures/agy-usage.json'

const NOW = Date.UTC(2026, 10, 17, 3, 45)

function finished(stdout: string, extra: Partial<ProgramRun> = {}, stderr = ''): ProgramRun {
  const output = new TextRing(16 * 1024)
  if (stdout) output.push(stdout)
  if (stderr) output.push(stderr)
  return {
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    output,
    stdout,
    ...extra,
  }
}

function deps(
  run: (options: ProgramOptions) => Promise<ProgramRun>,
  overrides: Partial<AntigravityUsageDeps> = {},
): AntigravityUsageDeps {
  return {
    name: 'Google Antigravity',
    program: '/home/me/.local/bin/agy',
    args: [],
    env: { HOME: '/home/me' },
    cwd: '/data/agent-reports',
    platform: 'darwin' as const,
    timeoutMs: 30_000,
    run,
    ...overrides,
  }
}

describe('reading Google Antigravity’s plan limits with agy', () => {
  it('prefers standalone agy usage --json on 1.5.22+ and then reads /credits, in Sarto’s folder', async () => {
    const asked: ProgramOptions[] = []
    const read = await readAntigravityUsage(
      deps(
        async (options) => {
          asked.push(options)
          return finished(JSON.stringify(options.args[0] === 'usage' ? usage : credits))
        },
        { version: '1.5.23' },
      ),
      NOW,
    )
    expect(asked.map((options) => options.args)).toEqual([
      ['usage', '--json'],
      ['-p', '/credits', '--output-format', 'json'],
    ])
    expect(asked.every((options) => options.cwd === '/data/agent-reports')).toBe(true)
    expect(asked.every((options) => options.env.HOME === '/home/me')).toBe(true)
    expect(asked.every((options) => options.env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true')).toBe(true)
    expect(read.limits.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
    expect(read.balances).toEqual([{ label: 'G1 credits', amount: 0, currency: 'credits' }])
  })

  it('skips agy usage --json and calls agy -p /usage directly on versions below 1.5.22', async () => {
    const asked: ProgramOptions[] = []
    await readAntigravityUsage(
      deps(
        async (options) => {
          asked.push(options)
          return finished(JSON.stringify(options.args.includes('/usage') ? usage : credits))
        },
        { version: '1.5.21' },
      ),
      NOW,
    )
    expect(asked.map((options) => options.args)).toEqual([
      ['-p', '/usage', '--output-format', 'json'],
      ['-p', '/credits', '--output-format', 'json'],
    ])
  })

  it('falls back from agy usage --json to agy -p /usage when the binary rejects the subcommand', async () => {
    const asked: ProgramOptions[] = []
    const read = await readAntigravityUsage(
      deps(async (options) => {
        asked.push(options)
        if (options.args[0] === 'usage') {
          return finished(
            '',
            { code: 2 },
            'Error: unexpected argument "usage".\nPrompts are read only from -p/--print.\n',
          )
        }
        return finished(JSON.stringify(options.args.includes('/usage') ? usage : credits))
      }),
      NOW,
    )
    expect(asked.map((options) => options.args)).toEqual([
      ['usage', '--json'],
      ['-p', '/usage', '--output-format', 'json'],
      ['-p', '/credits', '--output-format', 'json'],
    ])
    expect(read.limits).toHaveLength(4)
  })

  it('stops agy at once on both print-mode and agy usage sign-in prompts without falling back', async () => {
    const asked: string[][] = []
    const read = readAntigravityUsage(
      deps(async (options) => {
        asked.push([...options.args])
        // agy 1.5.9 signed out: it opens the sign-in page and waits for it.
        options.onOutput?.('Authentication required. Please visit the URL to log in:\n')
        expect(options.signal?.aborted).toBe(true)
        return finished('', { code: null, signal: 'SIGTERM', aborted: true })
      }),
      NOW,
    )
    await expect(read).rejects.toSatisfy(
      (error) => error instanceof AgentRequestError && error.kind === 'auth_required',
    )
    expect(asked).toHaveLength(1)

    const askedUsage: string[][] = []
    await expect(
      readAntigravityUsage(
        deps(
          async (options) => {
            askedUsage.push([...options.args])
            const msg =
              'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'
            options.onOutput?.(msg)
            return finished('', { code: 1 }, msg)
          },
          { version: '1.5.23' },
        ),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error) => error instanceof AgentRequestError && error.kind === 'auth_required',
    )
    expect(askedUsage).toHaveLength(1)
  })

  it('fails with agy’s own JSON or CLI stderr error, and on a reply it cannot read', async () => {
    const failed = { status: 'ERROR', error: 'quota service unavailable', num_turns: 0 }
    await expect(
      readAntigravityUsage(
        deps(async () => finished(JSON.stringify(failed), { code: 1 })),
        NOW,
      ),
    ).rejects.toThrow(/quota service unavailable/)

    const apiKeyCalls: ProgramOptions[] = []
    await expect(
      readAntigravityUsage(
        deps(async (options) => {
          apiKeyCalls.push(options)
          return finished(
            '',
            { code: 2 },
            'error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage\n',
          )
        }),
        NOW,
      ),
    ).rejects.toThrow('usage is not available with a Gemini API key')
    expect(apiKeyCalls).toHaveLength(1)

    await expect(
      readAntigravityUsage(
        deps(async () => finished('not json')),
        NOW,
      ),
    ).rejects.toThrow(/\/usage/)
    await expect(
      readAntigravityUsage(
        deps(async () => finished('', { timedOut: true, code: null })),
        NOW,
      ),
    ).rejects.toThrow(/30 s/)
  })

  it('keeps the limits when only the credits cannot be read', async () => {
    const read = await readAntigravityUsage(
      deps(async (options) =>
        options.args[0] === 'usage' || options.args.includes('/usage')
          ? finished(JSON.stringify(usage))
          : finished('', { code: 1 }),
      ),
      NOW,
    )
    expect(read.limits).toHaveLength(4)
    expect(read.balances).toEqual([])
  })
})
