import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createUpdater as makeUpdater, selectRelease, listReleaseTags, repository, winChannel, winFeedName, winInstallerName, winPortableName } from '../updates.mjs'
import { winChannel as verifyChannel, winFeedName as verifyFeedName, winInstallerName as verifyInstallerName, winPortableName as verifyPortableName } from '../../../deploy/verify-electron-windows-assets.mjs'

const release = (tag, files = [], extras = {}) => ({
  tag_name: tag, body: 'Release notes', assets: files.map(name => ({ name, state: 'uploaded', size: 10 })), ...extras,
})
const options = { currentVersion: '1.0.0', beta: false, ignoreVersion: false }
const win = {
  platform: 'win32', arch: 'x64', packaged: true, version: '1.0.0',
}

const createUpdater = config => makeUpdater({
  listTags: async fetchRelease => (await fetchRelease()).json(),
  listAssets: async (_fetchRelease, release) => release.assets.map(asset => asset.name),
  ...config,
})

test('stable release metadata resolves GitHub redirects without following them', async () => {
  const base = `https://github.com/${repository}/releases`
  for (const status of [301, 302, 307, 308]) {
    for (const location of [`${base}/tag/v2.0.0`, 'tag/v2.0.0']) {
      const tags = await listReleaseTags(async (url, options) => {
        assert.equal(url, `${base}/latest`)
        assert.equal(options.method, 'HEAD')
        assert.equal(options.redirect, 'manual')
        return new Response(null, { status, headers: { location } })
      }, { beta: false })
      assert.deepEqual(tags, [{ tag_name: 'v2.0.0' }])
    }
  }
  for (const location of ['/wrong/releases/tag/v2.0.0', '//example.com' + new URL(base).pathname + '/tag/v2.0.0', 'https://[', null]) {
    await assert.rejects(listReleaseTags(async () => new Response(null, {
      status: 302, headers: location ? { location } : {},
    }), { beta: false }), /Invalid GitHub latest release redirect/)
  }
})

test('public release metadata avoids the REST API and supports retry after HTTP 403', async () => {
  const base = `https://github.com/${repository}/releases`
  let blocked = true
  const updater = makeUpdater({
    ...win, signed: false,
    async fetchRelease(url, options) {
      if (url === `${base}/latest`) {
        assert.equal(options.method, 'HEAD')
        return { status: 200, url: `${base}/tag/v2.0.0` }
      }
      if (url === `${base}.atom`) {
        if (blocked) return new Response('', { status: 403 })
        return new Response('<feed><entry><id>tag:github.com,2008:Repository/123/v2.0.0</id></entry></feed>')
      }
      assert.equal(url, `${base}/expanded_assets/v2.0.0`)
      return new Response(`<a href="/${repository}/releases/download/v2.0.0/${winInstallerName('2.0.0')}">Installer</a>`)
    },
  })
  await assert.rejects(updater.check({ ...options, beta: true }), /HTTP 403/)
  blocked = false
  const { update } = await updater.check(options)
  assert.equal(update.version, '2.0.0')
  assert.equal(update.manualReason, 'unsigned-installation')
  assert.equal((await updater.check({ ...options, beta: true })).update.version, '2.0.0')
})

test('channels use SemVer and skip drafts; debug can select older releases', () => {
  const releases = [release('v2.0.0-beta.2'), release('v1.10.0'), release('v1.9.0'), release('v3.0.0', [], { draft: true })]
  assert.equal(selectRelease(releases, options).version, '1.10.0')
  assert.equal(selectRelease(releases, { ...options, beta: true }).version, '2.0.0-beta.2')
  assert.equal(selectRelease(releases, { ...options, currentVersion: '4.0.0', ignoreVersion: true }).version, '1.10.0')
})

test('Windows asset names are shared with the release verifier', () => {
  assert.equal(winChannel, verifyChannel)
  assert.equal(winFeedName, verifyFeedName)
  assert.equal(winFeedName, `${winChannel}.yml`)
  assert.equal(winInstallerName('2.0.0'), verifyInstallerName('2.0.0'))
  assert.equal(winPortableName('2.0.0'), verifyPortableName('2.0.0'))
})

