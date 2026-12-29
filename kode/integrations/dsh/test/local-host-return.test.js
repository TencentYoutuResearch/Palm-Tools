import { archiveFolders } from '../packages/transport/desktop-files.js'
import { createModelCatalogReader } from '../packages/transport/model-catalog.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import * as navigation from '../packages/transport/navigation.js'

const source = (await readFile(new URL('../packages/transport/client-source.js', import.meta.url), 'utf8'))
  .replace(/^import .*$/gm, '').replace('export const', 'const').replace('export async function', 'async function')

async function fixture({ warm = false, archived = false, catalogError, uploadCarrier, modules } = {}) {
  const calls = [], uploads = [], listeners = new Set(), disposers = []
  let upload
  const read = Promise.withResolvers(), handshake = Promise.withResolvers()
  const sshRead = Promise.withResolvers(), sshHandshake = Promise.withResolvers()
  const catalogs = Promise.withResolvers()
  let currentGeneration = { id: 1 }
  let selected = true
  let refreshFailed = false
  const catalog = {
    list: { getSnapshot: () => ({ byId: { draft: { id: 'draft', retainedBy: selected ? { mainView: 1 } : {}, ...(warm ? { blank: false, cwd: '/work', updatedAt: 5 } : {}) } } }) },
    manager: { getListSnapshot: () => refreshFailed ? { state: 'error', error: { message: catalogError } } : { state: 'idle' } },
    async refresh() { calls.push('full session list'); await catalogs.promise; refreshFailed = Boolean(catalogError) },
    handleSessionAdded(row) { calls.push('admit ' + row.sessionId) },
  }
  const services = {
    sessions: catalog, layout: { beginNavigation() {} },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'home' }], archivedSessionIds: archived ? ['draft'] : [] }) } },
    uiWorkspace: { clearMain() {}, openSession(id) { calls.push('open ' + id) }, openWorkspace(id) { calls.push('workspace ' + id) } },
    ...(modules && { modules }),
  }
  const ctx = {
    connection: {
      generation: { getSnapshot: () => currentGeneration, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } },
      reconnect() {
        const publish = () => { currentGeneration = { id: currentGeneration.id + 1 }; for (const fn of listeners) fn() }
        if (services.kodeTransport.current === 'local') handshake.promise.then(publish)
        else sshHandshake.promise.then(publish)
      },
    },
    get: key => services[key], provide: (key, service) => { services[key] = service }, effect: setup => { disposers.push(setup()) },
  }
  const scope = {
    ...navigation, createModelCatalogReader, archiveFolders, URL, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout,
    window: { location: new URL('https://dsh.local') },
    ...(uploadCarrier && { __DSH_FILE_UPLOAD__: uploadCarrier }),
    installInterfacePreferences() {}, waitForSessionService() {}, installSessionNotifications() {},
    installConnection() { upload = scope.__DSH_FILE_UPLOAD__?.fetch },
    requestAnimationFrame: queueMicrotask,
    waitForWorkspaceBaseline() { calls.push('workspace baseline'); return catalogs.promise },
    showConnectionProgress() { calls.push('show progress'); return () => {} },
    fetch: async (url, init) => {
      if (url.includes('/api/session/uploadFileBinary')) {
        uploads.push({ url, init })
        return new Response('{}')
      }
      if (url === '/api/kode/project-hosts') return { ok: true, json: async () => ({}) }
      calls.push('GET ' + url)
      return { ok: true, json: () => url.startsWith('/api/kode/transport/') ? sshRead.promise : read.promise }
    },
  }
  await vm.runInNewContext(source + '\napply', scope)(ctx)
  return { transport: services.kodeTransport, calls, read, handshake, sshRead, sshHandshake, catalogs, uploads, upload,
    uploadHook: () => scope.__DSH_FILE_UPLOAD__,
    clearSelection() { selected = false },
    async goToSsh() {
      const selected = services.kodeTransport.select('ssh')
      sshHandshake.resolve()
      await selected
      calls.length = 0
    },
    dispose() { for (const fn of disposers.reverse()) fn() } }
}

