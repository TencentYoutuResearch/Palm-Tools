import { basename } from 'node:path'
import { admitHostRequest } from './host-admission.js'

const PATH = '/api/kode/mentions'
const OVERVIEW_TTL_MS = 15_000
const DETAIL_TTL_MS = 10_000
const NODE_PROBE_TIMEOUT_MS = 2500

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

const normalizeSshHost = value => String(value ?? '').trim().split('@').at(-1).toLowerCase()

const isBotWorkspacePath = cwd => {
  const normalized = String(cwd ?? '').replace(/\\/g, '/')
  return /(?:^|\/)\.kode\/pa(?:\/|$)/.test(normalized) || normalized.includes('/.kode/plugins/bots/') || normalized.includes('/plugins/bots/')
}

const isBotMainPath = (cwd, botId) => {
  if (!cwd || !botId) return false
  const normalized = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.endsWith(`/bots/${botId}`)
}

const cleanText = (value, max = 160) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Extract unique bots advertised on a remote node's session list.
 * Cloud and bridged nodes expose `bot_id`/`bot_name`/`bot_tagline` on sessions
 * even when no direct remote `/api/kode/bots` endpoint is reachable.
 */
export function extractRemoteBotsFromSessions(sessions, node) {
  const byId = new Map()
  for (const row of Array.isArray(sessions) ? sessions : []) {
    const id = typeof row?.bot_id === 'string' && row.bot_id.trim() ? row.bot_id.trim() : ''
    if (!id) continue
    const name = cleanText(row.bot_name || id, 80)
    const tagline = cleanText(row.bot_tagline || '', 160)
    const sessionId = row.id != null ? String(row.id) : ''
    // The remote hub's own address for this row; dispatches send to it.
    const messagingId = typeof row.messaging_session_id === 'string' ? row.messaging_session_id.trim() : ''
    const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : ''
    const backendKey = typeof row.backend_key === 'string' && row.backend_key.trim() ? row.backend_key.trim() : ''
    // `bot_kind: main` is authoritative. A bot workspace cwd is only a hint:
    // subtask sessions often run in that same directory and must not win just
    // because the session list happens to be ordered by recency.
    const mainRank = row.bot_kind === 'main' ? 2 : isBotMainPath(cwd, id) ? 1 : 0
    const existing = byId.get(id)
    if (!existing) {
      byId.set(id, {
        id,
        name,
        tagline,
        backend_key: backendKey,
        main_session_id: mainRank && sessionId ? sessionId : '',
        messaging_session_id: mainRank && sessionId ? messagingId : '',
        main_rank: mainRank,
        latest_session_id: sessionId,
        cwd: isBotWorkspacePath(cwd) ? '' : cwd,
        node_id: node.node_id,
        node_name: node.name,
        transport: node.transport,
        ssh_host: node.ssh_host ?? null,
        online: node.online && row.owner_alive !== false,
      })
      continue
    }
    if (mainRank > existing.main_rank && sessionId) {
      existing.main_session_id = sessionId
      existing.messaging_session_id = messagingId
      existing.main_rank = mainRank
    }
    if (Number(sessionId) > Number(existing.latest_session_id)) existing.latest_session_id = sessionId
    if (!existing.tagline && tagline) existing.tagline = tagline
    if (!existing.backend_key && backendKey) existing.backend_key = backendKey
    if (!existing.cwd && cwd && !isBotWorkspacePath(cwd)) existing.cwd = cwd
    if (row.owner_alive !== false && node.online) existing.online = true
  }
  return [...byId.values()].map(({ main_rank, ...bot }) => bot)
}

/** Derive workspace entries from session working directories when no workspace catalog exists. */
export function extractWorkspacesFromSessions(sessions, limit = 12) {
  const counts = new Map()
  for (const row of Array.isArray(sessions) ? sessions : []) {
    const cwd = typeof row?.cwd === 'string' ? row.cwd.trim() : ''
    if (!cwd || isBotWorkspacePath(cwd)) continue
    counts.set(cwd, (counts.get(cwd) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path, session_count]) => ({
      name: basename(path.replace(/[\\/]+$/, '')) || path,
      path,
      session_count,
    }))
}

