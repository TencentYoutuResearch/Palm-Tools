import { mount } from 'svelte'
import App from './App.svelte'
import ModelUsageIsland from './lib/ModelUsageIsland.svelte'

// Keep the fatal screen scoped to startup.
function showFatal(msg: string) {
  const root = document.getElementById('app')
  if (!root) return
  root.innerHTML = ''
  const pre = document.createElement('pre')
  pre.style.cssText =
    'color:#f14c4c;background:#1e1e1e;padding:16px;font:12px ui-monospace,Menlo,monospace;white-space:pre-wrap;height:100vh;margin:0;overflow:auto;'
  pre.textContent = '[kode-gui boot fatal]\n' + msg
  root.appendChild(pre)
}

function bootError(e: ErrorEvent) {
  showFatal(`window.error: ${e.message}\n${e.error?.stack ?? ''}`)
}
function bootRejection(e: PromiseRejectionEvent) {
  showFatal(`unhandledrejection: ${String(e.reason)}\n${e.reason?.stack ?? ''}`)
}
window.addEventListener('error', bootError)
window.addEventListener('unhandledrejection', bootRejection)

let app: any = null
try {
  const isModelMonitor = new URLSearchParams(window.location.search).has('model_monitor')
  app = mount(isModelMonitor ? ModelUsageIsland : App, {
    target: document.getElementById('app')!,
  })
  window.removeEventListener('error', bootError)
  window.removeEventListener('unhandledrejection', bootRejection)
  window.addEventListener('error', (e) => console.error('[kode-gui] window.error', e.error ?? e.message))
  window.addEventListener('unhandledrejection', (e) => console.error('[kode-gui] unhandledrejection', e.reason))
} catch (e: any) {
  showFatal(`mount(App) threw:\n${e?.stack ?? String(e)}`)
}

export default app
