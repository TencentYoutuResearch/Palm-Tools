import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, stat, chmod, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { announceDesktopHost, existingDesktopHost, localWebUrl } from '../src/desktop-host.mjs'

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
