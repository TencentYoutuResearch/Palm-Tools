import { sessionActivityProjection } from './session-activity.js'
import { symbols } from '@deepseek-ai/cordis'
import { contextUsageProjection } from './context-usage.js'
import { nativeSubagentsProjection } from './native-subagents.js'
import { sessionPanelProjection } from './session-panel-data.js'
import { fastProjection } from './model-fast.js'
import { modelConfigProjection } from './model-config.js'
import { botMainPromptProjection } from './bot-main-prompt.js'
import { historyEditProjection } from './history-edit.js'
/** Cordis-owned Agent factory. Storage and lifecycle are independent of dsh's LLM loop. */
import * as sessionApi from '@deepseek-ai/dsh-session'
import { legacySessionStore, validateSessionLog } from './session-store-compat.js'
import { NativeAgentDriver, boundaryProjection, inboxProjection } from './native-agent-driver.js'
import { installInitialAgentSelection } from './agent-initial-selection.js'
import { installQueueSteering } from './queue-steering.js'
import { extractForkSource, inheritedSeenInputs, readParentEvents } from './session-fork.js'
const forkParents = new WeakMap()
const { buildSessionHeader, checkSessionLog, interruptedTurnClosers } = sessionApi
const { ArraySessionData, SESSION_DATA_SERVICE_UNAVAILABLE, appendInheritedSeedMarker, buildForkCreation } = legacySessionStore ? {} : await import('@deepseek-ai/dsh-session-data')

