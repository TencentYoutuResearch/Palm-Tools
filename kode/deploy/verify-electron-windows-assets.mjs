// Verify Windows release assets and the electron-updater feed before upload.
// Deliberately dependency-free: runs on the Windows runner from the repo root,
// and is exercised by shell-electron unit tests with generated fixtures.
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const winChannel = 'electron-win-x64'
export const winFeedName = `${winChannel}.yml`
export const winMarker = 'nsis-updates'
export const winInstallerName = version => `kode_${version}_x64-setup.exe`
export const winPortableName = version => `kode_${version}_x64-windows.zip`
export const winUnsignedNoteName = version => `kode_${version}_x64-windows-unsigned.txt`

async function sha512(file) {
  const hash = createHash('sha512')
  const handle = await open(file, 'r')
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk)
  } finally {
    await handle.close()
  }
  return hash.digest('base64')
}

// electron-builder writes js-yaml's block style; only the fields the updater
// needs are read here, with strict anchoring so malformed feeds fail loudly.
function feedInfo(text) {
  const lines = text.split(/\r?\n/)
  const top = key => {
    const match = lines.find(line => new RegExp(`^${key}:\\s*\\S`).test(line))
    if (!match) throw new Error(`Feed is missing ${key}`)
    return match.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  const url = lines.find(line => /^\s*- url:\s*\S/.test(line))
  if (!url) throw new Error('Feed has no files[].url')
  const sha = lines.find(line => /^\s*sha512:\s*\S/.test(line))
  if (!sha) throw new Error('Feed has no sha512')
  return {
    version: top('version'), path: top('path'), sha512: top('sha512'),
    releaseDate: top('releaseDate'), url: url.trim().split(/url:\s*/)[1].trim(),
    fileSha512: sha.split(/sha512:\s*/)[1].trim(),
  }
}

// NSIS stubs are 32-bit (0x14c) even when they install the x64 app; accept both
// machine types but reject anything that is not a PE executable at all.
function nsisPE(file) {
  const handle = openSync(file, 'r')
  try {
    const offset = Buffer.alloc(4)
    readSync(handle, offset, 0, 4, 0x3c)
    const pe = Buffer.alloc(6)
    readSync(handle, pe, 0, 6, offset.readUInt32LE(0))
    return pe.readUInt32LE(0) === 0x4550 && [0x8664, 0x14c].includes(pe.readUInt16LE(4))
  } finally {
    closeSync(handle)
  }
}

export async function verifyWindowsAssets(assetsDir, version, { signed = false, tag = '' } = {}) {
  const dir = resolve(assetsDir)
  const installer = winInstallerName(version)
  const portable = winPortableName(version)
  const notes = winUnsignedNoteName(version)
  const result = { version, installer, portable, feed: winFeedName, signed }
  if (tag && tag.replace(/^v/, '') !== version) throw new Error(`Release tag ${tag} does not match version ${version}`)

  const info = await stat(join(dir, installer)).catch(() => null)
  if (!info?.isFile() || !info.size) throw new Error(`Missing or empty installer: ${installer}`)
  if (!nsisPE(join(dir, installer))) throw new Error(`${installer} is not a PE installer (NSIS x86/x64)`)
  const blockmap = await stat(join(dir, `${installer}.blockmap`)).catch(() => null)
  if (!blockmap?.isFile() || !blockmap.size) throw new Error(`Missing or empty blockmap for ${installer}`)
  const zip = await stat(join(dir, portable)).catch(() => null)
  if (!zip?.isFile() || !zip.size) throw new Error(`Missing or empty portable ZIP: ${portable}`)
  if (await stat(join(dir, 'latest.json')).then(() => true, () => false)) {
    throw new Error('Tauri latest.json must never be published alongside Electron assets')
  }

  const feed = feedInfo(await readFile(join(dir, winFeedName), 'utf8'))
  if (feed.version !== version) throw new Error(`Feed version ${feed.version} does not match ${version}`)
  if (feed.path !== installer || feed.url !== installer) throw new Error('Feed does not point to the versioned installer')
  if (!/^[A-Za-z0-9+/]{86}==$/.test(feed.sha512) || feed.fileSha512 !== feed.sha512) {
    throw new Error('Feed sha512 is malformed or inconsistent')
  }
  const actual = await sha512(join(dir, installer))
  if (actual !== feed.sha512) throw new Error('Feed sha512 does not match the installer')
  if (Number.isNaN(Date.parse(feed.releaseDate))) throw new Error('Feed releaseDate is invalid')

  const notePath = join(dir, notes)
  const note = await readFile(notePath, 'utf8').catch(() => null)
  if (signed) {
    if (note) throw new Error(`${notes} must not be published for a signed installer`)
  } else {
    if (!note || !/NOT Authenticode-signed/.test(note) || !/SmartScreen/.test(note)) {
      throw new Error(`Unsigned builds must publish ${notes} explaining the SmartScreen downgrade`)
    }
    console.warn('::warning::Windows installer is unsigned; SmartScreen may warn. See ' + notes)
  }
  return { ...result, sha512: actual, releaseDate: feed.releaseDate }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [assetsDir, version] = process.argv.slice(2)
  const signed = process.argv.includes('--signed')
  if (!assetsDir || !version) throw new Error('Expected: <release assets dir> <version> [--signed]')
  const checked = await verifyWindowsAssets(assetsDir, version, { signed, tag: process.env.KODE_RELEASE_TAG ?? '' })
  console.log('Verified Windows installer and update feed:', JSON.stringify(checked))
}
