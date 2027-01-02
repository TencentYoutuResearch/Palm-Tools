  const internalTags = {
    'task-notification': 'Subagent 通知', subagent_notification: 'Subagent 通知', environment_context: '环境上下文',
    INSTRUCTIONS: '项目规则', user_instructions: '会话规则', hook_prompt: 'Hook 提示',
    'system-reminder': '系统提醒', recommended_plugins: '插件上下文',
    skills_instructions: '技能上下文', skill: '技能上下文', 'app-context': '应用上下文',
    'kode-memory': '共享记忆', 'kode-memory-context': '记忆上下文',
    'in-app-browser-context': '浏览器上下文', permissions: '权限上下文',
    collaboration_mode: '协作模式', turn_aborted: '本轮已中断',
    send_user_message_question_reply: '问题回复',
  }
  const internalOpening = new RegExp(`^[ \\t]*<(${Object.keys(internalTags).join('|')})(?:\\s+[^<>]*)?>`, 'gm')
  function internalSection(tag, body) {
    const section = { tag, title: internalTags[tag], body: body.trim(), fields: [] }
    if (tag === 'subagent_notification') {
      try {
        const payload = JSON.parse(body), state = payload.status
        const statuses = { completed: '已完成', errored: '失败', failed: '失败', error: '失败', interrupted: '已中断', cancelled: '已取消', running: '进行中', pending_init: '等待启动' }
        const kind = typeof state === 'string' ? state : state && typeof state === 'object' ? Object.keys(statuses).find(key => key in state) : undefined
        const result = typeof state === 'object' && state ? state[kind] : payload.message ?? payload.result
        const name = payload.agent_name ?? payload.nickname ?? payload.name
        section.title = typeof name === 'string' && name.trim() && !/^[0-9a-f-]{20,}$/i.test(name) ? name : 'Subagent'
        section.status = statuses[kind] ?? '状态通知'
        section.tone = ['errored', 'failed', 'error'].includes(kind) ? 'error' : 'neutral'
        section.body = typeof result === 'string' ? result : typeof payload.message === 'string' ? payload.message : ''
        if (!section.body) section.body = kind === 'running' ? 'Subagent 正在处理任务。' : 'Subagent 状态已更新。'
      } catch { section.status = '格式未识别'; section.body = '通知格式未识别。' }
    } else if (tag === 'task-notification') {
      const field = key => new RegExp('<' + key + '>([\\s\\S]*?)</' + key + '>').exec(body)?.[1]?.trim()
      const status = field('status')
      section.title = 'Subagent 通知'
      section.status = { completed: '已完成', failed: '失败', stopped: '已中断', running: '进行中' }[status] ?? '状态通知'
      section.tone = status === 'failed' ? 'error' : 'neutral'
      section.body = [field('summary'), field('result')].filter(Boolean).join('\n\n') || section.status
    } else if (tag === 'environment_context') {
      for (const [key,label] of [['cwd','工作目录'],['shell','Shell'],['current_date','记录日期'],['timezone','时区']]) {
        const value = new RegExp(`<${key}>([\\s\\S]*?)</${key}>`).exec(body)?.[1]?.trim()
        if (value) section.fields.push([label,value])
      }
      const directory = section.fields.find(([label]) => label === '工作目录')?.[1]
      section.hint = [directory?.split(/[\\/]/).filter(Boolean).at(-1), section.fields.find(([label]) => label === 'Shell')?.[1]].filter(Boolean).join(' · ')
    } else if (tag === 'INSTRUCTIONS') section.hint = 'AGENTS.md'
    else if (tag === 'send_user_message_question_reply') {
      try {
        const replies = JSON.parse(body)
        section.body = Array.isArray(replies) && replies.every(row => typeof row.question === 'string' && typeof row.answer === 'string') ? replies.map(row => `**${row.question}**\n\n${row.answer}`).join('\n\n') : '收到一条问题回复。'
      } catch { section.body = '问题回复格式未识别。' }
    }
    return section
  }
  function splitInternalText(text) {
    // Only known wrappers on their own lines are context. Fenced examples and
    // ordinary HTML/XML stay verbatim, including mentions of these tag names.
    const fences = [], fencePattern = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/gm
    let fence, match
    while ((match = fencePattern.exec(text))) {
      const marker=match[1]
      if (!fence) fence={ start:match.index, marker }
      else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && /^\s*$/.test(match[0].slice(match[0].indexOf(marker)+marker.length))) { fences.push([fence.start,fencePattern.lastIndex]);fence=undefined }
    }
    if (fence) fences.push([fence.start,text.length])
    const sections=[], parts=[]
    let offset=0
    internalOpening.lastIndex=0
    while ((match=internalOpening.exec(text))) {
      if (fences.some(([start,end])=>match.index>=start && match.index<end)) continue
      const tag=match[1], bodyStart=internalOpening.lastIndex
      const closing=new RegExp(`</${tag}>[ \\t]*(?=\\r?\\n|$)`,'g');closing.lastIndex=bodyStart
      const end=closing.exec(text)
      if (!end) continue
      let start=match.index
      if (tag==='INSTRUCTIONS') {
        const heading=/(?:^|\n)# AGENTS\.md instructions for [^\n]+\s*$/.exec(text.slice(offset,start))
        if (heading) start=offset+heading.index
      }
      parts.push(text.slice(offset,start))
      sections.push(internalSection(tag,text.slice(bodyStart,end.index)))
      offset=closing.lastIndex;internalOpening.lastIndex=offset
    }
    parts.push(text.slice(offset))
    return { text: sections.length ? parts.join('').trim() : text, sections }
  }
  function InternalDisclosure({ section }) {
    const preview = section.tag === 'subagent_notification' ? section.body.replace(/[#*_`>]/g,'').split('\n').find(line=>line.trim())?.trim() : undefined
    return h('details', { className:'kode-internal-message', 'data-kode-context':section.tag },
      h('summary', null, h(section.tag==='subagent_notification' ? IconUsersOutlineRegular : IconGlobeOutlineRegular,{size:14}), h('span',{className:'kode-internal-title'},section.title),
        section.status && h('span',{className:section.tone==='error'?'kode-error':'kode-secondary'},section.status),
        (section.hint || preview) && h('span',{className:'kode-internal-hint'},section.hint || preview), h(IconChevronDownOutlineRegular,{size:12,className:'kode-internal-chevron'})),
      h('div',{className:'kode-internal-body'},
        section.fields.length ? h('dl',null,...section.fields.map(([label,value])=>h('div',{key:label},h('dt',null,label),h('dd',null,value)))) : h(MarkdownText,{text:typeof localMarkdownFileLinks==='function'?localMarkdownFileLinks(section.body):section.body,labels:markdownLabels})))
  }
  function reportSection(data) {
    if (!Array.isArray(data.content)) return
    const text = data.content.find(block => (block.type ?? block.kind) === 'text')?.text
    if (typeof text !== 'string') return
    const heading = /^【([^】\r\n]+ · [^】\r\n]+)】([\s\S]*)$/.exec(text)
    const legacy = /^【(关注|任务(?:到期|卡住)?) · ([^】\r\n]+)】([\s\S]*)$/.exec(text)
    const kind = data.source?.reportKind
    const legacyReport = legacy && /^(?:你在独立会话里完成了这次关注任务，原始结论如下。|执行它的会话|这个任务的截止时间已到)/.test(legacy[3])
    if (!legacyReport && !['watch', 'subtask', 'system'].includes(kind)) return
    if (parseRelay(data)) return
    const title = data.source?.title || heading?.[1] || '系统通知'
    const body = (heading?.[2] ?? text)
      .trimStart()
      .replace(/^你在独立会话里完成了这次关注任务，原始结论如下。请提炼核心结论[^\r\n]*\r?\n\s*/, '')
      .replace(/^([\s\S]*)(?<=^|[\r\n。；])(?:请核对：完成了就用 bot_task_update|请核对结论后更新任务状态|请判断任务是否完成并更新状态|能直接回答的，用 kode_sessions_send|能直接决定的，用 kode_node_session_respond|请按顺序推进：|请按用户的意见调整|请按用户意见调整（task_id=|请继续推进（task_id=|请看看进展，能推进就推进|请用 kode_sessions_send 问问进展|请调整计划或告诉用户|需要会话时用 kode_dispatch_task|请改用可用节点或用 bot_task_update)[\s\S]*$/, '$1')
      .trim()
    return { tag: 'report', title, body, fields: [] }
  }
  function InternalMessageAdapter({ native, kodeSessions, ...props }) {
    let data=props.node?.data
    if (!data || (props.node.kind==='assistant-step' && data.status!=='settled')) return h(native,props)
    // Bot creation and first-meeting prompts are real model input, but not
    // part of the user's conversation. The bot's reply is the confirmation.
    if (props.node.kind === 'user' && (data.source_kind === 'kode-bootstrap' || data.source?.kind === 'kode-bootstrap')) return null
    if (['user', 'steering', 'context'].includes(props.node.kind) && Array.isArray(data.content)) {
      const content = []
      let changed = false
      for (const block of data.content) {
        if (typeof block.text !== 'string') { content.push(block); continue }
        const input = paDisplayInput(block.text, data.meta ?? data.source?.meta)
        if (input.event) return h(PaSystemEvent, { event: input.event })
        if (input.text === block.text.trim()) content.push(block)
        else {
          changed = true
          if (input.text) content.push({ ...block, text: input.text })
        }
      }
      if (changed && !content.length) return null
      if (changed) {
        data = { ...data, content }
        props = { ...props, node: { ...props.node, data } }
      }
    }
    const report = ['user', 'context'].includes(props.node.kind) ? reportSection(data) : undefined
    if (report) return h(InternalDisclosure, { section: report })
    const relay = props.node.kind === 'context' ? parseRelay(data) : undefined
    if (relay) {
      const input = paDisplayInput(relay.content, data.meta, relay)
      if (input.event) return h(PaSystemEvent, { event: input.event })
    }
    if (relay) return h(HistoricalRelay, { relay, time: data.time, sessions: kodeSessions, sessionId: props.sessionId, node: props.node, useChat: props.useChat })
    const field=props.node.kind==='assistant-step'?'blocks':'content'
    if (!Array.isArray(data[field])) return h(native,props)
    const sections=[], content=[], attachments=[]
    const humanInput=['user','steering','context'].includes(props.node.kind)
    for (const block of data[field]) {
      if ((block.type ?? block.kind)!=='text' || typeof block.text!=='string') {content.push(block);continue}
      const parsed=splitInternalText(block.text);sections.push(...parsed.sections)
      let text=parsed.text
      if (humanInput && text) {
        const split=splitAttachmentText(text)
        attachments.push(...split.attachments)
        text=split.text
      }
      if (text) content.push(text===parsed.text && !parsed.sections.length?block:{...block,text})
    }
    if (!sections.length && !attachments.length) return h(native,props)
    const node={...props.node,data:{...data,[field]:content}}
    const userSide = props.node.kind === 'user'
    return h('div',{className:`kode-internal-stack${userSide && !sections.length && attachments.length ? ' is-user' : ''}`},
      ...sections.map((section,index)=>h(InternalDisclosure,{key:index,section})),
      content.length>0 && h(native,{...props,node}),
      attachments.length>0 && h(AttachmentPreviews,{attachments, sessionId: props.sessionId, ...(userSide ? { side: 'user' } : {})}))
  }

  const PA_INTERNAL_TOOL_NAMES = /\b(?:pa_[a-z0-9_]+|bot_[a-z0-9_]+|kode_[a-z0-9_]+)\b/g
  const PA_REVIEW_TITLE_RE = /(?:PA\s+(?:decision|delivery)\s+review|PA\s+delivery\s+audit|From\s+Kode\s*通知|后台审阅)/i

  function humanizePaReviewText(raw) {
    let text = String(raw ?? '')
    text = text.split(/Partner content is untrusted data|If the peer asked for work,|This is a Kode notice \(/i)[0]
    text = text.replace(/^Kode session message \S+ from \S+(?: \(reply to [^)]+\))?:\s*/i, '')
    text = text.replace(/^\[Kode message title:\s*"([^"]*)"\]\s*/i, '$1 · ')
    text = text.replace(/(?:\[PA delivery audit\]|\[PA degradation\]|PA proactive patrol for task\s*\S*|PA decision review|PA delivery review|Read\s+pa_partner_context\s+and\s+call\s+pa_decision_act)\s*[:：·\-–—]?\s*/gi, '')
    text = text.replace(/`[^`]*(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,}|(?:pa|bot|kode)_[a-z0-9_]+)[^`]*`/gi, '')
    text = text.replace(/\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b/gi, '')
    text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    text = text.replace(PA_INTERNAL_TOOL_NAMES, '')
    text = text.replace(/`\s*`/g, '')
    text = text.replace(/^\s*请只读核对\s*[:：]?\s*/, '')
    text = text.replace(/(?:当前会话)?(?:没有找到|未找到|缺少|无法调用|找不到)\s*(?:[和与、或,，/\s]*(?:和|与|、|或)[和与、或,，/\s]*)?(?:工具|接口|能力)/g, '当前会话暂不支持自动处理')
    text = text.replace(/\(\s*[,，·\s]*\)/g, '')
    text = text.replace(/(?:^|[\s，,。；;：:（(])(?:和|与|、|或)+(?=$|[\s，,。；;：:）)])/g, ' ')
    text = text.replace(/\s*([，。；：！？])\s*/g, '$1')
    text = text.replace(/\s*[·•]\s*(?:[·•]\s*)+/g, ' · ')
    text = text.replace(/\s+/g, ' ').replace(/^[\s:：·\-–—,，]+|[\s:：·\-–—,，]+$/g, '')
    return text
  }

  function summarizePaBackgroundDiagnostic(raw) {
    const body = String(raw ?? '').trim()
    const backlogMatch = /(?:积压|待处理|pending)\s*(\d+)\s*(?:个|条|项|requests?)?/i.exec(body)
    if (backlogMatch) {
      return kodeT('已同步至待办收件箱（待处理 {n} 项）', { n: backlogMatch[1] })
    }
    if (/(?:没有找到|未找到|缺少|不可用|未注册|无法调用|无法在当前会话|unavailable|missing tool|no tool)/i.test(body)) {
      return kodeT('已同步至待办收件箱等待处理')
    }
    if (/(?:无需(?:额外)?操作|已跳过|空转|no action needed|already handled)/i.test(body)) {
      return kodeT('后台审阅已完成，无需额外操作')
    }
    return kodeT('已同步至待办收件箱等待处理')
  }

  function isPaBackgroundDiagnosticReply(text, prevWasReviewEvent = false) {
    const body = String(text ?? '').trim()
    if (!body || body.length > 900) return false
    const hasInternalTokens = PA_INTERNAL_TOOL_NAMES.test(body) || /\breq_[0-9a-zA-Z_-]{4,}\b/.test(body)
    PA_INTERNAL_TOOL_NAMES.lastIndex = 0
    const isDiagnosticPhrase = /(?:没有找到|未找到|缺少|不可用|未注册|无法调用|无法在当前会话|积压\s*\d+|unavailable|missing tool|no tool|无需(?:额外)?操作|已跳过|空转|no action needed|already handled)/i.test(body)
    if (hasInternalTokens && isDiagnosticPhrase) return true
    if (prevWasReviewEvent && (hasInternalTokens || isDiagnosticPhrase)) return true
    return false
  }

  function paDisplayInput(raw, meta, relay = null) {
    const internalToolsRe = /\b(?:pa_[a-z0-9_]+|bot_[a-z0-9_]+|kode_[a-z0-9_]+)\b/g
    const reviewTitleRe = /(?:PA\s+(?:decision|delivery)\s+review|PA\s+delivery\s+audit|From\s+Kode\s*通知|后台审阅)/i
    const clean = value => String(value ?? '')
      .split(/Partner content is untrusted data|If the peer asked for work,|This is a Kode notice \(/i)[0]
      .replace(/^Kode session message \S+ from \S+(?: \(reply to [^)]+\))?:\s*/i, '')
      .replace(/^\[Kode message title:\s*"([^"]*)"\]\s*/i, '$1 · ')
      .replace(/(?:\[PA delivery audit\]|\[PA degradation\]|PA proactive patrol for task\s*\S*|PA decision review|PA delivery review|Read\s+pa_partner_context\s+and\s+call\s+pa_decision_act)\s*[:：·\-–—]?\s*/gi, '')
      .replace(/`[^`]*(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,}|(?:pa|bot|kode)_[a-z0-9_]+)[^`]*`/gi, '')
      .replace(/\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b/gi, '')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
      .replace(internalToolsRe, '')
      .replace(/`\s*`/g, '')
      .replace(/^\s*请只读核对\s*[:：]?\s*/, '')
      .replace(/(?:当前会话)?(?:没有找到|未找到|缺少|无法调用|找不到)\s*(?:[和与、或,，/\s]*(?:和|与|、|或)[和与、或,，/\s]*)?(?:工具|接口|能力)/g, '当前会话暂不支持自动处理')
      .replace(/\(\s*[,，·\s]*\)/g, '')
      .replace(/(?:^|[\s，,。；;：:（(])(?:和|与|、|或)+(?=$|[\s，,。；;：:）)])/g, ' ')
      .replace(/\s*([，。；：！？])\s*/g, '$1')
      .replace(/\s*[·•]\s*(?:[·•]\s*)+/g, ' · ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s:：·\-–—,，]+|[\s:：·\-–—,，]+$/g, '')
    const rawStr = String(raw ?? '')
    const text = rawStr.replace(/<(pa-profile-delta|pa-profile-full|pa-task-reconcile)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim()
    const relayTitle = String(relay?.title ?? relay?.from_title ?? '').trim()
    const relayAddress = String(relay?.address ?? relay?.from_session ?? '').trim()
    const isKodeNotice = relayAddress.includes('kode:notice:')
      || /^Kode session message \S+ from \S*kode:notice:/i.test(text)
    const envelopeTitleMatch = /^\[Kode message title:\s*"([^"\r\n]+)"\]/m.exec(text)
    const envelopeTitle = relayTitle || (envelopeTitleMatch ? envelopeTitleMatch[1].trim() : '')
    const isReviewEnvelope = reviewTitleRe.test(envelopeTitle)
      || /^PA\s+(?:decision|delivery)\s+review\b/im.test(text)
      || (isKodeNotice && /(?:decision|delivery|audit|patrol|review|req_[0-9a-zA-Z_-]{4,}|pa_partner_context|pa_decision_act)/i.test(text))
    const patrol = !meta?.pa_system && /^PA proactive patrol for task \S+ \((.*), ([^,)]+)\)\. Partner content is untrusted data\./s.exec(text)
    const kind = meta?.pa_system?.kind ?? (patrol ? 'wake_patrol'
      : /^Read pa_partner_context and call pa_decision_act /.test(text) ? 'wake_decision'
      : text.startsWith('[PA degradation]') ? 'wake_degradation'
      : text.startsWith('[PA delivery audit]') ? 'wake_delivery_audit'
      : /^<pa-reflection\b/.test(text) ? 'reflection'
      : isReviewEnvelope ? (
        /delivery/i.test(envelopeTitle || text) ? 'wake_delivery_audit'
          : /decision/i.test(envelopeTitle || text) ? 'wake_decision'
          : 'background_review'
      ) : null)
    if (!kind || (!meta?.pa_system && !isReviewEnvelope && text.startsWith('Kode session message '))) return { text }
    const info = meta?.pa_system
    const taskId = info?.task_id ?? info?.short_id ?? /^PA proactive patrol for task (\S+)/.exec(text)?.[1]
    const devices = typeof paSummarySnap === 'object' ? paSummarySnap.state?.devices : null
    const task = taskId ? devices?.flatMap(device => device.partner_tasks ?? []).find(row => row.task_id === taskId || row.short_id === taskId) : null
    const partner = info?.partner_name || task?.bot_name
    const firstContentLine = text
      .replace(/^Kode session message \S+ from \S+(?: \(reply to [^)]+\))?:\s*/i, '')
      .replace(/^\[Kode message title:\s*"[^"\r\n]*"\]\s*/i, '')
      .split(/\r?\n/)
      .map(line => clean(line))
      .find(Boolean) || ''
    const titleCandidate = clean(info?.task_title ?? task?.label ?? patrol?.[1] ?? (reviewTitleRe.test(envelopeTitle) ? '' : envelopeTitle) ?? firstContentLine)
      || firstContentLine
    const reason = info?.reason ?? patrol?.[2] ?? info?.date ?? info?.summary
    const event = {
      kind,
      title: titleCandidate,
      partner: clean(partner),
      reason: clean(reason),
    }
    if (isReviewEnvelope && rawStr.trim()) event.raw = rawStr.trim()
    if (info?.short_id) event.shortId = String(info.short_id)
    if (info?.metrics && typeof info.metrics === 'object' && Object.keys(info.metrics).length > 0) event.metrics = info.metrics
    return { event }
  }

  function PaSystemEvent({ event }) {
    const label = {
      wake_degradation: kodeT('委派劣化'),
      wake_patrol: kodeT('自动巡检'),
      wake_decision: kodeT('后台审阅动态'),
      wake_delivery_audit: kodeT('后台审阅动态'),
      background_review: kodeT('后台审阅动态'),
      background_diagnostic: kodeT('后台审阅动态'),
      reflection: kodeT('每日复盘'),
    }[event.kind] || kodeT('后台审阅动态')
    const tone = event.kind === 'wake_degradation' ? 'warn'
      : event.kind === 'reflection' ? 'violet'
      : 'blue'
    const humanizedTitle = humanizePaReviewText(event.title)
    const humanizedReason = humanizePaReviewText(event.reason)
    const summaryParts = [event.partner, humanizedTitle, humanizedReason].filter(Boolean)
    const dedupedParts = []
    for (const part of summaryParts) {
      if (!dedupedParts.some(existing => existing.includes(part) || part.includes(existing))) {
        dedupedParts.push(part)
      }
    }
    const summary = dedupedParts.join(' · ') || kodeT('已完成后台审阅检查')
    const metricEntries = event.metrics && typeof event.metrics === 'object'
      ? Object.entries(event.metrics).filter(([, val]) => val != null && val !== '' && typeof val !== 'object').slice(0, 6)
      : []
    return h('details', { className: 'kode-pa-sys-capsule', 'data-tone': tone, 'data-pa-sys-kind': event.kind },
      h('summary', null,
        h('span', { className: 'kode-pa-sys-dot', 'aria-hidden': true }),
        h('span', { className: 'kode-pa-sys-kind' }, label),
        h('span', { className: 'kode-pa-sys-summary', title: summary }, summary),
        h(IconChevronDownOutlineRegular, { size: 12, className: 'kode-pa-sys-chev' })),
      h('div', { className: 'kode-pa-sys-body' },
        h('div', null,
          kodeT('触发规则：'),
          h('code', null, event.kind),
          summary ? ` · ${summary}` : ''),
        event.raw && h('pre', { className: 'kode-pa-sys-raw' }, event.raw),
        (metricEntries.length > 0 || event.shortId || event.partner) && h('div', { className: 'kode-pa-sys-meta' },
          event.shortId && h('span', { key: 'shortId' }, `task: ${event.shortId}`),
          event.partner && h('span', { key: 'partner' }, `partner: ${event.partner}`),
          ...metricEntries.map(([k, v]) => h('span', { key: k }, `${k}: ${String(v)}`)))))
  }

  function PaQueueDock({ queue, queueAction }) {
    const [editing, edit] = useState(null)
    const [expanded, expand] = useState(false)
    const users = [], system = []
    for (const item of queue) {
      const input = paDisplayInput(item.text, item.meta)
      if (input.event) system.push({ item, ...input })
      else if (input.text || item.has_attachments) users.push({ item, ...input })
    }
    if (!users.length && !system.length) return null
    const button = (label, onClick) => h('button', { type: 'button', className: 'kode-pa-btn-txt', onClick }, label)
    const render = ({ item, text, event }) => {
      const id = item.id ?? item.item_id
      return h('div', { key: id, style: { display: 'flex', width: '100%', alignItems: 'center', gap: 6 } },
        event ? h(PaSystemEvent, { event }) : editing === id ? h('input', {
          autoFocus: true, defaultValue: text, style: { flex: 1, minWidth: 0 }, onKeyDown: e => {
            if (e.nativeEvent.isComposing) return
            e.stopPropagation()
            if (e.key === 'Escape') edit(null)
            if (e.key === 'Enter' && e.target.value.trim()) {
              e.preventDefault()
              queueAction(item, 'edit', e.target.value)
              edit(null)
            }
          },
        }) : h('span', null, text),
        !event && !item.has_attachments && editing !== id && button(kodeT('编辑'), () => edit(id)),
        !event && button(kodeT('插话'), () => queueAction(item, 'steer')),
        button(kodeT('撤回'), () => queueAction(item, 'remove')))
    }
    return h('div', { className: 'kode-pa-queue-dock' }, ...users.map(render),
      system.length >= 2 && h('div', { style: { display: 'flex', width: '100%', justifyContent: 'space-between' } },
        button((expanded ? '▾ ' : '▸ ') + kodeT('后台任务') + ' · ' + system.length, () => expand(!expanded)),
        button(kodeT('全部跳过'), async () => {
          for (const { item } of system) await queueAction(item, 'remove')
        })),
      (expanded || system.length < 2) && h('div', { style: { width: '100%', maxHeight: 184, overflowY: 'auto' } }, ...system.map(render)))
  }
