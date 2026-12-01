// A host's notifications to its devices: what each device set over the channel, kept with it in
// the device file, what the agent host reports through the host's parent, and the notifier and the
// sender between them. Only a host with its Ed25519 key has them, since every push is signed.

import type {
  HostActivityLimit,
  HostActivityRecent,
  HostActivityRunning,
  HostActivitySnapshot,
  HostActivityWaitingMeta,
} from '@shared/host-control'
import { addLogSecret } from '@shared/log/process-log'
import {
  DEFAULT_CHOICES,
  encodeSealed,
  type DevicePush,
  type LiveQuickOption,
  type LiveQuickOptions,
  type LiveQuickOptionStyle,
  type NotificationsState,
  type NotificationsUpdate,
  type PushActions,
} from '@shared/remote/push'
import type { RelayKey } from '@shared/remote/relay'
import type { AgentId } from '@shared/thread'
import type { LogFn } from '../agent-host/storage'
import type { DeviceStore } from './devices'
import { Notifier, type Attention, type AttentionKind, type NotifierDevice } from './notifier'
import { PushSender, type PushSenderOptions, type PushTokenKind } from './push-sender'

export interface DeviceNotificationsOptions {
  devices: DeviceStore
  key: RelayKey
  hostId: string
  /** The push gateway's origin. */
  url: string
  hostName(): string
  token(): string | null
  /** Whether the device shows the session in front now. */
  showing(deviceId: string, sessionId: string): boolean
  /** Whether the device is connected and in the foreground now. */
  foreground?(deviceId: string): boolean
  /** Sessions the device last showed in front (retained while backgrounded) for Live Activity focus. */
  focusedSessions?(deviceId: string): readonly string[]
  log: LogFn
  fetch?: typeof fetch
  mergeMs?: number
  retry?: PushSenderOptions['retry']
}

const KINDS: readonly string[] = [
  'permission',
  'turn-ended',
  'error',
  'routine-ended',
  'routine-paused',
  'plan-limit',
] satisfies AttentionKind[]

const MAX_TEXT = 4000
const MAX_FRONT_DEVICES = 1000
const MAX_WAITING_META = 100

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function parseAnswer(value: unknown): { optionId: string; label: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const { optionId, name } = value as Record<string, unknown>
  return isId(optionId) && typeof name === 'string' && name.length > 0 && name.length <= 200
    ? { optionId, label: name }
    : null
}

const ACTION_KINDS = new Set(['execute', 'edit', 'review', 'question'])
const OPTION_STYLES = new Set<LiveQuickOptionStyle>(['normal', 'recommended', 'allow', 'deny'])

/** Validates cross-process Live Activity quick options, capping at 3 items and bounded strings. */
function parseQuickOptions(value: unknown): LiveQuickOptions | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.target !== 'question' && raw.target !== 'permission') return null
  const rawItems = Array.isArray(raw.items) ? raw.items : []
  const items: LiveQuickOption[] = []
  for (const entry of rawItems.slice(0, 3)) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Record<string, unknown>
    if (!isId(item.id) || typeof item.label !== 'string') continue
    const label = item.label.trim().slice(0, 80)
    if (!label) continue
    const style =
      typeof item.style === 'string' && OPTION_STYLES.has(item.style as LiveQuickOptionStyle)
        ? (item.style as LiveQuickOptionStyle)
        : 'normal'
    items.push({ id: item.id, label, style })
  }
  const total =
    typeof raw.total === 'number' && Number.isInteger(raw.total) && raw.total >= items.length
      ? raw.total
      : items.length
  const questionCount =
    typeof raw.questionCount === 'number' &&
    Number.isInteger(raw.questionCount) &&
    raw.questionCount >= 1
      ? raw.questionCount
      : 1
  const multiSelect = raw.multiSelect === true
  if (items.length === 0 && total === 0 && questionCount <= 1) return null
  return { target: raw.target, total, questionCount, multiSelect, items }
}

/**
 * An attention message from the host's parent, as the remote host reads it; null when it is not
 * one. The parent passes on the agent host's, so it is checked like any message across processes.
 */
