  // Section headings carry a native glyph so the title can stay a noun; short facts (状态、版本、范围) ride beside a label as tags instead of sentences.
  function SettingsTitle({ icon, action, note, children }) {
    const heading = h('h3', { className: 'kode-settings-group-title' }, icon && h(icon, { size: 16, 'aria-hidden': true }), children)
    if (!action && !note) return heading
    return h('div', { className: 'kode-settings-group-head' },
      h('div', { className: 'kode-settings-group-head-main' },
        heading,
        note && h('p', { className: 'kode-config-note kode-settings-group-note' }, note)),
      action && h('div', { className: 'kode-settings-group-head-action' }, action))
  }
  function SettingsTag({ tone = 'kind', className, children, ...props }) {
    const cls = className && /\bkode-settings-tag\b/.test(className)
      ? className
      : (className ? `kode-settings-tag ${className}` : 'kode-settings-tag')
    if (typeof KodeTag === 'function') {
      return h(KodeTag, { tone, className: cls, ...props }, children)
    }
    return h('span', { className: cls, 'data-tone': tone, ...props }, children)
  }
  // Loading keeps the layout still: a first read holds the space of what it will show
  // (static labels stay real, only unknown values become bars), and a refresh of the
  // same host keeps the previous content. A different host never shows another host's data.
  function LoadingStatus({ label }) { return h('span', { className: 'kode-sr-only', role: 'status' }, label) }
  function SkeletonBar({ width = '60%', className = '' }) {
    return h('span', { className: 'kode-skeleton-bar' + (className ? ' ' + className : ''), style: { '--kode-skeleton-width': width }, 'aria-hidden': true })
  }
  function SkeletonRows({ label, rows = 1, className = 'kode-settings-card', row = 'kode-integration-row', note = false, control = 'switch' }) {
    return h('div', { className: className + ' kode-skeleton', 'aria-busy': true },
      h(LoadingStatus, { label }),
      ...Array.from({ length: rows }, (_, index) => h('div', { className: row + ' kode-skeleton-row', key: index, 'aria-hidden': true },
        h('span', { className: 'kode-skeleton-copy' }, h(SkeletonBar, { width: ['42%', '34%', '48%'][index % 3] }), note && h(SkeletonBar, { width: '78%', className: 'is-note' })),
        control && h('span', { className: 'kode-skeleton-control', 'data-control': control }))))
  }
  const integrationSettingsCache = new Map()
  // Same length and word breaks as the Kode service's built-in naming rule (session-create.js); only sizes a placeholder.
  const SESSION_NAMING_RULE_SIZER = 'Use Intent-Detail (Feat, Bug, MR, Ops, Spec or Audit) when applicable. Prefer 20–32 display columns (3–6 English words or 10–15 Chinese characters), excluding the prefix. Details over 48 columns are shortened.'
  function useIntegrationSettings(host) {
    const [entry, setEntry] = useState(() => ({ host, value: integrationSettingsCache.get(host) ?? null }))
    // Reads are keyed by host so a late answer, or the previous host's cache, never renders for another host.
    const data = entry.host === host ? entry.value : integrationSettingsCache.get(host) ?? null
    const setData = next => setEntry(prior => {
      const base = prior.host === host ? prior.value : integrationSettingsCache.get(host) ?? null
      const value = typeof next === 'function' ? next(base) : next
      if (value) integrationSettingsCache.set(host, value)
      return { host, value }
    })
    const [busy, setBusy] = useState(false), [error, setError] = useState('')
    const [recoveryNeeded, setRecoveryNeeded] = useState(false), [reload, setReload] = useState(0)
    const writing = React.useRef(false), revision = React.useRef(0)
    const request = async (body, signal) => {
      const options = body ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin' }
      options.signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
      const response = await fetchHost('/api/kode/integrations', options, host)
      const value = await parseHostJson(response)
      if (!response.ok) throw Object.assign(new Error(value.error ?? '无法读取设置，请重试。'), { code: value.code, status: response.status })
      return value
    }
    useEffect(() => {
      let alive = true, pending = false
      const refresh = async () => {
        if (pending || writing.current) return
        pending = true
        const before = revision.current
        try { const value = await request(); if (alive && !writing.current && revision.current === before) { setData(value); setError(''); setRecoveryNeeded(false) } }
        catch (error) { if (alive && !writing.current && revision.current === before) { setError(error.message); setRecoveryNeeded(error.code === 'KODE_SERVICE_UPDATE_REQUIRED') } }
        finally { pending = false }
      }
      void refresh(); const timer = setInterval(() => { void refresh() }, 5000)
      return () => { alive = false; clearInterval(timer) }
    }, [host, reload])
    const update = async body => {
      revision.current++; writing.current = true; setBusy(true); setError('')
      try { const value = await request(body); if (value.settings) setData(prior => ({ ...prior, settings: value.settings })); return value }
      catch (error) { setError(error.message); setRecoveryNeeded(error.code === 'KODE_SERVICE_UPDATE_REQUIRED'); return null }
      finally { writing.current = false; setBusy(false) }
    }
    return { data, busy, error, update, recoveryNeeded, retry: () => setReload(value => value + 1), request }
  }
  function ServiceRecovery({ host, settings, status, onBusyChange }) {
    const { data: hosts } = useProjectHosts()
    const [busy, setBusy] = useState(false), [job, setJob] = useState(null), [error, setError] = useState(''), [success, setSuccess] = useState(false)
    const [warning, setWarning] = useState(null)
    const task = React.useRef(null)
    useEffect(() => () => task.current?.abort(), [])
    useEffect(() => { onBusyChange?.(busy); return () => onBusyChange?.(false) }, [busy, onBusyChange])
    const supported = host === 'local' ? hosts.localRecoverySupported === true : hosts.deploymentSupported !== false
    const hintId = React.useId()
    const recover = async confirmedSessions => {
      if (task.current) return
      const controller = new AbortController(); task.current = controller
      setBusy(true); setError(''); setSuccess(false)
      try {
        setWarning(null)
        const result = await recoverHostService(host, {
          confirmedSessions,
          signal: controller.signal, progress: setJob, readSettings: () => settings.request(undefined, controller.signal),
          request: async (body, id) => {
            const response = await fetch(`/api/kode/project-hosts?current=local${id ? `&${host === 'local' ? 'recovery' : 'deployment'}=${encodeURIComponent(id)}` : ''}`, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal, ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
            let value
            try { value = await parseHostJson(response) } catch (error) { if (error.code === 'KODE_SERVICE_UPDATE_REQUIRED') throw new Error('此计算机的 Host 尚不支持自动恢复，请先更新并重启 Web Host 和 Kode 服务。'); throw error }
            if (!response.ok) throw new Error(value.error === '未知项目操作。' ? '此计算机的 Host 尚不支持自动恢复，请先更新并重启 Web Host 和 Kode 服务。' : value.error || '无法恢复服务，请重试。')
            return value
          },
          delay: (ms, signal) => new Promise((resolve, reject) => {
            const done = () => { signal.removeEventListener('abort', abort); resolve() }
            const timer = setTimeout(done, ms)
            const abort = () => { clearTimeout(timer); reject(signal.reason) }
            signal.addEventListener('abort', abort, { once: true })
          }),
        })
        if (result?.status === 'confirmation-required') { if (!controller.signal.aborted) setWarning(result.sessions); return }
        if (!controller.signal.aborted) { setSuccess(true); settings.retry() }
      } catch (error) { if (!controller.signal.aborted) setError(error.message) }
      finally { if (!controller.signal.aborted) setBusy(false); task.current = null }
    }
    const hint = host !== 'local' ? '通过 SSH 更新并重启所选主机的服务。'
      : !supported && hosts.localRecoverySupported === false ? '此启动方式不支持在这里重启本机服务，请在服务部署处重启后重新连接。' : ''
    // One service row: state and what the buttons do on the left, the buttons themselves aligned on the right.
    return h('div', { className: 'kode-service-recovery', 'aria-busy': busy },
      h('div', { className: 'kode-service-row' },
        h('div', { className: 'kode-service-row-main' }, status,
          hint && h('p', { id: hintId, className: 'kode-config-note kode-service-hint' }, hint)),
        h('div', { className: 'kode-service-recovery-actions' },
          supported && h(Button, { size: 'sm', variant: 'outline', 'aria-describedby': hint ? hintId : undefined, disabled: busy, onClick: () => void recover() }, busy ? host === 'local' ? '正在重启…' : '正在更新部署…' : host === 'local' ? '重启服务' : '更新并部署服务'),
          h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: async () => {
            setSuccess(false)
            if (host === 'local' && window.kodeHost?.request) {
              try { await window.kodeHost.request('reconnect-local-dsh'); return } catch { /* Older shells only support a settings refresh. */ }
            }
            settings.retry()
          } }, '重新连接'))),
      (busy || success) && h('p', { className: 'kode-config-note kode-service-progress', role: 'status', 'aria-live': 'polite' },
        success ? (host === 'local' ? '服务已重启' : '服务已更新并连接')
          : job?.steps?.find(step => step.status === 'running')?.message || (host === 'local' ? '正在等待服务重新启动…' : job?.status === 'done' ? '部署完成，正在检查接口…' : '正在准备部署…')),
      warning && h(Modal, { open: true, title: '重启服务？', closeLabel: '关闭', className: 'kode-confirm-dialog',
        onClose: () => setWarning(null), description: kodeT('将中断 {n} 个运行中的会话；已保存的对话和排队消息会保留。', { n: warning.length }),
        footer: h(React.Fragment, null,
          h(Button, { variant: 'outline', onClick: () => setWarning(null) }, '取消'),
          h(Button, { className: 'kode-delete', onClick: () => void recover(warning.map(row => row.id)) }, '中断并重启')) },
        h('ul', null, ...warning.map(row => h('li', { key: row.id }, row.title)))),
      h(Failure, { text: error }))
  }
  function ServiceRecoveryLink({ host, slots }) {
    const [error, setError] = useState('')
    const open = () => {
      try { requestedServiceHost = host; openSettings(slots, 'kode-ssh') }
      catch (error) { requestedServiceHost = undefined; setError(error.message) }
    }
    return h('div', null,
      h(Button, { variant: 'outline', onClick: open }, '前往主机与服务'),
      h(Failure, { text: error }))
  }
  function HostServiceStatus({ host, onBusyChange, bare = false }) {
    const settings = useIntegrationSettings(host), version = settings.data?.kodeVersion
    const card = h('div', { className: 'kode-settings-card kode-host-service' },
      h(ServiceRecovery, { host, settings, onBusyChange, status: h('p', { className: 'kode-service-status', role: 'status', 'data-state': settings.error ? 'error' : settings.data ? 'connected' : 'checking' },
        settings.error ? h(IconWarningOutlineRegular, { size: 14, className: 'kode-service-error-icon', 'aria-hidden': true })
          : settings.data ? h(IconCheckOutlineRegular, { size: 14, className: 'kode-service-connected-icon', 'aria-hidden': true }) : h(IconLoadingOutlineRegular, { size: 14, className: 'kode-spin', 'aria-hidden': true }),
        h('strong', null, settings.error ? '服务连接异常' : settings.data ? '服务已连接' : '正在检查服务状态…'),
        !settings.error && version && h(SettingsTag, { tone: 'version', 'aria-label': kodeT('Kode 服务版本 {version}', { version }) }, `kode v${version}`)) }),
      h(Failure, { text: settings.error }))
    if (bare) return card
    return h('section', { className: 'kode-settings-group', 'aria-label': '服务状态' },
      h(SettingsTitle, { icon: IconDatabaseOutlineRegular }, '服务状态'),
      card)
  }
  // Each card below binds its switches to one read of the host's integration settings.
  function useIntegrationRows(host) {
    const settings = useIntegrationSettings(host), { data, busy, update } = settings
    const integration = (key, label, note) => h('div', { className: 'kode-integration-row' },
      h('span', null, h('strong', null, label),
        h('span', { className: 'kode-config-note' }, data ? note : h(SkeletonBar, { width: '70%' }))),
      data ? h(FastSwitch, { label, checked: data.settings[key], disabled: busy,
        onChange: checked => void update({ action: 'configure', settings: { [key]: checked } }) })
        : h('span', { className: 'kode-skeleton-control', 'data-control': 'switch' }))
    return { ...settings, integration }
  }
  function SessionMessagingSettings({ host, slots }) {
    const { data, busy, error, update, recoveryNeeded, integration } = useIntegrationRows(host)
    const communication = () => integration('messaging_enabled', kodeT('会话通信'),
      kodeT('允许会话互发消息并接收子会话汇报。'))
    const namingPrompt = data?.settings.session_naming_prompt
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: IconSkillOutlineRegular }, kodeT('会话通信')),
      !data && !error && h('div', { className: 'kode-settings-card kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: kodeT('正在读取集成配置') }),
        h('div', { className: 'kode-messaging-settings', 'aria-hidden': true },
          communication(),
          h('div', { className: 'kode-session-naming' },
            h('div', { className: 'kode-session-naming-head' }, h('span', { className: 'kode-session-naming-title' }, h('strong', null, kodeT('自定义会话命名规则'))), h('span', { className: 'kode-skeleton-control', 'data-control': 'button' })),
            h('p', { className: 'kode-config-note' }, h(SkeletonBar, { width: '46%' })),
            // Invisible text as long as the service's default rule wraps exactly like it at any width.
            h('pre', { className: 'kode-session-naming-rule kode-skeleton-text' }, h('span', null, SESSION_NAMING_RULE_SIZER))))),
      data && h('div', { className: 'kode-settings-card' },
        h('div', { className: 'kode-messaging-settings', role: 'group', 'aria-label': kodeT('会话通信') },
          communication(),
          typeof namingPrompt === 'string' ? h(SessionNamingSettings, { prompt: namingPrompt, defaultPrompt: data.sessionNaming?.defaultPrompt, busy, update })
            : h('div', { className: 'kode-session-naming' },
              h('strong', null, kodeT('自定义会话命名规则')),
              h('p', { className: 'kode-config-note' }, kodeT('当前 Kode 服务不支持自定义命名。更新服务后即可设置。')),
              h(ServiceRecoveryLink, { host, slots })))),
      h(Failure, { text: error }), recoveryNeeded && h(ServiceRecoveryLink, { host, slots }))
  }
  function SharedMemorySettingsBody({ host, slots, action }) {
    const { data, busy, error, update, recoveryNeeded, integration } = useIntegrationRows(host)
    const sharedMemory = () => integration('memory_enabled', kodeT('共享记忆'),
      kodeT('让会话检索已审批的经验，并提交新记忆供审批。'))
    // The card is the Shared memory group: its rows sit directly on the card, so the
    // card's own row separators apply; the digest block is indented beneath the switch
    // to show that it follows that switch, and the approval queue stays a top-level row.
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: MemoryNavIcon, action }, kodeT('共享记忆')),
      !data && !error && h('div', { className: 'kode-settings-card kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: kodeT('正在读取集成配置') }),
        sharedMemory(),
        h('div', { className: 'kode-host-memory-children', 'aria-hidden': true },
          h('div', { className: 'kode-digest-inline' },
            h('div', { className: 'kode-digest-head' }, h('strong', null, kodeT('自动总结记忆')),
              h('span', { className: 'kode-skeleton-control', 'data-control': 'switch' })),
            h(SkeletonBar, { width: '70%' }))),
        typeof openMemoryPage === 'function' && h('div', { className: 'kode-integration-row kode-memory-approval-row', 'aria-hidden': true },
          h('span', null, h('strong', null, kodeT('记忆审批')), h(SkeletonBar, { width: '8em' })),
          h('span', { className: 'kode-skeleton-control', 'data-control': 'button' }))),
      data && h('div', { className: 'kode-settings-card', role: 'group', 'aria-label': kodeT('共享记忆') },
        sharedMemory(),
        h('div', { className: 'kode-host-memory-children' },
          typeof DigestSettings === 'function' && h(DigestSettings, {
            key: host, host, variant: 'inline', disabled: busy, memoryDisabled: data.settings.memory_enabled === false,
          })),
        typeof openMemoryPage === 'function' && h(MemoryApprovalRow, { key: host, host })),
      h(Failure, { text: error }), recoveryNeeded && h(ServiceRecoveryLink, { host, slots }))
  }
  function MemoryApprovalRow({ host }) {
    const local = useMemorySummary(host === 'local')
    const [remote, setRemote] = useState(null)
    useEffect(() => {
      if (host === 'local') return
      let active = true
      const refresh = () => void refreshMemory(host).then(data => {
        if (active) setRemote({ host, data })
      }, () => {})
      refresh()
      const timer = setInterval(() => { if (!document.hidden) refresh() }, 15000)
      return () => { active = false; clearInterval(timer) }
    }, [host])
    const data = host === 'local' ? local.data : remote?.host === host ? remote.data : null
    const pending = data?.stats?.pending ?? data?.pending?.length
    return h('div', { className: 'kode-integration-row kode-memory-approval-row' },
      h('span', null,
        h('strong', null, '记忆审批'),
        h('span', { className: 'kode-config-note kode-memory-approval-note' },
          pending != null && h(SettingsTag, { tone: 'kind' }, kodeT('{n} 条待审', { n: pending })),
          kodeT('审批通过的提议会加入共享记忆。'))),
      h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => openMemoryPage?.({ host, tab: 'pending' }) }, '打开审批'))
  }
  function SessionNamingSettings(props) {
    return h(SessionRuleSettings, { ...props, setting: 'session_naming_prompt', labelId: 'kode-session-naming-label',
      title: '自定义会话命名规则', editTitle: '编辑自定义会话命名规则',
      note: h('span', null, kodeT('建议宽度 20–32，超过 48 自动缩短，标签不计入宽度'),
        h('span', { className: 'kode-intent-samples' }, ...Object.keys(intentPalette).map(sessionIntentBadge))),
      editHint: kodeT('用自然语言描述格式与示例；与默认相同即使用默认。'),
    })
  }
  // Editing is separate from the read-only view for both model-facing rules.
  function SessionRuleSettings({ setting, labelId, title, editTitle, note, editHint, prompt, defaultPrompt, busy, update }) {
    const [draft, setDraft] = useState(null), [saved, setSaved] = useState(false), field = useRef(null), editButton = useRef(null)
    const custom = prompt.trim(), effective = custom || defaultPrompt || ''
    const editing = draft !== null, value = draft ?? effective
    const next = value.trim() === (defaultPrompt ?? '').trim() ? '' : value.trim()
    const dirty = editing && next !== custom
    useEffect(() => { if (editing) field.current?.focus() }, [editing])
    const finish = () => { setDraft(null); requestAnimationFrame(() => editButton.current?.focus()) }
    const save = async text => {
      setSaved(false)
      if (await update({ action: 'configure', settings: { [setting]: text } })) { finish(); setSaved(true) }
    }
    if (!editing) return h('div', { className: 'kode-session-naming' },
      h('div', { className: 'kode-session-naming-head' },
        h('span', { className: 'kode-session-naming-title' }, h('strong', { id: labelId }, title),
          h(SettingsTag, { tone: custom ? 'custom' : 'kind' }, custom ? '自定义' : '默认')),
        saved && h('span', { className: 'kode-saved', role: 'status' }, '已保存'),
        h(Button, { ref: editButton, size: 'sm', variant: 'outline', disabled: busy, onClick: () => { setSaved(false); setDraft(effective) } }, '编辑规则')),
      h('p', { className: 'kode-config-note' }, note),
      effective ? h('pre', { className: 'kode-session-naming-rule', 'aria-labelledby': labelId, tabIndex: 0 }, effective)
        : h('p', { className: 'kode-config-note' }, '使用此主机 Kode 服务内置的默认规则。'))
    return h('form', { className: 'kode-session-naming', 'data-editing': '', onSubmit: event => { event.preventDefault(); if (dirty && !busy && value.trim()) void save(next) },
      onKeyDown: event => { if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); finish() } } },
      h('label', { className: 'kode-field' },
        h('span', { className: 'kode-session-naming-title' }, h('strong', null, editTitle),
          h(SettingsTag, { tone: custom ? 'custom' : 'kind' }, custom ? '自定义' : '默认')),
        h('span', { className: 'kode-config-note' }, note, ' ', editHint),
        h('textarea', { ref: field, rows: Math.min(10, Math.max(4, value.split('\n').length + 1)), value, maxLength: 2000, disabled: busy, spellCheck: false,
          onChange: event => { setDraft(event.target.value); setSaved(false) } })),
      h('div', { className: 'kode-session-naming-actions' },
        custom && h(Button, { type: 'button', variant: 'outline', className: 'kode-session-naming-reset', disabled: busy, onClick: () => void save('') }, '恢复默认'),
        h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: finish }, '取消'),
        h(Button, { type: 'submit', variant: 'primary', disabled: busy || !dirty || !value.trim() }, busy ? '保存中…' : '保存规则')))
  }
  // Mirrors kode-bridge's session_lifecycle::Policy::validate: the service
  // rejects values outside these bounds, so never send them from the UI.
  const SESSION_LIFECYCLE_FIELDS = [
    { key: 'session_idle_minutes', label: '空闲释放时长', unit: '分钟', note: '空闲超过此时长后停止 Agent 进程，保留会话记录。', min: 1, max: 10080, fallback: 1440 },
    { key: 'session_archive_retention_days', label: '归档保留期', unit: '天', note: '超过保留期后仍需显式执行清理才会删除记录。', min: 1, max: 3650, fallback: 30 },
    { key: 'session_max_children', label: '并发子会话上限', unit: '个', note: '达到上限后新的子任务进入队列。', min: 1, max: 64, fallback: 10 },
    { key: 'session_recent_days', label: '最近会话窗口', unit: '天', note: '默认列表只显示在线和该窗口内的会话。', min: 1, max: 3650, fallback: 7 },
  ]
  function lifecycleNumber(field, value) {
    const text = String(value ?? '').trim(), number = Number(text)
    return /^\d+$/.test(text) && Number.isSafeInteger(number) && number >= field.min && number <= field.max ? number : null
  }
  function SessionLifecycleSettings({ data, busy, update }) {
    const [drafts, setDrafts] = useState({}), [saved, setSaved] = useState(''), [error, setError] = useState('')
    const enabled = data?.settings?.session_lifecycle_enabled ?? true
    const configured = field => lifecycleNumber(field, data?.settings?.[field.key]) ?? field.fallback
    const save = async (field, text) => {
      const value = lifecycleNumber(field, text)
      setError('')
      if (value === null) { setError(kodeT('{label} 需为 {min}–{max} 之间的整数', { label: kodeT(field.label), min: field.min, max: field.max })); return }
      if (await update({ action: 'configure', settings: { [field.key]: value } })) {
        setDrafts(prior => { const next = { ...prior }; delete next[field.key]; return next })
        setSaved(field.key)
      }
    }
    return h(React.Fragment, null,
      h('div', { className: 'kode-integration-row', 'data-pending': !data || undefined },
        h('span', null, h('strong', null, '会话生命周期'),
          h('span', { className: 'kode-config-note' }, '按空闲时长释放进程、归档旧会话；默认只归档，不删除记录。')),
        h(Switch, {
          label: kodeT('会话生命周期'),
          checked: Boolean(enabled),
          disabled: busy || !data,
          onChange: next => { setSaved(''); void update({ action: 'configure', settings: { session_lifecycle_enabled: next } }) },
        })),
      ...SESSION_LIFECYCLE_FIELDS.map(field => h('form', { key: field.key, className: 'kode-integration-row kode-settings-select-row',
        onSubmit: event => { event.preventDefault(); if (!busy && data) void save(field, drafts[field.key] ?? configured(field)) } },
        h('span', null,
          h('strong', null, kodeT(field.label) + '（' + kodeT(field.unit) + '）', saved === field.key && h('span', { className: 'kode-saved', role: 'status' }, '已保存')),
          h('span', { className: 'kode-config-note' }, field.note)),
        h('div', { className: 'kode-settings-row-control kode-account-inline-field' },
          h('input', { type: 'number', inputMode: 'numeric', className: 'kode-account-input', 'aria-label': kodeT(field.label), min: field.min, max: field.max, step: 1,
            style: { width: '84px', flex: '0 0 84px' },
            value: drafts[field.key] ?? configured(field), disabled: busy || !data, 'data-pending': !data || undefined,
            onChange: event => { setDrafts(prior => ({ ...prior, [field.key]: event.target.value })); setSaved(''); setError('') } }),
          h(Button, { type: 'submit', size: 'sm', variant: 'outline',
            disabled: busy || !data || drafts[field.key] === undefined || String(drafts[field.key]) === String(configured(field)) }, '保存')))),
      error && h('p', { className: 'kode-config-note', role: 'status' }, error))
  }
  function SessionBehaviorSettings({ host, slots, close }) {
    const settings = useIntegrationSettings(host), { data, busy, error, update } = settings
    const setupAction = host === 'local'
      ? h(Button, { size: 'sm', variant: 'outline', onClick: () => { close?.(); window.dispatchEvent(new Event('kode-open-setup')) } }, kodeT('重新打开新手引导'))
      : undefined
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: IconClockOutlineRegular, action: setupAction, note: '管理任务中断续接、协作会话自动清理与归档保留阈值。' }, '会话生命周期'),
      // The row's wording is fixed, so it renders at once; only the switch waits for the host.
      !error || data ? h('div', { className: 'kode-settings-card', 'aria-busy': !data || undefined },
        !data && h(LoadingStatus, { label: '正在读取会话配置' }),
        h('div', { className: 'kode-integration-row', 'data-pending': !data || undefined },
          h('span', null, h('strong', null, '重启后自动续接'), h('span', { className: 'kode-config-note' }, '自动继续因重启或异常退出而中断的任务；已完成、主动停止和已归档的会话不续接。')),
          h(Switch, {
            label: kodeT('重启后自动续接'),
            checked: Boolean(data?.settings.auto_resume_interrupted),
            disabled: busy || !data,
            onChange: next => void update({ action: 'configure', settings: { auto_resume_interrupted: next } }),
          })),
        h('div', { className: 'kode-integration-row', 'data-pending': !data || undefined },
          h('span', null, h('strong', null, '自动清理会话'), h('span', { className: 'kode-config-note' },
            data && typeof data.settings.auto_archive_delegated_sessions !== 'boolean'
              ? '更新 Kode 服务后即可设置。'
              : '协作任务完成且本会话处理过回报后，自动归档空闲的协作会话。置顶会话会保留，归档后可从侧栏恢复。')),
          h(Switch, {
            label: kodeT('自动清理会话'),
            checked: data?.settings.auto_archive_delegated_sessions === true,
            disabled: busy || typeof data?.settings.auto_archive_delegated_sessions !== 'boolean',
            onChange: next => void update({ action: 'configure', settings: { auto_archive_delegated_sessions: next } }),
          })),
        h(SessionLifecycleSettings, { data, busy, update })) : null,
      h(Failure, { text: error }), settings.recoveryNeeded && h(ServiceRecoveryLink, { host, slots }))
  }
  const DEFAULT_WORKTREE_ROOT_PLACEHOLDER = '~/.local/share/kode/worktrees'
  const WORKTREE_TTL_CHOICES = [
    { value: '24', label: '24 小时' },
    { value: '72', label: '3 天' },
    { value: '168', label: '7 天' },
    { value: '336', label: '14 天' },
  ]
  function WorktreeSettings({ host, slots, action }) {
    const settings = useIntegrationSettings(host), { data, busy, error, update } = settings
    const [draft, setDraft] = useState(null), [saved, setSaved] = useState(false)
    const configuredRoot = String(data?.settings?.worktree_root_dir ?? '').trim()
    const inputValue = draft ?? configuredRoot
    const normalizedRoot = inputValue.trim() === DEFAULT_WORKTREE_ROOT_PLACEHOLDER ? '' : inputValue.trim()
    const rootDirty = Boolean(data) && draft !== null && normalizedRoot !== configuredRoot
    const autoCleanup = data?.settings?.worktree_auto_cleanup ?? true
    const autoPrune = data?.settings?.worktree_auto_prune ?? true
    const ttlNumber = Number(data?.settings?.worktree_cleanup_ttl_hours ?? 72) || 72
    const ttlValue = String(ttlNumber)
    const ttlOptions = WORKTREE_TTL_CHOICES.some(item => item.value === ttlValue)
      ? WORKTREE_TTL_CHOICES
      : [...WORKTREE_TTL_CHOICES, { value: ttlValue, label: kodeT('{n} 小时', { n: ttlValue }) }]
    const saveRoot = async nextValue => {
      setSaved(false)
      if (await update({ action: 'configure', settings: { worktree_root_dir: nextValue } })) {
        setDraft(null)
        setSaved(true)
        if (typeof refreshWorktreeLedger === 'function') void refreshWorktreeLedger(host)
      }
    }
    const titleIcon = typeof IconBranchOutlineRegular !== 'undefined' ? IconBranchOutlineRegular : IconClockOutlineRegular
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: titleIcon, action, note: '配置隔离工作树目录与离线后的自动回收策略。' }, 'Git Worktree'),
      !error || data ? h('div', { className: 'kode-settings-card', 'aria-busy': !data || undefined },
        !data && h(LoadingStatus, { label: '正在读取 Worktree 配置' }),
        h('form', { className: 'kode-integration-row kode-worktree-root-row', onSubmit: event => { event.preventDefault(); if (rootDirty && !busy) void saveRoot(normalizedRoot) } },
          h('span', null,
            h('strong', null, '默认存放目录',
              configuredRoot && h(SettingsTag, { tone: 'custom' }, '自定义'),
              saved && h('span', { className: 'kode-saved', role: 'status' }, '已保存')),
            h('span', { className: 'kode-config-note' }, '留空使用默认路径；避免在 /tmp 创建会话工作区。')),
          h('div', { className: 'kode-worktree-root-controls' },
            h('input', {
              type: 'text',
              className: 'kode-account-input kode-worktree-root-input',
              'aria-label': '默认存放目录',
              placeholder: DEFAULT_WORKTREE_ROOT_PLACEHOLDER,
              spellCheck: false,
              value: inputValue,
              disabled: busy || !data,
              onChange: event => { setDraft(event.target.value); setSaved(false) },
            }),
            h(Button, { type: 'submit', size: 'sm', variant: rootDirty ? 'primary' : 'outline', disabled: busy || !data || !rootDirty }, '保存'),
            configuredRoot && h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: busy || !data, onClick: () => void saveRoot('') }, '恢复默认'))),
        h('div', { className: 'kode-integration-row', 'data-pending': !data || undefined },
          h('span', null, h('strong', null, '自动清理已同步 Worktree'), h('span', { className: 'kode-config-note' }, '仅清理工作区干净、无未推送提交且会话已离线的已同步目录。')),
          h(Switch, {
            label: kodeT('自动清理已同步 Worktree'),
            checked: Boolean(autoCleanup),
            disabled: busy || !data,
            onChange: next => void update({ action: 'configure', settings: { worktree_auto_cleanup: next } }),
          })),
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', null, h('strong', null, '离线保留时长')),
          h('div', { className: 'kode-settings-row-control' },
            h(SelectField, {
              label: '离线保留时长',
              showLabel: false,
              variant: 'pill',
              align: 'end',
              value: ttlValue,
              disabled: busy || !data,
              options: ttlOptions,
              onChange: next => void update({ action: 'configure', settings: { worktree_cleanup_ttl_hours: Number(next) } }),
            }))),
        h('div', { className: 'kode-integration-row', 'data-pending': !data || undefined },
          h('span', null, h('strong', null, '自动清理失效残留')),
          h(Switch, {
            label: kodeT('自动清理失效残留'),
            checked: Boolean(autoPrune),
            disabled: busy || !data,
            onChange: next => void update({ action: 'configure', settings: { worktree_auto_prune: next } }),
          }))) : null,
      h(Failure, { text: error }), settings.recoveryNeeded && h(ServiceRecoveryLink, { host, slots }))
  }
  function MobileSettingsBody({ host, slots }) {
    const settings = useIntegrationSettings(host), { data, busy, error, update } = settings
    const [server, setServer] = useState(''), [pairing, setPairing] = useState(null)
    const initialized = React.useRef(false)
    useEffect(() => {
      if (data && !initialized.current) { initialized.current = true; setServer(data.cloud.server_url ?? '') }
    }, [data])
    const pair = async () => {
      setPairing(null)
      const value = await update({ action: 'pair', server_url: server.trim() })
      if (value?.pairing) setPairing(value.pairing)
    }
    return h('div', { className: 'kode-settings-group' },
      h(SettingsTitle, { icon: IconLinkOutlineRegular }, '手机配对'),
      // The form is fixed; until the host answers, the address field and button wait in place.
      (data || !error) && h('section', { className: 'kode-settings-card kode-mobile-pairing', 'aria-label': '手机配对', 'aria-busy': !data || undefined },
        !data && h(LoadingStatus, { label: '正在读取手机与同步配置' }),
        h('form', { className: 'kode-mobile-pairing-form', onSubmit: event => { event.preventDefault(); if (!busy && data && server.trim()) void pair() } },
          h('label', { className: 'kode-field' }, h('span', null, '同步服务地址'), h('input', { type: 'url', 'aria-describedby': 'kode-sync-server-hint', value: server, disabled: busy || !data, placeholder: 'https://sync.example.com', onChange: event => { setServer(event.target.value); setPairing(null) } })),
          h('span', { id: 'kode-sync-server-hint', className: 'kode-config-note' }, '填写手机可访问的地址'),
          h('div', { className: 'kode-mobile-pairing-actions' },
            data?.cloud.connected && h('span', { className: 'kode-config-note kode-service-status', role: 'status' }, h(SettingsTag, { tone: 'success' }, '同步服务已连接')),
            h(Button, { type: 'submit', variant: 'primary', disabled: busy || !data || !server.trim() }, busy ? '正在生成…' : pairing ? '重新生成配对二维码' : '生成配对二维码'))),
        pairing && h(MobilePairingInvite, { key: pairing.uri, pairing })),
      h(Failure, { text: error }), settings.recoveryNeeded && h(ServiceRecoveryLink, { host, slots }))
  }
  function MobilePairingInvite({ pairing }) {
    const expiresAt = Number(pairing.expires_at)
    const [expired, setExpired] = useState(() => Number.isFinite(expiresAt) && expiresAt <= Date.now())
    const [imageFailed, setImageFailed] = useState(false)
    useEffect(() => {
      if (!Number.isFinite(expiresAt)) return
      const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()))
      return () => clearTimeout(timer)
    }, [expiresAt])
    if (expired) return h('p', { className: 'kode-config-note kode-pairing-result', role: 'status' }, '配对码已过期，请重新生成。')
    const expiry = Number.isFinite(expiresAt) ? new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
    return h('div', { className: 'kode-pairing-result' },
      h('div', { className: 'kode-pairing-head' }, h('strong', null, '扫码配对'),
        h(SettingsTag, null, expiry ? kodeT('一次性 · 至 {time}', { time: expiry }) : '一次性')),
      pairing.qr_data_url && !imageFailed
        ? h('figure', { className: 'kode-pairing-qr' },
          h('img', { src: pairing.qr_data_url, alt: 'Kode 手机 App 一次性配对二维码', width: 280, height: 280, onError: () => setImageFailed(true) }))
        : h('p', { className: 'kode-config-note', role: 'status' }, pairing.qr_error || '二维码暂不可用。', '请将下方链接粘贴到手机 App 的手动配对页。'),
      h('label', { className: 'kode-field' }, h('span', null, '手动配对链接'), h('textarea', { readOnly: true, value: pairing.uri, rows: 4, onFocus: event => event.target.select() })))
  }
