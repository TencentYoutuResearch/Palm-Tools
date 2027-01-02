import { readSection } from '../scripts/client-section.js'
/**
 * Genre II · Liquid Glass floating dual-island partner topbar contract & Chromium geometry suite.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import * as headlessChrome from './headless-chrome.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createPartnerTopbarLayout } from '../src/partner-topbar-layout.js'

const { launchHeadlessChrome, resolveChrome } = headlessChrome
const skipChrome = !resolveChrome()
  ? 'headless Chrome is not installed'
  : launchHeadlessChrome ? false : 'test/headless-chrome.js does not export launchHeadlessChrome() yet'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const stylesSource = readSection('styles.js')
const topbarSource = read('../src/agent-client/partner-topbar.js')
const botProfileSource = read('../src/agent-client/bot-profile.js')
const messagesTable = JSON.parse(read('../locale/table/messages.json'))
const layout = createPartnerTopbarLayout()

function extractPartnerTopbarCss() {
  const marker = '/* Genre II · Liquid Glass floating dual-island partner topbar (partner sessions only). */'
  const start = stylesSource.indexOf(marker)
  assert.ok(start >= 0, 'styles.js contains the Genre II partner topbar CSS section')
  const end = stylesSource.indexOf('\n`\n', start)
  assert.ok(end > start, 'styles.js terminates the template block after the Genre II CSS section')
  return stylesSource.slice(start, end)
}

function extractMacosHeaderCss() {
  const start = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const end = stylesSource.indexOf('html[data-kode-platform=macos] [data-sidebar-drawer] > [data-shell-leading]', start)
  assert.ok(start >= 0 && end > start, 'styles.js contains the macOS header and content chrome rules')
  const lineageStart = stylesSource.indexOf('.kode-lineage-parent{')
  const lineageEnd = stylesSource.indexOf('nav:has(~div > [data-slot="conversation.session.header.actions"])', lineageStart)
  assert.ok(lineageStart >= 0 && lineageEnd > lineageStart, 'styles.js contains lineage crumb rules')
  const sceneStart = stylesSource.indexOf('@property --kode-scene-scrim-alpha{')
  const sceneEnd = stylesSource.indexOf('[data-conversation-content][data-kode-scene] [data-composer-seat]', sceneStart)
  assert.ok(sceneStart >= 0 && sceneEnd > sceneStart, 'styles.js contains scene wallpaper rules')
  return `${stylesSource.slice(lineageStart, lineageEnd)}\n${stylesSource.slice(sceneStart, sceneEnd)}\n${stylesSource.slice(start, end)}`
}

const decodedPngCache = new WeakMap()

function decodePngPixel(pngBuffer, sampleX, sampleY) {
  let decoded = decodedPngCache.get(pngBuffer)
  if (!decoded) {
    let off = 8
    let width = 0
    let height = 0
    let colorType = 6
    const idat = []
    while (off < pngBuffer.length) {
      const len = pngBuffer.readUInt32BE(off)
      const type = pngBuffer.toString('ascii', off + 4, off + 8)
      const data = pngBuffer.subarray(off + 8, off + 8 + len)
      if (type === 'IHDR') {
        width = data.readUInt32BE(0)
        height = data.readUInt32BE(4)
        colorType = data[9]
      } else if (type === 'IDAT') {
        idat.push(data)
      }
      off += 12 + len
    }
    const raw = inflateSync(Buffer.concat(idat))
    const bpp = colorType === 6 ? 4 : 3
    const stride = width * bpp
    const pixels = Buffer.alloc(height * stride)
    const paeth = (a, b, c) => {
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
    }
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)]
      for (let x = 0; x < stride; x++) {
        const val = raw[y * (stride + 1) + 1 + x]
        const a = x >= bpp ? pixels[y * stride + x - bpp] : 0
        const b = y > 0 ? pixels[(y - 1) * stride + x] : 0
        const c = x >= bpp && y > 0 ? pixels[(y - 1) * stride + x - bpp] : 0
        pixels[y * stride + x] = filter === 1 ? (val + a) & 255
          : filter === 2 ? (val + b) & 255
          : filter === 3 ? (val + ((a + b) >> 1)) & 255
          : filter === 4 ? (val + paeth(a, b, c)) & 255
          : val
      }
    }
    decoded = { width, height, bpp, stride, pixels }
    decodedPngCache.set(pngBuffer, decoded)
  }
  const { width, height, bpp, stride, pixels } = decoded
  const px = Math.min(width - 1, Math.max(0, Math.round(sampleX)))
  const py = Math.min(height - 1, Math.max(0, Math.round(sampleY)))
  const i = py * stride + px * bpp
  return { r: pixels[i], g: pixels[i + 1], b: pixels[i + 2] }
}

function contrastRatioRgb(fg, bg) {
  const lum = ({ r, g, b }) => {
    const f = v => {
      const s = v / 255
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  const l1 = lum(fg)
  const l2 = lum(bg)
  return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)
}

function parseCssColor(str) {
  const m = str && str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] }
  const s = str && str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/)
  return s ? { r: Math.round(+s[1] * 255), g: Math.round(+s[2] * 255), b: Math.round(+s[3] * 255), a: s[4] === undefined ? 1 : +s[4] } : null
}

function extractProductionBotSettingsTabs() {
  const match = botProfileSource.match(/const BOT_SETTINGS_TABS = \[([\s\S]*?)\n\s*\]/)
  assert.ok(match, 'bot-profile.js declares production BOT_SETTINGS_TABS')
  const rows = [...match[1].matchAll(/\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/g)].map(([, id, label]) => [id, label])
  assert.ok(rows.length > 0, 'BOT_SETTINGS_TABS has entries')
  return rows
}

test('layout tiers and fold modes classify outer row widths deterministically', () => {
  assert.equal(layout.widthTier(null), 'full')
  assert.equal(layout.widthTier(0), 'full')
  assert.equal(layout.widthTier(1040), 'full')
  assert.equal(layout.widthTier(721), 'full')
  assert.equal(layout.widthTier(720), 'compact')
  assert.equal(layout.widthTier(576), 'compact')
  assert.equal(layout.widthTier(540), 'narrow')
  assert.equal(layout.widthTier(420), 'narrow')
  assert.equal(layout.widthTier(400), 'ultra')
  assert.equal(layout.widthTier(380), 'ultra')

  assert.deepEqual(layout.foldMode('full'), { foldActions: false, foldUtilities: false, compactParent: false, maxSegTabs: 2 })
  assert.deepEqual(layout.foldMode('compact'), { foldActions: false, foldUtilities: true, compactParent: false, maxSegTabs: 2 })
  assert.deepEqual(layout.foldMode('narrow'), { foldActions: true, foldUtilities: true, compactParent: false, maxSegTabs: 2 })
  assert.deepEqual(layout.foldMode('ultra'), { foldActions: true, foldUtilities: true, compactParent: true, maxSegTabs: 2 })
})

test('partitionViews implements Plan A: left island shows 对话 | 设置, trajectory & extension views move into unified ⋯ menu with no standalone orb', () => {
  const tabs = [
    { id: 'chat', label: '对话' },
    { id: 'trajectory', label: '轨迹' },
    { id: 'kode-bot-settings', label: '设置' },
  ]
  const normal = layout.partitionViews({ tabs, selectedId: 'chat', unpinned: [], hasEntryActions: true, maxSegTabs: 2 })
  assert.equal(normal.active.id, 'chat')
  assert.equal(normal.isSettingsActive, false)
  assert.equal(normal.settingsTab?.id, 'kode-bot-settings')
  assert.deepEqual(normal.visibleTabs.map(t => t.id), ['chat', 'kode-bot-settings'])
  assert.deepEqual(normal.moreEntries.map(t => t.id), ['trajectory'], 'low-frequency trajectory moves into unified ⋯ menu')
  assert.equal(normal.currentInMore, false)
  assert.equal(normal.hasMoreMenu, true, 'unified ⋯ menu hosts trajectory and entry actions')
  assert.equal(normal.showMoreOrb, false, 'Plan A eliminates standalone ⊞+ orb')

  const settingsActive = layout.partitionViews({ tabs, selectedId: 'kode-bot-settings', unpinned: [], hasEntryActions: true, maxSegTabs: 2 })
  assert.equal(settingsActive.active.id, 'kode-bot-settings')
  assert.equal(settingsActive.isSettingsActive, true)
  assert.deepEqual(settingsActive.visibleTabs.map(t => t.id), ['chat', 'kode-bot-settings'])
  assert.equal(settingsActive.currentInMore, false)
  assert.equal(settingsActive.showMoreOrb, false)

  const traceActive = layout.partitionViews({ tabs, selectedId: 'trajectory', unpinned: [], hasEntryActions: true, maxSegTabs: 2 })
  assert.equal(traceActive.active.id, 'trajectory')
  assert.equal(traceActive.currentInMore, true)
  assert.equal(traceActive.moreEntries[0].active, true)

  const extraTabs = [...tabs, { id: 'custom-board', label: '看板' }]
  const overflowed = layout.partitionViews({ tabs: extraTabs, selectedId: 'custom-board', unpinned: ['custom-board'], hasEntryActions: true, maxSegTabs: 2 })
  assert.deepEqual(overflowed.visibleTabs.map(t => t.id), ['chat', 'kode-bot-settings'])
  assert.deepEqual(overflowed.moreEntries.map(t => t.id), ['trajectory', 'custom-board'])
  // P3: pinned reflects !unpinned.includes(tab.id) matching upstream ConversationViewActionEntry.pinned
  assert.equal(overflowed.moreEntries[0].pinned, true, 'non-unpinned view in More preserves pinned=true')
  assert.equal(overflowed.moreEntries[1].pinned, false, 'manually unpinned view in More reports pinned=false')
  assert.equal(overflowed.currentInMore, true)
  assert.equal(overflowed.hasMoreMenu, true)
  assert.equal(overflowed.showMoreOrb, false)
})

test('P1 sessionHeader ⋯ menu resolves icons safely (never raw objects), maps separatorBefore, and invokes resolution.select(id) before dispose', () => {
  const executed = []
  const events = []
  const h = (type, props, ...children) => ({ $$typeof: 'react.element', type, props: props ?? {}, children })
  const isValidElement = value => Boolean(value && typeof value === 'object' && value.$$typeof === 'react.element')
  const MenuItemButton = function MenuItemButton() {}
  const CopyGlyph = function CopyGlyph() {}

  // Faithful upstream MenuRegistry.resolve() projection: strips `run` from MenuActionView,
  // exposes only `select(id)`, and aborts if `dispose()` runs before `select(id)`.
  const actionsById = new Map([
    ['export/copy-md', { run: () => { executed.push('copy-md'); events.push('run:copy-md') } }],
    ['export/download-log', { run: () => { executed.push('download-log'); events.push('run:download-log') } }],
    ['export/nested/copy-id', { run: () => { executed.push('copy-id'); events.push('run:copy-id') } }],
  ])
  const projectedViews = [
    { id: 'export/copy-md', label: '复制 Markdown', icon: { key: 'session.copy-md' } },
    { id: 'export/download-log', label: '下载日志', icon: { key: 'session.download-log', src: '/dl.svg' }, separatorBefore: true },
    { id: 'export/unknown-icon', label: '反馈', icon: { key: 'session.unregistered' }, danger: true },
    {
      id: 'export/nested',
      label: '调试工具',
      separatorBefore: true,
      children: [
        { id: 'export/nested/copy-id', label: '复制会话 ID', icon: { key: 'session.copy-md' } },
      ],
    },
  ]
  let disposed = false
  let resolvedTarget = null
  const menus = {
    resolve(target) {
      resolvedTarget = target
      return {
        source: {
          getSnapshot: () => projectedViews,
          subscribe: () => () => {},
        },
        ready: Promise.resolve(),
        select(id) {
          events.push(`select:${id}`)
          assert.equal(disposed, false, 'resolution.select(id) must be invoked BEFORE dispose()')
          const entry = actionsById.get(id)
          assert.ok(entry, `action callback exists for ${id}`)
          disposed = true
          entry.run()
        },
        dispose() {
          events.push('dispose')
          disposed = true
        },
      }
    },
  }

  let latestItems = []
  const binding = layout.bindSessionHeaderMenu(menus, 'sess-partner-1', next => { latestItems = next })
  assert.deepEqual(resolvedTarget, { kind: 'sessionHeader', value: { sessionId: 'sess-partner-1' } })
  assert.equal(latestItems.length, 4)

  // Simulate ConversationSessionHeader's scoped renderSlot throwing UnauthorizedSlotError for 'contextMenu.icon',
  // forcing fallback to avatarContext.slots.entriesOfSlot('contextMenu.icon') + safe img/undefined fallback.
  const scopedRenderSlot = name => {
    if (name === 'contextMenu.icon') throw new Error('UnauthorizedSlotError: contextMenu.icon')
    return null
  }
  const slots = {
    entriesOfSlot(name) {
      if (name !== 'contextMenu.icon') return []
      return [{ options: { key: 'session.copy-md' }, component: CopyGlyph }]
    },
  }
  const dismiss = () => {
    events.push('dismiss')
    binding.dispose()
  }

  const rows = layout.renderResolvedSessionMenuItems(latestItems, {
    h,
    MenuItemButton,
    isValidElement,
    renderSlot: scopedRenderSlot,
    slots,
    onSelect: id => binding.select(id),
    onDismiss: dismiss,
  })

  // Assert no row EVER receives a plain { key, src? } object as MenuItemButton.icon
  const itemRows = rows.filter(node => node.type === MenuItemButton)
  assert.equal(itemRows.length, 4)
  for (const row of itemRows) {
    const icon = row.props.icon
    assert.ok(icon === undefined || isValidElement(icon) || typeof icon === 'string' || typeof icon === 'number',
      `MenuItemButton.icon must be a valid ReactNode or undefined, never a plain object (got ${JSON.stringify(icon)})`)
  }
  assert.equal(itemRows[0].props.icon.type, CopyGlyph, 'registered contextMenu.icon resolves through slots fallback when scoped renderSlot throws')
  assert.equal(itemRows[1].props.icon.type, 'img', 'icon with src falls back safely to <img> when no slot component is registered')
  assert.equal(itemRows[1].props.separatorBefore, true, 'separatorBefore is forwarded to MenuItemButton')
  assert.equal(itemRows[2].props.icon, undefined, 'unregistered icon without src resolves to undefined (never plain object)')
  assert.equal(itemRows[2].props.danger, true, 'danger flag is forwarded')
  assert.ok(rows.some(node => node.props?.role === 'separator'), 'separatorBefore on nested group emits a separator before group heading')
  assert.equal(itemRows[3].props.icon.type, CopyGlyph, 'nested child item resolves icon safely')

  // Also verify authorized renderSlot('contextMenu.icon', { icon }, { entryKey }) path (matching upstream View.tsx)
  const slotCalls = []
  const authorizedRows = layout.renderResolvedSessionMenuItems([projectedViews[0]], {
    h,
    MenuItemButton,
    isValidElement,
    renderSlot: (name, owner, opts) => {
      slotCalls.push({ name, owner, opts })
      return h('span', { className: 'slot-glyph' })
    },
    slots,
    onSelect: () => {},
    onDismiss: () => {},
  })
  assert.deepEqual(slotCalls, [{ name: 'contextMenu.icon', owner: { icon: { key: 'session.copy-md' } }, opts: { entryKey: 'session.copy-md' } }])
  assert.equal(authorizedRows[0].props.icon.props.className, 'slot-glyph')

  // Trigger click on "复制 Markdown" -> MUST invoke resolution.select('export/copy-md') BEFORE dismiss/dispose
  itemRows[0].props.onSelect()
  assert.deepEqual(executed, ['copy-md'])
  assert.deepEqual(events.slice(0, 3), ['select:export/copy-md', 'run:copy-md', 'dismiss'])
})

test('resolveStatusBadge reflects awaiting, running, delegating and hides idle/done', () => {
  assert.deepEqual(layout.resolveStatusBadge({ isPartnerMain: true, sessionStatus: { pendingInteraction: { kind: 'approval' } } }), { state: 'awaiting', labelKey: '待确认' })
  assert.deepEqual(layout.resolveStatusBadge({ isPartnerMain: true, partnerVisualState: 'awaiting' }), { state: 'awaiting', labelKey: '待确认' })
  assert.deepEqual(layout.resolveStatusBadge({ isPartnerMain: true, sessionStatus: { running: true } }), { state: 'running', labelKey: '运行中' })
  assert.deepEqual(layout.resolveStatusBadge({ isPartnerMain: true, partnerVisualState: 'delegating' }), { state: 'delegating', labelKey: '委派中' })
  assert.equal(layout.resolveStatusBadge({ isPartnerMain: true, partnerVisualState: 'done' }), null)
  assert.equal(layout.resolveStatusBadge({ isPartnerMain: true, partnerVisualState: 'idle' }), null)
  assert.deepEqual(layout.resolveStatusBadge({ isPartnerMain: false, sessionStatus: { pendingInteraction: { kind: 'question' } }, partnerVisualState: 'idle' }), { state: 'awaiting', labelKey: '待确认' })
  assert.equal(layout.resolveStatusBadge({ isPartnerMain: false, sessionStatus: { running: false }, partnerVisualState: 'delegating' }), null)
})

