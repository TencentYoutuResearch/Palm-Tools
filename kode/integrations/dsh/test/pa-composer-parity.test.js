import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const client = await readAgentClientSource()
const helpers = client.slice(client.indexOf('// Composer Enter/IME contract'), client.indexOf('var directoryBindingCache'))
const pa = readSection('pa-cockpit.js')
const remote = await readFile(new URL('../src/agent-client/remote-device-conversation.js', import.meta.url), 'utf8')
const table = JSON.parse(await readFile(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))

// The Client sections are classic-script snippets; importing the slice keeps
// the source-contract test on the real code without a React runtime or a vm.
const guardMod = await import('data:text/javascript;base64,' + Buffer.from(helpers + `
export { composerEnterGuard, composerShouldSubmitOnEnter, COMPOSER_COMPOSITION_SETTLE_MS }
`).toString('base64'))

// The PA cockpit is a classic-script @include section. Importing just the
// section (see test/pa-cockpit.test.js) keeps the pure request/catalog helpers
// testable without a React runtime.
const mod = await import('data:text/javascript;base64,' + Buffer.from(pa + `
export { buildPaMessageRequest, buildPaRuntimeUpdateRequest, buildPaModelSwitchRequest,
  resolvePaModelOptions, resolvePaEffortOptions, PA_STYLES }
`).toString('base64'))

test('composer Enter guard keeps IME candidate confirmation out of the send path', async () => {
  const guard = guardMod.composerEnterGuard()
  const submit = event => guardMod.composerShouldSubmitOnEnter(event, guard)

  assert.equal(submit({ key: 'Enter' }), true)
  assert.equal(submit({ key: 'Enter', ctrlKey: true }), true, 'Ctrl/Cmd+Enter is the accelerated send')
  assert.equal(submit({ key: 'a' }), false)
  assert.equal(submit({ key: 'Enter', shiftKey: true }), false, 'Shift+Enter reaches the textarea as a newline')
  assert.equal(submit({ key: 'Enter', altKey: true }), false)
  assert.equal(submit({ key: 'Enter', ctrlKey: true, metaKey: true }), false)
  assert.equal(submit({ key: 'Enter', repeat: true }), false)
  assert.equal(submit({ key: 'Enter', getModifierState: flag => flag === 'AltGraph' }), false)

  assert.equal(submit({ key: 'Enter', isComposing: true }), false)
  assert.equal(submit({ key: 'Enter', keyCode: 229 }), false, 'legacy IME keyCode 229')
  assert.equal(submit({ key: 'Enter', nativeEvent: { isComposing: true } }), false)
  assert.equal(submit({ key: 'Enter', shiftKey: true, isComposing: true }), false)

  const attrs = new Set()
  const target = {
    setAttribute: name => attrs.add(name),
    removeAttribute: name => attrs.delete(name),
    hasAttribute: name => attrs.has(name),
  }
  guard.onCompositionStart({ currentTarget: target })
  assert.equal(submit({ key: 'Enter', currentTarget: target }), false, 'compositionstart arms the guard')
  assert.ok(attrs.has('data-composer-composing'))
  guard.onCompositionEnd({ currentTarget: target })
  assert.equal(submit({ key: 'Enter', currentTarget: target }), false, 'Safari sends a late keydown after compositionend')
  assert.ok(!attrs.has('data-composer-composing'))
  await new Promise(resolve => setTimeout(resolve, guardMod.COMPOSER_COMPOSITION_SETTLE_MS + 5))
  assert.equal(submit({ key: 'Enter', currentTarget: target }), true, 'plain Enter submits once composition settles')
})

