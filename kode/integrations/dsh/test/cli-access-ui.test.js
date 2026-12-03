import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const moduleSource = readFileSync(new URL('../src/agent-client/cli-access-ui.js', import.meta.url), 'utf8')

function createHarness({ profiles = [], respond } = {}) {
  const records = [], effects = [], requests = [], timers = new Map(), opened = [], copied = []
  let cursor = 0, timerId = 0
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => {
      const values = children.flat(Infinity)
      return { type, props: { ...props, children: values.length < 2 ? values[0] : values }, children: values }
    },
  }
  const hooks = {
    useState(initial) {
      const index = cursor++
      if (!(index in records)) records[index] = typeof initial === 'function' ? initial() : initial
      return [records[index], next => { records[index] = typeof next === 'function' ? next(records[index]) : next }]
    },
    useRef(initial) { const index = cursor++; return records[index] ??= { current: initial } },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, get) => get(),
    useEffect(fn, deps) {
      const index = cursor++, previous = records[index]
      const changed = !previous || !deps || deps.length !== previous.deps?.length || deps.some((value, at) => !Object.is(value, previous.deps[at]))
      if (!changed) return
      previous?.cleanup?.()
      const record = { deps }; records[index] = record
      effects.push(() => { record.cleanup = fn() })
    },
  }
  Object.assign(react, hooks)
  const transport = { current: 'local', subscribe: () => () => {} }
  const scope = {
    React: react, h: react.createElement, ...hooks,
    Button: 'Button', Modal: 'Modal', SettingsTag: 'SettingsTag', Failure: 'Failure',
    URL, AbortController,
    navigator: { clipboard: { writeText: async text => { copied.push(text) } } },
    window: { open: (url, target, features) => { opened.push({ url, target, features }); return { opener: null } } },
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id },
    clearTimeout: id => timers.delete(id),
    useProjectHosts: () => ({ data: { hosts: [{ id: 'local', name: '此计算机' }, { id: 'wechat-server', name: '微信服务器' }, { id: 'other-host', name: '其他主机' }] } }),
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles } }), load: async () => {} }),
    transport,
    hubCall: async (body, host) => {
      requests.push({ body: { ...body }, host })
      if (!respond) return {}
      return respond(body, host)
    },
  }
  vm.runInNewContext(`${moduleSource}\nObject.assign(globalThis, { cliAccessBody, cliAuthorizationUrl, cliAccessIntent, cliLoginProjectionTransition })`, scope)
  function render(component, props) {
    cursor = 0
    const tree = component(props)
    effects.splice(0).forEach(fn => fn())
    return tree
  }
  return { scope, transport, requests, opened, copied, timers, render,
    unmount() { for (const record of records) record?.cleanup?.() } }
}

function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props))
  const props = node.props?.footer ? { ...node.props, footer: expand(node.props.footer) } : node.props
  return { ...node, props, children: (node.children ?? []).map(expand) }
}
function findAll(node, predicate, found = []) {
  if (node == null || typeof node !== 'object') return found
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, found); return found }
  if (predicate(node)) found.push(node)
  if (node.props?.footer) findAll(node.props.footer, predicate, found)
  for (const child of node.children ?? []) findAll(child, predicate, found)
  return found
}
function text(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join(' ')
  return (node.children ?? []).map(text).join(' ')
}
function button(tree, label) { return findAll(tree, node => node.type === 'Button' && text(node).trim() === label)[0] }
const settle = () => new Promise(resolve => setImmediate(resolve))

test('CLI requests bind remote mode to the routed Host without allowing field overrides', () => {
  const { scope } = createHarness()
  assert.deepEqual(JSON.parse(JSON.stringify(scope.cliAccessBody('cli-login', 'local', 'codex'))),
    { action: 'cli-login', profileId: 'codex', remote: false })
  assert.deepEqual(JSON.parse(JSON.stringify(scope.cliAccessBody('cli-login-code', 'wechat-server', 'agy', { jobId: 'job-1', code: 'once', remote: false, action: 'power', profileId: 'other' }))),
    { jobId: 'job-1', code: 'once', action: 'cli-login-code', profileId: 'agy', remote: true })
})

