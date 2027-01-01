  function hidePaWorkspace(summary, byId, folders, sessions) {
    const state = summary?.state?.pa_state
    const cursor = String(state?.active_session_cursor ?? '')
    const home = summary?.config?.home_dir?.replace(/\\/g, '/').replace(/\/+$/, '')
    if (home) folders.add(home)
    const incognitoIds = [summary?.incognitoSessionId, summary?.incognitoRuntimeSessionId].filter(Boolean).map(String)
    for (const id of incognitoIds) sessions.add(id)
    if (state?.runtime_session_id) sessions.add(state.runtime_session_id)
    for (const [id, row] of Object.entries(byId)) {
      if (row?.pa_main || row?.pa_incognito || incognitoIds.includes(String(row?.sharedSessionId ?? row?.shared_session_id ?? id)) || (cursor && String(row?.sharedSessionId ?? row?.shared_session_id ?? id) === cursor)) {
        sessions.add(id)
        for (const alias of [row?.session_uuid, row?.runtime_session_id]) if (alias) sessions.add(alias)
      }
    }
  }

  async function projectCall(body) {
    const response = await fetch(`/api/kode/project-hosts?current=${encodeURIComponent(transport?.current ?? 'local')}`, { credentials: 'same-origin', cache: 'no-store', ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error || '无法连接主机。')
    if (body?.action === 'save' || body?.action === 'delete') refreshProjectHostReaders()
    return value
  }
  const hostListeners = new Set()
  // Saved hosts are this computer's own list: later mounts start from the last read instead of "local only".
  let projectHostsCache, projectHostsRead
  function refreshProjectHostReaders() {
    projectHostsRead = undefined
    for (const refresh of hostListeners) refresh()
  }
  function readProjectHosts() {
    const host = transport?.current ?? 'local'
    if (projectHostsRead?.host === host) return projectHostsRead.promise
    const read = { host }
    projectHostsRead = read
    read.promise = projectCall().finally(() => { if (projectHostsRead === read) projectHostsRead = undefined })
    return read.promise
  }
  function useProjectHosts() {
    const [data, setData] = useState(() => projectHostsCache ?? { current: 'local', hosts: [{ id: 'local', name: '此计算机' }] }), [error, setError] = useState('')
    useEffect(() => {
      let revision = 0
      const refresh = async () => {
        const ticket = ++revision, host = transport?.current ?? 'local'
        try {
          const value = await readProjectHosts()
          if (ticket !== revision || host !== (transport?.current ?? 'local')) return
          projectHostsCache = value
          setData(value); setError('')
        } catch (error) { if (ticket === revision) setError(error.message) }
      }
      hostListeners.add(refresh); void refresh()
      return () => { revision++; hostListeners.delete(refresh) }
    }, [])
    return { data, setData, error, setError, loaded: projectHostsCache !== undefined }
  }
  // Use the shipped native/browse flow without recursing into our project dialog.
  function DesktopDirectoryFlow(props) {
    const latest = useRef(props)
    latest.current = props
    useEffect(() => {
      if (!props.open) return
      let live = true
      Promise.resolve().then(async () => {
        if (!live) return
        const path = await props.pick()
        if (live) {
          if (path) latest.current.onPicked(path)
          else latest.current.onCancel()
        }
      }).catch(error => { if (live) latest.current.onError(error.message) })
      return () => { live = false }
    }, [props.open, props.pick])
    return null
  }
  function DirectoryFlow({ slots, renderFactorySlot, ...owner }) {
    const subscribeEntries = useCallback(fn => slots.subscribe('sidebar.workspaces.directoryFlow', fn), [slots])
    const getEntriesSnapshot = useCallback(() => slots.entries('sidebar.workspaces.directoryFlow'), [slots])
    const entries = useSyncExternalStore(subscribeEntries, getEntriesSnapshot)
    const subscribeWebFactory = useCallback(fn => (typeof slots.subscribeFactory === 'function' ? slots.subscribeFactory('directory.browser.web', fn) : () => {}), [slots])
    const getWebFactorySnapshot = useCallback(() => (typeof slots.factory === 'function' ? slots.factory('directory.browser.web') : undefined), [slots])
    const subscribeNativeFactory = useCallback(fn => (typeof slots.subscribeFactory === 'function' ? slots.subscribeFactory('directory.browser.native', fn) : () => {}), [slots])
    const getNativeFactorySnapshot = useCallback(() => (typeof slots.factory === 'function' ? slots.factory('directory.browser.native') : undefined), [slots])
    const webFactory = useSyncExternalStore(subscribeWebFactory, getWebFactorySnapshot)
    const nativeFactory = useSyncExternalStore(subscribeNativeFactory, getNativeFactorySnapshot)
    const remote = transport?.current && transport.current !== 'local'
    const host = transport?.current ?? 'local'
    if (!remote && transport?.desktop?.pick && globalThis.kodeDesktop?.pickDirectory)
      return h(DesktopDirectoryFlow, { ...owner, pick: transport.desktop.pick })
    if (typeof renderFactorySlot === 'function') {
      if (remote) return renderFactorySlot('directory.browser.web', owner, { fallback: null })
      return renderFactorySlot('directory.browser', owner, {
        fallback: renderFactorySlot('directory.browser.web', owner, { fallback: null }),
      })
    }
    const factory = remote ? webFactory : (nativeFactory ?? webFactory)
    if (factory) {
      const bindings = stableDirectoryBindings(factory, host)
      return h(factory.component, { ...bindings, ...owner })
    }
    const candidates = entries.filter(entry => entry.component !== ProjectFlow).sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
    const flows = candidates.map(entry => ({ entry, bindings: stableDirectoryBindings(entry, host) }))
    const flow = flows.find(flow => remote ? typeof flow.bindings.listDirectory === 'function' : typeof flow.bindings.pick === 'function')
    return flow ? h(flow.entry.component, { ...flow.bindings, renderFactorySlot, ...owner }) : null
  }
  function RemoteHostForm({ open, initial, onClose, onSaved, supportsDeployment }) {
    const [draft, setDraft] = useState({ name: '', host: '', port: '22', accessUrl: '' }), [busy, setBusy] = useState(false), [error, setError] = useState(''), [job, setJob] = useState(null)
    useEffect(() => { if (open) { setDraft({ name: '', host: '', port: '22', accessUrl: '', ...initial }); setError(''); setJob(null); setBusy(false) } }, [open, initial])
    useEffect(() => {
      if (!open || !job?.id) return
      const events = new EventSource(transport ? transport.path(`/api/kode/project-hosts?deployment=${encodeURIComponent(job.id)}&events=1`, 'local') : `/api/kode/project-hosts?deployment=${encodeURIComponent(job.id)}&events=1`)
      events.onmessage = event => {
        const value = JSON.parse(event.data); setJob(value); setError(value.error ?? '')
        if (value.status !== 'running') { events.close(); setBusy(false); refreshProjectHostReaders(); void refreshWorkspaceDirectory() }
      }
      events.onerror = () => setError('进度连接暂时中断，正在重连；部署仍在继续。')
      return () => events.close()
    }, [open, job?.id])
    const deploy = async () => { setBusy(true); setError(''); try { setJob(await projectCall({ ...draft, action: 'deploy' })) } catch (error) { setError(error.message); setBusy(false) } }
    const save = async () => { setBusy(true); setError(''); try { const value = await projectCall({ ...draft, action: 'save' }); onSaved(value, value.id) } catch (error) { setError(error.message) } finally { setBusy(false) } }
    const field = (key, label, placeholder, type = 'text') => h('label', { className: 'kode-field' }, label, h('input', { type, disabled: busy, value: draft[key] ?? '', placeholder, autoComplete: 'off', onChange: event => setDraft({ ...draft, [key]: event.target.value }) }))
    const labels = { connect: '连接主机', package: '准备安装包', upload: '上传服务', runtime: '准备运行环境', dependencies: '安装依赖', start: '启动服务', health: '检查服务', pair: '配对会话服务', save: '保存连接' }
    const complete = job?.status === 'done'
    return h(Modal, { open, title: job ? (complete ? 'SSH 主机已就绪' : '连接 SSH 主机') : initial ? '编辑 SSH 主机' : '添加 SSH 主机', closeLabel: '关闭', onClose: () => { if (!busy) onClose() }, className: 'kode-project-dialog', footer: h(React.Fragment, null,
      !job && initial && h(Button, { className: 'kode-delete', disabled: busy, onClick: async () => { setBusy(true); try { const value = await projectCall({ action: 'delete', id: initial.id }); onSaved(value, 'local') } catch (error) { setError(error.message) } finally { setBusy(false) } } }, '移除主机'),
      !job && initial && supportsDeployment && h(Button, { variant: 'outline', disabled: busy || !draft.host.trim(), onClick: deploy }, '部署或更新服务'),
      job && !busy && !complete && h(Button, { variant: 'outline', onClick: () => { setJob(null); setError('') } }, '修改连接'),
      busy && job && !complete ? h(Button, { variant: 'outline', onClick: () => { void projectCall({ action: 'cancel-deployment', deploymentId: job.id }).catch(error => setError(error.message)) } }, '取消部署') : h(Button, { variant: 'outline', onClick: onClose, disabled: busy }, '关闭'),
      complete ? h(Button, { variant: 'primary', disabled: busy, onClick: async () => { setBusy(true); try { await switchHost(job.result.id); onSaved(job.result, job.result.id) } catch (error) { setError(error.message) } finally { setBusy(false) } } }, busy ? '连接中…' : '连接主机') : h(Button, { variant: 'primary', disabled: busy || !draft.name.trim() || !draft.host.trim() || (!supportsDeployment && !initial && !draft.accessUrl.trim()), onClick: supportsDeployment && (job || (!initial && !draft.accessUrl.trim())) ? deploy : save }, busy ? '处理中…' : job ? '重试部署' : initial || draft.accessUrl.trim() || !supportsDeployment ? '保存主机' : '部署并添加')) },
      job ? h('section', { className: 'kode-deployment', 'aria-label': 'SSH 部署进度', 'aria-busy': busy },
        h('p', { className: 'kode-config-note' }, `${draft.name} · ${draft.host}`),
        h('div', { className: 'kode-deployment-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 9, 'aria-valuenow': job.steps.filter(step => step.status === 'done').length, 'aria-label': '部署完成步骤' }, h('span', { style: { transform: `scaleX(${job.steps.filter(step => step.status === 'done').length / 9})` } })),
        h('ol', { className: 'kode-deployment-steps' }, ...job.steps.map(step => h('li', { key: step.step, 'data-status': step.status }, h('span', { className: 'kode-deployment-state', 'aria-label': ({ pending: '等待', running: '进行中', done: '完成', failed: '失败' })[step.status] }, h(StateDot, { state: ({ pending: 'idle', running: 'ongoing', done: 'done', failed: 'error' })[step.status], size: 16, appearance: 'step', className: 'kode-status-dot' })), h('div', null, h('span', null, labels[step.step]), step.message && h('small', null, step.message))))),
        h('p', { role: 'status', 'aria-live': 'polite', className: 'kode-config-note' }, complete ? '服务已就绪。连接后即可选择远端项目。' : job.status === 'running' ? job.steps.find(step => step.status === 'running')?.message ?? '正在准备…' : job.status === 'cancelled' ? '部署已取消；点击「重试部署」可重新开始。' : '部署未完成；请按上方错误提示处理后点击「重试部署」，无需修改连接信息。')) : h(React.Fragment, null,
        field('name', '主机名称', '例如：开发服务器'), field('host', 'SSH 地址', 'SSH 配置别名或 user@host'), field('port', 'SSH 端口', '22'),
        h('p', { className: 'kode-config-note' }, supportsDeployment ? '使用已有 SSH 密钥自动部署 Kode 服务和 dsh；运行中的远端会话会受到保护。' : '当前服务尚不支持自动部署，请更新服务或填写已有远端 dsh 的访问链接。'),
        h(AdvancedSection, { title: '高级连接设置', open: !supportsDeployment }, field('configFile', 'SSH 配置文件（可选）', '留空使用默认 SSH 配置'), field('accessUrl', '已有服务的访问链接（可选）', initial ? '留空保留已有连接' : '仅用于连接已手工部署的 dsh', 'password'))),
      h(Failure, { text: error }))
  }
  function SshSettings({ host, onBusyChange }) {
    const { data, loaded, error: loadError } = useProjectHosts()
    const [editing, setEditing] = useState(false), [initial, setInitial] = useState(undefined), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const hosts = data.hosts.filter(row => row.id !== 'local')
    return h('div', { className: 'kode-settings-group', 'aria-label': 'SSH 远端主机' },
      h(SettingsTitle, { icon: IconRemoteConnectionOutlineRegular, note: '使用已有 SSH 密钥部署、连接与管理远端 Kode 服务。' }, 'SSH 远端主机'),
      h('div', { className: 'kode-settings-card kode-settings-card-padded kode-ssh-hosts-card' },
        data.current !== 'local' && h('div', null, h('p', { className: 'kode-config-note' }, '当前连接的主机需返回此计算机后编辑，其他主机可直接管理。'), h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: async () => { setBusy(true); try { await switchHost('local') } catch (error) { setError(error.message) } finally { setBusy(false) } } }, '返回此计算机')),
        !loaded && !loadError && h(LoadingStatus, { label: '正在读取 SSH 主机' }),
        !loaded && !loadError && h('ul', { className: 'kode-agent-rows kode-skeleton', 'aria-busy': true },
          h('li', { className: 'kode-agent-row', 'aria-hidden': true },
            h('div', { className: 'kode-agent-row-head' }, h(RemoteComputerIcon), h('span', { className: 'kode-agent-name' }, h(SkeletonBar, { width: '8em' })), h(Button, { size: 'sm', variant: 'outline', disabled: true, tabIndex: -1 }, '编辑')),
            h('span', { className: 'kode-secondary' }, h(SkeletonBar, { width: '10em' })))),
        h('ul', { className: 'kode-agent-rows' }, ...hosts.map(host => h('li', { key: host.id, className: 'kode-agent-row' },
          h('div', { className: 'kode-agent-row-head' }, h(RemoteComputerIcon), h('span', { className: 'kode-agent-name' }, host.name), host.id === data.current && h(SettingsTag, { tone: 'info' }, '当前主机'), h(Button, { size: 'sm', variant: 'outline', className: 'kode-agent-edit', disabled: host.id === data.current, onClick: () => { setInitial(host); setEditing(true) } }, '编辑')),
          h('span', { className: 'kode-secondary' }, `${host.host}:${host.port}`)))),
        h(Button, { variant: 'outline', className: 'kode-agent-add', onClick: () => { setInitial(undefined); setEditing(true) } }, h(IconPlusOutlineRegular, { size: 16 }), '添加 SSH 主机')),
      h(Failure, { text: error || loadError }),
      h(RemoteHostForm, { open: editing, initial, supportsDeployment: data.deploymentSupported, onClose: () => setEditing(false), onSaved: () => setEditing(false) }))
  }
  let workspaceSnapshot = { current: 'local', hosts: [], error: '' }, workspacePending
  const workspaceListeners = new Set()
  const workspaceDirectoryStore = { subscribe: fn => { workspaceListeners.add(fn); return () => workspaceListeners.delete(fn) }, getSnapshot: () => workspaceSnapshot }
  // Each read returns a freshly built object graph, so identity alone cannot
  // tell a real catalog change from an idle read. Compare the content instead;
  // `checkedAt` only stamps when a remote Host was last reached, so it stays
  // out of the comparison and is refreshed in place on the published snapshot.
  const workspacePrintOf = snapshot => JSON.stringify(snapshot, (key, value) => key === 'checkedAt' ? undefined : value)
  let workspaceSnapshotPrint = workspacePrintOf(workspaceSnapshot)
  function settleWorkspaceSnapshot(next) {
    const print = workspacePrintOf(next)
    if (print !== workspaceSnapshotPrint) { workspaceSnapshotPrint = print; return next }
    for (const row of workspaceSnapshot.hosts ?? []) {
      const fresh = next.hosts?.find(candidate => candidate.id === row.id)
      if (!fresh) continue
      if (Object.hasOwn(fresh, 'checkedAt')) row.checkedAt = fresh.checkedAt
      else delete row.checkedAt
    }
    return workspaceSnapshot
  }
  async function refreshWorkspaceDirectory({ invalidated = false } = {}) {
    const host = transport?.current ?? 'local'
    if (workspacePending?.host === host) {
      workspacePending.trailing ||= invalidated
      return workspacePending.promise
    }
    const read = { host }
    workspacePending = read
    read.promise = (async () => {
      let changed = false
      try {
        const response = await fetch(`/api/kode/project-hosts?view=directory&current=${encodeURIComponent(host)}&fast=1`, { credentials: 'same-origin', cache: 'no-store', priority: host === 'local' ? 'high' : 'auto' })
        if (!response.ok) throw new Error(kodeT('会话目录暂不可用'))
        const value = await parseHostJson(response)
        if (workspacePending === read) {
          const next = settleWorkspaceSnapshot({ ...value, settledHost: host, error: '' })
          changed = next !== workspaceSnapshot
          workspaceSnapshot = next
          if (host === 'local' && typeof markDshStartup === 'function') markDshStartup('session-directory-loaded')
          if (!value.hosts?.some(row => row.pendingSessionChecks) && host === 'local' && typeof markDshStartup === 'function') markDshStartup('session-directory-complete')
        }
      } catch (error) {
        if (workspacePending === read) {
          const next = settleWorkspaceSnapshot({ ...workspaceSnapshot, settledHost: host, error: error.message })
          changed = next !== workspaceSnapshot
          workspaceSnapshot = next
        }
      } finally {
        if (workspacePending === read) {
          workspacePending = undefined
          if (changed) for (const listener of workspaceListeners) listener()
          if (changed || Date.now() - lifecycleRequestedAt >= LIFECYCLE_IDLE_MS) void refreshSessionLifecycle(host)
        }
      }
      if (read.trailing && !workspacePending && host === (transport?.current ?? 'local')) return refreshWorkspaceDirectory()
    })()
    return read.promise
  }
  function useWorkspaceDirectory() {
    // The shared catalog subscription receives startup and directory snapshots.
    return useSyncExternalStore(workspaceDirectoryStore.subscribe, workspaceDirectoryStore.getSnapshot)
  }
  // The shared lifecycle view is host-scoped and read-only here; on older or
  // unreachable services the sidebar keeps its ordinary catalog untouched.
  let lifecycleSnapshot = { tree: null, settledHost: null, error: '' }, lifecyclePending, lifecycleSettledAt = 0, lifecycleRequestedAt = 0
  const LIFECYCLE_IDLE_MS = 30000
  const lifecycleListeners = new Set()
  async function refreshSessionLifecycle(host = transport?.current ?? 'local', force = false) {
    if (lifecyclePending?.host === host) return lifecyclePending.promise
    if (!force && lifecycleSnapshot.settledHost === host && !lifecycleSnapshot.error && Date.now() - lifecycleSettledAt < 500) return
    const read = { host }
    lifecyclePending = read
    lifecycleRequestedAt = Date.now()
    read.promise = (async () => {
      let changed = false
      try {
        const response = await fetchHost('/api/kode/session-lifecycle?view=tree', { credentials: 'same-origin', cache: 'no-store' }, host)
        const value = await parseHostJson(response)
        if (!response.ok) throw new Error(value.error ?? '会话生命周期暂不可用')
        const tree = value.tree ?? null
        if (lifecyclePending === read) {
          lifecycleSettledAt = Date.now()
          changed = lifecycleSnapshot.settledHost !== host || lifecycleSnapshot.error || JSON.stringify(lifecycleSnapshot.tree) !== JSON.stringify(tree)
          if (changed) lifecycleSnapshot = { ...value, tree, settledHost: host, error: '' }
        }
      } catch (error) {
        if (lifecyclePending === read) {
          changed = lifecycleSnapshot.tree !== null || lifecycleSnapshot.settledHost !== host
          lifecycleSnapshot = { tree: null, settledHost: host, error: error.message }
        }
      } finally {
        if (lifecyclePending === read) {
          lifecyclePending = undefined
          if (changed) for (const listener of lifecycleListeners) listener()
        }
      }
    })()
    return read.promise
  }
  const lifecycleStore = {
    subscribe: fn => { lifecycleListeners.add(fn); void refreshSessionLifecycle(); return () => lifecycleListeners.delete(fn) },
    getSnapshot: () => lifecycleSnapshot,
  }
  function useSessionLifecycle() { return useSyncExternalStore(lifecycleStore.subscribe, lifecycleStore.getSnapshot) }
  const foreignId = (hostId, id) => `kode-host:${encodeURIComponent(hostId)}/${encodeURIComponent(id)}`
  function workspacePreferenceKeys(state) {
    // The native store publishes new maps even for a no-op prune. Subscribe
    // only to their keys so expanding or reordering a group cannot trigger it.
    return JSON.stringify([...new Set([...Object.keys(state.groupExpansion ?? {}), ...Object.keys(state.sessionOrderByAccount ?? {})])].sort())
  }
  function workspacePreferenceActions(actions, native, directory, hostId, savedKeys) {
    if (!actions?.retainAccountKeys) return actions
    return { ...actions, retainAccountKeys(renderedKeys) {
      if (directory.hosts.some(host => host.pendingSessionChecks) || !hostId || directory.settledHost !== hostId || directory.current !== hostId || directory.error ||
          native.phase !== 'ready' || native.state !== 'idle' || !directory.hosts.some(host => host.id === hostId)) return
      const saved = JSON.parse(savedKeys)
      if (!saved.length) return
      const keep = new Set(renderedKeys), unavailable = []
      const includeWorkspace = (host, id) => {
        // The active Host uses raw IDs; the same workspace is qualified when
        // browsing from a different Host. Both forms can have preferences.
        keep.add(id)
        keep.add(foreignId(host, id))
      }
      for (const row of native.items) includeWorkspace(hostId, row.workspaceId)
      const now = Date.now()
      for (const host of directory.hosts) {
        keep.add(`kode-host-status:${encodeURIComponent(host.id)}`)
        for (const row of host.workspaces ?? []) includeWorkspace(host.id, row.id)
        // ProjectHosts serves the previous SSH directory while its 10s cache
        // revalidates. Only the local read and the active native baseline are live.
        const age = now - host.checkedAt
        const fresh = host.id === 'local' || host.id === hostId || (age >= 0 && age < 10_000)
        if (!fresh || host.status !== 'online' || !Array.isArray(host.workspaces)) unavailable.push(`kode-host:${encodeURIComponent(host.id)}/`)
      }
      if (unavailable.length) {
        // An unavailable Host can own an unqualified saved ID, even while a
        // different Host is active. Its absence is only conclusive on reconnect.
        for (const key of saved) {
          if (key.startsWith('kode-host-status:')) continue
          if (!key.startsWith('kode-host:') || unavailable.some(prefix => key.startsWith(prefix))) keep.add(key)
        }
      }
      if (saved.some(key => !keep.has(key))) actions.retainAccountKeys([...keep])
    } }
  }
  const cssString = value => `"${Array.from(String(value), ch => `\\${ch.codePointAt(0).toString(16)} `).join('')}"`
  const avatarStateRank = { delegating: 1, ongoing: 2, done: 3, awaiting: 4 }
  function preferredAvatarState(...states) {
    return states.reduce((preferred, state) => (avatarStateRank[state] ?? 0) > (avatarStateRank[preferred] ?? 0) ? state : preferred, undefined)
  }
  function rowActivityState(row, status) {
    if (status ? status.pendingInteraction : row.pendingInteraction) return 'awaiting'
    if (status?.running ?? row.running) return 'ongoing'
    if (status?.completionUnread ?? row.completed) return 'done'
  }
  const rowIsWorking = (row, status) => Boolean(status ? status.pendingInteraction : row?.pendingInteraction) || (status?.running ?? row?.running) === true
  /** Parents that are themselves idle while one of their children or descendants is working: the violet orbit half ring. */
  function delegatingParentIds(rows, statuses, links) {
    const parentsByChild = new Map()
    for (const link of links ?? []) {
      const { parent, child } = link ?? {}
      if (!parent || !child || parent === child || link?.archived) continue
      let list = parentsByChild.get(child)
      if (!list) {
        list = new Set()
        parentsByChild.set(child, list)
      }
      list.add(parent)
    }
    const parents = new Set()
    const visited = new Set()
    const queue = []
    for (const child of parentsByChild.keys()) {
      if (rowIsWorking(rows?.[child], statuses?.get?.(child))) {
        visited.add(child)
        queue.push(child)
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]
      for (const parent of parentsByChild.get(current) ?? []) {
        if (!rowIsWorking(rows?.[parent], statuses?.get?.(parent))) parents.add(parent)
        if (!visited.has(parent)) {
          visited.add(parent)
          queue.push(parent)
        }
      }
    }
    return parents
  }
  function resolveFoldedChildParents(links, visibleIds) {
    const direct = new Map()
    for (const link of links ?? []) {
      const { parent, child } = link ?? {}
      if (!parent || !child || parent === child || link?.archived || direct.has(child)) continue
      direct.set(child, parent)
    }
    const resolved = new Map()
    for (const [child, firstParent] of direct) {
      let parent = firstParent
      const seen = new Set([child])
      while (direct.has(parent) && !seen.has(parent)) {
        seen.add(parent)
        parent = direct.get(parent)
      }
      if (!seen.has(parent) && (!visibleIds || visibleIds.has(parent))) resolved.set(child, parent)
    }
    return resolved
  }
  function sessionStateMap(rows, statuses, delegating) {
    const states = new Map()
    for (const [id, row] of Object.entries(rows)) {
      const state = rowActivityState(row, statuses.get(id)) ?? (delegating?.has(id) ? 'delegating' : undefined)
      if (state) states.set(id, state)
    }
    return states
  }
  function collectChildSessionIds(rows, links, foldedChildParents) {
    const childIds = new Set()
    for (const [id, row] of Object.entries(rows ?? {})) {
      const hasSnakeParent = row?.parent_session_id != null && row.parent_session_id !== '' && String(row.parent_session_id) !== String(id)
      const hasCamelParent = row?.parentSessionId != null && row.parentSessionId !== '' && String(row.parentSessionId) !== String(id)
      if (row?.origin === 'subagent' || hasSnakeParent || hasCamelParent) childIds.add(id)
    }
    for (const link of links ?? []) {
      const { parent, child } = link ?? {}
      if (!parent || !child || parent === child || link?.archived) continue
      childIds.add(child)
    }
    if (foldedChildParents) {
      const entries = typeof foldedChildParents.keys === 'function' ? foldedChildParents.keys() : foldedChildParents
      for (const child of entries) if (child) childIds.add(child)
    }
    return childIds
  }
  function workspaceStatusSummary(sessionIds, statuses, excludedSessionIds) {
    const summary = { ongoing: 0, done: 0, awaiting: 0 }
    const excluded = excludedSessionIds && typeof excludedSessionIds.has !== 'function' ? new Set(excludedSessionIds) : excludedSessionIds
    for (const id of sessionIds) {
      if (excluded?.has(id)) continue
      const state = statuses.get(id)
      if (state === 'ongoing' || state === 'done' || state === 'awaiting') summary[state]++
    }
    return summary
  }
  function collectLifecycleLinks(tree, catalog) {
    const view = tree?.tree ?? tree
    const roots = Array.isArray(view?.roots) ? view.roots : []
    if (!roots.length) return []
    const resolveId = node => typeof lifecycleCatalogId === 'function'
      ? lifecycleCatalogId(node, catalog)
      : (typeof node === 'string' ? node : node?.id ?? null)
    const links = []
    const walk = (nodes, parentId = null) => {
      for (const node of nodes ?? []) {
        if (!node || typeof node !== 'object') continue
        const id = resolveId(node) ?? (typeof node.id === 'string' ? node.id : null)
        if (parentId && id && parentId !== id) links.push({ parent: parentId, child: id })
        walk(node.children, id ?? parentId)
      }
    }
    walk(roots)
    return links
  }
  function globalSessionActivity(data, catalog, statuses, archived = [], links = []) {
    const counts = { delegating: 0, ongoing: 0, done: 0, awaiting: 0 }, seen = new Set()
    const hosts = data.hosts?.length ? data.hosts : [{ id: data.current ?? 'local', sessions: [] }]
    for (const host of hosts) {
      if (host.id !== data.current && host.status && host.status !== 'online') continue
      const own = host.id === data.current
      const hidden = new Set([...(host.hiddenSessionIds ?? []), ...(host.archivedSessionIds ?? []), ...(own ? archived : [])])
      const rows = Object.fromEntries((host.sessions ?? []).map(row => [row.id, row]))
      if (own) {
        Object.assign(rows, catalog.byId ?? {})
        // The live status stream may announce a turn before the catalog row.
        for (const [id, status] of statuses) if (!rows[id] && (status.running || status.pendingInteraction || status.completionUnread)) rows[id] = {}
      }
      const visibleRows = {}
      for (const [id, row] of Object.entries(rows)) {
        const key = `${host.id}:${id}`
        if (hidden.has(id) || (row.blank && !(own && (statuses.get(id)?.running || statuses.get(id)?.pendingInteraction))) || seen.has(key)) continue
        seen.add(key)
        visibleRows[id] = row
      }
      const rowLinks = []
      for (const [id, row] of Object.entries(rows)) {
        if (hidden.has(id)) continue
        const parentId = row?.parent_session_id != null && row.parent_session_id !== ''
          ? String(row.parent_session_id)
          : row?.parentSessionId != null && row.parentSessionId !== ''
            ? String(row.parentSessionId)
            : ''
        if (parentId && parentId !== id) rowLinks.push({ parent: parentId, child: id })
      }
      const activeLinks = [
        ...(own ? (links ?? []).filter(link => link && !link.archived && !hidden.has(link.child)) : []),
        ...rowLinks,
      ]
      const hostStatuses = own ? statuses : new Map()
      const delegating = activeLinks.length ? delegatingParentIds(rows, hostStatuses, activeLinks) : undefined
      const foldedParents = activeLinks.length ? resolveFoldedChildParents(activeLinks, new Set(Object.keys(visibleRows))) : null
      const childIds = collectChildSessionIds(rows, activeLinks, foldedParents)
      const hostStates = new Map()
      for (const [id, row] of Object.entries(visibleRows)) {
        const directState = rowActivityState(row, own ? statuses.get(id) : undefined)
        const state = directState === 'awaiting' || directState === 'ongoing'
          ? directState
          : (delegating?.has(id) ? 'delegating' : directState)
        if (state) hostStates.set(id, state)
      }
      for (const [id, state] of hostStates) {
        if (childIds.has(id)) continue
        counts[state]++
      }
    }
    const state = preferredAvatarState(...Object.keys(counts).filter(key => counts[key])) ?? 'idle'
    const label = [
      counts.awaiting ? kodeT('{n} 个会话等待操作', { n: counts.awaiting }) : '',
      counts.done ? kodeT('{n} 个会话完成未读', { n: counts.done }) : '',
      counts.ongoing ? kodeT('{n} 个会话正在运行', { n: counts.ongoing }) : '',
      counts.delegating ? kodeT('{n} 个会话委派中', { n: counts.delegating }) : '',
    ].filter(Boolean).join(' · ') || kodeT('所有会话空闲')
    return { state, counts, label: kodeT('全局：{label}', { label }) }
  }
  function createGlobalActivityStore() {
    let snapshot = { state: 'idle', counts: { delegating: 0, ongoing: 0, done: 0, awaiting: 0 }, label: '全局：所有会话空闲' }
    const listeners = new Set()
    return { subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }, getSnapshot: () => snapshot,
      publish(next) { if (JSON.stringify(snapshot) === JSON.stringify(next)) return; snapshot = next; for (const fn of listeners) fn() },
    }
  }
  const globalActivity = createGlobalActivityStore()
  // Observe data independently of React slots: native windows must not depend
  // on a shell overlay being rendered before their global status can update.
  function installGlobalActivitySubscriptions(ctx) {
    let statusSource, workspaceSource
    const catalogSource = ctx.sessions.list
    const publish = () => {
      const data = workspaceDirectoryStore.getSnapshot()
      const catalog = catalogSource.getSnapshot()
      const current = data.current ?? 'local'
      const lifecycle = typeof lifecycleStore === 'object' ? lifecycleStore.getSnapshot() : null
      const lifecycleLinks = lifecycle && lifecycle.settledHost === current && !lifecycle.error
        ? collectLifecycleLinks(lifecycle.tree, catalog) : []
      const treeLinks = typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links)
        ? sessionTreeStore.links.filter(link => !link?.archived) : []
      globalActivity.publish(globalSessionActivity(
        data, catalog,
        statusSource?.getSnapshot() ?? emptyAvatarSnapshot(),
        workspaceSource?.getSnapshot()?.archivedSessionIds ?? [],
        [...lifecycleLinks, ...treeLinks]))
    }
    ctx.effect(() => {
      const disposers = [catalogSource.subscribe(publish), workspaceDirectoryStore.subscribe(publish)]
      if (typeof lifecycleListeners === 'object' && lifecycleListeners) {
        lifecycleListeners.add(publish)
        disposers.push(() => lifecycleListeners.delete(publish))
      }
      if (typeof sessionTreeStore === 'object' && sessionTreeStore?.listeners) {
        sessionTreeStore.listeners.add(publish)
        disposers.push(() => sessionTreeStore.listeners.delete(publish))
      }
      publish(); void refreshWorkspaceDirectory()
      if (typeof refreshSessionTree === 'function') void refreshSessionTree()
      return () => { for (const dispose of disposers) dispose() }
    }, 'kode.global-activity-catalog')
    ctx.inject(['uiSession', 'uiSession.sessionStatus'], scope => scope.effect(() => {
      statusSource = scope.get('uiSession')?.sessionStatus
      const dispose = statusSource?.subscribe(publish)
      publish()
      return () => { dispose?.(); statusSource = undefined; publish() }
    }, 'kode.global-activity-native'))
    ctx.inject(['workspaces'], scope => scope.effect(() => {
      workspaceSource = scope.get('workspaces')?.list
      const dispose = workspaceSource?.subscribe?.(publish)
      publish()
      return () => { dispose?.(); workspaceSource = undefined; publish() }
    }, 'kode.global-activity-workspaces'))
  }
  // Codex-style trailing badge: a session waiting on the user replaces its timestamp with a colored prompt.
  const pendingBadges = {
    approval: { label: '待确认', countLabel: '{n} 待确认', title: '等待你确认操作' },
    'plan-review': { label: '计划待审', countLabel: '{n} 计划待审', title: '计划等待你审阅' },
    question: { label: '待回答', countLabel: '{n} 待回答', title: '等待你回答问题' },
  }
  function PendingBadge({ kind, count = 1, onClick }) {
    const badge = pendingBadges[kind]
    if (!badge) return null
    // Counted labels must be one dictionary key: a runtime count prefix would
    // not be an exact key and would ship the Chinese source copy in every locale.
    const label = count > 1 ? kodeT(badge.countLabel, { n: count }) : kodeT(badge.label)
    // The hover title is a dictionary key too: a raw Chinese key would ship in every locale.
    const title = kodeT(badge.title)
    if (onClick) {
      return h('button', { type: 'button', className: 'kode-pending-badge', 'data-kind': kind, title, 'aria-label': kodeT('待办：{label}，{title}', { label, title }), onClick }, label)
    }
    return h('span', { className: 'kode-pending-badge', 'data-kind': kind, title }, label)
  }
  function SessionPendingBadge({ sessionId, useSessionStatus }) {
    const rendered = useSessionStatus?.(snapshot => snapshot.get(sessionId)?.pendingInteraction?.kind)
    const source = avatarContext?.get?.('uiSession')?.sessionStatus
    const sourceKey = typeof cordisKey === 'function'
      ? cordisKey(source)
      : (typeof Symbol === 'function' && source && typeof source === 'object' ? (source[Symbol.for('cordis.original')] ?? source) : source)
    const sourceRef = typeof useRef === 'function' ? useRef(source) : { current: source }
    sourceRef.current = source
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(
      listener => (sourceKey && typeof sourceRef.current?.subscribe === 'function' ? sourceRef.current.subscribe(listener) : emptyAvatarSubscribe(listener)),
      [sourceKey],
    )
    const readKind = () => (sourceKey && typeof sourceRef.current?.getSnapshot === 'function' ? sourceRef.current.getSnapshot() : emptyAvatarSnapshot()).get(sessionId)?.pendingInteraction?.kind
    const getSnapshot = stabilize(readKind, [sourceKey, sessionId])
    const live = typeof useSyncExternalStore === 'function'
      ? useSyncExternalStore(subscribe, getSnapshot)
      : readKind()
    return h(PendingBadge, { kind: rendered ?? live })
  }
  function SessionStatusAvatars({ root, rows, workspaces = [], statuses, archivedSessionIds = [], links = [], foldedChildParents }) {
    const statusSource = statuses === undefined && typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const statusSourceKey = typeof cordisKey === 'function'
      ? cordisKey(statusSource)
      : (typeof Symbol === 'function' && statusSource && typeof statusSource === 'object' ? (statusSource[Symbol.for('cordis.original')] ?? statusSource) : statusSource)
    const statusSourceRef = typeof useRef === 'function' ? useRef(statusSource) : { current: statusSource }
    statusSourceRef.current = statusSource
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribeStatuses = stabilize(
      listener => (statusSourceKey && typeof statusSourceRef.current?.subscribe === 'function' ? statusSourceRef.current.subscribe(listener) : emptyAvatarSubscribe(listener)),
      [statusSourceKey],
    )
    const getStatusesSnapshot = stabilize(
      () => (statusSourceKey && typeof statusSourceRef.current?.getSnapshot === 'function' ? statusSourceRef.current.getSnapshot() : emptyAvatarSnapshot()),
      [statusSourceKey],
    )
    const subscribedStatuses = typeof useSyncExternalStore === 'function'
      ? useSyncExternalStore(subscribeStatuses, getStatusesSnapshot)
      : undefined
    const activeStatuses = statuses ?? (statusSource ? subscribedStatuses : undefined) ?? (typeof emptyAvatarSnapshot === 'function' ? emptyAvatarSnapshot() : new Map())
    const [targets, setTargets] = useState([]), [workspaceTargets, setWorkspaceTargets] = useState([])
    const computeMemo = (factory, deps) => (typeof useMemo === 'function' ? useMemo(factory, deps) : factory())
    const profileKey = computeMemo(
      () => Object.entries(rows).filter(([, row]) => row.agent).map(([id, row]) => `${id}:${row.agent.type}:${row.agent.avatar?.id}:${row.agent.avatar?.url}`).sort().join('|'),
      [rows],
    )
    const workspaceKey = computeMemo(
      () => workspaces.map(item => `${item.workspaceId}:${item.sessionIds.join(',')}`).join('|'),
      [workspaces],
    )
    const sameStateMap = (a, b) => {
      if (a === b) return true
      if (!a || !b || a.size !== b.size) return false
      for (const [k, v] of a) if (b.get(k) !== v) return false
      return true
    }
    const sameStringSet = (a, b) => {
      if (a === b) return true
      if (!a || !b || a.size !== b.size) return false
      for (const k of a) if (!b.has(k)) return false
      return true
    }
    const derived = computeMemo(() => {
      // The native sidebar hides status dots on archived sessions and drafts.
      // Children also live outside the workspace tree, in their parent's view.
      const archived = new Set(archivedSessionIds)
      const trackedRows = Object.fromEntries(Object.entries(rows).filter(([id, row]) => !archived.has(id) && !row.blank && row.origin !== 'subagent'))
      const sessionStates = sessionStateMap(trackedRows, activeStatuses, delegatingParentIds(rows, activeStatuses, links))
      const workspaceSessionStates = sessionStateMap(trackedRows, activeStatuses)
      const foldedParents = foldedChildParents ?? resolveFoldedChildParents(links, new Set(Object.keys(trackedRows)))
      const childSessionIds = collectChildSessionIds(rows, links, foldedParents)
      return { sessionStates, workspaceSessionStates, childSessionIds }
    }, [rows, activeStatuses, archivedSessionIds, links, foldedChildParents])
    const { sessionStates, workspaceSessionStates, childSessionIds } = derived
    const derivedTrackerRef = typeof React !== 'undefined' && typeof React.useRef === 'function' ? React.useRef(null) : { current: null }
    if (!derivedTrackerRef.current) {
      derivedTrackerRef.current = { version: 0, sessionStates, workspaceSessionStates, childSessionIds }
    } else if (
      !sameStateMap(derivedTrackerRef.current.sessionStates, sessionStates)
      || !sameStateMap(derivedTrackerRef.current.workspaceSessionStates, workspaceSessionStates)
      || !sameStringSet(derivedTrackerRef.current.childSessionIds, childSessionIds)
    ) {
      derivedTrackerRef.current = {
        version: derivedTrackerRef.current.version + 1,
        sessionStates,
        workspaceSessionStates,
        childSessionIds,
      }
    }
    const derivedVersion = derivedTrackerRef.current.version
    const latestRef = typeof React !== 'undefined' && typeof React.useRef === 'function' ? React.useRef(null) : { current: null }
    latestRef.current = { rows, workspaces, sessionStates, workspaceSessionStates, childSessionIds }
    const scanRef = typeof React !== 'undefined' && typeof React.useRef === 'function' ? React.useRef(null) : { current: null }
    useEffect(() => {
      const scope = root.current
      if (!scope || typeof MutationObserver === 'undefined') return
      const MUTATION_THROTTLE_MS = 120
      let frame, throttleTimer, lastScanAt = 0, disposed = false, decorated = [], decoratedWorkspaces = []
      const scan = () => {
        frame = undefined
        if (disposed) return
        lastScanAt = Date.now()
        const { rows: curRows, workspaces: curWorkspaces, sessionStates: curStates, workspaceSessionStates: curWsStates, childSessionIds: curChildIds } = latestRef.current
        const next = []
        for (const row of scope.querySelectorAll('[data-row-key^="session:"]')) {
          const id = row.getAttribute('data-row-key').slice(8), seat = row.firstElementChild
          const state = curStates.get(id)
          if (state && curRows[id]?.agent && seat) next.push({ id, seat, state })
        }
        for (const seat of decorated) if (!next.some(item => item.seat === seat)) seat.removeAttribute('data-kode-status-avatar')
        decorated = next.map(item => item.seat)
        for (const seat of decorated) seat.setAttribute('data-kode-status-avatar', '')
        setTargets(previous => previous.length === next.length && previous.every((item, index) => item.seat === next[index].seat && item.state === next[index].state && item.id === next[index].id) ? previous : next)
        const nextWorkspaces = []
        const workspaceById = new Map(curWorkspaces.map(item => [item.workspaceId, item]))
        let assignedSessionIds
        for (const row of scope.querySelectorAll('[data-row-key^="workspace:"]')) {
          const id = row.getAttribute('data-row-key').slice(10), workspace = workspaceById.get(id), seat = row.firstElementChild
          let sessionIds = workspace?.sessionIds
          if (!id) {
            assignedSessionIds ??= new Set(curWorkspaces.flatMap(item => item.sessionIds))
            sessionIds = [...curWsStates.keys()].filter(sessionId => !assignedSessionIds.has(sessionId))
          }
          if (!sessionIds || !seat) continue
          const summary = workspaceStatusSummary(sessionIds, curWsStates, curChildIds)
          if (summary.ongoing + summary.done + summary.awaiting) nextWorkspaces.push({ id, seat, ...summary })
        }
        for (const seat of decoratedWorkspaces) if (!nextWorkspaces.some(item => item.seat === seat)) seat.removeAttribute('data-kode-workspace-status')
        decoratedWorkspaces = nextWorkspaces.map(item => item.seat)
        for (const seat of decoratedWorkspaces) seat.setAttribute('data-kode-workspace-status', '')
        setWorkspaceTargets(previous => previous.length === nextWorkspaces.length && previous.every((item, index) => item.seat === nextWorkspaces[index].seat && item.ongoing === nextWorkspaces[index].ongoing && item.done === nextWorkspaces[index].done && item.awaiting === nextWorkspaces[index].awaiting) ? previous : nextWorkspaces)
      }
      const scheduleScan = () => {
        if (throttleTimer !== undefined) { clearTimeout(throttleTimer); throttleTimer = undefined }
        if (typeof requestAnimationFrame === 'function') {
          if (frame === undefined) frame = requestAnimationFrame(scan)
        } else {
          scan()
        }
      }
      const scheduleMutationScan = () => {
        if (frame !== undefined || throttleTimer !== undefined) return
        const remaining = MUTATION_THROTTLE_MS - (Date.now() - lastScanAt)
        if (remaining > 0 && typeof setTimeout === 'function') {
          // subsecond-timer: event debounce - coalesce bursty sidebar MutationObserver rescans
          throttleTimer = setTimeout(() => { throttleTimer = undefined; scheduleScan() }, remaining)
          throttleTimer?.unref?.()
        } else {
          scheduleScan()
        }
      }
      const nodeTouchesRowKey = node => {
        if (!node || node.nodeType !== 1) return false
        if (node.hasAttribute?.('data-row-key')) return true
        return Boolean(node.querySelector?.('[data-row-key]'))
      }
      const recordAffectsRows = record => {
        if (record.target?.closest?.('.kode-status-avatar-overlay,.kode-workspace-status')) return false
        if (record.type === 'attributes') return true
        if (record.type === 'childList') {
          for (const node of record.addedNodes ?? []) if (nodeTouchesRowKey(node)) return true
          for (const node of record.removedNodes ?? []) if (nodeTouchesRowKey(node)) return true
          return Boolean(record.target?.hasAttribute?.('data-row-key'))
        }
        return false
      }
      scanRef.current = scheduleScan
      const observer = new MutationObserver(records => {
        if (!records.some(recordAffectsRows)) return
        scheduleMutationScan()
      })
      observer.observe(scope, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-row-key'] }); scan()
      return () => {
        disposed = true
        if (scanRef.current === scheduleScan) scanRef.current = null
        observer.disconnect()
        if (throttleTimer !== undefined) clearTimeout(throttleTimer)
        if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        for (const seat of decorated) seat.removeAttribute('data-kode-status-avatar')
        for (const seat of decoratedWorkspaces) seat.removeAttribute('data-kode-workspace-status')
      }
    }, [root])
    const mountedScanRef = typeof React !== 'undefined' && typeof React.useRef === 'function' ? React.useRef(false) : { current: false }
    useEffect(() => {
      if (!mountedScanRef.current) { mountedScanRef.current = true; return }
      if (typeof scanRef.current === 'function') scanRef.current()
    }, [profileKey, workspaceKey, derivedVersion])
    return h(React.Fragment, null,
      ...targets.filter(item => rows[item.id]?.agent).map((item, index) => createPortal(
        h('span', { className: 'kode-status-avatar-overlay', 'aria-hidden': true }, h('span', { className: 'kode-status-avatar-body', 'data-status': item.state }, h(AgentAvatar, { profile: rows[item.id].agent, size: 20, mediaWidth: 80, status: item.state === 'ongoing' ? 'running' : item.state === 'awaiting' ? 'awaiting' : item.state === 'delegating' ? 'delegating' : 'done' }))), item.seat, `${item.id}:${index}`)),
      ...workspaceTargets.map(item => {
        const label = [
          item.awaiting ? kodeT('{n} 个会话等待审核', { n: item.awaiting }) : '',
          item.done ? kodeT('{n} 个会话已完成', { n: item.done }) : '',
          item.ongoing ? kodeT('{n} 个会话进行中', { n: item.ongoing }) : '',
        ].filter(Boolean).join(' · ')
        return createPortal(h('span', { className: 'kode-workspace-status', 'data-status': preferredAvatarState(item.ongoing ? 'ongoing' : undefined, item.done ? 'done' : undefined, item.awaiting ? 'awaiting' : undefined), role: 'img', 'aria-label': label, title: label }), item.seat, `workspace:${item.id}`)
      }))
  }
  const MemoSessionStatusAvatars = typeof React !== 'undefined' && typeof React.memo === 'function' ? React.memo(SessionStatusAvatars) : SessionStatusAvatars
  // Alpha.3 publishes a new session list when a command catalog (or another
  // background consumer) takes or releases a reference. Only mainView is
  // visible in the workspace tree. Let other reference counts pass without
  // rebuilding the tree, while forwarding every change to the actual rows.
  function sameWorkspaceSessionList(before, next) {
    if (before === next) return true
    if (!before || !next || before.phase !== next.phase) return false
    const beforeProj = before.projectionsBySession, nextProj = next.projectionsBySession
    if (beforeProj !== nextProj) {
      if (!beforeProj || !nextProj) return false
      const beforeProjKeys = Object.keys(beforeProj), nextProjKeys = Object.keys(nextProj)
      if (beforeProjKeys.length !== nextProjKeys.length) return false
      for (let i = 0; i < nextProjKeys.length; i++) {
        const pid = nextProjKeys[i]
        if (!Object.hasOwn(beforeProj, pid)) return false
        const a = beforeProj[pid], b = nextProj[pid]
        if (a === b) continue
        if (!a || !b || a.state !== b.state || a.error !== b.error) return false
        const av = a.values, bv = b.values
        if (av === bv) continue
        if (!av || !bv || typeof av !== 'object' || typeof bv !== 'object') return false
        const avKeys = Object.keys(av), bvKeys = Object.keys(bv)
        if (avKeys.length !== bvKeys.length) return false
        for (let j = 0; j < avKeys.length; j++) {
          const k = avKeys[j]
          if (!Object.hasOwn(bv, k) || !Object.is(av[k], bv[k])) return false
        }
      }
    }
    const beforeIds = before.ids, nextIds = next.ids
    if (beforeIds !== nextIds) {
      if (!Array.isArray(beforeIds) || !Array.isArray(nextIds) || beforeIds.length !== nextIds.length) return false
      for (let i = 0; i < beforeIds.length; i++) {
        if (beforeIds[i] !== nextIds[i]) return false
      }
    }
    if (before.byId === next.byId) return true
    if (!before.byId || !next.byId) return false
    const beforeKeys = Object.keys(before.byId), nextKeys = Object.keys(next.byId)
    if (beforeKeys.length !== nextKeys.length) return false
    return nextKeys.every(id => {
      const row = next.byId[id]
      const previous = before.byId[id]
      if (previous === row) return true
      if (!previous || !row || previous.retainedBy?.mainView !== row.retainedBy?.mainView) return false
      const fields = Object.keys(row)
      return fields.length === Object.keys(previous).length && fields.every(key =>
        key === 'retainedBy' || (Object.hasOwn(previous, key) && Object.is(previous[key], row[key])))
    })
  }
  // The native catalogs and the saved CLI directory are independent. A cold
  // native list may already contain the restored session while both still load.
  function useWorkspaceFirstPaint(host, sessions, workspaces, directory) {
    const nativeReady = sessions.phase !== 'pending' && workspaces.phase !== 'pending'
    const directorySettled = directory.settledHost === host
    const ownDirectory = directorySettled && !directory.error && directory.current === host &&
      directory.hosts.some(row => row.id === host && row.status === 'online')
    // The owner-authenticated index is already usable while native catalog
    // hydration continues. Do not hold first paint for the fallback timer.
    const ready = ownDirectory || (directorySettled && (nativeReady || workspaces.state === 'error'))
    const [presented, setPresented] = useState(ready)
    useEffect(() => {
      if (presented) return
      if (ready) { setPresented(true); return }
      // If one service stalls, the usable catalog must remain reachable.
      if (!nativeReady && !ownDirectory) return
      const timer = setTimeout(() => setPresented(true), 2500)
      return () => clearTimeout(timer)
    }, [host, presented, ready, nativeReady, ownDirectory])
    return presented
  }
  const emptyNativeSessions = { ids: [], byId: {}, projectionsBySession: {}, phase: 'pending' }
  const emptyNativeWorkspaces = { items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'pending' }
  const noTransportSnapshot = () => undefined
  function remoteWorkspaceSidebar(snap, wide) {
    return h(RemoteDeviceSidebar, { key: snap.activeDeviceId, device: activeDirectoryDevice(snap), wide: wide !== false })
  }
  function ImportSessionModal({
    open, target, rows, totalCount = rows.length, query, onQueryChange,
    statusFilter, onStatusFilterChange, sort, onSortChange,
    nativePage, busy, error, onSelectProfile, onActivateRow, onLoadMore, onClose,
  }) {
    const [selectedThreadId, setSelectedThreadId] = useState(null)
    const [copiedField, setCopiedField] = useState('')
    const searchInputRef = useRef(null)
    const listRef = useRef(null)
    const copyTimerRef = useRef(null)
    const activeRow = rows.find(row => row.nativeThreadId === selectedThreadId) ?? rows[0] ?? null
    const activeThreadId = activeRow?.nativeThreadId ?? null
    useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current) }, [])
    useEffect(() => { setCopiedField('') }, [activeThreadId, open])
    const isGlobal = Boolean(target?.global) || !target?.sessionId
    const agentName = target?.profile?.name ?? 'CLI'
    const title = isGlobal ? kodeT('导入 CLI 会话') : kodeT('导入或切换 {agent} 会话', { agent: agentName })
    const description = isGlobal
      ? kodeT('从本机 CLI Agent 发现历史会话并导入到当前工作区；已在 Kode 中的会话将直接打开。')
      : kodeT('切换到 {agent} 的其他历史会话，未导入会话会自动引入到对应工作区。', { agent: agentName })
    const toggleSort = key => {
      if (sort.key === key) onSortChange({ key, dir: sort.dir === 'desc' ? 'asc' : 'desc' })
      else onSortChange({ key, dir: key === 'updatedAt' ? 'desc' : 'asc' })
    }
    const copyDetail = async (field, text) => {
      if (!text) return
      let ok = false
      try {
        if (globalThis.navigator?.clipboard?.writeText) {
          await globalThis.navigator.clipboard.writeText(text)
          ok = true
        }
      } catch { /* fallback below */ }
      if (!ok && typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
        try {
          const area = document.createElement('textarea')
          area.value = text
          area.setAttribute('readonly', '')
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          ok = document.execCommand('copy')
          area.remove()
        } catch { /* ignore */ }
      }
      if (ok) {
        setCopiedField(field)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopiedField(prev => prev === field ? '' : prev), 1600)
      }
    }
    const onKeyDownCapture = event => {
      if (!open || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
      const tag = event.target?.tagName
      const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      if (event.key === 'Escape') {
        if (query) {
          event.preventDefault()
          event.stopPropagation()
          onQueryChange('')
        }
        return
      }
      if (event.key === '/' && !isInput) {
        event.preventDefault()
        event.stopPropagation()
        searchInputRef.current?.focus?.()
        searchInputRef.current?.select?.()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!rows.length) return
        event.preventDefault()
        event.stopPropagation()
        const idx = rows.findIndex(row => row.nativeThreadId === activeThreadId)
        const nextIdx = event.key === 'ArrowDown'
          ? (idx < 0 ? 0 : (idx + 1) % rows.length)
          : (idx <= 0 ? rows.length - 1 : idx - 1)
        const nextRow = rows[nextIdx]
        setSelectedThreadId(nextRow.nativeThreadId)
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(nextRow.nativeThreadId)
          : String(nextRow.nativeThreadId).replace(/"/g, '\\"')
        listRef.current?.querySelector?.(`[data-thread-id="${escaped}"]`)?.scrollIntoView?.({ block: 'nearest' })
        return
      }
      if (event.key === 'Enter') {
        const button = event.target?.closest?.('button')
        if (button && !button.hasAttribute('data-kode-import-row-action')) return
        if (activeRow && !busy) {
          event.preventDefault()
          event.stopPropagation()
          void onActivateRow(activeRow)
        }
      }
    }
    const sortArrow = key => sort.key === key ? h('span', { className: 'kode-import-sort-arrow', 'aria-hidden': true }, sort.dir === 'desc' ? '↓' : '↑') : null
    const sortAria = key => sort.key === key ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'
    const hasFilter = Boolean(query.trim()) || statusFilter !== 'all'
    const now = Date.now()
    const errorMessage = nativePage.error || error
    const showSkeleton = Boolean(nativePage.loading && !rows.length)
    return h(Modal, {
      open,
      title,
      description,
      closeLabel: '关闭',
      className: 'kode-import-dialog',
      contentClassName: 'kode-import-dialog-content',
      onClose,
      onKeyDownCapture,
    },
      h('div', { className: 'kode-import-shell', 'data-kode-import-modal': 'c' },
        target?.choices?.length > 1 && h('div', { className: 'kode-import-tabs', role: 'tablist', 'aria-label': '选择 CLI Agent' },
          ...target.choices.map(choice => {
            const active = choice.id === target.profile?.id
            return h('button', {
              key: choice.id,
              type: 'button',
              role: 'tab',
              'aria-selected': active,
              'data-active': active ? 'true' : undefined,
              'data-agent-id': choice.id,
              className: 'kode-import-tab',
              disabled: busy,
              onClick: () => onSelectProfile(choice),
            },
              h('span', { className: 'kode-import-tab-icon', 'aria-hidden': true },
                h(AgentAvatar, { profile: choice, host: target.hostId, size: 16 })),
              h('span', { className: 'kode-import-tab-name' }, choice.name))
          })),
        h('div', { className: 'kode-import-toolbar' },
          h('div', { className: 'kode-import-search' },
            h(IconSearchOutlineRegular, { size: 14, 'aria-hidden': true }),
            h('input', {
              ref: searchInputRef,
              type: 'text',
              'data-modal-autofocus': true,
              value: query,
              placeholder: '名称、工作区或原生会话 ID',
              'aria-label': '搜索会话',
              spellCheck: false,
              onChange: event => onQueryChange(event.target.value),
            }),
            query && h('button', {
              type: 'button',
              className: 'kode-import-search-clear',
              'aria-label': '清除搜索',
              title: '清除搜索',
              onClick: () => { onQueryChange(''); searchInputRef.current?.focus?.() },
            }, '×'),
            h('kbd', { className: 'kode-import-kbd', 'aria-hidden': true }, '/')),
          h('div', { className: 'kode-import-filters', role: 'group', 'aria-label': '导入状态筛选' },
            ...[['all', '全部'], ['new', '未导入'], ['imported', '已在 Kode']].map(([key, label]) =>
              h('button', {
                key,
                type: 'button',
                className: 'kode-import-filter-chip',
                'aria-pressed': statusFilter === key,
                'data-active': statusFilter === key ? 'true' : undefined,
                'data-filter': key,
                onClick: () => onStatusFilterChange(key),
              }, label)))),
        nativePage.supported === false && h('div', { className: 'kode-import-banner', 'data-tone': 'warn', role: 'status' },
          h(IconInfoOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, '此 Agent 未提供会话列表，当前显示 Kode 已记录的会话。')),
        errorMessage && (rows.length > 0 || !nativePage.error) && h('div', { className: 'kode-import-banner', 'data-tone': 'error', role: 'alert' },
          h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', { className: 'kode-import-banner-text' }, errorMessage),
          nativePage.error && h('button', {
            type: 'button',
            className: 'kode-import-retry-btn',
            disabled: busy || nativePage.loading,
            onClick: () => onLoadMore(nativePage.next),
          }, '重试读取')),
        h('div', { className: 'kode-import-table-wrap' },
          h('div', { className: 'kode-import-thead', role: 'row' },
            h('button', {
              type: 'button',
              className: 'kode-import-sort-btn',
              'data-sort': 'title',
              'aria-sort': sortAria('title'),
              'aria-label': '按标题排序',
              onClick: () => toggleSort('title'),
            }, h('span', null, '标题'), sortArrow('title')),
            h('button', {
              type: 'button',
              className: 'kode-import-sort-btn',
              'data-sort': 'cwd',
              'aria-sort': sortAria('cwd'),
              'aria-label': '按目录排序',
              onClick: () => toggleSort('cwd'),
            }, h('span', null, '目录'), sortArrow('cwd')),
            h('span', { className: 'kode-import-col-head kode-import-col-id' }, '短 ID'),
            h('button', {
              type: 'button',
              className: 'kode-import-sort-btn is-right kode-import-col-time',
              'data-sort': 'updatedAt',
              'aria-sort': sortAria('updatedAt'),
              'aria-label': '按更新时间排序',
              onClick: () => toggleSort('updatedAt'),
            }, h('span', null, '更新时间'), sortArrow('updatedAt')),
            h('span', { className: 'kode-import-col-head is-right' }, '操作')),
          h('div', {
            ref: listRef,
            className: 'kode-import-tbody',
            role: 'listbox',
            'aria-label': '历史会话列表',
            'aria-busy': Boolean(nativePage.loading),
          },
            showSkeleton && h('div', { className: 'kode-import-skeleton kode-skeleton', 'aria-busy': true },
              h(LoadingStatus, { label: '正在读取 Agent 会话…' }),
              ...[74, 58, 82, 64, 70, 52].map((width, index) => h('div', { key: index, className: 'kode-import-skel-row', 'aria-hidden': true },
                h(SkeletonBar, { width: `${width}%` }),
                h(SkeletonBar, { width: '72%' }),
                h('span', { className: 'kode-import-col-id' }, h(SkeletonBar, { width: '68px' })),
                h('span', { className: 'kode-import-col-time kode-import-skel-right' }, h(SkeletonBar, { width: '44px' })),
                h('span', { className: 'kode-import-skel-right' }, h(SkeletonBar, { width: '48px' }))))),
            !showSkeleton && !rows.length && h('div', { className: 'kode-import-empty', role: nativePage.error ? 'alert' : 'status', 'data-tone': nativePage.error ? 'error' : undefined },
              nativePage.error && h(IconWarningOutlineRegular, { size: 18, className: 'kode-import-empty-icon', 'aria-hidden': true }),
              h('p', { className: 'kode-import-empty-title' },
                nativePage.error
                  ? errorMessage
                  : hasFilter
                    ? (nativePage.next ? '已加载的会话中没有匹配项。' : '没有匹配的历史会话。')
                    : '没有匹配的历史会话。'),
              h('div', { className: 'kode-import-empty-actions' },
                nativePage.error && h(Button, { size: 'sm', variant: 'outline', className: 'kode-import-retry-btn', disabled: busy || nativePage.loading, onClick: () => onLoadMore(nativePage.next) }, '重试读取'),
                !nativePage.error && nativePage.next && h(Button, { size: 'sm', variant: 'primary', disabled: busy || nativePage.loading, onClick: () => onLoadMore(nativePage.next) }, '加载更多会话'),
                !nativePage.error && hasFilter && h(Button, { size: 'sm', variant: 'outline', onClick: () => { onQueryChange(''); onStatusFilterChange('all') } }, '清除筛选'))),
            ...rows.map(row => {
              const active = row.nativeThreadId === activeThreadId
              const cwd = splitResumeCwd(row.cwd)
              const act = resumeRowAction(row)
              const rel = formatResumeRelativeTime(row.updatedAt, now, kodeT)
              const fullTs = formatResumeFullTime(row.updatedAt)
              return h('div', {
                key: row.nativeThreadId,
                className: 'kode-import-row',
                role: 'option',
                'aria-selected': active,
                'data-active': active ? 'true' : undefined,
                'data-thread-id': row.nativeThreadId,
                onClick: () => setSelectedThreadId(row.nativeThreadId),
                onDoubleClick: () => { if (!busy) void onActivateRow(row) },
              },
                h('div', { className: 'kode-import-cell-title' },
                  h('span', { className: 'kode-import-row-title', title: row.title }, row.title),
                  row.running
                    ? h('span', { className: 'kode-import-tag', 'data-tone': 'running' }, h('span', { className: 'kode-import-live-dot', 'aria-hidden': true }), '运行中')
                    : row.imported && row.archived
                      ? h('span', { className: 'kode-import-tag', 'data-tone': 'archived' }, '已归档')
                      : row.imported
                        ? h('span', { className: 'kode-import-tag', 'data-tone': 'imported' }, '已在 Kode')
                        : null),
                h('div', { className: 'kode-import-cell-cwd', title: row.cwd },
                  cwd.parent && h('span', { className: 'kode-import-cwd-parent' }, cwd.parent === '/' ? '/' : `${cwd.parent}/`),
                  h('span', { className: 'kode-import-cwd-leaf' }, cwd.leaf)),
                h('div', { className: 'kode-import-cell-id kode-import-col-id', title: row.nativeThreadId }, shortThreadId(row.nativeThreadId)),
                h('div', { className: 'kode-import-cell-time kode-import-col-time', title: fullTs || undefined }, rel),
                h('div', { className: 'kode-import-cell-act' },
                  h('button', {
                    type: 'button',
                    className: 'kode-import-row-btn',
                    'data-kind': act.kind,
                    'data-kode-import-row-action': 'true',
                    disabled: busy,
                    onClick: event => {
                      event.stopPropagation()
                      setSelectedThreadId(row.nativeThreadId)
                      void onActivateRow(row)
                    },
                  }, act.label)))
            }))),
        h('div', { className: 'kode-import-detail-bar', 'data-kode-import-detail': 'true' },
          activeRow
            ? h('div', { className: 'kode-import-detail-fields' },
                h('div', { className: 'kode-import-detail-item is-cwd' },
                  h(IconFolderCloseRegular, { size: 12, 'aria-hidden': true }),
                  h('code', { className: 'kode-import-detail-value', title: activeRow.cwd }, activeRow.cwd || '—'),
                  h('button', {
                    type: 'button',
                    className: 'kode-import-copy-btn',
                    'data-copy-field': 'cwd',
                    'data-copied': copiedField === 'cwd' ? 'true' : undefined,
                    'aria-label': '复制工作区路径',
                    title: '复制路径',
                    disabled: !activeRow.cwd,
                    onClick: () => void copyDetail('cwd', activeRow.cwd),
                  }, copiedField === 'cwd' ? '已复制' : '复制')),
                h('span', { className: 'kode-import-detail-sep', 'aria-hidden': true }),
                h('div', { className: 'kode-import-detail-item is-id' },
                  h('span', { className: 'kode-import-detail-label' }, 'ID'),
                  h('code', { className: 'kode-import-detail-value', title: activeRow.nativeThreadId }, activeRow.nativeThreadId || '—'),
                  h('button', {
                    type: 'button',
                    className: 'kode-import-copy-btn',
                    'data-copy-field': 'id',
                    'data-copied': copiedField === 'id' ? 'true' : undefined,
                    'aria-label': '复制会话 ID',
                    title: '复制会话 ID',
                    disabled: !activeRow.nativeThreadId,
                    onClick: () => void copyDetail('id', activeRow.nativeThreadId),
                  }, copiedField === 'id' ? '已复制' : '复制')))
            : h('span', { className: 'kode-import-detail-empty' }, '选择会话查看完整路径与 ID'),
          h('div', { className: 'kode-import-detail-right' },
            h('span', { className: 'kode-import-count' },
              totalCount > rows.length
                ? kodeT('{shown}/{total} 条', { shown: rows.length, total: totalCount })
                : kodeT('{n} 条', { n: rows.length })),
            nativePage.next && h('button', {
              type: 'button',
              className: 'kode-import-more-btn',
              disabled: busy || nativePage.loading,
              onClick: () => onLoadMore(nativePage.next),
            }, nativePage.loading ? '加载中…' : '加载更多会话')))))
  }
  function resolveSidebarSessionAvatarHint({
    hostId = 'local',
    sessionId,
    row,
    bot,
    partnerMain = false,
    directory,
    botsData,
    avatarRules,
    avatars,
  } = {}) {
    const nonEmpty = value => (typeof value === 'string' && value.trim() ? value.trim() : null)
    const targetHost = typeof hostId === 'string' && hostId.trim() ? hostId.trim() : 'local'
    const dirRow = row ?? directory?.hosts?.find?.(host => host.id === targetHost)?.sessions?.find?.(item => String(item?.id) === String(sessionId))
    const rosterBots = Array.isArray(botsData?.bots)
      ? botsData.bots
      : (targetHost === 'local' && typeof botsSnapshot === 'object' && Array.isArray(botsSnapshot?.data?.bots) ? botsSnapshot.data.bots : [])
    const matchedBot = bot ?? rosterBots.find(item => item?.main_session_id != null && String(item.main_session_id) === String(sessionId))
    const isPartnerMain = Boolean(
      partnerMain || (matchedBot && matchedBot.main_session_id != null && String(matchedBot.main_session_id) === String(sessionId)),
    )
    const botId = nonEmpty(matchedBot?.id)
    const paSubject = targetHost === 'local' && !isPartnerMain && typeof resolvePaSessionSubject === 'function'
      ? resolvePaSessionSubject(sessionId, {
        host: targetHost,
        row: dirRow,
        directorySessions: directory?.hosts?.find?.(host => host.id === targetHost)?.sessions,
        roster: botsData ?? (typeof botsSnapshot === 'object' ? botsSnapshot?.data : null),
      })
      : null
    if (paSubject) {
      return { avatarId: nonEmpty(paSubject.avatar), partnerMain: true, botId: 'pa', source: 'pa', rowKnown: true }
    }
    // Priority: 显式 session 覆盖 > bot.avatar > row.agent.avatar.id > avatarRules 已命中结果
    const explicitSessionOverride = nonEmpty(dirRow?.avatar_id) ?? nonEmpty(dirRow?.avatarId)
    if (explicitSessionOverride) {
      return { avatarId: explicitSessionOverride, partnerMain: isPartnerMain, botId, source: 'session-override', rowKnown: true }
    }
    if (isPartnerMain) {
      const partnerAvatarId = nonEmpty(matchedBot?.avatar)
      if (partnerAvatarId) {
        return { avatarId: partnerAvatarId, partnerMain: true, botId, source: 'bot', rowKnown: true }
      }
      return { avatarId: null, partnerMain: true, botId, source: 'partner-pending', rowKnown: Boolean(dirRow) }
    }
    const rowAvatarId = nonEmpty(dirRow?.agent?.avatar?.id)
    if (rowAvatarId) {
      return { avatarId: rowAvatarId, partnerMain: false, botId: null, source: 'row', rowKnown: true }
    }
    const rules = Array.isArray(avatarRules)
      ? avatarRules
      : (typeof avatarRulesState === 'object' && Array.isArray(avatarRulesState?.rules) ? avatarRulesState.rules : null)
    const libraryAvatars = Array.isArray(avatars)
      ? avatars
      : (typeof avatarSnapshot === 'object' && Array.isArray(avatarSnapshot?.avatars) ? avatarSnapshot.avatars : undefined)
    if (dirRow && typeof resolveProfileWithAvatarRules === 'function' && Array.isArray(rules) && rules.length) {
      const botSession = targetHost === 'local'
        ? rosterBots.flatMap(item => item?.sessions ?? []).find(item => String(item?.id) === String(sessionId))
        : undefined
      const ruleProfile = resolveProfileWithAvatarRules({
        profile: dirRow.agent ?? {
          id: dirRow.agent_id ?? botSession?.agent_id ?? botSession?.agent,
          type: dirRow.agent_type ?? botSession?.agent_type ?? 'custom',
        },
        agentId: dirRow.agent?.id ?? dirRow.agent_id ?? botSession?.agent_id ?? botSession?.agent ?? dirRow.agent?.name,
        agentType: dirRow.agent?.type ?? dirRow.agent_type ?? botSession?.agent_type,
        model: dirRow.model ?? botSession?.model,
        rules,
        avatars: libraryAvatars,
        explicitAvatar: null,
      })
      const ruleAvatarId = nonEmpty(ruleProfile?.avatar?.id)
      if (ruleAvatarId) {
        return { avatarId: ruleAvatarId, partnerMain: false, botId: null, source: 'rule', rowKnown: true }
      }
    }
    return { avatarId: null, partnerMain: false, botId: null, source: 'none', rowKnown: Boolean(dirRow) }
  }
  function seedSidebarSessionWallpaperHint(hostId, sessionId, hintInfo) {
    if (!sessionId) return null
    const targetHost = typeof hostId === 'string' && hostId.trim() ? hostId.trim() : 'local'
    const avatarId = typeof hintInfo?.avatarId === 'string' && hintInfo.avatarId.trim() ? hintInfo.avatarId.trim() : null
    const partnerMain = Boolean(hintInfo?.partnerMain)
    if (typeof setSessionAvatarHint === 'function') {
      if (avatarId || partnerMain) {
        setSessionAvatarHint(targetHost, sessionId, avatarId, {
          partnerMain,
          botId: hintInfo?.botId ?? null,
          source: hintInfo?.source ?? 'sidebar',
        })
      } else if (hintInfo?.rowKnown && typeof clearSessionAvatarHint === 'function') {
        clearSessionAvatarHint(targetHost, sessionId)
      }
    }
    if (typeof markWallpaperSessionOpened === 'function') {
      markWallpaperSessionOpened(targetHost, sessionId, {
        hintUsed: Boolean(avatarId),
        partnerMain,
      })
    }
    if (avatarId && typeof prewarmWallpaperForAvatar === 'function') {
      prewarmWallpaperForAvatar(avatarId)
    }
    return { host: targetHost, sessionId, avatarId, partnerMain }
  }
  function FederatedWorkspaceBrowser({ native, slots, ...props }) {
    const devices = useAccountDevices()
    const [remoteCreation, setRemoteCreation] = useState(null)
    const treeRoot = React.useRef(null)
    const paDirectorySummary = usePaSummary()
    const data = useWorkspaceDirectory(), [error, setError] = useState(''), [notice, setNotice] = useState(null), [busy, setBusy] = useState(false), [resumeTarget, setResumeTarget] = useState(null), [resumeQuery, setResumeQuery] = useState(''), [resumeStatusFilter, setResumeStatusFilter] = useState('all'), [resumeSort, setResumeSort] = useState({ key: 'updatedAt', dir: 'desc' })
    const lifecycle = useSessionLifecycle()
    const linkedSessions = useLinkedSessions()
    const noticeSequence = React.useRef(0)
    const notify = (text, warning = false) => setNotice({ text, warning, id: ++noticeSequence.current })
    useEffect(() => { if (data.error) notify(data.error, true) }, [data.error])
    const opening = React.useRef(false)
    useEffect(() => {
      requestNativeRename = props.requestSessionRename
      return () => { if (requestNativeRename === props.requestSessionRename) requestNativeRename = undefined }
    }, [props.requestSessionRename])
    const [nativePage, setNativePage] = useState({ rows: [] })
    const resumeRequest = React.useRef(null)
    const loadNativePage = async (target, cursor) => {
      resumeRequest.current?.abort()
      const request = new AbortController()
      resumeRequest.current = request
      setNativePage(previous => ({ ...(cursor ? previous : { rows: [] }), loading: true, error: '' }))
      try {
        const page = await nativeSessionRequest(target.hostId, { profileId: target.profile.id, cursor, signal: request.signal })
        if (!request.signal.aborted) setNativePage(previous => ({
          rows: [...(cursor ? previous.rows : []), ...(page.sessions ?? [])],
          next: page.nextCursor, supported: page.supported,
        }))
      } catch (error) {
        if (!request.signal.aborted) setNativePage(previous => ({ ...previous, loading: false, error: error.message }))
      }
    }
    const closeResume = () => { resumeRequest.current?.abort(); setResumeTarget(null) }
    useEffect(() => () => resumeRequest.current?.abort(), [])
    const nativeSessions = props.useSessions(state => state, sameWorkspaceSessionList)
    const nativeWorkspaces = props.useWorkspaces(state => state)
    const hostState = useSyncExternalStore(transport?.subscribe ?? emptyAvatarSubscribe, transport?.getSnapshot ?? noTransportSnapshot)
    const currentHost = hostState?.current ?? transport?.current ?? data.current
    // The native stores retain their previous Host's rows until each baseline
    // finishes. The federation directory already scopes every row to a Host.
    const ownsNativeCatalog = hostState?.catalogHost === undefined || hostState.catalogHost === currentHost
    const source = ownsNativeCatalog ? nativeSessions : emptyNativeSessions
    const workspaceSource = ownsNativeCatalog ? nativeWorkspaces : emptyNativeWorkspaces
    const priorSessionIds = hostState?.priorSessionIds
    const previousMembers = React.useRef(null)
    // Ids this sidebar explicitly unarchived. The directory stays authoritative:
    // once it stops listing an id, a native store that has not caught up must
    // not resurrect it as archived.
    const unarchivedIds = React.useRef(new Set())
    const firstPaint = useWorkspaceFirstPaint(currentHost, source, workspaceSource, data)
    const rememberHost = ownsNativeCatalog && !hostState?.switching ? currentHost : null
    // The roster belongs to the device we switched to: each host keeps its own
    // cache, so the SSH view never reads or renders this device's partners.
    const bots = useBots(currentHost)
    const archivedFilter = props.useStore?.(state => state.archivedFilter) ?? 'default'
    const savedWorkspaceKeys = props.useStore?.(workspacePreferenceKeys) ?? '[]'
    const workspaceActions = React.useMemo(() => workspacePreferenceActions(props.actions, workspaceSource, data, rememberHost, savedWorkspaceKeys),
      [props.actions, workspaceSource, data, rememberHost, savedWorkspaceKeys])
    const merged = React.useMemo(() => {
      const own = data.hosts.find(host => host.id === currentHost)
      const hidden = new Set(own?.hiddenSessionIds ?? [])
      const verified = new Set([
        ...(own?.sessions ?? []).map(row => row.id),
        ...workspaceSource.items.flatMap(row => row.sessionIds),
      ])
      const visibleNative = id => !hidden.has(id) && (!priorSessionIds?.has(id) || verified.has(id))
      const byId = Object.fromEntries(Object.entries(source.byId).filter(([id]) => visibleNative(id)))
      const ids = new Set(source.ids.filter(visibleNative))
      const items = [], routes = new Map(), remoteRows = [], remoteProjectIds = new Set()
      // Archive state has two owners: the federated directory is authoritative
      // once its poll lands, the native store reacts first to its own menu.
      // Union them so a freshly archived id hides before the next poll, and drop
      // ids the directory confirms after an explicit unarchive so a stale native
      // entry cannot bring them back.
      const directoryArchived = new Set(own?.archivedSessionIds ?? [])
      for (const host of data.hosts) {
        if (host.id === currentHost) continue
        for (const id of host.archivedSessionIds ?? []) directoryArchived.add(foreignId(host.id, id))
      }
      const archivedSessionIds = new Set([...directoryArchived, ...workspaceSource.archivedSessionIds])
      for (const id of unarchivedIds.current) if (!directoryArchived.has(id)) archivedSessionIds.delete(id)
      const pinnedSessionIds = [...workspaceSource.pinnedSessionIds]
      const addDirectoryRow = (row, hostId, id = row.id) => {
        // DSH can already have opened a target Session while its full catalog
        // still belongs to the previous Host. Preserve selection without
        // copying any of that catalog into the federated directory.
        const mainView = hostId === currentHost && !priorSessionIds?.has(id) && nativeSessions.byId[id]?.retainedBy?.mainView
        ids.add(id)
        byId[id] = { ...row, id, updatedAt: row.updatedAt ?? 0, displayTitle: row.title, retainedBy: mainView > 0 ? { mainView } : {}, blank: false, projectionValues: {} }
        routes.set(id, { hostId, id: row.id })
      }
      for (const host of data.hosts) {
        if (host.id === currentHost) {
          pinnedSessionIds.push(...(host.pinnedSessionIds ?? []))
          const memberships = new Map((host.workspaces ?? []).map(workspace => [workspace.id, workspace.sessionIds]))
          const accounted = new Set([...memberships.values()].flatMap(ids => ids ?? []))
          const pinned = new Set(pinnedSessionIds)
          for (const row of host.sessions ?? []) {
            if (hidden.has(row.id)) continue
            const listed = row.id.startsWith('saved:') || accounted.has(row.id) || archivedSessionIds.has(row.id) || pinned.has(row.id)
            const live = byId[row.id]
            if (live) {
              if (listed) ids.add(row.id)
              // A newly retained live row may arrive before its history metadata.
              const realRowTitle = row.title && row.title !== '未命名会话' ? row.title : undefined
              byId[row.id] = {
                ...live,
                blank: listed ? false : live.blank,
                ...(!live.title && realRowTitle ? { title: realRowTitle } : {}),
                displayTitle: live.displayTitle || row.title,
                ...(row.agent ? { agent: row.agent } : {}),
              }
            } else if (listed) {
              // The saved alias can be retired before the live session feed
              // publishes its replacement, including during a history reload.
              addDirectoryRow(row, host.id)
            }
          }
          const workspaces = new Map(workspaceSource.items.map(workspace => [workspace.workspaceId, {
            ...workspace, sessionIds: [...new Set([...workspace.sessionIds, ...(memberships.get(workspace.workspaceId) ?? [])])],
          }]))
          for (const workspace of host.workspaces ?? []) {
            if (!workspaces.has(workspace.id)) {
              workspaces.set(workspace.id, { ...workspace, workspaceId: workspace.id })
              if (!ownsNativeCatalog) routes.set(workspace.id, { hostId: host.id, id: workspace.id })
            }
          }
          const grouped = groupProjectWorkspaces([...workspaces.values()], host.worktreeParents)
          items.push(...grouped)
          if (host.id !== 'local') {
            for (const w of grouped) remoteProjectIds.add(w.workspaceId)
          }
          continue
        }
        const key = id => foreignId(host.id, id)
        const visibleSessions = remoteSidebarSessions(host)
        if (currentHost !== 'local') {
          // Remote SSH view stays strictly isolated to the active SSH host:
          // keep host-routed metadata for foreign ids without mixing local or
          // other-host rows into the visible remote sidebar.
          for (const session of visibleSessions) routes.set(key(session.id), { hostId: host.id, id: session.id })
          pinnedSessionIds.push(...(host.pinnedSessionIds ?? []).map(key))
          continue
        }
        for (const session of visibleSessions) addDirectoryRow(session, host.id, key(session.id))
        for (const workspace of host.workspaces ?? []) {
          const id = key(workspace.id)
          items.push({ ...workspace, workspaceId: id, sessionIds: workspace.sessionIds.map(key) })
          routes.set(id, { hostId: host.id, id: workspace.id })
          if (host.id !== 'local') {
            remoteRows.push({ id, name: host.name })
            remoteProjectIds.add(id)
          }
        }
        const accounted = new Set((host.workspaces ?? []).flatMap(workspace => workspace.sessionIds))
        const ungrouped = visibleSessions.filter(session => !accounted.has(session.id))
        const archived = new Set(host.archivedSessionIds)
        const ungroupedVisible = ungrouped.some(session => archivedFilter !== 'default' || !archived.has(session.id))
        if (!host.workspaces?.length || ungroupedVisible) {
          const id = `kode-host-status:${encodeURIComponent(host.id)}`
          items.push({ workspaceId: id, title: host.name, path: '', sessionIds: ungrouped.map(session => key(session.id)), createdAt: 0, updatedAt: 0 })
          routes.set(id, { hostId: host.id, placeholder: true })
          remoteRows.push({ id, name: host.status === 'online' ? (ungrouped.length ? '未分组' : '添加项目') : host.status === 'connecting' ? '正在连接…' : '连接失败', placeholder: host.status ?? 'offline' })
        }
        pinnedSessionIds.push(...(host.pinnedSessionIds ?? []).map(key))
      }
      if (!data.hosts.length) items.push(...workspaceSource.items)
      // Workspace membership and live session summaries arrive independently.
      // Only bridge a missing summary while the native workspace still owns the ID.
      const memberRows = new Map()
      for (const workspace of workspaceSource.items) {
        for (const id of workspace.sessionIds) {
          if (hidden.has(id)) continue
          if (!byId[id] && rememberHost && previousMembers.current?.host === rememberHost) {
            const previous = previousMembers.current.rows.get(id)
            if (previous) { byId[id] = { ...previous, retainedBy: {} }; ids.add(id) }
          }
          if (byId[id] && !byId[id].blank) memberRows.set(id, byId[id])
        }
      }
      // Keep registered SSH projects available even before their first session.
      // The partner sidebar renders the active host's owned and linked
      // conversations, so fold those out of Workspaces to avoid duplicates.
      // Local link metadata belongs to this device only; a remote roster already
      // carries its host's owned sessions from that host's bots view.
      const rosterLinkedSessions = currentHost === 'local'
        ? (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links)
          ? sessionTreeStore.links
          : (ownsNativeCatalog ? linkedSessions : []))
        : []
      const rawBotSessionIds = (bots.data?.bots ?? []).flatMap(bot => [
        bot.main_session_id,
        ...(bot.sessions ?? []).map(row => row?.id),
        ...botChildSessions(bot, rosterLinkedSessions).map(row => row.id),
      ]).filter(Boolean)
      const botSessions = new Set(rawBotSessionIds)
      const normalizeBotFolder = value => (typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '') : '')
      const botRoot = normalizeBotFolder(bots.data?.root)
      const botFolders = new Set((bots.data?.bots ?? []).flatMap(bot => [
        bot.home,
        !bot.home && botRoot && bot.id ? `${botRoot}/${bot.id}` : null,
        !bot.default_cwd && bot.workspace,
      ]).map(normalizeBotFolder).filter(Boolean))
      hidePaWorkspace(paDirectorySummary, byId, botFolders, botSessions)
      for (const item of items) {
        const path = normalizeBotFolder(item.path)
        if (/\/\.kode\/pa$/.test(path)) botFolders.add(path)
      }
      const workspaceOwnsHost = workspace => routes.get(workspace.workspaceId)?.hostId ?? currentHost
      const populated = items.filter(workspace => !(workspaceOwnsHost(workspace) === currentHost && botFolders.has(normalizeBotFolder(workspace.path))))
        .map(workspace => botSessions.size ? { ...workspace, sessionIds: workspace.sessionIds.filter(id => !botSessions.has(id)) } : workspace)
        .filter(workspace => remoteProjectIds.has(workspace.workspaceId) || workspace.sessionIds.some(id => {
          const row = byId[id]
          return row && !row.blank && row.origin !== 'subagent' && (archivedFilter !== 'default' || !archivedSessionIds.has(id))
        }))
      return { memberRows, sessions: { ...source, ids: [...ids].filter(id => !botSessions.has(id)), byId }, workspaces: { ...workspaceSource, items: populated, archivedSessionIds: [...archivedSessionIds], pinnedSessionIds }, routes, remoteRows }
    }, [source, nativeSessions, workspaceSource, data, archivedFilter, paDirectorySummary, bots.data, rememberHost, currentHost, priorSessionIds, ownsNativeCatalog, linkedSessions])
    const lifecycleTree = lifecycle.settledHost === currentHost && !lifecycle.error ? lifecycle.tree : null
    const prevDecoratedSessionsRef = React.useRef(null)
    const decorated = React.useMemo(() => {
      const raw = applyLifecycleTree(merged.sessions, lifecycleTree, archivedFilter)
      const stabilizedSessions = typeof stabilizeSessionListState === 'function'
        ? stabilizeSessionListState(prevDecoratedSessionsRef.current, raw.sessions)
        : raw.sessions
      prevDecoratedSessionsRef.current = stabilizedSessions
      return stabilizedSessions === raw.sessions ? raw : { ...raw, sessions: stabilizedSessions }
    }, [merged.sessions, lifecycleTree, archivedFilter])
    // The lifecycle view never adds a group of its own: every archived id it
    // reports joins the native archived set, so `archivedFilter` alone decides
    // what the sidebar shows and the store keeps owning its archive actions.
    const lifecycleWorkspaces = React.useMemo(() => {
      if (!decorated.archivedIds.length) return merged.workspaces
      const archivedSessionIds = [...new Set([...merged.workspaces.archivedSessionIds, ...decorated.archivedIds])]
      const archived = new Set(archivedSessionIds)
      const visible = id => {
        const row = decorated.sessions.byId[id]
        return Boolean(row) && !row.blank && row.origin !== 'subagent' && (archivedFilter !== 'default' || !archived.has(id))
      }
      return {
        ...merged.workspaces,
        archivedSessionIds,
        items: archivedFilter === 'default' ? merged.workspaces.items.filter(workspace => workspace.sessionIds.some(visible)) : merged.workspaces.items,
      }
    }, [merged.workspaces, decorated, archivedFilter])
    const decoratedSessionsRef = React.useRef(decorated.sessions)
    decoratedSessionsRef.current = decorated.sessions
    const lifecycleWorkspacesRef = React.useRef(lifecycleWorkspaces)
    lifecycleWorkspacesRef.current = lifecycleWorkspaces
    const useDecoratedSessions = React.useCallback(selector => selector(decoratedSessionsRef.current), [])
    const useLifecycleWorkspaces = React.useCallback(selector => selector(lifecycleWorkspacesRef.current), [])
    useEffect(() => {
      previousMembers.current = rememberHost ? { host: rememberHost, rows: merged.memberRows } : null
    }, [rememberHost, merged])
    useEffect(() => {
      // Nothing left to suppress once the native store dropped the id as well.
      for (const id of unarchivedIds.current) if (!workspaceSource.archivedSessionIds.includes(id)) unarchivedIds.current.delete(id)
    }, [workspaceSource])
    useEffect(() => {
      if (!window.addEventListener) return
      const show = event => { const id = event.detail?.sessionId, profile = merged.sessions.byId[id]?.agent; if (!profile) return; const route = merged.routes.get(id) ?? { id, hostId: currentHost }; openAvatarDialog({ profile, sessionId: route.id, host: route.hostId }) }
      const resume = event => {
        const target = event.detail
        if (!target?.profile && !target?.global) return
        setResumeQuery(''); setResumeStatusFilter('all'); setResumeSort({ key: 'updatedAt', dir: 'desc' }); setError('')
        void refreshWorkspaceDirectory()
        if (target.profile) { setResumeTarget(target); void loadNativePage(target); return }
        // The sidebar's import entry: choose among the CLI Agents installed here.
        void (async () => {
          const hostId = target.hostId ?? currentHost, store = directory(undefined, hostId, true)
          await store.load()
          const info = store.getSnapshot().data
          const choices = (info?.profiles ?? []).filter(profile => profile.type !== 'dsh' && (!info?.supportedTypes || info.supportedTypes.includes(profile.type)))
          if (!choices.length) { setError(info ? '没有可导入会话的 CLI Agent。' : store.getSnapshot().error || 'Agent 列表暂不可用。'); return }
          const remembered = (() => { try { return localStorage.getItem(RESUME_PROFILE_KEY) } catch { return null } })()
          const profile = choices.find(row => row.id === remembered) ?? choices[0]
          const next = { hostId, profile, choices, global: true }
          setResumeTarget(next); void loadNativePage(next)
        })().catch(error => setError(error.message))
      }
      window.addEventListener('kode-session-avatar', show)
      window.addEventListener('kode-resume-session', resume)
      return () => { window.removeEventListener('kode-session-avatar', show); window.removeEventListener('kode-resume-session', resume) }
    }, [merged])
    // A native transcript refresh can parse megabytes of history on the Host.
    // Opening a restored conversation must not hold the composer inert while
    // that runs: open the local record first, refresh history in the background.
    const nativeRefreshes = new Map()
    const refreshNativeLater = (hostId, sessionId) => {
      const key = `${hostId}:${sessionId}`
      if (nativeRefreshes.has(key)) return
      const task = nativeSessionRequest(hostId, { input: { sessionId } })
        .then(() => { void refreshWorkspaceDirectory() })
        .catch(error => {
          if (error.code !== 'KODE_SERVICE_UPDATE_REQUIRED') notify('暂时无法同步原生历史，已打开本地记录。', true)
        })
        .finally(() => nativeRefreshes.delete(key))
      nativeRefreshes.set(key, task)
    }
    const navigate = async (id, target) => {
      if (opening.current) return false
      opening.current = true
      setBusy(true); setError('')
      const feedback = setTimeout(() => sessionOpening.set(true), 150)
      try {
        avatarContext?.get?.('layout')?.selectPanel?.(null)
        const initialSessionId = target?.sessionId
        let pendingHint = target?.avatarHint ?? (initialSessionId && typeof getSessionAvatarHint === 'function' ? getSessionAvatarHint(id, initialSessionId) : null)
        if (!pendingHint && initialSessionId && typeof resolveSidebarSessionAvatarHint === 'function') {
          pendingHint = resolveSidebarSessionAvatarHint({
            hostId: id,
            sessionId: initialSessionId,
            directory: typeof data === 'object' ? data : undefined,
            botsData: typeof bots === 'object' && id === (typeof currentHost === 'string' ? currentHost : 'local') ? bots?.data : undefined,
          })
          if ((pendingHint?.avatarId || pendingHint?.partnerMain) && typeof seedSidebarSessionWallpaperHint === 'function') {
            seedSidebarSessionWallpaperHint(id, initialSessionId, pendingHint)
          }
        } else if (pendingHint && initialSessionId && (pendingHint.avatarId || pendingHint.partnerMain) && typeof seedSidebarSessionWallpaperHint === 'function') {
          seedSidebarSessionWallpaperHint(id, initialSessionId, pendingHint)
        }
        let imported, historyNotice, historyWarning = false
        if (target.selection) imported = await nativeSessionRequest(id, { input: { selection: target.selection } })
        else if (target.sessionId?.startsWith('saved:')) imported = await projectCall({ action: 'import-saved', sessionId: target.sessionId })
        else if (target.refreshNative) refreshNativeLater(id, target.sessionId)
        if (imported) {
          id = imported.hostId ?? id
          const shared = imported.sharedSession
          if (shared) {
            if (kodeEmbedded() && id === 'local' && shared.runtime === 'gui') {
              showShared(null)
              window.kodeHost.request('open-session', { session: shared.session_uuid, tab: shared.id })
            } else {
              if ((transport?.current ?? 'local') !== id) await switchHost(id)
              showShared({ session: shared, host: id })
            }
            return true
          }
          showShared(null)
          target = { ...target, sessionId: imported.sessionId }
          const importedAvatarId = imported.avatarId ?? imported.avatar_id ?? imported.agent?.avatar?.id ?? pendingHint?.avatarId ?? null
          if (imported.sessionId && (importedAvatarId || pendingHint?.partnerMain) && typeof seedSidebarSessionWallpaperHint === 'function') {
            seedSidebarSessionWallpaperHint(id, imported.sessionId, {
              avatarId: importedAvatarId,
              partnerMain: Boolean(pendingHint?.partnerMain),
              botId: pendingHint?.botId ?? null,
              source: (imported.avatarId || imported.avatar_id || imported.agent?.avatar?.id) ? 'imported' : (pendingHint?.source ?? 'saved-remap'),
            })
            if (initialSessionId && initialSessionId !== imported.sessionId && initialSessionId.startsWith('saved:') && typeof clearSessionAvatarHint === 'function') {
              clearSessionAvatarHint(id, initialSessionId)
            }
          }
          if (imported.historyPending) {
            historyNotice = '暂时无法同步全部原生历史，已打开现有会话。'
            historyWarning = true
          } else if (!imported.reloaded && imported.historyWindow?.truncated) {
            historyNotice = kodeT('已加载最近 {n} 条消息', { n: imported.historyWindow.count })
          }
        }
        const { avatarHint: _avatarHint, ...switchTarget } = target ?? {}
        await switchHost(id, switchTarget)
        if (typeof markDshStartup === 'function') markDshStartup('session-opened')
        if (historyNotice) notify(historyNotice, historyWarning)
        if (target.resume || target.selection || imported?.reloaded) void refreshWorkspaceDirectory()
        return true
      } catch (error) {
        if (target.resume) setError(error.message)
        else notify(error.message, true)
      }
      finally { clearTimeout(feedback); sessionOpening.set(false); opening.current = false; setBusy(false) }
    }
    const open = id => {
      showShared(null)
      const route = merged.routes.get(id), hostId = route?.hostId ?? currentHost, sessionId = route?.id ?? id
      const row = merged.sessions.byId[id] ?? data.hosts.find(host => host.id === hostId)?.sessions?.find(item => item.id === sessionId)
      const avatarHint = typeof resolveSidebarSessionAvatarHint === 'function'
        ? resolveSidebarSessionAvatarHint({
          hostId,
          sessionId,
          row,
          directory: data,
          botsData: hostId === currentHost ? bots.data : undefined,
        })
        : null
      if (typeof seedSidebarSessionWallpaperHint === 'function') {
        seedSidebarSessionWallpaperHint(hostId, sessionId, avatarHint)
      }
      // A local session already live in this Host's DSH runtime owns its writer
      // directly; POST /api/kode/native-sessions is a no-op for it, so open it
      // synchronously without a blocking HTTP round-trip.
      // Note: DSH's lineage view strips `agentAvailable` from `source.byId[id]`,
      // so inspect the underlying session manager snapshot and live bindings.
      const sessionsService = avatarContext?.get?.('sessions')
      const rawSummary = sessionsService?.manager?.getListSnapshot?.()?.byId?.[id]
      const liveLocal = !route && !sessionId.startsWith('saved:') && (
        source.byId[id]?.agentAvailable === true
        || rawSummary?.agentAvailable === true
        || Boolean(sessionsService?.binding?.(id)?.session)
      )
      if (liveLocal) {
        avatarContext?.get?.('layout')?.selectPanel?.(null)
        props.open(id)
        return
      }
      const refreshNative = data.hosts.find(host => host.id === hostId)?.sessions.some(row => row.id === sessionId && row.nativeThreadId && !row.running)
      if (route || refreshNative) void navigate(hostId, { sessionId, refreshNative, avatarHint })
      else {
        avatarContext?.get?.('layout')?.selectPanel?.(null)
        props.open(id)
      }
    }
    const resumeRows = resumeCandidates(data.hosts, resumeTarget, resumeQuery, nativePage.rows, {
      archivedSessionIds: resumeTarget?.hostId === currentHost ? lifecycleWorkspaces.archivedSessionIds : undefined,
      statusFilter: resumeStatusFilter,
      sortKey: resumeSort.key,
      sortDir: resumeSort.dir,
    })
    const resumeArchivedIds = resumeTarget?.hostId === currentHost ? lifecycleWorkspaces.archivedSessionIds : undefined
    const resumeTotalCount = resumeQuery.trim() || resumeStatusFilter !== 'all'
      ? resumeCandidates(data.hosts, resumeTarget, '', nativePage.rows, { archivedSessionIds: resumeArchivedIds }).length
      : resumeRows.length
    const activateResumeRow = async row => {
      if (!row || !resumeTarget || busy || opening.current) return
      const hostId = resumeTarget.hostId
      const localId = row.localSessionId ?? row.id
      const resumeRow = localId ? data.hosts.find(host => host.id === hostId)?.sessions?.find(item => item.id === localId) : null
      const avatarHint = typeof resolveSidebarSessionAvatarHint === 'function'
        ? resolveSidebarSessionAvatarHint({
          hostId,
          sessionId: localId,
          row: resumeRow ?? (resumeTarget.profile ? { agent: resumeTarget.profile, model: row.model } : null),
          directory: data,
          botsData: hostId === currentHost ? bots.data : undefined,
        })
        : null
      if (!row.imported) {
        if (await navigate(hostId, { selection: row.selection, resume: true, avatarHint })) closeResume()
        return
      }
      if (localId?.startsWith('saved:')) {
        if (await navigate(hostId, { sessionId: localId, selection: row.selection, refreshNative: !row.selection, resume: true, avatarHint })) closeResume()
        return
      }
      if (row.archived && localId) {
        setBusy(true); setError('')
        try {
          const viewId = hostId === currentHost ? localId : foreignId(hostId, localId)
          unarchivedIds.current.add(viewId)
          if (hostId === currentHost && !merged.routes.has(localId) && typeof props.unarchiveSession === 'function') {
            await props.unarchiveSession(localId)
          } else {
            await projectCall({ action: 'host-operation', id: hostId, operation: 'unarchive-session', args: { sessionId: localId } })
          }
        } catch (err) {
          setError(err?.message ?? String(err))
          setBusy(false)
          return
        }
        setBusy(false)
      }
      if (await navigate(hostId, { sessionId: localId, refreshNative: !row.running, resume: true, avatarHint })) closeResume()
    }
    const mutate = async (id, operation, args) => {
      const route = merged.routes.get(id)
      await projectCall({ action: 'host-operation', id: route.hostId, operation, args })
      await refreshWorkspaceDirectory()
    }
    const requestRename = (id, currentTitle) => {
      const route = merged.routes.get(id)
      routedRename = route && { id, hostId: route.hostId, sessionId: route.id }
      props.requestSessionRename(id, currentTitle)
    }
    const sessionOperation = (id, operation) => {
      const route = merged.routes.get(id)
      if (operation === 'unarchive-session') unarchivedIds.current.add(id)
      else if (operation === 'archive-session') unarchivedIds.current.delete(id)
      void mutate(id, operation, { sessionId: route.id }).catch(error => notify(error.message, true))
    }
    const renderSlot = (name, owner, options) => {
      if (name === 'sidebar.session.row.trailing') {
        const row = decorated.sessions.byId[owner.sessionId]
        const raw = row?.title || row?.displayTitle
        const original = merged.routes.has(owner.sessionId) ? null : props.renderSlot(name, owner, options)
        if (!parseSessionIntentTitle(raw, row?.intent).intent) return original
        return h(React.Fragment, null, original, h(SidebarIntentTitle, { raw, intent: row?.intent }))
      }
      const route = merged.routes.get(owner?.sessionId)
      if (!route || !name.startsWith('sidebar.')) return props.renderSlot(name, owner, options)
      if (name === 'sidebar.session.row.leading') return h(SidebarAgentAvatar, { ...owner, useSessionStatus: props.useSessionStatus })
      if (name === 'sidebar.session.row.hover') return props.renderSlot(name, owner, options)
      if (['sidebar.workspaces.session.menu.item', 'sidebar.workspaces.session.row.action'].includes(name)) {
        // Reuse the shipped action components with host-qualified state and commands.
        // Their icons, hover buttons and menu-close behavior stay identical locally and remotely.
        const allowed = name.endsWith('menu.item') ? ['pin', 'rename', 'kode-avatar', 'archive'] : ['pin', 'archive']
        return h(React.Fragment, null, ...slots.entries(name).filter(entry => allowed.includes(entry.options.id)).map(entry => h(entry.component, {
          ...owner, key: entry.options.id, t: props.t, useShortcuts: props.useShortcuts,
          useSessionAccess: props.useSessionAccess,
          useMenuOpenState: () => options.hookContext,
          usePinned: select => select(new Set(merged.workspaces.pinnedSessionIds)),
          useArchived: select => select(new Set(lifecycleWorkspaces.archivedSessionIds)),
          requestSessionRename: requestRename,
          ...Object.fromEntries([['pinSession', 'pin-session'], ['unpinSession', 'unpin-session'], ['archiveSession', 'archive-session'], ['unarchiveSession', 'unarchive-session']].map(([key, operation]) => [key, id => sessionOperation(id, operation)])),
        })))
      }
      return null
    }
    const { remoteCss, savedCss } = React.useMemo(() => {
      const remote = merged.remoteRows.map(row => {
        const selector = `[data-row-key=${cssString('workspace:'+row.id)}]`
        return `${selector}>span:first-child{position:relative}${selector}>span:first-child>svg{visibility:hidden}${selector}>span:first-child::before{content:"";position:absolute;width:16px;height:16px;background:currentColor;mask:${remoteComputerMask} center/contain no-repeat;-webkit-mask:${remoteComputerMask} center/contain no-repeat}${selector}>span:nth-child(3){flex-direction:row;align-items:center;gap:6px}${selector}>span:nth-child(3)::after{content:${cssString(row.name)};font-size:10px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:95px;flex-shrink:0}${row.placeholder ? `${selector}>span:last-child>button:first-child{display:none}${row.placeholder === 'connecting' ? `${selector}>span:last-child{visibility:hidden}` : ''}` : ''}`
      }).join('\n')
      const saved = [...merged.routes].filter(([id, route]) => route.id?.startsWith('saved:') && !(merged.sessions.byId[id]?.updatedAt > 0)).map(([id]) => {
        const selector = `[data-row-key=${cssString('session:'+id)}]>span:nth-child(3)`
        return `${selector}{font-size:0;visibility:hidden}${selector}::after{content:${cssString(kodeT('已保存'))};font-size:12px;visibility:visible}`
      }).join('\n')
      return { remoteCss: remote, savedCss: saved }
    }, [merged.remoteRows, merged.routes, merged.sessions.byId])
    const foldState = React.useMemo(() => {
      const archived = new Set([...merged.workspaces.archivedSessionIds, ...decorated.archivedIds])
      const folds = new Map(decorated.foldedChildren.filter(row => !archived.has(row.id)).map(row => [row.id, row]))
      const localLinks = ownsNativeCatalog && currentHost === 'local'
        ? linkedSessions.filter(link => !link.archived && !archived.has(link.child))
        : []
      const visible = new Set(merged.sessions.ids)
      for (const link of localLinks) {
        if (!visible.has(link.child)) continue
        folds.set(link.child, { id: link.child, parent_session_id: link.parent, title: link.title ?? '' })
      }
      const foldedByParent = workspaceChildSessions(decorated.sessions, [...folds.values()])
      const foldedChildParents = new Map()
      for (const [parentId, children] of foldedByParent) {
        for (const child of children) foldedChildParents.set(child.id, parentId)
      }
      const foldedCss = [...foldedByParent.values()].flat()
        .map(row => `[data-row-key=${cssString('session:'+row.id)}]{display:none}`).join('\n')
      const parentChildLinks = [
        ...[...folds.values()].map(row => ({ parent: row.parent_session_id, child: row.id })),
        ...localLinks.filter(link => !folds.has(link.child)),
      ]
      return { foldedChildParents, foldedCss, parentChildLinks }
    }, [decorated.foldedChildren, decorated.archivedIds, decorated.sessions, ownsNativeCatalog, currentHost, merged.workspaces.archivedSessionIds, merged.sessions.ids, linkedSessions])
    const { foldedChildParents, foldedCss, parentChildLinks } = foldState
    const wide = props.wide !== false
    const isSshRemote = currentHost !== 'local'
    const workspacesHidden = useSidebarWorkspacesHidden()
    const effectiveWorkspacesHidden = isSshRemote ? false : workspacesHidden
    const botsCollapsed = typeof botsCollapseStore?.subscribe === 'function'
      ? useSyncExternalStore(botsCollapseStore.subscribe, botsCollapseStore.getSnapshot)
      : false
    const worktreesCollapsed = typeof worktreesCollapseStore?.subscribe === 'function'
      ? useSyncExternalStore(worktreesCollapseStore.subscribe, worktreesCollapseStore.getSnapshot)
      : false
    const sectionOrder = useSidebarSectionOrder()
    const sectionOrderRef = React.useRef(sectionOrder)
    sectionOrderRef.current = sectionOrder
    const orderIndex = key => {
      const idx = sectionOrder.indexOf(key)
      return idx >= 0 ? idx : DEFAULT_SIDEBAR_SECTION_ORDER.indexOf(key)
    }
    const sectionScroller = typeof props.useSectionScroller === 'function' ? props.useSectionScroller() : null
    const noopSectionScroller = React.useMemo(() => ({ bindScrollerRef() {} }), [])
    const noopUseSectionScroller = React.useCallback(() => noopSectionScroller, [noopSectionScroller])
    const nativeUseSectionScroller = typeof props.useSectionScroller === 'function'
      ? (wide && effectiveWorkspacesHidden ? noopUseSectionScroller : props.useSectionScroller)
      : props.useSectionScroller
    const openPartnerSession = id => {
      if (!id) return
      closeLocalRemoteView()
      const rawId = typeof id === 'string' && id.startsWith('kode-host:local/')
        ? decodeURIComponent(id.slice('kode-host:local/'.length))
        : id
      // A remote partner's conversation lives on that remote host; opening it
      // must stay in the SSH scope instead of switching back to this device.
      if (currentHost !== 'local') { open(rawId); return }
      if (typeof resolveSidebarSessionAvatarHint === 'function' && typeof seedSidebarSessionWallpaperHint === 'function') {
        const hintInfo = resolveSidebarSessionAvatarHint({
          hostId: 'local',
          sessionId: rawId,
          directory: data,
          botsData: bots.data,
        })
        seedSidebarSessionWallpaperHint('local', rawId, hintInfo)
      }
      avatarContext?.get?.('layout')?.selectPanel?.(null)
      if (typeof openBotChat === 'function') void openBotChat(rawId)
      else open(rawId)
    }
    const waitingForTree = !effectiveWorkspacesHidden && !firstPaint && wide
    useEffect(() => {
      if (!wide || isSshRemote) return undefined
      return attachSidebarSectionDrag({
        root: treeRoot,
        getOrder: () => sectionOrderRef.current,
        onReorder: setSidebarSectionOrder,
      })
    }, [wide, isSshRemote])
    const botsOwnsScroller = !isSshRemote && wide && effectiveWorkspacesHidden && !botsCollapsed
      && (worktreesCollapsed || orderIndex('bots') < orderIndex('worktrees'))
    const worktreesOwnsScroller = !isSshRemote && wide && effectiveWorkspacesHidden && !worktreesCollapsed && !botsOwnsScroller
    const botsBindScrollerRef = botsOwnsScroller ? sectionScroller?.bindScrollerRef : undefined
    const worktreesBindScrollerRef = worktreesOwnsScroller ? sectionScroller?.bindScrollerRef : undefined
    const sshHostInfo = isSshRemote
      ? (data.hosts.find(host => host.id === currentHost) ?? { id: currentHost, name: currentHost, status: 'online' })
      : null
    const sshPairedDevice = isSshRemote && typeof pairedHost === 'function'
      ? devices.devices.find(device => device.online && device.device_id !== devices.selfDeviceId && pairedHost(device, [sshHostInfo]))
      : null
    const sshState = !isSshRemote ? 'ready'
      : hostState?.switching ? 'switching'
        : sshHostInfo?.status === 'offline' ? 'offline'
          : sshHostInfo?.status === 'connecting' ? 'syncing'
            : 'online'
    const sshBusySync = sshState === 'switching' || sshState === 'syncing'
    const sshSessionCount = isSshRemote ? decorated.sessions.ids.length : 0
    const startSshRemoteSession = () => {
      if (sshPairedDevice) {
        setRemoteCreation({ device: sshPairedDevice, path: '' })
        return
      }
      const firstWorkspace = lifecycleWorkspaces.items[0]
      if (firstWorkspace) {
        closeLocalRemoteView()
        props.startSession?.(firstWorkspace.workspaceId)
        return
      }
      window.dispatchEvent?.(new CustomEvent('kode-create-project', { detail: {} }))
    }
    return h('div', {
      className: 'kode-unified-workspaces',
      'aria-busy': busy || waitingForTree,
      'data-device-scope': isSshRemote ? 'remote' : 'local',
      'data-remote-kind': isSshRemote ? 'ssh' : 'local',
      'data-kode-tree-pending': waitingForTree || undefined,
      'data-workspaces-hidden': effectiveWorkspacesHidden ? 'true' : undefined,
      'data-sidebar-rail': wide ? undefined : 'true',
      style: wide && !isSshRemote ? {
        '--kode-bots-section-order': String(orderIndex('bots')),
        '--kode-worktrees-section-order': String(orderIndex('worktrees')),
        '--kode-ws-section-order': String(orderIndex('workspaces')),
      } : undefined,
      ref: treeRoot,
    },
      isSshRemote && wide && h('div', { className: 'kode-remote-ssh-header' },
        h('div', { className: 'kode-remote-device-banner', 'data-state': sshState },
          h('div', { className: 'kode-remote-device-banner-title' },
            typeof deviceStateDot === 'function' && deviceStateDot(sshState),
            h('span', { className: 'kode-remote-device-state-text' }, `${kodeT('SSH 连接')} · ${kodeT(deviceStateLabel?.[sshState] ?? '在线')}`),
            sshState === 'online' && sshSessionCount > 0 && h('span', { className: 'kode-remote-count-badge' }, String(sshSessionCount)),
          ),
          h('div', { className: 'kode-remote-device-banner-actions' },
            h('button', {
              type: 'button',
              className: 'kode-remote-icon-btn',
              title: kodeT('重试'),
              'aria-label': kodeT('重试'),
              disabled: sshBusySync,
              onClick: () => void refreshWorkspaceDirectory({ invalidated: true }),
            }, h(AccountRefreshIcon, { size: 13, className: sshBusySync ? 'kode-spin' : undefined, 'aria-hidden': true })),
          ),
        ),
        sshState === 'online' && h('button', {
          type: 'button',
          className: 'kode-remote-new-session-btn',
          'data-kode-remote-create': 'true',
          title: kodeT('新建远端会话'),
          'aria-label': kodeT('新建远端会话'),
          onClick: startSshRemoteSession,
        },
          h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, '新建远端会话')),
      ),
      isSshRemote && !wide && h('div', { className: 'kode-remote-sidebar-compact', 'data-device-scope': 'remote' },
        h(Button, { size: 'sm', variant: 'outline', title: kodeT('返回此设备'), 'aria-label': kodeT('返回此设备'), 'data-kode-return-local': 'true', onClick: () => { void returnToLocalDevice().catch(() => {}) } }, '←')),
      !isSshRemote && typeof PaSidebarCard === 'function' && h(PaSidebarCard, {
        wide,
        expandSidebar: props.expandSidebar,
      }),
      typeof BotsSidebarSection === 'function' && h(BotsSidebarSection, {
        wide,
        host: currentHost,
        openSession: openPartnerSession,
        expandSidebar: props.expandSidebar,
        workspacesHidden: wide && effectiveWorkspacesHidden,
        bindScrollerRef: botsBindScrollerRef,
      }),
      !isSshRemote && typeof WorktreesSidebarSection === 'function' && h(WorktreesSidebarSection, {
        wide,
        expandSidebar: props.expandSidebar,
        isSolo: wide && effectiveWorkspacesHidden,
        bindScrollerRef: worktreesBindScrollerRef,
        openSession: openPartnerSession,
      }),
      !effectiveWorkspacesHidden && waitingForTree && h(LoadingStatus, { label: '正在读取工作区会话' }),
      !effectiveWorkspacesHidden && h(MemoSessionStatusAvatars, { root: treeRoot, rows: merged.sessions.byId, workspaces: merged.workspaces.items,
        archivedSessionIds: lifecycleWorkspaces.archivedSessionIds, links: parentChildLinks, foldedChildParents }),
      !isSshRemote && h(WorkspaceHeaderCollapseControl, {
        root: treeRoot,
        wide,
        collapsed: effectiveWorkspacesHidden,
        onToggle: () => setSidebarWorkspacesHidden(!sidebarWorkspacesHiddenStore.getSnapshot()),
        onExpand: () => setSidebarWorkspacesHidden(false),
      }),
      h('style', null, remoteCss + savedCss + foldedCss),
      notice && h(Toast, { key: notice.id, text: notice.text, icon: notice.warning ? h(IconWarningOutlineRegular) : undefined,
        onDone: () => setNotice(current => current?.id === notice.id ? null : current) }),
      h(native, { ...props, useSectionScroller: nativeUseSectionScroller, actions: workspaceActions, useSessions: useDecoratedSessions, useWorkspaces: useLifecycleWorkspaces, open, renderSlot, requestSessionRename: requestRename,
        startSession: (id, options) => {
          const route = merged.routes.get(id)
          if (route?.placeholder) return void navigate(route.hostId, { create: true })
          const workspacePath = merged.workspaces.items.find(workspace => workspace.workspaceId === id)?.path
            ?? data.hosts.find(host => host.id === currentHost)?.workspaces?.find(workspace => workspace.id === id)?.path
          const liveWorkspaces = ownsNativeCatalog
            ? avatarContext?.get?.('workspaces')?.list?.getSnapshot() ?? workspaceSource : workspaceSource
          if (route || (workspacePath && !liveWorkspaces.items.some(workspace => workspace.workspaceId === id))) {
            return void navigate(route?.hostId ?? currentHost, { workspaceId: route?.id ?? id, workspacePath, startSession: true, options })
          }
          closeLocalRemoteView()
          props.startSession(id, options)
        },
        renameWorkspace: (id, title) => merged.routes.has(id) ? mutate(id, 'rename-workspace', { workspaceId: merged.routes.get(id).id, title }) : props.renameWorkspace(id, title),
        deleteWorkspace: id => merged.routes.has(id) ? mutate(id, 'delete-workspace', { workspaceId: merged.routes.get(id).id }) : props.deleteWorkspace(id),
        insertWorkspaceBefore: (id, before) => {
          const route = merged.routes.get(id), anchor = merged.routes.get(before)
          if ((route?.hostId ?? currentHost) !== (anchor?.hostId ?? currentHost) && before) return Promise.reject(new Error('项目排序只能在同一主机内调整。'))
          return route ? mutate(id, 'reorder-workspace', { workspaceId: route.id, beforeWorkspaceId: anchor?.id }) : props.insertWorkspaceBefore(id, before)
        },
        unarchiveSession: id => { unarchivedIds.current.add(id); return merged.routes.has(id) ? mutate(id, 'unarchive-session', { sessionId: merged.routes.get(id).id }) : props.unarchiveSession(id) },
      }),
      remoteCreation && h(RemoteSessionForm, {
        devices: [remoteCreation.device], initialPath: remoteCreation.path, onClose: () => setRemoteCreation(null),
      }),
      h(ImportSessionModal, {
        open: Boolean(resumeTarget),
        target: resumeTarget,
        rows: resumeRows,
        totalCount: resumeTotalCount,
        query: resumeQuery,
        onQueryChange: setResumeQuery,
        statusFilter: resumeStatusFilter,
        onStatusFilterChange: setResumeStatusFilter,
        sort: resumeSort,
        onSortChange: setResumeSort,
        nativePage,
        busy,
        error,
        onSelectProfile: profile => {
          if (!resumeTarget || !profile || profile.id === resumeTarget.profile?.id) return
          try { localStorage.setItem(RESUME_PROFILE_KEY, profile.id) } catch { /* best effort */ }
          const next = { ...resumeTarget, profile }
          setError('')
          setResumeTarget(next)
          void loadNativePage(next)
        },
        onActivateRow: activateResumeRow,
        onLoadMore: cursor => { if (resumeTarget) void loadNativePage(resumeTarget, cursor) },
        onClose: closeResume,
      }),
    )
  }
  const SIDEBAR_SECTION_ORDER_KEY = 'kode.dsh.sidebarSectionOrder'
  const DEFAULT_SIDEBAR_SECTION_ORDER = ['bots', 'worktrees', 'workspaces']
  function normalizeSidebarSectionOrder(raw) {
    const allowed = new Set(DEFAULT_SIDEBAR_SECTION_ORDER)
    const out = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (allowed.has(item) && !out.includes(item)) out.push(item)
      }
    }
    for (const fallback of DEFAULT_SIDEBAR_SECTION_ORDER) {
      if (!out.includes(fallback)) out.push(fallback)
    }
    return out
  }
  function reorderSidebarSectionOrder(order, sourceKey, targetKey, edge = 'before') {
    const base = normalizeSidebarSectionOrder(order)
    if (!base.includes(sourceKey) || !base.includes(targetKey) || sourceKey === targetKey) return base
    const remaining = base.filter(key => key !== sourceKey)
    const targetIdx = remaining.indexOf(targetKey)
    const insertAt = edge === 'after' ? targetIdx + 1 : targetIdx
    remaining.splice(insertAt, 0, sourceKey)
    return remaining
  }
  let sidebarSectionOrder = (() => {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY) : null
      return normalizeSidebarSectionOrder(raw ? JSON.parse(raw) : null)
    } catch {
      return [...DEFAULT_SIDEBAR_SECTION_ORDER]
    }
  })()
  const sidebarSectionOrderListeners = new Set()
  const sidebarSectionOrderStore = {
    subscribe: fn => { sidebarSectionOrderListeners.add(fn); return () => sidebarSectionOrderListeners.delete(fn) },
    getSnapshot: () => sidebarSectionOrder,
  }
  function setSidebarSectionOrder(next) {
    const normalized = normalizeSidebarSectionOrder(next)
    if (normalized.every((key, idx) => sidebarSectionOrder[idx] === key)) return
    sidebarSectionOrder = normalized
    try { localStorage?.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify(sidebarSectionOrder)) } catch { /* ignore */ }
    for (const listener of sidebarSectionOrderListeners) listener()
  }
  function useSidebarSectionOrder() {
    return useSyncExternalStore(sidebarSectionOrderStore.subscribe, sidebarSectionOrderStore.getSnapshot)
  }
  let suppressSidebarSectionClickUntil = 0
  function markSuppressSidebarSectionClick(durationMs = 260) {
    suppressSidebarSectionClickUntil = Math.max(suppressSidebarSectionClickUntil, Date.now() + durationMs)
  }
  function shouldSuppressSidebarSectionClick(el) {
    if (Date.now() < suppressSidebarSectionClickUntil) return true
    return Boolean(el?.closest?.('[data-kode-drag-suppress="true"]'))
  }
  const SIDEBAR_HEADER_SELECTOR = '[data-sidebar-bots-header],[data-sidebar-worktrees-header],[data-sidebar-workspace-header]'
  const SIDEBAR_NON_DRAG_SELECTOR = 'button,input,textarea,select,a,[role="button"],[data-kode-bots-header-actions],[data-kode-worktrees-header-actions],[class*="headerActions"],[class*="searchSlot"],[class*="searchExpanded"]'
  function attachSidebarSectionDrag({ root, getOrder, onReorder, holdMs = 220 } = {}) {
    const scope = root?.current ?? root
    if (!scope || typeof scope.addEventListener !== 'function') return () => {}
    const doc = scope.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const listenersTarget = win ?? doc ?? scope
    let state = null

    const clearMarkers = () => {
      scope.removeAttribute?.('data-kode-dragging-section')
      for (const node of scope.querySelectorAll?.('[data-kode-section-key]') ?? []) {
        node.removeAttribute?.('data-kode-section-dragging')
        node.removeAttribute?.('data-kode-drop-edge')
      }
    }
    const resolveSectionForHeader = header => {
      let cur = header
      while (cur && cur.parentElement && cur.parentElement !== scope) cur = cur.parentElement
      if (cur?.hasAttribute?.('data-kode-section-key')) return cur
      return header?.closest?.('[data-kode-section-key]') ?? cur ?? null
    }
    const orderedSections = () => {
      const order = normalizeSidebarSectionOrder(getOrder?.())
      const map = new Map()
      for (const node of scope.querySelectorAll?.('[data-kode-section-key]') ?? []) {
        const key = node.getAttribute?.('data-kode-section-key')
        if (key && !map.has(key)) map.set(key, node)
      }
      return order.map(key => ({ key, el: map.get(key) })).filter(entry => Boolean(entry.el))
    }
    const updateDropTarget = clientY => {
      if (!state?.active) return
      const entries = orderedSections()
      for (const entry of entries) entry.el.removeAttribute?.('data-kode-drop-edge')
      const others = entries.filter(entry => entry.key !== state.sourceKey && typeof entry.el.getBoundingClientRect === 'function')
      if (!others.length) { state.targetKey = null; return }
      others.sort((a, b) => a.el.getBoundingClientRect().top - b.el.getBoundingClientRect().top)
      let chosen = others[others.length - 1]
      let edge = 'after'
      for (const entry of others) {
        const rect = entry.el.getBoundingClientRect()
        const mid = rect.top + rect.height / 2
        if (clientY < mid) {
          chosen = entry
          edge = 'before'
          break
        }
      }
      state.targetKey = chosen.key
      state.edge = edge
      chosen.el.setAttribute?.('data-kode-drop-edge', edge)
    }
    const detachWindowListeners = () => {
      listenersTarget?.removeEventListener?.('pointermove', onPointerMove, true)
      listenersTarget?.removeEventListener?.('pointerup', onPointerUp, true)
      listenersTarget?.removeEventListener?.('pointercancel', onPointerCancel, true)
      listenersTarget?.removeEventListener?.('keydown', onKeyDown, true)
    }
    const cleanup = (suppressClick = false) => {
      if (state?.timer) clearTimeout(state.timer)
      detachWindowListeners()
      clearMarkers()
      if (suppressClick) {
        markSuppressSidebarSectionClick()
        scope.setAttribute?.('data-kode-drag-suppress', 'true')
        const swallowClick = ev => {
          ev.stopPropagation?.()
          ev.preventDefault?.()
        }
        scope.addEventListener?.('click', swallowClick, true)
        setTimeout(() => {
          scope.removeEventListener?.('click', swallowClick, true)
          scope.removeAttribute?.('data-kode-drag-suppress')
        }, 120)
      }
      state = null
    }
    const onPointerMove = event => {
      if (!state) return
      const clientX = event.clientX ?? state.startX
      const clientY = event.clientY ?? state.startY
      if (!state.active) {
        if (Math.hypot(clientX - state.startX, clientY - state.startY) >= 6) cleanup(false)
        return
      }
      event.preventDefault?.()
      updateDropTarget(clientY)
    }
    const onPointerUp = event => {
      if (!state) return
      const wasActive = state.active
      const sourceKey = state.sourceKey
      let targetKey = state.targetKey
      let edge = state.edge
      if (wasActive && typeof event?.clientY === 'number') {
        updateDropTarget(event.clientY)
        targetKey = state.targetKey
        edge = state.edge
      }
      cleanup(wasActive)
      if (wasActive && targetKey && targetKey !== sourceKey) {
        onReorder?.(reorderSidebarSectionOrder(getOrder?.(), sourceKey, targetKey, edge))
      }
    }
    const onPointerCancel = () => cleanup(Boolean(state?.active))
    const onKeyDown = event => {
      if (event?.key === 'Escape' && state) cleanup(Boolean(state.active))
    }
    const onPointerDown = event => {
      if (scope.getAttribute?.('data-sidebar-rail') === 'true') return
      if (event.button !== undefined && event.button !== 0) return
      const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
      const header = target?.closest?.(SIDEBAR_HEADER_SELECTOR)
      if (!header) return
      if (target?.closest?.(SIDEBAR_NON_DRAG_SELECTOR)) return
      const sectionEl = resolveSectionForHeader(header)
      const sourceKey = sectionEl?.getAttribute?.('data-kode-section-key')
        ?? (header.hasAttribute?.('data-sidebar-bots-header') ? 'bots'
          : header.hasAttribute?.('data-sidebar-worktrees-header') ? 'worktrees'
            : 'workspaces')
      if (!sectionEl) return
      cleanup(false)
      const startX = event.clientX ?? 0
      const startY = event.clientY ?? 0
      state = {
        sourceKey,
        sectionEl,
        startX,
        startY,
        active: false,
        targetKey: null,
        edge: 'before',
        timer: setTimeout(() => {
          if (!state) return
          state.active = true
          scope.setAttribute?.('data-kode-dragging-section', state.sourceKey)
          state.sectionEl.setAttribute?.('data-kode-section-dragging', 'true')
          updateDropTarget(state.startY)
        }, holdMs),
      }
      listenersTarget?.addEventListener?.('pointermove', onPointerMove, true)
      listenersTarget?.addEventListener?.('pointerup', onPointerUp, true)
      listenersTarget?.addEventListener?.('pointercancel', onPointerCancel, true)
      listenersTarget?.addEventListener?.('keydown', onKeyDown, true)
    }
    scope.addEventListener('pointerdown', onPointerDown)
    return () => {
      scope.removeEventListener?.('pointerdown', onPointerDown)
      cleanup(false)
    }
  }
  function WorkspaceHeaderCollapseControl({ root, wide, collapsed, onToggle, onExpand }) {
    const [mount, setMount] = useState(null)
    const collapsedRef = React.useRef(collapsed)
    collapsedRef.current = collapsed
    const onToggleRef = React.useRef(onToggle)
    onToggleRef.current = onToggle
    const onExpandRef = React.useRef(onExpand)
    onExpandRef.current = onExpand
    useEffect(() => {
      if (!wide) { setMount(null); return }
      const scope = root?.current
      if (!scope || typeof scope.querySelector !== 'function') { setMount(null); return }
      let frame, scheduled = false, disposed = false, boundHeader = null, wasSearchExpanded = false, collapseSlot = null
      const readSearchExpanded = header => Boolean(
        header?.querySelector?.('[class*="searchExpanded"],[class*="sectionLabelHidden"],[class*="searchButton"][aria-expanded="true"]'),
      )
      const elementOf = node => (node?.nodeType === 1 ? node : node?.parentElement)
      const onHeaderCaptureClick = event => {
        if (!collapsedRef.current) return
        if (elementOf(event.target)?.closest?.('[class*="searchSlot"]')) onExpandRef.current?.()
      }
      const onHeaderBubbleClick = event => {
        if (!boundHeader) return
        if (elementOf(event.target)?.closest?.('.kode-ws-collapse-btn,.kode-ws-collapse-slot,button,input,textarea,select,a,[role="button"],[class*="headerActions"],[class*="searchSlot"],[class*="searchExpanded"]')) return
        if (readSearchExpanded(boundHeader)) return
        if (shouldSuppressSidebarSectionClick(boundHeader)) return
        onToggleRef.current?.()
      }
      const onHeaderFocusIn = event => {
        if (!collapsedRef.current) return
        if (elementOf(event.target)?.closest?.('[class*="searchInput"],[class*="searchExpanded"]')) onExpandRef.current?.()
      }
      const detachHeader = () => {
        if (collapseSlot) {
          collapseSlot.remove?.()
          collapseSlot = null
        }
        if (!boundHeader) return
        boundHeader.removeEventListener?.('click', onHeaderCaptureClick, true)
        boundHeader.removeEventListener?.('click', onHeaderBubbleClick)
        boundHeader.removeEventListener?.('focusin', onHeaderFocusIn)
        boundHeader = null
      }
      const locate = () => {
        frame = undefined
        scheduled = false
        if (disposed) return
        const header = scope.querySelector('[data-sidebar-workspace-header]')
        if (!header) {
          detachHeader()
          wasSearchExpanded = false
          setMount(null)
          return
        }
        let sectionEl = header.parentElement
        while (sectionEl && sectionEl.parentElement !== scope) sectionEl = sectionEl.parentElement
        if (sectionEl && sectionEl !== scope) sectionEl.setAttribute?.('data-kode-section-key', 'workspaces')
        if (header !== boundHeader) {
          detachHeader()
          boundHeader = header
          wasSearchExpanded = readSearchExpanded(header)
          header.addEventListener?.('click', onHeaderCaptureClick, true)
          header.addEventListener?.('click', onHeaderBubbleClick)
          header.addEventListener?.('focusin', onHeaderFocusIn)
        }
        const searchExpanded = readSearchExpanded(header)
        if (searchExpanded && !wasSearchExpanded && collapsedRef.current) onExpandRef.current?.()
        wasSearchExpanded = searchExpanded
        const labelEl = header.querySelector?.('[class*="sectionLabel"]')
        let next = null
        if (labelEl && typeof labelEl.after === 'function' && header.ownerDocument?.createElement) {
          if (!collapseSlot || !collapseSlot.isConnected) {
            collapseSlot = header.querySelector?.('.kode-ws-collapse-slot') ?? header.ownerDocument.createElement('span')
            collapseSlot.className = 'kode-ws-collapse-slot'
            labelEl.after(collapseSlot)
          }
          next = collapseSlot
        } else {
          next = header.querySelector?.('[class*="headerActions"]') ?? header
        }
        setMount(previous => previous === next ? previous : next)
      }
      locate()
      if (typeof MutationObserver === 'undefined') {
        return () => { disposed = true; detachHeader() }
      }
      const observer = new MutationObserver(records => {
        if (records.every(record => Boolean(elementOf(record.target)?.closest?.('.kode-ws-collapse-btn,.kode-ws-collapse-slot')))) return
        if (!scheduled) {
          scheduled = true
          frame = requestAnimationFrame(locate)
          if (!scheduled) frame = undefined
        }
      })
      observer.observe(scope, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-sidebar-workspace-header', 'class', 'aria-expanded'],
      })
      return () => {
        disposed = true
        observer.disconnect()
        if (frame !== undefined) cancelAnimationFrame(frame)
        detachHeader()
      }
    }, [root, wide])
    if (!wide || !mount) return null
    const label = collapsed ? kodeT('展开工作区') : kodeT('折叠工作区')
    const button = h('button', {
      type: 'button',
      className: 'kode-ws-collapse-btn',
      title: label,
      'aria-label': label,
      'aria-expanded': !collapsed,
      onClick: event => { event.stopPropagation(); onToggle?.() },
    }, h('span', { className: 'kode-ws-section-chevron', 'aria-hidden': true }, h(IconChevronDownOutlineRegular, { size: 15 })))
    const content = typeof Tooltip === 'function'
      ? h(Tooltip, { label, side: 'bottom', delayMs: 500, portal: true }, button)
      : button
    return createPortal(content, mount, 'kode-ws-collapse')
  }
  function WorkspaceArrival({ uiWorkspace, workspaces, sessions, layout }) {
    const workspacesList = workspaces?.list
    const sessionsList = sessions?.list
    const workspacePhase = useSyncExternalStore(
      React.useCallback(fn => (workspacesList?.subscribe ? workspacesList.subscribe(fn) : emptyAvatarSubscribe(fn)), [workspacesList]),
      React.useCallback(() => workspacesList?.getSnapshot?.()?.phase, [workspacesList]),
    )
    const sessionPhase = useSyncExternalStore(
      React.useCallback(fn => (sessionsList?.subscribe ? sessionsList.subscribe(fn) : emptyAvatarSubscribe(fn)), [sessionsList]),
      React.useCallback(() => sessionsList?.getSnapshot?.()?.phase, [sessionsList]),
    )
    const [error, setError] = useState('')
    // Embedding hosts (Kode desktop) switch sessions by changing the hash.
    const [arrivals, setArrivals] = useState(0)
    useEffect(() => {
      const arrive = () => setArrivals(count => count + 1)
      window.addEventListener('hashchange', arrive)
      return () => window.removeEventListener('hashchange', arrive)
    }, [])
    useEffect(() => {
      if (workspacePhase !== 'ready' || sessionPhase !== 'ready') return
      const match = /^#kode-open-(session|workspace)=(.+)$/.exec(window.location.hash)
      if (!match) return
      let target
      try { target = decodeURIComponent(match[2]) } catch { setError('无法打开此会话链接。'); return }
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
      // Cancel rc.2's asynchronous saved-draft restoration before opening a link.
      layout.beginNavigation()
      // A Kode-owned conversation left on screen would hide the arriving session.
      showShared(null)
      setError('')
      if (match[1] === 'session' && typeof resolveSidebarSessionAvatarHint === 'function' && typeof seedSidebarSessionWallpaperHint === 'function') {
        const hostId = transport?.current ?? 'local'
        const hintInfo = resolveSidebarSessionAvatarHint({
          hostId,
          sessionId: target,
          directory: workspaceDirectoryStore.getSnapshot(),
        })
        seedSidebarSessionWallpaperHint(hostId, target, hintInfo)
      }
      Promise.resolve(match[1] === 'session' ? uiWorkspace.openSession(target) : uiWorkspace.openWorkspace(target)).catch(error => setError(error.message))
    }, [uiWorkspace, workspacePhase, sessionPhase, arrivals])
    return error ? h('div', { className: 'kode-navigation-error', role: 'alert' }, error) : null
  }
  function ProjectFlow({ open, busy: ownerBusy, slots, workspaces, onPicked, onCancel, initialName = '', renderFactorySlot }) {
    const { data, error: loadError } = useProjectHosts()
    const [selected, setSelected] = useState(null), [name, setName] = useState(initialName), [path, setPath] = useState(''), [picking, setPicking] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const hostId = selected ?? data.current
    const manageHosts = () => { try { openSettings(slots, 'kode-ssh'); onCancel() } catch (error) { setError(error.message) } }
    useEffect(() => { if (open) { setSelected(null); setName(initialName); setPath(''); setError('') } }, [open, initialName])
    const add = async () => {
      setError('')
      if (hostId === data.current) { setPicking(true); return }
      setBusy(true)
      try { onCancel(); await switchHost(hostId, { create: true, name }) } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    const create = async () => {
      setBusy(true); setError('')
      try { const workspace = await workspaces.create({ path }); if (name.trim() && workspace.title !== name.trim()) await workspaces.rename(workspace.workspaceId, name.trim()); await onPicked(path) } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    return h(React.Fragment, null,
      h(Modal, { open: open && !picking, title: '创建项目', closeLabel: '关闭', onClose: onCancel, className: 'kode-project-dialog', footer: h(React.Fragment, null, h(Button, { variant: 'outline', onClick: onCancel, disabled: busy }, '取消'), h(Button, { variant: 'primary', onClick: create, disabled: busy || ownerBusy || !path || hostId !== data.current }, busy ? '处理中…' : '创建项目')) },
        h('label', { className: 'kode-field' }, '项目名称', h('input', { value: name, placeholder: '项目名称（可选）', onChange: event => setName(event.target.value) })),
        h('div', { className: 'kode-project-source' }, h(SelectField, { label: '源文件夹', value: hostId, options: [...data.hosts.map(row => ({ value: row.id, label: row.id === 'local' ? '在此电脑上添加文件夹' : kodeT('在 {name} 上添加文件夹', { name: row.name }) })), { value: 'manage', label: '管理 SSH 主机…' }], onChange: value => { if (value === 'manage') { manageHosts() } else { setSelected(value); setPath(''); setError('') } }, disabled: busy }),
          path && h('p', { className: 'kode-project-path' }, path), h(Button, { variant: 'outline', onClick: add, disabled: busy || ownerBusy || Boolean(loadError) }, h(IconFolderCloseRegular, { size: 16 }), path ? '更换文件夹' : hostId !== data.current ? '连接并选择文件夹' : '添加文件夹'),
          hostId !== 'local' && h(Button, { variant: 'ghost', onClick: manageHosts, disabled: busy }, '管理 SSH 主机')),
        h(Failure, { text: error || loadError })),
      h(DirectoryFlow, { slots, renderFactorySlot, open: open && picking, busy, onCancel: () => setPicking(false), onError: message => { setPicking(false); setError(message) }, onPicked: path => { setPath(path); setPicking(false); if (!name.trim()) setName(path.split('/').filter(Boolean).at(-1) ?? '') } }),
    )
  }
  // Shared 16px line icon: monitor with a small connection mark.
  const remoteComputerSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-4M8 21h8M12 17v4M2 13h20M17 2h5v5M22 2l-7 7"/></svg>'
  const remoteComputerMask = `url("data:image/svg+xml,${encodeURIComponent(remoteComputerSvg)}")`
  function RemoteComputerIcon({ size = 16 }) {
    return h('span', { className: 'kode-remote-computer', 'aria-hidden': true, style: { width: size, height: size, maskImage: remoteComputerMask, WebkitMaskImage: remoteComputerMask } })
  }
  function ProjectHostAppearance() {
    const { data } = useProjectHosts()
    // rc.2 has no workspace-icon slot. Scope to the native project row's
    // leading folder seat; leave its hover chevron and session icons intact.
    return data.current !== 'local' ? h('style', null, `
[data-kode-remote-workspace]>svg:first-child{background:currentColor;mask:${remoteComputerMask} center/contain no-repeat;-webkit-mask:${remoteComputerMask} center/contain no-repeat}
[data-kode-remote-workspace]>svg:first-child>*{visibility:hidden}
`) : null
  }
  function HostControl({ slots, workspaces, uiWorkspace, renderFactorySlot }) {
    const { data, error: loadError } = useProjectHosts(), [open, setOpen] = useState(false), [creating, setCreating] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
    const label = data.hosts.find(row => row.id === data.current)?.name ?? '选择主机'
    return h(React.Fragment, null, h(Menu, { open, onClose: () => setOpen(false), portal: true, selectedId: data.current, items: data.hosts.map(row => ({ id: row.id, label: row.name })), footer: [{ id: 'new', label: '创建项目…' }, { id: 'manage', label: '管理 SSH 主机…' }],
      anchor: h('button', { type: 'button', className: 'kode-trigger kode-host-location', 'aria-label': kodeT('执行位置：{label}', { label }), 'aria-haspopup': 'menu', 'aria-expanded': open, disabled: busy, onClick: () => setOpen(!open) }, busy ? h(StateDot, { state: 'ongoing', size: 16, className: 'kode-status-dot' }) : h(data.current === 'local' ? IconGlobeOutlineRegular : RemoteComputerIcon, { size: 14 }), h('span', { className: 'kode-control-label' }, busy ? '正在连接…' : label), h(IconChevronDownOutlineRegular, { size: 12 })),
      onSelect: async id => { setOpen(false); if (id === 'manage') { try { openSettings(slots, 'kode-ssh') } catch (error) { setError(error.message) } return } if (id === 'new') { setCreating(true); return } if (id === data.current) return; setBusy(true); setError(''); try { await switchHost(id) } catch (error) { setError(error.message) } finally { setBusy(false) } },
    }), h(Failure, { text: error || loadError }), h(ProjectFlow, { open: creating, slots, workspaces, renderFactorySlot, onCancel: () => setCreating(false), onPicked: async path => { const workspace = await workspaces.create({ path }); await uiWorkspace?.openWorkspace(workspace.workspaceId); setCreating(false) } }))
  }
  function ProjectArrival({ slots, workspaces, uiWorkspace, renderFactorySlot }) {
    const [open, setOpen] = useState(() => window.location?.hash?.startsWith('#kode-create-project') ?? false)
    const [initialName, setInitialName] = useState(() => decodeURIComponent(window.location?.hash?.split('=').slice(1).join('=') ?? ''))
    useEffect(() => { if (open) window.history.replaceState(null, '', window.location.pathname + window.location.search) }, [])
    useEffect(() => { const show = event => { setInitialName(event.detail?.name ?? ''); setOpen(true) }; window.addEventListener('kode-create-project', show); return () => window.removeEventListener('kode-create-project', show) }, [])
    return h(ProjectFlow, { open, initialName, slots, workspaces, renderFactorySlot, onCancel: () => setOpen(false), onPicked: async path => { const workspace = await workspaces.create({ path }); await uiWorkspace.openWorkspace(workspace.workspaceId); setOpen(false) } })
  }
  function BranchPicker({ info, value, disabled, onChange }) {
    const [open, setOpen] = useState(false), [query, setQuery] = useState('')
    const selected = info?.branches?.find(row => row.ref === value)
    const matches = (info?.branches ?? []).filter(row => row.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    const choose = ref => { onChange(ref); setOpen(false) }
    const row = (ref, name, detail) => h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': value === ref, key: ref, className: 'kode-branch-option', onClick: () => choose(ref) },
      h('span', null, h('span', { className: 'kode-branch-name' }, name), h('small', null, detail)), value === ref && h(IconCheckOutlineRegular, { size: 16 }))
    return h('div', { className: 'kode-field' }, h('span', null, '起始分支'), h(Menu, {
      open: open && !disabled, onClose: () => setOpen(false), portal: true, minWidthFromAnchor: true, listClassName: 'kode-branch-popup',
      anchor: h('button', { type: 'button', className: 'kode-branch-trigger', disabled, 'aria-label': '选择起始分支', 'aria-haspopup': 'menu', 'aria-expanded': open && !disabled, onClick: () => { setQuery(''); setOpen(!open) } },
        h('span', null, selected?.name ?? (info ? kodeT('当前提交 · {branch}', { branch: info.branch || '分离的 HEAD' }) : '正在读取分支…')), h(IconChevronDownOutlineRegular, { size: 14 })),
    }, h('div', { className: 'kode-branch-search' }, h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }), h('input', {
      type: 'search', autoFocus: true, value: query, placeholder: '搜索本地或远端分支…', 'aria-label': '搜索起始分支', spellCheck: false,
      onChange: event => setQuery(event.target.value), onKeyDown: event => { if (event.key === 'ArrowDown') { event.preventDefault(); event.stopPropagation(); event.currentTarget.closest('[role=menu]')?.querySelector('.kode-branch-option')?.focus() } },
    })), h('div', { className: 'kode-branch-results' },
      !query.trim() && row('HEAD', '当前提交', `${info?.branch || '分离的 HEAD'} · ${info?.commit?.slice(0,8) ?? ''}`),
      ...matches.map(branch => row(branch.ref, branch.name, `${branch.ref.startsWith('refs/remotes/') ? kodeT('远端') : kodeT('本地')} · ${branch.commit.slice(0,8)}`)),
      !matches.length && query.trim() && h('p', { className: 'kode-branch-empty', role: 'status' }, '没有匹配的分支'))))
  }
  function WorktreeForm({ open, workspace, workspaceOptions, onSelectWorkspace, workspaces, onClose, onCreated }) {
    const [info, setInfo] = useState(null), [baseRef, setBaseRef] = useState('HEAD'), [branch, setBranch] = useState(''), [mergePolicy, setMergePolicy] = useState('sync_primary'), [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState(''), [requestId, setRequestId] = useState('')
    const host = transport?.current ?? 'local'
    const selectableWorkspaces = Array.isArray(workspaceOptions) && workspaceOptions.length > 1 && typeof onSelectWorkspace === 'function'
    const formatWorkspacePath = typeof shortenWorktreePath === 'function' ? shortenWorktreePath : (value => String(value ?? ''))
    const call = async body => {
      const url = body ? '/api/kode/worktrees' : `/api/kode/worktrees?workspaceId=${encodeURIComponent(workspace.workspaceId)}`
      const init = { credentials: 'same-origin', cache: 'no-store', ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }
      const response = await (typeof transport?.fetch === 'function' ? transport.fetch(url, init, host) : fetch(url, init))
      if (response.status === 404) throw new Error('当前主机尚未提供 worktree 创建能力，请先更新 Kode 服务。')
      const result = await parseHostJson(response); if (!response.ok) throw new Error(result.error ?? '无法创建 worktree。')
      if ((transport?.current ?? 'local') !== host) throw new Error('执行主机已切换，请在目标主机重新选择项目。')
      return result
    }
    useEffect(() => {
      if (!open || !workspace) return
      let alive = true; setInfo(null); setBaseRef('HEAD'); setBranch(''); setMergePolicy('sync_primary'); setError(''); setLoading(true); setRequestId(crypto.randomUUID())
      void call().then(value => { if (alive) setInfo(value) }, error => { if (alive) setError(error.message) }).finally(() => { if (alive) setLoading(false) })
      return () => { alive = false }
    }, [open, workspace?.workspaceId, host])
    const create = async () => {
      setBusy(true); setError('')
      try {
        const result = await call({ workspaceId: workspace.workspaceId, requestId, branch, baseRef, mergePolicy })
        void refreshWorktreeLedger(host, { force: true })
        // The create endpoint already persisted rememberWorktreeProject for this ID.
        const created = result.workspaceId ? result : await workspaces.create({ path: result.path })
        await workspaces.rename(created.workspaceId, `${workspace.title} · ${result.branch}`)
        if ((transport?.current ?? 'local') !== host) throw new Error('worktree 已创建；主机已切换，请返回原主机继续。')
        onCreated(created.workspaceId)
      } catch (error) { setError(error.message) } finally { setBusy(false) }
    }
    const base = info?.branches?.find(row => row.ref === baseRef)
    return h(Modal, { open, title: '在 worktree 中新建会话', closeLabel: '关闭', onClose: () => { if (!busy) onClose() }, className: 'kode-project-dialog', footer: h(React.Fragment, null,
      h(Button, { variant: 'outline', onClick: onClose, disabled: busy }, '取消'), h(Button, { variant: 'primary', onClick: create, disabled: busy || loading || !info }, busy ? h(React.Fragment, null, h(StateDot, { state: 'ongoing', size: 16, className: 'kode-status-dot' }), '创建中…') : '创建并进入')) },
      selectableWorkspaces
        ? h('label', { className: 'kode-field' }, '所属项目',
            h('select', {
              'aria-label': '所属项目',
              value: workspace?.workspaceId ?? '',
              disabled: busy,
              onChange: event => {
                const next = workspaceOptions.find(row => row.workspaceId === event.target.value)
                if (next && next.workspaceId !== workspace?.workspaceId) onSelectWorkspace(next)
              },
            }, ...workspaceOptions.map(row => h('option', { key: row.workspaceId, value: row.workspaceId },
              row.path ? `${row.title} (${formatWorkspacePath(row.path)})` : row.title))))
        : h('p', { className: 'kode-config-note' }, workspace?.title),
      loading && h('p', { role: 'status', className: 'kode-config-note' }, '正在检查 Git 仓库…'),
      info && h('p', { className: 'kode-worktree-base' }, h('span', null, '起点'), h('strong', null, base?.name ?? (info.branch || '分离的 HEAD')), h('code', null, (base?.commit ?? info.commit).slice(0,8))),
      h(BranchPicker, { info, value: baseRef, disabled: busy || loading || !info, onChange: value => { setBaseRef(value); setRequestId(crypto.randomUUID()) } }),
      h('label', { className: 'kode-field' }, '新分支名称（可选）', h('input', { value: branch, disabled: busy || loading, placeholder: '留空自动生成', spellCheck: false, onChange: event => { setBranch(event.target.value); setRequestId(crypto.randomUUID()) } })),
      h('label', { className: 'kode-field' }, '合回策略', h('select', { 'aria-label': '合回策略', value: mergePolicy, disabled: busy || loading, onChange: event => { setMergePolicy(event.target.value); setRequestId(crypto.randomUUID()) } },
        h('option', { value: 'sync_primary' }, '合回原分支并同步主目录'),
        h('option', { value: 'mr_only' }, '只提 MR 不合入'))),
      h('p', { className: 'kode-config-note' }, '从所选分支创建独立工作目录，新会话仍归入当前项目。原目录的未提交改动会保留在原处。'), h(Failure, { text: error }))
  }
  function WorkspacePicker({ open, anchorRef, selectedId, onPick, onClose, workspaces, slots, uiWorkspace, sessionId, renderFactorySlot }) {
    const { data: projectHost } = useProjectHosts()
    useEffect(() => {
      const anchor = anchorRef?.current
      if (!anchor) return
      const row = anchor.parentElement
      row?.classList.add('kode-hero-controls')
      anchor.toggleAttribute('data-kode-remote-workspace', projectHost.current !== 'local')
      return () => { anchor.removeAttribute('data-kode-remote-workspace'); row?.classList.remove('kode-hero-controls') }
    }, [anchorRef, projectHost.current])
    const workspacesList = workspaces?.list
    const snapshot = useSyncExternalStore(
      React.useCallback(fn => (workspacesList?.subscribe ? workspacesList.subscribe(fn) : emptyAvatarSubscribe(fn)), [workspacesList]),
      React.useCallback(() => workspacesList?.getSnapshot?.(), [workspacesList]),
    )
    const [query, setQuery] = useState(''), [picking, setPicking] = useState(false), [worktreeOpen, setWorktreeOpen] = useState(false)
    useEffect(() => { if (open) setQuery('') }, [open])
    const projectDirectory = useWorkspaceDirectory(), parents = projectDirectory.hosts.find(host => host.id === projectDirectory.current)?.worktreeParents ?? {}
    const projects = groupProjectWorkspaces(snapshot.items, parents), selectedProject = projects.find(row => row.sessionIds.includes(sessionId)) ?? projects.find(row => row.workspaceId === (parents[selectedId] ?? selectedId))
    const items = projects.filter(w => `${w.title} ${w.path}`.toLowerCase().includes(query.trim().toLowerCase()))
    const pick = id => { const origin = sessionId && directory(sessionId).getSnapshot().data; if (origin?.currentProfile && origin.canChangeAgent) stagedAgent = { host: transport?.current ?? 'local', sourceId: sessionId, profileId: origin.currentProfile.id, model: origin.selection?.model, provider: origin.selection?.provider, at: Date.now() }; onClose(); onPick(id) }
    return h(React.Fragment, null,
      h(HostControl, { slots, workspaces, uiWorkspace, renderFactorySlot }),
      h('button', { type: 'button', className: 'kode-trigger kode-worktree-trigger', disabled: !selectedId, 'aria-label': '在新 worktree 中创建会话', onClick: () => { onClose(); setWorktreeOpen(true) } }, h(IconPlusOutlineRegular, { size: 14 }), '新建 worktree'),
      h(WorktreeForm, { open: worktreeOpen, workspace: selectedProject ?? snapshot.items.find(row => row.workspaceId === selectedId), workspaces, onClose: () => setWorktreeOpen(false), onCreated: id => { const origin = sessionId && directory(sessionId).getSnapshot().data; if (origin?.currentProfile && origin.canChangeAgent) stagedAgent = { host: transport?.current ?? 'local', sourceId: sessionId, profileId: origin.currentProfile.id, model: origin.selection?.model, provider: origin.selection?.provider, at: Date.now() }; setWorktreeOpen(false); pick(id) } }),
      h(Menu, { open, anchor: null, anchorRef, onClose, portal: true, getAnchorRect: () => anchorRef?.current?.getBoundingClientRect() ?? null, listClassName: 'kode-workspace-menu', footer: [{ id: 'create', label: '创建项目…', icon: h(IconPlusOutlineRegular, { size: 16 }) }], onSelect: () => { onClose(); setPicking(true) } },
        h('div', { className: 'kode-workspace-search' }, h(IconSearchOutlineRegular, { size: 16 }), h('input', { autoFocus: true, 'aria-label': '搜索项目', placeholder: '搜索项目', value: query, onChange: e => setQuery(e.target.value) })),
        ...items.map(w => h(MenuItemButton, { key: w.workspaceId, current: w.workspaceId === (selectedProject?.workspaceId ?? selectedId), icon: h(projectHost.current === 'local' ? IconFolderCloseRegular : RemoteComputerIcon, { size: 16 }), onSelect: () => pick(w.workspaceId) }, h('span', { className: 'kode-workspace-option' }, h('span', null, w.title === 'default-workspace' ? '默认工作区' : w.title || '默认工作区'), h('small', { title: w.path }, w.path)))),
        !items.length && h('p', { className: 'kode-menu-note' }, snapshot.phase === 'pending' ? '正在加载项目…' : '没有匹配的项目')),
      h(ProjectFlow, { slots, workspaces, renderFactorySlot, open: picking, onCancel: () => setPicking(false), onPicked: async path => { const workspace = await workspaces.create({ path }); setPicking(false); pick(workspace.workspaceId) } }),
    )
  }
  const emptyWorktreeLedger = { effective_root_dir: '', settings: {}, repositories: [], supported: false }
  const worktreeLedgers = new Map(), worktreeLedgerListeners = new Set()
  let worktreeActiveViewers = 0
  const WORKTREE_LEDGER_STALE_MS = 30_000
  function isWorktreeLedgerPollingActive() {
    if (!worktreeLedgerListeners.size || worktreeActiveViewers <= 0) return false
    if (typeof document !== 'undefined' && document.hidden) return false
    return true
  }
  const latestSessionReviews = new Map(), syncedWorktreeReviews = new Map()
  function normWorktreePath(value) {
    return String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/private\/(tmp|var)\//, '/$1/').replace(/\/+$/, '')
  }
  function isEphemeralTmpPath(value) {
    return /^(\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/.test(String(value ?? ''))
  }
  function isWorktreeMerged(wt) {
    if (!wt) return false
    if (wt.lifecycle === 'merged' || wt.lifecycle === 'synced') return true
    if (String(wt.mr?.state ?? '').toLowerCase() === 'merged') return true
    if (wt.merge_evidence && wt.merge_evidence !== 'none' && wt.merge_evidence !== 'unmerged') return true
    return false
  }
  function isWorktreeSquashMerged(wt) {
    if (!isWorktreeMerged(wt)) return false
    if (typeof wt.merge_evidence === 'string' && /squash|patch|cherry|mr/i.test(wt.merge_evidence)) return true
    if (wt.merge_evidence && typeof wt.merge_evidence === 'object' && /squash|patch|cherry|mr/i.test(String(wt.merge_evidence.source ?? wt.merge_evidence.kind ?? wt.merge_evidence.type ?? ''))) return true
    if (String(wt.mr?.state ?? '').toLowerCase() === 'merged' && (wt.ahead_of_base ?? 0) > 0) return true
    return false
  }
  function describeWorktreeBadges(wt, { panel = false } = {}) {
    if (!wt) return []
    const badges = []
    if (!panel && (wt.session_online || wt.lifecycle === 'running')) badges.push({ key: 'running', label: '运行中', tone: 'active' })
    if (wt.prunable || wt.lifecycle === 'prunable') badges.push({ key: 'prunable', label: '失效残留', tone: 'danger' })
    if (isWorktreeMerged(wt)) {
      if (panel) {
        badges.push({ key: 'merged', label: isWorktreeSquashMerged(wt) ? '已合入 · Squash' : '已合入', tone: 'success' })
        if (!wt.primary_synced && wt.merge_policy !== 'mr_only') badges.push({ key: 'unsynced', label: '主目录待同步', tone: 'warning' })
        else if (wt.primary_synced) badges.push({ key: 'synced', label: '已同步', tone: 'success' })
      } else if (wt.primary_synced) {
        badges.push({ key: 'synced', label: '已同步', tone: 'success' })
      } else if (wt.merge_policy !== 'mr_only') {
        badges.push({ key: 'unsynced', label: '已合入 · 待同步', tone: 'warning' })
      } else {
        badges.push({ key: 'merged', label: '已合入', tone: 'success' })
      }
    } else if ((wt.ahead_of_base ?? 0) > 0) {
      badges.push({ key: 'ahead', label: kodeT('未合入 +{n}', { n: wt.ahead_of_base }), tone: 'info' })
    }
    if (wt.merge_policy === 'mr_only') badges.push({ key: 'mr-only', label: '只提 MR', tone: 'neutral' })
    if (wt.is_ephemeral_tmp || isEphemeralTmpPath(wt.path)) badges.push({ key: 'tmp', label: '/tmp 临时目录', tone: 'warning' })
    if (panel && wt.dirty) badges.push({ key: 'dirty', label: wt.dirty_count > 0 ? kodeT('未提交 {n}', { n: wt.dirty_count }) : '未提交改动', tone: 'warning' })
    return badges
  }
  const currentHost = () => transport?.current ?? 'local'
  function fetchWorktreeEndpoint(url, init, host = currentHost()) {
    if (host && host !== 'local' && typeof transport?.fetch === 'function') return transport.fetch(url, init, host)
    if (typeof fetch === 'function') return fetch(url, init)
    return transport?.fetch?.(url, init, host)
  }
  function getWorktreeLedgerEntry(host = currentHost()) {
    let entry = worktreeLedgers.get(host)
    if (!entry) {
      entry = {
        data: emptyWorktreeLedger,
        print: '',
        fetchedAt: 0,
        loaded: false,
        pending: null,
        retryTimer: null,
        retryCount: 0,
        stateSnapshot: { data: emptyWorktreeLedger, loaded: false, loading: false },
      }
      worktreeLedgers.set(host, entry)
    }
    return entry
  }
  function syncWorktreeEntrySnapshot(entry) {
    const loading = Boolean(entry.pending)
    const prev = entry.stateSnapshot
    if (prev && prev.data === entry.data && prev.loaded === entry.loaded && prev.loading === loading) return
    entry.stateSnapshot = { data: entry.data, loaded: entry.loaded, loading }
  }
  function notifyWorktreeLedger(entry) {
    if (entry) syncWorktreeEntrySnapshot(entry)
    for (const listener of worktreeLedgerListeners) listener()
  }
  function scheduleWorktreeLedgerRetry(host, entry) {
    if (entry.retryTimer || !worktreeLedgerListeners.size || !isWorktreeLedgerPollingActive()) return
    const delay = Math.min(60000, 3000 * 2 ** Math.min(entry.retryCount++, 5))
    const timer = setTimeout(() => {
      entry.retryTimer = null
      if (isWorktreeLedgerPollingActive() && !entry.loaded && !entry.pending) void refreshWorktreeLedger(host)
    }, delay)
    timer?.unref?.()
    entry.retryTimer = timer
  }
  function refreshWorktreeLedger(host = currentHost(), { force = false, minIntervalMs = 0 } = {}) {
    const entry = getWorktreeLedgerEntry(host)
    if (!force && entry.pending) return entry.pending
    if (!force && minIntervalMs > 0 && entry.loaded && entry.fetchedAt > 0 && (Date.now() - entry.fetchedAt) < minIntervalMs) {
      return Promise.resolve(entry.data)
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
    const query = force ? '?force=1' : '?cached=1'
    const task = Promise.resolve(fetchWorktreeEndpoint(`/api/kode/worktrees/ledger${query}`, { credentials: 'same-origin', cache: 'no-store' }, host))
      .then(async response => {
        if (!response?.ok) {
          scheduleWorktreeLedgerRetry(host, entry)
          return entry.data
        }
        const value = await response.json().catch(() => null)
        if (Array.isArray(value?.repositories)) {
          const nextData = {
            effective_root_dir: value.effective_root_dir ?? '',
            settings: value.settings ?? {},
            repositories: value.repositories,
            supported: !value.fallback,
            fallback: Boolean(value.fallback),
          }
          const nextPrint = JSON.stringify(nextData)
          const changed = !entry.loaded || nextPrint !== entry.print
          entry.loaded = true
          entry.retryCount = 0
          entry.fetchedAt = Date.now()
          if (changed) {
            entry.data = nextData
            entry.print = nextPrint
            notifyWorktreeLedger(entry)
            maybeSyncPendingWorktreeReviews(host)
          }
        } else {
          scheduleWorktreeLedgerRetry(host, entry)
        }
        return entry.data
      })
      .catch(() => {
        scheduleWorktreeLedgerRetry(host, entry)
        return entry.data
      })
      .finally(() => {
        if (entry.pending === task) {
          const prevSnap = entry.stateSnapshot
          entry.pending = null
          syncWorktreeEntrySnapshot(entry)
          if (entry.stateSnapshot !== prevSnap) notifyWorktreeLedger(entry)
        }
      })
    entry.pending = task
    syncWorktreeEntrySnapshot(entry)
    return task
  }
  function scheduleInitialWorktreeLedger(host, immediate) {
    const trigger = () => {
      const entry = getWorktreeLedgerEntry(host)
      if (!entry.loaded && !entry.pending && !entry.retryTimer) void refreshWorktreeLedger(host)
    }
    if (immediate || typeof whenDshStartupSettled !== 'function') {
      trigger()
      return () => {}
    }
    return whenDshStartupSettled(trigger)
  }
  function useWorktreeLedger(host = currentHost(), { active = true, loadOnce = false, immediate = false } = {}) {
    const snapshot = useSyncExternalStore(
      useCallback(listener => { worktreeLedgerListeners.add(listener); return () => worktreeLedgerListeners.delete(listener) }, []),
      useCallback(() => getWorktreeLedgerEntry(host).data, [host]))
    useEffect(() => {
      if (active) worktreeActiveViewers++
      let cancelInitial = () => {}
      const entry = getWorktreeLedgerEntry(host)
      if (active) {
        if (!entry.pending && !entry.retryTimer) {
          if (!entry.loaded) cancelInitial = scheduleInitialWorktreeLedger(host, immediate)
          else if ((Date.now() - entry.fetchedAt) >= WORKTREE_LEDGER_STALE_MS) void refreshWorktreeLedger(host, { minIntervalMs: WORKTREE_LEDGER_STALE_MS })
        }
      } else if (loadOnce && !entry.loaded && !entry.pending && !entry.retryTimer) {
        cancelInitial = scheduleInitialWorktreeLedger(host, immediate)
      }
      return () => {
        cancelInitial()
        if (active) worktreeActiveViewers = Math.max(0, worktreeActiveViewers - 1)
      }
    }, [host, active, loadOnce, immediate])
    return snapshot
  }
  function useWorktreeLedgerState(host = currentHost(), { active = true, loadOnce = true, immediate = false } = {}) {
    const snapshot = useSyncExternalStore(
      useCallback(listener => { worktreeLedgerListeners.add(listener); return () => worktreeLedgerListeners.delete(listener) }, []),
      useCallback(() => getWorktreeLedgerEntry(host).stateSnapshot, [host]))
    useEffect(() => {
      if (active) worktreeActiveViewers++
      let cancelInitial = () => {}
      const entry = getWorktreeLedgerEntry(host)
      if (active) {
        if (!entry.pending && !entry.retryTimer) {
          if (!entry.loaded) cancelInitial = scheduleInitialWorktreeLedger(host, immediate)
          else if ((Date.now() - entry.fetchedAt) >= WORKTREE_LEDGER_STALE_MS) void refreshWorktreeLedger(host, { minIntervalMs: WORKTREE_LEDGER_STALE_MS })
        }
      } else if (loadOnce && !entry.loaded && !entry.pending && !entry.retryTimer) {
        cancelInitial = scheduleInitialWorktreeLedger(host, immediate)
      }
      return () => {
        cancelInitial()
        if (active) worktreeActiveViewers = Math.max(0, worktreeActiveViewers - 1)
      }
    }, [host, active, loadOnce, immediate])
    return snapshot
  }
  async function runWorktreeAction(body, host = currentHost()) {
    const response = await fetchWorktreeEndpoint('/api/kode/worktrees/action', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, host)
    const result = await parseHostJson(response)
    if (!response.ok) {
      throw Object.assign(new Error(result?.error ?? 'Worktree 操作失败。'), {
        status: response.status,
        conflicting_dirty_files: result?.conflicting_dirty_files,
      })
    }
    await refreshWorktreeLedger(host, { force: true })
    return result
  }
  function findRepoForWorkspace(ledger, workspace) {
    const target = normWorktreePath(workspace?.path)
    if (!target) return null
    return (ledger?.repositories ?? []).find(repo =>
      normWorktreePath(repo.primary_path) === target || normWorktreePath(repo.primary?.path) === target) ?? null
  }
  function matchSessionWorktree(ledger, { sessionId, git, cwd } = {}) {
    const rootNorm = normWorktreePath(git?.root || cwd)
    for (const repo of ledger?.repositories ?? []) {
      for (const wt of repo.worktrees ?? []) {
        if (sessionId && wt.owner_session_id === sessionId && !wt.is_primary) return { repository: repo, worktree: wt }
      }
      if (rootNorm) {
        const byPath = (repo.worktrees ?? []).find(wt => normWorktreePath(wt.path) === rootNorm)
        if (byPath) return { repository: repo, worktree: byPath.is_primary ? null : byPath }
        if (normWorktreePath(repo.primary_path) === rootNorm || normWorktreePath(repo.primary?.path) === rootNorm) {
          return { repository: repo, worktree: null }
        }
      }
    }
    return { repository: null, worktree: null }
  }
  function recordSessionLatestReview(host, sessionId, review) {
    if (!sessionId || !review?.url || !review?.status) return
    const parsedIid = Number.parseInt(String(review.number ?? review.url.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1] ?? ''), 10)
    const mr = {
      ...(Number.isFinite(parsedIid) ? { iid: parsedIid } : {}),
      url: review.url,
      state: review.status,
    }
    latestSessionReviews.set(`${host}:${sessionId}`, mr)
    maybeSyncSessionWorktreeMr(host, sessionId)
  }
  function maybeSyncSessionWorktreeMr(host, sessionId, explicitGit = null, explicitWorktree = null) {
    const mr = latestSessionReviews.get(`${host}:${sessionId}`)
    if (!mr) return
    const ledger = getWorktreeLedgerEntry(host).data
    const matched = explicitWorktree ?? matchSessionWorktree(ledger, { sessionId, git: explicitGit }).worktree
    let worktreePath = matched?.path ?? null
    if (!worktreePath && explicitGit?.kind === 'worktree' && explicitGit.root) worktreePath = explicitGit.root
    if (!worktreePath && typeof sessionGitCache !== 'undefined') {
      for (const [cacheKey, cachedGit] of sessionGitCache.entries()) {
        try {
          const [cachedHost, cachedSessionId] = JSON.parse(cacheKey)
          if (cachedHost === host && cachedSessionId === sessionId && cachedGit?.kind === 'worktree' && cachedGit.root) {
            worktreePath = cachedGit.root
            break
          }
        } catch {}
      }
    }
    if (!worktreePath) return
    if (matched?.mr?.url === mr.url && matched?.mr?.state === mr.state) return
    const dedupeKey = `${host}:${normWorktreePath(worktreePath)}`
    const signature = JSON.stringify([mr.iid ?? null, mr.url, mr.state])
    if (syncedWorktreeReviews.get(dedupeKey) === signature) return
    syncedWorktreeReviews.set(dedupeKey, signature)
    void runWorktreeAction({ action: 'policy', worktree_path: worktreePath, mr }, host).catch(() => {
      syncedWorktreeReviews.delete(dedupeKey)
    })
  }
  function maybeSyncPendingWorktreeReviews(host) {
    for (const key of latestSessionReviews.keys()) {
      if (key.startsWith(`${host}:`)) maybeSyncSessionWorktreeMr(host, key.slice(host.length + 1))
    }
  }
  function resolveWorktreeSessionTarget(ownerSessionId, host, sessionsById) {
    if (!ownerSessionId) return null
    if (sessionsById?.[ownerSessionId]) return ownerSessionId
    const qualified = foreignId(host, ownerSessionId)
    if (sessionsById?.[qualified]) return qualified
    return host && host !== 'local' ? qualified : ownerSessionId
  }
  function WorktreeDirtyConflictNotice({ conflict }) {
    if (!conflict) return null
    const files = Array.isArray(conflict.files) ? conflict.files : []
    return h('div', { className: 'kode-worktree-conflict', role: 'alert' },
      h('p', { className: 'kode-worktree-conflict-title' }, conflict.message || '主目录存在未提交冲突文件，已中止自动同步：'),
      files.length > 0 && h('div', { className: 'kode-worktree-conflict-files' },
        ...files.map(file => h('code', { key: file, className: 'kode-worktree-conflict-file' }, file))))
  }

  // The native trailing slot follows MarqueeText. Keep its double-click handler,
  // raw text, search index and rename target under the workspace owner's control.
  function SidebarIntentTitle({ raw, intent }) {
    const anchor = useRef(null), [target, setTarget] = useState(null)
    React.useLayoutEffect(() => {
      const title = anchor.current?.parentElement?.previousElementSibling
      if (!title || !raw || title.firstElementChild?.textContent !== raw) {
        setTarget(null)
        return
      }
      title.setAttribute('data-kode-intent-slot', '')
      setTarget(title)
      return () => title.removeAttribute('data-kode-intent-slot')
    }, [raw])
    return h(React.Fragment, null, h('span', { hidden: true, ref: anchor }),
      target && createPortal(sessionIntentTitle(raw, intent), target))
  }
