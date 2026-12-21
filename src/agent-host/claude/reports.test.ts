import { describe, expect, it } from 'vitest'
import type { ContextBreakdown } from '@shared/agent-host'
import {
  hasClaudeOAuthToken,
  isOAuthTokenAuthStatus,
  mapAccount,
  mapAuthStatus,
  mapContextUsage,
} from './reports'

const status = (fields: Record<string, unknown>): string => JSON.stringify(fields)
const signedIn = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'alice@example.com',
  subscriptionType: 'max',
}

function autoCompactOf(breakdown: ContextBreakdown): number | undefined {
  return (breakdown as ContextBreakdown & { autoCompactWindow?: number }).autoCompactWindow
}

describe('mapAuthStatus', () => {
  it('preserves authoritative email on oauth_token status and rejects signed-out stale fields (#8060)', () => {
    expect(
      mapAuthStatus(
        status({
          loggedIn: true,
          authMethod: 'oauth_token',
          apiProvider: 'firstParty',
          email: ' bob@example.com ',
        }),
      ),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: 'bob@example.com',
    })
    expect(
      mapAuthStatus(
        status({
          loggedIn: false,
          authMethod: 'none',
          subscriptionType: 'max',
          tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        }),
      ),
    ).toEqual({
      kind: 'none',
      label: 'Not signed in',
      email: null,
    })
  })
})

describe('mapAccount, hasClaudeOAuthToken, and isOAuthTokenAuthStatus (#8060)', () => {
  it('maps CLAUDE_CODE_OAUTH_TOKEN account info without losing authoritative email or plan', () => {
    expect(
      mapAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' }),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: null,
    })
    expect(
      mapAccount({
        tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        apiProvider: 'firstParty',
        email: ' bob@example.com ',
      }),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: 'bob@example.com',
    })
    expect(
      mapAccount({
        tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        subscriptionType: 'pro',
        email: 'bob@example.com',
      }),
    ).toEqual({
      kind: 'account',
      label: 'Claude Pro',
      email: 'bob@example.com',
    })
  })

  it('detects CLAUDE_CODE_OAUTH_TOKEN from process env or settings.json env and honors empty clears', () => {
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' }, {}, 'darwin')).toBe(
      true,
    )
    expect(
      hasClaudeOAuthToken({}, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' } }, 'linux'),
    ).toBe(true)
    expect(
      hasClaudeOAuthToken(
        { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' },
        { env: { CLAUDE_CODE_OAUTH_TOKEN: '' } },
        'darwin',
      ),
    ).toBe(false)
    expect(
      hasClaudeOAuthToken({}, { env: { claude_code_oauth_token: 'sk-ant-oat01-x' } }, 'win32'),
    ).toBe(true)
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' }, {}, 'linux')).toBe(
      true,
    )
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN: '   ' }, {}, 'darwin')).toBe(false)
  })

  it('identifies direct oauth_token auth status payloads', () => {
    expect(
      isOAuthTokenAuthStatus(
        status({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }),
      ),
    ).toBe(true)
    expect(
      isOAuthTokenAuthStatus(
        status({
          loggedIn: true,
          tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
          apiProvider: 'firstParty',
        }),
      ),
    ).toBe(true)
    expect(isOAuthTokenAuthStatus(status(signedIn))).toBe(false)
    expect(isOAuthTokenAuthStatus(status({ loggedIn: false, authMethod: 'oauth_token' }))).toBe(
      false,
    )
    expect(isOAuthTokenAuthStatus('not-json')).toBe(false)
  })
})

describe('mapContextUsage', () => {
  it('separates model max context size from autoCompactWindow and rescales category shares', () => {
    const breakdown = mapContextUsage(
      {
        model: 'group/ds-auto[1m]',
        totalTokens: 25_000,
        maxTokens: 160_000,
        categories: [
          { name: 'System prompt', tokens: 5_000 },
          { name: 'Messages', tokens: 20_000 },
          { name: 'Autocompact buffer', tokens: 33_000 },
          { name: 'Free space', tokens: 102_000 },
        ],
      },
      1_700_000_000_000,
      undefined,
      { size: 1_048_576, autoCompactWindow: 160_000 },
    )

    expect(breakdown.size).toBe(1_048_576)
    expect(autoCompactOf(breakdown)).toBe(160_000)
    expect(breakdown.used).toBe(25_000)
    const free = breakdown.categories.find((c) => c.name === 'Free space')
    expect(free?.tokens).toBe(1_048_576 - 58_000)
    expect(free?.share).toBeCloseTo((1_048_576 - 58_000) / 1_048_576)
    const messages = breakdown.categories.find((c) => c.name === 'Messages')
    expect(messages?.share).toBeCloseTo(20_000 / 1_048_576)
  })

  it('omits autoCompactWindow when not strictly smaller than size', () => {
    const breakdown = mapContextUsage(
      {
        model: 'deepseek-chat',
        totalTokens: 10_000,
        maxTokens: 128_000,
        categories: [
          { name: 'Messages', tokens: 10_000 },
          { name: 'Free space', tokens: 118_000 },
        ],
      },
      1_700_000_000_000,
      undefined,
      { size: 128_000, autoCompactWindow: 128_000 },
    )

    expect(breakdown.size).toBe(128_000)
    expect(autoCompactOf(breakdown)).toBeUndefined()
    expect(breakdown.categories.find((c) => c.name === 'Free space')?.tokens).toBe(118_000)
  })
})
