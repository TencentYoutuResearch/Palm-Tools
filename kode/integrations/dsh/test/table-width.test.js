import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Markdown tables must stay inside the transcript column: the pinned Chat
// stylesheet used to break `.md-table-wide` out on both sides, which left wide
// tables crossing the column edge and short ≥4-column tables narrower than the
// body text. Both the generated Chat client and the remote conversation view
// are asserted so a rebuild or a stylesheet edit cannot reintroduce it.
const chat = readFileSync(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
const styles = readSection('styles.js')
const stylesheet = name => JSON.parse(new RegExp(`(?<=const ${name} = )"[^\\n]+(?=;\\n)`).exec(chat)[0])

test('the Chat markdown table frame aligns with the body column instead of breaking out', () => {
  const css = stylesheet('css\\$8')
  assert.doesNotMatch(css, /--dsh-table-(spare|lead)/)
  assert.doesNotMatch(css, /\.md-table-wide\{[^}]*margin-left:calc\(-1/)
  assert.doesNotMatch(css, /\.md-table-wide\{[^}]*padding-left:/)
  assert.match(css, /\.hWmORq_body \.md-table-wide\{box-sizing:border-box;width:100%;max-width:100%;overflow-x:auto\}/)
})

test('a wide Chat table fills the body column and scrolls inside it', () => {
  const css = stylesheet('css\\$8')
  // Pairs with the upstream `width:max-content;max-width:max-content` on the
  // table itself, so short ≥4-column tables stretch and wide ones scroll.
  assert.match(css, /\.hWmORq_body \.md-table-wide>table\{[^}]*min-width:100%\}/)
  assert.doesNotMatch(chat, /--dsh-table-(spare|lead)/)
})

test('the transcript scroller cannot open a horizontal scrollbar', () => {
  const css = stylesheet('css\\$16')
  assert.match(css, /\.EvIC1a_scroll\{[^}]*overflow-x:clip[^}]*\}/)
  assert.match(css, /\[data-conversation-scroll\] \.EvIC1a_scroll\{[^}]*overflow-x:clip\}/)
})

test('the remote conversation assistant body keeps the same table rules', () => {
  assert.match(styles, /\.kode-remote-assistant-body \.md-table-wide\{box-sizing:border-box;width:100%;max-width:100%;overflow-x:auto\}/)
  assert.match(styles, /\.kode-remote-assistant-body \.md-table-wide>table\{min-width:100%\}/)
})
