// agy's own full access, `--dangerously-skip-permissions`, as a row after agy's modes. agy 1.5.9
// takes the flag only as its process starts, and the session router runs one process for each of
// its sessions: entering full access starts the session's process again with the flag, leaving it
// starts it again without, and each resumes the same session. agy then approves everything itself;
// Sarto approves nothing in its place. A new process comes back at agy's own model and in Default,
// which full access holds, so the session's values are set again.

import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import { isConfigValue, type ConfigOption, type PendingConfig } from '@shared/thread'
import { t } from '../i18n'
import { compareVersions } from '../versions'
import { MODE_OPTION } from './agy-plan'

export const FULL_ACCESS = ANTIGRAVITY_FULL_ACCESS
export const AUTO_MODE = 'auto'
export const FULL_ACCESS_VERSION = '1.5.9'
/** agy's own mode while its process runs with the flag: Plan mode would still only plan. */
export const HELD_MODE = 'default'
/**
 * Where the session router names the flag `agy acp --help` lists in `initialize`'s answer, and
 * where a request asks it to start the session's process with it (`SESSION_FLAG_META` there).
 */
export const SESSION_FLAG_META = 'dev.sarto/session-flag'

/** Whether agy offers full access: a version it was checked on, behind a router that found the flag. */
export function offersFullAccess(version: string | null, meta: unknown): boolean {
  if (version === null || compareVersions(version, FULL_ACCESS_VERSION) < 0) return false
  const flag = (meta as Record<string, unknown> | null | undefined)?.[SESSION_FLAG_META]
  return typeof flag === 'string' && flag !== ''
}

type AgyModeKey = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'fullAccess'

const AGY_MODE_KEYS: Readonly<Record<string, AgyModeKey>> = {
  default: 'default',
  'accept-edits': 'acceptEdits',
  acceptEdits: 'acceptEdits',
  [AUTO_MODE]: 'auto',
  plan: 'plan',
  [FULL_ACCESS]: 'fullAccess',
  'full-access': 'fullAccess',
}

function localizeModeChoice(
  choice: NonNullable<ConfigOption['choices']>[number],
): NonNullable<ConfigOption['choices']>[number] {
  const key = Object.hasOwn(AGY_MODE_KEYS, choice.value) ? AGY_MODE_KEYS[choice.value] : undefined
  if (!key) return choice
  return {
    ...choice,
    name: t(`antigravity.mode.${key}.name`),
    description: t(`antigravity.mode.${key}.description`),
  }
}

/**
 * The session's options with localized known mode choices and Full access after agy's modes,
 * chosen while `full`, with optional pending state.
 */
export function withFullAccess(
  config: readonly ConfigOption[],
  full: boolean,
  pending: PendingConfig | null = null,
): ConfigOption[] {
  return config.map((option) => {
    if (option.id !== MODE_OPTION || option.type !== 'select') return option
    const choices = (option.choices ?? [])
      .filter((choice) => choice.value !== FULL_ACCESS)
      .map(localizeModeChoice)
    choices.push({
      value: FULL_ACCESS,
      name: t('antigravity.mode.fullAccess.name'),
      description: t('antigravity.mode.fullAccess.description'),
    })
    const next: ConfigOption = {
      ...option,
      choices,
      ...(full ? { value: FULL_ACCESS } : {}),
    }
    if (pending) next.pending = pending
    else delete next.pending
    return next
  })
}

const RESTORE_ORDER: readonly ConfigOption['category'][] = [
  'model',
  'model_config',
  'thought_level',
  'other',
]

/**
 * The session's values to set again on a new process, in order: the model first, then its config
 * and thought level, whose choices follow the model, then the rest; never the mode, which the
 * switch sets itself.
 */
export function restoreOrder(before: readonly ConfigOption[]): ConfigOption[] {
  const rank = (option: ConfigOption): number => {
    const index = RESTORE_ORDER.indexOf(option.category)
    return index >= 0 ? index : RESTORE_ORDER.length
  }
  return before.filter((option) => option.id !== MODE_OPTION).toSorted((a, b) => rank(a) - rank(b))
}

/** Whether `config` lacks `option`'s value and offers it. */
export function lacks(config: readonly ConfigOption[], option: ConfigOption): boolean {
  const now = config.find((candidate) => candidate.id === option.id)
  return !!now && now.value !== option.value && isConfigValue(now, option.value)
}