export function parseAttention(value: unknown): Attention | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, sessionId, agentId, changedFiles, level, key, title, body, request, front } =
    value as Record<string, unknown>
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null
  if (typeof title !== 'string' || typeof body !== 'string') return null
  if (title.length > MAX_TEXT || body.length > MAX_TEXT) return null
  const attention: Attention = {
    kind: kind as AttentionKind,
    title,
    body,
    inFront: false,
    devices: [],
  }
  if (kind === 'routine-paused' || kind === 'plan-limit') {
    if (!isId(agentId)) return null
    attention.agentId = agentId
    if (kind === 'plan-limit') {
      if (isId(key)) attention.limitKey = key
      if (level === 'near') attention.limitLevel = 'warning'
      else if (level === 'reached' || level === 'reset') attention.limitLevel = level
    }
  } else {
    if (!isId(sessionId)) return null
    attention.sessionId = sessionId
    if (isId(agentId)) attention.agentId = agentId
    if (
      typeof changedFiles === 'number' &&
      Number.isInteger(changedFiles) &&
      changedFiles > 0 &&
      changedFiles <= 10_000
    ) {
      attention.changedFiles = changedFiles
    }
  }
  if (kind === 'permission' && typeof request === 'object' && request !== null) {
    const { id, allow, deny, actionKind, quickOptions, diffAdded, diffRemoved } = request as Record<
      string,
      unknown
    >
    if (isId(id)) {
      attention.requestId = id
      const allowed = parseAnswer(allow)
      if (allowed) {
        const denied = parseAnswer(deny)
        const actions: PushActions = { allow: allowed, ...(denied ? { deny: denied } : {}) }
        attention.actions = actions
      }
      if (typeof actionKind === 'string' && ACTION_KINDS.has(actionKind)) {
        attention.actionKind = actionKind as 'execute' | 'edit' | 'review' | 'question'
      }
      const parsedQuick = parseQuickOptions(quickOptions)
      if (parsedQuick) attention.quickOptions = parsedQuick
      if (typeof diffAdded === 'number' && Number.isInteger(diffAdded) && diffAdded >= 0) {
        attention.diffAdded = diffAdded
      }
      if (typeof diffRemoved === 'number' && Number.isInteger(diffRemoved) && diffRemoved >= 0) {
        attention.diffRemoved = diffRemoved
      }
    }
  }
  if (typeof front === 'object' && front !== null) {
    const { any, devices } = front as Record<string, unknown>
    attention.inFront = any === true
    if (Array.isArray(devices)) {
      attention.devices = devices.slice(0, MAX_FRONT_DEVICES).filter(isId)
    }
  }
  return attention
}

/** What waits for an answer by session, as the parent passes it on; null when it is not that. */
export function parseWaiting(value: unknown): Record<string, string[]> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const waiting: Record<string, string[]> = {}
  for (const [sessionId, ids] of Object.entries(value)) {
    if (!isId(sessionId) || !Array.isArray(ids) || !ids.every(isId)) return null
    waiting[sessionId] = ids
  }
  return waiting
}

