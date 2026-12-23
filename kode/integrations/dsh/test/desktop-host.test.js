import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, watch } from 'node:fs'
import { mkdir, mkdtemp, stat, chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { announceDesktopHost, existingDesktopHost, localWebUrl, waitForDesktopHost } from '../src/desktop-host.mjs'

test('the Kode view attaches to the existing local Host using its normal browser login', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-host-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json')
  const server = createServer((req, res) => {
    assert.equal(req.url, '/?token=fixture')
    res.writeHead(302, { location: '/', 'set-cookie': 'fixture=owner; HttpOnly' }).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}/`
  const dispose = announceDesktopHost({ webServer: { getOrigin: () => origin }, connection: { authenticatedUrl: url => `${url}?token=fixture` } }, workbench)
  t.after(dispose)
  const path = `${workbench}.dsh-view.json`
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host record was not published')), 3000)
    const poll = setInterval(async () => {
      if (!await stat(path).catch(() => null)) return
      clearTimeout(timer); clearInterval(poll); resolve()
    }, 10)
    t.after(() => clearInterval(poll))
  })
  assert.deepEqual(await existingDesktopHost(workbench), { pid: process.pid, url: `${origin}?token=fixture` })
  if (process.getuid) {
    await chmod(path, 0o644)
    assert.equal(await existingDesktopHost(workbench), undefined)
    await chmod(path, 0o600)
  }
  await dispose()
  assert.equal(await existingDesktopHost(workbench), undefined)
  assert.equal(localWebUrl('https://example.com/?token=fixture'), undefined)
})

test('announceDesktopHost resolves entry URLs via webserver/entry-url on dsh 0.2.3+', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-host-entry-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json')
  const server = createServer((req, res) => {
    assert.equal(req.url, '/?token=alpha3')
    res.writeHead(302, { location: './', 'set-cookie': 'dsh-auth-test=owner; HttpOnly' }).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const webServer = { getOrigin: () => origin }
  const dispose = announceDesktopHost({
    webServer,
    connection: {},
    emit(subject, event, baseUrl, entries) {
      if (subject === webServer && event === 'webserver/entry-url') {
        entries.push({ label: 'dsh web', url: `${baseUrl}?token=alpha3`, open: true })
      }
    },
  }, workbench)
  t.after(dispose)
  const path = `${workbench}.dsh-view.json`
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host record was not published')), 3000)
    const poll = setInterval(async () => {
      if (!await stat(path).catch(() => null)) return
      clearTimeout(timer); clearInterval(poll); resolve()
    }, 10)
    t.after(() => clearInterval(poll))
  })
  assert.deepEqual(await existingDesktopHost(workbench), { pid: process.pid, url: `${origin}/?token=alpha3` })
  await dispose()
  assert.equal(await existingDesktopHost(workbench), undefined)
})

test('Kode waits out an unadvertised runtime lease without treating a transient failure as expiry', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-lease-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json'), tokenFile = join(folder, 'token')
  const states = [true, null, true, false]
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/v1/messaging/runtime/sessions?runtimes_only=1')
    assert.equal(req.headers.authorization, 'Bearer fixture')
    const state = states.shift()
    res.writeHead(state === null ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ runtimes: { dsh: state } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  await writeFile(tokenFile, 'fixture')
  await writeFile(workbench, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token_file: tokenFile }))
  let waited = 0
  assert.equal(await waitForDesktopHost(workbench, { pollMs: 5, waitMs: 1000, onWait: () => waited++ }), undefined)
  assert.deepEqual(states, [])
  assert.equal(waited, 1)
  states.push(true)
  await assert.rejects(waitForDesktopHost(workbench, { waitMs: 0 }), /尚未广播/)
  states.push(true)
  const lifetime = new AbortController()
  await assert.rejects(waitForDesktopHost(workbench, { signal: lifetime.signal, onWait: () => lifetime.abort() }), { name: 'AbortError' })
})

test('a dead Desktop boot releases its lease without waiting for the TTL', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-dead-lease-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json'), tokenFile = join(folder, 'token')
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(child, 'exit')
  const bootId = 'a33f1bbe-1136-4f4a-8582-9ba839273d11'
  let lease = bootId, releases = 0, polls = 0
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture')
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST') {
      assert.equal(req.url, '/api/v1/messaging/runtime/release')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const args = JSON.parse(Buffer.concat(chunks))
      assert.deepEqual(args, { runtime: 'dsh', boot_id: bootId })
      if (args.boot_id === lease) lease = undefined
      releases++
      res.end('{"ok":true}')
    } else {
      polls++
      res.end(JSON.stringify({ runtimes: { dsh: Boolean(lease) } }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}/`
  await writeFile(tokenFile, 'fixture')
  await writeFile(workbench, JSON.stringify({ url: origin, token_file: tokenFile }))
  const path = `${workbench}.dsh-view.json`
  const record = { pid: child.pid, url: `${origin}?token=fixture` }
  await writeFile(path, JSON.stringify({ ...record, bootId }), { mode: 0o600 })
  assert.equal(await waitForDesktopHost(workbench, { waitMs: 0 }), undefined)
  assert.deepEqual({ lease, releases, polls }, { lease: undefined, releases: 1, polls: 1 })

  lease = 'a-new-live-boot'
  await assert.rejects(waitForDesktopHost(workbench, { waitMs: 0 }), /尚未广播/)
  assert.equal(lease, 'a-new-live-boot')

  await writeFile(path, JSON.stringify(record))
  assert.equal(await waitForDesktopHost(workbench, { waitMs: 0 }), undefined)
  assert.deepEqual({ releases, polls }, { releases: 2, polls: 2 }, 'a legacy record starts without releasing an unknown boot')
})

test('Desktop advertises only while it owns the runtime, and re-advertises after recovery', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-ownership-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json'), path = workbench + '.dsh-view.json'
  let owner = false
  let authentications = 0
  const events = new EventEmitter()
  const server = createServer()
  t.after(() => server.close())
  const dispose = announceDesktopHost({
    on(event, listener) {
      events.on(event, listener)
      return () => events.off(event, listener)
    },
    webServer: {
      server,
      getOrigin: () => server.listening ? `http://127.0.0.1:${server.address().port}/` : undefined,
    },
    connection: { authenticatedUrl: url => {
      authentications++
      return url + '?token=fixture'
    } },
  }, workbench, () => owner)
  t.after(dispose)
  const published = () => stat(path).then(() => true, () => false)
  async function expected(value) {
    const deadline = Date.now() + 3000
    while (await published() !== value) {
      assert.ok(Date.now() < deadline, 'unexpected rendezvous state')
      await delay(20)
    }
  }
  await expected(false)
  owner = 'a33f1bbe-1136-4f4a-8582-9ba839273d11'
  events.emit('kode/runtimes-changed')
  await expected(false)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await expected(true)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).bootId, owner)
  const idleAuthentications = authentications
  await delay(1100)
  assert.equal(authentications, idleAuthentications)
  owner = false
  events.emit('kode/runtimes-changed')
  await expected(false)
  owner = true
  events.emit('kode/runtimes-changed')
  await expected(true)
  await dispose()
  await expected(false)
})

