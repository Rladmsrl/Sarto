import { describe, expect, it } from 'vitest'
import { DSH_QUERY_MIN_VERSION, supportsDshQuery } from './commands'

describe('dsh supportsDshQuery', () => {
  it('checks DeepSeek Harness version support for session/query', () => {
    expect(DSH_QUERY_MIN_VERSION).toBe('0.2.2-alpha.3')
    expect(supportsDshQuery('0.1.7-rc.2')).toBe(false)
    expect(supportsDshQuery('0.2.0-rc.2')).toBe(false)
    expect(supportsDshQuery('0.2.1-rc.5')).toBe(false)
    expect(supportsDshQuery('0.2.2-alpha.2')).toBe(false)
    expect(supportsDshQuery('v0.2.1-rc.5')).toBe(false)

    expect(supportsDshQuery('0.2.2-alpha.3')).toBe(true)
    expect(supportsDshQuery('0.2.2-rc.1')).toBe(true)
    expect(supportsDshQuery('0.2.2-rc.5')).toBe(true)
    expect(supportsDshQuery('0.3.0-rc.4')).toBe(true)
    expect(supportsDshQuery('v0.3.0-rc.4')).toBe(true)
    expect(supportsDshQuery(null)).toBe(true)
    expect(supportsDshQuery(undefined)).toBe(true)
    expect(supportsDshQuery('custom-build')).toBe(true)
  })
})
