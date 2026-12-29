import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { unzipSync } from 'fflate'
import { attachmentMime, attachmentTarget, previewSessionLineage, rangeOf, registerAttachmentPreviewApi, registerWorkspacePreviewApi } from '../src/attachment-preview-api.js'
import { openHtmlInBrowser } from '../src/html-opener.js'

function serve(root, workspace = false, roots = [], options) {
  const routes = new Map()
  let principalKind = 'owner'
  const context = {
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  if (workspace) registerWorkspacePreviewApi(context, id => id === 'test-session' ? root : null, options?.backend, typeof roots === 'function' ? roots : async () => roots, options)
  else registerAttachmentPreviewApi(context, { root })
  const request = async (method, url, headers = {}, body = '') => {
    const res = new PassThrough()
    res.statusCode = 0
    res.headers = {}
    res.writeHead = (status, fields) => { res.statusCode = status; res.headers = fields ?? {}; return res }
    res.destroy = () => {}
    const chunks = []
    const done = new Promise(resolve => {
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', () => resolve(Buffer.alloc(0)))
    })
    const req = Object.assign(Readable.from(Array.isArray(body) ? body : [Buffer.from(body)]), { method, url, headers })
    await routes.get(url.split('?')[0]).handler(req, res)
    return { status: res.statusCode, headers: res.headers, body: await done }
  }
  return { request, setPrincipal: kind => { principalKind = kind } }
}

test('attachment mimes and targets stay inside the upload root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-attachments-preview-'))
  assert.equal(attachmentMime('shot.PNG'), 'image/png')
  assert.equal(attachmentMime('clip.mov'), 'video/quicktime')
  assert.equal(attachmentMime('archive.zip'), null)
  assert.equal(attachmentMime('unknown.constructor'), null)
  assert.match(attachmentTarget('shot.png', 'upload-1234', root).path, /shot\.png$/)
  assert.equal(attachmentTarget('../owners.json', 'upload-1234', root), null)
  assert.equal(attachmentTarget('shot.png', '../etc', root), null)
  assert.equal(attachmentTarget('shot.png', 'bad/id', root), null)
  assert.equal(attachmentTarget('archive.zip', 'upload-1234', root), null)
})

