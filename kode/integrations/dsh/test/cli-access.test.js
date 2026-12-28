import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { targetFor } from '../src/native-extensions.js'
import { isGrokExecutable } from '../src/spawn-command.js'
import { tmpdir } from 'node:os'
import { createCliAccess, loginBlocksSelection, requiresCliLogin } from '../src/cli-access.js'
import { unifiedCliPrefix } from '../src/agent-defaults.js'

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
test('missing package installation uses the target host and verifies discovery on exit', { skip: process.platform === 'win32' }, async () => {
  let installed = false
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  const access = createCliAccess({ locate: async name => (name === 'npm' || installed) ? '/target/' + name : undefined,
    launch(command, args) { assert.equal(command, '/target/npm'); assert.deepEqual(args, ['install', '--global', '--prefix', unifiedCliPrefix(), '@openai/codex']); return { child } } })
  const profile = { id: 'agent', executable: 'codex' }
  assert.equal((await access.run(profile, 'cli-access')).canInstall, true)
  await access.run(profile,'cli-install')
  installed = true; child.emit('close',0)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await access.run(profile,'cli-access')).job.phase,'completed')
  assert.equal(requiresCliLogin({ rpcCode:-32000 }),true)
  assert.equal(requiresCliLogin(new Error('network timeout')),false)
  access.close()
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

test('Grok and legacy Cursor status commands allow a slow cold start', async t => {
  const timer = t.mock.method(globalThis, 'setTimeout')
  for (const executable of ['grok', 'agent-host', 'gork', 'cursor-agent']) {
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


test('Grok browser login publishes an authorization URL without a matching code', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  const access = createCliAccess({ locate: async name => name, launch(command, args) {
    assert.equal(command, 'grok')
    assert.deepEqual(args, ['login'])
    return { child, async close() { child.emit('close', null) } }
  } })
  const profile = { id: 'grok', executable: 'grok' }
  try {
    await access.run(profile, 'cli-login')
    child.stdout.write('https://accounts.spacexsi.com/login?surface=grok-build')
    const { job } = await access.run(profile, 'cli-access')
    assert.equal(job.url, 'https://accounts.spacexsi.com/login?surface=grok-build')
    assert.equal(job.matchingCode, undefined)
  } finally { access.close() }
})


test('Grok Windows agent.exe is recognized only under the configured bin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-grok-win-'))
  try {
    const bin = join(root, 'bin')
    await mkdir(bin)
    const agent = join(bin, 'agent.exe')
    await writeFile(agent, '')
    assert.equal(isGrokExecutable(agent, { GROK_HOME: root }), true)
    assert.equal(isGrokExecutable(agent, { GROK_HOME: bin }), false)
    assert.equal(isGrokExecutable(join(bin, 'cursor-agent.exe'), { GROK_HOME: root }), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('login preflight and native targets resolve agent with the profile PATH', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-grok-preflight-'))
  try {
    const downloads = join(root, 'downloads'), grokBin = join(root, 'bin'), legacyBin = join(root, 'legacy')
    await Promise.all([mkdir(downloads), mkdir(grokBin), mkdir(legacyBin)])
    const script = `#!/bin/sh\necho '{"isAuthenticated":false}'\n`
    const grok = join(downloads, 'agent-host-2.0.25-test')
    await writeFile(grok, script, { mode: 0o700 })
    await symlink(grok, join(grokBin, 'agent'))
    await writeFile(join(legacyBin, 'agent'), script, { mode: 0o700 })
    const profile = { id: 'cursor', type: 'cursor', executable: 'agent', env: { HOME: root, PATH: grokBin, GROK_HOME: root } }
    assert.equal(await loginBlocksSelection(new Error('probe failed'), profile), true)
    assert.equal(await loginBlocksSelection(new Error('probe failed'), { ...profile, env: { ...profile.env, PATH: legacyBin } }), false)
    const targets = { 'directory-fixture': join(root, 'skills') }
    const profiles = { cursor: 'directory-fixture' }
    assert.equal(targetFor(profile, profiles, targets), 'directory-fixture')
    const prior = process.env.GROK_HOME
    process.env.GROK_HOME = root
    t.after(() => { if (prior === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = prior })
    delete profile.env.GROK_HOME
    assert.equal(targetFor(profile, profiles, targets), 'directory-fixture')
    profile.env.GROK_HOME = 'relative-grok'
    assert.equal(targetFor(profile, profiles, targets), 'directory-fixture')
    assert.equal(targetFor({ ...profile, env: { ...profile.env, PATH: legacyBin } }, profiles, targets), undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})


test('bare agent falls back to the Host local bin only without an explicit PATH', { skip: process.platform === 'win32' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'kode-grok-local-bin-'))
  const previousPath = process.env.PATH
  try {
    const bin = join(home, '.local', 'bin')
    const downloads = join(home, 'downloads')
    await mkdir(bin, { recursive: true })
    await mkdir(downloads)
    const executable = join(downloads, 'agent-host-2.0.25-test')
    await writeFile(executable, '', { mode: 0o700 })
    await symlink(executable, join(bin, 'agent'))
    const hostPath = join(home, 'empty-bin')
    process.env.PATH = hostPath
    const profile = { id: 'cursor', type: 'cursor', executable: 'agent', env: { HOME: home, GROK_HOME: home } }
    const profiles = { cursor: 'directory-fixture' }
    const targets = { 'directory-fixture': join(home, 'skills') }
    assert.equal(targetFor(profile, profiles, targets), 'directory-fixture')
    assert.equal(targetFor({ ...profile, env: { ...profile.env, PATH: hostPath } }, profiles, targets), undefined)
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(home, { recursive: true, force: true })
  }
})
