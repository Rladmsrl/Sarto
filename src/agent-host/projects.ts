// Recent project folders, kept in state/projects.json.

import { realpath as fsRealpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  PINNED_NO_PROJECT_KEY,
  type NoProject,
  type PinnedSessionSortMode,
  type Project,
  type ProjectDefaultModel,
  type SessionSortMode,
} from '@shared/agent-host'
import { DEFAULT_WORKTREE_SETTINGS, type ProjectWorktreeSettings } from '@shared/git'
import type { Platform } from '@shared/platform'
import { invalidParams, notFound } from './errors'
import { t } from './i18n'
import { canonicalizePath, folderName, isAbsolutePath, pathKey } from './paths'
import type { JsonFile, ProjectRecord, ProjectsFile } from './storage'

export interface ProjectsDeps {
  file: JsonFile<ProjectsFile>
  platform: Platform
  now?: () => number
  realpath?: (value: string) => Promise<string>
  isDirectory?: (value: string) => Promise<boolean>
}

async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

export class Projects {
  private records: ProjectRecord[] = []
  private noProjectPinnedAt: number | undefined
  private noProjectSessionSort: SessionSortMode | undefined
  private noProjectSessionOrder: string[] | undefined
  private pinnedSessionSort: PinnedSessionSortMode | undefined
  private pinnedSessionOrder: string[] | undefined
  private pinnedProjectOrder: string[] | undefined
  private missing = new Map<string, boolean>()
  private listeners = new Set<(projects: Project[], noProject: NoProject) => void>()
  private readonly now: () => number
  private readonly realpath: (value: string) => Promise<string>
  private readonly isDirectory: (value: string) => Promise<boolean>

  constructor(private readonly deps: ProjectsDeps) {
    this.now = deps.now ?? Date.now
    this.realpath = deps.realpath ?? ((value) => fsRealpath(value))
    this.isDirectory = deps.isDirectory ?? isDirectory
  }

  async load(): Promise<void> {
    const file = await this.deps.file.load()
    this.records = file.projects
    this.noProjectPinnedAt = file.noProjectPinnedAt
    this.noProjectSessionSort = file.noProjectSessionSort
    this.noProjectSessionOrder = file.noProjectSessionOrder
      ? [...file.noProjectSessionOrder]
      : undefined
    this.pinnedSessionSort = file.pinnedSessionSort
    this.pinnedSessionOrder = file.pinnedSessionOrder ? [...file.pinnedSessionOrder] : undefined
    const loadedPinnedOrder = this.normalizePinnedProjectOrder(file.pinnedProjectOrder ?? [])
    this.pinnedProjectOrder = loadedPinnedOrder.length > 0 ? loadedPinnedOrder : undefined
    await this.refreshMissing(false)
  }

  private key(value: string): string {
    return pathKey(value, this.deps.platform)
  }

  list(): Project[] {
    return this.ordered().map((record) => ({
      path: record.path,
      name: record.name,
      missing: this.missing.get(this.key(record.path)) ?? false,
      lastOpenedAt: record.lastOpenedAt,
      pinnedAt: record.pinnedAt ?? null,
      order: record.order ?? null,
      sessionSort: record.sessionSort ?? 'activity',
      ...(record.sessionOrder && record.sessionOrder.length > 0
        ? { sessionOrder: [...record.sessionOrder] }
        : {}),
      defaultModel: record.defaultModel ? { ...record.defaultModel } : null,
    }))
  }

