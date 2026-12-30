import { createCliAccess } from './cli-access.js'
import { admitHostRequest } from './host-admission.js'
/** Authenticated Host-local controls for power, extensions, goals and handoff. */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { enqueueCommand } from './native-commands.js'
import { selectedModel } from './native-commands.js'
import { parseGoalInput } from './codex-goal.js'
import { readHandoffHistory } from './handoff-history.js'
import { prepareHandoffBrief } from './handoff-skill.js'
import { readNativeSessionSummary } from './native-session-summary.js'
import { createAgyMcpTerminal } from './agy-mcp-terminal.js'

const HANDOFF_PATH = '/api/v1/messaging/workbench/handoff'
const handoffActions = ['handoff', 'handoff-skill', 'handoff-pending', 'handoff-retry']
const validRequestId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)
const terminalActions = ['mcp-terminal-read', 'mcp-terminal-write', 'mcp-terminal-resize', 'mcp-terminal-close']
const installs = ['sync-source', 'set-package-enabled', 'remove-source', 'set-source-scope', 'set-package-scope', 'resolve-skill-conflict']
const hubActions = ['mcp-status', 'mcp-login', 'power', 'save-source', ...installs]
function normalizeScopeSpec(source, pkg, packageKey) {
  if (!source && !pkg) return { mode: 'disabled', botIds: [], inheritToChildren: false }
  const key = packageKey ?? pkg?.key ?? pkg?.path
  const disabled = Boolean(
    (key != null && Array.isArray(source?.disabledPackages) && source.disabledPackages.includes(key))
    || pkg?.enabled === false
    || pkg?.scope === 'disabled'
    || source?.scope === 'disabled',
  )
  const override = key != null && source?.packageScopes && Object.hasOwn(source.packageScopes, key)
    ? source.packageScopes[key]
    : null
  const raw = override?.installScope ?? override ?? pkg?.installScope ?? source?.installScope
  const rawMode = raw?.mode ?? pkg?.scope ?? source?.scope
  const mode = disabled ? 'disabled' : (rawMode === 'selected' || rawMode === 'bots' ? 'selected' : 'all')
  const rawBots = raw?.botIds ?? pkg?.botIds ?? source?.botIds ?? []
  const botIds = mode === 'selected'
    ? [...new Set((Array.isArray(rawBots) ? rawBots : []).filter(id => typeof id === 'string' && id.trim()))].sort()
    : []
  const inheritToChildren = (raw?.inheritToChildren ?? pkg?.inheritToChildren ?? source?.inheritToChildren) === true
  return { mode, botIds, inheritToChildren }
}

function sourceFingerprint(source) {
  if (!source) return null
  const sortStrings = list => [...(Array.isArray(list) ? list : [])].filter(Boolean).sort()
  return JSON.stringify({
    id: source.id,
    release: source.release ?? null,
    releaseRoot: source.releaseRoot ?? null,
    targets: sortStrings(source.targets),
    syncedTargets: sortStrings(source.syncedTargets),
    disabledPackages: sortStrings(source.disabledPackages),
    installScope: source.installScope ?? null,
    packageScopes: source.packageScopes ?? null,
    plugins: source.plugins ?? null,
    stagedPlugins: source.stagedPlugins ?? null,
    stagedSkills: source.stagedSkills ?? null,
    skills: sortStrings(source.skills),
    packages: (source.packages ?? []).map(pkg => ({
      key: pkg.key ?? pkg.path ?? pkg.name ?? null,
      enabled: pkg.enabled !== false,
      scope: pkg.scope ?? null,
      botIds: sortStrings(pkg.botIds),
      inheritToChildren: pkg.inheritToChildren === true,
      installScope: pkg.installScope ?? null,
      skills: sortStrings((pkg.skills ?? []).map(s => (typeof s === 'string' ? s : s?.slug ?? s?.name))),
      mcp: (pkg.mcp ?? []).map(m => ({ name: m?.name ?? null, type: m?.type ?? null, url: m?.url ?? null, command: m?.command ?? null })),
      agents: sortStrings((pkg.agents ?? []).map(a => (typeof a === 'string' ? a : a?.name))),
      commands: sortStrings((pkg.commands ?? []).map(c => (typeof c === 'string' ? c : c?.name))),
      hooks: sortStrings((pkg.hooks ?? []).map(hk => (typeof hk === 'string' ? hk : hk?.name))),
      rules: sortStrings((pkg.rules ?? []).map(r => (typeof r === 'string' ? r : r?.name))),
    })),
  })
}

