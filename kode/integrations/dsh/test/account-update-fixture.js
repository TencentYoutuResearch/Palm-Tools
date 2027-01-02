import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { desktopUpdateState } from '../src/desktop-update-contract.mjs'

const source = readFileSync(new URL('../src/agent-client/account-devices.js', import.meta.url), 'utf8')
const launcher = source.slice(source.indexOf('  function AccountUpdateButton'), source.indexOf('  function AccountSettingsBody'))
const accountErrorStart = source.indexOf('  function AccountError(')
const accountErrorSource = source.slice(accountErrorStart, source.indexOf('\n  }', accountErrorStart) + 4)

export function fixture(opts = {}) {
  const requests = []
  const selectedPanels = []
  let settingsOpened = 0
  let actionCount = opts.actionCount ?? 0
  let activePanelId = opts.activePanelId ?? null
  let state
  let cleanup
  const window = new EventTarget()
  window.kodeHost = { request: action => requests.push(action) }
  const layoutService = {
    panelInfo: {
      subscribe: () => () => {},
      getSnapshot: () => ({ activePanelId }),
    },
    selectPanel: id => { activePanelId = id; selectedPanels.push(id) },
  }
  const scope = vm.createContext({
    window, setInterval, clearInterval, normalizeDesktopUpdate: desktopUpdateState,
    useEffect: effect => { cleanup ??= effect() },
    useState: initial => [initial === null ? state : initial, value => { state = value }],
    useSyncExternalStore: (_sub, snap) => snap(),
    h: (type, props, ...children) => (type === scope.AccountError ? type(props ?? {}) : { type, props, children }),
    kodeT: (label, params = {}) => label.replace(/\{(\w+)\}/g, (_, key) => params[key]),
    useKodeAccount: () => ({ status: {} }),
    isKodeAccountSignedIn: () => false,
    kodeAccountDisplayName: () => '',
    kodeSyncStateLabel: () => ({}),
    useAccountDevices: () => ({ devices: [] }),
    useActivity: () => ({ data: { summary: { actionCount } } }),
    activityIcon: size => ({ type: 'activity-svg', props: { size }, children: [] }),
    avatarContext: { get: name => (name === 'layout' ? layoutService : null) },
    openSettings: () => { settingsOpened += 1 },
    Menu: 'Menu',
    Button: 'Button', Switch: 'Switch', Tag: 'Tag', SettingsTitle: 'SettingsTitle', SettingsTag: 'SettingsTag',
    IconCheckCircleOutlineRegular: 'success', IconWarningOutlineRegular: 'warning',
    IconSettingsOutlineRegular: 'settings',
    IconUsersOutlineRegular: 'users',
    IconLoadingOutlineRegular: 'loading',
    IconRefreshOutlineRegular: 'refresh',
    IconDownloadOutlineRegular: 'download',
  })
  vm.runInContext(`${accountErrorSource}\n${launcher}`, scope)
  return {
    requests,
    selectedPanels,
    get settingsOpened() { return settingsOpened },
    setActionCount: next => { actionCount = next },
    setActivePanelId: next => { activePanelId = next },
    render: wide => {
      const node = scope.KodeAccountLauncher({ wide })
      const [ , menu, update, quickActions ] = node.children
      assert.equal(menu.props.anchor.props.className, 'kode-account-trigger')
      return { node, menu, badge: update.type(update.props), quickActions }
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
