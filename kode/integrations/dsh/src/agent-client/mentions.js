  const MENTION_SESSIONS_PREFIX = 'sessions/'
  const MENTION_TOP_LOCAL_BOTS = 6
  const MENTION_TOP_REMOTE_BOTS = 4
  const MENTION_TOP_NODES = 6
  const MENTION_FOLDED_SESSIONS = 3
  const MENTION_SEARCH_SESSIONS = 6
  const MENTION_REMOTE_FOLDED_SESSIONS = 3
  const MENTION_CACHE_TTL_MS = 15_000
  const MENTION_NODE_TTL_MS = 10_000

  function escapeKodeRefAttr(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/[\r\n]+/g, ' ')
  }

  function unescapeKodeRefAttr(value) {
    return String(value ?? '')
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  }

  function formatKodeRefTag(payload) {
    if (!payload || typeof payload !== 'object') return ''
    const orderedKeys = [
      'kind', 'name', 'id', 'node', 'node_id', 'transport', 'host',
      'online', 'session', 'backend', 'backends', 'bots', 'workspaces', 'path', 'cwd',
    ]
    const attrs = []
    for (const key of orderedKeys) {
      const value = payload[key]
      if (value === undefined || value === null || value === '') continue
      attrs.push(`${key}="${escapeKodeRefAttr(value)}"`)
    }
    return `<kode-ref ${attrs.join(' ')} />`
  }

  function parseKodeRefTag(raw) {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed.startsWith('<kode-ref ') || !trimmed.endsWith('/>')) return null
    const body = trimmed.slice('<kode-ref '.length, -2)
    const attrs = {}
    const attrRe = /([a-z_]+)="([^"]*)"/g
    let match
    while ((match = attrRe.exec(body)) !== null) {
      attrs[match[1]] = unescapeKodeRefAttr(match[2])
    }
    if (!attrs.kind || !attrs.name) return null
    return attrs
  }

  function matchKodeRef(text, from) {
    if (typeof text !== 'string') return undefined
    const re = /<kode-ref\s+(?:[a-z_]+="[^"]*"\s*)*\/>/g
    re.lastIndex = from
    for (let match = re.exec(text); match !== null; match = re.exec(text)) {
      const data = parseKodeRefTag(match[0])
      if (!data) continue
      return {
        id: 'kode-ref',
        start: match.index,
        end: match.index + match[0].length,
        data,
      }
    }
    return undefined
  }

  function formatMachineDrillPrefix(name) {
    const clean = String(name ?? '').trim()
    if (!clean) return '@'
    return /\s/.test(clean) ? `@"${clean}/` : `@${clean}/`
  }

  function parseSessionsDrill(query) {
    const raw = String(query ?? '')
    if (!raw.toLowerCase().startsWith(MENTION_SESSIONS_PREFIX)) return null
    return { subQuery: raw.slice(MENTION_SESSIONS_PREFIX.length) }
  }

  function parseRemoteDrill(query, nodes) {
    const raw = String(query ?? '')
    const slash = raw.indexOf('/')
    if (slash <= 0 || !Array.isArray(nodes) || nodes.length === 0) return null
    const head = raw.slice(0, slash).trim().toLowerCase()
    const rest = raw.slice(slash + 1)
    const node = nodes.find(item =>
      String(item?.name ?? '').trim().toLowerCase() === head ||
      String(item?.node_id ?? '').trim().toLowerCase() === head)
    if (!node) return null
    const sessionsDrill = rest.toLowerCase().startsWith(MENTION_SESSIONS_PREFIX)
    return {
      node,
      sessionsOnly: sessionsDrill,
      subQuery: sessionsDrill ? rest.slice(MENTION_SESSIONS_PREFIX.length) : rest,
    }
  }

  function matchMentionQuery(query, fields) {
    const needle = String(query ?? '').trim().toLowerCase()
    if (!needle) return true
    const haystack = fields.filter(Boolean).join(' ').toLowerCase()
    return needle.split(/\s+/).every(token => haystack.includes(token))
  }

  function parseCandidateJson(value) {
    if (typeof value !== 'string' || !value.startsWith('{')) return null
    try { return JSON.parse(value) } catch { return null }
  }

  function isSessionReferenceItem(item) {
    const parsed = parseCandidateJson(item?.value)
    if (parsed?.kind === 'session') return true
    return item?.icon === 'session'
  }

  function isFileReferenceItem(item) {
    const parsed = parseCandidateJson(item?.value)
    if (parsed?.kind === 'file') return true
    return item?.icon === 'file' || item?.icon === 'folder'
  }

  /**
   * Keep files ahead of sessions and fold excess sessions behind a drillable
   * `@sessions/` entry so long session histories never bury files or partners.
   */
  function foldReferenceCandidates(items, { query = '', limit = MENTION_FOLDED_SESSIONS, searchLimit = MENTION_SEARCH_SESSIONS } = {}) {
    const rows = Array.isArray(items) ? items : []
    const files = []
    const sessions = []
    const other = []
    for (const item of rows) {
      if (isFileReferenceItem(item)) files.push(item)
      else if (isSessionReferenceItem(item)) sessions.push(item)
      else other.push(item)
    }
    const trimmed = String(query ?? '').trim()
    const cap = trimmed ? searchLimit : limit
    if (sessions.length <= cap) {
      return [...files, ...other, ...sessions]
    }
    const visibleSessions = sessions.slice(0, cap)
    const hiddenCount = sessions.length - visibleSessions.length
    const sectionName = visibleSessions[visibleSessions.length - 1]?.section ?? kodeT('会话')
    const moreRow = {
      name: kodeT('更多会话'),
      label: trimmed
        ? `更多匹配会话 (+${hiddenCount})`
        : `展开更多会话 (+${hiddenCount})`,
      description: `共 ${sessions.length} 个会话 · 按 Tab 或点击查看全部`,
      icon: 'session',
      section: sectionName,
      drill: true,
      value: JSON.stringify({
        kind: 'kode-sessions-more',
        query: trimmed,
        hiddenCount,
        total: sessions.length,
      }),
    }
    return [...files, ...other, ...visibleSessions, moreRow]
  }

  const mentionsState = {
    host: 'local',
    data: null,
    fetchedAt: 0,
    inflight: null,
    nodeDetails: new Map(),
    nodeInflight: new Map(),
    listeners: new Set(),
  }

  function emitMentionsUpdate() {
    for (const listener of mentionsState.listeners) {
      try { listener() } catch {}
    }
  }

  function resetMentionsCache(nextHost = transport?.current ?? 'local') {
    mentionsState.host = nextHost
    mentionsState.data = null
    mentionsState.fetchedAt = 0
    mentionsState.inflight = null
    mentionsState.nodeDetails.clear()
    mentionsState.nodeInflight.clear()
    emitMentionsUpdate()
  }

  function fallbackMentionsFromBots() {
    const bots = Array.isArray(botsSnapshot?.data?.bots) ? botsSnapshot.data.bots : []
    const localBots = bots
      .filter(bot => bot && bot.id && bot.archived !== true)
      .map(bot => ({
        id: String(bot.id),
        name: String(bot.name || bot.id),
        tagline: String(bot.tagline || bot.description || ''),
        backend_key: String(bot.backend_key || bot.backend || ''),
        main_session_id: bot.main_session_id ? String(bot.main_session_id) : '',
        node_id: 'local',
        node_name: kodeT('此计算机'),
        transport: 'local',
        ssh_host: null,
        online: true,
      }))
    return { local_node: { node_id: 'local', name: kodeT('此计算机') }, local_bots: localBots, nodes: [], remote_bots: [], fetched_at: 0 }
  }

  function currentMentionsCatalog() {
    const host = transport?.current ?? 'local'
    if (mentionsState.host !== host) return fallbackMentionsFromBots()
    return mentionsState.data ?? fallbackMentionsFromBots()
  }

  function loadMentionsCatalog({ force = false, signal } = {}) {
    const host = transport?.current ?? 'local'
    if (mentionsState.host !== host) resetMentionsCache(host)
    if (!force && mentionsState.data && Date.now() - mentionsState.fetchedAt < MENTION_CACHE_TTL_MS) {
      return Promise.resolve(mentionsState.data)
    }
    if (!force && mentionsState.inflight) return mentionsState.inflight
    const url = force ? '/api/kode/mentions?refresh=1' : '/api/kode/mentions'
    const task = fetchHost(url, { credentials: 'same-origin', cache: 'no-store', signal }, host)
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
      .then(data => {
        if ((transport?.current ?? 'local') !== host) return data
        mentionsState.data = data
        mentionsState.fetchedAt = Date.now()
        if (Array.isArray(data?.nodes)) {
          for (const node of data.nodes) {
            if (!node?.node_id) continue
            const prev = mentionsState.nodeDetails.get(node.node_id)
            if (!prev || prev.fetchedAt < mentionsState.fetchedAt) {
              mentionsState.nodeDetails.set(node.node_id, { node, fetchedAt: mentionsState.fetchedAt })
            }
          }
        }
        emitMentionsUpdate()
        return data
      })
      .catch(() => currentMentionsCatalog())
      .finally(() => {
        if (mentionsState.inflight === task) mentionsState.inflight = null
      })
    mentionsState.inflight = task
    return task
  }

  function loadRemoteNodeDetail(nodeId, { force = false, signal } = {}) {
    const host = transport?.current ?? 'local'
    const cached = mentionsState.nodeDetails.get(nodeId)
    if (!force && cached && Date.now() - cached.fetchedAt < MENTION_NODE_TTL_MS) {
      return Promise.resolve(cached.node)
    }
    if (!force && mentionsState.nodeInflight.has(nodeId)) {
      return mentionsState.nodeInflight.get(nodeId)
    }
    const query = `node=${encodeURIComponent(nodeId)}${force ? '&refresh=1' : ''}`
    const task = fetchHost(`/api/kode/mentions?${query}`, { credentials: 'same-origin', cache: 'no-store', signal }, host)
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
      .then(payload => {
        const detail = payload?.node ?? null
        if (detail && (transport?.current ?? 'local') === host) {
          mentionsState.nodeDetails.set(nodeId, { node: detail, fetchedAt: Date.now() })
          if (mentionsState.data && Array.isArray(mentionsState.data.nodes)) {
            mentionsState.data = {
              ...mentionsState.data,
              nodes: mentionsState.data.nodes.map(row => row.node_id === detail.node_id ? detail : row),
              remote_bots: mentionsState.data.nodes.flatMap(row => (row.node_id === detail.node_id ? detail.bots : row.bots) ?? []),
            }
            emitMentionsUpdate()
          }
        }
        return detail ?? cached?.node ?? null
      })
      .catch(() => cached?.node ?? null)
      .finally(() => {
        if (mentionsState.nodeInflight.get(nodeId) === task) mentionsState.nodeInflight.delete(nodeId)
      })
    mentionsState.nodeInflight.set(nodeId, task)
    return task
  }

  function useMentionsCatalog() {
    useSyncExternalStore(
      fn => { mentionsState.listeners.add(fn); return () => mentionsState.listeners.delete(fn) },
      () => mentionsState.fetchedAt,
    )
    useEffect(() => { void loadMentionsCatalog() }, [])
    return currentMentionsCatalog()
  }

  function transportLabel(transportKind) {
    if (transportKind === 'ssh') return 'SSH'
    if (transportKind === 'cloud') return kodeT('云端')
    if (transportKind === 'local') return kodeT('本机')
    return String(transportKind || '')
  }

  function machineSummaryText(node) {
    const parts = [transportLabel(node.transport), node.online ? kodeT('在线') : kodeT('离线')]
    const botCount = Array.isArray(node.bots) ? node.bots.length : 0
    const wsCount = Array.isArray(node.workspaces) ? node.workspaces.length : 0
    if (botCount > 0) parts.push(`${botCount} 伙伴`)
    if (wsCount > 0) parts.push(`${wsCount} 工作区`)
    else if (node.ssh_host) parts.push(node.ssh_host)
    return parts.filter(Boolean).join(' · ')
  }

  function botDescriptionText(bot, { includeNode = false } = {}) {
    const parts = []
    if (includeNode && bot.node_name) parts.push(`远程 · ${bot.node_name}`)
    if (bot.backend_key) parts.push(bot.backend_key)
    if (bot.tagline) parts.push(bot.tagline)
    else if (!includeNode) parts.push('本地伙伴')
    return parts.join(' · ')
  }

  function buildBotPayload(bot, isRemote) {
    return {
      kind: 'bot',
      name: bot.name,
      id: bot.id,
      node: isRemote ? bot.node_name : 'local',
      ...(isRemote && bot.node_id ? { node_id: bot.node_id } : {}),
      transport: isRemote ? bot.transport : 'local',
      ...(bot.main_session_id ? { session: bot.main_session_id } : {}),
      ...(bot.backend_key ? { backend: bot.backend_key } : {}),
      ...(bot.cwd ? { cwd: bot.cwd } : {}),
    }
  }

  function buildNodePayload(node) {
    const botNames = (node.bots ?? []).map(b => b.name).filter(Boolean).slice(0, 6).join(',')
    const wsNames = (node.workspaces ?? []).map(w => w.name).filter(Boolean).slice(0, 6).join(',')
    const backends = (node.backends ?? []).filter(Boolean).slice(0, 6).join(',')
    return {
      kind: 'node',
      name: node.name,
      node_id: node.node_id,
      transport: node.transport,
      ...(node.ssh_host ? { host: node.ssh_host } : {}),
      online: String(Boolean(node.online)),
      ...(backends ? { backends } : {}),
      ...(botNames ? { bots: botNames } : {}),
      ...(wsNames ? { workspaces: wsNames } : {}),
    }
  }

  function buildWorkspacePayload(ws, node) {
    return {
      kind: 'workspace',
      name: ws.name,
      path: ws.path,
      node: node.name,
      node_id: node.node_id,
      transport: node.transport,
    }
  }

  function buildRemoteSessionPayload(sess, node) {
    return {
      kind: 'session',
      name: sess.title,
      session: sess.id,
      node: node.name,
      node_id: node.node_id,
      transport: node.transport,
      ...(sess.cwd ? { cwd: sess.cwd } : {}),
      ...(sess.backend_key ? { backend: sess.backend_key } : {}),
    }
  }

  function buildRemoteDrillCandidates(node, { subQuery = '', sessionsOnly = false } = {}) {
    const rows = []
    const bots = Array.isArray(node.bots) ? node.bots : []
    const workspaces = Array.isArray(node.workspaces) ? node.workspaces : []
    const sessions = Array.isArray(node.sessions) ? node.sessions : []

    if (!sessionsOnly) {
      const matchedBots = bots.filter(bot => matchMentionQuery(subQuery, [bot.name, bot.tagline, bot.backend_key, bot.id]))
      for (const bot of matchedBots) {
        rows.push({
          name: `${node.name}/${bot.name}`,
          label: bot.name,
          description: botDescriptionText(bot, { includeNode: false }),
          icon: IconUsersOutlineRegular,
          section: `${node.name} · 远程伙伴`,
          value: JSON.stringify(buildBotPayload(bot, true)),
        })
      }

      const matchedWs = workspaces.filter(ws => matchMentionQuery(subQuery, [ws.name, ws.path]))
      for (const ws of matchedWs) {
        rows.push({
          name: `${node.name}:${ws.name}`,
          label: ws.name,
          description: ws.path,
          icon: IconFolderOpenRegular,
          section: `${node.name} · 远程工作区`,
          value: JSON.stringify(buildWorkspacePayload(ws, node)),
        })
      }
    }

    const matchedSessions = sessions.filter(sess => matchMentionQuery(subQuery, [sess.title, sess.cwd, sess.bot_name, sess.id]))
    const cap = sessionsOnly ? matchedSessions.length : (subQuery.trim() ? MENTION_SEARCH_SESSIONS : MENTION_REMOTE_FOLDED_SESSIONS)
    const visibleSessions = matchedSessions.slice(0, cap)
    for (const sess of visibleSessions) {
      const desc = [sess.bot_name, sess.backend_key, sess.cwd].filter(Boolean).join(' · ')
      rows.push({
        name: sess.title,
        description: desc || `#${sess.id}`,
        icon: 'session',
        section: `${node.name} · 远程会话`,
        value: JSON.stringify(buildRemoteSessionPayload(sess, node)),
      })
    }
    if (!sessionsOnly && matchedSessions.length > visibleSessions.length) {
      const hidden = matchedSessions.length - visibleSessions.length
      rows.push({
        name: kodeT('更多远程会话'),
        label: `展开更多远程会话 (+${hidden})`,
        description: `共 ${node.session_count || matchedSessions.length} 个会话`,
        icon: 'session',
        section: `${node.name} · 远程会话`,
        drill: true,
        value: JSON.stringify({ kind: 'kode-remote-sessions-more', nodeName: node.name, query: subQuery.trim() }),
      })
    }

    if (rows.length === 0) {
      rows.push({
        name: node.name,
        label: `@${node.name}`,
        description: node.online
          ? '直接提及此远程机器（暂未发现伙伴或工作区）'
          : '远程机器当前离线 · 仍可直接提及以告知 Agent',
        icon: node.transport === 'ssh' ? IconRemoteConnectionOutlineRegular : IconGlobeOutlineRegular,
        section: `${node.name} · 远程机器`,
        value: JSON.stringify(buildNodePayload(node)),
      })
    }
    return rows
  }

  function buildTopLevelMentionCandidates(catalog, query) {
    const trimmed = String(query ?? '').trim()
    const rows = []
    const localBots = (catalog.local_bots ?? [])
      .filter(bot => matchMentionQuery(trimmed, [bot.name, bot.tagline, bot.backend_key, bot.id, '伙伴', 'bot']))
    const visibleLocalBots = trimmed ? localBots : localBots.slice(0, MENTION_TOP_LOCAL_BOTS)
    for (const bot of visibleLocalBots) {
      rows.push({
        name: bot.name,
        description: botDescriptionText(bot, { includeNode: false }),
        icon: IconUsersOutlineRegular,
        section: kodeT('伙伴'),
        value: JSON.stringify(buildBotPayload(bot, false)),
      })
    }

    const remoteBots = (catalog.remote_bots ?? [])
      .filter(bot => matchMentionQuery(trimmed, [bot.name, bot.node_name, `${bot.node_name}/${bot.name}`, bot.tagline, bot.backend_key, bot.id, '远程伙伴', '伙伴', 'bot']))
    const visibleRemoteBots = trimmed
      ? remoteBots
      : remoteBots.filter(bot => bot.online).slice(0, MENTION_TOP_REMOTE_BOTS)
    for (const bot of visibleRemoteBots) {
      rows.push({
        name: bot.node_name,
        label: bot.name,
        description: botDescriptionText(bot, { includeNode: true }),
        icon: IconAgentPresetOutlineRegular ?? IconUsersOutlineRegular,
        section: kodeT('伙伴'),
        value: JSON.stringify(buildBotPayload(bot, true)),
      })
    }

    const nodes = (catalog.nodes ?? [])
      .filter(node => matchMentionQuery(trimmed, [
        node.name, node.node_id, node.ssh_host, node.transport,
        ...(node.bots ?? []).map(b => b.name),
        ...(node.workspaces ?? []).map(w => w.name),
        '远程', '机器', '主机', 'remote', 'node',
      ]))
    const visibleNodes = trimmed ? nodes : nodes.slice(0, MENTION_TOP_NODES)
    for (const node of visibleNodes) {
      rows.push({
        name: node.name,
        description: machineSummaryText(node),
        icon: node.transport === 'ssh' ? IconRemoteConnectionOutlineRegular : IconGlobeOutlineRegular,
        section: '远程机器 · 按 Tab 展开伙伴与工作区',
        drill: true,
        value: JSON.stringify(buildNodePayload(node)),
      })
    }
    return rows
  }

  function KodeRefChip({ node, raw }) {
    const data = node?.data ?? {}
    const kind = data.kind || 'node'
    const isRemote = Boolean(data.node && data.node !== 'local')
    const displayLabel = kind === 'bot'
      ? (isRemote ? `${data.node} / ${data.name}` : data.name)
      : kind === 'workspace'
        ? `${data.node || 'remote'}:${data.name}`
        : kind === 'session'
          ? `${data.node || 'remote'} / ${data.name}`
          : data.name
    const badge = kind === 'node'
      ? transportLabel(data.transport)
      : (kind === 'bot' && isRemote ? transportLabel(data.transport) : '')
    const Icon = kind === 'bot'
      ? IconUsersOutlineRegular
      : kind === 'workspace'
        ? IconFolderOpenRegular
        : kind === 'session'
          ? IconMailReadOutlineRegular
          : (data.transport === 'ssh' ? IconRemoteConnectionOutlineRegular : IconGlobeOutlineRegular)
    const detailLines = [
      kind === 'bot' ? (isRemote ? `远程伙伴 · ${data.node}` : '本地伙伴')
        : kind === 'node' ? `远程机器 (${transportLabel(data.transport)}${data.online === 'false' ? ' · 离线' : ' · 在线'})`
          : kind === 'workspace' ? `远程工作区 · ${data.node}`
            : `远程会话 · ${data.node}`,
      data.host ? `Host: ${data.host}` : '',
      data.node_id ? `Node: ${data.node_id}` : '',
      data.backend ? `Backend: ${data.backend}` : '',
      data.backends ? `Backends: ${data.backends}` : '',
      data.bots ? `伙伴: ${data.bots}` : '',
      data.workspaces ? `工作区: ${data.workspaces}` : '',
      data.path ? `Path: ${data.path}` : (data.cwd ? `CWD: ${data.cwd}` : ''),
      data.session ? `Session: ${data.session}` : '',
    ].filter(Boolean).join('\n')

    const chip = h('span', {
      className: `kode-ref-chip kode-ref-chip--${kind}`,
      title: detailLines || raw,
      'data-kode-ref-kind': kind,
    },
      Icon && h(Icon, { size: 13, className: 'kode-ref-chip-icon' }),
      h('span', { className: 'kode-ref-chip-label' }, `@${displayLabel}`),
      badge && h('span', { className: 'kode-ref-chip-badge' }, badge),
    )
    return Tooltip ? h(Tooltip, { label: detailLines || raw, side: 'top', delayMs: 250, portal: true }, chip) : chip
  }

  function MentionQuickButton({ sessionId, sessions, conversation }) {
    const catalog = useMentionsCatalog()
    const localBotCount = catalog.local_bots?.length ?? 0
    const nodeCount = catalog.nodes?.length ?? 0
    const onlineNodeCount = (catalog.nodes ?? []).filter(n => n.online).length
    const remoteBotCount = catalog.remote_bots?.length ?? 0
    const summaryParts = []
    if (localBotCount > 0) summaryParts.push(`${localBotCount} 位伙伴`)
    if (nodeCount > 0) summaryParts.push(`${onlineNodeCount}/${nodeCount} 台远程机器`)
    if (remoteBotCount > 0) summaryParts.push(`${remoteBotCount} 位远程伙伴`)
    const tooltipLabel = summaryParts.length > 0
      ? `@提及：伙伴 · 远程机器 · 文件 · 会话（${summaryParts.join('，')}；远程机器按 Tab 展开）`
      : '@提及：伙伴 · 远程机器 · 文件 · 会话（输入 @ 快速选择）'

    const openMentions = () => {
      void loadMentionsCatalog()
      const binding = sessions?.binding?.(sessionId)
      const conv = binding?.ctx?.get?.('conversation') ?? conversation
      const shell = binding && conv?.input?.for?.(binding.ctx)
      const actions = shell?.actions ?? shell
      if (!shell || typeof actions?.captureInsertion !== 'function' || typeof actions?.insertText !== 'function') return
      shell.focus?.()
      const draft = shell.state?.getSnapshot?.()?.draft ?? ''
      const span = actions.captureInsertion()
      if (!span) return
      const before = draft.slice(0, span.start)
      if (/(?:^|\s)@$/.test(before)) return
      const prefix = before.length > 0 && !/\s$/.test(before) ? ' @' : '@'
      actions.insertText(prefix, span)
    }

    const button = h('button', {
      type: 'button',
      className: 'kode-mention-trigger',
      'aria-label': tooltipLabel,
      onMouseDown: event => event.preventDefault(),
      onClick: openMentions,
    },
      h('span', { className: 'kode-mention-at', 'aria-hidden': true }, '@'),
      h('span', { className: 'kode-mention-label' }, '提及'),
      (localBotCount + onlineNodeCount) > 0 && h('span', { className: 'kode-mention-count' },
        onlineNodeCount > 0 ? `${localBotCount + remoteBotCount}·${onlineNodeCount}` : String(localBotCount)),
    )
    return Tooltip ? h(Tooltip, { label: tooltipLabel, side: 'top', delayMs: 300, portal: true }, button) : button
  }

  function wrapReferenceSource(src) {
    if (!src || src.__kodeMentionWrapped) return () => {}
    const originalCandidates = src.candidates
    const originalHeader = src.header
    const originalOnPick = src.onPick

    src.candidates = async function(session, req) {
      const query = req?.query ?? ''
      const catalog = currentMentionsCatalog()
      // Suppress local files/sessions while drilled into a remote machine (`@Mac-Studio/...`).
      if (parseRemoteDrill(query, catalog.nodes)) return []

      // Dedicated expanded sessions view (`@sessions/...`).
      const sessionsDrill = parseSessionsDrill(query)
      if (sessionsDrill) {
        const items = await originalCandidates.call(this, session, { ...req, query: sessionsDrill.subQuery, quoted: false })
        return (Array.isArray(items) ? items : []).filter(isSessionReferenceItem)
      }

      const items = await originalCandidates.call(this, session, req)
      return foldReferenceCandidates(items, { query })
    }

    src.header = function(session, req) {
      const query = req?.query ?? ''
      const catalog = currentMentionsCatalog()
      if (parseRemoteDrill(query, catalog.nodes)) return undefined
      if (parseSessionsDrill(query)) {
        return [
          { label: kodeT('全部'), value: JSON.stringify({ kind: 'kode-sessions-root' }) },
          { label: kodeT('全部会话'), value: JSON.stringify({ kind: 'kode-sessions-more', query: '' }), current: true },
        ]
      }
      return typeof originalHeader === 'function' ? originalHeader.call(this, session, req) : undefined
    }

    src.onPick = function(event) {
      const parsed = parseCandidateJson(event?.candidate?.value)
      if (parsed?.kind === 'kode-sessions-root') {
        return { text: '@', continue: true }
      }
      if (parsed?.kind === 'kode-sessions-more') {
        return { text: parsed.query ? `@${MENTION_SESSIONS_PREFIX}${parsed.query}` : `@${MENTION_SESSIONS_PREFIX}`, continue: true }
      }
      return originalOnPick.call(this, event)
    }

    src.__kodeMentionWrapped = true
    return () => {
      if (src.__kodeMentionWrapped) {
        src.candidates = originalCandidates
        src.header = originalHeader
        src.onPick = originalOnPick
        delete src.__kodeMentionWrapped
      }
    }
  }

  function installMentionsEnhancement(ctx) {
    ctx.inject(['inputTriggers'], scope => {
      const input = scope.inputTriggers
      if (!input?.registerSource) return
      const unwraps = []
      const maybeWrap = src => {
        if (src && src.trigger === '@' && src.name === 'reference' && !src.__kodeMentionWrapped) {
          unwraps.push(wrapReferenceSource(src))
        }
      }
      if (Array.isArray(input.live?.sources)) {
        for (const src of input.live.sources) maybeWrap(src)
      }
      const originalRegisterSource = methodOf(input, 'registerSource')
      const wrappedRegisterSource = function(src) {
        maybeWrap(src)
        return originalRegisterSource.call(this, src)
      }
      input.registerSource = wrappedRegisterSource
      scope.effect(() => () => {
        if (methodOf(input, 'registerSource') === wrappedRegisterSource) input.registerSource = originalRegisterSource
        for (const restore of unwraps.splice(0)) restore()
      }, 'kode.mentions-reference-wrap')

      const kodeMentionsSource = {
        trigger: '@',
        name: 'kode-mentions',
        order: -10,
        showGroupTitle: false,
        async candidates(_session, req) {
          const query = req?.query ?? ''
          if (parseSessionsDrill(query)) return []
          const catalog = await loadMentionsCatalog({ signal: req?.signal })
          if (req?.signal?.aborted) return []
          const remoteDrill = parseRemoteDrill(query, catalog.nodes)
          if (remoteDrill) {
            const detail = (await loadRemoteNodeDetail(remoteDrill.node.node_id, { signal: req?.signal })) ?? remoteDrill.node
            if (req?.signal?.aborted) return []
            return buildRemoteDrillCandidates(detail, {
              subQuery: remoteDrill.subQuery,
              sessionsOnly: remoteDrill.sessionsOnly,
            })
          }
          return buildTopLevelMentionCandidates(catalog, query)
        },
        header(_session, req) {
          const query = req?.query ?? ''
          const catalog = currentMentionsCatalog()
          const remoteDrill = parseRemoteDrill(query, catalog.nodes)
          if (!remoteDrill) return undefined
          const crumbs = [
            { label: kodeT('全部'), value: JSON.stringify({ kind: 'kode-root' }) },
            {
              label: remoteDrill.node.name,
              value: JSON.stringify({ kind: 'kode-node-crumb', name: remoteDrill.node.name }),
              ...(remoteDrill.sessionsOnly ? {} : { current: true }),
            },
          ]
          if (remoteDrill.sessionsOnly) {
            crumbs.push({
              label: kodeT('远程会话'),
              value: JSON.stringify({ kind: 'kode-remote-sessions-more', nodeName: remoteDrill.node.name, query: '' }),
              current: true,
            })
          }
          return crumbs
        },
        onPick({ candidate, action }) {
          const parsed = parseCandidateJson(candidate?.value)
          if (!parsed) return undefined
          if (parsed.kind === 'kode-root') {
            return { text: '@', continue: true }
          }
          if (parsed.kind === 'kode-node-crumb') {
            return { text: formatMachineDrillPrefix(parsed.name), continue: true }
          }
          if (parsed.kind === 'kode-remote-sessions-more') {
            const base = formatMachineDrillPrefix(parsed.nodeName)
            return { text: `${base}${MENTION_SESSIONS_PREFIX}${parsed.query || ''}`, continue: true }
          }
          if (parsed.kind === 'node' && action === 'drill') {
            return { text: formatMachineDrillPrefix(parsed.name), continue: true }
          }
          if (parsed.kind === 'node') {
            return {
              insert: {
                source: 'kode-mentions',
                ref: JSON.stringify(parsed),
                label: parsed.name,
                appearance: 'session',
                clipboardText: `@${parsed.name}`,
              },
            }
          }
          if (parsed.kind === 'bot') {
            const isRemote = Boolean(parsed.node && parsed.node !== 'local')
            const label = isRemote ? `${parsed.node} / ${parsed.name}` : parsed.name
            const clipboardText = isRemote ? `@${parsed.node}/${parsed.name}` : `@${parsed.name}`
            return {
              insert: {
                source: 'kode-mentions',
                ref: JSON.stringify(parsed),
                label,
                appearance: 'session',
                clipboardText,
              },
            }
          }
          if (parsed.kind === 'workspace') {
            return {
              insert: {
                source: 'kode-mentions',
                ref: JSON.stringify(parsed),
                label: `${parsed.node}:${parsed.name}`,
                appearance: 'folder',
                clipboardText: `@${parsed.node}:${parsed.path}`,
              },
            }
          }
          if (parsed.kind === 'session') {
            return {
              insert: {
                source: 'kode-mentions',
                ref: JSON.stringify(parsed),
                label: `${parsed.node} / ${parsed.name}`,
                appearance: 'session',
                clipboardText: `@${parsed.node}#${parsed.session}`,
              },
            }
          }
          return undefined
        },
        codec: {
          clipboardText(ref) {
            const parsed = parseCandidateJson(ref)
            if (!parsed) return String(ref ?? '')
            if (parsed.kind === 'bot') return parsed.node && parsed.node !== 'local' ? `@${parsed.node}/${parsed.name}` : `@${parsed.name}`
            if (parsed.kind === 'node') return `@${parsed.name}`
            if (parsed.kind === 'workspace') return `@${parsed.node}:${parsed.path}`
            if (parsed.kind === 'session') return `@${parsed.node}#${parsed.session}`
            return String(ref ?? '')
          },
          serialize(ref) {
            const parsed = parseCandidateJson(ref)
            if (!parsed) return Promise.resolve(String(ref ?? ''))
            return Promise.resolve(formatKodeRefTag(parsed))
          },
        },
      }
      scope.effect(() => input.registerSource(kodeMentionsSource), 'kode.mentions-source')
      void loadMentionsCatalog()
    })

    ctx.inject(['uiConversation', 'slots'], scope => {
      if (scope.uiConversation?.userText?.register) {
        scope.effect(() => scope.uiConversation.userText.register({
          id: 'kode-ref',
          order: 15,
          match: matchKodeRef,
        }), 'kode.mentions-user-text-rule')
      }
      scope.slots.inject('conversation.user.text.node', () => scope.slots.register({
        name: 'conversation.user.text.node',
        key: 'kode-ref',
        priority: 100,
      }, KodeRefChip))
      scope.slots.inject('conversation.input.left', () => scope.slots.register({
        name: 'conversation.input.left',
        id: 'kode-mention-trigger',
        order: 10,
        inject: sessionId => ({ sessionId, sessions: scope.get('sessions'), conversation: scope.get('conversation') }),
      }, MentionQuickButton))
    })
  }
