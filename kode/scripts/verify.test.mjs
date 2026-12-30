import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseline, planVerification, rustEnvironment } from './verify.mjs';

const dsh = 'kode/integrations/dsh';
const guardTests = ['test/single-source-guard.test.js', 'test/subsecond-timers.test.js'];

test('maps diff paths to package checks and gates Electron walkthrough', () => {
  const paths = [
    'kode/crates/kode-relay/src/lib.rs',
    'kode/crates/kode-relay/src/agent.rs',
    'kode/apps/gui/src/App.svelte',
    'kode/integrations/dsh/src/index.js',
    'kode/apps/shell-electron/main.mjs',
  ];
  const crateName = (path) => path.split('/').at(-1);
  const checks = planVerification(paths, 'auto', crateName);
  assert.deepEqual(checks.map(({ command, args }) => [command, ...args]), [
    ['pnpm', 'check'],
    ['cargo', 'check', '--locked', '--workspace', '--exclude', 'kode-gui', '--all-features', '--all-targets'],
    ['npm', 'test'],
    ['npm', 'test'],
    ['cargo', 'test', '--lib', '-p', 'kode-relay', '--', '--test-threads=1'],
    ['pnpm', 'build'],
  ]);
  assert.deepEqual(planVerification(paths, 'e2e', crateName)[0].args, ['run', 'walkthrough']);
  assert.equal(planVerification(['README.md'], 'all', crateName).length, 0);
});

test('runs both cross-package guards once for each affected package and skips docs', () => {
  const plan = paths => planVerification(paths, 'auto', () => 'kode-relay');
  const guards = paths => plan(paths).flatMap(check => check.guards ?? []);
  const areas = [
    'kode/crates/kode-relay/src/lib.rs',
    `${dsh}/src/index.js`,
    'kode/apps/shell-electron/main.mjs',
    'kode/apps/gui/src/App.svelte',
  ];
  for (const path of areas) assert.deepEqual(guards([path]), guardTests, path);
  assert.deepEqual(guards(areas), guardTests, 'a mixed diff plans the guards once');
  assert.deepEqual(guards(['README.md', 'kode/docs/guide.md', 'kode/docs/arch/desktop-shell.md']), []);
  // A DSH diff runs both guards inside its full npm suite; the other three
  // areas get the targeted node command instead of that whole suite.
  const dshChecks = paths => plan(paths).filter(check => check.cwd === dsh).map(check => [check.command, ...check.args]);
  assert.deepEqual(dshChecks([`${dsh}/src/index.js`]), [['npm', 'test']]);
  assert.deepEqual(dshChecks([...areas.slice(0, 1), ...areas.slice(2)]), [['node', '--test', ...guardTests]]);
  assert.ok(plan(areas).filter(check => check.guards).every(check => check.environment === 'rust'));
  assert.deepEqual(planVerification(areas, 'lint', () => 'kode-relay').flatMap(check => check.guards ?? []), []);
});

test('plans PR check script unit tests when their sources change', () => {
  assert.deepEqual(planVerification(['kode/scripts/check-bare-cjk.mjs'], 'auto').map(check => check.args), [
    ['--test', 'scripts/check-pr-local-validation.test.mjs', 'scripts/check-bare-cjk.test.mjs'],
  ]);
  assert.equal(planVerification(['kode/scripts/check-pr-local-validation.test.mjs'], 'auto').length, 1);
  assert.equal(planVerification(['kode/scripts/bare-cjk-allowlist.json'], 'auto').length, 0);
});

test('plans the Linux bundle guards when the bundle or its build files change', () => {
  const checks = planVerification(['kode/deploy/build-remote-memory-bridge.sh', 'kode/deploy/linux-bundle-source.mjs'], 'auto');
  assert.deepEqual(checks.map(({ command, args }) => [command, ...args]), [
    ['node', '--test', 'deploy/linux-bundle-source.test.mjs'],
    ['bash', 'deploy/test_prebuilt_bundles.sh'],
  ]);
  assert.equal(planVerification(['kode/run.sh'], 'auto').length, 0);
});

test('isolates runtime configuration without mutating the parent environment', () => {
  const env = {
    KODE_GUI_RUNTIME: 'desktop', KODE_SPECOPS_BIN: '/mock/specops',
    KODE_WORKBENCH_CONNECTION: 'mock', PATH: '/mock/bin',
  };
  assert.deepEqual(rustEnvironment(env), { KODE_WORKBENCH_CONNECTION: '', PATH: '/mock/bin' });
  assert.equal(env.KODE_WORKBENCH_CONNECTION, 'mock');
});

