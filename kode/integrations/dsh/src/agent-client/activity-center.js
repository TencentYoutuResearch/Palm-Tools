  // 活动提醒：统一聚合伙伴任务、关注运行、会话待处理与只读通知。
  const ACTIVITY_INTERACTION = {
    approval: { label: '待确认', tone: 'amber', title: '等待你确认操作' },
    'plan-review': { label: '计划待审', tone: 'blue', title: '计划等待你审阅' },
    question: { label: '待回答', tone: 'violet', title: '等待你回答问题' },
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
    const count = Math.max(0, Math.trunc(Number(summary?.badgeCount)) || 0)
    if (!count) return null
    const unread = Math.max(0, Math.trunc(Number(summary?.unreadNoticeCount)) || 0)
    const action = Math.max(0, Math.trunc(Number(summary?.actionCount)) || 0)
    const label = kodeT('{actions} 项待处理，{unread} 条未读通知', { actions: action, unread })
    return h('span', {
      className: `kode-bot-badge kode-activity-badge ${unread > 0 ? 'is-danger' : 'is-warning'}`,
      'aria-label': label,
      title: label,
    }, count > 99 ? '99+' : String(count))
  }
  function activityHumanTime(ms) {
    const value = Number(ms)
    if (!Number.isFinite(value) || value <= 0) return ''
    try { return new Date(value).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }
    catch { return '' }
  }
  function activityDeepLinkButton(notice, openSession) {
    const link = notice.deepLink
    if (!link) return null
    const taskCenter = notice.kind === 'task_center_sync' || link.entry === 'task-center' || link.type === 'task-center'
    const label = taskCenter ? kodeT('查看本轮新增') : kodeT('打开来源')
    const open = () => {
      if (taskCenter) {
        // Task Center owns its own loader and will send an ack after it loads the filtered batch.
        window.dispatchEvent?.(new CustomEvent('kode-activity-open-deeplink', { detail: link }))
        return
      }
      const target = link.targetSessionId || link.sessionId
      if (target) return void openSession?.(target)
      if (link.url) window.open?.(link.url, '_blank', 'noopener,noreferrer')
    }
    return h(Button, { type: 'button', size: 'sm', variant: taskCenter ? 'primary' : 'outline', onClick: open }, label)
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
  function ActivityWeComDraftCard({ item, onOpen, openSession }) {
    const info = activityWeComDraftData(item)
    const bot = item.bot
    const sessionId = info.sessionId
    return h('li', { className: 'kode-activity-wecom-card', 'data-attention-type': 'wecom_reply_draft' },
      h('div', { className: 'kode-activity-wecom-head' },
        bot && h('span', { className: 'kode-kanban-who' },
          h(BotAvatar, { bot, size: 18, showStatus: false }),
          h('span', null, bot.name)),
        h('span', { className: 'kode-activity-pill is-amber' }, kodeT('企微自动回复 · {chat}', { chat: info.chatName })),
        h('span', { className: 'kode-activity-time' }, activityHumanTime(item.updatedAt))),
      h('strong', { className: 'kode-activity-wecom-title' }, info.task.title || kodeT('企微回复草稿')),
      (info.summary || info.content) && h('p', { className: 'kode-activity-wecom-summary' }, info.summary || info.content),
      info.support && h('p', { className: 'kode-activity-wecom-support' }, info.support),
      info.background && h('details', { className: 'kode-activity-wecom-more' },
        h('summary', null, kodeT('展开完整上下文')),
        h('div', { className: 'kode-activity-wecom-more-body' }, info.background)),
      h('div', { className: 'kode-activity-wecom-actions' },
        h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: onOpen }, kodeT('查看详情并确认')),
        sessionId && openSession && h(Button, {
          type: 'button', size: 'sm', variant: 'ghost',
          onClick: () => void openSession(sessionId),
        }, kodeT('打开会话')),
        h('span', { className: 'kode-activity-note' }, kodeT('列表不直接外发，发送与编辑在详情确认'))))
  }
  function ActivityWeComDraftDetail({ item, onClose, onChanged, openSession }) {
    const info = activityWeComDraftData(item)
    const { task, draftId, sessionId, chatName, format } = info
    const [draft, setDraft] = useState(info.content)
    const [savedDraft, setSavedDraft] = useState(info.content)
    const [saveState, setSaveState] = useState('saved')
    const [phase, setPhase] = useState('pending')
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
      const status = String(result?.draft?.status ?? '')
      const message = result?.error || kodeT('企微草稿操作失败')
      setError(message)
      if (result?.needsReview || code === 'send_result_unknown' || status === 'needs-review') {
        setPhase('needs-review')
      } else if (['draft_expired', 'draft_not_found', 'task_expired', 'forbidden_chat', 'draft_already_resolved'].includes(code) || status === 'expired') {
        setPhase('expired')
        scheduleRefresh()
      } else if (code === 'draft_in_flight') {
        setPhase('pending')
        scheduleRefresh()
      }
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
    const foot = h(React.Fragment, null,
      h('div', { className: 'kode-activity-wecom-foot-note' }, kodeT('发送成功仅表示企微 API 已接受，不代表已送达或已读。')),
      h('div', { className: 'kode-activity-wecom-foot-actions' },
        phase === 'pending' && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: Boolean(busy), onClick: () => void ignoreDraft() },
          confirmIgnore ? kodeT('确认暂不处理') : kodeT('忽略 / 暂不处理')),
        confirmIgnore && h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy), onClick: () => setConfirmIgnore(false) }, kodeT('取消')),
        sessionId && h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: Boolean(busy), onClick: () => void openGroup() }, kodeT('打开群聊')),
        h('span', { className: 'kode-activity-wecom-foot-spacer' }),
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
    return h(Modal, {
      open: true, title: kodeT('企微回复草稿'), closeLabel: kodeT('关闭'),
      className: 'kode-activity-wecom-dialog',
      onClose: () => { if (dirty && phase === 'pending') void saveDraft(draft); onClose?.() },
      footer: foot,
    },
      h('div', { className: 'kode-activity-wecom-body' },
        h('header', { className: 'kode-activity-wecom-detail-head' },
          h('div', null,
            h('div', { className: 'kode-activity-wecom-eyebrow' }, kodeT('企业微信 · 自动回复审批')),
            h('h2', { className: 'kode-activity-wecom-detail-title' }, chatName),
            h('p', { className: 'kode-activity-wecom-detail-meta' },
              kodeT('{bot} 生成回复草稿 · {time} 更新', {
                bot: item.bot?.name || kodeT('伙伴'),
                time: activityHumanTime(item.updatedAt) || kodeT('刚刚'),
              }))),
          h('span', { className: `kode-activity-pill is-${phase === 'pending' ? 'amber' : phase === 'sent' ? 'green' : phase === 'needs-review' || phase === 'expired' ? 'rose' : 'blue'}` },
            phase === 'pending' ? kodeT('待确认') : phase === 'sent' ? kodeT('已提交') : phase === 'needs-review' ? kodeT('待确认结果') : phase === 'expired' ? kodeT('已失效') : phase === 'sending' ? kodeT('发送中') : kodeT('已忽略'))),
        h('div', { className: `kode-activity-wecom-banner is-${phaseCopy.tone}`, role: 'status' },
          h('strong', null, phaseCopy.title),
          h('span', null, phaseCopy.detail)),
        h('section', { className: 'kode-activity-wecom-section' },
          h('h3', null, kodeT('审批摘要')),
          info.summary && h('p', { className: 'kode-activity-wecom-summary is-detail' }, info.summary),
          info.support && h('p', { className: 'kode-activity-wecom-support' }, info.support),
          info.steps.length > 0 && h('ol', { className: 'kode-activity-wecom-steps' },
            ...info.steps.slice(0, 6).map((step, index) => h('li', { key: index }, step.title || step))),
          info.task.reason && info.task.reason.trim() !== info.summary && h('p', { className: 'kode-activity-wecom-note-text' }, info.task.reason)),
        h('section', { className: 'kode-activity-wecom-section' },
          h('h3', null, kodeT('完整上下文')),
          info.background
            ? h('div', { className: 'kode-activity-wecom-context' }, info.background)
            : h('p', { className: 'kode-activity-wecom-note-text' }, kodeT('企微插件未保留更多上下文。'))),
        h('section', { className: 'kode-activity-wecom-section' },
          h('div', { className: 'kode-activity-wecom-section-head' },
            h('h3', null, kodeT('回复草稿')),
            h('span', { className: 'kode-activity-wecom-draft-meta' },
              h('span', { className: 'kode-activity-pill is-neutral' }, format === 'text' ? 'text' : 'Markdown'),
              h('span', null, `${String(draft ?? '').length} / 4096`))),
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
            h('span', null, kodeT('发送前会按当前账号规则添加前缀，并再次校验本人未回复、任务有效性与限频规则。'))),
          error && h('div', { className: 'kode-activity-wecom-error', role: 'alert' }, error)),
        sessionId && openSession && h('button', {
          type: 'button', className: 'kode-activity-wecom-link', disabled: !sessionId,
          onClick: () => void openSession(sessionId),
        }, kodeT('打开来源会话'))))
  }
  function ActivitySessionItem({ item, openSession, busy, onOpen }) {
    const kind = item.source?.interactionKind
    const copy = ACTIVITY_INTERACTION[kind] ?? ACTIVITY_INTERACTION.question
    const target = item.source?.targetSessionId || item.source?.sessionId
    return h('li', { className: 'kode-activity-session', 'data-kind': kind },
      h('div', { className: 'kode-activity-session-head' },
        h('span', { className: `kode-activity-pill is-${copy.tone}` }, copy.label),
        h('strong', { className: 'kode-activity-session-title' }, item.title || copy.title),
        h('span', { className: 'kode-activity-time' }, activityHumanTime(item.updatedAt))),
      h('p', { className: 'kode-activity-session-summary' }, item.summary || copy.title),
      h('div', { className: 'kode-activity-session-actions' },
        h(Button, {
          type: 'button', size: 'sm', variant: 'primary', disabled: busy || !target || !openSession,
          onClick: () => { if (target) { void onOpen?.(); void openSession?.(target) } },
        }, kodeT('打开会话')),
        h('span', { className: 'kode-activity-note' }, kodeT('打开来源不会自动清除，完成后自动更新'))))
  }
  function ActivityNotification({ notice, busy, onRead, onReadAll, openSession }) {
    const unread = !notice.readAt
    const taskCenter = notice.kind === 'task_center_sync'
    const sourceLabel = notice.source?.label || notice.source?.type || kodeT('通知')
    const highlights = Array.isArray(notice.payload?.highlights) ? notice.payload.highlights : []
    const count = Number(notice.payload?.count) || 0
    return h('li', { className: 'kode-activity-notice', 'data-unread': unread || undefined, 'data-kind': notice.kind },
      h('span', { className: 'kode-activity-unread-dot', 'aria-label': unread ? kodeT('未读') : undefined }),
      h('div', { className: 'kode-activity-notice-main' },
        h('div', { className: 'kode-activity-notice-meta' },
          h('span', { className: `kode-activity-pill is-${taskCenter ? 'amber' : 'neutral'}` }, taskCenter ? kodeT('任务同步') : sourceLabel),
          !taskCenter && h('span', { className: 'kode-activity-source' }, sourceLabel),
          taskCenter && count > 0 && h('span', { className: 'kode-activity-source' }, kodeT('本轮新增 {n} 项', { n: count })),
          h('span', { className: 'kode-activity-time' }, activityHumanTime(notice.createdAt))),
        h('h3', { className: 'kode-activity-notice-title' }, notice.title),
        notice.body && h('p', { className: 'kode-activity-notice-body' }, notice.body),
        highlights.length > 0 && h('ul', { className: 'kode-activity-highlights' },
          ...highlights.slice(0, 5).map((item, index) => h('li', { key: item.taskKey || index },
            item.cause === 'mention' && h('span', { className: 'kode-activity-mention' }, '@你'),
            h('span', null, item.title || item.externalId || item.taskKey || kodeT('未命名任务'))))),
        h('div', { className: 'kode-activity-notice-actions' },
          activityDeepLinkButton(notice, openSession),
          unread && h(Button, {
            type: 'button', size: 'sm', variant: 'ghost', disabled: busy,
            onClick: () => void onRead?.(notice),
          }, kodeT('标为已读')),
          !unread && h('span', { className: 'kode-activity-read-note' }, kodeT('已读')))))
  }
  function ActivityPage({ slots, openSession }) {
    const snapshot = useActivity()
    const [tab, setTab] = useState('attention')
    const [busy, setBusy] = useState('')
    const [actionError, setActionError] = useState('')
    const [detailKey, setDetailKey] = useState('')
    const data = snapshot.data
    const attention = data?.attentionItems ?? []
    const notifications = data?.notifications ?? []
    const summary = data?.summary ?? { badgeCount: 0, actionCount: 0, unreadNoticeCount: 0 }
    const detailItem = detailKey ? attention.find(item => item.entityKey === detailKey) : null
    const tabButton = (id, label, count) => h('button', {
      key: id, type: 'button', className: 'kode-activity-tab', role: 'tab',
      'aria-selected': tab === id, 'aria-controls': `kode-activity-${id}`,
      onClick: () => setTab(id),
    }, label, h('span', { className: 'kode-activity-tab-count' }, String(count)))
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
    const readNotice = async notice => {
      setBusy(`notice:${notice.id}`); setActionError('')
      try {
        const next = await activityCall({ action: 'read', id: notice.id })
        applyActivitySnapshot(next)
      } catch (failure) { setActionError(failure.message) }
      finally { setBusy('') }
    }
    const readAll = async () => {
      setBusy('notices:all'); setActionError('')
      try {
        const next = await activityCall({ action: 'read_all' })
        applyActivitySnapshot(next)
      } catch (failure) { setActionError(failure.message) }
      finally { setBusy('') }
    }
    let body
    if (!data && !snapshot.error) {
      body = h('div', { className: 'kode-activity-skeleton kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: kodeT('正在读取活动提醒') }),
        ...Array.from({ length: 3 }, (_, index) => h('div', { key: index, className: 'kode-activity-skeleton-row', 'aria-hidden': true },
          h('span', { className: 'kode-activity-skeleton-dot' }),
          h('div', { className: 'kode-activity-skeleton-lines' }, h(SkeletonBar, { width: index === 1 ? '58%' : '76%' }), h(SkeletonBar, { width: '42%' })))))
    } else if (!data && snapshot.error) {
      body = h('div', { className: 'kode-activity-error', role: 'alert' },
        h('div', null, h('strong', null, kodeT('无法读取活动提醒')), h('p', null, snapshot.error)),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void refreshActivity().catch(() => {}) }, kodeT('重试')))
    } else if (tab === 'attention') {
      body = attention.length
        ? h('ul', { className: 'kode-activity-task-list', 'aria-label': kodeT('需要你处理') },
            ...attention.map(item => {
              if (item.attentionType === 'wecom_reply_draft') {
                return h(ActivityWeComDraftCard, {
                  key: item.entityKey, item,
                  openSession,
                  onOpen: () => setDetailKey(item.entityKey),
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
              })
            }))
        : h('div', { className: 'kode-activity-empty' },
            h('span', { className: 'kode-activity-empty-icon', 'aria-hidden': true }, h(IconCheckCircleOutlineRegular, { size: 20 })),
            h('strong', null, kodeT('暂时没有需要你处理的事项')),
            h('p', null, kodeT('新的审批、草稿、工作区权限或待回答会出现在这里。')))
    } else {
      body = notifications.length
        ? h('ul', { className: 'kode-activity-notices', 'aria-label': kodeT('通知/动态') },
            ...notifications.map(notice => h(ActivityNotification, {
              key: notice.id, notice, busy: busy === `notice:${notice.id}`,
              onRead: readNotice, onReadAll: readAll, openSession,
            })))
        : h('div', { className: 'kode-activity-empty' },
            h('span', { className: 'kode-activity-empty-icon', 'aria-hidden': true }, h(IconCheckOutlineRegular, { size: 20 })),
            h('strong', null, kodeT('暂时没有新的通知')),
            h('p', null, kodeT('完成报告和任务同步提醒会按时间出现在这里。')))
    }
    return h(React.Fragment, null,
      h('div', { className: 'kode-activity-page' },
      h('header', { className: 'kode-activity-head' },
        h('div', { className: 'kode-activity-title' },
          h('span', { className: 'kode-activity-title-icon', 'aria-hidden': true }, activityIcon(18)),
          h('div', null,
            h('h1', null, kodeT('活动提醒')),
            h('p', null, data ? kodeT('{actions} 项待处理 · {unread} 条未读', { actions: summary.actionCount, unread: summary.unreadNoticeCount }) : kodeT('正在读取…')))),
        h('div', { className: 'kode-activity-tools' },
          h(Button, {
            type: 'button', size: 'sm', variant: 'ghost', disabled: snapshot.loading,
            'aria-label': kodeT('刷新活动提醒'),
            onClick: () => void refreshActivity().catch(() => {}),
          }, h(IconRefreshOutlineRegular, { size: 14 }), kodeT('刷新')))),
      h('div', { className: 'kode-activity-tabs', role: 'tablist', 'aria-label': kodeT('活动提醒分层') },
        tabButton('attention', kodeT('需要你处理'), summary.actionCount),
        tabButton('notifications', kodeT('通知/动态'), summary.unreadNoticeCount),
        tab === 'notifications' && h('span', { className: 'kode-activity-tab-tools' },
          h(Button, {
            type: 'button', size: 'sm', variant: 'ghost',
            disabled: summary.unreadNoticeCount === 0 || busy === 'notices:all',
            onClick: () => void readAll(),
          }, kodeT('全部标为已读')))),
      (snapshot.error || actionError) && h('div', { className: 'kode-activity-banner', role: 'alert' },
        h(IconWarningOutlineRegular, { size: 14 }), h('span', null, actionError || snapshot.error),
        h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: () => void refreshActivity().catch(() => {}) }, kodeT('重试'))),
      h('section', { id: `kode-activity-${tab}`, className: 'kode-activity-panel', role: 'tabpanel', 'aria-label': tab === 'attention' ? kodeT('需要你处理') : kodeT('通知/动态') }, body)),
      detailItem && h(ActivityWeComDraftDetail, {
        key: detailItem.entityKey,
        item: detailItem,
        openSession,
        onClose: () => setDetailKey(''),
        onChanged: () => { watchesWake?.(); void refreshActivity().catch(() => {}) },
      }))
  }
