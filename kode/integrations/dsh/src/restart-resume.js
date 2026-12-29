import { appendPluginRecord } from './session-store-compat.js'
import { readSessionList } from './session-list-read.js'
/** Persist execution intent, not the set of open tabs. Recovery runs once per Host boot. */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { isNativeRoutingFailure } from './native-startup.js'
import { sessionInspector } from './empty-session.js'

const resumeReminder = '应用重启导致上一轮任务中断。请根据已有会话上下文检查当前执行结果，继续完成尚未完成的任务；已完成的操作不要重复执行。'
const repairWindowMs = 24 * 60 * 60 * 1000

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
  constructor(ctx, backend, file) {
    this.ctx = ctx; this.backend = backend; this.file = file
    // Keep the old intent file writable by an older installation after rollback.
    this.discoveryFile = `${file}.discovery-v1.json`
    this.bootTime = Date.now(); this.records = {}; this.saving = Promise.resolve(); this.closed = false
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
    this.previous = new Set(Object.keys(this.records))
  }
  async saveDiscovery() {
    try { await writeState(this.discoveryFile, JSON.stringify(this.discovery)) }
    catch { this.ctx.logger?.warn('Kode restart discovery state could not be saved; discovery may retry at next startup.') }
  }
  /** One report per session per Host boot; Kode deduplicates on the boot. */
  async reportUncontinued(id, error, signal) {
    try {
      await this.backend.call('/api/v1/messaging/runtime/resume-failed', { runtime: 'dsh', session_id: id, error: String(error).slice(0, 300), boot: this.bootTime }, signal)
    } catch (reportError) {
      if (!signal.aborted) this.ctx.logger.warn('Kode could not report the unfinished resume of session %s: %s', id, reportError.message)
    }
  }
  persist() {
    const data = JSON.stringify(this.records)
    const write = this.saving.catch(() => {}).then(() => writeState(this.file, data))
    this.saving = write
    return write
  }
  async status(agent) {
    if (this.closed) return
    if (agent.status === 'running') this.records[agent.id] = true
    else if (!interruptedByRestart(agent.session.snapshotEvents())) delete this.records[agent.id]
    await this.persist()
  }
  async recover(signal) {
    const enabled = async () => (await this.backend.call('/api/v1/messaging/integrations?delegation=false', undefined, signal)).auto_resume_interrupted
    const get = name => this.ctx.get?.(name) ?? this.ctx[name]
    const controller = get('sessionController'), inspect = sessionInspector(controller, get('sessionQuery'), get('sessionPersistence'))
    const shouldResume = await enabled()
    signal.throwIfAborted()
    if (!shouldResume) { for (const id of this.previous) delete this.records[id]; await this.persist(); return }
    if (!inspect) return
    const archived = new Set(get('workspaceRegistry')?.archivedSessionIds ?? [])
    let nextAdmission = 0
    const continueSession = async (id, events) => {
      signal.throwIfAborted()
      try {
        if (archived.has(id)) { delete this.records[id]; return true }
        let live = get('agents').get(id)
        if (live?.status === 'running') return true
        // Only journalled work gets an explicit read. Background discovery keeps
        // its size limit. The journal loop admits one session at a time.
        const storedEvents = live?.session.snapshotEvents() ?? events ?? persistedEvents(await inspect(id, signal, { priority: true }))
        if (!storedEvents) return true
        if (!interruptedByRestart(storedEvents)) { delete this.records[id]; return true }
        // followup queues work without waiting for the CLI and MCP handshake.
        const delay = nextAdmission - performance.now()
        if (delay > 0) await scheduler.wait(delay, { signal })
        // Re-read policy before every admission: turning off the switch stops the batch.
        if (!await enabled()) return false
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
        if (agent.session.snapshotEvents && !interruptedByRestart(agent.session.snapshotEvents())) { delete this.records[id]; return true }
        const inputId = randomUUID()
        if (agent.session.header) appendPluginRecord(agent.session, 'plugin:kode/browser-internal-input', { inputId })
        agent.followup({ id: inputId, role: 'user', source: { kind: 'system' }, content: [{ type: 'text', text: resumeReminder }] })
        nextAdmission = performance.now() + 1500
        await agent.ctx.parallel('session/flush', agent.session)
      } catch (error) {
        if (signal.aborted) throw error
        this.ctx.logger.warn('Kode could not continue interrupted session %s: %s', id, error.message)
        // Nothing in the session's log records the attempt, so its parent is told through Kode.
        await this.reportUncontinued(id, error.message, signal)
      }
      return true
    }
    for (const id of this.previous) {
      if (!await continueSession(id)) { await this.persist(); return }
    }
    await this.persist()
    if (!this.discovery && controller.list) {
      this.discovery = { recentSince: this.needsBootstrap ? this.bootTime - 120_000 : null, pending: null }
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
    const pending = []
    for (const id of [...candidates, ...repair]) {
      await scheduler.yield()
      signal.throwIfAborted()
      if (this.previous.has(id) || archived.has(id)) continue
      const live = get('agents').get(id)
      if (live?.status === 'running') continue
      let events
      try { events = live?.session.snapshotEvents() ?? persistedEvents(await inspect(id, signal)) }
      catch (error) {
        signal.throwIfAborted()
        if (!repair.has(id) && error.code !== 'ENOENT' && error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') pending.push(id)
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
  const stop = new AbortController()
  const report = error => { if (!stop.signal.aborted) ctx.logger.warn('Kode restart recovery failed: %s', error.message) }
  ctx.on('agent/status', ({ agent }) => { void service.status(agent).catch(report) })
  for (const agent of ctx.agents.list()) if (agent.status === 'running') await service.status(agent)
  const task = service.recover(stop.signal).catch(report)
  ctx.effect(() => async () => { service.closed = true; stop.abort(); await task; await service.saving }, 'kode.restart-resume')
  return service
}
