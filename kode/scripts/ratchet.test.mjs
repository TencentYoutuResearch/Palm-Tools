import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, maxLines, rustTestEvidence } from './ratchet.mjs';

const production = 'kode/src/worker.mjs';
const evidence = 'kode/test/worker.test.mjs';
const rustProduction = 'kode/crates/kode-sync-server/src/mobile_setup.rs';
const rustSiblingTests = 'kode/crates/kode-sync-server/src/mobile_setup_tests.rs';
const rustInlineTests = 'kode/crates/kode-bridge/src/hosted_sessions.rs';
const entry = {
  id: 'worker-retry', title: 'Worker retries once', source_pr: 224, severity: 'high',
  applies_to: ['kode/src/**'], verified_by: [evidence],
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kode-ratchet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'kode/test'), { recursive: true });
  writeFileSync(join(directory, evidence), '');
  return directory;
}

function write(directory, path, content = '') {
  const file = join(directory, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A `--unified=0` git diff hunk, as consumed by the ratchet CLI. */
function diff(path, added) {
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +2,${added.length} @@\n`
    + added.map(line => `+${line}\n`).join('');
}

test('validates evidence files and reports paths matching invariant globs', t => {
  const directory = fixture(t);
  assert.deepEqual(evaluate([entry], { directory, paths: [production] }), {
    ok: true, total: 1, matched: [{ id: entry.id, paths: [production] }], errors: [], warnings: [],
  });
  for (const verified_by of [[], ['../outside'], ['kode/test'], ['kode/test/missing.test.mjs']]) {
    assert.equal(evaluate([{ ...entry, verified_by }], { directory }).ok, false);
  }
  assert.equal(evaluate([entry, entry], { directory }).ok, false);
});

test('strict mode gates production bug fixes without touched evidence', t => {
  const directory = fixture(t);
  const options = { directory, titles: ['fix(worker): retry'], paths: [production] };
  assert.match(evaluate([entry], options).warnings[0], /without updating/);
  assert.equal(evaluate([entry], options).ok, true);
  assert.equal(evaluate([entry], { ...options, strict: true }).ok, false);
  assert.equal(evaluate([entry], { ...options, strict: true, paths: [production, evidence] }).ok, true);
  assert.equal(evaluate([entry], { ...options, strict: true, paths: [production, 'kode/test/deleted.test.mjs'] }).ok, false);
  assert.equal(evaluate([entry], { ...options, strict: true, titles: ['feat: add worker'] }).ok, true);
  assert.equal(evaluate([entry], { ...options, strict: true, titles: ['refactor(worker)!: consolidate'] }).ok, false);
});

test('recognizes Rust sibling test modules and inline #[cfg(test)] tests, for fix and refactor', t => {
  const directory = fixture(t);
  write(directory, rustProduction);
  write(directory, rustSiblingTests, '#[tokio::test]\nasync fn setup_requests_are_scoped() {}\n');
  write(directory, rustInlineTests, '#[cfg(test)]\nmod tests { #[tokio::test] async fn dispatch() {} }\n');
  const inlineAttribute = diff(rustInlineTests, ['    #[tokio::test]', '    async fn dispatch_check_binds_durable_receipt_after_restart_once() {}']);
  const inlineModule = diff(rustInlineTests, ['#[cfg(test)]', 'mod tests {', '}']);
  for (const title of ['fix(kode): recover interrupted dispatch bindings', 'refactor(bridge)!: consolidate dispatch']) {
    const options = { directory, titles: [title], strict: true };
    assert.equal(evaluate([entry], { ...options, paths: [rustProduction] }).ok, false);
    assert.equal(evaluate([entry], { ...options, paths: [rustProduction, rustSiblingTests] }).ok, true);
    assert.equal(evaluate([entry], { ...options, paths: [rustProduction, rustInlineTests], diff: inlineAttribute }).ok, true);
    assert.equal(evaluate([entry], { ...options, paths: [rustProduction, rustInlineTests], diff: inlineModule }).ok, true);
  }
});

test('only added Rust test items in present, changed kode/ files count as evidence', t => {
  const directory = fixture(t);
  write(directory, rustProduction);
  write(directory, rustInlineTests);
  const options = { directory, titles: ['fix(kode): recover dispatch'], strict: true, paths: [rustProduction, rustInlineTests] };
  const rejects = [
    diff(rustInlineTests, ['// #[test] is only a comment', 'pub fn dispatch() {}']),
    diff(rustInlineTests, ['#[cfg(test)]']), // no test module and no test function
    diff(rustInlineTests, ['mod tests {']), // production module without cfg(test)
    diff('src/outside_kode.rs', ['#[test]', 'fn outside() {}']),
    diff('kode/crates/kode-bridge/src/deleted.rs', ['#[test]', 'fn deleted() {}']),
  ];
  for (const candidate of rejects) assert.equal(evaluate([entry], { ...options, diff: candidate }).ok, false, candidate);
  assert.equal(evaluate([entry], { ...options, diff: diff(rustInlineTests, ['#[test]', 'fn dispatch() {}']),
    paths: [rustProduction] }).ok, false, 'test code in a file outside the diff');
  assert.equal(rustTestEvidence(diff(rustInlineTests, ['#[cfg(test)] use crate::fixtures;'])).size, 0);
});

const adapter = 'kode/integrations/dsh/src/codex-session.js';
const cliContract = 'kode/integrations/dsh/test/codex-session-cli-contract.test.js';
const adapterUnitTest = 'kode/integrations/dsh/test/codex-session.test.js';

test('a native Agent adapter change must bring its real CLI contract test, whatever the title', t => {
  const directory = fixture(t);
  for (const path of [adapter, cliContract, adapterUnitTest]) write(directory, path);
  const options = { directory, paths: [adapter], titles: ['feat(dsh): adjust the Codex adapter'] };
  const reported = evaluate([entry], options);
  assert.equal(reported.ok, true);
  assert.match(reported.warnings[0], /codex-session\.js changed without a real CLI contract test/);
  const strict = { ...options, strict: true };
  assert.equal(evaluate([entry], strict).ok, false);
  assert.equal(evaluate([entry], { ...strict, paths: [adapter, adapterUnitTest] }).ok, false,
    'a fixture-based unit test repeats the author\'s belief about the CLI and does not count');
  assert.equal(evaluate([entry], { ...strict, paths: [adapter, cliContract] }).ok, true);
  assert.equal(evaluate([entry], { ...strict, paths: [adapter, 'kode/integrations/dsh/test/other.cli-contract.test.js'] }).ok, false,
    'a contract test missing from the checkout proves nothing');
  assert.deepEqual(evaluate([entry], { ...strict, paths: [adapterUnitTest, 'kode/integrations/dsh/src/unrelated.js'] }).warnings, [],
    'changes elsewhere are not held to the Codex contract');
});

/** A disposable git repo with the real CLI, so --base/--title and the diff range are covered. */
function cliFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kode-ratchet-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, 'kode/scripts/ratchet.mjs');
  const git = (...args) => execGit(directory, args);
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(fileURLToPath(new URL('./ratchet.mjs', import.meta.url)), script);
  write(directory, 'kode/testing/invariants.json', JSON.stringify([{
    id: 'cli-fixture', title: 'CLI fixture', source_pr: 1, severity: 'low',
    applies_to: ['kode/src/**'], verified_by: ['kode/test/fixture.test.mjs'],
  }]));
  write(directory, 'kode/test/fixture.test.mjs');
  write(directory, production, 'export const retry = 0;\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base: fixture');
  const base = git('rev-parse', 'HEAD').trim();
  return { directory, script, base, git };
}

function execGit(directory, args) {
  const result = spawnSync('git', [
    '-c', 'user.name=Ratchet Fixture', '-c', 'user.email=ratchet@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: directory, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function ratchet(script, title) {
  return spawnSync(process.execPath, [script, '--strict', '--base', 'HEAD^', '--title', title], { encoding: 'utf8' });
}

test('strict CLI accepts #308-shaped Rust evidence and still rejects production-only fixes', t => {
  const { directory, script, base, git } = cliFixture(t);
  const productionChange = { [rustProduction]: 'pub fn mobile_setup() { /* changed */ }\n' };
  const siblingTests = { [rustSiblingTests]: '#[tokio::test]\nasync fn setup_requests_are_scoped() {}\n' };
  const inlineTests = { [rustInlineTests]: 'pub fn dispatch() {}\n\n#[cfg(test)]\nmod tests {\n    #[tokio::test]\n    async fn dispatch_check_binds_durable_receipt_after_restart_once() {}\n}\n' };
  const inlineWithoutTests = { [rustInlineTests]: 'pub fn dispatch() {}\n' };
  const scenarios = [
    ['fix(kode): recover interrupted dispatch bindings', { ...productionChange, ...siblingTests }, 0],
    ['fix(kode): recover interrupted dispatch bindings', { ...productionChange, ...inlineTests }, 0],
    ['fix(kode): recover interrupted dispatch bindings', productionChange, 1],
    ['fix(kode): recover interrupted dispatch bindings', { ...productionChange, ...inlineWithoutTests }, 1],
    ['refactor(bridge): consolidate dispatch', { ...productionChange, ...siblingTests }, 0],
    ['refactor(bridge)!: consolidate dispatch', { ...productionChange, ...inlineTests }, 0],
    ['refactor(bridge): consolidate dispatch', productionChange, 1],
    ['feat(kode): add dispatch', productionChange, 0],
  ];
  for (const [title, files, expected] of scenarios) {
    git('reset', '--hard', '-q', base);
    for (const [path, content] of Object.entries(files)) write(directory, path, content);
    git('add', '-A');
    git('commit', '-qm', 'change: fixture');
    const result = ratchet(script, title);
    assert.equal(result.status, expected, `${title}: ${result.stdout}${result.stderr}`);
    if (expected === 1) assert.match(result.stderr, /without updating a test, contract, or the invariant ledger/);
  }
});

test('strict CLI refuses an adapter change that leaves its real CLI contract test untouched', t => {
  const { directory, script, base, git } = cliFixture(t);
  const scenarios = [
    [[adapter], 1],
    [[adapter, adapterUnitTest], 1],
    [[adapter, cliContract], 0],
    [[cliContract], 0],
  ];
  for (const [changed, expected] of scenarios) {
    git('reset', '--hard', '-q', base);
    for (const path of changed) write(directory, path, '// changed\n');
    git('add', '-A');
    git('commit', '-qm', 'change: fixture');
    const result = ratchet(script, 'feat(dsh): adjust the Codex adapter');
    assert.equal(result.status, expected, `${changed.join(' + ')}: ${result.stdout}${result.stderr}`);
    if (expected === 1) assert.match(result.stderr, /without a real CLI contract test/);
  }
});

test('strict ratchet rejects bypasses of session tools and liveness', t => {
  const directory = fixture(t);
  for (const [path, source] of [
    ['kode/integrations/dsh/src/bot-tools.js', 'admin.call(TASKS, args)'],
    ['kode/integrations/dsh/src/bot-tools.js', "admin.call('/workbench/watches')"],
    ['kode/crates/kode-bridge/src/messaging/worktrees.rs', 'dto["cold_stamp"]'],
    ['kode/integrations/dsh/src/session-notifications.js', 'row.cold_stamp'],
  ]) {
    write(directory, path, source);
    const result = evaluate([entry], { directory, strict: true });
    assert.ok(result.errors.some(error => error.includes(path)));
    write(directory, path);
    assert.equal(evaluate([entry], { directory, strict: true }).ok, true);
  }
});

test('maxLines rejects growth for every hotspot including an unterminated final line', t => {
  const directory = fixture(t);
  assert.equal(Object.keys(maxLines).length, 6);
  for (const [path, ceiling] of Object.entries(maxLines)) {
    write(directory, path, 'line\r\n'.repeat(ceiling));
    assert.deepEqual(evaluate([entry], { directory }).errors, []);
    write(directory, path, 'line\n'.repeat(ceiling) + 'extra');
    assert.ok(evaluate([entry], { directory }).errors.some(error =>
      error.includes(path) && error.includes('maxLines')));
    write(directory, path, '');
  }
});
