  function installProposalInboxStyles(ctx) {
    const style = document.createElement('style')
    style.textContent = `
.kode-inbox{flex:none;padding:4px 8px}
.kode-inbox-trigger,.kode-inbox-drawer header button{display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border:1px solid var(--dsw-alias-label-tertiary);border-radius:6px;color:inherit;background:transparent;cursor:pointer}
.kode-inbox[data-compact=true] .kode-inbox-trigger{position:relative;justify-content:center;width:32px;height:32px;padding:0}
.kode-inbox[data-compact=true] .kode-inbox-badge{position:absolute;top:-4px;inset-inline-end:-4px;font-size:10px;line-height:15px;padding:0 4px}
.kode-inbox-badge{border-radius:10px;padding:0 6px;background:#bf303e;color:white;font-variant-numeric:tabular-nums}
.kode-inbox-drawer{box-sizing:border-box;inset:12px auto auto 12px;margin:0;width:min(480px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:14px;border:1px solid var(--dsw-alias-label-tertiary);border-radius:12px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);overflow-wrap:anywhere}
.kode-inbox-drawer::backdrop{background:#0005}
.kode-inbox-drawer header{display:flex;justify-content:space-between;align-items:center;gap:8px}
.kode-inbox-drawer article{display:grid;gap:8px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-label-tertiary)}
.kode-inbox-drawer article :is(h3,p,ul,ol){margin:0}
.kode-inbox-drawer article :is(ul,ol){padding-inline-start:20px}
.kode-inbox-tags,.kode-inbox-actions{display:flex;flex-wrap:wrap;gap:6px}
.kode-inbox-tags>span{padding:1px 6px;border:1px solid var(--dsw-alias-label-tertiary);border-radius:6px}
`
    document.head.append(style)
    ctx.effect(() => () => style.remove(), 'kode.proposal-inbox-styles')
  }

  function waitingInboxTasks(tasks = []) {
    return tasks.filter(task => task.status === 'needs_user' && ['proposal', 'plan', 'task'].includes(task.kind))
      .sort((first, second) => (second.updated ?? 0) - (first.updated ?? 0))
  }

  function inboxReviewRequest(task, action) {
    return action === 'upsert'
      ? { action: 'task_upsert', task: { id: task.id, status: 'in_progress' } }
      : { action: 'task_' + action, id: task.id }
  }

  function ProposalInbox({ wide, openSession }) {
    const { data, error: loadError } = useWatches()
    const { data: roster } = useBots()
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState(null)
    const [reviewed, setReviewed] = useState(null)
    const drawer = useRef(null)
    const title = kodeT('提案与待办收件箱')
    const tasks = waitingInboxTasks(data?.tasks).filter(task => task !== reviewed)
    const proposalActions = [
      ['approve_once', kodeT('批准本次')],
      ['draft_worktree', kodeT('开 worktree 草稿')],
      ['trust_category_l3', kodeT('放权此类自动做')],
      ['ignore_demote', kodeT('忽略并降权')],
    ]
    function reportError(error) {
      setFeedback({ error: true, text: /L3 requires/.test(error.message)
        ? kodeT('放权需要已批准的低风险类别，且伙伴权限上限须允许编辑。')
        : kodeT('收件箱操作失败：{error}', { error: error.message }) })
    }
    async function review(task, action) {
      setBusy(true)
      setFeedback(null)
      try {
        await taskAct(inboxReviewRequest(task, action))
        setReviewed(data?.tasks?.find(row => row.id === task.id))
        setFeedback({ text: kodeT('已处理此待办。') })
        await refreshInboxBoard()
      } catch (error) {
        reportError(error)
      } finally {
        setBusy(false)
      }
    }
    async function openPartner(bot) {
      try {
        if (bot.main_session_id && !bot.main_session_recoverable) await openSession(bot.main_session_id)
        else await recoverPartnerConversation(bot, openSession, 'local')
        drawer.current?.close()
      } catch (error) { reportError(error) }
    }
    return h('div', { className: 'kode-inbox', 'data-compact': !wide },
      h('button', { type: 'button', className: 'kode-inbox-trigger', title,
        'aria-label': tasks.length ? kodeT('提案与待办收件箱（{count} 条待处理）', { count: tasks.length }) : title,
        'aria-haspopup': 'dialog', onClick: () => {
          drawer.current.showModal()
          setFeedback(null)
          void refreshInboxBoard().catch(reportError)
        } },
        h('span', { 'aria-hidden': true }, '⇥'), wide && h('span', null, title),
        tasks.length > 0 && h('span', { className: 'kode-inbox-badge' }, tasks.length)),
      h('dialog', { ref: drawer, className: 'kode-inbox-drawer', 'aria-label': title },
        h('header', null, h('strong', null, title),
          h('button', { type: 'button', 'aria-label': kodeT('关闭'), onClick: () => drawer.current.close() }, '×')),
        feedback && h('p', { role: feedback.error ? 'alert' : 'status' }, feedback.text),
        loadError && h('p', { role: 'alert' }, kodeT('收件箱操作失败：{error}', { error: loadError })),
        !tasks.length && !loadError && h('p', null, data ? kodeT('所有伙伴目前都没有需要你处理的事项。') : kodeT('正在读取收件箱')),
        ...tasks.map(task => {
          const bot = roster?.bots?.find(row => row.id === task.bot)
          const proposal = task.payload?.proposal
          const actions = proposal ? proposalActions : [[task.kind === 'plan' ? 'approve' : 'upsert', kodeT('批准')]]
          return h('article', { key: task.id },
            h('h3', null, task.title),
            h('div', { className: 'kode-inbox-tags' },
              h('span', null, bot?.name ?? task.bot),
              proposal && h('span', null, kodeT('类别：{category}', { category: proposal.category })),
              proposal && h('span', null, kodeT('风险：{risk}', { risk: proposal.risk }))),
            proposal ? h(React.Fragment, null,
              h('p', null, kodeT('预期收益：{impact}', { impact: proposal.impact })),
              h('strong', null, kodeT('证据')),
              h('ul', null, ...(proposal.evidence ?? []).map(({ kind, ref, summary }, index) =>
                h('li', { key: index }, h('strong', null, kind), ' · ', ref, ' · ', summary))),
              h('strong', null, kodeT('计划步骤')),
              h('ol', null, ...(proposal.plan ?? []).map(({ title, detail }, index) =>
                h('li', { key: index }, h('strong', null, title), detail && h('div', null, detail)))))
              : h('p', null, task.detail),
            h('div', { className: 'kode-inbox-actions' },
              ...actions.map(([action, label]) => h(Button, { key: action, size: 'sm', variant: 'outline', disabled: busy,
                onClick: () => void review(task, action) }, label)),
              bot && h(Button, { size: 'sm', variant: 'outline', onClick: () => void openPartner(bot) }, kodeT('进入伙伴工作台'))))
        })))
  }
