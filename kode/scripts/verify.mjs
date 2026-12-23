#!/usr/bin/env node
import { spawnSync, execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tiers = ['lint', 'unit', 'contract', 'integration', 'e2e', 'formal'];

export function rustEnvironment(environment) {
  const env = { ...environment, KODE_WORKBENCH_CONNECTION: '' };
  delete env.KODE_GUI_RUNTIME;
  delete env.KODE_SPECOPS_BIN;
  return env;
}

export function planVerification(paths, tier, crateName) {
  const checks = [];
  const include = (name) => tier === 'auto' || tier === 'all' || tier === name;
  const add = (tier, cwd, command, args, environment = 'inherit') => {
    if (include(tier)) checks.push({ tier, cwd, command, args, environment });
  };
  const changed = (prefix) => paths.some((path) => path.startsWith(prefix));

  if (changed('kode/integrations/dsh/')) {
    add('unit', 'kode/integrations/dsh', 'npm', ['test'], 'rust');
  }
  if (changed('kode/apps/gui/')) {
    add('lint', 'kode/apps/gui', 'pnpm', ['check'], 'rust');
    add('integration', 'kode/apps/gui', 'pnpm', ['build'], 'rust');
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
  if (workspace || crates.length) {
    const selection = workspace
      ? ['--workspace']
      : [...new Set(crates.map(crateName).filter(Boolean))].flatMap((name) => ['-p', name]);
    if (selection.length) {
      add('lint', 'kode', 'cargo', ['check', ...selection], 'rust');
      add('unit', 'kode', 'cargo', ['test', '--lib', ...selection, '--', '--test-threads=1'], 'rust');
      if (tier !== 'auto' || paths.some((path) => /^kode\/crates\/[^/]+\/tests\//.test(path))) {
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
    },
  });
  const { tier, 'dry-run': dryRun = false, json = false } = values;
  const base = values.base ?? ['github/dev', 'github/main', 'origin/main'].find((ref) =>
    spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: root, stdio: 'ignore',
    }).status === 0,
  );
  if (base === undefined) throw new Error('no default base found; fetch a remote or pass --base');
  if (![...tiers, 'auto', 'all'].includes(tier)) throw new Error(`unknown tier: ${tier}`);
  if (!base || base.startsWith('-')) throw new Error('invalid base ref');
  const paths = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`, '--'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean);
  const checks = planVerification(paths, tier, readCrateName);
  for (const check of checks) {
    if (check.args[0] === 'scripts/ratchet.mjs') check.args.push('--base', base);
  }
  if (values.ratchet) {
    checks.push({ tier: 'ratchet', cwd: 'kode', command: 'node',
      args: ['scripts/ratchet.mjs', '--base', base], environment: 'inherit' });
  }
  const started = performance.now();
  const results = [];
  for (const check of checks) {
    if (!json) console.log(`[${check.tier}] ${check.cwd} $ ${[check.command, ...check.args].join(' ')}`);
    if (dryRun) continue;
    const checkStarted = performance.now();
    const result = spawnSync(check.command, check.args, {
      cwd: resolve(root, check.cwd),
      env: check.environment === 'rust' ? rustEnvironment(process.env) : process.env,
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
    base, tier, dryRun, paths, checks, results, summary, failures,
    duration_ms: Math.round(performance.now() - started), ok: failures.length === 0,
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
