/**
 * Build the Kode desktop extension (kode.new-ui) from this integration.
 *
 * Output: dist/kode-extension/ = kode-extension/ sources plus
 * vendor/kode-dsh.tgz, this package packed the way `build:bundle` does it
 * minus the remote SSH runtime assets (the desktop view only drives local
 * sessions through Kode's workbench service).
 */
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAgentClient } from './build-agent-client.js'
import { findMachOInTgz } from '../../../deploy/vendor-macho.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
// Refuse mixed-version artifacts: all custom browser bundles must be rebuilt
// against the runtime shipped by the extension before packaging.
const expected = JSON.parse(await readFile(join(root, 'kode-extension/package.json'), 'utf8')).kodeNewUi.dsh
const actual = JSON.parse(await readFile(join(root, 'node_modules/@deepseek-ai/dsh-client-connection/package.json'), 'utf8')).version
if (actual !== expected) throw new Error(`Build dependencies are ${actual}; install dsh ${expected} dependencies before packaging`)
const output = join(root, 'dist/kode-extension')
const staging = await mkdtemp(join(tmpdir(), 'kode-extension-'))
const packageRoot = join(staging, 'package')
const roots = new Set(['assets', 'locale', 'packages', 'scripts', 'src'])
try {
  await cp(root, packageRoot, {
    recursive: true,
    filter(path) {
      const rel = relative(root, path).split(sep).join('/')
      if (!rel) return true
      if (rel.split('/').includes('node_modules')) return false
      // The desktop view runs headless under `dsh web`; only the owned Desktop
      // shell installer needs screen-layout, and Electron ships its own signed
      // copy in Contents/Resources/bin. A linker-signed Mach-O sealed inside
      // the vendored tarball cannot be notarized.
      if (rel === 'assets/desktop/screen-layout') return false
      // Remote hosts need per-platform Rust bundles; desktop views do not.
      if (rel.startsWith('assets/remote')) return rel === 'assets/remote'
      return roots.has(rel.split('/')[0]) || ['README.md', 'cordis.patch.yml', 'cordis.remote.patch.yml', 'package.json'].includes(rel)
    },
  })
  // pnpm resolves `file:` dependencies relative to the installing profile;
  // ship the private UI packages as bundled dependencies instead.
  const path = join(packageRoot, 'package.json')
  const pkg = JSON.parse(await readFile(path, 'utf8'))
  pkg.bundledDependencies = []
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    if (!spec.startsWith('file:packages/')) continue
    await cp(join(packageRoot, spec.slice(5)), join(packageRoot, 'node_modules', name), { recursive: true })
    pkg.dependencies[name] = JSON.parse(await readFile(join(packageRoot, spec.slice(5), 'package.json'), 'utf8')).version
    pkg.bundledDependencies.push(name)
  }
  await writeFile(path, JSON.stringify(pkg, null, 2) + '\n')
  // npm.cmd cannot be spawned directly on Windows. npm run supplies the
  // real JS entry point, which Node can execute without a command shell.
  const npm = process.env.npm_execpath
  // Staging has no build dependencies. Run the source builder here and skip staged prepack.
  await buildAgentClient(join(packageRoot, 'lib'))
  const packed = spawnSync(npm ? process.execPath : 'npm', [...(npm ? [npm] : []), 'pack', '--ignore-scripts', '--json', '--pack-destination', staging], { cwd: packageRoot, encoding: 'utf8' })
  if (packed.status !== 0) throw new Error(`npm pack failed:\n${packed.stderr}`)
  const [{ filename, files }] = JSON.parse(packed.stdout)
  // Office engines are resolved lazily by dsh-office-kit in the host.
  // Never duplicate optional platform binaries in the vendored plugin.
  const heavy = files.find(file => /(?:^|\/)(?:libreoffice-kit|sherpa-onnx)(?:[-./]|$)/i.test(file.path))
  if (heavy) throw new Error('Optional engine bundled in desktop plugin: ' + heavy.path)
  // Fail at the source: nested Mach-O files cannot be Developer ID signed once
  // packed, and notarization inspects archives inside the submitted .app.
  const nested = await findMachOInTgz(join(staging, filename))
  if (nested.length) throw new Error('Nested Mach-O in desktop plugin: ' + nested.map(file => `${file.path} (${file.kind})`).join(', '))

  await rm(output, { recursive: true, force: true })
  await cp(join(root, 'kode-extension'), output, { recursive: true })
  await cp(join(root, 'src/desktop-host.mjs'), join(output, 'bin/desktop-host.mjs'))
  await mkdir(join(output, 'vendor'), { recursive: true })
  // Profile preflight must work even when the plugin dependency tree is broken.
  await cp(join(root, 'node_modules/js-yaml/dist/js-yaml.mjs'), join(output, 'vendor/js-yaml.mjs'))
  await cp(join(root, 'node_modules/js-yaml/LICENSE'), join(output, 'vendor/js-yaml.LICENSE'))
  // The staging temp directory can be on a different volume than the repo
  // (GitHub Windows runners use C: for temp and D: for the workspace).
  await cp(join(staging, filename), join(output, 'vendor/kode-dsh.tgz'))
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  await writeFile(join(output, 'vendor/kode-dsh.json'), JSON.stringify({ version: pkg.version, commit }, null, 2) + '\n')
  console.log(`built ${relative(process.cwd(), output) || output} (@kode/dsh ${pkg.version}, ${commit.slice(0, 12)})`)
} finally {
  await rm(staging, { recursive: true, force: true })
}
