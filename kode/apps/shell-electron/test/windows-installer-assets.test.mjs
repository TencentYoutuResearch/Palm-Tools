import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  verifyWindowsAssets, winFeedName, winInstallerName, winPortableName, winUnsignedNoteName,
} from '../../../deploy/verify-electron-windows-assets.mjs'

const version = '2.0.0'

function x64PE(machine = 0x8664) {
  const buffer = Buffer.alloc(0x200)
  buffer.write('MZ', 0)
  buffer.writeUInt32LE(0x80, 0x3c)
  buffer.writeUInt32LE(0x4550, 0x80)
  buffer.writeUInt16LE(machine, 0x84)
  return buffer
}

async function fixtures(machine = 0x8664) {
  const dir = await mkdtemp(join(tmpdir(), 'kode-win-assets-'))
  const installer = winInstallerName(version)
  const payload = x64PE(machine)
  const sha512 = createHash('sha512').update(payload).digest('base64')
  await writeFile(join(dir, installer), payload)
  await writeFile(join(dir, `${installer}.blockmap`), 'blockmap')
  await writeFile(join(dir, winPortableName(version)), 'portable zip')
  await writeFile(join(dir, winFeedName), [
    `version: ${version}`,
    'files:',
    `  - url: ${installer}`,
    `    sha512: ${sha512}`,
    '    size: 512',
    `path: ${installer}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-12-15T00:00:00.000Z'",
    '',
  ].join('\n'))
  await writeFile(join(dir, winUnsignedNoteName(version)),
    'Kode 2.0.0 Windows installer and portable ZIP are NOT Authenticode-signed. Windows SmartScreen may warn.\n')
  return { dir, installer, sha512 }
}

async function withFixtures(run, machine = 0x8664) {
  const fixture = await fixtures(machine)
  try { await run(fixture) } finally { await rm(fixture.dir, { recursive: true, force: true }) }
}

test('an unsigned Windows release verifies installer, feed and downgrade note', async () => {
  await withFixtures(async ({ dir, sha512 }) => {
    const result = await verifyWindowsAssets(dir, version, { tag: `v${version}` })
    assert.equal(result.signed, false)
    assert.equal(result.feed, 'electron-win-x64.yml')
    assert.equal(result.sha512, sha512)
    assert.equal(result.releaseDate, '2026-12-15T00:00:00.000Z')
  })
})

test('an NSIS 32-bit stub installing the x64 app is accepted', async () => {
  await withFixtures(async ({ dir }) => {
    assert.equal((await verifyWindowsAssets(dir, version)).installer, winInstallerName(version))
  }, 0x14c)
})

test('a signed release must not publish the unsigned downgrade note', async () => {
  await withFixtures(async ({ dir }) => {
    await assert.rejects(verifyWindowsAssets(dir, version, { signed: true }), /must not be published/)
    await rm(join(dir, winUnsignedNoteName(version)))
    assert.equal((await verifyWindowsAssets(dir, version, { signed: true })).signed, true)
  })
})

test('feed version, installer hash and Tauri feed are strictly checked', async () => {
  await withFixtures(async ({ dir, installer }) => {
    const feedPath = join(dir, winFeedName)
    const original = await readFile(feedPath, 'utf8')

    await writeFile(feedPath, original.replace(`version: ${version}`, 'version: 9.9.9'))
    await assert.rejects(verifyWindowsAssets(dir, version), /Feed version 9\.9\.9/)
    await writeFile(feedPath, original.replace(installer, 'kode_9.9.9_x64-setup.exe'))
    await assert.rejects(verifyWindowsAssets(dir, version), /does not point to the versioned installer/)
    await writeFile(feedPath, original.replace(/sha512: \S+/g, 'sha512: ' + 'A'.repeat(86) + '=='))
    await assert.rejects(verifyWindowsAssets(dir, version), /does not match the installer/)
    await writeFile(feedPath, original)

    await writeFile(join(dir, installer), Buffer.concat([x64PE(), Buffer.from('tampered')]))
    await assert.rejects(verifyWindowsAssets(dir, version), /does not match the installer/)
    await writeFile(join(dir, installer), x64PE())
    await writeFile(join(dir, 'latest.json'), '{}')
    await assert.rejects(verifyWindowsAssets(dir, version), /Tauri latest\.json must never be published/)
    await rm(join(dir, 'latest.json'))
    await assert.rejects(verifyWindowsAssets(dir, version, { tag: 'v9.9.9' }), /does not match version/)
  })
})

test('unsigned, non-PE and missing-artifact builds fail loudly', async () => {
  await withFixtures(async ({ dir, installer }) => {
    await writeFile(join(dir, winUnsignedNoteName(version)), 'signed by someone')
    await assert.rejects(verifyWindowsAssets(dir, version), /Unsigned builds must publish/)
    await rm(join(dir, winUnsignedNoteName(version)))
    await assert.rejects(verifyWindowsAssets(dir, version), /Unsigned builds must publish/)
    await writeFile(join(dir, winUnsignedNoteName(version)), 'NOT Authenticode-signed; SmartScreen may warn')
    const pe = x64PE()
    pe.writeUInt16LE(0xaa64, 0x84)
    await writeFile(join(dir, installer), pe)
    await assert.rejects(verifyWindowsAssets(dir, version), /not a PE installer/)
    await writeFile(join(dir, installer), x64PE())
    await rm(join(dir, `${installer}.blockmap`))
    await assert.rejects(verifyWindowsAssets(dir, version), /Missing or empty blockmap/)
    await writeFile(join(dir, `${installer}.blockmap`), 'blockmap')
    await rm(join(dir, winPortableName(version)))
    await assert.rejects(verifyWindowsAssets(dir, version), /Missing or empty portable ZIP/)
  })
})
