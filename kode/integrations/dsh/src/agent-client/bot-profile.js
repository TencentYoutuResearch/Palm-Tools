  // Bots ("伙伴"): named agents shared with Kode. A bot's contact opens its
  // main conversation; the first message starts it with the bot's persona.
  const BOT_CEILINGS = [{ value: 'plan', label: '只做计划' }, { value: 'default', label: '改动前询问' }, { value: 'acceptEdits', label: '可以改文件' }, { value: 'bypassPermissions', label: '完全访问' }]
  async function botsCall(body, host) {
    const targetHost = host || 'local'
    const response = await fetchHost('/api/kode/bots', body ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin', cache: 'no-store' }, targetHost)
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '伙伴暂不可用')
    if (targetHost === 'local' && body && body.action !== 'resolve_workspace_path' && kodeEmbedded()) window.kodeHost?.request('bots-changed')
    return value
  }
  // One roster for the sidebar section and the Bots page, plus per-host cache for remote hosts.
  let botsSnapshot = { data: null, error: '' }, botsPending
  const botsListeners = new Set()
  const botsStore = { subscribe: fn => { botsListeners.add(fn); return () => botsListeners.delete(fn) }, getSnapshot: () => botsSnapshot }
  const EMPTY_REMOTE_BOTS = Object.freeze({ data: null, error: '' })
  const remoteBotsCache = new Map()
  const remoteBotsListeners = new Set()
  const remoteBotsPending = new Map()
  function getBotsSnapshot(host) {
    if (!host || host === 'local') return botsSnapshot
    return remoteBotsCache.get(host) ?? EMPTY_REMOTE_BOTS
  }
  // A cold host answers with the roster first and fills the session directory,
  // watches and connectors in the background. Poll for the complete view with
  // exponential backoff and a tight attempt budget instead of hammering cold IO.
  let botsPartialTimer, botsPartialAttempts = 0, botsLastFetchedAt = 0
  const BOTS_PARTIAL_DELAYS = [400, 800, 1600, 3000, 5000, 8000, 10000, 12000]
  const MAX_BOTS_PARTIAL_POLLS = BOTS_PARTIAL_DELAYS.length
  function stopBotsPartialPoll() {
    botsPartialAttempts = 0
    if (botsPartialTimer) { clearTimeout(botsPartialTimer); botsPartialTimer = undefined }
  }
  function followBotsPartial() {
    if (botsPartialTimer || botsPartialAttempts >= MAX_BOTS_PARTIAL_POLLS) return
    if (typeof document !== 'undefined' && document.hidden) return
    const delay = BOTS_PARTIAL_DELAYS[botsPartialAttempts] ?? BOTS_PARTIAL_DELAYS[BOTS_PARTIAL_DELAYS.length - 1]
    botsPartialAttempts++
    botsPartialTimer = setTimeout(() => {
      botsPartialTimer = undefined
      if (typeof document !== 'undefined' && document.hidden) return
      void refreshBots()
    }, delay)
  }
  function publishBots(next, host) {
    if (host && host !== 'local') {
      remoteBotsCache.set(host, next)
      for (const listener of remoteBotsListeners) listener()
      return
    }
    botsSnapshot = next
    if (!next.data?.partial || next.error) stopBotsPartialPoll()
    if (next.data && !next.error && typeof syncPartnerTopbarHintsFromBots === 'function') {
      syncPartnerTopbarHintsFromBots(next.data)
    }
    for (const listener of botsListeners) listener()
    if (next.data?.partial && !next.error) followBotsPartial()
  }
  async function refreshBots({ minIntervalMs = 0, host } = {}) {
    if (host && host !== 'local') {
      if (remoteBotsPending.has(host)) return remoteBotsPending.get(host)
      const req = botsCall(undefined, host).then(
        data => { publishBots({ data, error: '' }, host) },
        error => publishBots({ ...getBotsSnapshot(host), error: error.message }, host),
      ).finally(() => { remoteBotsPending.delete(host) })
      remoteBotsPending.set(host, req)
      return req
    }
    if (botsPending) return botsPending
    if (minIntervalMs > 0 && botsSnapshot.data && !botsSnapshot.data.partial && !botsSnapshot.error && botsLastFetchedAt > 0 && (Date.now() - botsLastFetchedAt) < minIntervalMs) {
      return botsSnapshot
    }
    botsPending = botsCall().then(
      data => { botsLastFetchedAt = Date.now(); publishBots({ data, error: '' }) },
      error => publishBots({ ...botsSnapshot, error: error.message }),
    ).finally(() => { botsPending = undefined })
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
  let botsWatchingFocus = false, botsFocusAt = 0, botsAvatarFocusAt = 0, botsCatalogCleanup, botsCatalogTimer, botsDirtyWhileHidden = false, botsAvatarsDirtyWhileHidden = false, botsCatalogForce = false
  const BOTS_AVATAR_FOCUS_REVALIDATE_MS = 5 * 60 * 1000
  function followBotsFreshness() {
    if (!botsWatchingFocus) {
      botsWatchingFocus = true
      const avatarsDue = now => (
        typeof avatarsNeedFocusRefresh === 'function'
          ? avatarsNeedFocusRefresh(now, BOTS_AVATAR_FOCUS_REVALIDATE_MS)
          : (typeof avatarSnapshot === 'object' && !avatarSnapshot.loaded) || (now - botsAvatarFocusAt) >= BOTS_AVATAR_FOCUS_REVALIDATE_MS
      )
      const markAvatarsDirty = () => {
        if (typeof document !== 'undefined' && document.hidden) {
          botsAvatarsDirtyWhileHidden = true
          return
        }
        botsAvatarFocusAt = Date.now()
        void loadAvatars(true)
      }
      const reread = () => {
        if (typeof document !== 'undefined' && document.hidden) return
        const now = Date.now()
        const focusDue = now - botsFocusAt >= 30_000
        if (botsAvatarsDirtyWhileHidden) {
          botsAvatarsDirtyWhileHidden = false
          botsAvatarFocusAt = now
          void loadAvatars(true)
        }
        if (botsDirtyWhileHidden) {
          botsDirtyWhileHidden = false
          botsCatalogForce = false
          clearTimeout(botsCatalogTimer)
          botsCatalogTimer = undefined
          botsFocusAt = now
          void refreshBots()
          if (focusDue && avatarsDue(now)) {
            botsAvatarFocusAt = now
            void loadAvatars(true)
          }
          return
        }
        if (botsSnapshot.data?.partial) {
          void refreshBots()
          return
        }
        if (!focusDue) return
        botsFocusAt = now
        void refreshBots({ minIntervalMs: 30_000 })
        if (avatarsDue(now)) {
          botsAvatarFocusAt = now
          void loadAvatars(true)
        }
      }
      window.addEventListener?.('focus', reread)
      window.addEventListener?.('kode-avatars-changed', markAvatarsDirty)
      document.addEventListener?.('visibilitychange', reread)
    }
    const list = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list : undefined
    if (list?.subscribe && !botsCatalogCleanup) {
      const readState = row => {
        const title = row?.title ?? row?.displayTitle ?? row?.projections?.values?.title ?? ''
        const running = row?.running === true ? '1' : row?.running === false ? '0' : ''
        const pending = row?.pendingInteraction?.kind ?? ''
        return `${running}\x1f${pending}\x1f${title}`
      }
      const snapshotById = () => list.getSnapshot?.()?.byId ?? {}
      const trackedIdsOf = byId => {
        const bots = botsSnapshot.data?.bots
        const ids = new Set()
        if (Array.isArray(bots)) {
          for (const bot of bots) {
            if (bot?.main_session_id) ids.add(String(bot.main_session_id))
            for (const row of bot?.sessions ?? []) if (row?.id) ids.add(String(row.id))
          }
        }
        if (ids.size) {
          for (const id of Object.keys(byId)) {
            const parent = byId[id]?.parentSessionId ?? byId[id]?.parentId
            if (parent != null && ids.has(String(parent))) ids.add(id)
          }
        }
        return ids
      }
      let lastById = snapshotById()
      const seenStates = new Map()
      const seenRows = new Map()
      for (const id of Object.keys(lastById)) {
        const row = lastById[id]
        seenStates.set(id, readState(row))
        seenRows.set(id, row)
      }
      botsCatalogCleanup = list.subscribe(() => {
        if (typeof transport !== 'undefined' && (transport?.current ?? 'local') !== 'local') return
        const byId = snapshotById()
        if (byId === lastById) return
        lastById = byId
        const keys = Object.keys(byId)
        let idsChanged = keys.length !== seenStates.size
        if (!idsChanged) {
          for (let i = 0; i < keys.length; i++) {
            if (!seenStates.has(keys[i])) { idsChanged = true; break }
          }
        }
        let metaChanged = false
        const trackedIds = trackedIdsOf(byId)
        for (const id of trackedIds) {
          if (!Object.hasOwn(byId, id)) continue
          const row = byId[id]
          if (seenRows.get(id) === row && seenStates.has(id)) continue
          const nextState = readState(row)
          if (seenStates.has(id) && seenStates.get(id) !== nextState) metaChanged = true
          seenStates.set(id, nextState)
          seenRows.set(id, row)
        }
        if (idsChanged) {
          const keySet = new Set(keys)
          for (const id of seenStates.keys()) {
            if (!keySet.has(id)) {
              seenStates.delete(id)
              seenRows.delete(id)
            }
          }
          for (let i = 0; i < keys.length; i++) {
            const id = keys[i]
            if (!seenStates.has(id)) {
              const row = byId[id]
              seenStates.set(id, readState(row))
              seenRows.set(id, row)
            }
          }
        }
        if (!idsChanged && !metaChanged) return
        if (idsChanged) botsCatalogForce = true
        if (typeof document !== 'undefined' && document.hidden) {
          botsDirtyWhileHidden = true
          clearTimeout(botsCatalogTimer)
          botsCatalogTimer = undefined
          return
        }
        clearTimeout(botsCatalogTimer)
        const delay = botsCatalogForce ? 1000 : 1500
        botsCatalogTimer = setTimeout(() => {
          botsCatalogTimer = undefined
          const force = botsCatalogForce
          botsCatalogForce = false
          if (typeof document !== 'undefined' && document.hidden) {
            botsDirtyWhileHidden = true
            return
          }
          void refreshBots(force ? undefined : { minIntervalMs: 3000 })
        }, delay)
      })
    }
  }
  botsListeners.add(() => {
    const bots = botsSnapshot.data?.bots ?? []
    if (avatarSnapshot.loaded && !avatarPending && bots.some(bot => bot.avatar && !(typeof findAvatarArtwork === 'function' ? findAvatarArtwork(avatarSnapshot.avatars, bot.avatar) : avatarSnapshot.avatars.some(row => row.id === bot.avatar || row.aliases?.includes(bot.avatar))))) void loadAvatars(true)
  })
  // Rows that only decorate a session read the roster without fetching it;
  // the sidebar's 伙伴 group keeps it fresh.
  const remoteBotsSubscribe = fn => { remoteBotsListeners.add(fn); return () => remoteBotsListeners.delete(fn) }
  function useBotsData(host) {
    const targetHost = host && host !== 'local' ? host : 'local'
    const subscribe = targetHost === 'local' ? botsStore.subscribe : remoteBotsSubscribe
    const getSnapshot = (typeof useCallback === 'function' ? useCallback : fn => fn)(() => getBotsSnapshot(targetHost), [targetHost])
    return useSyncExternalStore(subscribe, getSnapshot).data
  }
  function useBots(host) {
    const targetHost = host && host !== 'local' ? host : 'local'
    const subscribe = targetHost === 'local' ? botsStore.subscribe : remoteBotsSubscribe
    const getSnapshot = (typeof useCallback === 'function' ? useCallback : fn => fn)(() => getBotsSnapshot(targetHost), [targetHost])
    const snapshot = useSyncExternalStore(subscribe, getSnapshot)
    useEffect(() => {
      if (targetHost === 'local') { followBotsFreshness(); followBotNotifications(); void refreshBots() }
      else void refreshBots({ host: targetHost })
    }, [targetHost])
    return snapshot
  }
  // Lucide Heart, Users and Plug, rendered at the sidebar's native icon size.
  const companionIcon = size => navIcon(size, h('path', { d: 'M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5' }))
  const teamIcon = size => navIcon(size, h('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 3.128a4 4 0 0 1 0 7.744 M22 21v-2a4 4 0 0 0-3-3.87' }), h('circle', { cx: 9, cy: 7, r: 4 }))
  const navigationStrokeOn24Grid = navigationStrokeWidth * 24 / sidebarIconSize
  function navIcon(size = sidebarIconSize, ...children) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: navigationStrokeWidth * 24 / size, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, ...children)
  }
  const pluginMask = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="1 1 22 22" fill="none" stroke="black" stroke-width="${navigationStrokeWidth * 22 / sidebarIconSize}" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5 M15 8V2 M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z M9 8V2"/></svg>`)
  // Lucide Timer (ISC), https://lucide.dev/icons/timer
  const automationMask = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="${navigationStrokeOn24Grid}" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15.5" y1="13" y2="9.5"/><circle cx="12" cy="13" r="9"/></svg>`)
  function BotsNavGlyph({ size } = {}) {
    return h('span', { className: 'kode-bots-glyph', 'aria-hidden': true },
      h('span', { className: 'kode-bots-heart' }, companionIcon(size)),
      h('span', { className: 'kode-bots-chevron' }, h(IconChevronDownOutlineRegular, { size })))
  }
  function openBotStart(id, fallback = null) {
    requestedBotStart = fallback && id ? { id, ...fallback } : id
    openBotsPage?.()
    window.dispatchEvent?.(new CustomEvent('kode-bot-start'))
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
  // Watches are a local long poll. An SSH host's roster uses this inert store so
  // switching devices neither starts another poll nor mixes local badge facts in.
  const EMPTY_BOTS_WATCHES = Object.freeze({ data: null, error: '' })
  const emptyBotsWatchesStore = { subscribe: () => () => {}, getSnapshot: () => EMPTY_BOTS_WATCHES }
  const EMPTY_AVATAR_LIBRARY = Object.freeze({ avatars: [], loaded: true, error: '' })
  let botsCollapsed = (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem(BOTS_COLLAPSED_KEY) === '1' } catch { return false } })()
  const botsCollapseListeners = new Set()
  const botsCollapseStore = { subscribe: fn => { botsCollapseListeners.add(fn); return () => botsCollapseListeners.delete(fn) }, getSnapshot: () => botsCollapsed }
  function setBotsCollapsed(next) {
    botsCollapsed = Boolean(next)
    try { localStorage?.setItem(BOTS_COLLAPSED_KEY, botsCollapsed ? '1' : '0') } catch { /* ignore */ }
    for (const listener of botsCollapseListeners) listener()
  }
  function useBotsCollapsed() { return useSyncExternalStore(botsCollapseStore.subscribe, botsCollapseStore.getSnapshot) }
  // Sidebar display style: `sections` (cards) or `rail` (compact avatar grid/rail).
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
  // Partner sidebar dynamic status/activity sorting toggle (defaults to true).
  const BOTS_AUTO_SORT_KEY = 'kode.dsh.botsAutoSort'
  let botsAutoSort = (() => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem(BOTS_AUTO_SORT_KEY) !== '0' : true } catch { return true } })()
  const botsAutoSortListeners = new Set()
  const botsAutoSortStore = {
    subscribe: fn => { botsAutoSortListeners.add(fn); return () => botsAutoSortListeners.delete(fn) },
    getSnapshot: () => botsAutoSort,
  }
  function setBotsAutoSort(next) {
    const value = Boolean(next)
    if (botsAutoSort === value) return
    botsAutoSort = value
    try { localStorage?.setItem(BOTS_AUTO_SORT_KEY, botsAutoSort ? '1' : '0') } catch { /* ignore */ }
    for (const listener of botsAutoSortListeners) listener()
  }
  function useBotsAutoSort() {
    return useSyncExternalStore(botsAutoSortStore.subscribe, botsAutoSortStore.getSnapshot)
  }
  // Optional sidebar workspace visibility (shared between sidebar header action and Kode Settings).
  const SIDEBAR_WORKSPACES_HIDDEN_KEY = 'kode.dsh.sidebarWorkspacesHidden'
  let sidebarWorkspacesHidden = (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem(SIDEBAR_WORKSPACES_HIDDEN_KEY) === '1' } catch { return false } })()
  const sidebarWorkspacesHiddenListeners = new Set()
  const sidebarWorkspacesHiddenStore = {
    subscribe: fn => { sidebarWorkspacesHiddenListeners.add(fn); return () => sidebarWorkspacesHiddenListeners.delete(fn) },
    getSnapshot: () => sidebarWorkspacesHidden,
  }
  function setSidebarWorkspacesHidden(next) {
    const value = Boolean(next)
    if (sidebarWorkspacesHidden === value) return
    sidebarWorkspacesHidden = value
    try { localStorage?.setItem(SIDEBAR_WORKSPACES_HIDDEN_KEY, sidebarWorkspacesHidden ? '1' : '0') } catch { /* ignore */ }
    for (const listener of sidebarWorkspacesHiddenListeners) listener()
  }
  function useSidebarWorkspacesHidden() {
    return useSyncExternalStore(sidebarWorkspacesHiddenStore.subscribe, sidebarWorkspacesHiddenStore.getSnapshot)
  }
  /** Latest activity across the bot's sessions, falling back to the roster's own stamp.
   *  bot-status.js owns that stamp; this section only formats it. */
  function botShortTime(at) {
    if (!at) return ''
    const date = new Date(at), now = new Date()
    const sameDay = date.toDateString() === now.toDateString()
    if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1)
    if (date.toDateString() === yesterday.toDateString()) return kodeT('昨天')
    return date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })
  }
  const BOT_SNIPPET_SOURCE_LIMIT = 1024
  const BOT_SNIPPET_MAX_CODE_POINTS = 200
  const BOT_SNIPPET_CACHE_LIMIT = 256
  const BOT_SNIPPET_MD_HINT = /[*_`~[\]#>\\&<|+=-]|\d[.)]/
  const BOT_SNIPPET_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  const botSnippetPlainCache = new Map()
  let botSnippetPlainExtractor, botSnippetPlainLocalePrefix
  function clipBotSnippetUtf16(text, maxUnits) {
    if (text.length <= maxUnits) return text
    if (maxUnits <= 0) return ''
    const last = text.charCodeAt(maxUnits - 1)
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits)
  }
  function clipBotSnippetCodePoints(text, maxChars) {
    if (text.length <= maxChars) return text
    let out = '', count = 0
    for (const ch of text) {
      if (count >= maxChars) break
      out += ch
      count++
    }
    return out
  }
  // session-message-preview folds newlines into single spaces up to 100 code points;
  // restore start-of-line code fences so GFM AST extracts code instead of swallowing the info line.
  function unfoldSingleLineBotFence(source) {
    if (/[\r\n]/.test(source)) return source
    const match = /^ {0,3}(`{3,}|~{3,})([A-Za-z][A-Za-z0-9_+#.-]{0,23})?(?:\s+([\s\S]*?))?(?:\s+\1)?\s*$/.exec(source)
    if (!match) return source
    if (match[1][0] === '`' && match[3]?.includes(match[1])) return source
    return match[3] ? `${match[1]}${match[2] ?? ''}\n${match[3]}\n${match[1]}` : ''
  }
  function fallbackBotMarkdownPlainText(markdown) {
    const lines = String(markdown ?? '').replace(/\0/g, '').replace(/\r\n?/g, '\n').split('\n')
    const blockLines = []
    let fence = null
    for (const line of lines) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      const marker = m && !(m[1][0] === '`' && m[2].includes('`')) ? m[1] : null
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length && !m[2].trim()) fence = null
        else blockLines.push(line)
        continue
      }
      if (marker) { fence = marker; continue }
      let rest = line
      while (/^[ \t]{0,3}>/.test(rest)) rest = rest.replace(/^[ \t]{0,3}>[ \t]?/, '')
      if (/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/.test(rest)) continue
      rest = rest
        .replace(/^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/, '')
        .replace(/[ \t]+#+[ \t]*$/, '')
        .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '')
      const tokens = []
      const stash = value => `\0${tokens.push(value) - 1}\0`
      let inline = '', i = 0
      while (i < rest.length) {
        const ch = rest[i]
        if (ch === '\\' && i + 1 < rest.length && /[\\`*_~[\]()#+\-.!>|]/.test(rest[i + 1])) {
          inline += stash(rest[i + 1])
          i += 2
          continue
        }
        if (ch === '`') {
          let runEnd = i
          while (runEnd < rest.length && rest[runEnd] === '`') runEnd++
          const ticks = rest.slice(i, runEnd)
          let searchFrom = runEnd, closeAt = -1
          while (searchFrom < rest.length) {
            const idx = rest.indexOf(ticks, searchFrom)
            if (idx === -1) break
            let after = idx + ticks.length
            while (after < rest.length && rest[after] === '`') after++
            if (after - idx === ticks.length) { closeAt = idx; break }
            searchFrom = after
          }
          if (closeAt !== -1) {
            let code = rest.slice(runEnd, closeAt)
            if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
            inline += stash(code)
            i = closeAt + ticks.length
            continue
          }
        }
        inline += ch
        i++
      }
      inline = inline
        .replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+["'][^"']*["'])?\s*\)/g, '$1')
        .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+["'][^"']*["'])?\s*\)/g, '$1')
        .replace(/<((?:https?|mailto):[^>\s]+)>/gi, '$1')
        .replace(/\*\*(?!\s)([^\s*](?:[\s\S]*?[^\s*])?)\*\*/g, '$1')
        .replace(/(?<![\p{L}\p{N}_])__(?!\s)([^\s_](?:[\s\S]*?[^\s_])?)__(?![\p{L}\p{N}_])/gu, '$1')
        .replace(/~~(?!\s)([^\s~](?:[\s\S]*?[^\s~])?)~~/g, '$1')
        .replace(/(?<!\*)\*(?!\*|\s)([^\s*](?:[^*\r\n]*?[^\s*])?)\*(?!\*)/g, '$1')
        .replace(/(?<![\p{L}\p{N}_])_(?!_|\s)([^\s_](?:[^_\r\n]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, '$1')
        .replace(/&(amp|lt|gt|quot|apos|#39|#x27|nbsp);/gi, (full, ent) => {
          const key = ent.toLowerCase()
          return key === '#39' || key === '#x27' ? "'" : (BOT_SNIPPET_ENTITIES[key] ?? full)
        })
        .replace(/\0(\d+)\0/g, (_, idx) => tokens[Number(idx)] ?? '')
      blockLines.push(inline)
    }
    return blockLines.join(' ').replace(/\s+/g, ' ').trim()
  }
  function stripBotMarkdownBody(body, extractor) {
    if (!body) return ''
    if (!BOT_SNIPPET_MD_HINT.test(body)) return clipBotSnippetCodePoints(body.replace(/\s+/g, ' ').trim(), BOT_SNIPPET_MAX_CODE_POINTS)
    const prepared = unfoldSingleLineBotFence(body)
    if (!prepared) return ''
    let plain
    if (extractor) {
      try { plain = extractor(prepared) } catch { plain = undefined }
    }
    if (typeof plain !== 'string') plain = fallbackBotMarkdownPlainText(prepared)
    return clipBotSnippetCodePoints(plain.replace(/\s+/g, ' ').trim(), BOT_SNIPPET_MAX_CODE_POINTS)
  }
  function plainBotSnippet(raw) {
    if (typeof raw !== 'string') return ''
    const first = raw.search(/\S/)
    if (first < 0) return ''
    const bounded = clipBotSnippetUtf16(
      first === 0 && raw.length <= BOT_SNIPPET_SOURCE_LIMIT ? raw : raw.slice(first, first + BOT_SNIPPET_SOURCE_LIMIT + 2),
      BOT_SNIPPET_SOURCE_LIMIT,
    ).trimEnd()
    if (!bounded) return ''
    const extractor = typeof extractMarkdownPlainText === 'function' ? extractMarkdownPlainText : null
    const localePrefix = typeof kodeT === 'function' ? kodeT('你：{text}', { text: '' }) : ''
    if (botSnippetPlainExtractor !== extractor || botSnippetPlainLocalePrefix !== localePrefix) {
      botSnippetPlainCache.clear()
      botSnippetPlainExtractor = extractor
      botSnippetPlainLocalePrefix = localePrefix
    }
    const cached = botSnippetPlainCache.get(bounded)
    if (cached !== undefined) {
      botSnippetPlainCache.delete(bounded)
      botSnippetPlainCache.set(bounded, cached)
      return cached
    }
    let prefix = '', body = bounded
    if (localePrefix && bounded.startsWith(localePrefix)) {
      prefix = localePrefix
      body = bounded.slice(localePrefix.length).replace(/^[ \t]+/, '')
    } else {
      const match = /^(你：|You:\s+)/.exec(bounded)
      if (match) {
        prefix = match[1]
        body = bounded.slice(match[0].length)
      }
    }
    let result
    if (prefix) {
      if (!body) result = prefix.trim()
      else {
        const cleanBody = stripBotMarkdownBody(body, extractor)
        result = cleanBody ? `${prefix}${cleanBody}` : ''
      }
    } else {
      result = stripBotMarkdownBody(body, extractor)
    }
    if (botSnippetPlainCache.size >= BOT_SNIPPET_CACHE_LIMIT) {
      botSnippetPlainCache.delete(botSnippetPlainCache.keys().next().value)
    }
    botSnippetPlainCache.set(bounded, result)
    return result
  }
  /** One line of the most recent conversation: the server preview, else an older preview field, else the main session's title. */
  function botLastSnippet(bot, catalogById) {
    const preview = bot?.last_message_preview
    if (preview && typeof preview.text === 'string' && preview.text.trim()) {
      const text = plainBotSnippet(preview.text)
      if (text) return preview.role === 'user' ? kodeT('你：{text}', { text }) : text
    }
    for (const candidate of [bot?.last_message, bot?.last_preview, bot?.preview, bot?.snippet]) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue
      const text = plainBotSnippet(candidate)
      if (text) return text
    }
    const main = bot?.main_session_id ? catalogById?.[bot.main_session_id] : undefined
    const title = main?.title ?? main?.projections?.values?.title ?? (bot?.sessions ?? []).find(row => row.id === bot?.main_session_id)?.title
    if (typeof title === 'string' && title.trim()) {
      const text = plainBotSnippet(title)
      if (text) return text
    }
    return typeof bot?.tagline === 'string' && bot.tagline.trim() ? (plainBotSnippet(bot.tagline) || bot.tagline.trim()) : ''
  }
  /** Everything waiting for you across bots: plans, drafted messages, tasks
   *  and runs that need you — inboxItems() now lives in bot-status.js. */
  function useSessionStatuses() {
    const source = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const sourceKey = typeof cordisKey === 'function'
      ? cordisKey(source)
      : (typeof Symbol === 'function' && source && typeof source === 'object' ? (source[Symbol.for('cordis.original')] ?? source) : source)
    const rawSourceRef = typeof useRef === 'function' ? useRef(source) : null
    const sourceRef = rawSourceRef && typeof rawSourceRef === 'object' && 'current' in rawSourceRef ? rawSourceRef : { current: source }
    sourceRef.current = source
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(
      listener => (sourceKey && typeof sourceRef.current?.subscribe === 'function' ? sourceRef.current.subscribe(listener) : emptyAvatarSubscribe(listener)),
      [sourceKey],
    )
    const getSnapshot = stabilize(
      () => (sourceKey && typeof sourceRef.current?.getSnapshot === 'function' ? sourceRef.current.getSnapshot() : emptyAvatarSnapshot()),
      [sourceKey],
    )
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  /** Unread bot notifications, only when the roster or the notification feed
   *  carries an explicit unread field; the badge itself is the unified
   *  partnerStatus().unreadCount, which also folds in local unseen watch runs.
   *  A child session finishing on its own never raises a badge; the pure
   *  counter lives in bot-status.js. */
  /** 3A: opening a partner clears every fact behind that badge on its own host. */
  const markingRead = new Map()
  function markBotNotificationsRead(bot, host) {
    const targetHost = host && host !== 'local' ? host : 'local'
    const key = `${targetHost}:${bot?.id}`
    // Only the local board owns watch runs; a remote roster keeps its own counts.
    const watches = targetHost === 'local' && typeof watchesSnapshot === 'object' ? watchesSnapshot?.data : undefined
    if (!bot?.id) return
    const unread = partnerStatus(bot, watches).unreadCount
    if (unread <= 0) { markingRead.delete(key); return }
    // The roster and the board push their clears separately: one request per
    // unread epoch. Any smaller count on the way down is the same epoch,
    // whichever push arrives first.
    if ((markingRead.get(key) ?? 0) >= unread) return
    markingRead.set(key, unread)
    void botsCall({ action: 'mark_notifications_read', id: bot.id }, targetHost)
      .then(value => { if (value?.bots) publishBots({ data: value, error: '' }, targetHost) })
      .catch(() => { markingRead.delete(key) /* The badge stays until the service confirms; the next open retries. */ })
  }
  /** The bot's sessions waiting on you (approval, plan review, question), main first.
   *  That pure list is botPendingSessions() in bot-status.js; below are the
   *  store-backed linked-session views used by the avatar state. */
  function botLinkedSessionIds(bot, catalogById, links) {
    const ids = new Set(botSessionIds(bot, catalogById))
    const tree = links ?? (typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined)
    if (Array.isArray(tree) && tree.length) {
      let byParent = typeof getSessionTreeChildrenByParent === 'function'
        ? getSessionTreeChildrenByParent(tree)
        : null
      if (!byParent) {
        const treeCache = botLinkedSessionIds._treeCache ??= new WeakMap()
        byParent = treeCache.get(tree)
        if (!byParent) {
          byParent = new Map()
          for (const link of tree) {
            if (!link?.parent || !link.child || link.archived || link.parent === link.child) continue
            const key = String(link.parent)
            let list = byParent.get(key)
            if (!list) { list = []; byParent.set(key, list) }
            list.push(link.child)
          }
          treeCache.set(tree, byParent)
        }
      }
      const queue = [...ids]
      for (const parent of queue) {
        for (const child of byParent.get(String(parent)) ?? []) {
          if (ids.has(child)) continue
          ids.add(child)
          queue.push(child)
        }
      }
    }
    return [...ids]
  }
  function botActivityState(bot, statuses, catalogById, watches, links) {
    const ids = botLinkedSessionIds(bot, catalogById, links)
    const running = id => {
      const live = statuses?.get?.(id)
      if (live && typeof live.running === 'boolean') return live.running
      return catalogById?.[id]?.running === true
    }
    if (bot?.main_session_id && running(bot.main_session_id)) return 'ongoing'
    if (watches?.runs?.some(run => run.bot === bot?.id && ['starting', 'running'].includes(run.status))) return 'ongoing'
    if (ids.some(id => id !== bot?.main_session_id && running(id))) return 'delegating'
    return undefined
  }
  const botsByIdCache = new WeakMap()
  function findBotById(bots, id) {
    if (!id || !Array.isArray(bots) || !bots.length) return undefined
    let map = botsByIdCache.get(bots)
    if (!map) {
      map = new Map()
      for (const row of bots) {
        if (row?.id != null && !map.has(row.id)) map.set(row.id, row)
      }
      botsByIdCache.set(bots, map)
    }
    return map.get(id)
  }
  function botVisualState(bot, statuses, catalogById, watches, links, dirSessions) {
    const resolvedDirSessions = dirSessions ?? (typeof workspaceDirectoryStore === 'object'
      ? (() => {
        const dirSnap = workspaceDirectoryStore?.getSnapshot?.()
        return typeof getDirectoryHostSessions === 'function'
          ? getDirectoryHostSessions(dirSnap, 'local')
          : dirSnap?.hosts?.find?.(host => host.id === 'local')?.sessions
      })()
      : undefined)
    const dirLookup = typeof getDirSessionsById === 'function'
      ? getDirSessionsById(resolvedDirSessions)
      : (Array.isArray(resolvedDirSessions) ? new Map(resolvedDirSessions.filter(row => row?.id != null).map(row => [row.id, row])) : resolvedDirSessions)
    const dirRowOf = id => (dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id])
    const directIds = botSessionIds(bot, catalogById)
    const ids = botLinkedSessionIds(bot, catalogById, links)
    const isPending = id => Boolean(statuses?.get?.(id)?.pendingInteraction ?? catalogById?.[id]?.pendingInteraction)
    const isRunning = id => {
      const live = statuses?.get?.(id)
      if (live && typeof live.running === 'boolean') return live.running
      if (typeof catalogById?.[id]?.running === 'boolean') return catalogById[id].running
      return dirRowOf(id)?.running === true
    }
    if (directIds.some(isPending)) return 'awaiting'
    const mainId = bot?.main_session_id
    if (mainId && isRunning(mainId)) return 'running'
    const childWorking = ids.some(id => id !== mainId && (isRunning(id) || isPending(id)))
    const watchWorking = Boolean(watches?.runs?.some(run => run.bot === bot?.id && ['starting', 'running', 'needs_user'].includes(run.status)))
    if (childWorking || watchWorking) return 'delegating'
    const mainDone = Boolean(mainId) && !isRunning(mainId) && Boolean(
      statuses?.get?.(mainId)?.completionUnread
      ?? catalogById?.[mainId]?.completionUnread
      ?? catalogById?.[mainId]?.completed
      ?? dirRowOf(mainId)?.completed,
    )
    if (mainDone || botNotificationUnread(bot, watches) > 0) return 'done'
    return 'idle'
  }
  function botsActivitySummary(bots, statuses, catalogById, watches, links) {
    const resolvedLinks = links ?? (typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined)
    const localeSnap = (typeof kodeLocaleRuntime !== 'undefined' ? kodeLocaleRuntime?.getSnapshot?.() : undefined)
      ?? (typeof avatarContext !== 'undefined' ? avatarContext?.get?.('locale')?.getSnapshot?.() : undefined)
    const localeKey = localeSnap ? `${localeSnap.active ?? ''}:${localeSnap.revision ?? ''}` : ''
    const cache = botsActivitySummary._cache ??= new WeakMap()
    const keyObj = bots && typeof bots === 'object' ? bots : null
    const cached = keyObj ? cache.get(keyObj) : botsActivitySummary._emptyCache
    if (
      cached
      && cached.bots === bots
      && cached.statuses === statuses
      && cached.catalogById === catalogById
      && cached.watches === watches
      && cached.links === resolvedLinks
      && cached.localeKey === localeKey
    ) {
      return cached.result
    }
    let ongoing = 0, delegating = 0
    for (const bot of bots ?? []) {
      const state = botActivityState(bot, statuses, catalogById, watches, links)
      if (state === 'ongoing') ongoing++
      else if (state === 'delegating') delegating++
    }
    const state = ongoing > 0 ? 'ongoing' : delegating > 0 ? 'delegating' : undefined
    const label = [
      ongoing ? kodeT('{n} 位伙伴进行中', { n: ongoing }) : '',
      delegating ? kodeT('{n} 位伙伴委派中', { n: delegating }) : '',
    ].filter(Boolean).join(' · ')
    const result = { state, ongoing, delegating, label }
    const entry = { bots, statuses, catalogById, watches, links: resolvedLinks, localeKey, result }
    if (keyObj) cache.set(keyObj, entry)
    else botsActivitySummary._emptyCache = entry
    return result
  }
  function BotPinIcon({ pinned = false, size = 14, tilted = true, strokeWidth = 1.9 } = {}) {
    const content = h('g', tilted ? { transform: 'rotate(35 12 12)' } : null,
      h('path', { d: 'M12 17v5' }),
      h('path', {
        d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
        fill: pinned ? 'currentColor' : 'none',
      }))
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
    }, content)
  }
  function sameBotIdOrder(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  function useFrozenBotOrder(items, getId, sortWithLock, resetKey) {
    if (typeof useRef !== 'function' || typeof useState !== 'function') {
      return { ordered: sortWithLock(items, null), handlers: {}, unlockForPin: () => {} }
    }
    const stateRef = useRef(null)
    if (!stateRef.current) {
      stateRef.current = {
        hovered: false,
        focused: false,
        lockedIds: null,
        bypassOnce: false,
        renderedIds: [],
        sortedIds: [],
        resetKey,
      }
    }
    const [, setFlushTick] = useState(0)
    const state = stateRef.current
    if (!Object.is(state.resetKey, resetKey)) {
      state.resetKey = resetKey
      state.bypassOnce = true
      state.lockedIds = null
    }
    const sorted = sortWithLock(items, null)
    const sortedIds = sorted.map(getId)
    state.sortedIds = sortedIds
    const activeFreeze = state.hovered || state.focused
    let ordered
    if (state.bypassOnce) {
      state.bypassOnce = false
      state.lockedIds = activeFreeze ? sortedIds : null
      ordered = sorted
    } else if (activeFreeze) {
      if (!state.lockedIds) state.lockedIds = state.renderedIds.length ? state.renderedIds : sortedIds
      ordered = sortWithLock(items, state.lockedIds)
    } else {
      state.lockedIds = null
      ordered = sorted
    }
    state.renderedIds = ordered.map(getId)
    const flushIfReleased = () => {
      if (state.hovered || state.focused) return
      const prevLocked = state.lockedIds
      state.lockedIds = null
      if (prevLocked && !sameBotIdOrder(prevLocked, state.sortedIds)) {
        setFlushTick(n => (n || 0) + 1)
      }
    }
    const handlers = {
      onMouseEnter: () => {
        state.hovered = true
        if (!state.lockedIds) state.lockedIds = state.renderedIds
      },
      onMouseLeave: () => {
        state.hovered = false
        flushIfReleased()
      },
      onFocus: () => {
        state.focused = true
        if (!state.lockedIds) state.lockedIds = state.renderedIds
      },
      onBlur: event => {
        const next = event?.relatedTarget
        if (next && event?.currentTarget?.contains?.(next)) return
        state.focused = false
        flushIfReleased()
      },
    }
    const unlockForPin = () => {
      state.bypassOnce = true
      state.lockedIds = null
    }
    return { ordered, handlers, unlockForPin }
  }
  function BotsSidebarSection({ wide = true, openSession, expandSidebar, workspacesHidden = false, bindScrollerRef, host } = {}) {
    const targetHost = host && host !== 'local' ? host : 'local'
    const isLocalHost = targetHost === 'local'
    const collapsed = useBotsCollapsed()
    const style = useBotsSidebarStyle()
    const autoSort = typeof useBotsAutoSort === 'function' ? useBotsAutoSort() : true
    const activityEnabled = typeof useActivityEnabled === 'function' ? useActivityEnabled() : false
    const { data, error } = useBots(targetHost)
    const watchesStoreForHost = isLocalHost && typeof watchesStore === 'object' && watchesStore ? watchesStore : emptyBotsWatchesStore
    const watches = useSyncExternalStore(watchesStoreForHost.subscribe, watchesStoreForHost.getSnapshot).data
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const sourceKey = typeof cordisKey === 'function'
      ? cordisKey(source)
      : (typeof Symbol === 'function' && source && typeof source === 'object' ? (source[Symbol.for('cordis.original')] ?? source) : source)
    const rawSourceRef = typeof useRef === 'function' ? useRef(source) : null
    const sourceRef = rawSourceRef && typeof rawSourceRef === 'object' && 'current' in rawSourceRef ? rawSourceRef : { current: source }
    sourceRef.current = source
    const catalog = avatarContext?.sessions?.list
    const catalogKey = typeof cordisKey === 'function'
      ? cordisKey(catalog)
      : (typeof Symbol === 'function' && catalog && typeof catalog === 'object' ? (catalog[Symbol.for('cordis.original')] ?? catalog) : catalog)
    const rawCatalogRef = typeof useRef === 'function' ? useRef(catalog) : null
    const catalogRef = rawCatalogRef && typeof rawCatalogRef === 'object' && 'current' in rawCatalogRef ? rawCatalogRef : { current: catalog }
    catalogRef.current = catalog
    const readStatuses = () => (isLocalHost ? (sourceRef.current?.getSnapshot?.() ?? emptyAvatarStatuses) : emptyAvatarStatuses)
    const readCatalog = () => (isLocalHost ? catalogRef.current?.getSnapshot?.()?.byId : undefined)
    // Local link/status sources never decorate a remote host's roster.
    const emptyLinks = BotsSidebarSection._emptyLinks ??= Object.freeze([])
    const rosterLinks = isLocalHost ? undefined : emptyLinks
    const readDirSessions = () => {
      if (!isLocalHost) return []
      if (typeof workspaceDirectoryStore !== 'object') return undefined
      const dirSnap = workspaceDirectoryStore?.getSnapshot?.()
      return typeof getDirectoryHostSessions === 'function'
        ? getDirectoryHostSessions(dirSnap, 'local')
        : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
    }
    const subscribe = (typeof useCallback === 'function' ? useCallback : fn => fn)(listener => {
      if (!isLocalHost) return emptyAvatarSubscribe(listener)
      const a = sourceKey ? sourceRef.current?.subscribe?.(listener) : undefined, b = catalogKey ? catalogRef.current?.subscribe?.(listener) : undefined
      const tree = typeof sessionTreeStore === 'object' ? sessionTreeStore?.listeners : undefined
      tree?.add?.(listener)
      const dir = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      return () => { a?.(); b?.(); tree?.delete?.(listener); dir?.() }
    }, [isLocalHost, sourceKey, catalogKey])
    const emptyBotsList = BotsSidebarSection._emptyBots ??= Object.freeze([])
    const snapshotCacheRef = typeof useRef === 'function' ? useRef(null) : { current: null }
    const computeRosterSnapshot = (botsList, statuses, rows, dirSessions) => {
      const treeLinks = typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined
      const cached = snapshotCacheRef.current
      if (
        cached
        && cached.bots === botsList
        && cached.watches === watches
        && cached.statuses === statuses
        && cached.rows === rows
        && cached.dirSessions === dirSessions
        && cached.treeLinks === treeLinks
      ) {
        return cached
      }
      const parts = new Array(botsList.length)
      const entryById = new Map()
      const partnerStates = new Array(botsList.length)
      for (let i = 0; i < botsList.length; i++) {
        const bot = botsList[i]
        const status = partnerStatus(bot, watches, statuses, rows)
        const state = botVisualState(bot, statuses, rows, watches, rosterLinks, dirSessions)
        const lastActiveAt = liveBotLastActiveAt(bot, rows, dirSessions)
        const activityState = botActivityState(bot, statuses, rows, watches, rosterLinks)
        entryById.set(bot.id, { status, state, lastActiveAt })
        partnerStates[i] = status
        const pendingKey = status.pendingSessions.length
          ? status.pendingSessions.map(item => `${item.id}:${item.kind}`).join(',')
          : ''
        parts[i] = `${bot.id}\x1f${bot.pinned === true ? 1 : 0}\x1f${bot.pinned_at ?? 0}\x1f${lastActiveAt}\x1f${status.attentionCount}\x1f${status.pendingCount}\x1f${status.pendingKind ?? ''}\x1f${pendingKey}\x1f${status.unreadCount}\x1f${status.notificationUnread}\x1f${status.unseenCount}\x1f${status.inProgressCount}\x1f${status.waitingCount}\x1f${status.doneCount}\x1f${status.busy ? 1 : 0}\x1f${activityState ?? ''}\x1f${state ?? ''}`
      }
      const next = { bots: botsList, watches, statuses, rows, dirSessions, treeLinks, key: parts.join('\x1e'), entryById, partnerStates }
      snapshotCacheRef.current = next
      return next
    }
    const getSnapshot = (typeof useCallback === 'function' ? useCallback : fn => fn)(() => {
      if (!isLocalHost) return ''
      const botsList = data?.bots ?? emptyBotsList
      return computeRosterSnapshot(botsList, readStatuses(), readCatalog(), readDirSessions()).key
    }, [isLocalHost, data?.bots, watches, sourceKey, catalogKey])
    // The sidebar order & badges depend on pin, live activity timestamps and unread/pending/activity facts for the roster.
    // Reference-keyed caching avoids repeated full serialization and redundant per-bot evaluation across notifications.
    useSyncExternalStore(subscribe, getSnapshot)
    const statuses = readStatuses(), catalogById = readCatalog(), dirSessions = readDirSessions()
    const bots = data?.bots ?? emptyBotsList
    // One partnerStatus() row per bot: the rail, the header badge and the
    // subscription snapshot all share the same cached computation.
    const computed = computeRosterSnapshot(bots, statuses, catalogById, dirSessions)
    const compactEntryById = computed.entryById
    const partnerStates = computed.partnerStates
    const totalUnseen = partnerStates.reduce((sum, row) => sum + row.unreadCount, 0)
    const pending = partnerStates.flatMap(row => row.pendingSessions)
    const pendingBadge = pending.length > 0 && h(PendingBadge, { kind: pending[0].kind, count: pending.length })
    const activity = botsActivitySummary(bots, statuses, catalogById, watches, rosterLinks)
    const activityDot = activity.state
      ? h('span', { className: 'kode-bots-activity-dot', 'data-status': activity.state, role: 'img', 'aria-label': activity.label, title: activity.label })
      : null
    const rawCurrentSessionId = typeof useCurrentSessionId === 'function' ? useCurrentSessionId() : undefined
    const activePanelId = useActivePanelId()
    const currentSessionId = isLocalHost && !activePanelId ? rawCurrentSessionId : undefined
    const compactSelection = selectedPartner(bots, currentSessionId)
    const { ordered: orderedCompactBots, handlers: compactFreezeHandlers } = useFrozenBotOrder(
      wide ? [] : bots,
      bot => bot.id,
      (list, lockedIds) => sortSidebarBots(
        list,
        bot => compactEntryById.get(bot.id),
        { catalogById, dirSessions, lockedIds: autoSort ? lockedIds : null, autoSort },
      ),
      autoSort,
    )
    if (!wide) {
      const ordered = orderedCompactBots
      const openCompactBot = bot => {
        markBotNotificationsRead(bot, targetHost)
        if (bot.main_session_id) {
          if (typeof setSessionAvatarHint === 'function') setSessionAvatarHint(targetHost, bot.main_session_id, bot.avatar, { partnerMain: true, botId: bot.id, source: 'bot' })
          if (typeof markWallpaperSessionOpened === 'function') markWallpaperSessionOpened(targetHost, bot.main_session_id, { hintUsed: Boolean(bot.avatar), partnerMain: true })
          if (bot.avatar && typeof prewarmWallpaperForAvatar === 'function') prewarmWallpaperForAvatar(bot.avatar)
          openSession?.(bot.main_session_id)
        } else if (bot.main_session_recoverable) void recoverPartnerConversation(bot, openSession, targetHost)
        else if (isLocalHost) openBotStart?.(bot.id)
      }
      const railSummaryBadge = pendingBadge || (!activityEnabled && totalUnseen > 0
        ? h('span', { className: 'kode-bot-badge', title: kodeT('{n} 条伙伴通知', { n: totalUnseen }) }, totalUnseen > 99 ? '99+' : String(totalUnseen))
        : activityDot)
      return h('section', {
        className: 'kode-bots-section is-rail-compact',
        'data-kode-bots-section': '',
        'data-workspaces-hidden': workspacesHidden ? 'true' : undefined,
        'aria-label': kodeT('伙伴'),
      },
        h('div', { className: 'kode-bots-rail-compact', role: 'list', 'aria-label': kodeT('伙伴'), ...compactFreezeHandlers },
          ...ordered.flatMap((bot, index) => {
            const entry = compactEntryById.get(bot.id)
            const { unreadCount: unread, pendingSessions: botPending } = entry.status
            const selected = compactSelection != null && compactSelection.id === bot.id
            const state = entry.state
            const prevPinned = index > 0 && ordered[index - 1]?.pinned === true
            const pinDivider = prevPinned && bot.pinned !== true
              ? h('span', { key: `pin-sep-${bot.id}`, className: 'kode-bots-rail-pin-divider', 'aria-hidden': true })
              : null
            const item = renderBotSidebarCompactItem({
              key: bot.id,
              name: bot.name,
              state,
              selected,
              pinned: bot.pinned === true,
              avatar: typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 28, status: state, host: targetHost }) : h('span', { className: 'kode-bot-avatar' }, (bot.name || '?').slice(0, 1)),
              pending: botPending.length > 0 ? { kind: botPending[0].kind } : null,
              unread: activityEnabled ? 0 : unread,
              onOpen: () => openCompactBot(bot),
            })
            return pinDivider ? [pinDivider, item] : [item]
          }),
          isLocalHost && h('button', {
            type: 'button',
            className: 'kode-bots-rail-hub',
            title: kodeT('全部伙伴'),
            'aria-label': kodeT('全部伙伴'),
            onClick: () => { if (typeof openBotsPage === 'function') openBotsPage(); else expandSidebar?.() },
          },
            typeof companionIcon === 'function' ? companionIcon(18) : null,
            ordered.length === 0 && railSummaryBadge && h('span', { className: 'kode-bots-rail-hub-badge' }, railSummaryBadge))),
        !workspacesHidden && h('span', { className: 'kode-bots-rail-divider', 'aria-hidden': true }))
    }
    const styleLabel = style === 'rail' ? kodeT('切换为卡片列表视图') : kodeT('切换为紧凑头像视图')
    const collapseLabel = collapsed ? kodeT('展开伙伴') : kodeT('折叠伙伴')
    return h('section', {
      className: `kode-bots-section${workspacesHidden ? ' is-solo' : ''}${collapsed ? ' is-collapsed' : ''}`,
      'data-kode-bots-section': '',
      'data-kode-section-key': 'bots',
      'aria-label': kodeT('伙伴'),
    },
      h('div', {
        className: 'kode-bots-section-header',
        'data-sidebar-bots-header': '',
        onClick: event => {
          if (event?.target?.closest?.('button, a, input, [data-kode-bots-header-actions]')) return
          if (typeof shouldSuppressSidebarSectionClick === 'function' && shouldSuppressSidebarSectionClick(event?.currentTarget)) return
          setBotsCollapsed(!botsCollapseStore.getSnapshot())
        },
      },
        h('span', { className: 'kode-bots-section-label' }, kodeT('伙伴')),
        h('button', {
          type: 'button',
          className: 'kode-bots-header-button kode-bots-collapse-btn',
          title: collapseLabel,
          'aria-label': collapseLabel,
          'aria-expanded': !collapsed,
          onClick: event => { event.stopPropagation(); setBotsCollapsed(!botsCollapseStore.getSnapshot()) },
        }, h('span', { className: 'kode-bots-section-chevron', 'aria-hidden': true }, h(IconChevronDownOutlineRegular, { size: 15 }))),
        collapsed && h('span', { className: 'kode-bots-section-status' },
          pendingBadge,
          !activityEnabled && totalUnseen > 0 && h('span', { className: 'kode-bot-badge', title: kodeT('{n} 条伙伴通知', { n: totalUnseen }) }, totalUnseen > 99 ? '99+' : String(totalUnseen)),
          !pendingBadge && (activityEnabled || totalUnseen === 0) && activityDot),
        h('div', { className: 'kode-bots-header-actions', 'data-kode-bots-header-actions': '', onMouseDown: event => event.stopPropagation() },
          h('button', {
            type: 'button', className: 'kode-bots-header-button', title: styleLabel, 'aria-label': styleLabel, 'aria-pressed': style === 'rail',
            onClick: event => { event.stopPropagation(); toggleBotsSidebarStyle() },
          }, h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
            h('rect', { x: 4, y: 4, width: 6.5, height: 6.5, rx: 1.4 }), h('rect', { x: 13.5, y: 4, width: 6.5, height: 6.5, rx: 1.4 }),
            h('rect', { x: 4, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 }), h('rect', { x: 13.5, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 }))),
          isLocalHost && h('button', {
            type: 'button', className: 'kode-bots-header-button', title: kodeT('全部伙伴'), 'aria-label': kodeT('全部伙伴'),
            onClick: event => { event.stopPropagation(); openBotsPage?.() },
          }, h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
            h('line', { x1: 4, y1: 6.5, x2: 20, y2: 6.5 }),
            h('line', { x1: 4, y1: 12, x2: 20, y2: 12 }),
            h('line', { x1: 4, y1: 17.5, x2: 20, y2: 17.5 }))),
          isLocalHost && h('button', {
            type: 'button', className: 'kode-bots-header-button', title: kodeT('新建伙伴'), 'aria-label': kodeT('新建伙伴'),
            onClick: event => { event.stopPropagation(); openBotStart(null) },
          }, h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true })))),
      !collapsed && h('div', { ref: bindScrollerRef, className: 'kode-bots-section-body', 'data-kode-bots-list-area': '' },
        h(BotsNest, { collapsed, data, error, watches, statuses, catalogById, dirSessions, openSession, isLocalHost, host: targetHost })))
  }
  function renderBotSidebarCompactItem({
    key,
    name,
    title,
    ariaLabel,
    state = 'idle',
    selected = false,
    pinned = false,
    avatar,
    pending = null,
    unread = 0,
    unreadTitle,
    onOpen,
  }) {
    return h('button', {
      ...(key !== undefined ? { key } : null),
      type: 'button',
      role: 'listitem',
      className: `kode-bots-rail-avatar-btn${selected ? ' is-selected' : ''}`,
      'data-bot-state': state,
      'data-pinned': pinned ? 'true' : undefined,
      title: title ?? name,
      'aria-label': ariaLabel ?? name,
      'aria-current': selected ? 'page' : undefined,
      onClick: onOpen,
    },
      h('span', { className: 'kode-bot-avatar-frame' }, avatar),
      pending
        ? h('span', { className: 'kode-bots-rail-pending-dot', 'data-kind': pending.kind, title: pending.title ?? pendingBadges[pending.kind]?.title })
        : unread > 0 && h('span', { className: 'kode-bot-badge', title: unreadTitle ?? kodeT('{n} 条伙伴通知', { n: unread }) }, unread > 99 ? '99+' : String(unread)))
  }
  function botBannerStyle(library, bot, host = 'local', width = 320) {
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
    if (img) {
      const sized = typeof artworkMediaUrl === 'function' ? artworkMediaUrl(img, { width, explicit: true }) : img
      return { kind: 'image', url: sceneUrl(sized, host) }
    }
    return null
  }
  // A bot wears a Kode avatar (animated by its main conversation's state),
  // else its Agent's icon.
  function botArtwork(library, bot) {
    if (!bot?.avatar) return undefined
    return typeof findAvatarArtwork === 'function'
      ? findAvatarArtwork(library.avatars, bot.avatar)
      : library.avatars.find(row => row.id === bot.avatar || row.aliases?.includes(bot.avatar))
  }
  function sceneUrl(path, host = 'local') { return path && (transport ? transport.path(path, host) : path) }
  function botOfSession(data, sessionId, catalogById, links) {
    const bots = data?.bots
    if (!sessionId || !Array.isArray(bots) || !bots.length) return undefined
    const byId = catalogById ?? avatarContext?.sessions?.list?.getSnapshot?.()?.byId
    const treeLinks = links ?? (typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined)
    let parentByChild = null
    if (Array.isArray(treeLinks) && treeLinks.length) {
      const treeCache = botOfSession._treeParentCache ??= new WeakMap()
      parentByChild = treeCache.get(treeLinks)
      if (!parentByChild) {
        parentByChild = new Map()
        for (const link of treeLinks) {
          if (link?.child && link.parent && link.parent !== link.child && !parentByChild.has(link.child)) {
            parentByChild.set(link.child, link.parent)
          }
        }
        treeCache.set(treeLinks, parentByChild)
      }
    }
    const chain = []
    const seen = new Set()
    let cursor = sessionId
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      chain.push(cursor)
      cursor = parentByChild?.get(cursor) ?? byId?.[cursor]?.parentSessionId ?? byId?.[cursor]?.parentId ?? undefined
    }
    const botsCache = botOfSession._botsIndexCache ??= new WeakMap()
    let botsIndex = botsCache.get(bots)
    if (!botsIndex) {
      const firstIndexBySessionId = new Map()
      const provisionalIndexBySessionId = new Map()
      const homes = []
      for (let i = 0; i < bots.length; i++) {
        const bot = bots[i]
        if (!bot) continue
        if (bot.main_session_id != null && !firstIndexBySessionId.has(bot.main_session_id)) {
          firstIndexBySessionId.set(bot.main_session_id, i)
        } else if (
          bot.main_session_id == null
          && bot.main_session?.runtime === 'dsh'
          && bot.main_session.session_id != null
          && bot.main_session.session_id !== ''
          && !bot.main_session.archived
          && !bot.main_session_archived
          && !provisionalIndexBySessionId.has(bot.main_session.session_id)
        ) {
          provisionalIndexBySessionId.set(bot.main_session.session_id, i)
        }
        if (Array.isArray(bot.sessions)) {
          for (let j = 0; j < bot.sessions.length; j++) {
            const sid = bot.sessions[j]?.id
            if (sid != null && !firstIndexBySessionId.has(sid)) firstIndexBySessionId.set(sid, i)
          }
        }
        const home = typeof bot.home === 'string' ? bot.home.replace(/\/+$/, '') : ''
        if (home) homes.push({ home, prefix: `${home}/`, bot })
      }
      botsIndex = { firstIndexBySessionId, provisionalIndexBySessionId, homes }
      botsCache.set(bots, botsIndex)
    }
    let bestBotIndex = Infinity
    for (let i = 0; i < chain.length; i++) {
      const idx = botsIndex.firstIndexBySessionId.get(chain[i])
      if (idx !== undefined && idx < bestBotIndex) bestBotIndex = idx
    }
    if (bestBotIndex < Infinity) return bots[bestBotIndex]
    // Single-source archive boundary: native DSH SessionSummary rows carry no
    // `archived` flag, so client provisional lookup relies on server-side
    // botsView() `!archived.has(id)` / `main_session_archived` (plus `main_session.archived`)
    // while `data.partial` is true, and stops once the authoritative roster lands.
    if (data?.partial && botsIndex.provisionalIndexBySessionId.size) {
      let bestProvisionalIndex = Infinity
      for (let i = 0; i < chain.length; i++) {
        const idx = botsIndex.provisionalIndexBySessionId.get(chain[i])
        if (idx !== undefined && idx < bestProvisionalIndex) bestProvisionalIndex = idx
      }
      if (bestProvisionalIndex < Infinity) return bots[bestProvisionalIndex]
    }
    if (byId && botsIndex.homes.length) {
      const cwds = chain.map(id => typeof byId[id]?.cwd === 'string' ? byId[id].cwd.replace(/\/+$/, '') : '').filter(Boolean)
      if (cwds.length) {
        for (let i = 0; i < botsIndex.homes.length; i++) {
          const entry = botsIndex.homes[i]
          if (cwds.some(cwd => cwd === entry.home || cwd.startsWith(entry.prefix))) return entry.bot
        }
      }
    }
    return undefined
  }
  const sessionViewOpeners = new Map()
  let pendingBotSettings = null, pendingBotSettingsSeq = 0
  function notifyBotSettingsSync() {
    window.dispatchEvent?.(new CustomEvent('kode-bot-settings-tab'))
  }
  function normalizeBotSettingsTab(tab = 'identity') {
    const mapped = BOT_SETTINGS_TAB_IDS[tab] ?? tab
    return BOT_SETTINGS_TABS.some(([id]) => id === mapped) ? mapped : 'identity'
  }
  function bindBotMainSession(botId, sessionId, host) {
    const snapshot = getBotsSnapshot(host)
    const data = snapshot.data
    if (!botId || !sessionId || !Array.isArray(data?.bots)) return
    let changed = false
    const bots = data.bots.map(row => {
      if (row.id !== botId) return row
      const hasSession = Array.isArray(row.sessions) && row.sessions.some(item => item?.id === sessionId)
      if (row.main_session_id === sessionId && hasSession) return row
      changed = true
      const sessions = hasSession ? row.sessions : [{ id: sessionId }, ...(row.sessions ?? [])]
      return { ...row, main_session_id: sessionId, sessions }
    })
    if (changed) publishBots({ ...snapshot, data: { ...data, bots } }, host)
  }
  const partnerGreetings = new Map()
  let settingsIntent = null
  function greetPartner(botId, host) {
    const key = `${host && host !== 'local' ? host : 'local'}:${botId}`
    const pending = partnerGreetings.get(key)
    if (pending) return pending
    const result = botsCall({ action: 'greet', id: botId, idempotency_key: 'bot-greet-' + botId + '-' + Date.now() }, host)
      .then(greeted => {
        if (greeted?.sessionId) bindBotMainSession(botId, greeted.sessionId, host)
        return greeted
      }).finally(() => partnerGreetings.delete(key))
    partnerGreetings.set(key, result)
    return result
  }

  async function recoverPartnerConversation(bot, openSession, host) {
    try {
      const opened = await greetPartner(bot.id, host)
      if (opened?.sessionId) {
        const targetHost = host || 'local'
        if (typeof setSessionAvatarHint === 'function') setSessionAvatarHint(targetHost, opened.sessionId, bot.avatar, { partnerMain: true, botId: bot.id, source: 'bot' })
        if (typeof markWallpaperSessionOpened === 'function') markWallpaperSessionOpened(targetHost, opened.sessionId, { hintUsed: Boolean(bot.avatar), partnerMain: true })
        if (bot.avatar && typeof prewarmWallpaperForAvatar === 'function') prewarmWallpaperForAvatar(bot.avatar)
        await openSession?.(opened.sessionId)
      }
    } catch (error) {
      if (!host || host === 'local') openBotStart?.(bot.id, { error: error.message })
    }
  }

  function partnerSettingsPending(botId) {
    return settingsIntent?.botId === botId || pendingBotSettings?.botId === botId
  }

  /** Unified entry: every partner settings button opens that partner's conversation and switches to its 设置 tab. */
  async function openBotSettings(target, tab = 'identity') {
    const resolvedTab = normalizeBotSettingsTab(tab)
    const bot = typeof target === 'string'
      ? (botsSnapshot.data?.bots ?? []).find(row => row.id === target)
      : target
    if (!bot?.id) { openBotsPage?.(); return false }
    const intent = { botId: bot.id }
    settingsIntent = intent
    const byId = avatarContext?.sessions?.list?.getSnapshot?.()?.byId ?? {}
    const active = Object.values(byId).find(row => (row?.retainedBy?.mainView ?? 0) > 0)
    const activeOwner = active ? botOfSession(botsSnapshot.data, active.id, byId, typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined) : undefined
    let sessionId = bot.main_session_recoverable
      ? null
      : (activeOwner?.id === bot.id ? active.id : (bot.main_session_id || bot.sessions?.[0]?.id || null))
    let greetError = ''
    if (!sessionId) {
      try {
        const greeted = await greetPartner(bot.id)
        if (greeted?.guiSessionId) {
          if (settingsIntent === intent) settingsIntent = null
          return false
        }
        sessionId = greeted?.sessionId ?? null
        if (sessionId) {
          bindBotMainSession(bot.id, sessionId)
          await refreshBots()
          if (!botOfSession(botsSnapshot.data, sessionId)) bindBotMainSession(bot.id, sessionId)
        }
      } catch (failure) {
        greetError = failure?.message || '无法开启伙伴主对话'
      }
    }
    if (settingsIntent !== intent) return false
    settingsIntent = null
    if (!sessionId) {
      openBotStart(bot.id, { tab: resolvedTab, error: greetError || '伙伴尚未创建主对话，请先编辑设置或发送首条消息' })
      return false
    }
    pendingBotSettings = { botId: bot.id, sessionId, tab: resolvedTab, seq: ++pendingBotSettingsSeq }
    notifyBotSettingsSync()
    if (active?.id === sessionId && sessionViewOpeners.has(sessionId)) return true
    if (typeof openBotChat === 'function') await openBotChat(sessionId)
    else await avatarContext?.get?.('uiWorkspace')?.openSession?.(sessionId)
    notifyBotSettingsSync()
    return true
  }
  // Cold-start optimistic topbar hints (localStorage, LRU-capped, local host only).
  // Strictly non-sensitive read-only display metadata; authoritative roster / PA responses
  // always supersede and prune stale entries.
  const PARTNER_TOPBAR_HINTS_KEY = 'kode.dsh.partnerTopbarHints.v1'
  const MAX_PARTNER_TOPBAR_HINTS = 128
  let partnerTopbarHintsRaw
  let partnerTopbarHintsCache = null
  function botEffectiveMainSessionId(bot, partial = false) {
    if (bot?.main_session_id != null && String(bot.main_session_id).trim()) {
      return String(bot.main_session_id).trim()
    }
    if (partial && bot?.main_session?.runtime === 'dsh' && !bot.main_session?.archived && !bot.main_session_archived) {
      const id = bot.main_session.session_id != null ? String(bot.main_session.session_id).trim() : ''
      if (id) return id
    }
    return ''
  }
  function activePartnerHintSessionIds() {
    const ids = new Set()
    const byId = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list?.getSnapshot?.()?.byId : undefined
    if (byId && typeof byId === 'object') {
      for (const [id, row] of Object.entries(byId)) {
        if ((row?.retainedBy?.mainView ?? 0) > 0) {
          const sid = String(id).trim()
          if (sid) ids.add(sid)
        }
      }
    }
    return ids
  }
  function isProtectedPartnerTopbarHint(sid, entry, activeIds) {
    if (!entry) return false
    if (activeIds?.has(sid)) return true
    if (entry.kind === 'pa') return true
    return Boolean(entry.bot?.main_session_id && String(entry.bot.main_session_id) === sid)
  }
  function trimPartnerTopbarHintsMap(map) {
    if (map.size <= MAX_PARTNER_TOPBAR_HINTS) return
    const activeIds = activePartnerHintSessionIds()
    // Tier 1: evict oldest non-protected (child/subsession) entries first so
    // partner main sessions, PA aliases, and active sessions are never evicted by subsessions.
    for (const [sid, entry] of [...map.entries()]) {
      if (map.size <= MAX_PARTNER_TOPBAR_HINTS) return
      if (!isProtectedPartnerTopbarHint(sid, entry, activeIds)) map.delete(sid)
    }
    // Tier 2: only if protected entries alone exceed the cap, evict oldest non-active entries.
    for (const [sid] of [...map.entries()]) {
      if (map.size <= MAX_PARTNER_TOPBAR_HINTS) return
      if (!activeIds.has(sid)) map.delete(sid)
    }
    // Tier 3: final hard-cap fallback.
    while (map.size > MAX_PARTNER_TOPBAR_HINTS) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }
  function compactPartnerHintText(value, maxLen = 160) {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? trimmed.slice(0, maxLen) : undefined
  }
  function compactPartnerHintAvatar(value) {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 512 || /^data:/i.test(trimmed)) return undefined
    return trimmed
  }
  function compactPartnerHintBot(bot, kind = 'bot') {
    if (!bot || typeof bot !== 'object') return null
    const id = kind === 'pa'
      ? 'pa'
      : (bot.id != null && String(bot.id).trim() ? String(bot.id).trim().slice(0, 128) : '')
    if (!id) return null
    const name = compactPartnerHintText(bot.name, 120)
    const avatar = bot.avatar === null ? null : compactPartnerHintAvatar(bot.avatar)
    const rawAvatarImage = typeof bot.avatar_image === 'string'
      ? bot.avatar_image
      : (typeof bot.avatar_image?.url === 'string' ? bot.avatar_image.url : undefined)
    const avatarImage = compactPartnerHintAvatar(rawAvatarImage)
    const agentType = compactPartnerHintText(bot.agent_type, 64)
    const mainSessionId = bot.main_session_id != null && String(bot.main_session_id).trim()
      ? String(bot.main_session_id).trim().slice(0, 160)
      : undefined
    const home = compactPartnerHintText(bot.home, 260)
    return {
      id,
      ...(kind === 'pa' ? { kind: 'pa' } : {}),
      ...(name ? { name } : {}),
      ...(avatar !== undefined ? { avatar } : {}),
      ...(avatarImage ? { avatar_image: avatarImage } : {}),
      ...(agentType ? { agent_type: agentType } : {}),
      ...(mainSessionId ? { main_session_id: mainSessionId } : {}),
      ...(home ? { home } : {}),
    }
  }
  function normalizePartnerTopbarHintEntry(raw) {
    if (!raw || typeof raw !== 'object') return null
    const kind = raw.kind === 'pa' ? 'pa' : 'bot'
    const bot = compactPartnerHintBot(raw.bot, kind)
    if (!bot) return null
    const entry = { kind, bot }
    if (raw.privateChat === true) entry.privateChat = true
    if (typeof raw.hasScene === 'boolean') entry.hasScene = raw.hasScene
    return entry
  }
  function samePartnerTopbarHint(a, b) {
    if (a === b) return true
    if (!a || !b) return false
    if (a.kind !== b.kind || Boolean(a.privateChat) !== Boolean(b.privateChat) || a.hasScene !== b.hasScene) return false
    const ab = a.bot, bb = b.bot
    if (!ab || !bb) return false
    return ab.id === bb.id
      && ab.kind === bb.kind
      && ab.name === bb.name
      && ab.avatar === bb.avatar
      && ab.avatar_image === bb.avatar_image
      && ab.agent_type === bb.agent_type
      && ab.main_session_id === bb.main_session_id
      && ab.home === bb.home
  }
  function readPartnerTopbarHintsMap() {
    let raw = null
    try {
      raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PARTNER_TOPBAR_HINTS_KEY) : null
    } catch {
      return new Map()
    }
    if (raw === partnerTopbarHintsRaw && partnerTopbarHintsCache) return partnerTopbarHintsCache
    const map = new Map()
    if (typeof raw === 'string' && raw) {
      try {
        const parsed = JSON.parse(raw)
        const rows = Array.isArray(parsed?.entries) ? parsed.entries : []
        for (const row of rows) {
          if (!Array.isArray(row) || row.length < 2) continue
          const sid = typeof row[0] === 'string' ? row[0].trim() : (row[0] != null ? String(row[0]).trim() : '')
          if (!sid) continue
          const entry = normalizePartnerTopbarHintEntry(row[1])
          if (!entry) continue
          if (map.has(sid)) map.delete(sid)
          map.set(sid, entry)
        }
        trimPartnerTopbarHintsMap(map)
      } catch {
        // Ignore malformed localStorage contents.
      }
    }
    partnerTopbarHintsRaw = raw
    partnerTopbarHintsCache = map
    return map
  }
  function writePartnerTopbarHintsMap(map) {
    trimPartnerTopbarHintsMap(map)
    if (map.size === 0) {
      partnerTopbarHintsRaw = null
      partnerTopbarHintsCache = map
      try { localStorage?.removeItem?.(PARTNER_TOPBAR_HINTS_KEY) } catch { /* ignore */ }
      return
    }
    const serialized = JSON.stringify({ v: 1, entries: [...map.entries()] })
    if (serialized === partnerTopbarHintsRaw) {
      partnerTopbarHintsCache = map
      return
    }
    partnerTopbarHintsRaw = serialized
    partnerTopbarHintsCache = map
    try { localStorage?.setItem?.(PARTNER_TOPBAR_HINTS_KEY, serialized) } catch { /* ignore */ }
  }
  function computePartnerHintHasScene(bot, prevHasScene) {
    if (typeof avatarSnapshot === 'object' && avatarSnapshot?.loaded) {
      const avatarId = typeof bot?.avatar === 'string' ? bot.avatar.trim() : ''
      if (!avatarId) return false
      const artwork = typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(avatarSnapshot.avatars, avatarId)
        : avatarSnapshot.avatars?.find?.(row => row?.id === avatarId || row?.aliases?.includes?.(avatarId))
      return Boolean(artwork?.background || artwork?.backgroundVideo)
    }
    return typeof prevHasScene === 'boolean' ? prevHasScene : undefined
  }
  function getPartnerTopbarHint(sessionId, host = 'local') {
    if ((host && host !== 'local') || !sessionId) return null
    const sid = String(sessionId).trim()
    if (!sid) return null
    return readPartnerTopbarHintsMap().get(sid) ?? null
  }
  function upsertPartnerTopbarHint(sessionId, rawEntry, host = 'local') {
    if ((host && host !== 'local') || !sessionId) return false
    const sid = String(sessionId).trim()
    if (!sid) return false
    const map = readPartnerTopbarHintsMap()
    const prev = map.get(sid)
    const entry = normalizePartnerTopbarHintEntry({
      ...rawEntry,
      ...(rawEntry?.hasScene === undefined && prev && typeof prev.hasScene === 'boolean' ? { hasScene: prev.hasScene } : {}),
    })
    if (!entry) return false
    if (prev && samePartnerTopbarHint(prev, entry)) return false
    if (map.has(sid)) map.delete(sid)
    map.set(sid, entry)
    writePartnerTopbarHintsMap(map)
    return true
  }
  function deletePartnerTopbarHint(sessionId, host = 'local') {
    if ((host && host !== 'local') || !sessionId) return false
    const sid = String(sessionId).trim()
    if (!sid) return false
    const map = readPartnerTopbarHintsMap()
    if (!map.has(sid)) return false
    map.delete(sid)
    writePartnerTopbarHintsMap(map)
    return true
  }
  function updatePartnerTopbarHintScene(sessionId, hasScene, host = 'local') {
    if ((host && host !== 'local') || !sessionId || typeof hasScene !== 'boolean') return false
    const sid = String(sessionId).trim()
    if (!sid) return false
    const map = readPartnerTopbarHintsMap()
    const prev = map.get(sid)
    if (!prev || prev.hasScene === hasScene) return false
    map.delete(sid)
    map.set(sid, { ...prev, hasScene })
    writePartnerTopbarHintsMap(map)
    return true
  }
  function syncPartnerTopbarHintsFromBots(data, host = 'local') {
    if ((host && host !== 'local') || !data || !Array.isArray(data.bots)) return
    const map = new Map(readPartnerTopbarHintsMap())
    const partial = Boolean(data.partial)
    const botIds = new Set()
    const authoritativeMains = new Map()
    const authoritativeChildren = new Map()
    for (const bot of data.bots) {
      if (!bot || bot.id == null) continue
      const botId = String(bot.id).trim()
      if (!botId) continue
      botIds.add(botId)
      const mainId = botEffectiveMainSessionId(bot, partial)
      const normalizedBot = mainId && !bot.main_session_id ? { ...bot, main_session_id: mainId } : bot
      if (mainId && !authoritativeMains.has(mainId)) {
        authoritativeMains.set(mainId, normalizedBot)
      }
      if (Array.isArray(bot.sessions)) {
        for (const row of bot.sessions) {
          const sid = row?.id != null ? String(row.id).trim() : ''
          if (!sid || authoritativeMains.has(sid)) continue
          const updatedAt = Number(row?.updated_at ?? row?.updatedAt ?? 0) || 0
          const prev = authoritativeChildren.get(sid)
          if (!prev || updatedAt > prev.updatedAt) {
            authoritativeChildren.set(sid, { bot: normalizedBot, updatedAt })
          }
        }
      }
    }
    for (const mainId of authoritativeMains.keys()) authoritativeChildren.delete(mainId)
    let changed = false
    for (const [sid, existing] of [...map.entries()]) {
      if (existing.kind !== 'bot') continue
      if (!botIds.has(String(existing.bot.id))) {
        map.delete(sid)
        changed = true
        continue
      }
      if (!partial && !authoritativeMains.has(sid) && !authoritativeChildren.has(sid)) {
        const owner = typeof botOfSession === 'function' ? botOfSession(data, sid) : undefined
        if (owner?.id != null) {
          const hasScene = computePartnerHintHasScene(owner, existing.hasScene)
          const next = normalizePartnerTopbarHintEntry({ kind: 'bot', bot: owner, hasScene })
          if (next && !samePartnerTopbarHint(existing, next)) {
            map.delete(sid)
            map.set(sid, next)
            changed = true
          }
        } else {
          map.delete(sid)
          changed = true
        }
      }
    }
    // Reserve permanent slots for all partner main sessions, PA aliases, and active sessions;
    // allocate remaining quota to child sessions by recency (oldest first, newest last in LRU).
    const activeIds = activePartnerHintSessionIds()
    const sortedChildren = [...authoritativeChildren.entries()]
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    let protectedCount = authoritativeMains.size
    for (const [sid, existing] of map.entries()) {
      if (!authoritativeMains.has(sid) && isProtectedPartnerTopbarHint(sid, existing, activeIds)) {
        protectedCount++
      }
    }
    const childQuota = Math.max(0, MAX_PARTNER_TOPBAR_HINTS - protectedCount)
    const keptChildren = sortedChildren.length > childQuota
      ? sortedChildren.filter(([sid], idx) => activeIds.has(sid) || idx >= sortedChildren.length - childQuota)
      : sortedChildren
    const keptChildIds = new Set(keptChildren.map(([sid]) => sid))
    for (const sid of authoritativeChildren.keys()) {
      if (!keptChildIds.has(sid) && map.has(sid)) {
        map.delete(sid)
        changed = true
      }
    }
    for (const [sid, { bot }] of keptChildren) {
      const prev = map.get(sid)
      const hasScene = computePartnerHintHasScene(bot, prev?.hasScene)
      const next = normalizePartnerTopbarHintEntry({ kind: 'bot', bot, hasScene })
      if (!next) continue
      if (!prev || !samePartnerTopbarHint(prev, next) || map.size >= MAX_PARTNER_TOPBAR_HINTS) {
        if (map.has(sid)) map.delete(sid)
        map.set(sid, next)
        changed = true
      }
    }
    for (const [sid, bot] of authoritativeMains) {
      const prev = map.get(sid)
      const hasScene = computePartnerHintHasScene(bot, prev?.hasScene)
      const next = normalizePartnerTopbarHintEntry({ kind: 'bot', bot, hasScene })
      if (!next) continue
      if (!prev || !samePartnerTopbarHint(prev, next)) {
        if (map.has(sid)) map.delete(sid)
        map.set(sid, next)
        changed = true
      }
    }
    if (changed || map.size > MAX_PARTNER_TOPBAR_HINTS) writePartnerTopbarHintsMap(map)
  }
  function syncPartnerTopbarHintFromPa(summary, host = 'local') {
    if (host && host !== 'local') return
    if (!summary || (!summary.loaded && !summary.unavailable)) return
    const map = new Map(readPartnerTopbarHintsMap())
    let changed = false
    if (summary.unavailable || !summary.state) {
      for (const [sid, existing] of [...map.entries()]) {
        if (existing.kind === 'pa') {
          map.delete(sid)
          changed = true
        }
      }
      if (changed) writePartnerTopbarHintsMap(map)
      return
    }
    const catalogById = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list?.getSnapshot?.()?.byId : undefined
    const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
    const directorySessions = typeof getDirectoryHostSessions === 'function'
      ? getDirectoryHostSessions(dirSnap, 'local')
      : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
    const incognitoIds = new Set(
      typeof resolvePaIncognitoAliases === 'function'
        ? resolvePaIncognitoAliases({
          incognitoSessionId: summary.incognitoSessionId,
          incognitoRuntimeSessionId: summary.incognitoRuntimeSessionId,
          catalogById,
        })
        : [summary.incognitoSessionId, summary.incognitoRuntimeSessionId].filter(Boolean).map(v => String(v).trim()),
    )
    const paAliases = new Set()
    if (typeof resolvePaSessionAliases === 'function') {
      for (const alias of resolvePaSessionAliases({ paState: summary.state, receipt: summary.lastReceipt, catalogById, directorySessions })) {
        const sid = String(alias ?? '').trim()
        if (sid && !incognitoIds.has(sid)) paAliases.add(sid)
      }
    }
    if (typeof paMainRuntime === 'function') {
      const runtimeSid = paMainRuntime(summary, catalogById)
      if (runtimeSid && !incognitoIds.has(String(runtimeSid).trim())) paAliases.add(String(runtimeSid).trim())
    }
    const subject = typeof paAsPartnerSubject === 'function' ? paAsPartnerSubject(summary) : null
    if (subject) {
      for (const sid of paAliases) {
        const prev = map.get(sid)
        const hasScene = computePartnerHintHasScene(subject, prev?.hasScene)
        const next = normalizePartnerTopbarHintEntry({
          kind: 'pa',
          bot: { ...subject, id: 'pa', kind: 'pa', main_session_id: sid },
          hasScene,
        })
        if (next && (!prev || !samePartnerTopbarHint(prev, next))) {
          if (map.has(sid)) map.delete(sid)
          map.set(sid, next)
          changed = true
        }
      }
    }
    for (const [sid, existing] of [...map.entries()]) {
      if (existing.kind === 'pa' && !paAliases.has(sid)) {
        map.delete(sid)
        changed = true
      }
    }
    if (changed) writePartnerTopbarHintsMap(map)
  }
  function resolvePartnerTopbarHint(sessionId, { local, botsSnap, paSummary, matched } = {}) {
    if (!local || !sessionId || matched) return null
    const hint = getPartnerTopbarHint(sessionId, 'local')
    if (!hint?.bot?.id) return null
    if (hint.kind === 'pa') {
      if (!paSummary || (!paSummary.loaded && !paSummary.unavailable)) return hint
      return null
    }
    const data = botsSnap?.data
    if (data === null || data === undefined) {
      return botsSnap?.error ? null : hint
    }
    if (data.partial && !botsSnap?.error) {
      const bots = Array.isArray(data.bots) ? data.bots : []
      if (bots.some(row => row && String(row.id) === String(hint.bot.id))) return hint
    }
    return null
  }
  function isPartnerTopbarHintStale(hint, { local, botsSnap, paSummary, matched } = {}) {
    if (!local || !hint || matched) return false
    if (hint.kind === 'pa') return Boolean(paSummary && (paSummary.loaded || paSummary.unavailable))
    if (botsSnap?.data && !botsSnap.data.partial && !botsSnap.error) return true
    if (botsSnap?.data?.partial && !botsSnap.error && Array.isArray(botsSnap.data.bots)) {
      return !botsSnap.data.bots.some(row => row && String(row.id) === String(hint.bot?.id))
    }
    return false
  }
  function usePartnerConversationViews(sessionId, useViews) {
    const botsSnap = useBots()
    const { data } = botsSnap
    const links = useSessionTreeLinks()
    const catalog = typeof selectSessionOwnershipCatalog === 'function'
      ? useSessionCatalog(byId => selectSessionOwnershipCatalog(byId, sessionId, links), sameSessionOwnershipCatalog)
      : useSessionCatalog()
    const hostState = typeof useTransportHostState === 'function' ? useTransportHostState() : null
    const local = (hostState?.current ?? (typeof transport === 'object' ? transport?.current : undefined) ?? 'local') === 'local'
    const lastPartner = useRef(null)
    const paSummary = typeof usePaSummary === 'function'
      ? usePaSummary()
      : (typeof paSummarySnap === 'object' ? paSummarySnap : null)
    const pa = typeof usePaPartner === 'function' ? usePaPartner(sessionId, catalog) : null
    const matched = pa ?? (sessionId && botOfSession(data, sessionId, catalog, links))
    const coldHint = resolvePartnerTopbarHint(sessionId, { local, botsSnap, paSummary, matched })
    const eligible = local && !pa?.privateChat && !coldHint?.privateChat && Boolean(sessionId && (matched || coldHint ||
      pendingBotSettings?.sessionId === sessionId ||
      (data?.partial && lastPartner.current === sessionId)))
    useEffect(() => {
      if (local && matched) lastPartner.current = sessionId
      else if (!eligible) lastPartner.current = null
    }, [local, matched, eligible, sessionId])
    return useMemo(() => {
      if (!useViews || eligible) return useViews
      let previous, filtered
      return (select, equal) => useViews(views => {
        if (views !== previous) {
          previous = views
          filtered = views.filter(view => view.id !== 'kode-bot-settings')
        }
        return select(filtered)
      }, equal)
    }, [eligible, useViews])
  }

  function usePartnerSettingsTick() {
    const [tick, setTick] = useState(0)
    useEffect(() => {
      const onRequest = () => setTick(value => value + 1)
      window.addEventListener?.('kode-bot-settings-tab', onRequest)
      return () => window.removeEventListener?.('kode-bot-settings-tab', onRequest)
    }, [])
    return tick
  }

  function BotSettingsHeader({ native, ...props }) {
    usePartnerSettingsTick()
    const useConversationViews = usePartnerConversationViews(props.sessionId, props.useConversationViews)
    const botsSnap = useBots()
    const { data } = botsSnap
    const links = useSessionTreeLinks()
    const catalog = typeof selectSessionOwnershipCatalog === 'function'
      ? useSessionCatalog(byId => selectSessionOwnershipCatalog(byId, props.sessionId, links), sameSessionOwnershipCatalog)
      : useSessionCatalog()
    const hostState = typeof useTransportHostState === 'function' ? useTransportHostState() : null
    const local = (hostState?.current ?? (typeof transport === 'object' ? transport?.current : undefined) ?? 'local') === 'local'
    const avatarLibrary = typeof useAvatarLibrary === 'function'
      ? useAvatarLibrary(false)
      : (typeof avatarSnapshot === 'object' ? avatarSnapshot : null)
    const lastPartnerBot = useRef(null)
    const paSummary = typeof usePaSummary === 'function'
      ? usePaSummary()
      : (typeof paSummarySnap === 'object' ? paSummarySnap : null)
    const pa = typeof usePaPartner === 'function' ? usePaPartner(props.sessionId, catalog) : null
    const matched = pa ?? (props.sessionId && botOfSession(data, props.sessionId, catalog, links))
    const coldHint = resolvePartnerTopbarHint(props.sessionId, { local, botsSnap, paSummary, matched })
    const pendingBot = !matched && props.sessionId && pendingBotSettings?.sessionId === props.sessionId && pendingBotSettings?.botId
      ? (data?.bots ?? []).find(row => row.id === pendingBotSettings.botId)
      : undefined
    const partnerBot = local ? (matched ?? pendingBot ?? coldHint?.bot) : undefined
    useEffect(() => {
      if (local && partnerBot && props.sessionId) lastPartnerBot.current = { sessionId: props.sessionId, bot: partnerBot }
      else if (!local || !props.sessionId || lastPartnerBot.current?.sessionId !== props.sessionId) lastPartnerBot.current = null
    }, [local, partnerBot, props.sessionId])
    useEffect(() => {
      if (!local || !props.sessionId) return
      if (matched) {
        if (matched.privateChat) return
        const kind = matched.kind === 'pa' ? 'pa' : 'bot'
        const prev = getPartnerTopbarHint(props.sessionId, 'local')
        const hasScene = computePartnerHintHasScene(matched, prev?.hasScene)
        const mainId = kind === 'bot' ? botEffectiveMainSessionId(matched, Boolean(data?.partial)) : ''
        const hintBot = kind === 'bot' && mainId && !matched.main_session_id
          ? { ...matched, main_session_id: mainId }
          : matched
        upsertPartnerTopbarHint(props.sessionId, { kind, bot: hintBot, hasScene }, 'local')
        return
      }
      const stored = getPartnerTopbarHint(props.sessionId, 'local')
      if (stored && isPartnerTopbarHintStale(stored, { local, botsSnap, paSummary, matched })) {
        deletePartnerTopbarHint(props.sessionId, 'local')
      }
    }, [local, props.sessionId, matched, botsSnap, paSummary])
    const activePartnerBot = partnerBot ?? (local && data?.partial && lastPartnerBot.current?.sessionId === props.sessionId ? lastPartnerBot.current.bot : undefined)
    const storedHint = local && props.sessionId ? getPartnerTopbarHint(props.sessionId, 'local') : null
    const bgEnabled = typeof backgroundDisplay === 'function' ? backgroundDisplay() !== 'off' : true
    const hasSceneHint = Boolean(
      local
      && activePartnerBot
      && bgEnabled
      && (!avatarLibrary?.loaded || Boolean(data?.partial) || !matched)
      && (coldHint?.hasScene ?? storedHint?.hasScene) === true,
    )
    const useLiquidGlass = Boolean(
      activePartnerBot
      && !props.hideChrome
      && typeof PartnerLiquidGlassHeader === 'function'
      && typeof props.renderSlot === 'function'
      && typeof props.selectView === 'function',
    )
    if (useLiquidGlass) {
      return h(PartnerLiquidGlassHeader, { ...props, bot: activePartnerBot, useConversationViews, hasSceneHint })
    }
    return h(native, { ...props, useConversationViews })
  }

  function BotSettingsViewBridge({ native, ...props }) {
    const hookSessionId = props.useSession?.(state => state?.sessionId ?? state?.id)
    const sessionId = props.sessionId ?? hookSessionId
    const tick = usePartnerSettingsTick()
    const useConversationViews = usePartnerConversationViews(sessionId, props.useConversationViews)
    const tabs = useConversationViews?.(value => value) ?? []
    const setView = props.actions?.setView
    const hasSettingsTab = tabs.some(item => item?.id === 'kode-bot-settings')
    useEffect(() => {
      if (!sessionId || typeof setView !== 'function') return
      sessionViewOpeners.set(sessionId, setView)
      return () => { if (sessionViewOpeners.get(sessionId) === setView) sessionViewOpeners.delete(sessionId) }
    }, [sessionId, setView])
    useEffect(() => {
      if (!sessionId || !hasSettingsTab || typeof setView !== 'function' || !pendingBotSettings) return
      if (pendingBotSettings.sessionId !== sessionId) return
      setView('kode-bot-settings')
    }, [sessionId, hasSettingsTab, setView, tick])
    return h(native, { ...props, useConversationViews })
  }
  function botProfile(bot) {
    const type = bot.agent_type ?? 'custom'
    const rawAvatarImage = typeof bot.avatar_image === 'string'
      ? bot.avatar_image.trim()
      : (typeof bot.avatar_image?.url === 'string' ? bot.avatar_image.url.trim() : '')
    const value = bot.avatar?.trim() || rawAvatarImage
    const icon = value?.match(/^(?:agent|icon|preset):([a-z0-9_-]+)$/i)?.[1]
    if (icon) return { type: icon, avatar: null }
    if (!value) return { type, avatar: null }
    if (value.startsWith('data:image/') || value.startsWith('http://') || value.startsWith('https://') || value.startsWith('/api/')) {
      return { type, avatar: { id: value, url: value } }
    }
    const snap = typeof avatarSnapshot === 'object' ? avatarSnapshot : null
    const artwork = typeof findAvatarArtwork === 'function'
      ? findAvatarArtwork(snap?.avatars, value)
      : snap?.avatars?.find?.(row => row.id === value || row.aliases?.includes(value))
    if (artwork) return { type, avatar: artwork }
    const fallbackUrl = `/api/kode/avatars/media?avatar=${encodeURIComponent(value)}&state=idle`
    // Avoid firing an unversioned request before the local avatar library resolves its canonical versioned URL.
    if (snap && !snap.loaded && !snap.error) return { type, avatar: { id: value, fallbackUrl } }
    return { type, avatar: { id: value, url: fallbackUrl } }
  }
  function useBotAvatarStatus(bot, enabled = true, host = 'local') {
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const sourceKey = typeof cordisKey === 'function'
      ? cordisKey(source)
      : (typeof Symbol === 'function' && source && typeof source === 'object' ? (source[Symbol.for('cordis.original')] ?? source) : source)
    const rawSourceRef = typeof useRef === 'function' ? useRef(source) : null
    const sourceRef = rawSourceRef && typeof rawSourceRef === 'object' && 'current' in rawSourceRef ? rawSourceRef : { current: source }
    sourceRef.current = source
    const catalog = avatarContext?.sessions?.list
    const catalogKey = typeof cordisKey === 'function'
      ? cordisKey(catalog)
      : (typeof Symbol === 'function' && catalog && typeof catalog === 'object' ? (catalog[Symbol.for('cordis.original')] ?? catalog) : catalog)
    const rawCatalogRef = typeof useRef === 'function' ? useRef(catalog) : null
    const catalogRef = rawCatalogRef && typeof rawCatalogRef === 'object' && 'current' in rawCatalogRef ? rawCatalogRef : { current: catalog }
    catalogRef.current = catalog
    const remote = Boolean(host && host !== 'local')
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(listener => {
      // A remote roster has no local status, catalog or watch feed: its badge
      // state comes from the remote roster's own unread/activity fields.
      if (!enabled || remote) return () => {}
      const a = sourceKey ? sourceRef.current?.subscribe?.(listener) : undefined, b = catalogKey ? catalogRef.current?.subscribe?.(listener) : undefined
      const tree = typeof sessionTreeStore === 'object' ? sessionTreeStore?.listeners : undefined
      const watches = typeof watchesListeners === 'object' ? watchesListeners : undefined
      tree?.add?.(listener)
      watches?.add?.(listener)
      const dir = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      const roster = typeof botsStore === 'object'
        ? botsStore?.subscribe?.(listener)
        : (typeof botsListeners === 'object' ? (botsListeners?.add?.(listener), () => botsListeners?.delete?.(listener)) : undefined)
      return () => { a?.(); b?.(); tree?.delete?.(listener); watches?.delete?.(listener); dir?.(); roster?.() }
    }, [enabled, remote, sourceKey, catalogKey])
    // Snapshot is a primitive: unrelated session changes no longer rerender
    // every partner's avatar or restart its animation.
    const getSnapshot = stabilize(() => {
      if (!enabled || !bot || remote) return 'idle'
      const rosterSnap = typeof botsStore === 'object'
        ? botsStore?.getSnapshot?.()
        : (typeof botsSnapshot === 'object' ? botsSnapshot : undefined)
      const rosterBot = bot.id
        ? (typeof findBotById === 'function'
          ? findBotById(rosterSnap?.data?.bots, bot.id)
          : rosterSnap?.data?.bots?.find?.(row => row?.id === bot.id))
        : undefined
      const currentBot = rosterBot && rosterBot !== bot ? { ...bot, ...rosterBot } : bot
      const statuses = sourceRef.current?.getSnapshot?.(), byId = catalogRef.current?.getSnapshot?.()?.byId ?? {}
      const watches = typeof watchesSnapshot === 'object' ? watchesSnapshot?.data : undefined
      const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
      const dirSessions = typeof getDirectoryHostSessions === 'function'
        ? getDirectoryHostSessions(dirSnap, dirSnap?.current ?? 'local')
        : dirSnap?.hosts?.find?.(host => host.id === (dirSnap.current ?? 'local'))?.sessions
      return botVisualState(currentBot, statuses, byId, watches, undefined, dirSessions)
    }, [enabled, bot, remote, sourceKey, catalogKey])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  function BotAvatar({ bot, size = 32, preview = false, showStatus = true, status: explicitStatus, host = 'local' }) {
    const liveStatus = useBotAvatarStatus(bot, showStatus && explicitStatus === undefined, host)
    const status = !showStatus ? 'idle' : (explicitStatus ?? liveStatus ?? 'idle')
    if (bot?.kind === 'pa') {
      const profile = botProfile(bot)
      if (!profile.avatar && typeof PaAvatar === 'function') {
        return h(PaAvatar, { avatar: null, size, preview, orb: true })
      }
      return h(AgentAvatar, { profile, host, size, status, preview })
    }
    return h(AgentAvatar, { profile: botProfile(bot), host, size, status, preview })
  }
  /** The session currently shown in the conversation view, when the catalog reports one. */
  function useCurrentSessionId() {
    const catalog = avatarContext?.sessions?.list
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(
      listener => (catalog?.subscribe ? catalog.subscribe(listener) : emptyAvatarSubscribe(listener)),
      [catalog],
    )
    const getSnapshot = stabilize(() => {
      const byId = catalog?.getSnapshot?.()?.byId
      if (!byId || typeof byId !== 'object') return undefined
      const cache = useCurrentSessionId._cache ??= new WeakMap()
      if (cache.has(byId)) return cache.get(byId)
      let found
      for (const [id, row] of Object.entries(byId)) {
        if ((row?.retainedBy?.mainView ?? 0) > 0) { found = id; break }
      }
      cache.set(byId, found)
      return found
    }, [catalog])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  function useActivePanelId() {
    const panelInfo = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('layout')?.panelInfo : null
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(listener => panelInfo?.subscribe?.(listener) ?? (() => {}), [panelInfo])
    const snapshot = stabilize(() => panelInfo?.getSnapshot?.()?.activePanelId, [panelInfo])
    return useSyncExternalStore(subscribe, snapshot)
  }
  function selectedPartner(bots, sessionId) {
    if (!sessionId) return undefined
    return bots.find(bot => bot.main_session_id === sessionId)
      ?? bots.find(bot => bot.sessions?.some(row => row.id === sessionId))
  }
  function botChildSessions(bot, links) {
    const main = bot.main_session_id
    const owned = (bot.sessions ?? []).filter(row => row.id !== main)
    const children = new Map(owned.map(row => [row.id, row]))
    if (Array.isArray(links) && links.length) {
      // Relies on sessionTreeStore.links replacing the array reference immutably on updates.
      const cache = botChildSessions._byParentCache ??= new WeakMap()
      let byParent = cache.get(links)
      if (!byParent) {
        byParent = new Map()
        for (const link of links) {
          if (!link || link.archived || link.parent === link.child) continue
          let list = byParent.get(link.parent)
          if (!list) { list = []; byParent.set(link.parent, list) }
          list.push(link)
        }
        cache.set(links, byParent)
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
    }
    return [...children.values()]
  }
  function BotsNest({ collapsed, data, error, watches, statuses, catalogById, dirSessions, openSession, host = 'local', isLocalHost = (typeof transport !== 'undefined' ? (transport?.getSnapshot?.()?.current ?? transport?.current ?? 'local') === 'local' : true) }) {
    // Avatars and banners live on the roster's own host. The library is a local
    // service, so a remote roster renders its host-routed media without it.
    const localLibrary = useAvatarLibrary(isLocalHost && Boolean(data?.bots?.some(bot => bot.avatar)))
    const library = isLocalHost ? localLibrary : EMPTY_AVATAR_LIBRARY
    const rosterLinks = isLocalHost ? undefined : []
    const resolvedDirSessions = dirSessions !== undefined
      ? dirSessions
      : (isLocalHost && typeof workspaceDirectoryStore === 'object'
        ? (() => {
          const dirSnap = workspaceDirectoryStore?.getSnapshot?.()
          return typeof getDirectoryHostSessions === 'function'
            ? getDirectoryHostSessions(dirSnap, 'local')
            : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
        })()
        : [])
    const style = useBotsSidebarStyle()
    const autoSort = typeof useBotsAutoSort === 'function' ? useBotsAutoSort() : true
    const activityEnabled = typeof useActivityEnabled === 'function' ? useActivityEnabled() : false
    const rawCurrentSessionId = useCurrentSessionId()
    const activePanelId = useActivePanelId()
    const currentSessionId = isLocalHost && !activePanelId ? rawCurrentSessionId : undefined
    const [hovered, setHovered] = useState(null)
    const [hoverBusy, setHoverBusy] = useState(false)
    const [optimisticPins, setOptimisticPins] = useState(() => ({}))
    const [pinningIds, setPinningIds] = useState(() => ({}))
    const [pinError, setPinError] = useState(null)
    const openTimer = useRef(null), closeTimer = useRef(null), listRoot = useRef(null), pinPendingRef = useRef(null)
    const clearHoverTimers = () => {
      if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null }
      if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
    }
    useEffect(() => () => clearHoverTimers(), [])
    useEffect(() => { if (collapsed) { clearHoverTimers(); setHovered(null) } }, [collapsed])
    useEffect(() => { setOptimisticPins({}); setPinError(null) }, [host])
    // 3A: switching to a partner's main conversation or one of its child sessions clears its unread badge.
    const currentBot = selectedPartner(data?.bots ?? [], currentSessionId)
    const currentUnread = currentBot ? partnerStatus(currentBot, watches, statuses, catalogById).unreadCount : 0
    useEffect(() => { if (currentBot) markBotNotificationsRead(currentBot, host) }, [currentBot?.id, currentUnread, host])
    useEffect(() => {
      if (collapsed || !data || !listRoot.current || typeof markDshStartup !== 'function') return
      markDshStartup('partners-rendered', `count=${data.bots.length}`)
      const root = listRoot.current
      const check = () => {
        const custom = [...(root.querySelectorAll?.('.kode-bot-row [data-avatar-artwork="gallery"], .kode-bot-rail-item [data-avatar-artwork="gallery"]') ?? [])]
        if (custom.length !== data.bots.filter(bot => bot.avatar).length) return
        if (custom.every(node => { const img = node.querySelector('img'); return img?.complete && img.naturalWidth > 0 && img.src.includes('avatar=') })) markDshStartup('partner-avatars-loaded', `count=${custom.length}`)
      }
      root.addEventListener?.('load', check, true)
      check()
      return () => root.removeEventListener?.('load', check, true)
    }, [collapsed, data, library.loaded, style])
    const rawBots = !collapsed && Array.isArray(data?.bots) ? data.bots : []
    const effectiveBots = rawBots.map(bot => {
      const patch = optimisticPins?.[bot.id]
      return patch ? { ...bot, pinned: patch.pinned, pinned_at: patch.pinned_at } : bot
    })
    const unsortedRows = !collapsed && data ? effectiveBots.map(bot => {
      const main = bot.main_session_id
      const status = partnerStatus(bot, watches, statuses, catalogById)
      const pending = status.pendingSessions
      const banner = botBannerStyle(library, bot, host)
      const state = typeof botVisualState === 'function'
        ? botVisualState(bot, statuses, catalogById, watches, rosterLinks, resolvedDirSessions)
        : (pending.length > 0 ? 'awaiting'
          : status.busy ? 'delegating'
          : status.notificationUnread > 0 ? 'done' : 'idle')
      const lastActiveAt = liveBotLastActiveAt(bot, catalogById, resolvedDirSessions)
      return {
        bot, main, status, pending, banner, state, lastActiveAt,
        bannerStyle: banner?.kind === 'image'
          ? { '--kode-bot-banner-img': `url(${JSON.stringify(banner.url)})` }
          : banner?.kind === 'gradient' ? { '--kode-bot-banner-bg': banner.css } : undefined,
        // Only explicit unread fields raise a badge; a child session finishing
        // on its own must stay silent.
        unread: status.unreadCount,
        time: botShortTime(lastActiveAt),
        snippet: botLastSnippet(bot, catalogById),
        selected: currentBot != null && currentBot.id === bot.id,
        busy: status.busy,
      }
    }) : []
    const sortRows = (list, lockedIds) => sortSidebarBots(
      list,
      row => ({ bot: row.bot, status: row.status, state: row.state, lastActiveAt: row.lastActiveAt }),
      { catalogById, dirSessions: resolvedDirSessions, lockedIds: autoSort ? lockedIds : null, autoSort },
    )
    const { ordered: rows, handlers: freezeHandlers, unlockForPin } = typeof useFrozenBotOrder === 'function'
      ? useFrozenBotOrder(unsortedRows, row => row.bot.id, sortRows, autoSort)
      : { ordered: sortRows(unsortedRows, null), handlers: {}, unlockForPin: () => {} }
    if (collapsed) return null
    if (!data) return h('div', { className: 'kode-bots-list' },
      error
        ? h('button', { type: 'button', className: 'kode-bot-row', title: error, onClick: event => { event.stopPropagation(); void refreshBots(isLocalHost ? undefined : { host }) } }, '伙伴读取失败，点击重试')
        : h('div', { className: 'kode-skeleton', 'aria-busy': true }, h(LoadingStatus, { label: '正在读取伙伴' }),
          h('span', { className: 'kode-bot-row kode-bot-item', 'aria-hidden': true }, h('span', { className: 'kode-bot-avatar-frame' }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '24' })), h('span', { className: 'kode-bot-meta' }, h(SkeletonBar, { width: '5em' }), h(SkeletonBar, { width: '8em', className: 'is-note' })))))
    // A remote host has no local Bots page: waking a partner is a conversation
    // on that host (greet), not a management panel on this device.
    const start = bot => {
      if (isLocalHost) openBotStart(bot?.id ?? null)
      else void recoverPartnerConversation(bot, openSession, host)
    }
    const refreshRoster = () => void refreshBots(isLocalHost ? undefined : { host })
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
      if (!isLocalHost) return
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
    const hoveredBot = isLocalHost && hovered ? data.bots.find(row => row.id === hovered.id) : undefined
    const seedPartnerHint = (bot, sessionId) => {
      if (!sessionId) return
      const targetHost = host || 'local'
      if (typeof setSessionAvatarHint === 'function') setSessionAvatarHint(targetHost, sessionId, bot?.avatar, { partnerMain: true, botId: bot?.id, source: 'bot' })
      if (typeof markWallpaperSessionOpened === 'function') markWallpaperSessionOpened(targetHost, sessionId, { hintUsed: Boolean(bot?.avatar), partnerMain: true })
      if (bot?.avatar && typeof prewarmWallpaperForAvatar === 'function') prewarmWallpaperForAvatar(bot.avatar)
    }
    const openHoverChat = async target => {
      clearHoverTimers(); setHovered(null)
      markBotNotificationsRead(target, host)
      if (target.main_session_id) { seedPartnerHint(target, target.main_session_id); await openSession(target.main_session_id); return }
      if (hoverBusy) return
      setHoverBusy(true)
      try {
        const greeted = await greetPartner(target.id, host)
        if (greeted?.sessionId) {
          bindBotMainSession(target.id, greeted.sessionId, host)
          refreshRoster()
          if (!partnerSettingsPending(target.id)) { seedPartnerHint(target, greeted.sessionId); await openSession(greeted.sessionId) }
          return
        }
        if (greeted?.guiSessionId) return
        refreshRoster()
      } catch { /* Fall back to opening the bot page if greet is unavailable. */ }
      finally { setHoverBusy(false) }
      start(target)
    }
    const openHoverSettings = (target, tab) => {
      clearHoverTimers(); setHovered(null)
      void openBotSettings(target, tab)
    }
    const openBot = bot => { clearHoverTimers(); setHovered(null); markBotNotificationsRead(bot, host)
      if (bot.main_session_id) { seedPartnerHint(bot, bot.main_session_id); openSession(bot.main_session_id) }
      else if (bot.main_session_recoverable) void recoverPartnerConversation(bot, openSession, host)
      else start(bot)
    }
    const toggleBotPinned = async bot => {
      if (!bot?.id) return
      const key = `${host}:${bot.id}`
      if (!pinPendingRef.current) pinPendingRef.current = new Set()
      if (pinPendingRef.current.has(key)) return
      const nextPinned = bot.pinned !== true
      pinPendingRef.current.add(key)
      setPinningIds(prev => ({ ...prev, [bot.id]: true }))
      setPinError(null)
      unlockForPin()
      setOptimisticPins(prev => ({
        ...prev,
        [bot.id]: { pinned: nextPinned, pinned_at: nextPinned ? Date.now() : null },
      }))
      try {
        const value = await botsCall({ action: 'set_pinned', id: bot.id, pinned: nextPinned }, host)
        setOptimisticPins(prev => {
          if (!prev || !Object.hasOwn(prev, bot.id)) return prev
          const next = { ...prev }
          delete next[bot.id]
          return next
        })
        if (value?.bots) {
          unlockForPin()
          publishBots({ data: value, error: '' }, host)
        } else {
          await refreshBots(isLocalHost ? undefined : { host })
          unlockForPin()
        }
      } catch (failure) {
        unlockForPin()
        setOptimisticPins(prev => {
          if (!prev || !Object.hasOwn(prev, bot.id)) return prev
          const next = { ...prev }
          delete next[bot.id]
          return next
        })
        const fallback = kodeT(nextPinned ? '置顶失败' : '取消置顶失败')
        setPinError({ id: Date.now(), text: failure?.message || fallback })
      } finally {
        pinPendingRef.current.delete(key)
        setPinningIds(prev => {
          if (!prev || !Object.hasOwn(prev, bot.id)) return prev
          const next = { ...prev }
          delete next[bot.id]
          return next
        })
      }
    }
    const pinButton = row => {
      const pinned = row.bot.pinned === true
      const label = kodeT(pinned ? '取消置顶' : '置顶')
      const busyPin = Boolean(pinningIds?.[row.bot.id])
      return h('button', {
        type: 'button',
        className: `kode-bot-pin${pinned ? ' is-pinned' : ''}`,
        title: label,
        'aria-label': label,
        'aria-pressed': pinned,
        'aria-busy': busyPin ? true : undefined,
        onMouseDown: event => event?.stopPropagation?.(),
        onClick: event => {
          event?.stopPropagation?.()
          event?.preventDefault?.()
          clearHoverTimers()
          setHovered(null)
          void toggleBotPinned(row.bot)
        },
      }, typeof BotPinIcon === 'function' ? h(BotPinIcon, { pinned, size: 12.5, tilted: true, strokeWidth: 1.9 }) : null)
    }
    const card = row => renderBotSidebarCard({
      key: row.bot.id,
      name: row.bot.name,
      state: row.state,
      selected: row.selected,
      pinned: row.bot.pinned === true,
      banner: row.banner,
      bannerStyle: row.bannerStyle,
      avatar: h(BotAvatar, { bot: row.bot, size: 32, status: row.state, host }),
      time: row.time,
      subtitle: row.snippet || (!row.main ? '点击开始对话' : row.bot.agent ?? ''),
      subtitleTitle: row.snippet || undefined,
      pending: row.pending.length > 0 ? { kind: row.pending[0].kind, count: row.pending.length } : null,
      onPendingClick: row.pending.length > 0 ? (event => { event.stopPropagation(); clearHoverTimers(); setHovered(null); openSession(row.pending[0].id) }) : undefined,
      unread: activityEnabled ? 0 : row.unread,
      pinButton: pinButton(row),
      onOpen: () => openBot(row.bot),
      onMouseEnter: event => scheduleHoverOpen(row.bot.id, event.currentTarget),
      onMouseLeave: scheduleHoverClose,
    })
    const railItem = row => renderBotSidebarRailItem({
      key: row.bot.id,
      name: row.bot.name,
      title: [row.bot.name, row.time, row.snippet].filter(Boolean).join(' · '),
      state: row.state,
      selected: row.selected,
      pinned: row.bot.pinned === true,
      avatar: h(BotAvatar, { bot: row.bot, size: 36, status: row.state, host }),
      pending: row.pending.length > 0 ? { kind: row.pending[0].kind, count: row.pending.length } : null,
      onPendingClick: row.pending.length > 0 ? (event => { event.stopPropagation(); clearHoverTimers(); setHovered(null); openSession(row.pending[0].id) }) : undefined,
      unread: activityEnabled ? 0 : row.unread,
      onOpen: () => openBot(row.bot),
      onMouseEnter: event => scheduleHoverOpen(row.bot.id, event.currentTarget),
      onMouseLeave: scheduleHoverClose,
    })
    const body = style === 'rail'
      ? (rows.length > 0 ? [h('div', { key: 'rail', className: 'kode-bot-pin-rail', role: 'list', 'aria-label': '伙伴头像视图' }, ...rows.map(railItem))] : [])
      : rows.map(card)
    return h('div', { ref: listRoot, className: `kode-bots-list is-${style}`, onClick: event => event.stopPropagation(), ...freezeHandlers },
      ...body,
      pinError && (typeof Toast !== 'undefined'
        ? h(Toast, {
          key: pinError.id,
          text: pinError.text,
          icon: typeof IconWarningOutlineRegular !== 'undefined' ? h(IconWarningOutlineRegular) : undefined,
          onDone: () => setPinError(cur => cur?.id === pinError.id ? null : cur),
        })
        : h('div', { className: 'kode-bot-pin-error', role: 'alert' }, pinError.text)),
      hoveredBot && typeof BotProfilePopover === 'function' && typeof document !== 'undefined' && document.body && createPortal(h(BotProfilePopover, {
        bot: hoveredBot,
        data,
        statuses,
        catalogById,
        busy: hoverBusy,
        floatingStyle: { position: 'fixed', left: `${hovered.left}px`, top: `${hovered.top}px`, maxHeight: `${hovered.maxHeight}px` },
        onMouseEnter: () => { if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null } },
        onMouseLeave: scheduleHoverClose,
        onClose: () => { clearHoverTimers(); setHovered(null) },
        onMessage: () => void openHoverChat(hoveredBot),
        onBoard: () => openHoverSettings(hoveredBot, 'automation'),
        onConnectors: () => openHoverSettings(hoveredBot, 'connectors'),
        onEdit: () => openHoverSettings(hoveredBot, 'identity'),
        onWatches: () => openHoverSettings(hoveredBot, 'automation'),
      }), document.body))
  }
  function renderBotSidebarCard({
    key,
    name,
    ariaLabel,
    state = 'idle',
    selected = false,
    pinned = false,
    banner = null,
    bannerStyle,
    avatar,
    time = '',
    subtitle = '',
    subtitleTitle,
    pending = null,
    onPendingClick,
    unread = 0,
    unreadTitle,
    pinButton = null,
    onOpen,
    onMouseEnter,
    onMouseLeave,
  }) {
    const lineChildren = [
      h('div', {
        className: `kode-bot-row kode-bot-item${banner ? ` has-banner is-${banner.kind}` : ''}${selected ? ' is-selected' : ''}`,
        style: bannerStyle,
      },
        h('button', {
          type: 'button',
          className: 'kode-bot-open',
          'aria-label': ariaLabel ?? name,
          'aria-current': selected ? 'page' : undefined,
          onClick: onOpen,
        }),
        h('span', { className: 'kode-bot-avatar-frame' }, avatar),
        h('span', { className: 'kode-bot-meta' },
          h('span', { className: 'kode-bot-meta-top' },
            h('span', { className: 'kode-bot-name-wrap' },
              h('span', { className: 'kode-bot-name' }, name),
              pinned && h('span', {
                className: 'kode-pin-inline',
                'aria-hidden': true,
              }, typeof BotPinIcon === 'function' ? h(BotPinIcon, { pinned: true, size: 11, tilted: true, strokeWidth: 2.1 }) : null)),
            time && h('span', { className: 'kode-bot-time' }, time)),
          h('span', { className: 'kode-bot-meta-bottom' },
            h('span', { className: 'kode-bot-sub', title: subtitleTitle }, subtitle),
            // Waiting on you outranks unread: click goes straight to the session/view holding the prompt.
            pending && h(PendingBadge, { kind: pending.kind, count: pending.count ?? 1, onClick: onPendingClick }),
            !pending && unread > 0 && h('span', { className: 'kode-bot-badge', title: unreadTitle ?? kodeT('{n} 条伙伴通知', { n: unread }) }, unread > 99 ? '99+' : unread)))),
    ]
    if (pinButton) lineChildren.push(pinButton)
    // Activity aura layers are decorative, absolutely positioned overlays. Keep them last so the row and
    // pin button stay the first flex children and neither layer takes part in card layout.
    if (['running', 'delegating', 'awaiting', 'done', 'failed'].includes(state)) {
      lineChildren.push(h('div', { className: 'kode-bot-work-wash', 'aria-hidden': true }))
      lineChildren.push(h('div', { className: 'kode-bot-work-ring', 'aria-hidden': true }))
    }
    return h('div', {
      ...(key !== undefined ? { key } : null),
      className: 'kode-bot-line',
      'data-bot-state': state,
      'data-selected': selected ? 'true' : undefined,
      'data-pinned': pinned ? 'true' : undefined,
      ...(onMouseEnter ? { onMouseEnter } : null),
      ...(onMouseLeave ? { onMouseLeave } : null),
    }, ...lineChildren)
  }
  function renderBotSidebarRailItem({
    key,
    name,
    title,
    ariaLabel,
    state = 'idle',
    selected = false,
    pinned = false,
    avatar,
    pending = null,
    onPendingClick,
    unread = 0,
    unreadTitle,
    onOpen,
    onMouseEnter,
    onMouseLeave,
  }) {
    return h('div', {
      ...(key !== undefined ? { key } : null),
      className: `kode-bot-rail-item${selected ? ' is-selected' : ''}`,
      'data-bot-state': state,
      'data-pinned': pinned ? 'true' : undefined,
      title: title ?? name,
      ...(onMouseEnter ? { onMouseEnter } : null),
      ...(onMouseLeave ? { onMouseLeave } : null),
    },
      h('button', { type: 'button', className: 'kode-bot-rail-open', 'aria-label': ariaLabel ?? name, 'aria-current': selected ? 'page' : undefined, onClick: onOpen },
        h('span', { className: 'kode-bot-avatar-frame' },
          avatar,
          pinned && h('span', {
            className: 'kode-bot-rail-pin',
            'aria-hidden': true,
          }, typeof BotPinIcon === 'function' ? h(BotPinIcon, { pinned: true, size: 8, tilted: true, strokeWidth: 2.3 }) : null),
          !pending && unread > 0 && h('span', { className: 'kode-bot-badge', title: unreadTitle ?? kodeT('{n} 条伙伴通知', { n: unread }) }, unread > 99 ? '99+' : unread)),
        h('span', { className: 'kode-bot-rail-name' }, name)),
      pending && h(PendingBadge, { kind: pending.kind, count: pending.count ?? 1, onClick: onPendingClick }))
  }
  function BotModelPicker({ profileId, model, disabled, onChange, showLabel = true }) {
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
      h(SelectField, { label: '模型（可选）', showLabel, value: loading ? '' : model ?? '', options, disabled: disabled || loading, onChange }),
      loading && h(LoadingStatus, { label: '正在读取此 Agent 的模型' }),
      profileId && data && !failure && !models.length && h('span', { className: 'kode-config-note' }, '此 Agent 未提供可选模型'),
      failure && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, {
          tone: 'error',
          text: failure,
          action: h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void store.load(true) }, '重新读取模型'),
        })
        : h('div', null, h(Failure, { text: failure }), h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void store.load(true) }, '重新读取模型'))))
  }
  // Fields the dsh view adds to a bot; the roster stores the rest.
  // (`tone` and `tone_note` are forwarded on upsert and stripped by the server before Rust.)
  const BOT_VIEW_FIELDS = ['agent', 'agent_type', 'agent_id', 'main_session_id', 'main_session_recoverable', 'main_session_archived', 'main_agent_mismatch', 'workspace', 'missing_workspaces', 'inferred_workspaces', 'inferred_project_scopes', 'main_model_mismatch', 'main_workspace_mismatch', 'main_prompt_mismatch', 'pinned_at', 'notification_unread', 'last_active_at', 'last_message_preview', 'home', 'sessions', 'connectors']
  function BotWorkspacePicker({ catalog = [], value = [], missing = [], disabled, onChange, slots, renderFactorySlot }) {
    const selected = Array.isArray(value) ? value : []
    const [sort, setSort] = useState('name')
    const [query, setQuery] = useState('')
    const [pathInput, setPathInput] = useState('')
    const [manualOpen, setManualOpen] = useState(false)
    const [picking, setPicking] = useState(false)
    const [checking, setChecking] = useState(false)
    const [notice, setNotice] = useState('')
    const pathActions = useRef(null)
    const current = useRef(null)
    current.current = { value: selected, disabled, onChange }
    const directorySlots = slots ?? (typeof avatarContext !== 'undefined' ? avatarContext?.slots : undefined)
    const host = (typeof transport !== 'undefined' ? transport?.current : null) ?? 'local'
    const remote = host !== 'local'
    const canPick = Boolean(directorySlots && (
      typeof renderFactorySlot === 'function'
      || (typeof directorySlots.factory === 'function' && (remote ? directorySlots.factory('directory.browser.web') : (directorySlots.factory('directory.browser.native') || directorySlots.factory('directory.browser.web'))))
      || (typeof directorySlots.entries === 'function' && (directorySlots.entries('sidebar.workspaces.directoryFlow') ?? []).some(entry => {
        if (typeof ProjectFlow !== 'undefined' && entry.component === ProjectFlow) return false
        const bindings = typeof stableDirectoryBindings === 'function' ? stableDirectoryBindings(entry, host) : (entry?.inject?.() ?? {})
        return remote ? typeof bindings?.listDirectory === 'function' : typeof bindings?.pick === 'function'
      }))
    ))
    const limit = 32
    const atLimit = selected.length >= limit
    const limitMessage = kodeT('已达到关联上限，取消一项后可继续选择。')
    const addPath = async raw => {
      if (disabled || checking) return
      const path = raw.trim()
      if (!path) { setNotice(kodeT('请输入工作区路径')); return }
      if (selected.includes(path)) { setNotice(kodeT('此工作区已关联')); return }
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
    const closeManual = () => {
      setManualOpen(false)
      setNotice('')
      pathActions.current?.querySelector('.kode-bot-workspaces-path-toggle')?.focus()
    }
    const entries = new Map(catalog.filter(row => row.path).map(row => [row.path, row]))
    for (const path of selected) if (!entries.has(path)) entries.set(path, {})
    const keyword = query.trim().toLowerCase()
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    const options = Array.from(entries, ([path, { title, updatedAt }]) => {
      const name = title && title !== path ? title : path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
      const shortPath = path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
      return { path, name, shortPath, activity: Date.parse(updatedAt) || 0 }
    }).filter(({ path, name, shortPath }) => [path, name, shortPath].some(text => text.toLowerCase().includes(keyword)))
      .sort((a, b) => (sort === 'activity' ? b.activity - a.activity : 0)
        || collator.compare(a.name, b.name) || collator.compare(a.path, b.path))
    const searchLabel = kodeT('按名称或路径筛选工作区')
    const label = kodeT('关联工作区（可多选）')
    return h('fieldset', { className: 'kode-field kode-bot-workspaces-field', disabled, 'aria-label': label },
      h('div', { className: 'kode-bot-workspaces-header' },
        h('div', { className: 'kode-bot-workspaces-title' },
          h('strong', null, label),
          typeof KodeTag === 'function'
            ? h(KodeTag, { tone: atLimit ? 'warning' : 'neutral', size: 'xs', mono: true, role: 'status', className: 'kode-bot-workspaces-count' }, kodeT('已选 {n}/{limit}', { n: selected.length, limit }))
            : h('span', { className: 'kode-bot-workspaces-count', role: 'status' }, kodeT('已选 {n}/{limit}', { n: selected.length, limit }))),
        h('div', { className: 'kode-bot-workspaces-actions', ref: pathActions },
          h(Button, { type: 'button', size: 'sm', variant: 'ghost', className: 'kode-bot-workspaces-path-toggle',
            disabled: disabled || checking || atLimit, 'aria-expanded': manualOpen,
            onClick: () => { setNotice(''); setManualOpen(!manualOpen) } },
          h(IconEditOutlineRegular, { size: 14, 'aria-hidden': true }), kodeT('输入路径')),
          canPick && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: disabled || checking || atLimit,
            onClick: () => { setNotice(''); setPicking(true) } }, h(IconFolderCloseRegular, { size: 14, 'aria-hidden': true }), kodeT('添加文件夹')))),
      h('div', { className: 'kode-bot-workspaces-toolbar' },
        typeof KodeSearchInput === 'function'
          ? h(KodeSearchInput, {
            size: 'sm',
            value: query,
            placeholder: searchLabel,
            label: searchLabel,
            disabled,
            onChange: setQuery,
          })
          : h('input', { type: 'search', value: query, placeholder: searchLabel, 'aria-label': searchLabel,
            onChange: event => setQuery(event.target.value) }),
        typeof KodeSelect === 'function'
          ? h(KodeSelect, {
            label: kodeT('工作区排序'),
            showLabel: false,
            variant: 'pill',
            size: 'sm',
            align: 'end',
            value: sort,
            disabled,
            options: [
              { value: 'name', label: kodeT('按名称') },
              { value: 'activity', label: kodeT('最近活跃') },
            ],
            onChange: setSort,
          })
          : h('select', { value: sort, 'aria-label': kodeT('工作区排序'), onChange: event => setSort(event.target.value) },
            h('option', { value: 'name' }, kodeT('按名称')),
            h('option', { value: 'activity' }, kodeT('最近活跃'))),
        typeof KodeSearchInput !== 'function' && query && h('button', { type: 'button', className: 'kode-bot-workspaces-clear', onClick: () => setQuery('') }, kodeT('清除'))),
      ...(manualOpen ? [h('div', { className: 'kode-bot-workspaces-path' },
        h('input', { type: 'text', value: pathInput, disabled: checking, autoFocus: true, autoComplete: 'off',
          placeholder: '~/…', 'aria-label': kodeT('手动输入路径'),
          onChange: event => { setPathInput(event.target.value); setNotice('') },
          onKeyDown: event => {
            if (event.nativeEvent?.isComposing) return
            if (event.key === 'Escape') {
              event.stopPropagation()
              closeManual()
            } else if (event.key === 'Enter') {
              event.preventDefault()
              return addPath(pathInput)
            }
          } }),
        h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: disabled || checking || atLimit,
          'aria-label': kodeT('添加路径'), onClick: () => addPath(pathInput) }, kodeT('添加')),
        typeof KodeIconButton === 'function'
          ? h(KodeIconButton, { icon: IconCloseOutlineRegular, label: kodeT('关闭'), size: 'xs', onClick: closeManual })
          : h(Button, { type: 'button', size: 'sm', variant: 'ghost', title: kodeT('关闭'), 'aria-label': kodeT('关闭'),
            onClick: closeManual }, h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true })))] : []),
      h('div', { className: 'kode-bot-workspaces-list' },
        options.length ? [true, false].map(associated => {
          const group = options.filter(row => selected.includes(row.path) === associated)
          return h('div', { key: String(associated), className: 'kode-bot-workspace-group' },
            h('div', { className: 'kode-bot-workspace-group-title' }, associated
              ? kodeT('已关联 ({n})', { n: group.length })
              : kodeT('可添加项目 ({n})', { n: group.length })),
            group.map(({ path, name, shortPath }) => {
                const checked = selected.includes(path)
                const unavailable = Boolean(disabled || (!checked && atLimit))
                return h('label', { key: path, title: path, className: 'kode-bot-workspace-option',
                  'data-selected': checked, 'data-disabled': unavailable },
                  h('input', { type: 'checkbox', checked, disabled: unavailable,
                    onChange: event => {
                      if (unavailable || event.target.checked === checked) return
                      setNotice('')
                      onChange(event.target.checked ? [...selected, path] : selected.filter(item => item !== path))
                    } }),
                  h('span', { className: 'kode-bot-workspace-icon', 'aria-hidden': true }, h(IconFolderCloseRegular, { size: 16 })),
                  h('span', { className: 'kode-bot-workspace-text' },
                    h('strong', null, name), h('span', { title: path }, shortPath),
                    missing.includes(path) && (typeof KodeTag === 'function'
                      ? h(KodeTag, { tone: 'warning', size: 'xs', className: 'kode-bot-workspace-missing' }, kodeT('目录不存在'))
                      : h('span', { className: 'kode-bot-workspace-missing' }, kodeT('目录不存在')))))
            }))
        }) : (typeof KodeEmptyState === 'function'
          ? h(KodeEmptyState, { compact: true, role: 'status', className: 'kode-bot-workspaces-note', description: entries.size ? kodeT('没有匹配的工作区') : kodeT('没有可关联的工作区') })
          : h('p', { className: 'kode-bot-workspaces-note', role: 'status' },
            entries.size ? kodeT('没有匹配的工作区') : kodeT('没有可关联的工作区')))),
      (notice || atLimit) && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: notice ? 'warning' : 'info', role: 'status', text: notice || limitMessage, className: 'kode-bot-workspaces-note' })
        : h('p', { className: 'kode-bot-workspaces-note', role: 'status' }, notice || limitMessage)),
      canPick && h(DirectoryFlow, { slots: directorySlots, renderFactorySlot, open: picking && !disabled,
        busy: checking, onPicked: path => { setPicking(false); return addPath(path) },
        onCancel: () => setPicking(false), onError: message => { setPicking(false); setNotice(message) } }))
  }
  function WorkspaceAccessDetails({ access, task = null, botName = '', catalog = [] }) {
    const info = typeof extractWorkspaceAccessInfo === 'function'
      ? extractWorkspaceAccessInfo(task ?? { payload: { workspace_access: access } }, botName)
      : null
    const requestedPaths = info?.paths?.length ? info.paths : (Array.isArray(access?.requested) ? access.requested.filter(Boolean) : [])
    const prevPaths = info?.prev?.length ? info.prev : (Array.isArray(access?.prev) ? access.prev.filter(Boolean) : [])
    const nextPaths = info?.next?.length ? info.next : (Array.isArray(access?.next) ? access.next.filter(Boolean) : [])
    const paths = (label, values) => values.length > 0 && h('div', { className: 'kode-workspace-access-group' },
      h('strong', null, label),
      h('ul', null, ...values.map(path => {
        const name = catalog.find(row => row.path === path)?.title ?? path.split('/').filter(Boolean).at(-1)
        return h('li', { key: path }, name && name !== path ? `${name} (${path})` : path)
      })))
    const heading = info?.heading
      || (requestedPaths[0]
        ? kodeT('授权伙伴「{name}」访问目录 {path}', { name: botName || kodeT('伙伴'), path: requestedPaths[0] })
        : kodeT('工作区权限申请'))
    const reason = info?.reason || access?.reason || ''
    return h('div', { className: 'kode-inbox-text kode-workspace-access-card', 'data-workspace-access': '1' },
      h('strong', { className: 'kode-workspace-access-heading' }, heading),
      info?.gitUrl && h('p', null, info.gitUrl),
      reason && h('p', { className: 'kode-secondary' }, kodeT('申请理由：{reason}', { reason })),
      requestedPaths.length > 1 && paths(kodeT('申请的工作区'), requestedPaths),
      prevPaths.length > 0 && paths(kodeT('现有关联工作区'), prevPaths),
      nextPaths.length > 0 && paths(kodeT('变更后关联工作区'), nextPaths))
  }
  function sortedBotWorkspaces(paths = []) {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    const name = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
    return [...new Set(paths)].filter(Boolean).sort((a, b) => collator.compare(name(a), name(b)) || collator.compare(a, b))
  }
  function normalizeBotDelegation(value) {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
    const enabled = typeof value.enabled === 'boolean' ? value.enabled : null
    const triggerPrompt = typeof value.triggerPrompt === 'string' && value.triggerPrompt.trim() ? value.triggerPrompt.trim() : null
    const roles = Array.isArray(value.roles)
      ? value.roles.map(role => {
          const clean = { ...role }
          delete clean.fallback
          if (clean.modelConfig && typeof clean.modelConfig === 'object') clean.modelConfig = { ...clean.modelConfig }
          return clean
        })
      : []
    return { enabled, triggerPrompt, roles }
  }
  function normalizeBotMemory(value) {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
    const enabled = typeof value.enabled === 'boolean' ? value.enabled : null
    const autoRecall = typeof value.autoRecall === 'boolean' ? value.autoRecall : null
    const defaultScope = ['bot', 'project', 'shared'].includes(value.defaultScope) ? value.defaultScope : null
    if (enabled === null && autoRecall === null && defaultScope === null) return null
    return { enabled, autoRecall, defaultScope }
  }
  function botDelegationKey(value) {
    return JSON.stringify(normalizeBotDelegation(value))
  }
  function botMemoryKey(value) {
    return JSON.stringify(normalizeBotMemory(value))
  }
  function storedBotFields(bot) {
    const stored = Object.fromEntries(Object.entries(bot).filter(([key]) => !BOT_VIEW_FIELDS.includes(key)))
    const out = { ...stored, workspaces: sortedBotWorkspaces(stored.workspaces), model: stored.model?.trim?.() || null, tagline: stored.tagline?.trim() || null }
    if ('delegation' in stored && stored.delegation !== undefined) out.delegation = normalizeBotDelegation(stored.delegation)
    if ('memory' in stored && stored.memory !== undefined) out.memory = normalizeBotMemory(stored.memory)
    return out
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
      active.example && h('p', { className: 'kode-tone-example' },
        typeof KodeTag === 'function'
          ? h(KodeTag, { tone: 'kind', size: 'xs', className: 'kode-tone-example-tag' }, '说话示例')
          : h('span', { className: 'kode-tone-example-tag' }, '说话示例'),
        active.example),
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
  async function botsQuery(query, host) {
    const response = await fetchHost(`/api/kode/bots?${query}`, { credentials: 'same-origin', cache: 'no-store' }, host || 'local')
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
  function BotSkillsPanel({ bot, providedByPlugin = null }) {
    const [tab, setTab] = useState('installed'), [query, setQuery] = useState(''), [category, setCategory] = useState('')
    const [categories, setCategories] = useState([]), [results, setResults] = useState(null), [local, setLocal] = useState(null)
    const [working, setWorking] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
    const [confirmRemove, setConfirmRemove] = useState('')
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
    const card = (row, source) => {
      const pluginProvider = source !== 'installed' && providedByPlugin?.get?.(row.slug)
      const alreadyInstalled = installed.has(row.slug)
      return h('li', { key: `${source}:${row.slug}:${row.path ?? ''}`, className: 'kode-skill-card' },
      h('span', { className: 'kode-skill-icon', 'aria-hidden': true }, (row.name || row.slug).slice(0, 1).toUpperCase()),
      h('span', { className: 'kode-skill-text' },
        h('span', { className: 'kode-agent-name' }, row.name,
          pluginProvider && h(SettingsTag, { tone: 'warning', title: `已由插件 ${pluginProvider} 提供` }, `已由插件 ${pluginProvider} 提供`)),
        row.description && h('span', { className: 'kode-secondary kode-skill-desc', title: row.description }, row.description),
        source === 'skillhub' && h('span', { className: 'kode-skill-stats' }, kodeT('★ {stars} · 下载 {downloads}', { stars: row.stars, downloads: row.downloads.toLocaleString() })),
        source === 'local' && h('span', { className: 'kode-skill-stats', title: row.path }, row.path)),
      source === 'installed'
        ? (confirmRemove === row.slug
          ? (typeof KodeInlineConfirm === 'function'
            ? h(KodeInlineConfirm, {
              compact: true,
              danger: true,
              busy: Boolean(working),
              label: kodeT('从「{name}」移除技能「{skill}」？', { name: bot.name, skill: row.name }),
              confirmText: working === row.slug ? '移除中…' : '确认移除',
              onCancel: () => setConfirmRemove(''),
              onConfirm: () => { setConfirmRemove(''); void act(row.slug, { action: 'skill_remove' }) },
            })
            : h('span', { className: 'kode-inline-confirm', role: 'group', 'aria-label': kodeT('从「{name}」移除技能「{skill}」？', { name: bot.name, skill: row.name }) },
              h(Button, { size: 'sm', variant: 'outline', disabled: Boolean(working), onClick: () => setConfirmRemove('') }, '取消'),
              h(Button, { size: 'sm', variant: 'primary', className: 'kode-delete', disabled: Boolean(working), onClick: () => { setConfirmRemove(''); void act(row.slug, { action: 'skill_remove' }) } }, working === row.slug ? '移除中…' : '确认移除')))
          : h(Button, { size: 'sm', variant: 'ghost', disabled: Boolean(working), onClick: () => setConfirmRemove(row.slug) }, working === row.slug ? '移除中…' : '移除'))
        : h(Button, {
            size: 'sm',
            variant: alreadyInstalled || pluginProvider ? 'ghost' : 'outline',
            title: pluginProvider ? `已由插件 ${pluginProvider} 提供，无需重复安装` : undefined,
            disabled: Boolean(working) || alreadyInstalled || Boolean(pluginProvider),
            onClick: () => void install(source, row),
          }, pluginProvider ? '已由插件提供' : alreadyInstalled ? '已安装' : working === row.slug ? '安装中…' : '安装'))
    }
    const tabs = [['installed', kodeT('已安装 {n}', { n: installed.size })], ['skillhub', 'SkillHub'], ['local', '这台电脑']]
    return h('div', { className: 'kode-bot-skills' },
      typeof KodeSegmentedChoice === 'function'
        ? h(KodeSegmentedChoice, {
          id: `kode-bot-skills-tab-${bot.id || 'default'}`,
          label: '技能',
          size: 'sm',
          className: 'kode-bot-skills-segmented',
          value: tab,
          options: tabs.map(([value, label]) => ({ value, label })),
          onChange: setTab,
        })
        : h('div', { className: 'kode-segmented', role: 'tablist' }, ...tabs.map(([id, label]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, label))),
      bot.default_cwd && bot.default_cwd.replace(/\/+$/, '') !== (bot.home ?? '').replace(/\/+$/, '') && h('p', { className: 'kode-config-note' }, kodeT('这个伙伴默认在 {cwd} 工作。技能只装在伙伴自己的空间（{home}），在那里开的会话才会加载。', { cwd: bot.default_cwd, home: bot.home ?? kodeT('伙伴文件夹') })),
      tab === 'installed' && (bot.skills?.length
        ? h('ul', { className: 'kode-skill-list' }, ...bot.skills.map(row => card(row, 'installed')))
        : (typeof KodeEmptyState === 'function'
          ? h(KodeEmptyState, { compact: true, description: '还没有技能。到 SkillHub 或这台电脑里挑几个吧。' })
          : h('p', { className: 'kode-secondary' }, '还没有技能。到 SkillHub 或这台电脑里挑几个吧。'))),
      tab === 'skillhub' && h(React.Fragment, null,
        h('form', { className: 'kode-skill-search', onSubmit: search },
          typeof KodeSearchInput === 'function'
            ? h(KodeSearchInput, { size: 'sm', label: '搜索 SkillHub', placeholder: '搜索技能，例如：代码审查、周报、调研', value: query, onChange: setQuery })
            : h(React.Fragment, null,
              h(IconSearchOutlineRegular, { size: 16 }),
              h('input', { 'aria-label': '搜索 SkillHub', placeholder: '搜索技能，例如：代码审查、周报、调研', value: query, onChange: event => setQuery(event.target.value) })),
          h(Button, { type: 'submit', size: 'sm', variant: 'outline' }, '搜索')),
        !categories.length && !error && h('div', { className: 'kode-bot-banner-picker kode-skill-categories kode-skeleton', 'aria-hidden': true },
          ...['热门', '开发', '办公', '写作'].map(label => h('span', { key: label, className: 'kode-banner-chip' }, h(SkeletonBar, { width: label.length + 'em' })))),
        categories.length > 0 && (typeof KodeFilterChips === 'function'
          ? h(KodeFilterChips, {
            label: 'SkillHub',
            className: 'kode-skill-categories',
            value: category,
            options: [{ id: '', label: '热门' }, ...categories.map(row => ({ id: row.key, label: row.name }))],
            onChange: browse,
          })
          : h('div', { className: 'kode-bot-banner-picker kode-skill-categories' },
            h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': !category, onClick: () => browse('') }, '热门'),
            ...categories.map(row => h('button', { key: row.key, type: 'button', className: 'kode-banner-chip', 'aria-pressed': category === row.key, onClick: () => browse(row.key) }, row.name)))),
        !results && !error && skillSkeleton('正在读取 SkillHub'),
        results && h('div', { className: 'kode-skill-results', 'aria-busy': searching || undefined },
          searching && h(LoadingStatus, { label: '正在更新技能列表' }),
          results.skills.length
            ? h('ul', { className: 'kode-skill-list' }, ...results.skills.map(row => card(row, 'skillhub')))
            : (typeof KodeEmptyState === 'function'
              ? h(KodeEmptyState, { compact: true, description: '没有找到相关技能，换个关键词试试。' })
              : h('p', { className: 'kode-secondary' }, '没有找到相关技能，换个关键词试试。'))),
        h('p', { className: 'kode-config-note' }, '技能来自 SkillHub（lightmake.site），由第三方发布；安装前可在 SkillHub 查看说明。')),
      tab === 'local' && (local
        ? local.length
          ? h('ul', { className: 'kode-skill-list' }, ...local.map(row => card(row, 'local')))
          : (typeof KodeEmptyState === 'function'
            ? h(KodeEmptyState, { compact: true, description: '这台电脑的 ~/.claude、~/.agents、~/.codex 等 skills 目录里没有找到技能。' })
            : h('p', { className: 'kode-secondary' }, '这台电脑的 ~/.claude、~/.agents、~/.codex 等 skills 目录里没有找到技能。'))
        : !error && skillSkeleton('正在读取这台电脑的技能')),
      notice && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'info', text: notice })
        : h('p', { className: 'kode-config-note', role: 'status' }, notice)),
      typeof KodeInlineAlert === 'function' ? h(KodeInlineAlert, { tone: 'error', text: error }) : h(Failure, { text: error }))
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
    const [title, setTitle] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirmDeleteId, setConfirmDeleteId] = useState('')
    const act = async body => { setBusy(true); setError(''); try { await taskAct(body); return true } catch (failure) { setError(failure.message); return false } finally { setBusy(false) } }
    if (!data) return h('div', null, h('p', { className: 'kode-secondary', role: 'status' }, '正在读取任务…'), h(Failure, { text: loadError }))
    if (!data.tasks) return h('p', { className: 'kode-config-note' }, 'Kode 服务版本较旧，更新后才能使用任务板。')
    const tasks = data.tasks.filter(task => task.bot === bot.id && task.kind === 'task')
    const add = async event => { event.preventDefault(); if (title.trim() && await act({ action: 'task_upsert', task: { bot: bot.id, title: title.trim() } })) setTitle('') }
    const card = task => {
      const targetSid = typeof resolveTaskSessionId === 'function' ? resolveTaskSessionId(task) : task.session_uuid
      const live = typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(task) : null
      const sessionTitle = typeof resolveTaskSessionTitle === 'function' ? resolveTaskSessionTitle(task, task.title) : task.title
      return h('li', { key: task.id, className: 'kode-task-card', 'data-status': task.status },
        h('div', { className: 'kode-task-head' },
          h('span', { className: 'kode-agent-name' }, sessionTitle || task.title),
          live && h('span', { className: `kode-pa-tag ${live.tone === 'warn' ? 'is-warn' : live.tone === 'ok' ? 'is-ok' : 'is-accent'}` }, live.label),
          confirmDeleteId === task.id
            ? h('span', { className: 'kode-inline-confirm is-compact', role: 'group', 'aria-label': kodeT('删除任务「{name}」？', { name: task.title }) },
                h('button', { type: 'button', className: 'kode-inline-confirm-btn', disabled: busy, onClick: () => setConfirmDeleteId('') }, '取消'),
                h('button', { type: 'button', className: 'kode-inline-confirm-btn is-danger', disabled: busy, onClick: () => { setConfirmDeleteId(''); void act({ action: 'task_delete', id: task.id }) } }, '确认删除'))
            : h('button', { type: 'button', className: 'kode-task-remove', title: '删除任务', 'aria-label': '删除任务', disabled: busy, onClick: () => setConfirmDeleteId(task.id) }, '×')),
        task.reason && h('span', { className: 'kode-secondary kode-task-reason' }, task.reason),
        h('div', { className: 'kode-task-meta' },
          h(SelectField, { label: '状态', showLabel: false, value: task.status, options: TASK_STATUS_OPTIONS, disabled: busy, onChange: value => void act({ action: 'task_upsert', task: { id: task.id, status: value } }) }),
          task.due && h('span', { className: `kode-agent-tag${task.due < Date.now() && !task.closed ? ' is-late' : ''}` }, kodeT('截止 {time}', { time: shortTime(task.due) })),
          targetSid && h(Button, { size: 'sm', variant: 'ghost', onClick: () => void openPeerSession(targetSid) }, kodeT('查看执行记录')),
          h('span', { className: 'kode-secondary' }, kodeT('更新于 {time}', { time: shortTime(task.updated) }))))
    }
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
    const workspaceInfo = task?.status === 'needs_user' && typeof extractWorkspaceAccessInfo === 'function'
      ? extractWorkspaceAccessInfo(task, bot?.name)
      : null
    if (workspaceInfo) return h('li', { className: 'kode-inbox-item' }, who,
      h(WorkspaceAccessDetails, { access: task.payload?.workspace_access, task, botName: bot?.name, catalog: botsSnapshot.data?.workspaces }),
      h('input', { className: 'kode-inbox-note', placeholder: kodeT('补充意见（可选）'), value: note, disabled: busy, onChange: event => setNote(event.target.value) }),
      h('div', { className: 'kode-bot-actions' },
        h(Button, { variant: 'primary', disabled: busy, onClick: () => void act({ action: 'task_approve', id: task.id, note }) }, kodeT('批准')),
        h(Button, { disabled: busy, onClick: () => void act({ action: 'task_reject', id: task.id, note }) }, kodeT('拒绝'))),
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
      run.session_uuid && h('div', { className: 'kode-bot-actions' }, h(Button, { variant: 'primary', onClick: () => void openPeerSession(run.session_uuid) }, '去处理')))
    return h('li', { className: 'kode-inbox-item' }, who,
      h('span', { className: 'kode-agent-tag' }, '待你处理'), h('strong', null, task.title),
      (task.reason || task.detail) && h('p', { className: 'kode-secondary kode-inbox-text' }, task.reason || task.detail),
      h('div', { className: 'kode-bot-actions' },
        task.session_uuid && h(Button, { variant: 'primary', onClick: () => void openPeerSession(task.session_uuid) }, '打开会话'),
        h(Button, { disabled: busy, onClick: () => void act({ action: 'task_upsert', task: { id: task.id, status: 'in_progress' } }) }, '我处理好了，让伙伴继续'),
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
  // Horizontal segments; 头像、背景与资料卡横幅 lives in its own 外观 section.
  const BOT_SETTINGS_TABS = [
    ['identity', '身份'],
    ['appearance', '外观'],
    ['runtime', '模型与运行'],
    ['delegation', '委派'],
    ['memory', '记忆'],
    ['channels', '连接渠道'],
    ['skills', '插件与技能'],
    ['routines', '关注与定时'],
    ['advanced', '更多'],
  ]
  const BOT_SETTINGS_TAB_IDS = {
    profile: 'identity',
    persona: 'identity',
    run: 'runtime',
    delegate: 'delegation',
    roles: 'delegation',
    memories: 'memory',
    connectors: 'channels',
    plugins: 'skills',
    capabilities: 'skills',
    automation: 'routines',
    tasks: 'routines',
    watches: 'routines',
    more: 'advanced',
  }
  // Read-only 24h collaboration history for this partner, routines tab only.
  function BotPaCollabHistory({ bot }) {
    const snapshot = typeof usePaSummary === 'function' ? usePaSummary() : null
    const rows = typeof collectPaCollabTimeline === 'function' ? collectPaCollabTimeline(snapshot?.state) : []
    const own = rows.filter(row => row.botId === String(bot?.id ?? ''))
    if (!own.length) return null
    return h('div', { className: 'kode-settings-group' },
      h('div', { className: 'kode-settings-group-head' },
        h('h3', { className: 'kode-settings-group-title' }, kodeT('PA 协同与回执')),
        h('span', { className: 'kode-config-note' }, kodeT('仅保留最近 24 小时协同轨迹'))),
      h('div', { className: 'kode-settings-card kode-bot-pa-collab' },
        h(PaCollabTimelineList, { rows: own, limit: 5, footer: false, onOpen: row => {
          if (row.targetSessionId && typeof openBotChat === 'function') {
            void Promise.resolve(openBotChat(row.targetSessionId)).catch(() => {})
          }
        } })))
  }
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
    const selectedAvatarId = selected?.id ?? draft.avatar ?? null
    const [hoveredAvatarId, setHoveredAvatarId] = useState(null)
    const [focusedAvatarId, setFocusedAvatarId] = useState(null)
    const still = localArtworkUrl(selected?.background), video = localArtworkUrl(selected?.backgroundVideo)
    const mode = display === 'motion' && !video ? 'still' : display
    const choose = avatarId => {
      if (busy || saving) return
      const nextAvatar = avatarId ?? null
      const host = (typeof transport === 'object' && transport?.current) || 'local'
      const mainSessionId = bot?.main_session_id ?? null
      const prevHint = mainSessionId && typeof peekSessionAvatarHint === 'function' ? peekSessionAvatarHint(host, mainSessionId) : null
      const prevBotAvatar = (typeof botsSnapshot === 'object' && botsSnapshot?.data?.bots?.find?.(row => row?.id === bot?.id)?.avatar) ?? bot?.avatar ?? null
      const applyOptimisticBots = value => {
        if (typeof botsSnapshot !== 'object' || !Array.isArray(botsSnapshot?.data?.bots) || typeof publishBots !== 'function' || !bot?.id) return
        if (!botsSnapshot.data.bots.some(row => row?.id === bot.id)) return
        publishBots({
          ...botsSnapshot,
          data: {
            ...botsSnapshot.data,
            bots: botsSnapshot.data.bots.map(row => row?.id === bot.id ? { ...row, avatar: value } : row),
          },
        })
      }
      setError(''); setSaving('avatar')
      applyOptimisticBots(nextAvatar)
      if (mainSessionId && typeof setSessionAvatarHint === 'function') {
        setSessionAvatarHint(host, mainSessionId, nextAvatar, { partnerMain: true, botId: bot.id, source: 'user-save' })
      }
      Promise.resolve(onChange({ avatar: nextAvatar }))
        .catch(failure => {
          const currentBotAvatar = typeof botsSnapshot === 'object'
            ? (botsSnapshot?.data?.bots?.find?.(row => row?.id === bot?.id)?.avatar ?? null)
            : null
          if (currentBotAvatar === nextAvatar) applyOptimisticBots(prevBotAvatar)
          if (mainSessionId) {
            if (prevHint && typeof setSessionAvatarHint === 'function') {
              setSessionAvatarHint(host, mainSessionId, prevHint.avatarId, { partnerMain: prevHint.partnerMain, botId: prevHint.botId ?? bot.id, source: prevHint.source ?? 'rollback' })
            } else if (prevBotAvatar != null && typeof setSessionAvatarHint === 'function') {
              setSessionAvatarHint(host, mainSessionId, prevBotAvatar, { partnerMain: true, botId: bot.id, source: 'rollback' })
            } else if (typeof clearSessionAvatarHint === 'function') {
              clearSessionAvatarHint(host, mainSessionId)
            }
          }
          setError(failure?.message || '')
        })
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
    const backgroundTag = !video && !still
      ? { tone: 'kind', label: kodeT('无配套背景') }
      : mode === 'off'
        ? { tone: 'kind', label: kodeT('背景已关闭') }
        : mode === 'motion'
          ? { tone: 'info', label: kodeT('动态背景已启用') }
          : video
            ? { tone: 'kind', label: kodeT('已设为静态') }
            : { tone: 'kind', label: kodeT('静态背景') }
    return h('div', { className: 'kode-avatar-editor kode-bot-appearance-inline' },
      h('div', { className: 'kode-avatar-content' },
        h('div', { className: 'kode-avatar-preview-identity' },
          h(AgentAvatar, { profile: selected ? { ...profile, avatar: selected } : profile, host: 'local', size: 48, preview: true }),
          h('span', { className: 'kode-avatar-preview-name' }, h('span', null, selected?.name ?? 'Agent 图标')),
          h(SettingsTag, { tone: backgroundTag.tone }, backgroundTag.label)),
        h('div', { className: 'kode-avatar-preview', role: 'img', 'aria-label': kodeT('{name} 的对话背景预览', { name: selected?.name ?? 'Agent 图标' }), 'data-has-background': Boolean(mode !== 'off' && (still || video)) },
          mode !== 'off' && video ? h(BackgroundVideo, { key: video, src: video, poster: still, animate: mode === 'motion' })
            : mode !== 'off' && still ? h('img', { src: still, alt: '', 'aria-hidden': true })
              : h('span', null, mode === 'off' ? '背景显示已关闭' : '此头像暂无配套背景')),
        h('div', { className: 'kode-background-controls' },
          typeof KodeSegmentedChoice === 'function'
            ? h(KodeSegmentedChoice, {
              id: `kode-bot-bg-mode-${bot?.id || 'inline'}`,
              label: '背景显示模式',
              size: 'sm',
              className: 'kode-background-mode-seg',
              value: mode,
              disabled: working,
              options: [
                { value: 'off', label: '关闭' },
                { value: 'still', label: '静态' },
                { value: 'motion', label: '动态', disabled: !video },
              ],
              onChange: setDisplay,
            })
            : h('div', { className: 'kode-background-mode', role: 'group', 'aria-label': '背景显示模式' },
              ...[['off', '关闭'], ['still', '静态'], ['motion', '动态']].map(([id, label]) =>
                h('button', { key: id, type: 'button', 'aria-pressed': mode === id, disabled: working || (id === 'motion' && !video), onClick: () => setDisplay(id) }, label))),
          selected && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: working, onClick: () => picker.current?.click(), title: 'H.264 MP4，最大 100 MB' }, video ? '替换视频' : '导入视频'),
          h('input', { ref: picker, type: 'file', hidden: true, accept: 'video/mp4,.mp4', onChange: importVideo })),
        typeof ReadingMaskControl === 'function' && h(ReadingMaskControl, { backgroundMode: mode, disabled: working, compact: true }),
        h('div', { className: 'kode-avatar-grid kode-bot-avatar-grid', 'aria-label': '伙伴头像与配套背景' },
          h('button', { type: 'button', className: 'kode-avatar-choice', 'aria-pressed': !draft.avatar, disabled: working, onClick: () => choose(null) },
            h(AgentAvatar, { profile: { ...profile, avatar: null }, host: 'local', size: 36 }), h('span', { className: 'kode-avatar-caption' }, 'Agent 图标')),
          ...library.avatars.map(avatar => h('button', {
            type: 'button',
            key: avatar.id,
            className: 'kode-avatar-choice',
            'aria-pressed': selectedAvatarId === avatar.id,
            disabled: working,
            title: avatar.name,
            onMouseEnter: () => setHoveredAvatarId(avatar.id),
            onMouseLeave: () => setHoveredAvatarId(prev => prev === avatar.id ? null : prev),
            onFocus: () => setFocusedAvatarId(avatar.id),
            onBlur: () => setFocusedAvatarId(prev => prev === avatar.id ? null : prev),
            onClick: () => choose(avatar.id),
          },
            h(AgentAvatar, { profile: { ...profile, avatar }, host: 'local', size: 36, preview: Boolean(selectedAvatarId === avatar.id || hoveredAvatarId === avatar.id || focusedAvatarId === avatar.id) }), h('span', { className: 'kode-avatar-caption' }, h('span', null, avatar.name)))),
          ...(!library.loaded ? [0, 1, 2].map(index => h('span', { className: 'kode-avatar-choice kode-skeleton', key: 'pending-' + index, 'aria-hidden': true }, h('span', { className: 'kode-skeleton-avatar', 'data-size': '36' }), h('span', { className: 'kode-avatar-caption' }, h(SkeletonBar, { width: '3em' })))) : [])),
        h('div', { className: 'kode-avatar-actions' },
          h(Button, { size: 'sm', variant: 'outline', disabled: working, onClick: () => generate(false) }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }), '创建头像与背景'),
          selected && h(Button, { size: 'sm', variant: 'ghost', disabled: working, onClick: () => generate(true) }, '生成背景'),
          h(Button, { size: 'sm', variant: 'ghost', disabled: working, onClick: () => void loadAvatars(true) }, '刷新')),
        !library.loaded && h(LoadingStatus, { label: '正在读取头像' }),
        library.loaded && !library.avatars.length && (typeof KodeEmptyState === 'function'
          ? h(KodeEmptyState, { compact: true, description: '还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。' })
          : h('span', { className: 'kode-config-note' }, '还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。')),
        typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: error || library.error })
          : h(Failure, { text: error || library.error })))
  }
  /** 资料卡横幅: only the right-hand profile card and the hover nameplate. */
  function BotBannerCard({ draft, busy, onChange }) {
    const bannerValue = draft.banner ?? 'auto'
    const customColor = /^color:#[0-9a-fA-F]{6}$/.test(bannerValue) ? bannerValue.slice(6) : '#7c3aed'
    return h('div', { className: 'kode-settings-group' },
      h('div', { className: 'kode-settings-group-head' },
        h('h3', { className: 'kode-settings-group-title' }, '资料卡与侧栏名片横幅（Banner）')),
      h('p', { className: 'kode-config-note' }, '实时作用于本页顶部名片条、侧栏伙伴卡片与悬浮资料卡的横幅底纹，不改变对话区域背景。'),
      h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-banner-card' },
        h('div', { className: 'kode-bot-banner-picker', 'aria-label': '资料卡横幅风格' },
            h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': bannerValue === 'auto', disabled: busy, onClick: () => onChange({ ...draft, banner: null }) }, '跟随头像背景'),
            h('button', { type: 'button', className: 'kode-banner-chip', 'aria-pressed': bannerValue === 'none', disabled: busy, onClick: () => onChange({ ...draft, banner: 'none' }) }, '无横幅'),
            ...BOT_BANNER_PRESETS.map(preset => h('button', {
              type: 'button', key: preset.id, className: 'kode-banner-chip kode-banner-swatch', 'aria-pressed': bannerValue === preset.id,
              disabled: busy, title: preset.label, style: { backgroundImage: preset.css }, onClick: () => onChange({ ...draft, banner: preset.id }),
            }, preset.label)),
            h('label', { className: 'kode-banner-chip kode-banner-color', title: '自定义资料卡横幅颜色' },
              h('input', { type: 'color', value: customColor, disabled: busy, onChange: event => onChange({ ...draft, banner: `color:${event.target.value}` }) }),
              h('span', null, '自定义色')))))
  }
  const BOT_DELEGATION_MODES = [
    { value: null, label: '跟随全局' },
    { value: true, label: '独立开启' },
    { value: false, label: '停用委派' },
  ]
  const BOT_MEMORY_MODES = [
    { value: null, label: '跟随全局默认' },
    { value: true, label: '独立开启' },
    { value: false, label: '停用记忆' },
  ]
  const BOT_MEMORY_RECALL_MODES = [
    { value: null, label: '跟随记忆开关' },
    { value: true, label: '开启自动召回' },
    { value: false, label: '关闭自动召回' },
  ]
  const BOT_MEMORY_SCOPE_MODES = [
    { value: null, label: '智能识别（项目/共享）' },
    { value: 'bot', label: '仅伙伴专属' },
    { value: 'project', label: '项目作用域' },
    { value: 'shared', label: '全局共享' },
  ]
  const BOT_WB_TAG_TONES = {
    kind: 'neutral',
    version: 'neutral',
    info: 'info',
    success: 'success',
    warning: 'warning',
    error: 'danger',
    danger: 'danger',
    custom: 'info',
    update: 'info',
    bot: 'info',
  }
  function BotWorkbenchTag({ tone = 'kind', size = 'sm', mono, className, title, children, ...props }) {
    const tagClass = className ? `kode-bot-wb-tag ${className}` : 'kode-bot-wb-tag'
    if (typeof KodeTag === 'function') {
      return h(KodeTag, { tone, size, mono, title, className: tagClass, ...props }, children)
    }
    if (typeof Tag === 'function') {
      const mapped = BOT_WB_TAG_TONES[tone] ?? 'outline'
      const el = h(Tag, { tone: mapped, className: tagClass }, children)
      return title ? h('span', { className: 'kode-bot-wb-tag-wrap', title, ...props }, el) : el
    }
    return h(SettingsTag, { tone, className: tagClass, title, ...props }, children)
  }
  const encodeBotSegVal = value => (value === null ? 'null' : value === true ? 'true' : value === false ? 'false' : `s-${String(value).replace(/[^a-zA-Z0-9_-]/g, '_')}`)
  const decodeBotSegVal = (raw, options) => options.find(option => encodeBotSegVal(option.value) === raw)?.value
  const botSegIdSlug = label => {
    const raw = String(label || 'choice')
    let hash = 0
    for (let i = 0; i < raw.length; i += 1) hash = ((hash * 31) + raw.charCodeAt(i)) >>> 0
    return `kode-bot-seg-${hash.toString(36)}`
  }
  function BotSegmentedChoice({ id, label, options, value, size = 'md', disabled, className, onChange }) {
    const segClass = className ? `kode-bot-wb-segmented ${className}` : 'kode-bot-wb-segmented'
    if (typeof KodeSegmentedChoice === 'function') {
      return h(KodeSegmentedChoice, { id, label, options, value, size, disabled, className: segClass, onChange })
    }
    if (typeof SegmentedControl === 'function') {
      const segId = id || botSegIdSlug(label)
      const activeValue = encodeBotSegVal(value)
      const activeOption = options.find(option => option.value === value)
      return h('div', { className: 'kode-bot-wb-segmented-wrap' },
        h(SegmentedControl, {
          id: segId,
          label,
          disabled,
          className: segClass,
          value: activeValue,
          options: options.map(option => ({ value: encodeBotSegVal(option.value), label: option.label, disabled: option.disabled, title: option.title })),
          onChange: next => {
            const matched = decodeBotSegVal(next, options)
            if (matched !== undefined) onChange?.(matched)
          },
        }),
        h('span', {
          role: 'tabpanel',
          className: 'kode-sr-only',
          id: `${segId}-${activeValue}-panel`,
          'aria-labelledby': `${segId}-${activeValue}`,
        }, activeOption?.label ?? ''))
    }
    return h('div', { className: 'kode-segmented kode-bot-segmented', role: 'radiogroup', 'aria-label': label },
      ...options.map(option => {
        const selected = option.value === value
        return h('button', {
          key: String(option.value),
          type: 'button',
          role: 'radio',
          'aria-checked': selected,
          'aria-selected': selected,
          disabled,
          onClick: () => onChange(option.value),
        }, option.label)
      }))
  }
  const EMPTY_BOT_DIR_SNAPSHOT = Object.freeze({ data: null })
  const getEmptyBotDirSnapshot = () => EMPTY_BOT_DIR_SNAPSHOT
  function BotDelegationTab({ bot, draft, busy, onChange }) {
    const reg = typeof directory === 'function' ? directory(undefined, 'local', true) : null
    const snap = useSyncExternalStore(reg?.subscribe ?? emptyAvatarSubscribe, reg?.getSnapshot ?? getEmptyBotDirSnapshot)
    const profiles = (snap?.data && snap.data.profiles) || []
    const botsData = typeof useBotsData === 'function' ? useBotsData() : null
    const bots = Array.isArray(botsData?.bots) ? botsData.bots : []
    const integration = typeof useIntegrationSettings === 'function' ? useIntegrationSettings('local') : { data: null }
    const [globalState, setGlobalState] = useState({ roles: null, triggerPrompt: null, defaultTriggerPrompt: null, autoScope: null, loading: true, error: '' })
    // Marks this partner's saved roles that the Host found cannot start.
    const audit = typeof useDelegationRouteAudit === 'function' ? useDelegationRouteAudit() : { issues: [], error: '' }
    const [syncing, setSyncing] = useState(false)
    const [syncNotice, setSyncNotice] = useState('')
    const [syncError, setSyncError] = useState('')
    useEffect(() => {
      if (reg) void reg.load()
      const controller = new AbortController()
      let alive = true
      const loader = typeof fetchGlobalDelegationConfig === 'function'
        ? fetchGlobalDelegationConfig(controller.signal)
        : Promise.resolve({ roles: [], triggerPrompt: null, defaultTriggerPrompt: null })
      void loader.then(result => {
        if (!alive || controller.signal.aborted) return
        setGlobalState({
          roles: Array.isArray(result?.roles) ? result.roles : [],
          triggerPrompt: result?.triggerPrompt ?? null,
          defaultTriggerPrompt: result?.defaultTriggerPrompt ?? null,
          autoScope: typeof result?.autoScope === 'string' ? result.autoScope : null,
          loading: false,
          error: '',
        })
      }, err => {
        if (!alive || controller.signal.aborted) return
        setGlobalState(prev => ({ ...prev, roles: prev.roles ?? [], loading: false, error: err?.message || '读取全局委派职责失败' }))
      })
      return () => { alive = false; controller.abort() }
    }, [bot.id, reg])
    const inherited = draft.delegation == null
    const currentEnabled = draft.delegation?.enabled ?? null
    const rawTriggerPrompt = typeof draft.delegation?.triggerPrompt === 'string' ? draft.delegation.triggerPrompt : ''
    const effectiveRoles = Array.isArray(draft.delegation?.roles) ? draft.delegation.roles : (globalState.roles ?? [])
    const globalPromptPreview = (typeof integration?.data?.settings?.delegation_trigger_prompt === 'string' && integration.data.settings.delegation_trigger_prompt.trim())
      || globalState.triggerPrompt
      || (typeof integration?.data?.delegationTrigger?.defaultPrompt === 'string' && integration.data.delegationTrigger.defaultPrompt.trim())
      || globalState.defaultTriggerPrompt
      || ''
    const globalMessagingEnabled = integration?.data?.settings?.messaging_enabled
    const globalAutoScope = integration?.data?.settings?.delegation_auto_scope ?? globalState.autoScope ?? 'partners'
    const updateDelegation = patch => {
      setSyncNotice(''); setSyncError('')
      onChange({
        enabled: currentEnabled,
        triggerPrompt: draft.delegation?.triggerPrompt ?? null,
        roles: effectiveRoles,
        ...patch,
      })
    }
    const syncFromGlobal = async () => {
      if (busy || syncing) return
      setSyncing(true); setSyncNotice(''); setSyncError('')
      try {
        const fresh = typeof fetchGlobalDelegationConfig === 'function'
          ? await fetchGlobalDelegationConfig()
          : { roles: globalState.roles ?? [], triggerPrompt: globalState.triggerPrompt ?? null }
        if (!Array.isArray(fresh?.roles)) throw new Error('未能读取全局委派职责，请稍后重试。')
        setGlobalState(prev => ({
          ...prev,
          roles: fresh.roles,
          triggerPrompt: fresh.triggerPrompt ?? prev.triggerPrompt,
          defaultTriggerPrompt: fresh.defaultTriggerPrompt ?? prev.defaultTriggerPrompt,
          loading: false,
        }))
        onChange({
          enabled: currentEnabled,
          triggerPrompt: fresh.triggerPrompt ?? null,
          roles: fresh.roles,
        })
        setSyncNotice(kodeT('已从全局最新职责同步 {n} 项职责，点击顶部「保存更改」生效。', { n: fresh.roles.length }))
      } catch (failure) {
        setSyncError(failure?.message || '从全局同步委派职责失败，请重试。')
      } finally {
        setSyncing(false)
      }
    }
    const modeNote = currentEnabled === true
      ? '强制为该伙伴启用委派，使用下方的触发规则与职责列表。'
      : currentEnabled === false
        ? '已为该伙伴停用委派，对话中不会注入委派触发规则或自动派发子任务。'
        : globalMessagingEnabled === false
          ? '跟随全局设置（当前全局会话通信已关闭）。'
          : globalAutoScope === 'explicit'
            ? '跟随全局设置（当前全局为仅显式触发，不会自动注入委派规则；可切为「独立开启」强制启用）。'
            : '跟随全局会话通信设置，使用该伙伴的职责与触发规则。'
    return h(React.Fragment, null,
      inherited && (typeof KodeBanner === 'function'
        ? h(KodeBanner, {
          tone: 'info',
          className: 'kode-bot-sync-notice kode-bot-delegation-inherit',
          title: '当前继承全局最新委派职责',
          description: '该伙伴尚未保存独立委派配置，下方预填展示当前生效的全局最新职责。修改任意项或点击右侧按钮即可生成伙伴独立配置。',
          action: h(Button, { size: 'sm', variant: 'primary', disabled: busy || syncing, onClick: () => void syncFromGlobal() }, syncing ? '同步中…' : '从全局最新职责同步'),
        })
        : h('div', { className: 'kode-bot-sync-notice kode-bot-delegation-inherit', role: 'status' },
          h('div', { className: 'kode-bot-delegation-inherit-copy' },
            h('strong', null, '当前继承全局最新委派职责'),
            h('span', { className: 'kode-secondary' }, '该伙伴尚未保存独立委派配置，下方预填展示当前生效的全局最新职责。修改任意项或点击右侧按钮即可生成伙伴独立配置。')),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy || syncing, onClick: () => void syncFromGlobal() }, syncing ? '同步中…' : '从全局最新职责同步'))),
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('h3', { className: 'kode-settings-group-title' }, '委派策略与触发规则')),
        h('div', { className: 'kode-settings-card' },
          h('div', { className: 'kode-integration-row kode-bot-memory-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '委派模式'),
              h('span', { className: 'kode-config-note' }, modeNote)),
            h(BotSegmentedChoice, {
              label: '委派模式',
              options: BOT_DELEGATION_MODES,
              value: currentEnabled,
              disabled: busy || syncing,
              onChange: enabled => updateDelegation({ enabled }),
            })),
          h('div', { className: 'kode-integration-row kode-bot-row-block' },
            h('div', { className: 'kode-bot-delegation-prompt-head' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '触发规则提示词', h(SettingsTag, { tone: rawTriggerPrompt.trim() ? 'info' : 'kind' }, rawTriggerPrompt.trim() ? '伙伴专属' : '继承全局默认')),
                h('span', { className: 'kode-config-note' }, '留空表示继承全局默认委派触发规则；填写后仅对当前伙伴生效。')),
              rawTriggerPrompt.trim() && h(Button, {
                size: 'sm', variant: 'ghost', disabled: busy || syncing,
                onClick: () => updateDelegation({ triggerPrompt: null }),
              }, '恢复继承全局')),
            h(typeof KodeTextarea === 'function' ? KodeTextarea : 'textarea', {
              className: 'kode-bot-textarea',
              rows: 4,
              'aria-label': '触发规则提示词',
              value: rawTriggerPrompt,
              disabled: busy || syncing,
              placeholder: globalPromptPreview
                ? kodeT('留空继承全局默认规则：{prompt}', { prompt: globalPromptPreview })
                : '留空表示继承全局默认委派触发规则，例如：复杂实现与独立验证按职责拆派给子会话。',
              onChange: event => updateDelegation({ triggerPrompt: event.target.value || null }),
            })))),
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('div', { className: 'kode-settings-group-head-main' },
            h('h3', { className: 'kode-settings-group-title' }, '伙伴委派职责',
              inherited ? h(SettingsTag, { tone: 'kind' }, '继承预览') : h(SettingsTag, { tone: 'info' }, kodeT('{n} 项职责', { n: effectiveRoles.length }))),
            h('p', { className: 'kode-config-note kode-settings-group-note' }, '为此伙伴独立增删改查委派职责；修改仅影响当前伙伴，不会改动全局职责配置。')),
          h('div', { className: 'kode-settings-group-head-action' },
            h(Button, { size: 'sm', variant: 'outline', disabled: busy || syncing, onClick: () => void syncFromGlobal() }, syncing ? '同步中…' : '从全局最新职责同步'))),
        currentEnabled === false && h('p', { className: 'kode-config-note' }, '当前已停用该伙伴委派；下方职责会保留，重新启用后立即生效。'),
        syncNotice && (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'success', text: syncNotice })
          : h('p', { className: 'kode-config-note', role: 'status' }, syncNotice)),
        typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: syncError || globalState.error })
          : h(Failure, { text: syncError || globalState.error }),
        inherited && globalState.loading
          ? h(SkeletonRows, { label: '正在读取全局委派职责', rows: 2 })
          : typeof DelegationRolesEditorList === 'function' && h(DelegationRolesEditorList, {
            roles: effectiveRoles,
            audit: audit.issues,
            profiles,
            profilesLoaded: Boolean(snap?.data),
            bots,
            botsLoaded: Boolean(botsData),
            currentBotId: bot?.id || null,
            busy: busy || syncing,
            emptyText: '该伙伴暂无委派职责，可点击下方「添加职责」或从全局最新职责同步。',
            onChange: nextRoles => updateDelegation({ roles: nextRoles }),
          })))
  }
  function BotMemoryTab({ bot, draft, busy, onChange }) {
    const botScope = `bot:${bot.id}`
    const associated = (bot.inferred_workspaces ?? []).filter(row => !draft.dismissed_workspaces?.includes(row.path))
    const associatedScope = draft.auto_workspace_binding !== false && !draft.default_cwd
      && !draft.workspaces?.length && !draft.memory?.defaultScope && associated.length === 1
      ? associated[0].project_scope : null
    const memorySummary = typeof useMemorySummary === 'function' ? useMemorySummary() : { data: null, error: '' }
    const integration = typeof useIntegrationSettings === 'function' ? useIntegrationSettings('local') : { data: null }
    const [factsState, setFactsState] = useState({ count: null, loading: true, error: '' })
    useEffect(() => {
      if (typeof memoryCall !== 'function') {
        setFactsState({ count: 0, loading: false, error: '' })
        return
      }
      let alive = true
      setFactsState({ count: null, loading: true, error: '' })
      void memoryCall(`?view=facts&scope=${encodeURIComponent(botScope)}&limit=1000`, null, 'local')
        .then(res => {
          if (!alive) return
          const count = Array.isArray(res?.facts) ? res.facts.length : (typeof res?.total === 'number' ? res.total : 0)
          setFactsState({ count, loading: false, error: '' })
        }, failure => {
          if (!alive) return
          setFactsState({ count: null, loading: false, error: failure?.message || '' })
        })
      return () => { alive = false }
    }, [botScope])
    const pendingItems = memorySummary?.data?.pending ?? []
    const botPendingCount = pendingItems.filter(item => item?.scope === botScope || item?.subject?.bot_id === bot.id || item?.author === botScope).length
    const maxEnergy = memorySummary?.data?.max_energy ?? 15
    const energyRows = memorySummary?.data?.energy_by_author ?? []
    const energyRow = energyRows.find(row => row?.author === botScope)
      ?? energyRows.find(row => row?.subject?.bot_id === bot.id && !row?.author?.startsWith('auto_digest:'))
    const energyValue = typeof energyRow?.energy === 'number' ? energyRow.energy : maxEnergy
    const energyMax = typeof energyRow?.max === 'number' && energyRow.max > 0 ? energyRow.max : maxEnergy
    const energyRatio = Math.max(0, Math.min(1, energyMax > 0 ? energyValue / energyMax : 1))
    const currentMemory = {
      enabled: typeof draft.memory?.enabled === 'boolean' ? draft.memory.enabled : null,
      autoRecall: typeof draft.memory?.autoRecall === 'boolean' ? draft.memory.autoRecall : null,
      defaultScope: ['bot', 'project', 'shared'].includes(draft.memory?.defaultScope) ? draft.memory.defaultScope : null,
    }
    const globalMemoryEnabled = integration?.data?.settings?.memory_enabled !== false
    const updateMemory = patch => onChange(normalizeBotMemory({ ...currentMemory, ...patch }))
    const openBotMemory = () => {
      if (typeof openMemoryPage === 'function') openMemoryPage({ scope: botScope, tab: 'facts' })
    }
    return h(React.Fragment, null,
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('div', { className: 'kode-settings-group-head-main' },
            h('h3', { className: 'kode-settings-group-title' }, '本伙伴专属记忆概览', h(SettingsTag, { tone: 'kind' }, botScope)),
            h('p', { className: 'kode-config-note kode-settings-group-note' }, '展示该伙伴专属作用域下的已入库记忆、待审批提议与当前作者能量配额。')),
          typeof openMemoryPage === 'function' && h('div', { className: 'kode-settings-group-head-action' },
            h(Button, { size: 'sm', variant: 'outline', onClick: openBotMemory }, '在共享记忆中查看 →'))),
        h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-memory-overview' },
          h('div', { className: 'kode-bot-memory-stats' },
            h('div', { className: 'kode-bot-memory-stat' },
              h('span', { className: 'kode-config-note' }, '专属已入库记忆'),
              h('strong', { className: 'kode-bot-memory-stat-val' }, factsState.loading ? '—' : String(factsState.count ?? 0))),
            h('div', { className: 'kode-bot-memory-stat' },
              h('span', { className: 'kode-config-note' }, '待审批提议'),
              h('strong', { className: 'kode-bot-memory-stat-val' }, memorySummary?.data ? String(botPendingCount) : '—')),
            h('div', { className: 'kode-bot-memory-stat is-energy' },
              h('span', { className: 'kode-config-note' }, '作者能量配额'),
              h('div', { className: 'kode-bot-memory-energy' },
                h('span', {
                  className: 'kode-memory-energy-bar kode-bot-memory-energy-bar',
                  role: 'progressbar',
                  'aria-label': '作者能量配额',
                  'aria-valuemin': 0,
                  'aria-valuemax': energyMax,
                  'aria-valuenow': Number(energyValue.toFixed(1)),
                  'data-low': energyRatio < 0.25 ? 'true' : undefined,
                }, h('span', { style: { width: `${Math.round(energyRatio * 100)}%` } })),
                h('strong', { className: 'kode-memory-energy-val' }, `${energyValue.toFixed(1)} / ${energyMax.toFixed(0)}`)))),
          typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, { tone: 'error', text: factsState.error || memorySummary?.error })
            : h(Failure, { text: factsState.error || memorySummary?.error }))),
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('h3', { className: 'kode-settings-group-title' }, '伙伴记忆策略')),
        h('div', { className: 'kode-settings-card' },
          h('div', { className: 'kode-integration-row kode-bot-memory-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '共享记忆开关'),
              h('span', { className: 'kode-config-note' }, globalMemoryEnabled
                ? '当前全局共享记忆已开启；可单独为该伙伴停用或强制启用。'
                : '当前全局共享记忆已关闭；选择「独立开启」可仅对该伙伴启用记忆。')),
            h(BotSegmentedChoice, {
              label: '共享记忆开关',
              options: BOT_MEMORY_MODES,
              value: currentMemory.enabled,
              disabled: busy,
              onChange: enabled => updateMemory({ enabled }),
            })),
          typeof DigestSettings === 'function' && h(DigestSettings, { key: bot.id, botId: bot.id, disabled: busy }),
          h('div', { className: 'kode-integration-row kode-bot-memory-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '自动记忆召回'),
              h('span', { className: 'kode-config-note' }, currentMemory.enabled === false
                ? '该伙伴已停用记忆，自动召回当前不生效。'
                : '控制是否在对话启动快照与每轮用户提问前自动检索并注入相关记忆。')),
            h(BotSegmentedChoice, {
              label: '自动记忆召回',
              options: BOT_MEMORY_RECALL_MODES,
              value: currentMemory.autoRecall,
              disabled: busy,
              onChange: autoRecall => updateMemory({ autoRecall }),
            })),
          h('div', { className: 'kode-integration-row kode-bot-memory-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '默认记忆沉淀作用域'),
              h('span', { className: 'kode-config-note' }, associatedScope ? kodeT('已关联项目记忆「{scope}」', { scope: associatedScope.replace(/^project:/, '') })
                : '该伙伴提议新记忆且未指定作用域时的默认归属范围。')),
            h(BotSegmentedChoice, {
              label: '默认记忆沉淀作用域',
              options: BOT_MEMORY_SCOPE_MODES,
              value: currentMemory.defaultScope,
              disabled: busy,
              onChange: defaultScope => updateMemory({ defaultScope }),
            })))))
  }
  function BotCapabilitiesPanel({ bot, data, slots }) {
    const hubSnap = typeof useHubData === 'function' ? useHubData('local', { load: true }) : { data: null, error: '' }
    const hubData = hubSnap?.data ?? null
    const bots = data?.bots ?? (typeof botsSnapshot !== 'undefined' ? botsSnapshot?.data?.bots : null) ?? [bot]
    const agents = data?.agents ?? []
    const [addingOpen, setAddingOpen] = useState(false)
    const [busyKey, setBusyKey] = useState('')
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [confirmLastId, setConfirmLastId] = useState('')
    const [needsReload, setNeedsReload] = useState(false)
    const [reloading, setReloading] = useState(false)
    const [reloadError, setReloadError] = useState('')
    const [detailTarget, setDetailTarget] = useState(null) // { sourceId, packagePath }
    const detailSource = detailTarget ? (hubData?.sources ?? []).find(s => s.id === detailTarget.sourceId) : null
    const detailPkg = detailSource && Array.isArray(detailSource.packages)
      ? (detailSource.packages.find(p => p.path === detailTarget?.packagePath || (p.key && p.key === detailTarget?.packagePath)) ?? detailSource.packages[0] ?? null)
      : null

    const botScopedPlugins = typeof supportsBotScopedPlugins === 'function' ? supportsBotScopedPlugins(hubData) : false
    const eff = typeof botEffectivePlugins === 'function'
      ? botEffectivePlugins(hubData, bot.id)
      : { exclusive: [], global: [], disabled: [], all: [], providedSkillSlugs: new Map() }
    const allPlugins = typeof buildHubCapabilities === 'function'
      ? buildHubCapabilities({ hubData, bots }).filter(item => item.kind === 'plugin')
      : []
    const unassignedPlugins = allPlugins.filter(item =>
      item.scope === 'disabled' || (item.scope === 'bots' && !item.botIds.includes(bot.id)))
    const skillCount = bot.skills?.length ?? 0
    const mcpCount = eff.all.reduce((sum, item) => sum + (item.mcp?.length ?? 0), 0)
    const mcpStatuses = typeof useMcpStatuses === 'function' ? useMcpStatuses('local') : null
    const mcpNeedsAuthCount = (() => {
      if (!mcpStatuses || !eff.all.length) return 0
      const seen = new Set()
      for (const entry of eff.all) {
        if (!(entry.mcp?.length)) continue
        const prefix = `${entry.source.id}\0`
        const profileIds = new Set()
        for (const key of Object.keys(mcpStatuses)) {
          if (!key.startsWith(prefix)) continue
          const parts = key.split('\0')
          const profileId = parts[1]
          const keyBotId = parts.length >= 3 ? parts[2] : ''
          if (!profileId || (keyBotId && keyBotId !== bot.id)) continue
          profileIds.add(profileId)
        }
        const effectiveBotId = entry.scope === 'bots' ? bot.id : undefined
        for (const profileId of profileIds) {
          const { state, direct } = typeof resolveMcpStatusEntry === 'function'
            ? resolveMcpStatusEntry(mcpStatuses, entry.source.id, profileId, effectiveBotId)
            : { state: mcpStatuses[effectiveBotId ? `${entry.source.id}\0${profileId}\0${effectiveBotId}` : `${entry.source.id}\0${profileId}`] ?? mcpStatuses[`${entry.source.id}\0${profileId}`], direct: Boolean(effectiveBotId && mcpStatuses[`${entry.source.id}\0${profileId}\0${effectiveBotId}`]) }
          if (!state) continue
          if (state.error) { seen.add(`${entry.source.id}\0${entry.packageKey}\0__err__\0${profileId}`); continue }
          const rows = typeof filterMcpStatusRows === 'function'
            ? filterMcpStatusRows(state.rows ?? [], { packageKey: entry.packageKey, botId: effectiveBotId, direct })
            : (state.rows ?? []).filter(row => row.packageKey === entry.packageKey && (effectiveBotId ? (direct ? (!row.botId || row.botId === effectiveBotId) : row.botId === effectiveBotId) : !row.botId))
          for (const row of rows) {
            if (row.status === 'login-required' || row.status === 'interactive') {
              seen.add(`${entry.source.id}\0${entry.packageKey}\0${row.name}`)
            }
          }
        }
      }
      return seen.size
    })()
    const agentLabel = agents.find(row => row.backend_key === bot.backend_key)?.name ?? bot.agent ?? bot.backend_key ?? 'Agent'
    const botName = id => bots.find(b => b.id === id)?.name || id
    const renderSwitch = (checked, label, disabled, onChange) => typeof HubSwitch === 'function'
      ? h(HubSwitch, { checked, label, disabled, onChange })
      : h(Switch, {
          checked: Boolean(checked),
          label,
          disabled: Boolean(disabled),
          onChange: next => { if (!disabled) onChange?.(next) },
        })

    const updateService = () => {
      try { requestedServiceHost = 'local'; openSettings(slots, 'kode-ssh') }
      catch (err) { requestedServiceHost = undefined; setError(err?.message || '无法打开主机与服务设置') }
    }

    const applyPluginPatch = async (entry, patch, keyLabel) => {
      if (busyKey || typeof writePackageScope !== 'function') return
      setBusyKey(keyLabel); setError(''); setNotice('')
      try {
        const next = await writePackageScope({
          hubData,
          source: entry.source,
          pkg: entry.pkg,
          scope: patch.scope,
          botIds: patch.botIds,
          inheritToChildren: patch.inheritToChildren,
          host: 'local',
        })
        if (next && typeof publishHubData === 'function') publishHubData('local', next)
        if (patch.scope === 'bots' && patch.botIds.length && typeof rememberScopeBots === 'function') {
          rememberScopeBots(entry.capId || entry.id, patch.botIds)
        }
        if (bot.main_session_id) setNeedsReload(true)
        setNotice(patch.notice || '已更新插件配置。')
      } catch (err) {
        setError(err?.message || '更新插件配置失败，请重试。')
      } finally {
        setBusyKey('')
      }
    }

    const removeFromThisBot = entry => {
      const nextIds = (entry.botIds ?? []).filter(id => id !== bot.id)
      if (nextIds.length === 0) {
        setConfirmLastId(entry.capId)
        return
      }
      setConfirmLastId('')
      void applyPluginPatch(entry, {
        scope: 'bots',
        botIds: nextIds,
        inheritToChildren: entry.inheritToChildren,
        notice: `已将「${entry.name}」从「${bot.name}」移出（不影响其他伙伴）。`,
      }, entry.capId)
    }

    const confirmDisableLast = entry => {
      setConfirmLastId('')
      if (typeof rememberScopeBots === 'function') rememberScopeBots(entry.capId, entry.botIds)
      void applyPluginPatch(entry, {
        scope: 'disabled',
        botIds: [],
        inheritToChildren: entry.inheritToChildren,
        notice: `已取消最后一个伙伴并停用「${entry.name}」。`,
      }, entry.capId)
    }

    const addToThisBot = item => {
      const nextIds = item.scope === 'bots' ? [...new Set([...item.botIds, bot.id])] : [bot.id]
      void applyPluginPatch(item, {
        scope: 'bots',
        botIds: nextIds,
        inheritToChildren: item.inheritToChildren,
        notice: `已仅面向「${bot.name}」安装插件「${item.name}」（普通工作区不加载）。`,
      }, item.id)
    }

    const toggleInherit = entry => {
      const nextInherit = !entry.inheritToChildren
      void applyPluginPatch(entry, {
        scope: entry.scope,
        botIds: entry.botIds,
        inheritToChildren: nextInherit,
        notice: nextInherit
          ? `「${entry.name}」已开启子会话 / 定时 Watch 继承。`
          : `「${entry.name}」已关闭子会话 / 定时 Watch 继承（仅主对话生效）。`,
      }, `inherit:${entry.capId}`)
    }

    const handleResolveConflict = async (entry, conflict) => {
      if (busyKey || typeof resolveHubSkillConflict !== 'function') return
      setBusyKey(`conflict:${conflict.skillSlug}`); setError(''); setNotice('')
      try {
        await resolveHubSkillConflict({ conflict, sourceId: entry.source.id, packageKey: entry.packageKey, host: 'local' })
        if (bot.main_session_id) setNeedsReload(true)
        setNotice(`已清理重复技能副本「${conflict.skillSlug}」，统一使用插件版本。`)
      } catch (err) {
        setError(err?.message || '清理重复技能失败')
      } finally {
        setBusyKey('')
      }
    }

    const toggleDetailPackage = async (source, pkg, enabled) => {
      if (busyKey || typeof hubCall !== 'function') return
      const packageKey = typeof sourcePackageKey === 'function' ? sourcePackageKey(pkg, Boolean(hubData?.capabilities?.packageToggle)) : (pkg?.key ?? pkg?.path)
      if (!packageKey) { setError('此主机的 Kode 服务版本较旧，更新 Kode 服务后才能逐项启停插件。'); return }
      const info = typeof normalizePluginScope === 'function' ? normalizePluginScope(pkg, source) : { scope: 'global', botIds: [], lastBotIds: [], inheritToChildren: false }
      const capId = `${source.id}:${packageKey}`
      if (enabled && pkg.enabled !== false && info.scope === 'disabled' && botScopedPlugins) {
        const remembered = typeof getRememberedScopeBots === 'function'
          ? getRememberedScopeBots(capId, info.lastBotIds).filter(id => bots.some(b => b.id === id))
          : []
        await applyPluginPatch({ source, pkg, capId }, {
          scope: 'bots',
          botIds: remembered.length ? remembered : [bot.id],
          inheritToChildren: info.inheritToChildren,
          notice: `已重新启用「${pkg.displayName || pkg.name || packageKey}」（保持伙伴级作用域）。`,
        }, capId)
        return
      }
      setBusyKey(capId); setError(''); setNotice('')
      try {
        const next = await hubCall({ action: 'set-package-enabled', id: source.id, packageKey, enabled, release: source.release }, 'local')
        if (next && typeof publishHubData === 'function') publishHubData('local', next)
        if (bot.main_session_id) setNeedsReload(true)
        setNotice(enabled
          ? `已启用「${pkg.displayName || pkg.name || packageKey}」（保持原生效作用域）。`
          : `已停用「${pkg.displayName || pkg.name || packageKey}」（已保留原生效作用域）。`)
      } catch (err) {
        setError(err?.message || '更新插件启停状态失败，请重试。')
      } finally {
        setBusyKey('')
      }
    }

    const handleReloadSession = async () => {
      if (typeof reloadActiveBotSessions !== 'function') return
      setReloading(true); setReloadError('')
      try {
        const { ok, failed } = await reloadActiveBotSessions([bot])
        if (failed.length) setReloadError(failed[0].error)
        else { setNeedsReload(false); if (ok.length) setNotice('已重载当前伙伴主对话进程。') }
      } finally {
        setReloading(false)
      }
    }

    return h(React.Fragment, null,
      h('div', { className: 'kode-settings-group kode-bot-cap-overview-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('div', { className: 'kode-settings-group-head-main' },
            h('h3', { className: 'kode-settings-group-title' }, '本伙伴能力概览', h(BotWorkbenchTag, { tone: 'kind', size: 'xs', mono: true, className: 'kode-hub-mono-pill is-muted' }, `bot:${bot.id}`)),
            h('p', { className: 'kode-config-note kode-settings-group-note' },
              `仅对「${bot.name}」生效；普通工作区只加载全局能力，不加载伙伴专属插件。`)),
          typeof openHubPage === 'function' && h('div', { className: 'kode-settings-group-head-action' },
            h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => openHubPage({ tab: 'installed', botId: bot.id }) }, '在插件与技能中心管理 →'))),
        h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-memory-overview kode-bot-cap-overview-card' },
          h('div', { className: 'kode-bot-memory-stats' },
            h('div', { className: 'kode-bot-memory-stat' },
              h('span', { className: 'kode-config-note' }, '专属插件'),
              h('strong', { className: 'kode-bot-memory-stat-val' }, hubData ? String(eff.exclusive.length) : '—')),
            h('div', { className: 'kode-bot-memory-stat' },
              h('span', { className: 'kode-config-note' }, '全局继承插件'),
              h('strong', { className: 'kode-bot-memory-stat-val' }, hubData ? String(eff.global.length) : '—')),
            h('div', { className: 'kode-bot-memory-stat' },
              h('span', { className: 'kode-config-note' }, '单体技能'),
              h('strong', { className: 'kode-bot-memory-stat-val' }, String(skillCount))),
            h('div', { className: 'kode-bot-memory-stat', 'data-warn': mcpNeedsAuthCount > 0 ? 'true' : undefined },
              h('span', { className: 'kode-config-note' }, `MCP 授权（${agentLabel}）`),
              h('strong', { className: 'kode-bot-memory-stat-val kode-bot-cap-mcp-val' },
                !hubData ? '—' : mcpNeedsAuthCount > 0 ? `${mcpNeedsAuthCount} 项待授权` : mcpCount > 0 ? `${mcpCount} 项关联` : '全部已就绪'))),
          typeof KodeInlineAlert === 'function'
            ? h(KodeInlineAlert, { tone: 'error', text: error || hubSnap?.error })
            : h(Failure, { text: error || hubSnap?.error }))),

      hubData && !botScopedPlugins && (typeof KodeBanner === 'function'
        ? h(KodeBanner, {
          tone: 'warning',
          className: 'kode-hub-legacy-banner',
          description: '当前 Kode 服务版本较旧，暂不支持分伙伴安装插件；更新 Kode 服务后即可为本伙伴独立启停专属插件。',
          action: h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: updateService }, '更新 Kode 服务'),
        })
        : h('div', { className: 'kode-inline-alert kode-inline-alert-warn kode-hub-legacy-banner', role: 'status' },
          h('span', { className: 'kode-inline-alert-copy' },
            h(IconWarningOutlineRegular, { size: 14, className: 'kode-inline-alert-icon', 'aria-hidden': true }),
            h('span', null, '当前 Kode 服务版本较旧，暂不支持分伙伴安装插件；更新 Kode 服务后即可为本伙伴独立启停专属插件。')),
          h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: updateService }, '更新 Kode 服务'))),

      needsReload && bot.main_session_id && typeof ActiveSessionReloadNotice === 'function' && h(ActiveSessionReloadNotice, {
        bots: [bot],
        reloading,
        error: reloadError,
        onReload: handleReloadSession,
        onDismiss: () => setNeedsReload(false),
      }),

      notice && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'success', text: notice, className: 'kode-saved' })
        : h('p', { className: 'kode-config-note kode-saved', role: 'status' }, notice)),

      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('div', { className: 'kode-settings-group-head-main' },
            h('h3', { className: 'kode-settings-group-title' }, '已安装插件'),
            h('p', { className: 'kode-config-note kode-settings-group-note' },
              `关闭右侧滑块仅将插件从「${bot.name}」移出，不影响其他伙伴；普通工作区不加载伙伴专属插件。`)),
          botScopedPlugins && h('div', { className: 'kode-settings-group-head-action' },
            h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setAddingOpen(v => !v) },
              h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }),
              addingOpen ? '收起可添加插件' : `为${bot.name}添加插件`))),
        addingOpen && h('div', { className: 'kode-settings-card kode-settings-card-padded kode-bot-plugin-picker' },
          unassignedPlugins.length
            ? h('div', { className: 'kode-bot-plugin-picker-list' }, ...unassignedPlugins.map(item =>
                h('div', { key: item.id, className: 'kode-bot-plugin-picker-row' },
                  h('div', { className: 'kode-bot-row-copy' },
                    h('strong', null, item.name, item.version && h(SettingsTag, { tone: 'version' }, item.version)),
                    item.description && h('span', { className: 'kode-config-note' }, item.description)),
                  h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: Boolean(busyKey), onClick: () => addToThisBot(item) },
                    busyKey === item.id ? '安装中…' : `安装给${bot.name}`))))
            : h('p', { className: 'kode-config-note' }, `所有已登记插件均已对「${bot.name}」生效。`)),
        h('div', { className: 'kode-settings-card' },
          !hubData && !hubSnap?.error
            ? h(SkeletonRows, { label: '正在读取插件列表', rows: 2, note: true, control: 'switch' })
            : eff.exclusive.length === 0 && eff.global.length === 0
              ? (typeof KodeEmptyState === 'function'
                ? h(KodeEmptyState, {
                  compact: true,
                  title: '暂无已安装插件',
                  description: '可前往「插件与技能中心」登记 Git 或本地插件来源并分配给本伙伴。',
                })
                : h('div', { className: 'kode-integration-row' },
                  h('span', { className: 'kode-bot-row-copy' },
                    h('strong', null, '暂无已安装插件'),
                    h('span', { className: 'kode-config-note' }, '可前往「插件与技能中心」登记 Git 或本地插件来源并分配给本伙伴。'))))
              : h(React.Fragment, null,
                  ...eff.exclusive.map(entry => {
                    const others = entry.botIds.filter(id => id !== bot.id).map(botName)
                    const conflicts = typeof computeCapabilityConflicts === 'function'
                      ? computeCapabilityConflicts(entry.pkg, entry.source, [bot])
                      : []
                    const confirmingLast = confirmLastId === entry.capId
                    return h('div', { key: entry.capId, className: 'kode-integration-row kode-bot-plugin-row' },
                      h('div', { className: 'kode-bot-row-copy' },
                        h('strong', null,
                          entry.name,
                          entry.version && h(SettingsTag, { tone: 'version' }, /^v/i.test(entry.version) ? entry.version : `v${entry.version}`),
                          h(SettingsTag, { tone: 'info' }, '仅限指定伙伴')),
                        h('span', { className: 'kode-config-note' },
                          [
                            entry.skills.length ? `${entry.skills.length} Skills` : '',
                            entry.agents.length ? `${entry.agents.length} Subagents` : '',
                            entry.mcp.length ? `${entry.mcp.length} MCP` : '',
                            others.length ? `同时装于：${others.join('、')}` : '仅本伙伴独享',
                          ].filter(Boolean).join(' · ')),
                        h('div', { className: 'kode-bot-plugin-inherit-row' },
                          h('span', { className: 'kode-config-note' },
                            entry.inheritToChildren ? '子会话 / 定时 Watch 继承：已开启' : '子会话 / 定时 Watch 继承：默认不继承'),
                          renderSwitch(
                            entry.inheritToChildren,
                            `${entry.name} 子会话与定时 Watch 继承`,
                            Boolean(busyKey) || !botScopedPlugins,
                            () => toggleInherit(entry),
                          )),
                        confirmingLast && (typeof KodeInlineConfirm === 'function'
                          ? h(KodeInlineConfirm, {
                            compact: true,
                            danger: true,
                            busy: Boolean(busyKey),
                            role: 'alert',
                            className: 'kode-hub-inline-confirm',
                            label: `「${bot.name}」是最后一个伙伴，移出后将停用「${entry.name}」，确认？`,
                            confirmText: '确认停用',
                            onCancel: () => setConfirmLastId(''),
                            onConfirm: () => confirmDisableLast(entry),
                          })
                          : h('div', { className: 'kode-inline-confirm kode-hub-inline-confirm', role: 'alert' },
                            h('span', null, `「${bot.name}」是最后一个伙伴，移出后将停用「${entry.name}」，确认？`),
                            h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busyKey), onClick: () => setConfirmLastId('') }, '取消'),
                            h(Button, { type: 'button', size: 'sm', variant: 'primary', className: 'kode-delete', disabled: Boolean(busyKey), onClick: () => confirmDisableLast(entry) }, '确认停用'))),
                        conflicts.length > 0 && typeof CapabilityConflictBanner === 'function' && h(CapabilityConflictBanner, {
                          conflicts,
                          bots: [bot],
                          busy: Boolean(busyKey),
                          onResolve: conflict => handleResolveConflict(entry, conflict),
                        })),
                      h('div', { className: 'kode-bot-plugin-actions' },
                        typeof SourcePreview === 'function' && h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setDetailTarget({ sourceId: entry.source.id, packagePath: entry.pkg?.path ?? entry.packageKey }) }, '详情'),
                        renderSwitch(
                          true,
                          `从 ${bot.name} 移出 ${entry.name}`,
                          Boolean(busyKey) || !botScopedPlugins,
                          () => removeFromThisBot(entry),
                        )))
                  }),
                  ...eff.global.map(entry =>
                    h('div', { key: entry.capId, className: 'kode-integration-row kode-bot-plugin-row' },
                      h('div', { className: 'kode-bot-row-copy' },
                        h('strong', null,
                          entry.name,
                          entry.version && h(SettingsTag, { tone: 'version' }, /^v/i.test(entry.version) ? entry.version : `v${entry.version}`),
                          h(SettingsTag, { tone: 'success' }, '全局继承')),
                        h('span', { className: 'kode-config-note' },
                          `${entry.skills.length} Skills · 全局生效（普通工作区与全部伙伴共享）；如需对「${bot.name}」单独控制，请前往插件中心切为「仅指定伙伴」。`)),
                      typeof openHubPage === 'function' && h(Button, {
                        type: 'button',
                        size: 'sm',
                        variant: 'outline',
                        onClick: () => openHubPage({ tab: 'installed', botId: 'global', focusPlugin: entry.name }),
                      }, '去中心调整 ↗')))))),

      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('div', { className: 'kode-settings-group-head-main' },
            h('h3', { className: 'kode-settings-group-title' }, '单体技能（SkillHub & 本机）'),
            h('p', { className: 'kode-config-note kode-settings-group-note' }, '与插件包内含技能自动查重；若已被上方插件覆盖将自动提示防重装。')),
          typeof openHubPage === 'function' && h('div', { className: 'kode-settings-group-head-action' },
            h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => openHubPage({ tab: 'skillhub', botId: bot.id }) }, '前往 SkillHub 挑技能 ↗'))),
        h('div', { className: 'kode-settings-card kode-settings-card-padded' },
          h(BotSkillsPanel, { bot, providedByPlugin: eff.providedSkillSlugs }))),

      typeof Modal === 'function' && typeof SourcePreview === 'function' && h(Modal, {
        open: Boolean(detailSource),
        title: detailPkg?.displayName || detailPkg?.name || detailSource?.id || '插件详情',
        description: detailSource
          ? [
              detailSource.kind === 'git' ? kodeT('Git 仓库') : kodeT('本地目录'),
              kodeT('来源 {name}', { name: detailSource.id }),
              bot.name,
            ].filter(Boolean).join(' · ')
          : undefined,
        className: 'kode-source-dialog',
        closeLabel: '关闭',
        onClose: () => setDetailTarget(null),
        footer: detailSource && h('div', { className: 'kode-hub-dialog-footer' },
          typeof openHubPage === 'function' && h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'outline',
            onClick: () => { setDetailTarget(null); openHubPage({ tab: 'installed', botId: bot.id }) },
          }, '在插件与技能中心管理 →'),
          h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => setDetailTarget(null) }, '完成')),
      },
        detailSource && h(SourcePreview, {
          source: detailSource,
          packagePath: detailTarget?.packagePath ?? null,
          onPackageChange: path => setDetailTarget(prev => prev ? { ...prev, packagePath: path } : null),
          host: 'local',
          busy: Boolean(busyKey),
          packageToggle: Boolean(hubData?.capabilities?.packageToggle),
          botScopedPlugins,
          bots,
          botAgents: agents,
          onUpdateService: updateService,
          onTogglePackage: (source, pkg, enabled) => void toggleDetailPackage(source, pkg, enabled),
          onChangePackageScope: (source, pkg, patch) => {
            const key = typeof sourcePackageKey === 'function' ? sourcePackageKey(pkg, Boolean(hubData?.capabilities?.packageToggle)) : (pkg?.key ?? pkg?.path)
            const capId = `${source.id}:${key ?? pkg?.path ?? pkg?.name ?? source.id}`
            void applyPluginPatch({ source, pkg, capId }, patch, capId)
          },
        })))
  }
  // Single unified partner settings page (Proposal A): lives inside the conversation's 设置 tab.
  function BotSettingsPage({ bot, data, initialTab = 'identity', requestSeq = 0, ui, onClose, onDeleted, slots, renderFactorySlot }) {
    const subjectAdapter = bot.kind === 'pa' ? PaSettingsPane : null
    const settingsTabs = subjectAdapter ? [['board', kodeT('伙伴看板')], ...BOT_SETTINGS_TABS.filter(([id]) => id !== 'channels')] : BOT_SETTINGS_TABS
    const requestedTab = subjectAdapter && initialTab === 'board' ? 'board' : normalizeBotSettingsTab(initialTab)
    const [tab, setTab] = useState(requestedTab)
    const tabRefs = useRef({})
    const [draft, setDraft] = useState(() => ({ ...bot })), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [confirmDelete, setConfirmDelete] = useState(false)
    const errorScope = useRef(0)
    const clearError = () => { errorScope.current += 1; setError('') }
    const selectTab = id => { setTab(id); clearError(); setNotice(''); setConfirmDelete(false) }
    const handleTabKeyDown = event => {
      if (!settingsTabs.length) return
      const focusedId = event.target?.getAttribute?.('data-tab-id')
      const currentIdx = Math.max(0, settingsTabs.findIndex(([id]) => id === (focusedId || tab)))
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % settingsTabs.length
      else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + settingsTabs.length) % settingsTabs.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = settingsTabs.length - 1
      if (nextIdx < 0) return
      event.preventDefault?.()
      const nextId = settingsTabs[nextIdx][0]
      selectTab(nextId)
      tabRefs.current?.[nextId]?.focus?.()
    }
    const closeSettings = () => { clearError(); onClose?.() }
    useEffect(() => { setDraft({ ...bot }); setConfirmDelete(false) }, [bot.id])
    useEffect(() => { selectTab(requestedTab) }, [bot.id, requestedTab, requestSeq])
    const editable = !subjectAdapter && ['identity', 'appearance', 'runtime', 'delegation', 'memory'].includes(tab)
    const workspaceBaseline = useRef(bot.workspaces)
    const workspaceKey = JSON.stringify(bot.workspaces ?? [])
    useEffect(() => {
      const previous = new Set(workspaceBaseline.current ?? [])
      const latest = bot.workspaces ?? []
      workspaceBaseline.current = latest
      setDraft(current => {
        const selected = new Set(current.workspaces ?? [])
        const kept = latest.filter(path => !previous.has(path) || selected.has(path))
        const added = [...selected].filter(path => !previous.has(path))
        return { ...current, workspaces: sortedBotWorkspaces([...kept, ...added]) }
      })
    }, [workspaceKey])
    const avatarBaseline = useRef(bot.avatar ?? null)
    useEffect(() => {
      const previous = avatarBaseline.current
      const latest = bot.avatar ?? null
      avatarBaseline.current = latest
      if (previous === latest) return
      setDraft(current => ((current.avatar ?? null) === previous ? { ...current, avatar: latest } : current))
    }, [bot.avatar])
    const openTasks = (useWatches().data?.tasks ?? []).filter(task => task.bot === bot.id && task.kind === 'task' && !task.closed).length
    const activeConnectors = (bot.connectors ?? []).filter(row => row.enabled !== false).length
    const hubSnap = typeof useHubData === 'function' ? useHubData('local', { load: tab === 'skills' }) : { data: null }
    const botPluginCount = typeof botEffectivePlugins === 'function' ? botEffectivePlugins(hubSnap?.data, bot.id).all.length : 0
    const botCapabilityCount = botPluginCount + (bot.skills?.length ?? 0)
    const memo = typeof useMemo === 'function' ? useMemo : (fn => fn())
    const inferred = memo(() => (
      draft.auto_workspace_binding === false
        ? []
        : (bot.inferred_workspaces ?? []).filter(row =>
          !draft.dismissed_workspaces?.includes(row.path) && !draft.workspaces?.includes(row.path) && draft.default_cwd !== row.path)
    ), [draft.auto_workspace_binding, bot.inferred_workspaces, draft.dismissed_workspaces, draft.workspaces, draft.default_cwd])
    const inferredScope = inferred.length === 1 && !draft.default_cwd && !draft.workspaces?.length
      && !draft.memory?.defaultScope ? inferred[0].project_scope : null
    const dirty = memo(() => (
      (draft.auto_workspace_binding !== false) !== (bot.auto_workspace_binding !== false)
      || JSON.stringify(draft.dismissed_workspaces ?? []) !== JSON.stringify(bot.dismissed_workspaces ?? [])
      || JSON.stringify(sortedBotWorkspaces(draft.workspaces)) !== JSON.stringify(sortedBotWorkspaces(bot.workspaces))
      || (typeof botDelegationKey === 'function' ? botDelegationKey(draft.delegation) !== botDelegationKey(bot.delegation) : JSON.stringify(draft.delegation ?? null) !== JSON.stringify(bot.delegation ?? null))
      || (typeof botMemoryKey === 'function' ? botMemoryKey(draft.memory) !== botMemoryKey(bot.memory) : JSON.stringify(draft.memory ?? null) !== JSON.stringify(bot.memory ?? null))
      || ['name', 'tagline', 'avatar', 'banner', 'persona', 'tone', 'tone_note', 'backend_key', 'model', 'permission_ceiling', 'outbound'].some(key => (draft[key] ?? null) !== (bot[key] ?? null))
    ), [draft, bot])
    const run = async (body, close = false) => {
      setBusy(true); setError('')
      const scope = errorScope.current
      try { const value = await botsCall(body); if (Array.isArray(value.bots)) publishBots({ data: value, error: '' }); if (close) closeSettings(); return value }
      catch (failure) { if (scope === errorScope.current) setError(failure.message) } finally { setBusy(false) }
    }
    const mismatches = MAIN_MISMATCHES.filter(([key]) => bot[key])
    const needsAgentSync = mismatches.length > 0
    const previousSessions = (bot.sessions ?? []).filter(row => row.id !== bot.main_session_id && row.kind !== 'watch' && !row.id.startsWith('kode:runtime:'))
    const normalizeBotPath = value => (typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '')
    const ownWorkspace = bot.home ?? (data.root ? `${data.root}/${bot.id}` : '')
    const shortWorkspacePath = path => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
    const hasLegacyDefaultCwd = Boolean(
      bot.default_cwd
      && normalizeBotPath(bot.default_cwd)
      && normalizeBotPath(bot.default_cwd) !== normalizeBotPath(ownWorkspace),
    )
    const save = async () => {
      const next = await run({ action: 'upsert', bot: { ...storedBotFields(draft), skills: bot.skills ?? [] } })
      const savedBot = next?.bots?.find?.(row => row.id === bot.id)
      if (savedBot) setDraft({ ...savedBot })
      if (next && bot.main_session_id) await directory(bot.main_session_id, 'local').load(true)
      if (next) setNotice('已保存伙伴设置。')
    }
    const syncMain = async () => {
      const next = await run({ action: 'sync_main', id: bot.id, session_id: bot.main_session_id ?? undefined })
      if (next) { setNotice('已把最新配置同步到主对话。'); if (bot.main_session_id) await directory(bot.main_session_id, 'local').load(true) }
    }
    const reopenFresh = async () => {
      const result = await run({ action: 'greet', id: bot.id, fresh: true, force: true, idempotency_key: `bot-greet-fresh-${bot.id}-${Date.now()}`, ...(ownWorkspace ? { workspace: ownWorkspace } : {}) })
      if (result?.sessionId) { if (typeof bindBotMainSession === 'function') bindBotMainSession(bot.id, result.sessionId); void refreshBots(); await ui?.()?.openSession(result.sessionId) }
    }
    const set = patch => setDraft(previous => ({ ...previous, ...patch }))
    const localeRev = typeof useKodeLocale === 'function'
      ? useKodeLocale()
      : (typeof kodeLocaleRuntime !== 'undefined' ? kodeLocaleRuntime?.getSnapshot?.()?.active : 0)
    const agents = memo(() => {
      const list = data.agents.map(agent => ({ value: agent.backend_key, label: agent.name }))
      if (draft.backend_key && !list.some(agent => agent.value === draft.backend_key)) {
        list.push({ value: draft.backend_key, label: kodeT('{name}（此电脑不可用）', { name: draft.backend_key }) })
      }
      return list
    }, [data.agents, draft.backend_key, localeRev])
    const appearanceDraft = { ...draft, agent_type: data.agents.find(agent => agent.backend_key === draft.backend_key)?.type ?? draft.agent_type }
    const agentLabel = data.agents.find(agent => agent.backend_key === draft.backend_key)?.name ?? bot.agent ?? draft.backend_key
    const body = subjectAdapter ? h(subjectAdapter, { tab, bot, data }) : tab === 'identity' ? h(React.Fragment, null,
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('h3', { className: 'kode-settings-group-title' }, '基本身份')),
        h('div', { className: 'kode-settings-card' },
          h('div', { className: 'kode-integration-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '名字', h(BotWorkbenchTag, { tone: 'kind' }, '必填')),
              h('span', { className: 'kode-config-note' }, '在侧栏伙伴分组、对话消息头以及 @ 提及时显示的名称。')),
            h('div', { className: 'kode-settings-row-control kode-bot-row-control' },
              h('input', { className: 'kode-bot-input', type: 'text', maxLength: 80, required: true, 'aria-label': '名字', value: draft.name ?? '', disabled: busy, onChange: event => set({ name: event.target.value }) }))),
          h('div', { className: 'kode-integration-row' },
            h('span', { className: 'kode-bot-row-copy' },
              h('strong', null, '一句话定位'),
              h('span', { className: 'kode-config-note' }, '显示在侧栏伙伴副标题与悬浮资料卡顶部，概括核心分工。')),
            h('div', { className: 'kode-settings-row-control kode-bot-row-control is-wide' },
              h('input', { className: 'kode-bot-input', type: 'text', maxLength: 120, 'aria-label': '一句话定位', value: draft.tagline ?? '', disabled: busy, placeholder: '例如：逐条审 PR，指出风险', onChange: event => set({ tagline: event.target.value }) }))))),
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('h3', { className: 'kode-settings-group-title' }, '语气风格（告别“人机味”）')),
        h('p', { className: 'kode-config-note' }, '决定伙伴日常汇报与对话的表达习惯，不影响其技术判断与工具权限。'),
        h('div', { className: 'kode-settings-card kode-settings-card-padded' },
          h(BotTonePicker, { tone: draft.tone ?? 'colleague', toneNote: draft.tone_note ?? '', presets: data.tone_presets, disabled: busy, onChange: next => set(next) }))),
      h('div', { className: 'kode-settings-group' },
        h('div', { className: 'kode-settings-group-head' },
          h('h3', { className: 'kode-settings-group-title' }, '角色职责说明')),
        h('p', { className: 'kode-config-note' }, '定义伙伴负责什么、按什么标准做事、何时向你请示；摘要会展示在资料卡「关于」区域。'),
        h('div', { className: 'kode-settings-card kode-settings-card-padded' },
          h(typeof KodeTextarea === 'function' ? KodeTextarea : 'textarea', { className: 'kode-bot-textarea', rows: 7, 'aria-label': '角色说明', value: draft.persona ?? '', disabled: busy, placeholder: '这个伙伴负责什么、按什么标准做事、什么时候问你', onChange: event => set({ persona: event.target.value }) }),
          h('div', { className: 'kode-bot-textarea-foot' },
            h('span', { className: 'kode-config-note' }, '修改保存后将自动写入伙伴人设提示词'),
            h('span', { className: 'kode-config-note' }, `${(draft.persona ?? '').length} / 16000`)))))
      : tab === 'appearance' ? h(React.Fragment, null,
        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title' }, '头像与对话背景'),
            h(BotWorkbenchTag, { tone: 'success' }, '点选立即切换')),
          h('p', { className: 'kode-config-note' }, '点一个头像就立即切换伙伴头像与配套对话背景；对话背景的关闭 / 静态 / 动态三态对所有会话共用。'),
          h('div', { className: 'kode-settings-card kode-settings-card-padded' },
            h(BotAppearanceInline, {
              bot,
              draft: appearanceDraft,
              busy,
              onChange: async next => {
                const prevAvatar = draft.avatar ?? null
                set(next)
                setBusy(true); setError('')
                const scope = errorScope.current
                try {
                  const value = await botsCall({ action: 'upsert', bot: { ...storedBotFields({ ...draft, ...next }), skills: bot.skills ?? [] } })
                  if (Array.isArray(value?.bots)) publishBots({ data: value, error: '' })
                  if (bot.main_session_id && typeof directory === 'function') void directory(bot.main_session_id, 'local').load(true)
                  return value
                } catch (failure) {
                  setDraft(current => ((current.avatar ?? null) === (next.avatar ?? null) ? { ...current, avatar: prevAvatar } : current))
                  if (scope === errorScope.current) setError(failure.message)
                  throw failure
                } finally {
                  setBusy(false)
                }
              },
            }))),
        h(BotBannerCard, { draft, busy, onChange: next => set({ banner: next.banner }) }))
      : tab === 'runtime' ? h(React.Fragment, null,
        mismatches.length > 0 && (typeof KodeBanner === 'function'
          ? h(KodeBanner, {
            tone: 'warning',
            className: 'kode-bot-sync-notice',
            title: '主对话还没跟上这些设置',
            list: mismatches.map(([, label]) => label),
            description: !bot.main_session_id ? '这个伙伴还没有主对话，开始一次对话即可。' : undefined,
            action: bot.main_session_id
              ? h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void syncMain() }, '一键同步到主对话')
              : undefined,
          })
          : h('div', { className: 'kode-bot-sync-notice', role: 'status' },
            h('strong', null, '主对话还没跟上这些设置'),
            h('ul', null, ...mismatches.map(([key, label]) => h('li', { key }, label))),
            bot.main_session_id
              ? h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void syncMain() }, '一键同步到主对话')
              : h('span', { className: 'kode-secondary' }, '这个伙伴还没有主对话，开始一次对话即可。'))),
        hasLegacyDefaultCwd && (typeof KodeBanner === 'function'
          ? h(KodeBanner, {
            tone: 'info',
            className: 'kode-bot-sync-notice kode-bot-home-migration-notice',
            title: '旧主对话仍在原项目目录',
            description: kodeT('该伙伴历史上绑定了项目目录（{cwd}），现有主对话仍留在原目录不受影响。如需切换到伙伴专属空间（{home}）以自动加载 AGENTS.md / CLAUDE.md 与伙伴技能，可随时新建主对话。', {
              cwd: shortWorkspacePath(bot.default_cwd),
              home: ownWorkspace ? shortWorkspacePath(ownWorkspace) : kodeT('伙伴专属空间'),
            }),
            action: h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void reopenFresh() }, '在伙伴专属空间新建主对话'),
          })
          : h('div', { className: 'kode-bot-sync-notice kode-bot-home-migration-notice', role: 'status' },
            h('strong', null, '旧主对话仍在原项目目录'),
            h('span', { className: 'kode-secondary' },
              kodeT('该伙伴历史上绑定了项目目录（{cwd}），现有主对话仍留在原目录不受影响。如需切换到伙伴专属空间（{home}）以自动加载 AGENTS.md / CLAUDE.md 与伙伴技能，可随时新建主对话。', {
                cwd: shortWorkspacePath(bot.default_cwd),
                home: ownWorkspace ? shortWorkspacePath(ownWorkspace) : kodeT('伙伴专属空间'),
              })),
            h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void reopenFresh() }, '在伙伴专属空间新建主对话'))),
        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title' }, '执行引擎与权限')),
          h('div', { className: 'kode-settings-card' },
            h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '运行 Agent'),
                h('span', { className: 'kode-config-note' }, '驱动该伙伴主对话、子任务与定时关注的底层 CLI / Harness。')),
              h('div', { className: 'kode-settings-row-control' },
                h(SelectField, { label: 'Agent', showLabel: false, value: draft.backend_key, options: agents, disabled: busy, onChange: value => set({ backend_key: value, model: null }) }))),
            h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '默认模型'),
                h('span', { className: 'kode-config-note' }, '留空则跟随所选 Agent 的全局默认模型配置。')),
              h('div', { className: 'kode-settings-row-control' },
                h(BotModelPicker, { showLabel: false, profileId: data.agents.find(agent => agent.backend_key === draft.backend_key)?.profile_id, model: draft.model, disabled: busy, onChange: value => set({ model: value || null }) }))),
            h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '权限上限'),
                h('span', { className: 'kode-config-note' }, '约束该伙伴在所有会话及后台关注任务中可申请的最高权限。')),
              h('div', { className: 'kode-settings-row-control' },
                h(SelectField, { label: '权限上限', showLabel: false, value: draft.permission_ceiling, options: BOT_CEILINGS, disabled: busy, onChange: value => set({ permission_ceiling: value }) }))))),
        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title' }, '工作区与代码库范围')),
          h('div', { className: 'kode-settings-card' },
            h('div', { className: 'kode-integration-row kode-bot-default-workspace kode-bot-home-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '伙伴专属空间'),
                h('span', { className: 'kode-config-note' }, '主对话统一运行在此专属空间，已自动维护 AGENTS.md / CLAUDE.md(@AGENTS.md) 与伙伴技能链接；具体项目开发会派发子会话进入关联项目。')),
              h('div', { className: 'kode-settings-row-control kode-bot-default-workspace-control kode-bot-home-path' },
                h(BotWorkbenchTag, { tone: 'kind', mono: true, title: ownWorkspace || undefined }, ownWorkspace ? shortWorkspacePath(ownWorkspace) : '—'))),
            h('div', { className: 'kode-integration-row kode-bot-row-block' },
              h('p', { className: 'kode-config-note kode-bot-workspaces-scope-note' }, '关联项目范围：用于记忆召回、关注任务（watch）/ 连接器（connector）与派发子会话的默认目标，不会作为主会话的工作目录（cwd）。'),
              h(BotWorkspacePicker, { catalog: data.workspaces, value: draft.workspaces ?? [], missing: bot.missing_workspaces, disabled: busy, slots, renderFactorySlot, onChange: workspaces => set({ workspaces }) })),
            h('div', { className: 'kode-integration-row kode-bot-row-block' },
              h('div', { className: 'kode-bot-auto-bind-row' },
                h('span', { className: 'kode-bot-row-copy' },
                  h('strong', null, kodeT('自动关联工作区与项目记忆'))),
                typeof Switch === 'function'
                  ? h(Switch, {
                      checked: draft.auto_workspace_binding !== false,
                      label: kodeT('自动关联工作区与项目记忆'),
                      disabled: Boolean(busy),
                      onChange: checked => set({ auto_workspace_binding: Boolean(checked) }),
                    })
                  : h('button', {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': draft.auto_workspace_binding !== false,
                      'aria-label': kodeT('自动关联工作区与项目记忆'),
                      disabled: Boolean(busy),
                      onClick: () => { if (!busy) set({ auto_workspace_binding: draft.auto_workspace_binding === false }) },
                    })),
              inferred.length > 0 && h('fieldset', { className: 'kode-field', style: { borderStyle: 'dashed' }, disabled: busy },
                h('legend', null, kodeT('自动关联（来自近期会话）')),
                ...inferred.map(row => h('div', { key: row.path, className: 'kode-integration-row' },
                  h('span', { title: row.path }, row.path),
                  h(Button, { type: 'button', size: 'sm', disabled: (draft.workspaces?.length ?? 0) >= 32,
                    onClick: () => set({ workspaces: sortedBotWorkspaces([...(draft.workspaces ?? []), row.path]) }) }, kodeT('固定为工作区')),
                  h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: (draft.dismissed_workspaces?.length ?? 0) >= 32,
                    onClick: () => set({ dismissed_workspaces: [...(draft.dismissed_workspaces ?? []), row.path] }) }, kodeT('忽略自动关联')))),
                inferredScope && h('p', { className: 'kode-config-note' },
                  kodeT('已关联项目记忆「{scope}」', { scope: inferredScope.replace(/^project:/, '') })))))),

        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title' }, '对外消息发送策略')),
          h('div', { className: 'kode-settings-card' },
            h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '对外消息（企业微信等）'),
                draft.outbound === 'draft' && h('span', { className: 'kode-config-note' }, '伙伴要发出去的消息会先放进看板「待你处理」，你改好、点发送才会发出。')),
              h('div', { className: 'kode-settings-row-control' },
                h(SelectField, { label: '对外消息（企业微信等）', showLabel: false, value: draft.outbound ?? 'direct', options: BOT_OUTBOUND, disabled: busy, onChange: value => set({ outbound: value === 'direct' ? null : value }) }))))))
      : tab === 'delegation' ? h(BotDelegationTab, { bot, draft, busy, onChange: delegation => set({ delegation }) })
      : tab === 'memory' ? h(BotMemoryTab, { bot, draft, busy, onChange: memory => set({ memory }) })
      : tab === 'channels' ? h(BotConnectorsPanel, { bot, data })
      : tab === 'skills' ? h(BotCapabilitiesPanel, { bot, data, slots })
      : tab === 'routines' ? h(React.Fragment, null,
        h(BotPaCollabHistory, { bot }),
        h(BotsKanbanBoard, { data, ui, singleBot: bot }),
        h(BotWatches, { bot, workspaces: data.workspaces, ui, routines: data.routines ?? [], onOpenConnectors: () => selectTab('channels') }))
      : h(React.Fragment, null,
        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title' }, '会话与存储空间')),
          h('div', { className: 'kode-settings-card' },
            h('div', { className: 'kode-integration-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '专属记忆范围'),
                h('span', { className: 'kode-config-note' }, '该伙伴沉淀的长期偏好与约定隔离在此命名空间下。')),
              h('div', { className: 'kode-bot-row-inline' },
                h(BotWorkbenchTag, { tone: 'kind' }, kodeT('记忆范围 bot:{id}', { id: bot.id })),
                typeof openMemoryPage === 'function' && h(Button, { size: 'sm', variant: 'outline', onClick: () => openMemoryPage({ scope: `bot:${bot.id}`, tab: 'facts' }) }, '管理记忆'))),
            h('div', { className: 'kode-integration-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '伙伴空间目录'),
                h('span', { className: 'kode-config-note' }, '存放伙伴人设（AGENTS.md / CLAUDE.md）、专属技能、临时脚本与独立产物。')),
              h(BotWorkbenchTag, { tone: 'kind', mono: true, title: ownWorkspace || undefined }, bot.home ?? '—')),
            previousSessions.length > 0 && h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '切换主会话'),
                h('span', { className: 'kode-config-note' }, '将过往历史对话重新恢复为该伙伴的当前主对话。')),
              h('div', { className: 'kode-settings-row-control' },
                h(SelectField, {
                  label: '切换主会话', showLabel: false, value: '', disabled: busy,
                  options: [{ value: '', label: '选择已有会话' }, ...previousSessions.map(row => ({ value: row.id, label: row.title }))],
                  onChange: async session => {
                    if (!session) return
                    const result = await run({ action: 'restore_main', id: bot.id, session }, true)
                    if (result?.sessionId) await ui?.()?.openSession(result.sessionId)
                  },
                }))),
            h('div', { className: 'kode-integration-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, '主对话生命周期'),
                h('span', { className: 'kode-config-note' }, '重新触发伙伴开场问候，或解绑当前主对话以便下次开启全新上下文。')),
              h('div', { className: 'kode-bot-actions' },
                h(Button, {
                  size: 'sm', variant: 'outline',
                  disabled: busy || !bot.agent,
                  onClick: async () => {
                    const result = await run({ action: 'greet', id: bot.id, force: true, idempotency_key: `bot-greet-retry-${bot.id}-${Date.now()}` })
                    if (result?.sessionId) { if (typeof bindBotMainSession === 'function') bindBotMainSession(bot.id, result.sessionId); void refreshBots(); await ui?.()?.openSession(result.sessionId) }
                  },
                }, '重新打招呼'),
                bot.main_session_id && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void run({ action: 'forget', id: bot.id }) }, '下次开始新对话'))))),
        h('div', { className: 'kode-settings-group' },
          h('div', { className: 'kode-settings-group-head' },
            h('h3', { className: 'kode-settings-group-title kode-bot-danger-title' }, '危险操作')),
          h('div', { className: 'kode-settings-card kode-bot-danger-card' },
            h('div', { className: 'kode-integration-row' },
              h('span', { className: 'kode-bot-row-copy' },
                h('strong', null, `删除伙伴「${bot.name}」`),
                h('span', { className: 'kode-config-note' }, '它的会话、伙伴空间里的文件和记忆都会保留。')),
              confirmDelete
                ? (typeof KodeInlineConfirm === 'function'
                  ? h(KodeInlineConfirm, {
                    compact: true,
                    danger: true,
                    busy,
                    label: kodeT('删除「{name}」？', { name: bot.name }),
                    confirmText: busy ? '删除中…' : '确认删除',
                    onCancel: () => setConfirmDelete(false),
                    onConfirm: async () => { if (await run({ action: 'delete', id: bot.id })) { setConfirmDelete(false); onDeleted?.(); closeSettings() } },
                  })
                  : h('div', { className: 'kode-bot-actions kode-inline-confirm', role: 'group', 'aria-label': kodeT('删除「{name}」？', { name: bot.name }) },
                    h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => setConfirmDelete(false) }, '取消'),
                    h(Button, { size: 'sm', variant: 'primary', className: 'kode-delete', disabled: busy, onClick: async () => { if (await run({ action: 'delete', id: bot.id })) { setConfirmDelete(false); onDeleted?.(); closeSettings() } } }, busy ? '删除中…' : '确认删除')))
                : h(Button, { size: 'sm', variant: 'outline', className: 'kode-delete', disabled: busy, onClick: () => setConfirmDelete(true) }, '删除伙伴')))))
    const settingsLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(draft.avatar)) : null
    const topbarBanner = settingsLibrary && typeof botBannerStyle === 'function' ? botBannerStyle(settingsLibrary, draft, 'local', 960) : null
    const topbarStyle = topbarBanner?.kind === 'image'
      ? { '--kode-bot-banner-img': `url(${JSON.stringify(topbarBanner.url)})` }
      : topbarBanner?.kind === 'gradient' ? { '--kode-bot-banner-bg': topbarBanner.css } : undefined
    const liveTopbarBot = { ...bot, name: draft.name, avatar: draft.avatar, agent_type: appearanceDraft.agent_type }
    return h('div', { className: 'kode-settings-page kode-agent-settings kode-bot-settings', 'data-partner-workbench': 'b' },
      h('header', { className: `kode-bot-settings-topbar${dirty ? ' is-dirty-bar' : ''}${topbarBanner ? ` has-banner is-${topbarBanner.kind}` : ''}`, style: topbarStyle },
        h('div', { className: 'kode-bot-brand-left' },
          h('span', { className: 'kode-bot-wb-avatar' }, h(BotAvatar, { bot: liveTopbarBot, size: 36 })),
          h('div', { className: 'kode-bot-brand-meta' },
            h('div', { className: 'kode-bot-brand-title' },
              h('h2', null, draft.name?.trim() || bot.name),
              agentLabel && h(BotWorkbenchTag, { tone: 'kind' }, agentLabel),
              h(BotWorkbenchTag, { tone: 'info' }, ceilingLabel(draft.permission_ceiling))),
            h('span', { className: 'kode-bot-brand-sub' }, draft.tagline?.trim() || '伙伴设置'))),
        h('div', { className: 'kode-bot-top-actions' },
          dirty
            ? h(BotWorkbenchTag, { tone: 'warning', className: 'kode-bot-dirty-indicator', role: 'status' }, '有未保存的修改')
            : h(BotWorkbenchTag, { tone: 'success', className: 'kode-bot-saved-indicator' }, '✓ 已是最新配置'),
          needsAgentSync && !dirty
            ? h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void syncMain() }, '同步到主对话')
            : (editable || dirty) && h(React.Fragment, null,
              h(Button, { size: 'sm', variant: 'outline', disabled: busy || !dirty, onClick: () => setDraft({ ...bot }) }, '撤销修改'),
              h(Button, { size: 'sm', variant: 'primary', disabled: busy || !dirty || !draft.name?.trim() || !draft.backend_key, onClick: () => void save() }, busy ? '保存中…' : '保存更改')))),
      h('div', { className: 'kode-settings-nav-row' },
        h('nav', {
          className: 'kode-settings-nav kode-bot-settings-nav',
          role: 'tablist',
          'aria-label': '设置分类',
          'aria-orientation': 'horizontal',
          onKeyDown: handleTabKeyDown,
        },
          ...settingsTabs.map(([id, label]) => {
            const active = tab === id
            const count = id === 'skills' ? botCapabilityCount
              : id === 'routines' ? openTasks
                : id === 'channels' ? activeConnectors
                  : id === 'delegation' ? (bot.delegation?.roles?.length ?? 0) : 0
            return h('button', {
              key: id,
              ref: node => {
                if (!tabRefs.current) tabRefs.current = {}
                if (node) tabRefs.current[id] = node
                else delete tabRefs.current[id]
              },
              id: `kode-bot-tab-${id}`,
              type: 'button',
              role: 'tab',
              tabIndex: active ? 0 : -1,
              'aria-selected': active,
              'aria-controls': `kode-bot-panel-${id}`,
              'data-tab-id': id,
              onClick: () => selectTab(id),
            },
            label,
            count > 0
              ? (typeof KodeTag === 'function'
                ? h(KodeTag, { tone: 'neutral', size: 'xs', mono: true, className: 'kode-bot-nav-count' }, count)
                : h('span', { className: 'kode-bot-nav-count' }, count))
              : null)
          }))),
      h('section', {
        id: `kode-bot-panel-${tab}`,
        role: 'tabpanel',
        'aria-labelledby': `kode-bot-tab-${tab}`,
        className: 'kode-settings-section kode-bot-settings-pane',
        'aria-label': settingsTabs.find(([id]) => id === tab)?.[1] ?? '伙伴设置',
      },
        body,
        notice && (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'success', text: notice })
          : h('p', { className: 'kode-config-note', role: 'status' }, notice)),
        typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: error })
          : h(Failure, { text: error })))
  }
  /** The in-conversation 设置 view: the single unified partner settings page shared by a partner's main session and its children. */
  function BotSessionSettingsView({ sessionId, viewRequest, completeViewRequest, renderFactorySlot }) {
    const { data, error } = useBots()
    const links = useSessionTreeLinks()
    const byId = typeof selectSessionOwnershipCatalog === 'function'
      ? useSessionCatalog(catalog => selectSessionOwnershipCatalog(catalog, sessionId, links), sameSessionOwnershipCatalog)
      : useSessionCatalog()
    const lastPartnerBot = useRef(null)
    const pa = typeof usePaPartner === 'function' ? usePaPartner(sessionId, byId) : null
    const matchedBot = pa ?? (botOfSession(data, sessionId, byId, links))
    const fallbackBot = !matchedBot && pendingBotSettings?.sessionId === sessionId && pendingBotSettings?.botId
      ? (data?.bots ?? []).find(row => row.id === pendingBotSettings.botId)
      : undefined
    const resolvedBot = matchedBot ?? fallbackBot
    useEffect(() => {
      if (resolvedBot && sessionId) lastPartnerBot.current = { sessionId, bot: resolvedBot }
      else if (!sessionId || lastPartnerBot.current?.sessionId !== sessionId) lastPartnerBot.current = null
    }, [resolvedBot, sessionId])
    const stickyBot = (() => {
      if (resolvedBot) return resolvedBot
      if (!data?.partial || !sessionId || lastPartnerBot.current?.sessionId !== sessionId) return undefined
      const prev = lastPartnerBot.current.bot
      const partialRow = (data?.bots ?? []).find(row => row?.id === prev?.id)
      if (!partialRow) return prev
      return {
        ...prev,
        ...partialRow,
        main_session_id: partialRow.main_session_id ?? prev.main_session_id,
        sessions: Array.isArray(partialRow.sessions) && partialRow.sessions.length ? partialRow.sessions : prev.sessions,
      }
    })()
    const bot = stickyBot
    const [route, setRoute] = useState(() => (pendingBotSettings?.sessionId === sessionId)
      ? { tab: pendingBotSettings.tab, seq: pendingBotSettings.seq } : { tab: pa ? 'board' : 'identity', seq: 0 })
    useEffect(() => {
      const sync = () => {
        if (!pendingBotSettings || !bot?.id) return
        if (pendingBotSettings.sessionId === sessionId && pendingBotSettings.botId === bot.id) {
          const next = { tab: pendingBotSettings.tab, seq: pendingBotSettings.seq }
          if (matchedBot?.id) pendingBotSettings = null
          setRoute(prev => (prev.tab === next.tab && prev.seq === next.seq) ? prev : next)
        }
      }
      sync()
      window.addEventListener?.('kode-bot-settings-tab', sync)
      return () => window.removeEventListener?.('kode-bot-settings-tab', sync)
    }, [sessionId, matchedBot?.id, bot?.id])
    useEffect(() => {
      const requested = viewRequest?.focus?.tab
      if (!requested) return
      setRoute({ tab: normalizeBotSettingsTab(requested), seq: viewRequest.focus.seq ?? Date.now() })
      completeViewRequest?.()
    }, [viewRequest?.focus?.tab, viewRequest?.focus?.seq])
    if (!bot) return error ? h('div', { className: 'kode-settings-main kode-bot-settings-view' }, h(Failure, { text: error })) : null
    return h('div', { className: 'kode-settings-main kode-bot-settings-view' },
      h(BotSettingsPage, { key: bot.id, bot, data: data ?? { agents: [], bots: [] }, initialTab: route.tab, requestSeq: route.seq, ui: () => avatarContext?.get?.('uiWorkspace'), slots: avatarContext?.slots, renderFactorySlot }))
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
