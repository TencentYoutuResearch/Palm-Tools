  // Child sessions and CLI subagents of a conversation:
  // - Child sessions (`type: 'session'`): independent Kode sessions started or
  //   linked by this conversation (helpers, board task sessions, watch runs).
  // - CLI Subagents (`type: 'subagent'`): in-process subagents provided by the
  //   CLI runtime itself (Claude Task/Agent, Codex collab agents, Cursor/ACP
  //   subagents).
  // Rendered as separate pills above the composer so child sessions and CLI
  // subagents never conflate concepts or counts.
  const subagentStatusLabels = { working: '运行中', waiting: '等待中', completed: '已完成', failed: '失败' }
  const sessionKindLabels = { helper: '子会话', subtask: '子会话 · 任务', watch: '子会话 · 关注' }
  const nativeStandardStatus = { running: 'working', unknown: 'working', awaiting: 'waiting', idle: 'waiting', completed: 'completed', failed: 'failed', cancelled: 'failed', disconnected: 'failed' }
  const isActiveEntry = entry => entry.status === 'working' || entry.status === 'waiting'
  const emptyLiveSessions = { byId: {} }, noopLiveSubscribe = () => () => {}

  function entryKindLabel(entry) {
    if (entry.type === 'session') return sessionKindLabels[entry.kind] ?? '子会话'
    return entry.kind && entry.kind !== 'agent' ? `Subagent · ${entry.kind}` : 'Subagent'
  }

  /** `kodeNativeSubagents` projection children in the standard record shape. */
  function standardNativeSubagents(children) {
    return Object.values(children ?? {}).map(child => ({ id: child.id, title: child.name || child.task?.split('\n')[0]?.slice(0, 120) || 'Subagent',
      status: nativeStandardStatus[child.status] ?? 'working', kind: child.kind || 'agent', model: child.model, started_at: child.startedAt, updated_at: child.updatedAt, prompt: child.task, output: child.output }))
  }
  function sessionEntryStatus(session) {
    if (session.status === 'busy' || session.status === 'starting' || session.status === 'running' || session.status === 'working') return 'working'
    if (session.attention || session.status === 'waiting' || session.status === 'awaiting') return 'waiting'
    return session.status === 'failed' || session.status === 'error' ? 'failed' : 'completed'
  }
  /** Direct child sessions plus CLI subagents, without duplicates; running first. */
  function subagentEntries({ childSessions = [], subagents = [] }) {
    const sessionIds = new Set(childSessions.map(session => String(session.id)))
    const rows = [
      ...childSessions.map(session => ({ key: `session:${session.id}`, type: 'session', id: session.id, title: session.title || '未命名会话', kind: session.child_kind ?? 'helper',
        status: sessionEntryStatus(session), started_at: session.started_at, updated_at: session.updated_at, childSessionId: session.id })),
      ...subagents.filter(child => child?.id && !(child.child_session_id != null && sessionIds.has(String(child.child_session_id))))
        .map(child => ({ key: `agent:${child.id}`, type: child.child_session_id != null ? 'session' : 'subagent', id: child.id, title: child.title || 'Subagent', kind: child.kind ?? 'agent',
          status: subagentStatusLabels[child.status] ? child.status : 'working', model: child.model, started_at: child.started_at, updated_at: child.updated_at,
          prompt: child.prompt, output: child.output, childSessionId: child.child_session_id ?? undefined })),
    ]
    return [...rows.filter(isActiveEntry), ...rows.filter(entry => !isActiveEntry(entry))]
  }
  /** Children of `session` among `sessions` (DTOs with `parent_session_id`). */
  function childSessionsOf(session, sessions) {
    return (sessions ?? []).filter(row => row && session && row.parent_session_id != null && String(row.parent_session_id) === String(session.id) && row.id !== session.id)
  }
  /** Changes when a session's child sessions or CLI subagents change. */
  function subagentTreeSignature(session, sessions) {
    const entries = subagentEntries({ childSessions: childSessionsOf(session, sessions), subagents: session?.subagents ?? [] })
    return entries.map(entry => `${entry.key}:${entry.status}:${entry.updated_at ?? ''}:${entry.output?.length ?? 0}`).join('|')
  }
  function formatSubagentElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000)), hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60
    return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds}s` : `${seconds}s`
  }
  function entryElapsed(entry, now) {
    if (!Number.isFinite(entry.started_at)) return ''
    const end = isActiveEntry(entry) ? now : Number.isFinite(entry.updated_at) ? entry.updated_at : now
    return formatSubagentElapsed(end - entry.started_at)
  }
  function SubagentDetails({ entry, onClose }) {
    return h(Modal, { open: true, title: entry.title, closeLabel: '关闭', onClose, className: 'kode-subagent-dialog' },
      h('div', { className: 'kode-subagent-status' }, h(StateDot, { state: { working: 'ongoing', waiting: 'awaiting', completed: 'done', failed: 'error' }[entry.status], size: 14 }),
        subagentStatusLabels[entry.status], entry.model && h('span', { className: 'kode-secondary' }, entry.model)),
      entry.prompt?.trim() && h('section', { className: 'kode-subagent-section' }, h('h4', null, '任务'), h(PanelMarkdown, { text: entry.prompt })),
      h('section', { className: 'kode-subagent-section' }, h('h4', null, '输出'),
        entry.output?.trim() ? h(PanelMarkdown, { text: entry.output }) : h('p', { className: 'kode-config-note' }, '暂无输出记录。')))
  }
  /** Separate pills and panels for child sessions (`子会话`) and CLI subagents (`Subagent`). */
  function SubagentsPill({ entries, onOpenSession }) {
    const [openKind, setOpenKind] = useState(null), [selected, setSelected] = useState(null), [now, setNow] = useState(() => Date.now())
    const sessionEntries = entries.filter(entry => entry.type === 'session')
    const cliSubagentEntries = entries.filter(entry => entry.type === 'subagent')
    const runningSessions = sessionEntries.filter(isActiveEntry).length
    const runningSubagents = cliSubagentEntries.filter(isActiveEntry).length
    const activeRows = openKind === 'session' ? sessionEntries : openKind === 'subagent' ? cliSubagentEntries : []
    const panelRunning = activeRows.some(isActiveEntry)
    useEffect(() => {
      if (!activeRows.length || !panelRunning) return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [activeRows.length, panelRunning])
    if (!entries.length) return null
    const choose = entry => {
      if (entry.childSessionId != null && onOpenSession) { setOpenKind(null); onOpenSession(entry.childSessionId) }
      else setSelected(entry)
    }
    const groups = [['运行中', activeRows.filter(isActiveEntry)], ['已完成', activeRows.filter(entry => !isActiveEntry(entry))]].filter(([, rows]) => rows.length)
    const toggleKind = kind => { setNow(Date.now()); setOpenKind(current => current === kind ? null : kind) }
    const sessionFullLabel = runningSessions ? `${runningSessions}/${sessionEntries.length} 个子会话运行中` : `${sessionEntries.length} 个子会话`
    const sessionShortLabel = runningSessions ? `${runningSessions}/${sessionEntries.length} 子会话` : `${sessionEntries.length} 子会话`
    const subagentFullLabel = runningSubagents ? `${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中` : `${cliSubagentEntries.length} 个 Subagent`
    const subagentShortLabel = runningSubagents ? `${runningSubagents}/${cliSubagentEntries.length} Subagent` : `${cliSubagentEntries.length} Subagent`
    return h('div', { className: 'kode-subagents-dock', 'data-open': activeRows.length ? openKind : undefined },
      activeRows.length > 0 && h('div', { className: 'kode-subagents-panel', role: 'list', 'aria-label': openKind === 'session' ? '子会话' : 'Subagent' },
        ...groups.map(([title, rows]) => h('section', { key: title, className: 'kode-subagents-group' },
          h('h4', null, title),
          ...rows.map(entry => h('button', { key: entry.key, type: 'button', role: 'listitem', className: 'kode-subagents-row', 'data-status': entry.status, onClick: () => choose(entry) },
            h('span', { className: 'kode-subagents-icon', 'aria-hidden': true }, h(entry.type === 'session' ? IconAgentPresetOutlineRegular : IconUsersOutlineRegular, { size: 16 })),
            h('span', { className: 'kode-subagents-text' },
              h('strong', null, entry.title),
              h('small', null, `${entryKindLabel(entry)} · ${subagentStatusLabels[entry.status]}`)),
            h('span', { className: 'kode-subagents-time' }, entryElapsed(entry, now)),
            isActiveEntry(entry) ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-subagents-spinner', 'aria-hidden': true })
              : entry.status === 'failed' ? h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }) : h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }),
            h(IconChevronRightOutlineRegular, { size: 14, 'aria-hidden': true })))))),
      h('div', { className: 'kode-subagents-pills' },
        sessionEntries.length > 0 && h('button', { type: 'button', className: 'kode-subagents-pill', 'data-pill-kind': 'session', 'aria-expanded': openKind === 'session', 'aria-label': sessionFullLabel, title: sessionFullLabel, onClick: () => toggleKind('session') },
          h(IconAgentPresetOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, sessionShortLabel),
          runningSessions > 0 && h('span', { className: 'kode-subagents-live', 'aria-hidden': true })),
        cliSubagentEntries.length > 0 && h('button', { type: 'button', className: 'kode-subagents-pill', 'data-pill-kind': 'subagent', 'aria-expanded': openKind === 'subagent', 'aria-label': subagentFullLabel, title: subagentFullLabel, onClick: () => toggleKind('subagent') },
          h(IconUsersOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, subagentShortLabel),
          runningSubagents > 0 && h('span', { className: 'kode-subagents-live', 'aria-hidden': true }))),
      selected && h(SubagentDetails, { entry: selected, onClose: () => setSelected(null) }))
  }
  // Local conversations: links come from Kode's session tree, in-process
  // children from the native CLI subagent projection.
  const sessionTreeStore = { links: [], loaded: 0, pending: undefined, listeners: new Set() }
  async function refreshSessionTree() {
    if (sessionTreeStore.pending) return sessionTreeStore.pending
    sessionTreeStore.pending = (async () => {
      try {
        const response = await fetchHost('/api/kode/session-tree', { credentials: 'same-origin', cache: 'no-store' })
        if (response.ok) sessionTreeStore.links = (await parseHostJson(response)).links ?? []
      } catch {}
      finally { sessionTreeStore.loaded = Date.now(); sessionTreeStore.pending = undefined; for (const fn of sessionTreeStore.listeners) fn() }
    })()
    return sessionTreeStore.pending
  }
  function LocalSubagentsPill({ sessionId, sessions, useProjection }) {
    const children = useProjection?.('kodeNativeSubagents')
    const [links, setLinks] = useState(sessionTreeStore.links)
    const listed = useSyncExternalStore(sessions.list.subscribe, sessions.list.getSnapshot)
    const live = useSyncExternalStore(sessions?.subscribe ?? noopLiveSubscribe, sessions?.getSnapshot ?? (() => emptyLiveSessions))?.byId ?? {}
    const statuses = useSessionStatuses()
    useEffect(() => {
      const update = () => setLinks(sessionTreeStore.links)
      sessionTreeStore.listeners.add(update)
      void refreshSessionTree()
      const timer = setInterval(() => void refreshSessionTree(), 3000)
      return () => { sessionTreeStore.listeners.delete(update); clearInterval(timer) }
    }, [sessionId])
    const catalogSize = Object.keys(listed?.byId ?? {}).length
    useEffect(() => { if (catalogSize > 0) void refreshSessionTree() }, [catalogSize])
    const childSessions = (links ?? []).filter(link => link.parent === sessionId && link.child !== sessionId).map(link => {
      const row = listed?.byId?.[link.child]
      const statusState = statuses?.get?.(link.child)
      const liveSession = live[link.child]
      const awaiting = Boolean(statusState?.pendingInteraction ?? row?.pendingInteraction ?? (link.status === 'waiting'))
      const running = Boolean(
        statusState?.running === true
        || liveSession?.running === true
        || row?.running === true
        || (link.status === 'busy' && statusState?.running !== false && liveSession?.running !== false)
      )
      const status = awaiting ? 'waiting' : running ? 'busy' : link.status === 'failed' ? 'failed' : 'idle'
      const updatedAt = Number.isFinite(row?.updatedAt) ? row.updatedAt : link.updated_at
      return {
        id: link.child,
        title: row?.title ?? row?.projections?.values?.title ?? link.title,
        child_kind: link.kind,
        status,
        started_at: link.created,
        updated_at: updatedAt,
      }
    })
    const entries = subagentEntries({ childSessions, subagents: standardNativeSubagents(children) })
    return h(SubagentsPill, { entries, onOpenSession: id => void avatarContext?.get('uiWorkspace')?.openSession(id) })
  }
