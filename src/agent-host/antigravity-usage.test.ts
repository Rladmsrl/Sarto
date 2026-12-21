// Google Antigravity's plan limits read through the user's own `agy`, which must never be left to
// open a browser sign-in.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { TextRing } from './ring'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import {
  AGY_FILE_TOKEN_ENV,
  antigravityTokenFile,
  antigravityUsageProbeHome,
  writeAgyTokenFile,
} from './antigravity-token'
import { readAntigravityUsage, type AntigravityUsageDeps } from './antigravity-usage'
import { AgentRequestError } from './connection'
import { tempFolder } from './testing/temp'
import {
  antigravityLimitsExpectMultipleModels,
  antigravityLimitsRead,
  antigravityQuotaGroupKey,
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
  antigravityQuotaSignature,
  antigravityTierMultiple,
  antigravityTierSignIn,
  classifyAntigravityTier,
  parseAntigravityAcpResetTime,
  parseAntigravityAcpUsage,
  parseAntigravityUsage,
  type AntigravityTierCategory,
} from './vendor-usage/antigravity'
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

  it('runs file-backed probes in an isolated probe home without touching conversations and syncs refreshed tokens safely', async () => {
    const home = await tempFolder('sarto-agy-isolated-probe-')
    const initialToken = JSON.stringify({
      token: {
        access_token: 'ya29.initial',
        refresh_token: '1//r1',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
    })
    const refreshedToken = JSON.stringify({
      token: {
        access_token: 'ya29.refreshed',
        refresh_token: '1//r1',
        expiry: '2099-01-02T00:00:00Z',
      },
      auth_method: 'oauth-personal',
    })
    await writeAgyTokenFile(home, initialToken, 'darwin')
    const probeHome = antigravityUsageProbeHome(home, 'darwin')
    const probeToken = antigravityTokenFile(probeHome, 'darwin')

    const seenEnvs: Record<string, string | undefined>[] = []
    await readAntigravityUsage(
      deps(
        async (options) => {
          seenEnvs.push({ ...options.env })
          if (options.args[0] === 'usage') {
            expect(await readFile(probeToken, 'utf8')).toBe(initialToken)
            await mkdir(path.dirname(probeToken), { recursive: true })
            await writeFile(probeToken, refreshedToken, 'utf8')
            return finished(JSON.stringify(usage))
          }
          return finished(JSON.stringify(credits))
        },
        {
          version: '1.5.28',
          env: { HOME: home },
          isolatedTokenHome: home,
        },
      ),
      NOW,
    )

    expect(seenEnvs[0]?.HOME).toBe(probeHome)
    expect(seenEnvs[0]?.[AGY_FILE_TOKEN_ENV]).toBe('1')
    expect(await readFile(antigravityTokenFile(home, 'darwin'), 'utf8')).toBe(refreshedToken)
  })
})

describe('parseAntigravityAcpUsage and timezone disambiguation', () => {
  it('parses Asia/Shanghai CST reset times as UTC+8 instead of US Central UTC-6', () => {
    const now = Date.UTC(2026, 11, 15, 4, 0, 0) // 12:00 Asia/Shanghai
    const parsedMs = parseAntigravityAcpResetTime('2026-12-15 17:00 CST', {
      timeZone: 'Asia/Shanghai',
    })
    expect(parsedMs).toBe(Date.UTC(2026, 11, 15, 9, 0, 0))

    // America/Chicago CST parses as UTC-6.
    const usMs = parseAntigravityAcpResetTime('2026-12-15 17:00 CST', {
      timeZone: 'America/Chicago',
    })
    expect(usMs).toBe(Date.UTC(2026, 11, 15, 23, 0, 0))

    // Preserves accurate cached JSON reset timestamps when minute matches.
    const md = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '- Total tokens: 4,096 (input: 4,000, output: 96)',
      '',
      '### Quota',
      '- **Gemini Models**',
      '  - 5-hour Limit Remaining: 80% (resets 2026-12-15 17:00 CST)',
    ].join('\n')
    const cachedReset = Date.UTC(2026, 11, 15, 9, 0, 42)
    const report = parseAntigravityAcpUsage(
      md,
      now,
      [
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 10,
          resetsAt: cachedReset,
          state: 'ok',
          observedAt: now - 60_000,
          models: ['Gemini 4 Neon'],
        },
      ],
      { timeZone: 'Asia/Shanghai' },
    )
    expect(report?.hasQuotaSection).toBe(true)
    expect(report?.usage.limits[0]).toMatchObject({
      window: 'five_hour_gemini_models',
      usedPercent: 20,
      resetsAt: cachedReset,
      models: ['Gemini 4 Neon'],
    })
  })

  it('sets hasQuotaSection accurately for session-only vs quota-heading replies', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const sessionOnly = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '- Total tokens: 4,096 (input: 4,000, output: 96)',
    ].join('\n')
    const parsedSessionOnly = parseAntigravityAcpUsage(sessionOnly, now)
    expect(parsedSessionOnly).not.toBeNull()
    expect(parsedSessionOnly?.hasQuotaSection).toBe(false)
    expect(parsedSessionOnly?.usage.limits).toEqual([])
    expect(parsedSessionOnly?.context).toEqual({ used: 4096, size: 1048576 })

    const unavailable = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '',
      '### Quota',
      '- **Gemini Models**',
      '  - Weekly Limit Remaining: Quota info unavailable',
    ].join('\n')
    const parsedUnavailable = parseAntigravityAcpUsage(unavailable, now)
    expect(parsedUnavailable?.hasQuotaSection).toBe(true)
    expect(parsedUnavailable?.usage.limits).toEqual([])
  })
})

