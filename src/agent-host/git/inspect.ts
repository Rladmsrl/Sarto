// Lightweight read-only Git repository inspection used by the Commander Bot's `git_inspect`
// tool and cross-host `list_targets` project matching. Never mutates repository state and never
// blocks the event loop.

import { normalizeGitRemoteFingerprint, type GitInspectResult } from '@shared/bots'
import type { Exec } from './exec'

const INSPECT_TIMEOUT_MS = 8_000

function pickPrimaryRemote(remotes: readonly { name: string; url: string }[]): string | null {
  if (remotes.length === 0) return null
  const origin = remotes.find((r) => r.name === 'origin')
  return (origin ?? remotes[0]!).url
}

export async function inspectGitRepository(
  exec: Exec,
  projectPath: string,
): Promise<GitInspectResult> {
  const run = (args: string[]) =>
    exec('git', args, { cwd: projectPath, timeoutMs: INSPECT_TIMEOUT_MS })

  const inside = await run(['rev-parse', '--is-inside-work-tree'])
  if (inside.failure !== null || inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return {
      isRepo: false,
      branch: null,
      headSha: null,
      dirty: false,
      changedCount: 0,
      remotes: [],
      gitRemoteFingerprint: null,
      recentCommits: [],
    }
  }

  const [branchRes, headRes, statusRes, remoteRes, logRes] = await Promise.all([
    run(['symbolic-ref', '--short', 'HEAD']),
    run(['rev-parse', '--short=12', 'HEAD']),
    run(['status', '--porcelain=v1', '-uall']),
    run(['remote', '-v']),
    run(['log', '-n', '5', '--pretty=format:%h%x09%s']),
  ])

  const branch =
    branchRes.failure === null && branchRes.code === 0 ? branchRes.stdout.trim() || null : null
  const headSha =
    headRes.failure === null && headRes.code === 0 ? headRes.stdout.trim() || null : null

  const statusLines =
    statusRes.failure === null && statusRes.code === 0
      ? statusRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trimEnd())
          .filter((line) => line.length > 0)
      : []

  const remotesMap = new Map<string, string>()
  if (remoteRes.failure === null && remoteRes.code === 0) {
    for (const line of remoteRes.stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim())
      if (!match) continue
      const [, name, url, kind] = match
      if (!remotesMap.has(name!) || kind === 'fetch') {
        remotesMap.set(name!, url!)
      }
    }
  }
  const remotes = [...remotesMap.entries()].map(([name, url]) => ({ name, url }))
  const primaryRemote = pickPrimaryRemote(remotes)
  const gitRemoteFingerprint = primaryRemote ? normalizeGitRemoteFingerprint(primaryRemote) : null

  const recentCommits: { sha: string; subject: string }[] = []
  if (logRes.failure === null && logRes.code === 0) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const tab = line.indexOf('\t')
      if (tab > 0) {
        recentCommits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) })
      }
    }
  }

  return {
    isRepo: true,
    branch,
    headSha,
    dirty: statusLines.length > 0,
    changedCount: statusLines.length,
    remotes,
    gitRemoteFingerprint,
    recentCommits,
  }
}
