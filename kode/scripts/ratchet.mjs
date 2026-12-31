#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const fixOrRefactor = title => /^(?:fix|refactor)(?:\([^\n)]+\))?!?:/i.test(title.trim());

const ledger = 'kode/testing/invariants.json';

function repoPath(path) {
  return typeof path === 'string' && !isAbsolute(path) && !path.includes('\\')
    && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function presentFile(directory, path) {
  try {
    const file = realpathSync(resolve(directory, path));
    const local = relative(realpathSync(directory), file);
    return !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep) && statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A changed path that is itself evidence: contracts, the ledger, or a test file. */
const evidence = path => /^kode\/(?:contracts\/|testing\/invariants\.json$)/.test(path)
  || /(?:^|\/)(?:tests?|__tests__)(?:\/|\.rs$)/.test(path)
  || /(?:^|\/)[^/]*_tests\.rs$/.test(path)
  || /\.test\.[^/]+$/.test(path);

const production = path => /^kode\//.test(path) && !evidence(path)
  && /\.(?:rs|[cm]?[jt]sx?|svelte|vue|py|sh)$/.test(path);

// Rust also keeps tests inside production .rs files (inline `#[cfg(test)] mod tests`),
// so paths alone cannot describe the evidence in a fix/refactor diff.
const testAttribute = /^\+\s*#\[(?:(?:[A-Za-z_]\w*::)*test(?:\s*\([^)]*\))?|rstest|test_case(?:\s*\([^)]*\))?)\]/;
const cfgTestAttribute = /^\+\s*#\[cfg\(test\)\]/;
const testModule = /^\+\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+tests\b/;

/** Paths under kode/ whose unified diff adds Rust test items. */
export function rustTestEvidence(diff) {
  const paths = new Set();
  let path = null;
  let cfgTest = false;
  let moduleAdded = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      path = null;
      cfgTest = moduleAdded = false;
      continue;
    }
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      path = /^kode\//.test(header[1]) ? header[1] : null;
      continue;
    }
    if (!path || !line.startsWith('+') || line.startsWith('+++')) continue;
    if (testAttribute.test(line)) {
      paths.add(path);
    } else if (cfgTestAttribute.test(line)) {
      cfgTest = true;
    } else if (testModule.test(line)) {
      moduleAdded = true;
    }
    if (cfgTest && moduleAdded) paths.add(path);
  }
  return paths;
}

/**
 * A native Agent adapter speaks the configuration contract of an external CLI.
 * A hand-written fixture repeats what its author believed about that contract,
 * so a change to one of these files has to bring the test that drives the real
 * binary, whatever the title of the change.
 */
export const CLI_CONTRACT_ADAPTERS = Object.freeze([
  'kode/integrations/dsh/src/codex-session.js',
  'kode/integrations/dsh/src/codex-mailbox.js',
]);
const cliContractTest = /^kode\/integrations\/dsh\/test\/[^/]+-cli-contract\.test\.js$/;

function missingCliContract(paths, directory) {
  const changed = CLI_CONTRACT_ADAPTERS.filter(path => paths.includes(path));
  if (!changed.length || paths.some(path => cliContractTest.test(path) && presentFile(directory, path))) return [];
  return [`${changed.join(', ')} changed without a real CLI contract test (*-cli-contract.test.js): a fixture alone cannot show that the CLI still agrees.`];
}

export const maxLines = Object.freeze({
  'kode/integrations/dsh/src/agent-client/pa-cockpit.js': 1694,
  'kode/crates/kode-bridge/src/messaging/ext/session_tools.rs': 1532,
  'kode/integrations/dsh/src/agent-client/styles.js': 854,
  'kode/crates/kode-bridge/src/messaging/pa_local.rs': 1394,
  'kode/crates/kode-bridge/src/messaging/worktrees.rs': 2584,
  'kode/integrations/dsh/packages/browser/client.js': 3972,
});