test('Windows NSIS installs check the generic feed, download and restart explicitly', async () => {
  const native = new EventEmitter()
  let installed = false
  let feed = null
  native.setFeedURL = value => { feed = value }
  native.checkForUpdates = () => {
    native.emit('update-available', { version: '2.0.0' })
    native.emit('download-progress', { transferred: 25, total: 100 })
    native.emit('update-downloaded')
    return Promise.resolve({ isUpdateAvailable: true })
  }
  native.quitAndInstall = () => { installed = true }
  const updater = createUpdater({
    ...win, signed: true, native, openExternal: () => assert.fail('Native updates must not open a browser'),
    fetchRelease: async () => Response.json([release('v2.0.0', [
      winInstallerName('2.0.0'), winFeedName, winPortableName('2.0.0'),
    ])]),
  })
  const { update } = await updater.check(options)
  assert.equal(update.manual, false)
  assert.equal(update.body, 'Release notes')
  const progress = []
  await updater.download(update, event => progress.push(event))
  assert.deepEqual(progress, [{ transferred: 25, total: 100 }])
  assert.deepEqual(feed, {
    provider: 'generic', channel: 'electron-win-x64',
    url: 'https://github.com/TencentYoutuResearch/Palm-Tools/releases/download/v2.0.0',
  })
  assert.equal(updater.ready(), true)
  assert.equal(installed, false)
  updater.install()
  assert.equal(installed, true)
})

test('Windows portable builds download the versioned installer manually', async () => {
  const opened = []
  const updater = createUpdater({
    ...win, signed: false, openExternal: url => opened.push(url),
    native: { setFeedURL: () => assert.fail('Portable builds must not use the native updater') },
    fetchRelease: async () => Response.json([release('v2.0.0', [winInstallerName('2.0.0'), winFeedName])]),
  })
  const { update } = await updater.check(options)
  assert.equal(update.manual, true)
  await updater.download(update)
  assert.deepEqual(opened, ['https://github.com/TencentYoutuResearch/Palm-Tools/releases/download/v2.0.0/kode_2.0.0_x64-setup.exe'])
  updater.close(update)
  await assert.rejects(updater.download(update), /Check for updates again/)
  assert.equal(updater.ready(), false)
})

test('Windows accepts legacy ZIP-only releases and rejects obsolete handles', async () => {
  const opened = []
  const config = {
    ...win, openExternal: url => opened.push(url),
    native: { setFeedURL: () => assert.fail('Legacy releases must not use the native updater') },
    fetchRelease: async () => Response.json([release('v2.0.0', [winPortableName('2.0.0'), winFeedName])]),
  }
  const updater = createUpdater(config)
  const { update } = await updater.check(options)
  assert.equal(update.manual, true)
  await updater.download(update)
  assert.deepEqual(opened, ['https://github.com/TencentYoutuResearch/Palm-Tools/releases/download/v2.0.0/kode_2.0.0_x64-windows.zip'])
  updater.close(update)
  await assert.rejects(updater.download(update), /Check for updates again/)
  const pending = await createUpdater({ ...config, fetchRelease: async () => Response.json([release('v2.0.0', ['latest.json'])]) }).check(options)
  assert.equal(pending.pendingVersion, '2.0.0')
})

test('development checks are offline and legacy releases report pending', async () => {
  const config = { ...win, fetchRelease: async () => Response.json([release('v2.0.0', ['latest.json'])]) }
  const dev = createUpdater({ ...config, packaged: false, fetchRelease: () => assert.fail('Development checks should be offline') })
  assert.equal((await dev.check(options)).unavailable, true)
  assert.equal((await createUpdater(config).check(options)).pendingVersion, '2.0.0')
})

