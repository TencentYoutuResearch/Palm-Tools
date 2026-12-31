import { readSection } from '../scripts/client-section.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const source = readSection('pa-cockpit.js')
const split = read('src/agent-client/composer-attachments.js').match(/function splitPaUserMessage[^]+?\n  }/)[0]
const display = read('src/agent-client/internal-messages.js').match(/function paDisplayInput[^]+?\n  }/)[0]
const rail = display + source.slice(source.indexOf('function paRailItems'), source.indexOf('function KodePaPage'))
const user = text => ({ kind: 'user', text })

test('PA uses the chat export and isolates private previews from main history', () => {
  assert.match(read('packages/chat/client.js'), /exports.TurnNavigator = TurnNavigator/)
  const { PaTurnRail } = runInNewContext(split + rail + '({ PaTurnRail })', {
    splitAttachmentText: text => ({ text, attachments: [] }),
    useMemo: fn => fn(), useState: n => [n], useRef: () => ({}), useEffect: () => {},
    require: name => { assert.equal(name, '@kode/dsh-chat'); return { TurnNavigator: 'rail' } },
    h: (type, props, child) => child || props,
    matchMedia: () => ({ matches: false }),
  })
  const box = top => ({ getBoundingClientRect: () => ({ top }) })
  let jump
  const scrollRef = { current: { ...box(100), scrollTop: 20,
    querySelectorAll: () => [box(104), box(504)], scrollTo: options => { jump = options } } }
  for (const turns of [[], [user('one'), { kind: 'assistant' }]]) assert.equal(PaTurnRail({ turns }), null)
  const main = PaTurnRail({ turns: [user('one'), user('[PA delivery audit] hidden'), { kind: 'relay' }, { kind: 'notice' }, user('two\nlines')], scrollRef })
  assert.equal(main.items.length, 2)
  assert.equal(main.items[1].prompt, 'Turn 2')
  assert.equal(main.items[1].response, 'two lines')
  main.onNavigate(main.items[1])
  assert.equal(jump.top, 400)
  assert.equal(jump.behavior, 'smooth')
  const privateMedia = new Map([['secret', { name: 'photo.png' }]])
  const privateRail = PaTurnRail({ turns: [user('private'), user('Attached file: secret')], privateMedia })
  assert.equal(privateRail.items[1].response, 'photo.png')
  assert.equal(privateRail.items[0].response, 'private')
})

test('active mark follows prompt crossings and a short final response', () => {
  const visible = runInNewContext(rail + 'paVisibleTurn', {})
  const scroll = { scrollTop: 0, clientHeight: 500, scrollHeight: 900, getBoundingClientRect: () => ({ top: 100 }) }
  const anchors = [124, 324, 820].map(y => ({ getBoundingClientRect: () => ({ top: y - scroll.scrollTop }) }))
  for (const [offset, turn] of [[0, 1], [200, 2], [400, 3], [150, 1]]) {
    scroll.scrollTop = offset
    assert.equal(visible(scroll, anchors), turn)
  }
})
