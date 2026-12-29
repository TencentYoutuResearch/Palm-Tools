import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALLOWED_SUBSCRIBER_LABELS,
  CONSOLE_ERROR_DIAGNOSTIC_MAX_PER_WINDOW,
  CONSOLE_ERROR_DIAGNOSTIC_WINDOW_MS,
  CONSOLE_ERROR_MAX_FRAMES,
  WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW,
  WALLPAPER_DIAGNOSTIC_WINDOW_MS,
  WALLPAPER_TIMING_STAGES,
  allowConsoleErrorDiagnostic,
  allowWallpaperDiagnostic,
  createViewDiagnostics,
  diagnosticId,
  diagnosticRoute,
  rendererError,
  resourceTimingDiagnostics,
  remoteScope,
  startupDiagnostics,
  viewTiming,
  wallpaperDiagnostics,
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

test('wallpaperDiagnostics keeps whitelisted stages, numeric timings, booleans and enums while stripping sensitive or unknown fields', () => {
  for (const stage of WALLPAPER_TIMING_STAGES) {
    const parsed = wallpaperDiagnostics({ stage, navId: 7, elapsedMs: 18.4, pageMs: 512.6, hintUsed: true })
    assert.equal(parsed?.phase, 'dsh-wallpaper')
    assert.equal(parsed?.stage, stage)
    assert.equal(parsed?.navId, 7)
    assert.equal(parsed?.rendererElapsedMs, 18)
    assert.equal(parsed?.pageMs, 513)
    assert.equal(parsed?.hintUsed, true)
  }

  const sanitized = wallpaperDiagnostics({
    event: 'wallpaper-timing',
    stage: 'playing',
    navId: 3,
    elapsedMs: 94.2,
    pageMs: 1620.8,
    hintUsed: true,
    cacheLikely: true,
    partnerMain: false,
    pooledHit: true,
    hostKind: 'remote',
    mode: 'motion',
    readyState: 4,
    errorKind: 'PlayError',
    url: 'http://127.0.0.1:6712/api/kode/avatars/background?avatar=gallery%2Fsecret-girl&token=tok_secret_99',
    src: '/Users/alice/private/wallpaper.mp4',
    path: '/Users/alice/private/wallpaper.mp4',
    sessionId: 'sess-secret-plaintext-12345',
    avatarId: 'gallery/secret-girl',
    botId: 'bot-secret',
    token: 'tok_secret_99',
    host: 'ssh:10.88.99.100/home/alice',
    message: 'secret-message',
    unknownExtra: { nested: 'secret' },
  })
  assert.deepEqual(sanitized, {
    phase: 'dsh-wallpaper',
    stage: 'playing',
    navId: 3,
    rendererElapsedMs: 94,
    pageMs: 1621,
    hintUsed: true,
    cacheLikely: true,
    partnerMain: false,
    pooledHit: true,
    hostKind: 'remote',
    mode: 'motion',
    readyState: 4,
  })
  assert.doesNotMatch(
    JSON.stringify(sanitized),
    /secret|tok_|alice|127\.0\.0\.1|10\.88|sessionId|avatarId|botId|wallpaper\.mp4|PlayError/,
  )

  const videoErr = wallpaperDiagnostics({
    stage: 'video-error',
    navId: 4,
    elapsedMs: -0,
    pageMs: 640,
    hintUsed: false,
    hostKind: 'local',
    mode: 'motion',
    readyState: -0,
    errorKind: 'MediaError(4)',
  })
  assert.deepEqual(videoErr, {
    phase: 'dsh-wallpaper',
    stage: 'video-error',
    navId: 4,
    rendererElapsedMs: 0,
    pageMs: 640,
    hintUsed: false,
    hostKind: 'local',
    mode: 'motion',
    readyState: 0,
    errorKind: 'MediaError(4)',
  })
  assert.equal(Object.is(videoErr.rendererElapsedMs, 0), true)
  assert.equal(Object.is(videoErr.readyState, 0), true)
})

