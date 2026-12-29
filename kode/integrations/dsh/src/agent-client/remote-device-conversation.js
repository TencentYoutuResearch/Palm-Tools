  // The host's node-request budget is 15s (backend-client.js). A 1000-event
  // first page takes 8-10s over the account relay and can exceed it, so the
  // first screen reads only the newest tail and each button click grows that
  // tail window by one page. 500 is the largest window we re-read: 3.7-4.7s on
  // the largest measured sessions, while 600 reached 7s and 700 hit a 15s
  // gateway timeout, so the cap keeps a wide margin and four extra clicks.
  const REMOTE_HISTORY_PAGE = 100, REMOTE_HISTORY_MAX = 500, REMOTE_HISTORY_KEEP = 1200
  const REMOTE_ROW_TYPES = new Set(['message', 'tool_use', 'ask_user_question', 'plan_proposed', 'task_create', 'task_update', 'system'])
  const REMOTE_TERMINAL_LABELS = {
    commandLine: n => `命令第 ${n} 行`,
    signal: value => `信号 ${value}`,
    exitCode: value => `退出码 ${value}`,
    noExitCode: '未提供退出码',
    running: '运行中',
    failed: '未完成',
    done: '已结束',
    copy: '复制',
    copied: '已复制',
    noOutput: '无输出',
    collapseAria: '收起输出',
    collapse: '收起',
    expandAria: n => `展开剩余 ${n} 行`,
    expand: n => `展开 ${n} 行`,
  }

  const REMOTE_LIVE_LABELS = {
    read: '正在读取文件',
    search: '正在搜索代码',
    edit: '正在编辑文件',
    write: '正在写入文件',
    commands: '正在运行命令',
    webSearch: '正在搜索网页',
    webFetch: '正在访问网页',
    subagents: '正在协调 Subagent',
    plan: '正在更新计划',
    questions: '等待你的操作',
    tools: '正在调用工具',
  }

  const REMOTE_DONE_LABELS = {
    read: '已读取文件',
    search: '已搜索代码',
    edit: '修改了文件',
    write: '已写入文件',
    commands: '执行了命令',
    webSearch: '已搜索网页',
    webFetch: '已访问网页',
    subagents: '已协调 Subagent',
    plan: '更新了计划',
    questions: '向用户提出了问题',
    tools: '已调用工具',
  }

  function remoteToolActivity(rawName, kind) {
    let name = String(rawName ?? '').toLowerCase()
    if (name.startsWith('mcp__')) name = name.split('__').at(-1) ?? name
    if (name === 'kode_native_commandexecution') return 'commands'
    if (name === 'kode_native_filechange') return 'edit'
    if (['read', 'read_file', 'view', 'notebookread', 'ls', 'list', 'read_image'].includes(name) || kind === 'read') return 'read'
    if (['grep', 'glob', 'search', 'find', 'codebase_search'].includes(name) || name.endsWith('_inspect') || kind === 'search') return 'search'
    if (['edit', 'multiedit', 'apply_patch', 'notebookedit', 'str_replace'].includes(name) || kind === 'edit') return 'edit'
    if (['write', 'write_file', 'create_file'].includes(name)) return 'write'
    if (['bash', 'shell', 'pwsh', 'powershell', 'exec_command', 'local_shell', 'write_stdin', 'bashoutput', 'killshell'].includes(name) || name.startsWith('terminal') || kind === 'execute') return 'commands'
    if (name === 'websearch' || name === 'web_search') return 'webSearch'
    if (name === 'webfetch' || name === 'web_fetch') return 'webFetch'
    if (name === 'task' || name === 'agent' || name.startsWith('subagent')) return 'subagents'
    if (['todowrite', 'todo_write', 'update_plan', 'exitplanmode', 'create_goal', 'update_goal', 'get_goal'].includes(name)) return 'plan'
    if (['askuserquestion', 'ask_user_question', 'request_user_input'].includes(name)) return 'questions'
    return 'tools'
  }

  function remoteActivityIcon(activity) {
    if (activity === 'edit' || activity === 'write') return h(IconEditOutlineRegular, { size: 14 })
    if (activity === 'search') return h(IconSearchOutlineRegular, { size: 14 })
    if (activity === 'webSearch' || activity === 'webFetch') return h(IconGlobeOutlineRegular, { size: 14 })
    if (activity === 'subagents') return h(IconUsersOutlineRegular, { size: 14 })
    if (activity === 'plan') return h(IconGoalOutlineRegular, { size: 14 })
    return h(IconApiOutlineRegular, { size: 14 })
  }

  function parseRemoteTool(p) {
    const rawName = String(p.name ?? p.tool ?? '')
    const parseObj = value => {
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
      if (typeof value !== 'string') return null
      try {
        const parsed = JSON.parse(value)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch { return null }
    }
    const rawInput = p.input ?? p.arguments
    let inputObj = {}
    if (typeof rawInput === 'string') {
      inputObj = parseObj(rawInput) ?? { command: rawInput }
    } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
      inputObj = rawInput
    }

    let output = String(p.output ?? p.output_preview ?? '')
    let resultObj
    if (output.startsWith('{')) {
      try { resultObj = JSON.parse(output) } catch {}
    }
    if (!Object.keys(inputObj).length && resultObj) {
      const fallback = resultObj.input ?? resultObj.rawInput
      if (typeof fallback === 'string') {
        inputObj = parseObj(fallback) ?? { command: fallback }
      } else if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
        inputObj = fallback
      }
    }

    const relayFields = Object.keys(inputObj).length
      ? (resultObj && inputObj.title === undefined && typeof resultObj.title === 'string'
        ? { ...inputObj, title: resultObj.title }
        : inputObj)
      : (resultObj ?? inputObj)
    const resolvedAction = resolveKodeSessionTool(rawName, relayFields)
    const ALLOWED_RELAY_OPS = new Set(['list', 'create', 'send', 'read', 'wait'])
    const SESSION_SUFFIX_RE = /(?:kode_)?sessions_(?:list|create|send|read|wait)$/i
    const isNonKodeMcpName = value => {
      if (typeof value !== 'string') return false
      const trimmed = value.trim()
      if (!trimmed.startsWith('mcp__')) return false
      const match = /^mcp__([^_].*?)__(.+)$/.exec(trimmed)
      return !match || match[1] !== 'kode'
    }
    const wrappedInput = parseObj(relayFields?.input ?? relayFields?.rawInput)
    const explicitServer = [
      relayFields?.server,
      relayFields?.ServerName,
      wrappedInput?.ServerName,
      wrappedInput?.server,
    ].find(val => typeof val === 'string' && val.trim())
    const hasNonKodeServer = typeof explicitServer === 'string' && explicitServer.trim() !== 'kode'
    const isNativeWrapper = rawName === 'kode_native_mcpToolCall' || rawName === 'kode_native_commandExecution'
    const rejectedByResolver = resolvedAction === null && (
      isNativeWrapper
      || hasNonKodeServer
      || isNonKodeMcpName(rawName)
      || SESSION_SUFFIX_RE.test(rawName.trim())
    )
    const rawRelayPayload = !rejectedByResolver && p.relay_tool && typeof p.relay_tool === 'object' && !Array.isArray(p.relay_tool)
      ? p.relay_tool
      : null
    const payloadOp = typeof rawRelayPayload?.op === 'string' && ALLOWED_RELAY_OPS.has(rawRelayPayload.op)
      ? rawRelayPayload.op
      : null
    const relayPayload = rawRelayPayload && (resolvedAction !== null || payloadOp !== null)
      ? rawRelayPayload
      : null
    const relayAction = resolvedAction ?? payloadOp
    const isRelayTool = relayAction === 'create' || relayAction === 'send'
    const relayArgs = isNativeWrapper
      ? (parseObj(wrappedInput?.Arguments)
        ?? parseObj(wrappedInput?.arguments)
        ?? parseObj(relayFields?.Arguments)
        ?? parseObj(relayFields?.arguments)
        ?? (wrappedInput && !wrappedInput.ToolName && !wrappedInput.ServerName ? wrappedInput : null)
        ?? inputObj)
      : inputObj
    const cleanRelayText = val => (typeof val === 'string' && val.trim() ? val.trim() : '')

    const kind = inputObj.kind ?? resultObj?.kind
    const activity = (relayAction || isRelayTool) ? 'tools' : remoteToolActivity(rawName, kind)
    const editing = activity === 'edit' || activity === 'write'
    if (resultObj?.aggregatedOutput !== undefined) {
      output = String(resultObj.aggregatedOutput ?? '')
    } else if (editing && Array.isArray(resultObj?.changes)) {
      output = resultObj.changes.map(change => [change?.path, change?.diff].filter(Boolean).join('\n')).join('\n\n')
    }

    const isError = p.status === 'error' || p.status === 'failed' || ['failed', 'declined'].includes(resultObj?.status)
    const isRunning = !isError && ['running', 'pending', 'in_progress'].includes(p.status)
    const command = (relayAction || isRelayTool) ? '' : String(
      inputObj.cmd
      ?? inputObj.command
      ?? resultObj?.command
      ?? (activity === 'commands' && typeof p.input_summary === 'string' ? p.input_summary : '')
      ?? '',
    ).trim()
    const patch = typeof inputObj.patch === 'string' ? inputObj.patch : ''
    const nativeTitle = inputObj.title ?? resultObj?.title
    const inputSummary = typeof p.input_summary === 'string' ? p.input_summary.trim() : ''

    let preview = ''
    if (relayAction || isRelayTool) {
      preview = cleanRelayText(relayArgs?.title)
        || cleanRelayText(relayPayload?.title)
        || cleanRelayText(relayArgs?.task)
        || cleanRelayText(relayArgs?.query)
        || cleanRelayText(relayArgs?.content)
        || cleanRelayText(relayPayload?.content)
        || inputSummary
        || cleanRelayText(nativeTitle)
    } else if (editing) {
      preview = changedFileSummary({
        path: inputObj.file_path ?? inputObj.path,
        paths: inputObj.paths,
        changes: resultObj?.changes ?? inputObj.changes,
        patch,
      }) || inputSummary
    } else if (command) {
      preview = command
    } else {
      preview = String(
        inputObj.file_path
        ?? inputObj.path
        ?? inputObj.pattern
        ?? inputObj.glob_pattern
        ?? inputObj.query
        ?? inputObj.url
        ?? inputSummary
        ?? inputObj.description
        ?? inputObj.task
        ?? (typeof nativeTitle === 'string' ? nativeTitle : '')
        ?? '',
      ).trim()
    }

    let actionLabel
    if (relayAction || isRelayTool) {
      const isReply = Boolean(cleanRelayText(relayArgs?.in_reply_to) || cleanRelayText(relayPayload?.in_reply_to))
      const relayLabels = Object.assign(Object.create(null), {
        list: '查找会话',
        create: '创建协作会话',
        send: isReply ? '回复会话' : '发送会话消息',
        read: '读取会话消息',
        wait: '等待会话回复',
      })
      actionLabel = relayAction && Object.hasOwn(relayLabels, relayAction)
        ? relayLabels[relayAction]
        : (rawName || '会话通信')
    } else if (activity === 'commands' || command) {
      actionLabel = isError ? '执行未完成' : isRunning ? '正在执行' : '已执行'
    } else if (editing) {
      actionLabel = isError ? '修改未完成' : isRunning ? '正在修改' : '已修改'
    } else if (activity === 'read') {
      actionLabel = isError ? '读取未完成' : isRunning ? '正在读取' : '已读取'
    } else if (activity === 'search') {
      actionLabel = isError ? '搜索未完成' : isRunning ? '正在搜索' : '已搜索'
    } else if (activity === 'webSearch' || activity === 'webFetch') {
      actionLabel = isError ? '查询未完成' : isRunning ? '正在访问网页' : '已查询网页'
    } else if (activity === 'subagents') {
      actionLabel = isError ? 'Subagent 失败' : isRunning ? '正在运行 Subagent' : 'Subagent'
    } else if (activity === 'plan') {
      actionLabel = isRunning ? '正在更新计划' : '已更新计划'
    } else {
      const displayName = typeof nativeTitle === 'string' && nativeTitle.trim() ? nativeTitle.trim() : (rawName || '调用工具')
      actionLabel = isError ? `${displayName} · 失败` : isRunning ? `${displayName} · 运行中` : displayName
    }

    const formattedInput = !command && rawInput !== undefined && rawInput !== null
      ? (typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput, null, 2))
      : ''

    return {
      rawName,
      activity,
      editing,
      isRelayTool,
      isError,
      isRunning,
      command,
      patch,
      preview,
      actionLabel,
      output,
      formattedInput,
      exitCode: typeof resultObj?.exitCode === 'number' ? resultObj.exitCode : undefined,
    }
  }

  function remoteAttachments(p) {
    const items = []
    if (Array.isArray(p.content)) {
      for (const part of p.content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'image' && !p.images?.length) {
          items.push({ kind: 'image', name: part.attachment?.name || '图片附件', bytes: part.attachment?.bytes })
        } else if (part.type === 'file') {
          const name = part.attachment?.name || '文件附件'
          items.push({ kind: attachmentKind(name), name, path: part.attachment?.path ?? part.path, bytes: part.attachment?.bytes })
        }
      }
    }
    return items
  }

  // Remote payloads keep only the source kind, so the envelope is checked by text.
  function remoteRelay(text) {
    kodeRelayPattern.lastIndex = 0
    const match = kodeRelayPattern.exec(String(text ?? ''))
    return match ? { address: match[2], ...relayTitlePrefix(match[4]) } : undefined
  }

  // Collapse projected events into conversation rows: one row per message,
  // tool call or interaction id; non-null fields from newer events win so
  // semantic `input_summary: null` on tool_result does not erase tool_call input.
  function remoteConversationRows(events) {
    const merged = new Map(), openCalls = []
    for (const event of events) {
      if (!REMOTE_ROW_TYPES.has(event.type)) continue
      const p = event.payload ?? {}
      let id = p.id ?? p.tool_use_id ?? p.question_id ?? p.plan_id
      if (event.type === 'tool_use') {
        // Older publishers dropped the call id from tool results; pair them
        // with the oldest call still waiting for output. One with no call
        // left is the tail of a call cut off by the history page.
        const hasName = Boolean(p.name || p.tool)
        const hasOutput = p.output != null || p.output_preview != null
        if (hasName && !hasOutput) {
          if (id != null && !openCalls.includes(id)) openCalls.push(id)
        } else if (id == null) {
          id = openCalls.shift()
          if (id == null) continue
        } else if (openCalls.includes(id)) {
          openCalls.splice(openCalls.indexOf(id), 1)
        }
      }
      const key = `${event.type}:${id ?? event.ts}`
      const prior = merged.get(key)
      const nextPayload = prior ? { ...prior.event.payload } : {}
      for (const [field, value] of Object.entries(p)) {
        if (value !== null && value !== undefined) nextPayload[field] = value
        else if (!(field in nextPayload)) nextPayload[field] = value
      }
      merged.set(key, {
        key,
        ts: prior?.ts || Number(event.ts) || 0,
        event: { ...event, payload: nextPayload },
      })
    }

    const rows = []
    for (const entry of merged.values()) {
      const { event, ts, key } = entry
      const p = event.payload ?? {}
      if (event.type === 'message') {
        if (p.source_kind === 'kode-bootstrap') continue
        if (p.source_kind === 'user-approval') continue
        if (p.role === 'user' && p.report && typeof p.report === 'object') {
          // Kode's own report (watch result, task update): never a human bubble.
          rows.push({ key, ts, event, kind: 'report', sections: [{ tag: 'report', title: typeof p.report.title === 'string' && p.report.title || '系统通知', body: String(p.report.body ?? ''), fields: [] }], text: '', isTurnStart: true })
          continue
        }
        const relay = p.source_kind === 'agent-message' ? remoteRelay(p.text) : undefined
        if (relay) {
          rows.push({ key, ts, event, kind: 'relay', relay, sections: [], text: relay.content, attachments: [], isTurnStart: true })
          continue
        }
        const parsed = splitInternalText(String(p.text ?? ''))
        const references = splitAttachmentText(parsed.text)
        const attachments = p.role === 'user' ? remoteAttachments(p) : []
        for (const item of references.attachments.filter(item => item.kind === 'video')) {
          if (!attachments.some(att => att.path === item.path)) attachments.push(item)
        }
        if (references.attachments.every(item => item.kind === 'video')) parsed.text = references.text
        if (!parsed.text && !parsed.sections.length && !attachments.length && !p.images?.length) continue
        const isUser = p.role === 'user'
        rows.push({
          key,
          ts,
          event,
          kind: isUser ? 'user' : 'assistant',
          sections: parsed.sections,
          text: parsed.text,
          attachments,
          isTurnStart: isUser && Boolean(parsed.text || attachments.length || p.images?.length),
        })
      } else if (event.type === 'tool_use') {
        const tool = parseRemoteTool(p)
        rows.push({ key, ts, event, kind: 'tool', tool, sections: [], text: '', isTurnStart: false })
      } else if (event.type === 'ask_user_question' || event.type === 'plan_proposed') {
        rows.push({ key, ts, event, kind: 'interaction', sections: [], text: String(p.question ?? p.message ?? p.plan ?? ''), isTurnStart: false })
      } else if (event.type === 'task_create' || event.type === 'task_update') {
        rows.push({ key, ts, event, kind: 'task', sections: [], text: String(p.subject ?? p.title ?? p.status ?? ''), isTurnStart: false })
      } else if (event.type === 'system') {
        const text = String(p.text ?? '').trim()
        if (text) rows.push({ key, ts, event, kind: 'notice', sections: [], text, isTurnStart: false })
      }
    }
    return rows
  }

  function isFoldableStepRow(row) {
    return (row.kind === 'tool' && !row.tool.isRelayTool) || row.kind === 'task'
  }

  function groupRemoteSteps(rows, { liveTail = false } = {}) {
    const entries = []
    let bucket = []
    const flush = live => {
      if (!bucket.length) return
      const active = live || bucket.some(r => r.kind === 'tool' && r.tool.isRunning)
      entries.push({ type: 'step-group', key: `steps:${bucket[0].key}`, items: bucket, live: active })
      bucket = []
    }
    for (const row of rows) {
      if (isFoldableStepRow(row)) {
        bucket.push(row)
        continue
      }
      flush(false)
      entries.push({ type: 'item', key: row.key, row })
    }
    flush(liveTail)
    return entries
  }

  // Modelled on @kode/dsh-chat and mobile transcript_turns.dart:
  // settled turns fold intermediate tools and progress messages before the
  // final assistant reply into one collapsible TurnProcess bar; live turns
  // group consecutive tool steps and show a running indicator.
  function buildRemoteTranscript(rows, { running = false } = {}) {
    const entries = []
    let start = 0
    while (start < rows.length) {
      let end = start + 1
      while (end < rows.length && !rows[end].isTurnStart) end++
      const hasStarter = rows[start].isTurnStart
      const bodyStart = hasStarter ? start + 1 : start
      if (hasStarter) entries.push({ type: 'item', key: rows[start].key, row: rows[start] })
      const body = rows.slice(bodyStart, end)
      const isLast = end >= rows.length
      const hasRunningTool = body.some(r => r.kind === 'tool' && r.tool.isRunning)
      const open = isLast && (running || hasRunningTool)
      const startTs = rows[start].ts

      if (open) {
        entries.push(...groupRemoteSteps(body, { liveTail: true }))
        entries.push({ type: 'running', key: `running:${rows[start].key}`, startTs })
      } else if (body.length) {
        let finalReply = -1
        for (let i = body.length - 1; i >= 0; i--) {
          if (body[i].kind === 'assistant') { finalReply = i; break }
        }
        if (finalReply >= 0) {
          const folded = [], pinned = []
          for (let i = 0; i < body.length; i++) {
            if (i === finalReply) continue
            const row = body[i]
            if (isFoldableStepRow(row) || row.kind === 'assistant') folded.push(row)
            else pinned.push(row)
          }
          if (folded.length) {
            let maxTs = startTs
            for (const row of body) if (row.ts > maxTs) maxTs = row.ts
            const durationMs = hasStarter && startTs > 0 && maxTs > startTs ? maxTs - startTs : undefined
            entries.push({
              type: 'turn-fold',
              key: `fold:${folded[0].key}`,
              items: folded,
              durationMs,
              toolCount: folded.filter(r => r.kind === 'tool').length,
              messageCount: folded.filter(r => r.kind === 'assistant').length,
              hasError: folded.some(r => r.kind === 'tool' && r.tool.isError),
            })
          }
          for (const row of pinned) entries.push({ type: 'item', key: row.key, row })
          entries.push({ type: 'item', key: body[finalReply].key, row: body[finalReply] })
        } else {
          entries.push(...groupRemoteSteps(body, { liveTail: false }))
        }
      }
      start = end
    }
    return entries
  }

  function formatRemoteDuration(ms) {
    if (!Number.isFinite(ms) || ms < 1000) return '<1s'
    const seconds = Math.floor(ms / 1000)
    if (seconds < 60) return `${seconds}s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  }

  function remoteTurnFoldTitle(entry) {
    const parts = [entry.durationMs != null ? `已完成，用时 ${formatRemoteDuration(entry.durationMs)}` : '已完成']
    if (entry.toolCount > 0) parts.push(`${entry.toolCount} 次工具调用`)
    if (entry.messageCount > 0) parts.push(`${entry.messageCount} 条消息`)
    return parts.join(' · ')
  }

  function remoteStepGroupSummary(items, live) {
    if (live) {
      const active = [...items].reverse().find(r => r.kind === 'tool' && r.tool.isRunning) ?? items.at(-1)
      const activity = active?.kind === 'tool' ? active.tool.activity : 'plan'
      const label = REMOTE_LIVE_LABELS[activity] ?? REMOTE_LIVE_LABELS.tools
      const detail = active?.kind === 'tool' && active.tool.preview ? active.tool.preview.split('\n')[0] : ''
      return { activity, title: detail ? `${label} · ${detail}` : label }
    }
    const counts = new Map()
    for (const item of items) {
      const activity = item.kind === 'tool' ? item.tool.activity : 'plan'
      counts.set(activity, (counts.get(activity) ?? 0) + 1)
    }
    const ranked = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a))
    const labels = ranked.slice(0, 3).map(kind => REMOTE_DONE_LABELS[kind] ?? REMOTE_DONE_LABELS.tools)
    const stripShared = text => text.startsWith('已') ? text.slice(1) : text
    let title = labels[0] ?? '已完成分析'
    if (labels.length === 2) title = `${labels[0]}并${stripShared(labels[1])}`
    else if (labels.length >= 3) title = `${[labels[0], ...labels.slice(1).map(stripShared)].join('，')}${ranked.length > 3 ? '等' : ''}`
    if (items.length > 1) title = `${title} · ${items.length} 次调用`
    return { activity: ranked[0] ?? 'tools', title }
  }

  function RemoteToolRow({ row }) {
    const [open, setOpen] = useState(false)
    const { tool } = row
    const previewLine = tool.preview ? String(tool.preview).split('\n')[0] : ''
    const hasDetails = Boolean(tool.command || tool.output || tool.patch || tool.formattedInput)
    return h('section', { className: 'kode-message-tool kode-remote-tool-row' },
      h('button', {
        type: 'button',
        className: 'kode-tool-heading',
        'aria-expanded': hasDetails ? open : undefined,
        disabled: !hasDetails,
        onClick: () => { if (hasDetails) setOpen(v => !v) },
      },
        remoteActivityIcon(tool.activity),
        h('span', { className: `kode-tool-action${tool.isError ? ' kode-error' : ''}` }, tool.actionLabel),
        previewLine && h('span', { className: 'kode-tool-summary', title: tool.preview }, previewLine),
        hasDetails && h(IconChevronDownOutlineRegular, { size: 12, className: open ? 'kode-chevron-open' : '' }),
      ),
      open && hasDetails && (tool.command
        ? h(TerminalBlock, {
            command: tool.command,
            output: tool.output || undefined,
            exitCode: tool.exitCode,
            running: tool.isRunning,
            runStateDot: false,
            maxLines: 24,
            labels: REMOTE_TERMINAL_LABELS,
            className: 'kode-tool-terminal',
          })
        : h('div', { className: 'kode-tool-detail' },
            tool.preview && h('code', { className: 'kode-native-input' }, tool.preview),
            !tool.preview && tool.formattedInput && h('pre', { className: 'kode-native-output' }, tool.formattedInput),
            (tool.output || (tool.editing && tool.patch)) && h(ConsoleOutput, { text: tool.output || tool.patch }),
          )),
    )
  }

  function RemoteStepGroup({ entry, renderRow }) {
    const [open, setOpen] = useState(false)
    const { activity, title } = remoteStepGroupSummary(entry.items, entry.live)
    return h('div', { className: 'kode-remote-step-group', 'data-open': open || undefined, 'data-live': entry.live || undefined },
      h('button', {
        type: 'button',
        className: 'kode-remote-step-header',
        'aria-expanded': open,
        onClick: () => setOpen(v => !v),
      },
        h('span', { className: 'kode-remote-step-icon', 'aria-hidden': true }, remoteActivityIcon(activity)),
        h('span', { className: 'kode-remote-step-label' }, title),
        h(IconChevronDownOutlineRegular, { size: 12, className: open ? 'kode-chevron-open' : '' }),
      ),
      open && h('div', { className: 'kode-remote-fold-body' }, ...entry.items.map(renderRow)),
    )
  }

  function RemoteTurnFold({ entry, renderRow }) {
    const [open, setOpen] = useState(false)
    return h('div', { className: 'kode-remote-turn-fold', 'data-open': open || undefined },
      h('button', {
        type: 'button',
        className: 'kode-remote-turn-process',
        'aria-expanded': open,
        onClick: () => setOpen(v => !v),
      },
        h('span', { className: 'kode-remote-turn-process-label' }, remoteTurnFoldTitle(entry)),
        h(IconChevronDownOutlineRegular, { size: 14, className: `kode-remote-turn-chevron${open ? ' kode-chevron-open' : ''}` }),
      ),
      open && h('div', { className: 'kode-remote-fold-body' }, ...entry.items.map(renderRow)),
    )
  }

  function RemoteRelayRow({ row, senderName, senderAvatar }) {
    const [open, setOpen] = useState(false)
    const sender = senderName(row.relay.address)
    const avatar = typeof senderAvatar === 'function' ? senderAvatar(row.relay.address) : null
    const kind = row.relay.replyTo ? 'reply' : 'incoming'
    return h('section', { className: 'kode-relay', 'aria-label': '会话消息', 'data-open': open ? '' : undefined },
      h(RelayToggle, {
        // Remote event timestamps are not a verified wall clock here, so this card shows no time.
        peer: { direction: 'from', name: sender },
        peerAvatar: avatar,
        title: relayTitle(row.relay),
        open,
        onToggle: () => setOpen(v => !v),
        kind,
        badge: relayBadge({ direction: 'received' }, kind).badge,
        state: relayKinds[kind].label,
      }),
      open && h('div', { className: 'kode-relay-detail' },
        h(PanelMarkdown, { text: row.relay.content, className: 'kode-relay-body' }),
      ),
    )
  }

  function validRemoteEvent(event) {
    return typeof event?.type === 'string' && event.payload != null
      && typeof event.payload === 'object' && !Array.isArray(event.payload)
  }

  /** Appends events in arrival order, skipping ones already shown. */
  function appendRemoteEvents(prior, incoming) {
    const seen = new Set(prior.map(nodeEventKey))
    const fresh = incoming.filter(event => { if (!validRemoteEvent(event)) return false; const key = nodeEventKey(event); if (seen.has(key)) return false; seen.add(key); return true })
    return fresh.length ? retainConversation([...prior, ...fresh], REMOTE_HISTORY_KEEP) : prior
  }

  /** A history window spans pages; merge by identity and keep it chronological. */
  function mergeRemoteEvents(prior, incoming) {
    const seen = new Set(), merged = []
    for (const [index, event] of [...prior, ...incoming].entries()) {
      if (!validRemoteEvent(event)) continue
      const key = nodeEventKey(event)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push({ event, index })
    }
    merged.sort((a, b) => (Number(a.event.ts) || 0) - (Number(b.event.ts) || 0) || a.index - b.index)
    return retainConversation(merged.map(entry => entry.event), REMOTE_HISTORY_KEEP)
  }

  // TimeoutError from the host's AbortSignal.timeout must never reach an
  // unhandled rejection or an English DOMException message in the composer.
  function remoteHistoryError(err) {
    const timeout = err?.name === 'TimeoutError' || err?.code === 'KODE_NODE_REQUEST_TIMEOUT'
      || /aborted due to timeout/i.test(String(err?.message ?? ''))
    return timeout ? '读取远端历史超时，请重试。' : String(err?.message || '请求失败，请重试。')
  }

  // Main-pane live conversation viewer for a session on another Kode account desktop.
  function RemoteDeviceConversation({ device, state, session, sessions }) {
    const canOperate = state === 'online'
    const canRead = canOperate || state === 'error'
    const [preview, setPreview] = useState(null)
    const composer = useRef(null)
    const composition = useMemo(() => composerEnterGuard(), [])
    const previewIntent = useRef(0)
    const draftKey = `remote:${device.device_id}:${session.id}`
    const [events, setEvents] = useState([])
    const [draft, setDraft] = useState(() => sharedDrafts.get(draftKey) ?? '')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [historyError, setHistoryError] = useState('')
    const [olderBusy, setOlderBusy] = useState(false)
    const [hasMore, setHasMore] = useState(false)
    const [historyRevision, setHistoryRevision] = useState(0)
    const scroll = React.useRef(null)
    const historyScope = React.useRef(null)
    const cursorRef = React.useRef(0)
    const windowRef = React.useRef(REMOTE_HISTORY_PAGE)
    const initialScrollDone = React.useRef(false)
    const olderAnchor = React.useRef(null)
    const olderPending = React.useRef(false)
    const touchStart = React.useRef(null)
    const library = useAvatarLibrary(Boolean(session.avatar_id || session.banner))

    // `from=0&limit=N` is the newest N events in chronological order; `from>0`
    // pages forward from a timestamp. This surface has no backward cursor, so
    // "加载更早" re-reads a one-page-larger tail window and merges by event key.
    const readHistory = useCallback(async (limit, from, signal) => {
      const res = await kodeAccountFetch(
        nodeApiPath(device, `sessions/${encodeURIComponent(session.id)}/history`)
        + `?from=${from}&limit=${limit}`, undefined, signal)
      return (Array.isArray(res?.events) ? res.events : (Array.isArray(res) ? res : [])).filter(validRemoteEvent)
    }, [device.device_id, session.id])

    const applyHistory = useCallback((page, older = false) => {
      if (page.length) {
        setEvents(prior => mergeRemoteEvents(prior, page))
        cursorRef.current = Math.max(cursorRef.current, ...page.map(e => Number(e.ts) || 0))
        if (older) setHistoryRevision(value => value + 1)
      }
      setHistoryError('')
    }, [])

    const applyTail = useCallback((page, limit, older = false) => {
      applyHistory(page, older)
      windowRef.current = Math.min(limit, page.length || limit)
      // A short window is the oldest one; a capped window greys out the button.
      setHasMore(page.length >= limit && limit < REMOTE_HISTORY_MAX)
    }, [applyHistory])

    // Stream backfills, the first screen and button clicks share one guard so
    // they never race; every rejection becomes a retryable history message.
    const withHistoryScope = useCallback(async work => {
      const scope = historyScope.current
      if (!scope?.current() || scope.pending) return false
      scope.pending = true
      try {
        await work(scope)
        return true
      } catch (err) {
        if (scope.current()) setHistoryError(remoteHistoryError(err))
        return false
      }
      finally { scope.pending = false }
    }, [])

    const loadTail = useCallback((limit, older = false) => withHistoryScope(async scope => {
      if (older) setOlderBusy(true)
      try {
        const page = await readHistory(limit, 0, scope.signal)
        if (scope.current()) {
          if (older && !page.length) olderAnchor.current = null
          applyTail(page, limit, older)
        }
      } finally {
        if (older) setOlderBusy(false)
      }
    }), [withHistoryScope, readHistory, applyTail])

    // Scrolling to the top or pulling down adds one earlier page; the button
    // remains as a keyboard/accessibility fallback.
    const loadOlder = useCallback(() => {
      if (olderBusy || !hasMore) return
      const limit = Math.min(windowRef.current + REMOTE_HISTORY_PAGE, REMOTE_HISTORY_MAX)
      if (limit <= windowRef.current) return
      return loadTail(limit, true)
    }, [olderBusy, hasMore, loadTail])
    const requestOlder = useCallback(() => {
      if (olderPending.current || olderBusy || !hasMore) return
      olderPending.current = true
      const el = scroll.current
      const anchor = el ? { top: el.scrollTop, height: el.scrollHeight } : null
      olderAnchor.current = anchor
      const request = loadOlder()
      if (request === undefined) {
        olderAnchor.current = null
        olderPending.current = false
        return
      }
      Promise.resolve(request).then(applied => {
        if (!applied && olderAnchor.current === anchor) olderAnchor.current = null
      }).finally(() => { olderPending.current = false })
    }, [olderBusy, hasMore, loadOlder])
    const retryHistory = useCallback(() => loadTail(Math.max(windowRef.current, REMOTE_HISTORY_PAGE)), [loadTail])

    const poll = useCallback(() => withHistoryScope(async scope => {
      // The first screen (and every backfill after a cursor reset) re-reads the
      // whole loaded tail window so older pages survive a `stream.missed`.
      const from = cursorRef.current
      if (!from) {
        const tail = await readHistory(windowRef.current, 0, scope.signal)
        if (scope.current()) applyTail(tail, windowRef.current)
        return
      }
      // Later polls only ask for events after the last cursor. A full
      // incremental page may have skipped events, so re-read the window.
      const page = await readHistory(REMOTE_HISTORY_PAGE, from + 1, scope.signal)
      if (!scope.current()) return
      if (page.length >= REMOTE_HISTORY_PAGE) {
        const tail = await readHistory(windowRef.current, 0, scope.signal)
        if (scope.current()) applyTail(tail, windowRef.current)
        return
      }
      if (page.length) {
        setEvents(prior => appendRemoteEvents(prior, page))
        cursorRef.current = Math.max(cursorRef.current, ...page.map(e => Number(e.ts) || 0))
        setHistoryError('')
      }
    }), [withHistoryScope, readHistory, applyTail])

    // The tail comes from history once; later events are pushed by the node
    // stream. History is read again only to backfill after a (re)connect or a
    // `stream.missed`, never on a timer — except for an older Kode service
    // that has no stream endpoint.
    useEffect(() => {
      if (!canRead) return
      const request = conversationRequests.start()
      historyScope.current = { ...request, pending: false }
      cursorRef.current = 0
      windowRef.current = REMOTE_HISTORY_PAGE
      let timer = 0
      const legacyPolling = () => {
        console.info('[kode] legacy_fallback=remote_conversation.history_poll')
        // A hidden tab still needs the fallback poll: the stream is broken on
        // these hosts and visibility is not a transport readiness signal.
        timer = setInterval(() => { void poll() }, 2000)
      }
      const stop = openNodeSessionStream(nodeApiPath(device, `sessions/${encodeURIComponent(session.id)}/stream`), {
        onOpen: () => void poll(),
        onFail: legacyPolling,
        onEvent: event => {
          if (!request.current()) return
          if (event.type === 'stream.missed') { cursorRef.current = 0; void poll(); return }
          if (!validRemoteEvent(event) || event.type === 'stream.heartbeat' || String(event.session_id) !== String(session.id)) return
          setEvents(prior => appendRemoteEvents(prior, [event]))
          cursorRef.current = Math.max(cursorRef.current, Number(event.ts) || 0)
        },
      })
      void poll()
      if (!stop) legacyPolling()
      request.signal.addEventListener('abort', () => {
        stop?.()
        clearInterval(timer)
      }, { once: true })
      return () => {
        request.abort()
        historyScope.current = null
      }
    }, [poll, canRead])

    const resolved = useMemo(() => new Set(events.filter(e => e.type === 'interaction.resolved').map(e => e.payload?.request_id)), [events])
    const rows = useMemo(() => remoteConversationRows(events), [events])
    const sessionBusy = session.status === 'busy'
    const transcript = useMemo(() => buildRemoteTranscript(rows, { running: sessionBusy }), [rows, sessionBusy])
    const names = useSyncExternalStore(namesStore.subscribe, namesStore.getSnapshot)
    const workspaceDirectory = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const roster = typeof useBotsData === 'function' ? useBotsData() : null
    const hasRelay = rows.some(row => row.kind === 'relay')
    const avatarRules = typeof useAvatarRules === 'function' ? useAvatarRules('local', hasRelay) : null
    useEffect(() => { if (hasRelay) void refreshNames() }, [hasRelay])
    // Envelope addresses are routing identities; show a session title or a neutral label.
    const senderName = address => {
      const slash = address.indexOf('/')
      const title = names.sessions.find(s => s.address.node_id === address.slice(0, slash) && s.address.session_id === address.slice(slash + 1))?.title
      return title && !/^session-[0-9a-f-]+$/i.test(title) ? title : '另一个会话'
    }
    const senderAvatar = address => {
      if (typeof resolveRelayPeerAvatar !== 'function') return null
      const slash = address.indexOf('/')
      if (slash < 0) return null
      return resolveRelayPeerAvatar({
        nodeId: address.slice(0, slash),
        sessionId: address.slice(slash + 1),
        names,
        workspaceDirectory,
        roster,
        avatarRules: avatarRules?.rules,
        avatars: library?.avatars,
      })
    }

    useEffect(() => {
      const el = scroll.current
      if (!el) return
      if (olderAnchor.current) {
        const anchor = olderAnchor.current
        olderAnchor.current = null
        const delta = el.scrollHeight - anchor.height
        if (delta > 0) el.scrollTop = anchor.top + delta
        return
      }
      if (!rows.length) return
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
      if (!initialScrollDone.current || nearBottom) {
        el.scrollTop = el.scrollHeight
        initialScrollDone.current = true
      }
    }, [rows.length, sessionBusy, historyRevision])

    const operate = async (op, body) => {
      if ((devicesSnapshot.activeDeviceId ? activeDeviceState(devicesSnapshot) : directoryDeviceState(device, devicesSnapshot)) !== 'online'
        || sharedTarget?.deviceId !== device.device_id
        || sharedTarget?.sessionId !== session.id) throw new Error('远端会话当前不可操作')
      const res = await kodeAccountFetch(nodeApiPath(device, `sessions/${encodeURIComponent(session.id)}/${op}`), body)
      void poll()
      return res
    }

    const send = async event => {
      event?.preventDefault()
      if (!canOperate || busy || !draft.trim()) return
      setBusy(true); setError('')
      try {
        await operate('input', { text: draft })
        sharedDrafts.delete(draftKey)
        setDraft('')
      } catch (err) {
        setError(err.message)
      } finally {
        setBusy(false)
      }
    }

    const interrupt = async () => {
      setError('')
      try { await operate('interrupt', {}) } catch (err) { setError(err.message) }
    }

    const title = session.bot_name || session.title || session.backend_key || '未命名会话'
    const headerBanner = remoteBannerInlineStyle(library, session)

    const renderRowBody = row => {
      const p = row.event.payload ?? {}
      if (row.kind === 'relay') {
        return h(RemoteRelayRow, { key: row.key, row, senderName, senderAvatar })
      }
      if (row.kind === 'report') {
        return h('div', { className: 'kode-internal-stack', key: row.key }, h(InternalDisclosure, { section: row.sections[0] }))
      }
      if (row.kind === 'user') {
        return h('div', { className: 'kode-remote-user-row', key: row.key },
          row.sections.length > 0 && h('div', { className: 'kode-internal-stack kode-remote-user-context' },
            ...row.sections.map((section, index) => h(InternalDisclosure, { key: `section:${index}`, section })),
          ),
          (row.attachments.length > 0 || row.text) && h('div', { className: 'kode-remote-user-stack' },
            row.attachments.length > 0 && h('div', { className: 'kode-remote-attachments' },
              ...row.attachments.filter(att => !(canOperate && att.kind === 'video' && att.path)).map((att, index) => h('span', { className: 'kode-remote-attachment-chip', key: `att:${index}` },
                `${att.kind === 'image' ? '图片' : '文件'} · ${att.name}`,
              )),
            ),
            row.text && h('div', { className: 'kode-remote-user-bubble', 'data-kode-user-bubble': true }, row.text),
          ),
        )
      }
      if (row.kind === 'assistant') {
        return h('div', { className: 'kode-remote-assistant-row', key: row.key },
          ...row.sections.map((section, index) => h(InternalDisclosure, { key: `section:${index}`, section })),
          row.text && h('div', { className: 'kode-remote-assistant-body' },
            renderRemoteBoundary({ resetValue: row.text, fallback: h('div', null, row.text) },
              h(RemoteMediaMarkdown, { text: row.text, streaming: !canOperate || row.event.payload?.streaming === true, file: previewScope, preview: showPreview, addReference })),
          ),
        )
      }
      if (row.kind === 'tool') {
        return h(RemoteToolRow, { key: row.key, row })
      }
      if (row.kind === 'task') {
        return h('div', { className: 'kode-message-tool kode-remote-task-row', key: row.key },
          h('div', { className: 'kode-tool-heading' },
            h(IconGoalOutlineRegular, { size: 14 }),
            h('span', { className: 'kode-tool-action' }, '更新任务'),
            row.text && h('span', { className: 'kode-tool-summary' }, row.text),
          ),
        )
      }
      if (row.kind === 'interaction') {
        return h('section', { className: 'kode-permission-card kode-remote-interaction-card', key: row.key },
          h('strong', null, row.event.type === 'plan_proposed' ? '计划确认' : '需要回应'),
          row.text && !p.message && h(MarkdownText, { text: row.text, labels: markdownLabels }),
          h(SharedInteraction, {
            event: row.event,
            disabled: !canOperate,
            resolved: p.resolved === true || resolved.has(p.request_id ?? p.question_id ?? p.plan_id),
            operate: (kind, payload) => operate(kind, payload),
          }),
        )
      }
      if (row.kind === 'notice') {
        return h('p', { className: 'kode-remote-system-notice', key: row.key }, row.text)
      }
      return null
    }

    const previewDevice = relayDeviceId(device)
    const previewScope = { node: device, device: previewDevice, sessionId: session.id }
    const addReference = file => {
      if (!composer.current || composer.current.disabled) return
      const text = appendMediaReference(composer.current.value, file)
      setDraft(text)
      sharedDrafts.set(draftKey, text)
      setPreview(null)
      requestAnimationFrame(() => composer.current?.focus())
    }
    const showPreview = file => {
      if (canOperate) setPreview({ ...previewScope, ...file, navigate: showPreview, addReference })
    }
    const previewFile = async raw => {
      let path = raw
      if (/^file:\/\//i.test(raw)) {
        try {
          const uri = new URL(raw)
          if (uri.hostname && uri.hostname !== 'localhost') return
          path = decodeURIComponent(uri.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
        } catch { return }
      }
      if (!canOperate || /^[a-z][\w+.-]*:\/\//i.test(path)) return
      const intent = ++previewIntent.current
      const file = { ...previewScope, path }
      const info = await probeMediaReference(file)
      if (intent === previewIntent.current) showPreview({ ...file, kind: info?.kind })
    }
    const renderRow = row => {
      const body = renderRowBody(row)
      const images = previewDevice ? row.event.payload?.images : null
      const videos = canOperate ? row.attachments?.filter(att => att.path).map(att => ({
        ...att, src: conversationMediaSource({ node: device, sessionId: session.id, path: att.path }),
        open: () => previewFile(att.path),
        trigger: remoteMediaTrigger({ ...previewScope, ...att }, () => previewFile(att.path), addReference),
      })) : []
      return images?.length || videos?.length ? h('div', { key: row.key }, body,
        images?.length ? h(SessionImages, { images, deviceId: previewDevice }) : null,
        videos?.length ? h(AttachmentPreviews, { attachments: videos, side: row.kind }) : null) : body
    }

    return h('section', { className: 'kode-shared-conversation kode-remote-conversation', 'aria-label': title },
      h('header', { style: headerBanner },
        h('div', { className: 'kode-remote-conv-title' },
          h(AgentAvatar, { profile: remoteSessionProfile(session), size: 26, status: sessionBusy ? 'running' : 'idle' }),
          h('div', { className: 'kode-remote-conv-heading' },
            h('strong', null, title),
            h('p', { className: 'kode-config-note' }, deviceStateDot(state), ` ${device.name || device.device_id} · ${nodeTransportLabel(device)} · ${kodeT(deviceStateLabel[state])}${session.model ? ` · ${session.model}` : ''}${session.cwd ? ` · ${session.cwd}` : ''}`),
          ),
        ),
        h('div', { className: 'kode-secondary-actions' },
          h(Button, { size: 'sm', variant: 'outline', onClick: () => closeRemoteDeviceSession(device.device_id) }, '返回设备会话列表'),
          h(Button, { size: 'sm', variant: 'outline', onClick: () => { void returnToLocalDevice().catch(() => {}) } }, '切回此设备'),
        ),
      ),
      !canOperate && h(RemoteDeviceRecovery),
      preview && canOperate && h(Modal, { open: true, title: '文件预览', closeLabel: '关闭', onClose: () => { previewIntent.current++; setPreview(null) } },
        h(preview.kind === 'directory' ? ConversationDirectoryPreview : ConversationFilePreview, { key: preview.path, file: preview })),
      h(MarkdownDelegateProvider, { openFile: previewFile }, h('div', {
        className: 'kode-shared-messages', ref: scroll, 'aria-live': 'polite',
        onScroll: () => {
          const el = scroll.current
          if (el && el.scrollTop <= 96) requestOlder()
        },
        onTouchStart: event => {
          touchStart.current = event.touches && event.touches[0] ? event.touches[0].clientY : null
        },
        onTouchMove: event => {
          const el = scroll.current
          if (!el || touchStart.current === null || el.scrollTop > 0) return
          const touch = event.touches && event.touches[0]
          if (touch && touch.clientY - touchStart.current >= 56) {
            touchStart.current = null
            requestOlder()
          }
        },
        onTouchEnd: () => { touchStart.current = null },
        onTouchCancel: () => { touchStart.current = null },
      },
        h('div', { className: 'kode-remote-chat-column' },
          hasMore && h('div', { className: 'kode-remote-load-older' },
            h(Button, {
              size: 'sm', variant: 'outline', type: 'button',
              disabled: olderBusy || windowRef.current >= REMOTE_HISTORY_MAX,
              onClick: () => void requestOlder(),
            }, olderBusy ? '正在读取…' : '加载更早'),
          ),
          !transcript.length && h('p', { className: 'kode-config-note kode-remote-waiting' }, '等待远端会话消息…'),
          ...transcript.map(entry => {
            if (entry.type === 'turn-fold') return h(RemoteTurnFold, { key: entry.key, entry, renderRow })
            if (entry.type === 'step-group') return h(RemoteStepGroup, { key: entry.key, entry, renderRow })
            if (entry.type === 'running') {
              return h('div', { className: 'kode-remote-running', key: entry.key, role: 'status' },
                h(IconLoadingOutlineRegular, { size: 14, 'aria-hidden': true }),
                h('span', null, '正在思考…'),
              )
            }
            return renderRow(entry.row)
          }),
        ),
      )),
      h(SubagentsPill, {
        entries: visibleSubagentEntries({ childSessions: childSessionsOf(session, sessions), subagents: session.subagents ?? [], turnFloor: session.recent_turn_floor }),
        onOpenSession: id => {
          const child = (sessions ?? []).find(row => String(row.id) === String(id))
          if (child) openRemoteDeviceSession(device.device_id, child.id)
        },
      }),
      h('form', { className: 'kode-shared-composer kode-remote-composer', onSubmit: send },
        h('div', { className: 'kode-remote-composer-card' },
          h(Failure, { text: historyError || error }),
          historyError && h(Button, { size: 'sm', variant: 'outline', type: 'button', onClick: () => void retryHistory() }, '重试读取'),
          h('textarea', {
            ref: composer,
            className: 'kode-remote-composer-input',
            'aria-label': `发送到 ${device.name || device.device_id}`,
            value: draft,
            rows: 2,
            disabled: !canOperate || busy,
            placeholder: `输入消息发送到 ${device.name || device.device_id}…（Enter 发送，Shift+Enter 换行）`,
            onCompositionStart: composition.onCompositionStart,
            onCompositionEnd: composition.onCompositionEnd,
            onKeyDown: event => {
              if (composerShouldSubmitOnEnter(event, composition)) {
                event.preventDefault()
                void send()
              }
            },
            onChange: event => {
              const text = event.target.value
              setDraft(text)
              sharedDrafts.set(draftKey, text)
            },
          }),
          h('div', { className: 'kode-remote-composer-bar' },
            h('span', { className: 'kode-remote-composer-meta' },
              deviceStateDot(state),
              `${device.name || device.device_id}${session.backend_key ? ` · ${session.backend_key}` : ''}`,
            ),
            h('div', { className: 'kode-remote-composer-actions' },
              sessionBusy && h(Button, { size: 'sm', variant: 'outline', type: 'button', disabled: !canOperate, onClick: () => void interrupt() }, '中断'),
              !sessionBusy && h(Button, { size: 'sm', variant: 'ghost', type: 'button', disabled: !canOperate, onClick: () => void interrupt() }, '中断'),
              h(Button, { size: 'sm', type: 'submit', variant: 'primary', disabled: !canOperate || busy || !draft.trim() }, busy ? '正在发送…' : '发送'),
            ),
          ),
        ),
      ),
    )
  }
