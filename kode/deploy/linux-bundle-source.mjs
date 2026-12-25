/** Source identity of the embedded Linux bundle.
 *
 * The desktop app ships `kode-remote-memory-bridge-linux-musl.tar.gz`, built
 * apart from the app in a Docker container. Nothing tied that archive to the
 * sources packaged beside it, so an app built from a new commit could carry a
 * bundle from an old one, and the desktop would then deploy an outdated sync
 * server or remote bridge. Comparing modification times cannot tell them
 * apart: the archive is copied, cached, downloaded and checked out afresh.
 *
 * The bundle therefore records a hash of every source that feeds it, and
 * packaging recomputes that hash from the tree in front of it. The hash covers
 * what the two Linux binaries compile (the workspace crates they depend on,
 * the vendored fork they patch in, the workspace manifest and lockfile) and
 * the bundle's own build files. It leaves out what a release changes on only
 * one side: stamping the release version rewrites the workspace version and
 * the lockfile entries of workspace members, so those numbers are dropped
 * before hashing. Line endings are normalised as well, so a checkout on
 * Windows hashes the same as one on Linux.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'
import { blocks, octal, paxPath, text } from './vendor-macho.mjs'

/** Where the bundle records which sources it was built from. */
export const STAMP_FILE = 'BUILD-INFO'

/** The archive the app embeds, relative to `deploy/resources`. */
export const BUNDLE_NAME = 'kode-remote-memory-bridge-linux-musl.tar.gz'

/** Workspace directories and files that decide what the Linux binaries are. */
export const SOURCE_SETS = Object.freeze([
  // Workspace crates compiled into `bin/kode` or `bin/kode-memory`.
  'crates/kode-bridge',
  'crates/kode-cli',
  'crates/kode-core',
  'crates/kode-memory',
  'crates/kode-protocol',
  'crates/kode-relay',
  'crates/kode-relay-protocol',
  'crates/kode-sync-server',
  // The patched vt100 fork the workspace builds against.
  'vendor',
  'Cargo.toml',
  'Cargo.lock',
  // The bundle's own build files.
  'deploy/build-remote-memory-bridge.sh',
  'deploy/remote-memory-bridge-builder-musl.Dockerfile',
])

const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', 'target'])

function walk(root, directory) {
  const out = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) out.push(...walk(root, path))
    } else if (entry.isFile()) {
      out.push(relative(root, path).split(sep).join('/'))
    }
  }
  return out
}

function isText(buffer) {
  return Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer)
}

/** Strips the release version from the workspace manifest and from the
 * lockfile entries of workspace members; a release stamps those on its own. */
function withoutReleaseVersion(path, lines) {
  if (path === 'Cargo.toml') {
    let section = ''
    return lines.filter(line => {
      if (/^\[.*\]\s*$/.test(line)) section = line.trim()
      return !(section === '[workspace.package]' && /^\s*version\s*=\s*"[^"]*"\s*$/.test(line))
    })
  }
  if (path === 'Cargo.lock') {
    // Workspace members are the packages without a `source`; their `version`
    // line comes before it would, so each package is judged as a whole.
    const blocks = lines.join('\n').split('[[package]]')
    return blocks.map((block, index) => {
      if (index === 0 || /^source\s*=/m.test(block)) return block
      return block.replace(/^\s*version\s*=\s*"[^"]*"\n?/m, '')
    }).join('[[package]]').split('\n')
  }
  return lines
}

function contentHash(path, buffer) {
  const hash = createHash('sha256')
  hash.update(path)
  hash.update('\0')
  if (isText(buffer)) {
    const lines = buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n')
    hash.update(withoutReleaseVersion(path, lines).join('\n'))
  } else {
    hash.update(buffer)
  }
  return hash.digest()
}

