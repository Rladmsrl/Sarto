// Google Antigravity (`agy`) model catalog validation and degraded-subset guards.
//
// Upstream `agy` occasionally returns an empty/placeholder model table or a transient single-model
// subset (for example Gemini 4 Hydrogen only) during network glitches. These helpers identify valid
// model choices and protect cached multi-model catalogs from being overwritten by degraded replies.

import type { ConfigOption } from '@shared/thread'

const PLACEHOLDER_MODEL_RE = /^MODEL_PLACEHOLDER(?:_|$)/i
const POISONED_MODEL_ERROR_RE =
  /MODEL_PLACEHOLDER|model(?:\s+id)?\s+not\s+found|no\s+models?\s+available|empty\s+model\s+table/i

/** Whether a model choice value is a real selectable Antigravity model id (not blank or placeholder). */
export function isValidAgyModelId(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (PLACEHOLDER_MODEL_RE.test(trimmed)) return false
  return true
}

/** Locates the model `ConfigOption` inside an Antigravity session config snapshot. */
export function agyModelOptionOf(config: readonly ConfigOption[]): ConfigOption | undefined {
  return config.find(
    (option) => option.category === 'model' || (option.id === 'model' && option.type === 'select'),
  )
}

/** Extracts deduplicated valid model choices from an Antigravity config snapshot. */
export function validAgyModelChoices(
  config: readonly ConfigOption[],
): NonNullable<ConfigOption['choices']> {
  const option = agyModelOptionOf(config)
  if (!option || option.type !== 'select' || !option.choices?.length) return []
  const seen = new Set<string>()
  const valid: NonNullable<ConfigOption['choices']> = []
  for (const choice of option.choices) {
    if (!isValidAgyModelId(choice.value)) continue
    const key = choice.value.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(choice)
  }
  return valid
}

/**
 * Whether an incoming Antigravity model list looks like an intermittent upstream degraded subset:
 * when the cache already holds 2+ valid models and the incoming config shrinks down to a single
 * model that was already in the cached catalog (such as Gemini 4 Hydrogen only).
 */
export function isSuspiciousAgyModelShrink(
  cachedConfig: readonly ConfigOption[],
  incomingConfig: readonly ConfigOption[],
): boolean {
  const cached = validAgyModelChoices(cachedConfig)
  if (cached.length < 2) return false
  const incoming = validAgyModelChoices(incomingConfig)
  if (incoming.length !== 1) return false
  const single = incoming[0]!
  const singleValue = single.value.trim().toLowerCase()
  const singleModelId = single.modelId?.trim().toLowerCase() ?? null
  const singleName = single.name.trim().toLowerCase()
  return cached.some((choice) => {
    const choiceValue = choice.value.trim().toLowerCase()
    const choiceModelId = choice.modelId?.trim().toLowerCase() ?? null
    const choiceName = choice.name.trim().toLowerCase()
    return (
      choiceValue === singleValue ||
      (singleModelId !== null && choiceValue === singleModelId) ||
      (choiceModelId !== null && choiceModelId === singleValue) ||
      (choiceModelId !== null && singleModelId !== null && choiceModelId === singleModelId) ||
      (singleName !== '' && choiceName === singleName)
    )
  })
}

/** Whether `optionId` targets the model config option in an Antigravity session. */
export function isAgyModelOptionId(optionId: string, config?: readonly ConfigOption[]): boolean {
  if (optionId === 'model') return true
  return config?.some((option) => option.id === optionId && option.category === 'model') === true
}

/**
 * Whether an Antigravity config snapshot has an empty or placeholder-only model table.
 * When `requireModelOption` is true, a config lacking any model option at all also counts as empty.
 */
export function hasEmptyAgyModelTable(
  config: readonly ConfigOption[],
  options?: { requireModelOption?: boolean },
): boolean {
  const model = agyModelOptionOf(config)
  if (!model) return options?.requireModelOption === true
  if (model.type !== 'select') return false
  return validAgyModelChoices(config).length === 0
}

/** Filters placeholder/invalid choices out of an Antigravity config's model select option. */
export function sanitizeAgyModelChoices(config: readonly ConfigOption[]): ConfigOption[] {
  return config.map((option) => {
    if (option.category !== 'model' || option.type !== 'select' || !option.choices) return option
    const choices = option.choices.filter((choice) => isValidAgyModelId(choice.value))
    if (choices.length === option.choices.length && isValidAgyModelId(String(option.value))) {
      return option
    }
    const currentValid =
      typeof option.value === 'string' &&
      isValidAgyModelId(option.value) &&
      choices.some((c) => c.value === option.value)
    return {
      ...option,
      choices,
      value: currentValid ? option.value : (choices[0]?.value ?? ''),
    }
  })
}

/** Whether an error indicates that an `agy acp` subprocess has a poisoned/empty model table. */
export function isAgyPoisonedModelError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message?: unknown }).message ?? '')
          : ''
  return message !== '' && POISONED_MODEL_ERROR_RE.test(message)
}

/** Picks a valid fallback model from `config`, preferring `preferred` when still offered. */
export function pickFallbackAgyModel(
  config: readonly ConfigOption[],
  preferred?: string | null,
): string | null {
  const valid = validAgyModelChoices(config)
  if (valid.length === 0) return null
  if (preferred && valid.some((choice) => choice.value === preferred)) return preferred
  return valid[0]!.value
}

/** Returns a shallow copy of `config` with the Antigravity model option's value updated to `model`. */
export function withAgyModelValue(config: readonly ConfigOption[], model: string): ConfigOption[] {
  return config.map((option) =>
    option.category === 'model' && option.type === 'select' ? { ...option, value: model } : option,
  )
}
