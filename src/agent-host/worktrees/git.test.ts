import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'

const PLATFORM = process.platform as Platform
const ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ENV }, encoding: 'utf8' })
}

async function commit(cwd: string, file: string, text: string): Promise<void> {
  await writeFile(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `edit ${file}`)
}

async function isThere(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  )
}

describe('createWorktreeGit', () => {
  const exec = createExec(() => ({ ...process.env, ...ENV })).exec
  let dir: string
  let project: string
  let worktrees: WorktreeGit
  const base = { root: null, base: 'main', template: 'sarto/{slug}' }

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'sarto-worktrees-')))
    project = path.join(dir, 'project')
    await mkdir(project)
    git(project, 'init', '-q', '-b', 'main')
    await commit(project, 'a.txt', 'a\n')
    git(dir, 'init', '-q', '--bare', 'origin.git')
    git(project, 'remote', 'add', 'origin', path.join(dir, 'origin.git'))
    git(project, 'push', '-q', '-u', 'origin', 'main')
    git(project, 'remote', 'set-head', 'origin', 'main')
    git(project, 'push', '-q', 'origin', 'main:refs/heads/sarto/taken-remote')
    git(project, 'fetch', '-q', 'origin')
    worktrees = createWorktreeGit({
      exec,
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      random: () => 'abcdef0123',
    })
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const create = (text: string, extra: Partial<Parameters<WorktreeGit['create']>[0]> = {}) =>
    worktrees.create({ projectPath: project, text, ...base, ...extra })

  it('creates branches and folders, moving past taken names', async () => {
    const first = await create('Fix the login button')
    expect(first.branch).toBe('sarto/fix-the-login-button')
    expect(path.dirname(first.path)).toBe(path.join(dir, 'project-worktrees'))
    expect(first.baseOid).toBe(git(project, 'rev-parse', 'main').trim())
    expect(git(first.path, 'branch', '--show-current').trim()).toBe(first.branch)

    const second = await create('Fix the login button', {
      takenByPullRequest: (name) => name === 'sarto/fix-the-login-button-2',
    })
    expect(second.branch).toBe('sarto/fix-the-login-button-3')
    expect((await create('taken remote')).branch).toBe('sarto/taken-remote-2')
    expect((await create('修复登录')).branch).toBe('sarto/session-abcdef')
    expect((await create('D:\\workspace\\sample-repo')).branch).toBe('sarto/session-abcdef-2')
    expect((await create('/Users/dev/sample-repo')).branch).toBe('sarto/session-abcdef-3')
    expect((await create('Fix db-gov timeout')).branch).toBe('sarto/fix-db-gov-timeout')
    expect((await create('x', { branch: 'mine/feature' })).branch).toBe('mine/feature')
  })

  it('rejects bad names and bases', async () => {
    await expect(create('x', { base: 'nope' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { base: '--all' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { branch: '-f' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { template: '{who}' })).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('inspects and removes a clean worktree with its branch', async () => {
    const record = await create('clean one')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: true, branchExists: true, uncommitted: 0, unpushed: 0 })
    expect(state.merged).toBe(true)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: state })).toEqual({
      branchDeleted: true,
    })
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
  })

  it('removes changed files only as they were shown, and never a locked worktree', async () => {
    const record = await create('dirty one')
    const clean = await worktrees.inspect(project, record)
    await writeFile(path.join(record.path, 'new.txt'), 'x')
    await writeFile(path.join(record.path, 'a.txt'), 'changed')
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: clean }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(record.path, 'new.txt'))).toBe(true)
    const dirty = await worktrees.inspect(project, record)
    expect(dirty.uncommitted).toBe(2)
    git(project, 'worktree', 'lock', record.path)
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: dirty }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(await isThere(path.join(record.path, 'new.txt'))).toBe(true)
    git(project, 'worktree', 'unlock', record.path)
    expect(await worktrees.remove(project, record, { branch: 'keep', expected: dirty })).toEqual({
      branchDeleted: false,
    })
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'branch', '--list', record.branch)).not.toBe('')
  })

  it('counts unpushed commits and keeps an unmerged branch', async () => {
    const record = await create('unpushed one')
    await commit(record.path, 'b.txt', 'b\n')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ unpushed: 1, merged: false, uncommitted: 0 })
    git(record.path, 'push', '-q', 'origin', `${record.branch}:refs/heads/${record.branch}`)
    const pushed = await worktrees.inspect(project, record)
    expect(pushed.unpushed).toBe(0)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: pushed })).toEqual(
      { branchDeleted: false },
    )
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'rev-parse', `refs/heads/${record.branch}`).trim()).toBe(pushed.head)

    await worktrees.recreate(project, record)
    expect(git(record.path, 'branch', '--show-current').trim()).toBe(record.branch)
    expect(await isThere(path.join(record.path, 'b.txt'))).toBe(true)
  })

  it('deletes a squash-merged branch', async () => {
    const record = await create('squashed one')
    await commit(record.path, 'c.txt', 'c\n')
    expect((await worktrees.inspect(project, record)).merged).toBe(false)
    git(project, 'merge', '--squash', '-q', record.branch)
    git(project, 'commit', '-q', '-m', 'squash')
    const state = await worktrees.inspect(project, record)
    expect(state.merged).toBe(true)
    // The squash made a new commit; the branch's own one is still on no remote.
    expect(state.unpushed).toBe(1)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: state })).toEqual({
      branchDeleted: true,
    })
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
  })

  it('handles a folder deleted outside Sarto and a branch that is gone', async () => {
    const record: WorktreeRecord = await create('gone one')
    await rm(record.path, { recursive: true, force: true })
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: false, branchExists: true, uncommitted: 0 })
    expect(await worktrees.remove(project, record, { branch: 'keep', expected: state })).toEqual({
      branchDeleted: false,
    })
    git(project, 'branch', '-q', '-D', record.branch)
    await expect(worktrees.recreate(project, record)).rejects.toMatchObject({ code: 'not_found' })
  })

  describe('renaming a new branch', () => {
    const rename = (
      record: WorktreeRecord,
      slug: string,
      extra: Partial<Parameters<WorktreeGit['renameBranch']>[0]> = {},
    ) =>
      worktrees.renameBranch({
        projectPath: project,
        record,
        template: 'sarto/{slug}',
        slug,
        ...extra,
      })
    const current = (record: WorktreeRecord): string =>
      git(record.path, 'branch', '--show-current').trim()

    it('renames it with its worktree, keeping the folder', async () => {
      const record = await create('修复订阅里其他时区文章的日期')
      expect(record.branch).toMatch(/^sarto\/session-abcdef/)
      expect(await rename(record, 'Fix RSS feed timezones')).toBe('sarto/fix-rss-feed-timezones')
      expect(current(record)).toBe('sarto/fix-rss-feed-timezones')
      expect(git(project, 'branch', '--list', record.branch)).toBe('')
      expect(await isThere(record.path)).toBe(true)
      expect(git(project, 'worktree', 'list', '--porcelain')).toContain(
        'branch refs/heads/sarto/fix-rss-feed-timezones',
      )
    })

    it("fills the project's template", async () => {
      const record = await create('template one')
      const name = await rename(record, 'templated name', {
        template: '{type}/{issue}-{slug}',
        type: 'fix',
        issue: '12',
      })
      expect(name).toBe('fix/12-templated-name')
      expect(current(record)).toBe(name)
    })

    it('keeps only a slug of what the model wrote', async () => {
      const record = await create('hostile one')
      expect(await rename(record, '--force ../HEAD@{1} refs/heads/main')).toBe(
        'sarto/force-head-1-refs-heads-main',
      )
      expect(current(record)).toBe('sarto/force-head-1-refs-heads-main')
      const other = await create('nothing usable')
      for (const slug of ['', '修复登录', '---']) {
        expect(await rename(other, slug)).toBeNull()
        expect(current(other)).toBe(other.branch)
      }
    })

    it('moves past names taken locally, on a remote or by a pull request', async () => {
      git(project, 'branch', 'sarto/taken-local', 'main')
      const local = await create('local one')
      expect(await rename(local, 'taken local')).toBe('sarto/taken-local-2')
      git(project, 'push', '-q', 'origin', 'main:refs/heads/sarto/remote-only')
      git(project, 'fetch', '-q', 'origin')
      const remote = await create('remote one')
      expect(await rename(remote, 'remote only')).toBe('sarto/remote-only-2')
      const proposed = await create('proposed one')
      expect(
        await rename(proposed, 'proposed name', {
          takenByPullRequest: (name) => name === 'sarto/proposed-name',
        }),
      ).toBe('sarto/proposed-name-2')
    })

    it('keeps a name the model repeats, with or without a suffix', async () => {
      const record = await create('Repeat me')
      expect(await rename(record, 'repeat me')).toBeNull()
      const second = await create('Repeat me')
      expect(second.branch).toBe('sarto/repeat-me-2')
      expect(await rename(second, 'repeat me')).toBeNull()
      expect(current(second)).toBe('sarto/repeat-me-2')
    })

    it('never touches a branch that moved, was pushed or is proposed', async () => {
      const moved = await create('moved one')
      await commit(moved.path, 'moved.txt', 'x\n')
      expect(await rename(moved, 'new name')).toBeNull()
      expect(current(moved)).toBe(moved.branch)

      const upstream = await create('upstream one')
      git(upstream.path, 'push', '-q', '-u', 'origin', upstream.branch)
      git(project, 'update-ref', '-d', `refs/remotes/origin/${upstream.branch}`)
      expect(await rename(upstream, 'new name')).toBeNull()
      expect(current(upstream)).toBe(upstream.branch)

      const pushed = await create('pushed one')
      git(pushed.path, 'push', '-q', 'origin', pushed.branch)
      expect(await rename(pushed, 'new name')).toBeNull()
      expect(current(pushed)).toBe(pushed.branch)

      const proposed = await create('pull request one')
      expect(
        await rename(proposed, 'new name', {
          takenByPullRequest: (name) => name === proposed.branch,
        }),
      ).toBeNull()
      expect(current(proposed)).toBe(proposed.branch)

      expect(git(project, 'branch', '--list', 'sarto/new-name*')).toBe('')
    })

    it('never touches a branch its worktree left', async () => {
      const record = await create('switched one')
      git(record.path, 'switch', '-q', '-c', 'sarto/elsewhere')
      expect(await rename(record, 'new name')).toBeNull()
      expect(git(project, 'branch', '--list', record.branch)).not.toBe('')
      expect(current(record)).toBe('sarto/elsewhere')
    })
  })

  it('puts worktrees under the given root', async () => {
    const root = path.join(dir, 'chosen', 'root')
    const record = await create('rooted one', { root })
    expect(path.dirname(record.path)).toBe(root)
  })

  it.skipIf(PLATFORM === 'win32' || process.getuid?.() === 0)(
    'falls back to the home folder beside a read-only parent',
    async () => {
      const locked = path.join(dir, 'locked')
      await mkdir(path.join(locked, 'inner'), { recursive: true })
      await chmod(locked, 0o555)
      try {
        const root = await worktrees.rootFor(path.join(locked, 'inner'), null)
        expect(root).toMatch(
          new RegExp(`^${path.join(dir, 'home', '.sarto', 'worktrees', 'inner-')}[0-9a-f]{8}$`),
        )
      } finally {
        await chmod(locked, 0o755)
      }
    },
  )

  describe('subdirectory repository root and main worktree guards (#7676)', () => {
    it('places worktrees beside the repo root for subdirectory projects and never treats the main repo as a linked worktree', async () => {
      const monoRoot = path.join(dir, 'subdir-mono-root')
      const subDir = path.join(monoRoot, 'packages', 'web')
      await mkdir(subDir, { recursive: true })
      git(monoRoot, 'init', '-q', '-b', 'main')
      await commit(monoRoot, path.join('packages', 'web', 'index.ts'), 'export const v = 1\n')
      const monoReal = await realpath(monoRoot)
      const subReal = await realpath(subDir)

      const record = await worktrees.create({
        projectPath: subReal,
        text: 'subdir task',
        ...base,
      })
      expect(path.dirname(record.path)).toBe(path.join(dir, 'subdir-mono-root-worktrees'))
      expect(await isThere(path.join(record.path, 'packages', 'web', 'index.ts'))).toBe(true)

      const forgedMain: WorktreeRecord = { ...record, path: monoReal }
      const forgedState = await worktrees.inspect(subReal, forgedMain)
      expect(forgedState.exists).toBe(false)

      const state = await worktrees.inspect(subReal, record)
      expect(state.exists).toBe(true)
      expect(
        await worktrees.remove(subReal, record, { branch: 'delete', expected: state }),
      ).toEqual({ branchDeleted: true })
      expect(await isThere(record.path)).toBe(false)
    })
  })

  describe('post-checkout hook failure rollback and branch ownership (#7475)', () => {
    async function writePostCheckoutHook(repoDir: string, script: string): Promise<string> {
      const hooksDir = path.join(repoDir, '.git', 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookPath = path.join(hooksDir, 'post-checkout')
      await writeFile(hookPath, script, 'utf8')
      await chmod(hookPath, 0o755)
      return hookPath
    }

    it('rolls back worktree registration and new branch when post-checkout fails in single-repo create, then retries with the original branch name', async () => {
      const repoDir = path.join(dir, 'hook-single-repo')
      const customRoot = path.join(dir, 'hook-single-root')
      await mkdir(repoDir, { recursive: true })
      git(repoDir, 'init', '-q', '-b', 'main')
      await commit(repoDir, 'a.txt', 'v1\n')
      const repoReal = await realpath(repoDir)

      // Keep an unrelated prunable worktree to ensure rollback is scoped and does not prune it.
      const unrelatedWt = path.join(dir, 'hook-single-unrelated-wt')
      git(repoReal, 'worktree', 'add', '-q', '-b', 'unrelated-keep', unrelatedWt, 'main')
      await rm(unrelatedWt, { recursive: true, force: true })

      await writePostCheckoutHook(repoReal, '#!/bin/sh\necho checkout-error >&2\nexit 1\n')

      await expect(
        worktrees.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'sarto/{slug}',
          text: 'single hook',
          branch: 'single-demo',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })

      const listedAfterFail = git(repoReal, 'worktree', 'list', '--porcelain')
      expect(listedAfterFail).not.toContain('single-demo')
      expect(listedAfterFail).toContain('unrelated-keep')
      expect(git(repoReal, 'branch', '--list', 'single-demo').trim()).toBe('')
      expect(await readdir(customRoot)).toEqual([])

      // Also verify rollback when a failing hook deletes the checked-out directory (prunable entry).
      await writePostCheckoutHook(repoReal, '#!/bin/sh\nrm -rf "$PWD"\necho gone-dir >&2\nexit 1\n')
      await expect(
        worktrees.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'sarto/{slug}',
          text: 'single hook prunable',
          branch: 'single-demo',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })
      expect(git(repoReal, 'worktree', 'list', '--porcelain')).not.toContain('single-demo')
      expect(git(repoReal, 'branch', '--list', 'single-demo').trim()).toBe('')

      // Fix the hook and retry: the original branch name must be reused without a `-2` suffix.
      await writePostCheckoutHook(repoReal, '#!/bin/sh\nexit 0\n')
      const retried = await worktrees.create({
        projectPath: repoReal,
        root: customRoot,
        base: 'main',
        template: 'sarto/{slug}',
        text: 'single hook',
        branch: 'single-demo',
      })
      expect(retried.branch).toBe('single-demo')
      expect(git(retried.path, 'branch', '--show-current').trim()).toBe('single-demo')
    })

    it('never deletes a pre-existing or concurrently created branch when git worktree add fails because the branch already exists', async () => {
      const repoDir = path.join(dir, 'hook-single-race-repo')
      const customRoot = path.join(dir, 'hook-single-race-root')
      await mkdir(repoDir, { recursive: true })
      git(repoDir, 'init', '-q', '-b', 'main')
      await commit(repoDir, 'a.txt', 'v1\n')
      const v1Oid = git(repoDir, 'rev-parse', 'HEAD').trim()
      await commit(repoDir, 'a.txt', 'v2\n')
      const repoReal = await realpath(repoDir)

      // 1. Branch appears standalone right before `git worktree add -b` runs.
      const standaloneRaceGit = createWorktreeGit({
        exec: async (file, args, options) => {
          if (file === 'git' && args.includes('worktree') && args.includes('add')) {
            git(repoReal, 'branch', 'race-existing', v1Oid)
          }
          return exec(file, args, options)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      })

      await expect(
        standaloneRaceGit.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'sarto/{slug}',
          text: 'race standalone',
          branch: 'race-existing',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })
      expect(git(repoReal, 'rev-parse', '--verify', 'refs/heads/race-existing').trim()).toBe(v1Oid)

      // 2. Branch appears checked out in another worktree right before `git worktree add -b` runs.
      const otherWt = path.join(dir, 'hook-single-race-other-wt')
      const checkedOutRaceGit = createWorktreeGit({
        exec: async (file, args, options) => {
          if (file === 'git' && args.includes('worktree') && args.includes('add')) {
            git(repoReal, 'worktree', 'add', '-q', '-b', 'race-elsewhere', otherWt, v1Oid)
          }
          return exec(file, args, options)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      })

      await expect(
        checkedOutRaceGit.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'sarto/{slug}',
          text: 'race elsewhere',
          branch: 'race-elsewhere',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })
      expect(git(repoReal, 'rev-parse', '--verify', 'refs/heads/race-elsewhere').trim()).toBe(v1Oid)
      expect(await isThere(otherWt)).toBe(true)
      expect(git(otherWt, 'branch', '--show-current').trim()).toBe('race-elsewhere')
    })
  })
})
