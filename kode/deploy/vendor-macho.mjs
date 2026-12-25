/** Guard vendored archives against Mach-O binaries that notarization cannot sign.
 *
 * Apple's notary service unpacks archives inside a submitted .app and requires
 * every Mach-O to carry a Developer ID signature with a secure timestamp and
 * hardened runtime. Such a binary cannot be signed in place inside a tarball,
 * so vendored archives must never contain one; ship signed binaries as app
 * resources instead (see apps/shell-electron/package.mjs).
 */
import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { pathToFileURL } from 'node:url'

const BLOCK = 512
const MAGICS = {
  cafebabe: 'Mach-O universal (32-bit)',
  bebafeca: 'Mach-O universal (32-bit, swapped)',
  cafebabf: 'Mach-O universal (64-bit)',
  bfbafeca: 'Mach-O universal (64-bit, swapped)',
  feedface: 'Mach-O 32-bit',
  cefaedfe: 'Mach-O 32-bit (little-endian)',
  feedfacf: 'Mach-O 64-bit',
  cffaedfe: 'Mach-O 64-bit (little-endian)',
}

/** Recognize thin and universal Mach-O headers without extracting the archive. */
export function machoKind(head) {
  return head?.length >= 4 ? MAGICS[Buffer.from(head.subarray(0, 4)).toString('hex')] : undefined
}

export async function* blocks(readable) {
  let pending = Buffer.alloc(0)
  for await (const chunk of readable) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk)
    while (pending.length >= BLOCK) {
      yield pending.subarray(0, BLOCK)
      pending = pending.subarray(BLOCK)
    }
  }
  if (pending.length) throw new Error('Truncated tar stream')
}

export const text = buffer => buffer.toString('utf8').split('\0', 1)[0]

export function octal(buffer) {
  // Never treat a base-256 (large file) size as an empty entry and skip its data.
  if (buffer[0] & 0x80) throw new Error('Unsupported base-256 tar size')
  const value = text(buffer).trim()
  return /^[0-7]+$/.test(value) ? parseInt(value, 8) : 0
}

/** PAX extended headers carry paths longer than the 100-byte ustar field. */
export function paxPath(data) {
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(' ', offset)
    if (space < 0) break
    const length = Number(data.slice(offset, space))
    if (!Number.isInteger(length) || length <= space + 1 - offset || offset + length > data.length) break
    const record = data.slice(space + 1, offset + length - 1)
    const equal = record.indexOf('=')
    if (equal > 0 && record.slice(0, equal) === 'path') return record.slice(equal + 1)
    offset += length
  }
  return null
}

/** List { path, kind } for every Mach-O regular file in a gzip tar archive. */
export async function findMachOInTgz(archive) {
  const found = [], source = createReadStream(archive)
  // pipe() does not forward read errors; destroy the gunzip stream so the
  // caller fails closed instead of crashing on an unhandled 'error' event.
  const readable = source.pipe(createGunzip())
  source.on('error', error => readable.destroy(error))
  let files = 0, pax = null, longName = null, remaining = 0, entry = null
  for await (const block of blocks(readable)) {
    if (remaining > 0) {
      if (entry?.type === 'file') {
        const kind = machoKind(block.subarray(0, Math.min(4, entry.size)))
        if (kind) found.push({ path: entry.path, kind })
        entry = null
      } else if (entry?.type === 'metadata') {
        entry.chunks.push(Buffer.from(block.subarray(0, Math.min(block.length, remaining))))
      }
      remaining -= Math.min(block.length, remaining)
      if (remaining === 0 && entry?.type === 'metadata') {
        const data = Buffer.concat(entry.chunks).toString('utf8')
        if (entry.kind === 'pax') pax = paxPath(data)
        else longName = data.split('\0', 1)[0]
        entry = null
      }
      continue
    }
    if (block.every(byte => byte === 0)) break
    const flag = String.fromCharCode(block[156])
    const size = octal(block.subarray(124, 136))
    const padded = Math.ceil(size / BLOCK) * BLOCK
    if (flag === 'x' || flag === 'g' || flag === 'L') {
      remaining = padded
      entry = { type: 'metadata', kind: flag === 'L' ? 'long' : 'pax', chunks: [] }
      continue
    }
    const path = pax ?? longName ?? [text(block.subarray(345, 500)), text(block.subarray(0, 100))].filter(Boolean).join('/')
    pax = null
    longName = null
    if (flag === '0' || flag === '\0' || flag === '7') {
      files++
      remaining = padded
      entry = size >= 4 ? { type: 'file', path, size } : null
    }
  }
  if (remaining) throw new Error('Truncated tar stream')
  if (!files) throw new Error(`No regular files in tar archive: ${archive}`)
  return found
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const archives = process.argv.slice(2)
  if (!archives.length) {
    console.error('Usage: node deploy/vendor-macho.mjs <archive.tgz> ...')
    process.exit(2)
  }
  let failed = false
  for (const archive of archives) {
    try {
      const found = await findMachOInTgz(archive)
      if (!found.length) {
        console.log(`No nested Mach-O in ${archive}`)
        continue
      }
      failed = true
      console.error(`Nested Mach-O in ${archive}:`)
      for (const entry of found) console.error(`  ${entry.path}: ${entry.kind}`)
      console.error('Notarization cannot sign a Mach-O sealed in an archive; remove it from the vendored package')
    } catch (error) {
      failed = true
      console.error(`Cannot inspect ${archive}: ${error.message}`)
    }
  }
  if (failed) process.exit(1)
}
