/** Stage and package the native shell using the same resource contract on
 * macOS and Windows. Rust and frontend builds are completed by build.sh/ps1. */
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMachOInTgz } from '../../deploy/vendor-macho.mjs'
import { enforceBundleFreshness } from '../../deploy/linux-bundle-source.mjs'

// deploy/resources is copied once, outside app.asar and the DSH tarball.
// Reject extra variants, original artwork, links and incomplete sets before signing.
async function checkAvatars(resources) {
  const avatars = join(resources, 'avatars')
  const expected = new Set()
  for (const name of ['Claude', 'DeepSeek', 'GLM', 'GPT', 'Gemini', 'Grok', 'Kimi', 'MiniMax', 'Qwen', '混元', '豆包', 'Kode']) {
    const dir = join(avatars, 'gallery', name + '娘')
    for (const state of ['idle', 'running', 'awaiting', 'error']) {
      for (let i = 1; i <= 4; i++) expected.add(join(dir, state, `frame-0${i}.webp`))
    }
    expected.add(join(dir, 'background.webp'))
    expected.add(join(dir, 'background.mp4'))
    if (name === 'Kode') expected.add(join(dir, 'banner.png'))
  }
  let bytes = 0
  for (const entry of await readdir(avatars, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    if (!entry.isFile() || !expected.delete(path)) throw new Error('Unexpected bundled avatar resource: ' + path)
    const { size } = await stat(path)
    if (!size) throw new Error('Empty bundled avatar resource: ' + path)
    bytes += size
  }
  if (expected.size) throw new Error('Missing bundled avatar resource: ' + [...expected][0])
  if (bytes > 16 * 1024 * 1024) throw new Error('Bundled avatars exceed 16 MiB: ' + bytes)
  console.log(`Bundled avatars: 12 characters, ${bytes} bytes`)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const resources = join(root, 'deploy/resources')
await checkAvatars(resources)
if (process.argv[2] === '--check-avatars') process.exit(0)
// The notary service unpacks archives nested in the .app and rejects a Mach-O
// without Developer ID signing; such a binary cannot be signed inside a tarball.
const nested = await findMachOInTgz(join(resources, 'extensions/kode-new-ui/vendor/kode-dsh.tgz'))
if (nested.length) throw new Error('Nested Mach-O in vendored plugin: ' + nested.map(file => `${file.path} (${file.kind})`).join(', '))
// The Linux bundle beside these resources is copied, never rebuilt here. It
// has to come from the sources this app is packaged from.
await enforceBundleFreshness(join(resources, 'kode-remote-memory-bridge-linux-musl.tar.gz'), { root })
const { packager } = await import('@electron/packager')
const profile = process.argv[2] ?? 'release'
if (!['release', 'debug'].includes(profile)) throw new Error('Expected release or debug profile')
const win = process.platform === 'win32'
const mac = process.platform === 'darwin'
const suffix = win ? '.exe' : ''
const stage = join(root, 'target/electron-resources')
const gui = join(root, 'apps/gui/dist')
await rm(stage, { recursive: true, force: true })
await mkdir(join(stage, 'bin'), { recursive: true })
await cp(gui, join(stage, 'gui'), { recursive: true })
for (const name of ['kode', 'kode-memory', 'kode-memory-mcp']) {
  await cp(resolve(root, process.env.CARGO_TARGET_DIR || 'target', profile, name + suffix), join(stage, 'bin', name + suffix))
}
await cp(join(root, 'target/electron-sidecars', 'specops' + suffix), join(stage, 'bin', 'specops' + suffix))
await cp(resources, join(stage, 'resources'), { recursive: true })
await cp(join(root, 'deploy/embed.js'), join(stage, 'embed.js'))
if (mac) {
  await cp(join(root, 'target/electron-sidecars/mac-notifications.node'), join(stage, 'bin/mac-notifications.node'))
  await cp(join(root, 'integrations/dsh/assets/desktop/screen-layout'), join(stage, 'bin/screen-layout'))
}

const { version } = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const identity = process.env.KODE_ELECTRON_SIGN_IDENTITY
const resolveLocalMacIdentity = () => {
  if (identity) return null
  const override = process.env.KODE_ELECTRON_LOCAL_SIGN_IDENTITY?.trim()
  if (override) return override
  // Check GITHUB_ACTIONS rather than generic CI: local agent shells export CI=1,
  // and CI runners without a personal Apple Development identity fall through to '-'.
  if (process.env.GITHUB_ACTIONS) return '-'
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    const matches = [...out.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(Apple Development: [^"]+)"/gm)]
    if (matches.length === 1) {
      console.log(`Using local macOS signing identity: ${matches[0][2]} (${matches[0][1]})`)
      return matches[0][1]
    }
    if (matches.length > 1) {
      console.log(`Multiple Apple Development identities found; set KODE_ELECTRON_LOCAL_SIGN_IDENTITY to pin one. Falling back to ad-hoc.`)
    }
  } catch {
    // Keychain lookup unavailable; fall back to ad-hoc signing.
  }
  return '-'
}
const localIdentity = mac && !identity ? resolveLocalMacIdentity() : null
const notarization = [process.env.APPLE_ID, process.env.APPLE_PASSWORD, process.env.APPLE_TEAM_ID]
if (mac && notarization.some(Boolean) && (!notarization.every(Boolean) || !identity)) {
  throw new Error('Notarization requires Developer ID signing and all three APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID credentials')
}
await cp(join(root, 'integrations/dsh/src/desktop-update-contract.mjs'), join(stage, 'desktop-update-contract.mjs'))
const extraResource = ['gui', 'bin', 'resources', 'embed.js', 'desktop-update-contract.mjs']
// The sealed marker opts this Developer ID build into Squirrel.Mac updates.
// Notarization is a separate distribution check and does not enable the updater.
if (mac && identity) {
  await writeFile(join(stage, 'signed-updates'), '')
  extraResource.push('signed-updates')
}
const options = {
  dir: here, name: 'Kode', platform: process.platform, arch: process.arch, out: join(root, 'target/electron-app'),
  overwrite: true, asar: true, appBundleId: 'com.tencent.kode.electron', appVersion: version,
  extraResource: extraResource.map(name => join(stage, name)),
  ...(mac ? {
    extendInfo: join(here, 'Info.plist'),
    icon: join(root, 'deploy/icon.icns'),
    ...(identity ? { osxSign: { identity, continueOnError: false } } : {}),
    ...(notarization.every(Boolean) ? { osxNotarize: { appleId: notarization[0], appleIdPassword: notarization[1], teamId: notarization[2] } } : {}),
  } : win ? { icon: join(root, 'deploy/icon.ico') } : {}),
}
const [output] = await packager(options)
if (!output) throw new Error('Electron packager produced no application')
const app = mac ? join(output, 'Kode.app') : output
const packagedResources = mac ? join(app, 'Contents/Resources') : join(app, 'resources')
await checkAvatars(join(packagedResources, 'resources'))
const required = ['app.asar', 'gui/index.html', 'embed.js', 'desktop-update-contract.mjs', ...['kode', 'kode-memory', 'kode-memory-mcp', 'specops'].map(name => 'bin/' + name + suffix),
  'resources/extensions/kode-new-ui/kode-extension.json', 'resources/extensions/kode-new-ui/bin/start.mjs',
  'resources/extensions/kode-new-ui/package.json', 'resources/extensions/kode-new-ui/vendor/kode-dsh.tgz',
  ...(mac ? ['bin/screen-layout', 'bin/mac-notifications.node'] : []),
]
for (const path of required) {
  const info = await stat(join(packagedResources, path))
  if (!info.isFile() || !info.size) throw new Error('Missing or empty packaged resource: ' + path)
}
if (mac) {
  // Electron's upstream ad-hoc signature can be invalid after staging resources.
  // Release builds use osx-sign above; local builds reuse a stable Apple Development identity when available (keeping TCC grants intact).
  if (!identity) {
    const signTarget = localIdentity ?? '-'
    const signArgs = signTarget === '-'
      ? ['--force', '--sign', '-']
      : ['--force', '--timestamp=none', '--sign', signTarget]
    for (const name of ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'screen-layout', 'mac-notifications.node']) {
      execFileSync('codesign', [...signArgs, join(packagedResources, 'bin', name)], { stdio: 'inherit' })
    }
    execFileSync('codesign', ['--force', '--deep', ...(signTarget === '-' ? [] : ['--timestamp=none']), '--sign', signTarget, app], { stdio: 'inherit' })
  }
  for (const name of ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'screen-layout', 'mac-notifications.node']) {
    execFileSync('codesign', ['--verify', '--strict', join(packagedResources, 'bin', name)], { stdio: 'inherit' })
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
console.log('Packaged Electron desktop:', app)
