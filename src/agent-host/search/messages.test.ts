import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import { messageChanges, messageText } from './messages'

const makeTool = (changes: Partial<ToolEntry> = {}): ToolEntry => ({
  kind: 'tool',
  id: 't1',
  title: 'Run build',
  toolKind: 'execute',
  status: 'completed',
  content: [],
  locations: [],
  permission: null,
  permissionResult: null,
  ...changes,
})

describe('search message extraction', () => {
  it('extracts user text and agent replies while skipping approval/sarto messages', () => {
    const user: ThreadEntry = {
      kind: 'user',
      id: 'u1',
      content: [
        { type: 'text', text: 'First line' },
        { type: 'text', text: 'Second line' },
      ],
    }
    const sartoUser: ThreadEntry = {
      kind: 'user',
      id: 'u2',
      content: [{ type: 'text', text: 'internal' }],
      sarto: true,
    }
    const agent: ThreadEntry = {
      kind: 'agent',
      id: 'a1',
      markdown: '  Reply body  ',
      attachments: [],
      streaming: false,
    }
    expect(messageText(user)).toBe('First line\nSecond line')
    expect(messageText(sartoUser)).toBe('')
    expect(messageText(agent)).toBe('Reply body')
  })

  it('skips streaming replies and pending/in_progress tool outputs', () => {
    const streamingAgent: ThreadEntry = {
      kind: 'agent',
      id: 'a-stream',
      markdown: 'partial',
      attachments: [],
      streaming: true,
    }
    const pendingTool = makeTool({
      id: 'bash-pending',
      status: 'pending',
      rawInput: 'pnpm build',
    })
    const inProgressTool = makeTool({
      id: 'bash-stream',
      status: 'in_progress',
      rawInput: 'pnpm build',
      content: [{ type: 'markdown', markdown: 'Compiling chunk 1...' }],
    })
    expect(
      messageChanges([
        { pos: 0, entry: streamingAgent },
        { pos: 1, entry: pendingTool },
        { pos: 2, entry: inProgressTool },
      ]),
    ).toEqual({
      upserts: [],
      removed: [],
    })
  })
})
