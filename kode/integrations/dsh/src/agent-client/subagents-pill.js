  // Child agents of a conversation: sessions it started (helpers, board tasks,
  // watch runs) and children its Agent runs in-process (Claude Task/Agent,
  // Codex collab agents, ACP subagents). A count pill above the composer opens
  // a list; a row opens the child session or the in-process child's task and
  // output. Shared by the local conversation and remote device conversations.
  const subagentStatusLabels = { working: '运行中', waiting: '等待中', completed: '已完成', failed: '失败' }
  const childKindLabels = { helper: '协作会话', subtask: '子任务', watch: '关注', agent: '子 Agent' }
  const nativeStandardStatus = { running: 'working', unknown: 'working', awaiting: 'waiting', idle: 'waiting', completed: 'completed', failed: 'failed', cancelled: 'failed', disconnected: 'failed' }
  const isActiveEntry = entry => entry.status === 'working' || entry.status === 'waiting'
  /** `kodeNativeSubagents` projection children in the standard record shape. */
  function standardNativeSubagents(children) {
    return Object.values(children ?? {}).map(child => ({ id: child.id, title: child.name || child.task?.split('\n')[0]?.slice(0, 120) || '子 Agent',
      status: nativeStandardStatus[child.status] ?? 'working', kind: 'agent', model: child.model, started_at: child.startedAt, updated_at: child.updatedAt, prompt: child.task, output: child.output }))
  }
  function sessionEntryStatus(session) {
    if (session.status === 'busy' || session.status === 'starting') return 'working'
    if (session.attention || session.status === 'waiting') return 'waiting'
    return session.status === 'failed' ? 'failed' : 'completed'
  }
  /** Direct child sessions plus in-process children, without duplicates; running first. */
  function subagentEntries({ childSessions = [], subagents = [] }) {
    const sessionIds = new Set(childSessions.map(session => String(session.id)))
    const rows = [
      ...childSessions.map(session => ({ key: `session:${session.id}`, type: 'session', id: session.id, title: session.title || '未命名会话', kind: session.child_kind ?? 'helper',
        status: sessionEntryStatus(session), started_at: session.started_at, updated_at: session.updated_at, childSessionId: session.id })),
      ...subagents.filter(child => child?.id && !(child.child_session_id != null && sessionIds.has(String(child.child_session_id))))
        .map(child => ({ key: `agent:${child.id}`, type: child.child_session_id != null ? 'session' : 'subagent', id: child.id, title: child.title || '子 Agent', kind: child.kind ?? 'agent',
          status: subagentStatusLabels[child.status] ? child.status : 'working', model: child.model, started_at: child.started_at, updated_at: child.updated_at,
          prompt: child.prompt, output: child.output, childSessionId: child.child_session_id ?? undefined })),
    ]
    return [...rows.filter(isActiveEntry), ...rows.filter(entry => !isActiveEntry(entry))]
  }
  /** Children of `session` among `sessions` (DTOs with `parent_session_id`). */
  function childSessionsOf(session, sessions) {
    return (sessions ?? []).filter(row => row && session && row.parent_session_id != null && String(row.parent_session_id) === String(session.id) && row.id !== session.id)
  }
  /** Changes when a session's children or in-process children change. */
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
  /** The count pill and its list. `onOpenSession(childSessionId)` opens a child session. */
  function SubagentsPill({ entries, onOpenSession }) {
    const [open, setOpen] = useState(false), [selected, setSelected] = useState(null), [now, setNow] = useState(() => Date.now())
    const running = entries.filter(isActiveEntry).length
    useEffect(() => {
      if (!open || !running) return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [open, running])
    if (!entries.length) return null
    const choose = entry => {
      if (entry.childSessionId != null && onOpenSession) { setOpen(false); onOpenSession(entry.childSessionId) }
      else setSelected(entry)
    }
    const groups = [['运行中', entries.filter(isActiveEntry)], ['已完成', entries.filter(entry => !isActiveEntry(entry))]].filter(([, rows]) => rows.length)
    const label = running ? `${running}/${entries.length} 个子 Agent 运行中` : `${entries.length} 个子 Agent`
    return h('div', { className: 'kode-subagents-dock', 'data-open': open ? '' : undefined },
      open && h('div', { className: 'kode-subagents-panel', role: 'list', 'aria-label': '子 Agent' },
        ...groups.map(([title, rows]) => h('section', { key: title, className: 'kode-subagents-group' },
          h('h4', null, title),
          ...rows.map(entry => h('button', { key: entry.key, type: 'button', role: 'listitem', className: 'kode-subagents-row', 'data-status': entry.status, onClick: () => choose(entry) },
            h('span', { className: 'kode-subagents-icon', 'aria-hidden': true }, h(entry.type === 'session' ? IconAgentPresetOutlineRegular : IconUsersOutlineRegular, { size: 16 })),
            h('span', { className: 'kode-subagents-text' },
              h('strong', null, entry.title),
              h('small', null, `${childKindLabels[entry.kind] ?? entry.kind} · ${subagentStatusLabels[entry.status]}`)),
            h('span', { className: 'kode-subagents-time' }, entryElapsed(entry, now)),
            isActiveEntry(entry) ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-subagents-spinner', 'aria-hidden': true })
              : entry.status === 'failed' ? h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }) : h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }),
            h(IconChevronRightOutlineRegular, { size: 14, 'aria-hidden': true })))))),
      h('button', { type: 'button', className: 'kode-subagents-pill', 'aria-expanded': open, 'aria-label': label, title: label, onClick: () => setOpen(value => !value) },
        h(IconUsersOutlineRegular, { size: 14, 'aria-hidden': true }),
        h('span', null, running ? `${running}/${entries.length} 子 Agent` : `${entries.length} 子 Agent`),
        running > 0 && h('span', { className: 'kode-subagents-live', 'aria-hidden': true })),
      selected && h(SubagentDetails, { entry: selected, onClose: () => setSelected(null) }))
  }
  // Local conversations: links come from Kode's session tree, in-process
  // children from the native child projection.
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
    useEffect(() => {
      const update = () => setLinks(sessionTreeStore.links)
      sessionTreeStore.listeners.add(update)
      void refreshSessionTree()
      const timer = setInterval(() => void refreshSessionTree(), 5000)
      return () => { sessionTreeStore.listeners.delete(update); clearInterval(timer) }
    }, [sessionId])
    const listed = useSyncExternalStore(sessions.list.subscribe, sessions.list.getSnapshot)
    const live = sessions?.getSnapshot?.()?.byId ?? {}
    const childSessions = (links ?? []).filter(link => link.parent === sessionId && link.child !== sessionId).map(link => {
      const row = listed?.byId?.[link.child]
      return { id: link.child, title: row?.title ?? row?.projections?.values?.title ?? link.title, child_kind: link.kind, status: live[link.child]?.running ? 'busy' : 'idle', started_at: link.created }
    })
    const entries = subagentEntries({ childSessions, subagents: standardNativeSubagents(children) })
    return h(SubagentsPill, { entries, onOpenSession: id => void avatarContext?.get('uiWorkspace')?.openSession(id) })
  }
