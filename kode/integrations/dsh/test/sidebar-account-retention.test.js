import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
const now = 1_800_000_000_000
const scope = vm.createContext({ Date: { now: () => now } })
vm.runInContext(source.slice(source.indexOf('  const foreignId ='), source.indexOf('  const cssString =')), scope)
const { workspacePreferenceActions, workspacePreferenceKeys } = scope
const special = ['', '__flat_session_order__']
const native = { phase: 'ready', state: 'idle', items: [{ workspaceId: 'archived-only' }, { workspaceId: 'native-new' }] }
const local = { id: 'local', status: 'online', workspaces: [{ id: 'archived-only' }, { id: 'empty' }] }
const remote = { id: 'ssh/m4', status: 'online', checkedAt: now, workspaces: [{ id: 'remote-folder' }] }
const directory = { current: 'local', settledHost: 'local', hosts: [local, remote], error: '' }

function preferences(expanded, sorted = []) {
  const state = {
    groupExpansion: Object.fromEntries(expanded.map(key => [key, true])),
    sessionOrderByAccount: Object.fromEntries(sorted.map(key => [key, ['b', 'a']])),
  }
  let calls = 0
  const actions = {
    setGroupExpanded() {},
    retainAccountKeys(keys) {
      calls++
      const keep = new Set(keys)
      for (const map of [state.groupExpansion, state.sessionOrderByAccount]) {
        for (const key of Object.keys(map)) if (!keep.has(key)) delete map[key]
      }
    },
  }
  function reconcile({ workspaces = native, catalog = directory, host = 'local', rendered = special } = {}) {
    const guarded = workspacePreferenceActions(actions, workspaces, catalog, host, workspacePreferenceKeys(state))
    assert.equal(guarded.setGroupExpanded, actions.setGroupExpanded)
    guarded.retainAccountKeys(rendered)
  }
  return { state, reconcile, calls: () => calls }
}

test('cold, failed or switching catalogs cannot erase native expansion and manual order', () => {
  const prefs = preferences(['archived-only'], ['remote-folder'])
  prefs.reconcile({ catalog: { current: 'local', hosts: [] } })
  prefs.reconcile({ catalog: { ...directory, error: 'unavailable' } })
  prefs.reconcile({ catalog: { ...directory, current: 'ssh/m4' } })
  prefs.reconcile({ catalog: { ...directory, settledHost: 'ssh/m4' } })
  prefs.reconcile({ host: null })
  prefs.reconcile({ workspaces: { ...native, phase: 'pending' } })
  prefs.reconcile({ workspaces: { ...native, state: 'loading' } })
  prefs.reconcile({ workspaces: { ...native, state: 'error' } })
  assert.equal(prefs.calls(), 0)
})

test('retain empty and filtered workspaces in both Host address forms and prune real removals once', () => {
  const remoteQualified = 'kode-host:ssh%2Fm4/remote-folder'
  const prefs = preferences(['archived-only', 'native-new', 'remote-folder', 'empty', 'deleted'],
    [...special, remoteQualified, 'kode-host:local/archived-only', 'kode-host-status:ssh%2Fm4', 'deleted'])
  prefs.reconcile()
  assert.deepEqual(Object.keys(prefs.state.groupExpansion), ['archived-only', 'native-new', 'remote-folder', 'empty'])
  assert.deepEqual(Object.keys(prefs.state.sessionOrderByAccount), [...special, remoteQualified, 'kode-host:local/archived-only', 'kode-host-status:ssh%2Fm4'])
  assert.deepEqual(prefs.state.sessionOrderByAccount[remoteQualified], ['b', 'a'])
  assert.equal(prefs.state.groupExpansion['archived-only'], true)
  prefs.reconcile()
  assert.equal(prefs.calls(), 1)
})

test('defer unknown bare and offline Host keys, prune unrelated qualified keys and finish on reconnect', () => {
  const remoteQualified = 'kode-host:ssh%2Fm4/absent'
  const prefs = preferences(['ambiguous', remoteQualified, 'kode-host:local/deleted', 'kode-host:forgotten/gone', 'kode-host-status:forgotten'])
  for (const status of ['connecting', 'offline']) {
    prefs.reconcile({ catalog: { ...directory, hosts: [local, { ...remote, status, workspaces: [] }] } })
    assert.deepEqual(Object.keys(prefs.state.groupExpansion), ['ambiguous', remoteQualified])
  }
  for (const checkedAt of [undefined, now - 10_000, now + 10_000]) {
    prefs.reconcile({ catalog: { ...directory, hosts: [local, { ...remote, checkedAt, workspaces: [] }] } })
    assert.deepEqual(Object.keys(prefs.state.groupExpansion), ['ambiguous', remoteQualified])
  }
  prefs.reconcile({ catalog: { ...directory, hosts: [local, { ...remote, workspaces: [{ id: 'ambiguous' }] }] } })
  assert.deepEqual(prefs.state.groupExpansion, { ambiguous: true })
})
