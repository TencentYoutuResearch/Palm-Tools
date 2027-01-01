import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { registerIntegrationApi } from '../src/integration-api.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

// The helper is an agent-client include (plain declarations inside the plugin
// factory), so load it the same way the other client-side pure-function tests do.
const helper = await readFile(new URL('../src/agent-client/session-lifecycle-tree.js', import.meta.url), 'utf8')
const scope = vm.createContext({})
vm.runInContext(`${helper}\nglobalThis.__lifecycle = { applyLifecycleTree, workspaceChildSessions }`, scope)
const { applyLifecycleTree, workspaceChildSessions } = scope.__lifecycle
// Convert the vm realm's objects back before using strict cross-realm assertions.
const apply = (catalog, tree, archivedFilter) => JSON.parse(JSON.stringify(applyLifecycleTree(catalog, tree, archivedFilter)))

const node = (id, extra = {}) => ({ id, title: `Title ${id}`, state: 'active', online: true, updated_at: 1000, children: [], ...extra })
const row = (id, extra = {}) => ({ id, displayTitle: `Title ${id}`, blank: false, ...extra })
function catalog() {
  return {
    phase: 'ready',
    ids: ['42', '43', '44', '45', '46', 'saved:old', 'kode-host:remote/a'],
    byId: Object.fromEntries(['42', '43', '44', '45', '46', 'saved:old', 'kode-host:remote/a'].map(id => [id, row(id)])),
    projectionsBySession: {},
  }
}
const tree = () => ({
  roots: [
    node('kode:runtime:gui:42', { children: [node('kode:runtime:gui:43', { child_kind: 'subtask' })] }),
    node('kode:runtime:gui:44'),
  ],
  archived: [node('kode:runtime:gui:45', { state: 'archived', online: false, updated_at: 10 })],
  folded_children: 1,
  total: 5,
})

test('archived sessions join the native archive set and children fold under their parent', () => {
  const input = catalog(), view = tree()
  const before = JSON.stringify(input), beforeTree = JSON.stringify(view)
  const result = apply(input, view)
  assert.equal(result.enabled, true)
  assert.deepEqual(result.archivedIds, ['45'])
  assert.equal(result.archivedGroup, undefined, 'the sidebar never gets an extra archived workspace')
  assert.equal(result.sessions.ids.includes('45'), false, 'archived sessions leave the default column')
  assert.equal(result.sessions.byId['45'].lifecycle_archived, true)
  assert.deepEqual(result.foldedChildren.map(item => [item.id, item.parent_session_id]), [['43', '42']])
  assert.equal(result.foldedChildrenCount, 1)
  assert.equal(result.sessions.byId['43'].parent_session_id, '42')
  assert.equal(result.sessions.byId['43'].child_kind, 'child')
  assert.equal(result.sessions.byId['43'].lifecycle_folded, true)
  assert.equal(result.sessions.byId['43'].lifecycle_state, 'active')
  assert.equal(JSON.stringify(input), before, 'dry-run never mutates the catalog')
  assert.equal(JSON.stringify(view), beforeTree, 'dry-run never mutates the tree')
})

test('a truncated principal the catalog does not own never becomes a row', () => {
  const input = catalog()
  delete input.byId['45']
  input.ids = input.ids.filter(id => id !== '45')
  const response = { settings: {}, policy: {}, plan: { counts: {}, actions: [] }, tree: tree() }
  const result = apply(input, response)
  assert.deepEqual(result.archivedIds, [], 'an unknown principal cannot join the archived set')
  assert.equal(result.sessions.byId['45'], undefined, 'no synthesized row for kode:runtime:gui:45')
  assert.equal(result.sessions.byId['kode:runtime:gui:45'], undefined)
  assert.ok(!result.sessions.ids.includes('45'))
  assert.deepEqual(Object.keys(result.sessions.byId).sort(), Object.keys(input.byId).sort(), 'the tree adds no row of its own')
  // A native principal whose suffix the catalog does not own stays invisible too.
  const native = apply(catalog(), { roots: [], archived: [node('native:tclaude:11111111-2222-3333-4444-555555555555', { state: 'archived', online: false })], folded_children: 0 })
  assert.deepEqual(native.archivedIds, [])
  assert.equal(native.sessions.byId['11111111-2222-3333-4444-555555555555'], undefined)
})

test('show and only keep archived rows in the catalog for the native filter', () => {
  const input = catalog()
  for (const filter of ['show', 'only']) {
    const result = apply(input, tree(), filter)
    assert.deepEqual(result.archivedIds, ['45'])
    assert.ok(result.sessions.ids.includes('45'), `${filter} keeps the archived row in the catalog`)
    assert.equal(result.sessions.byId['45'].lifecycle_archived, true)
    assert.ok(result.hiddenIds.includes('46'), 'a stale row the tree never observed still leaves the list')
  }
})

