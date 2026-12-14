import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { unzipSync } from 'fflate'
import { attachmentMime, attachmentTarget, registerAttachmentPreviewApi, registerWorkspacePreviewApi } from '../src/attachment-preview-api.js'

function serve(root, workspace = false, roots = [], options) {
  const routes = new Map()
  let principalKind = 'owner'
  const context = {
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  if (workspace) registerWorkspacePreviewApi(context, id => id === 'test-session' ? root : null, undefined, typeof roots === 'function' ? roots : async () => roots, options)
  else registerAttachmentPreviewApi(context, { root })
  const request = async (method, url, headers = {}) => {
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
    await routes.get(url.split('?')[0]).handler({ method, url, headers }, res)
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
  assert.deepEqual(full.body, bytes)

  const range = await request('GET', url, { range: 'bytes=3-6' })
  assert.equal(range.status, 206)
  assert.equal(range.headers['content-range'], 'bytes 3-6/10')
  assert.equal(range.body.toString(), '3456')

  const suffix = await request('GET', url, { range: 'bytes=-2' })
  assert.equal(suffix.status, 206)
  assert.equal(suffix.body.toString(), '89')
  const invalid = await request('GET', url, { range: 'bytes=99-' })
  assert.equal(invalid.status, 416)
  assert.equal(invalid.headers['content-range'], 'bytes */10')

  await symlink('/dev/null', join(dir, 'outside.mp4'))
  assert.equal((await request('GET', url.replace('shot.png', 'outside.mp4'))).status, 403)

  const head = await request('HEAD', url)
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)

  assert.equal((await request('GET', '/api/kode/attachment?upload_id=upload-1234&name=missing.png')).status, 404)
  assert.equal((await request('GET', '/api/kode/attachment?upload_id=upload-1234&name=archive.zip')).status, 400)
  assert.equal((await request('GET', '/api/kode/attachment?upload_id=../etc&name=shot.png')).status, 400)
  assert.equal((await request('POST', url)).status, 405)
  setPrincipal('guest')
  assert.equal((await request('GET', url)).status, 403)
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
