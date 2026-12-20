import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
    ['node', '--test', 'test'],
    ['npm', 'test'],
    ['cargo', 'test', '--lib', '-p', 'kode-relay', '--', '--test-threads=1'],
    ['pnpm', 'build'],
  ]);
  assert.deepEqual(planVerification(paths, 'e2e', crateName)[0].args, ['run', 'walkthrough']);
  assert.equal(planVerification(['README.md'], 'all', crateName).length, 0);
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
      args: ['run', 'walkthrough'], environment: 'inherit',
    }, {
      tier: 'ratchet', cwd: 'kode', command: 'node',
      args: ['scripts/ratchet.mjs', '--base', 'HEAD^', '--strict'], environment: 'inherit',
    }]);
    assert.deepEqual(result.results, []);
    assert.deepEqual(result.layers.ratchet, { planned: 1, passed: 0, failed: 0, duration_ms: 0 });
    assert.equal(result.ok, true);
    assert.equal(typeof result.duration_ms, 'number');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plans all six tiers in order and auto-selects contracts, ratchet, evaluator, and formal', () => {
  const paths = [
    'kode/contracts/schemas/nodes-list.schema.json', 'kode/testing/invariants.json',
    'kode/scripts/ratchet.test.mjs', 'kode/scripts/eval-evolution.mjs', 'kode/formal/checker/model.test.mjs',
    'kode/apps/gui/src/App.svelte', 'kode/apps/shell-electron/main.mjs',
  ];
  const checks = planVerification(paths, 'all', () => undefined);
  assert.deepEqual([...new Set(checks.map(check => check.tier))],
    ['lint', 'unit', 'contract', 'integration', 'e2e', 'formal']);
  for (const [path, expected] of [
    [paths[0], ['contract']], [paths[1], ['lint', 'unit']], [paths[2], ['lint', 'unit']],
    [paths[3], ['unit']], [paths[4], ['formal']],
  ]) assert.deepEqual(planVerification([path], 'auto', () => undefined).map(check => check.tier), expected);
});
