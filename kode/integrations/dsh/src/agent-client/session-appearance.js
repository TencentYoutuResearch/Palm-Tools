  const AVATAR_RETRY_DELAYS = [400, 1000, 2500, 5000], AVATAR_FORCE_COOLDOWN_MS = 400
  let avatarSnapshot = { avatars: [], loaded: false, error: '' }, avatarPending, avatarRetryTimer, avatarRetryAttempt = 0, avatarRecoveryInstalled = false, avatarLastLoadedAt = 0
  const avatarListeners = new Set(), avatarSubscribe = fn => { avatarListeners.add(fn); return () => avatarListeners.delete(fn) }
  const avatarSnapshotOf = () => avatarSnapshot
  function clearAvatarRetry() { if (avatarRetryTimer !== undefined) { clearTimeout(avatarRetryTimer); avatarRetryTimer = undefined } }
  function scheduleAvatarRetry() {
    if (avatarSnapshot.loaded || avatarRetryTimer !== undefined || avatarRetryAttempt >= AVATAR_RETRY_DELAYS.length) return
    const delay = AVATAR_RETRY_DELAYS[avatarRetryAttempt++]
    avatarRetryTimer = setTimeout(() => { avatarRetryTimer = undefined; if (!avatarSnapshot.loaded) void loadAvatars() }, delay)
    if (typeof avatarRetryTimer?.unref === 'function') avatarRetryTimer.unref()
  }
  function installAvatarRecovery() {
    if (avatarRecoveryInstalled) return
    avatarRecoveryInstalled = true
    const retryIfUnloaded = () => {
      if ((typeof document !== 'undefined' && document.hidden) || avatarSnapshot.loaded || avatarPending) return
      clearAvatarRetry(); avatarRetryAttempt = 0; void loadAvatars()
    }
    window.addEventListener?.('focus', retryIfUnloaded)
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', retryIfUnloaded)
  }
  async function loadAvatars(force = false) {
    const opts = typeof force === 'object' && force !== null ? force : { force: Boolean(force) }
    const shouldForce = Boolean(opts.force), bypass = Boolean(opts.bypassCooldown || opts.hard)
    if (shouldForce) { clearAvatarRetry(); avatarRetryAttempt = 0 }
    if (avatarPending) {
      if (!shouldForce) return avatarPending
      const settled = await avatarPending
      if (settled?.loaded && !bypass) return settled
      if (avatarPending) return avatarPending
    }
    if (avatarSnapshot.loaded && !shouldForce) return avatarSnapshot
    if (avatarSnapshot.loaded && shouldForce && !bypass && avatarLastLoadedAt > 0 && (Date.now() - avatarLastLoadedAt) < AVATAR_FORCE_COOLDOWN_MS) return avatarSnapshot
    avatarPending = (async () => {
      try {
        const response = await fetchHost(bypass ? '/api/kode/avatars?force=1' : '/api/kode/avatars', { credentials: 'same-origin', cache: 'no-cache' }, 'local')
        if (response.status === 304 && avatarSnapshot.loaded) { clearAvatarRetry(); avatarRetryAttempt = 0; avatarLastLoadedAt = Date.now(); return avatarSnapshot }
        const value = await parseHostJson(response); if (!response.ok) throw new Error(value.error)
        clearAvatarRetry(); avatarRetryAttempt = 0; avatarLastLoadedAt = Date.now()
        avatarSnapshot = { avatars: value.avatars, loaded: true, canRename: value.canRename === true, error: '' }
      } catch (error) {
        avatarSnapshot = { ...avatarSnapshot, loaded: avatarSnapshot.loaded, error: error?.message ?? '' }
        if (!avatarSnapshot.loaded) scheduleAvatarRetry()
      }
      finally { avatarPending = undefined; for (const listener of avatarListeners) listener() }
      return avatarSnapshot
    })()
    return avatarPending
  }
  const loadAvatarLibrary = loadAvatars
  function useAvatarLibrary(enabled = true) {
    const value = useSyncExternalStore(avatarSubscribe, avatarSnapshotOf)
    useEffect(() => { if (!enabled) return; installAvatarRecovery(); if (!avatarSnapshot.loaded) void loadAvatars() }, [enabled])
    return value
  }
  function kodeInterfaceService() {
    return typeof avatarContext !== 'undefined' ? (avatarContext?.get?.('kodeInterface') ?? avatarContext?.kodeInterface) : undefined
  }
  function normalizeBackgroundMode(value) {
    if (value === 'off' || value === 'still' || value === 'motion') return value
    if (value === 'on') return 'still'
    return undefined
  }
  function legacyBackgroundDisplay() {
    try {
      return normalizeBackgroundMode(localStorage.getItem('kode.avatar-background'))
    } catch {}
    return undefined
  }
  function backgroundDisplay() {
    const shared = normalizeBackgroundMode(kodeInterfaceService()?.getSnapshot?.()?.avatarBackground)
    if (shared) return shared
    return legacyBackgroundDisplay() ?? 'still'
  }
  function setBackgroundDisplay(value) {
    const next = normalizeBackgroundMode(value) ?? 'still'
    try { localStorage.setItem('kode.avatar-background', next) } catch {}
    const service = kodeInterfaceService()
    try { service?.update?.({ avatarBackground: next }) } catch {}
    try { window.dispatchEvent?.(new Event('kode-avatar-background')) } catch {}
    return next
  }
  function useBackgroundPreference() {
    const service = kodeInterfaceService()
    const subscribe = useCallback(listener => {
      const unsubscribe = service?.subscribe?.(listener)
      const onStorage = event => {
        if (!event || event.key === null || event.key === 'kode.avatar-background' || event.key === 'kode.interface.v1') listener()
      }
      window.addEventListener?.('kode-avatar-background', listener)
      window.addEventListener?.('storage', onStorage)
      return () => {
        unsubscribe?.()
        window.removeEventListener?.('kode-avatar-background', listener)
        window.removeEventListener?.('storage', onStorage)
      }
    }, [service])
    const display = useSyncExternalStore(subscribe, backgroundDisplay)
    return [display, setBackgroundDisplay]
  }
  const emptyAvatarStatuses = new Map(), emptyAvatarSnapshot = () => emptyAvatarStatuses, emptyAvatarSubscribe = () => () => {}
  function sessionEntryWorking(id, statuses, byId, directorySessions) {
    const live = statuses?.get?.(id)
    if (live?.pendingInteraction) return true
    if (live && typeof live.running === 'boolean') return live.running
    const catalogRow = byId?.[id]
    if (catalogRow?.pendingInteraction) return true
    if (typeof catalogRow?.running === 'boolean') return catalogRow.running
    const dirRow = Array.isArray(directorySessions)
      ? directorySessions.find(row => row?.id === id)
      : directorySessions?.[id]
    if (dirRow?.pendingInteraction) return true
    return dirRow?.running === true
  }
  function sessionHasWorkingDescendant(sessionId, statuses, byId, links, directorySessions) {
    if (!sessionId || !Array.isArray(links) || !links.length) return false
    const byParent = new Map()
    for (const link of links) {
      const parent = link?.parent, child = link?.child
      if (!parent || !child || parent === child || link.archived) continue
      const key = String(parent)
      if (!byParent.has(key)) byParent.set(key, [])
      byParent.get(key).push(child)
    }
    const start = String(sessionId)
    const seen = new Set([start])
    const queue = [start]
    for (const parent of queue) {
      for (const child of byParent.get(parent) ?? []) {
        const key = String(child)
        if (seen.has(key)) continue
        seen.add(key)
        if (sessionEntryWorking(child, statuses, byId, directorySessions)) return true
        queue.push(key)
      }
    }
    return false
  }
  function useAvatarStatus(sessionId, useSessionStatus) {
    const rendered = useSessionStatus?.(snapshot => snapshot.get(sessionId))
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const catalog = avatarContext?.sessions?.list
    const subscribe = listener => {
      const a = source?.subscribe?.(listener), b = catalog?.subscribe?.(listener)
      const tree = typeof sessionTreeStore === 'object' ? sessionTreeStore?.listeners : undefined
      tree?.add?.(listener)
      const dir = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      return () => { a?.(); b?.(); tree?.delete?.(listener); dir?.() }
    }
    return useSyncExternalStore(subscribe, () => {
      const statuses = source?.getSnapshot?.() ?? emptyAvatarStatuses
      const status = statuses.get(sessionId)
      const byId = catalog?.getSnapshot?.()?.byId
      const catalogRunning = byId?.[sessionId]?.running
      const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
      const dirSessions = dirSnap?.hosts?.find?.(host => host.id === dirSnap.current)?.sessions
      const dirRunning = dirSessions?.find?.(row => row?.id === sessionId)?.running
      if (rendered?.pendingInteraction ?? status?.pendingInteraction) return 'awaiting'
      const running = rendered?.running ?? catalogRunning ?? status?.running ?? dirRunning
      if (running === true) return 'running'
      const links = typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : undefined
      if (links?.length && sessionHasWorkingDescendant(sessionId, statuses, byId, links, dirSessions)) return 'delegating'
      return running === false ? 'idle' : undefined
    })
  }
  // Map component states to gallery animation buckets (Scheme B):
  // running -> running[0..4] (focused work), delegating -> running[8..12] (tea/listening standby at 360ms),
  // awaiting -> awaiting, failed/error -> error, idle -> idle (static frame 0 unless preview).
  function avatarAnimationStatus(status) {
    if (status === 'failed' || status === 'error') return 'error'
    return status
  }
  function avatarAnimationFrames(artwork, status) {
    const animations = artwork?.animations
    if (!animations) return []
    const animationStatus = avatarAnimationStatus(status)
    const idle = Array.isArray(animations.idle) ? animations.idle : []
    const running = Array.isArray(animations.running) ? animations.running : []
    const awaiting = Array.isArray(animations.awaiting) ? animations.awaiting : []
    if (animationStatus === 'delegating') {
      if (running.length >= 12) return running.slice(8, 12)
      if (running.length > 0) return running.slice(0, 4)
      return idle.slice(0, 4)
    }
    if (animationStatus === 'running') {
      if (running.length >= 4) return running.slice(0, 4)
      if (awaiting.length > 0) return awaiting
      return idle
    }
    if (animationStatus === 'error') {
      return Array.isArray(animations.error) && animations.error.length > 0 ? animations.error : idle
    }
    if (animationStatus === 'awaiting') {
      return awaiting.length > 0 ? awaiting : idle
    }
    const own = animations[animationStatus]
    return Array.isArray(own) && own.length > 0 ? own : idle
  }
  const avatarAnimationListeners = new Set()
  let avatarAnimationTimer, avatarAnimationVisibility, stopWatchingMotion
  // The ticker drives every animated avatar's frame swap, and each swap decodes
  // a new frame. Keep it off while the document is hidden: no visible target can
  // need a frame then, and each avatar already unsubscribes when it leaves the
  // viewport or the user asks for reduced motion.
  const canAnimate = () => (typeof document === 'undefined'
    ? true
    : (!document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())
      && !document.documentElement?.hasAttribute?.('data-kode-battery')))
    && !(typeof navigator !== 'undefined' && navigator.connection?.saveData)
  function watchMotion(update) {
    const events = ['blur', 'focus', 'kode-power']
    if (typeof window !== 'undefined') for (const event of events) window.addEventListener?.(event, update)
    if (typeof navigator !== 'undefined') navigator.connection?.addEventListener?.('change', update)
    return () => {
      if (typeof window !== 'undefined') for (const event of events) window.removeEventListener?.(event, update)
      if (typeof navigator !== 'undefined') navigator.connection?.removeEventListener?.('change', update)
    }
  }
  function syncAvatarAnimationTimer() {
    if (avatarAnimationListeners.size && canAnimate()) {
      avatarAnimationTimer ??= setInterval(() => { for (const tick of avatarAnimationListeners) tick() }, 180)
    } else if (avatarAnimationTimer !== undefined) {
      clearInterval(avatarAnimationTimer)
      avatarAnimationTimer = undefined
    }
  }
  function subscribeAvatarAnimation(listener) {
    avatarAnimationListeners.add(listener)
    if (!avatarAnimationVisibility) {
      avatarAnimationVisibility = syncAvatarAnimationTimer
      stopWatchingMotion = watchMotion(avatarAnimationVisibility)
      if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', avatarAnimationVisibility)
    }
    syncAvatarAnimationTimer()
    return () => {
      avatarAnimationListeners.delete(listener)
      if (!avatarAnimationListeners.size) {
        syncAvatarAnimationTimer()
        if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', avatarAnimationVisibility)
        stopWatchingMotion?.()
        avatarAnimationVisibility = undefined
        stopWatchingMotion = undefined
      }
    }
  }
  const avatarVisibility = new WeakMap()
  const avatarWildcardCallbacks = new Set()
  let avatarViewport
  function observeAvatar(element, onVisibility) {
    if (!element || typeof IntersectionObserver !== 'function') return
    avatarViewport ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry?.target) avatarVisibility.get(entry.target)?.(entry.isIntersecting)
        else for (const fn of avatarWildcardCallbacks) fn(entry.isIntersecting)
      }
    })
    avatarVisibility.set(element, onVisibility)
    avatarWildcardCallbacks.add(onVisibility)
    avatarViewport.observe(element)
    return () => {
      avatarVisibility.delete(element)
      avatarWildcardCallbacks.delete(onVisibility)
      avatarViewport?.unobserve?.(element)
      if (!avatarWildcardCallbacks.size) {
        avatarViewport?.disconnect?.()
        avatarViewport = undefined
      }
    }
  }
  function AgentAvatar({ profile, host, size = 20, status = 'idle', preview = false, compact = false }) {
    const [failedStage, setFailedStage] = useState(0), [frame, setFrame] = useState(0), [reducedMotion, setReducedMotion] = useState(false), [settledUrl, setSettledUrl] = useState(null), element = React.useRef(null)
    const [visible, setVisible] = useState(typeof IntersectionObserver !== 'function')
    useEffect(() => observeAvatar(element.current, setVisible), [])
    const library = useAvatarLibrary(Boolean(profile?.avatar?.id))
    const artwork = library.avatars.find(row => row.id === profile?.avatar?.id || row.aliases?.includes(profile?.avatar?.id))
    const animationStatus = avatarAnimationStatus(status), frames = avatarAnimationFrames(artwork, status)
    const frameKey = frames.join('|'), stepDivisor = animationStatus === 'delegating' ? 2 : 1
    const animated = (preview || animationStatus !== 'idle') && frames.length >= 2
    useEffect(() => {
      if (!animated) { setReducedMotion(false); return }
      const motion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
      if (!motion) { setReducedMotion(false); return }
      const update = () => setReducedMotion(Boolean(motion.matches))
      update()
      motion.addEventListener?.('change', update)
      return () => { motion.removeEventListener?.('change', update) }
    }, [animated])
    useEffect(() => { setFrame(0) }, [frameKey, animationStatus, preview])
    const moving = visible && animated && !reducedMotion
    useEffect(() => {
      if (!moving) return
      let ticks = 0
      return subscribeAvatarAnimation(() => { ticks += 1; if (ticks % stepDivisor !== 0) return; setFrame(value => (value + 1) % frames.length) })
    }, [frameKey, moving, stepDivisor, frames.length])
    const typeFallback = profile?.type && profile.type !== 'custom' ? `/api/kode/avatars/media?type=${encodeURIComponent(profile.type)}&state=idle` : null
    const sizeForMedia = src => (size > 80 && src && src !== typeFallback && typeof artworkMediaUrl === 'function') ? artworkMediaUrl(src, { width: Math.ceil(size * 2) }) : src
    const activeFrame = animated && !reducedMotion ? frame : 0
    const primarySource = sizeForMedia(frames[activeFrame % (frames.length || 1)] ?? profile?.avatar?.url ?? typeFallback)
    const usingTypeFallback = failedStage === 1 && Boolean(typeFallback && primarySource !== typeFallback)
    const source = failedStage >= 2 ? null : (usingTypeFallback ? typeFallback : primarySource)
    useEffect(() => setFailedStage(0), [artwork?.url, profile?.avatar?.url, profile?.avatar?.id, profile?.type])
    const resolveTransportUrl = candidate => candidate && (transport && !candidate.startsWith('data:') ? transport.path(candidate, host ?? 'local') : candidate)
    const url = resolveTransportUrl(source), isDecoded = candidate => Boolean(candidate && typeof decodedImageUrls !== 'undefined' && decodedImageUrls.has(candidate))
    useEffect(() => {
      if (visible && moving && frames.length >= 2 && typeof warmVisibleAvatar === 'function') return warmVisibleAvatar(resolveTransportUrl(sizeForMedia(frames[1])))
    }, [visible, moving, frameKey, host, size])
    useEffect(() => {
      if (!visible) return
      if (!url) { setSettledUrl(null); return }
      if (usingTypeFallback || settledUrl === null || settledUrl === url || isDecoded(url) || typeof Image !== 'function' || typeof preloadDecodedImage !== 'function') { if (settledUrl !== url && (usingTypeFallback || isDecoded(url) || typeof Image !== 'function' || typeof preloadDecodedImage !== 'function')) setSettledUrl(url); return }
      let active = true
      void preloadDecodedImage(url).then(ok => { if (!active) return; if (ok) setSettledUrl(url); else setFailedStage(stage => stage === 0 && typeFallback && primarySource !== typeFallback ? 1 : 2) })
      return () => { active = false }
    }, [visible, url, usingTypeFallback, settledUrl, typeFallback, primarySource])
    const renderedUrl = !visible
      ? ((typeof Image !== 'function' || typeof preloadDecodedImage !== 'function') && settledUrl !== null ? (url ?? settledUrl) : settledUrl)
      : !url
        ? null
        : (usingTypeFallback || settledUrl === null || settledUrl === url || isDecoded(url) || typeof Image !== 'function' || typeof preloadDecodedImage !== 'function') ? url : settledUrl
    const onImageLoad = () => { if (!renderedUrl) return; if (typeof markImageDecoded === 'function') markImageDecoded(renderedUrl); if (settledUrl !== renderedUrl) setSettledUrl(renderedUrl) }
    const onImageError = () => { setSettledUrl(null); setFailedStage(stage => stage === 0 && typeFallback && primarySource !== typeFallback ? 1 : 2) }
    const useCursorMask = (!profile?.avatar?.id || usingTypeFallback) && profile?.type === 'cursor'
    const art = source ? useCursorMask ? h('span', { className: 'kode-agent-mask', style: renderedUrl ? { maskImage: `url("${renderedUrl}")`, WebkitMaskImage: `url("${renderedUrl}")` } : {} }) : h('img', { src: renderedUrl, alt: '', loading: 'lazy', decoding: 'async', onLoad: onImageLoad, onError: onImageError }) : profile?.monogram ? h('span', { className: 'kode-agent-avatar-monogram' }, profile.monogram) : h(profile?.type === 'dsh' ? FishLogo : IconAgentPresetOutlineRegular, { size })
    // The artwork always fills exactly the avatar box. The state ring and dot are separate absolute layers outside it,
    // so switching state (or rounding the ring's stroke to device pixels) never moves or resizes the picture.
    const marked = status === 'running' || status === 'awaiting' || status === 'done' || status === 'delegating' || status === 'failed'
    const artworkKind = profile?.avatar?.id && !usingTypeFallback ? 'gallery' : profile?.monogram ? 'monogram' : 'icon'
    const large = !compact && size >= 56
    return h('span', { ref: element, className: 'kode-agent-avatar', style: { width: size, height: size, ...(compact ? {} : { '--kode-avatar-dot': `${size <= 24 ? 7 : size <= 32 ? 9 : large ? 16 : 11}px` }) }, 'data-avatar-state': status, 'data-avatar-compact': compact ? '' : undefined, 'data-avatar-size': large ? 'lg' : undefined, 'data-avatar-artwork': artworkKind, 'aria-hidden': true },
      h('span', { className: 'kode-agent-avatar-art' }, art), marked && h('span', { className: 'kode-agent-avatar-face' }), marked && h('span', { className: 'kode-agent-avatar-dot' }))
  }
  async function stageAvatarPrompt(sessionId, host, backgroundOnly, avatarId, forBot) {
    if ((host ?? transport?.current ?? 'local') !== 'local' || (transport?.current ?? 'local') !== 'local') throw new Error('请先切换到此计算机的会话；头像和背景保存在此计算机的共享素材库。')
    const sessions = avatarContext.sessions
    const sourceId = sessionId ?? Object.values(sessions.list.getSnapshot().byId).find(row => (row.retainedBy?.mainView ?? 0) > 0)?.id
    // A bot's artwork is made in the bot's own folder, with its Agent, and
    // the session is listed under the bot rather than in a project.
    const bot = forBot ?? botOfSession(botsSnapshot.data, sourceId)
    if (bot) return stageBotAvatarPrompt(bot, backgroundOnly, avatarId)
    if (!sourceId || sourceId.startsWith('saved:')) throw new Error('请先打开此计算机的工作区，再创建素材生成会话。')
    const ui = avatarContext.get('uiWorkspace')
    if (!ui) throw new Error('工作区尚未就绪，请稍后重试。')
    const response = await fetchHost(`/api/kode/avatars/generation-prompt${backgroundOnly ? `?mode=background&avatar=${encodeURIComponent(avatarId)}` : ''}`, { credentials: 'same-origin', cache: 'no-store' }, 'local')
    const value = await parseHostJson(response); if (!response.ok) throw new Error(value.error ?? '无法读取头像生成提示词。')
    const sourceData = directory(sourceId).getSnapshot().data ?? await call(undefined, sourceId, false, 'local', true)
    const profile = sourceData.currentProfile ?? sourceData.profiles?.find(row => row.id === sourceData.selectedProfileId)
    if (!profile) throw new Error('请先为工作区选择一个可用的 Agent。')
    const previous = sessions.list.getSnapshot().byId[sourceId]
    const workspace = avatarContext.get('workspaces')?.list.getSnapshot().items.find(row => row.sessionIds.includes(sourceId))
    if ((transport?.current ?? 'local') !== 'local') throw new Error('执行主机已切换，请返回此计算机后重试。')
    const id = await sessions.create({ ...(workspace ? { workspaceId: workspace.workspaceId } : previous?.cwd ? { cwd: previous.cwd } : {}), agentPreset: 'kode-native' })
    if ((transport?.current ?? 'local') !== 'local') throw new Error('执行主机已切换，新建素材会话已保留在此计算机。')
    await call({ action: 'select', sessionId: id, profileId: profile.id, model: sourceData.selection?.model, reasoningEffort: sourceData.selection?.reasoningEffort }, id, false, 'local')
    await projectCall({ action: 'host-operation', id: 'local', operation: 'rename-session', args: { sessionId: id, title: backgroundOnly ? '生成头像背景' : '生成头像与背景' } })
    await ui.openSession(id)
    await new Promise(resolve => requestAnimationFrame(resolve))
    const binding = sessions.binding(id), input = binding?.ctx.get('conversation')?.input
    if (!input) throw new Error('素材会话已创建，输入框尚未就绪，请稍后重试。')
    const result = input.requestDraftInitialization(binding, { prompt: value.prompt, clearPreviousDraft: false })
    if (result !== 'applied') throw new Error('素材会话已创建，但暂时无法填入提示词，请稍后重试。')
    await refreshWorkspaceDirectory()
    input.for(binding.ctx).focus()
  }
  async function stageBotAvatarPrompt(bot, backgroundOnly, avatarId) {
    if (!bot.agent_id) throw new Error(`伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用`)
    const sessions = avatarContext.sessions, ui = avatarContext.get('uiWorkspace')
    if (!ui) throw new Error('工作区尚未就绪，请稍后重试。')
    const qs = new URLSearchParams()
    if (backgroundOnly) { qs.set('mode', 'background'); if (avatarId) qs.set('avatar', avatarId) }
    if (bot.name) qs.set('bot_name', bot.name)
    if (bot.persona) qs.set('bot_persona', bot.persona.slice(0, 240))
    const query = qs.toString() ? `?${qs.toString()}` : ''
    const response = await fetchHost(`/api/kode/avatars/generation-prompt${query}`, { credentials: 'same-origin', cache: 'no-store' }, 'local')
    const value = await parseHostJson(response); if (!response.ok) throw new Error(value.error ?? '无法读取头像生成提示词。')
    const home = await botsCall({ action: 'home', id: bot.id })
    await refreshWorkspaceDirectory()
    const id = await sessions.create({ ...(home.workspace_id ? { workspaceId: home.workspace_id } : { cwd: home.path }), agentPreset: 'kode-native' })
    await call({ action: 'select', sessionId: id, profileId: bot.agent_id, ...(bot.model ? { model: bot.model } : {}) }, id, false, 'local')
    await projectCall({ action: 'host-operation', id: 'local', operation: 'rename-session', args: { sessionId: id, title: `${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'}` } })
    await ui.openSession(id)
    await new Promise(resolve => requestAnimationFrame(resolve))
    const binding = sessions.binding(id), input = binding?.ctx.get('conversation')?.input
    if (!input) throw new Error('素材会话已创建，输入框尚未就绪，请稍后重试。')
    const result = input.requestDraftInitialization(binding, { prompt: value.prompt, clearPreviousDraft: false })
    if (result !== 'applied') throw new Error('素材会话已创建，但暂时无法填入提示词，请稍后重试。')
    await refreshWorkspaceDirectory()
    void refreshBots()
    input.for(binding.ctx).focus()
  }
  const ARTWORK_WIDTH_BUCKETS = [80, 160, 320, 480, 640, 960, 1280]
  function snapArtworkWidth(width) {
    const parsed = Number(width)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    const clamped = Math.min(Math.max(Math.round(parsed), 32), 1920)
    for (const bucket of ARTWORK_WIDTH_BUCKETS) if (clamped <= bucket) return bucket
    return ARTWORK_WIDTH_BUCKETS[ARTWORK_WIDTH_BUCKETS.length - 1]
  }
  function artworkMediaUrl(url, options) {
    if (!url || typeof url !== 'string' || !options) return url
    if (url.startsWith('data:') || url.startsWith('blob:')) return url
    const spec = typeof options === 'number' ? { width: options } : options
    if (!spec || (!spec.orig && !(Number(spec.width) > 0))) return url
    const isMedia = url.includes('/api/kode/avatars/media?')
    const isBackground = url.includes('/api/kode/avatars/background?')
    if (!isMedia && !isBackground) return url
    try {
      const parsed = new URL(url, 'http://kode.local')
      if (isMedia && !parsed.searchParams.has('avatar')) return url
      if (isBackground && parsed.searchParams.get('variant') === 'video') return url
      if (spec.orig) {
        parsed.searchParams.delete('w')
        parsed.searchParams.set('orig', '1')
      } else {
        const snapped = snapArtworkWidth(spec.width)
        if (!snapped) return url
        const serverDefault = isMedia ? 160 : parsed.searchParams.get('variant') === 'banner' ? 480 : 640
        if (!spec.explicit && snapped === serverDefault && !parsed.searchParams.has('w')) return url
        parsed.searchParams.delete('orig')
        parsed.searchParams.set('w', String(snapped))
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    } catch {
      return url
    }
  }
  const MAX_IMAGE_DECODE_CONCURRENCY = 3
  const MAX_DECODED_IMAGE_CACHE = 512
  const decodedImageUrls = new Set()
  const pendingImageDecodes = new Map()
  const imageDecodeWaitQueue = []
  let activeImageDecodes = 0
  function markImageDecoded(url) {
    if (!url) return
    if (decodedImageUrls.has(url)) {
      decodedImageUrls.delete(url)
      decodedImageUrls.add(url)
      return
    }
    if (decodedImageUrls.size >= MAX_DECODED_IMAGE_CACHE) {
      const oldest = decodedImageUrls.values().next().value
      if (oldest !== undefined) decodedImageUrls.delete(oldest)
    }
    decodedImageUrls.add(url)
  }
  function pumpImageDecodeQueue() {
    while (activeImageDecodes < MAX_IMAGE_DECODE_CONCURRENCY && imageDecodeWaitQueue.length) {
      const next = imageDecodeWaitQueue.shift()
      if (!next) continue
      activeImageDecodes += 1
      next()
    }
  }
  function preloadDecodedImage(url) {
    if (!url || typeof url !== 'string') return Promise.resolve(false)
    if (decodedImageUrls.has(url)) return Promise.resolve(true)
    if (typeof Image !== 'function') return Promise.resolve(true)
    const existing = pendingImageDecodes.get(url)
    if (existing) return existing
    const promise = new Promise(resolve => {
      const execute = () => {
        let settled = false
        const finish = ok => {
          if (settled) return
          settled = true
          if (ok) markImageDecoded(url)
          pendingImageDecodes.delete(url)
          activeImageDecodes = Math.max(0, activeImageDecodes - 1)
          pumpImageDecodeQueue()
          resolve(ok)
        }
        try {
          const img = new Image()
          img.decoding = 'async'
          img.onload = () => {
            if (typeof img.decode === 'function') {
              void img.decode().then(() => finish(true), () => finish(true))
            } else {
              finish(true)
            }
          }
          img.onerror = () => finish(false)
          img.src = url
          if (img.complete && img.naturalWidth > 0) finish(true)
        } catch {
          finish(false)
        }
      }
      imageDecodeWaitQueue.push(execute)
      pumpImageDecodeQueue()
    })
    pendingImageDecodes.set(url, promise)
    return promise
  }
  // Frame one belongs to the visible <img>. Speculate just one frame ahead
  // for six visible avatars total, not six frames for every mounted row.
  let warmAvatarSlots = 0
  function warmVisibleAvatar(url) {
    if (!url || warmAvatarSlots >= 6 || typeof Image !== 'function') return
    warmAvatarSlots++
    preloadAnimationFrames([url], 1)
    return () => { warmAvatarSlots-- }
  }
  function preloadAnimationFrames(urls, limit = 6) {
    if (!Array.isArray(urls) || !urls.length || typeof Image !== 'function') return []
    const slice = urls.slice(0, Math.max(1, limit))
    return slice.map(url => preloadDecodedImage(url))
  }
  function imageDecodeQueueStats() {
    return {
      active: activeImageDecodes,
      queued: imageDecodeWaitQueue.length,
      decoded: decodedImageUrls.size,
      concurrency: MAX_IMAGE_DECODE_CONCURRENCY,
    }
  }
  function BackgroundVideo({ src, poster, animate, onFailure }) {
    const ref = React.useRef(null), syncRef = React.useRef(null)
    const [ready, setReady] = useState(false)
    const [playing, setPlaying] = useState(false)
    const [playError, setPlayError] = useState('')
    useEffect(() => {
      const video = ref.current
      if (!video) return
      let active = true
      setReady(video.readyState >= 2)
      setPlaying(Boolean(animate && video.readyState >= 2 && video.paused === false && !video.ended))
      setPlayError('')
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
      let visible = true
      const update = () => {
        if (!active) return
        if (animate && visible && canAnimate() && !reduced.matches) {
          try { video.muted = true } catch {}
          try {
            const attempt = video.play?.()
            if (attempt && typeof attempt.then === 'function') {
              void attempt.then(() => {
                if (!active) return
                setPlayError('')
                if (video.readyState >= 2) setReady(true)
                if (video.paused !== true) setPlaying(true)
              }, error => {
                if (!active) return
                setPlaying(false)
                setPlayError(error?.name || error?.message || 'PlayError')
              })
            } else if (video.paused === false) {
              setPlayError('')
              if (video.readyState >= 2) setReady(true)
              setPlaying(true)
            }
          } catch (error) {
            setPlaying(false)
            setPlayError(error?.name || error?.message || 'PlayError')
          }
        } else {
          video.pause?.()
          setPlaying(false)
          setPlayError('')
        }
      }
      syncRef.current = update
      const observer = typeof IntersectionObserver === 'function' && new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting
        update()
      })
      const unwatch = watchMotion(update)
      observer && observer.observe(video)
      document.addEventListener('visibilitychange', update)
      reduced.addEventListener('change', update)
      update()
      return () => {
        active = false
        unwatch()
        if (syncRef.current === update) syncRef.current = null
        observer && observer.disconnect()
        document.removeEventListener('visibilitychange', update)
        reduced.removeEventListener('change', update)
        video.pause?.()
      }
    }, [src, animate])
    const syncPlayback = () => {
      if (ref.current?.readyState >= 2) setReady(true)
      if (typeof syncRef.current === 'function') syncRef.current()
    }
    const revealAndSync = () => {
      setReady(true)
      if (typeof syncRef.current === 'function') syncRef.current()
    }
    const handlePlaying = () => {
      setReady(true)
      setPlaying(true)
      setPlayError('')
    }
    const handlePause = () => {
      setPlaying(false)
    }
    const handleError = () => {
      const code = ref.current?.error?.code
      setReady(false)
      setPlaying(false)
      setPlayError(code ? `MediaError(${code})` : 'MediaError')
      onFailure?.()
    }
    return h('video', {
      ref,
      src,
      poster,
      muted: true,
      autoPlay: Boolean(animate),
      loop: true,
      playsInline: true,
      preload: animate || !poster ? 'auto' : 'metadata',
      'aria-hidden': true,
      'data-frame-ready': ready || undefined,
      'data-playing': playing ? 'true' : 'false',
      'data-play-error': playError || undefined,
      onLoadedMetadata: syncPlayback,
      onLoadedData: revealAndSync,
      onCanPlay: revealAndSync,
      onPlaying: handlePlaying,
      onPause: handlePause,
      onError: handleError,
    })
  }
  function localArtworkUrl(url, options) {
    const sized = options && typeof artworkMediaUrl === 'function' ? artworkMediaUrl(url, options) : url
    return sized && (transport ? transport.path(sized, 'local') : sized)
  }
  function ConversationBackground({ sessionId, sessions }) {
    const { data } = useDirectory(sessionId, sessions), library = useAvatarLibrary(), [display] = useBackgroundPreference(), directory = useWorkspaceDirectory()
    const host = directory.current ?? 'local'
    const roster = useBotsData()
    useEffect(() => {
      if (host !== 'local' || roster || typeof refreshBots !== 'function') return
      void refreshBots()
    }, [host, sessionId, Boolean(roster)])
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host) : null
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : [])
    const [root, setRoot] = useState(null)
    const [displayedBackground, setDisplayedBackground] = useState(null)
    const row = directory.hosts.find(item => item.id === host)?.sessions?.find(item => item.id === sessionId)
    const catalogById = sessions?.list?.getSnapshot?.()?.byId
    const bot = host === 'local' && typeof botOfSession === 'function' ? botOfSession(roster, sessionId, catalogById, treeLinks) : undefined
    const avatarId = resolveSessionAvatarId({
      sessionId,
      host,
      row,
      data,
      bot,
      treeLinks,
      avatarRules: avatarRules?.rules,
      avatars: library.avatars,
    })
    const artwork = display !== 'off' && avatarId ? library.avatars.find(item => item.id === avatarId || item.aliases?.includes(avatarId)) : null
    const background = localArtworkUrl(artwork?.background), video = localArtworkUrl(artwork?.backgroundVideo)
    useEffect(() => {
      if (!background) { setDisplayedBackground(null); return }
      if (typeof Image !== 'function' || !displayedBackground || displayedBackground === background) {
        setDisplayedBackground(background)
        return
      }
      if (typeof preloadDecodedImage === 'function') {
        let active = true
        void preloadDecodedImage(background).then(() => {
          if (active) setDisplayedBackground(background)
        })
        return () => { active = false }
      }
      setDisplayedBackground(background)
    }, [background])
    const activeBackground = !background ? null : (displayedBackground ?? background)
    const anchorRef = useCallback(node => setRoot(node?.closest('[data-conversation-content]') ?? null), [])
    useEffect(() => {
      if (!root || (!activeBackground && !video)) return
      root.setAttribute('data-kode-scene', '')
      const owner = root.ownerDocument
      const view = owner?.defaultView
      const applySceneImage = () => {
        if (activeBackground) root.style.setProperty('--kode-scene-image', `url(${JSON.stringify(activeBackground)})`)
      }
      // CSS background requests started during navigation can delay window load.
      if (activeBackground && view && owner.readyState !== 'complete') {
        view.addEventListener('load', applySceneImage, { once: true })
      } else {
        applySceneImage()
      }
      return () => {
        view?.removeEventListener('load', applySceneImage)
        root.style.removeProperty('--kode-scene-image')
        root.removeAttribute('data-kode-scene')
      }
    }, [root, activeBackground, video])
    const showVideo = root && video && (display === 'motion' || !activeBackground)
    return h(React.Fragment, null,
      h('span', { ref: anchorRef, hidden: true, 'aria-hidden': true }),
      showVideo && createPortal(h('div', { className: 'kode-scene-video', 'data-scene-mode': display === 'motion' ? 'motion' : 'still', 'aria-hidden': true },
        h(BackgroundVideo, { key: video, src: video, poster: activeBackground, animate: display === 'motion' })), root))
  }
  function ConversationSessionHost({ native, sessions, ...props }) {
    const hookSessionId = props.useSession?.(state => state?.sessionId ?? state?.id)
    const sessionId = props.sessionId ?? hookSessionId
    return h(React.Fragment, null,
      h(BotSettingsViewBridge, { ...props, native }),
      sessionId && h(ConversationBackground, { sessionId, sessions }))
  }
  function resolveSessionAvatarId({ sessionId, host = 'local', row, data, bot, treeLinks, avatarRules, avatars } = {}) {
    const nonEmptyId = value => (typeof value === 'string' && value.trim() ? value.trim() : null)
    const isPartnerMain = Boolean(
      host === 'local' && bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId),
    )
    if (isPartnerMain) {
      const partnerAvatarId = nonEmptyId(bot.avatar)
      if (partnerAvatarId) return partnerAvatarId
    }
    const base = data?.currentProfile
    const explicitAvatarId = nonEmptyId(row?.agent?.avatar?.id) ?? nonEmptyId(base?.avatar?.id)
    if (explicitAvatarId) return explicitAvatarId
    const botSession = host === 'local' && bot && !isPartnerMain
      ? bot.sessions?.find(item => String(item?.id) === String(sessionId))
      : undefined
    const treeLink = (treeLinks ?? []).find(item => String(item?.child) === String(sessionId) && item.parent && String(item.parent) !== String(sessionId))
    const resolvedModel = data?.selection?.model ?? row?.model ?? botSession?.model ?? treeLink?.model ?? base?.defaultModel
    if (typeof resolveProfileWithAvatarRules === 'function') {
      const profileBase = base ?? row?.agent ?? {
        id: botSession?.agent_id ?? botSession?.agent ?? treeLink?.agent_id ?? treeLink?.agent,
        type: botSession?.agent_type ?? row?.agent_type ?? treeLink?.agent_type ?? 'custom',
      }
      const ruleProfile = resolveProfileWithAvatarRules({
        profile: profileBase,
        agentId: base?.id ?? row?.agent?.id ?? row?.agent_id ?? botSession?.agent_id ?? botSession?.agent ?? treeLink?.agent_id ?? treeLink?.agent ?? base?.name ?? row?.agent?.name,
        agentType: base?.type ?? row?.agent?.type ?? row?.agent_type ?? botSession?.agent_type ?? treeLink?.agent_type,
        model: resolvedModel,
        rules: avatarRules,
        avatars,
        explicitAvatar: null,
      })
      const ruleAvatarId = nonEmptyId(ruleProfile?.avatar?.id)
      if (ruleAvatarId) return ruleAvatarId
    }
    return null
  }
