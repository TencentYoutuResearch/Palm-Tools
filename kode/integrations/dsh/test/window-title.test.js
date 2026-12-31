import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DEFAULT_WINDOW_TITLE, resolveDocumentTitle, sanitizeDocumentTitle } from '../src/window-title.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

test('sanitizeDocumentTitle strips control chars/newlines, trims whitespace, and falls back to Kode', () => {
  assert.equal(DEFAULT_WINDOW_TITLE, 'Kode')
  assert.equal(sanitizeDocumentTitle(''), 'Kode')
  assert.equal(sanitizeDocumentTitle('   \r\n\t\x00\x1f\x7f  '), 'Kode')
  assert.equal(sanitizeDocumentTitle(null), 'Kode')
  assert.equal(sanitizeDocumentTitle(undefined), 'Kode')
  assert.equal(sanitizeDocumentTitle('  Hello\n\tWorld\x07  '), 'Hello World')
  assert.equal(sanitizeDocumentTitle('Line\u2028Break\u2029Title'), 'Line Break Title')
  assert.equal(sanitizeDocumentTitle('', 'Fallback'), 'Fallback')
  assert.equal(sanitizeDocumentTitle('', '\n\x00'), 'Kode')
})

test('resolveDocumentTitle resolves partner main, partner child, ordinary session, panel, and empty states', () => {
  const botsData = {
    bots: [
      {
        id: 'bot-cindy',
        name: 'Cindy',
        main_session_id: 'session-cindy-main',
        sessions: [
          { id: 'session-cindy-main', title: 'Ignored Main Title' },
          { id: 'session-cindy-child-1', title: 'Fallback Bot Session Title' },
          { id: 'session-cindy-child-2', title: '' },
        ],
      },
      {
        id: 'bot-bob',
        name: '  Bob\nEngineer  ',
        main_session_id: 'session-bob-main',
        sessions: [{ id: 'session-bob-main' }],
      },
    ],
  }
  const catalogById = {
    'session-cindy-main': { displayTitle: 'Main Catalog Title', title: 'Raw Main' },
    'session-cindy-child-1': { displayTitle: 'Bug-macOS Fullscreen Title', title: 'Raw Child' },
    'session-cindy-child-2': { displayTitle: 'session-cindy-child-2', title: '' },
    'session-bob-tree-child': { title: 'Fix\nTitle\x07Sync' },
    'session-ordinary-1': { displayTitle: 'Refactor Auth Flow', title: 'Old Title' },
    'session-ordinary-2': { title: 'Plain Title Only' },
    'session-ordinary-empty': { displayTitle: '   \n  ', title: 'session-ordinary-empty' },
  }

  // Partner main session -> bot.name
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-cindy-main',
      botsData,
      catalogById,
    }),
    'Cindy',
  )
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-bob-main',
      botsData,
      catalogById,
    }),
    'Bob Engineer',
  )

  // Partner child session -> `${sessionTitle} · ${bot.name}`
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-cindy-child-1',
      botsData,
      catalogById,
    }),
    'Bug-macOS Fullscreen Title · Cindy',
  )

  // Partner child session with custom botOfSession (e.g. session-tree link) and control chars
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-bob-tree-child',
      botsData,
      catalogById,
      botOfSession: () => botsData.bots[1],
    }),
    'Fix Title Sync · Bob Engineer',
  )

  // Partner child session without a usable sessionTitle -> falls back to bot.name
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-cindy-child-2',
      botsData,
      catalogById,
    }),
    'Cindy',
  )

  // Partner child session with placeholder filtered by cleanSessionTitle -> falls back to bot.name
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-cindy-child-1',
      botsData,
      catalogById: { 'session-cindy-child-1': { displayTitle: '未命名会话' } },
      cleanSessionTitle: value => (value === '未命名会话' ? '' : value),
    }),
    'Fallback Bot Session Title · Cindy',
  )

  // Ordinary session -> catalogRow.displayTitle || catalogRow.title
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-ordinary-1',
      botsData,
      catalogById,
    }),
    'Refactor Auth Flow',
  )
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-ordinary-2',
      botsData,
      catalogById,
    }),
    'Plain Title Only',
  )
  assert.equal(
    resolveDocumentTitle({
      currentSessionId: 'session-ordinary-empty',
      botsData,
      catalogById,
    }),
    'Kode',
  )

  // Active panel takes precedence over retained currentSessionId
  assert.equal(
    resolveDocumentTitle({
      activePanelId: 'kode-memory',
      panelLabel: '共享记忆',
      currentSessionId: 'session-cindy-main',
      botsData,
      catalogById,
    }),
    '共享记忆',
  )
  assert.equal(
    resolveDocumentTitle({
      activePanelId: 'kode-unknown',
      panelLabel: '  \n\x00 ',
      currentSessionId: 'session-cindy-main',
      botsData,
      catalogById,
    }),
    'Kode',
  )

  // Home / no session -> 'Kode'
  assert.equal(resolveDocumentTitle({ botsData, catalogById }), 'Kode')
  assert.equal(resolveDocumentTitle(), 'Kode')
})

test('built DSH agent-client wires WindowTitleSync overlay and guards jitter-free document.title writes', async () => {
  const built = await readAgentClientSource()
  assert.match(built, /function WindowTitleSync\(\{ slots \}\)/)
  assert.match(built, /id:\s*'kode-window-title'/)
  assert.match(built, /useActivePanelId\(\)/)
  assert.match(built, /useCurrentSessionId\(\)/)
  assert.match(built, /useBots\(currentHost\)/)
  assert.match(built, /useSessionCatalog\(\)/)
  assert.match(built, /if \(document\.title !== nextTitle\) document\.title = nextTitle/)
})

test('App.svelte skips TUI window.setTitle while extImmersive is active', async () => {
  const appSource = await readFile(new URL('../../../apps/gui/src/App.svelte', import.meta.url), 'utf8')
  const match = appSource.match(/\$effect\(\(\)\s*=>\s*\{[\s\S]*?appWindow\.setTitle\(next\)[\s\S]*?\}\)/)
  assert.ok(match, 'expected window title $effect calling appWindow.setTitle')
  assert.match(
    match[0],
    /\$effect\(\(\)\s*=>\s*\{\s*if\s*\(\s*extImmersive\s*\)\s*return\b/,
    'window title $effect must guard with `if (extImmersive) return` so DSH owns the title',
  )
})
