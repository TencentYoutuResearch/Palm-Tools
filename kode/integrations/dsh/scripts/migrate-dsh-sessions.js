/** Offline, append-only migration from the former Kode private DSH home. */
import { constants } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { constants as zstd, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { assertHistoryReaderSupport } from '../src/native-history.js'

const artifact = 'session.v4.jsonl.zstd'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const overlap = (a, b) => [relative(a, b), relative(b, a)].some(path => path === '' || (!isAbsolute(path) && !path.startsWith('..' + sep) && path !== '..'))
const fail = message => { throw new Error(message) }

async function openSessions(home) {
  const root = join(await realpath(home), 'sessions')
  if (!(await lstat(root)).isDirectory()) fail('Expected a real sessions directory: ' + root)
  return root
}

async function scan(root, strict) {
  const result = new Map()
  for (const bucket of await readdir(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) fail('Unexpected entry in session root: ' + bucket.name)
    for (const row of await readdir(join(root, bucket.name), { withFileTypes: true })) {
      if (!row.isDirectory() || (strict && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.name))) fail('Unsupported session layout: ' + row.name)
      if (result.has(row.name)) fail('Multiple directories for session ' + row.name)
      const folder = join(root, bucket.name, row.name)
      const files = await readdir(folder, { withFileTypes: true })
      if (files.some(file => !file.isFile() || (strict && ![artifact, 'session.lock'].includes(file.name)) || (file.name.endsWith('.jsonl') && file.name !== artifact))) {
        fail('Unsupported or linked session data in ' + folder)
      }
      const path = files.some(file => file.name === artifact) ? join(folder, artifact) : null
      result.set(row.name, { path, bucket: bucket.name })
    }
  }
  return result
}

function ensureOffline(roots) {
  for (const root of roots) {
    try {
      const output = execFileSync('lsof', ['-Fn', '+D', root], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20000 })
      if (output.trim()) fail('Sessions are still open under ' + root + '; stop both Hosts and their writers')
    } catch (error) {
      // lsof exits 1 with no diagnostics when no process has an open file.
      if (error.status !== 1 || error.stdout?.trim() || error.stderr?.trim()) throw error
    }
  }
}

async function loadReader(modules) {
  const load = name => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')))
  const { Context } = await load('cordis')
  const { JsonlSessionPersistence } = await load('dsh-session-persistence-jsonl')
  return root => new JsonlSessionPersistence(new Context(), { root })
}

function decode(bytes, id) {
  const plain = zstdDecompressSync(bytes)
  const newline = plain.indexOf(10)
  if (newline < 0) fail('Missing session header: ' + id)
  const header = JSON.parse(plain.subarray(0, newline).toString())
  if (header.type !== 'session' || header.version !== 4 || header.id !== id) fail('Unexpected session header: ' + id)
  return { header, plain, tail: plain.subarray(newline + 1) }
}

function rekey(record, id) {
  // The released reader checks the id inside the header and the directory name.
  // Keep the original JSONL event bytes, including any opaque plugin records.
  const options = { params: { [zstd.ZSTD_c_checksumFlag]: 1 } }
  const header = zstdCompressSync(Buffer.from(JSON.stringify({ ...record.header, id }) + '\n'), options)
  return record.tail.length ? Buffer.concat([header, zstdCompressSync(record.tail, options)]) : header
}

async function readWith(reader, id, path) {
  const handle = await reader.open(id, 'read')
  try {
    const data = await handle.read()
    if (reader.locate(handle.header).path !== path || handle.header.id !== id) fail('Session storage path does not match its header: ' + id)
    return data
  } finally { await handle.close() }
}

async function projectionDirectory(root, create) {
  let dir = dirname(root)
  for (const part of ['storages', 'session_projcache', 'sessions']) {
    dir = join(dir, part)
    const stat = await lstat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat && !stat.isDirectory()) fail('Unexpected or linked projection directory: ' + dir)
    if (!stat) {
      if (!create) return
      await mkdir(dir, { mode: 0o700 })
    }
  }
  return dir
}