test('wallpaperDiagnostics rejects invalid stages and filters non-finite, negative or out-of-range fields', () => {
  for (const invalid of [
    null,
    undefined,
    'playing',
    ['playing'],
    {},
    { stage: '' },
    { stage: '   ' },
    { stage: 42 },
    { stage: 'unknown-stage', elapsedMs: 10 },
    { stage: 'http://127.0.0.1/?token=secret', pageMs: 100 },
  ]) {
    assert.equal(wallpaperDiagnostics(invalid), null)
  }

  const filtered = wallpaperDiagnostics({
    stage: 'loadeddata',
    navId: 0,
    elapsedMs: Number.NaN,
    rendererElapsedMs: Number.POSITIVE_INFINITY,
    pageMs: -12,
    hintUsed: 'true',
    cacheLikely: 1,
    partnerMain: null,
    pooledHit: 'true',
    hostKind: 'ssh:10.0.0.2/root',
    mode: 'fullscreen-custom',
    readyState: 7,
    errorKind: 'MediaError(99999)',
  })
  assert.deepEqual(filtered, {
    phase: 'dsh-wallpaper',
    stage: 'loadeddata',
  })

  assert.deepEqual(
    wallpaperDiagnostics({
      stage: 'video-error',
      navId: 1.5,
      elapsedMs: -1,
      pageMs: Number.NEGATIVE_INFINITY,
      readyState: -1,
      errorKind: 'CustomLeakyError(/Users/alice/bg.mp4)',
    }),
    { phase: 'dsh-wallpaper', stage: 'video-error' },
  )
})

test('allowWallpaperDiagnostic caps bursts per window and resets cleanly when window advances', () => {
  const record = { extension: 'kode.new-ui', name: 'dsh' }
  for (let i = 0; i < WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW; i += 1) {
    assert.equal(allowWallpaperDiagnostic(record, 5000 + i), true)
  }
  assert.equal(allowWallpaperDiagnostic(record, 5000 + WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW), false)
  assert.equal(allowWallpaperDiagnostic(record, 5000 + WALLPAPER_DIAGNOSTIC_WINDOW_MS - 1), false)
  assert.equal(allowWallpaperDiagnostic(record, 5000 + WALLPAPER_DIAGNOSTIC_WINDOW_MS), true)
})

