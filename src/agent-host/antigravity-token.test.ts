import { mkdir, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  antigravityTokenFile,
  antigravityUsageProbeHome,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
  readAgyTokenSummary,
  readDefaultAgyObservedIdentity,
  removeAgyLocalSignIn,
  writeAgyTokenFile,
} from './antigravity-token'
import { tempFolder } from './testing/temp'

const USABLE_TOKEN = JSON.stringify({
  token: {
    access_token: 'ya29.valid',
    refresh_token: '1//valid-refresh',
    expiry: '2099-01-01T00:00:00Z',
  },
  auth_method: 'oauth-personal',
  id_token_email: 'user@example.com',
})

describe('Antigravity token and transient network error helpers', () => {
  it('distinguishes transient network errors and refresh failures from explicit auth rejections', () => {
    const eof =
      'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF'
    expect(isAgyTokenRefreshFailure(eof)).toBe(false)
    expect(isAgyTransientNetworkError(eof)).toBe(true)
    expect(isAgyExplicitAuthRejection(eof)).toBe(false)

    expect(isAgyTransientNetworkError('TLS handshake timeout')).toBe(true)
    expect(isAgyTransientNetworkError('dial tcp: connection reset by peer')).toBe(true)

    expect(
      isAgyTokenRefreshFailure('oauth2: "invalid_grant" Token has been expired or revoked'),
    ).toBe(true)
    expect(isAgyTokenRefreshFailure('token refresh failed: HTTP 401 Unauthorized')).toBe(true)

    for (const rejection of [
      'oauth2: "invalid_grant" Token has been expired or revoked',
      'HTTP 401 Unauthorized',
      'token has been expired or revoked',
      'refresh token revoked',
    ]) {
      expect(isAgyExplicitAuthRejection(rejection)).toBe(true)
      expect(isAgyTransientNetworkError(rejection)).toBe(false)
    }
  })

  it('writes, summarizes, and removes local agy token files', async () => {
    const home = await tempFolder('sarto-agy-token-')
    const tokenPath = await writeAgyTokenFile(home, USABLE_TOKEN)

    const summary = await readAgyTokenSummary(tokenPath)
    expect(summary).toEqual({
      exists: true,
      usable: true,
      email: 'user@example.com',
      authMethod: 'oauth-personal',
      expired: false,
    })

    await removeAgyLocalSignIn(home)
    expect(await readAgyTokenSummary(tokenPath)).toEqual({
      exists: false,
      usable: false,
      email: null,
      authMethod: null,
      expired: false,
    })
  })

  it('reads default observed identity from token, CLI logs, and probe-home CLI logs', async () => {
    const home = await tempFolder('sarto-agy-identity-')
    await writeAgyTokenFile(
      home,
      JSON.stringify({
        token: {
          access_token: 'ya29.test',
          refresh_token: '1//refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    await writeFile(
      path.join(logDir, 'cli-20261201_080000.log'),
      'I1201 08:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage\n',
      'utf8',
    )

    const probeHome = antigravityUsageProbeHome(home)
    const probeLogDir = path.join(probeHome, '.gemini', 'antigravity-cli', 'log')
    await mkdir(probeLogDir, { recursive: true })
    await writeFile(
      path.join(probeLogDir, 'cli-20261201_090000.log'),
      'I1201 09:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=probe@example.com\n',
      'utf8',
    )

    const identity = await readDefaultAgyObservedIdentity(home)
    expect(identity.email).toBe('probe@example.com')
    expect(identity.usesFileStorage).toBe(true)
    expect(identity.tokenUsable).toBe(true)
    expect(identity.sourceKey).toMatch(/^probe-log:/)
    expect(antigravityTokenFile(home)).toContain('antigravity-oauth-token')
  })

  it('detects recent ACP server transient network EOF while ignoring stale logs and explicit auth rejections', async () => {
    const home = await tempFolder('sarto-agy-acp-log-')
    await writeAgyTokenFile(home, USABLE_TOKEN)
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })

    const now = Date.now()
    const logFile = path.join(logDir, 'acp-server-20261215_185352-101.log')
    await writeFile(
      logFile,
      'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
      'utf8',
    )

    const found = await detectAgyRecentAcpTransientNetworkError({
      home,
      sinceMs: now - 1_000,
      fileTokenRequired: true,
      pids: [101],
    })
    expect(found).toContain('EOF')

    // Explicit auth rejection in the same log cancels transient classification.
    await writeFile(logFile, 'oauth2: "invalid_grant" Token has been expired or revoked\n', 'utf8')
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home,
        sinceMs: now - 1_000,
        fileTokenRequired: true,
        pids: [101],
      }),
    ).toBeNull()

    // Stale log older than sinceMs window is ignored.
    await writeFile(
      logFile,
      'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
      'utf8',
    )
    const oldSec = (now - 120_000) / 1000
    await utimes(logFile, oldSec, oldSec)
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home,
        sinceMs: now - 1_000,
        fileTokenRequired: true,
        pids: [101],
      }),
    ).toBeNull()
  })
})
