import { execFileSync } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit, removeWorktreeDirSafely } from './git'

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

  it('recovers leftover managed worktree dirs while rejecting unrelated outside paths', async () => {
    const record = await create('leftover recovery')
    const savedPath = record.path
    git(project, 'worktree', 'remove', '--force', savedPath)
    git(project, 'branch', '-D', record.branch)
    await mkdir(path.join(savedPath, 'node_modules'), { recursive: true })
    await writeFile(path.join(savedPath, 'node_modules', 'pkg.json'), '{}')

    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: true, branchExists: false, uncommitted: 0 })

    const removed = await worktrees.remove(project, record, { branch: 'delete', expected: state })
    expect(removed).toEqual({ branchDeleted: true })
    expect(await isThere(savedPath)).toBe(false)

    // Unrelated outside folders must still be rejected.
    const outside = path.join(dir, 'unrelated-outside-folder')
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'keep.txt'), 'safe')
    const forged: WorktreeRecord = { ...record, path: outside }
    const forgedState = await worktrees.inspect(project, forged)
    expect(forgedState.exists).toBe(false)
    await expect(
      worktrees.remove(project, forged, {
        branch: 'keep',
        expected: { ...forgedState, exists: true },
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(outside, 'keep.txt'))).toBe(true)
  })

  it('retries git worktree remove with backoff after transient EBUSY/permission errors', async () => {
    const record = await create('retry busy')
    const state = await worktrees.inspect(project, record)
    let removeAttempts = 0
    const retryableWorktrees = createWorktreeGit({
      exec: async (cmd, args, opts) => {
        if (cmd === 'git' && args.includes('worktree') && args.includes('remove')) {
          removeAttempts += 1
          if (removeAttempts < 3) {
            return {
              stdout: '',
              stderr: "error: failed to delete '" + record.path + "': Permission denied",
              code: 128,
              failure: null,
              message: '',
            }
          }
        }
        return exec(cmd, args, opts)
      },
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      removeRetryDelaysMs: [1, 1, 1],
    })

    const result = await retryableWorktrees.remove(project, record, {
      branch: 'delete',
      expected: state,
    })
    expect(removeAttempts).toBe(3)
    expect(result).toEqual({ branchDeleted: true })
    expect(await isThere(record.path)).toBe(false)
  })

  it('removeWorktreeDirSafely strips symlinks before retry and protects outside targets', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sarto-worktree-retry-'))
    try {
      const outside = path.join(root, 'outside-secret.txt')
      const target = path.join(root, 'leftover-dir')
      await writeFile(outside, 'must-keep', 'utf8')
      await mkdir(target, { recursive: true })
      await writeFile(path.join(target, 'inside.txt'), 'temp', 'utf8')
      await symlink(outside, path.join(target, 'shared-link.txt'))

      let attempts = 0
      await removeWorktreeDirSafely(target, PLATFORM, {
        retryDelaysMs: [1, 1, 1],
        removeDir: async (folder) => {
          attempts += 1
          if (attempts < 3) {
            const err = new Error(
              `EBUSY: resource busy or locked, rmdir '${folder}'`,
            ) as NodeJS.ErrnoException
            err.code = 'EBUSY'
            throw err
          }
          await rm(folder, { recursive: true, force: true })
        },
      })

      expect(attempts).toBe(3)
      expect(await isThere(target)).toBe(false)
      expect(await readFile(outside, 'utf8')).toBe('must-keep')

      const locked = path.join(root, 'still-busy')
      await mkdir(locked, { recursive: true })
      let exhausted = 0
      await expect(
        removeWorktreeDirSafely(locked, PLATFORM, {
          retryDelaysMs: [1, 1],
          removeDir: async (folder) => {
            exhausted += 1
            const err = new Error(
              `EBUSY: resource busy or locked, rmdir '${folder}'`,
            ) as NodeJS.ErrnoException
            err.code = 'EBUSY'
            throw err
          },
        }),
      ).rejects.toMatchObject({ code: 'EBUSY' })
      expect(exhausted).toBe(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(PLATFORM === 'win32')(
    'removeWorktreeDirSafely unlinks a top-level symlink without following it into external directories',
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'sarto-worktree-toplink-'))
      try {
        const externalDir = path.join(root, 'external-dir')
        const linkPath = path.join(root, 'worktree-link')
        await mkdir(externalDir, { recursive: true })
        await writeFile(path.join(externalDir, 'important.txt'), 'do-not-delete', 'utf8')
        await symlink(externalDir, linkPath)

        let removeDirCalled = false
        await removeWorktreeDirSafely(linkPath, PLATFORM, {
          removeDir: async () => {
            removeDirCalled = true
          },
        })

        expect(removeDirCalled).toBe(false)
        await expect(lstat(linkPath)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(path.join(externalDir, 'important.txt'), 'utf8')).toBe(
          'do-not-delete',
        )
        // Missing path and non-directory regular file are safely ignored.
        await expect(
          removeWorktreeDirSafely(path.join(root, 'does-not-exist'), PLATFORM),
        ).resolves.toBeUndefined()
        const regularFile = path.join(root, 'plain.txt')
        await writeFile(regularFile, 'keep', 'utf8')
        await removeWorktreeDirSafely(regularFile, PLATFORM)
        expect(await readFile(regularFile, 'utf8')).toBe('keep')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('validates custom leftover .git pointers strictly against this repo worktrees and handles symlinked managed roots', async () => {
    const baseRecord = await create('leftover validation base')
    const baseOid = baseRecord.baseOid
    const commonGitDir = path.join(project, '.git')

    // 1. Submodule directory pointing at `<repo>/.git/modules/sub` must be REJECTED.
    const submoduleDir = path.join(dir, 'custom-submodule')
    await mkdir(submoduleDir, { recursive: true })
    await writeFile(
      path.join(submoduleDir, '.git'),
      `gitdir: ${path.join(commonGitDir, 'modules', 'sub')}\n`,
    )
    await writeFile(path.join(submoduleDir, 'keep.txt'), 'submodule', 'utf8')
    const subRecord: WorktreeRecord = {
      path: submoduleDir,
      branch: 'sarto/submodule-fake',
      base: 'main',
      baseOid,
    }
    expect((await worktrees.inspect(project, subRecord)).exists).toBe(false)
    await expect(
      worktrees.remove(project, subRecord, {
        branch: 'keep',
        expected: {
          exists: true,
          branchExists: false,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(path.join(submoduleDir, 'keep.txt'), 'utf8')).toBe('submodule')

    // 2. Unrelated repository's worktree must be REJECTED.
    const otherRepo = path.join(dir, 'other-repo')
    await mkdir(otherRepo, { recursive: true })
    git(otherRepo, 'init', '-q', '-b', 'main')
    await commit(otherRepo, 'other.txt', 'other\n')
    const otherWtDir = path.join(dir, 'other-repo-wt')
    await mkdir(otherWtDir, { recursive: true })
    await writeFile(
      path.join(otherWtDir, '.git'),
      `gitdir: ${path.join(otherRepo, '.git', 'worktrees', 'other-wt')}\n`,
    )
    await writeFile(path.join(otherWtDir, 'keep.txt'), 'other-wt', 'utf8')
    const otherRecord: WorktreeRecord = {
      path: otherWtDir,
      branch: 'sarto/other-fake',
      base: 'main',
      baseOid,
    }
    expect((await worktrees.inspect(project, otherRecord)).exists).toBe(false)
    expect(await readFile(path.join(otherWtDir, 'keep.txt'), 'utf8')).toBe('other-wt')

    // 3. Same-repo custom worktree (even after admin dir was pruned) must be ACCEPTED.
    const customRoot = path.join(dir, 'custom-wt-root')
    const customRecord = await create('custom leftover', { root: customRoot })
    const customDotGit = await readFile(path.join(customRecord.path, '.git'), 'utf8')
    git(project, 'worktree', 'remove', '--force', customRecord.path)
    git(project, 'branch', '-D', customRecord.branch)
    // Recreate leftover dir with the same `.git` gitdir pointer file targeting `<repo>/.git/worktrees/...`.
    await mkdir(customRecord.path, { recursive: true })
    await writeFile(path.join(customRecord.path, '.git'), customDotGit)
    await writeFile(path.join(customRecord.path, 'leftover.txt'), 'stale', 'utf8')
    const customState = await worktrees.inspect(project, customRecord)
    expect(customState).toMatchObject({ exists: true, branchExists: false })
    await worktrees.remove(project, customRecord, { branch: 'keep', expected: customState })
    expect(await isThere(customRecord.path)).toBe(false)

    // 4. Symlinked managed root (`~/.sarto/worktrees` -> real folder) accepts this repo's bucket
    //    and rejects another repo's bucket under the same root.
    if (PLATFORM !== 'win32') {
      const { createHash } = await import('node:crypto')
      const linkHome = path.join(dir, 'symlinked-home')
      const realManagedRoot = path.join(dir, 'real-managed-worktrees')
      await mkdir(path.join(linkHome, '.sarto'), { recursive: true })
      await mkdir(realManagedRoot, { recursive: true })
      await symlink(realManagedRoot, path.join(linkHome, '.sarto', 'worktrees'))
      const linkedWt = createWorktreeGit({
        exec,
        platform: PLATFORM,
        homeDir: linkHome,
        removeRetryDelaysMs: [1],
      })
      const canonicalProject = await realpath(project)
      const repoHash = createHash('sha256').update(canonicalProject).digest('hex').slice(0, 8)
      const repoBucket = path.join(
        realManagedRoot,
        `${path.basename(canonicalProject)}-${repoHash}`,
      )
      const leftoverUnderLinkedRoot = path.join(repoBucket, 'leftover-wt')
      await mkdir(leftoverUnderLinkedRoot, { recursive: true })
      await writeFile(path.join(leftoverUnderLinkedRoot, 'temp.txt'), 'temp', 'utf8')
      const linkedRecord: WorktreeRecord = {
        path: leftoverUnderLinkedRoot,
        branch: 'sarto/linked-root-leftover',
        base: 'main',
        baseOid,
      }
      const linkedState = await linkedWt.inspect(project, linkedRecord)
      expect(linkedState.exists).toBe(true)
      await linkedWt.remove(project, linkedRecord, { branch: 'keep', expected: linkedState })
      expect(await isThere(leftoverUnderLinkedRoot)).toBe(false)

      const foreignBucketDir = path.join(realManagedRoot, 'other-repo-deadbeef', 'leftover-wt')
      await mkdir(foreignBucketDir, { recursive: true })
      await writeFile(path.join(foreignBucketDir, 'keep.txt'), 'keep', 'utf8')
      const foreignState = await linkedWt.inspect(project, {
        path: foreignBucketDir,
        branch: 'sarto/foreign-leftover',
        base: 'main',
        baseOid,
      })
      expect(foreignState.exists).toBe(false)
    }

    // 5. Locked worktree error phrasing `cannot remove a locked working tree` is never retried.
    let lockedAttempts = 0
    const lockedWt = createWorktreeGit({
      exec: async (cmd, args, opts) => {
        if (cmd === 'git' && args.includes('worktree') && args.includes('remove')) {
          lockedAttempts += 1
          return {
            stdout: '',
            stderr: 'fatal: cannot remove a locked working tree; failed to delete',
            code: 128,
            failure: null,
            message: '',
          }
        }
        return exec(cmd, args, opts)
      },
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      removeRetryDelaysMs: [1, 1, 1],
    })
    const lockedState = await lockedWt.inspect(project, baseRecord)
    await expect(
      lockedWt.remove(project, baseRecord, { branch: 'keep', expected: lockedState }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(lockedAttempts).toBe(1)
    await worktrees.remove(project, baseRecord, { branch: 'delete', expected: lockedState })
  })
})