test('rendererError preserves fixed-enum subscriber labels, React minified error codes, and hashed source while stripping sensitive text', () => {
  const parsed = rendererError(
    '[client-store] subscriber failed: Error: Minified React error #185; visit https://react.dev/errors/185?args[]=secret-prompt-token\n at notify (http://127.0.0.1:6712/plugins/??dsh-client-store.js?token=tok_secret:88:14)',
    'http://127.0.0.1:6712/plugins/??dsh-client-store.js?bundle=chat&token=tok_secret',
  )
  assert.equal(parsed.errorClass, 'Error')
  assert.equal(parsed.label, 'client-store')
  assert.equal(ALLOWED_SUBSCRIBER_LABELS.has(parsed.label), true)
  assert.equal(parsed.reactErrorCode, 185)
  assert.equal(parsed.source, diagnosticId('dsh-client-store.js'))
  assert.deepEqual(parsed.frames, [{ fn: diagnosticId('notify'), source: diagnosticId('dsh-client-store.js'), line: 88, column: 14 }])
  assert.doesNotMatch(JSON.stringify(parsed), /secret|tok_secret|127\.0\.0\.1|react\.dev|args|bundle=/)

  // Real DSH log prefixes map strictly to fixed-enum constants and drop dynamic keys & error details.
  const knownCases = [
    ['[session-controller] subscriber failed: TypeError: user private prompt /Users/alice/secret.txt', 'session-controller'],
    ['[session-controller] event feed subscriber failed: Error: Minified React error #185', 'session-controller:event-feed'],
    ['[session-controller] reference sources subscriber failed: Error: boom', 'session-controller:reference-sources'],
    ['[workspace-controller] subscriber failed: Error: boom', 'workspace-controller'],
    ['[ui-chat] subscriber failed: Error: boom', 'ui-chat'],
    ['[ui-chat] turn kind nodes subscriber failed: Error: boom', 'ui-chat:turn-kind-nodes'],
    ['[ui-chat] node source secret-node-key-99 subscriber failed: Error: Minified React error #185', 'ui-chat:node-source'],
    ['[ui-chat] node bottom source secret-node-key-99 subscriber failed: Error: boom', 'ui-chat:node-bottom-source'],
    ['[ui-chat] node process source secret-node-key-99 subscriber failed: Error: boom', 'ui-chat:node-process-source'],
    ['[ui-conversation] Location data secret-loc-42 subscriber failed: Error: boom', 'ui-conversation:location-data'],
    ['[ui-session] main binding subscriber failed: Error: boom', 'ui-session:main-binding'],
    ['[session-status] Session status subscriber failed: Error: boom', 'session-status'],
    ['[session-status] subscriber failed: Error: boom', 'session-status'],
    ['client-modules: synchronization subscriber failed Error: secret-token', 'client-modules:synchronization'],
    ['client-modules: release change subscriber failed Error: secret-token', 'client-modules:release-change'],
    ['client-modules: synced configuration subscriber failed Error: secret-token', 'client-modules:synced-configuration'],
    ['client-modules: modules subscriber failed Error: secret-token', 'client-modules:modules'],
    ['root standard-source subscriber failed: Error: Minified React error #185', 'root-standard-source'],
    ['scope-adapter subscriber failed: Error: Minified React error #185', 'scope-adapter'],
    ['Shortcut configuration subscriber failed: Error: secret-token', 'shortcut-configuration'],
    ['locale subscriber crashed: Error: secret-token', 'locale'],
    ['[ui-message-feedback] subscriber threw: Error: secret-token', 'ui-message-feedback'],
    ['[ui-skill] lexicon listener failed: Error: secret-token', 'ui-skill:lexicon'],
    ['[connection] state listener threw: Error: secret-token', 'connection:state'],
  ]
  for (const [msg, expectedLabel] of knownCases) {
    const out = rendererError(msg)
    assert.equal(out.label, expectedLabel, `expected ${expectedLabel} for: ${msg}`)
    assert.equal(ALLOWED_SUBSCRIBER_LABELS.has(out.label), true)
    assert.doesNotMatch(JSON.stringify(out), /alice|private|secret|tok_/)
  }

  // Credentials, arbitrary bracketed text, unknown client-modules labels, paths, URLs, emails MUST NEVER persist as label.
  for (const unsafe of [
    '[tok_secret123] subscriber failed: Error: x',
    '[alice secret] subscriber failed: Error: x',
    '[custom-user-label] subscriber failed: Error: x',
    'client-modules: tok_secret123 subscriber failed Error: x',
    '[/Users/alice/secret] subscriber failed: Error: boom',
    '[https://example.com] subscriber failed: Error: boom',
    '[alice@example.com] subscriber failed: Error: boom',
    '[tok:secret_123] subscriber failed: Error: boom',
    `[${'a'.repeat(70)}] subscriber failed: Error: boom`,
  ]) {
    const out = rendererError(unsafe)
    assert.equal('label' in out, false, `must reject non-whitelisted label: ${unsafe}`)
    assert.doesNotMatch(JSON.stringify(out), /alice|example\.com|secret|tok_|custom-user-label/)
  }

  // Fallback extraction of React error code from react.dev URL even without `#NNN` text.
  assert.equal(rendererError('Uncaught Error: visit https://react.dev/errors/310 for details').reactErrorCode, 310)
})

