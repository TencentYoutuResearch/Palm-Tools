  const childStatusLabels = { running: '运行中', awaiting: '等待操作', completed: '已完成', failed: '失败', cancelled: '已停止', idle: '空闲', disconnected: '连接中断', unknown: '状态未知' }
  const childDotStates = { running: 'ongoing', awaiting: 'warning', completed: 'done', failed: 'error' }
  // The task body is Markdown; a title line drops heading/quote prefixes and emphasis/code markers.
  const childTitle = child => child.name || child.task?.split('\n')[0]?.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, '').replace(/\*\*|~~|`/g, '').trim().slice(0, 120) || 'Subagent'
  const childStatusLabel = child => childStatusLabels[child.status] ?? childStatusLabels.unknown
  const childStateDot = child => h(StateDot, { state: childDotStates[child.status] ?? 'idle' })
  const deliveryStatusLabels = { queued: '已入队', received: '已到达目标节点', delivering: '正在投递', accepted: '已交给目标会话', uncertain: '投递结果待确认', rejected: '已拒绝', expired: '已过期' }
  // The board and the parent navigation row keep semantic icons.
  function PanelRowSymbol({ icon, state }) {
    return h('span', { className: 'kode-panel-symbol', 'aria-hidden': true }, h(icon, { size: 16 }), h('i', { className: 'kode-panel-symbol-dot', 'data-st': state }))
  }
  const boardItemLabels = { task: '任务', automation: '定时自动化', run: '执行记录' }
  const boardItemIcon = type => type === 'automation' ? IconClockOutlineRegular : type === 'run' ? IconPlayOutlineRegular : IconGoalOutlineRegular
  // ── Profile-card child rows: the Agent's own avatar leads, exactly one tag trails ──
  const panelKindLabels = { watch: '关注', subtask: '子任务', side: '会话', helper: '子会话', main: '主对话' }
  const panelStateLabels = { running: '运行中', awaiting: '等待确认', delegating: '委派中', failed: '执行报错', done: '已完成', idle: '空闲' }
  const panelAvatarStates = { running: 'running', busy: 'running', starting: 'running', working: 'running', in_progress: 'running', awaiting: 'awaiting', waiting: 'awaiting', needs_user: 'awaiting', delegating: 'delegating', done: 'done', completed: 'done', failed: 'failed', error: 'failed', idle: 'idle', planned: 'idle', cancelled: 'idle' }
  // Only these types have a packaged icon; anything else wears a two-letter monogram instead of a 404.
  const panelAgentIcons = new Set(['codex', 'claude', 'codebuddy', 'cursor', 'antigravity', 'dsh', 'kode'])
  const panelAgentNames = { codex: 'Codex', claude: 'Claude Code', codebuddy: 'CodeBuddy', cursor: 'Cursor', antigravity: 'Antigravity', dsh: 'DeepSeek Harness', kode: 'Kode' }
  const panelAgentTokens = [[/codex/i, 'codex'], [/claude/i, 'claude'], [/code\s*buddy/i, 'codebuddy'], [/cursor/i, 'cursor'], [/antigravity/i, 'antigravity'], [/deepseek|\bdsh\b/i, 'dsh'], [/\bkode\b/i, 'kode']]
  /** A pending prompt outranks running, which outranks whatever status the row reports. */
  function panelAvatarState(status, { pending, running, unread } = {}) {
    if (pending) return 'awaiting'
    if (running === true) return 'running'
    const reported = Object.hasOwn(panelAvatarStates, status) ? panelAvatarStates[status] : 'idle'
    if (running === false && reported === 'running') return unread ? 'done' : 'idle'
    return unread && reported === 'idle' ? 'done' : reported
  }
  function panelAgentTypeFromName(name) { return panelAgentTokens.find(([pattern]) => pattern.test(String(name ?? '')))?.[1] }
  function panelRosterAgentType(agents, row) {
    const byId = row?.agent_id && agents?.find(entry => entry?.profile_id === row.agent_id)
    return byId?.type ?? (row?.agent ? agents?.find(entry => entry?.backend_key === row.agent || entry?.name === row.agent)?.type : undefined)
  }
  function panelMonogram(name) {
    const letters = [...String(name ?? '').replace(/[\s._\-/]+/g, '')].slice(0, 2).join('')
    return letters.toUpperCase()
  }
  /** Server row first, then this Host's directory, then the roster, then the name; unknown Agents get a monogram. */
  function panelAgentProfile(row, { directoryRow, agents } = {}) {
    const name = row?.agent ?? directoryRow?.agent?.name ?? null
    const type = row?.agent_type ?? directoryRow?.agent?.type ?? panelRosterAgentType(agents, row) ?? panelAgentTypeFromName(name)
    if (type && panelAgentIcons.has(type)) return { type, name: panelAgentNames[type] ?? name ?? type, profile: { ...(directoryRow?.agent?.avatar?.id ? { avatar: directoryRow.agent.avatar } : {}), type } }
    const monogram = panelMonogram(name)
    return { type: null, name: name ?? 'Agent', profile: monogram ? { type: 'custom', monogram } : { type: 'custom' } }
  }
  /** The full model id stays in the tooltip; the row shows only what tells two models apart. */
  function shortModelLabel(raw) {
    if (!raw) return ''
    return String(raw).split('[')[0].trim()
      .replace(/^claude-(opus|sonnet|haiku)-(\d+)[.-](\d+)(?:-\d{6,8})?$/i, '$1-$2.$3')
      .replace(/^claude-(\d+\.\d+)-(opus|sonnet|haiku)$/i, '$2-$1')
      .replace(/^gemini-(\d+\.\d+-(?:pro|flash))(?:-[a-z0-9-]+)?$/i, 'gemini-$1')
      .replace(/^deepseek-reasoner$/i, 'deepseek-r1')
      .replace(/-\d{8}$/, '')
  }
  function panelRelativeTime(value, now = Date.now()) {
    const time = typeof value === 'number' ? value : Date.parse(value ?? '')
    if (!Number.isFinite(time) || time <= 0) return ''
    const minutes = Math.floor((now - time) / 60000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return `${minutes} 分钟前`
    const hours = Math.floor(minutes / 60)
    return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`
  }
  /** One tag, never two: an exception replaces the model, so the title keeps the width the Agent tag used to take. */
  function panelDetailTag(state, model, kind) {
    if (state === 'awaiting') return h(SettingsTag, { tone: 'warning' }, '待确认')
    if (state === 'failed') return h(SettingsTag, { tone: 'error' }, '报错')
    const short = shortModelLabel(model)
    return h(SettingsTag, { tone: short ? 'version' : 'kind' }, short || kind)
  }
  const PANEL_SESSION_DEFAULT_VISIBLE_LIMIT = 3
  const panelSessionStateRanks = { awaiting: 0, stalled: 1, running: 2, delegating: 2, done: 3 }
  const panelSessionActiveStates = new Set(['awaiting', 'stalled', 'running', 'delegating'])
  function isPanelSessionRowQueueStalled(row, { directory, statuses, byId, getId = item => item?.id, hostSessions, treeLinks } = {}) {
    if (row?.queue_stalled) return true
    const host = directory?.current ?? 'local'
    const sessions = hostSessions !== undefined ? hostSessions : directory?.hosts?.find?.(item => item.id === host)?.sessions
    const id = getId(row)
    if (sessions?.find?.(item => item.id === id)?.queue_stalled) return true
    if (host !== 'local') return false
    if (statuses?.get?.(id)?.queue_stalled || byId?.[id]?.queue_stalled) return true
    const links = treeLinks !== undefined
      ? treeLinks
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : undefined)
    return Boolean(links?.find?.(item => item?.child === id)?.queue_stalled)
  }
  function resolvePanelSessionRowState(row, { directory, statuses, byId, getId = item => item?.id, hostSessions, treeLinks } = {}) {
    if (typeof panelAvatarState !== 'function') return 'idle'
    const host = directory?.current ?? 'local'
    const sessions = hostSessions !== undefined ? hostSessions : directory?.hosts?.find?.(item => item.id === host)?.sessions
    const id = getId(row)
    const directoryRow = sessions?.find?.(item => item.id === id)
    const catalogRow = host === 'local' ? byId?.[id] : undefined
    const status = host === 'local' ? statuses?.get?.(id) : undefined
    const state = panelAvatarState(row?.status, {
      pending: status?.pendingInteraction ?? catalogRow?.pendingInteraction ?? directoryRow?.pendingInteraction,
      running: status?.running ?? catalogRow?.running ?? directoryRow?.running,
      unread: status?.completionUnread,
    })
    if ((state === 'idle' || state === 'done') && isPanelSessionRowQueueStalled(row, { directory, statuses, byId, getId, hostSessions: sessions, treeLinks })) {
      return 'failed'
    }
    return state
  }
  function resolvePanelSessionPriorityState(row, options = {}) {
    const state = resolvePanelSessionRowState(row, options)
    return state === 'failed' && isPanelSessionRowQueueStalled(row, options) ? 'stalled' : state
  }
  function sortPanelSessionRows(rows, { directory, statuses, byId, getId = row => row?.id } = {}) {
    if (!Array.isArray(rows) || rows.length < 2 || typeof panelAvatarState !== 'function') return rows
    const host = directory?.current ?? 'local'
    const hostSessions = directory?.hosts?.find?.(item => item.id === host)?.sessions
    const treeLinks = host === 'local' && typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : undefined
    const rankOf = row => panelSessionStateRanks[resolvePanelSessionPriorityState(row, { directory, statuses, byId, getId, hostSessions, treeLinks })] ?? 4
    return rows
      .map((row, index) => ({ row, rank: rankOf(row), index }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(entry => entry.row)
  }
  function panelSessionVisibleLimit(rows, { directory, statuses, byId, getId = row => row?.id, defaultVisibleLimit = PANEL_SESSION_DEFAULT_VISIBLE_LIMIT } = {}) {
    if (!Array.isArray(rows) || !rows.length || typeof panelAvatarState !== 'function') return defaultVisibleLimit
    const host = directory?.current ?? 'local'
    const hostSessions = directory?.hosts?.find?.(item => item.id === host)?.sessions
    const treeLinks = host === 'local' && typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : undefined
    let activeCount = 0
    for (const row of rows) {
      if (panelSessionActiveStates.has(resolvePanelSessionPriorityState(row, { directory, statuses, byId, getId, hostSessions, treeLinks }))) activeCount++
    }
    return Math.max(defaultVisibleLimit, activeCount)
  }
  const runPanelTransition = fn => (typeof React !== 'undefined' && typeof React?.startTransition === 'function' ? React.startTransition(fn) : fn())
  /** One profile-card row, shared by 子任务与会话 and 子会话. */
  function PanelAgentRow({ row, title, kind, onOpen, onOpenId, rowId, remove }) {
    const directory = useWorkspaceDirectory(), roster = useBotsData(), statuses = useSessionStatuses()
    const byId = typeof useSessionCatalog === 'function'
      ? (typeof selectPanelCatalogIds === 'function'
        ? useSessionCatalog(
          catalog => selectPanelCatalogIds(catalog, row?.id ? [row.id] : [], { includePa: true }),
          samePanelCatalogSlice,
        )
        : useSessionCatalog())
      : null
    const host = directory.current ?? 'local'
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host) : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(true) : null
    const hostSessions = directory.hosts?.find?.(item => item.id === host)?.sessions
    const directoryRow = hostSessions?.find?.(item => item.id === row.id)
    const catalogRow = host === 'local' ? byId?.[row.id] : undefined
    const status = host === 'local' ? statuses?.get?.(row.id) : undefined
    const state = typeof resolvePanelSessionRowState === 'function'
      ? resolvePanelSessionRowState(row, { directory, statuses, byId, hostSessions })
      : panelAvatarState(row.status, {
        pending: status?.pendingInteraction ?? catalogRow?.pendingInteraction ?? directoryRow?.pendingInteraction,
        running: status?.running ?? catalogRow?.running ?? directoryRow?.running,
        unread: status?.completionUnread,
      })
    const agent = panelAgentProfile(row, { directoryRow, agents: roster?.agents })
    const paOwner = typeof usePaPartner === 'function' ? usePaPartner(row.id, byId, { host, row: directoryRow, directorySessions: hostSessions, roster }) : null
    const ownerBot = paOwner ?? (host === 'local' && typeof botOfSession === 'function' ? botOfSession(roster, row.id) : undefined)
    const paProfile = paOwner && typeof botProfile === 'function' ? botProfile(paOwner) : null
    const partnerMainAvatar = ownerBot && String(ownerBot.main_session_id) === String(row.id) && ownerBot.avatar ? { id: ownerBot.avatar } : null
    const explicitAvatar = partnerMainAvatar ?? (directoryRow?.agent?.avatar?.id ? directoryRow.agent.avatar : null)
    const resolvedProfile = paOwner
      ? (paProfile ?? { ...agent.profile, avatar: partnerMainAvatar })
      : (typeof resolveProfileWithAvatarRules === 'function'
        ? resolveProfileWithAvatarRules({
          profile: agent.profile,
          agentId: row.agent_id || directoryRow?.agent?.id || row.agent || agent.type,
          agentType: agent.type || row.agent_type || directoryRow?.agent?.type,
          model: row.model || directoryRow?.model,
          rules: avatarRules?.rules,
          avatars: avatarLibrary?.avatars,
          explicitAvatar,
        })
        : (explicitAvatar ? { ...agent.profile, avatar: explicitAvatar } : agent.profile))
    const model = row.model ?? null, relative = panelRelativeTime(row.updated_at ?? row.last_active_at ?? catalogRow?.updatedAt)
    const handleOpen = typeof onOpenId === 'function' ? () => onOpenId(rowId ?? row.id) : onOpen
    const rowIcon = paOwner && !resolvedProfile?.avatar && typeof PaAvatar === 'function'
      ? h(PaAvatar, { avatar: null, size: 18, orb: true, compact: true })
      : h(AgentAvatar, { profile: resolvedProfile, size: 18, status: state, compact: true })
    return h(SessionPanelRow, { compact: true, onClick: handleOpen, remove,
      icon: rowIcon,
      hint: kind, label: sessionIntentTitle(title, row.intent), detail: panelDetailTag(state, model, kind), detailTitle: '',
      preview: [title, [agent.name, model].filter(Boolean).join(' · '), [kind, panelStateLabels[state], relative].filter(Boolean).join(' · ')],
      actionLabel: kodeT('打开{kind}「{name}」', { kind, name: title }) })
  }
  function panelAgentRowPropsEqual(prev, next) {
    if (prev === next) return true
    if (prev.title !== next.title || prev.kind !== next.kind || prev.rowId !== next.rowId) return false
    if (typeof prev.onOpenId === 'function' || typeof next.onOpenId === 'function') {
      if (prev.onOpenId !== next.onOpenId) return false
    } else if (prev.onOpen !== next.onOpen) {
      return false
    }
    const pr = prev.row, nr = next.row
    if (pr !== nr) {
      if (!pr || !nr) return false
      if (
        pr.id !== nr.id || pr.child !== nr.child || pr.status !== nr.status || pr.intent !== nr.intent
        || pr.model !== nr.model || pr.agent !== nr.agent || pr.agent_id !== nr.agent_id
        || pr.agent_type !== nr.agent_type || pr.updated_at !== nr.updated_at
        || pr.last_active_at !== nr.last_active_at || pr.adopted !== nr.adopted || pr.kind !== nr.kind
      ) return false
    }
    const prem = prev.remove, nrem = next.remove
    if (prem !== nrem) {
      if (!prem || !nrem) return false
      if (
        prem.label !== nrem.label || prem.hint !== nrem.hint
        || prem.busy !== nrem.busy || prem.failed !== nrem.failed
        || Boolean(prem.locked) !== Boolean(nrem.locked)
      ) return false
    }
    return true
  }
  const PanelAgentRowMemo = typeof React !== 'undefined' && typeof React?.memo === 'function'
    ? React.memo(PanelAgentRow, panelAgentRowPropsEqual)
    : PanelAgentRow
  function useSlotEntry(slots, seat, id) {
    const subscribe = useCallback(listener => slots.subscribe(seat, listener), [slots, seat])
    const getSnapshot = useCallback(() => slots.entries(seat).some(entry => entry.options.id === id), [slots, seat, id])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  function legacyHeader(Component) {
    return function LegacyHeaderControl({ slots, ...props }) {
      const hasPanel = useSlotEntry(slots, 'conversation.session.header.utilities', 'session-panel')
      return hasPanel ? null : h(Component, props)
    }
  }
  // `hint` names what the leading icon shows: a tooltip for pointers and hidden text for screen readers.
  function SessionPanelRow({ icon, label, hint, preview, detail, detailTitle = detail, detailInteractive = false, trailing, actionLabel, onClick, expanded, href, compact, remove }) {
    const splitToggle = Boolean(detailInteractive && onClick && !href)
    const labelContent = [
      h('span', { 'data-row-part': 'content', title: preview ? undefined : label }, label),
      hint && h('span', { className: 'kode-sr-only' }, `，${hint}`),
    ]
    const body = [
      h('span', { key: 'icon', 'data-row-part': 'icon', 'aria-hidden': true, title: preview ? undefined : hint }, icon),
      h('span', { key: 'label', 'data-row-part': 'lines' },
        ...(splitToggle
          ? [h('button', { type: 'button', className: 'kode-panel-split-toggle', 'aria-label': actionLabel, 'aria-expanded': expanded, onClick }, ...labelContent)]
          : labelContent),
        detail && h('span', { 'data-row-part': 'detail', title: preview ? undefined : detailTitle }, detail)),
    ]
    // Delete/Backspace on a removable link is the keyboard shortcut for its remove button.
    const onKeyDown = remove && (event => { if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); remove.onRemove(event) } })
    const anchor = href ? h('a', { 'data-row-part': 'body', className: 'kode-panel-link', href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': actionLabel, 'aria-keyshortcuts': remove ? 'Delete' : undefined, onKeyDown }, body) :
        splitToggle ? h('span', { 'data-row-part': 'body', className: 'kode-panel-split-body',
          onClick: event => { if (!event?.target?.closest?.('button,a')) onClick(event) } }, body) :
        onClick ? h('button', { type: 'button', 'data-row-part': 'body', 'aria-label': actionLabel, 'aria-expanded': expanded, onClick }, body) :
          h('span', { 'data-row-part': 'body' }, body)
    return h('div', { 'data-session-panel-row': '', 'data-kode-panel-row': '', 'data-kode-compact': compact ? '' : undefined, 'data-kode-removing': remove?.busy ? '' : undefined, 'data-kode-remove-failed': remove?.failed ? '' : undefined },
      preview ? h(Tooltip, { label: h('span', {style:{display:'grid',gap:3,whiteSpace:'normal',overflowWrap:'anywhere'}}, h('strong',null,preview[0]), ...preview.slice(1).map((line,i) => h('span',{key:i},line))), side: 'bottom', maxWidth: 360, delayMs: 350, portal: true }, anchor) : anchor,
      remove && h(Tooltip, { label: remove.hint, side: 'bottom', delayMs: 350, portal: true },
        h('button', { type: 'button', 'data-row-part': 'remove', className: remove.className ? `kode-panel-remove ${remove.className}` : 'kode-panel-remove', 'aria-label': remove.label, 'aria-disabled': remove.busy || undefined, 'aria-busy': remove.busy || undefined,
          onClick: event => { if (!remove.busy) remove.onRemove(event) } },
          h(remove.busy ? IconLoadingOutlineRegular : IconCloseOutlineRegular, { size: 14, 'aria-hidden': true, className: remove.busy ? 'kode-spin' : undefined }))),
      trailing && h('span', { 'data-row-part': 'trailing', 'data-split-chevron': splitToggle ? '' : undefined },
        splitToggle
          ? h('button', {
            type: 'button',
            className: 'kode-panel-split-chevron',
            'aria-expanded': expanded,
            'aria-label': actionLabel,
            onClick: event => { event?.stopPropagation?.(); onClick(event) },
          }, trailing)
          : trailing))
  }
  function SessionGitLocation({ git, worktree, expandable, expanded, onToggle, statusHint, statusTone, dotTone, chevron }) {
    if (!git?.root || !['primary', 'worktree'].includes(git.kind)) return null
    const branch = git.branch || worktree?.branch || (git.commit ? kodeT('游离 HEAD · {commit}', { commit: git.commit.slice(0, 8) }) : '游离 HEAD')
    const baseBranch = git.kind === 'worktree' && worktree?.base_branch && worktree.base_branch !== branch ? worktree.base_branch : null
    const branchDisplay = baseBranch ? `${branch} → ${baseBranch}` : branch
    const kind = git.kind === 'worktree' ? '独立 worktree' : '主工作区'
    const tooltipLabel = git.branch ? (baseBranch ? kodeT('当前分支：{branch}（基线：{base}）', { branch, base: baseBranch }) : kodeT('当前分支：{branch}', { branch: git.branch })) : git.commit || branchDisplay
    const symbol = dotTone
      ? h('span', { className: 'kode-branch-symbol', 'aria-hidden': true },
        h(IconBranchOutlineRegular, { size: 14 }),
        h('i', { 'data-branch-dot': dotTone }))
      : h(IconBranchOutlineRegular, { size: 14, 'aria-hidden': true })
    if (expandable && typeof onToggle === 'function') {
      const hintText = statusHint || kind
      return h('button', {
        type: 'button',
        className: 'kode-environment-git kode-environment-git-toggle',
        'aria-expanded': Boolean(expanded),
        'aria-label': `${branchDisplay}，${hintText}`,
        onClick: onToggle,
      },
      symbol,
      h('span', { className: 'kode-environment-ref' },
        h(Tooltip, { label: tooltipLabel, side: 'left', delayMs: 400, portal: true },
          h('code', null, branchDisplay)),
        h('span', { title: git.root, className: statusHint ? 'kode-environment-hint' : 'kode-environment-kind', 'data-tone': statusTone }, hintText)),
      chevron && h('span', { className: 'kode-environment-chevron', 'aria-hidden': true }, chevron))
    }
    return h('div', { className: 'kode-environment-git', role: 'group', 'aria-label': 'Git 工作位置' },
      symbol,
      h('div', { className: 'kode-environment-ref' },
        h(Tooltip, { label: tooltipLabel, side: 'left', delayMs: 400, portal: true },
          h('code', { tabIndex: 0 }, branchDisplay)),
        h('span', { title: git.root, className: 'kode-environment-kind' }, kind)))
  }
  const MAX_GIT_CACHE = 64
  const sessionGitCache = new Map(), sessionGitPresence = new Map()
  function getBoundedCache(cache, key) {
    if (!cache.has(key)) return undefined
    const value = cache.get(key)
    cache.delete(key)
    cache.set(key, value)
    return value
  }
  function setBoundedCache(cache, key, value, limit = MAX_GIT_CACHE) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > limit) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }
  function SessionProjectLocation({ native, ...props }) {
    const { sessionId, useProjection, useSessions } = props
    const current = useProjection('workingDirectory'), created = useSessions(snapshot => snapshot.byId[sessionId]?.cwd)
    const cwd = current ?? created
    const running = useSessions(snapshot => snapshot.byId[sessionId]?.running === true)
    const host = useSyncExternalStore(
      useCallback(listener => transport?.subscribe(listener) ?? (() => {}), []),
      useCallback(() => transport?.current ?? 'local', []))
    const ledger = typeof useWorktreeLedger === 'function' ? useWorktreeLedger(host, { active: false, loadOnce: true }) : null
    const key = JSON.stringify([host, sessionId, cwd]), [snapshot, setSnapshotState] = useState(() => sessionGitCache.has(key) ? { key, git: getBoundedCache(sessionGitCache, key) } : null)
    const [branchDisclosure, setBranchDisclosure] = useState({ key: '', open: false })
    const branchOpen = branchDisclosure.key === key ? branchDisclosure.open : false
    const setSnapshot = next => {
      setBoundedCache(sessionGitCache, next.key, next.git ?? null)
      if (cwd) setBoundedCache(sessionGitPresence, JSON.stringify([host, cwd]), Boolean(next.git?.root))
      runPanelTransition(() => { setSnapshotState(next) })
    }
    useEffect(() => {
      if (!sessionId) return
      const lifetime = new AbortController()
      let loading = false, lastCheckedAt = 0
      const refresh = async (force = false) => {
        if (document.visibilityState === 'hidden' || loading) return
        if (!force && lastCheckedAt > 0 && (Date.now() - lastCheckedAt) < 10_000) return
        loading = true
        try {
          const query = new URLSearchParams({ sessionId })
          const response = await fetchHost(`/api/kode/session-environment?${query}`, {
            credentials: 'same-origin', cache: 'no-store',
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(6000)]),
          }, host)
          const value = response.ok ? await response.json() : null
          if (!lifetime.signal.aborted) {
            lastCheckedAt = Date.now()
            setSnapshot({ key, git: value?.git })
          }
        } catch {
          if (!lifetime.signal.aborted) setSnapshot({ key, git: null })
        } finally { loading = false }
      }
      const onWake = () => { void refresh(false) }
      void refresh(true)
      window.addEventListener('focus', onWake)
      document.addEventListener('visibilitychange', onWake)
      return () => {
        lifetime.abort()
        window.removeEventListener('focus', onWake)
        document.removeEventListener('visibilitychange', onWake)
      }
    }, [key, host, sessionId, running])
    // Each session reads its own location. Until it answers, hold the row's height unless this
    // directory is already known to sit outside Git; a session never shows another session's branch.
    const settled = snapshot?.key === key || sessionGitCache.has(key)
    const git = snapshot?.key === key ? snapshot.git : (sessionGitCache.has(key) ? getBoundedCache(sessionGitCache, key) : null)
    const expectGit = !settled && sessionId && getBoundedCache(sessionGitPresence, JSON.stringify([host, cwd])) !== false
    const matched = typeof matchSessionWorktree === 'function' ? matchSessionWorktree(ledger, { sessionId, git, cwd }) : { repository: null, worktree: null }
    useEffect(() => {
      if (typeof maybeSyncSessionWorktreeMr === 'function') maybeSyncSessionWorktreeMr(host, sessionId, git, matched.worktree)
    }, [host, sessionId, git?.kind, git?.root, matched.worktree?.path])
    const branchSummary = (() => {
      if (!git?.root || !['primary', 'worktree'].includes(git.kind)) return null
      if (git.kind === 'primary') {
        const drifted = Boolean(matched.repository?.primary?.branch_drifted)
        const unsynced = matched.repository?.primary?.unsynced_merged_count ?? 0
        if (!drifted && unsynced <= 0) return { expandable: false, statusHint: null, statusTone: null, dotTone: null }
        const expected = matched.repository?.expected_branch || matched.repository?.default_branch || '默认分支'
        const statusHint = drifted ? kodeT('主目录偏离 {branch}', { branch: expected }) : kodeT('{n} 个已合入待同步', { n: unsynced })
        return { expandable: true, statusHint, statusTone: 'warning', dotTone: 'warning' }
      }
      const effectiveWt = matched.worktree ?? {
        path: git.root,
        branch: git.branch,
        is_ephemeral_tmp: typeof isEphemeralTmpPath === 'function' && isEphemeralTmpPath(git.root),
      }
      const badges = typeof describeWorktreeBadges === 'function' ? describeWorktreeBadges(effectiveWt, { panel: true }) : []
      const rank = { danger: 0, warning: 1, info: 2, active: 2, success: 3, neutral: 4 }
      const primaryBadge = [...badges].sort((a, b) => (rank[a.tone] ?? 5) - (rank[b.tone] ?? 5))[0]
      const dotTone = running ? 'running' : (primaryBadge?.tone ?? 'info')
      return {
        expandable: true,
        statusHint: primaryBadge?.label ?? null,
        statusTone: primaryBadge?.tone ?? null,
        dotTone,
      }
    })()
    return h('div', { className: 'kode-environment-project', 'data-git': git ? git.kind : undefined },
      git && h(SessionGitLocation, {
        git,
        worktree: matched.worktree,
        expandable: branchSummary?.expandable,
        expanded: branchOpen,
        onToggle: branchSummary?.expandable ? () => setBranchDisclosure({ key, open: !branchOpen }) : undefined,
        statusHint: branchSummary?.statusHint,
        statusTone: branchSummary?.statusTone,
        dotTone: branchSummary?.dotTone,
        chevron: branchSummary?.expandable ? h(IconChevronDownOutlineRegular, { size: 14 }) : null,
      }),
      git && typeof SessionWorktreeStatus === 'function' && h(SessionWorktreeStatus, {
        git, worktree: matched.worktree, repository: matched.repository, host, sessionId, expanded: branchOpen,
      }),
      expectGit && h('div', { className: 'kode-environment-git kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: '正在读取 Git 工作位置' }),
        h(IconBranchOutlineRegular, { size: 14, 'aria-hidden': true }),
        h('div', { className: 'kode-environment-ref', 'aria-hidden': true }, h('code', null, h(SkeletonBar, { width: '7em' })))),
      h(native, props))
  }
  function PanelList({ rows, renderFactorySlot, renderRow, visibleLimit = 3 }) {
    const step = 5, maxSteppedExtra = step * 2, limit = Math.max(0, visibleLimit), maxExtra = Math.max(0, rows.length - limit)
    // Store expansion offset above visibleLimit so async visibleLimit drops still fold unexpanded rows, and clamp on shrink.
    const [extraCount, setExtraCount] = useState(0)
    const barRef = typeof useRef === 'function' ? useRef(null) : { current: null }
    const extra = Math.min(extraCount, maxExtra)
    const runEffect = typeof useEffect === 'function' ? useEffect : null
    if (runEffect) runEffect(() => {
      if (extraCount > maxExtra) setExtraCount(maxExtra)
    }, [extraCount, maxExtra])
    const visibleCount = Math.min(rows.length, limit + extra)
    const foldable = rows.length > limit, remaining = rows.length - visibleCount
    const expanded = foldable && remaining <= 0
    const expandAllNext = extra >= maxSteppedExtra
    const collapseLabel = kodeT('收起')
    const label = expanded
      ? collapseLabel
      : expandAllNext
        ? kodeT('展开全部剩余 {n} 项', { n: remaining })
        : kodeT('显示另外 {n} 项', { n: Math.min(step, remaining) })
    const foldSlot = foldable && renderFactorySlot('conversation.session.panel.fold', {
      expanded,
      label,
      name: label,
      onToggle: () => setExtraCount(prior => {
        const current = Math.min(prior, maxExtra)
        if (current >= maxExtra) return 0
        return current >= maxSteppedExtra ? maxExtra : Math.min(maxExtra, current + step)
      }),
    })
    const canCollapseEarly = foldable && !expanded && extra > 0
    const onCollapse = () => {
      setExtraCount(0)
      const foldBtn = barRef.current?.querySelector?.('[data-session-panel-row="fold"] button[data-row-part="body"], [data-session-panel-row="fold"] button, button[data-row-part="body"]')
      foldBtn?.focus?.()
    }
    return h(React.Fragment, null,
      rows.slice(0, visibleCount).map(renderRow),
      foldable && h('div', { ref: barRef, className: 'kode-panel-fold-bar', 'data-kode-panel-fold-bar': '' },
        foldSlot,
        canCollapseEarly && h('button', {
          type: 'button',
          className: 'kode-panel-fold-collapse',
          'aria-label': collapseLabel,
          onClick: onCollapse,
        }, collapseLabel)))
  }
  /** Shared header-filter store so TapdSection (body) and TapdFilterAction (header) stay in sync without duplicating fetches. */
  const panelHeaderFilterState = new Map()
  const panelHeaderFilterListeners = new Set()
  function publishPanelHeaderFilter(key, value) {
    const prev = panelHeaderFilterState.get(key)
    if (!value) {
      if (!panelHeaderFilterState.has(key)) return
      panelHeaderFilterState.delete(key)
    } else {
      if (prev && prev.sig === value.sig) return
      panelHeaderFilterState.set(key, value)
    }
    for (const listener of panelHeaderFilterListeners) listener()
  }
  function usePanelHeaderFilterSnapshot(key) {
    const subscribe = typeof useCallback === 'function'
      ? useCallback(listener => {
        panelHeaderFilterListeners.add(listener)
        return () => { panelHeaderFilterListeners.delete(listener) }
      }, [])
      : listener => {
        panelHeaderFilterListeners.add(listener)
        return () => { panelHeaderFilterListeners.delete(listener) }
      }
    const getSnapshot = typeof useCallback === 'function'
      ? useCallback(() => panelHeaderFilterState.get(key) ?? null, [key])
      : () => panelHeaderFilterState.get(key) ?? null
    if (typeof useSyncExternalStore === 'function') return useSyncExternalStore(subscribe, getSnapshot)
    return getSnapshot()
  }
  /** Plan C header filter control: compact non-zero micro-dots + lightweight semantic dropdown + optional trailing icon. */
  function PanelHeaderFilter({
    filterAttr,
    filterLabel,
    filters,
    filter,
    onSelectFilter,
    trailing = null,
  }) {
    const [open, setOpen] = typeof useState === 'function' ? useState(false) : [false, () => {}]
    const activeItem = filters.find(item => item.id === filter) ?? filters[0]
    const activeKey = activeItem?.id || 'all'
    const activeTone = activeItem?.tone || 'is-slate'
    const activeText = activeItem ? `${kodeT(activeItem.label)} ${activeItem.count}` : ''
    const microDots = filters.filter(item => {
      if (!item.id) return false
      if (filter && item.id === filter) return false
      return typeof item.count === 'number' && item.count > 0
    })
    const stopHeaderDrag = event => { event.preventDefault(); event.stopPropagation() }
    const menuItems = filters.map(item => ({
      id: item.id || 'all',
      icon: h('span', { className: `kode-board-menu-dot ${item.tone || 'is-slate'}`, 'aria-hidden': true }),
      label: h('span', { className: 'kode-board-menu-row' },
        h('span', { className: 'kode-board-menu-label' }, kodeT(item.label)),
        h('span', { className: 'kode-board-menu-count' }, String(item.count))),
    }))
    const handleSelect = selectedId => {
      const picked = filters.find(item => (item.id || 'all') === selectedId)
      const next = picked ? (picked.resetOnActive && filter === picked.id ? '' : picked.id) : ''
      setOpen(false)
      onSelectFilter(next)
    }
    const trigger = h('button', {
      type: 'button',
      className: `kode-board-filter-trigger ${activeTone}`,
      'aria-label': kodeT('{label}（当前：{value}）', { label: filterLabel, value: activeText }),
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'data-state': open ? 'open' : 'closed',
      draggable: false,
      onDragStart: stopHeaderDrag,
      ...(filterAttr ? { [filterAttr]: activeItem?.attrValue ?? activeKey } : null),
      onClick: event => { event?.stopPropagation?.(); setOpen(value => !value) },
    },
    filter && h('span', { className: `kode-board-trigger-dot ${activeTone}`, 'aria-hidden': true }),
    h('span', { className: 'kode-board-trigger-text' }, activeText),
    h('span', { className: 'kode-board-trigger-caret', 'aria-hidden': true }, '▾'))
    return h('div', { className: 'kode-board-head-controls', 'data-kode-board-head': '' },
      microDots.length > 0 && h('span', { className: 'kode-board-dots', 'aria-hidden': true },
        microDots.map(item => h('span', {
          key: item.id,
          className: `kode-board-dot-chip ${item.tone || 'is-slate'}`,
          title: `${kodeT(item.label)} ${item.count}`,
        },
        h('i', { className: 'kode-board-dot-mark' }),
        h('span', { className: 'kode-board-dot-num' }, String(item.count))))),
      h(Menu, {
        open,
        onClose: () => setOpen(false),
        portal: true,
        side: 'bottom',
        align: 'end',
        compact: true,
        selection: 'check',
        selectedId: activeKey,
        listClassName: 'kode-board-filter-menu',
        anchor: trigger,
        items: menuItems,
        onSelect: handleSelect,
      }),
      trailing)
  }
  /** Shared flat PanelList board reused by 伙伴看板 and TAPD in the session panel (header filter lives in PanelHeaderFilter). */
  function PanelFilterBoard({
    busy,
    filterAttr,
    dataFilter,
    loading,
    rows,
    listKey,
    visibleLimit = 3,
    renderFactorySlot,
    renderRow,
    emptyText,
  }) {
    return h('div', {
      className: 'kode-session-bot-board',
      'aria-busy': busy || undefined,
      ...(filterAttr && dataFilter !== undefined ? { [filterAttr]: dataFilter } : null),
    },
    loading
      ? loading
      : rows.length > 0
        ? h('div', { className: 'kode-session-bot-list' },
            h(PanelList, { key: listKey, rows, renderFactorySlot, visibleLimit, renderRow }))
        : h('p', { className: 'kode-secondary kode-session-bot-empty' }, emptyText))
  }
  const PANEL_FILTER_STORAGE_KEYS = {
    botBoard: 'kode.panel.filter.botBoard',
    tapd: 'kode.panel.filter.tapd',
  }
  const PANEL_FILTER_ALLOWED = {
    botBoard: new Set(['', 'needs_user', 'in_progress', 'waiting']),
    tapd: new Set(['', 'task', 'bug', 'story', 'other']),
  }
  function resolvePanelFilterStorage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage
    } catch {}
    try {
      if (typeof window !== 'undefined' && window?.localStorage) return window.localStorage
    } catch {}
    return null
  }
  function createPanelFilterStore(storageKey, allowed, defaultValue = '') {
    const normalize = value => (typeof value === 'string' && allowed.has(value)) ? value : defaultValue
    const readFromStorage = () => {
      try {
        const storage = resolvePanelFilterStorage()
        if (!storage || typeof storage.getItem !== 'function') return { ok: false, value: defaultValue }
        return { ok: true, value: normalize(storage.getItem(storageKey)) }
      } catch {
        return { ok: false, value: defaultValue }
      }
    }
    const read = () => readFromStorage().value
    let lastWriteFailed = false
    const write = value => {
      try {
        const storage = resolvePanelFilterStorage()
        if (storage && typeof storage.setItem === 'function') {
          storage.setItem(storageKey, value)
          lastWriteFailed = false
          return
        }
      } catch {}
      lastWriteFailed = true
    }
    let current = read()
    const listeners = new Set()
    const notify = () => { for (const listener of listeners) listener() }
    const syncFromStorage = () => {
      if (lastWriteFailed) return
      const result = readFromStorage()
      if (!result.ok || result.value === current) return
      current = result.value
      notify()
    }
    const onStorage = event => {
      if (!event) return
      if (event.key !== null && event.key !== undefined && event.key !== storageKey) return
      const next = event.key === null
        ? defaultValue
        : (event.key === storageKey && 'newValue' in event ? normalize(event.newValue) : read())
      lastWriteFailed = false
      if (next === current) return
      current = next
      notify()
    }
    let listening = false
    const startListening = () => {
      if (listening) return
      try {
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('storage', onStorage)
          listening = true
        }
      } catch {}
    }
    const stopListening = () => {
      if (!listening) return
      listening = false
      try {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('storage', onStorage)
        }
      } catch {}
    }
    return {
      key: storageKey,
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener)
        if (listeners.size === 1) {
          startListening()
          syncFromStorage()
        }
        return () => {
          listeners.delete(listener)
          if (!listeners.size) stopListening()
        }
      },
      set(next) {
        const value = normalize(next)
        const changed = value !== current
        current = value
        write(value)
        if (changed) notify()
      },
    }
  }
  const botBoardFilterStore = createPanelFilterStore(PANEL_FILTER_STORAGE_KEYS.botBoard, PANEL_FILTER_ALLOWED.botBoard, '')
  const tapdFilterStore = createPanelFilterStore(PANEL_FILTER_STORAGE_KEYS.tapd, PANEL_FILTER_ALLOWED.tapd, '')
  function usePanelFilter(store) {
    const setFilter = typeof useCallback === 'function'
      ? useCallback(next => store.set(next), [store])
      : next => store.set(next)
    if (typeof useSyncExternalStore === 'function') {
      return [useSyncExternalStore(store.subscribe, store.getSnapshot), setFilter]
    }
    if (typeof useState === 'function') {
      const [value, setValue] = useState(() => store.getSnapshot())
      if (typeof useEffect === 'function') {
        useEffect(() => store.subscribe(() => setValue(store.getSnapshot())), [store])
      }
      return [value, next => { store.set(next); setValue(store.getSnapshot()) }]
    }
    return [store.getSnapshot(), setFilter]
  }
  function DisclosurePanelRows({ rows, renderFactorySlot, rowProps, content }) {
    const [selected, setSelected] = useState(null)
    return h(PanelList, { rows, renderFactorySlot, renderRow: row => {
      const expanded = selected === row.id
      return h(React.Fragment, { key: row.id },
        h(SessionPanelRow, { ...rowProps(row), compact: true, expanded, onClick: () => setSelected(expanded ? null : row.id) }),
        expanded && h('div', { className: 'kode-panel-detail' }, content(row)))
    } })
  }
  const cardKey = sessionId => `${transport?.current ?? 'local'}:${sessionId}`
  function NativeSubagentRows({ sessionId, useProjection, renderFactorySlot }) {
    const state = useProjection('kodeNativeSubagents')
    if (!Object.keys(state ?? {}).length) return null
    const rank = { awaiting: 0, failed: 1, running: 2, completed: 3 }
    const rows = Object.values(state).reverse().sort((a, b) => (rank[a.status] ?? 4) - (rank[b.status] ?? 4))
    return h(DisclosurePanelRows, { key: cardKey(sessionId), rows, renderFactorySlot,
      rowProps: child => ({ label: childTitle(child), hint: childStatusLabel(child), detail: child.model, icon: childStateDot(child),
        trailing: h(IconChevronDownOutlineRegular, { size: 14, 'aria-hidden': true }) }),
      content: child => h(React.Fragment, null,
        h('p', { className: 'kode-panel-meta' }, [childStatusLabel(child), child.model].filter(Boolean).join(' · ')),
        h(PanelMarkdown, { text: child.task }),
        child.output?.trim() ? h(PanelMarkdown, { text: child.output }) : h('p', null, '暂无输出记录。')),
    })
  }
  function relayKind(row, rows) {
    if (row.direction !== 'sent') return row.reply ? 'reply' : answeredBy(rows, row.id, row.nodeId, row.sessionId) ? 'responded' : 'incoming'
    if (row.reply) return 'replied'
    if (row.answered === true) return 'answered'
    return rows.some(other => other.direction === 'received' && other.replyTo === row.id && other.nodeId === row.nodeId && other.sessionId === row.sessionId) ? 'answered' : 'waiting'
  }
  // Untitled history gets a generic label so a collapsed card never leaks message content.
  function relayTitle(row) {
    return row.title?.trim() || (row.reply || row.replyTo ? '会话回复' : '会话消息')
  }
  // The collapsed row places only the peer's name after the title; the plane/open-mail glyph, tooltip and
  // accessible name retain the direction. This session is the implied other side; expanded detail spells out both ends.
  function relayPeer(row, nameOf) {
    return { direction: row.direction === 'sent' ? '发往' : '来自', name: row.sessionId ? nameOf(row.nodeId, row.sessionId) : '对端会话' }
  }
  function CommunicationRows({ sessionId, sessions, messages, renderFactorySlot, dismissOverlay }) {
    const nameOf = useNames(sessions)
    const directorySnap = namesStore.getSnapshot()
    const workspaceSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
    const [notice, setNotice] = typeof useState === 'function' ? useState(null) : [null, () => {}]
    const jumpState = typeof useRef === 'function' ? useRef({ token: 0, noticeSeq: 0 }) : { current: { token: 0, noticeSeq: 0 } }
    if (typeof useEffect === 'function') {
      useEffect(() => {
        setNotice(null)
      }, [sessionId])
    }
    const useCleanupEffect = typeof useLayoutEffect === 'function'
      ? useLayoutEffect
      : (typeof React === 'object' && typeof React?.useLayoutEffect === 'function'
        ? React.useLayoutEffect
        : (typeof useEffect === 'function' ? useEffect : null))
    if (useCleanupEffect) {
      useCleanupEffect(() => () => {
        jumpState.current.token = (jumpState.current.token ?? 0) + 1
      }, [sessionId])
    }
    const showUnavailableNotice = targetSessionId => {
      const nextId = (jumpState.current.noticeSeq ?? 0) + 1
      jumpState.current.noticeSeq = nextId
      setNotice({ id: nextId, sessionId: targetSessionId, text: kodeT('暂未在当前会话中找到该通信消息') })
    }
    const handleJump = row => {
      const token = (jumpState.current.token ?? 0) + 1
      jumpState.current.token = token
      const isCurrent = () => jumpState.current.token === token
      void jumpToRelayMessage({
        row,
        sessionId,
        sessions,
        isCurrent,
        onLocated: () => { if (isCurrent()) dismissOverlay?.() },
        onUnavailable: () => { if (isCurrent()) showUnavailableNotice(sessionId) },
      })
    }
    const rowProps = row => {
      const key = relayKind(row, messages), kind = relayKinds[key], peer = relayPeer(row, nameOf), title = relayTitle(row)
      const { badge, label: delivery } = relayBadge(row, key), state = [kind.label, delivery].filter(Boolean).join('，')
      const peerAvatar = row.sessionId && typeof nameOf?.avatar === 'function' ? nameOf.avatar(row.nodeId, row.sessionId) : null
      const avatarNode = peerAvatar && typeof renderRelayPeerAvatar === 'function' ? renderRelayPeerAvatar(peerAvatar, 16) : null
      const rowScope = typeof resolvePeerHostScope === 'function'
        ? resolvePeerHostScope(row.nodeId, { directory: directorySnap, workspaceDirectory: workspaceSnap })
        : { isCurrentHost: !row.nodeId || row.nodeId === directorySnap?.nodeId }
      const canJump = Boolean(row.sessionId && !String(row.sessionId).startsWith('kode:notice:') && rowScope.isCurrentHost)
      const jumpLabel = canJump ? kodeT('跳转对端会话：{name}', { name: peer.name }) : undefined
      const peerIdentity = [
        ...(avatarNode ? [avatarNode] : []),
        h('span', { key: 'name', className: 'kode-relay-peer-name' }, peer.name),
      ]
      return { icon: relayIcon(key, badge),
        label: title, hint: state,
        preview: [title, peer.direction + ' ' + peer.name + ' · ' + state],
        detailInteractive: canJump,
        // B: a quiet From / To label states the direction beside the peer; the avatar + name link directly to local peers.
        detail: h('span', { className: 'kode-relay-peer' },
          h('span', { className: 'kode-relay-dir', 'aria-hidden': true }, row.direction === 'sent' ? 'To' : 'From'),
          ...(canJump
            ? [h('button', {
              type: 'button',
              className: 'kode-relay-peer-link',
              title: jumpLabel,
              'aria-label': jumpLabel,
              onClick: event => {
                event?.stopPropagation?.()
                dismissOverlay?.()
                void openPeerSession(row.sessionId)
              },
            }, ...peerIdentity)]
            : peerIdentity)),
        detailTitle: `${peer.direction} ${peer.name}`, actionLabel: `${title}，${state}，${peer.direction} ${peer.name}`,
        trailing: h(RelayLocateIcon, { size: 14 }) }
    }
    const activeNotice = notice && (!('sessionId' in notice) || Object.is(notice.sessionId, sessionId)) ? notice : null
    return h(React.Fragment, null,
      h(PanelList, { key: cardKey(sessionId), rows: messages.toReversed(), renderFactorySlot,
        renderRow: row => h(SessionPanelRow, { key: row.id, ...rowProps(row), compact: true, onClick: () => handleJump(row) }) }),
      activeNotice && (typeof Toast !== 'undefined'
        ? h(Toast, {
          key: activeNotice.id,
          text: activeNotice.text,
          icon: typeof IconInfoOutlineRegular !== 'undefined' ? h(IconInfoOutlineRegular) : undefined,
          holdMs: 3000,
          onDone: () => setNotice(current => current?.id === activeNotice.id ? null : current),
        })
        : h('p', { className: 'kode-panel-meta kode-relay-jump-notice', role: 'status', 'aria-live': 'polite' }, activeNotice.text)))
  }
  function RelayLocateIcon({ size = 14 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, 'data-relay-jump-icon': '' },
      h('circle', { cx: 8, cy: 8, r: 4 }),
      h('path', { d: 'M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2' }))
  }
  const relayHighlightTimers = new WeakMap()
  function escapeCssAttr(value) {
    const str = String(value ?? '')
    return typeof globalThis.CSS?.escape === 'function' ? globalThis.CSS.escape(str) : str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  }
  function findRelayTargetElement(row, sessionId, doc = globalThis.document) {
    if (!doc || typeof doc.querySelector !== 'function') return null
    const id = typeof row?.id === 'string' ? row.id.trim() : ''
    const callId = typeof row?.callId === 'string' ? row.callId.trim() : ''
    if (!id && !callId) return null
    let scope = doc
    if (sessionId) {
      const scoped = doc.querySelector(`[data-conversation-session="${escapeCssAttr(sessionId)}"]`)
      if (scoped) scope = scoped
      else if (doc.querySelector('[data-conversation-session]')) return null
    }
    const lastMatch = selector => {
      if (typeof scope.querySelectorAll === 'function') {
        const list = scope.querySelectorAll(selector)
        if (list?.length) return list[list.length - 1]
      }
      return scope.querySelector?.(selector) ?? null
    }
    if (id) {
      const escaped = escapeCssAttr(id)
      const exact = lastMatch(`[data-kode-relay-id="${escaped}"]`)
      if (exact) return exact
      const listMatch = lastMatch(`[data-kode-relay-ids~="${escaped}"]`)
      if (listMatch) return listMatch
    }
    if (callId) {
      const byCall = lastMatch(`[data-chat-call-id="${escapeCssAttr(callId)}"]`)
      if (byCall) return byCall
    }
    return null
  }
  function revealRelayAncestors(target, scope) {
    const hidden = []
    let node = target
    while (node && node !== scope) {
      if (node.hasAttribute?.('hidden')) hidden.push(node)
      node = node.parentElement
    }
    if (!hidden.length) return false
    for (let i = hidden.length - 1; i >= 0; i--) {
      try {
        const event = typeof globalThis.Event === 'function' ? new globalThis.Event('beforematch') : { type: 'beforematch' }
        hidden[i].dispatchEvent?.(event)
      } catch {}
    }
    return true
  }
  function flashRelayTarget(target) {
    if (!target || typeof target.setAttribute !== 'function') return
    const prev = relayHighlightTimers.get(target)
    if (prev !== undefined) clearTimeout(prev)
    target.removeAttribute?.('data-kode-relay-highlight')
    // Force reflow so jumping to the same relay repeatedly replays the highlight animation.
    void target.offsetWidth
    target.setAttribute('data-kode-relay-highlight', '')
    const timer = setTimeout(() => {
      if (relayHighlightTimers.get(target) === timer) relayHighlightTimers.delete(target)
      target.removeAttribute?.('data-kode-relay-highlight')
    }, 1800)
    timer?.unref?.()
    relayHighlightTimers.set(target, timer)
  }
  function waitRelayFrame() {
    return new Promise(resolve => {
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(() => resolve())
      else queueMicrotask(resolve)
    })
  }
  async function jumpToRelayMessage({ row, sessionId, sessions, doc = globalThis.document, isCurrent = () => true, onLocated, onUnavailable } = {}) {
    if (!isCurrent()) return false
    if (!row || (!row.id && !row.callId) || !doc) {
      if (isCurrent()) onUnavailable?.()
      return false
    }
    let target = findRelayTargetElement(row, sessionId, doc)
    const session = sessions?.binding?.(sessionId)?.session
    if (!target && session) {
      const snap = session.getSnapshot?.()
      const canLoad = snap ? (snap.openState == null || snap.openState === 'open') && Boolean(snap.hasMore) : true
      if (canLoad) {
        if (Number.isSafeInteger(row.eventSeq) && typeof session.loadThrough === 'function') {
          if (snap?.baseSeq === undefined || snap.baseSeq > row.eventSeq) {
            try { await session.loadThrough(row.eventSeq) } catch {}
          }
          if (!isCurrent()) return false
          await waitRelayFrame()
          await waitRelayFrame()
          if (!isCurrent()) return false
          target = findRelayTargetElement(row, sessionId, doc)
        }
        if (!target && typeof session.loadOlder === 'function') {
          const MAX_OLDER_PAGES = 6
          for (let page = 0; page < MAX_OLDER_PAGES && !target && isCurrent(); page++) {
            const currentSnap = session.getSnapshot?.()
            if (currentSnap && !currentSnap.hasMore) break
            const beforeSeq = currentSnap?.baseSeq
            try { await session.loadOlder() } catch { break }
            if (!isCurrent()) return false
            await waitRelayFrame()
            if (!isCurrent()) return false
            target = findRelayTargetElement(row, sessionId, doc)
            const afterSnap = session.getSnapshot?.()
            if (beforeSeq !== undefined && afterSnap?.baseSeq !== undefined && afterSnap.baseSeq >= beforeSeq) break
          }
        }
      }
    }
    if (!isCurrent()) return false
    if (!target) {
      if (isCurrent()) onUnavailable?.()
      return false
    }
    const scope = sessionId ? doc.querySelector?.(`[data-conversation-session="${escapeCssAttr(sessionId)}"]`) ?? doc : doc
    if (revealRelayAncestors(target, scope)) {
      for (let frame = 0; frame < 12 && isCurrent(); frame++) {
        await waitRelayFrame()
        if (target.isConnected === false) target = findRelayTargetElement(row, sessionId, doc)
        if (!target || !target.closest?.('[hidden]')) break
      }
      if (!isCurrent()) return false
      if (!target) {
        if (isCurrent()) onUnavailable?.()
        return false
      }
      await waitRelayFrame()
    }
    if (!isCurrent()) return false
    onLocated?.(target)
    const reducedMotion = typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)')?.matches === true
    target.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
    flashRelayTarget(target)
    return true
  }
  function KodeCommunication(props) {
    const messages = props.useProjection('kodeSessionPanel', state => state?.relays)
    return messages?.length ? h(CommunicationRows, { ...props, messages }) : null
  }
  // Remove hides a link in this session only; the backend records it and refreshes the projection. Until that
  // refresh lands the row stays hidden locally, keyed by Host and session so a switch never hides another card's row.
  function useRowDismissal({ sessionId, host, path, noun, className, errorClassName }) {
    const key = host + '\0' + sessionId
    const [state, setState] = useState({ key, hidden: [], pending: null, error: null })
    const current = state.key === key ? state : { key, hidden: [], pending: null, error: null }
    const findNeighbourRow = (start, step) => {
      let node = start?.[step]
      while (node && !node.matches?.('[data-kode-panel-row],[data-session-panel-row]')) node = node[step]
      return node ?? null
    }
    const remove = async (url, event) => {
      if (current.pending) return
      if (transport?.getSnapshot?.().switching) {
        setState({ ...current, pending: null, error: { url, text: '正在切换主机，请稍候。' } })
        return
      }
      const row = event?.currentTarget?.closest?.('[data-kode-panel-row],[data-session-panel-row]')
      const neighbour = findNeighbourRow(row, 'nextElementSibling') ?? findNeighbourRow(row, 'previousElementSibling')
      setState({ ...current, pending: url, error: null })
      let error = null
      try {
        const response = await fetchHost(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, url }) }, host)
        if (!response.ok) {
          let body = null
          try { body = await response.json() } catch {}
          error = (typeof body?.error === 'string' && body.error.trim()) || (response.status === 403 ? '需要主机所有者权限才能移除。' : kodeT('移除{noun}失败，请重试。', { noun }))
        }
      } catch { error = '无法连接主机，请重试。' }
      // A Host switch during the request leaves the answer to the panel that asked.
      if ((transport?.current ?? 'local') !== host) {
        setState(prior => prior.key === key && prior.pending === url ? { ...prior, pending: null } : prior)
        return
      }
      setState(prior => {
        const base = prior.key === key ? prior : current
        return error ? { ...base, pending: null, error: { url, text: error } } : { ...base, pending: null, error: null, hidden: [...base.hidden, url] }
      })
      // Keep keyboard focus in the list: the row that took the removed row's place, else the one before it.
      if (!error && neighbour) globalThis.requestAnimationFrame?.(() => neighbour.querySelector?.('[data-row-part=body]')?.focus())
    }
    const props = (url, name) => ({
      label: kodeT('从此会话移除 {name}', { name }), hint: kodeT('仅从此会话移除，不会修改{noun}本身', { noun }),
      className,
      busy: current.pending === url, failed: current.error?.url === url, onRemove: event => void remove(url, event),
    })
    const error = url => current.error?.url === url ? h('p', { key: 'error', className: errorClassName ? `kode-error kode-panel-row-error ${errorClassName}` : 'kode-error kode-panel-row-error', role: 'alert' }, current.error.text) : null
    return { hidden: new Set(current.hidden), props, error }
  }
  function SessionReviewLinks({ sessionId, useProjection, renderFactorySlot, nativeChanges }) {
    const reviews = useProjection('kodeSessionPanel', state => state?.reviews)
    const tracked = new Set((nativeChanges ?? []).map(entry => entry.url?.split(/[?#]/)[0].replace(/\/$/, '')))
    const host = transport?.current ?? 'local'
    const dismissal = useRowDismissal({ sessionId, host, path: '/api/kode/review-dismiss', noun: '代码评审' })
    const rows = reviews?.filter(row => /^https?:\/\//i.test(row.url) && !tracked.has(row.url) && !dismissal.hidden.has(row.url)).toReversed()
    const [provider,setProvider] = useState({host,states:{}})
    const urls = (rows ?? []).map(row => row.url).filter(url => /^https:\/\/github\.com\/|^https?:\/\/git\.woa\.com\//.test(url)).join('\n')
    useEffect(() => {
      if (!urls) return
      let active=true, busy=false
      const stop=new AbortController()
      async function refresh() {
        if (busy || document.visibilityState === 'hidden') return
        busy=true
        try {
          const links=urls.split('\n')
          for(let i=0;i<links.length && active;i+=20) {
            const params=new URLSearchParams(links.slice(i,i+20).map(u=>['url',u]))
            const response=await fetchHost('/api/kode/review-status?'+params,{credentials:'same-origin',signal:stop.signal},host)
            if (!response.ok) continue
            const states=await response.json()
            if(active) runPanelTransition(() => setProvider(prior=>({host,states:{...(prior.host===host?prior.states:{}),...states}})))
          }
        } catch {} finally { busy=false }
      }
      void refresh()
      const timer=setInterval(refresh,60000)
      window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh)
      return ()=>{active=false;stop.abort();clearInterval(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh)}
    },[host,urls])
    const resolved = rows?.map(row => provider.host===host && provider.states[row.url] ? {...row,status:provider.states[row.url]} : row)
    const finished = row => row.status === 'merged' || row.status === 'closed'
    const labels = {open:'打开',closed:'已关闭',merged:'已合入',draft:'草稿'}
    const ordered = resolved && [...resolved.filter(row => !finished(row)), ...resolved.filter(finished)]
    const latestReview = resolved?.[0]
    const latestProviderReady = Boolean(latestReview && (!/^https:\/\/github\.com\/|^https?:\/\/git\.woa\.com\//.test(latestReview.url) || (provider.host === host && latestReview.url in provider.states)))
    useEffect(() => {
      if (latestProviderReady && typeof recordSessionLatestReview === 'function') recordSessionLatestReview(host, sessionId, latestReview)
    }, [host, sessionId, latestProviderReady, latestReview?.url, latestReview?.status, latestReview?.number])
    return rows?.length ? h(PanelList, { key: cardKey(sessionId), rows:ordered, visibleLimit:Math.min(3,resolved.filter(row => !finished(row)).length), renderFactorySlot,
      renderRow: row => h(React.Fragment, { key: row.url }, h(SessionPanelRow, { href: row.url, compact: true, icon: h('span',{className:'kode-review-symbol'},h(IconBranchOutlineRegular, { size: 16 }),
          row.status && h('i',{'data-review-status':row.status})),
        preview: [`${row.repo} · ${row.kind} #${row.number}`, labels[row.status] ?? '状态未知', row.url],
        label: `${row.kind} #${row.number}`, detail: row.repo, actionLabel: kodeT('打开 {repo} 的 {kind} #{number}，{status}', { repo: row.repo, kind: row.kind, number: row.number, status: labels[row.status] ?? '状态未知' }),
        // L1: the whole row opens the link, so no trailing arrow; × (hover/focus, always on touch) is its only action.
        remove: dismissal.props(row.url, kodeT('{repo} 的 {kind} #{number}', { repo: row.repo, kind: row.kind, number: row.number })) }), dismissal.error(row.url)),
    }) : null
  }
  function ForgeReviewLinks({ usePanel, ...props }) {
    const nativeChanges = usePanel(state => state.state?.changeRequests)
    return h(SessionReviewLinks, { ...props, nativeChanges })
  }
  function FallbackPanelSection({ slots, nativeId, component, ...props }) {
    return useSlotEntry(slots, CARD_SECTIONS, nativeId) ? null : h(component, props)
  }
  const TAPD_METADATA_INTERVAL = 120000
  const TAPD_STATUS_DEBOUNCE_MS = 400
  const tapdText = value => typeof value === 'string' && value.trim() ? value.trim() : undefined
  function tapdLink(value) {
    try {
      const url = new URL(tapdText(value) ?? '')
      return url.protocol === 'https:' && ['tapd.woa.com', 'tapd.cn', 'www.tapd.cn'].includes(url.hostname)
        && !url.username && !url.password ? url.href : undefined
    } catch { return undefined }
  }
  function TapdBugIcon({ size }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M9 4 7 2m8 2 2-2M8 9V8a4 4 0 0 1 8 0v1M7 11 4 9m3 6H3m5 3-3 3m12-10 3-2m-3 6h4m-5 3 3 3' }),
      h('rect', { x: 7, y: 9, width: 10, height: 12, rx: 5 }),
      h('path', { d: 'M12 12v6' }))
  }
  const TapdStoryIcon = (typeof require === 'function' && require('@deepseek-ai/dsh-client-ui-primitives')?.IconListPenOutlineRegular) || IconEditOutlineRegular
  const TAPD_BOARD_DIMENSIONS = [
    { key: 'task', label: '任务', tone: 'is-blue' },
    { key: 'bug', label: '缺陷', tone: 'is-rose' },
    { key: 'story', label: '需求', tone: 'is-green' },
    { key: 'other', label: '其他', tone: 'is-violet', optional: true },
  ]
  const TAPD_TYPE_DEFS = {
    bug: { key: 'bug', name: '缺陷', icon: TapdBugIcon },
    task: { key: 'task', name: '任务', icon: IconChecklistOutlineRegular },
    story: { key: 'story', name: '需求', icon: TapdStoryIcon },
    other: { key: 'other', name: '其他', icon: IconLinkOutlineRegular },
  }
  function tapdTicketType(path, explicitType) {
    const rawType = tapdText(explicitType)?.toLowerCase()
    if (rawType) {
      if (/^(?:bugs?|bugtrace|defect)$/.test(rawType)) return TAPD_TYPE_DEFS.bug
      if (/^tasks?$/.test(rawType)) return TAPD_TYPE_DEFS.task
      if (/^(?:stor(?:y|ies)|requirement)$/.test(rawType)) return TAPD_TYPE_DEFS.story
      return TAPD_TYPE_DEFS.other
    }
    const value = String(path ?? '').toLowerCase()
    if (/(?:^|\/)(?:bugtrace|bugs?(?:_|\/|$))|[?&]bug_id=/.test(value)) return TAPD_TYPE_DEFS.bug
    if (/(?:^|\/)tasks?(?:_|\/|$)|[?&]task_id=/.test(value)) return TAPD_TYPE_DEFS.task
    if (/(?:^|\/)(?:prong\/)?stor(?:y|ies)(?:_|\/|$)|[?&]story_id=/.test(value)) return TAPD_TYPE_DEFS.story
    return TAPD_TYPE_DEFS.other
  }
  function tapdTicketId(url) {
    for (const param of ['bug_id', 'story_id', 'task_id', 'id']) {
      const value = tapdText(url.searchParams.get(param))
      if (value) return value
    }
    const segments = url.pathname.split('/').filter(Boolean)
    const last = segments.at(-1)
    if (last && !/^(?:view|detail|edit|list)$/i.test(last)) return last
    return segments.findLast(segment => /^\d+$/.test(segment)) || last || ''
  }
  function cleanTapdTitle(raw) {
    const value = tapdText(raw)
    if (!value) return undefined
    const cleaned = value.replace(/\*\*|~~|`/g, '').trim()
    return cleaned || undefined
  }
  function isPlaceholderTapdTitle(raw) {
    const cleaned = cleanTapdTitle(raw)
    if (!cleaned) return true
    return /^(?:https?:\/\/\S+|#?\d+|tapd(?:\s*[:：\-]?\s*#?\s*\d*)?|(?:缺陷|需求|任务|其他|bug|story|task|other)\s*#?\d+|查看(?:详情)?|点击查看|打开(?:链接)?|链接|详情|open|view|link|details?)$/i.test(cleaned)
  }
  function tapdTicketName(row) {
    const title = cleanTapdTitle(row?.title)
    if (title && !isPlaceholderTapdTitle(title)) return title
    const url = new URL(row.url)
    const type = tapdTicketType(url.pathname + url.search, row?.type)
    const id = tapdTicketId(url)
    const typeName = kodeT(type.name)
    return id ? `${typeName} #${id}` : typeName
  }
  const tapdStatusLabels = Object.assign(Object.create(null), {
    new: '新建',
    open: '打开',
    opened: '打开',
    planning: '规划中',
    developing: '开发中',
    in_progress: '处理中',
    processing: '处理中',
    reopened: '重新打开',
    postponed: '延期解决',
    deferred: '延期解决',
    resolved: '已解决',
    implemented: '已实现',
    verifying: '验证中',
    testing: '测试中',
    released: '已发布',
    online: '已上线',
    closed: '已关闭',
    rejected: '已拒绝',
    suspended: '挂起',
    done: '已完成',
    completed: '已完成',
  })
  const tapdClosedStatuses = new Set(['已关闭', '关闭', '已完成', '完成', '已上线', '上线', '已发布', '发布', '已拒绝', '拒绝', '挂起', '已挂起', '已取消', '取消'])
  const tapdVerifyStatuses = new Set(['已解决', '已实现', '待验证', '验证中', '待测试', '测试中', '待验收', '验收中', '待发布', '待上线'])
  const tapdPendingStatuses = new Set(['打开', '新建', '已打开', '规划中', '待评审', '评审中', '开发', '开发中', '待开发', '实现中', '处理中', '进行中', '重新打开', '重新打开中', '延期解决', '延期', '待处理', '接受/处理'])
  function tapdTicketStatus(raw) {
    const trimmed = tapdText(raw)
    if (!trimmed) return null
    const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_')
    const lower = trimmed.toLowerCase()
    const label = Object.hasOwn(tapdStatusLabels, normalized)
      ? tapdStatusLabels[normalized]
      : Object.hasOwn(tapdStatusLabels, lower)
        ? tapdStatusLabels[lower]
        : trimmed
    if (tapdClosedStatuses.has(label)) return { label, tone: 'closed' }
    if (tapdVerifyStatuses.has(label)) return { label, tone: 'verify' }
    if (tapdPendingStatuses.has(label)) return { label, tone: 'pending' }
    return { label, tone: 'custom' }
  }
  // Deferred tickets stay out of the panel's live list; the TAPD item itself is untouched.
  function tapdDeferredTicket(value) {
    return /^(postponed|deferred|延期)/i.test(tapdText(value) ?? '')
  }
  function mergeTapdRow(row, metaMap) {
    const href = tapdLink(row.url)
    const meta = metaMap?.[row.url] ?? (href ? metaMap?.[href] : undefined)
    const projTitle = cleanTapdTitle(row.title)
    const metaTitle = cleanTapdTitle(meta?.title)
    const title = (metaTitle && !isPlaceholderTapdTitle(metaTitle))
      ? metaTitle
      : (projTitle && !isPlaceholderTapdTitle(projTitle))
        ? projTitle
        : undefined
    const projStatus = tapdText(row.status)
    const metaStatus = tapdText(meta?.status)
    const useMetaStatus = Boolean(metaStatus && (!projStatus || !('projectedStatus' in (meta ?? {})) || meta.projectedStatus === projStatus))
    const status = useMetaStatus ? metaStatus : (projStatus ?? metaStatus)
    return { ...row, title, ...(status ? { status } : {}) }
  }
  // Quiet TAPD title/status refresh pinned to the active Host; a Host switch during the fetch marks it stale.
  async function requestTapdMetadata(sessionId, host = transport?.current ?? 'local', { refresh = false } = {}) {
    if (transport?.getSnapshot?.().switching) return { stale: true, host }
    if ((transport?.current ?? 'local') !== host) return { stale: true, host }
    const url = `/api/kode/tapd-metadata?sessionId=${encodeURIComponent(sessionId)}${refresh ? '&refresh=1' : ''}`
    let response, body
    try {
      response = await fetchHost(url, { method: 'GET', credentials: 'same-origin' }, host)
    } catch { return { error: true, host } }
    if ((transport?.current ?? 'local') !== host) return { stale: true, host }
    if (!response?.ok) return { error: true, host }
    try { body = await response.json() } catch { return { error: true, host } }
    if ((transport?.current ?? 'local') !== host) return { stale: true, host }
    if (!Array.isArray(body?.rows)) return { error: true, host }
    const rows = {}
    for (const row of body.rows) {
      const href = tapdLink(row?.url)
      if (!href) continue
      const title = cleanTapdTitle(row.title)
      const realTitle = title && !isPlaceholderTapdTitle(title) ? title : undefined
      const status = tapdText(row.status)
      if (realTitle || status) {
        const entry = { ...(realTitle ? { title: realTitle } : {}), ...(status ? { status } : {}) }
        rows[row.url] = { ...rows[row.url], ...entry }
        if (href !== row.url) rows[href] = { ...rows[href], ...entry }
      }
    }
    return { host, rows }
  }
  function useTapdMetadata(sessionId, host, switching, urlsKey, statusDigest = '', projectedStatuses = {}) {
    const key = host + '\0' + sessionId
    const [metadata, setMetadata] = useState({ key, rows: {} })
    const projectedRef = useRef(projectedStatuses)
    projectedRef.current = projectedStatuses
    const prevProjectedRef = useRef({ key: '', statuses: {} })
    const refreshRef = useRef(null)
    const pendingForceRef = useRef(false)
    const digestRef = useRef({ scope: '', digest: '' })
    useEffect(() => {
      if (!sessionId || !urlsKey || switching) {
        refreshRef.current = null
        pendingForceRef.current = false
        return undefined
      }
      const doc = globalThis.document
      const visible = () => doc?.visibilityState !== 'hidden'
      let alive = true, latest = 0, last = 0
      const refresh = async (forceRefresh = false) => {
        const mine = ++latest
        last = Date.now()
        if (forceRefresh) pendingForceRef.current = false
        const snapshotAtFetch = { ...projectedRef.current }
        const result = await requestTapdMetadata(sessionId, host, { refresh: forceRefresh })
        // Unmounted, superseded, another Host, or failed: keep what is on screen.
        if (!alive || mine !== latest || result.stale || result.error || result.host !== host) return
        runPanelTransition(() => {
          setMetadata(prior => {
            const base = prior.key === key ? prior.rows : {}, rows = { ...base }
            for (const [url, fields] of Object.entries(result.rows)) {
              rows[url] = {
                ...base[url],
                ...fields,
                ...('status' in fields ? { projectedStatus: snapshotAtFetch[url] } : {}),
              }
            }
            return { key, rows }
          })
        })
      }
      refreshRef.current = refresh
      const prevScope = prevProjectedRef.current
      let forceInitial = false
      if (prevScope.key === key) {
        for (const [url, cur] of Object.entries(projectedRef.current)) {
          if (Object.hasOwn(prevScope.statuses, url) && prevScope.statuses[url] !== cur) {
            forceInitial = true
            break
          }
        }
      }
      prevProjectedRef.current = { key, statuses: { ...projectedRef.current } }
      digestRef.current = { scope: `${key}\0${urlsKey}`, digest: statusDigest }
      void refresh(forceInitial)
      const timer = setInterval(() => { if (visible()) void refresh(pendingForceRef.current) }, TAPD_METADATA_INTERVAL)
      const onVisibility = () => {
        if (!visible()) return
        if (pendingForceRef.current) void refresh(true)
        else if (Date.now() - last >= TAPD_METADATA_INTERVAL) void refresh(false)
      }
      doc?.addEventListener?.('visibilitychange', onVisibility)
      return () => {
        alive = false
        if (refreshRef.current === refresh) refreshRef.current = null
        clearInterval(timer)
        doc?.removeEventListener?.('visibilitychange', onVisibility)
      }
    }, [key, urlsKey, switching])
    useEffect(() => {
      if (!sessionId || !urlsKey || switching) return undefined
      const scope = `${key}\0${urlsKey}`
      prevProjectedRef.current = { key, statuses: { ...projectedRef.current } }
      if (digestRef.current.scope !== scope) {
        digestRef.current = { scope, digest: statusDigest }
        return undefined
      }
      if (digestRef.current.digest === statusDigest) return undefined
      digestRef.current = { scope, digest: statusDigest }
      const doc = globalThis.document
      const timer = setTimeout(() => {
        if (doc?.visibilityState !== 'hidden') void refreshRef.current?.(true)
        else pendingForceRef.current = true
      }, TAPD_STATUS_DEBOUNCE_MS)
      return () => clearTimeout(timer)
    }, [key, urlsKey, statusDigest, switching])
    return metadata.key === key ? metadata.rows : {}
  }
  function TapdSection({ sessionId, useProjection, renderFactorySlot }) {
    const hostStateKey = useSyncExternalStore(
      useCallback(listener => transport?.subscribe?.(listener) ?? (() => {}), []),
      useCallback(() => `${transport?.current ?? 'local'}\0${transport?.getSnapshot?.()?.switching ? '1' : '0'}`, []),
    )
    const [host, switchingFlag] = hostStateKey.split('\0')
    const switching = switchingFlag === '1'
    const scopeKey = `${host}:${sessionId}`
    const [persistedFilter, setPersistedFilter] = usePanelFilter(tapdFilterStore)
    const prevOtherRef = useRef(null)
    const dismissal = useRowDismissal({
      sessionId, host, path: '/api/kode/tapd-dismiss', noun: kodeT('TAPD 单'),
      className: 'kode-tapd-remove', errorClassName: 'kode-tapd-remove-error',
    })
    const rawLinks = useProjection('kodeTapdLinks') ?? []
    const links = Array.isArray(rawLinks) ? rawLinks.filter(row => tapdLink(row?.url)) : []
    const urlsKey = [...new Set(links.map(row => row.url))].sort().join('\n')
    const projectedStatuses = {}
    for (const row of links) {
      const st = tapdText(row.status)
      projectedStatuses[row.url] = st
      const href = tapdLink(row.url)
      if (href) projectedStatuses[href] = st
    }
    const statusDigest = [...links]
      .sort((a, b) => a.url.localeCompare(b.url))
      .map(row => `${row.url}\t${tapdText(row.status) ?? ''}`)
      .join('\n')
    const metadata = useTapdMetadata(sessionId, host, switching, urlsKey, statusDigest, projectedStatuses)
    const rows = links
      .filter(row => !dismissal.hidden.has(row.url))
      .map(row => mergeTapdRow(row, metadata))
      .filter(row => !tapdDeferredTicket(row.status))
    const entries = rows.slice().reverse().map(row => {
      const url = new URL(row.url)
      return { row, type: tapdTicketType(url.pathname + url.search, row.type) }
    })
    const groups = { task: [], bug: [], story: [], other: [] }
    for (const entry of entries) groups[entry.type.key].push(entry)
    const hasOther = groups.other.length > 0
    const activeFilter = persistedFilter && (persistedFilter !== 'other' || hasOther) ? persistedFilter : ''
    const visibleDimensions = TAPD_BOARD_DIMENSIONS.filter(dim => !dim.optional || groups[dim.key].length > 0)
    const activeEntries = activeFilter ? groups[activeFilter] : entries
    const filters = [
      { id: '', attrValue: 'all', label: '全部', tone: 'is-slate', count: entries.length },
      ...visibleDimensions.map(dim => ({
        id: dim.key,
        attrValue: dim.key,
        label: dim.label,
        tone: dim.tone,
        count: groups[dim.key].length,
        resetOnActive: true,
      })),
    ]
    const headerKey = `tapd:${scopeKey}`
    const headerSig = entries.length
      ? `${activeFilter}|${filters.map(item => `${item.id}:${item.count}`).join(',')}`
      : ''
    useEffect(() => {
      const prev = prevOtherRef.current
      prevOtherRef.current = { scopeKey, hasOther, filter: persistedFilter }
      if (prev && prev.scopeKey === scopeKey && prev.hasOther && prev.filter === 'other' && !hasOther && persistedFilter === 'other') {
        setPersistedFilter('')
      }
    }, [scopeKey, hasOther, persistedFilter, setPersistedFilter])
    useEffect(() => {
      if (!entries.length) {
        publishPanelHeaderFilter(headerKey, null)
        return undefined
      }
      publishPanelHeaderFilter(headerKey, { sig: headerSig, filters, activeFilter })
      return () => { publishPanelHeaderFilter(headerKey, null) }
    }, [headerKey, headerSig])
    if (!entries.length) return null
    return h(PanelFilterBoard, {
      filterAttr: 'data-tapd-filter',
      dataFilter: activeFilter || 'all',
      rows: activeEntries,
      listKey: `${scopeKey}:${activeFilter || 'all'}`,
      visibleLimit: 3,
      renderFactorySlot,
      emptyText: kodeT('当前筛选条件下暂无单据。'),
      renderRow: ({ row, type }) => {
        const title = tapdTicketName(row)
        const status = tapdTicketStatus(row.status)
        const typeName = kodeT(type.name)
        const statusLabel = status ? (status.tone === 'custom' ? status.label : kodeT(status.label)) : undefined
        const accessibleName = row.title ? `${typeName}，${title}` : title
        const actionLabel = statusLabel ? `${accessibleName}，${statusLabel}` : accessibleName
        return h(React.Fragment, { key: row.url },
          h(SessionPanelRow, {
            href: row.url,
            icon: h('span', { className: 'kode-tapd-symbol' },
              h(type.icon, { size: 16 }),
              status && h('i', { 'data-ticket-tone': status.tone })),
            preview: [title, ...(status ? [status.label] : []), row.url],
            label: title,
            actionLabel,
            remove: dismissal.props(row.url, accessibleName),
          }),
          dismissal.error(row.url))
      },
    })
  }
  function TapdFilterAction({ sessionId, useProjection }) {
    const host = useSyncExternalStore(
      useCallback(listener => transport?.subscribe?.(listener) ?? (() => {}), []),
      useCallback(() => transport?.current ?? 'local', []),
    )
    const [persistedFilter, setPersistedFilter] = usePanelFilter(tapdFilterStore)
    const published = usePanelHeaderFilterSnapshot(`tapd:${host}:${sessionId}`)
    const rawLinks = typeof useProjection === 'function' ? (useProjection('kodeTapdLinks') ?? []) : []
    const fallback = (() => {
      if (published) return null
      const links = Array.isArray(rawLinks) ? rawLinks.filter(row => tapdLink(row?.url) && !tapdDeferredTicket(row?.status)) : []
      if (!links.length) return null
      const groups = { task: 0, bug: 0, story: 0, other: 0 }
      for (const row of links) {
        const url = new URL(row.url)
        groups[tapdTicketType(url.pathname + url.search, row.type).key] += 1
      }
      const hasOther = groups.other > 0
      const activeFilter = persistedFilter && (persistedFilter !== 'other' || hasOther) ? persistedFilter : ''
      const visibleDimensions = TAPD_BOARD_DIMENSIONS.filter(dim => !dim.optional || groups[dim.key] > 0)
      return {
        activeFilter,
        filters: [
          { id: '', attrValue: 'all', label: '全部', tone: 'is-slate', count: links.length },
          ...visibleDimensions.map(dim => ({
            id: dim.key,
            attrValue: dim.key,
            label: dim.label,
            tone: dim.tone,
            count: groups[dim.key],
            resetOnActive: true,
          })),
        ],
      }
    })()
    const summary = published ?? fallback
    if (!summary?.filters?.length) return null
    const hasOther = summary.filters.some(item => item.id === 'other')
    const activeFilter = persistedFilter && (persistedFilter !== 'other' || hasOther) ? persistedFilter : ''
    return h(PanelHeaderFilter, {
      filterAttr: 'data-tapd-filter',
      filterLabel: kodeT('按类型筛选'),
      filters: summary.filters,
      filter: activeFilter,
      onSelectFilter: setPersistedFilter,
    })
  }
  function computeBotBoardData(bot, watchData) {
    const tasks = (watchData?.tasks ?? []).filter(t => t.bot === bot.id && t.status !== 'cancelled')
    const seen = new Set(tasks.map(t => t.session_uuid).filter(Boolean))
    const watchesById = new Map((watchData?.watches ?? []).map(w => [w.id, w]))
    const activeRuns = (watchData?.runs ?? []).filter(r => r.bot === bot.id && (!r.session_uuid || !seen.has(r.session_uuid)) && ['needs_user', 'starting', 'running'].includes(r.status))
    const needs = [
      ...tasks.filter(t => t.status === 'needs_user').map(t => ({ key: `t:${t.id}`, title: t.title, status: 'needs_user', itemType: 'task', task: t })),
      ...activeRuns.filter(r => r.status === 'needs_user').map(r => ({ key: `r:${r.id}`, title: watchesById.get(r.watch_id)?.spec?.name ?? '关注任务', status: 'needs_user', itemType: watchesById.get(r.watch_id)?.spec?.on?.topic === 'schedule' ? 'automation' : 'run', run: r })),
    ]
    const working = [
      ...tasks.filter(t => t.status === 'in_progress').map(t => ({ key: `t:${t.id}`, title: t.title, status: 'in_progress', itemType: 'task', task: t })),
      ...activeRuns.filter(r => r.status !== 'needs_user').map(r => ({ key: `r:${r.id}`, title: watchesById.get(r.watch_id)?.spec?.name ?? '后台执行', status: 'in_progress', itemType: watchesById.get(r.watch_id)?.spec?.on?.topic === 'schedule' ? 'automation' : 'run', run: r })),
    ]
    const waiting = tasks.filter(t => t.status === 'waiting' || t.status === 'planned').map(t => ({ key: `t:${t.id}`, title: t.title, status: t.status, itemType: 'task', task: t }))
    const all = [...needs, ...working, ...waiting]
    const count = value => watchData ? value : '—'
    return {
      all,
      groups: { needs_user: needs, in_progress: working, waiting },
      filters: [
        { id: '', attrValue: 'all', label: '全部', tone: 'is-slate', count: count(all.length) },
        { id: 'needs_user', attrValue: 'needs_user', label: '待处理', tone: 'is-amber', count: count(needs.length), resetOnActive: true },
        { id: 'in_progress', attrValue: 'in_progress', label: '进行中', tone: 'is-blue', count: count(working.length), resetOnActive: true },
        { id: 'waiting', attrValue: 'waiting', label: '计划', tone: 'is-violet', count: count(waiting.length), resetOnActive: true },
      ],
    }
  }
  function BotSessionBoardSection({ sessionId, renderFactorySlot, dismissOverlay }) {
    const host = useWorkspaceDirectory().current
    const roster = useBotsData(), bot = host === 'local' ? botOfSession(roster, sessionId) : undefined
    const watchData = useWatches().data
    const [filter] = usePanelFilter(botBoardFilterStore), [busy, setBusy] = useState(false)
    const boardCatalog = typeof useSessionCatalog === 'function'
      ? (typeof selectSessionOwnershipCatalog === 'function'
        ? useSessionCatalog(catalog => selectSessionOwnershipCatalog(catalog, sessionId), sameSessionOwnershipCatalog)
        : useSessionCatalog())
      : null
    const pa = typeof usePaPartner === 'function' ? usePaPartner(sessionId, boardCatalog) : null
    if (pa) return pa.privateChat ? null : h(PaPanelBoard, { bot: pa, renderFactorySlot })
    if (!bot) return null
    const { all, groups } = computeBotBoardData(bot, watchData)
    const openFullBoard = () => {
      dismissOverlay?.()
      void openBotSettings(bot, 'automation')
    }
    // An empty board hides the whole block here; 设置 → 自动化与看板 always keeps the entry.
    if (watchData && !all.length) return null
    const rows = filter ? groups[filter] ?? [] : all
    return h(PanelFilterBoard, {
      busy: !watchData,
      filterAttr: 'data-bot-board-filter',
      dataFilter: filter || 'all',
      loading: !watchData && h('p', { className: 'kode-secondary kode-session-bot-empty kode-skeleton' },
        h(LoadingStatus, { label: '正在读取看板' }), h(SkeletonBar, { width: '70%' })),
      rows,
      listKey: `${cardKey(sessionId)}:${filter}`,
      visibleLimit: 3,
      renderFactorySlot,
      emptyText: filter ? '当前筛选状态下没有条目。' : '看板暂无待办。',
      renderRow: item => {
        const typeLabel = boardItemLabels[item.itemType] ?? boardItemLabels.task
        return h(SessionPanelRow, { key: item.key, compact: true, onClick: openFullBoard,
          icon: h(PanelRowSymbol, { icon: boardItemIcon(item.itemType), state: panelAvatarState(item.status) }),
          hint: `${typeLabel} · ${item.status === 'needs_user' ? '待你处理' : item.status === 'in_progress' ? '进行中' : '计划中'}`,
          label: item.title, detail: typeLabel, detailTitle: typeLabel,
          actionLabel: kodeT('在完整看板中打开「{name}」', { name: item.title }),
          trailing: item.task?.status === 'needs_user' && item.task?.kind === 'task' && h('button', {
            type: 'button',
            className: 'kode-session-bot-item-act',
            disabled: busy,
            onClick: event => { event.stopPropagation(); void taskAct({ action: 'task_upsert', task: { id: item.task.id, status: 'in_progress' } }) },
          }, '继续') })
      },
    })
  }
  function BotSessionBoardAction({ sessionId, dismissOverlay }) {
    const host = useWorkspaceDirectory().current
    const roster = useBotsData(), bot = host === 'local' ? botOfSession(roster, sessionId) : undefined
    const watchData = useWatches().data
    const [filter, setFilter] = usePanelFilter(botBoardFilterStore)
    const boardActionCatalog = typeof useSessionCatalog === 'function'
      ? (typeof selectSessionOwnershipCatalog === 'function'
        ? useSessionCatalog(catalog => selectSessionOwnershipCatalog(catalog, sessionId), sameSessionOwnershipCatalog)
        : useSessionCatalog())
      : null
    const pa = typeof usePaPartner === 'function' ? usePaPartner(sessionId, boardActionCatalog) : null
    if (pa && !pa.privateChat) return h(PaBoardShortcut, { sessionId, dismissOverlay })
    if (!bot) return null
    const { all, filters } = computeBotBoardData(bot, watchData)
    if (watchData && !all.length) return null
    const fullBoardBtn = h('button', {
      type: 'button', className: 'kode-section-icon-button', title: '打开完整看板', 'aria-label': '打开完整看板',
      draggable: false, onDragStart: event => { event.preventDefault(); event.stopPropagation() },
      onClick: () => { dismissOverlay?.(); void openBotSettings(bot, 'automation') },
    }, h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 2.5 }), h('line', { x1: 9.2, y1: 4, x2: 9.2, y2: 20 }), h('line', { x1: 14.8, y1: 4, x2: 14.8, y2: 20 })))
    return h(PanelHeaderFilter, {
      filterAttr: 'data-bot-board-filter',
      filterLabel: kodeT('按看板状态筛选'),
      filters,
      filter,
      onSelectFilter: setFilter,
      trailing: fullBoardBtn,
    })
  }
  function BotSessionConnectorsSection({ sessionId }) {
    const host = useWorkspaceDirectory().current
    const roster = useBotsData(), bot = host === 'local' ? botOfSession(roster, sessionId) : undefined
    if (!bot) return null
    const connectors = (bot.connectors ?? []).filter(row => row.enabled !== false)
    // An empty connector list hides the whole block here; 设置 → 连接器 always keeps the entry.
    if (!connectors.length) return null
    return h('div', { className: 'kode-session-bot-connectors' },
      h(BotConnectorChips, { connectors }))
  }
  function BotSessionConnectorsAction({ sessionId, dismissOverlay }) {
    const host = useWorkspaceDirectory().current
    const roster = useBotsData(), bot = host === 'local' ? botOfSession(roster, sessionId) : undefined
    if (!bot) return null
    const connectors = (bot.connectors ?? []).filter(row => row.enabled !== false)
    if (!connectors.length) return null
    return h('button', {
      type: 'button', className: 'kode-section-icon-button', title: '管理连接器', 'aria-label': '管理连接器',
      draggable: false, onDragStart: event => { event.preventDefault(); event.stopPropagation() },
      onClick: () => { dismissOverlay?.(); void openBotSettings(bot, 'connectors') },
    }, h(IconSettingsOutlineRegular, { size: 14, 'aria-hidden': true }))
  }
  // The bot's subtasks, watch runs and other sessions; the sidebar keeps one row per bot.
  function BotSessionsSection({ sessionId, renderFactorySlot, dismissOverlay }) {
    const directory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const host = directory ? directory.current : 'local'
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const bot = host === 'local' && typeof botOfSession === 'function' ? botOfSession(roster, sessionId) : undefined
    const statuses = typeof useSessionStatuses === 'function' ? useSessionStatuses() : null
    const botSessionIdsForPanel = (bot?.sessions ?? []).map(item => item?.id).filter(Boolean)
    if (sessionId) botSessionIdsForPanel.push(sessionId)
    const byId = typeof useSessionCatalog === 'function'
      ? (typeof selectPanelCatalogIds === 'function'
        ? useSessionCatalog(
          catalog => selectPanelCatalogIds(catalog, botSessionIdsForPanel, { includePa: true }),
          samePanelCatalogSlice,
        )
        : useSessionCatalog())
      : null
    if (typeof useEffect === 'function') {
      useEffect(() => {
        if (host !== 'local' || typeof refreshBots !== 'function') return
        void refreshBots({ minIntervalMs: 15000 })
      }, [host, sessionId])
    }
    const [releaseState, setReleaseState] = typeof useState === 'function'
      ? useState({ key: '', pending: null, error: null })
      : [{ key: '', pending: null, error: null }, () => {}]
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const open = stabilize(id => { dismissOverlay?.(); void openPeerSession(id) }, [dismissOverlay])
    const current = releaseState.key === sessionId ? releaseState : { key: sessionId, pending: null, error: null }
    const pa = typeof usePaPartner === 'function' ? usePaPartner(sessionId, byId) : null
    if (pa) return pa.privateChat ? null : h(PaPanelPartners, { bot: pa, roster, renderFactorySlot })
    const others = (bot?.sessions ?? []).filter(row => row.id !== bot.main_session_id && row.id !== sessionId)
    if (!others.length) return null
    const rows = typeof sortPanelSessionRows === 'function'
      ? sortPanelSessionRows(others, { directory, statuses, byId })
      : others
    const visibleLimit = typeof panelSessionVisibleLimit === 'function'
      ? panelSessionVisibleLimit(rows, { directory, statuses, byId })
      : 3
    const resolveTitle = row => {
      const live = host === 'local' ? byId?.[row.id] : undefined
      const liveTitle = live?.title ?? live?.displayTitle ?? live?.projections?.values?.title
      return (typeof liveTitle === 'string' && liveTitle.trim()) ? liveTitle : row.title
    }
    const release = (row, title) => ({
      label: kodeT('移出 {name}', { name: title }),
      hint: '移回原来的项目',
      busy: current.pending === row.id,
      failed: current.error?.id === row.id,
      locked: Boolean(current.pending),
      onRemove: () => {
        if (current.pending) return
        setReleaseState({ key: sessionId, pending: row.id, error: null })
        void botsCall({ action: 'adopt', session: row.id, id: null }).then(
          value => {
            publishBots({ data: value, error: '' })
            setReleaseState(prior => prior.key === sessionId ? { ...prior, pending: null, error: null } : prior)
          },
          err => {
            const text = (typeof err?.message === 'string' && err.message.trim()) || kodeT('移出会话失败，请重试。')
            setReleaseState({ key: sessionId, pending: null, error: { id: row.id, text } })
          },
        )
      },
    })
    return h(PanelList, { key: cardKey(sessionId), rows, renderFactorySlot, visibleLimit, renderRow: row => {
      const kind = panelKindLabels[row.kind] ?? '会话'
      const title = resolveTitle(row)
      const RowComponent = typeof PanelAgentRowMemo !== 'undefined' ? PanelAgentRowMemo : PanelAgentRow
      const agentRow = h(RowComponent, { key: row.id, row, rowId: row.id, title, kind, onOpenId: open,
        // Filed here by hand: it can go back to its project.
        remove: row.adopted ? release(row, title) : undefined })
      return current.error?.id === row.id
        ? h(typeof React !== 'undefined' ? React.Fragment : 'div', { key: row.id }, agentRow, h('p', { key: 'error', className: 'kode-error kode-panel-row-error', role: 'alert' }, current.error.text))
        : agentRow
    } })
  }
  // ── P0: the session tree's own links, shared with the dock pill ──
  function useSessionTreeLinks() {
    const store = typeof sessionTreeStore === 'object' && sessionTreeStore ? sessionTreeStore : null
    const [links, setLinks] = useState(store?.links ?? [])
    useEffect(() => {
      if (!store) return
      const update = () => setLinks(store.links)
      store.listeners.add(update)
      if (links !== store.links) update()
      void refreshSessionTree()
      return () => store.listeners.delete(update)
    }, [store])
    return links
  }
  const EMPTY_SESSION_CATALOG_BY_ID = Object.freeze({})
  function collectPaTaggedCatalogIds(byId) {
    if (!byId || typeof byId !== 'object') return []
    const cache = collectPaTaggedCatalogIds._cache ??= new WeakMap()
    const hit = cache.get(byId)
    if (hit) return hit
    const ids = []
    for (const [id, row] of Object.entries(byId)) {
      if (row && (row.pa_main || row.pa_incognito || row.sharedSessionId || row.shared_session_id)) ids.push(id)
    }
    cache.set(byId, ids)
    return ids
  }
  function selectSessionOwnershipCatalog(byId, sessionId, treeLinks, options) {
    if (!byId || typeof byId !== 'object') return EMPTY_SESSION_CATALOG_BY_ID
    const wanted = new Set()
    if (sessionId) {
      let parentByChild = null
      if (Array.isArray(treeLinks) && treeLinks.length) {
        const treeCache = selectSessionOwnershipCatalog._treeCache ??= new WeakMap()
        parentByChild = treeCache.get(treeLinks)
        if (!parentByChild) {
          parentByChild = new Map()
          for (const link of treeLinks) {
            if (link?.child && link.parent && link.parent !== link.child && !parentByChild.has(link.child)) {
              parentByChild.set(link.child, link.parent)
            }
          }
          treeCache.set(treeLinks, parentByChild)
        }
      }
      let cursor = sessionId
      for (let depth = 0; cursor && !wanted.has(cursor) && depth < 24; depth++) {
        wanted.add(cursor)
        const row = byId[cursor]
        cursor = parentByChild?.get(cursor) ?? row?.parentSessionId ?? row?.parentId ?? undefined
      }
    }
    for (const paId of collectPaTaggedCatalogIds(byId)) wanted.add(paId)
    if (Array.isArray(options?.extraIds)) {
      for (let i = 0; i < options.extraIds.length; i++) {
        if (options.extraIds[i]) wanted.add(options.extraIds[i])
      }
    }
    let slice = null
    for (const id of wanted) {
      if (Object.hasOwn(byId, id) && byId[id] !== undefined) {
        ;(slice ??= {})[id] = byId[id]
      }
    }
    return slice ?? EMPTY_SESSION_CATALOG_BY_ID
  }
  function ownershipRowSignature(row, includeTitles = false) {
    if (!row || typeof row !== 'object') return ''
    const base = `${row.parentSessionId ?? ''}\x1e${row.parentId ?? ''}\x1e${row.cwd ?? ''}\x1e${row.pa_main ? 1 : 0}\x1e${row.pa_incognito ? 1 : 0}\x1e${row.sharedSessionId ?? row.shared_session_id ?? ''}`
    if (!includeTitles) return base
    return `${base}\x1e${row.title ?? ''}\x1e${row.displayTitle ?? ''}\x1e${row.projections?.values?.title ?? row.projectionValues?.title ?? ''}`
  }
  function sameSessionOwnershipCatalog(left, right) {
    if (Object.is(left, right)) return true
    if (!left || !right) return false
    const lKeys = Object.keys(left), rKeys = Object.keys(right)
    if (lKeys.length !== rKeys.length) return false
    for (let i = 0; i < lKeys.length; i++) {
      const id = lKeys[i]
      if (!Object.hasOwn(right, id)) return false
      if (left[id] !== right[id] && ownershipRowSignature(left[id], false) !== ownershipRowSignature(right[id], false)) return false
    }
    return true
  }
  function sameSessionTitleOwnershipCatalog(left, right) {
    if (Object.is(left, right)) return true
    if (!left || !right) return false
    const lKeys = Object.keys(left), rKeys = Object.keys(right)
    if (lKeys.length !== rKeys.length) return false
    for (let i = 0; i < lKeys.length; i++) {
      const id = lKeys[i]
      if (!Object.hasOwn(right, id)) return false
      if (left[id] !== right[id] && ownershipRowSignature(left[id], true) !== ownershipRowSignature(right[id], true)) return false
    }
    return true
  }
  function collectPanelBotHomeRootIds(byId, botHomes) {
    if (!byId || typeof byId !== 'object' || !Array.isArray(botHomes) || !botHomes.length) return []
    const cache = collectPanelBotHomeRootIds._cache ??= new WeakMap()
    let index = cache.get(byId)
    if (!index) {
      const roots = []
      for (const [id, row] of Object.entries(byId)) {
        if (!row || row.parentSessionId) continue
        const cwd = typeof row.cwd === 'string' ? row.cwd.replace(/\/+$/, '') : ''
        if (cwd) roots.push([id, cwd])
      }
      index = { roots, byHome: new Map() }
      cache.set(byId, index)
    }
    const out = []
    for (let hIdx = 0; hIdx < botHomes.length; hIdx++) {
      const raw = botHomes[hIdx]
      const home = typeof raw === 'string' ? raw.replace(/\/+$/, '') : ''
      if (!home) continue
      let matched = index.byHome.get(home)
      if (!matched) {
        const prefix = `${home}/`
        matched = []
        for (let i = 0; i < index.roots.length; i++) {
          const [id, cwd] = index.roots[i]
          if (cwd === home || cwd.startsWith(prefix)) matched.push(id)
        }
        index.byHome.set(home, matched)
      }
      for (let i = 0; i < matched.length; i++) out.push(matched[i])
    }
    return out
  }
  function collectPanelDescendantIds(byId, seedIds, links) {
    const visited = new Set()
    const queue = []
    if (Array.isArray(seedIds)) {
      for (let i = 0; i < seedIds.length; i++) {
        const id = seedIds[i]
        if (!id) continue
        const key = String(id)
        if (!visited.has(key)) {
          visited.add(key)
          queue.push(id)
        }
      }
    }
    if (!queue.length) return []
    let treeByParent = null
    if (Array.isArray(links) && links.length) {
      const treeCache = collectPanelDescendantIds._treeCache ??= new WeakMap()
      treeByParent = treeCache.get(links)
      if (!treeByParent) {
        treeByParent = new Map()
        for (let i = 0; i < links.length; i++) {
          const link = links[i]
          if (!link?.parent || !link.child || link.archived || String(link.parent) === String(link.child)) continue
          const pKey = String(link.parent)
          let bucket = treeByParent.get(pKey)
          if (!bucket) { bucket = []; treeByParent.set(pKey, bucket) }
          bucket.push(link.child)
        }
        treeCache.set(links, treeByParent)
      }
    }
    let catalogByParent = null
    if (byId && typeof byId === 'object') {
      const catalogCache = collectPanelDescendantIds._catalogCache ??= new WeakMap()
      catalogByParent = catalogCache.get(byId)
      if (!catalogByParent) {
        catalogByParent = new Map()
        for (const [id, row] of Object.entries(byId)) {
          const parent = row?.parentSessionId ?? row?.parentId
          if (parent == null || parent === '' || String(parent) === String(id)) continue
          const pKey = String(parent)
          let bucket = catalogByParent.get(pKey)
          if (!bucket) { bucket = []; catalogByParent.set(pKey, bucket) }
          bucket.push(id)
        }
        catalogCache.set(byId, catalogByParent)
      }
    }
    const out = [...queue]
    for (let qIdx = 0; qIdx < queue.length; qIdx++) {
      const pKey = String(queue[qIdx])
      const treeChildren = treeByParent?.get(pKey)
      if (treeChildren) {
        for (let i = 0; i < treeChildren.length; i++) {
          const child = treeChildren[i]
          const cKey = String(child)
          if (!visited.has(cKey)) {
            visited.add(cKey)
            queue.push(child)
            out.push(child)
          }
        }
      }
      const catalogChildren = catalogByParent?.get(pKey)
      if (catalogChildren) {
        for (let i = 0; i < catalogChildren.length; i++) {
          const child = catalogChildren[i]
          const cKey = String(child)
          if (!visited.has(cKey)) {
            visited.add(cKey)
            queue.push(child)
            out.push(child)
          }
        }
      }
    }
    return out
  }
  function selectPanelCatalogIds(byId, ids, options) {
    if (!byId || typeof byId !== 'object') return EMPTY_SESSION_CATALOG_BY_ID
    const wanted = new Set()
    const descendantSeeds = []
    if (Array.isArray(ids)) {
      for (let i = 0; i < ids.length; i++) {
        if (ids[i]) {
          wanted.add(ids[i])
          if (options?.recursiveDescendants) descendantSeeds.push(ids[i])
        }
      }
    }
    if (Array.isArray(options?.ancestryIds) && options.ancestryIds.length) {
      let parentByChild = null
      const treeLinks = options.links
      if (Array.isArray(treeLinks) && treeLinks.length) {
        const treeCache = selectPanelCatalogIds._parentCache ??= new WeakMap()
        parentByChild = treeCache.get(treeLinks)
        if (!parentByChild) {
          parentByChild = new Map()
          for (let i = 0; i < treeLinks.length; i++) {
            const link = treeLinks[i]
            if (link?.child && link.parent && link.parent !== link.child && !parentByChild.has(link.child)) {
              parentByChild.set(link.child, link.parent)
            }
          }
          treeCache.set(treeLinks, parentByChild)
        }
      }
      for (let i = 0; i < options.ancestryIds.length; i++) {
        let cursor = options.ancestryIds[i]
        const chainSeen = new Set()
        for (let depth = 0; cursor && !chainSeen.has(cursor) && depth < 24; depth++) {
          chainSeen.add(cursor)
          wanted.add(cursor)
          const row = byId[cursor]
          cursor = parentByChild?.get(cursor) ?? row?.parentSessionId ?? row?.parentId ?? undefined
        }
      }
    }
    const rawHomes = Array.isArray(options?.botHomes)
      ? options.botHomes
      : (typeof options?.botHome === 'string' && options.botHome ? [options.botHome] : null)
    if (rawHomes?.length) {
      const homeRootIds = collectPanelBotHomeRootIds(byId, rawHomes)
      for (let i = 0; i < homeRootIds.length; i++) {
        wanted.add(homeRootIds[i])
        if (options?.recursiveDescendants || Array.isArray(options?.descendantRoots)) {
          descendantSeeds.push(homeRootIds[i])
        }
      }
    }
    if (Array.isArray(options?.descendantRoots)) {
      for (let i = 0; i < options.descendantRoots.length; i++) {
        const rootId = options.descendantRoots[i]
        if (rootId) {
          wanted.add(rootId)
          descendantSeeds.push(rootId)
        }
      }
    }
    if (descendantSeeds.length && (options?.recursiveDescendants || Array.isArray(options?.descendantRoots))) {
      const allDescendants = collectPanelDescendantIds(byId, descendantSeeds, options?.links)
      for (let i = 0; i < allDescendants.length; i++) wanted.add(allDescendants[i])
    }
    if (options?.includePa) {
      for (const paId of collectPaTaggedCatalogIds(byId)) wanted.add(paId)
    }
    let slice = null
    for (const id of wanted) {
      if (Object.hasOwn(byId, id) && byId[id] !== undefined) {
        ;(slice ??= {})[id] = byId[id]
      }
    }
    return slice ?? EMPTY_SESSION_CATALOG_BY_ID
  }
  function panelCatalogRowSignature(row) {
    if (!row || typeof row !== 'object') return ''
    const agent = row.agent
    const agentSig = typeof agent === 'string'
      ? agent
      : (agent && typeof agent === 'object' ? `${agent.id ?? ''}\x1f${agent.name ?? ''}\x1f${agent.type ?? ''}\x1f${agent.avatar?.id ?? ''}` : '')
    const pendingSig = row.pendingInteraction
      ? (typeof row.pendingInteraction === 'object' ? (row.pendingInteraction.key ?? row.pendingInteraction.kind ?? '1') : String(row.pendingInteraction))
      : ''
    return `${row.running === true ? 1 : row.running === false ? 0 : ''}\x1e${pendingSig}\x1e${row.completionUnread ? 1 : 0}\x1e${row.updatedAt ?? ''}\x1e${row.title ?? ''}\x1e${row.displayTitle ?? ''}\x1e${row.projections?.values?.title ?? row.projectionValues?.title ?? ''}\x1e${row.parentSessionId ?? ''}\x1e${row.parentId ?? ''}\x1e${row.cwd ?? ''}\x1e${agentSig}\x1e${row.agent_id ?? ''}\x1e${row.agent_type ?? ''}\x1e${row.model ?? ''}\x1e${row.pa_main ? 1 : 0}\x1e${row.pa_incognito ? 1 : 0}\x1e${row.sharedSessionId ?? row.shared_session_id ?? ''}`
  }
  function samePanelCatalogSlice(left, right) {
    if (Object.is(left, right)) return true
    if (!left || !right) return false
    const lKeys = Object.keys(left), rKeys = Object.keys(right)
    if (lKeys.length !== rKeys.length) return false
    for (let i = 0; i < lKeys.length; i++) {
      const id = lKeys[i]
      if (!Object.hasOwn(right, id)) return false
      if (left[id] !== right[id] && panelCatalogRowSignature(left[id]) !== panelCatalogRowSignature(right[id])) return false
    }
    return true
  }
  function useSessionCatalog(select, equal) {
    const catalog = avatarContext?.sessions?.list
    const catalogKey = typeof cordisKey === 'function'
      ? cordisKey(catalog)
      : (typeof Symbol === 'function' && catalog && typeof catalog === 'object' ? (catalog[Symbol.for('cordis.original')] ?? catalog) : catalog)
    const rawStateRef = typeof useRef === 'function' ? useRef(null) : null
    const stateRef = rawStateRef && typeof rawStateRef === 'object' && 'current' in rawStateRef
      ? rawStateRef
      : { current: null }
    stateRef.current = { catalog, select, equal }
    const rawCacheRef = typeof useRef === 'function' ? useRef(null) : null
    const cacheRef = rawCacheRef && typeof rawCacheRef === 'object' && 'current' in rawCacheRef
      ? rawCacheRef
      : { current: null }
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribe = stabilize(
      listener => (catalogKey && stateRef.current?.catalog?.subscribe ? stateRef.current.catalog.subscribe(listener) : emptyAvatarSubscribe(listener)),
      [catalogKey],
    )
    const getSnapshot = stabilize(() => {
      const current = stateRef.current
      const byId = current?.catalog?.getSnapshot?.()?.byId ?? EMPTY_SESSION_CATALOG_BY_ID
      const selector = current?.select
      if (typeof selector !== 'function') return byId
      const cached = cacheRef.current
      const next = selector(byId)
      const isEqual = typeof current?.equal === 'function' ? current.equal : Object.is
      if (cached && cached.hasValue && isEqual(cached.value, next)) {
        return cached.value
      }
      cacheRef.current = { hasValue: true, value: next }
      return next
    }, [catalogKey])
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  const sessionRowTitle = (id, byId, fallback) => byId?.[id]?.title ?? byId?.[id]?.displayTitle ?? byId?.[id]?.projections?.values?.title ?? fallback ?? '未命名会话'
  /** Ordinary sessions: every descendant the session tree knows, nearest first, deduplicated — not just the recent turns. */
  function SessionChildSessionsSection({ sessionId, renderFactorySlot, dismissOverlay }) {
    const directory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const host = directory ? directory.current : 'local'
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const statuses = typeof useSessionStatuses === 'function' ? useSessionStatuses() : null
    const links = typeof useSessionTreeLinks === 'function' ? useSessionTreeLinks() : []
    const rows = sessionTreeDescendantLinks(links, sessionId).filter(link => !link.archived)
    const childCatalogIds = rows.map(link => link.child).filter(Boolean)
    const byId = typeof useSessionCatalog === 'function'
      ? (typeof selectPanelCatalogIds === 'function'
        ? useSessionCatalog(catalog => selectPanelCatalogIds(catalog, childCatalogIds), samePanelCatalogSlice)
        : useSessionCatalog())
      : null
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const open = stabilize(id => { dismissOverlay?.(); void openPeerSession(id) }, [dismissOverlay])
    // A bot's own 子任务与会话 block already lists these; never show the same rows twice.
    if (host !== 'local' || botOfSession(roster, sessionId)) return null
    if (!rows.length) return null
    if (typeof sortPanelSessionRows === 'function') {
      rows.splice(0, rows.length, ...sortPanelSessionRows(rows, { directory, statuses, byId, getId: link => link.child }))
    }
    const visibleLimit = typeof panelSessionVisibleLimit === 'function'
      ? panelSessionVisibleLimit(rows, { directory, statuses, byId, getId: link => link.child })
      : 3
    return h(PanelList, { key: cardKey(sessionId), rows, renderFactorySlot, visibleLimit, renderRow: link => {
      const kind = panelKindLabels[link.kind] ?? '子会话'
      const title = sessionRowTitle(link.child, byId, link.title)
      const RowComponent = typeof PanelAgentRowMemo !== 'undefined' ? PanelAgentRowMemo : PanelAgentRow
      return h(RowComponent, { key: link.child, row: { ...link, id: link.child }, rowId: link.child, title, kind, onOpenId: open })
    } })
  }
  /** Both partner child sessions and ordinary child sessions expose a direct return row to their parent session. */
  function SessionParentSection({ sessionId, dismissOverlay }) {
    const directory = useWorkspaceDirectory()
    const host = directory.current
    const roster = useBotsData()
    const statuses = useSessionStatuses()
    const links = useSessionTreeLinks()
    const parentTreeLink = (links ?? []).find(row => row?.child === sessionId && row.parent && row.parent !== sessionId)
    const byId = typeof selectPanelCatalogIds === 'function'
      ? useSessionCatalog(
        catalog => {
          const candidateBot = host === 'local' && typeof botOfSession === 'function'
            ? botOfSession(roster, sessionId, catalog, links)
            : undefined
          const candidateIsPartnerMain = Boolean(
            candidateBot && candidateBot.main_session_id != null && String(candidateBot.main_session_id) === String(sessionId),
          )
          const candidateParentId = candidateIsPartnerMain
            ? null
            : (parentTreeLink?.parent ?? (candidateBot?.main_session_id && String(candidateBot.main_session_id) !== String(sessionId) ? candidateBot.main_session_id : null))
          if (!candidateParentId) {
            return selectPanelCatalogIds(catalog, sessionId ? [sessionId] : [], {
              ancestryIds: sessionId ? [sessionId] : [],
              links,
            })
          }
          const parentBot = host === 'local' && typeof botOfSession === 'function'
            ? (botOfSession(roster, candidateParentId, catalog, links) ?? candidateBot)
            : candidateBot
          const parentIsPartnerMain = Boolean(
            parentBot && parentBot.main_session_id != null && String(parentBot.main_session_id) === String(candidateParentId),
          )
          const descendantRoots = [candidateParentId]
          const botHomes = []
          if (parentIsPartnerMain && parentBot) {
            for (const s of parentBot.sessions ?? []) if (s?.id) descendantRoots.push(s.id)
            if (typeof parentBot.home === 'string' && parentBot.home) botHomes.push(parentBot.home)
          }
          return selectPanelCatalogIds(catalog, sessionId ? [sessionId, candidateParentId] : [candidateParentId], {
            ancestryIds: sessionId ? [sessionId] : [],
            descendantRoots,
            botHomes,
            links,
          })
        },
        samePanelCatalogSlice,
      )
      : useSessionCatalog()
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules(host ?? 'local') : null
    const paSummary = typeof usePaSummary === 'function' ? usePaSummary() : null
    const avatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary((host ?? 'local') === 'local') : null
    if (host !== 'local') return null
    const bot = typeof botOfSession === 'function' ? botOfSession(roster, sessionId, byId, links) : undefined
    const isPartnerMain = Boolean(bot && bot.main_session_id != null && String(bot.main_session_id) === String(sessionId))
    const parentInfo = typeof resolveChildParentSession === 'function'
      ? resolveChildParentSession({
        sessionId,
        host,
        bot,
        isPartnerMain,
        links,
        workspaceDirectory: directory,
        catalogById: byId,
        roster,
        paSummary,
        avatarRules: avatarRules?.rules,
        avatars: avatarLibrary?.avatars,
      })
      : (() => {
        const treeLink = (links ?? []).find(row => row?.child === sessionId && row.parent && row.parent !== sessionId)
        const parentId = treeLink?.parent || (bot && !isPartnerMain && bot.main_session_id && String(bot.main_session_id) !== String(sessionId) ? bot.main_session_id : null)
        if (!parentId) return null
        const parentIsPartnerMain = Boolean(bot && String(bot.main_session_id) === String(parentId))
        const name = parentIsPartnerMain && bot?.name ? bot.name : sessionRowTitle(parentId, byId, undefined)
        const profile = parentIsPartnerMain && bot?.avatar ? { type: bot.agent_type || 'custom', name, avatar: { id: bot.avatar } } : { type: 'custom', name }
        return { id: parentId, name, isPartnerMain: parentIsPartnerMain, bot: parentIsPartnerMain ? bot : null, profile }
      })()
    if (!parentInfo) return null
    const status = statuses.get(parentInfo.id)
    const dirSessions = directory.hosts?.find(item => item.id === host)?.sessions
    const dirRow = dirSessions?.find(item => String(item.id) === String(parentInfo.id))
    const isWorking = id => typeof sessionEntryWorking === 'function'
      ? sessionEntryWorking(id, statuses, byId, dirSessions)
      : (() => {
        const live = statuses?.get?.(id)
        if (live?.pendingInteraction) return true
        if (live && typeof live.running === 'boolean') return live.running
        const catalogRow = byId?.[id]
        if (catalogRow?.pendingInteraction) return true
        if (typeof catalogRow?.running === 'boolean') return catalogRow.running
        const row = dirSessions?.find?.(item => String(item?.id) === String(id))
        return Boolean(row?.pendingInteraction) || row?.running === true
      })()
    let parentReported
    if (parentInfo.isPartnerMain && parentInfo.bot) {
      const baseBotIds = typeof botLinkedSessionIds === 'function'
        ? botLinkedSessionIds(parentInfo.bot, byId, links)
        : [...new Set([parentInfo.id, ...(parentInfo.bot.sessions ?? []).map(row => row?.id), ...(links ?? []).filter(row => String(row?.parent) === String(parentInfo.id) && !row?.archived).map(row => row.child)].filter(Boolean))]
      const botIds = typeof collectPanelDescendantIds === 'function'
        ? collectPanelDescendantIds(byId, baseBotIds, links)
        : baseBotIds
      if (botIds.some(id => String(id) !== String(parentInfo.id) && isWorking(id))) parentReported = 'delegating'
    } else if (
      (typeof sessionHasWorkingDescendant === 'function'
        ? sessionHasWorkingDescendant(parentInfo.id, statuses, byId, links, dirSessions)
        : (links ?? []).some(row => String(row?.parent) === String(parentInfo.id) && row?.child && row.child !== row.parent && !row.archived && isWorking(row.child)))
      || (typeof collectPanelDescendantIds === 'function'
        && collectPanelDescendantIds(byId, [parentInfo.id], links).some(id => String(id) !== String(parentInfo.id) && isWorking(id)))
    ) {
      parentReported = 'delegating'
    }
    const state = panelAvatarState(parentReported, { pending: status?.pendingInteraction, running: status?.running ?? byId?.[parentInfo.id]?.running ?? dirRow?.running, unread: status?.completionUnread })
    const title = parentInfo.isPartnerMain ? parentInfo.name : parseSessionIntentTitle(parentInfo.name).cleanTitle
    return h(SessionPanelRow, {
      compact: true,
      onClick: () => {
        dismissOverlay?.()
        if (typeof seedSidebarSessionWallpaperHint === 'function') {
          const resolvedHint = typeof resolveSidebarSessionAvatarHint === 'function'
            ? resolveSidebarSessionAvatarHint({
              hostId: 'local',
              sessionId: parentInfo.id,
              row: dirRow,
              bot: parentInfo.bot ?? undefined,
              partnerMain: Boolean(parentInfo.isPartnerMain),
              directory,
              botsData: roster,
              avatarRules: avatarRules?.rules,
              avatars: avatarLibrary?.avatars,
            })
            : null
          const parentAvatarId = resolvedHint?.avatarId ?? parentInfo.profile?.avatar?.id ?? null
          seedSidebarSessionWallpaperHint('local', parentInfo.id, {
            ...(resolvedHint ?? {}),
            avatarId: parentAvatarId,
            partnerMain: Boolean(resolvedHint?.partnerMain || parentInfo.isPartnerMain),
            botId: resolvedHint?.botId ?? parentInfo.bot?.id ?? null,
            source: resolvedHint?.source ?? 'parent-section',
            rowKnown: Boolean(resolvedHint?.rowKnown || dirRow || parentAvatarId),
          })
        }
        void avatarContext?.get?.('uiWorkspace')?.openSession?.(parentInfo.id)
      },
      icon: parentInfo.bot?.kind === 'pa' && !parentInfo.profile?.avatar && typeof PaAvatar === 'function'
        ? h(PaAvatar, { avatar: null, size: 18, orb: true, compact: true })
        : h(AgentAvatar, { profile: parentInfo.profile, host: 'local', size: 18, status: state, compact: true }),
      hint: '所属父会话',
      label: title,
      detail: h('span', { className: 'kode-parent-return-tag' }, kodeT('↩ 返回')),
      detailTitle: '',
      preview: [title, kodeT('点击返回母会话')],
      actionLabel: kodeT('回到父会话「{name}」', { name: title }),
    })
  }
  /** P2: permission tier and archive state, read-only. Absent facts simply render nothing. */
  function SessionPolicySection({ sessionId }) {
    const directoryState = useWorkspaceDirectory(), host = directoryState.current
    const row = directoryState.hosts.find(item => item.id === host)?.sessions?.find(item => item.id === sessionId)
    const archived = directoryState.hosts.find(item => item.id === host)?.archivedSessionIds?.includes(sessionId) === true
    const permission = row?.permission_mode ?? row?.permissionMode ?? row?.projections?.values?.permissions?.currentValue
    if (!permission && !archived) return null
    return h(React.Fragment, null,
      permission && h(SessionPanelRow, { compact: true, icon: h(IconGaugeOutlineRegular, { size: 16 }), label: '会话权限',
        detail: h(SettingsTag, { tone: 'info' }, permission), detailTitle: '' }),
      archived && h(SessionPanelRow, { compact: true, icon: h(IconFolderCloseRegular, { size: 16 }), label: '会话归档',
        detail: h(SettingsTag, { tone: 'warning' }, '已归档'), detailTitle: '' }))
  }
  /** P2: the workspace / CLI skills this session can load, read-only. */
  function SessionSkillsSection({ sessionId, renderFactorySlot }) {
    const host = useWorkspaceDirectory().current
    const [state, setState] = useState({ key: '', rows: null, error: '' })
    const key = `${host}:${sessionId}`
    useEffect(() => {
      if (!sessionId) return
      const lifetime = new AbortController()
      void fetchHost(`${API}?session_id=${encodeURIComponent(sessionId)}&skills=1`, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]) }, host)
        .then(async response => {
          const value = response.ok ? await parseHostJson(response) : null
          if (!lifetime.signal.aborted) runPanelTransition(() => setState({ key, rows: value?.skills ?? [], error: response.ok ? '' : '技能暂不可用' }))
        })
        .catch(() => { if (!lifetime.signal.aborted) runPanelTransition(() => setState({ key, rows: [], error: '' })) })
      return () => lifetime.abort()
    }, [key, host, sessionId])
    const rows = state.key === key ? state.rows : null
    if (!rows?.length) return null
    return h(PanelList, { key, rows, renderFactorySlot, visibleLimit: 3, renderRow: row => h(SessionPanelRow, { key: row.slug ?? row.name, compact: true,
      icon: h(IconSkillOutlineRegular, { size: 16 }), label: row.name ?? row.slug, detail: row.description ?? row.slug, detailTitle: row.description ?? row.slug }) })
  }
  /** P2: the shared Kode memory entry, identical for partner and ordinary sessions. */
  function SessionSharedMemorySection({ dismissOverlay }) {
    const { data } = useMemorySummary()
    if (typeof openMemoryPage !== 'function') return null
    const pending = data?.stats?.pending ?? data?.pending?.length ?? 0
    const facts = data?.stats?.facts ?? 0
    const open = () => { dismissOverlay?.(); openMemoryPage() }
    return h(SessionPanelRow, { compact: true, onClick: open,
      icon: h(IconDatabaseOutlineRegular, { size: 16 }), label: '共享记忆',
      detail: h('span', { className: 'kode-panel-tag-cluster' },
        h(SettingsTag, { tone: 'kind' }, kodeT('{n} 生效', { n: facts })),
        pending > 0 && h(SettingsTag, { tone: 'warning' }, kodeT('{n} 待审', { n: pending }))), detailTitle: '',
      actionLabel: '打开共享记忆' })
  }
  function installSessionPanel(ctx) {
    const session = sessionId => ({ sessionId, sessions: ctx.sessions, slots: ctx.slots })
    ctx.slots.inject(CARD_ENVIRONMENT, function* () {
      yield ctx.slots.register({ name: CARD_ENVIRONMENT, id: 'kode-agent-profile', order: -10, inject: session }, props => h(AgentIdentity, { ...props, panel: true }))
    })
    wrapSlot(ctx, CARD_ENVIRONMENT, entry => entry.options.id === 'project',
      native => props => h(SessionProjectLocation, { ...props, native }))
    ctx.slots.inject(CARD_SECTIONS, function* () {
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-parent-session', order: 20, label: () => kodeT('所属父会话'), inject: session }, SessionParentSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-child-sessions', order: 30, label: () => kodeT('子会话'), inject: session }, SessionChildSessionsSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-bot-sessions', order: 40, label: () => kodeT('子任务与会话'), inject: session }, BotSessionsSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-bot-board', order: 50, label: () => kodeT('伙伴看板'), inject: session }, BotSessionBoardSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-bot-connectors', order: 60, label: () => kodeT('连接器'), inject: session }, BotSessionConnectorsSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-tapd-links', order: 60, label: () => 'TAPD', inject: session }, TapdSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-session-policy', order: 70, label: () => kodeT('权限与归档'), inject: session }, SessionPolicySection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-session-skills', order: 80, label: () => kodeT('工作区技能'), inject: session }, SessionSkillsSection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-review-links', order: 100, label: () => kodeT('代码评审'), inject: session },
        props => h(FallbackPanelSection, { ...props, nativeId: 'change-requests', component: SessionReviewLinks }))
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-child-agents', order: 200, label: () => 'Subagent', inject: session },
        props => h(FallbackPanelSection, { ...props, nativeId: 'subagents', component: NativeSubagentRows }))
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-shared-memory', order: 240, label: () => kodeT('共享记忆'), inject: session }, SessionSharedMemorySection)
      yield ctx.slots.register({ name: CARD_SECTIONS, id: 'kode-communication', order: 250, label: () => kodeT('会话通信'), inject: session }, KodeCommunication)
    })
    wrapSlot(ctx, CARD_SECTIONS, entry => entry.options.id === 'change-requests', native => props => h(React.Fragment, null,
      h(native, props), props.usePanel ? h(ForgeReviewLinks, props) : h(SessionReviewLinks, props)))
    wrapSlot(ctx, CARD_SECTIONS, entry => entry.options.id === 'subagents', native => props => h(React.Fragment, null,
      h(FilteredSubagentCatalog, { ...props, native }), h(NativeSubagentRows, props)))
    // Transition guard: Kode now owns the TAPD card (`kode-tapd-links`). If the legacy
    // `@palm-device/dsh-session-panel` plugin is still loaded, silence only its `palm-tapd-links`
    // slot so neither a duplicate card nor a second 120s metadata poll runs, while keeping
    // `palm-device-activity` and `palm-build-host` untouched.
    wrapSlot(ctx, CARD_SECTIONS, entry => entry.options.id === 'palm-tapd-links', () => () => null)
    wrapSlot(ctx, 'conversation.session.panel.section.actions', entry => entry.options.key === 'subagents',
      native => props => h(FilteredSubagentCatalog, { ...props, native }))
    ctx.slots.inject('conversation.session.panel.section.actions', function* () {
      yield ctx.slots.register({ name: 'conversation.session.panel.section.actions', key: 'kode-bot-sessions', inject: session }, PaBoardShortcut)
      yield ctx.slots.register({ name: 'conversation.session.panel.section.actions', key: 'kode-bot-board', inject: session }, BotSessionBoardAction)
      yield ctx.slots.register({ name: 'conversation.session.panel.section.actions', key: 'kode-bot-connectors', inject: session }, BotSessionConnectorsAction)
      yield ctx.slots.register({ name: 'conversation.session.panel.section.actions', key: 'kode-tapd-links', inject: session }, TapdFilterAction)
    })
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-handoff-dialog', inject: () => ({ sessions: ctx.sessions }) }, HandoffOverlay))
    ctx.slots.inject('conversation.session.header.actions', function* () {
      yield ctx.slots.register({ name: 'conversation.session.header.actions', id: 'kode-native-subagents', order: -110, inject: session }, legacyHeader(NativeSubagentActivity))
      yield ctx.slots.register({ name: 'conversation.session.header.actions', id: 'kode-partner-pa-collab', order: -95, inject: session }, legacyHeader(PartnerPaCollabAction))
      yield ctx.slots.register({ name: 'conversation.session.header.actions', id: 'kode-agent-identity', order: -100, inject: session }, legacyHeader(AgentIdentity))
      yield ctx.slots.register({ name: 'conversation.session.header.actions', id: 'kode-pa-privacy', order: 95, inject: session }, SessionPaPrivacyAction)
      yield ctx.slots.register({ name: 'conversation.session.header.actions', id: 'kode-handoff', order: 100, inject: session }, legacyHeader(HandoffAction))
    })
  }
  // Current partner's 24h PA collaboration pill. Zero rows mean zero UI.
  function PartnerPaCollabAction({ sessionId }) {
    const snapshot = typeof usePaSummary === 'function' ? usePaSummary() : null
    const [open, setOpen] = useState(false)
    const rows = typeof collectPaCollabTimeline === 'function' ? collectPaCollabTimeline(snapshot?.state) : []
    let botId = ''
    if (typeof useBotsData === 'function' && typeof botOfSession === 'function') {
      try { botId = String(botOfSession(useBotsData(), sessionId)?.id ?? '') } catch { botId = '' }
    }
    const own = botId ? rows.filter(row => row.botId === botId) : []
    if (!own.length) return null
    const counts = paCollabCounts(own)
    const tone = counts.inProgress > 0 ? 'active' : counts.returned > 0 ? 'returned' : ''
    const label = counts.inProgress > 0 ? kodeT('PA 进行中 · {n}', { n: counts.inProgress })
      : counts.returned > 0 ? kodeT('PA 打回补证') : kodeT('PA 协同 · {n}', { n: counts.total })
    return h('div', { className: 'kode-partner-pa-wrap' },
      h('button', {
        type: 'button', className: 'kode-partner-pa-pill', 'data-tone': tone,
        'aria-expanded': open, 'aria-label': label,
        onClick: () => setOpen(value => !value),
      }, h('span', { className: 'kode-pa-collab-tone', 'data-tone': tone }), h('span', null, label)),
      open && h('div', { className: 'kode-partner-pa-popover', role: 'dialog', 'aria-label': kodeT('PA 协同与回执') },
        h('div', { className: 'kode-partner-pa-popover-head' },
          h('strong', null, kodeT('PA 协同与回执')),
          h('button', { type: 'button', 'aria-label': kodeT('关闭'), onClick: () => setOpen(false) }, '×')),
        h(PaCollabTimelineList, {
          rows: own, limit: 12, footer: false,
          onOpen: row => {
            if (row.targetSessionId && typeof openBotChat === 'function') {
              void Promise.resolve(openBotChat(row.targetSessionId)).catch(() => {})
            }
            setOpen(false)
          },
        })))
  }
  function NativeSubagentDetails({ child, onClose }) {
    return h(Modal, { open: true, title: childTitle(child), closeLabel: '关闭', onClose, className: 'kode-subagent-dialog' },
      h('div', { className: 'kode-subagent-status' }, childStateDot(child), childStatusLabel(child),
        child.model && h('span', { className: 'kode-secondary' }, child.model)),
      child.task?.trim() && h('section', { className: 'kode-subagent-section' }, h('h4', null, '任务'), h(PanelMarkdown, { text: child.task })),
      h('section', { className: 'kode-subagent-section' }, h('h4', null, '已记录的输出'),
        child.output?.trim() ? h(PanelMarkdown, { text: child.output }) : h('p', { className: 'kode-config-note' }, '暂无输出记录。')))
  }
  function NativeSubagentActivity({ sessionId, useProjection }) {
    const children = useProjection('kodeNativeSubagents')
    const [open, setOpen] = useState(false), [selected, setSelected] = useState(null)
    useEffect(() => { setOpen(false); setSelected(null) }, [sessionId])
    const active = Object.values(children ?? {}).filter(child => child.status === 'running' || child.status === 'awaiting')
    const child = selected?.sessionId === sessionId ? children?.[selected.id] : undefined
    const state = active.some(child => child.status === 'awaiting') ? 'awaiting' : 'running'
    const label = state === 'awaiting'
      ? kodeT('{n} 个活跃 Subagent，有任务等待操作', { n: active.length })
      : kodeT('{n} 个活跃 Subagent', { n: active.length })
    return h(React.Fragment, null,
      active.length > 0 && h(Menu, {
        open, onClose: () => setOpen(false), portal: true,
        anchor: h('button', { type: 'button', className: 'kode-trigger kode-subagent-trigger', 'aria-label': label, title: label,
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(value => !value) },
        h(IconUsersOutlineRegular, { size: 16, 'aria-hidden': true }), active.length, childStateDot({ status: state })),
        items: active.map(child => ({ id: child.id, icon: childStateDot(child), label: h('span', { className: 'kode-subagent-menu-item' },
          h('span', null, childTitle(child)), h('small', { className: 'kode-secondary' }, childStatusLabel(child))) })),
        onSelect: id => { setOpen(false); setSelected({ sessionId, id }) },
      }),
      child && h(NativeSubagentDetails, { child, onClose: () => setSelected(null) }))
  }
  const nativeCatalogCache = new WeakMap()
  const nativeFilteredStateCache = new WeakMap()
  function hideLegacyNativeChildren(state) {
    let projectionsBySession = state.projectionsBySession
    if (!projectionsBySession) return state
    const cachedState = nativeFilteredStateCache.get(state)
    if (cachedState) return cachedState
    let cached = nativeCatalogCache.get(projectionsBySession)
    if (!cached) {
      for (const [id, snapshot] of Object.entries(state.projectionsBySession)) {
        const catalog = snapshot.values?.subagentCatalog
        if (!Array.isArray(catalog)) continue
        const entries = catalog.filter(child => child.mode !== 'external' || !child.id?.startsWith('kode-native:'))
        if (entries.length === catalog.length) continue
        if (projectionsBySession === state.projectionsBySession) projectionsBySession = { ...projectionsBySession }
        projectionsBySession[id] = { ...snapshot, values: { ...snapshot.values, subagentCatalog: entries } }
      }
      nativeCatalogCache.set(state.projectionsBySession, projectionsBySession)
      cached = projectionsBySession
    }
    const nextState = cached === state.projectionsBySession ? state : { ...state, projectionsBySession: cached }
    nativeFilteredStateCache.set(state, nextState)
    return nextState
  }
  function FilteredSubagentCatalog({ native, useSessions, ...props }) {
    const useFilteredSessions = React.useCallback((select, equal) => useSessions(state => select(hideLegacyNativeChildren(state)), equal), [useSessions])
    return h(native, { ...props, useSessions: useFilteredSessions })
  }
  function NativeSubagentTool({ block, useDisclosure, useProjection }) {
    const { expanded: open, setExpanded: setOpen } = useDisclosure()
    const [details, setDetails] = useState(false)
    const id = block.args.text('id'), title = block.args.text('title')
    const projected = useProjection('kodeNativeSubagents', state => state?.[id])
    const child = { name: title === id ? undefined : title, task: block.args.text('task'), ...projected }
    const name = childTitle(child)
    return h('section', { className: 'kode-message-tool', 'aria-label': `Subagent ${name}` },
      h('button', { type: 'button', className: 'kode-tool-heading', 'aria-expanded': open, onClick: () => setOpen(!open) },
        h(IconUsersOutlineRegular, { size: 14 }), h('span', { className: 'kode-tool-action' }, name),
        h('span', { className: 'kode-tool-summary' }, childStatusLabel(child)), childStateDot(child),
        h(IconChevronDownOutlineRegular, { size: 12, className: open ? 'kode-chevron-open' : '' })),
      open && h(React.Fragment, null,
        child.task && h('p', { className: 'kode-native-input' }, child.task),
        child.output && h(ConsoleOutput, { text: child.output }),
        h('div', { className: 'kode-tool-detail' }, h(Button, { variant: 'outline', onClick: () => setDetails(true) }, '查看 Subagent'))),
      details && h(NativeSubagentDetails, { child, onClose: () => setDetails(false) }))
  }
  const resolveKodeSessionTool = /* @resolveKodeSessionTool */ null
  const parseJsonObject = value => {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
    if (typeof value !== 'string') return null
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch { return null }
  }
  const argsViewFromObject = obj => {
    const data = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
    return {
      text: key => (Object.hasOwn(data, key) && typeof data[key] === 'string' ? data[key] : undefined),
      value: key => (Object.hasOwn(data, key) ? data[key] : undefined),
    }
  }
  const readMcpBlocksText = blocks => {
    if (!Array.isArray(blocks)) return ''
    return blocks
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
  }
  const serializeNativeOutput = value => {
    if (typeof value === 'string') return value
    if (value == null) return ''
    try { return JSON.stringify(value) } catch { return '' }
  }
  function unwrapNativeSessionTool(toolName, block) {
    if (typeof toolName !== 'string' || !block) return null
    const readArg = key => {
      const val = typeof block.args?.value === 'function' ? block.args.value(key) : undefined
      if (val !== undefined) return val
      if (typeof block.args?.text === 'function') return block.args.text(key)
      return block.args?.[key]
    }
    const matched = resolveKodeSessionTool(toolName, readArg)
    if (!matched) return null
    if (toolName !== 'kode_native_mcpToolCall' && toolName !== 'kode_native_commandExecution') {
      if (toolName.trim() === `kode_sessions_${matched}`) return null
      return { toolName: `kode_sessions_${matched}`, block }
    }
    const rawInput = parseJsonObject(readArg('input') ?? readArg('rawInput'))
    const rawArgsField = parseJsonObject(readArg('arguments'))
    const innerArgs = parseJsonObject(rawInput?.Arguments)
      ?? parseJsonObject(rawInput?.arguments)
      ?? rawArgsField
      ?? (rawInput && !rawInput.ToolName && !rawInput.ServerName ? rawInput : null)
      ?? {}
    const rawOut = textContent(block.content)
    const parsedOut = parseJsonObject(rawOut)
    let innerRaw = rawOut
    if (parsedOut) {
      if (parsedOut.result?.structuredContent !== undefined) {
        innerRaw = serializeNativeOutput(parsedOut.result.structuredContent)
      } else if (Array.isArray(parsedOut.result?.content)) {
        innerRaw = readMcpBlocksText(parsedOut.result.content)
      } else if (parsedOut.aggregatedOutput !== undefined) {
        innerRaw = serializeNativeOutput(parsedOut.aggregatedOutput)
      } else if (parsedOut.rawOutput !== undefined) {
        innerRaw = serializeNativeOutput(parsedOut.rawOutput)
      } else if (parsedOut.address || parsedOut.message || Array.isArray(parsedOut.sessions) || Array.isArray(parsedOut.events)) {
        innerRaw = rawOut
      } else if (parsedOut.status && parsedOut.type) {
        innerRaw = ''
      }
    }
    const isError = Boolean(block.isError || parsedOut?.isError || parsedOut?.status === 'failed' || parsedOut?.status === 'declined')
    return {
      toolName: `kode_sessions_${matched}`,
      block: {
        ...block,
        isError,
        args: argsViewFromObject(innerArgs),
        content: innerRaw ? [{ type: 'text', text: innerRaw }] : [],
      },
    }
  }
  function NativeOperationTool(props) {
    const { toolName, phase, block, useDisclosure } = props
    const { expanded: open, setExpanded: setOpen } = useDisclosure()
    const unwrapped = unwrapNativeSessionTool(toolName, block)
    if (unwrapped) return h(MessagingTool, { ...props, toolName: unwrapped.toolName, block: unwrapped.block })
    let input=block.args.value?.('input') ?? block.args.value?.('rawInput') ?? {}
    let output=textContent(block.content), result
    try{result=JSON.parse(output)}catch{}
    if(typeof input==='string'){try{input=JSON.parse(input)}catch{input={command:input}}}
    if(!Object.keys(input ?? {}).length)input=result?.input ?? result?.rawInput ?? {}
    const command=block.args.text('cmd') || block.args.text('command') || input?.command || input?.cmd
    const patch=block.args.text('patch')
    const editing=['apply_patch','kode_native_fileChange'].includes(toolName)
    const kind=block.args.text('kind'), nativeTitle=block.args.text('title')
    const title=editing?'修改文件':command||kind==='execute'||/^(terminal|bash)$/i.test(nativeTitle??'')?'执行命令':kind==='read'?'读取文件':kind==='search'?'搜索':nativeTitle||'Agent 操作'
    const preview=editing ? changedFileSummary({ path: block.args.text('path') || input?.file_path || input?.path, paths: block.args.value?.('paths'), changes: result?.changes ?? block.args.value?.('changes') ?? input?.changes, patch }) : command || block.args.text('path') || input?.file_path || input?.path || (nativeTitle!==title?nativeTitle:undefined) || block.args.text('reason')
    if(result?.aggregatedOutput!==undefined)output=result.aggregatedOutput
    if(editing){try{const value=JSON.parse(output);if(Array.isArray(value.changes))output=value.changes.map(change=>[change.path,change.diff].filter(Boolean).join('\n')).join('\n\n')}catch{/* A native patch result can also be ordinary text. */}}
    const label = block.isError ? '执行未完成' : command ? (phase === 'result' ? '已执行' : '正在执行') : editing ? (phase === 'result' ? '已修改' : '正在修改') : title
    const terminalLabels = { commandLine: n => kodeT('命令第 {n} 行', { n }), signal: value => kodeT('信号 {value}', { value }), exitCode: value => kodeT('退出码 {value}', { value }), noExitCode: '未提供退出码', running: '运行中', failed: '未完成', done: '已结束', copy: '复制', copied: '已复制', noOutput: '无输出', collapseAria: '收起输出', collapse: '收起', expandAria: n => kodeT('展开剩余 {n} 行', { n }), expand: n => kodeT('展开 {n} 行', { n }) }
    return h('section',{className:'kode-message-tool'},
      h('button',{type:'button',className:'kode-tool-heading','aria-expanded':open,onClick:()=>setOpen(!open)},h(editing ? IconEditOutlineRegular : IconApiOutlineRegular,{size:14}),h('span',{className:'kode-tool-action'},label),preview && h('span',{className:'kode-tool-summary',title:String(preview)},String(preview).split('\n')[0]),h(IconChevronDownOutlineRegular,{size:12,className:open?'kode-chevron-open':''})),
      open && (command ? h(TerminalBlock,{command,output:output || undefined,exitCode:result?.exitCode,running:phase!=='result',runStateDot:false,maxLines:24,labels:terminalLabels,className:'kode-tool-terminal'}) : h(React.Fragment,null,preview && h('code',{className:'kode-native-input'},preview),(output || (editing && patch)) && h(ConsoleOutput,{text:output || patch}))))
  }
  function ConsoleOutput({ text }) {
    const rows = [], pattern = /^```(?:console|shellsession|terminal|bash|sh|zsh)[^\S\r\n]*\r?\n[\s\S]*?^```[^\S\r\n]*$/gm
    let offset = 0, match
    while ((match = pattern.exec(text))) {
      if (match.index > offset) rows.push(h('pre', { className: 'kode-native-output', key: offset }, text.slice(offset, match.index)))
      rows.push(h('div', { className: 'kode-console-output', key: match.index }, h(MarkdownText, { text: match[0], labels: markdownLabels })))
      offset = pattern.lastIndex
    }
    if (offset < text.length) rows.push(h('pre', { className: 'kode-native-output', key: offset }, text.slice(offset)))
    return h(React.Fragment, null, ...rows)
  }
  const digestConversationNode = {
    kind: 'kode-auto-digest', target: 'chat',
    match: { 'plugin:kode/auto-digest': event => ({ id: String(event.seq), role: 'start' }) },
    start: (_context, match) => match.event,
    update: context => context.state,
    buildViewNode: ({ key, id, state }) => state ? {
      key, id, kind: 'kode-auto-digest', target: 'chat', anchorSeq: state.seq,
      location: { kind: 'session' }, visibility: 'visible', data: state.data,
    } : null,
  }
  function DigestCapsule({ node }) {
    const { trigger, reason, preview, energy, used, max } = node.data
    const submitted = reason === 'submitted'
    const globalQuota = ['daily_limit', 'quota_exceeded'].includes(reason)
    const text = submitted
      ? trigger === 'child_report' ? kodeT('已从子会话排障轨迹提炼 1 条待审经验') : kodeT('已提炼 1 条待审经验')
      : reason === 'duplicate' ? kodeT('已扫描子会话汇报，已有相似记忆')
        : reason === 'cooldown' ? kodeT('记忆总结正处于拒绝冷却期')
          : globalQuota ? Number.isFinite(used) && Number.isFinite(max)
            ? kodeT('滚动 24 小时配额已满（{used}/{max}）。审批待审记忆可立即释放配额。', { used, max })
            : kodeT('滚动 24 小时配额已满')
          : reason === 'session_quota_exceeded' ? kodeT('此会话的待审记忆已达上限（{used}/{max}）', { used, max })
            : reason === 'out_of_energy' ? Number.isFinite(energy)
              ? kodeT('自动总结能量不足（{energy}/15）', { energy: energy.toFixed(1) }) : kodeT('自动总结能量不足')
            : ['model_empty', 'low_confidence', 'low_signal'].includes(reason) ? kodeT('已扫描子会话汇报，未发现需新增的高置信排障规则')
              : kodeT('子会话汇报的记忆检查未完成')
    return h('div', { className: 'kode-digest-capsule', role: 'status' },
      h('span', null, h('span', { 'aria-hidden': true }, '✦ '), kodeT('自动总结记忆'), ' · ', text),
      submitted && preview && h('span', { className: 'kode-digest-preview', title: preview }, h(MemoryText, { value: preview })),
      (submitted || globalQuota || reason === 'session_quota_exceeded') && h('button', { type: 'button', className: 'kode-memory-session-link',
        onClick: () => openMemoryPage?.({ tab: 'pending' }) }, kodeT('打开审批')))
  }

  function RelayTrigger(props) {
    const slots = props.slots
    const subscribe = useCallback(fn => slots.subscribe('conversation.chat.node', fn), [slots])
    const getSnapshot = useCallback(() => slots.entries('conversation.chat.node'), [slots])
    const entries = useSyncExternalStore(subscribe, getSnapshot)
    const nameOf = useNames(props.sessions)
    const relay = parseRelay(props.node.data)
    if (relay) return h(RelayCard, { relay, time: props.node.data.time, nameOf, sessionId: props.sessionId, node: props.node, useChat: props.useChat, useProjection: props.useProjection })
    // Preserve the native presentation of schedules, goals, and other triggers.
    const original = entries.find(entry => entry.options.key === 'turn-trigger' && entry.component !== RelayTrigger)
    return original ? h(original.component, props) : null
  }
  function MessagingTool({ toolName, block, phase, useDisclosure, sessions, sessionId, useProjection }) {
    const { expanded: open, setExpanded: setOpen } = useDisclosure()
    const nameOf = useNames(sessions)
    const relays = useProjection?.('kodeSessionPanel', state => state?.relays)
    const args = block.args, content = args?.text('content') ?? '', target = [args?.text('node_id'), args?.text('session_id')].filter(Boolean).join('/')
    const raw = textContent(block.content)
    let result
    try { result = JSON.parse(raw) } catch {}
    const title = { kode_sessions_list: '查找会话', kode_sessions_create: '创建协作会话', kode_sessions_send: args?.text('in_reply_to') ? '回复会话' : '发送会话消息', kode_sessions_read: '读取会话消息', kode_sessions_wait: '等待会话回复' }[toolName]
    const msgStatus = typeof result?.message?.status === 'string' ? result.message.status : ''
    const status = block.isError ? '调用失败' : phase !== 'result' ? '进行中' : msgStatus ? (Object.hasOwn(deliveryStatusLabels, msgStatus) ? deliveryStatusLabels[msgStatus] : msgStatus) : result?.timed_out ? '暂未收到新消息' : '已返回'
    if (toolName === 'kode_sessions_send' && (target || block.isError)) {
      const targetNode = args?.text('node_id')?.trim() || undefined
      const targetSession = args?.text('session_id')?.trim() || undefined
      const resolvedPeer = typeof nameOf?.resolve === 'function'
        ? nameOf.resolve(targetNode, targetSession, { refreshOnMiss: !block.isError })
        : null
      const rawPeer = resolvedPeer ? resolvedPeer.name : nameOf(targetNode, targetSession)
      const t = typeof kodeT === 'function' ? kodeT : key => key
      const peerUnresolved = resolvedPeer
        ? !resolvedPeer.known
        : (rawPeer === '会话名称暂不可用' || rawPeer === t('会话名称暂不可用'))
      const errorText = [
        typeof result?.error === 'string' ? result.error : result?.error?.message,
        typeof result?.message === 'string' ? result.message : '',
        typeof raw === 'string' ? raw : '',
      ].filter(Boolean).join('\n')
      const invalidTarget = Boolean(block.isError && (!targetSession || !targetNode || isInvalidSendTargetError(errorText)))
      const canJumpPeer = !invalidTarget && !(block.isError && peerUnresolved)
      const targetSummary = targetSession
        ? (targetSession.length > 24 ? `${targetSession.slice(0, 20)}…` : targetSession)
        : target
      const peer = invalidTarget ? '无效目标会话' : rawPeer
      const peerTitle = invalidTarget
        ? (targetSummary ? `${t('无效目标会话')}（${targetSummary}）` : t('无效目标会话'))
        : undefined
      const peerAvatar = !invalidTarget && typeof nameOf?.avatar === 'function' ? nameOf.avatar(targetNode, targetSession) : null
      // Prefer the projected row (it carries later receipts and the answered flag); the call's own result is the fallback.
      const sentId = typeof result?.message?.id === 'string' && result.message.id.trim() ? result.message.id.trim() : undefined
      const sent = sentId && relays?.find(row => row.direction === 'sent' && row.id === sentId && row.nodeId === targetNode && row.sessionId === targetSession)
      const kind = sent ? relayKind(sent, relays) : args?.text('in_reply_to') ? 'replied' : 'sent'
      const outcome = block.isError ? { badge: 'fail', label: '未送达：通信未成功' } : phase !== 'result' ? {} : relayBadge(sent || { direction: 'sent', status: result?.message?.status }, kind)
      return h('section', { className: 'kode-relay', 'aria-label': title, 'data-kode-relay-id': sentId, 'data-open': open ? '' : undefined },
        // The send time is the bridge's created_at; a failed call has no result, so no time rather than the call's.
        h(RelayToggle, { peer: { direction: 'to', name: peer, title: peerTitle, canJump: canJumpPeer, avatar: peerAvatar, nodeId: targetNode, sessionId: invalidTarget ? undefined : targetSession }, time: relayTime(result?.message?.created_at, '发送于'), title: relayTitle({ title: args?.text('title') ?? result?.message?.title ?? relayTitlePrefix(content).title, replyTo: args?.text('in_reply_to') }), open, onToggle: () => setOpen(!open), kind, badge: outcome.badge, state: [relayKinds[kind].label, outcome.label].filter(Boolean).join('，') }),
        open && h('div', { className: 'kode-relay-detail' }, h(PanelMarkdown, { text: relayTitlePrefix(content).content, className: 'kode-relay-body' }), block.isError && h(Failure, { text: '通信未成功。' })),
      )
    }
    if (toolName === 'kode_sessions_create') {
      return h(CreateSessionRelay, { block, phase, args, raw, result, open, setOpen, nameOf, relays, label: title })
    }
    const eventRelayIds = Array.isArray(result?.events)
      ? [...new Set(result.events.map(event => (typeof event?.message?.id === 'string' ? event.message.id.trim() : '')).filter(Boolean))]
      : []
    return h('section', { className: 'kode-message-tool', 'data-kode-relay-ids': eventRelayIds.length ? eventRelayIds.join(' ') : undefined }, h('button', { type: 'button', className: 'kode-tool-heading', onClick: () => setOpen(!open), 'aria-expanded': open }, h(IconPaperPlaneOutlineRegular, { size: 14 }), h('span', null, title), h('span', { className: block.isError ? 'kode-error' : 'kode-secondary' }, status), h(IconChevronDownOutlineRegular, { size: 12 })),
      target && h('div', { className: 'kode-tool-target' }, kodeT('From {from}（当前） To {to}', { from: nameOf(undefined, sessionId), to: nameOf(args?.text('node_id'), args?.text('session_id')) })),
      open && h('div', { className: 'kode-tool-detail' }, block.isError && h(Failure, { text: '通信未成功。' }), Array.isArray(result?.sessions) && h('ul', null, ...result.sessions.map(s => h('li', { key: `${s.address.node_id}/${s.address.session_id}` }, nameOf(s.address.node_id, s.address.session_id)))), Array.isArray(result?.events) && h('div', null, ...result.events.map((event, index) => h('p', { key: index }, event.message?.content ?? event.content ?? '收到一条投递状态更新')))),
    )
  }
  function isInvalidSendTargetError(text) {
    if (typeof text !== 'string' || !text.trim()) return false
    if (/\bunknown\s+target\b/i.test(text)) return true
    if (/\bmissing\s+field\s+[`"']?(?:node_id|session_id)[`"']?/i.test(text)) return true
    if (/\binvalid\b[^\r\n]*\b(?:target|session|session_id|node_id)\b/i.test(text)) return true
    if (/Kode backend is missing\b[^\r\n]*\(HTTP 404\)/i.test(text)) return false
    if (/\b(?:target|session|recipient|peer|node)\b[^\r\n]*\b(?:not\s+found|does\s+not\s+exist|unregistered)\b/i.test(text)) return true
    if (/(?:^|[\s(])(?:HTTP\s*)?(?:400|404)(?:[\s):]|$)[^\r\n]*\b(?:target|session|session_id|node|node_id|recipient|peer|address)\b/i.test(text)) return true
    return false
  }
  const DELEGATION_PERMISSION_LABELS = Object.assign(Object.create(null), {
    plan: '只读审查',
    'read-only': '只读审查',
    default: '改动前询问',
    acceptEdits: '工作区可写',
    'workspace-write': '工作区可写',
    bypassPermissions: '完全访问',
    'danger-full-access': '完全访问',
  })
  function CreateSessionRelay({ block, phase, args, raw, result, open, setOpen, nameOf, relays, label = '创建协作会话' }) {
    const t = typeof kodeT === 'function' ? kodeT : (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(params, n) ? String(params[n]) : m)) : key
    const cleanText = value => (typeof value === 'string' ? value.trim() : '')
    const argText = key => cleanText(args?.text?.(key))
    const argValue = key => (typeof args?.value === 'function' ? args.value(key) : undefined)
    const isValidSid = sid => Boolean(
      sid
      && (typeof isValidSessionIdForRefresh === 'function'
        ? isValidSessionIdForRefresh(sid)
        : (!sid.startsWith('kode:notice:') && !['__proto__', 'constructor', 'prototype', 'toString', 'valueOf'].includes(sid))),
    )

    const rawNodeId = cleanText(result?.address?.node_id) || cleanText(result?.assignment?.target?.node_id)
    const rawSessionId = cleanText(result?.address?.session_id) || cleanText(result?.assignment?.target?.session_id)
    const targetNode = rawNodeId || undefined
    const targetSession = isValidSid(rawSessionId) ? rawSessionId : undefined

    const directorySnap = typeof namesStore === 'object' ? namesStore?.getSnapshot?.() : undefined
    const workspaceDirectory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const targetScope = typeof resolvePeerHostScope === 'function'
      ? resolvePeerHostScope(targetNode, { directory: directorySnap, workspaceDirectory })
      : {
        isLocalHost: !targetNode || targetNode === 'local' || targetNode === 'self',
        isCurrentHost: !targetNode || targetNode === 'self' || (directorySnap?.nodeId != null && targetNode === directorySnap.nodeId),
      }
    const targetIsLocal = targetScope.isLocalHost

    const isError = Boolean(block?.isError || result?.error)
    const rawError = cleanText(result?.error)
      || cleanText(result?.error?.message)
      || cleanText(result?.message)
      || (isError && typeof raw === 'string' && raw.trim() && !raw.trim().startsWith('{') ? raw.trim() : '')

    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const rosterBots = Array.isArray(roster?.bots) ? roster.bots : []
    const rosterAgents = Array.isArray(roster?.agents) ? roster.agents : []
    const botId = cleanText(result?.bot_id) || argText('bot_id')
    const roleId = cleanText(result?.role_id) || argText('role_id')
    const matchedBot = (botId && (!targetNode || targetIsLocal) && rosterBots.find(row => row && row.id === botId))
      || (targetSession && targetIsLocal && typeof botOfSession === 'function' ? botOfSession(roster, targetSession) : null)
      || null
    const rawAgent = cleanText(result?.agent) || argText('agent')
    const rawProfileId = cleanText(result?.profile_id)
    const matchedAgent = (rawAgent || rawProfileId)
      ? (rosterAgents.find(row => row && (
        (rawProfileId && row.profile_id === rawProfileId)
        || (rawAgent && (row.backend_key === rawAgent || row.profile_id === rawAgent || row.name === rawAgent))
      )) ?? (rawAgent ? rosterAgents.find(row => row && row.type === rawAgent) : null))
      : null
    const rawBotMode = cleanText(result?.bot_session_mode) || (result?.delivered_to_main === true ? 'main' : '') || argText('bot_session_mode')
    const isBot = Boolean(
      botId
      || result?.target_kind === 'bot'
      || rawBotMode
      || result?.delivered_to_main === true
      || (matchedBot && !roleId && !rawAgent && !argText('model') && !cleanText(result?.model)),
    )
    const botSessionMode = isBot ? (rawBotMode === 'main' ? 'main' : 'child') : ''
    const botLabel = cleanText(result?.bot_name) || cleanText(matchedBot?.name) || botId
    const agentName = cleanText(matchedAgent?.name) || rawAgent
    const modelName = cleanText(result?.model) || argText('model')
    const effort = cleanText(result?.reasoning_effort) || argText('reasoning_effort')

    const isPlaceholderTitle = value => {
      if (!value) return true
      return value === '会话名称暂不可用'
        || value === '未命名会话'
        || value === t('会话名称暂不可用')
        || value === t('未命名会话')
    }
    const treeLinks = typeof useSessionTreeLinks === 'function'
      ? useSessionTreeLinks()
      : (typeof sessionTreeStore === 'object' && Array.isArray(sessionTreeStore?.links) ? sessionTreeStore.links : [])
    const matchTreeChild = typeof matchesSessionTreeChild === 'function'
      ? matchesSessionTreeChild
      : (linkChild, sid) => linkChild != null && String(linkChild).trim() === sid
    const treeTitle = (() => {
      if (!targetSession || !targetIsLocal || !Array.isArray(treeLinks)) return ''
      const link = treeLinks.find(row => row && matchTreeChild(row.child, targetSession))
      const candidate = cleanText(link?.title)
      return candidate && !isPlaceholderTitle(candidate) && candidate !== targetSession && !/^session-[0-9a-f-]+$/i.test(candidate)
        ? candidate
        : ''
    })()

    const resolvedPeer = targetSession
      ? (typeof nameOf?.resolve === 'function'
        ? nameOf.resolve(targetNode, targetSession, { refreshOnMiss: !isError })
        : (typeof nameOf === 'function'
          ? (() => {
            const n = cleanText(nameOf(targetNode, targetSession))
            return { name: n, known: !isPlaceholderTitle(n), resolved: !isPlaceholderTitle(n) }
          })()
          : null))
      : null
    const resolvedPeerName = resolvedPeer?.resolved && !isPlaceholderTitle(resolvedPeer.name)
      ? cleanText(resolvedPeer.name)
      : ''

    const explicitTitle = argText('title') || cleanText(result?.title) || cleanText(result?.assignment?.title)
    const relayCardTitle = explicitTitle || treeTitle || resolvedPeerName || t('协作会话')
    const fallbackTarget = roleId || botLabel || agentName || modelName || treeTitle || (isError ? t('无效目标会话') : t('协作会话'))
    const peerName = resolvedPeerName || fallbackTarget
    const canJump = Boolean(!isError && targetSession && targetScope.isCurrentHost)

    const resolvedAvatar = !isError && targetSession && typeof nameOf?.avatar === 'function'
      ? nameOf.avatar(targetNode, targetSession)
      : null
    const fallbackAgentAvatar = (() => {
      if (resolvedAvatar || isError || matchedBot || (!matchedAgent && !rawAgent) || typeof panelAgentProfile !== 'function') return null
      const info = panelAgentProfile({
        agent: agentName,
        agent_id: matchedAgent?.profile_id || rawProfileId || rawAgent,
        agent_type: matchedAgent?.type,
      }, { agents: rosterAgents })
      const hasVisual = Boolean(info?.profile?.avatar?.id || info?.profile?.avatar?.url || info?.type || info?.profile?.monogram)
      return hasVisual ? { kind: 'agent', profile: info.profile, host: targetIsLocal ? 'local' : (workspaceDirectory?.current ?? 'local') } : null
    })()
    const peerAvatar = resolvedAvatar ?? (!isError && matchedBot ? { kind: 'bot', bot: matchedBot } : fallbackAgentAvatar)

    const assignmentId = cleanText(result?.assignment?.id) || undefined
    const matchesTarget = row => (!targetNode || !row.nodeId || row.nodeId === targetNode) && (!targetSession || !row.sessionId || row.sessionId === targetSession)
    const sent = assignmentId && Array.isArray(relays)
      ? relays.find(row => row && row.direction === 'sent' && row.id === assignmentId && matchesTarget(row))
      : undefined
    const hasReply = Boolean(
      sent?.answered
      || (assignmentId && Array.isArray(relays) && relays.some(row => row && row.direction === 'received' && row.replyTo === assignmentId && matchesTarget(row))),
    )
    const kind = sent
      ? relayKind(sent, relays)
      : hasReply
        ? 'answered'
        : (phase === 'result' && !isError && (assignmentId || targetSession) ? 'waiting' : 'sent')
    const assignmentStatus = cleanText(result?.assignment?.status)
    const outcome = isError
      ? { badge: 'fail', label: '未送达：通信未成功' }
      : phase !== 'result'
        ? {}
        : relayBadge(sent || { direction: 'sent', status: assignmentStatus }, kind)

    const rawCreatedAt = result?.assignment?.created_at ?? result?.created_at
    const safeCreatedAt = typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) && rawCreatedAt > 0 && rawCreatedAt <= 8.64e15 ? rawCreatedAt : undefined
    const time = safeCreatedAt ? relayTime(safeCreatedAt, '派发于') : undefined

    const rawPermission = result?.roleReadOnly === true
      ? 'plan'
      : (cleanText(result?.permission_mode) || cleanText(result?.permission) || argText('permission_mode') || argText('permission'))
    const permissionLabel = rawPermission && Object.hasOwn(DELEGATION_PERMISSION_LABELS, rawPermission)
      ? DELEGATION_PERMISSION_LABELS[rawPermission]
      : ''
    const argWorktree = argValue('worktree')
    const worktreeBranch = cleanText(result?.worktree?.branch)
      || (typeof argWorktree === 'object' && argWorktree && !Array.isArray(argWorktree) ? cleanText(argWorktree.branch) : '')
      || cleanText(argWorktree)
      || (result?.worktree === true || (typeof result?.worktree === 'object' && result.worktree !== null && !Array.isArray(result.worktree)) || argWorktree === true ? t('独立 worktree') : '')
    const metaParts = [
      ...(isBot
        ? [
          botLabel && t('伙伴 · {name}', { name: botLabel }),
          botSessionMode === 'main' ? t('主会话排队') : '',
        ]
        : [roleId && t('职责 · {name}', { name: roleId })]),
      agentName,
      modelName,
      effort,
      permissionLabel ? t(permissionLabel) : '',
      worktreeBranch ? `⎇ ${worktreeBranch}` : '',
    ].filter(Boolean)
    const metaSummary = metaParts.join(' · ')
    const taskText = argText('task')

    return h('section', {
      className: 'kode-relay',
      'aria-label': label,
      'data-kode-relay-id': assignmentId,
      'data-open': open ? '' : undefined,
    },
      h(RelayToggle, {
        peer: {
          direction: 'to',
          name: peerName,
          canJump,
          avatar: peerAvatar,
          nodeId: targetNode,
          sessionId: canJump ? targetSession : undefined,
        },
        time,
        title: relayCardTitle,
        open,
        onToggle: () => setOpen(!open),
        kind,
        icon: 'delegated',
        badge: outcome.badge,
        state: [relayKinds[kind].label, outcome.label].filter(Boolean).join('，'),
      }),
      open && h('div', { className: 'kode-relay-detail' },
        metaSummary && h('p', { className: 'kode-panel-meta' }, metaSummary),
        taskText && h(PanelMarkdown, { text: taskText, className: 'kode-relay-body' }),
        isError && h(Failure, { text: rawError || '通信未成功。' }),
      ),
    )
  }
  function SessionWorktreeStatus({ git, worktree, repository, host, expanded = false }) {
    const [busyAction, setBusyAction] = useState('')
    const [error, setError] = useState('')
    const [conflict, setConflict] = useState(null)
    if (!git?.root || (!expanded && !conflict && !error)) return null
    const triggerSyncPrimary = async repoPath => {
      if (!repoPath) return
      setBusyAction('sync'); setError(''); setConflict(null)
      try {
        const res = await runWorktreeAction({ action: 'sync-primary', repo_path: repoPath }, host)
        if (res?.synced === false) {
          if (res.conflicting_dirty_files?.length) {
            setConflict({ message: res.reason || '主目录存在冲突脏文件，无法自动同步：', files: res.conflicting_dirty_files })
          } else {
            setError(res.reason || '主目录暂未满足快进同步条件。')
          }
        }
      } catch (err) {
        if (err?.conflicting_dirty_files?.length) {
          setConflict({ message: err.message || '主目录存在冲突脏文件，无法自动同步：', files: err.conflicting_dirty_files })
        } else {
          setError(err.message || '同步主目录失败。')
        }
      } finally { setBusyAction('') }
    }
    if (git.kind === 'primary') {
      const drifted = Boolean(repository?.primary?.branch_drifted)
      const unsynced = repository?.primary?.unsynced_merged_count ?? 0
      if (!drifted && unsynced <= 0 && !conflict && !error) return null
      const expected = repository?.expected_branch || repository?.default_branch || '默认分支'
      const summary = [
        drifted ? kodeT('主目录偏离 {branch}', { branch: expected }) : '',
        unsynced > 0 ? kodeT('{n} 个已合入待同步', { n: unsynced }) : '',
      ].filter(Boolean).join(' · ')
      return h('div', { className: 'kode-panel-detail kode-branch-detail-nest kode-session-worktree-status', 'data-kind': 'primary' },
        h('div', { className: 'kode-session-worktree-bar' },
          summary && h('span', { className: 'kode-worktree-pill', 'data-tone': 'warning' }, summary),
          repository?.primary_path && h(Button, {
            size: 'sm',
            variant: 'outline',
            disabled: Boolean(busyAction),
            onClick: () => void triggerSyncPrimary(repository.primary_path),
          }, busyAction === 'sync' ? '同步中…' : '同步主目录')),
        h(WorktreeDirtyConflictNotice, { conflict }),
        error && h('p', { className: 'kode-error kode-worktree-error', role: 'alert' }, error))
    }
    const effectiveWt = worktree ?? {
      path: git.root,
      branch: git.branch,
      is_ephemeral_tmp: isEphemeralTmpPath(git.root),
    }
    const badges = describeWorktreeBadges(effectiveWt, { panel: true })
    const repoPath = repository?.primary_path ?? worktree?.primary_path ?? null
    const mrOnly = worktree?.merge_policy === 'mr_only'
    const showSyncPrimary = Boolean(repoPath) && (
      (isWorktreeMerged(worktree) && !worktree?.primary_synced && !mrOnly)
      || (repository?.primary?.unsynced_merged_count ?? 0) > 0
      || Boolean(repository?.primary?.branch_drifted)
    )
    const toggleMrOnly = async nextChecked => {
      if (!worktree?.path) return
      setBusyAction('policy'); setError('')
      try {
        await runWorktreeAction({
          action: 'policy',
          worktree_path: worktree.path,
          merge_policy: nextChecked ? 'mr_only' : 'sync_primary',
        }, host)
      } catch (err) {
        setError(err.message || '更新合回策略失败。')
      } finally { setBusyAction('') }
    }
    const compactPath = String(git.root).replace(/^\/(?:Users|home)\/[^/]+/, '~')
    return h('div', { className: 'kode-panel-detail kode-branch-detail-nest kode-session-worktree-status', 'data-kind': 'worktree' },
      h('div', { className: 'kode-session-worktree-badges' },
        h('span', { className: 'kode-worktree-pill', 'data-tone': 'neutral' }, '独立 worktree'),
        ...badges.map(badge => h('span', { key: badge.key, className: 'kode-worktree-pill', 'data-tone': badge.tone }, badge.label))),
      h('code', { className: 'kode-branch-detail-path', title: git.root }, compactPath),
      worktree && h('div', { className: 'kode-session-worktree-controls' },
        h('label', { className: 'kode-session-worktree-switch' },
          h('span', null, '只提 MR 不合入'),
          h('input', {
            type: 'checkbox',
            role: 'switch',
            checked: mrOnly,
            disabled: Boolean(busyAction),
            onChange: event => void toggleMrOnly(event.target.checked),
          })),
        showSyncPrimary && h(Button, {
          size: 'sm',
          variant: 'outline',
          disabled: Boolean(busyAction),
          onClick: () => void triggerSyncPrimary(repoPath),
        }, busyAction === 'sync' ? '同步中…' : '同步主目录')),
      h(WorktreeDirtyConflictNotice, { conflict }),
      error && h('p', { className: 'kode-error kode-worktree-error', role: 'alert' }, error))
  }