/** Validates and parses a host Live Activity snapshot forwarded from the parent process. */
export function parseHostActivity(value: unknown): HostActivitySnapshot | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.running) || !Array.isArray(raw.error) || !Array.isArray(raw.ended)) {
    return null
  }
  const running: HostActivityRunning[] = []
  for (const item of raw.running.slice(0, 50)) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    if (
      !isId(r.sessionId) ||
      !isId(r.agentId) ||
      typeof r.title !== 'string' ||
      !isNonNegativeFinite(r.turnStartedAt)
    ) {
      continue
    }
    const planRaw =
      typeof r.plan === 'object' && r.plan !== null ? (r.plan as Record<string, unknown>) : null
    const plan =
      planRaw && isNonNegativeInt(planRaw.done) && isPositiveInt(planRaw.total)
        ? {
            done: planRaw.done,
            total: planRaw.total,
            ...(typeof planRaw.current === 'string' && planRaw.current
              ? { current: planRaw.current.slice(0, 200) }
              : {}),
            ...(typeof planRaw.lastCompleted === 'string' && planRaw.lastCompleted
              ? { lastCompleted: planRaw.lastCompleted.slice(0, 200) }
              : {}),
          }
        : undefined
    running.push({
      sessionId: r.sessionId,
      agentId: r.agentId as AgentId,
      title: r.title.slice(0, 200),
      turnStartedAt: r.turnStartedAt,
      ...(typeof r.project === 'string' && r.project ? { project: r.project.slice(0, 120) } : {}),
      ...(typeof r.body === 'string' && r.body ? { body: r.body.slice(0, 300) } : {}),
      ...(typeof r.phase === 'string' && r.phase ? { phase: r.phase.slice(0, 40) } : {}),
      ...(typeof r.activityKind === 'string' && r.activityKind
        ? { activityKind: r.activityKind.slice(0, 40) }
        : {}),
      ...(plan ? { plan } : {}),
      ...(r.parentId === null
        ? { parentId: null }
        : isId(r.parentId)
          ? { parentId: r.parentId }
          : {}),
    })
  }
  const parseRecent = (arr: unknown[]): HostActivityRecent[] => {
    const out: HostActivityRecent[] = []
    for (const item of arr.slice(0, 10)) {
      if (typeof item !== 'object' || item === null) continue
      const r = item as Record<string, unknown>
      if (
        !isId(r.sessionId) ||
        !isId(r.agentId) ||
        typeof r.title !== 'string' ||
        !isNonNegativeFinite(r.endedAt)
      ) {
        continue
      }
      out.push({
        sessionId: r.sessionId,
        agentId: r.agentId as AgentId,
        title: r.title.slice(0, 200),
        endedAt: r.endedAt,
        ...(typeof r.body === 'string' && r.body ? { body: r.body.slice(0, 300) } : {}),
        ...(typeof r.project === 'string' && r.project ? { project: r.project.slice(0, 120) } : {}),
        ...(isNonNegativeFinite(r.workedMs) ? { workedMs: r.workedMs } : {}),
        ...(isPositiveInt(r.changedFiles) ? { changedFiles: r.changedFiles } : {}),
        ...(typeof r.exitCode === 'number' && Number.isSafeInteger(r.exitCode)
          ? { exitCode: r.exitCode }
          : {}),
      })
    }
    return out
  }
  let limit: HostActivityLimit | null = null
  if (typeof raw.limit === 'object' && raw.limit !== null) {
    const l = raw.limit as Record<string, unknown>
    if (isId(l.agentId) && typeof l.label === 'string' && l.label) {
      limit = {
        agentId: l.agentId as AgentId,
        label: l.label.slice(0, 60),
        ...(typeof l.planLabel === 'string' && l.planLabel
          ? { planLabel: l.planLabel.slice(0, 80) }
          : {}),
        ...(isNonNegativeFinite(l.resetsAt) ? { resetsAt: l.resetsAt } : {}),
        ...(isPositiveInt(l.pausedSessions) ? { pausedSessions: l.pausedSessions } : {}),
        ...(isNonNegativeFinite(l.pausedAt) ? { pausedAt: l.pausedAt } : {}),
      }
    }
  }
  const waitingMeta: Record<string, HostActivityWaitingMeta> = {}
  if (
    typeof raw.waitingMeta === 'object' &&
    raw.waitingMeta !== null &&
    !Array.isArray(raw.waitingMeta)
  ) {
    for (const [sid, val] of Object.entries(raw.waitingMeta as Record<string, unknown>).slice(
      0,
      MAX_WAITING_META,
    )) {
      if (!isId(sid) || typeof val !== 'object' || val === null) continue
      const m = val as Record<string, unknown>
      if (!isId(m.agentId) || typeof m.title !== 'string' || !isNonNegativeFinite(m.since)) continue
      waitingMeta[sid] = {
        agentId: m.agentId as AgentId,
        title: m.title.slice(0, 200),
        since: m.since,
        ...(typeof m.project === 'string' && m.project ? { project: m.project.slice(0, 120) } : {}),
      }
    }
  }
  return {
    running,
    error: parseRecent(raw.error),
    ended: parseRecent(raw.ended),
    limit,
    waitingMeta,
  }
}

export class DeviceNotifications {
  private readonly notifier: Notifier
  private readonly sender: PushSender
  private readonly publicKey: string

  constructor(private readonly options: DeviceNotificationsOptions) {
    const { devices } = options
    this.publicKey = encodeSealed(options.key.publicKey)
    this.sender = new PushSender({
      url: options.url,
      key: options.key,
      hostId: options.hostId,
      hostName: options.hostName,
      token: options.token,
      device: (id) => {
        const device = devices.get(id)
        const push = devices.push(id)
        return device && push ? { publicKey: device.publicKey, push } : null
      },
      unregistered: (deviceId, token, value) => void this.unregistered(deviceId, token, value),
      shouldSend: (job) => this.notifier.isJobValid(job),
      activityStartNotSent: (job) => this.notifier.activityStartNotSent(job),
      log: options.log,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
    })
    this.notifier = new Notifier({
      devices: () =>
        devices.list().flatMap((device): NotifierDevice[] => {
          const push = devices.push(device.id)
          return push ? [{ id: device.id, push }] : []
        }),
      showing: options.showing,
      ...(options.foreground ? { foreground: options.foreground } : {}),
      ...(options.focusedSessions ? { focusedSessions: options.focusedSessions } : {}),
      send: (job) => {
        const spentUpdateToken =
          job.type === 'activity' && job.action === 'end'
            ? devices.push(job.deviceId)?.target?.activity?.update
            : undefined
        const queued = this.sender.send(job)
        // An ended activity's token is spent only when the end push is actually queued; if skipped
        // (e.g. while signed out), retain the token so a later sign-in can still end the activity.
        if (queued && spentUpdateToken) {
          void this.dropActivityToken(job.deviceId, spentUpdateToken)
        }
      },
      cancel: (deviceId, key) => this.sender.cancel(deviceId, key),
      ...(options.mergeMs === undefined ? {} : { mergeMs: options.mergeMs }),
    })
  }

