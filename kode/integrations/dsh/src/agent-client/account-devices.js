  // Kode Account (primary) + DSH native account (secondary) + Multi-Device Switching.
  const normalizeDesktopUpdate = /* @desktopUpdateState */ null
  const KODE_RELAY_STORAGE_KEY = 'kode.accountRelayUrl'
  // Diagnostics scope follows the open remote view; clearing it keeps later
  // views from being attributed to a node/session the user already left.
  const reportRemoteSessionDiag = params => {
    void window.kodeHost?.request?.('view-diag', params)?.catch?.(() => {})
  }
  const clearRemoteSessionDiag = () => reportRemoteSessionDiag({ event: 'remote-session' })

  async function kodeAccountFetch(path, body, signal) {
    const init = body !== undefined
      ? { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { credentials: 'same-origin', cache: 'no-store' }
    const response = await fetch(path, { ...init, signal })
    const value = await parseHostJson(response)
    if (!response.ok) throw Object.assign(new Error(value.error ?? '请求失败，请重试。'), { code: value.code, status: response.status })
    return value
  }

  let kodeAccountSnapshot = { status: null, loaded: false, error: '' }
  let kodeAccountPending = null
  const kodeAccountListeners = new Set()
  const kodeAccountStore = {
    subscribe: fn => { kodeAccountListeners.add(fn); return () => kodeAccountListeners.delete(fn) },
    getSnapshot: () => kodeAccountSnapshot,
  }
  function publishKodeAccount(next) {
    kodeAccountSnapshot = next
    for (const fn of kodeAccountListeners) fn()
  }
  async function refreshKodeAccount() {
    if (kodeAccountPending) return kodeAccountPending
    kodeAccountPending = kodeAccountFetch('/api/kode/account/status')
      .then(status => { publishKodeAccount({ status, loaded: true, error: '' }); return status })
      .catch(error => { publishKodeAccount({ ...kodeAccountSnapshot, loaded: true, error: error.message }); return null })
      .finally(() => { kodeAccountPending = null })
    return kodeAccountPending
  }
  function useKodeAccount() {
    const snap = useSyncExternalStore(kodeAccountStore.subscribe, kodeAccountStore.getSnapshot)
    useEffect(() => {
      void refreshKodeAccount()
      const timer = setInterval(() => { if (!document.hidden) void refreshKodeAccount() }, 15000)
      return () => clearInterval(timer)
    }, [])
    return snap
  }
  function activeAccountBackend(status) {
    if (!status) return null
    const list = Array.isArray(status.backends) ? status.backends : []
    return list.find(b => b.active && b.kind === 'account_relay')
      ?? list.find(b => b.kind === 'account_relay')
      ?? null
  }
  function isKodeAccountSignedIn(status) {
    return Boolean(activeAccountBackend(status) || status?.account_email || status?.account_label || status?.account_name)
  }
  function kodeAccountDisplayName(status) {
    const backend = activeAccountBackend(status)
    return (status?.account_name || status?.account_label || status?.account_email || backend?.account_label || backend?.account_email || '').trim()
  }

  // Unified node directory: activeDeviceId = null means local ("此设备");
  // non-null selects any other node, whatever transport connects it.
  let devicesSnapshot = { devices: [], selfDeviceId: '', selfDeviceName: '', activeDeviceId: null, loaded: false, loading: false, error: '', sourceErrors: [], sessionState: 'ready', sessions: [] }
  const directoryRequests = deviceRequests()
  const sidebarRequests = deviceRequests()
  const conversationRequests = deviceRequests()
  let devicesPending = null
  const devicesListeners = new Set()
  const devicesStore = {
    subscribe: fn => { devicesListeners.add(fn); return () => devicesListeners.delete(fn) },
    getSnapshot: () => devicesSnapshot,
  }
  function publishDevices(next) {
    devicesSnapshot = next
    for (const fn of devicesListeners) fn()
  }
  // NodeInfo -> the device shape sharedTarget / sidebars / conversation use.
  function nodeDevice(node) {
    const cloud = node.transports?.cloud
    return {
      device_id: node.node_id,
      name: typeof node.display_name === 'string' && node.display_name || node.node_id,
      online: Boolean(node.online),
      transport: node.preferred_transport,
      transports: node.transports ?? {},
      cloud_kind: cloud?.kind ?? '',
      cloud_device_id: cloud?.device_id ?? '',
    }
  }
  // One node's sessions subtree on the Host proxy; node ids are path segments.
  function nodeApiPath(device, rest = 'sessions') {
    return '/api/kode/nodes/' + encodeURIComponent(device.device_id) + '/' + rest
  }
  /**
   * Live events of one node session over SSE, the push replacement for
   * history polling. `onOpen` fires after every (re)connect so the caller can
   * backfill the gap from history once. Reconnects back off up to 30 s; a
   * stream that never opened three times in a row calls `onFail` (an older
   * Kode service without the endpoint). Returns a disposer, or null when the
   * runtime has no EventSource.
   */
  function openNodeSessionStream(url, { onEvent, onOpen, onFail } = {}) {
    if (typeof EventSource === 'undefined') return null
    let source = null, closed = false, timer = 0, failures = 0, opened = false
    const connect = () => {
      if (closed) return
      const connection = source = new EventSource(url)
      const current = () => !closed && source === connection
      source.onopen = () => { if (!current()) return; failures = 0; opened = true; onOpen?.() }
      source.onmessage = message => {
        if (!current()) return
        let value = null
        try { value = JSON.parse(message.data) } catch { return }
        if (value && typeof value === 'object') onEvent?.(value)
      }
      source.onerror = () => {
        if (!current()) return
        connection.close()
        source = null
        failures += 1
        if (!opened && failures >= 3) { closed = true; onFail?.(); return }
        timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(failures, 5)))
      }
    }
    connect()
    return () => { closed = true; clearTimeout(timer); source?.close() }
  }
  /** Stable identity of a semantic event across history pages and the live stream. */
  function nodeEventKey(event) {
    return `${event?.ts ?? ''}|${event?.type ?? ''}|${JSON.stringify(event?.payload ?? null)}`
  }
  // Transcript images and the legacy file-preview fallback use the account relay.
  function relayDeviceId(device) {
    return device?.cloud_kind === 'account_relay' ? (device.cloud_device_id || device.device_id || '') : ''
  }

  function deviceRequests() {
    let requestGeneration = 0
    let controller
    const cancel = () => { requestGeneration += 1; controller?.abort() }
    return {
      cancel,
      start() {
        cancel()
        controller = new AbortController()
        const generation = requestGeneration
        const activeController = controller
        const { signal } = activeController
        return { signal, abort: () => activeController.abort(), current: () => generation === requestGeneration && !signal.aborted }
      },
    }
  }

  function deviceSourceError(device, errors) {
    const source = device.cloud_kind === 'sync_server' ? 'worker' : device.cloud_kind
    if (device.transport === 'ssh' || device.transport === 'direct') return undefined
    return errors.find(error => error.source === source)
  }

  function directoryDeviceState(device, snapshot) {
    const issue = deviceSourceError(device, snapshot.sourceErrors)
    if (issue) return issue.code === 'auth_expired' ? 'auth_expired' : 'degraded'
    if (!device.online) return 'offline'
    if (snapshot.error) return 'error'
    return 'online'
  }

  function activeDirectoryDevice(snapshot) {
    return snapshot.devices.find(device => device.device_id === snapshot.activeDeviceId)
      ?? { device_id: snapshot.activeDeviceId, name: snapshot.activeDeviceId, online: false }
  }

  function activeDeviceState(snapshot) {
    if (!snapshot.activeDeviceId) return 'ready'
    const state = directoryDeviceState(activeDirectoryDevice(snapshot), snapshot)
    return state === 'online' ? snapshot.sessionState : state
  }

  const deviceStateLabel = {
    ready: '此设备', online: '在线', offline: '离线', switching: '正在切换设备…',
    syncing: '正在同步会话…', auth_expired: '账号登录已过期', degraded: '设备通道暂不可用', error: '设备请求失败',
  }
  function deviceStateDot(state) {
    const tone = ['ready', 'online'].includes(state) ? 'online' : state === 'offline' ? 'off'
      : ['switching', 'syncing'].includes(state) ? 'loading' : 'warn'
    return h('span', { className: `kode-account-dot kode-dot-${tone}`, title: deviceStateLabel[state] })
  }

  function refreshAccountDevices({ restart = false } = {}) {
    if (devicesPending && !restart) return devicesPending
    const request = directoryRequests.start()
    publishDevices({ ...devicesSnapshot, loading: true })
    devicesPending = kodeAccountFetch('/api/kode/nodes', undefined, request.signal)
      .then(result => {
        if (!request.current()) return
        if (!Array.isArray(result?.nodes)) throw new Error('设备目录响应无效')
        const nodes = result.nodes.filter(n => typeof n?.node_id === 'string' && n.node_id)
        const local = nodes.find(n => n.is_local)
        const sourceErrors = Array.isArray(result.source_errors) ? result.source_errors.filter(error => typeof error?.source === 'string') : []
        const list = nodes.filter(n => !n.is_local).map(nodeDevice)
        const ids = new Set(list.map(device => device.device_id))
        for (const device of devicesSnapshot.devices) {
          // A missing cloud entry means nothing while its source is failing.
          if (!ids.has(device.device_id) && (device.device_id === devicesSnapshot.activeDeviceId
            || deviceSourceError({ ...device, transport: 'offline' }, sourceErrors))) {
            list.push({ ...device, online: false, transport: 'offline' })
          }
        }
        publishDevices({
          ...devicesSnapshot, devices: list, sourceErrors, hostBootId: result.host_boot_id,
          selfDeviceId: String(local?.node_id ?? ''), selfDeviceName: String(local?.display_name ?? ''),
          loaded: true, loading: false, error: '',
        })
        return list
      })
      .catch(error => {
        if (request.current()) publishDevices({ ...devicesSnapshot, loaded: true, loading: false, error: error.message })
      })
      .finally(() => { if (request.current()) devicesPending = null })
    return devicesPending
  }

  function selectAccountDevice(deviceId, { refresh = true } = {}) {
    const nextId = deviceId && deviceId !== devicesSnapshot.selfDeviceId ? deviceId : null
    const previousId = devicesSnapshot.activeDeviceId
    if (previousId === nextId) return
    sidebarRequests.cancel()
    conversationRequests.cancel()
    if (nextId) {
      if (!previousId) localSharedTarget = sharedTarget?.kind === 'remote-device' ? null : sharedTarget
      closeKodePanel?.()
    } else if (previousId) {
      clearRemoteSessionDiag()
    }
    showShared(nextId ? null : localSharedTarget)
    publishDevices({ ...devicesSnapshot, activeDeviceId: nextId, sessions: [], sessionError: '', sessionState: nextId ? 'switching' : 'ready' })
    if (refresh) void refreshAccountDevices({ restart: true })
  }

  async function loadRemoteSessions(device) {
    const id = device.device_id
    const isActive = () => devicesSnapshot.activeDeviceId === id
    if (!isActive() || directoryDeviceState(activeDirectoryDevice(devicesSnapshot), devicesSnapshot) !== 'online') return
    const request = sidebarRequests.start()
    const current = () => isActive() && request.current()
      && directoryDeviceState(activeDirectoryDevice(devicesSnapshot), devicesSnapshot) === 'online'
    if (devicesSnapshot.sessionState !== 'online') {
      publishDevices({ ...devicesSnapshot, sessionState: 'syncing', sessionError: '' })
    }
    try {
      const result = await kodeAccountFetch(nodeApiPath(device), undefined, request.signal)
      if (!current()) return
      if (!Array.isArray(result?.sessions)) throw new Error('远端会话目录响应无效')
      const sessions = result.sessions
        .filter(row => (typeof row?.id === 'string' && row.id) || Number.isSafeInteger(row?.id))
        .map(row => {
          const session = { ...row, subagents: Array.isArray(row.subagents) ? row.subagents : [] }
          for (const field of ['title', 'bot_name', 'backend_key', 'model', 'cwd', 'avatar_id', 'status', 'bot_tagline']) {
            if (typeof session[field] !== 'string') delete session[field]
          }
          return session
        })
      const remembered = remoteSessionMemory.get(id)
      const selection = sessions.find(session => session.id === remembered)
      const previous = devicesSnapshot.sessions.find(session => session.id === remembered)
      if (!selection && previous) sessions.push(previous)
      publishDevices({ ...devicesSnapshot, sessions, sessionState: remembered && !selection ? 'syncing' : 'online', sessionError: '' })
      if (remembered && !sharedTarget) openRemoteDeviceSession(id, remembered)
    } catch (error) {
      if (current()) publishDevices({ ...devicesSnapshot, sessionState: error.status === 401 || error.code === 'auth_expired' ? 'auth_expired' : 'error', sessionError: error.message })
    }
  }

  // The directory is transport-independent: poll it whether or not a Kode
  // account is signed in, so SSH/direct/hub/sync-server nodes stay switchable.
  function useAccountDevices() {
    const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
    useEffect(() => {
      // Automatic discovery competes with the initial local directory and
      // session reads for connections to the same desktop Host.
      const cancelInitial = devicesSnapshot.activeDeviceId || typeof whenDshStartupSettled !== 'function'
        ? (void refreshAccountDevices(), () => {})
        : whenDshStartupSettled(() => { void refreshAccountDevices() })
      // Electron can report its visible WebContentsView as hidden. Keep
      // the selected remote device recoverable while its pane is mounted.
      const timer = setInterval(() => {
        if (devicesSnapshot.activeDeviceId || !document.hidden) void refreshAccountDevices()
      }, 20000)
      return () => { cancelInitial(); clearInterval(timer) }
    }, [])
    return snap
  }

  function kodeSyncStateLabel(status) {
    const backend = activeAccountBackend(status)
    if (backend && backend.active === false) return { text: '未启用同步', tone: 'warn' }
    const state = status?.state ?? ''
    if (state === 'syncing' || status?.sync_enabled) return { text: '同步中', tone: 'online' }
    if (state === 'standby' || status?.connected) return { text: '在线待机', tone: 'online' }
    if (state === 'connecting' || state === 'reconnecting') return { text: '连接中…', tone: 'warn' }
    if (status?.last_error) return { text: '连接异常', tone: 'error' }
    return { text: '已登录', tone: 'idle' }
  }

  function accountInitial(label) {
    const trimmed = String(label ?? '').trim()
    if (!trimmed) return 'K'
    return Array.from(trimmed)[0].toUpperCase()
  }

  function AccountUpdateButton({ expanded = false, collapsed = false }) {
    const [state, setState] = useState(null)
    useEffect(() => {
      const host = window.kodeHost
      if (!host?.request) return
      const requestState = () => void host.request('app-update-state')?.catch?.(() => {})
      // The view can mount before the shell has subscribed to view actions.
      let retries = 10
      const retry = setInterval(() => {
        requestState()
        if (--retries === 0) clearInterval(retry)
      }, 2000)
      const onHost = ({ detail }) => {
        if (detail?.type !== 'kode-app-update') return
        clearInterval(retry)
        setState(normalizeDesktopUpdate(detail))
      }
      window.addEventListener('kode-host', onHost)
      requestState()
      return () => {
        clearInterval(retry)
        window.removeEventListener('kode-host', onHost)
      }
    }, [])

    if (!state) return null
    const { update, phase, currentVersion, downloaded, contentLength, error, beta, checked, unavailable, pendingVersion } = state
    const ready = phase === 'installed'
    const busy = !ready && phase !== 'idle'
    const updateState = error ? 'error' : ready ? 'ready' : busy ? 'busy' : update ? 'available' : 'idle'
    // In the sidebar footer (expanded=false), only surface the update button when there is an
    // actionable upgrade, active download/install, or pending restart. Hide idle/error/unavailable
    // states so a red retry icon never lingers in the account row; manual check stays in the menu
    // and Settings -> Software Update.
    const showInSidebar = Boolean(update || ready || busy)
    if (!expanded && !showInSidebar) return null
    const progress = phase === 'downloading' && contentLength > 0
      ? Math.min(100, Math.round(downloaded / contentLength * 100))
      : null
    const checkLabel = kodeT('检查更新')
    let label = update ? kodeT('升级 Kode 至 {version}', { version: update.version }) : checkLabel
    if (phase === 'checking') label = kodeT('正在检查更新…')
    if (phase === 'downloading') label = progress === null
      ? kodeT('正在下载更新…')
      : kodeT('正在下载更新… {progress}%', { progress })
    if (phase === 'installing') label = kodeT('正在安装更新…')
    if (ready) label = kodeT('重启 Kode 以完成更新')
    if (phase === 'idle' && update?.manual) label = kodeT('仅下载 Kode {version}', { version: update.version })
    const detail = error ? kodeT('Kode 更新失败：{error}', { error })
      : unavailable ? kodeT('此安装不支持检查更新')
      : pendingVersion ? kodeT('版本 {version} 暂无适用的安装包', { version: pendingVersion })
      : update?.manualReason === 'unsigned-installation' ? kodeT('当前安装未启用签名更新')
      : update?.manual ? kodeT('此版本未提供自动更新源')
      : checked && !update && !busy ? kodeT('没有可用更新')
      : ''
    const request = action => void window.kodeHost?.request?.(action)?.catch?.(() => {})
    const action = ready ? 'app-update-restart' : update ? 'app-update-install' : 'app-update-check'
    const title = [label, currentVersion && `Kode ${currentVersion}`, detail].filter(Boolean).join(' · ')
    const icon = busy ? IconLoadingOutlineRegular : ready ? IconCheckCircleOutlineRegular
      : error || unavailable ? IconWarningOutlineRegular : update ? IconDownloadOutlineRegular : IconRefreshOutlineRegular
    if (expanded) {
      const manual = update?.manual
      const unsigned = update?.manualReason === 'unsigned-installation'
      const status = busy || ready ? label : error ? kodeT('更新失败')
        : detail && (unavailable || pendingVersion) ? detail
        : update ? kodeT('发现新版本 {version}', { version: update.version })
        : checked ? detail : checkLabel
      const hint = ready ? kodeT('重启会中断当前会话，请先保存工作。')
        : manual ? unsigned
          ? kodeT('此构建未签名。请在浏览器下载安装包并手动更新。')
          : kodeT('此版本没有自动更新源。请在浏览器下载安装包并手动更新。')
        : null
      const capability = manual && (unsigned ? kodeT('未签名构建') : kodeT('无自动更新源'))
      return h('section', { className: 'kode-settings-group kode-update-panel', 'data-update-state': updateState },
        h(SettingsTitle, { icon: IconDownloadOutlineRegular, note: kodeT('启动时及每 4 小时自动检查更新。') }, kodeT('软件更新')),
        h('div', { className: 'kode-settings-card' },
          h('div', { className: 'kode-integration-row kode-update-row' },
            h('span', { className: 'kode-account-row-main', 'aria-live': 'polite' },
              h(icon, { size: 18, className: 'kode-update-icon', 'aria-hidden': true }),
              h('span', { className: 'kode-account-row-copy' },
                h('span', { className: 'kode-update-title' },
                  h('strong', null, status),
                  currentVersion && h(SettingsTag, { tone: 'version' }, `v${currentVersion}`),
                  capability && h(SettingsTag, { className: 'kode-settings-tag kode-update-capability' }, capability)),
                hint && h('span', { className: 'kode-config-note' }, hint))),
            h('span', { className: 'kode-account-actions' },
              h(Button, { size: 'sm', variant: update || ready ? 'ghost' : 'outline',
                disabled: busy || ready || unavailable, onClick: () => request('app-update-check') }, checkLabel),
              (update || ready) && h(Button, { size: 'sm', variant: ready ? 'primary' : 'outline',
                disabled: busy, onClick: () => request(action) },
                ready ? kodeT('重启 Kode') : manual
                  ? kodeT('在浏览器下载 Kode {version}', { version: update.version })
                  : kodeT('升级 Kode 至 {version}', { version: update.version }),
                manual && !ready && h('span', { 'aria-hidden': true }, '↗')))),
          phase === 'downloading' && h('div', { className: 'kode-deployment-progress kode-update-progress-track',
            role: 'progressbar', 'aria-label': kodeT('正在下载更新…'), 'aria-valuenow': progress ?? undefined,
            'data-indeterminate': progress === null },
            h('span', { className: 'kode-update-progress-bar',
              style: progress === null ? undefined : { transform: `scaleX(${progress / 100})` } })),
          error && h('p', { className: 'kode-account-error', role: 'alert' }, detail),
          update?.releaseNotes && h('details', { className: 'kode-update-notes' },
            h('summary', null, kodeT('版本说明')), h('div', null, update.releaseNotes)),
          h('label', { className: 'kode-integration-row kode-update-channel' },
            h('span', { className: 'kode-account-row-copy' },
              h('strong', null, kodeT('试用 Beta 版本')),
              h('span', { className: 'kode-config-note' }, kodeT('提前获取新功能和修复。'))),
            h('input', { type: 'checkbox', role: 'switch', checked: !!beta, disabled: busy || ready,
              'aria-label': kodeT('试用 Beta 版本'),
              onChange: event => request(event.currentTarget.checked ? 'app-update-beta-on' : 'app-update-beta-off') }))))
    }
    return h('button', {
      type: 'button',
      className: 'kode-account-update',
      'data-update-state': updateState,
      'data-indeterminate': phase === 'downloading' && progress === null,
      disabled: busy,
      'aria-label': title,
      title,
      style: progress === null ? undefined : { '--kode-update-progress': `${progress}%` },
      onClick: () => request(action),
    }, h(busy ? IconLoadingOutlineRegular : ready || !update ? IconRefreshOutlineRegular : IconDownloadOutlineRegular, {
      size: 14, 'aria-hidden': true,
    }))
  }

  // Primary bottom-left sidebar launcher: Kode Account first; DSH native account demoted to secondary menu item.
  function KodeAccountLauncher({ native, slots, ...props }) {
    const { status } = useKodeAccount()
    const signedIn = isKodeAccountSignedIn(status)
    const displayName = kodeAccountDisplayName(status)
    const syncInfo = kodeSyncStateLabel(status)
    const devicesSnap = useAccountDevices()
    const [menuOpen, setMenuOpen] = useState(false)
    const wide = props.wide !== false
    const dshAccount = props.useAccount?.(state => state)
    const otherDevices = devicesSnap.devices.filter(d => d.device_id !== devicesSnap.selfDeviceId)
    const onlineOthers = otherDevices.filter(d => d.online).length
    useEffect(() => {
      if (props.settingsOpen === false) requestedSettingsSection = undefined
    }, [props.settingsOpen])

    const items = [
      { id: 'settings', label: '设置', icon: h(IconSettingsOutlineRegular, { size: 14 }) },
      { id: 'kode-account', label: 'Kode 账号管理', icon: h(IconUsersOutlineRegular, { size: 14 }) },
    ]
    // The collapsed rail can hide the idle check button, so keep the manual
    // check reachable from the menu when the host can service it.
    if (window.kodeHost?.request) {
      items.push({ id: 'check-updates', label: kodeT('检查更新'), icon: h(IconRefreshOutlineRegular, { size: 14 }) })
    }
    const accountLabel = signedIn ? kodeT('Kode 账号：{name}', { name: displayName }) : kodeT('登录 Kode 账号')
    const activityState = typeof useActivity === 'function' ? useActivity() : null
    const activityCount = Math.max(0, Math.trunc(Number(activityState?.data?.summary?.actionCount)) || 0)
    const layoutService = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('layout') : null
    const panelInfo = layoutService?.panelInfo
    const activePanelId = typeof useSyncExternalStore === 'function' && panelInfo?.subscribe && panelInfo?.getSnapshot
      ? useSyncExternalStore(panelInfo.subscribe, () => panelInfo.getSnapshot()?.activePanelId ?? null)
      : (panelInfo?.getSnapshot?.()?.activePanelId ?? null)
    const activityActive = activePanelId === 'kode-activity'
    const activityLabel = activityCount > 0
      ? `${kodeT('活动提醒')} · ${kodeT('{actions} 项待处理', { actions: activityCount })}`
      : kodeT('活动提醒')
    const settingsLabel = kodeT('设置')
    const bellGlyph = typeof activityIcon === 'function'
      ? activityIcon(14)
      : h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9' }),
        h('path', { d: 'M10 21h4' }))
    const wrapTip = (label, node) => (typeof Tooltip === 'function'
      ? h(Tooltip, { label, side: wide ? 'top' : 'right', portal: true }, node)
      : node)
    const openActivityPanel = () => {
      setMenuOpen(false)
      layoutService?.selectPanel?.(activityActive ? null : 'kode-activity')
    }
    const openGlobalSettings = () => {
      setMenuOpen(false)
      if (props.openSettings) props.openSettings('general')
      else if (typeof openSettings === 'function') openSettings(slots, 'general')
    }
    const quickActions = h('div', {
      className: 'kode-account-quick-actions',
      'data-collapsed': !wide,
      role: 'group',
      'aria-label': `${kodeT('活动提醒')} / ${settingsLabel}`,
    },
      wrapTip(activityLabel, h('button', {
        type: 'button',
        className: `kode-account-icon-btn kode-account-activity-btn${activityActive ? ' is-active' : ''}${activityCount > 0 ? ' has-unread' : ''}`,
        'data-kode-sidebar-action': 'activity',
        'aria-label': activityLabel,
        'aria-pressed': activityActive,
        title: typeof Tooltip === 'function' ? undefined : activityLabel,
        onClick: openActivityPanel,
      },
        bellGlyph,
        activityCount > 0 && h('span', { className: 'kode-account-icon-badge', 'aria-hidden': true },
          activityCount > 99 ? '99+' : String(activityCount)))),
      wrapTip(settingsLabel, h('button', {
        type: 'button',
        className: `kode-account-icon-btn kode-account-settings-btn${props.settingsOpen ? ' is-active' : ''}`,
        'data-kode-sidebar-action': 'settings',
        'aria-label': settingsLabel,
        'aria-pressed': Boolean(props.settingsOpen),
        title: typeof Tooltip === 'function' ? undefined : settingsLabel,
        onClick: openGlobalSettings,
      }, h(IconSettingsOutlineRegular, { size: 14, 'aria-hidden': true }))))

    return h('div', { className: 'kode-account-launcher', 'data-collapsed': !wide },
      // Keep native launcher invisibly mounted so DSH native login/signout modals & effects remain alive.
      native && h('div', { className: 'kode-dsh-native-host', 'aria-hidden': !dshAccount?.loginVisible || undefined }, h(native, props)),
      h(Menu, {
        open: menuOpen,
        side: 'top',
        portal: true,
        autoFocus: true,
        items,
        onClose: () => setMenuOpen(false),
        onSelect: id => {
          setMenuOpen(false)
          if (id === 'settings') {
            if (props.openSettings) props.openSettings('general')
            else openSettings(slots, 'general')
          } else if (id === 'kode-account') openSettings(slots, 'kode-account')
          else if (id === 'check-updates') void window.kodeHost?.request?.('app-update-check')?.catch?.(() => {})
        },
        anchor: h('button', {
          type: 'button',
          className: 'kode-account-trigger',
          'data-collapsed': !wide,
          'data-signed-in': signedIn,
          'aria-label': accountLabel,
          title: accountLabel,
          'aria-haspopup': 'menu',
          'aria-expanded': menuOpen,
          onClick: () => setMenuOpen(v => !v),
        },
          h('span', { className: 'kode-account-avatar' },
            status?.account_picture
              ? h('img', { src: status.account_picture, alt: '' })
              : h('span', null, signedIn ? accountInitial(displayName) : 'K'),
            h('span', { className: `kode-account-dot kode-dot-${signedIn ? syncInfo.tone : 'off'}`, 'aria-hidden': true }),
          ),
          wide && h('span', { className: 'kode-account-copy' },
            h('span', { className: 'kode-account-name' }, signedIn ? displayName : '登录 Kode 账号'),
            h('span', { className: 'kode-account-sub' }, signedIn
              ? kodeT(syncInfo.text) + (onlineOthers > 0 ? ' · ' + kodeT('{n} 台设备在线', { n: onlineOthers }) : '')
              : '跨设备同步与远程切换'),
          ),
        ),
      }),
      h(AccountUpdateButton, { collapsed: !wide }),
      quickActions,
    )
  }

  function AccountSettingsBody() {
    const { status, loaded, error: loadError } = useKodeAccount()
    const signedIn = isKodeAccountSignedIn(status)
    const activeBackend = activeAccountBackend(status)
    const devicesSnap = useAccountDevices()

    const [relayUrl, setRelayUrl] = useState(() => {
      try { return localStorage.getItem(KODE_RELAY_STORAGE_KEY) || '' } catch { return '' }
    })
    const [supportedMethods, setSupportedMethods] = useState(['email', 'palmx', 'palm'])
    const [method, setMethod] = useState('email')
    const [email, setEmail] = useState('')
    const [code, setCode] = useState('')
    const [codeSent, setCodeSent] = useState(false)
    const [qrFlow, setQrFlow] = useState(null) // { kind: 'palmx' | 'palm' | 'bind', qr_data_url, qr_payload, state }
    const [linked, setLinked] = useState([])
    const [nameDraft, setNameDraft] = useState('')
    const [editingName, setEditingName] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')

    useEffect(() => {
      const configured = activeBackend?.server_url || status?.server_url || ''
      if (configured && !relayUrl) {
        setRelayUrl(configured)
        return
      }
      if (!relayUrl) {
        void kodeAccountFetch('/api/kode/account', { action: 'default_relay' })
          .then(res => {
            const url = String(res?.server_url ?? '').trim()
            if (url) setRelayUrl(prev => prev || url)
          })
          .catch(() => {})
      }
    }, [activeBackend?.server_url, status?.server_url])

    useEffect(() => {
      const trimmed = relayUrl.trim()
      if (signedIn || !/^https?:\/\/\S+/i.test(trimmed)) return
      let alive = true
      const timer = setTimeout(() => {
        void kodeAccountFetch('/api/kode/account', { action: 'methods', server_url: trimmed })
          .then(res => {
            if (!alive) return
            const raw = Array.isArray(res?.methods) ? res.methods : []
            const allowed = raw.filter(m => ['email', 'palmx', 'palm'].includes(m))
            if (allowed.length) {
              setSupportedMethods(allowed)
              setMethod(prev => allowed.includes(prev) ? prev : allowed[0])
            }
          })
          .catch(() => {})
      }, 250)
      return () => { alive = false; clearTimeout(timer) }
    }, [relayUrl, signedIn])

    useEffect(() => {
      if (!signedIn) { setLinked([]); return }
      void kodeAccountFetch('/api/kode/account', { action: 'linked' })
        .then(res => setLinked(Array.isArray(res?.linked) ? res.linked : []))
        .catch(() => {})
    }, [signedIn, status?.account_email])

    // Poll QR login / bind flows sequentially while active (no overlapping polls).
    useEffect(() => {
      if (!qrFlow) return
      let alive = true
      let timer = null
      const pollAction = qrFlow.kind === 'palm' ? 'palm_poll' : 'palmx_poll'
      const tick = async () => {
        try {
          const res = await kodeAccountFetch('/api/kode/account', { action: pollAction })
          if (!alive) return
          if (res?.done) {
            setQrFlow(null)
            setMessage(qrFlow.kind === 'bind' ? '已绑定 PalmX 登录方式。' : '登录成功。')
            await refreshKodeAccount()
            void refreshAccountDevices()
            if (qrFlow.kind === 'bind') {
              void kodeAccountFetch('/api/kode/account', { action: 'linked' }).then(r => setLinked(Array.isArray(r?.linked) ? r.linked : [])).catch(() => {})
            }
            return
          }
          if (res?.state === 'denied') {
            setQrFlow(null)
            setError('已在手机端拒绝登录请求。')
            return
          }
          if (res?.state === 'expired' || res?.state === 'failed' || res?.state === 'cancelled') {
            setQrFlow(null)
            setError('二维码已过期或取消，请重新生成。')
            return
          }
          if (res?.state) {
            setQrFlow(prev => prev ? { ...prev, state: res.state } : null)
          }
        } catch (err) {
          if (alive) { setQrFlow(null); setError(err.message) }
          return
        }
        if (alive) timer = setTimeout(() => { void tick() }, 1500)
      }
      timer = setTimeout(() => { void tick() }, 1500)
      return () => { alive = false; if (timer) clearTimeout(timer) }
    }, [qrFlow?.kind, qrFlow?.qr_payload])

    const saveRelayUrl = url => {
      setRelayUrl(url)
      try { if (url.trim()) localStorage.setItem(KODE_RELAY_STORAGE_KEY, url.trim()) } catch {}
    }

    const sendCode = async () => {
      if (!relayUrl.trim() || !email.trim()) { setError('请先填写中继地址和邮箱。'); return }
      setBusy(true); setError(''); setMessage('')
      try {
        saveRelayUrl(relayUrl)
        await kodeAccountFetch('/api/kode/account', { action: 'code', server_url: relayUrl.trim(), email: email.trim() })
        setCodeSent(true)
        setMessage('验证码已发送到邮箱，请查收。')
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const verifyCode = async event => {
      event?.preventDefault()
      if (!code.trim()) return
      setBusy(true); setError(''); setMessage('')
      try {
        await kodeAccountFetch('/api/kode/account', { action: 'sign_in', code: code.trim() })
        setCode(''); setCodeSent(false); setMessage('已登录 Kode 账号。')
        await refreshKodeAccount()
        void refreshAccountDevices()
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const startQr = async kind => {
      if (kind !== 'bind' && !relayUrl.trim()) { setError('请先填写中继服务地址。'); return }
      setBusy(true); setError(''); setMessage('')
      try {
        if (relayUrl.trim()) saveRelayUrl(relayUrl)
        const payload = kind === 'palm'
          ? { action: 'palm_start', server_url: relayUrl.trim() }
          : kind === 'bind'
            ? { action: 'palmx_start', purpose: 'bind' }
            : { action: 'palmx_start', server_url: relayUrl.trim(), purpose: 'sign_in' }
        const res = await kodeAccountFetch('/api/kode/account', payload)
        setQrFlow({ kind, qr_data_url: res.qr_data_url, qr_payload: res.qr_payload, state: res.state || 'pending' })
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const cancelQr = async () => {
      const kind = qrFlow?.kind
      setQrFlow(null)
      if (!kind) return
      try { await kodeAccountFetch('/api/kode/account', { action: kind === 'palm' ? 'palm_cancel' : 'palmx_cancel' }) } catch {}
    }

    const saveName = async event => {
      event?.preventDefault()
      if (!nameDraft.trim()) return
      setBusy(true); setError('')
      try {
        await kodeAccountFetch('/api/kode/account', { action: 'name', name: nameDraft.trim() })
        setEditingName(false)
        await refreshKodeAccount()
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const signOut = async () => {
      if (!activeBackend) return
      setBusy(true); setError('')
      try {
        await kodeAccountFetch('/api/kode/account', { action: 'sign_out', backend_id: activeBackend.id })
        selectAccountDevice(null)
        await refreshKodeAccount()
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const unbindPalmx = async () => {
      setBusy(true); setError('')
      try {
        await kodeAccountFetch('/api/kode/account', { action: 'palmx_unbind' })
        setLinked(prev => prev.filter(m => m !== 'palmx'))
        setMessage('已解绑 PalmX。')
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const activateBackend = async () => {
      if (!activeBackend) return
      setBusy(true); setError(''); setMessage('')
      try {
        await kodeAccountFetch('/api/kode/account', { action: 'activate', backend_id: activeBackend.id })
        setMessage('已启用 Kode 账号同步。')
        await refreshKodeAccount()
        void refreshAccountDevices()
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const displayName = kodeAccountDisplayName(status)
    const syncInfo = kodeSyncStateLabel(status)
    const methodItems = [['email', '邮箱验证码'], ['palmx', 'PalmX 扫码'], ['palm', '手机掌纹接力']]
      .filter(([id]) => supportedMethods.includes(id))
    const failure = error || loadError
    const relayHost = (() => { const url = activeBackend?.server_url || status?.server_url || ''; try { return new URL(url).host } catch { return url } })()
    const linkedMethods = linked.length ? linked : (status?.account_method ? [status.account_method] : [])
    const embeddedAction = label => kodeEmbedded() && h(Button, { size: 'sm', variant: 'outline', onClick: () => window.kodeHost?.request('open-account', { tab: 'account' }) }, label)
    const cancelButton = h(Button, { size: 'sm', variant: 'outline', onClick: () => void cancelQr() }, '取消')
    const qrBox = (alt, note) => h('div', { className: 'kode-account-qr', 'data-state': qrFlow.state === 'scanned' ? 'scanned' : 'pending' },
      h('span', { className: 'kode-account-qr-frame' },
        qrFlow.qr_data_url && h('img', { src: qrFlow.qr_data_url, alt }),
        qrFlow.state === 'scanned' && h(AccountScannedIcon, { size: 40, 'aria-hidden': true })),
      h('p', { className: 'kode-config-note', role: 'status' }, note),
      cancelButton)

    const signedOutCard = () => h('div', { className: 'kode-settings-card' },
      h(AccountRow, { title: '账号中继', note: '登录后在多台电脑与手机之间同步会话、伙伴、头像与背景' },
        h('input', { type: 'url', className: 'kode-account-input kode-account-relay', 'aria-label': '账号中继地址', value: relayUrl, placeholder: 'https://relay.example.com', onChange: e => setRelayUrl(e.target.value) })),
      h(AccountRow, { title: '登录方式' },
        h('span', { className: 'kode-account-seg', role: 'tablist', 'aria-label': '登录方式' },
          ...methodItems.map(([id, label]) => h('button', {
            key: id, type: 'button', role: 'tab', 'aria-selected': method === id,
            onClick: () => { setMethod(id); setError(''); setMessage(''); if (qrFlow) void cancelQr() },
          }, label)))),
      method === 'email' && h('form', { className: 'kode-account-form', onSubmit: verifyCode },
        h(AccountRow, { title: '邮箱' },
          h('input', { type: 'email', className: 'kode-account-input', 'aria-label': '邮箱', value: email, placeholder: 'name@example.com', disabled: busy, onChange: e => setEmail(e.target.value) }),
          h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: busy || !email.trim() || !relayUrl.trim(), onClick: () => void sendCode() }, codeSent ? '重新发送' : '发送验证码')),
        codeSent && h(AccountRow, { title: '验证码', note: failure ? '' : kodeT('已发送到 {name}', { name: email.trim() }), error: failure },
          h('input', { className: 'kode-account-input kode-account-code', 'aria-label': '验证码', inputMode: 'numeric', autoComplete: 'one-time-code', value: code, placeholder: '6 位验证码', disabled: busy, onChange: e => setCode(e.target.value) }),
          h(Button, { type: 'submit', size: 'sm', variant: 'primary', disabled: busy || !code.trim() }, busy ? '登录中…' : '登录'))),
      method !== 'email' && (qrFlow && qrFlow.kind !== 'bind'
        ? qrBox('登录二维码', qrFlow.state === 'scanned' ? '已扫码，请在手机上确认登录' : (method === 'palm' ? '用 Kode 手机 App 扫码，并在手机上完成掌纹验证' : '用 PalmX 扫码确认登录'))
        : h(AccountRow, { title: method === 'palm' ? '掌纹接力' : 'PalmX 扫码', note: method === 'palm' ? '用已登录的手机 App 扫码，掌纹验证后此电脑自动登录' : '用 PalmX 扫码登录，无需验证码' },
            embeddedAction('在 Kode 窗口登录'),
            h(Button, { size: 'sm', variant: 'primary', disabled: busy || !relayUrl.trim(), onClick: () => void startQr(method) }, '生成二维码'))),
      failure && !(method === 'email' && codeSent) && h(AccountError, { text: failure, standalone: true }))

    const signedInCard = () => h('div', { className: 'kode-settings-card' },
      h(AccountRow, {
        lead: h('span', { className: 'kode-account-avatar kode-account-avatar-lg', 'aria-hidden': true },
          status?.account_picture ? h('img', { src: status.account_picture, alt: '' }) : accountInitial(displayName)),
        title: editingName
          ? h('form', { className: 'kode-account-inline-field', onSubmit: saveName },
              h('input', { className: 'kode-account-input', 'aria-label': '显示名称', value: nameDraft, autoFocus: true, placeholder: '显示名称', onChange: e => setNameDraft(e.target.value) }),
              h(Button, { type: 'submit', size: 'sm', variant: 'primary', disabled: busy || !nameDraft.trim() }, '保存'),
              h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: () => setEditingName(false) }, '取消'))
          : [displayName || 'Kode 用户', h(SettingsTag, { key: 'sync', tone: syncTones[syncInfo.tone] ?? 'kind' }, syncInfo.text)],
        note: [status?.account_email, relayHost].filter(Boolean).join(' · '),
        error: failure || status?.last_error,
      },
        !editingName && embeddedAction('在 Kode 窗口管理'),
        !editingName && h(Button, { size: 'sm', variant: 'outline', onClick: () => { setNameDraft(displayName); setEditingName(true) } }, '修改名称'),
        !editingName && h(Button, { size: 'sm', variant: 'outline', className: 'kode-account-danger', disabled: busy, onClick: () => void signOut() }, '退出登录')),
      activeBackend && activeBackend.active === false && h(AccountRow, {
        title: ['账号同步', h(SettingsTag, { key: 'off', tone: 'warning' }, '未启用')],
        note: '此电脑已登录但未参与同步，其他设备看不到它',
      }, h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void activateBackend() }, '启用同步')),
      h(AccountRow, {
        title: '登录方式',
        note: linkedMethods.length ? h('span', { className: 'kode-account-tags' }, ...linkedMethods.map(id => h(SettingsTag, { key: id, tone: 'kind' }, accountMethodLabels[id] ?? id))) : '默认',
      }, linked.includes('palmx')
        ? h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void unbindPalmx() }, '解绑 PalmX')
        : h(Button, { size: 'sm', variant: 'outline', disabled: busy || qrFlow?.kind === 'bind', onClick: () => void startQr('bind') }, '绑定 PalmX')),
      qrFlow?.kind === 'bind' && qrBox('PalmX 绑定二维码', qrFlow.state === 'scanned' ? '已扫码，请在手机上确认绑定' : '用 PalmX 扫码完成绑定'))

    const devices = devicesSnap.devices
    const deviceRow = device => {
      const isSelf = device.device_id === devicesSnap.selfDeviceId
      const online = isSelf || Boolean(device.online)
      const viewing = isSelf ? !devicesSnap.activeDeviceId : devicesSnap.activeDeviceId === device.device_id
      return h(AccountRow, {
        key: device.device_id,
        lead: h('span', { className: 'kode-account-device-icon', 'aria-hidden': true }, h(AccountComputerIcon), h('i', { 'data-online': online ? '' : undefined })),
        title: [device.name || device.device_id, isSelf && h(SettingsTag, { key: 'self', tone: 'kind' }, '此设备'), viewing && h(SettingsTag, { key: 'viewing', tone: 'info' }, '正在查看')],
        note: isSelf ? '' : online ? '在线' : '离线',
        'data-device': device.device_id,
      }, !viewing && h(Button, { size: 'sm', variant: 'outline', disabled: !online, onClick: () => selectAccountDevice(isSelf ? null : device.device_id) }, isSelf ? '切回此设备' : '查看'))
    }
    const devicesBody = () => {
      // Until the first device read settles (it starts an effect later), the list is unknown, not "only this computer".
      // Rows go straight into the card (no wrapper) so its row borders match the loaded list.
      if ((devicesSnap.loading || !devicesSnap.loaded) && devices.length === 0) return [h(LoadingStatus, { key: 'status', label: '正在读取账号下的设备' }), ...deviceSkeletons()]
      if (devices.length === 0) return h(AccountRow, {
        lead: h('span', { className: 'kode-account-device-icon', 'aria-hidden': true }, h(AccountComputerIcon), h('i', { 'data-online': '' })),
        title: [devicesSnap.selfDeviceName || '此电脑', h(SettingsTag, { key: 'self', tone: 'kind' }, '此设备')],
        note: kodeT('暂无其他节点，连接 SSH、直连或同步服务后即可切换'),
      })
      return devices.map(deviceRow)
    }

    // Until the first status read, neither card is true: hold the signed-in shape (the common case after
    // the first sign-in, remembered locally) instead of flashing 未登录 and then inserting the device group.
    useEffect(() => { if (loaded) rememberAccountSignedIn(signedIn) }, [loaded, signedIn])
    // The device list's last length sizes its placeholder, so a two-device account does not grow a row on arrival.
    // The skeleton has one row for this device plus one per remote node.
    useEffect(() => { if (signedIn && devicesSnap.loaded && !devicesSnap.loading && !devicesSnap.error) rememberAccountDeviceRows(devices.length + 1) }, [signedIn, devicesSnap.loaded, devicesSnap.loading, devicesSnap.error, devices.length])
    const expectSignedIn = !loaded && accountSignedInHint()
    // `actions` are the row's fixed button labels when the shape is known (disabled, out of the tab order) so a
    // narrow window wraps them exactly like the loaded row; otherwise one button-sized block.
    const accountRowSkeleton = (key, lead, actions, note = true) => h('div', { className: 'kode-integration-row kode-account-row kode-skeleton-row', key, 'aria-hidden': true },
      h('span', { className: 'kode-account-row-main' }, lead,
        h('span', { className: 'kode-account-row-copy' }, h('strong', null, h(SkeletonBar, { width: '6em' })), note && h('p', { className: 'kode-config-note' }, h(SkeletonBar, { width: '12em' })))),
      h('span', { className: 'kode-account-actions' }, ...(actions
        ? actions.filter(Boolean).map(label => h(Button, { key: label, size: 'sm', variant: 'outline', disabled: true, tabIndex: -1 }, label))
        : [h('span', { key: 'control', className: 'kode-skeleton-control', 'data-control': 'button' })])))
    // In a list, this device's row has no note and no action; a lone device keeps its hint line.
    const deviceSkeletons = (rows = accountDeviceRowsHint()) => Array.from({ length: rows }, (_, index) => rows > 1 && index === 0
      ? accountRowSkeleton('device-self', h('span', { className: 'kode-account-device-icon' }, h(AccountComputerIcon)), [], false)
      : accountRowSkeleton('device-' + index, h('span', { className: 'kode-account-device-icon' }, h(AccountComputerIcon)), rows > 1 ? undefined : []))
    return h('div', { className: 'kode-account-settings' },
      h(AccountUpdateButton, { expanded: true }),
      h('section', { className: 'kode-settings-group', 'data-account-group': 'kode' },
        h(SettingsTitle, { icon: AccountUserIcon }, 'Kode 账号', loaded && !signedIn && h(SettingsTag, { tone: 'kind' }, '未登录')),
        !loaded ? h('div', { className: 'kode-settings-card kode-skeleton', 'aria-busy': true },
          h(LoadingStatus, { label: '正在读取 Kode 账号' }),
          accountRowSkeleton('profile', h('span', { className: 'kode-account-avatar kode-account-avatar-lg kode-skeleton-avatar' }),
            expectSignedIn && [kodeEmbedded() && '在 Kode 窗口管理', '修改名称', '退出登录']),
          accountRowSkeleton('methods', null, expectSignedIn && ['绑定 PalmX']))
        : signedIn ? signedInCard() : signedOutCard()),

      expectSignedIn && h('section', { className: 'kode-settings-group', 'data-account-group': 'devices', 'aria-hidden': true },
        h(SettingsTitle, {
          icon: AccountComputerIcon,
          action: h(Button, { size: 'sm', variant: 'ghost', className: 'kode-account-refresh', disabled: true, tabIndex: -1 }, h(AccountRefreshIcon, { size: 14, 'aria-hidden': true })),
        }, kodeT('关联设备')),
        h('div', { className: 'kode-settings-card kode-skeleton' }, ...deviceSkeletons())),

      signedIn && h('section', { className: 'kode-settings-group', 'data-account-group': 'devices' },
        h(SettingsTitle, {
          icon: AccountComputerIcon,
          action: h(Tooltip, { label: '刷新设备', side: 'left', delayMs: 350, portal: true },
            h(Button, { size: 'sm', variant: 'ghost', className: 'kode-account-refresh', 'aria-label': '刷新设备', disabled: devicesSnap.loading, onClick: () => void refreshAccountDevices() },
              h(AccountRefreshIcon, { size: 14, className: devicesSnap.loading ? 'kode-spin' : undefined, 'aria-hidden': true }))),
        }, kodeT('关联设备')),
        h('div', { className: 'kode-settings-card', 'aria-busy': (devicesSnap.loading || !devicesSnap.loaded) && devices.length === 0 ? true : undefined },
          devicesBody(),
          devicesSnap.error && h(AccountError, { text: devicesSnap.error, standalone: true }))),

      message && h('p', { className: 'kode-account-ok', role: 'status' }, h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }), message),
    )
  }
  // Older primitives builds may lack some glyphs; fall back to ones every supported build ships.
  const AccountUserIcon = IconUserOutlineRegular ?? IconUsersOutlineRegular
  const AccountRefreshIcon = IconRefreshOutlineRegular ?? IconLoadingOutlineRegular

  const AccountScannedIcon = IconCheckCircleOutlineRegular ?? IconCheckOutlineRegular
  const accountMethodLabels = { email: '邮箱验证码', palmx: 'PalmX', palm: '手机掌纹接力' }
  const syncTones = { online: 'success', warn: 'warning', error: 'error', idle: 'kind' }
  function AccountComputerIcon({ size = 16 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 1.75, y: 2.5, width: 12.5, height: 8.5, rx: 1 }), h('path', { d: 'M5.5 13.5h5M8 11v2.5' }))
  }
  function AccountError({ text, standalone = false }) {
    return text ? h('p', { className: `kode-account-error${standalone ? ' is-standalone' : ''}`, role: 'alert' }, h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }), text) : null
  }
  // One settings row: optional leading tile, a title line (text + tags), a note and an inline error on the left; actions on the right.
  const ACCOUNT_SIGNED_IN_HINT = 'kode.account.signed-in:v1'
  function accountSignedInHint() { try { return localStorage.getItem(ACCOUNT_SIGNED_IN_HINT) === '1' } catch { return false } }
  function rememberAccountSignedIn(value) { try { localStorage.setItem(ACCOUNT_SIGNED_IN_HINT, value ? '1' : '0') } catch {} }
  const ACCOUNT_DEVICE_ROWS_HINT = 'kode.account.device-rows:v1'
  // One row for a lone device (its own note row) or one per device, capped so a stale count never towers.
  function accountDeviceRowsHint() { try { const value = Number(localStorage.getItem(ACCOUNT_DEVICE_ROWS_HINT)); return Number.isInteger(value) && value > 0 ? Math.min(value, 4) : 1 } catch { return 1 } }
  function rememberAccountDeviceRows(count) { try { localStorage.setItem(ACCOUNT_DEVICE_ROWS_HINT, String(Math.max(1, count))) } catch {} }
  function AccountRow({ lead, title, note, error, children, ...props }) {
    const actions = (Array.isArray(children) ? children : [children]).filter(Boolean)
    return h('div', { className: 'kode-integration-row kode-account-row', ...props },
      h('span', { className: 'kode-account-row-main' },
        lead,
        h('span', { className: 'kode-account-row-copy' },
          title != null && h('strong', null, ...(Array.isArray(title) ? title.filter(Boolean) : [title])),
          note ? h('p', { className: 'kode-config-note' }, note) : null,
          h(AccountError, { text: error }))),
      actions.length > 0 && h('span', { className: 'kode-account-actions' }, ...actions))
  }

  function getTransportHostId(hostState) {
    return hostState?.current ?? (typeof transport !== 'undefined' ? transport?.current : undefined) ?? 'local'
  }

  function isRemoteDeviceScope(devicesSnap = devicesSnapshot, hostState = undefined) {
    return Boolean(devicesSnap?.activeDeviceId) || getTransportHostId(hostState) !== 'local'
  }

  const DEFAULT_TRANSPORT_HOST_STATE = Object.freeze({ current: 'local', switching: false })
  const fallbackTransportHostStates = new Map([['local', DEFAULT_TRANSPORT_HOST_STATE]])
  function getFallbackTransportHostState(current) {
    const key = current ?? 'local'
    let cached = fallbackTransportHostStates.get(key)
    if (!cached) {
      cached = Object.freeze({ current: key, switching: false })
      fallbackTransportHostStates.set(key, cached)
    }
    return cached
  }
  const subscribeTransportHostState = fn => (
    typeof transport !== 'undefined' && typeof transport?.subscribe === 'function'
      ? transport.subscribe(fn)
      : emptyAvatarSubscribe(fn)
  )
  const getTransportHostStateSnapshot = () => (
    typeof transport !== 'undefined'
      ? (transport?.getSnapshot?.() ?? getFallbackTransportHostState(transport?.current))
      : DEFAULT_TRANSPORT_HOST_STATE
  )
  function useTransportHostState() {
    return useSyncExternalStore(subscribeTransportHostState, getTransportHostStateSnapshot)
  }

  function pairedHost(device, hosts) {
    if (!device) return undefined
    const remoteHosts = hosts.filter(host => host.id !== 'local')
    return remoteHosts.find(host => host.id === device.device_id || host.node_id === device.device_id)
      ?? remoteHosts.find(host => (device.transport === 'ssh' || device.transports?.ssh) && host.name === device.name)
  }

  function closeLocalRemoteView() {
    if (devicesSnapshot.activeDeviceId || sharedTarget?.kind !== 'remote-device') return
    conversationRequests.cancel()
    clearRemoteSessionDiag()
    showShared(null)
  }

  async function returnToLocalDevice() {
    closeLocalRemoteView()
    if (devicesSnapshot.activeDeviceId) selectAccountDevice(null)
    if (typeof transport !== 'undefined' && transport && (transport.current ?? 'local') !== 'local') {
      await switchHost('local')
    }
  }

  function SidebarSessionActions({ children, wide = true }) {
    const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
    const hostState = useTransportHostState()
    const sshRemote = !snap.activeDeviceId && getTransportHostId(hostState) !== 'local'
    const isRemote = Boolean(snap.activeDeviceId || sshRemote)
    return h('div', {
      className: 'kode-sidebar-session-actions',
      'data-collapsed': !wide,
      'data-device-scope': isRemote ? 'remote' : 'local',
      'data-transport-scope': sshRemote ? 'ssh' : 'local',
    }, h(DeviceSwitcherBar, { wide }), !isRemote && children)
  }

  // Which connection a node uses; preferred_transport wins, transports is the
  // fallback for offline nodes that still have a known identity.
  function nodeTransportLabel(device) {
    const t = device.transports ?? {}
    if (device.transport === 'cloud') return t.cloud?.kind === 'sync_server' ? kodeT('同步服务') : kodeT('Kode 账号')
    if (device.transport === 'ssh') return kodeT('SSH 连接')
    if (device.transport === 'direct') return kodeT('直连')
    if (t.cloud?.kind === 'sync_server') return kodeT('同步服务')
    if (t.cloud?.kind === 'account_relay') return kodeT('Kode 账号')
    if (t.ssh) return kodeT('SSH 连接')
    if (t.direct) return kodeT('直连')
    return ''
  }

  // Compact node/device switcher bar rendered at the top of the DSH sidebar.
  function DeviceSwitcherBar({ wide = true }) {
    const devicesSnap = useAccountDevices()
    const hostState = useTransportHostState()
    const workspaceDir = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const [open, setOpen] = useState(false)
    const [switchError, setSwitchError] = useState('')
    const otherDevices = devicesSnap.devices.filter(d => d.device_id !== devicesSnap.selfDeviceId)
    const activeRemote = devicesSnap.activeDeviceId ? activeDirectoryDevice(devicesSnap) : null
    const transportHostId = getTransportHostId(hostState)
    const transportSwitching = Boolean(hostState?.switching)
    const knownHosts = [
      ...(workspaceDir?.hosts ?? []),
      ...(typeof projectHostsCache === 'object' && Array.isArray(projectHostsCache?.hosts) ? projectHostsCache.hosts : []),
    ]
    const knownHostById = new Map()
    for (const row of knownHosts) {
      if (row?.id && !knownHostById.has(row.id)) knownHostById.set(row.id, row)
    }
    const allKnownHosts = [...knownHostById.values()]
    const activeSshHost = !activeRemote && transportHostId !== 'local'
      ? (knownHostById.get(transportHostId) ?? { id: transportHostId, name: transportHostId, status: 'online' })
      : null
    const isRemote = Boolean(activeRemote || activeSshHost)
    const matchedSshNode = activeSshHost
      ? otherDevices.find(d => pairedHost(d, [activeSshHost]))
      : null
    const pairedHostIds = new Set(
      otherDevices.map(d => pairedHost(d, allKnownHosts)?.id).filter(Boolean),
    )
    const standaloneSshHosts = allKnownHosts.filter(row => row.id !== 'local' && !pairedHostIds.has(row.id))
    if (activeSshHost && !matchedSshNode && !standaloneSshHosts.some(row => row.id === activeSshHost.id)) {
      standaloneSshHosts.push(activeSshHost)
    }
    const state = activeRemote
      ? activeDeviceState(devicesSnap)
      : activeSshHost
        ? (transportSwitching ? 'switching'
          : activeSshHost.status === 'offline' ? 'offline'
            : activeSshHost.status === 'connecting' ? 'syncing'
              : 'online')
        : transportSwitching ? 'switching' : 'ready'
    const directoryErrors = [switchError, devicesSnap.error, ...devicesSnap.sourceErrors.map(error =>
      `${kodeT(error.source === 'account_relay' ? 'Kode 账号' : '同步服务')} · ${kodeT(deviceStateLabel[error.code] || deviceStateLabel.degraded)}`)].filter(Boolean)

    if (!otherDevices.length && !standaloneSshHosts.length && !isRemote && !directoryErrors.length) return null

    const selfName = devicesSnap.selfDeviceName
    const localLabel = selfName ? kodeT('此设备 · {name}', { name: selfName }) : kodeT('此设备')
    const label = activeRemote?.name ?? activeSshHost?.name ?? localLabel
    const activeTransportTag = activeRemote ? nodeTransportLabel(activeRemote) : activeSshHost ? kodeT('SSH 连接') : ''
    const selectedId = activeRemote
      ? activeRemote.device_id
      : activeSshHost
        ? (matchedSshNode?.device_id ?? `__ssh__:${activeSshHost.id}`)
        : '__local__'
    const menuItems = [
      { id: '__local__', label: localLabel, icon: h('span', { className: 'kode-account-dot kode-dot-online' }) },
      ...otherDevices.map(d => ({
        id: d.device_id,
        label: h('span', { className: 'kode-device-switcher-item' },
          h('span', null, d.online ? d.name || d.device_id : kodeT('{name}（离线）', { name: d.name || d.device_id })),
          h('span', { className: 'kode-device-transport-tag' }, nodeTransportLabel(d))),
        icon: deviceStateDot(d.device_id === devicesSnap.activeDeviceId || (matchedSshNode && d.device_id === matchedSshNode.device_id) ? state : directoryDeviceState(d, devicesSnap)),
        disabled: !d.online && d.device_id !== devicesSnap.activeDeviceId && !(matchedSshNode && d.device_id === matchedSshNode.device_id),
      })),
      ...standaloneSshHosts.map(row => {
        const isCurrent = Boolean(activeSshHost && activeSshHost.id === row.id)
        const hostStateTone = isCurrent
          ? state
          : row.status === 'offline' ? 'offline' : row.status === 'connecting' ? 'syncing' : 'online'
        return {
          id: `__ssh__:${row.id}`,
          label: h('span', { className: 'kode-device-switcher-item' },
            h('span', null, row.name || row.id),
            h('span', { className: 'kode-device-transport-tag' }, kodeT('SSH 连接'))),
          icon: deviceStateDot(hostStateTone),
        }
      }),
      ...directoryErrors.map((errLabel, index) => ({ id: `__directory_error_${index}`, label: errLabel, disabled: true })),
    ]

    return h('div', {
      className: 'kode-device-switcher',
      'data-remote': Boolean(isRemote),
      'data-remote-kind': activeRemote ? 'device' : activeSshHost ? 'ssh' : 'local',
      'data-collapsed': !wide,
    },
      isRemote && wide && h('button', {
        type: 'button',
        className: 'kode-device-return-btn',
        'data-kode-return-local': 'true',
        title: kodeT('返回此设备'),
        'aria-label': kodeT('返回此设备'),
        disabled: transportSwitching,
        onClick: () => { void returnToLocalDevice().catch(() => {}) },
      }, h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M10 3.5 5.5 8l4.5 4.5' }))),
      h(Menu, {
        open,
        portal: true,
        selectedId,
        items: menuItems,
        footer: [
          { id: '__refresh__', label: '刷新设备列表' },
          { id: '__manage__', label: '账号与设备设置…' },
        ],
        onClose: () => setOpen(false),
        onSelect: async id => {
          setOpen(false)
          setSwitchError('')
          if (id === '__refresh__') { void refreshAccountDevices({ restart: true }); return }
          if (id === '__manage__') {
            openSettings(avatarContext.slots, 'kode-account')
            return
          }
          if (id === '__local__') {
            void returnToLocalDevice().catch(() => {})
            return
          }
          if (typeof id === 'string' && id.startsWith('__ssh__:')) {
            const targetHostId = id.slice('__ssh__:'.length)
            if (activeSshHost && activeSshHost.id === targetHostId) return
            try {
              closeLocalRemoteView()
              selectAccountDevice(null)
              await switchHost(targetHostId)
            } catch (error) { setSwitchError(error.message) }
            return
          }
          if (activeSshHost && matchedSshNode && id === matchedSshNode.device_id) return
          const device = otherDevices.find(row => row.device_id === id)
          const host = pairedHost(device, allKnownHosts)
          if (!host) { selectAccountDevice(id); return }
          try {
            closeLocalRemoteView()
            selectAccountDevice(null)
            await switchHost(host.id)
          } catch (error) { setSwitchError(error.message) }
        },
        anchor: h('button', {
          type: 'button',
          className: 'kode-device-switcher-btn',
          title: isRemote
            ? [kodeT('正在查看远端设备：{name}', { name: label }), activeTransportTag].filter(Boolean).join(' · ')
            : kodeT('切换其他节点与设备'),
          'aria-label': [label, activeTransportTag, kodeT(deviceStateLabel[state])].filter(Boolean).join(' · '),
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          disabled: transportSwitching,
          onClick: () => setOpen(v => !v),
        },
          deviceStateDot(state),
          wide && h('span', { className: 'kode-device-switcher-label' }, label),
          !wide && isRemote && activeTransportTag && h('span', { className: 'kode-device-transport-tag' }, activeTransportTag),
          wide && h(IconChevronDownOutlineRegular, { size: 12, className: 'kode-device-switcher-chevron', 'aria-hidden': true }),
        ),
      }),
    )
  }

  function remoteSessionLeaf(cwd) {
    const raw = String(cwd ?? '').trim().replace(/\\/g, '/')
    if (!raw) return '工作区'
    const parts = raw.split('/').filter(Boolean)
    return parts.length ? parts[parts.length - 1] : raw
  }

  function remoteSessionProfile(s) {
    return {
      type: s?.backend_key || 'custom',
      avatar: s?.avatar_id ? { id: s.avatar_id } : null,
    }
  }

  function remoteBannerInlineStyle(library, s) {
    const banner = botBannerStyle(library, { avatar: s?.avatar_id, banner: s?.banner })
    if (!banner) return undefined
    if (banner.kind === 'gradient') return { backgroundImage: banner.css }
    if (banner.kind === 'image') return { backgroundImage: `linear-gradient(90deg, rgba(14,16,22,.82), rgba(14,16,22,.66)), url("${banner.url}")`, backgroundSize: 'cover', backgroundPosition: 'center' }
    return undefined
  }

  // Remote-scoped session creation trigger (only rendered inside an active remote view).
  function RemoteSessionCreate({ devices, compact = false, sidebar = false }) {
    const [open, setOpen] = useState(false)
    const trigger = sidebar
      ? h('button', {
          type: 'button',
          className: 'kode-remote-new-session-btn',
          'data-kode-remote-create': 'true',
          title: kodeT('新建远端会话'),
          'aria-label': kodeT('新建远端会话'),
          onClick: () => setOpen(true),
        },
          h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, '新建远端会话'))
      : h(Button, { size: 'sm', variant: 'outline', title: kodeT('新建远端会话'), 'aria-label': kodeT('新建远端会话'), onClick: () => setOpen(true) }, compact ? '+' : '新建远端会话')
    return h(React.Fragment, null,
      trigger,
      open && h(RemoteSessionForm, { devices, onClose: () => setOpen(false) }))
  }

  function RemoteSessionForm({ devices, initialPath = '', onClose }) {
    const [id, setId] = useState(devices[0].device_id)
    const device = devices.find(row => row.device_id === id) ?? devices[0]
    return h(RemoteSessionFields, { key: device.device_id, device, devices, setId, initialPath, onClose })
  }

  function RemoteSessionFields({ device, devices, setId, initialPath, onClose }) {
    const [workspaces, setWorkspaces] = useState([])
    const [backends, setBackends] = useState([])
    const [cwd, setCwd] = useState(initialPath)
    const [backend, setBackend] = useState('')
    const [prompt, setPrompt] = useState('')
    const [loading, setLoading] = useState(true)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    useEffect(() => {
      const controller = new AbortController()
      void Promise.allSettled(['workspaces', 'backends'].map(path =>
        kodeAccountFetch(nodeApiPath(device, path), undefined, controller.signal))).then(([projects, agents]) => {
        if (controller.signal.aborted) return
        const paths = (projects.value?.workspaces ?? []).filter(row => row.path)
        const choices = agents.value?.backends ?? []
        setWorkspaces(paths)
        setBackends(choices)
        setCwd(initialPath || paths[0]?.path || '')
        setBackend(choices.find(row => row.key === agents.value?.default_backend_key)?.key ?? choices[0]?.key ?? '')
        setLoading(false)
      })
      return () => controller.abort()
    }, [device.device_id, initialPath])

    const create = async () => {
      setBusy(true)
      setError('')
      try {
        const session = await kodeAccountFetch(nodeApiPath(device), { cwd: cwd.trim(), backend_key: backend.trim(), prompt: prompt.trim() })
        if (!((typeof session.id === 'string' && session.id) || Number.isSafeInteger(session.id))) {
          throw new Error(kodeT('远端会话目录响应无效'))
        }
        const opened = { ...session, cwd: session.cwd ?? cwd.trim(), backend_key: session.backend_key ?? backend.trim() }
        closeKodePanel?.()
        if (devicesSnapshot.activeDeviceId === device.device_id) {
          const exists = devicesSnapshot.sessions.some(row => row.id === opened.id)
          if (!exists) {
            publishDevices({
              ...devicesSnapshot,
              sessions: [opened, ...devicesSnapshot.sessions],
              sessionState: 'online',
              sessionError: '',
            })
          }
          openRemoteDeviceSession(device.device_id, opened.id, opened)
          void loadRemoteSessions(device)
        } else {
          openRemoteDeviceSession(device.device_id, opened.id, opened)
          if (typeof refreshWorkspaceDirectory === 'function') void refreshWorkspaceDirectory({ invalidated: true })
        }
        onClose()
      } catch (failure) { setError(failure.message) } finally { setBusy(false) }
    }
    const field = (label, input) => h('label', { className: 'kode-field' }, label, input)
    return h(Modal, { open: true, title: '新建远端会话', closeLabel: '关闭', className: 'kode-project-dialog',
      onClose: () => { if (!busy) onClose() }, footer: h(React.Fragment, null,
        h(Button, { disabled: busy, onClick: onClose }, '取消'),
        h(Button, { variant: 'primary', disabled: busy || loading || !cwd.trim() || !backend.trim() || !prompt.trim(), onClick: create }, '创建并进入')) },
      devices.length > 1
        ? field('主机', h('select', { value: device.device_id, disabled: busy, onChange: event => setId(event.target.value) },
            ...devices.map(row => h('option', { key: row.device_id, value: row.device_id }, row.name))))
        : h('div', { className: 'kode-remote-form-host' },
            deviceStateDot(device.online ? 'online' : 'offline'),
            h('strong', null, device.name || device.device_id),
            nodeTransportLabel(device) && h('span', { className: 'kode-device-transport-tag' }, nodeTransportLabel(device))),
      loading && h(LoadingStatus, { label: '加载中…' }),
      workspaces.length > 0 && field('工作区', h('select', { disabled: busy, value: cwd, onChange: event => setCwd(event.target.value) },
        !workspaces.some(row => row.path === cwd) && h('option', { value: cwd }, cwd),
        ...workspaces.map(row => h('option', { key: row.path, value: row.path }, row.title || row.path)))),
      field('工作目录', h('input', { value: cwd, disabled: busy || loading, onChange: event => setCwd(event.target.value) })),
      field('选择 Agent', backends.length
        ? h('select', { value: backend, disabled: busy, onChange: event => setBackend(event.target.value) },
          ...backends.map(row => h('option', { key: row.key, value: row.key }, row.display_name || row.key)))
        : h('input', { value: backend, disabled: busy || loading, onChange: event => setBackend(event.target.value) })),
      field('首条消息', h('textarea', { value: prompt, disabled: busy, onChange: event => setPrompt(event.target.value) })),
      h(Failure, { text: error }))
  }

  function RemoteDeviceSidebar({ device, wide = true }) {
    const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
    const { sessions, sessionError: error } = snap
    const state = activeDeviceState(snap)
    const available = directoryDeviceState(device, snap) === 'online'
    const activeTarget = useSyncExternalStore(sharedStore.subscribe, sharedStore.getSnapshot)
    const library = useAvatarLibrary(sessions.some(s => Boolean(s.avatar_id || s.banner)))

    useEffect(() => {
      if (!available) return
      let stopped = false, timer
      const load = async () => {
        await loadRemoteSessions(device)
        if (!stopped) timer = setTimeout(load, 5000)
      }
      void load()
      return () => {
        stopped = true
        clearTimeout(timer)
        if (devicesSnapshot.activeDeviceId === device.device_id) sidebarRequests.cancel()
      }
    }, [device.device_id, available])

    const botGroups = useMemo(() => {
      const byBot = new Map()
      for (const s of sessions) {
        if (!s.bot_id) continue
        if (!byBot.has(s.bot_id)) byBot.set(s.bot_id, [])
        byBot.get(s.bot_id).push(s)
      }
      return [...byBot.entries()].map(([botId, list]) => {
        const primary = list.find(r => r.bot_kind === 'main') ?? list[0]
        return { botId, primary, sessions: list }
      })
    }, [sessions])

    const groupedWorkspaces = useMemo(() => {
      const botIds = new Set(botGroups.flatMap(g => g.sessions.map(s => s.id)))
      const map = new Map()
      for (const s of sessions) {
        if (botIds.has(s.id)) continue
        const key = String(s.cwd || '__unset__')
        if (!map.has(key)) map.set(key, { key, leaf: remoteSessionLeaf(s.cwd), items: [] })
        map.get(key).items.push(s)
      }
      return [...map.values()]
    }, [sessions, botGroups])

    const openRemoteSession = session => {
      closeKodePanel?.()
      openRemoteDeviceSession(device.device_id, session.id)
    }

    if (!wide) {
      return h('div', { className: 'kode-remote-sidebar-compact', 'data-device-scope': 'remote' },
        h(Button, { size: 'sm', variant: 'outline', title: kodeT('返回此设备'), 'aria-label': kodeT('返回此设备'), 'data-kode-return-local': 'true', onClick: () => { void returnToLocalDevice().catch(() => {}) } }, '←'),
        ...sessions.slice(0, 12).map(s => {
          const selected = activeTarget?.kind === 'remote-device' && activeTarget.deviceId === device.device_id && activeTarget.sessionId === s.id
          const label = s.bot_name || s.title || s.backend_key
          return h('button', {
            key: s.id,
            type: 'button',
            title: label,
            className: `kode-remote-compact-item${selected ? ' is-active' : ''}`,
            onClick: () => openRemoteSession(s),
          }, h(AgentAvatar, { profile: remoteSessionProfile(s), size: 22, status: s.status === 'busy' ? 'running' : 'idle' }))
        }),
      )
    }

    const busySync = state === 'switching' || state === 'syncing'
    const showStatusEmpty = state !== 'online' || !sessions.length
    const transportText = nodeTransportLabel(device)
    const statusSummary = [transportText, kodeT(deviceStateLabel[state])].filter(Boolean).join(' · ')
    return h('div', { className: 'kode-remote-device-sidebar', 'data-device-scope': 'remote', 'data-remote-kind': 'device' },
      h('div', { className: 'kode-remote-device-banner', 'data-state': state },
        h('div', { className: 'kode-remote-device-banner-title' },
          deviceStateDot(state),
          h('span', { className: 'kode-remote-device-state-text' }, statusSummary),
          state === 'online' && sessions.length > 0 && h('span', { className: 'kode-remote-count-badge' }, String(sessions.length)),
        ),
        h('div', { className: 'kode-remote-device-banner-actions' },
          h('button', {
            type: 'button',
            className: 'kode-remote-icon-btn',
            title: kodeT('重试'),
            'aria-label': kodeT('重试'),
            disabled: busySync,
            onClick: () => void retryRemoteDevice(),
          }, h(AccountRefreshIcon, { size: 13, className: busySync ? 'kode-spin' : undefined, 'aria-hidden': true })),
        ),
      ),
      state === 'online' && h(RemoteSessionCreate, { devices: [device], sidebar: true }),
      error && h(Failure, { text: error }),
      showStatusEmpty && h('p', { className: 'kode-config-note kode-remote-empty', role: 'status' }, state === 'online' ? '该设备暂无活跃会话。' : deviceStateLabel[state]),
      botGroups.length > 0 && h('div', { className: 'kode-remote-group' },
        h('div', { className: 'kode-remote-group-head' }, '伙伴', h('span', null, botGroups.length)),
        ...botGroups.map(({ primary: s, sessions: list }) => {
          const selected = activeTarget?.kind === 'remote-device' && activeTarget.deviceId === device.device_id && list.some(r => r.id === activeTarget.sessionId)
          const busy = list.some(r => r.status === 'busy')
          return h('button', {
            key: s.id, type: 'button',
            className: `kode-remote-session-row${selected ? ' is-active' : ''}`,
            style: remoteBannerInlineStyle(library, s),
            onClick: () => openRemoteSession(s),
          },
            h(AgentAvatar, { profile: remoteSessionProfile(s), size: 22, status: busy ? 'running' : 'idle' }),
            h('span', { className: 'kode-remote-session-copy' },
              h('strong', null, s.bot_name || s.title || s.backend_key),
              h('small', null, s.bot_tagline || s.model || s.backend_key),
            ),
            list.length > 1 && h('span', { className: 'kode-pill' }, String(list.length)),
          )
        }),
      ),
      ...groupedWorkspaces.map(group => h('div', { key: group.key, className: 'kode-remote-group' },
        h('div', { className: 'kode-remote-group-head' },
          h(IconFolderCloseRegular, { size: 13 }),
          h('span', { className: 'kode-remote-group-name' }, group.leaf),
          h('span', null, group.items.length),
        ),
        ...group.items.map(s => {
          const selected = activeTarget?.kind === 'remote-device' && activeTarget.deviceId === device.device_id && activeTarget.sessionId === s.id
          return h('button', {
            key: s.id, type: 'button',
            className: `kode-remote-session-row${selected ? ' is-active' : ''}`,
            style: remoteBannerInlineStyle(library, s),
            onClick: () => openRemoteSession(s),
          },
            h(AgentAvatar, { profile: remoteSessionProfile(s), size: 20, status: s.status === 'busy' ? 'running' : 'idle' }),
            h('span', { className: 'kode-remote-session-copy' },
              h('strong', null, s.title || s.backend_key),
              h('small', null, [s.bot_name, s.model || s.backend_key].filter(Boolean).join(' · ')),
            ),
          )
        }),
      )),
    )
  }

  async function retryRemoteDevice() {
    const id = devicesSnapshot.activeDeviceId
    const result = await refreshAccountDevices({ restart: true })
    if (id && result && devicesSnapshot.activeDeviceId === id) await loadRemoteSessions(activeDirectoryDevice(devicesSnapshot))
  }

  function RemoteDeviceRecovery() {
    return h('div', { className: 'kode-secondary-actions' },
      h(Button, { size: 'sm', variant: 'outline', onClick: () => void retryRemoteDevice() }, '重试'),
      h(Button, { size: 'sm', variant: 'outline', onClick: () => openSettings(avatarContext.slots, 'kode-account') }, '账号与设备设置'),
      h(Button, { size: 'sm', variant: 'outline', onClick: () => { void returnToLocalDevice().catch(() => {}) } }, '切回此设备'))
  }

  function RemoteDeviceEmptyState({ device, state }) {
    return h('section', { className: 'kode-remote-empty-stage', 'aria-label': device.name || device.device_id },
      h('div', { className: 'kode-remote-empty-card' },
        h('div', { className: 'kode-remote-device-banner-title' },
          deviceStateDot(state),
          h('strong', null, kodeT('正在查看远端设备：{name}', { name: device.name || device.device_id }))),
        h('p', { className: 'kode-config-note', role: 'status' }, state === 'online'
          ? '请从左侧边栏选择该设备上的伙伴或工作区会话。'
          : deviceStateLabel[state]),
        state === 'online' && h(RemoteSessionCreate, { devices: [device] }),
        h(RemoteDeviceRecovery)))
  }