async function copyMissingProjections(from, to, entries) {
  const source = await projectionDirectory(from, false)
  if (!source) return
  let destination
  for (const entry of entries) {
    // A rekeyed history cannot reuse the original checkpoint's identity.
    if (entry.id !== entry.targetId) continue
    const name = entry.id + '.json'
    const path = join(source, name)
    const stat = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat?.isFile()) continue
    destination ??= await projectionDirectory(to, true)
    try {
      await copyFile(path, join(destination, name), constants.COPYFILE_EXCL)
      entry.projectionCopied = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

export async function migrateDshSessions({ source, target, runtimeModules, apply = false, offline = false, backupDir }) {
  if (apply && (!offline || !backupDir)) fail('--apply requires --offline and --backup-dir')
  assertHistoryReaderSupport()
  const [from, to, modules] = await Promise.all([openSessions(source), openSessions(target), realpath(runtimeModules)])
  if (overlap(from, to)) fail('Source and target session roots must be separate')
  const backupParent = apply ? await realpath(backupDir) : null
  if (backupParent && [dirname(from), dirname(to)].some(root => {
    const path = relative(root, backupParent)
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
  })) fail('Backups must be outside both DSH homes')
  if (apply) ensureOffline([from, to])
  const [reader, sourceRows, targetRows] = await Promise.all([loadReader(modules), scan(from, true), scan(to, false)])
  const sourceReader = reader(from)
  const staging = await mkdtemp(join(tmpdir(), 'kode-dsh-migration-'))
  const report = { source: from, target: to, apply, backup: null, empty: [], sessions: [] }
  try {
    const stageReader = reader(staging)
    const rekeyed = new Set()
    const parents = new Set()
    for (const [id, row] of sourceRows) {
      if (!row.path) { report.empty.push(id); continue }
      const input = await readFile(row.path)
      const record = decode(input, id)
      const { events } = await readWith(sourceReader, id, row.path)
      if (record.header.parentSession) parents.add(record.header.parentSession)
      const entry = { id, targetId: id, bucket: row.bucket, action: 'copy', events: events.length,
        conversation: events.some(event => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'turn/start'),
        sourceSha256: hash(input) }
      const existing = targetRows.get(id)
      let output = input
      if (existing) {
        const bytes = existing.path ? await readFile(existing.path) : null
        if (bytes && decode(bytes, id).plain.equals(record.plain)) entry.action = 'already-present'
        else {
          rekeyed.add(id)
          entry.targetId = 'session-kode-migrated-' + hash(record.plain).slice(0, 32)
          output = rekey(record, entry.targetId)
          entry.action = 'copy-conflict'
          const saved = targetRows.get(entry.targetId)
          if (saved) {
            if (!saved.path || !decode(await readFile(saved.path), entry.targetId).plain.equals(decode(output, entry.targetId).plain)) {
              fail('Migrated identity already holds a different history: ' + entry.targetId)
            }
            entry.action = 'already-present-conflict'
          }
          if (sourceRows.has(entry.targetId)) fail('Migrated identity is already a source session: ' + entry.targetId)
        }
      }
      entry.sha256 = hash(output)
      if (entry.action.startsWith('copy')) {
        const staged = join(staging, entry.bucket, entry.targetId, artifact)
        await mkdir(dirname(staged), { recursive: true, mode: 0o700 })
        await writeFile(staged, output, { flag: 'wx', mode: 0o600 })
        const verified = await readWith(stageReader, entry.targetId, staged)
        if (verified.events.length !== entry.events || !decode(output, entry.targetId).tail.equals(record.tail)) fail('Migration changed events: ' + id)
      }
      report.sessions.push(entry)
    }
    // Never silently point a copied subagent/fork at the other conflicting history.
    for (const id of parents) if (rekeyed.has(id)) fail('A conflicting parent needs manual relationship migration: ' + id)
    if (apply && report.sessions.some(entry => entry.action.startsWith('copy'))) {
      report.backup = await mkdtemp(join(backupParent, 'kode-dsh-pre-migrate-'))
      await cp(from, join(report.backup, 'source-sessions'), { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true })
      await cp(to, join(report.backup, 'target-sessions'), { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true })
      const manifest = join(report.backup, 'migration.json')
      await writeFile(manifest, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      console.error('Pre-migration backup and plan: ' + report.backup)
      ensureOffline([from, to])
      const destination = reader(to)
      for (const entry of report.sessions) {
        if (!entry.action.startsWith('copy')) continue
        if (hash(await readFile(sourceRows.get(entry.id).path)) !== entry.sourceSha256) fail('Source changed during migration: ' + entry.id)
        const folder = join(to, entry.bucket, entry.targetId)
        const staged = join(staging, entry.bucket, entry.targetId, artifact)
        // Stage on the destination filesystem; hard-linking publishes the full
        // file atomically and refuses to clobber an existing artifact.
        await mkdir(dirname(folder), { recursive: true, mode: 0o700 })
        const temp = await mkdtemp(join(dirname(folder), '.kode-migrate-'))
        try {
          const prepared = join(temp, artifact)
          await cp(staged, prepared, { mode: constants.COPYFILE_EXCL, force: false, errorOnExist: true })
          const fd = await open(prepared, 'r+')
          try { await fd.sync() } finally { await fd.close() }
          await mkdir(folder, { mode: 0o700 })
          try { await link(prepared, join(folder, artifact)) }
          catch (error) { await rmdir(folder).catch(() => {}); throw error }
        } finally { await rm(temp, { recursive: true, force: true }) }
        await readWith(destination, entry.targetId, join(folder, artifact))
      }
    }
    // Also repair identical histories migrated by earlier script versions.
    if (apply) await copyMissingProjections(from, to, report.sessions)
    return report
  } finally { await rm(staging, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const usage = 'Usage: node scripts/migrate-dsh-sessions.js --source PRIVATE_HOME --target SHARED_HOME --runtime-modules DSH_NODE_MODULES [--apply --offline --backup-dir DIRECTORY]'
  try {
    const { values } = parseArgs({ options: {
      source: { type: 'string' }, target: { type: 'string' }, 'runtime-modules': { type: 'string' },
      apply: { type: 'boolean' }, offline: { type: 'boolean' }, 'backup-dir': { type: 'string' }, help: { type: 'boolean' },
    } })
    if (values.help) console.log(usage)
    else {
      if (!values.source || !values.target || !values['runtime-modules']) fail(usage)
      console.log(JSON.stringify(await migrateDshSessions({
        source: values.source, target: values.target, runtimeModules: values['runtime-modules'],
        apply: values.apply, offline: values.offline, backupDir: values['backup-dir'],
      }), null, 2))
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
