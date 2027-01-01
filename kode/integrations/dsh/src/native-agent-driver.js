/** Native Agent scheduling. No harness prompt assembly or model-request loop. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from './session-store-compat.js'
import { AssistantStreamAccumulator, BlockAssembler } from '@deepseek-ai/dsh-llm'
import { captureNativeTools } from './native-tools.js'
import { questionHeaderTools } from './codex-async-question.js'
import { humanInput } from './native-commands.js'
import { runHumanShell } from './native-shell.js'
import { fastPreference, fastServiceTier } from './model-fast.js'
import { modelConfigPreference } from './model-config.js'
import { modelSwitch } from './model-switch.js'
import { queueOrigin } from './queue-steering.js'
import { AcpTurnCancelledError } from './acp-session.js'
import { historyEditSurface, historyEditTarget } from './history-edit.js'

export const boundaryProjection = {
  key: 'kodeTurnBoundary', stateVersion: 3,
  stateSchema: z.object({ openTurnStartSeq: z.number().nullable(), lastStepStartSeq: z.number().nullable(), lastStepBoundary: z.object({ kind: z.enum(['start', 'end']), seq: z.number(), step: z.number() }).nullable(), lastTurn: z.number() }),
  init: () => ({ openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }),
  apply: (state, event) => {
    if (event.type === 'turn/start') return { ...state, openTurnStartSeq: event.seq, lastTurn: Math.max(state.lastTurn,event.data.turn) }
    if (event.type === 'turn/end') return { ...state, openTurnStartSeq: null }
    if (event.type === 'step/start') return { ...state, lastStepStartSeq: event.seq, lastStepBoundary: { kind: 'start', seq: event.seq, step: event.data.step } }
    if (event.type === 'step/end') return { ...state, lastStepBoundary: { kind: 'end', seq: event.seq, step: event.data.step } }
    return state
  },
}
const inboxSchema = z.object({ 'next-turn': z.array(z.any()), 'next-step': z.array(z.any()) })
/** Backoff before a parked queue with waiting input is attempted again. The
 *  budget is spent once per stall and only progress renews it. */
