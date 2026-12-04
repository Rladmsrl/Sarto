// Daemon-native multi-host RPC and event bridge for Commander Bots.
// Reuses `remote-host`'s `hostsSocket` (Noise_IK E2EE direct/relay channels) via `RemoteHostPeer`
// so `agent-host` can inspect, watch, proxy, and orchestrate sessions across all paired computers
// headlessly even when no desktop GUI window is open.

import type {
  AgentStatus,
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  Project,
  SessionSummary,
} from '@shared/agent-host'
import type {
  GitInspectResult,
  HostTargetAgent,
  HostTargetProject,
  HostTargetSnapshot,
} from '@shared/bots'
import type { HostStatus } from '@shared/remote/hosts'
import { connectPort } from '@shared/socket-port'
import { HostError } from './errors'
import { RemoteHostPeer } from './remote-claude/client'
import type { LogFn } from './storage'

const TARGET_PROBE_TIMEOUT_MS = 8_000
const GIT_INSPECT_CONCURRENCY = 6
const WORKING_STATUSES = new Set(['starting', 'running', 'awaiting_permission'])

export interface ResolvedHostTarget {
  hostId: string | null
  name: string
  online: boolean
}

export type RemoteHostEventListener = (hostId: string, hostName: string, event: HostEvent) => void

export type RemoteHostOnlineListener = (hostId: string, hostName: string) => void

export interface HostBridgeDeps {
  localHostName(): string
  log: LogFn
  /** Optional custom peer opener for unit tests (defaults to `connectPort(hostsSocket)`). */
  openPeer?: (hostId: string) => Promise<RemoteHostPeer>
}

export function isLocalHostRef(value: string | null | undefined, localHostName: string): boolean {
  if (value === undefined || value === null) return true
  const norm = value.trim().toLowerCase()
  if (norm === '' || norm === 'local' || norm === 'self' || norm === 'this') return true
  const localNorm = localHostName.trim().toLowerCase()
  return localNorm !== '' && norm === localNorm
}

