import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  copilotRpcArgs,
  parseCopilotAuth,
  parseCopilotQuota,
  readCopilotQuota,
  readCopilotStatus,
  sanitizeCopilotStderr,
} from './copilot'
import { requestBatchOverStdio, StdioRpcError, stdioSpawnArguments } from './stdio-rpc'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sarto-copilot-test-'))
  tempDirs.push(dir)
  return dir
}

/** Writes a mock Content-Length JSON-RPC Copilot CLI script to verify real stdio transport. */
function writeMockCopilotCli(dir: string, handlerSource: string): string {
  const scriptPath = path.join(dir, 'mock-copilot.mjs')
  const script = `
import { writeFileSync } from 'node:fs'

const argsPath = process.env.MOCK_ARGS_PATH
if (argsPath) {
  writeFileSync(argsPath, JSON.stringify(process.argv.slice(2)))
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`)
  process.stdout.write(body)
}

const handle = (${handlerSource})

let buf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const boundary = buf.indexOf('\\r\\n\\r\\n')
    if (boundary < 0) return
    const header = buf.subarray(0, boundary).toString('ascii')
    const len = Number(/content-length:\\s*(\\d+)/i.exec(header)?.[1])
    if (!Number.isFinite(len) || buf.length < boundary + 4 + len) return
    const raw = buf.subarray(boundary + 4, boundary + 4 + len).toString('utf8')
    buf = buf.subarray(boundary + 4 + len)
    const req = JSON.parse(raw)
    handle(req, send)
  }
})
`
  writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('copilotRpcArgs', () => {
  it('strips --acp and appends --headless --no-auto-update --stdio without duplicates', () => {
    expect(copilotRpcArgs(['/path/npm-loader.js', '--acp'])).toEqual([
      '/path/npm-loader.js',
      '--headless',
      '--no-auto-update',
      '--stdio',
    ])
    expect(copilotRpcArgs(['--stdio', '--headless'])).toEqual([
      '--stdio',
      '--headless',
      '--no-auto-update',
    ])
  })
})

describe('parseCopilotAuth', () => {
  it('parses subscription plan and username while stripping credential fields', () => {
    const parsed = parseCopilotAuth({
      authInfo: {
        type: 'user',
        host: 'https://github.com',
        login: 'octocat',
        token: 'gho_secret_must_never_leak',
        copilotUser: {
          login: 'octocat',
          copilot_plan: 'individual',
        },
      },
    })
    expect(parsed).toEqual({
      account: { kind: 'account', label: 'Copilot Pro · @octocat', email: null },
      signedOut: false,
      copilotUser: { login: 'octocat', copilot_plan: 'individual' },
    })
    expect(JSON.stringify(parsed)).not.toContain('gho_secret_must_never_leak')
  })

  it('maps auth sources without copilotUser plan to external account kinds', () => {
    expect(
      parseCopilotAuth({
        authInfo: { type: 'gh-cli', host: 'https://github.com', login: 'devuser', token: 'gho_x' },
      })?.account,
    ).toEqual({ kind: 'external', label: 'GitHub CLI · @devuser', email: null })

    expect(
      parseCopilotAuth({
        authInfo: {
          type: 'env',
          host: 'https://github.com',
          envVar: 'COPILOT_GITHUB_TOKEN',
          token: 'ghp_x',
        },
      })?.account,
    ).toEqual({ kind: 'external', label: 'COPILOT_GITHUB_TOKEN', email: null })

    expect(
      parseCopilotAuth({
        authInfo: { type: 'user', host: 'https://github.com', login: 'alice@example.com' },
      })?.account,
    ).toEqual({ kind: 'external', label: 'GitHub', email: 'alice@example.com' })
  })

  it('recognizes BYOM api-key, plan SKUs, and signed-out responses', () => {
    expect(
      parseCopilotAuth({
        authInfo: { type: 'api-key', apiKey: 'sk-secret', host: 'https://api.example.com' },
      })?.account,
    ).toEqual({ kind: 'api_key', label: 'API key', email: null })

    expect(
      parseCopilotAuth({
        authInfo: {
          type: 'user',
          login: 'boss',
          copilotUser: { access_type_sku: 'copilot_for_business_seat_quota' },
        },
      })?.account,
    ).toEqual({ kind: 'account', label: 'Copilot Business · @boss', email: null })

    expect(parseCopilotAuth({ authInfo: null, authErrors: ['Not signed in'] })).toEqual({
      account: null,
      signedOut: true,
      copilotUser: null,
    })
    expect(parseCopilotAuth({})).toEqual({
      account: null,
      signedOut: true,
      copilotUser: null,
    })
  })
})

describe('parseCopilotQuota', () => {
  it('maps recorded snake_case premium request counts', () => {
    const result = parseCopilotQuota(
      {
        quota_snapshots: {
          premium_interactions: { entitlement: 300, quota_remaining: 288, percent_remaining: 96 },
        },
      },
      10,
    )
    expect(result?.limits[0]!.amount).toEqual({ used: 12, total: 300, unit: 'requests' })
  })

  it('parses Copilot SDK account.getQuota camelCase snapshot and reset time', () => {
    const resetIso = '2026-12-31T00:00:00Z'
    const result = parseCopilotQuota(
      {
        quotaSnapshots: {
          premium_interactions: {
            isUnlimitedEntitlement: false,
            entitlementRequests: 300,
            usedRequests: 45,
            usageAllowedWithExhaustedQuota: true,
            remainingPercentage: 85,
            overage: 0,
            overageAllowedWithExhaustedQuota: true,
            resetDate: resetIso,
          },
        },
      },
      1000,
    )
    expect(result).toEqual({
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 15,
          resetsAt: Date.parse(resetIso),
          state: 'ok',
          observedAt: 1000,
          amount: { used: 45, total: 300, unit: 'requests' },
        },
      ],
      balances: [],
    })
  })

  it('normalizes unlimited entitlement snapshots to empty limits without error', () => {
    expect(
      parseCopilotQuota(
        {
          quotaSnapshots: {
            premium_interactions: {
              isUnlimitedEntitlement: true,
              entitlementRequests: -1,
              usedRequests: 12,
              usageAllowedWithExhaustedQuota: true,
              remainingPercentage: 100,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
            },
          },
        },
        1000,
      ),
    ).toEqual({ limits: [], balances: [] })
  })
})

describe('readCopilotStatus', () => {
  it('reads account and camelCase quota in a single --headless --no-auto-update --stdio session', async () => {
    const dir = makeTempDir()
    const argsPath = path.join(dir, 'args.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              authInfo: {
                type: 'user',
                host: 'https://github.com',
                login: 'amigoer',
                copilotUser: { login: 'amigoer', copilot_plan: 'pro_plus' },
              },
            },
          })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quotaSnapshots: {
                premium_interactions: {
                  isUnlimitedEntitlement: false,
                  entitlementRequests: 1500,
                  usedRequests: 300,
                  remainingPercentage: 80,
                  resetDate: '2027-01-01T00:00:00Z',
                },
              },
            },
          })
        }
      }`,
    )

    const status = await readCopilotStatus(
      process.execPath,
      [cli, '--acp'],
      { ...process.env, MOCK_ARGS_PATH: argsPath },
      5000,
    )

    expect(JSON.parse(readFileSync(argsPath, 'utf8'))).toEqual([
      '--headless',
      '--no-auto-update',
      '--stdio',
    ])
    expect(status.signedOut).toBe(false)
    expect(status.quotaError).toBeNull()
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Copilot Pro+ · @amigoer',
      email: null,
    })
    expect(status.usage?.limits[0]).toMatchObject({
      window: 'monthly',
      usedPercent: 20,
      resetsAt: Date.parse('2027-01-01T00:00:00Z'),
      amount: { used: 300, total: 1500, unit: 'requests' },
    })
  })

  it('falls back to ping when connect returns Method not found and still reads quota', async () => {
    const dir = makeTempDir()
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unhandled method connect' } })
        } else if (req.method === 'ping') {
          send({ jsonrpc: '2.0', id: req.id, result: { message: 'pong', protocolVersion: 2 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quota_snapshots: {
                premium_interactions: { entitlement: 300, quota_remaining: 240 },
              },
            },
          })
        }
      }`,
    )

    const usage = await readCopilotQuota(process.execPath, [cli], process.env, 42)
    expect(usage?.limits[0]!.amount).toEqual({ used: 60, total: 300, unit: 'requests' })
  })

  it('preserves parsed account info and surfaces quotaError when account.getQuota fails', async () => {
    const dir = makeTempDir()
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              authInfo: { type: 'user', host: 'https://github.com', login: 'octocat' },
            },
          })
        } else if (req.method === 'account.getQuota') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'quota endpoint 503' } })
        }
      }`,
    )

    const status = await readCopilotStatus(process.execPath, [cli], process.env, 100)
    expect(status.account).toEqual({ kind: 'external', label: 'GitHub · @octocat', email: null })
    expect(status.usage).toBeNull()
    expect(status.quotaError).toBe('quota endpoint 503')
    expect(status.signedOut).toBe(false)
  })

  it('preserves stderr diagnostics in StdioRpcError on timeout', async () => {
    const dir = makeTempDir()
    const cli = path.join(dir, 'hanging-copilot.mjs')
    writeFileSync(
      cli,
      `process.stderr.write('missing headless flag\\n'); setInterval(() => {}, 10000);`,
      'utf8',
    )

    let caught: unknown = null
    try {
      await readCopilotStatus(process.execPath, [cli], process.env, 100, 150)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(StdioRpcError)
    expect((caught as StdioRpcError).stderr).toContain('missing headless flag')
  })

  it('redacts secrets and collapses sanitizeCopilotStderr to a single bounded line', () => {
    const raw = 'auth failed\nBearer secret_tok gho_abc123456 github_pat_xyz987\n' + 'x'.repeat(400)
    const clean = sanitizeCopilotStderr(raw)
    expect(clean).not.toContain('secret_tok')
    expect(clean).not.toContain('gho_abc123456')
    expect(clean).not.toContain('github_pat_xyz987')
    expect(clean).not.toContain('\n')
    expect(clean.length).toBeLessThanOrEqual(301)
  })
})

