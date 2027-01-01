  const BOT_SLUG = /^[A-Za-z0-9_.-]{1,128}$/
  const VALID_CONNECTOR_TYPES = new Set(['wecom', 'webhook', 'github', 'team', 'slack', 'discord', 'linear', 'google', 'mcp'])
  const VALID_TONES = new Set(['colleague', 'direct', 'warm', 'humorous', 'butler', 'custom'])
  const fallbackConnectorName = (type, appId) => typeof connectorMeta === 'function' ? connectorMeta(type, appId).name : type
  function sortProposalJsonKeys(value) {
    if (!value || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(sortProposalJsonKeys)
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortProposalJsonKeys(value[key])
    return out
  }
  function hashProposalText(input) {
    let h1 = 0xcbf29ce484222325n
    let h2 = 0x9e3779b97f4a7c15n
    const mask = 0xffffffffffffffffn
    for (let i = 0; i < input.length; i++) {
      const code = BigInt(input.charCodeAt(i))
      h1 = ((h1 ^ code) * 0x100000001b3n) & mask
      h2 = (((h2 + code + 0x9e3779b97f4a7c15n) ^ (h2 >> 27n)) * 0x94d049bb133111ebn) & mask
    }
    h2 = (h2 ^ (h2 >> 31n)) & mask
    return `bp1:${input.length.toString(36)}:${h1.toString(16).padStart(16, '0')}:${h2.toString(16).padStart(16, '0')}`
  }
  /** Shared parser & normalizer so storable proposal payload and proposalKey stay strictly aligned. */
  function parseBotProposal(code, agents, catalog) {
    let raw
    try { raw = JSON.parse(code) } catch { throw new Error('预览数据不是有效的 JSON，请让对话重新输出伙伴预览卡。') }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('预览数据不完整，请让对话重新输出伙伴预览卡。')
    const text = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
    const name = text(raw.name, 80)
    if (!name) throw new Error('伙伴预览缺少名字，请让对话补上。')
    const requestedBackendKey = typeof raw.backend_key === 'string' ? raw.backend_key.trim() : ''
    const hasAgents = Array.isArray(agents)
    const backend = hasAgents
      ? ((requestedBackendKey ? agents.find(agent => agent?.backend_key === requestedBackendKey) : undefined) ?? agents[0])
      : null
    const resolvedBackendKey = hasAgents ? (backend?.backend_key ?? '') : requestedBackendKey
    const banner = typeof raw.banner === 'string' && (raw.banner === 'none' || BOT_BANNER_PRESETS.some(row => row.id === raw.banner) || /^color:#[0-9a-fA-F]{6}$/.test(raw.banner)) ? raw.banner : null
    const tone = typeof raw.tone === 'string' && VALID_TONES.has(raw.tone.trim()) ? raw.tone.trim() : null
    const tone_note = text(raw.tone_note, 400)
    const skills = (Array.isArray(raw.skills) ? raw.skills : []).filter(row => row && BOT_SLUG.test(row.slug) && !row.slug.startsWith('.'))
      .filter((row, index, rows) => rows.findIndex(other => other.slug === row.slug) === index).slice(0, 8)
      .map(row => ({ slug: row.slug, source: 'skillhub', name: text(row.name, 120) ?? row.slug, ...(text(row.description, 400) ? { description: text(row.description, 400) } : {}) }))
    const connectorItems = (Array.isArray(raw.connectors) ? raw.connectors : []).flatMap(row => {
      const type = typeof row === 'string' ? row.trim() : text(row?.type, 32)
      if (!type || !VALID_CONNECTOR_TYPES.has(type)) return []
      const cfg = typeof row === 'object' && row?.config && typeof row.config === 'object' && !Array.isArray(row.config) ? row.config : {}
      const explicitName = typeof row === 'object' ? text(row?.name, 64) : null
      return [{ type, name: explicitName || fallbackConnectorName(type, cfg.app_id), explicitName, config: cfg }]
    }).slice(0, 8)
    const normalizeWorkspacePath = value => {
      if (typeof value !== 'string') return null
      const trimmed = value.trim()
      if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0')) return null
      if (!/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return null
      return trimmed
    }
    const rawWorkspaces = Array.isArray(raw.workspaces)
      ? raw.workspaces.map(row => normalizeWorkspacePath(typeof row === 'string' ? row : row?.path)).filter(Boolean)
      : []
    const legacyCwd = normalizeWorkspacePath(raw.default_cwd)
    const storedWorkspaces = [...new Set([...rawWorkspaces, ...(legacyCwd ? [legacyCwd] : [])])].slice(0, 16)
    const rawRoutineEntries = (Array.isArray(raw.routines) ? raw.routines : []).flatMap(row => {
      const rawId = typeof row === 'string' ? text(row, 64) : text(row?.id, 64)
      if (!rawId) return []
      const customCron = typeof row === 'object' && typeof row?.cron === 'string' && /^\S+( \S+){4}$/.test(row.cron.trim()) ? row.cron.trim() : null
      const chat = typeof row === 'object' ? text(row?.wecom_chat_id, 128) : null
      return [{ id: rawId, cron: customCron, wecom_chat_id: chat }]
    })
    const routineKeyItems = rawRoutineEntries
      .filter((row, index, rows) => rows.findIndex(other => other.id === row.id) === index)
      .slice(0, 6)
    const hasCatalog = Array.isArray(catalog)
    // Routines name a catalog entry; the time and WeCom chat may differ.
    const routines = rawRoutineEntries.flatMap(entry => {
      if (hasCatalog) {
        const routine = catalog.find(item => item.id === entry.id)
        if (!routine) return []
        return [{ ...routine, cron: entry.cron ?? routine.cron, ...(entry.wecom_chat_id ? { wecom_chat_id: entry.wecom_chat_id } : {}) }]
      }
      return [{ id: entry.id, cron: entry.cron, ...(entry.wecom_chat_id ? { wecom_chat_id: entry.wecom_chat_id } : {}) }]
    }).filter((row, index, rows) => rows.findIndex(other => other.id === row.id) === index).slice(0, 6)
    return {
      bot: {
        name, tagline: text(raw.tagline, 120), persona: typeof raw.persona === 'string' ? raw.persona.trim().slice(0, 16000) : '',
        ...(tone ? { tone } : {}), ...(tone_note ? { tone_note } : {}),
        backend_key: resolvedBackendKey, model: text(raw.model, 160),
        permission_ceiling: BOT_CEILINGS.some(row => row.value === raw.permission_ceiling) ? raw.permission_ceiling : 'default',
        default_cwd: null,
        ...(storedWorkspaces.length ? { workspaces: storedWorkspaces } : {}),
        avatar: typeof raw.avatar === 'string' && /^gallery\/[^/\\\x00]+$/.test(raw.avatar) && !raw.avatar.includes('..') ? raw.avatar : null,
        banner, template: text(raw.template, 64), ...(raw.outbound === 'draft' ? { outbound: 'draft' } : {}),
      },
      skills,
      connectors: connectorItems.map(({ explicitName: _explicit, ...item }) => item),
      connectorKeyItems: connectorItems.map(item => ({ type: item.type, name: item.explicitName, config: sortProposalJsonKeys(item.config) })),
      routineKeyItems,
      workspaces: storedWorkspaces,
      routines,
      agentMissing: Boolean(requestedBackendKey) && resolvedBackendKey !== requestedBackendKey,
    }
  }
  /** A proposal from the 创建伙伴 conversation, reduced to what a bot may store. */
  function botProposal(code, agents, catalog = []) {
    const { connectorKeyItems: _c, routineKeyItems: _r, ...proposal } = parseBotProposal(code, agents, catalog)
    return proposal
  }
  /** Canonical fingerprint for a kode-bot proposal; decoupled from async routines catalog loading. */
  function botProposalKey(code, agents = botsSnapshot?.data?.agents) {
    const fallback = `raw:${String(code ?? '').trim()}`
    if (typeof code !== 'string' || !code.trim()) return fallback
    let parsed
    try { parsed = parseBotProposal(code, agents) } catch { return fallback }
    const { bot, skills, connectorKeyItems, routineKeyItems, workspaces } = parsed
    const canonical = JSON.stringify({
      name: bot.name,
      tagline: bot.tagline,
      persona: bot.persona,
      tone: bot.tone ?? null,
      tone_note: bot.tone_note ?? null,
      backend_key: bot.backend_key,
      model: bot.model,
      permission_ceiling: bot.permission_ceiling,
      workspaces,
      avatar: bot.avatar,
      banner: bot.banner,
      template: bot.template,
      outbound: bot.outbound ?? null,
      skills: skills.map(row => ({ slug: row.slug, name: row.name, description: row.description ?? null })),
      connectors: connectorKeyItems,
      routines: routineKeyItems,
    })
    return hashProposalText(canonical)
  }
  const BOT_PROPOSAL_DONE_KEY = 'kode.dsh.botProposalsDone:v1'
  const BOT_PROPOSAL_DONE_LIMIT = 128
  const BOT_PROPOSAL_FAILED_MAX_ITEMS = 24
  const BOT_PROPOSAL_FAILED_MAX_LEN = 240
  let botProposalDoneCache = null
  let botProposalDoneCacheStorage = undefined
  let botProposalStorageListenerTarget = null
  function botProposalStorage() {
    try { return typeof localStorage !== 'undefined' ? localStorage : globalThis.localStorage } catch { return undefined }
  }
  function normalizeBotProposalFailed(failed) {
    if (!Array.isArray(failed)) return []
    const out = []
    const seen = new Set()
    for (const item of failed) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim().slice(0, BOT_PROPOSAL_FAILED_MAX_LEN)
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
      if (out.length >= BOT_PROPOSAL_FAILED_MAX_ITEMS) break
    }
    return out
  }
  function ensureBotProposalStorageListener() {
    const target = typeof window !== 'undefined' && typeof window?.addEventListener === 'function'
      ? window
      : (typeof globalThis.addEventListener === 'function' ? globalThis : null)
    if (!target || botProposalStorageListenerTarget === target) return
    botProposalStorageListenerTarget = target
    target.addEventListener('storage', event => {
      if (!event || !event.key || event.key === BOT_PROPOSAL_DONE_KEY) {
        botProposalDoneCache = null
      }
    })
  }
  function resetBotProposalDoneCache() {
    botProposalDoneCache = null
    botProposalDoneCacheStorage = undefined
  }
  function loadBotProposalDoneMapFromStorage(storage) {
    const out = Object.create(null)
    if (!storage || typeof storage.getItem !== 'function') return out
    try {
      const raw = storage.getItem(BOT_PROPOSAL_DONE_KEY)
      if (!raw || typeof raw !== 'string') return out
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
      for (const [key, entry] of Object.entries(parsed)) {
        if (!key || key === '__proto__') continue
        if (typeof entry === 'string' && entry.trim()) {
          out[key] = { botId: entry.trim(), at: 0 }
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.botId === 'string' && entry.botId.trim()) {
          const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim() ? entry.sessionId.trim() : undefined
          const failed = normalizeBotProposalFailed(entry.failed)
          const at = Number.isFinite(entry.at) ? entry.at : 0
          out[key] = {
            botId: entry.botId.trim(),
            ...(sessionId ? { sessionId } : {}),
            ...(failed.length ? { failed } : {}),
            at,
          }
        }
      }
    } catch { /* Disabled, corrupted or inaccessible storage falls back to memory. */ }
    return out
  }
  function getBotProposalDoneMap(storage = botProposalStorage()) {
    ensureBotProposalStorageListener()
    if (botProposalDoneCache !== null && botProposalDoneCacheStorage === storage) {
      return botProposalDoneCache
    }
    botProposalDoneCache = loadBotProposalDoneMapFromStorage(storage)
    botProposalDoneCacheStorage = storage
    return botProposalDoneCache
  }
  function writeBotProposalDoneMap(rows, storage = botProposalStorage()) {
    botProposalDoneCache = rows
    botProposalDoneCacheStorage = storage
    if (!storage || typeof storage.setItem !== 'function') return
    try { storage.setItem(BOT_PROPOSAL_DONE_KEY, JSON.stringify(rows)) } catch { /* Ignore quota or sandbox errors. */ }
  }
  function readBotProposalDone(proposalKey, storage = botProposalStorage()) {
    if (!proposalKey || proposalKey.startsWith('raw:')) return null
    const rows = getBotProposalDoneMap(storage)
    return Object.hasOwn(rows, proposalKey) ? rows[proposalKey] : null
  }
  function touchBotProposalDone(proposalKey, storage = botProposalStorage()) {
    if (!proposalKey || proposalKey.startsWith('raw:')) return
    const rows = getBotProposalDoneMap(storage)
    if (!Object.hasOwn(rows, proposalKey)) return
    const keys = Object.keys(rows)
    if (keys[keys.length - 1] === proposalKey) return
    const current = rows[proposalKey]
    delete rows[proposalKey]
    rows[proposalKey] = { ...current, at: Date.now() }
    writeBotProposalDoneMap(rows, storage)
  }
  function saveBotProposalDone(proposalKey, botId, sessionId = null, failed = null, storage = botProposalStorage()) {
    if (!proposalKey || proposalKey.startsWith('raw:') || typeof botId !== 'string' || !botId.trim()) return
    const rows = getBotProposalDoneMap(storage)
    const cleanBotId = botId.trim()
    const prev = Object.hasOwn(rows, proposalKey) && rows[proposalKey]?.botId === cleanBotId ? rows[proposalKey] : null
    const cleanSessionId = typeof sessionId === 'string' && sessionId.trim()
      ? sessionId.trim()
      : prev?.sessionId
    const cleanFailed = Array.isArray(failed)
      ? normalizeBotProposalFailed(failed)
      : (prev?.failed ?? [])
    delete rows[proposalKey]
    rows[proposalKey] = {
      botId: cleanBotId,
      ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
      ...(cleanFailed.length ? { failed: cleanFailed } : {}),
      at: Date.now(),
    }
    const keys = Object.keys(rows)
    if (keys.length > BOT_PROPOSAL_DONE_LIMIT) {
      for (const oldKey of keys.slice(0, keys.length - BOT_PROPOSAL_DONE_LIMIT)) delete rows[oldKey]
    }
    writeBotProposalDoneMap(rows, storage)
  }
  function removeBotProposalDone(proposalKey, storage = botProposalStorage()) {
    if (!proposalKey || proposalKey.startsWith('raw:')) return
    const rows = getBotProposalDoneMap(storage)
    if (!Object.hasOwn(rows, proposalKey)) return
    delete rows[proposalKey]
    writeBotProposalDoneMap(rows, storage)
  }
  /** Create a bot, install its skills, routines and connectors, and optionally
   *  kick off its proactive first-meeting greeting session. */
  async function createBot(bot, skills, onProgress, { routines = [], enableRoutines = true, connectors = [], greet = false, onCreated } = {}) {
    if (!bot.backend_key) throw new Error('这台电脑的 dsh 里还没有可用的 Agent')
    let payloadBot = bot
    if (payloadBot.delegation === undefined && typeof fetchGlobalDelegationConfig === 'function') {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(3000) : undefined
      const globalDelegation = await fetchGlobalDelegationConfig(signal).catch(() => null)
      if (globalDelegation && Array.isArray(globalDelegation.roles)) {
        payloadBot = {
          ...payloadBot,
          delegation: {
            enabled: null,
            triggerPrompt: globalDelegation.triggerPrompt ?? null,
            roles: globalDelegation.roles,
          },
        }
      }
    }
    const before = new Set((botsSnapshot.data?.bots ?? (await botsCall()).bots).map(row => row.id))
    const view = await botsCall({ action: 'upsert', bot: payloadBot })
    publishBots({ data: view, error: '' })
    // `saved_id` names the stored bot exactly; fall back to the roster diff on older services.
    const created = (view.saved_id && view.bots.find(row => row.id === view.saved_id)) ?? view.bots.find(row => !before.has(row.id))
    if (!created) throw new Error('伙伴已保存，但没能确认它的编号，请到伙伴页查看。')
    onCreated?.(created)
    const failed = []
    for (const [index, skill] of skills.entries()) {
      onProgress?.(kodeT('正在安装技能 {n}/{total}：{name}', { n: index + 1, total: skills.length, name: skill.name }))
      try { publishBots({ data: await botsCall({ action: 'skill_install', id: created.id, source: 'skillhub', slug: skill.slug, name: skill.name, description: skill.description }), error: '' }) }
      catch (failure) { failed.push(`${skill.name}（${failure.message}）`) }
    }
    for (const [index, routine] of routines.entries()) {
      onProgress?.(kodeT('正在设置日常节奏 {n}/{total}：{name}', { n: index + 1, total: routines.length, name: routine.name }))
      try { publishWatches({ data: await watchesCall({ action: 'watch_upsert', bot: created.id, enabled: enableRoutines, spec: watchSpec(routineDraft(routine, { post_to_wecom: routine.wecom_chat_id ?? '' })) }), error: '' }) }
      catch (failure) { failed.push(`${routine.name}（${failure.message}）`) }
    }
    for (const [index, connector] of connectors.entries()) {
      const label = connector.name || fallbackConnectorName(connector.type)
      onProgress?.(kodeT('正在接入连接器 {n}/{total}：{name}', { n: index + 1, total: connectors.length, name: label }))
      try { publishBots({ data: await botsCall({ action: 'connector_upsert', bot_id: created.id, connector }), error: '' }) }
      catch (failure) { failed.push(kodeT('连接器 {name}（{message}）', { name: label, message: failure.message })) }
    }
    let sessionId = null
    if (greet) {
      onProgress?.(kodeT('正在让 {name} 准备向你打招呼…', { name: created.name }))
      try {
        const greeted = await botsCall({ action: 'greet', id: created.id, idempotency_key: `bot-greet-${created.id}` })
        sessionId = greeted?.sessionId ?? null
        if (sessionId && typeof bindBotMainSession === 'function') bindBotMainSession(created.id, sessionId)
        if (typeof refreshBots === 'function') void refreshBots()
      } catch (failure) {
        failed.push(kodeT('自动打招呼（{message}）', { message: failure.message }))
      }
    }
    return { bot: created, failed, ...(sessionId ? { sessionId } : {}) }
  }
  // One creation per normalized proposal, surviving message re-renders, session remounts, and restarts.
  const proposalRuns = new Map()
  const proposalKeyListeners = new Map()
  const isAuthoritativeBotsRoster = data => Array.isArray(data?.bots) && data.partial !== true
  function subscribeBotProposalKey(key, listener) {
    let set = proposalKeyListeners.get(key)
    if (!set) { set = new Set(); proposalKeyListeners.set(key, set) }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (!set.size) proposalKeyListeners.delete(key)
    }
  }
  function notifyBotProposalKey(key, nextState) {
    const set = proposalKeyListeners.get(key)
    if (!set) return
    for (const listener of [...set]) listener(nextState, key)
  }
  function clearBotProposalRuns() {
    proposalRuns.clear()
    resetBotProposalDoneCache()
  }
  function cleanupStaleBotProposal(proposalKey) {
    proposalRuns.delete(proposalKey)
    removeBotProposalDone(proposalKey)
  }
  function readActiveBotProposalRun(proposalKey, data) {
    const run = proposalRuns.get(proposalKey)
    if (!run) return { state: null, stale: false }
    const rosterBots = Array.isArray(data?.bots) ? data.bots : null
    if (rosterBots && run.createdBotId && rosterBots.some(row => row?.id === run.createdBotId)) {
      run.createdConfirmed = true
    }
    if (run.state.phase === 'done' && rosterBots) {
      const matchedBot = rosterBots.find(row => row?.id === run.state.id)
      if (matchedBot) {
        run.createdConfirmed = true
        if (!run.state.sessionId && !matchedBot.main_session_recoverable && matchedBot.main_session_id) {
          return { state: { ...run.state, sessionId: matchedBot.main_session_id }, stale: false }
        }
      } else if (run.createdConfirmed && isAuthoritativeBotsRoster(data)) {
        return { state: null, stale: true }
      }
    }
    return { state: run.state, stale: false }
  }
  function resolveBotProposalDoneFromRoster(proposalKey, data) {
    const rosterBots = Array.isArray(data?.bots) ? data.bots : null
    if (!rosterBots) return { state: null, stale: false }
    const persisted = readBotProposalDone(proposalKey)
    if (!persisted) return { state: null, stale: false }
    const matchedBot = rosterBots.find(row => row?.id === persisted.botId)
    if (!matchedBot) {
      return { state: null, stale: isAuthoritativeBotsRoster(data) }
    }
    const sessionId = (!matchedBot.main_session_recoverable && typeof matchedBot.main_session_id === 'string' && matchedBot.main_session_id)
      ? matchedBot.main_session_id
      : (matchedBot.main_session_id === null && data?.partial !== true ? null : (persisted.sessionId ?? null))
    return {
      state: {
        phase: 'done',
        id: matchedBot.id,
        ...(sessionId ? { sessionId } : {}),
        failed: persisted.failed ? [...persisted.failed] : [],
      },
      stale: false,
    }
  }
  function BotProposalCard({ code, streaming }) {
    const { data } = useBots()
    const proposalKey = botProposalKey(code, data?.agents)
    const [state, setState] = useState(() => (
      readActiveBotProposalRun(proposalKey, data).state
      ?? resolveBotProposalDoneFromRoster(proposalKey, data).state
      ?? { phase: 'idle' }
    ))
    const [personaExpanded, setPersonaExpanded] = useState(false)
    const [tracker] = useState(() => ({
      key: proposalKey,
      effectKey: proposalKey,
      effectSubscribed: false,
      latestData: data,
      setState: null,
      detach: null,
      listener: null,
    }))
    tracker.setState = setState
    tracker.latestData = data
    if (!tracker.listener) {
      tracker.listener = (next, sourceKey) => {
        if (tracker.key === sourceKey) tracker.setState(next)
      }
    }
    let localState = state
    let activePersonaExpanded = personaExpanded
    if (tracker.key !== proposalKey) {
      if (tracker.detach) { tracker.detach(); tracker.detach = null }
      tracker.effectSubscribed = false
      tracker.key = proposalKey
      localState = readActiveBotProposalRun(proposalKey, data).state
        ?? resolveBotProposalDoneFromRoster(proposalKey, data).state
        ?? { phase: 'idle' }
      activePersonaExpanded = false
      setState(localState)
      if (personaExpanded) setPersonaExpanded(false)
    }
    const memLookup = readActiveBotProposalRun(proposalKey, data)
    const persistedLookup = memLookup.state ? { state: null, stale: false } : resolveBotProposalDoneFromRoster(proposalKey, data)
    const hasStaleRecord = memLookup.stale || persistedLookup.stale
    const activeState = memLookup.state
      ?? persistedLookup.state
      ?? (localState.phase === 'idle' ? localState : { phase: 'idle' })
    const persistedDoneId = persistedLookup.state?.id ?? null
    useEffect(() => {
      if (tracker.detach) { tracker.detach(); tracker.detach = null }
      tracker.effectSubscribed = true
      const currentData = tracker.latestData
      if (tracker.effectKey !== proposalKey) {
        tracker.effectKey = proposalKey
        tracker.key = proposalKey
        setState(
          readActiveBotProposalRun(proposalKey, currentData).state
          ?? resolveBotProposalDoneFromRoster(proposalKey, currentData).state
          ?? { phase: 'idle' },
        )
        setPersonaExpanded(false)
      } else {
        const live = readActiveBotProposalRun(proposalKey, currentData).state
          ?? resolveBotProposalDoneFromRoster(proposalKey, currentData).state
        if (live) setState(live)
      }
      const unsubscribe = subscribeBotProposalKey(proposalKey, (next, key) => tracker.listener(next, key))
      return () => {
        tracker.effectSubscribed = false
        unsubscribe()
        if (tracker.detach) { tracker.detach(); tracker.detach = null }
      }
    }, [proposalKey])
    useEffect(() => {
      if (!hasStaleRecord) return
      cleanupStaleBotProposal(proposalKey)
      setState(prev => (prev.phase === 'idle' ? prev : { phase: 'idle' }))
    }, [proposalKey, hasStaleRecord])
    useEffect(() => {
      if (persistedDoneId) touchBotProposalDone(proposalKey)
    }, [proposalKey, persistedDoneId])
    if (streaming || !data) {
      const loadingTitle = streaming ? '正在生成伙伴预览…' : '正在读取伙伴…'
      return h('div', { className: 'kode-bot-proposal is-loading', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'kode-bp-topband', 'aria-hidden': true }),
        h('div', { className: 'kode-bp-head' },
          h('div', { className: 'kode-bp-id' },
            h('span', { className: 'kode-bp-avatar-fallback is-loading', 'aria-hidden': true }, h(IconLoadingOutlineRegular, { size: 18 })),
            h('div', { className: 'kode-bp-titles' },
              h('div', { className: 'kode-bp-name-row' },
                h('span', { className: 'kode-bp-name' }, loadingTitle),
                streaming && h('span', { className: 'kode-bp-badge is-bot' }, '流式解析中')),
              h('div', { className: 'kode-bp-skel', style: { width: '68%' }, 'aria-hidden': true })))),
        h('div', { className: 'kode-bp-body', 'aria-hidden': true },
          h('div', { className: 'kode-bp-skel is-block', style: { width: '92%' } }),
          h('div', { className: 'kode-bp-grid' },
            h('div', { className: 'kode-bp-skel is-cell' }),
            h('div', { className: 'kode-bp-skel is-cell' }))))
    }
    let proposal
    try { proposal = botProposal(code, data.agents, data.routines ?? []) } catch (failure) {
      return h('div', { className: 'kode-bot-proposal is-error', role: 'alert' },
        h('div', { className: 'kode-bp-topband is-error', 'aria-hidden': true }),
        h('div', { className: 'kode-bp-head' },
          h('div', { className: 'kode-bp-id' },
            h('span', { className: 'kode-bp-avatar-fallback is-error', 'aria-hidden': true }, '!'),
            h('div', { className: 'kode-bp-titles' },
              h('div', { className: 'kode-bp-name-row' },
                h('h3', { className: 'kode-bp-name' }, '伙伴预览校验未通过'),
                h('span', { className: 'kode-bp-badge is-err' }, '配置需修正'))))),
        h('div', { className: 'kode-bp-body' },
          h('div', { className: 'kode-bp-notice is-err' }, h(Failure, { text: failure.message }))),
        h('div', { className: 'kode-bp-footer' },
          h('span', { className: 'kode-bp-footer-note' }, '请让对话重新输出伙伴预览卡。')))
    }
    const { bot, skills, routines, connectors, workspaces = [] } = proposal
    const agent = data.agents.find(row => row.backend_key === bot.backend_key)
    const agentLabel = agent?.name ?? (bot.backend_key ? kodeT('{name} 不可用', { name: bot.backend_key }) : kodeT('默认 Agent'))
    const toneLabel = typeof toneMeta === 'function' ? toneMeta(bot.tone).label : (bot.tone || '靠谱同事')
    const ceilingText = typeof ceilingLabel === 'function' ? ceilingLabel(bot.permission_ceiling) : (BOT_CEILINGS.find(row => row.value === bot.permission_ceiling)?.label ?? bot.permission_ceiling)
    const formatCron = expr => typeof cronLabel === 'function' ? cronLabel(expr) : expr
    const compactPath = value => String(value).replace(/^\/(?:Users|home)\/[^/]+/, '~')
    const isWorking = activeState.phase === 'working'
    const isDone = activeState.phase === 'done'
    const hasPartialFail = isDone && activeState.failed?.length > 0
    const cardTone = hasPartialFail ? ' is-warn' : isDone ? ' is-done' : activeState.error ? ' is-error' : isWorking ? ' is-working' : ''
    const topBandTone = isDone && !hasPartialFail ? ' is-done' : activeState.error ? ' is-error' : ''
    const avatarStatus = isWorking ? 'delegating' : isDone ? 'done' : 'idle'
    const monogram = Array.from(String(bot.name || '伙').trim())[0] || '伙'
    const avatarNode = typeof AgentAvatar !== 'undefined' && AgentAvatar && typeof botProfile === 'function'
      ? h('span', { className: 'kode-bp-avatar' },
        h(AgentAvatar, { profile: botProfile({ ...bot, agent_type: agent?.type }), host: 'local', size: 44, status: avatarStatus, preview: true }))
      : h('span', { className: `kode-bp-avatar-fallback${isWorking ? ' is-working' : isDone ? ' is-done' : ''}`, 'aria-hidden': true }, monogram)
    const phaseBadge = isWorking
      ? h('span', { className: 'kode-bp-badge is-accent' }, h('span', { className: 'kode-bp-dot is-blue is-pulse', 'aria-hidden': true }), '创建中')
      : hasPartialFail
        ? h('span', { className: 'kode-bp-badge is-warn' }, '已创建 · 部分失败')
        : isDone
          ? h('span', { className: 'kode-bp-badge is-ok' }, '✓ 已创建')
          : h('span', { className: 'kode-bp-badge is-bot' }, '待确认')
    const create = () => {
      if (hasStaleRecord) cleanupStaleBotProposal(proposalKey)
      if (isWorking || (isDone && !hasStaleRecord) || proposalRuns.has(proposalKey)) return
      const runKey = proposalKey
      if (!tracker.effectSubscribed) {
        if (tracker.detach) tracker.detach()
        tracker.detach = subscribeBotProposalKey(runKey, (next, key) => tracker.listener(next, key))
      }
      const run = { state: { phase: 'working', note: '正在创建伙伴…' }, createdConfirmed: false, createdBotId: null }
      const publish = next => {
        run.state = next
        notifyBotProposalKey(runKey, next)
      }
      const rosterHasBot = id => (
        (Array.isArray(botsSnapshot?.data?.bots) && botsSnapshot.data.bots.some(row => row?.id === id))
        || (Array.isArray(tracker.latestData?.bots) && tracker.latestData.bots.some(row => row?.id === id))
      )
      const latestAuthoritativeBots = () => {
        if (isAuthoritativeBotsRoster(botsSnapshot?.data)) return botsSnapshot.data.bots
        if (isAuthoritativeBotsRoster(tracker.latestData)) return tracker.latestData.bots
        return null
      }
      proposalRuns.set(runKey, run)
      publish(run.state)
      createBot(bot, skills, note => publish({ phase: 'working', note }), {
        routines,
        connectors,
        greet: true,
        onCreated: created => {
          if (!created?.id) return
          run.createdBotId = created.id
          if (rosterHasBot(created.id)) run.createdConfirmed = true
          saveBotProposalDone(runKey, created.id)
        },
      }).then(
        result => {
          if (rosterHasBot(result.bot.id)) {
            run.createdConfirmed = true
          } else {
            const authoritativeBots = latestAuthoritativeBots()
            if (run.createdConfirmed && authoritativeBots && !authoritativeBots.some(row => row?.id === result.bot.id)) {
              cleanupStaleBotProposal(runKey)
              publish({ phase: 'idle' })
              return
            }
          }
          saveBotProposalDone(runKey, result.bot.id, result.sessionId ?? null, result.failed)
          publish({ phase: 'done', id: result.bot.id, ...(result.sessionId ? { sessionId: result.sessionId } : {}), failed: result.failed })
          if (result.sessionId && typeof openBotChat === 'function') {
            try { void Promise.resolve(openBotChat(result.sessionId)).catch(() => {}) } catch { /* ignore navigation error */ }
          }
        },
        failure => {
          cleanupStaleBotProposal(runKey)
          publish({ phase: 'idle', error: failure.message })
        },
      )
    }
    const canOpenChat = Boolean(activeState.sessionId && typeof openBotChat === 'function')
    const openSettings = () => {
      requestedBotProfile = activeState.id; openBotsPage?.(); window?.dispatchEvent?.(new CustomEvent('kode-bot-profile'))
    }
    const open = () => {
      if (canOpenChat) { void openBotChat(activeState.sessionId); return }
      openSettings()
    }
    const skillChips = skills.length > 0
      ? (typeof BotSkillChips !== 'undefined' && BotSkillChips
        ? h(BotSkillChips, { skills })
        : h('span', { className: 'kode-bot-skill-chips' }, ...skills.map(skill => h('span', { key: skill.slug, className: 'kode-bot-skill-chip', title: skill.description || skill.slug }, `✦ ${skill.name}`))))
      : null
    const connectorChips = connectors.length > 0
      ? (typeof BotConnectorChips !== 'undefined' && BotConnectorChips
        ? h(BotConnectorChips, { connectors })
        : h('span', { className: 'kode-bot-skill-chips' }, ...connectors.map((conn, index) => h('span', { key: conn.id ?? `${conn.type}:${index}`, className: 'kode-bot-skill-chip' }, conn.name || conn.type))))
      : null
    const hasLeftSpec = workspaces.length > 0 || Boolean(skillChips) || Boolean(connectorChips)
    const hasRightSpec = routines.length > 0
    const showGrid = hasLeftSpec || hasRightSpec
    const gridSingle = hasLeftSpec !== hasRightSpec
    return h('div', { className: `kode-bot-proposal${cardTone}`, 'data-phase': activeState.phase },
      h('div', { className: `kode-bp-topband${topBandTone}`, 'aria-hidden': true }),
      isWorking && h('div', { className: 'kode-bp-progress', 'aria-hidden': true }, h('div', { className: 'kode-bp-progress-fill' })),
      h('div', { className: 'kode-bp-head' },
        h('div', { className: 'kode-bp-id' },
          avatarNode,
          h('div', { className: 'kode-bp-titles' },
            h('div', { className: 'kode-bp-name-row' },
              h('h3', { className: 'kode-bp-name', title: bot.name }, bot.name),
              phaseBadge),
            bot.tagline && h('p', { className: 'kode-bp-tagline', title: bot.tagline }, bot.tagline))),
        h('div', { className: 'kode-bp-head-right' },
          h('span', { className: 'kode-bp-tag is-accent' }, agentLabel),
          bot.model && h('span', { className: 'kode-bp-tag is-mono' }, bot.model))),
      h('div', { className: 'kode-bp-body' },
        h('div', { className: 'kode-bp-tags' },
          h('span', { className: 'kode-bp-tag', title: bot.tone_note || undefined }, kodeT('语气 · {label}', { label: toneLabel })),
          h('span', { className: 'kode-bp-tag' }, ceilingText),
          bot.outbound === 'draft' && h('span', { className: 'kode-bp-tag is-bot' }, '对外消息先起草')),
        bot.persona && h('div', { className: 'kode-bp-persona-box' },
          h('div', { className: 'kode-bp-persona-head' },
            h('span', { className: 'kode-bp-sec-label' }, '职责与人设'),
            h('button', {
              type: 'button',
              className: 'kode-bp-text-toggle',
              'aria-expanded': activePersonaExpanded,
              onClick: () => setPersonaExpanded(!activePersonaExpanded),
            }, activePersonaExpanded ? '收起人设 ▴' : '展开完整人设 ▾')),
          h('p', { className: `kode-bp-persona-text${activePersonaExpanded ? '' : ' is-clamped'}` }, bot.persona)),
        showGrid && h('div', { className: `kode-bp-grid${gridSingle ? ' is-single' : ''}` },
          hasLeftSpec && h('div', { className: 'kode-bp-spec-cell' },
            h('span', { className: 'kode-bp-sec-label' }, '工作区与能力'),
            workspaces.length > 0 && h('div', { className: 'kode-bp-workspaces' },
              ...workspaces.map(path => h('div', { key: path, className: 'kode-bp-kv-row', title: path },
                h('span', { className: 'kode-bp-kv-icon', 'aria-hidden': true }, '📁'),
                h('span', { className: 'kode-bp-kv-path' }, compactPath(path))))),
            skillChips,
            connectorChips),
          hasRightSpec && h('div', { className: 'kode-bp-spec-cell' },
            h('span', { className: 'kode-bp-sec-label' }, kodeT('日常节奏（{n}）', { n: routines.length })),
            h('ul', { className: 'kode-bp-routine-list' }, ...routines.map(routine =>
              h('li', { key: routine.id, className: 'kode-bp-routine-item' },
                h('div', { className: 'kode-bp-routine-main' },
                  h('strong', { className: 'kode-bp-routine-name', title: routine.name }, routine.name),
                  h('span', { className: 'kode-bp-routine-meta' }, `${formatCron(routine.cron)}${routine.wecom_chat_id ? kodeT(' · 同步到企微 {name}', { name: routine.wecom_chat_id }) : ''}`)),
                h('span', { className: 'kode-bp-tag' }, '启用')))))),
        proposal.agentMissing && h('div', { className: 'kode-bp-notice is-warn', role: 'status' },
          h('span', { 'aria-hidden': true }, '⚠'),
          h('span', null, kodeT('对话里选的 Agent 在这台电脑不可用，改用 {name}。', { name: agent?.name ?? kodeT('默认 Agent') }))),
        hasPartialFail && h('div', { className: 'kode-bp-notice is-warn', role: 'alert' },
          h('span', { 'aria-hidden': true }, '⚠'),
          h(Failure, { text: kodeT('这些没设置成功，可以在伙伴设置里重试：{list}', { list: activeState.failed.join('、') }) })),
        activeState.error && h('div', { className: 'kode-bp-notice is-err', role: 'alert' },
          h(Failure, { text: activeState.error }))),
      h('div', { className: 'kode-bp-footer kode-bot-proposal-actions' },
        isDone
          ? h('span', { className: `kode-bp-footer-note${hasPartialFail ? '' : ' is-ok'}` },
            hasPartialFail ? '伙伴已创建，可在伙伴设置中重试失败项' : '✓ 伙伴已创建并准备就绪')
          : isWorking
            ? h('span', { className: 'kode-bp-footer-note', role: 'status', 'aria-live': 'polite' },
              h('span', { className: 'kode-bp-dot is-blue is-pulse', 'aria-hidden': true }),
              activeState.note || '正在创建伙伴…')
            : h('span', { className: 'kode-bp-footer-note' }, '想改哪里直接告诉我。'),
        h('div', { className: 'kode-bp-footer-actions' },
          isDone && canOpenChat && h(Button, { variant: 'outline', size: 'sm', onClick: openSettings }, '伙伴设置'),
          isDone
            ? h(Button, { variant: 'primary', onClick: open }, canOpenChat ? '已创建 · 打开对话' : '已创建 · 打开伙伴')
            : h(Button, { variant: 'primary', disabled: isWorking || !bot.backend_key, onClick: create }, isWorking ? '创建中…' : '创建伙伴并打招呼'))))
  }
  function BotPluginChips({ plugins = [], empty = '' }) {
    if (!plugins.length) return empty ? h('span', { className: 'kode-secondary' }, empty) : null
    return h('span', { className: 'kode-bot-skill-chips kode-bot-plugin-chips' }, ...plugins.map(plugin =>
      h('span', {
        key: plugin.capId || plugin.id || plugin.name,
        className: `kode-bot-skill-chip kode-bot-plugin-chip${plugin.scope === 'bots' ? ' is-exclusive' : ''}`,
        title: plugin.scope === 'bots' ? `${plugin.name}（仅限指定伙伴）` : `${plugin.name}（全局继承）`,
      }, plugin.name)))
  }
  // Profile card body shared by the roster popover and proposals.
  function BotNameplate({ bot, library, agentName, live = false, routines, plugins = null, children }) {
    const [display] = useBackgroundPreference()
    const hubSnap = typeof useHubData === 'function' ? useHubData('local', { load: live }) : { data: null }
    const effectivePlugins = Array.isArray(plugins)
      ? plugins
      : (bot?.id && typeof botEffectivePlugins === 'function' ? botEffectivePlugins(hubSnap?.data, bot.id).all : [])
    const banner = display !== 'off' ? botBannerStyle(library, bot) : botBannerStyle(library, { ...bot, avatar: null })
    return h('div', { className: `kode-bot-nameplate${banner ? ' has-banner' : ''}`, style: botBannerVars(banner) },
      h('div', { className: 'kode-bot-nameplate-banner' }),
      h('div', { className: 'kode-bot-nameplate-avatar' }, live ? h(BotAvatar, { bot, size: 72 }) : h(AgentAvatar, { profile: botProfile(bot), host: 'local', size: 72, preview: true })),
      h('div', { className: 'kode-bot-nameplate-body' },
        h('h3', { className: 'kode-bot-nameplate-name' }, bot.name),
        bot.tagline && h('p', { className: 'kode-bot-nameplate-tagline' }, bot.tagline),
        h('div', { className: 'kode-bot-nameplate-tags' },
          h('span', { className: 'kode-agent-tag' }, agentName ?? bot.agent ?? kodeT('{name} 不可用', { name: bot.backend_key })),
          bot.model && h('span', { className: 'kode-agent-tag' }, bot.model),
          h('span', { className: 'kode-agent-tag', title: bot.tone_note || undefined }, kodeT('语气 · {label}', { label: toneMeta(bot.tone).label })),
          h('span', { className: 'kode-agent-tag' }, ceilingLabel(bot.permission_ceiling)),
          bot.outbound === 'draft' && h('span', { className: 'kode-agent-tag' }, '对外消息先起草')),
        bot.persona && h('section', null, h('h4', null, '关于'), h('p', { className: 'kode-bot-nameplate-about' }, bot.persona)),
        effectivePlugins.length > 0 && h('section', null, h('h4', null, '插件'), h(BotPluginChips, { plugins: effectivePlugins })),
        h('section', null, h('h4', null, '技能'), h(BotSkillChips, { skills: bot.skills })),
        bot.connectors?.length > 0 && h('section', null, h('h4', null, '连接器'), h(BotConnectorChips, { connectors: bot.connectors })),
        routines?.length > 0 && h('section', null, h('h4', null, '日常节奏'), h('ul', { className: 'kode-bot-routine-list' }, ...routines.map(routine => h('li', { key: routine.id }, h('strong', null, routine.name), h('span', { className: 'kode-secondary' }, ` ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' · 同步到企微 {name}', { name: routine.wecom_chat_id }) : ''}`))))),
        children))
  }
  function BotProfilePopover({ bot, data, anchor, statuses, catalogById, busy, floatingStyle = null, onMouseEnter, onMouseLeave, onMessage, onConnectors, onBoard, onEdit, onClose, onWatches }) {
    const library = useAvatarLibrary(Boolean(bot.avatar)), ref = React.useRef(null)
    useEffect(() => {
      const away = event => { if (ref.current && !ref.current.contains(event.target) && !event.target.closest?.('.kode-bot-rail-item, .kode-bot-line')) onClose() }
      const key = event => { if (event.key === 'Escape') onClose() }
      document.addEventListener('mousedown', away); document.addEventListener('keydown', key)
      return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
    }, [onClose])
    const watchData = useWatches().data
    const watches = watchData?.watches.filter(row => row.bot === bot.id && row.enabled).length ?? 0
    const open = watchData?.tasks?.filter(task => task.bot === bot.id && task.kind === 'task' && !task.closed).length ?? 0
    const conns = (bot.connectors ?? []).filter(row => row.enabled !== false).length
    const { attentionCount: waiting, unseenCount: fresh } = partnerStatus(bot, watchData, statuses, catalogById)
    return h('div', {
      ref,
      className: `kode-bot-popover${floatingStyle ? ' is-floating' : ''}`,
      role: 'dialog',
      'aria-label': kodeT('{name} 的资料', { name: bot.name }),
      style: floatingStyle ?? { '--kode-bot-anchor': `${anchor ?? 48}px` },
      onMouseEnter,
      onMouseLeave,
    },
      h('div', { role: 'button', tabIndex: 0, className: 'kode-bot-popover-edit', title: '点击打开伙伴设置', onClick: onEdit, onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onEdit() } } },
        h(BotNameplate, { bot, library, live: true },
          h('p', { className: 'kode-secondary' }, `${conns ? kodeT('已接 {n} 个连接器 · ', { n: conns }) : ''}${open ? kodeT('跟踪 {n} 个任务 · ', { n: open }) : ''}${watches ? kodeT('关注与定时 {n} 项 · ', { n: watches }) : ''}${kodeT('{n} 个会话', { n: bot.sessions?.length ?? 0 })}`))),
      onWatches && (waiting > 0 || fresh > 0) && h('button', { type: 'button', className: 'kode-bot-popover-notice', onClick: () => onWatches(waiting) },
        [waiting ? kodeT('{n} 件事等你处理', { n: waiting }) : '', fresh ? kodeT('{n} 条新的关注动态', { n: fresh }) : ''].filter(Boolean).join(' · ')),
      // An empty board or connector list hides its block here; 伙伴设置 always keeps the explicit entry.
      h('div', { className: 'kode-bot-popover-actions' },
        h(Button, { variant: 'primary', disabled: busy || !bot.agent, onClick: onMessage }, bot.main_session_id ? '继续对话' : '开始对话'),
        open > 0 && h(Button, { variant: 'outline', disabled: busy, onClick: onBoard }, '看板'),
        conns > 0 && h(Button, { variant: 'outline', disabled: busy, onClick: onConnectors }, '连接器'),
        h(Button, { variant: 'outline', disabled: busy, onClick: onEdit }, h(IconSettingsOutlineRegular, { size: 14, 'aria-hidden': true }), '伙伴设置')))
  }
  // Orca-style quick scratch creator (mirrors NewBotDialog + BotTemplatesDialog prefill):
  // top soft color band, name, one-sentence purpose, agent + model + permissions,
  // connectors & popular MCP apps → instant proactive greeting!
  function BotQuickCreateForm({ data, busy, initialTemplate = null, slots, renderFactorySlot, onSubmit, onCancel }) {
    const [name, setName] = useState(() => initialTemplate?.name ?? '')
    const [tagline, setTagline] = useState(() => initialTemplate?.tagline ?? '')
    const [persona, setPersona] = useState(() => initialTemplate?.persona ?? '')
    const [tone, setTone] = useState(() => initialTemplate?.tone ?? 'colleague')
    const [toneNote, setToneNote] = useState('')
    const [backendKey, setBackendKey] = useState(() => data.agents[0]?.backend_key ?? '')
    const [model, setModel] = useState(null)
    const [ceiling, setCeiling] = useState(() => initialTemplate?.permission_ceiling ?? 'default')
    const [banner, setBanner] = useState(() => initialTemplate?.banner ?? 'preset:blurple')
    const [workspaces, setWorkspaces] = useState([])
    const [selectedConnectors, setSelectedConnectors] = useState([])
    const [selectedApps, setSelectedApps] = useState([])
    const [selectedRoutines, setSelectedRoutines] = useState(() => initialTemplate?.routines ?? [])
    useEffect(() => {
      if (!initialTemplate) return
      setName(initialTemplate.name ?? '')
      setTagline(initialTemplate.tagline ?? '')
      setPersona(initialTemplate.persona ?? '')
      setTone(initialTemplate.tone ?? 'colleague')
      setToneNote('')
      setCeiling(initialTemplate.permission_ceiling ?? 'default')
      setBanner(initialTemplate.banner ?? 'preset:blurple')
      setSelectedRoutines(initialTemplate.routines ?? [])
    }, [initialTemplate?.id])
    const toggleItem = (list, setList, value) => setList(list.includes(value) ? list.filter(item => item !== value) : [...list, value])
    const bannerCss = BOT_BANNER_PRESETS.find(row => row.id === banner)?.css
    const mcpCatalog = data.mcp_app_catalog?.length ? data.mcp_app_catalog : DEFAULT_MCP_APPS
    const popularApps = mcpCatalog.filter(app => ['notion', 'sentry', 'vercel', 'atlassian', 'supabase', 'context7'].includes(app.id))
    const submit = event => {
      event.preventDefault()
      if (!name.trim() || !backendKey) return
      const cleanName = name.trim().slice(0, 80)
      const cleanTagline = tagline.trim().slice(0, 120) || null
      const builtPersona = persona.trim() || `你是「${cleanName}」${cleanTagline ? `，职责是：${cleanTagline}` : ''}。你会通过看板管理任务，清晰简洁地向用户汇报进展，并在遇到重要决策或风险时主动询问用户。`
      const directConnectors = selectedConnectors.map(type => ({
        type,
        name: connectorMeta(type).name,
        config: type === 'github' && workspaces[0] ? { workspace: workspaces[0], watch_commits: true } : {},
      }))
      const appConnectors = selectedApps.map(appId => {
        const app = mcpCatalog.find(row => row.id === appId)
        return { type: 'mcp', name: app?.name ?? appId, config: { app_id: appId } }
      })
      const routines = selectedRoutines.map(id => (data.routines ?? []).find(row => row.id === id)).filter(Boolean)
      void onSubmit({
        bot: {
          name: cleanName,
          tagline: cleanTagline,
          persona: builtPersona,
          tone,
          tone_note: toneNote.trim().slice(0, 400),
          backend_key: backendKey,
          model,
          permission_ceiling: ceiling,
          default_cwd: null,
          workspaces,
          avatar: null,
          banner,
          ...(initialTemplate?.id ? { template: initialTemplate.id } : {}),
          ...(initialTemplate?.outbound === 'draft' ? { outbound: 'draft' } : {}),
        },
        skills: initialTemplate?.skills ?? [],
        connectors: [...directConnectors, ...appConnectors],
        routines,
      })
    }
    return h('form', { className: 'kode-agent-editor kode-bot-quick-create', onSubmit: submit },
      h('div', { className: 'kode-bot-quick-create-band', style: bannerCss ? { '--kode-bot-scene': bannerCss } : undefined },
        h('span', { className: 'kode-bot-quick-create-badge' }, initialTemplate?.glyph || (name.trim().slice(0, 1) || '✦')),
        h('button', { type: 'button', className: 'kode-task-remove', title: '关闭', disabled: busy, onClick: onCancel }, '×')),
      h('div', { className: 'kode-bot-quick-create-head' },
        h('div', null,
          h('h4', null, initialTemplate ? kodeT('基于「{name}」配置伙伴', { name: initialTemplate.name }) : '快速创建伙伴'))),
      h('div', { className: 'kode-watch-grid' },
        h('label', { className: 'kode-field' },
          h('span', null, '名字'),
          h('input', { required: true, autoFocus: true, maxLength: 80, value: name, disabled: busy, placeholder: '例如：大管家、值班助手、PR 审校员', onChange: event => setName(event.target.value) })),
        h('label', { className: 'kode-field' },
          h('span', null, '一句话定位（可选）'),
          h('input', { maxLength: 120, value: tagline, disabled: busy, placeholder: '例如：帮我盯项目进度、整理周报和回复群消息', onChange: event => setTagline(event.target.value) }))),
      h('div', { className: 'kode-field' },
        h('span', null, '语气风格（告别“人机味”）'),
        h(BotTonePicker, { tone, toneNote, presets: data.tone_presets, disabled: busy, compact: true, onChange: next => { setTone(next.tone); setToneNote(next.tone_note) } })),
      h('div', { className: 'kode-watch-grid' },
        h(SelectField, { label: '运行 Agent', value: backendKey, options: data.agents.map(row => ({ value: row.backend_key, label: row.name })), disabled: busy, onChange: value => { setBackendKey(value); setModel(null) } }),
        h(SelectField, { label: '权限上限', value: ceiling, options: BOT_CEILINGS, disabled: busy, onChange: setCeiling })),
      h(BotModelPicker, { profileId: data.agents.find(agent => agent.backend_key === backendKey)?.profile_id, model, disabled: busy, onChange: value => setModel(value || null) }),
      h('p', { className: 'kode-config-note kode-bot-home-create-note' }, '主对话统一落在伙伴专属空间，自动加载人设 AGENTS.md、CLAUDE.md(@AGENTS.md) 与伙伴技能；下方关联项目用于记忆召回、关注/连接器与派发子会话目标。'),
      h(BotWorkspacePicker, { catalog: data.workspaces, value: workspaces, disabled: busy, slots, renderFactorySlot, onChange: setWorkspaces }),
      h('div', { className: 'kode-field' },
        h('span', null, '横幅风格'),
        h('div', { className: 'kode-bot-banner-picker' }, ...BOT_BANNER_PRESETS.slice(0, 6).map(preset =>
          h('button', { key: preset.id, type: 'button', className: 'kode-banner-chip', 'aria-pressed': banner === preset.id, disabled: busy, onClick: () => setBanner(preset.id) }, preset.label)))),
      h('div', { className: 'kode-field' },
        h('span', null, '预接渠道连接器（可选，创建后可在「连接器」里添加 19+ MCP 应用与细调）'),
        h('div', { className: 'kode-connector-quick-picks' }, ...CONNECTOR_TYPES.filter(item => item.type !== 'mcp').map(item =>
          h('button', {
            key: item.type,
            type: 'button',
            className: 'kode-banner-chip kode-connector-pick-chip',
            'aria-pressed': selectedConnectors.includes(item.type),
            disabled: busy,
            title: item.summary,
            onClick: () => toggleItem(selectedConnectors, setSelectedConnectors, item.type),
          }, h(ConnectorIcon, { type: item.type, size: 17, compact: true }), item.name)))),
      popularApps.length > 0 && h('div', { className: 'kode-field' },
        h('span', null, '常用官方 MCP 应用（可选）'),
        h('div', { className: 'kode-connector-quick-picks' }, ...popularApps.map(app =>
          h('button', {
            key: app.id,
            type: 'button',
            className: 'kode-banner-chip kode-connector-pick-chip',
            'aria-pressed': selectedApps.includes(app.id),
            disabled: busy,
            title: app.summary,
            onClick: () => toggleItem(selectedApps, setSelectedApps, app.id),
          }, h(ConnectorIcon, { type: 'mcp', appId: app.id, size: 17, compact: true }), app.name)))),
      data.routines?.length > 0 && h('div', { className: 'kode-field' },
        h('span', null, '日常节奏（可选）'),
        h('div', { className: 'kode-bot-routine-picks' }, ...data.routines.map(routine =>
          h('button', {
            key: routine.id,
            type: 'button',
            className: 'kode-banner-chip',
            'aria-pressed': selectedRoutines.includes(routine.id),
            disabled: busy,
            title: routine.summary,
            onClick: () => toggleItem(selectedRoutines, setSelectedRoutines, routine.id),
          }, `${routine.name}（${routine.when}）`)))),
      h('label', { className: 'kode-field' },
        h('span', null, '更多角色要求（可选，不填也能在首轮对话里慢慢聊）'),
        h('textarea', { rows: 2, value: persona, disabled: busy, placeholder: '例如：回复尽量精炼，先给结论再给细节；改代码前先提方案…', onChange: event => setPersona(event.target.value) })),
      h('p', { className: 'kode-config-note kode-bot-delegation-create-hint' }, '将自动继承当前最新全局委派职责，后续可为该伙伴独立修改。'),
      h('div', { className: 'kode-settings-footer' },
        h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: onCancel }, '取消'),
        h(Button, { type: 'submit', variant: 'primary', disabled: busy || !name.trim() || !backendKey }, busy ? '创建中…' : '创建并让它打招呼')))
  }
  /** Directory card for one partner in the unified 940px 我的伙伴 grid. */
  function BotDirectoryCard({ bot, agents, watchData, statuses, catalogById, hubData = null, selected, busy, settingsBusy = busy, onMessage, onSettings, onBoard }) {
    const status = partnerStatus(bot, watchData, statuses, catalogById)
    const waiting = status.attentionCount
    const unread = status.unreadCount
    const openTasks = (watchData?.tasks ?? []).filter(task => task.bot === bot.id && task.kind === 'task' && !task.closed && task.status !== 'cancelled').length
    const activeConns = (bot.connectors ?? []).filter(row => row.enabled !== false).length
    const pluginSummary = typeof botEffectivePlugins === 'function' ? botEffectivePlugins(hubData, bot.id) : { exclusive: [], global: [], all: [] }
    const pluginCount = pluginSummary.all.length
    const skillCount = bot.skills?.length ?? 0
    const agentName = agents.find(row => row.backend_key === bot.backend_key)?.name ?? bot.agent ?? bot.backend_key
    const canMessage = Boolean(bot.agent || agents.some(row => row.backend_key === bot.backend_key))
    const summaryParts = [
      activeConns > 0 ? kodeT('{n} 连接器', { n: activeConns }) : '',
      pluginCount > 0 ? `${pluginCount} 插件` : '',
      skillCount > 0 ? kodeT('{n} 技能', { n: skillCount }) : '',
      kodeT('{n} 个会话', { n: bot.sessions?.length ?? 0 }),
    ].filter(Boolean)
    return h('article', { className: `kode-settings-card kode-settings-card-padded kode-bot-directory-card${selected ? ' is-selected' : ''}` },
      h('div', { className: 'kode-bot-directory-head' },
        h(BotAvatar, { bot, size: 42 }),
        h('div', { className: 'kode-bot-directory-identity' },
          h('div', { className: 'kode-bot-directory-title' },
            h('strong', { className: 'kode-bot-directory-name' }, bot.name),
            waiting > 0 && h('button', {
              type: 'button',
              className: 'kode-bot-count-pill is-warning',
              title: '查看待你处理事项',
              disabled: busy,
              onClick: onBoard,
            }, kodeT('{n} 待处理', { n: waiting })),
            unread > 0 && h('button', {
              type: 'button',
              className: 'kode-bot-count-pill is-unread',
              title: '打开对话并查看未读通知',
              disabled: busy || !canMessage,
              onClick: onMessage,
            }, unread > 99 ? '99+' : kodeT('{n} 未读', { n: unread })),
            openTasks > 0 && h('button', {
              type: 'button',
              className: 'kode-bot-count-pill',
              title: '打开该伙伴的任务看板',
              disabled: busy,
              onClick: onBoard,
            }, kodeT('{n} 任务', { n: openTasks }))),
          h('p', { className: 'kode-config-note kode-bot-directory-tagline' }, bot.tagline || '长期协作伙伴'))),
      h('div', { className: 'kode-bot-directory-tags' },
        h(SettingsTag, { tone: 'kind' }, agentName || '未绑定 Agent'),
        h(SettingsTag, { tone: 'kind' }, bot.model || '默认模型'),
        h(SettingsTag, { tone: 'info' }, typeof ceilingLabel === 'function' ? ceilingLabel(bot.permission_ceiling) : bot.permission_ceiling),
        ...pluginSummary.exclusive.slice(0, 2).map(plugin =>
          h(SettingsTag, { key: plugin.capId, tone: 'info', title: `专属插件：${plugin.name}` }, plugin.name)),
        pluginSummary.exclusive.length > 2 && h(SettingsTag, { tone: 'kind' }, `+${pluginSummary.exclusive.length - 2}`)),
      h('div', { className: 'kode-bot-directory-foot' },
        h('span', { className: 'kode-config-note kode-bot-directory-stats' }, summaryParts.join(' · ')),
        h('div', { className: 'kode-bot-directory-actions' },
          (waiting > 0 || openTasks > 0) && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: onBoard }, '看板'),
          h(Button, { size: 'sm', variant: 'outline', disabled: settingsBusy, onClick: onSettings }, h(IconSettingsOutlineRegular, { size: 14, 'aria-hidden': true }), '设置'),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy || !canMessage, onClick: onMessage }, '发消息'))))
  }
  function BotTemplates({ templates, routines = [], busy, onBuild, onConfigure, onUse }) {
    if (!templates?.length) return null
    return h('div', { className: 'kode-settings-group' },
      h(SettingsTitle, { icon: IconSparkleRegular, note: '从预设角色与技能出发，可先配置细节、对话定制或直接启用。' }, '推荐伙伴模板'),
      h('ul', { className: 'kode-bot-pane-columns kode-bot-templates-grid' }, ...templates.map(template => {
        const css = BOT_BANNER_PRESETS.find(row => row.id === template.banner)?.css
        const routineNames = (template.routines ?? []).map(id => kodeT(routines.find(row => row.id === id)?.name ?? '')).filter(Boolean)
        const routinesText = routineNames.length > 0 ? kodeT('日常节奏：{list}', { list: routineNames.join(' · ') }) : ''
        return h('li', { key: template.id, className: 'kode-settings-card kode-bot-template-card', style: css ? { '--kode-bot-scene': css } : undefined },
          h('div', { className: 'kode-bot-template-banner' }),
          h('span', { className: 'kode-bot-template-glyph', 'aria-hidden': true }, kodeT(template.glyph ?? template.name.slice(0, 1))),
          h('div', { className: 'kode-bot-template-body' },
            h('strong', { className: 'kode-agent-name' }, template.name),
            h('p', { className: 'kode-config-note kode-bot-template-tagline', title: template.tagline || undefined }, template.tagline),
            h('div', { className: 'kode-bot-template-skills' }, h(BotSkillChips, { skills: template.skills, empty: '' })),
            routinesText && h('span', { className: 'kode-config-note kode-bot-template-routines', title: routinesText }, routinesText)),
          h('div', { className: 'kode-bot-template-actions' },
            h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => onConfigure(template) }, '配置创建'),
            h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => onBuild(template) }, '对话定制'),
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => onUse(template) }, '直接使用')))
      })))
  }
  function KodeBotsPage({ ui, leave, slots, renderFactorySlot, useSessions: useSessionsProp }) {
    const { data, error: loadError } = useBots(), watchState = useWatches()
    const statuses = typeof useSessionStatuses === 'function' ? useSessionStatuses() : null
    const emptyBotsCatalog = KodeBotsPage._emptyCatalog ??= Object.freeze({})
    const selectBotsCatalog = byId => {
      if (!byId || typeof byId !== 'object' || !Array.isArray(data?.bots) || !data.bots.length) return emptyBotsCatalog
      const directIds = new Set()
      const homes = []
      for (let i = 0; i < data.bots.length; i++) {
        const b = data.bots[i]
        if (b?.main_session_id) directIds.add(String(b.main_session_id))
        for (const s of b?.sessions ?? []) if (s?.id) directIds.add(String(s.id))
        const home = typeof b?.home === 'string' ? b.home.replace(/\/+$/, '') : ''
        if (home) homes.push(home)
      }
      let out = null
      for (const id of directIds) {
        if (!Object.hasOwn(byId, id)) continue
        const row = byId[id]
        ;(out ??= {})[id] = { id, cwd: row?.cwd, parentSessionId: row?.parentSessionId }
      }
      if (homes.length) {
        const entries = Object.entries(byId)
        for (let i = 0; i < entries.length; i++) {
          const [id, row] = entries[i]
          if (!row || row.parentSessionId || (out && Object.hasOwn(out, id))) continue
          const cwd = typeof row.cwd === 'string' ? row.cwd.replace(/\/+$/, '') : ''
          if (!cwd) continue
          for (let j = 0; j < homes.length; j++) {
            const home = homes[j]
            if (cwd === home || cwd.startsWith(`${home}/`)) {
              ;(out ??= {})[id] = { id, cwd: row.cwd, parentSessionId: row.parentSessionId }
              break
            }
          }
        }
      }
      return out ?? emptyBotsCatalog
    }
    const sameBotsCatalog = (left, right) => {
      if (Object.is(left, right)) return true
      if (!left || !right) return false
      const lKeys = Object.keys(left), rKeys = Object.keys(right)
      if (lKeys.length !== rKeys.length) return false
      for (let i = 0; i < lKeys.length; i++) {
        const k = lKeys[i]
        if (!Object.hasOwn(right, k)) return false
        const a = left[k], b = right[k]
        if (a?.cwd !== b?.cwd || a?.parentSessionId !== b?.parentSessionId) return false
      }
      return true
    }
    const resolvedUseSessions = typeof useSessionsProp === 'function'
      ? useSessionsProp
      : (typeof useSessions === 'function' ? useSessions : null)
    const catalogById = resolvedUseSessions
      ? resolvedUseSessions(snapshot => selectBotsCatalog(snapshot?.byId), sameBotsCatalog)
      : (typeof useSessionCatalog === 'function'
        ? useSessionCatalog(selectBotsCatalog, sameBotsCatalog)
        : null)
    const hubSnap = typeof useHubData === 'function' ? useHubData('local', { load: true }) : { data: null }
    const openSession = async id => { leave?.(); await ui()?.openSession(id) }
    const [tab, setTab] = useState(() => (typeof botsSnapshot !== 'undefined' && botsSnapshot.data && !botsSnapshot.data.bots?.length ? 'create' : 'roster'))
    const [selected, setSelected] = useState(null)
    const [quickCreate, setQuickCreate] = useState(false), [quickTemplate, setQuickTemplate] = useState(null)
    const [starting, setStarting] = useState(null), [fallbackSettings, setFallbackSettings] = useState(null), [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
    const initialTabApplied = useRef(false)
    const createRef = useRef(null)
    const selectTab = next => {
      initialTabApplied.current = true
      setTab(next)
    }
    const bot = id => data?.bots.find(row => row.id === id)
    useEffect(() => {
      if (!data || initialTabApplied.current) return
      initialTabApplied.current = true
      if (!data.bots.length && !starting && !fallbackSettings && !quickCreate) setTab('create')
    }, [Boolean(data)])
    // Legacy requests route into the single in-conversation 设置 tab; profile requests highlight the roster card.
    useEffect(() => {
      if (!data) return
      const take = () => {
        if (requestedBotEdit && bot(requestedBotEdit)) void openBotSettings(bot(requestedBotEdit), 'identity')
        if (requestedBotWatches && bot(requestedBotWatches)) void openBotSettings(bot(requestedBotWatches), 'automation')
        if (requestedBotConnectors && bot(requestedBotConnectors)) void openBotSettings(bot(requestedBotConnectors), 'connectors')
        if (requestedBotTasks && bot(requestedBotTasks)) void openBotSettings(bot(requestedBotTasks), 'automation')
        if (requestedBotProfile && bot(requestedBotProfile)) { selectTab('roster'); setSelected(requestedBotProfile) }
        requestedBotEdit = requestedBotWatches = requestedBotProfile = requestedBotConnectors = requestedBotTasks = undefined
      }
      take()
      const events = ['kode-bot-edit', 'kode-bot-watches', 'kode-bot-profile', 'kode-bot-connectors', 'kode-bot-tasks']
      for (const name of events) window.addEventListener(name, take)
      return () => { for (const name of events) window.removeEventListener(name, take) }
    }, [data])
    const task = async (label, work) => {
      if (busy) return
      setBusy(label); setError('')
      try { return await work() } catch (failure) { setError(failure.message) } finally { setBusy('') }
    }
    const seedBotPageHint = (targetBot, sessionId) => {
      if (!sessionId) return
      if (typeof setSessionAvatarHint === 'function') setSessionAvatarHint('local', sessionId, targetBot?.avatar, { partnerMain: true, botId: targetBot?.id, source: 'bot' })
      if (typeof markWallpaperSessionOpened === 'function') markWallpaperSessionOpened('local', sessionId, { hintUsed: Boolean(targetBot?.avatar), partnerMain: true })
      if (targetBot?.avatar && typeof prewarmWallpaperForAvatar === 'function') prewarmWallpaperForAvatar(targetBot.avatar)
    }
    const message = async target => {
      if (typeof markBotNotificationsRead === 'function') markBotNotificationsRead(target)
      if (target.main_session_id) { seedBotPageHint(target, target.main_session_id); await openSession(target.main_session_id); return }
      // First chat with a newly configured bot without an active session: let it greet proactively!
      const greeted = await task('greet', async () => {
        const result = await greetPartner(target.id)
        if (result?.sessionId && typeof bindBotMainSession === 'function') bindBotMainSession(target.id, result.sessionId)
        void refreshBots()
        return result
      })
      if (greeted?.sessionId) { if (!partnerSettingsPending(target.id)) { seedBotPageHint(target, greeted.sessionId); await openSession(greeted.sessionId) } return }
      selectTab('roster')
      setStarting({ bot: target, message: '', workspace: target.home ?? (data?.root ? `${data.root}/${target.id}` : target.workspace ?? ''), key: `bot-${target.id}-${Date.now()}` })
    }
    const start = () => task('start', async () => {
      const targetHome = starting.bot.home ?? (data?.root ? `${data.root}/${starting.bot.id}` : starting.workspace)
      const result = await botsCall({ action: 'start', id: starting.bot.id, message: starting.message, workspace: targetHome || undefined, idempotency_key: starting.key })
      const targetBot = starting.bot
      setStarting(null); setFallbackSettings(null)
      if (result?.sessionId && typeof bindBotMainSession === 'function') bindBotMainSession(targetBot.id, result.sessionId)
      void refreshBots()
      seedBotPageHint(targetBot, result.sessionId)
      await openSession(result.sessionId)
    })
    const build = template => task('builder', async () => {
      const result = await botsCall({ action: 'builder', ...(template ? { template: template.id } : {}), idempotency_key: `bot-builder-${template?.id ?? 'blank'}-${Date.now()}` })
      await openSession(result.sessionId)
    })
    const quickSave = ({ bot: draftBot, skills = [], connectors, routines }) => task('quick', async () => {
      const result = await createBot(draftBot, skills, note => setBusy(note), { routines, enableRoutines: true, connectors, greet: true })
      setQuickCreate(false); setQuickTemplate(null); selectTab('roster'); setSelected(result.bot.id)
      if (result.failed.length) setError(kodeT('伙伴已创建，这些没设置成功，可以在伙伴设置里重试：{list}', { list: result.failed.join('、') }))
      if (result.sessionId) { seedBotPageHint(result.bot, result.sessionId); await openSession(result.sessionId) }
    })
    const openQuickForm = (template = null) => {
      selectTab('create')
      setQuickTemplate(template)
      setQuickCreate(true)
      setSelected(null)
      setStarting(null)
      setFallbackSettings(null)
      requestAnimationFrame(() => createRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }))
    }
    // The sidebar can request a conversation or the creation form while this page is already open.
    useEffect(() => {
      if (!data) return
      const take = () => {
        if (busy || requestedBotStart === undefined) return
        const request = requestedBotStart
        requestedBotStart = undefined
        if (request === null) openQuickForm()
        else if (request && typeof request === 'object') {
          const wanted = bot(request.id)
          if (!wanted) return
          selectTab('roster'); setSelected(wanted.id); setQuickCreate(false); setQuickTemplate(null)
          if (request.error) setError(request.error)
          setStarting({ bot: wanted, message: '', workspace: wanted.home ?? (data?.root ? `${data.root}/${wanted.id}` : wanted.workspace ?? ''), key: `bot-${wanted.id}-${Date.now()}` })
          setFallbackSettings({ botId: wanted.id, tab: normalizeBotSettingsTab(request.tab), seq: Date.now() })
        } else {
          setFallbackSettings(null)
          const wanted = bot(request)
          if (wanted) void message(wanted)
        }
      }
      take()
      window.addEventListener('kode-bot-start', take)
      return () => window.removeEventListener('kode-bot-start', take)
    }, [data, busy])
    const pageHeader = h('header', { className: 'kode-settings-brand' },
      h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, typeof companionIcon === 'function' ? companionIcon(20) : h(IconUsersOutlineRegular, { size: 20 })),
      h('div', { className: 'kode-settings-brand-meta' },
        h('h2', null, '伙伴'),
        h('p', { className: 'kode-config-note' }, '有名字、角色、连接器和专属看板的长期助手；配好后会立刻向你打招呼。')))
    if (!data) {
      return h('div', { className: 'kode-bots-page' },
        h('div', { className: 'kode-settings-page kode-agent-settings kode-bots-shell' },
          pageHeader,
          !loadError && h('div', { className: 'kode-settings-card kode-settings-card-padded' },
            h('p', { className: 'kode-secondary', role: 'status' }, '正在读取伙伴…')),
          h(Failure, { text: loadError })))
    }
    const use = template => task('template', async () => {
      const { id, glyph, skills, routines: wanted = [], outbound, tone, ...fields } = template
      const routines = wanted.map(key => (data.routines ?? []).find(row => row.id === key)).filter(Boolean)
      // Used as is, a template's routines wait until the user turns them on; the bot greets you immediately.
      const result = await createBot({ ...fields, template: id, backend_key: data.agents[0]?.backend_key ?? '', model: null, default_cwd: null, avatar: null, ...(tone ? { tone } : {}), ...(outbound === 'draft' ? { outbound } : {}) }, skills ?? [], note => setBusy(note), { routines, enableRoutines: false, greet: true })
      selectTab('roster'); setSelected(result.bot.id)
      if (result.failed.length) setError(kodeT('伙伴已创建，这些没设置成功，可以在伙伴设置里重试：{list}', { list: result.failed.join('、') }))
      else if (routines.length) setNotice(kodeT('伙伴已创建。{list} 已建好但先暂停，到伙伴设置 → 关注与定时里打开。', { list: routines.map(row => row.name).join('、') }))
      if (result.sessionId) { seedBotPageHint(result.bot, result.sessionId); await openSession(result.sessionId) }
    })
    const fallbackBot = fallbackSettings ? bot(fallbackSettings.botId) : undefined
    const orderedBots = typeof botLastActiveAt === 'function'
      ? [...data.bots].sort((a, b) => botLastActiveAt(b) - botLastActiveAt(a))
      : data.bots
    const rosterEmptyCard = h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bots-empty-card' },
      h('strong', null, '还没有伙伴'),
      h('p', { className: 'kode-config-note' }, '创建一个长期协助你的伙伴；配好角色、连接器与日常节奏后会主动向你打招呼。'),
      h('div', { className: 'kode-bot-actions' },
        h(Button, { size: 'sm', variant: 'primary', disabled: Boolean(busy) || !data.agents.length, onClick: () => void build(null) }, busy === 'builder' ? '正在打开…' : '对话定制'),
        h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(busy) || !data.agents.length, onClick: () => openQuickForm(null) }, '快速创建'),
        data.templates?.length > 0 && h(Button, { size: 'sm', variant: 'ghost', onClick: () => selectTab('create') }, '查看推荐模板')))
    const startingHome = starting ? (starting.bot.home ?? (data.root ? `${data.root}/${starting.bot.id}` : starting.workspace ?? '')) : ''
    const shortStartPath = path => (typeof path === 'string' ? path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~') : '')
    const rosterBody = h(React.Fragment, null,
      fallbackBot && h('div', { className: 'kode-settings-group' },
        h(SettingsTitle, { icon: IconSettingsOutlineRegular }, '伙伴设置'),
        h('div', { className: 'kode-bot-settings-fallback' },
          h(BotSettingsPage, {
            key: fallbackBot.id,
            bot: fallbackBot,
            data,
            initialTab: fallbackSettings.tab,
            requestSeq: fallbackSettings.seq,
            ui: () => ({ openSession }),
            slots,
            renderFactorySlot,
            onClose: () => setFallbackSettings(null),
            onDeleted: () => { setFallbackSettings(null); setStarting(null); setSelected(null) },
          }))),
      starting && h('div', { className: 'kode-settings-group' },
        h(SettingsTitle, { icon: IconPlusOutlineRegular }, kodeT('对 {name} 说', { name: starting.bot.name })),
        h('div', { className: 'kode-settings-card kode-settings-card-padded' },
          h('form', { className: 'kode-agent-editor kode-bot-start', onSubmit: event => { event.preventDefault(); void start() } },
            h('div', { className: 'kode-field kode-bot-start-home' },
              h('span', null, '伙伴专属空间'),
              h('div', { className: 'kode-bot-start-home-box' },
                h(SettingsTag, { tone: 'kind', title: startingHome || undefined }, startingHome ? shortStartPath(startingHome) : '伙伴专属空间'),
                h('p', { className: 'kode-config-note' }, '主对话默认在此专属空间启动，自动加载人设 AGENTS.md、CLAUDE.md(@AGENTS.md) 与伙伴技能；具体项目开发会派发子会话进入关联项目。'))),
            h('label', { className: 'kode-field' }, h('span', null, kodeT('对 {name} 说', { name: starting.bot.name })), h('textarea', { rows: 3, required: true, autoFocus: true, value: starting.message, disabled: Boolean(busy), onChange: event => setStarting({ ...starting, message: event.target.value }) })),
            h('div', { className: 'kode-settings-footer' }, h(Button, { type: 'button', variant: 'outline', disabled: Boolean(busy), onClick: () => setStarting(null) }, '取消'), h(Button, { type: 'submit', variant: 'primary', disabled: Boolean(busy) || !starting.message.trim() }, '发送'))))),
      h('div', { className: 'kode-settings-group' },
        h(SettingsTitle, {
          icon: IconUsersOutlineRegular,
          note: '点击「发消息」直达主对话，或点击未读/待办提示与「设置」查看专属看板与配置。',
          action: data.bots.length > 0 && h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(busy) || !data.agents.length, onClick: () => openQuickForm(null) }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '新建伙伴'),
        }, data.bots.length ? kodeT('我的伙伴 · {n}', { n: data.bots.length }) : '我的伙伴'),
        orderedBots.length > 0
          ? h('div', { className: 'kode-bot-pane-columns kode-bots-grid' }, ...orderedBots.map(item => h(BotDirectoryCard, {
            key: item.id,
            bot: item,
            agents: data.agents,
            watchData: watchState.data,
            statuses,
            catalogById,
            hubData: hubSnap?.data ?? null,
            selected: selected === item.id,
            busy: Boolean(busy), settingsBusy: Boolean(busy && busy !== 'greet'),
            onMessage: () => void message(item),
            onSettings: () => void openBotSettings(item, 'identity'),
            onBoard: () => void openBotSettings(item, 'automation'),
          })))
          : rosterEmptyCard))
    const createBody = h(React.Fragment, null,
      quickCreate && h('div', { ref: createRef, className: 'kode-settings-group' },
        h(SettingsTitle, {
          icon: IconPlusOutlineRegular,
          note: '填写核心身份与能力配置，创建后会立即发送首轮问候。',
        }, quickTemplate ? kodeT('基于「{name}」配置伙伴', { name: quickTemplate.name }) : '快速创建伙伴'),
        h(BotQuickCreateForm, { key: quickTemplate?.id ?? 'blank', data, busy: Boolean(busy), initialTemplate: quickTemplate, slots, renderFactorySlot, onSubmit: quickSave, onCancel: () => { setQuickCreate(false); setQuickTemplate(null) } })),
      h('div', { className: 'kode-settings-group' },
        h(SettingsTitle, { icon: IconPlusOutlineRegular, note: '按偏好选择向导式对话或表单快速上手；新伙伴将自动继承当前最新全局委派职责，后续可为该伙伴独立修改。' }, '新建方式'),
        h('div', { className: 'kode-bot-pane-columns kode-bots-grid' },
          h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-create-card' },
            h('div', { className: 'kode-bot-create-card-head' },
              h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, typeof companionIcon === 'function' ? companionIcon(18) : h(IconUsersOutlineRegular, { size: 18 })),
              h('strong', null, '对话引导创建伙伴'),
              h(SettingsTag, { tone: 'info' }, '推荐')),
            h('p', { className: 'kode-config-note' }, '说说你想要什么样的伙伴，对话会一步步帮你选好名字、形象、Agent、权限、技能和连接器。'),
            h('div', { className: 'kode-bot-actions' },
              h(Button, { size: 'sm', variant: 'primary', disabled: Boolean(busy) || !data.agents.length, onClick: () => void build(null) }, busy === 'builder' ? '正在打开…' : '开始对话'))),
          h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-create-card' },
            h('div', { className: 'kode-bot-create-card-head' },
              h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, h(IconPlusOutlineRegular, { size: 18 })),
              h('strong', null, '表单快速创建')),
            h('p', { className: 'kode-config-note' }, '直接配置名字、定位、语气风格、Agent、权限、关联项目与常用连接器，保存后立即打招呼。'),
            h('div', { className: 'kode-bot-actions' },
              h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(busy) || !data.agents.length, onClick: () => { if (quickCreate && !quickTemplate) { setQuickCreate(false) } else { openQuickForm(null) } } }, quickCreate && !quickTemplate ? '收起表单' : '打开表单'))))),
      h(BotTemplates, { templates: data.templates, routines: data.routines ?? [], busy: Boolean(busy) || !data.agents.length, onConfigure: template => openQuickForm(template), onBuild: template => void build(template), onUse: template => void use(template) }))
    const summaries = partnerBoardSummaries(data.bots, watchState.data, statuses, catalogById)
    const boardCount = summaries.reduce((total, row) => total + row.attentionCount + row.inProgressCount + row.waitingCount, 0)
    const boardBody = data.bots.length
      ? h(BotsKanbanBoard, { data, ui, variant: 'global', host: 'local', summaries,
          onOpenBotChat: item => void message(item).catch(showPeerNavigationError),
          onOpenSession: id => { leave?.(); return openPeerSession(id) } })
      : h('section', { className: 'kode-partner-board kode-settings-card kode-settings-card-padded', 'data-device-scope': 'local' },
          h('p', null, kodeT('暂无伙伴。创建伙伴后即可在这里查看任务。')),
          h(Button, { size: 'sm', variant: 'primary', onClick: () => selectTab('create') }, '创建伙伴'))
    return h('div', { className: 'kode-bots-page' },
      h('div', { className: 'kode-settings-page kode-agent-settings kode-bots-shell' },
        pageHeader,
        h('div', { className: 'kode-settings-layout' },
          h('div', { className: 'kode-bots-toolbar' },
            h('nav', { className: 'kode-settings-nav kode-bot-settings-nav', 'aria-label': '伙伴视图' },
              h('button', { type: 'button', 'aria-current': tab === 'roster' ? 'page' : undefined, onClick: () => selectTab('roster') },
                '我的伙伴',
                data.bots.length > 0 && h('span', { className: 'kode-bot-nav-count' }, data.bots.length)),
              h('button', { type: 'button', 'aria-current': tab === 'board' ? 'page' : undefined, onClick: () => selectTab('board') },
                kodeT('伙伴看板'),
                boardCount > 0 && h('span', { className: `kode-bot-nav-count${summaries.some(row => row.attentionCount) ? ' kode-partner-board-badge is-amber' : ''}` }, boardCount)),
              h('button', { type: 'button', 'aria-current': tab === 'create' ? 'page' : undefined, onClick: () => selectTab('create') }, '创建伙伴')),
            h('div', { className: 'kode-bots-toolbar-actions' },
              h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(busy) || !data.agents.length, onClick: () => { if (tab === 'create' && quickCreate && !quickTemplate) { setQuickCreate(false) } else { openQuickForm(null) } } }, h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true }), '快速创建'),
              h(Button, { size: 'sm', variant: 'primary', disabled: Boolean(busy) || !data.agents.length, onClick: () => void build(null) }, busy === 'builder' ? '正在打开…' : '对话定制'))),
          h('section', { className: 'kode-settings-section kode-bots-section-body', 'aria-label': tab === 'roster' ? '我的伙伴' : tab === 'board' ? kodeT('伙伴看板') : '创建伙伴' },
            tab === 'roster' ? rosterBody : tab === 'board' ? boardBody : createBody,
            !data.agents.length && h('p', { className: 'kode-config-note' }, '这台电脑的 dsh 里还没有可用的 Agent。'),
            busy && !['builder', 'start'].includes(busy) && h('p', { className: 'kode-config-note', role: 'status' }, busy === 'template' ? '正在创建伙伴…' : busy === 'greet' ? '正在唤醒伙伴向你打招呼…' : busy === 'quick' ? '正在创建伙伴…' : busy),
            notice && h('p', { className: 'kode-config-note', role: 'status' }, notice),
            h(Failure, { text: error })))))
  }
