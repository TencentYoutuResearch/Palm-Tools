import { readSection } from '../scripts/client-section.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fixture } from './account-update-fixture.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

function runtimeCss() {
  const style = {}
  vm.runInNewContext(readSection('styles.js'), {
    document: { createElement: () => style, head: { append() {} } },
    ctx: { effect() {} }, sidebarIconSize: 16, automationMask: '', pluginMask: '',
  })
  return style.textContent
}

// Render the update component's markup with native stand-ins for the DSH primitives.
function markup(node) {
  if (!node) return ''
  if (typeof node === 'string') return node.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const props = node.props ?? {}
  const children = node.children.map(markup).join('')
  if (node.type === 'SettingsTitle') return `<h3>${children}</h3><p>${markup(props.note)}</p>`
  if (node.type === 'Tag') return `<span class="MLzEtG_tag${props.className ? ` ${markup(props.className)}` : ''}" data-tone="${props.tone ?? 'outline'}">${children}</span>`
  if (node.type === 'SettingsTag') return `<span class="${props.className ?? 'kode-settings-tag'}" data-tone="${props.tone ?? 'kind'}">${children}</span>`
  const attributes = Object.entries(props).filter(([key, value]) =>
    /^(className|type|role|data-|aria-)/.test(key) && value !== undefined)
    .map(([key, value]) => ` ${key === 'className' ? 'class' : key}="${markup(String(value))}"`).join('')
  const style = props.style?.transform ? ` style="transform:${props.style.transform}"` : ''
  if (node.type === 'Button') return `<button${attributes} data-variant="${props.variant}">${children}</button>`
  if (node.type === 'Switch') return `<button type="button" role="switch" aria-checked="${Boolean(props.checked)}" aria-label="${markup(String(props.label ?? ''))}" style="width:36px;height:20px;flex:none;padding:0;border:0;border-radius:999px"><span></span></button>`
  if (node.type === 'input') return `<input${attributes}>`
  if (!['section', 'span', 'strong', 'div', 'label', 'p', 'details', 'summary'].includes(node.type)) return '<svg width="18" height="18"></svg>'
  return `<${node.type}${attributes}${style}>${children}</${node.type}>`
}

