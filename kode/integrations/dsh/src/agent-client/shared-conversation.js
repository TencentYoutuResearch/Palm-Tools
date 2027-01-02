  let sharedTarget = null, localSharedTarget = null
  const remoteSessionMemory = new Map()
  function openRemoteDeviceSession(deviceId, sessionId, session) {
    if (devicesSnapshot.activeDeviceId !== deviceId && !session) return
    if (sharedTarget?.deviceId === deviceId && sharedTarget.sessionId === sessionId) return
    conversationRequests.cancel()
    remoteSessionMemory.set(deviceId, sessionId)
    showShared({ kind: 'remote-device', deviceId, sessionId, session })
    reportRemoteSessionDiag({
      event: 'remote-session', nodeId: deviceId, sessionId, bootId: devicesSnapshot.hostBootId,
    })
  }
  function closeRemoteDeviceSession(deviceId) {
    conversationRequests.cancel()
    remoteSessionMemory.delete(deviceId)
    clearRemoteSessionDiag()
    showShared(null)
  }
  const sharedListeners = new Set(), sharedDrafts = new Map()
  const sharedStore = { subscribe: fn => { sharedListeners.add(fn); return () => sharedListeners.delete(fn) }, getSnapshot: () => sharedTarget }
  const showShared = target => { sharedTarget = target; for (const notify of sharedListeners) notify() }
  function SharedInteraction({ event, resolved, operate, disabled = false }) {
    const p = event.payload, id = p.request_id ?? p.question_id ?? p.plan_id
    const [values, setValues] = useState(() => Object.fromEntries(Object.entries(p.requested_schema?.properties ?? {}).filter(([, field]) => 'default' in field).map(([key, field]) => [key, field.default])))
    const [busy, setBusy] = useState(false), [done, setDone] = useState(false), [error, setError] = useState('')
    const keys = React.useRef(new Map())
    const act = async (kind, payload) => {
      if (disabled || busy || resolved || done) return
      setBusy(true); setError('')
      const fingerprint = JSON.stringify({ kind, payload })
      if (!keys.current.has(fingerprint)) keys.current.set(fingerprint, window.crypto?.randomUUID?.() ?? `response-${Date.now()}-${Math.random().toString(16).slice(2)}`)
      try { await operate(kind, payload, keys.current.get(fingerprint)); setDone(true) } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    const respond = response => act('answer', { request_id: id, response })
    const field = (key, spec) => {
      const required = p.requested_schema.required?.includes(key), value = values[key]
      const set = next => setValues(prior => ({ ...prior, [key]: next }))
      const choices = (spec.oneOf ?? spec.enum?.map(value => ({ const: value, title: String(value) })) ?? []).map(choice => ({ value: choice.const, label: choice.title ?? String(choice.const) }))
      return h('label', { className: 'kode-field', key }, h('span', null, `${spec.title ?? key}${required ? ' *' : ''}`), spec.description && h('span', { className: 'kode-config-note' }, spec.description),
        spec.type === 'boolean' ? h('select', { value: value === undefined ? '' : String(value), required, onChange: event => set(event.target.value === '' ? undefined : event.target.value === 'true') }, h('option', { value: '' }, '请选择'), h('option', { value: 'true' }, '是'), h('option', { value: 'false' }, '否')) :
        choices.length && !spec.allow_custom ? h('select', { value: value ?? '', required, onChange: event => set(event.target.value) }, h('option', { value: '' }, '请选择'), ...choices.map(choice => h('option', { value: choice.value, key: choice.value }, choice.label))) :
        spec.type === 'number' || spec.type === 'integer' ? h('input', { type: 'number', step: spec.type === 'integer' ? 1 : 'any', min: spec.minimum, max: spec.maximum, required, value: value ?? '', onChange: event => set(event.target.value === '' ? undefined : Number(event.target.value)) }) :
        h(React.Fragment, null, (choices.length || spec.items?.oneOf?.length) && h('p', { className: 'kode-config-note' }, `可选：${(choices.length ? choices.map(choice => choice.label) : spec.items.oneOf.map(choice => choice.title ?? choice.const)).join('；')}${spec.type === 'array' ? '（每行填写一项）' : ''}`), h('textarea', { rows: 2, required, minLength: spec.minLength, maxLength: spec.maxLength, value: Array.isArray(value) ? value.join('\n') : value ?? '', onChange: event => set(spec.type === 'array' ? event.target.value.split('\n').filter(value => value.trim()) : event.target.value) })))
    }
    return h('fieldset', { className: p.source === 'acp_permission' ? 'kode-permission-actions' : undefined, disabled: disabled || busy || done || resolved },
      p.message && h(MarkdownText, { text: typeof localMarkdownFileLinks === 'function' ? localMarkdownFileLinks(p.message) : p.message, labels: markdownLabels }),
      p.source === 'acp_permission' ? p.options.map(option => h(Button, { key: option.option_id, variant: option.option_id === 'allowed-once' ? 'primary' : undefined, onClick: () => void respond({ optionId: option.option_id }) }, option.label)) :
      p.requested_schema ? h('form', { onSubmit: event => { event.preventDefault(); void respond(p.source === 'acp_questions' ? { decision: 'allow', content: values } : { action: 'accept', content: values }) } }, ...Object.entries(p.requested_schema.properties ?? {}).map(([key, spec]) => field(key, spec)), h(Button, { type: 'submit', variant: 'primary' }, '提交回答'), h(Button, { type: 'button', onClick: () => void respond(p.source === 'acp_questions' ? { decision: 'deny' } : { action: 'cancel' }) }, '取消')) :
      event.type === 'plan_proposed' ? h(React.Fragment, null, h(Button, { onClick: () => void act('plan_response', { plan_id: id, accept: true }) }, '批准计划'), h(Button, { onClick: () => void act('plan_response', { plan_id: id, accept: false }) }, '拒绝')) :
      (p.options ?? []).map((option, index) => h(Button, { key: index, onClick: () => void act('answer', { question_id: id, choice_index: index, submit: true }) }, typeof option === 'string' ? option : option.label ?? option.text)),
      (done || resolved) && h('p', { role: 'status', className: 'kode-config-note' }, '已处理'), h(Failure, { text: error }))
  }
  const emptyLocalStatuses = new Map(), emptyLocalSubscribe = () => () => {}, emptyLocalSnapshot = () => emptyLocalStatuses
  function LocalApprovals({ sessionId }) {
    const statusSource = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const statusSourceKey = typeof cordisKey === 'function'
      ? cordisKey(statusSource)
      : (typeof Symbol === 'function' && statusSource && typeof statusSource === 'object' ? (statusSource[Symbol.for('cordis.original')] ?? statusSource) : statusSource)
    const statusSourceRef = typeof useRef === 'function' ? useRef(statusSource) : { current: statusSource }
    statusSourceRef.current = statusSource
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribePending = stabilize(
      listener => (statusSourceKey && typeof statusSourceRef.current?.subscribe === 'function' ? statusSourceRef.current.subscribe(listener) : emptyLocalSubscribe(listener)),
      [statusSourceKey],
    )
    const getPendingSnapshot = stabilize(
      () => (statusSourceKey && typeof statusSourceRef.current?.getSnapshot === 'function' ? statusSourceRef.current.getSnapshot() : emptyLocalSnapshot())?.get?.(sessionId)?.pendingInteraction?.kind === 'approval',
      [statusSourceKey, sessionId],
    )
    const nativePending = useSyncExternalStore(subscribePending, getPendingSnapshot)
    const host = transport?.current ?? 'local'
    const [rows, setRows] = useState([])
    useEffect(() => {
      if (nativePending) { setRows([]); return }
      const controller = new AbortController()
      let timer, last = "", delay = 1500
      const refresh = async () => {
        try {
          const response = await fetchHost('/api/kode/shared-session?approvals=' + encodeURIComponent(sessionId), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal }, host)
          if (response.ok) {
            const value = await parseHostJson(response)
            if (!controller.signal.aborted) {
              const next = value.approvals ?? [], fingerprint = JSON.stringify(next)
              if (fingerprint !== last) { last = fingerprint; setRows(next) }
              delay = next.length ? 1500 : Math.min(5000, delay * 2)
            }
          }
        } catch {} finally {
          if (!controller.signal.aborted) timer = setTimeout(refresh, delay)
        }
      }
      void refresh()
      return () => { controller.abort(); clearTimeout(timer) }
    }, [sessionId, host, nativePending])
    if (nativePending) return null
    const operate = async (_, payload) => {
      const response = await fetchHost('/api/kode/shared-session', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'local_approval', session_id: sessionId, payload }) }, host)
      if (!response.ok) throw new Error((await parseHostJson(response)).error ?? '审批提交失败')
    }
    return rows.map(payload => h('section', { key: payload.request_id, className: 'kode-permission-card', 'aria-label': '操作审批' },
      h('strong', null, '允许此操作？'), h('pre', null, payload.question),
      h(SharedInteraction, { event: { payload }, operate })))
  }
  function SharedConversation({ target, embedded = false }) {
    const { session, host } = target
    const [events, setEvents] = useState([]), [draft, setDraft] = useState(() => sharedDrafts.get(`${host}:${session.id}`) ?? ''), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const composer = React.useRef(null)
    const requestId = React.useRef(null), scroll = React.useRef(null), wake = React.useRef(null)
    const request = async (body, from = 0, signal, wait = 0, afterSeq) => {
      const response = await fetchHost(body ? '/api/kode/shared-session' : `/api/kode/shared-session?id=${session.id}${from ? `&from=${from}` : ''}${wait ? `&wait_ms=${wait}` : ''}${afterSeq === undefined ? '' : `&after_seq=${afterSeq}`}`, { credentials: 'same-origin', cache: 'no-store', signal, ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }, host)
      const value = await parseHostJson(response)
      if (!response.ok) throw new Error(value.error ?? '会话连接暂不可用，请重试。')
      return value
    }
    useEffect(() => {
      const stop = new AbortController()
      let timer, pending = false, cursor = 0, seqCursor, delay = 500, requested = false, initialized = false
      setEvents([])
      const refresh = async () => {
        if (pending || stop.signal.aborted) return
        if (globalThis.document?.hidden) { timer = setTimeout(refresh, 8000); return }
        pending = true; clearTimeout(timer)
        try {
          const started = Date.now()
          const value = await request(undefined, cursor, stop.signal, initialized ? 10000 : 0, seqCursor)
          if (stop.signal.aborted) return
          initialized = true
          // Runtime timestamps are durable strictly increasing cursors. Older
          // Hosts may ignore from; do not append already delivered events.
          // Newer Hosts expose an exclusive semantic seq cursor: use it when
          // present, but keep the ts cursor (and `from`) for hosts that do not.
          const rows = value.events ?? []
          const hasSeq = event => Number.isSafeInteger(event.seq) && event.seq >= 0
          const seqRows = rows.filter(hasSeq)
          const seqAware = seqCursor !== undefined || seqRows.length > 0
          const batch = rows.filter(event => hasSeq(event) && seqAware ? event.seq > (seqCursor ?? -1) : event.ts >= cursor)
          if (seqAware) {
            seqCursor = Math.max(seqCursor ?? 0, ...seqRows.map(event => event.seq))
            // `cursor_seq` is the server read watermark; `latest_seq` is only a
            // global liveness hint, so never use it to drop local events.
            const watermark = Number(value.cursor_seq)
            if (Number.isSafeInteger(watermark) && watermark >= 0) seqCursor = Math.max(seqCursor, watermark)
          }
          if (batch.length) {
            cursor = Math.max(cursor, Math.max(...batch.map(event => event.ts)) + 1)
            setEvents(previous => retainConversation([...previous, ...batch]))
          }
          delay = batch.length || Date.now() - started >= 9000 ? 100 : Math.min(8000, delay * 2)
          setError(previous => previous ? '' : previous)
        } catch (error) { if (!stop.signal.aborted) { setError(error.message); delay = Math.min(8000, delay * 2) } }
        finally {
          pending = false
          if (!stop.signal.aborted) { timer = setTimeout(refresh, requested ? 0 : delay); requested = false }
        }
      }
      wake.current = () => { delay = 500; if (pending) requested = true; else void refresh() }
      const onVisible = () => { if (!globalThis.document?.hidden) wake.current?.() }
      globalThis.document?.addEventListener?.('visibilitychange', onVisible)
      void refresh()
      return () => { stop.abort(); clearTimeout(timer); wake.current = null; globalThis.document?.removeEventListener?.('visibilitychange', onVisible) }
    }, [host, session.id])
    const resolved = new Set(events.filter(event => event.type === 'interaction.resolved').map(event => event.payload.request_id))
    const operate = async (kind, payload, request_id) => { const result = await request({ session_id: session.id, kind, payload, request_id }); wake.current?.(); return result }
    const rows = React.useMemo(() => {
      const merged = new Map()
      for (const event of events) {
        if (!['message', 'tool_use', 'ask_user_question', 'plan_proposed'].includes(event.type)) continue
        // Payload ids still win so partial updates keep merging; a seq is a
        // more stable fallback than ts for events without an id.
        const key = `${event.type}:${event.payload.id ?? event.payload.tool_use_id ?? event.payload.question_id ?? event.payload.plan_id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        merged.set(key, { ...event, payload: { ...prior?.payload, ...event.payload } })
      }
      return [...merged.values()]
    }, [events])
    const send = async event => { event?.preventDefault(); if (busy || !draft.trim()) return; setBusy(true); setError(''); requestId.current ??= window.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(16).slice(2)}`; try { await request({ session_id: session.id, kind: 'input', payload: { text: draft }, request_id: requestId.current }); sharedDrafts.delete(`${host}:${session.id}`); setDraft(''); requestId.current = null; wake.current?.() } catch (error) { setError(error.message) } finally { setBusy(false) } }
    const interrupt = async () => { setError(''); try { await request({ session_id: session.id, kind: 'interrupt', payload: {} }); wake.current?.() } catch (error) { setError(error.message) } }
    const addReference = file => {
      if (!composer.current || composer.current.disabled) return
      const text = appendMediaReference(composer.current.value, file)
      setDraft(text)
      sharedDrafts.set(`${host}:${session.id}`, text)
      requestId.current = null
      requestAnimationFrame(() => composer.current?.focus())
    }
    const preview = file => openConversationPreview({ ...file, addReference, shared: true })
    return h('section', { className: 'kode-shared-conversation', 'aria-label': session.title },
      !embedded && h('header', null, h('div', null, h('strong', null, session.title), h('p', { className: 'kode-config-note' }, '由 Kode GUI 持有的会话')), h(Button, { onClick: () => showShared(null) }, '返回 dsh 会话')),
      h('div', { className: 'kode-shared-messages', ref: scroll, 'aria-live': 'polite' }, !rows.length && h('p', { className: 'kode-config-note' }, '等待会话消息…'), ...rows.map((event, index) => {
        const text = event.payload.text ?? event.payload.question ?? event.payload.plan ?? event.payload.output ?? ''
        const split = splitAttachmentText(text)
        const attachments = split.attachments.map(item => {
          const file = { host, sessionId: session.id, path: item.path, kind: item.kind }
          const source = conversationMediaSource(file)
          const openPreview = () => preview(file)
          const open = event => {
            if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(file, { event })) return
            openPreview()
          }
          return { ...item, src: transport?.path(source, host) ?? source, open, trigger: remoteMediaTrigger(file, openPreview, addReference) }
        })
        return h('div', { className: 'kode-relay', key: `${event.type}:${event.payload.id ?? event.payload.tool_use_id ?? event.payload.question_id ?? index}` },
        h('strong', null, event.type === 'message' ? event.payload.role === 'user' ? '你' : 'Agent' : event.type === 'tool_use' ? event.payload.name ?? '工具' : '需要回应'),
        h(RemoteMediaMarkdown, { file: { host, sessionId: session.id }, preview, addReference, streaming: event.type !== 'message' || event.payload.streaming === true, text: split.text, labels: markdownLabels }),
        ['ask_user_question', 'plan_proposed'].includes(event.type) && h(SharedInteraction, { event, resolved: event.payload.resolved === true || resolved.has(event.payload.request_id ?? event.payload.question_id ?? event.payload.plan_id), operate }),
        event.type === 'tool_use' && event.payload.input && h('details', null, h('summary', null, '查看输入'), h('pre', null, typeof event.payload.input === 'string' ? event.payload.input : JSON.stringify(event.payload.input, null, 2))),
        attachments.length > 0 && h(AttachmentPreviews, { attachments, side: event.payload.role }),
      ) })),
      embedded ? h(Failure, { text: error }) : h('form', { className: 'kode-shared-composer', onSubmit: send }, h(Failure, { text: error }), h('label', { className: 'kode-field' }, '发送消息', h('textarea', { ref: composer, value: draft, rows: 3, disabled: busy, onChange: event => { const text = event.target.value; setDraft(text); sharedDrafts.set(`${host}:${session.id}`, text); requestId.current = null } })), h('div', null, h(Button, { type: 'button', onClick: interrupt }, '中断'), h(Button, { type: 'submit', variant: 'primary', disabled: busy || !draft.trim() }, busy ? '正在发送…' : '发送'))),
    )
  }
  // History requests are cursor-based. Keep only the newest cumulative
  // snapshot per message, and charge each immutable event once.
  const historySizes = new WeakMap()
  function retainConversation(events, limit = 1200, budget = 4 * 1024 * 1024) {
    const kept = [], messages = new Set()
    for (let index = events.length - 1; index >= 0 && kept.length < limit; index--) {
      const event = events[index]
      if (event.type === 'message' && event.payload?.id != null) {
        const id = event.payload.id
        if (event.payload.streaming && messages.has(id)) continue
        messages.add(id)
      }
      let size = historySizes.get(event)
      if (size === undefined) {
        size = 2 * JSON.stringify(event).length
        historySizes.set(event, size)
      }
      if (kept.length && size > budget) break
      kept.push(event)
      budget -= size
    }
    return kept.reverse()
  }
  const filePreviewTab = 'kode-file-preview'
  let floatingPreview = null
  const floatingPreviewListeners = new Set()
  const floatingPreviewStore = {
    subscribe(listener) { floatingPreviewListeners.add(listener); return () => floatingPreviewListeners.delete(listener) },
    getSnapshot: () => floatingPreview,
    set(file) { floatingPreview = file; for (const listener of floatingPreviewListeners) listener() },
  }
  function showFloatingPreview(file) {
    floatingPreviewStore.set({ ...file, navigate: showFloatingPreview })
  }
  function previewReferenceAction(file) {
    const insert = file.addReference ?? (!file.node && !file.shared ? nativeMediaReferenceAction(avatarContext, file) : undefined)
    if (!insert) return undefined
    return () => {
      if (file.navigate === showFloatingPreview) floatingPreviewStore.set(null)
      insert(file)
    }
  }
  function FloatingMediaPreview({ useContextMenu }) {
    const file = useSyncExternalStore(floatingPreviewStore.subscribe, floatingPreviewStore.getSnapshot)
    if (!file) return null
    const Preview = file.kind === 'directory' ? ConversationDirectoryPreview : ConversationFilePreview
    return h(Modal, { open: true, title: kodeT('文件预览'), closeLabel: kodeT('关闭'), onClose: () => floatingPreviewStore.set(null) },
      h(Preview, { key: file.path, file, useContextMenu }))
  }
  const videoPreviewTab = 'kode-video-preview'
  const directoryPreviewTab = 'kode-directory-preview'
  function workspaceFileUrl(file, action) {
    if (file.node) return nodeApiPath(file.node, `sessions/${encodeURIComponent(file.sessionId)}/fs-${action}?` + new URLSearchParams({ path: file.path }))
    const query = new URLSearchParams({ path: file.path, session_id: file.sessionId })
    if (file.device) query.set('device_id', file.device)
    return '/api/kode/fs/' + action + '?' + query
  }
  function openConversationPreview(file) {
    if (!file?.path || file.sessionId == null || file.sessionId === '') return
    avatarContext.get('sidebarRight').openTab(file.kind === 'directory' ? directoryPreviewTab : attachmentKind(file.path) === 'video' ? videoPreviewTab : filePreviewTab, { params: { ...file, host: file.host ?? 'local', sessionId: String(file.sessionId) } })
  }
  function ConversationPreviewTab({ useTabInfo, useContextMenu }) {
    const file = useTabInfo().tab.navigation.params
    if (!file?.path) return null
    return h(file.kind === 'directory' ? ConversationDirectoryPreview : ConversationFilePreview, { key: JSON.stringify([file.host, file.device, file.sessionId, file.path]), file, useContextMenu, tabPreview: true })
  }
  function ConversationPreviewTitle({ useTabInfo }) {
    const file = useTabInfo().tab.navigation.params
    const title = file?.path?.split(/[\\/]/).filter(Boolean).at(-1) || kodeT('文件预览')
    return file && file.kind !== 'directory'
      ? h('span', { 'data-kode-preview-title': JSON.stringify([file.path, file.host, file.device, file.sessionId]) }, title)
      : title
  }
  function conversationMediaSource(file) {
    const query = new URLSearchParams({ path: file.path })
    if (file.node) return nodeApiPath(file.node, `sessions/${encodeURIComponent(file.sessionId)}/media?${query}`)
    if (file.sessionId != null) query.set('session_id', file.sessionId)
    if (file.device) query.set('device_id', file.device)
    return '/api/kode/fs/media?' + query
  }
  function previewMediaTrigger(file, getTriggerProps, url) {
    const navigate = () => (file.navigate ?? openConversationPreview)(file)
    const { kind, sessionId, path } = file
    if (!getTriggerProps || file.navigate === showFloatingPreview || file.node || file.shared
      || !['file', 'directory', 'image', 'video'].includes(kind)) {
      return remoteMediaTrigger(file, navigate, file.addReference)
    }
    return getTriggerProps(() => ({ kind, value: {
      sessionId, path, url: new URL(url ?? conversationMediaSource(file), document.baseURI).href,
    } }))
  }

  function formatPreviewSize(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let unit = 0
    while (bytes >= 1024 && unit < units.length - 1) {
      bytes /= 1024
      unit += 1
    }
    const value = new Intl.NumberFormat(undefined, { minimumFractionDigits: unit ? 1 : 0, maximumFractionDigits: unit ? 1 : 0 }).format(bytes)
    return value + ' ' + units[unit]
  }
  function ConversationDirectoryPreview({ file, useContextMenu }) {
    const [showHidden, setShowHidden] = useState(false)
    const [listing, setListing] = useState(null)
    const [failed, setFailed] = useState(false)
    const { getTriggerProps } = useContextMenu?.() ?? {}
    useEffect(() => {
      const controller = new AbortController()
      fetchHost(workspaceFileUrl(file, 'list'), { signal: controller.signal }, file.host)
        .then(response => {
          if (!response.ok) throw new Error(String(response.status))
          return response.json()
        })
        .then(result => { if (!controller.signal.aborted) setListing(result) })
        .catch(() => { if (!controller.signal.aborted) setFailed(true) })
      return () => controller.abort()
    }, [file])
    const path = file.path.replace(/[\\/]+$/, '')
    const parent = path.replace(/[^\\/]+$/, '') || '.'
    const navigate = file.navigate ?? openConversationPreview
    const trail = file.trail ?? []
    const insert = previewReferenceAction(file)
    const ButtonComp = typeof Button !== 'undefined' && (typeof Button === 'function' || (Boolean(Button) && typeof Button === 'object' && ('$$typeof' in Button || typeof Button.render === 'function'))) ? Button : null
    const CheckboxComp = typeof Checkbox !== 'undefined' && (typeof Checkbox === 'function' || (Boolean(Checkbox) && typeof Checkbox === 'object' && ('$$typeof' in Checkbox || typeof Checkbox.render === 'function'))) ? Checkbox : null
    const actionBtn = (props, label) => ButtonComp != null
      ? h(ButtonComp, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-preview-action', ...props }, label)
      : h('button', { type: 'button', className: 'kode-preview-action', ...props }, label)
    const PreviewParentIcon = ({ size = 16 }) => h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true }, h('path', { d: 'M8 13V3m-4 4 4-4 4 4' }))
    const parentBtn = typeof KodeIconButton === 'function'
      ? h(KodeIconButton, {
          icon: PreviewParentIcon,
          label: kodeT('上一级'),
          size: 'sm',
          className: 'kode-preview-up',
          onClick: () => navigate({ ...file, path: parent, trail: trail.slice(0, -1) }),
        })
      : h('button', {
          type: 'button',
          className: 'kode-preview-up',
          'aria-label': kodeT('上一级'),
          onClick: () => navigate({ ...file, path: parent, trail: trail.slice(0, -1) }),
        }, h(PreviewParentIcon, null))
    return h('section', { 'aria-label': file.path, className: 'kode-preview kode-dir-preview' },
      h('header', { className: 'kode-preview-header' },
      h('div', { className: 'kode-preview-trail', title: file.path }, listing && !listing.atRoot && parent && parentBtn, ...trail.map((ancestor, index) => h(React.Fragment, { key: ancestor }, h('button', {
        title: ancestor, type: 'button', onClick: () => navigate({ ...file, path: ancestor, trail: trail.slice(0, index) }),
      }, ancestor.split(/[\\/]/).filter(Boolean).at(-1) ?? ancestor), h('span', { className: 'kode-preview-separator', 'aria-hidden': true }, '/'))),
      h('strong', { className: 'kode-preview-name', 'aria-current': 'location' }, trail.length ? path.split(/[\\/]/).at(-1) : file.path)),
      h('div', { className: 'kode-preview-actions' },
        actionBtn({ onClick: () => downloadWorkspaceFile(file) }, kodeT('下载 ZIP')),
        actionBtn({ onClick: () => navigator.clipboard.writeText(file.path).catch(() => setFailed(true)) }, kodeT('复制路径')),
        insert && actionBtn({ onClick: () => { try { insert() } catch { setFailed(true) } } }, kodeT('添加到对话')),
        !file.node && (!file.host || file.host === 'local') && window.kodeDesktop?.openPath &&
          actionBtn({ onClick: () => window.kodeDesktop.openPath({ sessionId: String(file.sessionId), path: file.path }).catch(() => setFailed(true)) }, kodeT('打开文件夹')))),
      listing && (CheckboxComp != null
        ? h(CheckboxComp, { className: 'kode-dir-filter', checked: showHidden, onChange: setShowHidden, label: kodeT('显示隐藏文件') })
        : h('label', { className: 'kode-dir-filter' },
            h('input', { type: 'checkbox', checked: showHidden, onChange: event => setShowHidden(event.target.checked) }), kodeT('显示隐藏文件'))),
      failed ? (typeof KodeInlineAlert === 'function'
          ? h(KodeInlineAlert, { tone: 'error', text: kodeT('无法加载此文件，请检查文件路径和格式。') })
          : h(Failure, { text: kodeT('无法加载此文件，请检查文件路径和格式。') }))
        : !listing ? (typeof KodeEmptyState === 'function'
          ? h(KodeEmptyState, { compact: true, loading: true, description: kodeT('正在读取…') })
          : h('p', { role: 'status' }, kodeT('正在读取…')))
        : h('ul', { className: 'kode-dir-list' }, listing.entries.filter(entry => showHidden || !entry.name.startsWith('.')).sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)).map(entry => {
          const child = { ...file, path: path + '/' + entry.name, kind: entry.kind, trail: [...trail, file.path] }
          const kind = entry.kind
          return h('li', { key: entry.name }, h('button', {
            ...previewMediaTrigger(child, getTriggerProps),
            type: 'button', className: 'kode-dir-row', title: entry.name,
            onClick: event => {
              if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(child, { event })) return
              navigate(child)
            },
          }, kind === 'directory' ? h(IconFolderCloseRegular, { 'aria-hidden': true })
            : h('svg', { className: 'kode-dir-entry-icon', viewBox: '0 0 16 16', 'aria-hidden': true }, h('path', { d: {
              image: 'M2 3h12v10H2z M2 11l4-4 4 4 2-2 2 2 M10 6h1',
              video: 'M2 3h12v10H2z M7 6l3 2-3 2z',
            }[kind] ?? 'M4 2h5l3 3v9H4z M9 2v4h3 M6 9h4 M6 11h4' })),
          h('span', { className: 'kode-preview-name' }, entry.name),
          kind !== 'directory' && entry.size != null && h('span', { className: 'kode-dir-size' }, formatPreviewSize(entry.size))))
        })))
  }
  function ConversationFilePreview({ file, useContextMenu, tabPreview }) {
    const [content, setContent] = useState(null), [error, setError] = useState('')
    const ext = file.path.split('.').pop().toLowerCase()
    const html = /^html?$/i.test(ext) && file.path.split(/[\\/]/).at(-1).includes('.')
    const [scriptApproval, setScriptApproval] = useState(null)
    const previewIdentity = JSON.stringify([file.path, file.host, file.device, file.sessionId])
    const hasOverride = scriptApproval?.identity === previewIdentity && scriptApproval.content === content
    const jsEnabled = html && (hasOverride ? scriptApproval.enabled : Boolean(window.kodeDesktop && window.kodeHost))
    if (scriptApproval && !hasOverride) setScriptApproval(null)
    const [cardPosition, setCardPosition] = useState(null)
    useEffect(() => {
      if (!tabPreview) return
      const controller = new AbortController()
      const options = { signal: controller.signal }
      const selector = value => '[' + value + '="' + CSS.escape(previewIdentity) + '"]'
      const titleSelector = selector('data-kode-preview-title')
      const paneSelector = selector('data-kode-preview-pane')
      let trigger, card, timer
      const close = () => { clearTimeout(timer); setCardPosition(null) }
      const open = (title, anchor) => {
        const pane = document.querySelector(paneSelector)
        if (anchor.getAttribute('aria-selected') === 'false' || !pane?.getClientRects().length || !title.getClientRects().length) return
        clearTimeout(timer)
        trigger = anchor
        card = pane.querySelector('.kode-preview-glass')
        const bounds = pane.getBoundingClientRect()
        const tab = title.getBoundingClientRect()
        setCardPosition(Math.max(8, Math.min(tab.left - bounds.left, bounds.width - card.offsetWidth - 8)))
      }
      const enter = event => {
        const title = event.target.closest?.(titleSelector)
        if (title) open(title, title.closest('button,[role=tab]') ?? title)
        else if (card?.contains(event.target)) clearTimeout(timer)
        else if (event.type === 'focusin') {
          const focusedTitle = event.target.querySelector?.(titleSelector)
          if (focusedTitle) open(focusedTitle, event.target)
        }
      }
      const leave = event => {
        if (!trigger?.contains(event.target) && !card?.contains(event.target)) return
        if (trigger.contains(event.relatedTarget) || card?.contains(event.relatedTarget)) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (event.type === 'focusout' && (trigger.matches(':hover') || card?.matches(':hover'))) return
          if (event.type === 'pointerout' && card?.contains(document.activeElement)) return
          close()
        }, 130)
      }
      for (const type of ['pointerover', 'focusin']) document.addEventListener(type, enter, options)
      for (const type of ['pointerout', 'focusout']) document.addEventListener(type, leave, options)
      document.addEventListener('keydown', event => {
        if (!card || card.inert) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (card.contains(document.activeElement)) trigger.focus()
          close()
        } else if (event.key === 'ArrowDown' && trigger.contains(event.target)) {
          event.preventDefault()
          card.querySelector('a,button')?.focus()
        }
      }, { ...options, capture: true })
      return () => { controller.abort(); clearTimeout(timer) }
    }, [tabPreview, previewIdentity])
    const image = attachmentKind(file.path) === 'image'
    const video = attachmentKind(file.path) === 'video'
    const { getTriggerProps } = useContextMenu?.() ?? {}
    const source = conversationMediaSource(file)
    const [fallback, setFallback] = useState(false)
    const direct = (image || video) && (!file.device || file.node) && !fallback
    const [media, setMedia] = useState(null)
    const [imageLoaded, setImageLoaded] = useState(false)
    const url = direct ? transport?.path(source, file.host ?? 'local') ?? source : media
    useEffect(() => {
      if (direct) return
      let objectUrl
      const controller = new AbortController()
      void (async () => {
        if (file.device && (image || video)) {
          const chunks = []
          let offset = 0, size
          do {
            const part = await kodeAccountFetch('/api/kode/devices', { action: 'file_preview', device_id: file.device,
              session_id: file.sessionId, path: file.path, offset }, controller.signal)
            controller.signal.throwIfAborted()
            size ??= part.size
            if (!Number.isSafeInteger(size) || size < 0 || size > (image || video ? 50 : 4) * 1024 * 1024 ||
              part.size !== size || part.offset !== offset) throw new Error('文件大小超限或内容已变更')
            const bytes = Uint8Array.from(atob(part.data), char => char.charCodeAt(0))
            chunks.push(bytes)
            offset += bytes.length
            if (offset > size || part.complete !== (offset === size) || (!bytes.length && offset < size)) throw new Error('文件分块不完整')
          } while (offset < size)
          const mime = { jpg: 'image/jpeg', mov: 'video/quicktime', m4v: 'video/mp4', avi: 'video/x-msvideo', mkv: 'video/x-matroska', '3gp': 'video/3gpp' }[ext] ?? (image ? 'image/' : video ? 'video/' : 'text/') + ext
          const blob = new Blob(chunks, { type: mime })
          if (image || video) { objectUrl = URL.createObjectURL(blob); setMedia(objectUrl) }
          else { const text = await blob.text(); if (!controller.signal.aborted) setContent(text) }
          return
        }
        const text = await readWorkspaceText(file, controller.signal)
        if (!controller.signal.aborted) setContent(text)
      })().catch(e => { if (!controller.signal.aborted) setError(e.message) })
      return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
    }, [source, file.host, file.device, file.sessionId, direct])
    const insert = previewReferenceAction(file)
    const failed = () => {
      if (direct && file.device && (image || video)) setFallback(true)
      else setError(kodeT('无法加载此文件，请检查文件路径和格式。'))
    }
    const mediaTrigger = url && (image || video)
      ? previewMediaTrigger({ ...file, kind: image ? 'image' : 'video' }, getTriggerProps, url)
      : undefined
    const markdownDelegate = typeof useMarkdownDelegate === 'function' ? useMarkdownDelegate() : undefined
    const resolvePreviewLink = target => {
      if (!target || /^(?:~[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(target)) return target
      const slash = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\'))
      const dir = slash < 0 ? '' : slash === 0 ? '/' : file.path.slice(0, slash)
      if (!dir) return target
      const win = /^[A-Za-z]:/.test(dir)
      const prefix = win ? dir.slice(0, 2) : dir.startsWith('/') ? '/' : ''
      const rest = (win ? dir.slice(2) : dir).replace(/\\/g, '/').split('/').filter(Boolean)
      for (const part of target.replace(/\\/g, '/').split('/')) {
        if (!part || part === '.') continue
        if (part === '..') { if (rest.length) rest.pop() }
        else rest.push(part)
      }
      return prefix + (win ? '/' : '') + rest.join('/')
    }
    const openPreviewMarkdownFile = (raw, options) => {
      if (typeof raw !== 'string' || !raw.trim()) return markdownDelegate?.openFile?.(raw, options)
      let target = raw.trim()
      if (/^file:\/\//i.test(target)) {
        try {
          const uri = new URL(target)
          if (uri.hostname && uri.hostname !== 'localhost') return markdownDelegate?.openFile?.(raw, options)
          target = decodeURIComponent(uri.pathname)
        } catch { return markdownDelegate?.openFile?.(raw, options) }
      } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(target)) {
        return markdownDelegate?.openFile?.(raw, options)
      }
      target = target.replace(/^\/([A-Za-z]:[/\\])/, '$1')
      const htmlTarget = typeof normalizeLocalHtmlPath === 'function' ? normalizeLocalHtmlPath(target) : null
      const cleanTarget = htmlTarget ?? target.replace(/:[1-9]\d*(?::[1-9]\d*)?$/, '')
      const nextFile = { ...file, path: resolvePreviewLink(cleanTarget), kind: /[\\/]$/.test(cleanTarget) ? 'directory' : 'file' }
      if (typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(nextFile)) return
      return (file.navigate ?? openConversationPreview)(nextFile)
    }
    const markdownContent = /^(md|markdown)$/.test(ext) && typeof content === 'string'
      ? (typeof localMarkdownFileLinks === 'function' ? localMarkdownFileLinks(content) : content)
      : content
    const scriptLabel = html && (jsEnabled ? kodeT('JS 已开启') : kodeT('启用 JS'))
    const ButtonComp = typeof Button !== 'undefined' && (typeof Button === 'function' || (Boolean(Button) && typeof Button === 'object' && ('$$typeof' in Button || typeof Button.render === 'function'))) ? Button : null
    const fileActionBtn = (props, label) => ButtonComp != null
      ? h(ButtonComp, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-preview-action', ...props }, label)
      : h('button', { type: 'button', className: 'kode-preview-action', ...props }, label)
    const fileLoadingNode = typeof KodeEmptyState === 'function'
      ? h(KodeEmptyState, { compact: true, loading: true, description: kodeT('正在读取…') })
      : h('p', { role: 'status' }, kodeT('正在读取…'))
    return h('section', { 'aria-label': file.path, className: 'kode-preview kode-file-preview' + (tabPreview ? ' kode-preview-tab' : ''),
      'data-kode-preview-pane': tabPreview ? previewIdentity : undefined },
      h('header', { className: 'kode-preview-header' + (tabPreview ? ' kode-preview-glass' : ''),
        inert: tabPreview && cardPosition === null ? true : undefined,
        style: tabPreview ? { left: cardPosition ?? 8 } : undefined },
        h('div', { className: 'kode-file-heading', title: file.path },
          h('strong', { className: 'kode-preview-name' }, file.path.split(/[\\/]/).at(-1),
            tabPreview && file.path.split(/[\\/]/).at(-1).includes('.') && (typeof KodeTag === 'function'
              ? h(KodeTag, { tone: 'neutral', size: 'xs', mono: true, className: 'kode-preview-ext-tag' }, ext.toUpperCase())
              : h('small', null, ext.toUpperCase()))),
          h('div', { className: 'kode-file-path' }, file.path)),
        h('div', { className: 'kode-preview-actions' },
        h('a', { className: 'kode-preview-action', href: transport?.path(workspaceFileUrl(file, 'download'), file.host ?? 'local') ?? workspaceFileUrl(file, 'download'), download: '' }, kodeT('下载原文件')),
        fileActionBtn({ onClick: () => navigator.clipboard.writeText(file.path).catch(() => setError(kodeT('无法加载此文件，请检查文件路径和格式。'))) }, kodeT('复制路径')),
        !file.node && (!file.host || file.host === 'local') && window.kodeDesktop?.revealPath &&
          fileActionBtn({ onClick: () => window.kodeDesktop.revealPath({ sessionId: String(file.sessionId), path: file.path }).catch(() => setError(kodeT('无法加载此文件，请检查文件路径和格式。'))) }, kodeT('显示文件位置')),
        html && fileActionBtn({ disabled: content === null || Boolean(error),
          'aria-pressed': jsEnabled, onClick: () => setScriptApproval({ identity: previewIdentity, content, enabled: !jsEnabled }) }, scriptLabel),
        insert && fileActionBtn({ onClick: () => { try { insert() } catch (error) { setError(error.message) } } }, kodeT('添加到对话')))),
      !error && image && direct && !imageLoaded && fileLoadingNode,
      error ? (typeof KodeInlineAlert === 'function' ? h(KodeInlineAlert, { tone: 'error', text: error }) : h(Failure, { text: error })) : (image || video) && !url ? fileLoadingNode
      : image ? h('button', {
        ...mediaTrigger,
        type: 'button',
        className: 'kode-file-media-button',
        title: kodeT('放大查看'),
        'aria-label': kodeT('放大查看'),
        onClick: () => openKodeImageViewer({
          src: url,
          alt: file.path,
          name: file.path.split(/[\\/]/).at(-1) || kodeT('图片'),
        }),
      }, h('img', { src: url, alt: file.path, className: 'kode-file-media', draggable: false,
          style: direct && !imageLoaded ? { display: 'none' } : undefined,
          onLoad: () => setImageLoaded(true), onError: failed }))
      : video ? h('video', { ...mediaTrigger, src: url, controls: true, playsInline: true, preload: 'metadata', className: 'kode-file-media', onError: failed })
      : content === null ? fileLoadingNode
      : html ? h('iframe', { key: `${file.path}:${jsEnabled ? 'js' : 'safe'}`, sandbox: jsEnabled ? 'allow-scripts allow-forms' : '',
          title: file.path, style: { width: '100%', height: '100%', border: 0 }, srcDoc: buildSandboxedHtmlPreviewDoc(content, jsEnabled) })
      : /^(md|markdown)$/.test(ext) ? (typeof MarkdownDelegateProvider !== 'undefined'
          ? h(MarkdownDelegateProvider, { ...markdownDelegate, openFile: openPreviewMarkdownFile },
              h(MarkdownText, { text: markdownContent, labels: markdownLabels, omitHtml: true }))
          : h(MarkdownText, { text: markdownContent, labels: markdownLabels, omitHtml: true }))
      : h('pre', { className: 'kode-file-code' }, content))
  }
  // Security boundary: Chromium does not support CSP `navigate-to`, so under `sandbox="allow-scripts allow-forms"`
  // an `srcdoc` preview may still trigger self-frame GET navigations (e.g. `location.href` or `<meta refresh>`),
  // while staying in an opaque `null` origin without response read access, `allow-same-origin`, or `allow-top-navigation`.
  const HTML_PREVIEW_CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">'
  const HTML_PREVIEW_SAFE_CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">'
  function skipHtmlPreviewTrivia(html, index) {
    let pos = index
    while (pos < html.length) {
      const ch = html.charCodeAt(pos)
      if (ch === 9 || ch === 10 || ch === 12 || ch === 13 || ch === 32) { pos += 1; continue }
      if (html.startsWith('<!--', pos)) {
        if (html[pos + 4] === '>') { pos += 5; continue }
        if (html.startsWith('->', pos + 4)) { pos += 6; continue }
        const close = /--!?>/.exec(html.slice(pos + 4))
        if (!close) return html.length
        pos += 4 + close.index + close[0].length
        continue
      }
      break
    }
    return pos
  }
  function matchHtmlPreviewStartTag(html, index, tagName) {
    if (html[index] !== '<') return -1
    const afterName = index + 1 + tagName.length
    if (html.slice(index + 1, afterName).toLowerCase() !== tagName) return -1
    const isSpace = ch => ch === 9 || ch === 10 || ch === 12 || ch === 13 || ch === 32
    const boundary = html.charCodeAt(afterName)
    if (!isSpace(boundary) && boundary !== 47 && boundary !== 62) return -1
    let i = afterName
    while (i < html.length) {
      while (i < html.length && isSpace(html.charCodeAt(i))) i += 1
      if (i >= html.length) return -1
      if (html[i] === '>') return i + 1
      if (html[i] === '/') {
        i += 1
        if (html[i] === '>') return i + 1
        continue
      }
      i += 1
      while (i < html.length && !isSpace(html.charCodeAt(i)) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i += 1
      while (i < html.length && isSpace(html.charCodeAt(i))) i += 1
      if (html[i] !== '=') continue
      i += 1
      while (i < html.length && isSpace(html.charCodeAt(i))) i += 1
      if (i >= html.length) return -1
      if (html[i] === '"' || html[i] === "'") {
        const close = html.indexOf(html[i], i + 1)
        if (close < 0) return -1
        i = close + 1
      } else if (html[i] === '>') {
        return i + 1
      } else {
        while (i < html.length && !isSpace(html.charCodeAt(i)) && html[i] !== '>') i += 1
      }
    }
    return -1
  }
  function buildSandboxedHtmlPreviewDoc(content, jsEnabled = true) {
    const meta = jsEnabled ? HTML_PREVIEW_CSP_META : HTML_PREVIEW_SAFE_CSP_META
    const html = String(content ?? '').replace(/^\uFEFF/, '')
    const pos = skipHtmlPreviewTrivia(html, 0)
    let afterDoctype = 0
    if (/^<!doctype/i.test(html.slice(pos))) {
      const close = html.indexOf('>', pos + 9)
      if (close < 0) return `<head>${meta}</head>${html}`
      afterDoctype = close + 1
    }
    const cursor = afterDoctype ? skipHtmlPreviewTrivia(html, afterDoctype) : pos
    const htmlEnd = matchHtmlPreviewStartTag(html, cursor, 'html')
    if (htmlEnd >= 0) {
      const headEnd = matchHtmlPreviewStartTag(html, skipHtmlPreviewTrivia(html, htmlEnd), 'head')
      if (headEnd >= 0) return `${html.slice(0, headEnd)}${meta}${html.slice(headEnd)}`
      return `${html.slice(0, htmlEnd)}<head>${meta}</head>${html.slice(htmlEnd)}`
    }
    const headEnd = matchHtmlPreviewStartTag(html, cursor, 'head')
    if (headEnd >= 0) return `${html.slice(0, headEnd)}${meta}${html.slice(headEnd)}`
    if (afterDoctype) return `${html.slice(0, afterDoctype)}<head>${meta}</head>${html.slice(afterDoctype)}`
    return `<head>${meta}</head>${html}`
  }
  function InlineFileChat({native,...props}) {
    const target = useSyncExternalStore(sharedStore.subscribe, sharedStore.getSnapshot)
    const openFile = React.useCallback(async (raw, options) => {
      const clickEvent = typeof getActiveClickEvent === 'function' ? getActiveClickEvent() : null
      const cmdClick = typeof isPrimaryCmdClick === 'function' && isPrimaryCmdClick(clickEvent)
      if (/^file:\/\//i.test(raw)) {
        try {
          const uri = new URL(raw)
          if (uri.hostname && uri.hostname !== 'localhost') return props.openFile(raw, options)
          raw = decodeURIComponent(uri.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
        } catch { return props.openFile(raw, options) }
      }
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) return props.openFile(raw, options)
      const match = /^(.*?)(?::([1-9]\d*)(?::[1-9]\d*)?|#L([1-9]\d*)(?:C[1-9]\d*|(?:-L?)[1-9]\d*)?)$/.exec(raw)
      const htmlPath = typeof normalizeLocalHtmlPath === 'function' ? normalizeLocalHtmlPath(raw) : null
      const path = match?.[1] ?? htmlPath ?? raw
      const base = target?.session?.cwd ?? props.cwd
        ?? (typeof mediaSessionDirectory === 'function' ? mediaSessionDirectory(props.sessionId) : undefined)
        ?? avatarContext?.sessions?.list.getSnapshot().byId[props.sessionId]?.cwd
      const host = target?.host ?? transport?.current ?? 'local'
      const sessionId = target?.session?.id ?? props.sessionId
      if (cmdClick && htmlPath && typeof maybeOpenLocalHtmlExternally === 'function') {
        if (maybeOpenLocalHtmlExternally({
          path: workspaceReferencePath(base, htmlPath),
          host,
          sessionId,
          shared: Boolean(target),
        }, { event: clickEvent, forceCmdClick: true })) return
      }
      if (!target && (options?.line || match)) {
        return props.openFile(path, match ? { ...options, line: options?.line ?? Number(match[2] ?? match[3]) } : options)
      }
      const file = {
        path: workspaceReferencePath(base, path), host,
        sessionId, shared: Boolean(target),
      }
      if (file.sessionId == null || file.sessionId === '') return props.openFile(path, options)
      const info = await probeMediaReference({ ...file, path })
      if (!target && !info?.kind && attachmentKind(path) === 'file' && !/\.(?:html?|md|markdown|txt)$/i.test(path) && !/[\\/]$/.test(path)) {
        return props.openFile(path, options)
      }
      openConversationPreview({ ...file, path: info?.absolutePath ?? file.path, kind: info?.kind ?? (/[\\/]$/.test(path) ? 'directory' : undefined) })
    }, [target, props.sessionId, props.cwd, props.openFile])
    return target && target.kind !== 'remote-device' ? h(MarkdownDelegateProvider, { openFile }, h(SharedConversation, { key: `${target.host}:${target.session.id}`, target })) : h(native,{...props,openFile})
  }
