import { appendPluginRecord } from './session-store-compat.js'
import { readSessionList } from './session-list-read.js'
/** Persist execution intent, not the set of open tabs. Recovery runs once per Host boot. */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { isNativeRoutingFailure } from './native-startup.js'
import { sessionInspector } from './empty-session.js'

const resumeReminder = '应用重启导致上一轮任务中断。请根据已有会话上下文检查当前执行结果，继续完成尚未完成的任务；已完成的操作不要重复执行。'
const repairWindowMs = 24 * 60 * 60 * 1000
const recoveryFileVersion = 1
const maxTransientAttempts = 3
const transientBackoffMs = [60_000, 3_600_000, 24 * 3_600_000]
const activeResumeServices = new Map()

function errorText(error) {
  const parts = []
  const visit = (value, depth = 0) => {
    if (!value || depth > 3 || parts.length >= 8) return
    if (typeof value === 'string') { parts.push(value); return }
    for (const key of ['name', 'code', 'message']) {
      if (key === 'name' && value.name === 'Error') continue
      if (typeof value[key] === 'string' && value[key].trim()) parts.push(value[key])
    }
    if (value.cause) visit(value.cause, depth + 1)
  }
  visit(error)
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500)
}

function errorMessage(error) {
  if (typeof error?.message === 'string' && error.message.trim()) return error.message.trim().slice(0, 300)
  return (errorText(error) || 'unknown error').slice(0, 300)
}

function errorFingerprint(error) {
  return createHash('sha256').update(errorText(error) || 'unknown error').digest('hex').slice(0, 16)
}

function isPermanentReadError(error) {
  return /SessionFormatError|stored log is corrupt|corrupt (?:session )?(?:log|format)|session (?:log|format).*corrupt/i.test(errorText(error))
}

function isMissingSessionError(error) {
  return error?.code === 'ENOENT' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

function transientBackoff(attempts) {
  return transientBackoffMs[Math.min(Math.max(attempts, 1), maxTransientAttempts) - 1]
}

function validRecoveryState(value) {
  return value && value.version === recoveryFileVersion
    && value.failures && typeof value.failures === 'object' && !Array.isArray(value.failures)
    && value.generations && typeof value.generations === 'object' && !Array.isArray(value.generations)
}

// Only startup errors known to occur before prompt submission are retryable.
// Never treat an ordinary user turn, tool failure, or ambiguous transport error as safe to repeat.
function failedResume(events, start, end) {
  const error = end?.data?.reason?.error
  if (!start || end?.data?.reason?.kind !== 'error' || error?.code !== 'NATIVE_AGENT'
    || !/^(?:Agent RPC thread\/resume: no rollout found for thread id [\w-]+$|Failed to read session .*load it with session\/load|This ACP Agent does not advertise model selection$|Antigravity 重连后仍未返回模型列表)/.test(error.message)) return false
  const inputs = events.filter(event => event.seq > start.seq && event.type === 'user/message')
  const input = inputs[0]?.data
  return inputs.length === 1 && input?.source?.kind === 'system' && input.content?.length === 1 && input.content[0]?.text === resumeReminder
}

async function writeState(file, data) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, data, { mode: 0o600 }); await rename(temp, file)
}

function persistedEvents(observation) {
  if (!observation?.events) return undefined
  const count = observation.persistedEventCount
  return Number.isInteger(count) && count >= 0 && count < observation.events.length
    ? observation.events.slice(0, count)
    : observation.events
}

export function interruptedByRestart(events) {
  const start = events.findLast(event => event.type === 'turn/start')
  if (!start) return false
  const end = events.findLast(event => event.type === 'turn/end' && event.seq > start.seq)
  if (events.some(event => event.seq > start.seq && event.type === 'plugin:kode/manual-stop')) return false
  if (!end) return true
  const reason = end.data?.reason
  if (isNativeRoutingFailure(reason) || failedResume(events, start, end)) return true
  if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') return true
  return reason?.kind === 'interrupted' && events.some(event => event.type === 'plugin:kode/restart-interrupted' && event.data?.startSeq === start.seq)
}

