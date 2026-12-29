  const cliAccessActivePhases = new Set(['running', 'authorization'])
  function cliAccessBody(action, host, profileId, fields = {}) {
    // Host selection is exclusively transport routing. remote only tells the target Host
    // which authorization callback mode is safe; it must never fall back to this computer.
    return { ...fields, action, profileId, remote: host !== 'local' }
  }
  function cliAccessCall(action, host, profileId, fields, signal) {
    return hubCall(cliAccessBody(action, host, profileId, fields), host, undefined, signal)
  }
  function cliAccessJobActive(job) { return cliAccessActivePhases.has(job?.phase) }
  function cliAuthorizationUrl(value) {
    if (typeof value !== 'string') return undefined
    try {
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return undefined
      return url.href
    } catch { return undefined }
  }
  // Capabilities, never the profile/CLI name, decide which action the row can offer.
  function cliAccessIntent(info) {
    if (!info || info.error) return undefined
    if (!info.installed) return info.canInstall ? 'install' : undefined
    if (info.login === 'signed-in') return undefined
    if (info.canLogin || info.authMode === 'terminal' || info.loginCommand || info.manual) return 'login'
    return undefined
  }
  function cliAccessStatus(info) {
    if (!info) return { label: '正在检查登录状态…', tone: 'kind', pending: true }
    if (info.error) return { label: '登录状态不可用', tone: 'kind' }
    if (!info.installed) return { label: '未安装', tone: 'kind' }
    if (info.login === 'signed-in') return { label: '已登录', tone: 'success' }
    if (info.login === 'signed-out') return { label: '需要登录', tone: 'kind' }
    return { label: '登录状态未知', tone: 'kind' }
  }
  // undefined means "leave the current request alone"; null dismisses it. The first
  // complete follow baseline is consumed, including when it already contains a login error.
  function cliLoginProjectionTransition(previous, { host, sessionId, openState, projected }) {
    const same = previous?.host === host && previous?.sessionId === sessionId
    let baseline = same ? previous : { host, sessionId, ready: false, seq: null }
    let request = same ? undefined : null
    if (openState !== 'open' || projected === undefined) {
      return { baseline: { host, sessionId, ready: false, seq: null }, request: null }
    }
    if (!baseline.ready) {
      baseline = { ...baseline, ready: true, seq: typeof projected?.seq === 'number' ? projected.seq : null }
      return { baseline, request }
    }
    if (projected === null) return { baseline, request: null }
    const seq = projected?.seq
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return { baseline, request }
    const prior = baseline.seq
    if (seq === prior || (prior !== null && seq < prior)) return { baseline, request }
    baseline = { ...baseline, seq }
    if (typeof projected.profileId !== 'string' || !projected.profileId) return { baseline, request }
    return { baseline, request: { host, sessionId, profileId: projected.profileId, seq } }
  }
  function useCliCurrentHost() {
    const subscribe = useCallback(listener => transport?.subscribe(listener) ?? (() => {}), [transport])
    const getSnapshot = useCallback(() => transport?.current ?? 'local', [transport])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  function useCliAccessStates(profiles, host) {
    const cliProfiles = profiles.filter(profile => profile.type !== 'dsh' && profile.executable)
    const profileKey = JSON.stringify(cliProfiles.map(profile => [profile.id, profile.executable, profile.env?.PATH]))
    const [states, setStates] = useState({})
    const update = useCallback((profileId, value) => setStates(rows => ({ ...rows, [profileId]: value })), [])
    const refresh = useCallback(async profile => {
      try {
        const value = await cliAccessCall('cli-auth-status', host, profile.id)
        update(profile.id, value)
        return value
      } catch (error) {
        update(profile.id, { error: error.message || '无法读取目标主机的登录状态。' })
        return undefined
      }
    }, [host, update])
    useEffect(() => {
      setStates({})
      const stop = new AbortController()
      for (const profile of cliProfiles) void cliAccessCall('cli-auth-status', host, profile.id, undefined, stop.signal)
        .then(value => { if (!stop.signal.aborted) update(profile.id, value) })
        .catch(error => { if (!stop.signal.aborted) update(profile.id, { error: error.message || '无法读取目标主机的登录状态。' }) })
      return () => stop.abort()
    }, [host, profileKey])
    return { states, update, refresh }
  }
  const cliAccessActionLabels = {
    install: '安装 CLI', login: '登录', open: '打开授权链接', copy: '复制', cancel: '取消',
    close: '关闭', complete: '完成', retry: '重试', verify: '我已完成授权', submitCode: '完成登录',
  }
  function CliAccessButton({ action, label, ...props }) {
    return h(Button, { size: 'sm', variant: 'outline', type: 'button', ...props }, label ?? cliAccessActionLabels[action] ?? action)
  }
  function CliAccessStatusTag({ info }) {
    if (info === null) return null
    const status = cliAccessStatus(info)
    return h(SettingsTag, { tone: status.tone, role: 'status', 'aria-label': status.label }, status.label)
  }
  function CliAccessRowAction({ profile, info, onOpen, onRetry }) {
    if (info?.error) return h(CliAccessButton, { action: 'retry', 'aria-label': `重试检查 ${profile.name} 登录状态`, onClick: () => void onRetry(profile) })
    const intent = cliAccessIntent(info)
    if (!intent) return null
    return h(CliAccessButton, { action: intent, 'aria-label': `${intent === 'install' ? '安装' : '登录'} ${profile.name}`, onClick: () => onOpen(intent) })
  }
  function CliAuthorizationDialog({ target, profile, requireSignedOut = false, onClose, onUpdate, onAuthenticated }) {
    const host = target.host, targetKey = `${host}:${profile.id}:${target.sessionId ?? ''}`
    const { data: hosts } = useProjectHosts()
    const hostName = host === 'local' ? '此计算机' : hosts.hosts.find(row => row.id === host)?.name ?? host
    const [info, setInfo] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState('')
    const [code, setCode] = useState(''), [copied, setCopied] = useState('')
    const generation = useRef(0), jobRef = useRef({ key: targetKey, job: undefined }), callbacks = useRef({})
    callbacks.current = { onUpdate, onAuthenticated }
    const receive = value => {
      setInfo(current => ({ ...current, ...value, login: value.login ?? current?.login, job: value.job ?? current?.job }))
      if (value.login) callbacks.current.onUpdate?.(profile.id, value)
      if (value.login === 'signed-in') callbacks.current.onAuthenticated?.()
    }
    useEffect(() => { jobRef.current = { key: targetKey, job: info?.job } }, [targetKey, info?.job])
    useEffect(() => () => {
      const current = jobRef.current
      if (current.key !== targetKey || !cliAccessJobActive(current.job)) return
      // Capture the original Host and job. A later host/session switch cannot redirect this cancellation.
      void cliAccessCall('cli-cancel', host, profile.id, { jobId: current.job.id }).catch(() => {})
    }, [targetKey])
    useEffect(() => {
      generation.current++
      const ticket = generation.current, stop = new AbortController()
      setInfo(null); setError(''); setBusy(''); setCode(''); setCopied('')
      void cliAccessCall('cli-auth-status', host, profile.id, undefined, stop.signal)
        .then(value => { if (ticket === generation.current) receive(value) })
        .catch(failure => { if (ticket === generation.current) setError(failure.message || '无法读取目标主机的登录状态。') })
      return () => { stop.abort(); generation.current++ }
    }, [targetKey])
    useEffect(() => { setCode('') }, [targetKey, info?.job?.id, info?.job?.needsCode === true])
    useEffect(() => {
      if (!copied) return
      const timer = setTimeout(() => setCopied(''), 2000)
      return () => clearTimeout(timer)
    }, [copied])
    const refreshStatus = async () => {
      const ticket = generation.current
      setBusy('verify'); setError('')
      try {
        const value = await cliAccessCall('cli-auth-status', host, profile.id)
        if (ticket === generation.current) receive(value)
      } catch (failure) { if (ticket === generation.current) setError(failure.message || '无法确认登录状态。') }
      finally { if (ticket === generation.current) setBusy('') }
    }
    const run = async (action, fields = {}) => {
      const ticket = generation.current
      setBusy(action); setError('')
      try {
        const value = await cliAccessCall(action, host, profile.id, fields)
        if (ticket !== generation.current) {
          if (cliAccessJobActive(value?.job)) void cliAccessCall('cli-cancel', host, profile.id, { jobId: value.job.id }).catch(() => {})
          return undefined
        }
        receive(value)
        if (action === 'cli-install' && !value.job) await refreshStatus()
        return value
      } catch (failure) {
        if (ticket === generation.current) setError(failure.message || '操作失败，请重试。')
        return undefined
      } finally { if (ticket === generation.current) setBusy('') }
    }
    useEffect(() => {
      const job = info?.job
      if (!cliAccessJobActive(job) || !job.id) return
      let active = true, timer
      const poll = async () => {
        const ticket = generation.current
        try {
          const value = await cliAccessCall('cli-access', host, profile.id, { jobId: job.id })
          if (!active || ticket !== generation.current) return
          if (value.job?.id !== job.id) { setError('目标主机上的授权任务已更换，请重新登录。'); return }
          receive(value)
          if (cliAccessJobActive(value.job)) { timer = setTimeout(poll, 1000); return }
          const status = await cliAccessCall('cli-auth-status', host, profile.id)
          if (ticket !== generation.current) return
          setInfo(current => ({ ...current, ...status, job: value.job }))
          callbacks.current.onUpdate?.(profile.id, status)
          if (status.login === 'signed-in') callbacks.current.onAuthenticated?.()
        } catch (failure) { if (active && ticket === generation.current) setError(failure.message || '无法读取授权进度。') }
      }
      timer = setTimeout(poll, 800)
      return () => { active = false; clearTimeout(timer) }
    }, [targetKey, info?.job?.id, info?.job?.phase])
    const close = async () => {
      const job = info?.job
      if (busy && !job && ['cli-login', 'cli-install'].includes(busy)) { setError('正在等待目标主机响应，请稍候。'); return }
      if (cliAccessJobActive(job)) {
        setBusy('cancel'); setError('')
        try {
          await cliAccessCall('cli-cancel', host, profile.id, { jobId: job.id })
          jobRef.current = { key: targetKey, job: { ...job, phase: 'cancelled' } }
        } catch (failure) { setError(failure.message || '无法取消授权任务。'); setBusy(''); return }
      }
      onClose?.()
    }
    const copy = async (kind, text) => {
      setError('')
      try {
        if (!navigator.clipboard?.writeText) throw new Error('当前环境不允许访问剪贴板，请选中文本手动复制。')
        await navigator.clipboard.writeText(text); setCopied(kind)
      } catch (failure) { setError(failure.message || '复制失败，请选中文本手动复制。') }
    }
    const url = cliAuthorizationUrl(info?.job?.url), job = info?.job, active = cliAccessJobActive(job)
    const intent = cliAccessIntent(info), status = cliAccessStatus(info)
    const openLink = () => {
      if (!url) return
      try { const popup = window.open(url, '_blank', 'noopener,noreferrer'); if (popup) popup.opener = null }
      catch { setError('无法打开授权页面，请复制链接后在浏览器中打开。') }
    }
    const submitCode = event => {
      event.preventDefault()
      const value = code.trim()
      if (!job?.needsCode || !job.id || !value || busy) return
      setCode('') // The one-time code leaves React state before the request and is never persisted or logged.
      void run('cli-login-code', { jobId: job.id, code: value })
    }
    const phaseText = job?.phase === 'authorization' ? '等待你在授权页面完成操作。'
      : job?.phase === 'running' ? job.operation === 'cli-install' ? '正在目标主机安装 CLI…' : '正在等待目标主机确认登录…'
      : job?.phase === 'completed' ? info?.login === 'signed-in' ? '登录已完成。' : '操作已结束，请核对最新状态。'
      : job?.phase === 'missing-after-install' ? '安装命令已结束，但没有找到 CLI；请检查目标主机的安装路径。'
      : job?.phase === 'timeout' ? '授权等待超时，请重新登录。'
      : job?.phase === 'cancelled' ? '已取消本次操作。'
      : job?.phase === 'failed' ? '操作未完成，请重试或改用目标主机终端。'
      : job?.phase === 'manual' ? '请在目标主机终端完成登录，然后返回验证。' : undefined
    const targetDescription = host === 'local' ? '此计算机 · 本机操作' : `${hostName}（${host}） · SSH 主机`
    return h(Modal, {
      open: requireSignedOut ? info?.login === 'signed-out' : true,
      title: (info ? !info.installed : target.intent === 'install') ? `安装 ${profile.name} CLI` : `登录 ${profile.name}`, className: 'kode-cli-access-dialog', closeLabel: '关闭', onClose: () => void close(),
      description: `授权目标：${targetDescription}。${host === 'local' ? '只会在此计算机执行。' : '不会改用此计算机执行。'}${target.sessionId ? '当前会话与输入草稿会保留。' : ''}`,
      footer: h(React.Fragment, null,
        h(CliAccessButton, { action: active ? 'cancel' : info?.login === 'signed-in' ? 'complete' : 'close', disabled: busy === 'cancel', onClick: () => void close() }),
        url && h(CliAccessButton, { action: 'open', onClick: openLink }),
        (url || job?.deviceCode) && h(CliAccessButton, { action: 'copy', label: copied === 'challenge' ? '已复制' : job?.deviceCode ? '复制设备码' : '复制链接', onClick: () => void copy('challenge', job?.deviceCode ?? url) }),
        !active && job?.phase !== 'manual' && intent && (intent === 'install' ? info?.canInstall : info?.canLogin) && h(CliAccessButton, { action: intent, variant: 'primary', disabled: Boolean(busy), onClick: () => void run(intent === 'install' ? 'cli-install' : 'cli-login') }),
        !active && info?.installed && info?.login !== 'signed-in' && (info?.authMode === 'terminal' || job) && h(CliAccessButton, { action: 'verify', disabled: Boolean(busy), onClick: () => void refreshStatus() })),
    },
      h('div', { className: 'kode-cli-access-target', 'aria-label': '授权目标' },
        h('div', null, h('span', null, '目标主机'), h('strong', null, hostName), host !== 'local' && h('small', null, host)),
        h('div', null, h('span', null, 'Agent'), h('strong', null, profile.name), h('small', null, profile.executable)),
        h(CliAccessStatusTag, { info: info ?? (error ? { error } : null) })),
      !info && !error && h('p', { className: 'kode-config-note', role: 'status' }, '正在读取目标主机上的 CLI 与登录状态…'),
      status.pending && error && h(CliAccessButton, { action: 'retry', onClick: () => void refreshStatus() }),
      error && h(Failure, { text: error }),
      phaseText && h('p', { className: 'kode-cli-access-phase', role: 'status', 'aria-live': 'polite' }, phaseText),
      url && h('section', { className: 'kode-cli-access-challenge', 'aria-label': '浏览器授权' },
        job?.deviceCode && h('div', { className: 'kode-cli-device-code' }, h('span', null, '设备码'), h('code', null, job.deviceCode)),
        job?.matchingCode && h('div', { className: 'kode-cli-device-code' }, h('span', null, '与浏览器核对'), h('code', null, job.matchingCode)),
        h('p', { className: 'kode-cli-access-url', title: url }, url)),
      job?.needsCode === true && h('form', { className: 'kode-cli-code-form', onSubmit: submitCode },
        h('label', { className: 'kode-field' }, h('span', null, info?.acceptsCallbackUrl ? '授权码或回调链接' : '一次性授权码'),
          h('input', { type: 'password', value: code, onChange: event => setCode(event.target.value), required: true, maxLength: 4096, autoComplete: 'off', spellCheck: false, placeholder: info?.acceptsCallbackUrl ? '粘贴一次性码或 Antigravity 回调链接' : '粘贴授权页面显示的一次性码', 'aria-describedby': 'kode-cli-code-note' })),
        h('p', { id: 'kode-cli-code-note', className: 'kode-config-note' }, `${info?.acceptsCallbackUrl ? '授权码或回调链接' : '授权码'}只提交到 ${hostName}，不会保存在 Kode 中。`),
        h('div', { className: 'kode-cli-code-actions' }, h(CliAccessButton, { action: 'submitCode', type: 'submit', variant: 'primary', disabled: Boolean(busy) || !code.trim() || !job.id }))),
      info?.installed && (info.authMode === 'terminal' || info.loginCommand || info.manual) && h('section', { className: 'kode-cli-manual', 'aria-label': '目标主机终端登录' },
        h('strong', null, info.authMode === 'terminal' ? '在目标主机终端登录' : '无法打开浏览器？使用目标主机终端'),
        h('p', { className: 'kode-config-note' }, `在 ${hostName} 上操作；完成后返回此处验证。`),
        info.loginCommand ? h('div', { className: 'kode-cli-command' },
          h('code', null, info.loginCommand),
          h(CliAccessButton, { action: 'copy', label: copied === 'command' ? '已复制' : '复制命令', onClick: () => void copy('command', info.loginCommand) }))
          : h('p', { className: 'kode-config-note' }, info.manual || '请使用该 Agent 在目标主机上提供的登录方式。')))
  }
  function CliLoginRequiredDock({ sessionId, sessions, useProjection, useSession }) {
    const host = useCliCurrentHost(), openState = useSession?.(state => state.openState)
    const projected = useProjection?.('kodeCliLoginRequired')
    const [request, setRequest] = useState(null), baseline = useRef()
    useEffect(() => {
      const next = cliLoginProjectionTransition(baseline.current, { host, sessionId, openState, projected })
      baseline.current = next.baseline
      if (next.request !== undefined) setRequest(next.request)
    }, [host, sessionId, openState, projected])
    const store = useMemo(() => directory(undefined, host, true), [host])
    const { data } = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => {
      if (request?.host === host && request.sessionId === sessionId) void store.load()
    }, [request, host, sessionId, store])
    const profile = request && data?.profiles.find(row => row.id === request.profileId)
    if (!request || request.host !== host || request.sessionId !== sessionId || !profile) return null
    // This seat owns no composer state. Opening, cancelling and completing login never rewrites the draft.
    return h(CliAuthorizationDialog, { key: `${request.host}:${request.sessionId}:${request.profileId}:${request.seq}`, target: request, profile, requireSignedOut: true, onClose: () => setRequest(null), onAuthenticated: () => setRequest(null) })
  }
