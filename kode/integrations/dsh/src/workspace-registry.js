/** Kode owns workspace identities and durability. The dsh registry is an in-memory domain view. */
import { stat } from 'node:fs/promises'
import WorkspaceRegistry, { realpathNormalize } from '@deepseek-ai/dsh-workspace'
import { Service } from '@deepseek-ai/cordis'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'

const storage = storageBackendServiceKey('kode-workspaces')

export default class KodeWorkspaceRegistry extends WorkspaceRegistry {
  static inject = [...WorkspaceRegistry.inject, storage]

  async [Service.init]() {
    const groups = new Map(), paths = new Map()
    for (const { header: { cwd, id } } of await this.ctx.sessionPersistence.list()) {
      if (!cwd) continue
      if (!paths.has(cwd)) {
        let path
        try {
          const canonical = await realpathNormalize(cwd)
          if ((await stat(canonical)).isDirectory()) path = canonical
        } catch { /* Sessions with missing or invalid directories are unassigned. */ }
        paths.set(cwd, path)
      }
      const path = paths.get(cwd)
      if (!path) continue
      if (!groups.has(path)) groups.set(path, [])
      groups.get(path).push(id)
    }
    // One revision restores all memberships before the registry snapshots the catalog.
    await this.ctx.get(storage).restoreSessionMembership(groups)
    await super[Service.init]()
  }
  async initializeDefault() { return undefined }
}
