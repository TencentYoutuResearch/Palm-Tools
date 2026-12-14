import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { migrateDshSessions } from '../scripts/migrate-dsh-sessions.js'

test('offline migration copies only missing checkpoints for unchanged identities, including earlier migrations', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kode-dsh-migrate-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'source'), target = join(dir, 'target'), backupDir = join(dir, 'backups')
  const cache = home => join(home, 'storages', 'session_projcache', 'sessions')
  const checkpoint = (home, id) => join(cache(home), id + '.json')
  await mkdir(backupDir)
  await mkdir(cache(source), { recursive: true })
  async function history(home, id, createdAt) {
    const reader = new JsonlSessionPersistence(new Context(), { root: join(home, 'sessions') })
    const handle = await reader.create({ id, version: 4, cwd: join(dir, 'project'), createdAt, isSeeded: false, delegationDepth: 0 })
    try {
      await handle.append([{ type: 'session/title', seq: 0, time: createdAt, data: { title: id, messageSeqs: [], source: { kind: 'user' } } }])
    } finally { await handle.close() }
  }
  for (const id of ['session-copy', 'session-conflict', 'session-repair']) {
    await history(source, id, 100)
    if (id !== 'session-repair') await writeFile(checkpoint(source, id), JSON.stringify({ title: id }))
  }
  await history(target, 'session-conflict', 101)
  const options = { source, target, backupDir, offline: true, runtimeModules: fileURLToPath(new URL('../node_modules', import.meta.url)) }
  await migrateDshSessions(options)
  await assert.rejects(readFile(checkpoint(target, 'session-copy')), { code: 'ENOENT' })
  const result = await migrateDshSessions({ ...options, apply: true })
  const conflict = result.sessions.find(entry => entry.action === 'copy-conflict')
  assert.ok(conflict)
  for (const id of [conflict.id, conflict.targetId, 'session-repair']) {
    await assert.rejects(readFile(checkpoint(target, id)), { code: 'ENOENT' })
  }
  assert.deepEqual(await readFile(checkpoint(target, 'session-copy')), await readFile(checkpoint(source, 'session-copy')))
  await writeFile(checkpoint(target, 'session-copy'), '{"title":"newer"}')
  await writeFile(checkpoint(source, 'session-repair'), '{"title":"recovered"}')
  await migrateDshSessions({ ...options, apply: true })
  assert.equal(await readFile(checkpoint(target, 'session-copy'), 'utf8'), '{"title":"newer"}')
  assert.equal(await readFile(checkpoint(target, 'session-repair'), 'utf8'), '{"title":"recovered"}')
  await assert.rejects(readFile(checkpoint(target, conflict.targetId)), { code: 'ENOENT' })
})
