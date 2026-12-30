import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { WebSocket } from 'ws'
import { startBrowserCdpProxy } from '../browser-cdp-proxy.mjs'

async function fixture(t, options = {}) {
  const calls = []
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => 'https://example.com/',
    getTitle: () => 'Example',
    isDestroyed: () => false,
    focus: () => calls.push(['focus']),
    debugger: Object.assign(new EventEmitter(), {
      attach: version => calls.push(['attach', version]),
      detach: () => calls.push(['detach']),
      sendCommand: async (...args) => {
        calls.push(args)
        return { forwarded: args[0] }
      },
    }),
  })
  const proxy = await startBrowserCdpProxy(contents, {
    validateUrl(raw) {
      const url = new URL(raw)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          url.origin === 'https://app.example') throw new Error('Forbidden URL')
      return url.href
    },
    ...options,
  })
  t.after(proxy.stop)
  return { contents, calls, proxy, ...proxy.endpoint }
}

async function rejectUpgrade(url, options) {
  const ws = new WebSocket(url, options)
  await assert.rejects(once(ws, 'open'), /403/)
}

async function connect(url) {
  const ws = new WebSocket(url)
  const pending = new Map()
  const events = new EventEmitter()
  ws.on('message', raw => {
    const message = JSON.parse(raw)
    if (message.id === undefined) events.emit(message.method, message)
    else pending.get(message.id)?.(message)
  })
  await once(ws, 'open')
  let id = 0
  return {
    ws, events,
    request(method, params, sessionId) {
      const request = { id: ++id, method, params, sessionId }
      return new Promise(resolve => {
        pending.set(id, resolve)
        ws.send(JSON.stringify(request))
      }).finally(() => pending.delete(request.id))
    },
  }
}

test('accepts a single upgrade with the exact token and no Origin', async t => {
  const stopped = new EventEmitter()
  const { proxy, wsUrl, calls } = await fixture(t, { onStop: () => stopped.emit('stop') })
  const url = new URL(wsUrl)
  assert.equal(url.hostname, '127.0.0.1')
  await rejectUpgrade(url.origin)
  await rejectUpgrade(url.origin + '/' + '0'.repeat(64))
  await rejectUpgrade(wsUrl, { origin: 'https://example.com' })
  await rejectUpgrade(wsUrl, { headers: { Origin: '' } })
  const { ws } = await connect(wsUrl)
  assert.equal(proxy.endpoint, null)
  await rejectUpgrade(wsUrl)
  const closed = Promise.all([once(ws, 'close'), once(stopped, 'stop')])
  ws.close()
  await closed
  assert.deepEqual(calls, [['attach', '1.3'], ['detach']])
})

test('scopes discovery, attach, page commands and events to one synthetic session', async t => {
  const { contents, calls, wsUrl, targetId } = await fixture(t)
  const { request, events } = await connect(wsUrl)
  const { result } = await request('Target.getTargets')
  assert.deepEqual(result.targetInfos.map(target => target.targetId), [targetId])
  assert.equal((await request('Target.getTargetInfo', { targetId })).result.targetInfo.type, 'page')
  assert.deepEqual((await request('Target.getBrowserContexts')).result, { browserContextIds: [] })
  const created = once(events, 'Target.targetCreated')
  await request('Target.setDiscoverTargets', { discover: true })
  assert.equal((await created)[0].params.targetInfo.targetId, targetId)
  assert.ok((await request('Target.getTargetInfo', { targetId: 'other' })).error)
  assert.ok((await request('Target.attachToTarget', { targetId: 'other', flatten: true })).error)
  assert.ok((await request('Target.createBrowserContext')).error)
  const { sessionId } = (await request('Target.attachToTarget', { targetId, flatten: true })).result
  assert.ok((await request('Runtime.enable')).error)
  assert.ok((await request('Runtime.enable', {}, 'other')).error)
  assert.ok((await request('Network.getResponseBody', { requestId: 'valid' }, sessionId)).error)
  assert.equal(calls.some(([method]) => method === 'Network.getResponseBody'), false)
  assert.deepEqual((await request('Target.setAutoAttach', { autoAttach: true, flatten: true }, sessionId)).result, {})
  for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable']) {
    const response = await request(method, {}, sessionId)
    assert.equal(response.sessionId, sessionId)
    assert.equal(response.result.forwarded, method)
  }
  assert.equal((await request('Browser.getVersion')).result.forwarded, 'Browser.getVersion')
  assert.deepEqual((await request('Target.activateTarget', { targetId })).result, {})
  assert.deepEqual(calls.at(-1), ['focus'])
  const forwarded = once(events, 'Network.requestWillBeSent')
  contents.debugger.emit('message', {}, 'Network.requestWillBeSent', { requestId: 'nested' }, 'other')
  contents.debugger.emit('message', {}, 'Network.requestWillBeSent', { requestId: 'valid' })
  assert.deepEqual((await forwarded)[0], {
    method: 'Network.requestWillBeSent', params: { requestId: 'valid' }, sessionId,
  })
  const detached = once(events, 'Target.detachedFromTarget')
  await request('Target.detachFromTarget', { sessionId })
  assert.equal((await detached)[0].params.sessionId, sessionId)
  assert.ok((await request('Runtime.enable', {}, sessionId)).error)
})

