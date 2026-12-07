import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { SyncedHostUsageSection } from '@shared/sync/protocol'
import { inUsageWorker } from '../testing/usage-worker'
import { SCHEMA_VERSION, UsageDb } from './db'
import { UsageManager } from './manager'
import type { LogReader } from './model'
import { UsageStore } from './store'

const dirs: string[] = []

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sarto-usage-'))
  dirs.push(dir)
  return path.join(dir, 'state', 'usage.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('UsageDb schema', () => {
  it('initializes at the current schema version and reopens cleanly', () => {
    const file = tempFile()
    const first = UsageDb.open(file, () => {})
    expect(first.status).toBe('created')
    first.close()

    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    check.close()

    const reopened = UsageDb.open(file, () => {})
    expect(reopened.status).toBe('ok')
    reopened.close()
  })

  it('refuses to open a database from a newer schema version', () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const raw = new DatabaseSync(file)
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    raw.close()

    const db = UsageDb.open(file, () => {})
    expect(db.status).toBe('newer')
    expect(db.open).toBe(false)
    db.close()
  })
})

describe("other Macs' synced usage", () => {
  const section = (rows: number, updatedAt: number): SyncedHostUsageSection => ({
    updatedAt,
    fromComputer: false,
    computerSources: {},
    buckets: [
      {
        quarter: 7_000_000,
        source: 'sarto',
        agentId: 'codex',
        model: 'gpt-5',
        project: '',
        rows,
        input: 10,
        output: 2,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turns: 1,
      },
    ],
  })
  const rows = (db: UsageDb): number => db.remoteStats().reduce((sum, stat) => sum + stat.rows, 0)

  it('replaces only the Macs an update carries, and drops one it no longer names', () => {
    const db = UsageDb.open(tempFile(), () => {})
    db.setRemoteUsage({ a: section(1, 1), b: section(10, 1) })
    expect(rows(db)).toBe(11)
    db.setRemoteUsage({ b: section(20, 2) }, ['a', 'b'])
    expect(rows(db)).toBe(21)
    db.setRemoteUsage({}, ['b'])
    expect(rows(db)).toBe(20)
    // Without the list of Macs, the update is all there is.
    db.setRemoteUsage({ a: section(3, 3) })
    expect(rows(db)).toBe(3)
    db.close()
  })

  it("counts an account's Cursor requests once, however many Macs read them", () => {
    const cursorSection = (rows: number, account: string | null): SyncedHostUsageSection => ({
      ...section(rows, 1),
      computerSources: { cursor: 'log' },
      buckets: section(rows, 1).buckets.map((b) => ({ ...b, source: 'log', agentId: 'cursor' })),
      quotas: [{ agentId: 'cursor', account, plan: 'Ultra', windows: [], observedAt: 1 }],
    })
    const db = UsageDb.open(tempFile(), () => {})
    db.setRemoteUsage({
      a: cursorSection(1, 'x'),
      b: cursorSection(10, 'x'),
      c: cursorSection(100, 'y'),
      d: cursorSection(1000, null),
    })
    expect(rows(db)).toBe(1101)

    // This Mac reads account y itself, so c's copy of it no longer counts.
    db.putQuota(
      { agentId: 'cursor', account: 'y', plan: 'Ultra', windows: [], observedAt: 1 },
      'agent',
    )
    expect(rows(db)).toBe(1101)
    db.write([
      {
        key: 'cursor:e1',
        source: 'log',
        agentId: 'cursor',
        sessionId: null,
        project: null,
        model: 'claude-opus-5-5',
        at: 7_000_000 * 15 * 60_000,
        input: 1,
        output: 1,
        reasoning: null,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
      },
    ])
    expect(rows(db)).toBe(1001)
    db.close()
  })
})