test('the preview API streams owner-only image bytes, supports ranges and rejects escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-attachments-preview-'))
  const dir = join(root, 'upload-1234')
  await mkdir(dir)
  const bytes = Buffer.from('0123456789')
  await writeFile(join(dir, 'shot.png'), bytes)
  const { request, setPrincipal } = serve(root)
  const url = '/api/kode/attachment?upload_id=upload-1234&name=shot.png'

  const full = await request('GET', url)
  assert.equal(full.status, 200)
  assert.equal(full.headers['content-type'], 'image/png')
  assert.equal(full.headers['content-length'], 10)
  assert.equal(full.headers['x-content-type-options'], 'nosniff')
  assert.equal(full.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.equal(full.headers.vary, 'Authorization')
  assert.match(full.headers.etag, /^W\/"/)
  assert.deepEqual(full.body, bytes)

  const notModified = await request('GET', url, { 'if-none-match': `"other", ${full.headers.etag}` })
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.etag, full.headers.etag)
  assert.equal(notModified.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.equal(notModified.headers.vary, 'Authorization')
  assert.equal(notModified.headers['x-content-type-options'], 'nosniff')
  assert.equal(notModified.body.length, 0)

  const headNotModified = await request('HEAD', url, { 'if-none-match': full.headers.etag })
  assert.equal(headNotModified.status, 304)
  assert.equal(headNotModified.headers.vary, 'Authorization')
  assert.equal(headNotModified.body.length, 0)

  const strongMatch = await request('GET', url, { 'if-none-match': full.headers.etag.slice(2) })
  assert.equal(strongMatch.status, 304)
  assert.equal(strongMatch.body.length, 0)

  const range = await request('GET', url, { range: 'bytes=3-6' })
  assert.equal(range.status, 206)
  assert.equal(range.headers['content-range'], 'bytes 3-6/10')
  assert.equal(range.headers['accept-ranges'], 'bytes')
  assert.equal(range.headers.etag, full.headers.etag)
  assert.equal(range.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.equal(range.headers.vary, 'Authorization')
  assert.equal(range.body.toString(), '3456')

  const suffix = await request('GET', url, { range: 'bytes=-2' })
  assert.equal(suffix.status, 206)
  assert.equal(suffix.body.toString(), '89')

  // Malformed or multi-range headers are ignored and serve 200 full content
  for (const ignoredRange of ['bytes=1-2,4-5', 'bytes=0-1, 3-4', 'bytes=', 'bytes=-', 'bytes=abc-def', 'items=0-3', '']) {
    const ignored = await request('GET', url, { range: ignoredRange })
    assert.equal(ignored.status, 200, `ignored range: ${ignoredRange}`)
    assert.equal(ignored.headers['content-range'], undefined)
    assert.equal(ignored.headers['content-length'], 10)
    assert.deepEqual(ignored.body, bytes)
    assert.equal(rangeOf(ignoredRange, 10), null)
  }

  // Syntactically valid but unsatisfiable single byte ranges return 416 + Content-Range: bytes */size
  for (const unsatisfiable of ['bytes=99-', 'bytes=10-', 'bytes=10-12', 'bytes=6-3', 'bytes=-0']) {
    const invalid = await request('GET', url, { range: unsatisfiable })
    assert.equal(invalid.status, 416, `unsatisfiable range: ${unsatisfiable}`)
    assert.equal(invalid.headers['content-range'], 'bytes */10')
    assert.equal(invalid.headers.vary, 'Authorization')
    assert.equal(rangeOf(unsatisfiable, 10), null)
  }

  // Empty 0-byte media file: no Range or multi-range -> 200 empty; single byte-range (bytes=0-, bytes=-0, bytes=-2) -> 416 bytes */0
  const emptyPath = join(dir, 'empty.mp4')
  await writeFile(emptyPath, '')
  const emptyUrl = '/api/kode/attachment?upload_id=upload-1234&name=empty.mp4'
  const emptyFull = await request('GET', emptyUrl)
  assert.equal(emptyFull.status, 200)
  assert.equal(emptyFull.headers['content-length'], 0)
  assert.equal(emptyFull.headers.vary, 'Authorization')
  const emptyMulti = await request('GET', emptyUrl, { range: 'bytes=0-1,2-3' })
  assert.equal(emptyMulti.status, 200)
  assert.equal(emptyMulti.headers['content-length'], 0)
  for (const emptyUnsatisfiable of ['bytes=0-', 'bytes=0-0', 'bytes=-0', 'bytes=-2']) {
    const rejected = await request('GET', emptyUrl, { range: emptyUnsatisfiable })
    assert.equal(rejected.status, 416, `empty file range: ${emptyUnsatisfiable}`)
    assert.equal(rejected.headers['content-range'], 'bytes */0')
    assert.equal(rangeOf(emptyUnsatisfiable, 0), null)
  }

  await symlink('/dev/null', join(dir, 'outside.mp4'))
  assert.equal((await request('GET', url.replace('shot.png', 'outside.mp4'), { 'if-none-match': '*' })).status, 403)

  const head = await request('HEAD', url)
  assert.equal(head.status, 200)
  assert.equal(head.headers.etag, full.headers.etag)
  assert.equal(head.headers.vary, 'Authorization')
  assert.equal(head.body.length, 0)

  const mp4Path = join(dir, 'clip.mp4')
  await writeFile(mp4Path, Buffer.from('mp4-bytes!'))
  const mp4Url = '/api/kode/attachment?upload_id=upload-1234&name=clip.mp4'
  const mp4First = await request('GET', mp4Url)
  assert.equal(mp4First.status, 200)
  assert.equal(mp4First.headers['content-type'], 'video/mp4')
  assert.equal(mp4First.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.match(mp4First.headers.etag, /^W\/"/)
  const mp4Cached = await request('GET', mp4Url, { 'if-none-match': mp4First.headers.etag, range: 'bytes=0-3' })
  assert.equal(mp4Cached.status, 304)
  assert.equal(mp4Cached.headers.etag, mp4First.headers.etag)
  assert.equal(mp4Cached.body.length, 0)
  const nextTime = new Date(Date.now() + 10000)
  await utimes(mp4Path, nextTime, nextTime)
  const mp4Updated = await request('GET', mp4Url, { 'if-none-match': mp4First.headers.etag, range: 'bytes=0-3' })
  assert.equal(mp4Updated.status, 206)
  assert.notEqual(mp4Updated.headers.etag, mp4First.headers.etag)
  assert.equal(mp4Updated.headers['content-range'], 'bytes 0-3/10')
  assert.equal(mp4Updated.body.toString(), 'mp4-')

  assert.equal((await request('GET', '/api/kode/attachment?upload_id=upload-1234&name=missing.png', { 'if-none-match': '*' })).status, 404)
  assert.equal((await request('GET', '/api/kode/attachment?upload_id=upload-1234&name=archive.zip')).status, 400)
  assert.equal((await request('GET', '/api/kode/attachment?upload_id=../etc&name=shot.png')).status, 400)
  assert.equal((await request('POST', url)).status, 405)
  setPrincipal('guest')
  assert.equal((await request('GET', url, { 'if-none-match': '*' })).status, 403)
})

test('workspace references distinguish media, list folders and download bounded archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-workspace-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'folder')
  await mkdir(folder)
  await writeFile(join(folder, 'clip.mp4'), '0123456789')
  await writeFile(join(folder, 'source.rs'), 'fn main() {}')
  if (process.platform !== 'win32') await symlink('/dev/null', join(folder, 'escape.mp4'))
  const { request, setPrincipal } = serve(root, true)
  const url = (action, path) => '/api/kode/fs/' + action + '?' + new URLSearchParams({ path, session_id: 'test-session' })
  for (const [path, kind] of [[root, 'directory'], ['folder', 'directory'], ['folder/clip.mp4', 'video'], ['folder/source.rs', 'file']]) {
    const reply = await request('GET', url('stat', path))
    assert.equal(reply.status, 200)
    assert.equal(JSON.parse(reply.body).kind, kind)
  }
  for (const path of [root, '.']) {
    const reply = await request('GET', url('list', path))
    assert.equal(reply.status, 200)
    assert.equal(JSON.parse(reply.body).atRoot, true)
    assert.deepEqual(JSON.parse(reply.body).entries.map(entry => entry.name), ['folder'])
  }
  const listing = await request('GET', url('list', 'folder'))
  assert.deepEqual(JSON.parse(listing.body).entries.map(entry => entry.name).sort(), ['clip.mp4', 'source.rs'])
  const original = await request('GET', url('download', 'folder/source.rs'))
  assert.match(original.headers['content-disposition'], /^attachment;/)
  assert.equal(original.body.toString(), 'fn main() {}')
  const ranged = await request('GET', url('media', 'folder/clip.mp4'), { range: 'bytes=2-4' })
  assert.equal(ranged.status, 206)
  assert.equal(ranged.body.toString(), '234')
  const archive = await request('GET', url('archive', 'folder'))
  assert.equal(archive.status, 200)
  assert.deepEqual(Object.keys(unzipSync(archive.body)).sort(), ['clip.mp4', 'source.rs'])
  await truncate(join(folder, 'clip.mp4'), 33 * 1024 * 1024)
  assert.equal((await request('GET', url('archive', 'folder'))).status, 413)
  setPrincipal('guest')
  assert.equal((await request('GET', url('stat', 'folder'))).status, 403)
})

test('non-partner sessions remain confined to their authorized workspace roots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-cross-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = join(root, 'bot'), workspace = join(root, 'nienie')
  await Promise.all([mkdir(bot), mkdir(workspace), mkdir(join(root, 'private'))])
  await symlink(join(root, 'private'), join(workspace, 'escape'))
  const { request, setPrincipal } = serve(bot, true, async (id, cwd) => {
    assert.equal(id, 'test-session')
    assert.equal(cwd, bot)
    return [workspace]
  })
  const read = (action, path) => request('GET', '/api/kode/fs/' + action + '?' + new URLSearchParams({ path, session_id: 'test-session' }))
  for (const action of ['stat', 'list']) {
    assert.equal((await read(action, workspace)).status, 200)
    assert.equal((await read(action, join(root, 'private'))).status, 403)
    assert.equal((await read(action, join(workspace, 'escape'))).status, 403)
  }
  setPrincipal('guest')
  assert.equal((await read('stat', workspace)).status, 403)
})

const openUrl = '/api/kode/fs/open-external'
const statUrl = (path, session_id = 'test-session') => '/api/kode/fs/stat?' + new URLSearchParams({ path, session_id })

function assertOpenError(response, status) {
  assert.equal(response.status, status)
  assert.equal(response.headers['content-type'], 'application/json')
  assert.ok(JSON.parse(response.body).error.trim())
}

test('external HTML requires an owner, POST and bounded JSON', async t => {
  const openBrowser = t.mock.fn()
  const { request, setPrincipal } = serve(tmpdir(), true, [], { openBrowser })
  setPrincipal('guest')
  assertOpenError(await request('POST', openUrl, {}, '{'), 403)
  setPrincipal('owner')
  assertOpenError(await request('POST', openUrl, { 'sec-fetch-site': 'cross-site' }, '{'), 403)
  assertOpenError(await request('POST', openUrl, { origin: 'https://other.example', host: 'localhost' }, '{'), 403)
  for (const method of ['GET', 'HEAD', 'PUT']) assert.equal((await request(method, openUrl)).status, 405)
  assert.equal((await request('POST', openUrl, {}, '{')).status, 400)
  const tooBig = await request('POST', openUrl, {}, JSON.stringify({ path: '文'.repeat(6000) }))
  assert.equal(tooBig.status, 413)
  assert.equal(tooBig.headers.connection, 'close')
  assert.equal((await request('POST', openUrl, {}, [' '.repeat(16384), '{}'])).status, 413)
  assert.equal(openBrowser.mock.callCount(), 0)
})

test('external HTML rejects non-local, out-of-root and non-HTML targets before opening', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-open-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside.html')
  const html = join(workspace, 'page.html')
  const script = join(workspace, 'page.js')
  await mkdir(workspace)
  await Promise.all([outside, html].map(path => writeFile(path, '')))
  await mkdir(join(workspace, 'folder.html'))
  const openBrowser = t.mock.fn()
  const { request } = serve(workspace, true, [], { openBrowser })
  const post = (path, session_id = 'test-session') => request('POST', openUrl, {}, JSON.stringify({ path, session_id }))
  for (const key of ['node_id', 'device_id']) {
    const body = { path: html, session_id: 'test-session' }
    assertOpenError(await request('POST', openUrl, {}, JSON.stringify({ ...body, [key]: 'remote' })), 404)
    assertOpenError(await request('POST', `${openUrl}?${key}=remote`, {}, JSON.stringify(body)), 404)
  }
  for (const path of [undefined, 42, '', '   ', 'missing-rel.html', join(workspace, 'missing.htm'), join(workspace, 'folder.html')]) {
    assertOpenError(await post(path), 404)
  }
  assert.equal((await post(html, '123')).status, 404)
  assertOpenError(await post(outside), 403)
  assert.equal((await post('../outside.html')).status, 403)
  assert.equal((await post(`${workspace}/../outside.html`)).status, 403)
  for (const path of [script, join(workspace, 'page.html.txt'), join(workspace, 'page.sh')]) {
    await writeFile(path, '')
    assertOpenError(await post(path), 415)
  }
  if (process.platform !== 'win32') {
    await symlink(outside, join(workspace, 'escape.htm'))
    await symlink(script, join(workspace, 'fake.html'))
    assert.equal((await post(join(workspace, 'escape.htm'))).status, 403)
    assert.equal((await post(join(workspace, 'fake.html'))).status, 415)
  }
  assert.equal(openBrowser.mock.callCount(), 0)
})

