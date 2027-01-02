  // 活动提醒：阻塞会话导航、异步伙伴任务、插件 ActivityItem 与只读已处理回查。
  const ACTIVITY_INTERACTION = {
    approval: { tone: 'amber' },
    'plan-review': { tone: 'blue' },
    question: { tone: 'violet' },
  }
  const ACTIVITY_PROCESSED_TONES = {
    approved: 'green',
    rejected: 'rose',
    answered: 'blue',
    sent: 'cyan',
    ignored: 'neutral',
    expired: 'amber',
    completed: 'green',
    done: 'green',
  }
  async function activityCall(body, { processedLimit = 20 } = {}) {
    const query = body ? '' : `?processed_limit=${Math.min(50, Math.max(1, Math.trunc(Number(processedLimit)) || 20))}`
    const response = await fetchHost(`/api/kode/activity${query}`, body
      ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { credentials: 'same-origin', cache: 'no-store' }, 'local')
    const value = await parseHostJson(response)
    if (!response.ok) throw Object.assign(new Error(value.error ?? kodeT('活动提醒暂不可用')), { code: value.code, status: response.status })
    return value
  }
  let activitySnapshot = { data: null, error: '', loading: false, loaded: false }
  let activityPending = null
  let activityRefreshAgain = false
  let activityFollowing = null
  let activityRefreshTimer = null
  const activityListeners = new Set()
  const activityCapabilityListeners = new Set()
  let activityCapability = false
  let activityViewingSession = ''
  let activityViewingTimer = null
  const activityClientId = `activity-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  function setActivityCapability(next) {
    if (next === activityCapability) return
    activityCapability = next
    for (const listener of activityCapabilityListeners) listener()
  }
  function publishActivity(next) {
    activitySnapshot = next
    setActivityCapability(Boolean(next.data?.summary))
    for (const listener of activityListeners) listener()
  }
  const activityCapabilityStore = {
    subscribe(fn) { activityCapabilityListeners.add(fn); return () => activityCapabilityListeners.delete(fn) },
    getSnapshot: () => activityCapability,
  }
  function useActivityEnabled() {
    return useSyncExternalStore(activityCapabilityStore.subscribe, activityCapabilityStore.getSnapshot)
  }
  function activityCurrentSession() {
    if (typeof document !== 'undefined' && document.hidden) return ''
    const byId = avatarContext?.sessions?.list?.getSnapshot?.()?.byId ?? {}
    for (const [id, row] of Object.entries(byId)) if ((row?.retainedBy?.mainView ?? 0) > 0) return id
    return ''
  }
  function reportActivityViewing(sessionId = activityCurrentSession(), force = false) {
    if (!force && sessionId === activityViewingSession) return
    activityViewingSession = sessionId
    if (activityViewingTimer) clearTimeout(activityViewingTimer)
    activityViewingTimer = setTimeout(() => {
      activityViewingTimer = null
      void activityCall({ action: 'viewing', clientId: activityClientId, sessionId: activityViewingSession }).catch(() => {})
    }, 30)
  }
  function applyActivitySnapshot(data) {
    publishActivity({ data, error: '', loading: false, loaded: true })
  }
  async function refreshActivity() {
    if (activityPending) {
      activityRefreshAgain = true
      return activityPending
    }
    publishActivity({ ...activitySnapshot, loading: true })
    const processedLimit = Math.max(20, Math.min(50, activitySnapshot.data?.processedItems?.length ?? 20))
    activityPending = activityCall(null, { processedLimit }).then(
      data => {
        publishActivity({ data, error: '', loading: false, loaded: true })
        return data
      },
      error => {
        publishActivity({ ...activitySnapshot, error: error.message, loading: false, loaded: true })
        throw error
      },
    ).finally(() => {
      activityPending = null
      if (activityRefreshAgain) {
        activityRefreshAgain = false
        scheduleActivityRefresh(0)
      }
    })
    return activityPending
  }
  function scheduleActivityRefresh(delay = 120) {
    if (activityRefreshTimer) return
    activityRefreshTimer = setTimeout(() => {
      activityRefreshTimer = null
      if (typeof document !== 'undefined' && document.hidden) return
      void refreshActivity().catch(() => {})
    }, delay)
  }
  function startActivityFollow() {
    if (activityFollowing) return
    const cleanups = []
    const service = typeof avatarContext === 'object'
      ? avatarContext?.get?.('kodeNotifications') ?? avatarContext?.kodeNotifications
      : undefined
    const wake = () => scheduleActivityRefresh(0)
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      wake()
      reportActivityViewing(activityCurrentSession(), true)
    }
    const interval = setInterval(tick, 15000)
    const onFocus = () => wake()
    const onVisibility = () => {
      if (typeof document === 'undefined' || !document.hidden) { wake(); reportActivityViewing(activityCurrentSession(), true) }
      else reportActivityViewing('', true)
    }
    if (typeof window !== 'undefined') window.addEventListener?.('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility)
    const sessionCatalog = avatarContext?.sessions?.list
    const offSessions = typeof sessionCatalog?.subscribe === 'function'
      ? sessionCatalog.subscribe(() => reportActivityViewing())
      : undefined
    if (typeof offSessions === 'function') cleanups.push(offSessions)
    if (typeof service?.onWatchesChanged === 'function') {
      const off = service.onWatchesChanged(host => { if (!host || host === 'local') scheduleActivityRefresh() })
      if (typeof off === 'function') cleanups.push(off)
    }
    if (typeof service?.onBotNotifications === 'function') {
      const off = service.onBotNotifications(host => { if (!host || host === 'local') scheduleActivityRefresh() })
      if (typeof off === 'function') cleanups.push(off)
    }
    if (typeof service?.onPendingChanged === 'function') {
      const off = service.onPendingChanged(host => { if (!host || host === 'local') scheduleActivityRefresh(0) })
      if (typeof off === 'function') cleanups.push(off)
    }
    if (typeof service?.onStreamState === 'function') {
      const off = service.onStreamState((host, state) => {
        if ((!host || host === 'local') && state === 'connected') scheduleActivityRefresh(0)
      })
      if (typeof off === 'function') cleanups.push(off)
    }
    activityFollowing = {
      stop() {
        clearInterval(interval)
        if (activityRefreshTimer) { clearTimeout(activityRefreshTimer); activityRefreshTimer = null }
        if (activityViewingTimer) { clearTimeout(activityViewingTimer); activityViewingTimer = null }
        if (typeof window !== 'undefined') window.removeEventListener?.('focus', onFocus)
        if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility)
        void activityCall({ action: 'viewing', clientId: activityClientId, sessionId: '' }).catch(() => {})
        for (const off of cleanups) off()
        activityFollowing = null
      },
    }
    wake()
    reportActivityViewing(activityCurrentSession(), true)
  }
  const activityStore = {
    subscribe(fn) {
      activityListeners.add(fn)
      startActivityFollow()
      return () => {
        activityListeners.delete(fn)
        if (!activityListeners.size) activityFollowing?.stop()
      }
    },
    getSnapshot: () => activitySnapshot,
  }
  function useActivity() { return useSyncExternalStore(activityStore.subscribe, activityStore.getSnapshot) }
  const activityIcon = size => navIcon(size,
    h('path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9' }),
    h('path', { d: 'M10 21h4' }),
  )
  function ActivityNavIcon({ size = sidebarIconSize } = {}) {
    return h('span', { className: 'kode-activity-nav-marker', 'data-kode-activity-nav': '' }, activityIcon(size))
  }
  function ActivityBadge() {
    const { data } = useActivity()
    const summary = data?.summary
    const action = Math.max(0, Math.trunc(Number(summary?.actionCount)) || 0)
    if (!action) return null
    const label = kodeT('{actions} 项待处理', { actions: action })
    return h('span', {
      className: 'kode-bot-badge kode-activity-badge is-warning',
      'aria-label': label,
      title: label,
    }, action > 99 ? '99+' : String(action))
  }
  function activityHumanTime(ms) {
    const value = Number(ms)
    if (!Number.isFinite(value) || value <= 0) return ''
    try { return new Date(value).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }
    catch { return '' }
  }
  function activityCardClickProps(onOpen) {
    if (typeof onOpen !== 'function') return {}
    return {
      tabIndex: 0,
      onClick: event => {
        if (event.target?.closest?.('button,input,textarea,select,a,summary')) return
        onOpen()
      },
      onKeyDown: event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      },
    }
  }
  function activityToneSet(tone, allowed = ['amber', 'blue', 'violet', 'cyan', 'rose', 'green', 'neutral']) {
    return allowed.includes(tone) ? tone : 'neutral'
  }
  function activityMemoryTone(tone) {
    return ({ amber: 'gotcha', blue: 'preference', violet: 'invariant', cyan: 'recipe', rose: 'dead_end', green: 'recipe' })[tone] || 'preference'
  }
  function activityPillClass(tone) {
    return `kode-activity-pill is-${activityToneSet(tone)}`
  }
  function activityButtonVariant(style) {
    return ({ primary: 'primary', ghost: 'ghost' })[style] || 'outline'
  }
  function activityActionRank(action) {
    return ({ ghost: 0, outline: 1, danger: 1, blue: 2, primary: 3 })[action?.style] ?? 1
  }
  function activityInteractionCopy(kind) {
    if (kind === 'approval') return { label: kodeT('待确认'), tone: 'amber', title: kodeT('等待你确认操作') }
    if (kind === 'plan-review') return { label: kodeT('计划待审'), tone: 'blue', title: kodeT('计划等待你审阅') }
    return { label: kodeT('待回答'), tone: 'violet', title: kodeT('等待你回答问题') }
  }
  function activityCollabCopy(data) {
    const kind = String(data?.collab_kind ?? data?.action ?? 'receipt')
    const state = String(data?.state ?? data?.status ?? '')
    if (kind === 'return_to_partner') return { label: kodeT('已打回补证'), tone: 'amber' }
    if (kind === 'dispatch') return { label: data?.mode === 'ask' ? kodeT('已追问') : kodeT('已派单'), tone: 'blue' }
    if (kind === 'delivery_review') return { label: state === 'returned' ? kodeT('初审打回') : kodeT('交付初审通过'), tone: state === 'returned' ? 'amber' : 'green' }
    if (kind === 'orchestration_nudge') return { label: data?.mode === 'reassign' ? kodeT('已改派') : kodeT('催办调度'), tone: 'violet' }
    return { label: kodeT('代批'), tone: 'neutral' }
  }
  function activityProcessedResult(item) {
    const result = item?.result && typeof item.result === 'object' ? item.result : {}
    const value = String(result.value ?? '').toLowerCase()
    const labels = {
      approved: kodeT('已批准'),
      rejected: kodeT('已拒绝'),
      answered: kodeT('已回答'),
      sent: kodeT('已发送'),
      ignored: kodeT('已忽略'),
      expired: kodeT('已过期'),
      completed: kodeT('已完成'),
      done: kodeT('已完成'),
    }
    const label = result.label || labels[value] || (item?.kind === 'collab' ? activityCollabCopy(item?.data).label : kodeT('已处理'))
    const rawTone = result.tone && result.tone !== 'neutral' ? result.tone
      : (item?.kind === 'collab' ? activityCollabCopy(item?.data).tone : ACTIVITY_PROCESSED_TONES[value])
    return { label, tone: activityToneSet(rawTone || 'neutral') }
  }
  function activityPluginActionsFor(plugin, scope) {
    const all = Array.isArray(plugin?.actions) ? plugin.actions : []
    const byId = new Map(all.map(action => [action.id, action]))
    const explicit = scope === 'card' ? plugin?.card?.actionIds : plugin?.drawer?.actionIds
    if (Array.isArray(explicit)) return explicit.map(id => byId.get(id)).filter(Boolean)
    return all.filter(action => action.scope === 'both' || action.scope === scope)
  }
  function activityDraftBlock(plugin) {
    const sections = Array.isArray(plugin?.drawer?.sections) ? plugin.drawer.sections : []
    for (const section of sections) {
      if (!Array.isArray(section?.blocks)) continue
      for (const block of section.blocks) if (block?.type === 'draft') return block
    }
    const blocks = Array.isArray(plugin?.card?.blocks) ? plugin.card.blocks : []
    return blocks.find(block => block?.type === 'draft') || null
  }
  function ActivityPluginBanner({ banner }) {
    if (!banner || (!banner.title && !banner.text)) return null
    const tone = activityToneSet(banner.tone, ['amber', 'blue', 'green', 'rose', 'neutral'])
    return h('div', { className: `kode-activity-plugin-banner is-${tone}`, role: 'status' },
      banner.title && h('strong', null, banner.title),
      banner.text && h('span', null, banner.text))
  }
  function ActivityPluginBlock({
    block,
    compact = false,
    draftValue = '',
    draftDirty = false,
    saving = false,
    onDraftChange,
    onSaveDraft,
  }) {
    if (!block || typeof block !== 'object') return null
    const label = String(block.label ?? '').trim()
    if (block.type === 'steps') {
      const steps = Array.isArray(block.steps) ? block.steps : []
      const remaining = Math.max(0, Number(block.total ?? steps.length) - steps.length)
      return h('div', { className: compact ? 'kode-activity-step-block' : 'kode-activity-detail-section' },
        label && h('h3', null, label),
        h('ol', { className: compact ? 'kode-activity-inline-steps' : 'kode-activity-detail-steps' },
          ...steps.map((step, index) => h('li', { key: index }, step))),
        remaining > 0 && h('p', { className: 'kode-activity-overflow-note' },
          kodeT('另有 {count} 步未显示', { count: remaining })))
    }
    if (block.type === 'notice') {
      return h('div', { className: `kode-activity-notice is-${activityToneSet(block.tone)}` },
        block.title && h('strong', null, block.title),
        block.text && h('span', null, block.text))
    }
    if (block.type === 'context') {
      if (compact) {
        return h('p', { className: 'kode-activity-body-text' },
          label && h('strong', { className: 'kode-activity-field-label' }, `${label}：`),
          String(block.text ?? ''))
      }
      return h('div', { className: 'kode-activity-detail-section' },
        label && h('h3', null, label),
        h('div', { className: 'kode-activity-detail-context' }, String(block.text ?? '')))
    }
    if (block.type === 'draft') {
      if (compact) {
        return h('div', { className: 'kode-activity-plugin-draft-preview' },
          label && h('strong', { className: 'kode-activity-field-label' }, `${label}：`),
          h('span', null, String(block.value ?? '')))
      }
      const disabled = block.editable !== true || saving
      return h('div', { className: 'kode-activity-draft-block' },
        label && h('h3', null, label),
        h('textarea', {
          className: 'kode-activity-textarea',
          rows: 5,
          maxLength: Number(block.maxLength) || 4096,
          value: draftValue,
          disabled,
          readOnly: disabled,
          spellCheck: false,
          'aria-label': block.ariaLabel || label || kodeT('编辑草稿'),
          onChange: event => onDraftChange?.(event.target.value),
        }),
        h('div', { className: 'kode-activity-draft-foot' },
          h('span', { role: 'status' }, draftDirty ? kodeT('有未保存修改') : kodeT('草稿已保存')),
          h('span', { className: 'kode-activity-draft-count' },
            `${String(draftValue ?? '').length} / ${Number(block.maxLength) || 4096}`),
          block.format && h('span', { className: 'kode-activity-pill is-neutral' },
            String(block.format) === 'text' ? 'text' : 'Markdown'),
          draftDirty && block.saveActionId && h(Button, {
            type: 'button', size: 'sm', variant: 'outline', disabled: saving || disabled,
            onClick: () => void onSaveDraft?.(block.saveActionId, draftValue),
          }, saving ? kodeT('正在保存…') : (block.saveLabel || kodeT('保存草稿')))),
        block.footNote && h('p', { className: 'kode-activity-note-text' }, block.footNote))
    }
    if (block.type === 'field') {
      return h('p', { className: compact ? 'kode-activity-body-text' : 'kode-activity-detail-summary' },
        label && h('strong', { className: 'kode-activity-field-label' }, `${label}：`),
        h('span', null, String(block.value ?? '')))
    }
    return h('p', { className: compact ? 'kode-activity-body-text' : 'kode-activity-detail-summary' },
      label && h('strong', { className: 'kode-activity-field-label' }, `${label}：`),
      h('span', null, String(block.text ?? block.value ?? '')))
  }
  function ActivityPluginActions({ actions, item, busy, onPluginAction, onBeforeAction }) {
    const [confirmId, setConfirmId] = useState('')
    const visible = (Array.isArray(actions) ? actions : [])
      .map((action, index) => ({ action, index }))
      .sort((left, right) => activityActionRank(left.action) - activityActionRank(right.action) || left.index - right.index)
      .map(entry => entry.action)
    if (!visible.length) return null
    const trigger = action => {
      if (busy || action.disabled) return
      if (action.confirmLabel && confirmId !== action.id) {
        setConfirmId(action.id)
        return
      }
      setConfirmId('')
      const patch = onBeforeAction?.(action) ?? {}
      void onPluginAction(item, action, patch)
    }
    return h(React.Fragment, null,
      confirmId && h(Button, {
        key: '__cancel', type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy),
        onClick: () => setConfirmId(''),
      }, kodeT('取消')),
      ...visible.map(action => {
        const label = busy === action.id
          ? (action.busyLabel || kodeT('处理中…'))
          : confirmId === action.id
            ? (action.confirmLabel || action.label)
            : action.label
        return h(Button, {
          key: action.id,
          type: 'button',
          size: 'sm',
          variant: activityButtonVariant(action.style),
          className: action.style === 'blue' ? 'kode-activity-action-blue' : undefined,
          disabled: Boolean(busy) || action.disabled === true,
          title: action.disabledReason || undefined,
          'aria-label': action.disabledReason ? `${action.label}：${action.disabledReason}` : action.label,
          onClick: () => trigger(action),
        }, label)
      }))
  }
  function ActivityPluginCard({ item, onOpen, onPluginAction, busy = '', error = '' }) {
    const plugin = item.plugin && typeof item.plugin === 'object' ? item.plugin : {}
    const status = plugin.status && typeof plugin.status === 'object' ? plugin.status : null
    const card = plugin.card && typeof plugin.card === 'object' ? plugin.card : {}
    const kindLabel = String(plugin.kindLabel ?? '').trim()
    const kindTone = activityToneSet(plugin.kindTone, ['amber', 'blue', 'violet', 'cyan', 'rose', 'green', 'neutral'])
    const cardActions = activityPluginActionsFor(plugin, 'card')
    const tags = Array.isArray(card.tags) ? card.tags : (Array.isArray(plugin.tags) ? plugin.tags : [])
    const blocks = Array.isArray(card.blocks) ? card.blocks : []
    const bodyBlocks = blocks.length
      ? blocks.map((block, index) => h(ActivityPluginBlock, { key: index, block, compact: true }))
      : (item.summary ? [h('p', { key: 'summary', className: 'kode-activity-body-text' }, item.summary)] : [])
    return h('li', {
      className: 'kode-memory-card kode-activity-plugin-card',
      'data-kind': activityMemoryTone(kindTone),
      'data-plugin-status': status?.value || '',
      'data-provider': item.providerId || '',
      ...activityCardClickProps(onOpen),
    },
      h('div', { className: 'kode-memory-card-head' },
        h('span', { className: 'kode-memory-scope kode-activity-plugin-scope' },
          h('span', { className: 'kode-activity-plugin-mark', 'aria-hidden': true }, activityIcon(14)),
          h('span', null, plugin.scopeLabel || kodeT('插件'))),
        kindLabel && h('span', { className: 'kode-memory-kind-pill', 'data-kind': activityMemoryTone(kindTone) }, kindLabel),
        status && h('span', {
          className: activityPillClass(status.tone),
          'data-plugin-status': status.value || '',
        }, status.label || status.value),
        h('span', { className: 'kode-memory-meta' }, activityHumanTime(item.updatedAt))),
      h('strong', { className: 'kode-memory-title' }, card.title || item.title || kodeT('插件自定义活动项')),
      card.meta && h('p', { className: 'kode-activity-plugin-card-meta' }, card.meta),
      bodyBlocks.length > 0 && h('div', {
        className: 'kode-memory-body kode-activity-body-block kode-activity-plugin-body',
      }, ...bodyBlocks),
      card.rationale && h('p', { className: 'kode-memory-rationale' }, card.rationale),
      error && h('div', { className: 'kode-activity-card-error', role: 'alert' }, error),
      (tags.length || cardActions.length) > 0 && h('div', { className: 'kode-memory-card-footer' },
        tags.length > 0 && h('div', { className: 'kode-memory-tags' },
          ...tags.map((tag, index) => h('span', { key: index, className: 'kode-memory-tag' },
            String(tag).startsWith('#') ? tag : `#${tag}`))),
        cardActions.length > 0 && h('div', { className: 'kode-memory-actions' },
          h(ActivityPluginActions, { actions: cardActions, item, busy, onPluginAction }))))
  }
  function ActivityDrawer({ className = '', eyebrow, title, meta, actions, footer, onClose, children }) {
    const drawerRef = useRef(null)
    const closeRef = useRef(null)
    const restoreRef = useRef(null)
    const onCloseRef = useRef(onClose)
    onCloseRef.current = onClose
    useEffect(() => {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
      restoreRef.current = document.activeElement ?? null
      try { closeRef.current?.focus?.({ preventScroll: true }) } catch {}
      const focusable = 'button:not([disabled]),[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'
      const onKeyDown = event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault?.()
          onCloseRef.current?.()
          return
        }
        if (event.key !== 'Tab') return
        const root = drawerRef.current
        if (!root || typeof root.querySelectorAll !== 'function') return
        const nodes = [...root.querySelectorAll(focusable)].filter(node => node && node.offsetParent !== null)
        if (!nodes.length) {
          event.preventDefault?.()
          root.focus?.({ preventScroll: true })
          return
        }
        const first = nodes[0], last = nodes[nodes.length - 1]
        const active = document.activeElement
        if (event.shiftKey && (active === first || active === root)) {
          event.preventDefault?.()
          last.focus?.()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault?.()
          first.focus?.()
        }
      }
      document.addEventListener('keydown', onKeyDown)
      return () => {
        document.removeEventListener('keydown', onKeyDown)
        const prior = restoreRef.current
        if (prior && prior.isConnected !== false && typeof prior.focus === 'function') {
          try { prior.focus({ preventScroll: true }) } catch {}
        }
      }
    }, [])
    return h('div', { className: 'kode-activity-drawer-layer' },
      h('div', { className: 'kode-activity-scrim', 'aria-hidden': true, onClick: () => onCloseRef.current?.() }),
      h('aside', {
        ref: drawerRef,
        className: `kode-activity-drawer${className ? ` ${className}` : ''}`,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        tabIndex: -1,
      },
        h('header', { className: 'kode-activity-drawer-head' },
          h('div', { className: 'kode-activity-drawer-copy' },
            eyebrow && h('div', { className: 'kode-activity-drawer-eyebrow' }, eyebrow),
            h('h2', { className: 'kode-activity-drawer-title' }, title),
            meta && h('p', { className: 'kode-activity-drawer-meta' }, meta)),
          h('div', { className: 'kode-activity-drawer-actions' },
            actions,
            h('button', {
              ref: closeRef,
              type: 'button',
              className: 'kode-activity-detail-close',
              'aria-label': kodeT('关闭'),
              title: kodeT('关闭'),
              onClick: () => onCloseRef.current?.(),
            }, h(IconCloseOutlineRegular, { size: 14 })))),
        h('div', { className: 'kode-activity-drawer-body' }, children),
        footer && h('footer', { className: 'kode-activity-drawer-foot' }, footer)))
  }
  function ActivityPluginDrawer({ item, onClose, openSession, onPluginAction, busy = '', error = '' }) {
    const plugin = item.plugin && typeof item.plugin === 'object' ? item.plugin : {}
    const drawer = plugin.drawer && typeof plugin.drawer === 'object' ? plugin.drawer : {}
    const card = plugin.card && typeof plugin.card === 'object' ? plugin.card : {}
    const status = plugin.status && typeof plugin.status === 'object' ? plugin.status : null
    const kindLabel = String(plugin.kindLabel ?? '').trim()
    const draftBlock = activityDraftBlock(plugin)
    const snapshotDraft = String(draftBlock?.value ?? '')
    const [edit, setEdit] = useState(null)
    const saveEpoch = useRef(0)
    const draft = edit ? edit.value : snapshotDraft
    const savedDraft = edit ? edit.baseline : snapshotDraft
    const dirty = draft !== savedDraft
    const saving = Boolean(busy && draftBlock?.saveActionId && busy === draftBlock.saveActionId)
    const saveAction = draftBlock?.saveActionId
      ? (plugin.actions ?? []).find(action => action.id === draftBlock.saveActionId)
        || { id: draftBlock.saveActionId, label: draftBlock.saveLabel || kodeT('保存草稿'), style: 'outline', scope: 'draft' }
      : null
    useEffect(() => {
      if (!dirty && edit && snapshotDraft !== edit.baseline) setEdit(null)
    }, [snapshotDraft, dirty])
    const runAction = (action, extra = {}) => {
      if (!action || busy || action.disabled) return Promise.resolve({ ok: false })
      const patch = draftBlock ? { content: draft, ...extra } : extra
      return onPluginAction(item, action, patch)
    }
    const saveDraft = async (actionId, value) => {
      const action = saveAction || { id: actionId, label: kodeT('保存草稿'), style: 'outline' }
      const epoch = ++saveEpoch.current
      const result = await runAction(action, { content: String(value ?? '') })
      if (epoch !== saveEpoch.current) return
      if (result?.ok) setEdit({ value: String(value ?? ''), baseline: String(value ?? '') })
    }
    const headerSessionId = plugin.sessionId || item.sessionId || ''
    const headerAction = headerSessionId && openSession && h(Button, {
      type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy),
      onClick: () => { void openSession(headerSessionId); onClose?.() },
    }, kodeT('回到原会话'))
    const rawSections = Array.isArray(drawer.sections) ? drawer.sections : []
    const sections = rawSections.length
      ? rawSections
      : (Array.isArray(card.blocks) && card.blocks.length ? [{ id: 'body', title: '', blocks: card.blocks }] : [])
    const body = sections.length
      ? sections.map((section, sectionIndex) => h('section', {
          key: section.id || sectionIndex,
          className: 'kode-activity-detail-section',
        },
          section.title && h('h3', null, section.title),
          ...(Array.isArray(section.blocks) ? section.blocks : []).map((block, blockIndex) => h(ActivityPluginBlock, {
            key: `${section.id || sectionIndex}:${blockIndex}`,
            block,
            draftValue: block === draftBlock ? draft : String(block.value ?? ''),
            draftDirty: block === draftBlock ? dirty : false,
            saving: block === draftBlock ? saving : false,
            onDraftChange: value => {
              saveEpoch.current += 1
              setEdit({ value, baseline: savedDraft })
            },
            onSaveDraft: (actionId, value) => void saveDraft(actionId, value),
          }))))
      : (item.summary ? [h('p', { key: 'summary', className: 'kode-activity-detail-summary' }, item.summary)] : [])
    const drawerActions = activityPluginActionsFor(plugin, 'drawer')
    const footer = (drawerActions.length || drawer.footerNote || card.rationale)
      ? h(React.Fragment, null,
          h('span', { className: 'kode-activity-detail-foot-note' },
            drawer.footerNote || card.rationale || kodeT('处理后自动更新活动提醒角标')),
          drawerActions.length > 0 && h('div', { className: 'kode-activity-detail-actions' },
            h(ActivityPluginActions, {
              actions: drawerActions,
              item,
              busy,
              onPluginAction,
              onBeforeAction: () => draftBlock ? { content: draft } : {},
            })))
      : null
    const meta = drawer.meta || [
      plugin.scopeLabel || kodeT('插件'),
      item.updatedAt ? kodeT('{time} 更新', { time: activityHumanTime(item.updatedAt) }) : '',
    ].filter(Boolean).join(' · ')
    return h(ActivityDrawer, {
      eyebrow: h(React.Fragment, null,
        kindLabel && h('span', { className: 'kode-memory-kind-pill', 'data-kind': activityMemoryTone(plugin.kindTone) },
          kindLabel),
        status && h('span', { className: activityPillClass(status.tone), 'data-plugin-status': status.value || '' },
          status.label || status.value),
        h('span', null, drawer.eyebrow || kodeT('插件自定义活动项'))),
      title: drawer.title || card.title || item.title || kodeT('插件自定义活动项'),
      meta,
      actions: headerAction,
      footer,
      onClose,
      className: 'kode-activity-plugin-drawer',
      children: h('div', { className: 'kode-activity-plugin-drawer-body', 'data-plugin-status': status?.value || '' },
        h(ActivityPluginBanner, { banner: drawer.banner }),
        ...body,
        error && h('div', { className: 'kode-activity-card-error', role: 'alert' }, error)),
    })
  }
  function activityMetaFor(item) {
    const task = item.task ?? {}
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    if (payload.workspace_access || (typeof extractWorkspaceAccessInfo === 'function' && extractWorkspaceAccessInfo(task, item.bot?.name))) {
      return { tone: 'invariant', kind: kodeT('工作区权限'), kindTone: 'invariant', state: '', stateTone: 'neutral' }
    }
    if (task.kind === 'outbound') {
      return { tone: 'gotcha', kind: kodeT('待发送'), kindTone: 'gotcha', state: '', stateTone: 'neutral' }
    }
    if (task.kind === 'plan') {
      return { tone: 'preference', kind: kodeT('计划待审'), kindTone: 'preference', state: '', stateTone: 'neutral' }
    }
    return { tone: 'recipe', kind: kodeT('待你确认'), kindTone: 'recipe', state: '', stateTone: 'neutral' }
  }
  function ActivitySessionItem({ item, openSession, busy }) {
    const kind = item.source?.interactionKind
    const copy = activityInteractionCopy(kind)
    const target = item.source?.targetSessionId || item.source?.sessionId
    const tone = activityMemoryTone(copy.tone)
    const open = () => { if (target) void openSession?.(target) }
    const title = item.title || copy.title
    const summary = String(item.summary ?? '').trim()
    const bodyText = summary && summary !== title ? summary : kodeT('来源会话中的原生卡片尚未处理。')
    return h('li', {
      className: 'kode-memory-card kode-activity-session-item is-blocking',
      'data-kind': tone,
      'data-attention-type': 'session_interaction',
      'data-interaction-kind': kind || '',
      'aria-label': kodeT('去会话处理：{title}', { title: item.title || copy.title }),
      ...activityCardClickProps(open),
    },
      h('div', { className: 'kode-memory-card-head' },
        h('span', { className: 'kode-memory-scope' },
          item.bot ? h(BotAvatar, { bot: item.bot, size: 16, showStatus: false }) : null,
          h('span', null, item.bot ? kodeT('伙伴 · {name}', { name: item.bot.name }) : kodeT('来源会话'))),
        h('span', { className: 'kode-memory-kind-pill', 'data-kind': tone }, copy.label),
        h('span', { className: 'kode-activity-blocking-pill' },
          h(IconWarningOutlineRegular, { size: 11 }), kodeT('阻塞当前会话')),
        h('span', { className: 'kode-memory-meta' }, activityHumanTime(item.updatedAt))),
      h('strong', { className: 'kode-memory-title' }, title),
      h('div', { className: 'kode-memory-body' }, bodyText),
      h('p', { className: 'kode-memory-rationale' },
        kodeT('回到原会话完成原生卡片处理，完成后自动清除。')),
      h('div', { className: 'kode-memory-card-footer' },
        h('div', { className: 'kode-memory-tags' },
          h('span', { className: 'kode-memory-tag' }, `#${copy.label}`),
          h('span', { className: 'kode-memory-tag' }, '#阻塞')),
        h('div', { className: 'kode-memory-actions' },
          h(Button, {
            type: 'button', size: 'sm', variant: 'outline', className: 'kode-activity-action-blue',
            disabled: busy || !target || !openSession,
            onClick: open,
          }, kodeT('去会话处理'), h(IconChevronRightOutlineRegular, { size: 13 })))))
  }
  function ActivityTaskDetail({ item, onClose, openSession, onAct, busy, error }) {
    const task = item.task ?? {}
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    const meta = activityMetaFor(item)
    const sessionId = task.session_uuid || item.source?.sessionUuid || ''
    const summary = String(payload.decision_summary || item.summary || task.reason || '').trim()
    const support = String(payload.decision_support || '').trim()
    const background = String(task.detail || '').trim()
    const steps = Array.isArray(payload.steps) ? payload.steps.filter(Boolean) : []
    const shownSteps = steps.slice(0, 12)
    const remainingSteps = Math.max(0, steps.length - shownSteps.length)
    const workspace = payload.workspace_access || (typeof extractWorkspaceAccessInfo === 'function' ? extractWorkspaceAccessInfo(task, item.bot?.name) : null)
    const outbound = task.kind === 'outbound' ? String(payload.content ?? item.summary ?? '').trim() : ''
    const actionButtons = []
    if (task.status === 'needs_user' && task.id) {
      if (workspace || task.kind === 'plan') {
        actionButtons.push(
          h(Button, {
            key: 'reject', type: 'button', size: 'sm', variant: 'outline', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_reject', id: task.id, note: '' }),
          }, workspace ? kodeT('拒绝') : kodeT('不同意')),
          h(Button, {
            key: 'approve', type: 'button', size: 'sm', variant: 'primary', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_approve', id: task.id, note: '' }),
          }, kodeT('批准')))
      } else if (task.kind === 'outbound') {
        actionButtons.push(
          h(Button, {
            key: 'reject', type: 'button', size: 'sm', variant: 'outline', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_reject', id: task.id, note: '' }),
          }, kodeT('不发')),
          h(Button, {
            key: 'send', type: 'button', size: 'sm', variant: 'primary',
            disabled: busy || !onAct || !outbound,
            onClick: () => void onAct?.({ action: 'outbox_send', id: task.id, content: outbound }),
          }, kodeT('发送')))
      } else {
        actionButtons.push(
          h(Button, {
            key: 'done', type: 'button', size: 'sm', variant: 'outline', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_upsert', task: { id: task.id, status: 'done' } }),
          }, kodeT('标为完成')),
          h(Button, {
            key: 'continue', type: 'button', size: 'sm', variant: 'primary', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_upsert', task: { id: task.id, status: 'in_progress' } }),
          }, kodeT('继续')))
      }
    }
    const headerAction = sessionId && openSession && h(Button, {
      type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy),
      onClick: () => { void openSession(sessionId); onClose?.() },
    }, kodeT('回到原会话'))
    const footer = actionButtons.length > 0
      ? h(React.Fragment, null,
          h('span', { className: 'kode-activity-detail-foot-note' }, kodeT('处理后自动更新活动提醒角标')),
          h('div', { className: 'kode-activity-detail-actions' }, ...actionButtons))
      : null
    const drawerMeta = [
      item.bot ? kodeT('伙伴 · {name}', { name: item.bot.name }) : '',
      activityHumanTime(item.updatedAt),
    ].filter(Boolean).join(' · ')
    return h(ActivityDrawer, {
      eyebrow: h(React.Fragment, null,
        h('span', { className: 'kode-memory-kind-pill', 'data-kind': meta.kindTone }, meta.kind),
        h('span', null, kodeT('异步伙伴任务'))),
      title: item.title || task.title || kodeT('待处理事项'),
      meta: drawerMeta,
      actions: headerAction,
      footer,
      onClose,
      className: 'kode-activity-task-drawer',
      children: h('div', { className: 'kode-activity-task-body' },
        summary && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('摘要')),
          h('p', { className: 'kode-activity-detail-summary' }, summary)),
        support && h('p', { className: 'kode-activity-detail-support' },
          h('strong', null, kodeT('生效说明：')), support),
        workspace && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('工作区权限')),
          h('div', { className: 'kode-memory-body kode-activity-body-block kode-activity-detail-block' },
            h(WorkspaceAccessDetails, { access: payload.workspace_access, task, botName: item.bot?.name, catalog: botsSnapshot.data?.workspaces }))),
        steps.length > 0 && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('执行步骤')),
          h('ol', { className: 'kode-activity-detail-steps' },
            ...shownSteps.map((step, index) => h('li', { key: index }, step.title || step))),
          remainingSteps > 0 && h('p', { className: 'kode-activity-overflow-note' },
            kodeT('另有 {count} 步未显示', { count: remainingSteps }))),
        outbound && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('待发送消息')),
          h('div', { className: 'kode-memory-body kode-activity-body-block kode-activity-detail-block' }, outbound)),
        background && background !== summary && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('完整上下文')),
          h('div', { className: 'kode-activity-detail-context' }, background)),
        error && h('div', { className: 'kode-activity-card-error', role: 'alert' }, error)),
    })
  }
  function ActivityProcessedRow({ item, openSession }) {
    const result = activityProcessedResult(item)
    const source = item.source?.type === 'plugin'
      ? (String(item.source.label ?? '').trim() || kodeT('插件自定义活动项'))
      : item.bot?.name
        ? kodeT('伙伴 · {name}', { name: item.bot.name })
        : item.source?.type === 'session_interaction'
          ? kodeT('会话')
          : kodeT('伙伴任务')
    const sessionId = item.sessionId || item.source?.targetSessionId || item.source?.sessionId
    const canOpen = Boolean(sessionId && openSession)
    return h('li', { className: 'kode-activity-processed-row' },
      h('div', { className: 'kode-activity-processed-main' },
        h('span', { className: activityPillClass(result.tone) }, result.label),
        h('div', { className: 'kode-activity-processed-copy' },
          h('strong', { className: 'kode-activity-processed-title' }, item.title || kodeT('已处理事项')),
          h('span', { className: 'kode-activity-processed-meta' },
            h('span', { className: 'kode-activity-processed-source' }, source),
            item.summary && h(React.Fragment, null,
              h('span', { className: 'kode-activity-processed-dot', 'aria-hidden': true }, '·'),
              h('span', null, item.summary))))),
      h('div', { className: 'kode-activity-processed-side' },
        h('time', { className: 'kode-activity-processed-time' }, activityHumanTime(item.resolvedAt)),
        h(Button, {
          type: 'button', size: 'sm', variant: 'outline', disabled: !canOpen,
          title: canOpen ? undefined : kodeT('没有可返回的来源会话'),
          onClick: () => { if (canOpen) void openSession(sessionId) },
        }, kodeT('回到原会话'))))
  }
  function legacyPaItems(proposals, queue) {
    const rows = []
    function add(kind, id, title, excerpt, data, actions) {
      const key = data.payload?.entity_key || kind + ':' + id
      if (rows.some(r => r.entityKey === key)) return
      rows.push({ legacy: true, kind, id, entityKey: key, entity_key: key, data, title, excerpt, actions })
    }
    for (const p of proposals || []) if (p.status === 'pending') add('proposal', p.id, p.payload?.title || p.category, p.evidence, p, ['approve','reject','draft_worktree','trust_category_l3','ignore_demote'])
    for (const r of queue.requests || []) add('request', r.request_id, r.review.question, r.review.reason, r, ['choose'])
    for (const r of queue.receipts || []) if (!queue.feedback?.[r.receipt_id]) add('receipt', r.receipt_id, r.title, r.reason, r, ['override','complete'])
    for (const {policy, promotable} of queue.policies || []) if (promotable || policy.candidate) add('policy', policy.policy_id, policy.trigger_condition, policy.decision_rule, policy, promotable ? ['promote'] : ['confirm','dismiss'])
    return rows
  }

  // Only notification-class rows (`doc.notifications` plus unified `notice` / `watch`
  // completion items) are eligible for bulk read/clear. Approval and decision items
  // (`blocking`, `plan`, `workspace`, `outbound`, `task`, `proposal`, `request`,
  // `receipt`, `policy`, `promotion`, `plugin`) are never cleared in bulk.
  function activityNoticeTargets(data) {
    const summary = data?.summary ?? {}
    const attention = Array.isArray(data?.attentionItems) ? data.attentionItems : []
    const processed = Array.isArray(data?.processedItems) ? data.processedItems : []
    const notifications = Array.isArray(data?.notifications) ? data.notifications : []
    const pendingNotices = data?.unified
      ? attention.filter(item => !item.completed && item.kind === 'notice')
      : []
    const pendingWatches = data?.unified
      ? attention.filter(item => !item.completed && item.kind === 'watch' && Array.isArray(item.actions) && item.actions.includes('complete'))
      : []
    const processedNotices = data?.unified
      ? processed.filter(item => item.kind === 'notice')
      : []
    const unreadNoticeCount = Math.max(
      0,
      Math.trunc(Number(summary.unreadNoticeCount)) || 0,
      notifications.filter(notice => notice && notice.unread !== false).length,
      pendingNotices.length,
    )
    const readNoticeCount = Math.max(
      0,
      Math.trunc(Number(summary.readNoticeCount)) || 0,
      processedNotices.length,
    )
    const hasDocUnread = unreadNoticeCount > 0 || notifications.some(notice => notice && notice.unread !== false) || pendingNotices.length > 0
    const hasDocClearable = hasDocUnread || readNoticeCount > 0 || notifications.length > 0 || processedNotices.length > 0
    return {
      unreadNoticeCount,
      readNoticeCount,
      pendingNotices,
      pendingWatches,
      hasDocUnread,
      hasDocClearable,
      canMarkAllRead: hasDocUnread || pendingWatches.length > 0,
      canClearAll: hasDocClearable || pendingWatches.length > 0,
    }
  }

  function UnifiedActivityFeed({ slots, openSession, embedded, proposals, reload }) {
    const snapshot = useActivity()
    const [busy, setBusy] = useState('')
    const [actionError, setActionError] = useState('')
    const [detailKey, setDetailKey] = useState('')
    const [view, setView] = useState('pending')
    const [pluginBusy, setPluginBusy] = useState({})
    const [pluginErrors, setPluginErrors] = useState({})
    const [loadingMore, setLoadingMore] = useState(false)
    const [noticeBusy, setNoticeBusy] = useState('')
    const [confirmClear, setConfirmClear] = useState(false)
    const data = snapshot.data
    const [paOnly, filterPa] = useState(false)
    const [collabOnly, filterCollab] = useState(false)
    const [queue, setQueue] = useState({})
    useEffect(() => {
      if (!embedded || !data || data.unified) return
      const controller = new AbortController()
      paRequest('/decisions', { signal: controller.signal }).then(({data}) => {
        if (!controller.signal.aborted) setQueue(data)
      }).catch(e => { if (!controller.signal.aborted && e.status !== 404) setActionError(e.message) })
      return () => controller.abort()
    }, [embedded, data])
    const [undo, offer] = useState(null)
    useEffect(() => {
      if (!undo) return
      const timer = setTimeout(() => offer(null), 4000)
      return () => clearTimeout(timer)
    }, [undo])
    const update = key => { if (key) offer({ key }); void refreshActivity().catch(e => setActionError(e.message)) }
    const scoped = item => !paOnly || ['request','receipt','policy','promotion','proposal','collab'].includes(item.kind)
    const extra = embedded && !data?.unified ? legacyPaItems(proposals, queue) : []
    const attention = [...extra, ...(data?.attentionItems ?? []).filter(r => !extra.some(p => p.id === r.task?.id))].filter(scoped)
    const processed = (data?.processedItems ?? []).filter(item => !collabOnly || ['collab', 'receipt'].includes(item.kind))
    const summary = data?.summary ?? { badgeCount: 0, actionCount: 0, unreadNoticeCount: 0 }
    const noticeTargets = activityNoticeTargets(data)
    const snapshotRevision = data?.revision ?? null
    useEffect(() => {
      if (confirmClear) setConfirmClear(false)
    }, [snapshotRevision, noticeTargets.canClearAll])
    const clearConfirming = confirmClear && noticeTargets.canClearAll && !noticeBusy
    const runBulkNoticeAction = async mode => {
      if (noticeBusy || !data) return
      const isClear = mode === 'clear_all'
      if (isClear ? !noticeTargets.canClearAll : !noticeTargets.canMarkAllRead) return
      setNoticeBusy(mode)
      setConfirmClear(false)
      setActionError('')
      try {
        let next = data
        let changed = false
        if (isClear ? noticeTargets.hasDocClearable : noticeTargets.hasDocUnread) {
          const result = await activityCall({ action: mode })
          if (result?.summary) {
            applyActivitySnapshot(result)
            next = result
          }
          changed = true
        }
        if (next?.unified) {
          const remaining = (next.attentionItems ?? []).filter(item =>
            !item.completed
            && (item.kind === 'notice' || item.kind === 'watch')
            && item.entity_key
            && Array.isArray(item.actions)
            && item.actions.includes('complete'))
          if (remaining.length > 0) {
            let firstError = null
            for (const item of remaining) {
              try {
                await activityCall({
                  action: 'activity_act',
                  body: { entity_key: item.entity_key, action: 'complete', expected_version: item.updated_at },
                })
              } catch (error) {
                if (error?.status !== 409 && !firstError) firstError = error
              }
            }
            changed = true
            await refreshActivity()
            if (firstError) throw firstError
          } else if (!changed) {
            await refreshActivity()
          }
        } else if (!next?.summary) {
          await refreshActivity()
        }
      } catch (failure) {
        setActionError(failure.message || (isClear ? kodeT('清空通知失败') : kodeT('全部标为已读失败')))
        void refreshActivity().catch(() => {})
      } finally {
        setNoticeBusy('')
      }
    }
    const blockingItems = attention.filter(item => item.blocking === true || item.source?.type === 'session_interaction')
    const asyncItems = attention.filter(item => item.blocking !== true && item.source?.type !== 'session_interaction')
    const detailItem = detailKey ? asyncItems.find(item => item.entityKey === detailKey) : null
    const actTask = item => async body => {
      setBusy(item.entityKey); setActionError('')
      try {
        await taskAct(body)
        watchesWake?.()
        await refreshActivity()
        return true
      } catch (failure) {
        setActionError(failure.message || kodeT('无法处理这个事项'))
        return false
      } finally { setBusy('') }
    }
    const runPluginAction = async (item, action, payload = {}) => {
      const key = item.entityKey
      setPluginBusy(previous => ({ ...previous, [key]: action.id }))
      setPluginErrors(previous => {
        if (!Object.hasOwn(previous, key)) return previous
        const next = { ...previous }
        delete next[key]
        return next
      })
      try {
        const result = await activityCall({
          action: 'plugin_action',
          providerId: item.providerId,
          itemId: item.plugin?.itemId || item.itemId,
          actionId: action.id,
          payload: {
            ...(action.payload && typeof action.payload === 'object' ? action.payload : {}),
            ...(payload && typeof payload === 'object' ? payload : {}),
          },
        })
        if (result?.summary) applyActivitySnapshot(result)
        if (result?.ok === false) {
          setPluginErrors(previous => ({ ...previous, [key]: result.error || kodeT('活动操作失败') }))
        }
        return result
      } catch (failure) {
        const message = failure.message || kodeT('活动操作失败')
        setPluginErrors(previous => ({ ...previous, [key]: message }))
        void refreshActivity().catch(() => {})
        return { ok: false, error: message }
      } finally {
        setPluginBusy(previous => {
          if (previous[key] !== action.id) return previous
          const next = { ...previous }
          delete next[key]
          return next
        })
      }
    }
    const openItem = item => {
      if (item.blocking === true || item.source?.type === 'session_interaction') {
        const target = item.source?.targetSessionId || item.source?.sessionId
        if (target && openSession) void openSession(target)
        return
      }
      setDetailKey(item.entityKey)
    }
    const loadMoreProcessed = async () => {
      if (loadingMore || !data || !data.processedHasMore) return
      setLoadingMore(true)
      setActionError('')
      try {
        const current = activitySnapshot.data ?? data
        const baseProcessed = Array.isArray(current?.processedItems) ? current.processedItems : processed
        const offset = baseProcessed.length
        const next = await activityCall({ action: 'processed_page', offset, limit: 20 })
        const seen = new Set(baseProcessed.map(item => item.entityKey))
        const appended = (next.processedItems ?? []).filter(item => !seen.has(item.entityKey))
        const prevSummary = current?.summary ?? {}
        const nextSummary = next?.summary ?? {}
        // Preserve global summary counts across processed pagination so page-scoped
        // responses never jitter action/unread/read counters or disable bulk clear.
        const summary = {
          ...nextSummary,
          ...(prevSummary.actionCount !== undefined ? { actionCount: prevSummary.actionCount } : {}),
          ...(prevSummary.unreadNoticeCount !== undefined ? { unreadNoticeCount: prevSummary.unreadNoticeCount } : {}),
          ...(prevSummary.readNoticeCount !== undefined ? { readNoticeCount: prevSummary.readNoticeCount } : {}),
        }
        applyActivitySnapshot({
          ...next,
          summary,
          processedItems: baseProcessed.concat(appended),
          processedOffset: 0,
          processedLimit: baseProcessed.length + appended.length,
        })
      } catch (failure) {
        setActionError(failure.message || kodeT('加载已处理记录失败'))
      } finally { setLoadingMore(false) }
    }
    let body
    if (!data && !snapshot.error) {
      body = h('div', { className: 'kode-activity-skeleton kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: kodeT('正在读取活动提醒') }),
        h('div', { className: 'kode-memory-grid kode-activity-grid', 'aria-hidden': true },
          ...Array.from({ length: 4 }, (_, index) => h('div', { key: index, className: 'kode-memory-card kode-activity-skeleton-card' },
            h(SkeletonBar, { width: index % 2 ? '58%' : '76%' }),
            h(SkeletonBar, { width: '100%' }),
            h(SkeletonBar, { width: '68%' })))))
    } else if (!data && snapshot.error) {
      body = h('div', { className: 'kode-activity-error', role: 'alert' },
        h('div', null, h('strong', null, kodeT('无法读取活动提醒')), h('p', null, snapshot.error)),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void refreshActivity().catch(() => {}) }, kodeT('重试')))
    } else if (data?.unified) {
      const items = view === 'processed' ? processed : attention
      body = h(React.Fragment, null,
        view === 'processed' ? h('div', { className: 'kode-activity-collab-filter' },
          ...[false, true].map(only => h(Button, {
            key: String(only), 'aria-pressed': collabOnly === only, onClick: () => filterCollab(only),
          }, only ? kodeT('PA 协同与回执') : kodeT('全部'))))
          : embedded && h(Button, { onClick: () => filterPa(!paOnly) }, paOnly ? kodeT('PA 协同与回执') : kodeT('全部')),
        undo && h(Button, { onClick: async () => {
          try { await activityCall({ action: 'activity_act', body: { action: 'reopen', entity_key: undo.key } }); offer(null); update() }
          catch (e) { setActionError(e.message) }
        } }, kodeT('撤销')),
        actionError && h('p', { role: 'alert' }, actionError),
        !items.length && h('p', null, view === 'processed' ? kodeT('最近 24 小时暂无已处理记录') : kodeT('暂无待你处理的活动')),
        h('div', { className: 'kode-unified-grid' }, ...items.map(item => item.entity_key
          ? h(UnifiedActivityCard, { key: item.entityKey, item, openSession, refresh: update })
          : view === 'processed' ? h(ActivityProcessedRow, { key: item.entityKey, item, openSession })
          : h(ActivityPluginCard, { key: item.entityKey, item, onOpen: () => openItem(item), onPluginAction: runPluginAction, busy: pluginBusy[item.entityKey], error: pluginErrors[item.entityKey] }))),
        view === 'processed' && data.processedHasMore && h(Button, { onClick: loadMoreProcessed, disabled: loadingMore }, kodeT('加载更多')))
    } else if (view === 'processed') {
      body = processed.length
        ? h(React.Fragment, null,
            h('div', { className: 'kode-activity-processed-intro' },
              h('div', { className: 'kode-activity-processed-intro-main' },
                h('strong', null, kodeT('最近 24 小时或最近 50 条')),
                h('span', null, kodeT('按处理时间倒序'))),
              h('span', { className: 'kode-activity-processed-intro-note' },
                kodeT('只读回查 · 不参与角标 · 不提供撤销'))),
            h('ul', { className: 'kode-activity-processed-list', 'aria-label': kodeT('已处理记录') },
              ...processed.map(item => h(ActivityProcessedRow, { key: item.entityKey, item, openSession }))),
            h('div', { className: 'kode-activity-processed-foot' },
              h('span', { className: 'kode-activity-processed-count' },
                kodeT('已显示最近 {count} 条', { count: processed.length })),
              data?.processedHasMore && h(Button, {
                type: 'button', size: 'sm', variant: 'outline', disabled: loadingMore,
                onClick: () => void loadMoreProcessed(),
              }, loadingMore ? kodeT('加载中…') : kodeT('加载更多'))),
            h('p', { className: 'kode-activity-processed-note' },
              kodeT('审批反悔请回到原会话停止或继续提修改；已发送消息不可撤回。')))
        : h('div', { className: 'kode-activity-empty' },
            h('span', { className: 'kode-activity-empty-icon', 'aria-hidden': true }, activityIcon(20)),
            h('strong', null, kodeT('最近 24 小时暂无已处理记录')),
            h('p', null, kodeT('你在会话或活动提醒中完成的审批、回答与插件发送记录，会按处理时间倒序显示在这里。')))
    } else if (!attention.length) {
      body = h('div', { className: 'kode-activity-empty' },
        h('span', { className: 'kode-activity-empty-icon', 'aria-hidden': true }, h(IconCheckCircleOutlineRegular, { size: 20 })),
        h('strong', null, kodeT('暂无待你处理的活动')),
        h('p', null, kodeT('阻塞会话项、伙伴异步任务与插件活动项都已清空。有新事项需要确认时，侧栏「活动提醒」会重新亮起角标。')))
    } else {
      body = h('div', { className: 'kode-memory-list-frame kode-activity-pending-body' },
        blockingItems.length > 0 && h(React.Fragment, null,
          h('div', { className: 'kode-activity-section-heading is-blocking' },
            h('span', { className: 'kode-activity-section-icon', 'aria-hidden': true },
              h(IconWarningOutlineRegular, { size: 15 })),
            h('h2', null, kodeT('阻塞当前会话')),
            h('span', { className: 'kode-activity-section-count' },
              kodeT('{count} 项', { count: blockingItems.length })),
            h('span', { className: 'kode-activity-section-desc' },
              kodeT('待确认 / 计划待审 / 待回答 · 需回到原会话完成原生卡片'))),
          h('ul', { className: 'kode-memory-grid kode-activity-grid', 'aria-label': kodeT('阻塞当前会话') },
            ...blockingItems.map(item => h(ActivitySessionItem, {
              key: item.entityKey, item, openSession, busy: busy === item.entityKey,
            })))),
        asyncItems.length > 0 && h(React.Fragment, null,
          h('div', { className: `kode-activity-section-heading async${blockingItems.length ? ' has-divider' : ''}` },
            h('h2', null, kodeT('异步待办')),
            h('span', { className: 'kode-activity-section-count is-neutral' },
              kodeT('{count} 项', { count: asyncItems.length })),
            h('span', { className: 'kode-activity-section-desc' },
              kodeT('伙伴任务与插件活动项 · 点击卡片打开详情'))),
          h('ul', { className: 'kode-memory-grid kode-activity-grid', 'aria-label': kodeT('异步待办') },
            ...asyncItems.map(item => {
              if (item.legacy) return h(UnifiedActivityCard, { key: item.entityKey, item, openSession,
                refresh: () => { reload?.(); update() } })
              if (item.kind === 'plugin') {
                return h(ActivityPluginCard, {
                  key: item.entityKey,
                  item,
                  onOpen: () => openItem(item),
                  onPluginAction: runPluginAction,
                  busy: pluginBusy[item.entityKey] || '',
                  error: pluginErrors[item.entityKey] || '',
                })
              }
              return h(KanbanCard, {
                key: item.entityKey,
                item: { ...item, time: item.updatedAt },
                bot: item.bot,
                watch: item.watch,
                showBot: true,
                ui: () => ({ openSession }),
                busy: busy === item.entityKey,
                readOnly: false,
                host: 'local',
                onOpenSession: openSession,
                onAct: actTask(item),
                activityMeta: activityMetaFor(item),
                onCardOpen: () => openItem(item),
              })
            }))))
    }
    const drawer = detailItem && (detailItem.kind === 'plugin'
      ? h(ActivityPluginDrawer, {
          key: detailItem.entityKey,
          item: detailItem,
          openSession,
          onClose: () => setDetailKey(''),
          onPluginAction: runPluginAction,
          busy: pluginBusy[detailItem.entityKey] || '',
          error: pluginErrors[detailItem.entityKey] || '',
        })
      : h(ActivityTaskDetail, {
          key: detailItem.entityKey,
          item: detailItem,
          openSession,
          onClose: () => setDetailKey(''),
          onAct: actTask(detailItem),
          busy: busy === detailItem.entityKey,
          error: actionError,
        }))
    const actionCount = Math.max(0, Math.trunc(Number(summary.actionCount)) || 0)
    return h('div', { className: 'kode-activity-viewport' },
      h('div', {
        className: 'kode-activity-scroll',
        'data-drawer-open': detailItem ? 'true' : undefined,
        'aria-hidden': detailItem ? 'true' : undefined,
        inert: detailItem ? true : undefined,
      },
        h('div', { className: 'kode-memory-page kode-activity-page' },
          !embedded && h('header', { className: 'kode-activity-head' },
            h('div', { className: 'kode-activity-title' },
              h('span', { className: 'kode-activity-title-icon', 'aria-hidden': true }, activityIcon(18)),
              h('div', null,
                h('h1', null, kodeT('活动提醒')),
                h('p', null, data
                  ? (view === 'pending'
                    ? kodeT('阻塞会话项回到原会话完成；异步项可在卡片或详情中处理。')
                    : kodeT('只读回查最近已处理的活动。'))
                  : kodeT('正在读取…')))),
            h('div', { className: 'kode-activity-tools' },
              h(Button, {
                type: 'button',
                size: 'sm',
                variant: 'ghost',
                className: 'kode-activity-tool-btn',
                'data-activity-tool': 'read-all',
                disabled: !data || snapshot.loading || Boolean(noticeBusy) || !noticeTargets.canMarkAllRead,
                'aria-label': kodeT('全部标为已读'),
                title: noticeTargets.canMarkAllRead ? kodeT('将所有未读通知标为已读，不影响待审批任务') : kodeT('当前没有未读通知'),
                onClick: () => void runBulkNoticeAction('read_all'),
              }, h(IconMailReadOutlineRegular, { size: 14 }), noticeBusy === 'read_all' ? kodeT('处理中…') : kodeT('全部标为已读')),
              clearConfirming && h(Button, {
                type: 'button',
                size: 'sm',
                variant: 'ghost',
                className: 'kode-activity-tool-btn',
                'data-activity-tool': 'clear-cancel',
                disabled: Boolean(noticeBusy),
                onClick: () => setConfirmClear(false),
              }, kodeT('取消')),
              h(Button, {
                type: 'button',
                size: 'sm',
                variant: clearConfirming ? 'outline' : 'ghost',
                className: `kode-activity-tool-btn${clearConfirming ? ' is-confirming' : ''}`,
                'data-activity-tool': clearConfirming ? 'clear-confirm' : 'clear-all',
                disabled: !data || snapshot.loading || Boolean(noticeBusy) || !noticeTargets.canClearAll,
                'aria-label': clearConfirming ? kodeT('确认清空通知') : kodeT('清空通知'),
                title: noticeTargets.canClearAll ? kodeT('清空所有活动通知，不影响待审批任务') : kodeT('当前没有可清空的通知'),
                onClick: () => {
                  if (!noticeTargets.canClearAll || noticeBusy) return
                  if (!clearConfirming) {
                    setConfirmClear(true)
                    return
                  }
                  setConfirmClear(false)
                  void runBulkNoticeAction('clear_all')
                },
              }, h(IconTrashOutlineRegular, { size: 14 }), noticeBusy === 'clear_all'
                ? kodeT('清空中…')
                : clearConfirming
                  ? kodeT('确认清空通知')
                  : kodeT('清空通知')),
              h(Button, {
                type: 'button', size: 'sm', variant: 'ghost', disabled: snapshot.loading || Boolean(noticeBusy),
                'aria-label': kodeT('刷新活动提醒'),
                onClick: () => void refreshActivity().catch(() => {}),
              }, h(IconRefreshOutlineRegular, { size: 14 }), kodeT('刷新')))),
          h('nav', { className: 'kode-activity-tabs', role: 'tablist', 'aria-label': kodeT('活动筛选') },
            h('button', {
              type: 'button', role: 'tab', className: `kode-activity-tab${view === 'pending' ? ' is-active' : ''}`,
              'aria-selected': view === 'pending',
              onClick: () => { setView('pending'); setDetailKey(''); setActionError(''); setConfirmClear(false) },
            }, data?.unified ? kodeT('待处理') : kodeT('待你处理'), data && h('span', { className: 'kode-activity-tab-count' }, String(actionCount))),
            h('button', {
              type: 'button', role: 'tab', className: `kode-activity-tab${view === 'processed' ? ' is-active' : ''}`,
              'aria-selected': view === 'processed',
              onClick: () => { setView('processed'); setDetailKey(''); setActionError(''); setConfirmClear(false) },
            }, data?.unified ? kodeT('已完成') : kodeT('已处理'))),
          (snapshot.error || actionError) && h('div', { className: 'kode-activity-banner', role: 'alert' },
            h(IconWarningOutlineRegular, { size: 14 }), h('span', null, actionError || snapshot.error),
            h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: () => void refreshActivity().catch(() => {}) }, kodeT('重试'))),
          h('section', {
            className: 'kode-activity-panel',
            'aria-label': view === 'pending' ? kodeT('待你处理') : kodeT('已处理'),
          }, body))),
      drawer)
  }

  function ActivityPage(props) { return h(UnifiedActivityFeed, props) }

  function UnifiedActivityCard({ item, openSession, refresh }) {
    const [busy, lock] = useState(false)
    const [error, fail] = useState('')
    const [details, show] = useState(false)
    const { kind, title, excerpt, entity_key: entityKey, data } = item
    const collab = kind === 'collab' ? activityCollabCopy(data) : null
    const resolvedBotName = (typeof botsSnapshot === 'object' && botsSnapshot?.data?.bots?.find?.(b => b.id === (data?.bot || data?.bot_id))?.name)
      || data?.bot_name
      || data?.partner_name
      || ''
    const workspaceAccess = typeof extractWorkspaceAccessInfo === 'function'
      ? extractWorkspaceAccessInfo({ ...item, data }, resolvedBotName)
      : null
    const heading = workspaceAccess
      ? workspaceAccess.heading
      : collab
        ? [data?.task_title, data?.session_title, title].map(value => String(value ?? '').trim())
          .find(value => value && ![collab.label, data?.collab_kind, data?.action, excerpt].includes(value))
        : title
    const hasDetails = !collab || Boolean(data?.reason || data?.evidence || data?.bot_name || data?.bot_id || item.updated_at)
    const collabSession = data?.target_session_id || data?.session_id || item.sessionId
    const tone = workspaceAccess ? '#568bff'
      : collab ? ({ amber: '#f4b634', blue: '#568bff', green: '#4ed17e', violet: '#ac91fa', neutral: '#81858c' })[collab.tone]
      : kind === 'receipt' ? '#ac91fa' : ['task','notice','watch'].includes(kind) ? '#2dd4bf'
      : ['blocking','request'].includes(kind) ? '#f4b634' : '#568bff'
    const labels = { complete: kind === 'receipt' ? kodeT('认可 ✓') : kodeT('标记完成'),
      override: kodeT('推翻 ↩'), approve: kodeT('批准'), reject: workspaceAccess ? kodeT('拒绝') : kodeT('驳回'),
      promote: kodeT('确认晋升至 L1'), keep_review: kodeT('保持 L2'), confirm: kodeT('确认 L2 策略'), dismiss: kodeT('忽略'),
      draft_worktree: kodeT('草稿试跑'), trust_category_l3: kodeT('信任此类'),
      ignore_demote: kodeT('忽略降权'), send_outbound: kodeT('发送') }
    const categoryLabel = workspaceAccess ? kodeT('工作区权限')
      : collab ? (data?.bot_name || data?.bot_id || kodeT('伙伴'))
      : data.basis === 'alter_ego' ? [kodeT('主动托管'), data.partner_id].filter(Boolean).join(' · ') : data.bot || data.partner_id || data.category || data.policy_id || (kind === 'blocking' ? kodeT('阻塞当前会话') : kodeT('活动提醒'))
    const discuss = () => window.dispatchEvent(new CustomEvent('kode-pa-discuss-item', { detail: {
      quote: { text: [title, excerpt].filter(Boolean).join('\n'), author: categoryLabel,
        itemRef: { entityKey, categoryLabel, title, excerpt, tone, ...(kind === 'proposal' && { proposalId: item.id }) } } } }))
    const act = async (action, choice) => {
      lock(true); fail('')
      try {
        if (item.legacy && kind === 'proposal') {
          await paRequest('/proposals/' + encodeURIComponent(item.id) + '/review', { method: 'POST', body: {
            action: ({ approve: 'approve_once', reject: 'ignore_demote' })[action] || action, expected_version: data.version } })
        } else if (item.legacy) {
          await paRequest('/decisions', { method: 'POST', body: { action: action === 'complete' ? 'endorse' : action,
            [kind + '_id']: item.id, choice } })
        } else await activityCall({ action: 'activity_act', body: { entity_key: entityKey, action, choice, expected_version: item.updated_at } })
        show(false)
        refresh(action === 'complete' && kind !== 'receipt' ? entityKey : '')
      } catch (e) { fail(e.message); if (e.status === 409) refresh() } finally { lock(false) }
    }
    if (kind === 'promotion' && typeof PaHabitPromotionCard === 'function') {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(PaHabitPromotionCard, {
          policy: data,
          busy,
          promoted: Boolean(item.completed),
          onPromote: () => void act('promote'),
          onKeepReview: () => void act('keep_review'),
        }),
        error && h('div', { role: 'alert', style: { fontSize: 12, color: 'var(--kode-pa-danger-ink)' } }, error))
    }
    if (kind === 'proposal' && typeof parsePaEvolutionProposal === 'function' && typeof PaEvolutionApprovalCard === 'function') {
      const evoCandidate = { ...data, id: data?.id || item.id, title: data?.title || title, evidence: data?.evidence || excerpt, status: item.completed ? 'done' : (data?.status || 'pending') }
      if (parsePaEvolutionProposal(evoCandidate)) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h(PaEvolutionApprovalCard, {
            proposal: evoCandidate,
            busy,
            onApprove: () => void act('approve'),
            onReject: () => void act('reject'),
            onDiscuss: () => discuss(),
          }),
          error && h('div', { role: 'alert', style: { fontSize: 12, color: 'var(--kode-pa-danger-ink)' } }, error))
      }
    }
    const btn = (label, onClick, key = label, variant = 'outline') => h(Button, { key, type: 'button', size: 'sm', variant, disabled: busy, onClick }, label)
    const actionList = workspaceAccess && !(item.actions || []).length && !item.completed ? ['approve', 'reject'] : (item.actions || [])
    const actions = actionList.flatMap(action => action === 'choose'
      ? data.review.options.map(choice => btn((choice === data.review.recommended_option ? '★ ' : '') + choice, () => act(action, choice)))
      : [btn(labels[action], () => act(action), action, workspaceAccess && action === 'approve' ? 'primary' : 'outline')])
    const displayExcerpt = workspaceAccess ? (workspaceAccess.reason || '') : excerpt
    return h('article', { className: 'kode-unified-card', style: { '--bar': tone }, 'data-collab-kind': collab ? data?.collab_kind : undefined, 'data-workspace-access': workspaceAccess ? '1' : undefined },
      h('header', null,
        collab ? h('span', { className: 'kode-activity-collab-pill', 'data-kind': data?.collab_kind, 'data-state': data?.state }, collab.label)
          : h('span', null, item.completed ? '✓ ' : '● '),
        h('span', null, categoryLabel),
        h('time', null, item.updated_at ? new Date(item.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')),
      heading && h('strong', null, heading),
      workspaceAccess?.primaryPath && h('code', { className: 'kode-workspace-access-path' }, workspaceAccess.primaryPath),
      displayExcerpt && h('p', null, displayExcerpt),
      error && h('div', { role: 'alert' }, error),
      h('footer', null,
        collab
          ? collabSession && openSession && btn(kodeT('查看会话'), () => openSession(collabSession))
          : item.sessionId && openSession && btn(kodeT('查看会话'), () => openSession(item.sessionId)),
        btn(kodeT('和 PA 讨论'), discuss),
        ...(collab ? [] : actions.slice(0,2)),
        hasDetails && btn('···', () => show(true))),
      details && h('aside', { role: 'dialog', className: 'kode-unified-detail' },
        btn(kodeT('关闭'), () => show(false)), h('h3', null, heading || categoryLabel),
        workspaceAccess ? h(WorkspaceAccessDetails, { access: data?.payload?.workspace_access ?? data?.workspace_access, task: { ...item, data }, botName: workspaceAccess.partnerName, catalog: botsSnapshot.data?.workspaces })
        : collab ? h('div', { className: 'kode-activity-collab-detail' },
          h('section', null, h('h4', null, kodeT('动作与状态')),
            h('p', null, [collab.label, data?.state, data?.collab_kind].filter(Boolean).join(' · '))),
          h('section', null, h('h4', null, kodeT('原因或核验依据')),
            h('p', null, data?.reason || data?.evidence || item.excerpt || kodeT('无额外依据'))),
          h('section', null, h('h4', null, kodeT('关联伙伴与时间')),
            h('p', null, [categoryLabel, item.updated_at ? new Date(item.updated_at).toLocaleString() : ''].filter(Boolean).join(' · '))))
          : h('pre', null, JSON.stringify(data, null, 2)),
        h('footer', null, ...(collab ? [] : actions))))
  }
