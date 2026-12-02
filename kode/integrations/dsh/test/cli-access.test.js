import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createCliAccess, requiresCliLogin } from '../src/cli-access.js'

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
  assert.deepEqual(current.job, { phase: 'authorization', operation: 'cli-login', url: 'https://auth.openai.com/device', deviceCode: 'ABCD-EFGH' })
  await access.run(profile, 'cli-cancel')
  assert.equal((await access.run(profile, 'cli-access')).job.phase, 'cancelled')
  assert.equal((await access.run(profile, 'cli-access')).job.url, undefined)
  access.close()
})
test('missing package installation uses the target host and verifies discovery on exit', async () => {
  let installed = false
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  const access = createCliAccess({ locate: async name => (name === 'npm' || installed) ? '/target/' + name : undefined,
    launch(command, args) { assert.equal(command, '/target/npm'); assert.deepEqual(args, ['install', '--global', '@openai/codex']); return { child } } })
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
