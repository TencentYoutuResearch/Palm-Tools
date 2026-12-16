import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const SETTINGS_UI = { SettingsTitle: 'SettingsTitle', SettingsTag: 'SettingsTag', IconDatabaseOutlineRegular: 'database', IconSkillOutlineRegular: 'skill', IconLinkOutlineRegular: 'link', IconGaugeOutlineRegular: 'gauge', IconInfoOutlineRegular: 'info', IconRemoteConnectionOutlineRegular: 'remote', IconPersonalizationOutlineRegular: 'personalization', IconPluginPinwheelOutlineRegular: 'plugin', IconClockOutlineRegular: 'clock', IconAgentPresetOutlineRegular: 'agent-preset', IconSlidersTwoOutlineRegular: 'sliders-two', IconChecklistOutlineRegular: 'checklist', IconHubOutlineRegular: 'hub', LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar', SkeletonRows: 'SkeletonRows' }
function fixture(open = () => {}) {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
  const scope = {
    h, React: { Fragment: 'fragment', useRef: value => ({ current: value }) },
    useState: value => [typeof value === 'function' ? value() : value, () => {}], useEffect(fn) { fn() },
    transport: { current: 'local' }, requestedServiceHost: undefined, requestedSettingsSection: undefined,
    devicesSnapshot: {}, kodeEmbedded: () => false, glyph: () => 'terminal', TERMINAL_GLYPH: '',
    window: { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} }, CustomEvent: class {}, requestAnimationFrame() {},
    AccountSettingsBody: 'account', WorktreeSettings: 'worktrees', SessionBehaviorSettings: 'behavior', DelegationSettingsBody: 'delegation',
    NotificationSettingsBody: 'notifications', InterfaceSettingsBody: 'appearance', HubSettings: 'hub', AgentSettingsBody: 'agents', PersonalizationSettings: 'personalization', PowerSettings: 'power',
    useProjectHosts: () => ({ data: { current: 'local', hosts: [{ id: 'local', name: 'This computer' }, { id: 'worker', name: 'Worker' }] } }),
    useIntegrationSettings: () => ({ data: null, busy: false, error: 'Missing API', recoveryNeeded: true }),
    Button: 'button', Failure: 'failure', SelectField: 'select', RemoteComputerIcon: 'icon', IconPlusOutlineRegular: 'plus', IconAgentPresetOutlineRegular: 'agent-icon', IconWarningOutlineRegular: 'warning', IconCheckOutlineRegular: 'check', IconLoadingOutlineRegular: 'loading',
    RemoteHostForm: 'form', ServiceRecovery: 'recovery', ...SETTINGS_UI,
  }
  vm.createContext(scope)
  vm.runInContext(source.slice(source.indexOf('  function openSettings('), source.indexOf('  let requestedProfile')), scope)
  vm.runInContext(source.slice(source.indexOf('  function ServiceRecoveryLink('), source.indexOf('  function MobilePairingInvite(')), scope)
  vm.runInContext(source.slice(source.indexOf('  function SshSettings('), source.indexOf('  let workspaceSnapshot')), scope)
  vm.runInContext(source.slice(source.indexOf('  const settingsSections ='), source.indexOf('  function AgentSettingsBody')), scope)
  const slots = { entries: () => [{ store: { create: () => ({ actions: { openSection: open } }) } }] }
  return { scope, slots }
}
const nodes = tree => [tree, ...tree.children.filter(child => child && typeof child === 'object').flatMap(nodes)]

test('only embedded Kode settings offer the terminal switch and dismiss before handing off the active local session', () => {
  const { scope, slots } = fixture()
  const events = []
  const byId = { idle: {}, shown: { retainedBy: { mainView: 1 } } }
  const sessions = { list: { getSnapshot: () => ({ byId }) } }
  const render = () => nodes(scope.KodeSettings({ slots, sessions, close: () => events.push('closed') }))
  const switches = () => render().filter(node => node.props['data-kode-switch-mode'] === 'tui')
  assert.equal(switches().length, 0)
  scope.kodeEmbedded = () => true
  scope.window.kodeHost = { request: (action, params) => events.push(params ? [action, { ...params }] : action) }
  const cards = render().filter(node => node.props['data-kode-work-mode'] === 'dsh')
  assert.equal(cards.length, 1)
  assert.match(JSON.stringify(cards[0]), /工作模式.*当前为 DSH 对话模式.*切换到 TUI/)
  const [button] = switches()
  assert.equal(switches().length, 1)
  button.props.onClick()
  assert.deepEqual(events, ['closed', ['switch-view', { to: 'tui', session: 'shown' }]])
  scope.transport.current = 'worker'
  button.props.onClick()
  scope.transport.current = 'local'
  scope.devicesSnapshot.activeDeviceId = 'mobile'
  button.props.onClick()
  scope.devicesSnapshot.activeDeviceId = null
  delete byId.shown
  button.props.onClick()
  assert.deepEqual(events.slice(2), ['closed', 'leave', 'closed', 'leave', 'closed', 'leave'])
})

