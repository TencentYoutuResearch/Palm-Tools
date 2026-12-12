import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { attachmentMime, attachmentTarget, registerAttachmentPreviewApi } from '../src/attachment-preview-api.js'

function serve(root) {
  let registered, principalKind = 'owner'
  registerAttachmentPreviewApi({
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { registered = route; return () => {} } },
  }, { root })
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
    await registered.handler({ method, url, headers }, res)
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
