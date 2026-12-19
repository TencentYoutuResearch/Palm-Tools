import { execFileSync } from 'node:child_process'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, matchesGlob } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const git = (...args) => execFileSync('git', args, {
  cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
const manifestURL = new URL('./walkthrough/coverage-manifest.json', import.meta.url)
const sourceRoots = /^(?:kode\/apps\/(?:shell-electron|gui)\/|kode\/integrations\/dsh\/src\/|kode\/crates\/(?:kode-engine|kode-bridge|kode-memory)\/src\/|kode\/deploy\/embed\.js$)/
const noise = /(?:^|\/)(?:tests?|fixtures?|docs?|locale|dist|node_modules)(?:\/|$)|(?:^|[/_.-])tests?\.[^/]+$|\.(?:md|mdx|snap|lock)$/i
const byScore = (a, b) => b.score - a.score || (a.path ?? a.id).localeCompare(b.path ?? b.id)

export function analyze(commits, manifest) {
  const files = new Map()
  for (const { sha, subject, changes } of commits) {
    const fix = /^(?:fix|revert|patch|hotfix)(?:\b|\()/i.test(subject) || /\b(?:fix|patch|hotfix)(?:\([^)]*\))?:/i.test(subject)
    const feature = /^(?:feat|feature)(?:\b|\()/i.test(subject)
    for (const { path, status } of new Map(changes.map(change => [change.path, change])).values()) {
      if (!sourceRoots.test(path) || noise.test(path)) continue
      const addedSurface = status === 'A' && /(?:\.(?:svelte|mjs|js|tsx?|rs)$)/.test(path)
      const row = files.get(path) ?? { path, changes: 0, fixes: 0, features: 0, additions: 0, commits: [] }
      row.changes++
      row.fixes += Number(fix)
      row.features += Number(feature)
      row.additions += Number(addedSurface)
      row.commits.push({ sha, subject })
      files.set(path, row)
    }
  }
  const unmapped_hotspots = []
  const groups = new Map()
  for (const row of files.values()) {
    if (!row.features && !row.additions && row.fixes < 2 && row.changes < 3) continue
    row.score = row.changes + row.features * 2 + row.additions * 3 + row.fixes * (row.fixes >= 2 ? 5 : 2)
    const mapped = manifest.checkpoints.filter(entry => entry.source_globs.some(glob => matchesGlob(row.path, glob)))
    if (!mapped.length) unmapped_hotspots.push(row)
    for (const { id, title } of mapped) {
      const group = groups.get(id) ?? { id, title, score: 0, files: [], commits: [] }
      group.score += row.score
      group.files.push(row)
      group.commits = [...new Map([...group.commits, ...row.commits].map(commit => [commit.sha, commit])).values()]
      groups.set(id, group)
    }
  }
  const checkpoint_reinforcements = [...groups.values()].map(group => ({ ...group, files: group.files.sort(byScore) })).sort(byScore)
  return { status: unmapped_hotspots.length || checkpoint_reinforcements.length ? 'review' : 'clean',
    scanned_commits: commits.length, relevant_files: files.size,
    unmapped_hotspots: unmapped_hotspots.sort(byScore), checkpoint_reinforcements }
}

function main() {
  const { values } = parseArgs({ options: {
    range: { type: 'string' }, 'from-tag': { type: 'string' }, 'to-tag': { type: 'string' },
    since: { type: 'string' }, output: { type: 'string' },
  } })
  const manifest = JSON.parse(readFileSync(manifestURL, 'utf8'))
  if (values.range && (values['from-tag'] || values['to-tag'])) throw new Error('Choose --range or tag endpoints')
  const range = values.range ?? `${values['from-tag'] ?? manifest.baseline_commit}..${values['to-tag'] ?? 'HEAD'}`
  const match = /^([^\.][^\s]*)\.\.([^\.\s][^\s]*)$/.exec(range)
  if (!match || match[1].includes('..')) throw new Error('Expected a two-dot Git range')
  const resolve = rev => git('rev-parse', '--verify', '--end-of-options', rev + '^{commit}').trim()
  const resolvedRange = resolve(match[1]) + '..' + resolve(match[2])
  const raw = git('log', '--no-merges', '--format=%H%x00%s', '-z', ...(values.since ? ['--since=' + values.since] : []), resolvedRange, '--')
  const records = raw ? raw.slice(0, -1).split('\0') : []
  const commits = []
  for (let i = 0; i < records.length; i += 2) {
    const sha = records[i]
    const changes = git('diff-tree', '--root', '--no-commit-id', '--name-status', '--no-renames', '-r', '-z', sha, '--')
      .split('\0').slice(0, -1)
    const pairs = []
    for (let j = 0; j < changes.length; j += 2) pairs.push({ status: changes[j], path: changes[j + 1] })
    commits.push({ sha, subject: records[i + 1], changes: pairs })
  }
  const output = JSON.stringify({ range, since: values.since ?? null, ...analyze(commits, manifest) }, null, 2) + '\n'
  if (values.output) {
    mkdirSync(dirname(values.output), { recursive: true })
    writeFileSync(values.output, output)
    console.log('Walkthrough delta:', values.output)
  } else process.stdout.write(output)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
