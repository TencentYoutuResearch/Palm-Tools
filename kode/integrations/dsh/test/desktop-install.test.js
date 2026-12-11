/** Check a real ASAR round trip, including binaries Electron must load outside it. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, symlink, chmod, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as asar from '@electron/asar'
import { patchDesktopArchive } from '../src/desktop-archive.js'
import { deadlineMarker, marker, patchDesktopSources, patchWelcomeAuthentication } from '../src/desktop-patch.js'

const main = 'import { app } from "electron";\nwindow.webContents.setWindowOpenHandler(({ url }) => { return {action:"deny"}; });\napp.relaunch();'
const preload = 'const electron = require("electron"); const { ipcRenderer } = electron; electron.contextBridge.exposeInMainWorld("desktop", {});'
const hostPath = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'
const host = `const stop = () => stopping ??= (async () => {
\t\tfor (const abort of dragReads.values()) abort.abort();
\t\tconst running = await application;
\t\tif (running !== void 0) process.exit();
\t})();`
test('packaged patch keeps runtime, executable native files and symlinks intact, and supports reinstall', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-desktop-archive-'))
  try {
    const source = join(root, 'source'), first = join(root, 'first.asar'), second = join(root, 'second.asar'), third = join(root, 'third.asar')
    await mkdir(join(source, 'lib'), { recursive: true }); await mkdir(join(source, 'native'))
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.2.2-rc.3', main: 'lib/main.js' }))
    await writeFile(join(source, 'lib/main.js'), main); await writeFile(join(source, 'lib/preload-app.cjs'), preload)
    const bytes = Buffer.from([0, 1, 128, 255])
    await writeFile(join(source, 'native/helper'), bytes); await chmod(join(source, 'native/helper'), 0o755)
    await symlink('helper', join(source, 'native/current'))
    await writeFile(join(source, 'lib/untouched.js'), 'export const upstream = true')
    await asar.createPackageWithOptions(source, first, { unpackDir: 'native' })
    const result = await patchDesktopArchive(first, second)
    assert.equal(result.version, '0.2.2-rc.3'); assert.match(result.hash, /^[a-f0-9]{64}$/)
    assert.deepEqual(asar.extractFile(second, 'native/helper'), bytes)
    assert.deepEqual(await readFile(second + '.unpacked/native/helper'), bytes)
    assert.ok((await stat(second + '.unpacked/native/helper')).mode & 0o111)
    assert.equal(asar.statFile(second, 'native/helper').unpacked, true)
    assert.equal(asar.statFile(second, 'native/current', false).link, 'native/helper')
    assert.equal(asar.extractFile(second, 'lib/untouched.js').toString(), 'export const upstream = true')
    const patched = asar.extractFile(second, 'lib/main.js').toString()
    assert.match(patched, /\.\.\/\.\.\/kode-desktop\/src\/desktop-shell.js/)
    assert.equal(patched.split(marker).length, 2)
    await patchDesktopArchive(second, third)
    assert.equal(asar.extractFile(third, 'lib/main.js').toString(), patched)
    assert.equal(asar.extractFile(third, 'lib/preload-app.cjs').toString().split(marker).length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the packaged Desktop startup and child shutdown both get bounded waits on reinstall', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-desktop-lifecycle-'))
  try {
    const source = join(root, 'source'), first = join(root, 'first.asar'), second = join(root, 'second.asar'), third = join(root, 'third.asar')
    await mkdir(join(source, 'lib'), { recursive: true })
    await mkdir(join(source, hostPath, '..'), { recursive: true })
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.2.3-alpha.3', main: 'lib/main.js' }))
    await writeFile(join(source, 'lib/main.js'), main + '\nvar DesktopHostProcess = class {\n async start() {\n\t\treturn this.readyPromise;\n\t}\n};')
    await writeFile(join(source, 'lib/preload-app.cjs'), preload)
    await writeFile(join(source, hostPath), host)
    await asar.createPackage(source, first)
    await patchDesktopArchive(first, second)
    await patchDesktopArchive(second, third)
    for (const [path, expected] of [['lib/main.js', /startup timed out after 30 seconds/], [hostPath, /shutdown timed out after 8 seconds/]]) {
      const patched = asar.extractFile(second, path).toString()
      assert.match(patched, expected)
      assert.equal(patched.split(deadlineMarker).length, 2)
      assert.equal(asar.extractFile(third, path).toString(), patched)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
test('unknown upstream window contracts fail before touching an archive', () => {
  assert.throws(() => patchDesktopSources('window.webContents.setWindowOpenHandler(() => {})', preload, './bridge.js'), /contract changed/)
})

test('unknown preload contracts fail rather than exposing a partial bridge', () => {
  assert.throws(() => patchDesktopSources(main, 'module.exports = {}', './bridge.js'), /preload contract changed/)
})


import vm from 'node:vm'
test('legacy welcome reuses the owned Host cookie without Chromium cookie state or another launch exchange', async () => {
  const legacy = "welcomeBackend = await connectDesktopWelcome(ready.url, (input, init) => net.fetch(input, init), async () => (await session.defaultSession.cookies.get({ url: ready.url })).map((cookie) => `${cookie.name}=${cookie.value}`).join(\"; \"));"
  const patched = patchWelcomeAuthentication(legacy)
  assert.equal(patchWelcomeAuthentication(patched), patched)
  const requests = []
  const context = { URL, ready: { url: 'http://127.0.0.1:47870/?token=fixture-launch' }, hostCookie: 'fixture=signed-owner-cookie',
    async fetch(url, init) { requests.push({ url, init }); return { ok: true } },
    async connectDesktopWelcome(url, send, cookies) {
      assert.equal(url, 'http://127.0.0.1:47870/')
      await send(url, { credentials: 'include' })
      await send('http://127.0.0.1:47870/api/settings/describe', { method: 'POST', headers: { 'content-type': 'application/json' } })
      assert.equal(await cookies(), 'fixture=signed-owner-cookie')
    } }
  await vm.runInNewContext('(async () => { let welcomeBackend; ' + patched + ' })()', context)
  assert.ok(requests.every(request => request.init.headers.cookie === context.hostCookie))
  assert.equal(requests[1].init.headers['content-type'], 'application/json')
  assert.equal(patchWelcomeAuthentication('welcomeBackend = connectDesktopWelcome(ready.url, cookie);'), 'welcomeBackend = connectDesktopWelcome(ready.url, cookie);')
})