describe('UsageDb.sessionTurnUsage', () => {
  const row = (key: string, model: string, input: number, output: number, cacheRead = 0) => ({
    key,
    source: 'sarto' as const,
    agentId: 'claude-code' as const,
    sessionId: 'acp-1',
    project: '/repo',
    model,
    at: Date.parse('2026-11-26T12:00:00.000Z'),
    input,
    output,
    reasoning: null,
    cacheRead,
    cacheWrite: 0,
    cacheWrite1h: 0,
    turn: 1,
  })

  it('groups the rows Sarto recorded by turn, and leaves out other sessions and imported logs', () => {
    const db = UsageDb.open(tempFile(), () => {})
    try {
      db.write([
        row('ob:s1:e:4:claude-sonnet-4-5', 'claude-sonnet-4-5', 1000, 400, 8000),
        row('ob:s1:e:4:claude-haiku-4-5', 'claude-haiku-4-5', 200, 100, 500),
        row('ob:s1:e:9:unknown-custom-model', 'unknown-custom-model', 600, 200),
        // A session whose id starts like s1's.
        row('ob:s10:e:4:claude-sonnet-4-5', 'claude-sonnet-4-5', 9999, 9999),
        { ...row('ob:s1:e:5:claude-sonnet-4-5', 'claude-sonnet-4-5', 500, 100), source: 'log' },
      ])

      const byTurn = db.sessionTurnUsage('s1')
      expect(Object.keys(byTurn).sort()).toEqual(['e:4', 'e:9'])
      expect(byTurn['e:4']!.models.map((m) => m.model).sort()).toEqual([
        'claude-haiku-4-5',
        'claude-sonnet-4-5',
      ])
      expect(byTurn['e:4']!.costUsd).toBeGreaterThan(0)
      expect(byTurn['e:4']!.pricesAsOf).toBe(db.pricing.asOf)
      expect(byTurn['e:4']!.subscription).toBeUndefined()
      expect(byTurn['e:9']).toEqual({
        models: [
          {
            model: 'unknown-custom-model',
            input: 600,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: null,
          },
        ],
        costUsd: null,
      })
      expect(db.sessionTurnUsage('')).toEqual({})
      expect(db.sessionTurnUsage('s2')).toEqual({})
      // Point-filtering returns only the requested turn entry ids.
      expect(Object.keys(db.sessionTurnUsage('s1', ['e:4']))).toEqual(['e:4'])
      expect(db.sessionTurnUsage('s1', [])).toEqual({})
    } finally {
      db.close()
    }
  })

  it('does not double-count turns whose ids share a colon prefix during point scans', () => {
    const db = UsageDb.open(tempFile(), () => {})
    try {
      db.write([
        row('ob:s1:e:1:claude-sonnet-4-5', 'claude-sonnet-4-5', 1000, 400),
        row('ob:s1:e:1:sub:claude-sonnet-4-5', 'claude-sonnet-4-5', 250, 50),
      ])

      const byTurn = db.sessionTurnUsage('s1', ['e:1', 'e:1:sub'])
      expect(Object.keys(byTurn).sort()).toEqual(['e:1', 'e:1:sub'])
      expect(byTurn['e:1']!.models).toHaveLength(1)
      expect(byTurn['e:1']!.models[0]).toMatchObject({ input: 1000, output: 400 })
      expect(byTurn['e:1:sub']!.models).toHaveLength(1)
      expect(byTurn['e:1:sub']!.models[0]).toMatchObject({ input: 250, output: 50 })
    } finally {
      db.close()
    }
  })
})

