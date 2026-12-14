import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('workspace picker keeps associations first when sorting by name, activity or search', async () => {
  const source = await readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
  const state = []
  let slot = 0
  const picker = runInNewContext(source.slice(source.indexOf('  function BotWorkspacePicker'), source.indexOf('  function WorkspaceAccessDetails')) + '\nBotWorkspacePicker', {
    h: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = slot++
      state[index] ??= initial
      return [state[index], value => { state[index] = value }]
    },
    useRef: () => ({}),
    kodeT: (text, data) => text.replace(/\{(\w+)\}/g, (_, key) => data[key]),
    Button: 'button',
    IconFolderCloseRegular: 'folder-icon',
  })
  const options = {
    catalog: [
      { path: '/project10', title: 'Project 10', updatedAt: '2026-12-05T00:00:00Z' },
      { path: '/project2', title: 'Project 2', updatedAt: '2026-12-03T00:00:00Z' },
      { path: '/project1', title: 'Project 1', updatedAt: '2026-12-04T00:00:00Z' },
      { path: '/project3', title: 'Project 3', updatedAt: '2026-12-02T00:00:00Z' },
    ],
    value: ['/project2', '/project10', '/missing'],
    missing: ['/missing'],
  }
  function collect(child) {
    if (Array.isArray(child)) return child.flatMap(collect)
    if (child == null || typeof child === 'boolean') return []
    return typeof child === 'object' ? [child, ...child.children.flatMap(collect)] : [child]
  }
  const render = () => { slot = 0; return collect(picker(options)) }
  const paths = nodes => nodes.filter(row => row?.type === 'label').map(row => row.props.title)
  const initial = render()
  assert.deepEqual(paths(initial), ['/missing', '/project2', '/project10', '/project1', '/project3'])
  assert.ok(initial.includes('已关联 (3)'))
  assert.ok(initial.includes('可添加项目 (2)'))
  assert.ok(initial.includes('目录不存在'))
  initial.find(row => row?.type === 'select').props.onChange({ target: { value: 'activity' } })
  const recent = render()
  assert.deepEqual(paths(recent), ['/project10', '/project2', '/missing', '/project1', '/project3'])
  recent.find(row => row?.type === 'input' && row.props.type === 'search').props.onChange({ target: { value: 'Project' } })
  assert.deepEqual(paths(render()), ['/project10', '/project2', '/project1', '/project3'])
})
