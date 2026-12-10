/** Expose the released MIT directory.browser.web factory on directoryFlow slots
 * at a secondary priority (20), so remote Hosts that disable the adaptive
 * directory-picker row still serve the in-app directory browser without
 * overriding local native pickers.
 */
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
const appRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json'))
const pkg = JSON.parse(await readFile(appRequire.resolve('@deepseek-ai/dsh-client-ui-directory-picker-browse/package.json'), 'utf8'))
const upstream = await readFile(appRequire.resolve('@deepseek-ai/dsh-client-ui-directory-picker-browse/client'), 'utf8')
if (!upstream.includes('directory.browser.web')) {
  throw new Error('Unsupported dsh directory browser: expected directory.browser.web factory registration')
}
const source = `// Generated against @deepseek-ai/dsh-client-ui-directory-picker-browse ${pkg.version}.
// Run npm run build:directory-browse.
window.__ModuleLoader__.load({
  id: '@kode/dsh-directory-browse',
  factory: () => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    function BrowseDirectoryOutlet({ open, busy, onPicked, onCancel, onError, renderFactorySlot }) {
      if (typeof renderFactorySlot !== 'function') return null
      return renderFactorySlot('directory.browser.web', { open, busy, onPicked, onCancel, onError }, { fallback: null })
    }
    const inject = ['slots']
    function apply(ctx) {
      for (const name of ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow']) {
        ctx.slots.inject(name, () => ctx.slots.register({ name, priority: 20 }, BrowseDirectoryOutlet))
      }
    }
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
`
await writeFile(new URL('../packages/directory-browse/client.js', import.meta.url), source)