test('passes the selected diff base to guards even with a stale inherited base', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Verify', '-c', 'user.email=verify@example.com', ...args], { cwd: root });
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'base');
  mkdirSync(join(root, 'kode/apps/gui'), { recursive: true });
  writeFileSync(join(root, 'kode/apps/gui/app.js'), '');
  git('add', 'kode');
  git('commit', '-qm', 'GUI change');
  const script = join(root, 'kode/scripts/verify.mjs');
  mkdirSync(join(root, 'kode/scripts'));
  copyFileSync(fileURLToPath(new URL('./verify.mjs', import.meta.url)), script);
  const dir = join(root, 'kode/integrations/dsh/test');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'single-source-guard.test.js'),
    "if (process.env.KODE_GUARD_BASE !== 'HEAD^') throw Error('wrong base')");
  writeFileSync(join(dir, 'subsecond-timers.test.js'), '');
  const output = execFileSync(process.execPath, [script, '--base', 'HEAD^', '--tier', 'unit', '--json'],
    { encoding: 'utf8', env: { ...process.env, KODE_GUARD_BASE: 'stale' }, stdio: 'pipe' });
  const report = JSON.parse(output);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].status, 0);
  assert.deepEqual(report.checks[0].guards, guardTests);
  assert.deepEqual(report.checks[0].env, { KODE_GUARD_BASE: 'HEAD^' });
});

test('the dry-run plan names the diff base for both guard execution paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-guard-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Verify', '-c', 'user.email=verify@example.com', ...args], { cwd: root });
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'base');
  const script = join(root, 'kode/scripts/verify.mjs');
  mkdirSync(join(root, 'kode/scripts'), { recursive: true });
  copyFileSync(fileURLToPath(new URL('./verify.mjs', import.meta.url)), script);
  const commit = path => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '');
    git('add', path);
    git('commit', '-qm', path);
  };
  // A stale inherited base must not describe the plan any more than the run.
  const plan = () => JSON.parse(execFileSync(process.execPath,
    [script, '--base', 'HEAD^', '--tier', 'unit', '--dry-run', '--json'],
    { cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, KODE_GUARD_BASE: 'stale' } })).checks
    .filter(check => check.guards);
  commit(`${dsh}/src/index.js`);
  assert.deepEqual(plan(), [{
    tier: 'unit', cwd: dsh, command: 'npm', args: ['test'], environment: 'rust',
    guards: guardTests, env: { KODE_GUARD_BASE: 'HEAD^' },
  }]);
  commit('kode/crates/kode-core/src/lib.rs');
  assert.deepEqual(plan(), [{
    tier: 'unit', cwd: dsh, command: 'node', args: ['--test', ...guardTests], environment: 'rust',
    guards: guardTests, env: { KODE_GUARD_BASE: 'HEAD^' },
  }]);
});

