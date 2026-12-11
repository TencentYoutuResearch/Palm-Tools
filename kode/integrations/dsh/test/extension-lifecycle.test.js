import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../kode-extension/bin/start.mjs', import.meta.url))
const { kodeNewUi } = JSON.parse(await readFile(new URL('../kode-extension/package.json', import.meta.url)))

async function waitFor(check) {
  const deadline = Date.now() + 8000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the launcher')
    await setTimeout(25)
  }
}

test('host EOF stops a lock waiter and the installer tree, then releases the install lock', { skip: process.platform === 'win32' }, async t => {
  const data = await mkdtemp(join(tmpdir(), 'kode-extension-lifetime-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  async function file(path, content, mode = 0o644) {
    await mkdir(dirname(join(data, path)), { recursive: true })
    await writeFile(join(data, path), content, { mode })
  }
  await file('node-24/node_modules/node/package.json', JSON.stringify({ version: kodeNewUi.fallbackNode }))
  await mkdir(join(data, 'node-24/node_modules/node/bin'))
  await symlink(process.execPath, join(data, 'node-24/node_modules/node/bin/node'))
  await file('runtime/install.complete', kodeNewUi.dsh)
  await file('runtime/node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ version: kodeNewUi.dsh }))

  // An installer with its own long-lived package manager. Both ignore the
  // initial TERM to exercise the bounded shutdown and process-group cleanup.
  const descendant = `
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(process.env.KODE_EXTENSION_DATA + '/descendant.pid', String(process.pid))
    setInterval(() => {}, 60000)
  `
  await file('runtime/node_modules/.bin/dsh', `#!/usr/bin/env node
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(process.env.KODE_EXTENSION_DATA + '/installer.pid', String(process.pid))
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' })
  `, 0o755)
  function launch() {
    const child = spawn(process.execPath, [launcher], {
      env: { ...process.env, DSH_HOME: join(data, 'dsh-home'), KODE_EXTENSION_DATA: data, KODE_WORKBENCH_CONNECTION: 'fixture', KODE_NEW_UI_DSH_VERSION: kodeNewUi.dsh },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    return child
  }

  const owner = launch()
  await waitFor(() => existsSync(join(data, 'descendant.pid')))
  const installer = Number(await readFile(join(data, 'installer.pid')))
  const packageManager = Number(await readFile(join(data, 'descendant.pid')))
  t.after(() => { try { process.kill(-installer, 'SIGKILL') } catch {} })

  const waiter = launch()
  let output = ''
  waiter.stdout.on('data', chunk => { output += chunk })
  await waitFor(() => output.includes('正在等待'))
  const waiterExit = once(waiter, 'exit', { signal: AbortSignal.timeout(5000) })
  waiter.stdin.end()
  assert.deepEqual(await waiterExit, [0, null])
  assert.doesNotThrow(() => process.kill(installer, 0))

  const ownerExit = once(owner, 'exit', { signal: AbortSignal.timeout(5000) })
  owner.stdin.end()
  assert.deepEqual(await ownerExit, [0, null])
  for (const pid of [installer, packageManager]) {
    await waitFor(() => {
      try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
    })
  }
  const { withInstallLock } = await import('../kode-extension/bin/install-lock.mjs')
  assert.equal(await withInstallLock(data, () => 'acquired', { waitMs: 0 }), 'acquired')
  assert.equal(existsSync(join(data, 'plugin.stamp')), false)
})