/** How a Host restart left the log's last turn, for the runtime bridge to
 *  mark the idle that closes it; undefined when it ended any other way. Only
 *  the last turn is reported: a later turn means the cut was already mended. */
export function lastTurnInterruption(events, persistedCount = events.length) {
  const start = events.findLast(event => event.type === 'turn/start')
  const endIndex = events.findLastIndex(event => event.type === 'turn/end'), end = events[endIndex]
  if (!start || !end || end.seq < start.seq) return undefined
  const reason = end.data?.reason
  if (isNativeRoutingFailure(reason) || failedResume(events, start, end)) {
    const error = reason?.error?.message
    return { restart_interrupted: 'resume_failed', ...(error ? { error: String(error).slice(0, 300) } : {}) }
  }
  // A cold read closes an open turn itself, after the persisted events: that
  // turn was still running when the Host stopped. A persisted manual stop is
  // left to the ordinary turn events.
  const stopped = events.some(event => event.seq > start.seq && event.type === 'plugin:kode/manual-stop')
  const cold = endIndex >= persistedCount && reason?.kind === 'interrupted'
  if (cold ? !stopped : interruptedByRestart(events)) return { restart_interrupted: 'restart' }
  return undefined
}
export class RestartResume {
  constructor(ctx, backend, file, { now = Date.now } = {}) {
    this.ctx = ctx; this.backend = backend; this.file = file
    // Keep the old intent file writable by an older installation after rollback.
    this.discoveryFile = `${file}.discovery-v1.json`
    this.failureFile = `${file}.recovery-v1.json`
    this.now = now; this.bootTime = this.now()
    this.records = {}; this.failures = {}; this.generations = {}
    this.saving = Promise.resolve(); this.failureSaving = Promise.resolve(); this.discoverySaving = Promise.resolve()
    this.suppressed = new Set(); this.closed = false
  }
  async load() {
    try { this.records = JSON.parse(await readFile(this.file, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error; this.needsBootstrap = true }
    try {
      const state = JSON.parse(await readFile(this.discoveryFile, 'utf8'))
      if (!state || (state.recentSince !== null && !Number.isFinite(state.recentSince))
        || (state.pending !== null && (!Array.isArray(state.pending) || !state.pending.every(id => typeof id === 'string' && id.length > 0)))) {
        throw new Error('Invalid restart discovery state')
      }
      this.discovery = state
    } catch (error) {
      if (error.code !== 'ENOENT') this.ctx.logger?.warn('Kode restart discovery state could not be read; discovery will retry.')
    }
    try {
      const state = JSON.parse(await readFile(this.failureFile, 'utf8'))
      if (!validRecoveryState(state)) throw new Error('Invalid restart recovery state')
      this.failures = state.failures
      this.generations = state.generations
    } catch (error) {
      if (error.code !== 'ENOENT') this.ctx.logger?.warn('Kode restart recovery state could not be read; recovery will rebuild it.')
    }
    this.previous = new Set(Object.keys(this.records))
  }
  async saveDiscovery() {
    const write = this.discoverySaving.catch(() => {}).then(() => writeState(this.discoveryFile, JSON.stringify(this.discovery)))
    this.discoverySaving = write
    try { await write }
    catch { this.ctx.logger?.warn('Kode restart discovery state could not be saved; discovery may retry at next startup.') }
  }
  async saveFailures() {
    const data = JSON.stringify({ version: recoveryFileVersion, failures: this.failures, generations: this.generations })
    const write = this.failureSaving.catch(() => {}).then(() => writeState(this.failureFile, data))
    this.failureSaving = write
    try { await write }
    catch { this.ctx.logger?.warn('Kode restart recovery state could not be saved; failures may not be quarantined.') }
  }
  /** Kode deduplicates by session, error fingerprint and explicit retry generation. */
  async reportUncontinued(id, error, signal, attempt = 0) {
    try {
      await this.backend.call(`/api/v1/messaging/runtime/resume-failed?attempt=${attempt}`, { runtime: 'dsh', session_id: id, error: String(error).slice(0, 300), boot: this.bootTime }, signal)
      return true
    } catch (reportError) {
      if (!signal.aborted) this.ctx.logger.warn('Kode could not report the unfinished resume of session %s: %s', id, reportError.message)
      return false
    }
  }
  persist() {
    const data = JSON.stringify(this.records)
    const write = this.saving.catch(() => {}).then(() => writeState(this.file, data))
    this.saving = write
    return write
  }
  removePending(id) {
    if (!Array.isArray(this.discovery?.pending)) return false
    const next = this.discovery.pending.filter(item => item !== id)
    if (next.length === this.discovery.pending.length) return false
    this.discovery.pending = next
    return true
  }
  async clearScheduling(id) {
    const hadIntent = id in this.records
    delete this.records[id]
    const removedPending = this.removePending(id)
    if (hadIntent) await this.persist()
    if (removedPending) await this.saveDiscovery()
    return hadIntent || removedPending
  }
  failureSkipReason(id) {
    const entry = this.failures[id]
    if (!entry) return null
    if (entry.quarantined) return 'quarantined'
    if (Number.isFinite(entry.nextRetryAt) && this.now() < entry.nextRetryAt) return 'backoff'
    return null
  }
  async recordFailure(id, error) {
    const fingerprint = errorFingerprint(error)
    const generation = this.generations[id] ?? 0
    const prior = this.failures[id]
    const same = prior?.fingerprint === fingerprint && prior?.generation === generation
    const attempts = same ? (prior.attempts ?? 1) + 1 : 1
    const permanent = isPermanentReadError(error)
    const quarantined = permanent || attempts >= maxTransientAttempts
    const now = this.now()
    const entry = {
      fingerprint,
      error: errorMessage(error),
      permanent,
      quarantined,
      attempts,
      generation,
      lastFailedAt: now,
      nextRetryAt: quarantined ? null : now + transientBackoff(attempts),
      reportedFingerprint: same ? prior.reportedFingerprint ?? null : null,
      reportedGeneration: same ? prior.reportedGeneration ?? null : null,
    }
    this.failures[id] = entry
    await this.saveFailures()
    return entry
  }
  async markFailureReported(id, fingerprint, generation) {
    const entry = this.failures[id]
    if (!entry || entry.fingerprint !== fingerprint || entry.generation !== generation) return
    entry.reportedFingerprint = fingerprint
    entry.reportedGeneration = generation
    await this.saveFailures()
  }
  async failSession(id, error, signal) {
    const entry = await this.recordFailure(id, error)
    const alreadyReported = entry.reportedFingerprint === entry.fingerprint
      && entry.reportedGeneration === entry.generation
    if (!alreadyReported) {
      const delivered = await this.reportUncontinued(id, entry.error, signal, entry.generation)
      if (delivered) await this.markFailureReported(id, entry.fingerprint, entry.generation)
    }
    if (entry.quarantined) await this.clearScheduling(id)
  }
  async forget(id) {
    this.suppressed.add(id)
    const hadFailure = id in this.failures
    if (hadFailure) delete this.failures[id]
    const hadIntent = id in this.records
    delete this.records[id]
    const removedPending = this.removePending(id)
    if (hadIntent) await this.persist()
    if (hadFailure) await this.saveFailures()
    if (removedPending) await this.saveDiscovery()
    return hadFailure || hadIntent || removedPending
  }
  async noteManualRetry(id) {
    if (!(id in this.failures) && !this.suppressed.has(id)) return this.generations[id] ?? 0
    this.suppressed.delete(id)
    const prior = this.generations[id] ?? this.failures[id]?.generation ?? 0
    this.generations[id] = prior + 1
    delete this.failures[id]
    await this.saveFailures()
    return this.generations[id]
  }
  async blockedSessions(ids, signal) {
    const blocked = new Map()
    for (let offset = 0; offset < ids.length; offset += 200) {
      const chunk = ids.slice(offset, offset + 200)
      if (!chunk.length) continue
      let response
      try {
        response = await this.backend.call('/api/v1/messaging/runtime/recovery-check', { runtime: 'dsh', session_ids: chunk }, signal)
      } catch (error) {
        if (signal.aborted) throw error
        if (error?.status === 404 || /\b404\b/.test(error?.message ?? '')) return blocked
        this.ctx.logger?.warn('Kode could not check terminal restart sessions: %s', error.message)
        return blocked
      }
      for (const row of response?.blocked ?? []) {
        if (typeof row?.session_id === 'string' && typeof row.reason === 'string') blocked.set(row.session_id, row.reason)
      }
    }
    return blocked
  }
  continuation(signal, enabled) {
    const get = name => this.ctx.get?.(name) ?? this.ctx[name]
    const controller = get('sessionController')
    const inspect = sessionInspector(controller, get('sessionQuery'), get('sessionPersistence'))
    const archived = new Set(get('workspaceRegistry')?.archivedSessionIds ?? [])
    let nextAdmission = 0
    const continueSession = async (id, events, { checkPolicy = true } = {}) => {
      signal.throwIfAborted()
      try {
        if (archived.has(id)) { await this.clearScheduling(id); return true }
        if (checkPolicy && !await enabled()) return false
        let live = get('agents').get(id)
        if (live?.status === 'running') return true
        let storedEvents
        try {
          // Only journalled work gets an explicit read. Background discovery keeps
          // its size limit. The journal loop admits one session at a time.
          storedEvents = live?.session.snapshotEvents() ?? events ?? persistedEvents(await inspect(id, signal, { priority: true }))
        } catch (error) {
          if (signal.aborted) throw error
          if (isMissingSessionError(error)) { await this.clearScheduling(id); return true }
          throw error
        }
        if (!storedEvents) return true
        if (!interruptedByRestart(storedEvents)) { await this.clearScheduling(id); return true }
        // followup queues work without waiting for the CLI and MCP handshake.
        const delay = nextAdmission - performance.now()
        if (delay > 0) await scheduler.wait(delay, { signal })
        // Re-read policy before every admission: turning off the switch stops the batch.
        if (checkPolicy && !await enabled()) return false
        signal.throwIfAborted()
        // Opening a tab while recovery waits can materialize an idle agent.
        if (get('workspaceRegistry')?.archivedSessionIds?.includes(id)) { delete this.records[id]; return true }
        live = get('agents').get(id)
        if (live?.status === 'running') return true
        const result = live ? { agent: live } : await controller.resolveAgent(id)
        signal.throwIfAborted()
        if (result.error) throw new Error(result.error.message)
        const agent = result.agent
        if (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return true
        if (!agent.isKodeNativeAgent && agent.options?.provider?.startsWith('kode-agent-')) throw new Error('会话仍由旧执行器持有，请重新启动 Desktop 以释放旧实例。')
        if (agent.session.snapshotEvents && !interruptedByRestart(agent.session.snapshotEvents())) { await this.clearScheduling(id); return true }
        const inputId = randomUUID()
        if (agent.session.header) appendPluginRecord(agent.session, 'plugin:kode/browser-internal-input', { inputId })
        agent.followup({ id: inputId, role: 'user', source: { kind: 'system' }, content: [{ type: 'text', text: resumeReminder }] })
        if (id in this.failures) { delete this.failures[id]; await this.saveFailures() }
        nextAdmission = performance.now() + 1500
        await agent.ctx.parallel('session/flush', agent.session)
      } catch (error) {
        if (signal.aborted) throw error
        this.ctx.logger.warn('Kode could not continue interrupted session %s: %s', id, error.message)
        // Nothing in the session's log records the attempt, so its parent is told through Kode.
        await this.failSession(id, error, signal)
      }
      return true
    }
    return { get, controller, inspect, archived, continueSession }
  }
  async status(agent) {
    if (this.closed) return
    if (this.suppressed.has(agent.id) || this.failures[agent.id]?.quarantined) delete this.records[agent.id]
    else if (agent.status === 'running') this.records[agent.id] = true
    else if (!interruptedByRestart(agent.session.snapshotEvents())) delete this.records[agent.id]
    await this.persist()
  }
  /** Explicit human retry: clear quarantine, advance the notification key and try once. */
  async retry(id, signal = new AbortController().signal) {
    await this.noteManualRetry(id)
    if (this.closed) return false
    const continuation = this.continuation(signal, async () => true)
    if (!continuation.inspect) return false
    this.records[id] = true
    await this.persist()
    return continuation.continueSession(id, undefined, { checkPolicy: false })
  }
  async recover(signal) {
    const enabled = async () => (await this.backend.call('/api/v1/messaging/integrations?delegation=false', undefined, signal)).auto_resume_interrupted
    const shouldResume = await enabled()
    signal.throwIfAborted()
    if (!shouldResume) { for (const id of this.previous) delete this.records[id]; await this.persist(); return }
    const continuation = this.continuation(signal, enabled)
    const { get, controller, inspect, archived, continueSession } = continuation
    const blocked = await this.blockedSessions([...this.previous], signal)
    for (const id of blocked.keys()) {
      delete this.records[id]
      this.suppressed.add(id)
      this.removePending(id)
    }
    if (blocked.size) await this.persist()
    if (!inspect) { if (blocked.size && this.discovery) await this.saveDiscovery(); return }
    for (const id of this.previous) {
      if (blocked.has(id) || archived.has(id) || this.failures[id]?.quarantined) {
        if (this.failures[id]?.quarantined) await this.clearScheduling(id)
        continue
      }
      if (this.failureSkipReason(id)) continue
      if (!await continueSession(id)) { await this.persist(); return }
    }
    await this.persist()
    if (!this.discovery && controller.list) {
      this.discovery = { recentSince: this.needsBootstrap ? this.bootTime - 120_000 : null, pending: null }
      await this.saveDiscovery()
    } else if (this.discovery && blocked.size) {
      await this.saveDiscovery()
    }
    // Older hosts discarded the intent after a failed automatic resume.
    // Check recent rows once, without reopening the entire history on every boot.
    const repairSince = this.bootTime - repairWindowMs
    if (!this.discovery) return
    const repair = new Set()
    if (this.discovery.pending && !this.discovery.checkedResumeFailures && controller.list) {
      const known = new Set(this.discovery.pending)
      for (const row of (await readSessionList(controller, signal)).items) {
        if (!row.blank && row.updatedAt >= repairSince && !known.has(row.sessionId)) repair.add(row.sessionId)
      }
    }
    if (this.discovery.pending?.length === 0 && !repair.size) {
      if (!this.discovery.checkedResumeFailures && controller.list) {
        this.discovery.checkedResumeFailures = true
        await this.saveDiscovery()
      }
      return
    }
    if (this.discovery.pending === null && !controller.list) return

    // After the journal, discover once what an earlier installation may have
    // dropped. Retries retain only inaccessible rows instead of scanning again.
    await scheduler.yield()
    signal.throwIfAborted()
    const { recentSince } = this.discovery
    const candidates = this.discovery.pending
      ?? (await readSessionList(controller, signal)).items.filter(row => !row.blank).map(row => row.sessionId)
    const allCandidates = [...new Set([...candidates, ...repair])]
    const terminal = await this.blockedSessions(allCandidates, signal)
    const pending = []
    for (const id of allCandidates) {
      await scheduler.yield()
      signal.throwIfAborted()
      if (this.previous.has(id) || archived.has(id) || terminal.has(id)) continue
      const skip = this.failureSkipReason(id)
      if (skip === 'quarantined') continue
      if (skip === 'backoff') {
        if (!repair.has(id)) pending.push(id)
        continue
      }
      const live = get('agents').get(id)
      if (live?.status === 'running') continue
      let events
      try { events = live?.session.snapshotEvents() ?? persistedEvents(await inspect(id, signal)) }
      catch (error) {
        signal.throwIfAborted()
        if (isMissingSessionError(error)) continue
        const failure = await this.recordFailure(id, error)
        if (!repair.has(id) && !failure.quarantined) pending.push(id)
        continue
      }
      if (!events) { if (!repair.has(id)) pending.push(id); continue }
      const lastStart = events.findLast(event => event.type === 'turn/start')
      const lastEnd = lastStart && events.findLast(event => event.type === 'turn/end' && event.seq > lastStart.seq)
      const evidence = events.findLast(event => event.type === 'plugin:kode/restart-interrupted' && event.data?.startSeq === lastStart?.seq)
      const at = evidence?.data?.interruptedAt ?? lastEnd?.time ?? events.at(-1)?.time
      if (!interruptedByRestart(events)) continue
      const retryStartup = lastEnd?.time >= repairSince && failedResume(events, lastStart, lastEnd)
      const legacy = !repair.has(id) && (isNativeRoutingFailure(lastEnd?.data?.reason) || recentSince !== null && at >= recentSince)
      if (!retryStartup && !legacy) continue
      this.records[id] = true
      await this.persist()
      if (!await continueSession(id, events)) return
    }
    signal.throwIfAborted()
    await this.persist()
    this.discovery = { recentSince, pending, checkedResumeFailures: true }
    await this.saveDiscovery()
  }
}
export async function installRestartResume(ctx, backend, file) {
  const service = new RestartResume(ctx, backend, file)
  await service.load()
  activeResumeServices.set(file, service)
  const stop = new AbortController()
  const report = error => { if (!stop.signal.aborted) ctx.logger.warn('Kode restart recovery failed: %s', error.message) }
  ctx.on('agent/status', ({ agent }) => { void service.status(agent).catch(report) })
  for (const agent of ctx.agents.list()) if (agent.status === 'running') await service.status(agent)
  const task = service.recover(stop.signal).catch(report)
  ctx.effect(() => async () => {
    service.closed = true
    stop.abort()
    await task
    await Promise.all([
      service.saving,
      service.failureSaving.catch(() => {}),
      service.discoverySaving.catch(() => {}),
    ])
    if (activeResumeServices.get(file) === service) activeResumeServices.delete(file)
  }, 'kode.restart-resume')
  return service
}

export async function forgetRestartSession(file, id) {
  const service = activeResumeServices.get(file)
  if (service) return service.forget(id)
  if (!file) return false
  let changed = false
  const edit = async (path, mutate) => {
    try {
      const value = JSON.parse(await readFile(path, 'utf8'))
      if (!mutate(value)) return false
      await writeState(path, JSON.stringify(value))
      return true
    } catch (error) {
      if (error.code !== 'ENOENT') return false
      return false
    }
  }
  if (await edit(file, value => {
    if (!value || typeof value !== 'object' || !(id in value)) return false
    delete value[id]
    return true
  })) changed = true
  if (await edit(`${file}.discovery-v1.json`, value => {
    if (!Array.isArray(value?.pending) || !value.pending.includes(id)) return false
    value.pending = value.pending.filter(item => item !== id)
    return true
  })) changed = true
  if (await edit(`${file}.recovery-v1.json`, value => {
    if (!validRecoveryState(value) || !(id in value.failures)) return false
    delete value.failures[id]
    return true
  })) changed = true
  return changed
}

export async function noteRestartManualRetry(file, id) {
  const service = activeResumeServices.get(file)
  if (service) return service.noteManualRetry(id)
  if (!file) return 0
  const path = `${file}.recovery-v1.json`
  try {
    const state = JSON.parse(await readFile(path, 'utf8'))
    if (!validRecoveryState(state) || !(id in state.failures)) return state?.generations?.[id] ?? 0
    const generation = (state.generations[id] ?? state.failures[id]?.generation ?? 0) + 1
    state.generations[id] = generation
    delete state.failures[id]
    await writeState(path, JSON.stringify(state))
    return generation
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    return 0
  }
}
