import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signalAgentProcess, reapOrphanAgentGroups, spawnAgent } from '../src/managed-agent-process.js'

const withRegistry = entries => {
  const dir = mkdtempSync(join(tmpdir(), 'kode-acp-reaper-'))
  const file = join(dir, 'groups.json')
  if (entries !== undefined) writeFileSync(file, JSON.stringify(entries))
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const options = (file, overrides = {}) => ({
  file, graceMs: 0, wait: async () => {}, kill: () => {}, isAlive: () => false,
  ...overrides,
})

test('a protected process group falls back to its owned live child', () => {
  const calls = [], child = { pid: 321, exitCode: null, signalCode: null, kill: signal => calls.push(signal) }
  signalAgentProcess(child, 'SIGKILL', { platform: 'darwin', killGroup: pid => { assert.equal(pid, -321); throw Object.assign(new Error('protected group'), { code: 'EPERM' }) } })
  assert.deepEqual(calls, ['SIGKILL'])
})

test('protected reaped groups and denied child signals cannot escape a cleanup timer', () => {
  const denied = () => { throw Object.assign(new Error('protected process'), { code: 'EPERM' }) }
  assert.doesNotThrow(() => signalAgentProcess({ pid: 321, exitCode: null, signalCode: null, kill: denied }, 'SIGKILL', { platform: 'darwin', killGroup: denied }))
  signalAgentProcess({ pid: 321, exitCode: 0, signalCode: null, kill: () => assert.fail('must not signal a reaped child') }, 'SIGKILL', { platform: 'darwin', killGroup: denied })
})

test('a crashed Host leaves groups that the next Host reaps', async () => {
  const { file, cleanup } = withRegistry([{ pgid: 4242, ownerPid: 99999999, command: 'codebuddy' }])
  try {
    const calls = []
    const reaped = await reapOrphanAgentGroups(options(file, {
      platform: 'linux',
      isAlive: pid => pid === -4242,
      kill: (pid, signal) => calls.push([pid, signal]),
    }))
    assert.deepEqual(reaped, [4242])
    assert.deepEqual(calls, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  } finally { cleanup() }
})

test('a group that exits on SIGTERM is not force-killed', async () => {
  const { file, cleanup } = withRegistry([{ pgid: 4242, ownerPid: 99999999 }])
  try {
    let alive = true
    const calls = []
    await reapOrphanAgentGroups(options(file, {
      platform: 'linux',
      isAlive: pid => pid === -4242 && alive,
      kill: (pid, signal) => { calls.push([pid, signal]); if (signal === 'SIGTERM') alive = false },
    }))
    assert.deepEqual(calls, [[-4242, 'SIGTERM']])
  } finally { cleanup() }
})

test('groups owned by a live Host are left alone', async () => {
  const entries = [{ pgid: 4242, ownerPid: process.pid, command: 'codebuddy' }]
  const { file, cleanup } = withRegistry(entries)
  try {
    const calls = []
    const reaped = await reapOrphanAgentGroups(options(file, {
      platform: 'linux',
      isAlive: pid => pid === -4242 || pid === process.pid,
      kill: (pid, signal) => calls.push([pid, signal]),
    }))
    assert.deepEqual(reaped, [])
    assert.deepEqual(calls, [])
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1)
  } finally { cleanup() }
})

test('stale entries whose group already exited are dropped without signalling', async () => {
  const { file, cleanup } = withRegistry([{ pgid: 4242, ownerPid: 99999999 }, { pgid: 4243, ownerPid: 99999999 }])
  try {
    const calls = []
    const reaped = await reapOrphanAgentGroups(options(file, { kill: (pid, signal) => calls.push([pid, signal]) }))
    assert.deepEqual(reaped, [])
    assert.deepEqual(calls, [])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  } finally { cleanup() }
})

test('an empty or corrupt registry is harmless', async () => {
  for (const content of [undefined, 'not json', '{"a":1}']) {
    const { file, cleanup } = withRegistry(undefined)
    try {
      if (content !== undefined) writeFileSync(file, content)
      assert.deepEqual(await reapOrphanAgentGroups(options(file)), [])
    } finally { cleanup() }
  }
})

test('spawnAgent registers the group and close() unregisters it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kode-acp-registry-'))
  const previous = process.env.KODE_STATE_HOME
  process.env.KODE_STATE_HOME = dir
  const file = join(dir, 'acp-process-groups.json')
  const state = spawnAgent(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], dir)
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].pgid, state.child.pid)
    assert.equal(entries[0].ownerPid, process.pid)
    await state.close()
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  } finally {
    try { await state.close() } catch {}
    if (previous === undefined) delete process.env.KODE_STATE_HOME
    else process.env.KODE_STATE_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a cleaned-up working directory fails before spawning the CLI', () => {
  const { file, cleanup } = withRegistry()
  cleanup()
  assert.throws(() => spawnAgent(process.execPath, [], file), {
    message: `Working directory missing (worktree cleaned up): ${file}`,
  })
})
