import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recoverStalePluginOperation } from '../kode-extension/bin/plugin-recovery.mjs'

async function fixture(text) {
  const root = await mkdtemp(join(tmpdir(), 'kode-plugin-recovery-'))
  const data = join(root, 'data')
  const dshHome = join(data, 'dsh-home')
  const profile = join(dshHome, 'profiles', 'kode')
  const record = join(profile, '.plugin-manager', 'run.json')
  await mkdir(join(profile, '.plugin-manager'), { recursive: true })
  if (text !== null) await writeFile(record, text)
  return { root, data, dshHome, record }
}

test('a stale installer owned by the private profile is stopped before retrying', async () => {
  const h = await fixture(JSON.stringify({ pid: 2002, grouped: false }))
  try {
    const alive = new Set([2002, 2001, 2003])
    const commands = new Map([
      [2002, `node pnpm add ${h.data}/packages/kode-dsh-test.tgz`],
      [2001, `node ${h.data}/runtime/node_modules/.bin/dsh plugin --profile kode add ${h.data}/packages/kode-dsh-test.tgz`],
    ])
    const parents = new Map([[2002, 2001], [2001, 1]])
    const children = new Map([[2002, [2003]]])
    const stopped = []
    const result = await recoverStalePluginOperation({
      data: h.data,
      dshHome: h.dshHome,
      io: {
        alive: pid => alive.has(pid),
        commandLine: pid => commands.get(pid) ?? null,
        parentPid: pid => parents.get(pid) ?? null,
        childPids: pid => children.get(pid) ?? [],
        stop: pid => { stopped.push(pid); alive.delete(pid) },
        wait: async () => {},
      },
    })
    assert.equal(result.reason, 'stale-installer')
    assert.deepEqual(stopped.sort(), [2001, 2002, 2003])
    await assert.rejects(readFile(h.record), { code: 'ENOENT' })
  } finally { await rm(h.root, { recursive: true, force: true }) }
})

test('an unrelated reused PID only loses the stale record', async () => {
  const h = await fixture(JSON.stringify({ pid: 3003, grouped: false }))
  try {
    const stopped = []
    const result = await recoverStalePluginOperation({
      data: h.data,
      dshHome: h.dshHome,
      io: {
        alive: () => true,
        commandLine: () => '/Applications/Safari.app/Contents/MacOS/Safari',
        stop: pid => stopped.push(pid),
      },
    })
    assert.equal(result.reason, 'unrelated-process')
    assert.deepEqual(stopped, [])
    await assert.rejects(readFile(h.record), { code: 'ENOENT' })
  } finally { await rm(h.root, { recursive: true, force: true }) }
})

test('dead and malformed records are removed without stopping processes', async () => {
  for (const text of [JSON.stringify({ pid: 4004, grouped: true }), '{broken']) {
    const h = await fixture(text)
    try {
      let stopped = false
      await recoverStalePluginOperation({
        data: h.data,
        dshHome: h.dshHome,
        io: { alive: () => false, stop: () => { stopped = true } },
      })
      assert.equal(stopped, false)
      await assert.rejects(readFile(h.record), { code: 'ENOENT' })
    } finally { await rm(h.root, { recursive: true, force: true }) }
  }
})

test('a stale installer that will not stop keeps its record and fails visibly', async () => {
  const h = await fixture(JSON.stringify({ pid: 5005, grouped: false }))
  try {
    let clock = Date.now()
    await assert.rejects(recoverStalePluginOperation({
      data: h.data,
      dshHome: h.dshHome,
      io: {
        alive: () => true,
        commandLine: () => `node pnpm add ${h.data}/packages/kode-dsh-test.tgz`,
        parentPid: () => null,
        childPids: () => [],
        stop: () => {},
        wait: async () => {},
        now: () => (clock += 10_000),
      },
    }), /still running/)
    assert.match(await readFile(h.record, 'utf8'), /5005/)
  } finally { await rm(h.root, { recursive: true, force: true }) }
})
