import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { headlessArgs, launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const fakeChrome = fileURLToPath(new URL('./support/fake-chrome.mjs', import.meta.url))
const launcher = fileURLToPath(new URL('./headless-chrome.js', import.meta.url))
// Process groups exist on POSIX only. A teardown that hangs fails its test instead of the run.
const posix = { skip: process.platform === 'win32' ? 'process groups are POSIX only' : false, timeout: 20000 }
// True while a member of the group `pid` leads is alive. A group of processes
// that exited but are not reaped yet answers EPERM on macOS and holds nothing.
const groupAlive = pid => {
  try { process.kill(-pid, 0); return true }
  catch (error) { if (error.code === 'ESRCH' || error.code === 'EPERM') return false; throw error }
}
/** The first chunk a process writes to `stream`, or a rejection once the process exits without writing. */
function firstOutput(stream, proc) {
  const chunk = once(stream, 'data')
  chunk.catch(() => {})
  return Promise.race([chunk, once(proc, 'exit').then(([code, signal]) => {
    throw new Error(`${proc.spawnfile} exited (${code ?? signal}) before it announced its endpoint`)
  })])
}
/** Polls until `check` holds, so that a process the kernel is still releasing does not fail a test. */
async function until(check, ms = 5000) {
  const deadline = performance.now() + ms
  while (!check() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  return check()
}
async function withMode(mode, run) {
  const previous = process.env.FAKE_CHROME_MODE
  if (mode) process.env.FAKE_CHROME_MODE = mode
  else delete process.env.FAKE_CHROME_MODE
  try { return await run() } finally {
    if (previous === undefined) delete process.env.FAKE_CHROME_MODE
    else process.env.FAKE_CHROME_MODE = previous
  }
}
const leftovers = prefix => readdirSync(tmpdir()).filter(name => name.startsWith(prefix))
const discard = prefix => { for (const name of leftovers(prefix)) rmSync(join(tmpdir(), name), { recursive: true, force: true }) }

test('headless browser honors the executable override and avoids native credential prompts', () => {
  assert.equal(resolveChrome({ CHROME_PATH: process.execPath }), process.execPath)
  for (const flag of ['--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check']) {
    assert.ok(headlessArgs.includes(flag), flag)
  }
})

test('browser tests use the shared launcher settings instead of hardcoded Chrome paths or flags', async () => {
  const { readdir, readFile } = await import('node:fs/promises')
  const dir = new URL('.', import.meta.url)
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.test.js') || file === 'headless-chrome.test.js') continue
    const source = await readFile(new URL(file, dir), 'utf8')
    assert.doesNotMatch(source, /\/Applications\/(?:Google Chrome|Chromium)\.app|['"]--headless(?:=new)?['"]/, file)
  }
})

test('helpers outlive a browser that is only killed and keep writing into its profile', posix, async t => {
  const prefix = 'kode-fake-chrome-race-'
  t.after(() => discard(prefix))
  // The teardown every browser test used to have, in its most careful form:
  // kill the browser, wait for its exit, then remove the profile.
  const userDataDir = join(tmpdir(), `${prefix}${process.pid}`)
  mkdirSync(userDataDir)
  const proc = spawn(fakeChrome, ['about:blank'], {
    detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, FAKE_CHROME_PROFILE: userDataDir },
  })
  const [announcement] = await firstOutput(proc.stderr, proc)
  assert.match(String(announcement), /DevTools listening on/)
  try {
    proc.kill('SIGKILL')
    await once(proc, 'exit')
    assert.equal(existsSync(join(userDataDir, 'Default')), false, 'the browser itself wrote nothing on the way out')
    await rm(userDataDir, { recursive: true, force: true })
    // The helpers flush about 30ms after the browser is gone; a loaded machine may need longer.
    assert.ok(await until(() => existsSync(`${userDataDir}.flushed`), 15000), 'the helpers flush after the browser is gone')
    assert.ok(existsSync(join(userDataDir, 'Default')), 'the flushed state recreated the profile after its removal')
  } finally { try { process.kill(-proc.pid, 'SIGKILL') } catch {} }
})

test('launchHeadlessChrome starts Chrome in a process group of its own on a fresh profile', posix, async t => {
  const prefix = 'kode-fake-chrome-group-'
  t.after(() => discard(prefix))
  const chrome = await launchHeadlessChrome({ executable: fakeChrome, prefix })
  try {
    assert.ok(existsSync(chrome.userDataDir) && chrome.userDataDir.startsWith(join(tmpdir(), prefix)))
    assert.equal(chrome.wsUrl, 'ws://127.0.0.1:9222/devtools/browser/fake')
    assert.equal(chrome.port, 9222)
    const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(chrome.proc.pid)], { encoding: 'utf8' }))
    assert.equal(pgid, chrome.proc.pid, 'Chrome leads a process group of its own')
  } finally { await chrome.close() }
  assert.equal(existsSync(chrome.userDataDir), false, 'close() removes the profile')
})

