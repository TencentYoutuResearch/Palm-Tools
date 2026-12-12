  let sharedTarget = null, localSharedTarget = null
  const remoteSessionMemory = new Map()
  function openRemoteDeviceSession(deviceId, sessionId) {
    if (devicesSnapshot.activeDeviceId !== deviceId) return
    if (sharedTarget?.deviceId === deviceId && sharedTarget.sessionId === sessionId) return
    conversationRequests.cancel()
    remoteSessionMemory.set(deviceId, sessionId)
    showShared({ kind: 'remote-device', deviceId, sessionId })
  }
  function closeRemoteDeviceSession(deviceId) {
    conversationRequests.cancel()
    remoteSessionMemory.delete(deviceId)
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
      p.message && h(MarkdownText, { text: p.message, labels: markdownLabels }),
      p.source === 'acp_permission' ? p.options.map(option => h(Button, { key: option.option_id, variant: option.option_id === 'allowed-once' ? 'primary' : undefined, onClick: () => void respond({ optionId: option.option_id }) }, option.label)) :
      p.requested_schema ? h('form', { onSubmit: event => { event.preventDefault(); void respond(p.source === 'acp_questions' ? { decision: 'allow', content: values } : { action: 'accept', content: values }) } }, ...Object.entries(p.requested_schema.properties ?? {}).map(([key, spec]) => field(key, spec)), h(Button, { type: 'submit', variant: 'primary' }, '提交回答'), h(Button, { type: 'button', onClick: () => void respond(p.source === 'acp_questions' ? { decision: 'deny' } : { action: 'cancel' }) }, '取消')) :
      event.type === 'plan_proposed' ? h(React.Fragment, null, h(Button, { onClick: () => void act('plan_response', { plan_id: id, accept: true }) }, '批准计划'), h(Button, { onClick: () => void act('plan_response', { plan_id: id, accept: false }) }, '拒绝')) :
      (p.options ?? []).map((option, index) => h(Button, { key: index, onClick: () => void act('answer', { question_id: id, choice_index: index, submit: true }) }, typeof option === 'string' ? option : option.label ?? option.text)),
      (done || resolved) && h('p', { role: 'status', className: 'kode-config-note' }, '已处理'), h(Failure, { text: error }))
  }
  const emptyLocalStatuses = new Map(), emptyLocalSubscribe = () => () => {}, emptyLocalSnapshot = () => emptyLocalStatuses
  function LocalApprovals({ sessionId }) {
    const statusSource = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const nativePending = useSyncExternalStore(statusSource?.subscribe ?? emptyLocalSubscribe, statusSource?.getSnapshot ?? emptyLocalSnapshot)?.get?.(sessionId)?.pendingInteraction?.kind === 'approval'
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
  function SharedConversation({ target }) {
    const { session, host } = target
    const [events, setEvents] = useState([]), [draft, setDraft] = useState(() => sharedDrafts.get(`${host}:${session.id}`) ?? ''), [busy, setBusy] = useState(false), [error, setError] = useState('')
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
            setEvents(previous => [...previous, ...batch].slice(-10000))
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
    return h('section', { className: 'kode-shared-conversation', 'aria-label': session.title },
      h('header', null, h('div', null, h('strong', null, session.title), h('p', { className: 'kode-config-note' }, '由 Kode GUI 持有的会话')), h(Button, { onClick: () => showShared(null) }, '返回 dsh 会话')),
      h('div', { className: 'kode-shared-messages', ref: scroll, 'aria-live': 'polite' }, !rows.length && h('p', { className: 'kode-config-note' }, '等待会话消息…'), ...rows.map((event, index) => h('div', { className: 'kode-relay', key: `${event.type}:${event.payload.id ?? event.payload.tool_use_id ?? event.payload.question_id ?? index}` },
        h('strong', null, event.type === 'message' ? event.payload.role === 'user' ? '你' : 'Agent' : event.type === 'tool_use' ? event.payload.name ?? '工具' : '需要回应'),
        h(MarkdownText, { text: event.payload.text ?? event.payload.question ?? event.payload.plan ?? event.payload.output ?? '', labels: markdownLabels }),
        ['ask_user_question', 'plan_proposed'].includes(event.type) && h(SharedInteraction, { event, resolved: event.payload.resolved === true || resolved.has(event.payload.request_id ?? event.payload.question_id ?? event.payload.plan_id), operate }),
        event.type === 'tool_use' && event.payload.input && h('details', null, h('summary', null, '查看输入'), h('pre', null, typeof event.payload.input === 'string' ? event.payload.input : JSON.stringify(event.payload.input, null, 2))),
      ))),
      h('form', { className: 'kode-shared-composer', onSubmit: send }, h(Failure, { text: error }), h('label', { className: 'kode-field' }, '发送消息', h('textarea', { value: draft, rows: 3, disabled: busy, onChange: event => { const text = event.target.value; setDraft(text); sharedDrafts.set(`${host}:${session.id}`, text); requestId.current = null } })), h('div', null, h(Button, { type: 'button', onClick: interrupt }, '中断'), h(Button, { type: 'submit', variant: 'primary', disabled: busy || !draft.trim() }, busy ? '正在发送…' : '发送'))),
    )
  }
  const filePreviewTab = 'kode-file-preview'
  function openConversationPreview(file) {
    avatarContext.get('sidebarRight').openTab(filePreviewTab, { params: file })
  }
  function ConversationPreviewTab({ useTabInfo }) {
    const file = useTabInfo().tab.navigation.params
    if (!file?.path) return null
    return h(ConversationFilePreview, { key: JSON.stringify([file.host, file.device, file.sessionId, file.path]), file })
  }
  function ConversationPreviewTitle({ useTabInfo }) {
    return useTabInfo().tab.navigation.params?.path?.split(/[\\/]/).pop() || '文件预览'
  }
  function conversationMediaSource(file) {
    const query = new URLSearchParams({ path: file.path })
    if (file.node) return nodeApiPath(file.node, `sessions/${encodeURIComponent(file.sessionId)}/media?${query}`)
    if (file.sessionId != null) query.set('session_id', file.sessionId)
    return '/api/kode/fs/media?' + query
  }
  function ConversationFilePreview({ file }) {
    const [content, setContent] = useState(null), [error, setError] = useState('')
    const ext = file.path.split('.').pop().toLowerCase()
    const image = /^(png|jpe?g|gif|webp|bmp|avif)$/.test(ext)
    const video = attachmentKind(file.path) === 'video'
    const source = conversationMediaSource(file)
    const [fallback, setFallback] = useState(false)
    const direct = (image || video) && (!file.device || file.node) && !fallback
    const [media, setMedia] = useState(null)
    const url = direct ? transport?.path(source, file.host ?? 'local') ?? source : media
    useEffect(() => {
      if (direct) return
      let objectUrl
      const controller = new AbortController()
      void (async () => {
        if (file.device) {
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
          const mime = { jpg: 'image/jpeg', mov: 'video/quicktime', m4v: 'video/mp4' }[ext] ?? (image ? 'image/' : video ? 'video/' : 'text/') + ext
          const blob = new Blob(chunks, { type: mime })
          if (image || video) { objectUrl = URL.createObjectURL(blob); setMedia(objectUrl) }
          else { const text = await blob.text(); if (!controller.signal.aborted) setContent(text) }
          return
        }
        const response = await fetchHost(source, { signal: controller.signal }, file.host)
        if (!response.ok) throw new Error('读取失败（HTTP ' + response.status + '）')
        if (Number(response.headers.get('content-length')) > 4 * 1024 * 1024) throw new Error('文件超过 4 MB 文本预览上限')
        const text = await response.text()
        if (!controller.signal.aborted) setContent(text)
      })().catch(e => { if (!controller.signal.aborted) setError(e.message) })
      return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
    }, [source, file.host, file.device, file.sessionId, direct])
    const style = { maxWidth: '100%', maxHeight: '70vh' }
    const failed = () => {
      if (direct && file.device) setFallback(true)
      else setError('无法加载此文件，请检查文件路径和格式。')
    }
    return h('section', { 'aria-label': file.path, style: { height: '100%', overflow: 'auto', padding: '12px', boxSizing: 'border-box' } },
      error ? h(Failure, { text: error }) : (image || video) && !url ? h('p', { role: 'status' }, '正在读取…') : image ? h('img', { src: url, alt: file.path, style, onError: failed })
      : video ? h('video', { src: url, controls: true, playsInline: true, preload: 'metadata', style, onError: failed })
      : content === null ? h('p', { role: 'status' }, '正在读取…')
      : /^html?$/.test(ext) ? h('iframe', { sandbox: '', title: file.path, style: { width: '100%', height: '100%', border: 0 },
          srcDoc: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">${content}` })
      : /^(md|markdown)$/.test(ext) ? h(MarkdownText, { text: content, labels: markdownLabels, omitHtml: true })
      : h('pre', { style: { overflow: 'auto', maxHeight: '70vh' } }, content))
  }
  function InlineFileChat({native,...props}) {
    const target = useSyncExternalStore(sharedStore.subscribe, sharedStore.getSnapshot)
    const openFile = React.useCallback(async (raw, options) => {
      if (/^file:\/\//i.test(raw)) {
        try {
          const uri = new URL(raw)
          if (uri.hostname && uri.hostname !== 'localhost') return props.openFile(raw, options)
          raw = decodeURIComponent(uri.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
        } catch { return props.openFile(raw, options) }
      }
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) return props.openFile(raw, options)
      const match = /^(.*?)(?::([1-9]\d*)(?::[1-9]\d*)?|#L([1-9]\d*)(?:C[1-9]\d*|(?:-L?)[1-9]\d*)?)$/.exec(raw)
      const path = match?.[1] ?? raw
      if (!target && (options?.line || match || !/\.(?:png|jpe?g|gif|webp|bmp|avif|mp4|webm|mov|m4v|mkv|avi|3gp|html?|md|markdown|txt)$/i.test(path))) {
        return props.openFile(path, match ? { ...options, line: options?.line ?? Number(match[2] ?? match[3]) } : options)
      }
      const base = target?.session?.cwd ?? avatarContext?.sessions?.list.getSnapshot().byId[props.sessionId]?.cwd
      const isAbsolute = /^(?:\/|[A-Za-z]:[\\/])/.test(path)
      if (!isAbsolute && !base) return props.openFile(path, options)
      const absolute = isAbsolute ? path : base.replace(/[\\/]+$/, '') + '/' + path
      openConversationPreview({ path: absolute, host: target?.host ?? transport?.current ?? 'local', sessionId: target?.session?.id ?? props.sessionId })
    }, [target, props.sessionId, props.openFile])
    return target && target.kind !== 'remote-device' ? h(MarkdownDelegateProvider, { openFile }, h(SharedConversation, { key: `${target.host}:${target.session.id}`, target })) : h(native,{...props,openFile})
  }