test('returning to the remembered local conversation does not queue an HTTP summary before opening its native stream', async () => {
  const f = await fixture({ warm: true })
  try {
    await f.goToSsh()
    const pending = f.transport.select('local')
    f.handshake.resolve()
    await pending
    assert.deepEqual(f.calls, ['workspace baseline', 'admit draft', 'open draft', 'full session list'])
    assert.equal(f.transport.getSnapshot().catalogHost, null)
  } finally { f.dispose() }
})

test('returning after leaving an unselected local view does not reopen an older session', async () => {
  const f = await fixture({ warm: true })
  try {
    await f.goToSsh()
    f.handshake.resolve()
    await f.transport.select('local')
    assert.ok(f.calls.includes('open draft'))
    f.catalogs.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.transport.getSnapshot().catalogHost, 'local')
    f.clearSelection()
    await f.goToSsh()
    f.read.resolve({ summary: { sessionId: 'draft' } })
    await f.transport.select('local')
    assert.deepEqual(f.calls, ['workspace baseline', 'full session list'])
  } finally { f.dispose() }
})

test('a remembered local summary marked archived cannot bypass the Host admission', async () => {
  const f = await fixture({ warm: true, archived: true })
  try {
    await f.goToSsh()
    const pending = f.transport.select('local')
    f.read.resolve({ summary: { sessionId: 'draft' }, archived: true })
    f.handshake.resolve()
    await pending
    assert.deepEqual(f.calls, ['GET /api/kode/native-sessions?summary=draft', 'workspace baseline', 'full session list'])
  } finally { f.dispose() }
})

