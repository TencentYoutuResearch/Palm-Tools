import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  SOURCE_SETS,
  bundleFreshness,
  enforceBundleFreshness,
  readTgzFile,
  sourceHash,
  stampContents,
} from './linux-bundle-source.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const kode = join(here, '..')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kode-bundle-source-'))
  const write = (path, content) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  write('Cargo.toml', '[workspace.package]\nedition = "2021"\nversion = "0.2.2-dev"\n\n[workspace.dependencies]\nanyhow = { version = "1" }\n[workspace.dependencies.serde]\nversion = "1"\n')
  write('Cargo.lock', `version = 4

[[package]]
name = "kode-cli"
version = "0.2.2-dev"

[[package]]
name = "anyhow"
version = "1.0.86"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "serde"
version = "1.0.203"
source = "registry+https://github.com/rust-lang/crates.io-index"
`)
  write('crates/kode-cli/src/main.rs', 'fn main() {\n    println!("one");\n}\n')
  write('crates/kode-core/src/lib.rs', 'pub fn answer() -> u8 {\n    42\n}\n')
  write('crates/kode-core/src/ignored.rs.bak', 'stale editor copy\n')
  write('crates/kode-core/target/debug/kode-core', 'build output')
  write('crates/kode-tui/src/main.rs', 'fn main() {}\n')
  write('deploy/build-remote-memory-bridge.sh', '#!/usr/bin/env bash\necho bundle\n')
  return root
}

/** An archive laid out as `build-remote-memory-bridge.sh` lays one out. */
function archive(stage, stamp) {
  mkdirSync(join(stage, 'bin'), { recursive: true })
  writeFileSync(join(stage, 'bin', 'kode'), '#!/bin/sh\necho kode\n')
  if (stamp !== null) writeFileSync(join(stage, 'BUILD-INFO'), stamp)
  const path = join(stage, '..', 'bundle.tar.gz')
  execFileSync('tar', ['-C', stage, '-czf', path, '.'])
  return path
}

const quiet = { log() {}, warn() {} }

test('the source hash follows the Linux binaries\' sources and nothing else', t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const baseline = sourceHash(root)
  assert.equal(sourceHash(root), baseline)

  // A source change is a different bundle.
  const main = join(root, 'crates/kode-cli/src/main.rs')
  writeFileSync(main, 'fn main() {\n    println!("two");\n}\n')
  assert.notEqual(sourceHash(root), baseline)

  // Line endings are not a source change: a Windows checkout must hash the
  // same tree the Linux build hashed.
  const lf = readFileSync(main, 'utf8')
  writeFileSync(main, lf.replaceAll('\n', '\r\n'))
  const crlf = sourceHash(root)
  writeFileSync(main, lf)
  assert.equal(sourceHash(root), crlf)

  // Nor is stamping a release version, which one packaging job does and the
  // bundle build does not.
  const manifest = readFileSync(join(root, 'Cargo.toml'), 'utf8')
  const lock = readFileSync(join(root, 'Cargo.lock'), 'utf8')
  writeFileSync(join(root, 'Cargo.toml'), manifest.replace('0.2.2-dev', '0.3.0'))
  writeFileSync(join(root, 'Cargo.lock'), lock.replace('version = "0.2.2-dev"', 'version = "0.3.0"'))
  assert.equal(sourceHash(root), crlf, 'the workspace version is not part of the identity')
  // A dependency that moved is.
  writeFileSync(join(root, 'Cargo.lock'), lock.replace('name = "anyhow"\nversion = "1.0.86"', 'name = "anyhow"\nversion = "1.0.90"'))
  assert.notEqual(sourceHash(root), crlf, 'a dependency version is part of the identity')
  writeFileSync(join(root, 'Cargo.lock'), lock)
  writeFileSync(join(root, 'Cargo.toml'), manifest)

  // A crate outside the Linux binaries' dependencies does not reach them.
  writeFileSync(join(root, 'crates/kode-tui/src/main.rs'), 'fn main() { println!("tui only"); }\n')
  assert.equal(sourceHash(root), crlf)
  // Editor copies and build output beside the sources are still read, since
  // nothing here can tell which files a crate compiles.
  writeFileSync(join(root, 'crates/kode-core/src/lib.rs'), 'pub fn answer() -> u8 {\n    43\n}\n')
  assert.notEqual(sourceHash(root), crlf)
})

