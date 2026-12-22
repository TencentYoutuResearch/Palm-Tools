import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createViewDiagnostics,
  diagnosticId,
  diagnosticRoute,
  rendererError,
  resourceTimingDiagnostics,
  remoteScope,
  startupDiagnostics,
  viewTiming,
} from '../view-diagnostics.mjs'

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

test('diagnosticRoute hashes URL fragments and paths without retaining origins or queries', () => {
  const fromUrl = diagnosticRoute('http://127.0.0.1:6712/session?token=secret#kode-open-session=abc')
  assert.equal(fromUrl, diagnosticId('kode-open-session=abc'))
  assert.equal(diagnosticRoute('#kode-open-session=abc'), fromUrl)
  assert.equal(diagnosticRoute('http://127.0.0.1:6712/workspace/private?token=secret'), diagnosticId('/workspace/private'))
  assert.equal(diagnosticRoute(''), undefined)
})

test('startupDiagnostics keeps whitelisted stages and numeric timings while dropping arbitrary text', () => {
  assert.deepEqual(
    startupDiagnostics({ event: 'dsh-startup', message: 'composer-editable page_ms=1420' }),
    { phase: 'dsh-hydration', stage: 'composer-editable', pageMs: 1420 },
  )
  assert.deepEqual(
    startupDiagnostics({ event: 'dsh-startup', message: 'partners-rendered page_ms=815 count=6' }),
    { phase: 'dsh-hydration', stage: 'partners-rendered', pageMs: 815, count: 6 },
  )
  const sanitized = startupDiagnostics({
    event: 'dsh-startup',
    message: 'unlisted-secret-token http://127.0.0.1/?token=xyz page_ms=300 user=alice',
  })
  assert.deepEqual(sanitized, { phase: 'dsh-hydration', pageMs: 300 })
  assert.doesNotMatch(JSON.stringify(sanitized), /secret|token|alice|127\.0\.0\.1/)
})

test('viewTiming computes elapsed offsets from Electron load milestones', () => {
  const record = {
    metrics: { createdAt: 1000, loadStartedAt: 1050, domReadyAt: 1300, finishLoadAt: 1650 },
  }
  assert.deepEqual(viewTiming(record, 2100), {
    elapsedMs: 1100,
    loadElapsedMs: 1050,
    sinceDomReadyMs: 800,
    sinceFinishLoadMs: 450,
  })
})

test('resource timing preserves public entry points and fingerprints private paths', () => {
  const timing = { initiatorType: 'img', startTime: 12.4, duration: 5900.2, responseEnd: 5912.6 }
  const sample = resourceTimingDiagnostics({ loadEventStart: 5914.7, documentResponseEnd: 12.4, domContentLoadedEnd: 16.2, resources: [
    { ...timing, name: 'http://127.0.0.1:1234/combo?token=example#fragment', initiatorType: 'script' },
    { ...timing, name: 'https://example.test/private/name?session=example' },
    { ...timing, name: 'http://127.0.0.1:1234/assets/index-DhwETCdw.js', initiatorType: 'script' },
    { ...timing, name: 'data:text/plain,secret' },
  ] })
  assert.deepEqual(sample, {
    phase: 'electron-load', loadEventStartMs: 5915, documentResponseEndMs: 12, domContentLoadedEndMs: 16,
    resources: [
      { url: 'http://127.0.0.1:1234/combo', initiatorType: 'script', startMs: 12, durationMs: 5900, endMs: 5913 },
      { url: 'https://example.test', pathId: diagnosticId('/private/name'), initiatorType: 'img', startMs: 12, durationMs: 5900, endMs: 5913 },
      { url: 'http://127.0.0.1:1234/assets/index-DhwETCdw.js', initiatorType: 'script', startMs: 12, durationMs: 5900, endMs: 5913 },
    ],
  })
})
