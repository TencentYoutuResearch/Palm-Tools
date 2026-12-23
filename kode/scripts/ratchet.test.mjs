import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate } from './ratchet.mjs';

const production = 'kode/src/worker.mjs';
const evidence = 'kode/test/worker.test.mjs';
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
