import { describe, expect, it, vi } from 'vitest'
import { parseAppleLanguages, preferredSystemLanguages, resolveSystemLocale } from './system-locale'

describe('parseAppleLanguages', () => {
  it('parses quoted and unquoted entries from defaults output', () => {
    expect(
      parseAppleLanguages(`(
    "zh-Hans-CN",
    "en-US",
    ja
)
`),
    ).toEqual(['zh-Hans-CN', 'en-US', 'ja'])
  })

  it('returns an empty list for malformed or empty output', () => {
    expect(parseAppleLanguages('')).toEqual([])
    expect(parseAppleLanguages('not a plist array')).toEqual([])
    expect(parseAppleLanguages('()')).toEqual([])
  })
})

describe('resolveSystemLocale', () => {
  it('uses macOS AppleLanguages before Intl when running under a C.UTF-8 daemon environment', async () => {
    const locale = await resolveSystemLocale({
      platform: 'darwin',
      readAppleLanguages: async () => ['zh-Hans-CN', 'en-US'],
      intlLocale: () => 'en-US',
    })
    expect(locale).toBe('zh-CN')
  })

  it('falls back to Intl when macOS AppleLanguages is unavailable or skips unsupported scripts', async () => {
    expect(
      await resolveSystemLocale({
        platform: 'darwin',
        readAppleLanguages: async () => [],
        intlLocale: () => 'zh-CN',
      }),
    ).toBe('zh-CN')

    expect(
      await resolveSystemLocale({
        platform: 'darwin',
        readAppleLanguages: async () => ['zh-Hant-TW', 'en-US'],
        intlLocale: () => 'zh-CN',
      }),
    ).toBe('en')
  })

  it('does not query AppleLanguages on non-macOS platforms', async () => {
    const readAppleLanguages = vi.fn(async () => ['zh-Hans-CN'])
    const tags = await preferredSystemLanguages({
      platform: 'linux',
      readAppleLanguages,
      intlLocale: () => 'en-US',
    })
    expect(tags).toEqual(['en-US'])
    expect(readAppleLanguages).not.toHaveBeenCalled()
  })
})
