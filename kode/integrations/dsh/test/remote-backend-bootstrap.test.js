/** The DSH installer reuses the workbench installed by the shared core. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { compileFunction } from 'node:vm'

const source = await readFile(new URL('../src/remote-install.mjs', import.meta.url), 'utf8')
const body = source.slice(source.indexOf('async function sharedBackend('), source.indexOf('async function start(state'))

test('the DSH installer reads the shared connection instead of bootstrapping kode', async () => {
  const connection = { url: 'http://127.0.0.1:46767', token_file: '/fixture/shared/admin.token', server_command: '/fixture/shared/bin/kode' }
  const backendCalls = []
  const sharedBackend = compileFunction(`${body}; return sharedBackend`, ['homedir', 'join', 'readJson', 'readFile', 'backend', 'connectionFile'])(
    () => '/fixture/home', (...parts) => parts.join('/'), async () => connection,
    async () => 'administrator-token\n', async (_state, path) => { backendCalls.push(path); return { node_id: 'existing-node' } }, '/fixture/home/.config/kode/workbench-connection.json',
  )
  const state = { backendPid: 42 }
  assert.equal(await sharedBackend(state), connection)
  assert.equal(state.backendPort, 46767)
  assert.equal(state.nodeId, 'existing-node')
  assert.equal(state.adminToken, 'administrator-token')
  assert.equal(state.backendPid, undefined)
  assert.deepEqual(backendCalls, ['node'])
  assert.doesNotMatch(body, /bootstrap-workbench|--link-token|spawn\(/)
})
