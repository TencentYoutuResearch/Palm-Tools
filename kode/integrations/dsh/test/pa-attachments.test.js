import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paInputContent } from '../src/runtime-bridge.js'
import { resolvePaBackendRoute } from '../src/pa-api.js'

test('private chunks never use the ordinary upload route', () => {
  assert.equal(resolvePaBackendRoute('POST', '/api/kode/pa/incognito/42/attachments').path, '/api/v1/pa/incognito/42/attachments')
  assert.equal(resolvePaBackendRoute('POST', '/api/kode/pa/attachments').path, '/api/v1/attachments')
})

test('image-only runtime input uses a native block and confines host reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-input-'))
  const previous = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    const { mkdir } = await import('node:fs/promises')
    const root = join(dir, 'kode-attachments', 'abcdefgh')
    await mkdir(root, { recursive: true })
    const file = { path: join(root, 'a.png'), name: 'a.png', mime: 'image/png', size: 1 }
    await writeFile(file.path, 'a')
    assert.deepEqual(await paInputContent({ text: '', attachments: [file] }), [{ type: 'image', mediaType: file.mime, data: 'YQ==' }])
    file.path = join(dir, 'a.png')
    await writeFile(file.path, 'b')
    await assert.rejects(paInputContent({ attachments: [file] }), /Invalid PA attachment/)
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PA paste and drop use separate queues and revoke private previews on close', async () => {
  const { readFile } = await import('node:fs/promises')
  const { runInNewContext } = await import('node:vm')
  const source = await readFile(new URL('../src/agent-client/composer-attachments.js', import.meta.url), 'utf8')
  const listeners = {}, cleanup = [], requests = [], revoked = [], drafts = []
  const refs = []
  let refIndex = 0
  const hook = runInNewContext(source + '\nuseComposerAttachments', {
    useRef: initial => refs[refIndex++] ??= { current: initial },
    useEffect: fn => cleanup.push(fn()), useState: () => [0, () => {}],
    document: {
      addEventListener: (name, fn) => { listeners[name] = fn },
      removeEventListener: name => { delete listeners[name] },
    },
    window: { __DSH_HOST_PATHS__: { pathFor: file => '/work/' + file.name } },
    URL: { createObjectURL: file => 'blob:' + file.name, revokeObjectURL: url => revoked.push(url) },
    crypto, AbortController, btoa, Map, paRequest: (path, options) => {
      requests.push({ path, signal: options.signal })
      return new Promise(() => {})
    },
  })
  const file = new File(['a'], 'photo.png', { type: 'image/png' })
  const video = new File(['b'], 'demo.mp4', { type: 'video/mp4' })
  const normal = hook('', true, fn => drafts.push(fn('')), {})
  normal.slot.onAddFiles([video])
  assert.deepEqual(drafts, ['@/work/demo.mp4 '])
  refIndex = 0
  const privateFiles = hook('17', true, () => assert.fail('private path leak'), {})
  let prevented = false
  listeners.paste({ clipboardData: { files: [file, file, video] }, preventDefault: () => { prevented = true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prevented, true)
  assert.equal(requests.length, 3)
  assert.ok(requests.every(request => request.path === '/incognito/17/attachments'))
  assert.equal(normal.items.length, 0)
  privateFiles.slot.onRemoveAttachment(privateFiles.items[0].id)
  assert.equal(requests[0].signal.aborted, true)
  cleanup.reverse().forEach(fn => fn())
  assert.ok(requests.every(request => request.signal.aborted))
  assert.deepEqual(revoked, ['blob:photo.png', 'blob:photo.png'])
})

test('private transcript resolves only the active session preview map', async () => {
  const { readFile } = await import('node:fs/promises')
  const { runInNewContext } = await import('node:vm')
  const source = await readFile(new URL('../src/agent-client/composer-attachments.js', import.meta.url), 'utf8')
  const split = runInNewContext(source + '\nsplitPaUserMessage', {})
  const path = '/private/attachments/abcdefgh/a.png'
  const previews = new Map([[path, { src: 'blob:a.png' }]])
  const message = split('hello\nAttached file: ' + path, previews)
  assert.equal(message.text, 'hello')
  assert.equal(message.attachments[0].src, 'blob:a.png')
  previews.clear()
  assert.equal(split('Attached file: ' + path, previews).attachments.length, 0)
})
