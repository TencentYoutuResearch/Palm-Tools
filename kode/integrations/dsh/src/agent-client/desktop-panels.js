  const PANEL_GLYPH = 'M1.75 1.75h5.25v5.25H1.75zM9 1.75h5.25v5.25H9zM1.75 9h5.25v5.25H1.75zM9 9h5.25v5.25H9z'
  // A Kode extension panel (team channels, …). Kode draws the panel's own
  // page over this area; dsh only lends the space and reports where it is.
  function KodePanelPage({ panel }) {
    const area = useRef(null)
    useEffect(() => {
      const node = area.current
      let frame = 0, last = '', dragTimer = 0
      const flush = () => {
        frame = 0
        const box = node.getBoundingClientRect()
        const rect = { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) }
        const key = JSON.stringify(rect)
        if (key === last) return
        last = key
        window.kodeHost.request('panel-show', { extension: panel.extension, panel: panel.id, rect })
      }
      const isDragging = () => Boolean(
        node?.closest?.('[data-dragging]')
        || (typeof document !== 'undefined' && typeof document.querySelector === 'function' && document.querySelector('[data-dragging]')),
      )
      const report = () => {
        if (isDragging() && typeof setTimeout === 'function') {
          if (!dragTimer) {
            // subsecond-timer: event debounce - throttle native panel-show IPC during layout column drag
            dragTimer = setTimeout(() => {
              dragTimer = 0
              cancelAnimationFrame(frame)
              frame = requestAnimationFrame(flush)
            }, 64)
          }
          return
        }
        if (dragTimer && typeof clearTimeout === 'function') { clearTimeout(dragTimer); dragTimer = 0 }
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(flush)
      }
      report()
      const observer = new ResizeObserver(report)
      observer.observe(node)
      window.addEventListener('resize', report)
      return () => {
        cancelAnimationFrame(frame)
        if (dragTimer && typeof clearTimeout === 'function') clearTimeout(dragTimer)
        observer.disconnect()
        window.removeEventListener('resize', report)
        window.kodeHost.request('panel-hide', { extension: panel.extension, panel: panel.id })
      }
    }, [panel.extension, panel.id])
    return h('div', { ref: area, className: 'kode-panel-host', 'aria-label': panel.title })
  }
  function HandoffAction({ sessionId, sessions, panel, dismissOverlay }) {
    if (catalogBlank(sessions, sessionId)) return null
    const open = () => {
      dismissOverlay?.()
      window.dispatchEvent(new CustomEvent('kode-handoff-dialog', { detail: { sessionId, host: transport?.current ?? 'local' } }))
    }
    const icon = h(IconPaperPlaneOutlineRegular, { size: 16, 'aria-hidden': true })
    return panel ? h(Button, { className: 'kode-environment-handoff', variant: 'ghost', size: 'sm', 'aria-label': '交接会话到其他 Agent', title: '交接会话', onClick: open }, icon, h('span', { className: 'kode-environment-handoff-label' }, '交接')) :
      h(Button, { variant: 'outline', className: 'kode-handoff-trigger', 'aria-label': '交接会话到其他 Agent', title: '交接会话', onClick: open }, icon, '交接')
  }
  function HandoffOverlay({ sessions }) {
    const [request, setRequest] = useState(null)
    useEffect(() => {
      const show = event => setRequest(event.detail)
      window.addEventListener('kode-handoff-dialog', show)
      return () => window.removeEventListener('kode-handoff-dialog', show)
    }, [])
    return request && h(HandoffDialog, { key: `${request.host}:${request.sessionId}`, ...request, sessions, close: () => setRequest(null) })
  }
  // The target Agent's own configuration store lists the models it publishes and its default selection.
  // Model, effort, Fast and modelConfig start from that default; a choice survives only while the target still offers it.
  function handoffModelChoice(data, picked = {}) {
    const models = data?.models ?? [], fallback = data?.defaultModelSelection
    const model = models.find(row => row.id === picked.model) ?? models.find(row => row.id === fallback?.model) ?? (data?.modelError ? undefined : models[0])
    const efforts = model?.reasoningEfforts ?? []
    const effortIds = efforts.map(row => row.id)
    const samePicked = picked.model === model?.id
    const sameFallback = model?.id === fallback?.model
    const inherited = sameFallback ? fallback?.reasoningEffort : undefined
    const effort = [samePicked ? picked.reasoningEffort : undefined, inherited, model?.defaultReasoningEffort].find(id => id && effortIds.includes(id))
    const fastCapability = model?.fastCapability ?? null
    const inheritedFast = sameFallback ? fallback?.fast : undefined
    const fast = fastCapability
      ? (samePicked && typeof picked.fast === 'boolean' ? picked.fast : typeof inheritedFast === 'boolean' ? inheritedFast : Boolean(fastCapability.defaultEnabled))
      : undefined
    const configOptions = model?.modelConfigOptions ?? []
    const pickedConfig = samePicked && picked.modelConfig && typeof picked.modelConfig === 'object' ? picked.modelConfig : {}
    const inheritedConfig = sameFallback && fallback?.modelConfig && typeof fallback.modelConfig === 'object' ? fallback.modelConfig : {}
    const modelConfig = {}
    for (const parameter of configOptions) {
      const validValues = (parameter.options ?? []).map(row => row.value)
      const chosen = [pickedConfig[parameter.id], inheritedConfig[parameter.id], parameter.defaultValue, validValues[0]]
        .find(value => value != null && value !== '' && validValues.includes(value))
      if (chosen !== undefined) modelConfig[parameter.id] = chosen
    }
    return { models, model, efforts, effort, fastCapability, fast, configOptions, modelConfig }
  }
  function HandoffDialog({ sessionId, sessions, host, close }) {
    const sourceStore = directory(sessionId, host, false, undefined, true)
    const { data, error: directoryError } = useSyncExternalStore(sourceStore.subscribe, sourceStore.getSnapshot)
    useEffect(() => { void sourceStore.load() }, [sourceStore])
    const [mode, setMode] = useState('handoff')
    const [target, setTarget] = useState(''), [picked, setPicked] = useState({}), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const [pending, setPending] = useState(null), [completed, setCompleted] = useState(null)
    const request = useRef(null), submitting = useRef(false)
    useEffect(() => {
      if (pending !== null) return
      const stop = new AbortController()
      void hubCall({ action: 'handoff-pending', sessionId }, host, undefined, stop.signal).then(
        data => { if (!stop.signal.aborted) setPending({ rows: data.pending ?? [] }) },
        error => { if (!stop.signal.aborted) setPending({ error: error.message }) },
      )
      return () => stop.abort()
    }, [pending, host, sessionId])
    const current = data?.currentProfile?.id ?? data?.selectedProfileId
    const profiles = (data?.profiles ?? []).filter(profile => profile.id !== current && data?.supportedTypes?.includes(profile.type))
    const store = target ? directory(undefined, host, true, target) : null
    const empty = React.useMemo(() => ({ data: undefined, busy: false, error: '' }), [])
    const subscribe = React.useCallback(fn => store?.subscribe(fn) ?? (() => {}), [store])
    const getSnapshot = React.useCallback(() => store?.getSnapshot() ?? empty, [store, empty])
    const targetState = useSyncExternalStore(subscribe, getSnapshot)
    useEffect(() => { if (store) void store.load() }, [store])
    // The store is keyed by profile, but a fast switch can still render the previous target for a frame.
    const targetData = targetState.data && (targetState.data.selectedProfileId ?? target) === target ? targetState.data : undefined
    const { models, model, efforts, effort, fastCapability, fast, configOptions, modelConfig } = handoffModelChoice(targetData, picked)
    const loadingModels = Boolean(target && !targetData && !targetState.error)
    const choose = patch => { setPicked(previous => ({ ...previous, ...patch })); request.current = null }
    const changeMode = next => {
      if (mode === next) return
      setMode(next)
      setError('')
      request.current = null
    }
    const submit = async pendingId => {
      if (submitting.current) return
      submitting.current = true
      setBusy(true); setError('')
      let result = completed
      try {
        const onScreen = transport?.current ?? 'local'
        if (!result) {
          if (pendingId) {
            result = await hubCall({ action: 'handoff-retry', sessionId, requestId: pendingId }, host)
          } else {
            if (targetData?.modelError && !model) throw new Error(targetData.modelError)
            request.current ??= { action: mode, sessionId, profileId: target, requestId: crypto.randomUUID(),
              ...(model ? { model: model.id } : {}),
              ...(model && effort ? { reasoningEffort: effort } : {}),
              ...(model && fastCapability && typeof fast === 'boolean' ? { fast } : {}),
              ...(model && Object.keys(modelConfig).length > 0 ? { modelConfig } : {}) }
            result = await hubCall(request.current, host)
          }
          setCompleted(result)
          if (result.existingConversation) return
        }
        // If the person moved to another host while the handoff ran, leave them there.
        if ((transport?.current ?? 'local') !== onScreen) throw new Error('交接已完成，请切回原主机查看目标会话。')
        // Otherwise open the target on the host that ran the handoff through the transport's cold-session
        // navigation chain, which reconnects when needed and admits sessions the local catalog has not seen.
        showShared(null)
        if (transport) await switchHost(host, { sessionId: result.sessionId })
        else { await sessions.refresh(); await avatarContext.get('uiWorkspace').openSession(result.sessionId) }
        close()
      } catch (error) {
        setError(error.message)
        if (!result) setPending(null)
      } finally { submitting.current = false; setBusy(false) }
    }
    return h(Modal, { open: true, title: '用其他 Agent 继续', className: 'kode-handoff-dialog', closeLabel: '关闭', onClose: () => { if (!busy) close() },
        description: completed?.existingConversation ? '目标会话已有对话，可以打开查看。' : completed ? '交接已完成，可以打开目标会话。' : undefined,
        footer: h(React.Fragment, null, h(Button, { variant: 'outline', disabled: busy, onClick: close }, '取消'),
          h(Button, { disabled: busy || (!completed && (!pending?.rows || !target || loadingModels)), variant: 'primary', onClick: () => void submit() },
            busy ? h(React.Fragment, null, h(StateDot, { state: 'ongoing', size: 16, className: 'kode-status-dot' }), '正在交接…') : completed ? '打开会话' : '开始交接')) },
        h('div', { className: 'kode-handoff-body', 'aria-busy': busy },
          !completed && pending?.rows?.length > 0 && h('div', { className: 'kode-handoff-pending', 'aria-label': '未完成的交接' },
            ...pending.rows.map(row => h('div', { className: 'kode-handoff-pending-row', key: row.requestId },
              h('span', null, '待恢复：' + (row.targetName || '目标 Agent')),
              h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: () => void submit(row.requestId) }, '继续交接')))),
          !completed && pending?.error && h('div', { className: 'kode-handoff-pending-row' },
            h(Failure, { text: pending.error }), h(Button, { variant: 'outline', size: 'sm', onClick: () => setPending(null) }, '重试')),
          !completed && h('div', { className: 'kode-handoff-mode' },
            h('div', { className: 'kode-segmented', role: 'group', 'aria-label': '交接方式' },
              ...[['handoff', '迁移'], ['handoff-skill', '技能']].map(([value, label]) =>
                h('button', { key: value, type: 'button', 'aria-pressed': mode === value, disabled: busy, onClick: () => changeMode(value) }, label))),
            h('p', { className: 'kode-config-note' }, mode === 'handoff'
              ? '目标 Agent 读取已保存的对话，整理后接手。'
              : '当前 Agent 先运行交接技能，目标 Agent 根据交接稿继续。')),
          !completed && h(React.Fragment, null,
            h(SelectField, { label: '目标 Agent', value: target, disabled: busy || !profiles.length, options: [{ value: '', label: profiles.length ? '选择 Agent' : data ? '暂无可交接的 Agent' : '正在读取 Agent…' }, ...profiles.map(profile => ({ value: profile.id, label: profile.name }))],
              onChange: value => { if (value === target) return; setTarget(value); setPicked({}); request.current = null } }),
            // A new target invalidates the previous model choices: keep the fields' place, block them, and say so.
            target && (loadingModels
              ? h('div', { className: 'kode-handoff-model kode-loading-overlay', 'aria-busy': true },
                h(SelectField, { label: '模型', value: '', disabled: true, options: [{ value: '', label: '—' }], onChange() {} }),
                h(SelectField, { label: '推理强度', value: '', disabled: true, options: [{ value: '', label: '—' }], onChange() {} }),
                h('div', { className: 'kode-loading-cover', role: 'status' }, h(IconLoadingOutlineRegular, { size: 16, className: 'kode-spin', 'aria-hidden': true }), h('span', null, '正在读取此 Agent 的模型…')))
              : models.length > 0 && h('div', { className: 'kode-handoff-model' },
                h(SelectField, { label: '模型', value: model?.id ?? '', disabled: busy, options: [...(!model ? [{ value: '', label: '选择可用模型' }] : []), ...models.map(row => ({ value: row.id, label: (row.name ?? row.id) + (row.id === targetData?.defaultModelSelection?.model ? '（默认）' : '') }))],
                  onChange: id => choose({ model: id, reasoningEffort: undefined, fast: undefined, modelConfig: undefined }) }),
                efforts.length > 0 && h(SelectField, { label: '推理强度', value: effort ?? '', disabled: busy || efforts.length < 2, options: efforts.map(row => ({ value: row.id, label: row.name ?? row.id })),
                  onChange: id => choose({ model: model.id, reasoningEffort: id }) }),
                fastCapability && h('div', { className: 'kode-default-fast' },
                  h('span', null, 'Fast'),
                  h(FastSwitch, { checked: Boolean(fast), disabled: busy, onChange: nextFast => choose({ model: model.id, fast: nextFast }) })),
                ...configOptions.map(parameter => h(SelectField, {
                  key: parameter.id,
                  label: parameter.name ?? parameter.id,
                  value: modelConfig[parameter.id] ?? '',
                  disabled: busy || (parameter.options?.length ?? 0) < 2,
                  options: (parameter.options ?? []).map(row => ({ value: row.value, label: row.name ?? row.value })),
                  onChange: value => choose({ model: model.id, modelConfig: { ...modelConfig, [parameter.id]: value } }),
                })))),
            target && !loadingModels && !models.length && !targetState.error && !targetData?.modelError && h('p', { className: 'kode-config-note' }, '此 Agent 未公布可选模型，将使用它的默认模型。')),
          h(Failure, { text: error || (!completed && (directoryError || (target && (targetState.error || targetData?.modelError)))) })))
  }
