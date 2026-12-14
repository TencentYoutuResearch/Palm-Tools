/** Kode owns workspace identities and durability. The dsh registry is an in-memory domain view. */
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { Service } from '@deepseek-ai/cordis'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'

const storage = storageBackendServiceKey('kode-workspaces')

export default class KodeWorkspaceRegistry extends WorkspaceRegistry {
  static inject = [...WorkspaceRegistry.inject, storage]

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
    await this.ctx.get(storage).restoreSessionMembership(groups)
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