  /** The user's order once they moved a project, the latest opened first until then. */
  private ordered(): ProjectRecord[] {
    if (!this.records.some((record) => record.order !== undefined)) {
      return [...this.records].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    }
    // A record without a place, such as one an older version added, goes after the others.
    return [...this.records].sort(
      (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.addedAt - b.addedAt,
    )
  }

  /** The No project group, which holds the sessions started without a project. */
  noProject(): NoProject {
    return {
      pinnedAt: this.noProjectPinnedAt ?? null,
      sessionSort: this.noProjectSessionSort ?? 'activity',
      ...(this.noProjectSessionOrder && this.noProjectSessionOrder.length > 0
        ? { sessionOrder: [...this.noProjectSessionOrder] }
        : {}),
      pinnedSessionSort: this.pinnedSessionSort ?? 'pin',
      ...(this.pinnedSessionOrder && this.pinnedSessionOrder.length > 0
        ? { pinnedSessionOrder: [...this.pinnedSessionOrder] }
        : {}),
      pinnedProjectOrder:
        this.pinnedProjectOrder && this.pinnedProjectOrder.length > 0
          ? [...this.pinnedProjectOrder]
          : null,
    }
  }

  paths(): string[] {
    return this.records.map((record) => record.path)
  }

  find(value: string): ProjectRecord | undefined {
    const key = this.key(value)
    return this.records.find((record) => this.key(record.path) === key)
  }

  /**
   * The canonical path of an existing folder, for any request that names one. Rejects
   * relative paths, missing paths and files with `invalid_params`.
   */
  async resolveDirectory(value: string): Promise<string> {
    if (!isAbsolutePath(value, this.deps.platform)) {
      throw invalidParams(t('project.notAbsolute'))
    }
    let canonical: string
    try {
      canonical = await canonicalizePath(value, this.deps.platform, this.realpath)
    } catch {
      throw invalidParams(t('project.notExist', { path: value }))
    }
    if (!(await this.isDirectory(canonical)))
      throw invalidParams(t('project.notFolder', { path: value }))
    return canonical
  }

  /** Adds a folder, or marks an existing project as opened now. */
  async add(value: string): Promise<Project> {
    const canonical = await this.resolveDirectory(value)
    const existing = this.find(canonical)
    if (existing) {
      existing.lastOpenedAt = this.now()
      this.missing.set(this.key(existing.path), false)
    } else {
      const now = this.now()
      const places = this.records.flatMap((record) => record.order ?? [])
      this.records.push({
        path: canonical,
        name: folderName(canonical, this.deps.platform),
        addedAt: now,
        lastOpenedAt: now,
        // Once the user has an order, a new project goes to its end.
        ...(places.length > 0 ? { order: Math.max(...places) + 1 } : {}),
      })
      this.missing.set(this.key(canonical), false)
    }
    this.changed()
    return this.list().find((project) => this.key(project.path) === this.key(canonical))!
  }

  /** The stored project for a path that may no longer exist, matched without realpath. */
  match(value: string): ProjectRecord {
    if (!isAbsolutePath(value, this.deps.platform)) {
      throw invalidParams('path must be an absolute path')
    }
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const record = this.find(api.resolve(value))
    if (!record) throw notFound(t('project.noProject', { path: value }))
    return record
  }

  /** How the project names and prepares its sessions' worktrees, with the defaults filled in. */
  worktreeSettings(value: string): ProjectWorktreeSettings {
    const stored = this.find(value)?.worktree ?? {}
    return { ...DEFAULT_WORKTREE_SETTINGS, ...stored, copy: [...(stored.copy ?? [])] }
  }

  /** Stores only what differs from the defaults; a project that is not listed is refused. */
  setWorktreeSettings(value: string, settings: ProjectWorktreeSettings): void {
    const record = this.find(value)
    if (!record) throw notFound(t('project.noProject', { path: value }))
    const differs: Partial<ProjectWorktreeSettings> = {}
    for (const key of Object.keys(DEFAULT_WORKTREE_SETTINGS) as (keyof ProjectWorktreeSettings)[]) {
      if (JSON.stringify(settings[key]) !== JSON.stringify(DEFAULT_WORKTREE_SETTINGS[key])) {
        Object.assign(differs, { [key]: settings[key] })
      }
    }
    if (Object.keys(differs).length > 0) record.worktree = differs
    else delete record.worktree
    this.changed()
  }

  remove(record: ProjectRecord): void {
    this.records = this.records.filter((item) => item !== record)
    this.removePinnedProjectOrderEntry(record.path)
    this.missing.delete(this.key(record.path))
    this.changed()
  }

  touch(record: ProjectRecord): void {
    record.lastOpenedAt = this.now()
    this.changed()
  }

  pin(record: ProjectRecord, pinned: boolean): void {
    if (pinned === (record.pinnedAt !== undefined)) return
    if (pinned) {
      record.pinnedAt = this.now()
      this.appendPinnedProjectOrderEntry(record.path)
    } else {
      delete record.pinnedAt
      this.removePinnedProjectOrderEntry(record.path)
    }
    this.changed()
  }

  /** Puts a project just before `before`, or last with null; every project then has a place. */
  move(record: ProjectRecord, before: ProjectRecord | null): void {
    if (before === record) throw invalidParams(t('project.moveBeforeItself'))
    const ordered = this.ordered().filter((item) => item !== record)
    ordered.splice(before ? ordered.indexOf(before) : ordered.length, 0, record)
    for (const [index, item] of ordered.entries()) item.order = index
    this.changed()
  }

  pinNoProject(pinned: boolean): void {
    if (pinned === (this.noProjectPinnedAt !== undefined)) return
    if (pinned) {
      this.noProjectPinnedAt = this.now()
      this.appendPinnedProjectOrderEntry(PINNED_NO_PROJECT_KEY)
    } else {
      this.noProjectPinnedAt = undefined
      this.removePinnedProjectOrderEntry(PINNED_NO_PROJECT_KEY)
    }
    this.changed()
  }

  /** Saves the user's custom order for pinned projects and No project groups. */
  setPinnedProjectOrder(order: readonly string[]): void {
    const normalized = this.normalizePinnedProjectOrder(order)
    const nextOrder = normalized.length > 0 ? normalized : undefined
    if (sameOrder(this.pinnedProjectOrder, nextOrder)) return
    this.pinnedProjectOrder = nextOrder
    this.changed()
  }

  /** Updates how a project orders its sessions, optionally saving a custom row order. */
  setSessionSort(record: ProjectRecord, sort: SessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'activity' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : record.sessionOrder
    if (record.sessionSort === nextSort && sameOrder(record.sessionOrder, nextOrder)) return
    if (nextSort === undefined) delete record.sessionSort
    else record.sessionSort = nextSort
    if (!nextOrder || nextOrder.length === 0) delete record.sessionOrder
    else record.sessionOrder = nextOrder
    this.changed()
  }

  /** Updates how the No project group orders its sessions, optionally saving a custom row order. */
  setNoProjectSessionSort(sort: SessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'activity' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : this.noProjectSessionOrder
    if (
      this.noProjectSessionSort === nextSort &&
      sameOrder(this.noProjectSessionOrder, nextOrder)
    ) {
      return
    }
    this.noProjectSessionSort = nextSort
    this.noProjectSessionOrder = nextOrder && nextOrder.length > 0 ? nextOrder : undefined
    this.changed()
  }

  /** Updates how the Pinned group orders its sessions, optionally saving a custom row order. */
  setPinnedSessionSort(sort: PinnedSessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'pin' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : this.pinnedSessionOrder
    if (this.pinnedSessionSort === nextSort && sameOrder(this.pinnedSessionOrder, nextOrder)) {
      return
    }
    this.pinnedSessionSort = nextSort
    this.pinnedSessionOrder = nextOrder && nextOrder.length > 0 ? nextOrder : undefined
    this.changed()
  }

  /** Configured default agent + model for a project, or null when following global defaults. */
  defaultModel(value: string): ProjectDefaultModel | null {
    const def = this.find(value)?.defaultModel
    return def ? { ...def } : null
  }

  /** Sets or clears a project's default agent + model for new sessions. */
  setDefaultModel(record: ProjectRecord, defaultModel: ProjectDefaultModel | null): void {
    const current = record.defaultModel
    if (
      defaultModel === null
        ? current === undefined
        : current?.agentId === defaultModel.agentId && current.model === defaultModel.model
    ) {
      return
    }
    if (defaultModel === null) delete record.defaultModel
    else record.defaultModel = { agentId: defaultModel.agentId, model: defaultModel.model }
    this.changed()
  }

  private canonicalPinnedOrderEntry(entry: string): string {
    if (isSpecialPinnedKey(entry)) return entry
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const resolved = isAbsolutePath(entry, this.deps.platform) ? api.resolve(entry) : entry
    return this.find(resolved)?.path ?? resolved
  }

  private pinnedOrderKey(entry: string): string {
    return isSpecialPinnedKey(entry) ? entry : this.key(entry)
  }

  private normalizePinnedProjectOrder(order: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of order) {
      if (!raw) continue
      const entry = this.canonicalPinnedOrderEntry(raw)
      const dedupKey = this.pinnedOrderKey(entry)
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      out.push(entry)
      if (out.length >= MAX_PINNED_PROJECT_ORDER) break
    }
    return out
  }

