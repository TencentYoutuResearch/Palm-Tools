import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeChanges, inspectLedger } from './ratchet.mjs';

const invariant = { id: 'catalog', title: 'Bounded catalog', source_pr: 226, severity: 'P1',
  applies_to: ['kode/src/**'], verified_by: ['kode/test/example.test.mjs'] };

test('ledger rejects duplicates, unsafe paths and missing evidence files', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-ratchet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(inspectLedger([invariant], root)[0], /not a repository file/);
  assert.match(inspectLedger([{ ...invariant, verified_by: ['../outside'] }], root)[0], /Invalid/);
  mkdirSync(join(root, 'kode/test'), { recursive: true });
  writeFileSync(join(root, invariant.verified_by[0]), '');
  assert.deepEqual(inspectLedger([invariant], root), []);
  assert.match(inspectLedger([invariant, invariant], root)[0], /duplicate/);
});

test('matches protected paths and requires evidence for bug fixes per commit', () => {
  const file = 'kode/src/catalog.mjs';
  const commits = [
    { sha: 'a', subject: 'Bug-Catalog', paths: [file] },
    { sha: 'b', subject: 'fix(runtime): queue', paths: [file, 'kode/contracts/schema.json'] },
    { sha: 'c', subject: 'Fix docs', paths: ['kode/README.md'] },
    { sha: 'd', subject: 'Feat-Catalog', paths: [file] },
  ];
  const { matched, warnings } = analyzeChanges([invariant], commits, [file, 'README.md']);
  assert.deepEqual(matched, [{ id: 'catalog', paths: [file] }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /a: .*Bug-Catalog/);
});

test('strict CLI fails an uncovered fix and reports the protected invariant', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-ratchet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'ratchet@example.com');
  git('config', 'user.name', 'Ratchet test');
  for (const dir of ['testing', 'src', 'test', 'scripts']) mkdirSync(join(root, 'kode', dir), { recursive: true });
  const script = join(root, 'kode/scripts/ratchet.mjs');
  copyFileSync(new URL('./ratchet.mjs', import.meta.url), script);
  writeFileSync(join(root, 'kode/testing/invariants.json'), JSON.stringify([invariant]));
  writeFileSync(join(root, invariant.verified_by[0]), '');
  git('add', '.');
  git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'baseline');
  writeFileSync(join(root, 'kode/src/catalog.mjs'), 'export const budget = 10_000;\n');
  git('add', '.');
  git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fix(catalog): keep response bounded');
  const run = (...flags) => spawnSync(process.execPath, [script, '--base', 'HEAD^', '--json', ...flags],
    { cwd: root, encoding: 'utf8' });
  const strict = run('--strict');
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).matched[0].id, 'catalog');
  const advisory = run();
  assert.equal(advisory.status, 0);
  assert.equal(JSON.parse(advisory.stdout).warnings.length, 1);
});
