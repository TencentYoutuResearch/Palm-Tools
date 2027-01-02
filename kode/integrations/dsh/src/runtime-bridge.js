import { emptySessionActivity, foldSessionActivity, sessionActivityView } from './session-activity.js'
import { archiveDshSession } from './session-archive.js'
import { controllerOwner, invalidateSessionList, readSessionList, readSessionListSnapshot, sessionListRevision } from './session-list-read.js'
import { eventLoopLagMs, memoryUsageMb, recordPerfEvent, startupTrace } from './startup-trace.js'
import { coldHistoryBudget, coldHistoryNextBudgetAt } from './startup-priority.js'
import { ByteBudgetLruCache } from './byte-lru-cache.js'
import { requireProfileExecutable } from './agent-defaults.js'
import { queueOrigin } from './queue-steering.js'
import { relayImages } from './message-pages.js'
import { creationModelPreference, cursorModelVariant, resolveDefaultSelection } from './model-alias.js'
import { appendPluginRecord } from './session-store-compat.js'
import { appendFastPreference } from './model-fast.js'
import { appendModelConfigPreference } from './model-config.js'
import { COLD_INSPECTION_RETRY_MS, needsEmptySessionCheck, setupOnlySession, sessionInspector, noteEmptySessionCheck, sessionTitle, lastSessionTitle, oversizedNegativeCacheHit } from './empty-session.js'
/** Only uploaded files may be read by the host on behalf of a PA input. */
export async function paInputContent(payload) {
  const content = payload.text?.trim() ? [{ type: 'text', text: payload.text }] : []
  if (!payload.attachments?.length) return content
  const root = await realpath(join(tmpdir(), 'kode-attachments'))
  let total = 0
  for (const file of payload.attachments) {
    const path = await realpath(file.path)
    const info = await stat(path)
    total += info.size
    if (dirname(dirname(path)) !== root || !/^[a-zA-Z0-9_-]{8,64}$/.test(basename(dirname(path)))
      || basename(path) !== file.name || !info.isFile() || info.size !== file.size || total > 50 * 1024 * 1024) {
      throw new Error('Invalid PA attachment')
    }
    if (/^image\/(png|jpeg|webp|gif)$/.test(file.mime)) {
      content.push({ type: 'image', mediaType: file.mime, data: await readFile(path, 'base64') })
    } else content.push({ type: 'text', text: 'Attached file: ' + path })
  }
  return content
}

/** Project the existing dsh runtime into Kode. Never run a second Agent loop. */
import { randomUUID, createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, dirname, basename } from 'node:path'
import { stat, readFile, realpath } from 'node:fs/promises'
import { profileRoute } from './agent-profiles.js'
import { importSavedSession } from './workbench-import.js'
import { ensureCursorCliChat } from './cursor-storage.js'
import { updateOpenTabs } from './saved-session-state.js'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { symbols } from '@deepseek-ai/cordis'
import { installRuntimeInteractions, questionSchema, questionAnswer } from './runtime-interactions.js'
import { sessionSubagents, subagentToolMeta } from './native-subagents.js'
import { forgetRestartSession, lastTurnInterruption, noteRestartManualRetry } from './restart-resume.js'
import { previewFromHistory } from './session-message-preview.js'

const rolePermissionModes = { plan: 'read-only', default: 'workspace-write', acceptEdits: 'workspace-write', bypassPermissions: 'danger-full-access' }
const rolePermissionEvent = 'plugin:kode/role-permission'
const presetRank = ['read-only', 'workspace-write', 'danger-full-access']

export function permissionSnapshot(service, session, row) {
  if (!service) return {}
  return { permission_mode: session ? service.current(session) : row?.projections?.values?.permissions?.currentValue, permission_modes: service.catalog().options.map(option => ({ id: option.value, label: option.name, description: option.description ?? '' })) }
}

const PREFIX = '/api/v1/messaging/runtime/'
// v2 could certify histories without folding their session/title events.
const HISTORY_PROJECTION_VERSION = 4
const PUBLISH_BATCH_MAX_BYTES = 2 * 1024 * 1024
const PUBLISH_EVENT_MAX_BYTES = 1536 * 1024
const PUBLISH_CHUNK_MAX_EVENTS = 128
// Periodic work comes after command admission. Bound cold history replay so
// the local UI and command mailbox get a chance between batches.
const BACKGROUND_COLD_BATCH = 1
const BACKGROUND_COLD_INTERVAL_MS = 2000
const STARTUP_DIRECTORY_TTL_MS = 30_000
const NON_INITIAL_DIRECTORY_TTL_MS = 5_000
const POLICY_CHECK_INTERVAL_MS = 10_000
const FULL_PUBLISH_FALLBACK_MS = 60_000
const WARM_HISTORY_AGE_MS = 24 * 60 * 60 * 1000
const WARM_HISTORY_IDLE_MS = 10000
const COLD_HISTORY_AGE_MS = 7 * WARM_HISTORY_AGE_MS
const COLD_HISTORY_IDLE_MS = 30000
const LEGACY_PREVIEW_DELAY_MS = 60_000
const COLD_ERROR_BASE_BACKOFF_MS = 2_000
const COLD_ERROR_MAX_BACKOFF_MS = 300_000
const KNOWN_DTO_JSON_MAX_BYTES = 4 * 1024 * 1024
const HISTORY_CACHE_MAX_BYTES = 4 * 1024 * 1024
const RETIRED_CONTINUED_LIMIT = 512
const RETIRED_CONTINUED_MS = 10 * 60 * 1000
/** How long a creation may wait for a cold model catalog before going ahead
 *  with the requested model and letting the probe finish in the background. */
const CREATE_MODEL_WAIT_MS = 1500
/** A stalled queue is offered one more start at this interval. Each attempt is
 *  logged and the driver never renews its own retry budget for it. */
const STALLED_REWAKE_MS = 5 * 60_000
const TRUNCATED_SUFFIX = '\n...[truncated for sync]'
const textOf = content => (content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')

function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string') return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  const buf = Buffer.allocUnsafe(budget)
  const end = buf.write(text, 'utf8')
  return buf.toString('utf8', 0, end) + TRUNCATED_SUFFIX
}

// Only locally constructed snapshots have a fixed shape. Six bytes per
// UTF-16 unit covers JSON escapes, including lone surrogates.
const streamSizes = new WeakMap()
function capEventForPublish(event) {
  const upper = streamSizes.get(event)
  if (upper <= PUBLISH_EVENT_MAX_BYTES) return { event, bytes: upper }
  let bytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
  if (bytes <= PUBLISH_EVENT_MAX_BYTES) return { event, bytes }
  const payload = { ...(event.payload ?? {}) }
  if (Array.isArray(payload.content)) {
    const contentBudget = Math.floor(PUBLISH_EVENT_MAX_BYTES / 3)
    let used = 0
    const nextContent = []
    for (const part of payload.content) {
      const partBytes = Buffer.byteLength(JSON.stringify(part), 'utf8')
      if (used + partBytes <= contentBudget) {
        nextContent.push(part)
        used += partBytes
      } else if (part?.type === 'text' && typeof part.text === 'string' && used < contentBudget) {
        const remain = Math.max(256, contentBudget - used)
        nextContent.push({ ...part, text: truncateUtf8(part.text, remain) })
        used = contentBudget
      }
    }
    payload.content = nextContent
  }
  const fieldBudget = Math.floor(PUBLISH_EVENT_MAX_BYTES / 2)
  if (typeof payload.output === 'string' && Buffer.byteLength(payload.output, 'utf8') > fieldBudget) {
    payload.output = truncateUtf8(payload.output, fieldBudget)
  }
  if (typeof payload.text === 'string' && Buffer.byteLength(payload.text, 'utf8') > fieldBudget) {
    payload.text = truncateUtf8(payload.text, fieldBudget)
  }
  if (payload.input !== undefined && Buffer.byteLength(JSON.stringify(payload.input), 'utf8') > fieldBudget) {
    payload.input = typeof payload.input === 'string'
      ? truncateUtf8(payload.input, fieldBudget)
      : { _truncated: true, preview: truncateUtf8(JSON.stringify(payload.input), 4096) }
  }
  let capped = { ...event, payload }
  bytes = Buffer.byteLength(JSON.stringify(capped), 'utf8')
  if (bytes > PUBLISH_EVENT_MAX_BYTES) {
    const minimal = { ...(event.payload ?? {}) }
    if (Array.isArray(minimal.content)) minimal.content = []
    if (typeof minimal.output === 'string') minimal.output = truncateUtf8(minimal.output, 65536)
    if (typeof minimal.text === 'string') minimal.text = truncateUtf8(minimal.text, 65536)
    if (minimal.input !== undefined) minimal.input = typeof minimal.input === 'string' ? truncateUtf8(minimal.input, 8192) : { _truncated: true }
    capped = { ...event, payload: minimal }
    bytes = Buffer.byteLength(JSON.stringify(capped), 'utf8')
  }
  return { event: capped, bytes }
}

function* chunkPublication(dtoBytes, publication) {
  if (!publication.length) { yield { events: [], bytes: dtoBytes, final: true }; return }
  let current = []
  let currentBytes = dtoBytes + 64
  for (const raw of publication) {
    const { event, bytes } = capEventForPublish(raw)
    const nextBytes = currentBytes + bytes + 2
    if (current.length && (current.length >= PUBLISH_CHUNK_MAX_EVENTS || nextBytes > PUBLISH_BATCH_MAX_BYTES)) {
      yield { events: current, bytes: currentBytes, final: false }
      current = []
      currentBytes = dtoBytes + 64
    }
    current.push(event)
    currentBytes += bytes + 2
  }
  yield { events: current, bytes: currentBytes, final: true }
}

function publicationChunk(entry, events, start, finish) {
  const dto = finish ? entry.dto : entry.baseDto
  return {
    session_id: entry.row.sessionId,
    dto: entry.replayId ? {
      ...dto,
      dsh_history_replay: {
        id: entry.replayId,
        start,
        finish,
        cold: Boolean(entry.coldReplay),
        ...(entry.replayTailStart !== undefined ? { tail_start: entry.replayTailStart } : {}),
      },
    } : dto,
    events,
  }
}

export function dshUsage(usage) {
  const n = value => Number.isSafeInteger(value) && value > 0 ? value : 0
  const cached = n(usage?.cacheReadTokens) + n(usage?.cacheWriteTokens)
  const input = n(usage?.inputTokens) + cached
  const output = n(usage?.outputTokens) + n(usage?.reasoningTokens)
  return input + output > 0 ? { input_tokens: input, output_tokens: output, cached_tokens: cached } : undefined
}

export function projectSessionEvent(event, messageId, interruption) {
  const key = `log:${event.seq}`, data = event.data ?? {}
  if (event.type === 'user/message' || event.type === 'assistant/message') {
    const message = event.type === 'user/message' ? data : data.message
    if (!message) return []
    const text = textOf(message.content)
    // DSH has no native PTY token tally. Forward the same usage the local
    // usage recorder writes so the PA evaluation ledger can attribute real
    // partner token consumption to a published `dsh:*` turn.
    const usage = event.type === 'assistant/message' ? dshUsage(data.usage) : undefined
    return [{ key, kind: 'message', payload: { id: messageId ?? message.id ?? key, role: event.type === 'user/message' ? 'user' : 'assistant', text, content: message.content, source_kind: message.source?.meta?.pa_system ? 'pa-system' : message.source?.kind, meta: message.meta ?? message.source?.meta,
      ...(usage ? { usage, generation_id: message.id } : {}),
      ...(message.source?.form === 'relay' && { source_form: 'relay' }),
      ...(message.source?.kind === 'agent-message' && { images: relayImages(text) }),
      ...(message.source?.reportKind ? { source_report_kind: message.source.reportKind, source_title: message.source.title } : {}), streaming: false } }]
  }
  if (event.type === 'tool/call') {
    const subagent = subagentToolMeta(data.name, data.arguments)
    return [{ key, kind: 'tool_use', payload: { id: data.callId, name: data.name, input: data.arguments, status: 'running', ...(subagent ? { subagent } : {}) } }]
  }
  if (event.type === 'tool/result') return [{ key, kind: 'tool_use', payload: { id: data.message?.toolCallId ?? data.message?.source?.callId, output: textOf(data.message?.content ?? data.content), content: (data.message?.content ?? data.content ?? []).filter(part => part.type === 'image' || part.type === 'input_image'), status: data.message?.isError || data.isError ? 'error' : 'ok' } }]
  if (event.type === 'turn/start') return [{ key, kind: 'session.status', payload: { status: 'busy' } }]
  if (event.type === 'turn/end') {
    const error = turnError(event)
    return [{ key, kind: 'session.status', payload: { status: 'idle', ...interruption, ...(error && { turn_error: error }) } }]
  }
  if (event.type === 'plugin:kode/tool-progress') return [{
    key, kind: 'tool_use', payload: { id: data.callId, status: 'progress' },
  }]
  if (event.type === 'plugin:kode/steering' && data.status === 'accepted' && data.user === true) return [{
    key, kind: 'meta', payload: { user_interaction: 'steer' },
  }]
  if (event.type === 'plugin:kode/manual-stop') return [{
    key, kind: 'meta', payload: { user_interaction: 'stop' },
  }]
  if (event.type === 'plugin:kode/shared-interaction') return data.state === 'open'
    ? [{ key, kind: data.kind, payload: data.payload }]
    : [{ key, kind: 'interaction.resolved', payload: { request_id: data.id } }, { key: `${key}:clear`, kind: 'session.attention_cleared', payload: {} }]
  return []
}

function turnError(event) {
  const reason = event?.data?.reason
  return reason?.kind === 'error' ? (reason.error?.message || 'Agent turn failed').slice(0, 1000) : undefined
}

function tailEventFingerprint(event) {
  if (!event) return null
  return createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 24)
}

// Explicit API creations are navigable before their first turn, including after restart.
const isPublishedDraft = id => /^mobile-open-[0-9a-f]{64}$/.test(id)
const hasConversationActivity = agent => agent.status === 'running' || agent.inbox?.hasPending
  || agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length
  || agent.session.snapshotEvents?.().some(event => ['turn/start', 'user/message', 'assistant/message', 'request/header'].includes(event.type))

async function assertExistingDirectory(cwd, message = 'Choose an existing absolute directory on the execution Host') {
  if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) throw new Error(message)
  let info
  try { info = await stat(cwd) } catch { throw new Error(message) }
  if (!info.isDirectory()) throw new Error(message)
}

export class RuntimeBridge {
  pendingRelease = new WeakSet()

  async releaseOnIdle(agent) {
    if (!agent || agent.status !== 'idle' || !this.pendingRelease.delete(agent)) return
    if (this.service('agents')?.get?.(agent.id) !== agent || agent.inbox?.hasPending
      || agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length) return
    await this.service('kodeNativeFactory')?.release?.(agent.id)
  }

