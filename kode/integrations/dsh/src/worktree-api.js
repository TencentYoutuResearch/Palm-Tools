import { admitHostRequest } from './host-admission.js'
/** Owner-only creation of a fresh checkout; existing worktrees and uncommitted files are never moved. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { rememberWorktreeProject } from './worktree-projects.js'
const execute = promisify(execFile)
export const DEFAULT_WORKTREE_ROOT = join(homedir(), '.local/share/kode/worktrees')
export function expandWorktreeRoot(value, fallback = DEFAULT_WORKTREE_ROOT) {
  if (typeof value !== 'string' || !value.trim()) return fallback
  const trimmed = value.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
  return resolve(trimmed)
}
function normalizeMergePolicy(value) {
  if (value === undefined || value === null || value === '' || value === 'sync_primary') return 'sync_primary'
  if (value === 'mr_only') return 'mr_only'
  throw new Error('无效的 worktree 合回策略。')
}
function isEphemeralTmpDir(path) {
  return /^(\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/.test(String(path ?? ''))
}
async function git(cwd, args) {
  try { return (await execute('git', ['-C', cwd, ...args], { timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim() }
  catch (error) { throw new Error(String(error.stderr || error.message).trim().slice(0,1500)) }
}
async function save(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); await rename(tmp, path)
}
async function readJsonBody(req, maxBytes = 16384) {
  let text = ''
  for await (const part of req) {
    text += part
    if (Buffer.byteLength(text) > maxBytes) throw Object.assign(new Error('Request too large'), { httpStatus: 413 })
  }
  return text ? JSON.parse(text) : {}
}
export class WorktreeCreator {
  constructor(root, options = {}) {
    const asOptions = root && typeof root === 'object' ? root : options
    const explicit = typeof root === 'string' && root.trim() ? root : asOptions?.worktreeDirectory
    this.explicitRoot = typeof explicit === 'string' && explicit.trim() ? expandWorktreeRoot(explicit) : null
    this.root = this.explicitRoot ?? DEFAULT_WORKTREE_ROOT
    this.backendClient = asOptions?.backendClient ?? null
    this.jobs = new Map()
    this.closed = false
  }
  async close() { this.closed = true; await Promise.allSettled([...this.jobs.values()].map(job => job.promise)) }
  async resolveRoot() {
    if (this.explicitRoot) return this.explicitRoot
    if (this.backendClient) {
      try {
        const ledger = await this.backendClient.call('/api/v1/messaging/worktrees')
        if (typeof ledger?.effective_root_dir === 'string' && ledger.effective_root_dir.trim()) {
          return expandWorktreeRoot(ledger.effective_root_dir)
        }
      } catch {}
      try {
        const settings = await this.backendClient.call('/api/v1/messaging/integrations')
        if (typeof settings?.worktree_root_dir === 'string' && settings.worktree_root_dir.trim()) {
          return expandWorktreeRoot(settings.worktree_root_dir)
        }
      } catch {}
    }
    return this.root
  }
  async inspect(path) {
    const cwd = await realpath(path)
    const repository = await git(cwd, ['rev-parse', '--show-toplevel'])
    const commit = await git(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
    const branch = await git(repository, ['branch', '--show-current'])
    const refs = await git(repository, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', 'refs/heads', 'refs/remotes'])
    const branches = refs.split('\n').filter(Boolean).flatMap(line => {
      const [ref, commit, symbolic] = line.split('\t')
      return symbolic ? [] : [{ ref, name: ref.replace(/^refs\/(heads|remotes)\//, ''), commit }]
    })
    return { repository, commit, branch, branches }
  }
  create(path, input = {}) {
    if (this.closed) return Promise.reject(new Error('Host is stopping'))
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(input.requestId ?? '')) return Promise.reject(new Error('无效的 worktree 创建请求。'))
    let mergePolicy
    try { mergePolicy = normalizeMergePolicy(input.mergePolicy ?? input.merge_policy) }
    catch (error) { return Promise.reject(error) }
    const key = createHash('sha256').update(input.requestId).digest('hex')
    const identity = JSON.stringify([
      resolve(path),
      String(input.branch ?? '').trim(),
      ...(input.baseRef && input.baseRef !== 'HEAD' ? [input.baseRef] : []),
      ...(mergePolicy !== 'sync_primary' ? [mergePolicy] : []),
    ])
    if (this.jobs.has(key)) {
      const job = this.jobs.get(key)
      return job.identity === identity ? job.promise : Promise.reject(new Error('创建请求已用于另一个工作目录。'))
    }
    const promise = this.createWithFallback(path, { ...input, mergePolicy }, key, identity).finally(() => this.jobs.delete(key))
    this.jobs.set(key, { identity, promise }); return promise
  }
  async createWithFallback(path, input, key, identity) {
    if (this.backendClient && !this.explicitRoot) {
      try {
        const requested = String(input.branch ?? '').trim()
        const payload = {
          repo_path: await realpath(path),
          ...(requested ? { branch: requested } : {}),
          ...(input.baseRef ? { base_ref: input.baseRef } : {}),
          merge_policy: input.mergePolicy,
          ...(input.ownerSessionId ?? input.owner_session_id ? { owner_session_id: input.ownerSessionId ?? input.owner_session_id } : {}),
          ...(input.taskId ?? input.task_id ? { task_id: input.taskId ?? input.task_id } : {}),
          ...(input.purpose ? { purpose: input.purpose } : {}),
          request_id: input.requestId,
        }
        const remote = await this.backendClient.call('/api/v1/messaging/worktrees/create', payload)
        return {
          ...remote,
          path: remote.path ?? remote.worktree?.path,
          branch: remote.branch ?? remote.worktree?.branch,
          baseBranch: remote.base_branch ?? remote.baseBranch ?? remote.worktree?.base_branch ?? null,
          baseCommit: remote.base_commit ?? remote.baseCommit ?? remote.worktree?.base_commit,
          mergePolicy: remote.worktree?.merge_policy ?? remote.merge_policy ?? remote.mergePolicy ?? input.mergePolicy,
          repository: typeof remote.repository === 'string'
            ? remote.repository
            : (remote.repository?.primary_path ?? remote.worktree?.primary_path ?? payload.repo_path),
        }
      } catch (error) {
        if (error?.status !== 404) throw error
      }
    }
    return this.prepare(path, input, key, identity)
  }
  async prepare(path, input, key, identity) {
    const rootDir = await this.resolveRoot()
    await mkdir(join(rootDir, '.requests'), { recursive: true, mode: 0o700 })
    const recordPath = join(rootDir, '.requests', `${key}.json`)
    let record
    try { record = JSON.parse(await readFile(recordPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (record) {
      if (record.identity !== identity) throw new Error('创建请求已用于另一个工作目录。')
      if (record.status !== 'ready') throw new Error(`上次创建未完成，工作目录保留在 ${record.path}；请检查后重新创建。`)
      const actual = await this.inspect(record.path)
      if (actual.branch !== record.branch) throw new Error('已有 worktree 分支发生变化，请重新选择工作目录。')
      return record.result
    }
    const info = await this.inspect(path), requested = String(input.branch ?? '').trim()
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
  async inspectLedgerFallback({ workspaces = [], repo } = {}) {
    const effectiveRootDir = await this.resolveRoot()
    let rawSettings = null
    if (this.backendClient) {
      try { rawSettings = await this.backendClient.call('/api/v1/messaging/integrations') } catch {}
    }
    const settings = {
      worktree_root_dir: typeof rawSettings?.worktree_root_dir === 'string' ? rawSettings.worktree_root_dir : '',
      worktree_auto_cleanup: rawSettings?.worktree_auto_cleanup ?? true,
      worktree_cleanup_ttl_hours: Number(rawSettings?.worktree_cleanup_ttl_hours ?? 72) || 72,
      worktree_auto_prune: rawSettings?.worktree_auto_prune ?? true,
    }
    const candidates = repo ? [repo] : workspaces.map(row => row?.path).filter(Boolean)
    const seenCommonDirs = new Set()
    const repositories = []
    for (const candidate of candidates) {
      try {
        const cwd = await realpath(candidate)
        const commonRaw = await git(cwd, ['rev-parse', '--git-common-dir'])
        const commonDir = await realpath(resolve(cwd, commonRaw)).catch(() => resolve(cwd, commonRaw))
        if (seenCommonDirs.has(commonDir)) continue
        seenCommonDirs.add(commonDir)
        const porcelain = await git(cwd, ['worktree', 'list', '--porcelain'])
        const blocks = porcelain.split(/\n\n+/).map(block => block.trim()).filter(Boolean)
        const parsed = blocks.map((block, index) => {
          const entry = { is_primary: index === 0, locked: false, lock_reason: null, prunable: false, prunable_reason: null }
          for (const line of block.split('\n')) {
            if (line.startsWith('worktree ')) entry.path = line.slice(9).trim()
            else if (line.startsWith('HEAD ')) entry.head = line.slice(5).trim()
            else if (line.startsWith('branch ')) entry.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
            else if (line === 'detached') entry.branch = null
            else if (line === 'locked' || line.startsWith('locked ')) { entry.locked = true; entry.lock_reason = line.slice(7).trim() || null }
            else if (line === 'prunable' || line.startsWith('prunable ')) { entry.prunable = true; entry.prunable_reason = line.slice(9).trim() || null }
          }
          return entry
        }).filter(entry => entry.path)
        if (!parsed.length) continue
        const primaryEntry = parsed[0]
        const primaryPath = primaryEntry.path
        const originHead = await git(primaryPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')
        const defaultBranch = originHead ? originHead.replace(/^origin\//, '') : (primaryEntry.branch || 'main')
        const primaryDirtyLines = (await git(primaryPath, ['status', '--porcelain']).catch(() => '')).split('\n').filter(Boolean)
        const dirtyFiles = primaryDirtyLines.map(line => line.slice(3).trim()).filter(Boolean)
        const worktrees = parsed.map(entry => ({
          path: entry.path,
          common_dir: commonDir,
          primary_path: primaryPath,
          is_primary: entry.is_primary,
          is_kode_managed: entry.path.startsWith(effectiveRootDir),
          is_ephemeral_tmp: !entry.is_primary && isEphemeralTmpDir(entry.path),
          branch: entry.branch ?? null,
          head: entry.head ?? null,
          base_branch: defaultBranch,
          base_commit: null,
          merge_policy: 'sync_primary',
          lifecycle: entry.prunable ? 'prunable' : 'active',
          merge_evidence: null,
          primary_synced: false,
          dirty: entry.is_primary ? dirtyFiles.length > 0 : false,
          dirty_count: entry.is_primary ? dirtyFiles.length : 0,
          unpushed_count: 0,
          ahead_of_base: 0,
          behind_base: 0,
          locked: entry.locked,
          lock_reason: entry.lock_reason,
          prunable: entry.prunable,
          prunable_reason: entry.prunable_reason,
          owner_session_id: null,
          session_online: false,
          task_id: null,
          purpose: null,
          mr: null,
          created_at: null,
          updated_at: null,
          cleanable: Boolean(entry.prunable),
          orphan_attention: Boolean(entry.prunable || (!entry.is_primary && isEphemeralTmpDir(entry.path))),
        }))
        const nonPrimary = worktrees.filter(wt => !wt.is_primary)
        repositories.push({
          common_dir: commonDir,
          primary_path: primaryPath,
          default_branch: defaultBranch,
          expected_branch: defaultBranch,
          primary: {
            path: primaryPath,
            branch: primaryEntry.branch ?? null,
            head: primaryEntry.head ?? null,
            dirty: dirtyFiles.length > 0,
            dirty_files: dirtyFiles,
            ahead_upstream: 0,
            behind_upstream: 0,
            branch_drifted: Boolean(primaryEntry.branch && defaultBranch && primaryEntry.branch !== defaultBranch),
            unsynced_merged_count: 0,
          },
          counts: {
            total: nonPrimary.length,
            active: nonPrimary.filter(wt => !wt.prunable).length,
            prunable: nonPrimary.filter(wt => wt.prunable).length,
            ephemeral_tmp: nonPrimary.filter(wt => wt.is_ephemeral_tmp).length,
            merged_unsynced: 0,
            cleanable: nonPrimary.filter(wt => wt.cleanable).length,
          },
          worktrees,
        })
      } catch {
        // Ignore non-git or inaccessible workspaces in local fallback mode.
      }
    }
    return { effective_root_dir: effectiveRootDir, settings, repositories, fallback: true }
  }
}
export function registerWorktreeApi(ctx, config = {}) {
  const creator = new WorktreeCreator(config.worktreeDirectory, { backendClient: config.backendClient })
  const inflightLedgers = new Map()
  const makeSend = res => (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  const disposeLedger = ctx.webServer.register({ kind: 'exact', path: '/api/kode/worktrees/ledger', handler: async (req, res, peer) => {
    const send = makeSend(res)
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return send(405, { error: 'GET required' })
    try {
      const url = new URL(req.url, 'http://localhost')
      const repo = url.searchParams.get('repo')
      const sessionId = url.searchParams.get('sessionId') ?? url.searchParams.get('session_id')
      const cacheKey = `${repo ?? ''}\0${sessionId ?? ''}`
      let pending = inflightLedgers.get(cacheKey)
      if (!pending) {
        pending = (async () => {
          if (config.backendClient) {
            const params = new URLSearchParams()
            if (repo) params.set('repo', repo)
            if (sessionId) params.set('session_id', sessionId)
            const suffix = params.size ? `?${params}` : ''
            try {
              return await config.backendClient.call(`/api/v1/messaging/worktrees${suffix}`)
            } catch (error) {
              if (error?.status !== 404) throw error
            }
          }
          const workspaces = ctx.get('workspaceRegistry')?.list() ?? []
          return await creator.inspectLedgerFallback({ workspaces, repo })
        })().finally(() => {
          inflightLedgers.delete(cacheKey)
        })
        inflightLedgers.set(cacheKey, pending)
      }
      return send(200, await pending)
    } catch (error) {
      return send(400, { error: error.message })
    }
  } })
  const disposeAction = ctx.webServer.register({ kind: 'exact', path: '/api/kode/worktrees/action', handler: async (req, res, peer) => {
    const send = makeSend(res)
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'POST' || !(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return send(405, { error: 'JSON POST required' })
    }
    try {
      const input = await readJsonBody(req, 16384)
      if (!config.backendClient) throw new Error('项目归属存储尚未就绪，请稍后重试。')
      const action = input?.action
      const repoPath = input.repo_path ?? input.repoPath
      const worktreePath = input.worktree_path ?? input.worktreePath
      let endpoint, payload
      if (action === 'policy') {
        endpoint = '/api/v1/messaging/worktrees/policy'
        const mergePolicy = input.merge_policy ?? input.mergePolicy
        if (mergePolicy !== undefined) normalizeMergePolicy(mergePolicy)
        payload = {
          ...(worktreePath ? { worktree_path: worktreePath } : {}),
          ...(repoPath ? { repo_path: repoPath } : {}),
          ...(mergePolicy ? { merge_policy: mergePolicy } : {}),
          ...(input.base_branch ?? input.baseBranch ? { base_branch: input.base_branch ?? input.baseBranch } : {}),
          ...(input.expected_primary_branch ?? input.expectedPrimaryBranch ? { expected_primary_branch: input.expected_primary_branch ?? input.expectedPrimaryBranch } : {}),
          ...(input.mr ? { mr: input.mr } : {}),
        }
      } else if (action === 'sync-primary') {
        if (!repoPath) throw new Error('缺少仓库主目录路径。')
        endpoint = '/api/v1/messaging/worktrees/sync-primary'
        payload = {
          repo_path: repoPath,
          ...(input.source_ref ?? input.sourceRef ? { source_ref: input.source_ref ?? input.sourceRef } : {}),
        }
      } else if (action === 'cleanup') {
        endpoint = '/api/v1/messaging/worktrees/cleanup'
        payload = {
          ...(repoPath ? { repo_path: repoPath } : {}),
          ...(worktreePath ? { worktree_path: worktreePath } : {}),
          ...(input.prune_only !== undefined || input.pruneOnly !== undefined ? { prune_only: Boolean(input.prune_only ?? input.pruneOnly) } : {}),
          ...(input.confirm_discard !== undefined || input.confirmDiscard !== undefined ? { confirm_discard: Boolean(input.confirm_discard ?? input.confirmDiscard) } : {}),
          ...(input.discard_ignored !== undefined || input.discardIgnored !== undefined ? { discard_ignored: Boolean(input.discard_ignored ?? input.discardIgnored) } : {}),
        }
      } else if (action === 'prune') {
        endpoint = '/api/v1/messaging/worktrees/cleanup'
        payload = {
          ...(repoPath ? { repo_path: repoPath } : {}),
          ...(worktreePath ? { worktree_path: worktreePath } : {}),
          prune_only: true,
        }
      } else {
        return send(400, { error: '未知的 worktree 操作。' })
      }
      try {
        return send(200, await config.backendClient.call(endpoint, payload))
      } catch (error) {
        if (error?.status === 404) {
          if (action === 'prune' || (action === 'cleanup' && payload.prune_only)) {
            const registered = repoPath && (ctx.get('workspaceRegistry')?.list() ?? []).some(row => row.path === repoPath)
            if (registered) {
              await git(repoPath, ['worktree', 'prune'])
              return send(200, { pruned: true, fallback: true })
            }
            return send(200, { pruned: false, fallback: true, supported: false })
          }
          return send(503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', fallback: true, error: '所选主机的 Kode 服务版本较旧，需要更新并重启。' })
        }
        // A bridge that predates `discard_ignored` rejects the field outright.
        if (error?.status === 422 && payload.discard_ignored) {
          return send(503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', fallback: true, error: '所选主机的 Kode 服务版本较旧，不支持连同被忽略文件强制清理，需要更新并重启。' })
        }
        throw error
      }
    } catch (error) {
      return send(error?.httpStatus ?? (error?.status >= 400 && error?.status < 600 ? error.status : 400), {
        error: error.message,
        ...(Array.isArray(error?.conflicting_dirty_files) ? { conflicting_dirty_files: error.conflicting_dirty_files } : {}),
      })
    }
  } })
  const disposeWorktrees = ctx.webServer.register({ kind: 'exact', path: '/api/kode/worktrees', handler: async (req, res, peer) => {
    const send = makeSend(res)
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    try {
      let input
      if (req.method === 'GET') input = { workspaceId: new URL(req.url, 'http://localhost').searchParams.get('workspaceId') }
      else if (req.method === 'POST' && (req.headers['content-type'] ?? '').startsWith('application/json')) {
        input = await readJsonBody(req, 8192)
      } else return send(405, { error: 'GET or JSON POST required' })
      const workspace = ctx.get('workspaceRegistry')?.list().find(row => row.id === input.workspaceId)
      if (!workspace) throw new Error('请选择当前执行主机上已注册的项目。')
      if (req.method === 'GET') return send(200, await creator.inspect(workspace.path))
      if (!config.backendClient) throw new Error('项目归属存储尚未就绪，请稍后重试。')
      const result = await creator.create(workspace.path, input)
      const checkout = await ctx.get('workspaceRegistry').create(result.path)
      const parents = await rememberWorktreeProject(config.backendClient, checkout.id, workspace.id)
      send(200, { ...result, workspaceId: checkout.id, projectId: parents[checkout.id] })
    } catch (error) { send(error?.httpStatus ?? 400, { error: error.message }) }
  } })
  return async () => { disposeLedger(); disposeAction(); disposeWorktrees(); await creator.close() }
}
