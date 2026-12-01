import { describe, expect, it } from 'vitest'
import type { PendingPermission, PendingQuestion, ToolEntry } from '@shared/thread'
import { liveQuickOptions, permissionDiffCounts } from './attention'

function diffTool(diffs: { oldText: string | null; newText: string }[]): ToolEntry {
  return {
    kind: 'tool',
    id: 't:1',
    title: 'Edit file',
    toolKind: 'edit',
    status: 'in_progress',
    content: diffs.map((diff, index) => ({ type: 'diff', path: `f${index}.ts`, ...diff })),
    locations: [{ path: '/repo/a.ts' }],
    permission: null,
    permissionResult: null,
  }
}

describe('permissionDiffCounts', () => {
  it('treats empty text as 0 lines and counts true added and removed lines on replacements', () => {
    // Creating a new file with 2 lines.
    expect(permissionDiffCounts(diffTool([{ oldText: null, newText: 'a\nb\n' }]))).toEqual({
      diffAdded: 2,
      diffRemoved: 0,
    })
    // Empty file creation has 0 lines added.
    expect(permissionDiffCounts(diffTool([{ oldText: null, newText: '' }]))).toEqual({
      diffAdded: 0,
      diffRemoved: 0,
    })
    // Deleting all lines to empty string counts every removed line.
    expect(permissionDiffCounts(diffTool([{ oldText: 'a\nb\nc\n', newText: '' }]))).toEqual({
      diffAdded: 0,
      diffRemoved: 3,
    })
    // Same-line-count modification counts both removed and added lines instead of 0/0.
    expect(
      permissionDiffCounts(diffTool([{ oldText: 'a\nb\nc\n', newText: 'a\nx\nc\n' }])),
    ).toEqual({
      diffAdded: 1,
      diffRemoved: 1,
    })
    // Multi-hunk edits use line-level LCS within the changed middle span.
    expect(
      permissionDiffCounts(diffTool([{ oldText: 'a\nb\nc\nd\n', newText: 'a\nx\nc\ny\nz\nd\n' }])),
    ).toEqual({
      diffAdded: 3,
      diffRemoved: 1,
    })
  })

  it('falls back to bounded line-frequency counting on huge diffs without blocking', () => {
    const oldLines = Array.from({ length: 300 }, (_, i) => `old-${i}`).join('\n')
    const newLines = [
      ...Array.from({ length: 200 }, (_, i) => `old-${i}`),
      ...Array.from({ length: 150 }, (_, i) => `new-${i}`),
    ].join('\n')
    // Common prefix strips old-0..199 leaving 100 old vs 150 new -> still small; test unaligned huge span.
    expect(permissionDiffCounts(diffTool([{ oldText: oldLines, newText: newLines }]))).toEqual({
      diffAdded: 150,
      diffRemoved: 100,
    })

    const hugeOld = Array.from({ length: 250 }, (_, i) => `a-${i}`).join('\n')
    const hugeNew = Array.from({ length: 250 }, (_, i) => (i % 5 === 0 ? `a-${i}` : `b-${i}`)).join(
      '\n',
    )
    expect(permissionDiffCounts(diffTool([{ oldText: hugeOld, newText: hugeNew }]))).toEqual({
      diffAdded: 200,
      diffRemoved: 200,
    })
  })
})

describe('liveQuickOptions', () => {
  it('keeps non-empty fallback when a label consists only of a recommended marker and truncates safely by code points', () => {
    const emojiLabel = `${'🚀'.repeat(70)} (Recommended)`
    const questions: PendingQuestion[] = [
      {
        header: 'Choice',
        question: 'Pick one',
        multiSelect: false,
        allowsText: false,
        secret: false,
        options: [
          { label: '(Recommended)', description: 'only marker' },
          { label: '（推荐）', description: 'chinese marker only' },
          { label: emojiLabel, description: 'long emoji label' },
        ],
      },
    ]
    const result = liveQuickOptions(undefined, [], questions, false)
    expect(result.actionKind).toBe('question')
    expect(result.quickOptions?.items).toEqual([
      { id: '0', label: '(Recommended)', style: 'recommended' },
      { id: '1', label: '（推荐）', style: 'recommended' },
      { id: '2', label: '🚀'.repeat(64), style: 'recommended' },
    ])
  })

  it('uses normal style (not recommended) for allow_always on safe permission quick actions', () => {
    const tool = diffTool([{ oldText: 'a', newText: 'b' }])
    const options: PendingPermission['options'] = [
      { id: 'once', name: 'Allow once', kind: 'allow_once' },
      { id: 'deny', name: 'Deny', kind: 'reject_once' },
      { id: 'always', name: `Always allow ${'🔧'.repeat(60)}`, kind: 'allow_always' },
    ]
    const result = liveQuickOptions(tool, options, undefined, false)
    expect(result.actionKind).toBe('edit')
    expect(result.quickOptions?.items).toEqual([
      { id: 'once', label: 'Allow once', style: 'allow' },
      { id: 'deny', label: 'Deny', style: 'deny' },
      { id: 'always', label: `Always allow ${'🔧'.repeat(51)}`, style: 'normal' },
    ])
  })
})
