#!/usr/bin/env node
// Run from any checkout directory: node kode/scripts/check-binary-assets.mjs --base github/main
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

// Exceptions require an exact repository path, a byte ceiling and a runtime justification.
// Example: ['app/icon.png', { maxBytes: 600 * 1024, reason: 'Required offline by the installer' }]
const exceptions = new Map();
const media = /\.(png|jpe?g|webp|mp4)$/i;

export function violation(path, before, after, binary, allow = exceptions) {
  if (after <= before || (!binary && !media.test(path))) return;
  const design = /(^|\/)docs\/design\//i.test(path) && media.test(path);
  const limit = design ? 100 : 500;
  if (after <= limit * 1024) return;
  const entry = allow.get(path);
  if (entry?.reason?.trim() && after <= entry.maxBytes) return;
  return `${JSON.stringify(path)} grew from ${before} to ${after} bytes (limit: ${limit} KiB)`;
}

export function check(base, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 });
  const commit = git('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim();
  const args = ['--no-ext-diff', '--no-textconv', '--find-renames', '--diff-filter=AMRT',
    '-z', commit + '...HEAD', '--'];
  // Git marks binary changes with two dashes. Renames have an empty name and two extra fields.
  const stats = git('diff', '--numstat', ...args).split('\0');
  const binaries = new Set();
  for (let i = 0; i < stats.length - 1; i++) {
    const row = stats[i];
    let path = row.slice(row.indexOf('\t', row.indexOf('\t') + 1) + 1);
    if (!path) path = stats[i += 2];
    if (row.startsWith('-\t-\t')) binaries.add(path);
  }

  const raw = git('diff', '--raw', '--no-abbrev', ...args).split('\0');
  const errors = [];
  const size = id => Number(git('cat-file', '-s', id));
  for (let i = 0; i < raw.length - 1;) {
    const [oldMode, mode, oldId, id, status] = raw[i++].split(' ');
    if (status.startsWith('R')) i++;
    const path = raw[i++];
    if (!mode.startsWith('100') || (!binaries.has(path) && !media.test(path))) continue;
    const before = oldMode.startsWith(':100') ? size(oldId) : 0;
    const error = violation(path, before, size(id), binaries.has(path));
    if (error) errors.push(error);
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: { base } } = parseArgs({ options: { base: { type: 'string' } } });
  if (!base) throw new Error('Provide --base <PR base ref or SHA>');
  const errors = check(base);
  if (errors.length) {
    console.error(errors.join('\n'));
    console.error('Use Git LFS, object storage or a document library. Justify required runtime exceptions in check-binary-assets.mjs.');
    process.exitCode = 1;
  }
}
