  // One pure source of truth for partner badges and counts. The sidebar, the
  // directory cards/popover and the global board all consume partnerStatus();
  // no React hooks, stores, i18n or network calls belong in this module.
  const PARTNER_PENDING_KINDS = ['approval', 'plan-review', 'question']
  const PARTNER_ACTIVE_RUN_STATUSES = ['starting', 'running']
  const PARTNER_BUSY_RUN_STATUSES = ['starting', 'running', 'needs_user']
  const PARTNER_WAITING_TASK_STATUSES = ['waiting', 'planned']
  const PARTNER_DONE_RUN_STATUSES = ['done', 'failed']

  /** Normalize numeric or ISO timestamp values into positive epoch milliseconds. */
  function botTimestampMs(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0
    if (typeof value === 'string' && value.trim()) {
      const numeric = Number(value)
      if (Number.isFinite(numeric) && numeric > 0) return numeric
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    }
    return 0
  }

  /** Most recent activity across the bot's sessions, falling back to the roster's own stamp. */
  function botLastActiveAt(bot) {
    const stamps = [bot?.last_active_at, bot?.updated_at, ...(bot?.sessions ?? []).map(row => row?.last_active_at ?? row?.updated_at)]
      .map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0)
    return stamps.length ? Math.max(...stamps) : 0
  }

  const liveDirSessionsCache = new WeakMap()
  function resolveLiveDirSessions(dirSessions) {
    if (!dirSessions) return null
    if (dirSessions instanceof Map) return dirSessions
    if (!Array.isArray(dirSessions)) return dirSessions
    let map = liveDirSessionsCache.get(dirSessions)
    if (!map) {
      map = new Map()
      for (const row of dirSessions) {
        if (row?.id != null && !map.has(row.id)) map.set(row.id, row)
      }
      liveDirSessionsCache.set(dirSessions, map)
    }
    return map
  }

  /** Live activity timestamp combining roster stamps with catalog/directory session updatedAt. */
  function liveBotLastActiveAt(bot, catalogById, dirSessions) {
    let latest = botLastActiveAt(bot)
    const dirLookup = resolveLiveDirSessions(dirSessions)
    for (const id of botSessionIds(bot, catalogById)) {
      const catalogRow = catalogById?.[id]
      const dirRow = dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id]
      for (const candidate of [
        catalogRow?.updatedAt, catalogRow?.updated_at, catalogRow?.last_active_at,
        dirRow?.updatedAt, dirRow?.updated_at, dirRow?.last_active_at,
      ]) {
        const ms = botTimestampMs(candidate)
        if (ms > latest) latest = ms
      }
    }
    return latest
  }

  /** Status priority bucket: 1 = done/unread, 2 = awaiting/pending/attention, 3 = running/delegating/busy, 4 = idle. */
  function sidebarBotStatusBucket(state, status) {
    if (state === 'done' || (status?.unreadCount ?? 0) > 0) return 1
    if (state === 'awaiting' || (status?.pendingCount ?? 0) > 0 || (status?.attentionCount ?? 0) > 0) return 2
    if (state === 'running' || state === 'delegating' || Boolean(status?.busy)) return 3
    return 4
  }

  /** Unified sidebar sort across narrow rail, wide cards and wide compact rail.
   *  When opts.autoSort !== false (default):
   *    Bucket 0: pinned (pinned_at desc -> status bucket 1-4 -> live updatedAt desc -> rosterIndex)
   *    Bucket 1: done / unread
   *    Bucket 2: awaiting / pending / attention
   *    Bucket 3: running / delegating / busy
   *    Bucket 4: idle
   *    Within buckets 1-4: liveBotLastActiveAt desc -> rosterIndex asc.
   *  When opts.autoSort === false:
   *    Static order: pinned > pinned_at desc > rosterIndex asc.
   *  Optional opts.lockedIds freezes existing item positions during hover/focus. */
  function sortSidebarBots(bots, getEntry, opts = {}) {
    if (!Array.isArray(bots) || bots.length <= 1) return Array.isArray(bots) ? [...bots] : []
    const autoSort = opts?.autoSort !== false
    const catalogById = opts?.catalogById
    const dirSessions = opts?.dirSessions
    const decorated = bots.map((item, rosterIndex) => {
      const entry = typeof getEntry === 'function' ? (getEntry(item, rosterIndex) ?? {}) : {}
      const bot = entry.bot ?? item
      const status = entry.status
      const state = entry.state
      const pinned = bot?.pinned === true
      const statusBucket = autoSort ? sidebarBotStatusBucket(state, status) : 4
      const bucket = pinned ? 0 : (autoSort ? statusBucket : 1)
      const pinnedAt = pinned ? botTimestampMs(bot?.pinned_at) : 0
      const lastActiveAt = autoSort
        ? (typeof entry.lastActiveAt === 'number' && Number.isFinite(entry.lastActiveAt)
          ? entry.lastActiveAt
          : liveBotLastActiveAt(bot, catalogById, dirSessions))
        : 0
      return { item, id: bot?.id, bucket, statusBucket, pinnedAt, lastActiveAt, rosterIndex }
    })
    decorated.sort((a, b) => {
      if (a.bucket !== b.bucket) return a.bucket - b.bucket
      if (a.bucket === 0) {
        if (a.pinnedAt !== b.pinnedAt) return b.pinnedAt - a.pinnedAt
        if (!autoSort) return a.rosterIndex - b.rosterIndex
        if (a.statusBucket !== b.statusBucket) return a.statusBucket - b.statusBucket
      }
      if (autoSort && a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt - a.lastActiveAt
      return a.rosterIndex - b.rosterIndex
    })
    const lockedIds = opts?.lockedIds
    if (Array.isArray(lockedIds) && lockedIds.length > 0) {
      const byId = new Map()
      for (const row of decorated) {
        if (row.id != null && !byId.has(row.id)) byId.set(row.id, row.item)
      }
      const frozen = []
      const placed = new Set()
      for (const id of lockedIds) {
        if (byId.has(id) && !placed.has(id)) {
          frozen.push(byId.get(id))
          placed.add(id)
        }
      }
      for (const row of decorated) {
        if (!placed.has(row.id)) frozen.push(row.item)
      }
      return frozen
    }
    return decorated.map(row => row.item)
  }

  /** Everything waiting for you, across all bots: needs_user plans, drafted
   *  messages, tasks and runs. */
  function inboxItems(watches) {
    if (!watches) return []
    const tasks = (watches.tasks ?? []).filter(task => task.status === 'needs_user').map(task => ({ key: task.id, kind: task.kind, bot: task.bot, time: task.updated, task }))
    const runs = (watches.runs ?? []).filter(run => run.status === 'needs_user').map(run => ({ key: run.id, kind: 'run', bot: run.bot, time: run.started, run }))
    return [...tasks, ...runs].sort((a, b) => b.time - a.time)
  }

  /** Explicit unread bot notifications, only when the roster or the notification
   *  feed carries an unread field. A child session finishing on its own never
   *  raises a badge. */
  function explicitUnread(value) {
    const count = Number(value)
    return Number.isFinite(count) && count > 0 ? count : 0
  }
  function botNotificationUnread(bot, watches) {
    return Math.max(
      explicitUnread(bot?.notification_unread),
      explicitUnread(bot?.unread_notifications),
      explicitUnread(watches?.notification_unread?.[bot?.id]),
      explicitUnread(watches?.unread_notifications?.[bot?.id]),
    )
  }

  function botSessionIds(bot, catalogById) {
    const ids = [bot?.main_session_id, ...(bot?.sessions ?? []).map(row => row.id)].filter(Boolean)
    if (catalogById && typeof catalogById === 'object' && typeof bot?.home === 'string' && bot.home) {
      const home = bot.home.replace(/\/+$/, '')
      if (home) {
        const cache = botSessionIds._cwdIndexCache ??= new WeakMap()
        let index = cache.get(catalogById)
        if (!index) {
          const roots = []
          for (const [id, row] of Object.entries(catalogById)) {
            if (!row || row.parentSessionId) continue
            const rawCwd = row.cwd
            const cwd = typeof rawCwd === 'string' ? rawCwd.replace(/\/+$/, '') : ''
            if (cwd) roots.push([id, cwd])
          }
          index = { roots, byHome: new Map() }
          cache.set(catalogById, index)
        }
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
        for (let i = 0; i < matched.length; i++) ids.push(matched[i])
      }
    }
    return [...new Set(ids)]
  }
  /** Sessions waiting on you (approval, plan review, question), main first. */
  function botPendingSessions(bot, statuses, catalogById) {
    const ids = botSessionIds(bot, catalogById)
    return ids.map(id => ({ id, kind: statuses?.get?.(id)?.pendingInteraction?.kind })).filter(row => PARTNER_PENDING_KINDS.includes(row.kind))
  }

  // One session can appear as a needs_user task, a needs_user run and a live
  // pending session at once; every view counts it exactly once by this key.
  function partnerAttentionKey(item) {
    return item.task?.session_uuid || item.run?.session_uuid || `${item.run ? 'run' : 'task'}:${item.key}`
  }

  /** The single status snapshot for one bot. All three partner views read
   *  these numbers instead of combining inbox/unread/pending facts themselves. */
  function partnerStatus(bot, watchData, statuses, catalogById) {
    const tasks = (watchData?.tasks ?? []).filter(task => task?.bot === bot?.id && task.status !== 'cancelled')
    const runs = (watchData?.runs ?? []).filter(run => run?.bot === bot?.id)
    const sessions = new Set(tasks.map(task => task.session_uuid).filter(Boolean))
    const attention = new Set(inboxItems(watchData).filter(item => item.bot === bot?.id).map(partnerAttentionKey))
    const pendingSessions = botPendingSessions(bot, statuses, catalogById)
    for (const pending of pendingSessions) attention.add(pending.id)
    const notificationUnread = botNotificationUnread(bot, watchData)
    const unseenCount = explicitUnread(watchData?.unseen?.[bot?.id])
    // A run that a task already represents must not add a second card or count.
    const uncovered = run => !run.session_uuid || !sessions.has(run.session_uuid)
    return {
      attentionCount: attention.size,
      pendingSessions,
      pendingCount: pendingSessions.length,
      pendingKind: pendingSessions[0]?.kind,
      notificationUnread,
      unseenCount,
      unreadCount: Math.max(notificationUnread, unseenCount),
      inProgressCount: tasks.filter(task => task.status === 'in_progress').length +
        runs.filter(run => PARTNER_ACTIVE_RUN_STATUSES.includes(run.status) && uncovered(run)).length,
      waitingCount: tasks.filter(task => PARTNER_WAITING_TASK_STATUSES.includes(task.status)).length,
      doneCount: tasks.filter(task => task.status === 'done').length +
        runs.filter(run => PARTNER_DONE_RUN_STATUSES.includes(run.status) && uncovered(run)).length,
      lastActiveAt: botLastActiveAt(bot),
      busy: runs.some(run => PARTNER_BUSY_RUN_STATUSES.includes(run.status)),
    }
  }

  function isGenericPaSessionTitle(title) {
    const text = String(title ?? '').trim()
    if (!text) return true
    if (/^PA\s*[·:：\-–—]\s*/i.test(text)) return true
    if (/^(?:task|session|req)[-_][0-9a-f-]{8,}$/i.test(text)) return true
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return true
    return false
  }

  function cleanTaskDisplayText(value) {
    return String(value ?? '')
      .replace(/\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b/gi, '')
      .replace(/^\s*请只读核对\s*[:：]?\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function resolveTaskSessionTitle(task, fallback = '') {
    if (!task || typeof task !== 'object') return cleanTaskDisplayText(fallback)
    const candidates = [
      task.title,
      task.task_title,
      task.session_title,
      task.payload?.session_title,
      task.payload?.title,
      task.label,
      task.summary,
      fallback,
    ].map(cleanTaskDisplayText).filter(Boolean)
    const specific = candidates.find(item => !isGenericPaSessionTitle(item))
    return specific || candidates[0] || ''
  }

  function resolveTaskSessionId(task) {
    if (!task || typeof task !== 'object') return null
    for (const candidate of [
      task.session_uuid,
      task.target_session_uuid,
      task.messaging_session_id,
      task.target_session_id,
      task.session_id,
      task.payload?.session_uuid,
      task.payload?.session_id,
    ]) {
      if (candidate != null && String(candidate).trim()) return String(candidate).trim()
    }
    return null
  }

  function extractPathBasename(rawPath) {
    const text = String(rawPath ?? '').trim().replace(/[\\/]+$/, '')
    if (!text) return ''
    const parts = text.split(/[\\/]/).filter(Boolean)
    return parts.at(-1) || text
  }

  function extractRequestedCwd(item) {
    if (!item || typeof item !== 'object') return ''
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {}
    const data = item.data && typeof item.data === 'object' ? item.data : {}
    const dataPayload = data.payload && typeof data.payload === 'object' ? data.payload : {}
    const access = payload.workspace_access ?? dataPayload.workspace_access ?? data.workspace_access ?? item.workspace_access
    const candidates = [
      item.requested_cwd,
      payload.requested_cwd,
      data.requested_cwd,
      dataPayload.requested_cwd,
      Array.isArray(access?.requested) ? access.requested[0] : access?.requested,
      access?.requested_cwd,
      access?.cwd,
      access?.path,
    ]
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return ''
  }

  function extractWorkspaceAccessInfo(item, botName = '') {
    if (!item || typeof item !== 'object') return null
    const task = item.task && typeof item.task === 'object' ? item.task : item
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    const data = item.data && typeof item.data === 'object' ? item.data : {}
    const dataPayload = data.payload && typeof data.payload === 'object' ? data.payload : {}
    const access = payload.workspace_access ?? dataPayload.workspace_access ?? data.workspace_access ?? task.workspace_access ?? null
    const requestedCwd = extractRequestedCwd(task) || extractRequestedCwd(item)
    const kind = String(task.kind ?? item.kind ?? data.kind ?? payload.kind ?? data.category ?? '').trim().toLowerCase()
    const status = String(task.status ?? item.status ?? data.status ?? '').trim().toLowerCase()
    const isWorkspaceKind = kind === 'workspace_access' || kind === 'workspace' || kind === 'bot_workspaces_propose'
    if (!access && !isWorkspaceKind && !(requestedCwd && (!status || status === 'needs_user' || status === 'pending'))) {
      return null
    }
    const pathList = []
    const pushPath = value => {
      if (typeof value === 'string' && value.trim() && !pathList.includes(value.trim())) pathList.push(value.trim())
    }
    if (Array.isArray(access?.requested)) access.requested.forEach(pushPath)
    else pushPath(access?.requested)
    pushPath(access?.requested_cwd)
    pushPath(access?.cwd)
    pushPath(access?.path)
    pushPath(requestedCwd)
    const partnerName = String(
      botName
      || task.bot_name
      || item.bot?.name
      || data.bot_name
      || data.partner_name
      || access?.bot_name
      || task.bot
      || data.bot
      || '伙伴',
    ).trim()
    const primaryPath = pathList[0] || ''
    const dirName = extractPathBasename(primaryPath)
    const reason = String(access?.reason ?? task.reason ?? payload.reason ?? data.reason ?? task.detail ?? '').trim()
    const action = String(access?.action ?? 'add').trim()
    return {
      partnerName,
      paths: pathList,
      primaryPath,
      dirName,
      reason,
      action,
      prev: Array.isArray(access?.prev) ? access.prev.filter(Boolean) : [],
      next: Array.isArray(access?.next) ? access.next.filter(Boolean) : [],
      gitUrl: typeof access?.git_url === 'string' ? access.git_url.trim() : '',
      name: typeof access?.name === 'string' ? access.name.trim() : '',
      heading: primaryPath
        ? `授权伙伴「${partnerName}」访问目录 ${primaryPath}`
        : `授权伙伴「${partnerName}」访问工作区`,
    }
  }

  function formatTaskLiveSubstatus(task, now = Date.now()) {
    if (!task || typeof task !== 'object') return null
    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {}
    const status = String(task.status ?? '').trim().toLowerCase()
    const requestedCwd = extractRequestedCwd(task)
    const runningTool = task.running_tool ?? payload.running_tool ?? null
    const toolName = typeof runningTool === 'string'
      ? runningTool.trim()
      : String(runningTool?.name ?? runningTool?.tool_name ?? runningTool?.tool ?? '').trim()
    const asked = task.asked ?? payload.asked ?? null
    const askedTarget = typeof asked === 'string'
      ? asked.trim()
      : String(asked?.tool ?? asked?.name ?? asked?.title ?? '').trim()
    const waiting = task.waiting_for_someone ?? payload.waiting_for_someone ?? null
    const waitingTarget = typeof waiting === 'string'
      ? waiting.trim()
      : String(waiting?.tool ?? waiting?.name ?? waiting?.who ?? '').trim()

    if (status === 'done' || status === 'completed') {
      return { label: '已完成', tone: 'ok', kind: 'done' }
    }
    if (requestedCwd && (status === 'needs_user' || status === 'pending' || !status)) {
      const dirName = extractPathBasename(requestedCwd)
      return { label: dirName ? `等待确认 · ${dirName}` : '等待确认 · 目录授权', tone: 'warn', kind: 'workspace_access', dirName, requestedCwd }
    }
    if (asked || waiting || status === 'needs_user' || status === 'decision') {
      const target = extractPathBasename(requestedCwd) || askedTarget || waitingTarget || toolName
      return { label: target ? `等待确认 · ${target}` : '等待确认', tone: 'warn', kind: 'needs_user', toolName: target }
    }
    if (runningTool) {
      let elapsedSecs = Number(runningTool?.elapsed_secs)
      if (!Number.isFinite(elapsedSecs) || elapsedSecs < 0) {
        const startedMs = botTimestampMs(runningTool?.started_at_ms ?? task.started_at_ms ?? payload.started_at_ms)
        elapsedSecs = startedMs > 0 ? Math.max(0, Math.floor((now - startedMs) / 1000)) : NaN
      }
      if (Number.isFinite(elapsedSecs) && elapsedSecs >= 60) {
        const mins = Math.floor(elapsedSecs / 60)
        return { label: `命令已运行 ${mins}m`, tone: 'accent', kind: 'running_tool', elapsedMinutes: mins, toolName }
      }
      if (Number.isFinite(elapsedSecs) && elapsedSecs > 0) {
        return { label: toolName ? `运行中 · ${toolName} (${Math.floor(elapsedSecs)}s)` : `命令已运行 ${Math.floor(elapsedSecs)}s`, tone: 'accent', kind: 'running_tool', toolName }
      }
      if (toolName) {
        return { label: `运行中 · ${toolName}`, tone: 'accent', kind: 'running_tool', toolName }
      }
    }
    if (['running', 'in_progress', 'working', 'contacting', 'busy', 'starting'].includes(status)) {
      const startedMs = botTimestampMs(task.started_at_ms ?? payload.started_at_ms)
      if (startedMs > 0 && now - startedMs >= 60_000) {
        const mins = Math.floor((now - startedMs) / 60_000)
        return { label: `命令已运行 ${mins}m`, tone: 'accent', kind: 'running', elapsedMinutes: mins }
      }
      return { label: '进行中', tone: 'accent', kind: 'running' }
    }
    return null
  }
