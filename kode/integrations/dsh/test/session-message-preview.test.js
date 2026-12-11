import test from 'node:test'
import assert from 'node:assert/strict'
import { BOT_CONFIG_SYNC_SOURCE } from '../src/bot-main-prompt.js'
import { previewFromHistory, sessionMessagePreview } from '../src/session-message-preview.js'

const text = text => ({ type: 'text', text })
const user = (seq, kind, content) => ({ type: 'user/message', seq, time: seq * 100, surfaceOp: 'append', data: { source: { kind }, content } })
const assistant = (seq, content) => ({ type: 'assistant/message', seq, time: seq * 100, surfaceOp: 'append', data: { message: { content } } })

test('the catalog preview follows visible text without leaking model-only context or tools', () => {
  const input = user(1, 'user', [text('  hello\n'), { type: 'image' }, text('\t  world  ')])
  const reply = assistant(2, [text('My reply')])
  const hidden = [
    user(3, 'kode-bootstrap', [text('startup prompt')]),
    user(4, BOT_CONFIG_SYNC_SOURCE, [text('internal bot settings')]),
    user(5, 'agent-message', [text('relay envelope')]),
    assistant(6, [{ type: 'reasoning', text: 'private reasoning' }, { type: 'tool-call' }]),
    { type: 'tool/result', seq: 7, data: { message: { content: [text('tool output')] } } },
    user(8, 'user', [text('\n\t ')]),
  ]
  assert.deepEqual(previewFromHistory([input]), { text: 'hello world', role: 'user', ts: 100 })
  assert.equal(previewFromHistory(hidden), null)
  const preview = [input, reply, ...hidden].reduce(sessionMessagePreview.apply, sessionMessagePreview.init())
  assert.deepEqual(sessionMessagePreview.wire.view(preview), { text: 'My reply', role: 'assistant', ts: 200 })
})

test('the preview is bounded by Unicode code points and safe for the catalog wire schema', () => {
  const char = '\u{1F44B}'
  const preview = previewFromHistory([assistant(1, [text(char.repeat(200))])])
  assert.equal(preview.text, char.repeat(100))
  assert.deepEqual(sessionMessagePreview.wire.viewSchema.parse(preview), preview)
  assert.equal(previewFromHistory([assistant(2, [text('x'.repeat(99) + ' tail')])]).text, 'x'.repeat(99))
  assert.equal(previewFromHistory([assistant(3, [text(char.repeat(100)), text(' tail')])]).text, char.repeat(100))
})

test('clear resets the preview, edits replace it, and compaction keeps visible conversation', () => {
  const input = user(1, 'user', [text('Original')])
  const reply = assistant(2, [text('Original reply')])
  const replace = (event, startSeq, endSeq) => ({ ...event, surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [startSeq, endSeq] })
  const compact = replace(user(3, 'compact-checkpoint', [text('Private summary')]), 1, 2)
  assert.deepEqual(previewFromHistory([input, reply, compact]), { text: 'Original reply', role: 'assistant', ts: 200 })
  const edit = replace(user(3, 'user', [text('Edited')]), 1, 2)
  assert.deepEqual(previewFromHistory([input, reply, edit]), { text: 'Edited', role: 'user', ts: 300 })
  const clear = replace(user(4, 'kode-session-clear', []), 3, 3)
  assert.equal(previewFromHistory([input, reply, edit, clear]), null)
  assert.deepEqual(previewFromHistory([input, reply, edit, clear, assistant(5, [text('New reply')])]), { text: 'New reply', role: 'assistant', ts: 500 })
})