test('an already-listening desktop host retries its first write and repairs its advertisement', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-repair-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json')
  const path = workbench + '.dsh-view.json'
  await mkdir(path)
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  let attempts = 0
  const dispose = announceDesktopHost({
    webServer: { server, getOrigin: () => `http://127.0.0.1:${server.address().port}/` },
    connection: { authenticatedUrl: origin => {
      attempts++
      return origin + '?token=fixture'
    } },
  }, workbench)
  t.after(dispose)

  async function until(check) {
    const deadline = Date.now() + 4000
    while (!await check()) {
      assert.ok(Date.now() < deadline, 'advertisement did not recover')
      await delay(20)
    }
  }
  const read = async () => JSON.parse(await readFile(path, 'utf8').catch(() => '{}'))
  await until(async () => attempts >= 2)
  assert.ok((await stat(path)).isDirectory(), 'the first write could not rename over a directory')
  await rm(path, { recursive: true })
  await until(async () => (await read()).pid === process.pid)
  const { id } = await read()
  await writeFile(path, JSON.stringify({ id: 'other-process' }))
  await until(async () => (await read()).id === id)
  await rm(path)
  await until(async () => (await read()).id === id)
  await dispose()
})

test('dispose withdraws its own record when a directory event interrupts a repair', { timeout: 5000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kode-desktop-dispose-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workbench = join(folder, 'workbench.json'), path = workbench + '.dsh-view.json'
  const server = createServer((req, res) => {
    assert.equal(req.url, '/?token=fixture')
    res.writeHead(302, { location: '/', 'set-cookie': 'fixture=owner; HttpOnly' }).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}/`
  const events = new EventEmitter()
  let armed = false, loosened = false, dispose, stop
  let injected
  const interrupted = new Promise(resolve => { injected = resolve })
  // Loosen the record from inside the refresh, before it reads the record: the
  // injected directory event cannot repair the file before the repair starts.
  const runtimeOwner = () => {
    if (armed && !loosened) { loosened = true; chmodSync(path, 0o644) }
    return true
  }
  const getOrigin = () => {
    // A repair refresh reaches getOrigin right after noticing that its record
    // is no longer private. Start disposal at exactly that point instead of
    // waiting for an OS-specific watcher delivery.
    if (armed && !stop) { stop = dispose(); injected() }
    return origin
  }
  dispose = announceDesktopHost({
    on(event, listener) { events.on(event, listener); return () => events.off(event, listener) },
    webServer: { getOrigin },
    connection: { authenticatedUrl: url => `${url}?token=fixture` },
  }, workbench, runtimeOwner)
  t.after(dispose)
  const deadline = Date.now() + 3000
  while (!await stat(path).catch(() => null)) {
    assert.ok(Date.now() < deadline, 'Host record was not published')
    await delay(10)
  }
  assert.deepEqual(await existingDesktopHost(workbench), { pid: process.pid, url: `${origin}?token=fixture` })
  armed = true
  events.emit('kode/runtimes-changed')
  await interrupted
  await stop
  // Restore the mode only if the buggy implementation left the record behind.
  if (await stat(path).catch(() => null)) await chmod(path, 0o600)
  assert.equal(await existingDesktopHost(workbench), undefined)
  assert.equal(await stat(path).catch(() => null), null, 'the withdrawn record must not remain on disk')
  // Neither the closed watcher nor a pending retry may publish again.
  const noise = join(folder, 'noise')
  const observed = new Promise(resolve => {
    const spy = watch(folder, { persistent: false }, (_, filename) => {
      if (filename === basename(noise)) { spy.close(); resolve() }
    })
    t.after(() => spy.close())
  })
  events.emit('kode/runtimes-changed')
  await writeFile(noise, 'noise')
  await observed
  assert.equal(await existingDesktopHost(workbench), undefined)
  assert.equal(await stat(path).catch(() => null), null)
})
