/** Host-owned executable profiles. Type selects a protocol; ID selects a configuration. */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { applySessionIsolation, supportsSessionIsolation } from './agent-session-isolation.js'
import { normalizeModelConfig } from './model-config.js'

export const AGENT_TYPES = Object.freeze({
  dsh: { name: 'DeepSeek Harness', executable: null },
  codex: { name: 'Codex', executable: 'codex' },
  claude: { name: 'Claude Code', executable: 'claude' },
  codebuddy: { name: 'CodeBuddy', executable: 'codebuddy' },
  cursor: { name: 'Cursor', executable: 'grok' },
  antigravity: { name: 'Antigravity', executable: 'agy' },
  gemini: { name: 'Gemini CLI', executable: 'gemini' },
  opencode: { name: 'OpenCode', executable: 'opencode' },
  kimi: { name: 'Kimi Code', executable: 'kimi' },
  custom: { name: '自定义', executable: '' },
})
export const HOST_ONLY_ENV = new Set(['KODE_BRIDGE_TOKEN', 'KODE_MESSAGING_ADMIN_TOKEN_FILE', 'KODE_MESSAGING_TOKEN_FILE', 'KODE_SESSION_ID', 'KODE_HOOK_SOCK'])
export const profileRoute = id => `kode-agent-${id}`
export const DEFAULT_ACP_STARTUP_TIMEOUT_MS = 60_000
const text = (value, label, max = 4096) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`invalid ${label}`)
  return value
}
export function normalizeProfile(input) {
  if (!input || !Object.hasOwn(AGENT_TYPES, input.type)) throw new Error('select an Agent type')
  const id = input.id ?? randomUUID()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id)) throw new Error('invalid Agent profile ID')
  const profile = { id, name: text(input.name, 'Agent name', 160), type: input.type, origin: 'custom' }
  if (input.type === 'custom') {
    profile.protocol = input.protocol ?? 'acp'
    if (!['acp', 'codex'].includes(profile.protocol)) throw new Error('custom Agent protocol must be acp or codex')
  }
  if (input.type !== 'dsh') {
    profile.executable = text(input.executable ?? AGENT_TYPES[input.type].executable, 'executable')
    if (input.startupTimeoutMs !== undefined) {
      const timeout = input.startupTimeoutMs
      if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) throw new Error('invalid startupTimeoutMs')
      profile.startupTimeoutMs = timeout
    }
    profile.args = input.args ?? []
    if (!Array.isArray(profile.args) || profile.args.some(v => typeof v !== 'string' || v.includes('\0'))) throw new Error('arguments must be an array of strings')
    const env = input.env ?? {}
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('environment must be an object')
    profile.env = Object.fromEntries(Object.entries(env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) throw new Error('invalid environment entry')
      if (HOST_ONLY_ENV.has(key)) throw new Error(`${key} is owned by the Host; use the session-scoped dynamic tools`)
      return [key, value]
    }))
  }
  if (input.defaultModel !== undefined) profile.defaultModel = text(input.defaultModel, 'default model', 256)
  return structuredClone(profile)
}
export function profileRevision(profile) {
  return createHash('sha256').update(JSON.stringify({ ...profile, env: Object.entries(profile.env ?? {}).sort() })).digest('hex')
}
export async function writePrivateJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 })
  await rename(temporary, path)
}