test('close() removes the profile only after every helper that writes into it is gone', posix, async t => {
  const prefix = 'kode-fake-chrome-flush-'
  t.after(() => discard(prefix))
  const chrome = await withMode('', () => launchHeadlessChrome({ executable: fakeChrome, prefix }))
  await chrome.close()
  assert.ok(existsSync(`${chrome.userDataDir}.flushed`), 'the helpers flushed their state before the profile went')
  assert.equal(existsSync(chrome.userDataDir), false, 'the flushed state did not survive close()')
  assert.equal(groupAlive(chrome.proc.pid), false, 'no helper of the group survives close()')
})

test('close() kills a whole group that ignores SIGTERM', posix, async t => {
  const prefix = 'kode-fake-chrome-stubborn-'
  t.after(() => discard(prefix))
  const chrome = await withMode('stubborn', () => launchHeadlessChrome({ executable: fakeChrome, prefix, gracefulTimeoutMs: 200 }))
  await chrome.close()
  assert.equal(chrome.proc.signalCode, 'SIGKILL')
  assert.equal(existsSync(chrome.userDataDir), false)
  assert.equal(await until(() => !groupAlive(chrome.proc.pid)), true, 'no helper of the group survives close()')
})

test('close() waits for a helper that kept an stderr of its own before removing the profile', posix, async t => {
  const prefix = 'kode-fake-chrome-lingering-'
  t.after(() => discard(prefix))
  const chrome = await withMode('lingering', () => launchHeadlessChrome({ executable: fakeChrome, prefix }))
  await chrome.close()
  await new Promise(resolve => setTimeout(resolve, 250)) // Later than that helper's flush.
  assert.ok(existsSync(`${chrome.userDataDir}.flushed`), 'the helper flushed before the profile went')
  assert.equal(existsSync(chrome.userDataDir), false, 'nothing was written into the profile after its removal')
})

test('close() settles for a Chrome that exited on its own and still removes its profile', posix, async t => {
  const prefix = 'kode-fake-chrome-crash-'
  t.after(() => discard(prefix))
  const chrome = await withMode('crash', () => launchHeadlessChrome({ executable: fakeChrome, prefix }))
  await once(chrome.proc, 'exit')
  await chrome.close()
  assert.equal(existsSync(chrome.userDataDir), false)
})

test('a Chrome that cannot start rejects and leaves no profile behind', posix, async t => {
  const prefixes = ['kode-fake-chrome-fail-', 'kode-fake-chrome-missing-']
  t.after(() => { for (const prefix of prefixes) discard(prefix) })
  await assert.rejects(withMode('fail', () => launchHeadlessChrome({ executable: fakeChrome, prefix: prefixes[0] })),
    /Chrome exited early \(1\)/)
  await assert.rejects(launchHeadlessChrome({ executable: join(tmpdir(), 'no-such-chrome'), prefix: prefixes[1] }), /ENOENT/)
  for (const prefix of prefixes) assert.deepEqual(leftovers(prefix), [], `${prefix}* is left behind`)
})

test('a Chrome that a signal killed is reported with that signal', posix, async t => {
  const prefix = 'kode-fake-chrome-abort-'
  t.after(() => discard(prefix))
  await assert.rejects(withMode('abort', () => launchHeadlessChrome({ executable: fakeChrome, prefix })), /Chrome exited early \(SIGKILL\)/)
  assert.deepEqual(leftovers(prefix), [], `${prefix}* is left behind`)
})

test('an interrupted test run does not leave Chrome behind', posix, async t => {
  const prefix = 'kode-fake-chrome-interrupt-'
  t.after(() => discard(prefix))
  // A test process of its own: the signals reach it, not this test. A launch
  // that failed comes first, as it has no process to stop.
  const script = `
    const { launchHeadlessChrome } = await import(${JSON.stringify(pathToFileURL(launcher).href)})
    await launchHeadlessChrome({ executable: ${JSON.stringify(join(tmpdir(), 'no-such-chrome'))}, prefix: ${JSON.stringify(prefix)} }).catch(() => {})
    const chrome = await launchHeadlessChrome({ executable: ${JSON.stringify(fakeChrome)}, prefix: ${JSON.stringify(prefix)} })
    console.log(JSON.stringify({ pid: chrome.proc.pid }))
    setInterval(() => {}, 1000)
  `
  const victim = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await firstOutput(victim.stdout, victim)
  const { pid } = JSON.parse(String(line))
  victim.kill('SIGTERM')
  const [, signal] = await once(victim, 'exit')
  assert.equal(signal, 'SIGTERM', 'the interruption is not swallowed')
  assert.equal(await until(() => !groupAlive(pid)), true, 'Chrome was stopped before the test process gave up')
})

test('a real Chrome is stopped with all of its helpers and its profile is removed', { skip: !resolveChrome(), timeout: 20000 }, async t => {
  const prefix = 'kode-dsh-chrome-smoke-'
  t.after(() => discard(prefix))
  const chrome = await launchHeadlessChrome({ prefix })
  try {
    const version = await fetch(`http://127.0.0.1:${chrome.port}/json/version`, { signal: AbortSignal.timeout(10000) }).then(response => response.json())
    assert.match(version.webSocketDebuggerUrl, /^ws:\/\/127\.0\.0\.1:\d+\//)
  } finally { await chrome.close() }
  assert.equal(existsSync(chrome.userDataDir), false)
  if (process.platform !== 'win32') assert.equal(await until(() => !groupAlive(chrome.proc.pid)), true, 'no Chrome helper survives close()')
})
