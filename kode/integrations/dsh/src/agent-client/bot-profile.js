  // Bots ("伙伴"): named agents shared with Kode. A bot's contact opens its
  // main conversation; the first message starts it with the bot's persona.
  const BOT_CEILINGS = [{ value: 'plan', label: '只做计划' }, { value: 'default', label: '改动前询问' }, { value: 'acceptEdits', label: '可以改文件' }, { value: 'bypassPermissions', label: '完全访问' }]
  async function botsCall(body) {
    const response = await fetchHost('/api/kode/bots', body ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin', cache: 'no-store' })
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '伙伴暂不可用')
    if (body && body.action !== 'resolve_workspace_path' && kodeEmbedded()) window.kodeHost?.request('bots-changed')
    return value
  }
  // One roster for the sidebar section and the Bots page.
  let botsSnapshot = { data: null, error: '' }, botsPending
  const botsListeners = new Set()
  const botsStore = { subscribe: fn => { botsListeners.add(fn); return () => botsListeners.delete(fn) }, getSnapshot: () => botsSnapshot }
  // A cold host answers with the roster first and fills the session directory,
  // watches and connectors in the background. Poll for the complete view
  // briefly instead of holding the sidebar empty behind those reads.
  let botsPartialTimer, botsPartialAttempts = 0
  const MAX_BOTS_PARTIAL_POLLS = 40
  function stopBotsPartialPoll() {
    botsPartialAttempts = 0
    if (botsPartialTimer) { clearTimeout(botsPartialTimer); botsPartialTimer = undefined }
  }
  function followBotsPartial() {
    if (botsPartialTimer || botsPartialAttempts >= MAX_BOTS_PARTIAL_POLLS) return
    botsPartialAttempts++
    botsPartialTimer = setTimeout(() => {
      botsPartialTimer = undefined
      void refreshBots()
    }, Math.min(400 + botsPartialAttempts * 200, 2000))
  }
  function publishBots(next) {
    botsSnapshot = next
    if (!next.data?.partial) stopBotsPartialPoll()
    for (const listener of botsListeners) listener()
    if (next.data?.partial) followBotsPartial()
  }
  async function refreshBots() {
    if (botsPending) return botsPending
    botsPending = botsCall().then(data => publishBots({ data, error: '' }), error => publishBots({ ...botsSnapshot, error: error.message })).finally(() => { botsPending = undefined })
    return botsPending
  }
  // Real-time partner notification badges. Both events carry absolute counts, so a
  // partner missing from a snapshot reads as zero. An older transport has no
  // `onBotNotifications`; the roster poll keeps working either way.
  const unreadCount = value => Math.max(0, Math.trunc(Number(value)) || 0)
  /** Apply one pushed event to the published roster. Returns whether anything changed. */
  function applyBotNotificationEvent(event) {
    const data = botsSnapshot.data, bots = data?.bots
    if (!bots?.length) return false
    if (event?.kind === 'bot-notifications-updated') {
      const id = event.bot
      if (!bots.some(row => row.id === id)) return false
      const count = unreadCount(event.notification_unread)
      if (bots.find(row => row.id === id)?.notification_unread === count) return false
      publishBots({ ...botsSnapshot, data: { ...data, bots: bots.map(row => row.id === id ? { ...row, notification_unread: count } : row) } })
      return true
    }
    if (event?.kind === 'bot-notifications-snapshot') {
      const unread = event.unread_by_bot ?? {}
      let changed = false
      const next = bots.map(row => {
        const count = unreadCount(unread?.[row.id])
        if (row.notification_unread === count) return row
        changed = true
        return { ...row, notification_unread: count }
      })
      if (!changed) return false
      publishBots({ ...botsSnapshot, data: { ...data, bots: next } })
      return true
    }
    return false
  }
  let botNotificationsCleanup
  /** Subscribe once; a transport without the method is simply not subscribed. */
  function followBotNotifications() {
    if (botNotificationsCleanup) return botNotificationsCleanup
    const service = avatarContext?.get?.('kodeNotifications') ?? avatarContext?.kodeNotifications
    if (typeof service?.onBotNotifications !== 'function') return undefined
    // System-notification clicks are routed by the transport; this only keeps the badge live.
    botNotificationsCleanup = service.onBotNotifications((host, event) => {
      if (host && host !== 'local') return
      applyBotNotificationEvent(event)
    }) ?? undefined
    return botNotificationsCleanup
  }
  // Avatars change outside this view (Kode settings, a generation session,
  // another window): a bot wearing one the library has not seen reloads it,
  // and coming back to the window rereads both the roster and the library.
  let botsWatchingFocus = false, botsFocusAt = 0, botsCatalogCleanup, botsCatalogTimer
  function followBotsFreshness() {
    if (!botsWatchingFocus) {
      botsWatchingFocus = true
      const reread = () => {
        if (document.hidden || Date.now() - botsFocusAt < 5000) return
        botsFocusAt = Date.now()
        void refreshBots()
        void loadAvatars(true)
      }
      window.addEventListener?.('focus', reread)
      document.addEventListener?.('visibilitychange', reread)
    }
    const list = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list : undefined
    if (list?.subscribe && !botsCatalogCleanup) {
      let seenKey = Object.keys(list.getSnapshot?.()?.byId ?? {}).sort().join('\0')
      botsCatalogCleanup = list.subscribe(() => {
        const nextKey = Object.keys(list.getSnapshot?.()?.byId ?? {}).sort().join('\0')
        if (nextKey === seenKey) return
        seenKey = nextKey
        clearTimeout(botsCatalogTimer)
        botsCatalogTimer = setTimeout(() => { botsCatalogTimer = undefined; void refreshBots() }, 200)
      })
    }
  }
  botsListeners.add(() => {
    const bots = botsSnapshot.data?.bots ?? []
    if (avatarSnapshot.loaded && !avatarPending && bots.some(bot => bot.avatar && !avatarSnapshot.avatars.some(row => row.id === bot.avatar || row.aliases?.includes(bot.avatar)))) void loadAvatars(true)
  })
  // Rows that only decorate a session read the roster without fetching it;
  // the sidebar's 伙伴 group keeps it fresh.
  function useBotsData() { return useSyncExternalStore(botsStore.subscribe, botsStore.getSnapshot).data }
  function useBots() {
    const snapshot = useSyncExternalStore(botsStore.subscribe, botsStore.getSnapshot)
    useEffect(() => { followBotsFreshness(); followBotNotifications(); void refreshBots() }, [])
    return snapshot
  }
  // Lucide Heart, Users and Plug, rendered at the sidebar's native icon size.
  const companionIcon = size => navIcon(size, h('path', { d: 'M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5' }))
  const teamIcon = size => navIcon(size, h('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 3.128a4 4 0 0 1 0 7.744 M22 21v-2a4 4 0 0 0-3-3.87' }), h('circle', { cx: 9, cy: 7, r: 4 }))
  const navigationStrokeOn24Grid = navigationStrokeWidth * 24 / sidebarIconSize
  function navIcon(size = sidebarIconSize, ...children) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: navigationStrokeWidth * 24 / size, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, ...children)
  }
  // Lucide Pin (ISC), https://lucide.dev/icons/pin — the sidebar's own stroke weight.
  const IconPinGlyph = ({ size = sidebarIconSize } = {}) => navIcon(size, h('path', { d: 'M12 17v5' }), h('path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z' }))
  const pluginMask = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="1 1 22 22" fill="none" stroke="black" stroke-width="${navigationStrokeWidth * 22 / sidebarIconSize}" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5 M15 8V2 M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z M9 8V2"/></svg>`)
  // Lucide Timer (ISC), https://lucide.dev/icons/timer
  const automationMask = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="${navigationStrokeOn24Grid}" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15.5" y1="13" y2="9.5"/><circle cx="12" cy="13" r="9"/></svg>`)
  function BotsNavGlyph({ size } = {}) {
    return h('span', { className: 'kode-bots-glyph', 'aria-hidden': true },
      h('span', { className: 'kode-bots-heart' }, companionIcon(size)),
      h('span', { className: 'kode-bots-chevron' }, h(IconChevronDownOutlineRegular, { size })))
  }
  function openBotStart(id) {
    requestedBotStart = id
    openBotsPage?.()
    window.dispatchEvent(new CustomEvent('kode-bot-start'))
  }
  // Sidebar nameplate & card banner presets.
  const BOT_BANNER_PRESETS = [
    { id: 'preset:blurple', label: '靛蓝星云', css: 'linear-gradient(105deg, rgba(88,101,242,.22) 0%, rgba(88,101,242,.42) 52%, rgba(168,85,247,.52) 100%)' },
    { id: 'preset:aurora', label: '极光青翠', css: 'linear-gradient(105deg, rgba(16,185,129,.18) 0%, rgba(20,184,166,.36) 55%, rgba(56,189,248,.48) 100%)' },
    { id: 'preset:cyber', label: '霓虹赛博', css: 'linear-gradient(105deg, rgba(236,72,153,.20) 0%, rgba(139,92,246,.42) 55%, rgba(34,211,238,.48) 100%)' },
    { id: 'preset:sunset', label: '日落琥珀', css: 'linear-gradient(105deg, rgba(249,115,22,.18) 0%, rgba(244,63,94,.38) 55%, rgba(168,85,247,.44) 100%)' },
    { id: 'preset:forest', label: '幽林翡翠', css: 'linear-gradient(105deg, rgba(34,197,94,.16) 0%, rgba(16,185,129,.34) 55%, rgba(5,150,105,.46) 100%)' },
    { id: 'preset:sakura', label: '樱花暮粉', css: 'linear-gradient(105deg, rgba(244,114,182,.18) 0%, rgba(251,113,133,.36) 55%, rgba(192,132,252,.44) 100%)' },
    { id: 'preset:ocean', label: '深海湛蓝', css: 'linear-gradient(105deg, rgba(37,99,235,.20) 0%, rgba(14,165,233,.36) 55%, rgba(6,182,212,.48) 100%)' },
    { id: 'preset:amber', label: '鎏金暖阳', css: 'linear-gradient(105deg, rgba(245,158,11,.18) 0%, rgba(234,88,12,.34) 55%, rgba(217,119,6,.46) 100%)' },
  ]
  const BOTS_COLLAPSED_KEY = 'kode.dsh.botsCollapsed'
  let botsCollapsed = (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem(BOTS_COLLAPSED_KEY) === '1' } catch { return false } })()
  const botsCollapseListeners = new Set()
  const botsCollapseStore = { subscribe: fn => { botsCollapseListeners.add(fn); return () => botsCollapseListeners.delete(fn) }, getSnapshot: () => botsCollapsed }
  function setBotsCollapsed(next) {
    botsCollapsed = Boolean(next)
    try { localStorage?.setItem(BOTS_COLLAPSED_KEY, botsCollapsed ? '1' : '0') } catch { /* ignore */ }
    for (const listener of botsCollapseListeners) listener()
  }
  function useBotsCollapsed() { return useSyncExternalStore(botsCollapseStore.subscribe, botsCollapseStore.getSnapshot) }
  // Sidebar display style: `sections` (方案二, explicit pinned/regular sections with rich two-line
  // cards) or `rail` (方案三, a horizontal pinned avatar rail above a compact time-ordered list).
  const BOTS_STYLE_KEY = 'kode.dsh.botsSidebarStyle'
  const BOTS_STYLES = ['sections', 'rail']
  let botsSidebarStyle = (() => { try { const value = typeof localStorage !== 'undefined' ? localStorage.getItem(BOTS_STYLE_KEY) : null; return BOTS_STYLES.includes(value) ? value : 'sections' } catch { return 'sections' } })()
  const botsStyleListeners = new Set()
  const botsStyleStore = { subscribe: fn => { botsStyleListeners.add(fn); return () => botsStyleListeners.delete(fn) }, getSnapshot: () => botsSidebarStyle }
  function setBotsSidebarStyle(next) {
    botsSidebarStyle = BOTS_STYLES.includes(next) ? next : 'sections'
    try { localStorage?.setItem(BOTS_STYLE_KEY, botsSidebarStyle) } catch { /* ignore */ }
    for (const listener of botsStyleListeners) listener()
  }
  function toggleBotsSidebarStyle() { setBotsSidebarStyle(botsSidebarStyle === 'sections' ? 'rail' : 'sections') }
  function useBotsSidebarStyle() { return useSyncExternalStore(botsStyleStore.subscribe, botsStyleStore.getSnapshot) }
  // Pinned bots. The roster's own `pinned` field wins whenever the backend returns it;
  // until then the sidebar keeps the choice locally so the entry works either way.
  const BOTS_PINNED_KEY = 'kode.dsh.botsPinned'
  let botsLocalPins = (() => { try { const value = JSON.parse(localStorage?.getItem(BOTS_PINNED_KEY) ?? '[]'); return Array.isArray(value) ? value.filter(id => typeof id === 'string') : [] } catch { return [] } })()
  const botsPinListeners = new Set()
  const botsPinStore = { subscribe: fn => { botsPinListeners.add(fn); return () => botsPinListeners.delete(fn) }, getSnapshot: () => botsLocalPins }
  function setBotLocalPinned(id, pinned) {
    const next = pinned ? [...new Set([...botsLocalPins, id])] : botsLocalPins.filter(row => row !== id)
    if (next.length === botsLocalPins.length && next.every((row, index) => row === botsLocalPins[index])) return
    botsLocalPins = next
    try { localStorage?.setItem(BOTS_PINNED_KEY, JSON.stringify(next)) } catch { /* ignore */ }
    for (const listener of botsPinListeners) listener()
  }
  function useBotsLocalPins() { return useSyncExternalStore(botsPinStore.subscribe, botsPinStore.getSnapshot) }
  function botIsPinned(bot, localPins) {
    if (typeof bot?.pinned === 'boolean') return bot.pinned
    return (localPins ?? botsLocalPins).includes(bot?.id)
  }
  /** 2A: pinning is a server action. The local pin only covers services without `set_pinned`. */
  function setBotPinned(bot, pinned) {
    if (!bot?.id) return
    setBotLocalPinned(bot.id, pinned)
    void botsCall({ action: 'set_pinned', id: bot.id, pinned })
      .then(value => {
        const saved = value?.bots?.find?.(row => row.id === bot.id)
        // Once the service owns the field, the local copy must not outlive it.
        if (typeof saved?.pinned === 'boolean') setBotLocalPinned(bot.id, false)
        if (value?.bots) publishBots({ data: value, error: '' })
      })
      .catch(() => { /* An older service has no set_pinned; the local pin keeps working. */ })
  }
  /** Latest activity across the bot's sessions, falling back to the roster's own stamp. */
  function botLastActiveAt(bot) {
    const stamps = [bot?.last_active_at, bot?.updated_at, ...(bot?.sessions ?? []).map(row => row?.last_active_at ?? row?.updated_at)]
      .map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0)
    return stamps.length ? Math.max(...stamps) : 0
  }
  function botShortTime(at) {
    if (!at) return ''
    const date = new Date(at), now = new Date()
    const sameDay = date.toDateString() === now.toDateString()
    if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1)
    if (date.toDateString() === yesterday.toDateString()) return kodeT('昨天')
    return date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })
  }
  /** One line of the most recent conversation: the server preview, else an older preview field, else the main session's title. */
  function botLastSnippet(bot, catalogById) {
    const preview = bot?.last_message_preview
    if (preview && typeof preview.text === 'string' && preview.text.trim()) {
      const text = preview.text.trim()
      return preview.role === 'user' ? kodeT('你：{text}', { text }) : text
    }
    const legacy = [bot?.last_message, bot?.last_preview, bot?.preview, bot?.snippet].find(value => typeof value === 'string' && value.trim())
    if (legacy) return legacy.trim()
    const main = bot?.main_session_id ? catalogById?.[bot.main_session_id] : undefined
    const title = main?.title ?? main?.projections?.values?.title ?? (bot?.sessions ?? []).find(row => row.id === bot?.main_session_id)?.title
    return typeof title === 'string' && title.trim() ? title.trim() : (bot?.tagline ?? '')
  }
  /** Everything waiting for you across bots: plans, drafted messages, tasks
   *  and runs that need you. */
  function inboxItems(watches) {
    if (!watches) return []
    const tasks = (watches.tasks ?? []).filter(task => task.status === 'needs_user').map(task => ({ key: task.id, kind: task.kind, bot: task.bot, time: task.updated, task }))
    const runs = (watches.runs ?? []).filter(run => run.status === 'needs_user').map(run => ({ key: run.id, kind: 'run', bot: run.bot, time: run.started, run }))
    return [...tasks, ...runs].sort((a, b) => b.time - a.time)
  }
  function useSessionStatuses() {
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    return useSyncExternalStore(source?.subscribe ?? emptyAvatarSubscribe, source?.getSnapshot ?? emptyAvatarSnapshot)
  }
  /** Unread bot notifications, only when the roster or the notification feed
   *  carries an explicit unread field. A child session finishing on its own
   *  never raises a badge. */
  function explicitUnread(value) {
    const count = Number(value)
    return Number.isFinite(count) && count > 0 ? count : 0
  }
  function botNotificationUnread(bot, watches) {
    return Math.max(
      explicitUnread(bot?.notification_unread),
      explicitUnread(bot?.unread_notifications),
      explicitUnread(watches?.notification_unread?.[bot?.id]),
      explicitUnread(watches?.unread_notifications?.[bot?.id]),
    )
  }
  /** 3A: opening a partner clears all of its unread notifications on the server. */
  const markingRead = new Set()
  function markBotNotificationsRead(bot) {
    if (!bot?.id || markingRead.has(bot.id) || botNotificationUnread(bot) <= 0) return
    markingRead.add(bot.id)
    void botsCall({ action: 'mark_notifications_read', id: bot.id })
      .then(value => { if (value?.bots) publishBots({ data: value, error: '' }) })
      .catch(() => { /* The badge stays until the service confirms; the next open retries. */ })
      .finally(() => markingRead.delete(bot.id))
  }
  /** The bot's sessions waiting on you (approval, plan review, question), main first. */
  function botSessionIds(bot, catalogById) {
    const ids = [bot?.main_session_id, ...(bot?.sessions ?? []).map(row => row.id)].filter(Boolean)
    if (catalogById && typeof bot?.home === 'string' && bot.home) {
      const home = bot.home.replace(/\/+$/, '')
      for (const [id, row] of Object.entries(catalogById)) {
        if (!row || row.parentSessionId) continue
        const cwd = typeof row.cwd === 'string' ? row.cwd.replace(/\/+$/, '') : ''
        if (cwd && (cwd === home || cwd.startsWith(`${home}/`))) ids.push(id)
      }
    }
    return [...new Set(ids)]
  }
  function botPendingSessions(bot, statuses, catalogById) {
    const ids = botSessionIds(bot, catalogById)
    return ids.map(id => ({ id, kind: statuses?.get?.(id)?.pendingInteraction?.kind })).filter(row => pendingBadges[row.kind])
  }
  function BotsNavTrailing(props) {
    const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
    return snap.activeDeviceId ? null : h(LocalBotsNavTrailing, props)
  }

  function LocalBotsNavTrailing({ wide = true, openSession } = {}) {
    const collapsed = useBotsCollapsed()
    const style = useBotsSidebarStyle()
    const { data, error } = useBots()
    const watches = useWatches().data
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const catalog = avatarContext?.sessions?.list
    const readStatuses = () => source?.getSnapshot?.() ?? emptyAvatarStatuses
    const readCatalog = () => catalog?.getSnapshot?.()?.byId
    const subscribe = listener => {
      const a = source?.subscribe?.(listener), b = catalog?.subscribe?.(listener)
      return () => { a?.(); b?.() }
    }
    // The sidebar badges only depend on unread/pending facts for the roster.
    // Native list updates for unrelated sessions no longer rerender the nest.
    useSyncExternalStore(subscribe, () => {
      const statuses = readStatuses(), rows = readCatalog()
      return JSON.stringify((data?.bots ?? []).map(bot => [bot.id, botNotificationUnread(bot, watches), botPendingSessions(bot, statuses, rows)]))
    })
    const statuses = readStatuses(), catalogById = readCatalog()
    const totalUnseen = (data?.bots ?? []).reduce((sum, bot) => sum + botNotificationUnread(bot, watches), 0)
    const pending = (data?.bots ?? []).flatMap(bot => botPendingSessions(bot, statuses, catalogById))
    const pendingBadge = pending.length > 0 && h(PendingBadge, { kind: pending[0].kind, count: pending.length })
    const anchor = useRef(null), [host, setHost] = useState(null)
    // The trailing slot declares whether the sidebar is wide. Mount the roster
    // next to the entry so its interactive rows sit outside the navigation button.
    useEffect(() => {
      if (!wide) return
      const entry = anchor.current?.closest('[class*="panelEntry"]')
      const row = anchor.current?.closest('button')
      if (!entry || !row) return
      const box = entry.ownerDocument.createElement('div')
      box.className = 'kode-bots-nest'
      entry.after(box)
      const toggle = event => {
        event.stopPropagation()
        setBotsCollapsed(!botsCollapseStore.getSnapshot())
      }
      row.addEventListener('click', toggle, true)
      const sync = () => row.setAttribute('aria-expanded', String(!botsCollapseStore.getSnapshot()))
      sync()
      const unsubscribe = botsCollapseStore.subscribe(sync)
      setHost({ box, entry })
      return () => {
        unsubscribe()
        row.removeEventListener('click', toggle, true)
        row.removeAttribute('aria-expanded')
        box.remove()
        setHost(null)
      }
    }, [wide])
    if (!wide) {
      return pendingBadge || (totalUnseen > 0
        ? h('span', { className: 'kode-bot-badge', title: kodeT('{n} 条伙伴通知', { n: totalUnseen }) }, totalUnseen > 99 ? '99+' : String(totalUnseen))
        : null)
    }
    // Two lightweight icon buttons on the 伙伴 title row: create, and switch the display style.
    const styleLabel = style === 'rail' ? '切换为分区卡片样式' : '切换为置顶头像轨样式'
    return h('span', { ref: anchor, className: 'kode-bots-trailing' },
      collapsed && pendingBadge,
      collapsed && totalUnseen > 0 && h('span', { className: 'kode-bot-badge', title: kodeT('{n} 条伙伴通知', { n: totalUnseen }) }, totalUnseen > 99 ? '99+' : String(totalUnseen)),
      host && createPortal(h('span', { className: 'kode-bots-header-actions' },
        h('button', {
          type: 'button', className: 'kode-bots-header-button', title: '新建伙伴', 'aria-label': '新建伙伴',
          onClick: event => { event.stopPropagation(); openBotStart(null) },
        }, h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true })),
        h('button', {
          type: 'button', className: 'kode-bots-header-button', title: styleLabel, 'aria-label': styleLabel, 'aria-pressed': style === 'rail',
          onClick: event => { event.stopPropagation(); toggleBotsSidebarStyle() },
        }, h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('rect', { x: 4, y: 4, width: 6.5, height: 6.5, rx: 1.4 }), h('rect', { x: 13.5, y: 4, width: 6.5, height: 6.5, rx: 1.4 }),
          h('rect', { x: 4, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 }), h('rect', { x: 13.5, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 })))), host.entry),
      host && createPortal(h(BotsNest, { collapsed, data, error, watches, statuses, catalogById, openSession }), host.box))
  }
  function botBannerStyle(library, bot) {
    const raw = (bot?.banner ?? '').trim()
    if (raw === 'none') return null
    if (raw.startsWith('preset:')) {
      const preset = BOT_BANNER_PRESETS.find(item => item.id === raw)
      if (preset) return { kind: 'gradient', css: preset.css }
    }
    if (/^color:#[0-9a-fA-F]{6}$/.test(raw)) {
      const hex = raw.slice(6)
      return { kind: 'gradient', css: `linear-gradient(105deg, color-mix(in srgb, ${hex} 18%, transparent) 0%, color-mix(in srgb, ${hex} 42%, transparent) 60%, color-mix(in srgb, ${hex} 58%, transparent) 100%)` }
    }
    const art = botArtwork(library, bot)
    const img = art?.banner ?? art?.background
    if (img) return { kind: 'image', url: sceneUrl(img) }
    return null
  }
  // A bot wears a Kode avatar (animated by its main conversation's state),
  // else its Agent's icon.
  function botArtwork(library, bot) { return bot?.avatar ? library.avatars.find(row => row.id === bot.avatar || row.aliases?.includes(bot.avatar)) : undefined }
  function sceneUrl(path) { return path && (transport ? transport.path(path, 'local') : path) }
  function botOfSession(data, sessionId) { return sessionId ? data?.bots.find(bot => bot.main_session_id === sessionId || bot.sessions?.some(row => row.id === sessionId)) : undefined }
  function botProfile(bot) {
    const type = bot.agent_type ?? 'custom'
    const value = bot.avatar?.trim()
    const icon = value?.match(/^(?:agent|icon|preset):([a-z0-9_-]+)$/i)?.[1]
    if (icon) return { type: icon, avatar: null }
    const url = value?.startsWith('data:image/') ? value : value ? `/api/kode/avatars/media?avatar=${encodeURIComponent(value)}&state=idle` : null
    return { type, avatar: url ? { id: value, url } : null }
  }
  function useBotAvatarStatus(bot) {
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const catalog = avatarContext?.sessions?.list
    const subscribe = listener => {
      const a = source?.subscribe?.(listener), b = catalog?.subscribe?.(listener)
      return () => { a?.(); b?.() }
    }
    // Snapshot is a primitive: unrelated session changes no longer rerender
    // every partner's avatar or restart its animation.
    return useSyncExternalStore(subscribe, () => {
      const statuses = source?.getSnapshot?.(), byId = catalog?.getSnapshot?.()?.byId ?? {}
      const ids = botSessionIds(bot, byId)
      const running = id => (byId[id]?.running ?? statuses?.get?.(id)?.running) === true
      if (ids.some(id => statuses?.get?.(id)?.pendingInteraction)) return 'awaiting'
      if (bot?.main_session_id && running(bot.main_session_id)) return 'running'
      // The main conversation is idle while a subtask, watch run or side
      // session works: the violet orbit half ring.
      if (ids.some(id => id !== bot?.main_session_id && running(id))) return 'delegating'
      return 'idle'
    })
  }
  function BotAvatar({ bot, size = 32, preview = false }) {
    const status = useBotAvatarStatus(bot)
    return h(AgentAvatar, { profile: botProfile(bot), host: 'local', size, status: status ?? 'idle', preview })
  }
  /** The session currently shown in the conversation view, when the catalog reports one. */
  function useCurrentSessionId() {
    const catalog = avatarContext?.sessions?.list
    return useSyncExternalStore(catalog?.subscribe ?? emptyAvatarSubscribe, () => {
      const byId = catalog?.getSnapshot?.()?.byId ?? {}
      for (const [id, row] of Object.entries(byId)) if ((row?.retainedBy?.mainView ?? 0) > 0) return id
      return undefined
    })
  }
  function botChildSessions(bot, links) {
    const main = bot.main_session_id
    const owned = (bot.sessions ?? []).filter(row => row.id !== main)
    const children = new Map(owned.map(row => [row.id, row]))
    const byParent = new Map()
    for (const link of links) {
      if (link.archived || link.parent === link.child) continue
      if (!byParent.has(link.parent)) byParent.set(link.parent, [])
      byParent.get(link.parent).push(link)
    }
    const seen = new Set()
    const queue = [main, ...children.keys()].filter(Boolean)
    for (const parent of queue) {
      if (seen.has(parent)) continue
      seen.add(parent)
      for (const link of byParent.get(parent) ?? []) {
        if (link.child !== main) children.set(link.child, { id: link.child, title: link.title || children.get(link.child)?.title })
        if (!seen.has(link.child)) queue.push(link.child)
      }
    }
    return [...children.values()]
  }
  function BotsNest({ collapsed, data, error, watches, statuses, catalogById, openSession }) {
    const library = useAvatarLibrary(Boolean(data?.bots?.some(bot => bot.avatar)))
    const style = useBotsSidebarStyle()
    const localPins = useBotsLocalPins()
    const currentSessionId = useCurrentSessionId()
    const [hovered, setHovered] = useState(null)
    const [hoverBusy, setHoverBusy] = useState(false)
    const openTimer = useRef(null), closeTimer = useRef(null), listRoot = useRef(null)
    const clearHoverTimers = () => {
      if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null }
      if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
    }
    useEffect(() => () => clearHoverTimers(), [])
    useEffect(() => { if (collapsed) { clearHoverTimers(); setHovered(null) } }, [collapsed])
    // 3A: switching to a partner's main conversation or one of its child sessions clears its notifications.
    const currentBot = currentSessionId ? (data?.bots ?? []).find(row => row.main_session_id === currentSessionId || (row.sessions ?? []).some(item => item.id === currentSessionId)) : undefined
    useEffect(() => { if (currentBot) markBotNotificationsRead(currentBot) }, [currentBot?.id, currentBot?.notification_unread])
    useEffect(() => {
      if (collapsed || !data || !listRoot.current || typeof markDshStartup !== 'function') return
      markDshStartup('partners-rendered', `count=${data.bots.length}`)
      const root = listRoot.current
      const check = () => {
        const custom = [...(root.querySelectorAll?.('.kode-bot-row [data-avatar-artwork="gallery"]') ?? [])]
        if (custom.length !== data.bots.filter(bot => bot.avatar).length) return
        if (custom.every(node => { const img = node.querySelector('img'); return img?.complete && img.naturalWidth > 0 && img.src.includes('avatar=') })) markDshStartup('partner-avatars-loaded', `count=${custom.length}`)
      }
      root.addEventListener?.('load', check, true)
      check()
      return () => root.removeEventListener?.('load', check, true)
    }, [collapsed, data, library.loaded])
    if (collapsed) return null
    if (!data) return h('div', { className: 'kode-bots-list' },
      error
        ? h('button', { type: 'button', className: 'kode-bot-row', title: error, onClick: event => { event.stopPropagation(); void refreshBots() } }, '伙伴读取失败，点击重试')
        : h('div', { className: 'kode-skeleton', 'aria-busy': true }, h(LoadingStatus, { label: '正在读取伙伴' }),
          h('span', { className: 'kode-bot-row kode-bot-item', 'aria-hidden': true }, h('span', { className: 'kode-bot-avatar-frame' }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '24' })), h('span', { className: 'kode-bot-meta' }, h(SkeletonBar, { width: '5em' }), h(SkeletonBar, { width: '8em', className: 'is-note' })))))
    const start = bot => openBotStart(bot?.id ?? null)
    const measurePopover = element => {
      const rect = element?.getBoundingClientRect?.()
      if (!rect) return null
      const vw = typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200
      const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800
      return {
        left: Math.min(Math.round(rect.right + 4), Math.max(8, vw - 372)),
        top: Math.max(12, Math.min(Math.round(rect.top - 8), Math.max(12, vh - 440))),
        maxHeight: Math.max(240, vh - 24),
      }
    }
    const scheduleHoverOpen = (botId, element) => {
      if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
      const coords = measurePopover(element)
      if (!coords) return
      if (hovered?.id === botId) { setHovered({ id: botId, ...coords }); return }
      if (openTimer.current) clearTimeout(openTimer.current)
      openTimer.current = setTimeout(() => {
        openTimer.current = null
        setHovered({ id: botId, ...coords })
      }, hovered ? 60 : 140)
    }
    const scheduleHoverClose = () => {
      if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null }
      if (closeTimer.current) clearTimeout(closeTimer.current)
      closeTimer.current = setTimeout(() => {
        closeTimer.current = null
        setHovered(null)
      }, 220)
    }
    const hoveredBot = hovered && data.bots.find(row => row.id === hovered.id)
    const openHoverChat = async target => {
      clearHoverTimers(); setHovered(null)
      markBotNotificationsRead(target)
      if (target.main_session_id) { await openSession(target.main_session_id); return }
      if (hoverBusy) return
      setHoverBusy(true)
      try {
        const greeted = await botsCall({ action: 'greet', id: target.id, idempotency_key: `bot-greet-${target.id}-${Date.now()}` })
        void refreshBots()
        if (greeted?.sessionId) { await openSession(greeted.sessionId); return }
      } catch { /* Fall back to opening the bot page if greet is unavailable. */ }
      finally { setHoverBusy(false) }
      start(target)
    }
    const openHoverTab = (eventName, setter) => {
      clearHoverTimers(); setHovered(null)
      setter()
      openBotsPage?.()
      window.dispatchEvent(new CustomEvent(eventName))
    }
    const openBot = bot => { clearHoverTimers(); setHovered(null); markBotNotificationsRead(bot); if (bot.main_session_id) openSession(bot.main_session_id); else start(bot) }
    const rows = data.bots.map(bot => {
      const main = bot.main_session_id
      const pending = botPendingSessions(bot, statuses, catalogById)
      const banner = botBannerStyle(library, bot)
      return {
        bot, main, pending, banner,
        bannerStyle: banner?.kind === 'image'
          ? { '--kode-bot-banner-img': `url(${JSON.stringify(banner.url)})` }
          : banner?.kind === 'gradient' ? { '--kode-bot-banner-bg': banner.css } : undefined,
        pinned: botIsPinned(bot, localPins),
        // Only an explicit unread notification field raises a badge; a child session
        // finishing on its own must stay silent.
        unread: botNotificationUnread(bot, watches),
        time: botShortTime(botLastActiveAt(bot)),
        snippet: botLastSnippet(bot, catalogById),
        selected: Boolean(currentSessionId) && (main === currentSessionId || (bot.sessions ?? []).some(row => row.id === currentSessionId)),
        busy: Boolean(watches?.runs?.some(run => run.bot === bot.id && ['starting', 'running', 'needs_user'].includes(run.status))),
      }
    })
    const byActivity = (a, b) => botLastActiveAt(b.bot) - botLastActiveAt(a.bot)
    // 2A: the service already orders the roster (pinned by `pinned_at`, then by `last_active_at`).
    // Only a service without those fields falls back to the local ordering.
    const serverOrdered = data.bots.some(bot => bot?.pinned_at != null || Number.isFinite(Number(bot?.last_active_at)))
    const ordered = serverOrdered ? rows : [...rows].sort(byActivity)
    const pinnedRows = ordered.filter(row => row.pinned)
    const regularRows = ordered.filter(row => !row.pinned)
    const pinButton = row => h('button', {
      type: 'button',
      className: `kode-bot-pin${row.pinned ? ' is-active' : ''}`,
      title: row.pinned ? '取消置顶' : '置顶此伙伴',
      'aria-label': row.pinned ? kodeT('取消置顶 {name}', { name: row.bot.name }) : kodeT('置顶 {name}', { name: row.bot.name }),
      'aria-pressed': row.pinned,
      onClick: event => { event.stopPropagation(); clearHoverTimers(); setHovered(null); setBotPinned(row.bot, !row.pinned) },
    }, h(IconPinGlyph, { size: 13 }))
    const card = (row, avatarSize) => h('div', { key: row.bot.id, className: 'kode-bot-line' }, h('button', {
      type: 'button',
      className: `kode-bot-row kode-bot-item${row.banner ? ` has-banner is-${row.banner.kind}` : ''}${row.pinned ? ' is-pinned' : ''}${row.selected ? ' is-selected' : ''}`,
      style: row.bannerStyle,
      'aria-label': row.bot.name,
      'aria-current': row.selected ? 'page' : undefined,
      onMouseEnter: event => scheduleHoverOpen(row.bot.id, event.currentTarget),
      onMouseLeave: scheduleHoverClose,
      onClick: () => openBot(row.bot),
    },
      h('span', { className: 'kode-bot-avatar-frame' }, h(BotAvatar, { bot: row.bot, size: avatarSize })),
      h('span', { className: 'kode-bot-meta' },
        h('span', { className: 'kode-bot-meta-top' },
          h('span', { className: 'kode-bot-name' }, row.bot.name),
          h('span', { className: 'kode-bot-meta-trailing' },
            row.time && h('span', { className: 'kode-bot-time' }, row.time),
            pinButton(row))),
        h('span', { className: 'kode-bot-meta-bottom' },
          h('span', { className: 'kode-bot-sub' }, row.snippet || (!row.main ? '点击开始对话' : row.bot.agent ?? '')),
          // Waiting on you outranks unread: click goes straight to the session holding the prompt.
          row.pending.length > 0 && h(PendingBadge, { kind: row.pending[0].kind, count: row.pending.length, onClick: event => { event.stopPropagation(); clearHoverTimers(); setHovered(null); openSession(row.pending[0].id) } }),
          row.unread > 0 && h('span', { className: 'kode-bot-badge', title: kodeT('{n} 条伙伴通知', { n: row.unread }) }, row.unread > 99 ? '99+' : row.unread),
          row.busy && h('span', { className: 'kode-bot-busy', title: '正在处理关注的事' })))))
    const railItem = row => h('div', {
      key: row.bot.id,
      className: `kode-bot-rail-item${row.selected ? ' is-selected' : ''}`,
      title: [row.bot.name, row.time, row.snippet].filter(Boolean).join(' · '),
      onMouseEnter: event => scheduleHoverOpen(row.bot.id, event.currentTarget),
      onMouseLeave: scheduleHoverClose,
    },
      h('button', { type: 'button', className: 'kode-bot-rail-open', 'aria-label': row.bot.name, 'aria-current': row.selected ? 'page' : undefined, onClick: () => openBot(row.bot) },
        h('span', { className: 'kode-bot-avatar-frame' }, h(BotAvatar, { bot: row.bot, size: 36 })),
        row.unread > 0 && h('span', { className: 'kode-bot-badge' }, row.unread > 99 ? '99+' : row.unread),
        h('span', { className: 'kode-bot-rail-name' }, row.bot.name)),
      pinButton(row))
    const groupLabel = (text, count) => h('div', { className: 'kode-bot-group-label' }, h('span', null, `${kodeT(text)} · ${count}`))
    const body = style === 'rail'
      ? [
        pinnedRows.length > 0 && h('div', { key: 'rail', className: 'kode-bot-pin-rail', role: 'toolbar', 'aria-label': '已置顶伙伴快捷轨' }, ...pinnedRows.map(railItem)),
        ...(regularRows.length ? regularRows : pinnedRows).map(row => card(row, 26)),
      ]
      : [
        pinnedRows.length > 0 && h(React.Fragment, { key: 'pinned' }, groupLabel('已置顶', pinnedRows.length), ...pinnedRows.map(row => card(row, 32))),
        regularRows.length > 0 && h(React.Fragment, { key: 'regular' }, groupLabel(pinnedRows.length ? '其他伙伴' : '全部伙伴', regularRows.length), ...regularRows.map(row => card(row, 32))),
      ]
    return h('div', { ref: listRoot, className: `kode-bots-list is-${style}`, onClick: event => event.stopPropagation() },
      ...body,
      hoveredBot && typeof BotProfilePopover === 'function' && typeof document !== 'undefined' && document.body && createPortal(h(BotProfilePopover, {
        bot: hoveredBot,
        data,
        busy: hoverBusy,
        floatingStyle: { position: 'fixed', left: `${hovered.left}px`, top: `${hovered.top}px`, maxHeight: `${hovered.maxHeight}px` },
        onMouseEnter: () => { if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null } },
        onMouseLeave: scheduleHoverClose,
        onClose: () => { clearHoverTimers(); setHovered(null) },
        onMessage: () => void openHoverChat(hoveredBot),
        onBoard: () => openHoverTab('kode-bot-tasks', () => { requestedBotTasks = hoveredBot.id }),
        onConnectors: () => openHoverTab('kode-bot-connectors', () => { requestedBotConnectors = hoveredBot.id }),
        onEdit: () => openHoverTab('kode-bot-edit', () => { requestedBotEdit = hoveredBot.id }),
        onWatches: waiting => waiting
          ? (clearHoverTimers(), setHovered(null), openBotsPage?.())
          : openHoverTab('kode-bot-watches', () => { requestedBotWatches = hoveredBot.id }),
      }), document.body))
  }
  function BotModelPicker({ profileId, model, disabled, onChange }) {
    const store = directory(undefined, 'local', true, profileId)
    const { data, error } = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => { if (profileId) void store.load() }, [store, profileId])
    const models = profileId ? data?.models ?? [] : []
    const loading = Boolean(profileId && !data && !error)
    // Reading a newly chosen Agent's models happens inside the field: no status line opens and closes below it.
    const options = [{ value: '', label: loading ? '正在读取模型…' : 'Agent 默认模型' }, ...models.filter(row => row.id !== 'default').map(row => ({ value: row.id, label: row.name ?? row.displayName ?? row.id }))]
    if (model && !options.some(option => option.value === model)) options.push({ value: model, label: model })
    const failure = profileId && (error || data?.modelError)
    return h(React.Fragment, null,
      h(SelectField, { label: '模型（可选）', value: loading ? '' : model ?? '', options, disabled: disabled || loading, onChange }),
      loading && h(LoadingStatus, { label: '正在读取此 Agent 的模型' }),
      profileId && data && !failure && !models.length && h('span', { className: 'kode-config-note' }, '此 Agent 未提供可选模型'),
      failure && h('div', null, h(Failure, { text: failure }), h(Button, { type: 'button', variant: 'outline', onClick: () => void store.load(true) }, '重新读取模型')))
  }
  // Fields the dsh view adds to a bot; the roster stores the rest.
  // (`tone` and `tone_note` are forwarded on upsert and stripped by the server before Rust.)
  const BOT_VIEW_FIELDS = ['agent', 'agent_type', 'agent_id', 'main_session_id', 'main_agent_mismatch', 'workspace', 'home', 'sessions', 'connectors']
  function BotWorkspacePicker({ catalog = [], value = [], disabled, onChange, slots, renderFactorySlot }) {
    const [query, setQuery] = useState('')
    const [pathInput, setPathInput] = useState('')
    const [picking, setPicking] = useState(false)
    const [checking, setChecking] = useState(false)
    const [notice, setNotice] = useState('')
    const current = useRef(null)
    current.current = { value, disabled, onChange }
    const directorySlots = slots ?? (typeof avatarContext !== 'undefined' ? avatarContext?.slots : undefined)
    const limit = 32
    const atLimit = value.length >= limit
    const limitMessage = kodeT('已达到关联上限，取消一项后可继续选择。')
    const addPath = async raw => {
      if (disabled || checking) return
      const path = raw.trim()
      if (!path) { setNotice(kodeT('请输入工作区路径')); return }
      if (value.includes(path)) { setNotice(kodeT('此工作区已关联')); return }
      if (atLimit) { setNotice(limitMessage); return }
      setChecking(true)
      setNotice('')
      try {
        const resolved = await botsCall({ action: 'resolve_workspace_path', path })
        const latest = current.current
        if (latest.disabled) return
        if (latest.value.includes(resolved.path)) { setNotice(kodeT('此工作区已关联')); return }
        if (latest.value.length >= limit) { setNotice(limitMessage); return }
        latest.onChange([...latest.value, resolved.path])
        setPathInput('')
        setQuery('')
      } catch {
        setNotice(kodeT('无法打开该文件夹，请检查路径和访问权限。'))
      } finally {
        setChecking(false)
      }
    }
    const entries = new Map(catalog.filter(row => row.path).map(row => [row.path, row.title]))
    for (const path of value) if (!entries.has(path)) entries.set(path)
    const keyword = query.trim().toLowerCase()
    const options = Array.from(entries, ([path, title]) => {
      const name = title && title !== path ? title : path.split('/').filter(Boolean).at(-1) ?? path
      const shortPath = path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
      return { path, name, shortPath }
    }).filter(({ path, name, shortPath }) => [path, name, shortPath].some(text => text.toLowerCase().includes(keyword)))
    const searchLabel = kodeT('按名称或路径筛选工作区')
    const label = kodeT('关联工作区（可多选）')
    return h('fieldset', { className: 'kode-field kode-bot-workspaces-field', disabled, 'aria-label': label },
      h('div', { className: 'kode-bot-workspaces-header' },
        h('div', { className: 'kode-bot-workspaces-title' },
          h('strong', null, label),
          h('span', { className: 'kode-bot-workspaces-count', role: 'status' }, kodeT('已选 {n}/{limit}', { n: value.length, limit }))),
        directorySlots && h(Button, { type: 'button', variant: 'outline', disabled: disabled || checking || atLimit,
          onClick: () => { setNotice(''); setPicking(true) } }, h(IconFolderCloseRegular, { size: 16 }), kodeT('添加文件夹'))),
      h('div', { className: 'kode-bot-workspaces-toolbar' },
        h('input', { type: 'search', value: query, placeholder: searchLabel, 'aria-label': searchLabel,
          onChange: event => setQuery(event.target.value) }),
        query && h('button', { type: 'button', className: 'kode-bot-workspaces-clear', onClick: () => setQuery('') }, kodeT('清除'))),
      h('div', { className: 'kode-bot-workspaces-list' },
        options.length ? options.map(({ path, name, shortPath }) => {
          const checked = value.includes(path)
          const unavailable = Boolean(disabled || (!checked && atLimit))
          return h('label', { key: path, title: path, className: 'kode-bot-workspace-option',
            'data-selected': checked, 'data-disabled': unavailable },
            h('input', { type: 'checkbox', checked, disabled: unavailable,
              onChange: event => {
                if (unavailable || event.target.checked === checked) return
                setNotice('')
                onChange(event.target.checked ? [...value, path] : value.filter(item => item !== path))
              } }),
            h('span', { className: 'kode-bot-workspace-icon', 'aria-hidden': true }, h(IconFolderCloseRegular, { size: 16 })),
            h('span', { className: 'kode-bot-workspace-text' },
              h('strong', null, name), h('span', { title: path }, shortPath)))
        }) : h('p', { className: 'kode-bot-workspaces-note', role: 'status' },
          entries.size ? kodeT('没有匹配的工作区') : kodeT('没有可关联的工作区'))),
      h('details', { className: 'kode-bot-workspaces-manual' },
        h('summary', null, kodeT('手动输入路径')),
        h('div', { className: 'kode-bot-workspaces-path' },
          h('input', { type: 'text', value: pathInput, disabled: checking, autoComplete: 'off',
            placeholder: '~/…', 'aria-label': kodeT('手动输入路径'),
            onChange: event => { setPathInput(event.target.value); setNotice('') },
            onKeyDown: event => {
              if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return
              event.preventDefault()
              return addPath(pathInput)
            } }),
          h(Button, { type: 'button', variant: 'outline', disabled: disabled || checking, onClick: () => addPath(pathInput) }, kodeT('添加路径')))),
      (notice || atLimit) && h('p', { className: 'kode-bot-workspaces-note', role: 'status' }, notice || limitMessage),
      directorySlots && h(DirectoryFlow, { slots: directorySlots, renderFactorySlot, open: picking && !disabled,
        busy: checking, onPicked: path => { setPicking(false); return addPath(path) },
        onCancel: () => setPicking(false), onError: message => { setPicking(false); setNotice(message) } }))
  }
  function WorkspaceAccessDetails({ access, catalog = [] }) {
    const paths = (label, values) => h('div', null, h('strong', null, label),
      h('ul', null, ...(values ?? []).map(path => {
        const name = catalog.find(row => row.path === path)?.title ?? path.split('/').filter(Boolean).at(-1)
        return h('li', { key: path }, name && name !== path ? `${name} (${path})` : path)
      })))
    const action = access.action === 'add' ? kodeT('添加') : access.action === 'remove' ? kodeT('移除') : kodeT('设置')
    return h('div', { className: 'kode-inbox-text' },
      h('strong', null, kodeT('工作区权限申请')), h('p', null, action),
      access.reason && h('p', null, kodeT('申请理由：{reason}', { reason: access.reason })),
      paths(kodeT('申请的工作区'), access.requested),
      paths(kodeT('现有关联工作区'), access.prev),
      paths(kodeT('变更后关联工作区'), access.next))
  }
  function storedBotFields(bot) {
    const stored = Object.fromEntries(Object.entries(bot).filter(([key]) => !BOT_VIEW_FIELDS.includes(key)))
    return { ...stored, workspaces: stored.workspaces ?? [], model: stored.model?.trim?.() || null, tagline: stored.tagline?.trim() || null }
  }
  const BOT_TONE_FALLBACK = [
    { id: 'colleague', label: '靠谱同事', summary: '像坐旁边的资深搭档，自然平实、说人话、有事直说', example: '「刚帮你扫了一眼，这处有个小坑，我先记在看板上了，你看现在顺手处理还是晚点？」' },
    { id: 'direct', label: '干脆利落', summary: '少废话、结论先行、直击重点，适合审代码和排障', example: '「两个阻断项：第 42 行空指针、回调缺超时。建议先修前者，要我顺手提 patch 吗？」' },
    { id: 'warm', label: '温和耐心', summary: '友好细腻、有同理心，循序渐进拆解，但不带客服腔', example: '「别急，这块逻辑确实绕，我先把关键路径顺了一遍，咱们一步步来看。」' },
    { id: 'humorous', label: '轻松风趣', summary: '带点机灵和恰到好处的幽默感，干活靠谱但不沉闷', example: '「线上又在整活了？别慌，我把日志翻出来了，罪魁祸首八成是这个超时配置。」' },
    { id: 'butler', label: '沉稳管家', summary: '周到克制、条理分明，主动把风险和边界替你想在前头', example: '「这两件事我先替你盯住，周四前没动静我再提醒你；眼下只需要你拍板接口方案。」' },
    { id: 'custom', label: '自定义风格', summary: '完全按你在下方填写的口吻习惯来说话', example: '按你的自定义口吻说明执行（例如称呼方式、长短偏好、口头禅或禁忌）。' },
  ]
  function toneMeta(id, presets) {
    const list = presets?.length ? presets : BOT_TONE_FALLBACK
    return list.find(row => row.id === id) ?? list[0]
  }
  function BotTonePicker({ tone, toneNote, presets, disabled, compact = false, onChange }) {
    const list = presets?.length ? presets : BOT_TONE_FALLBACK
    const active = toneMeta(tone || 'colleague', list)
    return h('div', { className: `kode-tone-picker${compact ? ' is-compact' : ''}` },
      h('div', { className: 'kode-tone-grid', role: 'radiogroup', 'aria-label': '语气风格' },
        ...list.map(item => h('button', {
          key: item.id,
          type: 'button',
          role: 'radio',
          'aria-checked': active.id === item.id,
          className: `kode-tone-card${active.id === item.id ? ' is-active' : ''}`,
          disabled,
          title: item.summary,
          onClick: () => onChange({ tone: item.id, tone_note: toneNote ?? '' }),
        },
          h('strong', null, item.label),
          !compact && h('span', { className: 'kode-secondary' }, item.summary)))),
      active.example && h('p', { className: 'kode-tone-example' }, h('span', { className: 'kode-tone-example-tag' }, '说话示例'), active.example),
      h('label', { className: 'kode-field' },
        h('span', null, active.id === 'custom' ? '自定义口吻说明（必填更贴合）' : '口吻补充 / 称呼习惯（可选）'),
        h('input', {
          maxLength: 400,
          value: toneNote ?? '',
          disabled,
          placeholder: '例如：叫我「老王」、尽量用短句口语、少用感叹号、别老用 1/2/3 列清单',
          onChange: event => onChange({ tone: active.id, tone_note: event.target.value }),
        })))
  }
  async function botsQuery(query) {
    const response = await fetchHost(`/api/kode/bots?${query}`, { credentials: 'same-origin', cache: 'no-store' })
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '技能暂不可用')
    return value
  }
  function botBannerVars(banner, variable = '--kode-bot-scene') {
    return banner?.kind === 'image' ? { [variable]: `url(${JSON.stringify(banner.url)})` } : banner?.kind === 'gradient' ? { [variable]: banner.css } : undefined
  }
  const ceilingLabel = value => BOT_CEILINGS.find(row => row.value === value)?.label ?? value
  function BotSkillChips({ skills, empty = '还没有技能' }) {
    return skills?.length
      ? h('span', { className: 'kode-bot-skill-chips' }, ...skills.map(skill => h('span', { key: skill.slug, className: 'kode-bot-skill-chip', title: skill.description || skill.slug }, h(SkillGlyph, { size: 12 }), skill.name)))
      : h('span', { className: 'kode-secondary' }, empty)
  }
  // 技能: installed skills, SkillHub and this computer's own. Installs act at
  // once and go into the bot's own folder.
  function BotSkillsPanel({ bot }) {
    const [tab, setTab] = useState('installed'), [query, setQuery] = useState(''), [category, setCategory] = useState('')
    const [categories, setCategories] = useState([]), [results, setResults] = useState(null), [local, setLocal] = useState(null)
    const [working, setWorking] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
    const installed = new Set((bot.skills ?? []).map(row => row.slug))
    const load = async (task, set) => { setError(''); try { set(await task) } catch (failure) { setError(failure.message) } }
    useEffect(() => {
      if (tab === 'skillhub' && !categories.length) void load(botsQuery('skillhub=categories').then(value => value.categories), setCategories)
      if (tab === 'skillhub' && !results) void load(botsQuery('skillhub=list'), setResults)
      if (tab === 'local' && !local) void load(botsQuery('skills=local').then(value => value.skills), setLocal)
    }, [tab])
    // Switching category or searching keeps the current list in place (marked busy) until the new one
    // arrives; only the newest request may replace it.
    const [searching, setSearching] = useState(false), searchSeq = useRef(0)
    const reread = path => {
      const seq = ++searchSeq.current
      setSearching(true)
      void load(botsQuery(path), value => { if (seq === searchSeq.current) setResults(value) }).finally(() => { if (seq === searchSeq.current) setSearching(false) })
    }
    const browse = next => { setCategory(next); setQuery(''); reread(`skillhub=list${next ? `&category=${encodeURIComponent(next)}` : ''}`) }
    const search = event => { event.preventDefault(); reread(query.trim() ? `skillhub=search&q=${encodeURIComponent(query.trim())}` : `skillhub=list${category ? `&category=${encodeURIComponent(category)}` : ''}`) }
    const skillSkeleton = label => h('div', { className: 'kode-skeleton', 'aria-busy': true }, h(LoadingStatus, { label }),
      h('ul', { className: 'kode-skill-list', 'aria-hidden': true }, ...[0, 1, 2].map(index => h('li', { key: index, className: 'kode-skill-card' },
        h('span', { className: 'kode-skill-icon' }),
        h('span', { className: 'kode-skill-text' }, h('span', { className: 'kode-agent-name' }, h(SkeletonBar, { width: '40%' })), h('span', { className: 'kode-secondary kode-skill-desc' }, h(SkeletonBar, { width: '86%' })), h('span', { className: 'kode-skill-stats' }, h(SkeletonBar, { width: '30%' }))),
        h(Button, { size: 'sm', variant: 'outline', disabled: true, tabIndex: -1 }, '安装')))))
    const act = async (slug, body) => {
      if (working) return
      setWorking(slug); setError(''); setNotice('')
      try {
        const value = await botsCall({ ...body, id: bot.id, slug })
        publishBots({ data: value, error: '' })
        if (value.skipped?.length) setNotice(kodeT('已安装；{list} 里已有同名文件夹，保留了原来的。', { list: value.skipped.join('、') }))
      } catch (failure) { setError(failure.message) } finally { setWorking('') }
    }
    const install = (source, row) => act(row.slug, { action: 'skill_install', source, name: row.name, description: row.description, ...(source === 'local' ? { path: row.path } : {}) })
    const card = (row, source) => h('li', { key: `${source}:${row.slug}:${row.path ?? ''}`, className: 'kode-skill-card' },
      h('span', { className: 'kode-skill-icon', 'aria-hidden': true }, (row.name || row.slug).slice(0, 1).toUpperCase()),
      h('span', { className: 'kode-skill-text' },
        h('span', { className: 'kode-agent-name' }, row.name),
        row.description && h('span', { className: 'kode-secondary kode-skill-desc', title: row.description }, row.description),
        source === 'skillhub' && h('span', { className: 'kode-skill-stats' }, kodeT('★ {stars} · 下载 {downloads}', { stars: row.stars, downloads: row.downloads.toLocaleString() })),
        source === 'local' && h('span', { className: 'kode-skill-stats', title: row.path }, row.path)),
      source === 'installed'
        ? h(Button, { size: 'sm', variant: 'ghost', disabled: Boolean(working), onClick: () => { if (confirm(kodeT('从「{name}」移除技能「{skill}」？', { name: bot.name, skill: row.name }))) void act(row.slug, { action: 'skill_remove' }) } }, working === row.slug ? '移除中…' : '移除')
        : h(Button, { size: 'sm', variant: installed.has(row.slug) ? 'ghost' : 'outline', disabled: Boolean(working) || installed.has(row.slug), onClick: () => void install(source, row) }, installed.has(row.slug) ? '已安装' : working === row.slug ? '安装中…' : '安装'))
    const tabs = [['installed', kodeT('已安装 {n}', { n: installed.size })], ['skillhub', 'SkillHub'], ['local', '这台电脑']]
    return h('div', { className: 'kode-bot-skills' },
      h('div', { className: 'kode-segmented', role: 'tablist' }, ...tabs.map(([id, label]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, label))),
      bot.default_cwd && h('p', { className: 'kode-config-note' }, kodeT('这个伙伴默认在 {cwd} 工作。技能只装在伙伴自己的空间（{home}），在那里开的会话才会加载。', { cwd: bot.default_cwd, home: bot.home ?? kodeT('伙伴文件夹') })),
      tab === 'installed' && (bot.skills?.length
        ? h('ul', { className: 'kode-skill-list' }, ...bot.skills.map(row => card(row, 'installed')))
        : h('p', { className: 'kode-secondary' }, '还没有技能。到 SkillHub 或这台电脑里挑几个吧。')),
      tab === 'skillhub' && h(React.Fragment, null,
        h('form', { className: 'kode-skill-search', onSubmit: search },
          h(IconSearchOutlineRegular, { size: 16 }),
          h('input', { 'aria-label': '搜索 SkillHub', placeholder: '搜索技能，例如：代码审查、周报、调研', value: query, onChange: event => setQuery(event.target.value) }),
          h(Button, { type: 'submit', size: 'sm', variant: 'outline' }, '搜索')),
        !categories.length && !error && h('div', { className: 'kode-bot-banner-picker kode-skill-categories kode-skeleton', 'aria-hidden': true },
          ...['热门', '开发', '办公', '写作'].map(label => h('span', { key: label, className: 'kode-banner-chip' }, h(SkeletonBar, { width: label.length + 'em' })))),
        categories.length > 0 && h('div', { className: 'kode-bot-banner-picker kode-skill-categories' },
          h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': !category, onClick: () => browse('') }, '热门'),
          ...categories.map(row => h('button', { key: row.key, type: 'button', className: 'kode-banner-chip', 'aria-pressed': category === row.key, onClick: () => browse(row.key) }, row.name))),
        !results && !error && skillSkeleton('正在读取 SkillHub'),
        results && h('div', { className: 'kode-skill-results', 'aria-busy': searching || undefined },
          searching && h(LoadingStatus, { label: '正在更新技能列表' }),
          results.skills.length ? h('ul', { className: 'kode-skill-list' }, ...results.skills.map(row => card(row, 'skillhub'))) : h('p', { className: 'kode-secondary' }, '没有找到相关技能，换个关键词试试。')),
        h('p', { className: 'kode-config-note' }, '技能来自 SkillHub（lightmake.site），由第三方发布；安装前可在 SkillHub 查看说明。')),
      tab === 'local' && (local
        ? local.length ? h('ul', { className: 'kode-skill-list' }, ...local.map(row => card(row, 'local'))) : h('p', { className: 'kode-secondary' }, '这台电脑的 ~/.claude、~/.agents、~/.codex 等 skills 目录里没有找到技能。')
        : !error && skillSkeleton('正在读取这台电脑的技能')),
      notice && h('p', { className: 'kode-config-note', role: 'status' }, notice),
      h(Failure, { text: error }))
  }
  const TASK_COLUMNS = [['needs_user', '待你处理'], ['in_progress', '进行中'], ['waiting', '等待中'], ['planned', '计划中'], ['done', '最近完成']]
  const TASK_STATUS_OPTIONS = [{ value: 'planned', label: '计划中' }, { value: 'in_progress', label: '进行中' }, { value: 'waiting', label: '等待中' }, { value: 'needs_user', label: '待你处理' }, { value: 'done', label: '已完成' }, { value: 'cancelled', label: '取消' }]
  const shortTime = ms => new Date(ms).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  async function taskAct(body) {
    const response = await botsCall(body)
    if (body.action === 'task_approve' && response.task?.payload?.workspace_access) void refreshBots()
    return response
  }
  // A bot's task board: what it tracks for you, grouped by status.
  function BotTaskBoard({ bot, ui }) {
    const { data, error: loadError } = useWatches()
    const [title, setTitle] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const act = async body => { setBusy(true); setError(''); try { await taskAct(body); return true } catch (failure) { setError(failure.message); return false } finally { setBusy(false) } }
    if (!data) return h('div', null, h('p', { className: 'kode-secondary', role: 'status' }, '正在读取任务…'), h(Failure, { text: loadError }))
    if (!data.tasks) return h('p', { className: 'kode-config-note' }, 'Kode 服务版本较旧，更新后才能使用任务板。')
    const tasks = data.tasks.filter(task => task.bot === bot.id && task.kind === 'task')
    const add = async event => { event.preventDefault(); if (title.trim() && await act({ action: 'task_upsert', task: { bot: bot.id, title: title.trim() } })) setTitle('') }
    const card = task => h('li', { key: task.id, className: 'kode-task-card', 'data-status': task.status },
      h('div', { className: 'kode-task-head' },
        h('span', { className: 'kode-agent-name' }, task.title),
        h('button', { type: 'button', className: 'kode-task-remove', title: '删除任务', disabled: busy, onClick: () => { if (confirm(kodeT('删除任务「{name}」？', { name: task.title }))) void act({ action: 'task_delete', id: task.id }) } }, '×')),
      task.reason && h('span', { className: 'kode-secondary kode-task-reason' }, task.reason),
      h('div', { className: 'kode-task-meta' },
        h(SelectField, { label: '状态', showLabel: false, value: task.status, options: TASK_STATUS_OPTIONS, disabled: busy, onChange: value => void act({ action: 'task_upsert', task: { id: task.id, status: value } }) }),
        task.due && h('span', { className: `kode-agent-tag${task.due < Date.now() && !task.closed ? ' is-late' : ''}` }, kodeT('截止 {time}', { time: shortTime(task.due) })),
        task.session_uuid && h(Button, { size: 'sm', variant: 'ghost', onClick: () => void ui()?.openSession(task.session_uuid) }, '打开会话'),
        h('span', { className: 'kode-secondary' }, kodeT('更新于 {time}', { time: shortTime(task.updated) }))))
    return h('div', { className: 'kode-task-board' },
      h('p', { className: 'kode-secondary' }, '伙伴自己维护这块任务板；关联了执行会话的任务，会话完成、提问、卡住或到期时 Kode 会提醒它跟进。你也可以在这里加任务或改状态。'),
      h('form', { className: 'kode-skill-search', onSubmit: add }, h(IconPlusOutlineRegular, { size: 16 }), h('input', { 'aria-label': '新任务', placeholder: kodeT('给 {name} 加一个要跟踪的任务', { name: bot.name }), value: title, disabled: busy, onChange: event => setTitle(event.target.value) }), h(Button, { type: 'submit', size: 'sm', variant: 'outline', disabled: busy || !title.trim() }, '添加')),
      tasks.length ? h('div', { className: 'kode-task-columns' }, ...TASK_COLUMNS.map(([status, label]) => {
        const rows = tasks.filter(task => status === 'done' ? task.status === 'done' : task.status === status)
        return rows.length > 0 && h('section', { key: status, className: 'kode-task-column' }, h('h4', null, `${label} · ${rows.length}`), h('ul', { className: 'kode-skill-list' }, ...rows.map(card)))
      })) : h('p', { className: 'kode-secondary' }, '任务板还是空的。让伙伴「帮我盯着 …」，或者在上面加一个。'),
      h(Failure, { text: error }))
  }
  function BotInboxItem({ item, bot, watch, ui }) {
    const [note, setNote] = useState(''), [content, setContent] = useState(item.task?.payload?.content ?? ''), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const act = async body => { setBusy(true); setError(''); try { await taskAct(body) } catch (failure) { setError(failure.message) } finally { setBusy(false) } }
    const who = h('span', { className: 'kode-inbox-who' }, bot ? h(BotAvatar, { bot, size: 24 }) : null, h('span', null, bot?.name ?? '伙伴'), h('span', { className: 'kode-secondary' }, shortTime(item.time)))
    const { task, run } = item
    if (task?.status === 'needs_user' && task.payload?.workspace_access) return h('li', { className: 'kode-inbox-item' }, who,
      h(WorkspaceAccessDetails, { access: task.payload.workspace_access, catalog: botsSnapshot.data?.workspaces }),
      h('input', { className: 'kode-inbox-note', placeholder: kodeT('补充意见（可选）'), value: note, disabled: busy, onChange: event => setNote(event.target.value) }),
      h('div', { className: 'kode-bot-actions' },
        h(Button, { variant: 'primary', disabled: busy, onClick: () => void act({ action: 'task_approve', id: task.id, note }) }, kodeT('批准')),
        h(Button, { disabled: busy, onClick: () => void act({ action: 'task_reject', id: task.id, note }) }, kodeT('不同意'))),
      h(Failure, { text: error }))
    if (item.kind === 'plan') return h('li', { className: 'kode-inbox-item' }, who,
      h('span', { className: 'kode-agent-tag' }, '计划待批准'), h('strong', null, task.title),
      task.detail && h('p', { className: 'kode-secondary kode-inbox-text' }, task.detail),
      h('ol', { className: 'kode-inbox-steps' }, ...(task.payload?.steps ?? []).map((step, index) => h('li', { key: index }, step.title, step.detail ? h('span', { className: 'kode-secondary' }, ` · ${step.detail}`) : null))),
      h('input', { className: 'kode-inbox-note', placeholder: '意见（可选），例如：先做第 2 步', value: note, disabled: busy, onChange: event => setNote(event.target.value) }),
      h('div', { className: 'kode-bot-actions' }, h(Button, { variant: 'primary', disabled: busy, onClick: () => void act({ action: 'task_approve', id: task.id, note }) }, '批准并开始'), h(Button, { disabled: busy, onClick: () => void act({ action: 'task_reject', id: task.id, note }) }, '不同意')),
      h(Failure, { text: error }))
    if (item.kind === 'outbound') return h('li', { className: 'kode-inbox-item' }, who,
      h('span', { className: 'kode-agent-tag' }, kodeT('待发送 · 企业微信 {chat_id}', { chat_id: task.payload?.chat_id ?? '' })),
      h('textarea', { className: 'kode-inbox-draft', rows: Math.min(10, Math.max(3, content.split('\n').length)), value: content, disabled: busy, onChange: event => setContent(event.target.value) }),
      h('div', { className: 'kode-bot-actions' }, h(Button, { variant: 'primary', disabled: busy || !content.trim(), onClick: () => void act({ action: 'outbox_send', id: task.id, content }) }, busy ? '发送中…' : '发送'), h(Button, { disabled: busy, onClick: () => void act({ action: 'task_reject', id: task.id, note: content !== task.payload?.content ? '用户改过内容但决定不发' : '' }) }, '不发')),
      h(Failure, { text: error }))
    if (item.kind === 'run') return h('li', { className: 'kode-inbox-item' }, who,
      h('span', { className: 'kode-agent-tag' }, '关注任务在等你'), h('strong', null, watch?.spec.name ?? '关注任务'),
      run.summary && h('p', { className: 'kode-secondary kode-inbox-text' }, run.summary),
      run.session_uuid && h('div', { className: 'kode-bot-actions' }, h(Button, { variant: 'primary', onClick: () => void ui()?.openSession(run.session_uuid) }, '去处理')))
    return h('li', { className: 'kode-inbox-item' }, who,
      h('span', { className: 'kode-agent-tag' }, '待你处理'), h('strong', null, task.title),
      (task.reason || task.detail) && h('p', { className: 'kode-secondary kode-inbox-text' }, task.reason || task.detail),
      h('div', { className: 'kode-bot-actions' },
        task.session_uuid && h(Button, { variant: 'primary', onClick: () => void ui()?.openSession(task.session_uuid) }, '打开会话'),
        h(Button, { disabled: busy, onClick: () => void act({ action: 'task_upsert', task: { id: task.id, status: 'in_progress', reason: '' } }) }, '我处理好了，让伙伴继续'),
        h(Button, { variant: 'ghost', disabled: busy, onClick: () => void act({ action: 'task_upsert', task: { id: task.id, status: 'done' } }) }, '标为完成')),
      h(Failure, { text: error }))
  }
  function BotInbox({ data, ui }) {
    const watches = useWatches().data
    const items = inboxItems(watches)
    if (!items.length) return null
    return h('section', { className: 'kode-bots-section kode-bot-inbox' },
      h('h3', { className: 'kode-bots-section-title' }, kodeT('待你处理 · {n}', { n: items.length })),
      h('ul', { className: 'kode-inbox-list' }, ...items.map(item => h(BotInboxItem, { key: item.key, item, ui, bot: data.bots.find(bot => bot.id === item.bot), watch: item.run && watches.watches.find(row => row.id === item.run.watch_id) }))))
  }
  // Bot notifications in this window wait and arrive together afterwards.
  function BotQuietHours({ data }) {
    const current = data.quiet_hours
    const [draft, setDraft] = useState(() => current ?? { start: '22:00', end: '08:00' }), [enabled, setEnabled] = useState(Boolean(current)), [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false)
    const save = async () => {
      setBusy(true); setError(''); setSaved(false)
      try { publishBots({ data: await botsCall({ action: 'set_quiet_hours', quiet_hours: enabled ? draft : null }), error: '' }); setSaved(true) } catch (failure) { setError(failure.message) } finally { setBusy(false) }
    }
    return h('div', { className: 'kode-agent-row kode-bot-quiet' },
      h('div', { className: 'kode-agent-row-head' }, h('span', { className: 'kode-agent-name' }, '免打扰时段'), h(FastSwitch, { checked: enabled, disabled: busy, label: '免打扰', onChange: setEnabled })),
      h('p', { className: 'kode-secondary' }, '这段时间里伙伴的提醒先攒着，结束后合成一条发给你。定时任务照常运行。'),
      enabled && h('div', { className: 'kode-watch-grid' },
        h('label', { className: 'kode-field' }, h('span', null, '开始'), h('input', { type: 'time', value: draft.start, disabled: busy, onChange: event => setDraft({ ...draft, start: event.target.value }) })),
        h('label', { className: 'kode-field' }, h('span', null, '结束'), h('input', { type: 'time', value: draft.end, disabled: busy, onChange: event => setDraft({ ...draft, end: event.target.value }) }))),
      h('div', { className: 'kode-settings-footer' }, saved && h('span', { className: 'kode-secondary', role: 'status' }, '已保存'), h(Button, { variant: 'primary', disabled: busy, onClick: () => void save() }, '保存')),
      h(Failure, { text: error }))
  }
  const BOT_OUTBOUND = [{ value: 'direct', label: '直接发送' }, { value: 'draft', label: '先起草，我确认后再发' }]
  // Horizontal segments; 头像、背景与资料卡横幅 lives in its own 个性化设置 section.
  const BOT_SETTINGS_TABS = [['identity', '身份与人设'], ['appearance', '个性化设置'], ['runtime', '运行与权限'], ['connectors', '连接器'], ['automation', '自动化与看板'], ['skills', '技能与高级']]
  const BOT_SETTINGS_TAB_IDS = { profile: 'identity', persona: 'identity', run: 'runtime', tasks: 'automation', watches: 'automation', advanced: 'skills' }
  const MAIN_MISMATCHES = [
    ['main_agent_mismatch', '主对话还在用旧的 Agent'],
    ['main_model_mismatch', '主对话还在用旧的模型'],
    ['main_workspace_mismatch', '主对话的工作区与伙伴设置不一致'],
    ['main_prompt_mismatch', '主对话还没收到最新的角色与连接器说明'],
  ]
  /** Inline 头像 + 对话背景 picker: choosing an avatar switches the bot's avatar
   *  and its linked conversation background immediately, with no dialog. */
  function BotAppearanceInline({ bot, draft, busy, onChange }) {
    const library = useAvatarLibrary(), [display, setDisplay] = useBackgroundPreference(), [error, setError] = useState(''), [saving, setSaving] = useState('')
    const picker = useRef(null)
    const profile = botProfile(draft)
    const selected = botArtwork(library, draft)
    const still = localArtworkUrl(selected?.background), video = localArtworkUrl(selected?.backgroundVideo)
    const mode = display === 'motion' && !video ? 'still' : display
    const choose = avatarId => {
      if (busy || saving) return
      setError(''); setSaving('avatar')
      onChange({ avatar: avatarId ?? null })
        .catch(failure => setError(failure.message))
        .finally(() => setSaving(''))
    }
    const importVideo = event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (!file || !selected) return
      if (!/\.mp4$/i.test(file.name) || file.size === 0 || file.size > 100 * 1024 * 1024) { setError('请选择 100 MB 以内的 MP4 视频。'); return }
      setError(''); setSaving('video')
      void fetchHost(`/api/kode/avatars/background?avatar=${encodeURIComponent(selected.id)}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'video/mp4' }, body: file }, 'local')
        .then(async response => { if (!response.ok) throw new Error((await parseHostJson(response)).error ?? '无法保存背景视频。'); await loadAvatars(true); setDisplay('motion') })
        .catch(failure => setError(failure.message))
        .finally(() => setSaving(''))
    }
    const generate = backgroundOnly => {
      setError(''); setSaving('generate')
      void stageAvatarPrompt(undefined, 'local', backgroundOnly, selected?.id, bot)
        .catch(failure => setError(failure.message))
        .finally(() => setSaving(''))
    }
    const working = Boolean(busy || saving)
    return h('div', { className: 'kode-avatar-editor kode-bot-appearance-inline' },
      h('div', { className: 'kode-avatar-content' },
        h('div', { className: 'kode-avatar-preview-identity' },
          h(AgentAvatar, { profile: selected ? { ...profile, avatar: selected } : profile, host: 'local', size: 48, preview: true }),
          h('span', { className: 'kode-avatar-preview-name' }, h('span', null, selected?.name ?? 'Agent 图标')),
          h(SettingsTag, { tone: video ? 'info' : 'kind' }, video ? '动态背景' : still ? '静态背景' : '无配套背景')),
        h('div', { className: 'kode-avatar-preview', role: 'img', 'aria-label': kodeT('{name} 的对话背景预览', { name: selected?.name ?? 'Agent 图标' }), 'data-has-background': Boolean(mode !== 'off' && (still || video)) },
          mode !== 'off' && video ? h(BackgroundVideo, { key: video, src: video, poster: still, animate: mode === 'motion' })
            : mode !== 'off' && still ? h('img', { src: still, alt: '', 'aria-hidden': true })
              : h('span', null, mode === 'off' ? '背景显示已关闭' : '此头像暂无配套背景')),
        h('div', { className: 'kode-background-controls' },
          h('div', { className: 'kode-background-mode', role: 'group', 'aria-label': '背景显示模式' },
            ...[['off', '关闭'], ['still', '静态'], ['motion', '动态']].map(([id, label]) =>
              h('button', { key: id, type: 'button', 'aria-pressed': mode === id, disabled: working || (id === 'motion' && !video), onClick: () => setDisplay(id) }, label))),
          selected && h(Button, { type: 'button', variant: 'outline', disabled: working, onClick: () => picker.current?.click(), title: 'H.264 MP4，最大 100 MB' }, video ? '替换视频' : '导入视频'),
          h('input', { ref: picker, type: 'file', hidden: true, accept: 'video/mp4,.mp4', onChange: importVideo })),
        h('div', { className: 'kode-avatar-grid kode-bot-avatar-grid', 'aria-label': '伙伴头像与配套背景' },
          h('button', { type: 'button', className: 'kode-avatar-choice', 'aria-pressed': !draft.avatar, disabled: working, onClick: () => choose(null) },
            h(AgentAvatar, { profile: { ...profile, avatar: null }, host: 'local', size: 36 }), h('span', { className: 'kode-avatar-caption' }, 'Agent 图标')),
          ...library.avatars.map(avatar => h('button', { type: 'button', key: avatar.id, className: 'kode-avatar-choice', 'aria-pressed': draft.avatar === avatar.id, disabled: working, title: avatar.name, onClick: () => choose(avatar.id) },
            h(AgentAvatar, { profile: { ...profile, avatar }, host: 'local', size: 36, preview: true }), h('span', { className: 'kode-avatar-caption' }, h('span', null, avatar.name)))),
          ...(!library.loaded ? [0, 1, 2].map(index => h('span', { className: 'kode-avatar-choice kode-skeleton', key: 'pending-' + index, 'aria-hidden': true }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '36' }), h('span', { className: 'kode-avatar-caption' }, h(SkeletonBar, { width: '3em' })))) : [])),
        h('div', { className: 'kode-avatar-actions' },
          h(Button, { variant: 'outline', disabled: working, onClick: () => generate(false) }, h(IconPlusOutlineRegular, { size: 16 }), '创建头像与背景'),
          selected && h(Button, { variant: 'ghost', disabled: working, onClick: () => generate(true) }, '生成背景'),
          h(Button, { variant: 'ghost', disabled: working, onClick: () => void loadAvatars(true) }, '刷新')),
        !library.loaded && h(LoadingStatus, { label: '正在读取头像' }),
        library.loaded && !library.avatars.length && h('span', { className: 'kode-config-note' }, '还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。'),
        h(Failure, { text: error || library.error })))
  }
  /** 资料卡横幅: only the right-hand profile card and the hover nameplate. */
  function BotBannerCard({ draft, busy, onChange }) {
    const library = useAvatarLibrary(Boolean(draft.avatar))
    const banner = botBannerStyle(library, draft)
    const previewStyle = banner?.kind === 'image'
      ? { '--kode-bot-banner-img': `url(${JSON.stringify(banner.url)})` }
      : banner?.kind === 'gradient' ? { '--kode-bot-banner-bg': banner.css } : undefined
    const bannerValue = draft.banner ?? 'auto'
    const customColor = /^color:#[0-9a-fA-F]{6}$/.test(bannerValue) ? bannerValue.slice(6) : '#7c3aed'
    return h('section', { className: 'kode-bot-pane-card' },
      h('h4', null, '资料卡横幅（Banner）'),
      h('span', { className: 'kode-secondary' }, '只作用于右侧资料卡与悬浮名片的顶部横幅，不改变对话背景。'),
      h('div', { className: 'kode-bot-nameplate-preview-wrap' },
        h('div', { className: `kode-bot-row kode-bot-nameplate-preview${banner ? ` has-banner is-${banner.kind}` : ''}`, style: previewStyle },
          h('span', { className: 'kode-bot-avatar-frame' }, h(BotAvatar, { bot: draft, size: 32, preview: true })),
          h('span', { className: 'kode-bot-name' }, draft.name?.trim() || '伙伴预览'))),
      h('div', { className: 'kode-bot-banner-picker', 'aria-label': '资料卡横幅风格' },
        h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': bannerValue === 'auto', disabled: busy, onClick: () => onChange({ ...draft, banner: null }) }, '跟随头像背景'),
        h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': bannerValue === 'none', disabled: busy, onClick: () => onChange({ ...draft, banner: 'none' }) }, '无横幅'),
        ...BOT_BANNER_PRESETS.map(preset => h('button', {
          type: 'button', key: preset.id, className: 'kode-banner-chip kode-banner-swatch', 'aria-pressed': bannerValue === preset.id,
          disabled: busy, title: preset.label, style: { backgroundImage: preset.css }, onClick: () => onChange({ ...draft, banner: preset.id }),
        }, preset.label)),
        h('label', { className: 'kode-banner-chip kode-banner-color', title: '自定义资料卡横幅颜色' },
          h('input', { type: 'color', value: customColor, disabled: busy, onChange: event => onChange({ ...draft, banner: `color:${event.target.value}` }) }),
          h('span', null, '自定义色'))))
  }
  // A bot's settings take over the whole 伙伴 page, or the conversation's 设置 view.
  function BotSettingsPage({ bot, data, initialTab = 'identity', ui, onClose, onDeleted, slots, renderFactorySlot, embedded = false }) {
    const requestedTab = BOT_SETTINGS_TAB_IDS[initialTab] ?? initialTab
    const [tab, setTab] = useState(BOT_SETTINGS_TABS.some(([id]) => id === requestedTab) ? requestedTab : 'identity')
    const [draft, setDraft] = useState(() => ({ ...bot })), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
    const errorScope = useRef(0)
    const clearError = () => { errorScope.current += 1; setError('') }
    const selectTab = id => { setTab(id); clearError(); setNotice('') }
    const closeSettings = () => { clearError(); onClose?.() }
    useEffect(() => { setDraft({ ...bot }) }, [bot.id])
    useEffect(() => { selectTab(BOT_SETTINGS_TABS.some(([id]) => id === requestedTab) ? requestedTab : 'identity') }, [bot.id, requestedTab])
    const editable = ['identity', 'appearance', 'runtime'].includes(tab)
    const openTasks = (useWatches().data?.tasks ?? []).filter(task => task.bot === bot.id && task.kind === 'task' && !task.closed).length
    const activeConnectors = (bot.connectors ?? []).filter(row => row.enabled !== false).length
    const dirty = JSON.stringify(draft.workspaces ?? []) !== JSON.stringify(bot.workspaces ?? []) || ['name', 'tagline', 'avatar', 'banner', 'persona', 'tone', 'tone_note', 'backend_key', 'model', 'permission_ceiling', 'default_cwd', 'outbound'].some(key => (draft[key] ?? null) !== (bot[key] ?? null))
    const run = async (body, close = false) => {
      setBusy(true); setError('')
      const scope = errorScope.current
      try { const value = await botsCall(body); if (Array.isArray(value.bots)) publishBots({ data: value, error: '' }); if (close) closeSettings(); return value }
      catch (failure) { if (scope === errorScope.current) setError(failure.message) } finally { setBusy(false) }
    }
    const mismatches = MAIN_MISMATCHES.filter(([key]) => bot[key])
    const needsAgentSync = tab === 'runtime' && mismatches.length > 0
    const workspaceChanged = (draft.default_cwd ?? null) !== (bot.default_cwd ?? null)
    const previousSessions = (bot.sessions ?? []).filter(row => row.id !== bot.main_session_id && row.kind !== 'watch' && !row.id.startsWith('kode:runtime:'))
    const save = async () => {
      const next = await run({ action: 'upsert', bot: { ...storedBotFields(draft), skills: bot.skills ?? [] } })
      if (next && bot.main_session_id) await directory(bot.main_session_id, 'local').load(true)
      if (next && workspaceChanged && bot.main_session_id) {
        setNotice('默认工作区已改。主对话仍在旧目录，如需在新目录继续请点「在新工作区重开对话」。')
      }
    }
    const syncMain = async () => {
      const next = await run({ action: 'sync_main', id: bot.id, session_id: bot.main_session_id ?? undefined })
      if (next) { setNotice('已把最新配置同步到主对话。'); if (bot.main_session_id) await directory(bot.main_session_id, 'local').load(true) }
    }
    const reopenFresh = async () => {
      const result = await run({ action: 'greet', id: bot.id, fresh: true, force: true, idempotency_key: `bot-greet-fresh-${bot.id}-${Date.now()}` })
      if (result?.sessionId) { void refreshBots(); await ui?.()?.openSession(result.sessionId) }
    }
    const set = patch => setDraft(previous => ({ ...previous, ...patch }))
    const field = (label, key, props = {}) => h('label', { className: 'kode-field' }, h('span', null, label), h(props.rows ? 'textarea' : 'input', { value: draft[key] ?? '', disabled: busy, onChange: event => set({ [key]: event.target.value }), ...props }))
    const agents = data.agents.map(agent => ({ value: agent.backend_key, label: agent.name }))
    if (draft.backend_key && !agents.some(agent => agent.value === draft.backend_key)) agents.push({ value: draft.backend_key, label: kodeT('{name}（此电脑不可用）', { name: draft.backend_key }) })
    const places = [{ value: '', label: kodeT('伙伴自己的空间（{name}）', { name: bot.home ?? `${data.root}/${bot.id}` }) }, ...data.workspaces.map(row => ({ value: row.path, label: row.title }))]
    if (draft.default_cwd && !places.some(row => row.value === draft.default_cwd)) places.push({ value: draft.default_cwd, label: draft.default_cwd })
    const appearanceDraft = { ...draft, agent_type: data.agents.find(agent => agent.backend_key === draft.backend_key)?.type ?? draft.agent_type }
    const body = tab === 'identity' ? h('section', { className: 'kode-bot-pane-card' },
      h('h4', null, '名称、语气风格与职责说明'),
      field('名字', 'name', { maxLength: 80, required: true }),
      field('一句话定位', 'tagline', { maxLength: 120, placeholder: '显示在头像卡和侧栏，例如：逐条审 PR，指出风险' }),
      h('div', { className: 'kode-field' },
        h('span', null, '语气风格（告别“人机味”）'),
        h(BotTonePicker, { tone: draft.tone ?? 'colleague', toneNote: draft.tone_note ?? '', presets: data.tone_presets, disabled: busy, onChange: next => set(next) })),
      field('角色说明（摘要显示在资料卡上）', 'persona', { rows: 8, placeholder: '这个伙伴负责什么、按什么标准做事、什么时候问你' }))
      : tab === 'appearance' ? h(React.Fragment, null,
        h('section', { className: 'kode-bot-pane-card kode-bot-pane-media' },
          h('h4', null, '头像与对话背景'),
          h('span', { className: 'kode-secondary' }, '点一个头像就立即切换伙伴头像与配套对话背景；对话背景的关闭 / 静态 / 动态三态对所有会话共用。'),
          h(BotAppearanceInline, { bot, draft: appearanceDraft, busy, onChange: async next => { set(next); await run({ action: 'upsert', bot: { ...storedBotFields({ ...draft, ...next }), skills: bot.skills ?? [] } }) } })),
        h(BotBannerCard, { draft, busy, onChange: next => set({ banner: next.banner }) }))
      : tab === 'runtime' ? h('div', { className: 'kode-bot-run-form' },
        h(SelectField, { label: 'Agent', value: draft.backend_key, options: agents, disabled: busy, onChange: value => set({ backend_key: value, model: null }) }),
        h(BotModelPicker, { profileId: data.agents.find(agent => agent.backend_key === draft.backend_key)?.profile_id, model: draft.model, disabled: busy, onChange: value => set({ model: value || null }) }),
        h(SelectField, { label: '权限上限', value: draft.permission_ceiling, options: BOT_CEILINGS, disabled: busy, onChange: value => set({ permission_ceiling: value }) }),
        h(SelectField, { label: '默认工作区', value: draft.default_cwd ?? '', options: places, disabled: busy, onChange: value => set({ default_cwd: value || null }) }),
        h(BotWorkspacePicker, { catalog: data.workspaces, value: draft.workspaces, disabled: busy, slots, renderFactorySlot, onChange: workspaces => set({ workspaces }) }),
        h(SelectField, { label: '对外消息（企业微信等）', value: draft.outbound ?? 'direct', options: BOT_OUTBOUND, disabled: busy, onChange: value => set({ outbound: value === 'direct' ? null : value }) }),
        draft.outbound === 'draft' && h('span', { className: 'kode-config-note' }, '伙伴要发出去的消息会先放进伙伴页的「待你处理」，你改好、点发送才会发出。'),
        mismatches.length > 0 && h('div', { className: 'kode-bot-sync-notice', role: 'status' },
          h('strong', null, '主对话还没跟上这些设置'),
          h('ul', null, ...mismatches.map(([key, label]) => h('li', { key }, label))),
          bot.main_session_id
            ? h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void syncMain() }, '一键同步到主对话')
            : h('span', { className: 'kode-secondary' }, '这个伙伴还没有主对话，开始一次对话即可。')),
        workspaceChanged && bot.main_session_id && h('div', { className: 'kode-bot-sync-notice', role: 'status' },
          h('strong', null, '默认工作区已改'),
          h('span', { className: 'kode-secondary' }, '保存后主对话仍留在原目录；要换到新目录请重开对话。'),
          h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void reopenFresh() }, '在新工作区重开对话')))
      : tab === 'connectors' ? h(BotConnectorsPanel, { bot, data })
      : tab === 'automation' ? h(React.Fragment, null,
        h(BotsKanbanBoard, { data, ui, singleBot: bot }),
        h(BotWatches, { bot, workspaces: data.workspaces, ui, routines: data.routines ?? [], onOpenConnectors: () => selectTab('connectors') }))
      : h('div', { className: 'kode-bot-advanced' },
        h(BotSkillsPanel, { bot }),
        h('p', { className: 'kode-secondary' }, kodeT('记忆范围 bot:{id}', { id: bot.id })),
        h('p', { className: 'kode-secondary' }, kodeT('伙伴空间 {home}', { home: bot.home ?? '—' })),
        previousSessions.length > 0 && h(SelectField, {
          label: '切换主会话', value: '', disabled: busy,
          options: [{ value: '', label: '选择已有会话' }, ...previousSessions.map(row => ({ value: row.id, label: row.title }))],
          onChange: async session => {
            if (!session) return
            const result = await run({ action: 'restore_main', id: bot.id, session }, true)
            if (result?.sessionId) await ui?.()?.openSession(result.sessionId)
          },
        }),
        h('div', { className: 'kode-bot-actions' },
          h(Button, {
            disabled: busy || !bot.agent,
            onClick: async () => {
              const result = await run({ action: 'greet', id: bot.id, force: true, idempotency_key: `bot-greet-retry-${bot.id}-${Date.now()}` })
              if (result?.sessionId) { void refreshBots(); await ui?.()?.openSession(result.sessionId) }
            },
          }, '重新打招呼'),
          bot.main_session_id && h(Button, { disabled: busy, onClick: () => void run({ action: 'forget', id: bot.id }) }, '下次开始新对话')),
        h('div', { className: 'kode-bot-danger' },
          h('span', null, h('strong', null, '删除伙伴'), h('span', { className: 'kode-secondary' }, '它的会话、伙伴空间里的文件和记忆都会保留。')),
          h(Button, { variant: 'outline', disabled: busy, onClick: async () => { if (confirm(kodeT('删除「{name}」？', { name: bot.name })) && await run({ action: 'delete', id: bot.id })) { onDeleted?.(); closeSettings() } } }, '删除')))
    const leave = () => { if (!dirty || confirm('有未保存的修改，确定离开？')) closeSettings() }
    return h('div', { className: `kode-bot-settings${embedded ? ' is-embedded' : ''}` },
      !embedded && h('header', { className: 'kode-bot-settings-head' },
        h(Button, { variant: 'ghost', size: 'sm', onClick: leave }, '‹ 伙伴'),
        h(BotAvatar, { bot: draft, size: 32 }),
        h('h2', null, bot.name, h('span', { className: 'kode-secondary' }, ' · 伙伴设置'))),
      h('div', { className: 'kode-bot-settings-body' },
        h('nav', { className: 'kode-bot-settings-nav', 'aria-label': '设置分类' }, ...BOT_SETTINGS_TABS.map(([id, label]) => h('button', { key: id, type: 'button', 'aria-current': tab === id ? 'page' : undefined, onClick: () => selectTab(id) }, label, id === 'skills' && bot.skills?.length ? h('span', { className: 'kode-bot-nav-count' }, bot.skills.length) : id === 'automation' && openTasks ? h('span', { className: 'kode-bot-nav-count' }, openTasks) : id === 'connectors' && activeConnectors ? h('span', { className: 'kode-bot-nav-count' }, activeConnectors) : null))),
        h('div', { className: 'kode-bot-settings-pane' }, body, notice && h('p', { className: 'kode-config-note', role: 'status' }, notice), h(Failure, { text: error }))),
      editable && h('footer', { className: 'kode-bot-settings-foot' },
        dirty && h('span', { className: 'kode-secondary' }, '有未保存的修改'),
        h(Button, { variant: 'outline', disabled: busy || !dirty, onClick: () => setDraft({ ...bot }) }, '撤销修改'),
        h(Button, { variant: 'primary', disabled: busy || (!dirty && !needsAgentSync) || !draft.name?.trim() || !draft.backend_key, onClick: () => void (needsAgentSync && !dirty ? syncMain() : save()) }, busy ? '保存中…' : needsAgentSync && !dirty ? '同步到原对话' : '保存')))
  }
  /** The in-conversation 设置 view: a partner's main session and its children edit one shared settings page. */
  function BotSessionSettingsView({ sessionId }) {
    const { data, error } = useBots()
    const bot = botOfSession(data, sessionId)
    if (!bot) return error ? h('div', { className: 'kode-bot-settings-view' }, h(Failure, { text: error })) : null
    return h('div', { className: 'kode-bot-settings-view' },
      h(BotSettingsPage, { key: bot.id, bot, data, embedded: true, ui: () => avatarContext?.get?.('uiWorkspace') }))
  }
  // Where bots without a chosen workspace keep their own folder.
  function BotsRoot({ data, busy, act }) {
    const [path, setPath] = useState(null)
    const editing = path !== null
    return h('div', { className: 'kode-agent-row kode-bots-root' },
      h('div', { className: 'kode-agent-row-head' },
        h('span', { className: 'kode-agent-name' }, '伙伴空间目录'),
        !editing && h('span', { className: 'kode-secondary' }, data.root),
        !editing && h(Button, { size: 'sm', variant: 'outline', className: 'kode-agent-edit', disabled: busy, onClick: () => setPath(data.root) }, '更改')),
      editing && h('form', { className: 'kode-agent-editor', onSubmit: async event => { event.preventDefault(); const root = path.trim(); if (await act({ action: 'set_root', root: root && root !== data.default_root ? root : null })) setPath(null) } },
        h('label', { className: 'kode-field' }, h('span', null, '没有指定工作区的伙伴，会在这里各有一个文件夹。已有的文件不会自动搬过去。'), h('input', { value: path, disabled: busy, onChange: event => setPath(event.target.value) })),
        h('div', { className: 'kode-settings-footer' },
          h(Button, { type: 'button', variant: 'ghost', disabled: busy, onClick: () => setPath(data.default_root) }, '恢复默认'),
          h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setPath(null) }, '取消'),
          h(Button, { type: 'submit', variant: 'primary', disabled: busy }, '保存'))))
  }
  // 关注: events that wake a bot into its own run (no timers). Kode matches
  // events and starts the runs; this is where they are set up and reviewed.
