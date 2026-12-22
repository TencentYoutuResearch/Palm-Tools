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