test('owner can probe and open local HTML artifacts without granting general file access', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-artifacts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'workspace'), registered = join(home, 'registered'), worktreeRoot = join(home, 'custom')
  await mkdir(cwd)
  const openBrowser = t.mock.fn()
  const { request } = serve(cwd, true, { roots: [registered], worktreeRoot }, { home, openBrowser })
  const post = (path, session_id) => request('POST', openUrl, { 'sec-fetch-site': 'same-origin' }, JSON.stringify({ path, session_id }))
  const roots = ['.gemini', '.kode', '.claude', '.codex', '.dsh', '.local/share/kode/worktrees', 'custom', 'registered']
  for (const root of roots) {
    const dir = join(home, root, 'brain')
    await mkdir(dir, { recursive: true })
    const file = join(dir, '设计稿.HTM')
    await writeFile(file, `<h1>${root}</h1>`)
    const canonical = await realpath(file)
    for (const [path, id] of [[`~/${root}/brain/设计稿.HTM`, 'test-session'], [file, 'archived']]) {
      const probe = await request('GET', statUrl(path, id))
      assert.equal(probe.status, 200, path)
      assert.equal(JSON.parse(probe.body).absolutePath, canonical)
      const download = await request('GET', statUrl(path, id).replace('/stat?', '/download?'), { 'sec-fetch-site': 'same-origin' })
      assert.equal(download.status, 200, `download ${path}`)
      assert.equal(download.headers['content-type'], 'application/octet-stream')
      assert.equal(download.headers['x-content-type-options'], 'nosniff')
      assert.match(download.headers['content-disposition'], /^attachment;/)
      assert.equal(download.body.toString('utf8'), `<h1>${root}</h1>`)
      assert.equal((await post(path, id)).status, 200, path)
      assert.deepEqual(openBrowser.mock.calls.at(-1).arguments, [canonical])
    }
  }
  const file = join(home, '.gemini', 'brain', 'design.html')
  await writeFile(file, '<!doctype html><p>artifact</p>')
  assert.equal((await post('~/.gemini/brain/design.html', 'archived')).status, 200)
  const backend = { call: t.mock.fn(async () => { throw Object.assign(new Error(), { status: 404 }) }) }
  const native = serve(cwd, true, [], { home, backend, openBrowser })
  assert.equal((await native.request('GET', statUrl('~/.gemini/brain/design.html', '123'))).status, 200)
  const nativeDownload = await native.request('GET', statUrl('~/.gemini/brain/design.html', '123').replace('/stat?', '/download?'))
  assert.equal(nativeDownload.status, 200)
  assert.equal(nativeDownload.body.toString('utf8'), '<!doctype html><p>artifact</p>')
  assert.equal((await native.request('GET', statUrl('other.txt', '123'))).status, 404)
  assert.equal(backend.call.mock.callCount(), 1)
  for (const action of ['media', 'list', 'archive']) {
    assert.equal((await request('GET', statUrl(file).replace('/stat?', `/${action}?`))).status, 403)
  }
  // Cross-origin requests for out-of-workspace HTML artifacts are rejected on both stat and download
  for (const crossHeaders of [
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'https://other.example', host: 'localhost' },
  ]) {
    assert.equal((await request('GET', statUrl(file), crossHeaders)).status, 403)
    assert.equal((await request('GET', statUrl(file, 'archived'), crossHeaders)).status, 403)
    assert.equal((await request('GET', statUrl('~/.gemini/brain/missing.html'), crossHeaders)).status, 403)
    assert.equal((await request('GET', statUrl(file).replace('/stat?', '/download?'), crossHeaders)).status, 403)
  }
  for (const traversalPath of [
    '~/.gemini/brain/../brain/design.html',
    `${home}/.gemini/brain/../brain/design.html`,
    '../.gemini/brain/design.html',
  ]) {
    assert.equal((await request('GET', statUrl(traversalPath).replace('/stat?', '/download?'))).status, 403, traversalPath)
  }
  const privateFile = join(home, '.gemini', 'settings.json')
  await writeFile(privateFile, '{}')
  assert.equal((await request('GET', statUrl(privateFile))).status, 403)
  assert.equal((await request('GET', statUrl(privateFile).replace('/stat?', '/download?'))).status, 403)
  await mkdir(join(home, '.gemini', 'folder.html'))
  assert.equal((await request('GET', statUrl('~/.gemini/folder.html'))).status, 404)
  assert.equal((await request('GET', statUrl('~/.gemini/folder.html').replace('/stat?', '/download?'))).status, 404)
  assertOpenError(await post('brain/设计稿.HTM', 'archived'), 404)
  assert.equal((await request('GET', statUrl('brain/设计稿.HTM', 'archived'))).status, 404)
  assert.equal((await request('GET', statUrl('brain/设计稿.HTM', 'archived').replace('/stat?', '/download?'))).status, 404)
  const outside = join(home, 'outside.html')
  await writeFile(outside, '<p>outside</p>')
  assertOpenError(await post(outside, 'test-session'), 403)
  assert.equal((await request('GET', statUrl(outside))).status, 403)
  assert.equal((await request('GET', statUrl(outside).replace('/stat?', '/download?'))).status, 403)
  const broad = serve(cwd, true, { worktreeRoot: tmpdir() }, { home, openBrowser })
  assert.equal((await broad.request('GET', statUrl(outside))).status, 403)
  assert.equal((await broad.request('GET', statUrl(outside).replace('/stat?', '/download?'))).status, 403)
  if (process.platform !== 'win32') {
    for (const [name, target, status] of [['escape.html', outside, 403], ['fake.html', privateFile, 415]]) {
      const link = join(home, '.gemini', name)
      await symlink(target, link)
      assert.equal((await request('GET', statUrl(link))).status, status)
      assert.equal((await request('GET', statUrl(link).replace('/stat?', '/download?'))).status, status)
      assertOpenError(await post(link, 'test-session'), status)
    }
    const outsideDir = join(home, 'outside-dir')
    await mkdir(outsideDir)
    await writeFile(join(outsideDir, 'page.html'), '<p>escaped</p>')
    await rm(join(home, '.codex'), { recursive: true, force: true })
    await symlink(outsideDir, join(home, '.codex'))
    assert.equal((await request('GET', statUrl('~/.codex/page.html'))).status, 403)
    assert.equal((await request('GET', statUrl('~/.codex/page.html').replace('/stat?', '/download?'))).status, 403)
  }
  assert.equal(openBrowser.mock.callCount(), roots.length * 2 + 1)
})

