import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const code = readFileSync(new URL('../src/agent-client/pa-quote.js', import.meta.url), 'utf8')
const { paQuotedPrompt, splitPaQuote, paSelectedExcerpt } = new Function(code +
  '\nreturn { paQuotedPrompt, splitPaQuote, paSelectedExcerpt }')()

test('PA Markdown quotes preserve lines, blank lines, and literal greater-than signs', () => {
  const quote = { text: 'one\r\n\r\n> two' }
  const sent = paQuotedPrompt('answer\nnext', quote)
  assert.equal(sent, '> one\n> \n> > two\n\nanswer\nnext')
  assert.deepEqual(splitPaQuote(sent), { excerpt: 'one\n\n> two', body: 'answer\nnext' })
  assert.deepEqual(splitPaQuote('a > b'), { body: 'a > b' })
  assert.equal(paQuotedPrompt('retry', null), 'retry')
  assert.deepEqual(splitPaQuote(paQuotedPrompt('', quote)), { excerpt: 'one\n\n> two', body: '' })
})

test('selection is confined to the clicked message, including nested code and reversed ranges', () => {
  const body = { contains: node => ['code', 'list'].includes(node) }
  const range = { anchorNode: 'list', focusNode: 'code', toString: () => '  selected text  ' }
  assert.equal(paSelectedExcerpt(body, range), 'selected text')
  assert.equal(paSelectedExcerpt(body, { ...range, isCollapsed: true }), '')
  assert.equal(paSelectedExcerpt(body, { ...range, anchorNode: 'other' }), '')
  assert.equal(paSelectedExcerpt(body, { ...range, focusNode: 'other' }), '')
})