describe('Antigravity quota group catalog change detection', () => {
  it('normalizes group keys and detects quota group expansion or shrink', () => {
    expect(antigravityQuotaGroupKey('five_hour_gemini_models')).toBe('gemini_models')
    expect(antigravityQuotaGroupKey('seven_day_claude_and_gpt_models')).toBe(
      'claude_and_gpt_models',
    )
    expect(antigravityQuotaGroupKey('gemini_teams_quota_usage')).toBe('gemini_teams_quota')
    expect(antigravityQuotaGroupKey('workspace_ai_credits_usage')).toBe('workspace_ai_credits')

    const freeGemini = [
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 10,
        resetsAt: null,
        state: 'ok' as const,
        observedAt: 1,
        models: ['Gemini 4 Neon'],
      },
    ]
    const multiGroup = [
      ...freeGemini,
      {
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT Models',
        usedPercent: 5,
        resetsAt: null,
        state: 'ok' as const,
        observedAt: 1,
        models: ['Claude Sonnet 4.6', 'GPT-5'],
      },
    ]

    expect(antigravityQuotaSignature(multiGroup)).toBe(
      'groups:claude_and_gpt_models,gemini_models|models:claude sonnet 4.6,gemini 4 neon,gpt-5',
    )
    expect(antigravityQuotaGroupsChanged([], multiGroup)).toBe(false)
    expect(antigravityQuotaGroupsChanged(freeGemini, freeGemini)).toBe(false)
    expect(antigravityQuotaGroupsChanged(freeGemini, multiGroup)).toBe(true)
    expect(antigravityQuotaGroupsShrank(multiGroup, freeGemini)).toBe(true)
    expect(antigravityQuotaGroupsShrank(freeGemini, multiGroup)).toBe(false)
    expect(antigravityLimitsExpectMultipleModels(multiGroup)).toBe(true)
    expect(antigravityLimitsExpectMultipleModels(freeGemini)).toBe(false)
  })
})

describe('Antigravity tier classification and Workspace Team plan support', () => {
  const TIER_CASES: ReadonlyArray<
    readonly [
      id: string,
      category: AntigravityTierCategory | null,
      signIn: 'oauth-personal' | 'oauth-business' | null,
    ]
  > = [
    ['free-tier', 'personal', 'oauth-personal'],
    ['g1-pro-tier', 'personal', 'oauth-personal'],
    ['g1-ultra-tier', 'personal', 'oauth-personal'],
    ['g1-ultra-lite-tier', 'personal', 'oauth-personal'],
    ['ws-gemini-teams-standard-tier', 'workspace', 'oauth-personal'],
    ['ws-gemini-teams-premium-tier', 'workspace', 'oauth-personal'],
    ['ws-ai-ultra-business-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-business-standard-tier', 'workspace', 'oauth-personal'],
    ['ge-business-premium-tier', 'workspace', 'oauth-personal'],
    ['agy-business-paygo-tier', 'workspace', 'oauth-personal'],
    ['unlicensed-tier', 'workspace', 'oauth-personal'],
    ['gcp-ge-standard-tier', 'enterprise', 'oauth-business'],
    ['business-enterprise-tier', 'enterprise', 'oauth-business'],
    ['unknown-tier', null, null],
  ]

  it.each(TIER_CASES)(
    'classifies tier %j as %j and resolves sign-in %j',
    (id, expectedCategory, expectedSignIn) => {
      const meta = { antigravity: { tier: { id, name: 'Plan Name' } } }
      expect(classifyAntigravityTier(id)).toBe(expectedCategory)
      expect(classifyAntigravityTier(meta)).toBe(expectedCategory)
      expect(antigravityTierSignIn(meta)).toBe(expectedSignIn)
      expect(antigravityLimitsRead(antigravityTierSignIn(meta))).toBe(
        expectedSignIn ? 'read' : 'unknown',
      )
    },
  )

  it('never labels Workspace or Team plans with consumer 5x/20x Ultra badges', () => {
    expect(
      antigravityTierMultiple({
        antigravity: {
          tier: {
            id: 'ws-gemini-teams-premium-tier',
            name: 'Team Premium',
            description: '5x Team Standard',
          },
        },
      }),
    ).toBeNull()
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { name: 'Team Premium', description: '5x Team Standard' } },
      }),
    ).toBeNull()
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } },
      }),
    ).toBe('20x')
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra Lite' } },
      }),
    ).toBe('5x')
  })

  it('parses Workspace Team quota and Workspace AI Credits from JSON and ACP markdown', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)

    const teamSummary = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Teams Quota',
                description: "Your usage draws from your organization's shared quota pool.",
                buckets: [],
              },
            ],
          },
        },
      },
      now,
    )
    expect(teamSummary).toEqual({
      limits: [
        {
          window: 'gemini_teams_quota_usage',
          label: 'Usage · Gemini Teams Quota',
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
        },
      ],
      balances: [],
    })

    const creditsAmount = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Workspace AI Credits',
                buckets: [{ name: 'Remaining', remaining_amount: 500 }],
              },
            ],
          },
        },
      },
      now,
    )
    expect(creditsAmount).toEqual({
      limits: [],
      balances: [{ label: 'Workspace AI Credits', amount: 500, currency: 'credits' }],
    })

    const creditsMarkdown = ['### Quota', '- **Workspace AI Credits**', '  - Remaining: 500'].join(
      '\n',
    )
    expect(parseAntigravityAcpUsage(creditsMarkdown, now)?.usage).toEqual({
      limits: [],
      balances: [{ label: 'Workspace AI Credits', amount: 500, currency: 'credits' }],
    })
  })
})