test('local partners can open unregistered HTML but sensitive and remote targets stay blocked', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-partner-html-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'workspace'), secret = join(home, '.ssh', 'page.html')
  await Promise.all([mkdir(cwd), mkdir(join(home, '.ssh'))])
  const page = join(home, 'page.html')
  await Promise.all([writeFile(secret, ''), writeFile(page, '')])
  const openBrowser = t.mock.fn()
  const { request } = serve(cwd, true, { localPartner: true }, { home, openBrowser })
  const post = path => request('POST', openUrl, {}, JSON.stringify({ path, session_id: 'test-session' }))
  assert.equal((await post(page)).status, 200)
  assert.deepEqual(openBrowser.mock.calls[0].arguments, [await realpath(page)])
  const paths = [secret, '~/.ssh/page.html']
  if (process.platform !== 'win32') {
    const link = join(cwd, 'alias.html')
    await symlink(secret, link)
    paths.push(link)
  }
  for (const path of paths) {
    assertOpenError(await post(path), 403)
    assert.equal((await request('GET', statUrl(path))).status, 403)
    assert.equal((await request('GET', statUrl(path).replace('/stat?', '/download?'))).status, 403)
  }
  const archived = serve(null, true, [home], { home, openBrowser })
  assertOpenError(await archived.request('POST', openUrl, {}, JSON.stringify({ path: secret, session_id: 'archived' })), 403)
  assert.equal((await archived.request('GET', statUrl(secret, 'archived'))).status, 403)
  const remote = serve({ remote: true }, true, [home], { home, openBrowser })
  assertOpenError(await remote.request('POST', openUrl, {}, JSON.stringify({ path: page, session_id: 'test-session' })), 404)
  assert.equal((await remote.request('GET', statUrl(page))).status, 404)
  assert.equal(openBrowser.mock.callCount(), 1)
})

