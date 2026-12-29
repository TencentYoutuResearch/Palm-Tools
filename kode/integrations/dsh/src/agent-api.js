import { isGrokExecutable } from './spawn-command.js'
import { appendPluginRecord } from './session-store-compat.js'
import { startupTrace } from './startup-trace.js'
import { loginBlocksSelection } from './cli-access.js'
import { admitHostRequest } from './host-admission.js'
/** Owner-only Agent configuration API over dsh's existing authenticated Web carrier. */
import { registerSessionClear } from './session-clear.js'
import { HistoryEditor } from './history-edit.js'
import { findExecutable, requireProfileExecutable } from './agent-defaults.js'
import { AGENT_TYPES } from './agent-profiles.js'
import { ensureIsolatedAgentHome, supportsSessionIsolation } from './agent-session-isolation.js'
import { profileRoute } from './agent-runtime.js'
import { SUPPORTED_AGENT_TYPES } from './native-session.js'
import { cursorModelVariant, resolveAdvertisedModel, resolveDefaultSelection, resolveModelIntent } from './model-alias.js'
import { appendFastPreference, effectiveFast, fastPreference } from './model-fast.js'
import { appendModelConfigPreference, effectiveModelConfig, modelConfigPreference, validateModelConfig } from './model-config.js'
import { readNativeSessionSummary } from './native-session-summary.js'
import { readCachedModelSelection } from './model-selection-cache.js'
const PATH = '/api/kode/agents'
/** A cold native model probe may spawn a CLI that takes minutes on a loaded
 *  host. The view only needs the cached catalog to render and send; probing
 *  is scheduled after the response and the client polls for the result. */
