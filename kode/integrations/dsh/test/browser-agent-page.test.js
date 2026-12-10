import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { installSidebarBrowserAgent } from '../packages/browser/agent-page.js'
import { pageOperation } from '../packages/browser/agent-page-dom.js'

function observable(first) {
  let value = first
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    set(next) { value = next; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

test('sidebar polling owns its host and tab, discards old references, and stops when hidden', { timeout: 3000 }, async t => {
  const url = 'https://example.com/'
  const current = observable({ key: 'session-a' })
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'hidden'
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Browser agent must use the captured Kode host') })
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const calls = [], seenAgent = []
  let pendingPoll, resolveResult, cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(path, init, host) {
      assert.equal(path, '/api/kode/browser-agent')
      assert.equal(init.headers['x-kode-browser-agent'], '1')
      const body = JSON.parse(init.body)
      calls.push({ host, ...body })
      if (body.action === 'poll') {
        return new Promise((resolve, reject) => {
          const abort = () => { pendingPoll = undefined; reject(init.signal.reason) }
          init.signal.addEventListener('abort', abort, { once: true })
          pendingPoll = command => {
            init.signal.removeEventListener('abort', abort)
            resolve(Response.json({ command }))
          }
        })
      }
      if (body.action === 'result') resolveResult(body)
      return new Response(null, { status: 204 })
    },
  }
  let tab = { id: 'tab-a', kind: 'browser' }
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    active: () => tab,
    isExpanded: () => true,
  }
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent({ inject(names, install) { install(scope) }, sidebarRight }, () => ({ ok: true }))
  t.after(() => {
    cleanup()
    delete globalThis.document
    delete globalThis.location
  })
  let writeStarted, finishWrite, pressChanged = false
  const fakePage = name => ({ frame: {
    agentReady: true,
    getSnapshot: () => ({ target: { url }, loading: false }),
    agent(kind, data) {
      seenAgent.push({ name, kind, data })
      if (data.input?.action === 'snapshot') return { title: name, text: name, url, documentId: 42, elements: [{ label: 'Open', role: 'button', identity: 'button' }] }
      if (data.input?.action === 'type') return new Promise(resolve => { finishWrite = resolve; writeStarted() })
      if (kind === 'screenshot' || kind === 'key' && pressChanged) return { changed: true }
      return { ok: true }
    },
  } })
  const a = new AbortController(), b = new AbortController()
  bind('session-a', { tabId: 'tab-a', signal: a.signal }, fakePage('first page'))
  bind('session-a', { tabId: 'tab-b', signal: b.signal }, fakePage('second tab'))
  const send = async (request, expiresAt = Date.now() + 5000) => {
    while (!pendingPoll) await new Promise(resolve => setImmediate(resolve))
    const delivered = new Promise(resolve => { resolveResult = resolve })
    const poll = pendingPoll
    pendingPoll = undefined
    poll({ id: 'command-1', request, expiresAt })
    return delivered
  }
  assert.deepEqual(calls, [])
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  const snapshot = await send({ action: 'snapshot' })
  const ref = snapshot.result.elements[0].ref
  assert.equal(snapshot.result.title, 'first page')
  const click = await send({ action: 'click', ref })
  assert.deepEqual(click.result, { ok: true })
  assert.equal(seenAgent.at(-1).data.input.ref.snapshotId, seenAgent[0].data.input.snapshotId)

  a.abort()
  bind('session-a', { tabId: 'tab-a', signal: new AbortController().signal }, fakePage('reopened page'))
  assert.match((await send({ action: 'click', ref })).error, /new sidebar browser snapshot/)
  const reopened = (await send({ action: 'snapshot' })).result
  assert.equal(reopened.title, 'reopened page')
  const writing = new Promise(resolve => { writeStarted = resolve })
  const write = send({ action: 'type', text: 'origin tab' })
  await writing
  tab = { id: 'tab-b', kind: 'browser' }
  finishWrite({ ok: true })
  assert.match((await write).error, /tab changed/)
  assert.match((await send({ action: 'click', ref: reopened.elements[0].ref })).error, /new sidebar browser snapshot/)
  assert.equal((await send({ action: 'snapshot' })).result.title, 'second tab')
  assert.match((await send({ action: 'screenshot' })).error, /browser page changed/)
  pressChanged = true
  assert.match((await send({ action: 'press', key: 'Enter' })).error, /browser page changed/)
  assert.match((await send({ action: 'press', key: 'Enter' }, Date.now() - 1)).error, /expired/)

  const oldClient = calls[0].clientId
  hostState.set({ current: 'ssh-test', switching: true })
  assert.equal(calls.at(-1).action, 'release')
  assert.equal(calls.at(-1).host, 'local')
  assert.equal(calls.at(-1).clientId, oldClient)
  current.set({ key: 'session-b' })
  hostState.set({ current: 'ssh-test', switching: false })
  assert.equal(calls.at(-1).action, 'poll')
  assert.equal(calls.at(-1).host, 'ssh-test')
  assert.equal(calls.at(-1).sessionId, 'session-b')
  assert.notEqual(calls.at(-1).clientId, oldClient)
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls.at(-1).action, 'release')
  assert.equal(calls.at(-1).host, 'ssh-test')
})

