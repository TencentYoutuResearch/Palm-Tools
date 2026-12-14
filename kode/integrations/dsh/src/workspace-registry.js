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

  async syncCatalog() {
    const backend = this.ctx.get(backendKey)
    const unit = backend?.units.values().next().value
    if (!unit) return
    // The upstream WorkspaceRegistry has no reload hook. Use its operation
    // queue and domain handles so the workspace feed observes the same events
    // as it does for native workspace changes.
    await this.enqueueOperation(() => unit.refresh(async catalog => {
      if (catalog.global.pendingMutation) return
      const state = workspaceDomainState.parse(catalog.global)
      const table = this.requireTable()
      const active = new Set(state.workspaceIds)
      for (const id of active) {
        if (!table.get(id)) await table.put(id, workspaceRecord.parse(catalog.tables.workspaces[id]))
      }
      const removed = [...table.keys()].filter(id => !active.has(id) && !catalog.tables.workspaces[id])
      const previous = this.requireState()
      if (!isDeepStrictEqual(previous, state)) {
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
    }))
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
    const refresh = () => this.refreshCatalog().catch(error => this.ctx.logger('kode-workspaces').warn(error))
    this.ctx.effect(() => {
      const timer = setInterval(refresh, 2000)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'kode.workspace-catalog-refresh')
  }
  async listStoredHeaders() { return this.startupHeaders ?? super.listStoredHeaders() }
  async replaceHeaderIndex(headers) {
    if (headers !== this.startupHeaders) await super.replaceHeaderIndex(headers)
  }
  async initializeDefault() { return undefined }
}
