import { describe, expect, it } from 'vitest'
import {
  expectsNonLatinScript,
  formatSessionTitleConstraintsClause,
  listedTitle,
  localizeSessionTitleInstruction,
  sanitizeSessionTitleConstraints,
  sessionTitleInstruction,
  shouldLocalizeUpstreamTitle,
} from './session-titles'

describe('a title an agent lists', () => {
  const index = '<sarto-memory>\nSarto keeps this memory.\n</sarto-memory>'

  it('leaves out what Sarto sent ahead of the first prompt', () => {
    expect(listedTitle(`${index}\n\nFix the build`, 'Fix the build')).toBeNull()
    expect(listedTitle(`${index}\n\nFix login`, 'Fix the build')).toBe('Fix login')
    expect(listedTitle('<sarto-memory> Sarto keeps this memory…', 'Fix the build')).toBeNull()
  })

  it('keeps a plain title and drops an empty one', () => {
    expect(listedTitle(' Fix login ', 'Fix the build')).toBe('Fix login')
    expect(listedTitle('  ', null)).toBeNull()
  })
})

describe('upstream title localization and naming constraints', () => {
  it('identifies English upstream titles that should be localized for non-English UI', () => {
    expect(shouldLocalizeUpstreamTitle('Fix login timeout handling', 'zh-CN')).toBe(true)
    expect(shouldLocalizeUpstreamTitle('Refactor OAuth token refresh', 'ja')).toBe(true)
    expect(shouldLocalizeUpstreamTitle('Fix login timeout handling', 'en')).toBe(false)
    expect(shouldLocalizeUpstreamTitle('修复登录超时处理', 'zh-CN')).toBe(false)
    expect(shouldLocalizeUpstreamTitle('修复 PR #3486 登录超时', 'zh-CN')).toBe(false)
    // Short technical identifiers stay untouched.
    expect(shouldLocalizeUpstreamTitle('PR #3486', 'zh-CN')).toBe(false)
    expect(shouldLocalizeUpstreamTitle('ESLint CI', 'zh-CN')).toBe(false)
    expect(shouldLocalizeUpstreamTitle('v0.3.8', 'zh-CN')).toBe(false)
    expect(shouldLocalizeUpstreamTitle('   ', 'zh-CN')).toBe(false)
  })

  it('detects non-Latin target languages', () => {
    expect(expectsNonLatinScript('zh-CN')).toBe(true)
    expect(expectsNonLatinScript('ja')).toBe(true)
    expect(expectsNonLatinScript('ko-KR')).toBe(true)
    expect(expectsNonLatinScript('en')).toBe(false)
    expect(expectsNonLatinScript('fr')).toBe(false)
  })

  it('sanitizes and embeds optional title naming constraints into title prompts', () => {
    expect(sanitizeSessionTitleConstraints('  Always\nuse\tChinese\u0007  ')).toBe(
      'Always use Chinese',
    )
    expect(formatSessionTitleConstraintsClause('   ')).toBe('')
    const defaultPrompt = sessionTitleInstruction('zh-CN')
    expect(defaultPrompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(defaultPrompt).not.toContain('Additional user naming constraints')

    const constrainedPrompt = sessionTitleInstruction('zh-CN', '12 字以内，保留英文技术词')
    expect(constrainedPrompt).toContain('Additional user naming constraints')
    expect(constrainedPrompt).toContain('"12 字以内，保留英文技术词"')

    const localizePrompt = localizeSessionTitleInstruction('zh-CN', '保持动词开头')
    expect(localizePrompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(localizePrompt).toContain('"保持动词开头"')
  })
})
