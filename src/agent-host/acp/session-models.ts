// Legacy ACP `SessionModelState` (`models` field on `session/new`, `load`, `resume`, `fork`
// responses), preserved across `@agentclientprotocol/sdk` Zod stripping via `_meta` so adapters
// like CodeBuddy or Hermes exposing `models` instead of populated `configOptions` still surface
// their selectable model catalog.

import type { ConfigOption } from '@shared/thread'

/** Internal `_meta` key used by `AcpConnection.tap()` to carry `result.models` past SDK validation. */
export const SESSION_MODELS_META = 'dev.sarto/session-models'

export interface SessionModelInfo {
  readonly modelId: string
  readonly name: string
  readonly description?: string
}

export interface SessionModelState {
  readonly currentModelId: string
  readonly availableModels: readonly SessionModelInfo[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Parses an untrusted legacy ACP `SessionModelState` object, or returns null when absent/empty. */
export function readSessionModelState(value: unknown): SessionModelState | null {
  const record = asRecord(value)
  if (!record || !Array.isArray(record.availableModels)) return null
  const availableModels: SessionModelInfo[] = []
  const seen = new Set<string>()
  for (const item of record.availableModels) {
    const entry = asRecord(item)
    const modelId = typeof entry?.modelId === 'string' ? entry.modelId.trim() : ''
    if (!modelId || seen.has(modelId)) continue
    seen.add(modelId)
    const name =
      typeof entry?.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : modelId
    const description =
      typeof entry?.description === 'string' && entry.description.trim() !== ''
        ? entry.description.trim()
        : undefined
    availableModels.push({ modelId, name, ...(description ? { description } : {}) })
  }
  if (availableModels.length === 0) return null
  const rawCurrent = typeof record.currentModelId === 'string' ? record.currentModelId.trim() : ''
  const currentModelId =
    rawCurrent !== '' && seen.has(rawCurrent) ? rawCurrent : availableModels[0]!.modelId
  return { currentModelId, availableModels }
}

/** Converts a parsed `SessionModelState` into a standard `model` select `ConfigOption`. */
export function sessionModelStateConfigOption(
  state: SessionModelState | null | undefined,
): ConfigOption | null {
  if (!state || state.availableModels.length === 0) return null
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: state.currentModelId,
    choices: state.availableModels.map((model) => ({
      value: model.modelId,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
    })),
  }
}