export const PARK_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000, 300_000]
const PARK_RETRY_BUSY_MS = 1_000
export const inboxProjection = {
  key: 'kodeInbox', stateVersion: 1, stateSchema: inboxSchema,
  init: () => ({ 'next-turn': [], 'next-step': [] }),
  apply: (state, event) => {
    if (event.type !== 'agent/inbox/spliced') return state
    const { target, start, removedCount = 0, inserted } = event.data
    const rows = [...state[target]]; rows.splice(start, removedCount, ...inserted)
    return { ...state, [target]: rows }
  }, wire: { viewSchema: inboxSchema, view: state => state },
}
class Inbox {
  constructor(agent) { this.agent = agent }
  get state() { return this.agent.ctx.sessionProjections.stateOf(this.agent.session, 'kodeInbox') ?? inboxProjection.init() }
  get nextTurn() { return this.state['next-turn'] }
  get nextStep() { return this.state['next-step'] }
  get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0 }
  splice(target, start, count, inserted, canceled = false) {
    const rows = this.state[target], index = start < 0 ? Math.max(0, rows.length + start) : Math.min(start, rows.length)
    const removed = rows.slice(index, index + count)
    const next = rows.toSpliced(index, count, ...inserted)
    const ids = new Set()
    for (const message of [...next, ...this.state[target === 'next-turn' ? 'next-step' : 'next-turn']]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }
    const event = this.agent.session.append('agent/inbox/spliced', { target, start: index, removedCount: removed.length, inserted, ...(canceled ? { outcome: 'canceled' } : {}) })
    for (const message of removed) if (canceled) this.agent.events.emit('agent/inbox/discarded', { message })
    for (const message of event.data.inserted) this.agent.events.emit('agent/inbox/inserted', { message })
    return removed
  }
  append(target, message) { this.splice(target, this.state[target].length, 0, [message]) }
  prepend(target, message) { this.splice(target, 0, 0, [message]) }
  replace(id, message) { for (const target of ['next-turn', 'next-step']) { const index = this.state[target].findIndex(row => row.id === id); if (index >= 0) { this.splice(target, index, 1, [message], true); return true } } return false }
  remove(id) { for (const target of ['next-turn', 'next-step']) { const index = this.state[target].findIndex(row => row.id === id); if (index >= 0) { this.splice(target, index, 1, [], true); return true } } return false }
  clear() { for (const target of ['next-step', 'next-turn']) this.splice(target, 0, this.state[target].length, [], true) }
  claim(turn) {
    const messages = [...this.splice('next-step', 0, this.nextStep.length, []), ...this.splice('next-turn', 0, 1, [])]
    for (const message of messages) this.agent.events.emit('agent/inbox/claimed', { message, turn })
    return messages
  }
}
export class NativeAgentDriver {
  constructor(ctx, id, options, session, runtime) {
    this.isKodeNativeAgent = true
    this.id = id; this.options = options; this.session = session; this.runtime = runtime
    this.scope = createScope(ctx, this); this.ctx = this.scope.ctx; this.events = agentEvents(ctx, this)
    this.activeInputs = new Set(); this.inbox = new Inbox(this); this.status = 'idle'; this.activity = Promise.resolve(); this.ready = false; this.disposed = false; this.revision = 0
    this.progress = 0; this.parkedAtProgress = 0; this.parkRetries = 0; this.parkTimer = undefined
    // DSH 0.2.2 validates image admission and model changes through this API.
    // Read the live projection so a pending selection wins over the last turn.
    this.model = {
      current: () => {
        const state = this.ctx.sessionProjections.stateOf(this.session, 'modelSelection')
        const selected = state?.pending ?? state?.next ?? state?.lastUsed ?? this.options
        return selected?.provider && selected?.model ? { ...selected } : undefined
      },
      select: selected => { this.selectModel(selected) },
    }
    this.turn = ctx.sessionProjections.stateOf(session, 'kodeTurnBoundary')?.lastTurn ?? 0
  }
  setStatus(status) { if (this.status !== status) { this.status = status; this.events.emit('agent/status', { status }) } }
  selectModel({provider,model,reasoningEffort}) {
    if(!provider?.startsWith('kode-agent-')||typeof model!=='string'||!model)throw new Error('Select a native Agent model')
    const selected={provider,model,...(reasoningEffort?{reasoningEffort}:{})}
    this.session.append('model/selection',selected)
    this.options={...selected}
    return{selected}
  }
  send(message, target, wakeup) { if (this.disposed) throw new Error('Agent runtime has been unplugged'); this.inbox.append(target, message); if (wakeup) { this.parked = false; this.wake() } }
  followup(message) { this.send(message, 'next-turn', true) }
  canSteerRelay() {
    if (this.status !== 'running' || this.disposed || this.abort?.signal.aborted || !this.runtime.adapter.supportsSteering?.(this)) return false
    if (this.inbox.nextTurn.some(row => queueOrigin(row) === 'user')) return false
    // Match the SessionController's check for pending human input. A relay
    // never answers one, and ACP cancel/resume would dismiss the live request.
    const pending = this.ctx.get?.('typertGateway')?.getPendingRemoteEvents?.() ?? []
    for (const { agentId } of pending) if (String(agentId) === this.id) return false
    return true
  }
  assertSteeringAvailable(message) {
    if (this.disposed) throw new Error('Agent runtime has been unplugged')
    if (this.status === 'running' && ['user', 'human'].includes(message.source?.kind) && !this.runtime.adapter.supportsSteering?.(this)) throw new Error('当前 Agent 不支持原生中途插入，请选择排队发送。')
  }
  steer(message) {
    this.assertSteeringAvailable(message)
    this.send(message, 'next-step', true)
    this.scheduleSteering()
  }
  scheduleSteering() {
    if (this.steeringTask) { this.steeringRequested = true; return }
    if (!this.runtime.adapter.canSteer?.(this.id) || !this.inbox.nextStep.length) return
    this.steeringRequested = false
    this.steeringTask = (async () => {
      while (this.inbox.nextStep.length && this.runtime.adapter.canSteer(this.id) && !this.abort.signal.aborted) {
        const message = this.inbox.nextStep[0]
        let admitted = false
        const result = await this.runtime.adapter.steer(this, message, this.abort.signal, {
          admit: async () => {
            if (this.inbox.nextStep[0] !== message) return false
            if (message.source?.kind === 'agent-message' && message.source.form === 'relay' && !this.canSteerRelay()) {
              this.inbox.splice('next-step', 0, 1, [])
              this.inbox.append('next-turn', message)
              return false
            }
            this.inbox.splice('next-step', 0, 1, []); admitted = true
            this.activeInputs.add(message.id)
            this.events.emit('agent/inbox/claimed', { message, turn: this.turn })
            await this.ctx.sessions.flush(this.session); return true
          },
          accepted: () => this.session.append('user/message', message, { surfaceOp: 'append' }),
        }).catch(error => ({ status: admitted ? 'uncertain' : 'not-ready', error }))
        if (result.status === 'not-ready') {
          if (result.error) this.events.emit('agent/error', { turn: this.turn, step: 1, error: result.error })
          if (!result.error && this.inbox.nextStep[0] !== message) continue
          break
        }
        if (result.status === 'rejected') { this.activeInputs.delete(message.id); this.inbox.prepend('next-turn', message); break }
        if (result.status === 'uncertain') this.events.emit('agent/error', { turn: this.turn, step: 1, error: new Error('中途插入的投递结果不确定；为避免重复执行，未自动重发。') })
      }
    })().catch(error => { this.events.emit('agent/error', { turn: this.turn, step: 1, error }) }).finally(() => { this.steeringTask = undefined; if (this.steeringRequested) this.scheduleSteering() })
  }
  inject(message) { this.send(message, 'next-step', false) }
  cancel(cause, options = {}) { if (cause?.kind !== 'disposed' && this.status === 'running') appendPluginRecord(this.session, 'plugin:kode/manual-stop', {}); if (!options.keepInbox) this.inbox.clear(); this.abort?.abort(cause) }
  // Internal control primitive: callers must authenticate and bind message→input.
  // Aborting the runtime is only a request, never proof of process termination.
  async cancelInput(inputId, { queuedOnly = false } = {}) {
    if (typeof inputId !== 'string' || !inputId) throw new Error('Input ID is required')
    const prior = this.session.snapshotEvents().find(event => event.type === 'plugin:kode/input-cancellation' && event.data.inputId === inputId)
    if (prior) {
      if (queuedOnly) return { state: 'cancel_unconfirmed', reason: 'input_not_queued' }
      // Reassert an interrupted stop request only against that exact sole input.
      // Replaying a result must never stop a later or shared turn.
      if (prior.data.result.reason === 'stop_requested' && this.activeInputs.size === 1 && this.activeInputs.has(inputId)) this.cancel({ kind: 'input_cancel', inputId }, { keepInbox: true })
      await this.ctx.sessions.flush(this.session)
      return { ...prior.data.result }
    }
    if (this.activeInputs.has(inputId)) {
      if (queuedOnly) return { state: 'cancel_unconfirmed', reason: 'input_not_queued' }
      const result = { state: 'cancel_unconfirmed', reason: this.activeInputs.size !== 1 ? 'shared_turn' : 'stop_requested' }
      appendPluginRecord(this.session, 'plugin:kode/input-cancellation', { inputId, result })
      if (result.reason === 'stop_requested') this.cancel({ kind: 'input_cancel', inputId }, { keepInbox: true })
      await this.ctx.sessions.flush(this.session)
      return result
    }
    if (this.inbox.remove(inputId)) {
      await this.ctx.sessions.flush(this.session)
      return { state: 'queued_removed' }
    }
    // Recover an already persisted queue removal after a lost response. A
    // consumed input cannot be reclassified as withdrawn by a later splice.
    const queues = { 'next-turn': [], 'next-step': [] }
    let removed = false, consumed = false
    for (const event of this.session.snapshotEvents()) {
      if (event.type === 'user/message' && event.data.id === inputId) consumed = true
      if (event.type !== 'agent/inbox/spliced' || !queues[event.data.target]) continue
      const data = event.data
      const prior = queues[data.target].splice(data.start, data.removedCount ?? 0, ...data.inserted.map(m => m.id))
      if (data.outcome === 'canceled' && prior.includes(inputId) && !data.inserted.some(m => m.id === inputId)) removed = true
    }
    if (removed && !consumed) {
      await this.ctx.sessions.flush(this.session)
      return { state: 'queued_removed' }
    }
    return { state: 'cancel_unconfirmed', reason: 'input_not_active_or_queued' }
  }
  async whenIdle() { let pending; do { await (pending = this.activity) } while (pending !== this.activity) }
  async runMaintenance(job) {
    if (this.status !== 'idle' || this.maintenance) throw new Error('Agent already has active work')
    this.maintenance = true; this.abort = new AbortController()
    const operation = Promise.resolve().then(() => job(this.abort.signal))
    this.activity = operation.catch(() => {})
    try { return await operation } finally { this.maintenance = false; this.wake() }
  }
  hasPendingWork() { return Boolean(this.inbox.nextTurn.length || this.inbox.nextStep.length || this.runtime.adapter.hasContinuation?.(this.id)) }
  start() { this.ready = true; this.wake() }
  wake() {
    if (!this.ready || this.disposed || this.parked || this.maintenance || this.status === 'running' || !this.hasPendingWork()) return
    this.setStatus('running'); this.abort = new AbortController()
    this.activity = this.ctx.agents.withInitiator(this, () => this.drive(this.abort.signal))
      .then(() => { this.parkRetries = 0; this.stalled = undefined; this.stalledReported = false }, error => this.park(error))
      .finally(() => { this.setStatus('idle'); this.wake() })
  }
  /** A failed start parks the queue rather than spinning on it. Recovery stays
   *  bounded and visible: waiting input is retried with backoff, and a queue
   *  that keeps failing is recorded as stalled instead of hanging silently. */
  park(error) {
    this.parked = true; this.lastError = error
    this.ctx.logger?.warn('Kode Agent could not start: %s', error.stack ?? error.message)
    if (this.disposed || !this.hasPendingWork()) { this.events.emit('agent/error', { turn: this.turn, step: 1, error }); return }
    // Only a completed turn earns a new retry budget. Flushing may keep failing
    // while each turn still consumes one queued input.
    if (this.parkedAtProgress !== this.progress) { this.parkRetries = 0; this.stalled = undefined; this.stalledReported = false; this.parkedAtProgress = this.progress }
    const delays = this.runtime.parkRetryDelays ?? PARK_RETRY_DELAYS_MS
    const attempts = this.parkRetries += 1
    this.stalled = { since: this.stalled?.since ?? Date.now(), attempts, error: String(error?.message ?? error).slice(0, 500) }
    // The first failure and the final stall are reported; retries in between
    // are logged, so a broken start does not repeat one error for every attempt.
    if (attempts === 1) this.events.emit('agent/error', { turn: this.turn, step: 1, error })
    if (attempts > delays.length) return this.reportStalled()
    // A new message can un-park the queue while an older timer is still
    // pending; that timer must not fire as an extra retry of this stall.
    clearTimeout(this.parkTimer)
    const delay = delays[attempts - 1]
    this.stalled.retryAt = Date.now() + delay
    this.ctx.logger?.warn('Kode Agent queue parked; attempt %d of %d resumes in %dms', attempts, delays.length + 1, delay)
    const resume = () => {
      this.parkTimer = undefined
      if (this.disposed || !this.parked || !this.hasPendingWork()) return
      // Maintenance owns the idle state until it ends; ask again shortly.
      if (this.status !== 'idle' || this.maintenance) { this.parkTimer = setTimeout(resume, PARK_RETRY_BUSY_MS); this.parkTimer.unref?.(); return }
      delete this.stalled.retryAt
      this.parked = false
      try { this.wake() }
      catch (retryError) { this.ctx.logger?.warn('Kode Agent queue could not resume: %s', retryError.stack ?? retryError.message) }
    }
    this.parkTimer = setTimeout(resume, delay)
    this.parkTimer.unref?.()
  }
  /** The retry budget is spent. Queued input stays queued and every later
   *  attempt is logged; the stall itself is recorded and reported once. */
  reportStalled() {
    const { attempts, since, error } = this.stalled
    const queued = [...this.inbox.nextStep, ...this.inbox.nextTurn].map(row => row.id)
    this.ctx.logger?.warn('Kode Agent queue stalled after %d attempts with %d inputs waiting: %s', attempts, queued.length, error)
    if (this.stalledReported) return
    this.stalledReported = true
    try {
      appendPluginRecord(this.session, 'plugin:kode/queue-stalled', { attempts, since, error, queued: queued.slice(0, 32) })
      void Promise.resolve(this.ctx.sessions?.flush?.(this.session)).catch(() => {})
      const hint = queued.length ? `${queued.length} 条排队输入已保留` : '待处理的工作已保留'
      this.events.emit('agent/error', { turn: this.turn, step: 1, error: new Error(`会话队列已停滞：连续 ${attempts} 次无法启动（${error}）。${hint}，修复原因或发送新消息后会继续处理。`) })
    } catch (recordError) { this.ctx.logger?.warn('Kode Agent could not report its stalled queue: %s', recordError.message) }
  }
  /** One more attempt for a parked queue. It never restores the retry budget,
   *  so a periodic caller cannot turn an exhausted stall into a retry loop. */
  resumeStalled() {
    if (this.disposed || !this.parked || this.maintenance || this.status !== 'idle' || !this.hasPendingWork()) return false
    this.parked = false
    try { this.wake(); return true }
    catch (error) { this.ctx.logger?.warn('Kode Agent could not resume its stalled queue: %s', error.stack ?? error.message); return false }
  }
  async drive(signal) {
    let binding = this.runtime.profiles?.binding(this.id)
    if (!binding && this.runtime.profiles) {
      const state = this.ctx.sessionProjections.stateOf(this.session, 'modelSelection')
      const selection = state?.next ?? state?.lastUsed ?? this.options
      const profile = this.runtime.profiles.list().find(profile => selection.provider === `kode-agent-${profile.id}`)
        ?? (!selection.provider?.startsWith('kode-agent-') && this.runtime.hasRuntime('dsh') ? this.runtime.profiles.list().find(profile => profile.type === 'dsh') : undefined)
      if (profile) { binding = await this.runtime.profiles.bind(this.id, profile.id); this.runtime.recordBinding(this, profile) }
    }
    while (!signal.aborted && !this.disposed && (this.inbox.nextTurn.length || this.inbox.nextStep.length || this.runtime.adapter.hasContinuation?.(this.id))) {
      // A driver may be attached before an owner imports its historical seed.
      // Allocate from the current log projection, not the constructor snapshot.
      this.turn = Math.max(this.turn, this.ctx.sessionProjections.stateOf(this.session, 'kodeTurnBoundary')?.lastTurn ?? 0)
      const turn = ++this.turn
      let step = 1, advancePending = false
      this.session.append('turn/start', { turn })
      let reason = { kind: 'completed' }, opened = false, openedAt
      let recovery = new ToolCallRecovery(), observedSeq = this.session.seq - 1
      const stop = this.ctx.on('session/event', (session, event) => { if (session === this.session) { recovery.observe(event); observedSeq = event.seq } })
      const pendingResults = () => {
        // The observer belongs to the driver scope and can be detached while
        // plugin teardown is still draining this turn. Reconcile from the open
        // step whenever an append bypassed the observer.
        if (opened && openedAt !== undefined && observedSeq !== this.session.seq - 1) {
          recovery = new ToolCallRecovery()
          for (const event of this.session.snapshotEvents(openedAt)) recovery.observe(event)
          observedSeq = this.session.seq - 1
        }
        return recovery.results()
      }
      try {
        const editQueued = this.inbox.nextTurn[0] && historyEditTarget(this.inbox.nextTurn[0]) !== undefined
        const nativeContinuation = !editQueued && (this.runtime.adapter.hasContinuation?.(this.id) ?? false)
        const messages = nativeContinuation ? [] : this.inbox.claim(turn)
        this.activeInputs = new Set(messages.map(message => message.id))
        if (!messages.length && !nativeContinuation) continue
        const state = this.ctx.sessionProjections.stateOf(this.session, 'modelSelection')
        const selection = state?.pending ?? state?.next ?? state?.lastUsed ?? this.options
        const fastState = this.ctx.sessionProjections.stateOf(this.session, 'kodeFast')
        const fast = fastPreference(fastState, selection), fastTier = fastServiceTier(fastState, selection)
        const modelConfig = modelConfigPreference(this.ctx.sessionProjections.stateOf(this.session, 'kodeModelConfig'), selection)
        if (!selection.provider?.startsWith('kode-agent-')) throw new Error('Select an installed Agent before sending a message')
        const human = messages.length === 1 ? humanInput(messages[0]) : undefined
        if (human?.startsWith('!')) {
          openedAt = this.session.append('step/start', { turn, step }).seq; opened = true
          for (const message of messages) this.session.append('user/message', message, historyEditSurface(this.session, message))
          await runHumanShell(this, human.slice(1), signal)
          continue
        }
        await this.ctx.get?.('kodeMessagingTools')?.ensure?.(this, { signal })
        const { schemas: tools, step: toolStep } = await captureNativeTools(this.ctx.tools, this)
        this.nativeToolStep = toolStep
        const headerTools = questionHeaderTools(tools,binding?.profile)
        const previous = this.session.requestHeader()
        const switched = modelSwitch(previous?.config, selection)
        this.session.append('request/header', { header: { config: selection, ...(headerTools.length ? { tools: headerTools } : {}) }, reason: previous ? 'resume' : 'initial' })
        openedAt = this.session.append('step/start', { turn, step }).seq; opened = true
        for (const message of messages) this.session.append('user/message', message, historyEditSurface(this.session, message))
        let stream = new AssistantStreamAccumulator(), assembler = new BlockAssembler(), chunkCount = 0, started = false
        let attemptId = `kode-native:${randomUUID()}`
        const prepareStep = () => {
          // A native operation may overlap commentary and another operation. The
          // released log format requires every advertised call to settle before
          // its canonical step closes. results() is a read-only pending view.
          if (!advancePending || pendingResults().length) return
          this.session.append('step/end', { turn, step }); step++; openedAt = this.session.append('step/start', { turn, step }).seq; advancePending = false
        }
        const commitSegment = (interrupted = false) => {
          if (!started) return
          const content = interrupted ? assembler.interruptedBlocks() : assembler.blocks()
          const settlement = content.length ? this.session.append('assistant/message', { turn, step, message: { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider: selection.provider, model: selection.model }, content }, ...(interrupted ? { interrupted: true } : {}), stream: [...stream.snapshot()] }, { surfaceOp: 'append' }) : undefined
          this.events.emit('agent/assistant-stream', { frame: { type: 'end', attemptId, revision: ++this.revision, index: chunkCount, outcome: settlement ? { kind: 'committed', eventType: 'assistant/message', seq: settlement.seq } : { kind: 'abandoned' } } })
          if (settlement) advancePending = true
          stream = new AssistantStreamAccumulator(); assembler = new BlockAssembler(); chunkCount = 0; started = false; attemptId = `kode-native:${randomUUID()}`
        }
        try {
          for await (const chunk of this.runtime.adapter.stream({ ...selection, ...(switched ? { modelSwitch: switched } : {}), ...(fast === undefined ? {} : { fast }), ...(fastTier ? { fastTier } : {}), ...(modelConfig ? { modelConfig } : {}), sessionId: this.id, messages, tools, signal, nativeContinuation, prepareStep, onNativeTurnReady: () => this.scheduleSteering(), onAssistantMessageBoundary: () => commitSegment() })) {
            if (chunk.type === 'finish' && !started) continue
            if (!started) { prepareStep(); this.events.emit('agent/assistant-stream', { frame: { type: 'start', attemptId, revision: ++this.revision, turn, step } }); started = true }
            const time = Date.now(), index = chunkCount++
            stream.push({ time, chunk })
            assembler.push(chunk)
            this.events.emit('agent/assistant-stream', { frame: { type: 'chunk', attemptId, revision: ++this.revision, index, time, chunk } })
          }
          commitSegment()
        } catch (error) {
          commitSegment(true)
          throw error
        }
      } catch (error) {
        reason = signal.aborted ? { kind: 'aborted', reason: signal.reason?.kind ? signal.reason : { kind: 'disposed' } } : error instanceof AcpTurnCancelledError ? { kind: 'interrupted' } : { kind: 'error', error: { code: 'NATIVE_AGENT', message: error.message } }
        if (reason.kind === 'error') this.events.emit('agent/error', { turn, step, error })
      } finally {
        this.nativeToolStep = undefined
        await this.steeringTask
        this.activeInputs.clear()
        stop()
        for (const event of pendingResults()) this.session.append('tool/result', event.data, { surfaceOp: 'append' })
        if (opened) this.session.append('step/end', { turn, step })
        this.session.append('turn/end', { turn, reason })
        this.progress++
        await this.ctx.sessions.flush(this.session)
      }
    }
  }
  async close() { this.disposed = true; clearTimeout(this.parkTimer); this.cancel({ kind: 'disposed' }, { keepInbox: true }); await this.whenIdle(); await this.runtime.adapter.closeSession(this.id); await this.scope.dispose() }
}
