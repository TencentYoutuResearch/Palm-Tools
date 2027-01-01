  function usePaBodySceneMotion(active) {
    const ownerRef = useRef(null)
    if (!ownerRef.current) ownerRef.current = {}
    const useLayout = typeof useLayoutEffect === 'function'
      ? useLayoutEffect
      : (typeof React === 'object' && typeof React?.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect)
    useLayout(() => {
      if (typeof setBodySceneMotionActive !== 'function') return undefined
      setBodySceneMotionActive(ownerRef.current, Boolean(active))
      return () => { setBodySceneMotionActive(ownerRef.current, false) }
    }, [Boolean(active)])
  }

  function usePaGlassBackdrop(active, posterUrl, videoUrl) {
    const panelRef = useRef(null)
    const controllerRef = useRef(null)
    const posterRef = useRef(posterUrl)
    posterRef.current = posterUrl
    const enabled = Boolean(active)
    useEffect(() => {
      const root = panelRef.current
      if (!root || !enabled || typeof glassBackdrop === 'undefined' || !glassBackdrop) return undefined
      const controller = glassBackdrop.createController({ root })
      controllerRef.current = controller
      controller.installObservers(() => ({
        video: root.querySelector?.('.kode-pa-scene-video video') ?? null,
        posterUrl: posterRef.current,
      }))
      return () => {
        if (controllerRef.current === controller) controllerRef.current = null
        controller.dispose()
      }
    }, [enabled])
    useEffect(() => {
      const root = panelRef.current
      const controller = controllerRef.current
      if (!root || !enabled || !controller) return
      const videoEl = root.querySelector?.('.kode-pa-scene-video video') ?? null
      void controller.capture({ video: videoEl, posterUrl })
    }, [enabled, posterUrl, videoUrl])
    const onVideoTiming = useCallback(stage => {
      if (stage !== 'loadeddata' || !controllerRef.current) return
      const videoEl = panelRef.current?.querySelector?.('.kode-pa-scene-video video') ?? null
      void controllerRef.current.capture({ video: videoEl, posterUrl: posterRef.current })
    }, [])
    return { panelRef, onVideoTiming }
  }

  function paDeviceDisplayName(device) {
    const uuid = /^(?:urn:uuid:)?\{?(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\}?$/i
    for (const value of [device.device_name, device.name, device.label, device.hostname]) {
      const name = typeof value === 'string' ? value.trim() : ''
      if (name && !uuid.test(name) && !/^(local|node|device)-[a-f0-9-]{16,}$/i.test(name)) return name
    }
    const id = String(device.device_id ?? '').trim()
    return id.length > 12 ? id.slice(0, 8) + '…' : id || 'Device'
  }

  function resolveDevicePartnerRoster(device) {
    const partners = Array.isArray(device?.partners)
      ? device.partners
        .filter(item => item && (item.name || item.bot_id))
        .map(item => {
          const busyTasks = Math.max(0, Number(item.busy_tasks) || 0)
          const status = item.status === 'busy' || busyTasks > 0 ? 'busy' : 'available'
          return {
            bot_id: String(item.bot_id ?? ''),
            name: String(item.name || item.bot_id || ''),
            tagline: typeof item.tagline === 'string' ? item.tagline.trim() : '',
            backend_key: typeof item.backend_key === 'string' ? item.backend_key.trim() : '',
            model: typeof item.model === 'string' ? item.model.trim() : '',
            status,
            main_session_id: item.main_session_id ? String(item.main_session_id) : null,
            messaging_node_id: item.messaging_node_id ? String(item.messaging_node_id) : null,
            busy_tasks: busyTasks,
          }
        })
      : []
    const tasks = Array.isArray(device?.partner_tasks)
      ? device.partner_tasks.filter(task => task && task.label)
      : []
    const workspaces = Array.isArray(device?.workspaces)
      ? device.workspaces.map(ws => String(ws ?? '').trim()).filter(ws => ws && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(ws))
      : []
    return { partners, tasks, workspaces }
  }

  function collectPaMentionItems(devices) {
    const list = Array.isArray(devices) ? devices : []
    const multiDevice = list.length > 1
    const partnerMap = new Map()
    const workspaceMap = new Map()

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const online = Boolean(device.online)
      const { partners, workspaces } = resolveDevicePartnerRoster(device)

      for (const partner of partners) {
        const dedupeKey = partner.bot_id
          ? `bot:${partner.bot_id}`
          : `name:${partner.name.toLowerCase()}`
        const existing = partnerMap.get(dedupeKey)
        if (!existing || (!existing.online && online)) {
          partnerMap.set(dedupeKey, {
            kind: 'partner',
            id: `partner:${deviceId}:${partner.bot_id || partner.name}`,
            botId: partner.bot_id,
            label: partner.name,
            insertText: `@${partner.name} `,
            tagline: partner.tagline,
            status: partner.status,
            busyTasks: partner.busy_tasks,
            model: partner.model,
            backendKey: partner.backend_key,
            deviceId,
            online,
            multiDevice,
          })
        }
      }

      for (const ws of workspaces) {
        const dedupeKey = `ws:${ws.toLowerCase()}`
        const existing = workspaceMap.get(dedupeKey)
        if (!existing || (!existing.online && online)) {
          const shortName = ws.split(/[\\/]/).filter(Boolean).pop() || ws
          workspaceMap.set(dedupeKey, {
            kind: 'workspace',
            id: `workspace:${deviceId}:${ws}`,
            label: shortName,
            fullPath: ws,
            insertText: `@${ws} `,
            deviceId,
            online,
            multiDevice,
          })
        }
      }
    }

    return [...partnerMap.values(), ...workspaceMap.values()]
  }

  function findPaMentionTrigger(text, caretIndex = String(text ?? '').length) {
    const raw = String(text ?? '')
    const caret = Math.max(0, Math.min(raw.length, Number.isInteger(caretIndex) ? caretIndex : raw.length))
    const before = raw.slice(0, caret)
    const at = before.lastIndexOf('@')
    if (at < 0) return null
    if (at > 0 && !/\s/.test(before[at - 1])) return null
    const query = before.slice(at + 1)
    if (/\s/.test(query)) return null
    return { start: at, end: caret, query }
  }

  function filterPaMentionItems(items, query) {
    const list = Array.isArray(items) ? items : []
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return list
    return list.filter(item => {
      const hay = [item.label, item.tagline, item.deviceId, item.fullPath, item.botId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }

  function applyPaMentionSelection(text, trigger, item) {
    const raw = String(text ?? '')
    const insertText = String(item?.insertText ?? '')
    if (!trigger) {
      const prefix = raw && !raw.endsWith(' ') && !raw.endsWith('\n') ? `${raw} ` : raw
      const nextText = `${prefix}${insertText}`
      return { nextText, nextCaret: nextText.length }
    }
    const before = raw.slice(0, trigger.start)
    const after = raw.slice(trigger.end)
    const nextText = `${before}${insertText}${after}`
    return { nextText, nextCaret: before.length + insertText.length }
  }

  function paErrorMessage(error, translate = (text) => text) {
    if (!error) return ''
    if (error.message?.includes('pa_attachments_offline')) return kodeT('主设备离线时暂不支持发送附件')
    if (error.status === 404 || error.code === 'KODE_SERVICE_UPDATE_REQUIRED') {
      return translate('PA 服务尚未启用，当前处于离线展示态。')
    }
    if (error.status === 409) {
      return translate('内容已被其他设备更新，已自动刷新最新状态。')
    }
    return error.message || translate('PA 请求暂时不可用，请稍后重试。')
  }

  function normalizePaSessionId(value) {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value > 0 ? String(value) : null
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!/^\d+$/.test(trimmed)) return null
      const num = Number(trimmed)
      return Number.isSafeInteger(num) && num > 0 ? String(num) : null
    }
    return null
  }

  function resolvePaSessionId(paState, receipt) {
    return normalizePaSessionId(receipt?.session_id)
      ?? normalizePaSessionId(receipt?.session?.id)
      ?? normalizePaSessionId(paState?.pa_state?.active_session_cursor)
      ?? null
  }

  function resolvePaOpenSessionTarget(sessionDto, paSessionId) {
    if (sessionDto?.session_uuid) return String(sessionDto.session_uuid)
    if (sessionDto?.session_id) return String(sessionDto.session_id)
    if (sessionDto?.id != null) return String(sessionDto.id)
    return normalizePaSessionId(paSessionId)
  }

  function resolveNativePaSessionTarget(catalogById, sessionDto, paSessionId) {
    if (!catalogById || typeof catalogById !== 'object') return null
    const explicit = sessionDto?.session_uuid ?? sessionDto?.session_id
    if (explicit && Object.hasOwn(catalogById, explicit) && !normalizePaSessionId(explicit)) return String(explicit)
    const normalized = normalizePaSessionId(paSessionId)
    if (!normalized) return null
    for (const [id, row] of Object.entries(catalogById)) {
      if (!normalizePaSessionId(id) && row && String(row.sharedSessionId ?? row.shared_session_id ?? '') === normalized) return id
    }
    return null
  }

  function isPartnerOwnedSession(sessionId, { roster, catalogById, treeLinks } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid) return false
    const ownerBot = typeof botOfSession === 'function'
      ? botOfSession(roster, sid, catalogById, treeLinks)
      : (Array.isArray(roster?.bots)
        ? roster.bots.find(bot => bot && (
          (bot.main_session_id != null && String(bot.main_session_id) === sid)
          || (Array.isArray(bot.sessions) && bot.sessions.some(row => row && String(row.id) === sid))
        ))
        : undefined)
    return Boolean(ownerBot)
  }

  // Strictly main PA session aliases for profile private_scopes read/write; never includes incognitoSessionId.
  function resolvePaSessionAliases({ paState, receipt, catalogById, directorySessions } = {}) {
    const aliases = new Set()
    const add = value => {
      const text = typeof value === 'string' ? value.trim() : (value != null ? String(value).trim() : '')
      if (text) aliases.add(text)
    }
    const paSessionId = resolvePaSessionId(paState, receipt)
    const cursorId = normalizePaSessionId(paState?.pa_state?.active_session_cursor)
    const sessionDto = receipt?.session ?? paState?.pa_state?.active_session ?? paState?.session ?? null
    add(paSessionId)
    add(cursorId)
    add(paState?.active_session_id)
    add(paState?.pa_main_session_id)
    add(paState?.pa_state?.active_session_id)
    add(paState?.pa_state?.pa_main_session_id)
    add(paState?.pa_state?.runtime_session_id)
    add(paState?.pa_state?.active_runtime_session_id)
    add(paState?.pa_state?.active_session_uuid)
    add(paState?.pa_state?.session_uuid)
    add(receipt?.runtime_session_id)
    add(receipt?.session_uuid)
    add(sessionDto?.runtime_session_id)
    add(sessionDto?.session_uuid)
    add(resolvePaOpenSessionTarget(sessionDto, paSessionId))
    add(resolveNativePaSessionTarget(catalogById, sessionDto, paSessionId))
    if (cursorId && cursorId !== paSessionId) {
      add(resolveNativePaSessionTarget(catalogById, null, cursorId))
    }
    if (Array.isArray(directorySessions) && sessionDto?.native_thread_id) {
      const threadId = String(sessionDto.native_thread_id)
      for (const row of directorySessions) {
        if (row?.id && String(row.nativeThreadId ?? '') === threadId) {
          add(row.id)
        }
      }
    }
    return [...aliases]
  }

  function resolvePaIncognitoAliases({ incognitoSessionId, incognitoRuntimeSessionId, catalogById } = {}) {
    if (!incognitoSessionId && !incognitoRuntimeSessionId) return []
    const aliases = new Set()
    const raw = incognitoSessionId != null ? String(incognitoSessionId).trim() : ''
    if (raw) aliases.add(raw)
    const runtimeRaw = incognitoRuntimeSessionId != null ? String(incognitoRuntimeSessionId).trim() : ''
    if (runtimeRaw) aliases.add(runtimeRaw)
    if (raw) {
      const nativeId = resolveNativePaSessionTarget(catalogById, null, raw)
      if (nativeId) aliases.add(nativeId)
    }
    return [...aliases]
  }

  function resolvePaPrivacySessionKind(sessionId, options = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid) return null
    const host = options.host ?? 'local'
    if (host !== 'local') return null
    if (options.catalogById?.[sid]?.pa_incognito) return 'incognito'
    if (options.catalogById?.[sid]?.pa_main) return 'main'
    if (isPartnerOwnedSession(sid, options)) return null
    if (resolvePaIncognitoAliases(options).includes(sid)) return 'incognito'
    if (resolvePaSessionAliases(options).includes(sid)) return 'main'
    return null
  }

  function isPaConversationSession(sessionId, options = {}) {
    return resolvePaPrivacySessionKind(sessionId, options) !== null
  }

  function buildPaMessageRequest({ text, attachments, mode, clientMsgId, contextProposalId, targetDeviceId, model, backendKey, reasoningEffort }) {
    const body = {
      text: String(text ?? '').trim(),
      client_msg_id: String(clientMsgId ?? '').trim(),
    }
    if (attachments?.length) body.attachments = attachments
    if (mode === 'queue' || mode === 'steer') body.mode = mode
    if (contextProposalId) body.context_proposal_id = String(contextProposalId)
    if (targetDeviceId) body.target_device_id = String(targetDeviceId)
    if (model) body.model = String(model)
    if (backendKey) body.backend_key = String(backendKey)
    if (reasoningEffort) body.reasoning_effort = String(reasoningEffort)
    return body
  }

  function buildPaRuntimeUpdateRequest({ backendKey, model, reasoningEffort }) {
    const body = {}
    if (typeof backendKey === 'string' && backendKey.trim()) body.backend_key = backendKey.trim()
    if (typeof model === 'string' && model.trim()) body.model = model.trim()
    if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) body.reasoning_effort = reasoningEffort.trim()
    return body
  }

  function buildPaModelSwitchRequest(paSessionId, model, reasoningEffort) {
    const normalized = normalizePaSessionId(paSessionId)
    if (!normalized) throw new Error('PA session id required')
    return {
      session_id: Number(normalized),
      kind: 'model',
      payload: {
        model: String(model),
        ...(typeof reasoningEffort === 'string' && reasoningEffort.trim() ? { reasoning_effort: reasoningEffort.trim() } : {}),
      },
    }
  }

  function resolvePaBackendOptions(agentDirData, botsData, currentBackendKey) {
    const seen = new Set()
    const options = []
    const rosterAgents = Array.isArray(botsData?.agents) ? botsData.agents : []
    const profiles = Array.isArray(agentDirData?.profiles) ? agentDirData.profiles : []

    for (const agent of rosterAgents) {
      const key = typeof agent?.backend_key === 'string' ? agent.backend_key.trim() : ''
      if (!key || seen.has(key)) continue
      seen.add(key)
      options.push({
        key,
        profileId: (typeof agent.profile_id === 'string' && agent.profile_id.trim()) || key,
        label: (agent.name && String(agent.name).trim()) || key,
      })
    }

    for (const profile of profiles) {
      const key = (typeof profile?.backend_key === 'string' && profile.backend_key.trim())
        || (typeof profile?.id === 'string' && profile.id.trim())
        || ''
      if (!key || seen.has(key)) continue
      const alreadyByProfile = options.some(opt => opt.profileId === profile.id)
      if (alreadyByProfile) continue
      seen.add(key)
      options.push({
        key,
        profileId: (typeof profile.id === 'string' && profile.id.trim()) || key,
        label: (profile.name && String(profile.name).trim()) || profile.type || key,
      })
    }

    const defaultProfileId = agentDirData?.defaultProfileId || agentDirData?.selectedProfileId || ''
    const defaultMatch = options.find(opt => opt.profileId === defaultProfileId || opt.key === defaultProfileId)
    const requested = (typeof currentBackendKey === 'string' && currentBackendKey.trim())
      || defaultMatch?.key
      || options[0]?.key
      || ''

    const current = requested.startsWith('dsh:') && !seen.has(requested) ? requested.slice(4) : requested
    if (current && !seen.has(current)) {
      options.unshift({ key: current, profileId: current, label: current })
    }
    const activeOption = options.find(opt => opt.key === current) ?? options[0] ?? null
    return { options, current, activeProfileId: activeOption?.profileId ?? '' }
  }

  // Reasoning effort ids are advertised by the selected model in the agent
  // directory; never hardcode a tier enum (same contract as ModelControl).
  function paReasoningEfforts(item) {
    const rows = Array.isArray(item?.reasoningEfforts) ? item.reasoningEfforts
      : Array.isArray(item?.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []
    const seen = new Set()
    const options = []
    for (const row of rows) {
      const id = typeof row === 'string' ? row.trim()
        : typeof row?.id === 'string' ? row.id.trim()
          : typeof row?.reasoningEffort === 'string' ? row.reasoningEffort.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({ id, label: (typeof row?.name === 'string' && row.name.trim())
        || (typeof row?.label === 'string' && row.label.trim()) || id })
    }
    return options
  }

  function resolvePaEffortOptions(modelCatalog, requestedEffort) {
    const active = Array.isArray(modelCatalog?.options)
      ? modelCatalog.options.find(item => item.id === modelCatalog.current)
      : null
    const options = paReasoningEfforts(active)
    const defaultEffort = typeof active?.defaultReasoningEffort === 'string' ? active.defaultReasoningEffort.trim() : ''
    const requested = typeof requestedEffort === 'string' ? requestedEffort.trim() : ''
    const current = options.some(row => row.id === requested) ? requested
      : options.some(row => row.id === defaultEffort) ? defaultEffort : ''
    return { options, current, defaultEffort }
  }

  function resolvePaModelOptions(directoryData, currentModel) {
    const catalog = Array.isArray(directoryData?.models) ? directoryData.models : []
    const seen = new Set()
    const options = []
    for (const item of catalog) {
      const id = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({
        id,
        label: (item.name && String(item.name).trim()) || id,
        reasoningEfforts: paReasoningEfforts(item),
        ...(typeof item.defaultReasoningEffort === 'string' && item.defaultReasoningEffort.trim()
          ? { defaultReasoningEffort: item.defaultReasoningEffort.trim() } : {}),
      })
    }
    const selectionModel = typeof directoryData?.selection?.model === 'string' && directoryData.selection.model !== 'default'
      ? directoryData.selection.model.trim()
      : ''
    const defaultModel = selectionModel
      || (typeof directoryData?.defaultModelSelection?.model === 'string' ? directoryData.defaultModelSelection.model.trim() : '')
      || catalog.find(item => item?.isDefault && item?.id)?.id
      || options[0]?.id
      || ''
    const effective = (typeof currentModel === 'string' && currentModel.trim()) || defaultModel
    if (effective && !seen.has(effective)) {
      options.unshift({ id: effective, label: effective })
    }
    return { options, current: effective, defaultModel }
  }

  function stripPaProposalPrefix(text) {
    const raw = String(text ?? '').replace(/<(pa-profile-delta|pa-profile-full|pa-task-reconcile|pa-reflection)\b[^>]*>[\s\S]*?<\/\1>\s*/g, '')
    const match = /^Proposal context:[ \t]*([^\r\n]+)(?:\r?\n\s*|$)([\s\S]*)$/.exec(raw)
    return match ? { proposalId: match[1].trim(), text: match[2] } : { proposalId: null, text: raw }
  }

  function mergePaStreamEvents(events) {
    const merged = new Map()
    let running = false
    let latestModel = null
    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event !== 'object') continue
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
      if (typeof payload.model === 'string' && payload.model.trim()) {
        latestModel = payload.model.trim()
      }
      if (event.type === 'status') {
        const state = String(payload.status ?? payload.state ?? '').toLowerCase()
        if (['busy', 'running', 'thinking', 'streaming', 'working'].includes(state)) running = true
        else if (['idle', 'done', 'completed', 'ready', 'error', 'exited', 'interrupted'].includes(state)) running = false
        continue
      }
      if (event.type === 'message') {
        const key = `message:${payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const role = payload.role ?? prior?.role ?? 'assistant'
        const text = payload.text !== undefined ? String(payload.text) : (prior?.text ?? '')
        const thinking = payload.reasoning ?? payload.thinking ?? prior?.thinking ?? ''
        const streaming = payload.streaming === true
        const model = (typeof payload.model === 'string' && payload.model.trim()) || prior?.model || null
        merged.set(key, {
          key,
          kind: 'message',
          id: payload.id ?? key,
          meta: payload.meta ?? prior?.meta,
          relay: payload.relay ?? prior?.relay ?? null,
          ...(prior?.hasExtras || payload.tool_use || payload.attachments?.length || payload.tools?.length ||
            Array.isArray(payload.content) ? { hasExtras: true } : {}),
          role: role === 'user' ? 'user' : 'pa',
          text,
          thinking: thinking ? String(thinking) : '',
          streaming,
          ...(model ? { model } : {}),
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (role !== 'user') running = streaming
        continue
      }
      if (event.type === 'thinking' || event.type === 'reasoning') {
        const key = `thinking:${payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const text = payload.text ?? payload.reasoning ?? payload.thinking ?? prior?.text ?? ''
        const streaming = payload.streaming === true
        merged.set(key, {
          key,
          kind: 'thinking',
          id: payload.id ?? key,
          role: 'pa',
          text: String(text),
          streaming,
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (streaming) running = true
        continue
      }
      if (event.type === 'tool_use') {
        const key = `tool:${payload.tool_use_id ?? payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const status = payload.status ?? (payload.output !== undefined ? 'done' : prior?.status ?? 'running')
        merged.set(key, {
          key,
          kind: 'tool',
          id: payload.tool_use_id ?? payload.id ?? key,
          role: 'pa',
          relayTool: payload.relay_tool ?? prior?.relayTool ?? null,
          name: payload.name ?? prior?.name ?? 'tool',
          status,
          ...(payload.input !== undefined ? { input: payload.input } : prior?.input !== undefined ? { input: prior.input } : {}),
          ...(payload.output !== undefined ? { output: payload.output } : prior?.output !== undefined ? { output: prior.output } : {}),
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (status === 'running') running = true
      }
    }
    const rows = [...merged.values()]
    const hasStreaming = rows.some(row => row.streaming)
    return { rows, running: running || hasStreaming, streaming: hasStreaming, latestModel }
  }

  function reconcilePaTimeline(streamRows, localMessages) {
    const streamUserCounts = new Map()
    const normalizedStream = (Array.isArray(streamRows) ? streamRows : []).map(row => {
      if (row.kind === 'message' && row.role === 'user') {
        if (row.meta?.pa_system || /^\s*<pa-reflection\b/.test(row.text)) return row
        const stripped = stripPaProposalPrefix(row.text)
        const key = stripped.text.trim()
        streamUserCounts.set(key, (streamUserCounts.get(key) ?? 0) + 1)
        return { ...row, text: stripped.text, proposalId: stripped.proposalId }
      }
      return row
    }).filter(row => row.role !== 'user' || row.kind !== 'message' || row.text.trim())
    const remainingLocal = []
    for (const msg of Array.isArray(localMessages) ? localMessages : []) {
      if (msg.role === 'user') {
        const key = String(msg.text ?? '').trim()
        const count = streamUserCounts.get(key) ?? 0
        if (count > 0) {
          streamUserCounts.set(key, count - 1)
          continue
        }
      }
      remainingLocal.push(msg)
    }
    return [...normalizedStream, ...remainingLocal]
  }

  // Group consecutive thinking + tool_use + assistant message rows into unified visual turns.
  function groupPaTimelineTurns(rows) {
    const turns = []
    let pendingAssistant = null
    let lastUserText = ''
    const envelopes = []

    const flushAssistant = () => {
      if (!pendingAssistant) return
      turns.push(pendingAssistant)
      pendingAssistant = null
    }

    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row) continue
      if (row.kind === 'message' && row.role === 'user') {
        flushAssistant()
        lastUserText = row.text ?? ''
        let relay = row.relay
        if (relay?.from_session) {
          relay = { ...relay, id: relay.message_id, replyTo: relay.reply_to, address: relay.from_node + '/' + relay.from_session }
        }
        if (!relay?.address && lastUserText.startsWith('Kode session message ')) {
          const match = kodeRelayPattern.exec(lastUserText.trim().replace(/\r\n/g, '\n'))
          if (match) relay = { id: match[1], address: match[2], replyTo: match[3], ...relayTitlePrefix(match[4]) }
        }
        if (relay?.address && typeof relay.content === 'string') {
          relay = { ...relay, content: relay.content.replace(/\r?\n\r?\n\[PA delivery audit\][\s\S]*$/, '') }
          envelopes.push([lastUserText, relay.content])
          lastUserText = ''
          turns.push({ kind: 'relay', id: row.id ?? row.key, relay, ts: row.ts })
          continue
        }
        envelopes.length = 0
        turns.push({ kind: 'user', id: row.id ?? row.key, meta: row.meta, text: row.text ?? '', proposalId: row.proposalId ?? null, ts: row.ts ?? 0 })
        continue
      }
      if (envelopes.length && row.kind === 'message' && ['pa', 'assistant'].includes(row.role) && !row.hasExtras &&
          !row.streaming && !row.thinking && !row.reasoning && !row.tool_use &&
          !row.tools?.length && !row.attachments?.length && !Array.isArray(row.content)) {
        const index = envelopes.findIndex(values => values.some(text => text && matchesRelayEcho(row.text ?? '', text)))
        if (index >= 0) {
          envelopes.splice(index, 1)
          continue
        }
      }
      envelopes.length = 0
      if (row.kind === 'notice') {
        flushAssistant()
        turns.push({ kind: 'notice', id: row.id ?? row.key, text: row.text ?? '', status: row.status ?? '' })
        continue
      }
      if (!pendingAssistant) {
        pendingAssistant = {
          kind: 'assistant',
          id: row.id ?? row.key ?? `a-${turns.length}`,
          thinking: [],
          tools: [],
          text: '',
          streaming: false,
          ts: row.ts ?? 0,
          model: row.model ?? null,
          retryPrompt: lastUserText,
        }
      }
      if (row.kind === 'thinking') {
        if (row.text) pendingAssistant.thinking.push(row.text)
        if (row.streaming) pendingAssistant.streaming = true
        if (row.ts) pendingAssistant.ts = row.ts
      } else if (row.kind === 'tool') {
        pendingAssistant.tools.push(row)
        if (row.status === 'running') pendingAssistant.streaming = true
        if (row.ts) pendingAssistant.ts = row.ts
      } else if (row.kind === 'message') {
        if (row.thinking) pendingAssistant.thinking.push(row.thinking)
        pendingAssistant.text = pendingAssistant.text ? `${pendingAssistant.text}\n\n${row.text}` : (row.text ?? '')
        if (row.streaming) pendingAssistant.streaming = true
        if (row.model) pendingAssistant.model = row.model
        if (row.ts) pendingAssistant.ts = row.ts
      }
    }
    flushAssistant()
    return turns
  }

  async function paRequest(path, { method = 'GET', body, signal, keepalive = false } = {}) {
    const options = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      keepalive,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }
    const response = await fetchHost(`${PA_API_BASE}${path}`, options, 'local')
    let payload = null
    try { payload = await response.json() } catch { payload = null }
    if (!response.ok) {
      const error = new Error(payload?.error || `HTTP ${response.status}`)
      error.status = response.status
      error.code = payload?.code
      throw error
    }
    return { status: response.status, data: payload }
  }

  // Shared lightweight PA summary store for sidebar card, badge and session privacy switch.
  let paSummarySnap = { state: null, config: null, profile: null, lastReceipt: null, incognitoSessionId: null, incognitoRuntimeSessionId: null, streaming: false, unavailable: false, loaded: false, transientError: false }
  let requestedPaTab = null
  let requestedActivityQuote = null
  function discussActivity(quote) {
    requestedActivityQuote = quote
    requestedPaTab = 'chat'
    window.dispatchEvent(new CustomEvent('kode-pa-open-tab', { detail: { tab: 'chat' } }))
    openPaPage?.()
  }
  const paSummaryListeners = new Set()
  let paSummaryInFlight = null

  // Both local PTYs and remote dispatch receipts are served by the local PA
  // bridge. Never send persistent routing or proposal metadata to private PTYs.
  function sendPaSessionMessage(incognito, input) {
    const { text, mode, attachments } = input
    return paRequest(incognito ? '/incognito/' + incognito + '/messages' : '/messages', {
      method: 'POST',
      body: incognito ? { text, mode, attachments } : buildPaMessageRequest(input),
    })
  }

  function usePaSessionStream({ activePaSessionId, incognito, unavailable, setStreamEvents, wakeStreamRef, setPaState, setQueue }) {
    // Durable shared-session stream for the persistent PA session.
    useEffect(() => {
      if (!activePaSessionId || unavailable) {
        setStreamEvents([])
        wakeStreamRef.current = null
        return
      }
      const stop = new AbortController()
      let timer = 0
      let pending = false
      let cursor = 0
      let seqCursor
      let delay = 400
      let requested = false
      let initialized = false
      setStreamEvents([])

      const refresh = async () => {
        if (pending || stop.signal.aborted) return
        if (globalThis.document?.hidden) {
          timer = setTimeout(refresh, 8000)
          return
        }
        pending = true
        clearTimeout(timer)
        try {
          const started = Date.now()
          const query = `/api/kode/shared-session?id=${encodeURIComponent(activePaSessionId)}`
            + (cursor ? `&from=${cursor}` : '')
            + (initialized ? '&wait_ms=10000' : '')
            + (seqCursor === undefined ? '' : `&after_seq=${seqCursor}`)
          const response = await fetchHost(query, { credentials: 'same-origin', cache: 'no-store', signal: stop.signal }, 'local')
          const value = typeof parseHostJson === 'function' ? await parseHostJson(response) : await response.json()
          if (stop.signal.aborted) return
          if (!response.ok) throw new Error(value?.error || `HTTP ${response.status}`)
          initialized = true
          if (!incognito && value?.compact_status) setPaState(prev => prev && ({ ...prev, compact_status: value.compact_status }))
          const queued = value?.session?.queued_inputs ?? value?.dto?.queued_inputs ?? value?.queued_inputs
          if (Array.isArray(queued)) setQueue(queued)
          const rows = Array.isArray(value?.events) ? value.events : []
          const hasSeq = event => Number.isSafeInteger(event?.seq) && event.seq >= 0
          const seqRows = rows.filter(hasSeq)
          const seqAware = seqCursor !== undefined || seqRows.length > 0
          const batch = rows.filter(event => hasSeq(event) && seqAware ? event.seq > (seqCursor ?? -1) : (event?.ts ?? 0) >= cursor)
          if (seqAware) {
            seqCursor = Math.max(seqCursor ?? 0, ...seqRows.map(event => event.seq))
            const watermark = Number(value?.cursor_seq)
            if (Number.isSafeInteger(watermark) && watermark >= 0) seqCursor = Math.max(seqCursor, watermark)
          }
          if (batch.length) {
            cursor = Math.max(cursor, Math.max(...batch.map(event => Number(event?.ts) || 0)) + 1)
            setStreamEvents(previous => {
              const next = [...previous, ...batch]
              return typeof retainConversation === 'function' ? retainConversation(next) : next.slice(-600)
            })
          }
          delay = batch.length || Date.now() - started >= 9000 ? 120 : Math.min(6000, delay * 2)
        } catch {
          if (!stop.signal.aborted) delay = Math.min(6000, delay * 2)
        } finally {
          pending = false
          if (!stop.signal.aborted) {
            timer = setTimeout(refresh, requested ? 0 : delay)
            requested = false
          }
        }
      }

      wakeStreamRef.current = () => {
        delay = 200
        if (pending) requested = true
        else void refresh()
      }
      const onVisible = () => { if (!globalThis.document?.hidden) wakeStreamRef.current?.() }
      globalThis.document?.addEventListener?.('visibilitychange', onVisible)
      void refresh()
      return () => {
        stop.abort()
        clearTimeout(timer)
        wakeStreamRef.current = null
        globalThis.document?.removeEventListener?.('visibilitychange', onVisible)
      }
    }, [activePaSessionId, incognito, unavailable])
  }

  // Real-time SSE subscription for PA state/notification/revision updates (zero polling).
  function usePaEventSubscription({ onEvent }) {
    useEffect(() => {
      const notifications = typeof avatarContext === 'object'
        ? (avatarContext?.get?.('kodeNotifications') ?? avatarContext?.kodeNotifications)
        : undefined
      if (!notifications || (typeof notifications.onPaEvents !== 'function' && typeof notifications.onStreamState !== 'function')) return
      let debounceTimer = null
      let pendingEvent = null
      const scheduleRefresh = eventName => {
        const next = String(eventName || 'pa.updated')
        pendingEvent = !pendingEvent || pendingEvent === next ? next : 'pa.updated'
        if (debounceTimer !== null) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          debounceTimer = null
          const current = pendingEvent || 'pa.updated'
          pendingEvent = null
          void onEvent(current)
        }, 80)
      }
      const offPa = typeof notifications.onPaEvents === 'function'
        ? notifications.onPaEvents((host, payload) => {
          if (host && host !== 'local') return
          scheduleRefresh(payload?.event || payload?.type || 'pa.updated')
        })
        : undefined
      let prevStreamState = typeof notifications.streamState === 'function' ? notifications.streamState('local') : undefined
      const offStream = typeof notifications.onStreamState === 'function'
        ? notifications.onStreamState((host, nextState) => {
          if (host !== 'local') return
          const state = nextState ?? (typeof notifications.streamState === 'function' ? notifications.streamState('local') : undefined)
          const becameConnected = state === 'connected' && prevStreamState !== 'connected'
          prevStreamState = state
          if (becameConnected) scheduleRefresh('pa.updated')
        })
        : undefined
      return () => {
        offPa?.()
        offStream?.()
        if (debounceTimer !== null) clearTimeout(debounceTimer)
      }
    }, [onEvent])
  }
