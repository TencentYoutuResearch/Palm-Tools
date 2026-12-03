import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import * as navigation from '../packages/transport/navigation.js'

const source = (await readFile(new URL('../packages/transport/client-source.js', import.meta.url), 'utf8'))
  .replace(/^import .*$/gm, '').replace('export const', 'const').replace('export async function', 'async function')

async function fixture() {
  const calls = [], listeners = new Set(), disposers = []
  const read = Promise.withResolvers(), handshake = Promise.withResolvers()
  let currentGeneration = { id: 1 }
  const catalog = {
    list: { getSnapshot: () => ({ byId: { draft: { id: 'draft', retainedBy: { mainView: 1 } } } }) },
    async refresh() { calls.push('full session list') },
    handleSessionAdded(row) { calls.push('admit ' + row.sessionId) },
  }
  const services = {
    sessions: catalog, layout: { beginNavigation() {} },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'home' }] }) } },
    uiWorkspace: { clearMain() {}, openSession(id) { calls.push('open ' + id) }, openWorkspace(id) { calls.push('workspace ' + id) } },
  }
  const ctx = {
    connection: {
      generation: { getSnapshot: () => currentGeneration, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } },
      reconnect() {
        const publish = () => { currentGeneration = { id: currentGeneration.id + 1 }; for (const fn of listeners) fn() }
        if (services.kodeTransport.current === 'local') handshake.promise.then(publish)
        else publish()
      },
    },
    get: key => services[key], provide: (key, service) => { services[key] = service }, effect: setup => { disposers.push(setup()) },
  }
  const scope = {
    ...navigation, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    window: { location: new URL('https://dsh.local') },
    installInterfacePreferences() {}, waitForSessionService() {}, installConnection() {}, installSessionNotifications() {},
    requestAnimationFrame: queueMicrotask,
    waitForWorkspaceBaseline() { calls.push('workspace baseline') },
    showConnectionProgress() { calls.push('show progress'); return () => {} },
    fetch: async url => {
      if (url === '/api/kode/project-hosts') return { ok: true, json: async () => ({}) }
      calls.push('GET ' + url)
      return { ok: true, json: () => read.promise }
    },
  }
  await vm.runInNewContext(source + '\napply', scope)(ctx)
  await services.kodeTransport.select('ssh')
  calls.length = 0
  return { select: target => services.kodeTransport.select('local', target), calls, read, handshake,
    dispose() { for (const fn of disposers.reverse()) fn() } }
}

for (const explicit of [false, true]) test('warm return opens ' + (explicit ? 'the requested' : 'the previous') + ' local session', async () => {
  const f = await fixture(), id = explicit ? 'another' : 'draft'
  try {
    const pending = f.select(explicit ? { sessionId: id } : {})
    f.read.resolve({ summary: { sessionId: id } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(f.calls, ['GET /api/kode/native-sessions?summary=' + id])
    f.handshake.resolve()
    await pending
    assert.deepEqual(f.calls.slice(1), ['admit ' + id, 'open ' + id])
  } finally { f.dispose() }
})

for (const result of [{ summary: { sessionId: 'other' } }, { summary: { sessionId: 'draft' }, archived: true }]) {
  test('an ineligible remembered session falls back to the local workspace: ' + JSON.stringify(result), async () => {
    const f = await fixture()
    try {
      const pending = f.select({})
      f.read.resolve(result); f.handshake.resolve()
      await pending
      assert.deepEqual(f.calls.slice(1), ['workspace baseline', 'workspace home'])
    } finally { f.dispose() }
  })
}

test('cancelled local return never admits a late result', async () => {
  const f = await fixture(), pending = f.select({})
  f.handshake.resolve()
  await new Promise(resolve => setImmediate(resolve))
  f.dispose()
  f.read.resolve({ summary: { sessionId: 'draft' } })
  await assert.rejects(pending, /unplugged/)
  assert.ok(!f.calls.some(line => /^(admit|open|workspace )/.test(line)))
})
