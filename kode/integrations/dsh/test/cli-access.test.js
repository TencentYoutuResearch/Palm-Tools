import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { createCliAccess, requiresCliLogin } from '../src/cli-access.js'
import { findExecutable, unifiedCliPrefix } from '../src/agent-defaults.js'

test('login uses the selected profile, deduplicates and clears the challenge on exit', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  const calls = []
  const access = createCliAccess({ locate: async (name, path) => path + '/' + name,
    launch(...args) { calls.push(args); return { child, async close() { child.emit('close', null) } } } })
  const profile = { id: 'remote', executable: 'codex', env: { PATH: '/remote/bin' } }
  const both = await Promise.all([access.run(profile, 'cli-login'), access.run(profile, 'cli-login')])
  assert.equal(both[0].job.phase, 'running')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 2), ['/remote/bin/codex', ['login', '--device-auth']])
  child.stdout.write('Open https://auth.openai.com/device\nCode ABCD-EFGH\n')
  const current = await access.run(profile, 'cli-access')
  assert.deepEqual(current.job, { id: both[0].job.id, phase: 'authorization', operation: 'cli-login', url: 'https://auth.openai.com/device', deviceCode: 'ABCD-EFGH' })
  await access.run(profile, 'cli-cancel')
  assert.equal((await access.run(profile, 'cli-access')).job.phase, 'cancelled')
  assert.equal((await access.run(profile, 'cli-access')).job.url, undefined)
  access.close()
})
test('missing CLI installation uses official native scripts or npm recipes and verifies post-install discovery', { skip: process.platform === 'win32' }, async t => {
  const nativeScript = 'curl --proto "=https" --proto-redir "=https" -fsSL "$1" | bash'
  const nativeCases = [
    ['claude', 'https://claude.ai/install.sh'],
    ['codex', 'https://chatgpt.com/codex/install.sh'],
    ['agent', 'https://cursor.com/install'],
    ['cursor-agent', 'https://cursor.com/install'],
    ['agy', 'https://antigravity.google/cli/install.sh'],
  ]
  for (const [executable, expectedUrl] of nativeCases) {
    let installed = false
    const launches = []
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const access = createCliAccess({
      locate: async name => (name === 'bash' || (installed && name === executable)) ? '/target/bin/' + name : undefined,
      launch(command, args) { launches.push([command, args]); return { child } },
    })
    const profile = { id: `install-${executable}`, executable }
    assert.equal((await access.run(profile, 'cli-access')).canInstall, true)
    await access.run(profile, 'cli-install')
    assert.equal(launches.length, 1)
    assert.equal(launches[0][0], '/target/bin/bash')
    assert.deepEqual(launches[0][1], ['-o', 'pipefail', '-c', nativeScript, 'install-cli', expectedUrl])
    assert.equal(launches[0][1][2].includes(expectedUrl), false, 'installer URL is passed only as positional $1')
    installed = true
    child.emit('close', 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await access.run(profile, 'cli-access')).job.phase, 'completed')
    access.close()
  }

  // Missing binary after native installer exits 0 reports missing-after-install
  {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const access = createCliAccess({
      locate: async name => name === 'bash' ? '/target/bin/bash' : undefined,
      launch() { return { child } },
    })
    const profile = { id: 'missing-codex', executable: 'codex' }
    await access.run(profile, 'cli-install')
    child.emit('close', 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await access.run(profile, 'cli-access')).job.phase, 'missing-after-install')
    access.close()
  }

  // npm recipes stay intact for codebuddy, tclaude and tcodex
  const npmCases = [
    ['codebuddy', ['install', '--global', '--prefix', unifiedCliPrefix(), '@tencent-ai/codebuddy-code']],
    ['tclaude', ['install', '--global', '--prefix', unifiedCliPrefix(), '--@tencent:registry=https://mirrors.tencent.com/npm', '@tencent/tclaude']],
    ['tcodex', ['install', '--global', '--prefix', unifiedCliPrefix(), '--@tencent:registry=https://mirrors.tencent.com/npm', '@tencent/tcodex']],
  ]
  for (const [executable, expectedArgs] of npmCases) {
    let installed = false
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const access = createCliAccess({
      locate: async name => (name === 'npm' || (installed && name === executable)) ? '/target/' + name : undefined,
      launch(command, args) { assert.equal(command, '/target/npm'); assert.deepEqual(args, expectedArgs); return { child } },
    })
    const profile = { id: `npm-${executable}`, executable }
    assert.equal((await access.run(profile, 'cli-access')).canInstall, true)
    await access.run(profile, 'cli-install')
    installed = true
    child.emit('close', 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await access.run(profile, 'cli-access')).job.phase, 'completed')
    access.close()
  }

  // Rejects shell metacharacters, unknown CLIs and absolute paths without launching anything
  for (const unsafe of ['codex; touch /tmp/pwn', '$(whoami)', '`id`', 'claude | sh', '/usr/local/bin/codex', 'unknown-cli']) {
    let launched = false
    const access = createCliAccess({
      locate: async name => (name === 'bash' || name === 'npm') ? '/target/bin/' + name : undefined,
      launch() { launched = true; throw new Error('must not launch') },
    })
    const profile = { id: 'unsafe', executable: unsafe }
    assert.equal((await access.run(profile, 'cli-access')).canInstall, false, unsafe)
    await assert.rejects(access.run(profile, 'cli-install'), /安装渠道/)
    assert.equal(launched, false)
    access.close()
  }

  // findExecutable discovers ~/.local/bin symlink drop targets even when PATH omits ~/.local/bin
  const { mkdtemp, mkdir, writeFile, symlink, chmod, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const fakeHome = await mkdtemp(join(tmpdir(), 'kode-native-install-home-'))
  t.after(() => rm(fakeHome, { recursive: true, force: true }))
  const releaseBin = join(fakeHome, 'releases', 'codex-bin')
  const localBin = join(fakeHome, '.local', 'bin')
  await mkdir(join(fakeHome, 'releases'), { recursive: true })
  await mkdir(localBin, { recursive: true })
  await writeFile(releaseBin, '#!/bin/sh\nexit 0\n')
  await chmod(releaseBin, 0o755)
  await symlink(releaseBin, join(localBin, 'codex'))
  const prevPrefix = process.env.KODE_CLI_PREFIX
  const prevPath = process.env.PATH
  try {
    process.env.KODE_CLI_PREFIX = join(fakeHome, '.local')
    process.env.PATH = '/usr/bin:/bin'
    assert.equal(await findExecutable('codex'), join(localBin, 'codex'))
  } finally {
    if (prevPrefix === undefined) delete process.env.KODE_CLI_PREFIX; else process.env.KODE_CLI_PREFIX = prevPrefix
    process.env.PATH = prevPath
  }

  assert.equal(requiresCliLogin({ rpcCode: -32000 }), true)
  assert.equal(requiresCliLogin(new Error('network timeout')), false)
})
test('wrapper auth status is read-only and returns only a tri-state', async () => {
  for (const [output, expected] of [['{"loggedIn":true,"email":"hidden"}','signed-in'], ['{"loggedIn":false}','signed-out'], ['upstream unavailable','unknown']]) {
    const access = createCliAccess({ locate: async () => '/ssh/bin/tcodex',
      launch(command, args) {
        assert.deepEqual(args, ['auth', 'status'])
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
        queueMicrotask(() => { child.stdout.write(output); child.emit('close', 0) })
        return { child }
      } })
    const state = await access.run({ id: 'wrapped', executable: 'tcodex' }, 'cli-auth-status')
    assert.equal(state.login, expected)
    assert.ok(!JSON.stringify(state).includes('hidden'))
    access.close()
  }
})

