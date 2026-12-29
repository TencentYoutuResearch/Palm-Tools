import test from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'
import { desktopFiles, archiveFolders } from '../packages/transport/desktop-files.js'

function setup(current) {
  const state = { current, catalogHost: current, revision: 0 }
  const env = new EventTarget()
  env.kodeDesktop = { filePath: f => '/local/' + f.name, pickDirectory: async () => '/local' }
  env.confirm = () => true
  const api = desktopFiles(env, () => ({ ...state }))
  return { api, env, state }
}

test('cached paths and native picker follow host changes and disposal', async () => {
  const { api, env, state } = setup('local')
  const bridge = env.__DSH_HOST_PATHS__
  const file = { name: 'test' }
  assert.equal(bridge.pathFor(file), '/local/test')
  assert.equal(await api.pick(), '/local')
  const pending = api.pick()
  state.switching = true
  assert.equal(await pending, null)
  assert.equal(bridge.pathFor(file), '')
  assert.match(api.intake(assert.fail, [file]), /切换/)
  state.switching = false
  state.current = state.catalogHost = 'ssh'
  assert.equal(await api.pick(), null)
  assert.equal(bridge.pathFor(file), '')
  api.intake(files => assert.equal(files[0], file), [file])
  state.current = state.catalogHost = 'local'
  assert.equal(bridge.pathFor(file), '/local/test')
  api.dispose()
  assert.equal(env.__DSH_HOST_PATHS__, undefined)
  assert.equal(bridge.pathFor(file), '')
})

for (const type of ['paste', 'drop']) test(type + ' archives SSH directories only after confirmation', async () => {
  const { api, env, state } = setup('ssh')
  const file = new File(['hello'], 'x.txt')
  const folder = { name: 'code', isDirectory: true, createReader() {
    const batches = [[{ name: file.name, file: resolve => resolve(file) }], []]
    return { readEntries: resolve => resolve(batches.shift()) }
  } }
  const event = new Event(type)
  event[type === 'paste' ? 'clipboardData' : 'dataTransfer'] = { items: [{ webkitGetAsEntry: () => folder }] }
  const results = []
  const send = () => {
    env.dispatchEvent(event)
    api.intake(files => { results.push(files) }, [folder, file], new Set([folder]), () => true)
  }
  env.confirm = () => false
  send()
  env.confirm = () => true
  send()
  state.revision++
  send()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(results.length, 1)
  const [original, zip] = results[0]
  assert.equal(original, file)
  assert.equal(zip.name, 'code.zip')
  const contents = unzipSync(new Uint8Array(await zip.arrayBuffer()))
  assert.equal(new TextDecoder().decode(contents['code/x.txt']), 'hello')
})

test('unsafe paths and oversized files fail before reading bytes', async () => {
  await assert.rejects(archiveFolders([{ name: '..' }], () => true), /无效/)
  await assert.rejects(archiveFolders([{ name: 'big', file: resolve => resolve({ size: 34e6 }) }], () => true), /32 MiB/)
})

test('composer archives allow 50 MiB and honor cancellation during the last read', async () => {
  let active = true
  const entry = { name: 'last', file: resolve => resolve({
    size: 34e6,
    async arrayBuffer() { active = false; return new ArrayBuffer(0) },
  }) }
  await assert.rejects(archiveFolders([entry], () => active, 50), /已取消/)
  await assert.rejects(archiveFolders([{ name: 'big', file: resolve => resolve({ size: 53e6 }) }], () => true, 50), /50 MiB/)
})