export function evaluate(invariants, { directory = root, paths = [], titles = [], strict = false, diff = '' } = {}) {
  const errors = [];
  for (const [path, ceiling] of Object.entries(maxLines)) {
    if (!presentFile(directory, path)) continue;
    const source = readFileSync(resolve(directory, path), 'utf8');
    const lines = source.split('\n').length - Number(source.endsWith('\n') || !source);
    if (lines > ceiling) errors.push(`${path}: ${lines} lines exceed maxLines ${ceiling}`);
  }
  const warnings = [];
  const matched = [];
  const ids = new Set();
  if (!Array.isArray(invariants) || !invariants.length) {
    errors.push('Expected a nonempty invariant array');
  }
  for (const entry of Array.isArray(invariants) ? invariants : []) {
    const { id, title, source_pr, severity, applies_to, verified_by } = entry ?? {};
    if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)
      || typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(source_pr) || source_pr < 1
      || !['critical', 'high', 'medium', 'low'].includes(severity)
      || !Array.isArray(applies_to) || !applies_to.length || !applies_to.every(repoPath)
      || !Array.isArray(verified_by) || !verified_by.length || !verified_by.every(repoPath)) {
      errors.push(`Invalid or duplicate invariant: ${id ?? '(missing ID)'}`);
      continue;
    }
    ids.add(id);
    for (const file of verified_by) {
      if (!presentFile(directory, file)) errors.push(`${id}: verified_by is missing or outside the repository: ${file}`);
    }
    const touched = paths.filter(path => applies_to.some(glob => matchesGlob(path, glob)) || verified_by.includes(path));
    if (touched.length) matched.push({ id, paths: touched });
  }
  const inlineTests = rustTestEvidence(diff);
  if (titles.some(fixOrRefactor) && paths.some(production)
    && !paths.some(path => (evidence(path) || inlineTests.has(path)) && presentFile(directory, path))) {
    warnings.push('Fix/refactor changes production code without updating a test, contract, or the invariant ledger.');
  }
  // Unlike the evidence above, this applies to every change whatever its title.
  const guards = [
    ['kode/integrations/dsh/src/bot-tools.js', /\b(?:TASKS|WATCHES)\b|workbench\/(?:bot-tasks|watches)/, 'Use session-tools/call for bot operations'],
    ...['kode/crates/kode-bridge/src/messaging/worktrees.rs', 'kode/integrations/dsh/src/session-notifications.js']
      .map(path => [path, /\bcold_stamp\b/, 'Consume SessionLiveness instead of private runtime metadata']),
  ];
  for (const [path, pattern, message] of guards) {
    if (presentFile(directory, path) && pattern.test(readFileSync(resolve(directory, path), 'utf8'))) {
      errors.push(`${path}: ${message}`);
    }
  }
  warnings.push(...missingCliContract(paths, directory));
  return { ok: !errors.length && (!strict || !warnings.length), total: ids.size, matched, errors, warnings };
}

function main() {
  const { values: { base, strict, json, title } } = parseArgs({ options: {
    base: { type: 'string' }, strict: { type: 'boolean' }, json: { type: 'boolean' }, title: { type: 'string' },
  } });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const commit = base === undefined ? null : git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  const paths = commit ? git('diff', '--name-only', '--no-renames', '-z', `${commit}..HEAD`, '--').split('\0').filter(Boolean) : [];
  const titles = commit ? git('log', '--format=%s', `${commit}..HEAD`, '--').trim().split('\n') : [];
  const diff = commit ? git('diff', '--unified=0', '--no-renames', '--no-ext-diff', '--no-color',
    `${commit}..HEAD`, '--', '*.rs') : '';
  if (title) titles.push(title);
  const result = evaluate(JSON.parse(readFileSync(resolve(root, ledger), 'utf8')), { paths, titles, diff, strict });
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`## Invariant ratchet (${result.total} entries, ${result.matched.length} matched)`);
    for (const { id, paths } of result.matched) console.log(`- ${id} — ${paths.join(', ')}`);
    for (const error of result.errors) console.error(`- Error — ${error}`);
    for (const warning of result.warnings) console.error(`- Warning — ${warning}`);
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
