import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const SETTINGS_UI = { SettingsTitle: 'SettingsTitle', SettingsTag: 'SettingsTag', IconDatabaseOutlineRegular: 'database', IconSkillOutlineRegular: 'skill', IconLinkOutlineRegular: 'link', IconGaugeOutlineRegular: 'gauge', IconInfoOutlineRegular: 'info', IconRemoteConnectionOutlineRegular: 'remote', IconPersonalizationOutlineRegular: 'personalization', IconPluginPinwheelOutlineRegular: 'plugin', IconClockOutlineRegular: 'clock', IconAgentPresetOutlineRegular: 'agent-preset', IconSlidersTwoOutlineRegular: 'sliders-two', IconChecklistOutlineRegular: 'checklist', IconHubOutlineRegular: 'hub', IconShieldOutlineMedium: 'shield-medium', IconAgentPresetOutlineMedium: 'agent-preset-medium', IconHubOutlineMedium: 'hub-medium', IconNewChatOutlineMedium: 'new-chat-medium', IconSparkleMedium: 'sparkle-medium', MemoryNavIcon: 'memory-nav-icon', LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar', SkeletonRows: 'SkeletonRows' }
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
function fixture(open = () => {}) {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
  const listeners = new Map()
  const scope = {
    h, kodeT, React: { Fragment: 'fragment', useRef: value => ({ current: value }) },
    useState: value => [typeof value === 'function' ? value() : value, () => {}], useEffect(fn) { fn() },
    transport: { current: 'local' }, requestedServiceHost: undefined, requestedSettingsSection: undefined,
    devicesSnapshot: {}, kodeEmbedded: () => false, glyph: () => 'terminal', TERMINAL_GLYPH: '',
    window: {
      dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event) },
      addEventListener(type, fn) { const set = listeners.get(type) ?? new Set(); set.add(fn); listeners.set(type, set) },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    },
    CustomEvent: class { constructor(type) { this.type = type } }, requestAnimationFrame() {},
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

test('only embedded Kode account settings render the work-mode card below the section title and dismiss before handing off the active local session', () => {
  const { scope, slots } = fixture()
  const events = []
  const byId = { idle: {}, shown: { retainedBy: { mainView: 1 } } }
  const sessions = { list: { getSnapshot: () => ({ byId }) } }
  const props = () => ({ slots, sessions, close: () => events.push('closed') })
  const nonAccountComponents = [
    scope.KodeAgentsSettings,
    scope.KodeCollabSettings,
    scope.KodeWorktreesSettings,
    scope.KodeMemorySettings,
    scope.KodeSessionsSettings,
    scope.KodePersonalizationSettings,
  ]
  for (const component of [scope.KodeSettings, scope.KodeAccountSettings, ...nonAccountComponents]) {
    const all = nodes(component(props()))
    assert.equal(all.filter(node => node.props['data-kode-work-mode'] === 'dsh').length, 0)
    assert.equal(all.filter(node => node.props['data-kode-switch-mode'] === 'tui').length, 0)
    assert.equal(all.filter(node => node.props['aria-label'] === '工作模式').length, 0)
  }

  scope.kodeEmbedded = () => true
  scope.window.kodeHost = { request: (action, params) => events.push(params ? [action, { ...params }] : action) }

  let button
  for (const component of [scope.KodeSettings, scope.KodeAccountSettings]) {
    const tree = component(props())
    assert.equal(
      tree.children.some(child => child && typeof child === 'object' && child.props?.['data-kode-work-mode'] === 'dsh'),
      false,
      'work-mode card must not render outside #kode-settings-account above the page heading',
    )
    const all = nodes(tree)
    const cards = all.filter(node => node.props['data-kode-work-mode'] === 'dsh')
    const switches = all.filter(node => node.props['data-kode-switch-mode'] === 'tui')
    assert.equal(cards.length, 1)
    assert.equal(switches.length, 1)
    assert.match(JSON.stringify(cards[0]), /工作模式.*当前为 DSH 对话模式.*切换到 TUI/)

    const accountSection = all.find(node => node.type === 'section' && node.props.id === 'kode-settings-account')
    assert.ok(accountSection, 'account section wrapper renders')
    const sectionNodes = nodes(accountSection)
    assert.ok(sectionNodes.includes(cards[0]), 'work-mode card lives inside section#kode-settings-account')
    const heading = sectionNodes.find(node => node.type === 'h2' && node.props.className === 'kode-settings-section-title')
    const serviceGroup = sectionNodes.find(node => node.type === 'section' && node.props.className === 'kode-settings-group' && node.props['aria-label'] === '服务与电源')
    const workModeGroup = sectionNodes.find(node => node.type === 'section' && node.props.className === 'kode-settings-group' && node.props['aria-label'] === '工作模式')
    const ssh = sectionNodes.find(node => node.type === scope.SshSettings)
    assert.ok(heading && serviceGroup && workModeGroup && ssh)
    const groupTitle = nodes(workModeGroup).find(node => node.type === 'SettingsTitle')
    assert.ok(groupTitle?.children.includes('工作模式'))
    assert.equal(groupTitle.props.icon({ size: 16 }), 'terminal')
    assert.ok(nodes(workModeGroup).includes(cards[0]), 'work-mode card is wrapped inside the 工作模式 settings group')
    assert.ok(sectionNodes.indexOf(heading) < sectionNodes.indexOf(serviceGroup), 'heading precedes 服务与电源 group')
    assert.ok(sectionNodes.indexOf(serviceGroup) < sectionNodes.indexOf(workModeGroup), '服务与电源 group precedes 工作模式 group')
    assert.ok(sectionNodes.indexOf(workModeGroup) < sectionNodes.indexOf(cards[0]), 'group wrapper precedes work-mode card')
    assert.ok(sectionNodes.indexOf(cards[0]) < sectionNodes.indexOf(ssh), 'work-mode card precedes SshSettings')
    button = switches[0]
  }

  for (const component of nonAccountComponents) {
    const all = nodes(component(props()))
    assert.equal(all.filter(node => node.props['data-kode-work-mode'] === 'dsh').length, 0, `${component.name} renders 0 work-mode cards`)
    assert.equal(all.filter(node => node.props['data-kode-switch-mode'] === 'tui').length, 0, `${component.name} renders 0 switch-mode buttons`)
    assert.equal(all.filter(node => node.props['aria-label'] === '工作模式').length, 0, `${component.name} renders no 工作模式 group`)
  }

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
  assert.deepEqual(opened, ['kode-account'])
  const page = scope.KodeAccountSettings({ slots })
  const hostStatus = nodes(page).find(node => node.type === scope.HostServiceStatus)
  const power = nodes(page).find(node => node.type === 'power')
  const ssh = nodes(page).find(node => node.type === scope.SshSettings)
  assert.equal(hostStatus.props.host, 'worker')
  assert.equal(hostStatus.props.bare, true)
  assert.equal(power.props.host, 'worker')
  assert.equal(power.props.bare, true)
  assert.equal(ssh.props.host, 'worker')
  for (const [section, component, type, expectedHost] of [
    ['agents', scope.KodeAgentsSettings, 'agents', undefined],
    ['interface', scope.KodeAgentsSettings, 'agents', undefined],
    ['integrations', scope.KodeCollabSettings, scope.SessionMessagingSettings, 'local'],
    ['messaging', scope.KodeCollabSettings, scope.SessionMessagingSettings, 'local'],
    ['delegation', scope.KodeCollabSettings, 'delegation', undefined],
    ['worktrees', scope.KodeWorktreesSettings, scope.WorktreeSettings, 'local'],
    ['worktree', scope.KodeWorktreesSettings, scope.WorktreeSettings, 'local'],
    ['memory', scope.KodeMemorySettings, scope.SharedMemorySettingsBody, 'local'],
    ['digest', scope.KodeMemorySettings, scope.SharedMemorySettingsBody, 'local'],
    ['mobile', scope.KodeAccountSettings, scope.MobileSettingsBody, 'local'],
    ['behavior', scope.KodeSessionsSettings, scope.SessionBehaviorSettings, 'local'],
    ['notifications', scope.KodeSessionsSettings, 'notifications', undefined],
    ['personalization', scope.KodePersonalizationSettings, 'personalization', undefined],
    ['appearance', scope.KodePersonalizationSettings, 'personalization', undefined],
  ]) {
    scope.requestedServiceHost = 'worker'; scope.requestedSettingsSection = section
    const scoped = component({ slots })
    const body = nodes(scoped).find(node => node.type === type)
    assert.ok(body, `${section} mounts ${String(type)}`)
    assert.equal(body.props.host ?? body.props.settingsHost, expectedHost)
    const hostSelector = nodes(scoped).filter(node => node.type === 'select' && node.props.label === '配置主机')
    assert.equal(hostSelector.length, 0, 'configuration has no Host selector')
    if (section === 'agents' || section === 'interface') assert.equal(body.props.executionHosts[1].id, 'worker', 'SSH hosts are available for CLI checks')
    assert.equal(nodes(scoped).filter(node => node.type === 'nav').length, 0, 'flat top-level settings section renders without inner tab nav')
    assert.equal(nodes(scoped).filter(node => node.type === 'section' && String(node.props?.id ?? '').startsWith('kode-settings-')).length, 1, 'only the active settings panel mounts')
    const content = typeof body.type === 'function' ? nodes(body.type(body.props)) : nodes(scoped)
    const groupHeading = { integrations: '会话通信', messaging: '会话通信', worktrees: 'Git Worktree', worktree: 'Git Worktree', memory: '共享记忆', digest: '共享记忆', mobile: '手机配对' }[section]
    if (groupHeading) assert.ok(content.some(node => node.type === 'SettingsTitle' && node.children.includes(groupHeading)))
  }
  // Worktree settings and shared memory left the collaboration page; each owns a section.
  const collabBody = nodes(scope.KodeCollabSettings({ slots }))
  assert.equal(collabBody.filter(node => [scope.WorktreeSettings, scope.SharedMemorySettingsBody].includes(node.type)).length, 0)
  // Verify resolveSettingsSection & openSettings external routing table
  for (const [input, expected] of [
    [undefined, 'account'], ['account', 'account'], ['devices', 'account'], ['mobile', 'account'], ['ssh', 'account'],
    ['kode-account', 'account'], ['kode-devices', 'account'], ['kode-mobile', 'account'], ['kode-ssh', 'account'],
    ['agents', 'agents'], ['interface', 'agents'], ['kode-agents', 'agents'], ['kode-interface', 'agents'],
    ['collab', 'collab'], ['delegation', 'collab'], ['integrations', 'collab'], ['messaging', 'collab'],
    ['kode-collab', 'collab'], ['kode-delegation', 'collab'], ['kode-integrations', 'collab'], ['kode-messaging', 'collab'],
    ['worktrees', 'worktrees'], ['worktree', 'worktrees'], ['kode-worktrees', 'worktrees'], ['kode-worktree', 'worktrees'],
    ['memory', 'memory'], ['digest', 'memory'], ['kode-memory', 'memory'], ['kode-digest', 'memory'],
    ['sessions', 'sessions'], ['behavior', 'sessions'], ['notifications', 'sessions'],
    ['kode-sessions', 'sessions'], ['kode-behavior', 'sessions'], ['kode-notifications', 'sessions'],
    ['personalization', 'personalization'], ['appearance', 'personalization'],
    ['kode-personalization', 'personalization'], ['kode-appearance', 'personalization'],
  ]) {
    assert.equal(scope.resolveSettingsSection(input), expected, `resolveSettingsSection(${String(input)}) -> ${expected}`)
  }
  const routeChecks = []
  const routeFixture = fixture(id => routeChecks.push(id))
  routeFixture.scope.openSettings(routeFixture.slots)
  for (const [input, expected] of [
    ['kode-account', 'kode-account'], ['kode-devices', 'kode-account'], ['kode-mobile', 'kode-account'], ['kode-ssh', 'kode-account'],
    ['kode-agents', 'kode-agents'], ['kode-interface', 'kode-agents'], ['agent-presets', 'kode-agents'],
    ['kode-collab', 'kode-collab'], ['kode-delegation', 'kode-collab'], ['kode-integrations', 'kode-collab'], ['kode-messaging', 'kode-collab'],
    ['kode-worktrees', 'kode-worktrees'], ['kode-worktree', 'kode-worktrees'],
    ['kode-memory', 'kode-memory'], ['kode-digest', 'kode-memory'],
    ['kode-sessions', 'kode-sessions'], ['kode-behavior', 'kode-sessions'], ['kode-notifications', 'kode-sessions'],
    ['kode-personalization', 'kode-personalization'], ['kode-appearance', 'kode-personalization'],
    ['general', 'general'], ['models', 'models'],
  ]) {
    routeFixture.scope.openSettings(routeFixture.slots, input)
    assert.equal(routeChecks.at(-1), expected, `openSettings(${input}) -> ${expected}`)
  }
  assert.equal(routeChecks[0], 'kode-agents', 'openSettings(slots) defaults to kode-agents')
  assert.equal(scope.transport.current, 'local')
  assert.equal(scope.requestedServiceHost, undefined, 'consume the navigation target once')
  scope.requestedSettingsSection = 'agents'
  assert.equal(nodes(scope.KodeAgentsSettings({ slots })).find(node => node.type === 'agents').props.host, undefined)
})

test('cross-section navigation preserves requestedServiceHost when another Kode section is currently mounted', () => {
  const opened = [], { scope, slots } = fixture(id => opened.push(id))
  // Mount collab section first so its kode-settings-navigate listener is active
  scope.KodeCollabSettings({ slots })
  // Now trigger navigation to kode-ssh (maps to kode-account) for host 'worker'
  scope.requestedServiceHost = 'worker'
  scope.openSettings(slots, 'kode-ssh')
  assert.deepEqual(opened, ['kode-account'])
  assert.equal(scope.requestedServiceHost, 'worker', 'collab section must not consume requestedServiceHost meant for kode-account')
  const accountPage = scope.KodeAccountSettings({ slots })
  assert.equal(nodes(accountPage).find(node => node.type === scope.SshSettings).props.host, 'worker')
  assert.equal(scope.requestedServiceHost, undefined, 'kode-account consumes requestedServiceHost on mount')
})

test('failed navigation cannot leave a stale service Host for a later settings visit', () => {
  const { scope, slots } = fixture(() => { throw new Error('Settings not ready') })
  nodes(scope.ServiceRecoveryLink({ host: 'worker', slots })).find(node => node.type === 'button').props.onClick()
  assert.equal(scope.requestedServiceHost, undefined)
})

test('integration and mobile errors link to service management instead of offering restart actions', () => {
  const { scope, slots } = fixture()
  for (const component of [scope.SessionMessagingSettings, scope.SharedMemorySettingsBody, scope.MobileSettingsBody]) {
    const tree = nodes(component({ host: 'worker', slots }))
    assert.equal(tree.filter(node => node.type === scope.ServiceRecoveryLink).length, 1)
    assert.equal(tree.find(node => node.type === scope.ServiceRecoveryLink).props.host, 'worker')
    assert.equal(tree.some(node => node.type === 'recovery'), false)
  }
  assert.equal(nodes(scope.HostServiceStatus({ host: 'local' })).find(node => node.type === 'recovery').props.host, 'local')
})
