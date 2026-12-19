/** Storage facet for Kode's canonical workspace document. No filesystem medium or fallback. */
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
export const name = 'kode-workspace-backend'
export const inject = ['kodeBackend', 'storage']
const same = (left,right) => JSON.stringify(left) === JSON.stringify(right)
const sameRecord = (left, right) => {
  const fields = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])
  return Boolean(left) === Boolean(right) && [...fields].every(key => same(left?.[key], right?.[key]))
}
export function mergeWorkspaceEdit(before, after, current) {
  if (same(before,after)) return structuredClone(current)
  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(current)) {
    const removed=new Set(before.filter(id=>!after.includes(id))), added=after.filter(id=>!before.includes(id))
    const reordered=!same(before.filter(id=>after.includes(id)),after.filter(id=>before.includes(id)))
    return reordered ? [...after.filter(id=>current.includes(id)||added.includes(id)),...current.filter(id=>!before.includes(id)&&!after.includes(id))]
      : [...current.filter(id=>!removed.has(id)),...added.filter(id=>!current.includes(id))]
  }
  if (after && typeof after==='object' && !Array.isArray(after)) {
    const result=structuredClone(current ?? {})
    for (const key of new Set([...Object.keys(before ?? {}),...Object.keys(after)])) {
      if (same(before?.[key],after[key])) continue
      if (!(key in after)) delete result[key]
      else result[key]=mergeWorkspaceEdit(before?.[key],after[key],current?.[key])
    }
    return result
  }
  return structuredClone(after)
}
/**
 * dsh refuses to start when registry order and the workspace table disagree
 * (`validateStoredState` throws, and the whole host stays offline). A crashed
 * delete can leave an order id whose row is already gone, or a row the order
 * never gained. Drop dangling ids, drop duplicates, and append rows that are
 * not part of an in-flight pending mutation. Returns null when nothing changed.
 */
