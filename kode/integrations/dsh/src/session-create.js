/** Model-facing session creation. The Host owns admission; the Kode backend owns idempotency. */
import { randomUUID, createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { BackendDocument } from './backend-state.js'
import { profileRoute } from './agent-profiles.js'
import { resolveDefaultSelection } from './model-alias.js'
import { appendFastPreference } from './model-fast.js'

function parseWorktreeInput(raw) {
  if (raw === undefined || raw === false || raw === null) return null
  if (raw === true) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid worktree options')
  const branch = typeof raw.branch === 'string' && raw.branch.trim() ? required(raw.branch, 'worktree.branch', 200) : undefined
  const base_branch = typeof raw.base_branch === 'string' && raw.base_branch.trim() ? required(raw.base_branch, 'worktree.base_branch', 200) : undefined
  const merge_policy = raw.merge_policy === undefined ? undefined : required(raw.merge_policy, 'worktree.merge_policy', 32)
  if (merge_policy && !['sync_primary', 'mr_only'].includes(merge_policy)) throw new Error('worktree.merge_policy must be sync_primary or mr_only')
  const purpose = typeof raw.purpose === 'string' && raw.purpose.trim() ? required(raw.purpose, 'worktree.purpose', 120) : undefined
  return {
    ...(branch ? { branch } : {}),
    ...(base_branch ? { base_branch } : {}),
    ...(merge_policy ? { merge_policy } : {}),
    ...(purpose ? { purpose } : {}),
  }
}

const maxTitleWords = 4
const titleWords = new Intl.Segmenter(undefined, { granularity: 'word' })
const defaultTitlePrompt = 'Summarize the task as Intent-Detail. Use Feat for changes or new work, Bug for diagnosis or fixes, and MR for pull or merge request work. Choose a specific detail. Examples: Feat-Session Panel, Bug-SSH Workspace Resume, MR-Review Mobile Sync.'

export function sessionNamingPolicy(settings) {
  return { prompt: settings?.session_naming_prompt?.trim() || defaultTitlePrompt, maxWords: maxTitleWords }
}

export function shortenGeneratedTitle(title) {
  const words = Array.from(titleWords.segment(title)).filter(segment => segment.isWordLike)
  if (!words.length) return ''
  if (words.length <= maxTitleWords) return title
  const last = words[maxTitleWords - 1]
  return title.slice(0, last.index + last.segment.length)
}

function validateAgentTitle(title) {
  const count = Array.from(titleWords.segment(title)).filter(segment => segment.isWordLike).length
  if (count < 1 || count > maxTitleWords || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
    throw new Error(`Use a single-line session title with 1–${maxTitleWords} words including any intent prefix. Read sessionNaming from kode_sessions_list and revise the title.`)
  }
}

const required = (value, name, max = 4096) => { if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`Invalid ${name}`); return value.trim() }
export function installSessionCreator(ctx, backend, nodeId) {
  const document = new BackendDocument(backend, 'session-index')
  let chain = Promise.resolve()
  const update = operation => {
    const task = chain.then(async () => {
      for (let retry = 0; retry < 4; retry++) {
        const state = await document.read() ?? { version: 1 }
        state.creations ??= {}
        const result = operation(state)
        try { await document.write(state); return result } catch (error) { if (retry === 3 || !/configuration changed/.test(error.message)) throw error }
      }
    }); chain = task.catch(() => {}); return task
  }
  const jobs = new Map()
  const create = (input, source) => {
    const title = required(input.title, 'title', 160), task = required(input.task, 'task', 64000)
    const key = createHash('sha256').update(`${source?.id ?? input.requester ?? 'owner'}:${required(input.idempotency_key, 'idempotency key', 160)}`).digest('hex')
    const modelRequest = input.model === undefined ? undefined : required(input.model, 'model', 256)
    const worktreeRequest = parseWorktreeInput(input.worktree)
    const identity = { title, task, cwd: input.cwd, workspace: input.workspace, workspace_id: input.workspace_id, agent: input.agent, permission: input.permission, initial_message_source: input.initial_message_source }
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const fingerprint = digest({ ...identity, model: modelRequest, ...(worktreeRequest ? { worktree: worktreeRequest } : {}) })
    const running = jobs.get(key)
    if (running) {
      if (running.fingerprint !== fingerprint) return Promise.reject(new Error('Creation key already belongs to a different task'))
      return running.operation
    }
    const operation = (async () => {
      const record = await update(state => {
        const prior = state.creations[key]
        if (!prior && (source || input.requester)) validateAgentTitle(title)
        if (prior && prior.fingerprint !== fingerprint) {
          // Older tools could not express model. Only an unsubmitted legacy
          // request may add it while retaining the original session/input IDs.
          if (prior.requestVersion !== 2 && prior.stage === 'prepared' && !prior.result && prior.fingerprint === digest(identity)) {
            prior.fingerprint = fingerprint
          } else throw new Error('Creation key already belongs to a different task')
        }
        if (prior) prior.requestVersion = 2
        return state.creations[key] ??= { sessionId: `session-${randomUUID()}`, fingerprint, requestVersion: 2, stage: 'prepared', inputId: randomUUID() }
      })
      if (record.result) return record.result
      if (record.stage === 'submitting') throw new Error('Session task submission outcome is uncertain; inspect the saved session before retrying')
      const runtime = ctx.get('kodeAgents')
      if (!runtime) throw new Error('Agent runtime is still starting; retry after Host initialization')
      await runtime.profiles.reload?.()
      const profiles = (runtime.appearance?.profilesView() ?? runtime.profiles.list()).filter(profile => runtime.hasRuntime(profile.type))
      const wanted = input.agent?.trim().toLocaleLowerCase()
      const sensitive = wanted && profiles.filter(profile => profile.id === input.agent || profile.name === input.agent)
      const exact = wanted && (sensitive.length ? sensitive : profiles.filter(profile => profile.name.toLocaleLowerCase() === wanted))
      const matches = wanted ? exact.length ? exact : profiles.filter(profile => profile.name.toLocaleLowerCase().includes(wanted)) : []
      if (wanted && matches.length !== 1) throw new Error(`Agent configuration is ${matches.length ? 'ambiguous' : 'unavailable'}; available names: ${profiles.map(profile => profile.name).join(', ')}`)
      const inherited = source && runtime.profiles.binding(source.id)?.profile
      const profile = matches[0] ?? (inherited && runtime.hasRuntime(inherited.type) ? inherited : profiles.find(profile => profile.id === runtime.profiles.defaultProfileId) ?? profiles.find(profile => profile.type === 'codex') ?? profiles[0])
      if (!profile) throw new Error('No installed Agent runtime is available')
      let workspace
      const registry = ctx.get('workspaceRegistry')
      if (!registry) throw new Error('Kode workspace catalog is not ready')
      if (input.workspace_id) {
        workspace = registry.get(input.workspace_id)
        if (!workspace) throw new Error('Workspace does not exist on this execution Host')
      }
      const requested = input.workspace ?? input.cwd
      if (requested) {
        const candidates = registry.list().filter(row => row.title === requested || row.path === requested || row.id === requested)
        if (workspace) {
          const match = candidates.some(row => row.id === workspace.id) || (isAbsolute(requested) && (await registry.resolveByPath(requested))?.id === workspace.id)
          if (!match) throw new Error('Workspace name/path and identity refer to different execution workspaces')
        } else {
          if (candidates.length === 1) workspace = candidates[0]
          else if (isAbsolute(requested)) workspace = await registry.resolveByPath(requested)
          if (!workspace || candidates.length > 1) throw new Error('Workspace is ambiguous or unavailable on this execution Host; choose a listed Kode workspace')
        }
      }
      if (!workspace && source?.session.header.cwd) workspace = registry.list().find(row => row.path === source.session.header.cwd)
      if (!workspace && registry.list().length === 1) workspace = registry.list()[0]
      if (!workspace) throw new Error(`Select a Kode workspace on this Host. Available workspaces: ${registry.list().map(row => `${row.title} (${row.path})`).join(', ') || 'none; create a workspace first'}`)
      const policy = source?.ctx.get('sandboxPolicy')?.resolve({ session: source.session })
      const mode = input.permission ?? policy?.mode ?? 'workspace-write'
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(mode)) throw new Error('Unknown permission mode')
      if (mode === 'danger-full-access' && policy?.mode !== 'danger-full-access') throw new Error('New sessions cannot escalate the caller permission')
      const provider = profileRoute(profile.id)
      const preference = modelRequest ? { model: modelRequest } : record.selection ?? (record.model ? { model: record.model } : runtime.profiles.defaultModelFor?.(profile.id))
      const modelHint = preference?.model ?? record.model ?? profile.defaultModel
      const models = (await runtime.adapter.listModels(provider, profile, modelHint)).filter(row => row.id !== 'default')
      const selection = resolveDefaultSelection(models, preference, record.model ?? profile.defaultModel), model = selection.model
      const selectedModel = models.find(row => row.id === model), route = { provider, model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) }
      await update(state => { state.creations[key].model = model; state.creations[key].selection = selection })
      let launchWorkspace = workspace
      let worktreeMeta
      if (worktreeRequest) {
        const wtCreated = await backend.call('/api/v1/messaging/worktrees/create', {
          repo_path: workspace.path,
          ...(worktreeRequest.branch ? { branch: worktreeRequest.branch } : {}),
          ...(worktreeRequest.base_branch ? { base_ref: worktreeRequest.base_branch } : {}),
          ...(worktreeRequest.merge_policy ? { merge_policy: worktreeRequest.merge_policy } : {}),
          source: 'dsh',
          purpose: worktreeRequest.purpose ?? title,
          owner_session_id: record.sessionId,
          ...(input.task_id ? { task_id: input.task_id } : {}),
          request_id: `sc-${key.slice(0, 32)}`,
        })
        const wtPath = wtCreated.path ?? wtCreated.worktree?.path
        if (!wtPath) throw new Error('Backend did not return a worktree path')
        const checkout = (await registry.resolveByPath?.(wtPath)) ?? await registry.create(wtPath)
        await update(state => {
          const parents = state.worktreeParents ?? {}
          let rootId = workspace.id
          const seen = new Set([checkout.id])
          while (parents[rootId] && !seen.has(rootId)) { seen.add(rootId); rootId = parents[rootId] }
          if (rootId !== checkout.id) {
            state.worktreeParents = { ...parents, [checkout.id]: rootId }
          }
        })
        launchWorkspace = checkout
        worktreeMeta = {
          path: wtPath,
          branch: wtCreated.branch ?? wtCreated.worktree?.branch ?? null,
          base_branch: wtCreated.base_branch ?? wtCreated.worktree?.base_branch ?? null,
          merge_policy: wtCreated.worktree?.merge_policy ?? worktreeRequest.merge_policy ?? 'sync_primary',
        }
      }
      const controller = ctx.get('sessionController')
      if (registry.archivedSessionIds?.includes(record.sessionId)) throw new Error('The partial session was archived; inspect it before retrying')
      // Reuse partial sessions directly: controller.create may mint another ID
      // when an existing session is no longer considered a blank composition.
      const existing = ctx.get('agents')?.get(record.sessionId)
        ?? (await controller.list?.({}))?.items?.find(row => row.sessionId === record.sessionId)
      const result = existing ? { sessionId: record.sessionId }
        : await controller.create({ sessionId: record.sessionId, agentPreset: 'kode-native', workspaceId: launchWorkspace.id })
      if (result.sessionId !== record.sessionId) throw new Error('Session identity changed; refusing to start an unrelated conversation')
      const { agent: resolved, error } = await controller.resolveAgent(result.sessionId)
      if (error) throw new Error(error.message)
      if (resolved.session.header.cwd !== launchWorkspace.path) throw new Error('Partial session belongs to a different workspace')
      if (resolved.status === 'running' || resolved.session.snapshotEvents?.().some(event => ['turn/start', 'request/header', 'user/message'].includes(event.type))) {
        throw new Error('Partial session already has activity; inspect it before retrying task submission')
      }
      ctx.get('permissionPresets')?.set(resolved.session, mode)
      let agent = resolved
      if (typeof agent.selectModel !== 'function') {
        const factory = ctx.get('kodeNativeFactory')
        if (!factory?.promote) throw new Error('Kode Agent executor is not ready; retry this creation key after Host initialization')
        agent = await factory.promote(agent, route)
        ctx.get('permissionPresets')?.set(agent.session, mode)
      }
      agent.selectModel(route)
      if (selection.fast !== undefined && selectedModel.fastCapability.transport !== 'model-variant') appendFastPreference(agent.session, route, selection.fast, selectedModel.fastCapability.tier)
      await runtime.profiles.bind(agent.id, profile.id); runtime.recordBinding(agent, profile)
      await ctx.get('sessionController').rename({ sessionId: agent.id, title })
      const delegated = Boolean(source || input.requester)
      await update(state => { state.creations[key].stage = delegated ? 'ready' : 'submitting' })
      if (!delegated) agent.followup({ id: record.inputId, role: 'user', source: { kind: input.initial_message_source ?? 'user' }, content: [{ type: 'text', text: task }] })
      await agent.ctx.sessions.flush(agent.session)
      const created = {
        address: { node_id: nodeId, session_id: agent.id },
        title,
        agent: profile.name,
        model,
        workspace: { id: launchWorkspace.id, name: launchWorkspace.title, path: launchWorkspace.path },
        cwd: agent.session.header.cwd,
        ...(worktreeMeta ? { worktree: worktreeMeta } : {}),
        status: delegated ? 'ready' : 'started',
      }
      await update(state => { state.creations[key].stage = created.status; state.creations[key].result = created })
      return created
    })().finally(() => jobs.delete(key))
    jobs.set(key, { operation, fingerprint }); return operation
  }
  ctx.provide('kodeSessionCreator', { create })
  ctx.effect(() => () => Promise.allSettled([...jobs.values()].map(job => job.operation)), 'kode.session-create')
}
