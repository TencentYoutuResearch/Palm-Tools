  async function hubCall(body, host, sessionId, signal) {
    const response = await fetchHost('/api/kode/agent-hub' + (sessionId ? '?session_id=' + encodeURIComponent(sessionId) : ''), {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }, host)
    const value = await parseHostJson(response)
    if (!response.ok) {
      if (body?.action === 'handoff-pending' && value.error === 'Unknown operation') return { pending: [] }
      if (body?.action === 'handoff-skill' && value.error === 'Unknown operation') throw new Error('更新此主机的 Kode 插件后即可执行技能交接。')
      throw new Error(value.error || '操作失败，请重试。')
    }
    return value
  }
  function PowerSettings({ host, bare = false }) {
    const [data, setData] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
    useEffect(() => {
      const stop = new AbortController()
      setData(null); setError('')
      void hubCall(undefined, host, undefined, stop.signal).then(setData).catch(error => { if (!stop.signal.aborted) setError(error.message) })
      return () => stop.abort()
    }, [host])
    const update = async enabled => {
      setBusy(true); setError('')
      try { setData(await hubCall({ action: 'power', enabled }, host)) }
      catch (error) { setError(error.message) }
      finally { setBusy(false) }
    }
    const card = h('div', { className: 'kode-settings-card' },
      // Fixed wording renders at once; the state tag and switch wait for this host's answer.
      (data || !error) && h(React.Fragment, null,
        !data && h(LoadingStatus, { label: '正在读取电源设置' }),
        h('label', { className: 'kode-integration-row', 'aria-busy': !data || undefined }, h('span', null,
            h('strong', null, '息屏后继续运行', data && !data.power.error && h(SettingsTag, { tone: data.power.active ? 'success' : 'kind', role: 'status' }, data.power.active ? '保持唤醒' : data.power.supported ? '系统默认' : '不支持')),
            h('span', { className: 'kode-config-note' }, '阻止自动休眠，屏幕仍可熄灭；合盖与手动休眠由系统控制。')),
          h('input', { type: 'checkbox', role: 'switch', checked: data?.keepAwake ?? false, disabled: busy || !data?.power.supported, 'data-pending': !data || undefined, onChange: event => void update(event.target.checked) })),
        data?.power.error && h('p', { className: 'kode-config-note kode-error', role: 'status' }, data.power.error)),
      h(Failure, { text: error }))
    if (bare) return card
    return h('div', { className: 'kode-settings-group kode-power-settings' },
      h(SettingsTitle, { icon: IconGaugeOutlineRegular }, '电源'),
      card)
  }
  const hubTargetNames = { dsh: 'DeepSeek Harness', codex: 'Codex', claude: 'Claude Code', codebuddy: 'CodeBuddy', cursor: 'Cursor', antigravity: 'Antigravity', tcodex: 'TCodex', tclaude: 'TClaude' }
  function sourceProfileTarget(profile, data) {
    if (!profile) return
    if (data?.profileTargets) return data.profileTargets[profile.id] ?? (profile.type === 'dsh' ? 'dsh' : undefined)
    // Older services only accept their original fixed targets.
    const override = { claude: 'CLAUDE_CONFIG_DIR', codebuddy: 'CODEBUDDY_CONFIG_DIR', codex: 'CODEX_HOME' }[profile.type]
    if (profile.env?.KODE_SKILLS_DIR || profile.env?.[override] || /(?:^|\/)(?:tclaude|tcodex)(?:\.exe)?$/.test(profile.executable ?? '')) return
    if (Object.hasOwn(data?.targets ?? {}, profile.type)) return profile.type
  }
  function sourceTargetOptions(profiles, data) {
    const options = new Map(), unavailable = []
    for (const profile of profiles) {
      const target = sourceProfileTarget(profile, data)
      if (!target) { unavailable.push(profile.name); continue }
      if (!options.has(target)) options.set(target, { id: target, names: [], path: data.targets[target] })
      const names = options.get(target).names
      if (!names.includes(profile.name)) names.push(profile.name)
    }
    return { options, unavailable }
  }
  function sourceTargetLabel(target, options) {
    return options?.get(target)?.names.join(' / ') ?? hubTargetNames[target] ?? '已变更的技能目录'
  }
  const MCP_STATUS_LABELS = {
    'login-required': '需要登录', authorized: '已授权', connected: '已连接',
    'not-required': '无需授权', manual: '需手动配置', unknown: '状态未知',
  }
  // Guards live outside the component so re-renders and repeated clicks cannot start a second login for the same pair.
  const mcpLoginsInFlight = new Set(), mcpAuthorizeRuns = new Set(), MCP_STATUS_TIMEOUT = 60000
  const mcpStatusKey = (sourceId, profileId, botId) => botId ? `${sourceId}\0${profileId}\0${botId}` : `${sourceId}\0${profileId}`
  // Newer services re-read only the MCP just logged in ({partial:true}); older ones still answer with every row.
  function mergeMcpLoginRows(rows = [], result) {
    if (!result?.partial) return result?.rows ?? rows
    const same = (a, b) => a.packageKey === b.packageKey && a.name === b.name && (a.botId ?? '') === (b.botId ?? '')
    const fresh = result.rows ?? []
    return [...rows.map(row => fresh.find(item => same(item, row)) ?? row), ...fresh.filter(item => !rows.some(row => same(item, row)))]
  }
  const mcpBulkKey = (sourceId, packageKey) => `${sourceId}\0${packageKey ?? ''}`
  const mcpRowKey = (sourceId, profileId, row, botId) => {
    const resolvedBotId = botId ?? row?.botId
    return resolvedBotId
      ? `${sourceId}\0${profileId}\0${resolvedBotId}\0${row.packageKey}\0${row.name}`
      : `${sourceId}\0${profileId}\0${row.packageKey}\0${row.name}`
  }
  function resolveMcpStatusEntry(mcpStatuses, sourceId, profileId, botId) {
    const direct = botId ? mcpStatuses?.[mcpStatusKey(sourceId, profileId, botId)] : undefined
    if (direct) return { state: direct, direct: true }
    const unscoped = mcpStatuses?.[mcpStatusKey(sourceId, profileId)]
    return { state: unscoped, direct: false }
  }
  function filterMcpStatusRows(rows = [], { packageKey, botId, direct = false } = {}) {
    return rows.filter(row => {
      if (packageKey && row.packageKey !== packageKey) return false
      if (botId) return direct ? (!row.botId || row.botId === botId) : row.botId === botId
      return !row.botId
    })
  }
  const EMPTY_MCP_STATUSES = Object.freeze({})
  const mcpStatusCache = new Map()
  const mcpStatusListeners = new Set()
  function updateMcpStatusCache(host = 'local', updater) {
    const key = host || 'local'
    const prev = mcpStatusCache.get(key) ?? EMPTY_MCP_STATUSES
    const next = typeof updater === 'function' ? updater(prev) : updater
    mcpStatusCache.set(key, next)
    for (const listener of mcpStatusListeners) listener()
    return next
  }
  const subscribeMcpStatuses = fn => { mcpStatusListeners.add(fn); return () => mcpStatusListeners.delete(fn) }
  function useMcpStatuses(host = 'local') {
    const key = host || 'local'
    const getSnapshot = useCallback(() => mcpStatusCache.get(key) ?? EMPTY_MCP_STATUSES, [key])
    return useSyncExternalStore(subscribeMcpStatuses, getSnapshot)
  }
  // Services advertising packageToggle key path-only records by their relative path inside the source.
  const sourcePackageKey = (pkg, packageToggle) => pkg?.key ?? (packageToggle ? pkg?.path : undefined)
  function sourceMcpProfiles(source, data, profiles) {
    if (!source?.updatedAt || !(source.packages ?? []).some(pkg => pkg.mcp?.length)) return []
    return profiles.flatMap(profile => {
      const target = sourceProfileTarget(profile, data)
      if (!target || !(source.targets ?? []).includes(target)) return []
      const synced = !Array.isArray(source.syncedTargets) || source.syncedTargets.includes(target)
      const failed = source.nativeStatus?.[target]?.startsWith('failed:')
      return [{ profile, target, ...(synced && !failed ? {} : { syncState: failed ? 'sync-failed' : 'pending-sync' }) }]
    })
  }
  const hubSettingsCache = new Map()
  const hubStoreListeners = new Set()
  const hubPendingReads = new Map()
  const hubWriteEpochs = new Map()
  const hubPollers = new Map()
  const HUB_DEFAULT_POLL_MS = 8000
  function publishHubData(host, value, { force = false } = {}) {
    const key = host || 'local'
    if (!value) return false
    if (force) hubWriteEpochs.set(key, (hubWriteEpochs.get(key) ?? 0) + 1)
    const prev = hubSettingsCache.get(key)
    if (!force && prev && Number.isFinite(prev.revision) && Number.isFinite(value.revision) && prev.revision === value.revision) {
      if (prev.keepAwake === value.keepAwake && prev.power?.active === value.power?.active && prev.power?.error === value.power?.error) {
        return false
      }
    }
    hubSettingsCache.set(key, value)
    for (const listener of hubStoreListeners) listener()
    return true
  }
  function refreshHubData(host = 'local') {
    const key = host || 'local'
    if (hubPendingReads.has(key)) return hubPendingReads.get(key)
    const epoch = hubWriteEpochs.get(key) ?? 0
    const req = hubCall(undefined, key).then(value => {
      if ((hubWriteEpochs.get(key) ?? 0) === epoch) publishHubData(key, value)
      return value
    }).finally(() => { hubPendingReads.delete(key) })
    hubPendingReads.set(key, req)
    return req
  }
  const subscribeHubData = fn => { hubStoreListeners.add(fn); return () => hubStoreListeners.delete(fn) }
  function reconcileHubPollerTimer(key, poller) {
    let pollRefs = 0
    let minPollMs = 0
    for (const sub of poller.listeners) {
      if (sub.pollMs > 0) {
        pollRefs++
        if (!minPollMs || sub.pollMs < minPollMs) minPollMs = sub.pollMs
      }
    }
    poller.pollRefs = pollRefs
    if (pollRefs === 0) {
      if (poller.timer) {
        clearInterval(poller.timer)
        poller.timer = null
      }
      poller.pollMs = 0
      return
    }
    if (!poller.timer || poller.pollMs !== minPollMs) {
      if (poller.timer) clearInterval(poller.timer)
      poller.pollMs = minPollMs
      poller.timer = setInterval(() => {
        if (poller.pausedCount > 0) return
        if (typeof document !== 'undefined' && document.hidden) return
        void refreshHubData(key).then(
          () => { for (const sub of poller.listeners) sub.onOk() },
          err => { for (const sub of poller.listeners) sub.onError(err) },
        )
      }, minPollMs)
    }
  }
  function useHubData(host = 'local', { load = true, pollMs = 0, paused = false } = {}) {
    const key = host || 'local'
    const normalizedPollMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 0
    const getSnapshot = useCallback(() => hubSettingsCache.get(key) ?? null, [key])
    const data = useSyncExternalStore(subscribeHubData, getSnapshot)
    const [error, setError] = useState('')
    useEffect(() => {
      if (!load) return
      let alive = true
      const onError = err => { if (alive) setError(err?.message ?? '无法读取插件与技能配置') }
      const onOk = () => { if (alive) setError('') }
      const runRead = () => void refreshHubData(key).then(onOk, onError)
      let poller = hubPollers.get(key)
      const isFirst = !poller
      if (!poller) {
        poller = { refs: 0, pollRefs: 0, pausedCount: 0, pollMs: 0, timer: null, listeners: new Set() }
        hubPollers.set(key, poller)
      }
      const listener = { onOk, onError, pollMs: normalizedPollMs }
      poller.refs++
      poller.listeners.add(listener)
      if (paused) poller.pausedCount++
      reconcileHubPollerTimer(key, poller)
      if (isFirst || !hubSettingsCache.has(key)) runRead()
      return () => {
        alive = false
        poller.listeners.delete(listener)
        if (paused) poller.pausedCount = Math.max(0, poller.pausedCount - 1)
        poller.refs = Math.max(0, poller.refs - 1)
        reconcileHubPollerTimer(key, poller)
        if (poller.refs === 0 && hubPollers.get(key) === poller) {
          hubPollers.delete(key)
        }
      }
    }, [key, load, normalizedPollMs, paused])
    return { data, error, refresh: () => refreshHubData(key) }
  }
  const rememberedScopeBots = new Map()
  function rememberScopeBots(capId, botIds) {
    if (!capId || !Array.isArray(botIds)) return
    const clean = [...new Set(botIds.filter(id => typeof id === 'string' && id.trim()))]
    if (clean.length) rememberedScopeBots.set(capId, clean)
  }
  function getRememberedScopeBots(capId, fallback = []) {
    const saved = rememberedScopeBots.get(capId)
    if (saved?.length) return [...saved]
    return Array.isArray(fallback) ? [...new Set(fallback.filter(id => typeof id === 'string' && id.trim()))] : []
  }
  function supportsBotScopedPlugins(data) {
    return Boolean(data?.capabilities?.botScopedPlugins)
  }
  function normalizePluginScope(pkg, source) {
    const rawScope = pkg?.scope ?? source?.scope
    const scope = rawScope === 'global' || rawScope === 'bots' || rawScope === 'disabled'
      ? rawScope
      : (pkg?.enabled === false ? 'disabled' : 'global')
    const rawBots = pkg?.botIds ?? pkg?.bot_ids ?? pkg?.installScope?.botIds ?? source?.botIds ?? source?.bot_ids ?? source?.installScope?.botIds ?? []
    const cleanBots = Array.isArray(rawBots) ? [...new Set(rawBots.filter(id => typeof id === 'string' && id.trim()))] : []
    const rawLast = pkg?.lastBotIds ?? pkg?.last_bot_ids ?? source?.lastBotIds ?? source?.last_bot_ids ?? []
    const lastBotIds = Array.isArray(rawLast) && rawLast.length
      ? [...new Set(rawLast.filter(id => typeof id === 'string' && id.trim()))]
      : (cleanBots.length ? [...cleanBots] : [])
    const inheritToChildren = (pkg?.inheritToChildren ?? pkg?.inherit_to_children ?? pkg?.installScope?.inheritToChildren ?? source?.inheritToChildren ?? source?.inherit_to_children ?? source?.installScope?.inheritToChildren) === true
    const botSyncStatus = pkg?.botSyncStatus ?? pkg?.bot_sync_status ?? source?.botSyncStatus ?? {}
    const rawConflicts = Array.isArray(pkg?.conflicts) ? pkg.conflicts : (Array.isArray(source?.conflicts) ? source.conflicts : [])
    return {
      scope,
      botIds: scope === 'bots' ? cleanBots : [],
      lastBotIds,
      inheritToChildren,
      includeNonBot: false,
      botSyncStatus: botSyncStatus && typeof botSyncStatus === 'object' ? botSyncStatus : {},
      rawConflicts,
    }
  }
  function computeCapabilityConflicts(pkg, source, bots = []) {
    const info = normalizePluginScope(pkg, source)
    const out = []
    const seen = new Set()
    for (const row of info.rawConflicts) {
      const botId = row?.botId ?? row?.bot_id
      const skillSlug = row?.skillSlug ?? row?.skill_slug
      if (!botId || !skillSlug) continue
      const key = `${botId}:${skillSlug}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        id: row.id || key,
        botId,
        skillSlug,
        existingSource: row.existingSource ?? row.existing_source ?? '本地技能',
        existingPath: row.existingPath ?? row.existing_path ?? row.path ?? '',
      })
    }
    if (info.scope !== 'disabled' && Array.isArray(bots) && bots.length) {
      const skillNames = new Set((pkg?.skills ?? []).map(item => (typeof item === 'string' ? item : item?.slug ?? item?.name)).filter(Boolean))
      if (skillNames.size) {
        const covered = info.scope === 'global' ? bots : bots.filter(b => info.botIds.includes(b.id))
        for (const bot of covered) {
          for (const skill of bot.skills ?? []) {
            if (!skill?.slug || !skillNames.has(skill.slug)) continue
            const key = `${bot.id}:${skill.slug}`
            if (seen.has(key)) continue
            seen.add(key)
            out.push({
              id: key,
              botId: bot.id,
              skillSlug: skill.slug,
              existingSource: skill.source === 'local' ? '本地技能' : 'SkillHub',
              existingPath: skill.path || '',
            })
          }
        }
      }
    }
    return out
  }
  function botMatchesProfile(bot, profile, agents = []) {
    if (!bot || !profile) return false
    const matchedAgent = Array.isArray(agents) ? agents.find(row => row.backend_key === bot.backend_key) : null
    if (matchedAgent?.profile_id && matchedAgent.profile_id === profile.id) return true
    if (bot.backend_key && (bot.backend_key === profile.id || bot.backend_key === `kode-agent-${profile.id}`)) return true
    const botType = matchedAgent?.type ?? bot.agent_type
    if (botType && profile.type && botType === profile.type) return true
    return false
  }
  function sourceMcpProfilesForScope(source, pkg, data, profiles, bots = [], agents = []) {
    const base = sourceMcpProfiles(source, data, profiles)
    if (!Array.isArray(bots) || !bots.length) return base
    const info = normalizePluginScope(pkg, source)
    if (info.scope === 'disabled') return []
    const activeBots = info.scope === 'bots' ? bots.filter(b => info.botIds.includes(b.id)) : bots
    if (info.scope === 'bots') {
      if (!activeBots.length) return []
      return base.flatMap(entry => {
        const matchedBots = activeBots.filter(bot => botMatchesProfile(bot, entry.profile, agents))
        return matchedBots.map(bot => ({ ...entry, bot, botId: bot.id, matchedBots: activeBots.filter(row => row.id === bot.id) }))
      })
    }
    return base.map(entry => {
      const matchedBots = activeBots.filter(bot => botMatchesProfile(bot, entry.profile, agents))
      return matchedBots.length ? { ...entry, matchedBots } : entry
    })
  }
  function sourceMcpReadEntries(source, data, profiles, bots = [], agents = []) {
    const base = sourceMcpProfiles(source, data, profiles).filter(row => !row.syncState)
    if (!base.length) return []
    const pkgs = Array.isArray(source.packages) && source.packages.length ? source.packages : [source]
    const seen = new Set()
    const entries = []
    const push = entry => {
      const key = mcpStatusKey(source.id, entry.profile.id, entry.botId)
      if (seen.has(key)) return
      seen.add(key)
      entries.push(entry)
    }
    for (const pkg of pkgs) {
      if (!(pkg.mcp?.length) && Array.isArray(source.packages) && source.packages.length) continue
      const info = normalizePluginScope(pkg, source)
      if (info.scope === 'disabled') continue
      if (info.scope === 'bots' && Array.isArray(bots) && bots.length) {
        const scoped = sourceMcpProfilesForScope(source, pkg, data, profiles, bots, agents).filter(row => !row.syncState)
        for (const entry of scoped) push(entry)
      } else {
        for (const entry of base) push(entry)
      }
    }
    return entries
  }
  function computePendingMcpCount({ item, hubData, profiles = [], bots = [], agents = [], mcpStatuses = {} }) {
    if (!item || item.kind !== 'plugin' || item.scope === 'disabled' || !(item.mcp?.length)) return 0
    const pkgKey = item.packageKey
    if (!pkgKey) return null
    const scoped = sourceMcpProfilesForScope(item.source, item.pkg, hubData, profiles, bots, agents)
    if (!scoped.length) return 0
    let checked = 0, pending = 0, syncPending = 0
    for (const entry of scoped) {
      if (entry.syncState) { syncPending++; continue }
      const { state, direct } = resolveMcpStatusEntry(mcpStatuses, item.sourceId, entry.profile.id, entry.botId)
      if (!state || state.busy || state.error || !Array.isArray(state.rows)) continue
      const matchingRows = filterMcpStatusRows(state.rows, { packageKey: pkgKey, botId: entry.botId, direct })
      if (!direct && entry.botId && !matchingRows.length) continue
      checked++
      for (const spec of item.mcp) {
        const row = matchingRows.find(r => r.name === spec.name)
        if (row && (row.status === 'login-required' || row.status === 'interactive')) pending++
      }
    }
    if (pending > 0) return pending
    if (checked === scoped.length && syncPending === 0) return 0
    return null
  }
  function botEffectivePlugins(hubData, botId) {
    const exclusive = [], global = [], disabled = [], providedSkillSlugs = new Map()
    const packageToggle = Boolean(hubData?.capabilities?.packageToggle)
    for (const source of hubData?.sources ?? []) {
      const pkgs = Array.isArray(source.packages) && source.packages.length
        ? source.packages
        : [{ key: source.id, path: '.', name: source.id, displayName: source.id, skills: (source.skills ?? []).map(name => ({ name })), agents: [], commands: [], hooks: [], rules: [], mcp: [] }]
      for (const pkg of pkgs) {
        const pkgKey = sourcePackageKey(pkg, packageToggle) ?? pkg.path ?? pkg.name ?? source.id
        const info = normalizePluginScope(pkg, source)
        const name = pkg.displayName || pkg.name || pkg.path || pkg.key || source.id
        const entry = {
          capId: `${source.id}:${pkgKey}`,
          packageKey: pkgKey,
          source,
          pkg,
          name,
          version: pkg.version || '',
          description: pkg.description || pkg.longDescription || '',
          scope: info.scope,
          botIds: info.botIds,
          lastBotIds: info.lastBotIds,
          inheritToChildren: info.inheritToChildren,
          botSyncStatus: info.botSyncStatus,
          skills: pkg.skills ?? [],
          agents: pkg.agents ?? [],
          hooks: pkg.hooks ?? [],
          commands: pkg.commands ?? [],
          rules: pkg.rules ?? [],
          mcp: pkg.mcp ?? [],
        }
        if (info.scope === 'bots' && info.botIds.includes(botId)) {
          exclusive.push(entry)
          for (const s of entry.skills) {
            const slug = typeof s === 'string' ? s : (s?.slug ?? s?.name)
            if (slug && !providedSkillSlugs.has(slug)) providedSkillSlugs.set(slug, name)
          }
        } else if (info.scope === 'global') {
          global.push(entry)
          for (const s of entry.skills) {
            const slug = typeof s === 'string' ? s : (s?.slug ?? s?.name)
            if (slug && !providedSkillSlugs.has(slug)) providedSkillSlugs.set(slug, name)
          }
        } else {
          disabled.push(entry)
        }
      }
    }
    return { exclusive, global, disabled, all: [...exclusive, ...global], providedSkillSlugs }
  }
  function HubSettings({ host, hosts = [], sessions, slots, embedded = false, bots = null, botAgents = null }) {
    // Mounted per host (keyed by the caller); shares a single unified hub store and poller per host.
    const [error, setError] = useState(''), [busy, setBusy] = useState(false)
    const { data, error: hubLoadError } = useHubData(host, { load: true, pollMs: HUB_DEFAULT_POLL_MS, paused: busy })
    const setData = next => {
      const key = host || 'local'
      const prior = hubSettingsCache.get(key) ?? null
      const value = typeof next === 'function' ? next(prior) : next
      if (value) publishHubData(key, value, { force: true })
    }
    const [mcpStatuses, setLocalMcpStatuses] = useState(() => mcpStatusCache.get(host) ?? {})
    const setMcpStatuses = updater => setLocalMcpStatuses(current => {
      const next = typeof updater === 'function' ? updater(current) : updater
      updateMcpStatusCache(host, next)
      return next
    })
    const [mcpErrors, setMcpErrors] = useState({}), [mcpPending, setMcpPending] = useState({}), [mcpBulk, setMcpBulk] = useState({})
    const mcpBulkControllers = useRef(new Map())
    const mcpAuthQueue = useRef(Promise.resolve())
    const botsFallback = bots == null && typeof useBots === 'function' ? useBots(host) : null
    const effectiveBots = bots ?? botsFallback?.data?.bots ?? null
    const effectiveBotAgents = botAgents ?? botsFallback?.data?.agents ?? null
    const [draft, setDraft] = useState(null)
    const [agyTerminal, setAgyTerminal] = useState(null)
    const hubAlive = useRef(true)
    useEffect(() => {
      hubAlive.current = true
      return () => {
        hubAlive.current = false
        for (const ctrl of mcpBulkControllers.current.values()) ctrl.abort()
        mcpBulkControllers.current.clear()
      }
    }, [])
    const [previewId, setPreviewId] = useState(null), [previewPackagePath, setPreviewPackagePath] = useState(null)
    const [confirmRemoveId, setConfirmRemoveId] = useState(null)
    const store = directory(undefined, host, true)
    const { data: agents, error: agentError } = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const list = sessions?.list
    const listKey = typeof cordisKey === 'function'
      ? cordisKey(list)
      : (typeof Symbol === 'function' && list && typeof list === 'object' ? (list[Symbol.for('cordis.original')] ?? list) : list)
    const listRef = typeof useRef === 'function' ? useRef(list) : { current: list }
    listRef.current = list
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribeActiveAgent = stabilize(
      listener => (listKey && listRef.current?.subscribe ? listRef.current.subscribe(listener) : () => {}),
      [listKey],
    )
    const getActiveAgentKey = stabilize(() => {
      if ((transport?.current ?? 'local') !== host) return ''
      const byId = listRef.current?.getSnapshot?.()?.byId
      const current = byId && typeof byId === 'object'
        ? Object.values(byId).find(row => row?.retainedBy?.mainView > 0)?.projectionValues
        : undefined
      if (!current) return ''
      const model = current.modelSelection
      const provider = (model?.pending ?? model?.next ?? model?.lastUsed)?.provider ?? ''
      const profileId = current.kodeAgent?.profileId ?? ''
      return `${profileId}\0${provider}`
    }, [listKey, host])
    const activeAgentKey = useSyncExternalStore(subscribeActiveAgent, getActiveAgentKey)
    useEffect(() => { void store.load() }, [store])
    const choices = agents?.profiles ?? []
    const [activeProfileId, provider] = activeAgentKey ? activeAgentKey.split('\0') : ['', '']
    const activeId = (activeProfileId || undefined) ?? choices.find(profile => provider && provider === 'kode-agent-' + profile.id)?.id
    const { options, unavailable } = sourceTargetOptions(choices, data)
    const preferred = [activeId, agents?.configuredDefaultProfileId, agents?.selectedProfileId]
      .map(id => sourceProfileTarget(choices.find(profile => profile.id === id), data)).find(Boolean)
    const sources = data?.sources ?? []
    // Only the newest read of a source × Agent may publish, and every read settles: an aborted or
    // superseded request can neither overwrite fresher rows nor leave the tag spinning.
    const mcpReads = useRef(new Map())
    const readMcpStatus = async (source, profileId, signalOrOpts, maybeBotId) => {
      const isSignal = Boolean(signalOrOpts && typeof signalOrOpts === 'object' && typeof signalOrOpts.addEventListener === 'function')
      const signal = isSignal ? signalOrOpts : signalOrOpts?.signal
      const botId = typeof signalOrOpts === 'string' ? signalOrOpts : (isSignal ? maybeBotId : (signalOrOpts?.botId ?? maybeBotId)) ?? undefined
      const key = mcpStatusKey(source.id, profileId, botId), ticket = {}
      const stop = new AbortController(), abort = () => stop.abort()
      let timedOut = false
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => { timedOut = true; stop.abort() }, MCP_STATUS_TIMEOUT)
      mcpReads.current.get(key)?.stop.abort()
      mcpReads.current.set(key, { ticket, stop })
      const latest = () => mcpReads.current.get(key)?.ticket === ticket
      const settle = patch => { if (latest()) setMcpStatuses(current => ({ ...current, [key]: { ...current[key], busy: false, ...patch } })) }
      setMcpStatuses(current => ({ ...current, [key]: { ...current[key], busy: true, error: '' } }))
      try {
        // Some transports ignore the signal; the race still settles the tag when the read is abandoned.
        const abandoned = new Promise((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
        abandoned.catch(() => {})
        const result = await Promise.race([hubCall({ action: 'mcp-status', id: source.id, profileId, ...(botId ? { botId } : {}) }, host, undefined, stop.signal), abandoned])
        if (stop.signal.aborted) throw new Error('aborted')
        const normalizedRows = (result.rows ?? []).map(row => (botId && !row.botId ? { ...row, botId } : row))
        settle({ rows: normalizedRows, error: '' })
        return latest() ? { ...result, rows: normalizedRows } : undefined
      } catch (error) {
        settle(timedOut ? { error: kodeT('读取超时：CLI 未在 {n} 秒内返回 MCP 状态', { n: MCP_STATUS_TIMEOUT / 1000 }) } : stop.signal.aborted ? {} : { error: error.message })
        return undefined
      } finally {
        clearTimeout(timer); signal?.removeEventListener('abort', abort)
        if (latest()) mcpReads.current.delete(key)
      }
    }
    const loginMcp = async (source, profileId, row, botId, signal) => {
      const effectiveBotId = botId ?? row?.botId ?? undefined
      const statusKey = mcpStatusKey(source.id, profileId, effectiveBotId), unscopedKey = mcpStatusKey(source.id, profileId)
      const rowKey = mcpRowKey(source.id, profileId, row, effectiveBotId), flight = host + '\0' + rowKey
      if (signal?.aborted || mcpLoginsInFlight.has(flight)) return null
      mcpLoginsInFlight.add(flight)
      setMcpPending(current => ({ ...current, [rowKey]: true }))
      setMcpErrors(current => { const next = { ...current }; delete next[rowKey]; return next })
      try {
        const abandoned = signal ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) : null
        abandoned?.catch(() => {})
        const request = hubCall({ action: 'mcp-login', id: source.id, profileId, ...(effectiveBotId ? { botId: effectiveBotId } : {}), packageKey: row.packageKey, name: row.name, partial: true }, host, undefined, signal)
        const result = abandoned ? await Promise.race([request, abandoned]) : await request
        if (signal?.aborted) return null
        if (result.interactive?.id) {
          if (!hubAlive.current) {
            void hubCall({ action: 'mcp-terminal-close', terminalId: result.interactive.id }, host).catch(() => {})
          } else {
            setAgyTerminal({ ...result.interactive, host, name: row.name, profileId, botId: result.interactive.botId ?? effectiveBotId, source,
              hostName: host === 'local' ? '此计算机' : hosts.find(row => row.id === host)?.name ?? host })
          }
          return null
        }
        if (result.interactive) throw new Error('更新目标主机的 Kode 插件后即可打开 agy 授权终端。')
        const normalizedResult = effectiveBotId && Array.isArray(result?.rows)
          ? { ...result, rows: result.rows.map(item => (item.botId ? item : { ...item, botId: effectiveBotId })) }
          : result
        setMcpStatuses(current => {
          const next = { ...current }
          if (current[statusKey] || !effectiveBotId || !current[unscopedKey]) {
            next[statusKey] = { ...current[statusKey], rows: mergeMcpLoginRows(current[statusKey]?.rows, normalizedResult), error: '' }
          }
          if (effectiveBotId && current[unscopedKey]) {
            next[unscopedKey] = { ...current[unscopedKey], rows: mergeMcpLoginRows(current[unscopedKey]?.rows, normalizedResult), error: '' }
          }
          return next
        })
        return true
      } catch (error) {
        if (signal?.aborted) return null
        setMcpErrors(current => ({ ...current, [rowKey]: error.message }))
        return false
      } finally {
        mcpLoginsInFlight.delete(flight)
        setMcpPending(current => { const next = { ...current }; delete next[rowKey]; return next })
      }
    }
    const cancelAuthorizeMcp = (sourceId, packageKey) => {
      if (!sourceId) return
      if (packageKey !== undefined) {
        const key = mcpBulkKey(sourceId, packageKey)
        const ctrl = mcpBulkControllers.current.get(key)
        if (ctrl) { ctrl.abort(); mcpBulkControllers.current.delete(key) }
        setMcpBulk(current => current[key]?.running ? { ...current, [key]: { cancelled: true, results: current[key]?.results ?? [] } } : current)
        return
      }
      const prefix = `${sourceId}\0`
      for (const [key, ctrl] of [...mcpBulkControllers.current.entries()]) {
        if (key.startsWith(prefix)) { ctrl.abort(); mcpBulkControllers.current.delete(key) }
      }
      setMcpBulk(current => {
        let changed = false
        const next = { ...current }
        for (const [key, row] of Object.entries(current)) {
          if (key.startsWith(prefix) && row?.running) {
            next[key] = { cancelled: true, results: row.results ?? [] }
            changed = true
          }
        }
        return changed ? next : current
      })
    }
    // Logs in every MCP × CLI (× botId) pair that freshly reports login-required (plus grok unknown+canLogin on explicit user authorize), one at a time.
    const authorizeMcp = async (source, profiles, packageKey, { includeCanLogin = false, signal, queuedCtrl = null } = {}) => {
      const bulkKey = mcpBulkKey(source.id, packageKey), run = host + '\0' + bulkKey
      if (host !== 'local' || mcpAuthorizeRuns.has(run)) return undefined
      if (queuedCtrl) {
        if (queuedCtrl.signal.aborted || mcpBulkControllers.current.get(bulkKey) !== queuedCtrl) return undefined
      } else {
        if (mcpBulkControllers.current.has(bulkKey)) return undefined
      }
      if (signal?.aborted) return undefined
      mcpAuthorizeRuns.add(run)
      const ctrl = queuedCtrl ?? new AbortController()
      const onExternalAbort = () => ctrl.abort()
      if (!queuedCtrl) {
        signal?.addEventListener('abort', onExternalAbort, { once: true })
        mcpBulkControllers.current.set(bulkKey, ctrl)
      }
      const report = value => setMcpBulk(current => ({ ...current, [bulkKey]: value }))
      const seen = new Set(), results = []
      report({ running: true })
      try {
        for (const { profile, bot, botId } of profiles) {
          if (ctrl.signal.aborted || !hubAlive.current) break
          const baseName = bot?.name ? `${profile.name} (${bot.name})` : profile.name
          const status = await readMcpStatus(source, profile.id, { botId, signal: ctrl.signal })
          if (ctrl.signal.aborted || !hubAlive.current) break
          if (!status) { results.push({ profile: baseName, ok: false, readFailed: true }); continue }
          for (const row of status.rows ?? []) {
            if (ctrl.signal.aborted || !hubAlive.current) break
            const rowBotId = botId ?? row.botId ?? undefined
            const matchedBot = bot ?? (rowBotId && Array.isArray(effectiveBots) ? effectiveBots.find(b => b.id === rowBotId) : null)
            const displayName = matchedBot?.name ? `${profile.name} (${matchedBot.name})` : (rowBotId ? `${profile.name} (${rowBotId})` : profile.name)
            const key = mcpRowKey(source.id, profile.id, row, rowBotId)
            const needsLogin = row.status === 'login-required'
              || (includeCanLogin && row.canLogin === true && row.status !== 'authorized' && row.status !== 'connected')
            if (!needsLogin || (packageKey && row.packageKey !== packageKey) || seen.has(key)) continue
            seen.add(key); report({ running: true, current: `${displayName} · ${row.name}` })
            const ok = await loginMcp(source, profile.id, row, rowBotId, ctrl.signal)
            if (ctrl.signal.aborted || !hubAlive.current) break
            results.push({ profile: displayName, name: row.name, ok })
          }
        }
      } finally {
        if (!queuedCtrl) signal?.removeEventListener('abort', onExternalAbort)
        if (mcpBulkControllers.current.get(bulkKey) === ctrl) mcpBulkControllers.current.delete(bulkKey)
        mcpAuthorizeRuns.delete(run)
        report(ctrl.signal.aborted ? { cancelled: true, results } : { results })
      }
      return results
    }
    const completeMcpLogins = async (next, body, queuedCtrl) => {
      const source = next.sources?.find(row => row.id === body.id)
      if (!source || queuedCtrl?.signal.aborted) return
      const targetPkg = body.packageKey ? (source.packages ?? []).find(pkg => sourcePackageKey(pkg, Boolean(next?.capabilities?.packageToggle)) === body.packageKey || pkg.path === body.packageKey) : null
      const entries = targetPkg
        ? sourceMcpProfilesForScope(source, targetPkg, next, choices, effectiveBots ?? [], effectiveBotAgents ?? []).filter(row => !row.syncState)
        : sourceMcpReadEntries(source, next, choices, effectiveBots ?? [], effectiveBotAgents ?? [])
      if (!entries.length) {
        const bulkKey = mcpBulkKey(source.id, body.packageKey)
        setMcpBulk(current => current[bulkKey]?.queued ? { ...current, [bulkKey]: { results: [] } } : current)
        return
      }
      await authorizeMcp(source, entries, body.packageKey, { includeCanLogin: false, queuedCtrl })
    }
    const enqueueMcpLogins = (next, body) => {
      if (host !== 'local' || !body?.id) return
      const source = next?.sources?.find(row => row.id === body.id)
      if (!source) return
      const bulkKey = mcpBulkKey(body.id, body.packageKey)
      if (mcpAuthorizeRuns.has(host + '\0' + bulkKey) || mcpBulkControllers.current.has(bulkKey)) return
      const ctrl = new AbortController()
      mcpBulkControllers.current.set(bulkKey, ctrl)
      setMcpBulk(current => ({ ...current, [bulkKey]: { running: true, queued: true } }))
      const task = mcpAuthQueue.current.catch(() => {}).then(async () => {
        if (ctrl.signal.aborted || !hubAlive.current || mcpBulkControllers.current.get(bulkKey) !== ctrl) {
          setMcpBulk(current => current[bulkKey]?.running ? { ...current, [bulkKey]: { cancelled: true, results: [] } } : current)
          return
        }
        await completeMcpLogins(next, body, ctrl)
      }).finally(() => {
        if (mcpBulkControllers.current.get(bulkKey) === ctrl) mcpBulkControllers.current.delete(bulkKey)
      })
      mcpAuthQueue.current = task
      return task
    }
    const operate = async body => {
      setBusy(true); setError('')
      let next
      try {
        next = await hubCall(body, host)
        setData(next)
        if (body.action === 'remove-source' && body.id) {
          cancelAuthorizeMcp(body.id)
          setDraft(cur => cur?.id === body.id ? null : cur)
          setPreviewId(cur => cur === body.id ? null : cur)
          if (previewId === body.id) setPreviewPackagePath(null)
          setConfirmRemoveId(cur => cur === body.id ? null : cur)
        }
      } catch (error) { setError(error.message); return false }
      finally { setBusy(false) }
      if (body.action === 'sync-source' || (body.action === 'set-package-enabled' && body.enabled)) {
        void enqueueMcpLogins(next, body)
      }
      return true
    }
    useEffect(() => {
      if (confirmRemoveId && !sources.some(row => row.id === confirmRemoveId)) setConfirmRemoveId(null)
      if (draft?.editing && !sources.some(row => row.id === draft.id)) setDraft(null)
      if (previewId && !sources.some(row => row.id === previewId)) {
        setPreviewId(null)
        setPreviewPackagePath(null)
      }
    }, [confirmRemoveId, draft?.editing, draft?.id, previewId, sources])
    // The hub list is polled every 5 seconds; re-read MCP status only when what it depends on changes,
    // so a slow CLI (TClaude starts every server) is not cancelled and restarted on each poll.
    const mcpPlan = data && agents ? sources.flatMap(source => sourceMcpReadEntries(source, data, choices, effectiveBots ?? [], effectiveBotAgents ?? []).map(({ profile, botId }) => [source.id, profile.id, botId ?? '',
      source.updatedAt, (source.packages ?? []).map(pkg => [pkg.key ?? pkg.path, pkg.enabled, pkg.scope, pkg.botIds, (pkg.mcp ?? []).map(item => item.name)])])) : null
    const mcpPlanKey = mcpPlan && JSON.stringify(mcpPlan)
    useEffect(() => {
      if (!mcpPlanKey) return
      const stop = new AbortController()
      for (const [sourceId, profileId, botId] of JSON.parse(mcpPlanKey)) void readMcpStatus({ id: sourceId }, profileId, { signal: stop.signal, botId: botId || undefined })
      return () => stop.abort()
    }, [host, mcpPlanKey])
    const field = (label, key, placeholder) => h('label', { className: `kode-field kode-source-field-${key}` }, label,
      h('input', { required: key !== 'subdir', readOnly: key === 'id' && draft.editing, value: draft[key], placeholder,
        onChange: event => setDraft({ ...draft, [key]: event.target.value }) }))
    const previewSource = sources.find(source => source.id === previewId)
    const previewProfiles = previewSource ? sourceMcpProfiles(previewSource, data, choices) : []
    const openPreview = id => { setPreviewPackagePath(null); setPreviewId(id) }
    const edit = source => {
      setConfirmRemoveId(null)
      setDraft({ id: source.id, kind: source.kind, location: source.location, subdir: source.subdir ?? '.',
        targets: source.targets, expectedTargets: source.targets, editing: true })
    }
    const add = () => {
      setConfirmRemoveId(null)
      setDraft({ id: '', kind: 'git', location: '', subdir: '.', targets: preferred ? [preferred] : options.size === 1 ? [...options.keys()] : [] })
    }
    const toggle = target => setDraft(value => ({ ...value, targets: value.targets.includes(target)
      ? value.targets.filter(row => row !== target) : [...value.targets, target] }))
    const packageToggle = Boolean(data?.capabilities?.packageToggle)
    const togglePackage = (source, pkg, enabled) => {
      const packageKey = sourcePackageKey(pkg, packageToggle)
      if (!packageKey) { setError('此主机的 Kode 服务版本较旧，更新 Kode 服务后才能逐项启停插件。'); return }
      const info = normalizePluginScope(pkg, source)
      if (enabled && pkg.enabled !== false && info.scope === 'disabled' && supportsBotScopedPlugins(data)) {
        const stableId = `${source.id}:${packageKey}`
        const restored = getRememberedScopeBots(stableId, info.lastBotIds).filter(id => !effectiveBots?.length || effectiveBots.some(b => b.id === id))
        if (restored.length) {
          void operate({ action: 'set-package-scope', id: source.id, packageKey, scope: 'bots', botIds: restored, inheritToChildren: info.inheritToChildren, includeNonBot: false, release: source.release })
          return
        }
        setError('此插件尚未分配给任何伙伴，请在「插件与技能」页选择要安装的伙伴。')
        return
      }
      void operate({ action: 'set-package-enabled', id: source.id, packageKey, enabled, release: source.release })
    }
    const updateService = () => {
      setPreviewId(null)
      try { requestedServiceHost = host; openSettings(slots, 'kode-ssh') }
      catch (error) { requestedServiceHost = undefined; setError(error.message) }
    }
    const save = event => {
      event.preventDefault()
      const { editing, expectedTargets, ...source } = draft
      if (!source.targets.length) { setError('请选择至少一个同步目标。'); return }
      if (!editing && sources.some(row => row.id === source.id.trim())) { setError('此来源标识已在使用，请更换标识。'); return }
      void operate({ action: 'save-source', intent: editing ? 'edit' : 'create', ...(editing ? { expectedTargets } : {}), source }).then(ok => { if (ok) setDraft(null) })
    }
    const editorTargets = draft ? [...new Set([...options.keys(), ...draft.targets])] : []
    const targetHelp = data?.profileTargets
      ? '在 Agent 设置中用 KODE_SKILLS_DIR 指定 CLI 读取技能的绝对路径。'
      : '更新此主机的 Kode 服务后可识别更多 CLI 配置。'
    const form = draft && h('form', { className: 'kode-agent-editor kode-source-editor', onSubmit: save },
      field('来源标识', 'id', 'team-skills'),
      h(SelectField, { label: '来源类型', value: draft.kind, options: [{ value: 'git', label: 'Git 仓库' }, { value: 'local', label: '本地目录' }], onChange: kind => setDraft({ ...draft, kind }) }),
      field(draft.kind === 'git' ? 'Git 地址' : '绝对路径', 'location', draft.kind === 'git' ? 'https://example.com/team/skills.git' : '/path/to/skills'),
      field('子目录', 'subdir', '.'),
      h('fieldset', { className: 'kode-source-target-picker', disabled: busy },
        h('legend', null, '同步到'),
        h('div', { className: 'kode-source-target-options' }, ...editorTargets.map(target => {
          const selected = draft.targets.includes(target), option = options.get(target)
          return h('button', { type: 'button', key: target, className: 'kode-source-target-option', 'aria-pressed': selected,
            title: option?.path, onClick: () => toggle(target) },
          h(selected ? IconCheckOutlineRegular : IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }),
          sourceTargetLabel(target, options))
        })),
        unavailable.length > 0 && h('p', { className: 'kode-config-note' },
          kodeT('{names} 暂不可选。{help}', { names: unavailable.join('、'), help: targetHelp }))),
      h('div', { className: 'kode-source-editor-actions' },
        h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setDraft(null) }, '取消'),
        h(Button, { type: 'submit', variant: 'primary', disabled: busy || !draft.targets.length }, busy ? '保存中…' : draft.editing ? '保存修改' : '添加来源')))
    const hostName = host === 'local' ? kodeT('此计算机') : (hosts.find(row => row.id === host)?.name ?? host)
    const hostTag = host !== 'local' && h(SettingsTag, { 'aria-label': kodeT('配置主机 {name}', { name: hostName }) }, hostName)
    const errorSourceCount = sources.filter(source => {
      const failed = Object.values(source.nativeStatus ?? {}).some(status => typeof status === 'string' && status.startsWith('failed:'))
      const mcpFailed = Object.keys(mcpErrors).some(key => key.startsWith(source.id + '\0'))
      return Boolean(source.error || failed || mcpFailed)
    }).length
    const previewDesc = previewSource
      ? [
          previewSource.kind === 'git' ? kodeT('Git 仓库') : kodeT('本地目录'),
          hostName,
          previewSource.updatedAt ? kodeT('{n} 个插件', { n: Array.isArray(previewSource.packages) ? previewSource.packages.length : 0 }) : kodeT('待同步'),
        ].filter(Boolean).join(' · ')
      : ''
    return h('div', { className: embedded ? 'kode-hub-settings kode-hub-embedded' : 'kode-settings-group kode-hub-settings' },
      embedded
        ? h('div', { className: 'kode-memory-queue-bar kode-hub-context-bar kode-hub-sources-bar' },
            h('div', { className: 'kode-memory-queue-left' },
              h('span', { className: 'kode-memory-queue-title' }, '插件与技能来源'),
              hostTag,
              data && h('span', { className: 'kode-memory-queue-metrics kode-hub-context-metrics' },
                h('span', { className: 'kode-memory-queue-metric' }, kodeT('共 {n} 个来源', { n: sources.length })),
                errorSourceCount > 0 && h('span', { className: 'kode-memory-queue-metric', 'data-err': 'true' },
                  '异常 ', h('strong', null, String(errorSourceCount))))),
            h('div', { className: 'kode-memory-queue-right' },
              (data && agents || !error && !agentError) && h(Button, {
                type: 'button',
                size: 'sm',
                variant: 'primary',
                disabled: !data || !agents || busy || Boolean(draft) || !options.size,
                onClick: add,
              }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '添加来源')))
        : h(SettingsTitle, { icon: IconPluginPinwheelOutlineRegular }, '插件与技能来源', hostTag),
      h(Failure, { text: error || hubLoadError || agentError }),
      (!data || !agents) && !error && !agentError && h('div', { className: 'kode-settings-card kode-agent-list-card kode-hub-sources-card kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: '正在读取 Agent 和来源' }),
        h('ul', { className: 'kode-agent-rows', 'aria-hidden': true }, ...[0, 1].map(index => h('li', { className: 'kode-agent-row kode-source-card', key: index },
          h('div', { className: 'kode-agent-row-head' },
            h('span', { className: 'kode-source-summary' },
              h('span', { className: 'kode-source-avatar' }),
              h('span', { className: 'kode-source-copy' },
                h('span', { className: 'kode-agent-name' }, h(SkeletonBar, { width: index ? '52%' : '64%' })),
                h('span', { className: 'kode-agent-version-line kode-source-meta' }, h(SkeletonBar, { width: '40%' })))),
            h('div', { className: 'kode-agent-row-actions kode-source-actions' },
              ...['详情', '编辑', '同步', '移除'].map(label => h(Button, { key: label, size: 'sm', variant: 'outline', className: label === '移除' ? 'kode-source-remove' : undefined, disabled: true, tabIndex: -1 }, label)))))))),
      data && agents && sources.length > 0 && h('div', { className: 'kode-settings-card kode-agent-list-card kode-hub-sources-card' },
        h('ul', { className: 'kode-agent-rows' }, ...sources.map(source => {
          const packages = Array.isArray(source.packages) ? source.packages : []
          const needsSync = !source.updatedAt || (Array.isArray(source.syncedTargets) &&
            (source.syncedTargets.length !== source.targets.length || source.targets.some(target => !source.syncedTargets.includes(target))))
          const failed = Object.values(source.nativeStatus ?? {}).some(status => typeof status === 'string' && status.startsWith('failed:'))
          const mcpFailed = Object.keys(mcpErrors).some(key => key.startsWith(source.id + '\0'))
          const sourceState = (source.error || failed || mcpFailed) ? 'error' : needsSync ? 'warn' : 'synced'
          const editing = Boolean(draft?.editing && draft.id === source.id)
          const meta = [source.kind === 'git' ? 'Git 仓库' : '本地目录',
            source.updatedAt || packages.length ? kodeT('{n} 个插件', { n: packages.length }) : null,
            needsSync ? '待同步' : failed ? '原生插件同步失败' : mcpFailed ? 'MCP 登录失败' : null,
          ].filter(Boolean)
          const impactedBotNames = Array.isArray(effectiveBots) && effectiveBots.length
            ? [...new Set(packages.flatMap(pkg => {
                const info = normalizePluginScope(pkg, source)
                if (info.scope === 'global') return effectiveBots.map(b => b.name)
                if (info.scope === 'bots') return info.botIds.map(id => effectiveBots.find(b => b.id === id)?.name).filter(Boolean)
                return []
              }))]
            : []
          const confirmingRemove = confirmRemoveId === source.id
          const activeSourceAuth = Object.entries(mcpBulk).find(([key, row]) => key.startsWith(`${source.id}\0`) && row?.running)?.[1] ?? null
          return h('li', { className: 'kode-agent-row kode-source-card', key: source.id, 'data-state': sourceState },
            h('div', { className: 'kode-agent-row-head' },
              h('button', { type: 'button', className: 'kode-source-summary', 'aria-label': kodeT('查看 {name} 详情', { name: source.id }), 'aria-haspopup': 'dialog', 'aria-expanded': previewId === source.id, onClick: () => openPreview(source.id) },
                h('span', { className: 'kode-source-avatar', 'aria-hidden': true }, h(IconPluginPinwheelOutlineRegular, { size: 18 })),
                h('span', { className: 'kode-source-copy' },
                  h('span', { className: 'kode-agent-name kode-source-name-row' },
                    source.id,
                    embedded && h(SettingsTag, { tone: 'kind' }, source.kind === 'git' ? 'Git 仓库' : '本地目录'),
                    embedded && h(SettingsTag, { tone: sourceState === 'error' ? 'error' : sourceState === 'warn' ? 'warning' : 'success' },
                      sourceState === 'error' ? (failed ? '原生插件同步失败' : mcpFailed ? 'MCP 登录失败' : '同步异常') : sourceState === 'warn' ? '待同步' : '已同步')),
                  embedded
                    ? h('span', { className: 'kode-agent-version-line kode-source-meta kode-source-meta-rich' },
                        source.location && h('span', { className: 'kode-hub-mono-pill is-muted', title: source.location }, source.location),
                        h('span', null, kodeT('{n} 个插件', { n: packages.length })),
                        source.targets?.length > 0 && h('span', null, '· ', source.targets.map(t => sourceTargetLabel(t, options)).join(' / ')))
                    : h('span', { className: 'kode-agent-version-line kode-source-meta' }, meta.map(item => kodeT(item)).join(' · ')))),
              h('div', { className: 'kode-agent-row-actions kode-source-actions' },
                h(Button, { size: 'sm', variant: 'outline', 'aria-label': kodeT('查看 {name} 详情', { name: source.id }), onClick: () => openPreview(source.id) }, '详情'),
                h(Button, { size: 'sm', variant: 'outline', disabled: busy || Boolean(draft && !editing), 'aria-label': kodeT('编辑 {name}', { name: source.id }), 'aria-expanded': editing,
                  onClick: () => editing ? setDraft(null) : edit(source) }, editing ? '收起' : '编辑'),
                h(Button, { size: 'sm', variant: 'outline', disabled: busy || Boolean(draft), 'aria-label': kodeT('更新并同步 {name}', { name: source.id }), onClick: () => void operate({ action: 'sync-source', id: source.id }) }, '同步'),
                h(Button, { size: 'sm', variant: 'outline', className: 'kode-source-remove', disabled: busy || Boolean(draft), 'aria-label': kodeT('移除 {name}', { name: source.id }),
                  'aria-expanded': (embedded || impactedBotNames.length > 0) ? confirmingRemove : undefined,
                  onClick: () => {
                    if (embedded || impactedBotNames.length > 0) {
                      setConfirmRemoveId(confirmingRemove ? null : source.id)
                      return
                    }
                    setConfirmRemoveId(null)
                    void operate({ action: 'remove-source', id: source.id })
                  } },
                '移除'))),
            confirmingRemove && h('div', { className: 'kode-inline-confirm kode-hub-inline-confirm', role: 'alert' },
              h('span', null, impactedBotNames.length > 0
                ? kodeT('移除后将从「{names}」卸载此来源的插件，确认？', { names: impactedBotNames.join('、') })
                : kodeT('移除来源「{name}」后将卸载其下插件，确认？', { name: source.id })),
              h('div', { className: 'kode-inline-confirm-actions' },
                h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: busy || Boolean(draft), onClick: () => setConfirmRemoveId(null) }, '取消'),
                h(Button, { type: 'button', size: 'sm', variant: 'primary', className: 'kode-source-remove is-confirm', disabled: busy || Boolean(draft), onClick: () => {
                  setConfirmRemoveId(null)
                  void operate({ action: 'remove-source', id: source.id })
                } }, '确认移除'))),
            activeSourceAuth && h('div', { className: 'kode-package-sync-note kode-mcp-auth-progress', role: 'status', 'aria-busy': true },
              h(IconLoadingOutlineRegular, { size: 13, className: 'kode-spin', 'aria-hidden': true }),
              h('span', { className: 'kode-config-note' },
                activeSourceAuth.current ? kodeT('正在登录 {name}', { name: activeSourceAuth.current }) : '授权中…'),
              h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => cancelAuthorizeMcp(source.id) }, '取消')),
            h(Failure, { text: source.error }),
            editing && form)
        }))),
      data && agents && !sources.length && !draft && (embedded
        ? h('div', { className: 'kode-hub-empty-state' },
            h('strong', null, options.size ? '尚未添加插件来源' : '此主机暂无可同步的 Agent。'),
            h('p', { className: 'kode-config-note' }, options.size
              ? '可添加 Git 仓库或本地目录，同步后即可按全局或指定伙伴分配插件。' : targetHelp))
        : h('p', { className: 'kode-config-note' }, options.size
            ? '尚未添加来源。可添加 Git 仓库或本地目录。' : '此主机暂无可同步的 Agent。')),
      data && agents && !draft && !options.size && unavailable.length > 0 && !embedded && h('p', { className: 'kode-config-note' }, targetHelp),
      !embedded && (data && agents || !error && !agentError) && h(Button, { variant: 'outline', className: 'kode-agent-add', disabled: !data || !agents || busy || Boolean(draft) || !options.size, onClick: add }, h(IconPlusOutlineRegular, { size: 16 }), '添加来源'),
      draft && !draft.editing && form,
      h(Modal, {
        open: Boolean(previewSource) && !agyTerminal,
        title: previewSource?.id ?? '来源详情',
        description: previewDesc || undefined,
        className: 'kode-source-dialog',
        closeLabel: '关闭',
        onClose: () => setPreviewId(null),
        footer: previewSource && h('div', { className: 'kode-hub-dialog-footer' },
          h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'outline',
            disabled: busy || Boolean(draft),
            onClick: () => void operate({ action: 'sync-source', id: previewSource.id }),
          }, busy ? '同步中…' : '更新并同步'),
          h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => setPreviewId(null) }, '完成')),
      },
        previewSource && h(Failure, { text: error }),
        previewSource && h(SourcePreview, {
          source: previewSource, packagePath: previewPackagePath, onPackageChange: setPreviewPackagePath, host, targetOptions: options,
          busy, packageToggle, botScopedPlugins: supportsBotScopedPlugins(data), bots: effectiveBots, botAgents: effectiveBotAgents, onTogglePackage: togglePackage, onUpdateService: updateService,
          mcpProfiles: previewProfiles, mcpStatuses, mcpErrors, mcpPending, mcpBulk,
          onSyncSource: () => void operate({ action: 'sync-source', id: previewSource.id }),
          syncBusy: busy || Boolean(draft),
          onAuthorizePackage: (source, packageKey, scopedProfiles) => authorizeMcp(source, scopedProfiles ?? previewProfiles.filter(row => !row.syncState), packageKey, { includeCanLogin: true }),
          onCancelAuthorizeMcp: cancelAuthorizeMcp,
          mcpHostName: hostName,
          onRefreshMcp: readMcpStatus, onRetryMcp: loginMcp,
        })),
      agyTerminal && h(AgyMcpTerminal, { key: agyTerminal.id, target: agyTerminal, onClose: () => {
        setAgyTerminal(null)
        void readMcpStatus(agyTerminal.source, agyTerminal.profileId, { botId: agyTerminal.botId })
      } }))
  }
  function SourceLogo({ source, packageIndex = 0, host, name }) {
    const packages = Array.isArray(source.packages) ? source.packages : []
    const current = packages[packageIndex] ?? packages[0]
    const url = current?.logo ? '/api/kode/agent-hub?logo=' + encodeURIComponent(source.id) + '&package=' + packageIndex + '&v=' + encodeURIComponent(source.updatedAt ?? '') : null
    return h('span', { className: 'kode-source-avatar', 'aria-hidden': true },
      h('span', { className: 'kode-source-avatar-fallback' }, (name?.trim()[0] || 'P').toUpperCase()),
      url && h('img', { key: url, src: transport ? transport.path(url, host) : url, alt: '', loading: 'lazy', decoding: 'async', onLoad: event => { event.currentTarget.style.display = '' }, onError: event => { event.currentTarget.style.display = 'none' } }))
  }
  function SourcePreviewSection({ title, items, command = false, sync = false, empty }) {
    return h('section', { className: 'kode-source-preview-section' },
      h('h3', null, title, h('span', null, items.length)),
      items.length ? h('ul', { className: 'kode-source-preview-list' + (sync ? ' kode-source-sync-list' : '') }, ...items.map(item => h('li', { key: item.name },
        h('strong', null, sync && h(item.pending ? IconClockOutlineRegular : IconCheckOutlineRegular, { size: 14, className: 'kode-source-sync-icon' + (item.pending ? ' is-pending' : ''), 'aria-hidden': true }), command ? '/' + item.name : item.name),
        (item.description || item.type) && h('p', null, item.description || item.type))))
        : h('p', { className: 'kode-config-note' }, empty))
  }
  // One status per MCP × CLI pair, shown as the same Agent pill the sync picker uses.
  function mcpTagState(row, state, host) {
    if (!row) return state?.busy ? 'reading' : state?.error ? 'read-failed' : 'unreported'
    if (row.status === 'authorized' || row.status === 'connected') return 'ok'
    if (row.status === 'interactive') return 'interactive'
    if (row.status === 'login-required' || row.canLogin === true) return host === 'local' ? 'login' : 'manual'
    return row.status === 'not-required' || row.status === 'manual' ? row.status : 'unknown'
  }
  const MCP_TAG_ACTIONS = { reading: '读取中…', unreported: '未报告', 'not-required': '无需授权', manual: '需手动配置', unknown: '状态未知',
    'pending-sync': '待同步', 'sync-failed': '同步失败' }
  function McpAgentTag({ source, profile, bot, botId, matchedBots, row, tag, state, failure, pending, host, hostName, onRefreshMcp, onRetryMcp }) {
    const botSuffix = bot?.name ? ` (${bot.name})` : (matchedBots?.length ? ` (${matchedBots.map(b => b.name).join('/')})` : '')
    const name = profile.name + botSuffix, base = { className: 'kode-source-target-option kode-mcp-agent', 'data-status': tag, ...(botId ? { 'data-bot-id': botId } : {}) }
    if (tag === 'ok') return h('span', { ...base, title: `${name}：${MCP_STATUS_LABELS[row.status]}` },
      h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }), name, h('span', { className: 'kode-sr-only' }, `：${MCP_STATUS_LABELS[row.status]}`))
    if (tag === 'interactive') return h('button', { ...base, type: 'button', disabled: pending, 'aria-busy': pending || undefined,
      title: '在 agy 原生面板中查看授权状态或登录', 'aria-label': kodeT('{name}：在 agy 中授权 {target}', { name, target: row.name }), onClick: () => void onRetryMcp?.(source, profile.id, row, botId) },
    h(pending ? IconLoadingOutlineRegular : IconGlobeOutlineRegular, { size: 14, className: pending ? 'kode-spin' : undefined, 'aria-hidden': true }),
    name, h('span', { className: 'kode-mcp-agent-action' }, pending ? '打开中…' : '在 agy 中授权'))
    if (tag === 'login') {
      const action = pending ? '登录中…' : failure ? '重试登录' : '登录'
      return h('button', { ...base, type: 'button', 'data-failed': Boolean(failure), disabled: pending, 'aria-busy': pending || undefined,
        title: kodeT('在 {name} 中登录 {target}', { name, target: row.name }), 'aria-label': kodeT('{name} 的 {target}：{action}',
          { name, target: row.name, action: kodeT(pending ? '登录中' : failure ? '登录失败，重试登录' : '需要登录，点击登录') }),
        onClick: () => void onRetryMcp?.(source, profile.id, row, botId) },
      h(pending ? IconLoadingOutlineRegular : failure ? IconWarningOutlineRegular : IconGlobeOutlineRegular, { size: 14, className: pending ? 'kode-spin' : undefined, 'aria-hidden': true }),
      name, h('span', { className: 'kode-mcp-agent-action' }, action))
    }
    if (tag === 'read-failed') return h('button', { ...base, type: 'button', title: state.error, 'aria-label': kodeT('{name}：状态读取失败，重试读取', { name }), onClick: () => void onRefreshMcp?.(source, profile.id, botId) },
      h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }), name, h('span', { className: 'kode-mcp-agent-action' }, '重试读取'))
    // Manual and unrecognised states are fixed outside Kode, so the tag itself re-reads the CLI afterwards.
    if (tag === 'manual' || tag === 'unknown') {
      const reading = Boolean(state?.busy), where = kodeT('{host} 的 {name}', { host: hostName ?? host ?? kodeT('本机'), name })
      const hint = tag === 'manual' ? kodeT('请在 {host} 配置中完成 {name} 授权，完成后点击刷新状态', { host: where, name: row.name }) : kodeT('{host} 报告了未识别的 {name} 状态，点击刷新状态', { host: where, name: row.name })
      return h('button', { ...base, type: 'button', disabled: reading, 'aria-busy': reading || undefined, title: hint,
        'aria-label': kodeT('{name} 的 {target}：{action}，{hint}',
          { name, target: row.name, action: kodeT(MCP_TAG_ACTIONS[tag]), hint: reading ? kodeT('正在刷新状态') : hint }), onClick: () => void onRefreshMcp?.(source, profile.id, botId) },
      reading ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-spin', 'aria-hidden': true }) : tag === 'manual' ? h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }) : null,
      name, h('span', { className: 'kode-mcp-agent-action' }, reading ? '刷新中…' : MCP_TAG_ACTIONS[tag]))
    }
    const icon = tag === 'reading' ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-spin', 'aria-hidden': true }) : null
    return h('span', base, icon, name, h('span', { className: 'kode-mcp-agent-action' }, MCP_TAG_ACTIONS[tag]))
  }
  function mcpBulkSummary(results) {
    if (!results.length) return '当前插件没有需要登录的 MCP。'
    const label = row => row.readFailed ? kodeT('{name} 状态读取', { name: row.profile }) : `${row.profile} · ${row.name}`
    const ok = results.filter(row => row.ok), failed = results.filter(row => row.ok === false), skipped = results.filter(row => row.ok === null)
    return [kodeT('一键授权完成：成功 {n} 项', { n: ok.length }), failed.length && kodeT('失败 {n} 项（{names}），可单独点击重试', { n: failed.length, names: failed.map(label).join('、') }),
      skipped.length && kodeT('跳过 {n} 项（正在登录）', { n: skipped.length })].filter(Boolean).join('，') + '。'
  }
  function McpList({ source, current, packageKey, host, mcpHostName, mcpProfiles = [], mcpStatuses = {}, mcpErrors = {}, mcpPending = {}, mcpBulk = {}, scopeTrimmedNote = '', onRefreshMcp, onRetryMcp, onAuthorizePackage, onCancelAuthorizeMcp, onSyncSource, syncBusy }) {
    const declared = current.mcp ?? []
    const enabled = current.enabled !== false && current.scope !== 'disabled'
    const rowsFor = (profile, botId) => {
      if (!enabled || !packageKey) return []
      const { state, direct } = resolveMcpStatusEntry(mcpStatuses, source.id, profile.id, botId)
      return filterMcpStatusRows(state?.rows ?? [], { packageKey, botId, direct })
    }
    const names = [...new Set([...declared.map(item => item.name), ...mcpProfiles.flatMap(({ profile, botId }) => rowsFor(profile, botId).map(row => row.name))])]
    const note = !packageKey ? '更新 Kode 服务后可读取各 CLI 的实际授权状态。'
        : !enabled ? '启用此插件后可读取授权状态。'
        : !mcpProfiles.length ? (scopeTrimmedNote || '将来源同步到可用 Agent 后读取各 CLI 的实际授权状态。') : null
    const needsSync = enabled && mcpProfiles.some(profile => profile.syncState)
    const pairs = enabled && packageKey ? names.flatMap(name => mcpProfiles.map(({ profile, bot, botId, matchedBots, syncState }) => {
      const { state } = resolveMcpStatusEntry(mcpStatuses, source.id, profile.id, botId)
      const row = rowsFor(profile, botId).find(item => item.name === name)
      const effectiveBotId = botId ?? row?.botId ?? undefined
      const rowKey = row && mcpRowKey(source.id, profile.id, row, effectiveBotId)
      const displayName = bot?.name ? `${profile.name} (${bot.name})` : (effectiveBotId ? `${profile.name} (${effectiveBotId})` : profile.name)
      return { name, profile, bot, botId: effectiveBotId, displayName, matchedBots, row, state, tag: syncState ?? mcpTagState(row, state, host), failure: rowKey && mcpErrors[rowKey], pending: Boolean(rowKey && mcpPending[rowKey]) }
    })) : []
    const loginable = pairs.filter(pair => pair.tag === 'login' && !pair.pending)
    const pkgBulk = mcpBulk[mcpBulkKey(source.id, packageKey)]
    const srcBulk = mcpBulk[mcpBulkKey(source.id, undefined)]
    const bulk = pkgBulk?.running ? pkgBulk : srcBulk?.running ? srcBulk : (pkgBulk ?? srcBulk)
    const bulkIsSourceLevel = Boolean(bulk && bulk === srcBulk && bulk !== pkgBulk)
    const tagProps = { source, host, hostName: mcpHostName, onRefreshMcp, onRetryMcp }
    return h('section', { className: 'kode-source-preview-section kode-mcp-authorization' },
      h('div', { className: 'kode-mcp-head' },
        h('h3', null, 'MCP', h('span', null, names.length)),
        host === 'local' && typeof onAuthorizePackage === 'function' && (loginable.length > 0 || bulk?.running) && h(Button, { size: 'sm', variant: 'outline', className: 'kode-mcp-authorize-all',
          disabled: Boolean(bulk?.running), 'aria-busy': bulk?.running || undefined, onClick: () => void onAuthorizePackage(source, packageKey, mcpProfiles.filter(row => !row.syncState)) },
        bulk?.running ? '授权中…' : kodeT('一键授权 {n} 项', { n: loginable.length })),
        bulk?.running && typeof onCancelAuthorizeMcp === 'function' && h(Button, { size: 'sm', variant: 'outline', className: 'kode-mcp-authorize-cancel',
          onClick: () => onCancelAuthorizeMcp(source.id, bulkIsSourceLevel ? undefined : packageKey) }, '取消')),
      scopeTrimmedNote && mcpProfiles.length > 0 && h('p', { className: 'kode-config-note' }, scopeTrimmedNote),
      note && h('p', { className: 'kode-config-note' }, note),
      needsSync && onSyncSource && h('div', { className: 'kode-package-sync-note' },
        h('span', { className: 'kode-config-note' }, '同步后即可查看这些 Agent 的授权状态。'),
        h(Button, { size: 'sm', variant: 'outline', disabled: syncBusy, onClick: onSyncSource }, '更新并同步')),
      enabled && bulk && h('p', { className: 'kode-mcp-bulk-result', role: 'status', 'data-failed': Boolean(bulk.results?.some(row => row.ok === false)) },
        bulk.running ? kodeT('正在登录 {name}', { name: bulk.current ?? '…' }) : bulk.cancelled ? kodeT('已取消授权。') : mcpBulkSummary(bulk.results ?? [])),
      names.length > 0 && h('ul', { className: 'kode-source-preview-list kode-mcp-list' }, ...names.map(name => {
        const spec = declared.find(item => item.name === name), own = pairs.filter(pair => pair.name === name)
        const failures = own.filter(pair => ['login', 'interactive'].includes(pair.tag) && pair.failure)
        const readErrors = own.filter(pair => pair.tag === 'read-failed')
        return h('li', { key: name, className: 'kode-mcp-item' },
          h('div', { className: 'kode-mcp-item-head' }, h('strong', null, name), (spec?.description || spec?.type) && h('span', null, spec.description || spec.type)),
          own.length > 0 && h('div', { className: 'kode-mcp-agents', role: 'group', 'aria-label': kodeT('{name} 在各 Agent 的授权状态', { name }) },
            ...own.map(pair => h(McpAgentTag, { key: `${pair.profile.id}:${pair.botId ?? ''}`, ...tagProps, ...pair }))),
          ...failures.map(pair => h('p', { key: `login-${pair.profile.id}:${pair.botId ?? ''}`, className: 'kode-mcp-status-detail', 'data-failed': true }, kodeT('{name} 登录失败：{error}', { name: pair.displayName, error: pair.failure }))),
          ...readErrors.map(pair => h('p', { key: `read-${pair.profile.id}:${pair.botId ?? ''}`, className: 'kode-mcp-status-detail', 'data-failed': true }, kodeT('{name} 状态读取失败：{error}', { name: pair.displayName, error: pair.state.error }))))
      })))
  }
  function SourcePreview({ source, packagePath, onPackageChange = null, host, targetOptions, busy = false, packageToggle = false, botScopedPlugins = false, bots = null, botAgents = null, onTogglePackage = () => {}, onChangePackageScope = null, onUpdateService = () => {}, ...mcp }) {
    const [uncontrolledPath, setUncontrolledPath] = typeof useState === 'function' ? useState(null) : [null, () => {}]
    const activePackagePath = typeof onPackageChange === 'function' ? packagePath : (uncontrolledPath ?? packagePath)
    const selectPackage = path => {
      if (typeof onPackageChange === 'function') onPackageChange(path)
      else setUncontrolledPath(path)
    }
    const packages = Array.isArray(source.packages) ? source.packages : []
    const selected = activePackagePath == null ? -1 : packages.findIndex(row => row.path === activePackagePath || (row.key && row.key === activePackagePath))
    const selectedIndex = selected >= 0 ? selected : Math.max(0, packages.findIndex(row => row.enabled !== false && row.scope !== 'disabled'))
    const current = packages[selectedIndex] ?? {
      name: source.id, displayName: source.id,
      skills: (source.skills ?? []).map(name => ({ name })), agents: [], commands: [], mcp: [],
    }
    const keyOf = pkg => sourcePackageKey(pkg, packageToggle)
    const currentScope = normalizePluginScope(current, source)
    const authorizedBots = Array.isArray(bots) && currentScope.scope === 'bots'
      ? bots.filter(b => currentScope.botIds.includes(b.id))
      : []
    const scopedMcpProfiles = (() => {
      const base = mcp.mcpProfiles ?? []
      if (!Array.isArray(bots) || !bots.length) return base
      if (currentScope.scope === 'disabled') return []
      if (currentScope.scope === 'bots') {
        if (!authorizedBots.length) return []
        return base.flatMap(entry => {
          if (entry.botId) return authorizedBots.some(b => b.id === entry.botId) ? [entry] : []
          const matchedBots = authorizedBots.filter(bot => botMatchesProfile(bot, entry.profile, botAgents))
          return matchedBots.map(bot => ({ ...entry, bot, botId: bot.id, matchedBots: [bot] }))
        })
      }
      return base.map(entry => {
        const matchedBots = bots.filter(bot => botMatchesProfile(bot, entry.profile, botAgents))
        return matchedBots.length ? { ...entry, matchedBots } : entry
      })
    })()
    const mcpTrimNote = Array.isArray(bots) && currentScope.scope === 'bots'
      ? (authorizedBots.length
        ? kodeT('已按授权伙伴（{names}）绑定的 Agent CLI 自动裁剪，不打扰未安装此插件的伙伴。', { names: authorizedBots.map(b => b.name).join('、') })
        : '当前尚未分配给任何伙伴，跳过 MCP 授权检测。')
      : ''
    const sync = (source.targets ?? []).map(target => {
      const status = source.nativeStatus?.[target]
      const failed = status?.startsWith('failed:')
      return { name: sourceTargetLabel(target, targetOptions), pending: !status || failed,
        description: failed ? '原生插件安装失败，可重新更新并同步' : ({ ready: '已同步，下次启动会话时加载', installed: '已安装并完成同步', 'skills-only': 'Skills 已同步' }[status] ?? '等待更新并同步') }
    })
    const about = [
      ['版本', current.version], ['作者', current.author], ['分类', current.category],
      ['来源标识', source.id], ['来源类型', source.kind === 'git' ? '远程 Git' : '本地目录'],
      ['来源位置', source.location], ['子目录', source.subdir], ['同步目标', (source.targets ?? []).join('、')],
      ['Revision', source.revision], ['更新时间', Number.isFinite(source.updatedAt) ? new Date(source.updatedAt).toLocaleString() : '尚未同步'],
    ].filter(([, value]) => value !== null && value !== undefined && value !== '')
    const contents = [
      { title: 'Skills', items: current.skills ?? [] }, { title: 'Subagents', items: current.agents ?? [] },
      { title: 'Hooks', items: current.hooks ?? [] }, { title: 'Commands', items: current.commands ?? [], command: true },
      { title: 'Rules', items: current.rules ?? [] },
    ]
    const empty = contents.every(row => !row.items.length) && !(current.mcp ?? []).length
    return h('div', { className: 'kode-source-preview', 'data-layout': packages.length > 1 ? 'split' : 'single' },
      packages.length > 0 && h('section', { className: 'kode-source-preview-section kode-package-inventory' },
        h('h3', null, '插件', h('span', null, packages.length)),
        packages.some(pkg => !keyOf(pkg)) && h('div', { className: 'kode-package-sync-note', role: 'status' },
          h('span', { className: 'kode-config-note' }, '此主机的 Kode 服务版本较旧，暂不支持逐项启停插件。'),
          h(Button, { size: 'sm', variant: 'outline', onClick: onUpdateService }, '更新 Kode 服务')),
        h('ul', { className: 'kode-package-list' }, ...packages.map((pkg, index) => {
          const name = pkg.displayName || pkg.name || pkg.path || pkg.key, enabled = pkg.enabled !== false && pkg.scope !== 'disabled', key = keyOf(pkg)
          return h('li', { key: pkg.path ?? pkg.key ?? index, className: 'kode-package-item', 'data-selected': index === selectedIndex ? 'true' : 'false', 'data-enabled': enabled ? 'true' : 'false' },
            h('button', { type: 'button', className: 'kode-package-select', 'aria-pressed': index === selectedIndex, onClick: () => selectPackage(pkg.path ?? pkg.key) },
              h('strong', { className: 'kode-package-name' }, name,
                pkg.version && h(SettingsTag, { tone: 'version', 'aria-label': kodeT('版本 {version}', { version: pkg.version }) }, /^v/i.test(pkg.version) ? pkg.version : 'v' + pkg.version)),
              (pkg.description || pkg.path) && h('span', null, pkg.description || pkg.path)),
            typeof onTogglePackage === 'function' && h('label', { className: 'kode-package-toggle' },
              !key && h('span', null, '需更新服务'),
              h('input', { type: 'checkbox', role: 'switch', checked: enabled, disabled: busy || !key,
                'aria-label': (enabled ? kodeT('停用') : kodeT('启用')) + ' ' + name, title: key ? undefined : '更新此主机的 Kode 服务后可启停',
                onChange: event => onTogglePackage(source, pkg, event.target.checked) })))
        }))),
      h('div', { className: 'kode-source-preview-detail' },
        h('div', { className: 'kode-source-preview-header' },
          h(SourceLogo, { source, packageIndex: selectedIndex, host, name: current.displayName || current.name }),
          h('div', { className: 'kode-source-preview-header-copy' },
            h('div', { className: 'kode-source-preview-title-row' },
              h('strong', null, current.displayName || current.name || source.id),
              current.version && h(SettingsTag, { tone: 'version' }, /^v/i.test(current.version) ? current.version : `v${current.version}`),
              (botScopedPlugins || currentScope.scope === 'bots') && h(SettingsTag, {
                tone: currentScope.scope === 'global' ? 'success' : currentScope.scope === 'bots' ? 'info' : 'kind',
              }, currentScope.scope === 'global' ? '全局生效' : currentScope.scope === 'bots' ? kodeT('仅 {n} 位伙伴', { n: currentScope.botIds.length }) : '已停用')),
            (current.longDescription || current.description) && h('p', null, current.longDescription || current.description))),
        (botScopedPlugins || currentScope.scope === 'bots') && h('section', { className: 'kode-source-preview-section kode-source-scope-summary' },
          h('h3', null, '生效边界与子会话继承'),
          h('div', { className: 'kode-source-scope-box' },
            h('p', { className: 'kode-config-note' },
              currentScope.scope === 'global'
                ? '当前为全局生效：普通工作区与全部伙伴均加载此能力。'
                : currentScope.scope === 'bots'
                  ? kodeT('当前仅限指定伙伴：{names}（普通工作区只加载全局能力，不加载伙伴专属插件）。', { names: authorizedBots.length ? authorizedBots.map(b => b.name).join('、') : (currentScope.botIds.join('、') || kodeT('未分配')) })
                  : '当前已停用，不向普通工作区或任何伙伴加载。'),
            currentScope.scope !== 'disabled' && typeof onChangePackageScope === 'function' && h('div', { className: 'kode-inherit-toggle-wrap', 'data-on': currentScope.inheritToChildren ? 'true' : 'false' },
              h('strong', null, '子会话 / 定时 Watch 继承'),
              h('span', { className: 'kode-inherit-state-text' }, currentScope.inheritToChildren ? '已开启' : '默认不继承'),
              h('button', {
                type: 'button',
                role: 'switch',
                className: 'kode-hub-switch',
                'aria-checked': currentScope.inheritToChildren,
                'aria-label': kodeT('{name} 子会话与定时 Watch 继承开关', { name: current.displayName || current.name || source.id }),
                disabled: busy || !botScopedPlugins,
                onClick: () => onChangePackageScope(source, current, {
                  scope: currentScope.scope,
                  botIds: currentScope.botIds,
                  inheritToChildren: !currentScope.inheritToChildren,
                }),
              })))),
        ...contents.filter(row => row.items.length).map(row => h(SourcePreviewSection, { key: row.title, ...row })),
        (current.mcp ?? []).length > 0 && h(McpList, { source, current, packageKey: keyOf(current), host, ...mcp, mcpProfiles: scopedMcpProfiles, scopeTrimmedNote: mcpTrimNote }),
        // Declared content lists itself; one line only when there is nothing yet: sync guidance before the first sync, else an empty state.
        (!source.updatedAt || empty) && h('p', { className: 'kode-config-note kode-source-undeclared' },
          !source.updatedAt ? '更新并同步后可查看完整详情。' : '此插件未声明可用内容。'),
        h(SourcePreviewSection, { title: 'Agent 同步（来源）', items: sync, sync: true, empty: '尚未选择同步 Agent。' }),
        h('section', { className: 'kode-source-preview-section kode-source-about' }, h('h3', null, '关于'),
          h('dl', null, ...about.map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value)))))))
  }
