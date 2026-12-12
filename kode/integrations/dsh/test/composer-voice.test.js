import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/agent-client/composer.js', import.meta.url), 'utf8')
const component = source.slice(source.indexOf('  function SystemVoiceInput'), source.indexOf('  function SteeringControls'))

function harness({ native } = {}) {
  const hooks = [], timers = new Map(), inserted = []
  let hook, speech, timerId = 0
  const field = new EventTarget()
  field.focus = () => {}
  const document = { activeElement: field, documentElement: { lang: 'en' } }
  const element = (type, props, ...children) => ({ type, props, children })
  const scope = {
    document,
    window: {
      kodeDesktop: native && { dictate: native },
      SpeechRecognition: class {
        constructor() { speech = this }
        start() {}
        stop() { this.stopped = true }
      },
    },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId },
    clearTimeout(id) { timers.delete(id) },
    setInterval() {},
    clearInterval() {},
    h: element,
    React: { createElement: element },
    IconMicrophoneOutlineRegular: 'mic',
    useEffect(fn, deps) {
      const index = hook++
      const previous = hooks[index]
      if (previous && deps.every((value, i) => value === previous.deps[i])) return
      previous?.dispose?.()
      hooks[index] = { deps, dispose: fn() }
    },
    useRef(value) { const index = hook++; return hooks[index] ??= { current: value } },
    useState(value) {
      const index = hook++
      hooks[index] ??= { value }
      return [hooks[index].value, next => {
        hooks[index].value = typeof next === 'function' ? next(hooks[index].value) : next
      }]
    },
  }
  vm.runInNewContext(component, scope)
  const input = {
    captureInsertion: () => inserted.length,
    insertText(text, span) { inserted.push([text, span]); return true },
  }
  return {
    field, inserted, timers,
    get speech() { return speech },
    render() {
      hook = 0
      return scope.SystemVoiceInput({ input, editor: { getRootElement: () => field } })
    },
  }
}
const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal })

test('interim text stays in the capsule and each final segment is inserted once', async () => {
  const ui = harness()
  await ui.render().children[0].props.onClick()
  assert.equal(ui.speech.interimResults, true)
  ui.speech.onresult({ resultIndex: 0, results: [result('hel', false)] })
  assert.match(JSON.stringify(ui.render()), /正在转写.*hel/)
  assert.deepEqual(ui.inserted, [])
  const first = result('hello', true)
  ui.speech.onresult({ resultIndex: 0, results: [first, result(' wor', false)] })
  ui.speech.onresult({ resultIndex: 1, results: [first, result(' world', true)] })
  assert.deepEqual(ui.inserted, [['hello', 0], [' world', 1]])
  await ui.render().children[0].props.onClick()
  assert.equal(ui.speech.stopped, true)
  ui.speech.onend()
  assert.match(JSON.stringify(ui.render()), /听写已结束/)
})

test('native dictation feedback renews on input and closes on blur', async () => {
  let calls = 0
  const ui = harness({ native: async () => { calls++ } })
  await ui.render().children[0].props.onClick()
  assert.equal(calls, 1)
  assert.match(JSON.stringify(ui.render()), /系统听写已激活/)
  const before = [...ui.timers.keys()]
  ui.field.dispatchEvent(new Event('input'))
  assert.notDeepEqual([...ui.timers.keys()], before)
  ui.field.dispatchEvent(new Event('blur'))
  assert.equal(ui.render().children[0].props['aria-pressed'], false)
  assert.match(JSON.stringify(ui.render()), /听写提示已结束/)
})