test('blocks privileged, credentialed and cross-target navigation', async t => {
  const { contents, calls, wsUrl, targetId } = await fixture(t)
  const { request } = await connect(wsUrl)
  const { sessionId } = (await request('Target.attachToTarget', { targetId, flatten: true })).result
  for (const url of ['kode-app://dsh', 'https://app.example/path', 'file:///tmp/a', 'chrome://settings', 'https://a:b@example.com']) {
    assert.ok((await request('Page.navigate', { url }, sessionId)).error)
    assert.ok((await request('Target.createTarget', { url })).error)
    let prevented = false
    contents.emit('will-frame-navigate', { url, isMainFrame: false, preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
  }
  assert.ok((await request('Target.createTarget', { url: 'https://example.com' })).error)
  assert.ok((await request('Page.navigateToHistoryEntry', { entryId: 1 }, sessionId)).error)
  assert.deepEqual(calls, [['attach', '1.3']])
  await request('Page.navigate', { url: 'https://example.com', referrer: 'https://app.example' }, sessionId)
  assert.deepEqual(calls.at(-1), ['Page.navigate', { url: 'https://example.com/' }])
})

for (const trigger of ['stop', 'destroyed', 'detach', 'idle']) {
  test('cleans up resources on ' + trigger, async t => {
    const { wsUrl, proxy, contents, calls } = await fixture(t, { idleMs: 100 })
    const { ws } = await connect(wsUrl)
    const closed = once(ws, 'close')
    if (trigger === 'stop') proxy.stop()
    if (trigger === 'destroyed') contents.emit('destroyed')
    if (trigger === 'detach') contents.debugger.emit('detach')
    await closed
    proxy.stop()
    assert.equal(proxy.endpoint, null)
    assert.equal(contents.debugger.listenerCount('message'), 0)
    assert.equal(contents.listenerCount('destroyed'), 0)
    assert.equal(calls.filter(([method]) => method === 'detach').length, trigger === 'detach' ? 0 : 1)
    await assert.rejects(once(new WebSocket(wsUrl), 'open'), /ECONNREFUSED/)
  })
}

test('frame navigation and redirects allow safe subframe URLs while protecting privileged destinations', async t => {
  const { contents } = await fixture(t)
  const prevented = (event, url, isMainFrame) => {
    let blocked = false
    contents.emit(event, { url, isMainFrame, preventDefault: () => { blocked = true } })
    return blocked
  }
  for (const event of ['will-frame-navigate', 'will-redirect']) {
    for (const url of ['about:blank', 'about:srcdoc', 'data:text/html,hello', 'blob:https://example.com/id', 'blob:null/id']) {
      assert.equal(prevented(event, url, false), false, url)
      assert.equal(prevented(event, url, true), true, url)
    }
    for (const url of ['file:///tmp/a', 'chrome://settings', 'kode-app://gui', 'https://u:p@example.com',
      'https://app.example/frame', 'blob:https://app.example/id', 'blob:https://u:p@example.com/id']) {
      assert.equal(prevented(event, url, false), true, url)
      assert.equal(prevented(event, url, true), true, url)
    }
    assert.equal(prevented(event, 'https://example.com/frame', false), false)
  }
})
