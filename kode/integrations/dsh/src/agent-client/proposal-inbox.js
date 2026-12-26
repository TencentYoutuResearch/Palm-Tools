  function installProposalInboxStyles(ctx) {
    const style = document.createElement('style')
    style.textContent = `
  :root {
    --aui-font: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --aui-font-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;

    --aui-sidebar: #FAFAFB;
    --aui-surface: #FFFFFF;
    --aui-subtle: #F2F4F7;
    --aui-subtle-hover: #EAECEF;
    --aui-overlay: rgba(255, 255, 255, 0.88);

    --aui-ink: #111318;
    --aui-ink-2: #343A46;
    --aui-muted: #667085;
    --aui-placeholder: #98A2B3;

    --aui-border: rgba(15, 23, 42, 0.08);
    --aui-border-strong: rgba(17, 19, 24, 0.15);

    --aui-primary: #14171F;
    --aui-primary-hover: #252A36;
    --aui-on-primary: #FFFFFF;

    --aui-blue: #2563EB;
    --aui-blue-soft: rgba(37, 99, 235, 0.10);
    --aui-blue-border: rgba(37, 99, 235, 0.22);
    --aui-blue-glow: 0 0 0 3px rgba(37, 99, 235, 0.08);

    --aui-low: #059669;
    --aui-low-bar: #10B981;
    --aui-low-soft: rgba(16, 185, 129, 0.10);
    --aui-low-border: rgba(16, 185, 129, 0.22);

    --aui-med: #B45309;
    --aui-med-bar: #F59E0B;
    --aui-med-soft: rgba(245, 158, 11, 0.11);
    --aui-med-border: rgba(245, 158, 11, 0.26);

    --aui-danger: #DC2626;
    --aui-danger-soft: rgba(220, 38, 38, 0.08);

    --aui-shadow-sm: 0 1px 2px rgba(16, 24, 40, 0.04);
    --aui-shadow-lg: 0 20px 48px -12px rgba(16, 24, 40, 0.14), 0 4px 14px -2px rgba(16, 24, 40, 0.06);

    --aui-radius-sm: 6px;
    --aui-ease: cubic-bezier(0.22, 1, 0.36, 1);

  }

  body[data-ds-dark-theme] {
    --aui-sidebar: #101318;
    --aui-surface: #161920;
    --aui-subtle: #1D212B;
    --aui-subtle-hover: #252A36;
    --aui-overlay: rgba(22, 25, 32, 0.90);

    --aui-ink: #F2F4F8;
    --aui-ink-2: #CFD5E2;
    --aui-muted: #8E97A8;
    --aui-placeholder: #5F687A;

    --aui-border: rgba(255, 255, 255, 0.12);
    --aui-border-strong: rgba(255, 255, 255, 0.16);

    --aui-primary: #F2F4F8;
    --aui-primary-hover: #FFFFFF;
    --aui-on-primary: #0E1117;

    --aui-blue: #93C5FD;
    --aui-blue-soft: rgba(59, 130, 246, 0.18);
    --aui-blue-border: rgba(96, 165, 250, 0.30);
    --aui-blue-glow: 0 0 0 3px rgba(59, 130, 246, 0.16);

    --aui-low: #6EE7B7;
    --aui-low-bar: #34D399;
    --aui-low-soft: rgba(16, 185, 129, 0.14);
    --aui-low-border: rgba(52, 211, 153, 0.25);

    --aui-med: #FCD34D;
    --aui-med-bar: #FBBF24;
    --aui-med-soft: rgba(245, 158, 11, 0.15);
    --aui-med-border: rgba(251, 191, 36, 0.28);

    --aui-danger: #FCA5A5;
    --aui-danger-soft: rgba(239, 68, 68, 0.14);

    --aui-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
    --aui-shadow-lg: 0 24px 56px -12px rgba(0, 0, 0, 0.65), 0 6px 18px rgba(0, 0, 0, 0.35);

  }

  .kode-inbox-drawer .aui-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 30px;
    padding: 0 12px;
    border-radius: var(--aui-radius-sm);
    font-size: 12px;
    font-weight: 550;
    border: 1px solid transparent;
    transition: all 140ms var(--aui-ease);
    white-space: nowrap;
  }
  .kode-inbox-drawer .aui-btn-primary {
    background: var(--aui-primary);
    color: var(--aui-on-primary);
    box-shadow: var(--aui-shadow-sm);
  }
  .kode-inbox-drawer .aui-btn-primary:hover { background: var(--aui-primary-hover); }
  .kode-inbox-drawer .aui-btn-outline {
    background: var(--aui-surface);
    color: var(--aui-ink);
    border-color: var(--aui-border-strong);
  }
  .kode-inbox-drawer .aui-btn-outline:hover { background: var(--aui-subtle); }
  .kode-inbox-drawer .aui-btn-ghost {
    background: transparent;
    color: var(--aui-muted);
    padding: 0 8px;
    font-weight: 500;
  }
  .kode-inbox-drawer .aui-btn-ghost:hover {
    background: var(--aui-subtle);
    color: var(--aui-ink);
  }
  .kode-inbox-drawer .aui-btn-ghost.danger:hover {
    background: var(--aui-danger-soft);
    color: var(--aui-danger);
  }
  .kode-inbox-drawer .aui-icon-btn {
    width: 28px;
    height: 28px;
    border-radius: var(--aui-radius-sm);
    border: 1px solid transparent;
    background: transparent;
    color: var(--aui-muted);
    display: inline-grid;
    place-items: center;
    transition: all 140ms var(--aui-ease);
  }
  .kode-inbox-drawer .aui-icon-btn:hover {
    background: var(--aui-subtle);
    color: var(--aui-ink);
  }

  .kode-inbox-drawer .risk-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 550;
    padding: 2px 8px;
    border-radius: 999px;
    line-height: 1.35;
    white-space: nowrap;
  }
  .kode-inbox-drawer .risk-badge::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
  }
  .kode-inbox-drawer .risk-low {
    background: var(--aui-low-soft);
    color: var(--aui-low);
    border: 1px solid var(--aui-low-border);
  }
  .kode-inbox-drawer .risk-medium {
    background: var(--aui-med-soft);
    color: var(--aui-med);
    border: 1px solid var(--aui-med-border);
  }
  .kode-inbox-drawer .meta-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--aui-muted);
    background: var(--aui-subtle);
    border: 1px solid var(--aui-border);
    padding: 2px 7px;
    border-radius: 999px;
    white-space: nowrap;
  }

  .kode-inbox-drawer .empty-state {
    padding: 44px 24px;
    text-align: center;
    color: var(--aui-muted);
  }
  .kode-inbox-drawer .empty-icon {
    width: 40px;
    height: 40px;
    margin: 0 auto 12px;
    border-radius: 12px;
    background: var(--aui-subtle);
    border: 1px solid var(--aui-border);
    display: grid;
    place-items: center;
    color: var(--aui-muted);
  }
  .kode-inbox-drawer .empty-state h4 {
    margin: 0 0 4px;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--aui-ink);
  }
  .kode-inbox-drawer .empty-state p {
    margin: 0;
    font-size: 12px;
    color: var(--aui-muted);
  }

  .kode-inbox-drawer .drawer-c-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 11px 16px;
    border-bottom: 1px solid var(--aui-border);
    background: var(--aui-overlay);
    backdrop-filter: blur(14px);
  }
  .kode-inbox-drawer .drawer-c-split {
    flex: 1;
    display: grid;
    grid-template-columns: 238px minmax(0, 1fr);
    min-height: 0;
  }
  .kode-inbox-drawer .deck-queue {
    border-right: 1px solid var(--aui-border);
    background: var(--aui-sidebar);
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overflow-y: auto;
  }
  .kode-inbox-drawer .deck-queue-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--aui-muted);
    padding: 2px 6px 4px;
    display: flex;
    justify-content: space-between;
  }
  .kode-inbox-drawer .deck-item {
    width: 100%;
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    border-radius: 10px;
    padding: 10px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    transition: all 140ms var(--aui-ease);
  }
  .kode-inbox-drawer .deck-item:hover { background: var(--aui-subtle); }
  .kode-inbox-drawer .deck-item.active {
    background: var(--aui-surface);
    border-color: var(--aui-border-strong);
    box-shadow: var(--aui-shadow-sm);
  }
  .kode-inbox-drawer .deck-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--aui-muted);
  }
  .kode-inbox-drawer .deck-risk-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: none;
  }
  .kode-inbox-drawer .deck-risk-dot.low { background: var(--aui-low-bar); }
  .kode-inbox-drawer .deck-risk-dot.medium { background: var(--aui-med-bar); }
  .kode-inbox-drawer .deck-item-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--aui-ink);
    line-height: 1.38;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .kode-inbox-drawer .deck-detail {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: var(--aui-surface);
  }
  .kode-inbox-drawer .deck-detail-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 18px 20px 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .kode-inbox-drawer .deck-detail-title {
    margin: 0;
    font-size: 15.5px;
    font-weight: 600;
    letter-spacing: -0.015em;
    line-height: 1.35;
    color: var(--aui-ink);
  }
  .kode-inbox-drawer .impact-callout {
    padding: 11px 13px;
    border-radius: 10px;
    background: var(--aui-subtle);
    border: 1px solid var(--aui-border);
    border-inline-start: 2.5px solid var(--aui-blue);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .kode-inbox-drawer .impact-callout-label {
    font-size: 11px;
    font-weight: 650;
    color: var(--aui-blue);
    letter-spacing: 0.02em;
  }
  .kode-inbox-drawer .impact-callout-text {
    font-size: 12.5px;
    line-height: 1.5;
    color: var(--aui-ink);
  }
  .kode-inbox-drawer .deck-section-label {
    font-size: 11px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--aui-muted);
    margin-bottom: 6px;
  }
  .kode-inbox-drawer .evidence-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kode-inbox-drawer .evidence-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--aui-subtle);
    border: 1px solid var(--aui-border);
  }
  .kode-inbox-drawer .evidence-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }
  .kode-inbox-drawer .evidence-item-sum {
    font-size: 12px;
    color: var(--aui-ink-2);
  }
  .kode-inbox-drawer .plan-steps {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kode-inbox-drawer .plan-step {
    display: flex;
    gap: 9px;
    align-items: flex-start;
  }
  .kode-inbox-drawer .plan-num {
    width: 19px;
    height: 19px;
    border-radius: 999px;
    background: var(--aui-subtle);
    border: 1px solid var(--aui-border-strong);
    color: var(--aui-ink-2);
    font-size: 10.5px;
    font-weight: 650;
    display: grid;
    place-items: center;
    flex: none;
    margin-top: 1px;
  }
  .kode-inbox-drawer .plan-step-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--aui-ink);
    line-height: 1.35;
  }
  .kode-inbox-drawer .plan-step-detail {
    font-size: 11.5px;
    color: var(--aui-muted);
    line-height: 1.45;
  }
  .kode-inbox-drawer .deck-footer {
    padding: 12px 18px;
    border-top: 1px solid var(--aui-border);
    background: var(--aui-sidebar);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-inbox-drawer .kbd-hint {
    font-family: var(--aui-font-mono);
    font-size: 10px;
    opacity: 0.72;
    padding: 1px 4px;
    border-radius: 4px;
    background: rgba(128,128,128,0.18);
  }
  .kode-inbox-drawer .deck-shortcuts {
    font-size: 11px;
    color: var(--aui-placeholder);
    display: flex;
    align-items: center;
    gap: 8px;
  }

.kode-inbox { flex: none; }
.kode-inbox-badge { display: inline-flex; align-items: center; flex: none; height: 18px; margin-inline-start: auto; padding: 0 7px; border-radius: 999px; border: 1px solid var(--aui-blue-border); background: var(--aui-blue-soft); color: var(--aui-blue); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.kode-inbox-trigger .kode-inbox-badge { box-shadow: var(--aui-blue-glow); }
.kode-inbox[data-compact=true] .kode-inbox-badge { width: 7px; height: 7px; padding: 0; font-size: 0; background: var(--aui-blue); border: 0; box-shadow: 0 0 0 2px var(--aui-sidebar); }
.kode-inbox-drawer { box-sizing: border-box; width: min(860px, calc(100vw - 32px)); max-width: none; max-height: calc(100dvh - 32px); padding: 0; overflow: auto; border: 1px solid var(--aui-border); border-radius: 16px; background: var(--aui-surface); color: var(--aui-ink); box-shadow: var(--aui-shadow-lg); font: 13px/1.5 var(--aui-font); overflow-wrap: anywhere; }
.kode-inbox-drawer::backdrop { background: rgba(15, 23, 42, .24); backdrop-filter: blur(4px); }
.kode-inbox-drawer *, .kode-inbox-trigger * { box-sizing: border-box; }
.kode-inbox-drawer button { font-family: inherit; cursor: pointer; }
.kode-inbox-drawer button:disabled { opacity: .55; cursor: default; }
.kode-inbox-drawer .drawer-c-top { position: sticky; top: 0; z-index: 1; flex-wrap: wrap; gap: 8px; }
.kode-inbox-drawer .drawer-heading, .kode-inbox-drawer .inbox-filters, .kode-inbox-drawer .card-a-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.kode-inbox-drawer .drawer-heading svg { color: var(--aui-blue); }
.kode-inbox-drawer .inbox-filters button { border: 0; border-radius: 999px; padding: 3px 8px; background: transparent; color: var(--aui-muted); font-size: 11px; }
.kode-inbox-drawer .inbox-filters button[aria-pressed=true] { background: var(--aui-subtle); color: var(--aui-ink); }
.kode-inbox-drawer .aui-icon-btn { border: 0; border-radius: 50%; font-size: 20px; }
.kode-inbox-drawer .deck-queue, .kode-inbox-drawer .deck-detail-scroll { max-height: max(155px, calc(100dvh - 170px)); }
.kode-inbox-drawer .deck-item { flex: none; }
.kode-inbox-drawer .deck-item-top { width: 100%; }
.kode-inbox-drawer .deck-risk-label, .kode-inbox-drawer .card-a-time, .kode-inbox-drawer .deck-secondary { margin-inline-start: auto; }
.kode-inbox-drawer .deck-risk-label { flex: none; }
.kode-inbox-drawer .deck-category, .kode-inbox-drawer .card-a-time { font-size: 11px; color: var(--aui-muted); }
.kode-inbox-drawer .card-a-meta { margin-bottom: 8px; }
.kode-inbox-drawer .deck-risk-dot { background: var(--aui-placeholder); }
.kode-inbox-drawer .deck-risk-dot.high { background: var(--aui-danger); }
.kode-inbox-drawer .risk-high { background: var(--aui-danger-soft); color: var(--aui-danger); }
.kode-inbox-drawer .evidence-item-top { align-items: baseline; flex-wrap: wrap; }
.kode-inbox-drawer .ev-kind, .kode-inbox-drawer code { font-family: var(--aui-font-mono); }
.kode-inbox-drawer .ev-kind { font-weight: 600; color: var(--aui-muted); }
.kode-inbox-drawer code { border: 1px solid var(--aui-border); border-radius: 4px; padding: 1px 5px; }
.kode-inbox-drawer .deck-footer { justify-content: flex-start; gap: 6px; }
.kode-inbox-drawer .empty-icon { border-radius: 50%; background: var(--aui-blue-soft); color: var(--aui-blue); }
.kode-inbox-drawer .inbox-feedback { margin: 8px 12px; padding: 7px 10px; border-radius: 8px; background: var(--aui-subtle); }
.kode-inbox-drawer .inbox-feedback[role=alert] { background: var(--aui-danger-soft); color: var(--aui-danger); }
@media (max-width: 640px) {
  .kode-inbox-drawer .drawer-c-split { grid-template-columns: minmax(0, 1fr); }
  .kode-inbox-drawer .deck-queue { max-height: 180px; border-right: 0; border-bottom: 1px solid var(--aui-border); }
  .kode-inbox-drawer .deck-detail-scroll { max-height: none; overflow: visible; padding: 14px; }
  .kode-inbox-drawer .deck-shortcuts { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .kode-inbox-drawer *, .kode-inbox-trigger { transition: none; animation: none; scroll-behavior: auto; }
}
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
    const railAnchor = useRef(null)
    const [navigation, setNavigation] = useState(null)
    const queue = useRef(null)
    const [filter, setFilter] = useState('all')
    const [selected, setSelected] = useState(null)
    const title = kodeT('提案与待办收件箱')
    const tasks = waitingInboxTasks(data?.tasks).filter(task => task !== reviewed)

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
    const useRailEffect = React.useLayoutEffect ?? useEffect
    useRailEffect(() => {
      const sidebar = railAnchor.current?.closest('[class*="root"]:has([data-sidebar-toggle])')
      if (!sidebar) return
      // Insert a dialog trigger alongside native panel rows and reuse their CSS module classes.
      const seat = document.createElement('div')
      seat.classList.add('kode-inbox')
      seat.dataset.compact = String(!wide)
      setNavigation(null)
      function place() {
        const peer = sidebar.querySelector('.kode-schedules-marker')?.closest('[class*="panelEntry"]')
          ?? sidebar.querySelector('nav[class*="panelList"] > [class*="panelEntry"]:not(.kode-inbox)')
        const row = peer?.querySelector('button[class*="panelRow"]')
        if (!row) {
          if (seat.isConnected) seat.remove()
          return
        }
        const entryClasses = [...peer.classList].filter(name => !name.includes('panelEntryActive'))
        const entryClass = ['kode-inbox', ...entryClasses].join(' ')
        if (seat.className !== entryClass) seat.className = entryClass
        if (peer.nextElementSibling !== seat) peer.after(seat)
        const glyph = row.querySelector('[class*="panelGlyph"]')
        const trailing = row.querySelector('[class*="panelTrailing"]')
        const label = row.querySelector('[class*="panelTitle"]')
        const classes = [row.className, glyph?.className, label?.className, trailing?.className]
        setNavigation(previous => previous?.seat === seat && classes.every((name, index) => previous.classes[index] === name)
          ? previous : { seat, classes })
      }
      place()
      const observer = new MutationObserver(place)
      observer.observe(sidebar, { childList: true, subtree: true })
      return () => { observer.disconnect(); seat.remove() }
    }, [wide])

    const visible = tasks.filter(task => filter === 'all' || (task.kind === 'proposal') === (filter === 'proposal'))
    const active = visible.find(task => task.id === selected) ?? visible[0]
    const proposal = active?.payload?.proposal
    const botFor = task => roster?.bots?.find(bot => bot.id === task.bot)
    const botName = task => botFor(task)?.name ?? task.bot
    const category = task => task.payload?.proposal?.category ?? (task.kind === 'plan' ? kodeT('计划') : kodeT('待办'))
    const riskLabel = risk => ({ low: kodeT('低风险'), medium: kodeT('中风险'), high: kodeT('高风险') })[risk] ?? risk
    const approval = proposal ? 'approve_once' : active?.kind === 'plan' ? 'approve' : 'upsert'

    function toggle() {
      if (drawer.current.open) {
        drawer.current.close()
      } else {
        drawer.current.showModal()
        setFeedback(null)
        void refreshInboxBoard().catch(reportError)
      }
    }

    useEffect(() => {
      function onKey(event) {
        if (event.defaultPrevented || event.isComposing || event.altKey ||
            event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]')) return
        const modifier = event.metaKey || event.ctrlKey
        if (modifier && event.key.toLowerCase() === 'i') {
          event.preventDefault()
          if (!event.repeat) toggle()
          return
        }
        if (!drawer.current?.open || !active) return
        if (!modifier && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault()
          const next = visible[(visible.indexOf(active) + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length]
          setSelected(next.id)
          queue.current?.children[visible.indexOf(next) + 1]?.focus()
        } else if (!busy && !event.repeat && modifier && event.key === 'Enter') {
          event.preventDefault()
          void review(active, approval)
        } else if (!busy && !event.repeat && !modifier && proposal && event.key.toLowerCase() === 'd') {
          event.preventDefault()
          void review(active, 'draft_worktree')
        }
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    })

    const shortcut = globalThis.navigator?.platform?.includes('Mac') ? '⌘' : 'Ctrl+'
    const count = tasks.length > 0 && h('span', { className: 'kode-inbox-badge' }, tasks.length)
    const error = feedback ?? (loadError && { error: true, text: kodeT('收件箱操作失败：{error}', { error: loadError }) })
    const [rowClass, glyphClass, labelClass, trailingClass] = navigation?.classes ?? []
    const trigger = navigation && h('button', { type: 'button', className: `kode-inbox-trigger ${rowClass}`, title,
      'aria-label': tasks.length ? kodeT('提案与待办收件箱（{count} 条待处理）', { count: tasks.length }) : title,
      'aria-haspopup': 'dialog', 'aria-keyshortcuts': 'Meta+I Control+I', onClick: toggle },
      h('span', { className: glyphClass, 'aria-hidden': 'true' }, inboxGlyph(sidebarIconSize)),
      wide && h('span', { className: labelClass }, kodeT('收件箱')),
      h('span', { className: trailingClass, 'aria-hidden': 'true' }, count))
    return h(React.Fragment, null, h('span', { ref: railAnchor, hidden: true }),
      navigation && createPortal(trigger, navigation.seat),
      h('dialog', { ref: drawer, className: 'kode-inbox-drawer', 'aria-label': title,
        onClick: event => {
          if (event.target !== drawer.current) return
          const rect = drawer.current.getBoundingClientRect()
          if (event.clientX < rect.left || event.clientX > rect.right ||
              event.clientY < rect.top || event.clientY > rect.bottom) drawer.current.close()
        } },
        h('header', { className: 'drawer-c-top' },
          h('div', { className: 'drawer-heading' }, inboxGlyph(16), h('strong', null, kodeT('巡检决策台')),
            tasks.length > 0 && h('span', { className: 'kode-inbox-badge' }, kodeT('{count} 条待批', { count: tasks.length }))),
          h('div', { className: 'inbox-filters' },
            ...[['all', kodeT('全部')], ['proposal', kodeT('提案')], ['other', kodeT('计划与待办')]].map(([value, label]) =>
              h('button', { key: value, type: 'button', 'aria-pressed': filter === value, onClick: () => setFilter(value) }, label))),
          h('span', { className: 'deck-shortcuts' }, kodeT('↑↓ 切换 · {shortcut}↵ 批准 · Esc 关闭', { shortcut })),
          h('button', { type: 'button', className: 'aui-icon-btn', 'aria-label': kodeT('关闭'), onClick: () => drawer.current.close() }, '×')),
        error && h('p', { className: 'inbox-feedback', role: error.error ? 'alert' : 'status' }, error.text),
        active ? h('div', { className: 'drawer-c-split' },
          h('div', { className: 'deck-queue', ref: queue },
            h('div', { className: 'deck-queue-label' }, kodeT('待批队列'), h('span', null, visible.length)),
            ...visible.map(task => {
              const risk = task.payload?.proposal?.risk
              return h('button', { key: task.id, type: 'button', className: 'deck-item' + (task === active ? ' active' : ''),
                'aria-current': task === active, onClick: () => setSelected(task.id) },
                h('span', { className: 'deck-item-top' },
                  h('span', { className: 'deck-risk-dot ' + (risk ?? '') }), h('span', null, botName(task)),
                  risk && h('span', { className: 'deck-risk-label' }, riskLabel(risk))),
                h('span', { className: 'deck-item-title' }, task.title),
                h('span', { className: 'deck-category' }, category(task)))
            })),
          h(InboxDecision, { key: active.id, task: active, proposal, bot: botFor(active), name: botName(active),
            category: category(active), risk: riskLabel(proposal?.risk), shortcut, approval, busy, review, openPartner }))
          : h('div', { className: 'empty-state' },
            h('div', { className: 'empty-icon' }, inboxGlyph(20)),
            h('h4', null, data ? (tasks.length ? kodeT('此筛选下没有待办') : kodeT('收件箱已清空')) : kodeT('正在读取收件箱')),
            data && !tasks.length && h('p', null, kodeT('所有伙伴目前都没有需要你处理的事项。')))))
  }

  function inboxGlyph(size) {
    return navIcon(size,
      h('path', { d: 'M22 12h-6l-2 3h-4l-2-3H2' }),
      h('path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }))
  }

  function InboxDecision({ task, proposal, bot, name, category, risk, shortcut, approval, busy, review, openPartner }) {
    const evidence = proposal?.evidence ?? []
    const steps = proposal?.plan ?? task.payload?.steps ?? []
    const date = task.updated ? new Date(task.updated) : null
    const action = (id, label, style, key, title, icon) => h('button', {
      type: 'button', className: 'aui-btn ' + style, disabled: busy, title,
      onClick: () => void review(task, id),
    }, icon, label, key && h('kbd', { className: 'kbd-hint' }, key))
    return h('article', { className: 'deck-detail' },
      h('div', { className: 'deck-detail-scroll' },
        h('div', null,
          h('div', { className: 'card-a-meta' },
            bot ? h('button', { type: 'button', className: 'meta-chip', title: kodeT('进入伙伴工作台'),
              onClick: () => void openPartner(bot) }, name) : h('span', { className: 'meta-chip' }, name),
            h('span', { className: 'meta-chip' }, category),
            risk && h('span', { className: 'risk-badge risk-' + proposal.risk }, risk),
            date && h('time', { className: 'card-a-time' }, date.toLocaleString())),
          h('h3', { className: 'deck-detail-title' }, task.title)),
        proposal?.impact && h('div', { className: 'impact-callout' },
          h('strong', { className: 'impact-callout-label' }, kodeT('预期收益')),
          h('span', { className: 'impact-callout-text' }, proposal.impact)),
        !proposal && task.detail && h('div', null, task.detail),
        evidence.length > 0 && h('section', null,
          h('div', { className: 'deck-section-label' }, kodeT('证据路径（{count}）', { count: evidence.length })),
          h('div', { className: 'evidence-list' }, ...evidence.map(({ kind, ref, summary }, index) =>
            h('div', { className: 'evidence-item', key: index },
              h('div', { className: 'evidence-item-top' },
                h('span', { className: 'ev-kind' }, kind?.toUpperCase()), h('code', null, ref)),
              h('div', { className: 'evidence-item-sum' }, summary))))),
        steps.length > 0 && h('section', null,
          h('div', { className: 'deck-section-label' }, kodeT('计划步骤（{count}）', { count: steps.length })),
          h('ol', { className: 'plan-steps' }, ...steps.map(({ title, detail }, index) =>
            h('li', { className: 'plan-step', key: index },
              h('span', { className: 'plan-num', 'aria-hidden': true }, index + 1),
              h('div', null, h('div', { className: 'plan-step-title' }, title),
                detail && h('div', { className: 'plan-step-detail' }, detail))))))),
      h('footer', { className: 'deck-footer' },
        action(approval, kodeT('批准本次'), 'aui-btn-primary', shortcut + '↵', undefined,
          navIcon(14, h('path', { d: 'm20 6-11 11-5-5' }))),
        proposal && action('draft_worktree', kodeT('开草稿'), 'aui-btn-outline', 'D', kodeT('开 worktree 草稿'), navIcon(14,
          h('path', { d: 'M6 3v12m12-6a9 9 0 0 1-9 9' }),
          h('circle', { cx: 18, cy: 6, r: 3 }), h('circle', { cx: 6, cy: 18, r: 3 }))),
        proposal && action('trust_category_l3', kodeT('放权此类'), 'aui-btn-ghost deck-secondary', null, kodeT('放权此类自动做')),
        proposal && action('ignore_demote', kodeT('忽略'), 'aui-btn-ghost danger', null, kodeT('忽略并降权'))))
  }