  private appendPinnedProjectOrderEntry(entry: string): void {
    if (!this.pinnedProjectOrder || this.pinnedProjectOrder.length === 0) return
    const target = this.pinnedOrderKey(entry)
    const next = this.pinnedProjectOrder.filter((item) => this.pinnedOrderKey(item) !== target)
    next.push(entry)
    this.pinnedProjectOrder = next.slice(-MAX_PINNED_PROJECT_ORDER)
  }

  private removePinnedProjectOrderEntry(entry: string): void {
    if (!this.pinnedProjectOrder || this.pinnedProjectOrder.length === 0) return
    const target = this.pinnedOrderKey(entry)
    const next = this.pinnedProjectOrder.filter((item) => this.pinnedOrderKey(item) !== target)
    this.pinnedProjectOrder = next.length > 0 ? next : undefined
  }

  /** Marks projects whose folder is gone; they stay listed, so an unmounted drive loses nothing. */
  async refreshMissing(notify = true): Promise<void> {
    let changed = false
    await Promise.all(
      this.records.map(async (record) => {
        const missing = !(await this.isDirectory(record.path))
        const key = this.key(record.path)
        if (this.missing.get(key) !== missing) {
          this.missing.set(key, missing)
          changed = true
        }
      }),
    )
    if (changed && notify) this.notify()
  }

