  // One pure source of truth for partner badges and counts. The sidebar, the
  // directory cards/popover and the global board all consume partnerStatus();
  // no React hooks, stores, i18n or network calls belong in this module.
  const PARTNER_PENDING_KINDS = ['approval', 'plan-review', 'question']
  const PARTNER_ACTIVE_RUN_STATUSES = ['starting', 'running']
  const PARTNER_BUSY_RUN_STATUSES = ['starting', 'running', 'needs_user']
  const PARTNER_WAITING_TASK_STATUSES = ['waiting', 'planned']
  const PARTNER_DONE_RUN_STATUSES = ['done', 'failed']

  /** Most recent activity across the bot's sessions, falling back to the roster's own stamp. */
  function botLastActiveAt(bot) {
    const stamps = [bot?.last_active_at, bot?.updated_at, ...(bot?.sessions ?? []).map(row => row?.last_active_at ?? row?.updated_at)]
      .map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0)
    return stamps.length ? Math.max(...stamps) : 0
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
    if (catalogById && typeof bot?.home === 'string' && bot.home) {
      const home = bot.home.replace(/\/+$/, '')
      for (const [id, row] of Object.entries(catalogById)) {
        if (!row || row.parentSessionId) continue
        const cwd = typeof row.cwd === 'string' ? row.cwd.replace(/\/+$/, '') : ''
        if (cwd && (cwd === home || cwd.startsWith(`${home}/`))) ids.push(id)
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
