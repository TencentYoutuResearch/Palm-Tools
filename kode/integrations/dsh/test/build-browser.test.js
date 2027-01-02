import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('browser build regenerates CRLF chrome with the same output as LF chrome', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-build-browser-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = new URL('../', import.meta.url)
  await mkdir(join(root, 'scripts'))
  await cp(new URL('package.json', project), join(root, 'package.json'))
  const script = join(root, 'scripts/build-browser.js')
  await cp(new URL('scripts/build-browser.js', project), script)
  await cp(new URL('packages/browser/', project), join(root, 'packages/browser'), { recursive: true })
  await symlink(fileURLToPath(new URL('node_modules/', project)), join(root, 'node_modules'), 'junction')

  const client = join(root, 'packages/browser/client.js')
  const source = (await readFile(client, 'utf8')).replaceAll('\r\n', '\n')
  await writeFile(client, source)
  execFileSync(process.execPath, [script])
  const expected = await readFile(client, 'utf8')
  assert.match(expected, /@media\(prefers-reduced-transparency:reduce\)/)
  assert.ok(expected.includes('"$$typeof"'), 'build-browser must preserve "$$typeof" without String.prototype.replace $$ collapsing')
  assert.ok(!expected.includes('"$typeof"'), 'build-browser must not collapse "$$typeof" into "$typeof"')

  await writeFile(client, source.replaceAll('\n', '\r\n'))
  execFileSync(process.execPath, [script])
  assert.ok((await readFile(client, 'utf8')) === expected, 'CRLF and LF inputs must produce identical output')
})