test('compiled client wires partner-only Liquid Glass header, real lineage & tool slots, per-segment context menu, GPU degradation, macOS drag regions, and 8-language i18n', async () => {
  const compiled = await readAgentClientSource()
  assert.match(compiled, /function PartnerLiquidGlassHeader\(/, 'PartnerLiquidGlassHeader is included in agent-client bundle')
  assert.match(compiled, /if \(useLiquidGlass\)\s*\{\s*return h\(PartnerLiquidGlassHeader/, 'BotSettingsHeader renders PartnerLiquidGlassHeader only for eligible active partner sessions')
  assert.match(compiled, /return h\(native, \{ \.\.\.props, useConversationViews \}\)/, 'non-partner and blank sessions still render native header')
  assert.match(topbarSource, /observer\.observe\(row, \{ box: 'border-box' \}\)/, 'ResizeObserver observes the outer full-width row, not a shrinking child')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.lineage', lineageOwner, \{ fallback: titleNode \}\)/, 'renders real lineage slot for subagent segments preserving sibling switcher')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.lineage', lineageOwner, \{ fallback: null \}\)/, 'renders real lineage slot for non-subagent segments')
  assert.match(topbarSource, /lineageSessionId: summary\.id,\s*displayTitle: summary\.displayTitle,\s*\.\.\.\(last \? \{\} : \{ openTitle: \(\) => \{ open\?\.\(summary\.id\) \} \}\)/, 'passes native lineage owner props including openTitle for ancestors')
  assert.match(topbarSource, /getTriggerProps\(\{ kind: 'session', value: \{ sessionId: summary\.id, displayTitle: summary\.displayTitle \} \}\)/, 'binds context menu trigger per ancestry segment, not on the outer nav')
  assert.doesNotMatch(topbarSource, /h\('nav', \{[^}]*\.\.\.sessionMenuTrigger/, 'outer nav never carries current-session context menu trigger')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.actions'/, 'renders real header.actions slot')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.utilities'/, 'renders real header.utilities slot')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.corner'/, 'renders real header.corner slot')
  assert.match(topbarSource, /renderSlot\('conversation\.session\.header\.views\.actions'/, 'renders real entry-customization slot inside unified ⋯ menu')
  assert.doesNotMatch(topbarSource, /kode-pg-more-orb|kode-pg-settings-btn/, 'Plan A removes duplicate right-island settings gear and standalone ⊞+ orb')
  assert.match(topbarSource, /handleSegKeyDown/, 'segmented tablist supports WAI-ARIA arrow-key keyboard navigation')
  assert.doesNotMatch(topbarSource, /会话日志|session-log/i, 'never renders a mock session log icon')
  assert.doesNotMatch(topbarSource, /kode-pa-brand/, 'never reuses PA flex:none brand class')

  const css = extractPartnerTopbarCss()
  assert.match(css, /--kode-float-radius-island:999px;[\s\S]*--kode-float-radius-card:16px;[\s\S]*--kode-float-radius-seg:999px;[\s\S]*--kode-float-radius-btn:999px;/, 'U1 defines 999px full-pill topbar tokens while preserving 16px card radius')
  assert.match(css, /\.kode-pg-tools-tray\[data-tray-mode="all"\]\[data-tray-open="true"\],[\s\S]*?border-radius:var\(--kode-float-radius-card,16px\);/, 'expanded tools overflow tray keeps 16px card radius instead of stretching into an oval')
  assert.match(stylesSource, /\.kode-preview \.kode-preview-glass\{[^}]*border-radius:var\(--kode-float-radius-card,16px\);/, 'media preview card keeps 16px card radius instead of topbar pill radius')
  assert.match(css, /--kode-float-blur:blur\(26px\) saturate\(180%\);/, 'U1 defines unified blur(26px) saturate(180%) token')
  assert.match(css, /--kode-float-card-blur:blur\(28px\) saturate\(190%\);/, 'Bug #3 defines unified 28px/190% card & sidebar glass blur token')
  assert.match(css, /aside\[data-session-panel\],[\s\S]*?\[data-chat-aside\] \[data-session-panel\]\{[^}]*border-radius:var\(--kode-float-radius-card,16px\);[^}]*backdrop-filter:none;/, 'Scheme 1 upgrades aside[data-session-panel] to 16px zero-blur clean translucent surface beating upstream .panel')
  assert.match(css, /div\[data-menu-material\]\{[^}]*--dsw-menu-backdrop-filter:var\(--kode-float-card-blur[^}]*border-radius:var\(--kode-float-radius-card,16px\);[^}]*backdrop-filter:none;/, 'Bug #3 upgrades dropdown/⋯ div[data-menu-material] to 16px unified frosted glass while keeping host non-Backdrop-Root for submenus')
  assert.match(css, /\.kode-pg-avatar\{[^}]*border-radius:50%;[^}]*corner-shape:round;/, 'partner topbar .kode-pg-avatar pairs border-radius:50% with corner-shape:round to keep circular ring without superellipse squaring')
  assert.match(css, /\.kode-pg-status::before\{[^}]*border-radius:50%;[^}]*corner-shape:round;/, 'partner topbar .kode-pg-status::before dot pairs border-radius:50% with corner-shape:round')
  assert.match(css, /\.kode-pg-status\[data-tone="awaiting"\]\{[^}]*color:#6e3400;/, 'light awaiting status uses #6e3400 (>= 5.0:1 over worst-case black poster)')
  assert.match(css, /body\[data-ds-dark-theme\] \.kode-pg-status\[data-tone="awaiting"\]\{[^}]*color:#fcd34d;/, 'dark awaiting status uses #fcd34d (>= 5.4:1 over worst-case white poster)')
  assert.match(css, /body\[data-kode-scene-motion\][^{]*\.kode-pg-island:not\(\.kode-pg-tools\)[^{]*\{[^}]*backdrop-filter:none;/, 'disables live backdrop-filter on islands via O(1) body[data-kode-scene-motion]')
  assert.match(css, /body\[data-kode-scene-motion\][^{]*\.kode-pg-tools::before[^{]*\{[^}]*backdrop-filter:none;/, 'disables live backdrop-filter on tools island backdrop via O(1) body[data-kode-scene-motion]')
  assert.doesNotMatch(css, /:has\([^)]*\[data-kode-scene-motion\]/, 'eliminates top-level ancestor :has(...[data-kode-scene-motion]) selectors in favor of O(1) body[data-kode-scene-motion]')
  assert.doesNotMatch(stylesSource, /--kode-seat-mid|--kode-seat-band|--kode-seat-floor|\[data-composer-seat\]::before/, 'eliminates dark/black opaque gradient walls on [data-composer-seat] and [data-composer-seat]::before over wallpaper')
  assert.doesNotMatch(css, /:where\([^)]*\)\s*>\s*:where\(\[data-composer-seat\]\)/, 'eliminates redundant 0-specificity :where(...) > :where([data-composer-seat]) rule')
  assert.match(css, /@supports \(animation-timeline:scroll\(\)\)\{\s*\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\]:not\(\[data-content-phase="hero"\]\):not\(\[data-content-phase="settling"\]\) \[data-conversation-scroll\]:has\(> \[data-composer-seat\]\):not\(:has\(\[data-conversation-composer-overlay\]\)\):not\(:has\(\.kode-bot-settings-view\)\) :is\(\[class\$="_viewArea"\],\.viewArea\) :is\(\.EvIC1a_root,\[class\$="_frame"\] > \[class\$="_root"\]\),\s*\[data-conversation-content\]\[data-kode-scene\]:not\(\[data-kode-scene-motion\]\):has\(\.kode-scene-video\[data-scene-mode="still"\]\):not\(\[data-content-phase="hero"\]\):not\(\[data-content-phase="settling"\]\) \[data-conversation-scroll\]:has\(> \[data-composer-seat\]\):not\(:has\(\[data-conversation-composer-overlay\]\)\):not\(:has\(\.kode-bot-settings-view\)\) :is\(\[class\$="_viewArea"\],\.viewArea\) :is\(\.EvIC1a_root,\[class\$="_frame"\] > \[class\$="_root"\]\)\{[^}]*mask-image:linear-gradient\(to bottom,#000 0%,#000 calc\(100% - var\(--dsh-composer-height,152px\) - 9px\),rgba\(0,0,0,\.48\) calc\(100% - var\(--dsh-composer-height,152px\) - 5px\),transparent calc\(100% - var\(--dsh-composer-height,152px\)\),transparent 100%\);/, 'motion and no-poster still-video scenes mask pure chat flow root (excluding [data-chat-aside]) right above composer (-9px..0px) without painting any dark gradient over video wallpaper')
  assert.match(css, /\[data-conversation-content\]\[data-kode-scene\]:not\(\[data-kode-scene-motion\]\):not\(\[data-content-phase="hero"\]\):not\(\[data-content-phase="settling"\]\):has\(\[data-conversation-scroll\] > \[data-composer-seat\]\):not\(:has\(\[data-conversation-composer-overlay\]\)\):not\(:has\(\.kode-bot-settings-view\)\)::before\{[^}]*z-index:7;[^}]*background-image:inherit;[^}]*mask-image:linear-gradient\(to bottom,transparent 0%,transparent calc\(100% - var\(--dsh-composer-height,152px\) - 9px\),rgba\(0,0,0,\.52\) calc\(100% - var\(--dsh-composer-height,152px\) - 5px\),rgba\(0,0,0,\.97\) calc\(100% - var\(--dsh-composer-height,152px\)\),#000 calc\(100% - var\(--dsh-composer-height,152px\) \+ 3px\),#000 100%\);/, 'static scenes fade scrolled prose tightly right before composer top (-9px..+3px, 97% at composer top) via wallpaper-inheriting ::before so final message 10px above seat stays 100% unclipped')
  assert.match(stylesSource, /\[data-phase="active"\] \[data-conversation-content\]\[data-kode-scene\] \[data-composer-seat\],\s*\[data-phase\] \[data-conversation-content\]\[data-kode-scene\] \[data-composer-seat\],[\s\S]*?\[data-conversation-content\]\[data-kode-scene\] div\[data-composer-seat\]\{background:transparent\}/, 'keeps [data-composer-seat] strictly background:transparent across active, settling, and hero wallpaper scenes')
  assert.doesNotMatch(stylesSource, /\[data-conversation-scroll\]\s*\{[^}]*transition:padding-inline-start 220ms/, 'removes 220ms layout transition on [data-conversation-scroll] to prevent per-frame full-tree reflow')
  assert.doesNotMatch(stylesSource, /\[data-global-panel\]\s*\{[^}]*transition:padding-inline-start 220ms/, 'removes 220ms layout transition on [data-global-panel] to prevent per-frame full-tree reflow')
  assert.doesNotMatch(stylesSource, /\[data-width-handle="(?:left|right)"\]\s*\{[^}]*transition:left 220ms/, 'removes 220ms layout transition on [data-width-handle]')
  assert.match(css, /\.kode-pg-drag-spacer\{[^}]*-webkit-app-region:drag;/, 'empty space between islands stays macOS draggable')
  assert.match(css, /\.kode-pg-island\{[^}]*-webkit-app-region:no-drag;/, 'glass islands opt out of macOS drag')
  assert.match(css, /--kode-pg-header-height:56px;/, 'compact/narrow tier defines 56px header height variable')
  assert.match(css, /--kode-pg-header-height:54px;/, 'ultra tier defines 54px header height variable')
  assert.match(css, /\[data-conversation-content\]:not\(\[data-kode-scene-motion\]\):not\(\[data-content-phase="hero"\]\)::after\{[^}]*background-image:inherit;[^}]*mask-image:linear-gradient\(to bottom,#000 0px,#000 calc\(var\(--kode-pg-scroll-top,66px\) - 28px\),rgba\(0,0,0,\.65\) calc\(var\(--kode-pg-scroll-top,66px\) - 14px\),transparent var\(--kode-pg-scroll-top,66px\)\);/, 'static/plain scenes fade scrolled text over top 28px via sibling [data-conversation-content]::after veil (excluding Hero) so [data-conversation-scroll] never becomes a backdrop root')
  assert.match(css, /\[data-conversation-content\]\[data-kode-scene-motion\]:not\(\[data-content-phase="hero"\]\) \[data-conversation-scroll\]\{[^}]*mask-image:linear-gradient\(to bottom,transparent 0px,transparent calc\(var\(--kode-pg-scroll-top,66px\) - 28px\),rgba\(0,0,0,\.35\) calc\(var\(--kode-pg-scroll-top,66px\) - 14px\),#000 var\(--kode-pg-scroll-top,66px\)\);/, 'motion scenes keep matching top 28px scrollport mask-image over live video wallpaper (excluding Hero)')
  assert.doesNotMatch(css, /:has\([^)]*\.kode-preview-glass/, 'removes dead .kode-preview-glass guard from [data-conversation-scroll] mask rule')
  assert.match(css, /\.kode-bot-settings-view\{[^}]*height:auto;[^}]*overflow:visible;/, 'removes nested scroll container on .kode-bot-settings-view to eliminate double sticky offset')
  assert.match(css, /\.kode-bot-settings-topbar\{[^}]*top:4px;/, 'pins .kode-bot-settings-topbar at top:4px inside padded scrollport')
  assert.match(css, /\[data-conversation-scroll\] \[data-chat-aside\] \[data-session-panel\]\{[^}]*top:0;/, 'removes double top offset on [data-session-panel] inside sticky [data-chat-aside]')
  assert.match(css, /:has\(> \[class\$="_sidebarCol"\]\) > \[class\$="_centerCol"\] :is\(\[data-phase\],\[data-phase\] > \[data-slot="conversation\.header"\]\) > header\[data-window-drag\]:has\(\[data-kode-partner-topbar\]\)\{[^}]*left:var\(--kode-header-drag-start,256px\);[^}]*padding-inline-start:0;/, 'Bug #1 starts partner header at --kode-header-drag-start so HEADER never covers sidebar +/◧')
  assert.match(stylesSource, /--kode-float-sidebar-top:8px;[\s\S]*--kode-float-sidebar-width:var\(--kode-float-sidebar-expanded-width,236px\);[\s\S]*--kode-header-drag-start:var\(--kode-float-topbar-left\);[\s\S]*--kode-float-topbar-left:72px;[\s\S]*--kode-float-sidebar-top:48px;[\s\S]*--kode-float-topbar-left:92px;/, '1-1B / 1-2 / 1-3 floating sidebar morphs 236px <-> 52px with top 8px/48px and header drag start 256px/92px/72px')
  assert.doesNotMatch(stylesSource, /\[class\*="logoRow"\]\[data-window-drag\] > \[class\*="brand"\]\s*\{\s*display:none;/, '1-1B preserves .brand / Kode logo in lower row instead of hiding it')
  assert.match(stylesSource, /var\(--kode-traffic-lights-inset,86px\)/, 'traffic-lights-inset fallback aligns with PR #449 86px')
  assert.doesNotMatch(stylesSource, /var\(--kode-traffic-lights-inset,78px\)/, 'legacy 78px traffic-lights-inset fallback removed')
  assert.match(stylesSource, /\[data-sidebar-toggle\]\s*\{[^}]*position:relative;[^}]*width:28px;[^}]*height:28px;[^}]*-webkit-app-region:no-drag;/, '1-1B / 1-2 / 1-3 houses ◧ toggle in-flow inside sidebar logoRow with -webkit-app-region:no-drag')

  const requiredKeys = ['待确认', '运行中', '委派中', '伙伴设置', '返回母会话：{name}', '视图切换', '更多工具', '更多视图与插件', '返回对话', '{label}（当前：{value}）', '按看板状态筛选']
  const langs = messagesTable.$languages.filter(lang => lang !== 'zh')
  for (const key of requiredKeys) {
    assert.ok(messagesTable.messages[key], `messages.json contains "${key}"`)
    for (const lang of langs) {
      assert.ok(typeof messagesTable.messages[key][lang] === 'string' && messagesTable.messages[key][lang].trim().length > 0, `"${key}" has ${lang} translation`)
    }
  }
})

test('headless Chrome: real macOS frame respects 62/56/56/54px tier heights, 0 overlap/overflow, real lineage context-menu isolation, production BOT_SETTINGS_TABS, >=4.5:1 contrast, GPU motion fallback, and drag geometry', { skip: skipChrome, timeout: 90000 }, async () => {
  const macosCss = extractMacosHeaderCss()
  const frameRailStart = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const frameRailEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] {', frameRailStart)
  const macosFrameRailCss = frameRailStart >= 0 && frameRailEnd > frameRailStart ? stylesSource.slice(frameRailStart, frameRailEnd) : ''
  const css = extractPartnerTopbarCss()
  const prodSettingsTabs = extractProductionBotSettingsTabs()
  assert.equal(prodSettingsTabs.length, 9, 'production BOT_SETTINGS_TABS exposes 9 horizontal section tabs')

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pg-topbar-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const html = `<!doctype html><html data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; }
      :root { --kode-macos-topbar-height: 38px; --dsw-specific-sidebar-fill: #eceff4; --dsw-alias-bg-base: #f5f6fa; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-module-platform: #eceff4; --dsw-alias-label-primary: #141923; --dsw-alias-label-secondary: #52575e; --dsw-alias-label-tertiary: #7d8390; --dsw-alias-border-l1: rgba(15,23,42,.14); --dsw-alias-border-l2: rgba(15,23,42,.10); --dsw-alias-interactive-bg-hover: rgba(15,23,42,.06); }
      body[data-ds-dark-theme] { --dsw-specific-sidebar-fill: #0d1018; --dsw-alias-bg-base: #101420; --dsw-alias-bg-layer-1: #1a2030; --dsw-alias-bg-module-platform: #1a2030; --dsw-alias-label-primary: #eef2fa; --dsw-alias-label-secondary: #a3a9b5; --dsw-alias-label-tertiary: #7b8496; --dsw-alias-border-l2: rgba(255,255,255,.12); background: #0b0e16; color: #eef2fa; }
      #root, [data-slot="root"] { display: block; }
      [data-slot="root"] > [class$="_frame"] { display: flex; height: 340px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); }
      [class$="_centerCol"] { display: flex; flex-direction: column; flex: 1; min-width: 0; height: 100%; }
      [class$="_mainPanel"] { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; min-width: 0; }
      [data-conversation-content] { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; }
      [data-conversation-scroll] { flex: 1; min-height: 0; overflow-y: auto; padding: 0 20px 20px; }
      .first-msg { padding: 12px 16px; border-radius: 12px; background: rgba(37,99,235,.12); margin-bottom: 14px; font-size: 13px; }
      .filler { height: 700px; background: linear-gradient(180deg, rgba(59,130,246,.14), rgba(168,85,247,.14)); border-radius: 12px; }
      .kode-bot-settings-view { padding: 16px 20px 32px; }
      .kode-bot-settings-nav { display: flex; gap: 4px; overflow-x: auto; }
      .kode-slot-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: 0; padding: 0 7px; font: inherit; font-size: 12px; cursor: pointer; }
      ${macosFrameRailCss}
      ${macosCss}
      ${css}
    </style></head><body><div id="root"><div data-slot="root" id="mount"></div></div><script>
      const layoutFactory = ${createPartnerTopbarLayout.toString()};
      const L = layoutFactory();
      const PROD_SETTINGS_TABS = ${JSON.stringify(prodSettingsTabs)};
      function renderScenario({ width, theme, child, multiLevel, settings, motion, overflowOpen }) {
        document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
        document.body.toggleAttribute('data-kode-scene-motion', Boolean(motion));
        const tier = L.widthTier(width);
        const fold = L.foldMode(tier);
        const trayMode = fold.foldActions && fold.foldUtilities ? 'all' : (fold.foldUtilities ? 'utilities' : 'none');
        const hasFold = fold.foldActions || fold.foldUtilities;
        const mount = document.getElementById('mount');
        const identityHtml = multiLevel ? \`
          <nav class="kode-pg-identity kode-pg-is-child" aria-label="会话层级">
            <span class="kode-pg-crumb-seg is-ancestor" data-ctx-session="parent-main">
              <button type="button" class="kode-pg-crumb">小研 · 架构搭档</button>
            </span>
            <span class="kode-pg-crumb-seg is-current" data-ctx-session="subagent-child">
              <span class="kode-pg-crumb-sep" aria-hidden="true">/</span>
              <span data-slot="conversation.session.header.lineage" style="display:contents">
                <span class="kode-pg-name" data-subagent-switcher="">子代理：修复窄宽溢出</span>
              </span>
            </span>
          </nav>\` : (child ? \`
          <nav class="kode-pg-identity kode-pg-is-child" aria-label="会话层级">
            <span class="kode-pg-crumb-seg is-current" data-ctx-session="adopted-child">
              <span class="kode-pg-name">修复顶栏窄宽溢出与玻璃材质透出回归</span>
              <span data-slot="conversation.session.header.lineage" style="display:contents">
                <span class="kode-lineage-parent" data-kode-lineage-parent="">
                  <button type="button" class="kode-parent-crumb" aria-label="返回母会话：小研">
                    <span class="kode-parent-crumb-arrow" aria-hidden="true">←</span>
                    <span class="kode-parent-crumb-avatar" aria-hidden="true"></span>
                    <span class="kode-parent-crumb-name">小研</span>
                  </button>
                  <span class="kode-parent-crumb-sep" aria-hidden="true">/</span>
                </span>
              </span>
            </span>
          </nav>\` : \`
          <nav class="kode-pg-identity" aria-label="小研 · 架构搭档">
            <span class="kode-pg-crumb-seg is-current" data-ctx-session="partner-main">
              <span class="kode-pg-name">小研 · 架构搭档</span>
              <span data-slot="conversation.session.header.lineage" style="display:contents"></span>
            </span>
          </nav>\`);

        mount.innerHTML = \`
          <div class="AppFrame_frame" style="width:\${width}px">
            <div class="AppFrame_centerCol">
              <div class="AppFrame_mainPanel">
                <div data-slot="main" style="display:contents">
                  <div data-slot="main.conversation" style="display:contents">
                    <div data-phase="active" data-kode-topbar="partner">
                      <div data-slot="conversation.header" style="display:contents">
                        <header data-window-drag>
                          <div data-conversation-header-leading=""></div>
                          <div data-slot="conversation.session.header" style="display:contents">
                            <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="\${tier}" data-partner-session="\${child || multiLevel ? 'child' : 'main'}">
                              <div class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                                <span class="kode-pg-avatar" style="background:linear-gradient(135deg,#ff9a62,#6b4ce6)"></span>
                                \${identityHtml}
                                <span class="kode-pg-status" data-tone="awaiting" data-contrast-check>待确认</span>
                                <div class="kode-pg-seg" role="tablist" data-conversation-tabs="">
                                  <button type="button" role="tab" class="kode-pg-seg-btn \${settings ? '' : 'is-active'}" data-view-id="chat">对话</button>
                                  <button type="button" role="tab" class="kode-pg-seg-btn \${settings ? 'is-active' : ''}" data-view-id="kode-bot-settings">设置</button>
                                </div>
                              </div>
                              <div class="kode-pg-drag-spacer" data-window-drag="" aria-hidden="true"></div>
                              <div class="kode-pg-right-wrap">
                                <div class="kode-pg-island kode-pg-tools" data-window-drag-exclude="" data-fold-mode="\${trayMode}" data-overflow-open="\${overflowOpen ? 'true' : 'false'}">
                                  <div class="kode-pg-tools-tray" data-tray-mode="\${trayMode}" data-tray-open="\${trayMode === 'all' && overflowOpen ? 'true' : 'false'}">
                                    <span class="kode-pg-slot kode-pg-slot-actions">
                                      <button type="button" class="kode-slot-btn" data-slot-id="kode-native-subagents">2</button>
                                      <button type="button" class="kode-slot-btn" data-slot-id="terminal">&gt;_</button>
                                    </span>
                                    <span class="kode-pg-utilities-group" data-utilities-folded="\${trayMode === 'utilities' ? 'true' : 'false'}" data-utilities-open="\${trayMode === 'utilities' && overflowOpen ? 'true' : 'false'}">
                                      <span class="kode-pg-slot kode-pg-slot-utilities">
                                        <button type="button" class="kode-slot-btn" data-slot-id="session-panel">P</button>
                                        <button type="button" class="kode-slot-btn" data-slot-id="schedule-catalog">T</button>
                                      </span>
                                      <span class="kode-pg-slot kode-pg-slot-corner" data-conversation-header-corner="">
                                        <button type="button" class="kode-slot-btn" data-slot-id="sidebar-right">R</button>
                                      </span>
                                    </span>
                                  </div>
                                  \${hasFold ? '<button type="button" class="kode-pg-glass-btn kode-pg-overflow-btn" data-kode-pg-overflow="">≡</button>' : ''}
                                  <button type="button" class="kode-pg-glass-btn kode-pg-more-btn" data-slot-id="entry-customization" data-kode-pg-more="">⋯</button>
                                </div>
                              </div>
                            </div>
                          </div>
                        </header>
                      </div>
                      <div data-slot-factory="conversation.content" style="display:contents">
                        <div data-conversation-content="" data-content-phase="active" data-conversation-variant="main" \${motion ? 'data-kode-scene="" data-kode-scene-motion=""' : ''}>
                          <div data-conversation-scroll="">
                            \${settings ? \`<div class="kode-bot-settings-view"><nav class="kode-bot-settings-nav">\${PROD_SETTINGS_TABS.map(([id, label]) => \`<button type="button" data-tab-id="\${id}">\${label}</button>\`).join('')}</nav></div>\` : '<div class="first-msg">首条对话消息不被悬浮顶栏遮挡</div><div class="filler"></div>'}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>\`;

        // Attach real per-segment contextmenu listeners and HeaderChildParentLineage stopContextMenu handlers.
        window.__ctxHits = [];
        mount.querySelectorAll('[data-ctx-session]').forEach(seg => {
          seg.addEventListener('contextmenu', () => { window.__ctxHits.push(seg.dataset.ctxSession); });
        });
        mount.querySelectorAll('.kode-lineage-parent, .kode-parent-crumb').forEach(el => {
          el.addEventListener('contextmenu', event => { event.stopPropagation(); });
        });
      }
      function parseRgb(str) {
        const m = str && str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
        if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        const s = str && str.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/);
        return s ? { r: Math.round(+s[1] * 255), g: Math.round(+s[2] * 255), b: Math.round(+s[3] * 255), a: s[4] === undefined ? 1 : +s[4] } : null;
      }
      function relLum({ r, g, b }) {
        const f = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      }
      function contrast(fg, bg) {
        const l1 = relLum(fg), l2 = relLum(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      function effectiveBg(el) {
        const layers = [];
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const c = parseRgb(getComputedStyle(cur).backgroundColor);
          if (c && c.a > 0) layers.push(c);
          if (c && c.a >= 0.99) break;
        }
        let out = { r: 255, g: 255, b: 255 };
        for (let i = layers.length - 1; i >= 0; i--) {
          const l = layers[i];
          out = { r: Math.round(l.r * l.a + out.r * (1 - l.a)), g: Math.round(l.g * l.a + out.g * (1 - l.a)), b: Math.round(l.b * l.a + out.b * (1 - l.a)) };
        }
        return out;
      }
      window.runScenarioAudit = (opts) => {
        renderScenario(opts);
        const header = document.querySelector('header[data-window-drag]');
        const hRect = header.getBoundingClientRect();
        const items = [...header.querySelectorAll('button, .kode-pg-name, .kode-pg-status')].filter(el => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0.5 && r.height > 0.5 && r.top >= -10 && r.left >= -10;
        });
        const overlaps = [];
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            if (items[i].contains(items[j]) || items[j].contains(items[i])) continue;
            const a = items[i].getBoundingClientRect(), b = items[j].getBoundingClientRect();
            const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (dx > 0.5 && dy > 0.5) overlaps.push({ a: items[i].dataset.slotId || items[i].className, b: items[j].dataset.slotId || items[j].className, dx: +dx.toFixed(1) });
          }
        }
        const overflows = [];
        if (header.scrollWidth > header.clientWidth + 1) overflows.push({ target: 'header', sw: header.scrollWidth, cw: header.clientWidth });
        for (const el of items) {
          const r = el.getBoundingClientRect();
          if (r.right > hRect.right + 1 || r.left < hRect.left - 1) overflows.push({ target: el.dataset.slotId || el.className, left: +(r.left - hRect.left).toFixed(1), rightDelta: +(r.right - hRect.right).toFixed(1) });
        }
        const leftIsland = document.querySelector('.kode-pg-left');
        const toolsIsland = document.querySelector('.kode-pg-tools');
        const spacer = document.querySelector('.kode-pg-drag-spacer');
        const statusEl = document.querySelector('.kode-pg-status');
        const nameEl = document.querySelector('.kode-pg-name');
        const firstMsg = document.querySelector('.first-msg');
        const settingsTab = document.querySelector('[data-view-id="kode-bot-settings"]');
        const moreBtn = document.querySelector('[data-slot-id="entry-customization"]');
        const fg = parseRgb(getComputedStyle(statusEl).color);
        const bg = effectiveBg(statusEl);
        const scroller = document.querySelector('[data-conversation-scroll]');
        let scrolledFirstTop = null;
        if (firstMsg) {
          scroller.scrollTop = 44;
          scrolledFirstTop = +firstMsg.getBoundingClientRect().top.toFixed(1);
          scroller.scrollTop = 0;
        }
        const settingsNav = document.querySelector('.kode-bot-settings-nav');
        const trayOpenEl = document.querySelector('.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"]');
        return {
          overlaps,
          overflows,
          headerPosition: getComputedStyle(header).position,
          headerHeight: Math.round(hRect.height),
          headerBottom: +hRect.bottom.toFixed(1),
          firstMsgTopAtZero: firstMsg ? +firstMsg.getBoundingClientRect().top.toFixed(1) : null,
          nameFontSize: nameEl ? getComputedStyle(nameEl).fontSize : null,
          settingsNavTop: settingsNav ? +settingsNav.getBoundingClientRect().top.toFixed(1) : null,
          settingsNavCount: settingsNav ? settingsNav.children.length : 0,
          settingsTabActive: settingsTab ? settingsTab.classList.contains('is-active') : false,
          islandRadius: getComputedStyle(leftIsland).borderRadius,
          trayOpenVisible: trayOpenEl ? trayOpenEl.getBoundingClientRect().width > 80 : false,
          trayOpenBackdrop: trayOpenEl ? getComputedStyle(trayOpenEl).backdropFilter : null,
          scrolledFirstTop,
          moreVisible: moreBtn ? moreBtn.getBoundingClientRect().width > 20 : false,
          settingsVisible: settingsTab ? settingsTab.getBoundingClientRect().width > 20 : false,
          islandCount: document.querySelectorAll('.kode-pg-island').length,
          statusColor: getComputedStyle(statusEl).color,
          statusContrast: fg ? +contrast(fg, bg).toFixed(2) : 0,
          islandBackdrop: getComputedStyle(leftIsland).backdropFilter,
          islandBgAlpha: parseRgb(getComputedStyle(leftIsland).backgroundColor)?.a ?? null,
          toolsBeforeBackdrop: getComputedStyle(toolsIsland, '::before').backdropFilter,
          toolsBeforeBgAlpha: parseRgb(getComputedStyle(toolsIsland, '::before').backgroundColor)?.a ?? null,
          dragRegions: {
            header: getComputedStyle(header).getPropertyValue('-webkit-app-region'),
            spacer: getComputedStyle(spacer).getPropertyValue('-webkit-app-region'),
            leftIsland: getComputedStyle(leftIsland).getPropertyValue('-webkit-app-region'),
            toolsIsland: getComputedStyle(toolsIsland).getPropertyValue('-webkit-app-region'),
            moreBtn: getComputedStyle(moreBtn).getPropertyValue('-webkit-app-region'),
            settingsTab: getComputedStyle(settingsTab).getPropertyValue('-webkit-app-region'),
          },
          leftIslandRight: +leftIsland.getBoundingClientRect().right.toFixed(1),
          toolsIslandLeft: +toolsIsland.getBoundingClientRect().left.toFixed(1),
        };
      };
      window.testContextMenuIsolation = (opts) => {
        renderScenario(opts);
        const fire = selector => {
          window.__ctxHits = [];
          const el = document.querySelector(selector);
          if (!el) return null;
          el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
          return window.__ctxHits.slice();
        };
        if (opts.multiLevel) {
          return {
            parentCrumb: fire('.kode-pg-crumb'),
            childName: fire('.kode-pg-name'),
          };
        }
        return {
          parentCrumb: fire('.kode-parent-crumb'),
          childName: fire('.kode-pg-name'),
        };
      };
    </script></body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 600, deviceScaleFactor: 2, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const light1040 = await evaluate('window.runScenarioAudit({ width: 1040, theme: "light", child: false, settings: false, motion: false })')
    assert.deepEqual(light1040.overlaps, [], '1040px light has 0 overlaps')
    assert.deepEqual(light1040.overflows, [], '1040px light has 0 overflows')
    assert.equal(light1040.headerPosition, 'absolute', 'header floats over content')
    assert.equal(light1040.headerHeight, 62, '1040px macOS header height is strictly 62px')
    assert.ok(light1040.firstMsgTopAtZero >= light1040.headerBottom, `1040px first message clears floating header (${light1040.firstMsgTopAtZero} >= ${light1040.headerBottom})`)
    assert.ok(light1040.scrolledFirstTop < light1040.headerBottom, `scrolling moves messages underneath glass islands (${light1040.scrolledFirstTop} < ${light1040.headerBottom})`)
    assert.equal(light1040.nameFontSize, '13.5px', 'lineage sibling rule does not override .kode-pg-name to 16px')
    assert.equal(light1040.islandCount, 2, 'Plan A renders strictly 2 floating islands')
    assert.equal(light1040.islandRadius, '999px', 'topbar islands render as full 999px capsule pills')
    assert.equal(light1040.moreVisible, true, 'unified ⋯ menu trigger is visible at 1040px')
    assert.equal(light1040.settingsVisible, true, 'Settings tab is visible in left island at 1040px')
    assert.ok(light1040.statusContrast >= 4.5, `light 待确认 contrast >= 4.5:1 (got ${light1040.statusContrast})`)
    assert.equal(light1040.islandBackdrop, 'none', '#0 transparent Chrome topbar island uses zero backdrop-filter')
    assert.deepEqual(light1040.dragRegions, {
      header: 'drag',
      spacer: 'drag',
      leftIsland: 'no-drag',
      toolsIsland: 'no-drag',
      moreBtn: 'no-drag',
      settingsTab: 'no-drag',
    })

    const compact720 = await evaluate('window.runScenarioAudit({ width: 720, theme: "light", child: false, settings: false, motion: false })')
    assert.deepEqual(compact720.overlaps, [], '720px compact macOS has 0 overlaps')
    assert.deepEqual(compact720.overflows, [], '720px compact macOS has 0 overflows')
    assert.equal(compact720.headerHeight, 56, '720px macOS header height is strictly 56px')
    assert.ok(compact720.firstMsgTopAtZero >= compact720.headerBottom, `720px macOS first message clears header (${compact720.firstMsgTopAtZero} >= ${compact720.headerBottom})`)

    const dark1040 = await evaluate('window.runScenarioAudit({ width: 1040, theme: "dark", child: false, settings: false, motion: false })')
    assert.deepEqual(dark1040.overlaps, [], '1040px dark has 0 overlaps')
    assert.deepEqual(dark1040.overflows, [], '1040px dark has 0 overflows')
    assert.equal(dark1040.statusColor, 'rgb(252, 211, 77)', 'dark 待确认 uses #FCD34D (>= 5.4:1 on worst-case white poster)')

    const narrow420 = await evaluate('window.runScenarioAudit({ width: 420, theme: "light", child: false, settings: false, motion: false })')
    assert.deepEqual(narrow420.overlaps, [], '420px main session has 0 overlaps')
    assert.deepEqual(narrow420.overflows, [], '420px main session has 0 overflows')
    assert.equal(narrow420.headerHeight, 56, '420px macOS header height is strictly 56px')
    assert.ok(narrow420.firstMsgTopAtZero >= narrow420.headerBottom, `420px macOS first message clears header (${narrow420.firstMsgTopAtZero} >= ${narrow420.headerBottom})`)
    assert.equal(narrow420.moreVisible, true, '420px keeps persistent More orb')
    assert.equal(narrow420.settingsVisible, true, '420px keeps Settings gear')
    assert.ok(narrow420.leftIslandRight <= narrow420.toolsIslandLeft + 0.5, '420px islands never collide')

    const narrow380 = await evaluate('window.runScenarioAudit({ width: 380, theme: "dark", child: true, settings: false, motion: false })')
    assert.deepEqual(narrow380.overlaps, [], '380px child session has 0 overlaps')
    assert.deepEqual(narrow380.overflows, [], '380px child session has 0 overflows')
    assert.equal(narrow380.headerHeight, 54, '380px macOS header height is strictly 54px')
    assert.ok(narrow380.firstMsgTopAtZero >= narrow380.headerBottom, `380px macOS first message clears header (${narrow380.firstMsgTopAtZero} >= ${narrow380.headerBottom})`)
    assert.equal(narrow380.moreVisible, true, '380px keeps persistent More orb')
    assert.equal(narrow380.settingsVisible, true, '380px keeps Settings gear')
    assert.ok(narrow380.leftIslandRight <= narrow380.toolsIslandLeft + 0.5, '380px islands never collide')

    const narrow380Open = await evaluate('window.runScenarioAudit({ width: 380, theme: "dark", child: true, settings: false, motion: false, overflowOpen: true })')
    assert.equal(narrow380Open.trayOpenVisible, true, '380px overflow tray reveals all folded real tools cleanly')
    assert.match(narrow380Open.trayOpenBackdrop, /blur\(26px\)/, 'overflow tray applies U1 live backdrop blur')

    const adoptedCtx = await evaluate('window.testContextMenuIsolation({ width: 420, theme: "dark", child: true })')
    assert.deepEqual(adoptedCtx, { parentCrumb: [], childName: ['adopted-child'] }, 'right-clicking .kode-parent-crumb stops propagation and never opens child session menu')

    const multiLevelCtx = await evaluate('window.testContextMenuIsolation({ width: 620, theme: "dark", multiLevel: true })')
    assert.deepEqual(multiLevelCtx, { parentCrumb: ['parent-main'], childName: ['subagent-child'] }, 'right-clicking multi-level parent crumb targets parent session, never child session')

    const settingsExpanded = await evaluate('window.runScenarioAudit({ width: 1040, theme: "light", child: false, settings: true, motion: false })')
    assert.deepEqual(settingsExpanded.overlaps, [], 'settings expanded state has 0 overlaps')
    assert.deepEqual(settingsExpanded.overflows, [], 'settings expanded state has 0 overflows')
    assert.equal(settingsExpanded.settingsTabActive, true, 'active Settings tab highlights in left segmented switcher')
    assert.equal(settingsExpanded.settingsNavCount, prodSettingsTabs.length, 'settings view preserves all production BOT_SETTINGS_TABS')
    assert.ok(settingsExpanded.settingsNavTop >= settingsExpanded.headerBottom, 'settings view clears floating glass topbar')

    const motionDegraded = await evaluate('window.runScenarioAudit({ width: 1040, theme: "dark", child: false, settings: false, motion: true })')
    assert.equal(motionDegraded.islandBackdrop, 'none', 'GPU degradation disables backdrop-filter on left island under [data-kode-scene-motion]')
    assert.equal(motionDegraded.toolsBeforeBackdrop, 'none', 'GPU degradation disables backdrop-filter on tools island under [data-kode-scene-motion]')
    assert.ok(Math.abs(motionDegraded.islandBgAlpha - 0.52) <= 0.02, `Option B uses unified 52% dark tinted left island (got ${motionDegraded.islandBgAlpha})`)
    assert.ok(Math.abs(motionDegraded.toolsBeforeBgAlpha - 0.52) <= 0.02, `Option B uses unified 52% dark tinted tools island (got ${motionDegraded.toolsBeforeBgAlpha})`)
    assert.ok(motionDegraded.statusContrast >= 4.5, `motion dark 待确认 contrast >= 4.5:1 (got ${motionDegraded.statusContrast})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: real DSH slot-wrapped macOS frame extends wallpaper seamlessly to y=0 with transparent topbar and no black bar', { skip: skipChrome, timeout: 90000 }, async () => {
  const macosCss = extractMacosHeaderCss()
  const frameRailStart = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const frameRailEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] {', frameRailStart)
  const macosFrameRailCss = frameRailStart >= 0 && frameRailEnd > frameRailStart ? stylesSource.slice(frameRailStart, frameRailEnd) : ''
  const css = extractPartnerTopbarCss()

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pg-wallpaper-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    // Vivid sakura-magenta/violet wallpaper so any rgb(27,27,28) black bar or 64% dark band is caught immediately.
    const sakuraSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 400"><rect width="1000" height="400" fill="#d946ef"/><rect y="0" width="1000" height="120" fill="#ec4899"/></svg>`
    const sakuraUrl = `data:image/svg+xml,${encodeURIComponent(sakuraSvg)}`

    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1000px; height: 360px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --kode-macos-topbar-height: 38px;
        --dsw-specific-sidebar-fill: rgb(243, 244, 246);
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-border-l2: rgba(15, 23, 42, .10);
        --dsw-alias-border-l3: rgba(15, 23, 42, .08);
        --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
      }
      body[data-ds-dark-theme] {
        --dsw-specific-sidebar-fill: rgb(27, 27, 28);
        --dsw-alias-bg-base: rgb(24, 25, 28);
        --dsw-alias-bg-layer-1: rgb(35, 35, 36);
        --dsw-alias-border-l2: rgba(255, 255, 255, .12);
        --dsw-alias-border-l3: rgba(255, 255, 255, .08);
        --dsw-alias-appearance-selected-border: rgb(148, 163, 184);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-label-secondary: rgb(163, 169, 181);
      }
      #root, [data-slot="root"] { width: 100%; height: 100%; }
      [data-slot="root"] > [class$="_frame"] { display: grid; grid-template-columns: 200px minmax(0, 1fr); height: 100%; overflow: hidden; }
      [class$="_sidebarCol"] { background: var(--dsw-specific-sidebar-fill); }
      [class$="_centerCol"] { display: flex; flex-direction: column; min-width: 0; height: 100%; overflow: hidden; }
      [class$="_mainPanel"] { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; min-width: 0; }
      [data-conversation-content] { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; }
      [data-conversation-scroll] { flex: 1; min-height: 0; overflow-y: auto; padding: 0 20px 20px; }
      [data-session-panel] { position: absolute; top: 10px; right: 12px; width: 220px; height: 120px; }
      .first-msg { height: 48px; }
      ${macosFrameRailCss}
      ${macosCss}
      ${css}
    </style></head><body><div id="root"><div data-slot="root" id="mount"></div></div><script>
      const SAKURA = ${JSON.stringify(sakuraUrl)};
      window.renderScene = ({ theme, phase, partner, scene, motion, bgUrl = SAKURA, opacity = '60%', layer1, openTrays = false, videoFrameBg, readingMaskAlpha = null }) => {
        document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
        if (readingMaskAlpha != null) {
          document.documentElement.style.setProperty('--kode-reading-mask-alpha', String(readingMaskAlpha));
          document.body.style.setProperty('--kode-reading-mask-alpha', String(readingMaskAlpha));
        } else {
          document.documentElement.style.removeProperty('--kode-reading-mask-alpha');
          document.body.style.removeProperty('--kode-reading-mask-alpha');
        }
        if (layer1) document.body.style.setProperty('--dsw-alias-bg-layer-1', layer1);
        else document.body.style.removeProperty('--dsw-alias-bg-layer-1');
        const headerInner = partner ? \`
          <div data-slot="conversation.session.header" style="display:contents">
            <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full" data-partner-session="main">
              <div class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                <span class="kode-pg-name">小奏-Kode</span>
                <span class="kode-pg-status" data-tone="awaiting">待确认</span>
                <span class="kode-pg-status" data-tone="running">运行中</span>
                <span class="kode-pg-status" data-tone="delegating">委派中</span>
                <span id="pg-left-probe" style="display:inline-block;width:16px;height:16px;flex:none"></span>
                <div class="kode-pg-seg" role="tablist" data-conversation-tabs="">
                  <button type="button" role="tab" class="kode-pg-seg-btn is-active">对话</button>
                  <button type="button" role="tab" class="kode-pg-seg-btn">设置</button>
                </div>
              </div>
              <div class="kode-pg-drag-spacer" data-window-drag=""></div>
              <div class="kode-pg-right-wrap">
                <div class="kode-pg-island kode-pg-tools" data-window-drag-exclude="">
                  \${openTrays ? \`
                    <div id="pg-tray" class="kode-pg-tools-tray" data-tray-mode="all" data-tray-open="true"><button type="button" class="kode-pg-glass-btn">T</button></div>
                    <div id="pg-utilities" class="kode-pg-utilities-group" data-utilities-folded="true" data-utilities-open="true"><button type="button" class="kode-pg-glass-btn">U</button></div>
                  \` : ''}
                  <button type="button" class="kode-pg-glass-btn kode-pg-more-btn">⋯</button>
                </div>
              </div>
            </div>
          </div>\` : '<div style="height:30px">普通会话</div>';
        document.getElementById('mount').innerHTML = \`
          <div class="AppFrame_frame">
            <div class="AppFrame_sidebarCol"></div>
            <div class="AppFrame_centerCol">
              <div class="AppFrame_mainPanel">
                <div data-slot="main" style="display:contents">
                  <div data-slot="main.conversation" style="display:contents">
                    <div data-phase="\${phase}" data-kode-topbar="\${partner ? 'partner' : ''}">
                      <div data-slot="conversation.header" style="display:contents">
                        <header data-window-drag>
                          <div data-conversation-header-leading=""></div>
                          \${headerInner}
                        </header>
                      </div>
                      <div data-slot-factory="conversation.content" style="display:contents">
                        <div data-conversation-content="" data-content-phase="active" data-conversation-variant="main"
                          \${scene ? 'data-kode-scene=""' : ''}
                          \${motion ? 'data-kode-scene-motion=""' : ''}
                          style="\${scene ? \`--kode-scene-image:url('\${bgUrl}');--kode-scene-opacity:\${opacity};\` : ''}">
                          \${motion ? \`<div class="kode-scene-video" data-scene-mode="motion" aria-hidden="true" style="\${videoFrameBg ? \`background-color:\${videoFrameBg};background-image:none;\` : ''}"></div>\` : ''}
                          <div data-slot="conversation.hero.frame" style="display:contents">
                            <div data-conversation-scroll="">
                              <div class="first-msg">首条消息</div>
                            </div>
                          </div>
                          <aside data-session-panel="docked"></aside>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>\`;
      };
      window.inspectGeometry = () => {
        const header = document.querySelector('header[data-window-drag]');
        const content = document.querySelector('[data-conversation-content]');
        const firstMsg = document.querySelector('.first-msg');
        const panel = document.querySelector('[data-session-panel]');
        const left = document.querySelector('.kode-pg-left');
        const tools = document.querySelector('.kode-pg-tools');
        const spacer = document.querySelector('.kode-pg-drag-spacer');
        const sRect = spacer ? spacer.getBoundingClientRect() : null;
        return {
          headerPosition: getComputedStyle(header).position,
          headerBg: getComputedStyle(header).backgroundColor,
          headerBgImg: getComputedStyle(header).backgroundImage,
          headerBottom: Math.round(header.getBoundingClientRect().bottom),
          contentTop: Math.round(content.getBoundingClientRect().top),
          contentLeft: Math.round(content.getBoundingClientRect().left),
          contentRadius: getComputedStyle(content).borderRadius,
          firstMsgTop: Math.round(firstMsg.getBoundingClientRect().top),
          panelTop: Math.round(panel.getBoundingClientRect().top),
          leftHeight: left ? parseFloat(getComputedStyle(left).height) : null,
          toolsBeforeHeight: tools ? parseFloat(getComputedStyle(tools, '::before').height) : null,
          spacerMidX: sRect ? Math.round((sRect.left + sRect.right) / 2) : Math.round(content.getBoundingClientRect().left + 320),
        };
      };
    </script></body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 360, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const capturePixel = async (x, y) => {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return decodePngPixel(Buffer.from(data, 'base64'), x, y)
    }

    // 1. Dark + Static Wallpaper (real DSH slot wrappers): full-bleed wallpaper extends to (0,0), topbar transparent, y=15px reveals pink wallpaper (not rgb(27,27,28)).
    const darkStatic = await evaluate('window.renderScene({ theme: "dark", phase: "active", partner: true, scene: true, motion: false, readingMaskAlpha: "0.40" }); window.inspectGeometry()')
    assert.equal(darkStatic.headerPosition, 'absolute', 'dark static: header floats out of flex flow despite [data-slot="conversation.header"] wrapper')
    assert.equal(darkStatic.contentTop, 0, 'dark static: [data-conversation-content] reaches y=0')
    assert.equal(darkStatic.contentLeft, 0, 'dark static: Option 1 full-bleed [data-conversation-content] reaches x=0')
    assert.equal(darkStatic.contentRadius, '0px', 'dark static: Option 1 full-bleed canvas drops left seam radius')
    assert.equal(darkStatic.headerBg, 'rgba(0, 0, 0, 0)', 'dark static: header background is transparent')
    assert.equal(darkStatic.headerBgImg, 'none', 'dark static: header drops 64% dark gradient over wallpaper')
    assert.equal(darkStatic.toolsBeforeHeight, darkStatic.leftHeight, 'dark static: .kode-pg-tools::before matches .kode-pg-left 40px height')
    assert.ok(darkStatic.firstMsgTop >= darkStatic.headerBottom, 'dark static: first message clears floating header')
    assert.ok(darkStatic.panelTop >= darkStatic.headerBottom, 'dark static: floating session panel clears floating header')
    // Sample top-left sidebar region at y=15 (Scheme 2 dark .68 tint over sakura wallpaper, never opaque rgb(27,27,28)) and open topbar gap at y=15.
    const darkStaticGutterPx = await capturePixel(darkStatic.contentLeft + 20, 15)
    assert.ok(darkStaticGutterPx.r > 48 && darkStaticGutterPx.r - darkStaticGutterPx.g > 20, `dark static y=15 sidebar reveals sakura wallpaper hue, not black bar (got ${JSON.stringify(darkStaticGutterPx)})`)
    const darkStaticGapPx = await capturePixel(darkStatic.spacerMidX, 15)
    assert.ok(darkStaticGapPx.r > 100 && darkStaticGapPx.r - darkStaticGapPx.g > 40, `dark static y=15 blank topbar gap reveals sakura wallpaper, not black bar (got ${JSON.stringify(darkStaticGapPx)})`)

    // 2. Dark + Motion Wallpaper (exact user screenshot scenario): y=15px in topbar blank gap must reveal sakura wallpaper, NEVER rgb(27,27,28).
    const darkMotion = await evaluate('window.renderScene({ theme: "dark", phase: "active", partner: true, scene: true, motion: true, readingMaskAlpha: "0.40" }); window.inspectGeometry()')
    assert.equal(darkMotion.headerPosition, 'absolute', 'dark motion: header floats out of flex flow')
    assert.equal(darkMotion.contentTop, 0, 'dark motion: [data-conversation-content] reaches y=0')
    assert.equal(darkMotion.headerBgImg, 'none', 'dark motion: header is pure transparent over video wallpaper')
    const darkMotionGapPx = await capturePixel(darkMotion.spacerMidX, 15)
    assert.ok(darkMotionGapPx.r > 100 && darkMotionGapPx.r - darkMotionGapPx.g > 40, `dark motion y=15 blank topbar gap must show sakura wallpaper, not rgb(27,27,28) black bar (got ${JSON.stringify(darkMotionGapPx)})`)

    // 3. Light + Static Wallpaper: y=15px gutter reveals sakura wallpaper, not sidebar fill.
    const lightStatic = await evaluate('window.renderScene({ theme: "light", phase: "active", partner: true, scene: true, motion: false, readingMaskAlpha: "0.40" }); window.inspectGeometry()')
    assert.equal(lightStatic.headerPosition, 'absolute', 'light static: header floats out of flex flow')
    assert.equal(lightStatic.contentTop, 0, 'light static: [data-conversation-content] reaches y=0')
    assert.equal(lightStatic.headerBgImg, 'none', 'light static: header is transparent over wallpaper')
    const lightStaticGutterPx = await capturePixel(lightStatic.contentLeft + 8, 15)
    assert.ok(lightStaticGutterPx.r > 200 && lightStaticGutterPx.r - lightStaticGutterPx.g > 40, `light static y=15 gutter must reveal sakura wallpaper, not grey bar (got ${JSON.stringify(lightStaticGutterPx)})`)

    // 4. Blank Hero with wallpaper: header floats transparently and wallpaper extends to y=0.
    const heroWallpaper = await evaluate('window.renderScene({ theme: "dark", phase: "hero", partner: false, scene: true, motion: false }); window.inspectGeometry()')
    assert.equal(heroWallpaper.headerPosition, 'absolute', 'hero + wallpaper: header floats transparently')
    assert.equal(heroWallpaper.contentTop, 0, 'hero + wallpaper: [data-conversation-content] reaches y=0')
    assert.equal(heroWallpaper.headerBg, 'rgba(0, 0, 0, 0)', 'hero + wallpaper: header is transparent')

    // 5. Normal non-partner conversation without wallpaper keeps native static header flow and full-bleed macOS canvas.
    const normalPlain = await evaluate('window.renderScene({ theme: "dark", phase: "active", partner: false, scene: false, motion: false }); window.inspectGeometry()')
    assert.equal(normalPlain.headerPosition, 'static', 'normal non-partner session keeps static header in flex flow')
    assert.ok(normalPlain.contentTop >= normalPlain.headerBottom - 1, 'normal non-partner session content starts below header')
    assert.equal(normalPlain.contentRadius, '0px', 'normal non-partner session uses Option 1 full-bleed macOS canvas')

    // 6. P1: prefers-reduced-transparency: reduce, prefers-contrast: more, and both combined MUST beat dark & light motion wallpaper rules on all 4 surfaces (including .kode-pg-tools::before, tray, and utilities).
    const a11yModes = [
      { label: 'reduce', features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }], expectBorder: false },
      { label: 'more', features: [{ name: 'prefers-contrast', value: 'more' }], expectBorder: true },
      { label: 'reduce+more', features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }, { name: 'prefers-contrast', value: 'more' }], expectBorder: true },
    ]
    for (const mode of a11yModes) {
      await cdp('Emulation.setEmulatedMedia', { features: mode.features })
      for (const theme of ['dark', 'light']) {
        const expectedBg = theme === 'dark' ? 'rgb(35, 35, 36)' : 'rgb(255, 255, 255)'
        const expectedBorder = theme === 'dark' ? 'rgb(148, 163, 184)' : 'rgb(97, 102, 107)'
        const audit = await evaluate(`(() => {
          window.renderScene({ theme: ${JSON.stringify(theme)}, phase: 'active', partner: true, scene: true, motion: true, openTrays: true });
          document.body.offsetHeight;
          for (const a of document.getAnimations()) { if ('transitionProperty' in a) a.finish(); }
          const read = (el, pseudo) => {
            const s = getComputedStyle(el, pseudo);
            return { bg: s.backgroundColor, backdrop: s.backdropFilter, borderColor: s.borderTopColor, borderWidth: parseFloat(s.borderTopWidth) || 0 };
          };
          return {
            left: read(document.querySelector('.kode-pg-left')),
            toolsBefore: read(document.querySelector('.kode-pg-tools'), '::before'),
            tray: read(document.querySelector('#pg-tray')),
            utilities: read(document.querySelector('#pg-utilities')),
          };
        })()`)
        for (const [surface, st] of Object.entries(audit)) {
          const parsed = parseCssColor(st.bg)
          assert.equal(st.backdrop, 'none', `${theme} motion + ${mode.label}: ${surface} disables backdrop-filter`)
          assert.equal(parsed?.a, 1, `${theme} motion + ${mode.label}: ${surface} lifts to 100% solid fill (got ${st.bg})`)
          assert.equal(st.bg, expectedBg, `${theme} motion + ${mode.label}: ${surface} uses solid layer-1 token`)
          if (mode.expectBorder) {
            assert.ok(st.borderWidth >= 1, `${theme} motion + ${mode.label}: ${surface} keeps >=1px high-contrast border`)
            assert.equal(st.borderColor, expectedBorder, `${theme} motion + ${mode.label}: ${surface} uses --kode-a11y-border (got ${st.borderColor})`)
          }
        }
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })

    // 7. P2: Real worst-case video frame + real .kode-scene-video[data-scene-mode="motion"]::after scrim composited PNG pixel contrast audit.
    const worstCases = [
      { label: 'light+blackFrame(whiteLayer)', theme: 'light', videoFrameBg: '#000000', layer1: null, minRatio: 4.8 },
      { label: 'light+blackFrame(baseLayer)', theme: 'light', videoFrameBg: '#000000', layer1: 'rgb(245, 246, 250)', minRatio: 4.5 },
      { label: 'dark+whiteFrame(layer1)', theme: 'dark', videoFrameBg: '#ffffff', layer1: null, minRatio: 4.8 },
    ]
    for (const wc of worstCases) {
      const info = await evaluate(`(() => {
        window.renderScene({
          theme: ${JSON.stringify(wc.theme)},
          phase: 'active',
          partner: true,
          scene: true,
          motion: true,
          opacity: '24%',
          layer1: ${JSON.stringify(wc.layer1)},
          videoFrameBg: ${JSON.stringify(wc.videoFrameBg)},
        });
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { if ('transitionProperty' in a) a.finish(); }
        const probe = document.getElementById('pg-left-probe').getBoundingClientRect();
        return {
          probeX: Math.round((probe.left + probe.right) / 2),
          probeY: Math.round((probe.top + probe.bottom) / 2),
          nameColor: getComputedStyle(document.querySelector('.kode-pg-name')).color,
          awaitingColor: getComputedStyle(document.querySelector('.kode-pg-status[data-tone="awaiting"]')).color,
          runningColor: getComputedStyle(document.querySelector('.kode-pg-status[data-tone="running"]')).color,
          delegatingColor: getComputedStyle(document.querySelector('.kode-pg-status[data-tone="delegating"]')).color,
        };
      })()`)
      const actualPillBg = await capturePixel(info.probeX, info.probeY)
      for (const [tokenName, fgCss] of [
        ['name', info.nameColor],
        ['awaiting', info.awaitingColor],
        ['running', info.runningColor],
        ['delegating', info.delegatingColor],
      ]) {
        const fgRgb = parseCssColor(fgCss)
        assert.ok(fgRgb, `${wc.label}: parsed ${tokenName} color (${fgCss})`)
        const ratio = contrastRatioRgb(fgRgb, actualPillBg)
        assert.ok(ratio >= wc.minRatio, `${wc.label}: ${tokenName} (${fgCss}) vs composited pill bg ${JSON.stringify(actualPillBg)} must be >= ${wc.minRatio}:1 (got ${ratio}:1)`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: real-DOM regression guard for F1 collapsed traffic-light corner, F2 scroll mask & island opacity, F3 sticky chat-aside session panel, and #4 partner settings 9 tabs', { skip: skipChrome, timeout: 90000 }, async () => {
  const macosCss = extractMacosHeaderCss()
  const frameRailStart = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const frameRailEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"] > [class$="_centerCol"] {', frameRailStart)
  const macosFrameRailCss = frameRailStart >= 0 && frameRailEnd > frameRailStart ? stylesSource.slice(frameRailStart, frameRailEnd) : ''
  const css = extractPartnerTopbarCss()
  const prodSettingsTabs = extractProductionBotSettingsTabs()
  assert.equal(prodSettingsTabs.length, 9, 'production BOT_SETTINGS_TABS exposes 9 horizontal section tabs')

  const settingsStart = stylesSource.indexOf('.kode-settings-main{')
  const settingsEnd = stylesSource.indexOf('\n', settingsStart)
  const settingsMainRule = settingsStart >= 0 ? stylesSource.slice(settingsStart, settingsEnd) : ''
  const botSettingsStart = stylesSource.indexOf('.kode-bot-settings-view{')
  const botSettingsEnd = stylesSource.indexOf('.kode-bot-row-copy{', botSettingsStart)
  const botSettingsRules = botSettingsStart >= 0 && botSettingsEnd > botSettingsStart ? stylesSource.slice(botSettingsStart, botSettingsEnd) : ''
  const goalPanelStart = stylesSource.indexOf('.kode-goal-panel{')
  const goalPanelEnd = stylesSource.indexOf('\n', goalPanelStart)
  const goalPanelRule = goalPanelStart >= 0 ? stylesSource.slice(goalPanelStart, goalPanelEnd) : ''
  const subagentsHeadStart = stylesSource.indexOf('.kode-subagents-panel-head{')
  const subagentsHeadEnd = stylesSource.indexOf('\n', subagentsHeadStart)
  const subagentsHeadRule = subagentsHeadStart >= 0 ? stylesSource.slice(subagentsHeadStart, subagentsHeadEnd) : ''
  assert.ok(settingsMainRule.includes('overflow:auto'), 'extracts real .kode-settings-main overflow:auto rule')
  assert.ok(botSettingsRules.includes('.kode-bot-settings-topbar{'), 'extracts real .kode-bot-settings-topbar sticky rule')
  assert.ok(goalPanelRule.includes('backdrop-filter:var(--dsw-menu-backdrop-filter)'), 'extracts real .kode-goal-panel backdrop-filter rule')
  assert.ok(subagentsHeadRule.includes('backdrop-filter:none'), 'extracts real .kode-subagents-panel-head L2 zero-blur transparent header rule')

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pg-f123-tabs-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const sakuraSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 620"><rect width="1100" height="620" fill="#ec4899"/></svg>`
    const sakuraUrl = `data:image/svg+xml,${encodeURIComponent(sakuraSvg)}`

    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1100px; height: 620px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --kode-macos-topbar-height: 38px;
        --kode-traffic-lights-inset: 86px;
        --dsh-conversation-viewport-height: 620px;
        --dsh-composer-height: 152px;
        --dsw-specific-sidebar-fill: rgb(243, 244, 246);
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-module-platform: rgb(236, 239, 244);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
        --dsw-alias-border-l1: rgba(15, 23, 42, .14);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-alias-border-l3: rgba(15, 23, 42, .14);
        --dsw-specific-menu: rgba(252, 253, 254, .78);
        --dsw-menu-backdrop-filter: blur(24px) saturate(150%);
        --dsw-radius-lg: 12px;
      }
      body[data-ds-dark-theme] {
        --dsw-specific-sidebar-fill: rgb(27, 27, 28);
        --dsw-alias-bg-base: rgb(20, 22, 28);
        --dsw-alias-bg-layer-1: rgb(32, 36, 46);
        --dsw-alias-bg-module-platform: rgb(36, 40, 51);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-label-secondary: rgb(163, 169, 181);
        --dsw-alias-border-l1: rgba(255, 255, 255, .14);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-alias-border-l3: rgba(255, 255, 255, .18);
        --dsw-specific-menu: rgba(48, 49, 54, .68);
        --dsw-menu-backdrop-filter: blur(24px) saturate(150%);
      }
      #root, [data-slot="root"] { width: 100%; height: 100%; }
      [data-slot="root"] > [class$="_frame"] { display: grid; grid-template-columns: 200px minmax(0, 1fr); width: 100%; height: 100%; overflow: hidden; }
      [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed] { grid-template-columns: 56px minmax(0, 1fr); }
      [class$="_sidebarCol"] { background: var(--dsw-specific-sidebar-fill); }
      [class$="_centerCol"] { display: flex; flex-direction: column; min-width: 0; height: 100%; overflow: hidden; }
      [class$="_mainPanel"] { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
      [data-phase] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
      [data-conversation-content] { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; }
      [data-conversation-scroll] { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; }
      .viewArea { display: flex; flex: 1 0 auto; flex-direction: column; min-height: auto; }
      .EvIC1a_frame { display: flex; flex: none; height: auto; flex-direction: column; position: relative; }
      [data-chat-aside] { position: sticky; inset: 0 0 auto; z-index: 9; height: 0; pointer-events: none; container-type: inline-size; }
      [data-session-panel] { position: absolute; top: 12px; right: 8px; width: 300px; height: 340px; overflow-y: auto; border-radius: 12px; pointer-events: auto; }
      .bleed-slab { height: 220px; background: #ffffff; color: #000000; font-size: 28px; font-weight: 700; margin-bottom: 12px; }
      .tall-body { height: 1200px; }
      [data-composer-seat] { position: sticky; bottom: 0; margin-top: auto; z-index: 9; padding: 10px 40px 14px; display: flex; flex-direction: column; gap: 8px; }
      ${settingsMainRule}
      ${botSettingsRules}
      ${goalPanelRule}
      ${subagentsHeadRule}
      ${macosFrameRailCss}
      ${macosCss}
      ${css}
    </style></head><body><div id="root"><div data-slot="root" id="mount"></div></div><script>
      const SAKURA = ${JSON.stringify(sakuraUrl)};
      const TABS = ${JSON.stringify(prodSettingsTabs)};
      window.renderRealDom = ({ theme = 'dark', collapsed = false, scene = true, motion = false, striped = false, dockGlass = false, mode = 'chat', scrollTop = 0 }) => {
        document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
        document.body.toggleAttribute('data-kode-scene-motion', Boolean(scene && motion));
        const settingsHtml = \`
          <div class="kode-settings-main kode-bot-settings-view">
            <div class="kode-settings-page kode-agent-settings kode-bot-settings">
              <header class="kode-bot-settings-topbar">
                <div class="kode-bot-brand-left"><div class="kode-bot-brand-meta"><div class="kode-bot-brand-title"><h2>小奏 · Kode</h2></div><p class="kode-bot-brand-sub">伙伴设置</p></div></div>
                <div class="kode-bot-top-actions"><button type="button">保存更改</button></div>
              </header>
              <div class="kode-settings-nav-row">
                <nav class="kode-settings-nav kode-bot-settings-nav" aria-label="设置分类">
                  \${TABS.map(([id, label], idx) => \`<button type="button" data-tab-id="\${id}" \${idx === 0 ? 'aria-current="page"' : ''}>\${label}</button>\`).join('')}
                </nav>
              </div>
              <section class="kode-settings-section kode-bot-settings-pane">
                \${striped ? '<div style="height:260px;background:repeating-linear-gradient(90deg,#ff0066 0px,#ff0066 6px,#00ffff 6px,#00ffff 12px)"></div>' : ''}
                <div class="tall-body"></div>
              </section>
            </div>
          </div>\`;
        const chatHtml = \`
          <div class="EvIC1a_frame">
            <div data-chat-aside="">
              <aside data-session-panel="docked" style="background:rgb(32,36,46)">
                <section data-session-panel-section="environment"><h2>环境</h2><div style="height:260px">branch</div></section>
              </aside>
            </div>
            \${dockGlass ? '<div style="height:180px"></div><div class="bleed-slab" style="width:420px;margin:0 auto">STATIC BLEED PROBE</div><div style="height:1000px"></div>' : '<div class="bleed-slab">SCROLL BLEED PROBE TEXT</div><div class="bleed-slab">SECOND PROBE TEXT</div><div class="tall-body"></div>'}
          </div>\`;
        const composerSeatHtml = dockGlass ? \`
          <div data-composer-seat="">
            <div class="kode-subagents-panel"><div class="kode-subagents-panel-head"><span>Subagents</span></div></div>
            <div class="kode-goal-panel"><span>Goal objective</span></div>
          </div>\` : '';
        document.getElementById('mount').innerHTML = \`
          <div class="AppFrame_frame" \${collapsed ? 'data-sidebar-collapsed=""' : ''}>
            <div class="AppFrame_sidebarCol"></div>
            <div class="AppFrame_centerCol">
              <div class="AppFrame_mainPanel">
                <div data-slot="main" style="display:contents">
                  <div data-slot="main.conversation" style="display:contents">
                    <div data-phase="active" data-kode-topbar="partner">
                      <div data-slot="conversation.header" style="display:contents">
                        <header data-window-drag>
                          <div data-conversation-header-leading=""></div>
                          <div data-slot="conversation.session.header" style="display:contents">
                            <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full" data-partner-session="main">
                              <div class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                                <span class="kode-pg-name">小奏 · Kode</span>
                                <span class="kode-pg-status" data-tone="awaiting">待确认</span>
                                <div class="kode-pg-seg" role="tablist"><button type="button" class="kode-pg-seg-btn is-active">对话</button><button type="button" class="kode-pg-seg-btn">设置</button></div>
                              </div>
                              <div class="kode-pg-drag-spacer" data-window-drag=""></div>
                              <div class="kode-pg-right-wrap">
                                <div class="kode-pg-island kode-pg-tools" data-window-drag-exclude=""><button type="button" class="kode-pg-glass-btn kode-pg-more-btn">⋯</button></div>
                              </div>
                            </div>
                          </div>
                        </header>
                      </div>
                      <div data-slot-factory="conversation.content" style="display:contents">
                        <div data-conversation-content="" data-content-phase="active" data-conversation-variant="main"
                          \${scene ? 'data-kode-scene=""' : ''}
                          \${motion ? 'data-kode-scene-motion=""' : ''}
                          style="\${striped ? 'background:repeating-linear-gradient(90deg,#ff0066 0px,#ff0066 6px,#00ffff 6px,#00ffff 12px);' : (scene ? \`--kode-scene-image:url('\${SAKURA}');--kode-reading-mask-alpha:\${motion ? 0 : 0.82};\` : '')}">
                          \${motion ? '<div class="kode-scene-video" data-scene-mode="motion" style="background:#ec4899"></div>' : ''}
                          <div data-slot="conversation.hero.frame" style="display:contents">
                            <div data-conversation-scroll="">
                              <div class="viewArea">\${mode === 'settings' ? settingsHtml : chatHtml}</div>
                              \${mode === 'chat' ? composerSeatHtml : ''}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>\`;
        const scroller = document.querySelector('[data-conversation-scroll]');
        scroller.scrollTop = scrollTop;
        const rect = el => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { top: +b.top.toFixed(1), left: +b.left.toFixed(1), bottom: +b.bottom.toFixed(1), right: +b.right.toFixed(1), width: +b.width.toFixed(1), height: +b.height.toFixed(1) };
        };
        const header = document.querySelector('header[data-window-drag]');
        const content = document.querySelector('[data-conversation-content]');
        const leftIsland = document.querySelector('.kode-pg-left');
        const toolsIsland = document.querySelector('.kode-pg-tools');
        const spacer = document.querySelector('.kode-pg-drag-spacer');
        const settingsView = document.querySelector('.kode-bot-settings-view');
        const settingsTopbar = document.querySelector('.kode-bot-settings-topbar');
        const settingsNav = document.querySelector('.kode-bot-settings-nav');
        const identityBtn = document.querySelector('[data-tab-id="identity"]');
        let identityHit = null;
        if (identityBtn) {
          const ib = identityBtn.getBoundingClientRect();
          const hit = document.elementFromPoint(ib.left + ib.width / 2, ib.top + ib.height / 2);
          identityHit = Boolean(hit && identityBtn.contains(hit));
        }
        const scrollStyle = getComputedStyle(scroller);
        const contentAfterStyle = getComputedStyle(content, '::after');
        const goalPanel = document.querySelector('.kode-goal-panel');
        const subagentsHead = document.querySelector('.kode-subagents-panel-head');
        const sidebarCol = document.querySelector('[class$="_sidebarCol"]');
        const centerCol = document.querySelector('[class$="_centerCol"]');
        return {
          sidebarColWidth: sidebarCol ? Math.round(sidebarCol.getBoundingClientRect().width) : null,
          centerColLeft: centerCol ? Math.round(centerCol.getBoundingClientRect().left) : null,
          headerHeight: Math.round(header.getBoundingClientRect().height),
          headerTopLeftRadius: getComputedStyle(header).borderTopLeftRadius,
          contentTopLeftRadius: getComputedStyle(content).borderTopLeftRadius,
          contentBorderTopWidth: getComputedStyle(content).borderTopWidth,
          contentAfterMask: contentAfterStyle.maskImage || contentAfterStyle.webkitMaskImage || '',
          leftIsland: rect(leftIsland),
          toolsIsland: rect(toolsIsland),
          spacer: rect(spacer),
          leftIslandBg: getComputedStyle(leftIsland).backgroundColor,
          toolsBeforeBg: getComputedStyle(toolsIsland, '::before').backgroundColor,
          scrollMask: scrollStyle.maskImage || scrollStyle.webkitMaskImage || '',
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrollTop: scroller.scrollTop,
          panel: rect(document.querySelector('[data-session-panel]')),
          aside: rect(document.querySelector('[data-chat-aside]')),
          goalPanel: rect(goalPanel),
          goalPanelBackdrop: goalPanel ? getComputedStyle(goalPanel).backdropFilter : null,
          subagentsHead: rect(subagentsHead),
          subagentsHeadBackdrop: subagentsHead ? getComputedStyle(subagentsHead).backdropFilter : null,
          settingsViewOverflow: settingsView ? getComputedStyle(settingsView).overflowY : null,
          settingsTopbar: rect(settingsTopbar),
          settingsTopbarBackdrop: settingsTopbar ? getComputedStyle(settingsTopbar).backdropFilter : null,
          settingsNav: rect(settingsNav),
          settingsTabCount: settingsNav ? settingsNav.children.length : 0,
          identityHit,
        };
      };
    </script></body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 620, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const capturePng = async () => {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(data, 'base64')
    }
    const capturePixel = async (x, y) => decodePngPixel(await capturePng(), x, y)
    const scanlineRedVariance = (pngBuf, x0, x1, y) => {
      const reds = []
      for (let x = x0; x <= x1; x++) reds.push(decodePngPixel(pngBuf, x, y).r)
      const mean = reds.reduce((sum, v) => sum + v, 0) / reds.length
      return +(reds.reduce((sum, v) => sum + (v - mean) ** 2, 0) / reds.length).toFixed(2)
    }

    // 1. #4 Partner Settings 9 Tabs + P2 real backdrop-filter blur over striped wallpaper & scrolled content
    const settingsAt0 = await evaluate('window.renderRealDom({ theme: "dark", mode: "settings", scene: false, striped: true, scrollTop: 0 })')
    assert.ok(settingsAt0.scrollHeight > settingsAt0.clientHeight, `#4 scrollTop=0: settings scrollport is scrollable (${settingsAt0.scrollHeight} > ${settingsAt0.clientHeight})`)
    assert.equal(settingsAt0.scrollTop, 0, '#4 scrollTop=0: scrollTop is 0')
    assert.equal(settingsAt0.scrollMask, 'none', '#4: settings view drops scrollport mask-image so [data-conversation-scroll] is not a backdrop root')
    assert.equal(settingsAt0.settingsViewOverflow, 'visible', '#4: .kode-bot-settings-view disables nested overflow scroll')
    assert.equal(settingsAt0.settingsTabCount, 9, '#4: all 9 production BOT_SETTINGS_TABS render')
    assert.match(settingsAt0.settingsTopbarBackdrop, /blur\(12px\)/, '#4: .kode-bot-settings-topbar keeps live backdrop-filter: blur(12px)')
    assert.ok(settingsAt0.settingsTopbar.top >= settingsAt0.leftIsland.bottom + 14, `#4 scrollTop=0: settings topbar (${settingsAt0.settingsTopbar.top}) clears floating island bottom (${settingsAt0.leftIsland.bottom})`)
    assert.ok(settingsAt0.settingsNav.top >= settingsAt0.settingsTopbar.bottom, `#4 scrollTop=0: 9-tab nav (${settingsAt0.settingsNav.top}) is completely uncovered by settings topbar bottom (${settingsAt0.settingsTopbar.bottom})`)
    assert.equal(settingsAt0.identityHit, true, '#4 scrollTop=0: elementFromPoint hits <button>身份</button>')

    const settingsAt0Png = await capturePng()
    const rawStripeVar = scanlineRedVariance(settingsAt0Png, Math.round(settingsAt0.settingsTopbar.left + 260), Math.round(settingsAt0.settingsTopbar.left + 380), Math.round(settingsAt0.settingsTopbar.bottom + 6))
    const blurredTopbarVar0 = scanlineRedVariance(settingsAt0Png, Math.round(settingsAt0.settingsTopbar.left + 260), Math.round(settingsAt0.settingsTopbar.left + 380), Math.round(settingsAt0.settingsTopbar.top + 28))
    assert.ok(rawStripeVar >= 1000, `P2 backdrop-filter: unblurred striped wallpaper has high pixel variance (got ${rawStripeVar})`)
    assert.ok(blurredTopbarVar0 <= 25 && blurredTopbarVar0 < rawStripeVar * 0.05, `P2 backdrop-filter (scrollTop=0): .kode-bot-settings-topbar genuinely blurs striped wallpaper behind [data-conversation-scroll] (raw=${rawStripeVar}, blurred=${blurredTopbarVar0})`)

    const settingsAt200 = await evaluate('window.renderRealDom({ theme: "dark", mode: "settings", scene: false, striped: true, scrollTop: 200 })')
    assert.ok(settingsAt200.scrollHeight > settingsAt200.clientHeight, `#4 scrollTop=200: settings scrollport is scrollable (${settingsAt200.scrollHeight} > ${settingsAt200.clientHeight})`)
    assert.equal(settingsAt200.scrollTop, 200, '#4 scrollTop=200: scrollTop applied genuinely (200)')
    assert.equal(settingsAt200.settingsTopbar.top, settingsAt0.settingsTopbar.top, '#4 scrollTop=200: settings topbar stays rock-steady sticky without jumping')
    assert.ok(settingsAt200.settingsTopbar.top >= 66 && settingsAt200.settingsTopbar.top >= settingsAt200.leftIsland.bottom + 14, `#4 scrollTop=200: settings topbar (${settingsAt200.settingsTopbar.top}) never collides with floating island bottom (${settingsAt200.leftIsland.bottom})`)
    const settingsAt200Png = await capturePng()
    const blurredTopbarVar200 = scanlineRedVariance(settingsAt200Png, Math.round(settingsAt200.settingsTopbar.left + 260), Math.round(settingsAt200.settingsTopbar.left + 380), Math.round(settingsAt200.settingsTopbar.top + 28))
    assert.ok(blurredTopbarVar200 <= 25 && blurredTopbarVar200 < rawStripeVar * 0.05, `P2 backdrop-filter (scrollTop=200): .kode-bot-settings-topbar genuinely blurs scrolled striped content (raw=${rawStripeVar}, blurred=${blurredTopbarVar200})`)

    // 2. #6 (F3) Floating Session Panel inside sticky [data-chat-aside]: scrollTop = 0 and scrollTop = 200
    const panelAt0 = await evaluate('window.renderRealDom({ theme: "dark", mode: "chat", scrollTop: 0 })')
    assert.ok(panelAt0.scrollHeight > panelAt0.clientHeight, `#6 (F3) scrollTop=0: chat scrollport is scrollable (${panelAt0.scrollHeight} > ${panelAt0.clientHeight})`)
    assert.equal(panelAt0.scrollTop, 0, '#6 (F3) scrollTop=0: scrollTop is 0')
    const gapAt0 = panelAt0.panel.top - panelAt0.toolsIsland.bottom
    assert.ok(gapAt0 >= 15 && gapAt0 <= 22, `#6 (F3) scrollTop=0: session panel sits snug below floating island (gap=${gapAt0}px, top=${panelAt0.panel.top}, islandBottom=${panelAt0.toolsIsland.bottom})`)
    assert.ok(panelAt0.panel.bottom <= 620 - 152, `#6 (F3) scrollTop=0: session panel stops above composer (bottom=${panelAt0.panel.bottom})`)

    const panelAt200 = await evaluate('window.renderRealDom({ theme: "dark", mode: "chat", scrollTop: 200 })')
    assert.ok(panelAt200.scrollHeight > panelAt200.clientHeight, `#6 (F3) scrollTop=200: chat scrollport is scrollable (${panelAt200.scrollHeight} > ${panelAt200.clientHeight})`)
    assert.equal(panelAt200.scrollTop, 200, '#6 (F3) scrollTop=200: scrollTop applied genuinely (200)')
    assert.equal(panelAt200.panel.top, panelAt0.panel.top, `#6 (F3) scrollTop=200: session panel stays rock-steady with 0px jump (0->${panelAt0.panel.top}, 200->${panelAt200.panel.top})`)
    const panelTopPx = await capturePixel(panelAt200.panel.left + 40, panelAt200.panel.top + 4)
    assert.ok(Math.abs(panelTopPx.r - 32) <= 4 && Math.abs(panelTopPx.g - 36) <= 4 && Math.abs(panelTopPx.b - 46) <= 4, `#6 (F3) scrollTop=200: session panel top edge is 100% opaque (unmasked, got ${JSON.stringify(panelTopPx)})`)

    // 3. #1 (Option 1) macOS Floating Glass Sidebar: expanded 236px (topbar left 256px) <-> collapsed 52px (topbar left 126px), full-bleed canvas at x=0, zero top vertical seam
    const expanded = await evaluate('window.renderRealDom({ theme: "dark", collapsed: false, mode: "chat", scrollTop: 0 })')
    assert.equal(expanded.sidebarColWidth, 236, '#1 (Option 1): expanded floating glass sidebar is strictly 236px wide')
    assert.equal(expanded.centerColLeft, 0, '#1 (Option 1): full-bleed centerCol begins at x=0 (zero top seam)')
    assert.equal(expanded.leftIsland.left, 256, `#1 (Option 1): expanded left island aligns to sidebar right + 12px (left=${expanded.leftIsland.left})`)

    const collapsed = await evaluate('window.renderRealDom({ theme: "dark", collapsed: true, mode: "chat", scrollTop: 0 })')
    assert.equal(collapsed.headerHeight, 62, '#1 (Option 1): macOS header height stays strictly 62px')
    assert.equal(collapsed.sidebarColWidth, 52, '#1 (Option 1): collapsed floating glass sidebar morphs smoothly to 52px wide')
    assert.equal(collapsed.centerColLeft, 0, '#1 (Option 1): full-bleed centerCol remains at x=0 with zero vertical seam')
    assert.equal(collapsed.contentTopLeftRadius, '0px', '#1 (Option 1): full-bleed canvas keeps 0px radius (no seam splitting traffic lights)')
    assert.equal(collapsed.contentBorderTopWidth, '0px', '#1 (Option 1): full-bleed canvas has no top seam border')
    assert.equal(collapsed.headerTopLeftRadius, '0px', '#1 (Option 1): floating header keeps 0px radius over full-bleed wallpaper')
    assert.equal(collapsed.leftIsland.left, 92, `#1 (Option 1 · 1-2): collapsed macOS left island shifts cleanly to x=92px after 80pt traffic lights (left=${collapsed.leftIsland.left})`)
    const leftCenterY = (collapsed.leftIsland.top + collapsed.leftIsland.bottom) / 2
    assert.ok(leftCenterY <= 29, `#1 (Option 1): macOS left island center (${leftCenterY}px) aligns tightly with traffic lights (27px)`)

    // 4. #7 (F2) Motion video scroll mask + Static wallpaper ::after veil + live .kode-goal-panel & .kode-subagents-panel-head backdrop-filter blur
    const bleedCheck = await evaluate('window.renderRealDom({ theme: "dark", collapsed: false, scene: true, motion: true, mode: "chat", scrollTop: 120 })')
    assert.ok(bleedCheck.scrollHeight > bleedCheck.clientHeight, `#7 (F2) motion: chat scrollport is scrollable (${bleedCheck.scrollHeight} > ${bleedCheck.clientHeight})`)
    assert.equal(bleedCheck.scrollTop, 120, '#7 (F2) motion: scrollTop applied genuinely (120)')
    assert.match(bleedCheck.scrollMask, /linear-gradient\(/, '#7 (F2) motion: [data-conversation-scroll] applies top fade mask-image over live video')
    const gapPx = await capturePixel(Math.round((bleedCheck.spacer.left + bleedCheck.spacer.right) / 2), 10)
    assert.ok(gapPx.r > 200 && gapPx.g < 110 && gapPx.b > 120, `#7 (F2) motion: y=10 blank topbar gap shows pure sakura wallpaper with zero white prose bleed-through and zero black bar (got ${JSON.stringify(gapPx)})`)

    // Static wallpaper chat with [data-composer-seat] (.kode-goal-panel & .kode-subagents-panel-head):
    // 1) [data-conversation-scroll] must NOT have mask-image (so it is never a backdrop root)
    // 2) Both .kode-goal-panel and .kode-subagents-panel-head genuinely blur 6px wallpaper stripes (variance drops from >=1000 to <=25)
    // 3) At scrollTop=0 and scrollTop=200, the ::after wallpaper veil eliminates white prose bleed-through in y=10 blank topbar gap
    const staticChatStriped0 = await evaluate('window.renderRealDom({ theme: "dark", collapsed: false, scene: true, motion: false, striped: true, dockGlass: true, mode: "chat", scrollTop: 0 })')
    assert.ok(staticChatStriped0.scrollHeight > staticChatStriped0.clientHeight, `P2 static chat scrollTop=0: scrollport is scrollable (${staticChatStriped0.scrollHeight} > ${staticChatStriped0.clientHeight})`)
    assert.equal(staticChatStriped0.scrollTop, 0, 'P2 static chat scrollTop=0: scrollTop is 0')
    assert.equal(staticChatStriped0.scrollMask, 'none', 'P2 static chat: [data-conversation-scroll] drops mask-image so it is never a backdrop root')
    assert.match(staticChatStriped0.contentAfterMask, /linear-gradient\(/, 'P2 static chat: sibling [data-conversation-content]::after applies top wallpaper fade veil')
    assert.match(staticChatStriped0.goalPanelBackdrop, /blur\(/, 'P2 static chat: .kode-goal-panel keeps live backdrop-filter blur')
    assert.equal(staticChatStriped0.subagentsHeadBackdrop, 'none', 'P2 static chat: .kode-subagents-panel-head keeps zero backdrop-filter')
    const staticChatStriped0Png = await capturePng()
    const chatRawStripeVar = scanlineRedVariance(staticChatStriped0Png, 280, 400, 120)
    const goalBlurVar0 = scanlineRedVariance(staticChatStriped0Png, Math.round(staticChatStriped0.goalPanel.left + 160), Math.round(staticChatStriped0.goalPanel.left + 280), Math.round(staticChatStriped0.goalPanel.top + 18))
    const subagentsVar0 = scanlineRedVariance(staticChatStriped0Png, Math.round(staticChatStriped0.subagentsHead.left + 160), Math.round(staticChatStriped0.subagentsHead.left + 280), Math.round(staticChatStriped0.subagentsHead.top + 18))
    assert.ok(chatRawStripeVar >= 1000, `P2 static chat: raw 6px striped wallpaper has high variance (got ${chatRawStripeVar})`)
    assert.ok(goalBlurVar0 <= 25 && goalBlurVar0 < chatRawStripeVar * 0.05, `P2 static chat (scrollTop=0): .kode-goal-panel genuinely blurs 6px striped wallpaper (raw=${chatRawStripeVar}, blurred=${goalBlurVar0})`)
    assert.ok(subagentsVar0 <= 40, `Scheme 2 static chat (scrollTop=0, no poster): .kode-subagents-panel uses clean .96 safe fallback suppressing underlying stripe bleed (raw=${chatRawStripeVar}, subagents=${subagentsVar0})`)

    const staticChatStriped200 = await evaluate('window.renderRealDom({ theme: "dark", collapsed: false, scene: true, motion: false, striped: true, dockGlass: true, mode: "chat", scrollTop: 200 })')
    assert.ok(staticChatStriped200.scrollHeight > staticChatStriped200.clientHeight, `P2 static chat scrollTop=200: scrollport is scrollable (${staticChatStriped200.scrollHeight} > ${staticChatStriped200.clientHeight})`)
    assert.equal(staticChatStriped200.scrollTop, 200, 'P2 static chat scrollTop=200: scrollTop applied genuinely (200)')
    const staticChatStriped200Png = await capturePng()
    const goalBlurVar200 = scanlineRedVariance(staticChatStriped200Png, Math.round(staticChatStriped200.goalPanel.left + 160), Math.round(staticChatStriped200.goalPanel.left + 280), Math.round(staticChatStriped200.goalPanel.top + 18))
    const subagentsVar200 = scanlineRedVariance(staticChatStriped200Png, Math.round(staticChatStriped200.subagentsHead.left + 160), Math.round(staticChatStriped200.subagentsHead.left + 280), Math.round(staticChatStriped200.subagentsHead.top + 18))
    assert.ok(goalBlurVar200 <= 25 && goalBlurVar200 < chatRawStripeVar * 0.05, `P2 static chat (scrollTop=200): .kode-goal-panel still blurs 6px striped wallpaper (raw=${chatRawStripeVar}, blurred=${goalBlurVar200})`)
    assert.ok(subagentsVar200 <= 40, `Scheme 2 static chat (scrollTop=200, no poster): .kode-subagents-panel keeps clean .96 safe fallback suppressing underlying stripe bleed (raw=${chatRawStripeVar}, subagents=${subagentsVar200})`)
    // Verify F2 zero prose bleed-through at y=10 over the white .bleed-slab scrolled to y=0..66px in static chat mode (scrollTop=200):
    const staticGapStripeVar200 = scanlineRedVariance(staticChatStriped200Png, Math.round((staticChatStriped200.spacer.left + staticChatStriped200.spacer.right) / 2 - 40), Math.round((staticChatStriped200.spacer.left + staticChatStriped200.spacer.right) / 2 + 40), 10)
    assert.ok(staticGapStripeVar200 >= 1000, `P2 static chat (scrollTop=200): y=10 blank topbar gap shows exact striped wallpaper via ::after veil with zero white prose bleed-through (got variance=${staticGapStripeVar200})`)

    const staticSakura200 = await evaluate('window.renderRealDom({ theme: "dark", collapsed: false, scene: true, motion: false, dockGlass: true, mode: "chat", scrollTop: 200 })')
    assert.equal(staticSakura200.scrollTop, 200, 'F2 static sakura chat scrollTop=200: scrollTop applied genuinely (200)')
    const staticSakuraGapPx = await capturePixel(Math.round((staticSakura200.spacer.left + staticSakura200.spacer.right) / 2), 10)
    assert.ok(staticSakuraGapPx.r < 120 && staticSakuraGapPx.g < 120, `F2 static sakura chat (scrollTop=200): y=10 blank topbar gap inside reading corridor has zero white prose bleed-through (got ${JSON.stringify(staticSakuraGapPx)})`)

    const staticDark = await evaluate('window.renderRealDom({ theme: "dark", scene: true, motion: false })')
    const staticLight = await evaluate('window.renderRealDom({ theme: "light", scene: true, motion: false })')
    const motionLight = await evaluate('window.renderRealDom({ theme: "light", scene: true, motion: true })')
    const alphaOf = bg => parseCssColor(bg)?.a ?? -1
    assert.ok(Math.abs(alphaOf(staticDark.leftIslandBg) - 0.52) <= 0.02, `Option B: static dark island alpha ~0.52 (got ${staticDark.leftIslandBg})`)
    assert.ok(Math.abs(alphaOf(staticDark.toolsBeforeBg) - 0.52) <= 0.02, `Option B: static dark tools::before alpha ~0.52 (got ${staticDark.toolsBeforeBg})`)
    assert.ok(Math.abs(alphaOf(staticLight.leftIslandBg) - 0.56) <= 0.02, `Option B: static light island alpha ~0.56 (got ${staticLight.leftIslandBg})`)
    assert.ok(Math.abs(alphaOf(staticLight.toolsBeforeBg) - 0.56) <= 0.02, `Option B: static light tools::before alpha ~0.56 (got ${staticLight.toolsBeforeBg})`)
    assert.ok(Math.abs(alphaOf(bleedCheck.leftIslandBg) - 0.52) <= 0.02, `Option B: motion dark island alpha ~0.52 (got ${bleedCheck.leftIslandBg})`)
    assert.ok(Math.abs(alphaOf(motionLight.leftIslandBg) - 0.56) <= 0.02, `Option B: motion light island alpha ~0.56 (got ${motionLight.leftIslandBg})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: Option 1 fixed [data-sidebar-toggle] resists SidebarRoot .fading and .railIn across all 4 phases', { skip: skipChrome, timeout: 60000 }, async () => {
  const macosCss = extractMacosHeaderCss()
  const css = extractPartnerTopbarCss()
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pg-toggle-phases-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    // Exact upstream SidebarRoot.module.css collapse animation rules (.fading > * and .railIn .iconButton).
    const upstreamSidebarCss = `
      .SidebarRoot_root {
        --ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1);
        display: flex;
        flex-direction: column;
        height: 100%;
        padding: 6px 8px;
        box-sizing: border-box;
      }
      .SidebarRoot_logoRow {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        height: 60px;
        padding: 8px 0 8px 8px;
        box-sizing: border-box;
        overflow: hidden;
      }
      .SidebarRoot_collapsed .SidebarRoot_logoRow {
        height: 36px;
        padding: 0;
        margin-bottom: 12px;
        justify-content: flex-start;
        overflow: visible;
      }
      .SidebarRoot_brand {
        flex: 1;
        min-width: 0;
        display: inline-flex;
        align-items: center;
        border: 0;
        background: transparent;
      }
      .SidebarRoot_iconButton {
        position: relative;
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: none;
        padding: 0;
        background: transparent;
      }
      .SidebarRoot_collapsed .SidebarRoot_iconButton {
        width: 36px;
        height: 36px;
      }
      .SidebarRoot_fading > * {
        opacity: 0;
        transition: opacity 150ms var(--ds-ease-in-out);
      }
      .SidebarRoot_railIn .SidebarRoot_iconButton,
      .SidebarRoot_railIn .SidebarRoot_panelList {
        animation: rail-in 150ms var(--ds-ease-in-out) backwards;
      }
      @keyframes rail-in {
        from {
          opacity: 0;
          transform: translateX(49px);
        }
      }
    `

    // Kode macOS sets data-kode-platform="macos" (NOT data-platform="darwin"), so toggle renders inside logoRow.
    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1000px; height: 500px; overflow: hidden; }
      :root, body {
        --dsw-alias-bg-base: #14161c;
        --dsw-alias-label-primary: #eef2fa;
        --dsw-alias-label-secondary: #a3a9b5;
      }
      #root, [data-slot="root"] { width: 100%; height: 100%; }
      [data-slot="root"] > [class$="_frame"] { display: grid; grid-template-columns: 200px minmax(0, 1fr); width: 100%; height: 100%; position: relative; }
      [data-slot="root"] > [class$="_frame"][data-sidebar-collapsed] { grid-template-columns: 56px minmax(0, 1fr); }
      ${upstreamSidebarCss}
    </style><style id="kode-css">
      ${macosCss}
      ${css}
    </style></head><body><div id="root"><div data-slot="root">
      <div id="frame" class="AppFrame_frame">
        <div class="AppFrame_sidebarCol">
          <div data-slot="sidebar" style="display:contents">
            <div id="sb-root" class="SidebarRoot_root">
              <div id="logo-row" class="SidebarRoot_logoRow" data-window-drag="">
                <button id="brand" type="button" class="SidebarRoot_brand SidebarRoot_wide">Kode</button>
                <button id="toggle" type="button" data-sidebar-toggle="" class="SidebarRoot_iconButton SidebarRoot_toggle" aria-label="收起侧栏">
                  <span class="SidebarRoot_railMark">M</span>
                  <svg class="SidebarRoot_panelIcon" width="16" height="16" viewBox="0 0 16 16"></svg>
                </button>
              </div>
              <div id="panel-list" class="SidebarRoot_panelList">记忆库</div>
            </div>
          </div>
        </div>
        <div class="AppFrame_centerCol"></div>
      </div>
    </div></div><script>
      const frame = document.getElementById('frame');
      const sbRoot = document.getElementById('sb-root');
      const logoRow = document.getElementById('logo-row');
      const brand = document.getElementById('brand');
      const toggle = document.getElementById('toggle');
      const panelList = document.getElementById('panel-list');
      const effectiveOpacity = el => {
        let acc = 1;
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          acc *= parseFloat(getComputedStyle(cur).opacity || '1');
        }
        return +acc.toFixed(4);
      };
      const snapshot = () => {
        const tCs = getComputedStyle(toggle);
        const tRect = toggle.getBoundingClientRect();
        const bCs = brand.isConnected ? getComputedStyle(brand) : null;
        const pCs = getComputedStyle(panelList);
        const lCs = getComputedStyle(logoRow);
        return {
          toggle: {
            opacity: +parseFloat(tCs.opacity).toFixed(4),
            effectiveOpacity: effectiveOpacity(toggle),
            transform: tCs.transform,
            animationName: tCs.animationName,
            left: +tRect.left.toFixed(2),
            top: +tRect.top.toFixed(2),
            width: +tRect.width.toFixed(2),
            height: +tRect.height.toFixed(2),
          },
          logoRowOpacity: +parseFloat(lCs.opacity).toFixed(4),
          brandOpacity: bCs ? +parseFloat(bCs.opacity).toFixed(4) : null,
          panelListOpacity: +parseFloat(pCs.opacity).toFixed(4),
          panelListAnimationName: pCs.animationName,
        };
      };
      window.runPhases = async ({ disableKodeCss = false } = {}) => {
        document.getElementById('kode-css').disabled = disableKodeCss;
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const raf = () => new Promise(r => requestAnimationFrame(() => r()));

        // Phase 1: normal expanded
        frame.removeAttribute('data-sidebar-collapsed');
        sbRoot.className = 'SidebarRoot_root';
        if (!brand.isConnected) logoRow.prepend(brand);
        await raf();
        const normal = snapshot();

        // Phase 2: .fading (first 150ms of collapse, wide still mounted)
        frame.setAttribute('data-sidebar-collapsed', '');
        sbRoot.className = 'SidebarRoot_root SidebarRoot_fading';
        await wait(220);
        const fading = snapshot();

        // Phase 3: .railIn (settle entry into rail — rail-in 150ms running right now)
        brand.remove();
        sbRoot.className = 'SidebarRoot_root SidebarRoot_collapsed SidebarRoot_railIn';
        // Force style flush and read immediately at t~0ms of rail-in animation (peak translateX(49px) & opacity:0 if unfixed).
        void toggle.offsetWidth;
        const railIn = snapshot();

        // Phase 4: settled collapsed
        await wait(220);
        sbRoot.className = 'SidebarRoot_root SidebarRoot_collapsed';
        await raf();
        const collapsed = snapshot();

        return { normal, fading, railIn, collapsed };
      };
    </script></body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 500, deviceScaleFactor: 2, mobile: false })
    // Explicitly test with live animations enabled (not reduced motion) so .fading and .railIn actually execute.
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const phases = await evaluate('window.runPhases({ disableKodeCss: false })')
    for (const name of ['normal', 'fading', 'railIn', 'collapsed']) {
      const t = phases[name].toggle
      assert.equal(t.opacity, 1, `${name}: [data-sidebar-toggle] opacity stays 1 (got ${t.opacity})`)
      assert.equal(t.effectiveOpacity, 1, `${name}: [data-sidebar-toggle] effective ancestor-multiplied opacity stays 1 (got ${t.effectiveOpacity})`)
      assert.equal(t.transform, 'none', `${name}: [data-sidebar-toggle] transform stays none (got ${t.transform})`)
      assert.equal(t.animationName, 'none', `${name}: [data-sidebar-toggle] animationName stays none (got ${t.animationName})`)
    }
    // 1-1B expanded: ◧ lives inside top-right of the 236px glass card (left:8..244, top:8..48), clearing green light at x=80pt and vertically centered at y≈27px.
    assert.ok(phases.normal.toggle.left >= 86 && phases.normal.toggle.left + phases.normal.toggle.width <= 244, `1-1B expanded: ◧ sits inside sidebar top-right (${JSON.stringify(phases.normal.toggle)})`)
    assert.ok(phases.normal.toggle.top >= 8 && phases.normal.toggle.top + phases.normal.toggle.height <= 46, `1-1B expanded: ◧ sits inside upper drag row (${JSON.stringify(phases.normal.toggle)})`)
    assert.ok(Math.abs(phases.normal.toggle.top + phases.normal.toggle.height / 2 - 27) <= 1.5, `1-1B expanded: ◧ vertical center aligns with traffic lights y≈27px (${JSON.stringify(phases.normal.toggle)})`)
    // 1-2 collapsed: ◧ lives centered inside row 1 of the 52px vertical glass island (left:8..60, top:48+).
    assert.ok(phases.collapsed.toggle.left >= 8 && phases.collapsed.toggle.left + phases.collapsed.toggle.width <= 60, `1-2 collapsed: ◧ sits centered inside 52px vertical island (${JSON.stringify(phases.collapsed.toggle)})`)
    assert.ok(phases.collapsed.toggle.top >= 48 && phases.collapsed.toggle.top <= 64, `1-2 collapsed: ◧ sits in row 1 of top:48px vertical island (${JSON.stringify(phases.collapsed.toggle)})`)
    // Verify other siblings inside root STILL fade out / rail-in normally!
    assert.equal(phases.fading.logoRowOpacity, 1, 'fading: logoRow stays opacity 1 so in-flow toggle does not fade')
    assert.equal(phases.fading.panelListOpacity, 0, 'fading: sibling .panelList still fades out to 0')
    assert.equal(phases.railIn.panelListAnimationName, 'rail-in', 'railIn: .panelList still runs upstream rail-in animation')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: PR437 Bug #3 unified glass + BLUR_ACTIVE, Bug #4 sidebar drag sync, Bug #5 Hero & active transparent composerSeat, and Bug #6 width handles', { skip: skipChrome, timeout: 90000 }, async () => {
  const agentClientEntry = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  const syncFnStart = agentClientEntry.indexOf('  function parseFloatingSidebarExpandedWidth(')
  const syncFnEnd = agentClientEntry.indexOf('  return { inject:', syncFnStart)
  assert.ok(syncFnStart >= 0 && syncFnEnd > syncFnStart, 'extracts real installFloatingSidebarWidthSync from agent-client.js')
  const syncFnSource = agentClientEntry.slice(syncFnStart, syncFnEnd)

  const sceneStart = stylesSource.indexOf('@property --kode-scene-scrim-alpha{')
  const sceneEnd = stylesSource.indexOf('/* DSH keeps the pinned session-panel end reserve', sceneStart)
  assert.ok(sceneStart >= 0 && sceneEnd > sceneStart, 'extracts real scene & composer CSS from styles.js')
  const sceneCss = stylesSource.slice(sceneStart, sceneEnd)

  const sidebarTokStart = stylesSource.indexOf('/* S1/S2/S4 + Option 1 Floating Glass Sidebar tokens')
  const sidebarTokEnd = stylesSource.indexOf('/* S2: Activity reminders', sidebarTokStart)
  const sidebarTokCss = stylesSource.slice(sidebarTokStart, sidebarTokEnd)

  const macosStart = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const macosEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"][data-sidebar-drawer] {', macosStart)
  assert.ok(macosStart >= 0 && macosEnd > macosStart, 'extracts real macOS floating frame + width-handle CSS from styles.js')
  const macosCss = stylesSource.slice(macosStart, macosEnd)

  const topbarCss = extractPartnerTopbarCss()

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pr437-bugs3456-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    // Production load order: kode.agent-styles mounts FIRST; upstream CSS modules mount LATER.
    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos"><head><meta charset="utf-8"><style id="theme-tokens">
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1440px; height: 760px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-layer-2: rgb(255, 255, 255);
        --dsw-specific-input-major: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-menu-surface-fill: rgba(252, 253, 254, .70);
        --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(14, 16, 22);
        --dsw-alias-bg-layer-1: rgb(24, 27, 36);
        --dsw-alias-bg-layer-2: rgb(30, 34, 44);
        --dsw-specific-input-major: rgb(24, 27, 36);
        --dsw-alias-label-primary: rgb(244, 246, 252);
        --dsw-alias-label-secondary: rgb(168, 175, 189);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-menu-surface-fill: rgba(48, 49, 54, .64);
      }
    </style><style id="kode-agent-styles">
      ${sceneCss}
      ${sidebarTokCss}
      ${macosCss}
      ${topbarCss}
    </style><style id="upstream-late-mounted">
      @property --dsh-chat-content-width-resolved { syntax: '<length>'; inherits: true; initial-value: 680px; }
      @property --dsh-chat-end-inset-resolved { syntax: '<length>'; inherits: true; initial-value: 0px; }
      #root, [data-slot="root"] { width: 1440px; height: 760px; position: relative; }
      .AppFrame_frame { position: relative; display: grid; width: 1440px; height: 760px; overflow: hidden; }
      .AppFrame_centerCol { display: flex; flex-direction: column; min-width: 0; height: 100%; position: relative; }
      .AppFrame_dragHandle { position: absolute; top: 0; bottom: 0; cursor: col-resize; }
      .ConvRoot_root { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; width: 100%; }
      .ConvRoot_body {
        position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; width: 100%;
        --dsh-chat-content-width-resolved: var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px));
        --dsh-chat-content-width: var(--dsh-chat-content-width-resolved);
        --dsh-composer-side-clearance: 16px;
        --dsh-chat-end-reserve-max: calc(var(--dsh-conversation-viewport-width) - var(--dsh-chat-content-width-resolved) - var(--dsh-composer-side-clearance) - 16px);
        --dsh-chat-end-inset-resolved: min(
          max(0px, calc((var(--dsh-chat-end-reserve-max) - var(--dsh-chat-end-reserve, 0px)) * 10000000 + 1000px)),
          calc(2 * max(0px, var(--dsh-chat-end-reserve, 0px) - (var(--dsh-conversation-viewport-width) - var(--dsh-chat-content-width-resolved)) / 2))
        );
        --dsh-chat-end-inset: var(--dsh-chat-end-inset-resolved);
      }
      .ConvRoot_scrollBody {
        display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto;
        padding-inline-end: var(--dsh-chat-end-inset, 0px);
      }
      .ConvRoot_transcriptWrap {
        width: 100%;
        padding-inline: calc(var(--dsh-composer-side-clearance, 16px) + 16px);
      }
      .ConvRoot_transcript {
        max-width: var(--dsh-chat-content-width);
        width: 100%;
        margin-inline: auto;
        min-height: 220px;
      }
      .ConvRoot_widthHandle { position: absolute; top: 0; bottom: 0; z-index: 2; cursor: col-resize; }
      .ConvRoot_widthHandle[data-side="left"] {
        right: calc(50% + var(--dsh-chat-end-inset) / 2 + var(--dsh-chat-content-width) / 2 + 24px);
        width: min(10px, calc((100% - var(--dsh-chat-end-inset) - var(--dsh-chat-content-width)) / 2 - 24px - 24px));
      }
      .ConvRoot_widthHandle[data-side="right"] {
        left: calc(50% - var(--dsh-chat-end-inset) / 2 + var(--dsh-chat-content-width) / 2 + 24px);
        width: min(10px, calc((100% + var(--dsh-chat-end-inset) - var(--dsh-chat-content-width)) / 2 - 24px - 24px));
      }
      /* Late-mounted upstream SessionPanel .panel (0,1,0) & MenuSurface .surface (0,1,0) */
      .UpstreamSessionPanel_panel {
        position: absolute; top: 76px; right: 16px; width: 300px; height: 280px; z-index: 18;
        background: rgb(32, 36, 46); border-radius: 12px; backdrop-filter: none; -webkit-backdrop-filter: none;
      }
      .UpstreamMenu_surface {
        position: absolute; top: 76px; left: 560px; width: 200px; height: 120px; z-index: 22;
        background: rgb(40, 42, 48); border-radius: 12px; backdrop-filter: none; -webkit-backdrop-filter: none;
      }
      /* Late-mounted upstream ConversationRoot .composerSeat (0,3,0) */
      .ConvRoot_root[data-phase='active'] :where(:scope, *) .ConvRoot_composerSeat,
      .ConvRoot_embeddedBody[data-content-phase='active'] :where(:scope, *) .ConvRoot_composerSeat {
        position: sticky; bottom: 0; margin-top: auto; z-index: 9; padding: 16px;
        background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-bg-base) 0%, transparent) 0px, var(--dsw-alias-bg-base) 36px);
      }
      .UpstreamInput_card {
        width: 680px; margin: 0 auto; padding: 14px 18px; border-radius: 28px;
        border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-specific-input-major);
      }
    </style></head><body data-ds-dark-theme="true">
      <div id="root"><div data-slot="root">
        <div id="frame" class="AppFrame_frame" style="grid-template-columns: 280px minmax(0, 1fr)">
          <div id="sidebar-col" class="AppFrame_sidebarCol"></div>
          <div id="sidebar-handle" class="AppFrame_dragHandle" data-side="sidebar" style="left: 280px"></div>
          <div id="center-col" class="AppFrame_centerCol">
            <div id="conv-root" class="ConvRoot_root" data-phase="active">
              <header id="header" data-window-drag=""></header>
              <div id="conv-content" class="ConvRoot_body" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora"
                style="--dsh-conversation-column-width:1440px;--dsh-conversation-viewport-width:1440px;--kode-scene-opacity:100%;--kode-scene-image:repeating-linear-gradient(90deg,#ff0066 0px,#ff0066 6px,#00ffff 6px,#00ffff 12px);">
                <div id="motion-video" class="kode-scene-video" data-scene-mode="motion" style="display:none"></div>
                <div data-slot-factory="conversation.widthControls" style="display:contents">
                  <div id="width-left" class="ConvRoot_widthHandle" data-side="left" data-width-handle="left"></div>
                  <div id="width-right" class="ConvRoot_widthHandle" data-side="right" data-width-handle="right"></div>
                </div>
                <div id="scroll" class="ConvRoot_scrollBody" data-conversation-scroll="">
                  <div class="ConvRoot_transcriptWrap"><div id="transcript" class="ConvRoot_transcript">Transcript column</div></div>
                  <div id="composer-seat" class="ConvRoot_composerSeat" data-composer-seat="">
                    <div id="composer-card" class="UpstreamInput_card" data-composer-card="">Composer input</div>
                  </div>
                </div>
                <div data-chat-aside=""><aside id="session-panel" class="UpstreamSessionPanel_panel" data-session-panel="docked">Session panel</aside></div>
              </div>
            </div>
          </div>
          <div id="menu-surface" class="UpstreamMenu_surface" data-menu-material="">Menu</div>
        </div>
      </div></div>
      <script>
        ${syncFnSource}
        const cleanups = [];
        installFloatingSidebarWidthSync({ effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop); } });
        window.__disposeSidebarSync = () => { for (const fn of cleanups.splice(0)) fn(); };
      </script>
    </body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 760, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const capturePng = async () => {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(data, 'base64')
    }
    const scanlineRedVariance = (pngBuf, x0, x1, y) => {
      const reds = []
      for (let x = x0; x <= x1; x++) reds.push(decodePngPixel(pngBuf, x, y).r)
      const mean = reds.reduce((sum, v) => sum + v, 0) / reds.length
      return +(reds.reduce((sum, v) => sum + (v - mean) ** 2, 0) / reds.length).toFixed(2)
    }

    // 1. Bug #3: Static dark & light real pixel blur (BLUR_ACTIVE=true) + Motion 84%/88% tint (backdrop-filter: none)
    for (const theme of ['dark', 'light']) {
      await evaluate(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        const c = document.getElementById('conv-content');
        c.setAttribute('data-content-phase', 'active');
        c.removeAttribute('data-kode-scene-motion');
        c.style.background = 'repeating-linear-gradient(90deg,#ff0066 0px,#ff0066 6px,#00ffff 6px,#00ffff 12px)';
        document.getElementById('motion-video').style.display = 'none';
      })()`)
      const staticGlass = await evaluate(`(() => {
        const sp = getComputedStyle(document.getElementById('session-panel'));
        const sb = getComputedStyle(document.getElementById('sidebar-col'), '::before');
        const mm = getComputedStyle(document.getElementById('menu-surface'));
        const mmBefore = getComputedStyle(document.getElementById('menu-surface'), '::before');
        return {
          spBg: sp.backgroundColor, spBlur: sp.backdropFilter, spRadius: sp.borderRadius,
          sbBg: sb.backgroundColor, sbBlur: sb.backdropFilter,
          mmBg: mm.backgroundColor, mmBlur: mm.backdropFilter, mmBeforeBlur: mmBefore.backdropFilter,
          spRect: document.getElementById('session-panel').getBoundingClientRect().toJSON(),
          sbRect: document.getElementById('sidebar-col').getBoundingClientRect().toJSON(),
        };
      })()`)
      const expectedPanelAlpha = 0.96
      const expectedSidebarAlpha = theme === 'dark' ? 0.48 : 0.52
      assert.equal(staticGlass.spBlur, 'none', `Scheme 2 (${theme}): aside[data-session-panel] beats late upstream .panel with zero-blur safe fallback`)
      assert.equal(staticGlass.sbBlur, 'none', `Scheme 2 (${theme}): floating sidebar uses zero-blur stepped tint`)
      assert.equal(staticGlass.mmBlur, 'none', `Bug #3 (${theme}): div[data-menu-material] host keeps backdrop-filter:none so submenus are never clipped`)
      assert.match(staticGlass.mmBeforeBlur, /blur\(28px\)/, `Bug #3 (${theme}): div[data-menu-material] .material/::before applies blur(28px)`)
      assert.ok(Math.abs(parseCssColor(staticGlass.spBg).a - expectedPanelAlpha) <= 0.02, `Scheme 2 (${theme}): session panel no-poster fallback alpha=${expectedPanelAlpha} (got ${staticGlass.spBg})`)
      assert.ok(Math.abs(parseCssColor(staticGlass.sbBg).a - expectedSidebarAlpha) <= 0.02, `Scheme 2 (${theme}): sidebar uses stepped tint alpha=${expectedSidebarAlpha} (got ${staticGlass.sbBg})`)

      const png = await capturePng()
      const rawVar = scanlineRedVariance(png, 400, 520, 260)
      const spVar = scanlineRedVariance(png, Math.round(staticGlass.spRect.left + 30), Math.round(staticGlass.spRect.left + 150), Math.round(staticGlass.spRect.top + 120))
      const sbVar = scanlineRedVariance(png, Math.round(staticGlass.sbRect.left + 30), Math.round(staticGlass.sbRect.left + 150), Math.round(staticGlass.sbRect.top + 180))
      assert.ok(rawVar >= 1000, `Bug #3 (${theme}): unblurred stripes have high variance (${rawVar})`)
      assert.ok(spVar <= 40, `Scheme 2 (${theme}): aside[data-session-panel] no-poster .96 safe fallback suppresses stripe bleed (raw=${rawVar}, panel=${spVar})`)
      assert.ok(sbVar >= 100, `Bug #3 (${theme}): floating sidebar keeps wallpaper visible without GPU blur (raw=${rawVar}, sidebar=${sbVar})`)

      // Motion mode (no poster): session panel keeps .96 safe fallback, sidebar keeps Scheme 2 stepped tint (52% dark / 58% light), zero backdrop-filter
      await evaluate(`(() => {
        document.body.setAttribute('data-kode-scene-motion', '');
        const c = document.getElementById('conv-content');
        c.setAttribute('data-kode-scene-motion', 'true');
        document.getElementById('motion-video').style.display = 'block';
      })()`)
      const motionGlass = await evaluate(`(() => {
        const sp = getComputedStyle(document.getElementById('session-panel'));
        const sb = getComputedStyle(document.getElementById('sidebar-col'), '::before');
        const mm = getComputedStyle(document.getElementById('menu-surface'));
        return { spBg: sp.backgroundColor, spBlur: sp.backdropFilter, spShadow: sp.boxShadow, sbBg: sb.backgroundColor, sbBlur: sb.backdropFilter, mmBg: mm.backgroundColor, mmBlur: mm.backdropFilter };
      })()`)
      const expectedPanelMotion = 0.96
      const expectedSidebarMotion = theme === 'dark' ? 0.48 : 0.52
      assert.equal(motionGlass.spBlur, 'none', `Bug #3 motion (${theme}): session panel disables blur`)
      assert.equal(motionGlass.sbBlur, 'none', `Bug #3 motion (${theme}): sidebar disables blur`)
      assert.equal(motionGlass.mmBlur, 'none', `Bug #3 motion (${theme}): menu disables blur`)
      assert.ok(Math.abs(parseCssColor(motionGlass.spBg).a - expectedPanelMotion) <= 0.02, `Scheme 2 motion (${theme}): session panel uses ${expectedPanelMotion} safe fallback (got ${motionGlass.spBg})`)
      assert.ok(Math.abs(parseCssColor(motionGlass.sbBg).a - expectedSidebarMotion) <= 0.02, `Scheme 2 motion (${theme}): sidebar uses unified ${expectedSidebarMotion} tint (got ${motionGlass.sbBg})`)
      assert.match(motionGlass.spShadow, /inset/, `Bug #3 motion (${theme}): session panel retains top inset specular highlight`)
    }

    // 2. Bug #4: Sidebar horizontal drag resize live sync & 0px handle alignment
    const dragSnap = await evaluate(`(async () => {
      const frame = document.getElementById('frame');
      const handle = document.getElementById('sidebar-handle');
      const sidebar = document.getElementById('sidebar-col');
      const header = document.getElementById('header');
      const scroll = document.getElementById('scroll');
      const tick = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const measure = () => {
        const sb = sidebar.getBoundingClientRect();
        const hd = handle.getBoundingClientRect();
        return {
          expandedVar: frame.style.getPropertyValue('--kode-float-sidebar-expanded-width'),
          sidebarWidth: +sb.width.toFixed(1),
          sidebarRight: +sb.right.toFixed(1),
          handleCenter: +((hd.left + hd.right) / 2).toFixed(1),
          handleDisplay: getComputedStyle(handle).display,
          topbarLeft: parseFloat(getComputedStyle(header).marginLeft),
          contentInset: parseFloat(getComputedStyle(scroll).paddingLeft),
          sidebarTrans: getComputedStyle(sidebar).transitionProperty,
          scrollTrans: getComputedStyle(scroll).transitionProperty,
        };
      };
      frame.setAttribute('data-dragging', '');
      frame.style.gridTemplateColumns = '340px minmax(0, 1fr)';
      handle.style.left = '340px';
      await tick();
      const at340 = measure();
      frame.style.gridTemplateColumns = '400px minmax(0, 1fr)';
      handle.style.left = '400px';
      await tick();
      const at400 = measure();
      frame.removeAttribute('data-dragging');
      frame.setAttribute('data-sidebar-collapsed', '');
      frame.style.gridTemplateColumns = '56px minmax(0, 1fr)';
      await tick();
      // Finish width transition for deterministic collapsed measurement
      for (const a of document.getAnimations()) a.finish();
      await tick();
      const collapsed = measure();
      frame.removeAttribute('data-sidebar-collapsed');
      frame.style.gridTemplateColumns = '340px minmax(0, 1fr)';
      handle.style.left = '340px';
      await tick();
      for (const a of document.getAnimations()) a.finish();
      await tick();
      const restored = measure();
      return { at340, at400, collapsed, restored };
    })()`)
    assert.equal(dragSnap.at340.expandedVar, '296px', 'Bug #4: track 340px writes --kode-float-sidebar-expanded-width: 296px')
    assert.equal(dragSnap.at340.sidebarWidth, 296, 'Bug #4: sidebar island width updates to 296px')
    assert.ok(Math.abs(dragSnap.at340.handleCenter - dragSnap.at340.sidebarRight) <= 0.5, `Bug #4 (340px): drag handle center (${dragSnap.at340.handleCenter}) aligns flush with sidebar right (${dragSnap.at340.sidebarRight})`)
    assert.equal(dragSnap.at340.topbarLeft, 316, 'Bug #4 (340px): topbar left shifts to 296+20=316px')
    assert.equal(dragSnap.at340.contentInset, 312, 'Bug #4 (340px): content inset shifts to 296+16=312px')
    assert.equal(dragSnap.at340.sidebarTrans, 'none', 'Bug #4: [data-dragging] disables sidebarCol transition for zero drag latency')
    assert.equal(dragSnap.at340.scrollTrans, 'none', 'Bug #4: [data-dragging] disables conversation-scroll transition')
    assert.equal(dragSnap.at400.sidebarWidth, 356, 'Bug #4 (400px): sidebar island width updates to 356px')
    assert.ok(Math.abs(dragSnap.at400.handleCenter - dragSnap.at400.sidebarRight) <= 0.5, `Bug #4 (400px): drag handle center (${dragSnap.at400.handleCenter}) aligns flush with sidebar right (${dragSnap.at400.sidebarRight})`)
    assert.equal(dragSnap.at400.topbarLeft, 376, 'Bug #4 (400px): topbar left shifts to 356+20=376px')
    assert.equal(dragSnap.collapsed.sidebarWidth, 52, 'Bug #4 collapsed: sidebar morphs to 52px')
    assert.equal(dragSnap.collapsed.topbarLeft, 92, 'Bug #4 collapsed (1-2 with traffic lights): header drag start shifts to 92px')
    assert.equal(dragSnap.collapsed.handleDisplay, 'none', 'Bug #4 collapsed: resize handle hidden')
    assert.equal(dragSnap.restored.sidebarWidth, 296, 'Bug #4 restored: expanding restores dragged width 296px')

    // 3. Bug #5 (Hero Plan 1 radial vignette + glass composer) & Active Transparent [data-composer-seat] beating late upstream (0,3,0)
    for (const theme of ['dark', 'light']) {
      for (const phase of ['active', 'hero']) {
        for (const motion of [false, true]) {
          const seatSnap = await evaluate(`(() => {
            document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
            document.body.toggleAttribute('data-kode-scene-motion', ${motion});
            const root = document.getElementById('conv-root');
            const c = document.getElementById('conv-content');
            const v = document.getElementById('motion-video');
            root.setAttribute('data-phase', ${JSON.stringify(phase)});
            c.setAttribute('data-content-phase', ${JSON.stringify(phase)});
            c.style.background = '';
            c.toggleAttribute('data-kode-scene-motion', ${motion});
            v.style.display = ${motion ? "'block'" : "'none'"};
            document.body.offsetHeight;
            for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish(); }
            const seatCs = getComputedStyle(document.getElementById('composer-seat'));
            const cardCs = getComputedStyle(document.getElementById('composer-card'));
            const cardBeforeCs = getComputedStyle(document.getElementById('composer-card'), '::before');
            const contentBg = getComputedStyle(c).backgroundImage;
            const videoAfterBg = getComputedStyle(v, '::after').backgroundImage;
            const videoAfterColor = getComputedStyle(v, '::after').backgroundColor;
            return {
              seatBgImg: seatCs.backgroundImage,
              seatBgColor: seatCs.backgroundColor,
              cardHostBlur: cardCs.backdropFilter,
              cardBg: cardBeforeCs.backgroundColor,
              cardBlur: cardBeforeCs.backdropFilter,
              cardRadius: cardCs.borderRadius,
              contentBg,
              videoAfterBg,
              videoAfterColor,
            };
          })()`)
          const tag = `Bug #5/${phase}/${theme}/${motion ? 'motion' : 'static'}`
          assert.equal(seatSnap.seatBgImg, 'none', `${tag}: [data-composer-seat] has backgroundImage=none (beats late upstream 0,3,0 dark gradient)`)
          assert.equal(seatSnap.seatBgColor, 'rgba(0, 0, 0, 0)', `${tag}: [data-composer-seat] has fully transparent backgroundColor`)
          assert.equal(seatSnap.cardRadius, '28px', `${tag}: composer card preserves native 28px border-radius`)
          assert.equal(seatSnap.cardHostBlur, 'none', `${tag}: composer card host avoids Backdrop Root for upward menus`)
          const expectedComposerAlpha = theme === 'dark' ? 0.58 : 0.62
          assert.equal(seatSnap.cardBlur, 'none', `${tag}: composer card uses Option B zero-blur airy tint`)
          assert.ok(Math.abs(parseCssColor(seatSnap.cardBg).a - expectedComposerAlpha) <= 0.02, `${tag}: composer card alpha=${expectedComposerAlpha} (got ${seatSnap.cardBg})`)
          if (!motion) {
            assert.doesNotMatch(seatSnap.contentBg, /radial-gradient\(/, `${tag}: Direction B drops radial-gradient vignette`)
            assert.doesNotMatch(seatSnap.contentBg, /(?:^|,\s*)linear-gradient\(90deg,/, `${tag}: Direction B drops 90deg corridor`)
            const expectedScrimAlpha = phase === 'hero' ? 0 : (theme === 'dark' ? 0.82 : 0.84)
            const scrimColor = parseCssColor(`${seatSnap.contentBg.split('), ')[0]})`)
            assert.ok(scrimColor && Math.abs(scrimColor.a - expectedScrimAlpha) <= 0.02, `${tag}: static ${phase} uniform scrim alpha=${expectedScrimAlpha} (got ${seatSnap.contentBg})`)
          } else {
            assert.equal(seatSnap.videoAfterBg, 'none', `${tag}: motion video::after uses uniform background-color with no gradient`)
            const expectedVideoScrimAlpha = phase === 'hero' ? 0 : (theme === 'dark' ? 0.82 : 0.84)
            const videoAfterParsed = parseCssColor(seatSnap.videoAfterColor)
            assert.ok(Math.abs(videoAfterParsed.a - expectedVideoScrimAlpha) <= 0.02, `${tag}: motion ${phase} video::after uniform scrim alpha=${expectedVideoScrimAlpha} (got ${seatSnap.videoAfterColor})`)
          }
        }
      }
    }

    // 4. Bug #6: Conversation width handles & content column clamping (expanded max drag + collapsed docked session panel)
    const widthSnap = await evaluate(`(async () => {
      const frame = document.getElementById('frame');
      const content = document.getElementById('conv-content');
      const sidebar = document.getElementById('sidebar-col');
      const transcript = document.getElementById('transcript');
      const leftH = document.getElementById('width-left');
      const rightH = document.getElementById('width-right');
      const tick = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const read = () => {
        const sb = sidebar.getBoundingClientRect();
        const tr = transcript.getBoundingClientRect();
        const lh = leftH.getBoundingClientRect();
        const rh = rightH.getBoundingClientRect();
        return {
          sidebarRight: +sb.right.toFixed(1),
          trLeft: +tr.left.toFixed(1),
          trRight: +tr.right.toFixed(1),
          trWidth: +tr.width.toFixed(1),
          lhLeft: +lh.left.toFixed(1),
          lhRight: +lh.right.toFixed(1),
          lhWidth: +lh.width.toFixed(1),
          rhLeft: +rh.left.toFixed(1),
          rhRight: +rh.right.toFixed(1),
          rhWidth: +rh.width.toFixed(1),
          leftGapToText: +(tr.left - lh.right).toFixed(1),
          rightGapToText: +(rh.left - tr.right).toFixed(1),
        };
      };
      // Case A: Expanded default (track=280 -> I=252), user dragged max pref=1104px, no end reserve
      frame.removeAttribute('data-sidebar-collapsed');
      frame.style.gridTemplateColumns = '280px minmax(0, 1fr)';
      content.style.setProperty('--dsh-chat-user-width', '1104px');
      content.style.setProperty('--dsh-chat-end-reserve', '0px');
      await tick();
      for (const a of document.getAnimations()) a.finish();
      await tick();
      const expandedMax = read();

      // Case B: Collapsed (I=68), pref=900px, docked session panel reserve=296px -> endInset=120px
      frame.setAttribute('data-sidebar-collapsed', '');
      frame.style.gridTemplateColumns = '56px minmax(0, 1fr)';
      content.style.setProperty('--dsh-chat-user-width', '900px');
      content.style.setProperty('--dsh-chat-end-reserve', '296px');
      await tick();
      for (const a of document.getAnimations()) a.finish();
      await tick();
      const collapsedDocked = read();
      return { expandedMax, collapsedDocked };
    })()`)

    // Case A assertions (W=1440, I=252, effective=1188, clamped max=1188-176=1012px):
    assert.equal(widthSnap.expandedMax.trWidth, 1012, `Bug #6 expanded max: content width clamps to 1012px (got ${widthSnap.expandedMax.trWidth})`)
    assert.ok(Math.abs(widthSnap.expandedMax.leftGapToText - 24) <= 0.5, `Bug #6 expanded max: left handle sits 24px outside text (got ${widthSnap.expandedMax.leftGapToText})`)
    assert.ok(Math.abs(widthSnap.expandedMax.rightGapToText - 24) <= 0.5, `Bug #6 expanded max: right handle sits 24px outside text (got ${widthSnap.expandedMax.rightGapToText})`)
    assert.ok(widthSnap.expandedMax.lhLeft >= widthSnap.expandedMax.sidebarRight + 24, `Bug #6 expanded max: left handle (${widthSnap.expandedMax.lhLeft}) never invades floating sidebar (${widthSnap.expandedMax.sidebarRight})`)
    assert.equal(widthSnap.expandedMax.lhWidth, 10, 'Bug #6 expanded max: left handle keeps full 10px hit width')
    assert.equal(widthSnap.expandedMax.rhWidth, 10, 'Bug #6 expanded max: right handle keeps full 10px hit width')

    // Case B assertions (W=1440, I=68, effective=1372, pref=900, reserve=296 -> endInset=2*(296-(1372-900)/2)=120px):
    assert.equal(widthSnap.collapsedDocked.trWidth, 900, `Bug #6 collapsed+docked: content width stays 900px (got ${widthSnap.collapsedDocked.trWidth})`)
    assert.ok(Math.abs(widthSnap.collapsedDocked.leftGapToText - 24) <= 0.5, `Bug #6 collapsed+docked: left handle sits 24px outside shifted text (got ${widthSnap.collapsedDocked.leftGapToText})`)
    assert.ok(Math.abs(widthSnap.collapsedDocked.rightGapToText - 24) <= 0.5, `Bug #6 collapsed+docked: right handle sits 24px outside shifted text (got ${widthSnap.collapsedDocked.rightGapToText})`)
    assert.ok(widthSnap.collapsedDocked.lhLeft >= widthSnap.collapsedDocked.sidebarRight + 24, `Bug #6 collapsed+docked: left handle clears collapsed sidebar (${widthSnap.collapsedDocked.lhLeft} >= ${widthSnap.collapsedDocked.sidebarRight + 24})`)
    assert.equal(widthSnap.collapsedDocked.lhWidth, 10, 'Bug #6 collapsed+docked: left handle keeps full 10px hit width')
    assert.equal(widthSnap.collapsedDocked.rhWidth, 10, 'Bug #6 collapsed+docked: right handle keeps full 10px hit width')

    // 5. P2 narrow-window regression: 800px / 900px / 1040px across expanded, collapsed, and docked session panel
    const narrowCases = [
      { label: '800px expanded', viewport: 800, collapsed: false, userWidth: null, endReserve: 0 },
      { label: '800px expanded pref=1104', viewport: 800, collapsed: false, userWidth: '1104px', endReserve: 0 },
      { label: '800px collapsed', viewport: 800, collapsed: true, userWidth: null, endReserve: 0 },
      { label: '900px expanded', viewport: 900, collapsed: false, userWidth: null, endReserve: 0 },
      { label: '900px collapsed', viewport: 900, collapsed: true, userWidth: null, endReserve: 0 },
      { label: '900px collapsed docked', viewport: 900, collapsed: true, userWidth: null, endReserve: 296 },
      { label: '1040px expanded', viewport: 1040, collapsed: false, userWidth: '1104px', endReserve: 0 },
      { label: '1048px expanded userW=872', viewport: 1048, collapsed: false, userWidth: '872px', endReserve: 0 },
      { label: '1040px collapsed', viewport: 1040, collapsed: true, userWidth: null, endReserve: 0 },
      { label: '1040px collapsed docked=240', viewport: 1040, collapsed: true, userWidth: '680px', endReserve: 240 },
      { label: '1040px collapsed docked=296', viewport: 1040, collapsed: true, userWidth: '680px', endReserve: 296 },
    ]
    for (const nc of narrowCases) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: nc.viewport, height: 760, deviceScaleFactor: 1, mobile: false })
      const m = await evaluate(`(async () => {
        const w = ${nc.viewport};
        document.documentElement.style.width = w + 'px';
        document.body.style.width = w + 'px';
        document.getElementById('root').style.width = w + 'px';
        document.querySelector('[data-slot="root"]').style.width = w + 'px';
        const frame = document.getElementById('frame');
        frame.style.width = w + 'px';
        frame.toggleAttribute('data-sidebar-collapsed', ${nc.collapsed});
        frame.style.gridTemplateColumns = ${nc.collapsed ? "'56px minmax(0, 1fr)'" : "'280px minmax(0, 1fr)'"};
        const content = document.getElementById('conv-content');
        content.style.setProperty('--dsh-conversation-column-width', w + 'px');
        content.style.setProperty('--dsh-conversation-viewport-width', w + 'px');
        if (${JSON.stringify(nc.userWidth)}) content.style.setProperty('--dsh-chat-user-width', ${JSON.stringify(nc.userWidth)});
        else content.style.removeProperty('--dsh-chat-user-width');
        content.style.setProperty('--dsh-chat-end-reserve', ${JSON.stringify(nc.endReserve + 'px')});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        for (const a of document.getAnimations()) { if ('transitionProperty' in a) a.finish(); }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const tr = document.getElementById('transcript').getBoundingClientRect();
        const lh = document.getElementById('width-left').getBoundingClientRect();
        const rh = document.getElementById('width-right').getBoundingClientRect();
        const inset = parseFloat(getComputedStyle(document.getElementById('scroll')).paddingLeft);
        const resolved = parseFloat(getComputedStyle(content).getPropertyValue('--dsh-chat-content-width-resolved'));
        return {
          w, inset, resolved: +resolved.toFixed(1),
          trLeft: +tr.left.toFixed(1), trRight: +tr.right.toFixed(1), trWidth: +tr.width.toFixed(1),
          lhLeft: +lh.left.toFixed(1), lhRight: +lh.right.toFixed(1), lhWidth: +lh.width.toFixed(1),
          rhLeft: +rh.left.toFixed(1), rhRight: +rh.right.toFixed(1), rhWidth: +rh.width.toFixed(1),
        };
      })()`)
      assert.ok(Math.abs(m.trWidth - m.resolved) <= 0.5, `P2 (${nc.label}): rendered column width (${m.trWidth}) matches --dsh-chat-content-width-resolved (${m.resolved})`)
      assert.ok(m.lhWidth >= 0 && m.rhWidth >= 0, `P2 (${nc.label}): handle widths are non-negative (left=${m.lhWidth}, right=${m.rhWidth})`)
      assert.ok(m.lhLeft >= m.inset - 0.5 && m.lhRight <= m.trLeft + 0.5, `P2 (${nc.label}): left handle [${m.lhLeft}, ${m.lhRight}] stays within [inset=${m.inset}, textLeft=${m.trLeft}]`)
      assert.ok(m.rhLeft >= m.trRight - 0.5 && m.rhRight <= m.w + 0.5, `P2 (${nc.label}): right handle [${m.rhLeft}, ${m.rhRight}] stays within [textRight=${m.trRight}, W=${m.w}]`)
      if (m.lhWidth > 0) {
        assert.ok(Math.abs((m.trLeft - m.lhRight) - 24) <= 0.5, `P2 (${nc.label}): visible left handle sits 24px outside text (got ${(m.trLeft - m.lhRight).toFixed(1)})`)
      }
      if (m.rhWidth > 0) {
        assert.ok(Math.abs((m.rhLeft - m.trRight) - 24) <= 0.5, `P2 (${nc.label}): visible right handle sits 24px outside text (got ${(m.rhLeft - m.trRight).toFixed(1)})`)
      }
      if (nc.label === '1048px expanded userW=872') {
        assert.equal(m.inset, 252, `P2 (${nc.label}): inset=252px`)
        assert.equal(m.trWidth, 640, `P2 (${nc.label}): userW=872 clamps cleanly to cw=640px`)
        assert.equal(m.trLeft, 330, `P2 (${nc.label}): colL=330px`)
        assert.equal(m.trRight, 970, `P2 (${nc.label}): colR=970px`)
        assert.equal(m.lhLeft, 296, `P2 (${nc.label}): left handle left=296px`)
        assert.equal(m.lhRight, 306, `P2 (${nc.label}): left handle right=306px (24px outside colL=330)`)
        assert.equal(m.rhLeft, 994, `P2 (${nc.label}): right handle left=994px (24px outside colR=970, not 868px!)`)
        assert.equal(m.rhRight, 1004, `P2 (${nc.label}): right handle right=1004px`)
        assert.equal(m.lhWidth, 10, `P2 (${nc.label}): left handle width=10px`)
        assert.equal(m.rhWidth, 10, `P2 (${nc.label}): right handle width=10px`)
      }
    }

    // 6. P3-1: Replacing root AppFrame node rebinds frameObserver cleanly without stale listener leak
    const rebindSnap = await evaluate(`(async () => {
      const slotRoot = document.querySelector('[data-slot="root"]');
      const fresh = document.createElement('div');
      fresh.className = 'AppFrame_frame';
      fresh.style.gridTemplateColumns = '360px minmax(0, 1fr)';
      slotRoot.replaceChildren(fresh);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterMount = fresh.style.getPropertyValue('--kode-float-sidebar-expanded-width');
      fresh.style.gridTemplateColumns = '380px minmax(0, 1fr)';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterResize = fresh.style.getPropertyValue('--kode-float-sidebar-expanded-width');
      window.__disposeSidebarSync();
      fresh.style.gridTemplateColumns = '410px minmax(0, 1fr)';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterDispose = fresh.style.getPropertyValue('--kode-float-sidebar-expanded-width');
      return { afterMount, afterResize, afterDispose };
    })()`)
    assert.equal(rebindSnap.afterMount, '316px', 'P3-1: newly mounted replacement AppFrame syncs immediately (360-44=316px)')
    assert.equal(rebindSnap.afterResize, '336px', 'P3-1: rebound frameObserver tracks subsequent resize (380-44=336px)')
    assert.equal(rebindSnap.afterDispose, '336px', 'P3-1: dispose disconnects both rootObserver and frameObserver cleanly')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: 1-1B / 1-2 / 1-3 sidebar chrome geometry and Bug #1 Electron DOM-order app-region hit test', { skip: skipChrome, timeout: 90000 }, async () => {
  const macosStart = stylesSource.indexOf('html[data-kode-platform=macos] :is([data-window-drag-exclude]')
  const macosEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"][data-sidebar-drawer] {', macosStart)
  assert.ok(macosStart >= 0 && macosEnd > macosStart, 'extracts real floating sidebar & drag rules from styles.js')
  const macosCss = stylesSource.slice(macosStart, macosEnd)
  const topbarCss = extractPartnerTopbarCss()

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-11b-12-13-bug1-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1280px; height: 720px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-alias-border-l3: rgba(15, 23, 42, .10);
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(14, 16, 22);
        --dsw-alias-bg-layer-1: rgb(24, 27, 36);
        --dsw-alias-label-primary: rgb(244, 246, 252);
        --dsw-alias-label-secondary: rgb(168, 175, 189);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-alias-border-l3: rgba(255, 255, 255, .12);
      }
      /* Real embed.js macOS drag rule */
      html[data-kode-platform=macos] [data-window-drag] { -webkit-app-region: drag; }
      html[data-kode-platform=macos] [data-window-drag] :is(button, a, input, textarea, select, [role=button], [role=tab]) { -webkit-app-region: no-drag; }
      ${macosCss}
      ${topbarCss}
    </style><style id="upstream-late">
      #root, [data-slot="root"] { width: 1280px; height: 720px; position: relative; }
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 280px minmax(0, 1fr); width: 1280px; height: 720px; overflow: hidden; }
      .AppFrame_centerCol { position: relative; display: flex; flex-direction: column; min-width: 0; height: 100%; }
      .AppFrame_dragHandle { position: absolute; top: 0; bottom: 0; left: 280px; cursor: col-resize; }
      .SidebarRoot_root { display: flex; flex-direction: column; height: 100%; }
      .SidebarRoot_logoRow { display: flex; align-items: center; }
      .SidebarRoot_brand { flex: 1; min-width: 0; display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: inherit; }
      .SidebarRoot_brandIdentity { display: inline-flex; align-items: center; gap: 4px; height: 32px; }
      .kode-sidebar-brand-mark { display: inline-flex; align-items: center; width: 84px; height: 30px; }
      .kode-brand-name { display: inline-flex; align-items: center; height: 30px; font-size: 11px; font-weight: 600; }
      .ConvRoot_root { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; width: 100%; }
      .ConvRoot_body { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; width: 100%; }
      .ConvRoot_scrollBody { flex: 1; min-height: 0; overflow-y: auto; }
    </style></head><body data-ds-dark-theme="true">
      <div id="root"><div data-slot="root">
        <div id="frame" class="AppFrame_frame">
          <div id="sidebar-col" class="AppFrame_sidebarCol">
            <div data-slot="sidebar" style="display:contents">
              <div id="sb-root" class="SidebarRoot_root">
                <div id="logo-row" class="SidebarRoot_logoRow" data-window-drag="">
                  <button id="brand" type="button" class="SidebarRoot_brand SidebarRoot_wide">
                    <span class="SidebarRoot_brandIdentity">
                      <span class="kode-sidebar-brand-mark">K Kode</span>
                      <span class="kode-brand-name">HARNESS</span>
                    </span>
                  </button>
                  <button id="plus-btn" type="button" class="SidebarRoot_iconButton" aria-label="新建会话">+</button>
                  <button id="toggle" type="button" data-sidebar-toggle="" class="SidebarRoot_iconButton SidebarRoot_toggle" aria-label="收起侧栏">
                    <span class="SidebarRoot_railMark">M</span>
                    <svg class="SidebarRoot_panelIcon" width="16" height="16" viewBox="0 0 16 16"></svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div id="sidebar-handle" class="AppFrame_dragHandle" data-side="sidebar"></div>
          <div id="center-col" class="AppFrame_centerCol">
            <div id="conv-root" class="ConvRoot_root" data-phase="active">
              <div data-slot="conversation.header" style="display:contents">
                <header id="header" data-window-drag="">
                  <div data-conversation-header-leading=""></div>
                  <div id="partner-topbar" class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
                    <div id="left-island" class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                      <span class="kode-pg-name">小奏 · Kode</span>
                      <div class="kode-pg-seg"><button type="button" class="kode-pg-seg-btn is-active">对话</button><button type="button" class="kode-pg-seg-btn">设置</button></div>
                    </div>
                    <div id="drag-spacer" class="kode-pg-drag-spacer" data-window-drag=""></div>
                    <div class="kode-pg-right-wrap"><div class="kode-pg-island kode-pg-tools" data-window-drag-exclude=""><button type="button" class="kode-pg-glass-btn">⋯</button></div></div>
                  </div>
                </header>
              </div>
              <div id="conv-content" class="ConvRoot_body" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora">
                <div class="ConvRoot_scrollBody" data-conversation-scroll=""></div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <script>
        // Exact Electron native hit-test simulation: walk all elements in DOM order, ignoring z-index and pointer-events.
        window.regionAt = (x, y) => {
          let region = 'none';
          for (const el of document.querySelectorAll('body, body *')) {
            const val = getComputedStyle(el).getPropertyValue('-webkit-app-region');
            if (val !== 'drag' && val !== 'no-drag') continue;
            for (const r of el.getClientRects()) {
              if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) region = val;
            }
          }
          return region;
        };
        window.measureMode = async ({ platform = 'macos', embed = true, fullscreenAttr = null, collapsed = false, headerKind = 'partner' }) => {
          const docEl = document.documentElement;
          if (platform) docEl.setAttribute('data-kode-platform', platform); else docEl.removeAttribute('data-kode-platform');
          if (embed) docEl.setAttribute('data-kode-embed', '1'); else docEl.removeAttribute('data-kode-embed');
          for (const attr of ['data-fullscreen', 'data-kode-fullscreen', 'data-kode-traffic-lights']) docEl.removeAttribute(attr);
          if (fullscreenAttr === 'traffic-lights-false') docEl.setAttribute('data-kode-traffic-lights', 'false');
          else if (fullscreenAttr) docEl.setAttribute(fullscreenAttr, '');

          const frame = document.getElementById('frame');
          const sbRoot = document.getElementById('sb-root');
          const convRoot = document.getElementById('conv-root');
          const convContent = document.getElementById('conv-content');
          const partnerBar = document.getElementById('partner-topbar');
          frame.toggleAttribute('data-sidebar-collapsed', collapsed);
          sbRoot.classList.toggle('SidebarRoot_collapsed', collapsed);
          document.getElementById('brand').style.display = collapsed ? 'none' : '';
          document.getElementById('plus-btn').style.display = collapsed ? 'none' : '';
          convRoot.setAttribute('data-phase', headerKind === 'hero' ? 'hero' : 'active');
          convContent.setAttribute('data-content-phase', headerKind === 'hero' ? 'hero' : 'active');
          partnerBar.style.display = headerKind === 'partner' ? '' : 'none';
          convRoot.dataset.kodeTopbar = headerKind === 'partner' ? 'partner' : ''
          if (headerKind === 'partner') partnerBar.setAttribute('data-kode-partner-topbar', '');
          else partnerBar.removeAttribute('data-kode-partner-topbar');

          document.body.offsetHeight;
          for (const a of document.getAnimations()) a.finish();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const rect = el => {
            const b = el.getBoundingClientRect();
            return { left: +b.left.toFixed(1), top: +b.top.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1), width: +b.width.toFixed(1), height: +b.height.toFixed(1) };
          };
          const sb = rect(document.getElementById('sidebar-col'));
          const hd = rect(document.getElementById('sidebar-handle'));
          const hdr = rect(document.getElementById('header'));
          const leftIsland = rect(document.getElementById('left-island'));
          const spacer = rect(document.getElementById('drag-spacer'));
          const tog = rect(document.getElementById('toggle'));
          const plus = rect(document.getElementById('plus-btn'));
          const logoRow = rect(document.getElementById('logo-row'));
          const brandEl = document.getElementById('brand');
          const brand = rect(brandEl);
          const brandDisplay = getComputedStyle(brandEl).display;
          const centerOf = r => [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
          const [tx, ty] = centerOf(tog);
          const [px, py] = centerOf(plus);
          const [sx, sy] = centerOf(spacer);
          return {
            sb, hd, hdr, leftIsland, tog, plus, logoRow, brand, brandDisplay,
            toggleRegion: window.regionAt(tx, ty),
            plusRegion: plus.width > 0 ? window.regionAt(px, py) : null,
            logoDragBandRegion: window.regionAt(sb.left + 90, ty),
            spacerRegion: spacer.width > 0 ? window.regionAt(sx, sy) : null,
          };
        };
      </script>
    </body></html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 2, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    // 1. 1-1B: macOS windowed with traffic lights (x=20..80, y=20..34) + expanded (partner, hero, ordinary headers)
    const trafficLights = { left: 20, top: 20, right: 80, bottom: 34 }
    const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    for (const headerKind of ['partner', 'hero', 'ordinary']) {
      const s = await evaluate(`window.measureMode({ platform: 'macos', embed: true, collapsed: false, headerKind: ${JSON.stringify(headerKind)} })`)
      assert.equal(s.sb.top, 8, `1-1B (${headerKind}): sidebar starts at top:8px enclosing traffic lights symmetrically (12px left/top)`)
      assert.equal(s.sb.left, 8, `1-1B (${headerKind}): sidebar left is 8px`)
      assert.equal(s.sb.width, 236, `1-1B (${headerKind}): sidebar default width is 236px`)
      assert.equal(s.hd.top, 8, `1-1B (${headerKind}): resize handle top syncs to 8px`)
      assert.notEqual(s.brandDisplay, 'none', `1-1B (${headerKind}): .brand / Kode logo remains visible in lower row`)
      assert.ok(s.brand.width >= 80 && s.brand.height >= 28, `1-1B (${headerKind}): .brand renders full lockup box (${JSON.stringify(s.brand)})`)
      assert.ok(s.brand.top >= 46 && s.brand.top <= 50, `1-1B (${headerKind}): .brand sits in compact lower row below traffic lights y=34 (${JSON.stringify(s.brand)})`)
      assert.ok(s.brand.top - s.sb.top >= 38 && s.brand.top - s.sb.top <= 42, `1-1B (${headerKind}): upper drag band height is 38-42px (${s.brand.top - s.sb.top}px)`)
      assert.equal(intersects(s.brand, trafficLights), false, `1-1B (${headerKind}): .brand does not overlap traffic lights`)
      assert.equal(intersects(s.tog, trafficLights), false, `1-1B (${headerKind}): ◧ does not overlap traffic lights`)
      assert.equal(intersects(s.plus, trafficLights), false, `1-1B (${headerKind}): + does not overlap traffic lights`)
      assert.ok(Math.abs((s.tog.top + s.tog.bottom) / 2 - 27) <= 1.5, `1-1B (${headerKind}): ◧ vertically centers on traffic lights y≈27px (${JSON.stringify(s.tog)})`)
      assert.ok(s.plus.left >= 86 && s.tog.right <= 244, `1-1B (${headerKind}): + and ◧ clear x=80px green light and stay inside 236px card`)
      assert.equal(s.hdr.left, 256, `Bug #1 1-1B (${headerKind}): centerCol HEADER starts at x=256px (never overlaps sidebar)`)
      assert.equal(s.toggleRegion, 'no-drag', `Bug #1 1-1B (${headerKind}): Electron DOM-order hit test on ◧ wins no-drag`)
      assert.equal(s.plusRegion, 'no-drag', `Bug #1 1-1B (${headerKind}): Electron DOM-order hit test on + wins no-drag`)
      assert.equal(s.logoDragBandRegion, 'drag', `Bug #1 1-1B (${headerKind}): sidebar upper chrome drag band stays draggable`)
      if (headerKind === 'partner') {
        assert.equal(s.leftIsland.left, 256, '1-1B partner: topbar left island aligns at x=256px')
        assert.equal(s.spacerRegion, 'drag', 'Bug #1 1-1B partner: topbar drag spacer stays draggable')
      }
    }

    // 2. 1-2: macOS windowed with traffic lights + collapsed 52px
    for (const headerKind of ['partner', 'hero', 'ordinary']) {
      const s = await evaluate(`window.measureMode({ platform: 'macos', embed: true, collapsed: true, headerKind: ${JSON.stringify(headerKind)} })`)
      assert.equal(s.sb.top, 48, `1-2 (${headerKind}): collapsed 52px glass vertical island starts at top:48px (14pt below y=34 traffic lights)`)
      assert.equal(s.sb.width, 52, `1-2 (${headerKind}): collapsed vertical island width is 52px`)
      assert.ok(s.tog.left >= 8 && s.tog.right <= 60 && s.tog.top >= 48 && s.tog.bottom <= 90, `1-2 (${headerKind}): ◧ lives inside row 1 of the 52px vertical island (no orphan above rail)`)
      assert.equal(s.hdr.left, 92, `Bug #1 1-2 (${headerKind}): centerCol HEADER starts at x=92px (12pt clear of x=80 green light)`)
      assert.equal(s.toggleRegion, 'no-drag', `Bug #1 1-2 (${headerKind}): Electron DOM-order hit test on ◧ wins no-drag`)
      if (headerKind === 'partner') {
        assert.equal(s.leftIsland.left, 92, '1-2 partner: topbar left island starts at x=92px')
      }
    }

    // 3. 1-3: No traffic lights (fullscreen / kode-fullscreen / traffic-lights=false / non-embed / non-macOS)
    for (const [label, opts] of [
      ['data-fullscreen', { platform: 'macos', embed: true, fullscreenAttr: 'data-fullscreen' }],
      ['data-kode-fullscreen', { platform: 'macos', embed: true, fullscreenAttr: 'data-kode-fullscreen' }],
      ['data-kode-traffic-lights=false', { platform: 'macos', embed: true, fullscreenAttr: 'traffic-lights-false' }],
      ['non-embed', { platform: 'macos', embed: false, fullscreenAttr: null }],
      ['non-macOS', { platform: null, embed: false, fullscreenAttr: null }],
    ]) {
      const exp = await evaluate(`window.measureMode(${JSON.stringify({ ...opts, collapsed: false, headerKind: 'partner' })})`)
      assert.equal(exp.sb.top, 8, `1-3 expanded (${label}): sidebar top is 8px`)
      assert.equal(exp.sb.width, 236, `1-3 expanded (${label}): sidebar width is 236px`)
      assert.notEqual(exp.brandDisplay, 'none', `1-3 expanded (${label}): brand shows in logoRow when no traffic lights`)
      assert.ok(exp.brand.width >= 80 && exp.brand.top >= 8 && exp.brand.bottom <= 48, `1-3 expanded (${label}): brand shares single 40px top row with ◧ (${JSON.stringify(exp.brand)})`)
      assert.ok(Math.abs((exp.brand.top + exp.brand.bottom) / 2 - (exp.tog.top + exp.tog.bottom) / 2) <= 2, `1-3 expanded (${label}): brand and ◧ vertically align on single row`)
      assert.equal(exp.hdr.left, 256, `1-3 expanded (${label}): header starts at x=256px`)
      assert.equal(exp.leftIsland.left, 256, `1-3 expanded (${label}): topbar left island aligns at x=256px`)
      if (opts.platform === 'macos') {
        assert.equal(exp.toggleRegion, 'no-drag', `1-3 expanded (${label}): ◧ wins no-drag`)
      }

      const col = await evaluate(`window.measureMode(${JSON.stringify({ ...opts, collapsed: true, headerKind: 'partner' })})`)
      assert.equal(col.sb.top, 8, `1-3 collapsed (${label}): 52px vertical island starts at top:8px (full height)`)
      assert.equal(col.sb.width, 52, `1-3 collapsed (${label}): collapsed width is 52px`)
      assert.ok(col.tog.left >= 8 && col.tog.right <= 60 && col.tog.top >= 8 && col.tog.top <= 24, `1-3 collapsed (${label}): ◧ sits centered in row 1 at top of 52px island`)
      assert.equal(col.hdr.left, 72, `1-3 collapsed (${label}): header starts at x=72px (8+52+12)`)
      assert.equal(col.leftIsland.left, 72, `1-3 collapsed (${label}): topbar left island starts at x=72px`)
      if (opts.platform === 'macos') {
        assert.equal(col.toggleRegion, 'no-drag', `1-3 collapsed (${label}): ◧ wins no-drag`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('Feat-DC045F529: 999px capsule topbar + 16px tray, Cindy .viewArea 32px bottom mask, sidebar 6.5x15px arrow clearance, and Top 5 perf guards', { skip: skipChrome, timeout: 60000 }, async () => {
  // 1. Static source verification for Top 5 switching zero-jank optimizations
  const sessionAppearanceSource = readFileSync(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
  const sessionPanelSource = readFileSync(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')
  const botProfileSource = readFileSync(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
  const agentClientEntrySource = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  assert.match(topbarSource, /setTier\(prev => \(prev === nextTier \? prev : nextTier\)\)/, 'partner-topbar ResizeObserver only calls setState on widthTier transitions')
  assert.match(topbarSource, /handleSelectView = useCallback[\s\S]*?React\.startTransition/, 'partner-topbar handleSelectView wraps selectView in React.startTransition')
  assert.match(sessionAppearanceSource, /function setBodySceneMotionActive\([\s\S]*?body\.setAttribute\('data-kode-scene-motion', ''\)[\s\S]*?requestAnimationFrame/, 'session-appearance maintains body[data-kode-scene-motion] with deferred cleanup')
  assert.match(sessionPanelSource, /const PanelAgentRowMemo = typeof React !== 'undefined' && typeof React\?\.memo === 'function'\s*\? React\.memo\(PanelAgentRow, panelAgentRowPropsEqual\)\s*: PanelAgentRow/, 'SessionPanel wraps PanelAgentRow in React.memo with custom comparator while preserving function PanelAgentRow')
  assert.match(sessionPanelSource, /const runPanelTransition = fn =>[\s\S]*?startTransition/, 'SessionPanel wraps async fetch responses in React.startTransition')
  assert.match(botProfileSource, /const inferred = memo\(\(\) =>/, 'BotSettingsPage memoizes inferred workspaces')
  assert.match(botProfileSource, /const dirty = memo\(\(\) =>/, 'BotSettingsPage memoizes dirty check')
  assert.match(botProfileSource, /const agents = memo\(\(\) =>/, 'BotSettingsPage memoizes agents list')
  assert.match(agentClientEntrySource, /const scheduleSync = \(\) => \{[\s\S]*?requestAnimationFrame\([\s\S]*?new MutationObserver\(scheduleSync\)/, 'installFloatingSidebarWidthSync batches updates via requestAnimationFrame')

  // 2. Headless Chrome pixel + geometry verification for 999px pills, 16px tray, Cindy .viewArea bottom mask, and 6.5x15px sidebar arrow
  const css = extractPartnerTopbarCss()
  const macosCss = extractMacosHeaderCss()
  const sidebarBotIdx = stylesSource.indexOf('.kode-bots-list{')
  const sidebarBotEnd = stylesSource.indexOf('.kode-bots-page{', sidebarBotIdx)
  const sidebarBotBase = stylesSource.slice(sidebarBotIdx, sidebarBotEnd)
  const sidebarSecIdx = stylesSource.indexOf('.kode-bots-list.is-sections{')
  const sidebarSecEnd = stylesSource.indexOf('.kode-bots-list.is-rail', sidebarSecIdx)
  const sidebarSecCss = stylesSource.slice(sidebarSecIdx, sidebarSecEnd)

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pills-mask-arrow-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate error')
      return res.result?.value
    }
    const capturePngBuf = async () => {
      const shot = await cdp('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(shot.data, 'base64')
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 760, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      :root {
        --dsw-alias-bg-base: #111520;
        --dsw-alias-bg-layer-1: #1a2030;
        --dsw-alias-bg-module-platform: #1f2636;
        --dsw-alias-border-l2: rgba(255,255,255,.14);
        --dsw-alias-border-l3: rgba(255,255,255,.08);
        --dsw-alias-label-primary: #eef2fa;
        --dsw-alias-label-secondary: #a8b3cf;
        --dsw-alias-label-tertiary: #7b86a3;
        --dsh-sidebar-inline-padding: 8px;
      }
      html, body, #root, [data-slot="root"] { margin: 0; padding: 0; width: 1200px; height: 760px; overflow: hidden; background: #111520; font-family: -apple-system, sans-serif; }
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 236px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); width: 100%; height: 100%; }
      .AppFrame_centerCol { position: relative; min-width: 0; min-height: 0; height: 100%; overflow: hidden; }
      .SidebarRoot_root { box-sizing: border-box; height: 100%; display: flex; flex-direction: column; }
      .SidebarRoot_scrollArea {
        flex: 1; min-height: 0; display: grid;
        grid-template-columns: 4px minmax(0, 1fr) calc(var(--dsh-sidebar-inline-padding) - 2px);
        margin-left: -4px; margin-right: calc(2px - var(--dsh-sidebar-inline-padding));
        overflow-x: hidden; overflow-y: auto;
      }
      .SidebarRoot_inner { grid-column: 2; min-width: 0; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; }
      [data-conversation-content] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; background: #10203a; }
      .kode-scene-video { position: absolute; inset: 0; z-index: 0; background: #10203a; }
      [data-conversation-scroll] {
        position: relative; z-index: 1; display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto;
        --dsh-conversation-viewport-height: 760px;
        --dsh-composer-height: 140px;
      }
      .wSkVaW_viewArea { flex: 1 0 auto; min-height: auto; padding: 0 40px; }
      .msg-slab { height: 180px; margin: 0 auto 20px; width: 420px; background: #ffffff; color: #000; border-radius: 8px; }
      .last-msg-slab { height: 120px; margin: 0 auto 12px; width: 420px; background: #00ff66; color: #000; border-radius: 8px; }
      [data-composer-seat] { position: sticky; bottom: 0; margin-top: auto; z-index: 9; flex: none; height: var(--dsh-composer-height, 140px); box-sizing: border-box; padding: 12px 40px 14px; display: flex; align-items: stretch; }
      [data-composer-card] { flex: 1; max-width: 560px; margin: 0 auto; border-radius: 22px; background: #222; }
      ${macosCss}
      ${sidebarBotBase}
      ${sidebarSecCss}
      ${css}
    </style></head><body data-ds-dark-theme="" data-kode-scene-motion="" class="kode-motion-paused">
      <div id="root"><div data-slot="root">
        <div class="AppFrame_frame">
          <div class="AppFrame_sidebarCol" id="sb-col">
            <div data-slot="sidebar" style="height:100%">
              <div class="SidebarRoot_root">
                <div class="SidebarRoot_scrollArea" id="sb-scroll">
                  <div class="SidebarRoot_inner">
                    <div class="kode-bots-list is-sections" id="bots-list">
                      <div class="kode-bot-line" id="pa-line" data-selected="true" data-bot-state="idle">
                        <button type="button" class="kode-bot-row kode-bot-item is-selected" id="pa-row">
                          <span class="kode-bot-meta"><span class="kode-bot-name">绫波丽</span><span class="kode-bot-sub">PA · 个人替身</span></span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="AppFrame_centerCol">
            <div data-phase="active" data-kode-topbar="partner">
              <header data-window-drag>
                <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
                  <div class="kode-pg-island kode-pg-left" id="pg-left">
                    <nav class="kode-pg-identity">
                      <button type="button" class="kode-pg-crumb" id="pg-crumb">母会话</button>
                      <button type="button" class="kode-parent-crumb" id="pg-parent">← 母会话</button>
                    </nav>
                    <span class="kode-pg-status" id="pg-status" data-tone="awaiting">待确认</span>
                    <div class="kode-pg-seg" id="pg-seg">
                      <button type="button" class="kode-pg-seg-btn is-active" id="pg-seg-btn">对话</button>
                      <button type="button" class="kode-pg-seg-btn">设置</button>
                    </div>
                  </div>
                  <div class="kode-pg-drag-spacer"></div>
                  <div class="kode-pg-right-wrap">
                    <div class="kode-pg-island kode-pg-tools" id="pg-tools">
                      <div class="kode-pg-tools-tray" id="pg-tray" data-tray-mode="all" data-tray-open="true">
                        <span class="kode-pg-slot"><button type="button" id="pg-slot-btn">P</button></span>
                      </div>
                      <button type="button" class="kode-pg-glass-btn" id="pg-glass-btn">⋯</button>
                    </div>
                  </div>
                </div>
              </header>
              <div data-conversation-content="" data-content-phase="active" data-kode-scene="" data-kode-scene-motion="">
                <div class="kode-scene-video" data-scene-mode="motion"></div>
                <div data-conversation-scroll="" id="scroller">
                  <div class="wSkVaW_viewArea" id="view-area">
                    <div class="EvIC1a_frame">
                      <div class="EvIC1a_root" id="chat-root">
                        <div class="msg-slab"></div><div class="msg-slab"></div><div class="msg-slab"></div>
                        <div class="msg-slab"></div><div class="msg-slab"></div><div class="msg-slab"></div>
                        <div class="last-msg-slab" id="last-msg"></div>
                      </div>
                    </div>
                  </div>
                  <div data-composer-seat="" id="seat">
                    <div data-composer-card="" id="card"></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
    </body></html>`

    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))

    // A. Verify 999px pill radii on all topbar elements + 16px on expanded tray
    const radii = await evaluate(`(() => {
      const r = (id, pseudo) => getComputedStyle(document.getElementById(id), pseudo).borderRadius;
      return {
        leftIsland: r('pg-left'),
        toolsBefore: r('pg-tools', '::before'),
        seg: r('pg-seg'),
        segBtn: r('pg-seg-btn'),
        glassBtn: r('pg-glass-btn'),
        slotBtn: r('pg-slot-btn'),
        crumb: r('pg-crumb'),
        parentCrumb: r('pg-parent'),
        status: r('pg-status'),
        trayOpen: r('pg-tray'),
        seatMask: getComputedStyle(document.getElementById('seat')).maskImage,
        seatBeforeBg: getComputedStyle(document.getElementById('seat'), '::before').backgroundImage,
        cardMask: getComputedStyle(document.getElementById('card')).maskImage,
        viewAreaMask: getComputedStyle(document.getElementById('view-area')).maskImage,
        chatRootMask: getComputedStyle(document.getElementById('chat-root')).maskImage,
        chatRootAnim: getComputedStyle(document.getElementById('chat-root')).animationName,
      };
    })()`)
    for (const k of ['leftIsland', 'toolsBefore', 'seg', 'segBtn', 'glassBtn', 'slotBtn', 'crumb', 'parentCrumb', 'status']) {
      assert.equal(radii[k], '999px', `topbar ${k} must be full 999px capsule pill`)
    }
    assert.equal(radii.trayOpen, '16px', 'expanded multi-row tools tray stays 16px card radius')
    assert.equal(radii.seatMask, 'none', '[data-composer-seat] is never masked')
    assert.equal(radii.cardMask, 'none', '[data-composer-card] is never masked')
    assert.equal(radii.seatBeforeBg, 'none', '[data-composer-seat]::before never paints a dark gradient band over video wallpaper')
    assert.equal(radii.viewAreaMask, 'none', '.viewArea wrapper itself stays unmasked so sibling [data-chat-aside] is never clipped')
    assert.match(radii.chatRootMask, /linear-gradient\(/, 'chat flow root applies pure text mask-image fade under [data-kode-scene-motion]')
    assert.equal(radii.chatRootAnim, 'kode-viewarea-bottom-mask-scroll', 'chat flow root synchronizes bottom text mask with scroll(nearest y)')

    // B. Verify full 6.5x15px slender ▶ arrow inside real upstream .scrollArea (0 clipping at rest AND peak +1.75px)
    const arrowGeom = await evaluate(`(() => {
      const sb = document.getElementById('sb-col').getBoundingClientRect();
      const scroll = document.getElementById('sb-scroll').getBoundingClientRect();
      const line = document.getElementById('pa-line').getBoundingClientRect();
      const row = document.getElementById('pa-row').getBoundingClientRect();
      const after = getComputedStyle(document.getElementById('pa-line'), '::after');
      const arrowWidth = parseFloat(after.width);
      const arrowHeight = parseFloat(after.height);
      const arrowLeft = line.right + 2;
      const arrowRight = arrowLeft + arrowWidth;
      return {
        cardWidth: +row.width.toFixed(1),
        leftOuterGap: +(row.left - sb.left).toFixed(1),
        rightOuterGap: +(sb.right - row.right).toFixed(1),
        arrowWidth,
        arrowHeight,
        restScrollClearance: +(scroll.right - arrowRight).toFixed(2),
        peakScrollClearance: +(scroll.right - (arrowRight + 1.75)).toFixed(2),
        restSidebarClearance: +(sb.right - arrowRight).toFixed(2),
      };
    })()`)
    assert.equal(arrowGeom.arrowWidth, 6.5, 'preserves full 6.5px slender ▶ arrow width')
    assert.equal(arrowGeom.arrowHeight, 15, 'preserves full 15px slender ▶ arrow height')
    assert.ok(arrowGeom.cardWidth >= 213, `sidebar partner card widens to >=213px (got ${arrowGeom.cardWidth})`)
    assert.ok(arrowGeom.restScrollClearance >= 2, `▶ arrow has >=2px clearance inside upstream .scrollArea at rest (got ${arrowGeom.restScrollClearance}px)`)
    assert.ok(arrowGeom.peakScrollClearance >= 0.5, `▶ arrow has positive clearance inside upstream .scrollArea even at +1.75px animation peak (got ${arrowGeom.peakScrollClearance}px)`)

    // C. Verify Cindy .viewArea bottom fade mask pixel behavior:
    // Make composer card invisible temporarily to sample raw masked pixels directly behind composer seat!
    const flushFrame = () => evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
    await evaluate(`document.getElementById('card').style.visibility = 'hidden'`)
    // C1. Mid-scroll (scrollTop=300, --dsh-composer-height=140px): pixel inside composer zone (y=700, 60px from bottom) must be pure video backdrop, NOT white #ffffff message slab!
    await evaluate(`document.getElementById('scroller').scrollTop = 300`)
    await flushFrame()
    const midPng = await capturePngBuf()
    const midBehindComposer = decodePngPixel(midPng, 720, 700)
    const midAboveComposer = decodePngPixel(midPng, 720, 480)
    assert.ok(midBehindComposer.r < 35 && midBehindComposer.g < 50, `mid-scroll behind composer fades out completely to backdrop (got ${JSON.stringify(midBehindComposer)})`)
    assert.ok(midAboveComposer.r > 230 && midAboveComposer.g > 230 && midAboveComposer.b > 230, `mid-scroll above composer keeps message 100% opaque (got ${JSON.stringify(midAboveComposer)})`)

    // C2. Multiline composer height growth (--dsh-composer-height: 220px): pixel at y=600 (160px from bottom) now fades out!
    await evaluate(`document.getElementById('scroller').style.setProperty('--dsh-composer-height', '220px')`)
    await flushFrame()
    const tallPng = await capturePngBuf()
    const tallBehindComposer = decodePngPixel(tallPng, 720, 600)
    assert.ok(tallBehindComposer.r < 35 && tallBehindComposer.g < 50, `multiline composer growth (220px) dynamically raises .viewArea fade mask (got ${JSON.stringify(tallBehindComposer)})`)

    // C3. Bottom of scroll (scrollTop=max, --dsh-composer-height=140px): last green message right above composer stays 100% visible (zero clipping!)
    await evaluate(`(() => {
      const s = document.getElementById('scroller');
      s.style.setProperty('--dsh-composer-height', '140px');
      s.scrollTop = s.scrollHeight;
    })()`)
    await flushFrame()
    const botPng = await capturePngBuf()
    const lastRect = await evaluate(`document.getElementById('last-msg').getBoundingClientRect().toJSON()`)
    const lastMsgBottomPx = decodePngPixel(botPng, Math.round((lastRect.left + lastRect.right) / 2), Math.round(lastRect.bottom - 10))
    assert.ok(lastMsgBottomPx.g > 220 && lastMsgBottomPx.r < 40, `bottom of scroll keeps final message right above composer 100% unclipped (got ${JSON.stringify(lastMsgBottomPx)})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('P2 static scene regression: sibling ::before bottom 32px veil preserves live backdrop-filter on .kode-goal-panel & .kode-internal-message with zero last-message clipping', { skip: skipChrome, timeout: 60000 }, async () => {
  const css = extractPartnerTopbarCss()
  const sceneStart = stylesSource.indexOf('[data-conversation-content][data-kode-scene]{')
  const sceneEnd = stylesSource.indexOf('.kode-bots-list{', sceneStart)
  const sceneCss = (sceneStart >= 0 && sceneEnd > sceneStart ? stylesSource.slice(sceneStart, sceneEnd) : '').replace(/\$\{[^}]+\}/g, '16')
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-p2-static-veil-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 0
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
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result?.value
    }
    const capturePngBuf = async () => {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(data, 'base64')
    }
    const scanlineRedVariance = (pngBuf, x0, x1, y) => {
      const reds = []
      for (let x = x0; x <= x1; x++) reds.push(decodePngPixel(pngBuf, x, y).r)
      const mean = reds.reduce((sum, v) => sum + v, 0) / reds.length
      return +(reds.reduce((sum, v) => sum + (v - mean) ** 2, 0) / reds.length).toFixed(2)
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 720, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; padding: 0; width: 1000px; height: 720px; overflow: hidden; }
      :root {
        --dsw-alias-bg-base: rgb(20, 22, 28);
        --dsw-alias-bg-layer-1: rgb(32, 36, 46);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-label-secondary: rgb(163, 169, 181);
        --dsw-alias-border-l1: rgba(255, 255, 255, .14);
        --dsw-menu-backdrop-filter: blur(24px) saturate(150%);
        --dsw-radius-xl: 14px;
        --dsh-conversation-viewport-height: 720px;
        --dsh-composer-height: 152px;
      }
      [data-phase] { position: relative; display: flex; flex-direction: column; width: 1000px; height: 720px; }
      [data-conversation-content] {
        position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0;
      }
      [data-conversation-scroll] { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; }
      .wSkVaW_viewArea { flex: 1 0 auto; min-height: auto; padding: 0 60px; display: flex; flex-direction: column; gap: 16px; }
      .kode-internal-message { height: 76px; border-radius: 14px; padding: 12px 16px; box-sizing: border-box; }
      .kode-goal-panel { height: 40px; border-radius: 12px 12px 0 0; padding: 8px 14px; box-sizing: border-box; }
      .msg-slab { height: 180px; background: #ffffff; color: #111; flex: none; }
      .last-msg-slab { height: 110px; background: #00ff44; color: #052e16; flex: none; margin-bottom: 0; }
      [data-composer-seat] { position: sticky; bottom: 0; margin-top: auto; z-index: 9; flex: none; height: var(--dsh-composer-height, 152px); box-sizing: border-box; padding: 10px 60px 14px; display: flex; flex-direction: column; justify-content: flex-end; }
      [data-composer-card] { height: 84px; border-radius: 20px; }
      ${sceneCss}
      ${css}
    </style></head><body data-ds-dark-theme="">
      <div data-phase="active" data-kode-topbar="partner">
        <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="" style="background:repeating-linear-gradient(90deg,#ff0066 0px,#ff0066 6px,#00ffff 6px,#00ffff 12px)">
          <div id="scroller" data-conversation-scroll="">
            <div id="view-area" class="wSkVaW_viewArea">
              <div style="height:24px;flex:none"></div>
              <details id="internal-msg" class="kode-internal-message" open><summary>Internal context</summary></details>
              <div class="msg-slab">SLAB 1</div>
              <div class="msg-slab">SLAB 2</div>
              <div class="msg-slab">SLAB 3</div>
              <div id="last-msg" class="last-msg-slab">LAST MESSAGE</div>
            </div>
            <div id="seat" data-composer-seat="">
              <div id="goal-panel" class="kode-goal-panel"><span>Goal objective</span></div>
              <div id="composer-card" data-composer-card=""></div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`

    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const inspect = await evaluate(`(() => {
      const hasAncestorMask = el => {
        for (let cur = el.parentElement; cur && cur !== document.documentElement; cur = cur.parentElement) {
          const m = getComputedStyle(cur).maskImage || getComputedStyle(cur).webkitMaskImage || 'none';
          if (m !== 'none') return { tag: cur.tagName, id: cur.id, mask: m };
        }
        return null;
      };
      const rect = el => {
        const b = el.getBoundingClientRect();
        return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom) };
      };
      const conv = document.getElementById('conv');
      const scroller = document.getElementById('scroller');
      const viewArea = document.getElementById('view-area');
      const internalMsg = document.getElementById('internal-msg');
      const goalPanel = document.getElementById('goal-panel');
      return {
        viewAreaMask: getComputedStyle(viewArea).maskImage || 'none',
        scrollMask: getComputedStyle(scroller).maskImage || 'none',
        beforeVeilMask: getComputedStyle(conv, '::before').maskImage || 'none',
        internalAncestorMask: hasAncestorMask(internalMsg),
        goalAncestorMask: hasAncestorMask(goalPanel),
        internalBackdrop: getComputedStyle(internalMsg).backdropFilter,
        goalBackdrop: getComputedStyle(goalPanel).backdropFilter,
        internalRect: rect(internalMsg),
        goalRect: rect(goalPanel),
      };
    })()`)

    // 1. Static mode: NO mask-image Backdrop Root on .viewArea or [data-conversation-scroll], sibling ::before bottom veil active
    assert.equal(inspect.viewAreaMask, 'none', 'P2 static scene: .viewArea must NOT have mask-image (never creates a Backdrop Root)')
    assert.equal(inspect.scrollMask, 'none', 'P2 static scene: [data-conversation-scroll] must NOT have mask-image')
    assert.equal(inspect.internalAncestorMask, null, `P2 static scene: .kode-internal-message has zero ancestor mask-image Backdrop Root (got ${JSON.stringify(inspect.internalAncestorMask)})`)
    assert.equal(inspect.goalAncestorMask, null, `P2 static scene: .kode-goal-panel has zero ancestor mask-image Backdrop Root (got ${JSON.stringify(inspect.goalAncestorMask)})`)
    assert.match(inspect.beforeVeilMask, /linear-gradient\(/, 'P2 static scene: sibling [data-conversation-content]::before applies bottom 32px wallpaper veil')
    assert.match(inspect.internalBackdrop, /blur\(/, 'P2 static scene: .kode-internal-message keeps live backdrop-filter: blur(...)')
    assert.match(inspect.goalBackdrop, /blur\(/, 'P2 static scene: .kode-goal-panel keeps live backdrop-filter: blur(...)')

    // 2. Real pixel blur verification at scrollTop=0: both .kode-internal-message (inside .viewArea) and .kode-goal-panel genuinely blur 6px striped wallpaper!
    const topPng = await capturePngBuf()
    const rawStripeVar = scanlineRedVariance(topPng, 10, 50, 120)
    const internalBlurVar = scanlineRedVariance(topPng, inspect.internalRect.left + 200, inspect.internalRect.left + 360, inspect.internalRect.top + 38)
    const goalBlurVar = scanlineRedVariance(topPng, inspect.goalRect.left + 200, inspect.goalRect.left + 360, inspect.goalRect.top + 20)
    assert.ok(rawStripeVar >= 1000, `P2 static scene: raw 6px striped wallpaper variance >= 1000 (got ${rawStripeVar})`)
    assert.ok(internalBlurVar <= 25 && internalBlurVar < rawStripeVar * 0.05, `P2 static scene: .kode-internal-message inside .viewArea genuinely blurs static wallpaper (raw=${rawStripeVar}, blurred=${internalBlurVar})`)
    assert.ok(goalBlurVar <= 25 && goalBlurVar < rawStripeVar * 0.05, `P2 static scene: .kode-goal-panel genuinely blurs static wallpaper above ::before veil (raw=${rawStripeVar}, blurred=${goalBlurVar})`)

    // 3. Mid-scroll behind transparent composer: white .msg-slab scrolled behind composer seat is cleanly veiled back to exact striped wallpaper by ::before!
    await evaluate(`(() => {
      document.getElementById('composer-card').style.visibility = 'hidden';
      document.getElementById('goal-panel').style.visibility = 'hidden';
      document.getElementById('scroller').scrollTop = 260;
    })()`)
    const midPng = await capturePngBuf()
    const veiledComposerVar = scanlineRedVariance(midPng, 260, 420, 660)
    assert.ok(veiledComposerVar >= 1000, `P2 static scene (mid-scroll): ::before bottom veil restores exact striped wallpaper behind composer with zero white prose bleed-through (got variance=${veiledComposerVar})`)

    // 4. Bottom of scroll (scrollTop=max): final green message right above [data-composer-seat] stays 100% unclipped!
    await evaluate(`(() => {
      const s = document.getElementById('scroller');
      s.scrollTop = s.scrollHeight;
    })()`)
    const botPng = await capturePngBuf()
    const lastRect = await evaluate(`document.getElementById('last-msg').getBoundingClientRect().toJSON()`)
    const lastMsgBottomPx = decodePngPixel(botPng, Math.round((lastRect.left + lastRect.right) / 2), Math.round(lastRect.bottom - 10))
    const lastMsgRedStripePx = decodePngPixel(botPng, 493, Math.round(lastRect.bottom - 10))
    assert.ok(lastMsgBottomPx.g > 220 && lastMsgBottomPx.r < 40, `P2 static scene (scrollTop=max): final message right above [data-composer-seat] stays 100% unclipped (got ${JSON.stringify(lastMsgBottomPx)})`)
    assert.ok(lastMsgRedStripePx.g > 220 && lastMsgRedStripePx.r < 40, `P2 static scene (scrollTop=max, Linux non-overlay scrollbar x=493 #ff0066 stripe): final message stays 100% unclipped (got ${JSON.stringify(lastMsgRedStripePx)})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('composer fade & fast scroll regression: static & motion wallpapers smoothly fade fast-scrolled prose with zero black/dark seat gradient, zero bleed behind composer, unoccluded back-to-bottom & context menu, Hero/settling exclusion, and zero static Backdrop Root', { skip: skipChrome, timeout: 60000 }, async () => {
  const css = extractPartnerTopbarCss()
  const sceneStart = stylesSource.indexOf('@property --kode-scene-scrim-alpha{')
  const sceneEnd = stylesSource.indexOf('.kode-bots-list{', sceneStart)
  const sceneCss = (sceneStart >= 0 && sceneEnd > sceneStart ? stylesSource.slice(sceneStart, sceneEnd) : '').replace(/\$\{[^}]+\}/g, '16')
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-composer-fade-fast-scroll-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 0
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
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result?.value
    }
    const capturePngBuf = async () => {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(data, 'base64')
    }
    const scanlineStats = (pngBuf, x0, x1, y) => {
      const lumas = []
      for (let x = x0; x <= x1; x++) {
        const p = decodePngPixel(pngBuf, x, y)
        lumas.push(0.299 * p.r + 0.587 * p.g + 0.114 * p.b)
      }
      const mean = lumas.reduce((sum, v) => sum + v, 0) / lumas.length
      const variance = +(lumas.reduce((sum, v) => sum + (v - mean) ** 2, 0) / lumas.length).toFixed(2)
      const peakDelta = +(Math.max(...lumas) - Math.min(...lumas)).toFixed(2)
      return { variance, peakDelta }
    }
    const scanlineVariance = (pngBuf, x0, x1, y) => scanlineStats(pngBuf, x0, x1, y).variance

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 720, deviceScaleFactor: 1, mobile: false })

    // Faithful upstream ConversationRoot + ChatView + InputBar geometry:
    // - InputBar.root has 0px padding-top so [data-composer-card] starts right at y = seat.top;
    // - .toBottomSlot sits at z-index: 8, bottom: calc(var(--dsh-composer-height, 152px) + 16px), 34x34px button;
    // - Late-mounted upstream (0,3,0) .ConvRoot_root[data-phase='active'] .ConvRoot_composerSeat rule included AFTER Kode CSS.
    const wallpaperSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#2563eb"/></svg>')
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; padding: 0; width: 1000px; height: 720px; overflow: hidden; font-family: -apple-system, sans-serif; }
      :root {
        --dsw-alias-bg-base: rgb(245, 247, 251);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(20, 25, 38);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsh-conversation-viewport-height: 720px;
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(17, 21, 32);
        --dsw-alias-bg-layer-1: rgb(26, 32, 48);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-border-l2: rgba(255, 255, 255, .16);
      }
      .ConvRoot_root { position: relative; display: flex; flex-direction: column; width: 1000px; height: 720px; }
      [data-conversation-content] {
        position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0;
        --kode-scene-image: url("data:image/svg+xml,${wallpaperSvg}");
      }
      [data-conversation-scroll] {
        display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto;
        --dsh-composer-height: 152px;
      }
      .ConvRoot_viewArea { flex: 1 0 auto; min-height: auto; display: flex; flex-direction: column; }
      .ChatView_scroll { padding: 16px 64px; display: flex; flex-direction: column; gap: 0; }
      .blank-spacer { height: 760px; flex: none; }
      .prose-bars {
        height: 2200px; flex: none;
        background: repeating-linear-gradient(90deg, #ffffff 0px, #ffffff 8px, #000000 8px, #000000 16px);
      }
      .ChatView_toBottomSlot {
        position: sticky; right: 0; left: 0;
        bottom: calc(var(--dsh-composer-height, 152px) + 16px);
        z-index: 8; height: 0; display: flex; justify-content: flex-end; padding-right: 72px; pointer-events: none;
      }
      .ChatView_toBottom {
        position: relative; width: 34px; height: 34px; margin-top: -34px; border-radius: 100px;
        pointer-events: auto; cursor: pointer; display: flex; align-items: center; justify-content: center;
      }
      .to-bottom-probe {
        position: absolute; bottom: 2px; left: 50%; transform: translateX(-50%);
        width: 10px; height: 6px; border-radius: 3px; background: rgb(255, 34, 85); pointer-events: none;
      }
      .ConvRoot_composerSeat { display: flex; flex: none; flex-direction: column; height: 152px; box-sizing: border-box; }
      .InputBar_root { padding: 0 48px 4px; display: flex; flex-direction: column; align-items: center; flex: 1; }
      [data-composer-card] { position: relative; width: 100%; max-width: 712px; height: 104px; border-radius: 28px; box-sizing: border-box; }
      [data-composer-overlay] { position: absolute; left: 16px; bottom: calc(100% + 8px); z-index: 30; }
      #upward-menu { width: 180px; height: 64px; }
      #ctx-float-card { position: fixed; left: 420px; top: 540px; width: 180px; height: 72px; z-index: 120; display: none; }
      ${sceneCss}
      ${css}
      /* Late-mounted upstream (0,3,0) ConversationRoot.module.css:658-695 */
      .ConvRoot_root[data-phase='active'] :where(:scope, *) .ConvRoot_composerSeat {
        position: sticky; bottom: 0; margin-top: auto; z-index: 9; will-change: transform;
        background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-bg-base) 0%, transparent) 0px, var(--dsw-alias-bg-base) 36px);
      }
    </style></head><body data-ds-dark-theme="">
      <div id="root" class="ConvRoot_root" data-phase="active" data-kode-topbar="partner">
        <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="ocean">
          <div id="motion-layer" class="kode-scene-video" data-scene-mode="motion" style="display:none"><div id="still-video-frame" style="width:100%;height:100%;background:#2563eb"></div></div>
          <div id="scroller" data-conversation-scroll="">
            <div id="view-area" class="ConvRoot_viewArea">
              <div class="EvIC1a_frame">
                <div id="chat-root" class="EvIC1a_root">
                  <div class="ChatView_scroll">
                    <div class="blank-spacer"><details id="still-inline-msg" class="kode-internal-message" open style="height:56px;border-radius:14px;padding:12px 16px;box-sizing:border-box;color:var(--dsw-alias-label-primary)"><summary>Internal context</summary></details></div>
                    <div class="prose-bars" id="bars-continuous"></div>
                    <div class="blank-spacer"></div>
                  </div>
                  <div class="ChatView_toBottomSlot">
                    <button id="to-bottom" type="button" class="ChatView_toBottom">↓<span class="to-bottom-probe"></span></button>
                  </div>
                </div>
              </div>
            </div>
            <div id="seat" class="ConvRoot_composerSeat" data-composer-seat="">
              <div class="InputBar_root">
                <div id="card" data-composer-card="">
                  <div data-composer-overlay="">
                    <div id="upward-menu" data-menu-material=""><div class="material" style="width:100%;height:100%;border-radius:inherit"></div></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div id="ctx-float-card" data-menu-material=""><div class="material" style="width:100%;height:100%;border-radius:inherit"></div></div>
    </body></html>`

    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    for (const theme of ['dark', 'light']) {
      for (const sceneMode of ['static', 'motion', 'still-video']) {
        const motion = sceneMode === 'motion'
        const stillVideo = sceneMode === 'still-video'
        const tag = `${theme}/${sceneMode}`
        const meta = await evaluate(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          document.body.toggleAttribute('data-kode-scene-motion', ${motion});
          const root = document.getElementById('root');
          const conv = document.getElementById('conv');
          const video = document.getElementById('motion-layer');
          const scroller = document.getElementById('scroller');
          const viewArea = document.getElementById('view-area');
          const chatRoot = document.getElementById('chat-root');
          const seat = document.getElementById('seat');
          const card = document.getElementById('card');
          const toBottom = document.getElementById('to-bottom');
          const upwardMenu = document.getElementById('upward-menu');
          root.setAttribute('data-phase', 'active');
          conv.setAttribute('data-content-phase', 'active');
          conv.toggleAttribute('data-kode-scene-motion', ${motion});
          // No-poster still-video: remove --kode-scene-image from [data-conversation-content] while mounting .kode-scene-video[data-scene-mode="still"]
          if (${stillVideo}) {
            conv.style.setProperty('--kode-scene-image', 'none');
            video.setAttribute('data-scene-mode', 'still');
            video.style.display = 'block';
          } else {
            conv.style.removeProperty('--kode-scene-image');
            video.setAttribute('data-scene-mode', 'motion');
            video.style.display = ${motion ? "'block'" : "'none'"};
          }
          upwardMenu.style.display = 'none';
          document.getElementById('ctx-float-card').style.display = 'none';
          scroller.scrollTop = 0;
          document.body.offsetHeight;
          for (const a of document.getAnimations()) { if ('transitionProperty' in a) a.finish(); }

          const backdropRootTrigger = el => {
            for (let cur = el.parentElement; cur && cur !== conv && cur !== document.documentElement; cur = cur.parentElement) {
              const cs = getComputedStyle(cur);
              if ((cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none')
                || (cs.backdropFilter && cs.backdropFilter !== 'none') || (cs.filter && cs.filter !== 'none')
                || parseFloat(cs.opacity) < 1 || cs.isolation === 'isolate') {
                return { id: cur.id || cur.tagName, mask: cs.maskImage, blur: cs.backdropFilter, isolation: cs.isolation };
              }
            }
            return null;
          };

          const seatRect = seat.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          const btnRect = toBottom.getBoundingClientRect();
          const inlineMsg = document.getElementById('still-inline-msg');
          const inlineCs = getComputedStyle(inlineMsg);
          const inlineRect = inlineMsg.getBoundingClientRect();
          const toBottomCs = getComputedStyle(toBottom);
          const hitBtn = document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2);
          const hitCard = document.elementFromPoint(cardRect.left + cardRect.width / 2, cardRect.top + cardRect.height / 2);
          return {
            viewAreaMask: getComputedStyle(viewArea).maskImage || 'none',
            chatRootMask: getComputedStyle(chatRoot).maskImage || 'none',
            chatRootAnim: getComputedStyle(chatRoot).animationName || 'none',
            chatRootTimeline: getComputedStyle(chatRoot).animationTimeline || 'auto',
            seatBgImg: getComputedStyle(seat).backgroundImage,
            seatBeforeContent: getComputedStyle(seat, '::before').content,
            seatBeforeBg: getComputedStyle(seat, '::before').backgroundImage,
            convBeforeContent: getComputedStyle(conv, '::before').content,
            convBeforeMask: getComputedStyle(conv, '::before').maskImage || 'none',
            convAfterContent: getComputedStyle(conv, '::after').content,
            inlineMsgBackdrop: inlineCs.backdropFilter,
            inlineMsgBg: inlineCs.backgroundColor,
            inlineMsgRect: { left: Math.round(inlineRect.left), top: Math.round(inlineRect.top), right: Math.round(inlineRect.right), bottom: Math.round(inlineRect.bottom) },
            toBottomBackdrop: toBottomCs.backdropFilter,
            toBottomBg: toBottomCs.backgroundColor,
            upwardMenuBackdropTrigger: backdropRootTrigger(upwardMenu.firstElementChild),
            seatTop: Math.round(seatRect.top),
            cardTop: Math.round(cardRect.top),
            btnRect: { left: Math.round(btnRect.left), top: Math.round(btnRect.top), right: Math.round(btnRect.right), bottom: Math.round(btnRect.bottom) },
            hitBtnId: hitBtn?.id || null,
            hitCardId: hitCard?.id || null,
          };
        })()`)

        // 1. Zero dark/black gradient on [data-composer-seat] or ::before, pure prose fade, and zero upward-menu Backdrop Root in static & still-video
        assert.equal(meta.seatBgImg, 'none', `${tag}: [data-composer-seat] has backgroundImage=none (no black/dark gradient band)`)
        assert.equal(meta.seatBeforeContent, 'none', `${tag}: [data-composer-seat]::before is disabled (no opaque dark wall)`)
        assert.equal(meta.seatBeforeBg, 'none', `${tag}: [data-composer-seat]::before has no gradient background`)
        if (sceneMode === 'static') {
          assert.equal(meta.viewAreaMask, 'none', `${tag}: static .viewArea has no mask-image`)
          assert.equal(meta.chatRootMask, 'none', `${tag}: static chat root has no mask-image`)
          assert.equal(meta.chatRootAnim, 'none', `${tag}: static chat root has no scroll-timeline animation`)
          assert.equal(meta.upwardMenuBackdropTrigger, null, `${tag}: static mode introduces zero Backdrop Root above upward composer menus (got ${JSON.stringify(meta.upwardMenuBackdropTrigger)})`)
          assert.match(meta.convBeforeMask, /linear-gradient\(/, `${tag}: static mode uses wallpaper-inheriting sibling [data-conversation-content]::before veil`)
        } else if (stillVideo) {
          assert.equal(meta.convBeforeContent, 'none', `${tag}: no-poster still-video disables [data-conversation-content]::before (beats 0,9,1 specificity)`)
          assert.equal(meta.convAfterContent, 'none', `${tag}: no-poster still-video disables [data-conversation-content]::after top dark slab`)
          assert.equal(meta.upwardMenuBackdropTrigger, null, `${tag}: no-poster still-video keeps zero Backdrop Root above upward composer menus (got ${JSON.stringify(meta.upwardMenuBackdropTrigger)})`)
          assert.equal(meta.viewAreaMask, 'none', `${tag}: no-poster still-video keeps .viewArea unmasked so sibling [data-chat-aside] is never clipped`)
          assert.match(meta.chatRootMask, /linear-gradient\(/, `${tag}: no-poster still-video masks chat root prose directly above composer`)
          assert.equal(meta.chatRootAnim, 'kode-viewarea-bottom-mask-scroll', `${tag}: no-poster still-video chat root tracks scrollport via scroll-timeline`)
          assert.equal(meta.inlineMsgBackdrop, 'none', `${tag}: P2-1 .kode-internal-message inside masked chat root aligns to motion tier (backdropFilter === 'none')`)
          const expectedInlineAlpha = theme === 'dark' ? 0.80 : 0.84
          assert.ok(Math.abs(parseCssColor(meta.inlineMsgBg).a - expectedInlineAlpha) <= 0.02, `${tag}: P2-1 .kode-internal-message uses clean motion-tier ${expectedInlineAlpha} opacity instead of low blur-dependent static alpha (got ${meta.inlineMsgBg})`)
          assert.equal(meta.toBottomBackdrop, 'none', `${tag}: .toBottom inside masked chat root aligns to motion zero-blur tier (backdropFilter === 'none')`)
          const expectedToBottomAlpha = theme === 'dark' ? 0.90 : 0.92
          assert.ok(Math.abs(parseCssColor(meta.toBottomBg).a - expectedToBottomAlpha) <= 0.02, `${tag}: .toBottom uses motion-tier ${expectedToBottomAlpha} card opacity (got ${meta.toBottomBg})`)
        } else {
          assert.equal(meta.viewAreaMask, 'none', `${tag}: motion keeps .viewArea unmasked so sibling [data-chat-aside] is never clipped`)
          assert.match(meta.chatRootMask, /linear-gradient\(/, `${tag}: motion chat root masks prose directly above composer`)
          assert.equal(meta.chatRootAnim, 'kode-viewarea-bottom-mask-scroll', `${tag}: motion chat root tracks scrollport via scroll-timeline`)
        }

        // 2. Back-to-bottom button (z-index: 8) & composer card (z-index: 9) hit-testing & clearance
        assert.equal(meta.hitBtnId, 'to-bottom', `${tag}: back-to-bottom button (z-index: 8) receives pointer hits cleanly`)
        assert.equal(meta.hitCardId, 'card', `${tag}: composer card (z-index: 9) receives pointer hits cleanly`)
        assert.ok(meta.seatTop - meta.btnRect.bottom >= 15, `${tag}: back-to-bottom button clears [data-composer-seat] by >=16px (seatTop=${meta.seatTop}, btnBottom=${meta.btnRect.bottom})`)

        // Capture baseline screenshot at scrollTop=0 (blank spacer behind composer)
        const blankPng = await capturePngBuf()
        // Wallpaper outside [data-composer-card] inside [data-composer-seat] (side x=24, y=seatTop+48 and bottom x=500, y=712)
        // must match open wallpaper above [data-composer-seat] (x=24, y=300) with zero black/dark gradient darkening!
        const openWpPx = decodePngPixel(blankPng, 24, 300)
        const seatSideWpPx = decodePngPixel(blankPng, 24, meta.seatTop + 48)
        const seatBottomWpPx = decodePngPixel(blankPng, 500, 712)
        for (const [spot, px] of [['seatSide', seatSideWpPx], ['seatBottom', seatBottomWpPx]]) {
          assert.ok(
            Math.abs(px.r - openWpPx.r) <= 1 && Math.abs(px.g - openWpPx.g) <= 1 && Math.abs(px.b - openWpPx.b) <= 1,
            `${tag}: wallpaper at ${spot} (${JSON.stringify(px)}) matches open wallpaper (${JSON.stringify(openWpPx)}) with zero dark gradient overlay`,
          )
        }
        if (stillVideo) {
          // P2-1 pixel guard: over 6px #ff0066/#00ffff striped still-video frame, motion-aligned .kode-internal-message (.80/.84)
          // eliminates the ~48.98 unblurred low-alpha stripe leak regression!
          await evaluate(`(() => { document.getElementById('still-video-frame').style.background = 'repeating-linear-gradient(90deg, #ff0066 0px, #ff0066 6px, #00ffff 6px, #00ffff 12px)'; })()`)
          const stripeStillPng = await capturePngBuf()
          await evaluate(`(() => { document.getElementById('still-video-frame').style.background = '#2563eb'; })()`)
          const reds = []
          const sampleY = meta.inlineMsgRect.top + 38
          for (let x = meta.inlineMsgRect.left + 200; x <= meta.inlineMsgRect.left + 360; x++) {
            reds.push(decodePngPixel(stripeStillPng, x, sampleY).r)
          }
          const redMean = reds.reduce((s, v) => s + v, 0) / reds.length
          const redVar = +(reds.reduce((s, v) => s + (v - redMean) ** 2, 0) / reds.length).toFixed(2)
          assert.ok(redVar <= 28, `${tag}: P2-1 .kode-internal-message prevents unblurred static-alpha stripe leak (~49) over striped still-video frame (got redVar=${redVar})`)
          // Sample upper chord of 34x34 .toBottom circle (y = btnRect.top + 6, x = left+8..left+26), clear of centered ↓ glyph & bottom probe
          const btnReds = []
          const btnSampleY = meta.btnRect.top + 6
          for (let x = meta.btnRect.left + 8; x <= meta.btnRect.left + 26; x++) {
            btnReds.push(decodePngPixel(stripeStillPng, x, btnSampleY).r)
          }
          const btnRedMean = btnReds.reduce((s, v) => s + v, 0) / btnReds.length
          const btnRedVar = +(btnReds.reduce((s, v) => s + (v - btnRedMean) ** 2, 0) / btnReds.length).toFixed(2)
          assert.ok(btnRedVar <= 10, `${tag}: .toBottom motion-tier (.90/.92) surface suppresses stripe leak cleanly clear of ↓ arrow glyph (got btnRedVar=${btnRedVar})`)
        }
        // Sample well inside the 28px rounded corner arc ([340..660] inside [144..856] card) across top 0/4/8px & mid 44px
        const blankAt = dy => scanlineStats(blankPng, 340, 660, meta.cardTop + dy)
        const blankCard44 = blankAt(44)

        // 3. Fast wheel scroll burst placing high-contrast 8px black/white prose bars directly across fade zone & behind composer card!
        await evaluate(`(() => { document.getElementById('scroller').scrollTop = 900; })()`)
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 360, deltaX: 0, deltaY: 680 })
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 360, deltaX: 0, deltaY: 680 })
        const fastPng = await capturePngBuf()

        const aboveFadeVar = scanlineVariance(fastPng, 340, 660, meta.seatTop - 32)
        const midFadeVar = scanlineVariance(fastPng, 340, 660, meta.seatTop - 5)
        const cardEdge0 = scanlineStats(fastPng, 340, 660, meta.cardTop + 0)
        const cardEdge4 = scanlineStats(fastPng, 340, 660, meta.cardTop + 4)
        const cardEdge8 = scanlineStats(fastPng, 340, 660, meta.cardTop + 8)
        const cardMid44 = scanlineStats(fastPng, 340, 660, meta.cardTop + 44)
        assert.ok(aboveFadeVar > 4000, `${tag}: high-contrast prose above fade zone is 100% sharp (variance=${aboveFadeVar})`)
        assert.ok(midFadeVar < aboveFadeVar * 0.75 && midFadeVar > cardMid44.variance, `${tag}: prose smoothly attenuates inside bottom fade band (above=${aboveFadeVar}, mid=${midFadeVar}, card=${cardMid44.variance})`)
        for (const [dy, stat, blankStat] of [[0, cardEdge0, blankAt(0)], [4, cardEdge4, blankAt(4)], [8, cardEdge8, blankAt(8)], [44, cardMid44, blankCard44]]) {
          const residualPeak = +(stat.peakDelta - blankStat.peakDelta).toFixed(2)
          assert.ok(
            stat.peakDelta <= 6 && residualPeak <= 6 && stat.variance <= 10 && Math.abs(stat.variance - blankStat.variance) <= 10,
            `${tag}: zero prose ghosting at cardTop+${dy}px (peakDelta=${stat.peakDelta}, blankPeak=${blankStat.peakDelta}, var=${stat.variance})`,
          )
        }

        // Back-to-bottom button bottom-edge probe (2px from bottom of z-index:8 button) stays 100% unoccluded by z-index:7 ::before & z-index:9 seat::before
        const btnProbePx = decodePngPixel(fastPng, Math.round((meta.btnRect.left + meta.btnRect.right) / 2), meta.btnRect.bottom - 4)
        assert.ok(
          btnProbePx.r >= 240 && btnProbePx.g <= 50 && btnProbePx.b >= 70 && btnProbePx.b <= 100,
          `${tag}: back-to-bottom button bottom edge stays 100% unoccluded above fade band (probe=${JSON.stringify(btnProbePx)})`,
        )

        // Right-click context menu floating card renders & hit-tests cleanly above composer & fade veil
        const ctxHit = await evaluate(`(() => {
          const ctx = document.getElementById('ctx-float-card');
          ctx.style.display = 'block';
          const r = ctx.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          ctx.style.display = 'none';
          return Boolean(hit && ctx.contains(hit));
        })()`)
        assert.equal(ctxHit, true, `${tag}: floating context-menu card renders & hit-tests cleanly above composer fade zone`)

        // 4. Hero & Settling phase exclusions: zero seat gradient band, zero ::before veil, open wallpaper unobstructed
        for (const excludedPhase of ['hero', 'settling']) {
          const excludedSnap = await evaluate(`(() => {
            const root = document.getElementById('root');
            const conv = document.getElementById('conv');
            const seat = document.getElementById('seat');
            root.setAttribute('data-phase', ${JSON.stringify(excludedPhase)});
            conv.setAttribute('data-content-phase', ${JSON.stringify(excludedPhase)});
            document.body.offsetHeight;
            for (const a of document.getAnimations()) { if ('transitionProperty' in a) a.finish(); }
            return {
              seatBgImg: getComputedStyle(seat).backgroundImage,
              seatBgColor: getComputedStyle(seat).backgroundColor,
              seatBeforeContent: getComputedStyle(seat, '::before').content,
              convBeforeContent: getComputedStyle(conv, '::before').content,
              viewAreaMask: getComputedStyle(document.getElementById('view-area')).maskImage || 'none',
            };
          })()`)
          assert.equal(excludedSnap.seatBgImg, 'none', `${tag}/${excludedPhase}: removes [data-composer-seat] gradient band`)
          assert.equal(excludedSnap.seatBgColor, 'rgba(0, 0, 0, 0)', `${tag}/${excludedPhase}: keeps [data-composer-seat] transparent`)
          assert.equal(excludedSnap.seatBeforeContent, 'none', `${tag}/${excludedPhase}: disables [data-composer-seat]::before`)
          assert.equal(excludedSnap.convBeforeContent, 'none', `${tag}/${excludedPhase}: disables [data-conversation-content]::before`)
          assert.equal(excludedSnap.viewAreaMask, 'none', `${tag}/${excludedPhase}: disables .viewArea mask-image`)
        }
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