test('a bundle is fresh only when it was built from the tree in front of it', async t => {
  const root = fixture()
  const stage = join(root, 'stage')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fresh = archive(stage, stampContents(root))
  assert.equal((await bundleFreshness(fresh, root)).reason, 'fresh')

  // Reading the stamp back is exact: the tar padding is not part of it.
  assert.deepEqual(JSON.parse((await readTgzFile(fresh, 'BUILD-INFO')).toString('utf8')).source_hash, sourceHash(root))
  assert.equal((await readTgzFile(fresh, 'bin/kode')).toString('utf8'), '#!/bin/sh\necho kode\n')

  const other = fixture()
  t.after(() => rmSync(other, { recursive: true, force: true }))
  writeFileSync(join(other, 'crates/kode-cli/src/main.rs'), 'fn main() {\n    println!("other");\n}\n')
  const stale = await bundleFreshness(fresh, other)
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.found, sourceHash(root))

  // A bundle from before sources were recorded cannot show that it matches.
  rmSync(stage, { recursive: true, force: true })
  assert.equal((await bundleFreshness(archive(stage, null), root)).reason, 'unstamped')
  for (const stamp of ['not json', '{"schema":2,"source_hash":"x"}', '{"schema":1,"source_hash":"abc"}']) {
    rmSync(stage, { recursive: true, force: true })
    assert.equal((await bundleFreshness(archive(stage, stamp), root)).reason, 'corrupt', stamp)
  }
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  writeFileSync(join(stage, '..', 'bundle.tar.gz'), 'not a gzip archive')
  assert.equal((await bundleFreshness(join(root, 'bundle.tar.gz'), root)).reason, 'corrupt')
  assert.equal((await bundleFreshness(join(root, 'absent.tar.gz'), root)).reason, 'missing')
})

test('packaging refuses a bundle that does not match, unless told to allow it', async t => {
  const root = fixture()
  const stage = join(root, 'stage')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const warnings = []
  const options = { root, log() {}, warn: message => warnings.push(message), env: {} }

  assert.equal((await enforceBundleFreshness(archive(stage, stampContents(root)), options)).allowed, true)
  assert.deepEqual(warnings, [])

  // Built from other sources: refused, naming both hashes.
  writeFileSync(join(root, 'crates/kode-core/src/lib.rs'), 'pub fn answer() -> u8 {\n    44\n}\n')
  const stale = archive(stage, stampContents(fixture()))
  await assert.rejects(enforceBundleFreshness(stale, options), error => {
    assert.match(error.message, /Refusing to package a Linux bundle that does not match these sources/)
    assert.match(error.message, /rebuild it with `bash deploy\/build-remote-memory-bridge\.sh --musl`/)
    assert.match(error.message, /KODE_ALLOW_STALE_LINUX_BUNDLE=1/)
    return true
  })
  // The explicit override lets it through and says so.
  assert.equal((await enforceBundleFreshness(stale, { ...options, env: { KODE_ALLOW_STALE_LINUX_BUNDLE: '1' } })).allowed, true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /KODE_ALLOW_STALE_LINUX_BUNDLE=1/)
  // A bundle that never recorded its sources is refused as firmly.
  rmSync(stage, { recursive: true, force: true })
  await assert.rejects(
    enforceBundleFreshness(archive(stage, null), options),
    /was built before bundles recorded their sources/,
  )
})

test('a missing bundle is left to the caller to require', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const absent = join(root, 'absent.tar.gz')
  const notes = []
  // Packaging without a bundle is a supported, deploy-less app.
  const verdict = await enforceBundleFreshness(absent, { root, log: note => notes.push(note), warn() {} })
  assert.equal(verdict.allowed, true)
  assert.match(notes[0], /cannot deploy a sync server or remote bridge/)
  // A build that must embed one cannot do without it, override or not.
  for (const env of [{}, { KODE_ALLOW_STALE_LINUX_BUNDLE: '1' }]) {
    await assert.rejects(
      enforceBundleFreshness(absent, { root, allowMissing: false, env, log() {}, warn() {} }),
      /is absent/,
    )
  }
})

test('the hashed crates are exactly the Linux binaries\' workspace dependencies', async t => {
  let metadata
  try {
    metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--offline'], {
      cwd: kode,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }))
  } catch (error) {
    t.skip(`cargo metadata is unavailable here: ${String(error.message).split('\n').slice(0, 3).join(' | ')} status=${error.status} ${error.stderr ? String(error.stderr).slice(0, 200) : ''}`)
    return
  }
  const packages = new Map(metadata.packages.map(pkg => [pkg.name, pkg.id]))
  const dependencies = new Map(metadata.resolve.nodes.map(node => [node.id, node.dependencies]))
  const members = new Set(metadata.workspace_members)
  const closure = start => {
    const seen = new Set()
    const visit = id => {
      if (seen.has(id)) return
      seen.add(id)
      for (const dependency of dependencies.get(id) ?? []) visit(dependency)
    }
    start.forEach(visit)
    return seen
  }
  const binaries = closure(['kode-cli', 'kode-memory'].map(name => packages.get(name)).filter(id => members.has(id)))
  const expected = [...binaries].filter(id => members.has(id)).map(id => metadata.packages.find(pkg => pkg.id === id).name)
  const hashed = SOURCE_SETS.filter(set => set.startsWith('crates/')).map(set => set.slice('crates/'.length))
  assert.deepEqual(hashed.sort(), expected.sort())
  // The lockfile is part of the identity, so a dependency that moved is seen.
  assert.ok(SOURCE_SETS.includes('Cargo.lock'))
})