test('external HTML opens canonical workspace, upload and registered paths and reports launch failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-open-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace'), registered = join(root, 'registered')
  const uploads = join(tmpdir(), 'kode-attachments')
  await Promise.all([mkdir(workspace), mkdir(registered), mkdir(uploads, { recursive: true })])
  const upload = await mkdtemp(join(uploads, 'kode-open-'))
  t.after(() => rm(upload, { recursive: true, force: true }))
  const openBrowser = t.mock.fn()
  const { request } = serve(workspace, true, [registered], { openBrowser })
  const post = body => request('POST', openUrl, {}, JSON.stringify(body))
  const files = [
    { path: join(workspace, '文 档.html'), session_id: 'test-session' },
    { path: '文 档.html', session_id: 'test-session' },
    { path: join(upload, 'preview.htm'), sessionId: 'test-session' },
    { path: join(registered, 'index.HTML'), session_id: 'test-session' },
  ]
  for (const file of files) {
    if (file.path.startsWith('/')) await writeFile(file.path, '')
  }
  if (process.platform !== 'win32') {
    const alias = join(workspace, 'alias.htm')
    await symlink(files[0].path, alias)
    files.push({ path: alias, session_id: 'test-session' })
  }
  for (const body of files) {
    const canonical = await realpath(body.path.startsWith('/') ? body.path : join(workspace, body.path))
    const response = await post(body)
    assert.equal(response.status, 200)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(response.body), { ok: true, path: canonical })
    assert.deepEqual(openBrowser.mock.calls.at(-1).arguments, [canonical])
  }
  assert.equal(openBrowser.mock.callCount(), files.length)
  const openExternal = t.mock.fn(async () => { throw new Error('Launch failed') })
  const failing = serve(workspace, true, [], { openExternal })
  const bytes = Buffer.from(JSON.stringify(files[0]))
  const split = bytes.indexOf('文') + 1
  const failed = await failing.request('POST', openUrl, {}, [bytes.subarray(0, split), bytes.subarray(split)])
  assert.equal(openExternal.mock.callCount(), 1)
  assert.equal(failed.status, 500)
  assert.ok(JSON.parse(failed.body).error)
})

