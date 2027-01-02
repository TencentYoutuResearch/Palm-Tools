  // Orca-style multi-column Kanban board for bots: surfaces Needs You, Working,
  // Waiting / Planned, and Done directly on the main 伙伴 page and per-bot view.
  const KANBAN_COLUMNS = [
    { key: 'needs_user', label: '待你处理', tone: 'amber', empty: '暂无需要你确认或回复的事' },
    { key: 'in_progress', label: '进行中', tone: 'blue', empty: '目前没有正在执行的任务' },
    { key: 'waiting', label: '等待 / 计划', tone: 'slate', empty: '暂无排期或等待中的任务' },
    { key: 'done', label: '最近完成', tone: 'green', empty: '完成的任务和巡检会出现在这里' },
  ]

  function partnerBoardSummaries(bots, watchData, statuses, catalogById) {
    return (bots ?? []).map(bot => ({ bot, ...partnerStatus(bot, watchData, statuses, catalogById) }))
  }

  function columnPartnerAvatars(items, botsById, limit = 4) {
    const partners = [...new Set(items.map(item => item.bot))].map(id => botsById.get(id)).filter(Boolean)
    return { avatars: partners.slice(0, limit), overflow: Math.max(0, partners.length - limit) }
  }

  function PartnerBoardAvatarStack({ avatars, overflow, size, host }) {
    return h('span', { className: 'kode-partner-board-col-avatars', 'aria-hidden': true },
      ...avatars.map(bot => h('span', { key: bot.id, title: bot.name },
        h(BotAvatar, { bot, size, showStatus: false, host }))),
      overflow > 0 && h('span', { className: 'kode-partner-board-overflow' }, `+${overflow}`))
  }

  function PartnerBoardAvatarStrip({ summaries, botFilter, onFilter, onOpenBotChat, host }) {
    return h('div', { className: 'kode-partner-board-strip', role: 'toolbar', 'aria-label': kodeT('按伙伴筛选全局看板') },
      h('button', { type: 'button', className: 'kode-partner-board-filter', 'aria-pressed': botFilter === 'all', onClick: () => onFilter('all') },
        h(PartnerBoardAvatarStack, { avatars: summaries.slice(0, 3).map(row => row.bot), overflow: summaries.length - 3, size: 22, host }),
        kodeT('全部')),
      ...summaries.map(({ bot, attentionCount, unreadCount, inProgressCount, lastActiveAt }) => {
        const tone = attentionCount ? 'amber' : unreadCount ? 'brand' : 'blue'
        const count = attentionCount || unreadCount || inProgressCount
        const attention = kodeT('{n} 待处理', { n: attentionCount })
        const working = kodeT('{n} 进行', { n: inProgressCount })
        const chat = kodeT('打开 {name} 的主对话', { name: bot.name })
        return h('div', { key: bot.id, className: 'kode-partner-board-avatar-item' },
          h('button', { type: 'button', className: 'kode-partner-board-filter', 'aria-label': [bot.name, attention, working].join('，'),
            'aria-pressed': botFilter === bot.id, onClick: () => onFilter(bot.id) },
            h('span', { className: 'kode-partner-board-face' },
              h(BotAvatar, { bot, size: 36, showStatus: true, host }),
              count > 0 && h('span', { className: `kode-partner-board-badge is-${tone}` }, count)),
            h('span', { className: 'kode-partner-board-name', title: bot.name }, bot.name),
            h('span', { className: 'kode-partner-board-counts' },
              attentionCount || inProgressCount ? `${attention} · ${working}` : lastActiveAt ? shortTime(lastActiveAt) : kodeT('空闲'))),
          onOpenBotChat && h(KodeIconButton, {
            size: 'xs',
            icon: '↗',
            label: chat,
            className: 'kode-partner-board-chat-btn',
            onClick: () => onOpenBotChat(bot),
          }))
      }))
  }

  function KanbanCard({ item, bot, watch, showBot, ui, busy, onAct, readOnly = false, onFilter, host, onOpenSession, activityMeta = null, onCardOpen = null }) {
    const [note, setNote] = useState('')
    const [content, setContent] = useState(item.task?.payload?.content ?? '')
    const [confirmDelete, setConfirmDelete] = useState(false)
    const { task, run } = item
    const decisionSummary = typeof task?.payload?.decision_summary === 'string' ? task.payload.decision_summary.trim() : ''
    const decisionSupport = typeof task?.payload?.decision_support === 'string' ? task.payload.decision_support.trim() : ''
    // A plan keeps `kind: plan` after it is approved, so approval controls must follow its status, not its kind.
    const planPending = task?.kind === 'plan' && task.status === 'needs_user'
    const open = id => onOpenSession ? onOpenSession(id) : ui()?.openSession(id)
    const filterLabel = onFilter && bot && kodeT('筛选「{name}」的任务', { name: bot.name })
    const cardProps = (className, extra = {}) => ({
      className: activityMeta ? `kode-memory-card kode-activity-kanban-card ${className}` : className,
      ...(activityMeta?.tone ? { 'data-kind': activityMeta.tone } : {}),
      ...(onCardOpen ? {
        tabIndex: 0,
        onClick: event => {
          if (event.target?.closest?.('button,input,textarea,select,a,summary')) return
          onCardOpen()
        },
        onKeyDown: event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onCardOpen()
          }
        },
      } : {}),
      ...extra,
    })
    const actions = (...nodes) => {
      const visible = nodes.filter(Boolean)
      if (!visible.length) return null
      return activityMeta
        ? h('div', { className: 'kode-memory-card-footer' }, h('div', { className: 'kode-memory-actions' }, ...visible))
        : h('div', { className: 'kode-kanban-actions' }, ...visible)
    }
    const canRemove = !readOnly && !activityMeta && (task?.kind === 'task' || (task?.kind === 'plan' && !planPending))
    const removeControl = canRemove && !confirmDelete && h(KodeIconButton, {
      size: 'xs',
      danger: true,
      icon: typeof IconCloseOutlineRegular !== 'undefined' ? IconCloseOutlineRegular : '×',
      label: '删除任务',
      className: 'kode-task-remove',
      disabled: busy,
      onClick: () => setConfirmDelete(true),
    })
    const deleteConfirmBar = canRemove && confirmDelete && h(KodeInlineConfirm, {
      compact: true,
      danger: true,
      label: kodeT('删除任务「{name}」？', { name: task.title }),
      confirmText: kodeT('确认删除'),
      busy,
      onCancel: () => setConfirmDelete(false),
      onConfirm: () => { setConfirmDelete(false); void onAct({ action: 'task_delete', id: task.id }) },
    })
    const header = activityMeta
      ? h('div', { className: 'kode-memory-card-head' },
          showBot && bot && h('span', { className: 'kode-memory-scope' },
            h(BotAvatar, { bot, size: 16, showStatus: false, host }),
            h('span', null, kodeT('伙伴 · {name}', { name: bot.name }))),
          activityMeta.kind && h('span', { className: 'kode-memory-kind-pill', 'data-kind': activityMeta.kindTone || activityMeta.tone || 'preference' }, activityMeta.kind),
          activityMeta.state && h('span', { className: 'kode-memory-health-pill', 'data-health': activityMeta.stateTone || 'neutral' }, activityMeta.state),
          h('span', { className: 'kode-memory-meta' }, shortTime(item.time)))
      : h('div', { className: 'kode-kanban-card-head' },
          showBot && bot && h('span', { className: 'kode-kanban-who' },
            onFilter ? h('button', { type: 'button', className: 'kode-partner-board-card-filter', title: filterLabel, 'aria-label': filterLabel, onClick: () => onFilter(bot.id) },
              h(BotAvatar, { bot, size: 22, showStatus: false, host })) : h(BotAvatar, { bot, size: 18, showStatus: false }),
            h('span', null, bot.name)),
          h('span', { className: 'kode-kanban-time' }, shortTime(item.time)),
          removeControl)

    const workspaceInfo = task?.status === 'needs_user'
      ? (typeof extractWorkspaceAccessInfo === 'function'
        ? extractWorkspaceAccessInfo(task, bot?.name)
        : (task.payload?.workspace_access || task.kind === 'workspace_access' || task.requested_cwd
          ? { heading: task.title || kodeT('工作区权限申请') }
          : null))
      : null
    const liveStatus = task && typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(task) : null
    const targetSessionId = task && typeof resolveTaskSessionId === 'function'
      ? resolveTaskSessionId(task)
      : (task?.session_uuid ?? null)
    const displayTaskTitle = task && typeof resolveTaskSessionTitle === 'function'
      ? resolveTaskSessionTitle(task, task.title)
      : (task?.title || '')

    if (activityMeta) {
      const tags = Array.isArray(task?.payload?.tags)
        ? task.payload.tags.map(tag => String(tag ?? '').trim()).filter(Boolean).slice(0, 6)
        : []
      const activityFooter = (...nodes) => h('div', { className: 'kode-memory-card-footer' },
        tags.length > 0 && h('div', { className: 'kode-memory-tags' },
          ...tags.map((tag, index) => h(KodeTag, { key: index, size: 'xs', tone: 'neutral', className: 'kode-memory-tag' }, tag.startsWith('#') ? tag : `#${tag}`))),
        h('div', { className: 'kode-memory-actions' }, ...nodes.filter(Boolean)))
      const activityBody = content => h('div', { className: 'kode-memory-body kode-activity-body-block' }, content)
      const activityTitle = displayTaskTitle || task?.title || item.title || watch?.spec?.name || kodeT('关注任务')

      if (workspaceInfo) {
        return h('li', cardProps('kode-kanban-card is-plan'),
          header,
          h('strong', { className: 'kode-memory-title' }, workspaceInfo.heading),
          activityBody(h(WorkspaceAccessDetails, {
            access: task.payload?.workspace_access,
            task,
            botName: bot?.name,
            catalog: botsSnapshot.data?.workspaces,
          })),
          activityFooter(
            h(Button, {
              size: 'sm', variant: 'outline', disabled: busy,
              onClick: () => void onAct({ action: 'task_reject', id: task.id, note: '' }),
            }, kodeT('拒绝')),
            h(Button, {
              size: 'sm', variant: 'primary', disabled: busy,
              onClick: () => void onAct({ action: 'task_approve', id: task.id, note: '' }),
            }, kodeT('批准'))))
      }

      if (item.kind === 'plan') {
        const bodyNodes = []
        if (decisionSummary) bodyNodes.push(h('p', { key: 'summary', className: 'kode-activity-body-text' }, decisionSummary))
        if (task.detail && task.detail.trim() !== decisionSummary) {
          bodyNodes.push(h('p', { key: 'detail', className: 'kode-activity-body-text' }, task.detail))
        }
        return h('li', cardProps('kode-kanban-card is-plan'),
          header,
          h('strong', { className: 'kode-memory-title' }, activityTitle),
          bodyNodes.length > 0 && activityBody(bodyNodes),
          decisionSupport && h('p', { className: 'kode-memory-rationale' },
            h('strong', null, kodeT('支持：')), decisionSupport),
          activityFooter(
            h(Button, {
              size: 'sm', variant: 'outline', disabled: busy,
              onClick: () => void onAct({ action: 'task_reject', id: task.id, note: '' }),
            }, kodeT('不同意')),
            h(Button, {
              size: 'sm', variant: 'primary', disabled: busy,
              onClick: () => void onAct({ action: 'task_approve', id: task.id, note: '' }),
            }, kodeT('批准'))))
      }

      if (item.kind === 'outbound') {
        const content = String(task.payload?.content ?? '').trim()
        return h('li', cardProps('kode-kanban-card is-outbound'),
          header,
          h('strong', { className: 'kode-memory-title' }, activityTitle),
          (content || task.detail || task.reason) && activityBody(content || task.detail || task.reason),
          task.detail && task.detail.trim() !== content && h('p', { className: 'kode-memory-rationale' },
            h('strong', null, kodeT('背景：')), task.detail),
          activityFooter(
            h(Button, {
              size: 'sm', variant: 'outline', disabled: busy,
              onClick: () => void onAct({ action: 'task_reject', id: task.id, note: '' }),
            }, kodeT('不发')),
            h(Button, {
              size: 'sm', variant: 'primary', disabled: busy || !content,
              onClick: () => void onAct({ action: 'outbox_send', id: task.id, content }),
            }, kodeT('发送'))))
      }

      if (item.kind === 'run') {
        const summary = run.summary || item.summary || task?.detail || watch?.spec?.name || ''
        return h('li', cardProps('kode-kanban-card is-run'),
          header,
          h('strong', { className: 'kode-memory-title' }, activityTitle),
          summary && activityBody(h('p', { className: 'kode-activity-body-text' }, summary)),
          run.trigger && h('p', { className: 'kode-memory-rationale' },
            h('strong', null, kodeT('来源：')), run.trigger),
          activityFooter(
            run.session_uuid && h(Button, {
              size: 'sm', variant: 'primary',
              onClick: () => void open(run.session_uuid),
            }, kodeT('查看并处理'))))
      }

      const overview = decisionSummary || task.reason || task.detail
      return h('li', cardProps('kode-kanban-card', { 'data-status': task.status }),
        header,
        h('strong', { className: 'kode-memory-title' }, activityTitle),
        overview && activityBody(h('p', { className: 'kode-activity-body-text' }, overview)),
        decisionSupport && h('p', { className: 'kode-memory-rationale' },
          h('strong', null, kodeT('支持：')), decisionSupport),
        activityFooter(
          task.session_uuid && h(Button, {
            size: 'sm', variant: 'outline', disabled: busy,
            onClick: () => void open(task.session_uuid),
          }, kodeT('打开会话')),
          task.status === 'needs_user' && h(Button, {
            size: 'sm', variant: 'outline', disabled: busy,
            onClick: () => void onAct({ action: 'task_upsert', task: { id: task.id, status: 'done' } }),
          }, kodeT('标为完成')),
          task.status === 'needs_user' && h(Button, {
            size: 'sm', variant: 'primary', disabled: busy,
            onClick: () => void onAct({ action: 'task_upsert', task: { id: task.id, status: 'in_progress' } }),
          }, kodeT('继续'))))
    }

    if (workspaceInfo) {
      return h('li', cardProps('kode-kanban-card is-plan'), header,
        h(WorkspaceAccessDetails, { access: task.payload?.workspace_access, task, botName: bot?.name, catalog: botsSnapshot.data?.workspaces }),
        !readOnly && h(Input, { className: 'kode-inbox-note-input', 'aria-label': kodeT('补充意见（可选）'), placeholder: kodeT('补充意见（可选）'), value: note, disabled: busy, onChange: event => setNote(event.target.value) }),
        !readOnly && actions(
          activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note }) }, kodeT('拒绝')),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void onAct({ action: 'task_approve', id: task.id, note }) }, kodeT('批准')),
          !activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note }) }, kodeT('拒绝'))))
    }

    // An approved plan stays in the done column as history only: no approval controls.
    if (item.kind === 'plan' && !planPending) {
      return h('li', cardProps('kode-kanban-card is-plan', { 'data-status': task.status }),
        header,
        deleteConfirmBar,
        h('strong', { className: 'kode-kanban-title' }, task.title),
        task.reason && h('p', { className: 'kode-secondary kode-kanban-desc' }, task.reason))
    }

    if (item.kind === 'plan') {
      const overview = decisionSummary || task.detail
      const overviewClass = decisionSummary
        ? 'kode-secondary kode-kanban-desc is-explicit'
        : 'kode-secondary kode-kanban-desc'
      const steps = (task.payload?.steps ?? []).filter(step => !decisionSupport || String(step?.title ?? '').trim() !== decisionSupport)
      const background = decisionSummary ? String(task.detail ?? '').trim() : ''
      return h('li', cardProps('kode-kanban-card is-plan'),
        header,
        !activityMeta && h(KodeTag, { size: 'xs', tone: 'warning', style: { alignSelf: 'flex-start' } }, '计划待批准'),
        h('strong', { className: 'kode-kanban-title' }, task.title),
        overview && h('p', { className: overviewClass }, overview),
        decisionSupport && h('p', { className: 'kode-secondary kode-kanban-support' }, decisionSupport),
        background && h('details', { className: 'kode-kanban-background' },
          h('summary', null, '背景信息'),
          h('div', { className: 'kode-kanban-background-body' }, background)),
        steps.length > 0 && h('ol', { className: 'kode-kanban-steps' },
          ...steps.slice(0, 5).map((step, index) => h('li', { key: index }, step.title))),
        !readOnly && h(Input, { className: 'kode-inbox-note-input', 'aria-label': '补充意见（可选）', placeholder: '补充意见（可选）', value: note, disabled: busy, onChange: event => setNote(event.target.value) }),
        !readOnly && actions(
          activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note }) }, '不同意'),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void onAct({ action: 'task_approve', id: task.id, note }) }, '批准'),
          !activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note }) }, '不同意')))
    }

    if (item.kind === 'outbound') {
      return h('li', cardProps('kode-kanban-card is-outbound'),
        header,
        !activityMeta && h(KodeTag, { size: 'xs', tone: 'warning', style: { alignSelf: 'flex-start' } }, kodeT('待发送 · {name}', { name: task.payload?.chat_id || kodeT('企业微信') })),
        h(KodeTextarea, { className: 'kode-inbox-draft', rows: Math.min(6, Math.max(2, content.split('\n').length)), value: content, readOnly, disabled: busy, onChange: event => setContent(event.target.value) }),
        !readOnly && actions(
          activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note: content !== task.payload?.content ? '用户改过内容但决定不发' : '' }) }, '不发'),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy || !content.trim(), onClick: () => void onAct({ action: 'outbox_send', id: task.id, content }) }, '发送'),
          !activityMeta && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_reject', id: task.id, note: content !== task.payload?.content ? '用户改过内容但决定不发' : '' }) }, '不发')))
    }

    if (item.kind === 'run') {
      const running = ['starting', 'running'].includes(run.status)
      const needs = run.status === 'needs_user'
      const runTone = needs ? 'warning' : running ? 'info' : run.status === 'failed' ? 'danger' : 'success'
      return h('li', cardProps(`kode-kanban-card is-run${running ? ' is-live' : ''}`),
        header,
        !activityMeta && h(KodeTag, { size: 'xs', tone: runTone, style: { alignSelf: 'flex-start', gap: '5px' } },
          running && h('span', { className: 'kode-kanban-live-dot', 'aria-hidden': true }),
          needs ? '关注任务等你处理' : running ? '后台执行中' : run.status === 'failed' ? '执行异常' : '关注已完成'),
        h('strong', { className: 'kode-kanban-title' }, watch?.spec?.name ?? '关注任务'),
        run.summary && h('p', { className: 'kode-secondary kode-kanban-desc' }, run.summary),
        run.session_uuid && (activityMeta
          ? actions(h(Button, { size: 'sm', variant: 'primary', onClick: () => void open(run.session_uuid) }, needs ? '去处理' : '打开会话'))
          : h('div', { className: 'kode-kanban-actions' },
              h(Button, { size: 'sm', variant: needs ? 'primary' : 'ghost', onClick: () => void open(run.session_uuid) }, needs ? '去处理' : '打开会话'))))
    }

    // Standard task card
    const overview = decisionSummary || task.reason || task.detail
    const overviewClass = decisionSummary
      ? 'kode-secondary kode-kanban-desc is-explicit'
      : 'kode-secondary kode-kanban-desc'
    const liveTone = liveStatus?.tone === 'warn' ? 'warning' : liveStatus?.tone === 'ok' ? 'success' : liveStatus?.tone === 'accent' ? 'info' : 'neutral'
    return h('li', cardProps('kode-kanban-card', { 'data-status': task.status }),
      header,
      deleteConfirmBar,
      !activityMeta && liveStatus && h(KodeTag, { size: 'xs', tone: liveTone, 'data-live-status': liveStatus.kind, style: { alignSelf: 'flex-start' } }, liveStatus.label),
      !activityMeta && !liveStatus && task.status === 'waiting' && h(KodeTag, { size: 'xs', tone: 'neutral', style: { alignSelf: 'flex-start' } }, '等待中'),
      !activityMeta && !liveStatus && task.status === 'planned' && h(KodeTag, { size: 'xs', tone: 'neutral', style: { alignSelf: 'flex-start' } }, '计划中'),
      h('strong', { className: 'kode-kanban-title' }, displayTaskTitle || task.title),
      overview && h('p', { className: overviewClass }, overview),
      decisionSupport && h('p', { className: 'kode-secondary kode-kanban-support' }, decisionSupport),
      task.due && h(KodeTag, { size: 'xs', tone: task.due < Date.now() && !task.closed ? 'danger' : 'neutral', style: { alignSelf: 'flex-start' } }, kodeT('截止 {time}', { time: shortTime(task.due) })),
      h('div', { className: activityMeta ? 'kode-memory-card-footer' : 'kode-kanban-card-foot' },
        !readOnly && h(SelectField, { label: '状态', showLabel: false, value: task.status, options: TASK_STATUS_OPTIONS, disabled: busy, onChange: value => void onAct({ action: 'task_upsert', task: { id: task.id, status: value } }) }),
        h('div', { className: activityMeta ? 'kode-memory-actions' : 'kode-kanban-actions' },
          !readOnly && task.status === 'needs_user' && h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void onAct({ action: 'task_upsert', task: { id: task.id, status: 'in_progress' } }) }, '继续'),
          targetSessionId && h(Button, { size: 'sm', variant: 'ghost', onClick: () => void open(targetSessionId) }, onFilter && task.status === 'needs_user' ? '去处理' : kodeT('查看执行记录')))))
  }

  function BotsKanbanBoard({ data, ui, singleBot = null, variant = 'default', host = 'local',
    readOnly = host !== 'local', onOpenBotChat = null, onOpenSession, summaries, watchData }) {
    const watchState = useWatches()
    const global = variant === 'global' && !singleBot
    const [botFilter, setBotFilter] = useState(singleBot?.id ?? 'all')
    const [query, setQuery] = useState('')
    const [newTitle, setNewTitle] = useState('')
    const [newBotId, setNewBotId] = useState(() => singleBot?.id ?? data.bots[0]?.id ?? '')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    // A new task belongs to the filtered partner, else the first partner that exists. There is no default bot.
    useEffect(() => {
      if (singleBot) { setBotFilter(singleBot.id); setNewBotId(singleBot.id); return }
      if (botFilter !== 'all' && data.bots.some(row => row.id === botFilter)) { setNewBotId(botFilter); return }
      if (!data.bots.some(row => row.id === newBotId)) setNewBotId(data.bots[0]?.id ?? '')
    }, [singleBot?.id, botFilter, data.bots.length])

    const act = async body => {
      setBusy(true); setError('')
      try { await taskAct(body); return true }
      catch (failure) { setError(failure.message); return false }
      finally { setBusy(false) }
    }

    const addTask = async event => {
      event.preventDefault()
      if (readOnly) return
      const targetBot = singleBot?.id ?? (global ? activeBotId : null) ?? newBotId
      if (!newTitle.trim() || !targetBot) return
      if (await act({ action: 'task_upsert', task: { bot: targetBot, title: newTitle.trim() } })) setNewTitle('')
    }

    const watchesData = host === 'local' ? watchState.data : watchData
    const botsById = new Map(data.bots.map(row => [row.id, row]))
    const watchesById = new Map((watchesData?.watches ?? []).map(row => [row.id, row]))
    const activeBotId = singleBot?.id ?? (botsById.has(botFilter) ? botFilter : null)
    const toggleFilter = id => setBotFilter(id === activeBotId ? 'all' : id)
    const needle = query.trim().toLowerCase()

    const columns = { needs_user: [], in_progress: [], waiting: [], done: [] }
    if (watchesData) {
      const seenSessions = new Set()
      if (global) for (const task of watchesData.tasks ?? []) {
        if (task.status !== 'cancelled' && task.session_uuid) seenSessions.add(task.session_uuid)
      }
      for (const task of watchesData.tasks ?? []) {
        if (global && !botsById.has(task.bot)) continue
        if (activeBotId && task.bot !== activeBotId) continue
        if (task.status === 'cancelled') continue
        const botName = botsById.get(task.bot)?.name ?? ''
        const text = `${task.title ?? ''} ${task.reason ?? ''} ${task.detail ?? ''} ${task.payload?.decision_summary ?? ''} ${task.payload?.decision_support ?? ''} ${botName}`.toLowerCase()
        if (needle && !text.includes(needle)) continue
        if (task.session_uuid) seenSessions.add(task.session_uuid)
        const item = {
          key: `task:${task.id}`,
          kind: task.kind === 'plan' ? 'plan' : task.kind === 'outbound' ? 'outbound' : 'task',
          bot: task.bot,
          time: task.updated ?? task.created ?? 0,
          task,
        }
        if (task.status === 'needs_user') columns.needs_user.push(item)
        else if (task.status === 'in_progress') columns.in_progress.push(item)
        else if (task.status === 'waiting' || task.status === 'planned') columns.waiting.push(item)
        else if (task.status === 'done') columns.done.push(item)
      }
      for (const run of watchesData.runs ?? []) {
        if (global && !botsById.has(run.bot)) continue
        if (activeBotId && run.bot !== activeBotId) continue
        if (run.session_uuid && seenSessions.has(run.session_uuid)) continue
        const watch = watchesById.get(run.watch_id)
        const botName = botsById.get(run.bot)?.name ?? ''
        const text = `${watch?.spec?.name ?? ''} ${run.summary ?? ''} ${botName}`.toLowerCase()
        if (needle && !text.includes(needle)) continue
        const item = {
          key: `run:${run.id}`,
          kind: 'run',
          bot: run.bot,
          time: run.finished_at ?? run.started_at ?? 0,
          run,
          watch,
        }
        if (run.status === 'needs_user') columns.needs_user.push(item)
        else if (run.status === 'starting' || run.status === 'running') columns.in_progress.push(item)
        else if (run.status === 'done' || run.status === 'failed') columns.done.push(item)
      }
      for (const key of Object.keys(columns)) {
        columns[key].sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
      }
      columns.done = columns.done.slice(0, 12)
    }

    const totalOpen = columns.needs_user.length + columns.in_progress.length + columns.waiting.length
    if (!singleBot && !data.bots.length) return null

    const search = !singleBot && h('span', { className: 'kode-kanban-search-wrap', style: { flex: '0 1 240px', minWidth: '200px', display: 'inline-flex' } },
      h(KodeSearchInput, {
        size: 'sm',
        label: '搜索看板',
        placeholder: '筛选任务、伙伴或原因…',
        value: query,
        onChange: setQuery,
      }))
    const add = !readOnly && h('form', { className: 'kode-kanban-add', onSubmit: addTask },
        !singleBot && !(global && activeBotId) && data.bots.length > 1 && h(SelectField, {
          label: '指派给伙伴',
          showLabel: false,
          value: newBotId,
          options: data.bots.map(row => ({ value: row.id, label: row.name })),
          disabled: busy,
          onChange: setNewBotId,
        }),
        h('div', { className: 'kode-kanban-add-input', style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
          h('span', { style: { flex: '1 1 auto', minWidth: 0, display: 'grid' } },
            h(Input, {
              icon: h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true }),
              'aria-label': '新增看板任务',
              placeholder: singleBot ? kodeT('给 {name} 添加一项待办或跟踪任务…', { name: singleBot.name }) : kodeT('给 {name} 添加一项任务…', { name: botsById.get(newBotId)?.name ?? kodeT('伙伴') }),
              value: newTitle,
              disabled: busy,
              onChange: event => setNewTitle(event.target.value),
            })),
          h(Button, { type: 'submit', size: 'sm', variant: 'outline', disabled: busy || !newTitle.trim() || !(singleBot?.id || newBotId) }, '添加')))
    const colToneOf = tone => (tone === 'amber' ? 'warning' : tone === 'blue' ? 'info' : tone === 'green' ? 'success' : 'neutral')
    return h('section', {
      className: `kode-bots-section kode-kanban${singleBot ? ' is-single-bot' : ''}${global ? ' kode-partner-board' : ''}`,
      'data-device-scope': global ? (host === 'local' ? 'local' : 'remote') : undefined,
    },
      global && h(PartnerBoardAvatarStrip, {
        summaries: summaries ?? partnerBoardSummaries(data.bots, watchesData),
        botFilter: activeBotId ?? 'all', onFilter: toggleFilter, onOpenBotChat: readOnly ? null : onOpenBotChat, host,
      }),
      global && readOnly && host !== 'local' && h(KodeInlineAlert, { tone: 'info', text: kodeT('仅查看（远端主机）') }),
      global && h('div', { className: 'kode-partner-board-tools' }, search, add),
      !global && !singleBot && h('div', { className: 'kode-kanban-header' },
        h('div', null,
          h('h3', { className: 'kode-bots-section-title' }, totalOpen ? kodeT('伙伴看板 · {n} 进行/待办', { n: totalOpen }) : '伙伴看板')),
        search),
      !global && !singleBot && data.bots.length > 1 && h(KodeFilterChips, {
        className: 'kode-kanban-filters',
        label: '按伙伴筛选看板',
        value: botFilter,
        options: [
          { id: 'all', label: '全部伙伴' },
          ...data.bots.map(bot => {
            const count = (watchesData?.tasks ?? []).filter(t => t.bot === bot.id && !t.closed && t.status !== 'cancelled').length
            return {
              id: bot.id,
              label: h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                h(BotAvatar, { bot, size: 16, showStatus: false }),
                h('span', null, bot.name)),
              count: count > 0 ? count : undefined,
            }
          }),
        ],
        onChange: setBotFilter,
      }),
      !global && add,
      // First read: the four columns stand in place with "—" counts, so the board does not drop in below the composer.
      !watchesData && host === 'local' && !watchState.error && h('div', { className: 'kode-kanban-grid kode-skeleton', 'aria-busy': true },
        h(LoadingStatus, { label: '正在加载看板' }),
        ...KANBAN_COLUMNS.map(col => h('div', { key: col.key, className: `kode-kanban-col is-${col.tone}`, 'aria-hidden': true },
          h('div', { className: 'kode-kanban-col-head' }, h('span', { className: 'kode-kanban-col-dot' }), h('h4', null, col.label), h(KodeTag, { size: 'xs', mono: true, tone: colToneOf(col.tone), className: 'kode-kanban-col-count' }, '—')),
          h('p', { className: 'kode-kanban-empty' }, h(SkeletonBar, { width: '70%' }))))),
      watchesData && !watchesData.tasks && h(KodeBanner, { tone: 'warning', description: '当前 Kode 服务版本较旧，更新后即可使用完整看板功能。' }),
      (watchesData || (global && (host !== 'local' || watchState.error))) && h('div', { className: 'kode-kanban-grid' },
        ...KANBAN_COLUMNS.map(col => {
          const items = columns[col.key] ?? []
          return h('div', { key: col.key, className: `kode-kanban-col is-${col.tone}` },
            h('div', { className: 'kode-kanban-col-head' },
              h('span', { className: 'kode-kanban-col-dot', 'aria-hidden': true }),
              h('h4', null, col.label),
              h(KodeTag, { size: 'xs', mono: true, tone: colToneOf(col.tone), className: 'kode-kanban-col-count' }, items.length),
              global && items.length > 0 && h(PartnerBoardAvatarStack, { ...columnPartnerAvatars(items, botsById), size: 18, host })),
            items.length > 0
              ? h('ul', { className: 'kode-kanban-list' }, ...items.map(item => h(KanbanCard, {
                key: item.key,
                item,
                bot: botsById.get(item.bot),
                watch: item.watch,
                showBot: !singleBot && (global ? !activeBotId : botFilter === 'all'),
                ui, readOnly, host,
                onFilter: global ? toggleFilter : undefined,
                onOpenSession: global ? onOpenSession : undefined,
                busy,
                onAct: act,
              })))
              : h(KodeEmptyState, { compact: true, description: col.empty, className: 'kode-kanban-empty' }))
        })),
      h(KodeInlineAlert, { tone: 'error', text: error || (host === 'local' && watchState.error) }))
  }
