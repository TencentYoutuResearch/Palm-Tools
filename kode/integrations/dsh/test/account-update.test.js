import { readSection } from '../scripts/client-section.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { fixture, findUpdateNode } from './account-update-fixture.js'

const styles = readSection('styles.js')

test('account launcher hides idle/error/unavailable update icon by default and only shows actionable upgrade/install/restart states', t => {
  const ui = fixture()
  t.after(ui.dispose)
  assert.equal(ui.render(true).badge, null)
  assert.deepEqual(ui.requests, ['app-update-state'])
  // Error, unavailable, and idle states stay hidden in the sidebar footer (manual check stays in menu & Settings).
  ui.update({ phase: 'idle', update: null, error: 'HTTP 403' })
  assert.equal(ui.render(true).badge, null, 'error state stays hidden in expanded sidebar footer')
  assert.equal(ui.render(false).badge, null, 'error state stays hidden in collapsed sidebar footer')
  ui.update({ phase: 'idle', update: null, unavailable: true })
  assert.equal(ui.render(true).badge, null, 'unavailable state stays hidden in sidebar footer')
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
  const panel = ui.settings()
  const version = findUpdateNode(panel, node => node.type === 'Tag' && node.props?.className === 'kode-update-version')
  const status = findUpdateNode(panel, node => node.props?.role === 'alert')
  const check = findUpdateNode(panel, node => node.type === 'Button' && node.children.includes('检查更新'))
  const beta = findUpdateNode(panel, node => node.type === 'Switch')
  assert.equal(version.props.tone, 'neutral')
  assert.equal(version.children[0], 'v1.0.0')
  assert.ok(status.children.some(child => typeof child === 'string' && /offline/.test(child)))
  check.props.onClick()
  assert.equal(ui.requests.at(-1), 'app-update-check')
  beta.props.onChange(true)
  assert.equal(ui.requests.at(-1), 'app-update-beta-on')
})

test('collapsed rail hides the idle update button but keeps a manual check in the menu', t => {
  const ui = fixture()
  t.after(ui.dispose)
  assert.equal(ui.render(true).badge, null)
  ui.update({ phase: 'idle', currentVersion: '1.2.3', checked: true })
  const wide = ui.render(true)
  assert.equal(wide.badge, null, 'idle state stays hidden in expanded sidebar footer')
  assert.equal(wide.node.props['data-collapsed'], false)
  const collapsed = ui.render(false)
  assert.equal(collapsed.node.props['data-collapsed'], true)
  assert.equal(collapsed.badge, null, 'idle state occupies no second row in the rail')
  assert.equal(collapsed.menu.props.portal, true)
  assert.equal(collapsed.menu.props.anchor.props.title, wide.menu.props.anchor.props['aria-label'])
  assert.equal(wide.menu.props.anchor.props.title, wide.menu.props.anchor.props['aria-label'])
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
    [{ phase: 'idle', error: 'offline' }, null],
  ]
  for (const [detail, expected] of states) {
    ui.update(detail)
    const { badge } = ui.render(false)
    assert.equal(badge?.props['data-update-state'] ?? null, expected, JSON.stringify(detail))
    if (expected === 'busy') assert.equal(badge.props.disabled, true)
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
  assert.match(styles, /\.kode-account-avatar\{[^}]*border-radius:999px;corner-shape:round;/, 'account avatar opts back into true circle instead of global superellipse squircle')
  assert.match(styles, /\.kode-account-avatar>img\{[^}]*border-radius:999px;corner-shape:round;/, 'account avatar image opts back into true circle instead of global superellipse squircle')
  assert.match(styles, /\.kode-account-avatar>\.kode-account-dot\{[^}]*z-index:2;border:0;box-shadow:0 0 0 1\.5px var\(--dsw-specific-sidebar-fill,var\(--dsw-alias-bg-layer-1\)\)/)
  for (const state of ['available', 'ready', 'error']) {
    assert.match(styles, new RegExp(`\\.kode-account-update\\[data-update-state="${state}"\\]\\{--kode-upd-color:`))
  }
  assert.match(styles, /\.kode-account-update\[data-update-state="busy"\]::after\{/)
  assert.match(styles, /\.kode-account-update:not\(\[data-update-state="idle"\]\)\{[^}]*14%,transparent\)[^}]*36%,transparent\)/)
  assert.match(styles, /@media\(prefers-reduced-motion:no-preference\)\{\.kode-account-update\[data-update-state="busy"\]>:is\(svg,\.ic\)\{animation:/)
})

