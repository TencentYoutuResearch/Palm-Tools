#!/usr/bin/env node
import { spawnSync, execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tiers = ['lint', 'unit', 'contract', 'integration', 'e2e', 'formal'];
const dsh = 'kode/integrations/dsh';
// The guards read Rust crates, the DSH sources and both desktop shells, so a
// change in any of them can add a violation outside the package that changed.
const guardAreas = ['kode/crates/', 'kode/apps/gui/', 'kode/apps/shell-electron/', `${dsh}/`];
const guardTests = Object.freeze(['test/single-source-guard.test.js', 'test/subsecond-timers.test.js']);

export function rustEnvironment(environment) {
  const env = { ...environment, KODE_WORKBENCH_CONNECTION: '' };
  delete env.KODE_ENGINE_LOG_DIR;
  delete env.KODE_ENGINE_RESOURCES;
  delete env.KODE_GUI_RUNTIME;
  delete env.KODE_SPECOPS_BIN;
  return env;
}

/**
 * Where the branch in `directory` stands against `main`, and whether `main`
 * merges into it cleanly. `fetch` refreshes a `remote/branch` ref first.
 */
export function baseline(directory, { main = 'github/main', fetch = true } = {}) {
  const git = (args, accepted = [0]) => {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
    if (!accepted.includes(result.status)) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
    }
    return result;
  };
  const [remote, branch] = main.split('/');
  if (fetch && branch) git(['fetch', '--quiet', remote, branch]);
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const target = git(['rev-parse', '--verify', `${main}^{commit}`]).stdout.trim();
  const current = git(['merge-base', '--is-ancestor', target, head], [0, 1]).status === 0;
  const behindBy = Number(git(['rev-list', '--count', `${head}..${target}`]).stdout.trim());
  // merge-tree prints the merged tree, then one conflicted path per line, then a blank line.
  const lines = git(['merge-tree', '--write-tree', '--name-only', target, head], [0, 1]).stdout.split('\n');
  const end = lines.indexOf('', 1);
  const conflicts = lines.slice(1, end < 0 ? undefined : end).filter(Boolean);
  return { head, main: target, current, behindBy, conflicts };
}