export function normalizeModelDefaults(input) {
  if (input === undefined) return {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid default model configuration')
  return Object.fromEntries(Object.entries(input).map(([id, value]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid default model configuration')
    const selection = { model: text(value.model, 'default model', 256) }
    if (value.reasoningEffort !== undefined) selection.reasoningEffort = text(value.reasoningEffort, 'default reasoning effort', 128)
    if (value.fast !== undefined) {
      if (typeof value.fast !== 'boolean') throw new Error('Fast 必须是布尔值。')
      selection.fast = value.fast
    }
    if (value.modelConfig !== undefined) selection.modelConfig = normalizeModelConfig(value.modelConfig)
    return [id, selection]
  }))
}
export function normalizeSessionIsolation(input) {
  if (input === undefined) return {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid session isolation configuration')
  const normalized = {}
  for (const [id, value] of Object.entries(input)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id) || typeof value !== 'boolean') throw new Error('invalid session isolation configuration')
    if (value) normalized[id] = true
  }
  return normalized
}
export class AgentProfiles {
  constructor(path) { this.path = path; this.defaultProfileId = null; this.modelDefaults = {}; this.sessionIsolation = {}; this.profiles = []; this.bindings = Object.create(null); this.chain = Promise.resolve() }
  async open(initial = []) {
    let fresh = false
    try {
      const stored = JSON.parse(await readFile(this.path, 'utf8'))
      if (stored.version !== 1 || !Array.isArray(stored.profiles) || !stored.bindings || typeof stored.bindings !== 'object' || Array.isArray(stored.bindings)) throw new Error('unsupported Agent profile file')
      this.profiles = stored.profiles.map(p => ({ ...normalizeProfile(p), ...(p.origin === 'builtin' && p.id === `builtin-${p.type}` && p.type !== 'custom' ? { origin: 'builtin' } : {}) }))
      this.defaultProfileId = stored.defaultProfileId ?? null
      this.modelDefaults = normalizeModelDefaults(stored.modelDefaults)
      this.sessionIsolation = normalizeSessionIsolation(stored.sessionIsolation)
      this.bindings = Object.assign(Object.create(null), stored.bindings)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      this.profiles = initial.map(normalizeProfile)
      fresh = true
    }
    const ids = new Set()
    for (const p of this.profiles) { if (ids.has(p.id)) throw new Error(`duplicate Agent profile ID: ${p.id}`); ids.add(p.id) }
    if (fresh) await writePrivateJson(this.path, { version: 1, profiles: this.profiles, bindings: this.bindings, modelDefaults: this.modelDefaults, sessionIsolation: this.sessionIsolation })
    return this
  }
  list() { return structuredClone(this.profiles) }
  get(id) { const p = this.profiles.find(p => p.id === id); if (!p) throw new Error('unknown Agent profile'); return structuredClone(p) }
  binding(sessionId) { return this.bindings[sessionId] ? structuredClone(this.bindings[sessionId]) : undefined }
  update(operation) {
    const task = this.chain.then(async () => {
      const state = { version: 1, defaultProfileId: this.defaultProfileId, modelDefaults: structuredClone(this.modelDefaults), sessionIsolation: structuredClone(this.sessionIsolation), profiles: this.list(), bindings: structuredClone(this.bindings) }
      const result = operation(state)
      await writePrivateJson(this.path, state)
      this.defaultProfileId = state.defaultProfileId ?? null
      this.modelDefaults = structuredClone(state.modelDefaults ?? {})
      this.sessionIsolation = normalizeSessionIsolation(state.sessionIsolation)
      this.profiles = state.profiles; this.bindings = Object.assign(Object.create(null), state.bindings)
      return structuredClone(result)
    })
    this.chain = task.catch(() => {})
    return task
  }
  updateBinding(operation) { return this.update(operation, { bindingOnly: true }) }
  setDefaultProfile(id) {
    if (id !== null) this.get(id)
    return this.update(state => { state.defaultProfileId = id; return { defaultProfileId: id } })
  }
  setDefaultModel(id, selection) {
    this.get(id)
    const normalized = selection === null ? null : normalizeModelDefaults({ [id]: selection })[id]
    return this.update(state => {
      state.modelDefaults ??= {}
      if (normalized) state.modelDefaults[id] = normalized
      else delete state.modelDefaults[id]
      return { profileId: id, defaultModelSelection: normalized }
    })
  }
  defaultModelFor(id) { const selection = this.modelDefaults[id]; return selection ? structuredClone(selection) : undefined }
  setSessionIsolation(id, isolated) {
    const profile = this.get(id)
    if (!supportsSessionIsolation(profile)) throw new Error('此 Agent 不支持独立会话存储。')
    if (typeof isolated !== 'boolean') throw new Error('独立会话存储开关必须是布尔值。')
    return this.update(state => {
      state.sessionIsolation ??= {}
      if (isolated) state.sessionIsolation[id] = true
      else delete state.sessionIsolation[id]
      return { profileId: id, isolated }
    })
  }
  sessionIsolationFor(id) { return Boolean(this.sessionIsolation[id]) }
  save(input) {
    const p = normalizeProfile(input)
    return this.update(state => {
      if (p.id.startsWith('builtin-') || state.profiles.find(v => v.id === p.id)?.origin === 'builtin') throw new Error('内置 Agent 不能修改，请添加自定义配置。')
      const index = state.profiles.findIndex(v => v.id === p.id)
      if (index < 0) state.profiles.push(p); else state.profiles[index] = p
      return p
    })
  }
  remove(id) { return this.update(state => {
    const profile = state.profiles.find(p => p.id === id)
    if (!profile) throw new Error('此自定义 Agent 配置不存在或已删除。')
    if (profile.origin === 'builtin') throw new Error('内置 Agent 不能删除。')
    state.profiles = state.profiles.filter(p => p.id !== id)
    if (state.defaultProfileId === id) state.defaultProfileId = null
    delete state.modelDefaults?.[id]
    delete state.sessionIsolation?.[id]
    return { removed: id }
  }) }
  ensureBuiltins(profiles) { return this.update(state => {
    const builtin = profiles.map(p => ({ ...normalizeProfile(p), origin: 'builtin' }))
    if (builtin.some(p => p.id !== `builtin-${p.type}` || p.type === 'custom')) throw new Error('invalid built-in Agent identity')
    state.profiles = [...builtin, ...state.profiles.filter(p => p.origin !== 'builtin' && !builtin.some(b => b.id === p.id))]
  }) }
  bind(sessionId, profileId, selectedProfile) {
    return this.updateBinding(state => {
      const existing = Object.hasOwn(state.bindings, sessionId) ? state.bindings[sessionId] : undefined
      if (existing) {
        if (existing.profile.id !== profileId) throw new Error('start a new conversation to change its Agent configuration')
        return existing
      }
      const profile = selectedProfile?.id === profileId ? selectedProfile : state.profiles.find(p => p.id === profileId)
      if (!profile) throw new Error('unknown Agent profile')
      const isolated = Boolean(state.sessionIsolation?.[profile.id] ?? this.sessionIsolation[profile.id])
      const boundProfile = applySessionIsolation(profile, isolated, { aggregateMemoryMcp: true })
      const binding = { profile: boundProfile, revision: profileRevision(boundProfile), seenInputs: [] }
      Object.defineProperty(state.bindings, sessionId, { value: binding, enumerable: true, configurable: true, writable: true })
      return binding
    })
  }
  switchConversationProfile(sessionId, profileId, previousProfileId, selectedProfile) {
    return this.updateBinding(state => {
      const previous = Object.hasOwn(state.bindings, sessionId) ? state.bindings[sessionId] : undefined
      if (previous && previous.profile.id !== previousProfileId) throw new Error('会话 Agent 已变更，请重新保存。')
      const profile = selectedProfile?.id === profileId ? selectedProfile : state.profiles.find(row => row.id === profileId)
      if (!profile) throw new Error('unknown Agent profile')
      const isolated = Boolean(state.sessionIsolation?.[profile.id] ?? this.sessionIsolation[profile.id])
      const boundProfile = applySessionIsolation(profile, isolated, { aggregateMemoryMcp: true })
      const supersededThreads = [...new Set([...(previous?.supersededThreads ?? []), previous?.threadId].filter(Boolean))]
      const binding = { profile: boundProfile, revision: profileRevision(boundProfile), seenInputs: previous?.seenInputs ?? [], agentSwitchBootstrap: true, supersededThreads }
      Object.defineProperty(state.bindings, sessionId, { value: binding, enumerable: true, configurable: true, writable: true })
      return binding
    })
  }
  resetContext(sessionId, boundaryId) {
    return this.updateBinding(state => {
      const previous = state.bindings[sessionId]
      if (!previous || previous.clearBoundary === boundaryId) return previous ?? null
      const supersededThreads = [...new Set([...(previous.supersededThreads ?? []), previous.threadId].filter(Boolean))]
      return state.bindings[sessionId] = { profile: previous.profile, revision: previous.revision, ...(previous.backendKey ? { backendKey: previous.backendKey } : {}), seenInputs: [], supersededThreads, clearBoundary: boundaryId }
    })
  }
  patchBinding(sessionId, patch) {
    return this.updateBinding(state => {
      if (!Object.hasOwn(state.bindings, sessionId)) throw new Error('unknown Agent session binding')
      return Object.assign(state.bindings[sessionId], patch)
    })
  }
  bindNative(sessionId, profileId, threadId) {
    return this.updateBinding(state => {
      const existing = Object.hasOwn(state.bindings, sessionId) ? state.bindings[sessionId] : undefined
      if (existing) {
        if (existing.profile.id !== profileId || (existing.threadId && existing.threadId !== threadId)) throw new Error('native conversation identity changed')
        if (existing.threadId === threadId) return existing
        if (existing.seenInputs?.length) throw new Error('native conversation already received input')
      }
      const prior = Object.values(state.bindings).find(row => row.threadId === threadId && row.profile.id === profileId)
      const profile = prior?.profile ?? existing?.profile ?? state.profiles.find(row => row.id === profileId)
      if (!profile) throw new Error('unknown Agent profile')
      const backendKey = prior?.backendKey ?? existing?.backendKey
      const binding = { profile: structuredClone(profile), revision: profileRevision(profile), ...(backendKey ? { backendKey } : {}), threadId, seenInputs: [] }
      Object.defineProperty(state.bindings, sessionId, { value: binding, enumerable: true, configurable: true, writable: true })
      return binding
    })
  }
  bindFork(sessionId, profile, { seenInputs = [], forkSource = null } = {}) {
    if (!profile) throw new Error('unknown Agent profile')
    const snapshot = structuredClone(profile)
    const inputs = [...new Set(seenInputs.filter(id => typeof id === 'string' && id))]
    return this.updateBinding(state => {
      const existing = Object.hasOwn(state.bindings, sessionId) ? state.bindings[sessionId] : undefined
      if (existing) {
        if (existing.profile.id !== snapshot.id) throw new Error('start a new conversation to change its Agent configuration')
        return existing
      }
      const binding = {
        profile: snapshot,
        revision: profileRevision(snapshot),
        seenInputs: inputs,
        forkPending: true,
        ...(forkSource ? { forkSource: structuredClone(forkSource) } : {}),
      }
      Object.defineProperty(state.bindings, sessionId, { value: binding, enumerable: true, configurable: true, writable: true })
      return binding
    })
  }
  /** `empty`: the caller verified the dsh conversation shows nothing yet. A
   *  native thread opened for it (a send whose turn never reached the dsh log)
   *  is then dropped with the binding instead of locking the draft to that Agent. */
  clearUnusedBinding(sessionId, { empty = false } = {}) {
    return this.updateBinding(state => {
      const binding = Object.hasOwn(state.bindings, sessionId) ? state.bindings[sessionId] : undefined
      if (binding && !empty && (binding.threadId || binding.seenInputs.length)) throw new Error('start a new conversation to change its Agent configuration')
      delete state.bindings[sessionId]
      return { cleared: sessionId }
    })
  }
}