describe('Antigravity multi-account usage deduplication and v8 migration', () => {
  it('migrates v7 to v8 by re-attributing misattributed added-account log rows, rebuilding buckets, and clearing cursors', () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const raw = new DatabaseSync(file)
    try {
      const at = Date.UTC(2026, 11, 6, 2, 0, 0)
      const quarter = Math.floor(at / 900_000)
      const insertUsage = raw.prepare(
        `INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
          reasoning, cache_read, cache_write, cache_write_1h, turn)
        VALUES (?, ?, ?, ?, '/repo', 'gemini-4-neon', ?, ?, 100, NULL, 500, 0, 0, ?)`,
      )
      const insertBucket = raw.prepare(
        `INSERT INTO buckets (quarter, source, agent_id, model, project, rows, input, output,
          reasoning, cache_read, cache_write, cache_write_1h, turns)
        VALUES (?, ?, ?, 'gemini-4-neon', '/repo', 1, ?, 100, 0, 500, 0, 0, ?)`,
      )
      // 1. Added account session: previously attributed to primary `antigravity` in log and `antigravity~work` in sarto.
      insertUsage.run('antigravity:sess-extra:1', 'log', 'antigravity', 'sess-extra', at, 2_000, 0)
      insertUsage.run(
        'ob:k1:e1:gemini-4-neon',
        'sarto',
        'antigravity~work',
        'sess-extra',
        at,
        2_000,
        1,
      )
      // 2. Primary account session: stays on primary `antigravity`.
      insertUsage.run('antigravity:sess-main:1', 'log', 'antigravity', 'sess-main', at, 1_000, 0)
      insertBucket.run(quarter, 'log', 'antigravity', 3_000, 0)
      insertBucket.run(quarter, 'sarto', 'antigravity~work', 2_000, 1)
      raw
        .prepare(
          'INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at) VALUES (?, ?, 10, 10, 10, NULL, NULL, 10)',
        )
        .run('/tmp/sess-extra.db', 'antigravity')
      raw.exec('PRAGMA user_version = 7')
    } finally {
      raw.close()
    }

    const db = UsageDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      const totals = db.totals(0, Date.UTC(2026, 11, 7), {
        antigravity: 'log',
        'antigravity~work': 'log',
      })
      const byAgent = Object.fromEntries(totals.map((t) => [t.agentId, t]))
      expect(byAgent.antigravity?.input).toBe(1_000)
      expect(byAgent['antigravity~work']?.input).toBe(2_000)
      expect(db.cursor('/tmp/sess-extra.db')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('moves buckets when a log row changes agentId and counts added accounts from log without double-counting', async () => {
    const file = tempFile()
    const at = Date.UTC(2026, 11, 6, 4, 0, 0)
    const fakeReader: LogReader = {
      agentId: 'antigravity',
      locations: () => [],
      async scan(context) {
        context.commit(
          [
            {
              key: 'antigravity:extra-1:1',
              source: 'log',
              agentId: 'antigravity~work',
              sessionId: 'extra-1',
              project: '/repo',
              model: 'gemini-4-neon',
              at,
              input: 4_000,
              output: 300,
              reasoning: null,
              cacheRead: 1_000,
              cacheWrite: 0,
              cacheWrite1h: 0,
              turn: 0,
            },
          ],
          {
            id: '/extra/extra-1.db',
            agentId: 'antigravity~work',
            size: 100,
            mtimeNs: 100n,
            offset: 100,
            tail: null,
            state: null,
          },
        )
        return true
      },
    }

    const directDb = UsageDb.open(file, () => {})
    try {
      directDb.write([
        {
          key: 'antigravity:extra-1:1',
          source: 'log',
          agentId: 'antigravity',
          sessionId: 'extra-1',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 4_000,
          output: 300,
          reasoning: null,
          cacheRead: 1_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        {
          key: 'ob:s1:e1:gemini-4-neon',
          source: 'sarto',
          agentId: 'antigravity~work',
          sessionId: 'extra-1',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 4_000,
          output: 300,
          reasoning: null,
          cacheRead: 1_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])
    } finally {
      directDb.close()
    }

    const store = new UsageStore({
      file,
      createWorker: (dbFile) => inUsageWorker(dbFile, [fakeReader]),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    const manager = new UsageManager({
      store,
      readers: [fakeReader],
      fromComputer: true,
      platform: 'darwin',
      home: '/home/u',
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
    })
    try {
      await store.ready
      await manager.sync()
      expect(manager.sources('computer')).toMatchObject({
        antigravity: 'log',
        'antigravity~work': 'log',
      })
      const dayStart = Date.UTC(2026, 11, 6, 0, 0, 0)
      const dayEnd = Date.UTC(2026, 11, 7, 0, 0, 0)
      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      expect(summary.days).toHaveLength(1)
      expect(summary.days[0]).toMatchObject({
        agentId: 'antigravity~work',
        input: 4_000,
        output: 300,
        cacheRead: 1_000,
      })

      await manager.reimport('antigravity')
      expect(manager.sources('computer')['antigravity~work']).toBe('log')
    } finally {
      await manager.close()
    }
  })

  it('preserves newer stored metrics when re-attributing a log row to another agentId', () => {
    const file = tempFile()
    const at = Date.UTC(2026, 11, 6, 6, 0, 0)
    const db = UsageDb.open(file, () => {})
    try {
      db.write([
        {
          key: 'antigravity:reattrib:1',
          source: 'log',
          agentId: 'antigravity',
          sessionId: 'reattrib',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 4_000,
          output: 300,
          reasoning: null,
          cacheRead: 1_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])

      // Stale/smaller metrics with a changed agentId must move the bucket without regressing counts.
      const changed = db.write([
        {
          key: 'antigravity:reattrib:1',
          source: 'log',
          agentId: 'antigravity~work',
          sessionId: 'reattrib',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 1_000,
          output: 50,
          reasoning: null,
          cacheRead: 100,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])
      expect(changed).toBe(1)

      const totals = db.totals(0, Date.UTC(2026, 11, 7), {
        antigravity: 'log',
        'antigravity~work': 'log',
      })
      expect(totals).toHaveLength(1)
      expect(totals[0]).toMatchObject({
        agentId: 'antigravity~work',
        input: 4_000,
        output: 300,
        cacheRead: 1_000,
      })

      // Newer/larger metrics with another agentId change update both agentId and metrics.
      const upgraded = db.write([
        {
          key: 'antigravity:reattrib:1',
          source: 'log',
          agentId: 'antigravity~personal',
          sessionId: 'reattrib',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 5_000,
          output: 450,
          reasoning: null,
          cacheRead: 1_500,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])
      expect(upgraded).toBe(1)
      const upgradedTotals = db.totals(0, Date.UTC(2026, 11, 7), {
        antigravity: 'log',
        'antigravity~work': 'log',
        'antigravity~personal': 'log',
      })
      expect(upgradedTotals).toHaveLength(1)
      expect(upgradedTotals[0]).toMatchObject({
        agentId: 'antigravity~personal',
        input: 5_000,
        output: 450,
        cacheRead: 1_500,
      })
    } finally {
      db.close()
    }
  })
})
