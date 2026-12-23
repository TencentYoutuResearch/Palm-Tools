import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { desktopUpdateState } from '../src/desktop-update-contract.mjs'

const source = readFileSync(new URL('../src/agent-client/account-devices.js', import.meta.url), 'utf8')
const launcher = source.slice(source.indexOf('  function AccountUpdateButton'), source.indexOf('  function AccountSettingsBody'))

export function fixture() {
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
    Button: 'Button', SettingsTitle: 'SettingsTitle', SettingsTag: 'SettingsTag',
    IconCheckCircleOutlineRegular: 'success', IconWarningOutlineRegular: 'warning',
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

export function findUpdateNode(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children) {
    const found = findUpdateNode(child, predicate)
    if (found) return found
  }
}