for (const explicit of [false, true]) test('warm return opens ' + (explicit ? 'the requested' : 'the previous') + ' local session', async () => {
  const f = await fixture(), id = explicit ? 'another' : 'draft'
  try {
    await f.goToSsh()
    const pending = f.transport.select('local', explicit ? { sessionId: id } : {})
    f.read.resolve({ summary: { sessionId: id } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(f.calls, ['GET /api/kode/native-sessions?summary=' + id])
    f.handshake.resolve()
    await pending
    assert.deepEqual(f.calls.slice(1), ['workspace baseline', 'full session list', 'admit ' + id, 'open ' + id])
    assert.equal(f.transport.getSnapshot().catalogHost, null)
    f.catalogs.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.transport.getSnapshot().catalogHost, 'local')
  } finally { f.dispose() }
})

for (const result of [{ summary: { sessionId: 'other' } }, { summary: { sessionId: 'draft' }, archived: true }]) {
  test('an ineligible remembered session does not create a local draft: ' + JSON.stringify(result), async () => {
    const f = await fixture()
    try {
      await f.goToSsh()
      const pending = f.transport.select('local')
      f.read.resolve(result); f.handshake.resolve()
      await pending
      assert.deepEqual(f.calls.slice(1), ['workspace baseline', 'full session list'])
    } finally { f.dispose() }
  })
}

test('cancelled local return never admits a late result', async () => {
  const f = await fixture()
  await f.goToSsh()
  const pending = f.transport.select('local')
  f.handshake.resolve()
  await new Promise(resolve => setImmediate(resolve))
  f.dispose()
  f.read.resolve({ summary: { sessionId: 'draft' } })
  await assert.rejects(pending, /unplugged/)
  assert.ok(!f.calls.some(line => /^(admit |open |workspace home)/.test(line)))
})


test('an explicit SSH conversation opens from its Host lookup while both native catalogs are pending', async () => {
  const f = await fixture()
  try {
    const selected = f.transport.select('ssh', { sessionId: 'target' })
    f.sshRead.resolve({ summary: { sessionId: 'target' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(f.calls, ['GET /api/kode/transport/ssh/api/kode/native-sessions?summary=target'])
    f.sshHandshake.resolve()
    await selected
    assert.deepEqual(f.calls.slice(1), ['workspace baseline', 'full session list', 'admit target', 'open target'])
    assert.equal(f.transport.getSnapshot().catalogHost, null)
    f.catalogs.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.transport.getSnapshot().catalogHost, 'ssh')
  } finally { f.dispose() }
})

test('a failed native session refresh does not publish the stale catalog for another Host', async () => {
  const f = await fixture({ catalogError: 'SSH session catalog unavailable' })
  try {
    await f.goToSsh()
    f.catalogs.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.transport.current, 'ssh')
    assert.equal(f.transport.getSnapshot().catalogHost, null)
  } finally { f.dispose() }
})

test('explicit Host navigation reports a native fallback catalog failure without opening a stale conversation', async () => {
  const f = await fixture({ catalogError: 'SSH session catalog unavailable' })
  try {
    const selected = f.transport.select('ssh', { sessionId: 'draft' })
    f.sshRead.resolve({})
    f.sshHandshake.resolve()
    f.handshake.resolve()
    f.catalogs.resolve()
    await assert.rejects(selected, /SSH session catalog unavailable/)
    assert.equal(f.transport.current, 'local')
    assert.ok(!f.calls.some(line => /^(admit |open )/.test(line)))
  } finally { f.dispose() }
})

const uploadPath = 'api/session/uploadFileBinary?sessionId=remote-session&mediaType=image%2Fpng&name=a%20b.png'

test('a binary upload uses the selected SSH Host and keeps its request data', async () => {
  const f = await fixture()
  const body = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
  const signal = new AbortController().signal
  const headers = { 'content-type': 'application/octet-stream' }
  const init = { method: 'POST', body, headers, signal }
  try {
    assert.equal((await f.upload(uploadPath, init)).status, 200)
    assert.equal(f.uploads[0].url, '/' + uploadPath)
    f.clearSelection()
    await f.goToSsh()
    assert.equal((await f.upload(uploadPath, init)).status, 200)
    const sent = f.uploads[1]
    assert.equal(sent.url, '/api/kode/transport/ssh/' + uploadPath)
    assert.equal(sent.init.method, 'POST')
    assert.equal(sent.init.body, body)
    assert.equal(sent.init.headers, headers)
    assert.equal(sent.init.signal, signal)
    assert.equal(sent.init.credentials, 'same-origin')

    f.handshake.resolve()
    await f.transport.select('local')
    await f.upload(uploadPath, init)
    assert.equal(f.uploads[2].url, '/' + uploadPath)
  } finally { f.dispose() }
  assert.equal(f.uploadHook(), undefined)
})

test('the active Host routes uploads through an existing desktop carrier and restores it on unload', async () => {
  const calls = []
  const carrier = {
    fetch(url, init) {
      assert.equal(this, carrier)
      calls.push({ url, init })
      return Promise.resolve(new Response('{}'))
    },
  }
  const f = await fixture({ uploadCarrier: carrier })
  const init = { method: 'POST', body: new ReadableStream(), duplex: 'half' }
  try {
    await f.upload(uploadPath, init)
    await f.goToSsh()
    await f.upload(uploadPath, init)
    assert.deepEqual(calls, [
      { url: uploadPath, init },
      { url: '/api/kode/transport/ssh/' + uploadPath, init },
    ])
    assert.equal(f.uploads.length, 0)
  } finally { f.dispose() }
  assert.equal(f.uploadHook(), carrier)
})

test('remote Host switches ignore remote client-hmr module graph sync and reload until back on local', async () => {
  const calls = []
  const entries = {
    sync(graph) { calls.push(['sync', graph]); return Promise.resolve('synced') },
    reload(id, rev) { calls.push(['reload', id, rev]); return Promise.resolve('reloaded') },
  }
  const f = await fixture({ modules: { entries } })
  f.clearSelection()
  try {
    await entries.sync({ rev: 'local-1' })
    await entries.reload('@deepseek-ai/dsh-api-gateway', 'local-rev')
    assert.deepEqual(calls, [['sync', { rev: 'local-1' }], ['reload', '@deepseek-ai/dsh-api-gateway', 'local-rev']])

    await f.goToSsh()
    await entries.sync({ rev: 'remote-1' })
    await entries.reload('@deepseek-ai/dsh-api-gateway', 'remote-rev')
    assert.equal(calls.length, 2, 'remote Host module sync and reload must be ignored')

    f.handshake.resolve()
    await f.transport.select('local')
    await entries.sync({ rev: 'local-2' })
    assert.equal(calls.length, 3, 'local module sync resumes after returning to local')
  } finally { f.dispose() }
})
