/** Sidebar status overlay: the idle-parent / busy-child orbit, and the poll that feeds it. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')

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
  const styles = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
  assert.match(styles, /\.kode-agent-avatar\[data-avatar-state=delegating\]\{--kode-avatar-ring:#7c3aed/, 'light iris violet')
  assert.match(styles, /body\[data-ds-dark-theme\] \.kode-agent-avatar\[data-avatar-state=delegating\]\{--kode-avatar-ring:#a78bfa/, 'dark iris violet')
  assert.match(styles, /\[data-avatar-state=delegating\]>\.kode-agent-avatar-face::before\{[^}]*conic-gradient\(from 0deg,var\(--kode-avatar-ring\) 0deg 180deg,transparent 180deg 360deg\)/, 'a 180° orbit half ring')
  assert.match(styles, /\[data-avatar-state=delegating\]>\.kode-agent-avatar-dot::before\{[^}]*background:var\(--kode-avatar-core\)/, 'a double-core target dot')
  assert.match(styles, /@media\(prefers-reduced-motion:reduce\)\{[\s\S]*?\[data-avatar-state=delegating\]>\.kode-agent-avatar-face::before\{animation:none;background:conic-gradient\(from 135deg,var\(--kode-avatar-ring\) 0deg 180deg,transparent 180deg 360deg\)\}/, 'reduced motion degrades to a static arc')
  // The three original states keep their own rules, ring notch and animations.
  assert.match(styles, /\[data-avatar-state=running\]>\.kode-agent-avatar-face,\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face,\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-face\{[^}]*border-color:var\(--kode-avatar-ring\)/)
  assert.match(styles, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face\{border-style:dashed\}/)
})