test('login projection consumes attach/history baselines and only emits a same-Host same-session seq increase', () => {
  const { scope } = createHarness(), transition = scope.cliLoginProjectionTransition
  const input = { host: 'wechat-server', sessionId: 'session-a', openState: 'open' }
  let step = transition(undefined, { ...input, projected: { profileId: 'tcodex', seq: 8 } })
  assert.equal(step.request, null, 'the first non-null value is history; it only clears any previous request')
  assert.equal(step.baseline.seq, 8)
  for (const projected of [{ profileId: 'tcodex', seq: 8 }, { profileId: 'tcodex', seq: 7 }]) {
    const replay = transition(step.baseline, { ...input, projected })
    assert.equal(replay.request, undefined)
  }
  step = transition(step.baseline, { ...input, projected: { profileId: 'tcodex', seq: 9 } })
  assert.deepEqual(JSON.parse(JSON.stringify(step.request)), { host: 'wechat-server', sessionId: 'session-a', profileId: 'tcodex', seq: 9 })
  const otherHost = transition(step.baseline, { ...input, host: 'other-host', projected: { profileId: 'tcodex', seq: 10 } })
  assert.equal(otherHost.request, null, 'host change dismisses the old dialog and consumes a new baseline')
  const otherSession = transition(step.baseline, { ...input, sessionId: 'session-b', projected: { profileId: 'tcodex', seq: 10 } })
  assert.equal(otherSession.request, null)
  const loading = transition(undefined, { ...input, openState: 'loading', projected: { profileId: 'tcodex', seq: 11 } })
  assert.equal(loading.request, null)
  const opened = transition(loading.baseline, { ...input, projected: { profileId: 'tcodex', seq: 11 } })
  assert.equal(opened.request, undefined, 'a follow-opening value is still baseline')
  const empty = transition(undefined, { ...input, projected: null })
  const fresh = transition(empty.baseline, { ...input, projected: { profileId: 'tcodex', seq: 12 } })
  assert.equal(fresh.request?.seq, 12, 'null baseline means a later object is fresh')
  const cleared = transition(fresh.baseline, { ...input, projected: null })
  assert.equal(cleared.request, null)
  assert.equal(cleared.baseline.seq, 12, 'clear does not make an older replay fresh again')
})

test('capability fixtures select install/login/manual presentation without using CLI names', () => {
  const { scope } = createHarness()
  assert.equal(scope.cliAccessIntent({ installed: false, canInstall: true }), 'install')
  assert.equal(scope.cliAccessIntent({ installed: true, login: 'signed-out', canLogin: true, authMode: 'browser' }), 'login')
  assert.equal(scope.cliAccessIntent({ installed: true, login: 'unknown', canLogin: false, authMode: 'terminal', loginCommand: 'vendor login' }), 'login')
  assert.equal(scope.cliAccessIntent({ installed: true, login: 'signed-in', canLogin: true }), undefined)
  assert.equal(scope.cliAccessIntent({ installed: true, login: 'unknown', canLogin: false }), undefined)
  assert.equal(scope.cliAuthorizationUrl('https://accounts.google.com/o/oauth2/auth?client=1'), 'https://accounts.google.com/o/oauth2/auth?client=1')
  for (const unsafe of ['http://accounts.google.com/login', 'javascript:alert(1)', 'https://user:pass@example.com/login', 'https://example.com/login#token']) assert.equal(scope.cliAuthorizationUrl(unsafe), undefined)
})

for (const [login, open] of [['unknown', false], ['signed-in', false], ['signed-out', true]]) test(`session authorization open=${open} only for explicit ${login} status`, async () => {
  const authenticated = []
  const { scope, render, requests } = createHarness({ respond: body => body.action === 'cli-auth-status'
    ? { installed: true, canLogin: true, login, authMode: 'browser' } : {} })
  const props = { target: { host: 'wechat-server', sessionId: 'session-a', profileId: 'tcodex', seq: 3 }, profile: { id: 'tcodex', name: 'TCodex', executable: 'tcodex' }, requireSignedOut: true, onAuthenticated: () => authenticated.push(true) }
  render(scope.CliAuthorizationDialog, props); await settle()
  const tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.equal(tree.props.open, open)
  assert.equal(requests[0].host, 'wechat-server')
  assert.equal(requests[0].body.remote, true)
  assert.equal(authenticated.length, login === 'signed-in' ? 1 : 0)
})