test('the default list only shows online/recent roots and keeps foreign ids and live rows', () => {
  const input = catalog()
  input.byId['46'] = row('46', { running: true })
  const result = apply(input, tree())
  assert.deepEqual(result.hiddenIds, ['45'], 'the archived row leaves the default list')
  assert.ok(result.visibleIds.includes('42'))
  assert.ok(result.visibleIds.includes('43'), 'folded children remain in the catalog for later expansion')
  assert.ok(result.visibleIds.includes('kode-host:remote/a'))
  assert.ok(result.visibleIds.includes('saved:old'))
  assert.ok(result.visibleIds.includes('46'), 'a live row the backend has not observed is not hidden')
  delete input.byId['46'].running
  const stale = apply(input, tree())
  assert.deepEqual(stale.hiddenIds, ['45', '46'])
  assert.ok(!stale.visibleIds.includes('46'))
  assert.ok(!stale.visibleIds.includes('45'))
})

test('a missing or empty tree leaves the sidebar catalog as it was', () => {
  const input = catalog()
  for (const view of [null, undefined, {}, { roots: [], archived: [], total: 0 }, { settings: {}, tree: null }]) {
    const before = JSON.stringify(input)
    const result = apply(input, view)
    assert.equal(result.enabled, false)
    assert.deepEqual(result.archivedIds, [])
    assert.deepEqual(result.foldedChildren, [])
    assert.deepEqual(result.sessions.ids, input.ids)
    assert.equal(JSON.stringify(input), before)
  }
  assert.notEqual(apply(input, null).sessions, input, 'returns a detached catalog')
})

// The settings section is another agent-client include; exercise its pure
// bounds and the configure payload through a tiny React stand-in.
const settingsFile = await readFile(new URL('../src/agent-client/host-settings.js', import.meta.url), 'utf8')
const settingsSection = settingsFile.slice(settingsFile.indexOf('  // Mirrors kode-bridge'), settingsFile.indexOf('  function SessionBehaviorSettings'))
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const settingsScope = vm.createContext({
  React: { Fragment: 'fragment' }, useState: initial => [initial, () => {}], h, Button: 'button', Switch: 'Switch',
  kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, name) => name in params ? String(params[name]) : m) : key,
})
vm.runInContext(`${settingsSection}\nglobalThis.__settings = { SESSION_LIFECYCLE_FIELDS, lifecycleNumber, SessionLifecycleSettings }`, settingsScope)
const { SESSION_LIFECYCLE_FIELDS, lifecycleNumber, SessionLifecycleSettings } = settingsScope.__settings
const visit = (value, out = []) => { if (!value || typeof value !== 'object') return out; out.push(value); for (const child of value.children ?? []) visit(child, out); return out }

test('general settings edit all five lifecycle fields with bounded defaults', () => {
  const calls = []
  const update = body => { calls.push(body); return Promise.resolve({}) }
  const nodes = visit(SessionLifecycleSettings({ data: { settings: { session_lifecycle_enabled: false } }, busy: false, update }))
  const lifecycleSwitch = nodes.find(item => item.type === 'Switch')
  assert.ok(lifecycleSwitch, 'renders DSH Switch for session_lifecycle_enabled')
  assert.equal(lifecycleSwitch.props.checked, false)
  lifecycleSwitch.props.onChange(true)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ action: 'configure', settings: { session_lifecycle_enabled: true } }])
  const inputs = nodes.filter(item => item.type === 'input')
  assert.deepEqual(inputs.map(input => [input.props.type, input.props.value, input.props.min, input.props.max]), [
    ['number', 1440, 1, 10080],
    ['number', 30, 1, 3650],
    ['number', 10, 1, 64],
    ['number', 7, 1, 3650],
  ])
  const fields = Array.from(SESSION_LIFECYCLE_FIELDS, field => field.key)
  assert.deepEqual(fields, ['session_idle_minutes', 'session_archive_retention_days', 'session_max_children', 'session_recent_days'])
  for (const field of SESSION_LIFECYCLE_FIELDS) {
    assert.equal(lifecycleNumber(field, String(field.min)), field.min)
    assert.equal(lifecycleNumber(field, String(field.max)), field.max)
    assert.equal(lifecycleNumber(field, String(field.max + 1)), null)
    assert.equal(lifecycleNumber(field, '0'), null)
    assert.equal(lifecycleNumber(field, '12.5'), null)
    assert.equal(lifecycleNumber(field, 'oops'), null)
  }
  const forms = nodes.filter(item => item.type === 'form')
  assert.equal(forms.length, 4)
  forms[0].props.onSubmit({ preventDefault() {} })
  assert.deepEqual(JSON.parse(JSON.stringify([calls.at(-1)])), [{ action: 'configure', settings: { session_idle_minutes: 1440 } }])
})

// Host-owner proxy tests, in the same mock style as the integrations GET test.
function proxy(backend, principal = 'owner') {
  const routes = []
  const dispose = registerIntegrationApi({
    webServer: { register: route => { routes.push(route); return () => { route.disposed = true } } },
    connection: { admit: () => ({ peer: { principal: { kind: principal } } }) },
  }, { call: backend })
  return { routes, handler: path => routes.find(route => route.path === path).handler, dispose }
}
const request = (method, body) => { const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]); req.method = method; return req }
const response = () => ({ setHeader() {}, end(value) { this.body = JSON.parse(value) } })