  constructor(ctx, backend, {
    runtime = 'dsh',
    intervalMs = 500,
    idlePublishIntervalMs,
    fullPublishIntervalMs,
    coldErrorBaseBackoffMs = COLD_ERROR_BASE_BACKOFF_MS,
    coldErrorMaxBackoffMs = COLD_ERROR_MAX_BACKOFF_MS,
    historyCacheMaxBytes = HISTORY_CACHE_MAX_BYTES,
    dtoJsonCacheMaxBytes = KNOWN_DTO_JSON_MAX_BYTES,
    activityHost, activityRegistry,
    restartFile = '',
  } = {}) {
    this.backgroundColdNextAt = 0
    this.ctx = ctx; this.backend = backend; this.runtime = runtime; this.intervalMs = intervalMs
    this.activityHost = activityHost
    this.activityRegistry = activityRegistry
    this.restartFile = restartFile
    this.idlePublishIntervalMs = idlePublishIntervalMs ?? Math.max(intervalMs, 5000)
    this.fullPublishIntervalMs = fullPublishIntervalMs ?? Math.max(this.idlePublishIntervalMs * 12, FULL_PUBLISH_FALLBACK_MS)
    this.coldErrorBaseBackoffMs = coldErrorBaseBackoffMs
    this.coldErrorMaxBackoffMs = coldErrorMaxBackoffMs
    this.bootId = randomUUID(); this.stop = new AbortController(); this.ids = new Map(); this.pending = new Map(); this.extra = new Map(); this.results = new Map(); this.streams = new Map(); this.known = null
    this.knownDtoJson = new ByteBudgetLruCache({ maxBytes: dtoJsonCacheMaxBytes })
    this.historyCache = new ByteBudgetLruCache({ maxBytes: historyCacheMaxBytes })
    this.liveState = new Map(); this.continued = new Map(); this.answeredContinued = new Set(); this.coldStamps = new Map(); this.setupOnlyStamps = new Map()
    this.coldTailState = new Map()
    this.retiredContinued = new Map()
    this.longPoll = true; this.publishActive = null; this.publishQueued = null; this.initialPublishDone = false; this.coldRound = new Set(); this.warmColdNextAt = Date.now() + WARM_HISTORY_IDLE_MS; this.oldColdNextAt = Date.now() + COLD_HISTORY_IDLE_MS; this.dirty = true; this.dirtyIds = new Set(); this.fullPublishNeeded = true; this.lastPublishAt = 0; this.lastFullPublishAt = 0
    this.lastDirectoryItems = null; this.lastDirectoryOwner = null; this.lastDirectoryRevision = -1; this.lastArchivedKey = null; this.hasDeferredCold = false
    this.coldQueue = new Map(); this.oversizedNegative = new Map()
    this.publishWake = null; this.commandTask = null; this.publishTask = null; this.policyCheckPending = null
    this.coldRetries = new Map()
    this.startupDirectory = null
    this.stalledWakeAt = new Map()
  }
  clearSessionState(sessionId) {
    for (const [id, stream] of this.streams) if (stream.sessionId === sessionId) this.streams.delete(id)
    this.extra.delete(sessionId)
    this.stalledWakeAt.delete(sessionId)
    this.coldQueue.delete(sessionId)
    this.coldRetries.delete(sessionId)
    this.oversizedNegative.delete(sessionId)
    this.historyCache.delete(sessionId)
    this.liveState.delete(sessionId)
    this.coldTailState.delete(sessionId)
    this.knownDtoJson.delete(sessionId)
  }
  pruneRetiredContinued(now = Date.now()) {
    for (const [id, entry] of this.retiredContinued) {
      if (entry.expiresAt > now && this.retiredContinued.size <= RETIRED_CONTINUED_LIMIT) break
      this.retiredContinued.delete(id)
    }
  }
  forgetExitedSession(sessionId) {
    this.known.delete(sessionId)
    this.ids.delete(sessionId)
    this.coldStamps.delete(sessionId)
    this.clearSessionState(sessionId)
    const ids = this.continued.get(sessionId)
    this.continued.delete(sessionId)
    if (!ids?.size) return
    // The persisted projection can lag an answer. Keep a short, bounded
    // record so a quick re-open still suppresses that already-answered card.
    const answered = new Set()
    for (const id of ids) {
      this.pending.delete(id)
      if (this.answeredContinued.delete(id)) answered.add(id)
    }
    this.retiredContinued.set(sessionId, { ids, answered, expiresAt: Date.now() + RETIRED_CONTINUED_MS })
    this.pruneRetiredContinued()
  }
  restoreContinued(sessionId) {
    const recent = this.retiredContinued.get(sessionId)
    if (!recent) return
    this.retiredContinued.delete(sessionId)
    if (recent.expiresAt <= Date.now()) return
    this.continued.set(sessionId, recent.ids)
    for (const id of recent.answered) this.answeredContinued.add(id)
  }
  classifyColdTier(row, now = Date.now()) {
    const age = !row.running && Number.isFinite(row.updatedAt) ? now - row.updatedAt : 0
    if (age > COLD_HISTORY_AGE_MS) return 'old'
    if (age > WARM_HISTORY_AGE_MS) return 'warm'
    return 'recent'
  }
  tierDueAt(tier) {
    if (tier === 'old') return this.oldColdNextAt
    if (tier === 'warm') return this.warmColdNextAt
    if (tier === 'legacyPreview') return this.legacyPreviewNextAt ?? Infinity
    return 0
  }
  effectiveColdDueAt(entry) {
    const retry = this.coldRetries.get(entry.sessionId)
    const retryDue = retry?.stamp === entry.stampHash ? retry.retryAt : 0
    return Math.max(entry.dueAt ?? 0, this.tierDueAt(entry.tier), retryDue)
  }
  syncColdQueueEntry(item, now = Date.now()) {
    const { row, agent, stampHash, unchanged, previewOnly, legacyPreview, oversizedCached } = item
    const negativelyCached = Boolean(oversizedCached || (stampHash && this.oversizedNegative.get(row.sessionId)?.stampHash === stampHash))
    if (agent || negativelyCached || (unchanged && !legacyPreview)) {
      this.coldQueue.delete(row.sessionId)
      return
    }
    const tier = previewOnly ? 'recent' : legacyPreview ? 'legacyPreview' : this.classifyColdTier(row, now)
    const retry = this.coldRetries.get(row.sessionId)
    const retryDue = retry?.stamp === stampHash ? retry.retryAt : 0
    this.coldQueue.set(row.sessionId, {
      sessionId: row.sessionId,
      tier,
      updatedAt: row.updatedAt ?? 0,
      running: Boolean(row.running),
      dueAt: retryDue,
      stampHash,
      legacyPreview,
      previewOnly,
    })
  }
  nextColdDueAt(now = Date.now()) {
    if (!this.coldQueue.size) return Infinity
    let earliest = Infinity
    for (const entry of this.coldQueue.values()) {
      const due = this.effectiveColdDueAt(entry)
      if (due < earliest) earliest = due
    }
    if (!Number.isFinite(earliest)) return Infinity
    if (coldHistoryBudget(BACKGROUND_COLD_BATCH) === 0) {
      const budgetAt = coldHistoryNextBudgetAt()
      if (budgetAt > now) earliest = Math.max(earliest, budgetAt)
    }
    return Math.max(earliest, this.backgroundColdNextAt)
  }
  hasDueColdBackfill(now = Date.now()) {
    if (!this.initialPublishDone || !this.known || !(this.lastDirectoryItems instanceof Map)) return false
    if (!this.coldQueue.size) return false
    if (coldHistoryBudget(BACKGROUND_COLD_BATCH) <= 0) return false
    return this.nextColdDueAt(now) <= now
  }
  archivedKeyNow() {
    const archived = this.service('workspaceRegistry')?.archivedSessionIds ?? []
    return [...new Set(archived)].sort().join('\0')
  }
  nextPublishDelay(now = Date.now()) {
    if (this.dirtyIds.size > 0) return Math.min(100, this.intervalMs)
    if (this.needsIncrementalPublish()) return this.intervalMs
    if (this.needsFullPublish()) return this.intervalMs
    const untilFull = Math.max(200, this.fullPublishIntervalMs - (now - this.lastFullPublishAt))
    const coldDue = this.nextColdDueAt(now)
    if (Number.isFinite(coldDue)) {
      const untilCold = Math.max(0, coldDue - now)
      if (untilCold === 0) return Math.min(this.intervalMs, untilFull)
      return Math.min(untilFull, untilCold)
    }
    return untilFull
  }
  markDirty(sessionId = null, { structural = false } = {}) {
    this.dirty = true
    if (sessionId) this.dirtyIds.add(sessionId)
    if (structural || !sessionId) {
      this.fullPublishNeeded = true
      this.startupDirectory = null
      invalidateSessionList(this.service('sessionController'))
    }
    this.wakePublish()
  }
  wakePublish() {
    const wake = this.publishWake
    if (wake) { this.publishWake = null; wake() }
  }
  sleepAbortable(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms)
      const signal = this.stop.signal
      function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
      signal.addEventListener('abort', done, { once: true })
      if (signal.aborted) done()
    })
  }
  sleepPublish(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms)
      const signal = this.stop.signal
      const self = this
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        if (self.publishWake === done) self.publishWake = null
        resolve()
      }
      this.publishWake = done
      signal.addEventListener('abort', done, { once: true })
      if (signal.aborted) done()
    })
  }
  service(name) { return this.ctx.get?.(name) ?? this.ctx[name] }
  invalidateSettings(ns) {
    return ns === 'ui-conversation'
  }
  /** Busy-send preference shared with the desktop composer's busyEnter setting. */
  busySendMode() {
    const settings = this.service('settings')
    if (!settings?.describe) return 'queue'
    try {
      const row = settings.describe().find?.(entry => entry.ns === 'ui-conversation')
      if (!row) return 'queue'
      return row.value?.busyEnter === 'steer' ? 'steer' : 'queue'
    } catch (error) {
      this.ctx.logger?.warn?.('Kode: could not read ui-conversation.busyEnter: %s', error?.message ?? error)
      return 'queue'
    }
  }
  steeringAvailable(agent, sessionId) {
    const adapter = this.service('kodeAgents')?.adapter
    if (!adapter) return false
    if (agent && typeof adapter.supportsSteering === 'function') return adapter.supportsSteering(agent) === true
    return adapter.supportsSteeringSession?.(sessionId) === true
  }
  inputMode(sessionId, payload) {
    const explicit = payload.mode === 'steer' || payload.mode === 'queue' ? payload.mode : undefined
    if ((explicit ?? this.busySendMode()) !== 'steer') return 'queue'
    const agent = this.service('agents')?.get?.(sessionId)
    return agent?.status === 'running' && this.steeringAvailable(agent, sessionId) ? 'steer' : 'queue'
  }
  get ownsRuntime() { return !this.stop.signal.aborted && Date.now() < (this.runtimeLeaseUntil ?? 0) }
  updateRuntimeLease(until) {
    const wasOwner = this.ownsRuntime
    this.runtimeLeaseUntil = until
    clearTimeout(this.runtimeLeaseExpiry)
    if (this.ownsRuntime) {
      this.runtimeLeaseExpiry = setTimeout(() => {
        this.runtimeLeaseUntil = 0
        this.ctx.emit?.('kode/runtimes-changed')
      }, until - Date.now())
      this.runtimeLeaseExpiry.unref()
    }
    if (wasOwner !== this.ownsRuntime) this.ctx.emit?.('kode/runtimes-changed')
  }
  async call(name, body) {
    const started = Date.now()
    try {
      const result = await this.backend.call(PREFIX + name, body, this.stop.signal)
      // Both operations renew the backend's 15-second lease.
      if (name === 'publish' || name === 'claim') this.updateRuntimeLease(started + 15000)
      return result
    } catch (error) {
      if (name === 'publish' || (name === 'claim' && /runtime ownership changed/.test(error.message))) this.updateRuntimeLease(0)
      throw error
    }
  }
  queuedInputs(agent) {
    const rows = [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
      .filter(row => queueOrigin(row) === 'user')
    if (!rows.length) return []
    const waiting = new Set(rows.map(row => row.id))
    const timestamps = new Map()
    const events = agent.session.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0 && waiting.size; i--) {
      const event = events[i]
      if (event.type !== 'agent/inbox/spliced') continue
      for (const item of event.data.inserted) {
        if (waiting.delete(item.id)) timestamps.set(item.id, event.time)
      }
    }
    return rows.map(row => {
      const text = textOf(row.content)
      return { id: row.id, ...(row.meta || row.source?.meta ? { meta: row.meta ?? row.source.meta } : {}), text_preview: text.slice(0, 160), text,
        has_attachments: row.content.some(part => part.type !== 'text') || /^Attached file: /m.test(text),
        created_at: row.createdAt ?? row.timestamp ?? timestamps.get(row.id) ?? null }
    })
  }
  /** Why a native driver stopped with input still waiting. Published beside
   *  `queued_inputs` so a client can tell a stalled queue from a busy Agent. */
  queueStalled(agent) {
    if (!agent?.stalled) return undefined
    const { since, attempts, error, retryAt } = agent.stalled
    return { since, attempts, retry_at: retryAt ?? null, error: String(error ?? '').slice(0, 300) }
  }
  /** `parked` is a latch: an idle Agent with waiting input is never left alone.
   *  One that merely lost its wake is started, and a stalled queue gets one
   *  slow, logged attempt at a time. */
  reconcileQueues(now = Date.now()) {
    const agents = this.service('agents')
    if (typeof agents?.values !== 'function') return
    for (const agent of agents.values()) {
      if (!agent?.isKodeNativeAgent || agent.status !== 'idle' || !agent.hasPendingWork()) continue
      try {
        if (!agent.parked) { agent.wake(); continue }
        // A retry the driver already scheduled is not stalled yet.
        if (agent.stalled?.retryAt || (this.stalledWakeAt.get(agent.id) ?? 0) > now) continue
        this.stalledWakeAt.set(agent.id, now + STALLED_REWAKE_MS)
        this.ctx.logger?.warn?.('Kode runtime: retrying the stalled queue of %s', agent.id)
        agent.resumeStalled()
      } catch (error) { this.ctx.logger?.warn?.('Kode runtime: could not resume the queue of %s: %s', agent.id, error.message) }
    }
  }
  projection(row, agent, observedTitle, observedTurnError) {
    const state = agent?.ctx?.sessionProjections?.stateOf(agent.session, 'modelSelection') ?? row.projections?.values?.modelSelection
    const selection = state?.pending ?? state?.next ?? agent?.session.requestHeader?.()?.config ?? state?.lastUsed ?? {}
    const binding = this.service('kodeAgents').profiles.binding(row.sessionId)
    const profile = binding?.profile
    const running = agent ? agent.status === 'running' : Boolean(row.running)
    const title = sessionTitle(row.projections?.values?.title) ?? observedTitle ?? sessionTitle(row.title)
      ?? sessionTitle(this.known?.get(row.sessionId)?.title) ?? '未命名会话'
    const error = running ? undefined : observedTurnError === undefined
      ? this.known?.get(row.sessionId)?.last_turn_error
      : observedTurnError
    const stalled = agent?.parked ? this.queueStalled(agent) : undefined
    return { runtime_backend_key: profile ? `dsh:${profile.id}` : undefined, ...permissionSnapshot(this.service('permissionPresets'), agent?.session, row), native_thread_id: binding?.threadId, backend_key: binding?.backendKey ?? this.service('kodeAgents').profiles.sharedState?.desktop_ids?.[profile?.id] ?? profile?.name ?? 'dsh', title, model: selection.model ?? profile?.defaultModel ?? '', reasoning_effort: selection.reasoningEffort ?? profile?.defaultReasoningEffort ?? null, status: running ? 'busy' : error ? 'failed' : 'idle', ...(error && { last_turn_error: error }), steering_available: this.steeringAvailable(agent, row.sessionId), busy_send_mode: this.busySendMode(), queued_inputs: this.queuedInputs(agent), ...(stalled ? { queue_stalled: stalled } : {}), cwd: row.cwd ?? agent?.session.header.cwd, session_uuid: row.sessionId, updated_at: row.updatedAt ?? row.updated_at, tokens: { total: 0, input: 0, output: 0, cached: 0 } }
  }
  publish(options = {}) {
    try { this.reconcileQueues() } catch (error) { this.ctx.logger?.warn?.('Kode runtime queue reconciliation: %s', error.message) }
    if (this.publishActive) {
      // An explicit session operation may arrive while background work is
      // queued. Merge its priority into the next pass instead of losing it.
      const queued = this.queuedOptions
      this.queuedOptions = queued ? {
        directoryOnly: Boolean(queued.directoryOnly && options.directoryOnly),
        dirtyOnly: Boolean(queued.dirtyOnly && options.dirtyOnly),
        coldOnly: Boolean(queued.coldOnly && options.coldOnly),
        dirtyIds: [...new Set([...(queued.dirtyIds ?? []), ...(options.dirtyIds ?? [])])],
        coldLimit: Math.max(queued.coldLimit ?? Infinity, options.coldLimit ?? Infinity),
        priorityIds: [...new Set([...(queued.priorityIds ?? []), ...(options.priorityIds ?? [])])],
        ...(queued.listMaxAgeMs !== undefined || options.listMaxAgeMs !== undefined
          ? { listMaxAgeMs: Math.min(queued.listMaxAgeMs ?? Infinity, options.listMaxAgeMs ?? Infinity) }
          : {}),
        source: options.source ?? queued.source,
      } : options
      return this.publishQueued ??= this.publishActive
        .catch(() => {})
        .then(() => {
          const next = this.queuedOptions
          this.publishQueued = null; this.queuedOptions = null
          return this.runPublish(next)
        })
    }
    return this.runPublish(options)
  }
  runPublish(options) {
    const task = this.publishSnapshot(options)
    this.publishActive = task
    return task.finally(() => { if (this.publishActive === task) this.publishActive = null })
  }
  async readStartupDirectory(controller) {
    const owner = controllerOwner(controller)
    const revision = sessionListRevision(controller)
    const cached = this.startupDirectory
    if (cached?.owner === owner && cached.revision === revision && cached.expiresAt > Date.now()) {
      return { owner, revision, directory: cached.directory, stale: false, cached: true }
    }
    const snap = await readSessionListSnapshot(controller, this.stop.signal, { maxAgeMs: STARTUP_DIRECTORY_TTL_MS, source: 'runtime:startup' })
    if (!snap.stale && snap.revision === sessionListRevision(controller)) {
      this.startupDirectory = { owner, revision: snap.revision, directory: snap.directory, expiresAt: Date.now() + STARTUP_DIRECTORY_TTL_MS }
    }
    return snap
  }
  async publishSnapshot({ directoryOnly = false, coldLimit = Infinity, priorityIds = [], dirtyOnly = false, dirtyIds = [], coldOnly = false, listMaxAgeMs, source } = {}) {
    const pacedCold = Number.isFinite(coldLimit)
    if (pacedCold && Date.now() < this.backgroundColdNextAt) coldLimit = 0
    const requestedDirty = new Set([...this.dirtyIds, ...dirtyIds, ...priorityIds])
    this.dirtyIds.clear()
    this.dirty = false
    this.lastPublishAt = Date.now()
    const initial = !this.initialPublishDone
    const started = performance.now(), mark = (stage, count, extraFields) => {
      if (initial) {
        startupTrace(`runtime ${stage}`, { ms: performance.now() - started, count, ...extraFields })
        this.ctx.logger?.info?.('[kode-startup] runtime %s ms=%d count=%d', stage, Math.round(performance.now()-started), count)
      }
    }
    const controller = this.service('sessionController')
    const owner = controller ? controllerOwner(controller) : null
    const archived = new Set(this.service('workspaceRegistry')?.archivedSessionIds ?? [])
    const archivedKey = [...archived].sort().join('\0')
    const currentRevision = sessionListRevision(controller)
    const agentsService = this.service('agents')
    const runningAgentIds = []
    if (agentsService && typeof agentsService.values === 'function') {
      for (const agent of agentsService.values()) if (agent?.id && agent.status === 'running') runningAgentIds.push(agent.id)
    }
    // Never retain empty placeholder arrays or archived keys in `extra`; they
    // would otherwise force incremental dirty publishes to fall back to full scans.
    const extraIds = []
    for (const [id, rows] of this.extra) {
      if (!rows?.length || archived.has(id)) this.extra.delete(id)
      else extraIds.push(id)
    }
    const targetIds = new Set([...requestedDirty, ...extraIds, ...runningAgentIds])
    const directoryFresh = Boolean(
      !initial
      && this.known
      && !this.fullPublishNeeded
      && this.lastDirectoryItems instanceof Map
      && this.lastDirectoryOwner === owner
      && this.lastDirectoryRevision === currentRevision
      && this.lastArchivedKey === archivedKey
      && (Date.now() - this.lastFullPublishAt) < this.fullPublishIntervalMs
    )
    const canIncremental = Boolean(
      dirtyOnly
      && directoryFresh
      && targetIds.size > 0
      && [...targetIds].every(id => !archived.has(id) && (this.lastDirectoryItems.has(id) || Boolean(agentsService?.get?.(id))))
    )
    const canColdBackfill = Boolean(
      !canIncremental
      && coldOnly
      && directoryFresh
    )
    const liveBlank = agent => this.service('sessionQuery')?.getListMetadata?.(agent.session)?.blank
      ?? !hasConversationActivity(agent)
    let items, listed, exited = []
    const finalizeExit = ({ session_id: id, dto }) => {
      // A structural change during publish may have reopened this session.
      // Keep its routing and deduplication state until the fresh list arrives.
      if (sessionListRevision(controller) !== currentRevision || (!archived.has(id) && agentsService?.get?.(id))) this.known.set(id, dto)
      else this.forgetExitedSession(id)
    }
    if (canIncremental) {
      items = []
      for (const id of targetIds) {
        const cachedRow = this.lastDirectoryItems.get(id)
        const liveAgent = agentsService?.get?.(id)
        const row = cachedRow ?? {
          sessionId: id,
          cwd: liveAgent?.session?.header?.cwd,
          running: liveAgent?.status === 'running',
          blank: liveBlank(liveAgent),
        }
        if (!row.blank || isPublishedDraft(row.sessionId)) items.push(row)
      }
      listed = new Set(this.lastDirectoryItems.keys())
      for (const row of items) listed.add(row.sessionId)
    } else if (canColdBackfill) {
      const now = Date.now()
      const selectedIds = new Set()
      for (const id of targetIds) {
        if (!archived.has(id) && this.lastDirectoryItems.has(id)) selectedIds.add(id)
      }
      const dueEntries = []
      for (const [id, entry] of this.coldQueue) {
        if (archived.has(id) || !this.lastDirectoryItems.has(id) || agentsService?.get?.(id)) {
          this.coldQueue.delete(id)
          continue
        }
        if (this.effectiveColdDueAt(entry) <= now) dueEntries.push(entry)
      }
      const dueRegular = dueEntries.filter(entry => !entry.legacyPreview)
      const dueLegacy = dueEntries.filter(entry => entry.legacyPreview)
      if (dueRegular.length) {
        let eligible = dueRegular.filter(entry => !this.coldRound.has(entry.sessionId))
        if (!eligible.length) {
          for (const entry of dueRegular) this.coldRound.delete(entry.sessionId)
          eligible = dueRegular
        }
        eligible.sort((a, b) => Number(b.running) - Number(a.running) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        const budget = Number.isFinite(coldLimit) ? Math.max(0, coldLimit) : eligible.length
        for (const entry of eligible.slice(0, budget)) selectedIds.add(entry.sessionId)
      }
      if (dueLegacy.length && selectedIds.size < coldLimit && now >= (this.legacyPreviewNextAt ?? Infinity)) {
        const ids = dueLegacy.map(entry => entry.sessionId)
        const lastIdx = ids.indexOf(this.lastLegacyPreviewId)
        const nextId = ids.find((_, idx) => idx > lastIdx) ?? ids[0]
        if (nextId) selectedIds.add(nextId)
      }
      if (!selectedIds.size) return
      items = []
      for (const id of selectedIds) {
        const row = this.lastDirectoryItems.get(id)
        if (row && (!row.blank || isPublishedDraft(row.sessionId))) items.push(row)
      }
      listed = new Set(this.lastDirectoryItems.keys())
    } else {
      const effectiveMaxAge = listMaxAgeMs !== undefined
        ? listMaxAgeMs
        : (!initial && Number.isFinite(coldLimit) && !this.fullPublishNeeded && this.lastDirectoryOwner === owner && this.lastDirectoryRevision === currentRevision
          ? NON_INITIAL_DIRECTORY_TTL_MS
          : 0)
      const listSource = source ?? (initial ? 'runtime:startup' : Number.isFinite(coldLimit) ? 'runtime:cold-full' : 'runtime:full')
      const listSnap = initial && directoryOnly
        ? await this.readStartupDirectory(controller)
        : await readSessionListSnapshot(controller, this.stop.signal, { maxAgeMs: effectiveMaxAge, source: listSource })
      const directory = listSnap.directory
      mark('session-list', directory.items.length, { source: listSource, queue_wait_ms: listSnap.queueWaitMs ?? 0 })
      // Empty composer placeholders are not saved conversations. Retire older
      // publications too, so another frontend cannot persist and reimport them.
      items = directory.items.filter(row => (!row.blank || isPublishedDraft(row.sessionId)) && !archived.has(row.sessionId))
      if (!this.known) {
        const saved = await this.backend.call(PREFIX + 'sessions?runtime=' + encodeURIComponent(this.runtime), undefined, this.stop.signal)
        this.known = new Map(saved.sessions.filter(row => row.runtime === this.runtime).map(row => [row.runtime_session_id, row]))
      }
      mark('backend-directory', this.known.size)
      listed = new Set(items.map(row => row.sessionId))
      // Strict revision fencing: never let an in-flight read from an older
      // revision overwrite the cached directory snapshot after invalidation.
      const revisionCurrent = !listSnap.stale && listSnap.revision === sessionListRevision(controller)
      if (revisionCurrent) {
        this.lastDirectoryItems = new Map(items.map(row => [row.sessionId, row]))
        this.lastDirectoryOwner = owner
        this.lastDirectoryRevision = listSnap.revision
        this.lastArchivedKey = archivedKey
        this.lastFullPublishAt = Date.now()
        this.fullPublishNeeded = false
      } else {
        this.fullPublishNeeded = true
      }
      for (const id of this.coldStamps.keys()) if (!listed.has(id)) this.coldStamps.delete(id)
      for (const id of this.setupOnlyStamps.keys()) if (!listed.has(id)) this.setupOnlyStamps.delete(id)
      for (const id of this.coldRetries.keys()) if (!listed.has(id)) this.coldRetries.delete(id)
      for (const id of this.coldQueue.keys()) if (!listed.has(id)) this.coldQueue.delete(id)
      for (const id of this.oversizedNegative.keys()) if (!listed.has(id)) this.oversizedNegative.delete(id)
      for (const id of [...this.historyCache.keys()]) if (!listed.has(id)) this.historyCache.delete(id)
      for (const [id] of [...this.extra]) if (!listed.has(id) && archived.has(id)) this.extra.delete(id)
      this.pruneRetiredContinued()
      if (revisionCurrent) for (const [sessionId, dto] of this.known) {
        if (listed.has(sessionId)) continue
        const live = !archived.has(sessionId) && agentsService?.get?.(sessionId)
        if (dto.status === 'exited') {
          if (!live) this.forgetExitedSession(sessionId)
        } else if (!live || !liveBlank(live)) {
          exited.push({ session_id: sessionId, dto: { ...dto, status: 'exited' }, events: [] })
        }
      }
      if (!initial && exited.length) {
        await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: exited })
        for (const row of exited) finalizeExit(row)
      }
    }
    const query = this.service('sessionQuery')
    const inspect = sessionInspector(controller, query, this.service('sessionPersistence'), this.service('sessionProjectionCache'))
    const pendingBySession = new Set([...this.pending.values()].map(request => request.sessionId))
    const priorities = new Set(priorityIds)
    const work = items.map(row => {
      const agent = this.service('agents')?.get(row.sessionId)
      // An unloaded conversation changes only through its catalog row; skip
      // re-reading its whole log every pass while that row is unchanged.
      // A row that returns from the archive was published as exited; republish.
      const binding = agent ? null : (this.service('kodeAgents')?.profiles.binding(row.sessionId) ?? null)
      const desktopId = binding?.profile ? (this.service('kodeAgents')?.profiles.sharedState?.desktop_ids?.[binding.profile.id] ?? null) : null
      const stamp = agent ? null : JSON.stringify([row, binding, desktopId])
      const stampHash = stamp ? createHash('sha256').update(JSON.stringify([HISTORY_PROJECTION_VERSION, stamp])).digest('hex').slice(0, 16) : null
      const getStampHash = () => stampHash
      const knownDto = this.known.get(row.sessionId)
      const hasPendingInteraction = Boolean(
        this.extra.get(row.sessionId)?.length
        || this.continued.get(row.sessionId)?.size
        || pendingBySession.has(row.sessionId)
      )
      // Do not resurrect a checkpoint invalidated by input on this Host boot.
      if (
        initial
        && stampHash
        && !this.coldStamps.has(row.sessionId)
        && sessionTitle(knownDto?.title)
        && knownDto.status !== 'exited'
        && knownDto.cold_stamp
        && knownDto.cold_stamp === stampHash
        && !hasPendingInteraction
      ) {
        this.coldStamps.set(row.sessionId, stampHash)
        if (knownDto.id !== undefined) this.ids.set(row.sessionId, knownDto.id)
      }
      const setupOnlyUnchanged = Boolean(
        stampHash
        && this.setupOnlyStamps.get(row.sessionId) === stampHash
        && (!knownDto || knownDto.status === 'exited')
        && !hasPendingInteraction
      )
      const historyCurrent = Boolean(
        stampHash
        && this.coldStamps.get(row.sessionId) === stampHash
        && sessionTitle(knownDto?.title)
        && knownDto.status !== 'exited'
        && !hasPendingInteraction
      )
      const priority = priorities.has(row.sessionId)
      const preview = row.projections?.values?.kodeMessagePreview
      const missingPreview = historyCurrent && knownDto.preview === undefined
      const previewOnly = missingPreview && preview !== undefined
      const legacyPreview = missingPreview && !previewOnly && knownDto.cold_cursor >= 0
      const oversizedEntry = this.oversizedNegative.get(row.sessionId)
      const oversizedCached = Boolean(
        !priority
        && !agent
        && !hasPendingInteraction
        && stampHash
        && oversizedEntry?.stampHash === stampHash
      )
      const unchanged = setupOnlyUnchanged || oversizedCached || (historyCurrent && !previewOnly && !(missingPreview && priority))
      const retry = this.coldRetries.get(row.sessionId)
      const skipped = !priority && !agent && !hasPendingInteraction && retry?.stamp === stampHash && retry.retryAt > Date.now()
      return { row, agent, stamp: stampHash, stampHash, getStampHash, unchanged, previewOnly, legacyPreview, oversizedCached, priority, skipped }
    })
    if (initial && directoryOnly) {
      // Establish ownership and the usable session index before replaying any
      // historical event. Unknown blankness must still be verified; it is not
      // safe to publish a cold composer placeholder as a real conversation.
      const firstSessions = [...exited]
      for (const item of work) {
        const { row, agent, unchanged, previewOnly } = item
        if (unchanged || (!agent && !previewOnly && needsEmptySessionCheck(row) && !isPublishedDraft(row.sessionId))) continue
        const prior = this.known.get(row.sessionId)
        const preview = row.projections?.values?.kodeMessagePreview
        const dto = {
          ...this.projection(row, agent), preview: preview === undefined ? prior?.preview : preview, subagents: prior?.subagents ?? [],
          ...(prior?.dsh_activity ? { dsh_activity: prior.dsh_activity } : {}),
          ...(previewOnly && { cold_stamp: item.getStampHash(), cold_cursor: prior.cold_cursor }),
        }
        firstSessions.push({ session_id: row.sessionId, dto, events: [] })
      }
      let response
      try {
        response = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: firstSessions })
      } catch (error) {
        if (/another host already owns this runtime/i.test(error.message)) {
          this.startupLeaseConflict = true
          this.known = null
          this.coldStamps.clear()
          this.liveState.clear()
          this.ids.clear()
        }
        throw error
      }
      const returned = response?.sessions ?? []
      const bySession = new Map(returned.map(row => [row.session_id, row.id]))
      for (const row of firstSessions) {
        if (row.dto.status === 'exited') {
          finalizeExit(row)
          continue
        }
        const id = bySession.get(row.session_id) ?? (firstSessions.length === 1 && returned.length === 1 ? returned[0].id : undefined)
        if (id !== undefined) this.ids.set(row.session_id, id)
        this.known.set(row.session_id, row.dto)
        this.knownDtoJson.delete(row.session_id)
      }
      this.initialPublishDone = true
      this.startupDirectory = null
      this.legacyPreviewNextAt = Date.now() + LEGACY_PREVIEW_DELAY_MS
      this.startupHistoryStartedAt = started
      const now = Date.now()
      this.coldQueue.clear()
      for (const item of work) {
        // Items already published as previewOnly are now complete; all other
        // cold sessions join the per-session deadline queue without dirtying
        // the directory snapshot.
        if (item.previewOnly) continue
        this.syncColdQueueEntry(item, now)
      }
      this.hasDeferredCold = this.coldQueue.size > 0
      await this.syncOpenList(listed, archived)
      mark('initial-directory-published', firstSessions.length)
      return
    }
    const prepareObserved = (item, observed) => {
      const { row, agent, stamp } = item
      if (!agent && !isPublishedDraft(row.sessionId) && needsEmptySessionCheck(row) && setupOnlySession(observed)) {
        return { setupOnly: true }
      }
      const allEvents = observed.events ?? []
      const coldTail = Boolean(!agent && observed.tail)
      const prev = agent ? this.liveState.get(row.sessionId) : undefined
      const prevTail = coldTail ? this.coldTailState.get(row.sessionId) : null
      const tailResume = Boolean(
        prevTail
        && Number.isSafeInteger(prevTail.lastSeq)
        && allEvents.some(event => event.seq === prevTail.lastSeq && tailEventFingerprint(event) === prevTail.lastFingerprint)
      )
      const canIncrement = Boolean(
        prev
        && allEvents.length >= prev.count
        && (prev.count === 0 || (allEvents[0] === prev.firstEvent && allEvents[prev.count - 1] === prev.lastEvent))
      )
      // Rewritten logs can reuse sequence numbers. Replay changed cold logs and
      // live snapshots that no longer extend the previous snapshot.
      const cursor = canIncrement ? prev.lastEvent?.seq ?? -1 : tailResume ? prevTail.lastSeq : -1
      const scanEvents = canIncrement ? allEvents.slice(prev.count) : allEvents
      const publishEvents = tailResume ? allEvents.filter(event => event.seq > cursor) : scanEvents
      const contextEvents = tailResume ? allEvents : scanEvents
      const activity = contextEvents.reduce(foldSessionActivity, canIncrement ? prev.activity : emptySessionActivity())
      const observedTitle = lastSessionTitle(contextEvents)
      let lastSeq = null
      for (let i = scanEvents.length - 1; i >= 0; i--) {
        if (scanEvents[i].seq > cursor) { lastSeq = scanEvents[i].seq; break }
      }
      const segments = canIncrement ? prev.segments : new Map()
      const interactions = canIncrement ? prev.interactions : new Set()
      const recovered = canIncrement ? prev.recovered : new Set()
      const interactionEvents = canIncrement ? scanEvents : contextEvents
      for (const event of interactionEvents) {
        if (event.type !== 'plugin:kode/shared-interaction') continue
        if (event.data.state === 'open') { interactions.add(event.data.id); recovered.delete(event.data.id) }
        else { interactions.delete(event.data.id); recovered.delete(event.data.id) }
      }
      const messageIds = new Map()
      if (!agent) {
        for (const event of allEvents) {
          if (event.type !== 'assistant/message') continue
          const group = `${event.data.turn}:${event.data.step}`, index = segments.get(group) ?? 0
          messageIds.set(event.seq, `dsh:${row.sessionId}:${group}:${index}`)
          segments.set(group, index + 1)
        }
      }
      // The idle that closes a turn a restart cut off says so, so Kode ends the turn for the session's parent.
      const lastTurnBoundary = allEvents.findLast(event => event.type === 'turn/end' || event.type === 'turn/start')
      const interruption = publishEvents.some(event => event.seq > cursor && event.type === 'turn/end') ? lastTurnInterruption(allEvents, observed.persistedEventCount) : undefined
      const projected = publishEvents.flatMap(event => {
        let messageId = messageIds.get(event.seq)
        if (agent && event.type === 'assistant/message') {
          const group = `${event.data.turn}:${event.data.step}`, index = segments.get(group) ?? 0
          messageId = `dsh:${row.sessionId}:${group}:${index}`; segments.set(group, index + 1)
        }
        return event.seq > cursor ? projectSessionEvent(event, messageId, event === lastTurnBoundary ? interruption : undefined).filter(event => event.kind !== 'session.attention_cleared' || interactions.size === 0) : []
      })
      const attachments = this.service('attachments')
      if (attachments) for (const event of projected) {
        if (!Array.isArray(event.payload.content)) continue
        event.payload.content = event.payload.content.map(part => {
          if (part.type !== 'image' || !part.attachment) return part
          const path = attachments.imageHostPath(part.attachment)
          return path ? { type: 'image', path, mimeType: part.attachment.mediaType } : part
        })
      }
      const unrecovered = []
      for (const id of interactions) if (!this.pending.has(id) && !recovered.has(id)) {
        unrecovered.push(id)
        projected.push({ key: `recovered:${id}`, kind: 'interaction.resolved', payload: { request_id: id } })
      }
      if (unrecovered.length && [...interactions].every(id => !this.pending.has(id))) projected.push({ key: `recovered-clear:${[...interactions].sort().join(':')}`, kind: 'session.attention_cleared', payload: {} })
      for (const id of unrecovered) recovered.add(id)
      const isRunning = agent ? agent.status === 'running' : Boolean(row.running)
      const reuseSubagents = canIncrement
        && prev.subagentsLive === isRunning
        && !scanEvents.some(event => event.type === 'plugin:kode/subagent-update' || event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'session/clear')
      const subagents = reuseSubagents ? prev.subagents : sessionSubagents(allEvents, { live: isRunning })
      const nextLiveState = agent ? {
        count: allEvents.length,
        firstEvent: allEvents[0],
        lastEvent: allEvents.at(-1),
        segments,
        activity,
        interactions,
        recovered,
        subagents,
        subagentsLive: isRunning,
      } : undefined
      const effectiveCursor = lastSeq ?? (cursor >= 0 ? cursor : null)
      const settledCold = Boolean(
        !agent
        && stamp
        && !isRunning
        && interactions.size === 0
        && subagents.every(sub => sub.status !== 'running')
      )
      const preview = row.projections?.values?.kodeMessagePreview
      let replayId
      let replayTailStart
      if (coldTail) {
        if (!tailResume || publishEvents.length > 0) {
          replayId = randomUUID()
          replayTailStart = tailResume
            ? publishEvents[0]?.seq ?? observed.tailStartSeq
            : observed.tailStartSeq ?? allEvents[0]?.seq ?? Math.max(0, observed.persistedEventCount ?? 0)
        }
      } else if (!canIncrement) {
        replayId = randomUUID()
      }
      const coldTailState = agent ? undefined : coldTail
        ? { lastSeq: lastSeq ?? Math.max(-1, (observed.persistedEventCount ?? 1) - 1), lastFingerprint: tailEventFingerprint(allEvents.at(-1)) }
        : null
      return { setupOnly: false, projected, subagents, activity, effectiveCursor, settledCold, nextLiveState, observedTitle,
        replayId, replayTailStart, coldTailState,
        turnError: turnError(lastTurnBoundary) ?? null,
        preview: preview === undefined ? (agent ? null : previewFromHistory(allEvents)) : preview,
      }
    }
    const allCold = work.filter(entry => !entry.unchanged && !entry.agent && !entry.skipped && !entry.previewOnly)
    let cold = allCold
    if (Number.isFinite(coldLimit)) {
      if (!canColdBackfill) {
        const current = new Set(allCold.map(item => item.row.sessionId))
        for (const id of this.coldRound) if (!current.has(id)) this.coldRound.delete(id)
      }
      const now = Date.now()
      const age = item => !item.row.running && Number.isFinite(item.row.updatedAt) ? now - item.row.updatedAt : 0
      const old = item => age(item) > COLD_HISTORY_AGE_MS
      const warm = item => age(item) > WARM_HISTORY_AGE_MS && !old(item)
      // A stale, unopened history stays index-only during startup. A bounded
      // maintenance batch still mirrors it eventually for other runtimes.
      // Explicit open/import commands and live agents never wait for this tier.
      const available = allCold.filter(item => old(item) ? now >= this.oldColdNextAt : !warm(item) || now >= this.warmColdNextAt)
      let eligible = available.filter(item => !this.coldRound.has(item.row.sessionId))
      if (!eligible.length) { for (const item of available) this.coldRound.delete(item.row.sessionId); eligible = available }
      const priority = allCold.filter(item => item.priority)
      const ready = eligible.filter(item => !item.priority)
        .sort((a, b) => Number(Boolean(b.row.running)) - Number(Boolean(a.row.running)) || (b.row.updatedAt ?? 0) - (a.row.updatedAt ?? 0))
      cold = [...priority, ...ready.slice(0, Math.max(0, coldLimit - priority.length))]
      if (cold.some(item => !item.priority && old(item))) this.oldColdNextAt = now + COLD_HISTORY_IDLE_MS
      if (cold.some(item => !item.priority && warm(item))) this.warmColdNextAt = now + WARM_HISTORY_IDLE_MS
      for (const item of cold) this.coldRound.add(item.row.sessionId)
      const selected = new Set(cold)
      for (const item of allCold) if (!selected.has(item)) item.deferred = true
    }
    if (!initial && cold.length < coldLimit && Date.now() >= this.legacyPreviewNextAt) {
      // Use one spare history slot after startup. Rotate so an unreadable
      // legacy artifact cannot prevent other missing previews from filling.
      const last = work.findIndex(item => item.row.sessionId === this.lastLegacyPreviewId)
      const eligible = item => item.legacyPreview && !item.skipped
      const next = work.find((item, index) => index > last && eligible(item)) ?? work.find(eligible)
      if (next) {
        next.unchanged = false
        cold.push(next)
        this.lastLegacyPreviewId = next.row.sessionId
        this.legacyPreviewNextAt = Date.now() + COLD_HISTORY_IDLE_MS
      }
    }
    const stagedLive = []
    let streamBatch = [], streamBytes = 0
    const flushBatch = async () => {
      if (!streamBatch.length) return
      const entries = streamBatch
      streamBatch = []
      streamBytes = 0
      await this.publishStreams(entries, finalizeEntry, (entry, error) => {
        firstError ??= error
        this.liveState.delete(entry.row.sessionId)
      })
    }
    const finalizeEntry = entry => {
      const id = entry.row.sessionId
      this.known.set(id, entry.dto)
      this.knownDtoJson.set(id, entry.dtoJson, entry.dtoBytes)
      // Oversized logs are negatively cached by stamp + file version so background
      // backfill never re-probes unchanged oversized logs. Unnamed histories stay
      // retryable on the 60s retry schedule without dirtying the directory.
      if (!entry.stamp) {
        // Once a live agent attaches, remove any stale cold backfill entry so
        // publishTask does not keep waking on an already-live session.
        this.coldQueue.delete(id)
        this.coldRetries.delete(id)
      } else if (entry.oversized) {
        const fileHit = oversizedNegativeCacheHit(controller, query, id)
        this.oversizedNegative.set(id, { stampHash: entry.stamp, fileVersion: fileHit?.versionKey ?? null, checkedAt: Date.now() })
        this.coldRetries.delete(id)
        this.coldQueue.delete(id)
      } else if (!sessionTitle(entry.dto.title)) {
        const retryAt = Date.now() + COLD_INSPECTION_RETRY_MS
        this.coldRetries.set(id, { stamp: entry.stamp, attempts: 1, retryAt, reason: 'unnamed' })
        const existing = this.coldQueue.get(id)
        if (existing) existing.dueAt = retryAt
      } else {
        this.coldStamps.set(id, entry.stamp)
        this.coldRetries.delete(id)
        this.oversizedNegative.delete(id)
        this.coldQueue.delete(id)
      }
      if (entry.liveState) this.liveState.set(id, entry.liveState)
      if (entry.coldTailState === null) this.coldTailState.delete(id)
      else if (entry.coldTailState) this.coldTailState.set(id, entry.coldTailState)
      if (entry.stamp && entry.dto.preview !== undefined) {
        this.historyCache.set(id, { stampHash: entry.stamp, title: entry.dto.title, preview: entry.dto.preview, updatedAt: entry.row.updatedAt ?? 0 })
      }
      const remainingExtra = (this.extra.get(id) ?? []).filter(event => !entry.extra.includes(event))
      if (remainingExtra.length) this.extra.set(id, remainingExtra)
      else this.extra.delete(id)
    }
    let firstError = null
    let backgroundColdAttempted = false
    for (const item of work) {
      this.stop.signal.throwIfAborted()
      const { row, agent, stamp, getStampHash, unchanged, priority, previewOnly, legacyPreview } = item
      if (unchanged || item.skipped || item.deferred) {
        if (canColdBackfill && unchanged && !item.legacyPreview) this.coldQueue.delete(row.sessionId)
        continue
      }
      if (pacedCold && !agent && !priority && !previewOnly) {
        backgroundColdAttempted = true
        this.backgroundColdNextAt = Date.now() + BACKGROUND_COLD_INTERVAL_MS
      }
      if (!legacyPreview) this.coldStamps.delete(row.sessionId)
      if (!agent) this.liveState.delete(row.sessionId)
      let prepared, oversized = false
      if (agent) prepared = prepareObserved(item, { events: agent.session.snapshotEvents() })
      else if (!previewOnly) {
        try {
          const observed = await inspect(row.sessionId, this.stop.signal, { priority, tail: true })
          if (observed) {
            this.coldRetries.delete(row.sessionId)
            this.oversizedNegative.delete(row.sessionId)
            if (legacyPreview) {
              const prior = this.known.get(row.sessionId)
              prepared = { projected: [], subagents: prior.subagents ?? [], dshActivity: prior.dsh_activity, effectiveCursor: prior.cold_cursor,
                settledCold: true, observedTitle: lastSessionTitle(observed.events), preview: previewFromHistory(observed.events) }
            } else prepared = prepareObserved(item, observed)
            noteEmptySessionCheck(controller, query, row, observed, prepared.observedTitle)
          } else {
            item.oversizedCached = true
            if (legacyPreview) {
              const fileHit = oversizedNegativeCacheHit(controller, query, row.sessionId)
              this.oversizedNegative.set(row.sessionId, { stampHash: stamp, fileVersion: fileHit?.versionKey ?? null, checkedAt: Date.now() })
              this.coldQueue.delete(row.sessionId)
              continue
            }
            oversized = true
          }
          if (Number.isFinite(coldLimit)) await scheduler.yield()
        } catch (error) {
          if (this.stop.signal.aborted) throw error
          item.failed = true
          if (stamp) {
            const prevRetry = this.coldRetries.get(row.sessionId)
            const attempts = prevRetry?.stamp === stamp && prevRetry?.reason === 'error' ? prevRetry.attempts + 1 : 1
            const backoffMs = Math.min(this.coldErrorMaxBackoffMs, this.coldErrorBaseBackoffMs * (2 ** (attempts - 1)))
            const retryAt = Date.now() + backoffMs
            this.coldRetries.set(row.sessionId, { stamp, attempts, retryAt, reason: 'error' })
            const queued = this.coldQueue.get(row.sessionId)
            if (queued) queued.dueAt = retryAt
            else this.coldQueue.set(row.sessionId, {
              sessionId: row.sessionId,
              tier: legacyPreview ? 'legacyPreview' : this.classifyColdTier(row),
              updatedAt: row.updatedAt ?? 0,
              running: Boolean(row.running),
              dueAt: retryAt,
              stampHash: stamp,
              legacyPreview,
              previewOnly,
            })
          }
          this.ctx.logger?.warn?.('Kode runtime: reading conversation %s failed: %s', row.sessionId, error.message)
          continue
        }
      }
      if (!prepared) {
        // Keep large logs routable without writing a checkpoint for history
        // that has never been published. A later explicit open can replay it.
        const prior = this.known.get(row.sessionId), preview = row.projections?.values?.kodeMessagePreview
        prepared = { projected: [], subagents: prior?.subagents ?? [], dshActivity: prior?.dsh_activity,
          effectiveCursor: prior?.cold_cursor ?? null, settledCold: previewOnly,
          preview: preview === undefined ? prior?.preview : preview }
      }
      if (prepared.setupOnly) {
        const previous = this.known.get(row.sessionId)
        if (previous && previous.status !== 'exited') {
          const retired = { session_id: row.sessionId, dto: { ...previous, status: 'exited' }, events: [] }
          if (initial) exited.push(retired)
          else {
            await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [retired] })
            finalizeExit(retired)
          }
        }
        if (stamp && (row.updatedAt !== undefined || row.projections?.asOfSeq !== undefined)) {
          this.setupOnlyStamps.set(row.sessionId, stamp)
        }
        this.coldQueue.delete(row.sessionId)
        continue
      }
      this.setupOnlyStamps.delete(row.sessionId)
      const { projected, subagents, activity, effectiveCursor, settledCold, nextLiveState, replayId, replayTailStart, coldTailState } = prepared
      const questions = agent ? this.service('userQuestions')?.continued?.(agent) ?? [] : (row.projections?.values?.userQuestions?.questions?.active ?? []).filter(question => question.state === 'continued')
      this.restoreContinued(row.sessionId)
      const activeContinued = new Set()
      for (const question of questions) {
        const id = `dsh-question:${row.sessionId}:${question.callId}`
        activeContinued.add(id)
        if (this.answeredContinued.has(id)) continue
        if (!this.pending.has(id)) {
          const request = {
            sessionId: row.sessionId,
            answer: async payload => {
              const { agent, error } = await controller.resolveAgent(row.sessionId)
              if (error) throw new Error(error.message)
              if (this.pending.get(id) !== request) throw new Error('This question has already settled')
              const answer = questionAnswer(question.questions, payload.response ?? payload)
              if (!this.service('userQuestions').answer(agent, question.callId, answer)) throw new Error('This question has already settled')
              this.answeredContinued.add(id); this.pending.delete(id)
              this.emit(row.sessionId, { key: `continued-answer:${question.callId}`, kind: 'interaction.resolved', payload: { request_id: id } })
              return { accepted: true }
            },
          }
          this.pending.set(id, request)
        }
        projected.push({ key: `continued-open:${question.callId}`, kind: 'ask_user_question', payload: { request_id: id, question_id: id, source: 'acp_form', message: 'Agent 已继续运行，你仍可以回答这个问题。', requested_schema: questionSchema(question.questions) } })
      }
      for (const id of this.continued.get(row.sessionId) ?? []) if (!activeContinued.has(id)) {
        this.pending.delete(id); this.answeredContinued.delete(id)
        projected.push({ key: `continued-closed:${id}`, kind: 'interaction.resolved', payload: { request_id: id } })
      }
      if ((this.continued.get(row.sessionId)?.size || activeContinued.size) && ![...this.pending.values()].some(request => request.sessionId === row.sessionId)) projected.push({ key: `continued-clear:${[...activeContinued].join(':')}`, kind: 'session.attention_cleared', payload: {} })
      if (activeContinued.size) this.continued.set(row.sessionId, activeContinued)
      else this.continued.delete(row.sessionId)
      const extra = [...(this.extra.get(row.sessionId) ?? [])]
      const committed = new Set(projected.filter(event => event.kind === 'message' && event.payload.streaming === false).map(event => event.payload.id))
      if (committed.size) {
        for (const [attempt, stream] of this.streams) {
          if (stream.sessionId === row.sessionId && committed.has(stream.id)) this.streams.delete(attempt)
        }
      }
      const publication = [...projected, ...extra.filter(event => !committed.has(event.payload.id))]
      const dshActivity = activity ? sessionActivityView(activity) : prepared.dshActivity
      const baseDto = { ...this.projection(row, agent, prepared.observedTitle, prepared.turnError), preview: prepared.preview, subagents, ...(dshActivity && { dsh_activity: dshActivity }) }
      const dto = {
        ...baseDto,
        ...(settledCold && sessionTitle(baseDto.title) && activeContinued.size === 0 ? { cold_stamp: getStampHash(), ...(effectiveCursor !== null ? { cold_cursor: effectiveCursor } : {}) } : {}),
      }
      const dtoJson = JSON.stringify(dto)
      const dtoBytes = Buffer.byteLength(dtoJson, 'utf8')
      const entry = { row, baseDto, dto, dtoJson, dtoBytes, publication, stamp, oversized, extra, replayId, replayTailStart, coldReplay: !agent, coldTailState, liveState: nextLiveState }
      if (initial) {
        stagedLive.push(entry)
      } else if (!replayId && publication.length === 1 && streamSizes.get(publication[0]) <= PUBLISH_EVENT_MAX_BYTES) {
        const bytes = dtoBytes + streamSizes.get(publication[0]) + 128 + 6 * row.sessionId.length
        if (streamBytes + bytes > PUBLISH_BATCH_MAX_BYTES) await flushBatch()
        streamBatch.push(entry)
        streamBytes += bytes
      } else if (
        (agent || oversized)
        && !publication.length
        && !replayId
        && this.ids.has(row.sessionId)
        && this.known.get(row.sessionId)?.status !== 'exited'
        && this.knownDtoJson.get(row.sessionId) === dtoJson
      ) {
        finalizeEntry(entry)
      } else {
        try {
          let start = true
          for (const chunk of chunkPublication(dtoBytes, publication)) {
            // Persist the cold checkpoint atomically with the final chunk so
            // a fresh bridge retries any history left by a partial publish.
            const session = publicationChunk(entry, chunk.events, start, chunk.final)
            const response = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [session] })
            const id = response?.sessions?.[0]?.id
            if (id !== undefined) this.ids.set(row.sessionId, id)
            start = false
          }
          finalizeEntry(entry)
        } catch (error) {
          this.liveState.delete(row.sessionId)
          if (this.stop.signal.aborted) throw error
          // Isolate one session's publish failure so other sessions still
          // finalize and stamp instead of re-reading every cold log next pass.
          firstError ??= error
          this.ctx.logger?.warn?.('Kode runtime: publishing conversation %s failed: %s', row.sessionId, error.message)
        }
      }
    }
    await flushBatch()
    mark('cold-history-inspected', cold.length)
    if (initial) {
      // Register every live conversation DTO in the very first publication so
      // `runtimes.dsh` only flips online once the full directory is visible to Kode.
      const firstSessions = [...exited]
      const overflow = []
      let batchBytes = Buffer.byteLength(JSON.stringify(firstSessions), 'utf8')
      for (const entry of stagedLive) {
        const chunks = [...chunkPublication(entry.dtoBytes, entry.publication)]
        entry.publication = null
        const firstChunk = chunks[0]
        if (batchBytes + firstChunk.bytes <= PUBLISH_BATCH_MAX_BYTES || firstSessions.length === exited.length) {
          const hasOverflow = chunks.length > 1
          firstSessions.push(publicationChunk(entry, firstChunk.events, true, !hasOverflow))
          batchBytes += firstChunk.bytes
          for (let c = 1; c < chunks.length; c++) overflow.push({ entry, slice: chunks[c].events })
        } else {
          const hasOverflow = chunks.some(chunk => chunk.events.length > 0)
          const empty = publicationChunk(entry, [], true, !hasOverflow)
          batchBytes += Buffer.byteLength(JSON.stringify(empty), 'utf8') + 1
          firstSessions.push(empty)
          for (const chunk of chunks) if (chunk.events.length) overflow.push({ entry, slice: chunk.events })
        }
      }
      {
        const response = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: firstSessions })
        const returned = response?.sessions ?? []
        const bySession = new Map(returned.filter(s => s?.session_id).map(s => [s.session_id, s.id]))
        if (firstSessions.length === 1 && returned.length === 1 && returned[0]?.id !== undefined && !returned[0].session_id) {
          bySession.set(firstSessions[0].session_id, returned[0].id)
        }
        for (const row of exited) finalizeExit(row)
        // The directory is registered, so the runtime is online from here on;
        // remaining history chunks follow (a failure there resumes next pass).
        this.initialPublishDone = true
        this.legacyPreviewNextAt = Date.now() + LEGACY_PREVIEW_DELAY_MS
        mark('initial-directory-published', firstSessions.length)
        const pendingEntries = new Set(overflow.map(item => item.entry))
        for (const entry of stagedLive) {
          const allocated = bySession.get(entry.row.sessionId)
          if (allocated !== undefined) this.ids.set(entry.row.sessionId, allocated)
          if (!pendingEntries.has(entry)) finalizeEntry(entry)
        }
      }
      const failedOverflow = new Set()
      for (let i = 0; i < overflow.length; i++) {
        const { entry, slice } = overflow[i]
        if (failedOverflow.has(entry)) continue
        const hasMore = overflow.slice(i + 1).some(next => next.entry === entry)
        try {
          const response = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [publicationChunk(entry, slice, false, !hasMore)] })
          if (response?.sessions?.[0]?.id !== undefined) this.ids.set(entry.row.sessionId, response.sessions[0].id)
          if (!hasMore) finalizeEntry(entry)
        } catch (error) {
          this.liveState.delete(entry.row.sessionId)
          if (this.stop.signal.aborted) throw error
          failedOverflow.add(entry)
          firstError ??= error
          this.ctx.logger?.warn?.('Kode runtime: publishing conversation %s chunk failed: %s', entry.row.sessionId, error.message)
        }
      }
      this.initialPublishDone = true
      mark('history-publication-done', overflow.length)
    } else if (!canIncremental && !canColdBackfill && !items.length) {
      await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [] })
    }
    if (backgroundColdAttempted) this.backgroundColdNextAt = Date.now() + BACKGROUND_COLD_INTERVAL_MS
    if (firstError) {
      this.dirty = true
      for (const id of requestedDirty) this.dirtyIds.add(id)
      throw firstError
    }
    if (!canIncremental) {
      const now = Date.now()
      if (!canColdBackfill) {
        for (const id of [...this.coldQueue.keys()]) if (!listed.has(id)) this.coldQueue.delete(id)
        for (const item of work) {
          if (item.deferred || item.failed || item.skipped || item.legacyPreview) {
            const knownDto = this.known.get(item.row.sessionId)
            const settledNow = Boolean(
              item.stampHash
              && this.coldStamps.get(item.row.sessionId) === item.stampHash
              && sessionTitle(knownDto?.title)
              && knownDto?.status !== 'exited'
              && !(knownDto.preview === undefined && knownDto.cold_cursor >= 0)
            )
            if (!settledNow) this.syncColdQueueEntry(item, now)
          }
        }
      }
      this.hasDeferredCold = this.coldQueue.size > 0
    }
    if (this.startupHistoryStartedAt !== undefined && !canIncremental) {
      const remaining = this.coldQueue.size
      const elapsed = Math.round(performance.now()-this.startupHistoryStartedAt)
      // Deferred retries keep their own deadlines after startup tracing ends.
      if (cold.length || !remaining) {
        startupTrace('runtime history-batch', { ms: elapsed, processed: cold.length, remaining, el_lag_ms: eventLoopLagMs(), ...memoryUsageMb() })
        this.ctx.logger?.info?.('[kode-startup] history batch ms=%d processed=%d remaining=%d', elapsed, cold.length, remaining)
      }
      if (!remaining || elapsed >= 60_000) this.startupHistoryStartedAt = undefined
    }
    if (!canIncremental && !canColdBackfill) await this.syncOpenList(listed, archived)
  }
  /** Conversations opened here (created, sent their first turn, unarchived)
   *  join Kode's open list; archived ones leave it. The first pass only takes
   *  the baseline: what was open before this run is Kode's to reconcile. */
  async syncOpenList(listed, archived) {
    const signature = id => { const dto = this.known.get(id); return dto ? `${dto.backend_key}\0${dto.native_thread_id ?? id}` : '' }
    if (!this.openSeen) {
      this.openSeen = new Map([...listed].map(id => [id, signature(id)]))
      return
    }
    const open = [...listed].filter(id => !this.openSeen.has(id) || this.openSeen.get(id) !== signature(id)).map(id => {
      const dto = this.known.get(id)
      return dto && { backend_key: dto.backend_key, transport_kind: 'runtime', title: dto.title, title_pinned: false, cwd: dto.cwd, workspace_title: null,
        session_id: dto.native_thread_id ?? id, dsh_session_id: id, model: dto.model || null, permission_mode: null, endpoint_id: null, avatar_id: null }
    }).filter(row => row?.cwd)
    const closed = [...this.openSeen.keys()].filter(id => !listed.has(id) && archived.has(id))
    if (open.length || closed.length) {
      try { await updateOpenTabs(this.backend, { open, closed }) }
      catch (error) { this.ctx.logger?.warn?.('Kode open list update failed; retrying: %s', error.message); return }
    }
    this.openSeen = new Map([...listed].map(id => [id, signature(id)]))
  }
  async execute(command, { deferPublish = false } = {}) {
    const { id, session_id: sessionId, kind, payload } = command, controller = this.service('sessionController')
    if (kind === 'activity.send_outbound') {
      if (!this.activityHost?.sendDraft) throw new Error('Outbound host unavailable')
      await this.activityHost.sendDraft({ id: payload.id, expected_version: payload.expected_version })
      return { sent: true }
    }
    if (kind === 'activity.plugin_action') {
      const registry = this.activityRegistry
      if (!registry) throw new Error('Activity registry unavailable')
      const { items } = await registry.list({ now: Date.now() })
      const item = items.find(row => row.entityKey === payload.entity_key)
      const action = item?.plugin?.actions?.find(row => row.id === payload.action_id)
      if (!action || action.disabled || /^(undo|rollback|restore|reopen|unapprove|unsend)/i.test(action.id)) throw new Error('Unsupported activity action')
      const result = await registry.act({ providerId: item.providerId, itemId: item.itemId,
        actionId: action.id, payload: payload.payload ?? action.payload ?? {}, requestId: id })
      if (!result.ok) throw new Error(result.error || 'Activity action failed')
      return result
    }
    const runtime = this.service('kodeAgents')
    if (kind === 'backends') {
      await runtime.profiles.reload?.()
      return { home: homedir(), capabilities: { delegationSelection: true }, backends: runtime.profiles.list().filter(profile => runtime.hasRuntime(profile.type)).map(profile => ({ key: `dsh:${profile.id}`, display_name: `${profile.name} · dsh`, enabled: true, model_flag: '--model' })) }
    }
    if (kind === 'models') {
      await runtime.profiles.reload?.()
      const profile = runtime.profiles.list().find(profile => `dsh:${profile.id}` === payload.backend_key)
      if (!profile) throw new Error('Agent configuration unavailable')
      const provider = profileRoute(profile.id)
      const catalogue = await runtime.adapter.listModels(provider, profile)
      const defaultModel = profile.defaultModel ?? catalogue.find(model => model.isDefault)?.id
      const models = payload.model_hint
        ? await runtime.adapter.listModels(provider, profile, payload.model_hint, true)
        : catalogue
      return { models: models.map(model => ({
        id: model.id, label: model.name, is_default: model.id === defaultModel,
        reasoning_efforts: model.reasoningEfforts, default_reasoning_effort: model.defaultReasoningEffort,
        ...(model.fastCapability ? { fastCapability: model.fastCapability } : {}),
        ...(model.modelConfigOptions?.length ? { modelConfigOptions: model.modelConfigOptions } : {}),
      })), custom_allowed: true }
    }
    if (kind === 'create_session') {
      await runtime.profiles.reload?.()
      const desktopIds = runtime.profiles.sharedState?.desktop_ids ?? {}
      const defaultId = runtime.profiles.defaultProfileId ?? runtime.profiles.defaultLaunchProfile?.()?.id
      const key = payload.backend_key || (defaultId ? `dsh:${defaultId}` : undefined)
      const profiles = runtime.profiles.list().filter(profile => runtime.hasRuntime(profile.type))
      const profile = profiles.find(profile => `dsh:${profile.id}` === key)
        ?? (!payload.strict_selection && profiles.find(profile => desktopIds[profile.id] === key && Boolean(key)))
        ?? (!payload.strict_selection && !runtime.profiles.authorityNodeId && profiles.find(profile => profile.type === key || profile.name === key))
        ?? (!payload.strict_selection && key === 'antigravity' && profiles.find(profile => profile.id === 'builtin-antigravity'))
        ?? (!key && !runtime.profiles.authorityNodeId && profiles.find(profile => profile.type === 'codex'))
      if (!profile) throw new Error('Agent configuration unavailable')
      await assertExistingDirectory(payload.cwd)
      const provider = profileRoute(profile.id)
      if (payload.strict_selection || runtime.profiles.authorityNodeId) await requireProfileExecutable(profile, payload.cwd)
      const preference = creationModelPreference(runtime.profiles.defaultModelFor?.(profile.id), payload.model ?? undefined,
        payload.reasoning_effort ?? undefined, { fast: payload.fast, modelConfig: payload.model_config })
      const hint = preference?.model ?? profile.defaultModel
      // Creating a conversation must not wait for a cold native CLI probe.
      // Reuse a catalog this Host already read; otherwise give the probe a short
      // window (it usually answers at once from a warm Host), then continue with
      // the requested/default model as a provisional route and let the probe
      // finish in the background. The first turn resolves the advertised model
      // and fails there if it is unknown.
      let models = (await runtime.adapter.warmModels?.(provider, profile, hint)) ?? null
      const needsControls = Boolean(preference?.reasoningEffort || preference?.fast !== undefined || preference?.modelConfig !== undefined)
      if (models && needsControls && hint && runtime.adapter.modelControlsUnprobed?.(profile, models, hint)) models = null
      if (payload.strict_selection || runtime.profiles.authorityNodeId || payload.fast !== undefined || payload.model_config !== undefined || payload.reasoning_effort != null) {
        models ??= await runtime.adapter.listModels(provider, profile, hint, Boolean(hint))
      } else if (!models && hint) {
        const pending = Promise.resolve(runtime.adapter.listModels?.(provider, profile, hint, true))
        pending.catch(error => { this.ctx.logger?.warn?.('Kode runtime: warming the model catalog after create_session failed: %s', error.message) })
        models = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(null), CREATE_MODEL_WAIT_MS)
          pending.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
        })
      } else if (!models) {
        // Neither the caller nor the profile names a model: the probe is the
        // only way to know what this Agent advertises.
        models = await runtime.adapter.listModels(provider, profile, undefined)
      }
      const selection = models ? resolveDefaultSelection(models, preference, profile.defaultModel, {
        explicitReasoningEffort: payload.reasoning_effort != null,
        cursor: profile.type === 'cursor', exact: Boolean(payload.model && (payload.strict_selection || runtime.profiles.authorityNodeId)),
      }) : null
      const selectedModel = selection ? models.find(row => row.id === selection.model) : undefined
      const route = selection
        ? { provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) }
        : { provider, model: hint, ...(preference?.reasoningEffort ? { reasoningEffort: preference.reasoningEffort } : {}) }
      const registry = this.service('workspaceRegistry')
      const paHome = payload.pa_main === true || payload.cwd === process.env.KODE_PA_HOME || /[\\/]\.kode[\\/]pa[\\/]*$/.test(payload.cwd)
      const workspace = await registry.resolveByPath(payload.cwd) ?? await registry.create(payload.cwd, paHome ? payload.title?.trim() || 'Kira' : undefined)
      // The backend request id also names the session. An uncertain creation is
      // inspected/reused, never replaced by a fresh CLI thread.
      const prefix = payload.publish_empty_session === true ? 'mobile-open' : 'mobile'
      const sessionId = `${prefix}-${createHash('sha256').update(id).digest('hex')}`
      const existing = this.service('agents')?.get(sessionId) ?? (await readSessionList(controller, this.stop.signal, { maxAgeMs: NON_INITIAL_DIRECTORY_TTL_MS, source: 'runtime:create-check' })).items.find(row => row.sessionId === sessionId)
      const created = existing ? { sessionId } : await controller.create({ sessionId, workspaceId: workspace.id, agentPreset: 'kode-native' })
      if (!existing) invalidateSessionList(controller)
      if (created.sessionId !== sessionId) throw new Error('Session identity changed during creation')
      const { agent: resolved, error } = await controller.resolveAgent(sessionId)
      if (error) throw new Error(error.message)
      if (hasConversationActivity(resolved)) throw new Error('Partial session already has activity; inspect it before retrying creation')
      let agent = resolved
      if (typeof agent.selectModel !== 'function') {
        const factory = this.service('kodeNativeFactory')
        if (!factory?.promote) throw new Error('Kode Agent executor is not ready')
        agent = await factory.promote(agent, route)
      }
      agent.selectModel(route)
      const fast = selection ? selection.fast
        : profile.type === 'cursor' && cursorModelVariant(route.model)?.fast !== preference?.fast ? preference?.fast : undefined
      if (fast !== undefined && selectedModel?.fastCapability?.transport !== 'model-variant') appendFastPreference(agent.session, route, fast, selectedModel?.fastCapability?.tier)
      const modelConfig = selection ? selection.modelConfig : preference?.modelConfig
      if (modelConfig) appendModelConfigPreference(agent.session, route, modelConfig)
      await runtime.profiles.bind(agent.id, profile.id, profile); runtime.recordBinding(agent, profile, payload.bot_runtime)
      if (typeof payload.title === 'string' && payload.title.trim()) {
        await controller.rename?.({ sessionId: agent.id, title: payload.title.trim().slice(0, 120) }).catch(() => {})
      }
      const roleCeiling = payload.rolePermissionCeiling
      if (roleCeiling !== undefined) {
        const presets = this.service('permissionPresets')
        const mode = rolePermissionModes[roleCeiling]
        if (!mode || !presets?.names.includes(mode)) throw new Error('Unsupported delegation role permission')
        presets.set(agent.session, mode)
        appendPluginRecord(agent.session, rolePermissionEvent, { permissionCeiling: roleCeiling, roleReadOnly: payload.roleReadOnly === true })
      } else if (typeof payload.permission_mode === 'string') {
        // Hosted creations (for example a PA main session) name the requested
        // permission in the DSH/Kode enum, not the sandbox preset vocabulary.
        const presets = this.service('permissionPresets')
        const mode = rolePermissionModes[payload.permission_mode]
        if (!mode || !presets?.names.includes(mode)) throw new Error('Unsupported session permission mode')
        presets.set(agent.session, mode)
      }
      const systemPrompt = typeof payload.system_prompt === 'string' && payload.system_prompt.trim() ? payload.system_prompt : undefined
      if (systemPrompt) {
        const prior = agent.session.snapshotEvents().find(event => event.type === 'plugin:kode/system-context')
        if (prior && prior.data.text !== systemPrompt) throw new Error('Session system context changed on retry')
        if (!prior) appendPluginRecord(agent.session, 'plugin:kode/system-context', { text: systemPrompt })
      }
      await agent.ctx.sessions.flush(agent.session)
      let publicId = this.ids.get(created.sessionId)
      if (!Number.isSafeInteger(publicId) || publicId <= 0) {
        const row = (await readSessionList(controller, this.stop.signal, { source: 'runtime:create-row' })).items.find(row => row.sessionId === created.sessionId)
        if (!row) throw new Error('Created session is no longer available')
        // Reserve routing before the first prompt without exposing a blank
        // conversation. Normal content publication revives this retired DTO.
        const dto = this.projection(row, agent)
        if (!isPublishedDraft(created.sessionId)) dto.status = 'exited'
        const mapped = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [{ session_id: created.sessionId, dto, events: [] }] })
        publicId = mapped.sessions?.find(row => row.session_id === created.sessionId)?.id
        if (!Number.isSafeInteger(publicId) || publicId <= 0) throw new Error('Backend did not allocate the created session routing identity')
        this.ids.set(created.sessionId, publicId)
        // A failed directory publish may not have initialized `known`; the
        // next publish then reloads it from the backend, including this DTO.
        this.known?.set(created.sessionId, dto)
      }
      // Refresh the directory in the background. The conversation is durable
      // and routable already; a full pass over a large history must not make
      // the caller wait, and the periodic publish retries it if it fails.
      this.markDirty(created.sessionId, { structural: true })
      void this.publish({ coldLimit: BACKGROUND_COLD_BATCH }).catch(error => {
        if (this.stop.signal.aborted) return
        this.ctx.logger?.warn?.('Kode runtime: publishing after create_session failed; the directory will be republished: %s', error.message)
      })
      return { id: publicId, runtime_session_id: created.sessionId, ...(systemPrompt ? { system_prompt_applied: true } : {}), agent: profile.name, model: route.model,
        ...(roleCeiling !== undefined ? { rolePermissionCeiling: roleCeiling, roleReadOnly: payload.roleReadOnly === true } : {}),
        ...(fast !== undefined ? { fast } : {}),
        ...(modelConfig ? { model_config: modelConfig } : {}),
        ...(payload.strict_selection ? { profile_id: profile.id, ...(route.reasoningEffort ? { reasoning_effort: route.reasoningEffort } : {}) } : {}) }
    }
    if (kind === 'bot_config_sync') {
      const { syncBotConfig } = await import('./bots-api.js')
      return syncBotConfig(this.backend, payload)
    }
    if (kind === 'bot_run') {
      const { runBotForWatch } = await import('./bots-api.js')
      const sessionId = await runBotForWatch(this.ctx, this.backend, payload, id, this.stop.signal)
      // Kode follows the run by its routing id; wait for the first publication.
      for (let attempt = 0; attempt < 40 && !this.ids.get(sessionId); attempt++) {
        await this.publish({ coldLimit: 1, priorityIds: [sessionId] })
        if (!this.ids.get(sessionId)) await new Promise(resolve => setTimeout(resolve, 250))
      }
      const publicId = this.ids.get(sessionId)
      if (!Number.isSafeInteger(publicId) || publicId <= 0) throw new Error('Run session was not published')
      return { id: publicId, runtime_session_id: sessionId }
    }
    if (kind === 'bot_report') {
      if (typeof payload.session_id !== 'string' || !payload.session_id.trim()) throw new Error('Bot main session identity required')
      if (typeof payload.text !== 'string' || !payload.text.trim()) throw new Error('Report text required')
      return this.prompt(payload.session_id, id, { ...payload, mode: 'queue', report_kind: ['watch', 'subtask', 'system'].includes(payload.report_kind) ? payload.report_kind : 'system' })
    }
    if (kind === 'import_session') {
      // Kode GUI hands over a native session it has just stopped running in a
      // PTY; it waits until its own projection is gone before asking.
      const cwd = payload.cwd
      const registry = this.service('workspaceRegistry')
      const registeredWorkspace = typeof cwd === 'string' && registry?.list?.().some(workspace => workspace.path === cwd)
      if (!registeredWorkspace) {
        await assertExistingDirectory(cwd, `Saved session working directory does not exist on this Host: ${cwd ?? ''}`)
      }
      const tab = { backend_key: payload.backend_key, session_id: payload.session_id, cwd, title: payload.title, model: payload.model, dsh_session_id: payload.dsh_session_id }
      const result = await importSavedSession(this.ctx, this.backend, tab, { fresh: true, cold: payload.cold === true, validateCwd: !registeredWorkspace })
      if (result.sharedSession) throw new Error('This session is still running in another Kode runtime')
      this.markDirty(result.sessionId, { structural: true })
      if (!deferPublish) await this.publish({ coldLimit: 1, priorityIds: [result.sessionId] })
      return { id: this.ids.get(result.sessionId) ?? null, runtime_session_id: result.sessionId }
    }
    if (!sessionId) throw new Error('Session identity required')
    if (kind === 'rename') {
      await controller.rename({ sessionId, title: payload.title })
      return { accepted: true }
    }
    if (kind === 'forget_restart') {
      if (!this.restartFile) return { accepted: false }
      const removed = await forgetRestartSession(this.restartFile, sessionId)
      return { accepted: true, removed }
    }
    if (['queue_edit', 'queue_steer', 'queue_remove'].includes(kind)) {
      const itemId = payload.item_id
      if (typeof itemId !== 'string' || !itemId) throw new Error('Queue item identity required')
      const { agent, error } = await controller.resolveAgent(sessionId)
      if (error) throw new Error(error.message)
      const { inbox } = agent
      const index = inbox.nextTurn.findIndex(row => row.id === itemId)
      const row = inbox.nextTurn[index] ?? inbox.nextStep.find(row => row.id === itemId)
      if (row && queueOrigin(row) !== 'user') throw new Error('already_consumed')
      if (kind === 'queue_remove') {
        const userInput = row || agent.session.snapshotEvents().some(event =>
          event.type === 'agent/inbox/spliced' &&
          event.data.inserted.some(message => message.id === itemId && queueOrigin(message) === 'user'))
        if (!userInput) throw new Error('already_consumed')
        if (!agent.cancelInput) throw new Error('queue_unsupported')
        if ((await agent.cancelInput(itemId, { queuedOnly: true })).state !== 'queued_removed') throw new Error('already_consumed')
      } else if (!row) {
        throw new Error('already_consumed')
      } else if (kind === 'queue_edit') {
        if (typeof payload.text !== 'string' || !payload.text.trim()) throw new Error('Message must contain text')
        const content = [{ type: 'text', text: payload.text }]
        const attachments = row.content.filter(part => part.type !== 'text')
        if (attachments.length) inbox.replace(itemId, { ...row, content: [...content, ...attachments] })
        else await controller.updateQueue({ sessionId, itemId, action: { kind: 'edit', content } })
      } else {
        if (!this.steeringAvailable(agent, sessionId) || index < 0) throw new Error('steer_unsupported')
        if (agent.status === 'running') {
          await controller.updateQueue({ sessionId, itemId, action: { kind: 'steer' } })
        } else {
          agent.assertSteeringAvailable?.(row)
          inbox.splice('next-turn', index, 1, [], true)
          try { agent.steer(row) }
          catch (error) { inbox.splice('next-turn', index, 0, [row]); throw error }
        }
      }
      this.markDirty(sessionId)
      return { accepted: true, item_id: itemId }
    }
    if (kind === 'input') {
      if (!payload.attachments?.length && (typeof payload.text !== 'string' || !payload.text.trim())) throw new Error('Message must contain text')
      if (this.restartFile && payload.only_if_blank !== true) {
        await noteRestartManualRetry(this.restartFile, sessionId).catch(error => {
          this.ctx.logger?.warn?.('Kode restart quarantine clear failed: %s', error.message)
        })
      }
      if (payload.only_if_blank === true) {
        if (payload.attachments?.length) throw new Error('Recovery accepts text only')
        if (this.service('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) throw new Error('The recovered DSH session is archived')
        const { agent, error } = await controller.resolveAgent(sessionId)
        if (error) throw new Error(error.message)
        const acceptedEarlier = agent.session.snapshotEvents().some(event => event.type === 'user/message'
          ? event.data.source?.rpcId === id
          : event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.source?.rpcId === id))
        if (!acceptedEarlier) {
          if (hasConversationActivity(agent)) return { accepted: false, existing_conversation: true }
          // Queue synchronously after checking activity, before another input
          // can arrive during ordinary asynchronous prompt admission.
          agent.followup({ id, role: 'user', source: { kind: 'user', rpcId: id }, content: [{ type: 'text', text: payload.text }] })
        }
        await agent.ctx.sessions.flush(agent.session)
        this.coldStamps.delete(sessionId)
        return { accepted: true }
      }
      const registry = this.service('workspaceRegistry')
      if (registry?.archivedSessionIds?.includes(sessionId) && typeof registry.unarchiveSession === 'function') {
        await registry.unarchiveSession(sessionId)
        this.markDirty(sessionId, { structural: true })
      }
      const mode = this.inputMode(sessionId, payload)
      const system = payload.source_kind === 'pa-system' && payload.meta?.pa_system?.kind
      const accepted = system
        ? await this.prompt(sessionId, id, { ...payload, report_kind: 'system' })
        : payload.report_kind === undefined
        ? await controller.prompt({ sessionId, requestId: id, mode, content: [{ type: 'text', text: payload.text }] }, this.stop.signal)
        : await this.prompt(sessionId, id, payload)
      this.coldStamps.delete(sessionId)
      this.markDirty(sessionId)
      const agent = this.service('agents')?.get?.(sessionId)
      let receipt
      for (const event of agent?.session.snapshotEvents?.() ?? []) {
        if (event.type !== 'agent/inbox/spliced') continue
        receipt = event.data.inserted.find(row => row.source?.rpcId === id)
        if (receipt) return { ...accepted, delivery: event.data.target === 'next-step' ? 'steered' : 'queued', item_id: receipt.id }
      }
      return { ...accepted, delivery: mode === 'steer' ? 'steered' : 'queued', item_id: id }
    }
    if (kind === 'interrupt') {
      const result = await controller.cancel({ sessionId })
      this.markDirty(sessionId)
      return result
    }
    if (kind === 'release') {
      const live = this.service('agents')?.get?.(sessionId)
      if (live?.status === 'running') {
        this.pendingRelease.add(live)
        return { accepted: true }
      }
      // Release the idle native CLI process without archiving the conversation
      // so the session stays visible and resumable on its next turn.
      await this.service('kodeNativeFactory')?.release?.(sessionId)
      this.markDirty(sessionId)
      if (!deferPublish) await this.publish({ coldLimit: 0, dirtyOnly: true, dirtyIds: [sessionId] })
      return { accepted: true }
    }
    if (kind === 'archive_session') {
      const result = await archiveDshSession(this.ctx, sessionId, payload, this.stop.signal)
      if (result.archived) {
        this.clearSessionState(sessionId)
        this.markDirty(sessionId, { structural: true })
        // The archived gate prevents a new turn; release only this idle executor.
        try { await this.service('kodeNativeFactory')?.release?.(sessionId) }
        catch (error) { this.ctx.logger?.warn?.('Archived session executor release failed: %s', error.message) }
      }
      return result
    }
    if (kind === 'delete') {
      const binding = runtime?.profiles?.binding?.(sessionId)
      const cwd = binding?.profile?.type === 'cursor' && binding.threadId
        ? (this.service('agents')?.get(sessionId)?.session.header.cwd
          ?? (await readSessionList(controller, this.stop.signal, { maxAgeMs: NON_INITIAL_DIRECTORY_TTL_MS, source: 'runtime:delete-cwd' }))?.items?.find(row => row.sessionId === sessionId)?.cwd)
        : null
      await this.service('workspaceRegistry').archiveSession(sessionId, { stopActivity: true })
      // An archived session must not keep its CLI writing the native thread:
      // Kode may resume that thread in a PTY right after.
      await this.service('kodeNativeFactory')?.release?.(sessionId)
      if (binding?.profile?.type === 'cursor' && binding.threadId && cwd) {
        await ensureCursorCliChat(binding.threadId, cwd, { ...process.env, ...binding.profile.env }).catch(() => {})
      }
      this.clearSessionState(sessionId)
      this.markDirty(sessionId, { structural: true })
      if (!deferPublish) await this.publish({ coldLimit: 0 })
      return { accepted: true }
    }
    if (kind === 'answer' || kind === 'plan_response') return this.answer(sessionId, payload, kind)
    const { agent, error } = await controller.resolveAgent(sessionId)
    if (error) throw new Error(error.message)
    if (kind === 'model') {
      const profile = runtime.profiles.binding(sessionId)?.profile
      if (!profile) throw new Error('Session Agent configuration unavailable')
      const provider = profileRoute(profile.id)
      const effort = payload.reasoning_effort ?? undefined
      let result, selection
      if (payload.fast !== undefined || payload.model_config !== undefined) {
        if (payload.fast !== undefined && typeof payload.fast !== 'boolean') throw new Error('Fast 必须是布尔值。')
        result = await runtime.selectConversation({
          sessionId, profileId: profile.id, model: payload.model, modelConfig: payload.model_config, reasoningEffort: effort,
          ...(payload.fast !== undefined ? { fast: payload.fast } : {}),
        })
        selection = result?.next ?? result ?? { model: payload.model, reasoningEffort: effort }
      } else {
        selection = effort === undefined
          ? { model: payload.model }
          : resolveDefaultSelection(await runtime.adapter.listModels(provider, profile, payload.model, true), { model: payload.model, reasoningEffort: effort }, undefined, { cursor: profile.type === 'cursor' })
        result = agent.selectModel({ provider, model: selection.model, reasoningEffort: selection.reasoningEffort })
        await agent.ctx.sessions.flush(agent.session)
      }
      this.coldStamps.delete(sessionId)
      this.emit(sessionId, {
        key: `model:${id}`,
        kind: 'meta',
        payload: {
          model: selection.model ?? payload.model,
          reasoning_effort: selection.reasoningEffort ?? profile.defaultReasoningEffort ?? null,
        },
      })
      this.markDirty(sessionId)
      if (!deferPublish) await this.publish({ coldLimit: 0, dirtyOnly: true, dirtyIds: [sessionId] })
      return result
    }
    if (kind === 'mode') {
      const service = this.service('permissionPresets')
      if (!service?.names.includes(payload.mode)) throw new Error('Unsupported permission preset on this Host')
      const role = agent.session.snapshotEvents?.().findLast(event => event.type === rolePermissionEvent)?.data
      if (role && (presetRank.indexOf(payload.mode) < 0 || presetRank.indexOf(payload.mode) > presetRank.indexOf(rolePermissionModes[role.permissionCeiling]))) {
        throw new Error(`Delegation role permission ceiling is ${role.permissionCeiling}`)
      }
      service.set(agent.session, payload.mode)
      await agent.ctx.sessions.flush(agent.session)
      return { accepted: true, mode: service.current(agent.session) }
    }
    throw new Error(`Unsupported dsh session operation: ${kind}`)
  }
  /** Queue text into a session. Text Kode posts on its own behalf (a watch
   *  result, a task update) keeps a report source instead of the user's. */
  async prompt(sessionId, requestId, payload) {
    const controller = this.service('sessionController')
    const content = payload.attachments?.length ? await paInputContent(payload) : [{ type: 'text', text: payload.text }]
    if (!['watch', 'subtask', 'system'].includes(payload.report_kind)) return controller.prompt({ sessionId, requestId, mode: payload.mode === 'steer' ? 'steer' : 'queue', content }, this.stop.signal)
    const { agent, error } = await controller.resolveAgent(sessionId)
    if (error) throw new Error(error.message)
    const title = typeof payload.report_title === 'string' && payload.report_title.trim() ? payload.report_title.trim().slice(0, 120) : 'Kode 通知'
    agent.followup({ id: requestId, role: 'user', source: { kind: 'agent-message', form: 'relay',
      ...(payload.source_kind === 'pa-system' && payload.meta?.pa_system && { meta: payload.meta, rpcId: requestId }),
      reportKind: ['watch', 'subtask', 'system'].includes(payload.report_kind) ? payload.report_kind : 'system', title,
      ...(typeof payload.report_session === 'string' ? { reportSource: payload.report_session } : {}) }, content })
    await agent.ctx.parallel?.('session/flush', agent.session)
    return { accepted: true }
  }
  async publishStreams(entries, finalize, fail) {
    const sessions = entries.map(entry => publicationChunk(entry, entry.publication, true, true))
    let response
    try {
      response = await this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions })
    } catch (error) {
      if (this.stop.signal.aborted) throw error
      // Retry separately so a rejected session cannot starve its peers.
      if (entries.length === 1) return fail(entries[0], error)
      for (const entry of entries) await this.publishStreams([entry], finalize, fail)
      return
    }
    const ids = new Map((response?.sessions ?? []).map(row => [row.session_id, row.id]))
    for (const entry of entries) {
      const id = ids.get(entry.row.sessionId) ?? (entries.length === 1 ? ids.get(undefined) : undefined)
      if (id !== undefined) this.ids.set(entry.row.sessionId, id)
      finalize(entry)
    }
  }
  queueStream(attemptId, frame) {
    const stream = this.streams.get(attemptId)
    if (!stream) return
    stream.assembler.push(frame.chunk)
    stream.revision = frame.revision
    stream.pending = true
    // One wake for all producers. Control events still bypass this timer.
    this.streamTimer ??= setTimeout(() => {
      this.streamTimer = null
      for (const [id, current] of this.streams) this.flushStream(id, current)
    }, this.streams.size > 1 ? 180 : 90)
  }
  flushStream(attemptId, stream) {
    if (!stream?.pending) return
    stream.pending = false
    const text = textOf(stream.assembler.blocks())
    const key = `stream:${attemptId}:${stream.revision}`
    const event = { key, kind: 'message', payload: { id: stream.id, role: 'assistant', text, streaming: true } }
    streamSizes.set(event, 128 + 6 * (key.length + stream.id.length + text.length))
    this.emit(stream.sessionId, event)
  }
  emit(sessionId, event) {
    const rows = this.extra.get(sessionId) ?? []
    this.extra.set(sessionId, [...rows.filter(prior => !(event.payload.streaming && prior.payload.streaming && prior.payload.id === event.payload.id)), event])
    this.markDirty(sessionId)
  }
  hasRunningAgents() {
    const agents = this.service('agents')
    if (agents && typeof agents.values === 'function') {
      for (const agent of agents.values()) if (agent?.status === 'running') return true
    }
    return false
  }
  hasExtraEvents() {
    for (const rows of this.extra.values()) if (rows.length) return true
    return false
  }
  needsIncrementalPublish() {
    if (!this.initialPublishDone || !this.known || this.fullPublishNeeded) return false
    const controller = this.service('sessionController')
    if (controller && (this.lastDirectoryOwner !== controllerOwner(controller) || this.lastDirectoryRevision !== sessionListRevision(controller))) return false
    if (this.lastArchivedKey !== null && this.lastArchivedKey !== this.archivedKeyNow()) return false
    if (!this.lastDirectoryItems || (Date.now() - this.lastFullPublishAt) >= this.fullPublishIntervalMs) return false
    return this.dirtyIds.size > 0 || this.hasExtraEvents() || this.hasRunningAgents()
  }
  needsFullPublish() {
    // Strictly decoupled from cold backfill: deferred, backed-off, or oversized
    // cold items NEVER mark the directory dirty or trigger a full publish.
    if (!this.initialPublishDone || this.fullPublishNeeded) return true
    const controller = this.service('sessionController')
    if (controller && (this.lastDirectoryOwner !== controllerOwner(controller) || this.lastDirectoryRevision !== sessionListRevision(controller))) return true
    if (this.lastArchivedKey !== null && this.lastArchivedKey !== this.archivedKeyNow()) return true
    if ((Date.now() - this.lastFullPublishAt) >= this.fullPublishIntervalMs) return true
    if (this.dirty && this.dirtyIds.size === 0) return true
    return false
  }
  needsPublish() {
    if (this.needsIncrementalPublish() || this.needsFullPublish() || this.hasDueColdBackfill()) return true
    if (Date.now() - this.lastPublishAt >= this.idlePublishIntervalMs) return true
    return false
  }
  async ensureInitialPublish() {
    if (this.initialPublishDone) return true
    if (this.startupLeaseConflict) {
      const status = await this.backend.call(PREFIX + 'sessions?runtimes_only=1', undefined, this.stop.signal)
      if (status.runtimes?.[this.runtime] === true) return false
      this.startupLeaseConflict = false
    }
    await this.publish({ directoryOnly: true })
    return this.initialPublishDone
  }
  refreshPolicy() {
    if (Date.now() - (this.lastPolicyCheck ?? 0) <= POLICY_CHECK_INTERVAL_MS) return null
    if (this.policyCheckPending) return this.policyCheckPending
    this.policyCheckPending = Promise.all([
      this.backend.call('/api/v1/messaging/cloud/status', undefined, this.stop.signal),
      this.backend.call(PREFIX + 'sessions?runtimes_only=1', undefined, this.stop.signal),
    ]).then(([cloud, directory]) => {
      this.mobileEnabled = cloud.sync_enabled === true && cloud.binding_count > 0
      this.guiEnabled = directory.runtimes?.gui === true
      this.lastPolicyCheck = Date.now()
    }).finally(() => { this.policyCheckPending = null })
    return this.policyCheckPending
  }
  answer(sessionId, payload, kind) {
    const requestId = payload.request_id ?? payload.question_id ?? payload.plan_id
    const request = this.pending.get(requestId)
    if (!request || request.sessionId !== sessionId) throw new Error('This interaction has already settled or belongs to a different session')
    return Promise.resolve(request.answer(payload, kind)).then(result => {
      if (result?.accepted !== false) this.emit(sessionId, {
        key: `user-interaction:${requestId}`, kind: 'meta',
        payload: { user_interaction: kind === 'plan_response' ? 'plan_response' : 'answer' },
      })
      return result
    })
  }
  async settleOne(id, result) {
    this.results.set(id, result)
    await this.call('settle', { runtime: this.runtime, boot_id: this.bootId, id, result })
    this.results.delete(id)
  }
  async claimCommands() {
    const base = { runtime: this.runtime, boot_id: this.bootId }
    if (!this.longPoll) return (await this.call('claim', base)).commands
    try {
      return (await this.call('claim', { ...base, wait_ms: this.intervalMs })).commands
    } catch (error) {
      if (!/wait_ms/.test(error.message)) throw error
      this.longPoll = false
      return (await this.call('claim', base)).commands
    }
  }
  async executeCreations(commands) {
    const groups = new Map()
    for (const command of commands) {
      const key = command.session_id ?? command.id
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(command)
    }
    const pending = groups.values()
    const workers = Array.from({ length: Math.min(3, groups.size) }, async () => {
      for (const group of pending) {
        for (const command of group) {
          let result
          try { result = { value: await this.execute(command) } }
          catch (error) { result = { error: error.message } }
          try { await this.settleOne(command.id, result) }
          catch (error) {
            // settleOne retains the result for the next claimTick.
            this.ctx.logger?.warn?.('Kode runtime create settlement: %s', error.message)
          }
        }
      }
    })
    await Promise.all(workers)
  }
  async claimTick({ decouplePublish = false } = {}) {
    // Commands first: Kode waits on them during mode switches and must not
    // queue behind a publication pass. A lost settlement response is retried
    // without re-executing the command.
    for (const [id, result] of [...this.results]) { await this.call('settle', { runtime: this.runtime, boot_id: this.bootId, id, result }); this.results.delete(id) }
    const started = Date.now()
    const commands = await this.claimCommands()
    // Group consecutive batch-parallelizable commands of the same kind
    // so mode switches can publish once per batch and session creation can
    // use its own bounded workers, with strict ordering across kinds.
    const runs = []
    for (const command of commands) {
      const batchable = command.kind === 'import_session' || command.kind === 'delete' || command.kind === 'release' || command.kind === 'create_session'
      const prev = runs.at(-1)
      if (batchable && prev && prev.kind === command.kind) prev.items.push(command)
      else runs.push({ kind: batchable ? command.kind : null, items: [command] })
    }
    let lastPublished = false
    for (const run of runs) {
      if (run.kind === 'create_session') {
        await this.executeCreations(run.items)
        lastPublished = true
      } else if (run.kind && run.items.length > 1) {
        const outcomes = await Promise.all(run.items.map(async command => {
          try { return { command, result: { value: await this.execute(command, { deferPublish: true }) } } }
          catch (error) { return { command, result: { error: error.message } } }
        }))
        if (outcomes.some(entry => 'value' in entry.result)) {
          try {
            const dirtyBatchIds = outcomes.flatMap(entry => entry.result.value?.runtime_session_id ?? entry.command.session_id ?? [])
            await this.publish({
              coldLimit: 0,
              ...(run.kind === 'release' ? { dirtyOnly: true, dirtyIds: dirtyBatchIds } : {}),
              priorityIds: outcomes.flatMap(entry => entry.result.value?.runtime_session_id ?? []),
            })
            if (run.kind === 'import_session') {
              for (const entry of outcomes) {
                if ('value' in entry.result) entry.result.value.id = this.ids.get(entry.result.value.runtime_session_id) ?? null
              }
            }
          } catch (error) {
            for (const entry of outcomes) {
              if ('value' in entry.result) entry.result = { error: error.message }
            }
          }
          lastPublished = true
        } else {
          lastPublished = false
        }
        await Promise.all(outcomes.map(({ command, result }) => this.settleOne(command.id, result)))
      } else {
        for (const command of run.items) {
          let result
          try { result = { value: await this.execute(command) } } catch (error) { result = { error: error.message } }
          await this.settleOne(command.id, result)
          lastPublished = command.kind === 'model' || command.kind === 'import_session' || command.kind === 'delete' || command.kind === 'release'
        }
      }
    }
    if (decouplePublish && commands.length && !lastPublished) {
      for (const command of commands) {
        if (command.session_id) this.markDirty(command.session_id)
        else this.wakePublish()
      }
    }
    return { hadCommands: commands.length > 0, lastPublished, elapsed: Date.now() - started }
  }
  async publishTick() {
    if (!this.initialPublishDone) {
      await this.ensureInitialPublish()
      return
    }
    void this.refreshPolicy()?.catch?.(error => {
      if (!this.stop.signal.aborted) this.ctx.logger?.warn?.('Kode runtime policy check: %s', error.message)
    })
    if (this.needsIncrementalPublish()) {
      await this.publish({ dirtyOnly: true, coldLimit: 0 })
    } else if (this.needsFullPublish()) {
      await this.publish({
        coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH),
        listMaxAgeMs: this.fullPublishNeeded ? 0 : NON_INITIAL_DIRECTORY_TTL_MS,
        source: 'runtime:publish-tick',
      })
    } else if (this.hasDueColdBackfill()) {
      await this.publish({ coldOnly: true, coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH) })
    }
  }
  async tick() {
    // Until the first publication lands the host is unregistered and every
    // claim is rejected, so retry it each tick, not only while `known` is unset.
    if (!(await this.ensureInitialPublish())) return
    const policy = this.refreshPolicy()
    if (policy) await policy
    const outcome = await this.claimTick({ decouplePublish: false })
    if (!outcome.hadCommands) {
      if (this.needsPublish()) {
        if (this.needsIncrementalPublish()) await this.publish({ dirtyOnly: true, coldLimit: 0 })
        else if (this.needsFullPublish()) await this.publish({
          coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH),
          listMaxAgeMs: this.fullPublishNeeded ? 0 : NON_INITIAL_DIRECTORY_TTL_MS,
          source: 'runtime:tick',
        })
        else if (this.hasDueColdBackfill()) await this.publish({ coldOnly: true, coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH) })
      }
    } else if (!outcome.lastPublished) {
      // Commands already ran: keep their follow-up publication, but do not
      // start inspecting cold histories while the owner view is still loading.
      if (this.needsIncrementalPublish()) await this.publish({ dirtyOnly: true, coldLimit: 0 })
      else if (this.needsFullPublish()) await this.publish({
        coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH),
        listMaxAgeMs: this.fullPublishNeeded ? 0 : NON_INITIAL_DIRECTORY_TTL_MS,
        source: 'runtime:tick-followup',
      })
      else if (this.hasDueColdBackfill()) await this.publish({ coldOnly: true, coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH) })
    }
    return { hadCommands: outcome.hadCommands, elapsed: outcome.elapsed }
  }
  start() {
    this.heartbeat = setInterval(() => { if (this.initialPublishDone && !this.heartbeatPending) this.heartbeatPending = this.call('publish', { runtime: this.runtime, boot_id: this.bootId, sessions: [] }).catch(error => { if (!this.stop.signal.aborted) this.ctx.logger.warn('Kode runtime heartbeat: %s', error.message) }).finally(() => { this.heartbeatPending = null }) }, 4000)
    // Fast command consumption loop: completely decoupled from catalog/history
    // publication so slow reads or cold replays never stall runtime command claims.
    this.commandTask = (async () => {
      while (!this.stop.signal.aborted) {
        if (!this.initialPublishDone) {
          await this.sleepAbortable(Math.min(50, this.intervalMs))
          continue
        }
        let delay = this.intervalMs
        try {
          const outcome = await this.claimTick({ decouplePublish: true })
          delay = outcome?.hadCommands ? 0 : Math.max(0, this.intervalMs - (outcome?.elapsed ?? 0))
        } catch (error) {
          if (!this.stop.signal.aborted) this.ctx.logger?.warn?.('Kode runtime command claim: %s', error.message)
        }
        if (delay > 0 && !this.stop.signal.aborted) await this.sleepAbortable(delay)
      }
    })()
    // Independent background catalog & history publication loop.
    this.publishTask = (async () => {
      while (!this.stop.signal.aborted) {
        let delay = this.idlePublishIntervalMs
        try {
          if (!this.initialPublishDone) {
            const ready = await this.ensureInitialPublish()
            delay = ready ? 0 : this.intervalMs
          } else {
            void this.refreshPolicy()?.catch?.(error => {
              if (!this.stop.signal.aborted) this.ctx.logger?.warn?.('Kode runtime policy check: %s', error.message)
            })
            if (this.needsIncrementalPublish()) {
              await this.publish({ dirtyOnly: true, coldLimit: 0 })
              delay = this.dirtyIds.size > 0 ? Math.min(100, this.intervalMs) : this.nextPublishDelay()
            } else if (this.needsFullPublish()) {
              await this.publish({
                coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH),
                listMaxAgeMs: this.fullPublishNeeded ? 0 : NON_INITIAL_DIRECTORY_TTL_MS,
                source: 'runtime:background-full',
              })
              delay = this.nextPublishDelay()
            } else if (this.hasDueColdBackfill()) {
              await this.publish({ coldOnly: true, coldLimit: coldHistoryBudget(BACKGROUND_COLD_BATCH) })
              delay = this.nextPublishDelay()
            } else {
              delay = this.nextPublishDelay()
            }
          }
        } catch (error) {
          if (!this.stop.signal.aborted) this.ctx.logger?.warn?.('Kode runtime synchronization: %s', error.message)
          delay = this.intervalMs
        }
        if (delay > 0 && !this.stop.signal.aborted) await this.sleepPublish(delay)
      }
    })()
    this.task = Promise.all([this.commandTask, this.publishTask])
    return this
  }
  async close() {
    clearTimeout(this.streamTimer)
    this.streams.clear()
    clearInterval(this.heartbeat)
    this.updateRuntimeLease(0)
    this.stop.abort()
    this.wakePublish()
    this.startupDirectory = null
    for (const request of new Set(this.pending.values())) request.cancel?.()
    await Promise.allSettled([this.task, this.heartbeatPending, this.policyCheckPending])
    await this.backend.call(PREFIX + 'release', { runtime: this.runtime, boot_id: this.bootId }).catch(() => {})
  }
}