/** The hash of the bundle's sources under the kode root `root`. */
export function sourceHash(root) {
  const files = new Set()
  for (const set of SOURCE_SETS) {
    const path = resolve(root, set)
    if (!statSync(path, { throwIfNoEntry: false })) continue
    if (statSync(path).isDirectory()) {
      for (const file of walk(root, path)) files.add(file)
    } else {
      files.add(set)
    }
  }
  const ordered = [...files].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
  // Named, so the hash of a tree with no sources is not the well-known
  // hash of an empty input.
  const hash = createHash('sha256').update('kode-linux-bundle-sources-v1\n')
  for (const file of ordered) {
    hash.update(contentHash(file, readFileSync(resolve(root, file))))
  }
  return hash.digest('hex')
}

/** What `build-remote-memory-bridge.sh` writes into the archive. */
export function stampContents(root, { target = 'x86_64-unknown-linux-musl', kodeVersion = '', builtAt = new Date().toISOString() } = {}) {
  return JSON.stringify({ schema: 1, source_hash: sourceHash(root), target, kode_version: kodeVersion, built_at: builtAt }) + '\n'
}

const normalise = path => path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\//, '')

/** Reads one regular file out of a gzip tar archive; null when it is absent. */
export async function readTgzFile(archive, wanted) {
  const source = createReadStream(archive)
  const readable = source.pipe(createGunzip())
  source.on('error', error => readable.destroy(error))
  const target = normalise(wanted)
  const chunks = []
  let pax = null, longName = null, remaining = 0, entry = null
  for await (const block of blocks(readable)) {
    if (remaining > 0) {
      const take = Math.min(block.length, remaining)
      if (entry?.wanted) {
        // The file's bytes, without the padding to the tar block.
        const take = Math.min(block.length, remaining, entry.size - chunks.reduce((sum, chunk) => sum + chunk.length, 0))
        if (take > 0) chunks.push(Buffer.from(block.subarray(0, take)))
      }
      else if (entry?.metadata) {
        entry.chunks.push(Buffer.from(block.subarray(0, take)))
        if (remaining === take) {
          const data = Buffer.concat(entry.chunks).toString('utf8')
          if (entry.kind === 'pax') pax = paxPath(data)
          else longName = data.split('\0', 1)[0]
          entry = null
        }
      }
      remaining -= take
      continue
    }
    if (block.every(byte => byte === 0)) break
    const flag = String.fromCharCode(block[156])
    const size = octal(block.subarray(124, 136))
    remaining = Math.ceil(size / 512) * 512
    if (flag === 'x' || flag === 'g' || flag === 'L') {
      entry = { metadata: true, kind: flag === 'L' ? 'long' : 'pax', chunks: [] }
      continue
    }
    const path = pax ?? longName ?? [text(block.subarray(345, 500)), text(block.subarray(0, 100))].filter(Boolean).join('/')
    pax = null
    longName = null
    const regular = flag === '0' || flag === '\0' || flag === '7'
    entry = regular && normalise(path) === target ? { wanted: true, size } : null
  }
  return chunks.length ? Buffer.concat(chunks) : null
}

/** The stamp inside a bundle archive, or null when it carries none. */
export async function bundleStamp(archive) {
  const raw = await readTgzFile(archive, STAMP_FILE)
  if (!raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error(`${STAMP_FILE} in ${archive} is not JSON`)
  }
  if (parsed?.schema !== 1 || !/^[0-9a-f]{64}$/.test(parsed.source_hash ?? '')) {
    throw new Error(`${STAMP_FILE} in ${archive} does not name a source hash`)
  }
  return { sourceHash: parsed.source_hash, target: parsed.target ?? null, kodeVersion: parsed.kode_version ?? null, builtAt: parsed.built_at ?? null }
}

/**
 * Whether the archive was built from the sources under `root`.
 * `ok` is false for a bundle that is missing, carries no stamp, was built
 * from other sources, or cannot be read.
 */
