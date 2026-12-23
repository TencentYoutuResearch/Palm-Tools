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
      return { node, menu, badge: update.type(update.props) }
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
  assert.equal(retry.props['data-update-state'], 'error')
  retry.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-check')
  ui.update({ phase: 'idle', update: { version: '2.0.0', manual: true, manualReason: 'unsigned-installation' } })
  assert.match(ui.render(true).badge.props.title, /仅下载.*未启用签名更新/)
  ui.update({ phase: 'idle', update: { version: '2.0.0' } })
  const { badge, node } = ui.render(false)
  assert.equal(node.props['data-collapsed'], true)
  assert.match(styles, /\.kode-account-launcher\[data-collapsed="true"\] \.kode-account-update\{/)
  assert.match(badge.props['aria-label'], /2\.0\.0/)
  assert.equal(badge.props['data-update-state'], 'available')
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
  assert.equal(badge.props['data-update-state'], 'busy')
  assert.equal(badge.props.style['--kode-update-progress'], '25%')
  assert.match(badge.props['aria-label'], /25%/)
  ui.update({ update, phase: 'installing' })
  assert.equal(ui.render(true).badge.props.disabled, true)
  ui.update({ update, phase: 'installed' })
  ;({ badge } = ui.render(true))
  assert.equal(badge.props['data-update-state'], 'ready')
  assert.equal(badge.props.disabled, false)
  badge.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-restart')
  ui.update({ update, phase: 'idle', error: 'network timeout' })
  const error = ui.render(true).badge
  assert.equal(error.props['data-update-state'], 'error')
  assert.match(error.props.title, /network timeout/)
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

test('collapsed rail hides the idle update button but keeps a manual check in the menu', t => {
  const ui = fixture()
  t.after(ui.dispose)
  assert.equal(ui.render(true).badge, null)
  ui.update({ phase: 'idle', currentVersion: '1.2.3', checked: true })
  const wide = ui.render(true)
  assert.equal(wide.badge.props['data-update-state'], 'idle')
  assert.equal(wide.node.props['data-collapsed'], false)
  const collapsed = ui.render(false)
  assert.equal(collapsed.node.props['data-collapsed'], true)
  assert.equal(collapsed.badge, null, 'idle state occupies no second row in the rail')
  assert.equal(collapsed.menu.props.portal, true)
  assert.equal(collapsed.menu.props.anchor.props.title, wide.menu.props.anchor.props['aria-label'])
  assert.equal(wide.menu.props.anchor.props.title, undefined)
  const check = collapsed.menu.props.items.at(-1)
  assert.equal(check.id, 'check-updates')
  assert.equal(check.label, '检查更新')
  collapsed.menu.props.onSelect('check-updates')
  assert.equal(ui.requests.at(-1), 'app-update-check')
})

test('semantic update states drive the collapsed control', t => {
  const ui = fixture()
  t.after(ui.dispose)
  ui.render(true)
  const states = [
    [{ phase: 'idle', checked: true }, null],
    [{ phase: 'idle', update: { version: '2.0.0' } }, 'available'],
    [{ phase: 'checking' }, 'busy'],
    [{ phase: 'downloading', update: { version: '2.0.0' }, downloaded: 10, contentLength: 100 }, 'busy'],
    [{ phase: 'installed', update: { version: '2.0.0' } }, 'ready'],
    [{ phase: 'idle', error: 'offline' }, 'error'],
  ]
  for (const [detail, expected] of states) {
    ui.update(detail)
    const { badge } = ui.render(false)
    assert.equal(badge?.props['data-update-state'] ?? null, expected, JSON.stringify(detail))
    if (expected === 'busy') assert.equal(badge.props.disabled, true)
    if (expected === 'error') {
      assert.match(badge.props.title, /offline/)
      badge.props.onClick()
      assert.equal(ui.requests.at(-1), 'app-update-check')
    }
  }
})

test('collapsed rail CSS is a 36px vertical stack without the horizontal overflow patch', () => {
  assert.doesNotMatch(styles, /width:max\(100%,46px\)/)
  assert.doesNotMatch(styles, /width:18px;height:24px/)
  assert.doesNotMatch(styles, /--dsw-alias-bg-layer2\b/)
  assert.doesNotMatch(styles, /--dsw-alias-bg-layer1\b/)
  assert.doesNotMatch(styles, /\.kode-account-update\{[^}]*--dsw-alias-brand-primary/)
  assert.match(styles, /\.kode-account-launcher\[data-collapsed="true"\]\{[^}]*flex-direction:column-reverse;align-items:center;gap:4px;width:36px;[^}]*margin-inline:0;padding:0\}/)
  assert.match(styles, /\.kode-account-launcher\[data-collapsed="true"\] \.kode-account-update\{width:32px;height:32px\}/)
  assert.match(styles, /\.kode-account-trigger\[data-collapsed="true"\]\{[^}]*width:36px;height:36px/)
  assert.match(styles, /\.kode-account-avatar>.kode-account-dot\{[^}]*z-index:2;border:0;box-shadow:0 0 0 1\.5px var\(--dsw-specific-sidebar-fill,var\(--dsw-alias-bg-layer-1\)\)/)
  for (const state of ['available', 'ready', 'error']) {
    assert.match(styles, new RegExp(`\\.kode-account-update\\[data-update-state="${state}"\\]\\{--kode-upd-color:`))
  }
  assert.match(styles, /\.kode-account-update\[data-update-state="busy"\]::after\{/)
  assert.match(styles, /\.kode-account-update:not\(\[data-update-state="idle"\]\)\{[^}]*14%,transparent\)[^}]*36%,transparent\)/)
  assert.match(styles, /@media\(prefers-reduced-motion:no-preference\)\{\.kode-account-update\[data-update-state="busy"\]>:is\(svg,\.ic\)\{animation:/)
})
