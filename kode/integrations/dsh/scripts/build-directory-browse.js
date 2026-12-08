/** Bundle the released MIT directory browser with a distinct composition priority.
 * The UI itself is unchanged. The secondary seat permits the native Finder
 * interaction and the remote browser to coexist in one Host-switching shell.
 */
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
const appRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json'))
const pkg = JSON.parse(await readFile(appRequire.resolve('@deepseek-ai/dsh-client-ui-directory-picker-browse/package.json'), 'utf8'))
let source = await readFile(appRequire.resolve('@deepseek-ai/dsh-client-ui-directory-picker-browse/client'), 'utf8')
source = source.replaceAll('@deepseek-ai/dsh-client-ui-directory-picker-browse', '@kode/dsh-directory-browse')
for (const name of ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow']) {
  const escaped = name.replaceAll('.', '\\.')
  const pattern = new RegExp(`(name:\\s*["'\`]${escaped}["'\`],)`, 'g')
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error(`Unsupported dsh directory browser: slot contract changed for ${name} (matches=${matches.length})`)
  source = source.replace(pattern, '$1priority:20,')
}
await writeFile(new URL('../packages/directory-browse/client.js', import.meta.url), `// Generated from the MIT-licensed @deepseek-ai/dsh-client-ui-directory-picker-browse, ${pkg.version}.\n// Run npm run build:directory-browse.\n` + source)
