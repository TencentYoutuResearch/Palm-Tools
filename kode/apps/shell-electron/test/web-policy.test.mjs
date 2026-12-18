import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { previewAllowed, requestMedia } from '../web-policy.mjs'

test('preview stays within the active DSH origin', () => {
  const owner = { extension: 'kode.new-ui', name: 'dsh', visible: true, origin: 'http://localhost:9000' }
  assert.ok(previewAllowed(owner, owner.origin + '/preview'))
  assert.ok(previewAllowed(owner, 'blob:' + owner.origin + '/uuid'))
  for (const url of ['file:///tmp/x', 'http://localhost:9001', 'javascript:alert(1)']) assert.ok(!previewAllowed(owner, url))
  assert.ok(!previewAllowed({ ...owner, blocked: true }, owner.origin))
})

test('media needs an explicit decision for the active secure page', async () => {
  const page = { owner: { visible: true }, view: { isVisible: () => true } }
  const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true, getURL: () => 'https://example.org/' })
  const ask = (prompt, extra) => requestMedia(page, wc, 'media', {
    isMainFrame: true, mediaTypes: ['video'], requestingUrl: wc.getURL(), ...extra,
  }, prompt)
  assert.equal(await ask(assert.fail, { isMainFrame: false }), false)
  assert.equal(await ask(assert.fail, { requestingUrl: 'https://other.example' }), false)
  assert.equal(await ask(() => ({ response: 0 })), false)
  assert.equal(await ask(() => ({ response: 1 })), true)
  assert.equal(await ask(() => { wc.emit('did-start-navigation'); return { response: 1 } }), false)
})
