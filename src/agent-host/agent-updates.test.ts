import { describe, expect, it } from 'vitest'
import type { NpmOptions, NpmRun } from './adapter-install'
import {
  brewVersion,
  fetchLatest,
  fetchProgramLatest,
  parseJsonVersion,
  type LatestOptions,
} from './agent-updates'
import { TextRing } from './ring'

describe("Homebrew's version of a formula or cask", () => {
  it("reads a formula's stable version and a cask's version without its build", () => {
    const formula = { formulae: [{ name: 'opencode-v2', versions: { stable: '2.0.40' } }] }
    expect(brewVersion(JSON.stringify(formula), false)).toBe('2.0.40')
    const cask = { casks: [{ token: 'codex', version: '0.170.0,abc123' }] }
    expect(brewVersion(JSON.stringify(cask), true)).toBe('0.170.0')
  })

  it('names none for an answer without a version', () => {
    expect(brewVersion('{"formulae":[]}', false)).toBeNull()
    expect(brewVersion(JSON.stringify({ casks: [{ version: 'latest' }] }), true)).toBeNull()
    expect(brewVersion('Error: No available formula', false)).toBeNull()
  })
})

describe("npm's answer for the version an install takes", () => {
  const answering = (stdout: unknown) => {
    const asked: string[][] = []
    const run = async (options: NpmOptions): Promise<NpmRun> => {
      asked.push([...options.args])
      return {
        code: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output: new TextRing(1024),
        stdout: JSON.stringify(stdout),
      }
    }
    const options = {
      npm: '/usr/bin/npm',
      package: '@google/gemini-cli',
      cli: null,
      env: {},
      platform: 'linux' as const,
      cwd: '/home/me',
      timeoutMs: 1000,
      run,
    }
    return { asked, options }
  }

  it("carries the package's own size, read in the same view as its version", async () => {
    const latest = answering({ version: '0.66.0', 'dist.unpackedSize': 98_502_179 })
    expect(await fetchLatest(latest.options)).toEqual({
      adapterVersion: '0.66.0',
      cliVersion: null,
      unpackedSize: 98_502_179,
    })
    expect(latest.asked).toHaveLength(1)
    expect(latest.asked[0]).toContain('dist.unpackedSize')

    const ranged = answering([
      { version: '0.65.0', 'dist.unpackedSize': 1 },
      { version: '0.66.1', 'dist.unpackedSize': 2_000 },
    ])
    expect(await fetchLatest({ ...ranged.options, range: '~0.66.0' })).toEqual({
      adapterVersion: '0.66.1',
      cliVersion: null,
      unpackedSize: 2_000,
    })
    expect(ranged.asked).toHaveLength(1)
  })

  it("reads the dist-tag a vendor's install names instead of latest", async () => {
    const tagged = answering({ version: '0.1.5-prerelease.3', 'dist.unpackedSize': 7_000 })
    expect(await fetchLatest({ ...tagged.options, tag: 'prerelease' })).toEqual({
      adapterVersion: '0.1.5-prerelease.3',
      cliVersion: null,
      unpackedSize: 7_000,
    })
    expect(tagged.asked[0]?.[1]).toBe('@google/gemini-cli@prerelease')

    const plain = answering({ version: '0.66.0' })
    await fetchLatest(plain.options)
    expect(plain.asked[0]?.[1]).toBe('@google/gemini-cli')
  })

  it('refuses a tag that is not a plain name, since it reaches the command line', async () => {
    const tagged = answering({ version: '1.0.0' })
    await expect(fetchLatest({ ...tagged.options, tag: 'beta" & calc' })).rejects.toThrow()
    expect(tagged.asked).toEqual([])
  })

  it('leaves the size out when npm gives none', async () => {
    const bare = answering('0.66.0')
    expect(await fetchLatest(bare.options)).toEqual({ adapterVersion: '0.66.0', cliVersion: null })
  })
})

