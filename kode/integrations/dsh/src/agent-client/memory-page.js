  // Shared Kode Memory ("共享记忆"): owner approval queue + approved facts browser.
  const MEMORY_KIND_LABELS = { gotcha: '踩坑', invariant: '硬规则', recipe: '配方', dead_end: '死胡同', preference: '偏好' }
  // Agent- and user-authored text (titles, bodies, paths, names) renders through MemoryText, so the
  // `h` wrapper never translates a value that happens to equal a dictionary key.
  function MemoryText({ value }) { return value ?? '' }
  function memorySubjectLabel(subject, key) {
    if (subject?.type === 'bot') return subject.bot_name || subject.bot_id
    // The bridge presents every non-bot scope as a project; the shared space is one of them.
    if (subject?.project_name && subject.project_name !== 'shared') return subject.project_name
    if (subject?.project_name === 'shared') return kodeT('共享记忆')
    if (key?.startsWith('project:')) return key.slice(8)
    if (key?.startsWith('bot:')) return key.slice(4)
    return kodeT('共享记忆')
  }

  function memorySessionTarget(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed) return ''
    return trimmed.includes('/') ? trimmed.split('/').pop() : trimmed
  }

  // `differ` names the fields whose values differ between the entries an audit finding compares.
  function MemorySources({ item, host = 'local', openSession, differ }) {
    const fields = [
      ['evidence', kodeT('依据'), item.evidence],
      ['applies_to', kodeT('适用路径'), item.applies_to],
      ['contributors', kodeT('共同提议'), item.contributors],
    ]
    const sessionRaw = typeof item.session === 'string' ? item.session.trim() : ''
    const sessionTarget = memorySessionTarget(sessionRaw)
    const canOpenSession = host === 'local' && Boolean(sessionTarget) && typeof openSession === 'function'
    const hasFields = fields.some(([, , values]) => Array.isArray(values) && values.length)
    if (!sessionRaw && !hasFields && !item.ttl_days) return null
    return h('div', { className: 'kode-memory-sources' },
      sessionRaw && h('div', { className: 'kode-memory-meta kode-memory-source-row' },
        h('span', { className: 'kode-memory-source-label' }, kodeT('来源会话')),
        ' · ',
        canOpenSession
          ? h('button', {
              type: 'button',
              className: 'kode-memory-session-link',
              title: kodeT('打开来源会话'),
              onClick: () => void openSession(sessionTarget),
            }, sessionRaw)
          : h('span', { className: 'kode-memory-source-value' }, sessionRaw)),
      ...fields.filter(([, , values]) => Array.isArray(values) && values.length).map(([key, label, values]) =>
        h('div', { key, className: 'kode-memory-meta kode-memory-source-row', 'data-diff': differ?.has(key) || undefined }, label, ' · ', values.join(' · '))),
      item.ttl_days ? h('div', { className: 'kode-memory-meta kode-memory-source-row', 'data-diff': differ?.has('ttl_days') || undefined }, kodeT('有效期 {n} 天', { n: item.ttl_days })) : null)
  }
  // Backtick spans in memory text render as quiet code chips; every run stays untranslated.
  function memoryInline(text) {
    return String(text ?? '').split(/(`[^`\n]+`)/g).map((part, index) => !part ? null
      : index % 2 ? h('code', { key: index }, h(MemoryText, { value: part.slice(1, -1) }))
      : h(MemoryText, { key: index, value: part }))
  }
  function memoryDiffBody(runs, mark) {
    return runs.map((run, index) => run.type === 'same'
      ? h(React.Fragment, { key: index }, ...memoryInline(run.text))
      : h(mark, { key: index }, ...memoryInline(run.text)))
  }
  // Only a named partner or project is worth an author row; the shared identity reads as a label.
  const memoryNamedAuthor = subject => subject?.type === 'bot' || (!!subject?.project_name && subject.project_name !== 'shared')
  // A multi-line entry without a title is named by the opening of its text rather than by an opaque
  // ID; a single-paragraph entry already reads as its own heading.
  function shortMemoryTitle(value) {
    const title = [...String(value).replace(/\s+/g, ' ').trim()]
    const prefix = title.slice(0, 48).join('')
    if (title.length <= 48) return prefix
    const link = prefix.lastIndexOf('[[')
    return (link > prefix.lastIndexOf(']]') ? prefix.slice(0, link) : prefix).trimEnd()
  }
  function memoryLead(text) {
    const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    if (lines.length < 2) return ''
    return shortMemoryTitle(lines[0])
  }
  // Long opaque IDs are shown shortened and copy in full on click.
  function MemoryIdChip({ id }) {
    const [copied, setCopied] = useState(false)
    const copy = async event => {
      event.stopPropagation()
      try { await navigator.clipboard.writeText(id); setCopied(true); setTimeout(() => setCopied(false), 1600) } catch {}
    }
    return h('button', { type: 'button', className: 'kode-memory-id', 'data-copied': copied || undefined,
        title: kodeT('点击复制完整 ID：{id}', { id }), onClick: copy }, copied ? kodeT('已复制') : memoryShortId(id))
  }
  function MemoryBody({ text, nodes, clamp }) {
    const [expanded, setExpanded] = useState(false)
    // Outside a comparison, long text folds to four lines; the full text stays one click away.
    const folded = clamp && !expanded && (text.length > 220 || text.split('\n').length > 4)
    return h(React.Fragment, null,
      h('pre', { className: 'kode-memory-body', 'data-clamped': folded || undefined }, ...(nodes ?? memoryInline(text))),
      (folded || expanded) && h(Button, { type: 'button', variant: 'ghost', size: 'sm', className: 'kode-memory-expand',
        'aria-expanded': expanded, onClick: () => setExpanded(!expanded) }, expanded ? kodeT('收起') : kodeT('展开全文')))
  }

  function MemorySubject({ subject, scope, host, badge = false }) {
    const label = memorySubjectLabel(subject, scope)
    return h('span', { className: badge ? 'kode-agent-tag kode-memory-scope' : 'kode-memory-energy-author', title: label },
      subject?.type === 'bot' && h(AgentAvatar, {
        profile: botProfile({ id: subject.bot_id, name: subject.bot_name, avatar: subject.bot_avatar, agent_type: subject.bot_agent_type }),
        host, size: 20, preview: true,
      }),
      h('span', { className: 'kode-memory-subject-name' }, label))
  }

  function memorySections(items, render, host) {
    const groups = new Map()
    for (const item of items) {
      const subject = item.subject
      const key = subject?.type === 'bot' ? `bot:${subject.bot_id}`
        : subject?.project_name ? `project:${subject.project_name}` : item.scope
      if (!groups.has(key)) groups.set(key, { subject: subject?.type === 'bot' || subject?.project_name ? subject : item.scope_subject, items: [] })
      groups.get(key).items.push(item)
    }
    return [...groups].flatMap(([scope, group]) => [
      h('li', { key: `group-${scope}`, className: 'kode-memory-group' },
        h(MemorySubject, { subject: group.subject, scope, host })),
      ...group.items.map(render),
    ])
  }

  async function memoryCall(query = '', body = null, host = 'local') {
    const response = await fetchHost(
      `/api/kode/memory${query}`,
      body
        ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : { credentials: 'same-origin', cache: 'no-store' },
      host,
    )
    const value = await parseHostJson(response)
    if (!response.ok) throw Object.assign(new Error(value.error ?? kodeT('共享记忆暂不可用')), { code: value.code, detail: value.detail, status: response.status })
    return value
  }
  // Host and backend failures reach the page as plain text. Known codes and backend messages map to
  // dictionary rows; anything else is shown as the host sent it.
  const MEMORY_ERRORS = {
    KODE_SERVICE_UPDATE_REQUIRED: '所选主机的 Kode 服务版本较旧，需要更新并重启以支持共享记忆审批。',
    KODE_MEMORY_OWNER_REQUIRED: '需要主机所有者权限才能管理共享记忆。',
    KODE_MEMORY_METHOD: '不支持该请求方法。',
    KODE_MEMORY_UNKNOWN_VIEW: '未知的记忆视图。',
    KODE_MEMORY_BAD_JSON: '请求内容不是有效的 JSON。',
    KODE_MEMORY_INVALID_ID: '记忆 ID 无效。',
    KODE_MEMORY_MISSING_VERDICT: '缺少审核结论。',
    KODE_MEMORY_UNKNOWN_ACTION: '不支持的记忆操作，请更新主机上的 Kode 后重试。',
    KODE_MEMORY_TOO_LARGE: '请求内容过大。',
    'inactive fact': '这条记忆已失效或已被废弃，请刷新后重试。',
  }
  function memoryErrorText(error) {
    const detail = error.detail ?? /^kode backend \(\d+\): (.+)$/.exec(error.message ?? '')?.[1]
    const key = MEMORY_ERRORS[error.code] ?? MEMORY_ERRORS[detail]
    return key ? kodeT(key) : error.message
  }
  let memorySnapshot = { data: null, error: '', recoveryNeeded: false, loaded: false }, memoryPendingReq
  const memoryListeners = new Set()
  const memoryStore = { subscribe: fn => { memoryListeners.add(fn); return () => memoryListeners.delete(fn) }, getSnapshot: () => memorySnapshot }
  function publishMemory(next) { memorySnapshot = next; for (const listener of memoryListeners) listener() }
  async function refreshMemory(host = 'local') {
    if (host === 'local' && memoryPendingReq) return memoryPendingReq
    const req = memoryCall('', null, host).then(
      data => {
        if (host === 'local') publishMemory({ data, error: '', recoveryNeeded: false, loaded: true })
        return data
      },
      error => {
        if (host === 'local') publishMemory({ ...memorySnapshot, error: memoryErrorText(error), recoveryNeeded: error.code === 'KODE_SERVICE_UPDATE_REQUIRED', loaded: true })
        throw error
      },
    )
    if (host === 'local') {
      memoryPendingReq = req.catch(() => null).finally(() => { memoryPendingReq = undefined })
      return memoryPendingReq
    }
    return req
  }
  let memoryWatching = false, memoryFocusAt = 0
  function followMemoryFreshness() {
    if (memoryWatching) return
    memoryWatching = true
    const reread = () => {
      if (document.hidden || Date.now() - memoryFocusAt < 5000) return
      memoryFocusAt = Date.now()
      void refreshMemory('local')
    }
    window.addEventListener?.('focus', reread)
    document.addEventListener?.('visibilitychange', reread)
  }
  function useMemorySummary(active = true) {
    const snapshot = useSyncExternalStore(memoryStore.subscribe, memoryStore.getSnapshot)
    useEffect(() => {
      if (!active) return
      followMemoryFreshness()
      void refreshMemory('local')
      const timer = setInterval(() => { if (!document.hidden) void refreshMemory('local') }, 15000)
      return () => clearInterval(timer)
    }, [active])
    return snapshot
  }
  // Lucide Brain / Bookmark-like glyph rendered at sidebar native icon size.
  const memoryIcon = size => navIcon(size,
    h('path', { d: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' }),
    h('path', { d: 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' }),
    h('path', { d: 'M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4' }),
  )
  function MemoryNavIcon({ size = sidebarIconSize } = {}) { return memoryIcon(size) }
  function MemoryPendingBadge() {
    const { data } = useMemorySummary()
    const count = data?.stats?.pending ?? data?.pending?.length ?? 0
    if (!count) return null
    return h('span', { className: 'kode-bot-badge kode-memory-badge', 'aria-label': kodeT('{n} 条待审批记忆', { n: count }), title: kodeT('{n} 条待审批记忆', { n: count }) }, count > 99 ? '99+' : String(count))
  }
  // Times follow the interface language: the DSH locale names it on every snapshot.
  function formatMemoryTime(iso) {
    if (!iso) return ''
    try {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso)
      const locale = typeof kodeLocaleRuntime === 'undefined' ? undefined : kodeLocaleRuntime?.getSnapshot().active || undefined
      return date.toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    } catch { return String(iso) }
  }
  // Two card-shaped slots with the real card frame and inert action buttons, instead of a false empty state.
  // The metadata row follows the real one ("作者 · 能量 15.0/15 · 置信度 0.80 · 创建于 11-30 10:00"), so cards keep their height.
  // `count` comes from the stats the same host already reported, so the placeholder stands at the height the list will take.
  function MemoryCardsPlaceholder({ label, actions, metaWidth, count = 2 }) {
    const multiple = actions.length > 1
    const rows = count > 0 ? Array.from({ length: Math.min(count, 4) }, (_, i) => i) : []
    return h('div', { className: 'kode-skeleton', 'aria-busy': true },
      h(LoadingStatus, { label }),
      h('div', { className: 'kode-memory-list-frame', 'aria-hidden': true },
        h('ul', { className: 'kode-agent-rows kode-memory-grid' }, ...rows.map(index => h('li', { key: index, className: 'kode-agent-row kode-memory-card' },
          h('div', { className: 'kode-memory-card-head' },
            multiple && h('input', { type: 'checkbox', disabled: true, tabIndex: -1 }),
            h('span', { className: 'kode-agent-tag kode-memory-scope' }, h(SkeletonBar, { width: '3.2em' })),
            h('span', { className: 'kode-agent-tag kode-memory-kind-pill' }, h(SkeletonBar, { width: '2.2em' })),
            h('span', { className: 'kode-memory-meta' }, h(SkeletonBar, { width: metaWidth }))),
          h('strong', { className: 'kode-memory-title' }, h(SkeletonBar, { width: index % 2 ? '68%' : '82%' })),
          // Most entries are one or two sentences with a tag line; size to that common card.
          h('pre', { className: 'kode-memory-body' }, h(SkeletonBar, { width: index % 2 ? '64%' : '86%' })),
          h('div', { className: 'kode-memory-card-footer' },
            h('div', { className: 'kode-memory-tags' }, h('span', { className: 'kode-agent-tag kode-memory-tag' }, h(SkeletonBar, { width: '3.5em' }))),
            h('div', { className: 'kode-memory-actions' }, ...actions.map(text => h(Button, { key: text, type: 'button', size: 'sm', variant: text === '批准' ? 'primary' : 'outline', disabled: true, tabIndex: -1 }, text)))))))))
  }
  const MEMORY_HOST_PICKER_HINT = 'kode.memory.host-picker:v1'
  function memoryHostPickerHint() { try { return localStorage.getItem(MEMORY_HOST_PICKER_HINT) === '1' } catch { return false } }
  function rememberMemoryHostPicker(shown) { try { localStorage.setItem(MEMORY_HOST_PICKER_HINT, shown ? '1' : '0') } catch {} }
  let pendingMemoryPageTarget = null
  function requestMemoryPageTarget(target) {
    if (!target || typeof target !== 'object') return
    pendingMemoryPageTarget = {
      ...(typeof target.scope === 'string' ? { scope: target.scope } : {}),
      ...(target.tab === 'facts' || target.tab === 'pending' ? { tab: target.tab } : {}),
      ...(typeof target.host === 'string' ? { host: target.host } : {}),
    }
    if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('kode-memory-target'))
  }
  function consumeMemoryPageTarget() {
    const next = pendingMemoryPageTarget
    pendingMemoryPageTarget = null
    return next
  }
  function DigestSettings({ host = 'local', botId, variant = 'inline', disabled = false, memoryDisabled = false }) {
    const [config, setConfig] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [open, setOpen] = useState(false)
    const readStore = typeof useSyncExternalStore === 'function' ? useSyncExternalStore : (_subscribe, get) => get()
    readStore(subscribeKodeLocaleRuntime, getKodeLocaleRuntimeSnapshot, getKodeLocaleRuntimeSnapshot)
    const syncSnapshot = readStore(subscribeKodeLocaleSync, getKodeLocaleSyncSnapshot, getKodeLocaleSyncSnapshot)
    const rawActiveLocale = typeof kodeLocaleRuntime === 'undefined' ? undefined : (kodeLocaleRuntime?.getSnapshot?.()?.active || undefined)
    const activeLocale = typeof normalizeKodeLocale === 'function' && rawActiveLocale
      ? (normalizeKodeLocale(rawActiveLocale) || rawActiveLocale)
      : rawActiveLocale
    const [tracker] = useState({
      seq: 0,
      host,
      lastSeenLocale: activeLocale,
      switchedLocale: '',
      lastEffectKey: undefined,
    })
    if (tracker.host !== host) {
      tracker.host = host
      tracker.lastSeenLocale = activeLocale
      tracker.switchedLocale = ''
      tracker.lastEffectKey = undefined
    }
    if (host === 'local') {
      if (activeLocale !== tracker.lastSeenLocale) {
        tracker.lastSeenLocale = activeLocale
        tracker.switchedLocale = activeLocale || ''
      }
      if (tracker.switchedLocale && config?.kode_locale === tracker.switchedLocale) {
        tracker.switchedLocale = ''
      }
    }
    const localSyncRevision = host === 'local' ? (syncSnapshot?.revision ?? 0) : 0
    const localLocaleKey = host === 'local' ? (activeLocale ?? '') : ''
    useEffect(() => {
      const effectKey = `${host}|${localLocaleKey}|${localSyncRevision}`
      if (tracker.lastEffectKey === effectKey) return
      tracker.lastEffectKey = effectKey
      const seq = ++tracker.seq
      const targetHost = host
      let alive = true
      if (targetHost === 'local' && syncSnapshot && syncSnapshot.revision > 0 && syncSnapshot.synced === syncSnapshot.desired) {
        setConfig(prev => prev ? {
          ...prev,
          kode_locale: syncSnapshot.kode_locale,
          effective_content_locale: prev.content_language || syncSnapshot.effective_content_locale,
        } : prev)
      }
      memoryCall('?view=auto-digest', null, targetHost).then(value => {
        if (alive && tracker.host === targetHost && tracker.seq === seq && typeof value.enabled === 'boolean') {
          setConfig(value)
        }
      }, failure => {
        if (alive && tracker.host === targetHost && tracker.seq === seq) setError(memoryErrorText(failure))
      })
      return () => {
        alive = false
        if (tracker.lastEffectKey === effectKey) tracker.lastEffectKey = undefined
      }
    }, [host, localLocaleKey, localSyncRevision])
    async function save(patch) {
      const seq = ++tracker.seq
      setBusy(true)
      setError('')
      const merged = { ...config, ...patch }
      const payload = {}
      for (const field of ['enabled', 'on_child_report', 'backends', 'bot_overrides', 'max_daily_proposals', 'idle_minutes', 'content_language']) {
        if (merged[field] !== undefined) payload[field] = merged[field]
      }
      try {
        const next = await memoryCall('', { action: 'auto-digest', config: payload }, host)
        if (tracker.host === host && tracker.seq === seq) setConfig(next)
      }
      catch (failure) { if (tracker.host === host) setError(memoryErrorText(failure)) }
      finally { if (tracker.host === host) setBusy(false) }
    }
    const anchor = useRef(null)
    const trigger = useRef(null)
    useEffect(() => {
      if (!open) return
      const onPointerDown = event => { if (!anchor.current?.contains(event.target)) setOpen(false) }
      const onKeyDown = event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
      document.addEventListener('pointerdown', onPointerDown)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [open])
    const override = config?.bot_overrides?.[botId]
    const title = kodeT('自动总结记忆')
    const childLabel = kodeT('子会话汇报时立即总结')
    const childEnabled = config?.on_child_report !== false
    const inactive = busy || disabled || memoryDisabled
    const optionsInactive = inactive || !config?.enabled
    const summary = config && (config.enabled
      ? childEnabled ? kodeT('已开启 · 子会话 + 空闲 {n}m', { n: config.idle_minutes }) : kodeT('已开启 · 空闲 {n}m', { n: config.idle_minutes })
      : kodeT('已关闭'))
    if (botId) return h('div', { className: 'kode-integration-row kode-bot-memory-row' },
      h('span', { className: 'kode-bot-row-copy' },
        h('strong', null, title),
        h('span', { className: 'kode-config-note' }, kodeT('控制该伙伴是否按全局规则自动提议记忆。')),
        summary && h('span', { className: 'kode-config-note' }, kodeT('全局自动总结 · {status}', { status: summary })),
        error && h('span', { role: 'alert', className: 'kode-config-note' }, error)),
      h(BotSegmentedChoice, {
        label: title, options: BOT_MEMORY_MODES, disabled: inactive || !config,
        value: Array.isArray(override) ? override.length > 0 : override ?? null,
        onChange: value => {
          const bot_overrides = { ...config.bot_overrides }
          if (value === null) delete bot_overrides[botId]
          else bot_overrides[botId] = value
          void save({ bot_overrides })
        },
      }))
    const choices = (label, field, values, unit = '') => h('div', { className: 'kode-segmented kode-digest-choices', role: 'group', 'aria-label': label },
      ...[...new Set([...values, config[field]])].sort((a, b) => a - b).map(value =>
        h('button', { key: value, type: 'button', disabled: optionsInactive, 'aria-pressed': config[field] === value,
          onClick: () => save({ [field]: value }) }, value + unit)))
    const formatLocaleName = tag => {
      if (typeof tag !== 'string' || !tag.trim()) return ''
      try {
        const label = new Intl.DisplayNames([tag], { type: 'language' }).of(tag)
        return typeof label === 'string' && label.trim() ? label : ''
      } catch {
        return ''
      }
    }
    const localPendingLocale = host === 'local'
      ? (!syncSnapshot?.unsupported && syncSnapshot?.desired && syncSnapshot.desired !== syncSnapshot.synced
          ? syncSnapshot.desired
          : (tracker.switchedLocale || ''))
      : ''
    const localSyncedAhead = host === 'local'
      && Boolean(syncSnapshot?.desired && syncSnapshot.synced === syncSnapshot.desired && syncSnapshot.kode_locale && config?.kode_locale !== syncSnapshot.kode_locale)
    const resolvedKodeLocale = localPendingLocale
      || (localSyncedAhead ? syncSnapshot.kode_locale : config?.kode_locale)
    const resolvedEffectiveLocale = config?.content_language
      || localPendingLocale
      || (localSyncedAhead ? (syncSnapshot.effective_content_locale || syncSnapshot.kode_locale) : config?.effective_content_locale)
    const followCandidates = config?.content_language
      ? [resolvedKodeLocale, activeLocale]
      : [resolvedEffectiveLocale, resolvedKodeLocale, activeLocale]
    const followLanguageName = followCandidates.map(formatLocaleName).find(Boolean) || ''
    const followOptionLabel = followLanguageName
      ? kodeT('跟随 Kode 语言（当前：{language}）', { language: followLanguageName })
      : kodeT('跟随 Kode 语言')
    const idleLabel = kodeT('对话空闲自动总结')
    const limitLabel = kodeT('滚动 24 小时配额')
    const triggerLabel = kodeT('触发时机')
    // One status line belongs to the switch, while the groups below own the knobs: a long
    // sentence in the pill (or a bare select next to it) is what made this block hard to read.
    const content = [
      h('div', { key: 'head', className: 'kode-digest-head' },
        h('span', { className: 'kode-digest-head-copy' },
          h('strong', null, title),
          summary && h('span', { className: 'kode-digest-head-status', 'data-enabled': config.enabled }, summary)),
        config ? h(FastSwitch, { label: title, checked: config.enabled, disabled: inactive, onChange: enabled => save({ enabled }) })
          : h('span', { className: 'kode-skeleton-control', 'data-control': 'switch', 'aria-hidden': true })),
      h('p', { key: 'description', className: 'kode-config-note kode-digest-description' }, kodeT('支持全部 Agent 后端。父会话在子会话汇报，或空闲、压缩、关闭时提炼可复用经验，送入待审批队列；低信号内容自动跳过。')),
      error && h('p', { key: 'error', role: 'alert' }, error),
      config ? h(React.Fragment, { key: 'settings' },
        h('section', { className: 'kode-digest-group', 'aria-label': triggerLabel },
          h('h4', null, triggerLabel),
          h('div', { className: 'kode-digest-row' },
            h('div', { className: 'kode-digest-row-copy' }, h('span', null, childLabel),
              h('p', { className: 'kode-config-note' }, kodeT('收到子会话完成、受阻或任务板汇报后，读取其排障轨迹提炼经验并在会话内提示'))),
            h(FastSwitch, { label: childLabel, checked: childEnabled, disabled: optionsInactive, onChange: on_child_report => save({ on_child_report }) })),
          h('div', { className: 'kode-digest-row' },
            h('span', { className: 'kode-digest-row-copy' }, idleLabel), choices(idleLabel, 'idle_minutes', [5, 10, 15, 30], 'm'))),
        h('section', { className: 'kode-digest-group', 'aria-label': limitLabel },
          h('h4', null, limitLabel),
          h('div', { className: 'kode-digest-row' }, h('span', { className: 'kode-digest-row-copy' }, kodeT('每日提议上限')),
            h('select', { className: 'kode-digest-select', 'aria-label': limitLabel, value: config.max_daily_proposals, disabled: optionsInactive,
              onChange: event => save({ max_daily_proposals: Number(event.target.value) }) },
            ...Array.from({ length: 50 }, (_, index) => h('option', { key: index + 1, value: index + 1 }, index + 1)))),
          h('p', { className: 'kode-config-note' }, kodeT('审批通过会释放配额，拒绝冷却单独计算。'))))
        : h('div', { key: 'loading', className: 'kode-digest-loading', 'aria-busy': true },
          h(SkeletonBar, { width: '70%' }), h(SkeletonBar, { width: '45%' })),
      config && h('label', { key: 'language', className: 'kode-digest-row kode-digest-language' },
        h('span', { className: 'kode-digest-row-copy' }, kodeT('记忆内容语言')),
        h('select', { className: 'kode-digest-select', value: config.content_language ?? '', disabled: inactive,
          onChange: event => save({ content_language: event.target.value || null }) },
        h('option', { value: '' }, followOptionLabel),
        ...[...new Set(['en', 'zh-CN', 'ja', 'es', 'fr', 'de', 'ru', 'pt-BR', ...(config.content_language ? [config.content_language] : [])])]
          .map(locale => h('option', { key: locale, value: locale }, formatLocaleName(locale) || locale)))),
    ]
    if (variant === 'inline') return h(React.Fragment, null,
      h('div', { className: 'kode-digest-inline', 'data-inactive': memoryDisabled || undefined }, ...content),
      memoryDisabled && h('p', { className: 'kode-config-note kode-digest-disabled-note' }, kodeT('开启共享记忆后生效')))
    return h('div', { className: 'kode-digest-anchor', ref: anchor },
      h('button', { type: 'button', className: 'kode-digest-trigger', ref: trigger, 'aria-expanded': open,
        'aria-controls': 'kode-digest-popover', onClick: () => setOpen(value => !value) },
        h('span', { className: 'kode-digest-dot', 'data-enabled': config?.enabled, 'aria-hidden': true }),
        kodeT('自动总结'), summary && h('span', { className: 'kode-digest-trigger-summary' }, summary),
        h(IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true })),
      open && h('div', { id: 'kode-digest-popover', className: 'kode-scope-popover kode-digest-popover', role: 'region', 'aria-label': title }, ...content))
  }
  // Module-level wrappers preserve method `this` on DSH's class-based LocaleRuntime
  // and keep stable identities across renders so useSyncExternalStore does not churn.
  const subscribeKodeLocaleRuntime = fn =>
    typeof kodeLocaleRuntime !== 'undefined' && typeof kodeLocaleRuntime?.subscribe === 'function'
      ? kodeLocaleRuntime.subscribe(fn)
      : () => {}
  const getKodeLocaleRuntimeSnapshot = () =>
    typeof kodeLocaleRuntime === 'undefined'
      ? 0
      : (kodeLocaleRuntime?.getSnapshot?.()?.revision ?? kodeLocaleRuntime?.getSnapshot?.()?.active ?? 0)
  const subscribeKodeLocaleSync = fn =>
    typeof kodeLocaleSyncStore !== 'undefined' && typeof kodeLocaleSyncStore?.subscribe === 'function'
      ? kodeLocaleSyncStore.subscribe(fn)
      : () => {}
  const getKodeLocaleSyncSnapshot = () =>
    typeof kodeLocaleSyncStore !== 'undefined' && typeof kodeLocaleSyncStore?.getSnapshot === 'function'
      ? kodeLocaleSyncStore.getSnapshot()
      : null

  function KodeMemoryPage({ slots, openSession }) {
    const { data: hostsData, loaded: hostsLoaded } = useProjectHosts()
    const initialTarget = useRef(undefined)
    if (initialTarget.current === undefined) initialTarget.current = consumeMemoryPageTarget()
    const initialHost = initialTarget.current?.host ?? transport?.current ?? 'local'
    const initialTab = initialTarget.current?.tab ?? (initialTarget.current?.scope ? 'facts' : 'pending')
    const initialScope = initialTarget.current?.scope ?? ''
    const [host, setHost] = useState(initialHost)
    const localSummary = useMemorySummary()
    // Remote and facts reads carry the host they answer for: switching hosts shows a placeholder,
    // never the previous host's rows, while a refresh of the same host keeps its rows in place.
    const [remote, setRemote] = useState({ host: null, value: null }), hostRef = useRef(host)
    hostRef.current = host
    const remoteData = remote.host === host ? remote.value : null
    const setRemoteData = (value, targetHost) => { if (targetHost === hostRef.current) setRemote({ host: targetHost, value }) }
    const [remoteError, setRemoteError] = useState('')
    const [remoteRecovery, setRemoteRecovery] = useState(false)
    const [tab, setTab] = useState(initialTab)
    // `id` names the entry a verify or deprecate just settled, so the audit view can fade it out.
    const [auditRefresh, setAuditRefresh] = useState({ n: 0, id: '' })
    const [gitRefresh, setGitRefresh] = useState(0)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState('')
    const [actionError, setActionError] = useState('')
    const [selectedIds, setSelectedIds] = useState(() => new Set())
    const [editingId, setEditingId] = useState(null)
    const [editDraft, setEditDraft] = useState({ title: '', scope: '', body: '', tags: '', confidence: '0.8' })
    const [reasonTarget, setReasonTarget] = useState(null) // { id, kind: 'reject'|'blacklist'|'deprecate'|'batch_reject', reason }
    const [facts, setFacts] = useState({ host: null, value: null })
    const factsData = facts.host === host ? facts.value : null
    const [factsQuery, setFactsQuery] = useState('')
    const [factsScope, setFactsScope] = useState(initialScope)
    const factsScopeRef = useRef(factsScope)
    factsScopeRef.current = factsScope
    const [factsLoading, setFactsLoading] = useState(false)
    const [factsError, setFactsError] = useState('')
    const [display, setDisplay] = useState(memoryInitialDisplay)
    const [selectedFact, setSelectedFact] = useState(null)
    const [listCount, setListCount] = useState(60)
    const factsRequest = useRef(0), tabChosen = useRef(Boolean(initialTarget.current?.tab || initialTarget.current?.scope))
    const camera = useRef(memorySphereCamera()), listTarget = useRef(null)
    const model = useMemo(() => memoryGraphModel(factsData?.facts, factsData?.edges), [factsData])
    const chooseFact = id => {
      setSelectedFact(id)
      setReasonTarget(null)
    }
    const switchDisplay = (next, id = selectedFact) => {
      if (next === display) return
      chooseFact(id)
      setDisplay(next)
      try { localStorage.setItem(MEMORY_DISPLAY_KEY, next) } catch {}
      if (next === 'list') setListCount(Math.max(60, (model.byId.get(id)?.index ?? 0) + 1))
    }
    useEffect(() => {
      if (display === 'list' && selectedFact) listTarget.current?.scrollIntoView({ block: 'nearest' })
    }, [display, selectedFact])
    const chooseTab = next => { tabChosen.current = true; setTab(next) }
    const switchHost = next => {
      factsRequest.current++
      setHost(next); setFactsQuery(''); setFactsScope(''); chooseFact(null)
      setFactsError(''); setFactsLoading(false); setFacts({ host: null, value: null })
      camera.current = memorySphereCamera()
    }

    const data = host === 'local' ? localSummary.data : remoteData
    const loadError = host === 'local' ? localSummary.error : remoteError
    const recoveryNeeded = host === 'local' ? localSummary.recoveryNeeded : remoteRecovery
    const pending = data?.pending ?? []
    const stats = data?.stats ?? { pending: pending.length, facts: 0, root: '' }
    const activeFacts = stats.active_facts ?? stats.facts ?? 0
    const maxEnergy = data?.max_energy ?? 15
    const energyAuthors = data?.energy_by_author ?? []
    const factsList = Array.isArray(factsData?.facts) ? factsData.facts : null
    const needsReviewCount = typeof stats.needs_review === 'number'
      ? stats.needs_review
      : (factsList ? factsList.filter(fact => fact.health?.needs_review).length : null)
    const totalRecallCount = factsList
      ? factsList.reduce((sum, fact) => sum + (typeof fact.recall_count === 'number' && Number.isFinite(fact.recall_count) ? fact.recall_count : 0), 0)
      : null

    // Open the library on a quiet queue. A refresh must never tear a reader
    // away from the current tab, even when new proposals arrive.
    useEffect(() => {
      if (!data || tabChosen.current) return
      tabChosen.current = true
      if (!pending.length && activeFacts > 0) setTab('facts')
    }, [host, data])

    const reloadPending = async (targetHost = host) => {
      setActionError('')
      try {
        if (targetHost === 'local') {
          await refreshMemory('local')
        } else {
          setRemoteError(''); setRemoteRecovery(false)
          const next = await memoryCall('', null, targetHost)
          setRemoteData(next, targetHost)
        }
      } catch (error) {
        if (targetHost !== 'local') {
          setRemoteError(memoryErrorText(error))
          setRemoteRecovery(error.code === 'KODE_SERVICE_UPDATE_REQUIRED')
        }
      }
    }
    const loadFacts = async (q = factsQuery, scope = factsScope, targetHost = host) => {
      if (targetHost !== hostRef.current) return
      const request = ++factsRequest.current
      setFactsLoading(true); setFactsError('')
      try {
        const qs = new URLSearchParams({ view: 'facts', limit: '1000', graph: '1' })
        if (q.trim()) qs.set('q', q.trim())
        if (scope.trim()) qs.set('scope', scope.trim())
        const value = await memoryCall(`?${qs.toString()}`, null, targetHost)
        if (request !== factsRequest.current || targetHost !== hostRef.current) return
        if (facts.q !== q.trim() || facts.scope !== scope) {
          setListCount(60)
          camera.current = memorySphereCamera()
        }
        setSelectedFact(id => value.facts?.some(fact => fact.id === id) ? id : null)
        setFacts({ host: targetHost, value, q: q.trim(), scope })
      } catch (error) {
        if (request === factsRequest.current) setFactsError(memoryErrorText(error))
      } finally {
        if (request === factsRequest.current) setFactsLoading(false)
      }
    }
    // Read the latest filters if they changed while Git was running.
    const refreshAfterGit = useRef(null)
    refreshAfterGit.current = async targetHost => {
      if (targetHost !== hostRef.current) return
      if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id: '' }))
      await Promise.all([reloadPending(targetHost), loadFacts(factsQuery, factsScope, targetHost)])
    }
    useEffect(() => {
      setSelectedIds(new Set()); setEditingId(null); setReasonTarget(null); setNotice(''); setActionError('')
      void reloadPending(host)
    }, [host])
    useEffect(() => {
      const applyTarget = () => {
        const target = consumeMemoryPageTarget()
        if (!target) return
        const nextHost = target.host ?? hostRef.current
        if (target.host && target.host !== hostRef.current) {
          hostRef.current = target.host
          setHost(target.host)
        }
        const nextScope = typeof target.scope === 'string' ? target.scope : factsScopeRef.current
        if (typeof target.scope === 'string') {
          factsScopeRef.current = nextScope
          setFactsScope(nextScope)
          setFactsQuery('')
        }
        const nextTab = target.tab ?? (target.scope ? 'facts' : undefined)
        if (nextTab) {
          tabChosen.current = true
          setTab(nextTab)
        }
        if (nextTab === 'facts' || (typeof target.scope === 'string' && (!nextTab || nextTab === 'facts'))) {
          void loadFacts('', nextScope, nextHost)
        }
      }
      applyTarget()
      if (typeof window === 'undefined') return
      window.addEventListener?.('kode-memory-target', applyTarget)
      return () => window.removeEventListener?.('kode-memory-target', applyTarget)
    }, [])
    useEffect(() => {
      if (tab === 'facts') void loadFacts(factsQuery, factsScopeRef.current, host)
      return () => { factsRequest.current++ }
    }, [host, tab])

    const reviewOne = async (item, verdict, label) => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        const res = await memoryCall('', { action: 'review', id: item.id, verdict }, host)
        setEditingId(null); setReasonTarget(null)
        setSelectedIds(prev => { const next = new Set(prev); next.delete(item.id); return next })
        const energyText = typeof res.author_energy === 'number' ? kodeT('，能量余额 {energy} / {max}', { energy: res.author_energy.toFixed(1), max: (res.max_energy ?? maxEnergy).toFixed(0) }) : ''
        setNotice(`${label}${energyText}`)
        await reloadPending(host)
        if (tab === 'facts') await loadFacts(factsQuery, factsScope, host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const batchReview = async (kind, reason = '') => {
      const items = pending.filter(item => selectedIds.has(item.id))
      if (!items.length) return
      setBusy(true); setActionError(''); setNotice('')
      let okCount = 0
      try {
        for (const item of items) {
          const verdict = kind === 'approve' ? { kind: 'approve' } : { kind: 'reject', reason: reason || '批量拒绝' }
          await memoryCall('', { action: 'review', id: item.id, verdict }, host)
          okCount++
        }
        setSelectedIds(new Set()); setReasonTarget(null)
        setNotice(kind === 'approve' ? kodeT('已批量批准 {n} 条提议', { n: okCount }) : kodeT('已批量拒绝 {n} 条提议', { n: okCount }))
        await reloadPending(host)
      } catch (error) {
        setActionError(kodeT('已完成 {done}/{total} 条：{error}', { done: okCount, total: items.length, error: memoryErrorText(error) }))
        await reloadPending(host)
      } finally {
        setBusy(false)
      }
    }
    const verifyFact = async id => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        await memoryCall('', { action: 'verify', id }, host)
        if (hostRef.current !== host) return
        setNotice(kodeT('已确认记忆仍有效'))
        if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id }))
        else await loadFacts(factsQuery, factsScope, host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const deprecateFact = async (id, reason) => {
      setBusy(true); setActionError(''); setNotice('')
      try {
        await memoryCall('', { action: 'deprecate', id, reason: reason || '由人工废弃' }, host)
        setReasonTarget(null)
        setNotice('已废弃该条记忆')
        if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id }))
        else await loadFacts(factsQuery, factsScope, host)
        await reloadPending(host)
      } catch (error) {
        setActionError(memoryErrorText(error))
      } finally {
        setBusy(false)
      }
    }
    const startEdit = item => {
      setReasonTarget(null)
      setEditingId(item.id)
      setEditDraft({
        title: item.title ?? '',
        scope: item.scope ?? 'shared',
        body: item.body ?? '',
        tags: Array.isArray(item.tags) ? item.tags.join(', ') : '',
        confidence: String(item.confidence ?? 0.8),
      })
    }
    const toggleSelect = id => setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
    // The parts of one stored entry, shared by the list, the graph inspector and the audit panes.
    // `emphasized` raises the review action to primary; `body` swaps in a compared (diffed) body.
    const factParts = (fact, { inspector = false, emphasized = false, body, differ, clamp = false } = {}) => {
      const depTarget = reasonTarget?.id === fact.id && reasonTarget?.kind === 'deprecate' ? reasonTarget : null
      const healthStatus = !fact.health ? null
        : fact.health.expired ? { state: 'flagged', label: kodeT('已到期') }
        : fact.health.needs_review ? { state: 'needs_review', label: kodeT('待复核') }
        : fact.health.invalid_count > 0 ? { state: 'flagged', label: kodeT('存疑 {n}', { n: fact.health.invalid_count }) }
        : { state: 'used', label: kodeT('已验证') }
      const authorName = memorySubjectLabel(fact.subject, fact.author)
      const due = emphasized || !!fact.health?.needs_review
      const hasRecall = typeof fact.recall_count === 'number' && Number.isFinite(fact.recall_count)
      return [
        h('div', { key: 'head', className: 'kode-memory-card-head' },
          h(MemorySubject, { subject: fact.subject?.type === 'bot' ? fact.subject : fact.scope_subject, scope: fact.scope, host, badge: true }),
          fact.kind && h('span', { className: 'kode-agent-tag kode-memory-kind-pill', 'data-kind': fact.kind }, MEMORY_KIND_LABELS[fact.kind] ?? fact.kind),
          healthStatus && h('span', { className: 'kode-agent-tag kode-memory-health-pill', 'data-health': healthStatus.state }, healthStatus.label),
          h('span', { className: 'kode-memory-author-meta' }, authorName),
          h('span', { className: 'kode-memory-meta' },
            hasRecall ? kodeT('命中 {n} 次', { n: fact.recall_count }) : '',
            hasRecall && fact.created ? ' · ' : '',
            fact.created ? formatMemoryTime(fact.created) : ''),
          h(MemoryIdChip, { id: fact.id })),
        (fact.title || model.byId.get(fact.id)?.label || memoryLead(fact.body || fact.snippet)) &&
          h('strong', { key: 'title', className: 'kode-memory-title' }, h(MemoryText, { value: shortMemoryTitle(fact.title || model.byId.get(fact.id)?.label || memoryLead(fact.body || fact.snippet)) })),
        h(MemoryBody, { key: 'body', text: fact.body || fact.snippet || '', nodes: body, clamp }),
        h(MemorySources, { key: 'sources', item: fact, host, openSession, differ }),
        fact.health && h('div', { key: 'health', className: 'kode-memory-meta kode-memory-health-detail' },
          fact.health.needs_review && h('strong', null, fact.health.expired ? kodeT('已到期，复核前暂停使用') : kodeT('待复核'), ' · '),
          kodeT('已采用 {used} 次 · 存疑 {flagged} 次', { used: fact.health.useful_count, flagged: fact.health.invalid_count }),
          fact.health.last_verified_at && ' · ' + kodeT('最近复核') + ' ' + formatMemoryTime(fact.health.last_verified_at),
          fact.health.last_used_at && ' · ' + kodeT('最近采用') + ' ' + formatMemoryTime(fact.health.last_used_at)),
        h('div', { key: 'footer', className: 'kode-memory-card-footer' },
          Array.isArray(fact.tags) && fact.tags.length > 0 && h('div', { className: 'kode-memory-tags' },
            ...fact.tags.map(tag => h('span', { key: tag, className: 'kode-agent-tag kode-memory-tag' }, `#${tag}`))),
          !depTarget && h('div', { className: 'kode-memory-actions' },
            !inspector && h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => switchDisplay('graph', fact.id) },
              memoryGraphIcon('graph', 14), '在星图中定位'),
            fact.health && h(Button, { type: 'button', variant: due ? 'primary' : 'outline', size: 'sm', disabled: busy, onClick: () => void verifyFact(fact.id) }, kodeT('确认仍有效')),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-delete', disabled: busy, onClick: () => setReasonTarget({ id: fact.id, kind: 'deprecate', reason: '' }) }, '废弃'))),
        depTarget && h('form', {
          className: 'kode-memory-reason-form',
          key: 'reason',
          onSubmit: event => { event.preventDefault(); void deprecateFact(fact.id, depTarget.reason.trim()) },
        },
          h('label', { className: 'kode-field' },
            h('span', null, '废弃原因（软删除，不再参与检索）'),
            h('input', { type: 'text', autoFocus: true, value: depTarget.reason, placeholder: '例如：已过时或被新规则替代', onChange: e => setReasonTarget({ ...depTarget, reason: e.target.value }) })),
          h('div', { className: 'kode-settings-footer' },
            h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
            h(Button, { type: 'submit', variant: 'primary', disabled: busy }, '确认废弃'))),
      ]
    }
    const renderFact = (fact, inspector) => h(inspector ? 'article' : 'li', { key: fact.id, className: 'kode-agent-row kode-memory-card',
        ref: !inspector && selectedFact === fact.id ? listTarget : undefined,
        'data-selected': !inspector && selectedFact === fact.id || undefined },
      ...factParts(fact, { inspector }))
    const allSelected = pending.length > 0 && pending.every(item => selectedIds.has(item.id))
    const hostOptions = (hostsData?.hosts ?? [{ id: 'local', name: '此计算机' }]).map(row => ({ value: row.id, label: row.name }))
    const showHostPicker = hostsLoaded ? hostOptions.length > 1 : memoryHostPickerHint()
    useEffect(() => { if (hostsLoaded) rememberMemoryHostPicker(hostOptions.length > 1) }, [hostsLoaded, hostOptions.length])

    return h('div', { className: 'kode-settings-page kode-agent-settings kode-memory-page' },
      h('header', { className: 'kode-settings-brand' },
        h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, h(MemoryNavIcon, { size: 20 })),
        h('div', { className: 'kode-settings-brand-meta' },
          h('h2', null, '共享记忆'),
          h('p', { className: 'kode-memory-subtitle' }, '跨伙伴提炼工程经验与避坑准则，审批后自动纳入跨会话检索与图谱关联')),
        h('div', { className: 'kode-memory-brand-controls' },
          showHostPicker && h('div', { className: 'kode-memory-host-picker' },
            // Until the host list arrives, hold the picker's slot (when it was shown last time) with the current host, inert.
            h(SelectField, { label: '主机', showLabel: false, value: host, options: hostsLoaded ? hostOptions : [{ value: host, label: host === 'local' ? '此计算机' : host }], disabled: !hostsLoaded || busy, onChange: switchHost })),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => { setGitRefresh(v => v + 1); if (tab === 'audit') setAuditRefresh(value => ({ n: value.n + 1, id: '' })); void reloadPending(host); if (tab === 'facts') void loadFacts(factsQuery, factsScope, host) } },
            h(IconRefreshOutlineRegular, { size: 14 }), '刷新'))),
      h('div', { className: 'kode-settings-layout' },
        h('div', { className: 'kode-memory-toolbar' },
          h('nav', { className: 'kode-settings-nav', 'aria-label': '共享记忆视图' },
            h('button', { type: 'button', id: 'kode-memory-tab-pending', 'aria-current': tab === 'pending' ? 'page' : undefined, 'aria-controls': 'kode-memory-pending', onClick: () => chooseTab('pending') },
              // Counts are unknown until this host answers; never show a false 0.
              data ? kodeT('待审批 ({n})', { n: stats.pending ?? pending.length }) : '待审批 (—)'),
            h('button', { type: 'button', id: 'kode-memory-tab-facts', 'aria-current': tab === 'facts' ? 'page' : undefined, 'aria-controls': 'kode-memory-facts', onClick: () => chooseTab('facts') },
              data ? kodeT('已入库 ({n})', { n: activeFacts }) : '已入库 (—)'),
            h('button', { type: 'button', id: 'kode-memory-tab-audit', 'aria-current': tab === 'audit' ? 'page' : undefined, 'aria-controls': 'kode-memory-audit', onClick: () => chooseTab('audit') }, '整理与审计')),
          h('div', { className: 'kode-memory-header-actions' },
            h(DigestSettings, { key: host, host, variant: 'popover' }),
            tab === 'pending' && pending.length > 1 && h(Button, {
              type: 'button', variant: 'outline', size: 'sm', className: 'kode-memory-select-all',
              onClick: () => setSelectedIds(allSelected ? new Set() : new Set(pending.map(p => p.id))),
            }, allSelected ? '取消全选' : kodeT('全选 ({n})', { n: pending.length })),
            tab === 'facts' && h(MemoryDisplaySwitch, { value: display, change: switchDisplay }))),
        typeof MemoryGit === 'function' && h(MemoryGit, { key: host, host, refresh: gitRefresh, onSynced: () => refreshAfterGit.current(host) }),
        h('section', { id: `kode-memory-${tab}`, className: 'kode-settings-section', tabIndex: -1, 'aria-label': tab === 'pending' ? '待审批记忆' : tab === 'audit' ? '整理与审计' : '已入库记忆' },
          h('div', { className: 'kode-memory-telemetry' },
            h('div', { className: 'kode-memory-kpi-cluster' },
              h('span', { className: 'kode-memory-kpi' }, kodeT('已入库'), ' ', h('strong', null, data ? String(activeFacts) : '—')),
              needsReviewCount != null && h('span', { className: 'kode-memory-kpi', 'data-warn': needsReviewCount > 0 ? 'true' : undefined }, kodeT('待复核'), ' ', h('strong', null, String(needsReviewCount))),
              tab === 'pending' && needsReviewCount == null && h('span', { className: 'kode-memory-kpi', 'data-warn': (stats.pending ?? pending.length) > 0 ? 'true' : undefined }, kodeT('待审批'), ' ', h('strong', null, data ? String(stats.pending ?? pending.length) : '—')),
              tab === 'facts' && totalRecallCount != null && h('span', { className: 'kode-memory-kpi' }, kodeT('累计命中'), ' ', h('strong', null, String(totalRecallCount)))),
            h('span', { className: 'kode-memory-telemetry-divider', 'aria-hidden': true }),
            h('div', { className: 'kode-memory-energy-strip', 'aria-label': '作者能量状态' },
              h('span', { className: 'kode-memory-energy-cap', title: kodeT('批准后全额返还，6 小时恢复至上限') },
                kodeT('能量上限 {max}', { max: String(maxEnergy) })),
              ...energyAuthors.map(row => {
                const maxVal = row.max || maxEnergy || 15
                const ratio = Math.max(0, Math.min(1, (row.energy ?? 0) / maxVal))
                return h('span', { key: row.author, className: 'kode-memory-energy-pill', 'data-low': ratio < 0.35 ? 'true' : undefined, title: `${memorySubjectLabel(row.subject, row.author)}: ${(row.energy ?? 0).toFixed(1)} / ${maxVal.toFixed(0)}` },
                  h(MemorySubject, { subject: row.subject, scope: row.author, host }),
                  h('span', { className: 'kode-memory-energy-bar', role: 'progressbar', 'aria-label': memorySubjectLabel(row.subject, row.author), 'aria-valuemax': maxVal, 'aria-valuenow': row.energy ?? 0 }, h('span', { style: { width: `${Math.round(ratio * 100)}%` } })),
                  h('span', { className: 'kode-memory-energy-val' }, `${(row.energy ?? 0).toFixed(1)}/${maxVal.toFixed(0)}`))
              }))),

          notice && h('p', { role: 'status', className: 'kode-saved kode-memory-notice' }, notice),
          h(Failure, { text: actionError || loadError }),
          recoveryNeeded && slots && h(ServiceRecoveryLink, { host, slots }),

          tab === 'pending' && h('div', { className: 'kode-memory-content' },
        reasonTarget?.kind === 'batch_reject' && h('form', {
          className: 'kode-agent-row kode-memory-reason-form kode-memory-batch-reason',
          onSubmit: event => { event.preventDefault(); void batchReview('reject', reasonTarget.reason.trim()) },
        },
          h('label', { className: 'kode-field' },
            h('span', null, kodeT('批量拒绝 {n} 条提议的理由（可选）', { n: selectedIds.size })),
            h('input', { type: 'text', autoFocus: true, value: reasonTarget.reason, placeholder: '例如：内容过时或过于具体', onChange: e => setReasonTarget({ ...reasonTarget, reason: e.target.value }) })),
          h('div', { className: 'kode-settings-footer' },
            h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
            h(Button, { type: 'submit', variant: 'primary', disabled: busy }, '确认批量拒绝'))),

        !data && !loadError && h(MemoryCardsPlaceholder, { label: '正在读取待审批记忆', actions: ['批准', '编辑后批准', '拒绝', '拉黑'], metaWidth: '8em' }),
        data && !pending.length && !loadError && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, '暂无待审批的记忆提议')),

        pending.length > 0 && h('div', { className: 'kode-memory-list-frame' },
          h('ul', { className: 'kode-agent-rows kode-memory-grid' },
            ...memorySections(pending, item => {
              const isEditing = editingId === item.id
              const itemReason = reasonTarget?.id === item.id ? reasonTarget : null
              const itemMax = item.max_energy ?? maxEnergy
              const isSelected = selectedIds.has(item.id)
              const authorName = memorySubjectLabel(item.subject, item.author)
              const energySummary = kodeT('{author} · 能量 {energy}/{max} · 置信度 {confidence}', {
                author: authorName,
                energy: (item.author_energy ?? itemMax).toFixed(1),
                max: itemMax.toFixed(0),
                confidence: (item.confidence ?? 0.8).toFixed(2),
              })
              return h('li', {
                key: item.id,
                className: 'kode-agent-row kode-memory-card',
                'data-kind': item.kind || undefined,
                'data-selected': isSelected ? 'true' : undefined,
                'data-editing': isEditing ? 'true' : undefined,
              },
                h('div', { className: 'kode-memory-card-head' },
                  pending.length > 1 && h('input', { type: 'checkbox', 'aria-label': kodeT('选择 {name}', { name: item.title || item.id }), checked: isSelected, onChange: () => toggleSelect(item.id) }),
                  h(MemorySubject, { subject: item.subject?.type === 'bot' ? item.subject : item.scope_subject, scope: item.scope, host, badge: true }),
                  item.kind && h('span', { className: 'kode-agent-tag kode-memory-kind-pill', 'data-kind': item.kind }, MEMORY_KIND_LABELS[item.kind] ?? item.kind),
                  h('span', { className: 'kode-memory-author-meta', title: energySummary },
                    authorName, ' · ', kodeT('置信度 {confidence}', { confidence: (item.confidence ?? 0.8).toFixed(2) })),
                  item.created && h('span', { className: 'kode-memory-meta' }, formatMemoryTime(item.created))),
                h('strong', { className: 'kode-memory-title' }, h(MemoryText, { value: shortMemoryTitle(item.title || item.id) || item.id })),
                item.supersedes && h('p', { className: 'kode-config-note kode-memory-supersedes' }, kodeT('将替代旧记忆：{name}', { name: item.supersedes })),
                !isEditing && (item.superseded_body
                  ? h('div', { className: 'kode-memory-diff-pair' },
                      h('div', { className: 'kode-memory-diff-box is-old' },
                        h('span', { className: 'kode-memory-diff-label' }, '旧记忆将被替代'),
                        h('pre', { className: 'kode-memory-body kode-memory-diff-body' }, item.superseded_body)),
                      h('div', { className: 'kode-memory-diff-box is-new' },
                        h('span', { className: 'kode-memory-diff-label' }, '拟替换为新规则'),
                        h('pre', { className: 'kode-memory-body kode-memory-diff-body' }, item.body)))
                  : h(MemoryBody, { text: item.body, clamp: true })),
                !isEditing && item.rationale && h('p', { className: 'kode-memory-rationale' }, h('strong', null, '理由：'), item.rationale),
                h(MemorySources, { item, host, openSession }),
                !isEditing && h('div', { className: 'kode-memory-card-footer' },
                  Array.isArray(item.tags) && item.tags.length > 0 && h('div', { className: 'kode-memory-tags' },
                    ...item.tags.map(tag => h('span', { key: tag, className: 'kode-agent-tag kode-memory-tag' }, `#${tag}`))),
                  !itemReason && h('div', { className: 'kode-memory-actions' },
                    h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy, onClick: () => void reviewOne(item, { kind: 'approve' }, '已批准并入库') },
                      h(IconCheckOutlineRegular, { size: 13 }), '批准'),
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => startEdit(item) }, '编辑后批准'),
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => setReasonTarget({ id: item.id, kind: 'reject', reason: '' }) }, '拒绝'),
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-delete', disabled: busy, onClick: () => setReasonTarget({ id: item.id, kind: 'blacklist', reason: '' }) }, '拉黑'))),

                !isEditing && itemReason && h('form', {
                  className: 'kode-memory-reason-form',
                  onSubmit: event => {
                    event.preventDefault()
                    const kind = itemReason.kind === 'blacklist' ? 'blacklist' : 'reject'
                    const defaultReason = kind === 'blacklist' ? '垃圾或无效记忆' : '不需要入库'
                    void reviewOne(item, { kind, reason: itemReason.reason.trim() || defaultReason }, kind === 'blacklist' ? '已拉黑并归档' : '已拒绝并归档')
                  },
                },
                  h('label', { className: 'kode-field' },
                    h('span', null, itemReason.kind === 'blacklist' ? '拉黑原因（将额外扣除 2.0 能量）' : '拒绝原因（将额外扣除 0.5 能量）'),
                    h('input', { type: 'text', autoFocus: true, value: itemReason.reason, placeholder: '可选，记录归档原因', onChange: e => setReasonTarget({ ...itemReason, reason: e.target.value }) })),
                  h('div', { className: 'kode-settings-footer' },
                    h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setReasonTarget(null) }, '取消'),
                    h(Button, { type: 'submit', variant: 'primary', disabled: busy }, itemReason.kind === 'blacklist' ? '确认拉黑' : '确认拒绝'))),

                isEditing && h(React.Fragment, null,
                  item.superseded_body && h('div', { className: 'kode-memory-diff-box is-old' },
                    h('span', { className: 'kode-memory-diff-label' }, '旧记忆将被替代'),
                    h('pre', { className: 'kode-memory-body kode-memory-diff-body' }, item.superseded_body)),
                  h('form', {
                    className: 'kode-agent-editor kode-memory-editor',
                    onSubmit: event => {
                      event.preventDefault()
                      const tags = editDraft.tags.split(',').map(s => s.trim()).filter(Boolean)
                      const parsedConfidence = Number.parseFloat(editDraft.confidence)
                      const confidence = Number.isFinite(parsedConfidence) ? Math.max(0, Math.min(1, parsedConfidence)) : undefined
                      void reviewOne(item, {
                        kind: 'edit_then_approve',
                        title: editDraft.title.trim() || null,
                        scope: editDraft.scope.trim() || null,
                        body: editDraft.body,
                        tags,
                        confidence,
                      }, '已编辑并批准入库')
                    },
                  },
                    h('div', { className: 'kode-watch-grid' },
                      h('label', { className: 'kode-field' },
                        h('span', null, '标题'),
                        h('input', { type: 'text', value: editDraft.title, onChange: e => setEditDraft({ ...editDraft, title: e.target.value }) })),
                      h('label', { className: 'kode-field' },
                        h('span', null, '作用域（如 shared 或 project:name）'),
                        h('input', { type: 'text', required: true, value: editDraft.scope, onChange: e => setEditDraft({ ...editDraft, scope: e.target.value }) }))),
                    h('label', { className: 'kode-field' },
                      h('span', null, '记忆正文'),
                      h('textarea', { rows: 5, required: true, value: editDraft.body, onChange: e => setEditDraft({ ...editDraft, body: e.target.value }) })),
                    h('div', { className: 'kode-watch-grid' },
                      h('label', { className: 'kode-field' },
                        h('span', null, '标签（英文逗号分隔）'),
                        h('input', { type: 'text', value: editDraft.tags, placeholder: 'uart, deploy, gotcha', onChange: e => setEditDraft({ ...editDraft, tags: e.target.value }) })),
                      h('label', { className: 'kode-field' },
                        h('span', null, '置信度（0.0 ~ 1.0）'),
                        h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: editDraft.confidence, onChange: e => setEditDraft({ ...editDraft, confidence: e.target.value }) }))),
                    h('div', { className: 'kode-settings-footer' },
                      h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => setEditingId(null) }, '取消'),
                      h(Button, { type: 'submit', variant: 'primary', disabled: busy || !editDraft.body.trim() }, '保存并批准')))))
            }, host))),

        pending.length > 1 && selectedIds.size > 0 && h('div', {
          className: 'kode-memory-batch-bar is-floating',
          role: 'region',
          'aria-label': '批量审批',
        },
          h('label', { className: 'kode-memory-check' },
            h('input', { type: 'checkbox', checked: allSelected, onChange: () => setSelectedIds(allSelected ? new Set() : new Set(pending.map(p => p.id))) }),
            h('span', null, kodeT('已选中 {n} 条', { n: selectedIds.size }))),
          h('div', { className: 'kode-memory-batch-actions' },
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy, onClick: () => void batchReview('approve') }, kodeT('批量批准 ({n})', { n: selectedIds.size })),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', className: 'kode-delete', disabled: busy, onClick: () => setReasonTarget({ id: '__batch__', kind: 'batch_reject', reason: '' }) }, kodeT('批量拒绝 ({n})', { n: selectedIds.size })),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: () => setSelectedIds(new Set()) }, '取消')))),

      tab === 'audit' && h(MemoryAuditPanel, { key: host, host, hostLabel: hostOptions.find(option => option.value === host)?.label ?? host,
        refresh: auditRefresh.n, resolvedId: auditRefresh.id, busy, setBusy, reloadPending, factParts }),
      tab === 'facts' && h('div', { className: 'kode-memory-content' },
        h('form', {
          className: 'kode-memory-search-bar',
          onSubmit: event => { event.preventDefault(); void loadFacts(factsQuery, factsScope, host) },
        },
          h('div', { className: 'kode-memory-search-input-wrap' },
            h(IconSearchOutlineRegular, { size: 14, className: 'kode-memory-search-icon', 'aria-hidden': true }),
            h('input', { type: 'search', value: factsQuery, placeholder: '搜索已入库记忆（关键词、模块、规范…）', onChange: e => {
              setFactsQuery(e.target.value)
              if (!e.target.value) void loadFacts('', factsScope, host)
            } })),
          h('select', { 'aria-label': '按作用域筛选', value: factsScope, onChange: e => { setFactsScope(e.target.value); void loadFacts(factsQuery, e.target.value, host) } },
            h('option', { value: '' }, '全部作用域'),
            factsScope && !(factsData?.scopes ?? []).includes(factsScope) && h('option', { value: factsScope }, memorySubjectLabel(factsData?.scope_subjects?.[factsScope], factsScope)),
            ...[[scope => scope.startsWith('bot:'), kodeT('伙伴')],
              [scope => scope.startsWith('project:'), kodeT('项目')],
              [scope => !/^(bot|project):/.test(scope), kodeT('共享记忆')]].map(([belongs, label]) => {
              const scopes = (factsData?.scopes ?? []).filter(belongs)
              return scopes.length > 0 && h('optgroup', { key: label, label },
                ...scopes.map(scope => h('option', { key: scope, value: scope }, memorySubjectLabel(factsData.scope_subjects?.[scope], scope))))
            })),
          h(Button, { type: 'submit', variant: 'outline', disabled: factsLoading }, factsLoading ? '搜索中…' : '搜索')),

        h(Failure, { text: factsError }),
        !factsData && !factsError && h(MemoryCardsPlaceholder, { label: '正在读取已入库记忆', actions: ['废弃'], metaWidth: '8em', count: data && !factsQuery && !factsScope ? activeFacts : undefined }),
        factsData && !factsLoading && !(factsData.facts?.length) && h('div', { className: 'kode-agent-row kode-memory-empty' },
          h('strong', null, factsQuery.trim() || factsScope ? '没有匹配的记忆' : '暂无可显示的记忆'),
          !factsQuery.trim() && !factsScope && h('p', { className: 'kode-config-note' }, '提议获批后，记忆会显示在这里。Agent 只能搜索当前会话有权访问的记忆。')),

        model.nodes.length > 0 && (display === 'graph'
          ? h(MemoryGraph, { key:host, model, camera, selectedId:selectedFact, choose:chooseFact, renderFact,
              legacy: !Array.isArray(factsData.edges), truncated:factsData.truncated, showList:() => switchDisplay('list') })
          : h(React.Fragment, null,
              factsData.truncated && h('p', { className: 'kode-config-note' }, '仅显示部分记忆，可缩小搜索范围'),
              h('div', { className: 'kode-memory-list-frame' },
                h('ul', { className: 'kode-agent-rows kode-memory-grid' },
                  ...memorySections(factsData.facts.slice(0, listCount), fact => renderFact(fact, false), host))),
              model.nodes.length > listCount && h(Button, { type:'button', variant:'outline', onClick: () => setListCount(n => n+60) },
                '加载更多')))))))
  }
