import { readSection } from '../scripts/client-section.js'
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

/** The pure status helpers live between the avatar rank table and the portal component. */
function stateScope() {
  const scope = { kodeT: text => text }
  vm.runInNewContext(source.slice(source.indexOf('  const avatarStateRank'), source.indexOf('  function SessionStatusAvatars')), scope)
  return scope
}

test('an idle parent with a working child becomes delegating; a busy parent keeps its own state', () => {
  const { delegatingParentIds, sessionStateMap } = stateScope()
  const rows = { parent: {}, child: {}, grandchild: {}, busyParent: {}, idle: {} }
  const statuses = new Map([
    ['parent', { running: false }],
    ['child', { running: true }],
    ['grandchild', { running: false }],
    ['busyParent', { running: true }],
    ['idle', { running: false }],
  ])
  const links = [
    { parent: 'parent', child: 'child' },
    { parent: 'child', child: 'grandchild' },
    { parent: 'busyParent', child: 'child' },
    { parent: 'parent', child: 'parent' },
    { parent: '', child: 'child' },
  ]
  assert.deepEqual([...delegatingParentIds(rows, statuses, links)], ['parent'], 'only the idle parent of a working child')
  const states = sessionStateMap(rows, statuses, delegatingParentIds(rows, statuses, links))
  assert.equal(states.get('parent'), 'delegating')
  assert.equal(states.get('child'), 'ongoing')
  assert.equal(states.get('busyParent'), 'ongoing')
  assert.equal(states.has('grandchild'), false)
  assert.equal(states.has('idle'), false)
})

test('a child waiting on the user also marks its idle parent as delegating', () => {
  const { delegatingParentIds } = stateScope()
  const rows = { parent: {}, child: {} }
  const statuses = new Map([['parent', { running: false }], ['child', { running: false, pendingInteraction: { kind: 'approval' } }]])
  assert.deepEqual([...delegatingParentIds(rows, statuses, [{ parent: 'parent', child: 'child' }])], ['parent'])
})

test('a parent waiting on the user keeps awaiting instead of the orbit', () => {
  const { delegatingParentIds, sessionStateMap } = stateScope()
  const rows = { parent: {}, child: {} }
  const statuses = new Map([
    ['parent', { running: false, pendingInteraction: { kind: 'question' } }],
    ['child', { running: true }],
  ])
  const links = [{ parent: 'parent', child: 'child' }]
  assert.equal(delegatingParentIds(rows, statuses, links).size, 0, 'a parent that needs you never hides behind the orbit')
  assert.equal(sessionStateMap(rows, statuses, delegatingParentIds(rows, statuses, links)).get('parent'), 'awaiting')
})

test('missing rows and a missing status source never throw', () => {
  const { delegatingParentIds, sessionStateMap } = stateScope()
  assert.equal(delegatingParentIds(undefined, new Map(), [{ parent: 'p', child: 'c' }]).size, 0)
  assert.equal(sessionStateMap({ a: {} }, new Map(), undefined).size, 0)
  assert.equal(sessionStateMap({}, new Map(), new Set(['a'])).size, 0)
})

test('the overlay renders the delegating state and the sidebar dropped the static child count', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const targets = [{ id: 'parent', seat: {}, state: 'delegating' }, { id: 'child', seat: {}, state: 'ongoing' }]
  const scope = { React: { Fragment: 'fragment' }, h, AgentAvatar: 'avatar', createPortal: element => element, useState: () => [targets.splice(0), () => {}], useEffect: () => {} }
  vm.runInNewContext(source.slice(source.indexOf('  const avatarStateRank'), source.indexOf('  function FederatedWorkspaceBrowser')), scope)
  const tree = scope.SessionStatusAvatars({ root: { current: null }, rows: { parent: { agent: { type: 'codex' } }, child: { agent: { type: 'codex' } } } })
  assert.deepEqual(tree.children.map(overlay => overlay.children[0].children[0].props.status), ['delegating', 'running'])
  assert.doesNotMatch(source, /个会话'/, 'the row tail no longer prints a static child-session count')
  assert.doesNotMatch(source, /parentCss/, 'and no per-parent counter CSS is injected')
})

test('the delegating avatar state keeps the three native states intact', () => {
  const styles = readSection('styles.js')
  assert.doesNotMatch(styles, /@property --kode-aura-angle/, 'drops main-thread @property angle repaints in favor of GPU compositor spin')
  assert.match(styles, /\.kode-agent-avatar\[data-avatar-state=running\]\{[^}]*--kode-avatar-conic:conic-gradient\(from 0deg,rgba\(59,113,232,0\.380\) 0\.0deg,[^}]*180\.0deg,[^}]*360\.0deg\)\}/, 'light cobalt blue 180° point-symmetric conic')
  assert.match(styles, /\.kode-agent-avatar\[data-avatar-state=delegating\]\{--kode-avatar-ring:#7c3aed[^}]*--kode-avatar-conic:conic-gradient\(from 0deg,rgba\(124,58,237,0\.380\) 0\.0deg,[^}]*180\.0deg,[^}]*360\.0deg\)\}/, 'light iris violet 180° point-symmetric conic')
  assert.match(styles, /body\[data-ds-dark-theme\] \.kode-agent-avatar\[data-avatar-state=delegating\]\{--kode-avatar-ring:#a78bfa[^}]*--kode-avatar-conic:conic-gradient\(from 0deg,rgba\(167,139,250,0\.380\) 0\.0deg,[^}]*180\.0deg,[^}]*360\.0deg\)\}/, 'dark iris violet 180° point-symmetric conic')
  assert.match(styles, /\.kode-agent-avatar:is\(\[data-avatar-state=running\],\[data-avatar-state=delegating\]\)>\.kode-agent-avatar-face::before\{background:var\(--kode-avatar-conic\);will-change:transform;animation:kode-aura-gpu-spin 2990ms linear infinite\}/, 'GPU point-symmetric conic spin for running & delegating')
  assert.match(styles, /\[data-avatar-state=delegating\]>\.kode-agent-avatar-dot::before\{[^}]*background:var\(--kode-avatar-core\);animation:kode-avatar-core-pulse/, 'a rhythmic double-core target dot')
  assert.match(styles, /@media\(prefers-reduced-motion:reduce\)\{[\s\S]*?\.kode-agent-avatar:is\(\[data-avatar-state=running\],\[data-avatar-state=delegating\]\)>\.kode-agent-avatar-face::before\{will-change:auto;opacity:\.95\}/, 'reduced motion stops spin and retains crisp static point-symmetric conic ring')
  // All active states notch the face ring and awaiting preserves dashed stroke.
  assert.match(styles, /\.kode-agent-avatar:is\(\[data-avatar-state=running\],\[data-avatar-state=delegating\],\[data-avatar-state=awaiting\],\[data-avatar-state=done\]\)>\.kode-agent-avatar-face\{[^}]*-webkit-mask:var\(--kode-avatar-notch\);mask:var\(--kode-avatar-notch\)\}/)
  assert.match(styles, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face\{border-style:dashed\}/)
})