test('the lifecycle proxy forwards GET to the shared backend view', async () => {
  const calls = []
  const view = { settings: {}, policy: {}, plan: { counts: {}, actions: [] }, tree: tree() }
  const { routes, handler } = proxy(async (path, body) => { calls.push([path, body]); return view })
  assert.deepEqual(routes.map(route => route.path), ['/api/kode/session-lifecycle', '/api/kode/integrations'])
  const res = response()
  await handler('/api/kode/session-lifecycle')(request('GET'), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.tree.roots.map(root => root.id), ['kode:runtime:gui:42', 'kode:runtime:gui:44'])
  assert.deepEqual(calls, [['/api/v1/messaging/session-lifecycle', undefined]])
})

test('sidebar GET requests only the tree and supports older bridges', async () => {
  const calls = []
  let oldBridge = false
  const { handler } = proxy(async path => {
    calls.push(path)
    if (path.endsWith('/tree') && oldBridge) throw Object.assign(new Error('gone'), { status: 404 })
    return { tree: tree() }
  })
  for (const legacy of [false, true]) {
    oldBridge = legacy
    const req = request('GET'), res = response()
    req.url = '/api/kode/session-lifecycle?view=tree'
    await handler('/api/kode/session-lifecycle')(req, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { tree: tree() })
  }
  assert.deepEqual(calls, [
    '/api/v1/messaging/session-lifecycle/tree',
    '/api/v1/messaging/session-lifecycle/tree',
    '/api/v1/messaging/session-lifecycle',
  ])
})

test('POST previews by default and requires an explicit purge', async () => {
  const calls = []
  const { handler } = proxy(async (path, body) => { calls.push([path, body]); return { plan: { counts: {} } } })
  for (const [input, expected] of [
    [{}, { apply: false, purge: false }],
    [{ apply: false, purge: false }, { apply: false, purge: false }],
    [{ apply: true }, { apply: true, purge: false }],
    [{ apply: true, purge: true }, { apply: true, purge: true }],
    [{ apply: true, purge: true, release: true, cleanup_worktrees: true, settings: { x: 1 } }, { apply: true, purge: true }],
    [{ apply: false, node: 'remote-node' }, { apply: false, purge: false, node: 'remote-node' }],
  ]) {
    const res = response()
    await handler('/api/kode/session-lifecycle')(request('POST', input), res)
    assert.equal(res.statusCode, 200)
  }
  assert.deepEqual(calls.map(([, body]) => body), [
    { apply: false, purge: false },
    { apply: false, purge: false },
    { apply: true, purge: false },
    { apply: true, purge: true },
    { apply: true, purge: true },
    { apply: false, purge: false, node: 'remote-node' },
  ])
  assert.ok(calls.every(([path]) => path === '/api/v1/messaging/session-lifecycle'))
})

test('the lifecycle proxy keeps owner authentication, methods and old-service errors', async () => {
  const guest = proxy(async () => ({}), 'guest'), res = response()
  await guest.handler('/api/kode/session-lifecycle')(request('GET'), res)
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, { error: 'Host owner required' })
  const denied = response()
  await guest.handler('/api/kode/session-lifecycle')(request('POST', { apply: true, purge: true }), denied)
  assert.equal(denied.statusCode, 403)
  const { handler, routes, dispose } = proxy(async () => { throw Object.assign(new Error('gone'), { status: 404 }) })
  const missing = response()
  await handler('/api/kode/session-lifecycle')(request('GET'), missing)
  assert.equal(missing.statusCode, 503)
  assert.equal(missing.body.code, 'KODE_SERVICE_UPDATE_REQUIRED')
  const method = response()
  await handler('/api/kode/session-lifecycle')(request('DELETE'), method)
  assert.equal(method.statusCode, 405)
  dispose()
  assert.ok(routes.every(route => route.disposed))
})

test('the client bundle includes the shared tree helper', async () => {
  const entry = await readFile(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  const source = await readAgentClientSource()
  assert.match(entry, /\/\/ @include session-lifecycle-tree\.js/)
  assert.match(source, /function applyLifecycleTree\(catalog, tree, archivedFilter = 'default'\)/)
  assert.match(source, /applyLifecycleTree\(merged\.sessions, lifecycleTree, archivedFilter\)/)
  assert.doesNotMatch(source, /kode-lifecycle-archived|LIFECYCLE_ARCHIVED_GROUP|lifecycleLocalId/, 'the archived pseudo-workspace is gone')
  assert.match(source, /'\/api\/kode\/session-lifecycle\?view=tree'/)
  assert.match(source, /const SESSION_LIFECYCLE_FIELDS/)
})

test('workspace sidebar folds descendants only when their root has an entry', () => {
  const children = [
    { id: 'child', parent_session_id: 'main' },
    { id: 'grandchild', parent_session_id: 'child' },
    { id: 'other', parent_session_id: 'missing' },
  ]
  const groups = workspaceChildSessions({ ids: ['main', 'child', 'grandchild', 'other'] }, children)
  assert.equal(groups.size, 1)
  assert.deepEqual(Array.from(groups.get('main')), children.slice(0, 2))
})