  onChange(listener: (projects: Project[], noProject: NoProject) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.deps.file.save({
      version: 1,
      projects: this.records.map((record) => ({
        ...record,
        ...(record.sessionOrder ? { sessionOrder: [...record.sessionOrder] } : {}),
        ...(record.defaultModel ? { defaultModel: { ...record.defaultModel } } : {}),
      })),
      ...(this.noProjectPinnedAt === undefined
        ? {}
        : { noProjectPinnedAt: this.noProjectPinnedAt }),
      ...(this.noProjectSessionSort === undefined
        ? {}
        : { noProjectSessionSort: this.noProjectSessionSort }),
      ...(this.noProjectSessionOrder && this.noProjectSessionOrder.length > 0
        ? { noProjectSessionOrder: [...this.noProjectSessionOrder] }
        : {}),
      ...(this.pinnedSessionSort === undefined
        ? {}
        : { pinnedSessionSort: this.pinnedSessionSort }),
      ...(this.pinnedSessionOrder && this.pinnedSessionOrder.length > 0
        ? { pinnedSessionOrder: [...this.pinnedSessionOrder] }
        : {}),
      ...(this.pinnedProjectOrder && this.pinnedProjectOrder.length > 0
        ? { pinnedProjectOrder: [...this.pinnedProjectOrder] }
        : {}),
    })
    this.notify()
  }

  private notify(): void {
    const projects = this.list()
    const noProject = this.noProject()
    for (const listener of this.listeners) listener(projects, noProject)
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }
}

const REMOTE_HOST_PATH_KEY = /^sarto-host:[0-9a-f]{32}:[\s\S]+$/
const REMOTE_NO_PROJECT_KEY = /^no-project:[0-9a-f]{32}$/

function isSpecialPinnedKey(entry: string): boolean {
  return (
    entry === PINNED_NO_PROJECT_KEY ||
    REMOTE_NO_PROJECT_KEY.test(entry) ||
    REMOTE_HOST_PATH_KEY.test(entry)
  )
}

function normalizeOrder(order: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of order) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_SESSION_ORDER) break
  }
  return out
}

function sameOrder(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    if (listA[i] !== listB[i]) return false
  }
  return true
}