export async function bundleFreshness(archive, root) {
  const expected = sourceHash(root)
  if (!statSync(archive, { throwIfNoEntry: false })) {
    return { ok: false, reason: 'missing', expected }
  }
  let stamp
  try {
    stamp = await bundleStamp(archive)
  } catch (error) {
    return { ok: false, reason: 'corrupt', expected, detail: error.message }
  }
  if (!stamp) return { ok: false, reason: 'unstamped', expected }
  if (stamp.sourceHash !== expected) {
    return { ok: false, reason: 'stale', expected, found: stamp.sourceHash, builtAt: stamp.builtAt }
  }
  return { ok: true, reason: 'fresh', expected, stamp }
}

const REBUILD = 'rebuild it with `bash deploy/build-remote-memory-bridge.sh --musl`'

/** Says why a bundle is not fresh, and what to do about it. */
export function describeVerdict(verdict, archive) {
  switch (verdict.reason) {
    case 'missing':
      return `${archive} is absent`
    case 'unstamped':
      return `${archive} was built before bundles recorded their sources, so nothing shows it matches this tree`
    case 'stale':
      return `${archive} was built from other sources (built ${verdict.builtAt ?? 'unknown'}): bundle ${verdict.found.slice(0, 12)}, tree ${verdict.expected.slice(0, 12)}`
    default:
      return `${archive} cannot be read: ${verdict.detail}`
  }
}

/**
 * The rule a bundle has to pass before it is shipped. A bundle that does not
 * match the sources is refused; `KODE_ALLOW_STALE_LINUX_BUNDLE=1` lets it
 * through with a warning, for a build whose changes cannot reach the Linux
 * binaries. A missing bundle is allowed unless `allowMissing` is false: such
 * an app cannot deploy, and says so when asked to.
 */
export async function enforceBundleFreshness(archive, { root, allowMissing = true, env = process.env, log = console.log, warn = console.warn } = {}) {
  const verdict = await bundleFreshness(archive, root)
  if (verdict.ok) {
    log(`Linux bundle matches these sources: ${verdict.expected.slice(0, 12)}`)
    return { ...verdict, allowed: true }
  }
  if (verdict.reason === 'missing' && allowMissing) {
    log(`Linux bundle absent; this app cannot deploy a sync server or remote bridge: ${archive}`)
    return { ...verdict, allowed: true }
  }
  const found = describeVerdict(verdict, archive)
  if (env.KODE_ALLOW_STALE_LINUX_BUNDLE === '1' && verdict.reason !== 'missing') {
    warn(`WARNING: KODE_ALLOW_STALE_LINUX_BUNDLE=1 — packaging a Linux bundle that may not match these sources. ${found}; ${REBUILD}`)
    return { ...verdict, allowed: true }
  }
  throw new Error(`Refusing to package a Linux bundle that does not match these sources. ${found}. ${verdict.reason === 'missing' ? REBUILD : `${REBUILD}, or set KODE_ALLOW_STALE_LINUX_BUNDLE=1 when the change cannot affect the Linux bundle`}`)
}

const root = fileURLToPath(new URL('../', import.meta.url))

// Node resolves the module's own path through symlinks and the script
// argument as typed; compare the two real paths, or a checkout under a linked
// directory would never run the command.
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  const [command, argument] = process.argv.slice(2)
  try {
    if (command === 'hash') {
      console.log(sourceHash(root))
    } else if (command === 'stamp') {
      process.stdout.write(stampContents(root, { kodeVersion: process.env.KODE_VERSION ?? '' }))
    } else if (command === 'check') {
      if (!argument) throw new Error('Usage: node deploy/linux-bundle-source.mjs hash | stamp | check <archive>')
      process.exitCode = (await enforceBundleFreshness(resolve(argument), { root, allowMissing: false })).allowed ? 0 : 1
    } else {
      throw new Error('Usage: node deploy/linux-bundle-source.mjs hash | stamp | check <archive>')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
