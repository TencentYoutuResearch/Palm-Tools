  // 活动提醒：统一聚合伙伴任务、关注运行、会话待处理与只读通知。
  const ACTIVITY_INTERACTION = {
    approval: { label: '待确认', tone: 'amber', title: '等待你确认操作' },
    'plan-review': { label: '计划待审', tone: 'blue', title: '计划等待你审阅' },
    question: { label: '待回答', tone: 'violet', title: '等待你回答问题' },
  }
  const ACTIVITY_WECOM_PHASE = {
    pending: { label: '待确认', health: 'needs_review' },
    sending: { label: '发送中', health: 'neutral' },
    sent: { label: '已提交（API 已接受）', health: 'used' },
    ignored: { label: '已暂不处理', health: 'neutral' },
    expired: { label: '已失效', health: 'flagged' },
    'needs-review': { label: '待确认结果', health: 'flagged' },
  }
  async function activityCall(body) {
    const response = await fetchHost('/api/kode/activity', body
      ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { credentials: 'same-origin', cache: 'no-store' }, 'local')
    const value = await parseHostJson(response)
    if (!response.ok) throw Object.assign(new Error(value.error ?? kodeT('活动提醒暂不可用')), { code: value.code, status: response.status })
    return value
  }
  let activitySnapshot = { data: null, error: '', loading: false, loaded: false }
  let activityPending = null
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
    if (activityPending) return activityPending
    publishActivity({ ...activitySnapshot, loading: true })
    activityPending = activityCall().then(
      data => {
        publishActivity({ data, error: '', loading: false, loaded: true })
        return data
      },
      error => {
        publishActivity({ ...activitySnapshot, error: error.message, loading: false, loaded: true })
        throw error
      },
    ).finally(() => { activityPending = null })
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
  function ActivityNavIcon({ size = sidebarIconSize } = {}) { return activityIcon(size) }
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
  const WECOM_CHAT_API = '/api/palm-device/wecom-chat'
  const WECOM_AUTO_API = '/api/palm-device/wecom-chat/unread-auto'
  async function wecomOwnerCall(path, body) {
    const response = await fetchHost(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, 'local')
    let value
    try { value = await parseHostJson(response) } catch (error) {
      if (error?.code === 'KODE_SERVICE_UPDATE_REQUIRED') {
        throw new Error(kodeT('企微插件接口不可用，请确认已启用 dsh-wecom-chat。'))
      }
      throw error
    }
    if (!response.ok) {
      throw Object.assign(new Error(value?.error || kodeT('企微草稿操作失败')), {
        code: value?.code, status: response.status, result: value,
      })
    }
    return value
  }
  function activityWeComDraftData(item) {
    const task = item.task ?? {}
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    const wecom = payload.wecom_chat && typeof payload.wecom_chat === 'object' ? payload.wecom_chat : {}
    const origin = payload.origin && typeof payload.origin === 'object' ? payload.origin : {}
    const chatName = String(wecom.chatName ?? origin.threadName ?? origin.threadId ?? '').trim()
    return {
      task, payload, wecom, origin,
      draftId: String(wecom.draftId ?? origin.externalId ?? '').trim(),
      sessionId: String(wecom.sessionId ?? task.session_uuid ?? '').trim(),
      chatName: chatName || kodeT('企微群聊'),
      content: String(wecom.content ?? payload.content ?? '').trim(),
      summary: String(payload.decision_summary ?? '').trim(),
      support: String(payload.decision_support ?? '').trim(),
      background: String(task.detail ?? '').trim(),
      steps: Array.isArray(payload.steps) ? payload.steps.filter(Boolean) : [],
      format: String(wecom.format ?? 'markdown'),
    }
  }
  function activityWeComInitialPhase(item, override = '') {
    if (override && ACTIVITY_WECOM_PHASE[override]) return override
    const info = activityWeComDraftData(item)
    const status = String(info.wecom.status ?? info.payload.wecom_status ?? '').trim()
    if (status === 'needs_review') return 'needs-review'
    if (ACTIVITY_WECOM_PHASE[status]) return status
    return info.wecom.needsReview || info.payload.needs_review ? 'needs-review' : 'pending'
  }
  function activityWeComFailurePhase(result) {
    const code = String(result?.code ?? '')
    const status = String(result?.draft?.status ?? '')
    if (result?.needsReview || code === 'send_result_unknown' || status === 'needs-review' || status === 'needs_review') return 'needs-review'
    if (['draft_expired', 'draft_not_found', 'task_expired', 'forbidden_chat', 'draft_already_resolved'].includes(code) || status === 'expired') return 'expired'
    if (code === 'draft_in_flight') return 'pending'
    return ''
  }
  function ActivityWeComDraftCard({ item, onOpen, onChanged, initialPhase = '', onPhase, draftOverride = '' }) {
    const info = activityWeComDraftData(item)
    const bot = item.bot
    const { draftId, sessionId, chatName } = info
    const currentDraft = String(draftOverride || info.content || '').trim()
    const [phase, setPhase] = useState(() => activityWeComInitialPhase(item, initialPhase))
    const [busy, setBusy] = useState('')
    const [error, setError] = useState('')
    const [confirmIgnore, setConfirmIgnore] = useState(false)
    useEffect(() => { onPhase?.(phase) }, [phase])
    const scheduleChanged = () => {
      const timer = setTimeout(() => onChanged?.(), 1200)
      timer?.unref?.()
    }
    const applyFailure = (result, fallback = 'pending') => {
      setError(result?.error || kodeT('企微草稿操作失败'))
      const next = activityWeComFailurePhase(result) || fallback
      setPhase(next)
      if (next !== 'pending' || result?.code === 'draft_in_flight') scheduleChanged()
    }
    const sendDraft = async () => {
      if (busy || phase !== 'pending') return
      if (!currentDraft) { setError(kodeT('回复内容不能为空')); return }
      if (!draftId) { setError(kodeT('缺少草稿标识，无法发送')); return }
      setBusy('send'); setError(''); setPhase('sending')
      try {
        const result = await wecomOwnerCall(WECOM_AUTO_API, { action: 'send-draft', draftId, sessionId, content: currentDraft })
        if (result?.ok === false) { applyFailure(result); return }
        setPhase('sent')
        onChanged?.()
        scheduleChanged()
      } catch (failure) {
        setPhase('pending')
        setError(kodeT('发送请求失败，草稿正文已保留：{message}', { message: failure.message }))
      } finally { setBusy('') }
    }
    const ignoreDraft = async () => {
      if (busy || phase !== 'pending') return
      if (!confirmIgnore) { setConfirmIgnore(true); return }
      setBusy('ignore'); setError('')
      try {
        const result = await wecomOwnerCall(WECOM_AUTO_API, { action: 'ignore-draft', draftId, sessionId })
        if (result?.ok === false) { applyFailure(result); return }
        setPhase('ignored')
        onChanged?.()
        scheduleChanged()
      } catch (failure) { setError(failure.message) }
      finally { setBusy(''); setConfirmIgnore(false) }
    }
    const phaseMeta = ACTIVITY_WECOM_PHASE[phase] ?? ACTIVITY_WECOM_PHASE.pending
    const bodyParts = []
    if (info.summary) bodyParts.push(info.summary)
    if (currentDraft && !info.summary.includes(currentDraft)) bodyParts.push(`${kodeT('当前草稿')}：${currentDraft}`)
    if (!bodyParts.length) bodyParts.push(info.task.reason || info.task.detail || kodeT('企微插件未保留摘要'))
    const rationale = phase === 'sent'
      ? kodeT('已提交，仅表示企微 API 已接受')
      : phase === 'needs-review'
        ? kodeT('上次发送结果未知，禁止自动重试')
        : kodeT('发送到：{chat} · 确认前不会外发', { chat: chatName })
    const actionButtons = []
    if (phase === 'pending') {
      actionButtons.push(h(Button, {
        key: 'ignore', type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy),
        onClick: () => void ignoreDraft(),
      }, confirmIgnore ? kodeT('确认暂不处理') : kodeT('暂不处理')))
      confirmIgnore && actionButtons.push(h(Button, {
        key: 'cancel', type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy),
        onClick: () => setConfirmIgnore(false),
      }, kodeT('取消')))
      actionButtons.push(h(Button, {
        key: 'send', type: 'button', size: 'sm', variant: 'primary',
        disabled: Boolean(busy) || !currentDraft,
        onClick: () => void sendDraft(),
      }, busy === 'send' ? kodeT('发送中…') : kodeT('发送到群')))
    } else if (phase === 'sending') {
      actionButtons.push(h(Button, { key: 'sending', type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('发送中…')))
    } else if (phase === 'sent') {
      actionButtons.push(h(Button, { key: 'sent', type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('已提交（API 已接受）')))
    } else if (phase === 'ignored') {
      actionButtons.push(h(Button, { key: 'ignored', type: 'button', size: 'sm', variant: 'outline', disabled: true }, kodeT('已暂不处理')))
    } else if (phase === 'expired') {
      actionButtons.push(h(Button, { key: 'expired', type: 'button', size: 'sm', variant: 'outline', disabled: true }, kodeT('已失效')))
    } else if (phase === 'needs-review') {
      actionButtons.push(h(Button, { key: 'review', type: 'button', size: 'sm', variant: 'outline', disabled: true }, kodeT('禁止重试')))
    }
    const openCard = () => {
      onPhase?.(phase)
      onOpen?.()
    }
    return h('li', {
      className: 'kode-memory-card kode-activity-wecom-card',
      'data-kind': 'gotcha',
      'data-attention-type': 'wecom_reply_draft',
      ...activityCardClickProps(openCard),
    },
      h('div', { className: 'kode-memory-card-head' },
        h('span', { className: 'kode-memory-scope' },
          bot ? h(BotAvatar, { bot, size: 16, showStatus: false }) : null,
          h('span', null, bot ? kodeT('伙伴 · {name}', { name: bot.name }) : kodeT('企业微信'))),
        h('span', { className: 'kode-memory-kind-pill', 'data-kind': 'gotcha' }, kodeT('企微自动回复')),
        h('span', { className: 'kode-memory-health-pill', 'data-health': phaseMeta.health }, phaseMeta.label),
        h('span', { className: 'kode-memory-meta' }, activityHumanTime(item.updatedAt))),
      h('strong', { className: 'kode-memory-title' }, info.task.title || kodeT('企微回复草稿')),
      h('div', { className: 'kode-memory-body' }, bodyParts.join('\n\n')),
      h('p', { className: 'kode-memory-rationale' }, rationale),
      error && h('div', { className: 'kode-activity-card-error', role: 'alert' }, error),
      h('div', { className: 'kode-memory-card-footer' },
        h('div', { className: 'kode-memory-tags' },
          h('span', { className: 'kode-memory-tag' }, '#企微'),
          h('span', { className: 'kode-memory-tag' }, `#${chatName}`),
          h('span', { className: 'kode-memory-tag' }, '#异步')),
        h('div', { className: 'kode-memory-actions' }, ...actionButtons)))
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
  function ActivityWeComDraftDetail({ item, onClose, onChanged, openSession, initialPhase = '', draftOverride = '', onDraft }) {
    const info = activityWeComDraftData(item)
    const { task, draftId, sessionId, chatName, format } = info
    const initialDraft = String(draftOverride || info.content || '')
    const [draft, setDraft] = useState(initialDraft)
    const [savedDraft, setSavedDraft] = useState(initialDraft)
    const [saveState, setSaveState] = useState('saved')
    const [phase, setPhase] = useState(() => activityWeComInitialPhase(item, initialPhase))
    const [busy, setBusy] = useState('')
    const [error, setError] = useState('')
    const [confirmIgnore, setConfirmIgnore] = useState(false)
    const saveEpoch = useRef(0)
    const dirty = draft !== savedDraft
    const editable = phase === 'pending' && !busy
    const scheduleRefresh = () => {
      const timer = setTimeout(() => onChanged?.(), 1200)
      timer?.unref?.()
    }
    const applyOwnerFailure = result => {
      const code = String(result?.code ?? '')
      const message = result?.error || kodeT('企微草稿操作失败')
      setError(message)
      const next = activityWeComFailurePhase(result)
      if (next) setPhase(next)
      if (next === 'expired' || next === 'needs-review' || code === 'draft_in_flight') scheduleRefresh()
    }
    const saveDraft = async (value = draft) => {
      const content = String(value ?? '').trim()
      if (phase !== 'pending' || !draftId || !content || content === savedDraft) return
      const epoch = ++saveEpoch.current
      setSaveState('saving')
      setError('')
      try {
        const result = await wecomOwnerCall(WECOM_AUTO_API, { action: 'edit-draft', draftId, sessionId, content })
        if (epoch !== saveEpoch.current) return
        if (result?.ok === false) { setSaveState('error'); applyOwnerFailure(result); return }
        setSavedDraft(content)
        onDraft?.(content)
        setSaveState('saved')
      } catch (failure) {
        if (epoch !== saveEpoch.current) return
        setSaveState('error')
        setError(failure.message)
      }
    }
    useEffect(() => {
      if (saveState !== 'dirty' || phase !== 'pending') return
      const timer = setTimeout(() => { void saveDraft(draft) }, 700)
      return () => clearTimeout(timer)
    }, [draft, saveState, phase])
    const sendDraft = async () => {
      if (busy || phase !== 'pending') return
      const content = String(draft ?? '').trim()
      if (!content) { setError(kodeT('回复内容不能为空')); return }
      if (!draftId) { setError(kodeT('缺少草稿标识，无法发送')); return }
      saveEpoch.current++
      setBusy('send'); setError(''); setPhase('sending')
      try {
        const result = await wecomOwnerCall(WECOM_AUTO_API, { action: 'send-draft', draftId, sessionId, content })
        if (result?.ok === false) { applyOwnerFailure(result); return }
        setSavedDraft(content)
        onDraft?.(content)
        setSaveState('saved')
        setPhase('sent')
        onChanged?.()
        scheduleRefresh()
      } catch (failure) {
        setPhase('pending')
        setError(kodeT('发送请求失败，草稿正文已保留：{message}', { message: failure.message }))
      } finally { setBusy('') }
    }
    const ignoreDraft = async () => {
      if (busy || phase !== 'pending') return
      if (!confirmIgnore) { setConfirmIgnore(true); return }
      saveEpoch.current++
      setBusy('ignore'); setError('')
      try {
        const result = await wecomOwnerCall(WECOM_AUTO_API, { action: 'ignore-draft', draftId, sessionId })
        if (result?.ok === false) { applyOwnerFailure(result); return }
        setPhase('ignored')
        onChanged?.()
        scheduleRefresh()
      } catch (failure) { setError(failure.message) }
      finally { setBusy(''); setConfirmIgnore(false) }
    }
    const openGroup = async () => {
      if (!sessionId) return
      setError('')
      try { await wecomOwnerCall(WECOM_CHAT_API, { action: 'open-wecom-room', sessionId }) }
      catch (failure) { setError(failure.message) }
    }
    const phaseCopy = {
      pending: {
        tone: 'warning', title: kodeT('确认后发送到群聊'),
        detail: kodeT('发送前将由企微插件再次校验目标群、任务有效性、本人是否已回复与限频规则。'),
      },
      sending: {
        tone: 'info', title: kodeT('正在发送'),
        detail: kodeT('请不要重复点击；结果以企微 API 返回为准。'),
      },
      sent: {
        tone: 'success', title: kodeT('已提交（API 已接受）'),
        detail: kodeT('发送成功仅表示企微 API 已接受，不代表已送达或已读。'),
      },
      ignored: {
        tone: 'neutral', title: kodeT('已暂不处理'),
        detail: kodeT('不会发送到群聊；原任务同步后自动从活动提醒移除。'),
      },
      expired: {
        tone: 'error', title: kodeT('草稿已失效'),
        detail: kodeT('本人已回复、任务或目标群已失效；不能继续发送。'),
      },
      'needs-review': {
        tone: 'error', title: kodeT('发送结果待确认'),
        detail: kodeT('上次发送结果未知，已禁止自动重试。请到群聊确认后再由原任务处理。'),
      },
    }[phase]
    const saveLabel = { saved: kodeT('草稿已保存'), saving: kodeT('正在保存…'), dirty: kodeT('有未保存修改'), error: kodeT('保存失败') }[saveState]
    const closeDraft = () => {
      if (dirty && phase === 'pending') void saveDraft(draft)
      onClose?.()
    }
    const extraSteps = info.steps.filter(step => {
      const title = String(step?.title ?? step ?? '').trim()
      return title && title !== info.support
    }).slice(0, 6)
    const foot = h(React.Fragment, null,
      h('div', { className: 'kode-activity-wecom-foot-note' }, kodeT('发送成功仅表示企微 API 已接受，不代表已送达或已读。')),
      h('div', { className: 'kode-activity-wecom-foot-actions' },
        phase === 'pending' && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy), onClick: () => void ignoreDraft() },
          confirmIgnore ? kodeT('确认暂不处理') : kodeT('忽略 / 暂不处理')),
        confirmIgnore && h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy), onClick: () => setConfirmIgnore(false) }, kodeT('取消')),
        sessionId && h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy), onClick: () => void openGroup() }, kodeT('打开群聊')),
        phase === 'pending' && h(Button, {
          type: 'button', size: 'sm', variant: 'primary',
          disabled: Boolean(busy) || !String(draft ?? '').trim(),
          onClick: () => void sendDraft(),
        }, busy === 'send' ? kodeT('发送中…') : kodeT('发送到群')),
        phase === 'sending' && h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('发送中…')),
        phase === 'sent' && h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('已提交（API 已接受）')),
        phase === 'ignored' && h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('已暂不处理')),
        phase === 'needs-review' && h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('禁止重试')),
        phase === 'expired' && h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: true }, kodeT('已失效'))))
    const headerAction = sessionId && openSession && h(Button, {
      type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy),
      onClick: () => { void openSession(sessionId); closeDraft() },
    }, kodeT('回到原始对话'))
    return h(ActivityDrawer, {
      eyebrow: kodeT('企业微信 · 自动回复审批'),
      title: chatName,
      meta: kodeT('{bot} 生成回复草稿 · {time} 更新', {
        bot: item.bot?.name || kodeT('伙伴'),
        time: activityHumanTime(item.updatedAt) || kodeT('刚刚'),
      }),
      actions: headerAction,
      footer: foot,
      onClose: closeDraft,
      className: 'kode-activity-wecom-drawer',
      children: h('div', { className: 'kode-activity-wecom-body', 'data-phase': phase },
        h('div', { className: `kode-activity-wecom-banner is-${phaseCopy.tone}`, role: 'status' },
          h('strong', null, phaseCopy.title),
          h('span', null, phaseCopy.detail)),
        h('section', { className: 'kode-activity-wecom-section' },
          h('h3', null, kodeT('审批摘要')),
          info.summary && h('p', { className: 'kode-activity-wecom-summary is-detail' }, info.summary),
          info.support && h('p', { className: 'kode-activity-wecom-support' }, info.support),
          extraSteps.length > 0 && h('ol', { className: 'kode-activity-wecom-steps' },
            ...extraSteps.map((step, index) => h('li', { key: index }, step.title || step))),
          info.task.reason && info.task.reason.trim() !== info.summary && h('p', { className: 'kode-activity-wecom-note-text' }, info.task.reason)),
        h('section', { className: 'kode-activity-wecom-section' },
          h('h3', null, kodeT('完整上下文')),
          info.background
            ? h('div', { className: 'kode-activity-wecom-context' }, info.background)
            : h('p', { className: 'kode-activity-wecom-note-text' }, kodeT('企微插件未保留更多上下文。'))),
        h('section', { className: 'kode-activity-wecom-section' },
          h('h3', null, kodeT('回复草稿')),
          h('textarea', {
            className: 'kode-activity-wecom-textarea',
            rows: 5, maxLength: 4096, value: draft,
            'aria-label': kodeT('编辑企微回复草稿'),
            disabled: !editable,
            readOnly: !editable,
            onChange: event => { setDraft(event.target.value); setSaveState('dirty'); setError('') },
            onBlur: event => { void saveDraft(event?.target?.value ?? draft) },
          }),
          h('div', { className: 'kode-activity-wecom-draft-foot' },
            h('span', { className: `kode-activity-wecom-save-state is-${saveState}`, role: 'status' }, saveLabel),
            h('span', { className: 'kode-activity-wecom-draft-count' }, `${String(draft ?? '').length} / 4096`),
            h('span', { className: 'kode-activity-pill is-neutral' }, format === 'text' ? 'text' : 'Markdown')),
          h('p', { className: 'kode-activity-wecom-note-text' },
            kodeT('发送前会按当前账号规则添加前缀，并再次校验本人未回复、任务有效性与限频规则。')),
          error && h('div', { className: 'kode-activity-wecom-error', role: 'alert' }, error))),
    })
  }
  function activityMemoryTone(tone) {
    return ({ amber: 'gotcha', blue: 'preference', violet: 'invariant', rose: 'dead_end', neutral: 'preference' })[tone] || 'preference'
  }
  function activityMetaFor(item) {
    const task = item.task ?? {}
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    if (item.source?.type === 'watch_run') {
      return { tone: 'dead_end', kind: '关注运行', kindTone: 'dead_end', state: '需要查看', stateTone: 'flagged' }
    }
    if (payload.workspace_access) {
      return { tone: 'invariant', kind: '工作区权限', kindTone: 'invariant', state: '异步', stateTone: 'neutral' }
    }
    if (task.kind === 'outbound') {
      return { tone: 'gotcha', kind: '待发送', kindTone: 'gotcha', state: '异步', stateTone: 'neutral' }
    }
    if (task.kind === 'plan') {
      if (payload.wecom_chat) {
        return { tone: 'gotcha', kind: '企微自动回复', kindTone: 'gotcha', state: '待确认', stateTone: 'needs_review' }
      }
      return { tone: 'preference', kind: '计划待审', kindTone: 'preference', state: '异步', stateTone: 'neutral' }
    }
    return { tone: 'recipe', kind: '待你确认', kindTone: 'recipe', state: '异步', stateTone: 'neutral' }
  }
  function ActivitySessionItem({ item, openSession, busy }) {
    const kind = item.source?.interactionKind
    const copy = ACTIVITY_INTERACTION[kind] ?? ACTIVITY_INTERACTION.question
    const target = item.source?.targetSessionId || item.source?.sessionId
    const tone = activityMemoryTone(copy.tone)
    const open = () => { if (target) void openSession?.(target) }
    return h('li', {
      className: 'kode-memory-card kode-activity-session-item',
      'data-kind': tone,
      'data-attention-type': 'session_interaction',
      'data-interaction-kind': kind || '',
      ...activityCardClickProps(open),
    },
      h('div', { className: 'kode-memory-card-head' },
        h('span', { className: 'kode-memory-scope' },
          item.bot ? h(BotAvatar, { bot: item.bot, size: 16, showStatus: false }) : null,
          h('span', null, item.bot ? kodeT('伙伴 · {name}', { name: item.bot.name }) : kodeT('来源会话'))),
        h('span', { className: 'kode-memory-kind-pill', 'data-kind': tone }, copy.label),
        h('span', { className: 'kode-memory-health-pill', 'data-health': 'needs_review' }, kodeT('阻塞当前会话')),
        h('span', { className: 'kode-memory-meta' }, activityHumanTime(item.updatedAt))),
      h('strong', { className: 'kode-memory-title' }, item.title || copy.title),
      h('div', { className: 'kode-memory-body' }, item.summary || copy.title),
      h('p', { className: 'kode-memory-rationale' },
        kodeT('进入来源会话查看完整内容并处理；原会话完成审批后这里会自动移除。')),
      h('div', { className: 'kode-memory-card-footer' },
        h('div', { className: 'kode-memory-tags' },
          h('span', { className: 'kode-memory-tag' }, `#${copy.label}`),
          h('span', { className: 'kode-memory-tag' }, '#阻塞')),
        h('div', { className: 'kode-memory-actions' },
          h(Button, {
            type: 'button', size: 'sm', variant: 'outline', className: 'kode-activity-action-blue',
            disabled: busy || !target || !openSession,
            onClick: open,
          }, kodeT('去会话处理')))))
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
    const workspace = payload.workspace_access
    const outbound = task.kind === 'outbound' ? String(payload.content ?? item.summary ?? '').trim() : ''
    const actionButtons = []
    if (task.status === 'needs_user' && task.id) {
      if (workspace || task.kind === 'plan') {
        actionButtons.push(
          h(Button, {
            key: 'reject', type: 'button', size: 'sm', variant: 'outline', disabled: busy || !onAct,
            onClick: () => void onAct?.({ action: 'task_reject', id: task.id, note: '' }),
          }, kodeT('不同意')),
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
    }, kodeT('回到原始对话'))
    const footer = actionButtons.length > 0
      ? h(React.Fragment, null,
          h('span', { className: 'kode-activity-detail-foot-note' }, kodeT('处理后自动更新活动提醒角标')),
          h('div', { className: 'kode-activity-detail-actions' }, ...actionButtons))
      : null
    const drawerMeta = [
      item.bot ? kodeT('伙伴 · {name}', { name: item.bot.name }) : '',
      meta.state,
      activityHumanTime(item.updatedAt),
    ].filter(Boolean).join(' · ')
    return h(ActivityDrawer, {
      eyebrow: meta.kind,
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
          h('strong', null, kodeT('支持：')), support),
        workspace && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('工作区权限')),
          h('div', { className: 'kode-memory-body kode-activity-body-block kode-activity-detail-block' },
            h(WorkspaceAccessDetails, { access: workspace, catalog: botsSnapshot.data?.workspaces }))),
        steps.length > 0 && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('步骤')),
          h('ol', { className: 'kode-activity-detail-steps' },
            ...steps.slice(0, 12).map((step, index) => h('li', { key: index }, step.title || step)))),
        outbound && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('待发送消息')),
          h('div', { className: 'kode-memory-body kode-activity-body-block kode-activity-detail-block' }, outbound)),
        background && background !== summary && h('section', { className: 'kode-activity-detail-section' },
          h('h3', null, kodeT('完整上下文')),
          h('div', { className: 'kode-activity-detail-context' }, background)),
        error && h('div', { className: 'kode-activity-card-error', role: 'alert' }, error)),
    })
  }
  function ActivityPage({ slots, openSession }) {
    const snapshot = useActivity()
    const [busy, setBusy] = useState('')
    const [actionError, setActionError] = useState('')
    const [detailKey, setDetailKey] = useState('')
    const [wecomPhases, setWecomPhases] = useState({})
    const [wecomDrafts, setWecomDrafts] = useState({})
    const data = snapshot.data
    const attention = data?.attentionItems ?? []
    const summary = data?.summary ?? { badgeCount: 0, actionCount: 0, unreadNoticeCount: 0 }
    const detailItem = detailKey
      ? attention.find(item => item.entityKey === detailKey && item.source?.type !== 'session_interaction')
      : null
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
    const openItem = item => {
      if (item.source?.type === 'session_interaction') {
        const target = item.source?.targetSessionId || item.source?.sessionId
        if (target && openSession) void openSession(target)
        return
      }
      if (item.attentionType === 'wecom_reply_draft') {
        setDetailKey(item.entityKey)
        return
      }
      if (item.source?.type === 'watch_run' && item.source?.sessionUuid && openSession) {
        void openSession(item.source.sessionUuid)
        return
      }
      setDetailKey(item.entityKey)
    }
    const refreshAfterChange = () => { watchesWake?.(); void refreshActivity().catch(() => {}) }
    const setWecomPhase = (key, next) => setWecomPhases(prev => prev[key] === next ? prev : { ...prev, [key]: next })
    const setWecomDraft = (key, next) => setWecomDrafts(prev => prev[key] === next ? prev : { ...prev, [key]: next })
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
    } else {
      body = attention.length
        ? h('div', { className: 'kode-memory-list-frame' },
            h('ul', { className: 'kode-memory-grid kode-activity-grid', 'aria-label': kodeT('待你处理') },
              ...attention.map(item => {
                if (item.attentionType === 'wecom_reply_draft') {
                  return h(ActivityWeComDraftCard, {
                    key: item.entityKey,
                    item,
                    initialPhase: wecomPhases[item.entityKey] || '',
                    draftOverride: wecomDrafts[item.entityKey] || '',
                    onOpen: () => setDetailKey(item.entityKey),
                    onChanged: refreshAfterChange,
                    onPhase: next => setWecomPhase(item.entityKey, next),
                  })
                }
                if (item.source?.type === 'session_interaction') {
                  return h(ActivitySessionItem, {
                    key: item.entityKey, item, openSession, busy: busy === item.entityKey,
                  })
                }
                return h(KanbanCard, {
                  key: item.entityKey,
                  item: item.source?.type === 'watch_run' ? { ...item, kind: 'run', time: item.updatedAt } : { ...item, time: item.updatedAt },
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
              })))
        : h('div', { className: 'kode-activity-empty' },
            h('span', { className: 'kode-activity-empty-icon', 'aria-hidden': true }, h(IconCheckCircleOutlineRegular, { size: 20 })),
            h('strong', null, kodeT('暂时没有需要你处理的事项')),
            h('p', null, kodeT('新的审批、草稿、工作区权限或待回答会出现在这里。')))
    }
    const drawer = detailItem && (detailItem.attentionType === 'wecom_reply_draft'
      ? h(ActivityWeComDraftDetail, {
            key: detailItem.entityKey,
            item: detailItem,
            initialPhase: wecomPhases[detailItem.entityKey] || '',
            draftOverride: wecomDrafts[detailItem.entityKey] || '',
            openSession,
            onDraft: next => setWecomDraft(detailItem.entityKey, next),
            onClose: () => setDetailKey(''),
            onChanged: refreshAfterChange,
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
    return h('div', { className: 'kode-activity-viewport' },
      h('div', {
        className: 'kode-activity-scroll',
        'data-drawer-open': detailItem ? 'true' : undefined,
        'aria-hidden': detailItem ? 'true' : undefined,
        inert: detailItem ? true : undefined,
      },
        h('div', { className: 'kode-memory-page kode-activity-page' },
          h('header', { className: 'kode-activity-head' },
            h('div', { className: 'kode-activity-title' },
              h('span', { className: 'kode-activity-title-icon', 'aria-hidden': true }, activityIcon(18)),
              h('div', null,
                h('h1', null, kodeT('活动提醒')),
                h('p', null, data ? kodeT('{actions} 项待处理', { actions: summary.actionCount }) : kodeT('正在读取…')))),
            h('div', { className: 'kode-activity-tools' },
              h(Button, {
                type: 'button', size: 'sm', variant: 'ghost', disabled: snapshot.loading,
                'aria-label': kodeT('刷新活动提醒'),
                onClick: () => void refreshActivity().catch(() => {}),
              }, h(IconRefreshOutlineRegular, { size: 14 }), kodeT('刷新')))),
          (snapshot.error || actionError) && h('div', { className: 'kode-activity-banner', role: 'alert' },
            h(IconWarningOutlineRegular, { size: 14 }), h('span', null, actionError || snapshot.error),
            h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: () => void refreshActivity().catch(() => {}) }, kodeT('重试'))),
          h('section', { className: 'kode-activity-panel', 'aria-label': kodeT('待你处理') }, body))),
      drawer)
  }
