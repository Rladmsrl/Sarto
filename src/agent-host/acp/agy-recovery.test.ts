import { describe, expect, it } from 'vitest'
import {
  AGY_RECOVERY_CONTINUE_PROMPT,
  isSlashCommandPrompt,
  parseAgyInlineError,
  recoveryPromptFor,
  waitForRetryDelay,
} from './agy-recovery'

describe('parseAgyInlineError', () => {
  it('classifies unknown model key executor errors as restart-recoverable', () => {
    expect(
      parseAgyInlineError(
        '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
      ),
    ).toEqual({
      kind: 'unknown_model_key',
      action: 'restart',
      message:
        'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    })

    expect(
      parseAgyInlineError('⚠️ unknown model key MODEL_PLACEHOLDER_M999: model not found'),
    ).toEqual({
      kind: 'unknown_model_key',
      action: 'restart',
      message: 'unknown model key MODEL_PLACEHOLDER_M999: model not found',
    })

    expect(
      parseAgyInlineError(
        '\n⚠ agent executor error: failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
      ),
    ).toEqual({
      kind: 'unknown_model_key',
      action: 'restart',
      message:
        'agent executor error: failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    })

    expect(
      parseAgyInlineError(
        '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
      ),
    ).toEqual({
      kind: 'unknown_model_key',
      action: 'restart',
      message:
        'agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    })

    expect(
      parseAgyInlineError(
        '\n⚠ generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found\n',
      ),
    ).toEqual({
      kind: 'unknown_model_key',
      action: 'restart',
      message:
        'generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    })
  })

  it('classifies transient Google API status errors as continue-recoverable', () => {
    for (const [chunk, status, code] of [
      ['\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n', 'NOT_FOUND', 404],
      [
        '\n⚠ agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.\n',
        'NOT_FOUND',
        404,
      ],
      [
        '\n⚠ agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.\n',
        'NotFound',
        404,
      ],
      [
        '\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n',
        'UNAUTHENTICATED',
        401,
      ],
      ['\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n', 'UNAVAILABLE', 503],
      ['\n⚠ INTERNAL (code 500): Internal error encountered.\n', 'INTERNAL', 500],
      ['\n⚠ DEADLINE_EXCEEDED (code 504): Gateway timeout.\n', 'DEADLINE_EXCEEDED', 504],
    ] as const) {
      expect(parseAgyInlineError(chunk)).toMatchObject({
        kind: 'transient_api',
        action: 'continue',
        status,
        code,
      })
    }
  })

  it('escalates non-transient API status errors as non-retryable fail', () => {
    for (const [chunk, status, code] of [
      ['\n⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded.\n', 'RESOURCE_EXHAUSTED', 429],
      ['\n⚠ PERMISSION_DENIED (code 403): Access denied.\n', 'PERMISSION_DENIED', 403],
      ['\n⚠ INVALID_ARGUMENT (code 400): Token count exceeds maximum.\n', 'INVALID_ARGUMENT', 400],
    ] as const) {
      expect(parseAgyInlineError(chunk)).toMatchObject({
        kind: 'api_error',
        action: 'fail',
        status,
        code,
      })
    }
  })

  it('never matches normal prose, markdown quotes, tables, multi-line chunks, or streamed fragments', () => {
    for (const benign of [
      '⚠ 注意：这里有个坑',
      '`⚠ NOT_FOUND (code 404): Requested entity was not found.`',
      '| 12/09 | ⚠ NOT_FOUND (code 404): Requested entity was not found. |',
      '报错如下：\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
      '⚠ 报错如下: unknown model key MODEL_PLACEHOLDER_M535: model not found',
      '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n附加说明',
      '⚠',
      ' NOT_FOUND (code 404): Requested entity was not found.',
      '⚠ NOT_FOUND (code 404):   ',
      '',
    ]) {
      expect(parseAgyInlineError(benign)).toBeNull()
    }
  })
})

describe('recoveryPromptFor', () => {
  it('returns the neutral continuation prompt for normal user turns', () => {
    const original = [{ type: 'text' as const, text: 'Fix the failing test' }]
    expect(isSlashCommandPrompt(original)).toBe(false)
    expect(recoveryPromptFor(original, false, false)).toBe(AGY_RECOVERY_CONTINUE_PROMPT)
    expect(recoveryPromptFor(original, true, false)).toBe(AGY_RECOVERY_CONTINUE_PROMPT)
  })

  it('replays /compact only when no progress occurred, and refuses generic continuation for other slash commands', () => {
    const compact = [{ type: 'text' as const, text: '/compact' }]
    expect(isSlashCommandPrompt(compact)).toBe(true)
    expect(recoveryPromptFor(compact, false, true)).toBe(compact)
    expect(recoveryPromptFor(compact, true, true)).toBeNull()

    const other = [{ type: 'text' as const, text: '/custom-cmd' }]
    expect(isSlashCommandPrompt(other)).toBe(true)
    expect(recoveryPromptFor(other, false, false)).toBeNull()
  })
})

describe('waitForRetryDelay', () => {
  it('resolves true when the delay finishes and false immediately when aborted', async () => {
    const ok = new AbortController()
    expect(await waitForRetryDelay(0, ok.signal)).toBe(true)

    const aborted = new AbortController()
    const waiting = waitForRetryDelay(10_000, aborted.signal)
    aborted.abort()
    expect(await waiting).toBe(false)
  })
})
