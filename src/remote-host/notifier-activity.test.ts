import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import { currentPrimitives } from '@shared/remote/primitives'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V2,
  parsePushRequest,
  type DevicePush,
} from '@shared/remote/push'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { DeviceStore } from './devices'
import { DeviceNotifications, parseHostActivity } from './notifications'
import { AWAITING_TOKEN_TTL_MS, Notifier, type PushJob } from './notifier'

const TOKEN = 'a1'.repeat(32)
const START_TOKEN = 'b2'.repeat(32)
const UPDATE_TOKEN = 'c3'.repeat(32)
const UPDATE_TOKEN_2 = 'd4'.repeat(32)

function makeDevice(
  overrides: Partial<DevicePush> = {},
  id = 'phone',
): { id: string; push: DevicePush } {
  return {
    id,
    push: {
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, onlyAway: false },
      ...overrides,
    },
  }
}

const emptySnap: HostActivitySnapshot = {
  running: [],
  error: [],
  ended: [],
  limit: null,
  waitingMeta: {},
}

describe('Notifier Live Activity v2 state machine', () => {
  it('follows waiting > error > running > turn-ended > limit priority with an update token and ends when idle', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      const runningSnap: HostActivitySnapshot = {
        ...emptySnap,
        running: [
          {
            sessionId: 'sub-1',
            agentId: 'codex',
            title: 'Child job',
            turnStartedAt: now - 10_000,
            parentId: 'main-1',
          },
          {
            sessionId: 'main-1',
            agentId: 'claude-code',
            title: 'Build island',
            turnStartedAt: now - 30_000,
            project: 'Sarto',
            plan: { done: 2, total: 5, current: 'Run tests' },
            parentId: null,
          },
        ],
      }

      // 1. Running without an active update token must NOT issue an orphan remote push-to-start.
      notifier.setActivity(runningSnap)
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // 2. Once the foreground app reports an update token, running updates take over smoothly,
      // preferring the top-level session over subagents.
      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 'main-1',
          agentId: 'claude-code',
          title: 'Build island',
          runningCount: 2,
          plan: { done: 2, total: 5, current: 'Run tests' },
        },
      })

      // 3. Higher-priority waiting request overrides running immediately.
      notifier.attention({
        kind: 'permission',
        sessionId: 'main-1',
        title: 'Build island',
        body: 'Wants to run pnpm test',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow', label: 'Allow' } },
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 'main-1': ['req-1'] })
      vi.advanceTimersByTime(20)
      const waitJob = jobs.find(
        (j) => j.type === 'activity' && j.action === 'update' && j.payload?.kind === 'waiting',
      )
      expect(waitJob).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 1,
        payload: {
          kind: 'waiting',
          count: 1,
          sessionId: 'main-1',
          actionKind: 'execute',
          requestId: 'req-1',
        },
      })

      // 4. Waiting clears with no running session, recent error takes over.
      notifier.setWaiting({})
      notifier.setActivity({
        ...emptySnap,
        error: [
          {
            sessionId: 'main-1',
            agentId: 'codex',
            title: 'Sync job',
            body: 'Command exited with code 1',
            exitCode: 1,
            endedAt: now - 5_000,
            project: 'sarto-cloud',
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'error', sessionId: 'main-1', exitCode: 1 },
      })

      // 5. All states clear -> sends end.
      notifier.setActivity(emptySnap)
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tracks multiple simultaneous permission requests per session and falls back cleanly', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.attention({
        kind: 'permission',
        sessionId: 's-multi',
        title: 'Multi ask',
        body: 'Wants to run pnpm lint',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow-1', label: 'Allow' } },
        inFront: false,
        devices: [],
      })
      notifier.attention({
        kind: 'permission',
        sessionId: 's-multi',
        title: 'Multi ask',
        body: 'Wants to edit src/a.ts',
        requestId: 'req-2',
        actions: { allow: { optionId: 'allow-2', label: 'Allow' } },
        diffAdded: 12,
        diffRemoved: 3,
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-multi': ['req-1', 'req-2'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 2,
        payload: { kind: 'waiting', requestId: 'req-2', diffAdded: 12, diffRemoved: 3 },
      })

      // Answering req-2 must fall back to req-1 with its interactive actions intact.
      notifier.setWaiting({ 's-multi': ['req-1'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 1,
        payload: {
          kind: 'waiting',
          requestId: 'req-1',
          actions: { allow: { optionId: 'allow-1', label: 'Allow' } },
        },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prioritizes turn-ended ahead of session-blocking limit and ignores idle limits without paused sessions', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      // Idle limit (no pausedSessions) must never surface on the Live Activity.
      notifier.setActivity({
        ...emptySnap,
        limit: { agentId: 'codex', label: 'weekly', resetsAt: now + 7 * 24 * 60 * 60_000 },
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })

      // When both turn-ended and a session-blocking limit exist, turn-ended wins first (P4 > P5).
      notifier.setActivity({
        ...emptySnap,
        ended: [
          {
            sessionId: 's-done',
            agentId: 'claude-code',
            title: 'Done work',
            body: 'Refactored state machine',
            workedMs: 64_000,
            changedFiles: 3,
            endedAt: now,
          },
        ],
        limit: {
          agentId: 'codex',
          label: '5-hour',
          pausedSessions: 1,
          pausedAt: now,
          resetsAt: now + 2 * 60 * 60_000,
        },
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'turn-ended', sessionId: 's-done', workedMs: 64_000, changedFiles: 3 },
      })

      // After 2 minutes turn-ended expires -> transitions to session-blocking limit.
      vi.advanceTimersByTime(2 * 60_000 + 20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'limit', agentId: 'codex', pausedSessions: 1 },
      })

      // After 30 minutes total from pausedAt, limit auto-ends even though resetsAt is 2h away.
      vi.advanceTimersByTime(28 * 60_000 + 20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses remote activity updates while foregrounded and hands over on background', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      let inForeground = true
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => inForeground,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      notifier.setActivity({
        ...emptySnap,
        running: [
          { sessionId: 's1', agentId: 'claude-code', title: 'Live task', turnStartedAt: now },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // Leaving to background triggers a fresh handover update immediately.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's1' },
      })

      // Token rotation also forces a fresh sync even with identical payload.
      device.push.target!.activity!.update = UPDATE_TOKEN_2
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels in-flight push-to-start if resolved before updateToken arrives and defers end until token arrives', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN },
        },
      })
      const jobs: PushJob[] = []
      const cancelled: { deviceId: string; key: string }[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        cancel: (deviceId, key) => cancelled.push({ deviceId, key }),
        mergeMs: 10,
      })

      notifier.setWaiting({ s1: ['r1'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity')).toMatchObject([{ action: 'start' }])

      // Request answered before the device reports an update token -> cancel start & send withdraw.
      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(cancelled).toEqual([{ deviceId: 'phone', key: 'activity' }])
      expect(jobs.at(-1)).toMatchObject({ type: 'background', event: { kind: 'withdraw' } })

      // Once the device eventually reports an update token, host sends the deferred `end`.
      device.push.target!.activity!.update = UPDATE_TOKEN
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('throttles minor running body/phase churn while flushing urgent transitions immediately', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        runningUpdateMinIntervalMs: 1000,
      })

      const now = Date.now()
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's1',
            agentId: 'claude-code',
            title: 'Refactor',
            turnStartedAt: now,
            body: 'Reading a.ts',
            phase: 'thinking',
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // Minor body change within cooldown is throttled until cooldown expires.
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's1',
            agentId: 'claude-code',
            title: 'Refactor',
            turnStartedAt: now,
            body: 'Reading b.ts',
            phase: 'writing',
          },
        ],
      })
      vi.advanceTimersByTime(200)
      expect(jobs).toHaveLength(1)

      vi.advanceTimersByTime(900)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', body: 'Reading b.ts' },
      })

      // Urgent plan step change flushes immediately without waiting for cooldown.
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's1',
            agentId: 'claude-code',
            title: 'Refactor',
            turnStartedAt: now,
            body: 'Reading b.ts',
            plan: { done: 1, total: 3, current: 'Write tests' },
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('follows the device focused session across running, child subagents, waiting, error, and turn-ended', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      let focused: string[] = ['s-focus']
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        focusedSessions: () => focused,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      // Multiple running sessions: focused session wins over newer top-level session.
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's-other',
            agentId: 'codex',
            title: 'Other newest',
            turnStartedAt: now - 1_000,
            parentId: null,
          },
          {
            sessionId: 's-focus',
            agentId: 'claude-code',
            title: 'Focused work',
            turnStartedAt: now - 60_000,
            parentId: null,
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-focus', runningCount: 2 },
      })

      // If focused session itself is idle, its running child subagent wins ahead of unrelated top-level sessions.
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's-other',
            agentId: 'codex',
            title: 'Other newest',
            turnStartedAt: now - 1_000,
            parentId: null,
          },
          {
            sessionId: 's-child',
            agentId: 'claude-code',
            title: 'Subagent of focus',
            turnStartedAt: now - 30_000,
            parentId: 's-focus',
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-child' },
      })

      // Waiting: focused waiting session beats a more recently waiting unrelated session.
      notifier.attention({
        kind: 'permission',
        sessionId: 's-focus',
        title: 'Focused work',
        body: 'Wants to run pnpm test',
        requestId: 'r-focus',
        inFront: false,
        devices: [],
      })
      notifier.attention({
        kind: 'permission',
        sessionId: 's-other',
        title: 'Other newest',
        body: 'Wants to run ls',
        requestId: 'r-other',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-focus': ['r-focus'], 's-other': ['r-other'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 2,
        payload: { kind: 'waiting', sessionId: 's-focus', requestId: 'r-focus' },
      })

      // Error and turn-ended also prefer the focused session over newer unrelated ones.
      notifier.setWaiting({})
      notifier.setActivity({
        ...emptySnap,
        error: [
          { sessionId: 's-other', agentId: 'codex', title: 'Other err', endedAt: now },
          {
            sessionId: 's-focus',
            agentId: 'claude-code',
            title: 'Focus err',
            endedAt: now - 5_000,
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'error', sessionId: 's-focus' },
      })

      notifier.setActivity({
        ...emptySnap,
        ended: [
          { sessionId: 's-other', agentId: 'codex', title: 'Other done', endedAt: now },
          {
            sessionId: 's-focus',
            agentId: 'claude-code',
            title: 'Focus done',
            endedAt: now - 5_000,
          },
        ],
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'turn-ended', sessionId: 's-focus' },
      })

      // Clearing focus reverts to newest session.
      focused = []
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'turn-ended', sessionId: 's-other' },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps an existing phone-started Live Activity updating when onlyAway is on, while blocking remote push-to-start', () => {
    vi.useFakeTimers()
    try {
      const withToken = makeDevice(
        { choices: { ...DEFAULT_CHOICES, onlyAway: true } },
        'phone-with-token',
      )
      const withoutToken = makeDevice(
        {
          target: {
            apns: { token: TOKEN, environment: 'sandbox' },
            activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
          },
          choices: { ...DEFAULT_CHOICES, onlyAway: true },
        },
        'phone-start-only',
      )
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [withToken, withoutToken],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.setPresent(true)
      notifier.setWaiting({ s1: ['r1'] })
      vi.advanceTimersByTime(20)
      // Phone with active update token receives update; start-only phone is held back while present.
      expect(jobs.filter((j) => j.deviceId === 'phone-with-token')).toMatchObject([
        { type: 'activity', action: 'update', payload: { kind: 'waiting', count: 1 } },
      ])
      expect(jobs.filter((j) => j.deviceId === 'phone-start-only')).toEqual([])
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('expires awaitingToken after AWAITING_TOKEN_TTL_MS so later approvals can push-to-start again', () => {
    vi.useFakeTimers()
    try {
      let now = 1_000_000
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        now: () => now,
      })

      const advance = (ms: number) => {
        now += ms
        vi.advanceTimersByTime(ms)
      }

      notifier.setWaiting({ s1: ['r1'] })
      advance(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(1)

      // Within TTL, another waiting request does not burst a duplicate push-to-start.
      advance(AWAITING_TOKEN_TTL_MS - 1_000)
      notifier.setWaiting({ s1: ['r1'], s2: ['r2'] })
      advance(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(1)

      // Once AWAITING_TOKEN_TTL_MS elapses without an update token, awaitingToken clears and
      // a subsequent approval issues a fresh push-to-start.
      advance(1_000)
      notifier.setWaiting({ s1: ['r1'], s2: ['r2'], s3: ['r3'] })
      advance(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(2)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not swallow a new startable approval after pendingEnd withdrew an orphan start', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.setWaiting({ s1: ['r1'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(1)

      // Request clears before update token arrives -> sends withdraw & marks pendingEnd.
      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'background',
        subject: 'activity',
        event: { kind: 'withdraw' },
      })

      // A new waiting approval arrives before any update token -> must issue a fresh start
      // instead of silently flipping pendingEnd back to false and swallowing the request.
      notifier.setWaiting({ s2: ['r2'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(2)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'start',
        sessionId: 's2',
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears stale awaitingToken when entering foreground or when activity tokens are removed', () => {
    vi.useFakeTimers()
    try {
      let inForeground = false
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => inForeground,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.setWaiting({ s1: ['r1'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(1)

      // Entering foreground clears stale remote awaitingToken state; backgrounding again can
      // push-to-start immediately without waiting for TTL.
      inForeground = true
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(2)

      // Removing target/tokens deletes activity state instead of writing back pendingEnd/awaitingToken.
      device.push.target = null
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'background')).toEqual([])

      device.push.target = {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity' && j.action === 'start')).toHaveLength(3)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not infinitely renew a plan limit when pausedAt is omitted', () => {
    vi.useFakeTimers()
    try {
      let now = 1_000_000
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        now: () => now,
      })
      const advance = (ms: number) => {
        now += ms
        vi.advanceTimersByTime(ms)
      }

      const limitSnap: HostActivitySnapshot = {
        ...emptySnap,
        limit: {
          agentId: 'codex',
          label: '5-hour',
          pausedSessions: 1,
          resetsAt: now + 3 * 60 * 60_000,
        },
      }
      notifier.setActivity(limitSnap)
      advance(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'limit', agentId: 'codex', pausedSessions: 1, pausedAt: 1_000_000 },
      })

      // Repeating snapshots without pausedAt after 15 minutes must keep the first-observed
      // timestamp rather than extending the 30-minute window.
      advance(15 * 60_000)
      notifier.setActivity({ ...limitSnap, limit: { ...limitSnap.limit! } })
      advance(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'limit', pausedAt: 1_000_000 },
      })

      // At 30 minutes from first observation, the limit expires and ends the Live Activity.
      advance(15 * 60_000 + 20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not stall throttled minor running updates if the system clock steps backward', () => {
    vi.useFakeTimers()
    try {
      let now = 2_000_000
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        runningUpdateMinIntervalMs: 20_000,
        now: () => now,
      })

      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's1',
            agentId: 'claude-code',
            title: 'Task',
            turnStartedAt: now,
            body: 'Step 1',
          },
        ],
      })
      now += 20
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // Clock steps backward by 10 minutes: elapsed is negative, so update must flush promptly.
      now -= 600_000
      notifier.setActivity({
        ...emptySnap,
        running: [
          {
            sessionId: 's1',
            agentId: 'claude-code',
            title: 'Task',
            turnStartedAt: now,
            body: 'Step 2',
          },
        ],
      })
      now += 20
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', body: 'Step 2' },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('parseHostActivity validation', () => {
  it('rejects non-finite numbers, unsafe integers, invalid parentId, and bounds waitingMeta', () => {
    const hugeWaitingMeta = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `s-${i}`,
        { agentId: 'codex', title: `Wait ${i}`, since: i === 0 ? Number.NaN : 1000 + i },
      ]),
    )
    const parsed = parseHostActivity({
      running: [
        {
          sessionId: 'bad-ts',
          agentId: 'codex',
          title: 'NaN ts',
          turnStartedAt: Number.NaN,
        },
        {
          sessionId: 'bad-neg',
          agentId: 'codex',
          title: 'Neg ts',
          turnStartedAt: -1,
        },
        {
          sessionId: 'good-run',
          agentId: 'claude-code',
          title: 'Good',
          turnStartedAt: 1000,
          parentId: 'x'.repeat(201),
          plan: { done: 1.5, total: 3 },
        },
        {
          sessionId: 'good-plan',
          agentId: 'claude-code',
          title: 'Good plan',
          turnStartedAt: 2000,
          parentId: 'parent-1',
          plan: { done: 2, total: 5, current: 'Build' },
        },
      ],
      error: [
        { sessionId: 'bad-err', agentId: 'codex', title: 'Inf', endedAt: Number.POSITIVE_INFINITY },
        {
          sessionId: 'ok-err',
          agentId: 'codex',
          title: 'Err',
          endedAt: 5000,
          exitCode: 1.5,
          changedFiles: Number.MAX_SAFE_INTEGER + 10,
        },
      ],
      ended: [
        { sessionId: 'ok-end', agentId: 'codex', title: 'Done', endedAt: 6000, changedFiles: 2 },
      ],
      limit: {
        agentId: 'codex',
        label: '5-hour',
        resetsAt: Number.POSITIVE_INFINITY,
        pausedSessions: 1.5,
        pausedAt: Number.NaN,
      },
      waitingMeta: hugeWaitingMeta,
    })

    expect(parsed).not.toBeNull()
    expect(parsed!.running).toEqual([
      { sessionId: 'good-run', agentId: 'claude-code', title: 'Good', turnStartedAt: 1000 },
      {
        sessionId: 'good-plan',
        agentId: 'claude-code',
        title: 'Good plan',
        turnStartedAt: 2000,
        parentId: 'parent-1',
        plan: { done: 2, total: 5, current: 'Build' },
      },
    ])
    expect(parsed!.error).toEqual([
      { sessionId: 'ok-err', agentId: 'codex', title: 'Err', endedAt: 5000 },
    ])
    expect(parsed!.ended).toEqual([
      { sessionId: 'ok-end', agentId: 'codex', title: 'Done', endedAt: 6000, changedFiles: 2 },
    ])
    expect(parsed!.limit).toEqual({ agentId: 'codex', label: '5-hour' })
    // Capped at 100 scanned entries, and entry 0 (`since: NaN`) was dropped -> 99 valid entries.
    expect(Object.keys(parsed!.waitingMeta)).toHaveLength(99)
    expect(parsed!.waitingMeta['s-0']).toBeUndefined()
  })
})

