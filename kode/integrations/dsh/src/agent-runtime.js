import { backgroundAskMessage, delegationAskPolicy, rememberDelegationAskPolicy } from './runtime-interactions.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { symbols } from '@deepseek-ai/cordis'
import { botSkillCommands, botSkillTool, readBotSkill } from './bot-capabilities.js'
import { readParentEvents } from './session-fork.js'
import { DigestQueue } from './auto-digest.js'
import { requiresCliLogin } from './cli-access.js'
import { CatalogDiscovery } from './catalog-discovery.js'
import { isModelCatalogDeferred, modelCatalogNextAt } from './startup-priority.js'
import { firstTaskTitle, namingInstruction, nameSessionTool, sampleCliTitle } from './native-session-title.js'
import { isSessionClear } from './session-clear.js'
import { asyncQuestion } from './codex-async-question.js'
import { isNativeStreamingDelta } from './native-streaming-delta.js'
/** Native CLI protocols and model discovery; the Kode driver owns inbox scheduling and the shell renders canonical events. */
import { nativeSubagentRecord } from './native-subagents.js'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, rename, readdir, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AgentProfiles, DEFAULT_ACP_STARTUP_TIMEOUT_MS, profileRevision, profileRoute } from './agent-profiles.js'
import { refreshIsolatedAgentHomeIfActive } from './agent-session-isolation.js'
import { createNativeSession } from './native-session.js'
import { agentDefaults, builtinProfiles } from './agent-defaults.js'
import { appendPluginRecord } from './session-store-compat.js'
import { z } from 'zod'
import { BackendAgentProfiles } from './backend-state.js'
import { kodeMcpCommandFingerprint, kodeToolFingerprint } from './session-tool-name.js'
import { nativeToolDescriptor, executeNativeTool, nativeToolContent } from './native-tools.js'
import { mountNativeCommands } from './native-commands.js'
import { humanInput, terminalOnlyCommands } from './native-commands.js'
import { pendingShellContext } from './native-shell.js'
import { classifyCommands } from './command-skills.js'
import { branchHistoryInput, claudeHistoryBoundary, editedHistoryInput, latestHistoryEdit, nativeHistoryBoundary, pendingInitialInputs, rejectedLegacyHistory, switchedAgentHistoryInput } from './history-edit.js'
import { forkHistoryInput, isParentStillAtBoundary } from './session-fork.js'
import { nativeInput } from './native-input.js'
import { SessionAppearance } from './session-appearance.js'
import { fastPreference, withModelVariantFast } from './model-fast.js'
import { cursorModelVariant } from './model-alias.js'
import { modelSwitchInput } from './model-switch.js'
import { botSkillCommandInput, botSkillInput, delegationTriggerInput, shouldReadDelegationTrigger, shouldReadTaskBoard, stripTaskBoardInput, taskBoardInput } from './delegation-trigger.js'
import { autoRecallEvent, memoryEvent, memoryPromptInput, memoryLanguageInstruction, requestsMemory, compactBoundary, appendMemoryReminder, missedProposal } from './memory-prompt.js'
import { extractTaskKeywords, inferCurrentPath, maybeAutoRecall, relayTitle, rememberToolHits } from './memory-keywords.js'

export { profileRoute } from './agent-profiles.js'
export { nativeToolDescriptor } from './native-tools.js'

const catalogEnumeration = new AsyncLocalStorage()
const CATALOG_FAILURE_CACHE_MS = 30_000
export const inCatalogEnumeration = () => catalogEnumeration.getStore() === true
export const runInCatalogEnumeration = fn => catalogEnumeration.run(true, fn)

/**
 * Mark `ModelController.catalog()` enumerations via AsyncLocalStorage so
 * `AgentRuntimeAdapter.resolveModel()` reuses the provider's warm catalog
 * instead of spawning one exact ACP CLI probe per listed model (100+ concurrent
 * subprocesses on a multi-profile host). Direct `resolveCallConfig` / single
 * model selections outside `catalog()` keep full exact probing.
 */
export function installModelCatalogGuard(modelController) {
  const owner = modelController?.[symbols.original] ?? modelController
  if (!owner || typeof owner.catalog !== 'function') return () => {}
  const original = owner.catalog
  if (original.__kodeCatalogGuarded) return () => {}
  const hadOwn = Object.prototype.hasOwnProperty.call(owner, 'catalog')
  const wrapped = function guardedModelCatalog(...args) {
    return runInCatalogEnumeration(() => original.apply(this, args))
  }
  wrapped.__kodeCatalogGuarded = true
  owner.catalog = wrapped
  return () => {
    if (owner.catalog !== wrapped) return
    if (hadOwn) owner.catalog = original
    else delete owner.catalog
  }
}
function codexFastCapability(model) {
  const rows = Array.isArray(model.serviceTiers) ? model.serviceTiers : []
  const additional = Array.isArray(model.additionalSpeedTiers) ? model.additionalSpeedTiers : []
  const fastRow = rows.find(row => {
    const id = typeof row === 'string' ? row : row.id ?? row.serviceTier, name = typeof row === 'string' ? row : row.name
    return id === 'fast' || name?.toLowerCase() === 'fast' || additional.includes(id)
  })
  const tier = fastRow ? typeof fastRow === 'string' ? fastRow : fastRow.id ?? fastRow.serviceTier : additional.includes('fast') ? 'fast' : undefined
  if (!tier) return undefined
  const defaultTier = typeof model.defaultServiceTier === 'string' ? model.defaultServiceTier : model.defaultServiceTier?.serviceTier
  return { transport: 'service-tier', tier, standardTier: 'default', defaultEnabled: defaultTier === tier || defaultTier === 'fast' }
}
const MODEL_CATALOG_DISK_TTL_MS = 24 * 60 * 60_000
const MAX_DISK_MODEL_CATALOGS = 32
const callIdPart = id => String(id).replace(/[%:\r\n]/g, encodeURIComponent)
// ACP bounds each RPC separately. An outer probe deadline must leave room
// for both initialize and session setup, plus ordinary discovery requests.
const probeTimeout = (profile, ordinaryMs) => profile.type === 'codex' || profile.protocol === 'codex'
  ? ordinaryMs : Math.min(2_147_483_647, 2 * (profile.startupTimeoutMs ?? DEFAULT_ACP_STARTUP_TIMEOUT_MS) + ordinaryMs)

export function resolveEffectiveMemoryConfig(settings, catalog) {
  const mc = catalog?.memoryConfig
  const globalEnabled = settings?.memory_enabled !== false
  const enabled = typeof mc?.enabled === 'boolean' ? mc.enabled : globalEnabled
  const autoRecall = !enabled
    ? false
    : typeof mc?.autoRecall === 'boolean'
      ? mc.autoRecall
      : enabled
  const defaultScope = typeof mc?.defaultScope === 'string' && mc.defaultScope.trim() ? mc.defaultScope.trim() : null
  const rawBotId = typeof mc?.botId === 'string' && mc.botId.trim()
    ? mc.botId.trim()
    : (typeof catalog?.botId === 'string' && catalog.botId.trim() ? catalog.botId.trim() : null)
  return { enabled, autoRecall, defaultScope, botId: rawBotId }
}

