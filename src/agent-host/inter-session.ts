import type { ThreadState } from '@shared/thread'

/**
 * Whether the user entry `entryId` is a message from another session or a report of a turn it
 * asked for, rather than the user's prompt or the task a starting session opened this one with:
 * the thread's first message, which stays the session's own turn boundary.
 */
export function isInterSessionEntry(thread: ThreadState, entryId: string | null): boolean {
  const entry = entryId === null ? undefined : thread.byId[entryId]
  if (entry?.kind !== 'user' || !entry.from) return false
  if (entry.from.ended !== undefined) return true
  const firstUserId = thread.order.find((id) => thread.byId[id]?.kind === 'user')
  return entry.id !== firstUserId
}