export function repairWorkspaceCatalog(state) {
  const tables = state?.tables?.workspaces
  const ids = state?.global?.workspaceIds
  if (state?.version !== 2 || !tables || typeof tables !== 'object' || !Array.isArray(ids)) return null
  const pendingId = state.global.pendingMutation?.workspaceId
  const seen = new Set()
  const workspaceIds = []
  for (const id of ids) {
    if (typeof id !== 'string' || !Object.hasOwn(tables, id) || seen.has(id) || id === pendingId) continue
    seen.add(id)
    workspaceIds.push(id)
  }
  for (const id of Object.keys(tables)) {
    if (seen.has(id) || id === pendingId) continue
    seen.add(id)
    workspaceIds.push(id)
  }
  if (workspaceIds.length === ids.length && workspaceIds.every((id, index) => id === ids[index])) return null
  return { ...state, global: { ...state.global, workspaceIds } }
}
async function readConsistentCatalog(document, revision) {
  const state = await document.read(revision)
  if (revision && state === undefined) return
  if (state?.version !== 2) throw new Error('Unsupported Kode workspace catalog; upgrade the backend')
  const repaired = repairWorkspaceCatalog(state)
  if (!repaired) return state
  try { await document.write(repaired) } catch (error) {
    const latest = await document.read()
    if (latest?.version !== 2) throw error
    const again = repairWorkspaceCatalog(latest)
    if (!again) return latest
    try { await document.write(again) } catch { /* serve the healed catalog even if the save races */ }
    return again
  }
  return repaired
}
export class KodeWorkspaceBackend {
  constructor(client, changed) { this.client = client; this.changed = changed; this.units = new Set(); this.stopped = false }
  async restoreSessionMembership(groups) {
    if (this.stopped) throw new Error('Kode workspace storage is closed')
    if (!groups.size) return
    const document = new BackendDocument(this.client, 'workspaces')
    const index = await new BackendDocument(this.client, 'session-index').read()
    const pendingAssignments = new Set(Object.values(index?.creations ?? {})
      .filter(row => row.awaitingWorkspaceAttach).map(row => row.sessionId))
    for (let attempt = 0; attempt < 6; attempt++) {
      const state = await document.read()
      if (state?.version !== 2) throw new Error('Unsupported Kode workspace catalog; upgrade the backend')
      const archived = new Set(state.global.archivedSessionIds)
      const accounted = new Set(Object.values(state.tables.workspaces).flatMap(workspace => workspace.sessionIds))
      let changed = false
      for (const [key, workspace] of Object.entries(state.tables.workspaces)) {
        if (key === state.global.pendingMutation?.workspaceId) continue
        const candidates = groups.get(workspace.path)
        if (!candidates) continue
        const missing = []
        for (const id of candidates) {
          if (accounted.has(id) || archived.has(id) || pendingAssignments.has(id)) continue
          accounted.add(id)
          missing.push(id)
        }
        if (!missing.length) continue
        workspace.sessionIds = [...missing.reverse(), ...workspace.sessionIds]
        workspace.updatedAt = new Date().toISOString()
        changed = true
      }
      if (!changed) return
      try { await document.write(state); return }
      catch (error) { if (attempt === 5 || !isDocumentConflictError(error)) throw error }
    }
  }
  kv = { open: async descriptor => {
    if (this.stopped) throw new Error('Kode workspace storage is closed')
    if (descriptor.name !== 'workspace' || descriptor.version !== 2 || descriptor.tables.length !== 1 || descriptor.tables[0] !== 'workspaces') throw new Error('Kode workspace storage accepts only the workspace registry')
    if (this.units.size) throw new Error('Kode workspace catalog is already open')
    const document = new BackendDocument(this.client, 'workspaces')
    let snapshot = await readConsistentCatalog(document), closed = false, chain=Promise.resolve()
    const check = () => { if (closed || this.stopped) throw new Error('Kode workspace storage is closed') }
    const write = mutate => {
      const task=chain.then(async()=>{
        check();const before=snapshot,next=structuredClone(before);mutate(next)
        // Replaying an already durable Bridge write updates the DSH domain
        // cache without issuing the same write against a newer revision.
        if (projected && Object.keys(next.tables.workspaces).every(id =>
          same(before.tables.workspaces[id], next.tables.workspaces[id])
            || sameRecord(projected.tables.workspaces[id], next.tables.workspaces[id]))
          && Object.keys(before.tables.workspaces).every(id => next.tables.workspaces[id] || !projected.tables.workspaces[id])
          && (same(before.global, next.global) || sameRecord(next.global, projected.global))) {
          snapshot = next
          return
        }
        for(let attempt=0;attempt<6;attempt++) {
          const latest=await document.read()
          if(latest?.version!==2)throw new Error('Unsupported Kode workspace catalog')
          for(const id of Object.keys(before.tables.workspaces)) {
            if(next.tables.workspaces[id] && !same(before.tables.workspaces[id],next.tables.workspaces[id]) && !latest.tables.workspaces[id])throw new Error('Workspace was deleted; refresh before editing it')
          }
          try {
            const merged = mergeWorkspaceEdit(before,next,latest)
            await document.write(repairWorkspaceCatalog(merged) ?? merged)
            snapshot=next
            this.changed?.()
            return
          }
          catch(error){if(attempt===5 || !/configuration changed/.test(error.message))throw error}
        }
      })
      chain=task.catch(()=>{});return task
    }
    // The writer may have merged unseen external edits. Only acknowledge
    // revisions actually applied to the registry, independently of its CAS.
    const reader = new BackendDocument(this.client, 'workspaces')
    let projected, appliedRevision
    const unit = {
      refresh: async apply => {
        const catalog = await readConsistentCatalog(reader, appliedRevision)
        if (!catalog) return
        projected = catalog
        try {
          await apply(catalog)
          if (!catalog.global.pendingMutation) appliedRevision = reader.revision
        } finally { projected = undefined }
      },
      loadAll: async () => { check(); return structuredClone({ tables: snapshot.tables, global: snapshot.global }) },
      putRecord: async (table, key, value) => { if (table !== 'workspaces') throw new Error('Unknown workspace table'); await write(next => { next.tables.workspaces[key] = value }) },
      deleteRecord: async (table, key) => { if (table !== 'workspaces') throw new Error('Unknown workspace table'); await write(next => { delete next.tables.workspaces[key] }) },
      setGlobal: async value => write(next => { if (!value.initialized || value.defaultWorkspaceId) throw new Error('Automatic default workspaces are disabled'); next.global = value }),
      close: async () => { await chain; closed = true; this.units.delete(unit) },
    }
    this.units.add(unit); return unit
  } }
  async close() { this.stopped = true; await Promise.all([...this.units].map(unit => unit.close())) }
}
export function apply(ctx) {
  const backend = new KodeWorkspaceBackend(ctx.kodeBackend, () => ctx.emit('kode/directory-invalidated'))
  ctx.effect(() => { const unregister = ctx.storage.backend.register('kode-workspaces', backend); return async () => { unregister(); await backend.close() } }, 'kode.workspace-storage')
  ctx.provide(storageBackendServiceKey('kode-workspaces'), backend)
}