test('SSH authorization uses text-only native actions, submits one-time code once and clears it before completion', async () => {
  const base = { installed: true, canLogin: true, canInstall: false, login: 'signed-out', authMode: 'browser', loginCommand: 'agy acp --login' }
  const challenge = { ...base, job: { id: 'job-agy', operation: 'cli-login', phase: 'authorization', url: 'https://accounts.google.com/o/oauth2/auth?client=1', needsCode: true } }
  const { scope, render, requests, opened, copied } = createHarness({ respond: body => {
    if (body.action === 'cli-auth-status') return base
    if (body.action === 'cli-login') return challenge
    if (body.action === 'cli-login-code') return { ...base, job: { id: 'job-agy', operation: 'cli-login', phase: 'running' } }
    return { ...base, job: { id: 'job-agy', operation: 'cli-login', phase: 'cancelled' } }
  } })
  const props = { target: { host: 'wechat-server', sessionId: 'session-a', profileId: 'agy', seq: 4 }, profile: { id: 'agy', name: 'AGY', executable: 'agy' }, requireSignedOut: true }
  render(scope.CliAuthorizationDialog, props); await settle()
  let tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.equal(tree.props.open, true)
  assert.match(tree.props.description, /微信服务器（wechat-server）.*SSH 主机.*不会改用此计算机.*草稿会保留/)
  assert.equal(findAll(tree, node => node.props.type === 'password').length, 0, 'no code field before the Host advertises needsCode')
  button(tree, '登录').props.onClick(); await settle()
  tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.deepEqual(requests.slice(0, 2).map(row => [row.host, row.body.action, row.body.remote]), [
    ['wechat-server', 'cli-auth-status', true], ['wechat-server', 'cli-login', true],
  ])
  assert.ok(requests.every(row => row.host === 'wechat-server'), 'no operation falls back to this computer')
  const buttons = findAll(tree, node => node.type === 'Button')
  assert.ok(buttons.length >= 4)
  assert.ok(buttons.every(node => node.children.every(child => typeof child === 'string')), 'authorization buttons contain text only, no icons')
  button(tree, '打开授权链接').props.onClick()
  assert.deepEqual(opened[0], { url: challenge.job.url, target: '_blank', features: 'noopener,noreferrer' })
  button(tree, '复制链接').props.onClick(); await settle()
  assert.equal(copied[0], challenge.job.url)
  const input = findAll(tree, node => node.type === 'input' && node.props.type === 'password')[0]
  assert.ok(input, 'needsCode is the only switch for the one-time code input')
  assert.equal(input.props.autoComplete, 'off')
  input.props.onChange({ target: { value: '  one-time/=code  ' } })
  tree = expand(render(scope.CliAuthorizationDialog, props))
  const form = findAll(tree, node => node.type === 'form' && node.props.className === 'kode-cli-code-form')[0]
  form.props.onSubmit({ preventDefault() {} })
  tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.equal(findAll(tree, node => node.type === 'input' && node.props.type === 'password')[0].props.value, '', 'clear code immediately after submission')
  await settle()
  tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.equal(findAll(tree, node => node.props.type === 'password').length, 0, 'submitted job no longer retains a code field')
  const submission = requests.find(row => row.body.action === 'cli-login-code')
  assert.equal(submission.host, 'wechat-server')
  assert.deepEqual(submission.body, { action: 'cli-login-code', profileId: 'agy', jobId: 'job-agy', code: 'one-time/=code', remote: true })
  assert.doesNotMatch(moduleSource, /localStorage|sessionStorage|console\.(?:log|info|warn|error)/)
})

test('browser/device authorization without needsCode never renders a backfill input', async () => {
  const base = { installed: true, canLogin: true, login: 'signed-out', authMode: 'device-code' }
  const { scope, render } = createHarness({ respond: body => body.action === 'cli-login'
    ? { ...base, job: { id: 'job-codex', operation: 'cli-login', phase: 'authorization', url: 'https://auth.openai.com/device', deviceCode: 'ABCD-EFGH' } }
    : base })
  const props = { target: { host: 'local', sessionId: 'session-a', profileId: 'codex', seq: 5 }, profile: { id: 'codex', name: 'Codex', executable: 'codex' }, requireSignedOut: true }
  render(scope.CliAuthorizationDialog, props); await settle()
  button(expand(render(scope.CliAuthorizationDialog, props)), '登录').props.onClick(); await settle()
  const tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.match(text(tree), /ABCD-EFGH/)
  assert.equal(findAll(tree, node => node.props.type === 'password').length, 0)
})