test('both Cursor status commands allow a slow cold start', async t => {
  const timer = t.mock.method(globalThis, 'setTimeout')
  for (const executable of ['agent', 'cursor-agent']) {
    const access = createCliAccess({ locate: async name => name, launch(command, args) {
      assert.deepEqual(args, ['status', '--format', 'json'])
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
      queueMicrotask(() => { child.stdout.write('{"isAuthenticated":true}'); child.emit('close', 0) })
      return { child }
    } })
    const result = await access.run({ id: executable, executable }, 'cli-auth-status')
    assert.equal(result.login, 'signed-in')
    assert.equal(timer.mock.calls.at(-1).arguments[1], 20_000)
    access.close()
  }
})

test('agy probes account usage on the selected Host and distinguishes auth from service failures', async () => {
  const results = [
    { stdout: '{"status":"SUCCESS","command":{"name":"usage","data":{"private":"hidden"}}}', expected: 'signed-in' },
    { stdout: '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}', expected: 'signed-in' },
    { stderr: 'Please sign in to view account usage', code: 1, expected: 'signed-out' },
    { stderr: 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.', code: 1, expected: 'signed-out' },
    { stderr: 'Error: network timeout', code: 1, expected: 'unknown' },
    { stdout: '{"status":"SUCCESS","command":{"name":"models","data":{}}}', expected: 'unknown' },
    { stdout: '{"status":"ERROR","command":{"name":"usage"}}', expected: 'unknown' },
  ]
  for (const { stdout, stderr, code = 0, expected } of results) {
    const profile = { id: 'agy-profile', executable: 'agy', env: { PATH: '/fixture/bin', HOME: '/fixture/home' } }
    const access = createCliAccess({
      locate: async (name, path) => path + '/' + name,
      launch(executable, args, cwd, env) {
        assert.equal(executable, '/fixture/bin/agy')
        assert.deepEqual(args, ['usage', '--json'])
        assert.equal(cwd, tmpdir())
        assert.equal(env.HOME, profile.env.HOME)
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
        queueMicrotask(() => {
          if (stdout) child.stdout.write(stdout)
          if (stderr) child.stderr.write(stderr)
          child.emit('close', code)
        })
        return { child }
      },
    })
    const status = await access.run(profile, 'cli-auth-status')
    assert.equal(status.login, expected)
    assert.equal(JSON.stringify(status).includes('hidden'), false)
    access.close()
  }
})

test('only a capability for the current Host login accepts a one-time code', async () => {
  for (const [executable, args, url] of [
    ['agy', ['acp', '--login'], 'https://accounts.google.com/o/oauth2/auth?state=a'],
    ['claude', ['auth', 'login'], 'https://claude.com/cai/oauth/authorize?state=b'],
  ]) {
    const process = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    const profile = { id: 'remote', executable }
    const access = createCliAccess({
      locate: async name => '/target/bin/' + name,
      launch(command, argv, cwd, env) {
        assert.equal(command, '/target/bin/' + executable)
        assert.deepEqual(argv, args)
        if (executable === 'claude') assert.equal(env.CLAUDE_CODE_FULL_SIGN_IN_LINK, '1')
        return { child: process, async close() { process.emit('close', null) } }
      },
    })
    const { job } = await access.run(profile, 'cli-login', { remote: true })
    process.stderr.write('https://unrelated.invalid/oauth?state=unsafe\n')
    assert.equal((await access.run(profile, 'cli-access')).job.url, undefined)
    process.stderr.write(url.substring(0, 14))
    process.stderr.write(url.substring(14) + '\nPaste the authorization code > ')
    assert.equal((await access.run(profile, 'cli-access')).job.needsCode, true)
    await assert.rejects(access.run(profile, 'cli-login-code', { jobId: 'stale', code: 'sample' }), /已失效/)
    await assert.rejects(access.run(profile, 'cli-login-code', { jobId: job.id, code: 'multiple\nlines' }), /一次性/)
    for (const url of ['https://example.com/oauth-callback?code=once', 'https://antigravity.google/oauth-callback?state=fixture', 'https://user@antigravity.google/oauth-callback?code=once']) {
      await assert.rejects(access.run(profile, 'cli-login-code', { jobId: job.id, code: url }), /一次性/)
    }
    const callback = 'https://antigravity.google/oauth-callback?state=fixture&code=one-time%2Fexample'
    if (executable === 'claude') await assert.rejects(access.run(profile, 'cli-login-code', { jobId: job.id, code: callback }), /一次性/)
    const code = executable === 'agy' ? callback : 'one-time/code#example'
    const result = await access.run(profile, 'cli-login-code', { jobId: job.id, code })
    assert.equal(process.stdin.read().toString(), code + '\n')
    assert.equal(JSON.stringify(result).includes(code), false)
    await assert.rejects(access.run(profile, 'cli-login-code', { jobId: job.id, code }), /已失效/)
    process.emit('close', 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await access.run(profile, 'cli-access')).job.phase, 'completed')
    assert.equal((await access.run(profile, 'cli-access')).job.url, undefined)
    access.close()
  }
})
test('Codex generic server errors and MCP sign-in errors do not summon a CLI dialog', () => {
  assert.equal(requiresCliLogin({ rpcCode: -32000, message: 'server overloaded' }, { type: 'codex' }), false)
  assert.equal(requiresCliLogin({ code: -32000, message: 'login' }, { type: 'cursor' }), true)
  assert.equal(requiresCliLogin(new Error('MCP authorization failed: authentication required'), { type: 'claude' }), false)
  assert.equal(requiresCliLogin(new Error('Not authenticated. Please run /login.'), { type: 'cursor' }), true)
})

