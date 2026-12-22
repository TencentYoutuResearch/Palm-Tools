  const API = '/api/kode/agents', MAX_STORES = 64, stores = new Map()
  const startupRetryDelays = [250, 500, 1000, 2000, 4000, 8000]
  let stagedAgent, transport, avatarContext, requestNativeRename, routedRename
  let openingSession = false
  const openingListeners = new Set()
  const sessionOpening = {
    subscribe(listener) { openingListeners.add(listener); return () => openingListeners.delete(listener) },
    getSnapshot: () => openingSession,
    set(value) {
      if (openingSession === value) return
      openingSession = value
      for (const listener of openingListeners) listener()
    },
  }
  let RemoteRenderBoundary
  function renderRemoteBoundary(props, child) {
    RemoteRenderBoundary ??= class extends React.Component {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      componentDidCatch(error, info) {
        console.error('Remote render failed', error?.stack, info.componentStack)
      }
      componentDidUpdate(previous) {
        if (this.state.failed && previous.resetValue !== this.props.resetValue) this.setState({ failed: false })
      }
      render() {
        if (!this.state.failed) return this.props.children
        if (this.props.fallback !== undefined) return this.props.fallback
        return h('div', { className: 'kode-remote-empty', role: 'alert' },
          h('p', null, '远端会话显示失败。'),
          h(Button, { onClick: () => this.setState({ failed: false }) }, '重试'))
      }
    }
    return h(RemoteRenderBoundary, props, child)
  }
  function ConversationNavigation({ native, ...props }) {
    const loading = useSyncExternalStore(sessionOpening.subscribe, sessionOpening.getSnapshot)
    const devicesSnap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
    const hostState = typeof useTransportHostState === 'function' ? useTransportHostState() : undefined
    const target = useSyncExternalStore(sharedStore.subscribe, sharedStore.getSnapshot)
    if (devicesSnap.activeDeviceId) {
      const device = activeDirectoryDevice(devicesSnap)
      const state = activeDeviceState(devicesSnap)
      const session = target?.deviceId === device.device_id
        ? (devicesSnap.sessions.find(row => row.id === target.sessionId) ?? target.session) : undefined
      const body = session
        ? renderRemoteBoundary({ key: `remote:${device.device_id}:${session.id}` },
          h(RemoteDeviceConversation, { device, state, session, sessions: devicesSnap.sessions }))
        : h(RemoteDeviceEmptyState, { device, state })
      return h('div', { className: 'kode-conversation-navigation' },
        h('div', { className: 'kode-conversation-body' }, body))
    }
    if (typeof isRemoteDeviceScope === 'function' && isRemoteDeviceScope(devicesSnap, hostState) && target?.kind === 'remote-device' && target.session) {
      const device = devicesSnap.devices.find(row => row.device_id === target.deviceId)
      if (device) return h('div', { className: 'kode-conversation-navigation' },
        h('div', { className: 'kode-conversation-body' },
          renderRemoteBoundary({ key: `remote:${device.device_id}:${target.sessionId}` },
            h(RemoteDeviceConversation, { device, state: directoryDeviceState(device, devicesSnap), session: target.session, sessions: [target.session] }))))
    }
    return h('div', { className: 'kode-conversation-navigation' },
      h('div', { className: 'kode-conversation-body', 'aria-busy': loading, inert: loading || undefined }, h(native, props)),
      loading && h('div', { className: 'kode-conversation-loading', role: 'status' },
        h(IconLoadingOutlineRegular, { size: 18, 'aria-hidden': true }), '加载中…'))
  }
  function RoutedRenameDialog({ native, renameSession, settleSessionRename, ...props }) {
    const rename = async (id, title) => {
      const target = routedRename
      if (target?.id !== id) return renameSession(id, title)
      await projectCall({ action: 'host-operation', id: target.hostId, operation: 'rename-session', args: { sessionId: target.sessionId, title } })
      void refreshWorkspaceDirectory()
    }
    return h(native, { ...props, renameSession: rename, settleSessionRename: () => { routedRename = undefined; settleSessionRename() } })
  }
  function wrapSlot(ctx, name, match, render) {
    ctx.slots.inject(name, () => {
      let entry, native, wrapped
      const restore = () => { if (entry && entry.component === wrapped) entry.component = native }
      const install = () => {
        const source = ctx.slots.entries(name).find(match)
        if (!source || source === entry) return
        restore()
        entry = source
        native = source.component
        wrapped = render(native)
        source.component = wrapped
      }
      const unsubscribe = ctx.slots.subscribe(name, install)
      install()
      return () => { unsubscribe(); restore() }
    })
  }
  const fetchHost = async (url, options, host) => {
    if (transport) return transport.fetch(url, options, host)
    if (host && host !== 'local') throw new Error('SSH 主机连接尚未就绪，请重试。')
    return fetch(url, options)
  }
  const switchHost = (id, target) => { if (!transport) throw new Error('Kode 主机传输插件尚未就绪。'); return transport.select(id, target) }
  async function call(body, sessionId, refresh = false, host, configurationOnly = false, profileId, modelHint, profilesOnly = false, metadataOnly = false) {
    const response = await fetchHost(body ? API : `${API}?session_id=${encodeURIComponent(sessionId ?? '')}${refresh ? '&refresh=1' : ''}${configurationOnly ? '&configuration=1' : ''}${profileId ? `&profile_id=${encodeURIComponent(profileId)}` : ''}${modelHint ? `&model_hint=${encodeURIComponent(modelHint)}` : ''}${profilesOnly ? '&profiles_only=1' : ''}${metadataOnly ? '&metadata=1' : ''}`, {
      credentials: 'same-origin', cache: 'no-store', method: body ? 'POST' : 'GET',
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }, host)
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '操作失败，请重试。')
    return value
  }
  async function nativeSessionRequest(host, { profileId, cursor, input, signal }) {
    const path = '/api/kode/native-sessions'
    const query = new URLSearchParams({ profile_id: profileId ?? '' })
    if (cursor) query.set('cursor', cursor)
    const response = await fetchHost(input ? path : `${path}?${query}`, {
      credentials: 'same-origin', cache: 'no-store', signal,
      ...(input ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) } : {}),
    }, host)
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '无法读取原生会话，请重试。')
    return value
  }
  async function saveDefaultAgent(host, profile) {
    return directory(undefined, host, true).operate({ action: 'set-default', profileId: profile?.id ?? null })
  }
  // A cold model probe is no longer on the startup path: the host answers
  // with its cached catalog and `modelsPending`, then finishes the probe in
  // the background. Poll that store until the complete catalog arrives.
  const modelPolls = new WeakMap()
  function followModelsPending(store, data) {
    if (!data?.modelsPending || modelPolls.has(store)) return
    let attempts = 0
    const timer = setInterval(() => {
      if (++attempts > 12 || !store.getSnapshot().data?.modelsPending) {
        clearInterval(timer); modelPolls.delete(store); return
      }
      void store.load()
    }, 1500)
    timer.unref?.()
    modelPolls.set(store, timer)
  }
  function directory(id, host = transport?.current ?? 'local', configurationOnly = false, profileId, modelHint, profilesOnly = false) {
    if (modelHint === true) { profilesOnly = true; modelHint = undefined }
    const key = `${host}:${profilesOnly ? `profiles:${id ?? ''}` : configurationOnly ? `settings:${profileId ?? ''}` : id ?? ''}${modelHint ? `/model/${encodeURIComponent(modelHint)}` : ''}`
    if (stores.has(key)) {
      const existing = stores.get(key)
      stores.delete(key)
      stores.set(key, existing)
      return existing
    }
    {
      let snapshot = { data: undefined, busy: false, error: '' }, pending, revision = 0, loadedAt = 0
      const listeners = new Set(), publish = patch => { snapshot = { ...snapshot, ...patch }; for (const fn of listeners) fn() }
      // A fast startup can publish the default model before this conversation's
      // projection arrives. The owner-local journal restores that choice for the
      // first paint; the Host's authoritative selection later replaces it. Both
      // paths are synchronous or background work, never a startup await.
      let confirmationTimer, confirmationAttempts = 0
      const stopConfirmation = () => { confirmationAttempts = 0; if (confirmationTimer) { clearTimeout(confirmationTimer); confirmationTimer = undefined } }
      const confirmSelection = () => {
        if (confirmationTimer || confirmationAttempts >= 2) return
        confirmationAttempts++
        confirmationTimer = setTimeout(() => {
          confirmationTimer = undefined
          const current = store.getSnapshot().data?.selection
          if (typeof current?.provider === 'string' && current.provider.startsWith('kode-agent-') && current.model) { stopConfirmation(); return }
          void store.load()
        }, confirmationAttempts === 1 ? 1200 : 2500)
        confirmationTimer.unref?.()
      }
      const reconcileSelection = data => {
        if (!data || configurationOnly || profilesOnly) return data
        const target = data.binding?.profileId ?? data.currentProfile?.id ?? data.selectedProfileId
        // Any native route from the Host is authoritative, including `default`:
        // a deliberate default must not inherit another conversation's model.
        const route = data.selection
        if (typeof route?.provider === 'string' && route.provider.startsWith('kode-agent-') && typeof route.model === 'string' && route.model) {
          const authoritative = kodeSelectionRoute(route)
          if (authoritative) saveKodeModelSelection(host, id, target, authoritative)
          else forgetKodeModelSelection(host, id)
          stopConfirmation()
          return data
        }
        const remembered = readKodeModelSelection(host, id, target)
        if (!remembered) return data
        confirmSelection()
        return { ...data,
          selection: { provider: remembered.provider, model: remembered.model, ...(remembered.reasoningEffort ? { reasoningEffort: remembered.reasoningEffort } : {}) },
          ...(data.fast === undefined && typeof remembered.fast === 'boolean' ? { fast: remembered.fast } : {}) }
      }
      const publishSelection = data => { loadedAt = Date.now(); publish({ data: reconcileSelection(data), error: '' }) }
      const store = {
        subscribe: fn => {
          listeners.add(fn)
          return () => {
            listeners.delete(fn)
            if (!listeners.size) pruneDirectoryStores()
          }
        },
        getSnapshot: () => snapshot,
        hasSubscribers: () => listeners.size > 0,
        dispose() {
          stopConfirmation()
          const poll = typeof modelPolls !== 'undefined' ? modelPolls.get(store) : undefined
          if (poll !== undefined) { clearInterval(poll); modelPolls.delete(store) }
        },
        refreshIfObserved() { if (listeners.size) void store.load() },
        load: (options = false) => {
          const opts = typeof options === 'object' && options !== null ? options : { refresh: Boolean(options) }
          const refresh = Boolean(opts.refresh), silent = Boolean(opts.silent), maxAgeMs = Number(opts.maxAgeMs) || 0
          if (!refresh && maxAgeMs > 0 && snapshot.data && !snapshot.data.modelsPending && loadedAt > 0 && (Date.now() - loadedAt) < maxAgeMs) {
            return Promise.resolve()
          }
          return pending ??= (async () => {
            const ticket = ++revision
            const delays = host === 'local' && !snapshot.data ? startupRetryDelays : []
            try {
              for (let attempt = 0; ticket === revision; attempt++) {
                try {
                  // The home picker and existing conversations can display Agent
                  // metadata while a cold CLI model probe runs independently.
                  if (!configurationOnly && !profilesOnly && !refresh && !snapshot.data) {
                    const metadata = await call(undefined, id, false, host, false, undefined, undefined, false, true)
                    if (ticket === revision && metadata.modelsPending) {
                      publishSelection(metadata)
                      if (typeof markDshStartup === 'function') markDshStartup(id ? 'session-agent-metadata-loaded' : 'default-agent-metadata-loaded')
                      followModelsPending(store, metadata)
                    } else if (ticket === revision) {
                      // Older hosts or warm local caches already return full data.
                      publishSelection(metadata)
                      if (typeof markDshStartup === 'function') markDshStartup(id ? 'session-agent-model-loaded' : 'default-agent-model-loaded')
                      break
                    }
                  }
                  const data = await call(undefined, id, refresh, host, configurationOnly, profileId, modelHint)
                  if (ticket === revision) { publishSelection(data); if (!configurationOnly && !profilesOnly && typeof markDshStartup === 'function') markDshStartup(id ? 'session-agent-model-loaded' : 'default-agent-model-loaded'); followModelsPending(store, data) }
                  break
                } catch (error) {
                  // Desktop can serve the page before the Kode Agent route is mounted.
                  if (error.code !== 'KODE_SERVICE_UPDATE_REQUIRED' || attempt >= delays.length) throw error
                  await new Promise(resolve => setTimeout(resolve, delays[attempt]))
                }
              }
            } catch (error) { if (ticket === revision && !(silent && snapshot.data)) publish({ error: error.message }) }
            finally { pending = undefined }
          })()
        },
        operate: async body => {
          if (snapshot.busy) return
          publish({ busy: true, error: '' })
          try {
            const result = await call(body, id, false, host)
            if (body.action === 'select' && body.model && body.profileId) {
              // Record the choice before the Host's cold directory can answer
              // with its global default. A failed selection never gets here.
              saveKodeModelSelection(host, body.sessionId ?? id, body.profileId,
                { provider: `kode-agent-${body.profileId}`, model: body.model, ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}) })
            }
            if (result.rebound) await restoreReboundSession(id, host)
            await pending
            await store.load()
            if (['save', 'remove', 'set-default', 'set-default-model', 'set-session-isolation'].includes(body.action)) for (const other of stores.values()) if (other !== store) other.refreshIfObserved()
            return result
          } catch (error) { publish({ error: error.message }); throw error }
          finally { publish({ busy: false }) }
        },
      }
      stores.set(key, store)
      pruneDirectoryStores(key)
      return store
    }
  }
  function pruneDirectoryStores(protectedKey) {
    const limit = typeof MAX_STORES === 'number' && MAX_STORES > 0 ? MAX_STORES : 64
    if (stores.size <= limit) return
    for (const [candidateKey, candidateStore] of stores) {
      if (stores.size <= limit) break
      if (candidateKey === protectedKey) continue
      if (candidateStore?.hasSubscribers?.()) continue
      stores.delete(candidateKey)
      candidateStore?.dispose?.()
    }
  }
  const catalogBlank = (sessions, id) => sessions.list.getSnapshot().byId[id]?.blank === true
  // Promoting a Session's Agent disposes and resumes that Session on the Host, which relays its removal
  // and its re-adding. dsh alpha.3 only flags the resident client Session `removed` and never clears the
  // flag, so its composer stays disabled until every reference (the right sidebar holds one) is gone.
  // Releasing and reopening the main view cannot repair that. Both relays arrive before the selection
  // answers, so the flag is cleared here and dsh's own rebuild after an address replacement republishes it.
  async function restoreReboundSession(id, host) {
    if ((transport?.current ?? 'local') !== host) return
    const sessions = avatarContext.sessions
    const session = sessions.binding?.(id)?.session
    if (!session?.getSnapshot?.().removed) return
    // In DSH 0.2.3-alpha.4, handleSessionRemoved also deletes the projection store
    // from SessionManager. Reattach the resident Session's store so live projection
    // frames (including inbox queue rows) continue to reach it after promotion.
    const stores = sessions.manager?.projectionStores
    if (typeof stores?.get === 'function' && typeof stores?.set === 'function' && session.projections && stores.get(id) !== session.projections) {
      stores.set(id, session.projections)
    }
    session.removed = false
    await session.resync?.()
  }
