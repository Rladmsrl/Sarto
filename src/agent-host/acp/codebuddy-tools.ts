// CodeBuddy Code ACP model selection helpers: tracks the initial reported model that CodeBuddy CLI
// leaves unset at runtime until explicitly synced via `session/set_config_option` or
// `session/set_model`, and identifies model-dependent options that must wait for that sync.

import type { ConfigOption } from '@shared/thread'

/** Pending initial model reported by CodeBuddy before the client has explicitly set one. */
export interface CodebuddyInitialModel {
  readonly optionId: string
  readonly value: string
}

/** Extracts the selectable model option and non-empty current value from a CodeBuddy session config. */
export function codebuddyModelSelection(
  config: readonly ConfigOption[],
): CodebuddyInitialModel | null {
  const option = config.find(
    (item) => item.type === 'select' && (item.category === 'model' || item.id === 'model'),
  )
  if (!option || typeof option.value !== 'string') return null
  const value = option.value.trim()
  return value !== '' ? { optionId: option.id, value } : null
}

/**
 * Whether `optionId` depends on CodeBuddy's active runtime model (such as `context_window` or
 * `thought_level`), so an unsynced initial model must be pinned before setting it.
 */
export function isCodebuddyModelDependentOption(
  optionId: string,
  config: readonly ConfigOption[],
): boolean {
  if (optionId === 'context_window' || optionId === 'thought_level') return true
  return config.some(
    (option) =>
      option.id === optionId &&
      (option.category === 'model_config' || option.category === 'thought_level'),
  )
}
