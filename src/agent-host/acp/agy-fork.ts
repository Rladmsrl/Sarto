// Google Antigravity (`agy`) native `session/fork` capability and error classification:
// - Recognizes upstream rejection when a conversation has invoked subagents (never conflating it
//   with missing method or invalid fork-point errors).
// - Distinguishes unsupported `session/fork` (-32601) and invalid fork point (-32602).

import { AgentRequestError } from '../connection'
import { compareVersions } from '../versions'
import { formatRpcErrorMessage } from './rpc-error'

/** Minimum Antigravity CLI version with standard ACP `session/fork` support. */
export const AGY_FORK_MIN_VERSION = '1.5.23'
export const METHOD_NOT_FOUND_CODE = -32601
export const INVALID_PARAMS_CODE = -32602

const UNSUPPORTED_FORK_TEXT =
  /\bmethod not found\b|\bsession\/fork\b.*(?:not supported|unsupported|unknown|not implemented)/i

const SUBAGENT_FORK_UNSUPPORTED_TEXT =
  /\bfork(?:ing)?\b[^.\n]*\b(?:not supported|unsupported|cannot|disallowed)\b[^.\n]*\bsub-?agents?\b|\bsub-?agents?\b[^.\n]*\bfork(?:ing)?\b[^.\n]*\b(?:not supported|unsupported|cannot|disallowed)\b/i

const INVALID_FORK_POINT_TEXT = /\bfork point\b|\bfork step\b|\bmessage(?:Id)?\b.*\bnot found\b/i

/**
 * Upstream Antigravity refused `session/fork` because this conversation has invoked subagents.
 * Wave 2 can alias or re-export this as `ForkSubagentUnsupportedError` from `src/agent-host/connection.ts`.
 */
export class AgyForkSubagentUnsupportedError extends AgentRequestError {
  constructor(message: string, code: number | null = null, data?: unknown) {
    super('agent_error', message, code, data)
    this.name = 'AgyForkSubagentUnsupportedError'
  }
}

/** Whether an Antigravity CLI version is known to support native ACP `session/fork`. */
export function supportsAgyForkVersion(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_FORK_MIN_VERSION) >= 0
}

function forkErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const candidate = error as { message?: unknown; data?: unknown }
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  if (candidate.data !== undefined) {
    return formatRpcErrorMessage({ message, data: candidate.data })
  }
  return message
}

/**
 * Whether `session/fork` failed because upstream Antigravity does not support forking
 * conversations that have invoked subagents.
 */
export function isAgyForkSubagentUnsupportedError(error: unknown): boolean {
  const text = forkErrorText(error)
  return text !== '' && SUBAGENT_FORK_UNSUPPORTED_TEXT.test(text)
}

/** Whether `session/fork` failed because the upstream CLI does not implement it. */
export function isAgyForkUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (isAgyForkSubagentUnsupportedError(error)) return false
  const candidate = error as { rpcCode?: unknown; code?: unknown; message?: unknown }
  if (candidate.rpcCode === METHOD_NOT_FOUND_CODE || candidate.code === METHOD_NOT_FOUND_CODE) {
    return true
  }
  return typeof candidate.message === 'string' && UNSUPPORTED_FORK_TEXT.test(candidate.message)
}

/** Whether `session/fork` failed because agy rejected the fork point messageId (-32602). */
export function isAgyForkInvalidPointError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (isAgyForkSubagentUnsupportedError(error)) return false
  const candidate = error as { rpcCode?: unknown; code?: unknown; message?: unknown }
  if (candidate.rpcCode === INVALID_PARAMS_CODE || candidate.code === INVALID_PARAMS_CODE) {
    return true
  }
  return typeof candidate.message === 'string' && INVALID_FORK_POINT_TEXT.test(candidate.message)
}
