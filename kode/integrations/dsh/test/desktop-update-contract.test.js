import test from 'node:test'
import assert from 'node:assert/strict'
import { desktopUpdateProgress, desktopUpdateState } from '../src/desktop-update-contract.mjs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

test('DSH uses the same update state normalizer as the desktop GUI', async () => {
  const source = await readAgentClientSource()
  assert.ok(source.includes(desktopUpdateState.toString()))
  for (const phase of ['idle', 'checking', 'downloading', 'installing', 'installed']) {
    const update = { version: '0.4.0', manual: true, manualReason: 'missing-feed', releaseNotes: 'Changes in this release' }
    const state = desktopUpdateState({
      phase, update: { ...update, id: 'private', close() {} },
      currentVersion: '0.3.0', pendingVersion: '0.4.0',
      downloaded: 25, contentLength: 100, error: 'failed',
      beta: true, checked: true, unavailable: true,
    })
    assert.deepEqual(state, {
      phase, update, currentVersion: '0.3.0', pendingVersion: '0.4.0',
      downloaded: 25, contentLength: 100, error: 'failed',
      beta: true, checked: true, unavailable: true,
    })
    assert.deepEqual(desktopUpdateState(state), state)
  }
})

test('missing and malformed fields have consistent defaults', () => {
  assert.deepEqual(desktopUpdateState(), {
    phase: 'idle', update: null, currentVersion: '', pendingVersion: null,
    downloaded: 0, contentLength: null, error: '',
    beta: false, checked: false, unavailable: false,
  })
  assert.deepEqual(desktopUpdateState({ phase: 'unknown', downloaded: -5, contentLength: Infinity, update: {} }), desktopUpdateState())
  assert.deepEqual(desktopUpdateProgress({ transferred: 25, total: 100 }), { downloaded: 25, contentLength: 100 })
  assert.deepEqual(desktopUpdateProgress({ downloaded: 25 }), { downloaded: 25, contentLength: null })
})

test('release notes are bounded, normalized from installer metadata and stable across views', () => {
  const body = 'a'.repeat(7999) + ' more notes'
  const state = desktopUpdateState({ update: { version: '2.0.0', body } })
  assert.equal(state.update.releaseNotes.length, 7999)
  assert.deepEqual(desktopUpdateState(state), state)
})
