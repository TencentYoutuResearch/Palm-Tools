import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const dsh = 'kode/integrations/dsh'
const bridge = 'kode/crates/kode-bridge/src'
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const baselinePath = fileURLToPath(new URL('./single-source-guard-baseline.json', import.meta.url))
// This file holds the guard's own examples, which must not count as violations.
const guard = relative(root, fileURLToPath(import.meta.url))
// The launcher's own test repeats the raw teardown to show why it loses.
const launcherTest = `${dsh}/test/headless-chrome.test.js`
const isDshTest = path => path.startsWith(`${dsh}/test/`) && path.endsWith('.test.js') && path !== guard
// A test must not start or stop Chrome itself: Chrome's helpers outlive the
// browser process and keep writing into its profile, which is what made main
// red with ENOTEMPTY. test/headless-chrome.js owns the whole lifecycle, so the
// rules look for what a hand-written session cannot do without.
const chromeTest = path => isDshTest(path) && path !== launcherTest
const drivesChrome = (path, source) => chromeTest(path) && /['"][^'"]*headless-chrome\.js['"]/.test(source)
// A Chrome that is driven needs a DevTools endpoint, wherever its flags are
// written; a process started with a profile is managed by the test either way.
const startsChrome = source => /--remote-debugging-(?:port|pipe)/.test(source)
  || /\bspawn\s*\(\s*[^;]{0,600}?--user-data-dir=/.test(source)
const rules = [
  ['archive-state', path => path.endsWith('/workbench_state.rs') || (path.startsWith(`${dsh}/`) && !isDshTest(path)),
    /\barchivedSessionIds\b/g],
  ['local-node', path => path.startsWith(`${bridge}/messaging/`),
    /==\s*hub\s*\.\s*node_id\s*\(\s*\)|\bhub\s*\.\s*node_id\s*\(\s*\)\s*==/g],
  ['tree-write', path => path.startsWith(`${bridge}/`),
    /\bsession_tree\s*::\s*(?:link|linked_value)\s*\(|\bsave_documents?\s*\(\s*(?:[\w:]*session_tree\s*::\s*DOCUMENT|"session-tree")|\bedits\.push\s*\(\s*\(\s*\w*session_tree\s*::\s*DOCUMENT/g],
  ['tree-write', path => path === `${bridge}/messaging/session_tree.rs`,
    /\blinked_value\s*\(|\bsave_document\s*\(\s*DOCUMENT|\bedits\.push\s*\(\s*\(\s*DOCUMENT/g],
  ['bare-open', path => path.startsWith(`${dsh}/`) && !isDshTest(path),
    /\buiWorkspace\s*(?:\?\.|\.)\s*openSession\s*(?:\?\.)?\s*\(/g],
  ['push-only-mock', isDshTest,
    /\bopenSession\s*[:=]\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*(?:\{\s*(?:return\s+)?)?\w+\s*\.\s*push\s*\(/g],
  // A test that executes Client source inside `vm` instead of loading the module
  // breaks whenever that source is rearranged. The existing ones may only go.
  ['vm-context', isDshTest,
    /\bvm\s*\.\s*runIn(?:New)?Context\s*\(/g, match => match[0].replace(/\s+/g, '')],
  // An inline-table startup override replaces the user's `kode_sessions` entry.
  // With an HTTP entry Codex refuses the transport and drops the whole configuration.
  ['mailbox-override', path => path.startsWith(`${dsh}/src/`) && !isDshTest(path),
    /\bmcp_servers\s*\.\s*kode_sessions\s*=\s*\{/g],
  ['chrome-spawn', chromeTest, /--remote-debugging-(?:port|pipe)[^\s'"]*/g],
  ['chrome-spawn', chromeTest,
    /\bspawn\s*\(\s*[^;]{0,600}?--user-data-dir=/g],
  // Only the launcher's handle exposes the raw process, so every way of
  // signalling it is one pattern; a child process of another kind is not touched.
  ['chrome-signal', drivesChrome,
    /\b\w+\s*\.\s*proc\b|\b(?:const|let|var)\s*\{\s*[^}]*\bproc\b[^}]*\}/g],
  // The profile that the launcher created is reached under its own name.
  ['chrome-profile-rm', (path, source) => drivesChrome(path, source) && !startsChrome(source),
    /\brm(?:Sync)?\s*\(\s*[\w.]*\b(?:userDataDir|profileDir)\b/g],
  // A test that starts Chrome itself cannot be trusted with any directory removal:
  // the profile may sit inside a fixture directory under any name.
  ['chrome-profile-rm', (path, source) => chromeTest(path) && startsChrome(source),
    /\brm(?:Sync)?\s*\(\s*[\w.]+/g],
]

function inspect(path, source) {
  return rules.flatMap(([rule, applies, pattern, text]) => applies(path, source)
    ? Array.from(source.matchAll(pattern), match => {
      const start = source.lastIndexOf('\n', match.index - 1) + 1
      const end = source.indexOf('\n', match.index + match[0].length)
      const context = text ? text(match) : source.slice(start, end < 0 ? undefined : end).trim().replace(/\s+/g, ' ')
      return `${rule}: ${context}`
    })
    : []).sort()
}

export function scan() {
  const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    `${dsh}/src`, `${dsh}/packages`, `${dsh}/test`, bridge, 'kode/crates/kode-engine/src/workbench_state.rs')
  const found = {}
  for (const path of [...new Set(files.split('\0').filter(Boolean))].sort()) {
    if (path === guard || !/\.(?:rs|[cm]?[jt]sx?)$/.test(path) || !existsSync(join(root, path))) continue
    const matches = inspect(path, readFileSync(join(root, path), 'utf8'))
    if (matches.length) found[path] = matches
  }
  return found
}

function additions(current, previous) {
  const added = []
  for (const [path, matches] of Object.entries(current)) {
    if (!Array.isArray(matches)) continue // `$imported` marks rules; it lists no matches.
    const remaining = [...(previous[path] ?? [])]
    for (const match of matches) {
      const index = remaining.indexOf(match)
      if (index === -1) added.push(`${path}: ${match}`)
      else remaining.splice(index, 1)
    }
  }
  return added
}

const ruleOf = entry => entry.slice(0, entry.indexOf(': '))
const entries = (baseline, file, rulesToKeep) => (baseline[file] ?? []).filter(entry => rulesToKeep.includes(ruleOf(entry)))

/**
 * The baseline may only shrink. A rule that starts to cover more files is the
 * one exception: the pull request that extends it marks the rule under
 * `$imported`, and every entry of that rule must be a match that the base
 * commit already had.
 */
function importedDebt(baseline, base, { repository = root, run = git } = {}) {
  const at = relative(root, baselinePath)
  if (!run('ls-tree', '--name-only', base, '--', at).trim()) return []
  const previous = JSON.parse(run('show', `${base}:${at}`))
  const extended = Object.keys(baseline.$imported ?? {}).filter(rule => !previous.$imported?.[rule])
  const problems = []
  for (const file of Object.keys(baseline).filter(key => key !== '$imported')) {
    const untouched = rules.map(([rule]) => rule).filter(rule => !extended.includes(rule))
    problems.push(...additions({ [file]: entries(baseline, file, untouched) }, { [file]: entries(previous, file, untouched) }))
    const imported = entries(baseline, file, extended)
    if (!imported.length) continue
    if (!run('ls-tree', '--name-only', base, '--', file).trim()) {
      problems.push(`${file}: a file that the base commit does not have cannot import ${ruleOf(imported[0])}`)
      continue
    }
    const atBase = inspect(file, run('show', `${base}:${file}`))
    for (const entry of new Set(imported)) {
      const missing = imported.filter(row => row === entry).length - atBase.filter(row => row === entry).length
      if (missing > 0) problems.push(`${file}: ${entry} is not in the base commit`)
    }
  }
  return problems
}

test('single-source violations match the shrinking baseline', () => {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const current = scan()
  assert.deepEqual(additions(current, baseline), [], 'new single-source violations')
  assert.deepEqual(additions(baseline, current), [], 'remove obsolete baseline entries')
  const base = process.env.KODE_GUARD_BASE
  if (base) assert.deepEqual(importedDebt(baseline, base), [], 'the baseline may only shrink')
})

test('guard detects prohibited paths and counts duplicate matches', () => {
  const source = `${dsh}/src/agent-client/example.js`
  const example = `${dsh}/test/example.test.js`
  assert.equal(inspect(source, 'state["archivedSessionIds"]; uiWorkspace?.openSession(id)').length, 2)
  assert.equal(inspect(`${bridge}/messaging/example.rs`, 'x == hub.node_id(); store.save_document("session-tree", 0, row);').length, 2)
  assert.equal(inspect(`${dsh}/src/example.js`, 'openSession: async (id) => { calls.push(id) }').length, 0, 'the push-only mock rule reads tests only')
  assert.deepEqual(inspect(example, 'openSession: async (id) => { calls.push(id) }'),
    ['push-only-mock: openSession: async (id) => { calls.push(id) }'])
  assert.deepEqual(inspect(example, 'vm.runInNewContext (source, scope)\nvm.runInContext(code, ctx)'),
    ['vm-context: vm.runInContext(', 'vm-context: vm.runInNewContext('])
  assert.equal(inspect(guard, 'vm.runInNewContext(source, scope)').length, 0, 'the guard itself is not scanned')
  const key = inspect(source, 'state.archivedSessionIds')
  assert.equal(additions({ [source]: [...key, ...key] }, { [source]: key }).length, 1)
  const adapter = `${dsh}/src/codex-session.js`
  const clobber = 'mcp_servers.kode_sessions={command="kode-sessions-disabled",enabled=false}'
  assert.deepEqual(inspect(adapter, clobber), ['mailbox-override: mcp_servers.kode_sessions={command="kode-sessions-disabled",enabled=false}'])
  assert.equal(inspect(adapter, "'-c', 'mcp_servers.kode_sessions.enabled=false'").length, 0, 'an override that leaves the user\'s transport in place is allowed')
  assert.equal(inspect(`${dsh}/test/example.test.js`, clobber).length, 0, 'a test may model the override')
})

test('guard keeps tests from starting or stopping Chrome without the shared launcher', () => {
  const example = `${dsh}/test/example.test.js`
  const imports = "import { resolveChrome } from './headless-chrome.js'\n"
  const rawSource = imports + [
    "const chrome = spawn(CHROME_PATH, [",
    "  ...headlessArgs,",
    "  '--remote-debugging-port=0',",
    "  `--user-data-dir=${userDataDir}`,",
    "  'about:blank',",
    "], { stdio: 'pipe' })",
    "try { chrome.kill('SIGKILL') } catch {}",
    "await rm(userDataDir, { recursive: true, force: true })",
  ].join('\n')
  assert.deepEqual(inspect(example, rawSource), [
    'chrome-profile-rm: await rm(userDataDir, { recursive: true, force: true })',
    "chrome-spawn: '--remote-debugging-port=0',",
    "chrome-spawn: const chrome = spawn(CHROME_PATH, [ ...headlessArgs, '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,",
  ])
  // The DevTools endpoint gives a hand-written session away wherever its flags are written.
  assert.deepEqual(inspect(example, imports + "const args = ['--remote-debugging-pipe', `--user-data-dir=${userDataDir}`]\nspawn(CHROME_PATH, args)"),
    ["chrome-spawn: const args = ['--remote-debugging-pipe', `--user-data-dir=${userDataDir}`]"])
  // Every way of signalling the process behind the launcher.
  for (const signal of ["chrome.proc.kill('SIGKILL')", "chrome.proc.kill('SIGTERM')", 'chrome.proc.kill()',
    "process.kill(-chrome.proc.pid, 'SIGKILL')", 'const { proc } = chrome\nproc.kill()']) {
    assert.equal(inspect(example, imports + signal).length, 1, signal)
  }
  // A profile inside a fixture directory is removed with that directory.
  const fixture = "const chrome = spawn(CHROME_PATH, [...headlessArgs, `--user-data-dir=${join(dir, 'chrome-profile')}`])\nawait rm(dir, { recursive: true })"
  assert.deepEqual(inspect(example, fixture), [
    'chrome-profile-rm: await rm(dir, { recursive: true })',
    "chrome-spawn: const chrome = spawn(CHROME_PATH, [...headlessArgs, `--user-data-dir=${join(dir, 'chrome-profile')}`])",
  ])
  // The launcher, another child process and a one-shot dump are left alone.
  assert.deepEqual(inspect(example, imports + "const chrome = await launchHeadlessChrome({ prefix: 'kode-x-' })\nawait chrome.close()\n"), [])
  assert.deepEqual(inspect(example, imports + "child.kill('SIGKILL')\nawait rm(dir, { recursive: true })"), [])
  assert.deepEqual(inspect(example, "execFileSync(chrome, [...headlessArgs, `--user-data-dir=${join(dir, 'chrome-profile')}`, '--dump-dom'])\nawait rm(dir)"), [])
  // The launcher's own test may show the raw teardown.
  assert.deepEqual(inspect(launcherTest, rawSource), [])
})

test('a rule extended to more files may only import matches the base commit already had', t => {
  const repository = mkdtempSync(join(tmpdir(), 'kode-guard-import-'))
  t.after(() => rmSync(repository, { recursive: true, force: true }))
  const run = (...args) => execFileSync('git', ['-c', 'user.name=Guard test', '-c', 'user.email=guard@example.com',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, encoding: 'utf8' })
  const write = (path, text) => {
    mkdirSync(dirname(join(repository, path)), { recursive: true })
    writeFileSync(join(repository, path), text)
  }
  const file = `${dsh}/test/example.test.js`
  const vm = 'vm-context: vm.runInNewContext('
  run('init', '-q', '-b', 'main')
  write(file, 'vm.runInNewContext(source, scope)\n')
  write(relative(root, baselinePath), '{}\n')
  run('add', '.')
  run('commit', '-qm', 'base')
  const base = run('rev-parse', 'HEAD').trim()
  const accept = baseline => importedDebt(JSON.parse(JSON.stringify(baseline)), base, { repository, run })

  assert.deepEqual(accept({ $imported: { 'vm-context': true }, [file]: [vm] }), [], 'a match the base commit already had is imported')
  assert.deepEqual(accept({ $imported: { 'vm-context': true }, [file]: [vm, vm] }),
    [`${file}: ${vm} is not in the base commit`], 'a second occurrence the base commit did not have is refused')
  assert.deepEqual(accept({ [file]: [vm] }), [`${file}: ${vm}`], 'without the mark the rule may not grow')
  const grown = accept({ $imported: { 'vm-context': true }, [file]: [vm], [`${dsh}/src/state.js`]: ['archive-state: registry.archivedSessionIds'] })
  assert.deepEqual(grown, [`${dsh}/src/state.js: archive-state: registry.archivedSessionIds`], 'a rule that was not extended may not grow')
  write(`${dsh}/test/new.test.js`, 'vm.runInNewContext(source, scope)\n')
  run('add', '.')
  run('commit', '-qm', 'new test')
  const fresh = `${dsh}/test/new.test.js`
  assert.deepEqual(accept({ $imported: { 'vm-context': true }, [file]: [vm], [fresh]: [vm] }),
    [`${fresh}: a file that the base commit does not have cannot import vm-context`])
})