function sourceBotScope(source) {
  const botIds = new Set()
  if (!source) return { global: false, botIds }
  const pkgs = Array.isArray(source.packages) && source.packages.length ? source.packages : [null]
  for (const pkg of pkgs) {
    const spec = normalizeScopeSpec(source, pkg, pkg?.key ?? pkg?.path)
    if (spec.mode === 'disabled') continue
    if (spec.mode === 'all') return { global: true, botIds }
    for (const id of spec.botIds) botIds.add(id)
  }
  return { global: false, botIds }
}

export function computeExtensionInvalidation(beforeHub, afterHub, input) {
  if (!input?.action || !installs.includes(input.action)) return []
  if (input.action === 'resolve-skill-conflict') {
    return typeof input.botId === 'string' && input.botId.trim()
      ? [{ owners: new Set([input.botId.trim()]), childOnly: false }]
      : []
  }
  // Fail-safe: if reading the pre-change hub snapshot failed, conservatively
  // invalidate all extensions rather than risking a missed revocation.
  if (beforeHub == null) return [{ owners: null, childOnly: false }]
  const sourceId = input.id ?? input.sourceId
  const beforeSrc = beforeHub?.sources?.find(row => row.id === sourceId)
  const afterSrc = afterHub?.sources?.find(row => row.id === sourceId)
  if (['set-source-scope', 'set-package-scope', 'set-package-enabled'].includes(input.action)) {
    const findPkg = src => src?.packages?.find(row => row.key === input.packageKey || row.path === input.packageKey)
    const before = normalizeScopeSpec(beforeSrc, findPkg(beforeSrc), input.packageKey)
    const after = normalizeScopeSpec(afterSrc, findPkg(afterSrc), input.packageKey)
    if (before.mode === after.mode
      && before.inheritToChildren === after.inheritToChildren
      && JSON.stringify(before.botIds) === JSON.stringify(after.botIds)) {
      return []
    }
    if (before.mode === 'selected' && after.mode === 'selected') {
      const beforeSet = new Set(before.botIds)
      const afterSet = new Set(after.botIds)
      const changed = new Set([
        ...before.botIds.filter(id => !afterSet.has(id)),
        ...after.botIds.filter(id => !beforeSet.has(id)),
      ])
      const kept = before.botIds.filter(id => afterSet.has(id))
      const plans = []
      if (changed.size > 0) plans.push({ owners: changed, childOnly: false })
      if (before.inheritToChildren !== after.inheritToChildren && kept.length > 0) {
        plans.push({ owners: new Set(kept), childOnly: true })
      }
      return plans
    }
    if ((before.mode === 'selected' && after.mode === 'disabled')
      || (before.mode === 'disabled' && after.mode === 'selected')) {
      const affected = new Set([...before.botIds, ...after.botIds])
      return affected.size ? [{ owners: affected, childOnly: false }] : []
    }
    if (before.mode === 'disabled' && after.mode === 'disabled') return []
    if (before.mode === 'all' && after.mode === 'all') {
      return [{ owners: null, childOnly: true }]
    }
    return [{ owners: null, childOnly: false }]
  }
  if (input.action === 'remove-source') {
    if (!beforeSrc) return []
    const scope = sourceBotScope(beforeSrc)
    if (!scope.global) return scope.botIds.size ? [{ owners: scope.botIds, childOnly: false }] : []
    return [{ owners: null, childOnly: false }]
  }
  if (input.action === 'sync-source') {
    if (sourceFingerprint(beforeSrc) === sourceFingerprint(afterSrc)) return []
    const beforeScope = sourceBotScope(beforeSrc)
    const afterScope = sourceBotScope(afterSrc)
    if (!beforeScope.global && !afterScope.global) {
      const affected = new Set([...beforeScope.botIds, ...afterScope.botIds])
      return affected.size ? [{ owners: affected, childOnly: false }] : []
    }
    return [{ owners: null, childOnly: false }]
  }
  return [{ owners: null, childOnly: false }]
}
const terminalAssets = {
  js: ['@xterm/xterm', 'lib/xterm.mjs', 'text/javascript; charset=utf-8'],
  fit: ['@xterm/addon-fit', 'lib/addon-fit.mjs', 'text/javascript; charset=utf-8'],
  css: ['@xterm/xterm', 'css/xterm.css', 'text/css; charset=utf-8'],
}

