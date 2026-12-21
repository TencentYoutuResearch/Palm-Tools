/** Quote reply: action row → composer quote → prompt context → cancel, plus action-row regressions. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const chatSource = readFileSync(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
const buildChatSource = readFileSync(new URL('../scripts/build-chat.js', import.meta.url), 'utf8')
const bridgeSource = readFileSync(new URL('../src/runtime-bridge.js', import.meta.url), 'utf8')
const nativeInputSource = readFileSync(new URL('../src/native-input.js', import.meta.url), 'utf8')
const composerSource = readFileSync(new URL('../src/agent-client/composer.js', import.meta.url), 'utf8')
const table = JSON.parse(readFileSync(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))

/** Load the built client with the standard no-browser slot harness. */
function client() {
  let plugin
  const registry = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: fn => fn(), useRef: value => ({ current: value }), useMemo: fn => fn(),
    useCallback: fn => fn, useSyncExternalStore: (_subscribe, get) => get(),
  }
  const primitives = new Proxy({}, { get: (_object, key) => key })
  vm.runInNewContext(source, {
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    window: { addEventListener() {}, removeEventListener() {}, __ModuleLoader__: { load: definition => { plugin = definition.factory(name => name === 'react' ? react : primitives) } } },
    AbortController, AbortSignal, URLSearchParams, setInterval: () => 0, clearInterval() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    document: { createElement: () => ({ remove() {}, dataset: {} }), head: { append() {} }, addEventListener() {}, removeEventListener() {}, documentElement: { classList: { toggle() {}, remove() {} } } },
  })
  const ctx = {
    provide(name, value) { this[name] = value }, get(name) { return this[name] },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    remote: { $host: { isLoopback: true } }, workspaces: {},
    slots: {
      entries: () => [], subscribe: () => () => {},
      inject: (_name, callback) => { const result = callback(); if (result?.next) for (const _ of result) {} },
      register: (options, component) => { registry.push({ options, component }); return () => {} },
    },
    inject: (_names, callback) => callback(ctx), effect: callback => callback(),
  }
  plugin.apply(ctx)
  return { registry, entryById: id => registry.find(row => row.options.id === id) }
}

/** Pinned upstream `formatQuoteText`: one Markdown blockquote prefix per line. */
const formatQuoteText = text => text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')

/** Minimal `SessionInput.insertQuote` stand-in keeping `DraftSnapshot.quotes` coordinates. */
function fakeComposer(typed = '请解释这段实现') {
  const state = { phase: 'plain', draft: typed, quotes: [] }
  const inputActions = {
    insertQuote(text, summary) {
      if (state.phase !== 'plain' || typeof text !== 'string' || !text.trim()) return false
      const encoded = formatQuoteText(text)
      const offset = state.draft.length ? state.draft.length + 2 : 0
      if (offset) state.draft += '\n\n'
      state.draft += encoded
      const quote = { offset, length: encoded.length, text, summary }
      quote.removal = { label: '移除引用', onRemove: () => { state.quotes = state.quotes.filter(row => row !== quote) } }
      state.quotes.push(quote)
      return true
    },
  }
  return { state, inputActions }
}

/** Pinned upstream `serializeDraftPrompt`: quote spans become Markdown blockquotes. */
function serializePrompt(state) {
  const tokens = []
  const pushText = text => {
    if (!text) return
    const last = tokens.at(-1)
    if (last?.kind === 'text') last.text += text
    else tokens.push({ kind: 'text', text })
  }
  let cursor = 0
  for (const quote of [...state.quotes].sort((a, b) => a.offset - b.offset)) {
    pushText(state.draft.slice(cursor, quote.offset))
    tokens.push({ kind: 'quote', text: quote.text })
    cursor = quote.offset + quote.length
  }
  pushText(state.draft.slice(cursor))
  return tokens.map((token, index) => token.kind === 'quote'
    ? (tokens[index - 1]?.kind === 'quote' ? '\n\n' : '') + formatQuoteText(token.text)
    : token.text).join('').trim()
}

/** Execute the real `RuntimeBridge.prompt` to capture the Host `controller.prompt` content. */
async function promptWithText(text) {
  const match = /async prompt\(sessionId, requestId, payload\) \{([\s\S]*?)\n  \}\n  async publishStreams/.exec(bridgeSource)
  assert.ok(match, 'runtime bridge prompt contract')
  const prompt = vm.runInNewContext('(async function prompt(sessionId, requestId, payload) {' + match[1] + '\n})', {})
  const calls = []
  const controller = { prompt: async request => { calls.push(request); return { accepted: true } } }
  const accepted = await prompt.call({ service: () => controller, stop: { signal: undefined } }, 'session-1', 'request-1', { text })
  assert.deepEqual(accepted, { accepted: true })
  assert.equal(calls.length, 1)
  return calls[0]
}

