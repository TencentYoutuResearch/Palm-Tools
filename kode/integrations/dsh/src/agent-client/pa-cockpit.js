  // PA Native Cockpit & Cognitive Profile (Plan A — Native Top Tabs + 100% Native DSH Chat).
  const PA_API_BASE = '/api/kode/pa'
  const DEFAULT_PA_NAME = 'Kira'
  const DEFAULT_PA_AVATAR = 'gallery/Kode娘'

  const PA_TABS = [
    { id: 'chat', label: '对话' },
    { id: 'inbox', label: '收件箱' },
    { id: 'partners', label: '伙伴' },
    // i18n-allow-next-line: PA tab labels are dictionary keys rendered via kodeT(tab.label)
    { id: 'memory', label: '偏好与标准' },
    { id: 'alter', label: '替身' },
  ]

  // Approved Icon 1 (星芒双环): 18x18, viewBox 0 0 24 24, stroke-width 1.5, round cap/join.
  const PA_ICON_PATHS = [
    'M4.2 15.6A8.6 8.6 0 0 1 15.6 4.2',
    'M19.8 8.4A8.6 8.6 0 0 1 8.4 19.8',
    'M12 7.3C12.4 10.3 13.7 11.6 16.7 12C13.7 12.4 12.4 13.7 12 16.7C11.6 13.7 10.3 12.4 7.3 12C10.3 11.6 11.6 10.3 12 7.3Z',
  ]
  const PA_ICON_DOT = { cx: 18.2, cy: 5.8, r: 1.15 }

  const PA_TASTE_SLOT_META = [
    { key: 'ui_visual', label: '视觉审美', placeholder: '例如：克制色彩、原生 DSH 一致、拒绝杂乱彩色胶囊' },
    { key: 'layout_alignment', label: '布局对齐', placeholder: '例如：侧栏 0px 对齐、发丝线分层、无溢出' },
    { key: 'code_style', label: '代码风格', placeholder: '例如：小步提交、纯函数易测、无多余依赖' },
    { key: 'verification_rigor', label: '验证标准', placeholder: '例如：单测全绿 + 真实渲染截图目视核验' },
    { key: 'communication_tone', label: '沟通风格', placeholder: '例如：结论先行、精炼对比、附文件路径' },
    { key: 'tool_preference', label: '工具偏好', placeholder: '例如：优先独立 worktree、避免污染主分支' },
    { key: 'safety_boundary', label: '安全边界', placeholder: '例如：高风险操作先确认、不擅自推送远端' },
    { key: 'architecture_bias', label: '架构倾向', placeholder: '例如：复用既有契约、优雅降级、零侵入' },
  ]

  const PA_PROPOSAL_ACTIONS = [
    { id: 'approve_once', label: '仅此一次', tone: 'primary' },
    { id: 'draft_worktree', label: '草稿试跑', tone: 'secondary' },
    { id: 'discuss_with_pa', label: '跟 PA 聊聊', tone: 'accent' },
    { id: 'trust_category_l3', label: '信任此类', tone: 'text' },
    { id: 'ignore_demote', label: '忽略降权', tone: 'text' },
  ]

  const PA_QUICK_SUGGESTIONS = [
    {
      id: 'partners',
      title: '调度伙伴同步各项目进展',
      subtitle: '跨设备联络伙伴，汇总活跃任务与阻塞',
      prompt: '帮我调度各设备上的伙伴，同步当前各项目的最新进展与待解决阻塞。',
    },
    {
      id: 'inbox',
      title: '汇总待拍板与团队进化提案',
      subtitle: '梳理高优先级改动与伙伴能力进化建议',
      prompt: '帮我汇总当前所有待拍板提案与团队进化建议，按优先级列出风险评估和推荐动作。',
    },
    {
      id: 'memory',
      title: '核对记忆与品位偏好',
      subtitle: '回顾 8 槽位品位卡、验证规则与蒸馏记录',
      prompt: '帮我回顾当前的品位卡配置、验证规则与近期蒸馏记录，看看是否有需要补充或更新的偏好。',
    },
  ]

  const PA_EVOLUTION_CATEGORY_LABELS = {
    evolve_partner_memory: '伙伴记忆进化',
    tune_partner_config: '伙伴配置调优',
    create_partner: '新建伙伴提案',
    equip_partner: '增强伙伴能力',
    archive_partner: '归档伙伴',
    verification_dod: '验证规则补丁',
    delegation_route_revision: '路由规则修订',
    evolution_revert_or_tune: '进化回滚 / 调优',
    'pa-dod': '验证规则补丁',
    'delegation-roles': '路由规则修订',
    architecture_smell: '架构重构提案',
    inspection: '巡检提案',
  }

  // @include pa-styles.js
  // @include pa-review.js
  // @include pa-session-bridge.js
  const PA_SUMMARY_RETRY_DELAYS = [1500, 3000, 6000, 12000, 24000]
  let paSummaryRetryTimer = null
  let paSummaryRetryAttempts = 0
  let paSummaryWantProfile = false
  function clearPaSummaryRetry() {
    if (paSummaryRetryTimer !== null) {
      clearTimeout(paSummaryRetryTimer)
      paSummaryRetryTimer = null
    }
  }
  function schedulePaSummaryRetry({ includeProfile = false } = {}) {
    if (includeProfile) paSummaryWantProfile = true
    if (paSummarySnap.unavailable || paSummaryListeners.size === 0) return
    if (paSummaryRetryTimer !== null || paSummaryRetryAttempts >= PA_SUMMARY_RETRY_DELAYS.length) return
    const delay = PA_SUMMARY_RETRY_DELAYS[paSummaryRetryAttempts++]
    paSummaryRetryTimer = setTimeout(() => {
      paSummaryRetryTimer = null
      if (paSummarySnap.unavailable || paSummaryListeners.size === 0) return
      void refreshPaSummary({ includeProfile: paSummaryWantProfile })
    }, delay)
    paSummaryRetryTimer?.unref?.()
  }
  function publishPaSummary(patch) {
    paSummarySnap = { ...paSummarySnap, ...patch }
    for (const listener of paSummaryListeners) listener()
  }
  function publishPaIdentityConfig(config) {
    if (!config || typeof config !== 'object') return
    const prevState = paSummarySnap.state
    const nextState = prevState ? {
      ...prevState,
      name: config.name,
      avatar: config.avatar ?? null,
      avatar_image: config.avatar_image ?? null,
      sop_rules_count: config.sop_rules_count ?? prevState.sop_rules_count,
      ...(prevState.pa_state ? {
        pa_state: {
          ...prevState.pa_state,
          name: config.name,
          avatar: config.avatar ?? null,
          avatar_image: config.avatar_image ?? null,
          sop_rules_count: config.sop_rules_count ?? prevState.pa_state.sop_rules_count,
        },
      } : {}),
    } : prevState
    publishPaSummary({ config, state: nextState })
  }
  function resolvePaIdentity(state, config) {
    const rawName = config?.name ?? state?.name ?? state?.pa_state?.name ?? ''
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : DEFAULT_PA_NAME
    const hasConfigAvatar = Boolean(config && Object.prototype.hasOwnProperty.call(config, 'avatar'))
    const hasStateAvatar = Boolean(state && Object.prototype.hasOwnProperty.call(state, 'avatar'))
    const hasNestedAvatar = Boolean(state?.pa_state && Object.prototype.hasOwnProperty.call(state.pa_state, 'avatar'))
    const rawAvatar = hasConfigAvatar
      ? config.avatar
      : hasStateAvatar
        ? state.avatar
        : hasNestedAvatar
          ? state.pa_state.avatar
          : DEFAULT_PA_AVATAR
    const avatar = typeof rawAvatar === 'string' && rawAvatar.trim() ? rawAvatar.trim() : null
    const avatarImage = (config && Object.prototype.hasOwnProperty.call(config, 'avatar_image')
      ? config.avatar_image
      : (state && Object.prototype.hasOwnProperty.call(state, 'avatar_image')
        ? state.avatar_image
        : state?.pa_state?.avatar_image)) ?? null
    const rawSop = config?.sop_rules_count ?? state?.sop_rules_count ?? state?.pa_state?.sop_rules_count ?? 0
    const sopRulesCount = Number.isFinite(Number(rawSop)) && Number(rawSop) > 0 ? Math.floor(Number(rawSop)) : 0
    return { name, avatar, avatarImage, sopRulesCount }
  }
  function paAsPartnerSubject(summary) {
    const identity = resolvePaIdentity(summary?.state, summary?.config)
    return { ...identity, id: 'pa', kind: 'pa', avatar_image: identity.avatarImage,
      main_session_id: resolvePaSessionId(summary?.state) }
  }

  function buildPaIdentityUpdate(config, { name, avatar } = {}) {
    const body = {}
    if (name !== undefined) body.name = String(name ?? '').trim().slice(0, 80)
    if (avatar !== undefined) {
      const trimmed = typeof avatar === 'string' ? avatar.trim() : ''
      body.avatar = trimmed || null
    }
    if (Number.isInteger(config?.version)) body.expected_version = config.version
    return body
  }
  function hasPaLegacyMemoryContent(content) {
    if (typeof content !== 'string') return false
    // The seeded PA index is one H1 heading and nothing else; any line below it
    // is owner-authored content that needs a migration hint instead of an editor.
    const lines = content.split('\n')
    // i18n-allow-next-line: Match the exact persisted legacy file header in every locale.
    const seededHeading = lines[0]?.trim() === '# 长期经验与决策偏好索引'
    return lines.slice(seededHeading ? 1 : 0).join('\n').trim().length > 0
  }
  function buildPaGitUpdate(draft) {
    const inherit = Boolean(draft?.inherit_memory_remote)
    const body = {
      inherit_memory_remote: inherit,
      auto_sync: Boolean(draft?.auto_sync),
      auto_push: Boolean(draft?.auto_push),
    }
    if (!inherit) {
      const remote = String(draft?.remote ?? '').trim()
      body.remote = remote || null
      const branch = String(draft?.branch ?? '').trim()
      if (branch) body.branch = branch
    }
    return body
  }
  function formatPaGitStatusSummary(gitState, t = (text, params) => (
    params ? String(text).replace(/\{(\w+)\}/g, (_, key) => String(params[key] ?? '')) : text
  )) {
    if (!gitState) return t('正在读取 Git 同步状态…')
    const parts = []
    if (gitState.branch) parts.push(t('分支 {branch}', { branch: gitState.branch }))
    parts.push(gitState.head_sha ? `HEAD ${String(gitState.head_sha).slice(0, 7)}` : t('尚未提交'))
    if (gitState.last_sync_at_ms) {
      parts.push(t('最近同步 {time}', { time: paFormatTime(gitState.last_sync_at_ms) }))
    } else {
      parts.push(t('尚未同步'))
    }
    if (gitState.dirty) parts.push(t('有未提交变更'))
    else if (gitState.sync_pending) parts.push(t('待同步'))
    return parts.join(' · ')
  }
  function isPaTransientSummaryError(error) {
    const status = error?.status
    return !status || status >= 500 || status === 408 || status === 429
  }
  async function refreshPaSummary({ includeProfile = false } = {}) {
    if (includeProfile) paSummaryWantProfile = true
    if (paSummaryInFlight) return paSummaryInFlight
    clearPaSummaryRetry()
    const requestProfile = Boolean(includeProfile || paSummaryWantProfile || paSummarySnap.profile)
    paSummaryInFlight = (async () => {
      try {
        let profileTransientError = false
        const [stateRes, profileRes] = await Promise.all([
          paRequest('/state'),
          requestProfile
            ? paRequest('/profile').catch(err => {
              if (isPaTransientSummaryError(err)) profileTransientError = true
              return null
            })
            : Promise.resolve(null),
        ])
        if (profileRes?.data) paSummaryWantProfile = false
        if (!profileTransientError) {
          paSummaryRetryAttempts = 0
          clearPaSummaryRetry()
        }
        publishPaSummary({
          state: stateRes.data,
          config: null,
          ...(profileRes?.data ? { profile: profileRes.data } : {}),
          unavailable: false,
          loaded: true,
          transientError: profileTransientError,
        })
        if (profileTransientError) schedulePaSummaryRetry({ includeProfile: true })
        return paSummarySnap
      } catch (error) {
        if (error?.status === 404) {
          paSummaryRetryAttempts = 0
          paSummaryWantProfile = false
          clearPaSummaryRetry()
          publishPaSummary({ unavailable: true, loaded: true, transientError: false })
        } else if (isPaTransientSummaryError(error)) {
          if (!paSummarySnap.transientError || paSummarySnap.unavailable) {
            publishPaSummary({ unavailable: false, transientError: true })
          }
          schedulePaSummaryRetry({ includeProfile: requestProfile })
        }
        return paSummarySnap
      } finally {
        paSummaryInFlight = null
      }
    })()
    return paSummaryInFlight
  }
  const subscribePaSummary = listener => {
    paSummaryListeners.add(listener)
    return () => {
      paSummaryListeners.delete(listener)
      if (paSummaryListeners.size === 0 && typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
    }
  }
  const getPaSummarySnapshot = () => paSummarySnap
  function usePaSummary({ includeProfile = false } = {}) {
    const snap = useSyncExternalStore(subscribePaSummary, getPaSummarySnapshot)
    useEffect(() => {
      if (includeProfile && typeof paSummaryWantProfile === 'boolean') paSummaryWantProfile = true
      if (snap.unavailable) return
      if (!snap.loaded || (includeProfile && !snap.profile)) {
        void refreshPaSummary({ includeProfile })
      }
    }, [includeProfile, snap.loaded, snap.profile, snap.unavailable])
    useEffect(() => {
      const retryOnRecovery = () => {
        if (paSummarySnap.unavailable) return
        const needState = !paSummarySnap.loaded || paSummarySnap.transientError
        const needProfile = Boolean((includeProfile || (typeof paSummaryWantProfile === 'boolean' && paSummaryWantProfile)) && !paSummarySnap.profile)
        if (!needState && !needProfile) return
        if (typeof paSummaryRetryAttempts === 'number') paSummaryRetryAttempts = 0
        if (typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
        void refreshPaSummary({ includeProfile: Boolean(includeProfile || (typeof paSummaryWantProfile === 'boolean' && paSummaryWantProfile)) })
      }
      const notifications = typeof avatarContext === 'object'
        ? (avatarContext?.get?.('kodeNotifications') ?? avatarContext?.kodeNotifications)
        : undefined
      let prevStreamState = typeof notifications?.streamState === 'function' ? notifications.streamState('local') : undefined
      const offStream = typeof notifications?.onStreamState === 'function'
        ? notifications.onStreamState((host, nextState) => {
          if (host !== 'local') return
          const state = nextState ?? (typeof notifications.streamState === 'function' ? notifications.streamState('local') : undefined)
          const becameConnected = state === 'connected' && prevStreamState !== 'connected'
          prevStreamState = state
          if (becameConnected) retryOnRecovery()
        })
        : undefined
      const onOnline = () => { retryOnRecovery() }
      globalThis.window?.addEventListener?.('online', onOnline)
      return () => {
        offStream?.()
        globalThis.window?.removeEventListener?.('online', onOnline)
        if (paSummaryListeners.size === 0 && typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
      }
    }, [includeProfile])
    return snap
  }

  // Icon 1: 星芒双环 (18x18, viewBox 0 0 24 24, stroke-width 1.5, round cap/join).
  function paIcon(size = sidebarIconSize) {
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    ...PA_ICON_PATHS.map((d, index) => h('path', { key: index, d })),
    h('circle', { cx: PA_ICON_DOT.cx, cy: PA_ICON_DOT.cy, r: PA_ICON_DOT.r, fill: 'currentColor', stroke: 'none' }))
  }
  function PaNavIcon({ size = sidebarIconSize } = {}) { return paIcon(size) }

  function paSvgIcon(d, size = 14, strokeWidth = 1.8) {
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    }, ...(Array.isArray(d) ? d : [d]).map((path, idx) => h('path', { key: idx, d: path })))
  }

  function PaAvatar({ avatar, size = 28, preview = false, orb = true, compact = false }) {
    const custom = typeof avatar === 'string' && avatar.trim() ? avatar.trim() : null
    const radius = size >= 44 ? 13 : size >= 34 ? 10 : size >= 26 ? 8.5 : 6.5
    if (custom && typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar) && typeof botProfile === 'function') {
      return h('span', {
        className: `kode-pa-avatar-frame${orb ? ' is-orb' : ''}`,
        style: { width: `${size}px`, height: `${size}px`, borderRadius: `${radius}px` },
        'data-pa-avatar': custom,
      }, h(AgentAvatar, {
        profile: botProfile({ avatar: custom }),
        host: 'local',
        size,
        preview,
        compact,
      }))
    }
    const iconSize = Math.max(13, Math.round(size * 0.58))
    if (!orb) return paIcon(iconSize)
    return h('span', {
      className: 'kode-pa-avatar-orb',
      style: { width: `${size}px`, height: `${size}px`, borderRadius: `${radius}px` },
      'aria-hidden': true,
    }, paIcon(iconSize))
  }

  // @include pa-collaboration.js
  // @include pa-turns.js
  // @include pa-governance.js
  function paRailItems(turns, privateMedia) {
    return turns.filter(row => row.kind === 'user' && !paDisplayInput(row.text, row.meta).event).map((row, index) => {
      const { text, attachments } = splitPaUserMessage(row.text, privateMedia)
      return {
        turn: index + 1,
        anchor: { kind: 'loaded' },
        prompt: 'Turn ' + (index + 1),
        response: text.trim().replace(/\s+/g, ' ').slice(0, 240) || attachments[0]?.name || '',
      }
    })
  }

  function paVisibleTurn(scroll, anchors) {
    if (scroll.scrollTop > 0 && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1) return anchors.length
    const edge = scroll.getBoundingClientRect().top + 25
    let low = 0, high = anchors.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (anchors[mid].getBoundingClientRect().top <= edge) low = mid + 1
      else high = mid
    }
    return Math.max(1, low)
  }

  function PaTurnRail({ turns, privateMedia, scrollRef }) {
    const items = useMemo(() => paRailItems(turns, privateMedia), [turns, privateMedia])
    const [activeTurn, setActiveTurn] = useState(1)
    const rail = useRef(null)
    useEffect(() => {
      const scroll = scrollRef.current
      if (!rail.current || !scroll) return
      const anchors = scroll.querySelectorAll('.kode-pa-turn-user')
      const update = () => setActiveTurn(paVisibleTurn(scroll, anchors))
      const resize = new ResizeObserver(() => {
        rail.current?.style.setProperty('--dsh-conversation-viewport-height', scroll.clientHeight + 'px')
        update()
      })
      resize.observe(scroll)
      resize.observe(scroll.querySelector('.kode-pa-chat-column'))
      scroll.addEventListener('scroll', update)
      return () => {
        resize.disconnect()
        scroll.removeEventListener('scroll', update)
      }
    }, [items, scrollRef])
    if (items.length < 2) return null
    // A mixed-version host may still have the previous chat bundle.
    let TurnNavigator
    try { TurnNavigator = require('@kode/dsh-chat').TurnNavigator } catch { return null }
    if (!TurnNavigator) return null
    return h('div', { className: 'kode-pa-turn-rail', ref: rail },
      h(TurnNavigator, {
        items, activeTurn,
        t: (_, params) => params ? 'Turn ' + params.turn : 'Turns',
        onNavigate: item => {
          const scroll = scrollRef.current
          const target = scroll.querySelectorAll('.kode-pa-turn-user')[item.turn - 1]
          if (!target) return
          scroll.scrollTo({
            top: scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24,
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
          })
        },
      }))
  }

  function KodePaPage({ sessions } = {}) {
    const [activeTab, setActiveTab] = useState(() => {
      const next = paSummarySnap.incognitoSessionId ? 'chat' : requestedPaTab
      requestedPaTab = null
      return PA_TABS.some(tab => tab.id === next) ? next : 'chat'
    })
    useEffect(() => {
      const onOpenTab = event => {
        const next = event?.detail?.tab ?? requestedPaTab
        requestedPaTab = null
        if (!paSummarySnap.incognitoSessionId && PA_TABS.some(tab => tab.id === next)) setActiveTab(next)
      }
      window.addEventListener?.('kode-pa-open-tab', onOpenTab)
      return () => window.removeEventListener?.('kode-pa-open-tab', onOpenTab)
    }, [])
    const [paState, setPaState] = useState(null)
    const [showPanel, setShowPanel] = useState(false)
    const [proposals, setProposals] = useState([])
    const [promotions, setPromotions] = useState([])
    const [evoBusyId, setEvoBusyId] = useState('')
    const [profile, setProfile] = useState(null)
    const [revisions, setRevisions] = useState([])
    const [revertingRevisionId, setRevertingRevisionId] = useState(null)
    const [memoryConflict, setMemoryConflict] = useState(null)
    const proposalFilter = 'pending'
    const [loading, setLoading] = useState(true)
    const [unavailable, setUnavailable] = useState(false)
    const [busy, setBusy] = useState(false)
    const [runtimeBusy, setRuntimeBusy] = useState(false)
    const [rotating, setRotating] = useState(false)
    const [incognito, setIncognito] = useState(() => paSummarySnap.incognitoSessionId || '')
    const [queue, setQueue] = useState([])
    const [submitting, setSubmitting] = useState(false)
    const mainDraft = useRef(null)
    if (incognito && mainDraft.current === null) {
      try { mainDraft.current = { draft: localStorage.getItem('kode.pa.draft') ?? '' } } catch {}
    }
    const restoreScroll = useRef(null)
    const privateRef = useRef(incognito)
    const sendingRef = useRef(false)
    useEffect(() => {
      const close = () => {
        if (!privateRef.current) return
        const id = privateRef.current
        privateRef.current = ''
        publishPaSummary({ incognitoSessionId: null, incognitoRuntimeSessionId: null })
        void paRequest('/incognito/' + id, { method: 'DELETE', keepalive: true }).catch(() => {})
      }
      window.addEventListener('pagehide', close)
      window.addEventListener('beforeunload', close)
      return () => {
        window.removeEventListener('pagehide', close)
        window.removeEventListener('beforeunload', close)
        close()
      }
    }, [])
    const [notice, setNotice] = useState(null)
    const [memoryNotice, setMemoryNotice] = useState(null)
    const [draft, setDraft] = useState(() => {
      if (incognito) return ''
      try { return localStorage.getItem('kode.pa.draft') ?? '' } catch { return '' }
    })
    useEffect(() => {
      if (incognito || privateRef.current) return
      try { localStorage.setItem('kode.pa.draft', draft) } catch {}
    }, [draft, incognito])
    const [caretPos, setCaretPos] = useState(0)
    const [mentionActiveIdx, setMentionActiveIdx] = useState(0)
    const [mentionDismissedStart, setMentionDismissedStart] = useState(null)
    const [targetDevice, setTargetDevice] = useState('')
    const [lastReceipt, setLastReceipt] = useState(null)
    const [awaitingCursor, setAwaitingCursor] = useState(false)
    const [selectedBackend, setSelectedBackend] = useState('')
    const [selectedModel, setSelectedModel] = useState('')
    const [selectedEffort, setSelectedEffort] = useState('')
    const [agentDirData, setAgentDirData] = useState(null)
    const [backendModelDirData, setBackendModelDirData] = useState(null)
    const [streamEvents, setStreamEvents] = useState([])
    const [localMessages, setLocalMessages] = useState([])
    const [plusMenuOpen, setPlusMenuOpen] = useState(false)
    const [voiceActive, setVoiceActive] = useState(false)
    const [voiceStatus, setVoiceStatus] = useState('')

    const textareaRef = useRef(null)
    const chatScrollRef = useRef(null)
    const chatStickBottomRef = useRef(true)
    const chatForceScrollRef = useRef(true)
    const wakeStreamRef = useRef(null)
    const voiceRunRef = useRef(null)
    // The same composition settle window as the shipped DSH Lexical keymap.
    const composition = useMemo(() => composerEnterGuard(), [])
    const files = useComposerAttachments(incognito, activeTab === 'chat' && !submitting && !rotating, setDraft, textareaRef)
    const picker = useRef(null)
    const recall = useRef(null)
    useEffect(() => {
      recall.current = null
      return composerArrowGuard.register(() => textareaRef.current, { isComposing: () => composition.isComposing() })
    }, [incognito])

    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const botsSnap = typeof useBots === 'function' ? useBots() : { data: null }

    const activePaSessionId = incognito || resolvePaSessionId(paState, lastReceipt)

    const reply = usePaQuote(JSON.stringify([incognito, activePaSessionId]), textareaRef)
    useEffect(() => {
      const attach = () => {
        const quote = requestedActivityQuote
        if (!quote || incognito || loading) return
        requestedActivityQuote = null
        reply.insert(quote.text, quote.author, quote.itemRef)
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
      attach()
      window.addEventListener('kode-pa-open-tab', attach)
      return () => window.removeEventListener('kode-pa-open-tab', attach)
    }, [incognito, activePaSessionId, activeTab, loading])
    // Subscribe to local agent directory for available backends.
    useEffect(() => {
      if (typeof directory !== 'function') return
      const store = directory(undefined, 'local', true)
      const sync = () => {
        const snap = store.getSnapshot?.()
        if (snap?.data) setAgentDirData(snap.data)
      }
      const unsub = store.subscribe(sync)
      sync()
      void store.load?.({ silent: true, maxAgeMs: 30000 })
      return () => { unsub?.() }
    }, [])

    const stateBackendKey = typeof paState?.pa_state?.backend_key === 'string' ? paState.pa_state.backend_key.trim() : ''
    const stateModel = typeof paState?.pa_state?.model === 'string' ? paState.pa_state.model.trim() : ''
    const stateEffort = typeof paState?.pa_state?.reasoning_effort === 'string' ? paState.pa_state.reasoning_effort.trim() : ''

    const backendCatalog = useMemo(
      () => resolvePaBackendOptions(agentDirData, botsSnap?.data, selectedBackend || stateBackendKey),
      [agentDirData, botsSnap?.data, selectedBackend, stateBackendKey],
    )
    const effectiveBackend = backendCatalog.current
    const activeProfileId = backendCatalog.activeProfileId

    // Subscribe to the selected backend's model catalog via /api/kode/agents?configuration=1&profile_id=...
    useEffect(() => {
      if (typeof directory !== 'function' || !activeProfileId) {
        setBackendModelDirData(null)
        return
      }
      const store = directory(undefined, 'local', true, activeProfileId)
      const sync = () => {
        const snap = store.getSnapshot?.()
        if (snap?.data) setBackendModelDirData(snap.data)
      }
      const unsub = store.subscribe(sync)
      sync()
      void store.load?.({ silent: true, maxAgeMs: 30000 })
      return () => { unsub?.() }
    }, [activeProfileId])

    const modelCatalog = useMemo(
      () => resolvePaModelOptions(backendModelDirData || agentDirData, selectedModel || stateModel),
      [backendModelDirData, agentDirData, selectedModel, stateModel],
    )
    const effectiveModel = modelCatalog.current
    const effortCatalog = useMemo(
      () => resolvePaEffortOptions(modelCatalog, selectedEffort || stateEffort
        || (backendModelDirData || agentDirData)?.selection?.reasoningEffort),
      [modelCatalog, selectedEffort, stateEffort, backendModelDirData, agentDirData],
    )
    const effectiveEffort = effortCatalog.current

    usePaSessionStream({ activePaSessionId, incognito, unavailable, setStreamEvents, wakeStreamRef, setPaState, setQueue })

    const streamState = useMemo(() => mergePaStreamEvents(streamEvents), [streamEvents])
    const timelineRows = useMemo(
      () => reconcilePaTimeline(streamState.rows, localMessages),
      [streamState.rows, localMessages],
    )
    const timelineTurns = useMemo(() => groupPaTimelineTurns(timelineRows), [timelineRows])
    const isRunning = streamState.running || streamState.streaming
    const mainStreaming = !incognito && Boolean(isRunning)
    useEffect(() => {
      if (Boolean(paSummarySnap.streaming) !== mainStreaming) {
        publishPaSummary({ streaming: mainStreaming })
      }
    }, [mainStreaming])
    useEffect(() => () => {
      if (paSummarySnap.streaming) publishPaSummary({ streaming: false })
    }, [])
    const compact = incognito ? null : streamEvents.findLast(e => e.type === 'pa.compact_status')?.payload ?? paState?.compact_status
    const queueAction = async (item, action, text) => {
      const path = '/sessions/' + activePaSessionId + '/queue/' + encodeURIComponent(item.id ?? item.item_id)
      if (action === 'edit' && !text?.trim()) return
      try {
        await paRequest(path + (action === 'steer' ? '/steer' : ''), {
          method: action === 'edit' ? 'PATCH' : action === 'steer' ? 'POST' : 'DELETE',
          body: text ? { text } : undefined,
        })
        setQueue(rows => rows.flatMap(row => row !== item ? [row] : text ? [{ ...row, text }] : []))
        wakeStreamRef.current?.()
      } catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
    }

    // Force scroll to bottom whenever entering/returning to chat or switching PA session.
    useEffect(() => {
      if (activeTab === 'chat') {
        chatForceScrollRef.current = true
        chatStickBottomRef.current = true
      }
    }, [activeTab, activePaSessionId])

    // Auto-scroll to bottom on initial history load, returning to chat, or streaming updates when pinned.
    useEffect(() => {
      const el = chatScrollRef.current
      if (!el || activeTab !== 'chat') return
      if (restoreScroll.current !== null && streamEvents.length) {
        el.scrollTop = restoreScroll.current
        restoreScroll.current = null
        chatForceScrollRef.current = chatStickBottomRef.current = false
        return
      }
      const force = chatForceScrollRef.current || chatStickBottomRef.current
      if (!shouldPaAutoScrollToBottom({
        force,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      })) return
      const snapToBottom = () => {
        const node = chatScrollRef.current
        if (!node) return
        node.scrollTop = node.scrollHeight
      }
      snapToBottom()
      const frame = requestAnimationFrame(() => {
        snapToBottom()
        if (timelineTurns.length > 0) chatForceScrollRef.current = false
      })
      return () => cancelAnimationFrame(frame)
    }, [timelineTurns.length, streamEvents.length, localMessages.length, activeTab, activePaSessionId, reply.quote])

    // Auto-resize composer textarea cleanly.
    useEffect(() => {
      const el = textareaRef.current
      if (!el) return
      el.style.height = 'auto'
      el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`
    }, [draft])

    // Cleanup voice recognition on unmount.
    useEffect(() => () => {
      voiceRunRef.current?.stop?.()
      voiceRunRef.current?.dispose?.()
      voiceRunRef.current = null
    }, [])

    const loadAll = useCallback(async (status = proposalFilter) => {
      try {
        const [stateRes, propRes, profRes, revRes, decRes] = await Promise.all([
          paRequest('/state'),
          paRequest(`/proposals?status=${encodeURIComponent(status)}`),
          paRequest('/profile').catch(() => ({ data: null })),
          paRequest('/revisions').catch(() => ({ data: null })),
          paRequest('/decisions').catch(() => ({ data: null })),
        ])
        const nextProposals = Array.isArray(propRes.data?.proposals) ? propRes.data.proposals : []
        const nextRevisions = Array.isArray(revRes?.data?.revisions) ? [...revRes.data.revisions].reverse() : null
        const nextPromotions = Array.isArray(decRes?.data?.policies)
          ? decRes.data.policies.filter(row => row?.promotable === true)
          : []
        setPaState(stateRes.data)
        setProposals(nextProposals)
        setPromotions(nextPromotions)
        if (profRes?.data) setProfile(profRes.data)
        if (nextRevisions !== null) setRevisions(nextRevisions)
        setUnavailable(false)
        publishPaSummary({ state: stateRes.data, config: null, ...(profRes?.data ? { profile: profRes.data } : {}), unavailable: false, loaded: true })
        return { state: stateRes.data, proposals: nextProposals, profile: profRes?.data ?? null, revisions: nextRevisions ?? [] }
      } catch (error) {
        if (error?.status === 404 || !error?.status) {
          setUnavailable(true)
          publishPaSummary({ unavailable: true, loaded: true })
        } else {
          setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return null
      } finally {
        setLoading(false)
      }
    }, [proposalFilter])

    useEffect(() => {
      void loadAll(proposalFilter)
    }, [proposalFilter, loadAll])

    // Lightweight state poll when first message dispatched without session_id yet.
    useEffect(() => {
      if (!awaitingCursor || activePaSessionId) return
      let cancelled = false
      let attempts = 0
      let timer
      const poll = async () => {
        if (cancelled || attempts >= 20) {
          if (!cancelled) setAwaitingCursor(false)
          return
        }
        attempts++
        try {
          const { data } = await paRequest('/state')
          if (cancelled) return
          setPaState(data)
          publishPaSummary({ state: data, unavailable: false, loaded: true })
          if (resolvePaSessionId(data, null)) {
            setAwaitingCursor(false)
            return
          }
        } catch { /* ignore transient poll errors */ }
        if (!cancelled) timer = setTimeout(poll, 1500)
      }
      timer = setTimeout(poll, 1500)
      return () => { cancelled = true; clearTimeout(timer) }
    }, [awaitingCursor, activePaSessionId])

    const applyRuntimeUpdate = async ({ backendKey, model, reasoningEffort }) => {
      if (runtimeBusy) return
      const payload = buildPaRuntimeUpdateRequest({ backendKey, model, reasoningEffort })
      if (!payload.backend_key && !payload.model && !payload.reasoning_effort) return
      const prevBackend = selectedBackend
      const prevModel = selectedModel
      const prevEffort = selectedEffort
      if (payload.backend_key) setSelectedBackend(payload.backend_key)
      if (payload.model) setSelectedModel(payload.model)
      else if (payload.backend_key && payload.backend_key !== effectiveBackend) setSelectedModel('')
      if (payload.reasoning_effort) setSelectedEffort(payload.reasoning_effort)
      else if (payload.model && payload.model !== effectiveModel) setSelectedEffort('')
      else if (payload.backend_key && payload.backend_key !== effectiveBackend) setSelectedEffort('')
      setRuntimeBusy(true)
      setNotice(null)
      try {
        const { data } = await paRequest('/runtime', {
          method: 'PUT',
          body: payload,
        })
        const nextBackend = typeof data?.backend_key === 'string' && data.backend_key.trim() ? data.backend_key.trim() : (payload.backend_key || effectiveBackend)
        const nextModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : (payload.model || '')
        const nextEffort = typeof data?.reasoning_effort === 'string' && data.reasoning_effort.trim()
          ? data.reasoning_effort.trim()
          : (payload.reasoning_effort || '')
        const nextSessionId = normalizePaSessionId(data?.session_id)
        setSelectedBackend(nextBackend)
        setSelectedModel(nextModel)
        setSelectedEffort(nextEffort)
        setPaState(prev => {
          const updated = {
            ...(prev ?? {}),
            pa_state: {
              ...(prev?.pa_state ?? {}),
              backend_key: nextBackend,
              model: nextModel,
              reasoning_effort: nextEffort || null,
              ...(nextSessionId ? { active_session_cursor: nextSessionId } : {}),
            },
          }
          publishPaSummary({ state: updated })
          return updated
        })
        if (nextSessionId) {
          const nextReceipt = { ...(lastReceipt ?? {}), session_id: nextSessionId, session: null }
          setLastReceipt(nextReceipt)
          publishPaSummary({ lastReceipt: nextReceipt })
          setLocalMessages([])
        }
        if (data?.rotated && nextSessionId) {
          setNotice({ tone: 'info', text: kodeT('已切换至新 PA 会话，偏好与标准已保留。') })
        } else {
          setNotice({ tone: 'info', text: kodeT('运行时配置已更新。') })
        }
      } catch (error) {
        setSelectedBackend(prevBackend)
        setSelectedModel(prevModel)
        setSelectedEffort(prevEffort)
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRuntimeBusy(false)
      }
    }

    const sendMessage = async (overrideText = null, mode = isRunning ? 'queue' : undefined) => {
      const body = String(overrideText ?? draft).trim()
      const text = paQuotedPrompt(body, overrideText === null ? reply.quote : null)
      const attachments = overrideText === null ? files.items.map(item => item.ref) : []
      if ((!body && !attachments.length) || (attachments.length && files.blocked) || sendingRef.current || rotating) return
      if (attachments.length && !incognito && (paState?.devices?.length && !paState.devices.some(device => device.online && (!paState.pa_state?.primary_device_id || device.device_id === paState.pa_state.primary_device_id)))) {
        setNotice({ tone: 'warn', text: kodeT('主设备离线时暂不支持发送附件') })
        return
      }
      sendingRef.current = true
      setSubmitting(true)
      const clientMsgId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ctxProp = !incognito && overrideText === null && reply.quote?.itemRef?.proposalId
        ? { id: reply.quote.itemRef.proposalId } : null
      if (overrideText === null) { setDraft(''); reply.clear() }
      setLocalMessages(prev => [...prev, {
        id: clientMsgId,
        kind: 'message',
        role: 'user',
        text: [text, ...attachments.map(file => 'Attached file: ' + file.path)].filter(Boolean).join('\n'),
        proposalId: ctxProp?.id ?? null,
        ts: Date.now(),
      }])

      setNotice(null)
      try {
        const { data } = await sendPaSessionMessage(incognito, {
          attachments, mode, text, clientMsgId,
          contextProposalId: ctxProp?.id,
          targetDeviceId: targetDevice,
          backendKey: effectiveBackend || undefined,
          model: effectiveModel || undefined,
          reasoningEffort: effectiveEffort || undefined,
        })
        if (privateRef.current !== incognito) return
        if (!incognito && text) archiveComposerText('pa', text, 'sent')
        if (attachments.length) files.commit()
        if (data?.session?.steer_fallback) setNotice({ tone: 'info', text: kodeT('不支持插话，已排队') })
        if (incognito) { wakeStreamRef.current?.(); return }
        if (data?.session_id || data?.session) {
          setLastReceipt(data)
          publishPaSummary({ lastReceipt: data })
        }
        const resolvedId = resolvePaSessionId(paState, data)
        if (data?.status === 'queued_offline') {
          setLocalMessages(prev => [...prev, {
            id: `queued-${clientMsgId}`,
            kind: 'notice',
            role: 'pa',
            status: 'queued_offline',
            text: kodeT('当前主设备暂不可达，消息已进入离线队列，恢复在线后将自动派发。'),
          }])
        } else if (!resolvedId) {
          setAwaitingCursor(true)
        } else {
          wakeStreamRef.current?.()
        }
        void loadAll(proposalFilter)
      } catch (error) {
        if (privateRef.current !== incognito) return
        setLocalMessages(rows => rows.filter(row => row.id !== clientMsgId))
        if (overrideText === null) { setDraft(current => current || body); reply.restore() }
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        sendingRef.current = false
        setSubmitting(false)
      }
    }

    const interruptStream = async () => {
      if (!activePaSessionId) return
      try {
        await fetchHost('/api/kode/shared-session', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: activePaSessionId, kind: 'interrupt', payload: {} }),
        }, 'local')
        wakeStreamRef.current?.()
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      }
    }

    const toggleVoiceInput = async () => {
      if (voiceActive) {
        voiceRunRef.current?.stop?.()
        voiceRunRef.current?.dispose?.()
        voiceRunRef.current = null
        setVoiceActive(false)
        setVoiceStatus('')
        return
      }
      const field = textareaRef.current
      field?.focus()
      try {
        if (window.kodeDesktop?.dictate && field) {
          let timeout = 0
          const finish = () => {
            clearTimeout(timeout)
            field.removeEventListener('input', renew)
            field.removeEventListener('blur', finish)
            voiceRunRef.current = null
            setVoiceActive(false)
            setVoiceStatus('')
          }
          const renew = () => {
            clearTimeout(timeout)
            timeout = setTimeout(finish, 8000)
          }
          field.addEventListener('input', renew)
          field.addEventListener('blur', finish)
          voiceRunRef.current = { dispose: finish }
          setVoiceActive(true)
          setVoiceStatus(kodeT('系统听写已激活'))
          renew()
          await window.kodeDesktop.dictate()
          return
        }
        const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition
        if (!Speech) {
          setNotice({ tone: 'info', text: kodeT('请在输入框中使用系统听写快捷键') })
          return
        }
        const speech = new Speech()
        speech.lang = document.documentElement.lang || navigator.language
        speech.interimResults = true
        speech.continuous = true
        speech.onresult = event => {
          let confirmed = ''
          for (let index = event.resultIndex; index < event.results.length; index++) {
            if (event.results[index].isFinal) confirmed += event.results[index][0].transcript
          }
          if (confirmed) setDraft(prev => prev ? `${prev}${confirmed}` : confirmed)
        }
        speech.onerror = () => {
          voiceRunRef.current = null
          setVoiceActive(false)
          setVoiceStatus('')
          setNotice({ tone: 'warn', text: kodeT('听写未完成，请检查麦克风权限或使用系统听写快捷键') })
        }
        speech.onend = () => {
          voiceRunRef.current = null
          setVoiceActive(false)
          setVoiceStatus('')
        }
        voiceRunRef.current = speech
        setVoiceActive(true)
        setVoiceStatus(kodeT('正在聆听'))
        speech.start()
      } catch {
        voiceRunRef.current = null
        setVoiceActive(false)
        setVoiceStatus('')
        setNotice({ tone: 'warn', text: kodeT('听写未完成，请检查麦克风权限或使用系统听写快捷键') })
      }
    }

    const insertComposerSnippet = snippet => {
      const next = draft ? `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${snippet}` : snippet
      setDraft(next)
      setCaretPos(next.length)
      setMentionDismissedStart(null)
      setMentionActiveIdx(0)
      setPlusMenuOpen(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(next.length, next.length)
      })
    }

    const commandPartner = (partnerName, deviceId) => {
      const mention = `@${partnerName} `
      const next = draft.trim()
        ? `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${mention}`
        : mention
      if (deviceId) setTargetDevice(deviceId)
      setDraft(next)
      setCaretPos(next.length)
      setMentionDismissedStart(null)
      setActiveTab('chat')
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(next.length, next.length)
      })
    }

    useEffect(() => {
      const consume = () => {
        if (!pendingPaCommand || incognito) return
        const { name, deviceId } = pendingPaCommand
        pendingPaCommand = null
        commandPartner(name, deviceId)
      }
      consume()
      window.addEventListener?.('kode-pa-command', consume)
      return () => window.removeEventListener?.('kode-pa-command', consume)
    }, [incognito, draft])

    const toggleIncognito = async () => {
      if (submitting || rotating) return
      setRotating(true)
      try {
        if (incognito) {
          files.clear()
          await paRequest('/incognito/' + incognito, { method: 'DELETE' })
          privateRef.current = ''
          setIncognito('')
          publishPaSummary({ incognitoSessionId: null, incognitoRuntimeSessionId: null })
          const main = paMainRuntime(paSummarySnap, avatarContext?.sessions?.list?.getSnapshot?.()?.byId)
          const saved = mainDraft.current
          setDraft(saved?.draft ?? '')
          setLocalMessages(saved?.messages ?? [])
          restoreScroll.current = saved?.scroll ?? 0
          mainDraft.current = null
          setStreamEvents([])
          if (main && typeof openBotChat === 'function') await openBotChat(main)
        } else {
          const { data } = await paRequest('/incognito', { method: 'POST' })
          if (!data?.incognito_session_id) throw new Error(kodeT('服务暂不可用'))
          mainDraft.current = { draft, messages: localMessages, scroll: chatScrollRef.current?.scrollTop ?? 0 }
          privateRef.current = String(data.incognito_session_id)
          setIncognito(privateRef.current)
          publishPaSummary({
            incognitoSessionId: privateRef.current,
            incognitoRuntimeSessionId: data.incognito_runtime_session_id ? String(data.incognito_runtime_session_id) : null,
          })
          setDraft('')
          setLocalMessages([])
        }
        setQueue([])
        setStreamEvents([])
        setActiveTab('chat')
        setPlusMenuOpen(false)
        setNotice(null)
      } catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
      finally { setRotating(false) }
    }

    const saveTasteSlot = async (slotKey, value, overrideProfile = null, meta = null) => {
      setBusy(true)
      setMemoryNotice(null)
      setMemoryConflict(null)
      try {
        const latest = overrideProfile ?? profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: { ...buildTasteSlotUpdate(latest, slotKey, value), ...(meta ? { taste_meta: { [slotKey]: meta } } : {}) },
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('品位卡已保存。') })
        return true
      } catch (error) {
        if (error?.status === 409) {
          setMemoryConflict({
            kind: 'taste',
            slotKey,
            value,
            message: kodeT('偏好与标准已被其他设备更新，请刷新后重试。'),
          })
        } else {
          setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const saveDodRules = async (rules, overrideProfile = null) => {
      setBusy(true)
      setMemoryNotice(null)
      setMemoryConflict(null)
      try {
        const latest = overrideProfile ?? profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: { ...buildDodRulesUpdate(latest, rules), replace_dod: true },
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('验证规则已保存。') })
        return true
      } catch (error) {
        if (error?.status === 409) {
          setMemoryConflict({
            kind: 'dod',
            rules,
            message: kodeT('偏好与标准已被其他设备更新，请刷新后重试。'),
          })
        } else {
          setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const retryMemoryConflict = async () => {
      const pending = memoryConflict
      if (!pending || busy) return
      setMemoryConflict(null)
      setBusy(true)
      try {
        const fresh = await paRequest('/profile')
        if (fresh?.data) {
          setProfile(fresh.data)
          publishPaSummary({ profile: fresh.data })
        }
        setBusy(false)
        if (pending.kind === 'taste') {
          await saveTasteSlot(pending.slotKey, pending.value, fresh?.data ?? null)
        } else if (pending.kind === 'dod') {
          await saveDodRules(pending.rules, fresh?.data ?? null)
        }
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        setBusy(false)
      }
    }

    const revertRevision = async revisionId => {
      if (!revisionId || busy || revertingRevisionId) return
      setRevertingRevisionId(revisionId)
      setMemoryNotice(null)
      try {
        const { data } = await paRequest(`/revisions/${encodeURIComponent(revisionId)}/revert`, {
          method: 'POST',
        })
        const updated = data?.revision
        if (updated?.revision_id) {
          setRevisions(prev => prev.map(item => item.revision_id === updated.revision_id ? updated : item))
        }
        setMemoryNotice({ tone: 'info', text: kodeT('已回滚进化版本 {id}。', { id: revisionId }) })
        await loadAll(proposalFilter)
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRevertingRevisionId(null)
      }
    }

    const deleteEpisode = async id => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        await paRequest(`/profile/episodes/${encodeURIComponent(id)}`, { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const clearEpisodes = async () => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        await paRequest('/profile/episodes', { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
        setMemoryNotice({ tone: 'info', text: kodeT('蒸馏记录已清空。') })
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const devices = Array.isArray(paState?.devices) ? paState.devices : []
    const onlineCount = devices.filter(d => d.online).length
    const collabRows = useMemo(() => incognito ? [] : collectPaCollabTimeline(paState), [paState, incognito])
    const openCollabRow = row => {
      if (!row) return
      if (row.canOverride) { setActiveTab('inbox'); return }
      if (row.targetSessionId && typeof openBotChat === 'function') {
        void Promise.resolve(openBotChat(row.targetSessionId)).catch(() => {})
        return
      }
      setActiveTab('inbox')
      if (row.botName && typeof insertComposerSnippet === 'function') {
        insertComposerSnippet(`@${row.botName} `)
      }
    }
    const allMentionItems = useMemo(() => collectPaMentionItems(devices), [devices])
    const mentionTrigger = useMemo(() => findPaMentionTrigger(draft, caretPos), [draft, caretPos])
    const mentionOpen = !incognito && Boolean(mentionTrigger && mentionTrigger.start !== mentionDismissedStart)
    const [fileMentions, setFileMentions] = useState([])
    useEffect(() => {
      setFileMentions([])
      if (!mentionOpen || !activePaSessionId) return
      const controller = new AbortController()
      const query = mentionTrigger.query
      const dir = query.slice(0, query.lastIndexOf('/') + 1) || '.'
      const timer = setTimeout(async () => {
        try {
          const params = new URLSearchParams({ session_id: activePaSessionId, path: dir })
          const response = await fetchHost('/api/kode/fs/list?' + params, { signal: controller.signal }, 'local')
          if (!response.ok) return
          const { entries } = await response.json()
          if (controller.signal.aborted) return
          setFileMentions(entries.filter(entry => !entry.name.startsWith('.') && !/["\r\n]/.test(entry.name)).map(entry => {
            const fullPath = (dir === '.' ? '' : dir) + entry.name + (entry.kind === 'directory' ? '/' : '')
            return { kind: 'workspace', id: 'file:' + fullPath, label: entry.name, fullPath,
              insertText: /\s/.test(fullPath) ? '@"' + fullPath + '" ' : '@' + fullPath + ' ' }
          }))
        } catch { /* Directory listings are optional for headless sessions. */ }
      }, 150)
      return () => { clearTimeout(timer); controller.abort() }
    }, [mentionOpen, activePaSessionId, mentionTrigger?.query])
    const mentionItems = useMemo(
      () => mentionOpen ? [...filterPaMentionItems(allMentionItems, mentionTrigger?.query), ...filterPaMentionItems(fileMentions, mentionTrigger?.query).slice(0, 20)] : [],
      [mentionOpen, allMentionItems, fileMentions, mentionTrigger],
    )
    const mentionPartners = mentionItems.filter(item => item.kind === 'partner')
    const mentionWorkspaces = mentionItems.filter(item => item.kind === 'workspace')
    const clampedMentionIdx = mentionItems.length > 0 ? Math.min(mentionActiveIdx, mentionItems.length - 1) : 0

    const selectMentionItem = item => {
      if (!item) return
      const { nextText, nextCaret } = applyPaMentionSelection(draft, mentionTrigger, item)
      setDraft(nextText)
      setCaretPos(nextCaret)
      setMentionDismissedStart(null)
      setMentionActiveIdx(0)
      if (item.kind === 'partner' && item.deviceId) {
        setTargetDevice(item.deviceId)
      }
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(nextCaret, nextCaret)
      })
    }

    const paProposalIds = new Set(proposals.map(row => row.id))
    const localInboxTasks = (typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : [])
      .filter(task => !paProposalIds.has(task.id))
    const totalPendingCount = useActivity().data?.summary?.actionCount ?? paInboxReviewCount(unavailable ? null : paState, localInboxTasks)
    const paSummary = usePaSummary()
    const paIdentity = resolvePaIdentity(paState ?? paSummary.state, paSummary.config)
    const paAvatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(paIdentity.avatar)) : { avatars: [], loaded: false }
    const [paBgDisplay] = typeof useBackgroundPreference === 'function' ? useBackgroundPreference() : ['still']
    const paArtwork = paBgDisplay !== 'off' && paIdentity.avatar
      ? ((typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(paAvatarLibrary?.avatars, paIdentity.avatar)
        : paAvatarLibrary?.avatars?.find?.(item => item.id === paIdentity.avatar || item.aliases?.includes(paIdentity.avatar))) ?? null)
      : null
    const paBgImage = typeof localArtworkUrl === 'function'
      ? localArtworkUrl(paArtwork?.background, typeof sceneBackgroundOptions === 'function' ? sceneBackgroundOptions() : undefined)
      : (paArtwork?.background ?? null)
    const paBgVideo = typeof localArtworkUrl === 'function' ? localArtworkUrl(paArtwork?.backgroundVideo) : (paArtwork?.backgroundVideo ?? null)
    const paHasScene = Boolean(!incognito && (paBgImage || paBgVideo))
    const paShowVideo = Boolean(paHasScene && paBgVideo && (paBgDisplay === 'motion' || !paBgImage))
    const paMotionActive = Boolean(paShowVideo && paBgDisplay === 'motion')
    const botNameFor = task => botsSnap?.data?.bots?.find(bot => bot.id === task.bot)?.name ?? task.bot ?? paIdentity.name
    const displayModelName = modelCatalog.options.find(opt => opt.id === (streamState.latestModel || effectiveModel))?.label
      || streamState.latestModel
      || effectiveModel
      || ''

    const subject = { ...paAsPartnerSubject(paSummary), main_session_id: activePaSessionId || 'pa', privateChat: !!incognito,
      summary: { ...paSummary, state: paState ?? paSummary.state }, openBoard: () => setActiveTab('kode-bot-settings'), openInbox: () => setActiveTab('inbox'), commandPartner }
    const reviewEvoProposal = async (parsed, action) => {
      if (!parsed?.id || evoBusyId) return
      setEvoBusyId(parsed.id)
      try {
        await paRequest(`/proposals/${encodeURIComponent(parsed.id)}/review`, {
          method: 'POST',
          body: paReviewPayload(action, parsed.version),
        })
        await loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setEvoBusyId('')
      }
    }
    const actHabitPromotion = async (policyId, action) => {
      if (!policyId || evoBusyId) return
      setEvoBusyId(policyId)
      try {
        await paRequest('/decisions', { method: 'POST', body: { action, policy_id: policyId } })
        await loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setEvoBusyId('')
      }
    }
    const streamEvoCards = !incognito && typeof parsePaEvolutionProposal === 'function'
      ? proposals.filter(row => parsePaEvolutionProposal(row))
      : []
    const renderFold = (_, props) => h('button', { type: 'button', onClick: props.onToggle }, props.label)
    return h('div', {
      className: incognito ? 'kode-pa-page is-incognito' : 'kode-pa-page',
      'data-kode-scene-motion': activeTab === 'chat' && paMotionActive ? '' : undefined,
    },
      h(PaSessionTransportAdapter, { bot: subject, activeTab, select: setActiveTab, busy: submitting || rotating || unavailable,
        toggle: toggleIncognito, panel: showPanel, togglePanel: () => setShowPanel(value => !value) }),
      incognito && activeTab === 'chat' && h('div', { className: 'kode-pa-incognito-banner' },
        kodeT('当前为无痕会话 · 不参与记忆提炼与活动记录，退出后自动清除')),

      notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'kode-pa-btn-txt', 'aria-label': kodeT('关闭提示'), onClick: () => setNotice(null) }, '×')),

      h('div', { className: 'kode-pa-body', style: { flexDirection: 'row' } },
        !incognito && activeTab === 'kode-bot-settings' && h(BotSettingsPage, { bot: subject, initialTab: 'board', data: botsSnap.data ?? { agents: [], bots: [] } }),
        !incognito && activeTab === 'trajectory' && h('section', { className: 'kode-pa-tab-scroll' },
          h(PaCollabTimelineList, { rows: collabRows, onOpen: openCollabRow, limit: 50 })),
        activeTab === 'chat' && h('section', {
          className: 'kode-pa-chat-panel',
          'data-empty': !timelineTurns.length,
          role: 'tabpanel',
          'aria-label': kodeT('对话'),
          'data-kode-scene': paHasScene ? '' : undefined,
          'data-kode-scene-motion': paMotionActive ? '' : undefined,
          style: paHasScene && paBgImage ? { '--kode-scene-image': `url(${JSON.stringify(paBgImage)})` } : undefined,
        },
          paShowVideo && typeof BackgroundVideo === 'function' && h('div', {
            className: 'kode-scene-video kode-pa-scene-video',
            'data-scene-mode': paBgDisplay === 'motion' ? 'motion' : 'still',
            'aria-hidden': true,
          }, h(BackgroundVideo, { key: paBgVideo, src: paBgVideo, poster: paBgImage, animate: paBgDisplay === 'motion', reuse: true })),
          unavailable
            ? h('div', { className: 'kode-pa-tab-scroll' },
                h('div', { className: 'kode-pa-tab-inner' },
                  h('div', { className: 'kode-pa-empty' },
                    h('h4', null, kodeT('PA 服务暂未就绪')),
                    h('p', null, kodeT('当前主机尚未启用 PA 接口，或服务正在启动中。你可以稍后重试。')),
                    h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => void loadAll(proposalFilter) }, kodeT('重新连接')))))
            : h(PaConversationBoundary, {
                fallback: h('div', { className: 'kode-pa-tab-scroll' },
                  h('div', { className: 'kode-pa-tab-inner' },
                    h('div', { className: 'kode-pa-empty' },
                      h('h4', null, kodeT('PA 对话视图恢复中')),
                      h('p', null, kodeT('对话流渲染遇到异常，请重新加载状态。')),
                      h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => void loadAll(proposalFilter) }, kodeT('重新连接'))))),
              },
              h(React.Fragment, null,
                h('div', {
                  className: 'kode-pa-chat-scroll',
                  ref: chatScrollRef,
                  'aria-live': 'polite',
                  onScroll: event => {
                    const node = event.currentTarget
                    chatStickBottomRef.current = shouldPaAutoScrollToBottom({
                      scrollTop: node.scrollTop,
                      clientHeight: node.clientHeight,
                      scrollHeight: node.scrollHeight,
                    })
                  },
                },
                  h(PaTurnRail, {
                    key: activePaSessionId, turns: timelineTurns, scrollRef: chatScrollRef,
                    privateMedia: incognito ? files.privateMedia : null,
                  }),
                  h('div', { className: 'kode-pa-chat-column' },
                    timelineTurns.length > 0
                      ? timelineTurns.map(turn => {
                          if (turn.kind === 'relay' && turn.relay.address?.includes('/kode:notice:')) {
                            const { event } = paDisplayInput(turn.relay.content)
                            if (event) return h(PaSystemEvent, { key: turn.id, event })
                          }
                          if (turn.kind === 'relay') return h(HistoricalRelay, { key: turn.id, sessions, allowRemote: true, relay: turn.relay, time: turn.ts })
                          if (turn.kind === 'user') {
                            const input = paDisplayInput(turn.text, turn.meta)
                            if (input.event) return h(PaSystemEvent, { key: turn.id, event: input.event })
                            if (!input.text) return null
                            const split = splitPaUserMessage(input.text, incognito ? files.privateMedia : null)
                            return h('div', { key: turn.id, className: 'kode-pa-turn-user' },
                              turn.proposalId && h('span', { className: 'kode-pa-user-prop-tag' }, kodeT('关联提案 #{id}', { id: turn.proposalId })),
                              split.attachments.length > 0 && h(AttachmentPreviews, {
                                attachments: split.attachments, side: 'user', sessionId: activePaSessionId,
                                renderFileIcon: item => h(FileTypeIcon, item.kind === 'directory' ? { kind: 'folder' } : { path: item.name }),
                              }),
                              split.text && h(UserMessageBubble, { className: 'kode-pa-user-bubble' }, h(PaQuotedBody, { text: split.text })),
                              split.text && h(PaQuoteAction, { text: split.text, author: kodeT('你'), insert: reply.insert }))
                          }
                          if (turn.kind === 'notice') {
                            return h('div', { key: turn.id, className: 'kode-pa-inline-notice', role: 'status' }, turn.text)
                          }
                          return h(PaAssistantTurn, {
                            onQuote: reply.insert, author: paIdentity.name,
                            key: turn.id,
                            turn,
                            sessionId: activePaSessionId,
                            addReference: file => setDraft(value => value + ' @"' + (file.path ?? file) + '" '),
                            fallbackModel: displayModelName,
                            busy,
                            onRetry: prompt => void sendMessage(prompt),
                          })
                        })
                      : incognito && typeof PaIncognitoEmptyState === 'function'
                        ? h(PaIncognitoEmptyState, { paName: paIdentity.name })
                        : h('div', { className: 'kode-pa-welcome-hero' },
                            h('h2', { className: 'kode-pa-welcome-title' },
                              h(PaAvatar, { avatar: paIdentity.avatar, size: 32, preview: true, orb: true }), paIdentity.name),
                            h('p', { className: 'kode-pa-welcome-sub' },
                              loading
                                ? kodeT('正在同步状态…')
                                : awaitingCursor
                                  ? kodeT('正在连接 PA 会话…')
                                  : kodeT('向 PA 下发任务、核对待拍板提案，或跨设备协调你的伙伴。')),
                            !incognito && h('div', { className: 'kode-pa-suggestions' },
                              ...PA_QUICK_SUGGESTIONS.map(item => h('button', {
                                key: item.id,
                                type: 'button',
                                className: 'kode-pa-suggestion-card',
                                disabled: busy,
                                onClick: () => void sendMessage(kodeT(item.prompt)),
                              },
                                h('span', { className: 'kode-pa-suggestion-title' }, kodeT(item.title)),
                                h('span', { className: 'kode-pa-suggestion-sub' }, kodeT(item.subtitle)))))),
                    !incognito && (promotions.length > 0 || streamEvoCards.length > 0) && h('div', { className: 'kode-pa-evo-stack', 'data-pa-stream-evo': '1' },
                      ...promotions.map(entry => typeof PaHabitPromotionCard === 'function' && h(PaHabitPromotionCard, {
                        key: entry.policy?.policy_id || entry.policy_id,
                        policy: entry,
                        busy: evoBusyId === (entry.policy?.policy_id || entry.policy_id),
                        onPromote: id => void actHabitPromotion(id, 'promote'),
                        onKeepReview: id => void actHabitPromotion(id, 'keep_review'),
                      })),
                      ...streamEvoCards.map(prop => typeof PaEvolutionApprovalCard === 'function' && h(PaEvolutionApprovalCard, {
                        key: prop.id,
                        proposal: prop,
                        revision: revisions.find(r => r.proposal_id === prop.id || r.revision_id === prop.id) || null,
                        busy: evoBusyId === prop.id || revertingRevisionId === prop.id,
                        onApprove: parsed => void reviewEvoProposal(parsed, 'approve_once'),
                        onReject: parsed => void reviewEvoProposal(parsed, 'ignore_demote'),
                        onRevert: id => void revertRevision(id),
                        onDiscuss: parsed => reply.insert({
                          text: [parsed.title, parsed.evidence].filter(Boolean).join('\n'),
                          author: paIdentity.name,
                          itemRef: { proposalId: parsed.id, title: parsed.title },
                        }),
                      }))),
                    compact && h('div', { className: 'kode-pa-compact-row', 'data-phase': compact.phase },
                      h('details', null, h('summary', null, compact.phase === 'reinjected' ? kodeT('已恢复上下文') : compact.phase === 'degraded' ? kodeT('恢复失败') : kodeT('正在整理上下文')),
                        h('small', null, paFormatClock(compact.at_ms), ' · ', compact.summary)),
                      compact.phase === 'degraded' && h('button', { className: 'kode-pa-btn-sec', onClick: () => void paRequest('/reconcile', { method: 'POST' }).then(() => loadAll(proposalFilter)).catch(error => setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })) }, kodeT('重试重注'))))),

                // Native DSH Composer Dock
                h('div', { className: 'kode-pa-composer-dock' },
                  !incognito && paOfflineQueueCount(paState) > 0 && h('small', { role: 'status' },
                    kodeT('{n} 条消息离线排队中，主设备恢复在线后自动派发', { n: paOfflineQueueCount(paState) })),
                  !incognito && queue.length > 0 && h(PaQueueDock, { queue, queueAction }),
                  h(ComposerShell, { files },
                    h(PaQuotePreview, reply),
                    mentionOpen && h('div', {
                      className: 'kode-pa-mention-popover',
                      role: 'listbox',
                      'aria-label': kodeT('提及伙伴或工作区'),
                    },
                      mentionItems.length > 0
                        ? h(React.Fragment, null,
                            mentionPartners.length > 0 && h('div', { className: 'kode-pa-mention-section' }, kodeT('伙伴')),
                            ...mentionPartners.map(item => {
                              const idx = mentionItems.indexOf(item)
                              const selected = idx === clampedMentionIdx
                              const dotCls = !item.online ? 'offline' : item.status === 'busy' ? 'amber' : ''
                              return h('button', {
                                key: item.id,
                                type: 'button',
                                role: 'option',
                                className: 'kode-pa-mention-item',
                                'aria-selected': selected,
                                'data-mention-id': item.id,
                                onMouseEnter: () => setMentionActiveIdx(idx),
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => selectMentionItem(item),
                              },
                                h('div', { className: 'kode-pa-mention-main' },
                                  h('div', { className: 'kode-pa-mention-head' },
                                    h('span', { className: `kode-pa-dot ${dotCls}`.trim() }),
                                    h('span', { className: 'kode-pa-mention-name' }, item.label),
                                    item.multiDevice && item.deviceId && h('span', { className: 'kode-pa-mention-device' }, `· ${item.deviceId}`)),
                                  item.tagline && h('div', { className: 'kode-pa-mention-tagline' }, item.tagline)),
                                h('span', { className: 'kode-pa-mention-meta' },
                                  item.busyTasks > 0
                                    ? kodeT('忙碌 · {n}', { n: item.busyTasks })
                                    : item.online ? kodeT('待命') : kodeT('离线')))
                            }),
                            mentionWorkspaces.length > 0 && h('div', { className: 'kode-pa-mention-section' }, kodeT('工作区')),
                            ...mentionWorkspaces.map(item => {
                              const idx = mentionItems.indexOf(item)
                              const selected = idx === clampedMentionIdx
                              return h('button', {
                                key: item.id,
                                type: 'button',
                                role: 'option',
                                className: 'kode-pa-mention-item',
                                'aria-selected': selected,
                                'data-mention-id': item.id,
                                onMouseEnter: () => setMentionActiveIdx(idx),
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => selectMentionItem(item),
                              },
                                h('div', { className: 'kode-pa-mention-main' },
                                  h('div', { className: 'kode-pa-mention-head' },
                                    h('span', { className: 'kode-pa-mention-name' }, item.label),
                                    item.multiDevice && item.deviceId && h('span', { className: 'kode-pa-mention-device' }, `· ${item.deviceId}`)),
                                  item.fullPath && item.fullPath !== item.label && h('div', { className: 'kode-pa-mention-tagline' }, item.fullPath)),
                                h('span', { className: 'kode-pa-mention-meta' }, kodeT('工作区')))
                            }))
                        : h('div', { className: 'kode-pa-mention-empty' }, kodeT('未找到匹配的伙伴或工作区'))),
                    h('textarea', {
                      ref: textareaRef,
                      className: 'kode-pa-textarea',
                      value: draft,
                      placeholder: incognito ? kodeT('无痕会话') : kodeT('向 PA 下发任务、核对待拍板提案或跨设备协调，/ 调用指令，@ 伙伴或工作区'),
                      onChange: event => {
                        const val = event.target.value
                        const pos = event.target.selectionStart ?? val.length
                        setDraft(val)
                        setCaretPos(pos)
                        setMentionDismissedStart(null)
                        setMentionActiveIdx(0)
                      },
                      onSelect: event => {
                        setCaretPos(event.target.selectionStart ?? draft.length)
                      },
                      onCompositionStart: composition.onCompositionStart,
                      onCompositionEnd: composition.onCompositionEnd,
                      onKeyDown: event => {
                        if (mentionOpen && !composition.isComposing(event)) {
                          if (event.key === 'ArrowDown' && mentionItems.length > 0) {
                            event.preventDefault()
                            setMentionActiveIdx(idx => (idx + 1) % mentionItems.length)
                            return
                          }
                          if (event.key === 'ArrowUp' && mentionItems.length > 0) {
                            event.preventDefault()
                            setMentionActiveIdx(idx => (idx - 1 + mentionItems.length) % mentionItems.length)
                            return
                          }
                          if (event.key === 'Escape') {
                            event.preventDefault()
                            setMentionDismissedStart(mentionTrigger?.start ?? null)
                            return
                          }
                        }
                        if (!incognito && !mentionOpen && !composition.isComposing(event) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                          const key = composerArrowName(event)
                          if (key === 'ArrowUp' || key === 'ArrowDown') {
                            const el = event.currentTarget
                            const step = composerRecallStep(recall.current, key === 'ArrowUp' ? 'up' : 'down', draft,
                              { start: el.selectionStart, end: el.selectionEnd }, () => composerRecallEntries('pa', [], draft))
                            recall.current = step.nav
                            if (step.text !== undefined) {
                              event.preventDefault()
                              setDraft(step.text)
                              requestAnimationFrame(() => el.setSelectionRange(step.text.length, step.text.length))
                              return
                            }
                          }
                        }
                        // Do not preventDefault on a composing Enter: the IME
                        // needs it to commit the candidate into the textarea.
                        if (!composerShouldSubmitOnEnter(event, composition)) return
                        if (mentionOpen && mentionItems.length > 0) {
                          event.preventDefault()
                          selectMentionItem(mentionItems[clampedMentionIdx])
                          return
                        }
                        event.preventDefault()
                        void sendMessage(null, isRunning && (event.metaKey || event.ctrlKey) ? 'steer' : undefined)
                      },
                    }),
                    h('div', { className: 'kode-pa-comp-bar' },
                      h('div', { className: 'kode-pa-comp-left' },
                        h('input', { type: 'file', multiple: true, hidden: true, ref: picker, onChange: event => {
                          files.add(Array.from(event.target.files))
                          event.target.value = ''
                        } }),
                        h(PaPlusMenu, {
                          open: plusMenuOpen, setOpen: setPlusMenuOpen, incognito,
                          attach: () => picker.current?.click(), attachmentBusy: submitting || rotating,
                          insert: insertComposerSnippet, pending: totalPendingCount, online: onlineCount || devices.length,
                          backendCatalog, runtimeDisabled: runtimeBusy || unavailable,
                          switchBackend: backendKey => void applyRuntimeUpdate({ backendKey }),
                          manage: () => {
                            try { openSettings(avatarContext.slots, 'kode-agents') }
                            catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
                          },
                          devices, targetDevice, setTargetDevice,
                        })),

                      h('div', { className: 'kode-pa-comp-right' },
                        h(PaRuntimeMenu, {
                          'data-pa-runtime': 'model', 'aria-label': kodeT('切换模型'),
                          value: effectiveModel, fallback: kodeT('默认模型'), items: modelCatalog.options,
                          disabled: incognito || runtimeBusy || unavailable,
                          onSelect: model => void applyRuntimeUpdate({ backendKey: effectiveBackend || undefined, model }),
                        }),
                        h(PaRuntimeMenu, {
                          'data-pa-runtime': 'effort', 'aria-label': kodeT('推理强度'),
                          value: effectiveEffort, fallback: kodeT('默认'), items: effortCatalog.options,
                          disabled: incognito || runtimeBusy || unavailable,
                          onSelect: id => void applyRuntimeUpdate({ reasoningEffort: id || effortCatalog.defaultEffort }),
                        }),
                        voiceStatus && h('span', { className: 'kode-pa-voice-hint', role: 'status' }, voiceStatus),
                        h('button', {
                          type: 'button',
                          className: 'kode-pa-comp-icon-btn borderless',
                          title: voiceActive ? kodeT('停止听写') : kodeT('语音输入'),
                          'aria-label': voiceActive ? kodeT('停止听写') : kodeT('语音输入'),
                          'aria-pressed': voiceActive,
                          onMouseDown: event => event.preventDefault(),
                          onClick: () => void toggleVoiceInput(),
                        }, typeof IconMicrophoneOutlineRegular !== 'undefined' && IconMicrophoneOutlineRegular
                          ? h(IconMicrophoneOutlineRegular, { size: 17 })
                          : h(IconMicrophoneOutlineRegular, { size: 16 })),
                        isRunning && h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn stop',
                              title: kodeT('停止生成'),
                              'aria-label': kodeT('停止生成'),
                              onClick: () => void interruptStream(),
                            }, h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'currentColor', 'aria-hidden': true },
                              h('rect', { x: 2, y: 2, width: 8, height: 8, rx: 1.5 })))
                          , h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn',
                              title: isRunning ? kodeT('排队发送') : kodeT('发送'),
                              'aria-label': isRunning ? kodeT('排队发送') : kodeT('发送'),
                              disabled: submitting || files.blocked || (!draft.trim() && !files.items.length),
                              onClick: () => void sendMessage(),
                            }, h(IconPaperPlaneOutlineRegular, { size: 16 }))))))))),

        !incognito && activeTab === 'inbox' && h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('收件箱') },
          h(UnifiedActivityFeed, { embedded: true, openSession: openBotChat, proposals, reload: loadAll })),

        !incognito && activeTab === 'partners' && h(BotSettingsPage, { bot: subject, initialTab: 'board', data: botsSnap.data ?? { agents: [], bots: [] } }),
        !incognito && showPanel && activeTab === 'chat' && h('aside', { 'data-session-panel': '', style: { width: 'min(34%, 320px)', overflow: 'auto', padding: 12 } },
          h('button', { className: 'kode-pa-btn-txt', type: 'button', onClick: () => setActiveTab('inbox') }, kodeT('收件箱'), ' · ', totalPendingCount),
          h(PaPanelBoard, { bot: subject, renderFactorySlot: renderFold }),
          h(PaPanelPartners, { bot: subject, roster: botsSnap.data, renderFactorySlot: renderFold })),
        // Tab 4: Memory (Profile Version, Stage 3 Revisions, 8-slot Taste Profile, DoD Rules, Active Threads, Distilled Episodes)
        !incognito && activeTab === 'alter' && h(PaAlterPanel, { refresh: loadAll }),
        !incognito && activeTab === 'memory' && h(PaMemoryPanel, {
          profile,
          revisions,
          revertingRevisionId,
          conflict: memoryConflict,
          busy,
          notice: memoryNotice,
          onRetryConflict: retryMemoryConflict,
          onDismissConflict: () => setMemoryConflict(null),
          onRevertRevision: revertRevision,
          onSaveTaste: saveTasteSlot,
          onSaveDod: saveDodRules,
          onDeleteEpisode: deleteEpisode,
          onClearEpisodes: clearEpisodes,
        })))
  }

  // @include pa-privacy.js
