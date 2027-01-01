  // Child sessions and CLI subagents of a conversation:
  // - Child sessions (`type: 'session'`): independent Kode sessions started or
  //   linked by this conversation (helpers, board task sessions, watch runs).
  // - CLI Subagents (`type: 'subagent'`): in-process subagents provided by the
  //   CLI runtime itself (Claude Task/Agent, Codex collab agents, Cursor/ACP
  //   subagents).
  // Rendered as separate pills above the composer so child sessions and CLI
  // subagents never conflate concepts or counts.
  const subagentStatusLabels = { working: '运行中', waiting: '等待中', completed: '已完成', failed: '失败' }
  const nativeStandardStatus = { running: 'working', unknown: 'working', awaiting: 'waiting', idle: 'waiting', completed: 'completed', failed: 'failed', cancelled: 'failed', disconnected: 'failed' }
  const isActiveEntry = entry => entry.status === 'working' || entry.status === 'waiting'
  const emptyLiveSessions = Object.freeze({ byId: Object.freeze({}) }), noopLiveSubscribe = () => () => {}, getEmptyLiveSessions = () => emptyLiveSessions

  /** `kodeNativeSubagents` projection children in the standard record shape. */
  function standardNativeSubagents(children) {
    return Object.values(children ?? {}).map(child => ({ id: child.id, title: child.name || child.task?.split('\n')[0]?.slice(0, 120) || 'Subagent',
      status: nativeStandardStatus[child.status] ?? 'working', kind: child.kind || 'agent', model: child.model,
      ...(child.agent ? { agent: child.agent } : {}), ...(child.agent_id ? { agent_id: child.agent_id } : {}), ...(child.agent_type ? { agent_type: child.agent_type } : {}),
      ...(child.stage ? { stage: child.stage } : {}), ...(child.summary ? { summary: child.summary } : {}),
      started_at: child.startedAt, updated_at: child.updatedAt, seq: Math.max(child.startSeq ?? 0, child.seq ?? 0), prompt: child.task, output: child.output }))
  }
  function sessionEntryStatus(session) {
    if (session.status === 'busy' || session.status === 'starting' || session.status === 'running' || session.status === 'working') return 'working'
    if (session.attention || session.status === 'waiting' || session.status === 'awaiting') return 'waiting'
    return session.status === 'failed' || session.status === 'error' || session.queue_stalled ? 'failed' : 'completed'
  }
  /** Direct child sessions plus CLI subagents, without duplicates; running first. */
  function subagentEntries({ childSessions = [], subagents = [] }) {
    const children = (Array.isArray(childSessions) ? childSessions : []).filter(session => session?.id != null)
    const sessionIds = new Set(children.map(session => String(session.id)))
    const rows = [
      ...children.map(session => ({ key: `session:${session.id}`, type: 'session', id: session.id, intent: session.intent, title: session.title || '未命名会话', kind: session.child_kind ?? 'helper',
        status: sessionEntryStatus(session), unread: session.unread === true,
        ...(session.queue_stalled ? { queue_stalled: session.queue_stalled } : {}),
        ...(Array.isArray(session.queued_inputs) && session.queued_inputs.length > 0 ? { queued_inputs: session.queued_inputs } : {}),
        agent: session.agent ?? session.backend_key ?? undefined, agent_id: session.agent_id ?? undefined, agent_type: session.agent_type ?? undefined, model: session.model ?? undefined,
        ...(session.stage ? { stage: session.stage } : {}), ...(session.summary ? { summary: session.summary } : {}),
        started_at: session.child_started_at ?? session.started_at, updated_at: session.updated_at,
        last_active_at: session.child_last_active_at ?? session.last_active_at, archived: session.child_archived ?? session.archived, recent_floor: session.child_recent_floor ?? session.recent_floor, childSessionId: session.id })),
      ...(Array.isArray(subagents) ? subagents : []).filter(child => child?.id && !(child.child_session_id != null && sessionIds.has(String(child.child_session_id))))
        .map(child => ({ key: `agent:${child.id}`, type: child.child_session_id != null ? 'session' : 'subagent', id: child.id, intent: child.intent, title: child.title || 'Subagent', kind: child.kind ?? 'agent',
          status: subagentStatusLabels[child.status] ? child.status : 'working', unread: child.unread === true,
          agent: child.agent ?? undefined, agent_id: child.agent_id ?? undefined, agent_type: child.agent_type ?? undefined, model: child.model,
          ...(child.stage ? { stage: child.stage } : {}), ...(child.summary ? { summary: child.summary } : {}),
          started_at: child.started_at, updated_at: child.updated_at,
          last_active_at: child.updated_at, seq: child.seq, prompt: child.prompt, output: child.output, childSessionId: child.child_session_id ?? undefined })),
    ]
    return [...rows.filter(isActiveEntry), ...rows.filter(entry => !isActiveEntry(entry))]
  }
  function visibleSubagentEntries({ childSessions, subagents, turnFloor, turnSeq }) {
    const entries = subagentEntries({ childSessions, subagents })
    const floor = entries.reduce((latest, entry) => Math.max(latest, entry.recent_floor ?? 0), turnFloor ?? 0)
    return entries.filter(entry => {
      if (entry.archived) return false
      if (isActiveEntry(entry) || Boolean(entry.queue_stalled)) return true
      const activity = Math.max(entry.started_at ?? 0, entry.last_active_at ?? 0)
      if (floor && activity) return activity >= floor
      if (turnSeq && entry.seq) return entry.seq >= turnSeq
      // Persisted child links remain visible when activity is unavailable.
      return entry.childSessionId != null || !floor
    })
  }
  /** Children of `session` among `sessions` (DTOs with `parent_session_id`). */
  function childSessionsOf(session, sessions) {
    return (Array.isArray(sessions) ? sessions : []).filter(row => row && session && row.parent_session_id != null && String(row.parent_session_id) === String(session.id) && row.id !== session.id)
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
    if (!Number.isFinite(entry.started_at) || entry.started_at <= 0) return '—'
    const last = Number.isFinite(entry.last_active_at) ? entry.last_active_at : entry.updated_at
    const end = isActiveEntry(entry) ? now : (Number.isFinite(last) && last > 0 ? last : undefined)
    if (!Number.isFinite(end)) return '—'
    return formatSubagentElapsed(Math.max(0, end - entry.started_at))
  }
  function SubagentDetails({ entry, onClose }) {
    return h(Modal, { open: true, title: entry.title, closeLabel: '关闭', onClose, className: 'kode-subagent-dialog' },
      h('div', { className: 'kode-subagent-status' }, h(StateDot, { state: { working: 'ongoing', waiting: 'warning', completed: 'done', failed: 'error' }[entry.status] }),
        subagentStatusLabels[entry.status], entry.model && h('span', { className: 'kode-secondary' }, entry.model)),
      entry.prompt?.trim() && h('section', { className: 'kode-subagent-section' }, h('h4', null, '任务'), h(PanelMarkdown, { text: entry.prompt })),
      h('section', { className: 'kode-subagent-section' }, h('h4', null, '输出'),
        entry.output?.trim() ? h(PanelMarkdown, { text: entry.output }) : h('p', { className: 'kode-config-note' }, '暂无输出记录。')))
  }
  const pillStateRanks = { awaiting: 0, failed: 1, done: 2, running: 3, idle: 4 }
  function subagentDoneStamp(entry) {
    return `${entry.updated_at ?? ''}:${entry.last_active_at ?? ''}:${entry.output?.length ?? 0}`
  }
  function subagentPillEntryState(entry, seenDone) {
    if (entry.status === 'waiting') return 'awaiting'
    if (entry.status === 'failed') return 'failed'
    if (entry.status === 'working') return 'running'
    if (entry.status === 'completed' && entry.unread === true) {
      if (seenDone && seenDone.get(entry.key) === subagentDoneStamp(entry)) return 'idle'
      return 'done'
    }
    return 'idle'
  }
  function subagentEntryActivityAt(entry) {
    let latest = 0
    for (const candidate of [entry.last_active_at, entry.updated_at, entry.started_at]) {
      const value = typeof candidate === 'number' ? candidate : Date.parse(candidate ?? '')
      if (Number.isFinite(value) && value > latest) latest = value
    }
    return latest
  }
  function aggregateSubagentsPillState(states) {
    let best = 'idle'
    for (const state of states) {
      if ((pillStateRanks[state] ?? 4) < (pillStateRanks[best] ?? 4)) best = state
    }
    return best
  }
  function sortSubagentPillItems(items) {
    return items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => ((pillStateRanks[a.item.state] ?? 4) - (pillStateRanks[b.item.state] ?? 4))
        || (subagentEntryActivityAt(b.item.entry) - subagentEntryActivityAt(a.item.entry))
        || (a.index - b.index))
      .map(row => row.item)
  }
  function subagentRowAvatarState(entry) {
    if (typeof panelAvatarState === 'function') return panelAvatarState(entry.status, { unread: entry.unread })
    return { working: 'running', waiting: 'awaiting', failed: 'failed', completed: 'done' }[entry.status] ?? 'idle'
  }
  function subagentRowAgentLabel(entry, { directoryRow, rosterAgents, agentInfo }) {
    const rosterAgent = (entry.agent_id && rosterAgents?.find(item => item?.profile_id === entry.agent_id))
      || (entry.agent && rosterAgents?.find(item => item?.backend_key === entry.agent || item?.name === entry.agent))
    const rawName = String(entry.agent || directoryRow?.agent?.name || rosterAgent?.name || '').trim()
    const resolvedType = agentInfo?.type || entry.agent_type || directoryRow?.agent?.type || rosterAgent?.type || ''
    if (rawName) {
      if (resolvedType && rawName.toLowerCase() === String(resolvedType).toLowerCase() && agentInfo?.name && agentInfo.name !== 'Agent') {
        return agentInfo.name
      }
      return rawName
    }
    if (agentInfo?.type && agentInfo?.name && agentInfo.name !== 'Agent') return agentInfo.name
    return String(resolvedType || '').trim()
  }
  function resolveSubagentAvatar(entry, { directorySessions, rosterAgents, rosterBots, avatarRules, avatars }) {
    const directoryRow = entry.childSessionId != null
      ? directorySessions?.find(item => String(item.id) === String(entry.childSessionId))
      : undefined
    const agentInfo = typeof panelAgentProfile === 'function'
      ? panelAgentProfile(entry, { directoryRow, agents: rosterAgents })
      : { type: entry.agent_type ?? null, name: entry.agent ?? 'Agent', profile: entry.agent_type ? { type: entry.agent_type } : { type: 'custom' } }
    const agentLabel = subagentRowAgentLabel(entry, { directoryRow, rosterAgents, agentInfo })
    const ownerBot = entry.childSessionId != null && rosterBots && typeof botOfSession === 'function'
      ? botOfSession({ bots: rosterBots }, entry.childSessionId)
      : undefined
    const partnerMainAvatar = ownerBot && String(ownerBot.main_session_id) === String(entry.childSessionId) && ownerBot.avatar
      ? { id: ownerBot.avatar }
      : null
    const explicitAvatar = partnerMainAvatar ?? (directoryRow?.agent?.avatar?.id ? directoryRow.agent.avatar : null)
    const resolvedProfile = typeof resolveProfileWithAvatarRules === 'function'
      ? resolveProfileWithAvatarRules({
        profile: agentInfo.profile,
        agentId: entry.agent_id || directoryRow?.agent?.id || entry.agent || agentInfo.type,
        agentType: agentInfo.type || entry.agent_type || directoryRow?.agent?.type,
        model: entry.model || directoryRow?.model,
        rules: avatarRules,
        avatars,
        explicitAvatar,
      })
      : (explicitAvatar ? { ...agentInfo.profile, avatar: explicitAvatar } : agentInfo.profile)
    const hasAgentIdentity = Boolean(agentInfo.type || agentInfo.profile?.monogram || resolvedProfile?.avatar?.id)
    return { directoryRow, agentInfo, agentLabel, resolvedProfile, hasAgentIdentity }
  }
  const subagentRowStateMeta = {
    awaiting: { label: '待审核', tone: 'warning' },
    failed: { label: '失败', tone: 'error' },
    done: { label: '未读完成', tone: 'success' },
    running: { label: '运行中', tone: 'info' },
    idle: { label: '空闲', tone: 'idle' },
  }
  function subagentStageSummary(entry) {
    const stalledError = entry?.queue_stalled && typeof entry.queue_stalled === 'object' && typeof entry.queue_stalled.error === 'string'
      ? entry.queue_stalled.error.trim()
      : ''
    const raw = typeof entry.stage === 'string' && entry.stage.trim()
      ? entry.stage
      : typeof entry.summary === 'string' && entry.summary.trim()
        ? entry.summary
        : stalledError
    if (!raw) return ''
    const line = raw.split(/\r?\n/).map(part => part.trim()).find(Boolean) ?? ''
    return line.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, '').trim()
  }
  function subagentRowAction(entry, rowState, canOpenSession) {
    const opensSession = entry.childSessionId != null && Boolean(canOpenSession)
    if (rowState === 'awaiting') return { label: '去审核 ↗', kind: opensSession ? 'session' : 'output', opensSession }
    if (!opensSession && entry.type === 'subagent') return { label: '查看输出 ▤', kind: 'output', opensSession: false }
    return opensSession
      ? { label: '进入会话 ↗', kind: 'session', opensSession: true }
      : { label: '查看输出 ▤', kind: 'output', opensSession: false }
  }
  function subagentOutputIcon() {
    return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 3, y: 2.2, width: 10, height: 11.6, rx: 1.8 }),
      h('path', { d: 'M5.5 6h5M5.5 8.6h5M5.5 11.2h3' }))
  }
  function subagentRowLeading(entry, context, rowState) {
    const resolved = context?.resolved ?? resolveSubagentAvatar(entry, context)
    const { agentLabel, resolvedProfile, hasAgentIdentity } = resolved
    const avatarState = rowState ?? subagentRowAvatarState(entry)
    if ((entry.type === 'session' || hasAgentIdentity) && typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar)) {
      return {
        isAvatar: true,
        agentLabel,
        node: h(AgentAvatar, {
          profile: resolvedProfile,
          size: 32,
          status: avatarState,
        }),
      }
    }
    const FallbackIcon = entry.type === 'session' ? IconBranchOutlineRegular : IconUsersOutlineRegular
    return {
      isAvatar: false,
      agentLabel,
      node: h(FallbackIcon, { size: 16 }),
    }
  }
  function subagentPillLeading(items, { cliSubagentCount }) {
    const FallbackIcon = cliSubagentCount === 0 ? IconBranchOutlineRegular : IconUsersOutlineRegular
    const hasAnyIdentity = typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar) && items.some(item => item.resolved.hasAgentIdentity)
    if (!hasAnyIdentity) {
      return {
        isStack: false,
        node: h('span', { className: 'kode-subagents-pill-icon', 'aria-hidden': true }, h(FallbackIcon, { size: 14 })),
      }
    }
    const sorted = sortSubagentPillItems(items)
    const maxVisible = 3
    const visible = sorted.slice(0, maxVisible)
    const overflow = Math.max(0, sorted.length - visible.length)
    const allIdle = sorted.every(item => item.state === 'idle')
    return {
      isStack: true,
      node: h('span', { className: 'kode-subagents-stack', 'data-all-idle': allIdle ? '' : undefined, 'aria-hidden': true },
        ...visible.map((item, idx) => h('span', {
          key: item.entry.key,
          className: 'kode-subagents-stack-slot',
          'data-entry-state': item.state,
          'data-idle-dim': item.state === 'idle' ? '' : undefined,
          style: { zIndex: maxVisible - idx },
        },
        item.resolved.hasAgentIdentity
          ? h(AgentAvatar, {
            profile: item.resolved.resolvedProfile,
            size: 20,
            status: item.state,
          })
          : h('span', { className: 'kode-subagents-stack-fallback', 'data-avatar-state': item.state },
            h(item.entry.type === 'subagent' ? IconUsersOutlineRegular : IconBranchOutlineRegular, { size: 12 }),
            item.state !== 'idle' && h('span', { className: 'kode-subagents-stack-dot', 'data-st': item.state })))),
        overflow > 0 && h('span', { className: 'kode-subagents-stack-overflow' }, `+${overflow}`)),
    }
  }
  function subagentMetaTag(label, className, tone, title, extraProps) {
    const props = { className: `kode-settings-tag ${className}`, ...(extraProps ?? {}) }
    if (title) props.title = title
    if (typeof SettingsTag === 'function') return h(SettingsTag, { tone, ...props }, label)
    return h('span', { ...props, 'data-tone': tone }, label)
  }
  /** Single pill and panel that clearly distinguishes child sessions (`子会话`) from CLI subagents (`Subagent`). */
  function SubagentsPill({ entries, onOpenSession }) {
    const [open, setOpen] = useState(false), [selected, setSelected] = useState(null), [now, setNow] = useState(() => Date.now())
    const [seenDone, setSeenDone] = useState(() => new Map())
    const [clickedDone, setClickedDone] = useState(() => new Map())
    const directory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const isRemoteHost = Boolean(typeof devicesSnapshot === 'object' && devicesSnapshot?.activeDeviceId)
    const host = directory?.current ?? 'local'
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host, !isRemoteHost) : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(!isRemoteHost) : null
    const directorySessions = isRemoteHost ? [] : (directory?.hosts?.find(item => item.id === host)?.sessions ?? [])
    const rosterAgents = isRemoteHost ? undefined : roster?.agents
    const rosterBots = isRemoteHost ? undefined : roster?.bots
    const sessionEntries = entries.filter(entry => entry.type === 'session')
    const cliSubagentEntries = entries.filter(entry => entry.type === 'subagent')
    const runningSessions = sessionEntries.filter(isActiveEntry).length
    const runningSubagents = cliSubagentEntries.filter(isActiveEntry).length
    const running = runningSessions + runningSubagents
    const unreadSignature = entries.map(entry => `${entry.key}:${entry.status}:${entry.unread ? 1 : 0}:${subagentDoneStamp(entry)}`).join('|')
    useEffect(() => {
      const prune = prev => {
        if (!prev.size) return prev
        const activeUnread = new Map()
        for (const entry of entries) {
          if (entry.status === 'completed' && entry.unread === true) activeUnread.set(entry.key, subagentDoneStamp(entry))
        }
        let changed = false
        const next = new Map()
        for (const [key, stamp] of prev) {
          if (activeUnread.get(key) === stamp) next.set(key, stamp)
          else changed = true
        }
        return changed ? next : prev
      }
      setSeenDone(prune)
      setClickedDone(prune)
    }, [unreadSignature])
    useEffect(() => {
      if (!open || !running) return
      // Update elapsed-time labels while the open panel is showing active work.
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [open, running])
    if (!entries.length) return null
    const avatarContextData = {
      directorySessions,
      rosterAgents,
      rosterBots,
      avatarRules: isRemoteHost ? undefined : avatarRules?.rules,
      avatars: avatarLibrary?.avatars,
    }
    const resolvedItems = entries.map(entry => ({
      entry,
      state: subagentPillEntryState(entry, seenDone),
      resolved: resolveSubagentAvatar(entry, avatarContextData),
    }))
    const panelItems = resolvedItems.map(item => ({
      ...item,
      state: subagentPillEntryState(item.entry, clickedDone),
    }))
    const aggState = aggregateSubagentsPillState(resolvedItems.map(item => item.state))
    const panelAggState = aggregateSubagentsPillState(panelItems.map(item => item.state))
    const awaitingCount = resolvedItems.filter(item => item.state === 'awaiting').length
    const failedCount = resolvedItems.filter(item => item.state === 'failed').length
    const unreadDoneCount = resolvedItems.filter(item => item.state === 'done').length
    const panelCounts = { awaiting: 0, failed: 0, done: 0, running: 0, idle: 0 }
    for (const item of panelItems) panelCounts[item.state] = (panelCounts[item.state] ?? 0) + 1
    const markUnreadIn = (setter, targetEntries) => {
      setter(prev => {
        const next = new Map(prev)
        let changed = false
        for (const entry of targetEntries) {
          if (entry.status === 'completed' && entry.unread === true) {
            const stamp = subagentDoneStamp(entry)
            if (next.get(entry.key) !== stamp) {
              next.set(entry.key, stamp)
              changed = true
            }
          }
        }
        return changed ? next : prev
      })
    }
    const acknowledgeUnreadDone = targetEntries => markUnreadIn(setSeenDone, targetEntries)
    const choose = entry => {
      acknowledgeUnreadDone([entry])
      markUnreadIn(setClickedDone, [entry])
      if (entry.childSessionId != null && onOpenSession) { setOpen(false); onOpenSession(entry.childSessionId) }
      else setSelected(entry)
    }
    const toggleOpen = () => {
      setNow(Date.now())
      if (!open) acknowledgeUnreadDone(entries)
      setOpen(value => !value)
    }
    const mixed = sessionEntries.length > 0 && cliSubagentEntries.length > 0
    const panelGroups = []
    if (mixed) {
      const sortedSessions = sortSubagentPillItems(panelItems.filter(item => item.entry.type === 'session'))
      const sortedSubagents = sortSubagentPillItems(panelItems.filter(item => item.entry.type === 'subagent'))
      if (sortedSessions.length) panelGroups.push({ key: 'sessions', title: '子会话', icon: IconBranchOutlineRegular, hint: '点击进入会话', items: sortedSessions })
      if (sortedSubagents.length) panelGroups.push({ key: 'subagents', title: 'Subagent', icon: IconUsersOutlineRegular, hint: '点击查看输出', items: sortedSubagents })
    } else {
      const sorted = sortSubagentPillItems(panelItems)
      const singleHint = cliSubagentEntries.length ? '点击查看输出' : '点击进入会话'
      const runIcon = cliSubagentEntries.length ? IconUsersOutlineRegular : IconBranchOutlineRegular
      const attention = sorted.filter(item => item.state === 'awaiting' || item.state === 'failed' || item.state === 'done')
      const active = sorted.filter(item => item.state === 'running')
      const finished = sorted.filter(item => item.state === 'idle')
      if (attention.length) panelGroups.push({ key: 'attention', title: '需要关注', icon: IconWarningOutlineRegular, hint: singleHint, items: attention })
      if (active.length) panelGroups.push({ key: 'running', title: '运行中', icon: runIcon, hint: singleHint, items: active })
      if (finished.length) panelGroups.push({ key: 'completed', title: '已完成', icon: IconCheckOutlineRegular, hint: singleHint, items: finished })
    }
    const headerStats = [
      panelCounts.awaiting > 0 && { key: 'awaiting', tone: 'awaiting', text: kodeT('{n} 待审核', { n: panelCounts.awaiting }) },
      panelCounts.failed > 0 && { key: 'failed', tone: 'failed', text: kodeT('{n} 失败', { n: panelCounts.failed }) },
      panelCounts.done > 0 && { key: 'done', tone: 'done', text: kodeT('{n} 未读', { n: panelCounts.done }) },
      panelCounts.running > 0 && { key: 'running', tone: 'running', text: kodeT('{n} 运行中', { n: panelCounts.running }) },
    ].filter(Boolean)
    if (!headerStats.length && panelItems.length) {
      headerStats.push({ key: 'idle', tone: 'idle', text: kodeT('{n} 已完成', { n: panelItems.length }) })
    }
    const sessionFullLabel = runningSessions
      ? kodeT('{running}/{count} 个子会话运行中', { running: runningSessions, count: sessionEntries.length })
      : kodeT('{count} 个子会话', { count: sessionEntries.length })
    const sessionShortLabel = runningSessions
      ? kodeT('{running}/{count} 子会话', { running: runningSessions, count: sessionEntries.length })
      : kodeT('{count} 子会话', { count: sessionEntries.length })
    const subagentFullLabel = runningSubagents
      ? kodeT('{running}/{count} 个 Subagent 运行中', { running: runningSubagents, count: cliSubagentEntries.length })
      : kodeT('{count} 个 Subagent', { count: cliSubagentEntries.length })
    const subagentShortLabel = runningSubagents ? `${runningSubagents}/${cliSubagentEntries.length} Subagent` : `${cliSubagentEntries.length} Subagent`
    const stateSuffix = awaitingCount > 0 ? kodeT('{n} 个等待审核', { n: awaitingCount })
      : failedCount > 0 ? kodeT('{n} 个失败', { n: failedCount })
        : unreadDoneCount > 0 ? kodeT('{n} 个已完成未读', { n: unreadDoneCount }) : ''
    const fullLabel = [sessionEntries.length ? sessionFullLabel : '', cliSubagentEntries.length ? subagentFullLabel : '', stateSuffix].filter(Boolean).join('，')
    const shortLabel = [sessionEntries.length ? sessionShortLabel : '', cliSubagentEntries.length ? subagentShortLabel : ''].filter(Boolean).join(' · ')
    const panelLabel = mixed ? '子会话与 Subagent' : sessionEntries.length ? '子会话' : 'Subagent'
    const pillLeading = subagentPillLeading(resolvedItems, { cliSubagentCount: cliSubagentEntries.length })
    return h('div', { className: 'kode-subagents-dock', 'data-open': open ? '' : undefined },
      open && h('div', { className: 'kode-subagents-panel', 'data-agg': panelAggState, role: 'region', 'aria-label': panelLabel },
        h('div', { className: 'kode-subagents-panel-head' },
          h('span', { className: 'kode-subagents-panel-title' }, panelLabel),
          h('span', { className: 'kode-subagents-panel-stats' },
            ...headerStats.map(stat => h('span', { key: stat.key, className: 'kode-subagents-stat', 'data-tone': stat.tone }, stat.text)))),
        h('div', { className: 'kode-subagents-panel-body', role: 'list', 'aria-label': panelLabel },
          ...panelGroups.map(group => h('section', { key: group.key, className: 'kode-subagents-group' },
            h('div', { className: 'kode-subagents-group-head' },
              h('h4', null,
                h(group.icon, { size: 12, 'aria-hidden': true }),
                h('span', null, `${group.title} (${group.items.length})`)),
              h('span', { className: 'kode-subagents-group-hint' }, group.hint)),
            ...group.items.map(item => {
              const { entry, state: rowState, resolved } = item
              const leading = subagentRowLeading(entry, { ...avatarContextData, resolved }, rowState)
              const agentLabel = leading.agentLabel
              const modelLabel = entry.model ? (typeof shortModelLabel === 'function' ? shortModelLabel(entry.model) : entry.model) : ''
              const stateMeta = subagentRowStateMeta[rowState] ?? subagentRowStateMeta.idle
              const typeLabel = entry.type === 'subagent' ? 'Subagent' : '子会话'
              const stageSummary = subagentStageSummary(entry)
              const action = subagentRowAction(entry, rowState, onOpenSession)
              return h('button', {
                key: entry.key,
                type: 'button',
                role: 'listitem',
                className: 'kode-subagents-row',
                'data-status': entry.status,
                'data-state': rowState,
                'data-type': entry.type,
                onClick: () => choose(entry),
              },
              h('span', { className: 'kode-subagents-icon', 'data-avatar': leading.isAvatar ? '' : undefined, 'data-state': rowState, 'aria-hidden': true }, leading.node),
              h('span', { className: 'kode-subagents-text' },
                h('strong', { className: 'kode-subagents-title', title: entry.title }, sessionIntentTitle(entry.title, entry.intent)),
                h('span', { className: 'kode-subagents-meta' },
                  subagentMetaTag(stateMeta.label, 'kode-subagents-tag kode-subagents-state-tag', stateMeta.tone, undefined, { 'data-state': rowState }),
                  subagentMetaTag(typeLabel, 'kode-subagents-tag kode-subagents-type-tag', entry.type === 'subagent' ? 'subagent' : 'session', undefined, { 'data-type': entry.type }),
                  agentLabel && subagentMetaTag(agentLabel, 'kode-subagents-tag kode-subagents-agent', 'kind'),
                  modelLabel && subagentMetaTag(modelLabel, 'kode-subagents-tag kode-subagents-model', 'version', entry.model)),
                stageSummary && h('span', { className: 'kode-subagents-stage', title: stageSummary }, stageSummary)),
              h('span', { className: 'kode-subagents-trail' },
                h('span', { className: 'kode-subagents-time' }, entryElapsed(entry, now)),
                h('span', { className: 'kode-subagents-dest-hint', 'aria-hidden': true },
                  action.kind === 'output' ? subagentOutputIcon() : h(IconChevronRightOutlineRegular, { size: 13 })),
                h('span', { className: 'kode-subagents-action', 'data-state': rowState, 'aria-hidden': true }, action.label)))
            }))))),
      h('button', {
        type: 'button',
        className: 'kode-subagents-pill',
        'data-pill-state': aggState,
        'data-has-avatars': pillLeading.isStack ? '' : undefined,
        'aria-expanded': open,
        'aria-label': fullLabel,
        title: fullLabel,
        onClick: toggleOpen,
      },
      h('span', { className: 'kode-subagents-aura-wash', 'aria-hidden': true }),
      h('span', { className: 'kode-subagents-aura-rim', 'aria-hidden': true }),
      h('span', { className: 'kode-subagents-pill-content' },
        pillLeading.node,
        h('span', { className: 'kode-subagents-pill-label' }, shortLabel),
        h(IconChevronDownOutlineRegular, { size: 12, className: 'kode-subagents-pill-chevron', 'aria-hidden': true }))),
      selected && h(SubagentDetails, { entry: selected, onClose: () => setSelected(null) }))
  }
  // Local conversations: links come from Kode's session tree, in-process
  // children from the native CLI subagent projection.
  const SESSION_TREE_TTL_MS = 3000
  const sessionTreeStore = { links: [], loaded: 0, pending: undefined, invalidated: false, listeners: new Set() }
  async function refreshSessionTree(options = {}) {
    const force = options === true || Boolean(options?.force)
    const defaultTtl = typeof SESSION_TREE_TTL_MS === 'number' ? SESSION_TREE_TTL_MS : 3000
    const maxAgeMs = typeof options?.maxAgeMs === 'number' ? options.maxAgeMs : defaultTtl
    if (!force && maxAgeMs > 0 && sessionTreeStore.loaded > 0 && (Date.now() - sessionTreeStore.loaded) < maxAgeMs) {
      return sessionTreeStore.links
    }
    if (sessionTreeStore.pending) {
      sessionTreeStore.invalidated ||= Boolean(options?.invalidated)
      return sessionTreeStore.pending
    }
    sessionTreeStore.pending = (async () => {
      try {
        const path = options?.invalidated ? '/api/kode/session-tree?refresh=1' : '/api/kode/session-tree'
        const response = await fetchHost(path, { credentials: 'same-origin', cache: 'no-store' }, 'local')
        if (response.ok) {
          const links = (await parseHostJson(response)).links ?? []
          if (JSON.stringify(links) !== JSON.stringify(sessionTreeStore.links)) {
            sessionTreeStore.links = links
            for (const fn of sessionTreeStore.listeners) fn()
          }
          sessionTreeStore.loaded = Date.now()
        }
      } catch {}
      finally {
        sessionTreeStore.pending = undefined
        if (sessionTreeStore.invalidated) {
          sessionTreeStore.invalidated = false
          void refreshSessionTree({ force: true, invalidated: true })
        }
      }
      return sessionTreeStore.links
    })()
    return sessionTreeStore.pending
  }
  /** Direct children of `sessionId` in the session tree, without self links. */
  function sessionTreeChildLinks(links, sessionId) {
    const id = String(sessionId)
    return (links ?? []).filter(link => link?.child != null && String(link.parent) === id && String(link.child) !== id)
  }
  /** Every descendant of `sessionId`, nearest first, deduplicated by child id and cycle-safe. */
  function sessionTreeDescendantLinks(links, sessionId) {
    const rows = [], seen = new Set([String(sessionId)])
    let frontier = sessionTreeChildLinks(links, sessionId)
    while (frontier.length) {
      const next = []
      for (const link of frontier) {
        const id = String(link.child)
        if (seen.has(id)) continue
        seen.add(id); rows.push(link)
        next.push(...sessionTreeChildLinks(links, link.child))
      }
      frontier = next
    }
    return rows
  }
  function useLinkedSessions() {
    const [links, setLinks] = useState(sessionTreeStore.links)
    useEffect(() => {
      const update = () => setLinks(sessionTreeStore.links)
      sessionTreeStore.listeners.add(update)
      if (links !== sessionTreeStore.links) update()
      void refreshSessionTree()
      return () => sessionTreeStore.listeners.delete(update)
    }, [])
    return links
  }
  function LocalSubagentsPill({ sessionId, sessions, useProjection }) {
    const children = useProjection?.('kodeNativeSubagents')
    const activity = useProjection?.('kodeSessionActivity')
    const turns = useProjection?.('turnOutline') ?? []
    const relayRevision = useProjection?.('kodeSessionPanel', state => {
      const relays = state?.relays
      return relays?.length ? `${relays.length}:${relays.at(-1)?.id}` : ''
    })
    useEffect(() => {
      if (!relayRevision) return
      let stale = false
      // An in-flight poll may have read the tree before this relay was published.
      void Promise.resolve(sessionTreeStore.pending).then(() => {
        if (!stale) return refreshSessionTree({ force: true })
      })
      if (typeof nameListeners !== 'undefined' && nameListeners?.size && !(typeof document !== 'undefined' && document.hidden) && typeof refreshNames === 'function') {
        void refreshNames({ minIntervalMs: typeof NAMES_EVENT_THROTTLE_MS === 'number' ? NAMES_EVENT_THROTTLE_MS : 800 })
      }
      return () => { stale = true }
    }, [relayRevision])
    const links = useLinkedSessions()
    const childIdsKey = (typeof useMemo === 'function' ? useMemo : fn => fn())(
      () => sessionTreeChildLinks(links, sessionId).map(link => link.child).join('\x1f'),
      [links, sessionId],
    )
    const sessionsList = sessions?.list
    const listKey = typeof cordisKey === 'function'
      ? cordisKey(sessionsList)
      : (typeof Symbol === 'function' && sessionsList && typeof sessionsList === 'object' ? (sessionsList[Symbol.for('cordis.original')] ?? sessionsList) : sessionsList)
    const sessionsListRef = typeof useRef === 'function' ? useRef(sessionsList) : { current: sessionsList }
    sessionsListRef.current = sessionsList
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribeListed = stabilize(
      listener => (listKey && typeof sessionsListRef.current?.subscribe === 'function' ? sessionsListRef.current.subscribe(listener) : noopLiveSubscribe(listener)),
      [listKey],
    )
    const listedCacheRef = typeof useRef === 'function' ? useRef(null) : { current: null }
    const getListedSnapshot = stabilize(() => {
      const snap = listKey ? sessionsListRef.current?.getSnapshot?.() : undefined
      const byId = snap?.byId
      const size = byId && typeof byId === 'object' ? Object.keys(byId).length : 0
      let sig = String(size)
      if (childIdsKey && byId) {
        const ids = childIdsKey.split('\x1f')
        const parts = new Array(ids.length)
        for (let i = 0; i < ids.length; i++) {
          const cid = ids[i]
          const row = byId[cid]
          if (!row) { parts[i] = cid; continue }
          const sel = row.projectionValues?.modelSelection ?? row.projections?.values?.modelSelection
          const m = sel?.pending?.model ?? sel?.next?.model ?? sel?.lastUsed?.model ?? row.model ?? ''
          const agentStr = typeof row.agent === 'string' ? row.agent : ''
          const agentObjId = row.agent && typeof row.agent === 'object' ? (row.agent.id ?? '') : ''
          const agentObjName = row.agent && typeof row.agent === 'object' ? (row.agent.name ?? '') : ''
          const agentObjType = row.agent && typeof row.agent === 'object' ? (row.agent.type ?? '') : ''
          const agentId = row.agent_id ?? ''
          const agentType = row.agent_type ?? ''
          const queuedCount = Array.isArray(row.queued_inputs) ? row.queued_inputs.length : 0
          const stalledKey = row.queue_stalled ? (typeof row.queue_stalled === 'object' ? `${row.queue_stalled.attempts ?? ''}:${row.queue_stalled.error ?? ''}` : '1') : ''
          parts[i] = `${cid}\x1e${row.title ?? row.projections?.values?.title ?? ''}\x1e${row.running === true ? 1 : 0}\x1e${row.pendingInteraction ? 1 : 0}\x1e${row.completionUnread ? 1 : 0}\x1e${row.updatedAt ?? 0}\x1e${m}\x1e${agentStr}\x1e${agentObjId}\x1e${agentObjName}\x1e${agentObjType}\x1e${agentId}\x1e${agentType}\x1e${queuedCount}\x1e${stalledKey}`
        }
        sig += '\x1d' + parts.join('\x1f')
      }
      const cached = listedCacheRef.current
      if (cached && cached.listKey === listKey && cached.sig === sig) return cached.value
      const value = { byId: byId ?? {}, size }
      listedCacheRef.current = { listKey, sig, value }
      return value
    }, [listKey, childIdsKey])
    const listed = useSyncExternalStore(subscribeListed, getListedSnapshot)
    const hasLiveStore = Boolean(typeof sessions?.subscribe === 'function' && typeof sessions?.getSnapshot === 'function')
    const liveStoreKey = hasLiveStore
      ? (typeof cordisKey === 'function'
        ? cordisKey(sessions)
        : (typeof Symbol === 'function' && sessions && typeof sessions === 'object' ? (sessions[Symbol.for('cordis.original')] ?? sessions) : sessions))
      : null
    const sessionsRef = typeof useRef === 'function' ? useRef(sessions) : { current: sessions }
    sessionsRef.current = sessions
    const subscribeLive = stabilize(
      listener => (liveStoreKey ? sessionsRef.current.subscribe(listener) : noopLiveSubscribe(listener)),
      [liveStoreKey],
    )
    const getLiveSnapshot = stabilize(
      () => (liveStoreKey ? sessionsRef.current.getSnapshot() : getEmptyLiveSessions()),
      [liveStoreKey],
    )
    const live = useSyncExternalStore(subscribeLive, getLiveSnapshot)?.byId ?? emptyLiveSessions.byId
    const statuses = useSessionStatuses()
    const directory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const host = directory?.current ?? 'local'
    const directorySessions = directory?.hosts?.find(item => item.id === host)?.sessions ?? []
    const botSessions = roster?.bots?.flatMap(bot => bot?.sessions ?? []) ?? []
    const catalogSize = listed?.size ?? Object.keys(listed?.byId ?? {}).length
    const prevCatalogSize = useRef(catalogSize)
    useEffect(() => {
      if (catalogSize > 0 && prevCatalogSize.current !== catalogSize) {
        prevCatalogSize.current = catalogSize
        void refreshSessionTree({ force: true })
      }
    }, [catalogSize])
    const childSessions = sessionTreeChildLinks(links, sessionId).map(link => {
      const row = listed?.byId?.[link.child]
      const directoryRow = directorySessions.find(item => item.id === link.child)
      const botRow = botSessions.find(item => String(item?.id) === String(link.child))
      const botOwner = typeof botOfSession === 'function' ? botOfSession(roster, link.child) : undefined
      const statusState = statuses?.get?.(link.child)
      const liveSession = live[link.child]
      const queuedInputs = (Array.isArray(link.queued_inputs) && link.queued_inputs.length > 0)
        ? link.queued_inputs
        : (Array.isArray(liveSession?.queued_inputs) && liveSession.queued_inputs.length > 0)
          ? liveSession.queued_inputs
          : (Array.isArray(row?.queued_inputs) && row.queued_inputs.length > 0)
            ? row.queued_inputs
            : null
      const rowValues = row?.projectionValues ?? row?.projections?.values
      const hasRowInbox = ['inbox', 'kodeInbox'].some(key => Object.values(rowValues?.[key] ?? {}).some(queue => Array.isArray(queue) && queue.length > 0))
      const hasQueuedInputs = Boolean((queuedInputs && queuedInputs.length > 0) || hasRowInbox)
      const queueStalled = link.queue_stalled ?? liveSession?.queue_stalled ?? row?.queue_stalled ?? undefined
      const awaiting = Boolean(statusState?.pendingInteraction ?? row?.pendingInteraction ?? (link.status === 'waiting'))
      const activelyRunning = Boolean(
        statusState?.running === true
        || liveSession?.running === true
        || row?.running === true
      )
      const failed = Boolean(
        link.status === 'failed'
        || link.status === 'error'
        || (queueStalled && !activelyRunning)
      )
      const running = Boolean(
        activelyRunning
        || (!failed && hasQueuedInputs)
        || (link.status === 'busy' && !failed && (hasQueuedInputs || (statusState?.running !== false && liveSession?.running !== false)))
      )
      const status = awaiting ? 'waiting' : failed ? 'failed' : running ? 'busy' : 'idle'
      const selection = row?.projectionValues?.modelSelection ?? row?.projections?.values?.modelSelection
      const rowModel = selection?.pending?.model ?? selection?.next?.model ?? selection?.lastUsed?.model ?? row?.model
      const rowAgent = typeof row?.agent === 'string' ? row.agent : row?.agent?.name
      const rowAgentId = row?.agent_id ?? row?.agent?.id
      const rowAgentType = row?.agent_type ?? row?.agent?.type
      return {
        id: link.child,
        title: row?.title ?? row?.projections?.values?.title ?? link.title,
        child_kind: link.kind,
        status,
        ...(hasQueuedInputs ? { queued_inputs: queuedInputs } : {}),
        ...(queueStalled ? { queue_stalled: queueStalled } : {}),
        unread: Boolean(statusState?.completionUnread ?? row?.completionUnread),
        agent: link.agent || rowAgent || directoryRow?.agent?.name || botRow?.agent || botOwner?.backend_key || undefined,
        agent_id: link.agent_id || rowAgentId || directoryRow?.agent?.id || botRow?.agent_id || botOwner?.agent_id || undefined,
        agent_type: link.agent_type || rowAgentType || directoryRow?.agent?.type || botRow?.agent_type || botOwner?.agent_type || undefined,
        model: link.model || rowModel || directoryRow?.model || botRow?.model || undefined,
        ...(link.stage ? { stage: link.stage } : {}),
        ...(link.summary ? { summary: link.summary } : {}),
        // `created`/`updatedAt` are link and directory times, not activity.
        started_at: link.started_at,
        updated_at: link.updated_at ?? row?.updatedAt ?? botRow?.updated_at,
        last_active_at: link.last_active_at,
        archived: link.archived === true,
        recent_floor: link.recent_floor,
      }
    })
    const entries = visibleSubagentEntries({
      childSessions,
      subagents: standardNativeSubagents(children),
      turnFloor: activity?.recent_turn_floor,
      turnSeq: turns[Math.max(0, turns.length - 2)]?.seq,
    })
    return h(SubagentsPill, { entries, onOpenSession: id => void openPeerSession(id) })
  }
