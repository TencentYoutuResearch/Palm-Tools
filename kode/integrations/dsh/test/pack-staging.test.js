import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentClient, stageAgentClient } from '../scripts/build-agent-client.js'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'

test('pack staging keeps every directory the package ships', async () => {
  const { files } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const shipped = new Set()
  for (const file of files) {
    // lib/ is the prepack output, copied separately by stageAgentClient.
    const root = file.split('/')[0]
    if (root !== 'lib' && (await stat(new URL(`../${root}`, import.meta.url))).isDirectory()) shipped.add(root)
  }
  for (const script of ['build-bundle.js', 'build-kode-extension.js']) {
    const source = await readFile(new URL(`../scripts/${script}`, import.meta.url), 'utf8')
    assert.match(source, /await buildAgentClient\(\)[\s\S]*await stageAgentClient\(packageRoot,/)
    const [list] = source.match(/new Set\(\[([^\]]*)\]\)/)
    const staged = list.match(/'[^']+'/g)
    assert.deepEqual([...shipped].filter(root => !staged.includes(`'${root}'`)), [], `${script} staging drops`)
  }
})

test('npm pack ships the prebuilt client without staging dependencies or build scripts', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'kode-pack-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  await buildAgentClient()
  await stageAgentClient(cwd, manifest)
  assert.equal(manifest.scripts.prepack, undefined)
  await writeFile(join(cwd, 'package.json'), JSON.stringify(manifest))
  await assert.rejects(stat(join(cwd, 'node_modules')), { code: 'ENOENT' })

  const npm = process.env.npm_execpath
  const [packed] = JSON.parse(execFileSync(npm ? process.execPath : 'npm',
    [...(npm ? [npm] : []), 'pack', '--json', '--ignore-scripts=false'], { cwd, encoding: 'utf8' }))
  const client = execFileSync('tar', ['-xOf', packed.filename, 'package/lib/agent-client.js'],
    { cwd, maxBuffer: 16 * 1024 * 1024 })
  assert.deepEqual(client, await readFile(new URL('../lib/agent-client.js', import.meta.url)))
})