function mergeWorkspaces(primary, secondary, limit = 15) {
  const seen = new Map()
  for (const list of [primary, secondary]) {
    for (const item of Array.isArray(list) ? list : []) {
      const path = typeof item?.path === 'string' ? item.path.trim() : ''
      if (!path || isBotWorkspacePath(path)) continue
      const name = cleanText(item.name || item.title || basename(path.replace(/[\\/]+$/, '')) || path, 80)
      const prev = seen.get(path)
      if (!prev) {
        seen.set(path, {
          name,
          path,
          ...(item.session_count ? { session_count: Number(item.session_count) } : {}),
        })
      } else if (!prev.session_count && item.session_count) {
        prev.session_count = Number(item.session_count)
      }
    }
  }
  return [...seen.values()].slice(0, limit)
}

function mergeBots(primary, secondary) {
  const byId = new Map()
  for (const list of [primary, secondary]) {
    for (const bot of Array.isArray(list) ? list : []) {
      if (!bot?.id) continue
      const prev = byId.get(bot.id)
      if (!prev) {
        byId.set(bot.id, { ...bot })
      } else {
        byId.set(bot.id, {
          ...prev,
          name: prev.name || bot.name,
          tagline: prev.tagline || bot.tagline,
          backend_key: prev.backend_key || bot.backend_key,
          main_session_id: prev.main_session_id || bot.main_session_id,
          messaging_session_id: prev.main_session_id ? prev.messaging_session_id : bot.messaging_session_id,
          latest_session_id: prev.latest_session_id || bot.latest_session_id,
          cwd: prev.cwd || bot.cwd,
          online: Boolean(prev.online || bot.online),
        })
      }
    }
  }
  return [...byId.values()]
}

function resolveBotMainSession(bot) {
  if (!bot) return ''
  if (typeof bot.main_session_id === 'string' && bot.main_session_id.trim()) return bot.main_session_id.trim()
  if (typeof bot.main_session === 'string' && bot.main_session.trim()) return bot.main_session.trim()
  if (bot.main_session && typeof bot.main_session === 'object' && bot.main_session.session_id) {
    return String(bot.main_session.session_id)
  }
  return ''
}

function formatLocalBot(bot, localNode) {
  const avatar = typeof bot.avatar === 'string' && bot.avatar.trim() ? bot.avatar.trim() : undefined
  const agentType = typeof bot.agent_type === 'string' && bot.agent_type.trim() ? bot.agent_type.trim() : undefined
  return {
    id: String(bot.id),
    name: cleanText(bot.name || bot.id, 80),
    tagline: cleanText(bot.tagline || bot.description || bot.persona || '', 160),
    backend_key: cleanText(bot.backend_key || bot.backend || '', 60),
    ...(agentType ? { agent_type: agentType } : {}),
    ...(avatar ? { avatar } : {}),
    main_session_id: resolveBotMainSession(bot),
    node_id: localNode?.node_id ?? 'local',
    node_name: localNode?.name ?? '此计算机',
    transport: 'local',
    ssh_host: null,
    online: bot.archived !== true,
  }
}

function formatRemoteDshBot(bot, node) {
  const mainSessionId = resolveBotMainSession(bot)
  const avatar = typeof bot.avatar === 'string' && bot.avatar.trim() ? bot.avatar.trim() : undefined
  const agentType = typeof bot.agent_type === 'string' && bot.agent_type.trim() ? bot.agent_type.trim() : undefined
  return {
    id: String(bot.id),
    name: cleanText(bot.name || bot.id, 80),
    tagline: cleanText(bot.tagline || bot.description || bot.persona || '', 160),
    backend_key: cleanText(bot.backend_key || bot.backend || '', 60),
    ...(agentType ? { agent_type: agentType } : {}),
    ...(avatar ? { avatar } : {}),
    main_session_id: mainSessionId,
    latest_session_id: mainSessionId,
    cwd: typeof bot.cwd === 'string' ? bot.cwd.trim() : '',
    node_id: node.node_id,
    node_name: node.name,
    transport: node.transport,
    ssh_host: node.ssh_host ?? null,
    online: node.online && bot.archived !== true,
  }
}