async function harnessVersion() {
  const paths = []
  if (process.resourcesPath) paths.push(join(process.resourcesPath, 'app.asar', 'package.json'))
  const argv = process.argv[1]
  if (argv) {
    paths.push(join(dirname(argv), '..', 'package.json'))
    try { paths.push(createRequire(argv).resolve('@deepseek-ai/dsh/package.json')) } catch { /* Try the installed runtime manifest. */ }
  }
  for (const path of paths) {
    try {
      const value = JSON.parse(await readFile(path, 'utf8'))
      if (['@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop', '@deepseek-ai/dsh-desktop-host'].includes(value.name)) return value.version
    } catch { /* Try the next installed manifest. */ }
  }
}

export function goalSnapshot(session) {
  return session.snapshotEvents().findLast(event => event.type === 'plugin:kode/goal-state')?.data.goal ?? null
}
export function registerAgentHubApi(ctx, { hub, backend, service }) {
  const send = (res, code, value) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
  const access = createCliAccess()
  const terminal = createAgyMcpTerminal({ spawnTerminal: spec => {
    const provider = ctx.get?.('subprocess')
    if (!provider?.spawnTerminal) throw new Error('此主机没有可用的授权终端。请在该主机运行 agy，输入 /plugin 后完成登录。')
    return provider.spawnTerminal(spec)
  } })
  let hubRead, hubSnapshot, hubExpires = 0
  function invalidateHub() {
    hubRead = undefined
    hubSnapshot = undefined
    hubExpires = 0
  }
  const disposeInvalidation = ctx.on?.('kode/agent-hub-invalidated', invalidateHub)
  function readHub() {
    if (hubExpires > Date.now()) return hubSnapshot
    if (hubRead) return hubRead
    const pending = hub.read().then(value => {
      if (hubRead === pending) {
        hubSnapshot = value
        hubExpires = Date.now() + 3000
      }
      return value
    }).finally(() => { if (hubRead === pending) hubRead = undefined })
    return hubRead = pending
  }
  const unregister = ctx.webServer.register({ kind: 'exact', path: '/api/kode/agent-hub', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    try {
      const query = new URL(req.url, 'http://localhost').searchParams
      if (req.method === 'GET' && query.has('logo')) {
        const asset = await hub.logo(query.get('logo'), query.get('package'))
        res.statusCode = 200
        res.setHeader('content-type', asset.contentType)
        res.setHeader('content-length', asset.body.length)
        res.setHeader('cache-control', 'private, max-age=60')
        res.setHeader('x-content-type-options', 'nosniff')
        return res.end(asset.body)
      }
      if (req.method === 'GET' && query.has('terminal_asset')) {
        const key = query.get('terminal_asset')
        if (!Object.hasOwn(terminalAssets, key)) return send(res, 404, { error: 'Unknown asset' })
        const [pkg, file, mime] = terminalAssets[key]
        const root = dirname(createRequire(import.meta.url).resolve(pkg + '/package.json'))
        const data = await readFile(join(root, file))
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' })
        return res.end(data)
      }
      if (req.method === 'GET' && !query.get('session_id')) return send(res, 200, await readHub())
      let input
      if (req.method === 'POST') {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON required' })
        let body = ''
        for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 128 * 1024) return send(res, 413, { error: 'Request too large' }) }
        input = JSON.parse(body)
        if (!input || typeof input !== 'object' || Array.isArray(input) || !['cli-access', 'cli-auth-status', 'cli-install', 'cli-login', 'cli-login-code', 'cli-cancel', ...terminalActions, ...hubActions, 'goal', ...handoffActions, 'agent-versions', 'update-agent'].includes(input.action)) throw new Error('Unknown operation')
        if (terminalActions.includes(input.action)) return send(res, 200, await terminal.action(input))
        if (input.action.startsWith('cli-')) {
          if (!['cli-cancel', 'cli-login-code'].includes(input.action)) await service.profiles.reload?.()
          const profile = service.profiles.list().find(row => row.id === input.profileId)
          if (!profile) throw new Error('Agent 配置不存在。')
          return send(res, 200, await access.run(profile, input.action, { remote: input.remote === true, jobId: input.jobId, code: input.code }))
        }
        if (input.action === 'agent-versions' || input.action === 'update-agent') {
          if (input.action === 'update-agent' && typeof input.profileId !== 'string') throw new Error('请选择要更新的 Agent。')
          const command = input.action === 'update-agent'
            ? { update_profile: input.profileId }
            : { profile_ids: input.profileIds, refresh: input.refresh === true }
          const [versionInfo, dshVersion] = await Promise.all([
            backend.call('/api/v1/messaging/workbench/agent-versions', command)
              .then(versions => ({ versions }))
              .catch(error => {
                if (error.status !== 404 || input.action === 'update-agent') throw error
                return { versions: {}, versionError: '更新此主机的 Kode 服务后即可检查 CLI 版本。' }
              }),
            harnessVersion(),
          ])
          return send(res, 200, { ...versionInfo, dshVersion })
        }
        if (hubActions.includes(input.action)) {
          let value
          const isInstall = installs.includes(input.action)
          const beforeHub = isInstall ? await hub.read().catch(() => undefined) : undefined
          try { value = await hub.change(input) }
          finally { invalidateHub() }
          if (isInstall) {
            const plans = computeExtensionInvalidation(beforeHub, value, input)
            for (const plan of plans) {
              if (service.adapter.invalidateExtensions) {
                await service.adapter.invalidateExtensions(plan.owners ?? undefined, plan.childOnly ? { childOnly: true } : undefined)
              } else if (plan.owners === null) {
                service.adapter.catalogs.clear()
              }
            }
            service.adapter.syncExtensionRevision?.(value?.revision)
          }
          if (input.action === 'resolve-skill-conflict') await service.refreshBotOverlays?.(input.botId)
          if (input.action === 'mcp-login' && value.interactive?.plugin) {
            await service.profiles.reload?.()
            const profile = service.profiles.list().find(row => row.id === input.profileId && row.type === 'antigravity')
            if (!profile) throw new Error('Antigravity Agent 配置不存在。')
            return send(res, 200, { interactive: { plugin: value.interactive.plugin, ...(value.interactive.botId ? { botId: value.interactive.botId } : {}), ...await terminal.open(profile) } })
          }
          return send(res, 200, value)
        }
      } else if (req.method !== 'GET') return send(res, 405, { error: 'GET or POST required' })
      const sessionId = input?.sessionId ?? query.get('session_id')
      const controller = ctx.get('sessionController')
      const session = typeof sessionId === 'string' ? await readNativeSessionSummary(ctx, sessionId) : undefined
      if (!session) throw new Error('会话不存在。')
      if (input?.action === 'handoff-pending') {
        const query = new URLSearchParams({ source_session_id: sessionId, cwd: session.cwd })
        try { return send(res, 200, await backend.call(`${HANDOFF_PATH}/pending?${query}`)) }
        catch (error) { if (error.status !== 404) throw error; return send(res, 200, { pending: [] }) }
      }
      if (input?.action === 'handoff-retry') {
        if (!validRequestId(input.requestId)) throw new Error('交接请求标识无效。')
        const source = { source_session_id: sessionId, cwd: session.cwd }
        return send(res, 200, await backend.call(`${HANDOFF_PATH}/retry`, { source, request_id: input.requestId }))
      }
      if (input?.action === 'handoff' || input?.action === 'handoff-skill') {
        if (!ctx.get('kodeRuntimeBridge')) throw new Error('会话同步服务尚未就绪，请稍后重试。')
        if (session.blank) throw new Error('源会话尚未开始对话。')
        if (!validRequestId(input.requestId)) throw new Error('交接请求标识无效。')
        await service.profiles.reload?.()
        const profile = service.profiles.list().find(row => row.id === input.profileId)
        if (!profile || !service.hasRuntime(profile.type)) throw new Error('目标 Agent 不可用。')
        const request = {
          source_session_id: sessionId, source_runtime: 'dsh', profile_id: input.profileId,
          target_runtime: 'dsh', request_id: input.requestId,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.reasoningEffort !== undefined ? { reasoning_effort: input.reasoningEffort } : {}),
          ...(input.fast !== undefined ? { fast: input.fast } : {}),
          ...(input.modelConfig !== undefined ? { model_config: input.modelConfig } : {}),
        }
        let endpoint = HANDOFF_PATH
        if (input.action === 'handoff-skill') {
          const found = await controller.resolveAgent(sessionId)
          if (found.error) throw new Error(found.error.message)
          if (!found.agent) throw new Error('源会话不可用。')
          request.brief = await prepareHandoffBrief(found.agent, input.requestId, input.profileId, { ownerInput: true })
          // The skill already read its source on this Host. The backend can dispatch
          // the brief to the runtime owner even when another Host holds the lease.
          request.source_cwd = found.agent.session.header?.cwd ?? session.cwd
          endpoint += '/skill'
        } else {
          request.history = await readHandoffHistory(ctx, controller, session)
          // Older backend projections can still contain edited or cleared rows.
          // Keep the filtered context even when a Host needs a service update.
          endpoint += '/history'
        }
        return send(res, 200, await backend.call(endpoint, request))
      }
      const binding = service.profiles.binding(sessionId)
      const supported = binding?.profile.type === 'codex' || binding?.profile.protocol === 'codex'
      if (!supported) return send(res, req.method === 'GET' ? 200 : 400, { supported: false, goal: null, ...(req.method === 'POST' ? { error: '此 Agent 未提供原生 Goal 控制。' } : {}) })
      if (req.method === 'GET') {
        const active = ctx.agents.get(sessionId)
        if (active) return send(res, 200, { supported: true, goal: goalSnapshot(active.session) })
        const handle = await ctx.get('sessionPersistence').open(sessionId, 'read')
        try { const { events } = await handle.read(); return send(res, 200, { supported: true, goal: goalSnapshot({ snapshotEvents: () => events }) }) } finally { await handle.close() }
      }
      const found = await controller.resolveAgent(sessionId)
      if (found.error) throw new Error(found.error.message)
      const agent = found.agent
      if (req.method === 'GET') return send(res, 200, { supported: true, goal: goalSnapshot(agent.session) })
      if (input.action !== 'goal') throw new Error('Unknown operation')
      parseGoalInput(input.command)
      if (service.adapter.live.get(agent.id)?.goal) await service.adapter.controlGoal(agent, input.command, AbortSignal.timeout(20000), selectedModel(agent))
      else {
        if (agent.status !== 'idle') throw new Error('原生连接尚未就绪，请稍后重试。')
        enqueueCommand(agent, '/goal ' + input.command, [], undefined, { ownerInput: true })
        await agent.ctx.sessions.flush(agent.session)
      }
      return send(res, 200, { supported: true, goal: goalSnapshot(agent.session) })
    } catch (error) { return send(res, error.status ?? 400, { error: error.message }) }
  } })
  return () => { disposeInvalidation?.(); access.close(); unregister?.(); return terminal.close() }
}
