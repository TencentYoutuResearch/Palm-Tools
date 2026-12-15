import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createViewDiagnostics, diagnosticId, rendererError, remoteScope } from '../view-diagnostics.mjs'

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

test('renderer errors keep frames from DSH combo URLs with ?…&rev= queries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-view-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'views.jsonl')
  const log = createViewDiagnostics(file, () => ({ bundle: 'abcdef0' }))
  await log('js-error', { extension: 'kode.new-ui', name: 'dsh', fragment: 'private-session' },
    rendererError('Error: secret-token\n at run (http://example.com/plugins/??dsh-client-ui-conversation.js?bundle=chat&rev=abc123:3706:12)\n at send (http://example.com/plugins/??dsh-api-session-controller.js?bundle=chat&rev=abc123:17997:8)'))
  const text = await readFile(file, 'utf8')
  assert.doesNotMatch(text, /private|secret|example\.com|rev=|bundle=/)
  const entry = JSON.parse(text)
  assert.equal(entry.errorClass, 'Error')
  assert.deepEqual(entry.frames.map(frame => [frame.line, frame.column]), [[3706, 12], [17997, 8]])
  assert.equal(entry.frames[0].source, diagnosticId('dsh-client-ui-conversation.js'))
  assert.equal(entry.frames[1].source, diagnosticId('dsh-api-session-controller.js'))
})

test('remote-session diagnostics scope is hashed while open and cleared on close', () => {
  const record = { extension: 'kode.new-ui', name: 'dsh' }
  assert.deepEqual(remoteScope(record, { event: 'remote-session', nodeId: 'studio', sessionId: 42 }),
    { nodeId: diagnosticId('studio'), sessionId: diagnosticId(42) })
  assert.deepEqual(record.remoteScope, { nodeId: diagnosticId('studio'), sessionId: diagnosticId(42) })
  assert.deepEqual(remoteScope(record, { event: 'remote-session' }), {})
  assert.equal('remoteScope' in record, false)
})