test('terminal-only capability shows target and command but never starts an unsupported automatic login', async () => {
  const manual = { installed: true, canLogin: false, login: 'signed-out', authMode: 'terminal', loginCommand: 'vendor acp --login' }
  const { scope, render, requests } = createHarness({ respond: () => manual })
  const props = { target: { host: 'wechat-server', profileId: 'wrapper' }, profile: { id: 'wrapper', name: 'Wrapped Agent', executable: 'wrapper' } }
  render(scope.CliAuthorizationDialog, props); await settle()
  const tree = expand(render(scope.CliAuthorizationDialog, props))
  assert.match(text(tree), /vendor acp --login/)
  assert.match(text(tree), /微信服务器/)
  assert.equal(button(tree, '登录'), undefined)
  assert.ok(button(tree, '我已完成授权'))
  assert.equal(requests.filter(row => row.body.action === 'cli-login').length, 0)
})

test('changing the dialog target cancels the original Host job and clears the code scope', async () => {
  const base = { installed: true, canLogin: true, login: 'signed-out', authMode: 'browser' }
  const active = { ...base, job: { id: 'job-old', operation: 'cli-login', phase: 'authorization', url: 'https://accounts.google.com/o/oauth2/auth?client=1', needsCode: true } }
  const { scope, render, requests, unmount } = createHarness({ respond: body => body.action === 'cli-login' ? active : body.action === 'cli-auth-status' ? base : { ...base, job: { id: 'job-old', operation: 'cli-login', phase: 'cancelled' } } })
  const profile = { id: 'agy', name: 'AGY', executable: 'agy' }
  const oldProps = { target: { host: 'wechat-server', sessionId: 'session-a', profileId: 'agy', seq: 7 }, profile, requireSignedOut: true }
  render(scope.CliAuthorizationDialog, oldProps); await settle()
  button(expand(render(scope.CliAuthorizationDialog, oldProps)), '登录').props.onClick(); await settle()
  let tree = expand(render(scope.CliAuthorizationDialog, oldProps))
  findAll(tree, node => node.props.type === 'password')[0].props.onChange({ target: { value: 'must-not-survive' } })
  const newProps = { ...oldProps, target: { host: 'other-host', sessionId: 'session-b', profileId: 'agy', seq: 8 } }
  render(scope.CliAuthorizationDialog, newProps); await settle()
  tree = expand(render(scope.CliAuthorizationDialog, newProps))
  const cancellation = requests.find(row => row.body.action === 'cli-cancel')
  assert.equal(cancellation.host, 'wechat-server')
  assert.deepEqual(cancellation.body, { action: 'cli-cancel', profileId: 'agy', jobId: 'job-old', remote: true })
  assert.equal(requests.filter(row => row.host === 'local').length, 0)
  assert.equal(findAll(tree, node => node.props.type === 'password' && node.props.value === 'must-not-survive').length, 0)
  unmount()
})

test('dock consumes initial history, opens only a fresh projection and drops the request on Host/session change without touching composer state', async () => {
  const profile = { id: 'tcodex', name: 'TCodex', executable: 'tcodex' }
  const { scope, transport, render } = createHarness({ profiles: [profile] })
  let loads = 0
  const store = { subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles: [profile] } }), load: async () => { loads++ } }
  scope.directory = () => store
  let projected = { profileId: 'tcodex', seq: 20 }, openState = 'open', sessionId = 'session-a'
  const draft = { value: 'keep this draft' }, inputActions = { setDraft: () => { throw new Error('authorization must not rewrite the composer') } }
  const props = { get sessionId() { return sessionId }, sessions: {}, inputActions, draft,
    useProjection: key => key === 'kodeCliLoginRequired' ? projected : undefined,
    useSession: selector => selector({ openState }) }
  transport.current = 'wechat-server'
  assert.equal(render(scope.CliLoginRequiredDock, props), null, 'historical event does not open')
  assert.equal(loads, 0, 'opening an ordinary conversation does not load Agent settings')
  projected = { profileId: 'tcodex', seq: 21 }
  render(scope.CliLoginRequiredDock, props)
  let dialog = render(scope.CliLoginRequiredDock, props)
  assert.equal(dialog.type, scope.CliAuthorizationDialog)
  assert.equal(loads, 1)
  assert.equal(dialog.props.target.host, 'wechat-server')
  assert.equal(dialog.props.target.sessionId, 'session-a')
  assert.equal(dialog.props.requireSignedOut, true)
  assert.equal(draft.value, 'keep this draft')
  transport.current = 'other-host'
  render(scope.CliLoginRequiredDock, props)
  assert.equal(render(scope.CliLoginRequiredDock, props), null, 'cross-Host replay does not reopen')
  transport.current = 'wechat-server'; sessionId = 'session-b'; projected = { profileId: 'tcodex', seq: 22 }
  render(scope.CliLoginRequiredDock, props)
  assert.equal(render(scope.CliLoginRequiredDock, props), null, 'first value in another session is its baseline')
})

