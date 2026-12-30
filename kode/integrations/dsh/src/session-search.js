import { parseSessionIntentTitle } from './session-intent.js'
/** Human-name discovery. Routing always uses an address returned by the directory. */
export function searchSessions(directory, query) {
  let changed = false
  const rows = directory.sessions.map(row => {
    const { intent } = parseSessionIntentTitle(row.title, row.intent)
    if (!intent || row.intent === intent) return row
    changed = true
    return { ...row, intent }
  })
  if (changed) directory = { ...directory, sessions: rows }
  if (!query?.trim()) return directory
  const normalize = text => String(text ?? '').normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const needle = normalize(query)
  if (!needle) return { ...directory, sessions: [] }
  const score = session => {
    const title = normalize(session.title)
    if (title === needle) return 3
    if (title.includes(needle)) return 2
    const words = query.trim().split(/\s+/).map(normalize).filter(Boolean)
    return words.length > 1 && words.every(word => title.includes(word)) ? 1 : 0
  }
  return { ...directory, sessions: directory.sessions.map(session => ({ session, score: score(session) })).filter(row => row.score).sort((a, b) => b.score - a.score).map(row => row.session) }
}

export const sessionListParameters = {
  query: { type: 'string', description: 'Session name or partial title.' },
  active_only: { type: 'boolean', description: 'Exclude offline and empty sessions.' },
  include_archived: { type: 'boolean', description: 'Include archived sessions when supported by the backend (default false).' },
  limit: { type: 'integer', minimum: 1, description: 'Maximum sessions returned after filtering. Returns total and truncated.' },
  workspace: { type: 'string', description: 'Workspace name or directory path.' },
  view: { type: 'string', enum: ['full', 'catalog'], description: 'Use catalog for delegation settings without fetching sessions.' },
}

/** Compact delegation override summary for a partner (bot) in session catalogs. */
export function summarizeBotDelegation(delegation) {
  if (delegation == null) return { mode: 'inherit' }
  const roles = Array.isArray(delegation.roles) ? delegation.roles : []
  const enabledRoleCount = roles.filter(role => role && role.enabled !== false).length
  const hasTriggerPrompt = typeof delegation.triggerPrompt === 'string' && delegation.triggerPrompt.trim().length > 0
  return {
    mode: 'override',
    enabled: typeof delegation.enabled === 'boolean' ? delegation.enabled : null,
    hasTriggerPrompt,
    roleCount: roles.length,
    enabledRoleCount,
    roleIds: roles.map(role => role?.id).filter(Boolean).slice(0, 16),
  }
}

export function filterSessionDirectory(directory, args) {
  if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)) {
    throw new Error('Session limit must be a positive integer')
  }
  const result = searchSessions(directory, args.query)
  if (!args.active_only && !args.workspace && args.limit === undefined) return result
  const workspace = args.workspace?.trim().replace(/\/+$/, '').toLowerCase()
  const matching = result.sessions.filter(row => {
    if (args.active_only && (row.online === false || row.status === 'exited' || !row.title?.trim())) return false
    if (!workspace) return true
    const paths = [row.cwd, row.execution_cwd, row.workspace, row.workspace_name]
    return paths.some(raw => {
      if (typeof raw !== 'string') return false
      const path = raw.replace(/\/+$/, '').toLowerCase()
      return path === workspace || path.startsWith(workspace + '/') || path.split('/').at(-1) === workspace
    })
  })
  const sessions = matching.slice(0, args.limit ?? matching.length)
  return { ...result, sessions, total: matching.length, truncated: sessions.length < matching.length }
}

// Keep complete entries and policies together. Full view remains available
// when a large configuration cannot fit in the compact control plane.
export function compactSessionCatalog(catalog) {
  const fits = value => Buffer.byteLength(JSON.stringify(value)) < 10_000
  if (fits(catalog)) return catalog
  const { hosts = [], workspaces = [], agentConfigurations = [], delegationRoles = [], bots, ...policy } = catalog
  const compact = {
    ...policy,
    hosts: [],
    workspaces: [],
    agentConfigurations: [],
    delegationRoles: [],
    ...(Array.isArray(bots) ? { bots: [] } : {}),
    catalogTruncated: true,
  }
  for (const key of ['delegationTrigger', 'sessionNaming']) {
    if (!fits(compact)) delete compact[key]
  }
  const append = (target, item) => {
    target.push(item)
    if (fits(compact)) return true
    target.pop()
    return false
  }
  const workspaceLists = []
  for (const { workspaces: rows = [], ...host } of hosts) {
    const entry = { ...host, workspaces: [] }
    if (append(compact.hosts, entry)) workspaceLists.push([entry.workspaces, rows])
  }
  for (const role of delegationRoles) append(compact.delegationRoles, role)
  if (Array.isArray(bots)) {
    for (const bot of bots) append(compact.bots, bot)
  }
  for (const agent of agentConfigurations) append(compact.agentConfigurations, agent)
  for (const [target, rows] of workspaceLists) {
    for (const workspace of rows) append(target, workspace)
  }
  for (const workspace of workspaces) append(compact.workspaces, workspace)
  return compact
}
