import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { evaluate } from './eval-evolution.mjs'

const cli = fileURLToPath(new URL('./eval-evolution.mjs', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kode-evolution-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const options = Object.fromEntries(['facts-dir', 'pending-dir', 'metrics', 'roles-json', 'repo']
    .map(key => [key, join(root, key)]))
  const run = (format, ...flags) => execFileSync(process.execPath, [cli, ...Object.entries(options)
    .flatMap(([key, value]) => ['--' + key, value]), '--format', format, ...flags], { encoding: 'utf8' })
  return { root, options, run }
}

test('missing inputs yield empty reports without creating paths', t => {
  const { root, run } = fixture(t)
  const report = JSON.parse(run('json'))
  assert.equal(report.days, 7)
  assert.equal(report.auto_digest.total, 0)
  assert.equal(report.auto_recall.total, 0)
  assert.equal(report.memory.facts_total, 0)
  assert.deepEqual(report.role_health, { total: 0, degraded: [] })
  assert.deepEqual(report.proposals, [])
  assert.match(run('markdown'), /## Proposals\n\nNone/)
  assert.deepEqual(readdirSync(root), [])
})

test('aggregates both funnels, memory coverage, and defects with all proposal triggers', t => {
  const { options, run } = fixture(t)
  const ts = Math.floor(Date.now() / 1000)
  const rows = []
  const event = (kind, fields = {}) => rows.push({ ts, kind, ...fields })
  const digest = ['submitted', 'sanitized_empty', 'parent_already_proposed', 'quota_exceeded',
    'cooldown', 'out_of_energy', 'bot_disabled', 'policy_off', 'not_child_report']
  for (const reason of [...digest, ...Array(22).fill('model_empty')]) {
    event('auto_digest', { reason, latency_ms: 10, est_tokens: 5 })
  }
  for (const reason of ['filtered_threshold', 'filtered_topic', ...Array(8).fill('empty_hits')]) event('auto_recall', { reason })
  event('auto_recall', { injected: true })
  event('auto_recall', { reason: 'empty_hits', ts: ts - 8 * 86400 })
  for (const kind of ['approve', 'edit_then_approve', 'reject', 'blacklist']) event(kind)
  for (let i = 0; i < 3; i++) event('recall', { hit_ids: ['fact-a', 'fact-a'], ts: ts - 8 * 86400 })
  writeFileSync(options.metrics, rows.map(row => JSON.stringify(row)).join('\n') + '\n{broken')
  mkdirSync(options['facts-dir'])
  mkdirSync(options['pending-dir'])
  const note = (dir, id, fields) => writeFileSync(join(dir, id + '.md'), `---\nid: ${id}\n${fields}\n---\nprivate body\n`)
  note(options['facts-dir'], 'fact-a', 'verified_by: []\nhost_local: true')
  note(options['facts-dir'], 'fact-b', 'verified_by:\n- tests/example.rs\nrecall_count: 12')
  note(options['pending-dir'], 'pending', '')
  writeFileSync(options['roles-json'], JSON.stringify([{ role_key: 'review', health_status: 'degraded', success_rate: 0.5, detail: 'secret' }]))
  mkdirSync(options.repo)
  const git = (...args) => execFileSync('git', args, { cwd: options.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init')
  const generated = ['locale/table/TABLE.md', 'nested/locale/table/messages.json',
    'nested/Cargo.lock', 'pnpm-lock.yaml', 'nested/package-lock.json', 'pubspec.lock']
  for (const path of ['locale/table', 'nested/locale/table']) mkdirSync(join(options.repo, path), { recursive: true })
  for (const subject of ['Bug-1 Repair', 'fix(widget): repair', 'feat: unrelated']) {
    writeFileSync(join(options.repo, 'widget file.js'), subject)
    for (const path of generated) writeFileSync(join(options.repo, path), subject)
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', subject)
  }
  const inputs = [options.metrics, options['roles-json'], join(options.repo, '.git', 'index'),
    join(options['facts-dir'], 'fact-a.md'), join(options['pending-dir'], 'pending.md')]
  const before = inputs.map(path => readFileSync(path))
  const report = JSON.parse(run('json'))
  assert.deepEqual(report.auto_digest, {
    total: 31, ...Object.fromEntries(digest.map(reason => [reason === 'bot_disabled' ? 'disabled' : reason, 1])),
    model_empty: 22, avg_latency_ms: 10, est_tokens: 155,
  })
  assert.deepEqual(report.auto_recall, { total: 11, injected: 1, empty_hits: 8, filtered_threshold: 1, filtered_topic: 1 })
  assert.deepEqual(report.memory, { facts_total: 2, with_verified_by: 1, high_recall_unverified: 1,
    pending_total: 1, host_local_count: 1, approved: 2, rejected: 2, approval_rate: 0.5, rejection_rate: 0.5 })
  assert.deepEqual(report.git_hotspots, [{ path: 'widget file.js', count: 2 }])
  const full = JSON.parse(run('json', '--include-generated'))
  assert.deepEqual(full.git_hotspots.map(item => item.path).sort(), ['widget file.js', ...generated].sort())
  assert.ok(full.git_hotspots.every(item => item.count === 2))
  assert.deepEqual(report.proposals.map(p => p.code), ['digest_sanitized_empty', 'digest_model_empty',
    'recall_empty_hits', 'role_degraded', 'memory_unverified', 'git_defect_hotspot'])
  const md = run('markdown')
  for (const p of report.proposals) assert.match(md, new RegExp(p.code))
  assert.doesNotMatch(md, /private body|secret/)
  assert.deepEqual(inputs.map(path => readFileSync(path)), before)
})

test('minimum samples, strict thresholds, and custom window', t => {
  const { options } = fixture(t)
  const ts = 1_800_000_000
  const rows = [
    ...Array(7).fill({ ts, kind: 'auto_digest', reason: 'model_empty' }),
    ...Array(3).fill({ ts, kind: 'auto_digest', reason: 'submitted' }),
    ...Array(6).fill({ ts, kind: 'auto_recall', reason: 'empty_hits' }),
    ...Array(4).fill({ ts, kind: 'auto_recall', reason: 'injected' }),
    { ts: ts - 2 * 86400, kind: 'auto_digest', reason: 'sanitized_empty' },
  ]
  writeFileSync(options.metrics, rows.map(row => JSON.stringify(row)).join('\n'))
  assert.deepEqual(evaluate({ ...options, days: 1 }, ts * 1000).proposals, [])
  assert.equal(evaluate({ ...options, days: 3 }, ts * 1000).proposals[0].code, 'digest_sanitized_empty')
  writeFileSync(options.metrics, [...rows.slice(0, 4), ...rows.slice(10, 16)]
    .map(row => JSON.stringify(row)).join('\n'))
  assert.deepEqual(evaluate(options, ts * 1000).proposals, [])
})