export function installRuntimeBridge(ctx, backend, options) {
  const bridge = new RuntimeBridge(ctx, backend, options)
  const eventSessionId = payload => payload?.agent?.id ?? payload?.session?.id ?? payload?.id ?? payload?.header?.id ?? null
  for (const eventName of ['session/event', 'agent/status', 'agent/inbox/spliced']) {
    ctx.on(eventName, payload => {
      bridge.markDirty(eventSessionId(payload))
      if (eventName === 'agent/status') void bridge.releaseOnIdle(payload.agent)
        .catch(error => ctx.logger?.warn?.('Deferred release failed: %s', error.message))
    }, { global: true })
  }
  for (const eventName of ['session/created', 'session/disposed', 'agent/created', 'agent/disposed']) {
    ctx.on(eventName, payload => bridge.markDirty(eventSessionId(payload), { structural: true }), { global: true })
  }
  ctx.on('settings/document-updated', ns => {
    if (bridge.invalidateSettings(ns)) bridge.markDirty()
  }, { global: true })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'chunk') return bridge.queueStream(frame.attemptId, frame)
    bridge.markDirty(agent?.id)
    if (frame.type === 'start') {
      const index = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message' && event.data.turn === frame.turn && event.data.step === frame.step).length
      bridge.streams.set(frame.attemptId, { sessionId: agent.id, id: `dsh:${agent.id}:${frame.turn}:${frame.step}:${index}`, assembler: new BlockAssembler() })
    } else if (frame.type === 'end') {
      bridge.flushStream(frame.attemptId, bridge.streams.get(frame.attemptId))
      bridge.streams.delete(frame.attemptId)
    }
  }, { global: true })
  bridge.start()
  ctx.provide('kodeRuntimeBridge', bridge)
  const disposeInteractions = installRuntimeInteractions(ctx, bridge)
  ctx.effect(() => disposeInteractions, 'kode.runtime-interactions')
  ctx.effect(() => () => bridge.close(), 'kode.runtime-bridge')
  return bridge
}