function formatRemoteSession(row, node) {
  const id = row?.id != null ? String(row.id) : ''
  if (!id) return null
  const title = cleanText(row.title || row.bot_name || `Session ${id}`, 100)
  return {
    id,
    title,
    cwd: typeof row.cwd === 'string' ? row.cwd.trim() : '',
    backend_key: typeof row.backend_key === 'string' ? row.backend_key.trim() : '',
    bot_id: typeof row.bot_id === 'string' && row.bot_id.trim() ? row.bot_id.trim() : '',
    bot_name: typeof row.bot_name === 'string' && row.bot_name.trim() ? row.bot_name.trim() : '',
    status: typeof row.status === 'string' ? row.status : (row.running ? 'running' : 'idle'),
    node_id: node.node_id,
    node_name: node.name,
    transport: node.transport,
  }
}

async function callWithTimeout(admin, path, timeoutMs = NODE_PROBE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  try {
    return await admin.call(path, undefined, controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

function matchSshHost(node, sshHosts) {
  if (!Array.isArray(sshHosts) || sshHosts.length === 0) return undefined
  const byNodeId = sshHosts.find(row => row.node_id && row.node_id === node.node_id)
  if (byNodeId) return byNodeId
  const nodeSsh = normalizeSshHost(node.transports?.ssh?.host)
  if (nodeSsh) {
    return sshHosts.find(row => normalizeSshHost(row.host) === nodeSsh)
  }
  return undefined
}

async function probeNodeDetail(node, { admin, projectHosts, connectSsh = false }) {
  const encoded = encodeURIComponent(node.node_id)
  const sessionsTask = node.online && !node.synthetic
    ? callWithTimeout(admin, `/api/v1/nodes/${encoded}/sessions`).catch(() => null)
    : Promise.resolve(null)
  const workspacesTask = node.online && !node.synthetic
    ? callWithTimeout(admin, `/api/v1/nodes/${encoded}/workspaces`, 2000).catch(() => null)
    : Promise.resolve(null)
  const inventoryTask = node.online && !node.synthetic
    ? callWithTimeout(admin, `/api/v1/nodes/${encoded}/inventory`, 2000).catch(() => null)
    : Promise.resolve(null)

  let sshBotsTask = Promise.resolve([])
  let sshDirTask = Promise.resolve(null)
  if (node.host_id && projectHosts) {
    const cachedDir = projectHosts.directoryCache?.get(node.host_id) ?? null
    const existingPortal = projectHosts.portals?.get(node.host_id)
    const portalPromise = existingPortal
      ? Promise.resolve(existingPortal)
      : (connectSsh ? projectHosts.connect(node.host_id).catch(() => null) : Promise.resolve(null))
    sshBotsTask = portalPromise
      .then(portal => (portal && typeof portal.bots === 'function' ? portal.bots().catch(() => null) : null))
      .then(result => (Array.isArray(result?.bots) ? result.bots.map(bot => formatRemoteDshBot(bot, node)) : []))
    sshDirTask = cachedDir
      ? Promise.resolve(cachedDir)
      : portalPromise.then(portal => (portal && typeof portal.directory === 'function' ? portal.directory().catch(() => null) : null))
  }

  const [sessionsRes, workspacesRes, inventoryRes, sshBots, sshDir] = await Promise.all([
    sessionsTask, workspacesTask, inventoryTask, sshBotsTask, sshDirTask,
  ])

  const bridgeSessions = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : []
  const dshSessions = Array.isArray(sshDir?.sessions) ? sshDir.sessions : []
  const sessionBots = extractRemoteBotsFromSessions(bridgeSessions, node)
  const bots = mergeBots(sshBots, sessionBots)

  const bridgeWorkspaces = workspacesRes && !workspacesRes.degraded && Array.isArray(workspacesRes.workspaces)
    ? workspacesRes.workspaces
    : []
  const dshWorkspaces = Array.isArray(sshDir?.workspaces) ? sshDir.workspaces : []
  const derivedWorkspaces = extractWorkspacesFromSessions(bridgeSessions)
  const workspaces = mergeWorkspaces([...dshWorkspaces, ...bridgeWorkspaces], derivedWorkspaces)

  const backendSet = new Set()
  if (inventoryRes && !inventoryRes.degraded && inventoryRes.backends && typeof inventoryRes.backends === 'object') {
    for (const [key, info] of Object.entries(inventoryRes.backends)) {
      if (info && info.available !== false) backendSet.add(key)
    }
  }
  if (Array.isArray(inventoryRes?.agents)) {
    for (const agent of inventoryRes.agents) {
      if (typeof agent === 'string' && agent) backendSet.add(agent)
      else if (agent?.key) backendSet.add(String(agent.key))
    }
  }
  for (const row of bridgeSessions) if (typeof row?.backend_key === 'string' && row.backend_key) backendSet.add(row.backend_key)
  for (const bot of bots) if (bot.backend_key) backendSet.add(bot.backend_key)

  const seenSessionIds = new Set()
  const formattedSessions = []
  for (const raw of [...bridgeSessions, ...dshSessions]) {
    const item = formatRemoteSession(raw, node)
    if (!item || seenSessionIds.has(item.id)) continue
    seenSessionIds.add(item.id)
    formattedSessions.push(item)
    if (formattedSessions.length >= 15) break
  }

  const online = Boolean(node.online || sshDir?.status === 'online' || sshBots.length > 0 || bridgeSessions.length > 0)
  return {
    node_id: node.node_id,
    name: node.name,
    transport: node.transport,
    online,
    ssh_host: node.ssh_host ?? null,
    host_id: node.host_id ?? null,
    backends: [...backendSet],
    bots,
    workspaces,
    sessions: formattedSessions,
    session_count: Math.max(bridgeSessions.length, dshSessions.length, formattedSessions.length),
  }
}

/**
 * Aggregate local bots, remote nodes (SSH + Cloud), remote bots, workspaces, and sessions
 * into a single fast catalog for the `@` mention menu.
 */
export async function buildMentionsCatalog({ admin, projectHosts = null, targetNodeId = '', connectSsh = false }) {
  const [botsRes, nodesRes] = await Promise.all([
    callWithTimeout(admin, '/api/v1/messaging/workbench/bots', 2500).catch(() => ({ bots: [] })),
    callWithTimeout(admin, '/api/v1/nodes', 2500).catch(() => ({ nodes: [] })),
  ])
  const rawNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : []
  const sshHosts = Array.isArray(projectHosts?.hosts) ? projectHosts.hosts : []

  const localRaw = rawNodes.find(row => row?.is_local)
  const localNode = {
    node_id: localRaw?.node_id ?? 'local',
    name: cleanText(localRaw?.display_name || '此计算机', 80),
  }
  const localBots = (Array.isArray(botsRes?.bots) ? botsRes.bots : [])
    .filter(bot => bot && bot.id && bot.archived !== true)
    .map(bot => formatLocalBot(bot, localNode))

  const matchedSshIds = new Set()
  const descriptors = []
  for (const row of rawNodes) {
    if (!row || row.is_local) continue
    const ssh = matchSshHost(row, sshHosts)
    if (ssh) matchedSshIds.add(ssh.id)
    const sshHost = ssh?.host ?? row.transports?.ssh?.host ?? null
    const rawName = ssh?.name || (row.display_name && row.display_name !== 'remote' ? row.display_name : '') || sshHost || row.node_id
    descriptors.push({
      node_id: String(row.node_id),
      name: cleanText(rawName, 80),
      transport: String(row.preferred_transport || (ssh ? 'ssh' : 'cloud')),
      online: Boolean(row.online),
      ssh_host: sshHost,
      host_id: ssh?.id ?? null,
      synthetic: false,
    })
  }
  for (const ssh of sshHosts) {
    if (matchedSshIds.has(ssh.id)) continue
    const cachedDir = projectHosts?.directoryCache?.get(ssh.id)
    descriptors.push({
      node_id: String(ssh.node_id || `ssh:${ssh.id}`),
      name: cleanText(ssh.name || ssh.host || ssh.id, 80),
      transport: 'ssh',
      online: Boolean(projectHosts?.portals?.has(ssh.id) || cachedDir?.status === 'online'),
      ssh_host: ssh.host ?? null,
      host_id: ssh.id,
      synthetic: !ssh.node_id,
    })
  }

  if (targetNodeId) {
    const target = descriptors.find(row => row.node_id === targetNodeId || row.name === targetNodeId || row.host_id === targetNodeId)
    if (!target) return { node: null, fetched_at: Date.now() }
    const detail = await probeNodeDetail(target, { admin, projectHosts, connectSsh: true })
    return { node: detail, fetched_at: Date.now() }
  }

  const nodes = await Promise.all(
    descriptors.map(descriptor => probeNodeDetail(descriptor, { admin, projectHosts, connectSsh })),
  )
  nodes.sort((a, b) => Number(b.online) - Number(a.online) || b.bots.length - a.bots.length || a.name.localeCompare(b.name))
  const remoteBots = nodes.flatMap(node => node.bots)

  return {
    local_node: localNode,
    local_bots: localBots,
    nodes,
    remote_bots: remoteBots,
    fetched_at: Date.now(),
  }
}

export function registerMentionsApi(ctx, admin) {
  let overviewCache = null
  let overviewInflight = null
  const detailCache = new Map()
  const detailInflight = new Map()

  const loadOverview = async refresh => {
    if (!refresh && overviewCache && Date.now() - overviewCache.fetched_at < OVERVIEW_TTL_MS) {
      return overviewCache
    }
    if (!refresh && overviewInflight) return overviewInflight
    const projectHosts = ctx.get?.('kodeProjectHosts') ?? null
    const task = buildMentionsCatalog({ admin, projectHosts, connectSsh: false })
      .then(result => {
        overviewCache = result
        return result
      })
      .finally(() => {
        if (overviewInflight === task) overviewInflight = null
      })
    overviewInflight = task
    return task
  }

  const loadNodeDetail = async (nodeId, refresh) => {
    const cached = detailCache.get(nodeId)
    if (!refresh && cached && Date.now() - cached.fetched_at < DETAIL_TTL_MS) return cached
    if (!refresh && detailInflight.has(nodeId)) return detailInflight.get(nodeId)
    const projectHosts = ctx.get?.('kodeProjectHosts') ?? null
    const task = buildMentionsCatalog({ admin, projectHosts, targetNodeId: nodeId, connectSsh: true })
      .then(result => {
        detailCache.set(nodeId, result)
        return result
      })
      .finally(() => {
        if (detailInflight.get(nodeId) === task) detailInflight.delete(nodeId)
      })
    detailInflight.set(nodeId, task)
    return task
  }

  return ctx.webServer.register({
    kind: 'exact',
    path: PATH,
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted) return json(res, admitted.rejection, { error: 'authentication required' })
      if (admitted.peer.principal.kind !== 'owner') return json(res, 403, { error: 'Host owner required' })
      if (req.method !== 'GET') return json(res, 405, { error: 'GET required' })
      try {
        const query = new URL(req.url, 'http://localhost').searchParams
        const refresh = query.get('refresh') === '1'
        const targetNode = query.get('node')?.trim() || ''
        if (targetNode) {
          return json(res, 200, await loadNodeDetail(targetNode, refresh))
        }
        return json(res, 200, await loadOverview(refresh))
      } catch (error) {
        return json(res, 500, { error: error.message || 'Failed to load mention targets' })
      }
    },
  })
}
