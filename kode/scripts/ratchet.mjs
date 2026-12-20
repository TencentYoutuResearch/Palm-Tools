#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { matchesGlob, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const paths = value => Array.isArray(value) && value.length > 0 && value.every(path =>
  nonEmpty(path) && !path.includes('\\') && !path.includes('\0')
  && path.split('/').every(part => part && part !== '.' && part !== '..'));

export function inspectLedger(entries, checkout) {
  const errors = [];
  const ids = new Set();
  if (!Array.isArray(entries) || !entries.length) return ['Expected a nonempty invariants array'];
  for (const [index, entry] of entries.entries()) {
    const { id, title, source_pr, severity, applies_to, verified_by } = entry ?? {};
    if (!nonEmpty(id) || ids.has(id) || !nonEmpty(title)
        || !Number.isSafeInteger(source_pr) || source_pr <= 0
        || !['P0', 'P1', 'P1.5'].includes(severity)
        || !paths(applies_to) || !paths(verified_by)) {
      errors.push(`Invalid or duplicate invariant at index ${index}: ${id ?? '(missing id)'}`);
      continue;
    }
    ids.add(id);
    for (const path of verified_by) {
      try {
        const file = realpathSync(resolve(checkout, path));
        if (file.startsWith(realpathSync(checkout) + sep) && statSync(file).isFile()) continue;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      }
      errors.push(`${id}: verified_by is not a repository file: ${path}`);
    }
  }
  return errors;
}

const evidence = path => /(?:^|\/)(?:test|tests|contracts|testing)\/|(?:^|[._-])tests?\.[^/]+$/.test(path);
const production = path => path.startsWith('kode/') && /\.(?:rs|[cm]?[jt]sx?|svelte|dart|py|sh)$/.test(path) && !evidence(path);

export function analyzeChanges(entries, commits, changed) {
  return {
    matched: entries.flatMap(({ id, applies_to }) => {
      const paths = changed.filter(path => applies_to.some(glob => matchesGlob(path, glob)));
      return paths.length ? [{ id, paths }] : [];
    }),
    warnings: commits.filter(({ subject, paths }) =>
      /\b(?:bug|fix)\b/i.test(subject) && paths.some(production) && !paths.some(evidence))
      .map(({ sha, subject }) => `${sha}: "${subject}" changes production code without a test, contract, or invariant update`),
  };
}

function main() {
  const { values: { base, strict, json, title } } = parseArgs({ options: {
    base: { type: 'string' }, title: { type: 'string' }, strict: { type: 'boolean' }, json: { type: 'boolean' },
  } });
  const entries = JSON.parse(readFileSync(resolve(root, 'kode/testing/invariants.json'), 'utf8'));
  const errors = inspectLedger(entries, root);
  let analysis = { matched: [], warnings: [] };
  if (base !== undefined && !errors.length) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const commit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
    const splitPaths = raw => raw.split('\0').filter(Boolean);
    const changed = splitPaths(git('diff', '--name-only', '--no-renames', '-z', `${commit}...HEAD`, '--'));
    const records = splitPaths(git('log', '--no-merges', '--format=%H%x00%s', '-z', `${commit}..HEAD`, '--'));
    const commits = [];
    for (let i = 0; i < records.length; i += 2) {
      const sha = records[i];
      commits.push({ sha, subject: records[i + 1], paths: splitPaths(
        git('diff-tree', '--root', '-r', '--no-commit-id', '--name-only', '--no-renames', '-z', sha, '--'),
      ) });
    }
    if (title) commits.push({ sha: 'title', subject: title, paths: changed });
    analysis = analyzeChanges(entries, commits, changed);
  }
  const ok = !errors.length && (!strict || !analysis.warnings.length);
  if (json) console.log(JSON.stringify({ ok, base, errors, ...analysis }, null, 2));
  else {
    console.log(`## Invariant ratchet\n\n${ok ? 'Passed' : 'Failed'}. ${entries?.length ?? 0} ledger entries.`);
    for (const { id, paths } of analysis.matched) console.log(`- ${id}: ${paths.join(', ')}`);
    for (const warning of [...errors, ...analysis.warnings]) console.log(`- ${warning}`);
  }
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
