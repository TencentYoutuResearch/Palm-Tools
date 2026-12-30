import { fileURLToPath } from 'node:url'
/** Reuse the pinned MIT browser chrome and bind the agent to its native tab occurrence. */
import { createRequire } from 'node:module'
import { readFile, writeFile, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { build, transform } from 'esbuild'
const output = new URL('../packages/browser/client.js', import.meta.url)
const refreshing = process.argv.includes('--refresh-upstream')
const moduleMarker = 'var module = { exports: {} };'
const providerMarker = 'const kodeBrowserPage = (() => { const module = {exports:{}};'

// Regenerate our provider independently of updates to the checked-in DSH chrome.
let source, header
if (refreshing) {
  const appRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json'))
  const upstream = appRequire.resolve('@deepseek-ai/dsh-client-ui-sidebar-browser/client')
  const { version } = appRequire('@deepseek-ai/dsh-client-ui-sidebar-browser/package.json')
  const input = await readFile(upstream, 'utf8')
  source = input.includes(moduleMarker) ? input : (await transform(input)).code
  header = `// Generated from @deepseek-ai/dsh-client-ui-sidebar-browser ${version} (MIT). Run npm run build:browser.\n`
  await copyFile(join(dirname(dirname(upstream)), 'LICENSE'), new URL('../packages/browser/LICENSE.upstream', import.meta.url))
} else {
  const input = await readFile(output, 'utf8')
  const headerEnd = input.indexOf('\n') + 1
  const start = input.indexOf(providerMarker), end = input.indexOf(moduleMarker, start)
  if (start < 0 || end < 0) throw new Error('Checked-in browser chrome is missing its provider markers')
  source = input.slice(headerEnd, start) + input.slice(end)
  header = input.slice(0, headerEnd)
}
const provider = await build({ absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: [fileURLToPath(new URL('../packages/browser/client-provider.js', import.meta.url))], bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', write: false })
function replaceOnce(anchor, replacement) {
  if (source.split(anchor).length !== 2) throw new Error(`Pinned browser provider contract changed: ${anchor}`)
  source = source.replace(anchor, replacement)
}
source = source.replaceAll('@deepseek-ai/dsh-client-ui-sidebar-browser', '@kode/dsh-browser')
if (!source.includes('const registerAgentPage = ')) {
  const pageOptions = 'this.page = options.createPage({'
  replaceOnce(pageOptions, `${pageOptions} tabId: options.tabId, signal: options.signal,`)
  const factory = refreshing ? 'createIframePage' : 'kodeBrowserPage.createBrowserPage'
  replaceOnce(`if (desktop === void 0) installFrames(ctx, () => ${factory});`, `const registerAgentPage = kodeBrowserPage.installSidebarBrowserAgent(ctx, parseBrowserAddress);
			if (desktop === void 0) installFrames(ctx, kodeBrowserPage.createBrowserPageFactory(registerAgentPage));`)
  const createGuest = 'createElectronPage(options, desktop, (signal) => browserWorkspace(scope.workspaces.list, sessionId, signal))'
  replaceOnce(createGuest, `registerAgentPage(sessionId, options, ${createGuest})`)
}
if (!source.includes('kodeBrowserPage.renderPartnerAuthQueue')) {
  replaceOnce(
    '\t\t\t\t\t(0, react_jsx_runtime.jsxs)("div", {\n\t\t\t\t\t\tclassName: Browser_module_css_default.content,',
    '\t\t\t\t\tprops.partnerAuthQueue && kodeBrowserPage.renderPartnerAuthQueue(react, _deepseek_ai_dsh_client_ui_primitives, props.partnerAuthQueue, props.sessionId),\n\t\t\t\t\t(0, react_jsx_runtime.jsxs)("div", {\n\t\t\t\t\t\tclassName: Browser_module_css_default.content,',
  )
  replaceOnce(
    '\t\t\t\t\t\tconst controller = createBrowserControllers(actions, factory(sessionId), (tabId) => openTabs.getSnapshot().some((tab) => tab.sessionId === sessionId && tab.tabId === tabId));\n\t\t\t\t\t\tcontrollers.set(sessionId, controller);\n\t\t\t\t\t\treturn controller;',
    '\t\t\t\t\t\tconst controller = createBrowserControllers(actions, factory(sessionId), (tabId) => openTabs.getSnapshot().some((tab) => tab.sessionId === sessionId && tab.tabId === tabId));\n\t\t\t\t\t\tcontroller.sessionId = sessionId;\n\t\t\t\t\t\tcontroller.partnerAuthQueue = registerAgentPage.partnerAuthQueue;\n\t\t\t\t\t\tcontrollers.set(sessionId, controller);\n\t\t\t\t\t\treturn controller;',
  )
  replaceOnce(
    '\t\t\tconst installFrames = (scope, factory) => {',
    '\t\t\tconst registerAgentPage = kodeBrowserPage.installSidebarBrowserAgent(ctx, parseBrowserAddress);\n\t\t\tconst installFrames = (scope, factory) => {',
  )
  replaceOnce(
    '\t\t\tconst registerAgentPage = kodeBrowserPage.installSidebarBrowserAgent(ctx, parseBrowserAddress);\n\t\t\tif (desktop === void 0) installFrames(ctx, kodeBrowserPage.createBrowserPageFactory(registerAgentPage));',
    '\t\t\tif (desktop === void 0) installFrames(ctx, kodeBrowserPage.createBrowserPageFactory(registerAgentPage));',
  )
}
replaceOnce(moduleMarker, `${providerMarker} const exports = module.exports;\n${provider.outputFiles[0].text}\nreturn module.exports; })();\n${moduleMarker}`)
await writeFile(output, header + source)
