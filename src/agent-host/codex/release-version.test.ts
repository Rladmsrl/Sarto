import { describe, expect, it } from 'vitest'
import { CODEX, parseCodexReleaseVersion } from '../agents/codex'

describe('CODEX HTTP versionCheck (#6423)', () => {
  it('exposes official release channel and npm registry fallback URLs and parses both response shapes', () => {
    const check = CODEX.installs?.versionCheck
    expect(check?.urls('linux', 'x64')).toEqual([
      'https://releases.openai.com/codex/channels/latest',
      'https://registry.npmjs.org/@openai/codex/latest',
    ])
    expect(check?.parse('{"tag_name":"rust-v0.178.0","assets":[]}')).toBe('0.178.0')
    expect(check?.parse('{"version":"0.178.0","name":"@openai/codex"}')).toBe('0.178.0')
    expect(parseCodexReleaseVersion('{"tag_name":"v0.179.0"}')).toBe('0.179.0')
    expect(parseCodexReleaseVersion('{"tag_name":"invalid"}')).toBeNull()
    expect(parseCodexReleaseVersion('not-json')).toBeNull()
  })
})
