// Build the Windows NSIS installer from the already staged @electron/packager
// output and collect its update feed. macOS packaging is untouched: this script
// is only invoked by run-windows.ps1 on Windows.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '..')
const shellDir = join(root, 'apps/shell-electron')
const outDir = join(root, 'target/electron-installer')

// Keep in sync with winFeedName / winChannel in apps/shell-electron/updates.mjs
// and with verify-electron-windows-assets.mjs.
const feed = 'electron-win-x64.yml'
const marker = 'nsis-updates'
const [appArg, assetsArg, version] = process.argv.slice(2)
const tag = process.env.KODE_RELEASE_TAG
if (!appArg || !assetsArg || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
  throw new Error('Expected: <packaged app dir> <release assets dir> <version>')
}
if (tag && tag.replace(/^v/, '') !== version) {
  throw new Error(`Release tag ${tag} does not match version ${version}`)
}
const appDir = resolve(appArg)
const assetsDir = resolve(assetsArg)
const installerName = `kode_${version}_x64-setup.exe`
const noteName = `kode_${version}_x64-windows-unsigned.txt`
const signed = Boolean(process.env.CSC_LINK)
const manifest = JSON.parse(await readFile(join(shellDir, 'package.json'), 'utf8'))
if (manifest.version !== version) throw new Error(`Electron package version ${manifest.version} does not match ${version}`)

await mkdir(assetsDir, { recursive: true })
// Never leave old same-version outputs looking like a successful new build.
for (const name of [installerName, `${installerName}.blockmap`, feed]) {
  await rm(join(outDir, name), { force: true })
  await rm(join(assetsDir, name), { force: true })
}
await rm(join(assetsDir, noteName), { force: true })

// Only the NSIS-installed copy gets the marker; the portable ZIP is compressed
// before this script runs, so portable installs keep the manual fallback.
const stamp = join(appDir, 'resources', marker)
await writeFile(stamp, 'This copy was installed by the NSIS installer; in-app updates are enabled.\n')
try {
  const env = { ...process.env }
  if (!signed) { delete env.CSC_LINK; delete env.CSC_KEY_PASSWORD }
  execFileSync(process.execPath, [
    join(shellDir, 'node_modules/electron-builder/cli.js'),
    '--win', '--x64', '--publish', 'never',
    '--config', join(shellDir, 'electron-builder.yml'),
    '--prepackaged', appDir,
  ], { cwd: shellDir, env, stdio: 'inherit' })
} finally {
  await rm(stamp, { force: true })
}

for (const name of [installerName, `${installerName}.blockmap`, feed]) {
  const source = join(outDir, name)
  const info = await stat(source).catch(() => null)
  if (!info?.isFile() || !info.size) throw new Error(`Missing or empty installer artifact: ${name}`)
  await copyFile(source, join(assetsDir, name))
  console.log('Windows release asset:', basename(source))
}
if (signed) console.log('Installer Authenticode signing: certificate configured')
else {
  const note = [
    `Kode ${version} Windows installer and portable ZIP are NOT Authenticode-signed.`,
    'No WINDOWS_CERTIFICATE_P12_BASE64 / WINDOWS_CERTIFICATE_PASSWORD Secrets are configured for this build.',
    'Windows SmartScreen, Defender and other security products may warn about an unknown publisher;',
    'only install this build after manually verifying it, e.g. for internal or developer testing.',
    'Update integrity still uses the sha512 checksum in electron-win-x64.yml, but publisher identity is not verified.',
    '',
  ].join('\n')
  await writeFile(join(assetsDir, noteName), note)
  console.warn('::warning::Windows installer is unsigned; SmartScreen may warn. See ' + noteName)
}