const presentModels = rows => rows.map(model => model.reasoning || !model.reasoningEfforts?.length ? model : {
  ...model,
  reasoning: { efforts: model.reasoningEfforts, ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}) },
})
const json = (res, status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
export function registerAgentApi(ctx, service) {
  const streams = new Set(), historyEditor = new HistoryEditor(ctx)
  // The client polls while `modelsPending`; without a cooldown every poll
  // would seed another native CLI probe on a loaded Host.
  const modelProbes = new Map()
  const MODEL_PROBE_COOLDOWN_MS = 30_000
  const controller = () => { const value = ctx.get ? ctx.get('sessionController') : ctx.sessionController; if (!value) throw new Error('会话服务暂不可用，请稍后重试。'); return value }
  const { profiles, adapter } = service
  // Reuse the filesystem lookup, never the session-specific profile or selection.
  const executables = new Map()
  const installedProfile = async (profile, cwd) => {
    if (profile.type === 'dsh') return profile
    const path = profile.env?.PATH
    const key = JSON.stringify([profile.executable, path ?? process.env.PATH ?? '', cwd ?? process.cwd(), profile.env?.HOME, profile.env?.GROK_HOME])
    const cached = executables.get(key)
    if (cached) {
      const pathFound = await cached
      if (pathFound && await findExecutable(pathFound)) return profile
      if (executables.get(key) === cached) executables.delete(key)
    }
    const lookup = executables.get(key) ?? findExecutable(profile.executable, path, cwd, { ...process.env, ...profile.env })
    executables.set(key, lookup)
    let found
    try {
      found = await lookup
      return found ? profile : null
    } finally {
      // A missing binary may be installed while the Host is running.
      if (!found && executables.get(key) === lookup) executables.delete(key)
    }
  }
  const available = profile => service.hasRuntime ? service.hasRuntime(profile.type) : Object.hasOwn(service.types ?? AGENT_TYPES, profile.type)
  const positionOf = agent => ctx.sessionProjections.stateOf(agent.session, agent.isKodeNativeAgent ? 'kodeTurnBoundary' : 'turnBoundary')
  const selected = agent => {
    const state = ctx.sessionProjections.stateOf(agent.session, 'modelSelection')
    // A native conversation has no business inheriting dsh's own global model:
    // an empty live projection must fall through to the durable checkpoint.
    return state?.pending ?? state?.next ?? state?.lastUsed
  }
  const modelsFor = async (profile, catalog, modelHint, exact = Boolean(modelHint)) => profile
    ? (adapter.listModels ? await adapter.listModels(profileRoute(profile.id), profile, modelHint, exact) : catalog.groups.find(g => g.id === profileRoute(profile.id))?.models ?? []).filter(m => m.id !== 'default' || m.fastCapability || m.modelConfigOptions?.length)
    : catalog.groups.filter(g => !g.id.startsWith('kode-agent-')).flatMap(g => g.models.map(m => ({ ...m, provider: g.id })))
  const defaultProfile = () => {
    if (profiles.usesSharedRegistry) return profiles.defaultLaunchProfile()
    if (profiles.defaultProfileId) return profiles.list().find(profile => profile.id === profiles.defaultProfileId)
  }
  const selecting = new Map()
  const withSelection = (id, operation) => {
    const task = (selecting.get(id)?.catch(() => {}) ?? Promise.resolve()).then(operation)
    selecting.set(id, task)
    return task.finally(() => { if (selecting.get(id) === task) selecting.delete(id) })
  }
  const selectConversation = (input, options) => withSelection(input.sessionId, () => applyConversationSelection(input, options))
  async function applyConversationSelection(input, { allowAgentSwitch = false, resetModel = false, initialDefault = false, configurationLoaded = false } = {}) {
    const found = await controller().resolveAgent(input.sessionId)
    if (found.error) throw new Error(found.error.message)
    let agent = found.agent
    const binding = profiles.binding(agent.id)
    if (binding?.profile.id !== input.profileId && !configurationLoaded) await profiles.reload?.()
    const profile = binding?.profile.id === input.profileId ? binding.profile : profiles.get(input.profileId)
    if (!profile || !available(profile)) throw new Error('此 Agent 的执行插件已拔出。')
    if (!SUPPORTED_AGENT_TYPES.includes(profile.type)) throw new Error(`Persistent ${profile.type} adapter is not installed`)
    if (profiles.authorityNodeId && binding?.profile.id !== profile.id) await requireProfileExecutable(profile, agent.session.header?.cwd)
    const currentProfileId = binding?.profile.id ?? profiles.list().find(p => profileRoute(p.id) === selected(agent)?.provider)?.id ?? profiles.list().find(p => p.type === 'dsh')?.id
    const switchAgent = currentProfileId !== profile.id
    const replacingDraft = switchAgent && !allowAgentSwitch
    const assertIdleDraft = () => {
      if (positionOf(agent)?.lastTurn > 0 || agent.status !== 'idle') throw new Error('Start a new conversation to change its Agent; the current conversation retains its history and runtime.')
    }
    if (replacingDraft) assertIdleDraft()
    const cursor = profile.type === 'cursor'
    let provider, model, reasoningEffort, selectedModel, fast, requestedFast, modelConfig, upgradedVariant
    {
      provider = profileRoute(profile.id)
      const prior = initialDefault ? undefined : selected(agent), inheritDefaults = input.model === undefined && (resetModel || !binding || currentProfileId !== profile.id || prior?.provider !== provider || !prior.model || prior.model === 'default')
      const defaults = inheritDefaults ? profiles.defaultModelFor?.(profile.id) : undefined
      requestedFast = input.fast ?? defaults?.fast
      let models
      try {
        models = await modelsFor(profile, { groups: [] }, input.model ?? (!resetModel && prior?.provider === provider ? prior.model : undefined) ?? defaults?.model ?? profile.defaultModel)
        if (!models.length) throw new Error('无法读取此 Agent 的模型，请检查可执行文件和登录状态后重试。')
      } catch (error) {
        if (await loginBlocksSelection(error, profile)) {
          appendPluginRecord(agent.session, 'plugin:kode/cli-login-required', { profileId: profile.id })
        }
        throw error
      }
      model = input.model ?? (!resetModel && prior?.provider === provider && prior.model !== 'default' ? prior.model : undefined) ?? defaults?.model ?? profile.defaultModel ?? models.find(m => m.isDefault)?.id ?? models[0].id
      const intent = resolveModelIntent(models, model, { cursor })
      model = intent.model
      selectedModel = models.find(row => row.id === model)
      if (requestedFast !== undefined) {
        if (typeof requestedFast !== 'boolean') throw new Error('Fast 必须是布尔值。')
        const capability = selectedModel.fastCapability
        if (!capability) throw new Error('此模型未公布 Fast 模式。')
        if (capability.transport === 'model-variant') {
          model = resolveAdvertisedModel(models, requestedFast ? capability.fastModelId : capability.standardModelId)
          selectedModel = models.find(row => row.id === model)
        }
      }
      const efforts = selectedModel.reasoningEfforts ?? []
      const priorVariant = cursor && prior?.provider === provider ? cursorModelVariant(prior.model) : undefined
      const sameModel = !inheritDefaults && prior?.provider === provider && (prior.model === model || priorVariant?.model === model || requestedFast !== undefined && prior.model === input.model)
      const legacy = intent.parameters ? intent : sameModel && priorVariant?.model === model ? priorVariant : undefined
      const legacyEffort = efforts.some(row => row.id === legacy?.reasoningEffort) ? legacy.reasoningEffort : undefined
      reasoningEffort = input.reasoningEffort ?? (sameModel ? prior.reasoningEffort : undefined) ?? defaults?.reasoningEffort ?? legacyEffort ?? selectedModel.defaultReasoningEffort
      if (reasoningEffort && !efforts.some(row => row.id === reasoningEffort)) {
        if (input.reasoningEffort || defaults?.reasoningEffort) throw new Error('此模型未公布该推理强度，请重新选择。')
        reasoningEffort = legacyEffort ?? selectedModel.defaultReasoningEffort
      }
      const route = { provider, model }, fastState = ctx.sessionProjections.stateOf(agent.session, 'kodeFast')
      fast = effectiveFast(fastState, route, selectedModel, (sameModel ? fastPreference(fastState, prior) : undefined) ?? legacy?.fast)
      upgradedVariant = Boolean(legacy && selectedModel.fastCapability?.transport === 'config-option')
      const configState = ctx.sessionProjections.stateOf(agent.session, 'kodeModelConfig')
      const explicitConfig = input.modelConfig === undefined ? undefined : validateModelConfig(selectedModel, input.modelConfig)
      modelConfig = effectiveModelConfig(selectedModel, explicitConfig, defaults?.modelConfig, intent.modelConfig, modelConfigPreference(configState, route), sameModel ? modelConfigPreference(configState, prior) : undefined, legacy?.modelConfig)
    }
    // Verify the route before committing the profile binding; no executable is
    // launched by changing the selector (only bounded model discovery runs).
    const selectedRoute = {provider,model,...(reasoningEffort ? { reasoningEffort } : {})}
    if (allowAgentSwitch && (!agent.isKodeNativeAgent || agent.status !== 'idle')) throw new Error('请等待伙伴结束当前一轮，再保存 Agent 和模型。')
    if (replacingDraft) {
      assertIdleDraft()
      if (profiles.binding(agent.id)?.profile.id !== binding?.profile.id) throw new Error('当前会话的 Agent 已更换，请重新选择。')
      // A draft with nothing in its log may still hold a native thread from a
      // send whose turn never reached the log; it is not this conversation's history.
      const empty = !agent.session.snapshotEvents?.().some(event => ['turn/start', 'user/message', 'assistant/message', 'request/header'].includes(event.type))
      if (empty && profiles.binding(agent.id)?.threadId) await adapter.closeSession?.(agent.id)
      await profiles.clearUnusedBinding(agent.id, { empty })
    }
    let rebound = false
    if (typeof agent.selectModel !== 'function') {
      const factory = ctx.get?.('kodeNativeFactory')
      if (!factory?.promote) throw new Error('Kode Agent 执行器尚未就绪。')
      agent = await factory.promote(agent, selectedRoute)
      rebound = true
    }
    const applySelection = async () => {
      if (allowAgentSwitch && switchAgent) {
        if (adapter.hasContinuation?.(agent.id)) throw new Error('请先处理伙伴当前的待办交互，再切换 Agent。')
        await adapter.closeSession(agent.id)
        await profiles.switchConversationProfile(agent.id, profile.id, currentProfileId, profile)
      }
      await profiles.bind(agent.id, profile.id, profile)
      const selection = agent.selectModel(selectedRoute)
      fast = requestedFast ?? fast
      if ((typeof requestedFast === 'boolean' || upgradedVariant) && selectedModel.fastCapability.transport !== 'model-variant') appendFastPreference(agent.session, selectedRoute, fast, selectedModel.fastCapability.tier)
      if (modelConfig) appendModelConfigPreference(agent.session, selectedRoute, modelConfig)
      service.recordBinding?.(agent, profile)
      await agent.ctx?.parallel?.('session/flush', agent.session)
      return { ...selection, ...(fast === undefined ? {} : { fast }), ...(modelConfig ? { modelConfig } : {}), ...(rebound ? {rebound:true} : {}) }
    }
    return allowAgentSwitch ? agent.runMaintenance(applySelection) : applySelection()
  }
  service.selectConversation = selectConversation
  service.ensureInitialSelection = agent => withSelection(agent.id, async () => {
    if (profiles.binding(agent.id) || positionOf(agent)?.lastTurn > 0 || agent.session.snapshotEvents?.().some(event => ['turn/start', 'request/header'].includes(event.type))) return
    await profiles.reload?.()
    if (profiles.binding(agent.id)) return
    const profile = defaultProfile()
    if (!profile) {
      if (profiles.authorityNodeId || profiles.defaultProfileId) throw new Error('配置的默认 Agent 在此主机不可用。')
      return
    }
    await applyConversationSelection({ sessionId: agent.id, profileId: profile.id }, { initialDefault: true, configurationLoaded: true })
  })
  const disposeClear = registerSessionClear(ctx,service)
  const runtimeEvents = (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') { json(res, 403, { error: 'Host owner required' }); return }
    if (req.method !== 'GET') { json(res, 405, { error: 'GET required' }); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    streams.add(res)
    const publish = () => res.write(`data: ${JSON.stringify({ types: service.types ?? AGENT_TYPES })}\n\n`)
    const dispose = ctx.on?.('kode/runtimes-changed', publish)
    const disposeDirectory = ctx.on?.('kode/directory-changed', revision => {
      res.write(`event: directory_changed\ndata: ${JSON.stringify({ revision })}\n\n`)
    })
    // Transport liveness only. Directory snapshots are driven by invalidation.
    const heartbeat = setInterval(() => {
      if (!res.write('event: heartbeat\ndata: {}\n\n')) res.end()
    }, 15000)
    res.on('close', () => { streams.delete(res); clearInterval(heartbeat); dispose?.(); disposeDirectory?.() })
    publish()
    res.write(`event: directory_changed\ndata: ${JSON.stringify({ revision: 0 })}\n\n`)
  }
  const disposeUpdates = ['/api/kode/runtimes', `${PATH}/runtimes`].map(path =>
    ctx.webServer.register({ kind: 'exact', path, handler: runtimeEvents }))
  const handler = async (req, res, peer, rulesOnly = false) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) { json(res, admitted.rejection, { error: 'authentication required' }); return }
    if (admitted.peer.principal.kind !== 'owner') { json(res, 403, { error: 'only the Host owner may configure executable Agents' }); return }
    try {
      if (req.method === 'GET' && !rulesOnly) {
        const started = performance.now()
        const query = new URL(req.url, 'http://localhost').searchParams
        const sessionId = query.get('session_id')
        const binding = sessionId ? profiles.binding(sessionId) : undefined
        let configurationError
        const [, appearanceIndex] = await Promise.all([profiles.reload?.().catch(error => {
          if (!binding || !profiles.authorityNodeId) throw error
          configurationError = error.message
        }), service.appearance?.load()])
        const configurationOnly = query.get('configuration') === '1'
        const metadataOnly = query.get('metadata') === '1' && !configurationOnly && !query.has('skills')
        const profilesOnly = query.get('profiles_only') === '1'
        const agent = sessionId ? ctx.agents.get(sessionId) : undefined
        const storedRow = sessionId && !agent ? await readNativeSessionSummary(ctx, sessionId) : undefined
        const stored = storedRow?.projections?.values?.modelSelection
        // The owner-local checkpoint is the same durable record the directory
        // reads; prefer it over dsh's unrelated global default whenever the
        // live Agent or the cold summary has not materialized yet (partial
        // roster / deferred cold-history publication during a fast startup).
        // Only read the one-session checkpoint when both fast sources miss.
        let remembered = agent ? selected(agent) : stored?.pending ?? stored?.next ?? stored?.lastUsed
        if (!remembered && sessionId) {
          const cached = await readCachedModelSelection(ctx, sessionId)
          remembered = cached?.pending ?? cached?.next ?? cached?.lastUsed
        }
        const current = remembered ?? ctx.agentDefaultModel.currentSelection()
        const canChangeAgent = agent ? agent.status === 'idle' && !(positionOf(agent)?.lastTurn > 0) : storedRow?.blank === true
        const choosing = !profilesOnly && !configurationOnly && (!sessionId || canChangeAgent)
        const configured = defaultProfile()
        const executableFamily = profile => profile.type === 'cursor' && isGrokExecutable(profile.executable, profile.env)
          ? { ...profile, executableFamily: 'grok' }
          : profile
        const presented = (configurationError ? [binding.profile] : service.appearance?.profilesView() ?? profiles.list()).filter(available)
        const cwd = agent?.session.header?.cwd ?? storedRow?.cwd
        if (query.get('refresh') === '1') executables.clear()
        const installed = choosing ? (await Promise.all(presented.map(p => installedProfile(p, cwd)))).filter(Boolean) : presented
        const candidates = choosing ? installed : profiles.list()
        const inferred = candidates.find(p => profileRoute(p.id) === current?.provider)
        const launchDefault = !configurationError && configured &&
          (profiles.usesSharedRegistry || !choosing || installed.some(p => p.id === configured.id)) ? configured : undefined
        const configuredDefault = launchDefault?.id === profiles.defaultProfileId ? launchDefault : undefined
        const requestedProfileId = configurationOnly && !sessionId ? query.get('profile_id') : null
        if (requestedProfileId && !profiles.list().some(profile => profile.id === requestedProfileId)) throw new Error('unknown Agent profile')
        const selectedProfileId = binding?.profile.id ?? requestedProfileId ?? (!sessionId || canChangeAgent ? launchDefault?.id : undefined) ?? inferred?.id ?? candidates.find(p => p.type === 'dsh')?.id ?? installed[0]?.id
        const profile = binding?.profile ?? profiles.list().find(p => p.id === selectedProfileId)
        const catalog = { groups: [] }
        if (query.get('refresh') === '1' && profile) adapter.invalidateModels?.(profileRoute(profile.id))
        const defaultPreference = !binding && profile ? profiles.defaultModelFor?.(profile.id) : undefined
        // ACP may only advertise effort options for the probed model. This
        // read targets a profile independently of its saved default selection.
        const probeModel = requestedProfileId ? query.get('model_hint') : null
        if (probeModel !== null && (!probeModel.trim() || [...probeModel].length > 256 || /[\p{Cc}]/u.test(probeModel))) throw new Error('无效的模型标识。')
        const modelHint = probeModel ?? (binding && current?.provider === profileRoute(profile?.id) ? current.model : defaultPreference?.model ?? profile?.defaultModel)
        let models = [], modelError, defaultModelSelection, modelsPending = false
        const modelStarted = performance.now()
        try {
          if (!profilesOnly && profile && available(profile)) {
            if (metadataOnly) {
              const warm = await adapter.warmModels?.(profileRoute(profile.id), profile, modelHint)
              if (warm?.length) {
                models = presentModels(warm.filter(m => m.id !== 'default' || m.fastCapability || m.modelConfigOptions?.length))
              } else {
                modelsPending = true
              }
            } else if (query.get('refresh') === '1' || configurationOnly) {
              // Only explicit refresh / Agent settings wait for a probe.
              if (profiles.authorityNodeId && !binding) await requireProfileExecutable(profile, cwd)
              models = await modelsFor(profile, catalog, modelHint)
            } else {
              // Never start a native CLI on the request path. The cached
              // catalog is enough to render and send; seed the probe after
              // the response so a blocked event loop cannot hold this request.
              const warm = await adapter.warmModels?.(profileRoute(profile.id), profile, modelHint)
              models = presentModels(warm ?? [])
              const unprobedHint = Boolean(models.length && modelHint && adapter.modelControlsUnprobed?.(profile, models, modelHint))
              if (!models.length) {
                modelsPending = true
                startupTrace('agent-directory models-deferred', { type: profile?.type ?? 'none', cached: 0 })
              }
              if (modelsPending || unprobedHint) {
                const key = `${profileRoute(profile?.id ?? '')}:${modelHint ?? ''}`
                const now = Date.now()
                if (now - (modelProbes.get(key) ?? 0) > MODEL_PROBE_COOLDOWN_MS) {
                  modelProbes.set(key, now)
                  startupTrace('agent-directory probe-scheduled', { key: profile?.type ?? 'none' })
                  const timer = setTimeout(() => {
                    if (profiles.authorityNodeId && !binding) void requireProfileExecutable(profile, cwd).catch(() => {})
                    void modelsFor(profile, catalog, modelHint).catch(() => {})
                  }, 0)
                  timer.unref?.()
                }
              }
            }
          } else if (metadataOnly) {
            modelsPending = true
          }
        } catch (error) { modelError = error.message }
        const modelsMs = Math.round(performance.now()-modelStarted)
        if (modelsMs >= 250) startupTrace('agent-directory model-read', { ms: modelsMs, pre_ms: Math.round(modelStarted - started), pending: Boolean(modelsPending), type: profile?.type ?? 'none' })
        if (modelsMs >= 250) { startupTrace('agent-directory model-discovery', { ms: modelsMs, type: profile?.type ?? 'none', pending: Boolean(modelsPending) }); ctx.logger?.info?.('[kode-startup] agent-directory model-discovery ms=%d total_ms=%d type=%s', modelsMs, Math.round(performance.now()-started), profile?.type ?? 'none') }
        if (!binding && profile && !available(profile)) modelError = '所选 Agent 的执行插件未安装。'
        if (!binding && !profilesOnly && !probeModel && profile && models.length) {
          const targetHint = defaultPreference?.model ?? profile.defaultModel
          const unprobedDefault = Boolean(targetHint && adapter.modelControlsUnprobed?.(profile, models, targetHint))
          try { defaultModelSelection = resolveDefaultSelection(models, defaultPreference, profile.defaultModel, { cursor: profile.type === 'cursor', ...(unprobedDefault ? { explicitReasoningEffort: false } : {}) }) }
          catch (error) { if (!unprobedDefault) modelError = error.message }
          if (unprobedDefault && defaultPreference?.reasoningEffort && defaultModelSelection && !defaultModelSelection.reasoningEffort) {
            defaultModelSelection = { ...defaultModelSelection, reasoningEffort: defaultPreference.reasoningEffort }
          }
        }
        const policy = agent?.ctx?.get('sandboxPolicy')?.resolve({ session: agent.session })
        const skillOwner = agent ?? (storedRow && { id: sessionId, session: { header: { parentSession: storedRow.parentSessionId } } })
        const skills = !profilesOnly && query.get('skills') === '1' && profile && available(profile) ? await adapter.listSkills(profileRoute(profile.id), profile, cwd, skillOwner) : undefined
        const fastState = agent ? ctx.sessionProjections.stateOf(agent.session, 'kodeFast') : storedRow?.projections?.values?.kodeFast
        const configState = agent ? ctx.sessionProjections.stateOf(agent.session, 'kodeModelConfig') : storedRow?.projections?.values?.kodeModelConfig
        const draftDefault = !binding && canChangeAgent && launchDefault ? defaultModelSelection : undefined
        const selection = draftDefault
          ? { provider: profileRoute(profile.id), model: draftDefault.model, reasoningEffort: draftDefault.reasoningEffort }
          : current
        const avatarModel = draftDefault?.model ?? remembered?.model ?? binding?.model
        const visibleProfile = profile && (service.appearance?.profileView(profile, sessionId, appearanceIndex, avatarModel) ?? profile)
        const variant = profile?.type === 'cursor' ? cursorModelVariant(selection?.model) : undefined
        const selectedModel = models.find(row => row.id === selection?.model) ?? models.find(row => row.id === variant?.model || row.aliases?.includes(selection?.model))
        const legacy = selectedModel?.id === variant?.model ? variant : undefined
        const reasoningEffort = selection?.reasoningEffort ?? legacy?.reasoningEffort
        const displaySelection = selectedModel ? { ...selection, model: selectedModel.id, ...(reasoningEffort ? { reasoningEffort } : {}) } : selection
        const fast = effectiveFast(fastState, selection, selectedModel, draftDefault?.fast ?? legacy?.fast)
        const savedConfig = modelConfigPreference(configState, selection)
        const modelConfig = effectiveModelConfig(selectedModel, draftDefault?.modelConfig, savedConfig, legacy?.modelConfig) ?? (!selectedModel ? savedConfig ?? variant?.modelConfig : undefined)
        json(res, 200, { types: service.types ?? AGENT_TYPES, profiles: installed.map(executableFamily), defaultProfileId: launchDefault?.id ?? installed.find(p => p.type === 'codex')?.id ?? installed[0]?.id, configuredDefaultProfileId: configuredDefault?.id ?? null, backendDefaultProfileId: profiles.usesSharedRegistry ? launchDefault?.id : undefined, currentProfile: profile && available(profile) ? executableFamily(visibleProfile) : null, unavailableRuntime: Boolean(profile && !available(profile)), binding: binding ? { profileId: binding.profile.id, name: visibleProfile.name, type: binding.profile.type } : null,
          selectedProfileId, selection: displaySelection, defaultModelSelection, sessionIsolation: profiles.sessionIsolation ?? {}, catalog, models, modelError, configurationError, authorityNodeId: profiles.authorityNodeId ?? null,
          ...(modelsPending ? { modelsPending: true } : {}), ...(fast === undefined ? {} : { fast }), ...(modelConfig ? { modelConfig } : {}), ...(skills ? { skills: skills.skills, skillErrors: skills.errors } : {}),
          canChangeAgent,
          workspace: agent?.session.header?.cwd, policy, supportedTypes: SUPPORTED_AGENT_TYPES })
        return
      }
      if (req.method !== 'POST') { json(res, 405, { error: 'GET or POST required' }); return }
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) { json(res, 415, { error: 'JSON body required' }); return }
      let body = ''
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 128 * 1024) throw new Error('Agent configuration exceeds 128 KiB') }
      const input = JSON.parse(body)
      if (['avatar-rules-get', 'avatar-rules-save', 'avatar-rules-reset'].includes(input.action)) {
        const appearance = service.appearance
        if (!appearance) throw new Error('头像配置服务尚未就绪。')
        if (input.action === 'avatar-rules-get') {
          const { presentation } = await appearance.load()
          json(res, 200, { rules: Array.isArray(presentation.avatarRules) ? presentation.avatarRules : [], avatarRulesVersion: 1 })
          return
        }
        const { presentation } = input.action === 'avatar-rules-save'
          ? await appearance.saveRules(input.rules ?? input.avatarRules)
          : await appearance.resetRules(input.preserveAgentFallback)
        // Both notification and SSE clients refresh their workspace directory on this event.
        ctx.emit?.('kode/runtimes-changed')
        json(res, 200, { ok: true, rules: presentation.avatarRules })
        return
      }
      if (rulesOnly) throw new Error('unknown avatar rule operation')
      if (['save', 'remove', 'set-default', 'set-default-model', 'set-session-isolation'].includes(input.action)) {
        profiles.assertConfigurationOwner?.()
        await profiles.reload?.()
      }
      if (['edit-message-in-place', 'edit-message'].includes(input.action)) { json(res, 200, await historyEditor.edit(input)); return }
      if (input.action === 'set-default') {
        const id = input.profileId ?? null
        if (id !== null && !available(profiles.get(id))) throw new Error('此 Agent 的执行插件尚未安装。')
        json(res, 200, await profiles.setDefaultProfile(id)); return
      }
      if (input.action === 'set-default-model') {
        const profile = profiles.get(input.profileId)
        if (!available(profile)) throw new Error('此 Agent 的执行插件尚未安装。')
        const models = await modelsFor(profile, { groups: [] }, input.model)
        if (!models.length) throw new Error('无法读取此 Agent 的模型，请检查可执行文件和登录状态后重试。')
        const selection = resolveDefaultSelection(models, { model: input.model, reasoningEffort: input.reasoningEffort, fast: input.fast, modelConfig: input.modelConfig }, profile.defaultModel, {
          cursor: profile.type === 'cursor', previous: profiles.defaultModelFor?.(profile.id),
        })
        json(res, 200, await profiles.setDefaultModel(profile.id, selection)); return
      }
      if (input.action === 'set-session-isolation') {
        if (typeof input.isolated !== 'boolean') throw new Error('独立会话存储开关必须是布尔值。')
        const profile = profiles.get(input.profileId)
        if (!supportsSessionIsolation(profile)) throw new Error('此 Agent 不支持独立会话存储。')
        if (input.isolated) ensureIsolatedAgentHome(profile, { aggregateMemoryMcp: true })
        const result = await profiles.setSessionIsolation(profile.id, input.isolated)
        json(res, 200, { ...result, sessionIsolation: profiles.sessionIsolation ?? {} }); return
      }
      if (input.action === 'agent-avatar') {
        if (!service.appearance) throw new Error('头像配置服务尚未就绪。')
        await service.appearance.setAgent(input.profileId, input.avatarId ?? null); json(res, 200, { ok: true }); return
      }
      if (input.action === 'session-avatar') {
        if (!service.appearance) throw new Error('头像配置服务尚未就绪。')
        const known = ctx.agents.get(input.sessionId) || (await controller().list({})).items.some(row => row.sessionId === input.sessionId)
        if (!known) throw new Error('会话不存在，请刷新列表。')
        await service.appearance.setSession(input.sessionId, input.avatarId ?? null); json(res, 200, { ok: true }); return
      }
      const existingId = input.profile?.id ?? input.profileId
      if (['save', 'remove'].includes(input.action) && existingId && service.appearance?.profilesView().find(profile => profile.id === existingId)?.origin === 'builtin') throw new Error('内置 Agent 的执行配置由 Kode 管理；请添加另一份自定义配置。')
      if (input.action === 'save') { if (!available(input.profile ?? {})) throw new Error('此 Agent 的执行插件尚未安装。'); const profile = await profiles.save(input.profile); ctx.emit?.('kode/agent-hub-invalidated'); service.refresh(); json(res, 200, { profile }); return }
      if (input.action === 'remove') { await profiles.remove(input.profileId); ctx.emit?.('kode/agent-hub-invalidated'); service.refresh(); json(res, 200, { ok: true }); return }
      if (input.action !== 'select') throw new Error('unknown Agent operation')
      json(res, 200, await selectConversation(input))
    } catch (error) { json(res, 400, { error: error.message }) }
  }
  const disposeRules = ctx.webServer.register({ kind: 'exact', path: '/api/kode/agent-profiles', handler: (req, res, peer) => handler(req, res, peer, true) })
  const disposeApi = ctx.webServer.register({ kind: 'exact', path: PATH, handler: (req, res, peer) => handler(req, res, peer) })
  return () => { for (const res of streams) res.end(); disposeApi(); disposeRules(); for (const dispose of disposeUpdates) dispose(); disposeClear() }
}
