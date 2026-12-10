// 会话生命周期 GUI 的静态契约:5 个策略字段与上下界、默认执行不含 purge、
// 预览只读(仅 GET)、归档单独一栏。组件依赖 Tauri IPC,Node 测试不挂载组件,
// 只断言源码里的调用形状与文案键。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const integration = readFileSync(new URL('../src/lib/IntegrationSettings.svelte', import.meta.url), 'utf8')
const panel = readFileSync(new URL('../src/lib/SessionLifecyclePanel.svelte', import.meta.url), 'utf8')
const settingsPanel = readFileSync(new URL('../src/lib/SettingsPanel.svelte', import.meta.url), 'utf8')
const en = JSON.parse(readFileSync(new URL('../../../packages/kode-i18n/locales/en.json', import.meta.url), 'utf8'))
const zhCN = JSON.parse(readFileSync(new URL('../../../packages/kode-i18n/locales/zh-CN.json', import.meta.url), 'utf8'))

const FIELDS: [string, number, number, number][] = [
  ['session_idle_minutes', 1, 10080, 1440],
  ['session_archive_retention_days', 1, 3650, 30],
  ['session_max_children', 1, 64, 10],
  ['session_recent_days', 1, 3650, 7],
]

test('integration settings edit the master switch and all four bounded numeric fields', () => {
  assert.match(integration, /'session_lifecycle_enabled'/)
  assert.match(integration, /action: 'configure', payload/)
  assert.match(integration, /tr\('settings\.lifecycle\.range', \{ min: field\.min, max: field\.max, default: field\.fallback \}\)/)
  for (const [key, min, max, fallback] of FIELDS) {
    assert.match(
      integration,
      new RegExp(`key: '${key}'[^}]*min: ${min}[^}]*max: ${max}[^}]*fallback: ${fallback}`),
      `${key} must declare its bounds and default`,
    )
    assert.match(integration, /type="number"/)
    assert.match(integration, /min=\{field\.min\}/)
    assert.match(integration, /max=\{field\.max\}/)
  }
})

test('the default prune call applies archiving only and never sends purge', () => {
  assert.equal([...panel.matchAll(/'session_lifecycle_prune'/g)].length, 1)
  assert.match(panel, /action: 'session_lifecycle_prune',\s*payload: \{ apply: true \}/)
  assert.doesNotMatch(panel, /purge:\s*(true|false)/)
  assert.doesNotMatch(panel, /apply:\s*false/)
  assert.match(panel, /settings\.lifecycle\.purgeHint/)
})

test('the dry-run branch only GETs the preview and never POSTs a plan', () => {
  assert.match(panel, /action: 'session_lifecycle' \}/)
  assert.equal([...panel.matchAll(/invoke</g)].length, 2, 'preview GET + explicit apply POST only')
  assert.doesNotMatch(panel, /apply:\s*false|mode:\s*'dry_run'|dry_run:/)
  assert.match(panel, /settings\.lifecycle\.dryRunHint/)
  assert.match(panel, /GET preview only/)
})

test('the tree renders roots with foldable children, an archived column and plan counts', () => {
  assert.match(panel, /tree\?\.roots/)
  assert.match(panel, /tree\?\.archived/)
  assert.match(panel, /tree\?\.folded_children/)
  assert.match(panel, /node\.children/)
  assert.match(panel, /expanded\[key\]/)
  assert.match(panel, /settings\.lifecycle\.archivedTitle/)
  assert.match(panel, /snapshot\?\.plan\?\.counts/)
})

test('the settings panel mounts the lifecycle tab with its i18n title', () => {
  assert.match(settingsPanel, /\| 'lifecycle'/)
  assert.match(settingsPanel, /import SessionLifecyclePanel from '\.\/SessionLifecyclePanel\.svelte'/)
  assert.match(settingsPanel, /tab === 'lifecycle'/)
  assert.match(settingsPanel, /tr\('settings\.lifecycle\.title'\)/)
  assert.match(settingsPanel, /\{:else if tab === 'lifecycle'\}\s*<SessionLifecyclePanel \/>/)
})

test('both locales carry every static lifecycle copy key used by the UI', () => {
  assert.equal(Object.keys(en).length, Object.keys(zhCN).length)
  for (const source of [integration, panel, settingsPanel]) {
    for (const [, key] of source.matchAll(/tr\(['"](settings\.lifecycle\.[A-Za-z0-9_.]+)['"]/g)) {
      assert.ok(key in en, `en.json missing ${key}`)
      assert.ok(key in zhCN, `zh-CN.json missing ${key}`)
      assert.ok(en[key].message && zhCN[key].message, `empty lifecycle message ${key}`)
    }
  }
  for (const key of ['settings.lifecycle.title', 'settings.lifecycle.archivedTitle', 'settings.lifecycle.purgeHint']) {
    assert.ok(key in en && key in zhCN, `missing ${key}`)
  }
})
