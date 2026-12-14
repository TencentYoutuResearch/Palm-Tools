import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { buildHistorySeed } from '../src/native-history.js'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/compact-dsh-logs.js', import.meta.url))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const jsonl = bytes => zstdDecompressSync(bytes).toString('utf8').trimEnd().split('\n').map(JSON.parse)

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'kode-dsh-compact-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const home = join(directory, 'fixture-home'), root = join(home, 'sessions'), backups = join(directory, 'backups')
  await mkdir(backups)
  const id = 'session-v4-fixture'
  const header = { id, version: 4, cwd: join(directory, 'project'), createdAt: 100, isSeeded: false, delegationDepth: 0 }
  const reader = new JsonlSessionPersistence(new Context(), { root })
  const events = buildHistorySeed({ timeline: [
    { kind: 'text', role: 'user', text: 'User prompt', time: 100 },
    { kind: 'text', role: 'agent', text: 'Final answer', time: 110 },
  ] }, { provider: 'fixture', model: 'fixture' })
  const record = (method, type = 'plugin:kode/native-event') => ({
    type, time: 109, ignorable: true, data: { event: { method, params: { delta: randomBytes(4096).toString('hex') } } },
  })
  const methods = ['item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta']
  const at = events.findIndex(event => event.type === 'assistant/message')
  events.splice(at, 0, ...methods.map(method => record(method)), record('item/completed'), record('item/commandExecution/outputDelta'), record(methods[0], 'plugin:fixture/foreign'))
  for (const payload of ['a', 'b']) events.splice(at, 0, { type: 'plugin:fixture/retained', time: 109, ignorable: true, data: payload.repeat(640 * 1024) })
  for (const [seq, event] of events.entries()) event.seq = seq
  const handle = await reader.create(header)
  try {
    await handle.append(events.slice(0, at + 2))
    await handle.append(events.slice(at + 2))
  } finally { await handle.close() }
  const path = (await reader.stat(id)).location.path
  const run = async (...args) => JSON.parse((await exec(process.execPath, [script, '--home', home, ...args], { maxBuffer: 4 * 1024 * 1024 })).stdout)
  return { directory, root, backups, reader, path, id, run, removedSeqs: [at + 2, at + 3, at + 4] }
}

test('v4 compaction previews without writes and preserves all non-delta records and original backup', async t => {
  const { backups, root, path, id, run, removedSeqs } = await fixture(t)
  const original = await readFile(path), before = await stat(path)
  const files = await readdir(dirname(path))
  assert.equal(original[4] & 4, 4, 'the fixture uses a checksummed zstd header frame')
  const preview = await run()
  assert.equal(preview.apply, false)
  assert.equal(preview.sessions[0].status, 'would-compact')
  assert.equal(preview.sessions[0].removed, 3)
  assert.equal(preview.sessions[0].sourceSha256, hash(original))
  assert.deepEqual(await readFile(path), original)
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs)
  assert.deepEqual(await readdir(dirname(path)), files)
  assert.deepEqual(await readdir(backups), [])
  await assert.rejects(run('--apply', '--backup-dir', backups), /--apply requires --offline and --backup-dir/)
  await assert.rejects(run('--apply', '--offline'), /--apply requires --offline and --backup-dir/)
  await assert.rejects(run('--apply', '--offline', '--backup-dir', dirname(path)), /outside the sessions directory/)

  const result = await run('--apply', '--offline', '--backup-dir', backups)
  const [entry] = result.sessions
  assert.equal(entry.status, 'compacted')
  assert.ok(entry.outputBytes < entry.sourceBytes)
  assert.deepEqual(await readFile(entry.backup), original)
  const manifest = JSON.parse(await readFile(join(dirname(entry.backup), 'compaction.json'), 'utf8'))
  assert.equal(manifest.sourceSha256, hash(original))
  const current = await readFile(path)
  assert.equal(hash(current), manifest.outputSha256)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  let frames = 0
  for (let offset = current.indexOf(magic); offset >= 0; offset = current.indexOf(magic, offset + magic.length)) {
    assert.equal(current[offset + magic.length] & 4, 4, 'every frame has a checksum')
    frames++
  }
  assert.ok(frames >= 3, 'retained events are split across bounded frames')
  const plain = jsonl(original)
  for (const seq of removedSeqs) plain[seq + 1] = { type: 'plugin:kode/compacted-native-delta', seq, time: plain[seq + 1].time, ignorable: true, data: null }
  assert.deepEqual(jsonl(current), plain)
  const reader = new JsonlSessionPersistence(new Context(), { root })
  const read = await reader.open(id, 'read')
  try { assert.deepEqual((await read.read()).events, plain.slice(1)) }
  finally { await read.close() }
  const again = await run('--apply', '--offline', '--backup-dir', backups)
  assert.equal(again.backup, null)
  assert.equal(again.sessions[0].status, 'unchanged')
  assert.deepEqual(await readFile(path), current)
})

test('lsof skips preview and refuses apply while another process is reading a session', async t => {
  const { backups, path, run } = await fixture(t)
  const original = await readFile(path)
  const child = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "r"); console.log("open"); setInterval(() => {}, 1000)', path], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit') } })
  await once(child.stdout, 'data')
  assert.match((await run()).skipped, /Sessions are open/)
  await assert.rejects(run('--apply', '--offline', '--backup-dir', backups), /Sessions are open/)
  assert.deepEqual(await readdir(backups), [])
  assert.deepEqual(await readFile(path), original)
})

test('torn checksum input fails without rewriting the artifact or making a backup', async t => {
  const { backups, path, run } = await fixture(t)
  const torn = (await readFile(path)).subarray(0, -2)
  await writeFile(path, torn)
  await assert.rejects(run('--apply', '--offline', '--backup-dir', backups), error => {
    assert.equal(error.code, 1)
    const [entry] = JSON.parse(error.stdout).sessions
    assert.equal(entry.status, 'error')
    assert.match(entry.error, /unexpected end/i)
    return true
  })
  assert.deepEqual(await readFile(path), torn)
  assert.deepEqual(await readdir(backups), [])
})
