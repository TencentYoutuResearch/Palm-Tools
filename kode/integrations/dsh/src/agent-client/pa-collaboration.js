  function normalizePaActivityStatus(status) {
    const key = String(status ?? '').trim().toLowerCase()
    const map = {
      running: '运行中',
      in_progress: '进行中',
      contacting: '联络中',
      dispatched: '已派单',
      active: '运行中',
      working: '运行中',
      waiting: '等待中',
      queued: '排队中',
      pending: '派单中',
    }
    return map[key] || (status ? String(status) : '运行中')
  }

  function collectPaInFlightActivity(devices) {
    const list = Array.isArray(devices) ? devices : []
    const terminal = new Set(['done', 'completed', 'cancelled', 'closed', 'failed', 'error', 'idle'])
    const contacts = []
    const tasks = []
    const seenSessions = new Set()
    const seenIds = new Set()

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const rawContacts = Array.isArray(device.active_contacts) ? device.active_contacts : []
      for (const c of rawContacts) {
        if (!c || typeof c !== 'object') continue
        const status = String(c.status ?? 'running').trim().toLowerCase()
        if (terminal.has(status)) continue
        const sessionId = normalizePaSessionId(c.target_session_id) ?? normalizePaSessionId(c.messaging_session_id)
        const jumpSessionId = typeof resolveTaskSessionId === 'function' ? resolveTaskSessionId(c) : sessionId
        const id = String(c.dispatch_id || `${deviceId}:${c.bot_id || c.bot_name}:${sessionId || contacts.length}`)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        if (sessionId) seenSessions.add(sessionId)
        const resolvedTitle = typeof resolveTaskSessionTitle === 'function'
          ? resolveTaskSessionTitle(c, c.summary)
          : String(c.summary ?? '').trim()
        const liveStatus = typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(c) : null
        contacts.push({
          id,
          kind: 'contact',
          botId: String(c.bot_id ?? ''),
          botName: String(c.bot_name || c.bot_id || '伙伴'),
          deviceId: String(c.device_id || deviceId),
          summary: resolvedTitle || String(c.summary ?? '').trim(),
          sessionTitle: String(c.session_title ?? '').trim(),
          status,
          statusLabel: liveStatus?.label || normalizePaActivityStatus(status),
          liveStatus,
          sessionId,
          jumpSessionId: jumpSessionId || sessionId,
          requestedCwd: typeof extractRequestedCwd === 'function' ? extractRequestedCwd(c) : '',
          updatedAtMs: Number(c.updated_at_ms) || 0,
        })
      }
    }

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const rawTasks = Array.isArray(device.partner_tasks) ? device.partner_tasks : []
      for (const t of rawTasks) {
        if (!t || typeof t !== 'object' || t.idle) continue
        const status = String(t.status ?? 'running').trim().toLowerCase()
        if (terminal.has(status)) continue
        const sessionId = normalizePaSessionId(t.session_id) ?? normalizePaSessionId(t.messaging_session_id)
        const jumpSessionId = typeof resolveTaskSessionId === 'function' ? resolveTaskSessionId(t) : sessionId
        if (sessionId && seenSessions.has(sessionId)) continue
        const id = String(t.task_id || `${deviceId}:${t.label}:${sessionId || tasks.length}`)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        const resolvedTitle = typeof resolveTaskSessionTitle === 'function'
          ? resolveTaskSessionTitle(t, t.label)
          : String(t.label ?? '').trim()
        const liveStatus = typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(t) : null
        tasks.push({
          id,
          kind: 'task',
          botId: String(t.bot_id ?? ''),
          botName: String(t.bot_name || t.label || '伙伴'),
          deviceId: String(t.device_id || deviceId),
          summary: resolvedTitle || String(t.label ?? '').trim(),
          sessionTitle: String(t.session_title ?? '').trim(),
          status,
          statusLabel: liveStatus?.label || normalizePaActivityStatus(status),
          liveStatus,
          sessionId,
          jumpSessionId: jumpSessionId || sessionId,
          requestedCwd: typeof extractRequestedCwd === 'function' ? extractRequestedCwd(t) : '',
          updatedAtMs: Number(t.updated_at_ms) || 0,
        })
      }
    }

    contacts.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    tasks.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const items = [...contacts, ...tasks]
    for (const item of items) item.summary = item.summary.replace(/\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b/gi, '').replace(/^\s*请只读核对\s*[:：]?\s*/, '').trim()
    return {
      contacts,
      tasks,
      items,
      primary: items[0] ?? null,
      totalCount: items.length,
    }
  }

  // The 24h collaboration trail deliberately keeps terminal states: the
  // in-flight collector above stays reserved for sidebar status dots.
  const PA_COLLAB_KINDS = new Set(['dispatch', 'return_to_partner', 'delivery_review', 'orchestration_nudge', 'receipt'])
  const PA_COLLAB_WINDOW_MS = 24 * 60 * 60 * 1000

  function collectPaCollabTimeline(paState, now = Date.now()) {
    const lists = [paState?.recent_collabs]
    for (const device of [...(Array.isArray(paState?.devices) ? paState.devices : []),
      ...(Array.isArray(paState?.snapshot?.devices) ? paState.snapshot.devices : [])]) {
      lists.push(device?.recent_collabs)
    }
    const seen = new Set()
    const rows = []
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const updatedAtMs = Number(raw.updated_at_ms ?? raw.timestamp_ms) || 0
        if (updatedAtMs && (now - updatedAtMs > PA_COLLAB_WINDOW_MS || updatedAtMs - now > 60_000)) continue
        const id = String(raw.id ?? raw.entity_key ?? '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const kind = PA_COLLAB_KINDS.has(String(raw.collab_kind)) ? String(raw.collab_kind) : 'receipt'
        rows.push({
          id,
          entityKey: `collab:${id}`,
          kind,
          state: String(raw.state ?? raw.status ?? 'in_progress'),
          botId: String(raw.bot_id ?? ''),
          botName: String(raw.bot_name ?? raw.bot_id ?? '').trim(),
          deviceId: String(raw.device_id ?? ''),
          mode: String(raw.mode ?? 'task'),
          dispatchId: raw.dispatch_id || null,
          summary: String(raw.task_title || raw.summary || '').replace(/task-[0-9a-f]{24,}/gi, '').replace(/^\s*请只读核对\s*[:：]?\s*/, '').trim(),
          reason: String(raw.reason ?? raw.evidence ?? raw.summary ?? '').replace(/task-[0-9a-f]{24,}/gi, '').replace(/^\s*请只读核对\s*[:：]?\s*/, '').trim(),
          targetSessionId: normalizePaSessionId(raw.target_session_id ?? raw.session_id),
          taskId: raw.task_id == null ? null : String(raw.task_id),
          updatedAtMs,
          canOverride: raw.can_override === true,
        })
      }
    }
    rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs ||
      (a.state === 'in_progress' ? -1 : 0) - (b.state === 'in_progress' ? -1 : 0))
    const taskByDispatch = new Map(rows.filter(r => r.taskId && r.dispatchId).map(r => [r.dispatchId, r.taskId]))
    const groups = new Map()
    for (const row of rows) {
      const key = row.taskId || taskByDispatch.get(row.dispatchId) || row.dispatchId || row.id
      if (!groups.has(key)) groups.set(key, row)
      else (groups.get(key).history ??= []).push(row)
    }
    return [...groups.values()].slice(0, 50)
  }

  function paCollabCounts(rows) {
    const counts = { total: rows.length, inProgress: 0, returned: 0, dispatch: 0, deliveryReview: 0, nudged: 0, receipt: 0 }
    for (const row of rows) {
      if (row.state === 'in_progress') counts.inProgress++
      if (row.state === 'returned') counts.returned++
      if (row.kind === 'dispatch') counts.dispatch++
      if (row.kind === 'delivery_review') counts.deliveryReview++
      if (row.kind === 'orchestration_nudge') counts.nudged++
      if (row.kind === 'receipt') counts.receipt++
    }
    return counts
  }

  function paCollabKindLabel(row) {
    switch (row?.kind) {
      case 'dispatch': return row.mode === 'ask' ? kodeT('已追问') : kodeT('已派单')
      case 'return_to_partner': return kodeT('已打回补证')
      case 'delivery_review': return row.state === 'returned' ? kodeT('初审打回') : kodeT('交付初审通过')
      case 'orchestration_nudge': return row.mode === 'reassign' ? kodeT('已改派') : kodeT('催办调度')
      default: return kodeT('代批')
    }
  }

  function paCollabRelativeTime(updatedAtMs, now = Date.now()) {
    const delta = Math.max(0, now - (Number(updatedAtMs) || now))
    const minutes = Math.floor(delta / 60_000)
    const time = minutes < 1 ? '1m' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`
    return kodeT('{time}前', { time })
  }

  function paCollabSummary(counts) {
    return [
      kodeT('今日协同 {n}', { n: counts.total }),
      counts.inProgress ? kodeT('进行中 {n}', { n: counts.inProgress }) : '',
      counts.returned ? kodeT('打回 {n}', { n: counts.returned }) : '',
      counts.dispatch ? kodeT('派单 {n}', { n: counts.dispatch }) : '',
      counts.deliveryReview ? kodeT('初审 {n}', { n: counts.deliveryReview }) : '',
      counts.nudged ? kodeT('催办 {n}', { n: counts.nudged }) : '',
      counts.receipt ? kodeT('代批 {n}', { n: counts.receipt }) : '',
    ].filter(Boolean).join(' · ')
  }

  function PaCollabTimelineList({ rows, onOpen, limit = 15, footer = true, now = Date.now() } = {}) {
    const items = (Array.isArray(rows) ? rows : []).slice()
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, limit)
    return h('div', { className: 'kode-pa-collab-list' },
      ...items.map(row => h('div', {
        key: row.id,
        className: 'kode-pa-collab-row',
        'data-collab-kind': row.kind,
        'data-collab-state': row.state,
        role: 'button',
        tabIndex: 0,
        title: row.reason || row.summary,
        onClick: () => onOpen?.(row),
        onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') onOpen?.(row) },
      },
        h('span', { className: 'kode-pa-collab-tone', 'data-tone': row.state === 'in_progress' ? 'active' : row.state === 'returned' ? 'returned' : '' }),
        typeof KodeTag === 'function'
          ? h(KodeTag, {
            tone: row.kind === 'return_to_partner' || (row.kind === 'delivery_review' && row.state === 'returned')
              ? 'warning'
              : row.kind === 'orchestration_nudge'
                ? 'bot'
                : 'info',
            size: 'xs',
            className: 'kode-pa-collab-badge',
            'data-kind': row.kind,
            'data-state': row.state,
          }, paCollabKindLabel(row))
          : h('span', { className: 'kode-pa-collab-badge', 'data-kind': row.kind, 'data-state': row.state }, paCollabKindLabel(row)),
        h('span', { className: 'kode-pa-collab-name' }, row.botName || kodeT('伙伴')),
        h('span', { className: 'kode-pa-collab-summary' }, row.summary),
        h('span', { className: 'kode-pa-collab-time' }, paCollabRelativeTime(row.updatedAtMs, now)),
        h('span', { className: 'kode-pa-collab-arrow', 'aria-hidden': true }, '↗'))),
      footer && h('div', { className: 'kode-pa-collab-foot' },
        h('span', null, kodeT('仅保留最近 24 小时协同轨迹')),
        h('span', null, kodeT('在收件箱查看完整回执 →'))))
  }

  function resolvePaSidebarStatus({
    state = null,
    lastReceipt = null,
    localTasks = [],
    statuses = null,
    catalogById = null,
    dirSessions = null,
    streaming = false,
    incognito = false,
    incognitoSessionId = null,
    incognitoRuntimeSessionId = null,
  } = {}) {
    const incognitoIds = new Set(resolvePaIncognitoAliases({
      incognitoSessionId,
      incognitoRuntimeSessionId,
      catalogById,
    }))
    const aliases = resolvePaSessionAliases({
      paState: state,
      receipt: lastReceipt,
      catalogById,
      directorySessions: dirSessions,
    }).filter(id => !incognitoIds.has(id))
    const dirLookup = typeof getDirSessionsById === 'function'
      ? getDirSessionsById(dirSessions)
      : (Array.isArray(dirSessions) ? new Map(dirSessions.filter(row => row?.id != null).map(row => [row.id, row])) : dirSessions)
    const dirRowOf = id => (dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id])
    let livePendingKind = null
    let sessionRunning = !incognito && Boolean(streaming)
    let sessionDone = false
    for (const id of aliases) {
      const live = statuses?.get?.(id)
      const cat = catalogById?.[id]
      const dir = dirRowOf(id)
      if (!livePendingKind) {
        const kind = live?.pendingInteraction?.kind ?? cat?.pendingInteraction?.kind
        if (kind) livePendingKind = kind
      }
      const running = live && typeof live.running === 'boolean'
        ? live.running
        : (typeof cat?.running === 'boolean' ? cat.running : dir?.running === true)
      if (running) sessionRunning = true
      if (!running && Boolean(live?.completionUnread ?? cat?.completionUnread ?? cat?.completed ?? dir?.completed)) {
        sessionDone = true
      }
    }
    if (sessionRunning) sessionDone = false
    const inboxCount = Math.max(0, Number.isFinite(Number(state?.pending_inbox_count)) ? Math.floor(Number(state.pending_inbox_count)) : 0)
    const pendingReviewCount = paInboxReviewCount(state, localTasks)
    const totalPendingCount = pendingReviewCount + inboxCount
    const inFlight = collectPaInFlightActivity(state?.devices)
    const delegating = inFlight.totalCount > 0

    let visualState = 'idle'
    if (livePendingKind) visualState = 'awaiting'
    else if (sessionRunning) visualState = 'running'
    else if (delegating) visualState = 'delegating'
    else if (pendingReviewCount > 0) visualState = 'awaiting'
    else if (sessionDone || inboxCount > 0) visualState = 'done'

    let pending = null
    let pendingSource = null
    let unread = 0
    if (livePendingKind) {
      pending = { kind: livePendingKind, count: 1 }
      pendingSource = 'session'
    } else if (pendingReviewCount > 0) {
      pending = { kind: 'plan-review', count: pendingReviewCount }
      pendingSource = 'inbox'
    } else if (inboxCount > 0) {
      unread = inboxCount
    }

    return {
      state: visualState,
      pending,
      pendingSource,
      unread,
      totalPendingCount,
      running: sessionRunning,
      delegating,
    }
  }

  function usePaPanelSelected() {
    const panelInfo = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('layout')?.panelInfo : null
    const subscribe = useCallback(listener => panelInfo?.subscribe?.(listener) ?? (() => {}), [panelInfo])
    const getSnapshot = useCallback(() => panelInfo?.getSnapshot?.()?.activePanelId === 'kode-pa', [panelInfo])
    return useSyncExternalStore(subscribe, getSnapshot)
  }

  function PaSidebarCard({ wide = true } = {}) {
    const snap = usePaSummary()
    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const localTasks = typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : []
    const state = snap.unavailable ? null : snap.state
    const identity = resolvePaIdentity(state, snap.config)
    const library = typeof useAvatarLibrary === 'function'
      ? useAvatarLibrary(Boolean(identity.avatar))
      : { avatars: [], loaded: true, error: '' }
    const style = typeof useBotsSidebarStyle === 'function' ? useBotsSidebarStyle() : 'sections'
    const statusSource = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const statusSourceKey = typeof cordisKey === 'function'
      ? cordisKey(statusSource)
      : (typeof Symbol === 'function' && statusSource && typeof statusSource === 'object' ? (statusSource[Symbol.for('cordis.original')] ?? statusSource) : statusSource)
    const statusSourceRef = typeof useRef === 'function' ? useRef(statusSource) : { current: statusSource }
    statusSourceRef.current = statusSource
    const catalogSource = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list : undefined
    const catalogSourceKey = typeof cordisKey === 'function'
      ? cordisKey(catalogSource)
      : (typeof Symbol === 'function' && catalogSource && typeof catalogSource === 'object' ? (catalogSource[Symbol.for('cordis.original')] ?? catalogSource) : catalogSource)
    const catalogSourceRef = typeof useRef === 'function' ? useRef(catalogSource) : { current: catalogSource }
    catalogSourceRef.current = catalogSource
    const subscribeLive = useCallback(listener => {
      const a = statusSourceKey ? statusSourceRef.current?.subscribe?.(listener) : undefined
      const b = catalogSourceKey ? catalogSourceRef.current?.subscribe?.(listener) : undefined
      const d = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      return () => { a?.(); b?.(); d?.() }
    }, [statusSourceKey, catalogSourceKey])
    const getLiveSnapshot = useCallback(() => {
      const statuses = statusSourceRef.current?.getSnapshot?.()
      const catalogById = catalogSourceRef.current?.getSnapshot?.()?.byId
      const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
      const dirSessions = typeof getDirectoryHostSessions === 'function'
        ? getDirectoryHostSessions(dirSnap, 'local')
        : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
      const incognitoIds = new Set(resolvePaIncognitoAliases({
        incognitoSessionId: snap.incognitoSessionId,
        incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
        catalogById,
      }))
      const aliases = resolvePaSessionAliases({
        paState: state,
        receipt: snap.lastReceipt,
        catalogById,
        directorySessions: dirSessions,
      }).filter(id => !incognitoIds.has(id))
      if (!aliases.length) return ''
      const dirLookup = typeof getDirSessionsById === 'function'
        ? getDirSessionsById(dirSessions)
        : (Array.isArray(dirSessions) ? new Map(dirSessions.filter(row => row?.id != null).map(row => [row.id, row])) : null)
      return aliases.map(id => {
        const st = statuses?.get?.(id)
        const cat = catalogById?.[id]
        const dir = dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id]
        const pendingKind = st?.pendingInteraction?.kind ?? cat?.pendingInteraction?.kind ?? ''
        const running = st?.running === true || cat?.running === true || dir?.running === true ? '1' : '0'
        const done = (st?.completionUnread ?? cat?.completionUnread ?? cat?.completed ?? dir?.completed) ? '1' : '0'
        return `${id}:${pendingKind}:${running}:${done}`
      }).join('\x1f')
    }, [statusSourceKey, catalogSourceKey, state, snap.lastReceipt, snap.incognitoSessionId, snap.incognitoRuntimeSessionId])
    useSyncExternalStore(subscribeLive, getLiveSnapshot)

    const statuses = statusSourceRef.current?.getSnapshot?.()
    const catalogById = catalogSourceRef.current?.getSnapshot?.()?.byId
    const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
    const dirSessions = typeof getDirectoryHostSessions === 'function'
      ? getDirectoryHostSessions(dirSnap, 'local')
      : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
    const paStatus = resolvePaSidebarStatus({
      state,
      lastReceipt: snap.lastReceipt,
      localTasks,
      statuses,
      catalogById,
      dirSessions,
      streaming: Boolean(snap.streaming),
      incognito: Boolean(snap.incognitoSessionId),
      incognitoSessionId: snap.incognitoSessionId,
      incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
    })
    const selected = usePaPanelSelected()
    const openPa = tab => {
      const target = snap.incognitoRuntimeSessionId || (!snap.incognitoSessionId && paMainRuntime(snap, catalogSourceRef.current?.getSnapshot?.()?.byId))
      if (!tab && target && typeof openBotChat === 'function' && (transport?.current ?? 'local') === 'local') {
        return openBotChat(target)
      }
      if (tab) {
        requestedPaTab = tab
        window.dispatchEvent?.(new CustomEvent('kode-pa-open-tab', { detail: { tab } }))
      }
      if (typeof openPaPage === 'function') openPaPage()
      else avatarContext?.get?.('layout')?.selectPanel?.('kode-pa')
    }
    const onPendingClick = event => {
      event?.stopPropagation?.()
      openPa(paStatus.pendingSource === 'session' ? 'chat' : 'inbox')
    }
    const paBot = { id: 'kode-pa', name: identity.name, avatar: identity.avatar }
    const renderPaAvatar = size => {
      if (identity.avatar && typeof BotAvatar === 'function') {
        return h(BotAvatar, { bot: paBot, size, status: paStatus.state, host: 'local' })
      }
      if (identity.avatar && typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar) && typeof botProfile === 'function') {
        return h(AgentAvatar, { profile: botProfile(paBot), host: 'local', size, status: paStatus.state })
      }
      return h('span', {
        className: 'kode-bot-avatar',
        style: { width: `${size}px`, height: `${size}px` },
        'aria-hidden': true,
      }, paIcon(Math.max(13, Math.round(size * 0.56))))
    }
    const unreadTitle = kodeT('{n} 条待处理事项', { n: paStatus.unread })

    if (!wide) {
      return h('div', {
        className: 'kode-pa-sidebar-entry is-rail-compact',
        'data-kode-pa-sidebar-card': 'bot-card-b',
        'data-selected': selected ? 'true' : undefined,
      },
        h('div', { className: 'kode-bots-rail-compact', role: 'list', 'aria-label': identity.name },
          renderBotSidebarCompactItem({
            name: identity.name,
            title: identity.name,
            ariaLabel: identity.name,
            state: paStatus.state,
            selected,
            pinned: false,
            avatar: renderPaAvatar(28),
            pending: paStatus.pending,
            unread: paStatus.unread,
            unreadTitle,
            onOpen: () => openPa(),
          }),
          h('span', { className: 'kode-bots-rail-pin-divider', 'aria-hidden': true })))
    }

    if (style === 'rail') {
      return h('div', {
        className: 'kode-pa-sidebar-entry is-rail',
        'data-kode-pa-sidebar-card': 'bot-card-b',
        'data-selected': selected ? 'true' : undefined,
      },
        h('div', { className: 'kode-bots-list is-rail' },
          h('div', { className: 'kode-bot-pin-rail', role: 'list', 'aria-label': identity.name },
            renderBotSidebarRailItem({
              name: identity.name,
              title: identity.name,
              ariaLabel: identity.name,
              state: paStatus.state,
              selected,
              pinned: false,
              avatar: renderPaAvatar(36),
              pending: paStatus.pending,
              onPendingClick: paStatus.pending ? onPendingClick : undefined,
              unread: paStatus.unread,
              unreadTitle,
              onOpen: () => openPa(),
            }))))
    }

    const banner = typeof botBannerStyle === 'function' ? botBannerStyle(library, paBot, 'local') : null
    const bannerStyle = banner?.kind === 'image'
      ? { '--kode-bot-banner-img': `url(${JSON.stringify(banner.url)})` }
      : banner?.kind === 'gradient' ? { '--kode-bot-banner-bg': banner.css } : undefined

    return h('div', {
      className: 'kode-pa-sidebar-entry',
      'data-kode-pa-sidebar-card': 'bot-card-b',
      'data-selected': selected ? 'true' : undefined,
    },
      h('div', { className: 'kode-bots-list is-sections' },
        renderBotSidebarCard({
          name: identity.name,
          ariaLabel: identity.name,
          state: paStatus.state,
          selected,
          pinned: false,
          banner,
          bannerStyle,
          avatar: renderPaAvatar(32),
          pending: paStatus.pending,
          onPendingClick: paStatus.pending ? onPendingClick : undefined,
          unread: paStatus.unread,
          unreadTitle,
          onOpen: () => openPa(),
        })))
  }
