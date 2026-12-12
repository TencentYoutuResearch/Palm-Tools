/** Stage and package the native shell using the same resource contract on
 * macOS and Windows. Rust and frontend builds are completed by build.sh/ps1. */
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packager } from '@electron/packager'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const profile = process.argv[2] ?? 'release'
if (!['release', 'debug'].includes(profile)) throw new Error('Expected release or debug profile')
const win = process.platform === 'win32'
const mac = process.platform === 'darwin'
const suffix = win ? '.exe' : ''
const stage = join(root, 'target/electron-resources')
const resources = join(root, 'deploy/resources')
const gui = join(root, 'apps/gui/dist')
await rm(stage, { recursive: true, force: true })
await mkdir(join(stage, 'bin'), { recursive: true })
await cp(gui, join(stage, 'gui'), { recursive: true })
for (const name of ['kode', 'kode-memory', 'kode-memory-mcp']) {
  await cp(join(root, 'target', profile, name + suffix), join(stage, 'bin', name + suffix))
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
const notarization = [process.env.APPLE_ID, process.env.APPLE_PASSWORD, process.env.APPLE_TEAM_ID]
if (mac && notarization.some(Boolean) && (!notarization.every(Boolean) || !identity)) {
  throw new Error('Notarization requires Developer ID signing and all three APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID credentials')
}
const extraResource = ['gui', 'bin', 'resources', 'embed.js']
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
const required = ['app.asar', 'gui/index.html', 'embed.js', ...['kode', 'kode-memory', 'kode-memory-mcp', 'specops'].map(name => 'bin/' + name + suffix),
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
  // Development builds use ad-hoc signing; release builds use osx-sign above.
  if (!identity) {
    for (const name of ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'screen-layout', 'mac-notifications.node']) {
      execFileSync('codesign', ['--force', '--sign', '-', join(packagedResources, 'bin', name)], { stdio: 'inherit' })
    }
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  }
  for (const name of ['kode', 'kode-memory', 'kode-memory-mcp', 'specops', 'screen-layout', 'mac-notifications.node']) {
    execFileSync('codesign', ['--verify', '--strict', join(packagedResources, 'bin', name)], { stdio: 'inherit' })
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
console.log('Packaged Electron desktop:', app)
