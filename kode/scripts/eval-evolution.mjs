import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const day = 86_400_000
const digestReasons = ['submitted', 'model_empty', 'sanitized_empty', 'parent_already_proposed',
  'quota_exceeded', 'cooldown', 'out_of_energy', 'disabled', 'policy_off', 'not_child_report']
const recallReasons = ['injected', 'empty_hits', 'filtered_threshold', 'filtered_topic']
const fraction = (part, total) => total ? part / total : 0

function read(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function json(text) {
  try { return JSON.parse(text) } catch { return null }
}

function notes(dir) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  return entries.flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return notes(path)
    if (!entry.isFile() || !entry.name.endsWith('.md')) return []
    const header = read(path).match(/^\uFEFF?---\r?\n([\s\S]*?)^---[ \t]*\r?$/m)
    if (!header || header.index !== 0) return []
    const fields = Object.fromEntries([...header[1].matchAll(/^([\w]+):[ \t]*([^\r\n]*)/gm)]
      .map(([, name, value]) => [name, value.trim()]))
    if (!fields.id) return []
    const block = /^verified_by:[ \t]*\r?\n[ \t]*-[ \t]+\S/m.test(header[1])
    const inline = /^\[\s*[^\s\]]/.test(fields.verified_by ?? '')
    return [{
      id: fields.id.replace(/^['"]|['"]$/g, ''),
      verified: block || inline,
      hostLocal: fields.host_local === 'true',
      recallCount: Number(fields.recall_count ?? fields.recall_count_30d) || 0,
    }]
  })
}

const lockfiles = new Set(['Cargo.lock', 'pnpm-lock.yaml', 'package-lock.json', 'pubspec.lock'])

