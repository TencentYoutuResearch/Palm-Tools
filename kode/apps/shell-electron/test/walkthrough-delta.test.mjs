import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { matchesGlob } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { analyze } from './walkthrough-delta.mjs'
import { checkpoints } from './walkthrough/registry.mjs'

const manifest = JSON.parse(readFileSync(new URL('./walkthrough/coverage-manifest.json', import.meta.url)))
const view = 'kode/apps/shell-electron/views.mjs'
const added = 'kode/integrations/dsh/src/new-surface.js'
function commit(sha, subject, paths, status = 'M') {
  return { sha, subject, changes: paths.map(path => ({ path, status })) }
}

test('coverage manifest and runtime registry agree in both directions', () => {
  assert.match(manifest.baseline_commit, /^[0-9a-f]{40}$/)
  assert.match(manifest.baseline_tag, /^v\d+\.\d+\.\d+$/)
  const ids = manifest.checkpoints.map(checkpoint => checkpoint.id)
  assert.deepEqual(ids.toSorted(), Object.keys(checkpoints).toSorted())
  for (const entry of manifest.checkpoints) {
    assert.equal(typeof checkpoints[entry.id], 'function')
    assert.ok(entry.title && entry.budget_ms > 0)
    assert.ok(entry.assertions.length && entry.ipc_or_routes.length && entry.source_globs.length)
    for (const glob of entry.source_globs) {
      assert.match(glob, /^kode\/(?:[\w.*-]+\/)*[\w.*-]+$/)
      assert.ok(!glob.includes('..'))
      assert.ok(matchesGlob(glob.replaceAll('**', 'directory/file').replaceAll('*', 'any'), glob), glob)
    }
  }
})

test('filters mobile, website, locale, docs and tests', () => {
  assert.equal(analyze([commit('a', 'feat(gui): visible', [
    'kode/apps/mobile/example.dart', 'kode/apps/site/index.js', 'kode/apps/kode-film/index.js',
    'kode/integrations/dsh/locale/table/zh.json', 'kode/apps/gui/tests/check.ts',
    'kode/crates/kode-bridge/src/messaging/store_tests.rs', 'kode/apps/gui/src/README.md',
  ], 'A')], manifest).relevant_files, 0)
})

test('repeated fixes outrank first appearances and map to all matching checkpoints', () => {
  const report = analyze([
    commit('a', 'fix(electron): attach', [view, view]),
    commit('b', 'Revert "fix(electron): detach"', [view]),
    commit('c', 'feat(dsh): new surface', [added], 'A'),
  ], manifest)
  assert.equal(report.status, 'review')
  assert.deepEqual(report.checkpoint_reinforcements.map(group => group.id), ['desktop-tui', 'modal-occlusion', 'view-restack'])
  const row = report.checkpoint_reinforcements[0].files[0]
  assert.equal(row.changes, 2)
  assert.equal(row.fixes, 2)
  assert.deepEqual(row.commits.map(commit => commit.sha), ['a', 'b'])
  assert.equal(report.unmapped_hotspots[0].path, added)
  assert.ok(row.score > report.unmapped_hotspots[0].score)
})

test('tracks repeated non-conventional churn without promoting a lone refactor', () => {
  const report = analyze([
    commit('1', 'Update DSH', [added, view]),
    commit('2', 'Improve DSH implementation', [added]),
    commit('3', 'Touch DSH again', [added]),
  ], manifest)
  assert.equal(report.unmapped_hotspots[0].changes, 3)
  assert.equal(report.checkpoint_reinforcements.length, 0)
})

test('empty ranges are clean in the analyzer and CLI', () => {
  assert.equal(analyze([], manifest).status, 'clean')
  const report = JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('./walkthrough-delta.mjs', import.meta.url)), '--range', 'HEAD..HEAD',
  ], { encoding: 'utf8' }))
  assert.deepEqual([report.status, report.scanned_commits, report.relevant_files], ['clean', 0, 0])
})

test('partner evolution surfaces map to checkpoints and existing regression evidence', () => {
  const ledger = JSON.parse(readFileSync(new URL('../../../testing/invariants.json', import.meta.url)))
  const ids = new Set(ledger.map(entry => entry.id))
  for (const entry of manifest.checkpoints) {
    for (const id of entry.linked_invariants ?? []) assert.ok(ids.has(id), id)
  }
  const cases = [
    ['kode/integrations/dsh/src/session-search.js', 'cold-start', 'sessions-catalog-budget'],
    ['kode/crates/kode-bridge/src/messaging/memory_routing.rs', 'bot-workspace-picker', 'memory-routing-registered-project'],
    ['kode/crates/kode-bridge/src/messaging/delegation_roles.rs', 'bot-workspace-picker', 'delegation-role-hard-caps'],
  ]
  for (const [path, checkpoint, invariant] of cases) {
    const report = analyze([commit('a', 'feat: partner evolution', [path])], manifest)
    assert.ok(report.checkpoint_reinforcements.some(group => group.id === checkpoint), path)
    assert.ok(manifest.checkpoints.find(entry => entry.id === checkpoint).linked_invariants.includes(invariant))
  }
})