test('update settings keep action and channel geometry across themes and widths', t => {
  const chrome = resolveChrome()
  if (!chrome) return t.skip('headless Chrome is not installed')
  const ui = fixture()
  ui.settings()
  t.after(ui.dispose)
  const update = { version: '2.0.0', manual: true, manualReason: 'unsigned-installation', body: 'Bug fixes & glass polish' }
  ui.update({ update, currentVersion: '1.0.0' })
  const manual = markup(ui.settings())
  const download = downloaded => {
    ui.update({ update: { version: '2.0.0' }, phase: 'downloading', downloaded, contentLength: downloaded ? 100 : null })
    return markup(ui.settings())
  }
  const frames = [
    ['wide', 640, manual], ['narrow', 420, manual],
    ['quarter', 640, download(25)], ['half', 640, download(50)], ['unknown', 420, download(0)],
  ].map(([id, width, html]) => `<div id="${id}" class="kode-settings-page" style="width:${width}px"><div class="kode-account-settings">${html}</div></div>`).join('')
  const dir = mkdtempSync(join(tmpdir(), 'kode-update-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const page = join(dir, 'update.html')
  writeFileSync(page, `<!doctype html><meta charset="utf-8">
    <style>
      body{font:14px system-ui;--dsw-alias-settings-card-stroke:#666;--dsw-alias-border-l2:#aaa;--dsw-radius-md:12px;--dsw-radius-xl:12px;--dsw-alias-state-business-primary:#3169db;--dsw-alias-bg-module-platform:#f5f6f7}
      body[data-ds-dark-theme]{--dsw-alias-settings-card-stroke:#bbb;--dsw-alias-bg-module-platform:#353638}
      .MLzEtG_tag{display:inline-flex;align-items:center;border-radius:999px;padding:1px 8px;font-size:11px;line-height:17px;font-weight:500;white-space:nowrap}
      button{font:inherit;padding:4px 12px}
      .kode-settings-page{height:auto!important}
    </style>
    <style id="kode">${runtimeCss()}</style>${frames}<pre id="result"></pre>
    <script>
      const metrics = id => {
        const root = document.getElementById(id)
        const find = selector => root.querySelector(selector)
        const rect = selector => find(selector).getBoundingClientRect()
        const card = getComputedStyle(find('.kode-settings-card'))
        const buttons = [...root.querySelectorAll('button')].map(button => button.getBoundingClientRect())
        const track = find('.kode-update-progress-track')
        return {
          border: parseFloat(card.borderLeftWidth), stroke: card.borderLeftColor, padding: parseFloat(card.paddingLeft),
          tag: parseFloat(getComputedStyle(find('.MLzEtG_tag') ?? root).fontSize),
          tagRadius: parseFloat(getComputedStyle(find('.MLzEtG_tag') ?? root).borderRadius),
          capabilityTone: find('.kode-update-capability')?.dataset.tone ?? null,
          notesPadding: find('.kode-update-notes') ? parseFloat(getComputedStyle(find('.kode-update-notes')).paddingLeft) : null,
          notesRadius: find('.kode-update-notes') ? parseFloat(getComputedStyle(find('.kode-update-notes')).borderRadius) : null,
          title: parseFloat(getComputedStyle(find('strong')).fontSize),
          spacing: buttons[1] ? Math.max(buttons[1].left - buttons[0].right, buttons[1].top - buttons[0].bottom) : 0,
          actionTop: buttons[0].top - rect('.kode-update-title').top,
          channelGap: rect('.kode-update-channel').top - rect('.kode-account-actions').bottom,
          switchWidth: rect('[role="switch"]').width, switchHeight: rect('[role="switch"]').height,
          overflow: find('.kode-settings-card').scrollWidth - find('.kode-settings-card').clientWidth,
          variant: root.querySelectorAll('button')[1]?.dataset.variant,
          progress: track && rect('.kode-update-progress-bar').width / track.clientWidth,
          animation: track && getComputedStyle(find('.kode-update-progress-bar')).animationName,
          note: parseFloat(getComputedStyle(find('.kode-update-row .kode-config-note') ?? root).fontSize),
        }
      }
      const wide = metrics('wide')
      document.body.dataset.dsDarkTheme = ''
      const results = { wide, dark: metrics('wide'), narrow: metrics('narrow'), quarter: metrics('quarter'), half: metrics('half'), unknown: metrics('unknown') }
      document.getElementById('kode').sheet.disabled = true
      results.baseline = metrics('wide')
      document.getElementById('result').textContent = JSON.stringify(results)
    </script>`)
  const html = execFileSync(chrome, [...headlessArgs, '--force-prefers-reduced-motion', `--user-data-dir=${dir}`, '--dump-dom', `file://${page}`], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })
  const { wide, dark, narrow, quarter, half, unknown, baseline } = JSON.parse(html.match(/<pre id="result">(.*?)<\/pre>/s)[1])
  for (const panel of [wide, dark, narrow]) {
    assert.ok(panel.border > baseline.border)
    assert.equal(panel.padding, 16)
    assert.ok(panel.tag < panel.title && panel.note < panel.title)
    assert.ok(panel.tagRadius >= 999, `DSH Tag uses capsule radius (got ${panel.tagRadius})`)
    assert.equal(panel.capabilityTone, 'warning')
    assert.equal(panel.notesPadding, 12)
    assert.equal(panel.notesRadius, 12)
    assert.ok(panel.spacing >= 8, JSON.stringify(panel))
    assert.ok(panel.channelGap > 0)
    assert.equal(panel.overflow, 0)
    assert.equal(panel.variant, 'outline')
    assert.deepEqual([panel.switchWidth, panel.switchHeight], [36, 20])
  }
  assert.notEqual(wide.stroke, dark.stroke)
  assert.ok(narrow.actionTop > wide.actionTop)
  assert.equal(quarter.progress, 0.25)
  assert.equal(half.progress, 0.5)
  assert.ok(unknown.progress > 0)
  assert.equal(unknown.animation, 'none')
  t.diagnostic(JSON.stringify({ wide, dark, narrow, quarter: quarter.progress, half: half.progress, unknown: unknown.progress }))
})
