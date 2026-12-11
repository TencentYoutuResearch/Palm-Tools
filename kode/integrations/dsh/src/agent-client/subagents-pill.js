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
        status: sessionEntryStatus(session), started_at: session.started_at, updated_at: session.updated_at,
        last_active_at: session.last_active_at, archived: session.archived, recent_floor: session.recent_floor, childSessionId: session.id })),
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
  /**
   * The dock only describes the two most recent user turns: the current turn
   * and the previous one (already completed). Older children stay in the
   * session panel's Subagent property card, which keeps the full catalog.
   * `turnOutline` supplies each turn's `turn/start` seq, and the native child
   * projection records the seq of the event that first mentioned a child.
   * Without both boundaries the dock keeps showing everything rather than
   * dropping live children defensively.
   */
  function recentTurnChildren(children, turnOutline, childSessions = []) {
    const turns = Array.isArray(turnOutline) ? turnOutline : Array.isArray(turnOutline?.turns) ? turnOutline.turns : []
    const seqs = turns.map(turn => Number(turn?.seq)).filter(Number.isFinite)
    const rows = Object.values(children ?? {})
    const seqAware = rows.some(child => Number.isFinite(child?.startSeq))
    // The bridge projects the parent's previous-turn start from the durable
    // runtime log, so child sessions have a turn boundary even when the CLI
    // has no in-process Subagent to supply `startSeq`.
    const linkFloor = Math.max(0, ...childSessions.map(row => Number(row?.recent_floor)).filter(Number.isFinite))
    const floorFor = starts => Math.max(starts.length ? Math.min(...starts) : 0, linkFloor) || undefined
    if (seqs.length < 2 || !seqAware) return { children, timeFloor: linkFloor || undefined }
    const floorSeq = seqs.at(-2)
    const visible = Object.fromEntries(Object.entries(children ?? {}).filter(([, child]) =>
      Number(child.startSeq) >= floorSeq || isActiveSubagentStatus(child.status)))
    // Only turn-scoped children anchor the time floor: an older still-running
    // child is kept as a live exception and must not widen the window.
    const starts = Object.values(visible).filter(child => Number(child.startSeq) >= floorSeq)
      .map(child => Number(child.startedAt)).filter(Number.isFinite)
    return { children: visible, timeFloor: floorFor(starts) }
  }
  const isActiveSubagentStatus = status => status === 'running' || status === 'awaiting'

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
    if (!Number.isFinite(entry.started_at) || entry.started_at <= 0) return '—'
    const last = Number.isFinite(entry.last_active_at) ? entry.last_active_at : entry.updated_at
    const end = isActiveEntry(entry) ? now : (Number.isFinite(last) && last > 0 ? last : undefined)
    if (!Number.isFinite(end)) return '—'
    return formatSubagentElapsed(Math.max(0, end - entry.started_at))
  }
  function SubagentDetails({ entry, onClose }) {
    return h(Modal, { open: true, title: entry.title, closeLabel: '关闭', onClose, className: 'kode-subagent-dialog' },
      h('div', { className: 'kode-subagent-status' }, h(StateDot, { state: { working: 'ongoing', waiting: 'awaiting', completed: 'done', failed: 'error' }[entry.status], size: 14 }),
        subagentStatusLabels[entry.status], entry.model && h('span', { className: 'kode-secondary' }, entry.model)),
      entry.prompt?.trim() && h('section', { className: 'kode-subagent-section' }, h('h4', null, '任务'), h(PanelMarkdown, { text: entry.prompt })),
      h('section', { className: 'kode-subagent-section' }, h('h4', null, '输出'),
        entry.output?.trim() ? h(PanelMarkdown, { text: entry.output }) : h('p', { className: 'kode-config-note' }, '暂无输出记录。')))
  }
  /** Single pill and panel that clearly distinguishes child sessions (`子会话`) from CLI subagents (`Subagent`). */
  function SubagentsPill({ entries, onOpenSession }) {
    const [open, setOpen] = useState(false), [selected, setSelected] = useState(null), [now, setNow] = useState(() => Date.now())
    const sessionEntries = entries.filter(entry => entry.type === 'session')
    const cliSubagentEntries = entries.filter(entry => entry.type === 'subagent')
    const runningSessions = sessionEntries.filter(isActiveEntry).length
    const runningSubagents = cliSubagentEntries.filter(isActiveEntry).length
    const running = runningSessions + runningSubagents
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
    const mixed = sessionEntries.length > 0 && cliSubagentEntries.length > 0
    const groups = mixed
      ? [['子会话', sessionEntries], ['Subagent', cliSubagentEntries]]
      : [['运行中', entries.filter(isActiveEntry)], ['已完成', entries.filter(entry => !isActiveEntry(entry))]].filter(([, rows]) => rows.length)
    const sessionFullLabel = runningSessions ? `${runningSessions}/${sessionEntries.length} 个子会话运行中` : `${sessionEntries.length} 个子会话`
    const sessionShortLabel = runningSessions ? `${runningSessions}/${sessionEntries.length} 子会话` : `${sessionEntries.length} 子会话`
    const subagentFullLabel = runningSubagents ? `${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中` : `${cliSubagentEntries.length} 个 Subagent`
    const subagentShortLabel = runningSubagents ? `${runningSubagents}/${cliSubagentEntries.length} Subagent` : `${cliSubagentEntries.length} Subagent`
    const fullLabel = [sessionEntries.length ? sessionFullLabel : '', cliSubagentEntries.length ? subagentFullLabel : ''].filter(Boolean).join('，')
    const shortLabel = [sessionEntries.length ? sessionShortLabel : '', cliSubagentEntries.length ? subagentShortLabel : ''].filter(Boolean).join(' · ')
    const panelLabel = mixed ? '子会话与 Subagent' : sessionEntries.length ? '子会话' : 'Subagent'
    const PillIcon = cliSubagentEntries.length === 0 ? IconAgentPresetOutlineRegular : IconUsersOutlineRegular
    return h('div', { className: 'kode-subagents-dock', 'data-open': open ? '' : undefined },
      open && h('div', { className: 'kode-subagents-panel', role: 'list', 'aria-label': panelLabel },
        ...groups.map(([title, rows]) => h('section', { key: title, className: 'kode-subagents-group' },
          h('h4', null, title),
          ...rows.map(entry => h('button', { key: entry.key, type: 'button', role: 'listitem', className: 'kode-subagents-row', 'data-status': entry.status, onClick: () => choose(entry) },
            h('span', { className: 'kode-subagents-icon', 'aria-hidden': true }, h(entry.type === 'session' ? IconAgentPresetOutlineRegular : IconUsersOutlineRegular, { size: 16 })),
            h('span', { className: 'kode-subagents-text' },
              h('strong', null, entry.title),
              h('small', null, `${kodeT(entryKindLabel(entry))} · ${kodeT(subagentStatusLabels[entry.status])}`)),
            h('span', { className: 'kode-subagents-time' }, entryElapsed(entry, now)),
            isActiveEntry(entry) ? h(IconLoadingOutlineRegular, { size: 14, className: 'kode-subagents-spinner', 'aria-hidden': true })
              : entry.status === 'failed' ? h(IconWarningOutlineRegular, { size: 14, 'aria-hidden': true }) : h(IconCheckOutlineRegular, { size: 14, 'aria-hidden': true }),
            h(IconChevronRightOutlineRegular, { size: 14, 'aria-hidden': true })))))),
      h('button', { type: 'button', className: 'kode-subagents-pill', 'aria-expanded': open, 'aria-label': fullLabel, title: fullLabel, onClick: () => { setNow(Date.now()); setOpen(value => !value) } },
        h(PillIcon, { size: 14, 'aria-hidden': true }),
        h('span', null, shortLabel),
        running > 0 && h('span', { className: 'kode-subagents-live', 'aria-hidden': true })),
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
        if (response.ok) {
          const links = (await parseHostJson(response)).links ?? []
          if (JSON.stringify(links) !== JSON.stringify(sessionTreeStore.links)) {
            sessionTreeStore.links = links
            for (const fn of sessionTreeStore.listeners) fn()
          }
        }
      } catch {}
      finally { sessionTreeStore.loaded = Date.now(); sessionTreeStore.pending = undefined }
    })()
    return sessionTreeStore.pending
  }
  /** Direct children of `sessionId` in the session tree, without self links. */
  function sessionTreeChildLinks(links, sessionId) {
    return (links ?? []).filter(link => link && link.parent === sessionId && link.child && link.child !== sessionId)
  }
  /** Every descendant of `sessionId`, nearest first, deduplicated by child id and cycle-safe. */
  function sessionTreeDescendantLinks(links, sessionId) {
    const rows = [], seen = new Set([sessionId])
    let frontier = sessionTreeChildLinks(links, sessionId)
    while (frontier.length) {
      const next = []
      for (const link of frontier) {
        if (seen.has(link.child)) continue
        seen.add(link.child); rows.push(link)
        next.push(...sessionTreeChildLinks(links, link.child))
      }
      frontier = next
    }
    return rows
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
      const timer = setInterval(() => { if (!globalThis.document?.hidden) void refreshSessionTree() }, 15000)
      return () => { sessionTreeStore.listeners.delete(update); clearInterval(timer) }
    }, [sessionId])
    const catalogSize = Object.keys(listed?.byId ?? {}).length
    useEffect(() => { if (catalogSize > 0) void refreshSessionTree() }, [catalogSize])
    const childSessions = sessionTreeChildLinks(links, sessionId).map(link => {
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
      return {
        id: link.child,
        title: row?.title ?? row?.projections?.values?.title ?? link.title,
        child_kind: link.kind,
        status,
        // `created`/`updatedAt` are link and directory times, not activity.
        started_at: link.started_at,
        last_active_at: link.last_active_at,
        archived: link.archived === true,
        recent_floor: link.recent_floor,
      }
    })
    // The recent-turn window is scoped to this session's own children; the whole
    // roster's links would raise the floor and hide the current turn's children.
    const scoped = recentTurnChildren(children, useProjection?.('turnOutline'), childSessions)
    const visibleSessions = childSessions.filter(row => {
      if (row.archived) return false
      // Running children are never hidden by the recent-turn window.
      if (row.status === 'busy' || row.status === 'waiting') return true
      if (scoped.timeFloor === undefined) return true
      return !Number.isFinite(row.started_at) || row.started_at >= scoped.timeFloor
    })
    const entries = subagentEntries({ childSessions: visibleSessions, subagents: standardNativeSubagents(scoped.children) })
    return h(SubagentsPill, { entries, onOpenSession: id => void avatarContext?.get('uiWorkspace')?.openSession(id) })
  }
