import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planVerification, rustEnvironment } from './verify.mjs';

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
    ['cargo', 'check', '-p', 'kode-relay'],
    ['npm', 'test'],
    ['npm', 'test'],
    ['cargo', 'test', '--lib', '-p', 'kode-relay', '--', '--test-threads=1'],
    ['pnpm', 'build'],
  ]);
  assert.deepEqual(planVerification(paths, 'e2e', crateName)[0].args, ['run', 'walkthrough']);
  assert.equal(planVerification(['README.md'], 'all', crateName).length, 0);
});

test('plans PR check script unit tests when their sources change', () => {
  assert.deepEqual(planVerification(['kode/scripts/check-bare-cjk.mjs'], 'auto').map(check => check.args), [
    ['--test', 'scripts/check-pr-local-validation.test.mjs', 'scripts/check-bare-cjk.test.mjs'],
  ]);
  assert.equal(planVerification(['kode/scripts/check-pr-local-validation.test.mjs'], 'auto').length, 1);
  assert.equal(planVerification(['kode/scripts/bare-cjk-allowlist.json'], 'auto').length, 0);
});

test('isolates runtime configuration without mutating the parent environment', () => {
  const env = {
    KODE_GUI_RUNTIME: 'desktop', KODE_SPECOPS_BIN: '/mock/specops',
    KODE_WORKBENCH_CONNECTION: 'mock', PATH: '/mock/bin',
  };
  assert.deepEqual(rustEnvironment(env), { KODE_WORKBENCH_CONNECTION: '', PATH: '/mock/bin' });
  assert.equal(env.KODE_WORKBENCH_CONNECTION, 'mock');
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
    'lint', 'lint', 'unit', 'unit', 'unit', 'contract', 'integration', 'e2e', 'formal',
  ]);
  assert.deepEqual(planVerification(paths, 'formal')[0].args, ['--test', 'formal/checker/*.test.mjs']);
  assert.deepEqual(planVerification(paths, 'contract')[0].args, ['--test', 'contracts/validate.test.mjs']);
  assert.deepEqual(planVerification(['kode/scripts/ratchet.mjs'], 'auto').map(check => check.tier), ['lint', 'unit']);
  assert.ok(planVerification(paths, 'auto').filter(check => check.cwd.startsWith('kode/apps')).every(check => check.environment === 'rust'));
});