describe('stdio-rpc hardening', () => {
  it('quotes Windows .cmd/.bat launches into one shell line so paths with spaces avoid DEP0190', () => {
    expect(
      stdioSpawnArguments(
        'C:\\Program Files\\GitHub Copilot\\copilot.cmd',
        ['--headless', '--stdio'],
        'win32',
      ),
    ).toEqual({
      file: '"C:\\Program Files\\GitHub Copilot\\copilot.cmd" --headless --stdio',
      args: [],
      shell: true,
    })
    expect(
      stdioSpawnArguments('/Applications/Copilot CLI/copilot', ['--headless', '--stdio'], 'darwin'),
    ).toEqual({
      file: '/Applications/Copilot CLI/copilot',
      args: ['--headless', '--stdio'],
      shell: false,
    })
  })

  it('ignores non-object JSON-RPC frames and stops parsing once the batch completes', async () => {
    const dir = makeTempDir()
    const cli = path.join(dir, 'frames-rpc.mjs')
    writeFileSync(
      cli,
      `
function writeFrame(text) {
  const body = Buffer.from(text, 'utf8')
  return Buffer.concat([Buffer.from(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`, 'ascii'), body])
}
process.stdin.once('data', () => {
  const real = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })
  // Send null and primitive frames before the matching response, plus trailing malformed bytes after it.
  const combined = Buffer.concat([
    writeFrame('null'),
    writeFrame('42'),
    writeFrame('"hello"'),
    writeFrame(real),
    Buffer.from('Content-Length: 5\\r\\n\\r\\n{bad!', 'ascii'),
  ])
  process.stdout.write(combined)
})
`,
      'utf8',
    )

    const { results } = await requestBatchOverStdio(
      process.execPath,
      [cli],
      process.env,
      [{ method: 'ping' }],
      5_000,
    )
    expect(results).toEqual([{ ok: true, result: { ok: true } }])
  })

  it('wraps malformed JSON frame parse errors in StdioRpcError with captured stderr', async () => {
    const dir = makeTempDir()
    const cli = path.join(dir, 'bad-json-rpc.mjs')
    writeFileSync(
      cli,
      `
process.stdin.once('data', () => {
  process.stderr.write('invalid upstream payload\\n')
  setTimeout(() => {
    const body = Buffer.from('{not valid json', 'utf8')
    process.stdout.write(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`)
    process.stdout.write(body)
  }, 20)
})
`,
      'utf8',
    )

    let caught: unknown = null
    try {
      await requestBatchOverStdio(process.execPath, [cli], process.env, [{ method: 'ping' }], 5_000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(StdioRpcError)
    expect((caught as StdioRpcError).stderr).toContain('invalid upstream payload')
  })
})
