import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const dsh = 'kode/integrations/dsh'
const bridge = 'kode/crates/kode-bridge/src'
const mockTests = ['relay-child-nav', 'subagents-pill'].map(name => `${dsh}/test/${name}.test.js`)
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const baselinePath = fileURLToPath(new URL('./single-source-guard-baseline.json', import.meta.url))
const rules = [
  ['archive-state', path => path.startsWith(`${dsh}/`) || path.endsWith('/workbench_state.rs'),
    /\barchivedSessionIds\b/g],
  ['local-node', path => path.startsWith(`${bridge}/messaging/`),
    /==\s*hub\s*\.\s*node_id\s*\(\s*\)|\bhub\s*\.\s*node_id\s*\(\s*\)\s*==/g],
  ['tree-write', path => path.startsWith(`${bridge}/`),
    /\bsession_tree\s*::\s*(?:link|linked_value)\s*\(|\bsave_documents?\s*\(\s*(?:[\w:]*session_tree\s*::\s*DOCUMENT|"session-tree")|\bedits\.push\s*\(\s*\(\s*\w*session_tree\s*::\s*DOCUMENT/g],
  ['tree-write', path => path === `${bridge}/messaging/session_tree.rs`,
    /\blinked_value\s*\(|\bsave_document\s*\(\s*DOCUMENT|\bedits\.push\s*\(\s*\(\s*DOCUMENT/g],
  ['bare-open', path => path.startsWith(`${dsh}/`),
    /\buiWorkspace\s*(?:\?\.|\.)\s*openSession\s*(?:\?\.)?\s*\(/g],
  ['push-only-mock', path => mockTests.includes(path),
    /\bopenSession\s*[:=]\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*(?:\{\s*(?:return\s+)?)?\w+\s*\.\s*push\s*\(/g],
]

function inspect(path, source) {
  return rules.flatMap(([rule, applies, pattern]) => applies(path)
    ? Array.from(source.matchAll(pattern), match => {
      const start = source.lastIndexOf('\n', match.index - 1) + 1
      const end = source.indexOf('\n', match.index + match[0].length)
      const context = source.slice(start, end < 0 ? undefined : end).trim().replace(/\s+/g, ' ')
      return `${rule}: ${context}`
    })
    : []).sort()
}

function scan() {
  const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    `${dsh}/src`, `${dsh}/packages`, bridge, 'kode/crates/kode-engine/src/workbench_state.rs', ...mockTests)
  const found = {}
  for (const path of [...new Set(files.split('\0').filter(Boolean))].sort()) {
    if (!/\.(?:rs|[cm]?[jt]sx?)$/.test(path) || !existsSync(join(root, path))) continue
    const matches = inspect(path, readFileSync(join(root, path), 'utf8'))
    if (matches.length) found[path] = matches
  }
  return found
}

function additions(current, previous) {
  const added = []
  for (const [path, matches] of Object.entries(current)) {
    const remaining = [...(previous[path] ?? [])]
    for (const match of matches) {
      const index = remaining.indexOf(match)
      if (index === -1) added.push(`${path}: ${match}`)
      else remaining.splice(index, 1)
    }
  }
  return added
}

test('single-source violations match the shrinking baseline', () => {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const current = scan()
  assert.deepEqual(additions(current, baseline), [], 'new single-source violations')
  assert.deepEqual(additions(baseline, current), [], 'remove obsolete baseline entries')
  const base = process.env.KODE_GUARD_BASE
  if (base) {
    const path = relative(root, baselinePath)
    const existsAtBase = git('ls-tree', '--name-only', base, '--', path).trim()
    if (existsAtBase) {
      const previous = JSON.parse(git('show', `${base}:${path}`))
      assert.deepEqual(additions(baseline, previous), [], 'the baseline may only shrink')
    }
  }
})

test('guard detects prohibited paths and counts duplicate matches', () => {
  const source = `${dsh}/src/agent-client/example.js`
  assert.equal(inspect(source, 'state["archivedSessionIds"]; uiWorkspace?.openSession(id)').length, 2)
  assert.equal(inspect(`${bridge}/messaging/example.rs`, 'x == hub.node_id(); store.save_document("session-tree", 0, row);').length, 2)
  assert.equal(inspect(mockTests[0], 'openSession: async (id) => { calls.push(id) }').length, 1)
  const key = inspect(source, 'state.archivedSessionIds')
  assert.equal(additions({ [source]: [...key, ...key] }, { [source]: key }).length, 1)
})