test('HTML opener prefers the native browser intent and falls back to macOS open on failure', async t => {
  const path = '/example/page.html'
  const openNativePath = t.mock.fn()
  const run = t.mock.fn()
  const options = { platform: 'darwin', loadNative: async () => ({ openNativePath }), run }
  await openHtmlInBrowser(path, options)
  const [target, signal] = openNativePath.mock.calls[0].arguments
  assert.equal(target, path)
  assert.ok(signal instanceof AbortSignal)
  assert.equal(run.mock.callCount(), 0)
  openNativePath.mock.mockImplementation(async () => { throw new Error('Browser removed') })
  await openHtmlInBrowser(path, options)
  assert.deepEqual(run.mock.calls[0].arguments.slice(0, 2), ['open', [path]])
})

test('standalone HTML opener selects the HTTPS browser and uses shell-free platform commands', async () => {
  const path = '/example/my page.html'
  const commands = []
  const loadNative = async () => { throw new Error('Module unavailable') }
  const run = async (command, args) => {
    commands.push([command, args])
    if (command === 'defaults') return { stdout: `{
      LSHandlerPreferredVersions = { LSHandlerRoleAll = 1; };
      LSHandlerRoleAll = "example.browser"; LSHandlerURLScheme = https;
    }` }
    if (args[0] === '-b') throw new Error('Browser removed')
    if (command === 'explorer.exe') throw Object.assign(new Error('Delegated'), { code: 1 })
  }
  await openHtmlInBrowser(path, { platform: 'darwin', loadNative, run })
  await openHtmlInBrowser(path, { platform: 'linux', loadNative, run })
  await openHtmlInBrowser('C:\\文档\\a,b=c.htm', { platform: 'win32', loadNative, run })
  assert.deepEqual(commands, [
    ['defaults', ['read', 'com.apple.LaunchServices/com.apple.launchservices.secure']],
    ['open', ['-b', 'example.browser', path]],
    ['open', [path]],
    ['xdg-open', [path]],
    ['explorer.exe', ['file:///C:/文档/a%2Cb%3Dc.htm']],
  ])

})

