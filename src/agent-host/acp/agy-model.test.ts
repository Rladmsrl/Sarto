import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import {
  agyModelOptionOf,
  hasEmptyAgyModelTable,
  isAgyPoisonedModelError,
  isSuspiciousAgyModelShrink,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
  validAgyModelChoices,
  withAgyModelValue,
} from './agy-model'

const FULL_MODELS: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'gemini-4-neon',
  choices: [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  ],
}

const DEGRADED_SINGLE: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'gemini-4-neon',
  choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
}

describe('agy model validation and degraded subset guards', () => {
  it('rejects empty, whitespace, and placeholder model ids', () => {
    expect(isValidAgyModelId('gemini-4-neon')).toBe(true)
    expect(isValidAgyModelId('')).toBe(false)
    expect(isValidAgyModelId('   ')).toBe(false)
    expect(isValidAgyModelId('MODEL_PLACEHOLDER_M1')).toBe(false)
    expect(isValidAgyModelId('MODEL_PLACEHOLDER')).toBe(false)
  })

  it('detects empty model tables and suspicious multi-model shrink to a single model', () => {
    expect(hasEmptyAgyModelTable([])).toBe(false)
    expect(hasEmptyAgyModelTable([], { requireModelOption: true })).toBe(true)
    expect(hasEmptyAgyModelTable([{ ...FULL_MODELS, value: '', choices: [] }])).toBe(true)
    expect(hasEmptyAgyModelTable([FULL_MODELS])).toBe(false)

    expect(isSuspiciousAgyModelShrink([FULL_MODELS], [DEGRADED_SINGLE])).toBe(true)
    expect(isSuspiciousAgyModelShrink([FULL_MODELS], [FULL_MODELS])).toBe(false)
    expect(isSuspiciousAgyModelShrink([DEGRADED_SINGLE], [DEGRADED_SINGLE])).toBe(false)
  })

  it('sanitizes invalid choices, detects poisoned model errors, and picks fallbacks cleanly', () => {
    const dirty: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'MODEL_PLACEHOLDER_M0',
      choices: [
        { value: 'MODEL_PLACEHOLDER_M0', name: 'Placeholder' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      ],
    }
    const sanitized = sanitizeAgyModelChoices([dirty])
    expect(agyModelOptionOf(sanitized)?.value).toBe('gemini-4-neon')
    expect(validAgyModelChoices(sanitized)).toEqual([
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ])

    expect(isAgyPoisonedModelError('invalid model id: MODEL_PLACEHOLDER')).toBe(true)
    expect(isAgyPoisonedModelError('model not found')).toBe(true)
    expect(isAgyPoisonedModelError('network timeout')).toBe(false)

    expect(pickFallbackAgyModel([FULL_MODELS], 'claude-sonnet-4-6')).toBe('claude-sonnet-4-6')
    expect(pickFallbackAgyModel([FULL_MODELS], 'nonexistent')).toBe('gemini-4-neon')

    const updated = withAgyModelValue([FULL_MODELS], 'gemini-4-carbon')
    expect(agyModelOptionOf(updated)?.value).toBe('gemini-4-carbon')
  })
})
