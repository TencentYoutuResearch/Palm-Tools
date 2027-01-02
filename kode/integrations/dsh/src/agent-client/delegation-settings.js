  /** Match src/model-alias.js: decompose legacy Cursor bracketed IDs (e.g. grok-4.7[context=256k,reasoning_effort=high,fast=true]). */
  function parseCursorModelVariant(id) {
    const match = typeof id === 'string' && /^([^\[\]]+)\[([^\[\]]+)\]$/.exec(id)
    if (!match) return undefined
    const pairs = match[2].split(',').map(part => /^([A-Za-z0-9_.-]+)=([^=,]+)$/.exec(part.trim()))
    if (pairs.some(pair => !pair)) return undefined
    const parameters = Object.fromEntries(pairs.map(([, key, value]) => [key, value.trim()]))
    if (Object.keys(parameters).length !== pairs.length) return undefined
    const { reasoning_effort, reasoning, effort, thinking, thought_level, fast, ...modelConfig } = parameters
    return {
      model: match[1],
      parameters,
      reasoningEffort: reasoning_effort ?? reasoning ?? effort ?? thinking ?? thought_level,
      fast: fast === 'true' ? true : fast === 'false' ? false : undefined,
      modelConfig: Object.keys(modelConfig).length ? modelConfig : undefined,
    }
  }
  function normalizeDelegationSelection(role, models = []) {
    const rawModel = role?.model || ''
    const exact = rawModel && models.find(m => m.id === rawModel)
    const variant = !exact && rawModel ? parseCursorModelVariant(rawModel) : undefined
    const model = variant && (!models.length || models.some(m => m.id === variant.model)) ? variant.model : rawModel
    const reasoningEffort = role?.reasoningEffort || variant?.reasoningEffort || ''
    const fast = typeof role?.fast === 'boolean' ? role.fast : variant?.fast
    const modelConfig = {
      ...(variant?.modelConfig ?? {}),
      ...(role?.modelConfig && typeof role.modelConfig === 'object' && !Array.isArray(role.modelConfig) ? role.modelConfig : {}),
    }
    return { model, reasoningEffort, fast, modelConfig }
  }
  function delegationTargetKind(role) {
    return role?.targetKind === 'bot' ? 'bot' : 'agent'
  }
  function delegationBotSessionMode(role) {
    return role?.botSessionMode === 'main' ? 'main' : 'child'
  }
  function isBotRecordUnavailable(bot) {
    if (!bot || typeof bot !== 'object') return true
    if (bot.archived === true || bot.disabled === true || bot.deleted === true || bot.unavailable === true) return true
    const status = typeof bot.status === 'string' ? bot.status.toLowerCase() : ''
    return status === 'archived' || status === 'deleted' || status === 'disabled' || status === 'unavailable'
  }
  function botRecordHealth(bot) {
    if (isBotRecordUnavailable(bot)) return 'archived'
    const status = typeof bot.status === 'string' ? bot.status.toLowerCase() : ''
    if (bot.quotaLimited === true || status === 'quota' || status === 'quota_limited' || status === 'offline' || status === 'warning') return 'quota'
    return 'online'
  }
  function formatDelegationContextWindow(model) {
    if (!model || typeof model !== 'object') return ''
    const raw = model.contextWindow ?? model.maxContextTokens ?? model.contextLength ?? model.context_window
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      if (raw >= 1000000) return `${Number((raw / 1000000).toFixed(raw % 1000000 === 0 ? 0 : 1))}M`
      if (raw >= 1000) return `${Math.round(raw / 1000)}K`
      return String(raw)
    }
    return ''
  }
  function delegationBotAgentName(bot, profiles) {
    if (!bot) return ''
    if (typeof bot.agent === 'string' && bot.agent.trim()) return bot.agent.trim()
    const list = profiles || []
    const matched = list.find(p => p.id === bot.profile_id || p.id === bot.backend_key || p.type === bot.backend_key)
    return matched?.name || bot.backend_key || ''
  }
  function delegationBotModelName(bot, profiles) {
    if (!bot) return ''
    if (typeof bot.model === 'string' && bot.model.trim()) return bot.model.trim()
    const list = profiles || []
    const matched = list.find(p => p.id === bot.profile_id || p.id === bot.backend_key || p.type === bot.backend_key)
    return matched?.defaultModel || ''
  }
  function delegationBotSummaryTags(bot) {
    if (!bot) return []
    const tags = []
    const workspaces = Array.isArray(bot.workspaces) && bot.workspaces.length
      ? bot.workspaces
      : (bot.default_cwd ? [bot.default_cwd] : [])
    if (workspaces.length === 1) {
      const base = String(workspaces[0]).split(/[\\/]/).filter(Boolean).at(-1) || workspaces[0]
      tags.push(kodeT('项目：{name}', { name: base }))
    } else if (workspaces.length > 1) {
      tags.push(kodeT('{n} 个绑定项目', { n: workspaces.length }))
    }
    const skills = Array.isArray(bot.skills) ? bot.skills : []
    for (const skill of skills.slice(0, 2)) {
      const label = typeof skill === 'string' ? skill : (skill?.name || skill?.slug || '')
      if (label) tags.push(`Skill: ${label}`)
    }
    if (skills.length > 2) tags.push(`+${skills.length - 2} Skills`)
    return tags
  }
  function delegationBotMonogram(name, fallbackId) {
    const clean = String(name || fallbackId || 'B').replace(/[\s._\-/]+/g, '')
    return clean.slice(0, 2).toUpperCase() || 'B'
  }
  function delegationProfileMonogram(profile, fallbackId) {
    if (profile?.monogram) return String(profile.monogram).slice(0, 2).toUpperCase()
    const raw = String(profile?.name || fallbackId || 'AG').replace(/[\s._\-/]+/g, '')
    return raw.slice(0, 2).toUpperCase() || 'AG'
  }
  function renderDelegationTag(props, children) {
    const nextProps = props ? { ...props } : {}
    if (typeof KodeTag === 'function') {
      if (!nextProps.tone) nextProps.tone = 'neutral'
      return h(KodeTag, nextProps, children)
    }
    return h(SettingsTag, nextProps, children)
  }
  function renderDelegationInput(props) {
    if (typeof Input !== 'undefined' && Input) {
      const { className, ...rest } = props || {}
      return h(Input, {
        className: className ? `kode-del-input ${className}` : 'kode-del-input',
        ...rest,
      })
    }
    return h('input', props)
  }
  function renderDelegationTextarea(props) {
    if (typeof KodeTextarea === 'function') {
      const { className, ...rest } = props || {}
      return h(KodeTextarea, {
        className: className ? `kode-del-textarea ${className}` : 'kode-del-textarea',
        ...rest,
      })
    }
    return h('textarea', props)
  }
  function renderDelegationSearchInput({ inputRef, value, onChange, onClear, placeholder, label, ...rest }) {
    if (typeof KodeSearchInput === 'function') {
      return h(KodeSearchInput, {
        size: 'sm',
        className: 'kode-del-search-input',
        inputRef,
        value,
        placeholder,
        label,
        onChange,
        onClear,
        ...rest,
      })
    }
    return h('input', {
      type: 'text',
      ref: inputRef,
      value,
      placeholder,
      'aria-label': label,
      onChange: (e) => onChange?.(e.target.value, e),
      ...rest,
    })
  }
  function renderDelegationEmptyState({ title, icon, action, className = 'kode-del-empty', fallbackTag = 'p', fallbackClass = 'kode-config-note' }) {
    if (typeof KodeEmptyState === 'function') {
      return h(KodeEmptyState, { compact: true, icon, title, action, className })
    }
    return h(fallbackTag, { className: fallbackClass }, title)
  }
  function renderDelegationCaret() {
    const glyph = typeof IconChevronDownOutlineRegular !== 'undefined' && IconChevronDownOutlineRegular
      ? h(IconChevronDownOutlineRegular, { size: 14, 'aria-hidden': true })
      : '▾'
    return h('span', { className: 'kode-del-select-caret', 'aria-hidden': true }, glyph)
  }
  function renderDelegationCheck() {
    const glyph = typeof IconCheckOutlineRegular !== 'undefined' && IconCheckOutlineRegular
      ? h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true })
      : '✓'
    return h('span', { className: 'kode-del-opt-check', 'aria-hidden': true }, glyph)
  }
  function renderDelegationBotAvatar({ bot, fallbackName, size = 24, statusDot, muted = false }) {
    const inner = bot && typeof BotAvatar !== 'undefined' && BotAvatar
      ? h(BotAvatar, { bot, host: 'local', size, showStatus: false })
      : h('span', { className: 'kode-del-av-mono', 'aria-hidden': true }, delegationBotMonogram(bot?.name || fallbackName, bot?.id))
    const dotClass = statusDot ? `kode-del-av-status is-${statusDot}` : ''
    return h('span', { className: 'kode-del-av-wrap', 'aria-hidden': true },
      h('span', {
        className: `kode-del-av is-bot is-${size}${muted ? ' is-muted' : ''}`,
      }, inner),
      statusDot ? h('span', { className: dotClass }) : null)
  }
  function renderDelegationAgentAvatar({ profile, fallbackId, size = 24, statusDot }) {
    const inner = typeof AgentAvatar !== 'undefined' && AgentAvatar
      ? h(AgentAvatar, { profile, host: 'local', size })
      : h('span', { className: 'kode-del-av-mono', 'aria-hidden': true }, delegationProfileMonogram(profile, fallbackId))
    const dotClass = statusDot ? `kode-del-av-status is-${statusDot}` : ''
    return h('span', { className: 'kode-del-av-wrap', 'aria-hidden': true },
      h('span', { className: `kode-del-av is-agent is-${size}` }, inner),
      statusDot ? h('span', { className: dotClass }) : null)
  }
  function delegationRoleAvatarProfile(profileId, modelId, profiles, avatarRules, avatars) {
    const matched = (profiles || []).find(item => item.id === profileId)
    const effectiveModel = modelId || matched?.defaultModel || ''
    const inferredType = matched?.type || (typeof panelAgentTypeFromName === 'function' ? panelAgentTypeFromName(profileId) : null) || 'custom'
    const base = matched
      ? { ...matched }
      : { id: profileId || undefined, name: profileId || 'Agent', type: inferredType, ...(inferredType === 'custom' && profileId ? { monogram: String(profileId).replace(/[\s._\-/]+/g, '').slice(0, 2).toUpperCase() } : {}) }
    if (typeof resolveProfileWithAvatarRules === 'function') {
      return resolveProfileWithAvatarRules({
        profile: base,
        agentId: profileId || base.id || inferredType,
        agentType: inferredType,
        model: effectiveModel,
        rules: avatarRules,
        avatars,
      })
    }
    return { ...base, avatar: null }
  }
  /** The Host's own verdict on saved routes. It stands even when this
   *  editor's model scan is unavailable or still loading. */
  function useDelegationRouteAudit() {
    const [state, setState] = useState({ issues: [], error: '' })
    const reload = async () => {
      try {
        const res = await fetchHost('/api/kode/delegation-roles/audit', { method: 'POST', credentials: 'same-origin', cache: 'no-store' }, 'local')
        const result = await parseHostJson(res)
        if (!res.ok) throw new Error(result?.error || kodeT('请求失败，请重试。'))
        setState({ issues: Array.isArray(result?.issues) ? result.issues : [], error: '' })
      } catch (error) {
        setState(prev => ({ ...prev, error: (error && error.message) || String(error) }))
      }
    }
    useEffect(() => { void reload() }, [])
    return { issues: state.issues, error: state.error, reload }
  }
  function delegationRoleDiagnostics(role, { profiles = [], profilesLoaded = true, bots = [], botsLoaded = true, currentBotId = null, audit = [] } = {}) {
    const targetKind = delegationTargetKind(role)
    const isBot = targetKind === 'bot'
    if (isBot) {
      const botId = role?.botId || ''
      const targetBot = botId ? (bots || []).find(item => item && item.id === botId) || null : null
      const botUnavailable = !botId || (Boolean(botsLoaded) && (!targetBot || isBotRecordUnavailable(targetBot)))
      const botSelfLoop = Boolean(currentBotId && botId && botId === currentBotId)
      const botHealth = targetBot ? botRecordHealth(targetBot) : 'archived'
      const botDisplayName = targetBot?.name || role?.botName || botId || kodeT('未选择伙伴')
      return {
        targetKind,
        isBot: true,
        targetBot,
        botId,
        botDisplayName,
        botSessionMode: delegationBotSessionMode(role),
        botUnavailable,
        botSelfLoop,
        botHealth,
        profileMissing: false,
        modelMissing: false,
        hasIssue: botUnavailable || botSelfLoop,
        normalized: { model: '', reasoningEffort: '', fast: undefined, modelConfig: {} },
        model: null,
        configEntries: [],
      }
    }
    const profileMissing = Boolean(profilesLoaded) && !(profiles || []).some(profile => profile.id === role.profileId)
    const auditIssue = (audit || []).find(issue => issue && issue.role_id === role.id && (issue.bot_id ?? null) === (currentBotId ?? null)) || null
    const normalized = normalizeDelegationSelection(role)
    // Reuse a completed editor scan; opening the tab must not start every CLI.
    const scanned = normalized.model && (directory(undefined, 'local', true, role.profileId, normalized.model).getSnapshot().data
      || (role.model && role.model !== normalized.model && directory(undefined, 'local', true, role.profileId, role.model).getSnapshot().data))
    const model = scanned?.models?.find(item => item.id === normalized.model) ?? scanned?.models?.find(item => item.id === role.model)
    const configEntries = Object.entries(normalized.modelConfig ?? {}).filter(([, value]) => value != null && value !== '')
    const configMissing = Boolean(model && configEntries.some(([key, value]) => {
      const parameter = model.modelConfigOptions?.find(item => item.id === key)
      return !parameter || !parameter.options?.some(opt => opt.value === value)
    }))
    const modelMissing = Boolean(scanned && !scanned.modelError && (!model
      || (normalized.reasoningEffort && !model.reasoningEfforts?.some(item => item.id === normalized.reasoningEffort))
      || configMissing))
    return {
      targetKind,
      isBot: false,
      targetBot: null,
      botId: '',
      botDisplayName: '',
      botSessionMode: 'child',
      botUnavailable: false,
      botSelfLoop: false,
      botHealth: 'online',
      profileMissing,
      modelMissing,
      auditIssue,
      hasIssue: profileMissing || modelMissing || Boolean(auditIssue),
      normalized,
      model,
      configEntries,
    }
  }
  function findScrollAncestor(el) {
    let cur = el?.parentElement || null
    while (cur) {
      if (cur.classList?.contains?.('kode-settings-main')) return cur
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(cur)
        if (/(auto|scroll|overlay)/.test(style?.overflowY || '')) return cur
      }
      cur = cur.parentElement || null
    }
    return null
  }
  function computeDelegationPopoverPlacement(anchorEl, { hasSearch = false, preferredHeight = 280, minListHeight = 112, defaultListHeight = 232 } = {}) {
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
      return { placement: 'bottom', listMaxHeight: defaultListHeight }
    }
    const anchorRect = anchorEl.getBoundingClientRect()
    const viewportHeight = typeof window !== 'undefined' && typeof window.innerHeight === 'number' && window.innerHeight > 0
      ? window.innerHeight
      : 900
    const scrollParent = findScrollAncestor(anchorEl)
    let boundsTop = 0
    let boundsBottom = viewportHeight
    if (scrollParent && typeof scrollParent.getBoundingClientRect === 'function') {
      const parentRect = scrollParent.getBoundingClientRect()
      boundsTop = Math.max(0, parentRect.top)
      boundsBottom = Math.min(viewportHeight, parentRect.bottom)
    }
    const margin = 8
    const spaceBelow = Math.max(0, boundsBottom - anchorRect.bottom - margin)
    const spaceAbove = Math.max(0, anchorRect.top - boundsTop - margin)
    const flip = spaceBelow < preferredHeight && spaceAbove > spaceBelow
    const placement = flip ? 'top' : 'bottom'
    const available = flip ? spaceAbove : spaceBelow
    const chromeHeight = hasSearch ? 48 : 10
    const rawListHeight = Math.floor(available - chromeHeight)
    const listMaxHeight = Math.max(minListHeight, Math.min(defaultListHeight, rawListHeight))
    return { placement, listMaxHeight }
  }
  function DelegationRoleEditor({ role, profiles, bots: propBots, botsLoaded: propBotsLoaded, currentBotId = null, busy, isNew, onSave, onRemove, onCancel }) {
    const botsData = typeof useBotsData === 'function' ? useBotsData() : null
    const bots = Array.isArray(propBots) ? propBots : (Array.isArray(botsData?.bots) ? botsData.bots : [])
    const botsLoaded = propBotsLoaded !== undefined ? Boolean(propBotsLoaded) : (Array.isArray(propBots) || Boolean(botsData))
    const [draft, setDraft] = useState(() => {
      const normalized = normalizeDelegationSelection(role)
      const targetKind = delegationTargetKind(role)
      return {
        targetKind,
        profileId: role.profileId || (profiles && profiles[0]?.id) || '',
        botId: role.botId || '',
        botSessionMode: delegationBotSessionMode(role),
        name: role.name || '',
        description: role.description || '',
        model: normalized.model,
        reasoningEffort: normalized.reasoningEffort,
        fast: normalized.fast,
        modelConfig: normalized.modelConfig,
        permissionCeiling: role.permissionCeiling ?? '',
        readOnly: role.readOnly === undefined ? '' : String(role.readOnly),
        maxDepth: role.maxDepth ?? '',
        maxChildren: role.maxChildren ?? '',
      }
    })
    const [openPopover, setOpenPopover] = useState(null) // 'bot' | 'agent' | 'model' | null
    const [popoverPlacement, setPopoverPlacement] = useState({ placement: 'bottom', listMaxHeight: 232 })
    const [activeIndex, setActiveIndex] = useState(-1)
    const [botSearch, setBotSearch] = useState('')
    const [modelSearch, setModelSearch] = useState('')
    const [confirm, setConfirm] = useState(false)
    const botAnchorRef = useRef(null)
    const agentAnchorRef = useRef(null)
    const modelAnchorRef = useRef(null)
    const botTriggerRef = useRef(null)
    const agentTriggerRef = useRef(null)
    const modelTriggerRef = useRef(null)
    const botSearchRef = useRef(null)
    const modelSearchRef = useRef(null)
    const agentListRef = useRef(null)
    const popoverPrefix = `kode-del-${String(role.id || 'new').replace(/[^A-Za-z0-9_-]/g, '_')}`
    const botListboxId = `${popoverPrefix}-bot-listbox`
    const agentListboxId = `${popoverPrefix}-agent-listbox`
    const modelListboxId = `${popoverPrefix}-model-listbox`
    const activeProfileId = draft.targetKind === 'agent' ? draft.profileId : ''
    const store = directory(undefined, 'local', true, activeProfileId, draft.targetKind === 'agent' ? (draft.model || undefined) : undefined)
    const focusTriggerFor = (kind) => {
      const ref = kind === 'bot' ? botTriggerRef : (kind === 'agent' ? agentTriggerRef : modelTriggerRef)
      ref.current?.focus?.()
    }
    const closePopover = ({ restoreFocus = false } = {}) => {
      const prev = openPopover
      setOpenPopover(null)
      setActiveIndex(-1)
      if (restoreFocus && prev) focusTriggerFor(prev)
    }
    useEffect(() => { if (activeProfileId) void store.load() }, [store, activeProfileId])
    useEffect(() => {
      if (!openPopover) return
      const activeRef = openPopover === 'bot' ? botAnchorRef : (openPopover === 'agent' ? agentAnchorRef : modelAnchorRef)
      const hasSearch = openPopover !== 'agent'
      const updatePlacement = () => {
        const next = computeDelegationPopoverPlacement(activeRef.current, { hasSearch })
        setPopoverPlacement(prev => (prev.placement === next.placement && prev.listMaxHeight === next.listMaxHeight ? prev : next))
      }
      updatePlacement()
      if (openPopover === 'bot') botSearchRef.current?.focus?.()
      else if (openPopover === 'model') modelSearchRef.current?.focus?.()
      else if (openPopover === 'agent') agentListRef.current?.focus?.()
      if (typeof document === 'undefined') return
      const scrollParent = findScrollAncestor(activeRef.current)
      const onPointerDown = (event) => {
        const el = activeRef.current
        if (el && typeof el.contains === 'function' && !el.contains(event.target)) {
          setOpenPopover(null)
          setActiveIndex(-1)
        }
      }
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault?.()
          event.stopPropagation?.()
          setOpenPopover(null)
          setActiveIndex(-1)
          focusTriggerFor(openPopover)
        }
      }
      document.addEventListener?.('mousedown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown)
      scrollParent?.addEventListener?.('scroll', updatePlacement, { passive: true })
      if (typeof window !== 'undefined') window.addEventListener?.('resize', updatePlacement)
      return () => {
        document.removeEventListener?.('mousedown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown)
        scrollParent?.removeEventListener?.('scroll', updatePlacement)
        if (typeof window !== 'undefined') window.removeEventListener?.('resize', updatePlacement)
      }
    }, [openPopover])
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    const data = snap.data || {}
    const list = profiles || []
    const models = (data.models || []).filter((m) => m && m.id !== 'default')
    const current = models.find((m) => m.id === draft.model)
    const efforts = (current && current.reasoningEfforts) || []
    const configOptions = (current && current.modelConfigOptions) || []
    const fastCap = current && current.fastCapability
    const draftConfig = draft.modelConfig || {}
    const isBot = draft.targetKind === 'bot'
    const isMainBotMode = isBot && draft.botSessionMode === 'main'
    const loading = !isBot && Boolean(draft.profileId && !snap.data && !snap.error)
    const modelError = !isBot ? (data.modelError || snap.error || null) : null
    const missingProfile = !isBot && !!draft.profileId && !list.some((p) => p.id === draft.profileId)
    const missingModel = !isBot && !!draft.model && !current && !loading && !modelError
    const missingEffort = !isBot && !!draft.reasoningEffort && !efforts.some((e) => e.id === draft.reasoningEffort) && !loading && !modelError
    const missingConfig = !isBot && !!current && !loading && !modelError && Object.entries(draftConfig).some(([key, value]) => {
      if (value == null || value === '') return false
      const param = configOptions.find((p) => p.id === key)
      return !param || !(param.options || []).some((o) => o.value === value)
    })
    const selectedBot = draft.botId ? bots.find(b => b && b.id === draft.botId) || null : null
    const botUnavailable = isBot && Boolean(draft.botId) && botsLoaded && (!selectedBot || isBotRecordUnavailable(selectedBot))
    const botSelfLoop = isBot && Boolean(currentBotId && draft.botId && draft.botId === currentBotId)
    const set = (patch) => setDraft((d) => Object.assign({}, d, patch))
    const keep = (opts, value, text) => (value && !opts.some((o) => o.value === value) ? opts.concat([{ value, label: text }]) : opts)

    const canSave = !busy
      && !!draft.name.trim()
      && !!draft.description.trim()
      && (isBot
        ? (!!draft.botId && !botUnavailable && !botSelfLoop)
        : (!!draft.profileId && !missingProfile && (!draft.model || (!loading && !modelError && !missingModel && !missingEffort && !missingConfig))))

    const submit = (e) => {
      e.preventDefault()
      if (!canSave) return
      const out = {
        id: role.id,
        enabled: role.enabled,
        name: draft.name.trim(),
        description: draft.description.trim(),
        targetKind: isBot ? 'bot' : 'agent',
      }
      if (isBot) {
        out.botId = draft.botId
        out.botSessionMode = draft.botSessionMode === 'main' ? 'main' : 'child'
      } else {
        out.profileId = draft.profileId
        if (draft.model) {
          out.model = draft.model
          if (draft.reasoningEffort) out.reasoningEffort = draft.reasoningEffort
          if (fastCap && typeof draft.fast === 'boolean') out.fast = draft.fast
          if (configOptions.length > 0) {
            const cleanConfig = {}
            for (const parameter of configOptions) {
              const val = draftConfig[parameter.id]
              if (val != null && val !== '') cleanConfig[parameter.id] = val
            }
            if (Object.keys(cleanConfig).length > 0) out.modelConfig = cleanConfig
          }
        }
      }
      if (draft.permissionCeiling) out.permissionCeiling = draft.permissionCeiling
      if (draft.readOnly !== '') out.readOnly = draft.readOnly === 'true'
      if (draft.maxDepth !== '') out.maxDepth = Number(draft.maxDepth)
      if (!isMainBotMode && draft.maxChildren !== '') out.maxChildren = Number(draft.maxChildren)
      void onSave(out)
    }

    const firstEnabledIndex = (items, isDisabled) => items.findIndex((item) => !isDisabled(item))
    const lastEnabledIndex = (items, isDisabled) => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (!isDisabled(items[i])) return i
      }
      return -1
    }
    const moveEnabledIndex = (items, currentIndex, step, isDisabled) => {
      const len = items.length
      if (!len) return -1
      let idx = currentIndex
      for (let tries = 0; tries < len; tries += 1) {
        idx = idx < 0 ? (step > 0 ? 0 : len - 1) : (idx + step + len) % len
        if (!isDisabled(items[idx])) return idx
      }
      return -1
    }
    const resolveActiveIndex = (items, isSelected, isDisabled) => {
      if (activeIndex >= 0 && activeIndex < items.length && !isDisabled(items[activeIndex])) return activeIndex
      const selectedIdx = items.findIndex((item) => !isDisabled(item) && isSelected(item))
      if (selectedIdx >= 0) return selectedIdx
      return firstEnabledIndex(items, isDisabled)
    }
    const handlePopoverKeyDown = (event, items, currentActive, isDisabled, onPick) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault?.()
        setActiveIndex(moveEnabledIndex(items, currentActive, 1, isDisabled))
      } else if (event.key === 'ArrowUp') {
        event.preventDefault?.()
        setActiveIndex(moveEnabledIndex(items, currentActive, -1, isDisabled))
      } else if (event.key === 'Home') {
        event.preventDefault?.()
        setActiveIndex(firstEnabledIndex(items, isDisabled))
      } else if (event.key === 'End') {
        event.preventDefault?.()
        setActiveIndex(lastEnabledIndex(items, isDisabled))
      } else if (event.key === 'Enter') {
        event.preventDefault?.()
        if (currentActive >= 0 && currentActive < items.length && !isDisabled(items[currentActive])) {
          onPick(items[currentActive])
          closePopover({ restoreFocus: true })
        }
      } else if (event.key === 'Escape') {
        event.preventDefault?.()
        event.stopPropagation?.()
        closePopover({ restoreFocus: true })
      }
    }

    const openPopoverKind = (name) => {
      if (busy) return
      setActiveIndex(-1)
      setOpenPopover(name)
    }
    const togglePopover = (name) => {
      if (busy) return
      if (openPopover === name) {
        closePopover({ restoreFocus: false })
      } else {
        openPopoverKind(name)
      }
    }
    const handleTriggerKeyDown = (event, name) => {
      if (busy) return
      if (!openPopover && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault?.()
        openPopoverKind(name)
      }
    }

    const warn = []
    if (!isBot) {
      if (modelError) warn.push(String(modelError))
      if (missingProfile) warn.push(kodeT('绑定的 Agent 已移除，请重新选择。'))
      if (missingModel) warn.push(kodeT('此 Agent 已不提供所选模型。'))
      if (missingEffort) warn.push(kodeT('当前推理强度不可用。'))
      if (missingConfig) warn.push(kodeT('当前模型参数不可用。'))
    }

    const selectedProfile = list.find(p => p.id === draft.profileId) || null
    const selectedProfileName = selectedProfile?.name || draft.profileId || kodeT('未指定 CLI')
    const previewProfile = delegationRoleAvatarProfile(draft.profileId, draft.model, list, avatarRules?.rules, avatarLibrary?.avatars)
    const selectedBotName = selectedBot?.name || role.botName || draft.botId || kodeT('未选择伙伴')
    const selectedBotAgent = selectedBot ? delegationBotAgentName(selectedBot, list) : ''
    const selectedBotModel = selectedBot ? delegationBotModelName(selectedBot, list) : ''
    const selectedBotHealth = selectedBot ? botRecordHealth(selectedBot) : (draft.botId ? 'archived' : null)
    const selectedBotTags = selectedBot ? delegationBotSummaryTags(selectedBot) : []
    const modeLabel = draft.botSessionMode === 'main' ? kodeT('发到伙伴主会话') : kodeT('开新子会话')

    const previewSubtitle = isBot
      ? (botUnavailable
        ? kodeT('伙伴：{name}（不可用） · ERR_BOT_UNAVAILABLE', { name: selectedBotName })
        : selectedBot
          ? kodeT('伙伴：{name} · 跟随 {runtime} · {mode}', {
            name: selectedBot.name,
            runtime: [selectedBotAgent, selectedBotModel].filter(Boolean).join(' / ') || kodeT('默认模型'),
            mode: modeLabel,
          })
          : kodeT('请选择目标伙伴'))
      : [
        selectedProfileName,
        draft.model || kodeT('跟随 Agent 默认'),
        draft.reasoningEffort || '',
        fastCap && Boolean(draft.fast ?? fastCap.defaultEnabled) ? 'Fast' : '',
      ].filter(Boolean).join(' · ')

    const selectableBots = bots.filter(b => b && !isBotRecordUnavailable(b))
    const botQuery = botSearch.trim().toLowerCase()
    const filteredBots = selectableBots.filter(b => {
      if (!botQuery) return true
      const agentName = delegationBotAgentName(b, list)
      const modelName = delegationBotModelName(b, list)
      return `${b.name || ''} ${b.id || ''} ${agentName} ${modelName}`.toLowerCase().includes(botQuery)
    })

    const modelItems = [
      { id: '', displayName: kodeT('跟随 Agent 默认'), description: kodeT('自动使用所选 Agent 的默认模型'), ctx: 'Auto', fast: false, isDefault: true },
      ...models.map(m => ({
        id: m.id,
        displayName: m.displayName || m.name || m.id,
        description: m.description || (m.displayName && m.displayName !== m.id ? m.id : ''),
        ctx: formatDelegationContextWindow(m),
        fast: Boolean(m.fastCapability),
        reasoning: Boolean(m.reasoningEfforts?.length),
        raw: m,
      })),
    ]
    if (draft.model && !modelItems.some(m => m.id === draft.model)) {
      modelItems.push({ id: draft.model, displayName: kodeT('{value}（不可用）', { value: draft.model }), description: '', ctx: '', fast: false, unavailable: true })
    }
    const modelQuery = modelSearch.trim().toLowerCase()
    const filteredModels = modelItems.filter(m => {
      if (!modelQuery) return true
      return `${m.id} ${m.displayName} ${m.description} ${m.ctx} ${m.fast ? 'fast' : ''}`.toLowerCase().includes(modelQuery)
    })
    const activeModelItem = modelItems.find(m => m.id === draft.model) || modelItems[0]

    const effortItems = [
      { id: '', label: kodeT('默认') },
      ...efforts.map(e => ({ id: e.id, label: e.name || e.label || e.id })),
    ]
    if (draft.reasoningEffort && !effortItems.some(e => e.id === draft.reasoningEffort)) {
      effortItems.push({ id: draft.reasoningEffort, label: kodeT('{value}（不可用）', { value: draft.reasoningEffort }), unavailable: true })
    }
    const effortSupported = Boolean(draft.model && (efforts.length > 0 || draft.reasoningEffort))
    const fastEnabled = Boolean(fastCap && (draft.fast ?? fastCap.defaultEnabled))

    const govSummaryParts = []
    if (draft.permissionCeiling) govSummaryParts.push(draft.permissionCeiling)
    if (draft.readOnly === 'true') govSummaryParts.push(kodeT('只读'))
    if (draft.maxDepth !== '') govSummaryParts.push(`maxDepth=${draft.maxDepth}`)
    if (!isMainBotMode && draft.maxChildren !== '') govSummaryParts.push(`maxChildren=${draft.maxChildren}`)
    const govSummaryText = govSummaryParts.length ? govSummaryParts.join(' · ') : kodeT('默认继承')

    const isBotOptionDisabled = (botItem) => Boolean(currentBotId && botItem.id === currentBotId)
    const botActiveIndex = openPopover === 'bot'
      ? resolveActiveIndex(filteredBots, (b) => b.id === draft.botId, isBotOptionDisabled)
      : -1
    const botActiveOptionId = botActiveIndex >= 0 ? `${popoverPrefix}-bot-opt-${botActiveIndex}` : undefined

    const agentActiveIndex = openPopover === 'agent'
      ? resolveActiveIndex(list, (p) => p.id === draft.profileId, () => false)
      : -1
    const agentActiveOptionId = agentActiveIndex >= 0 ? `${popoverPrefix}-agent-opt-${agentActiveIndex}` : undefined

    const modelActiveIndex = openPopover === 'model'
      ? resolveActiveIndex(filteredModels, (m) => m.id === draft.model, () => false)
      : -1
    const modelActiveOptionId = modelActiveIndex >= 0 ? `${popoverPrefix}-model-opt-${modelActiveIndex}` : undefined
    const popoverFlipClass = popoverPlacement.placement === 'top' ? ' is-flipped' : ''
    const popoverListStyle = { maxHeight: `${popoverPlacement.listMaxHeight}px` }

    const switchTargetKind = (nextKind) => {
      if (busy || draft.targetKind === nextKind) return
      setOpenPopover(null)
      set({
        targetKind: nextKind,
        ...(nextKind === 'agent' && !draft.profileId && list[0]?.id ? { profileId: list[0].id } : {}),
      })
    }

    const hasDshInput = typeof Input !== 'undefined' && Boolean(Input)
    const inputFieldClass = hasDshInput ? 'kode-del-field' : 'kode-field kode-del-field'
    const fieldClass = 'kode-del-field'

    return h('div', {
      className: 'kode-agent-editor kode-del-editor',
      'data-target-kind': draft.targetKind,
      'data-popover-open': openPopover || undefined,
    },
      h('form', { className: 'kode-config-form', onSubmit: submit },
        // 1. Top Preview
        h('div', { className: 'kode-delegation-editor-preview' },
          isBot
            ? renderDelegationBotAvatar({
              bot: selectedBot,
              fallbackName: selectedBotName,
              size: 32,
              statusDot: selectedBotHealth,
              muted: botUnavailable,
            })
            : (typeof AgentAvatar !== 'undefined' && AgentAvatar
              ? h('span', { className: 'kode-delegation-avatar', 'aria-hidden': true },
                h(AgentAvatar, { profile: previewProfile, host: 'local', size: 32 }))
              : renderDelegationAgentAvatar({ profile: previewProfile, fallbackId: draft.profileId, size: 32 })),
          h('div', { className: 'kode-delegation-editor-preview-copy' },
            h('strong', null, draft.name.trim() || kodeT('未命名职责')),
            h('span', { className: 'kode-config-note' }, previewSubtitle)),
          renderDelegationTag({
            tone: isBot ? (botUnavailable || botSelfLoop ? 'error' : 'bot') : 'kind',
          }, isBot ? (botUnavailable ? kodeT('需重选') : kodeT('伙伴模式')) : kodeT('模型直跑'))),

        // 2. Role Name
        h('label', { className: inputFieldClass },
          h('span', { className: 'kode-del-field-label' },
            h('span', null, '职责名称'),
            !isNew && role.id ? renderDelegationTag({ tone: 'version' }, `id: ${role.id}`) : null),
          renderDelegationInput({
            type: 'text', autoFocus: true, value: draft.name, maxLength: 80, required: true, disabled: busy,
            'aria-label': '职责名称',
            onChange: (e) => set({ name: e.target.value }),
          })),

        // 3. Role Description
        h('label', { className: typeof KodeTextarea === 'function' ? fieldClass : 'kode-field kode-del-field' },
          h('span', { className: 'kode-del-field-label' },
            h('span', null, '职责描述（模型匹配触发依据）')),
          renderDelegationTextarea({
            value: draft.description, maxLength: 1000, rows: 2, required: true, disabled: busy,
            'aria-label': '职责描述',
            onChange: (e) => set({ description: e.target.value }),
          })),

        // 4. Target Kind Segmented Switch ([ Agent / 模型 | 伙伴 ])
        h('div', { className: fieldClass },
          h('span', { className: 'kode-del-field-label' },
            h('span', null, '执行目标'),
            h('span', { className: 'kode-config-note' }, '切换底层 Agent / 模型直跑，或交给伙伴承接')),
          typeof KodeSegmentedChoice === 'function'
            ? h(KodeSegmentedChoice, {
              id: `${popoverPrefix}-target-kind`,
              label: '执行目标类型',
              size: 'md',
              className: `kode-del-segmented-full${isBot ? ' is-bot' : ' is-agent'}`,
              value: draft.targetKind,
              disabled: busy,
              options: [
                {
                  value: 'agent',
                  label: 'Agent / 模型',
                  icon: typeof IconSettingsOutlineRegular !== 'undefined' ? IconSettingsOutlineRegular : undefined,
                },
                {
                  value: 'bot',
                  label: '伙伴',
                  icon: typeof IconSparkleRegular !== 'undefined' ? IconSparkleRegular : undefined,
                },
              ],
              onChange: switchTargetKind,
            })
            : h('div', { className: 'kode-segmented kode-del-segmented-full', role: 'radiogroup', 'aria-label': '执行目标类型' },
              h('button', {
                type: 'button', role: 'radio', 'data-kind': 'agent',
                'aria-checked': !isBot, 'aria-selected': !isBot, disabled: busy,
                onClick: () => switchTargetKind('agent'),
              }, h('span', { 'aria-hidden': true }, '⚙'), h('span', null, 'Agent / 模型')),
              h('button', {
                type: 'button', role: 'radio', 'data-kind': 'bot',
                'aria-checked': isBot, 'aria-selected': isBot, disabled: busy,
                onClick: () => switchTargetKind('bot'),
              }, h('span', { 'aria-hidden': true }, '✦'), h('span', null, '伙伴')))),

        // 5. Mutually Exclusive Config Area
        isBot
          ? h('div', { className: 'kode-del-panel kode-del-panel-bot', 'data-panel': 'bot' },
            (botUnavailable || botSelfLoop) && (typeof KodeBanner === 'function'
              ? h(KodeBanner, {
                tone: 'danger',
                role: 'alert',
                className: 'kode-del-banner',
                title: botSelfLoop ? '不能委派给当前伙伴自身' : '目标伙伴已删除或停用',
                description: botSelfLoop
                  ? kodeT('当前正在编辑伙伴「{name}」，禁止自环委派（ERR_SELF_DELEGATION）。请重新选择其他伙伴或改用 Agent / 模型。', { name: selectedBotName })
                  : kodeT('原绑定伙伴「{name} ({id})」已删除、归档或停用，派发将返回 ERR_BOT_UNAVAILABLE，无静默降级。请重新选择伙伴或改用 Agent / 模型。', { name: selectedBotName, id: draft.botId }),
                action: h('div', { className: 'kode-del-callout-actions' },
                  h(Button, {
                    size: 'sm', variant: 'primary', type: 'button', disabled: busy,
                    onClick: () => { setBotSearch(''); setOpenPopover('bot') },
                  }, '重选伙伴'),
                  h(Button, {
                    size: 'sm', variant: 'outline', type: 'button', disabled: busy,
                    onClick: () => switchTargetKind('agent'),
                  }, '改用 Agent / 模型')),
              })
              : h('div', { className: 'kode-del-callout is-error', role: 'alert' },
                h('div', { className: 'kode-del-callout-body' },
                  h('strong', null, botSelfLoop ? '不能委派给当前伙伴自身' : '目标伙伴已删除或停用'),
                  h('p', { className: 'kode-config-note' }, botSelfLoop
                    ? kodeT('当前正在编辑伙伴「{name}」，禁止自环委派（ERR_SELF_DELEGATION）。请重新选择其他伙伴或改用 Agent / 模型。', { name: selectedBotName })
                    : kodeT('原绑定伙伴「{name} ({id})」已删除、归档或停用，派发将返回 ERR_BOT_UNAVAILABLE，无静默降级。请重新选择伙伴或改用 Agent / 模型。', { name: selectedBotName, id: draft.botId })),
                  h('div', { className: 'kode-del-callout-actions' },
                    h(Button, {
                      size: 'sm', variant: 'primary', type: 'button', disabled: busy,
                      onClick: () => { setBotSearch(''); setOpenPopover('bot') },
                    }, '重选伙伴'),
                    h(Button, {
                      size: 'sm', variant: 'outline', type: 'button', disabled: busy,
                      onClick: () => switchTargetKind('agent'),
                    }, '改用 Agent / 模型'))))),

            // Floating Searchable Bot Picker (0px push)
            h('div', { className: fieldClass },
              h('span', { className: 'kode-del-field-label' },
                h('span', null, '选择伙伴'),
                h('span', { className: 'kode-config-note' }, '悬浮浮层展开，不推挤下方版面')),
              h('div', {
                className: 'kode-del-popover-anchor',
                ref: botAnchorRef,
                'data-popover-root': 'bot',
                'data-popover-open': openPopover === 'bot' ? 'true' : undefined,
              },
                h('button', {
                  type: 'button',
                  ref: botTriggerRef,
                  className: `kode-del-select-trigger is-bot${botUnavailable || botSelfLoop ? ' is-error' : ''}`,
                  disabled: busy,
                  'aria-label': '选择伙伴',
                  'aria-haspopup': 'listbox',
                  'aria-controls': botListboxId,
                  'aria-expanded': openPopover === 'bot',
                  onClick: () => togglePopover('bot'),
                  onKeyDown: (e) => handleTriggerKeyDown(e, 'bot'),
                },
                  h('span', { className: 'kode-del-select-trigger-left' },
                    selectedBot
                      ? h(React.Fragment, null,
                        renderDelegationBotAvatar({ bot: selectedBot, size: 24, statusDot: selectedBotHealth }),
                        h('span', { className: 'kode-del-select-trigger-copy' },
                          h('strong', null, selectedBot.name),
                          h('span', null, [selectedBotAgent, selectedBotModel || kodeT('默认模型')].filter(Boolean).join(' · '))))
                      : (draft.botId
                        ? h(React.Fragment, null,
                          renderDelegationBotAvatar({ fallbackName: selectedBotName, size: 24, statusDot: 'archived', muted: true }),
                          h('span', { className: 'kode-del-select-trigger-copy' },
                            h('strong', null, selectedBotName),
                            h('span', null, kodeT('不可用 · ERR_BOT_UNAVAILABLE'))))
                        : h('span', { className: 'kode-del-select-trigger-copy is-placeholder' },
                          h('span', null, '请选择伙伴…')))),
                  renderDelegationCaret()),

                openPopover === 'bot' && h('div', {
                  className: `kode-del-floating-popover is-open${popoverFlipClass}`,
                  'data-popover-panel': 'bot',
                  'data-placement': popoverPlacement.placement,
                  onClick: (e) => e.stopPropagation(),
                },
                  h('div', { className: 'kode-del-popover-search' },
                    renderDelegationSearchInput({
                      inputRef: botSearchRef,
                      value: botSearch,
                      placeholder: '搜索伙伴名称或默认模型…',
                      label: '搜索伙伴',
                      'aria-controls': botListboxId,
                      'aria-activedescendant': botActiveOptionId,
                      onChange: (next) => { setBotSearch(next); setActiveIndex(-1) },
                      onClear: () => { setBotSearch(''); setActiveIndex(-1); botSearchRef.current?.focus?.() },
                      onKeyDown: (e) => handlePopoverKeyDown(
                        e,
                        filteredBots,
                        botActiveIndex,
                        isBotOptionDisabled,
                        (botItem) => set({ botId: botItem.id }),
                      ),
                    })),
                  h('div', {
                    id: botListboxId,
                    className: 'kode-del-popover-list',
                    role: 'listbox',
                    'aria-label': '选择目标伙伴',
                    'aria-activedescendant': botActiveOptionId,
                    style: popoverListStyle,
                  },
                    filteredBots.length
                      ? filteredBots.map((botItem, idx) => {
                        const blockedSelf = isBotOptionDisabled(botItem)
                        const selected = !blockedSelf && botItem.id === draft.botId
                        const isActive = idx === botActiveIndex
                        const health = blockedSelf ? 'self' : botRecordHealth(botItem)
                        const agName = delegationBotAgentName(botItem, list)
                        const modName = delegationBotModelName(botItem, list)
                        return h('button', {
                          key: botItem.id,
                          id: `${popoverPrefix}-bot-opt-${idx}`,
                          type: 'button',
                          role: 'option',
                          className: `kode-del-popover-option is-bot${isActive ? ' is-active' : ''}`,
                          'data-bot-id': botItem.id,
                          'data-active': isActive ? 'true' : 'false',
                          'aria-selected': selected,
                          disabled: blockedSelf,
                          title: blockedSelf ? kodeT('不能委派给当前伙伴自身（防自环）') : undefined,
                          onMouseEnter: () => { if (!blockedSelf) setActiveIndex(idx) },
                          onClick: () => {
                            if (blockedSelf) return
                            set({ botId: botItem.id })
                            closePopover({ restoreFocus: true })
                          },
                        },
                          h('span', { className: 'kode-del-popover-option-left' },
                            renderDelegationBotAvatar({ bot: botItem, size: 28, statusDot: health }),
                            h('span', { className: 'kode-del-popover-option-copy' },
                              h('span', { className: 'kode-del-popover-option-name' }, botItem.name || botItem.id),
                              h('span', { className: 'kode-del-popover-option-sub' }, [agName, modName || kodeT('默认模型')].filter(Boolean).join(' · ')))),
                          h('span', { className: 'kode-del-popover-option-right' },
                            blockedSelf
                              ? renderDelegationTag({ tone: 'warning' }, '当前伙伴 · 防自环')
                              : (health === 'quota'
                                ? renderDelegationTag({ tone: 'warning' }, '配额受限')
                                : renderDelegationTag({ tone: 'success' }, '在线')),
                            selected ? renderDelegationCheck() : null))
                      })
                      : renderDelegationEmptyState({
                        title: selectableBots.length ? '未找到匹配的伙伴' : '暂无可选伙伴',
                        className: 'kode-del-popover-empty',
                        fallbackTag: 'div',
                        fallbackClass: 'kode-del-popover-empty',
                      }))))),

            // 1-line Lightweight Summary Strip for Selected Partner
            selectedBot && !botUnavailable && h('div', { className: 'kode-del-summary-strip' },
              h('span', null,
                kodeT('当前跟随：'),
                h('strong', null, [selectedBotAgent, selectedBotModel || kodeT('默认模型')].filter(Boolean).join(' / ') || kodeT('伙伴默认配置'))),
              h('span', { className: 'kode-del-summary-tags' },
                selectedBotHealth === 'quota' ? renderDelegationTag({ tone: 'warning' }, '配额受限') : null,
                ...selectedBotTags.map(tag => renderDelegationTag({ key: tag, tone: 'neutral' }, tag)))),

            // Delivery Strategy Dual Cards (child vs main)
            h('div', { className: fieldClass },
              h('span', { className: 'kode-del-field-label' },
                h('span', null, '会话投递策略'),
                renderDelegationTag({ tone: 'version' }, 'botSessionMode')),
              h('div', { className: 'kode-del-mode-grid', role: 'radiogroup', 'aria-label': '会话投递策略' },
                h('button', {
                  type: 'button', role: 'radio', className: 'kode-del-mode-card',
                  'data-mode': 'child',
                  'aria-checked': draft.botSessionMode === 'child',
                  disabled: busy,
                  onClick: () => set({ botSessionMode: 'child' }),
                },
                  h('div', { className: 'kode-del-mode-card-head' },
                    h('span', null, '开新子会话'),
                    renderDelegationTag({ tone: 'success' }, '推荐 · 上下文隔离')),
                  h('p', null, '继承伙伴人设、项目与 Skills，但开启独立子会话执行，不污染伙伴主对话流。')),
                h('button', {
                  type: 'button', role: 'radio', className: 'kode-del-mode-card',
                  'data-mode': 'main',
                  'aria-checked': draft.botSessionMode === 'main',
                  disabled: busy,
                  onClick: () => set({ botSessionMode: 'main' }),
                },
                  h('div', { className: 'kode-del-mode-card-head' },
                    h('span', null, '发到伙伴主会话'),
                    renderDelegationTag({ tone: 'bot' }, '共享长期记忆')),
                  h('p', null, '直接投递至伙伴主会话，延续长期记忆与既有上下文；主会话忙碌时自动排队。')))))

          // Upgraded Agent / Model Tab (matching floating popovers + compact tuning row)
          : h('div', { className: 'kode-del-panel kode-del-panel-agent', 'data-panel': 'agent' },
            h('div', { className: 'kode-del-field-grid-2' },
              // Floating Agent Picker
              h('div', { className: fieldClass },
                h('span', { className: 'kode-del-field-label' },
                  h('span', null, 'Agent'),
                  renderDelegationTag({ tone: missingProfile ? 'error' : 'success' }, missingProfile ? '不可用' : '已就绪')),
                h('div', {
                  className: 'kode-del-popover-anchor',
                  ref: agentAnchorRef,
                  'data-popover-root': 'agent',
                  'data-popover-open': openPopover === 'agent' ? 'true' : undefined,
                },
                  h('button', {
                    type: 'button',
                    ref: agentTriggerRef,
                    className: `kode-del-select-trigger${missingProfile ? ' is-error' : ''}`,
                    disabled: busy,
                    'aria-label': 'Agent',
                    'aria-haspopup': 'listbox',
                    'aria-controls': agentListboxId,
                    'aria-expanded': openPopover === 'agent',
                    onClick: () => togglePopover('agent'),
                    onKeyDown: (e) => handleTriggerKeyDown(e, 'agent'),
                  },
                    h('span', { className: 'kode-del-select-trigger-left' },
                      renderDelegationAgentAvatar({
                        profile: previewProfile,
                        fallbackId: draft.profileId,
                        size: 24,
                        statusDot: missingProfile ? 'archived' : 'online',
                      }),
                      h('span', { className: 'kode-del-select-trigger-copy' },
                        h('strong', null, selectedProfileName),
                        draft.profileId ? h('span', null, draft.profileId) : null)),
                    renderDelegationCaret()),

                  openPopover === 'agent' && h('div', {
                    className: `kode-del-floating-popover is-open${popoverFlipClass}`,
                    'data-popover-panel': 'agent',
                    'data-placement': popoverPlacement.placement,
                    onClick: (e) => e.stopPropagation(),
                  },
                    h('div', {
                      id: agentListboxId,
                      ref: agentListRef,
                      tabIndex: -1,
                      className: 'kode-del-popover-list',
                      role: 'listbox',
                      'aria-label': '选择 Agent',
                      'aria-activedescendant': agentActiveOptionId,
                      style: popoverListStyle,
                      onKeyDown: (e) => handlePopoverKeyDown(
                        e,
                        list,
                        agentActiveIndex,
                        () => false,
                        (profileItem) => {
                          set({ profileId: profileItem.id, model: '', reasoningEffort: '', fast: undefined, modelConfig: {} })
                          setModelSearch('')
                        },
                      ),
                    },
                      list.length
                        ? list.map((profileItem, idx) => {
                          const selected = profileItem.id === draft.profileId
                          const isActive = idx === agentActiveIndex
                          const itemProfile = delegationRoleAvatarProfile(profileItem.id, '', list, avatarRules?.rules, avatarLibrary?.avatars)
                          return h('button', {
                            key: profileItem.id,
                            id: `${popoverPrefix}-agent-opt-${idx}`,
                            type: 'button',
                            role: 'option',
                            className: `kode-del-popover-option${isActive ? ' is-active' : ''}`,
                            'data-agent-id': profileItem.id,
                            'data-active': isActive ? 'true' : 'false',
                            'aria-selected': selected,
                            onMouseEnter: () => setActiveIndex(idx),
                            onClick: () => {
                              set({ profileId: profileItem.id, model: '', reasoningEffort: '', fast: undefined, modelConfig: {} })
                              setModelSearch('')
                              closePopover({ restoreFocus: true })
                            },
                          },
                            h('span', { className: 'kode-del-popover-option-left' },
                              renderDelegationAgentAvatar({ profile: itemProfile, fallbackId: profileItem.id, size: 28, statusDot: 'online' }),
                              h('span', { className: 'kode-del-popover-option-copy' },
                                h('span', { className: 'kode-del-popover-option-name' }, profileItem.name || profileItem.id),
                                h('span', { className: 'kode-del-popover-option-sub' }, profileItem.description || profileItem.id))),
                            h('span', { className: 'kode-del-popover-option-right' },
                              renderDelegationTag({ tone: 'success' }, '就绪'),
                              selected ? renderDelegationCheck() : null))
                        })
                        : renderDelegationEmptyState({
                          title: '暂无可用 Agent',
                          className: 'kode-del-popover-empty',
                          fallbackTag: 'div',
                          fallbackClass: 'kode-del-popover-empty',
                        }))))),

              // Floating Searchable Model Picker
              h('div', { className: fieldClass },
                h('span', { className: 'kode-del-field-label' },
                  h('span', null, '模型'),
                  h('span', { className: 'kode-config-note' }, loading ? '加载模型中…' : '支持搜索过滤')),
                h('div', {
                  className: 'kode-del-popover-anchor',
                  ref: modelAnchorRef,
                  'data-popover-root': 'model',
                  'data-popover-open': openPopover === 'model' ? 'true' : undefined,
                },
                  h('button', {
                    type: 'button',
                    ref: modelTriggerRef,
                    className: `kode-del-select-trigger${missingModel ? ' is-error' : ''}`,
                    disabled: busy || loading,
                    'aria-label': '模型',
                    'aria-haspopup': 'listbox',
                    'aria-controls': modelListboxId,
                    'aria-expanded': openPopover === 'model',
                    onClick: () => togglePopover('model'),
                    onKeyDown: (e) => handleTriggerKeyDown(e, 'model'),
                  },
                    h('span', { className: 'kode-del-select-trigger-left' },
                      h('span', { className: 'kode-del-select-trigger-copy' },
                        h('strong', null, activeModelItem.displayName),
                        activeModelItem.ctx ? h('span', null, activeModelItem.ctx) : null)),
                    renderDelegationCaret()),

                  openPopover === 'model' && h('div', {
                    className: `kode-del-floating-popover is-open is-model${popoverFlipClass}`,
                    'data-popover-panel': 'model',
                    'data-placement': popoverPlacement.placement,
                    onClick: (e) => e.stopPropagation(),
                  },
                    h('div', { className: 'kode-del-popover-search' },
                      renderDelegationSearchInput({
                        inputRef: modelSearchRef,
                        value: modelSearch,
                        placeholder: '搜索模型名称或能力标签…',
                        label: '搜索模型',
                        'aria-controls': modelListboxId,
                        'aria-activedescendant': modelActiveOptionId,
                        onChange: (next) => { setModelSearch(next); setActiveIndex(-1) },
                        onClear: () => { setModelSearch(''); setActiveIndex(-1); modelSearchRef.current?.focus?.() },
                        onKeyDown: (e) => handlePopoverKeyDown(
                          e,
                          filteredModels,
                          modelActiveIndex,
                          () => false,
                          (m) => set({ model: m.id, reasoningEffort: '', fast: undefined, modelConfig: {} }),
                        ),
                      })),
                    h('div', {
                      id: modelListboxId,
                      className: 'kode-del-popover-list',
                      role: 'listbox',
                      'aria-label': '选择模型',
                      'aria-activedescendant': modelActiveOptionId,
                      style: popoverListStyle,
                    },
                      filteredModels.length
                        ? filteredModels.map((m, idx) => {
                          const selected = m.id === draft.model
                          const isActive = idx === modelActiveIndex
                          return h('button', {
                            key: m.id || '__default__',
                            id: `${popoverPrefix}-model-opt-${idx}`,
                            type: 'button',
                            role: 'option',
                            className: `kode-del-popover-option${isActive ? ' is-active' : ''}`,
                            'data-model-id': m.id,
                            'data-active': isActive ? 'true' : 'false',
                            'aria-selected': selected,
                            onMouseEnter: () => setActiveIndex(idx),
                            onClick: () => {
                              set({ model: m.id, reasoningEffort: '', fast: undefined, modelConfig: {} })
                              closePopover({ restoreFocus: true })
                            },
                          },
                            h('span', { className: 'kode-del-popover-option-left' },
                              h('span', { className: 'kode-del-popover-option-copy' },
                                h('span', { className: 'kode-del-popover-option-name' },
                                  h('span', null, m.displayName),
                                  m.ctx ? renderDelegationTag({ tone: 'version' }, m.ctx) : null),
                                m.description ? h('span', { className: 'kode-del-popover-option-sub' }, m.description) : null)),
                            h('span', { className: 'kode-del-popover-option-right' },
                              m.fast ? renderDelegationTag({ tone: 'info' }, 'Fast') : null,
                              selected ? renderDelegationCheck() : null))
                        })
                        : renderDelegationEmptyState({
                          title: '未找到匹配的模型',
                          className: 'kode-del-popover-empty',
                          fallbackTag: 'div',
                          fallbackClass: 'kode-del-popover-empty',
                        })))))),

            // 1-line Summary Strip for Agent / Model
            h('div', { className: 'kode-del-summary-strip' },
              h('span', null,
                kodeT('已选：'),
                h('strong', null, `${selectedProfileName} / ${activeModelItem.displayName}`)),
              h('span', { className: 'kode-del-summary-tags' },
                activeModelItem.ctx && activeModelItem.ctx !== 'Auto' ? renderDelegationTag({ tone: 'neutral' }, kodeT('{ctx} 上下文', { ctx: activeModelItem.ctx })) : null,
                efforts.length > 0 ? renderDelegationTag({ tone: 'neutral' }, '支持推理强度') : null,
                fastCap ? renderDelegationTag({ tone: 'info' }, '支持 Fast') : null)),

            // Modern Tuning Row: Reasoning Effort Segmented + Fast Switch Card
            h('div', { className: 'kode-del-tuning-grid' },
              h('div', { className: 'kode-del-tuning-card', 'data-supported': String(effortSupported) },
                h('div', { className: 'kode-del-tuning-card-head' },
                  h('span', null, '推理强度'),
                  renderDelegationTag({ tone: effortSupported ? 'version' : 'kind' }, effortSupported ? (draft.reasoningEffort || '默认') : '模型默认')),
                typeof KodeSegmentedChoice === 'function'
                  ? h(KodeSegmentedChoice, {
                    id: `${popoverPrefix}-effort`,
                    label: '推理强度',
                    size: 'sm',
                    className: 'kode-del-effort-seg',
                    value: draft.reasoningEffort,
                    disabled: busy || !effortSupported,
                    options: effortItems.map(item => ({ value: item.id, label: item.label })),
                    onChange: (reasoningEffort) => set({ reasoningEffort }),
                  })
                  : h('div', {
                    className: 'kode-segmented kode-del-effort-seg',
                    role: 'radiogroup',
                    'aria-label': '推理强度',
                    style: { '--kode-del-effort-cols': Math.max(1, effortItems.length) },
                  },
                    effortItems.map(item => h('button', {
                      key: item.id || '__default__',
                      type: 'button',
                      role: 'radio',
                      'data-effort': item.id,
                      'aria-checked': draft.reasoningEffort === item.id,
                      'aria-selected': draft.reasoningEffort === item.id,
                      disabled: busy || !effortSupported,
                      onClick: () => set({ reasoningEffort: item.id }),
                    }, item.label)))),

              h('div', { className: 'kode-del-tuning-card', 'data-supported': String(Boolean(fastCap)) },
                h('div', { className: 'kode-del-tuning-card-head' },
                  h('span', null, '快速档位（Fast）'),
                  renderDelegationTag({ tone: fastEnabled ? 'info' : 'kind' }, fastCap ? (fastEnabled ? '已开启' : '关闭') : '不支持')),
                h('div', { className: 'kode-del-fast-row' },
                  h('span', { className: 'kode-config-note' }, '低延迟执行档位（支持的模型生效）'),
                  typeof FastSwitch !== 'undefined' && FastSwitch
                    ? h(FastSwitch, { checked: fastEnabled, disabled: busy || !fastCap, onChange: (fast) => set({ fast }) })
                    : h(Switch, {
                      label: 'Fast',
                      checked: Boolean(fastEnabled),
                      disabled: busy || !fastCap,
                      onChange: (fast) => set({ fast }),
                    })))),

            // Extra Model Config Options (e.g. Cursor context window)
            configOptions.length > 0 && h('div', { className: 'kode-del-field-grid-2' },
              ...configOptions.map((parameter) => {
                const currentValue = draftConfig[parameter.id] ?? parameter.defaultValue ?? ''
                const parameterOptions = keep((parameter.options || []).map((opt) => ({ value: opt.value, label: opt.name ?? opt.value })), draftConfig[parameter.id], kodeT('{value}（不可用）', { value: draftConfig[parameter.id] }))
                return h(SelectField, {
                  key: parameter.id,
                  label: parameter.name ?? parameter.id,
                  value: currentValue,
                  disabled: busy || (parameter.options?.length ?? 0) < 2,
                  options: parameterOptions,
                  onChange: (value) => set({ modelConfig: Object.assign({}, draftConfig, { [parameter.id]: value }) }),
                })
              })),

            warn.length > 0 && (typeof KodeBanner === 'function'
              ? h(KodeBanner, {
                tone: 'warning',
                role: 'alert',
                className: 'kode-del-banner',
                description: warn.join(' '),
                action: modelError
                  ? h(Button, { variant: 'outline', size: 'sm', type: 'button', disabled: busy || loading, onClick: () => store.load(true) }, '重试')
                  : undefined,
              })
              : h('div', { className: 'kode-del-callout is-warn', role: 'alert' },
                h('div', { className: 'kode-del-callout-body' },
                  h('span', null, warn.join(' ')),
                  modelError ? h('div', { className: 'kode-del-callout-actions' },
                    h(Button, { variant: 'outline', size: 'sm', type: 'button', disabled: busy || loading, onClick: () => store.load(true) }, '重试')) : null)))),

        // 6. Shared Bottom Collapsible Governance Bar (Optional)
        h('details', { className: 'kode-del-gov-details' },
          h('summary', null,
            h('span', { className: 'kode-del-gov-summary-title' },
              typeof IconChevronRightOutlineRegular !== 'undefined' && IconChevronRightOutlineRegular
                ? h(IconChevronRightOutlineRegular, { size: 14, className: 'kode-del-gov-chevron', 'aria-hidden': true })
                : null,
              h('span', null, '权限与嵌套上限（高级治理 · 可选）')),
            renderDelegationTag({ tone: govSummaryParts.length ? 'version' : 'kind' }, govSummaryText)),
          h('div', { className: 'kode-del-field-grid-4' },
            h(KodeSelect, {
              className: 'kode-del-field',
              label: '权限上限',
              value: draft.permissionCeiling,
              disabled: busy,
              options: [
                { value: '', label: '继承较严值' },
                ...['plan', 'default', 'acceptEdits', 'bypassPermissions'].map(value => ({ value, label: value })),
              ],
              onChange: (permissionCeiling) => set({ permissionCeiling }),
            }),
            h(KodeSelect, {
              className: 'kode-del-field',
              label: '只读模式',
              value: draft.readOnly,
              disabled: busy,
              options: [
                { value: '', label: '未设置' },
                { value: 'true', label: '开启' },
                { value: 'false', label: '关闭' },
              ],
              onChange: (readOnly) => set({ readOnly }),
            }),
            h('label', { className: inputFieldClass },
              h('span', null, '最大嵌套深度'),
              renderDelegationInput({
                type: 'number', min: 1, max: 8, step: 1, value: draft.maxDepth, disabled: busy,
                'aria-label': '最大嵌套深度',
                onChange: (e) => set({ maxDepth: e.target.value }),
              })),
            h('label', { className: `${inputFieldClass}${isMainBotMode ? ' is-disabled' : ''}` },
              h('span', { className: 'kode-del-field-label' },
                h('span', null, '活跃子会话上限'),
                isMainBotMode ? renderDelegationTag({ tone: 'kind' }, '仅开新子会话（child）生效') : null),
              renderDelegationInput({
                type: 'number', min: 1, max: 64, step: 1,
                value: isMainBotMode ? '' : draft.maxChildren,
                placeholder: isMainBotMode ? kodeT('仅开新子会话（child）生效') : undefined,
                disabled: busy || isMainBotMode,
                'aria-label': '活跃子会话上限',
                onChange: (e) => set({ maxChildren: e.target.value }),
              }),
              isMainBotMode
                ? h('span', { className: 'kode-config-note' }, '发到伙伴主会话模式不创建子会话，保存时将忽略此上限。')
                : null))),

        // 7. Footer Actions
        h('div', { className: 'kode-settings-footer' },
          !isNew ? (confirm
            ? (typeof KodeInlineConfirm === 'function'
              ? h(KodeInlineConfirm, {
                label: draft.name.trim() ? kodeT('删除「{name}」？', { name: draft.name.trim() }) : '确认删除',
                confirmText: '确认删除',
                cancelText: '取消删除',
                danger: true,
                compact: true,
                busy,
                className: 'kode-del-delete-confirm',
                onConfirm: () => onRemove(role),
                onCancel: () => setConfirm(false),
              })
              : h(React.Fragment, null,
                h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => onRemove(role) }, '确认删除'),
                h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => setConfirm(false) }, '取消删除')))
            : h(Button, { variant: 'outline', className: 'kode-delete', type: 'button', disabled: busy, onClick: () => setConfirm(true) }, '删除')) : null,
          h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: onCancel }, '取消'),
          h(Button, { variant: 'primary', type: 'submit', disabled: !canSave }, '保存职责'))))
  }
  function DelegationRoleToggle({ label, checked, disabled, onChange }) {
    return h('div', { className: 'kode-package-toggle' },
      h(Switch, { label: label || '', checked: Boolean(checked), disabled: Boolean(disabled), onChange: next => onChange(next) }))
  }
  function DelegationTriggerSettings({ slots, embedded = false }) {
    const DELEGATION_AUTO_SCOPES = [
      { value: 'partners', label: '仅伙伴' },
      { value: 'explicit', label: '仅显式触发' },
      { value: 'all', label: '全部顶层会话' },
    ]
    const DELEGATION_AUTO_SCOPE_NOTES = {
      partners: '仅伙伴会话自动应用委派触发规则，普通会话默认直接对话；仍可随时手动委派。',
      explicit: '不自动注入委派触发规则，所有会话默认直接对话；仅在明确要求委派或伙伴独立开启时触发。',
      all: '所有顶层会话每轮都会自动应用委派触发规则（子会话除外）。',
    }
    const { data, busy, error, recoveryNeeded, update } = useIntegrationSettings('local')
    const prompt = data?.settings.delegation_trigger_prompt
    const defaultPrompt = data?.delegationTrigger?.defaultPrompt
    const rawAutoScope = data?.settings?.delegation_auto_scope
    const hasAutoScope = typeof rawAutoScope === 'string' && Object.hasOwn(DELEGATION_AUTO_SCOPE_NOTES, rawAutoScope)
    const autoScope = hasAutoScope ? rawAutoScope : 'partners'
    const scopeNote = DELEGATION_AUTO_SCOPE_NOTES[autoScope]
    const triggerNote = !hasAutoScope || autoScope === 'all'
      ? '决定何时按职责委派。保存后，新任务和运行中插入的用户指令都会使用新规则。'
      : autoScope === 'explicit'
        ? '当前全局已设为「仅显式触发」；下方规则仅由独立开启委派的伙伴继承，职责列表仍可用于手动委派。'
        : '决定伙伴会话何时按职责自动委派。普通会话默认直接对话，保存后立即生效。'
    const parts = [
      !data && !error && h(SkeletonRows, { label: '正在读取委派触发规则', control: 'button', note: true }),
      data && h('div', { className: 'kode-settings-card' },
        hasAutoScope && h('div', { className: 'kode-integration-row kode-bot-memory-row' },
          h('span', { className: 'kode-bot-row-copy' },
            h('strong', null, '自动委派范围'),
            h('span', { className: 'kode-config-note' }, scopeNote)),
          typeof KodeSegmentedChoice === 'function'
            ? h(KodeSegmentedChoice, {
              id: 'kode-del-auto-scope',
              label: '自动委派范围',
              size: 'sm',
              className: 'kode-del-auto-scope-seg',
              value: autoScope,
              disabled: busy,
              options: DELEGATION_AUTO_SCOPES,
              onChange: value => {
                if (value !== autoScope) void update({ action: 'configure', settings: { delegation_auto_scope: value } })
              },
            })
            : h('div', { className: 'kode-segmented kode-bot-segmented', role: 'radiogroup', 'aria-label': '自动委派范围' },
              ...DELEGATION_AUTO_SCOPES.map(option => {
                const selected = option.value === autoScope
                return h('button', {
                  key: option.value,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': selected,
                  'aria-selected': selected,
                  disabled: busy,
                  onClick: () => {
                    if (!selected) void update({ action: 'configure', settings: { delegation_auto_scope: option.value } })
                  },
                }, option.label)
              }))),
        typeof prompt === 'string' && typeof defaultPrompt === 'string'
          ? h(SessionRuleSettings, { setting: 'delegation_trigger_prompt', labelId: 'kode-delegation-trigger-label',
            title: '委派触发规则', editTitle: '编辑委派触发规则', prompt, defaultPrompt, busy, update,
            note: triggerNote,
            editHint: ' ' + kodeT('用自然语言说明何时委派，以及哪些情况由当前会话处理。'),
          })
          : h('div', { className: 'kode-session-naming' },
            h('strong', null, '委派触发规则'),
            h('p', { className: 'kode-config-note' }, '更新 Kode 服务后即可设置。'),
            h(ServiceRecoveryLink, { host: 'local', slots }))),
      typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'error', text: error })
        : h(Failure, { text: error }),
      recoveryNeeded && h(ServiceRecoveryLink, { host: 'local', slots }),
    ]
    if (embedded) return h(React.Fragment, null, ...parts)
    return h('div', { className: 'kode-settings-group', 'aria-label': '委派触发规则' },
      h(SettingsTitle, { icon: IconChecklistOutlineRegular }, '委派触发规则'),
      ...parts)
  }
  async function fetchGlobalDelegationConfig(signal) {
    const reqInit = { method: 'GET', credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }
    const [rolesData, intData] = await Promise.all([
      fetchHost('/api/kode/delegation-roles', reqInit, 'local')
        .then(async res => (res.ok ? await parseHostJson(res) : null))
        .catch(() => null),
      fetchHost('/api/kode/integrations', reqInit, 'local')
        .then(async res => (res.ok ? await parseHostJson(res) : null))
        .catch(() => null),
    ])
    const roles = Array.isArray(rolesData?.roles)
      ? rolesData.roles.map(role => {
          const clean = { ...role }
          delete clean.fallback
          if (clean.modelConfig && typeof clean.modelConfig === 'object') clean.modelConfig = { ...clean.modelConfig }
          return clean
        })
      : null
    const rawPrompt = typeof intData?.settings?.delegation_trigger_prompt === 'string'
      ? intData.settings.delegation_trigger_prompt.trim()
      : ''
    const defaultPrompt = typeof intData?.delegationTrigger?.defaultPrompt === 'string'
      ? intData.delegationTrigger.defaultPrompt.trim()
      : ''
    return {
      roles,
      triggerPrompt: rawPrompt || null,
      defaultTriggerPrompt: defaultPrompt || null,
      autoScope: typeof intData?.settings?.delegation_auto_scope === 'string' ? intData.settings.delegation_auto_scope : undefined,
      messagingEnabled: typeof intData?.settings?.messaging_enabled === 'boolean' ? intData.settings.messaging_enabled : undefined,
    }
  }
  function DelegationRoleFilterBar({ filter, counts, onChange }) {
    const chips = [
      { id: 'all', label: '全部', count: counts.all },
      { id: 'bot', label: '伙伴', count: counts.bot },
      { id: 'agent', label: '模型', count: counts.agent },
      { id: 'issue', label: '异常待修复', count: counts.issue, isIssue: true },
    ]
    if (typeof KodeFilterChips === 'function') {
      return h(KodeFilterChips, {
        label: '筛选委派职责',
        className: 'kode-del-filter-tabs',
        value: filter,
        options: chips.map(chip => ({
          id: chip.id,
          label: chip.label,
          count: chip.id !== 'all' ? chip.count : undefined,
          tone: chip.isIssue && chip.count > 0 ? 'danger' : undefined,
        })),
        onChange,
      })
    }
    return h('div', { className: 'kode-del-filter-tabs', role: 'group', 'aria-label': '筛选委派职责' },
      ...chips.map(chip => h('button', {
        key: chip.id,
        type: 'button',
        className: `kode-del-filter-tab${chip.isIssue && chip.count > 0 ? ' has-issue' : ''}`,
        'data-filter': chip.id,
        'aria-pressed': filter === chip.id,
        onClick: () => onChange(chip.id),
      },
        h('span', null, chip.label),
        chip.id !== 'all' ? h('span', { className: 'kode-del-filter-count' }, String(chip.count)) : null)))
  }
  function renderDelegationRoleRow({ role, profiles, profilesLoaded, bots = [], botsLoaded = true, currentBotId = null, diag: precomputedDiag, editingRole, blocked, avatarRules, avatarLibrary, onToggle, onEditToggle, onSave, onRemove, onCancel }) {
    const cliName = (id) => {
      const p = (profiles || []).find((x) => x.id === id)
      return p ? p.name || p.id : id || kodeT('未指定 CLI')
    }
    const diag = precomputedDiag || delegationRoleDiagnostics(role, { profiles, profilesLoaded, bots, botsLoaded, currentBotId })
    const isBot = diag.isBot

    let avatarNode = null
    let titleBadge = null
    let matchedAvatarName = ''
    let descriptionText = role.description || ''
    let versionTags = []
    let editLabel = editingRole ? '收起' : '编辑'
    let editVariant = 'outline'

    if (isBot) {
      avatarNode = renderDelegationBotAvatar({
        bot: diag.targetBot,
        fallbackName: diag.botDisplayName,
        size: 24,
        statusDot: diag.botUnavailable ? 'archived' : (diag.botSelfLoop ? 'self' : (diag.botHealth === 'quota' ? 'quota' : null)),
        muted: diag.botUnavailable,
      })
      if (diag.botUnavailable) {
        titleBadge = renderDelegationTag({ tone: 'error' }, '伙伴已删除 · 需重选')
        descriptionText = kodeT('原绑定伙伴「{name}」已删除或停用，派发前请重新选择伙伴或改用 Agent / 模型。', { name: diag.botDisplayName })
        versionTags = [
          renderDelegationTag({ key: 'bot', tone: 'error' }, kodeT('@{name}（不可用）', { name: diag.botDisplayName })),
          renderDelegationTag({ key: 'mode', tone: diag.botSessionMode === 'main' ? 'bot' : 'info' }, diag.botSessionMode === 'main' ? '发到伙伴主会话' : '开新子会话'),
        ]
        if (!editingRole) {
          editLabel = '重选伙伴'
          editVariant = 'primary'
        }
      } else if (diag.botSelfLoop) {
        titleBadge = renderDelegationTag({ tone: 'error' }, '禁止自环 · 需重选')
        versionTags = [
          renderDelegationTag({ key: 'bot', tone: 'error' }, `@${diag.botDisplayName}`),
          renderDelegationTag({ key: 'err', tone: 'error' }, 'ERR_SELF_DELEGATION'),
        ]
        if (!editingRole) {
          editLabel = '重选伙伴'
          editVariant = 'primary'
        }
      } else {
        titleBadge = renderDelegationTag({ tone: 'bot' }, '伙伴承接')
        versionTags = [
          renderDelegationTag({ key: 'bot', tone: 'bot' }, `@${diag.botDisplayName}`),
          renderDelegationTag({ key: 'follow', tone: 'neutral' }, '跟随伙伴配置'),
          renderDelegationTag({ key: 'mode', tone: diag.botSessionMode === 'main' ? 'bot' : 'info' }, diag.botSessionMode === 'main' ? '发到伙伴主会话' : '开新子会话'),
          diag.botHealth === 'quota' ? renderDelegationTag({ key: 'quota', tone: 'warning' }, '配额受限') : null,
          role.readOnly === true ? renderDelegationTag({ key: 'ro', tone: 'kind' }, '只读') : null,
        ].filter(Boolean)
      }
    } else {
      const avatarProfile = delegationRoleAvatarProfile(role.profileId, diag.normalized.model, profiles, avatarRules?.rules, avatarLibrary?.avatars)
      matchedAvatarName = avatarProfile?.avatar?.name || (typeof avatarProfile?.avatar?.id === 'string' && avatarProfile.avatar.id.startsWith('gallery/') ? avatarProfile.avatar.id.slice('gallery/'.length) : '')
      avatarNode = typeof AgentAvatar !== 'undefined' && AgentAvatar
        ? h('span', { className: 'kode-delegation-avatar kode-delegation-avatar--inline', 'aria-hidden': true },
          h(AgentAvatar, { profile: avatarProfile, host: 'local', size: 24 }))
        : null
      titleBadge = diag.auditIssue ? renderDelegationTag({ tone: 'error' }, kodeT('异常待修复')) : renderDelegationTag({ tone: 'kind' }, '模型直跑')
      if (diag.auditIssue) descriptionText = diag.auditIssue.message
      versionTags = [
        renderDelegationTag({ key: 'cli', tone: 'neutral' }, cliName(role.profileId)),
        diag.normalized.model ? renderDelegationTag({ key: 'model', tone: 'version' }, diag.normalized.model) : null,
        diag.normalized.reasoningEffort ? renderDelegationTag({ key: 'effort', tone: 'neutral' }, diag.normalized.reasoningEffort) : null,
        diag.normalized.fast === true ? renderDelegationTag({ key: 'fast', tone: 'info' }, 'Fast') : null,
        ...diag.configEntries.map(([key, value]) => {
          const parameter = diag.model?.modelConfigOptions?.find(item => item.id === key)
          const option = parameter?.options?.find(opt => opt.value === value)
          return renderDelegationTag({ key: 'cfg:' + key, tone: 'neutral' }, option?.name ?? value)
        }),
        role.readOnly === true ? renderDelegationTag({ key: 'ro', tone: 'kind' }, '只读') : null,
        (diag.profileMissing || diag.modelMissing) ? renderDelegationTag({ key: 'warn', tone: 'warning' }, '需修复') : null,
        diag.auditIssue ? renderDelegationTag({ key: 'audit', tone: 'error' }, kodeT('需修复')) : null,
      ].filter(Boolean)
    }

    return h('li', { key: role.id, className: 'kode-agent-row', 'data-target-kind': diag.targetKind, 'data-has-issue': diag.hasIssue ? 'true' : 'false' },
      h('div', { className: 'kode-delegation-row' },
        h('div', { className: 'kode-agent-row-head kode-delegation-header-row' },
          h('div', { className: 'kode-delegation-title-group' },
            avatarNode,
            h('strong', { className: 'kode-agent-name' }, role.name),
            matchedAvatarName
              ? (typeof KodeTag === 'function'
                ? h(KodeTag, { tone: 'neutral', size: 'xs', className: 'kode-delegation-avatar-pill' }, matchedAvatarName)
                : h('span', { className: 'kode-delegation-avatar-pill' }, matchedAvatarName))
              : null,
            titleBadge),
          h('div', { className: 'kode-agent-row-actions' },
            h(DelegationRoleToggle, { label: kodeT('启用{name}', { name: role.name }), checked: role.enabled !== false, disabled: blocked, onChange: onToggle }),
            h(Button, {
              size: 'sm', variant: editVariant,
              'aria-label': editingRole ? kodeT('收起{name}', { name: role.name }) : kodeT('编辑{name}', { name: role.name }),
              'aria-expanded': editingRole, disabled: blocked, onClick: onEditToggle,
            }, editLabel))),
        h('div', { className: 'kode-agent-version-identity kode-delegation-identity' },
          descriptionText ? h('span', { className: 'kode-config-note' }, descriptionText) : null,
          h('span', { className: 'kode-agent-version-line' }, ...versionTags))),
      editingRole && h(DelegationRoleEditor, {
        key: role.id, role, profiles, bots, botsLoaded, currentBotId, busy: blocked, isNew: false,
        onSave, onRemove, onCancel,
      }))
  }
  function filterDelegationRoles(roles, filter, ctx) {
    const analyzed = roles.map(role => ({ role, diag: delegationRoleDiagnostics(role, ctx) }))
    const counts = {
      all: analyzed.length,
      bot: analyzed.filter(item => item.diag.isBot).length,
      agent: analyzed.filter(item => !item.diag.isBot).length,
      issue: analyzed.filter(item => item.diag.hasIssue).length,
    }
    const visible = analyzed.filter(({ diag }) => {
      if (filter === 'bot') return diag.isBot
      if (filter === 'agent') return !diag.isBot
      if (filter === 'issue') return diag.hasIssue
      return true
    })
    return { counts, visible }
  }
  function DelegationRolesEditorList({ roles = [], profiles = [], profilesLoaded = true, bots: propBots, botsLoaded: propBotsLoaded, currentBotId = null, audit = [], busy = false, emptyText = '暂无委派职责', onChange }) {
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    const botsData = typeof useBotsData === 'function' ? useBotsData() : null
    const bots = Array.isArray(propBots) ? propBots : (Array.isArray(botsData?.bots) ? botsData.bots : [])
    const botsLoaded = propBotsLoaded !== undefined ? Boolean(propBotsLoaded) : (Array.isArray(propBots) || Boolean(botsData))
    const [editing, setEditing] = useState(null)
    const [draft, setDraft] = useState(null)
    const [filter, setFilter] = useState('all')
    const { counts, visible } = filterDelegationRoles(roles, filter, { profiles, profilesLoaded, bots, botsLoaded, currentBotId, audit })
    const upsert = (role) => {
      const has = roles.some(r => r.id === role.id)
      const next = has ? roles.map(r => r.id === role.id ? { ...role, enabled: r.enabled } : r) : [...roles, role]
      onChange(next)
      setEditing(null)
      setDraft(null)
      return true
    }
    const remove = (id) => {
      onChange(roles.filter(r => r.id !== id))
      setEditing(null)
      return true
    }
    const canAdd = !busy && !draft && (profiles.length > 0 || bots.some(b => b && !isBotRecordUnavailable(b) && b.id !== currentBotId)) && roles.length < 64
    return h(React.Fragment, null,
      roles.length > 0 && h('div', { className: 'kode-del-list-toolbar' },
        h(DelegationRoleFilterBar, { filter, counts, onChange: setFilter })),
      h('div', { className: 'kode-settings-card kode-agent-list-card kode-del-list-card' },
        roles.length
          ? (visible.length
            ? h('ul', { className: 'kode-agent-rows' }, visible.map(({ role, diag }) => renderDelegationRoleRow({
              role,
              profiles,
              profilesLoaded,
              bots,
              botsLoaded,
              currentBotId,
              diag,
              editingRole: editing === role.id,
              blocked: busy,
              avatarRules,
              avatarLibrary,
              onToggle: enabled => onChange(roles.map(item => item.id === role.id ? { ...item, enabled } : item)),
              onEditToggle: () => { setDraft(null); setEditing(editing === role.id ? null : role.id) },
              onSave: upsert,
              onRemove: () => remove(role.id),
              onCancel: () => setEditing(null),
            })))
            : renderDelegationEmptyState({
              title: '当前筛选条件下暂无职责',
              action: h(Button, { size: 'sm', variant: 'outline', type: 'button', onClick: () => setFilter('all') }, '重置筛选'),
            }))
          : renderDelegationEmptyState({
            title: emptyText,
            icon: typeof IconHubOutlineRegular !== 'undefined' ? IconHubOutlineRegular : undefined,
          })),
      h(SettingsAddButton, {
        disabled: !canAdd,
        onClick: () => { setEditing(null); setDraft({ id: crypto.randomUUID(), name: '', description: '', targetKind: 'agent', profileId: profiles[0]?.id || '', botSessionMode: 'child', enabled: true }) },
      }, '添加职责'),
      draft && h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-agent-row-head' }, h('strong', { className: 'kode-agent-version-identity' }, '新职责'),
          h(DelegationRoleToggle, { label: '启用新职责', checked: draft.enabled, disabled: busy,
            onChange: enabled => setDraft(value => ({ ...value, enabled })) })),
        h(DelegationRoleEditor, { key: draft.id, role: draft, profiles, bots, botsLoaded, currentBotId, busy, isNew: true,
          onSave: upsert, onCancel: () => setDraft(null) })))
  }
  function DelegationSettingsBody({ slots } = {}) {
    const reg = directory(undefined, 'local', true)
    const snap = useSyncExternalStore(reg.subscribe, reg.getSnapshot)
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local') : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(avatarRules?.rules?.length)) : null
    const botsData = typeof useBotsData === 'function' ? useBotsData() : null
    const bots = Array.isArray(botsData?.bots) ? botsData.bots : []
    const botsLoaded = Boolean(botsData)
    const audit = useDelegationRouteAudit()
    const profiles = (snap.data && snap.data.profiles) || []
    const [st, setSt] = useState({ roles: [], loading: true, error: '', stale: false, busy: false })
    const [editing, setEditing] = useState(null)
    const [draft, setDraft] = useState(null)
    const [filter, setFilter] = useState('all')
    const [editorBusy, setEditorBusy] = useState(false)
    const guard = useRef(false)
    const rev = useRef(null)
    const active = useRef(null)

    const apply = (d) => {
      if (!Number.isSafeInteger(d?.revision) || !Array.isArray(d.roles)) throw new Error('职责配置读取失败，请重试。')
      rev.current = d.revision
      setSt((s) => ({ ...s, roles: d.roles || [], loading: false, error: '', stale: false }))
    }

    const load = async () => {
      const ticket = active.current
      rev.current = null
      setEditing(null)
      setDraft(null)
      setSt((s) => ({ ...s, loading: true, error: '', stale: false }))
      try {
        const res = await fetchHost('/api/kode/delegation-roles', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: ticket.signal }, 'local')
        const result = await parseHostJson(res)
        if (ticket.signal.aborted) return
        if (!res.ok) throw new Error(result?.error || '读取职责失败，请重试。')
        apply(result)
      } catch (e) {
        if (ticket.signal.aborted) return
        setSt((s) => ({ ...s, loading: false, error: String((e && e.message) || e) }))
      }
    }

    useEffect(() => {
      const controller = new AbortController()
      active.current = controller
      void reg.load()
      if (typeof refreshBots === 'function') void refreshBots({ minIntervalMs: 30000 })
      void load()
      return () => controller.abort()
    }, [reg])

    const save = async (next) => {
      if (guard.current || st.stale || st.loading || rev.current === null || !active.current || active.current.signal.aborted) return false
      const ticket = active.current
      guard.current = true
      setSt((s) => ({ ...s, busy: true, error: '' }))
      try {
        const res = await fetchHost('/api/kode/delegation-roles', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: ticket.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedRevision: rev.current, roles: next }),
        }, 'local')
        const result = await parseHostJson(res)
        if (ticket.signal.aborted) return false
        if (res.status === 409) {
          setSt((s) => ({ ...s, stale: true }))
          return false
        }
        if (!res.ok) throw new Error(result?.error || '保存职责失败，请重试。')
        apply(result)
        // A repaired route must lose its mark; the Host re-checks what is saved now.
        void audit.reload()
        return true
      } catch (e) {
        if (ticket.signal.aborted) return false
        setSt((s) => ({ ...s, error: String((e && e.message) || e) }))
        return false
      } finally {
        guard.current = false
        if (!ticket.signal.aborted) setSt((s) => ({ ...s, busy: false }))
      }
    }

    const upsert = async (role) => {
      const has = st.roles.some(r => r.id === role.id)
      const ok = await save(has ? st.roles.map(r => r.id === role.id ? { ...role, enabled: r.enabled } : r) : [...st.roles, role])
      if (ok) { setEditing(null); setDraft(null) }
      return ok
    }
    const remove = async (id) => {
      const ok = await save(st.roles.filter((r) => r.id !== id))
      if (ok) setEditing(null)
      return ok
    }

    const { roles, loading, error, stale, busy } = st
    const blocked = busy || stale || rev.current === null
    const { counts, visible } = filterDelegationRoles(roles, filter, { profiles, profilesLoaded: Boolean(snap.data), bots, botsLoaded, currentBotId: null, audit: audit.issues })

    const row = ({ role, diag }) => renderDelegationRoleRow({
      role,
      profiles,
      profilesLoaded: Boolean(snap.data),
      bots,
      botsLoaded,
      currentBotId: null,
      diag,
      audit: audit.issues,
      editingRole: editing === role.id,
      blocked,
      avatarRules,
      avatarLibrary,
      onToggle: enabled => save(roles.map(item => item.id === role.id ? { ...item, enabled } : item)),
      onEditToggle: () => { setDraft(null); setEditing(editing === role.id ? null : role.id) },
      onSave: upsert,
      onRemove: () => remove(role.id),
      onCancel: () => setEditing(null),
    })
    const canAdd = !loading && !blocked && !draft && (profiles.length > 0 || bots.some(b => b && !isBotRecordUnavailable(b))) && roles.length < 64
    const openDelegationEditor = async () => {
      if (editorBusy || typeof botsCall !== 'function') return
      setEditorBusy(true)
      setSt((s) => ({ ...s, error: '' }))
      try {
        const result = await botsCall({ action: 'delegation_editor', idempotency_key: `delegation-editor-${Date.now()}` })
        if (result?.sessionId && typeof openBotChat === 'function') await openBotChat(result.sessionId)
      } catch (e) {
        setSt((s) => ({ ...s, error: String((e && e.message) || e) }))
      } finally {
        setEditorBusy(false)
      }
    }
    return h('section', { className: 'kode-agent-settings', 'aria-label': '会话委派' },
      h('div', { className: 'kode-settings-group', 'aria-label': '委派触发与职责' },
        h(SettingsTitle, { icon: IconHubOutlineRegular, note: '为每类职责指定 Agent / 模型直跑，或直接委派给已配置的伙伴。' }, '委派触发与职责'),
        h(DelegationTriggerSettings, { slots, embedded: true }),
        loading ? h(SkeletonRows, { label: '正在读取职责', rows: 2 }) : h(React.Fragment, null,
          (error || stale || snap.error || audit.error) && (typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, {
              tone: stale ? 'warning' : 'error',
              role: 'alert',
              className: 'kode-del-inline-alert',
              text: stale ? '职责配置已更新，请重新加载后编辑。' : error || snap.error || audit.error,
              action: h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => { void reg.load(true); void load() } }, '重新加载'),
            })
            : h(React.Fragment, null,
              h(Failure, { text: stale ? '职责配置已更新，请重新加载后编辑。' : error || snap.error || audit.error }),
              h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => { void reg.load(true); void load() } }, '重新加载'))),
          rev.current !== null && roles.length > 0 && h('div', { className: 'kode-del-list-toolbar' },
            h(DelegationRoleFilterBar, { filter, counts, onChange: setFilter })),
          rev.current !== null && h('div', { className: 'kode-settings-card kode-agent-list-card kode-del-list-card' },
            roles.length
              ? (visible.length
                ? h('ul', { className: 'kode-agent-rows' }, visible.map(row))
                : renderDelegationEmptyState({
                  title: '当前筛选条件下暂无职责',
                  action: h(Button, { size: 'sm', variant: 'outline', type: 'button', onClick: () => setFilter('all') }, '重置筛选'),
                }))
              : renderDelegationEmptyState({
                title: '暂无委派职责',
                icon: typeof IconHubOutlineRegular !== 'undefined' ? IconHubOutlineRegular : undefined,
              }))),
        h(SettingsAddButton, {
          disabled: !canAdd,
          onClick: () => { setEditing(null); setDraft({ id: crypto.randomUUID(), name: '', description: '', targetKind: 'agent', profileId: profiles[0]?.id || '', botSessionMode: 'child', enabled: true }) },
        }, '添加职责'),
        typeof botsCall === 'function' && typeof openBotChat === 'function' && h(Button, {
          variant: 'outline',
          className: 'kode-agent-add',
          disabled: editorBusy || loading,
          onClick: () => { void openDelegationEditor() },
        }, editorBusy ? '正在打开对话…' : '用对话配置职责')),
      draft && h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-agent-row-head' }, h('strong', { className: 'kode-agent-version-identity' }, '新职责'),
          h(DelegationRoleToggle, { label: '启用新职责', checked: draft.enabled, disabled: blocked,
            onChange: enabled => setDraft(value => ({ ...value, enabled })) })),
        h(DelegationRoleEditor, { key: draft.id, role: draft, profiles, bots, botsLoaded, currentBotId: null, busy: blocked, isNew: true,
          onSave: upsert, onCancel: () => setDraft(null) })))
  }
