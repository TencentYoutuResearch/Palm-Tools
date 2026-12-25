import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch { return false }
}

export function resolveChrome(env = process.env) {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const shell = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  return [
    env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...dirs.map(dir => join(dir, shell)),
  ].find(path => path && executable(path))
}

// An isolated HOME has no login keychain. Keep Chrome Safe Storage out of
// SecurityAgent even when the test runner falls back to the installed browser.
export const headlessArgs = Object.freeze([
  '--headless=new', '--use-mock-keychain', '--password-store=basic',
  '--no-first-run', '--no-default-browser-check',
])

// Chrome starts its helpers in the process group of whoever launched it. Only a
// group of its own lets a test stop all of them at once. Such a group would
// also outlive an interrupted test run, so the run's signals are passed on.
const ownGroup = process.platform !== 'win32'
const running = new Set()
let guarded = false

// A group whose remaining members have exited but are not reaped yet cannot be
// signalled: macOS answers EPERM for it, other systems ESRCH. The group is this
// process's own, so a real permission failure is not possible.
function signalGroup(proc, signal) {
  try { ownGroup ? process.kill(-proc.pid, signal) : proc.kill(signal) }
  catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error }
}

const killRunning = () => { for (const proc of running) signalGroup(proc, 'SIGKILL') }

function track(proc) {
  if (ownGroup && !guarded) {
    guarded = true
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(name, () => { killRunning(); process.kill(process.pid, name) })
    }
    process.on('exit', killRunning)
  }
  running.add(proc)
}

/** Resolves to true once `promise` settles within `ms`, false if it does not. */
function settlesWithin(promise, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms)
    const settled = () => { clearTimeout(timer); resolve(true) }
    promise.then(settled, settled)
  })
}

/** The browser DevTools endpoint, as Chrome announces it on stderr. */
function devtoolsEndpoint(proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stderr = ''
    const finish = (error, url) => {
      clearTimeout(timer)
      proc.stderr.off('data', onData)
      proc.stderr.resume() // Chrome blocks on a full pipe; keep draining what it logs.
      proc.off('exit', onExit)
      proc.off('error', onError)
      if (error) reject(error)
      else resolve(url)
    }
    const onData = chunk => {
      stderr += chunk
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) finish(null, match[1])
    }
    const onExit = code => finish(new Error(`Chrome exited early (${code}): ${stderr}`))
    const onError = error => finish(error)
    const timer = setTimeout(() => finish(new Error('Chrome DevTools startup timeout')), timeoutMs)
    proc.stderr.on('data', onData)
    proc.on('exit', onExit)
    proc.on('error', onError)
  })
}

/**
 * Stops Chrome and removes its profile, in that order.
 *
 * `exit` fires while Chrome's helpers are still alive and still writing into
 * the profile, so a removal that follows `exit`, or only `kill()`, races them
 * and fails with ENOTEMPTY. `close` fires once every process that inherited
 * Chrome's stderr is gone; only then is the profile safe to remove.
 */
async function closeChrome(proc, closed, userDataDir, gracefulTimeoutMs) {
  const gone = closed.catch(() => {}) // A launch that failed has nothing to wait for.
  if (proc.pid) {
    signalGroup(proc, 'SIGTERM')
    if (!await settlesWithin(gone, gracefulTimeoutMs)) {
      signalGroup(proc, 'SIGKILL')
      if (!await settlesWithin(gone, 10000)) {
        proc.stderr.destroy() // Keep an open pipe from holding the test runner.
        throw new Error(`Chrome ${proc.pid} did not exit after SIGKILL; its profile is kept at ${userDataDir}`)
      }
    }
  }
  await gone
  await rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/**
 * Starts Chrome on a fresh profile, in a process group of its own, and resolves
 * once its DevTools endpoint is up. Tests call `close()` when they are done: it
 * stops the whole group, waits for it and removes the profile.
 */
export async function launchHeadlessChrome({
  flags = [], prefix = 'kode-dsh-chrome-', executable = resolveChrome(), gracefulTimeoutMs = 5000,
} = {}) {
  if (!executable) throw new Error('headless Chrome is not installed; set CHROME_PATH to a Chrome or Chromium binary')
  const userDataDir = await mkdtemp(join(tmpdir(), prefix))
  const proc = spawn(executable, [
    ...headlessArgs, ...flags, '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank',
  ], { detached: ownGroup, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = once(proc, 'close')
  closed.catch(() => {})
  track(proc)
  let closing
  // A Chrome that could not be stopped stays tracked so that it is still killed
  // when the test run ends.
  const close = () => closing ??= closeChrome(proc, closed, userDataDir, gracefulTimeoutMs)
    .then(() => { running.delete(proc) })
  try {
    const wsUrl = await devtoolsEndpoint(proc, 15000)
    return { proc, userDataDir, wsUrl, port: Number(new URL(wsUrl).port), close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
