import { describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { offered, pickedValues } from './started-options'

describe('started-options noLevels handling (#4120)', () => {
  it('marks noLevels models as offering empty efforts and rejects explicit effort picks', () => {
    const agyOpts: AgentOptions = {
      agentId: 'antigravity',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gemini-4-neon',
          choices: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      levels: {},
      noLevels: ['gemini-pro-orchestrator-neon'],
      remembered: {},
      observedAt: 1,
    }

    expect(offered(agyOpts).models).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    ])

    expect(
      pickedValues(
        agyOpts,
        { model: 'gemini-4-neon', thought_level: 'high' },
        { model: 'gemini-pro-orchestrator-neon' },
        { id: 'antigravity', name: 'Google Antigravity' },
      ),
    ).toEqual({ values: { model: 'gemini-pro-orchestrator-neon' } })

    const invalid = pickedValues(
      agyOpts,
      {},
      { model: 'gemini-pro-orchestrator-neon', effort: 'high' },
      { id: 'antigravity', name: 'Google Antigravity' },
    )
    expect('error' in invalid && invalid.error).toContain('offers no choice of effort')
  })
})