test('dry-run emits a committed diff plan as JSON without running it', () => {
  const root = mkdtempSync(join(tmpdir(), 'kode-verify-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    const script = join(root, 'kode/scripts/verify.mjs');
    git('init', '-q');
    git('config', 'user.email', 'verify@example.com');
    git('config', 'user.name', 'Verify test');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'base');
    mkdirSync(join(root, 'kode/scripts'), { recursive: true });
    mkdirSync(join(root, 'kode/apps/shell-electron'), { recursive: true });
    copyFileSync(fileURLToPath(new URL('./verify.mjs', import.meta.url)), script);
    copyFileSync(script, join(root, 'kode/apps/shell-electron/main.mjs'));
    git('add', 'kode');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'changes');
    const result = JSON.parse(execFileSync(process.execPath, [
      script, '--base', 'HEAD^', '--tier', 'e2e', '--dry-run', '--json', '--ratchet',
    ], { cwd: tmpdir(), encoding: 'utf8' }));
    assert.equal(result.base, 'HEAD^');
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.paths, ['kode/apps/shell-electron/main.mjs', 'kode/scripts/verify.mjs']);
    assert.deepEqual(result.checks, [{
      tier: 'e2e', cwd: 'kode/apps/shell-electron', command: 'npm',
      args: ['run', 'walkthrough'], environment: 'rust',
    }, {
      tier: 'ratchet', cwd: 'kode', command: 'node',
      args: ['scripts/ratchet.mjs', '--base', 'HEAD^'], environment: 'inherit',
    }]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.summary.e2e, { planned: 1, passed: 0, failed: 0, duration_ms: 0 });
    assert.equal(result.summary.ratchet.planned, 1);
    assert.deepEqual(result.results, []);

    writeFileSync(join(root, 'kode/scripts/ratchet.mjs'), 'process.exitCode = 7;');
    const executed = spawnSync(process.execPath, [
      script, '--base', 'HEAD^', '--tier', 'formal', '--json', '--ratchet',
    ], { cwd: tmpdir(), encoding: 'utf8' });
    assert.equal(executed.status, 1);
    const report = JSON.parse(executed.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0].tier, 'ratchet');
    assert.equal(report.failures[0].status, 7);
    assert.ok(report.failures[0].duration_ms >= 0);
    assert.equal(report.summary.ratchet.failed, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maps contract, invariant ledger, role evaluation and formal paths to ordered tiers', () => {
  const paths = [
    'kode/formal/checker/execution.test.mjs',
    'kode/scripts/eval-evolution.mjs',
    'kode/testing/invariants.json',
    'kode/scripts/ratchet.test.mjs',
    'kode/contracts/schemas/nodes-list.schema.json',
    'kode/apps/shell-electron/test/walkthrough.mjs',
    'kode/apps/gui/src/App.svelte',
  ];
  assert.deepEqual(planVerification(paths, 'all').map(check => check.tier), [
    'lint', 'lint', 'unit', 'unit', 'unit', 'unit', 'contract', 'integration', 'e2e', 'formal',
  ]);
  assert.deepEqual(planVerification(paths, 'formal')[0].args, ['--test', 'formal/checker/*.test.mjs']);
  assert.deepEqual(planVerification(paths, 'contract')[0].args, ['--test', 'contracts/validate.test.mjs']);
  assert.deepEqual(planVerification(['kode/scripts/ratchet.mjs'], 'auto').map(check => check.tier), ['lint', 'unit']);
  assert.ok(planVerification(paths, 'auto').filter(check => check.cwd.startsWith('kode/apps')).every(check => check.environment === 'rust'));
});

test('plans the workflow guard when a workflow or one of its scripts changes', () => {
  const guard = [['scripts/workflow-guard.mjs'], ['--test', 'scripts/workflow-guard.test.mjs', 'scripts/main-ci-notice.test.mjs']];
  for (const path of ['.github/workflows/ci.yml', 'kode/scripts/workflow-guard.mjs', 'kode/scripts/main-ci-notice.mjs',
    'kode/scripts/workflow-guard.test.mjs', 'kode/scripts/main-ci-notice.test.mjs']) {
    assert.deepEqual(planVerification([path], 'auto').map(check => check.args), guard, path);
  }
  assert.deepEqual(planVerification(['kode/scripts/verify.test.mjs', 'README.md'], 'auto').map(check => check.args),
    [['--test', 'scripts/verify.test.mjs']]);
});

/** A repository on `main` with one commit, and a git runner rooted in it. */
function repository(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kode-baseline-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=Verify test', '-c', 'user.email=verify@example.com',
    '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(directory, 'a.txt'), 'main\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'base');
  return { directory, git };
}

test('baseline reports how far a branch is behind main and the files that would conflict', t => {
  const { directory, git } = repository(t);
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  writeFileSync(join(directory, 'a.txt'), 'feature\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'feature edits a');
  const feature = git('rev-parse', 'HEAD');
  assert.deepEqual(baseline(directory, { main: 'main', fetch: false }),
    { head: feature, main: base, current: true, behindBy: 0, conflicts: [] });

  git('checkout', '-q', 'main');
  writeFileSync(join(directory, 'a.txt'), 'main again\n');
  writeFileSync(join(directory, 'b.txt'), 'added on main\n');
  git('add', 'a.txt', 'b.txt');
  git('commit', '-qm', 'main moves on');
  const moved = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'feature');
  assert.deepEqual(baseline(directory, { main: 'main', fetch: false }),
    { head: feature, main: moved, current: false, behindBy: 1, conflicts: ['a.txt'] });
});