test('service recovery navigation selects the failing Host without switching the workspace', () => {
  const opened = [], { scope, slots } = fixture(id => opened.push(id))
  nodes(scope.ServiceRecoveryLink({ host: 'worker', slots })).find(node => node.type === 'button').props.onClick()
  assert.deepEqual(opened, ['agent-presets'])
  const page = scope.KodeSettings({ slots })
  const hostStatus = nodes(page).find(node => node.type === scope.HostServiceStatus)
  const power = nodes(page).find(node => node.type === 'power')
  const ssh = nodes(page).find(node => node.type === scope.SshSettings)
  assert.equal(hostStatus.props.host, 'worker')
  assert.equal(hostStatus.props.bare, true)
  assert.equal(power.props.host, 'worker')
  assert.equal(power.props.bare, true)
  assert.equal(ssh.props.host, 'worker')
  for (const [section, type, expectedHost] of [
    ['agents', 'agents', undefined],
    ['interface', 'agents', undefined],
    ['integrations', scope.IntegrationSettingsBody, 'local'],
    ['delegation', 'delegation', undefined],
    ['worktrees', scope.WorktreeSettings, 'local'],
    ['mobile', scope.MobileSettingsBody, 'local'],
    ['behavior', scope.SessionBehaviorSettings, 'local'],
    ['notifications', 'notifications', undefined],
    ['personalization', 'personalization', undefined],
    ['appearance', 'personalization', undefined],
  ]) {
    scope.requestedServiceHost = 'worker'; scope.requestedSettingsSection = section
    const scoped = scope.KodeSettings({ slots })
    const body = nodes(scoped).find(node => node.type === type)
    assert.ok(body, `${section} mounts ${String(type)}`)
    assert.equal(body.props.host ?? body.props.settingsHost, expectedHost)
    const hostSelector = nodes(scoped).filter(node => node.type === 'select' && node.props.label === '配置主机')
    assert.equal(hostSelector.length, 0, 'configuration has no Host selector')
    if (section === 'agents' || section === 'interface') assert.equal(body.props.executionHosts[1].id, 'worker', 'SSH hosts are available for CLI checks')
    assert.equal(nodes(scoped).filter(node => node.type === 'section' && String(node.props?.id ?? '').startsWith('kode-settings-')).length, 1, 'only the active settings panel mounts')
    const content = typeof body.type === 'function' ? nodes(body.type(body.props)) : nodes(scoped)
    const groupHeading = { integrations: '会话协作与记忆', mobile: '手机配对' }[section]
    if (groupHeading) assert.ok(content.some(node => node.type === 'SettingsTitle' && node.children.includes(groupHeading)))
  }
  // Verify resolveSettingsSection backward-compatible mapping table
  for (const [input, expected] of [
    [undefined, 'account'], ['account', 'account'], ['devices', 'account'], ['mobile', 'account'], ['ssh', 'account'],
    ['agents', 'agents'], ['interface', 'agents'],
    ['collab', 'collab'], ['delegation', 'collab'], ['integrations', 'collab'], ['worktrees', 'collab'],
    ['sessions', 'sessions'], ['behavior', 'sessions'], ['notifications', 'sessions'],
    ['personalization', 'personalization'], ['appearance', 'personalization'],
  ]) {
    assert.equal(scope.resolveSettingsSection(input), expected, `resolveSettingsSection(${String(input)}) -> ${expected}`)
  }
  assert.equal(scope.transport.current, 'local')
  assert.equal(scope.requestedServiceHost, undefined, 'consume the navigation target once')
  scope.requestedSettingsSection = 'agents'
  assert.equal(nodes(scope.KodeSettings({ slots })).find(node => node.type === 'agents').props.host, undefined)
})

test('failed navigation cannot leave a stale service Host for a later settings visit', () => {
  const { scope, slots } = fixture(() => { throw new Error('Settings not ready') })
  nodes(scope.ServiceRecoveryLink({ host: 'worker', slots })).find(node => node.type === 'button').props.onClick()
  assert.equal(scope.requestedServiceHost, undefined)
})

test('integration and mobile errors link to service management instead of offering restart actions', () => {
  const { scope, slots } = fixture()
  for (const component of [scope.IntegrationSettingsBody, scope.MobileSettingsBody]) {
    const tree = nodes(component({ host: 'worker', slots }))
    assert.equal(tree.filter(node => node.type === scope.ServiceRecoveryLink).length, 1)
    assert.equal(tree.find(node => node.type === scope.ServiceRecoveryLink).props.host, 'worker')
    assert.equal(tree.some(node => node.type === 'recovery'), false)
  }
  assert.equal(nodes(scope.HostServiceStatus({ host: 'local' })).find(node => node.type === 'recovery').props.host, 'local')
})