function gitHotspots(repo, start, now, includeGenerated) {
  if (!repo) return []
  let log
  try {
    log = execFileSync('git', ['--no-pager', 'log', '--no-show-signature', '--no-color',
      '--no-renames', `--since-as-filter=@${Math.floor(start / 1000)}`,
      '--format=%x00%x00%ct%x00%s', '--name-only', '-z', '--',
    ], { cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch { return [] }
  const counts = new Map()
  for (const match of log.matchAll(/\0\0(\d+)\0([^\0]*)\0([\s\S]*?)(?=\0\0\d+\0|$)/g)) {
    const [, ts, subject, paths] = match
    if (Number(ts) * 1000 < start || Number(ts) * 1000 > now || !/^(?:Bug-|fix\()/i.test(subject)) continue
    for (const path of new Set(paths.replace(/^\0?\n/, '').split('\0').filter(Boolean))) {
      if (!includeGenerated && (/(?:^|\/)locale\/table\/[^/]+$/.test(path) || lockfiles.has(basename(path)))) continue
      counts.set(path, (counts.get(path) ?? 0) + 1)
    }
  }
  return [...counts].map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
}

export function evaluate(options = {}, now = Date.now()) {
  const days = Number(options.days ?? 7)
  if (!Number.isFinite(days) || days <= 0 || days * day > 8.64e15) throw new Error('--days must be positive')
  const start = now - days * day
  const root = join(homedir(), '.kode-memory')
  const auto_digest = { total: 0, ...Object.fromEntries(digestReasons.map(key => [key, 0])), avg_latency_ms: 0, est_tokens: 0 }
  const auto_recall = { total: 0, ...Object.fromEntries(recallReasons.map(key => [key, 0])) }
  const recallCounts = new Map()
  let latency = 0
  let latencySamples = 0
  let approved = 0
  let rejected = 0
  for (const line of read(options.metrics ?? join(root, '.kode', 'metrics.jsonl')).split(/\r?\n/)) {
    const row = json(line)
    if (!Number.isFinite(row?.ts)) continue
    const timestamp = row.ts * 1000
    if (timestamp > now) continue
    if (row.kind === 'recall' && timestamp >= now - 30 * day && Array.isArray(row.hit_ids)) {
      for (const id of new Set(row.hit_ids)) recallCounts.set(id, (recallCounts.get(id) ?? 0) + 1)
    }
    if (timestamp < start) continue
    if (row.kind === 'auto_digest') {
      auto_digest.total++
      const reason = ['bot_disabled', 'memory_disabled'].includes(row.reason) ? 'disabled' : row.reason
      if (digestReasons.includes(reason)) auto_digest[reason]++
      if (Number.isFinite(row.latency_ms) && row.latency_ms >= 0) {
        latency += row.latency_ms
        latencySamples++
      }
      if (Number.isFinite(row.est_tokens) && row.est_tokens >= 0) auto_digest.est_tokens += row.est_tokens
    } else if (row.kind === 'auto_recall') {
      auto_recall.total++
      const reason = row.injected === true || row.injected_count > 0 ? 'injected' : row.reason
      if (recallReasons.includes(reason)) auto_recall[reason]++
    } else if (['approve', 'edit_then_approve'].includes(row.kind)) approved++
    else if (['reject', 'blacklist'].includes(row.kind)) rejected++
  }
  auto_digest.avg_latency_ms = fraction(latency, latencySamples)
  const facts = notes(options['facts-dir'] ?? join(root, 'vault', 'facts'))
  const pending = notes(options['pending-dir'] ?? join(root, 'vault', 'pending'))
  const unverified = facts.filter(fact => !fact.verified && Math.max(fact.recallCount, recallCounts.get(fact.id) ?? 0) >= 3)
  const memory = {
    facts_total: facts.length, with_verified_by: facts.filter(fact => fact.verified).length,
    high_recall_unverified: unverified.length, pending_total: pending.length,
    host_local_count: facts.filter(fact => fact.hostLocal).length,
    approved, rejected, approval_rate: fraction(approved, approved + rejected),
    rejection_rate: fraction(rejected, approved + rejected),
  }
  const roleInput = options['roles-json'] ? json(read(options['roles-json'])) : null
  const roles = Array.isArray(roleInput) ? roleInput : Array.isArray(roleInput?.roles) ? roleInput.roles : []
  const roleFields = ['role_key', 'agent', 'model', 'repo_slug', 'total_runs', 'completed', 'blocked_or_failed',
    'active', 'rework_count', 'avg_duration_ms', 'median_duration_ms', 'success_rate', 'last_outcome',
    'last_updated_ms', 'health_status']
  const degraded = roles.filter(role => role?.health_status === 'degraded')
    .map(role => Object.fromEntries(roleFields.filter(field => Object.hasOwn(role, field)).map(field => [field, role[field]])))
  const git_hotspots = gitHotspots(options.repo, start, now, options['include-generated'])
  const proposals = []
  const propose = (severity, code, evidence, recommended_action) => proposals.push({ severity, code, evidence, recommended_action })
  if (auto_digest.sanitized_empty) propose('medium', 'digest_sanitized_empty', auto_digest.sanitized_empty,
    'Review redaction patterns and add allowlisted regression fixtures.')
  if (auto_digest.total >= 5 && fraction(auto_digest.model_empty, auto_digest.total) > 0.7) {
    propose('medium', 'digest_model_empty', { count: auto_digest.model_empty, total: auto_digest.total },
      'Review the signal in child reports and the digest prompt.')
  }
  if (auto_recall.total >= 10 && fraction(auto_recall.empty_hits, auto_recall.total) > 0.6) {
    propose('medium', 'recall_empty_hits', { count: auto_recall.empty_hits, total: auto_recall.total },
      'Check partner workspace binding and memory scope mapping.')
  }
  for (const role of degraded) propose('high', 'role_degraded', role,
    'Evaluate the role model and prompt or switch to a healthy fallback.')
  for (const fact of unverified) propose('medium', 'memory_unverified', { id: fact.id, recall_count: Math.max(fact.recallCount, recallCounts.get(fact.id) ?? 0) },
    'Link a regression test or walkthrough checkpoint in verified_by.')
  for (const hotspot of git_hotspots.filter(item => item.count >= 2)) {
    propose('low', 'git_defect_hotspot', hotspot, 'Define the invariant and add a regression checkpoint.')
  }
  return { days, auto_digest, auto_recall, memory, role_health: { total: roles.length, degraded }, git_hotspots, proposals }
}

export function markdown(report) {
  const lines = ['# Evolution evaluation', '', `Window: ${report.days} days`]
  for (const [title, values] of [['Auto Digest', report.auto_digest], ['Auto Recall', report.auto_recall], ['Memory quality', report.memory]]) {
    lines.push('', `## ${title}`, '', ...Object.entries(values).map(([key, value]) => `- ${key}: ${value}`))
  }
  for (const [title, rows] of [['Role health', report.role_health.degraded], ['Git defect hotspots', report.git_hotspots]]) {
    lines.push('', `## ${title}`, '', ...(rows.length ? rows.map(row => `- ${JSON.stringify(row)}`) : ['None']))
  }
  lines.push('', '## Proposals', '', ...(report.proposals.length ? report.proposals.map(item =>
    `- **${item.severity} · ${item.code}** — ${item.recommended_action} Evidence: ${JSON.stringify(item.evidence)}`) : ['None']))
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({
      options: {
        ...Object.fromEntries(['metrics', 'facts-dir', 'pending-dir', 'roles-json', 'repo', 'days', 'format']
          .map(key => [key, { type: 'string' }])),
        'include-generated': { type: 'boolean' },
      },
    })
    const format = values.format ?? 'markdown'
    if (!['json', 'markdown'].includes(format)) throw new Error('--format must be json or markdown')
    const report = evaluate(values)
    console.log(format === 'json' ? JSON.stringify(report, null, 2) : markdown(report))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
