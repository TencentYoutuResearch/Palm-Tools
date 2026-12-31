import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/agent-client/activity-center.js', import.meta.url), 'utf8')
const functions = ['activityCollabCopy', 'UnifiedActivityCard'].map(name =>
  source.match(new RegExp('  function ' + name + '\\([\\s\\S]*?\\n  }'))[0])
const card = vm.runInNewContext(functions.join('\n') + '\nUnifiedActivityCard', {
  h: (tag, props, ...children) => ({ tag, props, children: children.filter(Boolean) }),
  useState: value => [value, () => {}], kodeT: text => text, Button: 'button',
})

test('collaboration cards show the task or session once and keep details last', () => {
  const render = (title, data) => card({
    item: { kind: 'collab', title, excerpt: 'Result', data: { collab_kind: 'dispatch', ...data } },
    openSession() {},
  }).children
  const rows = render('Build', { bot_name: 'Partner', target_session_id: '7' })
  assert.equal(rows.find(row => row.tag === 'strong').children[0], 'Build')
  assert.equal(rows.find(row => row.tag === 'p').children[0], 'Result')
  assert.equal(rows.at(-1).children.map(button => button.children[0]).join('|'), '查看会话|和 PA 讨论|···')
  assert.equal(render('dispatch', { session_title: 'Release' })[1].children[0], 'Release')
  for (const title of ['dispatch', '已派单', 'Result', '']) {
    const sparse = render(title, {})
    assert.equal(sparse.some(row => row.tag === 'strong'), false)
    assert.equal(sparse.at(-1).children.length, 1)
  }
})
