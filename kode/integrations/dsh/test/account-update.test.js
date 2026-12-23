import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { desktopUpdateState } from '../src/desktop-update-contract.mjs'

const source = readFileSync(new URL('../src/agent-client/account-devices.js', import.meta.url), 'utf8')
const styles = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const launcher = source.slice(source.indexOf('  function AccountUpdateButton'), source.indexOf('  function AccountSettingsBody'))

function fixture() {
  const requests = []
  let state
  let cleanup
  const window = new EventTarget()
  window.kodeHost = { request: action => requests.push(action) }
  const scope = vm.createContext({
    window, setInterval, clearInterval, normalizeDesktopUpdate: desktopUpdateState,
    useEffect: effect => { cleanup ??= effect() },
    useState: initial => [initial === null ? state : initial, value => { state = value }],
    h: (type, props, ...children) => ({ type, props, children }),
    kodeT: (label, params = {}) => label.replace(/\{(\w+)\}/g, (_, key) => params[key]),
    useKodeAccount: () => ({ status: {} }),
    isKodeAccountSignedIn: () => false,
    kodeAccountDisplayName: () => '',
    kodeSyncStateLabel: () => ({}),
    useAccountDevices: () => ({ devices: [] }),
    Menu: 'Menu',
    IconSettingsOutlineRegular: 'settings',
    IconUsersOutlineRegular: 'users',
    IconLoadingOutlineRegular: 'loading',
    IconRefreshOutlineRegular: 'refresh',
    IconDownloadOutlineRegular: 'download',
  })
  vm.runInContext(launcher, scope)
  return {
    requests,
    render: wide => {
      const node = scope.KodeAccountLauncher({ wide })
      const [ , menu, update ] = node.children
      assert.equal(menu.props.anchor.props.className, 'kode-account-trigger')
      return { node, badge: update.type({}) }
    },
    settings: () => scope.AccountUpdateButton({ expanded: true }),
    update: detail => window.dispatchEvent(new CustomEvent('kode-host', {
      detail: { type: 'kode-app-update', ...detail },
    })),
    dispose: () => cleanup?.(),
  }
}

test('account launcher shows the update to the right and offers retry after a check error', t => {
  const ui = fixture()
  t.after(ui.dispose)
  assert.equal(ui.render(true).badge, null)
  assert.deepEqual(ui.requests, ['app-update-state'])
  ui.update({ phase: 'idle', update: null, error: 'HTTP 403' })
  const retry = ui.render(true).badge
  assert.match(retry.props['aria-label'], /HTTP 403/)
  retry.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-check')
  ui.update({ phase: 'idle', update: { version: '2.0.0', manual: true, manualReason: 'unsigned-installation' } })
  assert.match(ui.render(true).badge.props.title, /仅下载.*未启用签名更新/)
  ui.update({ phase: 'idle', update: { version: '2.0.0' } })
  const { badge, node } = ui.render(false)
  assert.equal(node.props['data-collapsed'], true)
  assert.match(styles, /\.kode-account-launcher\[data-collapsed="true"\] \.kode-account-update\{/)
  assert.match(badge.props['aria-label'], /2\.0\.0/)
  assert.equal(badge.props.disabled, false)
  badge.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-install')
})

test('account update renders download progress, disables installation and offers restart', t => {
  const ui = fixture()
  t.after(ui.dispose)
  ui.render(true)
  const update = { version: '2.0.0' }
  ui.update({ update, phase: 'downloading', downloaded: 20, contentLength: 80 })
  let { badge } = ui.render(true)
  assert.equal(badge.props.disabled, true)
  assert.equal(badge.props.style['--kode-update-progress'], '25%')
  assert.match(badge.props['aria-label'], /25%/)
  ui.update({ update, phase: 'installing' })
  assert.equal(ui.render(true).badge.props.disabled, true)
  ui.update({ update, phase: 'installed' })
  ;({ badge } = ui.render(true))
  assert.equal(badge.props.disabled, false)
  badge.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-restart')
  ui.update({ update, phase: 'idle', error: 'network timeout' })
  assert.match(ui.render(true).badge.props.title, /network timeout/)
})

test('account update settings show the installed version and offer check and beta controls', t => {
  const ui = fixture()
  t.after(ui.dispose)
  ui.settings()
  ui.update({ phase: 'idle', currentVersion: '1.0.0', error: 'offline', beta: false })
  const [version, status, check, , beta] = ui.settings().children
  assert.equal(version.children[0], 'Kode 1.0.0')
  assert.equal(status.props.role, 'alert')
  assert.match(status.children[0], /offline/)
  check.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-check')
  beta.children[0].props.onChange({ currentTarget: { checked: true } })
  assert.equal(ui.requests.at(-1), 'app-update-beta-on')
})