test('composed client registers the shared authorization dock and source styles', async () => {
  const source = await readAgentClientSource()
  assert.match(source, /name: 'conversation\.input\.dock',\s*id: 'kode-cli-authorization'/)
  assert.match(source, /function CliAuthorizationDialog/)
  assert.match(source, /\.kode-cli-access-dialog\{--kode-dialog-min:440px/)
  assert.match(source, /accessButton\(profile\)/)
  assert.match(source, /useEffect\(\(\) => setAccessTarget\(null\), \[settingsHost\]\)/)
  assert.match(source, /accessTarget\?\.host === settingsHost && data\?\.profiles\.find/)
})


test('a reconnect snapshot is history, and a subsequent login event is actionable', () => {
  const { scope } = createHarness()
  const observe = (baseline, openState, seq) => scope.cliLoginProjectionTransition(baseline, {
    host: 'remote', sessionId: 's', openState, projected: { profileId: 'p', seq },
  })
  const before = observe(null, 'open', 4)
  const dropped = observe(before.baseline, 'loading', 4)
  assert.equal(dropped.request, null)
  const restored = observe(dropped.baseline, 'open', 12)
  assert.ok(!restored.request)
  assert.equal(observe(restored.baseline, 'open', 13).request.seq, 13)
})

test('a saved SSH target cannot send any request to the local Host while its transport is absent', async () => {
  const source = await readAgentClientSource()
  const start = source.indexOf('  const fetchHost = ')
  const end = source.indexOf('  const switchHost = ', start)
  const calls = []
  const scope = { transport: undefined, fetch: async (...args) => calls.push(args) }
  const fetchHost = vm.runInNewContext(source.slice(start, end) + '\nfetchHost', scope)
  await assert.rejects(fetchHost('/api/kode/agent-hub', { method: 'POST' }, 'remote'), /SSH/)
  assert.equal(calls.length, 0)
  await fetchHost('/api/kode/agent-hub', { method: 'GET' }, 'local')
  assert.equal(calls.length, 1)
})

test('a successful settings retry clears the prior status error', async () => {
  const { scope, render } = createHarness({ respond: async () => {
    if (failing) throw new Error('temporary')
    return { installed: true, login: 'signed-out', canLogin: true }
  } })
  let failing = true
  const profile = { id: 'p', executable: 'claude', type: 'claude' }
  const component = () => scope.useCliAccessStates([profile], 'remote')
  render(component, {}); await settle()
  let state = render(component, {})
  assert.match(state.states.p.error, /temporary/)
  failing = false
  await state.refresh(profile)
  state = render(component, {})
  assert.equal(state.states.p.error, undefined)
  assert.equal(scope.cliAccessIntent(state.states.p), 'login')
})

test('an uninstalled CLI opens the installation dialog without starting a job', async () => {
  const missing = { installed: false, canInstall: true, login: 'unknown' }
  const { scope, render, requests } = createHarness({ respond: () => missing })
  const profile = { id: 'cursor', name: 'Cursor', executable: 'agent' }
  let intent
  const entry = expand(render(scope.CliAccessRowAction, { profile, info: missing, onOpen: value => { intent = value } }))
  button(entry, '安装 CLI').props.onClick()
  const props = { target: { host: 'remote', profileId: profile.id, intent }, profile }
  assert.equal(render(scope.CliAuthorizationDialog, props).props.title, '安装 Cursor CLI')
  await settle()
  const dialog = expand(render(scope.CliAuthorizationDialog, props))
  assert.equal(dialog.props.title, '安装 Cursor CLI')
  assert.ok(button(dialog, '安装 CLI'))
  assert.deepEqual(requests.map(row => row.body.action), ['cli-auth-status'])
})