  /** What `notifications.get` answers the device. */
  state(deviceId: string): NotificationsState {
    const push = this.options.devices.push(deviceId)
    const target = push?.target
    return {
      choices: push?.choices ?? DEFAULT_CHOICES,
      target: {
        apns: Boolean(target),
        activityStart: Boolean(target?.activity?.start),
        activityUpdate: Boolean(target?.activity?.update),
        ...(target?.activity?.version === undefined
          ? {}
          : { activityVersion: target.activity.version }),
        activityKey: Boolean(target?.activity?.key),
      },
      signedIn: this.options.token() !== null,
      host: { id: this.options.hostId, key: this.publicKey },
    }
  }

  /** `notifications.set`: the device's new target or choices, kept with it; null when it is gone. */
  async update(deviceId: string, update: NotificationsUpdate): Promise<NotificationsState | null> {
    const { devices } = this.options
    const before = devices.push(deviceId)
    const target = update.target === undefined ? (before?.target ?? null) : update.target
    for (const token of [target?.apns.token, target?.activity?.start, target?.activity?.update]) {
      if (token) addLogSecret(token)
    }
    const next: DevicePush = {
      target,
      choices: { ...(before?.choices ?? DEFAULT_CHOICES), ...update.choices },
    }
    if (!(await devices.setPush(deviceId, next))) return null
    if (update.target !== undefined && !next.target?.activity?.update) {
      this.notifier.clearAwaitingToken(deviceId)
    }
    this.notifier.deviceChanged()
    return this.state(deviceId)
  }

  attention(attention: Attention): void {
    this.notifier.attention(attention)
  }

  setWaiting(sessions: Record<string, string[]>): void {
    this.notifier.setWaiting(sessions)
  }

  setActivity(activity: HostActivitySnapshot): void {
    this.notifier.setActivity(activity)
  }

  seen(sessionId: string): void {
    this.notifier.seen(sessionId)
  }

  setPresent(present: boolean): void {
    this.notifier.setPresent(present)
  }

  /** Re-evaluates device Live Activities when a device's foreground or connection state changes. */
  deviceChanged(): void {
    this.notifier.deviceChanged()
  }

  setUrl(url: string): void {
    this.sender.setUrl(url)
  }

  /** A device was removed, and its notifications with it. */
  forget(deviceId: string): void {
    this.notifier.forget(deviceId)
  }

  stop(): void {
    this.notifier.stop()
    this.sender.stop()
  }

  private async unregistered(
    deviceId: string,
    token: PushTokenKind,
    tokenValue?: string,
  ): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    if (!push?.target) return
    // Ignore stale 410s from an older token that has already been replaced.
    if (token === 'device' && tokenValue && push.target.apns.token !== tokenValue) return
    if (token === 'activity-start' && tokenValue && push.target.activity?.start !== tokenValue) {
      return
    }
    if (token === 'activity-update' && tokenValue && push.target.activity?.update !== tokenValue) {
      return
    }
    // A dead device token ends every push to it; a dead activity token only that activity's.
    const target =
      token === 'device'
        ? null
        : withoutEmptyActivity({
            ...push.target,
            activity: {
              ...push.target.activity,
              ...(token === 'activity-start' ? { start: undefined } : { update: undefined }),
            },
          })
    await devices.setPush(deviceId, { ...push, target })
    this.notifier.deviceChanged()
  }

  private async dropActivityToken(deviceId: string, spentToken?: string): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const current = push?.target?.activity?.update
    if (!push?.target || !current || (spentToken && current !== spentToken)) return
    const target = withoutEmptyActivity({
      ...push.target,
      activity: { ...push.target.activity, update: undefined },
    })
    await devices.setPush(deviceId, { ...push, target })
  }
}

/** A target without the Live Activity tokens that are gone, preserving capability metadata. */
function withoutEmptyActivity(target: NonNullable<DevicePush['target']>): DevicePush['target'] {
  const start = target.activity?.start
  const update = target.activity?.update
  const version = target.activity?.version
  const key = target.activity?.key
  const { apns } = target
  if (!start && !update && version === undefined && key === undefined) return { apns }
  return {
    apns,
    activity: {
      ...(start ? { start } : {}),
      ...(update ? { update } : {}),
      ...(version === undefined ? {} : { version }),
      ...(key === undefined ? {} : { key }),
    },
  }
}
