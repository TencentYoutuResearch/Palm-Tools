  const AVATAR_RETRY_DELAYS = [400, 1000, 2500, 5000], AVATAR_FORCE_COOLDOWN_MS = 400, AVATAR_FOCUS_REVALIDATE_MS = 5 * 60 * 1000
  let avatarSnapshot = { avatars: [], loaded: false, error: '' }, avatarPending, avatarRetryTimer, avatarRetryAttempt = 0, avatarRecoveryInstalled = false, avatarLastLoadedAt = 0, avatarPayloadDigest = ''
  const avatarListeners = new Set(), avatarSubscribe = fn => { avatarListeners.add(fn); return () => avatarListeners.delete(fn) }
  const avatarSnapshotOf = () => avatarSnapshot
  const avatarLookupCache = new WeakMap()
  function getAvatarLookupMap(avatars) {
    if (!Array.isArray(avatars) || !avatars.length) return null
    let map = avatarLookupCache.get(avatars)
    if (map) return map
    map = new Map()
    for (const row of avatars) {
      if (!row) continue
      if (row.id != null && !map.has(row.id)) map.set(row.id, row)
      if (Array.isArray(row.aliases)) {
        for (const alias of row.aliases) {
          if (alias != null && !map.has(alias)) map.set(alias, row)
        }
      }
    }
    avatarLookupCache.set(avatars, map)
    return map
  }
  function findAvatarArtwork(avatars, id) {
    if (!id) return undefined
    return getAvatarLookupMap(avatars)?.get(id)
  }
  function avatarsNeedFocusRefresh(now = Date.now(), maxAgeMs = AVATAR_FOCUS_REVALIDATE_MS) {
    if (!avatarSnapshot.loaded) return true
    return avatarLastLoadedAt <= 0 || (now - avatarLastLoadedAt) >= maxAgeMs
  }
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
      let changed = false
      try {
        const response = await fetchHost(bypass ? '/api/kode/avatars?force=1' : '/api/kode/avatars', { credentials: 'same-origin', cache: 'no-cache' }, 'local')
        if (response.status === 304 && avatarSnapshot.loaded) {
          clearAvatarRetry(); avatarRetryAttempt = 0; avatarLastLoadedAt = Date.now()
          if (avatarSnapshot.error) {
            avatarSnapshot = { ...avatarSnapshot, error: '' }
            changed = true
          }
          return avatarSnapshot
        }
        const value = await parseHostJson(response); if (!response.ok) throw new Error(value.error)
        clearAvatarRetry(); avatarRetryAttempt = 0; avatarLastLoadedAt = Date.now()
        const canRename = value.canRename === true
        const nextDigest = JSON.stringify([canRename, value.avatars])
        if (!avatarSnapshot.loaded || avatarSnapshot.error || nextDigest !== avatarPayloadDigest) {
          avatarPayloadDigest = nextDigest
          avatarSnapshot = { avatars: value.avatars, loaded: true, canRename, error: '' }
          changed = true
        }
      } catch (error) {
        const nextError = error?.message ?? ''
        if (avatarSnapshot.error !== nextError || !avatarSnapshot.loaded) {
          avatarSnapshot = { ...avatarSnapshot, loaded: avatarSnapshot.loaded, error: nextError }
          changed = true
        }
        if (!avatarSnapshot.loaded) scheduleAvatarRetry()
      }
      finally {
        avatarPending = undefined
        if (changed) for (const listener of avatarListeners) listener()
      }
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
    const serviceKey = typeof cordisKey === 'function'
      ? cordisKey(service)
      : (typeof Symbol === 'function' && service && typeof service === 'object' ? (service[Symbol.for('cordis.original')] ?? service) : service)
    const rawServiceRef = typeof useRef === 'function' ? useRef(service) : null
    const serviceRef = rawServiceRef && typeof rawServiceRef === 'object' && 'current' in rawServiceRef ? rawServiceRef : { current: service }
    serviceRef.current = service
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(listener => {
      const unsubscribe = serviceKey ? serviceRef.current?.subscribe?.(listener) : undefined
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
    }, [serviceKey])
    const display = useSyncExternalStore(subscribe, backgroundDisplay)
    return [display, setBackgroundDisplay]
  }
  const READING_MASK_STORAGE_KEY = 'kode.reading-mask'
  const READING_MASK_PRESETS = Object.freeze({
    airy: Object.freeze({ light: 0.56, dark: 0.56 }),
    balanced: Object.freeze({ light: 0.84, dark: 0.82 }),
    comfort: Object.freeze({ light: 0.90, dark: 0.90 }),
  })
  const READING_MASK_OPTIONS = Object.freeze([
    Object.freeze({ id: 'airy', label: '通透', title: '通透（56%）' }),
    Object.freeze({ id: 'balanced', label: '平衡', title: '平衡（默认 · 暗 82% / 亮 84%）' }),
    Object.freeze({ id: 'comfort', label: '护眼', title: '护眼（90%）' }),
  ])
  function normalizeReadingMask(value) {
    if (value === 'airy' || value === 'balanced' || value === 'comfort') return value
    return undefined
  }
  function readingMaskAlphaFor(preset, isDark = false) {
    const mode = normalizeReadingMask(preset) ?? 'balanced'
    const entry = READING_MASK_PRESETS[mode]
    return isDark ? entry.dark : entry.light
  }
  function legacyReadingMaskPreference() {
    try {
      return normalizeReadingMask(typeof localStorage !== 'undefined' ? localStorage.getItem(READING_MASK_STORAGE_KEY) : undefined)
    } catch {}
    return undefined
  }
  function readingMaskPreference() {
    const shared = normalizeReadingMask(kodeInterfaceService()?.getSnapshot?.()?.readingMask)
    if (shared) return shared
    return legacyReadingMaskPreference() ?? 'balanced'
  }
  function syncReadingMaskDom(preset = readingMaskPreference(), doc = (typeof document !== 'undefined' ? document : null)) {
    const mode = normalizeReadingMask(preset) ?? 'balanced'
    if (!doc) return { mode, alpha: readingMaskAlphaFor(mode, false) }
    const isDark = Boolean(doc.body?.hasAttribute?.('data-ds-dark-theme'))
    const alpha = readingMaskAlphaFor(mode, isDark)
    const alphaStr = String(alpha)
    for (const target of [doc.documentElement, doc.body]) {
      if (!target) continue
      try {
        if (target.getAttribute?.('data-kode-reading-mask') !== mode) {
          target.setAttribute?.('data-kode-reading-mask', mode)
        }
        if (target.style?.getPropertyValue?.('--kode-reading-mask-alpha') !== alphaStr) {
          target.style?.setProperty?.('--kode-reading-mask-alpha', alphaStr)
        }
      } catch {}
    }
    return { mode, alpha }
  }
  function setReadingMaskPreference(value, doc = (typeof document !== 'undefined' ? document : null)) {
    const next = normalizeReadingMask(value) ?? 'balanced'
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(READING_MASK_STORAGE_KEY, next) } catch {}
    const service = kodeInterfaceService()
    try { service?.update?.({ readingMask: next }) } catch {}
    syncReadingMaskDom(next, doc)
    try { if (typeof window !== 'undefined') window.dispatchEvent?.(new Event('kode-reading-mask')) } catch {}
    return next
  }
  function useReadingMaskPreference() {
    const service = kodeInterfaceService()
    const serviceKey = typeof cordisKey === 'function'
      ? cordisKey(service)
      : (typeof Symbol === 'function' && service && typeof service === 'object' ? (service[Symbol.for('cordis.original')] ?? service) : service)
    const rawServiceRef = typeof useRef === 'function' ? useRef(service) : null
    const serviceRef = rawServiceRef && typeof rawServiceRef === 'object' && 'current' in rawServiceRef ? rawServiceRef : { current: service }
    serviceRef.current = service
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(listener => {
      const unsubscribe = serviceKey ? serviceRef.current?.subscribe?.(listener) : undefined
      const onStorage = event => {
        if (!event || event.key === null || event.key === READING_MASK_STORAGE_KEY || event.key === 'kode.interface.v1') {
          syncReadingMaskDom()
          listener()
        }
      }
      if (typeof window !== 'undefined') {
        window.addEventListener?.('kode-reading-mask', listener)
        window.addEventListener?.('storage', onStorage)
      }
      return () => {
        unsubscribe?.()
        if (typeof window !== 'undefined') {
          window.removeEventListener?.('kode-reading-mask', listener)
          window.removeEventListener?.('storage', onStorage)
        }
      }
    }, [serviceKey])
    const preset = useSyncExternalStore(subscribe, readingMaskPreference)
    useEffect(() => { syncReadingMaskDom(preset) }, [preset])
    return [preset, setReadingMaskPreference]
  }
  function installReadingMaskSync(ctx, doc = (typeof document !== 'undefined' ? document : null)) {
    syncReadingMaskDom(readingMaskPreference(), doc)
    if (!ctx?.effect || !doc) return
    ctx.effect(() => {
      const sync = () => { syncReadingMaskDom(readingMaskPreference(), doc) }
      sync()
      const service = kodeInterfaceService()
      const unsubscribeService = service?.subscribe?.(sync)
      const onStorage = event => {
        if (!event || event.key === null || event.key === READING_MASK_STORAGE_KEY || event.key === 'kode.interface.v1') sync()
      }
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      win?.addEventListener?.('kode-reading-mask', sync)
      win?.addEventListener?.('storage', onStorage)
      let observer = null
      if (typeof MutationObserver === 'function' && doc.body) {
        observer = new MutationObserver(sync)
        observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      }
      return () => {
        unsubscribeService?.()
        win?.removeEventListener?.('kode-reading-mask', sync)
        win?.removeEventListener?.('storage', onStorage)
        observer?.disconnect()
      }
    }, 'kode.reading-mask-sync')
  }
  function ReadingMaskControl({ backgroundMode, disabled = false, compact = false }) {
    const [preset, setPreset] = useReadingMaskPreference()
    const [globalBackground] = useBackgroundPreference()
    const activeBackground = backgroundMode ?? globalBackground
    const isDisabled = Boolean(disabled || activeBackground === 'off')
    const label = kodeT('阅读遮罩浓度')
    const note = kodeT('控制对话内容区微雾底罩的透明度（仅启用壁纸时生效）')
    return h('div', {
      className: compact ? 'kode-background-pref-row kode-reading-mask-row is-compact' : 'kode-background-pref-row kode-reading-mask-row',
      'data-kode-reading-mask-row': '',
      'data-disabled': isDisabled ? 'true' : undefined,
    },
      h('span', { className: 'kode-background-pref-copy' },
        h('strong', null, label),
        !compact && h('span', { className: 'kode-config-note' }, note)),
      typeof KodeSegmentedChoice === 'function'
        ? h(KodeSegmentedChoice, {
          id: compact ? 'kode-reading-mask-compact' : 'kode-reading-mask',
          label,
          size: 'sm',
          disabled: isDisabled,
          className: 'kode-reading-mask-mode',
          value: preset,
          options: READING_MASK_OPTIONS.map(opt => ({
            value: opt.id,
            label: kodeT(opt.label),
            title: kodeT(opt.title),
          })),
          onChange: next => { if (!isDisabled) setPreset(next) },
        })
        : h('div', {
          className: 'kode-background-mode kode-reading-mask-mode',
          role: 'group',
          'aria-label': label,
          'data-kode-reading-mask-control': '',
        },
        ...READING_MASK_OPTIONS.map(opt =>
          h('button', {
            key: opt.id,
            type: 'button',
            'aria-pressed': preset === opt.id,
            'data-reading-mask-option': opt.id,
            title: kodeT(opt.title),
            disabled: isDisabled,
            onClick: () => { if (!isDisabled) setPreset(opt.id) },
          }, kodeT(opt.label)))))
  }
  const emptyAvatarStatuses = new Map(), emptyAvatarSnapshot = () => emptyAvatarStatuses, emptyAvatarSubscribe = () => () => {}
  const sessionTreeChildrenCache = new WeakMap()
  function getSessionTreeChildrenByParent(links) {
    if (!Array.isArray(links) || !links.length) return null
    let byParent = sessionTreeChildrenCache.get(links)
    if (byParent) return byParent
    byParent = new Map()
    for (const link of links) {
      const parent = link?.parent, child = link?.child
      if (!parent || !child || parent === child || link.archived) continue
      const key = String(parent)
      let list = byParent.get(key)
      if (!list) { list = []; byParent.set(key, list) }
      list.push(child)
    }
    sessionTreeChildrenCache.set(links, byParent)
    return byParent
  }
  const dirSessionsByIdCache = new WeakMap()
  function getDirSessionsById(directorySessions) {
    if (!directorySessions) return null
    if (directorySessions instanceof Map) return directorySessions
    if (!Array.isArray(directorySessions)) return directorySessions
    let map = dirSessionsByIdCache.get(directorySessions)
    if (map) return map
    map = new Map()
    for (const row of directorySessions) {
      if (row?.id != null && !map.has(row.id)) map.set(row.id, row)
    }
    dirSessionsByIdCache.set(directorySessions, map)
    return map
  }
  const dirHostSessionsCache = new WeakMap()
  function getDirectoryHostSessions(dirSnap, hostId) {
    if (!dirSnap || !Array.isArray(dirSnap.hosts)) return undefined
    const targetId = hostId ?? dirSnap.current
    let byHost = dirHostSessionsCache.get(dirSnap.hosts)
    if (!byHost) {
      byHost = new Map()
      for (const host of dirSnap.hosts) {
        if (host?.id != null && !byHost.has(host.id)) byHost.set(host.id, host.sessions)
      }
      dirHostSessionsCache.set(dirSnap.hosts, byHost)
    }
    return byHost.get(targetId)
  }
  function sessionEntryWorking(id, statuses, byId, directorySessions) {
    const live = statuses?.get?.(id)
    if (live?.pendingInteraction) return true
    if (live && typeof live.running === 'boolean') return live.running
    const catalogRow = byId?.[id]
    if (catalogRow?.pendingInteraction) return true
    if (typeof catalogRow?.running === 'boolean') return catalogRow.running
    const dirLookup = getDirSessionsById(directorySessions)
    const dirRow = dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id]
    if (dirRow?.pendingInteraction) return true
    return dirRow?.running === true
  }
  function sessionHasWorkingDescendant(sessionId, statuses, byId, links, directorySessions) {
    if (!sessionId || !Array.isArray(links) || !links.length) return false
    const byParent = getSessionTreeChildrenByParent(links)
    if (!byParent || !byParent.size) return false
    const dirLookup = getDirSessionsById(directorySessions)
    const start = String(sessionId)
    const seen = new Set([start])
    const queue = [start]
    for (const parent of queue) {
      for (const child of byParent.get(parent) ?? []) {
        const key = String(child)
        if (seen.has(key)) continue
        seen.add(key)
        if (sessionEntryWorking(child, statuses, byId, dirLookup)) return true
        queue.push(key)
      }
    }
    return false
  }
  function useAvatarStatus(sessionId, useSessionStatus) {
    const rendered = useSessionStatus?.(snapshot => snapshot.get(sessionId))
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const catalog = avatarContext?.sessions?.list
    const unwrapKey = value => typeof cordisKey === 'function'
      ? cordisKey(value)
      : (typeof Symbol === 'function' && value && typeof value === 'object' ? (value[Symbol.for('cordis.original')] ?? value) : value)
    const sourceKey = unwrapKey(source)
    const catalogKey = unwrapKey(catalog)
    const rawSourceRef = typeof useRef === 'function' ? useRef(source) : null
    const rawCatalogRef = typeof useRef === 'function' ? useRef(catalog) : null
    const sourceRef = rawSourceRef && typeof rawSourceRef === 'object' && 'current' in rawSourceRef ? rawSourceRef : { current: source }
    const catalogRef = rawCatalogRef && typeof rawCatalogRef === 'object' && 'current' in rawCatalogRef ? rawCatalogRef : { current: catalog }
    sourceRef.current = source
    catalogRef.current = catalog
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(listener => {
      const a = sourceKey ? sourceRef.current?.subscribe?.(listener) : undefined
      const b = catalogKey ? catalogRef.current?.subscribe?.(listener) : undefined
      const tree = typeof sessionTreeStore === 'object' ? sessionTreeStore?.listeners : undefined
      tree?.add?.(listener)
      const dir = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      return () => { a?.(); b?.(); tree?.delete?.(listener); dir?.() }
    }, [sourceKey, catalogKey])
    const getSnapshot = stabilize(() => {
      const statuses = (sourceKey ? sourceRef.current?.getSnapshot?.() : undefined) ?? emptyAvatarStatuses
      const status = statuses.get(sessionId)
      const byId = (catalogKey ? catalogRef.current?.getSnapshot?.() : undefined)?.byId
      const catalogRunning = byId?.[sessionId]?.running
      const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
      const dirSessions = getDirectoryHostSessions(dirSnap, dirSnap?.current)
      const dirLookup = getDirSessionsById(dirSessions)
      const dirRunning = (dirLookup instanceof Map ? dirLookup.get(sessionId) : dirLookup?.[sessionId])?.running
      if (rendered?.pendingInteraction ?? status?.pendingInteraction) return 'awaiting'
      const running = rendered?.running ?? catalogRunning ?? status?.running ?? dirRunning
      if (running === true) return 'running'
      const links = typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : undefined
      if (links?.length && sessionHasWorkingDescendant(sessionId, statuses, byId, links, dirLookup)) return 'delegating'
      return running === false ? 'idle' : undefined
    }, [sessionId, rendered?.pendingInteraction, rendered?.running, sourceKey, catalogKey])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  // Map component states to gallery animation buckets (Scheme B):
  // running -> running[0..4] (focused work), delegating -> running[8..12] (tea/listening standby at 360ms),
  // awaiting / failed / error -> evenly sampled up to 4 frames (preserving first/last semantic frames),
  // done -> static first frame only (done[0] or idle[0]), idle -> static frame 0 unless preview.
  function avatarAnimationStatus(status) {
    if (status === 'failed' || status === 'error') return 'error'
    return status
  }
  function avatarAnimationFrames(artwork, status) {
    const animations = artwork?.animations
    if (!animations) return []
    const sampleFrames = (list, maxFrames = 4) => {
      if (!Array.isArray(list) || list.length <= maxFrames || maxFrames <= 0) return Array.isArray(list) ? list : []
      if (maxFrames === 1) return list.slice(0, 1)
      const sampled = [], last = list.length - 1
      for (let i = 0; i < maxFrames; i++) sampled.push(list[Math.round((i * last) / (maxFrames - 1))])
      return sampled
    }
    const animationStatus = avatarAnimationStatus(status)
    const idle = Array.isArray(animations.idle) ? animations.idle : []
    const running = Array.isArray(animations.running) ? animations.running : []
    const awaiting = Array.isArray(animations.awaiting) ? animations.awaiting : []
    if (animationStatus === 'done') {
      const done = Array.isArray(animations.done) ? animations.done : []
      return done.length > 0 ? done.slice(0, 1) : idle.slice(0, 1)
    }
    if (animationStatus === 'delegating') {
      if (running.length >= 12) return running.slice(8, 12)
      if (running.length > 0) return running.slice(0, 4)
      return idle.slice(0, 4)
    }
    if (animationStatus === 'running') {
      if (running.length >= 4) return running.slice(0, 4)
      if (awaiting.length > 0) return sampleFrames(awaiting)
      return sampleFrames(idle)
    }
    if (animationStatus === 'error') {
      return sampleFrames(Array.isArray(animations.error) && animations.error.length > 0 ? animations.error : idle)
    }
    if (animationStatus === 'awaiting') {
      return sampleFrames(awaiting.length > 0 ? awaiting : idle)
    }
    const own = animations[animationStatus]
    return sampleFrames(Array.isArray(own) && own.length > 0 ? own : idle)
  }
  const avatarAnimationListeners = new Set()
  let avatarAnimationTimer, avatarAnimationVisibility, stopWatchingMotion
  // The ticker drives every animated avatar's frame swap, and each swap decodes
  // a new frame. Keep it off while the document is hidden: no visible target can
  // need a frame then, and each avatar already unsubscribes when it leaves the
  // viewport or the user asks for reduced motion.
  const canAnimate = () => {
    const powerPaused = Boolean(getPowerMotionPauseReason())
    if (typeof document !== 'undefined' && document.hidden) return false
    return !powerPaused
  }
  const LOW_BATTERY_PAUSE_THRESHOLD = 0.20
  const powerMotionSubscribers = new Set()
  let batteryMonitorManager = null
  let batteryMonitorGetFn = null
  let batteryMonitorFailedFn = null
  let batteryMonitorPromise = null
  let batteryMonitorCharging = null
  let batteryMonitorLevel = null
  function formatPowerMotionPauseMessage(reason) {
    if (!reason) return ''
    if (reason === 'thermal') {
      return typeof kodeT === 'function' ? kodeT('设备温度过高已暂停动态壁纸') : '设备温度过高已暂停动态壁纸'
    }
    if (reason === 'save-data') {
      return typeof kodeT === 'function' ? kodeT('省流模式已暂停动态壁纸') : '省流模式已暂停动态壁纸'
    }
    return typeof kodeT === 'function' ? kodeT('低电量省电模式已暂停动态壁纸') : '低电量省电模式已暂停动态壁纸'
  }
  function syncDocumentPowerPausedAttr(reason) {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    if (!root) return
    if (reason) {
      root.setAttribute?.('data-kode-power-paused', 'true')
      root.setAttribute?.('data-kode-power-pause-reason', reason)
    } else {
      root.removeAttribute?.('data-kode-power-paused')
      root.removeAttribute?.('data-kode-power-pause-reason')
    }
  }
  function applyBatteryManagerSnapshot(manager) {
    if (!manager || typeof manager !== 'object') return false
    const nextCharging = typeof manager.charging === 'boolean' ? manager.charging : null
    const rawLevel = typeof manager.level === 'number' && Number.isFinite(manager.level) ? manager.level : null
    const nextLevel = rawLevel !== null && rawLevel >= 0 && rawLevel <= 1 ? rawLevel : null
    const changed = nextCharging !== batteryMonitorCharging || nextLevel !== batteryMonitorLevel
    batteryMonitorCharging = nextCharging
    batteryMonitorLevel = nextLevel
    return changed
  }
  function notifyPowerMotionSubscribers() {
    getPowerMotionPauseReason()
    for (const fn of [...powerMotionSubscribers]) fn()
  }
  function onBatteryManagerChange() {
    if (batteryMonitorManager) applyBatteryManagerSnapshot(batteryMonitorManager)
    notifyPowerMotionSubscribers()
  }
  function detachBatteryManager() {
    if (!batteryMonitorManager) return
    batteryMonitorManager.removeEventListener?.('levelchange', onBatteryManagerChange)
    batteryMonitorManager.removeEventListener?.('chargingchange', onBatteryManagerChange)
    batteryMonitorManager = null
  }
  function ensureBatteryMonitor() {
    const getBattery = typeof navigator !== 'undefined' && typeof navigator?.getBattery === 'function'
      ? navigator.getBattery
      : null
    if (!getBattery) {
      if (
        batteryMonitorGetFn
        || batteryMonitorFailedFn
        || batteryMonitorManager
        || batteryMonitorCharging !== null
        || batteryMonitorLevel !== null
      ) {
        detachBatteryManager()
        batteryMonitorGetFn = null
        batteryMonitorFailedFn = null
        batteryMonitorPromise = null
        batteryMonitorCharging = null
        batteryMonitorLevel = null
      }
      return null
    }
    if (getBattery === batteryMonitorFailedFn) return null
    if (getBattery === batteryMonitorGetFn && (batteryMonitorManager || batteryMonitorPromise)) {
      if (batteryMonitorManager) applyBatteryManagerSnapshot(batteryMonitorManager)
      return batteryMonitorPromise
    }
    detachBatteryManager()
    batteryMonitorGetFn = getBattery
    batteryMonitorFailedFn = null
    batteryMonitorCharging = null
    batteryMonitorLevel = null
    let pending
    try {
      pending = Promise.resolve(navigator.getBattery())
    } catch {
      batteryMonitorFailedFn = getBattery
      batteryMonitorPromise = null
      return null
    }
    batteryMonitorPromise = pending
    void pending.then(manager => {
      if (batteryMonitorPromise !== pending) return
      if (!manager || typeof manager !== 'object') {
        batteryMonitorFailedFn = getBattery
        batteryMonitorPromise = null
        return
      }
      batteryMonitorManager = manager
      applyBatteryManagerSnapshot(manager)
      manager.addEventListener?.('levelchange', onBatteryManagerChange)
      manager.addEventListener?.('chargingchange', onBatteryManagerChange)
      notifyPowerMotionSubscribers()
    }, () => {
      if (batteryMonitorPromise === pending) {
        batteryMonitorFailedFn = getBattery
        batteryMonitorPromise = null
      }
    })
    return pending
  }
  function getPowerMotionState() {
    ensureBatteryMonitor()
    const root = typeof document !== 'undefined' ? document.documentElement : null
    const powerSource = typeof root?.getAttribute === 'function' ? root.getAttribute('data-kode-power-source') : null
    const thermalState = typeof root?.getAttribute === 'function' ? root.getAttribute('data-kode-thermal-state') : null
    const legacyBatteryAttr = !powerSource && Boolean(root?.hasAttribute?.('data-kode-battery'))
    let onBattery = false
    if (powerSource === 'ac') onBattery = false
    else if (batteryMonitorCharging === true) onBattery = false
    else if (powerSource === 'battery' || legacyBatteryAttr) onBattery = true
    else if (batteryMonitorCharging === false) onBattery = true
    const batteryLevel = batteryMonitorLevel
    const saveData = Boolean(typeof navigator !== 'undefined' && navigator?.connection?.saveData)
    let reason = ''
    if (onBattery && batteryLevel !== null && batteryLevel < LOW_BATTERY_PAUSE_THRESHOLD) reason = 'low-battery'
    else if (thermalState === 'critical') reason = 'thermal'
    else if (saveData) reason = 'save-data'
    syncDocumentPowerPausedAttr(reason)
    return {
      paused: Boolean(reason),
      reason,
      message: formatPowerMotionPauseMessage(reason),
      onBattery,
      batteryLevel,
    }
  }
  function getPowerMotionPauseReason() {
    return getPowerMotionState().reason
  }
  function isPowerMotionPaused() {
    return Boolean(getPowerMotionPauseReason())
  }
  function watchMotion(update) {
    ensureBatteryMonitor()
    powerMotionSubscribers.add(update)
    const onExternalPower = () => {
      getPowerMotionPauseReason()
      update()
    }
    const events = ['focus', 'kode-system-resume']
    if (typeof window !== 'undefined') {
      for (const event of events) window.addEventListener?.(event, update)
      window.addEventListener?.('kode-power', onExternalPower)
    }
    if (typeof navigator !== 'undefined') navigator.connection?.addEventListener?.('change', onExternalPower)
    return () => {
      powerMotionSubscribers.delete(update)
      if (typeof window !== 'undefined') {
        for (const event of events) window.removeEventListener?.(event, update)
        window.removeEventListener?.('kode-power', onExternalPower)
      }
      if (typeof navigator !== 'undefined') navigator.connection?.removeEventListener?.('change', onExternalPower)
    }
  }
  ensureBatteryMonitor()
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
  function AgentAvatar({ profile, host, size = 20, status = 'idle', preview = false, compact = false, mediaWidth, loading, eager = false }) {
    const retryDelayMs = 1200, maxLoadRetries = 1
    const isUnversionedAvatarMediaUrl = candidate => typeof candidate === 'string' && candidate.includes('/api/kode/avatars/media?') && candidate.includes('avatar=') && !/[?&]v=/.test(candidate)
    const [failedStage, setFailedStage] = useState(0), [frame, setFrame] = useState(0), [reducedMotion, setReducedMotion] = useState(false), [hasSettled, setHasSettled] = useState(false), [, setDecodeToken] = useState(null), element = React.useRef(null)
    const [visible, setVisible] = useState(typeof IntersectionObserver !== 'function')
    const [retryState, setRetryState] = useState({ key: '', attempts: 0 })
    const frameControlRef = React.useRef(null)
    const lastReadyUrlRef = React.useRef(null)
    const avatarId = profile?.avatar?.id
    const library = useAvatarLibrary(Boolean(avatarId))
    const artwork = avatarId
      ? (typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(library.avatars, avatarId)
        : library.avatars.find(row => row.id === avatarId || row.aliases?.includes(avatarId)))
      : undefined
    const animationStatus = avatarAnimationStatus(status), frames = avatarAnimationFrames(artwork, status)
    const frameKey = frames.join('|'), stepDivisor = animationStatus === 'delegating' ? 2 : 1
    // Compact / <=20px avatars (e.g. 20px subagents stack, 18px panel child rows, 20px sidebar) stay on static frame 0.
    const animated = (preview || (animationStatus !== 'idle' && size > 20 && !compact)) && frames.length >= 2
    // Small or static avatars render frame 0 immediately without waiting for an IntersectionObserver round-trip;
    // animated avatars still observe viewport visibility so offscreen rows pause frame swaps.
    const immediateImage = !animated || size <= 32
    const imageVisible = visible || immediateImage
    const needsViewportObservation = animated
    useEffect(() => {
      if (!needsViewportObservation) return
      return observeAvatar(element.current, setVisible)
    }, [needsViewportObservation])
    useEffect(() => {
      if (!animated) { setReducedMotion(prev => (prev ? false : prev)); return }
      const motion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
      if (!motion) { setReducedMotion(prev => (prev ? false : prev)); return }
      const update = () => {
        const next = Boolean(motion.matches)
        setReducedMotion(prev => (prev === next ? prev : next))
      }
      update()
      motion.addEventListener?.('change', update)
      return () => { motion.removeEventListener?.('change', update) }
    }, [animated])
    useEffect(() => { setFrame(prev => (prev === 0 ? prev : 0)) }, [frameKey, animationStatus, preview])
    const typeFallback = profile?.type && profile.type !== 'custom' ? `/api/kode/avatars/media?type=${encodeURIComponent(profile.type)}&state=idle` : null
    const sizeForMedia = src => {
      if (!src || src === typeFallback || typeof artworkMediaUrl !== 'function') return src
      if (Number(mediaWidth) > 0) return artworkMediaUrl(src, { width: mediaWidth, explicit: true })
      if (size > 80) return artworkMediaUrl(src, { width: Math.ceil(size * 2) })
      return src
    }
    const isLocalHost = !host || host === 'local'
    const rawProfileUrl = profile?.avatar?.url ?? null
    const deferredFallbackUrl = profile?.avatar?.fallbackUrl ?? (profile?.avatar?.id ? `/api/kode/avatars/media?avatar=${encodeURIComponent(profile.avatar.id)}&state=idle` : null)
    const hasDirectAvatarUrl = Boolean(rawProfileUrl && (!isLocalHost || !isUnversionedAvatarMediaUrl(rawProfileUrl)))
    const libraryLoading = Boolean(isLocalHost && profile?.avatar?.id && !artwork && !hasDirectAvatarUrl && library?.loaded === false && !library?.error)
    const activeFrame = animated && !reducedMotion ? frame : 0
    const fallbackAvatarUrl = rawProfileUrl ?? deferredFallbackUrl
    const basePrimarySource = sizeForMedia(frames[0] ?? (libraryLoading ? null : (fallbackAvatarUrl ?? typeFallback)))
    const resolvedPrimary = frames[activeFrame % (frames.length || 1)] ?? (libraryLoading ? null : (fallbackAvatarUrl ?? typeFallback))
    const primarySource = sizeForMedia(resolvedPrimary)
    // Keep per-frame `primarySource` out of `recoveryKey` so 180ms frame ticks never cascade into retry/stage reset effects.
    const recoveryKey = `${host ?? 'local'}\0${artwork?.url ?? ''}\0${profile?.avatar?.url ?? ''}\0${profile?.avatar?.id ?? ''}\0${profile?.type ?? ''}\0${animationStatus ?? ''}\0${frameKey}\0${basePrimarySource ?? ''}`
    const isStaleFailure = Boolean(retryState.key && retryState.key !== recoveryKey)
    const effectiveFailedStage = isStaleFailure ? 0 : failedStage
    const retryAttempts = retryState.key === recoveryKey ? retryState.attempts : 0
    const moving = visible && animated && !reducedMotion && effectiveFailedStage === 0
    const usingTypeFallback = effectiveFailedStage === 1 && Boolean(typeFallback && primarySource !== typeFallback)
    const source = effectiveFailedStage >= 2 ? null : (usingTypeFallback ? typeFallback : primarySource)
    const recordLoadFailure = () => {
      lastReadyUrlRef.current = null
      setHasSettled(prev => (prev ? false : prev))
      setRetryState(prev => (prev.key === recoveryKey ? prev : { key: recoveryKey, attempts: 0 }))
      setFailedStage(stage => {
        const currentStage = isStaleFailure ? 0 : stage
        return currentStage === 0 && typeFallback && primarySource !== typeFallback ? 1 : 2
      })
    }
    useEffect(() => {
      if (failedStage !== 0) setFailedStage(0)
      if (retryState.attempts !== 0 || (retryState.key !== '' && retryState.key !== recoveryKey)) {
        setRetryState({ key: '', attempts: 0 })
      }
    }, [recoveryKey])
    useEffect(() => {
      if (!imageVisible || effectiveFailedStage === 0 || !primarySource) return
      if (retryAttempts >= maxLoadRetries || typeof setTimeout !== 'function') return
      const timer = setTimeout(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        lastReadyUrlRef.current = null
        setHasSettled(prev => (prev ? false : prev))
        setRetryState({ key: recoveryKey, attempts: retryAttempts + 1 })
        setFailedStage(0)
      }, retryDelayMs)
      timer?.unref?.()
      return () => clearTimeout(timer)
    }, [imageVisible, effectiveFailedStage, primarySource, recoveryKey, retryAttempts])
    const resolveTransportUrl = candidate => candidate && (transport && !candidate.startsWith('data:') ? transport.path(candidate, host ?? 'local') : candidate)
    const url = resolveTransportUrl(source), isDecoded = candidate => Boolean(candidate && typeof decodedImageUrls !== 'undefined' && decodedImageUrls.has(candidate))
    const hasDecodePipeline = typeof Image === 'function' && typeof preloadDecodedImage === 'function'
    const isUrlReady = Boolean(url) && (usingTypeFallback || !hasDecodePipeline || isDecoded(url))
    const committedReadyUrl = typeof lastReadyUrlRef.current === 'string' ? lastReadyUrlRef.current : null
    const holdUrl = hasSettled ? committedReadyUrl : null
    const nextFrameUrl = frames.length >= 2 ? resolveTransportUrl(sizeForMedia(frames[(activeFrame + 1) % frames.length])) : null
    const useCommitEffect = typeof React !== 'undefined' && typeof React?.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : useEffect
    useCommitEffect(() => {
      if (imageVisible && isUrlReady) lastReadyUrlRef.current = url
      const readyUrl = typeof lastReadyUrlRef.current === 'string' ? lastReadyUrlRef.current : null
      frameControlRef.current = {
        url,
        nextUrl: nextFrameUrl,
        urlReady: Boolean(url) && (isUrlReady || readyUrl === url),
        usingTypeFallback,
        hasDecodePipeline,
      }
    }, [imageVisible, isUrlReady, url, nextFrameUrl, usingTypeFallback, hasDecodePipeline])
    useEffect(() => {
      if (!moving) return
      let ticks = 0
      return subscribeAvatarAnimation(() => {
        const ctrl = frameControlRef.current
        if (ctrl?.hasDecodePipeline && !ctrl.usingTypeFallback) {
          const pending = typeof pendingImageDecodes !== 'undefined' ? pendingImageDecodes : null
          if (ctrl.url && (pending?.has(ctrl.url) || !ctrl.urlReady)) return
          if (ctrl.nextUrl && pending?.has(ctrl.nextUrl)) return
        }
        ticks += 1
        if (ticks % stepDivisor !== 0) return
        setFrame(value => (value + 1) % frames.length)
      })
    }, [frameKey, moving, stepDivisor, frames.length])
    useEffect(() => {
      if (visible && moving && frames.length >= 2 && typeof warmVisibleAvatar === 'function') return warmVisibleAvatar(resolveTransportUrl(sizeForMedia(frames[1])))
    }, [visible, moving, frameKey, host, size])
    useEffect(() => {
      if (!imageVisible) return
      if (!url) {
        lastReadyUrlRef.current = null
        if (hasSettled) setHasSettled(false)
        return
      }
      if (usingTypeFallback || !hasDecodePipeline || isDecoded(url)) {
        lastReadyUrlRef.current = url
        if (!hasSettled) setHasSettled(true)
        return
      }
      if (!hasSettled || holdUrl === null) return
      let active = true
      void preloadDecodedImage(url).then(ok => {
        if (!active) return
        if (ok) {
          if (typeof markImageDecoded === 'function') markImageDecoded(url)
          lastReadyUrlRef.current = url
          setDecodeToken({})
        } else {
          recordLoadFailure()
        }
      })
      return () => { active = false }
    }, [imageVisible, url, usingTypeFallback, hasSettled, holdUrl, typeFallback, primarySource, retryAttempts])
    const renderedUrl = !imageVisible
      ? (!hasDecodePipeline && hasSettled ? (url ?? holdUrl) : holdUrl)
      : !url
        ? null
        : (isUrlReady || holdUrl === null) ? url : holdUrl
    const onImageLoad = () => {
      if (!renderedUrl) return
      if (typeof markImageDecoded === 'function') markImageDecoded(renderedUrl)
      lastReadyUrlRef.current = renderedUrl
      if (!hasSettled) setHasSettled(true)
    }
    const onImageError = () => { recordLoadFailure() }
    const useCursorMask = (!profile?.avatar?.id || usingTypeFallback) && profile?.type === 'cursor'
    const imgLoading = loading ?? ((eager || size <= 32) ? 'eager' : 'lazy')
    const art = source ? useCursorMask ? h('span', { className: 'kode-agent-mask', style: renderedUrl ? { maskImage: `url("${renderedUrl}")`, WebkitMaskImage: `url("${renderedUrl}")` } : {} }) : h('img', { src: renderedUrl, alt: '', loading: imgLoading, decoding: 'async', onLoad: onImageLoad, onError: onImageError }) : libraryLoading ? null : profile?.monogram ? h('span', { className: 'kode-agent-avatar-monogram' }, profile.monogram) : h(profile?.type === 'dsh' ? FishLogo : IconAgentPresetOutlineRegular, { size })
    // The artwork always fills exactly the avatar box. The state ring and dot are separate absolute layers outside it,
    // so switching state (or rounding the ring's stroke to device pixels) never moves or resizes the picture.
    const marked = status === 'running' || status === 'awaiting' || status === 'done' || status === 'delegating' || status === 'failed'
    const artworkKind = profile?.avatar?.id && !usingTypeFallback ? 'gallery' : profile?.monogram ? 'monogram' : 'icon'
    const large = !compact && size >= 56
    return h('span', { ref: element, className: 'kode-agent-avatar', style: { width: size, height: size, ...(compact ? {} : { '--kode-avatar-dot': `${size <= 24 ? 7 : size <= 32 ? 9 : large ? 16 : 11}px` }) }, 'data-avatar-state': status, 'data-avatar-compact': compact ? '' : undefined, 'data-avatar-size': large ? 'lg' : undefined, 'data-avatar-artwork': artworkKind, 'aria-hidden': true },
      h('span', { className: 'kode-agent-avatar-art' }, art), marked && h('span', { className: 'kode-agent-avatar-face' }), marked && h('span', { className: 'kode-agent-avatar-dot' }))
  }
  function areAgentAvatarPropsEqual(prev, next) {
    if (prev.host !== next.host || prev.size !== next.size || prev.status !== next.status
      || prev.preview !== next.preview || prev.compact !== next.compact || prev.mediaWidth !== next.mediaWidth
      || prev.loading !== next.loading || prev.eager !== next.eager) return false
    const a = prev.profile, b = next.profile
    if (a === b) return true
    if (!a || !b) return false
    if (a.type !== b.type || a.monogram !== b.monogram) return false
    const aa = a.avatar, ba = b.avatar
    if (aa === ba) return true
    if (!aa || !ba) return false
    return aa.id === ba.id && aa.url === ba.url && aa.fallbackUrl === ba.fallbackUrl && aa.animations === ba.animations
  }
  if (typeof React !== 'undefined' && typeof React.memo === 'function') {
    AgentAvatar = React.memo(AgentAvatar, areAgentAvatarPropsEqual)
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
  function BackgroundVideo({ src, poster, animate, onFailure, onTiming, reuse = false, navId, sessionId }) {
    const poolMax = 3, poolTtlMs = 20_000, maxAbortRetries = 3, playPendingTimeoutMs = 2_500
    const canReuseDom = Boolean(reuse && typeof HTMLVideoElement === 'function' && typeof document !== 'undefined' && typeof document.createElement === 'function')
    const ref = React.useRef(null), syncRef = React.useRef(null), onTimingRef = React.useRef(undefined), onFailureRef = React.useRef(undefined), anchorRef = React.useRef(undefined)
    onTimingRef.current = onTiming
    onFailureRef.current = onFailure
    const [ready, setReady] = useState(false)
    const [playing, setPlaying] = useState(false)
    const [playError, setPlayError] = useState('')
    const readPowerPause = () => (animate && typeof getPowerMotionPauseReason === 'function' ? getPowerMotionPauseReason() : '')
    const [powerPauseReason, setPowerPauseReason] = useState(readPowerPause)
    const reducedMatchesOnRender = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
    const effectiveAutoPlay = Boolean(animate && !powerPauseReason && !reducedMatchesOnRender)
    const preloadMode = effectiveAutoPlay ? 'auto' : (poster ? 'none' : 'metadata')
    if (canReuseDom && ref.current) {
      if (poster) { if (ref.current.poster !== poster) ref.current.poster = poster }
      else if (ref.current.hasAttribute?.('poster')) ref.current.removeAttribute('poster')
      if (ref.current.preload !== preloadMode) ref.current.preload = preloadMode
    }
    useEffect(() => {
      syncRef.current?.onSessionSwitch?.(src, animate, canReuseDom, sessionId, navId)
    }, [sessionId, navId])
    useEffect(() => {
      let video = ref.current
      let pooledDom = false
      let pooledHit = false
      let pool = null
      let lastSessionId = sessionId
      let lastNavId = navId
      let powerNoticeEl = null
      let powerNoticeBox = null
      const releaseVideo = el => {
        if (!el) return
        try { el.pause?.() } catch {}
        try { el.removeAttribute?.('src'); el.load?.() } catch {}
      }
      const clearPreviewNotice = el => {
        if (powerNoticeEl) {
          powerNoticeEl.remove?.()
          powerNoticeEl = null
        }
        const box = powerNoticeBox ?? (!pooledDom ? el?.parentElement : null)
        powerNoticeBox = null
        if (box?.classList?.contains?.('kode-avatar-preview')) {
          box.removeAttribute?.('data-kode-power-paused')
          box.removeAttribute?.('data-kode-power-status')
        }
      }
      const syncPreviewNotice = (el, nextPowerPause, statusText) => {
        if (pooledDom) return
        const previewBox = el?.parentElement
        if (!previewBox?.classList?.contains?.('kode-avatar-preview') || typeof document === 'undefined' || typeof document.createElement !== 'function') return
        if (!nextPowerPause) {
          clearPreviewNotice(el)
          return
        }
        powerNoticeBox = previewBox
        previewBox.setAttribute?.('data-kode-power-paused', 'true')
        if (statusText) previewBox.setAttribute?.('data-kode-power-status', statusText)
        // Never nest role="status" inside .kode-avatar-preview[role="img"] (presentational children).
        // Mount as the immediate next sibling inside .kode-avatar-content instead.
        const hostContainer = previewBox.parentElement
        if (!hostContainer || hostContainer.getAttribute?.('role') === 'img') return
        if (!powerNoticeEl) {
          const sibling = previewBox.nextElementSibling ?? previewBox.nextSibling
          if (sibling?.getAttribute?.('data-kode-power-notice') === 'true') {
            powerNoticeEl = sibling
          } else {
            powerNoticeEl = document.createElement('p')
            powerNoticeEl.className = 'kode-config-note'
            powerNoticeEl.setAttribute?.('role', 'status')
            powerNoticeEl.setAttribute?.('data-kode-power-paused', 'true')
            powerNoticeEl.setAttribute?.('data-kode-power-notice', 'true')
            if (powerNoticeEl.style) powerNoticeEl.style.margin = '0'
          }
        }
        powerNoticeEl.textContent = statusText
        if (powerNoticeEl.parentElement !== hostContainer || previewBox.nextSibling !== powerNoticeEl) {
          if (typeof hostContainer.insertBefore === 'function') {
            hostContainer.insertBefore(powerNoticeEl, previewBox.nextSibling ?? null)
          } else {
            hostContainer.appendChild?.(powerNoticeEl)
          }
        }
      }
      const syncDomAttrs = (el, nextReady, nextPlaying, nextError, nextPowerPause = readPowerPause()) => {
        if (!el) return
        const statusText = nextPowerPause && typeof formatPowerMotionPauseMessage === 'function'
          ? formatPowerMotionPauseMessage(nextPowerPause)
          : ''
        if (pooledDom) {
          if (nextReady) el.setAttribute?.('data-frame-ready', 'true')
          else el.removeAttribute?.('data-frame-ready')
          el.setAttribute?.('data-playing', nextPlaying ? 'true' : 'false')
          if (nextError) el.setAttribute?.('data-play-error', nextError)
          else el.removeAttribute?.('data-play-error')
          if (nextPowerPause) {
            el.setAttribute?.('data-kode-power-paused', 'true')
            if (statusText) el.setAttribute?.('data-kode-power-status', statusText)
          } else {
            el.removeAttribute?.('data-kode-power-paused')
            el.removeAttribute?.('data-kode-power-status')
          }
        }
        syncPreviewNotice(el, nextPowerPause, statusText)
      }
      if (canReuseDom) {
        const container = anchorRef.current?.parentElement
        if (!container) return
        pool = BackgroundVideo._pool ??= new Map()
        const cached = src ? pool.get(src) : undefined
        if (cached) {
          pool.delete(src)
          if (cached.timer !== undefined) clearTimeout(cached.timer)
          video = cached.el
          pooledHit = true
        } else {
          video = document.createElement('video')
          video.muted = true
          video.loop = true
          video.playsInline = true
          video.setAttribute?.('aria-hidden', 'true')
          if (src) video.src = src
        }
        video.muted = true
        video.autoplay = effectiveAutoPlay
        video.loop = true
        video.playsInline = true
        video.preload = preloadMode
        if (poster) video.poster = poster
        else video.removeAttribute?.('poster')
        if (video.parentElement !== container) container.appendChild(video)
        ref.current = video
        pooledDom = true
      }
      if (!video) return
      let active = true
      const initialPowerPause = readPowerPause()
      const alreadyReady = video.readyState >= 2
      const alreadyPlaying = Boolean(animate && !initialPowerPause && !reducedMatchesOnRender && alreadyReady && video.paused === false && !video.ended)
      setReady(alreadyReady)
      setPlaying(alreadyPlaying)
      setPlayError('')
      setPowerPauseReason(prev => (prev === initialPowerPause ? prev : initialPowerPause))
      syncDomAttrs(video, alreadyReady, alreadyPlaying, '', initialPowerPause)
      const timingMeta = extra => (pooledHit ? { ...extra, pooledHit: true } : extra)
      if (alreadyReady) onTimingRef.current?.('loadeddata', timingMeta({ readyState: video.readyState, immediateReady: true }))
      if (video.readyState >= 3) onTimingRef.current?.('canplay', timingMeta({ readyState: video.readyState, immediateReady: true }))
      if (alreadyPlaying) onTimingRef.current?.('playing', timingMeta({ readyState: video.readyState, immediateReady: true }))
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
      let visible = true
      let playPending = false
      let playToken = 0
      let playPendingTimer = undefined
      let deferredPause = false
      let abortRetryCount = 0
      let abortRetryTimer = undefined
      let abortRetryRaf = undefined
      let abortRetryPendingCanPlay = false
      const clearPlayPendingTimer = () => {
        if (playPendingTimer !== undefined) {
          clearTimeout(playPendingTimer)
          playPendingTimer = undefined
        }
      }
      const clearAbortRetry = () => {
        if (abortRetryTimer !== undefined) {
          clearTimeout(abortRetryTimer)
          abortRetryTimer = undefined
        }
        if (abortRetryRaf !== undefined && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(abortRetryRaf)
          abortRetryRaf = undefined
        }
        abortRetryPendingCanPlay = false
      }
      const shouldPlay = () => Boolean(active && animate && visible && canAnimate() && !reduced.matches)
      const scheduleAbortRetry = () => {
        if (!shouldPlay() || abortRetryCount >= maxAbortRetries) return
        if (video.readyState < 2) {
          abortRetryPendingCanPlay = true
          return
        }
        if (abortRetryRaf !== undefined || abortRetryTimer !== undefined) return
        abortRetryCount += 1
        const run = () => {
          abortRetryRaf = undefined
          abortRetryTimer = undefined
          if (shouldPlay()) update()
        }
        if (typeof requestAnimationFrame === 'function') {
          abortRetryRaf = requestAnimationFrame(run)
        } else if (typeof setTimeout === 'function') {
          abortRetryTimer = setTimeout(run, 16)
          abortRetryTimer?.unref?.()
        }
      }
      const update = () => {
        if (!active) return
        const nextPowerPause = readPowerPause()
        setPowerPauseReason(prev => (prev === nextPowerPause ? prev : nextPowerPause))
        if (shouldPlay()) {
          if (pooledDom && video.preload !== 'auto') video.preload = 'auto'
          deferredPause = false
          if (playPending) return
          if (video.paused === false && !video.ended) {
            abortRetryCount = 0
            clearAbortRetry()
            setPlayError('')
            if (video.readyState >= 2) setReady(true)
            setPlaying(true)
            syncDomAttrs(video, video.readyState >= 2 || Boolean(video.hasAttribute?.('data-frame-ready')), true, '', nextPowerPause)
            return
          }
          try { video.muted = true } catch {}
          if (typeof video.readyState === 'number' && video.readyState < 2) {
            syncDomAttrs(video, false, false, '', nextPowerPause)
            return
          }
          try {
            const attempt = video.play?.()
            if (attempt && typeof attempt.then === 'function') {
              const token = ++playToken
              playPending = true
              clearPlayPendingTimer()
              if (typeof setTimeout === 'function') {
                playPendingTimer = setTimeout(() => {
                  playPendingTimer = undefined
                  if (token !== playToken || !playPending) return
                  playToken += 1
                  playPending = false
                  if (!active) return
                  if (deferredPause && !shouldPlay()) {
                    deferredPause = false
                    clearAbortRetry()
                    video.pause?.()
                    setPlaying(false)
                    setPlayError('')
                    syncDomAttrs(video, video.readyState >= 2, false, '', readPowerPause())
                    return
                  }
                  deferredPause = false
                  if (shouldPlay()) {
                    if (video.paused === false && !video.ended) {
                      update()
                    } else if (abortRetryCount < maxAbortRetries) {
                      abortRetryCount += 1
                      update()
                    }
                  }
                }, playPendingTimeoutMs)
                playPendingTimer?.unref?.()
              }
              void attempt.then(() => {
                if (token === playToken) {
                  playPending = false
                  clearPlayPendingTimer()
                }
                if (!active || token !== playToken) return
                const settledPowerPause = readPowerPause()
                setPowerPauseReason(prev => (prev === settledPowerPause ? prev : settledPowerPause))
                if (deferredPause && !shouldPlay()) {
                  deferredPause = false
                  clearAbortRetry()
                  video.pause?.()
                  setPlaying(false)
                  setPlayError('')
                  syncDomAttrs(video, video.readyState >= 2, false, '', settledPowerPause)
                  return
                }
                deferredPause = false
                abortRetryCount = 0
                clearAbortRetry()
                setPlayError('')
                const nextReady = video.readyState >= 2
                const nextPlaying = video.paused !== true
                if (nextReady) setReady(true)
                if (nextPlaying) {
                  setPlaying(true)
                  onTimingRef.current?.('playing', timingMeta({ readyState: video.readyState }))
                }
                syncDomAttrs(video, nextReady || video.hasAttribute?.('data-frame-ready'), nextPlaying, '', settledPowerPause)
              }, error => {
                if (token === playToken) {
                  playPending = false
                  clearPlayPendingTimer()
                }
                if (!active || token !== playToken) return
                const errorKind = error?.name || error?.message || 'PlayError'
                setPlaying(false)
                setPlayError(errorKind)
                syncDomAttrs(video, video.readyState >= 2, false, errorKind, readPowerPause())
                onTimingRef.current?.('video-error', { errorKind: error?.name || 'PlayError', readyState: video.readyState })
                if (error?.name === 'AbortError') scheduleAbortRetry()
              })
            } else if (video.paused === false) {
              abortRetryCount = 0
              clearAbortRetry()
              setPlayError('')
              if (video.readyState >= 2) setReady(true)
              setPlaying(true)
              syncDomAttrs(video, video.readyState >= 2, true, '', nextPowerPause)
              onTimingRef.current?.('playing', timingMeta({ readyState: video.readyState }))
            }
          } catch (error) {
            const errorKind = error?.name || error?.message || 'PlayError'
            setPlaying(false)
            setPlayError(errorKind)
            syncDomAttrs(video, video.readyState >= 2, false, errorKind, nextPowerPause)
            onTimingRef.current?.('video-error', { errorKind: error?.name || 'PlayError', readyState: video.readyState })
            if (error?.name === 'AbortError') scheduleAbortRetry()
          }
        } else {
          clearAbortRetry()
          if (playPending) {
            deferredPause = true
            syncDomAttrs(video, video.readyState >= 2, false, '', nextPowerPause)
            return
          }
          deferredPause = false
          video.pause?.()
          setPlaying(false)
          setPlayError('')
          syncDomAttrs(video, video.readyState >= 2, false, '', nextPowerPause)
        }
      }
      const syncCanPlay = () => {
        if (abortRetryPendingCanPlay) {
          abortRetryPendingCanPlay = false
          if (!playPending && (video.paused !== false || video.ended)) {
            if (abortRetryCount >= maxAbortRetries) return
            abortRetryCount += 1
          }
        }
        update()
      }
      update.onCanPlay = syncCanPlay
      update.onPlaying = () => {
        playPending = false
        clearPlayPendingTimer()
        abortRetryCount = 0
        clearAbortRetry()
        if (deferredPause && !shouldPlay()) {
          deferredPause = false
          video.pause?.()
          setPlaying(false)
          setPlayError('')
          syncDomAttrs(video, video.readyState >= 2, false, '')
          return false
        }
        deferredPause = false
        return true
      }
      update.onError = () => {
        playPending = false
        clearPlayPendingTimer()
        clearAbortRetry()
      }
      update.onSessionSwitch = (nextSrc, nextAnimate, nextCanReuseDom, nextSessionId, nextNavId) => {
        if (!active) return
        if (nextSrc !== src || nextAnimate !== animate || nextCanReuseDom !== canReuseDom) return
        const sessionChanged = nextSessionId !== lastSessionId
        const navChanged = lastNavId !== undefined && nextNavId !== undefined && nextNavId !== lastNavId
        lastSessionId = nextSessionId
        if (nextNavId !== undefined || sessionChanged) lastNavId = nextNavId
        if (!sessionChanged && !navChanged) return
        if (pooledDom) pooledHit = true
        abortRetryCount = 0
        clearAbortRetry()
        setPlayError('')
        const nowReady = video.readyState >= 2
        const nowPlaying = Boolean(animate && nowReady && video.paused === false && !video.ended)
        if (nowReady) {
          setReady(true)
          onTimingRef.current?.('loadeddata', timingMeta({ readyState: video.readyState, immediateReady: true }))
        }
        if (video.readyState >= 3) {
          onTimingRef.current?.('canplay', timingMeta({ readyState: video.readyState, immediateReady: true }))
        }
        if (nowPlaying) {
          setPlaying(true)
          syncDomAttrs(video, true, true, '')
          onTimingRef.current?.('playing', timingMeta({ readyState: video.readyState, immediateReady: true }))
        }
        update()
      }
      syncRef.current = update
      const onDomLoadedMetadata = () => {
        if (!active) return
        if (video.readyState >= 2) { setReady(true); syncDomAttrs(video, true, video.paused === false, '') }
        update()
      }
      const onDomLoadedData = () => {
        if (!active) return
        onTimingRef.current?.('loadeddata', timingMeta({ readyState: video.readyState }))
        setReady(true)
        syncDomAttrs(video, true, video.paused === false, '')
        update()
      }
      const onDomCanPlay = () => {
        if (!active) return
        onTimingRef.current?.('canplay', timingMeta({ readyState: video.readyState }))
        setReady(true)
        syncDomAttrs(video, true, video.paused === false, '')
        syncCanPlay()
      }
      const onDomPlaying = () => {
        if (!active) return
        if (update.onPlaying() === false) return
        setReady(true)
        setPlaying(true)
        setPlayError('')
        syncDomAttrs(video, true, true, '')
        onTimingRef.current?.('playing', timingMeta({ readyState: video.readyState }))
      }
      const onDomPause = () => {
        if (!active) return
        setPlaying(false)
        syncDomAttrs(video, video.readyState >= 2, false, '')
      }
      const onDomError = () => {
        if (!active) return
        update.onError()
        const code = video.error?.code
        const kind = code ? `MediaError(${code})` : 'MediaError'
        setReady(false)
        setPlaying(false)
        setPlayError(kind)
        syncDomAttrs(video, false, false, kind)
        onTimingRef.current?.('video-error', { errorKind: kind, readyState: video.readyState })
        onFailureRef.current?.()
      }
      if (pooledDom) {
        video.addEventListener?.('loadedmetadata', onDomLoadedMetadata)
        video.addEventListener?.('loadeddata', onDomLoadedData)
        video.addEventListener?.('canplay', onDomCanPlay)
        video.addEventListener?.('playing', onDomPlaying)
        video.addEventListener?.('pause', onDomPause)
        video.addEventListener?.('error', onDomError)
      }
      let ioFirstCallback = true
      const observer = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
        const entry = entries?.[entries.length - 1]
        if (!entry) return
        const isFirst = ioFirstCallback
        ioFirstCallback = false
        const rect = entry.boundingClientRect
        if (isFirst && !entry.isIntersecting && rect && rect.width === 0 && rect.height === 0) return
        visible = Boolean(entry.isIntersecting)
        update()
      })
      const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && !document.hidden) {
          abortRetryCount = 0
          clearAbortRetry()
        }
        update()
      }
      const unwatch = watchMotion(update)
      observer && observer.observe(video)
      document.addEventListener('visibilitychange', onVisibilityChange)
      reduced.addEventListener('change', update)
      update()
      return () => {
        active = false
        playPending = false
        clearPlayPendingTimer()
        clearAbortRetry()
        unwatch()
        if (syncRef.current === update) syncRef.current = null
        observer && observer.disconnect()
        document.removeEventListener('visibilitychange', onVisibilityChange)
        reduced.removeEventListener('change', update)
        if (pooledDom) {
          video.removeEventListener?.('loadedmetadata', onDomLoadedMetadata)
          video.removeEventListener?.('loadeddata', onDomLoadedData)
          video.removeEventListener?.('canplay', onDomCanPlay)
          video.removeEventListener?.('playing', onDomPlaying)
          video.removeEventListener?.('pause', onDomPause)
          video.removeEventListener?.('error', onDomError)
        }
        clearPreviewNotice(video)
        video.pause?.()
        if (pooledDom) {
          video.remove?.()
          if (ref.current === video) ref.current = null
          if (src && video.readyState >= 3 && pool) {
            video.removeAttribute?.('data-kode-power-paused')
            video.removeAttribute?.('data-kode-power-status')
            video.preload = 'metadata'
            if (pool.has(src)) {
              const prev = pool.get(src)
              if (prev?.timer !== undefined) clearTimeout(prev.timer)
              if (prev?.el !== video) releaseVideo(prev?.el)
              pool.delete(src)
            }
            while (pool.size >= poolMax) {
              const oldestKey = pool.keys().next().value
              const oldest = pool.get(oldestKey)
              if (oldest?.timer !== undefined) clearTimeout(oldest.timer)
              releaseVideo(oldest?.el)
              pool.delete(oldestKey)
            }
            const timer = typeof setTimeout === 'function'
              ? setTimeout(() => {
                const entry = pool.get(src)
                if (entry?.el === video) {
                  pool.delete(src)
                  releaseVideo(video)
                }
              }, poolTtlMs)
              : undefined
            timer?.unref?.()
            pool.set(src, { el: video, timer })
          } else {
            releaseVideo(video)
          }
        }
      }
    }, [src, animate, canReuseDom])
    const syncPlayback = () => {
      if (ref.current?.readyState >= 2) setReady(true)
      if (typeof syncRef.current === 'function') syncRef.current()
    }
    const revealAndSync = () => {
      setReady(true)
      if (typeof syncRef.current === 'function') syncRef.current()
    }
    const handleLoadedData = () => {
      onTimingRef.current?.('loadeddata', { readyState: ref.current?.readyState })
      revealAndSync()
    }
    const handleCanPlay = () => {
      onTimingRef.current?.('canplay', { readyState: ref.current?.readyState })
      setReady(true)
      if (typeof syncRef.current?.onCanPlay === 'function') syncRef.current.onCanPlay()
      else if (typeof syncRef.current === 'function') syncRef.current()
    }
    const handlePlaying = () => {
      if (syncRef.current?.onPlaying?.() === false) return
      setReady(true)
      setPlaying(true)
      setPlayError('')
      onTimingRef.current?.('playing', { readyState: ref.current?.readyState })
    }
    const handlePause = () => {
      setPlaying(false)
    }
    const handleError = () => {
      syncRef.current?.onError?.()
      const code = ref.current?.error?.code
      const kind = code ? `MediaError(${code})` : 'MediaError'
      setReady(false)
      setPlaying(false)
      setPlayError(kind)
      onTimingRef.current?.('video-error', { errorKind: kind, readyState: ref.current?.readyState })
      onFailureRef.current?.()
    }
    if (canReuseDom) {
      return h('span', { ref: anchorRef, hidden: true, 'aria-hidden': true })
    }
    const powerPauseStatus = powerPauseReason && typeof formatPowerMotionPauseMessage === 'function'
      ? formatPowerMotionPauseMessage(powerPauseReason)
      : ''
    return h('video', {
      ref,
      src,
      poster,
      muted: true,
      autoPlay: effectiveAutoPlay,
      loop: true,
      playsInline: true,
      preload: preloadMode,
      'aria-hidden': true,
      'data-frame-ready': ready || undefined,
      'data-playing': playing ? 'true' : 'false',
      'data-play-error': playError || undefined,
      'data-kode-power-paused': powerPauseReason ? 'true' : undefined,
      'data-kode-power-status': powerPauseStatus || undefined,
      title: powerPauseStatus || undefined,
      onLoadedMetadata: syncPlayback,
      onLoadedData: handleLoadedData,
      onCanPlay: handleCanPlay,
      onPlaying: handlePlaying,
      onPause: handlePause,
      onError: handleError,
    })
  }
  function sceneBackgroundOptions() {
    const vw = typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0
    const dpr = typeof window !== 'undefined' ? Math.min(2, Math.max(1, Number(window.devicePixelRatio) || 1)) : 1
    if (vw <= 0) return { width: 960, explicit: true }
    return { width: (vw * dpr) > 1280 ? 1280 : 960, explicit: true }
  }
  function localArtworkUrl(url, options) {
    const sized = options && typeof artworkMediaUrl === 'function' ? artworkMediaUrl(url, options) : url
    return sized && (transport ? transport.path(sized, 'local') : sized)
  }
  const VIDEO_FAILURE_REFRESH_COOLDOWN_MS = 30_000
  const videoFailureRefreshAt = new Map()
  function refreshAvatarsOnVideoFailure(src, now = Date.now()) {
    if (!src || typeof loadAvatars !== 'function') return false
    const last = videoFailureRefreshAt.get(src) ?? 0
    if (last > 0 && (now - last) < VIDEO_FAILURE_REFRESH_COOLDOWN_MS) return false
    if (videoFailureRefreshAt.size >= 32) {
      const oldest = videoFailureRefreshAt.keys().next().value
      if (oldest !== undefined) videoFailureRefreshAt.delete(oldest)
    }
    videoFailureRefreshAt.set(src, now)
    void loadAvatars({ force: true })
    return true
  }
  const MAX_SESSION_AVATAR_HINTS = 64
  const sessionAvatarHints = new Map()
  const sessionAvatarHintListeners = new Set()
  const nonEmptyAvatarId = value => (typeof value === 'string' && value.trim() ? value.trim() : null)
  function sessionAvatarHintKey(host, sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid) return null
    const h = typeof host === 'string' && host.trim() ? host.trim() : 'local'
    return `${h}\0${sid}`
  }
  function notifySessionAvatarHints() {
    for (const listener of sessionAvatarHintListeners) listener()
  }
  function setSessionAvatarHint(host, sessionId, avatarId, meta = null) {
    let h = host, sid = sessionId, id = avatarId, extra = meta
    if (host && typeof host === 'object') {
      h = host.host
      sid = host.sessionId
      id = host.avatarId
      extra = host
    }
    const key = sessionAvatarHintKey(h, sid)
    if (!key) return null
    const normalizedId = nonEmptyAvatarId(id)
    const partnerMain = Boolean(extra?.partnerMain)
    const botId = typeof extra?.botId === 'string' && extra.botId.trim() ? extra.botId.trim() : null
    if (!normalizedId && !partnerMain) {
      clearSessionAvatarHint(h, sid)
      return null
    }
    const entry = {
      host: typeof h === 'string' && h.trim() ? h.trim() : 'local',
      sessionId: String(sid).trim(),
      avatarId: normalizedId,
      partnerMain,
      ...(botId ? { botId } : {}),
      ...(typeof extra?.source === 'string' && extra.source ? { source: extra.source } : {}),
      updatedAt: Date.now(),
    }
    if (sessionAvatarHints.has(key)) sessionAvatarHints.delete(key)
    sessionAvatarHints.set(key, entry)
    while (sessionAvatarHints.size > MAX_SESSION_AVATAR_HINTS) {
      const oldest = sessionAvatarHints.keys().next().value
      if (oldest === undefined) break
      sessionAvatarHints.delete(oldest)
    }
    notifySessionAvatarHints()
    return entry
  }
  function getSessionAvatarHint(host, sessionId) {
    let h = host, sid = sessionId
    if (host && typeof host === 'object') { h = host.host; sid = host.sessionId }
    const key = sessionAvatarHintKey(h, sid)
    if (!key || !sessionAvatarHints.has(key)) return null
    const entry = sessionAvatarHints.get(key)
    sessionAvatarHints.delete(key)
    sessionAvatarHints.set(key, entry)
    return entry
  }
  function peekSessionAvatarHint(host, sessionId) {
    const key = sessionAvatarHintKey(host, sessionId)
    return key ? (sessionAvatarHints.get(key) ?? null) : null
  }
  function clearSessionAvatarHint(host, sessionId) {
    let h = host, sid = sessionId
    if (host && typeof host === 'object') { h = host.host; sid = host.sessionId }
    if (h === undefined && sid === undefined) {
      if (!sessionAvatarHints.size) return false
      sessionAvatarHints.clear()
      notifySessionAvatarHints()
      return true
    }
    const key = sessionAvatarHintKey(h, sid)
    if (!key || !sessionAvatarHints.has(key)) return false
    sessionAvatarHints.delete(key)
    notifySessionAvatarHints()
    return true
  }
  function prewarmWallpaperForAvatar(avatarId) {
    const id = nonEmptyAvatarId(avatarId)
    if (!id) return
    const mode = typeof backgroundDisplay === 'function' ? backgroundDisplay() : 'still'
    if (mode === 'off') return
    if (typeof avatarSnapshot === 'object' && avatarSnapshot) {
      if (!avatarSnapshot.loaded) {
        if (typeof loadAvatars === 'function') void loadAvatars()
        return
      }
      const artwork = typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(avatarSnapshot.avatars, id)
        : avatarSnapshot.avatars?.find?.(item => item.id === id || item.aliases?.includes(id))
      const posterUrl = localArtworkUrl(artwork?.background, typeof sceneBackgroundOptions === 'function' ? sceneBackgroundOptions() : undefined)
      if (posterUrl && typeof preloadDecodedImage === 'function') void preloadDecodedImage(posterUrl)
    }
  }
  const WALLPAPER_TIMING_STAGES = new Set([
    'session-opened',
    'avatar-library-ready',
    'video-src-set',
    'loadeddata',
    'canplay',
    'playing',
    'video-error',
  ])
  const WALLPAPER_TIMING_MODES = new Set(['off', 'still', 'motion'])
  const WALLPAPER_ERROR_KINDS = new Set([
    'AbortError',
    'NotAllowedError',
    'NotSupportedError',
    'MediaError',
    'PlayError',
  ])
  const MAX_WALLPAPER_TIMING_ENTRIES = 64
  let wallpaperTimingSeq = 0
  let activeWallpaperTiming = null
  function wallpaperNowMs() {
    return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()
  }
  function sanitizeWallpaperErrorKind(raw) {
    if (typeof raw !== 'string' || !raw) return undefined
    const mediaCode = /^MediaError\((\d+)\)$/.exec(raw.trim())
    if (mediaCode) return `MediaError(${mediaCode[1]})`
    const trimmed = raw.trim()
    return WALLPAPER_ERROR_KINDS.has(trimmed) ? trimmed : 'PlayError'
  }
  function isWallpaperUrlCacheLikely(url, deltaMs, immediateReady) {
    if (immediateReady) return true
    try {
      if (url && typeof globalThis.performance?.getEntriesByName === 'function') {
        const baseHref = globalThis.location?.href ?? globalThis.window?.location?.href
        let lookupUrl = url
        try {
          lookupUrl = new URL(url, baseHref).href
        } catch {}
        const entries = globalThis.performance.getEntriesByName(lookupUrl)
        const last = entries?.[entries.length - 1]
        if (last && typeof last.transferSize === 'number') {
          if (last.transferSize === 0 && (last.decodedBodySize > 0 || last.encodedBodySize > 0 || (typeof last.duration === 'number' && last.duration < 30))) return true
        }
      }
    } catch {}
    return typeof deltaMs === 'number' && deltaMs >= 0 && deltaMs <= 40
  }
  function ensureWallpaperTimingBuffer() {
    if (!Array.isArray(globalThis.__kodeWallpaperTiming)) globalThis.__kodeWallpaperTiming = []
    return globalThis.__kodeWallpaperTiming
  }
  function emitWallpaperTiming(active, stage, meta = {}) {
    if (!active || !WALLPAPER_TIMING_STAGES.has(stage)) return null
    const dedupeKey = stage === 'video-src-set' || stage === 'video-error'
      ? `${stage}:${active.srcEpoch}`
      : stage
    if (active.recorded.has(dedupeKey)) return null
    active.recorded.add(dedupeKey)
    const nowMs = wallpaperNowMs()
    const elapsedMs = Math.max(0, Math.round(nowMs - active.openedAtMs))
    if (meta.hintUsed) active.hintUsed = true
    if (meta.pooledHit) active.pooledHit = true
    if (stage === 'video-src-set') active.videoSrcSetAtMs = nowMs
    const isMediaStage = stage === 'loadeddata' || stage === 'canplay' || stage === 'playing'
    const pooledHit = typeof meta.pooledHit === 'boolean'
      ? meta.pooledHit
      : (isMediaStage && active.pooledHit ? true : undefined)
    let cacheLikely = typeof meta.cacheLikely === 'boolean' ? meta.cacheLikely : undefined
    if (cacheLikely === undefined && isMediaStage) {
      const deltaMs = active.videoSrcSetAtMs != null ? (nowMs - active.videoSrcSetAtMs) : undefined
      cacheLikely = isWallpaperUrlCacheLikely(meta.urlForCacheCheck, deltaMs, Boolean(meta.immediateReady || pooledHit))
    }
    const mode = WALLPAPER_TIMING_MODES.has(meta.mode) ? meta.mode : undefined
    const errorKind = stage === 'video-error' ? sanitizeWallpaperErrorKind(meta.errorKind) : undefined
    const entry = {
      navId: active.navId,
      stage,
      elapsedMs,
      pageMs: Math.max(0, Math.round(nowMs)),
      hintUsed: Boolean(active.hintUsed),
      hostKind: active.hostKind,
      ...(typeof cacheLikely === 'boolean' ? { cacheLikely } : {}),
      ...(typeof pooledHit === 'boolean' ? { pooledHit } : {}),
      ...(typeof meta.partnerMain === 'boolean' ? { partnerMain: meta.partnerMain } : active.partnerMain ? { partnerMain: true } : {}),
      ...(mode ? { mode } : {}),
      ...(Number.isInteger(meta.readyState) && meta.readyState >= 0 && meta.readyState <= 4 ? { readyState: meta.readyState } : {}),
      ...(errorKind ? { errorKind } : {}),
    }
    const buffer = ensureWallpaperTimingBuffer()
    buffer.push(entry)
    while (buffer.length > MAX_WALLPAPER_TIMING_ENTRIES) buffer.shift()
    try {
      const desktop = typeof window !== 'undefined' ? window.kodeDesktop : globalThis.window?.kodeDesktop
      if (typeof desktop?.reportWallpaperTiming === 'function') {
        desktop.reportWallpaperTiming({ ...entry })
      } else if (typeof desktop?.diagnostics?.record === 'function') {
        desktop.diagnostics.record('wallpaper-timing', { ...entry })
      }
    } catch {}
    return entry
  }
  function markWallpaperSessionOpened(host, sessionId, meta = {}) {
    const key = sessionAvatarHintKey(host, sessionId)
    if (!key) return null
    const nowMs = wallpaperNowMs()
    if (activeWallpaperTiming && activeWallpaperTiming.key === key && (nowMs - activeWallpaperTiming.openedAtMs) < 50 && !meta.force) {
      if (meta.hintUsed) activeWallpaperTiming.hintUsed = true
      if (meta.partnerMain) activeWallpaperTiming.partnerMain = true
      if (meta.pooledHit) activeWallpaperTiming.pooledHit = true
      return null
    }
    activeWallpaperTiming = {
      navId: ++wallpaperTimingSeq,
      key,
      openedAtMs: nowMs,
      videoSrcSetAtMs: null,
      lastVideoSrc: null,
      srcEpoch: 0,
      hintUsed: Boolean(meta.hintUsed),
      partnerMain: Boolean(meta.partnerMain),
      pooledHit: Boolean(meta.pooledHit),
      hostKind: (typeof host === 'string' && host.trim() && host.trim() !== 'local') ? 'remote' : 'local',
      recorded: new Set(),
    }
    return emitWallpaperTiming(activeWallpaperTiming, 'session-opened', meta)
  }
  function ensureWallpaperTimingSession(host, sessionId, meta = {}) {
    const key = sessionAvatarHintKey(host, sessionId)
    if (!key) return null
    if (!activeWallpaperTiming || activeWallpaperTiming.key !== key) {
      markWallpaperSessionOpened(host, sessionId, meta)
    } else if (meta.hintUsed) {
      activeWallpaperTiming.hintUsed = true
    }
    return activeWallpaperTiming
  }
  function recordWallpaperTimingFor(host, sessionId, stage, meta = {}) {
    const active = ensureWallpaperTimingSession(host, sessionId, meta)
    if (!active) return null
    if (stage === 'video-src-set') {
      const src = typeof meta.urlForCacheCheck === 'string' ? meta.urlForCacheCheck : ''
      if (src && src === active.lastVideoSrc && active.srcEpoch > 0) return null
      active.lastVideoSrc = src
      active.srcEpoch += 1
      active.pooledHit = Boolean(meta.pooledHit)
    }
    return emitWallpaperTiming(active, stage, meta)
  }
  function getWallpaperTimings() {
    return Array.isArray(globalThis.__kodeWallpaperTiming) ? globalThis.__kodeWallpaperTiming.slice() : []
  }
  function clearWallpaperTimings() {
    activeWallpaperTiming = null
    if (Array.isArray(globalThis.__kodeWallpaperTiming)) globalThis.__kodeWallpaperTiming.length = 0
  }
  function resolveSessionAvatarState({
    sessionId,
    host = 'local',
    row,
    data,
    bot,
    pa,
    roster,
    treeLinks,
    avatarRules,
    avatarRulesLoaded,
    avatars,
    hint,
  } = {}) {
    if (pa) {
      const paAvatarId = nonEmptyAvatarId(pa.avatar)
      return { avatarId: paAvatarId, authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'pa' }
    }
    const explicitSessionOverride = nonEmptyAvatarId(row?.avatar_id)
      ?? nonEmptyAvatarId(row?.avatarId)
      ?? nonEmptyAvatarId(data?.sessionAvatarId)
    if (explicitSessionOverride) {
      return { avatarId: explicitSessionOverride, authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'session-override' }
    }
    const isPartnerMain = Boolean(
      host === 'local' && bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId),
    )
    const rosterPending = host === 'local' && (!roster || roster.partial === true)
    if (isPartnerMain) {
      const partnerAvatarId = nonEmptyAvatarId(bot.avatar)
      if (partnerAvatarId) {
        return { avatarId: partnerAvatarId, authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'bot' }
      }
      if (rosterPending) {
        const hintId = nonEmptyAvatarId(hint?.avatarId)
        if (hintId) return { avatarId: hintId, authoritative: false, hintUsed: true, deferPartnerMain: false, source: 'hint-partner' }
        return { avatarId: null, authoritative: false, hintUsed: false, deferPartnerMain: true, source: 'partner-pending' }
      }
    } else if (host === 'local' && hint?.partnerMain && rosterPending) {
      const hintId = nonEmptyAvatarId(hint.avatarId)
      if (hintId) return { avatarId: hintId, authoritative: false, hintUsed: true, deferPartnerMain: false, source: 'hint-partner' }
      return { avatarId: null, authoritative: false, hintUsed: false, deferPartnerMain: true, source: 'partner-pending' }
    }
    const base = data?.currentProfile
    const explicitAvatarId = nonEmptyAvatarId(row?.agent?.avatar?.id) ?? nonEmptyAvatarId(base?.avatar?.id)
    if (explicitAvatarId) {
      return { avatarId: explicitAvatarId, authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'profile' }
    }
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
      const ruleAvatarId = nonEmptyAvatarId(ruleProfile?.avatar?.id)
      if (ruleAvatarId) {
        return { avatarId: ruleAvatarId, authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'rule' }
      }
    }
    const rulesSettled = avatarRulesLoaded !== false
    const partnerSettled = host !== 'local' || !hint?.partnerMain || !rosterPending
    const authoritativeSettled = Boolean(data) && rulesSettled && partnerSettled
    const hintAvatarId = nonEmptyAvatarId(hint?.avatarId)
    if (!authoritativeSettled && hintAvatarId) {
      return { avatarId: hintAvatarId, authoritative: false, hintUsed: true, deferPartnerMain: false, source: 'hint' }
    }
    return { avatarId: null, authoritative: authoritativeSettled, hintUsed: false, deferPartnerMain: false, source: 'none' }
  }
  const createGlassBackdrop = /* @glassBackdrop */ null
  const glassBackdrop = typeof createGlassBackdrop === 'function' ? createGlassBackdrop() : null
  const bodySceneMotionOwners = new Set()
  let bodySceneMotionClearTimer = null
  let bodySceneMotionClearKind = null
  function cancelBodySceneMotionClear(win) {
    if (bodySceneMotionClearTimer === null) return
    const handle = bodySceneMotionClearTimer
    const kind = bodySceneMotionClearKind
    bodySceneMotionClearTimer = null
    bodySceneMotionClearKind = null
    if (kind === 'raf') (win?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame)?.(handle)
    else (win?.clearTimeout ?? globalThis.clearTimeout)?.(handle)
  }
  function setBodySceneMotionActive(owner, active, doc = (typeof document !== 'undefined' ? document : null)) {
    if (!owner) return
    if (!active) bodySceneMotionOwners.delete(owner)
    const body = doc?.body ?? (typeof document !== 'undefined' ? document.body : null)
    if (!body) return
    const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    if (active) {
      cancelBodySceneMotionClear(win)
      bodySceneMotionOwners.add(owner)
      if (!body.hasAttribute('data-kode-scene-motion')) body.setAttribute('data-kode-scene-motion', '')
      return
    }
    if (bodySceneMotionOwners.size > 0 || bodySceneMotionClearTimer !== null) return
    const finalize = () => {
      bodySceneMotionClearTimer = null
      bodySceneMotionClearKind = null
      if (bodySceneMotionOwners.size === 0) body.removeAttribute('data-kode-scene-motion')
    }
    const raf = win?.requestAnimationFrame ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    if (typeof raf === 'function') {
      bodySceneMotionClearKind = 'raf'
      bodySceneMotionClearTimer = raf(finalize)
    } else {
      bodySceneMotionClearKind = 'timeout'
      bodySceneMotionClearTimer = setTimeout(finalize, 0)
    }
  }
  function ConversationBackground({ sessionId, sessions }) {
    const { data } = useDirectory(sessionId, sessions), library = useAvatarLibrary(), [display] = useBackgroundPreference(), directory = useWorkspaceDirectory()
    const host = (typeof transport === 'object' && transport?.current) || directory.current || 'local'
    const roster = useBotsData()
    useEffect(() => {
      if (host !== 'local' || roster || typeof refreshBots !== 'function') return
      void refreshBots()
    }, [host, sessionId, Boolean(roster)])
    const [, setHintTick] = useState(0)
    useEffect(() => {
      const onHint = () => setHintTick(value => value + 1)
      sessionAvatarHintListeners.add(onHint)
      return () => { sessionAvatarHintListeners.delete(onHint) }
    }, [])
    const readScenePowerPause = () => (typeof getPowerMotionPauseReason === 'function' ? getPowerMotionPauseReason() : '')
    const [powerPauseReason, setPowerPauseReason] = useState(readScenePowerPause)
    useEffect(() => {
      if (typeof watchMotion !== 'function') return
      const syncPower = () => {
        const next = readScenePowerPause()
        setPowerPauseReason(prev => (prev === next ? prev : next))
      }
      syncPower()
      return watchMotion(syncPower)
    }, [])
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host) : null
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : [])
    const useSceneLayoutEffect = typeof useLayoutEffect === 'function'
      ? useLayoutEffect
      : (typeof React === 'object' && typeof React?.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect)
    const useSceneRef = initial => (typeof useRef === 'function'
      ? useRef(initial)
      : useState(() => ({ current: initial }))[0])
    const [root, setRoot] = useState(() => {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
      try {
        const nodes = document.querySelectorAll('[data-conversation-content]')
        return nodes.length === 1 ? nodes[0] : null
      } catch {
        return null
      }
    })
    const rootRef = useSceneRef(root)
    rootRef.current = root
    const sessionSceneKey = `${host}\0${sessionId ?? ''}`
    const [displayedBg, setDisplayedBg] = useState(() => ({ sessionKey: sessionSceneKey, url: null }))
    const sameSessionDisplayed = displayedBg.sessionKey === sessionSceneKey ? displayedBg.url : null
    const row = directory.hosts?.find(item => item.id === host)?.sessions?.find(item => item.id === sessionId)
    const hostSessions = directory.hosts?.find(item => item.id === host)?.sessions
    const catalogById = sessions?.list?.getSnapshot?.()?.byId
    const paSummary = typeof usePaSummary === 'function' ? usePaSummary() : null
    const pa = host === 'local' && typeof resolvePaSessionSubject === 'function'
      ? resolvePaSessionSubject(sessionId, { host, summary: paSummary, catalogById, row, directorySessions: hostSessions, roster, treeLinks })
      : null
    const bot = host === 'local' && typeof botOfSession === 'function' ? botOfSession(roster, sessionId, catalogById, treeLinks) : undefined
    const isPartnerMain = Boolean(host === 'local' && bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const botsSnapForHint = typeof botsStore === 'object'
      ? botsStore?.getSnapshot?.()
      : (roster ? { data: roster, error: '' } : { data: null, error: '' })
    const partnerTopbarHint = host === 'local' && typeof resolvePartnerTopbarHint === 'function'
      ? resolvePartnerTopbarHint(sessionId, { local: true, botsSnap: botsSnapForHint, paSummary, matched: pa ?? bot })
      : null
    const isPartnerTopbarExpected = Boolean(host === 'local' && (pa || bot || partnerTopbarHint))
    const hint = peekSessionAvatarHint(host, sessionId)
    const avatarState = resolveSessionAvatarState({
      sessionId,
      host,
      row,
      data,
      bot,
      pa,
      roster,
      treeLinks,
      avatarRules: avatarRules?.rules,
      avatarRulesLoaded: avatarRules ? avatarRules.loaded : undefined,
      avatars: library.avatars,
      hint,
    })
    const avatarId = avatarState.avatarId
    const effectivePartnerMain = Boolean(isPartnerMain || (host === 'local' && hint?.partnerMain && (!roster || roster.partial === true)))
    useSceneLayoutEffect(() => {
      ensureWallpaperTimingSession(host, sessionId, {
        hintUsed: avatarState.hintUsed,
        partnerMain: effectivePartnerMain,
        mode: display,
      })
    }, [host, sessionId])
    useSceneLayoutEffect(() => {
      if (!library.loaded) return
      const active = ensureWallpaperTimingSession(host, sessionId, {
        hintUsed: avatarState.hintUsed,
        partnerMain: effectivePartnerMain,
        mode: display,
      })
      const deltaMs = active ? (wallpaperNowMs() - active.openedAtMs) : 0
      recordWallpaperTimingFor(host, sessionId, 'avatar-library-ready', {
        hintUsed: avatarState.hintUsed,
        partnerMain: effectivePartnerMain,
        mode: display,
        cacheLikely: deltaMs <= 20,
      })
    }, [host, sessionId, Boolean(library.loaded)])
    useEffect(() => {
      if (!avatarState.authoritative) return
      const existing = peekSessionAvatarHint(host, sessionId)
      if (avatarState.avatarId) {
        if (existing && (existing.avatarId !== avatarState.avatarId || existing.partnerMain !== isPartnerMain)) {
          setSessionAvatarHint(host, sessionId, avatarState.avatarId, {
            partnerMain: isPartnerMain,
            botId: bot?.id,
            source: 'authoritative',
          })
        }
      } else if (existing) {
        clearSessionAvatarHint(host, sessionId)
      }
    }, [host, sessionId, avatarState.authoritative, avatarState.avatarId, isPartnerMain, bot?.id])
    const artwork = display !== 'off' && avatarId
      ? (typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(library.avatars, avatarId)
        : library.avatars.find(item => item.id === avatarId || item.aliases?.includes(avatarId)))
      : null
    useEffect(() => {
      if (host !== 'local' || !sessionId || !library.loaded || !avatarState.authoritative) return
      if (typeof updatePartnerTopbarHintScene === 'function') {
        updatePartnerTopbarHintScene(sessionId, Boolean(artwork?.background || artwork?.backgroundVideo), 'local')
      }
    }, [host, sessionId, Boolean(library.loaded), avatarState.authoritative, Boolean(artwork?.background || artwork?.backgroundVideo)])
    const background = localArtworkUrl(artwork?.background, typeof sceneBackgroundOptions === 'function' ? sceneBackgroundOptions() : undefined), video = localArtworkUrl(artwork?.backgroundVideo)
    useEffect(() => {
      if (!background) {
        setDisplayedBg(prev => (prev.sessionKey === sessionSceneKey && prev.url === null ? prev : { sessionKey: sessionSceneKey, url: null }))
        return
      }
      const alreadyDecoded = typeof decodedImageUrls !== 'undefined' && decodedImageUrls.has(background)
      if (displayedBg.sessionKey !== sessionSceneKey || !sameSessionDisplayed || sameSessionDisplayed === background || alreadyDecoded || typeof Image !== 'function' || typeof preloadDecodedImage !== 'function') {
        setDisplayedBg(prev => (prev.sessionKey === sessionSceneKey && prev.url === background ? prev : { sessionKey: sessionSceneKey, url: background }))
        return
      }
      let active = true
      void preloadDecodedImage(background).then(() => {
        if (active) setDisplayedBg({ sessionKey: sessionSceneKey, url: background })
      })
      return () => { active = false }
    }, [sessionSceneKey, background])
    const activeBackground = !background ? null : (sameSessionDisplayed ?? background)
    const anchorRef = useCallback(node => {
      if (!node) return
      const next = node.closest?.('[data-conversation-content]') ?? null
      if (next !== rootRef.current) {
        rootRef.current = next
        setRoot(next)
      }
    }, [])
    useSceneLayoutEffect(() => {
      if (!root) return
      if (typeof syncReadingMaskDom === 'function') syncReadingMaskDom(readingMaskPreference(), root.ownerDocument)
      if (!activeBackground && !video) {
        root.style.removeProperty('--kode-scene-image')
        root.removeAttribute('data-kode-scene')
        return
      }
      root.setAttribute('data-kode-scene', '')
      const owner = root.ownerDocument
      const view = owner?.defaultView
      const applySceneImage = () => {
        if (activeBackground) root.style.setProperty('--kode-scene-image', `url(${JSON.stringify(activeBackground)})`)
        else root.style.removeProperty('--kode-scene-image')
      }
      // CSS background requests started during navigation can delay window load.
      if (activeBackground && view && owner.readyState !== 'complete') {
        view.addEventListener('load', applySceneImage, { once: true })
        return () => { view.removeEventListener('load', applySceneImage) }
      }
      applySceneImage()
    }, [root, activeBackground, video])
    const showVideo = root && video && !avatarState.deferPartnerMain && (display === 'motion' || !activeBackground)
    const scenePowerPaused = Boolean(showVideo && display === 'motion' && powerPauseReason)
    const scenePowerStatus = scenePowerPaused && typeof formatPowerMotionPauseMessage === 'function'
      ? formatPowerMotionPauseMessage(powerPauseReason)
      : ''
    const sceneMotionActive = Boolean(showVideo && display === 'motion' && !scenePowerPaused)
    const motionOwnerRef = useSceneRef(null)
    if (!motionOwnerRef.current) motionOwnerRef.current = {}
    const activeBackgroundRef = useSceneRef(activeBackground)
    activeBackgroundRef.current = activeBackground
    const glassControllerRef = useSceneRef(null)
    useSceneLayoutEffect(() => {
      if (!root) return
      const doc = root.ownerDocument
      if (sceneMotionActive) {
        root.setAttribute('data-kode-scene-motion', '')
        if (typeof setBodySceneMotionActive === 'function') setBodySceneMotionActive(motionOwnerRef.current, true, doc)
      } else {
        root.removeAttribute('data-kode-scene-motion')
        if (typeof setBodySceneMotionActive === 'function') setBodySceneMotionActive(motionOwnerRef.current, false, doc)
      }
      if (scenePowerPaused) root.setAttribute('data-kode-power-paused', 'true')
      else root.removeAttribute('data-kode-power-paused')
    }, [root, sceneMotionActive, scenePowerPaused])
    useSceneLayoutEffect(() => {
      if (!root) return
      if (isPartnerTopbarExpected) {
        if (root.getAttribute?.('data-kode-topbar-hint') !== 'partner') root.setAttribute?.('data-kode-topbar-hint', 'partner')
      } else if (root.hasAttribute?.('data-kode-topbar-hint')) {
        root.removeAttribute?.('data-kode-topbar-hint')
      }
    }, [root, isPartnerTopbarExpected])
    useSceneLayoutEffect(() => {
      if (!root) return
      const doc = root.ownerDocument
      return () => {
        root.style.removeProperty('--kode-scene-image')
        root.removeAttribute('data-kode-scene')
        root.removeAttribute('data-kode-scene-motion')
        root.removeAttribute('data-kode-power-paused')
        root.removeAttribute('data-kode-topbar-hint')
        if (typeof setBodySceneMotionActive === 'function') setBodySceneMotionActive(motionOwnerRef.current, false, doc)
      }
    }, [root])
    useEffect(() => {
      if (!root || !sceneMotionActive || typeof glassBackdrop === 'undefined' || !glassBackdrop) return undefined
      const controller = glassBackdrop.createController({ root })
      glassControllerRef.current = controller
      controller.installObservers(() => ({
        video: root.querySelector?.('.kode-scene-video video') ?? null,
        posterUrl: activeBackgroundRef.current,
      }))
      return () => {
        if (glassControllerRef.current === controller) glassControllerRef.current = null
        controller.dispose()
      }
    }, [root, sceneMotionActive])
    useEffect(() => {
      if (!root || !sceneMotionActive) return
      const controller = glassControllerRef.current
      if (!controller) return
      const videoEl = root.querySelector?.('.kode-scene-video video') ?? null
      void controller.capture({ video: videoEl, posterUrl: activeBackground })
    }, [root, sceneMotionActive, activeBackground, video])
    const activeNavId = typeof activeWallpaperTiming === 'object' && activeWallpaperTiming?.key === sessionSceneKey
      ? activeWallpaperTiming.navId
      : undefined
    useSceneLayoutEffect(() => {
      if (!showVideo || !video) return
      recordWallpaperTimingFor(host, sessionId, 'video-src-set', {
        hintUsed: avatarState.hintUsed,
        partnerMain: effectivePartnerMain,
        mode: display,
        urlForCacheCheck: video,
      })
    }, [host, sessionId, activeNavId, Boolean(showVideo), video])
    const handleVideoTiming = useCallback((stage, detail = {}) => {
      if (stage === 'loadeddata' && glassControllerRef.current) {
        const videoEl = rootRef.current?.querySelector?.('.kode-scene-video video') ?? null
        void glassControllerRef.current.capture({ video: videoEl, posterUrl: activeBackgroundRef.current })
      }
      if (video) {
        recordWallpaperTimingFor(host, sessionId, 'video-src-set', {
          hintUsed: avatarState.hintUsed,
          partnerMain: effectivePartnerMain,
          mode: display,
          urlForCacheCheck: video,
        })
      }
      recordWallpaperTimingFor(host, sessionId, stage, {
        ...detail,
        hintUsed: avatarState.hintUsed,
        partnerMain: effectivePartnerMain,
        mode: display,
        urlForCacheCheck: video,
      })
    }, [host, sessionId, avatarState.hintUsed, effectivePartnerMain, display, video])
    const handleVideoFailure = useCallback(() => {
      if (!video || typeof refreshAvatarsOnVideoFailure !== 'function') return
      refreshAvatarsOnVideoFailure(video)
    }, [video])
    return h(React.Fragment, null,
      h('span', { ref: anchorRef, hidden: true, 'aria-hidden': true }),
      showVideo && createPortal(h('div', {
        className: 'kode-scene-video',
        'data-scene-mode': display === 'motion' ? 'motion' : 'still',
        'data-kode-power-paused': scenePowerPaused ? 'true' : undefined,
        'data-kode-power-status': scenePowerStatus || undefined,
        'aria-hidden': true,
      },
        h(BackgroundVideo, { key: video, src: video, poster: activeBackground, animate: display === 'motion', reuse: true, sessionId: sessionSceneKey, navId: activeNavId, onTiming: handleVideoTiming, onFailure: handleVideoFailure })), root))
  }
  function ConversationSessionHost({ native, sessions, ...props }) {
    const hookSessionId = props.useSession?.(state => state?.sessionId ?? state?.id)
    const sessionId = props.sessionId ?? hookSessionId
    return h(React.Fragment, null,
      h(BotSettingsViewBridge, { ...props, native }),
      sessionId && h(ConversationBackground, { sessionId, sessions }))
  }
  function resolveSessionAvatarId(params = {}) {
    return resolveSessionAvatarState(params).avatarId
  }