export function planVerification(paths, tier, crateName) {
  const checks = [];
  const include = (name) => tier === 'auto' || tier === 'all' || tier === name;
  // `guards` declares which checks run the cross-language guards, so the
  // selected diff base can be passed to them without guessing from `cwd`.
  const add = (tier, cwd, command, args, environment = 'inherit', guards = undefined) => {
    if (include(tier)) checks.push({ tier, cwd, command, args, environment, ...(guards ? { guards } : {}) });
  };
  const changed = (prefix) => paths.some((path) => path.startsWith(prefix));

  if (changed(`${dsh}/`)) {
    // DSH's full npm suite already includes both guards.
    add('unit', dsh, 'npm', ['test'], 'rust', guardTests);
  } else if (guardAreas.some(changed)) {
    add('unit', dsh, 'node', ['--test', ...guardTests], 'rust', guardTests);
  }
  if (changed('kode/apps/gui/')) {
    add('lint', 'kode/apps/gui', 'pnpm', ['check'], 'rust');
    add('integration', 'kode/apps/gui', 'pnpm', ['build'], 'rust');
  }
  // The Linux bundle's source identity and the guards around it.
  if (changed('kode/deploy/')) {
    add('unit', 'kode', 'node', ['--test', 'deploy/linux-bundle-source.test.mjs']);
    add('unit', 'kode', 'bash', ['deploy/test_prebuilt_bundles.sh']);
  }
  if (changed('kode/apps/shell-electron/')) {
    add('unit', 'kode/apps/shell-electron', 'npm', ['test'], 'rust');
    if (tier !== 'auto') add('e2e', 'kode/apps/shell-electron', 'npm', ['run', 'walkthrough'], 'rust');
  }
  if (paths.some((path) => /^kode\/scripts\/verify(?:\.test)?\.mjs$/.test(path))) {
    add('unit', 'kode', 'node', ['--test', 'scripts/verify.test.mjs']);
  }

  if (changed('kode/contracts/')) {
    add('contract', 'kode', 'node', ['--test', 'contracts/validate.test.mjs']);
  }
  if (changed('kode/testing/') || paths.some(path => /^kode\/scripts\/ratchet.*\.mjs$/.test(path))) {
    add('lint', 'kode', 'node', ['scripts/ratchet.mjs', '--strict']);
    add('unit', 'kode', 'node', ['--test', 'scripts/ratchet.test.mjs']);
  }
  if (paths.some(path => /^kode\/scripts\/eval-evolution.*\.mjs$/.test(path))) {
    add('unit', 'kode', 'node', ['--test', 'scripts/eval-evolution.test.mjs']);
  }
  if (paths.some(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || /^kode\/scripts\/(?:workflow-guard|main-ci-notice)(?:\.test)?\.mjs$/.test(path))) {
    add('lint', 'kode', 'node', ['scripts/workflow-guard.mjs']);
    add('unit', 'kode', 'node', ['--test', 'scripts/workflow-guard.test.mjs', 'scripts/main-ci-notice.test.mjs']);
  }
  if (paths.some(path => /^kode\/scripts\/check-(?:pr-local-validation|bare-cjk).*\.mjs$/.test(path))) {
    add('unit', 'kode', 'node', ['--test', 'scripts/check-pr-local-validation.test.mjs', 'scripts/check-bare-cjk.test.mjs']);
  }
  if (changed('kode/formal/')) {
    add('formal', 'kode', 'node', ['--test', 'formal/checker/*.test.mjs']);
  }

  const crates = [...new Set(paths.flatMap((path) =>
    /^kode\/(crates\/[^/]+|apps\/gui\/src-tauri)\//.exec(path)?.[1] ?? []
  ))].sort();
  const workspace = paths.some((path) => /^kode\/(Cargo\.toml|rust-toolchain\.toml)$/.test(path))
    || (!crates.length && paths.includes("kode/Cargo.lock"));
  if (workspace || crates.length || changed('kode/vendor/')) {
    const targets = ['--all-features', '--all-targets'];
    add('lint', 'kode', 'cargo', ['check', '--locked', '--workspace', '--exclude', 'kode-gui', ...targets], 'rust');
    if (crates.includes('apps/gui/src-tauri')) {
      add('lint', 'kode', 'cargo', ['check', '--locked', '-p', 'kode-gui', ...targets], 'rust');
    }
    const names = new Set(crates.map(crateName).filter(Boolean));
    const desktop = workspace || names.has('kode-cli') || names.has('kode-engine');
    if (desktop) names.add('kode-cli');
    const selection = workspace ? ['--workspace'] : [...names].flatMap(name => ['-p', name]);
    if (selection.length) {
      if (desktop) selection.push('--features', 'kode-cli/desktop-engine');
      const suites = !workspace && names.size === 1 && names.has('kode-cli') ? [] : ['--lib'];
      if (desktop) suites.push('--bins');
      if (workspace || names.has('kode-protocol')) suites.push('--tests');
      add('unit', 'kode', 'cargo', ['test', ...suites, ...selection, '--', '--test-threads=1'], 'rust');
      if ((tier === 'integration' || !suites.includes('--tests')) && (tier !== 'auto' || paths.some((path) => /^kode\/crates\/[^/]+\/tests\//.test(path)))) {
        add('integration', 'kode', 'cargo', ['test', '--tests', ...selection, '--', '--test-threads=1'], 'rust');
      }
    }
  }
  return checks.sort((left, right) => tiers.indexOf(left.tier) - tiers.indexOf(right.tier));
}

function readCrateName(directory) {
  const manifest = resolve(root, 'kode', directory, 'Cargo.toml');
  let text;
  try {
    text = readFileSync(manifest, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined; // Removed crate.
  }
  const packageTable = /^\[package\]\s*\n([^\[]*)/m.exec(text)?.[1];
  return /^name\s*=\s*["']([^"']+)["']/m.exec(packageTable ?? '')?.[1];
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      tier: { type: 'string', default: 'auto' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      ratchet: { type: 'boolean' },
      // --pre-pr requires that main merges into the branch cleanly.
      // --pre-merge also requires that the branch contains the current main
      // and, with --body-file, that the PR body names it as its base.
      'pre-pr': { type: 'boolean' },
      'pre-merge': { type: 'boolean' },
      main: { type: 'string', default: 'github/main' },
      'no-fetch': { type: 'boolean' },
      'body-file': { type: 'string' },
      strict: { type: 'boolean' },
    },
  });
  const gate = values['pre-merge'] ? 'pre-merge' : values['pre-pr'] ? 'pre-pr' : null;
  const { base = gate ? values.main : 'origin/main', tier, 'dry-run': dryRun = false, json = false } = values;
  if (![...tiers, 'auto', 'all'].includes(tier)) throw new Error(`unknown tier: ${tier}`);
  if (!base || base.startsWith('-')) throw new Error('invalid base ref');
  const started = performance.now();
  let state;
  if (gate) {
    state = baseline(root, { main: values.main, fetch: !values['no-fetch'] });
    state.ok = state.conflicts.length === 0 && (gate === 'pre-pr' || state.current);
    if (!json) console.log(`[baseline] ${state.head.slice(0, 8)} against ${values.main} ${state.main.slice(0, 8)}: `
      + `${state.current ? 'contains the current main' : `${state.behindBy} commit(s) behind main`}; `
      + `${state.conflicts.length ? `conflicts in ${state.conflicts.join(', ')}` : 'main merges cleanly'}`);
    if (!state.ok) process.exitCode = 1;
  }
  const paths = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`, '--'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean);
  const checks = state?.ok === false ? [] : planVerification(paths, tier, readCrateName);
  for (const check of checks) {
    if (check.args[0] === 'scripts/ratchet.mjs') check.args.push('--base', base);
    // single-source-guard.test.js compares its baseline against this commit.
    if (check.guards) check.env = { KODE_GUARD_BASE: base };
  }
  if (values.ratchet) {
    checks.push({ tier: 'ratchet', cwd: 'kode', command: 'node',
      args: ['scripts/ratchet.mjs', '--base', base], environment: 'inherit' });
  }
  if (values['body-file']) {
    checks.push({ tier: 'ratchet', cwd: 'kode', command: 'node', environment: 'inherit',
      args: ['scripts/check-pr-local-validation.mjs', '--body-file', resolve(root, values['body-file']), '--diff-base', base,
        ...(values.strict ? ['--strict'] : []), ...(gate === 'pre-merge' ? ['--main', values.main] : [])] });
  }
  const results = [];
  for (const check of checks) {
    if (!json) console.log(`[${check.tier}] ${check.cwd} $ ${[check.command, ...check.args].join(' ')}`);
    if (dryRun) continue;
    const checkStarted = performance.now();
    const env = check.environment === 'rust' ? rustEnvironment(process.env) : process.env;
    const result = spawnSync(check.command, check.args, {
      cwd: resolve(root, check.cwd),
      env: check.env ? { ...env, ...check.env } : env,
      stdio: json ? ['inherit', 2, 2] : 'inherit',
    });
    results.push({ ...check, status: result.status, signal: result.signal, error: result.error?.message,
      duration_ms: Math.round(performance.now() - checkStarted) });
    if (result.status !== 0) process.exitCode = 1;
  }
  const failures = results.filter(result => result.status !== 0);
  const summary = Object.fromEntries([...tiers, ...(values.ratchet ? ['ratchet'] : [])].map(name => {
    const executed = results.filter(result => result.tier === name);
    return [name, {
      planned: checks.filter(check => check.tier === name).length,
      passed: executed.filter(result => result.status === 0).length,
      failed: failures.filter(result => result.tier === name).length,
      duration_ms: executed.reduce((sum, result) => sum + result.duration_ms, 0),
    }];
  }));
  if (json) console.log(JSON.stringify({
    base, tier, dryRun, paths, baseline: state ?? null, checks, results, summary, failures,
    duration_ms: Math.round(performance.now() - started), ok: failures.length === 0 && state?.ok !== false,
  }, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
