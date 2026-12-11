import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const start = source.indexOf('    const nativeRefreshes = new Map()')
const end = source.indexOf('    const resumeRows = resumeCandidates(', start)
assert.ok(start > 0 && end > start, 'the sidebar navigate block is in the client combo')

function scope() {
  const calls = []
  const pending = []
  const nativeSessionRequest = (host, options) => {
    calls.push(['native', host, options.input.sessionId])
    return new Promise(resolve => pending.push(resolve))
  }
  const s = vm.createContext({
    nativeSessionRequest,
    refreshWorkspaceDirectory: () => { calls.push(['refresh-directory']) },
    notify: (text, warning) => calls.push(['notice', text, warning]),
    switchHost: async (host, target) => { calls.push(['switch', host, target.sessionId]) },
    markDshStartup: stage => calls.push(['mark', stage]),
    sessionOpening: { set: value => calls.push(['loading', value]) },
    opening: { current: false },
    setBusy: () => {}, setError: () => {},
    avatarContext: { get: () => undefined },
    setTimeout, clearTimeout,
    showShared: () => {}, kodeEmbedded: () => false, transport: undefined,
    props: {}, kodeT: text => text, projectCall: async () => { throw new Error('unexpected project call') },
  })
  vm.runInContext(source.slice(start, end) + '\n  globalThis.__navigate = navigate\n', s)
  return { s, calls, pending, nativeSessionRequest }
}

test('opening a restored session does not wait for native history', async () => {
  const { s, calls, pending } = scope()
  await s.__navigate('local', { sessionId: 'session-restored', refreshNative: true })
  assert.deepEqual(calls.filter(row => row[0] === 'switch'), [['switch', 'local', 'session-restored']])
  assert.ok(calls.some(row => row[0] === 'mark' && row[1] === 'session-opened'))
  assert.deepEqual(calls.at(-1), ['loading', false], 'the conversation body is no longer inert')
  assert.equal(pending.length, 1, 'the native refresh started in the background and is still pending')
  assert.equal(calls.filter(row => row[0] === 'native').length, 1)
})

test('repeated opens of the same session share one native refresh', async () => {
  const { s, calls, pending } = scope()
  await s.__navigate('local', { sessionId: 'session-restored', refreshNative: true })
  await s.__navigate('local', { sessionId: 'session-restored', refreshNative: true })
  assert.equal(calls.filter(row => row[0] === 'native').length, 1, 'duplicate refresh is deduplicated')
  pending[0]({ sessionId: 'session-restored' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(calls.some(row => row[0] === 'refresh-directory'), 'the sidebar updates locally when history arrives')
  await s.__navigate('local', { sessionId: 'session-restored', refreshNative: true })
  assert.equal(calls.filter(row => row[0] === 'native').length, 2, 'a later open may refresh again')
})