describe('parseJsonVersion and fetchProgramLatest', () => {
  it('reads nested semver strings and rejects prototype chain properties', () => {
    expect(parseJsonVersion('{"release":{"version":"v1.5.17"}}', ['release', 'version'])).toBe(
      '1.5.17',
    )
    expect(parseJsonVersion('{}', ['toString'])).toBeNull()
    expect(parseJsonVersion('{}', ['constructor', 'name'])).toBeNull()
    expect(parseJsonVersion('{}', ['__proto__'])).toBeNull()
  })

  it('rejects HTTP downgrade redirects and shares timeout across fallback URLs', async () => {
    await expect(
      fetchProgramLatest({
        name: 'Test',
        urls: ['https://vendor.example/latest.json'],
        parse: (body) => parseJsonVersion(body, ['version']),
        timeoutMs: 2_000,
        fetch: (async (_url: string | URL, init?: RequestInit) => {
          expect(init?.redirect).toBe('manual')
          return new Response(null, {
            status: 302,
            headers: { location: 'http://vendor.example/latest.json' },
          })
        }) as typeof fetch,
      }),
    ).rejects.toThrow()

    const calls: string[] = []
    await expect(
      fetchProgramLatest({
        name: 'Test',
        urls: ['https://vendor.example/a.json', 'https://vendor.example/b.json'],
        parse: (body) => parseJsonVersion(body, ['version']),
        timeoutMs: 40,
        fetch: (async (url: string | URL, init?: RequestInit) => {
          calls.push(String(url))
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            })
          })
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/within/)
    expect(calls).toHaveLength(1)
  })
})

function npmRun(stdout: string, overrides: Partial<NpmRun> = {}): NpmRun {
  return {
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    output: new TextRing(1024),
    stdout,
    ...overrides,
  }
}

function makeOptions(
  responder: (options: NpmOptions, callIndex: number) => NpmRun | Promise<NpmRun>,
  overrides: Partial<LatestOptions> = {},
): { asked: string[][]; options: LatestOptions } {
  const asked: string[][] = []
  const run = async (options: NpmOptions): Promise<NpmRun> => {
    const callIndex = asked.length
    asked.push([...options.args])
    return responder(options, callIndex)
  }
  const options: LatestOptions = {
    npm: '/usr/bin/npm',
    package: '@openai/codex',
    cli: null,
    env: {},
    platform: 'darwin',
    cwd: '/tmp',
    timeoutMs: 5_000,
    run,
    ...overrides,
  }
  return { asked, options }
}