test('expanded update states expose the applicable status and controls', t => {
  const ui = fixture()
  t.after(ui.dispose)
  ui.settings()
  const update = { version: '2.0.0', body: 'Release notes' }
  const cases = [
    [{ checked: true }, '没有可用更新'],
    [{ unavailable: true }, '此安装不支持检查更新'],
    [{ pendingVersion: '2.0.0' }, '版本 2.0.0 暂无适用的安装包'],
    [{ phase: 'checking' }, '正在检查更新…'],
    [{ phase: 'downloading', update }, '正在下载更新…'],
    [{ phase: 'installing', update }, '正在安装更新…'],
    [{ phase: 'installed', update }, '重启 Kode 以完成更新'],
    [{ update: { ...update, manual: true, manualReason: 'missing-feed' } }, '发现新版本 2.0.0'],
    [{ update: { ...update, manual: true, manualReason: 'unsigned-installation' } }, '发现新版本 2.0.0'],
    [{ error: 'offline' }, '更新失败'],
  ]
  for (const [state, status] of cases) {
    ui.update(state)
    const panel = ui.settings()
    const find = predicate => findUpdateNode(panel, predicate)
    assert.ok(find(node => node.props?.['aria-live'] === 'polite'))
    assert.ok(find(node => node.type === 'strong' && node.children.includes(status)), status)
    if (state.update?.manual) {
      const download = find(node => node.type === 'Button' && node.children.includes('在浏览器下载 Kode 2.0.0'))
      assert.equal(download.props.variant, 'outline')
      download.props.onClick()
      assert.equal(ui.requests.at(-1), 'app-update-install')
      assert.ok(find(node => node.type === 'details'))
      const capability = state.update.manualReason === 'missing-feed' ? '无自动更新源' : '未签名构建'
      assert.ok(find(node => node.type === 'Tag' && node.props?.tone === 'warning' && node.children.includes(capability)))
    }
    if (state.phase === 'installed') assert.equal(find(node => node.children.includes('重启 Kode')).props.variant, 'primary')
    if (state.phase === 'downloading') {
      assert.equal(find(node => node.props?.role === 'progressbar').props['aria-valuenow'], undefined)
      assert.equal(ui.render(false).badge.props['data-indeterminate'], true)
    }
  }
})

test('S2 bottom-left quick actions render activity bell with unread badge and settings gear next to account', t => {
  const ui = fixture({ actionCount: 4 })
  t.after(ui.dispose)

  const expanded = ui.render(true)
  assert.ok(expanded.quickActions, 'renders quick action group beside account trigger')
  assert.equal(expanded.quickActions.props.className, 'kode-account-quick-actions')
  const [activityBtn, settingsBtn] = expanded.quickActions.children
  assert.equal(activityBtn.props['data-kode-sidebar-action'], 'activity')
  assert.equal(settingsBtn.props['data-kode-sidebar-action'], 'settings')
  assert.match(activityBtn.props['aria-label'], /活动提醒.*4/)
  assert.match(activityBtn.props.title, /活动提醒.*4/)
  assert.match(settingsBtn.props['aria-label'], /设置/)
  assert.match(settingsBtn.props.title, /设置/)
  const badge = findUpdateNode(activityBtn, n => n.props?.className === 'kode-account-icon-badge')
  assert.ok(badge, 'shows unread badge on activity bell when actionCount > 0')
  assert.equal(badge.children[0], '4')
  assert.equal(activityBtn.props['aria-pressed'], false)

  activityBtn.props.onClick()
  assert.deepEqual(ui.selectedPanels, ['kode-activity'])
  const activeExpanded = ui.render(true)
  assert.equal(activeExpanded.quickActions.children[0].props['aria-pressed'], true)

  settingsBtn.props.onClick()
  assert.equal(ui.settingsOpened, 1)

  // actionCount > 99 caps at 99+ and 0 omits badge.
  ui.setActionCount(120)
  const capped = ui.render(false)
  assert.equal(capped.node.props['data-collapsed'], true)
  const cappedBadge = findUpdateNode(capped.quickActions.children[0], n => n.props?.className === 'kode-account-icon-badge')
  assert.equal(cappedBadge.children[0], '99+')

  ui.setActionCount(0)
  const zeroBadge = findUpdateNode(ui.render(true).quickActions.children[0], n => n.props?.className === 'kode-account-icon-badge')
  assert.equal(zeroBadge, undefined)

  // CSS hides duplicate activity row in panelList while keeping account quick-action icons & tabular-nums badge,
  // and orders expanded icons uniformly as [🔔] [⚙] [↻] at 24x24 so "登录 Kode 账号" stays untrimmed.
  assert.match(styles, /\[class\*="panelEntry"\]:has\(\[data-kode-activity-nav\]\)\{display:none\}/)
  assert.match(styles, /\.kode-account-icon-badge\{[^}]*height:11px;[^}]*background:rgba\(15,23,42,\.10\);[^}]*font-size:8px;[^}]*font-variant-numeric:tabular-nums/)
  assert.match(styles, /body\[data-ds-dark-theme\] \.kode-account-icon-badge\{[^}]*background:rgba\(255,255,255,\.16\);/)
  assert.match(styles, /\.kode-account-launcher\[data-collapsed="true"\] \.kode-account-icon-badge\{[^}]*min-width:12px;height:12px;[^}]*font-size:8\.5px;/)
  assert.doesNotMatch(styles, /\.kode-account-icon-badge\{[^}]*#(?:dc2626|ef4444)/i, 'notification badge uses Plan 1 neutral soft mist instead of vivid red')
  assert.match(styles, /\.kode-account-launcher:not\(\[data-collapsed="true"\]\)>\.kode-account-quick-actions\{order:1;gap:1px\}/)
  assert.match(styles, /\.kode-account-launcher:not\(\[data-collapsed="true"\]\)>\.kode-account-update\{order:2;width:24px;height:24px;border-radius:7px\}/)
})
