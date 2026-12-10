import { readFile } from 'node:fs/promises'

// The DSH loader supplies React through its plugin scope. Inline the same
// browser module and CSS Vite imports for the standalone Tauri window.
export async function readWorkbenchUi() {
  const read = file => readFile(new URL('../packages/chat/' + file, import.meta.url), 'utf8')
  const [history, island, css, bindings] = await Promise.all(['usage-island-history.js', 'usage-island.js', 'usage-island.css', 'workbench-ui.js'].map(read))
  return [history.replace(/^export /gm, ''), island.replace(/^import .* from '\.\/usage-island-history\.js'\n/m, '').replace(/^export /gm, ''), 'const usageIslandStyle = ' + JSON.stringify(css), bindings].join('\n')
}
