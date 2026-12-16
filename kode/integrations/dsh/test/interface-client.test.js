import test from 'node:test'
import assert from 'node:assert/strict'
import { installInterfacePreferences } from '../packages/transport/interface.js'

const endpoint = '/api/kode/interface-preferences'

function harness({ stored = null, remote = null, failing = false } = {}) {
  let value = stored, cleanup
  const listeners = new Map(), requests = [], notifications = []
  const env = {
    localStorage: { getItem: () => value ?? null, setItem: (_key, next) => { value = next } },
    window: {
      addEventListener: (type, fn) => { listeners.set(type, fn) },
      removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type) },
      kodeHost: { request: (action, params) => { notifications.push({ action, params }); return Promise.resolve() } },
    },
    fetch: async (path, options) => {
      requests.push({ path, options })
      if (failing) throw new Error('offline')
      if (options?.method === 'PUT') return { ok: true, json: async () => JSON.parse(options.body) }
      return remote === null ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, json: async () => remote }
    },
  }
  const ctx = { provide(name, service) { this[name] = service }, effect(fn) { cleanup = fn() } }
  const service = installInterfacePreferences(ctx, env)
  return {
    service, env, requests, notifications,
    get stored() { return value },
    focus: () => listeners.get('focus')?.(),
    cleanup: () => cleanup(),
    get listenerCount() { return listeners.size },
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('remote preferences hydrate localStorage, subscribers and the kode.app host', async () => {
  const h = harness({ remote: { tokenIsland: false, tokenPeriod: 'month' } })
  assert.deepEqual(h.service.getSnapshot(), { tokenIsland: true, tokenPeriod: 'today' }, 'first paint stays synchronous from localStorage')
  let updates = 0
  h.service.subscribe(() => updates++)
  await settle(); await settle()
  assert.equal(h.requests[0].path, endpoint)
  assert.equal(h.requests[0].options.credentials, 'same-origin')
  assert.equal(h.requests[0].options.method, undefined, 'hydration is a plain GET')
  assert.deepEqual(h.service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'month' })
  assert.deepEqual(JSON.parse(h.stored), { tokenIsland: false, tokenPeriod: 'month' })
  assert.equal(updates, 1)
  assert.deepEqual(h.notifications.at(-1), { action: 'interface-preferences-changed', params: { tokenIsland: false, tokenPeriod: 'month' } })
  h.cleanup()
})

test('local updates notify the host synchronously and persist to the shared workbench', () => {
  const h = harness()
  h.service.update({ tokenIsland: false, tokenPeriod: 'all' })
  assert.deepEqual(h.service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'all' })
  assert.deepEqual(JSON.parse(h.stored), { tokenIsland: false, tokenPeriod: 'all' })
  assert.deepEqual(h.notifications.at(-1), { action: 'interface-preferences-changed', params: { tokenIsland: false, tokenPeriod: 'all' } })
  const put = h.requests.at(-1)
  assert.equal(put.path, endpoint)
  assert.equal(put.options.method, 'PUT')
  assert.equal(put.options.credentials, 'same-origin')
  assert.equal(put.options.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(put.options.body), { tokenIsland: false, tokenPeriod: 'all' })
  h.cleanup()
})

test('window focus refreshes remote state and invalid or failing responses keep the local snapshot', async () => {
  const h = harness({ stored: '{"tokenIsland":true,"tokenPeriod":"month"}', remote: { tokenIsland: true, tokenPeriod: 'bad' } })
  await settle(); await settle()
  assert.deepEqual(h.service.getSnapshot(), { tokenIsland: true, tokenPeriod: 'month' }, 'an invalid remote payload never overrides a valid local snapshot')
  assert.equal(h.notifications.length, 0)
  const before = h.requests.length
  h.focus(); await settle(); await settle()
  assert.equal(h.requests.length, before + 1, 'focusing the window re-reads the shared preference')
  h.cleanup()
  assert.equal(h.listenerCount, 0, 'focus and storage listeners are both released')

  const offline = harness({ stored: '{"tokenIsland":false}', failing: true })
  await settle(); await settle()
  assert.deepEqual(offline.service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'today' })
  assert.equal(offline.notifications.length, 0)
  offline.service.update({ tokenPeriod: 'follow' })
  assert.deepEqual(offline.service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'follow' })
  offline.cleanup()
})

test('invalid patches are rejected before any local, host or remote write', async () => {
  const h = harness()
  await settle(); await settle()
  const before = h.requests.length
  assert.throws(() => h.service.update({ tokenIsland: 'false' }), /无效/)
  assert.throws(() => h.service.update({ tokenPeriod: 'weekly' }), /无效/)
  assert.throws(() => h.service.update({ tokenMetric: 'usd' }), /无效/)
  assert.throws(() => h.service.update({ quotaMode: 'manual' }), /无效/)
  assert.throws(() => h.service.update({ autoIncludeNew: 'yes' }), /无效/)
  assert.throws(() => h.service.update({ excluded: 'codex' }), /无效/)
  assert.throws(() => h.service.update({ included: [123] }), /无效/)
  assert.throws(() => h.service.update({ avatarBackground: 'video' }), /无效/)
  assert.deepEqual(h.service.getSnapshot(), { tokenIsland: true, tokenPeriod: 'today' })
  assert.equal(h.notifications.length, 0)
  assert.equal(h.requests.length, before, 'a rejected patch issues no PUT')
  h.cleanup()
})