export class AgentRuntimeAdapter {
  constructor(ctx, profiles, { recordNative = (session, data) => appendPluginRecord(session, 'plugin:kode/native-event', data), resolveProfile = async profile => profile, onThread = async () => {}, integrationSettings = async () => undefined, sessionToolsCatalog = async () => undefined, modelCatalogCacheFile, modelCatalogDiskTtlMs = MODEL_CATALOG_DISK_TTL_MS, modelCatalogRefreshDelayMs = 3000 } = {}) {
    this.ctx = ctx; this.profiles = profiles; this.live = new Map(); this.busy = new Set(); this.catalogs = new Map(); this.positions = new WeakMap(); this.stop = new AbortController(); this.probes = new Set(); this.titleUpdates = new Map()
    this.catalogDiscovery = new CatalogDiscovery()
    this.recordNative = recordNative
    this.resolveProfile = resolveProfile
    this.onThread = onThread
    this.integrationSettings = integrationSettings
    this.digests = new DigestQueue()
    this.sessionToolsCatalog = sessionToolsCatalog
    this.modelCatalogCacheFile = modelCatalogCacheFile
    this.modelCatalogDiskTtlMs = modelCatalogDiskTtlMs
    this.modelCatalogRefreshDelayMs = modelCatalogRefreshDelayMs
    this.diskCatalog = new Map()
    this.diskCatalogLoaded = null
    this.diskCatalogSaving = Promise.resolve()
    this.refreshingCatalogs = new Set()
    this.deferredCatalogs = new Set()
    this.catalogFailures = new Map()
    this.refreshTimers = new Set()
    this.retiredProviders = new Set()
    // Titles may arrive before a native thread has its first durable turn.
    const pendingTitles = new Map()
    ctx.on?.('session/event', (session, event) => {
      const binding = this.profiles.binding?.(session.id)
      if (event.type === 'session/title' && binding && binding.profile.type !== 'dsh' && event.data.source?.kind !== 'fallback') {
        pendingTitles.set(session.id, event.data.title)
      }
      if ((event.type === 'session/title' || event.type === 'turn/end') && binding?.threadId && pendingTitles.has(session.id)) {
        const title = pendingTitles.get(session.id)
        const agent = this.ctx.agents?.get(session.id) ?? { id: session.id, session }
        const update = (this.titleUpdates.get(session.id) ?? Promise.resolve())
          .then(async () => {
            if (pendingTitles.get(session.id) !== title) return
            if (await this.onThread(agent, title) !== false && pendingTitles.get(session.id) === title) pendingTitles.delete(session.id)
          })
          .catch(error => this.ctx.logger.warn('Native title synchronization failed: %s', error.message))
        this.titleUpdates.set(session.id, update)
        void update.then(() => { if (this.titleUpdates.get(session.id) === update) this.titleUpdates.delete(session.id) })
      }
      if (!binding) {
        if (event.type === 'turn/start') this.digests.active(session.id)
        if (event.type === 'turn/end' && event.data.reason?.kind === 'completed') {
          void this.scheduleHarnessDigest(session, event).catch(() => {})
        }
        if (event.type === 'compaction/end') this.digests.compact(session.id, this.ctx.get?.('kodeMessagingTools'))
      }
      if (event.type === 'step/start') this.positions.set(session, { turn: event.data.turn, step: event.data.step })
      if (event.type === 'step/end' || event.type === 'turn/end') this.positions.delete(session)
    })
  }
  async scheduleHarnessDigest(session, event) {
    const agent = this.ctx.agents?.get?.(session.id)
    if (!agent || agent.isKodeNativeAgent || session.header.parentSession
      || session.header.origin === 'subagent' || session.header.delegationDepth > 0) return
    const lifetime = this.stop.signal
    const catalog = await this.sessionToolsCatalog(agent, AbortSignal.any([lifetime, AbortSignal.timeout(2500)]))
    if (!catalog?.memoryConfig?.enabled || !catalog.memoryConfig.auto_digest?.enabled) return this.digests.drop(session.id)
    if (this.ctx.agents.get(session.id) !== agent || lifetime.aborted) return
    const events = session.snapshotEvents()
    const lastTurnEnd = events.findLast(row => row.type === 'turn/end')
    if (lastTurnEnd?.seq !== event.seq) return
    const start = events.findLastIndex(row => row.seq < event.seq && row.type === 'turn/end')
    const rows = events.slice(start + 1).filter(row => row.seq <= event.seq)
    const messages = rows.filter(row => row.type === 'user/message').map(row => row.data)
    const conclusion = rows.findLast(row => row.type === 'assistant/message')?.data.message.content
      .filter(part => part.type === 'text').map(part => part.text).join(' ') ?? ''
    this.scheduleDigest(agent, { profile: { id: 'dsh', type: 'dsh' }, messages, conclusion, events: rows, missedProposal: missedProposal(requestsMemory(messages), rows) }, catalog)
  }
  scheduleDigest(agent, turn, catalog) {
    this.digests.schedule({
      agent, ...turn, config: catalog.memoryConfig.auto_digest, botId: catalog.botId,
      service: this.ctx.get?.('kodeMessagingTools'), lifetime: this.stop.signal, profiles: this.profiles.list(),
      record: async data => {
        appendPluginRecord(agent.session, 'plugin:kode/auto-digest', data)
        await this.ctx.sessions.flush(agent.session)
      },
      readChild: async (id, signal) => {
        const live = this.ctx.sessions?.get?.(id)
        if (live) return { events: live.snapshotEvents(), cwd: live.header.cwd }
        const persistence = this.ctx.get?.('sessionPersistence')
        const record = await persistence?.stat?.(id, { signal })
        const events = await readParentEvents(this.ctx, id, signal)
        if (events) return { events, cwd: record?.header.cwd }
      },
    })
  }
  profile(provider) {
    const id = provider.slice('kode-agent-'.length)
    const profile = this.profiles.list().find(p => p.id === id) ?? Object.values(this.profiles.bindings).find(b => b.profile.id === id)?.profile
    if (!profile) throw new Error('unknown Agent configuration')
    return profile
  }
  providerInfo(provider) { return { id: provider, name: this.profile(provider).name } }
  providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 } }
  imageRequestPricing() {}
  imageRequestTarget(_provider, _model, image) { return { width: image.width, height: image.height, maxBytes: image.bytes } }
  async resolveModel(provider, model) {
    // The harness validates controls before stream(), so it needs the selected
    // model's actual choices, not another model's defaults. During whole-catalog
    // enumeration (`POST /api/models/catalog`), reuse the provider's generic
    // catalog instead of spawning an exact ACP CLI probe per listed model.
    const profile = this.profile(provider)
    const models = inCatalogEnumeration()
      ? await this.listModels(provider)
      : await this.listModels(provider, profile, model, true)
    const listed = models.find(row => row.id === model)
    // Native harnesses own model routing (including aliases and image tools).
    // Missing/stale outer model metadata must not block a supported input type.
    const acceptsImages = profile.type === 'codex' || profile.protocol === 'codex' || profile.type === 'claude' || models.some(row => row.inputModalities?.includes('image'))
    return { ...(listed ?? { provider, id: model, name: model }), inputModalities: acceptsImages ? ['text', 'image'] : listed?.inputModalities ?? ['text'] }
  }
  async prepareCall() {
    // The native driver calls stream directly. The ordinary harness loop calls
    // prepareCall before admitting its system prompt, including restores that
    // bypass our factory router during startup or service replacement.
    throw new Error('Kode 原生 Agent 会话被普通 dsh 执行器接管，已在写入系统提示前停止。请等待原生执行器就绪后重新打开会话。')
  }
  invalidateModels(provider) {
    // Remember the removal until the disk write lands: a merge with the old
    // on-disk file must not resurrect an explicitly invalidated catalog.
    this.retiredProviders.add(provider)
    this.catalogFailures.delete(provider)
    for (const key of this.catalogs.keys()) if (key === provider || key.startsWith(`${provider}:`)) this.catalogs.delete(key)
    let changed = false
    for (const key of this.diskCatalog.keys()) {
      if (key === provider || key.startsWith(`${provider}:`)) { this.diskCatalog.delete(key); changed = true }
    }
    if (changed) this.persistDiskCatalog()
    this.catalogsChanged(provider)
  }
  /** Called after a catalog is dropped or replaced by a fresh probe. Saved
   *  model routes are re-checked against it; see delegation-route-audit.js. */
  catalogsChanged(provider) { try { this.onCatalogsChanged?.(provider) } catch (error) { this.ctx.logger?.warn?.('Kode model catalog change listener failed: %s', error.message) } }
  /** What one Agent advertises right now, skipping every cache. A model or
   *  reasoning effort being saved for later use must be checked against this,
   *  not against a catalog that may be a day old on disk. */
  async freshModels(provider, profileOverride, modelHint) {
    const profile = profileOverride ?? this.profile(provider)
    this.stop.signal.throwIfAborted()
    const entry = this.probeCatalog(this.catalogKey(provider, profile, await this.extensionRevision?.() ?? 0, modelHint), provider, profile, process.cwd(), modelHint, { mergeCachedControls: false })
    return (await entry.models).models
  }
  modelControlsUnprobed(profile, models, modelHint, selectedModelOnly) {
    if (!modelHint || modelHint === 'default' || !Array.isArray(models) || !models.length) return false
    const hasControls = row => Boolean(row?.reasoningEfforts?.length || row?.fastCapability || row?.modelConfigOptions?.length)
    const partial = selectedModelOnly ?? (profile?.type !== 'codex' && profile?.protocol !== 'codex'
      && models.some(row => row.controlsProbed === false || (row.controlsProbed === undefined && !hasControls(row))))
    if (!partial) return false
    const normalize = value => String(value ?? '').trim().toLocaleLowerCase()
    const variant = profile?.type === 'cursor' ? cursorModelVariant(modelHint)?.model : undefined
    const targets = [modelHint, ...(variant ? [variant] : [])]
    const selected = models.find(row => targets.some(t => row.id === t || row.aliases?.includes(t)))
      ?? models.find(row => targets.some(t => [row.id, row.name, ...(row.aliases ?? [])].some(v => v != null && normalize(v) === normalize(t))))
    if (!selected) return profile?.type === 'claude'
    if (typeof selected.controlsProbed === 'boolean') return !selected.controlsProbed
    if (hasControls(selected)) return false
    return !selected.isDefault || models.some(other => other.id !== selected.id && hasControls(other))
  }
  mergeProbedModelControls(previous, next) {
    if (!Array.isArray(previous) || !previous.length || !Array.isArray(next)) return next
    const hasControls = row => Boolean(row?.reasoningEfforts?.length || row?.fastCapability || row?.modelConfigOptions?.length)
    const byId = new Map(previous.filter(row => row?.controlsProbed === true || (row?.controlsProbed === undefined && hasControls(row))).map(row => [row.id, row]))
    if (!byId.size) return next
    return next.map(row => {
      if (row.controlsProbed !== false) return row
      const prior = byId.get(row.id)
      if (!prior) return row
      return {
        ...row, controlsProbed: true,
        reasoningEfforts: prior.reasoningEfforts ?? row.reasoningEfforts,
        ...(prior.defaultReasoningEffort ? { defaultReasoningEffort: prior.defaultReasoningEffort } : {}),
        ...(prior.fastCapability ? { fastCapability: prior.fastCapability } : {}),
        ...(prior.modelConfigOptions?.length ? { modelConfigOptions: prior.modelConfigOptions } : {}),
        ...(prior.aliases?.length && !row.aliases?.length ? { aliases: prior.aliases } : {}),
      }
    })
  }
  /** The advertised model list does not depend on the model hint; the hint
   *  only selects which reasoning efforts ACP reports. Treat every key with
   *  the same provider/profile/revision prefix as one catalog family. */
  catalogFamily(key) { return key.slice(0, key.lastIndexOf(':') + 1) }
  familyCatalog(prefix) {
    return this.catalogs.get(prefix) ?? [...this.catalogs].find(([key]) => key.startsWith(prefix))?.[1]
  }
  isRetired(key) { return [...this.retiredProviders].some(provider => key === provider || key.startsWith(`${provider}:`)) }
  familyEntry(map, prefix) {
    let best = null
    for (const [key, row] of map) {
      if (!key.startsWith(prefix) || !row || !Array.isArray(row.models) || !row.models.length) continue
      if (!Number.isFinite(row.savedAt) || Date.now() - row.savedAt >= this.modelCatalogDiskTtlMs) continue
      if (!best || (row.savedAt ?? 0) > (best.savedAt ?? 0)) best = row
    }
    return best
  }
  /** Old cache files can hold dozens of hint variants of one identical model
   *  list; keep only the newest entry of each provider family. */
  keepNewestFamily(map, key, row) {
    const family = this.catalogFamily(key)
    for (const existing of map.keys()) {
      if (existing === key || !existing.startsWith(family)) continue
      if ((map.get(existing)?.savedAt ?? 0) > (row.savedAt ?? 0)) return false
      map.delete(existing)
    }
    map.set(key, row)
    return true
  }
  async mergeDiskEntries(data) {
    if (data?.version !== 1 || !data.entries || typeof data.entries !== 'object') return
    for (const [key, row] of Object.entries(data.entries)) {
      if (this.isRetired(key)) continue
      if (!row || !Number.isFinite(row.savedAt) || Date.now() - row.savedAt >= this.modelCatalogDiskTtlMs || !Array.isArray(row.models) || !row.models.length) continue
      const previous = this.diskCatalog.get(key)
      if (!previous || row.savedAt >= previous.savedAt) this.keepNewestFamily(this.diskCatalog, key, row)
    }
  }
  async loadDiskCatalog() {
    if (!this.modelCatalogCacheFile) return
    return this.diskCatalogLoaded ??= (async () => {
      // A killed launcher can leave half-written pid tmp files. Merge the
      // recent ones back, then retire all of them before the next write.
      let names = []
      try { names = await readdir(dirname(this.modelCatalogCacheFile)) } catch { return }
      const prefix = `${this.modelCatalogCacheFile.split('/').at(-1)}.`
      for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
        const path = `${dirname(this.modelCatalogCacheFile)}/${name}`
        const age = await stat(path).then(row => Date.now() - row.mtimeMs, () => Infinity)
        if (age < 60_000) continue // another live launcher may still be writing
        try { await this.mergeDiskEntries(JSON.parse(await readFile(path, 'utf8'))) } catch {}
        await rm(path, { force: true }).catch(() => {})
      }
      try { await this.mergeDiskEntries(JSON.parse(await readFile(this.modelCatalogCacheFile, 'utf8'))) } catch {}
    })()
  }
  async persistDiskCatalog() {
    if (!this.modelCatalogCacheFile) return
    const snapshot = Object.fromEntries(this.diskCatalog)
    this.diskCatalogSaving = this.diskCatalogSaving.then(async () => {
      await mkdir(dirname(this.modelCatalogCacheFile), { recursive: true, mode: 0o700 })
      // Another process may have written a newer catalog; merge before the
      // atomic rename instead of clobbering its entries.
      const onDisk = await readFile(this.modelCatalogCacheFile, 'utf8').then(text => JSON.parse(text)).catch(() => null)
      if (onDisk?.entries && typeof onDisk.entries === 'object') {
        const merged = new Map(Object.entries(snapshot))
        for (const [key, row] of Object.entries(onDisk.entries)) {
          if (this.isRetired(key)) continue
          if (!row || !Array.isArray(row.models) || !row.models.length || !Number.isFinite(row.savedAt)) continue
          if (Date.now() - row.savedAt >= this.modelCatalogDiskTtlMs) continue
          const previous = merged.get(key)
          if (!previous || row.savedAt >= previous.savedAt) this.keepNewestFamily(merged, key, row)
        }
        for (const key of Object.keys(snapshot)) delete snapshot[key]
        Object.assign(snapshot, Object.fromEntries(merged))
      }
      const tmp = `${this.modelCatalogCacheFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({ version: 1, entries: snapshot }), { mode: 0o600 })
      await rename(tmp, this.modelCatalogCacheFile)
    }).catch(() => {})
  }
  saveDiskCatalogEntry(key, row) {
    if (!this.modelCatalogCacheFile || !Array.isArray(row?.models) || !row.models.length) return
    // One entry per provider family; hint variants would fill the cache limit.
    this.retiredProviders.delete(key.slice(0, key.indexOf(':')))
    const family = this.catalogFamily(key)
    const prior = row.selectedModelOnly ? this.familyEntry(this.diskCatalog, family)?.models : undefined
    const models = prior ? this.mergeProbedModelControls(prior, row.models) : row.models
    for (const existing of this.diskCatalog.keys()) if (existing.startsWith(family)) this.diskCatalog.delete(existing)
    this.diskCatalog.set(key, { ...row, models, savedAt: Date.now() })
    while (this.diskCatalog.size > MAX_DISK_MODEL_CATALOGS) this.diskCatalog.delete(this.diskCatalog.keys().next().value)
    void this.persistDiskCatalog()
  }
  /** Discovery shares a family key. Reserve hint-specific entries for ACP
   * controls that the shared catalog could not describe. */
  catalogKey(provider, profile, extensionRevision, modelHint) {
    const revision = profile.type === 'cursor' ? `${extensionRevision}.parameterized-v2` : extensionRevision
    const hint = profile.type === 'codex' || profile.protocol === 'codex' ? '' : modelHint ?? ''
    const ctx = profile.overlayContext
    const scope = ctx ? `:${ctx.botId}:${ctx.child ? 'child' : 'main'}:${ctx.updatedAt ?? 0}` : ''
    return `${provider}:${profileRevision(profile)}:${revision}${scope}:${encodeURIComponent(hint)}`
  }
  /** Advertised models already probed in this process (or persisted from a
   *  recent run), or null. Never starts a native CLI: the creation path takes a
   *  provisional route instead. */
  async warmModels(provider, profileOverride, modelHint) {
    const profile = profileOverride ?? this.profile(provider)
    const revision = await this.extensionRevision?.() ?? 0
    const key = this.catalogKey(provider, profile, revision, modelHint)
    const family = this.catalogFamily(key)
    const entry = this.catalogs.get(key)
    if (entry?.readyModels?.length) return entry.readyModels
    const shared = this.familyCatalog(family)
    if (shared?.readyModels?.length) return shared.readyModels
    if (this.modelCatalogCacheFile) {
      await this.loadDiskCatalog()
      const diskEntry = this.diskCatalog.get(key) ?? this.familyEntry(this.diskCatalog, family)
      if (diskEntry?.models.length) return diskEntry.models
    }
    return null
  }
  /** Commands depend on the directory's skills, not on the probe session. */
  commandsFor(entry, profile, cwd) {
    if (!entry.commands.has(cwd)) {
      entry.commands.set(cwd, (async () => {
        const commands = await classifyCommands(entry.nativeCommands, entry.resolvedProfile ?? profile, cwd)
        const discovered = entry.skills ? await entry.skills : undefined
        if (discovered) commands.push(...discovered.skills.map(skill => ({ name: skill.name, description: skill.description, kind: 'skill', input: { hint: '技能参数或任务' } })))
        const names = new Set(commands.map(row => row.name))
        return [...commands, ...botSkillCommands(entry.resolvedProfile ?? profile).filter(row => !names.has(row.name))]
      })().catch(error => { entry.commands.delete(cwd); throw error }))
    }
    return entry.commands.get(cwd)
  }
  probeCatalog(key, provider, profile, cwd, modelHint, { mergeCachedControls = true } = {}) {
    const ready = Promise.withResolvers()
    ready.promise.catch(() => {})
    const entry = { models: ready.promise, probe: null, commands: new Map(), nativeCommands: [], skills: undefined }
    const probe = (async () => {
      entry.resolvedProfile = await this.resolveProfile(profile)
      const session = await createNativeSession({ ...entry.resolvedProfile, botCapabilities: undefined }, cwd)
      this.probes.add(session)
      try {
        // Codex shares one initialize handshake for both independent RPCs.
        entry.skills = profile.type === 'codex' || profile.protocol === 'codex'
          ? session.listSkills(AbortSignal.any([this.stop.signal, AbortSignal.timeout(20000)]))
            .catch(error => { this.ctx.logger?.warn('Codex skill discovery failed: %s', error.message); return { skills: [] } })
          : undefined
        const models = await session.listModels(AbortSignal.any([this.stop.signal, AbortSignal.timeout(probeTimeout(profile, 45_000))]), modelHint ? { modelHint } : {})
        // `waitForCommands` inside listModels is what fills the command table.
        entry.nativeCommands = session.commands ?? []
        const rows = models.filter(m => (m.model ?? m.id) !== 'default' || m.fastCapability || m.modelConfigOptions?.length).map(m => ({
          provider, id: m.model ?? m.id, name: m.displayName ?? m.model ?? m.id,
          ...(m.aliases ? { aliases: m.aliases } : {}), isDefault: Boolean(m.isDefault),
          ...(typeof m.controlsProbed === 'boolean' ? { controlsProbed: m.controlsProbed } : {}),
          inputModalities: profile.type === 'codex' || profile.protocol === 'codex' || profile.type === 'claude' ? ['text', 'image'] : m.inputModalities ?? ['text'],
          reasoningEfforts: m.reasoningEfforts ?? (m.supportedReasoningEfforts ?? []).map(effort => ({ id: effort.reasoningEffort, name: effort.reasoningEffort, description: effort.description })),
          ...(m.defaultReasoningEffort ? { defaultReasoningEffort: m.defaultReasoningEffort } : {}),
          ...(m.fastCapability ? { fastCapability: m.fastCapability } : {}),
          ...(m.modelConfigOptions?.length ? { modelConfigOptions: m.modelConfigOptions } : {}),
          ...(profile.type === 'codex' || profile.protocol === 'codex' ? { fastCapability: codexFastCapability(m) } : {}),
        }))
        // Session-based ACP advertises controls only for the selected model.
        // Codex and the Cursor extension already describe every model.
        entry.selectedModelOnly = Boolean(session.threadId && profile.type !== 'codex' && profile.protocol !== 'codex')
        const family = this.catalogFamily(key)
        const priorModels = mergeCachedControls && entry.selectedModelOnly
          ? (this.familyCatalog(family)?.readyModels ?? this.familyEntry(this.diskCatalog, family)?.models)
          : undefined
        const mergedRows = priorModels ? this.mergeProbedModelControls(priorModels, rows) : rows
        const modelCatalog = { models: profile.type === 'cursor' ? withModelVariantFast(mergedRows) : mergedRows, modes: session.state?.modes?.availableModes ?? [] }
        entry.readyModels = modelCatalog.models
        if (mergeCachedControls && entry.selectedModelOnly) {
          for (const [existingKey, existingEntry] of this.catalogs) {
            if (existingEntry !== entry && existingKey.startsWith(family) && existingEntry.readyModels) {
              existingEntry.readyModels = modelCatalog.models
              existingEntry.models = Promise.resolve({ models: modelCatalog.models, modes: modelCatalog.modes })
            }
          }
        }
        ready.resolve(modelCatalog)
        if (!profile.overlayContext && mergeCachedControls) this.saveDiskCatalogEntry(key, { ...modelCatalog, nativeCommands: entry.nativeCommands, selectedModelOnly: entry.selectedModelOnly })
        // Skills ride the same handshake; keep the probe session alive until
        // they settle so a later caller reading commands does not find them gone.
        if (entry.skills) {
          const skills = await entry.skills
          if (!profile.overlayContext && mergeCachedControls) this.saveDiskCatalogEntry(key, { models: modelCatalog.models, modes: modelCatalog.modes, nativeCommands: entry.nativeCommands, skills })
        }
        return modelCatalog
      } finally { this.probes.delete(session); await session.close() }
    })().catch(error => { ready.reject(error); if (this.catalogs.get(key) === entry) this.catalogs.delete(key); throw error })
    probe.catch(() => {})
    entry.probe = probe
    return entry
  }
  scheduleDiskRefresh(key, provider, profile, cwd, modelHint, seedEntry) {
    if (this.refreshingCatalogs.has(key) || this.stop.signal.aborted) return
    this.refreshingCatalogs.add(key)
    const run = () => {
      if (this.stop.signal.aborted || this.catalogs.get(key) !== seedEntry) {
        this.refreshingCatalogs.delete(key)
        return
      }
      void this.catalogDiscovery.run(async () => {
        if (this.stop.signal.aborted || this.catalogs.get(key) !== seedEntry) return
        const fresh = this.probeCatalog(key, provider, profile, cwd, modelHint)
        await fresh.models
        if (!this.stop.signal.aborted && this.catalogs.get(key) === seedEntry) { this.catalogs.set(key, fresh); this.catalogsChanged(provider) }
        await fresh.probe?.catch(() => {})
      }, this.stop.signal).catch(() => {}).finally(() => { this.refreshingCatalogs.delete(key) })
    }
    if (this.modelCatalogRefreshDelayMs <= 0) { run(); return }
    const timer = setTimeout(() => { this.refreshTimers.delete(timer); run() }, this.modelCatalogRefreshDelayMs)
    timer.unref?.()
    this.refreshTimers.add(timer)
  }
  async capabilities(provider, profileOverride, cwd = process.cwd(), modelHint, includeCommands = true, exact = false, agent) {
    this.stop.signal.throwIfAborted()
    let profile = profileOverride ?? this.profile(provider)
    const overlayContext = agent && await this.overlayContext?.(agent)
    if (overlayContext) profile = { ...profile, overlayContext }
    const extensionRevision = await this.extensionRevision?.() ?? 0
    const detailKey = this.catalogKey(provider, profile, extensionRevision, modelHint)
    const key = this.catalogFamily(detailKey)
    let entry = this.catalogs.get(detailKey) ?? this.familyCatalog(key)
    if (!entry) {
      // Never restore another process's pending skill/command snapshot for a
      // partner. Resolve current grants before command discovery.
      if (this.modelCatalogCacheFile && !overlayContext) {
        await this.loadDiskCatalog()
        entry = this.catalogs.get(detailKey) ?? this.familyCatalog(key)
        const diskEntry = this.diskCatalog.get(key) ?? this.familyEntry(this.diskCatalog, key)
        if (!entry && diskEntry?.models.length) {
          entry = {
            models: Promise.resolve({ models: diskEntry.models, modes: diskEntry.modes ?? [] }),
            readyModels: diskEntry.models,
            selectedModelOnly: diskEntry.selectedModelOnly ?? (profile.type !== 'codex' && profile.protocol !== 'codex'),
            probe: null,
            commands: new Map(),
            nativeCommands: diskEntry.nativeCommands ?? [],
            skills: diskEntry.skills ? Promise.resolve(diskEntry.skills) : undefined,
          }
          this.catalogs.set(key, entry)
          this.scheduleDiskRefresh(key, provider, profile, cwd, modelHint, entry)
        }
      }
      if (!entry) {
        entry = this.probeCatalog(key, provider, profile, cwd, modelHint)
        this.catalogs.set(key, entry)
      }
    }
    let models = await entry.models
    if (exact && entry.selectedModelOnly && this.modelControlsUnprobed(profile, models.models, modelHint, true)) {
      if (!this.catalogs.has(detailKey)) this.catalogs.set(detailKey, this.probeCatalog(detailKey, provider, profile, cwd, modelHint))
      entry = this.catalogs.get(detailKey)
      models = await entry.models
    }
    return includeCommands ? { ...models, commands: await this.commandsFor(entry, profile, cwd) } : models
  }
  async probeNativeHistory(profile, cwd, signal, read) {
    const request = AbortSignal.any([this.stop.signal, AbortSignal.timeout(probeTimeout(profile, 30_000)), ...(signal ? [signal] : [])])
    request.throwIfAborted()
    const session = await createNativeSession(await this.resolveProfile(profile), cwd)
    this.probes.add(session)
    try { return await read(session, request) }
    finally { this.probes.delete(session); await session.close() }
  }
  listSessions(profile, cursor, signal) {
    return this.probeNativeHistory(profile, process.cwd(), signal, (session, request) => session.listSessions(cursor, request))
  }
  readSessionHistory(profile, threadId, cwd) {
    return this.probeNativeHistory(profile, cwd, undefined, (session, request) => session.readHistory?.(threadId, request))
  }
  scheduleColdCatalogDiscovery(provider) {
    if (this.deferredCatalogs.has(provider) || this.stop.signal.aborted) return
    this.deferredCatalogs.add(provider)
    const delayMs = Math.max(250, modelCatalogNextAt() - Date.now())
    const timer = setTimeout(() => {
      this.refreshTimers.delete(timer)
      if (this.stop.signal.aborted) {
        this.deferredCatalogs.delete(provider)
        return
      }
      void this.catalogDiscovery.run(async () => {
        if (this.stop.signal.aborted) return
        const warm = await this.warmModels(provider)
        if (warm?.length) return
        await this.capabilities(provider, undefined, process.cwd(), undefined, false, false)
        this.ctx.emit?.('llm/models-updated')
        this.catalogsChanged(provider)
      }, this.stop.signal).catch(() => {}).finally(() => { this.deferredCatalogs.delete(provider) })
    }, delayMs)
    timer.unref?.()
    this.refreshTimers.add(timer)
  }
  async listModels(provider, profile, modelHint, exact = false) {
    const discover = () => this.capabilities(provider, profile, process.cwd(), modelHint, false, exact)
    // DSH's global selector enumerates all installed routes at once. A selected
    // Agent always bypasses the broad discovery queue and shares its probe.
    // Already cached providers need no slot and cannot be delayed by cold ones.
    const warm = !profile && !modelHint ? await this.warmModels(provider) : null
    if (!warm && !profile && !modelHint) {
      if (isModelCatalogDeferred()) {
        // Never block POST /api/models/catalog (and an HTTP/1.1 connection slot)
        // on a 45s cold CLI probe during startup hydration. Serve warm entries
        // immediately and populate uncached providers after initial interactivity.
        this.scheduleColdCatalogDiscovery(provider)
        return []
      }
      if (inCatalogEnumeration()) {
        const failed = this.catalogFailures.get(provider)
        if (failed && (Date.now() - failed.at) < CATALOG_FAILURE_CACHE_MS) throw failed.error
      }
    }
    let models
    try {
      ({ models } = warm ? { models: warm } : !profile && !modelHint
        ? await this.catalogDiscovery.run(discover, this.stop.signal) : await discover())
      if (!profile && !modelHint) this.catalogFailures.delete(provider)
    } catch (error) {
      if (!profile && !modelHint && inCatalogEnumeration()) {
        this.catalogFailures.set(provider, { error, at: Date.now() })
      }
      throw error
    }
    // The UI uses flat effort fields, while dsh validates the canonical ModelInfo.
    // Publish both from the same advertised capabilities; never invent support.
    return models.map(model => model.reasoning || !model.reasoningEfforts?.length ? model : {
      ...model,
      reasoning: { efforts: model.reasoningEfforts, ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}) },
    })
  }
  async compatibleEffort(profile, options) {
    if (!options.reasoningEffort) return options
    const models = await this.warmModels(options.provider, profile, options.model)
    if (!models) return options
    const variant = profile.type === 'cursor' ? cursorModelVariant(options.model) : undefined
    const selected = models.find(row => row.id === options.model) ?? models.find(row => row.id === variant?.model)
    if (!selected) return options
    const efforts = selected.reasoningEfforts ?? []
    // A family catalog may only advertise effort for its original model.
    // ACP validates the requested effort after the real model switch.
    if (!efforts.length && profile.type !== 'codex' && profile.protocol !== 'codex') return options
    if (efforts.some(row => row.id === options.reasoningEffort)) return options
    const fallback = selected.defaultReasoningEffort
    const legacyEffort = variant?.reasoningEffort
    return { ...options, reasoningEffort: efforts.some(row => row.id === legacyEffort) ? legacyEffort : fallback && efforts.some(row => row.id === fallback) ? fallback : undefined }
  }
  async listCommands(provider, profile) { return (await this.capabilities(provider, profile)).commands }
  async listSkills(provider, profile, cwd, agent) {
    if (profile.type !== 'codex' && profile.protocol !== 'codex') return { skills: [], errors: [] }
    const session = await createNativeSession(await this.resolveProfile(profile, agent), cwd ?? process.cwd())
    this.probes.add(session)
    try { return await session.listSkills(AbortSignal.any([this.stop.signal, AbortSignal.timeout(20000)])) }
    finally { this.probes.delete(session); await session.close() }
  }
  boundary(agent) {
    const observed = this.positions.get(agent.session)
    if (observed) return observed
    const position = this.ctx.sessionProjections.stateOf(agent.session, 'kodeTurnBoundary') ?? this.ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
    if (position?.lastStepBoundary?.kind !== 'start') throw new Error('external Agent call requires an open dsh step')
    return { turn: position.lastTurn, step: position.lastStepBoundary.step ?? 1 }
  }
  logCall(agent, callId, name, args) {
    this.stepPreparers?.get(agent.id)?.()
    const boundary = this.boundary(agent)
    const argumentsJson = JSON.stringify(args ?? {})
    const route = agent.session.requestHeader?.()?.config ?? { provider: profileRoute(this.profiles.binding(agent.id).profile.id), model: 'default' }
    // dsh's durable reader requires assistant advertisement before tool/call.
    // These calls are already owned by the native runtime; the outer loop's
    // returned stream contains only answer text and never executes them again.
    agent.session.append('assistant/message', { ...boundary, message: { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider: route.provider, model: route.model }, content: [{ type: 'tool-call', id: callId, name, arguments: argumentsJson }] }, stream: [] }, { surfaceOp: 'append' })
    agent.session.append('tool/call', { ...boundary, callId, name, arguments: argumentsJson })
  }
  logResult(agent, callId, content, isError = false) {
    agent.session.append('tool/result', { ...this.boundary(agent), message: { id: randomUUID(), role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content, isError } }, { surfaceOp: 'append' })
  }
  async createRuntime(agent, binding, tools, signal, edit) {
    const nativeCalls = new Set()
    const epoch = randomUUID()
    const callIdentity = (turnId, itemId) => `kode:${epoch}:${callIdPart(turnId)}:${callIdPart(itemId)}`
    const autoCompact = binding.profile.type === 'claude' ? agent.session.snapshotEvents?.().findLast(event => event.type === 'plugin:kode/autocompact') : undefined
    const resolved = await this.resolveProfile(binding.profile, agent)
    if (resolved.botCapabilities?.skills.size) tools = [...tools.filter(tool => tool.name !== botSkillTool.name), botSkillTool]
    try { refreshIsolatedAgentHomeIfActive(resolved, { aggregateMemoryMcp: true }) }
    catch (error) { this.ctx.logger?.warn('Isolated Agent home refresh failed: %s', error.message) }
    const knownChildren = new Set((agent.session.snapshotEvents?.() ?? []).filter(event => event.type === 'plugin:kode/subagent-update').map(event => event.data.id))
    let childFlush
    const sessionStore = agent.ctx.sessions
    const persistChildren = async () => {
      try { await sessionStore.flush(agent.session) }
      catch (error) { this.ctx.logger?.warn('Native child persistence failed: %s', error.message) }
    }
    const cwd = agent.session.header.cwd ?? process.cwd()
    const profile = { ...resolved, ...(autoCompact ? { autoCompactEnabled: autoCompact.data.enabled } : {}) }
    const handlers = {
      title: title => {
        if (this.live.get(agent.id) === runtime) void runtime.firstTaskTitle?.save(title)
          .catch(error => this.ctx.logger?.warn('Native session title failed: %s', error.message))
      },
      subagent: update => {
        const data = nativeSubagentRecord(update)
        if (!data) return
        const known = knownChildren.has(data.id)
        if (known && update.replay) return
        appendPluginRecord(agent.session, 'plugin:kode/subagent-update', update.replay ? data : { ...data, at: Date.now() })
        if (!known) {
          knownChildren.add(data.id)
          if (this.busy.has(agent.id) && !update.replay) {
            const callId = callIdentity('subagent', update.id)
            this.logCall(agent, callId, 'subagent_native', { id: data.id, title: data.name || data.task?.slice(0, 120) || 'Subagent', task: data.task, model: data.model })
            this.logResult(agent, callId, [{ type: 'text', text: '原生 Subagent 已登记。' }])
          }
        }
        if (!childFlush) childFlush = setTimeout(() => {
          childFlush = undefined
          void persistChildren()
        }, 100).unref()
      },
      policy: () => agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }) ?? { mode: 'read-only' },
      approvalPolicy: () => agent.ctx.get('approval')?.effectivePolicy?.(agent.session) ?? 'ask',
      mode: () => {
        const row = agent.session.snapshotEvents?.().findLast(event => event.type === 'plugin:kode/native-mode')?.data
        return row && row.policy === agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session })?.mode ? row.mode : undefined
      },
      commands: commands => {
        void classifyCommands(commands, binding.profile, cwd).then(rows => {
          const names = new Set(rows.map(row => row.name))
          if (!this.stop.signal.aborted && !runtime.extensionsStale) {
            this.onCommands?.(agent, [...rows, ...botSkillCommands(profile).filter(row => !names.has(row.name))])
          }
        }).catch(error => this.ctx.logger?.warn('Native command classification failed: %s', error.message))
      },
      goal: goal => {
        const previous = agent.session.snapshotEvents().findLast(event => event.type === 'plugin:kode/goal-state')?.data.goal
        if (JSON.stringify(previous) === JSON.stringify(goal)) return
        appendPluginRecord(agent.session, 'plugin:kode/goal-state', { goal })
        void agent.ctx.sessions.flush(agent.session).catch(error => this.ctx.logger?.warn('Goal persistence failed: %s', error.message))
      },
      continuation: () => queueMicrotask(() => agent.wake?.()),
      collaborationMode: () => agent.session.snapshotEvents?.().findLast(event => event.type === 'plugin:kode/collaboration-mode')?.data.enabled,
      tool: async (request, signal) => {
        if (!tools.some(t => t.name === request.tool)) throw new Error('native Agent requested an unadvertised dsh tool')
        if (request.tool === botSkillTool.name) {
          if (runtime.extensionsStale) throw new Error('Partner skills have changed')
          const current = await this.resolveProfile(binding.profile, agent)
          signal.throwIfAborted()
          if (runtime.extensionsStale) throw new Error('Partner skills have changed')
          return { success: true, contentItems: [{ type: 'inputText', text: readBotSkill(current.botCapabilities?.skills, request.arguments) }] }
        }
        if (request.tool === nameSessionTool.name) {
          await runtime.firstTaskTitle?.save(request.arguments?.title, true)
          return { success: true, contentItems: [{ type: 'inputText', text: 'Session title processed.' }] }
        }
        const callId = callIdentity(request.turnId, request.callId)
        this.logCall(agent, callId, request.tool, request.arguments)
        nativeCalls.add(callId)
        if (runtime.proxy?.definition.name === 'kode') {
          const key = kodeToolFingerprint(request.tool, request.arguments)
          if (key) {
            const calls = runtime.localMcpCalls ??= new Map()
            const observed = calls.get(key) ?? []
            observed.push({ turnId: request.turnId, time: performance.now() })
            calls.set(key, observed)
          }
        }
        try {
          await agent.ctx.sessions?.flush?.(agent.session)
          const result = await executeNativeTool(agent.ctx.tools, { callId, name: request.tool, arguments: request.arguments, agent, signal })
          signal.throwIfAborted()
          const attachments = agent.ctx.get?.('attachments') ?? this.ctx.get?.('attachments')
          const contentItems = await nativeToolContent(result.content, attachments, signal)
          rememberToolHits(runtime.autoRecallSeen, request.tool, result)
          this.logResult(agent, callId, result.content, result.isError)
          nativeCalls.delete(callId)
          return { success: !result.isError, contentItems }
        } catch (error) {
          if (signal.aborted && nativeCalls.has(callId)) {
            this.logResult(agent, callId, [{ type: 'text', text: 'Native operation interrupted; its outcome may be uncertain. Inspect the workspace before retrying.' }], true)
            nativeCalls.delete(callId)
          }
          throw error
        }
      },
      approve: async (method, request, signal) => {
        const callId = callIdentity(request.turnId, request.itemId)
        if (!nativeCalls.has(callId)) { this.logCall(agent, callId, 'kode_native_operation', request); nativeCalls.add(callId) }
        const approval = agent.ctx.get('approval')
        if (!approval) return false
        // The native CLI may still ask even when the user explicitly chose
        // full access without prompts. Grant only this operation in that mode;
        // `never` under a confined mode continues to mean deny escalation.
        const policy = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
        const plan = method === 'cursor/create_plan'
        if (!plan && policy?.mode === 'danger-full-access' && approval.effectivePolicy?.(agent.session) === 'never') return true
        const toolName = plan ? 'kode_native_plan' : method.includes('fileChange') ? 'kode_native_file_change' : 'kode_native_command'
        const decision = await approval.request({ agent, callId, toolName, reason: request.reason ?? request.command ?? 'Native Agent requests permission', signal })
        if (decision !== 'allowed-once' && delegationAskPolicy(agent.session) !== 'Interactive') {
          this.logResult(agent, callId, [{ type: 'text', text: backgroundAskMessage }], true)
          nativeCalls.delete(callId)
        }
        return decision === 'allowed-once'
      },
      question: async (request, signal) => {
        const questions = agent.ctx.get('userQuestions')
        if (!questions) throw new Error('dsh user question service is unavailable')
        const response = await questions.ask({ agent, signal, questions: request.questions.map(q => ({ id: q.id, question: q.question, ...(q.header ? { header: q.header } : {}), ...(q.multiSelect ? { multiSelect: true } : {}), ...(q.options ? { options: q.options.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) } : {}) })) })
        return { answers: Object.fromEntries(response.answers.map(a => [a.id, { answers: [...a.selected, ...(a.custom ? [a.custom] : [])], ...(request.structured ? { selected: a.selected, ...(a.custom ? { custom: a.custom } : {}) } : {}) }])) }
      },
    }
    let runtime = await createNativeSession(profile, cwd, handlers)
    try {
      let openedId, resumeId = binding.threadId, bootstrap = false, forkBootstrap = false
      const forkInit = Boolean(binding.forkPending && !binding.threadId)
      if (edit) {
        const events = agent.session.snapshotEvents()
        resumeId = undefined
        if (runtime.revertHistory && !forkInit) {
          const before = nativeHistoryBoundary(events, edit, binding.threadId)
          if (before) {
            openedId = await runtime.open(binding, tools, signal)
            if (openedId === binding.threadId && await runtime.revertHistory(before, signal)) resumeId = openedId
            else {
              await runtime.close()
              runtime = await createNativeSession(profile, cwd, handlers)
              openedId = undefined
            }
          }
        } else if (binding.profile.type === 'claude') {
          const sourceThreadId = binding.threadId ?? binding.forkSource?.threadId
          if (sourceThreadId) {
            const boundary = claudeHistoryBoundary(agent.session, events, edit)
            if (boundary) resumeId = await runtime.forkHistory(sourceThreadId, boundary, signal)
          }
        }
        bootstrap = !resumeId
      } else if (forkInit) {
        const forkSource = binding.forkSource
        if (forkSource?.threadId) {
          const canUseLatest = await isParentStillAtBoundary(this.ctx, forkSource, signal)
          if (runtime.forkThread) {
            openedId = await runtime.forkThread(forkSource.threadId, {
              lastTurnId: forkSource.lastNativeTurnId,
              nextTurnId: forkSource.nextNativeTurnId,
              canUseLatest,
            }, tools, signal)
            if (openedId) resumeId = openedId
          } else if (runtime.forkBranch) {
            const forked = await runtime.forkBranch(forkSource.threadId, {
              claudeBoundary: binding.profile.type === 'claude' ? forkSource.claudeBoundary : undefined,
              canUseLatest,
            }, tools, signal)
            if (forked?.opened) {
              openedId = forked.sessionId
              resumeId = forked.sessionId
            } else if (forked?.sessionId) {
              resumeId = forked.sessionId
            }
          }
        }
        forkBootstrap = !resumeId
      }
      const threadId = openedId ?? await runtime.open({ ...binding, threadId: resumeId }, tools, signal)
      const priorThreads = binding.supersededThreads ?? []
      const supersededThreads = binding.threadId && threadId !== binding.threadId
        ? [...new Set([...priorThreads, binding.threadId])] : priorThreads
      const threadPatch = {
        threadId, ...(!resumeId ? {
          nativeToolNames: tools.map(tool => tool.name),
          ...(runtime.nativeToolSchema ? { nativeToolSchema: runtime.nativeToolSchema } : {}),
        } : {}),
        ...(edit ? { historyEditId: edit.data.id, historyEditBootstrap: bootstrap, supersededThreads } : {}),
        ...(forkInit ? { forkPending: false, forkBootstrap } : {}),
      }
      // Rewinds/forks can already have changed native history. Persist their
      // checkpoint immediately; ordinary opens commit with input admission.
      if (edit || forkInit) await this.profiles.patchBinding(agent.id, threadPatch)
      const closeNative = runtime.close.bind(runtime)
      runtime.close = async () => {
        try { await closeNative() }
        finally {
          await runtime.titleGeneration
          if (childFlush) {
            clearTimeout(childFlush); childFlush = undefined
            await persistChildren()
          }
        }
      }
      runtime.nativeCalls = nativeCalls
      runtime.tools = tools
      runtime.autoCompactRevision = autoCompact?.seq ?? -1
      runtime.callIdentity = callIdentity
      return { runtime, threadPatch: edit || forkInit ? {} : threadPatch }
    } catch (error) {
      await runtime.close()
      if (childFlush) { clearTimeout(childFlush); await persistChildren() }
      throw error
    }
  }
  async readIntegrationSettings(signal) {
    try { return await this.integrationSettings(AbortSignal.any([signal, AbortSignal.timeout(2500)])) }
    catch (error) { signal.throwIfAborted(); this.ctx.logger?.warn('Kode integration settings unavailable: %s', error.message) }
  }
  async readSessionCatalog(agent, signal) {
    try { return await this.sessionToolsCatalog(agent, AbortSignal.any([signal, AbortSignal.timeout(2500)])) }
    catch (error) { signal.throwIfAborted(); this.ctx.logger?.warn('Kode session tools catalog unavailable: %s', error.message) }
  }
  async readMemoryContext(agent, signal, query, currentPath) {
    try {
      const result = await executeNativeTool(agent.ctx.tools, {
        callId: randomUUID(), name: 'memory_context',
        arguments: { limit: 6, ...(query ? { query } : {}), ...(currentPath ? { current_path: currentPath } : {}) }, agent,
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      })
      const text = result.content?.find(part => part.type === 'text')?.text
      if (!result.isError && text) {
        const context = JSON.parse(text)
        if (Array.isArray(context?.hits)) return context
      }
    } catch {
      signal.throwIfAborted()
    }
  }
  async *stream(options) {
    this.stop.signal.throwIfAborted()
    const signal = options.signal ? AbortSignal.any([options.signal, this.stop.signal]) : this.stop.signal
    if (!options.sessionId || options.purpose) throw new Error('external Agent routes require an ordinary dsh conversation')
    const agent = this.ctx.agents.get(options.sessionId)
    if (!agent) throw new Error('dsh conversation is not active')
    if (this.busy.has(agent.id)) throw new Error('Agent conversation already has an active native request')
    this.digests.active(agent.id)
    this.busy.add(agent.id)
    this.stepPreparers ??= new Map()
    if (options.prepareStep) this.stepPreparers.set(agent.id, options.prepareStep)
    let runtime, profile, completed = false
    const pendingMcpItems = new Map()
    const toolProgress = new Map()
    const flushMcpItems = () => {
      for (const [callId, { item }] of pendingMcpItems) {
        const descriptor = nativeToolDescriptor(item)
        this.logCall(agent, callId, descriptor.name, descriptor.args)
        runtime.nativeCalls.add(callId)
      }
      pendingMcpItems.clear()
    }
    try {
      profile = this.profiles.binding(agent.id)?.profile ?? this.profile(options.provider)
      options = await this.compatibleEffort(profile, options)
      let binding = await this.profiles.bind(agent.id, profile.id)
      // Repair a clear interrupted after the durable DSH event but before the CLI binding write.
      const boundarySeq = agent.ctx.sessionProjections?.stateOf(agent.session,'kodeHistoryEdits')?.lastClearSeq
      const boundaryId = boundarySeq === undefined ? undefined : agent.session.eventAt(boundarySeq)?.data.id
      if (boundaryId && binding.clearBoundary !== boundaryId && agent.session.isOwnSeq(boundarySeq)) {
        await this.closeSession(agent.id)
        binding = await this.profiles.resetContext(agent.id,boundaryId)
      }
      const seen = new Set(binding.seenInputs)
      const incoming = options.messages.filter(m => m.role === 'user' && m.id && !seen.has(m.id))
      if (!incoming.length && !options.nativeContinuation) throw new Error('No new user input; refusing to replay a native Agent turn')
      const editState = agent.ctx.sessionProjections?.stateOf(agent.session, 'kodeHistoryEdits')
      const edit = editState ? editState.lastEditSeq === null ? undefined : agent.session.eventAt(editState.lastEditSeq)
        : latestHistoryEdit(agent.session.snapshotEvents?.() ?? [])
      const messages = edit || options.nativeContinuation ? incoming : [...pendingInitialInputs(agent.session, binding, incoming), ...incoming]
      const human = messages.length === 1 ? humanInput(messages[0]) : undefined
      const match = human && /^\/([a-z][a-z0-9_:-]*)(?:\s|$)/.exec(human)
      let command = match ? { name: match[1], input: human.slice(match[0].length).trim() } : undefined
      if (command?.name === 'resume') throw new Error('请在 dsh 的 /resume 菜单中选择要恢复的原生会话。')
      if (command && terminalOnlyCommands.has(command.name)) throw new Error('/' + command.name + ' 需要原生 CLI 窗口或切换会话，请使用侧栏的新建会话和 Agent 设置。')
      const rewind = !binding.agentSwitchBootstrap && edit && binding.historyEditId !== edit.data.id ? edit : undefined
      if (rewind) {
        // The visible edit must survive a restart before the CLI is rewound.
        await agent.ctx.sessions.flush(agent.session)
        await this.closeSession(agent.id)
      }
      if (!edit && messages.some(message => ['user', 'human'].includes(message.source?.kind)) && rejectedLegacyHistory(agent.session, binding)) {
        await this.closeSession(agent.id)
        binding = await this.profiles.patchBinding(agent.id, {
          threadId: null, historyBootstrapped: false, historyBranchRecovered: true,
          supersededThreads: [...new Set([...(binding.supersededThreads ?? []), binding.threadId])],
        })
      }
      const firstTitle = !command && !edit && firstTaskTitle(agent, messages, options)
      const codex = profile.type === 'codex' || profile.protocol === 'codex'
      const useTriggerRule = !command && shouldReadDelegationTrigger(agent.session, messages, options.tools, options.nativeContinuation)
      const useTaskBoard = !command && shouldReadTaskBoard(agent.session, incoming, options.tools, options.nativeContinuation)
      const hasMemoryTool = Boolean(options.tools?.some(tool => tool.name === 'memory_search'))
      const mayNeedMemory = !command && !options.nativeContinuation && hasMemoryTool
      const needSettings = Boolean(firstTitle || useTriggerRule || mayNeedMemory)
      const needCatalog = Boolean(useTriggerRule || useTaskBoard || mayNeedMemory || agent.session.header.parentSession || agent.session.header.origin === 'subagent' || agent.session.header.delegationDepth > 0)
      const [settings, toolsCatalog] = await Promise.all([
        needSettings ? this.readIntegrationSettings(signal) : Promise.resolve(undefined),
        needCatalog ? this.readSessionCatalog(agent, signal) : Promise.resolve(undefined),
      ])
      rememberDelegationAskPolicy(agent.session, toolsCatalog?.delegationProfile)
      // Claude publishes its generated title over ACP. Other ACPs without a
      // native generator can use the scoped metadata tool in the same turn.
      const printTitle = profile.type === 'codebuddy' || profile.type === 'claude' && settings?.session_naming_prompt?.trim()
      const metadataTool = !codex && !['claude', 'codebuddy', 'dsh'].includes(profile.type)
      const requestTool = firstTitle && metadataTool
      // A control command can open the ACP connection before the first task.
      // Mount its metadata tool at open time; the writer is armed by human input.
      const titles = metadataTool && agent.ctx.get?.('sessionTitle')
      const mountTitleTool = titles && (firstTitle || !binding.threadId && !agent.session.header.parentSession
        && !agent.session.header.title?.trim() && titles.get(agent.session)?.source.kind !== 'user')
      const readOnlyMemory = toolsCatalog?.memoryConfig?.read_only === true ||
        Boolean(agent.session.header.parentSession || agent.session.header.origin === 'subagent' || agent.session.header.delegationDepth > 0)
      const availableTools = mountTitleTool ? [...(options.tools ?? []), nameSessionTool] : options.tools ?? []
      const tools = readOnlyMemory ? availableTools.filter(tool => tool.name !== 'memory_propose') : availableTools
      if (!options.nativeContinuation) await this.extensionRevision?.()
      runtime = this.live.get(agent.id)
      const autoCompactRevision = profile.type === 'claude' ? agent.session.snapshotEvents?.().findLast(event => event.type === 'plugin:kode/autocompact')?.seq ?? -1 : -1
      const needsToolRefresh = Boolean(runtime && !options.nativeContinuation && tools.some(tool => !runtime.tools?.some(existing => existing.name === tool.name)))
      if (runtime && (runtime.extensionsStale || runtime.autoCompactRevision !== autoCompactRevision || needsToolRefresh)) { await runtime.close(); this.live.delete(agent.id); runtime = undefined }
      if (runtime?.rpc.closed) { this.live.delete(agent.id); runtime = undefined }
      if (!runtime && options.nativeContinuation) throw new Error('原生目标连接已关闭，不能重放继续事件。')
      let threadPatch
      if (!runtime) {
        const generation = this.extensionGeneration
        let opened
        try {
          opened = await this.createRuntime(agent, binding, tools, signal, rewind)
        } catch (error) {
          if (!codex || !binding.threadId || !error.rpcRejected ||
            error.message !== `Agent RPC thread/resume: no rollout found for thread id ${binding.threadId}`) throw error
          signal.throwIfAborted()
          // Resume failed before prompt submission. Persist retirement before
          // starting the replacement so a failed start cannot reuse this ID.
          binding = await this.profiles.patchBinding(agent.id, {
            threadId: null,
            supersededThreads: [...new Set([...(binding.supersededThreads ?? []), binding.threadId])],
            agentSwitchBootstrap: true,
            historyBootstrapped: false,
          })
          opened = await this.createRuntime(agent, binding, tools, signal)
        }
        runtime = opened.runtime
        if (generation !== this.extensionGeneration) runtime.extensionsStale = true
        threadPatch = opened.threadPatch
        this.live.set(agent.id, runtime)
        binding = { ...(this.profiles.binding(agent.id) ?? binding), ...threadPatch }
      }
      if (firstTitle) runtime.firstTaskTitle = firstTitle
      const history = binding.agentSwitchBootstrap
        ? switchedAgentHistoryInput(agent.session, messages.map(message => message.id))
        : edit
        ? binding.historyEditBootstrap ? editedHistoryInput(agent.session, edit) : []
        : binding.forkBootstrap
          ? forkHistoryInput(agent.session)
          : branchHistoryInput(agent.session, binding, messages.map(message => message.id))
      // Slash commands can replace the entire native prompt, including the
      // retained prefix. Deliver edits requiring a bootstrap as plain input.
      if (history.length) command = undefined
      const context = command || options.nativeContinuation || binding.historyEditBootstrap || binding.forkBootstrap || binding.historyBranchRecovered && history.length
        ? [] : pendingShellContext(agent.session, editState?.ranges)
      const attachments = (agent.ctx.get ? agent.ctx.get('attachments') : agent.ctx.attachments) ?? (this.ctx.get ? this.ctx.get('attachments') : this.ctx.attachments)
      const input = [...history, ...await nativeInput([...context, ...messages], { attachments, codex: profile.type === 'codex' || profile.protocol === 'codex', signal })]
      // dsh's own loop announces a route change on `agent/pre-step`; the native
      // driver never runs it, so the notice follows the user's input here. A
      // slash command is the whole prompt, and a continuation sends no input
      // the notice could follow.
      const switchNotice = !command && !options.nativeContinuation && modelSwitchInput(options.modelSwitch, codex)
      if (switchNotice) input.push(switchNotice)
      const effectiveMemory = resolveEffectiveMemoryConfig(settings, toolsCatalog)
      const checkMemory = !command && !options.nativeContinuation && hasMemoryTool && effectiveMemory.enabled && Boolean(binding.threadId)
      const useMemoryPrompt = checkMemory && binding.memoryPromptThreadId !== binding.threadId
      let root = agent.session
      if (useMemoryPrompt) {
        const seen = new Set()
        while (root.header.parentSession && !seen.has(root.header.parentSession)) {
          seen.add(root.header.parentSession)
          const parent = this.ctx.sessions?.get?.(root.header.parentSession)
          if (!parent?.header) break
          root = parent
        }
      }
      const hasContext = tools.some(tool => tool.name === 'memory_context')
      // Both plain user input and peer assignment (relay envelope) messages
      // count as the first task. Extract keywords instead of copying 160 chars
      // of wrapper text, and pass the active workspace-relative path.
      const task = (useMemoryPrompt || hasMemoryTool) && messages.findLast(m =>
        ['user', 'human', 'agent-message'].includes(m.source?.kind))
      const taskText = task?.content?.filter?.(part => part.type === 'text').map(part => part.text).join('\n')
      const keywords = extractTaskKeywords(taskText)
      const currentPath = inferCurrentPath(messages, root.header.cwd ?? process.cwd())
      const bootstrap = useMemoryPrompt && hasContext && effectiveMemory.autoRecall
        ? await this.readMemoryContext(agent, signal, keywords, currentPath) : undefined
      const preferredScope = effectiveMemory.defaultScope === 'bot' && effectiveMemory.botId
        ? `bot:${effectiveMemory.botId}`
        : effectiveMemory.defaultScope === 'shared'
          ? 'shared'
          : undefined
      const memoryPrompt = useMemoryPrompt && memoryPromptInput({
        cwd: root.header.cwd ?? process.cwd(), scope: bootstrap?.scope ?? preferredScope, hits: bootstrap?.hits,
        hasContext, readOnlyMemory, backend: profile.type || 'dsh', codex,
      })
      // Keep bootstrap instructions out of the conversation and native history replay.
      const systemContext = !command && !options.nativeContinuation && !binding.systemContextSent
        && agent.session.snapshotEvents?.()?.find(event => event.type === 'plugin:kode/system-context')
      if (systemContext) input.unshift({ type: 'text', text: systemContext.data.text,
        ...(!codex ? { annotations: { audience: ['assistant'] } } : {}) })
      if (memoryPrompt) input.push(memoryPrompt)
      if (checkMemory && !readOnlyMemory) {
        const text = memoryLanguageInstruction(toolsCatalog?.memoryContentLocale)
        if (text) input.push({ type: 'text', text, ...(!codex ? { annotations: { audience: ['assistant'] } } : {}) })
      }
      const requested = checkMemory && !readOnlyMemory && requestsMemory(messages)
      const pending = Boolean(binding.threadId) && binding.memoryReminderThreadId === binding.threadId
      if (checkMemory && !readOnlyMemory && (requested || pending)) appendMemoryReminder(input, codex, pending && binding.memoryMissed)
      const guard = requested && tools.some(tool => tool.name === 'memory_propose')
      const startIndex = guard ? agent.session.snapshotEvents().length : 0
      let compacted = command?.name === 'compact', turnCompleted = false
      // Native threads can be cleared, forked or replaced under one DSH id.
      // Keep dedupe state with the runtime, including the displayed snapshot.
      if (hasMemoryTool && binding.threadId) {
        if (runtime.autoRecallThreadId !== binding.threadId) {
          runtime.autoRecallThreadId = binding.threadId
          runtime.autoRecallSeen = new Set()
        }
        if (memoryPrompt && bootstrap) {
          for (const hit of bootstrap.hits.slice(0, 6)) runtime.autoRecallSeen.add(hit.id)
        }
      }
      const autoRecallEnabled = !command && !options.nativeContinuation && hasMemoryTool
        && effectiveMemory.enabled && effectiveMemory.autoRecall && Boolean(binding.threadId) && Boolean(keywords)
      const recallStart = performance.now()
      const metrics = {
        scopes_count: bootstrap?.scopes?.length ?? null,
        candidates: 0, injected_count: 0, bootstrap_count: bootstrap?.hits?.length ?? 0,
        reason: !effectiveMemory.autoRecall ? 'disabled' : !keywords ? 'no_task' : 'unavailable',
      }
      if (autoRecallEnabled) {
        const recall = await maybeAutoRecall({
          execute: executeNativeTool, agent, signal,
          seen: runtime.autoRecallSeen, query: keywords, currentPath,
          bootstrapIds: memoryPrompt && bootstrap ? new Set(bootstrap.hits.slice(0, 6).map(hit => hit.id)) : undefined,
          title: relayTitle(taskText),
          relay: task?.source?.kind === 'agent-message' || /^Kode session message\s+/i.test(taskText ?? ''),
          metrics, onReason: value => { metrics.reason = value },
        })
        if (recall) input.push(recall)
      }
      if (!command && !options.nativeContinuation && effectiveMemory.enabled) {
        void memoryEvent('auto_recall', profile.type || 'dsh',
          autoRecallEvent(agent.id, effectiveMemory.botId, metrics, performance.now() - recallStart))
      }
      const trigger = useTriggerRule && delegationTriggerInput(settings, { codex, catalog: toolsCatalog })
      const taskBoard = useTaskBoard && taskBoardInput({ codex, catalog: toolsCatalog })
      // Send through the native protocol only; the DSH transcript retains the original user message.
      if (trigger) input.push(trigger)
      if (taskBoard) input.push(taskBoard)
      const partnerSkills = runtime.profile?.botCapabilities?.skills
      if (command && partnerSkills?.has(command.name)) {
        input.push(botSkillCommandInput(command.name, codex))
        command = undefined
      }
      const partnerIndex = !command && !options.nativeContinuation && runtime.partnerSkillThread !== binding.threadId
        && botSkillInput(partnerSkills, codex)
      if (partnerIndex) input.push(partnerIndex)
      const explicitFast = options.fast ?? fastPreference(this.ctx.sessionProjections?.stateOf(agent.session, 'kodeFast'), options)
      if (requestTool && runtime.tools?.some(tool => tool.name === nameSessionTool.name)) {
        input.push({ type: 'text', annotations: { audience: ['assistant'] }, text: `[Kode session metadata] After analyzing this task, call ${nameSessionTool.name} once. ${namingInstruction(settings)} Continue the user's task normally.` })
      }
      const fast = codex ? undefined : explicitFast
      const serviceTier = codex && explicitFast !== undefined ? explicitFast ? options.fastTier ?? 'fast' : 'default' : undefined
      const skillNames = messages.flatMap(message => [...(['user', 'human'].includes(message.source?.kind) ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '').matchAll(/(?:^|\s)\$([a-zA-Z][a-zA-Z0-9_:-]*)\b/g)].map(match => match[1]))
      const nativeSkillNames = skillNames.filter(name => !partnerSkills?.has(name))
      if (skillNames.length !== nativeSkillNames.length) {
        input.push(botSkillInput(new Map([...partnerSkills].filter(([name]) => skillNames.includes(name))), codex))
      }
      // Commit admission before sending. A crash cannot automatically repeat a
      // native turn with potentially irreversible tools; the user may follow up.
      const inputIds = messages.map(m => m.id)
      await this.profiles.patchBinding(agent.id, {
        ...threadPatch,
        ...(binding.agentSwitchBootstrap ? { agentSwitchBootstrap: false, ...(edit ? { historyEditId: edit.data.id } : {}) } : {}),
        ...(binding.historyEditBootstrap ? { historyEditBootstrap: false } : {}),
        ...(binding.forkBootstrap ? { forkBootstrap: false } : {}),
        ...(!edit && !binding.forkBootstrap && history.length ? { historyBootstrapped: true } : {}),
        ...(systemContext ? { systemContextSent: true } : {}),
        ...(memoryPrompt ? { memoryPromptThreadId: binding.threadId } : {}),
        seenInputs: [...seen, ...inputIds], inFlight: { inputIds, startedAt: Date.now() },
      })
      if (partnerIndex) runtime.partnerSkillThread = binding.threadId
      if (threadPatch) {
        try { await this.onThread(agent) }
        catch (error) { this.ctx.logger?.warn('Native tab synchronization failed: %s', error.message) }
      }
      if (context.length) appendPluginRecord(agent.session, 'plugin:kode/shell-context-consumed', { ids: context.map(row => row.id) })
      await agent.ctx.parallel('session/flush', agent.session)
      let text = '', reasoning = '', textIndex, reasoningIndex, textItemId, nextIndex = 0
      const shownQuestions = new Set()
      const streamed = new Set(), reasoningChannels=new Map()
      let conclusion, unflushedProgress = false
      function* closeSegment() {
        if (text) conclusion = text
        if (reasoningIndex === undefined && textIndex === undefined) return
        if (reasoningIndex !== undefined) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } }
        if (textIndex !== undefined) yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
        options.onAssistantMessageBoundary?.()
        unflushedProgress = true
        text = ''; reasoning = ''; textIndex = undefined; reasoningIndex = undefined; textItemId = undefined
        if (options.onAssistantMessageBoundary) nextIndex = 0
      }
      runtime.observing = Boolean(options.nativeContinuation)
      for await (const event of runtime.turn(input, { model: options.model, effort: options.reasoningEffort, fast, modelConfig: options.modelConfig, serviceTier, signal, command, skillNames: nativeSkillNames, observe: options.nativeContinuation })) {
        const { method, params } = event
        // The original user message is already in the DSH log.
        if (params?.item?.type === 'userMessage' && params.item.content?.some(part => typeof part.text === 'string' && stripTaskBoardInput(part.text) !== part.text)) continue
        if (compactBoundary(event)) compacted = true
        if (method === 'turn/completed' && params.turn?.status === 'completed') turnCompleted = true
        if (firstTitle && method === 'turn/completed' && params.turn?.status === 'completed' && firstTitle.accepts(true)) {
          const instruction = namingInstruction(settings)
          const context = [firstTitle.text.slice(0, 1400), (text || conclusion || '').trim().slice(0, 600)].filter(Boolean).join('\n')
          const naming = runtime.sampleTitle?.(params.turn.id, instruction)
            ?? (context && runtime.profile.sampleHarnessTitle ? Promise.resolve().then(() => runtime.profile.sampleHarnessTitle(options.model, context, instruction, runtime.lifetime.signal)) : undefined)
            ?? (printTitle && context ? sampleCliTitle(binding.profile, agent.session.header.cwd, options.model, context, instruction, runtime.lifetime.signal) : undefined)
          // A generic ACP may generate a native title without invoking Kode's
          // metadata tool or announcing session_info_update. Read its own entry.
          const suggestion = naming ?? (firstTitle.accepts() ? runtime.readCurrentTitle?.() : undefined)
          runtime.titleGeneration = suggestion?.then(title => {
            if (title && this.live.get(agent.id) === runtime) return firstTitle.save(title, Boolean(naming))
          }).catch(error => { if (!runtime.lifetime.signal.aborted) this.ctx.logger?.warn('Session title generation failed: %s', error.message) })
        }
        if (method === 'turn/started') options.onNativeTurnReady?.()
        const questions = codex && (method === 'item/started' || method === 'item/completed') && asyncQuestion(params.item)
        if (questions && !shownQuestions.has(params.item.id)) {
          yield* closeSegment()
          options.prepareStep?.()
          const callId = 'kode-async:' + JSON.stringify([params.threadId,params.turnId,params.item.id])
          this.logCall(agent,callId,'ask_user_question',{questions})
          this.logResult(agent,callId,[{type:'text',text:JSON.stringify({pending:true,callId})}])
          shownQuestions.add(params.item.id)
        }
        // Skip persisting per-token streaming deltas to the durable session log:
        // completed assistant/message records already store the full output, while
        // hundreds of delta events bloat session logs and slow down reopen replay.
        const isStreamingDelta = isNativeStreamingDelta(method)
        // Codex also emits a plaintext copy of a structured async question.
        // Its durable, answerable DSH tool row is the sole transcript entry.
        if (questions || (method === 'item/agentMessage/delta' && shownQuestions.has(params.itemId))
            || (method === 'item/completed' && shownQuestions.has(params.item?.id))) {
          if (!isStreamingDelta) this.recordNative(agent.session, { ...this.boundary(agent), event })
          continue
        }
        const messageOutput = method === 'item/agentMessage/delta' && params.delta || method === 'item/completed' && params.item?.type === 'agentMessage' && !streamed.has(params.item.id) && params.item.text
        const thoughtOutput = ['item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(method) && params.delta && (!reasoningChannels.has(params.itemId ?? 'reasoning') || reasoningChannels.get(params.itemId ?? 'reasoning') === method)
        const toolOutput = params.item && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageView', 'collabAgentToolCall'].includes(params.item.type)
        if (messageOutput || thoughtOutput || toolOutput) options.prepareStep?.()
        if (!isStreamingDelta) this.recordNative(agent.session, { ...this.boundary(agent), event })
        if (method === 'session/update' && params.update?.sessionUpdate === 'usage_update'
            && (textIndex !== undefined || reasoningIndex !== undefined || unflushedProgress)) {
          // Commit buffered output at an ACP progress boundary without settling open tools.
          yield* closeSegment()
          await agent.ctx.sessions.flush(agent.session)
          unflushedProgress = false
        }
        if (['item/reasoning/summaryTextDelta','item/reasoning/textDelta'].includes(method) && params.delta) {
          const id=params.itemId ?? 'reasoning'
          if(!reasoningChannels.has(id))reasoningChannels.set(id,method)
          if(reasoningChannels.get(id)===method){
            if (reasoningIndex === undefined) { reasoningIndex = nextIndex++; yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' } }
            reasoning += params.delta; yield { type: 'reasoning-delta', index: reasoningIndex, text: params.delta }
          }
        }
        let delta
        if (method === 'item/agentMessage/delta') { delta = params.delta; streamed.add(params.itemId) }
        if (method === 'item/completed' && params.item?.type === 'agentMessage' && !streamed.has(params.item.id)) delta = params.item.text
        if (delta) {
          const itemId = params.itemId ?? params.item?.id
          if (textIndex !== undefined && itemId && textItemId && itemId !== textItemId) yield* closeSegment()
          if (textIndex === undefined) { textIndex = nextIndex++; yield { type: 'block-start', index: textIndex, blockType: 'text' } }
          textItemId = itemId
          text += delta; yield { type: 'text-delta', index: textIndex, text: delta }
        }
        if (method === 'item/commandExecution/outputDelta' && params.delta && params.itemId) {
          const callId = runtime.callIdentity(params.turnId, params.itemId)
          const now = Date.now()
          if (runtime.nativeCalls.has(callId) && now - (toolProgress.get(callId) ?? 0) >= 1000) {
            toolProgress.set(callId, now)
            appendPluginRecord(agent.session, 'plugin:kode/tool-progress', { callId })
            await agent.ctx.sessions?.flush?.(agent.session)
          }
        }
        const item = params?.item
        if (method === 'item/completed' && item?.type === 'agentMessage') yield* closeSegment()
        if (item && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageView', 'collabAgentToolCall'].includes(item.type)) {
          yield* closeSegment()
          const callId = runtime.callIdentity(params.turnId, item.id)
          // Wait until completion to correlate the wrapper with a durable
          // local call. Local handlers that skip logCall contribute no evidence.
          const alreadyLogged = runtime.nativeCalls.has(callId)
          const key = item.type === 'commandExecution' && runtime.proxy?.definition.name === 'kode'
            && !alreadyLogged && kodeMcpCommandFingerprint(item)
          if (method === 'item/started' && key) {
            pendingMcpItems.set(callId, { item, time: performance.now() })
            continue
          }
          const pending = method === 'item/completed' ? pendingMcpItems.get(callId) : undefined
          if (pending) pendingMcpItems.delete(callId)
          if (method === 'item/completed' && !alreadyLogged && key) {
            const calls = runtime.localMcpCalls?.get(key)
            const earliest = (pending?.time ?? performance.now()) - 1000
            const match = calls?.findIndex(call => call.turnId === params.turnId && call.time >= earliest) ?? -1
            if (match >= 0) {
              calls.splice(match, 1)
              continue
            }
          }
          const descriptor = nativeToolDescriptor(item)
          if (method === 'item/started' && !alreadyLogged) {
            this.logCall(agent, callId, descriptor.name, descriptor.args)
            runtime.nativeCalls.add(callId)
            await agent.ctx.sessions?.flush?.(agent.session)
            unflushedProgress = false
          }
          if (method === 'item/completed') {
            if (!alreadyLogged) this.logCall(agent, callId, descriptor.name, descriptor.args)
            this.logResult(agent, callId, [{ type: 'text', text: item.kind || item.input ? JSON.stringify(item) : item.aggregatedOutput ?? JSON.stringify(item) }], ['failed', 'declined'].includes(item.status))
            runtime.nativeCalls.delete(callId)
            toolProgress.delete(callId)
            unflushedProgress = true
          }
        }
      }
      flushMcpItems()
      for (const callId of runtime.nativeCalls) this.logResult(agent, callId, [{ type: 'text', text: 'The Agent ended its turn without reporting the operation outcome.' }], true)
      runtime.nativeCalls.clear()
      yield* closeSegment()
      // Native providers own the summary. Carry one private continuation into
      // the next real prompt without scheduling another billable turn.
      const missed = guard && turnCompleted && missedProposal(requested, agent.session.snapshotEvents().slice(startIndex))
      if (checkMemory) {
        const backend = profile.type || 'dsh'
        const decision = missed ? 'remind' : !guard && requested ? 'unavailable' : 'allow'
        void memoryEvent('guard_eval', backend, { trigger: requested, trigger_kind: requested ? 'explicit' : compacted ? 'compact_boundary' : pending ? 'reminder' : 'none', decision, missed: Boolean(missed) })
        if (missed || (requested && !guard)) void memoryEvent('propose_skip', backend, { decision, reason: decision })
      }
      const reminder = compacted || missed
        ? { memoryReminderThreadId: binding.threadId, memoryMissed: missed || Boolean(pending && !checkMemory && binding.memoryMissed) }
        : pending && checkMemory ? { memoryReminderThreadId: null, memoryMissed: false } : {}
      await this.profiles.patchBinding(agent.id, {
        inFlight: null, lastOutcome: 'completed',
        ...reminder,
      })
      completed = true
      if (checkMemory && !readOnlyMemory && turnCompleted && toolsCatalog?.memoryConfig?.auto_digest?.enabled) {
        this.scheduleDigest(agent, { profile: runtime.profile, model: options.model, messages, conclusion, compacted, missedProposal: missed }, toolsCatalog)
      } else if (compacted) this.digests.compact(agent.id, this.ctx.get?.('kodeMessagingTools'))
      else if (command) this.digests.command(agent.id, command.name)
      else this.digests.drop(agent.id)
      yield { type: 'finish', reason: { kind: 'stop' } }
    } catch (error) {
      if (profile && !signal.aborted && requiresCliLogin(error, profile)) {
        appendPluginRecord(agent.session, 'plugin:kode/cli-login-required', { profileId: profile.id })
      }
      throw error
    } finally {
      if (runtime) {
        runtime.observing = false
        runtime.localMcpCalls?.clear()
      }
      this.busy.delete(agent.id)
      this.stepPreparers.delete(agent.id)
      if (completed && runtime?.extensionsStale) await this.closeSession(agent.id)
      if (!completed) {
        if (runtime) {
          await runtime.close(); this.live.delete(agent.id)
          flushMcpItems()
          for (const callId of runtime.nativeCalls) this.logResult(agent, callId, [{ type: 'text', text: 'Native operation interrupted; its outcome may be uncertain. Inspect the workspace before retrying.' }], true)
          runtime.nativeCalls.clear()
        }
        if (this.profiles.binding(agent.id)?.inFlight) await this.profiles.patchBinding(agent.id, { inFlight: null, lastOutcome: 'uncertain' })
      }
    }
  }
  async closeSession(id) { this.digests.close(id); const runtime = this.live.get(id); this.live.delete(id); await runtime?.close() }
  async invalidateExtensions(botId, options = {}) {
    const opts = botId && typeof botId === 'object' && !(botId instanceof Set) && !Array.isArray(botId)
      ? botId
      : { ...options, ...(botId !== undefined ? { botIds: botId } : {}) }
    const rawOwners = opts.botIds ?? opts.botId
    const owners = rawOwners == null
      ? null
      : rawOwners instanceof Set
        ? new Set([...rawOwners].filter(Boolean))
        : Array.isArray(rawOwners)
          ? new Set(rawOwners.filter(Boolean))
          : new Set([rawOwners].filter(Boolean))
    const sessionIds = opts.sessionIds
      ? new Set([...opts.sessionIds].filter(Boolean))
      : null
    const catalogOwners = opts.catalogBotId
      ? new Set([opts.catalogBotId, ...(owners ?? [])].filter(Boolean))
      : owners
    if (owners && owners.size === 0 && (!sessionIds || sessionIds.size === 0)) return { closed: [], stale: [] }
    const childOnly = opts.childOnly === true
    const closeIdle = opts.closeIdle !== false
    const clearModelCatalog = opts.clearModelCatalog === true

    this.extensionGeneration = (this.extensionGeneration ?? 0) + 1
    if (!owners && !sessionIds) this.resetExtensionRevision?.()

    if (clearModelCatalog) {
      this.catalogs.clear()
      this.catalogFailures.clear()
      this.diskCatalog.clear()
    } else if (catalogOwners && catalogOwners.size > 0) {
      for (const key of [...this.catalogs.keys()]) {
        const matched = [...catalogOwners].some(id =>
          childOnly ? key.includes(`:${id}:child:`) : (key.includes(`:${id}:main:`) || key.includes(`:${id}:child:`)),
        )
        if (matched) this.catalogs.delete(key)
      }
    } else if (!sessionIds) {
      // Global extension change: invalidate cached skill/command tables without
      // clearing warm global model catalogs or persisted disk cache.
      for (const entry of this.catalogs.values()) entry.commands?.clear?.()
    }

    const closing = []
    const closed = []
    const stale = []
    for (const [id, runtime] of this.live) {
      const botCtx = runtime.profile?.botContext
        ?? this.ctx?.agents?.get?.(id)?.session?.snapshotEvents?.().find(row => row.type === 'plugin:kode/bot-runtime')?.data
      const owner = botCtx?.botId
      const isChild = Boolean(botCtx?.child)
      const matchedBySession = Boolean(sessionIds?.has(id))
      const matchedByOwner = owners
        ? Boolean(owner && owners.has(owner) && (!childOnly || isChild))
        : (!sessionIds && (!childOnly || isChild))
      if (!matchedBySession && !matchedByOwner) continue
      if (this.busy.has(id) || !closeIdle) {
        runtime.extensionsStale = true
        stale.push(id)
      } else {
        closed.push(id)
        closing.push(this.closeSession(id))
      }
    }
    await Promise.allSettled([...closing, this.refreshScopedCommands?.()])
    return { closed, stale }
  }
  supportsSteering(agent) {
    const profile = this.profiles.binding(agent.id)?.profile ?? this.profiles.list().find(profile => profileRoute(profile.id) === agent.options?.provider)
    return this.profileSupportsSteering(profile, this.live.get(agent.id))
  }
  /** Profile/live steering support used when the Agent itself is not live. */
  supportsSteeringSession(sessionId) {
    return this.profileSupportsSteering(this.profiles.binding(sessionId)?.profile, this.live.get(sessionId))
  }
  profileSupportsSteering(profile, live) {
    return Boolean(profile && (['codex', 'claude', 'cursor', 'codebuddy', 'antigravity'].includes(profile.type) || profile.protocol === 'codex' || live?.supportsSteering?.()) && !live?.steeringUnsupported)
  }
  canSteer(id) { return this.live.get(id)?.canSteer?.() === true }
  async steer(agent, message, signal, { admit, accepted }) {
    const runtime = this.live.get(agent.id)
    if (!runtime?.canSteer?.()) return { status: 'not-ready' }
    const profile = this.profiles.binding(agent.id)?.profile
    const codex = profile?.type === 'codex' || profile?.protocol === 'codex'
    const input = await nativeInput([message], { codex, signal, attachments: agent.ctx.get?.('attachments') ?? this.ctx.get?.('attachments') })
    const useTriggerRule = shouldReadDelegationTrigger(agent.session, [message], runtime.tools)
    const useTaskBoard = shouldReadTaskBoard(agent.session, [message], runtime.tools, runtime.observing)
    if (useTriggerRule || useTaskBoard) {
      const [settings, toolsCatalog] = await Promise.all([
        useTriggerRule ? this.readIntegrationSettings(signal) : undefined,
        this.readSessionCatalog(agent, signal),
      ])
      const trigger = useTriggerRule && delegationTriggerInput(settings, { codex, steering: true, catalog: toolsCatalog })
      const taskBoard = useTaskBoard && taskBoardInput({ codex, steering: true, catalog: toolsCatalog })
      if (trigger) input.push(trigger)
      if (taskBoard) input.push(taskBoard)
    }
    const text = ['user', 'human'].includes(message.source?.kind) ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : ''
    const names = [...text.matchAll(/(?:^|\s)\$([a-zA-Z][a-zA-Z0-9_:-]*)\b/g)].map(match => match[1])
    if (codex && names.length) {
      const { skills } = await runtime.listSkills(signal)
      for (const name of new Set(names)) {
        const matches = skills.filter(skill => skill.name === name)
        if (matches.length > 1) throw new Error(`技能 ${name} 存在内容不同的同名副本，请先处理重复安装。`)
        if (matches.length === 1) input.push({ type: 'skill', name, path: matches[0].path })
      }
    }
    if (!runtime.canSteer() || !await admit()) return { status: 'not-ready' }
    const binding = this.profiles.binding(agent.id)
    try { await this.profiles.patchBinding(agent.id, { seenInputs: [...new Set([...(binding.seenInputs ?? []), message.id])], ...(binding.inFlight ? { inFlight: { ...binding.inFlight, inputIds: [...binding.inFlight.inputIds, message.id] } } : {}) }) }
    catch (error) { return { status: 'rejected', error } }
    try {
      const result = await runtime.steer(input, signal)
      accepted()
      appendPluginRecord(agent.session, 'plugin:kode/steering', { inputId: message.id, status: 'accepted', nativeTurnId: result.turnId, user: ['user', 'human'].includes(message.source?.kind) })
      await agent.ctx.sessions.flush(agent.session)
      return { status: 'accepted' }
    } catch (error) {
      if (error.rpcRejected) {
        const latest = this.profiles.binding(agent.id)
        await this.profiles.patchBinding(agent.id, { seenInputs: latest.seenInputs.filter(id => id !== message.id), ...(latest.inFlight ? { inFlight: { ...latest.inFlight, inputIds: latest.inFlight.inputIds.filter(id => id !== message.id) } } : {}) })
        return { status: 'rejected', error }
      }
      accepted()
      appendPluginRecord(agent.session, 'plugin:kode/steering', { inputId: message.id, status: 'uncertain' })
      await agent.ctx.sessions.flush(agent.session)
      return { status: 'uncertain', error }
    }
  }
  hasContinuation(id) { return this.live.get(id)?.hasContinuation?.() ?? false }
  async controlGoal(agent, input, signal, selection = {}) {
    const runtime = this.live.get(agent.id)
    if (!runtime?.goal || runtime.rpc.closed) throw new Error('原生会话尚未就绪，请稍后重试 /goal。')
    const result = await runtime.goal(input, signal, { model: selection.model, effort: selection.reasoningEffort })
    appendPluginRecord(agent.session, 'plugin:kode/goal-command', { input, result: result.text })
    await agent.ctx.sessions.flush(agent.session)
    return result.text
  }
  async renameSession(agent, title, signal) {
    const binding = this.profiles.binding(agent.id)
    const protocol = binding?.profile.protocol ?? binding?.profile.type
    if (!binding?.threadId || !['codex', 'claude'].includes(protocol)) return false
    const live = this.live.get(agent.id)
    if (live?.rename) {
      try { await live.rename(title, signal); return true }
      catch (error) {
        // Older Claude ACPs lack the session-index extension. The host can
        // still write Claude's persisted title beside the native transcript.
        if (protocol === 'claude' && error.code === -32601) return false
        throw error
      }
    }
    if (protocol === 'claude') return false
    const runtime = await createNativeSession(await this.resolveProfile(binding.profile, agent), agent.session.header.cwd ?? process.cwd())
    this.probes.add(runtime)
    try { await runtime.initialize(signal); runtime.threadId = binding.threadId; await runtime.rename(title, signal); return true }
    finally { this.probes.delete(runtime); await runtime.close() }
  }
  async closeType(type) { await Promise.all([...this.live.keys()].filter(id => this.profiles.binding(id)?.profile.type === type).map(id => this.closeSession(id))) }
  async close() {
    this.stop.abort(new Error('Agent adapter closed'))
    for (const timer of this.refreshTimers) clearTimeout(timer)
    this.refreshTimers.clear()
    await Promise.all([...this.live.keys()].map(id => this.closeSession(id)).concat([...this.probes].map(s => s.close())))
    await Promise.allSettled([...this.catalogs.values()].map(catalog => catalog.models))
    await Promise.allSettled([...this.catalogs.values()].map(catalog => catalog.probe).filter(Boolean))
    await this.diskCatalogSaving
  }
}