export function mapAgentStatusForTarget(status: AgentStatus): HostTargetAgent | null {
  if (status.registered === false || status.disabled || status.hidden) return null
  let mapped: HostTargetAgent['status']
  switch (status.state) {
    case 'not-installed':
    case 'node-missing':
    case 'node-outdated':
      mapped = 'not_installed'
      break
    case 'installing':
      mapped = 'installing'
      break
    case 'failed':
      mapped = 'failed'
      break
    default:
      if (status.uninstalled || (status.package && !status.package.installed && !status.cli)) {
        mapped = 'not_installed'
      } else {
        mapped = status.signIn === 'required' ? 'needs_sign_in' : 'ready'
      }
  }
  return {
    id: status.id,
    name: status.name,
    ready: mapped === 'ready',
    status: mapped,
  }
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

export class HostBridge {
  private hostsSocket: string | null = null
  private hosts = new Map<string, HostStatus>()
  private peers = new Map<string, RemoteHostPeer>()
  private opening = new Map<string, Promise<RemoteHostPeer>>()
  private subscribedHostIds = new Set<string>()
  private eventListeners = new Set<RemoteHostEventListener>()
  private onlineListeners = new Set<RemoteHostOnlineListener>()
  private disposed = false

  constructor(private readonly deps: HostBridgeDeps) {}

  setHostsSocket(socketPath: string | null): void {
    if (this.hostsSocket === socketPath) return
    this.hostsSocket = socketPath
    this.closeAllPeers()
    if (socketPath) {
      for (const hostId of this.subscribedHostIds) {
        if (this.isOnline(hostId)) void this.ensurePeer(hostId).catch(() => {})
      }
    }
  }

  setRemoteHosts(nextHosts: readonly HostStatus[]): void {
    const prevOnline = new Set<string>()
    for (const [id, host] of this.hosts) {
      if (!host.removed && host.connection.state === 'online') prevOnline.add(id)
    }
    const nextMap = new Map<string, HostStatus>()
    for (const host of nextHosts) {
      if (!host.removed) nextMap.set(host.id, host)
    }
    this.hosts = nextMap

    for (const [id, peer] of this.peers) {
      const host = nextMap.get(id)
      if (!host || host.connection.state !== 'online') {
        peer.close()
        this.peers.delete(id)
      }
    }

    for (const [id, host] of nextMap) {
      if (host.connection.state === 'online' && !prevOnline.has(id)) {
        if (this.subscribedHostIds.has(id)) {
          void this.ensurePeer(id).catch(() => {})
        }
        for (const listener of [...this.onlineListeners]) {
          try {
            listener(id, host.name)
          } catch (error) {
            this.deps.log(
              'warn',
              `HostBridge onHostOnline handler failed: ${(error as Error).message}`,
            )
          }
        }
      }
    }
  }

  knownHosts(): HostStatus[] {
    return [...this.hosts.values()]
  }

  isOnline(hostId: string): boolean {
    const host = this.hosts.get(hostId)
    return host !== undefined && !host.removed && host.connection.state === 'online'
  }

  hostName(hostId: string | null): string {
    if (hostId === null) return this.deps.localHostName()
    return this.hosts.get(hostId)?.name ?? hostId
  }

  resolveHost(ref: string | null | undefined): ResolvedHostTarget {
    const localName = this.deps.localHostName()
    if (isLocalHostRef(ref, localName)) {
      return { hostId: null, name: localName, online: true }
    }
    const trimmed = ref!.trim()
    const byId = this.hosts.get(trimmed)
    if (byId) {
      return {
        hostId: byId.id,
        name: byId.name,
        online: byId.connection.state === 'online',
      }
    }
    const lower = trimmed.toLowerCase()
    const matches = [...this.hosts.values()].filter((h) => h.name.trim().toLowerCase() === lower)
    if (matches.length === 1) {
      const found = matches[0]!
      return {
        hostId: found.id,
        name: found.name,
        online: found.connection.state === 'online',
      }
    }
    if (matches.length > 1) {
      throw new HostError(
        'invalid_params',
        `Multiple remote hosts match "${trimmed}". Specify the host id instead: ${matches.map((m) => `${m.name} (${m.id})`).join(', ')}.`,
      )
    }
    throw new HostError(
      'not_found',
      `Unknown host "${trimmed}". Call list_targets to see known computers.`,
    )
  }

  onRemoteEvent(listener: RemoteHostEventListener): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onHostOnline(listener: RemoteHostOnlineListener): () => void {
    this.onlineListeners.add(listener)
    return () => this.onlineListeners.delete(listener)
  }

  /** Keeps a live event-streaming peer open for `hostId` while watches are active on it. */
  setSubscribedHosts(hostIds: ReadonlySet<string>): void {
    this.subscribedHostIds = new Set(hostIds)
    for (const hostId of this.subscribedHostIds) {
      if (this.isOnline(hostId)) {
        void this.ensurePeer(hostId).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `HostBridge could not open event peer to ${hostId}: ${(error as Error).message}`,
          )
        })
      }
    }
  }

  async callHost<M extends HostMethod>(
    hostId: string,
    method: M,
    params: HostParams<M>,
    timeoutMs?: number | null,
  ): Promise<HostResult<M>> {
    if (!this.isOnline(hostId)) {
      throw new HostError('unavailable', `Host "${this.hostName(hostId)}" is offline.`)
    }
    const peer = await this.ensurePeer(hostId)
    return peer.request<HostResult<M>>(method, params, timeoutMs)
  }

  async listRemoteTargets(): Promise<HostTargetSnapshot[]> {
    const known = this.knownHosts()
    return Promise.all(
      known.map(async (host): Promise<HostTargetSnapshot> => {
        const online = host.connection.state === 'online'
        if (!online) {
          return {
            hostId: host.id,
            name: host.name,
            platform: host.platform,
            online: false,
            self: false,
            projects: [],
            agents: [],
            workingSessions: 0,
          }
        }
        const [projRes, agentRes, sessRes] = await Promise.allSettled([
          this.callHost(host.id, 'projects.list', undefined, TARGET_PROBE_TIMEOUT_MS),
          this.callHost(host.id, 'agents.list', undefined, TARGET_PROBE_TIMEOUT_MS),
          this.callHost(host.id, 'sessions.list', {}, TARGET_PROBE_TIMEOUT_MS),
        ])
        const rawProjects: Project[] =
          projRes.status === 'fulfilled' && Array.isArray(projRes.value)
            ? projRes.value.filter((p) => !p.missing)
            : []
        const projects: HostTargetProject[] = await mapWithLimit(
          rawProjects,
          GIT_INSPECT_CONCURRENCY,
          async (project): Promise<HostTargetProject> => {
            const inspected = await this.callHost(
              host.id,
              'git.inspect',
              { projectPath: project.path },
              TARGET_PROBE_TIMEOUT_MS,
            ).catch((): GitInspectResult | null => null)
            return {
              path: project.path,
              name: project.name,
              ...(inspected?.isRepo
                ? {
                    gitRemoteFingerprint: inspected.gitRemoteFingerprint,
                    branch: inspected.branch,
                    dirty: inspected.dirty,
                  }
                : {}),
            }
          },
        )
        const agents: HostTargetAgent[] =
          agentRes.status === 'fulfilled' && Array.isArray(agentRes.value)
            ? agentRes.value
                .map((status) => mapAgentStatusForTarget(status))
                .filter((entry): entry is HostTargetAgent => entry !== null)
            : []
        const sessions: SessionSummary[] =
          sessRes.status === 'fulfilled' && Array.isArray(sessRes.value) ? sessRes.value : []
        const workingSessions = sessions.filter(
          (s) => !s.archivedAt && !s.prepared && WORKING_STATUSES.has(s.status),
        ).length
        return {
          hostId: host.id,
          name: host.name,
          platform: host.platform,
          online: true,
          self: false,
          projects,
          agents,
          workingSessions,
        }
      }),
    )
  }

  dispose(): void {
    this.disposed = true
    this.subscribedHostIds.clear()
    this.eventListeners.clear()
    this.onlineListeners.clear()
    this.closeAllPeers()
  }

  private closeAllPeers(): void {
    for (const peer of this.peers.values()) peer.close()
    this.peers.clear()
    this.opening.clear()
  }

  private async ensurePeer(hostId: string): Promise<RemoteHostPeer> {
    if (this.disposed) throw new HostError('unavailable', 'HostBridge is closed')
    const existing = this.peers.get(hostId)
    if (existing && !existing.isClosed) return existing
    const inFlight = this.opening.get(hostId)
    if (inFlight) return inFlight

    const promise = (async () => {
      let peer: RemoteHostPeer
      if (this.deps.openPeer) {
        peer = await this.deps.openPeer(hostId)
      } else {
        if (!this.hostsSocket) {
          throw new HostError('unavailable', 'Remote hosts socket is not ready.')
        }
        const port = await connectPort(this.hostsSocket)
        peer = new RemoteHostPeer(hostId, port, this.deps.log)
      }
      if (this.disposed) {
        peer.close()
        throw new HostError('unavailable', 'HostBridge is closed')
      }
      this.peers.set(hostId, peer)
      peer.onEvent((event) => {
        const name = this.hostName(hostId)
        for (const listener of [...this.eventListeners]) {
          try {
            listener(hostId, name, event)
          } catch (error) {
            this.deps.log(
              'warn',
              `HostBridge event listener failed for ${hostId}: ${(error as Error).message}`,
            )
          }
        }
      })
      peer.onClose(() => {
        if (this.peers.get(hostId) === peer) this.peers.delete(hostId)
      })
      return peer
    })().finally(() => {
      if (this.opening.get(hostId) === promise) this.opening.delete(hostId)
    })

    this.opening.set(hostId, promise)
    return promise
  }
}
