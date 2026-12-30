import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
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

function startupMessages(stdout, stages = [1, 2, 3, 4, 5, 6]) {
  const frames = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(frames.pop().type, 'kode.extension.ready')
  assert.deepEqual(frames.map(frame => frame.step).filter((step, index, all) => step !== all[index - 1]), stages)
  for (const frame of frames) {
    assert.equal(frame.type, 'kode.extension.progress')
    assert.equal(frame.total, 6)
    assert.doesNotMatch(frame.message, /token=|https?:|fixture-secret/)
  }
  return frames.map(frame => frame.message).join('\n')
}

test('attaching to a running DSH host reports reuse and skips installation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-attach-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const server = createServer((req, res) => {
    if (req.url === '/?token=fixture-secret') return res.writeHead(302, { location: '/', 'set-cookie': 'test=owner' }).end()
    if (req.url === '/app.css') return res.writeHead(200, { 'content-type': 'text/css' }).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="stylesheet" href="/app.css">')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/?token=fixture-secret`
  const workbench = join(home, 'workbench.json')
  await writeFile(workbench + '.dsh-view.json', JSON.stringify({ url, pid: process.pid }), { mode: 0o600 })
  const data = join(home, 'data')
  const child = spawn(process.execPath, [launcher], {
    env: { ...process.env, KODE_UI_LOCALE: 'system', LC_ALL: 'zh_CN.UTF-8', KODE_EXTENSION_DATA: data, DSH_HOME: home, KODE_WORKBENCH_CONNECTION: workbench },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(() => child.kill('SIGKILL'))
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  await waitFor(() => output.includes('kode.extension.ready'))
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) })
  child.stdin.end()
  assert.deepEqual(await exit, [0, null])
  assert.match(startupMessages(output, [1, 6]), /复用已有 DSH 服务/)
  assert.equal(existsSync(data), false)
})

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
  await file('runtime/node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ version: kodeNewUi.dsh, type: 'module' }))
  await file('runtime/node_modules/pnpm/package.json', JSON.stringify({ version: kodeNewUi.pnpm }))
  await file('runtime/node_modules/pnpm/bin/pnpm.mjs', '')

  // An installer with its own long-lived package manager. Both ignore the
  // initial TERM to exercise the bounded shutdown and process-group cleanup.
  const descendant = `
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(process.env.KODE_EXTENSION_DATA + '/descendant.pid', String(process.pid))
    setInterval(() => {}, 60000)
  `
  await file('runtime/node_modules/@deepseek-ai/dsh/lib/bin.js', `
    import fs from 'node:fs'
    import { spawn } from 'node:child_process'
    export async function runCli({ packageManager } = {}) {
      if (!packageManager?.args?.[0]?.endsWith('/pnpm/bin/pnpm.mjs')) throw new Error('bundled pnpm was not provided')
      process.on('SIGTERM', () => {})
      fs.writeFileSync(process.env.KODE_EXTENSION_DATA + '/installer.pid', String(process.pid))
      spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' })
      setInterval(() => {}, 60000)
    }
  `)
  function launch() {
    const child = spawn(process.execPath, [launcher], {
      env: { ...process.env, KODE_UI_LOCALE: 'zh-CN', DSH_HOME: join(data, 'dsh-home'), KODE_EXTENSION_DATA: data, KODE_WORKBENCH_CONNECTION: 'fixture', KODE_NEW_UI_DSH_VERSION: kodeNewUi.dsh },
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

for (const scenario of ['missing plugin dependency', 'polluted upgrade', 'failed offline add']) {
  test(`${scenario} repairs the Kode profile once before publishing a healthy URL`,
    { skip: process.platform === 'win32' }, t => checkProfileUpdate(t, scenario))
}
test('an offline cache miss reports the online retry without rebuilding the profile',
  { skip: process.platform === 'win32' }, t => checkProfileUpdate(t, 'cache miss'))
test('English Kode reports startup, dependency retries, and cache repair in English on a Chinese system',
  { skip: process.platform === 'win32' }, t => checkProfileUpdate(t, 'failed offline add', 'en'))

async function checkProfileUpdate(t, scenario, locale = 'zh-CN') {
  const home = await mkdtemp(join(tmpdir(), 'kode-extension-repair-'))
  // start.mjs is SIGKILLed by the teardown below, so its own lifetime abort
  // never reaches the fake dsh child spawned by serve(). Reap it here instead
  // of leaving a listening ppid=1 stub behind.
  let dshPid
  t.after(async () => {
    if (dshPid) {
      try { process.kill(dshPid, 'SIGKILL') } catch {}
      await waitFor(() => {
        try { process.kill(dshPid, 0); return false } catch (error) { return error.code === 'ESRCH' }
      })
    }
    await rm(home, { recursive: true, force: true })
  })
  const extension = join(home, 'extension'), data = join(home, 'data')
  const dshHome = join(home, 'dsh'), profile = join(dshHome, 'profiles', 'kode')
  await cp(fileURLToPath(new URL('../kode-extension', import.meta.url)), extension, { recursive: true })
  await cp(fileURLToPath(new URL('../src/desktop-host.mjs', import.meta.url)), join(extension, 'bin', 'desktop-host.mjs'))
  async function file(path, contents, mode = 0o644) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents, { mode })
  }
  const archive = 'vendored fixture'
  const digest = createHash('sha256').update(archive).digest('hex')
  await file(join(extension, 'vendor', 'kode-dsh.tgz'), archive)
  await cp(new URL('../node_modules/js-yaml/dist/js-yaml.mjs', import.meta.url), join(extension, 'vendor/js-yaml.mjs'))
  if (scenario === 'missing plugin dependency') await file(join(data, 'plugin.stamp'), `${kodeNewUi.dsh}:${digest}\n`)
  const clean = { dependencies: { 'dsh-charts': '^1' }, dsh: { profile: { bundles: ['dsh-charts', '@kode/dsh'] } } }
  const polluted = JSON.stringify({ ...clean, dependencies: { ...clean.dependencies, '@kode/dsh': 'file:missing.tgz' } })
  const lock = "lockfileVersion: '9.0'\nsnapshots:\n  plugin:\n    dependencies:\n      chat: link:<root>/packages/chat\n"
  if (scenario === 'cache miss') {
    await file(join(profile, 'package.json'), JSON.stringify(clean))
  } else if (scenario !== 'failed offline add') {
    await file(join(profile, 'package.json'), polluted)
    await file(join(profile, 'pnpm-lock.yaml'), lock)
  }
  await file(join(data, 'node-24/node_modules/node/package.json'), JSON.stringify({ version: kodeNewUi.fallbackNode }))
  await mkdir(join(data, 'node-24/node_modules/node/bin'))
  await symlink(process.execPath, join(data, 'node-24/node_modules/node/bin/node'))
  await file(join(data, 'runtime/install.complete'), kodeNewUi.dsh)
  await file(join(data, 'runtime/node_modules/@deepseek-ai/dsh/package.json'), JSON.stringify({ version: kodeNewUi.dsh, type: 'module' }))
  await file(join(data, 'runtime/node_modules/pnpm/package.json'), JSON.stringify({ version: kodeNewUi.pnpm }))
  await file(join(data, 'runtime/node_modules/pnpm/bin/pnpm.mjs'), '')
  await file(join(data, 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'), `
    import fs from 'node:fs'
    import path from 'node:path'
    import http from 'node:http'
    import assert from 'node:assert/strict'

    export async function runCli({ packageManager } = {}) {
      const args = process.argv.slice(2)
      const profile = path.join(process.env.DSH_HOME, 'profiles', 'kode')
      const installed = path.join(profile, 'node_modules/@kode/dsh/src')
      assert.equal(packageManager?.args?.[0], path.join(process.env.KODE_EXTENSION_DATA, 'runtime/node_modules/pnpm/bin/pnpm.mjs'))
      if (args[0] === 'plugin') {
        assert.equal(args[4], '@kode/dsh@file:' + path.join(process.env.KODE_EXTENSION_DATA, 'packages/kode-dsh-${digest.slice(0, 12)}.tgz'))
        assert.equal(fs.existsSync(path.join(profile, 'package.json.lock')), false)
        assert.ok(args.includes('--reporter=append-only'))
        if (args.includes('--offline')) {
          if (${scenario === 'cache miss'}) {
            console.error('ERR_PNPM_NO_OFFLINE_TARBALL')
            process.exitCode = 1
            return
          }
          assert.equal(${JSON.stringify(scenario)}, 'failed offline add')
          console.log('? Verifying lockfile against supply-chain policies (163 entries)...')
          console.error('[WARN] GET https://user:fixture-secret@registry.example.com/?token=fixture-secret error. Will retry in 10 seconds.')
          fs.writeFileSync(path.join(profile, 'package.json'), ${JSON.stringify(polluted)})
          fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), ${JSON.stringify(lock)})
          console.error('ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND')
          process.exitCode = 1
          return
        }
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8')), ${JSON.stringify(clean)})
        assert.equal(fs.existsSync(path.join(profile, 'pnpm-lock.yaml')), false)
        assert.equal(fs.existsSync(installed), ${scenario === 'cache miss'})
        console.log('Progress: resolved 163, reused 9, downloaded 1, added 1, done')
        fs.appendFileSync(path.join(process.env.KODE_EXTENSION_DATA, 'mounts'), 'mount\\n')
        fs.mkdirSync(installed, { recursive: true })
        fs.writeFileSync(path.join(installed, '../package.json'), '{"name":"@kode/dsh"}')
        fs.writeFileSync(path.join(installed, 'host.js'), 'fixed')
      } else if (fs.readFileSync(path.join(installed, 'host.js'), 'utf8') !== 'fixed') {
        console.error("Error [ERR_MODULE_NOT_FOUND]: Cannot find package in the profile")
        process.exitCode = 1
      } else {
        fs.writeFileSync(path.join(process.env.KODE_EXTENSION_DATA, 'dsh.pid'), String(process.pid))
        const server = http.createServer((req, res) => {
          if (req.url === '/bundle.css') {
            fs.writeFileSync(path.join(process.env.KODE_EXTENSION_DATA, 'css-checked'), req.method)
            res.on('finish', () => server.close())
            return res.writeHead(200, { 'content-type': 'text/css' }).end()
          }
          res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="stylesheet" href="/bundle.css">')
        })
        server.listen(0, '127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=test'))
        setTimeout(() => server.close(), 8000).unref()
      }
    }
  `)
  await file(join(profile, 'cordis.yml'), 'business configuration')
  await file(join(profile, 'sessions.sqlite'), 'session database')
  await file(join(profile, 'node_modules/@kode/dsh/package.json'), '{"name":"@kode/dsh"}')
  await file(join(profile, 'node_modules/@kode/dsh/src/host.js'), 'broken')
  const child = spawn(process.execPath, [join(extension, 'bin', 'start.mjs')], {
    env: {
      ...process.env, KODE_UI_LOCALE: locale, LC_ALL: locale === 'en' ? 'zh_CN.UTF-8' : 'en_US.UTF-8',
      DSH_HOME: dshHome, KODE_EXTENSION_DATA: data, KODE_WORKBENCH_CONNECTION: join(home, 'offline.json'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  assert.deepEqual(await once(child, 'close'), [0, null], stderr)
  assert.ok(stdout.includes('kode.extension.ready'), stderr)
  assert.doesNotMatch(stderr, /fixture-secret/)
  const progress = startupMessages(stdout)
  if (locale === 'en') {
    assert.doesNotMatch(progress, /\p{Script=Han}/u)
    assert.match(progress, /Replacing the Kode session plugin/)
    assert.match(progress, /Verifying 163 dependencies/)
    assert.match(progress, /Retrying in 10 seconds/)
    assert.match(progress, /rebuilding the cache/)
    assert.match(progress, /Resolved 163, reused 9, downloaded 1/)
    assert.match(progress, /Starting the local DSH service[\s\S]*Checking the page and stylesheets/)
  } else {
    assert.match(progress, /已解析 163 项，复用 9 项，下载 1 项/)
    assert.match(progress, /启动本地 DSH 服务[\s\S]*检查页面和样式/)
  }
  if (scenario === 'failed offline add' && locale === 'zh-CN') {
    assert.match(progress, /替换 Kode 会话插件，优先使用本地缓存/)
    assert.match(progress, /正在校验 163 项依赖/)
    assert.match(progress, /10 秒后重试/)
    assert.match(progress, /重建插件缓存/)
    assert.doesNotMatch(progress, /联网更新/)
  }
  await waitFor(() => existsSync(join(data, 'dsh.pid')))
  dshPid = Number(await readFile(join(data, 'dsh.pid'), 'utf8'))
  assert.equal(await readFile(join(data, 'mounts'), 'utf8'), 'mount\n')
  assert.equal(await readFile(join(data, 'css-checked'), 'utf8'), 'HEAD')
  assert.equal(await readFile(join(profile, 'cordis.yml'), 'utf8'), 'business configuration')
  assert.equal(await readFile(join(profile, 'sessions.sqlite'), 'utf8'), 'session database')
  const backups = (await readdir(profile)).filter(name => name.startsWith('.kode-dependencies-'))
  if (scenario === 'cache miss') {
    assert.match(progress, /优先使用本地缓存[\s\S]*正在联网更新/)
    assert.doesNotMatch(progress, /重建插件缓存/)
    assert.equal(backups.length, 0)
    return
  }
  assert.equal(backups.length, 1)
  const [quarantine] = backups
  assert.equal(await readFile(join(profile, quarantine, 'package.json'), 'utf8'), polluted)
  assert.equal(await readFile(join(profile, quarantine, 'pnpm-lock.yaml'), 'utf8'), lock)
  assert.equal(await readFile(join(profile, quarantine, 'node_modules/@kode/dsh/src/host.js'), 'utf8'), 'broken')
}

for (const handoff of [false, true]) test(handoff
  ? 'execve keeps the healthy profile running and stages the bundled update after readiness'
  : 'cold launch serves a complete shared DSH profile offline without bootstrapping pnpm',
{ skip: process.platform === 'win32' || (handoff && !process.execve) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-extension-shared-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), data = join(root, 'extension'), profile = join(home, '.dsh', 'profiles', 'kode')
  const edition = join(root, 'package')
  const { cp } = await import('node:fs/promises')
  await cp(new URL('../kode-extension', import.meta.url), edition, { recursive: true })
  await cp(new URL('../src/desktop-host.mjs', import.meta.url), join(edition, 'bin', 'desktop-host.mjs'))
  const files = [
    [join(profile, 'cordis.yml'), '[]'],
    [join(profile, 'node_modules/@kode/dsh/package.json'), '{"name":"@kode/dsh"}'],
    [join(profile, 'node_modules/@kode/dsh/src/host.js'), ''],
    [join(edition, 'vendor/kode-dsh.tgz'), 'archive'],
    ...(handoff ? [
      [join(data, 'runtime/node_modules/pnpm/package.json'), JSON.stringify({ version: kodeNewUi.pnpm })],
      [join(data, 'runtime/node_modules/pnpm/bin/pnpm.mjs'), ''],
    ] : []),
    [join(data, 'plugin.stamp'), kodeNewUi.dsh + ':' + (await import('node:crypto')).createHash('sha256').update('archive').digest('hex') + '\n'],
    [join(data, 'runtime/install.complete'), kodeNewUi.dsh],
    [join(data, 'runtime/node_modules/@deepseek-ai/dsh/package.json'), JSON.stringify({ version: kodeNewUi.dsh, type: 'module' })],
    [join(data, 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'), `
      import fs from 'node:fs'
      import http from 'node:http'
      export async function runCli({ packageManager } = {}) {
        if (${handoff}) fs.writeFileSync(${JSON.stringify(join(edition, 'vendor/kode-dsh.tgz'))}, 'updated')
        fs.writeFileSync(process.env.KODE_EXTENSION_DATA + '/served.json', JSON.stringify({ pid: process.pid, home: process.env.DSH_HOME, execArgv: process.execArgv, args: process.argv.slice(2), packageManager }))
        const server = http.createServer((req, res) => {
          if (req.url === '/fixture.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('body{}')
          res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="stylesheet" href="/fixture.css">')
        })
        server.listen(0, '127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=fixture'))
        process.on('SIGINT', () => server.close())
      }
    `],
  ]
  for (const [path, content] of files) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, { mode: 0o600 })
  }
  await mkdir(join(data, 'node-24/node_modules/node/bin'), { recursive: true })
  await writeFile(join(data, 'node-24/node_modules/node/package.json'), JSON.stringify({ version: kodeNewUi.fallbackNode }))
  await symlink(process.execPath, join(data, 'node-24/node_modules/node/bin/node'))
  const env = { ...process.env, PATH: '', KODE_UI_LOCALE: 'zh-CN', HOME: home, KODE_EXTENSION_DATA: data, KODE_WORKBENCH_CONNECTION: join(root, 'nonexistent') }
  delete env.DSH_HOME
  delete env.KODE_NEW_UI_DSH_VERSION
  const child = spawn(process.execPath, [join(edition, 'bin/start.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  let output = ''
  child.stdout.on('data', bytes => { output += bytes })
  await waitFor(() => output.includes('kode.extension.ready'))
  const progress = startupMessages(output)
  assert.match(progress, /直接使用已安装的版本/)
  assert.doesNotMatch(progress, /正在安装|正在替换/)
  const launch = JSON.parse(await readFile(join(data, 'served.json'), 'utf8'))
  const expectedHeapMb = Math.min(6144, Math.max(2048, Math.floor((await import('node:os')).totalmem() / (8 * 1024 * 1024))))
  assert.equal(launch.home, join(home, '.dsh'))
  assert.ok(launch.execArgv.includes(`--max-old-space-size=${expectedHeapMb}`), `expected default ${expectedHeapMb} MiB old-space cap, got ${JSON.stringify(launch.execArgv)}`)
  assert.deepEqual(launch.args.slice(0, 2), ['--profile', 'kode'])
  assert.equal(launch.packageManager.args[0], join(data, 'runtime/node_modules/pnpm/bin/pnpm.mjs'))
  assert.equal(existsSync(launch.packageManager.args[0]), handoff)
  if (handoff) {
    assert.equal(launch.pid, child.pid)
    const pending = join(data, 'plugin.pending.tgz')
    await waitFor(() => existsSync(pending))
    assert.equal(await readFile(pending, 'utf8'), 'updated')
  }
  assert.equal(existsSync(join(data, 'dsh-home')), false)
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) })
  child.stdin.end()
  assert.deepEqual(await exit, [0, null])
})
