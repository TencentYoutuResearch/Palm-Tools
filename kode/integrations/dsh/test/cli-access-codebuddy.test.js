import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { readCodeBuddyLogin, startCodeBuddyLogin } from '../src/cli-access-codebuddy.js'

const profile = { args: [], env: { CODEBUDDY_CONFIG_DIR: '/tmp/example', CODEBUDDY_INTERNET_ENVIRONMENT: '' } }
const exe = '/test/bin/codebuddy'

function fixture({ methods = ['iOA', 'external'], status = {}, notificationUrls = [], hang = false, statusError = false } = {}) {
  const calls = [], argsSeen = [], children = []
  let closed = 0
  const launch = (...args) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    argsSeen.push(args)
    children.push(child)
    const send = msg => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
    let authenticated = false
    const lines = createInterface({ input: child.stdin })
    lines.on('line', line => {
      const { method, params, id } = JSON.parse(line)
      calls.push({ method, params })
      if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: methods.map(id => ({ id, name: id, description: null })) } })
      else if (method === '_codebuddy.ai/getUserInfo') {
        if (statusError) send({ id, error: { code: -32601, message: 'Unknown method' } })
        else send({ id, result: authenticated ? { userInfo: { userId: 'named', accessToken: 'private-example' } } : status })
      } else if (method === 'authenticate') {
        for (const authUrl of notificationUrls) send({ method: '_codebuddy.ai/authUrl', params: { authUrl } })
        if (!hang) {
          authenticated = true
          send({ id, result: { _meta: { 'codebuddy.ai/userinfo': { userId: 'named', token: 'private-example' } } } })
        }
      }
    })
    return { child, async close() { closed++; lines.close(); child.stdout.end(); child.stdin.end(); child.emit('close') } }
  }
  return { launch, calls, argsSeen, children, get closed() { return closed } }
}

test('CodeBuddy probes the target CLI using stdio; account information is reduced to a login state', async () => {
  for (const [status, expected] of [[{}, 'signed-out'], [{ userInfo: { userId: 'existing', token: 'private' } }, 'signed-in'], [{ userInfo: {} }, 'unknown']]) {
    const p = fixture({ status })
    assert.equal(await readCodeBuddyLogin(profile, exe, p.launch), expected)
    assert.deepEqual(p.argsSeen[0].slice(0, 2), [exe, ['--acp']])
    assert.equal(p.argsSeen[0][3], profile.env)
    assert.deepEqual(p.calls.map(c => c.method), ['initialize', '_codebuddy.ai/getUserInfo'])
    assert.equal(p.closed, 1)
  }
  assert.equal(await readCodeBuddyLogin(profile, exe, fixture({ statusError: true }).launch), 'unknown')
})

test('CodeBuddy uses advertised auth, accepts only the vendor browser URL, and verifies the result on the target', async () => {
  const url = 'https://www.codebuddy.cn/login?state=example'
  const p = fixture({ methods: ['internal', 'external'], notificationUrls: [url] })
  const urls = []
  assert.equal(await startCodeBuddyLogin(profile, exe, p.launch, u => urls.push(u)).finished, true)
  assert.deepEqual(urls, [url])
  assert.deepEqual(p.calls.filter(c => c.method === 'authenticate').map(c => c.params.methodId), ['internal'])
  assert.equal(p.calls.at(-1).method, '_codebuddy.ai/getUserInfo')
  const custom = fixture({ methods: ['iOA', 'external', 'internal'] })
  assert.equal(await startCodeBuddyLogin({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'external' } }, exe, custom.launch).finished, true)
  assert.equal(custom.calls.find(c => c.method === 'authenticate').params.methodId, 'external')
  assert.equal(p.closed, 1)
  for (const unsafe of ['http://localhost/cb', 'https://wrong.example/path', 'https://copilot.tencent.com/login?access_token=secret', 'https://hacker@www.codebuddy.ai/']) {
    const unsupported = fixture({ hang: true, notificationUrls: [unsafe] })
    const job = startCodeBuddyLogin(profile, exe, unsupported.launch, () => assert.fail('unexpected URL'))
    await assert.rejects(job.finished, { code: 'MANUAL_AUTH' })
    assert.equal(unsupported.closed, 1)
  }
})

test('CodeBuddy never reauthenticates an existing account or invents an unsupported login method', async () => {
  const existing = fixture({ status: { userInfo: { userId: 'current' } } })
  assert.equal(await startCodeBuddyLogin(profile, exe, existing.launch).finished, true)
  assert.equal(existing.calls.some(c => c.method === 'authenticate'), false)
  for (const p of [fixture({ methods: [] }), fixture({ methods: ['selfhosted'] }), fixture({ status: { userInfo: {} } }), fixture({ statusError: true })]) {
    await assert.rejects(startCodeBuddyLogin(profile, exe, p.launch).finished, { code: 'MANUAL_AUTH' })
    assert.equal(p.calls.some(c => c.method === 'authenticate'), false)
  }
})

test('cancel and timeout settle pending CodeBuddy login and release the owned child only once', async () => {
  for (const cancel of [true, false]) {
    const p = fixture({ hang: true })
    const job = startCodeBuddyLogin(profile, exe, p.launch, undefined, 30)
    const settled = assert.rejects(job.finished)
    // Keep the loop alive as a real pipe would during the timer case.
    await new Promise(resolve => setTimeout(resolve, cancel ? 5 : 45))
    if (cancel) await Promise.all([job.close(), job.close()])
    await settled
    assert.equal(p.closed, 1)
  }
})