describe('DeviceNotifications Live Activity edge cases', () => {
  it('clears stale awaitingToken on notifications.set without update token and keeps update token when signed out', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sarto-notify-'))
    try {
      const devices = await DeviceStore.load(dir, () => {})
      const deviceKey = await currentPrimitives().generateKeyPair(false)
      const phone = (await devices.add({
        publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
        name: 'Phone',
        kind: 'ios',
        platform: 'ios',
        model: 'iPhone',
      }))!
      const relayKey = await importRelayKey(await newRelaySeed())
      const hostId = await relayHostId(relayKey.publicKey)
      let accessToken: string | null = 'access-token'
      const requests: string[] = []
      const notifications = new DeviceNotifications({
        devices,
        key: relayKey,
        hostId,
        url: 'https://push.example.test',
        hostName: () => 'Studio',
        token: () => accessToken,
        showing: () => false,
        foreground: () => false,
        log: () => {},
        mergeMs: 5,
        fetch: async (_input, init) => {
          requests.push(String(init?.body ?? ''))
          return Response.json({ ok: true }, { status: 200 })
        },
      })

      // 1. Register start-only token and trigger push-to-start -> awaitingToken is active.
      await notifications.update(phone.id, {
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
        choices: { onlyAway: false },
      })
      notifications.setWaiting({ s1: ['r1'] })
      await expect.poll(() => requests.length).toBe(1)
      expect(parsePushRequest(requests[0]!)?.push).toMatchObject({
        type: 'liveactivity',
        event: 'start',
      })

      // 2. Client reports notifications.set with target lacking update token -> clears stale
      // awaitingToken so waiting state can push-to-start again immediately.
      await notifications.update(phone.id, {
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      await expect.poll(() => requests.length).toBe(2)
      expect(parsePushRequest(requests[1]!)?.push).toMatchObject({
        type: 'liveactivity',
        event: 'start',
      })

      // 3. Register an update token, then sign out before ending: update token must NOT be
      // prematurely dropped while signed out so signing back in can still send `end`.
      await notifications.update(phone.id, {
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      notifications.setWaiting({ s1: ['r1'], s2: ['r2'] })
      await expect.poll(() => requests.length).toBe(3)
      expect(parsePushRequest(requests[2]!)?.push).toMatchObject({
        type: 'liveactivity',
        event: 'update',
      })
      accessToken = null
      notifications.setWaiting({})
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(requests).toHaveLength(3)
      expect(devices.push(phone.id)?.target?.activity?.update).toBe(UPDATE_TOKEN)

      // Once signed back in, ending triggers and drops the spent update token.
      accessToken = 'access-token-2'
      notifications.deviceChanged()
      await expect.poll(() => requests.length).toBe(4)
      expect(parsePushRequest(requests[3]!)?.push).toMatchObject({
        type: 'liveactivity',
        event: 'end',
      })
      await expect.poll(() => devices.push(phone.id)?.target?.activity?.update).toBeUndefined()

      notifications.stop()
      await devices.flush()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
