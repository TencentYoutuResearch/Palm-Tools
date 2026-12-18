/** Cold native-session metadata shares the canonical Kode documents. No Agent required. */
import { createHash } from 'node:crypto'
import { BackendDocument } from './backend-state.js'
export const importedSessionId = tab => `session-kode-${createHash('sha256').update(`${tab.backend_key}:${tab.session_id}`).digest('hex').slice(0, 32)}`
export const freshImportIdentity = tab => `session-kode-${createHash('sha256').update(`${tab.backend_key}:${tab.session_id}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 32)}`
export const savedDirectoryId = (node, tab) => `saved:${createHash('sha256').update(`${node}:${tab.backend_key}:${tab.session_id}`).digest('hex').slice(0, 32)}`
export function savedSessionTime(tab) {
  for (const value of [tab.updatedAt, tab.updated_at, tab.createdAt, tab.created_at]) {
    let time = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'string' ? Date.parse(value) : NaN
    if (time > 0 && time < 1e11) time *= 1000
    if (Number.isSafeInteger(time) && time >= 946684800000 && time <= Date.now() + 86400000) return time
  }
  // UUIDv7 carries an actual creation timestamp; UUIDv4 and arbitrary IDs do not.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tab.session_id ?? '')) {
    const time = parseInt(tab.session_id.slice(0, 13).replace('-', ''), 16)
    if (time >= 946684800000 && time <= Date.now() + 86400000) return time
  }
  return null
}
export function savedImportIdentity(tab, profileId, bindings, archivedIds = []) {
  const archived = new Set(archivedIds)
  const matches = Object.entries(bindings ?? {}).filter(([, binding]) => binding.threadId === tab.session_id && binding.profile.id === profileId).map(([id]) => id)
  const active = matches.filter(id => !archived.has(id))
  return active.find(id => id === tab.dsh_session_id) ?? active[0] ?? matches.find(id => id === tab.dsh_session_id) ?? matches[0] ?? tab.dsh_session_id ?? importedSessionId(tab)
}
const local = tab => !tab.endpoint_id || tab.endpoint_id.kind === 'local'
/** Identity of an open Kode tab, across endpoints. */
export const openTabKey = tab => JSON.stringify([local(tab) ? null : (tab.endpoint_id?.id ?? tab.endpoint_id), tab.backend_key, tab.session_id])
/** Kode's open conversations: the tabs it last saved. `native_sessions` also
 *  keeps every conversation ever opened, which closing intentionally keeps;
 *  those come back through resume, not the sidebar. */
export const openSavedTabs = index => localSavedTabs({ gui: index?.gui })
/**
 * Opening and closing a conversation here edits Kode's open list as much as
 * opening and closing a Kode tab does; both write the same document, under its
 * revision. Only entries this view owns are removed: a conversation that is a
 * Kode terminal now keeps its entry even though its view copy was archived.
 */
export async function updateOpenTabs(client, { open = [], closed = [] }) {
  const document = new BackendDocument(client, 'session-index'), gone = new Set(closed)
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await document.read() ?? { version: 1 }
    const before = state.gui?.tabs ?? []
    const tabs = before.filter(tab => !(tab.transport_kind === 'runtime' && gone.has(tab.dsh_session_id)))
    for (const row of open) {
      const idx = tabs.findIndex(tab => openTabKey(tab) === openTabKey(row) || (row.dsh_session_id && tab.dsh_session_id === row.dsh_session_id))
      if (idx < 0) {
        tabs.push(row)
      } else if (tabs[idx].transport_kind === 'runtime' && (tabs[idx].backend_key !== row.backend_key || tabs[idx].session_id !== row.session_id)) {
        tabs[idx] = { ...tabs[idx], backend_key: row.backend_key, session_id: row.session_id, ...(row.model ? { model: row.model } : {}) }
      }
    }
    if (tabs.length === before.length && tabs.every((tab, index) => tab === before[index])) return false
    state.gui = { ...state.gui, tabs }
    try { await document.write(state); return true }
    catch (error) { if (attempt === 3 || !/configuration changed/.test(error.message)) throw error }
  }
}
export function localSavedTabs(index, sessionId) {
  const seen = new Set()
  return [...(index?.native_sessions ?? []), ...(index?.gui?.tabs ?? [])].filter(tab => {
    if (sessionId !== undefined && tab.session_id !== sessionId) return false
    const key = `${tab.backend_key}:${tab.session_id}`
    if (!local(tab) || !tab.session_id || !tab.backend_key || !tab.cwd || seen.has(key)) return false
    seen.add(key); return true
  }).map(tab => Object.fromEntries(['backend_key', 'session_id', 'cwd', 'title', 'dsh_session_id', 'endpoint_id', 'agent_id', 'avatar_id', 'model', 'title_pinned', 'transport_kind', 'updatedAt', 'updated_at', 'createdAt', 'created_at'].filter(key => tab[key] !== undefined).map(key => [key, tab[key]])))
}
async function edit(client, key, change) {
  const document = new BackendDocument(client, key)
  for (let attempt = 0; attempt < 6; attempt++) {
    const value = await document.read()
    await change(value)
    try { return await document.write(value) } catch (error) { if (attempt === 5 || !/configuration changed/.test(error.message)) throw error }
  }
}
export function syncOpenSessionTitle(index, row) {
  let changed = false
  for (const open of index.gui?.tabs ?? []) {
    if (!local(open) || open.backend_key !== row.backend_key) continue
    if (open.session_id !== row.session_id && (!row.dsh_session_id || open.dsh_session_id !== row.dsh_session_id)) continue
    if (open.title !== row.title || !open.title_pinned) {
      open.title = row.title
      open.title_pinned = true
      changed = true
    }
  }
  if (index.gui && index.gui.session_titles?.[row.session_id] !== row.title) {
    index.gui.session_titles ??= {}
    index.gui.session_titles[row.session_id] = row.title
    changed = true
  }
  return changed
}
export async function savedSessionOperation(client, input) {
  const { backend_key, session_id } = input.nativeSession ?? {}, operation = input.operation
  if (!['archive-session', 'unarchive-session', 'pin-session', 'unpin-session', 'rename-session', 'session-avatar'].includes(operation)) throw new Error('不支持此历史会话操作。')
  let id
  await edit(client, 'session-index', async index => {
    const tab = localSavedTabs(index).find(tab => tab.backend_key === backend_key && tab.session_id === session_id)
    if (!tab) throw new Error('当前主机没有此历史会话。')
    id = tab.dsh_session_id ?? importedSessionId(tab)
    if (!tab.dsh_session_id && tab.transport_kind === 'runtime') {
      // Old GUI snapshots omitted the dsh id. Resolve the actual owner rather
      // than archiving a second synthetic identity for the same conversation.
      const directory = await client.call('/api/v1/messaging/runtime/sessions?runtime=dsh')
      const owners = directory.sessions.filter(row => row.runtime === 'dsh' && row.backend_key === tab.backend_key
        && (row.runtime_session_id === tab.session_id || row.native_thread_id === tab.session_id))
      if (owners.length > 1) throw new Error('会话存在多个运行时身份，请刷新后重试。')
      if (owners[0]) id = owners[0].runtime_session_id
    }
    // Allocate the same metadata identity a future import would use. This
    // creates no transcript, runtime, profile, or native CLI process.
    index.native_sessions ??= []
    let row = index.native_sessions.find(row => row.backend_key === backend_key && row.session_id === session_id && local(row))
    if (!row) { row = { ...tab }; index.native_sessions.push(row) }
    row.dsh_session_id = id
    if (operation === 'unarchive-session' && !(index.gui?.tabs ?? []).some(open => openTabKey(open) === openTabKey(row))) {
      // A terminal archive closes its open tab. Restore the saved reference
      // so it appears in the sidebar without launching a CLI.
      index.gui = { ...index.gui, tabs: [...(index.gui?.tabs ?? []), { ...row }] }
    }
    if (operation === 'rename-session') {
      const title = String(input.args?.title ?? '').trim()
      if (!title || title.length > 512) throw new Error('会话名称不能为空，且不能超过 512 个字符。')
      const result = await client.call('/api/v1/messaging/workbench/native-title', { backend_key, session_id, cwd: tab.cwd, title })
      row.title = title; row.title_pinned = true
      syncOpenSessionTitle(index, row)
      if (result.updated) row.native_title = title
    }
    if (operation === 'session-avatar') {
      const avatarId = input.args?.avatarId ?? null
      if (avatarId !== null && (!/^gallery\/[^/\\\x00]+$/.test(avatarId) || avatarId.includes('..'))) throw new Error('无效头像标识。')
      row.avatar_id = avatarId
      for (const tab of index.gui?.tabs ?? []) if (local(tab) && tab.backend_key === backend_key && tab.session_id === session_id) tab.avatar_id = avatarId
    }
  })
  if (['rename-session', 'session-avatar'].includes(operation)) return
  await edit(client, 'workspaces', state => {
    const global = state.global
    global.archivedSessionIds ??= []; global.pinnedSessionIds ??= []
    if (operation === 'archive-session') {
      if (!global.archivedSessionIds.includes(id)) global.archivedSessionIds.push(id)
      global.pinnedSessionIds = global.pinnedSessionIds.filter(key => key !== id)
    } else if (operation === 'unarchive-session') global.archivedSessionIds = global.archivedSessionIds.filter(key => key !== id)
    else if (operation === 'pin-session') {
      if (global.archivedSessionIds.includes(id)) throw new Error('请先恢复归档，再置顶会话。')
      global.pinnedSessionIds = [id, ...global.pinnedSessionIds.filter(key => key !== id)]
    } else global.pinnedSessionIds = global.pinnedSessionIds.filter(key => key !== id)
  })
}
