  function paFormatTime(ms) {
    if (!ms) return ''
    try {
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    } catch { return '' }
  }

  function paFormatClock(ms) {
    if (!ms) return ''
    try {
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
    } catch { return '' }
  }

  function paStatusText(status) {
    const map = {
      running: '进行中',
      failed: '失败',
      pending: '待拍板',
      done: '已完成',
      cancelled: '已忽略',
      planned: '已规划',
      in_progress: '进行中',
      waiting: '等待中',
      approved: '已批准',
      approved_queued: '已入队',
      needs_user: '待拍板',
    }
    return kodeT(map[status] ?? status ?? '待拍板')
  }

  function PaPlusMenu({ open, setOpen, incognito, attach, attachmentBusy, insert, pending, online,
    backendCatalog, runtimeDisabled, switchBackend, manage, devices, targetDevice, setTargetDevice }) {
    const current = backendCatalog.current || kodeT('默认运行时')
    const choice = (label, active) => h('span', { className: 'kode-pa-menu-choice' },
      label, active && h(IconCheckOutlineRegular, { size: 14 }))
    const items = [
      { type: 'label', id: 'add', text: kodeT('添加') },
      { id: 'attach', label: kodeT('添加附件'), icon: h(IconPaperclipOutlineRegular, { size: 16 }), disabled: attachmentBusy },
    ]
    if (!incognito) {
      items.push(
        { type: 'separator', id: 'commands-start' },
        { type: 'label', id: 'commands', text: kodeT('引用与指令') },
        { id: 'mention', label: kodeT('@ 提及伙伴或工作区') },
        { id: 'slash', label: kodeT('调用 / 指令') },
        { type: 'separator', id: 'context-start' },
        { type: 'label', id: 'context', text: kodeT('快捷上下文') },
        { id: 'pending', label: kodeT('插入待拍板摘要') },
        { id: 'status', label: kodeT('插入设备与伙伴状态') },
        { type: 'separator', id: 'runtime-start' },
        { type: 'label', id: 'runtime', text: kodeT('运行后端 / CLI') },
        { id: 'backend', label: h('span', { className: 'kode-pa-menu-choice' },
          kodeT('切换后端 CLI'), h('span', { className: 'kode-pa-cli-pill', title: current }, current)),
          submenu: [
            ...backendCatalog.options.map(({ key, label }) => ({
              id: 'backend:' + key, disabled: runtimeDisabled,
              label: choice(label === key ? key : label + ' (' + key + ')', key === current),
            })),
            { id: 'manage', label: kodeT('管理 CLI 配置…') },
          ] },
      )
      if (devices.length > 1) items.push({
        id: 'devices', label: kodeT('目标设备'),
        submenu: ['', ...devices.map(d => d.device_id)].map(id => ({
          id: 'device:' + id, label: choice(id || kodeT('自动选择主设备'), id === targetDevice),
        })),
      })
    }
    const select = id => {
      setOpen(false)
      if (id === 'attach') return attach()
      if (incognito) return
      if (id === 'manage') return manage()
      if (id.startsWith('device:')) return setTargetDevice(id.slice(7))
      if (id.startsWith('backend:')) {
        const key = id.slice(8)
        if (!runtimeDisabled && key !== backendCatalog.current) switchBackend(key)
        return
      }
      if (id === 'mention') insert('@')
      if (id === 'slash') insert('/')
      if (id === 'pending') insert(kodeT('请核对当前 {n} 条待拍板提案并给出建议：', { n: pending }))
      if (id === 'status') insert(kodeT('请同步当前 {n} 台在线设备的伙伴状态：', { n: online }))
    }
    return h(Menu, {
      open, items, portal: true, side: 'top', align: 'start', onSelect: select, onClose: () => setOpen(false),
      anchor: h('div', { className: 'kode-pa-comp-left' },
        h('button', {
          type: 'button', className: 'kode-pa-add', 'aria-label': kodeT('更多操作'),
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open),
        }, h(IconPlusOutlineRegular, { size: 18 })),
        !incognito && h('button', {
          type: 'button', className: 'kode-pa-cli-badge', title: current,
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open),
        }, current)),
    })
  }

  function PaRuntimeMenu({ value, items, fallback, disabled, onSelect, ...attributes }) {
    const [open, setOpen] = useState(false)
    const label = items.find(item => item.id === value)?.label || value || fallback
    return h(Menu, {
      open: open && !disabled, portal: true, side: 'top', selectedId: value, items,
      onClose: () => setOpen(false),
      onSelect: id => { setOpen(false); onSelect(id) },
      anchor: h('button', {
        ...attributes, type: 'button', className: 'kode-pa-chip-picker ghost', title: label,
        disabled: disabled || !items.length, 'aria-haspopup': 'menu', 'aria-expanded': open,
        onClick: () => setOpen(current => !current),
      }, h('span', null, label), h(IconChevronDownOutlineRegular, { size: 16 })),
    })
  }

  function PaProcessRow({ title, icon, running, children, header = false }) {
    const [open, setOpen] = useState(false)
    return h(DisclosureRow, {
      icon: h(icon, { size: 16 }), title, open, running, expandable: React.Children.toArray(children).length > 0,
      expandOnRowClick: true, onToggle: () => setOpen(value => !value),
      rowClassName: header ? 'kode-pa-process-head' : undefined,
    }, children)
  }

  function PaTurnProcess({ turn, tools, live }) {
    const [now, setNow] = useState(Date.now)
    useEffect(() => {
      if (!live) return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [live])
    const hasTrace = live || turn.thinking.length > 0 || tools.length > 0
    const toolCount = tools.length
    const traceSummary = [
      turn.thinking.length > 0 ? kodeT('已思考') : '',
      toolCount > 0 ? kodeT('调用 {n} 个工具', { n: toolCount }) : '',
    ].filter(Boolean).join(' · ')
    if (!hasTrace) return null
    const title = live
      ? [tools.at(-1)?.name || kodeT('运行中'), kodeT('第 {n} 步', { n: toolCount + 1 }), Math.max(0, Math.floor((now - (turn.ts || now)) / 1000)) + 's'].join(' · ')
      : traceSummary || kodeT('已完成')
    return h('div', { className: 'kode-pa-process' },
      h(PaProcessRow, { title, header: true, icon: IconSparkleRegular, running: live },
        turn.thinking.length > 0 && h(PaProcessRow, { title: kodeT('已思考'), icon: IconSparkleRegular },
          h('div', { className: 'kode-pa-thinking' }, turn.thinking.join('\n\n'))),
        ...tools.map(tool => h(PaProcessRow, {
          key: tool.id, title: tool.name, icon: IconApiOutlineRegular, running: tool.status === 'running',
        }, ...[['IN', tool.input], ['OUT', tool.output]].filter(([, value]) => value !== undefined)
          .map(([label, value]) => h('pre', { key: label, className: 'kode-pa-io' },
            label, '\n', typeof value === 'string' ? value : JSON.stringify(value, null, 2)))))))
  }

  function PaAssistantTurn({ onQuote, author, turn, sessionId, addReference, fallbackModel, busy, onRetry }) {
    const [copied, setCopied] = useState(false)
    const tools = turn.tools.filter(tool => !tool.relayTool)
    const communications = turn.tools.filter(tool => tool.relayTool)
    const live = turn.streaming || tools.some(tool => tool.status === 'running')
    const clock = paFormatClock(turn.ts)
    const modelLabel = turn.model || fallbackModel || ''

    const copyText = () => {
      const content = String(turn.text ?? '').trim()
      if (!content) return
      void navigator.clipboard?.writeText(content).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
      }).catch(() => {})
    }

    return h('div', { className: 'kode-pa-turn-assistant' },
      ...communications.map(({ id, relayTool: step, status }) => h('div', { key: id, className: 'kode-pa-communication kode-pa-action-card' },
        h('strong', null, step.op === 'dispatch' ? kodeT(step.mode === 'task' ? '派单' : '询问') : kodeT('会话通信')),
        h('span', null, step.partner || step.bot_id || step.address || step.session_id || step.target),
        h('span', null, step.summary || step.message || step.title || step.content || step.query),
        h('small', null, paStatusText(status)))),
      h(PaTurnProcess, { turn, tools, live }),
      (turn.text || turn.streaming) && h('div', { className: 'kode-pa-assistant-body' },
        turn.text
          ? (sessionId && typeof RemoteMediaMarkdown === 'function'
              ? h(RemoteMediaMarkdown, { text: turn.text, streaming: turn.streaming, file: { host: 'local', sessionId },
                  preview: file => openConversationPreview({ ...file, addReference }), addReference })
              : h(MarkdownText, { text: turn.text, streaming: turn.streaming, labels: markdownLabels, omitHtml: true }))
          : null,
        turn.streaming && h(TextShimmer, { active: true }, kodeT('运行中'))),

      !turn.streaming && turn.text && h('div', { className: 'kode-pa-assistant-meta' },
        h('span', { className: 'kode-pa-msg-actions' },
          turn.retryPrompt && (typeof KodeIconButton === 'function'
            ? h(KodeIconButton, {
              icon: IconRefreshOutlineRegular,
              label: kodeT('重试'),
              size: 'sm',
              className: 'kode-pa-icon-act',
              disabled: busy,
              onClick: () => onRetry(turn.retryPrompt),
            })
            : h('button', {
              type: 'button',
              className: 'kode-pa-icon-act',
              title: kodeT('重试'),
              'aria-label': kodeT('重试'),
              disabled: busy,
              onClick: () => onRetry(turn.retryPrompt),
            }, h(IconRefreshOutlineRegular, { size: 16 }))),
          typeof KodeIconButton === 'function'
            ? h(KodeIconButton, {
              icon: copied ? IconCheckOutlineRegular : IconCopyOutlineRegular,
              label: copied ? kodeT('已复制') : kodeT('复制'),
              size: 'sm',
              className: 'kode-pa-icon-act',
              onClick: copyText,
            })
            : h('button', {
              type: 'button',
              className: 'kode-pa-icon-act',
              title: copied ? kodeT('已复制') : kodeT('复制'),
              'aria-label': copied ? kodeT('已复制') : kodeT('复制'),
              onClick: copyText,
            }, copied
              ? h(IconCheckOutlineRegular, { size: 16 })
              : h(IconCopyOutlineRegular, { size: 16 })),
          h(PaQuoteAction, { text: turn.text, author, insert: onQuote })),
        (clock || modelLabel) && h('span', null, [clock, modelLabel].filter(Boolean).join(' · '))))
  }

  // Remote and temporary sessions share the same DSH message components.
  function PaSessionTurn({ turn, prevTurn = null, sessions, privateMedia, activePaSessionId, reply, paIdentity, setDraft, displayModelName, busy, sendMessage }) {
    if (turn.kind === 'relay') {
      const { event } = paDisplayInput(turn.relay.content, turn.meta, turn.relay)
      if (event) return h(PaSystemEvent, { event })
      return h(HistoricalRelay, { sessions, allowRemote: true, relay: turn.relay, time: turn.ts })
    }
    if (turn.kind === 'user') {
      const input = paDisplayInput(turn.text, turn.meta)
      if (input.event) return h(PaSystemEvent, { event: input.event })
      if (!input.text) return null
      const split = splitPaUserMessage(input.text, privateMedia)
      return h('div', { className: 'kode-pa-turn-user' },
        turn.proposalId && (typeof KodeTag === 'function'
          ? h(KodeTag, { tone: 'info', size: 'xs', className: 'kode-pa-user-prop-tag' }, kodeT('关联提案 #{id}', { id: turn.proposalId }))
          : h('span', { className: 'kode-pa-user-prop-tag' }, kodeT('关联提案 #{id}', { id: turn.proposalId }))),
        split.attachments.length > 0 && h(AttachmentPreviews, {
          attachments: split.attachments, side: 'user', sessionId: activePaSessionId,
          renderFileIcon: item => h(FileTypeIcon, item.kind === 'directory' ? { kind: 'folder' } : { path: item.name }),
        }),
        split.text && h(UserMessageBubble, { className: 'kode-pa-user-bubble' }, h(PaQuotedBody, { text: split.text })),
        split.text && h(PaQuoteAction, { text: split.text, author: kodeT('你'), insert: reply.insert }))
    }
    if (turn.kind === 'notice') {
      return typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'info', text: turn.text, className: 'kode-pa-inline-notice', role: 'status' })
        : h('div', { className: 'kode-pa-inline-notice', role: 'status' }, turn.text)
    }
    const prevWasReview = Boolean(
      prevTurn && (
        (prevTurn.kind === 'relay' && paDisplayInput(prevTurn.relay?.content, prevTurn.meta, prevTurn.relay).event)
        || (prevTurn.kind === 'user' && paDisplayInput(prevTurn.text, prevTurn.meta).event)
      ),
    )
    if (!turn.streaming && typeof isPaBackgroundDiagnosticReply === 'function' && isPaBackgroundDiagnosticReply(turn.text, prevWasReview)) {
      return h(PaSystemEvent, {
        event: {
          kind: 'background_diagnostic',
          title: typeof summarizePaBackgroundDiagnostic === 'function'
            ? summarizePaBackgroundDiagnostic(turn.text)
            : kodeT('已同步至待办收件箱等待处理'),
          raw: String(turn.text ?? '').trim(),
          isBackgroundReview: true,
        },
      })
    }
    return h(PaAssistantTurn, {
      onQuote: reply.insert, author: paIdentity.name,
      turn,
      sessionId: activePaSessionId,
      addReference: file => setDraft(value => value + ' @"' + (file.path ?? file) + '" '),
      fallbackModel: displayModelName,
      busy,
      onRetry: prompt => void sendMessage(prompt),
    })
  }