test('owner can stat, list, download, stream and archive an unregistered local partner directory', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-partner-unregistered-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'bot-seat'), defaults = join(home, 'bot-default'), bound = join(home, 'bound')
  const child = join(home, 'related'), registered = join(home, 'registered')
  const project = join(home, 'Projects', 'fish-wechat'), external = join(home, 'Downloads', 'unregistered')
  for (const directory of [cwd, defaults, bound, child, registered, project, external]) await mkdir(directory, { recursive: true })
  await writeFile(join(external, 'source.js'), 'export const unregistered = true')
  await writeFile(join(external, 'pond.png'), Buffer.from('PNG fixture'))
  await writeFile(join(project, 'unique-in-project.js'), 'export const found = true')
  await writeFile(join(defaults, 'precedence.js'), 'default')
  await writeFile(join(bound, 'precedence.js'), 'bound')
  await writeFile(join(child, 'precedence.js'), 'related')
  if (process.platform !== 'win32') await symlink(join(project, 'unique-in-project.js'), join(external, 'skip.js'))
  const { request, setPrincipal } = serve(cwd, true, async () => ({
    localPartner: true, roots: [defaults, bound, child, registered],
  }), { home })
  const url = (action, path, extras = {}) =>
    '/api/kode/fs/' + action + '?' + new URLSearchParams({ path, session_id: 'test-session', ...extras })
  const info = await request('GET', url('stat', '~/Downloads/unregistered/source.js'))
  assert.equal(info.status, 200)
  const canonical = JSON.parse(info.body).absolutePath
  assert.equal((await request('GET', url('download', canonical))).body.toString(), 'export const unregistered = true')
  const media = await request('GET', url('media', join(external, 'pond.png')))
  assert.equal(media.status, 200)
  assert.equal(media.headers['content-type'], 'image/png')
  assert.equal(media.body.toString(), 'PNG fixture')
  const list = await request('GET', url('list', external))
  assert.equal(list.status, 200)
  assert.equal(JSON.parse(list.body).atRoot, false)
  const archive = await request('GET', url('archive', external))
  assert.equal(archive.status, 200)
  assert.deepEqual(Object.keys(unzipSync(archive.body)).sort(), ['pond.png', 'source.js'])
  assert.equal((await request('GET', url('download', 'precedence.js'))).body.toString(), 'default')
  await writeFile(join(cwd, 'precedence.js'), 'cwd')
  assert.equal((await request('GET', url('download', 'precedence.js'))).body.toString(), 'cwd')
  assert.equal((await request('GET', url('download', 'unique-in-project.js'))).body.toString(), 'export const found = true')
  assert.equal(JSON.parse((await request('GET', url('stat', 'fish-wechat'))).body).kind, 'directory')
  assert.equal((await request('GET', url('stat', 'no-such-file'))).status, 404)
  assert.equal((await request('GET', url('stat', canonical, { node_id: 'remote' }))).status, 404)
  assert.equal((await request('GET', url('stat', canonical, { session_id: 'remote-session' }))).status, 404)
  if (process.platform !== 'win32') {
    assert.equal((await request('GET', url('download', '/dev/null'))).status, 404)
    assert.equal((await request('GET', url('archive', '/'))).status, 403)
  }
  setPrincipal('guest')
  assert.equal((await request('GET', url('download', canonical))).status, 403)
})

test('preview lineage rejects a numeric child ID belonging to a different session', async () => {
  const rows = {
    12: { cwd: '/current', aliases: ['session-current', 'kode:runtime:gui:12'] },
    'session-parent': { cwd: '/unrelated' },
  }
  const { ancestry } = await previewSessionLineage('12', {
    'session-old': { child_id: 12, parent: 'session-parent' },
  }, id => rows[id], 'local')
  assert.deepEqual(ancestry.map(row => row.id), ['12'])
})

test('preview lineage skips null descendants from liveOnly readers without pushing cold subtrees', async () => {
  const seen = []
  const liveRows = {
    root: { cwd: '/root' },
    'live-child': { cwd: '/live-child' },
    'live-grandchild': { cwd: '/live-grandchild' },
  }
  const links = {
    'cold-child': { parent: 'root' },
    'grandchild-under-cold': { parent: 'cold-child' },
    'live-child': { parent: 'root' },
    'live-grandchild': { parent: 'live-child' },
  }
  const { ancestry, related } = await previewSessionLineage('root', links, id => liveRows[id] ?? null, 'local', {
    descendantReader: async () => id => {
      seen.push(id)
      return liveRows[id] ?? null
    },
  })
  assert.deepEqual(ancestry.map(row => row.id), ['root'])
  assert.deepEqual(related.map(row => row.id), ['root', 'live-child', 'live-grandchild'])
  assert.deepEqual(seen, ['cold-child', 'live-child', 'live-grandchild'])
})