test('a login error from the active CLI reaches the native DSH session record', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Sessions } = await import('@deepseek-ai/dsh-session-store')
  const { default: Projections } = await import('@deepseek-ai/dsh-session-projection')
  const { prepareTestSession } = await import('./session-fixture.js')
  const { AgentRuntimeAdapter, profileRoute } = await import('../src/agent-runtime.js')
  const ctx = new Context()
  const projections = await ctx.plugin(Projections), sessions = await ctx.plugin(Sessions)
  const session = prepareTestSession(ctx.sessions, 'needs-cli-login')
  const leave = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  const profile = { id: 'remote-account', name: 'Remote', type: 'cursor' }
  const agent = { id: session.id, session, ctx }
  const adapter = new AgentRuntimeAdapter({ agents: { get: () => agent } }, {
    list: () => [profile], bind: async () => ({ seenInputs: [] }), binding: () => undefined,
  })
  let error = Object.assign(new Error('Authentication required'), { code: -32000 })
  adapter.createRuntime = async () => { throw error }
  async function send() {
    const request = { sessionId: agent.id, provider: profileRoute(profile.id), model: 'fixture', messages: [{ role: 'user', id: 'one', content: [{ type: 'text', text: 'hello' }] }] }
    for await (const _ of adapter.stream(request)) { /* drain the native turn */ }
  }
  try {
    await assert.rejects(send(), /Authentication required/)
    error = new Error('service timeout')
    await assert.rejects(send(), /service timeout/)
    const events = session.snapshotEvents().filter(e => e.type === 'plugin:kode/cli-login-required')
    assert.deepEqual(events.map(e => e.data), [{ profileId: profile.id }])
  } finally { await adapter.close(); leave(); await sessions.dispose(); await projections.dispose() }
})