test('Windows native feed errors and mismatched versions surface as errors', async () => {
  const native = new EventEmitter()
  native.setFeedURL = () => {}
  native.quitAndInstall = () => assert.fail('A failed download must not install')
  const config = {
    ...win, signed: true, native,
    fetchRelease: async () => Response.json([release('v2.0.0', [winInstallerName('2.0.0'), winFeedName])]),
  }
  native.checkForUpdates = () => Promise.reject(new Error('feed unavailable'))
  const updater = createUpdater(config)
  const { update } = await updater.check(options)
  await assert.rejects(updater.download(update), /feed unavailable/)
  native.checkForUpdates = () => { native.emit('update-available', { version: '9.9.9' }); return Promise.resolve() }
  await assert.rejects(updater.download(update), /advertises 9\.9\.9, expected 2\.0\.0/)
  assert.equal(updater.ready(), false)
})

test('macOS retries native errors, then stages a signed update and restarts explicitly', async () => {
  const native = new EventEmitter()
  let outcome = 'error'
  let installed = false
  native.setFeedURL = ({ url }) => assert.match(url, /v2\.0\.0\/electron-mac-aarch64\.json$/)
  native.checkForUpdates = () => native.emit(outcome, new Error('signature mismatch'))
  native.quitAndInstall = () => { installed = true }
  const archAssets = ['kode_2.0.0_aarch64.app.zip', 'electron-mac-aarch64.json']
  const updater = createUpdater({
    platform: 'darwin', arch: 'arm64', packaged: true, signed: true, version: '1.0.0', native,
    fetchRelease: async () => Response.json([release('v2.0.0', archAssets)]),
  })
  const { update } = await updater.check(options)
  assert.equal(update.manual, false)
  await assert.rejects(updater.download(update), /signature mismatch/)
  outcome = 'update-downloaded'
  await updater.download(update)
  assert.equal(updater.ready(), true)
  assert.equal(installed, false)
  updater.install()
  assert.equal(installed, true)
})

test('a slow check on an obsolete channel cannot replace the current download', async () => {
  let finishOld
  const updater = createUpdater({
    ...win, openExternal: url => assert.match(url, /kode_2\.0\.0-beta\.1_x64-setup\.exe$/),
    fetchRelease: () => {
      if (finishOld) return Response.json([release('v2.0.0-beta.1', ['kode_2.0.0-beta.1_x64-setup.exe'])])
      return new Promise(resolve => { finishOld = resolve })
    },
  })
  const old = updater.check(options)
  const { update } = await updater.check({ ...options, beta: true })
  finishOld(Response.json([release('v1.1.0', [winInstallerName('1.1.0')])]))
  assert.equal((await old).update, null)
  await updater.download(update)
})

test('the macOS release script emits a feed that points to the matching ZIP', async () => {
  const out = await mkdtemp(join(tmpdir(), 'kode-mac-feed-'))
  const script = fileURLToPath(new URL('../../../deploy/write-electron-mac-feed.mjs', import.meta.url))
  try {
    for (const arch of ['aarch64', 'x86_64']) {
      execFileSync(process.execPath, [script, out, '2.0.0-beta.1', arch], {
        env: { ...process.env, KODE_RELEASE_TAG: 'v2.0.0-beta.1', GITHUB_REPOSITORY: 'TencentYoutuResearch/Palm-Tools' },
      })
      const feed = JSON.parse(await readFile(join(out, `electron-mac-${arch}.json`), 'utf8'))
      assert.equal(feed.name, '2.0.0-beta.1')
      assert.equal(feed.url, `https://github.com/TencentYoutuResearch/Palm-Tools/releases/download/v2.0.0-beta.1/kode_2.0.0-beta.1_${arch}.app.zip`)
    }
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})

test('a macOS release without a feed falls back to its architecture-specific ZIP', async () => {
  const native = new EventEmitter()
  native.setFeedURL = () => assert.fail('Unsigned release must not use the native updater')
  const updater = createUpdater({
    platform: 'darwin', arch: 'x64', packaged: true, signed: true, version: '1.0.0', native,
    fetchRelease: async () => Response.json([release('v2.0.0', [
      'kode_2.0.0_x86_64.app.zip', 'electron-mac-aarch64.json',
    ])]),
    openExternal: url => assert.match(url, /kode_2\.0\.0_x86_64\.app\.zip$/),
  })
  const { update } = await updater.check(options)
  assert.equal(update.manual, true)
  await updater.download(update)
})
