import { describe, expect, it } from 'vitest'
import { findSkillTokens, mentionedSkills, startsSlashWord } from './slash'

describe('startsSlashWord and skill token matching', () => {
  it('allows slash commands at start of text, after whitespace, and after plain non-ASCII prose', () => {
    expect(startsSlashWord('/commit', 0)).toBe(true)
    expect(startsSlashWord('run /commit', 4)).toBe(true)
    expect(startsSlashWord('请用/commit', 2)).toBe(true)
    expect(startsSlashWord('注意：/review', 3)).toBe(true)

    expect(findSkillTokens('请用/commit提交，然后再跑/review。', ['commit', 'review'])).toEqual([
      { from: 2, to: 9, name: 'commit' },
      { from: 16, to: 23, name: 'review' },
    ])
    expect(findSkillTokens('用/commit和/review', ['commit', 'review'])).toEqual([
      { from: 1, to: 8, name: 'commit' },
      { from: 9, to: 16, name: 'review' },
    ])
    expect(findSkillTokens('先/plan再/build', ['plan', 'build'])).toEqual([
      { from: 1, to: 6, name: 'plan' },
      { from: 7, to: 13, name: 'build' },
    ])
  })

  it('rejects slashes inside ASCII or non-ASCII file paths and URLs', () => {
    expect(startsSlashWord('src/test', 3)).toBe(false)
    expect(startsSlashWord('https://a.com/review', 13)).toBe(false)
    expect(startsSlashWord('~/项目/test', 4)).toBe(false)
    expect(startsSlashWord('~张三/test', 3)).toBe(false)
    expect(startsSlashWord('/Users/张三/docs', 9)).toBe(false)
    expect(startsSlashWord('https://a.com/文档/review', 16)).toBe(false)
    expect(startsSlashWord('C:\\目录/test', 5)).toBe(false)

    expect(
      mentionedSkills(
        '查看 ~/项目/test、/Users/张三/docs 和 https://a.com/文档/review，然后请用/commit。',
        ['test', 'docs', 'review', 'commit'],
      ),
    ).toEqual(['commit'])
  })
})
