import { OWNER_BROWSER_INPUT } from './browser-agent-broker.js'
import { appendPluginRecord } from './session-store-compat.js'
/** Model-facing session creation. The Host owns admission; the Kode backend owns idempotency. */
import { randomUUID, createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { BackendDocument, isDocumentUnsupportedError } from './backend-state.js'
import { requireProfileExecutable } from './agent-defaults.js'
import { profileRoute } from './agent-profiles.js'
import { creationModelPreference, resolveDefaultSelection } from './model-alias.js'
import { appendFastPreference } from './model-fast.js'
import { appendModelConfigPreference } from './model-config.js'
import { recordBotMainPrompt } from './bot-main-prompt.js'
import { readDelegationRoles, catalogDelegationRoles, roleSelection } from './delegation-roles.js'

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
export function roleCatalogSummary(roles) {
  const entries = []
  for (const role of roles) {
    const targetKind = role.target_kind ?? role.targetKind ?? 'agent'
    const entry = targetKind === 'bot'
      ? {
          id: role.id,
          name: role.name,
          description: (role.description ?? '').slice(0, 160),
          target_kind: 'bot',
          bot_id: role.bot_id ?? role.botId,
          ...(role.bot_name ? { bot_name: role.bot_name } : {}),
          bot_session_mode: role.bot_session_mode ?? role.botSessionMode ?? 'child',
          ...(role.bot_status ? { bot_status: role.bot_status } : {}),
        }
      : {
          id: role.id,
          name: role.name,
          description: (role.description ?? '').slice(0, 160),
          target_kind: 'agent',
          agent: role.agent,
          model: role.model,
          reasoningEffort: role.reasoningEffort,
          fast: role.fast,
          modelConfig: role.modelConfig,
        }
    if (JSON.stringify([...entries, entry]).length > 2048) break
    entries.push(entry)
  }
  return entries.length ? ' Configured examples: ' + JSON.stringify(entries) + '. Consult kode_sessions_list for current choices.' : ''
}

export function requestedRoleId(input) {
  if (input.role_id !== undefined && input.bot_id !== undefined) throw new Error('role_id cannot be combined with bot_id.')
  if (input.reasoning_effort !== undefined && input.model === undefined && input.role_id === undefined) throw new Error('reasoning_effort requires an explicit model')
  if (input.role_id === undefined) return
  if (['agent', 'model', 'reasoning_effort', 'fast', 'model_config', 'modelConfig'].some(key => input[key] !== undefined)) throw new Error('Use role_id alone or specify agent, model and reasoning_effort explicitly.')
  return required(input.role_id, 'role_id', 160)
}

export function requestedBotTarget(input) {
  if (input.bot_session_mode !== undefined && !['child', 'main'].includes(input.bot_session_mode)) {
    throw new Error("bot_session_mode must be 'child' or 'main'.")
  }
  if (input.bot_id === undefined) return undefined
  if (input.role_id !== undefined) throw new Error('role_id cannot be combined with bot_id.')
  if (['agent', 'model', 'reasoning_effort', 'fast', 'model_config', 'modelConfig'].some(key => input[key] !== undefined)) {
    throw new Error('Use bot_id alone without agent, model or model options.')
  }
  return {
    botId: required(input.bot_id, 'bot_id', 160),
    botSessionMode: input.bot_session_mode ?? 'child',
  }
}

// A forwarded role is a snapshot of the originating Host's configuration.
// Only these routing fields cross the owner-authenticated SSH endpoint.
function roleRoute(role, roleId) {
  if (!role || role.id !== roleId) throw new Error('Delegation role unavailable; read delegationRoles from kode_sessions_list.')
  const model = role.model === undefined ? undefined : required(role.model, 'model', 256)
  const reasoningEffort = role.reasoningEffort === undefined ? undefined : required(role.reasoningEffort, 'reasoning_effort', 64)
  if (['permissionCeiling', 'readOnly', 'maxDepth', 'maxChildren'].some(key => role[key] !== undefined)) throw new Error('This delegation role requires the local Kode permission gate.')
  return { id: roleId, profileId: required(role.profileId, 'profileId', 160), ...roleSelection({ ...role, model, reasoningEffort }) }
}

// A custom CLI can hide a built-in from the picker while saved roles still reference its ID.
function roleProfiles(runtime) {
  const visible = runtime.appearance?.profilesView()
  if (!visible) return runtime.profiles.list()
  const ids = new Set(visible.map(profile => profile.id))
  return visible.concat(runtime.profiles.list().filter(profile => profile.id.startsWith('builtin-') && !ids.has(profile.id)))
}

export function installSessionCreator(ctx, backend, nodeId) {
  const document = new BackendDocument(backend, 'session-index')
  const catalogForRoles = async (rawRoles, { defaultEnabled = false, bots = null, ownerBotId = null } = {}) => {
    const runtime = ctx.get('kodeAgents')
    if (!runtime || !Array.isArray(rawRoles)) return []
    const normalized = defaultEnabled
      ? rawRoles.map(role => (role && typeof role === 'object' ? { ...role, enabled: role.enabled ?? true } : role))
      : rawRoles
    if (!normalized.some(role => role?.enabled)) return []
    await runtime.profiles.reload?.()
    const profiles = roleProfiles(runtime)
    let resolvedBots = bots
    const needsBotLookup = resolvedBots === null && normalized.some(role =>
      role?.enabled && (role.targetKind === 'bot' || role.target_kind === 'bot') && role.bot_status === undefined)
    if (needsBotLookup) {
      resolvedBots = await backend.call('/api/v1/messaging/workbench/bots')
        .then(roster => Array.isArray(roster?.bots) ? roster.bots : [])
        .catch(() => null)
    }
    return catalogDelegationRoles(normalized, profiles.filter(profile => runtime.hasRuntime(profile.type)), {
      bots: resolvedBots,
      ownerBotId,
    })
  }
  const readCallerCatalog = async callerId => {
    if (!callerId) return undefined
    const messagingTools = ctx.get?.('kodeMessagingTools')
    if (typeof messagingTools?.readCatalog === 'function') {
      try { return await messagingTools.readCatalog(callerId) } catch { return undefined }
    }
    return undefined
  }
  const catalog = async (options = {}) => {
    if (Array.isArray(options?.roles)) return catalogForRoles(options.roles, { defaultEnabled: true, bots: options.bots ?? null, ownerBotId: options.ownerBotId ?? null })
    const callerCatalog = options?.callerCatalog ?? (options?.callerId ? await readCallerCatalog(options.callerId) : undefined)
    if (callerCatalog?.delegationEnabled === false) return []
    if (Array.isArray(callerCatalog?.delegationRoles)) {
      return catalogForRoles(callerCatalog.delegationRoles, {
        defaultEnabled: true,
        bots: null,
        ownerBotId: callerCatalog.botId ?? null,
      })
    }
    const runtime = ctx.get('kodeAgents')
    if (!runtime) return []
    let roles
    try { ({ roles } = await readDelegationRoles(backend)) } catch (error) {
      if (isDocumentUnsupportedError(error)) return []
      throw error
    }
    return catalogForRoles(roles)
  }
  const findRole = async (roleId, callerOptions) => roleRoute((await catalog(callerOptions)).find(role => role.id === roleId), roleId)
  const creationKey = (caller, key) => createHash('sha256').update(`${caller}:${required(key, 'idempotency key', 160)}`).digest('hex')
  let chain = Promise.resolve()
  const update = operation => {
    const task = chain.then(async () => {
      for (let retry = 0; retry < 4; retry++) {
        const state = await document.read() ?? { version: 1 }
        state.creations ??= {}
        const result = await operation(state)
        try { await document.write(state); return result } catch (error) { if (retry === 3 || !/configuration changed/.test(error.message)) throw error }
      }
    }); chain = task.catch(() => {}); return task
  }
  const roleForRemote = (input, caller, host) => {
    const roleId = requestedRoleId(input)
    const key = creationKey(caller, input.idempotency_key)
    return update(async state => {
      if (state.creations[key]) throw new Error('Creation key already belongs to a local task')
      state.forwardedRoleRoutes ??= {}
      const prior = state.forwardedRoleRoutes[key]
      if (prior && (prior.host !== host || prior.role.id !== roleId)) throw new Error('Creation key already belongs to a different role or Host')
      if (prior) return prior.role
      const role = await findRole(roleId, { callerId: caller })
      state.forwardedRoleRoutes[key] = { host, role }
      return role
    })
  }
  const jobs = new Map()
  const create = (input, source, forwardedRole, { ownerInteractive = false } = {}) => {
    const title = required(input.title, 'title', 160), task = required(input.task, 'task', 64000)
    const key = creationKey(source?.id ?? input.requester ?? 'owner', input.idempotency_key)
    const roleId = requestedRoleId(input)
    const modelRequest = input.model === undefined ? undefined : required(input.model, 'model', 256)
    const effortRequest = input.reasoning_effort === undefined ? undefined : required(input.reasoning_effort, 'reasoning_effort', 64)
    if (forwardedRole !== undefined && (!roleId || source)) throw new Error('Invalid forwarded delegation role')
    const worktreeRequest = parseWorktreeInput(input.worktree)
    const identity = { title, task, cwd: input.cwd, workspace: input.workspace, workspace_id: input.workspace_id, agent: input.agent, permission: input.permission, initial_message_source: input.initial_message_source }
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const fingerprint = digest({ ...identity, model: modelRequest, ...(roleId ? { roleId } : {}), ...(effortRequest ? { reasoningEffort: effortRequest } : {}), ...(worktreeRequest ? { worktree: worktreeRequest } : {}), ...(input.bot_main_prompt ? { botMainPrompt: input.bot_main_prompt } : {}) })
    const running = jobs.get(key)
    if (running) {
      if (running.fingerprint !== fingerprint) return Promise.reject(new Error('Creation key already belongs to a different task'))
      return running.operation
    }
    const operation = (async () => {
      const record = await update(async state => {
        if (state.forwardedRoleRoutes?.[key]) throw new Error('Creation key already belongs to a different Host')
        const prior = state.creations[key]
        if (!prior && (source || input.requester)) validateAgentTitle(title)
        if (prior && prior.fingerprint !== fingerprint) {
          // Older tools could not express model. Only an unsubmitted legacy
          // request may add it while retaining the original session/input IDs.
          if (!roleId && !effortRequest && prior.requestVersion !== 2 && prior.stage === 'prepared' && !prior.result && prior.fingerprint === digest(identity)) {
            prior.fingerprint = fingerprint
          } else throw new Error('Creation key already belongs to a different task')
        }
        if (prior) { prior.requestVersion = 2; return prior }
        const role = roleId && (forwardedRole === undefined
          ? await findRole(roleId, { callerId: source?.id, callerCatalog: Array.isArray(input.delegationRoles) ? { delegationRoles: input.delegationRoles } : undefined })
          : roleRoute(forwardedRole, roleId))
        return state.creations[key] = { sessionId: `session-${randomUUID()}`, fingerprint, requestVersion: 2, stage: 'prepared', inputId: randomUUID(), ...(role ? { role } : {}) }
      })
      if (record.result) return record.result
      if (record.stage === 'submitting') throw new Error('Session task submission outcome is uncertain; inspect the saved session before retrying')
      const runtime = ctx.get('kodeAgents')
      if (!runtime) throw new Error('Agent runtime is still starting; retry after Host initialization')
      let previousBinding = runtime.profiles.binding?.(record.sessionId)
      if (!previousBinding) {
        await runtime.profiles.reload?.()
        previousBinding = runtime.profiles.binding?.(record.sessionId)
      }
      const profiles = (record.role ? roleProfiles(runtime) : runtime.appearance?.profilesView() ?? runtime.profiles.list()).filter(profile => runtime.hasRuntime(profile.type))
      const wanted = input.agent?.trim().toLocaleLowerCase()
      const sensitive = wanted && profiles.filter(profile => profile.id === input.agent || profile.name === input.agent)
      const exact = wanted && (sensitive.length ? sensitive : profiles.filter(profile => profile.name.toLocaleLowerCase() === wanted))
      const matches = wanted ? exact.length ? exact : profiles.filter(profile => profile.name.toLocaleLowerCase().includes(wanted)) : []
      if (!previousBinding && wanted && matches.length !== 1) throw new Error(`Agent configuration is ${matches.length ? 'ambiguous' : 'unavailable'}; available names: ${profiles.map(profile => profile.name).join(', ')}`)
      const inherited = source && runtime.profiles.binding?.(source.id)?.profile
      const configuredId = runtime.profiles.defaultProfileId
      const defaultId = runtime.profiles.usesSharedRegistry ? runtime.profiles.defaultLaunchProfile()?.id : configuredId
      const defaultProfile = defaultId ? runtime.profiles.get?.(defaultId) ?? profiles.find(profile => profile.id === defaultId)
        : runtime.profiles.usesSharedRegistry ? undefined : profiles.find(profile => profile.type === 'codex') ?? profiles[0]
      const profile = previousBinding?.profile ?? (record.role ? profiles.find(row => row.id === record.role.profileId)
        : matches[0] ?? (runtime.profiles.usesSharedRegistry || configuredId ? defaultProfile
          : inherited && runtime.hasRuntime(inherited.type) ? inherited : defaultProfile))
      if (record.role && !profile) throw new Error('Delegation role Agent configuration unavailable on this execution Host')
      if (!profile || !runtime.hasRuntime(profile.type)) throw new Error('The configured Agent is unavailable on this execution Host')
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
      if (source && mode === 'danger-full-access' && policy?.mode !== 'danger-full-access') throw new Error('New sessions cannot escalate the caller permission')
      if (source && policy?.mode === 'read-only' && mode !== 'read-only') throw new Error('New sessions cannot escalate the caller permission')
      const provider = profileRoute(profile.id)
      if (record.role || effortRequest || runtime.profiles.authorityNodeId) await requireProfileExecutable(profile, workspace.path)
      const requestedModel = record.role?.model ?? modelRequest
      const preference = record.selection ?? creationModelPreference(runtime.profiles.defaultModelFor?.(profile.id),
        requestedModel ?? record.model, record.role?.reasoningEffort ?? effortRequest, record.role)
      const modelHint = preference?.model ?? record.model ?? profile.defaultModel
      const models = (await runtime.adapter.listModels(provider, profile, modelHint, Boolean(modelHint))).filter(row => row.id !== 'default' || row.fastCapability || row.modelConfigOptions?.length)
      let selection
      try {
        selection = resolveDefaultSelection(models, preference, record.model ?? profile.defaultModel, { cursor: profile.type === 'cursor', exact: Boolean(record.role?.model) })
      } catch (error) {
        // The role is a saved route. Name it, so the caller fixes the role
        // instead of retrying the same assignment or guessing a fallback.
        if (!record.role) throw error
        throw new Error(`Delegation role "${record.role.id}" cannot start on this Host: ${error.message} Its model or reasoning effort is no longer advertised; correct the role in the delegation settings before assigning it again.`)
      }
      const model = selection.model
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
        ctx.emit?.('kode/worktree-ledger-invalidated')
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
      // Keep local delegated sessions out of the workspace's blank-session
      // pool until the assignment is accepted by the messaging service.
      if (source && !record.awaitingWorkspaceAttach) {
        await update(state => { state.creations[key].awaitingWorkspaceAttach = true })
      }
      const location = source ? { cwd: launchWorkspace.path } : { workspaceId: launchWorkspace.id }
      // Reuse partial sessions directly: controller.create may mint another ID
      // when an existing session is no longer considered a blank composition.
      const existing = ctx.get('agents')?.get(record.sessionId)
        ?? (await controller.list?.({}))?.items?.find(row => row.sessionId === record.sessionId)
      const result = existing ? { sessionId: record.sessionId }
        : await controller.create({ sessionId: record.sessionId, agentPreset: 'kode-native', ...location })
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
      if (selection.modelConfig) appendModelConfigPreference(agent.session, route, selection.modelConfig)
      const binding = await runtime.profiles.bind(agent.id, profile.id)
      // Record lineage before command discovery or first turn, both of which
      // may precede the roster / session-tree publication.
      const context = source?.id ? { parent: source.id, child: true } : !input.requester && input.bot_runtime
      runtime.recordBinding(agent, binding?.profile ?? profile, context)
      await ctx.get('sessionController').rename({ sessionId: agent.id, title })
      const delegated = Boolean(source || input.requester)
      await update(state => { state.creations[key].stage = delegated ? 'ready' : 'submitting' })
      if (!delegated) {
        if (ownerInteractive && !input.bot_runtime && !input.initial_message_source) {
          appendPluginRecord(agent.session, OWNER_BROWSER_INPUT, { inputId: record.inputId })
        }
        agent.followup({ id: record.inputId, role: 'user', source: { kind: input.initial_message_source ?? 'user' }, content: [{ type: 'text', text: task }] })
        if (input.bot_main_prompt) recordBotMainPrompt(agent.session, input.bot_main_prompt)
      }
      await agent.ctx.sessions.flush(agent.session)
      const created = {
        address: { node_id: nodeId, session_id: agent.id },
        title,
        agent: profile.name,
        model,
        ...(selection.reasoningEffort ? { reasoning_effort: selection.reasoningEffort } : {}),
        ...(selection.fast !== undefined ? { fast: selection.fast } : {}),
        ...(selection.modelConfig ? { model_config: selection.modelConfig } : {}),
        ...(record.role ? { role_id: record.role.id, profile_id: profile.id } : {}),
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
  const attachAssigned = async created => {
    const workspace = ctx.get('workspaceRegistry')?.get(created.workspace.id)
    if (!workspace) throw new Error('Assigned session workspace is unavailable')
    await workspace.attachSession(created.address.session_id)
    await update(state => {
      const record = Object.values(state.creations).find(row => row.sessionId === created.address.session_id)
      if (record) delete record.awaitingWorkspaceAttach
    })
  }
  ctx.provide('kodeSessionCreator', { create, catalog, roleForRemote, attachAssigned })
  ctx.effect(() => () => Promise.allSettled([...jobs.values()].map(job => job.operation)), 'kode.session-create')
}
