import { readSection } from '../scripts/client-section.js'
/** The counted PA/Partner pill must stay translated and single-line in every client language. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { check, dictionaries, readTable } from '../scripts/i18n-table.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const client = new URL('../src/agent-client/', import.meta.url)
const [sidebar, stylesSource, paSource, table] = await Promise.all([
  readFileSync(new URL('workspace-sidebar.js', client), 'utf8'),
  readSection('styles.js'),
  readSection('pa-cockpit.js'),
  readTable(),
])
const languages = table.$languages
const dicts = dictionaries(table)
const interpolate = (text, params) => params
  ? text.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
  : text
const kodeT = (lang, key, params) => interpolate(dicts[lang]?.[key] ?? dicts.en[key] ?? key, params)

const css = (source, marker, tail) => {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `${marker} exists`)
  const bodyStart = start + marker.length
  return source.slice(bodyStart, tail ? source.indexOf(tail, bodyStart) : source.lastIndexOf('`'))
}
const stylesCss = css(stylesSource, 'style.textContent = `')
const paCss = css(paSource, 'const PA_STYLES = `', '`\n\n  function installPaCockpitStyles')

const avatar = '<span class="kode-agent-avatar" style="width:32px;height:32px"><span class="kode-agent-avatar-art" style="background:#334155"></span><span class="kode-agent-avatar-face"></span><span class="kode-agent-avatar-dot"></span></span>'
const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const card = ({ id, name, sub, badge, state = 'awaiting', selected = false, time = '' }) => `
  <div class="kode-bot-line" id="${id}" data-bot-state="${state}"${selected ? ' data-selected="true"' : ''}>
    <div class="kode-bot-aura-glow" aria-hidden="true"><div class="kode-bot-outer-aura"></div></div>
    <div class="kode-bot-row kode-bot-item has-banner is-image${selected ? ' is-selected' : ''}" style="--kode-bot-banner-img:linear-gradient(115deg,#0e1118,#3a1a2e,#111827)">
      <button type="button" class="kode-bot-open" aria-label="${escapeHtml(name)}"></button>
      <span class="kode-bot-avatar-frame">${avatar}</span>
      <span class="kode-bot-meta">
        <span class="kode-bot-meta-top"><span class="kode-bot-name-wrap"><span class="kode-bot-name">${escapeHtml(name)}</span></span>${time ? `<span class="kode-bot-time">${time}</span>` : ''}</span>
        <span class="kode-bot-meta-bottom"><span class="kode-bot-sub">${escapeHtml(sub)}</span>${badge}</span>
      </span>
    </div>
  </div>`

function html(lang) {
  const counted = kodeT(lang, '{n} 计划待审', { n: 7 })
  const plain = kodeT(lang, '计划待审')
  const title = kodeT(lang, '计划等待你审阅')
  const aria = kodeT(lang, '待办：{label}，{title}', { label: counted, title })
  const paBadge = `<button type="button" class="kode-pending-badge" id="${lang}-counted" data-kind="plan-review" title="${escapeHtml(title)}" aria-label="${escapeHtml(aria)}">${escapeHtml(counted)}</button>`
  const plainBadge = `<button type="button" class="kode-pending-badge" id="${lang}-plain" data-kind="plan-review" title="${escapeHtml(title)}">${escapeHtml(plain)}</button>`
  return `<div class="sidebar" data-lang="${lang}">
    <div class="kode-unified-workspaces"><div class="kode-pa-sidebar-entry" data-kode-pa-sidebar-card="bot-card-b"><div class="kode-bots-list is-sections">
      ${card({ id: `${lang}-pa`, name: '智姬', sub: kodeT(lang, '已沉淀 {sop} 条 SOP · {pending} 项提案待审', { sop: 12, pending: 2 }), badge: paBadge, selected: true })}
    </div></div>
    <section class="kode-bots-section"><div class="kode-bots-section-body"><div class="kode-bots-list is-sections">
      ${card({ id: `${lang}-partner`, name: 'Yuzu PM', sub: kodeT(lang, '你：{text}', { text: 'How do I start?' }), badge: plainBadge, time: '04:18 PM', selected: true })}
    </div></div></section>
  </div>`
}

test('counted pending pills are localized keys, not runtime Chinese composites', () => {
  assert.deepEqual(check(table), [])
  assert.match(sidebar, /count > 1 \? kodeT\(badge\.countLabel, \{ n: count \}\) : kodeT\(badge\.label\)/)
  assert.match(sidebar, /'aria-label': kodeT\('待办：\{label\}，\{title\}'/)
  // The hover tooltip is a dictionary key too: shipping badge.title raw would show Chinese in every locale.
  assert.match(sidebar, /const title = kodeT\(badge\.title\)/)
  assert.match(sidebar, /'aria-label': kodeT\('待办：\{label\}，\{title\}', \{ label, title \}\)/)
  assert.match(sidebar, /className: 'kode-pending-badge', 'data-kind': kind, title, 'aria-label'/)
  assert.match(sidebar, /className: 'kode-pending-badge', 'data-kind': kind, title \}, label\)/)
  assert.doesNotMatch(sidebar, /title: badge\.title/)
  assert.doesNotMatch(sidebar.slice(sidebar.indexOf('  // Codex-style trailing badge'), sidebar.indexOf('  function SessionStatusAvatars(')), /\$\{count\} \$\{badge\.label\}/)
  for (const key of ['{n} 计划待审', '{n} 待确认', '{n} 待回答', '待办：{label}，{title}', '计划待审', '计划等待你审阅']) {
    assert.ok(table.messages[key], `"${key}" has no row`)
    for (const language of languages.filter(id => id !== table.$source)) {
      assert.ok(table.messages[key][language], `"${key}" has no ${language}`)
    }
  }
  assert.equal(table.messages['{n} 计划待审'].en, '{n} pending')
  assert.match(stylesCss, /\.kode-pending-badge\{[^}]*flex:0 1 auto[^}]*min-width:0[^}]*max-width:min\(56%,112px\)/)
  assert.match(stylesCss, /\.kode-pending-badge\{[^}]*text-overflow:ellipsis[^}]*white-space:nowrap/)
})

test('rendered sidebar pills keep a single line and no Chinese source in all languages', { skip: !resolveChrome() }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pa-i18n-ui-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const page = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: page.id, html: `<!doctype html><html><head><meta charset="utf-8"/><style>
      :root{--dsw-specific-sidebar-fill:#1b1d24;--dsw-alias-bg-base:#111318;--dsw-alias-bg-layer-1:#1d212b;--dsw-alias-bg-module-platform:#242834;--dsw-alias-label-primary:#eef2f9;--dsw-alias-label-secondary:#a0a9bc;--dsw-alias-label-tertiary:#70798f;--dsw-alias-border-l1:rgba(255,255,255,.16);--dsw-alias-border-l2:rgba(255,255,255,.10);--dsw-alias-border-l3:rgba(255,255,255,.06);--dsw-radius-md:8px}
      body{margin:0;padding:12px;display:flex;gap:16px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#0c0d11;color:#eef2f9}
      .sidebar{width:240px;padding:8px;background:var(--dsw-specific-sidebar-fill);border-radius:10px;box-sizing:border-box}
      ${stylesCss}
      ${paCss}
      .kode-bot-line,.kode-bot-row{transition:none!important}
    </style></head><body data-ds-dark-theme class="kode-motion-paused">${languages.map(html).join('')}</body></html>` })
    const result = await cdp('Runtime.evaluate', { returnByValue: true, expression: `(() => {
      const out = []
      for (const sidebar of document.querySelectorAll('.sidebar')) {
        const row = sidebar.querySelector('.kode-bot-line')
        const meta = row.querySelector('.kode-bot-meta').getBoundingClientRect()
        const avatar = row.querySelector('.kode-bot-avatar-frame').getBoundingClientRect()
        const pills = [...sidebar.querySelectorAll('.kode-pending-badge')].map(el => {
          const r = el.getBoundingClientRect(), cs = getComputedStyle(el)
          return { id: el.id, text: el.textContent, title: el.title, aria: el.getAttribute('aria-label'),
            height: r.height, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
            whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow }
        })
        out.push({ lang: sidebar.dataset.lang, rowHeight: row.getBoundingClientRect().height,
          metaLeft: meta.left, avatarRight: avatar.right, pills })
      }
      return out
    })()` })
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.text)
    const sources = new Set(Object.keys(table.messages))
    for (const column of result.result.value) {
      assert.ok(column.avatarRight <= column.metaLeft + 1, `${column.lang}: avatar overlaps the name column`)
      assert.ok(column.rowHeight <= 60, `${column.lang}: card grew to ${column.rowHeight}px`)
      for (const pill of column.pills) {
        assert.equal(pill.whiteSpace, 'nowrap', `${pill.id}: wraps`)
        assert.equal(pill.textOverflow, 'ellipsis', `${pill.id}: no ellipsis fallback`)
        assert.ok(pill.height <= 16, `${pill.id}: ${pill.height}px tall (wrapped)`)
        assert.ok(pill.scrollWidth <= pill.clientWidth + 1, `${pill.id}: "${pill.text}" is clipped`)
        if (column.lang !== table.$source) {
          for (const text of [pill.text, pill.title, pill.aria]) {
            assert.ok(!sources.has(text), `${column.lang}: untranslated source copy "${text}"`)
          }
        }
        assert.ok(!/\{(\w+)\}/.test(pill.text), `${pill.id}: unresolved placeholder in "${pill.text}"`)
      }
      assert.equal(column.pills[0].text, kodeT(column.lang, '{n} 计划待审', { n: 7 }), `${column.lang}: counted pill shows the locale dictionary`)
    }
    assert.equal(result.result.value.length, languages.length)
  } finally {
    ws?.close()
    await chrome.close()
  }
})