test('--pre-pr refuses a conflicting branch and --pre-merge refuses a PR body validated on an older main', t => {
  const { directory, git } = repository(t);
  mkdirSync(join(directory, 'kode/scripts'), { recursive: true });
  for (const name of ['verify.mjs', 'check-pr-local-validation.mjs', 'ratchet.mjs']) {
    copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(directory, 'kode/scripts', name));
  }
  git('add', 'kode');
  git('commit', '-qm', 'scripts');
  const head = git('rev-parse', 'HEAD');
  const script = join(directory, 'kode/scripts/verify.mjs');
  const body = sha => `## Local validation\n\n- base_sha: \`${sha}\`\n- commands: \`node --test x.test.mjs\`\n- passed: 1\n- failed: 0\n- skipped: 0\n`;
  const gate = (flag, sha) => {
    const file = join(directory, `${flag.slice(2)}.md`);
    writeFileSync(file, body(sha));
    return spawnSync(process.execPath, [script, '--main', 'main', '--no-fetch', '--tier', 'formal', '--json', flag, '--body-file', file],
      { encoding: 'utf8' });
  };

  const stale = gate('--pre-merge', git('rev-parse', 'main~1'));
  assert.equal(stale.status, 1, 'a base behind main stops the merge');
  const report = JSON.parse(stale.stdout);
  assert.equal(report.baseline.ok, true, 'the branch itself contains the current main');
  assert.equal(report.ok, false);
  assert.deepEqual(report.failures.map(failure => failure.tier), ['ratchet']);
  assert.equal(gate('--pre-merge', head).status, 0, 'a body validated on the current main passes');
  assert.equal(gate('--pre-pr', git('rev-parse', 'main~1')).status, 0, 'before the PR the base of the body is not compared');

  git('checkout', '-q', '-b', 'feature');
  writeFileSync(join(directory, 'a.txt'), 'feature\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'feature edits a');
  git('checkout', '-q', 'main');
  writeFileSync(join(directory, 'a.txt'), 'main again\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'main moves on');
  git('checkout', '-q', 'feature');
  const conflict = spawnSync(process.execPath, [script, '--main', 'main', '--no-fetch', '--tier', 'formal', '--json', '--pre-pr'],
    { encoding: 'utf8' });
  assert.equal(conflict.status, 1);
  const conflicting = JSON.parse(conflict.stdout);
  assert.deepEqual(conflicting.baseline.conflicts, ['a.txt']);
  assert.deepEqual(conflicting.checks, [], 'nothing is validated on a tree that cannot merge');
  const merge = spawnSync(process.execPath, [script, '--main', 'main', '--no-fetch', '--tier', 'formal', '--json', '--pre-merge', '--dry-run'],
    { encoding: 'utf8' });
  assert.equal(merge.status, 1, 'a branch behind main is not ready to merge');
  assert.equal(JSON.parse(merge.stdout).baseline.behindBy, 1);
});

test('Rust closure covers lockfiles, GUI, desktop consumers and protocol integration tests', () => {
  const plan = path => planVerification(['kode/' + path], 'auto', dir => dir.split('/').pop());
  for (const path of ['Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml', 'vendor/a.rs', 'crates/removed/a.rs']) {
    assert.deepEqual(plan(path)[0].args, ['check', '--locked', '--workspace', '--exclude', 'kode-gui', '--all-features', '--all-targets']);
  }
  assert.ok(plan('apps/gui/src-tauri/build.rs').some(c => c.args.includes('kode-gui') && c.args.includes('-p') && c.args.includes('--all-features')));
  for (const name of ['kode-cli', 'kode-engine']) {
    const args = plan('crates/' + name + '/src/main.rs').find(c => c.tier === 'unit' && c.command === 'cargo').args;
    if (name === 'kode-cli') assert.ok(!args.includes('--lib'));
    assert.ok(args.includes('kode-cli') && args.includes('kode-cli/desktop-engine') && args.includes('--bins'));
  }
  assert.ok(plan('crates/kode-protocol/src/lib.rs').find(c => c.tier === 'unit' && c.command === 'cargo').args.includes('--tests'));
  assert.deepEqual(rustEnvironment({ KODE_ENGINE_LOG_DIR: 'x', KODE_ENGINE_RESOURCES: 'y' }), { KODE_WORKBENCH_CONNECTION: '' });
});
