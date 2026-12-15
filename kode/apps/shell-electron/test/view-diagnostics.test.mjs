import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createViewDiagnostics, rendererError } from '../view-diagnostics.mjs'

test('view diagnostics rotate and retain coordinates without recording URLs or identifiers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-view-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'views.jsonl')
  await writeFile(file, Buffer.alloc(1024 * 1024))
  const log = createViewDiagnostics(file, () => ({ bundle: 'abcdef0' }))
  await log('js-error', { extension: 'kode.new-ui', name: 'dsh', fragment: 'private-session' },
    rendererError('TypeError: secret-token\n at render (http://example.com/private/app.js:48:10)'))
  const text = await readFile(file, 'utf8')
  assert.doesNotMatch(text, /private|secret|example\.com/)
  const entry = JSON.parse(text)
  assert.equal(entry.errorClass, 'TypeError')
  assert.equal(entry.frames[0].line, 48)
  assert.equal(entry.frames[0].column, 10)
  assert.equal((await readFile(file + '.1')).length, 1024 * 1024)
})
