import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'

// Both packers stage a whitelisted copy before `npm pack`: the source builder writes the
// Client there and the tarball can only ship what staging kept, so a shipped
// directory that staging drops starves the build or silently leaves the package.
test('pack staging keeps every directory the package ships', async () => {
  const { files } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const shipped = new Set()
  for (const file of files) {
    // lib/ is the generated output, written after staging.
    const root = file.split('/')[0]
    if (root !== 'lib' && (await stat(new URL(`../${root}`, import.meta.url))).isDirectory()) shipped.add(root)
  }
  for (const script of ['build-bundle.js', 'build-kode-extension.js']) {
    const source = await readFile(new URL(`../scripts/${script}`, import.meta.url), 'utf8')
    assert.ok(source.includes("await buildAgentClient(join(packageRoot, 'lib'))"), script)
    assert.ok(source.includes("'pack', '--ignore-scripts'"), script)
    const [list] = source.match(/new Set\(\[([^\]]*)\]\)/)
    const staged = list.match(/'[^']+'/g)
    assert.deepEqual([...shipped].filter(root => !staged.includes(`'${root}'`)), [], `${script} staging drops`)
  }
})
