import { readSection } from '../scripts/client-section.js'
/** Partner/identity copy stays in the eight-language table, and long names keep a readable column plus a tooltip. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { check, readTable } from '../scripts/i18n-table.js'

const client = new URL('../src/agent-client/', import.meta.url)
const [pill, identity, board, styles, table] = await Promise.all([
  readFile(new URL('subagents-pill.js', client), 'utf8'),
  readFile(new URL('agent-appearance-and-model.js', client), 'utf8'),
  readFile(new URL('bot-board.js', client), 'utf8'),
  readSection('styles.js'),
  readTable(),
])
const languages = table.$languages.filter(language => language !== table.$source)

const newKeys = [
  '{running}/{count} 个子会话运行中', '{count} 个子会话',
  '{running}/{count} 子会话', '{count} 子会话',
  '{n} 待审核', '{n} 失败', '{n} 运行中', '{n} 已完成',
  '{n} 个等待审核', '{n} 个失败', '{n} 个已完成未读',
  '{running}/{count} 个 Subagent 运行中', '{count} 个 Subagent',
  '打开伙伴 {name} 设置', '设置 {name} 的头像与背景',
]

test('child-session pills and identity labels are localized through the copy table', () => {
  assert.deepEqual(check(table), [])
  for (const key of newKeys) {
    assert.ok(table.messages[key], `"${key}" has no source row`)
    for (const language of languages) assert.ok(table.messages[key][language], `"${key}" has no ${language}`)
    assert.ok(`${pill}${identity}`.includes(`kodeT('${key}'`), `"${key}" is not used through kodeT`)
  }
  assert.equal(table.messages['{running}/{count} 子会话'].en, '{running}/{count} sessions', 'the red-boxed 1/1 子会话 chip reads English in en')
  assert.equal(table.messages['{running}/{count} 个子会话运行中'].en, '{running}/{count} child sessions running')
  assert.equal(table.messages['打开伙伴 {name} 设置'].en, 'Open {name} settings')
  assert.doesNotMatch(pill, /\$\{sessionEntries\.length\} 子会话/, 'no raw Chinese template remains in the pill')
  // Every kodeT key in these surfaces has a row in every language, not just the new ones.
  for (const [file, source] of [['subagents-pill.js', pill], ['agent-appearance-and-model.js', identity]]) {
    for (const [, key] of source.matchAll(/\bkodeT\('([^']+)'/g)) {
      for (const language of languages) assert.ok(table.messages[key]?.[language], `${file}: "${key}" has no ${language}`)
    }
  }
})

test('English action labels wrap instead of squeezing the partner name', () => {
  assert.match(styles, /\.kode-environment-identity\{[^}]*flex-wrap:wrap/, 'the identity row wraps its actions')
  assert.match(styles, /\.kode-identity-lines\{[^}]*flex:1 1 76px/, 'compact CJK actions stay inline at 280-320px while wider English actions wrap')
  assert.match(styles, /\.kode-identity-actions\{[^}]*margin-inline-start:auto/, 'wrapped actions stay right aligned')
  assert.match(styles, /\.kode-identity-name>strong\{[^}]*text-overflow:ellipsis/, 'a long name still ellipsizes as a last resort')
  assert.match(styles, /\.kode-identity-type\{[^}]*text-overflow:ellipsis/, 'a long Agent type still ellipsizes as a last resort')
  assert.match(styles, /\.kode-partner-board-filter\{[^}]*min-width:104px/, 'the board avatar filter gives the name room')
  assert.match(styles, /\.kode-partner-board-name\{[^}]*max-width:86px/, 'the board name fits the wider filter')
  // Theme tokens, narrow screens and reduced motion keep their existing contracts.
  assert.match(styles, /\.kode-identity-settings-btn\.kode-identity-settings-btn\{[^}]*var\(--dsw-alias-border-l3\)/)
  assert.match(styles, /@container\(max-width:250px\)\{[^}]*kode-identity-settings-btn>span/)
  for (const width of [900, 620]) assert.ok(styles.includes(`@media (max-width:${width}px){.kode-partner-board .kode-kanban-grid`))
  assert.match(styles, /@media \(prefers-reduced-motion:reduce\)\{\.kode-partner-board-badge\.is-blue,[^}]*animation:none/)
})

test('truncated partner names keep title/aria-label tooltips', () => {
  assert.match(identity, /h\('strong', \{ title: profile\.name \}, sessionTitle \? sessionIntentTitle\(sessionTitle\) : profile\.name\)/, 'the identity name has a full-name tooltip')
  assert.match(identity, /className: 'kode-identity-type', title: type/, 'the second line has a full Agent-type tooltip')
  assert.match(board, /className: 'kode-partner-board-name', title: bot\.name/, 'the board avatar name has a tooltip')
  assert.match(board, /'aria-label': \[bot\.name, attention, working\]\.join/, 'the board filter names the partner for assistive tech')
  assert.match(identity, /kodeT\('打开伙伴 \{name\} 设置', \{ name: bot\.name \}\)/)
  assert.match(identity, /kodeT\('设置 \{name\} 的头像与背景', \{ name: profile\.name \}\)/)
})