test('authorized workspace files skip registered roots and revalidate stat and media', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-preview-fast-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const image = join(workspace, 'shot.png')
  await writeFile(image, 'png')
  await writeFile(join(root, 'outside.png'), 'private')
  await symlink(join(root, 'outside.png'), join(workspace, 'escape.png'))
  let calls = 0
  const { request } = serve(workspace, true, async () => { calls++; return [] })
  const url = (action, path = 'shot.png') => '/api/kode/fs/' + action + '?' +
    new URLSearchParams({ session_id: 'test-session', path })
  for (const action of ['stat', 'media']) {
    const first = await request('GET', url(action))
    assert.equal(first.status, 200)
    assert.match(first.headers.etag, /^W\//)
    assert.equal(first.headers['cache-control'], 'private, max-age=0, must-revalidate')
    assert.equal(first.headers.vary, 'Authorization')
    const headers = { 'if-none-match': '"unrelated", ' + first.headers.etag.slice(2) }
    const unchanged = await request('GET', url(action), headers)
    assert.equal(unchanged.status, 304)
    assert.equal(unchanged.body.length, 0)
    assert.equal(unchanged.headers.etag, first.headers.etag)
    assert.equal(unchanged.headers.vary, 'Authorization')
    assert.equal(unchanged.headers['x-content-type-options'], 'nosniff')
    const date = new Date(Date.now() + (action === 'stat' ? 5000 : 10000))
    await utimes(image, date, date)
    assert.equal((await request('GET', url(action), headers)).status, 200)
  }
  assert.equal((await request('GET', url('stat', workspace))).status, 200)
  assert.equal((await request('GET', url('download', image))).status, 200)
  assert.equal(calls, 0)
  for (const path of ['escape.png', '../outside.png']) {
    assert.equal((await request('GET', url('media', path), { 'if-none-match': '*' })).status, 403)
  }
  assert.equal(calls, 2)
})

test('HTTP disconnect aborts a lineage lookup before the next descendant', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-preview-abort-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  const entered = Promise.withResolvers(), finished = Promise.withResolvers()
  const reads = []
  let receivedSignal
  const readSession = async (_id, signal) => {
    receivedSignal = signal
    return root
  }
  registerWorkspacePreviewApi({
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => routes.set(route.path, route.handler) },
  }, readSession, null, async (id, _cwd, signal) => {
    assert.equal(signal, receivedSignal)
    try {
      return await previewSessionLineage(id, { first: { parent: id }, second: { parent: id } }, async name => {
        reads.push(name)
        if (name === 'first') {
          const aborted = once(signal, 'abort')
          entered.resolve()
          await aborted
        }
        return { cwd: root }
      }, 'local', { signal })
    } finally {
      finished.resolve()
    }
  })
  const server = createServer((req, res) => {
    routes.get('/api/kode/fs/stat')(req, res).catch(error => res.destroy(error))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const controller = new AbortController()
  const request = fetch(`http://127.0.0.1:${server.address().port}/api/kode/fs/stat?session_id=test&path=missing.png`,
    { signal: controller.signal })
  await entered.promise
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  await finished.promise
  assert.equal(receivedSignal.aborted, true)
  assert.deepEqual(reads, ['test', 'first'])
})

test('native numeric session /api/kode/fs/media pipes ETag, If-None-Match 304, Range 206, and keeps no-store without ETag', async () => {
  const { BackendClient } = await import('../src/backend-client.js')
  const seen = []
  let withEtag = true
  const tag = 'W/"native-123-clip"'
  const backend = new BackendClient('http://127.0.0.1:9870', 'native-token', {
    fetch: async (url, options) => {
      seen.push({ url, headers: options.headers })
      if (withEtag && options.headers['if-none-match'] === tag) {
        return new Response(null, { status: 304, headers: { etag: tag, 'accept-ranges': 'bytes' } })
      }
      const headers = {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        ...(withEtag ? { etag: tag } : {}),
      }
      if (options.headers.range === 'bytes=0-3') {
        return new Response('mp4!', {
          status: 206,
          headers: { ...headers, 'content-range': 'bytes 0-3/8', 'content-length': '4' },
        })
      }
      return new Response('mp4!body', {
        status: 200,
        headers: { ...headers, 'content-length': '8' },
      })
    },
  })
  const { request } = serve(tmpdir(), true, [], { backend })
  const mediaUrl = '/api/kode/fs/media?session_id=123&path=clip.mp4'

  const first = await request('GET', mediaUrl)
  assert.equal(first.status, 200)
  assert.equal(first.headers.etag, tag)
  assert.equal(first.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.equal(first.headers.vary, 'Authorization')
  assert.equal(first.body.toString(), 'mp4!body')

  const cached = await request('GET', mediaUrl, { 'if-none-match': tag })
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.etag, tag)
  assert.equal(cached.headers['cache-control'], 'private, max-age=0, must-revalidate')
  assert.equal(cached.headers.vary, 'Authorization')
  assert.equal(cached.body.length, 0)
  assert.equal(seen.at(-1).headers['if-none-match'], tag)

  const partial = await request('GET', mediaUrl, { range: 'bytes=0-3' })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.etag, tag)
  assert.equal(partial.headers['content-range'], 'bytes 0-3/8')
  assert.equal(partial.body.toString(), 'mp4!')

  withEtag = false
  const unversioned = await request('GET', mediaUrl)
  assert.equal(unversioned.status, 200)
  assert.equal(unversioned.headers.etag, undefined)
  assert.equal(unversioned.headers['cache-control'], 'private, no-store')
})