function find(node, predicate) {
  if (node == null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) { const found = find(child, predicate); if (found) return found }
  return undefined
}

const MESSAGE = '第一段：引用回复会把整条消息带进输入框。\n第二段：发送时作为上下文一起提交。'
const TIME = new Date(2026, 11, 21, 17, 35).getTime()

test('quote reply registers one assistant action and inserts the whole message as composer context', () => {
  const { entryById } = client()
  const entry = entryById('kode-quote-reply')
  assert.ok(entry, 'quote reply slot entry is registered')
  assert.equal(entry.options.name, 'conversation.chat.assistant-actions')
  assert.equal(entry.options.order, 5)

  const { state, inputActions } = fakeComposer()
  const tree = entry.component({ text: MESSAGE, time: TIME, messageId: 'message-42', inputActions })
  const button = find(tree, node => node.type === 'button' && node.props['data-kode-quote-reply'])
  assert.ok(button, 'reply button is rendered')
  assert.equal(button.props.className, 'kode-quote-reply-action')
  assert.equal(button.props['aria-label'], '引用回复')
  assert.equal(tree.props.label, '引用回复')
  assert.equal(tree.props.side, 'bottom')
  const svg = find(tree, node => node.type === 'svg')
  assert.ok(svg, 'quote reply renders an inline SVG icon')
  assert.equal(svg.props['aria-hidden'], true)
  assert.equal(svg.props['data-icon'], 'kode-quote-reply')
  assert.equal(svg.props.viewBox, '0 0 16 16')
  assert.equal(svg.props.fill, 'none')
  assert.equal(svg.props.stroke, 'currentColor')
  assert.equal(svg.props.strokeWidth, 1)
  assert.equal(svg.props.strokeLinecap, 'round')
  assert.equal(svg.props.strokeLinejoin, 'round')
  assert.equal(svg.children.length, 2, 'outline opening quotation mark uses two symmetric closed contours')
  for (const path of svg.children) {
    assert.equal(path.type, 'path')
    assert.equal(path.props.vectorEffect, 'non-scaling-stroke')
    assert.ok(path.props.d.endsWith('Z'), 'each quotation glyph contour is closed')
  }
  assert.match(source, /\[data-clock=end\] \.kode-quote-reply-action>svg\{width:calc\(17px \+ var\(--dsh-content-font-delta,0px\)\);height:calc\(17px \+ var\(--dsh-content-font-delta,0px\)\)\}/)

  button.props.onClick()
  assert.equal(state.quotes.length, 1, 'click inserts one quote into the composer')
  const quote = state.quotes[0]
  assert.equal(quote.text, MESSAGE, 'exact message text, not the summary, is sent')
  assert.equal(quote.summary.label, '引用回复')
  assert.equal(quote.summary.title, '引用消息')
  assert.match(quote.summary.detail, /17:35/)
  assert.match(quote.summary.detail, /message-42/)
  assert.match(quote.summary.body, /第一段：引用回复会把整条消息带进输入框/)
  assert.match(quote.summary.body, /第二段：发送时作为上下文一起提交/)
  assert.ok(Array.from(quote.summary.body).length <= 161, 'summary is bounded')
  assert.equal(typeof quote.removal.onRemove, 'function', 'quote is cancelable')
  assert.match(state.draft, /^> 第一段/m, 'composer shows a Markdown quote block')
})

test('long messages keep the composer preview bounded while the full text is quoted', () => {
  const { entryById } = client()
  const { state, inputActions } = fakeComposer()
  const long = 'x'.repeat(1000) + '\n' + 'y'.repeat(1000)
  const tree = entryById('kode-quote-reply').component({ text: long, time: TIME, messageId: 'message-long', inputActions })
  find(tree, node => node.type === 'button' && node.props['data-kode-quote-reply']).props.onClick()
  const quote = state.quotes[0]
  assert.equal(quote.text, long)
  assert.equal(Array.from(quote.summary.body).length, 161)
  assert.ok(quote.summary.body.endsWith('…'))
  assert.ok(!quote.summary.body.includes('\n'), 'preview stays on one line')
  assert.ok(state.draft.length > 2000, 'full text remains in the quote')
})

