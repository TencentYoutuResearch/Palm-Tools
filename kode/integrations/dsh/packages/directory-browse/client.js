// Generated against @deepseek-ai/dsh-client-ui-directory-picker-browse 0.2.3-alpha.4.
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
