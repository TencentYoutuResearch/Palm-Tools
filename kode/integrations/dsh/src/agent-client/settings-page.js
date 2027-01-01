  const NOTCH_QUOTA_CATALOG = [
    { key: 'codex', name: 'Codex', iconType: 'codex-transparent', monochrome: false, monogram: 'CX' },
    { key: 'claude', name: 'Claude', iconType: 'claude', monochrome: false, monogram: 'CL' },
    { key: 'antigravity', name: 'Antigravity', iconType: 'antigravity', monochrome: false, monogram: 'AG' },
    { key: 'cursor', name: 'Cursor', iconType: 'cursor-mono', monochrome: true, monogram: 'CU' },
    { key: 'copilot', name: 'Copilot', iconType: 'copilot-mono', monochrome: true, monogram: 'CP' },
    { key: 'tcodex', name: 'TCodex', iconType: 'codex-transparent', monochrome: false, monogram: 'TC' },
    { key: 'gemini', name: 'Gemini CLI', iconType: 'gemini', monochrome: false, monogram: 'GM' },
    { key: 'tclaude', name: 'TClaude', iconType: 'claude', monochrome: false, monogram: 'TL' },
    { key: 'kimi', name: 'Kimi CLI', iconType: 'kimi-mono', monochrome: true, monogram: 'KM' },
  ]
  const NOTCH_METRIC_OPTIONS = [
    { value: 'tokens', label: 'Token 用量' },
    { value: 'tokens_cost', label: 'Token + 预估费用 ($)' },
    { value: 'cost', label: '仅预估费用 ($)' },
    { value: 'none', label: '仅额度光环，隐藏数字' },
  ]
  function normalizeNotchCliKey(raw) {
    const key = String(raw ?? '').trim().toLowerCase()
    return key === 'agy' ? 'antigravity' : key
  }
  function notchCliVisible(key, snapshot) {
    if ((snapshot?.quotaMode ?? 'auto') !== 'custom') return true
    const canonical = normalizeNotchCliKey(key)
    if (snapshot?.autoIncludeNew !== false) {
      return !(snapshot?.excluded ?? []).some(id => normalizeNotchCliKey(id) === canonical)
    }
    return (snapshot?.included ?? []).some(id => normalizeNotchCliKey(id) === canonical)
  }
  function notchCliTogglePatch(snapshot, key, detectedKeys) {
    const canonical = normalizeNotchCliKey(key)
    const detected = [...new Set(detectedKeys.map(normalizeNotchCliKey).filter(Boolean))]
    const mode = snapshot?.quotaMode ?? 'auto'
    const autoIncludeNew = snapshot?.autoIncludeNew !== false
    if (mode === 'auto') {
      return {
        quotaMode: 'custom',
        autoIncludeNew: true,
        excluded: [canonical],
        included: detected.filter(id => id !== canonical),
      }
    }
    if (autoIncludeNew) {
      const excluded = new Set((snapshot?.excluded ?? []).map(normalizeNotchCliKey).filter(Boolean))
      if (excluded.has(canonical)) excluded.delete(canonical); else excluded.add(canonical)
      return {
        quotaMode: 'custom',
        autoIncludeNew: true,
        excluded: [...excluded],
        included: detected.filter(id => !excluded.has(id)),
      }
    }
    const included = new Set((snapshot?.included ?? []).map(normalizeNotchCliKey).filter(Boolean))
    if (included.has(canonical)) included.delete(canonical); else included.add(canonical)
    return {
      quotaMode: 'custom',
      autoIncludeNew: false,
      included: [...included],
      excluded: detected.filter(id => !included.has(id)),
    }
  }
  function notchCliAvatar(item, quotaData, size = 18, dotLevel = null) {
    const custom = quotaData?.avatars?.[item.key] ?? (item.key === 'antigravity' ? quotaData?.avatars?.agy : null)
    const isCustomGallery = Boolean(custom?.id && custom?.url)
    const builtinType = !isCustomGallery && item.iconType ? item.iconType : null
    const rawUrl = isCustomGallery
      ? custom.url
      : (builtinType ? `/api/kode/avatars/media?type=${encodeURIComponent(builtinType)}&state=idle` : (custom?.url ?? null))
    const url = rawUrl && (transport && !rawUrl.startsWith('data:') ? transport.path(rawUrl, 'local') : rawUrl)
    const isMask = Boolean(!isCustomGallery && item.monochrome && url)
    return h('span', {
      className: 'kode-notch-cli-avatar',
      'data-backend': item.key,
      'data-custom': isCustomGallery ? 'true' : undefined,
      style: { '--kode-notch-av-size': `${size}px` },
      'aria-hidden': true,
    },
    h('span', { className: 'kode-notch-cli-avatar-art' },
      isMask
        ? h('span', { className: 'kode-notch-cli-avatar-mask', style: { maskImage: `url("${url}")`, WebkitMaskImage: `url("${url}")` } })
        : url ? h('img', { src: url, alt: '' }) : h('span', { className: 'kode-notch-cli-monogram' }, item.monogram || item.name.slice(0, 2).toUpperCase())),
    dotLevel && h('i', { className: 'kode-notch-cli-dot', 'data-level': dotLevel }))
  }
  function NotchCliSelector({ snapshot, disabled, onChange }) {
    const [popoverOpen, setPopoverOpen] = useState(false)
    const [quotaData, setQuotaData] = useState(null)
    const anchorRef = React.useRef ? React.useRef(null) : { current: null }
    useEffect(() => {
      if (typeof fetchHost !== 'function') return
      const stop = new AbortController()
      void fetchHost('/api/kode/model-quota?force=0', { credentials: 'same-origin', cache: 'no-store', signal: stop.signal }, 'local')
        .then(res => (res?.ok ? res.json() : null))
        .then(data => { if (!stop.signal.aborted && data) setQuotaData(data) })
        .catch(() => {})
      return () => stop.abort()
    }, [])
    useEffect(() => {
      if (!popoverOpen) return
      const onPointerDown = event => { if (anchorRef.current && !anchorRef.current.contains(event.target)) setPopoverOpen(false) }
      const onKeyDown = event => { if (event.key === 'Escape') setPopoverOpen(false) }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown)
      }
    }, [popoverOpen])
    const localBackends = (quotaData?.backends ?? []).filter(row => !row.source || row.source === 'local')
    const accountByKey = new Map(localBackends.map(row => [normalizeNotchCliKey(row.backend), row]))
    const providers = [...NOTCH_QUOTA_CATALOG]
    for (const [key, account] of accountByKey) {
      if (!providers.some(item => item.key === key)) {
        providers.push({ key, name: account.backend || key, iconType: null, monogram: key.slice(0, 2).toUpperCase() })
      }
    }
    const providerRows = providers.map(item => {
      const account = accountByKey.get(item.key)
      const values = (account?.windows ?? []).map(w => w.remaining_percent).filter(Number.isFinite)
      const minRem = values.length ? Math.max(0, Math.min(100, Math.min(...values))) : null
      const probeState = !account ? 'absent' : account.status === 'unavailable' ? 'unavailable' : (values.length > 0 || account.plan) ? 'ready' : 'unauth'
      const dotLevel = probeState === 'absent'
        ? 'absent'
        : probeState === 'unavailable'
          ? 'warn'
          : probeState === 'unauth'
            ? 'muted'
            : minRem != null && minRem <= 15
              ? 'danger'
              : ((minRem != null && minRem <= 35) || account.status === 'stale' || account.status === 'rate_limited')
                ? 'warn'
                : 'ok'
      const tag = probeState === 'unavailable'
        ? { tone: 'warning', text: kodeT('暂不可用') }
        : probeState === 'ready'
          ? { tone: 'kind', text: account.plan || kodeT('已就绪') }
          : probeState === 'unauth'
            ? { tone: 'warning', text: kodeT('未登录') }
            : { tone: 'kind', text: kodeT('未检出') }
      return { ...item, account, probeState, dotLevel, tag }
    })
    const detectedRows = providerRows.filter(row => row.probeState !== 'absent')
    const detectedKeys = detectedRows.map(row => row.key)
    const visibleDetected = detectedRows.filter(row => notchCliVisible(row.key, snapshot))
    const isAuto = (snapshot.quotaMode ?? 'auto') !== 'custom'
    const autoIncludeNew = snapshot.autoIncludeNew !== false
    const triggerSummary = isAuto
      ? (detectedRows.length ? kodeT('自动 · 全部就绪 ({n})', { n: detectedRows.length }) : '自动 · 全部就绪')
      : visibleDetected.length === 0
        ? '已隐藏全部'
        : kodeT('自定义 · {shown} / {total} 项', { shown: visibleDetected.length, total: detectedRows.length || providerRows.length })
    const stackItems = (visibleDetected.length ? visibleDetected : detectedRows).slice(0, 4)
    return h('div', { ref: anchorRef, className: 'kode-notch-cli-anchor' },
      h('button', {
        type: 'button',
        className: 'kode-notch-cli-trigger',
        disabled,
        'aria-expanded': popoverOpen,
        'aria-haspopup': 'dialog',
        onClick: () => setPopoverOpen(value => !value),
      },
      h('span', { className: 'kode-notch-cli-trigger-main' },
        stackItems.length > 0 && h('span', { className: 'kode-notch-cli-stack', 'aria-hidden': true },
          ...stackItems.map(item => notchCliAvatar(item, quotaData, 17, null))),
        h('span', null, triggerSummary)),
      h(IconChevronDownOutlineRegular, { size: 14, 'aria-hidden': true })),
      popoverOpen && h('div', { className: 'kode-notch-cli-popover', role: 'dialog', 'aria-label': '选择刘海显示的 CLI' },
        h('div', { className: 'kode-notch-cli-modes', role: 'radiogroup', 'aria-label': '刘海 CLI 显示模式' },
          h('button', { type: 'button', role: 'radio', className: 'kode-notch-cli-radio', 'aria-checked': isAuto, onClick: () => onChange({ quotaMode: 'auto' }) },
            h('span', { className: 'kode-notch-cli-radio-dot', 'aria-hidden': true }),
            h('span', null,
              h('strong', null, '自动显示全部就绪 CLI'),
              h('span', { className: 'kode-config-note' }, '随本机安装与登录状态自动增减'))),
          h('button', { type: 'button', role: 'radio', className: 'kode-notch-cli-radio', 'aria-checked': !isAuto, onClick: () => onChange({ quotaMode: 'custom', autoIncludeNew }) },
            h('span', { className: 'kode-notch-cli-radio-dot', 'aria-hidden': true }),
            h('span', null,
              h('strong', null, '自定义显示的 CLI'),
              h('span', { className: 'kode-config-note' }, '手动隐藏不想在刘海常驻的订阅光环')))),
        h('div', { className: 'kode-notch-cli-list' },
          ...providerRows.map(row => {
            const checked = notchCliVisible(row.key, snapshot)
            return h('button', {
              key: row.key,
              type: 'button',
              role: 'checkbox',
              className: 'kode-notch-cli-option',
              'aria-checked': checked,
              'data-absent': row.probeState === 'absent' ? 'true' : undefined,
              onClick: () => onChange(notchCliTogglePatch(snapshot, row.key, detectedKeys)),
            },
            h('span', { className: 'kode-notch-cli-check', 'aria-hidden': true }, checked ? '✓' : ''),
            notchCliAvatar(row, quotaData, 18, row.dotLevel),
            h('span', { className: 'kode-notch-cli-title' }, row.name),
            h(SettingsTag, { tone: row.tag.tone }, row.tag.text))
          })),
        !isAuto && h('div', { className: 'kode-notch-cli-policy' },
          h('label', null,
            h('input', {
              type: 'checkbox',
              checked: autoIncludeNew,
              onChange: event => {
                const nextAutoNew = event.target.checked
                const currentlyVisible = detectedKeys.filter(k => notchCliVisible(k, snapshot))
                onChange({
                  quotaMode: 'custom',
                  autoIncludeNew: nextAutoNew,
                  excluded: detectedKeys.filter(k => !currentlyVisible.includes(k)),
                  included: currentlyVisible,
                })
              },
            }),
            h('span', null, '新装 CLI 默认显示')),
          h('button', { type: 'button', className: 'kode-notch-cli-done', onClick: () => setPopoverOpen(false) }, '完成'))))
  }
  function InterfaceSettingsBody() {
    const service = avatarContext?.get('kodeInterface')
    const serviceKey = typeof cordisKey === 'function'
      ? cordisKey(service)
      : (typeof Symbol === 'function' && service && typeof service === 'object' ? (service[Symbol.for('cordis.original')] ?? service) : service)
    const serviceRef = typeof useRef === 'function' ? useRef(service) : { current: service }
    serviceRef.current = service
    const empty = React.useMemo(() => ({ tokenIsland: true, tokenPeriod: 'today' }), [])
    const subscribe = React.useCallback(fn => (serviceKey ? serviceRef.current?.subscribe(fn) : undefined) ?? (() => {}), [serviceKey])
    const getSnapshot = React.useCallback(() => (serviceKey ? serviceRef.current?.getSnapshot() : undefined) ?? empty, [serviceKey, empty])
    const snapshot = useSyncExternalStore(subscribe, getSnapshot)
    const [error, setError] = useState('')
    const update = patch => {
      setError('')
      try { service.update(patch) } catch { setError('无法保存显示设置，请检查当前设备的存储权限。') }
    }
    const isAuto = (snapshot.quotaMode ?? 'auto') !== 'custom'
    const autoIncludeNew = snapshot.autoIncludeNew !== false
    const disabledControls = !service || !snapshot.tokenIsland
    const metricOptions = typeof NOTCH_METRIC_OPTIONS !== 'undefined' ? NOTCH_METRIC_OPTIONS : [
      { value: 'tokens', label: '仅 Token' },
      { value: 'tokens_cost', label: 'Token + 费用 ($)' },
      { value: 'cost', label: '仅费用 ($)' },
      { value: 'none', label: '不显示（仅光环）' },
    ]
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: IconGaugeOutlineRegular, note: '控制顶部 Token 刘海、订阅额度 CLI 环与右侧费用读数。' }, '状态栏与刘海'),
      h('div', { className: 'kode-settings-card' },
        h('div', { className: 'kode-integration-row kode-setting-row' },
          h('span', { className: 'kode-setting-row-copy' }, h('strong', { className: 'kode-setting-row-title' }, '显示 Token 刘海')),
          h(Switch, { checked: Boolean(snapshot.tokenIsland), disabled: !service, label: kodeT('显示 Token 刘海'), onChange: tokenIsland => update({ tokenIsland }) })),
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', null, h('strong', null, '刘海用量范围')),
          h('div', { className: 'kode-settings-row-control' }, h(SelectField, { label: '刘海用量范围', showLabel: false, variant: 'pill', align: 'end', value: snapshot.tokenPeriod ?? 'today', disabled: disabledControls, options: [{ value: 'today', label: '今日 Token' }, { value: 'month', label: '本月 Token' }, { value: 'all', label: '全部 Token' }, { value: 'follow', label: '跟随统计范围' }], onChange: tokenPeriod => update({ tokenPeriod }) }))),
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', null,
            h('strong', null, '刘海右侧读数'),
            h('span', { className: 'kode-config-note' }, '控制收起态右翼展示 Token、预估 API 折算费用 ($) 或仅保留光环。')),
          h('div', { className: 'kode-settings-row-control' }, h(SelectField, { label: '刘海右侧读数', showLabel: false, variant: 'pill', align: 'end', value: snapshot.tokenMetric ?? 'tokens', disabled: disabledControls, options: metricOptions, onChange: tokenMetric => update({ tokenMetric }) }))),
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', null,
            h('strong', null, '刘海订阅额度 CLI'),
            h('span', { className: 'kode-config-note' }, isAuto ? '自动显示本机全部已就绪订阅 CLI；点开可自定义筛选。' : autoIncludeNew ? '自定义显示（新装 CLI 默认加入显示）。' : '自定义白名单（仅显示已勾选的 CLI）。')),
          typeof NotchCliSelector === 'function' && h(NotchCliSelector, { snapshot, disabled: disabledControls, onChange: update })),
        h('p', { className: 'kode-notch-cli-footnote' }, '仅控制刘海与展开面板顶部的订阅额度项；下方跨设备 Token 与费用汇总仍统计全部 CLI。')),
      h(Failure, { text: error }))
  }
  // Mirrors mature desktop apps: macOS owns authorization and banner style, so the row states who decides, offers the system
  // entry instead of claiming a permission Electron cannot read.
  function notificationState(snapshot) {
    if (snapshot.permission === 'loading') return { tone: 'checking', tag: '检查中', title: '正在连接通知服务…' }
    if (snapshot.permission === 'unsupported') return { tone: 'off', tag: '不支持', title: '当前环境不支持系统通知', detail: '请使用 Desktop 或支持通知的浏览器。' }
    if (snapshot.systemSettings) return { tone: snapshot.deliveryError ? 'error' : 'system', tag: snapshot.deliveryError ? '未能显示' : '系统管理', title: snapshot.deliveryError ? '系统未能显示通知' : '由 macOS 系统设置管理',
      detail: '在“系统设置 → 通知”中找到 DeepSeek Harness（开发模式为“DeepSeek Harness 开发版”），打开“允许通知”，并把提醒样式设为“横幅”或“提醒”。镜像或共享屏幕时系统可能隐藏横幅。', system: true }
    if (snapshot.permission === 'default') return { tone: 'off', tag: '未允许', title: '尚未允许通知', detail: '允许后，后台会话完成或等待操作时会提醒你。', enable: true }
    if (snapshot.permission === 'denied') return { tone: 'error', tag: '已阻止', title: '通知已被阻止', detail: '请在浏览器网站设置或 macOS 系统设置 → 通知中允许 DeepSeek Harness，然后返回此页。' }
    return { tone: snapshot.deliveryError ? 'error' : 'on', tag: snapshot.deliveryError ? '未能显示' : '已允许', title: snapshot.deliveryError ? '系统未能显示通知' : '已允许通知', detail: snapshot.deliveryError ? '请检查浏览器与系统的通知设置。' : undefined }
  }
  function NotificationSettingsBody({ bare = false } = {}) {
    const service = avatarContext?.get('kodeNotifications')
    const serviceKey = typeof cordisKey === 'function'
      ? cordisKey(service)
      : (typeof Symbol === 'function' && service && typeof service === 'object' ? (service[Symbol.for('cordis.original')] ?? service) : service)
    const serviceRef = typeof useRef === 'function' ? useRef(service) : { current: service }
    serviceRef.current = service
    const subscribe = React.useCallback(fn => (serviceKey ? serviceRef.current?.subscribe(fn) : undefined) ?? (() => {}), [serviceKey])
    const empty = React.useMemo(() => ({ permission: 'loading', completed: true, waiting: true, silentSubsessions: true }), [])
    const getSnapshot = React.useCallback(() => (serviceKey ? serviceRef.current?.getSnapshot() : undefined) ?? empty, [serviceKey, empty])
    const snapshot = useSyncExternalStore(subscribe, getSnapshot)
    const [busy, setBusy] = useState(false), [error, setError] = useState('')
    const state = notificationState(snapshot)
    const run = async action => { setBusy(true); setError(''); try { await action() } catch (error) { setError(error.message || '无法打开通知设置，请手动前往系统设置。') } finally { setBusy(false) } }
    const tagTone = { on: 'success', system: 'success', error: 'danger', checking: 'neutral', off: 'neutral' }[state.tone] ?? 'neutral'
    const statusTag = h('span', { className: 'kode-notification-tag-wrap', role: 'status', 'aria-label': state.title },
      h(Tag, { tone: tagTone }, state.tag))
    const rows = [
      h('div', { className: 'kode-integration-row kode-setting-row kode-notification-permission', 'data-tone': state.tone },
        h('span', { className: 'kode-notification-state kode-setting-row-copy' },
          h('strong', { className: 'kode-setting-row-title' }, '系统通知',
            typeof Tooltip !== 'undefined' ? h(Tooltip, { label: state.title }, statusTag) : statusTag),
          state.detail && h('span', { className: 'kode-config-note kode-setting-row-desc' }, state.detail)),
        (state.enable || state.system) && h('span', { className: 'kode-notification-actions' },
          h(Button, { size: 'sm', variant: state.enable ? 'primary' : 'outline', disabled: busy, onClick: () => void run(() => state.enable ? service.enable() : service.openSettings()) },
            busy ? '正在打开…' : state.enable ? '允许通知' : '前往系统设置'))),
      ...[
        { key: 'completed', label: '会话完成', detail: '主动停止和执行失败不提醒' },
        { key: 'waiting', label: '等待操作', detail: '请求回答、计划确认或操作审批时提醒' },
        { key: 'silentSubsessions', label: '子会话静默通知', detail: '子会话的完成与等待操作提醒不播放提示音，主会话不受影响' },
      ].map(item => {
        const descId = `kode-notif-desc-${item.key}`
        return h('div', { className: 'kode-integration-row kode-setting-row', key: item.key },
          h('span', { className: 'kode-setting-row-copy' },
            h('strong', { className: 'kode-setting-row-title' }, item.label),
            h('span', { id: descId, className: 'kode-config-note kode-setting-row-desc' }, item.detail)),
          h(Switch, {
            checked: item.key === 'silentSubsessions' ? snapshot[item.key] !== false : Boolean(snapshot[item.key]),
            disabled: !service,
            label: typeof kodeT === 'function' ? kodeT(item.label) : item.label,
            describedBy: descId,
            onChange: next => service.update({ [item.key]: next }),
          }))
      }),
    ]
    if (bare) {
      return h(React.Fragment, null,
        ...rows,
        error && h('div', { className: 'kode-general-notifications-error' }, h(Failure, { text: error })))
    }
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: IconInfoOutlineRegular, note: '管理 macOS 通知授权以及完成或等待操作时的提醒。' }, '系统通知'),
      h('div', { className: 'kode-settings-card' }, ...rows),
      h(Failure, { text: error }))
  }
  function SidebarLayoutSettingsBody() {
    const workspacesHidden = useSidebarWorkspacesHidden()
    const botsAutoSort = useBotsAutoSort()
    return h(React.Fragment, null,
      h(SettingsTitle, { icon: IconFolderCloseRegular, note: '控制侧边栏一级区块的展示方式，与侧边栏标题栏操作实时同步。' }, '侧边栏布局'),
      h('div', { className: 'kode-settings-card' },
        h('div', { className: 'kode-integration-row kode-setting-row' },
          h('span', { className: 'kode-setting-row-copy' },
            h('strong', { className: 'kode-setting-row-title' }, '在侧边栏展开工作区'),
            h('span', { className: 'kode-config-note kode-setting-row-desc' }, '关闭后原地折叠工作区列表，仅保留标题栏；可在侧边栏「工作区」标题栏右侧或此处随时展开。')),
          h(Switch, {
            checked: !workspacesHidden,
            label: kodeT('在侧边栏展开工作区'),
            onChange: next => setSidebarWorkspacesHidden(!next),
          })),
        h('div', { className: 'kode-integration-row kode-setting-row' },
          h('span', { className: 'kode-setting-row-copy' },
            h('strong', { className: 'kode-setting-row-title' }, '伙伴按状态自动排序'),
            h('span', { className: 'kode-config-note kode-setting-row-desc' }, '开启后，未置顶伙伴按已完成/未读、审批中、运行中与最新活动自动上浮；关闭后保持固定顺序。')),
          h(Switch, {
            checked: Boolean(botsAutoSort),
            label: kodeT('伙伴按状态自动排序'),
            onChange: next => setBotsAutoSort(next),
          }))))
  }
  const settingsSections = [
    ['personalization', '个性化'],
    ['account', '设备与账号'],
    ['agents', 'Agent 与模型'],
    ['collab', '委派'],
    // i18n-allow-next-line: dictionary key; the heading and the nav label both resolve it through kodeT when rendered
    ['memory', '记忆'],
    ['sessions', '会话与 Worktree'],
  ]
  function resolveSettingsLabel(label, labelKey) {
    if (!labelKey) return kodeT(label)
    const translated = kodeT(labelKey)
    return translated === labelKey ? kodeT(label) : translated
  }
  function resolveSettingsGroupLabel(labelKey) {
    const translated = kodeT(labelKey)
    return translated === labelKey ? labelKey.replace(/（[^（）]+）$/, '') : translated
  }
  function isNotificationSettingsTarget(section) {
    return section === 'notifications' || section === 'kode-notifications'
  }
  function resolveSettingsSection(section) {
    const normalized = typeof section === 'string' && section.startsWith('kode-') ? section.slice(5) : section
    if (normalized === 'notifications') return 'general'
    if (!normalized || ['account', 'devices', 'mobile', 'ssh'].includes(normalized)) return 'account'
    if (['agents', 'interface'].includes(normalized)) return 'agents'
    if (['collab', 'delegation', 'integrations', 'messaging'].includes(normalized)) return 'collab'
    if (['memory', 'digest'].includes(normalized)) return 'memory'
    if (['sessions', 'behavior', 'worktrees', 'worktree'].includes(normalized)) return 'sessions'
    if (['personalization', 'appearance'].includes(normalized)) return 'personalization'
    return 'account'
  }
  function resolveExternalSettingsSection(section) {
    if (typeof section !== 'string' || !section || section === 'agent-presets') return 'kode-agents'
    if (isNotificationSettingsTarget(section)) return 'general'
    if (!section.startsWith('kode-')) return section
    const resolved = resolveSettingsSection(section)
    return resolved === 'general' ? 'general' : `kode-${resolved}`
  }
  function KodeSettings({ section, sessions, slots, close }) {
    const resolvedSection = section ? resolveSettingsSection(section) : resolveSettingsSection(requestedSettingsSection)
    const active = resolvedSection === 'general' ? 'account' : resolvedSection
    const { data: hosts } = useProjectHosts()
    const [serviceHost, setServiceHost] = useState(() => (active === 'account' && requestedServiceHost ? requestedServiceHost : 'local'))
    const [serviceBusy, setServiceBusy] = useState(false)
    const root = React.useRef(null)
    const switchToTui = () => {
      // Read the active local conversation before closing settings. Kode
      // hides this view on switch and reuses it next time.
      const local = !devicesSnapshot.activeDeviceId && (transport?.current ?? 'local') === 'local'
      const byId = local ? sessions?.list?.getSnapshot?.()?.byId ?? {} : {}
      const session = Object.keys(byId).find(id => byId[id]?.retainedBy?.mainView > 0)
      close?.()
      if (session && !/^(?:kode-host:|saved:)/.test(session)) {
        return window.kodeHost.request('switch-view', { to: 'tui', session })
      }
      return window.kodeHost.request('leave')
    }
    const navigate = () => {
      const targetSection = requestedSettingsSection ? resolveSettingsSection(requestedSettingsSection) : undefined
      if (section && targetSection && targetSection !== active) return
      if (requestedServiceHost && !serviceBusy) {
        if (active === 'account') setServiceHost(requestedServiceHost)
        requestedServiceHost = undefined
      }
      if (!section || !targetSection || targetSection === active) requestedSettingsSection = undefined
    }
    useEffect(() => { navigate(); window.addEventListener('kode-settings-navigate', navigate); return () => window.removeEventListener('kode-settings-navigate', navigate) }, [active, section, serviceBusy])
    const bodies = {
      account: () => h(React.Fragment, null,
        h(AccountSettingsBody),
        h(MobileSettingsBody, { host: 'local', slots }),
        h('section', { className: 'kode-settings-group', 'aria-label': '服务与电源' },
          h(SettingsTitle, { icon: IconDatabaseOutlineRegular, note: '查看主机服务版本、重启恢复与息屏保持唤醒。' }, '服务与电源'),
          h(HostServiceStatus, { key: 'service:' + serviceHost, host: serviceHost, onBusyChange: setServiceBusy, bare: true }),
          h(PowerSettings, { key: 'power:' + serviceHost, host: serviceHost, bare: true })),
        kodeEmbedded() && h('section', { className: 'kode-settings-group', 'aria-label': '工作模式' },
          h(SettingsTitle, { icon: ({ size = 16 } = {}) => glyph(TERMINAL_GLYPH, size) }, '工作模式'),
          h('div', { className: 'kode-settings-card', 'data-kode-work-mode': 'dsh' },
            h('div', { className: 'kode-integration-row kode-settings-select-row' },
              h('span', null, h('strong', null, '工作模式'), h('span', { className: 'kode-config-note' }, '当前为 DSH 对话模式')),
              h(Button, { size: 'sm', variant: 'outline', icon: glyph(TERMINAL_GLYPH), 'data-kode-switch-mode': 'tui', onClick: switchToTui }, '切换到 TUI')))),
        h(SshSettings, { host: serviceHost, onBusyChange: setServiceBusy })),
      agents: () => h(AgentSettingsBody, {
        sessions, slots, executionHosts: hosts.hosts,
        onOpenPersonalization: () => openSettings(slots, 'kode-personalization'),
        afterDefault: h('div', { className: 'kode-settings-group', 'aria-label': '状态栏与刘海' }, h(InterfaceSettingsBody)),
      }),
      collab: () => h(React.Fragment, null,
        h(DelegationSettingsBody, { slots }),
        h('div', { className: 'kode-settings-group', 'aria-label': kodeT('会话通信') }, h(SessionMessagingSettings, { host: 'local', slots }))),
      memory: () => h('div', { className: 'kode-settings-group', 'aria-label': kodeT('共享记忆') },
        h(SharedMemorySettingsBody, { host: 'local', slots,
          action: typeof openMemoryPage === 'function' && h(Button, { size: 'sm', variant: 'outline', onClick: () => openMemoryPage({ host: 'local', tab: 'facts' }) }, kodeT('打开共享记忆 ↗')) })),
      sessions: () => h(React.Fragment, null,
        h('div', { className: 'kode-settings-group', 'aria-label': '会话生命周期' },
          h(SessionBehaviorSettings, { host: 'local', slots, close })),
        h('div', { className: 'kode-settings-group', 'aria-label': 'Git Worktree' },
          h(WorktreeSettings, { host: 'local', slots,
            action: typeof openWorktreesPage === 'function' && h(Button, { size: 'sm', variant: 'outline', onClick: () => openWorktreesPage() }, kodeT('打开 Worktree 管理 ↗')) }))),
      personalization: () => h(React.Fragment, null,
        typeof SidebarLayoutSettingsBody === 'function' && h('div', { className: 'kode-settings-group', 'aria-label': '侧边栏布局' }, h(SidebarLayoutSettingsBody)),
        typeof AvatarRulesSettings === 'function' && h('div', { className: 'kode-settings-group', 'aria-label': '会话头像规则' }, h(AvatarRulesSettings, { host: 'local' })),
        h('div', { className: 'kode-settings-group', 'aria-label': '头像与会话背景' },
          h(SettingsTitle, { icon: IconPersonalizationOutlineRegular, note: '设置全局会话背景展示偏好，或为当前会话单独覆盖头像与背景。' }, '头像与会话背景'),
          h('div', { className: 'kode-settings-card kode-settings-card-padded' }, h(PersonalizationSettings, { sessions, close })))),
    }
    const sectionEntry = settingsSections.find(([id]) => id === active)
    const title = sectionEntry && resolveSettingsLabel(sectionEntry[1], sectionEntry[2])
    return h('div', { ref: root, className: 'kode-settings-page kode-agent-settings kode-settings-flat' },
      h('section', { id: `kode-settings-${active}`, className: 'kode-settings-section', tabIndex: -1, 'aria-label': title },
        title && h('h2', { className: 'kode-settings-section-title' }, title),
        bodies[active]()))
  }
  function KodeAccountSettings(props) { return KodeSettings({ ...props, section: 'account' }) }
  function KodeAgentsSettings(props) { return KodeSettings({ ...props, section: 'agents' }) }
  function KodeCollabSettings(props) { return KodeSettings({ ...props, section: 'collab' }) }
  function KodeMemorySettings(props) { return KodeSettings({ ...props, section: 'memory' }) }
  function KodeSessionsSettings(props) { return KodeSettings({ ...props, section: 'sessions' }) }
  function KodePersonalizationSettings(props) { return KodeSettings({ ...props, section: 'personalization' }) }
  function GeneralNotificationSettings() {
    const root = React.useRef ? React.useRef(null) : { current: null }
    useEffect(() => {
      let frameId
      const cancelFrame = () => {
        if (frameId !== undefined && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frameId)
          frameId = undefined
        }
      }
      const focusNotifications = () => {
        if (requestedSettingsSection !== 'notifications') return
        requestedSettingsSection = undefined
        const target = root.current
        if (!target) return
        const reveal = () => {
          frameId = undefined
          target.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
          target.focus?.({ preventScroll: true })
        }
        cancelFrame()
        if (typeof requestAnimationFrame === 'function') frameId = requestAnimationFrame(reveal)
        else reveal()
      }
      focusNotifications()
      const cleanup = () => {
        cancelFrame()
        if (requestedSettingsSection === 'notifications') requestedSettingsSection = undefined
      }
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return cleanup
      window.addEventListener('kode-settings-navigate', focusNotifications)
      return () => {
        cleanup()
        window.removeEventListener('kode-settings-navigate', focusNotifications)
      }
    }, [])
    return h('div', {
      ref: root,
      id: 'kode-general-notifications',
      className: 'kode-general-notifications',
      'data-kode-general-notifications': 'true',
      role: 'group',
      'aria-label': kodeT('系统通知'),
      tabIndex: -1,
    }, h(NotificationSettingsBody, { bare: true }))
  }
  // Whole-number orders 1..6 sit between the shell's own sections (general 0, models 10), so no row shares an order
  // and the natural ascending order matches the 3-group Settings IA V2 rail.
  const kodeSettingsSections = [
    { id: 'kode-personalization', section: 'personalization', order: 1, label: '个性化', component: KodePersonalizationSettings, icon: ({ size = 16 } = {}) => h(IconSparkleMedium, { size }) },
    { id: 'kode-account', section: 'account', order: 2, label: '设备与账号', component: KodeAccountSettings, icon: ({ size = 16 } = {}) => h(IconShieldOutlineMedium, { size }) },
    { id: 'kode-agents', section: 'agents', order: 3, label: 'Agent 与模型', component: KodeAgentsSettings, icon: ({ size = 16 } = {}) => h(IconAgentPresetOutlineMedium, { size }) },
    { id: 'kode-collab', section: 'collab', order: 4, label: '委派', component: KodeCollabSettings, icon: ({ size = 16 } = {}) => h(IconHubOutlineMedium, { size }) },
    // i18n-allow-next-line: dictionary key; the nav label resolves it through kodeT(section.label) when rendered
    { id: 'kode-memory', section: 'memory', order: 5, label: '记忆', component: KodeMemorySettings, icon: ({ size = 16 } = {}) => memoryIcon(size) },
    { id: 'kode-sessions', section: 'sessions', order: 6, label: '会话与 Worktree', component: KodeSessionsSettings, icon: ({ size = 16 } = {}) => h(IconNewChatOutlineMedium, { size }) },
  ]
  // Q3 + Q4: Hide upstream DSH 'account' and 'models' from the left rail (without unregistering
  // their slots, which PluginManagerPage still reads) and consolidate them under Agent & Models -> DeepSeek Harness.
  const HIDDEN_DSH_SETTINGS_SECTIONS = new Set(['account', 'models'])
  const SETTINGS_NAV_GROUPS = [
    { id: 'general', labelKey: '基础（设置分组）', sectionIds: ['general', 'kode-personalization', 'kode-account'] },
    { id: 'workflow', labelKey: '工作流（设置分组）', sectionIds: ['kode-agents', 'kode-collab', 'kode-memory', 'kode-sessions'] },
    { id: 'extensions', labelKey: '扩展（设置分组）', sectionIds: ['plugins', 'remote-connection'] },
  ]
  function filterAndGroupSettingsRows(allRows) {
    const rows = Array.isArray(allRows) ? allRows : []
    const byId = new Map()
    const dshRows = { account: undefined, models: undefined }
    const extras = []
    for (const row of rows) {
      if (!row?.id) continue
      if (row.id === 'account') { dshRows.account = row; continue }
      if (row.id === 'models') { dshRows.models = row; continue }
      if (HIDDEN_DSH_SETTINGS_SECTIONS.has(row.id)) continue
      byId.set(row.id, row)
    }
    const assigned = new Set()
    const groups = []
    for (const spec of SETTINGS_NAV_GROUPS) {
      const items = []
      for (const id of spec.sectionIds) {
        const row = byId.get(id)
        if (row) { items.push(row); assigned.add(id) }
      }
      groups.push({ id: spec.id, labelKey: spec.labelKey, label: resolveSettingsGroupLabel(spec.labelKey), items })
    }
    for (const row of rows) {
      if (!row?.id || HIDDEN_DSH_SETTINGS_SECTIONS.has(row.id) || assigned.has(row.id)) continue
      extras.push(row)
    }
    if (extras.length) {
      const extGroup = groups.find(group => group.id === 'extensions') ?? groups[groups.length - 1]
      extGroup.items.push(...extras)
    }
    const nonEmptyGroups = groups.filter(group => group.items.length > 0)
    const visibleRows = nonEmptyGroups.flatMap(group => group.items)
    return { visibleRows, groups: nonEmptyGroups, dshRows }
  }
  function settingsNavFallbackIcon(id) {
    if (id === 'account' && typeof IconUserOutlineMedium !== 'undefined') return h(IconUserOutlineMedium, { size: 16 })
    if (id === 'models' && typeof IconDataOutlineMedium !== 'undefined') return h(IconDataOutlineMedium, { size: 16 })
    if (id === 'agent-presets' && typeof IconAgentPresetOutlineMedium !== 'undefined') return h(IconAgentPresetOutlineMedium, { size: 16 })
    if (id === 'plugins' && typeof IconPersonalizationOutlineMedium !== 'undefined') return h(IconPersonalizationOutlineMedium, { size: 16 })
    if (id === 'archived-sessions' && typeof IconArchiveOutlineMedium !== 'undefined') return h(IconArchiveOutlineMedium, { size: 16 })
    if (id === 'remote-connection' && typeof IconRemoteConnectionOutlineMedium !== 'undefined') return h(IconRemoteConnectionOutlineMedium, { size: 16 })
    return typeof IconSettingsOutlineMedium !== 'undefined' ? h(IconSettingsOutlineMedium, { size: 16 }) : null
  }
  const useSettingsModalLayer = typeof useModalLayer === 'function' ? useModalLayer : () => {}
  const useSettingsLocaleRevision = typeof useKodeLocale === 'function' ? useKodeLocale : () => 0
  const useSettingsStableId = typeof React.useId === 'function' ? React.useId : () => 'kode-settings-title'
  const NullSettingsPortal = () => null
  const returnNullSettingsPortal = () => NullSettingsPortal
  function KodeDshSubSettings({ tab, onSelectTab, hasModels, hasAccount, modelsLabel, accountLabel, renderFactorySlot, close, ctx }) {
    const [signInError, setSignInError] = useState('')
    const signInService = ctx?.get?.('accountSignIn') ?? ctx?.accountSignIn
    const canSignIn = typeof signInService?.open === 'function'
    const resolvedModelsLabel = modelsLabel || kodeT('模型与提供商')
    const resolvedAccountLabel = accountLabel || kodeT('账号与余额')
    const startSignIn = () => {
      setSignInError('')
      try {
        signInService.open()
      } catch (error) {
        setSignInError(error?.message || kodeT('无法打开 DeepSeek 登录流程，请重试。'))
      }
    }
    return h('div', { className: 'kode-settings-dsh-sub', 'data-kode-dsh-sub': tab },
      h('div', { className: 'kode-settings-dsh-head' },
        h('div', { className: 'kode-settings-dsh-head-copy' },
          h('h2', { className: 'kode-settings-section-title' }, 'DeepSeek Harness'),
          h('p', { className: 'kode-config-note' }, '管理 DeepSeek Harness 内置模型提供商、API Key 与 DeepSeek 账号余额。')),
        h(SegmentedControl, {
          id: 'kode-dsh-sub',
          className: 'kode-settings-subtabs',
          label: kodeT('DeepSeek Harness 子设置'),
          value: tab,
          options: [
            { value: 'models', label: resolvedModelsLabel },
            { value: 'account', label: resolvedAccountLabel },
          ],
          onChange: onSelectTab,
        })),
      h('div', {
        className: 'kode-settings-dsh-body',
        role: 'tabpanel',
        id: `kode-dsh-sub-${tab}-panel`,
        'aria-labelledby': `kode-dsh-sub-${tab}`,
      },
        tab === 'models'
          ? (hasModels
            // Safe: KodeSettingsPanel lives inside sidebar.settings, strictly outside settings.section.view.
            ? renderFactorySlot('settings.section.view', { id: 'models', close })
            : h('div', { className: 'kode-settings-card kode-settings-card-padded kode-settings-dsh-signin-card' },
              h('p', { className: 'kode-config-note' }, '当前环境未启用 DeepSeek Harness 模型设置。')))
          : (hasAccount
            ? renderFactorySlot('settings.section.view', { id: 'account', close })
            : h('div', { className: 'kode-settings-card kode-settings-card-padded kode-settings-dsh-signin-card', 'data-dsh-account-fallback': 'signed-out' },
              h(SettingsTag, { tone: 'warning' }, '尚未登录 DeepSeek 账号'),
              h('strong', { className: 'kode-settings-dsh-signin-title' }, '登录后可在此查看余额并免配 API Key 使用 DeepSeek 官方模型。'),
              canSignIn
                ? h('div', { className: 'kode-settings-dsh-signin-actions' },
                  h(Button, { size: 'sm', variant: 'primary', 'data-dsh-signin-action': 'open', onClick: startSignIn }, '登录 DeepSeek 账号'))
                : h(React.Fragment, null,
                  h('p', { className: 'kode-config-note', 'data-dsh-signin-unavailable': 'true' }, '当前环境暂未启用 DeepSeek 账号登录服务，可在「模型与提供商」页配置 API Key 使用。'),
                  h('div', { className: 'kode-settings-dsh-signin-actions' },
                    h(Button, { size: 'sm', variant: 'outline', onClick: () => onSelectTab('models') }, '前往模型配置'))),
              signInError && h(Failure, { text: signInError })))))
  }
  function KodeSettingsPanel({ allRows, renderSlot, renderFactorySlot, activeId, dshTab, onSelect, onSelectDshTab, onExitDsh, onClose, ctx }) {
    const { visibleRows, groups, dshRows } = filterAndGroupSettingsRows(allRows)
    const active = dshTab
      ? (visibleRows.some(r => r.id === 'kode-agents') ? 'kode-agents' : visibleRows[0]?.id)
      : (visibleRows.find(r => r.id === activeId)?.id ?? visibleRows[0]?.id)
    const titleId = useSettingsStableId()
    const panelRef = React.useRef ? React.useRef(null) : { current: null }
    useSettingsModalLayer(panelRef, true, onClose)
    const agentsRow = visibleRows.find(r => r.id === 'kode-agents')
    const backLabel = agentsRow?.label || kodeT('Agent 与模型')
    return h('div', { className: 'kode-settings-overlay', role: 'presentation' },
      h('div', { className: 'kode-settings-mask', 'aria-hidden': true, onClick: onClose }),
      h('div', {
        ref: panelRef,
        tabIndex: -1,
        'data-shortcut-modal': 'settings',
        className: 'kode-settings-panel',
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': titleId,
      },
      h('div', {
        className: 'kode-settings-nav-title',
        id: titleId,
        tabIndex: -1,
        'data-modal-autofocus': active === undefined ? '' : undefined,
      }, renderSlot('settings.header', {})),
      h('nav', { className: 'kode-settings-rail', 'aria-label': kodeT('设置导航') },
        h('div', { className: 'kode-settings-rail-list' },
          ...groups.map(group => h('div', { key: group.id, className: 'kode-settings-rail-group', 'data-settings-group': group.id },
            h('div', { className: 'kode-settings-rail-group-label', role: 'presentation' }, group.label),
            ...group.items.map(row => {
              const isActive = row.id === active
              return h('button', {
                key: row.id,
                type: 'button',
                className: `kode-settings-rail-cell${isActive ? ' is-active' : ''}`,
                'data-settings-section': row.id,
                'aria-current': isActive ? 'true' : undefined,
                'data-modal-autofocus': isActive ? '' : undefined,
                onFocus: event => { event.currentTarget?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) },
                onClick: () => { onSelect(row.id) },
              },
              h('span', { className: 'kode-settings-rail-icon', 'aria-hidden': true },
                renderSlot('settings.section.icon', { size: 16, active: isActive }, {
                  only: row.id,
                  fallback: settingsNavFallbackIcon(row.id),
                })),
              h('span', { className: 'kode-settings-rail-label' }, row.label),
              row.id === 'plugins' && h('span', { className: 'kode-settings-rail-ext', 'aria-hidden': true }, '↗'))
            }))))),
      h('div', { className: 'kode-settings-shell-header' },
        dshTab && h('div', { className: 'kode-settings-breadcrumb', 'data-kode-dsh-breadcrumb': 'true' },
          h(Button, {
            size: 'sm',
            variant: 'outline',
            className: 'kode-settings-back-btn',
            icon: typeof IconChevronLeftOutlineRegular !== 'undefined' ? h(IconChevronLeftOutlineRegular, { size: 14, 'aria-hidden': true }) : undefined,
            'aria-label': kodeT('返回 Agent 与模型'),
            onClick: onExitDsh,
          }, backLabel),
          h('span', { className: 'kode-settings-crumb-sep', 'aria-hidden': true }, '/'),
          h('span', { className: 'kode-settings-crumb-current' }, 'DeepSeek Harness')),
        h('div', { className: 'kode-settings-shell-actions' }, renderSlot('settings.action', {})),
        h(Button, { size: 'sm', variant: 'ghost', className: 'kode-settings-shell-close', onClick: onClose },
          typeof IconCloseOutlineRegular !== 'undefined' ? h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true }) : '×',
          h('span', { className: 'kode-sr-only' }, renderSlot('settings.close', {})))),
      h('div', { className: 'kode-settings-shell-options' },
        dshTab
          ? h(KodeDshSubSettings, {
            tab: dshTab,
            onSelectTab: onSelectDshTab,
            hasModels: Boolean(dshRows.models),
            hasAccount: Boolean(dshRows.account),
            modelsLabel: dshRows.models?.label,
            accountLabel: dshRows.account?.label,
            renderFactorySlot,
            close: onClose,
            ctx,
          })
          : active !== undefined && renderFactorySlot('settings.section.view', { id: active, close: onClose }))))
  }
  function KodeSettingsShell({ native, ctx, ...props }) {
    useSettingsLocaleRevision()
    const [dshSubTab, setDshSubTab] = useState(null)
    const canEnhance = typeof props.useStore === 'function'
      && typeof props.useSections === 'function'
      && typeof props.renderFactorySlot === 'function'
      && typeof props.renderSlot === 'function'
    const storeState = canEnhance ? (props.useStore(state => state) ?? {}) : {}
    const allRows = canEnhance ? (props.useSections(rows => rows) ?? []) : []
    const open = Boolean(storeState.open)
    const activeId = storeState.activeId
    const isDshDeepLink = open && (activeId === 'account' || activeId === 'models')
    const effectiveDshTab = open ? (isDshDeepLink ? activeId : dshSubTab) : null
    const selectAction = props.actions?.select
    useEffect(() => {
      if (!canEnhance) return
      if (!open) {
        if (dshSubTab !== null) setDshSubTab(null)
        return
      }
      if (activeId === 'account' || activeId === 'models') {
        setDshSubTab(activeId)
        selectAction?.('kode-agents')
      }
    }, [canEnhance, open, activeId, dshSubTab, selectAction])
    if (!canEnhance) return h(native, props)
    const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : React.Fragment
    const handleSelect = id => {
      setDshSubTab(null)
      selectAction?.(id)
    }
    const handleClose = () => {
      setDshSubTab(null)
      props.actions?.close?.()
    }
    const handleExitDsh = () => {
      setDshSubTab(null)
      if (activeId !== 'kode-agents') selectAction?.('kode-agents')
    }
    const handleSelectDshTab = tab => {
      setDshSubTab(tab)
      if (activeId !== 'kode-agents') selectAction?.('kode-agents')
    }
    // Delegate sidebar trigger/launcher/notices/connection/onboarding to native SettingsRoot while
    // suppressing its duplicate panel via NullSettingsPortal so our enhanced panel owns the modal.
    return h(React.Fragment, null,
      h(native, { ...props, useDocumentPortal: returnNullSettingsPortal }),
      open && h(Portal, null, h(KodeSettingsPanel, {
        allRows,
        renderSlot: props.renderSlot,
        renderFactorySlot: props.renderFactorySlot,
        activeId,
        dshTab: effectiveDshTab,
        onSelect: handleSelect,
        onSelectDshTab: handleSelectDshTab,
        onExitDsh: handleExitDsh,
        onClose: handleClose,
        ctx,
      })))
  }
  function DefaultModelSettings({ data, disabled, onChange, note = true }) {
    const selection = data?.defaultModelSelection, models = data?.models ?? []
    if (!selection || !data?.selectedProfileId) return null
    const selected = models.find(model => model.id === selection.model), efforts = selected?.reasoningEfforts ?? []
    // Only a model that advertises parameters gets rows; a model without them renders the plain fields alone.
    const configOptions = selected?.modelConfigOptions ?? [], config = selection.modelConfig ?? {}
    const save = patch => onChange({ action: 'set-default-model', profileId: data.selectedProfileId, ...patch })
    return h('section', { className: 'kode-default-models', 'aria-label': '默认模型配置' },
      h(SelectField, { label: '默认模型', labelHeading: true, value: selection.model, disabled, options: models.map(model => ({ value: model.id, label: model.name ?? model.id })), onChange: model => save({ model }) }),
      efforts.length > 0 && h(SelectField, { label: '推理强度', value: selection.reasoningEffort ?? selected?.defaultReasoningEffort ?? '', disabled: disabled || efforts.length < 2, options: efforts.map(effort => ({ value: effort.id, label: effort.name ?? effort.id })), onChange: reasoningEffort => save({ model: selection.model, reasoningEffort, fast: selection.fast }) }),
      selected?.fastCapability && h('div', { className: 'kode-default-fast' }, h('span', null, 'Fast'), h(FastSwitch, { checked: selection.fast, disabled, onChange: fast => save({ model: selection.model, reasoningEffort: selection.reasoningEffort, fast }) })),
      // Only the changed parameter is sent; the backend keeps this model's other saved defaults.
      ...configOptions.map(parameter => h(SelectField, { key: parameter.id, label: parameter.name ?? parameter.id, value: config[parameter.id] ?? parameter.defaultValue ?? '',
        disabled: disabled || (parameter.options?.length ?? 0) < 2, options: (parameter.options ?? []).map(row => ({ value: row.value, label: row.name ?? row.value })),
        onChange: value => save({ model: selection.model, modelConfig: { [parameter.id]: value } }) })),
      note && h('p', { className: 'kode-config-note' }, '仅用于新会话。'))
  }
  function AgentModelDefaults({ profile, note }) {
    const store = directory(undefined, 'local', true, profile.id), { data, busy, error } = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => { void store.load() }, [store])
    const save = body => { void store.operate(body).catch(() => {}) }
    return h('div', { className: 'kode-agent-model-editor' },
      h(DefaultModelSettings, { data, disabled: busy || !data, onChange: save, note }),
      // Same two fields the loaded editor shows, disabled, so opening the editor sizes it once.
      !data && !error && h('section', { className: 'kode-default-models kode-skeleton', 'aria-label': '默认模型配置', 'aria-busy': true },
        h(LoadingStatus, { label: '正在读取此 Agent 的模型' }),
        h(SelectField, { label: '默认模型', labelHeading: true, value: '', disabled: true, options: [{ value: '', label: '正在读取…' }], onChange() {} }),
        h(SelectField, { label: '推理强度', value: '', disabled: true, options: [{ value: '', label: '—' }], onChange() {} }),
        note && h('p', { className: 'kode-config-note' }, '仅用于新会话。')),
      h(Failure, { text: error || data?.modelError }))
  }
  function useAgentVersions(profiles, host) {
    const cliProfiles = profiles.filter(profile => profile.type !== 'dsh')
    const profileIds = cliProfiles.map(profile => profile.id)
    const profileKey = JSON.stringify(cliProfiles.map(profile => [profile.id, profile.executable, profile.env?.PATH, profile.env?.CODEX_HOME]))
    const [versions, setVersions] = useState(null), [dshVersion, setDshVersion] = useState()
    const [error, setError] = useState(''), [pending, setPending] = useState()
    const desktopUpdates = host === 'local' ? window.dshDesktop?.updates : undefined
    const [desktopStatus, setDesktopStatus] = useState()
    const requestRef = (typeof useRef === 'function' ? useRef : React.useRef)({ generation: 0, controller: null })
    useEffect(() => {
      if (!desktopUpdates) return
      let active = true
      const receive = status => { if (active) setDesktopStatus(status) }
      const dispose = desktopUpdates.subscribe?.(receive)
      desktopUpdates.status?.().then(receive).catch(() => {})
      return () => { active = false; dispose?.() }
    }, [desktopUpdates])
    const receive = value => {
      setVersions(value.versions ?? {})
      setError(value.versionError ?? '')
      if (value.dshVersion) setDshVersion(value.dshVersion)
    }
    const clearLoadingVersions = current => {
      if (!current) return {}
      if (!Object.values(current).some(row => row?.loading)) return current
      return Object.fromEntries(Object.entries(current).filter(([, row]) => !row?.loading))
    }
    const clearTransientOutcomes = rows => {
      if (!Object.values(rows).some(row => row?.phase === 'checking' || row?.phase === 'updating')) return rows
      return Object.fromEntries(Object.entries(rows).filter(([, row]) => row?.phase !== 'checking' && row?.phase !== 'updating'))
    }
    // Each row keeps the outcome of its own last check or update, so a failure stays beside the Agent it belongs to.
    const [outcomes, setOutcomes] = useState({})
    const beginRequest = () => {
      requestRef.current.controller?.abort()
      const generation = ++requestRef.current.generation
      const controller = new AbortController()
      requestRef.current.controller = controller
      return { generation, controller, isCurrent: () => !controller.signal.aborted && requestRef.current.generation === generation }
    }
    const load = (refresh = false) => {
      const req = beginRequest()
      setPending(undefined)
      setOutcomes(clearTransientOutcomes)
      if (!refresh) setVersions(null)
      setError('')
      return hubCall({ action: 'agent-versions', profileIds, ...(refresh ? { refresh: true } : {}) }, host, undefined, req.controller.signal)
        .then(value => {
          if (!req.isCurrent()) return undefined
          receive(value)
          return value
        })
        .catch(err => {
          if (!req.isCurrent()) return undefined
          setVersions(clearLoadingVersions)
          setError(err.message || kodeT('暂时无法检查 Agent 版本。'))
          return undefined
        })
    }
    useEffect(() => {
      setOutcomes({})
      setPending(undefined)
      if (!profiles.length) {
        requestRef.current.controller?.abort()
        requestRef.current.generation++
        return
      }
      void load(false)
      return () => {
        requestRef.current.controller?.abort()
        requestRef.current.generation++
      }
    }, [host, profileKey, Boolean(profiles.length)])
    const issueMessage = issue => ({
      registry: kodeT('无法检查更新'),
      version: kodeT('无法读取版本'),
      missing: kodeT('未安装'),
      manual: kodeT('请通过此 Agent 的安装工具更新'),
    }[issue] || kodeT('暂时无法检查 Agent 版本。'))
    const operate = async (id, update) => {
      const before = versions?.[id]?.current
      const hadLoading = Boolean(versions && Object.values(versions).some(row => row?.loading))
      const req = beginRequest()
      setPending(id); setError('')
      setOutcomes(rows => ({ ...clearTransientOutcomes(rows), [id]: { phase: update ? 'updating' : 'checking' } }))
      try {
        if (update) await hubCall({ action: 'update-agent', profileId: id }, host, undefined, req.controller.signal)
        if (!req.isCurrent()) return
        const value = await hubCall({ action: 'agent-versions', profileIds, refresh: !update || hadLoading }, host, undefined, req.controller.signal)
        if (!req.isCurrent()) return
        receive(value)
        const after = value.versions?.[id]
        if (!update && (!after || after.issue)) {
          setOutcomes(rows => ({ ...rows, [id]: { phase: 'failed', update: false, message: issueMessage(after?.issue) } }))
        } else {
          setOutcomes(rows => ({ ...rows, [id]: update ? { phase: 'updated', from: before, to: after?.current } : { phase: 'checked', latest: after?.updateAvailable ? after.latest : undefined } }))
        }
      } catch (error) {
        if (!req.isCurrent()) return
        setVersions(clearLoadingVersions)
        setOutcomes(rows => ({ ...rows, [id]: { phase: 'failed', update, message: String(error.message ?? '').replace(/^kode backend \(\d+\): /, '') || kodeT('操作失败，请重试。') } }))
      } finally { if (requestRef.current.generation === req.generation) setPending(undefined) }
    }
    const refresh = installedProfileId => {
      if (installedProfileId) {
        setVersions(current => current && current[installedProfileId]?.issue === 'missing' ? { ...current, [installedProfileId]: { loading: true } } : current)
        setOutcomes(rows => {
          if (!(installedProfileId in rows)) return rows
          const next = { ...rows }
          delete next[installedProfileId]
          return next
        })
      }
      if (!profiles.length) return Promise.resolve(undefined)
      return load(true)
    }
    return { versions, dshVersion, desktopStatus, desktopUpdates, error, pending, operate, outcomes, refresh,
      openDesktop: () => Promise.resolve(desktopUpdates.open()).catch(error => setError(error.message)) }
  }
  function AgentVersionIdentity({ profile, state, type, access = null }) {
    const desktop = profile.type === 'dsh'
    const status = state.versions?.[profile.id]
    const current = desktop ? state.dshVersion : status?.current
    const latest = desktop && ['available', 'downloading', 'ready'].includes(state.desktopStatus?.phase)
      ? state.desktopStatus.version : status?.updateAvailable ? status.latest : undefined
    const staleMissing = Boolean(access?.installed && status?.issue === 'missing')
    const loadingVersion = !state.versions || Boolean(status?.loading) || staleMissing
    const issue = { missing: '未安装', version: '无法读取版本', manual: '由安装工具管理', registry: '无法检查更新' }[staleMissing ? undefined : status?.issue]
    return h('span', { className: 'kode-agent-version-identity' },
      h('span', { className: 'kode-agent-name' }, profile.name, type && h(SettingsTag, { tone: type === '自定义' ? 'custom' : 'kind' }, type)),
      h('span', { className: 'kode-agent-version-line' },
        current ? h(SettingsTag, { tone: 'version', 'aria-label': kodeT('已安装 {version}', { version: current }) }, `v${current}`) : h('span', null, loadingVersion ? '正在读取版本…' : issue ?? '版本未知'),
        latest ? h(SettingsTag, { tone: 'update', 'aria-label': kodeT('可更新到 {version}', { version: latest }) }, `↑ ${latest}`) : current && issue && h('span', null, issue),
        access !== null && h(CliAccessStatusTag, { info: access })))
  }
  function AgentUpdateStatus({ profile, state }) {
    const outcome = state.outcomes?.[profile.id]
    if (!outcome || profile.type === 'dsh') return null
    if (outcome.phase === 'failed') return h('p', { className: 'kode-agent-update-status', 'data-phase': 'failed', role: 'alert' },
      h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }), h('span', null, h('strong', null, outcome.update ? '更新失败' : '检查失败'), '：', outcome.message.replace(/^(?:更新|检查)失败[，,：:]\s*/, '') || '请重试。'))
    const text = {
      updating: profile.type === 'cursor' ? '正在更新，Cursor 需下载完整安装包，可能需要几分钟…' : '正在更新…',
      checking: '正在检查更新…',
      updated: outcome.to ? (outcome.from ? kodeT('已更新：{from} → {to}', { from: outcome.from, to: outcome.to }) : kodeT('已更新到 {version}', { version: outcome.to })) : '已更新',
      checked: outcome.latest ? kodeT('可更新到 {version}', { version: outcome.latest }) : '已是最新版本',
    }[outcome.phase]
    return h('p', { className: 'kode-agent-update-status', 'data-phase': outcome.phase, role: 'status', 'aria-live': 'polite' },
      ['updating', 'checking'].includes(outcome.phase) ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-spin', 'aria-hidden': true }) : h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }), h('span', null, text))
  }
  function AgentUpdateButton({ profile, state }) {
    const desktop = profile.type === 'dsh', status = state.versions?.[profile.id]
    const available = desktop ? ['available', 'downloading', 'ready'].includes(state.desktopStatus?.phase) : status?.updateAvailable
    const retry = !desktop && Boolean(state.versions) && (!status || status.issue === 'registry' || status.issue === 'version' || status.issue === 'missing')
    const runnable = desktop ? Boolean(state.desktopUpdates?.open) : available || retry
    const action = desktop ? '更新' : retry ? '检查更新' : '更新'
    return h(Button, { size: 'sm', variant: available ? 'primary' : 'outline',
      disabled: !runnable || Boolean(state.pending) && !desktop, 'aria-label': `${action} ${profile.name}`,
      title: !runnable && (desktop || status?.issue === 'manual') ? '请通过此 Agent 的安装工具更新' : undefined,
      onClick: () => desktop ? state.openDesktop() : state.operate(profile.id, available) },
    state.pending === profile.id ? (available ? '更新中…' : '检查中…') : action)
  }
  function SettingsAddButton({ children, disabled, onClick }) {
    return h(Button, { variant: 'outline', className: 'kode-agent-add', disabled, onClick }, h(IconPlusOutlineRegular, { size: 16 }), children)
  }
  function AgentSettingsBody({ sessions, slots, executionHosts, afterDefault, onOpenPersonalization }) {
    const settingsHost = 'local'
    const [cliHost, setCliHost] = useState(() => transport?.current ?? 'local')
    const store = directory(undefined, settingsHost, true)
    const { data, busy, error } = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => { void store.load() }, [store])
    const [draft, setDraft] = useState(() => newDraft()), [saved, setSaved] = useState(false), [formError, setFormError] = useState(''), [isolationError, setIsolationError] = useState(''), [deleting, setDeleting] = useState(false), [editing, setEditing] = useState(false)
    const [defaultBusy, setDefaultBusy] = useState(false), [settingsProfileId, setSettingsProfileId] = useState()
    const versionState = useAgentVersions(data?.profiles ?? [], cliHost)
    const cliAccess = useCliAccessStates(data?.profiles ?? [], cliHost)
    const [accessTarget, setAccessTarget] = useState(null)
    useEffect(() => setAccessTarget(null), [cliHost])
    const accessProfile = accessTarget?.host === cliHost && data?.profiles.find(profile => profile.id === accessTarget.profileId)
    const harness = data?.profiles?.find(profile => profile.type === 'dsh')
    const isCustomProfile = profile => profile.origin !== 'builtin' && profile.type !== 'dsh'
    const customProfiles = (data?.profiles ?? []).filter(isCustomProfile)
    const openPersonalization = () => {
      if (typeof onOpenPersonalization === 'function') onOpenPersonalization()
      else openSettings(slots, 'kode-personalization')
    }
    const readonlyAvatar = profile => h('span', {
      className: 'kode-agent-readonly-avatar',
      title: profile.name,
      'data-readonly-avatar': 'true',
    }, h(AgentAvatar, { profile: { ...profile, avatar: null }, host: settingsHost, size: 24 }))
    const identity = (profile, type) => h(AgentVersionIdentity, { profile, state: versionState, type, access: profile.type === 'dsh' ? null : cliAccess.states[profile.id] })
    const updateButton = profile => h(AgentUpdateButton, { profile, state: versionState })
    const updateStatus = profile => h(AgentUpdateStatus, { profile, state: versionState })
    const accessButton = profile => h(CliAccessRowAction, { profile, info: cliAccess.states[profile.id], onOpen: intent => setAccessTarget({ host: cliHost, profileId: profile.id, intent }), onRetry: cliAccess.refresh })
    const installOnly = profile => {
      if (profile.type === 'dsh') return false
      const access = cliAccess.states[profile.id]
      return Boolean(access && !access.error && access.installed === false && access.canInstall === true)
    }
    const edit = profile => { setEditing(true); setSaved(false); setFormError(''); setDraft({ ...profile, argsText: JSON.stringify(profile.args ?? []), envText: JSON.stringify(profile.env ?? {}, null, 2) }) }
    const closeProfileSettings = () => { setSettingsProfileId(undefined); setEditing(false); setFormError(''); setIsolationError('') }
    const openProfileSettings = profile => {
      setIsolationError('')
      setFormError('')
      setSettingsProfileId(profile.id)
      if (isCustomProfile(profile)) edit(profile)
      else setEditing(false)
    }
    const toggleProfileSettings = profile => {
      if (settingsProfileId === profile.id) closeProfileSettings()
      else openProfileSettings(profile)
    }
    const change = patch => { setSaved(false); setDraft(value => ({ ...value, ...patch })) }
    const field = (label, key, props = {}) => h('label', { className: 'kode-field' }, h('span', null, label), h('input', { value: draft[key] ?? '', onChange: e => change({ [key]: e.target.value }), ...props }))
    const settingsButton = profile => h(Button, {
      size: 'sm',
      variant: 'outline',
      'aria-label': kodeT('设置 {name}', { name: profile.name }),
      'aria-expanded': settingsProfileId === profile.id,
      onClick: () => toggleProfileSettings(profile),
    }, settingsProfileId === profile.id ? '收起' : '设置')
    const cliRowActions = profile => installOnly(profile)
      ? h('div', { className: 'kode-agent-row-actions' }, accessButton(profile))
      : h('div', { className: 'kode-agent-row-actions' }, settingsButton(profile), updateButton(profile), accessButton(profile))
    const isolationMeta = profile => {
      const grok = profile.type === 'cursor' && (profile.executableFamily === 'grok' || /(?:^|[\\/])(?:grok|agent-host|gork)(?:\.(?:exe|cmd|bat))?$/i.test(profile.executable ?? ''))
      const kind = grok ? 'grok' : profile.type === 'custom' && profile.protocol === 'codex' ? 'codex' : profile.type
      const specs = {
        codex: { envVar: 'CODEX_HOME', note: '新会话保存在 ~/.kode/codex-home，不在 Codex 桌面端显示，共享登录与配置。' },
        codebuddy: { envVar: 'CODEBUDDY_CONFIG_DIR', note: '新会话保存在 ~/.kode/codebuddy-home，不在 CodeBuddy 中显示，共享登录与配置。' },
        claude: { envVar: 'CLAUDE_CONFIG_DIR', note: '新会话保存在 ~/.kode/claude-home，与 Claude Code 原生历史隔离（macOS 首次可能需重新登录）。' },
        grok: { envVar: 'GROK_HOME', note: kodeT('新会话保存在 ~/.kode/grok-home，共享登录与配置。') },
        cursor: { envVar: 'CURSOR_CONFIG_DIR', note: '新会话保存在 ~/.kode/cursor-home，与 cursor-agent CLI 历史隔离，共享配置。' },
        antigravity: { argFlag: '--app-data-dir', note: '新会话保存在 ~/.gemini/kode-antigravity，与 agy CLI 历史隔离，共享登录与配置。' },
      }
      const spec = specs[kind]
      if (!spec) return null
      const customOverride = spec.envVar
        ? Boolean(profile.env?.[spec.envVar]?.trim?.())
        : Array.isArray(profile.args) && profile.args.some(arg => typeof arg === 'string' && /^--app[-_]data[-_]dir(?:=|$)/.test(arg))
      return {
        customOverride,
        note: customOverride
          ? (spec.envVar ? kodeT('已在环境变量中自定义 {name}，此开关不生效。', { name: spec.envVar }) : kodeT('已在启动参数中自定义 {name}，此开关不生效。', { name: spec.argFlag }))
          : spec.note,
      }
    }
    const sessionIsolationControl = profile => {
      const meta = isolationMeta(profile)
      if (!meta) return null
      const isolated = Boolean(data?.sessionIsolation?.[profile.id])
      return h('div', { className: 'kode-agent-option-row', style: { marginLeft: 0, borderTop: 0, padding: '2px 2px 0' } },
        h('span', { className: 'kode-agent-option-copy' },
          h('strong', null, '独立会话存储'),
          h('span', { className: 'kode-config-note' }, meta.note)),
        h(FastSwitch, {
          checked: isolated,
          disabled: busy || meta.customOverride || Boolean(data?.authorityNodeId),
          label: kodeT('{name} 独立会话存储', { name: profile.name }),
          onChange: next => {
            setSaved(false); setIsolationError('')
            void store.operate({ action: 'set-session-isolation', profileId: profile.id, isolated: next })
              .then(result => { if (result) setSaved(true) })
              .catch(err => setIsolationError(err.message))
          },
        }))
    }
    useEffect(() => {
      if (!settingsProfileId) return
      const current = data?.profiles?.find(p => p.id === settingsProfileId)
      if (current && installOnly(current)) closeProfileSettings()
    }, [settingsProfileId, data, cliAccess.states])
    useEffect(() => {
      const applyRequested = () => {
        if (!requestedProfile || !data) return
        const profile = data.profiles.find(p => p.id === requestedProfile)
        if (profile && !installOnly(profile)) openProfileSettings(profile)
        requestedProfile = undefined
      }
      applyRequested()
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
      window.addEventListener('kode-settings-navigate', applyRequested)
      return () => window.removeEventListener('kode-settings-navigate', applyRequested)
    }, [data])
    const editor = h(React.Fragment, null, h('form', { id: 'kode-agent-form', className: 'kode-config-form', onSubmit: e => {
          e.preventDefault(); setSaved(false); setFormError('')
          const { argsText, envText, ...profile } = draft
          try {
            const value = { ...profile, ...(profile.defaultModel ? {} : { defaultModel: undefined }), ...(profile.type === 'dsh' ? {} : { args: JSON.parse(argsText), env: JSON.parse(envText) }) }
            void store.operate({ action: 'save', profile: value }).then(result => { if (result) { edit(result.profile); setSaved(true); setEditing(false); setSettingsProfileId(undefined) } }).catch(() => {})
          } catch { setFormError('参数或环境变量的 JSON 格式有误，请检查后重试。') }
        } },
          field('名称', 'name', { required: true, placeholder: '例如：Codex / Tcodex', autoComplete: 'off' }),
          h(SelectField, { label: 'Agent 类型', value: draft.type, options: Object.entries(data?.types ?? {}).map(([value, spec]) => ({ value, label: spec.name })), onChange: type => change({ type, executable: data.types[type].executable ?? '', argsText: '[]', protocol: type === 'custom' ? 'acp' : undefined }) }),
          draft.type !== 'dsh' && field('可执行文件', 'executable', { required: true, placeholder: data?.types[draft.type]?.executable, spellCheck: false }),
          draft.type === 'custom' && h(SelectField, { label: '通信协议', value: draft.protocol ?? 'acp', options: [{ value: 'acp', label: 'ACP' }, { value: 'codex', label: 'Codex app-server' }], onChange: protocol => change({ protocol }) }),

          h(AdvancedSection, { title: '高级设置' },
            draft.type !== 'dsh' && field('启动参数（JSON 数组）', 'argsText', { spellCheck: false }),
            draft.type !== 'dsh' && h('label', { className: 'kode-field' }, h('span', null, '环境变量（JSON 对象）'), h('textarea', { rows: 4, spellCheck: false, value: draft.envText, onChange: e => change({ envText: e.target.value }) })),
          ), h('p', { className: 'kode-config-note' }, '修改仅用于新会话。', ['claude', 'codebuddy', 'cursor', 'antigravity', 'custom'].includes(draft.type) && draft.protocol !== 'codex' ? '文件隔离范围由 Agent 自身决定。' : '访问模式作用于执行沙箱。'),
          h(Failure, { text: formError || error }),
        ),
      h('div', { className: 'kode-settings-footer' }, draft.id && customProfiles.some(p => p.id === draft.id) && h(Button, { type: 'button', variant: 'outline', className: 'kode-delete', disabled: busy, onClick: () => setDeleting(true) }, '删除配置'), h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: closeProfileSettings }, '取消'), h(Button, { variant: 'primary', type: 'submit', form: 'kode-agent-form', disabled: busy }, busy ? '保存中…' : '保存配置')))
    const agentSettingsPanel = profile => {
      if (settingsProfileId !== profile.id || installOnly(profile)) return null
      const custom = isCustomProfile(profile)
      return h('div', {
        className: 'kode-agent-settings-panel',
        role: 'region',
        'aria-label': kodeT('{name} 设置', { name: profile.name }),
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          borderRadius: 'var(--dsw-radius-lg)',
          background: 'var(--dsw-alias-bg-module-platform)',
          padding: '14px',
          width: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
        },
      },
        // The Agent form already says edits apply to new sessions; while it is open the model editor does not repeat it.
        h(AgentModelDefaults, { key: profile.id, profile, note: !editing }),
        sessionIsolationControl(profile),
        isolationError && h(Failure, { text: isolationError }),
        custom && editing && draft.id === profile.id && h('div', {
          className: 'kode-agent-editor',
          style: {
            padding: '12px 0 0',
            borderRadius: 0,
            background: 'transparent',
            borderTop: '.5px solid var(--dsw-alias-border-l2)',
          },
        },
          h('div', { className: 'kode-settings-subhead', style: { marginTop: 0, marginBottom: '10px' } }, '基础与高级配置'),
          editor))
    }
    return h('section', { className: 'kode-agent-settings', 'aria-label': 'Agent 设置' },
      h('p', { className: 'kode-config-note' }, data?.authorityNodeId ? 'Agent 配置由连接此主机的 Kode 管理。' : '本机 Kode 的 Agent 配置用于本机和已配对的 SSH 主机。'),
      executionHosts?.length > 1 && h('div', { className: 'kode-settings-card kode-settings-card-padded' },
        h(SelectField, { label: '检查 CLI 的主机', value: cliHost, options: executionHosts.map(row => ({ value: row.id, label: row.name })), onChange: setCliHost })),
      h('div', { className: 'kode-settings-group' }, h(SettingsTitle, { icon: IconSlidersTwoOutlineRegular }, '默认执行器'),
        h('div', { className: 'kode-settings-card kode-settings-card-padded' }, h('div', { className: 'kode-settings-scope' },
          h(SelectField, { label: '默认 Agent', showLabel: false, variant: 'pill', align: 'end', value: data?.configuredDefaultProfileId ?? '', disabled: busy || defaultBusy || !data || Boolean(data?.authorityNodeId), options: [{ value: '', label: '自动选择' }, ...(data?.profiles ?? []).map(profile => ({ value: profile.id, label: profile.name }))], onChange: profileId => { setSaved(false); setFormError(''); setDefaultBusy(true); void saveDefaultAgent(settingsHost, profileId ? data.profiles.find(profile => profile.id === profileId) : null).then(async () => { await store.load(); setSaved(true) }).catch(error => setFormError(error.message)).finally(() => setDefaultBusy(false)) } })))),
      afterDefault,
      error && h(Button, { variant: 'outline', onClick: () => store.load(), disabled: busy }, '重试连接'),
      saved && h('p', { className: 'kode-config-note', role: 'status' }, '已保存'),
      h(Failure, { text: !editing ? formError || error || versionState.error : '' }),
      h('div', { className: 'kode-avatar-redirect-banner' },
        h('span', { className: 'kode-config-note' }, '会话自定义头像已统一迁至「个性化 · 会话头像规则」，此处保留只读原生图标。'),
        h(Button, { size: 'sm', variant: 'outline', onClick: openPersonalization }, '去个性化配置头像 ↗')),
      h('div', { className: 'kode-settings-group' }, h(SettingsTitle, { icon: IconAgentPresetOutlineRegular }, '内置 Agent'),
        !data && !error && h('div', { className: 'kode-settings-card kode-agent-list-card kode-skeleton', 'aria-busy': true },
          h(LoadingStatus, { label: '正在连接并读取 Agent 配置' }),
          h('ul', { className: 'kode-agent-rows', 'aria-hidden': true }, ...[0, 1, 2].map(index => h('li', { className: 'kode-agent-row', key: index },
            h('div', { className: 'kode-agent-row-head' },
              h('span', { className: 'kode-agent-readonly-avatar' }, h('span', { className: 'kode-skeleton-avatar' })),
              h('span', { className: 'kode-agent-version-identity' }, h('span', { className: 'kode-agent-name' }, h(SkeletonBar, { width: ['5em', '7em', '6em'][index] })), h('span', { className: 'kode-agent-version-line' }, h(SkeletonBar, { width: '4em' }))),
              h('div', { className: 'kode-agent-row-actions' }, h(Button, { size: 'sm', variant: 'outline', disabled: true, tabIndex: -1 }, '设置'), h(Button, { size: 'sm', variant: 'outline', disabled: true, tabIndex: -1 }, '更新'))))))),
        data && h('div', { className: 'kode-settings-card kode-agent-list-card' }, h('ul', { className: 'kode-agent-rows' },
        ...(data?.profiles ?? []).filter(profile => profile.origin === 'builtin' && profile.type !== 'dsh').map(profile => h('li', { className: 'kode-agent-row', key: profile.id },
          h('div', { className: 'kode-agent-row-head' },
            readonlyAvatar(profile),
            identity(profile), cliRowActions(profile)), !installOnly(profile) && updateStatus(profile), agentSettingsPanel(profile))),
        harness && h('li', { className: 'kode-agent-row' },
          h('div', { className: 'kode-agent-row-head' },
            readonlyAvatar(harness),
            identity(harness), h('div', { className: 'kode-agent-row-actions' },
              settingsButton(harness), settingsHost === (transport?.current ?? 'local') && h(Button, { size: 'sm', variant: 'outline', 'aria-label': '编辑 DeepSeek Harness', onClick: () => openSettings(slots, 'models') }, '模型与账号'), updateButton(harness))), agentSettingsPanel(harness)),
      ))),
      h('div', { className: 'kode-settings-group' }, h(SettingsTitle, { icon: IconPersonalizationOutlineRegular }, '自定义 Agent'),
        customProfiles.length > 0 && h('div', { className: 'kode-settings-card kode-agent-list-card' }, h('ul', { className: 'kode-agent-rows' },
        ...customProfiles.map(p => h('li', { className: 'kode-agent-row', key: p.id },
          h('div', { className: 'kode-agent-row-head' },
            readonlyAvatar(p),
            identity(p, '自定义'), cliRowActions(p)),
          !installOnly(p) && updateStatus(p), agentSettingsPanel(p))),
      ))),
      h(SettingsAddButton, { disabled: busy || !data || Boolean(data?.authorityNodeId), onClick: () => { setSettingsProfileId(undefined); setIsolationError(''); edit(newDraft(data?.types)) } }, '添加 Agent'),
      editing && !draft.id && h('div', { className: 'kode-agent-editor' }, editor),
      accessProfile && h(CliAuthorizationDialog, {
        key: `${accessTarget.host}:${accessTarget.profileId}`,
        target: accessTarget,
        profile: accessProfile,
        onClose: () => setAccessTarget(null),
        onUpdate: (profileId, value) => {
          const wasUninstalled = cliAccess.states[profileId]?.installed === false
          cliAccess.update?.(profileId, value)
          if (wasUninstalled && value?.installed) void versionState.refresh?.(profileId)
        },
      }),
      h(Modal, { open: deleting, title: kodeT('删除 {name}？', { name: draft.name }), className: 'kode-confirm-dialog', closeLabel: '关闭', onClose: () => setDeleting(false), description: '已有会话不受影响。', footer: h(React.Fragment, null, h(Button, { variant: 'outline', onClick: () => setDeleting(false) }, '取消'), h(Button, { variant: 'primary', disabled: busy, onClick: () => { void store.operate({ action: 'remove', profileId: draft.id }).then(async result => { if (result) { if (data?.selection?.provider === `kode-agent-${draft.id}`) await saveDefaultAgent(settingsHost, null); await store.load(); setDeleting(false); setEditing(false); setSettingsProfileId(undefined); setSaved(false) } }).catch(error => setFormError(error.message)) } }, '删除配置')) }, h(Failure, { text: error })),
    )
  }
