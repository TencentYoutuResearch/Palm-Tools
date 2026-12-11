// Shared desktop version stamping for both release platforms.
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tag = process.argv[2] ?? process.env.RELEASE_VERSION
const version = tag?.replace(/^v/, '')
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error('Expected a semver release tag (e.g. v0.2.3)')
}
const cargoPath = resolve(root, 'Cargo.toml')
const cargo = await readFile(cargoPath, 'utf8')
const workspaceVersion = /(\[workspace\.package\][\s\S]*?^version = ")[^"]+(")/m
if (!workspaceVersion.test(cargo)) throw new Error('Could not locate Cargo workspace version')
await writeFile(cargoPath, cargo.replace(workspaceVersion, (_, prefix, suffix) => prefix + version + suffix))
for (const file of [
  'apps/gui/package.json',
  'apps/gui/src-tauri/tauri.conf.json',
  'apps/shell-electron/package.json',
  'apps/shell-electron/package-lock.json',
]) {
  const path = resolve(root, file)
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.version = version
  if (file.endsWith('package-lock.json')) {
    if (!data.packages?.['']) throw new Error('Electron lockfile root package is missing')
    data.packages[''].version = version
  }
  await writeFile(path, JSON.stringify(data, null, 2) + '\n')
}
console.log('Stamped desktop version:', version)
