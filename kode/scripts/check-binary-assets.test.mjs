import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, violation } from './check-binary-assets.mjs';

test('design media use a lower ceiling, including files Git treats as text', () => {
  for (const ext of ['PNG', 'jpg', 'jpeg', 'WebP', 'MP4']) {
    const path = 'kode/docs/design/mock.' + ext;
    assert.equal(violation(path, 0, 102400, false), undefined);
    assert.match(violation(path, 0, 102401, false), /100 KiB/);
  }
  assert.equal(violation('ui/avatar.png', 0, 512000, true), undefined);
});

test('exceptions must be justified, path-specific and bounded', () => {
  const allow = new Map([['ui.bin', { maxBytes: 600000, reason: 'offline runtime' }]]);
  assert.equal(violation('ui.bin', 0, 600000, true, allow), undefined);
  assert.ok(violation('ui.bin', 0, 600001, true, allow));
  assert.ok(violation('other.bin', 0, 600000, true, allow));
  allow.get('ui.bin').reason = ' ';
  assert.ok(violation('ui.bin', 0, 600000, true, allow));
});

test('only new and growing oversized binaries in the committed PR diff fail', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'asset-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  const put = (name, size, byte = 0) => writeFileSync(join(cwd, name), Buffer.alloc(size, byte));
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'fixture');
  };
  git('init', '-q');
  for (const name of ['keep', 'grow', 'shrink', 'remove', 'move', 'same']) put(name, 600000);
  put('remove', 600000, 65);
  commit();
  git('mv', 'move', 'renamed');
  git('rm', 'remove');
  put('grow', 600001);
  put('shrink', 599999);
  put('same', 600000, 65);
  put('large.txt', 700000, 65);
  put('new\tasset', 512001);
  put('tiny', 42);
  commit();
  put('grow', 1);
  const errors = check('HEAD~1', cwd);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /"grow" grew from 600000 to 600001/);
  assert.match(errors[1], /new\\tasset/);
});
