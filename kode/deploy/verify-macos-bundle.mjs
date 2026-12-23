import { execFileSync } from 'node:child_process'
import { open, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findMachOInTgz, machoKind } from './vendor-macho.mjs'

const sidecars = ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'mac-notifications.node', 'screen-layout']
const helpers = ['', ' (GPU)', ' (Plugin)', ' (Renderer)'].map(suffix => 'Kode Helper' + suffix)
const frameworks = ['Electron Framework', 'Mantle', 'ReactiveObjC', 'Squirrel']
const vendorArchive = 'Resources/resources/extensions/kode-new-ui/vendor/kode-dsh.tgz'
const mainExecutable = 'MacOS/Kode'

function expectedBinary(path) {
  if (path === mainExecutable || sidecars.some(name => path === 'Resources/bin/' + name)) return true
  if (helpers.some(name => path === `Frameworks/${name}.app/Contents/MacOS/${name}`)) return true
  const match = path.match(/^Frameworks\/([^/]+)\.framework\/Versions\/[^/]+\/(.+)$/)
  if (!match || !frameworks.includes(match[1])) return false
  if (match[2] === match[1]) return true
  if (match[1] === 'Squirrel') return match[2] === 'Resources/ShipIt'
  return match[1] === 'Electron Framework' &&
    /^(?:Libraries\/lib(?:ffmpeg|vk_swiftshader)\.dylib|Helpers\/(?:app_shim_loader|chrome_crashpad_handler))$/.test(match[2])
}

const run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()

export async function verifyMacOSBundle(app, { arch, developerID = false, command = run } = {}) {
  const contents = join(app, 'Contents')
  const plist = JSON.parse(command('plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')]))
  for (const [key, expected] of Object.entries({
    CFBundleIdentifier: 'com.tencent.kode.electron',
    CFBundleExecutable: 'Kode',
    CFBundlePackageType: 'APPL',
    ApplePressAndHoldEnabled: false,
  })) {
    if (plist[key] !== expected) throw new Error(`Unexpected Info.plist value for ${key}: expected ${expected}`)
  }
  for (const key of ['CFBundleVersion', 'CFBundleShortVersionString', 'NSCameraUsageDescription', 'NSMicrophoneUsageDescription']) {
    if (typeof plist[key] !== 'string' || !plist[key].trim()) throw new Error(`Missing Info.plist value for ${key}`)
  }

  if (developerID && (await stat(join(contents, 'Resources/signed-updates'))).size !== 0) {
    throw new Error('Expected an empty signed-updates marker')
  }

  command('codesign', ['--verify', '--deep', '--strict', app])
  const binaries = new Set()
  const files = await readdir(contents, { recursive: true, withFileTypes: true })
  if (!files.some(file => file.isFile() && relative(contents, join(file.parentPath, file.name)) === vendorArchive)) {
    throw new Error('Missing vendored DSH archive')
  }
  for (const file of files) {
    // Frameworks include symlink aliases to files under Versions/. Inspect
    // the physical files once, then let strict codesign verify the layout.
    if (!file.isFile()) continue
    const path = join(file.parentPath, file.name)
    const rel = relative(contents, path)
    if (/\.(?:tgz|tar\.gz)$/.test(rel)) {
      const nested = await findMachOInTgz(path)
      if (nested.length) throw new Error(`Nested Mach-O in ${rel}: ${nested.map(entry => entry.path).join(', ')}`)
      continue
    }
    const handle = await open(path)
    const header = Buffer.alloc(4)
    try { await handle.read(header) }
    finally { await handle.close() }
    if (!machoKind(header)) continue
    if (!expectedBinary(rel)) throw new Error(`Unexpected Mach-O in app: ${rel}`)
    binaries.add(rel)
    command('codesign', ['--verify', '--strict', path])
    if (arch) {
      const actual = command('lipo', ['-archs', path]).split(/\s+/)
      if (!actual.includes(arch) || (actual.length !== 1 && rel !== 'Resources/bin/screen-layout')) {
        throw new Error(`Unexpected architecture for ${rel}: ${actual.join(' ')}`)
      }
    }
  }
  for (const path of [mainExecutable, ...sidecars.map(name => 'Resources/bin/' + name)]) {
    if (!binaries.has(path)) throw new Error(`Missing Mach-O in app: ${path}`)
  }
  if (helpers.filter(name => binaries.has(`Frameworks/${name}.app/Contents/MacOS/${name}`)).length < 3) {
    throw new Error('Expected at least three Electron helpers')
  }

  if (developerID) {
    // Check the Developer ID Application certificate chain without parsing signing metadata.
    const requirement = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
    for (const path of [app, ...Array.from(binaries, name => join(contents, name))]) {
      command('codesign', ['--verify', '--strict', '-R' + requirement, path])
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [app, arch, signing] = process.argv.slice(2)
  if (!app || !['arm64', 'x86_64'].includes(arch) || !['adhoc', 'developer-id'].includes(signing)) {
    console.error('Usage: node deploy/verify-macos-bundle.mjs <Kode.app> <arm64|x86_64> <adhoc|developer-id>')
    process.exitCode = 2
  } else {
    try {
      await verifyMacOSBundle(app, { arch, developerID: signing === 'developer-id' })
      console.log(`Verified macOS bundle: ${app}`)
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
