import { registerOnboarding } from './onboarding-api.js'
import { installOwnerNativeCommands } from './native-commands.js'
import { cleanToolResult } from './tool-result.js'
import { createDeliveryTracker, deliveryInputId, DeliveryEvidenceUnavailable } from './delivery-tracker.js'
import { eventLoopMaxLagMs, startStartupStallWatch, startupTrace } from './startup-trace.js'
import { armStartupPriority } from './startup-priority.js'
import { installSessionListCache } from './session-list-read.js'
/** Kode Host integration: durable backend messaging and independently owned native Agent execution. */
import { eventPage, isKodeNotice, messagePage, messageTitleParameter, relayInput, replyMessageTitle, sessionAssignmentTitle } from './message-pages.js'
import { retainClientBatches } from './client-asset-retention.js'
import { installConfigEditorCompat } from './config-editor-compat.js'
import { installPluginMetaCache } from './plugin-meta-cache.js'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { BackendClient } from './backend-client.js'
import { connectBackend } from './service-launcher.js'
import { compactSessionCatalog, filterSessionDirectory, sessionListParameters, summarizeBotDelegation } from './session-search.js'
import { installAgentRuntime, installModelCatalogGuard, profileRoute, runInCatalogEnumeration } from './agent-runtime.js'
import { prepareRuntimeConfig } from './bundle-runtime.js'
import { registerIntegrationApi, memoryTools } from './integration-api.js'
import { registerDelegationRolesApi } from './delegation-roles.js'
import { delegationTriggerPolicy } from './delegation-trigger.js'
import { ExtensionHub } from './extension-hub.js'
import { matchesMcpServerName, mintBrokerMcpServers } from './bot-capabilities.js'
import { resolveAllowedPluginIds } from './native-extensions.js'
import { registerAgentHubApi } from './agent-hub-api.js'
import { registerSharedSessionApi } from './shared-session-api.js'
import { installSessionRecovery } from './session-recovery.js'
import { installNativeStartupBarrier } from './native-startup.js'
import { registerSessionReadiness } from './host-admission.js'
import { reapOrphanAgentGroups } from './managed-agent-process.js'
import { createPartnerBrowserAuthResolver, registerSessionNotifications, registerNotificationSettings } from './session-notifications.js'
import { registerActivityApi } from './activity-api.js'
import { createActivityRegistry } from './activity-registry.js'
import { sessionMessagePreview } from './session-message-preview.js'
import { archiveDshSession } from './session-archive.js'
import { appendPluginRecord } from './session-store-compat.js'
import { dismissHandler } from './review-dismiss.js'
import { registerReviewStatusApi } from './review-status-api.js'
import { registerDshUsageRecorder } from './dsh-usage-recorder.js'
import { registerModelUsageApi, registerModelQuotaApi } from './model-usage-api.js'
import { installSessionCreator, requestedRoleId, requestedBotTarget, sessionNamingPolicy, roleCatalogSummary } from './session-create.js'
import { installHarnessTitles } from './harness-session-title.js'
import { WeComBridge, registerWeComApi, wecomTools, runWeComTool } from './wecom-bridge.js'
import { createKodeWeComBridge } from './wecom-public.js'
import { installWeComReplyStreams } from './wecom-reply-stream.js'
import { TapdBridge, registerTapdApi, tapdTools, runTapdTool } from './tapd-bridge.js'
import { createKodeTapdBridge } from './tapd-public.js'
import { botTools, draftOutbound, sessionBot } from './bot-tools.js'
import { createKodeBotTasks } from './bot-tasks-bridge.js'
import { assignCreatedSession, linkCreatedSession } from './session-tree-link.js'
import { createBrowserAgentBroker, installOwnerBrowserPrompt, isOwnerBrowserSession, registerBrowserAgentApi } from './browser-agent-broker.js'
import { registerBrowserAgentTools } from './browser-agent-tools.js'
import { readSessionListSnapshot } from './session-list-read.js'
import { registerAttachmentPreviewApi, registerWorkspacePreviewApi } from './attachment-preview-api.js'
import { createPreviewWorkspaceScope } from './preview-workspace-scope.js'
import { registerBotDispatchApi } from './bot-dispatch-api.js'
import { announceDesktopHost } from './desktop-host.mjs'
import { z } from 'zod'
import { initialTapd, reduceTapd, tapdView } from './tapd-activity.js'
import { metadataHandler } from './tapd-metadata.js'
import { tapdDismissHandler } from './tapd-dismiss.js'

const tapdLinks = z.array(z.object({
  url: z.string(), title: z.string().optional(), status: z.string().optional(), devices: z.array(z.string()),
}))
const tapdProjection = {
  key: 'kodeTapdLinks', stateVersion: 2,
  stateSchema: z.object({
    dismissed: z.array(z.string()), links: tapdLinks,
    names: z.record(z.string(), z.string()), statuses: z.record(z.string(), z.string()),
    pending: z.array(z.object({
      callId: z.string(),
      workspace: z.string().optional(),
      type: z.enum(['bug', 'story', 'task']).optional(),
    })).optional(),
  }),
  init: initialTapd, apply: reduceTapd,
  wire: { summary: false, viewSchema: tapdLinks, view: tapdView },
}

export const name = 'kode'
export const inject = ['agents', 'tools', 'sessions']
const PREFIX = '/api/v1/messaging/'
const READ_REPLY_LIMIT = 1024
const INACTIVE_BACKOFF = [1, 5, 15, 60, 180, 450, 900]
const ACTIVE_INACTIVE_MAX_TIER = INACTIVE_BACKOFF.length - 1
const ORPHAN_INACTIVE_TIER = INACTIVE_BACKOFF.length
const DISPOSED_INACTIVE_TIER = 2
const ORPHAN_PRUNE_STRIKES = 2
const INACTIVE_POLL_BUDGET = 48
const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve()
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', done, { once: true })
})
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

export function isSessionCreateTimeoutError(error, callerSignal) {
  if (!error || callerSignal?.aborted) return false
  if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT') return true
  const msg = String(error.message ?? '')
  return /\btimed?\s*out\b|aborted due to timeout/i.test(msg)
}

export function annotateSessionCreateTimeout(error, { signal, idempotencyKey } = {}) {
  if (!isSessionCreateTimeoutError(error, signal)) return error
  const keyHint = idempotencyKey ? `（idempotency_key: ${idempotencyKey}）` : ''
  const detail = error.message ? `（原始错误：${error.message}）` : ''
  return Object.assign(
    new Error(`创建会话请求超时，后台可能已完成创建：请先用 kode_sessions_list 查重，或复用同一 idempotency_key${keyHint} 重试，避免重复创建空会话。${detail}`, { cause: error }),
    { name: error.name || 'TimeoutError', code: error.code || 'ETIMEDOUT', timedOut: true },
  )
}

export function extractAllowedPluginIds(agent, profile, catalog) {
  const candidates = []
  const collect = obj => {
    if (!obj || typeof obj !== 'object') return
    if (Object.hasOwn(obj, 'allowedPluginIds') && obj.allowedPluginIds !== undefined) {
      candidates.push(resolveAllowedPluginIds({ allowedPluginIds: obj.allowedPluginIds }))
    }
    if (Object.hasOwn(obj, 'allowed_plugin_ids') && obj.allowed_plugin_ids !== undefined) {
      candidates.push(resolveAllowedPluginIds({ allowedPluginIds: obj.allowed_plugin_ids }))
    }
  }
  const records = agent?.session?.snapshotEvents?.() ?? []
  const creation = records.find(row => row?.type === 'plugin:kode/bot-runtime')?.data
  collect(creation)
  const header = agent?.session?.header
  collect(header)
  collect(header?.delegation)
  collect(profile?.overlayContext)
  collect(catalog)
  collect(catalog?.delegation)
  if (!candidates.length) return undefined
  let intersection = new Set(candidates[0])
  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]
    intersection = new Set([...intersection].filter(id => next.has(id)))
  }
  return [...intersection]
}

export function botConnectorMcpServers(connectors, botId) {
  const owner = typeof botId === 'string' ? botId.trim() : ''
  if (!owner || !Array.isArray(connectors)) return []
  return connectors
    .filter(row => row && typeof row === 'object' && row.type === 'mcp' && row.enabled !== false && (row.bot_id === owner || row.botId === owner))
    .map(row => ({
      ...row,
      // Fail-closed: MCP connectors do not inherit to child sessions unless explicitly opted in.
      inheritToChildren: row.inheritToChildren === true || row.scope?.inheritToChildren === true || row.config?.inheritToChildren === true,
    }))
}

export function extractSessionReadOnly(agent, profile, catalog, overlayContext) {
  let readOnly = false
  const inspect = obj => {
    if (!obj || typeof obj !== 'object') return
    if (obj.readOnly === true || obj.read_only === true || obj.roleReadOnly === true || obj.role_read_only === true) {
      readOnly = true
    }
    if (obj.fixedPolicy?.mode === 'read-only' || obj.permissionCeiling === 'plan' || obj.permissionCeiling === 'read-only') {
      readOnly = true
    }
  }
  const records = agent?.session?.snapshotEvents?.() ?? []
  for (const row of records) {
    if (row?.type === 'plugin:kode/bot-runtime' || row?.type === 'plugin:kode/role-permission') {
      inspect(row.data)
    }
  }
  const header = agent?.session?.header
  inspect(header)
  inspect(header?.delegation)
  inspect(overlayContext)
  inspect(profile)
  inspect(profile?.overlayContext)
  inspect(profile?.botContext)
  inspect(catalog)
  inspect(catalog?.delegation)
  return readOnly
}

export function extractAllowedMcpServers(agent, profile, catalog, overlayContext) {
  const candidates = []
  const parseList = raw => {
    if (!Array.isArray(raw) && !(raw instanceof Set)) return []
    return [...raw].filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
  }
  const collect = obj => {
    if (!obj || typeof obj !== 'object') return
    if (Object.hasOwn(obj, 'allowedMcpServers') && obj.allowedMcpServers !== undefined) {
      candidates.push(parseList(obj.allowedMcpServers))
    }
    if (Object.hasOwn(obj, 'allowed_mcp_servers') && obj.allowed_mcp_servers !== undefined) {
      candidates.push(parseList(obj.allowed_mcp_servers))
    }
  }
  const records = agent?.session?.snapshotEvents?.() ?? []
  const creation = records.find(row => row?.type === 'plugin:kode/bot-runtime')?.data
  collect(creation)
  const header = agent?.session?.header
  collect(header)
  collect(header?.delegation)
  collect(overlayContext)
  collect(profile)
  collect(profile?.overlayContext)
  collect(profile?.botContext)
  collect(catalog)
  collect(catalog?.delegation)
  if (!candidates.length) return undefined
  let intersection = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]
    intersection = intersection.filter(left => next.some(right => matchesMcpServerName(left, right)))
  }
  return [...new Set(intersection)]
}

/**
 * `[P2-3]`: Fail-closed extraction of child sub-delegation (`inheritToChildren`) authority
 * across creation records, session headers, overlayContext (`sessionOverlayContext`), profile,
 * and backend session catalog. Defaults strictly to `false` unless positively authorized
 * without any layer vetoing sub-delegation.
 */
export function extractSessionInheritToChildren(agent, profile, catalog, overlayContext) {
  let vetoed = false
  let authorized = false
  const header = agent?.session?.header
  const inspect = obj => {
    if (!obj || typeof obj !== 'object') return
    if (obj.delegationEnabled === false || obj.delegation_enabled === false || obj.delegation?.enabled === false) vetoed = true
    if (obj.inheritToChildren === false || obj.inherit_to_children === false) vetoed = true
    if (obj.inheritToChildren === true || obj.inherit_to_children === true) authorized = true
    const rem = obj.remainingDepth ?? obj.remaining_depth
    if (Number.isInteger(rem)) {
      if (rem <= 0) vetoed = true
      else authorized = true
    }
    const maxD = obj.maxDepth ?? obj.max_depth
    if (Number.isInteger(maxD)) {
      const rawDepth = obj.delegationDepth ?? obj.delegation_depth ?? header?.delegationDepth
      const curD = Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 1
      if (curD >= maxD) vetoed = true
      else authorized = true
    }
  }
  const records = agent?.session?.snapshotEvents?.() ?? []
  for (const row of records) {
    if (row?.type === 'plugin:kode/bot-runtime' || row?.type === 'plugin:kode/role-permission') {
      inspect(row.data)
    }
  }
  inspect(header)
  inspect(header?.delegation)
  inspect(overlayContext)
  inspect(profile)
  inspect(profile?.overlayContext)
  inspect(profile?.botContext)
  inspect(catalog)
  inspect(catalog?.delegation)
  return !vetoed && authorized
}

/**
 * `[P1-3]`: Resolves parent Broker grants strictly from the **direct parent session** only.
 * Never skips a direct child/intermediate session (`inheritToChildren: false` or `readOnly: true`)
 * to climb up to an ancestor/root grant.
 */
export function findParentGrantsByServer(agent, sessionBrokerGrants) {
  if (!agent || !(sessionBrokerGrants instanceof Map)) return undefined
  const creation = agent.session?.snapshotEvents?.().find(row => row?.type === 'plugin:kode/bot-runtime')?.data
  const parentId = agent.session?.header?.parentSession ?? creation?.parent
  if (!parentId) return undefined
  const parentTracked = sessionBrokerGrants.get(String(parentId))
  if (!parentTracked) return undefined
  return parentTracked.grantsByServer instanceof Map ? parentTracked.grantsByServer : new Map()
}

