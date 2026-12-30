import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { browserUseName, runBrowserUse, sidebarWsUrl } from '../src/browser-use-adapter.js'

const wsUrl = 'ws://127.0.0.1:32768/private-path'
const targetId = 'single-target'
const request = { action: 'type', text: 'quote " and newline\n and 中文' }

test('daemon names are deterministic, legal and distinct for similarly spelled sessions', () => {
  assert.match(browserUseName('会话/' + 'a'.repeat(180)), /^[A-Za-z0-9_-]{1,64}$/)
  assert.equal(browserUseName('a/b'), browserUseName('a/b'))
  assert.notEqual(browserUseName('a/b'), browserUseName('a_b'))
})

test('only explicit IPv4 loopback WebSocket URLs are admissible', () => {
  assert.equal(sidebarWsUrl(wsUrl), wsUrl)
  for (const bad of [
    'wss://127.0.0.1:1234/path', 'ws://localhost:1234/path', 'ws://127.1:1234/path',
    'ws://127.0.0.2:1234/path', 'ws://[::1]:1234/path', 'ws://127.0.0.1/path',
    'ws://127.0.0.1:0/path', 'ws://127.0.0.1:65536/path', 'ws://127.0.0.1:1234/',
    'ws://127.0.0.1:1234@evil.test/path', 'ws://127.0.0.1:1234/path#fragment',
    'ws://127.0.0.1:1234/path\\elsewhere', wsUrl + '\n',
  ]) assert.equal(sidebarWsUrl(bad), undefined, bad)
})

async function fakeCli(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'kode-browser-use-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'browser-use')
  const pidFile = join(dir, 'pid')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') console.log('browser-use 1.0.12 (browser-harness 0.1.16)');
else if (process.argv[2] !== '--reload') {
  const input = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  ${body}
}
`, { mode: 0o700 })
  return { ephemeral: false, wsUrl, targetId, env: {
    KODE_BROWSER_USE_BIN: bin, BU_NAME: 'untrusted-name', BU_CDP_WS: 'ws://example.test/', API_KEY: 'secret',
  }, pidFile }
}

test('CLI receives fixed Python and the isolated endpoint environment', { skip: process.platform === 'win32' }, async t => {
  const options = await fakeCli(t, `
    const payload = input.match(/b64decode\\("([^"]+)"\\)/)[1];
    console.log('unstructured startup output');
    const valid = Buffer.from(payload, 'base64').toString() === ${JSON.stringify(JSON.stringify({ ...request, targetId }))} &&
      process.env.BU_NAME === ${JSON.stringify(browserUseName('会话'))} &&
      process.env.BU_CDP_WS === ${JSON.stringify(wsUrl)} && !process.env.API_KEY &&
      input.includes('switch_tab(args["targetId"])');
    console.log('KODE_BROWSER_USE:' + JSON.stringify({ ok: valid, diagnostic: 'discarded' }));
  `)
  assert.deepEqual(await runBrowserUse('会话', request, options), { ok: true })
})

test('missing CLI and ephemeral or unsupported requests return control to the existing path', { skip: process.platform === 'win32' }, async t => {
  const options = await fakeCli(t, 'process.exit(1);')
  for (const input of [{ ...options, ephemeral: true }, { ...options, wsUrl: 'ws://example.test:123/x' }]) {
    assert.equal(await runBrowserUse('a', request, input), undefined)
  }
  assert.equal(await runBrowserUse('a', { action: 'click' }, options), undefined)
  assert.equal(await runBrowserUse('a', request, { ...options, env: { KODE_BROWSER_USE_BIN: options.env.KODE_BROWSER_USE_BIN + '-missing' } }), undefined)
  await assert.rejects(readFile(options.pidFile), { code: 'ENOENT' })
})

test('structured challenge errors omit CLI diagnostics and endpoint data', { skip: process.platform === 'win32' }, async t => {
  for (const code of ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED']) {
    const options = await fakeCli(t, `console.error(process.env.BU_CDP_WS);
      console.log('KODE_BROWSER_USE:' + JSON.stringify({ error: '${code}', message: 'secret' }));`)
    await assert.rejects(runBrowserUse('a', request, options), error => {
      assert.equal(error.code, code)
      assert.doesNotMatch(JSON.stringify(error) + error.message, /secret|private-path/)
      return true
    })
  }
})

for (const mode of ['abort', 'timeout']) {
  test(`${mode} kills the running CLI`, { skip: process.platform === 'win32' }, async t => {
    const options = await fakeCli(t, 'setInterval(() => {}, 1000);')
    const cancel = new AbortController()
    const running = runBrowserUse('a', request, { ...options, signal: cancel.signal, timeoutMs: 1500 })
    const rejected = assert.rejects(running, { ...(mode === 'abort' ? { name: 'AbortError' } : { code: 'OP_TIMEOUT' }) })
    let pid
    const waitUntil = Date.now() + 1400
    while (!pid && Date.now() < waitUntil) {
      pid = await readFile(options.pidFile, 'utf8').catch(() => null)
      if (!pid) await wait(10)
    }
    if (mode === 'abort') cancel.abort()
    await rejected
    assert.ok(pid)
    assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' })
  })
}
