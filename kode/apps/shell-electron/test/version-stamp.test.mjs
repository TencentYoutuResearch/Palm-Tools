import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('release tag stamps all desktop manifests and both Electron lockfile versions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-stamp-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = ['apps/gui/package.json', 'apps/gui/src-tauri/tauri.conf.json', 'apps/shell-electron/package.json', 'apps/shell-electron/package-lock.json']
  for (const file of files) {
    const path = join(root, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({ version: '0.2.2-dev', ...(file.endsWith('lock.json') ? { packages: { '': { version: '0.2.2-dev' }, dependency: { version: '1.2.3' } } } : {}) }))
  }
  await mkdir(join(root, 'deploy'))
  await writeFile(join(root, 'Cargo.toml'), '[workspace.package]\nversion = "0.2.2-dev"\n[workspace.dependencies]\nother = { version = "1.2.3" }\n')
  const script = join(root, 'deploy/stamp-desktop-version.mjs')
  await cp(fileURLToPath(new URL('../../../deploy/stamp-desktop-version.mjs', import.meta.url)), script)
  execFileSync(process.execPath, [script, 'v0.3.1-beta.1'])
  assert.match(await readFile(join(root, 'Cargo.toml'), 'utf8'), /version = "0\.3\.1-beta\.1"/)
  assert.match(await readFile(join(root, 'Cargo.toml'), 'utf8'), /other = \{ version = "1\.2\.3" \}/)
  for (const file of files) {
    const json = JSON.parse(await readFile(join(root, file), 'utf8'))
    assert.equal(json.version, '0.3.1-beta.1')
    if (json.packages) {
      assert.equal(json.packages[''].version, json.version)
      assert.equal(json.packages.dependency.version, '1.2.3')
    }
  }
})
