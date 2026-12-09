/**
 * Legacy 404 / offline fallback for DSH worktree creation and prune.
 * When the Kode bridge is reachable, `worktree-api.js` always delegates to
 * `/api/v1/messaging/worktrees/create` (the single lifecycle owner); this file
 * only runs for older bridges or standalone hosts, and is whitelisted by the
 * ratchet test in `worktrees_tests.rs`.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'

const execute = promisify(execFile)

export function normalizeMergePolicy(value) {
  if (value === undefined || value === null || value === '' || value === 'sync_primary') return 'sync_primary'
  if (value === 'mr_only') return 'mr_only'
  throw new Error('无效的 worktree 合回策略。')
}

export async function git(cwd, args) {
  try { return (await execute('git', ['-C', cwd, ...args], { timeout: 60000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim() }
  catch (error) { throw new Error(String(error.stderr || error.message).trim().slice(0,1500)) }
}

async function save(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); await rename(tmp, path)
}

/** Only used when a registered project's bridge answers 404 for prune. */
export async function pruneLocal(repoPath) {
  await git(repoPath, ['worktree', 'prune'])
}

/** `WorktreeCreator.prepare` for hosts without a bridge. */
export async function prepareLocal(creator, path, input, key, identity) {
  const rootDir = await creator.resolveRoot()
  await mkdir(join(rootDir, '.requests'), { recursive: true, mode: 0o700 })
  const recordPath = join(rootDir, '.requests', `${key}.json`)
  let record
  try { record = JSON.parse(await readFile(recordPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (record) {
    if (record.identity !== identity) throw new Error('创建请求已用于另一个工作目录。')
    if (record.status !== 'ready') throw new Error(`上次创建未完成，工作目录保留在 ${record.path}；请检查后重新创建。`)
    const actual = await creator.inspect(record.path)
    if (actual.branch !== record.branch) throw new Error('已有 worktree 分支发生变化，请重新选择工作目录。')
    return record.result
  }
  const info = await creator.inspect(path), requested = String(input.branch ?? '').trim()
  const isHead = input.baseRef === undefined || input.baseRef === 'HEAD'
  const base = isHead ? { commit: info.commit, name: info.branch || null } : info.branches.find(row => row.ref === input.baseRef)
  if (!base) throw new Error('起始分支已不存在，请重新选择。')
  const baseBranch = base.name ?? (info.branch || null)
  const mergePolicy = normalizeMergePolicy(input.mergePolicy ?? input.merge_policy)
  const branch = requested || `kode/${basename(info.repository).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0,40) || 'work'}-${key.slice(0,8)}`
  if (branch.length > 200 || branch.startsWith('-') || /[\x00-\x1f]/.test(branch)) throw new Error('请输入有效的 Git 分支名称。')
  await git(info.repository, ['check-ref-format', '--branch', branch])
  const destination = join(rootDir, `${basename(info.repository).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0,50) || 'work'}-${key.slice(0,12)}`)
  record = { identity, status: 'creating', path: destination, branch, baseBranch, baseCommit: base.commit, mergePolicy, repository: info.repository }
  await save(recordPath, record)
  try {
    await git(info.repository, ['worktree', 'add', '-b', branch, '--', destination, base.commit])
    const result = { path: await realpath(destination), branch, baseBranch, baseCommit: base.commit, mergePolicy, repository: info.repository }
    await save(recordPath, { ...record, status: 'ready', result }); return result
  } catch (error) { await save(recordPath, { ...record, status: 'failed' }); throw error }
}