test('PA composer wires the shared guard, composition events and the multiline contract', () => {
  assert.match(pa, /onCompositionStart: composition\.onCompositionStart/)
  assert.match(pa, /onCompositionEnd: composition\.onCompositionEnd/)
  assert.match(pa, /if \(!composerShouldSubmitOnEnter\(event, composition\)\) return/)
  assert.match(pa, /if \(mentionOpen && !composition\.isComposing\(event\)\)/)
  assert.doesNotMatch(pa, /!event\.isComposing\) \{\s*event\.preventDefault\(\)/)
  assert.doesNotMatch(pa, /kode-pa-comp-hint|Enter 发送 · Shift/)
  assert.match(pa, /h\(UserMessageBubble, [^\n]+h\(PaQuotedBody, \{ text: split.text \}\)/, 'preserve multiline text in the DSH bubble')
  assert.match(pa, /h\(AttachmentPreviews,[\s\S]{0,350}h\(FileTypeIcon,[\s\S]{0,200}h\(UserMessageBubble,/)
  assert.equal((pa.match(/h\(PaRuntimeMenu,/g) || []).length, 2)
  assert.equal((pa.match(/h\(PaPlusMenu,/g) || []).length, 1)
  assert.doesNotMatch(pa, /conversation\.input\.attachments/)
  for (const key of ['无痕中', '退出无痕', '退出无痕会话并返回主线（临时记录将被清除）', '当前为无痕会话 · 不参与记忆提炼与活动记录，退出后自动清除']) {
    for (const lang of ['en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) assert.ok(table.messages[key]?.[lang])
  }
  assert.match(pa, /Math\.min\(180, Math\.max\(44, el\.scrollHeight\)\)/, 'multiline auto-height')
  assert.match(remote, /onCompositionStart: composition\.onCompositionStart/, 'remote textarea reuses the same guard')
  assert.match(remote, /composerShouldSubmitOnEnter\(event, composition\)/)
})

test('PA message and runtime requests carry effort and preserve typed newlines', () => {
  const text = '  第一行\n第二行  '
  const message = mod.buildPaMessageRequest({
    text,
    clientMsgId: 'msg-1',
    model: 'claude-sonnet-4-6',
    backendKey: 'dsh:claude',
    reasoningEffort: 'high',
  })
  assert.equal(message.text, '第一行\n第二行', 'internal newlines survive trimming')
  assert.equal(message.reasoning_effort, 'high')
  assert.equal(message.model, 'claude-sonnet-4-6')
  assert.equal(message.backend_key, 'dsh:claude')
  assert.equal('reasoning_effort' in mod.buildPaMessageRequest({ text, clientMsgId: 'msg-2' }), false)

  assert.deepEqual(mod.buildPaRuntimeUpdateRequest({ backendKey: 'dsh:claude', reasoningEffort: ' medium ' }), {
    backend_key: 'dsh:claude', reasoning_effort: 'medium',
  })
  assert.deepEqual(mod.buildPaRuntimeUpdateRequest({ reasoningEffort: 'high' }), { reasoning_effort: 'high' })
  assert.deepEqual(mod.buildPaModelSwitchRequest('42', 'claude-sonnet-4-6', 'high'), {
    session_id: 42, kind: 'model', payload: { model: 'claude-sonnet-4-6', reasoning_effort: 'high' },
  })
  assert.deepEqual(mod.buildPaModelSwitchRequest('42', 'claude-sonnet-4-6'), {
    session_id: 42, kind: 'model', payload: { model: 'claude-sonnet-4-6' },
  })
})

test('PA effort chip resolves advertised tiers from the model catalog', () => {
  const catalog = mod.resolvePaModelOptions({
    models: [
      { id: 'claude-sonnet-4-6', name: 'Sonnet', reasoningEfforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultReasoningEffort: 'medium' },
      { id: 'gemini-neon', name: 'Neon', reasoningEfforts: [] },
    ],
  }, '')
  assert.deepEqual(catalog.current, catalog.options[0].id)
  const efforts = mod.resolvePaEffortOptions(catalog, '')
  assert.deepEqual(efforts.options, [{ id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }])
  assert.equal(efforts.current, 'medium', 'provider default comes from the advertised tier')
  assert.equal(mod.resolvePaEffortOptions(catalog, 'high').current, 'high')
  assert.equal(mod.resolvePaEffortOptions(catalog, 'xhigh').current, 'medium', 'unadvertised tiers are never invented')
  const empty = mod.resolvePaEffortOptions(mod.resolvePaModelOptions({ models: [{ id: 'gemini-neon' }] }, ''), 'high')
  assert.deepEqual(empty.options, [])
  assert.equal(empty.current, '')
  assert.match(pa, /'data-pa-runtime': 'effort'/)
  assert.match(pa, /'aria-label': kodeT\('推理强度'\)/)
  assert.ok(table.messages['推理强度']?.en, 'effort chip reuses the DSH i18n copy')
})