/**
 * `[P1-1]` & `[P1-3]`: Resolves the direct parent's grant Map for a child session.
 * - If the direct parent already has a tracked entry in `sessionBrokerGrants`, returns it directly.
 * - If the direct parent is a live, non-disposed **partner root/main session** (`!parentContext.child`,
 *   e.g. a `dsh` or `codex` main conversation or a resumed main session after Host restart), mints
 *   and tracks the root parent's grants first so legitimate 1st-order children derive via `parentGrantId`.
 * - Never climbs past an intermediate child session and never mints for a disposed/missing parent.
 */
export async function ensureDirectParentGrantsByServer(agent, {
  sessionBrokerGrants,
  pendingParentMints,
  lookupParentAgent,
  resolveOverlayContext,
  resolveParentBaseProfile,
  hub,
  backend,
  readBotConnectors,
  readSessionCatalog,
  logger,
} = {}) {
  if (!agent || !(sessionBrokerGrants instanceof Map)) return undefined
  const existing = findParentGrantsByServer(agent, sessionBrokerGrants)
  if (existing !== undefined) return existing

  const creation = agent.session?.snapshotEvents?.().find(row => row?.type === 'plugin:kode/bot-runtime')?.data
  const parentId = agent.session?.header?.parentSession ?? creation?.parent
  if (!parentId || typeof lookupParentAgent !== 'function') return undefined
  const key = String(parentId)
  const parentAgent = lookupParentAgent(key)
  if (!parentAgent || parentAgent.disposed) return undefined

  const inflight = pendingParentMints?.get(key)
  if (inflight) return inflight

  const task = (async () => {
    const rechecked = sessionBrokerGrants.get(key)
    if (rechecked) {
      return rechecked.grantsByServer instanceof Map ? rechecked.grantsByServer : new Map()
    }
    const parentContext = typeof resolveOverlayContext === 'function'
      ? await resolveOverlayContext(parentAgent)
      : parentAgent.session?.snapshotEvents?.().find(row => row?.type === 'plugin:kode/bot-runtime')?.data
    if (!parentContext?.botId || parentContext.child) return undefined

    const parentProfile = (typeof resolveParentBaseProfile === 'function'
      ? await resolveParentBaseProfile(parentAgent)
      : undefined) ?? { id: 'parent-main', type: 'dsh', args: [], env: {} }

    const [catalog, allConnectors, hubSnapshot] = await Promise.all([
      typeof readSessionCatalog === 'function'
        ? Promise.resolve(readSessionCatalog(key)).catch(() => null)
        : Promise.resolve(null),
      typeof readBotConnectors === 'function'
        ? Promise.resolve(readBotConnectors()).catch(() => [])
        : Promise.resolve([]),
      typeof hub?.read === 'function'
        ? Promise.resolve(hub.read()).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    const allowedPluginIds = extractAllowedPluginIds(parentAgent, parentProfile, catalog)
    const readOnly = extractSessionReadOnly(parentAgent, parentProfile, catalog, parentContext)
    const allowedMcpServers = extractAllowedMcpServers(parentAgent, parentProfile, catalog, parentContext)
    const enrichedParentContext = {
      ...parentContext,
      child: false,
      ...(allowedPluginIds !== undefined ? { allowedPluginIds } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(allowedMcpServers !== undefined ? { allowedMcpServers } : {}),
    }
    const connectorMcpServers = botConnectorMcpServers(allConnectors, enrichedParentContext.botId)
    const options = connectorMcpServers.length ? { connectorMcpServers } : undefined
    let resolvedParent = typeof hub?.nativeProfile === 'function'
      ? await hub.nativeProfile(parentProfile, enrichedParentContext, hubSnapshot, undefined, options)
      : parentProfile
    if (allowedMcpServers !== undefined) {
      resolvedParent = { ...resolvedParent, allowedMcpServers }
    }
    const minted = await mintBrokerMcpServers({
      backend: backend ?? hub?.backend,
      hub: hubSnapshot,
      profile: resolvedParent,
      context: enrichedParentContext,
      connectorMcpServers,
      readOnly,
      allowNonAcpRootMint: true,
      logger,
    })
    if (!parentAgent.disposed) {
      sessionBrokerGrants.set(key, {
        ...minted,
        child: false,
      })
      return minted.grantsByServer
    }
    void minted.revoke?.().catch(() => {})
    return undefined
  })()

  pendingParentMints?.set(key, task)
  try {
    return await task
  } finally {
    if (pendingParentMints?.get(key) === task) pendingParentMints.delete(key)
  }
}

export async function resolveHostNativeProfile({
  hub,
  backend,
  baseProfile,
  agent,
  profile,
  threadId,
  overlayContext,
  readBotConnectors,
  readSessionCatalog,
  mintBrokerGrants = true,
  parentGrantsByServer,
  onBrokerGrantsMinted,
  logger,
}) {
  const rawContext = overlayContext ?? profile?.overlayContext
  const brokerClient = backend ?? hub?.backend
  const isAcpCandidate = Boolean(
    mintBrokerGrants !== false
    && brokerClient?.call
    && baseProfile
    && baseProfile.type !== 'dsh'
    && baseProfile.type !== 'codex'
    && baseProfile.protocol !== 'codex',
  )

  if (!rawContext?.botId) {
    let hubSnapshot
    if (isAcpCandidate && typeof hub?.read === 'function') {
      hubSnapshot = await Promise.resolve(hub.read()).catch(() => undefined)
    }
    const resolved = await hub.nativeProfile(baseProfile, rawContext, hubSnapshot, threadId)
    if (!isAcpCandidate) return resolved
    const readOnly = extractSessionReadOnly(agent, profile ?? baseProfile, null, rawContext)
    const allowedMcpServers = extractAllowedMcpServers(agent, profile ?? baseProfile, null, rawContext)
    const inheritToChildren = rawContext?.child
      ? extractSessionInheritToChildren(agent, profile ?? baseProfile, null, rawContext)
      : undefined
    const effectiveRawContext = rawContext?.child
      ? { ...rawContext, inheritToChildren }
      : rawContext
    const withAllow = allowedMcpServers !== undefined ? { ...resolved, allowedMcpServers } : resolved
    const minted = await mintBrokerMcpServers({
      backend: brokerClient,
      hub: hubSnapshot,
      profile: withAllow,
      context: effectiveRawContext,
      readOnly,
      parentGrantsByServer,
      logger,
    })
    onBrokerGrantsMinted?.(minted)
    if (!minted.brokerMcpServers.length && !minted.blockedServers.size && !minted.grantIds.length) {
      return withAllow
    }
    return {
      ...withAllow,
      ...(minted.brokerMcpServers.length ? { brokerMcpServers: minted.brokerMcpServers } : {}),
      ...(minted.blockedServers.size ? { blockedBrokerMcpServers: minted.blockedServers } : {}),
      brokerGrantIds: minted.grantIds,
      revokeBrokerMcpGrants: minted.revoke,
    }
  }

  const [catalog, allConnectors, hubSnapshot] = await Promise.all([
    agent?.id && typeof readSessionCatalog === 'function'
      ? Promise.resolve(readSessionCatalog(agent.id)).catch(() => null)
      : Promise.resolve(null),
    typeof readBotConnectors === 'function'
      ? Promise.resolve(readBotConnectors()).catch(() => [])
      : Promise.resolve([]),
    typeof hub?.read === 'function'
      ? Promise.resolve(hub.read()).catch(() => undefined)
      : Promise.resolve(undefined),
  ])
  const allowedPluginIds = extractAllowedPluginIds(agent, profile, catalog)
  const readOnly = extractSessionReadOnly(agent, profile ?? baseProfile, catalog, rawContext)
  const allowedMcpServers = extractAllowedMcpServers(agent, profile ?? baseProfile, catalog, rawContext)
  const inheritToChildren = rawContext.child
    ? extractSessionInheritToChildren(agent, profile ?? baseProfile, catalog, rawContext)
    : undefined
  const enrichedContext = {
    ...rawContext,
    ...(allowedPluginIds !== undefined ? { allowedPluginIds } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(allowedMcpServers !== undefined ? { allowedMcpServers } : {}),
    ...(rawContext.child ? { inheritToChildren } : {}),
  }
  const connectorMcpServers = botConnectorMcpServers(allConnectors, enrichedContext.botId)
  const options = connectorMcpServers.length ? { connectorMcpServers } : undefined
  let resolved = await hub.nativeProfile(baseProfile, enrichedContext, hubSnapshot, threadId, options)
  if (allowedMcpServers !== undefined) {
    resolved = { ...resolved, allowedMcpServers }
  }
  if (!isAcpCandidate) return resolved

  const minted = await mintBrokerMcpServers({
    backend: brokerClient,
    hub: hubSnapshot,
    profile: resolved,
    context: enrichedContext,
    connectorMcpServers,
    readOnly,
    parentGrantsByServer,
    logger,
  })
  onBrokerGrantsMinted?.(minted)
  if (!minted.brokerMcpServers.length && !minted.blockedServers.size && !minted.grantIds.length) {
    return resolved
  }
  return {
    ...resolved,
    ...(minted.brokerMcpServers.length ? { brokerMcpServers: minted.brokerMcpServers } : {}),
    ...(minted.blockedServers.size ? { blockedBrokerMcpServers: minted.blockedServers } : {}),
    brokerGrantIds: minted.grantIds,
    revokeBrokerMcpGrants: minted.revoke,
  }
}

export async function apply(ctx, config = {}) {
  startupTrace('host apply-start')
  armStartupPriority()
  ctx.effect?.(() => startStartupStallWatch(), 'kode.startup-stall-watch')
  // Service activation is the cold-start dependency chain: a pending entry
  // here also delays the first /api/kode/bots view.
  if (ctx.inject) for (const service of ['storageDomain', 'sessionPersistence', 'sessionProjections', 'sessionController', 'workspaceRegistry', 'kodeAgents', 'webServer']) {
    ctx.inject([service], () => startupTrace(`service ${service}`))
  }
  ctx.inject?.(['clientModules'], scope => retainClientBatches(scope.clientModules))
  ctx.inject?.(['configEditor'], scope => scope.effect(() => installConfigEditorCompat(scope.configEditor), 'kode.config-editor-compat'))
  installNativeStartupBarrier(ctx)
  ctx.inject?.(['webServer', 'connection'], scope => {
    scope.effect(() => registerSessionReadiness(scope), 'kode.session-ready')
    scope.effect(() => registerSessionReadiness(scope, { agents: true }), 'kode.agent-ready')
  })
  void reapOrphanAgentGroups()
    .then(reaped => { if (reaped.length) ctx.logger?.info?.('[kode] reaped %d orphan ACP process groups', reaped.length) })
    .catch(error => ctx.logger?.warn?.('[kode] orphan ACP reap failed: %s', error.message))
  if (ctx.inject) ctx.inject(['sessionPersistence'], scope => scope.effect(() => installSessionRecovery(scope), 'kode.session-recovery'))
  const runtimeConfig = await prepareRuntimeConfig(config)
  const token = runtimeConfig.tokenFile ? (await readFile(runtimeConfig.tokenFile, 'utf8')).trim() : process.env.KODE_BRIDGE_TOKEN
  if (!token) throw new Error('kode requires tokenFile or KODE_BRIDGE_TOKEN on the dsh Host')
  const admin = new BackendClient(runtimeConfig.url, token)
  const hub = new ExtensionHub(admin)
  ctx.provide?.('kodeBackend', admin)
  ctx.provide?.('kodeExtensionHub', {
    reviewCodexServers: options => hub.reviewCodexServers(options),
  })
  const kodeBotTasks = createKodeBotTasks(admin, {
    logger: ctx.logger,
    resolveOwnerPartner: async (agent, signal) => (await sessionBot(admin, agent, signal))?.id ?? null,
  })
  ctx.provide?.('kodeBotTasks', kodeBotTasks)
  let activityChanged = () => {}
  let activityProcessed = () => []
  const activityHost = {}
  const activityRegistry = createActivityRegistry({
    logger: ctx.logger,
    onChange: () => activityChanged(),
  })
  ctx.provide?.('kodeActivity', activityRegistry)
  ctx.effect?.(() => () => activityRegistry.dispose(), 'kode.activity-registry')
  ctx.inject?.(['sessionProjections'], scope => scope.effect(() => scope.sessionProjections.register(sessionMessagePreview), 'kode.message-preview'))
  ctx.inject?.(['llm', 'sessionTitle', 'agents'], scope => scope.effect(() => installHarnessTitles(scope, admin), 'kode.harness-session-titles'))
  const backend = await connectBackend(admin, runtimeConfig)
  ctx.effect(() => backend.close, 'kode.backend-lifetime')
  ctx.effect(() => registerDshUsageRecorder(ctx), 'kode.dsh-usage-recorder')
  const node = backend.node
  if (runtimeConfig.publishWorkbenchConnection && runtimeConfig.sharedBackendState) {
    const path = runtimeConfig.workbenchConnectionFile ?? join(homedir(), process.platform === 'darwin' ? 'Library/Application Support/kode/workbench-connection.json' : '.config/kode/workbench-connection.json')
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify({ url: admin.url, token_file: runtimeConfig.tokenFile, server_command: runtimeConfig.serverCommand, server_config: runtimeConfig.serverConfig, server_args: runtimeConfig.serverArgs ?? [] }), { mode: 0o600 })
  }
  const stateFile = runtimeConfig.stateFile ?? join(homedir(), '.config', 'kode', `dsh-${node.node_id}.json`)
  const stateDir = dirname(stateFile)
  ctx.inject?.(['pluginPackages'], scope => scope.effect(() => installPluginMetaCache(scope.pluginPackages, {
    ...(runtimeConfig.sharedBackendState ? { cacheFile: join(stateDir, 'dsh-plugin-meta-cache.json') } : {}),
  }), 'kode.plugin-meta-cache'))
  const wecom = runtimeConfig.wecomBridge === false ? null : new WeComBridge(admin, {
    logger: ctx.logger,
    storageFile: join(stateDir, 'dsh-wecom-bridge.json'),
    spawnTerminal: spec => {
      const provider = ctx.get?.('subprocess')
      if (!provider?.spawnTerminal) throw new Error('当前主机不支持交互终端，无法初始化企微机器人 CLI 授权')
      return provider.spawnTerminal(spec)
    },
  })
  let botConnectorsCache = { at: 0, rows: [] }
  const invalidateBotConnectors = () => { botConnectorsCache = { at: 0, rows: botConnectorsCache.rows } }
  const disposeConnectorInvalidation = ctx.on?.('kode/bot-connectors-changed', invalidateBotConnectors)
  if (disposeConnectorInvalidation) ctx.effect?.(() => disposeConnectorInvalidation, 'kode.bot-connectors-cache')
  const readBotConnectors = async () => {
    if (Date.now() - botConnectorsCache.at < 3_000) return botConnectorsCache.rows
    try {
      const row = await admin.call('/api/v1/messaging/workbench/documents/bot-connectors')
      const rows = Array.isArray(row?.value?.connectors) ? row.value.connectors : []
      botConnectorsCache = { at: Date.now(), rows }
      return rows
    } catch {
      return botConnectorsCache.rows
    }
  }
  if (wecom) {
    void wecom.start().catch(error => ctx.logger?.warn?.('WeCom bridge start failed: %s', error.message))
    ctx.effect(() => () => wecom.stop(), 'kode.wecom-bridge')
    const publicWeCom = createKodeWeComBridge(wecom, {
      resolveBotInfo: async botId => {
        const id = String(botId ?? '')
        if (!id) return null
        const rows = await readBotConnectors()
        const row = rows.find(item => item?.type === 'wecom' && item?.config?.bot_id === id)
        return row ? { name: row.name || id } : null
      },
      resolveOwnerBotId: async sessionId => {
        const id = String(sessionId ?? '')
        if (!id) return null
        const agent = ctx.agents?.get?.(id)
        const session = agent?.session ?? ctx.sessions?.get?.(id)
        if (!agent && !session) return null
        const owner = await sessionBot(admin, agent ?? { id, session })
        return owner?.id ?? null
      },
    })
    ctx.provide?.('kodeWeCom', publicWeCom)
    ctx.effect(() => () => publicWeCom.dispose(), 'kode.wecom-public')
    ctx.effect(() => installWeComReplyStreams(ctx, wecom.replyStreams, {
      owner: async agent => {
        const bot = await sessionBot(admin, agent)
        return bot && { bot, wecomBot: await wecom.botIdForOwner?.(bot.id) }
      },
      draft: (agent, bot, chatId, content) => draftOutbound(active.get(agent.id)?.client ?? admin.forSession(tokens[agent.id]), { chat_id: chatId, content }, undefined, bot),
      logger: ctx.logger,
    }), 'kode.wecom-reply-streams')
  }
  const tapd = runtimeConfig.tapdBridge === false ? null : new TapdBridge(admin, { logger: ctx.logger, storageFile: join(stateDir, 'dsh-tapd-bridge.json') })
  const kodeTapd = createKodeTapdBridge(tapd, { hub, codex: true, logger: ctx.logger })
  if (tapd) {
    void tapd.start().catch(error => ctx.logger?.warn?.('TAPD bridge start failed: %s', error.message))
    ctx.effect(() => () => tapd.stop(), 'kode.tapd-bridge')
    ctx.provide?.('kodeTapd', kodeTapd)
  }
  let tokens = Object.create(null)
  try { tokens = Object.assign(Object.create(null), JSON.parse(await readFile(stateFile, 'utf8'))) } catch (e) { if (e.code !== 'ENOENT') throw e }
  const active = new Map()
  const sessionBrokerGrants = new Map()
  const pendingParentMints = new Map()
  const revokeSessionBrokerGrants = id => {
    const tracked = sessionBrokerGrants.get(id)
    if (!tracked) return
    sessionBrokerGrants.delete(id)
    void Promise.resolve(tracked.revoke?.()).catch(() => {})
  }
  let resolvePartnerAuthRoute = null
  const browserAgent = createBrowserAgentBroker({
    logger: ctx.logger,
    isTrusted: agent => isOwnerBrowserSession(agent, id => active.get(id)?.agent.session ?? ctx.sessions?.get?.(id)),
    resolveAuthRoute: data => resolvePartnerAuthRoute?.(data),
  })
  ctx.inject?.(['sessionController'], scope => scope.effect(() => installOwnerBrowserPrompt(scope.sessionController), 'kode.browser-owner-prompt'))
  ctx.inject?.(['commands'], scope => scope.effect(() => installOwnerNativeCommands(scope.commands), 'kode.browser-owner-command'))
  ctx.effect(() => () => browserAgent.close(), 'kode.browser-agent-lifetime')
  ctx.inject?.(['webServer', 'connection'], scope => scope.effect(() => registerBrowserAgentApi(scope, browserAgent), 'kode.browser-agent-api'))
  ctx.inject?.(['webServer', 'connection'], scope => scope.effect(() => registerAttachmentPreviewApi(scope), 'kode.attachment-preview-api'))
  const installing = new Map()
  const installRetryAt = new Map()
  const stop = new AbortController()
  let wakeTask
  const resumeInactive = runtimeConfig.resumeInactive !== false && Boolean(ctx.get)
  const resumePollMs = runtimeConfig.resumePollMs ?? 2000
  const orphanDirectoryTtlMs = Math.min(60_000, Math.max(resumePollMs * 30, 50))
  // Each tier has a fixed delay, so its first entry is always the next due.
  const inactiveQueues = [new Map(), ...INACTIVE_BACKOFF.map(() => new Map())]
  const inactiveProbes = new Map()
  const tokenRegisteredAt = new Map()
  const orphanState = new Map()
  let directoryView = null
  let prunedTokens = false
  if (resumeInactive) for (const id of Object.keys(tokens)) inactiveQueues[0].set(id, 0)
  function removeInactive(id) {
    for (const queue of inactiveQueues) queue.delete(id)
  }
  function inactiveTier(id) {
    for (let tier = 0; tier < inactiveQueues.length; tier++) {
      if (inactiveQueues[tier].has(id)) return tier
    }
    return -1
  }
  function scheduleInactive(id, tier = 0) {
    if (!resumeInactive) return
    removeInactive(id)
    inactiveQueues[tier].set(id, Date.now() + (INACTIVE_BACKOFF[tier - 1] ?? 0) * resumePollMs)
  }
  function scheduleDisposedInactive(id) {
    if (!resumeInactive || !tokens[id]) return
    if (inactiveTier(id) >= DISPOSED_INACTIVE_TIER) return
    scheduleInactive(id, DISPOSED_INACTIVE_TIER)
  }
  function pruneInactiveToken(id) {
    delete tokens[id]
    removeInactive(id)
    orphanState.delete(id)
    tokenRegisteredAt.delete(id)
    prunedTokens = true
  }
  function isArchivedSession(id) {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    return Boolean(registry?.archivedSessionIds?.includes(String(id)))
  }
  function isLiveSession(id) {
    return Boolean(active.has(id) || installing.has(id) || ctx.agents.get?.(id) || ctx.sessions?.get?.(id) || ctx.get?.('sessions')?.get?.(id))
  }
  async function classifyOrphanToken(id, controller) {
    if (typeof controller?.list !== 'function') return 'unknown'
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (!Array.isArray(registry?.archivedSessionIds)) return 'unknown'
    const sessionId = String(id)
    if (isLiveSession(id) || registry.archivedSessionIds.includes(sessionId)) {
      orphanState.delete(id)
      return 'known'
    }
    let snap
    try {
      snap = await readSessionListSnapshot(controller, stop.signal, {
        maxAgeMs: orphanDirectoryTtlMs,
        source: 'kode:wake-inactive',
      })
    } catch {
      return 'unknown'
    }
    if (!snap || snap.stale || !Array.isArray(snap.directory?.items)) return 'unknown'
    if (isLiveSession(id) || isArchivedSession(id)) {
      orphanState.delete(id)
      return 'known'
    }
    if (!directoryView || directoryView.owner !== snap.owner || directoryView.revision !== snap.revision || directoryView.at !== snap.at) {
      directoryView = {
        owner: snap.owner,
        revision: snap.revision,
        at: snap.at,
        ids: new Set(snap.directory.items.map(item => item?.sessionId).filter(Boolean)),
      }
    }
    if (directoryView.ids.has(sessionId)) {
      orphanState.delete(id)
      return 'known'
    }
    if ((tokenRegisteredAt.get(id) ?? 0) > snap.at) return 'unknown'
    return { orphan: true, snapshotAt: snap.at }
  }
  let runtimeReady = !(runtimeConfig.agentRuntime !== false && ctx.inject && ctx.get?.('llm'))
  let saving = Promise.resolve()
  const persist = () => {
    const write = saving.catch(() => {}).then(async () => {
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
      const temporary = `${stateFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(tokens), { mode: 0o600 })
      await rename(temporary, stateFile)
    })
    saving = write
    return write
  }
  function sessionTitle(agent) {
    const projections = ctx.get?.('sessionProjections')
    if (projections && agent.session) {
      const projected = projections.stateOf(agent.session, 'title')
      if (typeof projected === 'string' && projected) return projected
      if (projected === null) return agent.session?.header?.title ?? '未命名会话'
    }
    return ctx.get?.('sessionTitle')?.get(agent.session)?.title ?? agent.session?.header?.title ?? '未命名会话'
  }
  if (ctx.inject) ctx.inject(['webServer', 'connection'], async webCtx => {
    webCtx.effect(() => webCtx.on?.('webserver/request', (req, _res, next) => {
      const raw = typeof req?.url === 'string' ? req.url : ''
      const pathname = raw.includes('?') ? raw.slice(0, raw.indexOf('?')) : raw
      if (pathname === '/api/models/catalog') return runInCatalogEnumeration(next)
      return next()
    }), 'kode.model-catalog-request-guard')
    webCtx.inject?.(['modelController'], scope => scope.effect(
      () => installModelCatalogGuard(scope.modelController),
      'kode.model-catalog-guard',
    ))
    webCtx.effect(() => {
      const server = webCtx.webServer?.server
      if (!server?.on) return
      const windowEnd = performance.now() + 90_000
      const skipped = new Set(['/api/kode/notifications', '/api/kode/runtimes', '/api/kode/directory-events', '/api/events'])
      const onRequest = (req, res) => {
        const start = performance.now()
        if (start >= windowEnd) {
          server.off('request', onRequest)
          return
        }
        const raw = typeof req.url === 'string' ? req.url : '/'
        const qIndex = raw.indexOf('?')
        const pathname = qIndex === -1 ? raw : raw.slice(0, qIndex)
        if (skipped.has(pathname)) return
        if (pathname === '/api/kode/bots' && qIndex !== -1 && raw.includes('after=')) return
        let recorded = false
        const done = outcome => {
          if (recorded) return
          recorded = true
          res.off('finish', onFinish)
          res.off('close', onClose)
          const ms = Math.round(performance.now() - start)
          if (ms < 500) return
          startupTrace('slow-http', {
            method: req.method || 'GET',
            path: pathname,
            status: res.statusCode,
            outcome,
            ms,
            el_max_ms: eventLoopMaxLagMs(),
          })
        }
        const onFinish = () => done('finish')
        const onClose = () => done(res.writableEnded ? 'finish' : 'abort')
        res.once('finish', onFinish)
        res.once('close', onClose)
      }
      server.on('request', onRequest)
      const expire = setTimeout(() => server.off('request', onRequest), 90_000)
      expire.unref?.()
      return () => {
        clearTimeout(expire)
        server.off('request', onRequest)
      }
    }, 'kode.startup-slow-http')
    if (runtimeConfig.workbenchConnectionFile && runtimeConfig.sharedBackendState && !process.env.KODE_EXTENSION_ID && !process.env.KODE_DSH_HOME) {
      webCtx.effect(() => announceDesktopHost(webCtx, runtimeConfig.workbenchConnectionFile, () => {
        const bridge = ctx.get('kodeRuntimeBridge')
        return bridge?.ownsRuntime ? bridge.bootId : undefined
      }), 'kode.desktop-view')
    }
    webCtx.effect(() => registerIntegrationApi(webCtx, admin), 'kode.integration-api')
    webCtx.effect(() => registerDelegationRolesApi(webCtx, admin), 'kode.delegation-roles-api')
    const { registerAccountApi } = await import('./account-api.js')
    webCtx.effect(() => registerAccountApi(webCtx, admin), 'kode.account-api')
    webCtx.effect(() => registerBotDispatchApi(webCtx, admin, id =>
      active.get(id)?.client ?? (tokens[id] ? admin.forSession(tokens[id]) : null)), 'kode.bot-dispatch-api')
    const { previewSession, registeredRoots } = createPreviewWorkspaceScope(ctx, admin)
    webCtx.effect(() => registerWorkspacePreviewApi(webCtx, previewSession, admin, registeredRoots), 'kode.workspace-preview-api')
    const { registerNodesApi } = await import('./nodes-api.js')
    webCtx.effect(() => registerNodesApi(webCtx, admin), 'kode.nodes-api')
    const { registerMemoryApi } = await import('./memory-api.js')
    const localMemoryBackend = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(runtimeConfig.url).hostname)
    webCtx.effect(() => registerMemoryApi(webCtx, admin, { localBackend: localMemoryBackend }), 'kode.memory-api')
    const { registerPaApi } = await import('./pa-api.js')
    webCtx.effect(() => registerPaApi(webCtx, admin), 'kode.pa-api')
    webCtx.inject(['sessionProjections'], scope => scope.effect(() => scope.webServer.register({
      kind:'exact', path:'/api/kode/review-dismiss', handler:dismissHandler({
        sessions:scope.sessions, stateOf:session => scope.sessionProjections.stateOf(session, 'kodeSessionPanel'),
        admit:req => scope.connection.admit(req), append:appendPluginRecord,
      }),
    }), 'kode.review-dismiss'))
    webCtx.effect(() => registerReviewStatusApi(webCtx, { hub }), 'kode.review-status-api')
    webCtx.inject(['sessionProjections'], async scope => {
      const projection = await scope.sessionProjections.register(tapdProjection)
      const options = {
        sessions: scope.sessions,
        stateOf: session => projection.stateOf(session),
        admit: req => scope.connection.admit(req),
      }
      scope.effect(() => scope.webServer.register({
        kind: 'exact', path: '/api/kode/tapd-metadata',
        handler: metadataHandler({ ...options, lookup: async refs =>
          (await kodeTapd.lookupMetadata(refs, undefined, { refresh: true })).metadata }),
      }), 'kode.tapd-metadata')
      scope.effect(() => scope.webServer.register({
        kind: 'exact', path: '/api/kode/tapd-dismiss',
        handler: tapdDismissHandler({ ...options, append: appendPluginRecord }),
      }), 'kode.tapd-dismiss')
    })
    webCtx.effect(() => registerModelUsageApi(webCtx, admin, { ...(runtimeConfig.sharedBackendState ? { cacheFile: join(stateDir, 'dsh-model-usage-cache.json') } : {}) }), 'kode.model-usage-api')
    webCtx.effect(() => registerModelQuotaApi(webCtx, admin, { warm: Boolean(runtimeConfig.sharedBackendState), warmDelayMs: 4500, ...(runtimeConfig.sharedBackendState ? { cacheFile: join(stateDir, 'dsh-model-quota-cache.json') } : {}) }), 'kode.model-quota-api')
    let activityPending = () => []
    let activityDeliver = async () => {}
    let activityIsViewing = () => false
    webCtx.effect(() => {
      const dispose = registerActivityApi(webCtx, admin, {
        getPending: () => activityPending(),
        getProcessed: () => activityProcessed(),
        activityRegistry,
        onChange: () => activityChanged(),
        storageDir: stateDir,
      })
      activityDeliver = notice => dispose.deliver(notice)
      activityIsViewing = sessionId => dispose.isViewing(sessionId)
      return () => {
        activityDeliver = async () => {}
        activityIsViewing = () => false
        dispose()
      }
    }, 'kode.activity-api')
    webCtx.effect(() => {
      resolvePartnerAuthRoute = createPartnerBrowserAuthResolver(webCtx, admin)
      const dispose = registerSessionNotifications(webCtx, {
        backend: admin, browserAgent, boardWatch: true,
        deliverActivity: notice => activityDeliver(notice),
        isActivityViewing: sessionId => activityIsViewing(sessionId),
        onPendingChange: () => activityChanged(),
      })
      activityPending = () => typeof dispose.activityPending === 'function' ? dispose.activityPending() : []
      activityProcessed = () => typeof dispose.activityProcessed === 'function' ? dispose.activityProcessed() : []
      activityChanged = () => { if (typeof dispose.activityChanged === 'function') dispose.activityChanged() }
      return () => {
        resolvePartnerAuthRoute = null
        activityPending = () => []
        activityProcessed = () => []
        activityChanged = () => {}
        dispose()
      }
    }, 'kode.session-notifications')
    webCtx.effect(() => registerNotificationSettings(webCtx), 'kode.notification-settings')
    webCtx.effect(() => registerSharedSessionApi(webCtx, admin), 'kode.shared-session-api')
    installSessionCreator(webCtx, admin, node.node_id)
    const { registerBotsApi } = await import('./bots-api.js')
    webCtx.effect(() => registerBotsApi(webCtx, admin, { wecom, tapd, storageDir: stateDir, activityHost }), 'kode.bots-api')
    if (wecom) webCtx.effect(() => registerWeComApi(webCtx, wecom), 'kode.wecom-api')
    if (tapd) webCtx.effect(() => registerTapdApi(webCtx, tapd), 'kode.tapd-api')
    const { registerDirectoryEvents } = await import('./directory-events.js')
    webCtx.effect(() => registerDirectoryEvents(webCtx, admin), 'kode.directory-events')
    const { registerProjectHosts } = await import('./project-hosts.js')
    await registerProjectHosts(webCtx, { ...runtimeConfig, backendClient: admin, backendNodeId: node.node_id }, browserAgent)
    const { registerMentionsApi } = await import('./mentions-api.js')
    webCtx.effect(() => registerMentionsApi(webCtx, admin), 'kode.mentions-api')
    const { registerMessagingApi, registerSessionTreeApi, syncSessionTitles } = await import('./messaging-api.js')
    webCtx.effect(() => registerMessagingApi(webCtx, admin, node.node_id), 'kode.messaging-directory-api')
    webCtx.effect(() => registerSessionTreeApi(webCtx, admin), 'kode.session-tree-api')
    webCtx.inject(['sessionController'], sessionCtx => sessionCtx.effect(() => {
      const disposeCache = installSessionListCache(sessionCtx.sessionController)
      const lifetime = new AbortController()
      const task = syncSessionTitles(sessionCtx.sessionController, admin, new Set(Object.keys(tokens)), lifetime.signal).catch(error => { if (!lifetime.signal.aborted) ctx.logger.warn('Kode session name sync failed: %s', error.message) })
      return async () => { disposeCache(); lifetime.abort(); await task }
    }, 'kode.session-name-sync'))
  })
  if (runtimeConfig.runtimeBridge !== false && ctx.inject) ctx.inject(['sessionController', 'kodeAgents', 'sessionPersistence'], async scope => {
    if (!scope.get?.('sessionController') || !scope.get?.('kodeAgents')) return
    const { installRuntimeBridge } = await import('./runtime-bridge.js')
    installRuntimeBridge(scope, admin, { activityHost, activityRegistry, restartFile: `${stateFile}.restart.json` })
  })
  // Saved delegation routes are re-checked against the model catalogs when
  // the Host starts and whenever a catalog changes.
  if (runtimeConfig.agentRuntime !== false && ctx.inject) ctx.inject(['sessionController', 'kodeAgents'], async scope => {
    if (!scope.get?.('sessionController') || !scope.get?.('kodeAgents')) return
    const { installDelegationRouteAudit } = await import('./delegation-route-audit.js')
    scope.effect(() => installDelegationRouteAudit(scope, admin), 'kode.delegation-route-audit')
  })
  const getRoles = async options => {
    const creator = ctx.get?.('kodeSessionCreator')
    if (!creator?.catalog) throw new Error('Session creator unavailable')
    return creator.catalog(options)
  }
  const readSessionCatalog = async (sessionId, signal) => {
    const id = String(sessionId ?? '')
    if (!id) return undefined
    const sessionClient = active.get(id)?.client ?? (tokens[id] ? admin.forSession(tokens[id]) : null)
    try {
      return sessionClient
        ? await sessionClient.call(`${PREFIX}session-tools/catalog`, undefined, signal)
        : await admin.call(`${PREFIX}session-tools/catalog?session_id=${encodeURIComponent(id)}`, undefined, signal)
    } catch (error) {
      if (error?.status === 404) return undefined
      throw error
    }
  }
  let hintRead, hintReadAt = 0
  function initialRoleHint() {
    if (!hintRead || Date.now() - hintReadAt >= 10000) {
      hintReadAt = Date.now()
      // Share one small startup budget across sessions. The directory still
      // reads the complete registry if this optional descriptor hint times out.
      let timer
      hintRead = Promise.race([
        getRoles().then(roleCatalogSummary, () => ''),
        new Promise(resolve => { timer = setTimeout(resolve, 300, '') }),
      ]).finally(() => clearTimeout(timer))
    }
    return hintRead
  }
  const shouldInstall = agent => Boolean(agent && (!agent.options || agent.isKodeNativeAgent || agent.options.provider?.startsWith('kode-agent-')))
  function disposeEntry(entry) {
    entry.stop.abort()
    entry.readReplies.clear()
    for (const dispose of entry.tools) dispose()
  }
  async function install(agent) {
    // Third-party model sessions retain their own tools and execution context.
    if (!shouldInstall(agent)) return
    while (installing.has(agent.id)) {
      const pending = installing.get(agent.id)
      if (pending.agent === agent) return pending.task
      await pending.task.catch(() => {})
    }
    const task = performInstall(agent).finally(() => {
      if (installing.get(agent.id)?.task === task) installing.delete(agent.id)
    })
    installing.set(agent.id, { agent, task })
    return task
  }
  async function performInstall(agent) {
    const existing = active.get(agent.id)
    if (existing?.agent === agent || stop.signal.aborted || agent.disposed) return
    if (existing) {
      active.delete(agent.id)
      disposeEntry(existing)
    }
    const registration = await admin.call(`${PREFIX}sessions`, {
      session_id: String(agent.id), title: sessionTitle(agent),
      runtime: 'dsh', owner_token: tokens[agent.id] ?? null,
    }, stop.signal)
    tokens[agent.id] = registration.owner_token
    tokenRegisteredAt.set(agent.id, Date.now())
    orphanState.delete(agent.id)
    scheduleDisposedInactive(agent.id)
    await persist()
    const client = admin.forSession(registration.owner_token)
    // All sessions attached at startup can share the initial hint. A subsequent
    // directory lookup or creation always uses the current registry.
    const roleHint = await initialRoleHint()
    if (stop.signal.aborted || agent.disposed) {
      await client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/offline`, {}).catch(() => {})
      return
    }
    const current = ctx.agents.get?.(agent.id)
    if (current && current !== agent) {
      await client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/offline`, {}).catch(() => {})
      return
    }
    const stale = active.get(agent.id)
    if (stale && stale.agent !== agent) {
      active.delete(agent.id)
      disposeEntry(stale)
    }
    if (active.get(agent.id)?.agent === agent) return
    const entry = { agent, client, registration, stop: new AbortController(), task: undefined, tools: [], receipts: [], readReplies: new Set(), cleanupReads: new Map(), cleanupReadOffsets: new Map(), queuedReplies: new Map(), unansweredInbound: new Map(), delegatedTo: new Map(), activeWaits: 0, title: registration.session.title, titleRetryAt: 0 }
    if (node.delivery_tracking) entry.delivery = createDeliveryTracker(agent, client)
    entry.inputCancellation = node.input_cancellation === true
    active.set(agent.id, entry)
    removeInactive(agent.id)
    const registered = new Set()
    const add = (name, description, parameters, execute) => {
      registered.add(name)
      entry.tools.push(agent.ctx.tools.register({ name, description,
        parameters: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(parameters).map(([key, value]) => { const { required, ...property } = value; return [key, property] })), required: Object.entries(parameters).filter(([, value]) => value.required).map(([key]) => key) }, output,
        execute: async (args, exec) => {
          if (exec.agent !== agent) throw new Error('foreign agent')
          if (!name.startsWith('kode_sessions_')) return cleanToolResult(await execute(args, exec.signal))
          const endpoint = name === 'kode_sessions_list' ? 'integrations' : 'integrations?delegation=false'
          const settings = await client.call(PREFIX + endpoint, undefined, exec.signal)
          if (!settings.messaging_enabled) throw new Error('会话通信已在 Kode 设置中关闭。')
          return cleanToolResult(await execute(args, exec.signal, settings))
        },
      }))
    }
    add('kode_sessions_list', 'Find local and SSH-connected conversations by human-readable title. Read saved execution Hosts, enabled delegationRoles, and the current delegationTrigger and sessionNaming rules before creating a helper. Inspect matches and disambiguate duplicate names before sending; never guess addresses. Use the address returned with the selected session. When the user asks to create, edit, or delete delegationRoles (global or for a specific partner), inspect delegationRoles, agentConfigurations, and bots first, do not write config files directly, and reply with a single ```kode-delegation-roles JSON proposal block ({ version: 1, scope: "global", operations } for global roles, or { version: 1, scope: "bot", botId, enabled?, triggerPrompt?, operations? } / { version: 1, scope: "bot", botId, delegation: null } for a single partner) for the user to confirm.', sessionListParameters, async (args, signal, settings) => {
      const sessionCatalog = await readSessionCatalog(agent.id, signal).catch(() => null)
      const delegationTrigger = delegationTriggerPolicy(settings, sessionCatalog)
      const needBotRoster = args.view === 'catalog' || Array.isArray(sessionCatalog?.bots)
      const botRoster = needBotRoster
        ? await admin.call(`${PREFIX}workbench/bots`, undefined, signal).catch(() => null)
        : null
      const rosterBots = Array.isArray(botRoster?.bots) ? botRoster.bots : null
      const rosterById = rosterBots ? new Map(rosterBots.map(row => [row.id, row])) : null
      const catalogBots = Array.isArray(sessionCatalog?.bots)
        ? sessionCatalog.bots.map(bot => {
          const rosterBot = rosterById?.get(bot.id)
          const rawDelegation = rosterBot
            ? rosterBot.delegation
            : (Object.hasOwn(bot, 'delegation') ? bot.delegation : null)
          return {
            ...bot,
            delegation: summarizeBotDelegation(rawDelegation),
          }
        })
        : (args.view === 'catalog' && rosterBots && rosterBots.length > 0
          ? rosterBots
            .filter(row => !sessionCatalog?.botId || row.id !== sessionCatalog.botId)
            .map(row => ({
              id: row.id,
              name: row.name,
              ...(row.tagline ? { tagline: row.tagline } : {}),
              ...(row.backend_key ? { backend_key: row.backend_key } : {}),
              ...(row.model ? { model: row.model } : {}),
              has_main_session: Boolean(row.main_session),
              status: 'available',
              delegation: summarizeBotDelegation(row.delegation),
            }))
          : undefined)
      const callerRosterBot = args.view === 'catalog' && sessionCatalog?.botId
        ? rosterById?.get(sessionCatalog.botId)
        : null
      const catalog = {
        hosts: await (ctx.get?.('kodeProjectHosts')?.workspaceCatalog?.() ?? [{ name: '此计算机', kind: 'local', workspaces: [] }]),
        agentConfigurations: ctx.get?.('kodeAgents')?.profiles.list().filter(profile => ctx.get('kodeAgents').hasRuntime(profile.type)).map(profile => ({ name: profile.name, type: profile.type })) ?? [],
        ...(Array.isArray(catalogBots) ? { bots: catalogBots } : {}),
        ...(callerRosterBot ? { callerBot: { id: callerRosterBot.id, name: callerRosterBot.name, delegation: summarizeBotDelegation(callerRosterBot.delegation) } } : {}),
        ...(await getRoles({ callerCatalog: sessionCatalog }).then(delegationRoles => ({ delegationRoles }), () => ({ delegationRoles: [], delegationRolesError: 'Cannot read delegation roles; retry before selecting a role.' }))),
        ...(typeof sessionCatalog?.delegationEnabled === 'boolean' ? { delegationEnabled: sessionCatalog.delegationEnabled } : {}),
        ...(typeof sessionCatalog?.delegationAutoScope === 'string' ? { delegationAutoScope: sessionCatalog.delegationAutoScope } : {}),
        ...(typeof sessionCatalog?.delegationAutoTrigger === 'boolean' ? { delegationAutoTrigger: sessionCatalog.delegationAutoTrigger } : {}),
        sessionNaming: sessionNamingPolicy(settings),
        ...(delegationTrigger === undefined ? {} : { delegationTrigger }),
      }
      if (args.view === 'catalog') {
        return compactSessionCatalog({ ...catalog, workspaces: sessionCatalog?.workspaces ?? [] })
      }
      const query = new URLSearchParams()
      if (args.workspace) query.set('workspace_metadata', 'true')
      if (args.include_archived === true) query.set('include_archived', 'true')
      const endpoint = query.size ? `sessions?${query}` : 'sessions'
      const directory = await client.call(PREFIX + endpoint, undefined, signal)
      return { ...filterSessionDirectory(directory, args), ...catalog }
    })
    add('kode_sessions_create', 'Create a new local or SSH Agent conversation and give it a task. Use when the user asks to delegate or when the active session enables a delegationTrigger rule. First read kode_sessions_list. Match the task to an enabled delegationRoles description, then pass its role_id. For explicit Agent/model choices, omit role_id. Use sessionNaming for the title. Select an existing Host by human name; omitted Host means this computer. Returns the session address for follow-up. Reuse the creation key only when retrying this exact task.', {
      title: { type: 'string', required: true, description: `Prefer 20–32 columns excluding intent (48 maximum). ${sessionNamingPolicy().prompt}` },
      intent: { type: 'string', description: 'Optional intent: feat, bug, mr, ops, spec, audit.' }, task: { type: 'string', required: true, description: 'Task to give the new helper, written as a normal request.' },
      host: { type: 'string', description: 'Saved SSH Host name; omit to create on this Host.' }, agent: { type: 'string', description: 'An existing Agent configuration name, such as tcodex.' },
      role_id: { type: 'string', description: 'Enabled responsibility from delegationRoles. Omit bot_id, agent, model and reasoning_effort when using a role.' + roleHint },
      bot_id: { type: 'string', description: 'Target partner (bot) ID from kode_sessions_list(view="catalog") to delegate directly without a role_id. Omit role_id, agent, model and reasoning_effort when using bot_id.' },
      bot_session_mode: { type: 'string', enum: ['child', 'main'], description: "Session delivery mode for a partner target: 'child' (default, isolated child session) or 'main' (queue to partner's main session)." },
      delegation_chain: { type: 'array', items: { type: 'string' }, description: 'Optional propagated partner delegation chain for cycle detection.' },
      reasoning_effort: { type: 'string', description: 'Optional reasoning effort ID advertised by the chosen model. Requires an explicit model.' },
      model: { type: 'string', description: 'Exact model ID advertised by the selected Agent, e.g. deepseek-v4.1-flash. Omit to use its default. Included in creation identity; keep unchanged on retries.' },
      workspace: { type: 'string', description: 'Workspace name or path returned for the selected execution Host by kode_sessions_list. Required when more than one target workspace exists.' },
      workspace_id: { type: 'string', description: 'Exact workspace identity returned for the selected Host; never copy one from a different Host.' },
      cwd: { type: 'string', description: 'Existing registered Kode workspace path on the selected Host. Does not create a workspace.' }, idempotency_key: { type: 'string', required: true },
      task_id: { type: 'string', description: 'On the local Host, pass the 10-character short_id returned by bot_task_update, or the full task ID.' },
      permission_mode: { type: 'string', enum: ['plan', 'default', 'acceptEdits', 'bypassPermissions'], description: 'Optional permission for a delegated role.' },
      runtime: { type: 'string', enum: ['dsh', 'tui'], description: "Target local runtime surface: 'dsh' (default structured chat view) or 'tui' (native Kode terminal tab)." },
      worktree: {
        description: 'Run the new local session in its own Kode-managed git worktree of the target repository (true, or options). Locked to the session and tracked until merged back and cleaned up.',
        oneOf: [
          { type: 'boolean' },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              branch: { type: 'string', description: 'Branch to create or check out (default kode/<purpose>-<id>).' },
              base_branch: { type: 'string', description: 'Base branch or ref to branch from and merge back into (default: primary checkout branch).' },
              merge_policy: { type: 'string', enum: ['sync_primary', 'mr_only'], description: 'Whether to merge back and sync primary checkout, or open MR only.' },
              purpose: { type: 'string', description: 'Short purpose slug when branch is omitted.' },
            },
          },
        ],
      },
    }, async (args, signal) => {
      const roleId = requestedRoleId(args)
      const botTarget = requestedBotTarget(args)
      const creator = ctx.get?.('kodeSessionCreator')
      const hosts = ctx.get?.('kodeProjectHosts')
      const isRemoteHost = Boolean(args.host && !['local', '此计算机', '本机'].includes(args.host.trim()))
      if (isRemoteHost && args.runtime === 'tui' && (roleId || args.reasoning_effort !== undefined)) throw new Error('Remote delegated sessions require the DSH runtime.')
      const catalog = await readSessionCatalog(agent.id, signal)
      const pa = catalog?.isPaCaller === true || catalog?.delegationTrigger?.readOnly === true
      const selectedRole = catalog?.delegationRoles?.find(role => role.id === roleId)
      const isBotTarget = Boolean(botTarget?.botId) || selectedRole?.target_kind === 'bot' || selectedRole?.targetKind === 'bot'
      if (args.bot_session_mode !== undefined && !isBotTarget) throw new Error('bot_session_mode requires bot_id or a bot delegation role_id.')
      if (isRemoteHost && isBotTarget) throw new Error('Select the local Host for partner (bot) delegation.')
      const cappedRole = selectedRole && ['permissionCeiling', 'readOnly', 'maxDepth', 'maxChildren']
        .some(key => selectedRole[key] !== undefined)
      const callerHasDepthLimit = Number.isInteger(catalog?.remainingDepth) || Number.isInteger(catalog?.maxDepth)
      const needsPermissionGate = cappedRole || callerHasDepthLimit || (roleId && args.permission_mode !== undefined)
      if (isRemoteHost && needsPermissionGate) throw new Error('Select the local Host for a delegation role with capability limits.')
      // Bridge validates task ownership before creating a worker and owns the
      // idempotency key for the complete task-backed dispatch.
      const taskId = args.task_id?.trim()
      if (pa || !isRemoteHost && (taskId || needsPermissionGate || isBotTarget || args.runtime === 'tui' || args.runtime === 'gui')) {
        if (taskId || roleId || isBotTarget || args.reasoning_effort !== undefined) {
          const catalog = await client.call(`${PREFIX}session-tools`, undefined, signal)
          const parameters = catalog.tools?.find(tool => tool.name === 'kode_sessions_create')?.inputSchema?.properties
          if (taskId && !parameters?.task_id) throw new Error('Update the shared Kode backend before creating task-linked sessions.')
          if (botTarget?.botId && !parameters?.bot_id) throw new Error('Update the shared Kode backend before delegating directly to a partner.')
          if (roleId && !parameters?.role_id || args.reasoning_effort !== undefined && !parameters?.reasoning_effort) throw new Error('请更新 Kode 服务后再按职责或推理强度创建终端会话。')
        }
        const mode = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session })?.mode ?? 'read-only'
        const mappedPerm = mode === 'read-only' ? 'plan' : mode === 'danger-full-access' ? 'bypassPermissions' : 'acceptEdits'
        let res
        try {
          res = await admin.call(`${PREFIX}session-tools/call`, {
            caller_session: String(agent.id),
            name: 'kode_sessions_create',
            arguments: {
              title: args.title,
              ...(args.intent ? { intent: args.intent } : {}),
              task: args.task,
              idempotency_key: args.idempotency_key,
              runtime: args.runtime === 'tui' || args.runtime === 'gui' ? 'tui' : 'dsh',
              ...(args.permission_mode !== undefined || (!roleId && !botTarget?.botId) ? { permission_mode: args.permission_mode ?? mappedPerm } : {}),
              ...(args.agent ? { agent: args.agent } : {}),
              ...(args.model ? { model: args.model } : {}),
              ...(roleId ? { role_id: roleId } : {}),
              ...(botTarget?.botId ? { bot_id: botTarget.botId } : {}),
              ...(args.bot_session_mode !== undefined ? { bot_session_mode: args.bot_session_mode } : {}),
              ...(Array.isArray(args.delegation_chain) ? { delegation_chain: args.delegation_chain } : {}),
              ...(args.reasoning_effort !== undefined ? { reasoning_effort: args.reasoning_effort } : {}),
              ...(args.workspace_id || args.workspace ? { workspace: args.workspace_id ?? args.workspace } : {}),
              ...(args.cwd ? { cwd: args.cwd } : {}),
              ...(taskId ? { task_id: taskId } : {}),
              ...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
            },
          }, signal)
        } catch (error) {
          throw annotateSessionCreateTimeout(error, { signal, idempotencyKey: args.idempotency_key })
        }
        entry.delegatedTo.set(`${res.target.node_id}/${res.target.session_id}`, {
          assignmentId: res.message_id,
          title: res.title,
        })
        return {
          address: res.target,
          title: res.title,
          ...(res.cwd ? { cwd: res.cwd } : {}),
          agent: res.agent,
          ...(res.role_id ? { role_id: res.role_id } : {}),
          ...(res.profile_id ? { profile_id: res.profile_id } : {}),
          ...(res.target_kind ? { target_kind: res.target_kind } : {}),
          ...(res.bot_id ? { bot_id: res.bot_id } : {}),
          ...(res.bot_name ? { bot_name: res.bot_name } : {}),
          ...(res.bot_session_mode ? { bot_session_mode: res.bot_session_mode } : {}),
          ...(res.delivered_to_main ? { delivered_to_main: true } : {}),
          ...(Array.isArray(res.delegation_chain) ? { delegation_chain: res.delegation_chain } : {}),
          ...(res.model ? { model: res.model } : {}),
          ...(res.reasoning_effort ? { reasoning_effort: res.reasoning_effort } : {}),
          runtime: res.runtime === 'dsh' ? 'dsh' : 'tui',
          ...(res.roleReadOnly ? { roleReadOnly: true } : {}),
          status: res.delivered_to_main ? 'delivered' : 'assigned',
          ...(res.worktree ? { worktree: res.worktree } : {}),
          ...(res.short_id ? { short_id: res.short_id } : {}),
          assignment: { id: res.message_id, status: res.delivery_status },
        }
      }
      let created
      let assignment
      try {
        if (isRemoteHost) {
          if (!hosts) throw new Error('SSH Host service is unavailable')
          await hosts.load()
          const normalize = text => text.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
          const query = normalize(args.host), matches = hosts.hosts.filter(host => normalize(host.name) === query || normalize(host.host) === query)
          if (matches.length !== 1) throw new Error(`Host is ambiguous or unavailable. Available names: ${hosts.hosts.map(host => host.name).join(', ')}`)
          const mode = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session })?.mode ?? 'read-only'
          if (roleId && !creator) throw new Error('Delegation catalog is unavailable')
          const portal = await hosts.connect(matches[0].id)
          const delegationRoute = roleId && await creator.roleForRemote(args, agent.id, matches[0].id)
          created = await portal.createSession({ ...args, host: undefined, ...(delegationRoute ? { delegationRoute } : {}), permission: mode, requester: `${node.node_id}/${agent.id}` }, signal)
        } else {
          if (!creator) throw new Error('Session creation service is unavailable')
          created = await creator.create(args, agent)
        }
        const assignmentClient = node.session_archive === true ? admin : client
        assignment = await assignCreatedSession({
          admin, prefix: PREFIX, nodeId: node.node_id, callerId: agent.id, created,
          signal,
          archive: id => archiveDshSession(ctx, id),
          attach: isRemoteHost ? undefined : () => creator.attachAssigned?.(created),
          send: () => assignmentClient.call(`${PREFIX}messages`, {
            ...(node.session_archive === true ? { source: String(agent.id), managed_assignment: true } : {}),
            target: created.address, content: args.task, in_reply_to: null,
            idempotency_key: `create:${createHash('sha256').update(args.idempotency_key).digest('hex')}`,
            ...(node.message_titles === true ? { title: sessionAssignmentTitle(created.title) } : {}),
          }, signal),
        })
      } catch (error) {
        throw annotateSessionCreateTimeout(error, { signal, idempotencyKey: args.idempotency_key })
      }
      entry.delegatedTo.set(`${created.address.node_id}/${created.address.session_id}`, {
        assignmentId: assignment.id,
        title: created.title,
      })
      // If a bot's main session dispatched a local subtask, associate it under that bot in the sidebar.
      if (created.address.node_id === node.node_id) {
        const threadId = ctx.get?.('kodeAgents')?.bindings?.get?.(agent.id)?.threadId
        const keys = [String(agent.id), threadId].filter(Boolean)
        void admin.call(`${PREFIX}workbench/bots`, undefined, signal).then(roster => {
          const ownerBot = roster?.bots?.find(bot => {
            const aliases = new Set([
              ...(roster?.main_aliases?.[bot.id] ?? []),
              ...(bot.main_session?.session_id ? [bot.main_session.session_id] : []),
            ])
            return keys.some(k => aliases.has(k))
          })
          if (ownerBot) return admin.call(`${PREFIX}workbench/bots`, { action: 'adopt', session: created.address.session_id, id: ownerBot.id }, signal)
        }).catch(() => {})
      }
      return { ...created, status: 'assigned', assignment }
    })
    if (node.session_archive === true) add('kode_sessions_archive', 'Archive an idle conversation and preserve its history so it can be restored from the sidebar. Use only when the user asks to archive that conversation. Discover its exact address with kode_sessions_list. You cannot archive yourself or stop active work with this tool.', {
      node_id: { type: 'string', required: true }, session_id: { type: 'string', required: true },
    }, (args, signal) => client.call(`${PREFIX}session-archive`, args, signal))
    if (entry.inputCancellation) add('kode_sessions_cancel_input', 'Request cancellation of your own message with a runtime input binding. Queue removal is distinct from stopping execution. Active/shared/unsupported execution may remain cancel_unconfirmed. Remote cancellation requires negotiated peer support; queued offline requests remain pending.', {
      message_id: { type: 'string', required: true },
    }, (args, signal) => client.call(`${PREFIX}messages/${encodeURIComponent(args.message_id)}/cancellation`, {}, signal))
    if (entry.inputCancellation) add('kode_sessions_cancellation_status', 'Read the persisted input cancellation result. A stop request never proves process termination.', {
      message_id: { type: 'string', required: true },
    }, (args, signal) => client.call(`${PREFIX}messages/${encodeURIComponent(args.message_id)}/cancellation`, undefined, signal))
    add('kode_sessions_delivery_status', 'Inspect persisted runtime input evidence for a message visible to this session. Queued is not consumed; consumed is not task completion. Remote evidence is mirrored only when both nodes negotiate delivery observations; a missing observation never proves non-execution.', {
      message_id: { type: 'string', required: true },
    }, (args, signal) => client.call(`${PREFIX}messages/${encodeURIComponent(args.message_id)}/delivery`, undefined, signal))
    const params = {
      node_id: { type: 'string', required: true }, session_id: { type: 'string', required: true },
      content: { type: 'string', required: true }, idempotency_key: { type: 'string', required: true, description: 'Stable key for one logical send; reuse only when retrying the same content.' },
      ...(node.queued_messages === true ? { interrupt: { type: 'boolean', description: 'Set false to queue until the recipient finishes its current turn. Defaults to queued for peers and interrupting for parent or child messages.' } } : {}),
      images: { type: 'array', items: { type: 'string' }, description: 'Local image paths relative to the sending session workspace.' },
      in_reply_to: { type: 'string' },
      ...(node.message_titles === true ? { title: messageTitleParameter } : {}),
    }
    add('kode_sessions_send', (node.message_titles === true ? 'Write a concise title and put the description in content. ' : '') + 'Ask a named peer for help or send a requested result. Discover the peer from the session list first. A receipt confirms delivery only. For long tasks, ask the peer to send the result and end your turn when your own work is done. Its reply wakes your idle session. Reply with in_reply_to when answering a request. Start a final completion report with “状态：完成” or “Status: complete”; omit that line from progress, blockers, and questions. Do not send acknowledgement-only replies or answer a completed reply again.', params, async (args, signal) => {
      const peerKey = `${args.node_id}/${args.session_id}`
      const inbound = entry.unansweredInbound.get(peerKey)
      const inReplyTo = args.in_reply_to ?? inbound?.id ?? null
      const resolvedTitle = args.title !== undefined
        ? args.title
        : (inReplyTo ? replyMessageTitle(inbound?.title || sessionTitle(agent)) : undefined)
      const message = await client.call(`${PREFIX}messages`, {
        target: { node_id: args.node_id, session_id: args.session_id }, content: args.content,
        ...(args.images !== undefined ? { images: args.images } : {}),
        ...(args.interrupt !== undefined ? { interrupt: args.interrupt } : {}),
        idempotency_key: args.idempotency_key, in_reply_to: inReplyTo,
        ...(node.message_titles === true && resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
      }, signal)
      if (inReplyTo && inbound) entry.unansweredInbound.delete(peerKey)
      return { message }
    })
    const recordCleanupRead = id => {
      if (node.session_archive !== true) return
      const seq = (agent.session.seq ?? (agent.session.snapshotEvents?.().at(-1)?.seq ?? -1) + 1) - 1
      if (entry.cleanupReads.has(id)) return
      entry.cleanupReads.set(id, seq)
      if (entry.cleanupReads.size > 512) entry.cleanupReads.delete(entry.cleanupReads.keys().next().value)
    }
    const readEvents = async (after, signal, waitMs = 0) => {
      const cursor = Math.max(0, after ?? 0)
      const result = eventPage(await client.call(`${PREFIX}events?after=${cursor}&wait=${Math.ceil(waitMs / 1000)}&wait_ms=${waitMs}`, undefined, signal), cursor)
      for (const event of result.events) {
        const message = event.message
        if (message?.content_truncated || !message?.in_reply_to || message.target?.node_id !== node.node_id || message.target.session_id !== agent.id) continue
        if (!entry.stop.signal.aborted && !['accepted', 'uncertain', 'rejected', 'expired'].includes(message.status)) {
          entry.readReplies.add(message.id)
          if (entry.readReplies.size > READ_REPLY_LIMIT) entry.readReplies.delete(entry.readReplies.values().next().value)
        }
        recordCleanupRead(message.id)
        const queued = entry.queuedReplies.get(message.id)
        if (queued) { agent.inbox?.remove(queued); entry.queuedReplies.delete(message.id) }
      }
      return result
    }
    add('kode_sessions_message_read', 'Read a complete persisted message in bounded pages. Only this session’s messages are visible. Offsets count Unicode code points; follow next until null. Reading a preview does not prove the full message was consumed.', {
      message_id: { type: 'string', required: true }, offset: { type: 'integer' },
    }, async (args, signal) => {
      const message = await client.call(`${PREFIX}messages/${encodeURIComponent(args.message_id)}`, undefined, signal)
      const page = messagePage(message, args.offset ?? 0)
      if (node.session_archive === true && message.in_reply_to && message.target?.node_id === node.node_id && message.target.session_id === agent.id) {
        const previous = entry.cleanupReadOffsets.get(message.id) ?? 0
        if (page.offset <= previous && (page.next ?? page.content_length) >= previous) {
          if (page.next === null) {
            entry.cleanupReadOffsets.delete(message.id)
            recordCleanupRead(message.id)
          } else {
            entry.cleanupReadOffsets.set(message.id, page.next)
            if (entry.cleanupReadOffsets.size > 512) entry.cleanupReadOffsets.delete(entry.cleanupReadOffsets.keys().next().value)
          }
        }
      }
      return page
    })
    add('kode_sessions_read', 'Read bounded message and receipt previews after a durable cursor. Follow cursor until empty. Use the continuation tool for truncated content.', { after: { type: 'integer' } }, async (args, signal) => readEvents(args.after, signal))
    add('kode_sessions_wait', 'Wait once for an imminent message or receipt (1–30 seconds, default 15). For longer work, ask the peer to send the result, continue independent work, then end your turn. The incoming reply wakes an idle Kode session. Avoid repeated waits, including scripted polling loops.', { after: { type: 'integer', required: true }, timeout_seconds: { type: 'integer' } }, async (args, signal) => {
      const waitMs = Math.max(1, Math.min(30, args.timeout_seconds ?? 15)) * 1000
      entry.activeWaits++
      try {
        const events = await readEvents(args.after, signal, waitMs)
        return events.events.length ? events : { ...events, timed_out: true }
      } finally { entry.activeWaits-- }
    })
    const linkNativeLineage = async signal => {
      // Record known native subagent edges before routing the first tool call.
      // This also preserves the chain when a parent later goes offline.
      if (!entry.memoryLineageLinked) {
        let child = String(agent.id), session = agent.session
        const seen = new Set([child])
        try {
          while (session?.header.origin === 'subagent' && session.header.parentSession) {
            const parent = String(session.header.parentSession)
            if (seen.has(parent)) break
            seen.add(parent)
            const linked = await linkCreatedSession({
              admin, prefix: PREFIX, nodeId: node.node_id, callerId: parent,
              created: { address: { node_id: node.node_id, session_id: child } }, signal,
            })
            if (!linked) break
            child = parent
            session = active.get(parent)?.agent.session ?? ctx.sessions?.get?.(parent)
          }
          entry.memoryLineageLinked = seen.size > 1 && Boolean(session)
        } catch (error) {
          signal?.throwIfAborted()
          ctx.logger?.warn('Kode could not persist native memory lineage: %s', error.message)
        }
      }
    }
    const childSession = agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent' || agent.session?.header?.delegationDepth > 0
    for (const tool of memoryTools.filter(tool => !childSession || tool.name !== 'memory_propose')) add(tool.name, tool.name === 'memory_propose'
      ? tool.description + ' Prefer the default scope for project or partner knowledge. Select shared for cross-project knowledge or when explicitly requested by the user.'
      : tool.description, tool.parameters, async (args, signal) => {
      await linkNativeLineage(signal)
      // Per-call routing state: these must live inside the tool callback, not
      // inside linkNativeLineage (PR #162 left them there, making every
      // memory_* call throw "session is not defined").
      let memoryClient = client
      let session = entry.memoryLineageLinked ? null : agent.session
      const seen = new Set([String(agent.id)])
      // Native DSH subagents and forks may have a header parent before any
      // durable Kode helper link is published.
      while (session?.header.parentSession) {
        const id = String(session.header.parentSession)
        if (seen.has(id)) break
        seen.add(id)
        const parent = active.get(id)
        if (!parent) break
        memoryClient = parent.client
        session = parent.agent.session
      }
      return memoryClient.call(`${PREFIX}memory/tool`, { name: tool.name, arguments: args }, signal)
    })
    if (wecom) {
      for (const tool of wecomTools) add(tool.name, tool.description, tool.parameters, async (args, signal) => {
        if (tool.name === 'wecom_message_send') {
          const checkTurn = wecom.replyStreams.sendGuard(agent.id)
          checkTurn()
          const rawAttachments = Array.isArray(args?.attachments) ? args.attachments : []
          const cwd = String(agent.session?.header?.cwd ?? '').trim()
          const resolvedArgs = rawAttachments.length && cwd
            ? {
                ...args,
                attachments: rawAttachments.map(item => {
                  const rawPath = typeof item === 'string' ? item : item?.path ?? item?.file_path ?? item?.filePath
                  const value = String(rawPath ?? '').trim()
                  if (!value || value.startsWith('~') || isAbsolute(value)) return item
                  const resolved = resolve(cwd, value)
                  return typeof item === 'string' ? resolved : { ...item, path: resolved }
                }),
              }
            : args
          const owner = await sessionBot(admin, agent, signal)
          checkTurn()
          const draft = await draftOutbound(client, resolvedArgs, signal, owner)
          checkTurn()
          if (draft) {
            await wecom.replyStreams.drafted(agent.id, String(args.chat_id ?? '')).catch(() => {})
            return draft
          }
          return runWeComTool(wecom, tool.name, { ...resolvedArgs, owner_bot_id: owner?.id, session_id: agent.id }, signal)
        }
        return runWeComTool(wecom, tool.name, args, signal)
      })
    }
    if (tapd) {
      for (const tool of tapdTools) add(tool.name, tool.description, tool.parameters, async (args, signal) => {
        if (tool.name === 'tapd_execute' && !args?.tool_args?.workspace_id) {
          const owner = await sessionBot(admin, agent, signal).catch(() => null)
          return runTapdTool(tapd, tool.name, { ...args, owner_bot_id: owner?.id ?? null }, signal)
        }
        return runTapdTool(tapd, tool.name, args, signal)
      })
    }
    for (const [name, description, parameters, execute] of botTools(admin, agent, client, linkNativeLineage)) add(name, description, parameters, execute)
    entry.tools.push(...registerBrowserAgentTools(agent, browserAgent))
    const dynamicTools = (await client.call(`${PREFIX}session-tools`, undefined, stop.signal).catch(() => null))?.tools
    if (Array.isArray(dynamicTools)) {
      for (const def of dynamicTools) {
        if (!def?.name || registered.has(def.name)) continue
        registered.add(def.name)
        entry.tools.push(agent.ctx.tools.register({
          name: def.name,
          description: def.description ?? '',
          parameters: def.inputSchema && typeof def.inputSchema === 'object' ? def.inputSchema : { type: 'object', properties: {} },
          output,
          execute: async (args, exec) => {
            if (exec.agent !== agent) throw new Error('foreign agent')
            return client.call(`${PREFIX}session-tools/call`, { name: def.name, arguments: args ?? {} }, exec.signal)
          },
        }))
      }
    }
    entry.task = pump(entry)
    entry.controlTask = entry.inputCancellation ? pumpCancellation(entry) : Promise.resolve()
  }
  // Control must not queue behind delivery recovery, inbox flushing or receipts.
  // Both loops share the session lifetime, but neither awaits the other to run.
  async function pumpCancellation(entry) {
    const { agent, client } = entry
    const signal = AbortSignal.any([stop.signal, entry.stop.signal])
    while (!signal.aborted) {
      if (!runtimeReady) { await sleep(runtimeConfig.pollMs ?? 1000, signal); continue }
      try {
        let after = ''
        do {
          const page = await client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/cancellations?after=${encodeURIComponent(after)}`, undefined, signal)
          for (const control of page.cancellations) {
            const result = typeof agent.cancelInput === 'function'
              ? await agent.cancelInput(control.input_id)
              : await cancelQueuedInput(agent, control.input_id)
            await client.call(`${PREFIX}messages/${encodeURIComponent(control.message_id)}/cancellation/result`, {
              session_id: String(agent.id), input_id: control.input_id, ...result,
            }, signal)
          }
          after = page.next
        } while (after)
      } catch (error) {
        if (!signal.aborted) ctx.logger.warn('Kode input cancellation connection failed: %s', error.message)
      }
      await sleep(runtimeConfig.pollMs ?? 1000, signal)
    }
  }
  const ensureUnarchivedForWake = id => {
    const sessionId = String(id)
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (!registry?.archivedSessionIds?.includes(sessionId) || typeof registry.unarchiveSession !== 'function') return
    return Promise.resolve(registry.unarchiveSession(sessionId)).then(() => {
      const bridge = ctx.get?.('kodeRuntimeBridge') ?? ctx.kodeRuntimeBridge
      if (bridge) {
        bridge.coldStamps?.delete?.(sessionId)
        bridge.dirty = true
      }
    })
  }
  async function pump(entry) {
    const { agent, client } = entry
    const signal = AbortSignal.any([stop.signal, entry.stop.signal])
    while (!signal.aborted) {
      if (!runtimeReady) { await sleep(runtimeConfig.pollMs ?? 1000, signal); continue }
      try {
        const title = sessionTitle(agent)
        if (title !== entry.title && Date.now() >= entry.titleRetryAt) {
          try {
            await client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/title`, { title }, signal)
            entry.title = title
          } catch { entry.titleRetryAt = Date.now() + 30000 }
        }
        await entry.delivery?.recover(signal)
        while (entry.receipts.length) {
          const receipt = entry.receipts[0]
          await client.call(`${PREFIX}messages/${receipt.id}`, receipt.body, signal)
          entry.receipts.shift()
        }
        const pending = await client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/claim${node.queued_messages === true ? "?queued_messages=true" : ""}`, {}, signal)
        for (const message of pending.messages) {
          let status = 'accepted', detail
          try {
            if (message.in_reply_to && entry.readReplies.has(message.id)) {
              await client.call(`${PREFIX}messages/${message.id}`, { session_id: String(agent.id), status: 'accepted' }, signal)
              entry.readReplies.delete(message.id)
              continue
            }
            if (entry.delivery) await entry.delivery.prepare(message, signal)
            if (message.in_reply_to && entry.readReplies.has(message.id)) {
              await client.call(`${PREFIX}messages/${message.id}`, { session_id: String(agent.id), status: 'accepted' }, signal)
              entry.readReplies.delete(message.id)
              continue
            }
            signal.throwIfAborted()
            const peerKey = `${message.source.node_id}/${message.source.session_id}`
            let effectiveMessage = message
            if (!message.in_reply_to) {
              const delegated = entry.delegatedTo.get(peerKey)
              if (delegated) {
                // Subtask forgot in_reply_to: still treat its return message as a reply so the bot reports to the user instead of pinging the subtask again.
                effectiveMessage = { ...message, in_reply_to: delegated.assignmentId, title: message.title || replyMessageTitle(delegated.title) }
                entry.delegatedTo.delete(peerKey)
              } else if (!isKodeNotice(message)) {
                entry.unansweredInbound.set(peerKey, { id: message.id, title: message.title || sessionTitle(agent) })
              }
            } else {
              entry.delegatedTo.delete(peerKey)
            }
            const inputId = entry.delivery ? deliveryInputId(message.id) : randomUUID()
            if (effectiveMessage.in_reply_to) entry.queuedReplies.set(message.id, inputId)
            const input = relayInput(effectiveMessage, inputId)
            wecom?.replyStreams.bindInput(agent.id, effectiveMessage, inputId)
            const unarchiving = ensureUnarchivedForWake(agent.id)
            if (unarchiving) {
              await unarchiving
              signal.throwIfAborted()
            }
            // An active wait can return the reply itself. Leave its inbox copy
            // removable so an ACP restart cannot interrupt that same wait.
            if (message.interrupt !== false && !(message.in_reply_to && entry.activeWaits) && agent.canSteerRelay?.()) agent.steer(input)
            else agent.followup(input)
            // Acceptance is reported only after the inbox has reached persistence listeners.
            if (!entry.delivery) await agent.ctx.parallel('session/flush', agent.session)
          } catch {
            status = 'uncertain'; detail = 'dsh inbox submission outcome is uncertain; no automatic retry'
          }
          if (entry.delivery && status === 'accepted') {
            // On transport failure, recovery inspects the durable input instead of replaying it.
            try {
              await entry.delivery.confirm(message, signal)
              continue
            } catch (error) {
              // Only a known lack of runtime evidence settles as uncertain.
              // Network/flush errors retain recovery ownership, never overwrite
              // a receipt that may already have committed remotely.
              if (!(error instanceof DeliveryEvidenceUnavailable)) throw error
              status = 'uncertain'; detail = error.message
            }
          }
          const body = { session_id: String(agent.id), status, detail }
          entry.receipts.push({ id: message.id, body })
          await client.call(`${PREFIX}messages/${message.id}`, body, signal)
          entry.receipts.shift()
        }
      } catch (e) {
        if (!signal.aborted) ctx.logger.warn('Kode session connection failed: %s', e.message)
      }
      await sleep(runtimeConfig.pollMs ?? 1000, signal)
    }
  }
  ctx.effect(() => async () => {
    stop.abort()
    await Promise.allSettled([...installing.values()].map(entry => entry.task))
    await wakeTask
    if (prunedTokens) await persist().catch(error => ctx.logger.warn('Kode could not save inactive token cleanup: %s', error.message))
    const entries = [...active.values()]; active.clear(); installRetryAt.clear()
    for (const id of [...sessionBrokerGrants.keys()]) revokeSessionBrokerGrants(id)
    for (const entry of entries) disposeEntry(entry)
    await Promise.allSettled(entries.map(async entry => { await Promise.allSettled([entry.task, entry.controlTask]); await entry.client.call(`${PREFIX}sessions/${encodeURIComponent(entry.agent.id)}/offline`, {}) }))
    await saving.catch(() => {})
  }, 'kode.lifetime')
  const safeInstall = agent => install(agent).then(
    () => { installRetryAt.delete(agent.id) },
    error => {
      if (!stop.signal.aborted) {
        installRetryAt.set(agent.id, Date.now() + 5000)
        ctx.logger?.warn?.('Kode session messaging install failed for %s: %s', agent.id, error.message)
      }
    },
  )
  ctx.provide?.('kodeMessagingTools', {
    readCatalog: readSessionCatalog,
    escalateAsk: async (agent, reason) => {
      const client = active.get(agent.id)?.client ?? (tokens[agent.id] ? admin.forSession(tokens[agent.id]) : null)
      if (!client) throw new Error('Background session is missing a scoped messaging client')
      return client.call(PREFIX + 'session-tools/call', { name: 'delegation_ask_escalate', arguments: { reason } }, AbortSignal.timeout(2500))
    },
    digest: (input, signal) => admin.call(PREFIX + 'memory/auto-digest/run', input, signal),
    // The user's own statements take the same host route without a model sample.
    boundary: (input, signal) => admin.call(PREFIX + 'memory/auto-digest/run', input, signal),
    digestSettings: signal => admin.call(PREFIX + 'memory/auto-digest', undefined, signal),
    ensure: async (agent, { signal } = {}) => {
      if (!shouldInstall(agent) || stop.signal.aborted || agent.disposed) return
      if (active.get(agent.id)?.agent === agent) return
      const guard = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000)
      await Promise.race([
        safeInstall(agent),
        new Promise(resolve => {
          if (guard.aborted) return resolve()
          guard.addEventListener('abort', resolve, { once: true })
        }),
      ])
    },
  })
  ctx.on('agent/created', async ({ agent }) => { await safeInstall(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    installRetryAt.delete(agent.id)
    revokeSessionBrokerGrants(String(agent.id))
    const entry = active.get(agent.id)
    if (tokens[agent.id] && (!entry || entry.agent === agent)) scheduleDisposedInactive(agent.id)
    if (!entry || entry.agent !== agent) return
    active.delete(agent.id); disposeEntry(entry)
    void entry.client.call(`${PREFIX}sessions/${encodeURIComponent(agent.id)}/offline`, {}).catch(() => {})
  })
  for (const agent of ctx.agents.list()) await safeInstall(agent)
  // Runtime profiles are independent from messaging; the Kode factory drives native protocols.
  // Minimal/headless Hosts may omit the model and Web capabilities entirely.
  if (runtimeConfig.agentRuntime !== false && ctx.inject) ctx.inject(['llm', 'sessionProjections'], async runtimeCtx => {
    const service = await installAgentRuntime(runtimeCtx, { ...runtimeConfig, backendClient: admin, agentProfilesFile: runtimeConfig.agentProfilesFile ?? join(dirname(stateFile), `agents-${node.node_id}.json`), ...(runtimeConfig.sharedBackendState ? { modelCatalogCacheFile: join(stateDir, 'dsh-model-catalog-cache.json') } : {}) }).catch(error => { console.error('Kode Agent runtime initialization failed:', error.stack); throw error })
    // The hub revision only changes when native plugins are toggled; reading
    // the workbench document on every model-catalog lookup adds a serial
    // dependency to the startup path and churns the catalog cache key.
    let revision = { value: 0, at: 0 }
    service.adapter.extensionRevision = async () => {
      if (Date.now() - revision.at < 5000) return revision.value
      const value = (await hub.read()).revision
      // Direct bridge changes (including migrations) bypass the Host API.
      // Detect them on reuse without scheduling an idle polling timer.
      if (revision.at && value !== revision.value) await service.adapter.invalidateExtensions()
      revision = { value, at: Date.now() }
      return revision.value
    }
    const resolveProfile = service.adapter.resolveProfile
    const baseInvalidateExtensions = service.adapter.invalidateExtensions?.bind(service.adapter)
    if (baseInvalidateExtensions) {
      service.adapter.invalidateExtensions = async (...args) => {
        const result = await baseInvalidateExtensions(...args)
        for (const id of [...(result?.closed ?? []), ...(result?.stale ?? [])]) {
          revokeSessionBrokerGrants(String(id))
        }
        return result
      }
    }
    service.adapter.overlayContext = agent => hub.context(agent, service.profiles.binding(agent.id)?.threadId)
    service.adapter.resolveProfile = async (profile, agent) => {
      const threadId = agent ? service.profiles.binding(agent.id)?.threadId : undefined
      const context = agent ? await service.adapter.overlayContext(agent) : profile.overlayContext
      const baseProfile = await resolveProfile(profile, agent)
      const shouldReadCatalog = Boolean(agent?.id && context?.botId && (context.child || active.has(agent.id) || tokens[agent.id]))
      const parentGrantsByServer = agent && context?.child
        ? await ensureDirectParentGrantsByServer(agent, {
            sessionBrokerGrants,
            pendingParentMints,
            lookupParentAgent: id => active.get(id)?.agent ?? runtimeCtx.agents?.get?.(id) ?? ctx.agents?.get?.(id),
            resolveOverlayContext: parentAgent => service.adapter.overlayContext(parentAgent),
            resolveParentBaseProfile: async parentAgent => {
              const bound = service.profiles.binding(parentAgent.id)?.profile
              return bound ? resolveProfile(bound, parentAgent) : undefined
            },
            hub,
            backend: admin,
            readBotConnectors,
            readSessionCatalog: id => readSessionCatalog(id, AbortSignal.timeout(2000)),
            logger: ctx.logger,
          })
        : undefined
      return resolveHostNativeProfile({
        hub,
        backend: admin,
        baseProfile,
        agent,
        profile,
        threadId,
        overlayContext: context,
        readBotConnectors,
        readSessionCatalog: shouldReadCatalog
          ? id => readSessionCatalog(id, AbortSignal.timeout(2000))
          : undefined,
        parentGrantsByServer,
        onBrokerGrantsMinted: agent?.id
          ? minted => {
              const key = String(agent.id)
              revokeSessionBrokerGrants(key)
              if (minted && (minted.grantIds?.length || minted.blockedServers?.size || minted.grantsByServer instanceof Map)) {
                sessionBrokerGrants.set(key, {
                  ...minted,
                  child: Boolean(context?.child),
                })
              }
            }
          : undefined,
        logger: ctx.logger,
      })
    }
    service.adapter.resetExtensionRevision = () => { revision.at = 0 }
    service.adapter.syncExtensionRevision = value => { if (Number.isFinite(value)) revision = { value, at: Date.now() } }
    service.refreshBotOverlays = botId => {
      invalidateBotConnectors()
      return service.adapter.invalidateExtensions(botId)
    }
    runtimeReady = true
    if (runtimeConfig.sharedBackendState) {
      runtimeCtx.effect(() => {
        let stopped = false
        // Stagger cold local-model probing past initial paint and quota warmup,
        // and skip probing altogether when the disk-backed warm cache already has models.
        const timer = setTimeout(() => {
          if (stopped) return
          const profile = service.profiles.usesSharedRegistry
            ? service.profiles.defaultLaunchProfile?.()
            : service.profiles.list?.().find(p => p.id === service.profiles.defaultProfileId)
          if (!profile || profile.type === 'dsh' || !service.hasRuntime?.(profile.type)) return
          const route = profileRoute(profile.id)
          const hint = service.profiles.defaultModelFor?.(profile.id)?.model ?? profile.defaultModel
          void Promise.resolve(service.adapter.warmModels?.(route, profile, hint))
            .then(warm => {
              if (stopped || (Array.isArray(warm) && warm.length > 0)) return
              return service.adapter.listModels?.(route, profile, hint)
            })
            .catch(() => {})
        }, 8000)
        timer.unref?.()
        return () => { stopped = true; clearTimeout(timer) }
      }, 'kode.agent-model-warmup')
    }
    runtimeCtx.inject(['webServer', 'connection', 'agentDefaultModel'], async webCtx => {
      const { registerAgentApi } = await import('./agent-api.js')
      webCtx.effect(() => registerAgentHubApi(webCtx, { hub, backend: admin, service }), 'kode.agent-hub-api')
      webCtx.effect(() => registerOnboarding(webCtx, admin, service), 'kode.onboarding')
      webCtx.effect(() => registerAgentApi(webCtx, service), 'kode.agent-api')
      if (service.appearance) {
        const { registerAvatarApi, registerInterfacePreferencesApi } = await import('./session-appearance.js')
        webCtx.effect(() => registerAvatarApi(webCtx, service.appearance), 'kode.avatar-api')
        webCtx.effect(() => registerInterfacePreferencesApi(webCtx, service.appearance), 'kode.interface-preferences-api')
      }
      webCtx.inject(['sessionController', 'kodeNativeFactory'], async scope => {
        await scope.kodeNativeFactory.ready
        const { installRestartResume } = await import('./restart-resume.js')
        await installRestartResume(scope, admin, `${stateFile}.restart.json`)
      })
      if (runtimeConfig.sharedBackendState) webCtx.inject(['sessionController'], sessionCtx => sessionCtx.effect(() => {
        const lifetime = new AbortController()
        const task = import('./workbench-import.js').then(({ syncNativeTabs }) => syncNativeTabs(sessionCtx.sessionController, admin, service.profiles, lifetime.signal))
          .catch(error => { if (!lifetime.signal.aborted) ctx.logger.warn('Kode native session catalog sync failed: %s', error.message) })
        return async () => { lifetime.abort(); await task }
      }, 'kode.native-catalog-sync'))
    })
  })
  // Resume through the public Session controller: it restores the recorded preset,
  // model selection, persistence ownership and archive admission policy.
  if (resumeInactive) wakeTask = Promise.all([wakeInactive(), wakeFromEvents()])
  function takeInactive(now) {
    let selected, due = Infinity
    for (let tier = 0; tier < inactiveQueues.length; tier++) {
      const first = inactiveQueues[tier].entries().next().value
      if (!first || first[1] > now || first[1] >= due) continue
      selected = { id: first[0], tier }
      due = first[1]
    }
    if (selected) inactiveQueues[selected.tier].delete(selected.id)
    return selected
  }
  function canWake(id) {
    return !stop.signal.aborted && tokens[id] && !active.has(id) && !installing.has(id) && !ctx.agents.get(id)
  }
  function probeInactive(id, tier, controller) {
    if (!canWake(id)) return
    const running = inactiveProbes.get(id)
    if (running) return running
    removeInactive(id)
    const task = resumeSession(id, tier, controller).finally(() => inactiveProbes.delete(id))
    inactiveProbes.set(id, task)
    return task
  }
  async function resumeSession(id, tier, controller) {
    const token = tokens[id]
    const current = () => canWake(id) && tokens[id] === token
    const nextTier = tier >= ORPHAN_INACTIVE_TIER ? ORPHAN_INACTIVE_TIER : Math.min(tier + 1, ACTIVE_INACTIVE_MAX_TIER)
    const backoff = () => { if (current()) scheduleInactive(id, nextTier) }
    let pending
    try {
      pending = await admin.forSession(token).call(`${PREFIX}sessions/${encodeURIComponent(id)}/pending`, undefined, stop.signal)
    } catch (error) {
      if (!current()) return
      // An unmatched route also returns 404. Only prune a definitive owner
      // rejection or an explicit missing session response from the backend.
      if ((error.status === 401 && error.message === 'kode backend (401): unauthorized')
        || (error.status === 403 && error.message === 'kode backend (403): foreign session')
        || (error.status === 404 && /^kode backend \(404\): (unknown session|session not found|session deleted)$/.test(error.message))) {
        pruneInactiveToken(id)
      } else backoff()
      return
    }
    if (!current()) return
    if (!pending?.pending) {
      const status = await classifyOrphanToken(id, controller)
      if (!current()) return
      if (status && typeof status === 'object' && status.orphan) {
        const prev = orphanState.get(id)
        const strikes = !prev?.strikes ? 1 : (status.snapshotAt > prev.snapshotAt ? prev.strikes + 1 : prev.strikes)
        if (strikes >= ORPHAN_PRUNE_STRIKES) {
          pruneInactiveToken(id)
          return
        }
        orphanState.set(id, { ...prev, strikes, snapshotAt: status.snapshotAt })
        scheduleInactive(id, ORPHAN_INACTIVE_TIER)
        return
      }
      backoff()
      return
    }
    try {
      await ensureUnarchivedForWake(id)
      if (!current()) return
      // resolveAgent has no cancellation argument. Stop waiting on teardown.
      let aborted
      const cancelled = new Promise(resolve => {
        aborted = () => resolve(undefined)
        stop.signal.addEventListener('abort', aborted, { once: true })
      })
      let result
      try { result = await Promise.race([controller.resolveAgent(id), cancelled]) }
      finally { stop.signal.removeEventListener('abort', aborted) }
      if (stop.signal.aborted) return
      if (!result?.agent) {
        throw Object.assign(
          new Error(result?.error?.message ?? 'Session controller did not return an agent'),
          result?.error?.code ? { code: result.error.code } : {},
        )
      }
      orphanState.delete(id)
      await install(result.agent)
    } catch (error) {
      if (stop.signal.aborted) return
      if ((error?.code === 'session/not-found' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') && !isArchivedSession(id)) {
        const status = await classifyOrphanToken(id, controller)
        if (!current()) return
        if (status && typeof status === 'object' && status.orphan) {
          pruneInactiveToken(id)
          ctx.logger.warn('Kode pruned missing inactive session token %s: %s', id, error.message)
          return
        }
        const prev = orphanState.get(id)
        const missingStrikes = (prev?.missingStrikes ?? 0) + 1
        if (missingStrikes >= ORPHAN_PRUNE_STRIKES) {
          pruneInactiveToken(id)
          ctx.logger.warn('Kode pruned missing inactive session token %s: %s', id, error.message)
          return
        }
        orphanState.set(id, { ...prev, missingStrikes })
        scheduleInactive(id, ORPHAN_INACTIVE_TIER)
        ctx.logger.warn('Kode could not resume session %s: %s', id, error.message)
        return
      }
      backoff()
      ctx.logger.warn('Kode could not resume session %s: %s', id, error.message)
    }
  }
  async function wakeInactive() {
    while (!stop.signal.aborted) {
      for (const liveAgent of ctx.agents.list()) {
        if (stop.signal.aborted) return
        if (!shouldInstall(liveAgent) || liveAgent.disposed) continue
        if (active.get(liveAgent.id)?.agent === liveAgent) continue
        if (Date.now() < (installRetryAt.get(liveAgent.id) ?? 0)) continue
        await safeInstall(liveAgent)
      }
      // Services mount independently; the Web Session controller can become
      // available after this plugin has finished starting.
      const controller = ctx.get('sessionController')
      if (controller && runtimeReady) {
        const now = Date.now()
        let remaining = INACTIVE_POLL_BUDGET
        const worker = async () => {
          while (!stop.signal.aborted && remaining-- > 0) {
            const next = takeInactive(now)
            if (!next) return
            await probeInactive(next.id, next.tier, controller)
          }
        }
        // Leave one probe slot for freshly received messages.
        await Promise.all([worker(), worker(), worker()])
      }
      if (prunedTokens) {
        prunedTokens = false
        try {
          await persist()
        } catch (error) {
          prunedTokens = true
          ctx.logger.warn('Kode could not save inactive token cleanup: %s', error.message)
        }
      }
      await sleep(resumePollMs, stop.signal)
    }
  }
  async function wakeFromEvents() {
    let cursor = node.event_cursor
    if (!Number.isSafeInteger(cursor) || cursor < 0) return
    while (!stop.signal.aborted) {
      const controller = ctx.get('sessionController')
      if (controller && runtimeReady) {
        try {
          const page = await admin.call(`${PREFIX}events?after=${cursor}&wait=10`, undefined, stop.signal)
          if (!Array.isArray(page?.events) || !Number.isSafeInteger(page.cursor)) return
          const ids = new Set(page.events.filter(({ message }) => message?.status === 'received'
            && message.target?.node_id === node.node_id).map(({ message }) => message.target.session_id))
          for (const id of ids) {
            const running = inactiveProbes.get(id)
            if (running) await running
            // A background probe could have read the inbox just before this event.
            if (canWake(id)) await probeInactive(id, 0, controller)
          }
          const next = page.latest_seq === 0 && !page.events.length ? 0 : page.cursor
          if (next > cursor || next === 0 && cursor > 0) { cursor = next; continue }
        } catch (error) {
          if (error.status === 404) return
        }
      }
      await sleep(resumePollMs, stop.signal)
    }
  }
}

export async function cancelQueuedInput(agent, inputId) {
  if (inputId && agent.session && agent.ctx?.parallel && agent.inbox?.remove?.(inputId)) {
    await agent.ctx.parallel('session/flush', agent.session)
    return { state: 'queued_removed' }
  }
  return { state: 'cancel_unconfirmed', reason: 'runtime_unsupported' }
}