test('rendererError retains up to 5 sanitized frames for console-error with strict hashed fn/basename/coords redaction', () => {
  const stack = [
    '[client-store] subscriber failed: Error: Minified React error #185; secret-user-prompt-body',
    '    at getRootForUpdatedFiber (http://127.0.0.1:6712/plugins/??client.react-dom-client.js?token=tok_secret:29:48340)',
    '    at async Object.forceStoreRerender [as rerender] (http://127.0.0.1:6712/plugins/??client.react-dom-client.js?rev=abc:29:108610)',
    '    at useDirectory (http://127.0.0.1:6712/combo?bundle=kode&token=tok_secret:747:12)',
    '    at new ClientSessions.$notify (https://user:pass@example.com/Users/alice/private/index-DhwETCdw.js?auth=xyz:88:14)',
    '    at http://127.0.0.1:6712/Users/alice/secret/app.mjs?key=1:120:5',
    '    at sixthFrameMustBeDropped (http://127.0.0.1:6712/plugins/??extra.js:999:1)',
  ].join('\n')
  const parsed = rendererError(stack, 'http://127.0.0.1:6712/combo?token=tok_secret', { maxFrames: CONSOLE_ERROR_MAX_FRAMES })
  assert.equal(CONSOLE_ERROR_MAX_FRAMES, 5)
  assert.equal(parsed.label, 'client-store')
  assert.equal(parsed.reactErrorCode, 185)
  assert.equal(parsed.source, diagnosticId('combo'))
  assert.deepEqual(parsed.frames, [
    { fn: diagnosticId('getRootForUpdatedFiber'), source: diagnosticId('client.react-dom-client.js'), line: 29, column: 48340 },
    { fn: diagnosticId('Object.forceStoreRerender'), source: diagnosticId('client.react-dom-client.js'), line: 29, column: 108610 },
    { fn: diagnosticId('useDirectory'), source: diagnosticId('combo'), line: 747, column: 12 },
    { fn: diagnosticId('ClientSessions.$notify'), source: diagnosticId('index-DhwETCdw.js'), line: 88, column: 14 },
    { source: diagnosticId('app.mjs'), line: 120, column: 5 },
  ])
  assert.doesNotMatch(
    JSON.stringify(parsed),
    /secret|tok_secret|alice|example\.com|127\.0\.0\.1|user:pass|auth=|bundle=|sixthFrameMustBeDropped|prompt-body|getRootForUpdatedFiber|forceStoreRerender|useDirectory|ClientSessions/,
  )

  // Identifier-like credentials, tokens, and arbitrary ccTLD domains MUST NEVER appear verbatim as `fn`.
  const identifierLikeSecrets = [
    'Error: secret-error-body',
    '    at AKIAIOSFODNN7EXAMPLE (http://127.0.0.1:6712/app.js:20:2)',
    '    at secret_token_123 (http://127.0.0.1:6712/app.js:21:2)',
    '    at evil.cn (http://127.0.0.1:6712/app.js:22:2)',
  ].join('\n')
  const hashed = rendererError(identifierLikeSecrets, undefined, { maxFrames: CONSOLE_ERROR_MAX_FRAMES })
  assert.deepEqual(hashed.frames, [
    { fn: diagnosticId('AKIAIOSFODNN7EXAMPLE'), source: diagnosticId('app.js'), line: 20, column: 2 },
    { fn: diagnosticId('secret_token_123'), source: diagnosticId('app.js'), line: 21, column: 2 },
    { fn: diagnosticId('evil.cn'), source: diagnosticId('app.js'), line: 22, column: 2 },
  ])
  assert.doesNotMatch(JSON.stringify(hashed), /AKIAIOSFODNN7EXAMPLE|secret_token_123|evil\.cn/)

  // Unsafe function identifiers (URLs, paths, emails, domains, hyphens, >64 chars, filenames) MUST NOT leak as `fn`.
  const hostile = [
    'Error: secret-error-body',
    '    at /Users/alice/secret.js (http://127.0.0.1:6712/app.js:10:2)',
    '    at alice@example.com (http://127.0.0.1:6712/app.js:11:2)',
    '    at evil.example.com (http://127.0.0.1:6712/app.js:12:2)',
    '    at secret-token-value (http://127.0.0.1:6712/app.js:13:2)',
    `    at ${'x'.repeat(65)} (http://127.0.0.1:6712/app.js:14:2)`,
  ].join('\n')
  const sanitized = rendererError(hostile, undefined, { maxFrames: CONSOLE_ERROR_MAX_FRAMES })
  assert.equal(sanitized.frames.length, 5)
  for (const frame of sanitized.frames) {
    assert.equal('fn' in frame, false, `must drop unsafe fn: ${JSON.stringify(frame)}`)
    assert.equal(frame.source, diagnosticId('app.js'))
  }
  assert.doesNotMatch(JSON.stringify(sanitized), /alice|example\.com|secret|token|x{65}/)
})

test('allowConsoleErrorDiagnostic caps console-error bursts per window and resets when window advances', () => {
  const record = { extension: 'kode.new-ui', name: 'dsh' }
  for (let i = 0; i < CONSOLE_ERROR_DIAGNOSTIC_MAX_PER_WINDOW; i += 1) {
    assert.equal(allowConsoleErrorDiagnostic(record, 8000 + i), true)
  }
  assert.equal(allowConsoleErrorDiagnostic(record, 8000 + CONSOLE_ERROR_DIAGNOSTIC_MAX_PER_WINDOW), false)
  assert.equal(allowConsoleErrorDiagnostic(record, 8000 + CONSOLE_ERROR_DIAGNOSTIC_WINDOW_MS - 1), false)
  assert.equal(allowConsoleErrorDiagnostic(record, 8000 + CONSOLE_ERROR_DIAGNOSTIC_WINDOW_MS), true)
})
