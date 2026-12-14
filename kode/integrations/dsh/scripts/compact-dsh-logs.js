/** Offline compaction for redundant native streaming notifications in DSH v4 logs. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { constants as zstd, createZstdDecompress, zstdCompress } from 'node:zlib'
import { assertHistoryReaderSupport } from '../src/native-history.js'
import { isNativeStreamingDelta } from '../src/native-streaming-delta.js'

const artifact = 'session.v4.jsonl.zstd'
const compactedDelta = 'plugin:kode/compacted-native-delta'
const checksummed = { params: { [zstd.ZSTD_c_checksumFlag]: 1 } }
const maxLineBytes = 64 * 1024 * 1024
const targetFrameBytes = 1024 * 1024
const compressFrame = promisify(zstdCompress)
const exec = promisify(execFile)
const utf8 = new TextDecoder('utf-8', { fatal: true })
const inputStream = path => createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })

async function offlineDirectory(path, excludeSelf = false) {
  const args = [...(excludeSelf ? ['-a', '-p', `^${process.pid}`] : []), '-Fn', '+D', path]
  try {
    const { stdout, stderr } = await exec('lsof', args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
    if (stderr.trim()) throw new Error(`lsof could not verify ${path}: ${stderr.trim()}`)
    return !stdout.trim()
  } catch (error) {
    // On macOS lsof can return 1 even when it reports matching files.
    if (error.code === 1 && !error.stderr?.trim()) return !error.stdout?.trim()
    throw error
  }
}

async function loadRuntime(modules) {
  const require = createRequire(import.meta.url)
  const manifest = modules ? join(await realpath(modules), '@deepseek-ai/dsh-session-persistence-jsonl/package.json')
    : require.resolve('@deepseek-ai/dsh-session-persistence-jsonl/package.json')
  const fromRuntime = createRequire(await realpath(manifest))
  const load = name => import(pathToFileURL(fromRuntime.resolve(name)))
  const [{ Context }, { JsonlSessionPersistence }, { tryLockExclusive }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-persistence-jsonl'), load('@deepseek-ai/node-addon-system/flock'),
  ])
  return { reader: root => new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' }), tryLockExclusive }
}

async function* jsonlLines(source) {
  let fragments = [], size = 0
  for await (const chunk of source) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline + 1
      size += end - start
      if (size > maxLineBytes) throw new Error('JSONL record exceeds the 64 MiB compaction limit')
      const part = chunk.subarray(start, end)
      if (newline === -1) fragments.push(part)
      else {
        yield fragments.length ? Buffer.concat([...fragments, part], size) : part
        fragments = []
        size = 0
      }
      start = end
    }
  }
  if (size) throw new Error('Incomplete final JSONL record')
}

async function rewrite(path, output) {
  const before = createHash('sha256')
  const report = { header: null, events: 0, removed: 0, inheritedEventCount: 0 }
  const hashSource = new Transform({ transform(chunk, _, callback) { before.update(chunk); callback(null, chunk) } })
  const rewriteLines = async function* (source) {
    let frame = [], frameBytes = 0
    for await (const line of jsonlLines(source)) {
      const row = JSON.parse(utf8.decode(line))
      if (!report.header) {
        if (row?.type !== 'session' || row.version !== 4 || typeof row.id !== 'string' || !row.id) throw new Error('Expected a v4 session header')
        report.header = row
        // The released reader's metadata fast path requires a header-only frame.
        if (output) yield await compressFrame(line, checksummed)
        continue
      }
      if (row?.seq !== report.events || typeof row.type !== 'string') throw new Error(`Invalid v4 event at seq ${report.events}`)
      if (row.type === 'session/end-seed' && row.data?.inherited === true) report.inheritedEventCount = row.seq
      report.events++
      let record = line
      if (row.type === 'plugin:kode/native-event' && row.ignorable === true && isNativeStreamingDelta(row.data?.event?.method)) {
        if (row.surfaceOp !== undefined || row.sourceEventSeqs !== undefined || !Number.isSafeInteger(row.time)) {
          throw new Error(`Unexpected streaming delta envelope at seq ${row.seq}`)
        }
        report.removed++
        // DSH requires dense seqs. Keep every existing reference, fork cut,
        // and Kode publication key valid while removing the delta payload.
        if (output) record = Buffer.from(JSON.stringify({ type: compactedDelta, seq: row.seq, time: row.time, ignorable: true, data: null }) + '\n')
      }
      if (!output) continue
      // DSH reads complete frames. Bound their raw size without splitting records.
      if (frameBytes && frameBytes + record.length > targetFrameBytes) {
        yield await compressFrame(Buffer.concat(frame, frameBytes), checksummed)
        frame = []; frameBytes = 0
      }
      frame.push(record)
      frameBytes += record.length
    }
    if (!report.header) throw new Error('Empty session artifact')
    if (frameBytes) yield await compressFrame(Buffer.concat(frame, frameBytes), checksummed)
  }
  const sink = output ? createWriteStream(output, { flags: 'wx', mode: 0o600 })
    : new Writable({ write(_chunk, _encoding, callback) { callback() } })
  await pipeline(inputStream(path), hashSource, createZstdDecompress(), rewriteLines, sink)
  return { ...report, sha256: before.digest('hex') }
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of inputStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function syncPath(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

const fileStat = path => lstat(path, { bigint: true })
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino
const unchanged = (a, b) => sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

async function verify(reader, path, { header, events, inheritedEventCount }) {
  const snapshot = await reader.stat(header.id)
  if (snapshot?.header.version !== 4 || snapshot.location?.path !== path) throw new Error('Reader rejected the v4 header or session path')
  const handle = await reader.open(header.id, 'read')
  try {
    const loaded = await handle.read()
    if (loaded.events.length !== events || handle.inheritedEventCount !== inheritedEventCount) {
      throw new Error('Reader returned a different event count or inherited cut')
    }
  } finally { await handle.close() }
}

async function replace(path, before, output, entry, backupParent, tryLockExclusive) {
  const directory = dirname(path), lease = join(directory, 'session.lock')
  const lock = await open(lease, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    const held = await lock.stat({ bigint: true })
    if (!held.isFile()) throw new Error('Invalid session.lock')
    await tryLockExclusive(lock.fd)
    const verifySource = async () => {
      if (!sameInode(held, await fileStat(lease)) || !unchanged(before, await fileStat(path))) throw new Error('Session changed during compaction')
    }
    await verifySource()
    if (!await offlineDirectory(directory, true)) throw new Error('Session directory is open; stop DSH and Kode before using --offline')
    const backup = entry.backup
    await mkdir(dirname(backup), { recursive: true, mode: 0o700 })
    await copyFile(path, backup, constants.COPYFILE_EXCL)
    if (await sha256(backup) !== entry.sourceSha256) throw new Error('Backup does not match the source bytes')
    const manifest = join(dirname(backup), 'compaction.json')
    await writeFile(manifest, JSON.stringify({ ...entry, status: 'prepared' }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await syncPath(backup)
    await syncPath(manifest)
    for (let folder = dirname(backup); folder !== backupParent; folder = dirname(folder)) await syncPath(folder)
    await syncPath(backupParent)
    await chmod(output, Number(before.mode & 0o777n))
    await syncPath(output)
    if (!await offlineDirectory(directory, true)) throw new Error('Session reopened during compaction')
    await verifySource()
    await rename(output, path)
    await syncPath(directory)
  } finally { await lock.close() }
}

async function* sources(root) {
  for (const project of (await readdir(root, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
    if (!project.isDirectory()) continue
    const directory = join(root, project.name)
    for (const session of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      if (!session.isDirectory()) continue
      const path = join(directory, session.name, artifact)
      const info = await fileStat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (info?.isFile()) yield path
    }
  }
}

export async function compactDshLogs({ home, apply = false, offline = false, backupDir, runtimeModules }) {
  if (apply && (!offline || !backupDir)) throw new Error('--apply requires --offline and --backup-dir')
  assertHistoryReaderSupport()
  const root = join(await realpath(home), 'sessions')
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a real sessions directory')
  const backupParent = apply ? await realpath(backupDir) : null
  if (apply) {
    if (!(await lstat(backupParent)).isDirectory()) throw new Error('--backup-dir must be a directory')
    const rel = relative(root, backupParent)
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('--backup-dir must be outside the sessions directory')
  }
  const report = { root, apply, backup: null, sessions: [] }
  if (!await offlineDirectory(root)) {
    const message = 'Sessions are open; stop DSH and Kode, then run the preview or use --apply --offline with a backup directory'
    if (apply) throw new Error(message)
    return { ...report, skipped: message }
  }
  const runtime = apply ? await loadRuntime(runtimeModules) : null
  for await (const path of sources(root)) {
    const file = relative(root, path)
    let staging, entry = { file }
    try {
      const before = await fileStat(path)
      if (!before.isFile()) throw new Error('Session artifact is no longer a regular file')
      const scanned = await rewrite(path)
      if (!unchanged(before, await fileStat(path))) throw new Error('Session changed during scan')
      entry = { file, id: scanned.header.id, events: scanned.events, removed: scanned.removed,
        sourceBytes: Number(before.size), sourceSha256: scanned.sha256, status: scanned.removed ? 'would-compact' : 'unchanged' }
      if (apply && scanned.removed) {
        staging = await mkdtemp(join(dirname(path), '.kode-compact-'))
        const output = join(staging, file)
        await mkdir(dirname(output), { recursive: true, mode: 0o700 })
        if ((await rewrite(path, output)).sha256 !== scanned.sha256) throw new Error('Session changed during staging')
        entry.outputBytes = Number((await fileStat(output)).size)
        if (entry.outputBytes < entry.sourceBytes) {
          await verify(runtime.reader(staging), output, scanned)
          entry.outputSha256 = await sha256(output)
          report.backup ??= await mkdtemp(join(backupParent, 'dsh-logs-'))
          entry.backup = join(report.backup, file)
          await replace(path, before, output, entry, backupParent, runtime.tryLockExclusive)
          entry.status = 'compacted'
        } else entry.status = 'no-space-saved'
      }
    } catch (error) {
      entry.status = 'error'
      entry.error = error.message
    } finally { if (staging) await rm(staging, { force: true, recursive: true }) }
    report.sessions.push(entry)
  }
  return report
}

if (import.meta.main) {
  const usage = 'Usage: node scripts/compact-dsh-logs.js --home DSH_HOME [--runtime-modules DSH_NODE_MODULES] [--apply --offline --backup-dir DIRECTORY]'
  try {
    const { values } = parseArgs({ options: {
      home: { type: 'string' }, 'runtime-modules': { type: 'string' }, 'backup-dir': { type: 'string' },
      apply: { type: 'boolean' }, offline: { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.help) console.log(usage)
    else {
      if (!values.home) throw new Error(usage)
      const report = await compactDshLogs({ home: values.home, runtimeModules: values['runtime-modules'], backupDir: values['backup-dir'], apply: values.apply, offline: values.offline })
      console.log(JSON.stringify(report, null, 2))
      if (report.sessions.some(row => row.status === 'error')) process.exitCode = 1
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