test('notch CLI filter and tokenMetric fields round-trip through localStorage, host and remote PUT', async () => {
  const h = harness({
    remote: {
      tokenIsland: true,
      tokenPeriod: 'month',
      tokenMetric: 'tokens_cost',
      quotaMode: 'custom',
      autoIncludeNew: false,
      excluded: ['cursor'],
      included: ['claude', 'antigravity'],
    },
  })
  await settle(); await settle()
  assert.deepEqual(h.service.getSnapshot(), {
    tokenIsland: true,
    tokenPeriod: 'month',
    tokenMetric: 'tokens_cost',
    quotaMode: 'custom',
    autoIncludeNew: false,
    excluded: ['cursor'],
    included: ['claude', 'antigravity'],
  })
  h.service.update({ tokenMetric: 'cost', quotaMode: 'custom', autoIncludeNew: true, excluded: ['agy', 'cursor', 'antigravity'] })
  assert.deepEqual(h.service.getSnapshot().excluded, ['antigravity', 'cursor'])
  assert.equal(h.service.getSnapshot().tokenMetric, 'cost')
  assert.equal(h.service.getSnapshot().autoIncludeNew, true)
  const putBody = JSON.parse(h.requests.at(-1).options.body)
  assert.deepEqual(putBody.excluded, ['antigravity', 'cursor'])
  assert.equal(putBody.tokenMetric, 'cost')
  h.cleanup()
})

test('avatarBackground survives port change via remote GET/PUT and window focus refresh', async () => {
  let remoteState = { tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }
  const first = harness({ stored: null, remote: remoteState })
  assert.equal(first.service.getSnapshot().avatarBackground, undefined, 'fresh --port 0 origin starts without localStorage')
  let updates = 0
  first.service.subscribe(() => updates++)
  await settle(); await settle()
  assert.equal(first.service.getSnapshot().avatarBackground, 'motion', 'remote GET hydrates avatarBackground across port changes')
  assert.equal(JSON.parse(first.stored).avatarBackground, 'motion')
  assert.equal(updates, 1)

  first.service.update({ avatarBackground: 'off' })
  assert.equal(first.service.getSnapshot().avatarBackground, 'off')
  const put = first.requests.at(-1)
  assert.equal(put.options.method, 'PUT')
  assert.equal(JSON.parse(put.options.body).avatarBackground, 'off')
  assert.equal(updates, 2)

  // Another window updates the shared backend back to motion; focusing refreshes it.
  remoteState.avatarBackground = 'motion'
  first.focus(); await settle(); await settle()
  assert.equal(first.service.getSnapshot().avatarBackground, 'motion')
  assert.equal(updates, 3)
  first.cleanup()
})

test('cold-start 404/503 and network errors retry with backoff and hydrate avatarBackground without focus, while refresh() triggers immediate re-pull', async () => {
  let stored = null, cleanup
  const listeners = new Map()
  const responses = [
    () => ({ ok: false, status: 404, json: async () => ({}) }),
    () => ({ ok: false, status: 503, json: async () => ({}) }),
    () => { throw new Error('ECONNREFUSED') },
    () => ({ ok: true, status: 200, json: async () => ({ tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }) }),
  ]
  let calls = 0
  const env = {
    localStorage: { getItem: () => stored, setItem: (_key, next) => { stored = next } },
    window: {
      addEventListener: (type, fn) => { listeners.set(type, fn) },
      removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type) },
    },
    fetch: async () => {
      calls += 1
      const next = responses.shift()
      return next ? next() : { ok: true, status: 200, json: async () => ({ tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }) }
    },
  }
  const ctx = { provide(name, service) { this[name] = service }, effect(fn) { cleanup = fn() } }
  const service = installInterfacePreferences(ctx, env, { retryDelays: [10, 15, 20] })
  assert.equal(service.getSnapshot().avatarBackground, undefined)

  // Wait for bounded backoff retries to exhaust failures and hit the 200 response.
  const deadline = Date.now() + 2000
  while (service.getSnapshot().avatarBackground !== 'motion' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(calls, 4, 'retried after 404, 503, and network error until 200 succeeded')
  assert.equal(service.getSnapshot().avatarBackground, 'motion')
  assert.equal(JSON.parse(stored).avatarBackground, 'motion')

  // Explicit refresh() re-pulls immediately without waiting for focus.
  responses.push(() => ({ ok: true, status: 200, json: async () => ({ tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'still' }) }))
  const ok = await service.refresh()
  assert.equal(ok, true)
  assert.equal(service.getSnapshot().avatarBackground, 'still')
  cleanup()
})

test('local update during an in-flight pull is never overwritten by stale remote response', async () => {
  let stored = null, cleanup, resolveFirst
  const env = {
    localStorage: { getItem: () => stored, setItem: (_key, next) => { stored = next } },
    window: { addEventListener() {}, removeEventListener() {} },
    fetch: async (_path, options) => {
      if (options?.method === 'PUT') return { ok: true, status: 200, json: async () => JSON.parse(options.body) }
      return await new Promise(resolve => { resolveFirst = resolve })
    },
  }
  const ctx = { provide(name, service) { this[name] = service }, effect(fn) { cleanup = fn() } }
  const service = installInterfacePreferences(ctx, env, { retryDelays: [10] })
  await settle()
  service.update({ avatarBackground: 'off' })
  assert.equal(service.getSnapshot().avatarBackground, 'off')
  resolveFirst({ ok: true, status: 200, json: async () => ({ tokenIsland: true, tokenPeriod: 'today', avatarBackground: 'motion' }) })
  await settle(); await settle()
  assert.equal(service.getSnapshot().avatarBackground, 'off', 'stale pre-update pull must not revert newer local update')
  cleanup()
})