test('send carries the quoted message as Markdown in the Host prompt content', async () => {
  const { entryById } = client()
  const { state, inputActions } = fakeComposer()
  const tree = entryById('kode-quote-reply').component({ text: MESSAGE, time: TIME, messageId: 'message-42', inputActions })
  find(tree, node => node.type === 'button' && node.props['data-kode-quote-reply']).props.onClick()
  const text = serializePrompt(state)
  assert.match(text, /^> 第一段：引用回复会把整条消息带进输入框。\n> 第二段：发送时作为上下文一起提交。/m)
  assert.match(text, /请解释这段实现/)

  const request = await promptWithText(text)
  assert.equal(request.sessionId, 'session-1')
  assert.equal(request.requestId, 'request-1')
  assert.equal(request.mode, 'queue')
  assert.deepEqual(JSON.parse(JSON.stringify(request.content)), [{ type: 'text', text }], 'prompt content carries the quoted context')
  assert.match(request.content[0].text, /^> 第一段/m)
  // The engine forwards text content blocks verbatim into the model input.
  assert.match(nativeInputSource, /if \(part\.type === 'text'\)/)
  assert.match(nativeInputSource, /text: codex \? codexQuestionReply\(message\.source,part\.text\) : part\.text/)
  assert.match(composerSource, /keyboard\.snapshot\?\.quotes\?\.length/, 'Kode composer wrapper preserves upstream quote drafts')
})

test('cancelling the quote removes it from the composer and the next prompt', async () => {
  const { entryById } = client()
  const { state, inputActions } = fakeComposer('只发这一句')
  const render = () => entryById('kode-quote-reply').component({ text: MESSAGE, time: TIME, messageId: 'message-42', inputActions })
  find(render(), node => node.type === 'button' && node.props['data-kode-quote-reply']).props.onClick()
  state.quotes[0].removal.onRemove()
  assert.equal(state.quotes.length, 0, 'cancel clears the quote state')
  assert.ok(find(render(), node => node.type === 'button' && node.props['data-kode-quote-reply']), 'action stays available after cancel')
  const text = serializePrompt({ ...state, draft: '只发这一句' })
  assert.equal(text, '只发这一句')
  const request = await promptWithText(text)
  assert.deepEqual(JSON.parse(JSON.stringify(request.content)), [{ type: 'text', text: '只发这一句' }])
  assert.ok(!request.content[0].text.includes('> 第一段'))
})

test('quote reply is inert without text, input actions, or a finalized message id', () => {
  const { entryById } = client()
  const { state, inputActions } = fakeComposer()
  const action = entryById('kode-quote-reply').component
  assert.equal(action({ text: '', time: TIME, messageId: 'message-42', inputActions }), null)
  assert.equal(action({ text: MESSAGE, time: TIME, messageId: 'message-42' }), null)
  assert.equal(action({ text: '  \n ', time: TIME, messageId: 'message-42', inputActions }), null)
  assert.equal(state.quotes.length, 0)
  state.phase = 'sending'
  assert.equal(inputActions.insertQuote(MESSAGE), false, 'upstream rejects a busy composer')
})

test('generated Chat renderer exposes text/time to action slots without changing the action row', () => {
  // build-chat.js is the source of truth for the generated client.
  assert.match(buildChatSource, /renderSlot\("conversation\.chat\.assistant-actions", \{ messageId, text: quoteReplyText, time: closing\.time \}\)/)
  assert.match(chatSource, /renderSlot\("conversation\.chat\.assistant-actions", \{ messageId, text: quoteReplyText, time: closing\.time \}\)/)
  assert.match(chatSource, /const quoteReplyText = assistantText\(closing\.blocks\);/)
  assert.match(chatSource, /text: quoteReplyText,/)
  assert.match(chatSource, /function MessageIconActions\(\{ text, time, clock, onBranch, branchUnavailable = false, className, extraActions, usageAction, t \}\)/)
  // Copy, branch, timestamp, extra actions and usage pill keep their contracts.
  assert.match(chatSource, /label: copied \? t\("copied"\) : t\("copy"\)/)
  assert.match(chatSource, /_deepseek_ai_dsh_client_ui_primitives\.IconCopyOutlineRegular/)
  assert.match(chatSource, /label: branchUnavailable \? t\("message\.branchUnavailable"\) : t\("message\.branch"\)/)
  assert.match(chatSource, /children: formatMessageClock\(time, t, day\)/)
  assert.match(chatSource, /extraActions: assistantActions,/)
  assert.match(chatSource, /"conversation\.chat\.assistant-actions": \{\n\s+kind: "list",\n\s+scope: "session"/)
  assert.match(chatSource, /\.xzv4MW_actions\{height:calc\(28px \+ var\(--dsh-content-font-delta,0px\)\);align-items:center;gap:8px;display:flex\}/)
  assert.match(chatSource, /@media \(hover:hover\)\{\[data-actions-reveal=hover\] \.xzv4MW_actions/)
})

test('quote reply copy is available in all eight client languages', () => {
  for (const key of ['引用回复', '引用消息']) {
    const row = table.messages[key]
    assert.ok(row, `${key} has a dictionary row`)
    for (const language of table.$languages.filter(id => id !== table.$source)) {
      assert.equal(typeof row[language], 'string', `${key} has ${language} copy`)
      assert.ok(row[language].trim().length > 0)
    }
  }
})
