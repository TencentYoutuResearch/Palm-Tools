/** An unhealthy plugin set is what an upgrade repairs: only live sessions may block it. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { compileFunction } from 'node:vm'
import { randomUUID } from 'node:crypto'

const source = await readFile(new URL('../src/remote-install.mjs', import.meta.url), 'utf8')
const body = source.slice(source.indexOf('async function sessionItems('), source.indexOf('async function waitFor('))
const sessionGuard = compileFunction(`${body}; return sessionGuard`, ['web', 'randomUUID'])(
  async (_state, path) => {
    if (path === '/api/kode/agents') throw new Error('kode backend (400): cannot read Agent configuration')
    return { result: { ok: true, value: { items: [] } } }
  }, randomUUID,
)
const guardWith = listing => compileFunction(`${body}; return sessionGuard`, ['web', 'randomUUID'])(async () => listing, randomUUID)
const idle = { result: { ok: true, value: { items: [] } } }

test('a degraded but responsive service can be replaced when no session is running', async () => {
  // This is the state that used to deadlock: /api/kode/agents fails (so healthy()
  // is false), while /api/session/list is still authoritative about sessions.
  assert.equal(await sessionGuard({ webPid: 42 }), 'free')
  assert.equal(await guardWith({ result: { ok: true, value: { items: [{ running: false, projections: { values: { inbox: { 'next-turn': [] } } } }] } } })({ webPid: 42 }), 'free')
  assert.doesNotMatch(body.slice(body.indexOf('async function sessionGuard(')), /healthy\(/)
})

test('running or queued conversations block a replacement', async () => {
  assert.equal(await guardWith({ result: { ok: true, value: { items: [{ running: true }] } } })({}), 'active')
  assert.equal(await guardWith({ result: { ok: true, value: { items: [{ running: false, projections: { values: { inbox: { 'next-turn': ['waiting'] } } } }] } } })({}), 'active')
})

test('an unreadable service is never overwritten', async () => {
  const timedOut = compileFunction(`${body}; return sessionGuard`, ['web', 'randomUUID'])(async () => { throw new Error('远端 dsh 尚未就绪。') }, randomUUID)
  assert.equal(await timedOut({}), 'unavailable')
  assert.equal(await guardWith({ result: { ok: false } })({}), 'unavailable')
  assert.equal(await guardWith({ result: { ok: true, value: {} } })({}), 'unavailable')
})

test('the existing-service branch gates replacement on sessions, not plugin health', () => {
  const branch = source.slice(source.indexOf("previous = await readJson(stateFile)"), source.indexOf("const release = join(base, 'releases'"))
  assert.doesNotMatch(source, /已有远端服务状态异常/)
  assert.doesNotMatch(branch, /healthy\(previous, \{ requireProjectHosts: false \}\)/)
  assert.match(branch, /const sessions = await sessionGuard\(previous\)/)
  assert.match(branch, /sessions === 'unavailable'/)
  assert.match(branch, /sessions === 'active'/)
  assert.match(source, /if \(await sessionGuard\(previous\) !== 'free'\)/)
  assert.match(source, /if \(activeStep\) progress\(activeStep, 'failed'/)
})

test('health checks probe only the installed web service', () => {
  assert.doesNotMatch(source, /web\(state, '\/api\/kode\/agents'\)/)
  assert.match(source, /await sessionItems\(state\) !== null/)
  assert.match(source, /if \(!await sessionItems\(state\)\) throw new Error\('Starting'\)/)
})