test('fixed DOM operations select the original element after reorder and reject detached or stale references', () => {
  const events = []
  class Button {
    id = ''
    isConnected = true
    localName = 'button'
    innerText = 'Duplicate'
    constructor(key) { this.key = key }
    click() { events.push(this.key) }
    getAttribute() { return null }
    getClientRects() { return [{}] }
    closest() { return null }
    matches(selector) { return selector.startsWith('a[href]') }
    scrollIntoView() {}
    focus() {}
  }
  const first = new Button('first'), second = new Button('second')
  let elements = [first, second]
  const url = 'https://example.com/'
  const context = vm.createContext({
    location: { href: url }, performance: { timeOrigin: 53 }, HTMLElement: Button,
    window: {}, getComputedStyle: () => ({ visibility: 'visible' }), NodeFilter: { SHOW_ELEMENT: 1 },
    document: { body: {}, createTreeWalker: () => {
      const iterator = elements[Symbol.iterator]()
      return { nextNode: () => iterator.next().value }
    } },
  })
  const invoke = vm.runInContext('(' + pageOperation.toString() + ')', context)
  const snapshot = invoke({ action: 'snapshot', expected: { url }, snapshotId: 'first-snapshot' })
  const ref = { index: 0, identity: snapshot.elements[0].identity, snapshotId: 'first-snapshot' }
  elements = [second, first]
  assert.equal(invoke({ action: 'click', expected: { url, documentId: 53 }, ref }).ok, true)
  assert.deepEqual(events, ['first'])
  first.isConnected = false
  assert.equal(invoke({ action: 'click', expected: { url }, ref }).changed, true)
  invoke({ action: 'snapshot', expected: { url }, snapshotId: 'second-snapshot' })
  assert.equal(invoke({ action: 'click', expected: { url }, ref }).changed, true)
  assert.equal(invoke({ action: 'snapshot', expected: { url: 'https://wrong.example/' }, snapshotId: 'wrong' }).changed, true)
  assert.deepEqual(events, ['first'])
})

test('idle sessions without sidebar browser tabs do not hold long-poll connections', { timeout: 3000 }, async t => {
  const current = observable({ key: 'session-idle' })
  const statusStore = observable(new Map([['session-idle', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const calls = []
  let cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    fetch(_path, init) {
      const body = JSON.parse(init.body)
      calls.push(body.action)
      if (body.action === 'poll') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    },
  }
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent({ inject(_names, install) { install(scope) }, sidebarRight: {} }, () => ({ ok: true }))
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location })

  assert.deepEqual(calls, [], 'idle session with no sidebar browser tab must not poll')
  statusStore.set(new Map([['session-idle', { running: true }]]))
  assert.deepEqual(calls, ['poll'], 'running session connects immediately')
  statusStore.set(new Map([['session-idle', { running: false }]]))
  assert.deepEqual(calls, ['poll', 'release'], 'returning to idle releases the poll')

  const tab = new AbortController()
  bind('session-idle', { tabId: 'tab-1', signal: tab.signal }, { frame: {} })
  assert.deepEqual(calls, ['poll', 'release', 'poll'], 'opening a sidebar browser tab connects even when idle')
  tab.abort()
  assert.deepEqual(calls, ['poll', 'release', 'poll', 'release'], 'closing the sidebar browser tab releases when idle')
})