describe('fetchLatest npm view JSON parsing', () => {
  it('parses npm 11 plain object output with unpacked size', async () => {
    const { asked, options } = makeOptions(() =>
      npmRun(JSON.stringify({ version: '0.179.0', 'dist.unpackedSize': 13706 })),
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13706,
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toEqual([
      'view',
      '@openai/codex',
      'version',
      'dependencies',
      'dist.unpackedSize',
      '--json',
      '--no-update-notifier',
      '--fetch-retries=0',
    ])
  })

  it('unwraps npm 12+ single-element JSON array output with unpacked size', async () => {
    const { options } = makeOptions(() =>
      npmRun(JSON.stringify([{ version: '0.179.0', 'dist.unpackedSize': 13706 }])),
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13706,
    })
  })

  it('unwraps npm 12+ single-element JSON array with dependencies and dependent CLI view', async () => {
    const { asked, options } = makeOptions(
      (_npmOptions, callIndex) => {
        if (callIndex === 0) {
          return npmRun(
            JSON.stringify([
              {
                version: '1.2.3',
                dependencies: { '@vendor/cli': '^2.0.0' },
                'dist.unpackedSize': 42_000,
              },
            ]),
          )
        }
        return npmRun(JSON.stringify(['2.1.0', '2.3.4']))
      },
      {
        package: '@vendor/adapter',
        cli: { package: '@vendor/cli', field: 'version' },
      },
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '1.2.3',
      cliVersion: '2.3.4',
      unpackedSize: 42_000,
    })
    expect(asked).toHaveLength(2)
    expect(asked[1]?.slice(0, 3)).toEqual(['view', '@vendor/cli@^2.0.0', 'version'])
  })

  it('supports bare version strings in both npm 11 and npm 12+ array forms', async () => {
    const npm11 = makeOptions(() => npmRun(JSON.stringify('0.179.0')))
    await expect(fetchLatest(npm11.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })

    const npm12 = makeOptions(() => npmRun(JSON.stringify(['0.179.0'])))
    await expect(fetchLatest(npm12.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })
  })

  it('handles own-package CLI and dist-tag lookups with npm 12+ arrays', async () => {
    const { asked, options } = makeOptions(
      () => npmRun(JSON.stringify([{ version: '0.180.0-alpha.1', 'dist.unpackedSize': 14_500 }])),
      {
        tag: 'alpha',
        cli: { package: '@openai/codex', field: 'version' },
      },
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.180.0-alpha.1',
      cliVersion: '0.180.0-alpha.1',
      unpackedSize: 14_500,
    })
    expect(asked[0]?.[1]).toBe('@openai/codex@alpha')
  })

  it('picks the latest valid version from multi-element JSON arrays', async () => {
    const ascending = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.178.0', 'dist.unpackedSize': 12_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(ascending.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const unsorted = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.180.0', 'dist.unpackedSize': 15_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(unsorted.options)).resolves.toEqual({
      adapterVersion: '0.180.0',
      cliVersion: null,
      unpackedSize: 15_000,
    })

    const duplicate = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.179.0', 'dist.unpackedSize': 12_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(duplicate.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const mixedWithInvalid = makeOptions(() =>
      npmRun(
        JSON.stringify([
          null,
          { version: 'not-a-semver' },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(mixedWithInvalid.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const stringArray = makeOptions(() => npmRun(JSON.stringify(['0.178.0', '0.179.0'])))
    await expect(fetchLatest(stringArray.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })
  })

  it('handles range queries for both npm 11 objects and npm 12+ single/multi arrays', async () => {
    const singleArray = makeOptions(
      () =>
        npmRun(
          JSON.stringify([
            {
              version: '0.3.314',
              claudeCodeVersion: '2.1.349',
              'dist.unpackedSize': 98_000,
            },
          ]),
        ),
      {
        package: '@anthropic-ai/claude-agent-sdk',
        range: '^0.3.0',
        cli: { package: '@anthropic-ai/claude-agent-sdk', field: 'claudeCodeVersion' },
      },
    )
    await expect(fetchLatest(singleArray.options)).resolves.toEqual({
      adapterVersion: '0.3.314',
      cliVersion: '2.1.349',
      unpackedSize: 98_000,
    })

    const multiArray = makeOptions(
      () =>
        npmRun(
          JSON.stringify([
            { version: '0.3.313', claudeCodeVersion: '2.1.340', 'dist.unpackedSize': 90_000 },
            { version: '0.3.314', claudeCodeVersion: '2.1.349', 'dist.unpackedSize': 98_000 },
          ]),
        ),
      {
        package: '@anthropic-ai/claude-agent-sdk',
        range: '^0.3.0',
        cli: { package: '@anthropic-ai/claude-agent-sdk', field: 'claudeCodeVersion' },
      },
    )
    await expect(fetchLatest(multiArray.options)).resolves.toEqual({
      adapterVersion: '0.3.314',
      cliVersion: '2.1.349',
      unpackedSize: 98_000,
    })

    const bareRangeOwnVersion = makeOptions(() => npmRun(JSON.stringify(['0.179.0'])), {
      range: '^0.179.0',
      cli: { package: '@openai/codex', field: 'version' },
    })
    await expect(fetchLatest(bareRangeOwnVersion.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: '0.179.0',
    })
  })

  it.each([
    ['empty array', '[]'],
    ['null JSON', 'null'],
    ['empty stdout', ''],
    ['whitespace stdout', '   \n'],
    ['invalid JSON', '{not-json'],
    ['number payload', '123'],
    ['boolean payload', 'true'],
    ['empty object', '{}'],
    ['invalid version string', '"latest"'],
    ['array of null', '[null]'],
    ['array of empty object', '[{}]'],
    ['array of non-objects', '[123, true, "not-a-semver"]'],
    ['array with invalid version field', '[{"version":"latest","dist.unpackedSize":13706}]'],
    ['nested array of string', '[["0.179.0"]]'],
    ['nested array of object', '[[{"version":"0.179.0"}]]'],
  ])('rejects %s payloads in fetchLatest and range mode', async (_label, stdout) => {
    const direct = makeOptions(() => npmRun(stdout))
    await expect(fetchLatest(direct.options)).rejects.toThrow()

    const ranged = makeOptions(() => npmRun(stdout), { range: '^0.179.0' })
    await expect(fetchLatest(ranged.options)).rejects.toThrow()
  })

  it('surfaces npm view JSON error summaries from both object and single-element array shapes', async () => {
    const objError = makeOptions(() =>
      npmRun(JSON.stringify({ error: { code: 'E404', summary: '404 Not Found' } }), { code: 1 }),
    )
    await expect(fetchLatest(objError.options)).rejects.toThrow('404 Not Found')

    const arrError = makeOptions(() =>
      npmRun(JSON.stringify([{ error: { code: 'E404', summary: '404 Not Found (array)' } }]), {
        code: 1,
      }),
    )
    await expect(fetchLatest(arrError.options)).rejects.toThrow('404 Not Found (array)')
  })
})
