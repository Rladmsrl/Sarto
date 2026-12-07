import { describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import type { AgentConnection } from './connection'
import {
  expectsNonLatinScript,
  formatSessionTitleConstraintsClause,
  listedTitle,
  localizeSessionTitleInstruction,
  regenerateSessionTitle,
  regenerateSessionTitleInstruction,
  sanitizeSessionTitleConstraints,
  sessionTitleInstruction,
  shouldLocalizeUpstreamTitle,
  TITLE_CONTEXT_CHARS,
  titleConversationContext,
} from './session-titles'

function makeRuntime(reply: string): {
  runtime: { connection: AgentConnection }
  collect: ReturnType<typeof vi.fn>
  removeHidden: ReturnType<typeof vi.fn>
} {
  const newSession = vi.fn().mockResolvedValue({
    sessionId: 'hidden-1',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5',
        choices: [
          { value: 'gpt-5', name: 'GPT-5' },
          { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
        ],
      },
    ],
  })
  const setConfigOption = vi.fn().mockResolvedValue([])
  const collect = vi.fn().mockResolvedValue([reply])
  const removeHidden = vi.fn().mockResolvedValue(undefined)
  const connection = {
    hiddenSessions: true,
    newSession,
    setConfigOption,
    collect,
    removeHidden,
    cancel: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentConnection
  return { runtime: { connection }, collect, removeHidden }
}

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

describe('titleConversationContext & regenerateSessionTitle', () => {
  const userEntry = (id: string, text: string, steered = false): ThreadEntry => ({
    id,
    kind: 'user',
    at: 1,
    content: [{ type: 'text', text }],
    ...(steered ? { steered: true } : {}),
  })

  const agentEntry = (id: string, markdown: string): ThreadEntry => ({
    id,
    kind: 'agent',
    at: 2,
    markdown,
    attachments: [],
    streaming: false,
  })

  it('extracts multi-turn conversation context including evolved topics and steered prompts', () => {
    const entries: ThreadEntry[] = [
      {
        id: 'u1',
        kind: 'user',
        at: 1,
        content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'abc' } }],
      },
      agentEntry('a1', 'That screenshot shows an OAuth callback 500 error.'),
      userEntry('u2', 'Let us trace the invalid_state cookie bug in reverse proxy mode.'),
      userEntry('u2-steer', 'Also check SameSite settings.', true),
      agentEntry('a2', 'Fixed SameSite=Lax handling in session-cookie.ts and added unit tests.'),
    ]
    const context = titleConversationContext(entries)
    expect(context).toContain('OAuth callback 500 error')
    expect(context).toContain('invalid_state cookie bug')
    expect(context).toContain('Also check SameSite settings.')
    expect(context).toContain('Fixed SameSite=Lax handling')
  })

  it('bounds long conversations while keeping the opening request and newest turns', () => {
    const entries: ThreadEntry[] = [
      userEntry('u1', 'Initial exploration: investigate sidebar startup latency'),
      agentEntry('a1', 'Starting investigation.'),
    ]
    for (let i = 2; i <= 14; i++) {
      entries.push(userEntry(`u${i}`, `Turn ${i} details: ${'x'.repeat(500)}`))
      entries.push(agentEntry(`a${i}`, `Reply ${i}: ${'y'.repeat(400)}`))
    }
    entries.push(userEntry('u15', 'Final focus: migrate SQLite WAL checkpoints to worker thread'))
    entries.push(agentEntry('a15', 'Moved WAL checkpoints into the dedicated thread worker.'))

    const context = titleConversationContext(entries)
    expect(Array.from(context).length).toBeLessThanOrEqual(TITLE_CONTEXT_CHARS)
    expect(context).toContain('Initial exploration: investigate sidebar startup latency')
    expect(context).toContain('[... earlier turns omitted ...]')
    expect(context).toContain('Final focus: migrate SQLite WAL checkpoints to worker thread')
    expect(context).toContain('Moved WAL checkpoints into the dedicated thread worker.')
  })

  it('falls back to existing title/description when no transcript entries exist and returns empty otherwise', () => {
    expect(
      titleConversationContext([], {
        title: 'Debug port isolation',
        description: 'Inspect local loopback socket conflict',
      }),
    ).toBe(
      'Current title: Debug port isolation\nDescription: Inspect local loopback socket conflict',
    )

    // Default placeholder OpenCode title counts as untitled, not real content.
    expect(
      titleConversationContext([], {
        title: 'New session - 2026-12-03T19:00:00.000Z',
        description: null,
      }),
    ).toBe('')
    expect(titleConversationContext([])).toBe('')
  })

  it('passes conversation context, target UI language, and custom constraints to the lightweight model', async () => {
    const { runtime, collect, removeHidden } = makeRuntime('{"0":"修复 OAuth 回调状态异常"}')
    const constraint = '始终简体中文，12 字以内'
    const title = await regenerateSessionTitle(runtime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      context: 'User: Debug OAuth invalid_state\nAssistant: Fixed SameSite cookie handling.',
      language: 'zh-CN',
      constraints: constraint,
      log: vi.fn(),
    })

    expect(title).toBe('修复 OAuth 回调状态异常')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(prompt).toContain('topic evolved across turns')
    expect(prompt).toContain('Debug OAuth invalid_state')
    expect(prompt).toContain(JSON.stringify(constraint))
    expect(regenerateSessionTitleInstruction()).toContain("in the conversation's own language")
    expect(removeHidden).toHaveBeenCalledWith('hidden-1', expect.any(Function))
  })
})
