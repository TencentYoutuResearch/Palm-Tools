/** Kode owns workspace identities and durability. The dsh registry is an in-memory domain view. */
import WorkspaceRegistry, { workspaceDomainState, workspaceRecord } from '@deepseek-ai/dsh-workspace'
import { isDeepStrictEqual } from 'node:util'
import { Service } from '@deepseek-ai/cordis'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
const backendKey = storageBackendServiceKey('kode-workspaces')

export default class KodeWorkspaceRegistry extends WorkspaceRegistry {
  static inject = [...WorkspaceRegistry.inject, backendKey]

  refreshCatalog() {
    this.catalogRefresh ??= this.syncCatalog().finally(() => { this.catalogRefresh = undefined })
    return this.catalogRefresh
  }

  async unarchiveSession(sessionId) {
    const backend = this.ctx.get(backendKey)
    await this.enqueueOperation(async () => {
      if (this.archivedSessionIds.includes(sessionId)) {
        await this.ctx.parallel('workspace/session-unarchiving', { sessionId })
      }
      const result = await backend.client.call('/api/v1/messaging/workbench/workspaces', { action: 'restore-session', session_id: sessionId })
      await this.readCatalog()
      if (result.restored) backend.changed?.()
    })
  }

  async syncCatalog() {
    return this.enqueueOperation(() => this.readCatalog())
  }

  async readCatalog() {
    const backend = this.ctx.get(backendKey)
    const unit = backend?.units.values().next().value
    if (!unit) return
    // The upstream WorkspaceRegistry has no reload hook. Use its operation
    // queue and domain handles so the workspace feed observes the same events
    // as it does for native workspace changes.
    await unit.refresh(async catalog => {
      if (catalog.global.pendingMutation) return
      const state = workspaceDomainState.parse(catalog.global)
      const table = this.requireTable()
      const active = new Set(state.workspaceIds)
      let recordsChanged = false
      for (const id of active) {
        const record = workspaceRecord.parse(catalog.tables.workspaces[id])
        if (isDeepStrictEqual(table.get(id), record)) continue
        await table.put(id, record)
        recordsChanged = true
      }
      const removed = [...table.keys()].filter(id => !active.has(id) && !catalog.tables.workspaces[id])
      const previous = this.requireState()
      if (recordsChanged || !isDeepStrictEqual(previous, state)) {
        this.state = state
        this.rebuildEntities()
        try { await this.setState(state) }
        catch (error) {
          this.state = previous
          this.rebuildEntities()
          throw error
        }
      }
      for (const id of removed) await table.delete(id)
    })
  }

  async [Service.init]() {
    const headers = await super.listStoredHeaders()
    // Reuse the DSH header index for both durable membership recovery and the
    // parent registry's startup. Its live and later reads stay authoritative.
    await super.replaceHeaderIndex(headers)
    const groups = new Map()
    for (const { id } of headers) {
      const path = this.sessionPaths.get(id)
      if (!path) continue
      if (!groups.has(path)) groups.set(path, [])
      groups.get(path).push(id)
    }
    // One revision restores all memberships before the registry snapshots the catalog.
    await this.ctx.get(backendKey).restoreSessionMembership(groups)
    this.startupHeaders = headers
    try { await super[Service.init]() }
    finally { this.startupHeaders = undefined }
  }
  async listStoredHeaders() { return this.startupHeaders ?? super.listStoredHeaders() }
  async replaceHeaderIndex(headers) {
    if (headers !== this.startupHeaders) await super.replaceHeaderIndex(headers)
  }
  async initializeDefault() { return undefined }
}