const NativeSessionData = ArraySessionData && class NativeSessionData extends ArraySessionData {
  constructor(log, ctx, { handle, storedCount = 0 } = {}) {
    super(log, ctx.get?.('sessionData'))
    this.ctx = ctx
    this.handle = handle
    this.storedCount = storedCount
    this.queue = Promise.resolve()
  }
  serial(operation) {
    const run = this.queue.then(operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
  flush() {
    const handle = this.handle
    if (!handle) return Promise.resolve()
    return this.serial(async () => {
      const suffix = this.snapshotEvents(this.storedCount)
      if (suffix.length) await handle.append(suffix)
      this.storedCount += suffix.length
    })
  }
  close() {
    const handle = this.handle
    if (!handle) return Promise.resolve()
    return this.closing ??= this.serial(() => handle.close())
  }
  async fork(childId, options) {
    const { header, options: creation } = buildForkCreation(this, childId, options)
    const service = this.ctx.get?.('sessionData')
    if (!service) throw Object.assign(new Error(`session "${this.header.id}" data cannot reach service "sessionData"`), { code: SESSION_DATA_SERVICE_UNAVAILABLE })
    return service.create(header, creation)
  }
}
function legacySessionData(session, handle, storedCount) {
  // Alpha.3 persistence follows the store's live events after announcement.
  return {
    header: session.header,
    inheritedEventCount: session.inheritedEventCount,
    snapshotEvents: () => session.snapshotEvents(),
    async flush() {
      const suffix = session.snapshotEvents(storedCount)
      if (suffix.length) await handle.append(suffix)
    },
    close: () => handle.close(),
  }
}
const selectedConfigFrom = events =>
  events?.findLast(event => event.type === 'model/selection')?.data
  ?? events?.findLast(event => event.type === 'request/header')?.data?.header?.config
const hasNativeBinding = (ctx, id) => {
  const binding = ctx.kodeAgents.profiles?.binding?.(id)
  return Boolean(binding && binding.profile.type !== 'dsh')
}

// DSH resolves a preset from the read-only observation before opening a writer.
// Route legacy bound sessions to our empty preset before that composition runs.
export function installObservedNativePreset(ctx, controller) {
  const agents = controller.agents
  const original = agents?.presetForObservation
  if (typeof original !== 'function') return
  const wrapper = function (observation) {
    if (hasNativeBinding(ctx, observation.header.id)) return 'kode-native'
    return original.call(this, observation)
  }
  agents.presetForObservation = wrapper
  return () => { if (agents.presetForObservation === wrapper) agents.presetForObservation = original }
}

export const name = 'kode-native-agent-factory'
export const inject = ['agents', 'sessions', 'sessionProjections', 'sessionPersistence', 'kodeAgents', 'tools', 'agentPresets', 'agentLoop']
export class NativeAgentFactory {
  constructor(ctx) { this.ctx = ctx; this.live = new Set(); this.byId = new Map(); this.pending = new Set(); this.stopping = false; this.stop = new AbortController() }
  createAgent(owner, options) { return this.track(() => this.attach(owner, options, false)) }
  createFromData(owner, data, options) {
    if (this.stopping) return Promise.resolve(data?.close?.()).catch(() => {}).then(() => Promise.reject(new Error('Agent runtime is unplugged')))
    return this.track(() => this.attachData(owner, data, options))
  }
  resume(owner, options, storage) { return this.track(() => this.attach(owner, options, true, storage)) }
  track(start) { if (this.stopping) return Promise.reject(new Error('Agent runtime is unplugged')); const task = start(); this.pending.add(task); return task.finally(() => this.pending.delete(task)) }
  async importHistory(id,seed,cwd,selection) {
    const live=this.ctx.agents.get(id)
    if(live && (live.status!=='idle' || live.inbox.nextTurn.length || live.inbox.nextStep.length))throw new Error('会话正在运行，历史导入将在空闲后重试。')
    let handle,stored
    try {handle=await this.ctx.sessionPersistence.open(id,'read');stored=await handle.read()}
    catch(error){if(error.code!=='ENOENT' && !/not found/i.test(error.message))throw error}
    finally{await handle?.close()}
    if(stored?.events.some(event=>event.type==='turn/start'))return
    if(!stored){await this.ctx.agents.create({sessionId:id,agentOptions:selection,meta:{cwd,agentPreset:'kode-native'},seed});return}
    // Complete a previous empty import without changing any existing event.
    await this.byId.get(id)?.()
    handle=await this.ctx.sessionPersistence.open(id,'write')
    try{
      const latest=await handle.read()
      if(latest.events.some(event=>event.type==='turn/start'))return
      await handle.append(seed.map((event,index)=>({...event,seq:latest.events.length+index})))
      await handle.flush()
    }finally{await handle.close()}
  }
  /** Append turns the native CLI ran outside dsh (a Kode terminal) to an
   * existing conversation. It is unloaded first, so its next open reads them.
   * `build(events)` returns the events to add (without seq), or null. */
  async appendHistory(id,build) {
    const live = this.ctx.agents.get(id)
    const assertIdle = () => {
      if (live && (live.status !== 'idle' || live.inbox.nextTurn.length || live.inbox.nextStep.length)) throw new Error('会话正在运行，无法重新加载历史。')
    }
    assertIdle()
    // An unchanged history should leave an already attached Agent alone.
    if (live && !build(live.session.snapshotEvents())?.length) return 0
    assertIdle()
    await this.byId.get(id)?.()
    const handle=await this.ctx.sessionPersistence.open(id,'write')
    try{
      const latest=await handle.read()
      const added=build(latest.events)
      if(!added?.length)return 0
      await handle.append(added.map((event,index)=>({...event,seq:latest.events.length+index})))
      await handle.flush()
      return added.length
    }finally{await handle.close()}
  }
  async attach(owner, options, resume, storage = this.ctx.sessionPersistence) {
    const ctx = this.ctx, id = options.resumeSessionId ?? options.sessionId
    const ownerAbort = new AbortController()
    const signal = AbortSignal.any([this.stop.signal, ownerAbort.signal, ...(options.signal ? [options.signal] : [])])
    const releasePreload = owner.effect(() => () => ownerAbort.abort(new Error('Agent owner disposed')), `kode.native-session-open:${id}`)
    let handle, data, legacySession
    try {
      signal.throwIfAborted(); owner.fiber.assertActive()
      if (resume) {
        handle = await storage.open(id, 'write', { signal })
        signal.throwIfAborted(); owner.fiber.assertActive()
        const stored = await handle.read(0, undefined, { signal })
        signal.throwIfAborted(); owner.fiber.assertActive()
        const closers = interruptedTurnClosers(stored.events)
        if (closers.length) {
          const start = stored.events.findLast(event => event.type === 'turn/start')
          if (start) closers.push({ seq: stored.events.length + closers.length, time: Date.now(), type: 'plugin:kode/restart-interrupted', ignorable: true, data: { startSeq: start.seq, interruptedAt: stored.events.at(-1)?.time } })
        }
        // Only migrate the session being resumed. Its writer is already held
        // and the events are already in memory before the driver is announced.
        const preset = stored.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset ?? handle.header.agentPreset
        const migratePreset = preset !== 'kode-native' && hasNativeBinding(ctx, id)
        if (migratePreset) {
          closers.push({ seq: stored.events.length + closers.length, time: Date.now(), type: 'agent-preset/selected', data: { agentPreset: 'kode-native' } })
        }
        const header = structuredClone(handle.header), events = [...stored.events, ...closers]
        const log = legacySessionStore ? undefined : checkSessionLog(id, header, events, handle.inheritedEventCount, stored.eventState)
        if (legacySessionStore) legacySession = ctx.sessions.prepare(id, {
          meta: header, seed: events, inheritedEventCount: handle.inheritedEventCount, eventState: stored.eventState,
        })
        if (closers.length) await handle.append(closers)
        if (migratePreset) await handle.flush()
        data = legacySession ? legacySessionData(legacySession, handle, events.length)
          : new NativeSessionData(log, ctx, { handle, storedCount: log.events.length })
        handle = undefined
      } else if (legacySessionStore) {
        const { meta, seed, inheritedEventCount, parentSource } = options
        legacySession = ctx.sessions.prepare(id, { meta, seed, inheritedEventCount })
        const storedParentSource = parentSource ? { ...parentSource, events: legacySession.snapshotEvents() } : undefined
        handle = await storage.create(legacySession.header, { signal, inheritedEventCount: legacySession.inheritedEventCount, ...(storedParentSource && { parentSource: storedParentSource }) })
        data = legacySessionData(legacySession, handle, storedParentSource?.events.length ?? 0)
        handle = undefined
      } else {
        const sessionData = ctx.get?.('sessionData')
        if (sessionData) {
          data = await sessionData.create(id, options.meta, {
            ...(options.seed ? { seed: options.seed } : {}),
            ...(options.inheritedEventCount ? { inheritedEventCount: options.inheritedEventCount } : {}),
            ...(options.parentSource ? { parentSource: options.parentSource } : {}),
            signal,
          })
        } else {
          const header = buildSessionHeader(id, options.meta)
          const log = checkSessionLog(id, header, options.seed, options.inheritedEventCount, 'snapshot')
          if (options.parentSource) {
            appendInheritedSeedMarker(log)
            validateSessionLog(log.header, log.events, log.inheritedEventCount, 'shared-frozen', ctx.sessions.messageProjections)
          }
          const storedParentSource = options.parentSource ? { ...options.parentSource, events: log.events } : undefined
          handle = await storage.create(log.header, { signal, ...(log.inheritedEventCount ? { inheritedEventCount: log.inheritedEventCount } : {}), ...(storedParentSource ? { parentSource: storedParentSource } : {}) })
          const storedCount = storedParentSource ? (await handle.read()).events.length : 0
          data = new NativeSessionData(log, ctx, { handle, storedCount })
          handle = undefined
        }
      }
      signal.throwIfAborted(); owner.fiber.assertActive()
      await releasePreload()
      const owned = data; data = undefined
      return await this.attachData(owner, owned, { ...options, mode: resume ? 'restore' : 'create' }, legacySession)
    } catch (error) {
      await Promise.resolve().then(() => handle?.close?.()).catch(() => {})
      await Promise.resolve().then(() => data?.close?.()).catch(() => {})
      await Promise.resolve().then(() => releasePreload()).catch(() => {})
      throw error
    }
  }
  async attachData(owner, data, options = {}, legacySession) {
    const ctx = this.ctx, id = data.header.id, mode = options.mode ?? 'create', resume = mode === 'restore'
    let driver, detachSession, detachAgent, releaseOwner, published = false, closing, createdForkBinding = false
    let closed = false
    const setupDone = Promise.withResolvers(), ownerAbort = new AbortController()
    const signal = AbortSignal.any([this.stop.signal, ownerAbort.signal, ...(options.signal ? [options.signal] : [])])
    const dispose = () => closing ??= (async () => {
      closed = true
      ownerAbort.abort(new Error('Agent owner disposed'))
      await setupDone.promise
      try { await driver?.close() } finally {
        try { await data?.close() } finally { detachAgent?.(); detachSession?.(); this.live.delete(dispose); if (this.byId.get(id) === dispose) this.byId.delete(id) }
      }
    })()
    // Establish owner cancellation before any storage await.
    releaseOwner = owner.effect(() => dispose, `kode.native-session:${id}`)
    const check = () => { signal.throwIfAborted(); owner.fiber.assertActive(); if (closed || this.stopping) throw new Error('Agent owner was disposed during setup') }
    try {
      check()
      const selected = selectedConfigFrom(data.snapshotEvents())
      if (selected?.provider?.startsWith('kode-agent-')) {
        const { reasoningEffort: _fallbackEffort, ...fallback } = options.agentOptions ?? {}
        options = { ...options, agentOptions: { ...fallback, ...selected } }
      }
      const session = legacySession ?? ctx.sessions.prepare(data, { mode })
      // Persist any constructor or seed suffix before store entry.
      await data.flush()
      check()
      driver = new NativeAgentDriver(ctx, id, options.agentOptions ?? {}, session, ctx.kodeAgents)
      const parentSource = options.parentSource ?? forkParents.get(data)
        ?? (data.header.parentSession ? { sessionId: data.header.parentSession, endSeq: data.inheritedEventCount } : undefined)
      if (!resume && parentSource && ctx.kodeAgents.profiles?.bindFork && !ctx.kodeAgents.profiles.binding?.(id)) {
        const parentId = parentSource.sessionId
        const parentBinding = ctx.kodeAgents.profiles.binding?.(parentId)
        const profileId = options.agentOptions?.provider?.startsWith('kode-agent-')
          ? options.agentOptions.provider.slice('kode-agent-'.length)
          : undefined
        const profile = parentBinding?.profile ?? (profileId ? ctx.kodeAgents.profiles.get?.(profileId) : undefined)
        if (profile) {
          const inheritedCount = options.inheritedEventCount ?? data.inheritedEventCount ?? parentSource.endSeq ?? 0
          const inheritedEvents = session.snapshotEvents().slice(0, inheritedCount)
          const parentEvents = await readParentEvents(ctx, parentId, signal); check()
          const forkSource = extractForkSource({ parentId, parentBinding, inheritedEvents, parentEvents })
          await ctx.kodeAgents.profiles.bindFork(id, profile, {
            seenInputs: inheritedSeenInputs(inheritedEvents),
            forkSource,
          })
          createdForkBinding = true
          check()
        }
      }
      detachSession = driver.ctx.sessions.enter(session)
      driver.ctx.sessions.announce(session); check()
      const commit = await options.setup?.(driver.ctx, driver); check(); commit?.commit()
      detachAgent = ctx.agents.enter(driver, options.parentAgent)
      await ctx.agents.announce(driver, resume ? 'resume' : 'startup', signal); check()
      published = true; this.live.add(dispose); this.byId.set(id, dispose); ctx.kodeAgents.mountCommands?.(driver); driver.start()
      setupDone.resolve()
      return { agent: driver, dispose: async () => { try { await dispose() } finally { await releaseOwner() } } }
    } catch (error) {
      setupDone.resolve()
      if (createdForkBinding && !published) await ctx.kodeAgents.profiles?.clearUnusedBinding?.(id, { empty: true }).catch(() => {})
      try { await dispose() } finally { await releaseOwner() }
      throw error
    }
    finally { if (!published) this.live.delete(dispose) }
  }
  /** Stop one session's native CLI process (app-server/ACP) without unloading
   * the runtime. A later turn resumes the same native thread again. */
  async release(id) { await this.byId.get(id)?.() }
  async close() { this.stopping = true; this.stop.abort(new Error('Agent runtime unplugged')); await Promise.allSettled([...this.pending]); await Promise.all([...this.live].map(dispose => dispose())) }
}
/** Track fork parentSource on SessionData created by DSH so createFromData knows native ownership. */
function installForkParentTracking(sessionData) {
  const service = sessionData?.[symbols.original] ?? sessionData
  if (!service || typeof service.create !== 'function') return
  const originalCreate = service.create
  const wrappedCreate = async function(headerOrId, metaOrOptions, options) {
    const parentSource = typeof headerOrId === 'string' ? options?.parentSource : metaOrOptions?.parentSource
    const data = await originalCreate.call(this, headerOrId, metaOrOptions, options)
    if (parentSource && data && typeof data === 'object') forkParents.set(data, parentSource)
    return data
  }
  service.create = wrappedCreate
  return () => { if (service.create === wrappedCreate) service.create = originalCreate }
}

/** Route only explicit Kode selections; other plugins retain the official factory. */
export function installNativeFactoryRouting(ctx, native) {
  const upstream = ctx.agents.requireFactory().target
  // Keep a fail-closed sentinel through Kode plugin reloads. The official
  // factory remains usable for its own models while native ownership cannot
  // fall through to a loop that would inject a system head into native history.
  const routingKey = Symbol.for('kode.native-factory.upstream')
  const previous = upstream[routingKey]
  const create = previous?.wrappedCreate === upstream.createAgent ? previous.create : upstream.createAgent
  const createFromData = previous && previous.wrappedCreateFromData === upstream.createFromData ? previous.createFromData : upstream.createFromData
  const resume = previous?.wrappedResume === upstream.resume ? previous.resume : upstream.resume
  const resumeWith = previous && previous.wrappedResumeWith === upstream.resumeWith ? previous.resumeWith : upstream.resumeWith
  const routing = upstream[routingKey] = { create, createFromData, resume, resumeWith }
  const persistence = ctx.sessionPersistence
  const promoting = new Set()
  // Promoting swaps the blank official executor for NativeAgentDriver on the
  // same sessionId. Suppress the transient api-session/removed relay only while
  // a promotion is in flight so normal streaming/event dispatch has zero overhead
  // and clients neither mark the Session removed ("会话不可用") nor drop its
  // projection store (which would orphan live inbox/queue updates).
  const eventsService = ctx.events?.[symbols.original] ?? ctx.events
  let originalEmit, wrappedEmit
  const restoreEventsEmit = () => {
    if (wrappedEmit && eventsService?.emit === wrappedEmit) eventsService.emit = originalEmit
    originalEmit = undefined
    wrappedEmit = undefined
  }
  const retainEmitGuard = () => {
    if (wrappedEmit || !eventsService || typeof eventsService.emit !== 'function') return
    originalEmit = eventsService.emit
    const baseEmit = originalEmit
    wrappedEmit = function() {
      const hasTarget = typeof arguments[0] !== 'string'
      const name = hasTarget ? arguments[1] : arguments[0]
      const sessionId = hasTarget ? arguments[2] : arguments[1]
      if (name === 'api-session/removed' && promoting.has(sessionId)) return
      return baseEmit.apply(this, arguments)
    }
    eventsService.emit = wrappedEmit
  }
  const nativeIds = new Set(Object.keys(ctx.kodeAgents.profiles?.bindings ?? {}))
  const nativeUnavailable = () => new Error('Kode 原生 Agent 执行器正在重载，请稍后重试；为保护历史，不会改用普通 dsh 执行器。')
  const officialHandles = new Map()
  ctx.on('agent/disposed', ({agent}) => { if (officialHandles.get(agent.id)?.handle.agent === agent) officialHandles.delete(agent.id) })
  native.promote = async (agent, selection) => {
    const record = officialHandles.get(agent.id)
    if (!record || record.handle.agent !== agent) throw new Error('请新建会话后选择 Kode Agent。')
    const boundary = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
    if (agent.status !== 'idle' || boundary?.lastTurn > 0 || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw new Error('已有运行历史的会话不能更换执行器，请新建会话。')
    await ctx.sessions.flush(agent.session).catch(() => {})
    if (promoting.size === 0) retainEmitGuard()
    promoting.add(agent.id)
    let resumed = false
    try {
      await record.handle.dispose()
      const opened = await native.resume(record.owner, { resumeSessionId: agent.id, agentOptions: selection, setup: async (_scope, driver) => { driver.session.append('agent-preset/selected', {agentPreset:'kode-native'}) } })
      resumed = true
      return opened.agent
    } finally {
      promoting.delete(agent.id)
      if (promoting.size === 0) restoreEventsEmit()
      if (!resumed && !ctx.sessions.get(agent.id)) ctx.emit('api-session/removed', agent.id)
    }
  }
  const remember = (owner, handle) => { officialHandles.set(handle.agent.id, {owner,handle}); return handle }
  const forkOwns = (options, checkBinding = true) => {
    if (!options.parentSource) return undefined
    if (checkBinding && ctx.kodeAgents.profiles?.binding?.(options.parentSource.sessionId)) return true
    if (nativeIds.has(options.parentSource.sessionId)) return true
    const seeded = selectedConfigFrom(options.seed)
    if (seeded?.provider) return seeded.provider.startsWith('kode-agent-')
    if (options.meta?.agentPreset) return options.meta.agentPreset === 'kode-native'
    return undefined
  }
  const ownsData = (data, options = {}, checkBinding = true) => {
    const id = data.header.id
    if (checkBinding && ctx.kodeAgents.profiles?.binding?.(id)) return true
    const parentSource = options.parentSource ?? forkParents.get(data)
      ?? (data.header.parentSession ? { sessionId: data.header.parentSession, endSeq: data.inheritedEventCount } : undefined)
    if (parentSource) {
      if (checkBinding && ctx.kodeAgents.profiles?.binding?.(parentSource.sessionId)) return true
      if (nativeIds.has(parentSource.sessionId)) return true
    }
    const seeded = selectedConfigFrom(data.snapshotEvents())
    if (seeded?.provider) return seeded.provider.startsWith('kode-agent-')
    if (data.header.agentPreset) return data.header.agentPreset === 'kode-native'
    if (options.agentOptions?.provider) return options.agentOptions.provider.startsWith('kode-agent-')
    return false
  }
  const ownsCreate = (options, checkBinding = true) => {
    if (checkBinding && ctx.kodeAgents.profiles?.binding?.(options.sessionId)) return true
    return forkOwns(options, checkBinding)
      ?? (options.meta?.agentPreset === 'kode-native' || Boolean(options.agentOptions?.provider?.startsWith('kode-agent-')))
  }
  const ownsResume = async (options, storage = persistence, checkBinding = true) => {
    const id = options.resumeSessionId
    if (checkBinding && ctx.kodeAgents.profiles?.binding?.(id)) return true
    let handle
    try {
      handle = await storage.open(id, 'read', { signal: options.signal })
      const stored = await handle.read()
      const selected = selectedConfigFrom(stored.events)
      // Cold resume callers may carry global defaults. Durable ownership wins
      // before those defaults, including when the profile binding is unavailable.
      if (selected?.provider) return selected.provider.startsWith('kode-agent-')
      const preset = stored.events.findLast(event => event.type === 'agent-preset/selected')?.data?.agentPreset
        ?? (stored.header ?? handle.header)?.agentPreset
      return preset === 'kode-native' || options.meta?.agentPreset === 'kode-native'
        || Boolean(options.agentOptions?.provider?.startsWith('kode-agent-'))
    } finally { await handle?.close() }
  }
  const createRouter = async function(owner, options) {
    if (ownsCreate(options)) { nativeIds.add(options.sessionId); return native.createAgent(owner, options) }
    return remember(owner, await create.call(this, owner, options))
  }
  const createFromDataRouter = async function(owner, data, options) {
    if (ownsData(data, options)) {
      nativeIds.add(data.header.id)
      return native.createFromData(owner, data, options)
    }
    return remember(owner, await createFromData.call(this, owner, data, options))
  }
  const resumeRouter = async function(owner, options) {
    if (await ownsResume(options)) { nativeIds.add(options.resumeSessionId); return native.resume(owner, options) }
    // Earlier Kode releases tagged third-party sessions with the empty Kode
    // preset. Repair only failed, never-executed sessions; preserve real history.
    if (ctx.agentPresets.resolve && options.agentOptions?.provider) {
      let handle, stored
      try { handle = await ctx.sessionPersistence.open(options.resumeSessionId, 'read'); stored = await handle.read() }
      finally { await handle?.close() }
      const preset = stored.events.findLast(event => event.type === 'agent-preset/selected')?.data?.agentPreset ?? (stored.header ?? handle.header)?.agentPreset
      if (preset === 'kode-native' && !stored.events.some(event => event.type === 'request/header')) {
        const official = await ctx.agentPresets.resolve()
        const setup = options.setup
        options = { ...options, setup: async (agentCtx, agent) => {
          const transaction = await setup?.(agentCtx, agent)
          await ctx.agentPresets.mount(agentCtx, official.id)
          agent.session.append('agent-preset/selected', { agentPreset: official.id })
          return transaction
        } }
      }
    }
    return remember(owner, await resume.call(this, owner, options))
  }
  upstream.createAgent = routing.wrappedCreate = createRouter; upstream.resume = routing.wrappedResume = resumeRouter
  if (createFromData) upstream.createFromData = routing.wrappedCreateFromData = createFromDataRouter
  // Configured restores bypass resume() and may pass (owner, options) in 0.2.3-alpha.4 or (owner, storage, options) in older hosts.
  const resumeWithRouter = async function(owner, second, third) {
    const legacy = third !== undefined
    const storage = legacy ? second : persistence
    const options = legacy ? third : second
    if (await ownsResume(options, storage)) {
      nativeIds.add(options.resumeSessionId)
      return native.resume(owner, options, storage)
    }
    return resumeWith.length >= 3 ? resumeWith.call(this, owner, storage, options) : resumeWith.call(this, owner, options)
  }
  if (resumeWith) upstream.resumeWith = routing.wrappedResumeWith = resumeWithRouter
  return () => {
    restoreEventsEmit?.()
    if (upstream.createAgent === createRouter) upstream.createAgent = routing.wrappedCreate = function(owner, options) {
      if (nativeIds.has(options.sessionId) || ownsCreate(options, false)) throw nativeUnavailable()
      return create.call(this, owner, options)
    }
    if (createFromData && upstream.createFromData === createFromDataRouter) upstream.createFromData = routing.wrappedCreateFromData = async function(owner, data, options) {
      if (nativeIds.has(data.header.id) || ownsData(data, options, false)) {
        await data?.close?.().catch(() => {})
        throw nativeUnavailable()
      }
      return createFromData.call(this, owner, data, options)
    }
    if (upstream.resume === resumeRouter) upstream.resume = routing.wrappedResume = async function(owner, options) {
      const id = options.resumeSessionId
      if (nativeIds.has(id) || await ownsResume(options, persistence, false)) throw nativeUnavailable()
      return resume.call(this, owner, options)
    }
    if (resumeWith && upstream.resumeWith === resumeWithRouter) upstream.resumeWith = routing.wrappedResumeWith = async function(owner, second, third) {
      const legacy = third !== undefined
      const storage = legacy ? second : persistence
      const options = legacy ? third : second
      if (nativeIds.has(options.resumeSessionId) || await ownsResume(options, storage, false)) throw nativeUnavailable()
      return resumeWith.length >= 3 ? resumeWith.call(this, owner, storage, options) : resumeWith.call(this, owner, options)
    }
  }
}
export async function apply(ctx) {
  const factory = new NativeAgentFactory(ctx)
  const readiness = Promise.withResolvers()
  factory.ready = readiness.promise
  // Install routing before preset registration or cold-log migration can yield.
  // A native admission waits on readiness without constructing an ordinary Agent.
  const delegate = {
    createAgent: async (...args) => { await factory.ready; return factory.createAgent(...args) },
    createFromData: async (owner, data, options) => {
      try { await factory.ready } catch (error) { await data?.close?.().catch(() => {}); throw error }
      return factory.createFromData(owner, data, options)
    },
    resume: async (...args) => { await factory.ready; return factory.resume(...args) },
  }
  // Cordis publishes a Service before its async initializer registers the factory.
  const loop = ctx.agentLoop[symbols.original] ?? ctx.agentLoop
  await loop.ctx?.fiber.await?.()
  ctx.effect(() => installNativeFactoryRouting(ctx, delegate), 'kode.native-routing')
  if (!legacySessionStore) ctx.inject(['sessionData'], scope => scope.effect(() => installForkParentTracking(scope.sessionData), 'kode.native-fork-parents'))
  ctx.effect(() => () => readiness.reject(new Error('Native executor initialization disposed')), 'kode.native-readiness')
  // Keep disposal rejection observed even if no caller has awaited readiness.
  void factory.ready.catch(() => {})
  const unregisterPreset = await ctx.agentPresets.register({ id: 'kode-native', name: '外部 Agent', description: '由所选 Agent 负责模型、指令和工具执行。', plugins: [] })
  ctx.effect(() => unregisterPreset, 'kode.native-preset')
  ctx.inject(['sessionController'], async scope => {
    const controller = scope.sessionController
    // The async controller initializes its Agent and command helpers after service publication.
    if (!controller.agents || !controller.commands) await controller.ctx?.fiber.await?.()
    scope.effect(() => installQueueSteering(scope, controller), 'kode.queue-steering')
    scope.effect(() => installInitialAgentSelection(ctx.kodeAgents, controller), 'kode.initial-agent-selection')
    scope.effect(() => installObservedNativePreset(scope, controller), 'kode.native-observed-preset')
  })
  ctx.on('kode/runtime-removed', async type => {
    const ids = [...factory.byId.keys()].filter(id => ctx.kodeAgents.profiles.binding(id)?.profile.type === type)
    await Promise.all(ids.map(id => factory.byId.get(id)?.()))
  })
  factory.promote = (...args) => delegate.promote(...args)
  ctx.provide('kodeNativeFactory', factory)
  ctx.effect(function* () {
    yield ctx.sessionProjections.register(boundaryProjection)
    yield ctx.sessionProjections.register(inboxProjection)
    yield ctx.sessionProjections.register(historyEditProjection)
    yield ctx.sessionProjections.register(contextUsageProjection)
    yield ctx.sessionProjections.register(fastProjection)
    yield ctx.sessionProjections.register(modelConfigProjection)
    yield ctx.sessionProjections.register(botMainPromptProjection)
    yield ctx.sessionProjections.register(nativeSubagentsProjection)
    yield ctx.sessionProjections.register(sessionActivityProjection)
    yield ctx.sessionProjections.register(sessionPanelProjection)
    yield () => factory.close()
    readiness.resolve()
  }, 'kode.native-factory')
}
