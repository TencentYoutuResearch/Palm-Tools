import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// The workspace directory store is an agent-client include (plain declarations
// inside the plugin factory), so load that region the same way the other
// client-side pure-function tests do.
const source = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
const start = source.indexOf('  let workspaceSnapshot')
const end = source.indexOf('  const foreignId')
assert.ok(start > 0 && end > start, 'the workspace directory store is in the sidebar include')

function scope() {
  const state = { now: 1_800_000_000_000, directory: { current: 'local', hosts: [] }, directoryReads: 0, lifecycleReads: 0 }
  const context = vm.createContext({
    Date: { now: () => state.now },
    transport: { current: 'local' },
    kodeT: text => text,
    parseHostJson: response => response.json(),
    // Every read builds a fresh object graph, exactly like the service does.
    fetch: async () => { state.directoryReads++; return { ok: true, json: async () => JSON.parse(JSON.stringify(state.directory)) } },
    fetchHost: async () => { state.lifecycleReads++; return { ok: true, json: async () => ({ tree: { roots: [] } }) } },
    setTimeout, clearTimeout,
  })
  vm.runInContext(`${source.slice(start, end)}
this.__store = workspaceDirectoryStore
this.__refresh = refreshWorkspaceDirectory`, context)
  return { context, state }
}

const host = (extra = {}) => ({ id: 'local', name: '此计算机', status: 'online', sessions: [{ id: 'a', title: 'A' }], workspaces: [], ...extra })

test('an idle poll keeps the published snapshot and does not notify the sidebar', async () => {
  const { context, state } = scope()
  state.directory = { current: 'local', hosts: [host()] }
  let notifications = 0
  context.__store.subscribe(() => notifications++)
  const initial = context.__store.getSnapshot()
  await context.__refresh()
  const first = context.__store.getSnapshot()
  assert.notEqual(first, initial, 'the first settled read publishes the catalog')
  assert.equal(notifications, 1)
  await context.__refresh()
  assert.equal(context.__store.getSnapshot(), first, 'a poll without a real change keeps the reference')
  assert.equal(notifications, 1, 'and rebuilds nothing')
  state.directory = { current: 'local', hosts: [host({ sessions: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] })] }
  await context.__refresh()
  assert.notEqual(context.__store.getSnapshot(), first, 'a real catalog change publishes a new snapshot')
  assert.equal(notifications, 2)
})

test('a newer Host freshness stamp refreshes in place without republishing', async () => {
  const { context, state } = scope()
  state.directory = { current: 'local', hosts: [host(), { id: 'ssh/m4', name: 'm4', status: 'online', checkedAt: state.now, workspaces: [], sessions: [] }] }
  let notifications = 0
  context.__store.subscribe(() => notifications++)
  await context.__refresh()
  const published = context.__store.getSnapshot()
  assert.equal(notifications, 1)
  state.directory.hosts[1].checkedAt = state.now + 5000
  await context.__refresh()
  assert.equal(context.__store.getSnapshot(), published, 'the stamp alone is not a catalog change')
  assert.equal(notifications, 1)
  assert.equal(published.hosts[1].checkedAt, state.now + 5000, 'retention still sees the fresh stamp')
})

test('a repeated failure keeps the published snapshot', async () => {
  const { context } = scope()
  context.fetch = async () => { throw new Error('会话目录暂不可用') }
  let notifications = 0
  context.__store.subscribe(() => notifications++)
  await context.__refresh()
  const failed = context.__store.getSnapshot()
  assert.equal(failed.error, '会话目录暂不可用')
  assert.equal(notifications, 1, 'the first failure publishes the error')
  await context.__refresh()
  assert.equal(context.__store.getSnapshot(), failed, 'the same failure does not republish')
  assert.equal(notifications, 1)
})

test('the lifecycle view follows real catalog changes instead of every poll', async () => {
  const { context, state } = scope()
  // The lifecycle read runs in the background of a directory poll; let it settle.
  const poll = async () => { await context.__refresh(); await new Promise(resolve => setImmediate(resolve)) }
  state.directory = { current: 'local', hosts: [host()] }
  await poll()
  assert.equal(state.lifecycleReads, 1, 'a changed catalog reads the lifecycle view')
  await poll()
  assert.equal(state.lifecycleReads, 1, 'an idle poll does not stack another lifecycle read')
  state.now += 30_000
  await poll()
  assert.equal(state.lifecycleReads, 2, 'the slow safety beat still refreshes an idle tree')
  state.directory = { current: 'local', hosts: [host({ sessions: [{ id: 'a', title: 'A', running: true }] })] }
  state.now += 1000
  await poll()
  assert.equal(state.lifecycleReads, 3, 'a catalog change reads it immediately')
})
