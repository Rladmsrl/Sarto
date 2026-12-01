// What a notification says about a session: what a waiting request asks for, and what a finished
// turn's reply says and changed.

import path from 'node:path'
import type { LiveQuickOptions } from '@shared/remote/push'
import {
  previewsCommand,
  type PendingPermission,
  type PendingQuestion,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import { t } from './i18n'

/** A path inside the project as relative to it; one elsewhere as it is. */
function shown(file: string, projectPath: string): string {
  const relative = path.relative(projectPath, file)
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file
}

/** A request's line under the session's title: what the agent wants to do. */
export function requestText(tool: ToolEntry | undefined, projectPath: string): string {
  if (!tool) return t('attention.permission')
  if (tool.question !== undefined) return t('attention.asks', { question: tool.question })
  const location = tool.locations[0]?.path
  const target = location ? shown(location, projectPath) : tool.title
  switch (tool.toolKind) {
    case 'execute':
      return t('attention.wantsToRun', { command: (tool.rawInput ?? tool.title).split('\n')[0] })
    case 'edit':
      return t('attention.wantsToEdit', { target })
    case 'delete':
      return t('attention.wantsToDelete', { target })
    case 'move':
      return t('attention.wantsToMove', { target })
    default:
      return t('attention.wantsToUse', { tool: tool.title })
  }
}

/**
 * The option a notification's Allow once gives: a request's one-time allowing, only where the
 * notification's line says all it allows. A question, a command of several steps or too long for
 * the line, and a plan, mode or other request want the session's card.
 */
export function allowOnceOption(
  tool: ToolEntry | undefined,
  options: PendingPermission['options'],
): string | null {
  if (!tool || tool.question !== undefined) return null
  switch (tool.toolKind) {
    case 'execute':
      if (previewsCommand(tool.rawInput ?? tool.title)) return null
      break
    case 'edit':
    case 'delete':
    case 'move':
      break
    default:
      return null
  }
  return options.find((option) => option.kind === 'allow_once')?.id ?? null
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text
  return [...text].slice(0, max).join('')
}

function stripRecommendedMarker(raw: string): { label: string; recommended: boolean } {
  const trimmed = raw.trim()
  for (const marker of ['(Recommended)', '(\u63a8\u8350)', '\uff08\u63a8\u8350\uff09']) {
    if (trimmed.startsWith(marker)) {
      const stripped = trimmed.slice(marker.length).trim()
      return { label: stripped || trimmed, recommended: true }
    }
    if (trimmed.endsWith(marker)) {
      const stripped = trimmed.slice(0, -marker.length).trim()
      return { label: stripped || trimmed, recommended: true }
    }
  }
  return { label: trimmed, recommended: false }
}

function splitDiffLines(text: string | null): string[] {
  if (text === null || text === '') return []
  const normalized = text.replace(/\r\n/g, '\n')
  const body = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return body.split('\n')
}

const MAX_LCS_CELLS = 40_000

/** Counts true line-level additions and removals between two line lists without blocking on huge diffs. */
function countLineDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
): { added: number; removed: number } {
  let start = 0
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start++
  }
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const oldLen = oldEnd - start
  const newLen = newEnd - start
  if (oldLen === 0) return { added: newLen, removed: 0 }
  if (newLen === 0) return { added: 0, removed: oldLen }
  if (oldLen * newLen <= MAX_LCS_CELLS) {
    let prev = new Uint32Array(newLen + 1)
    let curr = new Uint32Array(newLen + 1)
    for (let i = 0; i < oldLen; i++) {
      const oldLine = oldLines[start + i]
      curr[0] = 0
      for (let j = 0; j < newLen; j++) {
        if (oldLine === newLines[start + j]) {
          curr[j + 1] = prev[j]! + 1
        } else {
          const up = prev[j + 1]!
          const left = curr[j]!
          curr[j + 1] = up >= left ? up : left
        }
      }
      const next = prev
      prev = curr
      curr = next
    }
    const common = prev[newLen]!
    return { added: newLen - common, removed: oldLen - common }
  }
  const counts = new Map<string, number>()
  for (let i = start; i < oldEnd; i++) {
    const line = oldLines[i]!
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let common = 0
  for (let j = start; j < newEnd; j++) {
    const line = newLines[j]!
    const left = counts.get(line) ?? 0
    if (left > 0) {
      common++
      if (left === 1) counts.delete(line)
      else counts.set(line, left - 1)
    }
  }
  return { added: newLen - common, removed: oldLen - common }
}

/** Computes added/removed line counts from a tool's diff content for mobile approval cards. */
export function permissionDiffCounts(tool: ToolEntry | undefined): {
  diffAdded?: number
  diffRemoved?: number
} {
  if (!tool) return {}
  let added = 0
  let removed = 0
  let hasDiff = false
  for (const item of tool.content) {
    if (item.type === 'diff') {
      const counts = countLineDiff(splitDiffLines(item.oldText), splitDiffLines(item.newText))
      added += counts.added
      removed += counts.removed
      hasDiff = true
    }
  }
  return hasDiff ? { diffAdded: added, diffRemoved: removed } : {}
}

