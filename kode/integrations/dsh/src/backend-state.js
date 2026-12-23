/** Shared Kode backend documents. Browser storage and frontend lifetimes own no configuration. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { AgentProfiles, normalizeModelDefaults, normalizeSessionIsolation } from './agent-profiles.js'

export function isDocumentUnsupportedError(error) {
  const message = String(error?.message ?? '')
  return error?.status === 404 || /unknown workbench document/i.test(message)
}

export function isDocumentConflictError(error) {
  const message = String(error?.message ?? '')
  return error?.status === 409 || /configuration changed|\(409\)/i.test(message)
}

export class BackendDocument {
  constructor(client, key, { fallbackFile = null, migrateFallback = false } = {}) {
    this.client = client
    this.key = key
    this.revision = 0
    this.fallbackFile = fallbackFile
    this.migrateFallback = Boolean(fallbackFile && migrateFallback)
    this.usingFallback = false
  }
  async readFallback() {
    if (!this.fallbackFile) return null
    try { return JSON.parse(await readFile(this.fallbackFile, 'utf8')) }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error }
  }
  async writeFallback(value) {
    if (!this.fallbackFile) throw new Error(`Workbench document ${this.key} is unsupported by this Kode backend`)
    await mkdir(dirname(this.fallbackFile), { recursive: true, mode: 0o700 })
    const temporary = `${this.fallbackFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 })
    await rename(temporary, this.fallbackFile)
    return value
  }
  async read(ifNoneMatch) {
    if (!this.client?.call) return this.readFallback()
    try {
      // A remote agent authority can change profiles at the same local revision.
      // Only workspace reads negotiate numeric 304s with BackendClient.
      const conditional = this.key === 'workspaces' && Number.isSafeInteger(ifNoneMatch) && ifNoneMatch > 0
      const query = conditional ? '?if_none_match_rev=' + ifNoneMatch : ''
      const row = await this.client.call(`/api/v1/messaging/workbench/documents/${this.key}${query}`)
      if (conditional && (row === null || row.revision === ifNoneMatch)) return undefined
      this.revision = row.revision ?? 0
      this.authorityNodeId = row.authority_node_id
      this.usingFallback = false
      if (row.value == null && this.revision === 0 && this.migrateFallback) {
        const local = await this.readFallback().catch(() => null)
        if (local != null) return local
      }
      return row.value
    } catch (error) {
      if (this.fallbackFile && isDocumentUnsupportedError(error)) {
        this.usingFallback = true
        return this.readFallback()
      }
      throw error
    }
  }
  async write(value) {
    if (!this.client?.call || this.usingFallback) return this.writeFallback(value)
    try {
      const row = await this.client.call(`/api/v1/messaging/workbench/documents/${this.key}`, { expected_revision: this.revision, value })
      this.revision = row.revision ?? (this.revision + 1)
      return row.value
    } catch (error) {
      if (this.fallbackFile && isDocumentUnsupportedError(error)) {
        this.usingFallback = true
        return this.writeFallback(value)
      }
      throw error
    }
  }
}
export class BackendAgentProfiles extends AgentProfiles {
  constructor(client, path) {
    super(path); this.document = new BackendDocument(client, 'agents'); this.usesSharedRegistry = true
    this.client = client
  }
  async readBindings() {
    return this.client.call('/api/v1/messaging/workbench/agent-bindings')
  }
  adopt(state) {
    if (state?.version !== 1 || !Array.isArray(state.profiles) || !state.bindings || typeof state.bindings !== 'object') throw new Error('Invalid Kode Agent document')
    this.defaultProfileId = state.defaultProfileId ?? null
    this.modelDefaults = normalizeModelDefaults(state.modelDefaults)
    this.sessionIsolation = normalizeSessionIsolation(state.sessionIsolation)
    this.sharedState = structuredClone(state)
    this.profiles = state.profiles; this.bindings = Object.assign(Object.create(null), state.bindings)
  }
  async open(initial = []) {
    const local = await this.readBindings().catch(error => { if (!isDocumentUnsupportedError(error)) throw error })
    this.authorityNodeId = local?.authority_node_id ?? null
    if (this.authorityNodeId) {
      // The pairing link may still be coming up. Existing sessions can open
      // using their local binding; the first new selection loads the registry.
      this.adopt({ version: 1, profiles: [], bindings: local.value })
      return this
    }
    let state = await this.document.read()
    if (!state?.dsh_migrated) {
      // Import the former Host-owned file once. It remains available for rollback.
      await super.open(initial)
      const migrated = this.list(), names = new Set(migrated.map(profile => `${profile.type}:${profile.name.toLocaleLowerCase()}`))
      const existing = state?.profiles ?? []
      state = await this.document.write({ ...state, version: 1,
        profiles: [...existing.filter(profile => !migrated.some(row => row.id === profile.id) && !names.has(`${profile.type}:${profile.name.toLocaleLowerCase()}`)), ...migrated],
        bindings: { ...structuredClone(this.bindings), ...state?.bindings }, modelDefaults: { ...this.modelDefaults, ...normalizeModelDefaults(state?.modelDefaults) }, sessionIsolation: { ...this.sessionIsolation, ...normalizeSessionIsolation(state?.sessionIsolation) }, dsh_migrated: true })
    }
    this.adopt(state); return this
  }
  async reload() {
    // A managed install can enroll the backend after the frontend's readiness
    // check. Observe the owner on the document returned by the backend.
    const state = await this.document.read().catch(async error => {
      if (!this.authorityNodeId && this.usesSharedRegistry) {
        const bindings = await this.readBindings().catch(() => null)
        this.authorityNodeId = bindings?.authority_node_id ?? null
      }
      throw error
    })
    if (!state) return
    this.authorityNodeId = this.document.authorityNodeId ?? null
    const changed = JSON.stringify(this.profiles) !== JSON.stringify(state.profiles)
    this.adopt(state)
    if (changed) this.onProfilesChanged?.()
  }
  defaultLaunchProfile() {
    const id = this.defaultProfileId ?? this.sharedState?.executionDefaultProfileId
    return id ? this.list().find(profile => profile.id === id) : undefined
  }
  assertConfigurationOwner() {
    if (this.authorityNodeId) throw new Error('Agent 配置由连接此主机的 Kode 后端管理，请在本机设置中修改。')
  }
  save(input) { this.assertConfigurationOwner(); return super.save(input) }
  remove(id) { this.assertConfigurationOwner(); return super.remove(id) }
  setDefaultProfile(id) { this.assertConfigurationOwner(); return super.setDefaultProfile(id) }
  setDefaultModel(id, selection) { this.assertConfigurationOwner(); return super.setDefaultModel(id, selection) }
  setSessionIsolation(id, isolated) { this.assertConfigurationOwner(); return super.setSessionIsolation(id, isolated) }
  ensureBuiltins(profiles) { return this.authorityNodeId ? Promise.resolve() : super.ensureBuiltins(profiles) }
  async updateBindings(operation) {
    for (let attempt = 0; ; attempt++) {
      const local = await this.readBindings()
      this.authorityNodeId = local.authority_node_id ?? this.authorityNodeId
      const previous = Object.assign(Object.create(null), local.value)
      const state = { profiles: this.list(), bindings: structuredClone(previous) }
      const result = operation(state)
      for (const binding of Object.values(state.bindings)) {
        const key = this.sharedState?.desktop_ids?.[binding.profile.id]
        if (key) binding.backendKey ??= key
      }
      if (isDeepStrictEqual(state.bindings, { ...previous })) {
        this.bindings = previous
        return structuredClone(result)
      }
      let saved
      try {
        saved = await this.client.call('/api/v1/messaging/workbench/agent-bindings', { expected_revision: local.revision, value: state.bindings })
      } catch (error) {
        if (attempt < 3 && isDocumentConflictError(error)) continue
        throw error
      }
      this.bindings = Object.assign(Object.create(null), saved.value)
      return structuredClone(result)
    }
  }
  update(operation, { bindingOnly = false } = {}) {
    const task = this.chain.then(async () => {
      if (!this.authorityNodeId) {
        try { await this.reload() }
        catch (error) { if (!this.authorityNodeId || !bindingOnly) throw error }
      }
      if (this.authorityNodeId) {
        if (!bindingOnly) this.assertConfigurationOwner()
        return this.updateBindings(operation)
      }
      // Shallow spread of the shared fields; the three collections are replaced
      // by the private copies below, so this document is cloned once per write
      // instead of twice.
      const state = { ...this.sharedState, version: 1, modelDefaults: structuredClone(this.modelDefaults), sessionIsolation: structuredClone(this.sessionIsolation), profiles: this.list(), bindings: structuredClone(this.bindings) }
      const result = operation(state)
      // bind() still checks the latest registry, but an existing binding
      // should not rewrite the entire agents document on every turn.
      if (bindingOnly && isDeepStrictEqual(state.bindings, { ...this.bindings })) return structuredClone(result)
      this.adopt(await this.document.write(state))
      return structuredClone(result)
    })
    this.chain = task.catch(() => {}); return task
  }
}