test('owner HTTP requests complete a CLI login on the originating Host only', { skip: process.platform === 'win32' }, async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { registerAgentHubApi } = await import('../src/agent-hub-api.js')
  const root = await mkdtemp(join(tmpdir(), 'kode-host-login-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, 'agy')
  await writeFile(executable, '#!/usr/bin/env node\n' + [
    'if (process.argv.slice(2).join(" ") !== "acp --login") process.exit(2)',
    'console.log("https://accounts.google.com/o/oauth2/auth?state=test")',
    'process.stdin.once("data", input => process.exit(input.toString().trim() === "one-time-example" ? 0 : 1))',
  ].join('\n'), { mode: 0o700 })
  async function host() {
    let handler
    const close = registerAgentHubApi({
      webServer: { register(route) { handler = route.handler } },
      connection: { admit: req => ({ peer: { principal: { kind: req.headers['x-role'] } } }) },
    }, { service: { profiles: { list: () => [{ id: 'profile', executable, env: { PATH: dirname(process.execPath) } }] } } })
    const server = createServer((req, res) => void handler(req, res))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { close(); server.closeAllConnections(); server.close() })
    return async (action, rest = {}, role = 'owner') => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/kode/agent-hub', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-role': role },
        body: JSON.stringify({ action, profileId: 'profile', ...rest }),
      })
      return { status: response.status, value: await response.json() }
    }
  }
  const [local, remote] = await Promise.all([host(), host()])
  assert.equal((await remote('cli-login', {}, 'guest')).status, 403)
  const started = await remote('cli-login')
  assert.equal(started.status, 200)
  async function phase(expected) {
    for (let i = 0; i < 300; i++) {
      const { value } = await remote('cli-access')
      if (value.job.phase === expected) return value.job
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('job never reached ' + expected)
  }
  assert.equal((await phase('authorization')).needsCode, true)
  const input = { jobId: started.value.job.id, code: 'one-time-example' }
  assert.equal((await local('cli-login-code', input)).status, 400)
  assert.equal((await remote('cli-login-code', input)).status, 200)
  assert.equal((await phase('completed')).url, undefined)
  assert.equal((await local('cli-access')).value.job, undefined)
})