/** Extracts an integer exit code from a failure message when present (e.g. "exit code 1"). */
export function extractExitCode(message: string | undefined): number | undefined {
  if (!message) return undefined
  const match = /\b(?:exited with(?: code)?|exit code|status)\s+(-?\d{1,4})\b/i.exec(message)
  if (!match) return undefined
  const code = Number.parseInt(match[1]!, 10)
  return Number.isSafeInteger(code) ? code : undefined
}

/** Semantic action kind shown on mobile Live Activity permission headers. */
export function permissionActionKind(
  tool: ToolEntry | undefined,
): 'execute' | 'edit' | 'review' | 'question' {
  if (!tool) return 'review'
  if (tool.question !== undefined) return 'question'
  switch (tool.toolKind) {
    case 'execute':
      return 'execute'
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit'
    default:
      return 'review'
  }
}

/**
 * Builds mobile Live Activity v2 quick options:
 * - Single-select question with 2-3 options: show all options for direct tap;
 * - Single-select question with 4+ options: show 1 recommended/first option plus `total` link;
 * - Multi-question, multi-select, or secret prompts: empty `items` so the client opens the app;
 * - Safe permission with `allow_always`: offer a 3-way layout (Allow once / Deny / Always allow).
 */
export function liveQuickOptions(
  tool: ToolEntry | undefined,
  options: PendingPermission['options'],
  questions: readonly PendingQuestion[] | undefined,
  risky: boolean,
): { actionKind?: 'execute' | 'edit' | 'review' | 'question'; quickOptions?: LiveQuickOptions } {
  if (questions && questions.length > 0) {
    const first = questions[0]!
    const total = first.options.length
    if (questions.length > 1 || first.multiSelect || first.secret || total === 0) {
      return {
        actionKind: 'question',
        quickOptions: {
          target: 'question',
          total,
          questionCount: questions.length,
          multiSelect: first.multiSelect,
          items: [],
        },
      }
    }
    const parsed = first.options.map((opt, idx) => ({
      index: idx,
      ...stripRecommendedMarker(opt.label),
    }))
    const chosen =
      parsed.length <= 3 ? parsed : [parsed.find((item) => item.recommended) ?? parsed[0]!]
    return {
      actionKind: 'question',
      quickOptions: {
        target: 'question',
        total,
        questionCount: 1,
        multiSelect: false,
        items: chosen.map((item) => ({
          id: String(item.index),
          label: truncateCodePoints(item.label, 64),
          style: item.recommended ? 'recommended' : 'normal',
        })),
      },
    }
  }

  const actionKind = permissionActionKind(tool)
  // Safe permission approval: when allowOnceOption approves and allow_always exists, offer 3-way options.
  const allowOnceId = allowOnceOption(tool, options)
  if (!risky && allowOnceId) {
    const allowOnce = options.find((o) => o.id === allowOnceId)
    const allowAlways = options.find((o) => o.kind === 'allow_always')
    const deny =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind === 'reject_always')
    if (allowOnce && allowAlways && deny) {
      return {
        actionKind,
        quickOptions: {
          target: 'permission',
          total: 3,
          questionCount: 1,
          multiSelect: false,
          items: [
            { id: allowOnce.id, label: truncateCodePoints(allowOnce.name, 48), style: 'allow' },
            { id: deny.id, label: truncateCodePoints(deny.name, 48), style: 'deny' },
            {
              id: allowAlways.id,
              label: truncateCodePoints(allowAlways.name, 64),
              style: 'normal',
            },
          ],
        },
      }
    }
  }
  return { actionKind }
}

/**
 * The finished turn's entries, newest first: back to its message, or to the end of the turn before
 * for a turn the agent started with no message. Its own end comes first.
 */
function* finishedTurn(thread: ThreadState): Generator<ThreadEntry> {
  let ended = false
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') return
    if (entry.kind === 'turn_end') {
      if (ended) return
      ended = true
      continue
    }
    yield entry
  }
}

/**
 * The finished turn's reply in a line or two, as plain text: its first paragraph past a heading,
 * without the Markdown around words. Null when the turn ended without one.
 */
export function replySummary(thread: ThreadState): string | null {
  for (const entry of finishedTurn(thread)) {
    if (entry.kind !== 'agent' || !entry.markdown.trim()) continue
    const paragraphs = entry.markdown
      .replace(/```[\s\S]*?(```|$)/g, '')
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter((part) => part !== '')
    // A heading names the reply; the paragraph under it says what happened.
    const paragraph = paragraphs.find((part) => !/^#{1,6}\s/.test(part)) ?? paragraphs[0] ?? ''
    const text = paragraph
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm, '')
      .replace(/(\*\*|\*|~~|`)(.+?)\1/g, '$2')
      // Underscores mark emphasis only at a word's edges, never inside snake_case names.
      .replace(/(?<!\w)(__|_)(?=\S)(.+?)(?<=\S)\1(?!\w)/g, '$2')
      .replace(/\s+/g, ' ')
      .trim()
    return text || null
  }
  return null
}

/** How many files the turn's finished edits changed, each counted once. */
export function changedFiles(thread: ThreadState): number {
  const paths = new Set<string>()
  for (const entry of finishedTurn(thread)) {
    if (entry.kind !== 'tool' || entry.status !== 'completed') continue
    for (const item of entry.content) if (item.type === 'diff') paths.add(item.path)
  }
  return paths.size
}
