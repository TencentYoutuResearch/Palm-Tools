/** The vendored plugin must never ship a Mach-O that notarization cannot sign. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMachOInTgz, machoKind } from '../../../deploy/vendor-macho.mjs'

const script = fileURLToPath(new URL('../../../deploy/vendor-macho.mjs', import.meta.url))
const longName = 'package/node_modules/@kode/dsh-browser/assets/' + 'deep/'.repeat(20) + 'screen-layout'

test('recognizes thin and universal Mach-O headers', () => {
  for (const hex of ['cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca', 'feedface', 'cefaedfe', 'feedfacf', 'cffaedfe']) {
    assert.ok(machoKind(Buffer.from(hex, 'hex')), hex)
  }
  for (const bytes of [Buffer.from('7f454c46', 'hex'), Buffer.from('504b0304', 'hex'), Buffer.from('#!/bin/sh\n'), Buffer.alloc(3)]) {
    assert.equal(machoKind(bytes), undefined)
  }
})

test('finds Mach-O files in gzip tar archives, including PAX long names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-vendor-macho-'))
  try {
    await mkdir(join(root, 'assets/desktop'), { recursive: true })
    await mkdir(join(root, longName, '..'), { recursive: true })
    await writeFile(join(root, 'plain.txt'), 'console.log("upstream")\n')
    await writeFile(join(root, 'assets/desktop/screen-layout'), Buffer.concat([Buffer.from('cafebabe', 'hex'), Buffer.alloc(600)]))
    await writeFile(join(root, 'assets/desktop/screen-layout.m'), 'int main(void) { return 0; }\n')
    await writeFile(join(root, longName), Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.alloc(1024)]))
    const entries = ['plain.txt', 'assets', longName]
    const pack = (name, files) => {
      const archive = join(root, name)
      execFileSync('tar', ['-czf', archive, '-C', root, ...files], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
      return archive
    }
    const clean = pack('clean.tgz', ['plain.txt', 'assets/desktop/screen-layout.m'])
    const dirty = pack('dirty.tgz', entries)
    assert.deepEqual(await findMachOInTgz(clean), [])
    const found = await findMachOInTgz(dirty)
    assert.deepEqual(found.map(entry => entry.path).sort(), ['assets/desktop/screen-layout', longName].sort())
    assert.ok(found.every(entry => entry.kind))
    assert.match(execFileSync(process.execPath, [script, clean], { encoding: 'utf8' }), /No nested Mach-O in/)
    assert.throws(() => execFileSync(process.execPath, [script, dirty], { encoding: 'utf8', stdio: 'pipe' }), error => {
      const output = error.stderr.toString()
      return /Nested Mach-O in/.test(output) && output.includes('assets/desktop/screen-layout') && output.includes(longName)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('fails closed when an archive cannot be inspected', async () => {
  const missing = join(tmpdir(), `kode-vendor-macho-missing-${process.pid}.tgz`)
  await rm(missing, { force: true })
  await assert.rejects(findMachOInTgz(missing), { code: 'ENOENT' })
  assert.throws(() => execFileSync(process.execPath, [script, missing], { encoding: 'utf8', stdio: 'pipe' }), error =>
    /Cannot inspect/.test(error.stderr.toString()))
})

test('bundle preflight verifies the app and rejects invalid metadata or extra Mach-O', async t => {
  const { verifyMacOSBundle } = await import('../../../deploy/verify-macos-bundle.mjs')
  const root = await mkdtemp(join(tmpdir(), 'kode-macos-bundle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'Kode.app')
  const contents = join(app, 'Contents')
  const put = async (path, data) => {
    await mkdir(join(contents, path, '..'), { recursive: true })
    await writeFile(join(contents, path), data)
  }
  const binary = Buffer.from('cffaedfe', 'hex')
  await put('MacOS/Kode', binary)
  for (const name of ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'screen-layout', 'mac-notifications.node']) {
    await put('Resources/bin/' + name, binary)
  }
  for (const suffix of ['', ' (GPU)', ' (Renderer)']) {
    const name = 'Kode Helper' + suffix
    await put(`Frameworks/${name}.app/Contents/MacOS/${name}`, binary)
  }
  const archive = 'Resources/resources/extensions/kode-new-ui/vendor/kode-dsh.tgz'
  await put(archive, '')
  await put('Resources/signed-updates', '')
  await writeFile(join(root, 'package.js'), '')
  execFileSync('tar', ['-czf', join(contents, archive), '-C', root, 'package.js'])
  const plist = {
    CFBundleIdentifier: 'com.tencent.kode.electron', CFBundleExecutable: 'Kode',
    CFBundlePackageType: 'APPL', ApplePressAndHoldEnabled: false,
    CFBundleVersion: '1', CFBundleShortVersionString: '1.0.0',
    NSCameraUsageDescription: 'Camera', NSMicrophoneUsageDescription: 'Microphone',
  }
  const calls = []
  const options = {
    arch: 'arm64', developerID: true,
    command(name, args) {
      calls.push([name, ...args])
      if (name === 'plutil') return JSON.stringify(plist)
      if (name === 'lipo') return 'arm64'
      return ''
    },
  }
  await verifyMacOSBundle(app, options)
  assert.ok(calls.some(call => call.includes('--deep') && call.at(-1) === app))
  assert.ok(calls.some(call => call.some(arg => arg.startsWith('-R=')) && call.at(-1) === app))
  await assert.rejects(verifyMacOSBundle(app, {
    ...options, command(name, args) {
      if (name === 'codesign' && args.at(-1) === app) throw new Error('Invalid app signature')
      return options.command(name, args)
    },
  }), /Invalid app signature/)
  delete plist.NSCameraUsageDescription
  await assert.rejects(verifyMacOSBundle(app, options), /NSCameraUsageDescription/)
  plist.NSCameraUsageDescription = 'Camera'
  await put('Resources/extra-tool', binary)
  await assert.rejects(verifyMacOSBundle(app, options), /Unexpected Mach-O.*extra-tool/)
})