export async function installAgentRuntime(ctx, config) {
  const goalSchema = z.object({ objective: z.string(), status: z.string() }).passthrough().nullable()
  ctx.effect(() => ctx.sessionProjections.register({ key: 'kodeGoal', stateVersion: 1, stateSchema: goalSchema, init: () => null,
    apply: (state, event) => isSessionClear(event) ? null : event.type === 'plugin:kode/goal-state' ? event.data.goal : state,
    wire: { viewSchema: goalSchema, view: state => state },
  }), 'kode.goal-projection')
  const loginSchema = z.object({ profileId: z.string(), seq: z.number() }).nullable()
  ctx.effect(() => ctx.sessionProjections.register({
    key: 'kodeCliLoginRequired', stateVersion: 1, stateSchema: loginSchema, init: () => null,
    apply: (state, event) => isSessionClear(event) ? null : event.type === 'plugin:kode/cli-login-required'
      ? { profileId: event.data.profileId, seq: event.seq } : state,
    wire: { viewSchema: loginSchema, view: state => state },
  }), 'kode.cli-login-projection')
  const bindingSchema = z.object({ profileId: z.string(), name: z.string(), type: z.string(), uiChannel: z.string() }).nullable()
  ctx.effect(() => ctx.sessionProjections.register({ key: 'kodeAgent', stateVersion: 1, stateSchema: bindingSchema, init: () => null,
    apply: (state, event) => event.type === 'plugin:kode/agent-binding' ? event.data : state,
    wire: { viewSchema: bindingSchema, view: state => state },
  }), 'kode.agent-binding-projection')
  const [profiles, types] = await Promise.all([
    (config.sharedBackendState && config.backendClient ? new BackendAgentProfiles(config.backendClient, config.agentProfilesFile) : new AgentProfiles(config.agentProfilesFile)).open(config.agentProfiles ?? []),
    agentDefaults(),
  ])
  if (config.sharedBackendState && config.backendClient) {
    const { importBackendProfiles } = await import('./workbench-import.js')
    if (!profiles.authorityNodeId) await importBackendProfiles(config.backendClient, profiles)
  }
  await profiles.ensureBuiltins(builtinProfiles(types))
  const runtimes = new Map(Object.entries(types).filter(([key]) => key !== 'dsh'))
  const adapter = new AgentRuntimeAdapter(ctx, profiles, {
    modelCatalogCacheFile: config.modelCatalogCacheFile,
    integrationSettings: signal => config.backendClient?.call('/api/v1/messaging/integrations', undefined, signal),
    sessionToolsCatalog: (agent, signal) => ctx.get?.('kodeMessagingTools')?.readCatalog?.(agent.id, signal),
    onThread: async (agent, changedTitle) => {
      if (!config.sharedBackendState || !config.backendClient) {
        if (changedTitle) await adapter.renameSession(agent, changedTitle)
        return
      }
      const { saveNativeTab } = await import('./workbench-import.js')
      const title = changedTitle ?? ctx.get('sessionTitle')?.get(agent.session)?.title
      return saveNativeTab(config.backendClient, profiles, agent, title, {
        syncNativeTitle: Boolean(changedTitle),
        renameNative: nativeTitle => adapter.renameSession(agent, nativeTitle),
      })
    },
    resolveProfile: async (profile, agent) => {
      const runtime = runtimes.get(profile.type)
      if (!runtime) throw new Error('此 Agent 的执行插件已拔出。')
      return runtime.nativeProfile ? runtime.nativeProfile(profile, agent) : profile
    },
  })
  const routes = () => [...new Set([...profiles.list(), ...Object.values(profiles.bindings).map(b => b.profile)].filter(p => runtimes.has(p.type)).map(p => profileRoute(p.id)))]
  let registration
  const refresh = () => {
    adapter.catalogs.clear()
    if (registration) registration.replace(routes())
    else if (routes().length) registration = ctx.llm.registerAdapter(routes(), adapter)
  }
  refresh()
  if (profiles.usesSharedRegistry) profiles.onProfilesChanged = refresh
  const service = { profiles, adapter, refresh, commandOwners: new Map(), appearance: config.backendClient ? new SessionAppearance(config.backendClient, profiles, config) : undefined,
    get types() { return Object.fromEntries([...runtimes].map(([id, spec]) => [id, { name: spec.name, executable: spec.executable, available: spec.available }])) },
    hasRuntime: type => runtimes.has(type), driver: type => runtimes.get(type)?.driver,
    channelFor: type => runtimes.get(type)?.uiChannel ?? 'native',
    mountCommands: agent => {
      const selection = agent.options?.provider
      const profile = profiles.binding(agent.id)?.profile ?? profiles.list().find(row => profileRoute(row.id) === selection)
      void mountNativeCommands(agent, service, profile).catch(error => ctx.logger.warn('Native command mount failed: %s', error.message))
    },
    recordBinding: (agent, profile, context) => {
      if (context) appendPluginRecord(agent.session, 'plugin:kode/bot-runtime', context)
      appendPluginRecord(agent.session, 'plugin:kode/agent-binding', { profileId: profile.id, name: profile.name, type: profile.type, uiChannel: runtimes.get(profile.type)?.uiChannel ?? 'native' })
      void mountNativeCommands(agent, service, profile).catch(error => ctx.logger.warn('Native command mount failed: %s', error.message))
    },
    registerRuntime(type, spec) {
      if (runtimes.has(type)) throw new Error(`Agent runtime already installed: ${type}`)
      runtimes.set(type, spec)
      refresh()
      ctx.emit('kode/runtimes-changed')
      return async () => {
        if (runtimes.get(type) !== spec) return
        runtimes.delete(type)
        refresh()
        await ctx.parallel('kode/runtime-removed', type)
        ctx.emit('kode/runtimes-changed')
      }
    },
  }
  // A dropped or refreshed catalog can leave a saved delegation route unadvertised.
  adapter.onCatalogsChanged = () => ctx.get?.('kodeDelegationRouteAudit')?.schedule?.()
  adapter.refreshScopedCommands = () => Promise.allSettled(
    [...service.commandOwners.values()].map(owner => owner.refreshPartnerSkills?.()))
  adapter.onCommands = (agent, commands) => service.commandOwners.get(agent.id)?.update?.(commands)
  ctx.provide('kodeAgents', service)
  ctx.on('agent/disposed', ({ agent }) => { service.commandOwners.delete(agent.id); void adapter.closeSession(agent.id).catch(error => ctx.logger.warn('Kode Agent cleanup failed: %s', error.message)) })
  ctx.effect(() => async () => { registration?.(); await adapter.close(); await profiles.chain }, 'kode.agent-runtimes')
  return service
}
