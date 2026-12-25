#!/usr/bin/env node
/**
 * Structural checks for the CI and release workflows.
 *
 *   node kode/scripts/workflow-guard.mjs
 *
 * GitHub Actions has no test runner for a workflow file. A `needs` list that
 * forgets a job, or a condition that is wrong for a job result nobody has
 * seen yet (`abandoned`, see main-ci-notice.mjs), is noticed only when the
 * notice it guards does not arrive. This script reads the workflows,
 * evaluates their expressions against job results that have happened, and
 * checks the relations between ci.yml and release.yml that neither file
 * shows on its own.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const CI = '.github/workflows/ci.yml';
const RELEASE = '.github/workflows/release.yml';

/** The hosted arm64 pool that gives up on a request after about 15 minutes. */
const SCARCE = 'macos-15';
/** Results of a job that did not do its work. A skipped job verified nothing. */
const BAD_RESULTS = ['failure', 'cancelled', 'abandoned', 'skipped'];
const PUSH = { event_name: 'push', ref: 'refs/heads/main', run_id: '1' };
const TAG = { ...PUSH, ref: 'refs/tags/v1' };
const BACKFILL = { ...PUSH, event_name: 'workflow_dispatch' };
const BACKFILL_INPUT = { publish_cli_to_tag: 'v0.2.15' };

// ---------------------------------------------------------------------------
// GitHub expressions: enough for `if`, `runs-on`, `name`, `strategy.matrix`
// and `concurrency.group`. Syntax outside this subset is an error, never a
// guess.
// ---------------------------------------------------------------------------

const TOKEN = /(?:(&&|\|\||==|!=|<=|>=|[!<>()\[\],])|(\.\*)|(\.)|('[^']*'|"[^"]*"|\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_-]*))\s*/y;
const COMPARE = {
  '==': equal, '!=': (a, b) => !equal(a, b),
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};
const STATUS_FUNCTIONS = ['always', 'cancelled', 'failure', 'success'];

function tokenize(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    TOKEN.lastIndex = index;
    const match = TOKEN.exec(source);
    if (!match) throw new Error(`cannot read the expression "${source}" at "${source.slice(index)}"`);
    index = TOKEN.lastIndex;
    const [, operator, star, dot, literal, name] = match;
    if (operator ?? star ?? dot) tokens.push(operator ?? star ?? dot);
    else if (literal) tokens.push(/^['"]/.test(literal) ? { value: literal.slice(1, -1) } : { value: Number(literal) });
    else tokens.push(name);
  }
  return tokens;
}

/** One expression as a tree of `{ op, args, key?, name?, value? }` nodes. */
export function parse(source) {
  const tokens = tokenize(source.trim());
  let index = 0;
  const peek = () => tokens[index];
  const next = () => {
    if (index >= tokens.length) throw new Error(`the expression "${source}" ends early`);
    return tokens[index++];
  };
  const expect = (token) => {
    if (next() !== token) throw new Error(`expected "${token}" in "${source}"`);
  };
  const binary = (operators, operand) => () => {
    let node = operand();
    while (operators.includes(peek())) node = { op: next(), args: [node, operand()] };
    return node;
  };
  function unary() {
    if (peek() !== '!') return postfix();
    next();
    return { op: '!', args: [unary()] };
  }
  function postfix() {
    let node = primary();
    while (['.*', '.', '['].includes(peek())) {
      const token = next();
      if (token === '[') {
        const key = or();
        expect(']');
        node = { op: 'get', args: [node, key] };
      } else if (token === '.*') {
        node = { op: 'star', args: [node] };
      } else {
        node = { op: 'get', args: [node], key: next() };
      }
    }
    return node;
  }
  function primary() {
    const token = next();
    if (typeof token !== 'string') return { op: 'literal', value: token.value };
    if (token === '(') {
      const node = or();
      expect(')');
      return node;
    }
    if (peek() === '(') {
      next();
      const args = peek() === ')' ? [] : [or()];
      while (peek() === ',') {
        next();
        args.push(or());
      }
      expect(')');
      return { op: 'call', name: token, args };
    }
    return ['true', 'false', 'null'].includes(token)
      ? { op: 'literal', value: { true: true, false: false, null: null }[token] }
      : { op: 'context', name: token };
  }
  const comparison = () => {
    const left = unary();
    return COMPARE[peek()] ? { op: next(), args: [left, unary()] } : left;
  };
  const and = binary(['&&'], comparison);
  const or = binary(['||'], and);
  const tree = or();
  if (index !== tokens.length) throw new Error(`unexpected "${peek()}" in "${source}"`);
  return tree;
}

/** GitHub ignores case when it compares strings, and compares mixed types as numbers. */
function equal(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  const number = value => (typeof value === 'string' ? Number(value) : value === true ? 1 : value === false || value == null ? 0 : value);
  return typeof a === typeof b ? a === b : number(a) === number(b);
}

const truthy = value => !(value === false || value == null || value === 0 || value === '');
const text = value => String(value ?? '');
const FUNCTIONS = {
  always: () => true,
  cancelled: ({ cancelled }) => cancelled === true,
  failure: ({ needs }) => Object.values(needs).some(job => job.result === 'failure'),
  success: ({ needs }) => Object.values(needs).every(job => job.result === 'success'),
  contains: ([search, item]) => (Array.isArray(search)
    ? search.some(value => equal(value, item))
    : text(search).toLowerCase().includes(text(item).toLowerCase())),
  startsWith: ([value, prefix]) => text(value).toLowerCase().startsWith(text(prefix).toLowerCase()),
  endsWith: ([value, suffix]) => text(value).toLowerCase().endsWith(text(suffix).toLowerCase()),
  format: ([pattern, ...args]) => pattern.replace(/\{\{|\}\}|\{(\d+)\}/g,
    (match, index) => (match === '{{' ? '{' : match === '}}' ? '}' : text(args[Number(index)]))),
  fromJSON: ([value]) => JSON.parse(value),
  toJSON: ([value]) => JSON.stringify(value),
  join: ([list, separator, pattern]) => (Array.isArray(list) ? list : [list])
    .map(value => (pattern ? FUNCTIONS.format([pattern, value]) : text(value))).join(separator),
};

/** A property of an object, the same property of every item of an array, or null. */
function property(object, key) {
  if (Array.isArray(object)) return object.map(item => property(item, key));
  return typeof object === 'object' && object !== null ? object[key] ?? null : null;
}

/** Evaluate a tree from `parse` against `contexts` (`needs`, `github`, `matrix`, ...). */
export function run(tree, contexts) {
  const [left, right] = tree.args ?? [];
  switch (tree.op) {
    case 'literal': return tree.value;
    case 'context':
      if (!Object.hasOwn(contexts, tree.name)) throw new Error(`no ${tree.name} context is given`);
      return contexts[tree.name];
    case 'get': return property(run(left, contexts), tree.key ?? run(right, contexts));
    case 'star': {
      const value = run(left, contexts);
      if (!Array.isArray(value) && (typeof value !== 'object' || value === null)) throw new Error('* needs an array or an object');
      return Array.isArray(value) ? value : Object.values(value);
    }
    case '!': return !truthy(run(left, contexts));
    case '&&': return truthy(run(left, contexts)) ? run(right, contexts) : run(left, contexts);
    case '||': return truthy(run(left, contexts)) ? run(left, contexts) : run(right, contexts);
    case 'call':
      if (!Object.hasOwn(FUNCTIONS, tree.name)) throw new Error(`${tree.name}() is not modelled`);
      return FUNCTIONS[tree.name](tree.args.map(arg => run(arg, contexts)), contexts);
    default: {
      if (!Object.hasOwn(COMPARE, tree.op)) throw new Error(`${tree.op} is not modelled`);
      const ordered = ['<', '<=', '>', '>='].includes(tree.op);
      return COMPARE[tree.op](ordered ? Number(run(left, contexts)) : run(left, contexts),
        ordered ? Number(run(right, contexts)) : run(right, contexts));
    }
  }
}

const calls = tree => (tree.op === 'call' ? [tree.name] : (tree.args ?? []).flatMap(calls));

/** The value of a workflow scalar: a lone expression keeps its type, otherwise its expressions are interpolated. */
export function value(scalar, contexts) {
  if (typeof scalar !== 'string') return scalar;
  const source = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(scalar);
  return source ? run(parse(source[1]), contexts)
    : scalar.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) => text(run(parse(expression), contexts)));
}

const list = needs => (needs === undefined ? [] : Array.isArray(needs) ? needs : [needs]);
const needed = results => (typeof results === 'string' ? { result: results } : results);
const success = needs => Object.fromEntries(list(needs).map(id => [id, 'success']));

/** Whether GitHub starts `job` when its `needs` ended with `results` (job id → result or `{ result, outputs }`). */
export function starts(job, { results = {}, github = {}, inputs = {}, cancelled = false }) {
  const needs = Object.fromEntries(list(job.needs).map(id => [id, needed(results[id] ?? 'success')]));
  const contexts = { needs, github, inputs, cancelled };
  const tree = parse((job.if ?? 'success()').trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1'));
  const allowed = truthy(run(tree, contexts));
  // Without a status function, a job with `needs` also requires every need to have succeeded.
  return allowed && (job.needs === undefined || calls(tree).some(name => STATUS_FUNCTIONS.includes(name))
    || Object.values(needs).every(entry => entry.result === 'success'));
}

/** The matrix contexts of `job`, one per leg. An `include`-only matrix lists its legs; explicit keys combine. */
export function legs(job, contexts = {}) {
  const matrix = job.strategy?.matrix;
  if (!matrix) return [{}];
  const keys = Object.keys(matrix).filter(key => !['include', 'exclude'].includes(key));
  if (matrix.exclude || (keys.length && matrix.include)) throw new Error('a matrix that both combines keys and includes entries is not modelled');
  if (!keys.length) return matrix.include;
  return keys.reduce((combined, key) => combined.flatMap(leg => [].concat(value(matrix[key], { ...contexts, matrix: leg }))
    .map(item => ({ ...leg, [key]: item }))), [{}]);
}

// ---------------------------------------------------------------------------
// The workflows
// ---------------------------------------------------------------------------

/** GitHub reads YAML 1.2, where `on` is a key; the YAML 1.1 parsers used here read it as `true`. */
export function parseYaml(source) {
  const parsers = [
    ['ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))']],
    ['python3', ['-c', 'import sys, json, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))']],
  ];
  const failures = [];
  for (const [command, args] of parsers) {
    try {
      const { true: on, ...rest } = JSON.parse(execFileSync(command, args, { input: source, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
      return on === undefined ? rest : { on, ...rest };
    } catch (error) {
      failures.push(`${command}: ${text(error.stderr).trim().split('\n')[0] || error.message}`);
    }
  }
  throw new Error(`parsing a workflow needs Ruby (psych) or Python (PyYAML): ${failures.join('; ')}`);
}

const script = job => (job.steps ?? []).map(step => step.run ?? '').join('\n');
const runners = (job, leg, jobId) => [].concat(value(job['runs-on'], { matrix: leg, github: { job: jobId, run_id: '1' } }));
const groupOf = (job, leg, jobId, contexts) => value(job.concurrency.group, { ...contexts, matrix: leg, github: { job: jobId, run_id: '1' } });

/** The runner lists the changes job assigns to each of its outputs: every leg, then the narrowed list. */
function changesOutputs(ci) {
  const source = script(ci.jobs.changes);
  return Object.fromEntries(Object.keys(ci.jobs.changes.outputs).map(output => {
    const variable = new RegExp(`^\\s*echo "${output}=\\$(\\w+)"\\s*$`, 'm').exec(source)?.[1];
    const assigned = variable
      ? [...source.matchAll(new RegExp(`^\\s*${variable}='(\\[[^'\\n]*\\])'\\s*$`, 'gm'))].map(match => JSON.parse(match[1]))
      : [];
    if (!assigned.length) throw new Error(`the changes job does not assign the runner list it writes to ${output}`);
    return [output, assigned];
  }));
}
const needsFor = outputs => ({ needs: { changes: { outputs: Object.fromEntries(Object.entries(outputs).map(([output, [every]]) => [output, JSON.stringify(every)])) } } });

/** Every job is waited for, and each result but success of a triggering job starts the notice. */
function noticeRule(file, workflow, noticeId, { triggers, quiet }) {
  const notice = workflow.jobs[noticeId];
  const needs = list(notice.needs);
  const problems = Object.keys(workflow.jobs).filter(job => job !== noticeId && !needs.includes(job))
    .map(job => `${file}: ${noticeId} does not wait for ${job}; a red ${job} would not be reported`);
  const start = (results, github, inputs) => starts(notice, { results, github, inputs });
  for (const [jobId, github, inputs, label] of triggers) {
    for (const result of BAD_RESULTS) {
      if (!start({ ...success(needs), [jobId]: result }, github, inputs)) problems.push(`${file}: ${noticeId} stays skipped when ${jobId} is ${result} (${label})`);
    }
    if (start(success(needs), github, inputs)) problems.push(`${file}: ${noticeId} runs when every job succeeded (${label})`);
  }
  for (const [results, github, inputs, label] of quiet) {
    if (start(results, github, inputs)) problems.push(`${file}: ${noticeId} runs for ${label}`);
  }
  return problems;
}

/** The legs on the scarce runner of a workflow wait for each other instead of asking for one together. */
function scarceRunnerRule(file, workflow, contexts) {
  const groups = new Map();
  const problems = [];
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    if (!job['runs-on']) continue;
    for (const leg of legs(job, contexts)) {
      const scarce = runners(job, leg, jobId).includes(SCARCE);
      if (!job.concurrency) {
        if (scarce) problems.push(`${file}: ${jobId} runs on ${SCARCE} with no job-level concurrency group`);
        continue;
      }
      if (job.concurrency['cancel-in-progress'] !== false) problems.push(`${file}: ${jobId} cancels a job that waits in its concurrency group`);
      const group = groupOf(job, leg, jobId, contexts);
      const entry = groups.get(group) ?? { jobs: new Set(), scarce: 0, other: 0 };
      entry.jobs.add(jobId);
      entry[scarce ? 'scarce' : 'other'] += 1;
      groups.set(group, entry);
    }
  }
  const scarce = [...groups].filter(([, entry]) => entry.scarce);
  if (scarce.length > 1) {
    problems.push(`${file}: the ${SCARCE} legs of ${scarce.map(([, entry]) => [...entry.jobs].join(', ')).join(' and ')} wait in ${scarce.length} concurrency groups`);
  }
  // A group shared with a leg that needs no scarce runner would hold that leg back as well.
  if (scarce.some(([, entry]) => entry.other)) problems.push(`${file}: a leg that needs no ${SCARCE} runner waits in the ${SCARCE} concurrency group`);
  return problems;
}

/** ci.yml is called by release.yml, which can only reduce the token of the jobs it starts. */
function reusablePermissionsRule(ci, release) {
  const callerId = Object.keys(release.jobs).find(jobId => release.jobs[jobId].uses);
  const allowed = Object.keys(release.jobs[callerId].permissions ?? {});
  return Object.entries(ci.jobs).flatMap(([jobId, job]) => Object.keys(job.permissions ?? ci.permissions ?? {})
    .filter(scope => !allowed.includes(scope))
    .map(scope => `${RELEASE}: ${callerId} allows ${allowed.join(', ')} but the ci.yml job ${jobId} needs ${scope}; GitHub refuses to start the reusable workflow`));
}

/** The changes job narrows the matrices of ci.yml, and release.yml names the jobs that ran on the scarce runner. */
function changedPathsRule(ci, release) {
  const problems = [];
  const outputs = changesOutputs(ci);
  // Jobs whose matrix is one changes output: output → { jobId, key }.
  const consumers = Object.entries(ci.jobs).flatMap(([jobId, job]) => Object.entries(job.strategy?.matrix ?? {})
    .flatMap(([key, scalar]) => {
      const match = /^\$\{\{\s*fromJSON\(needs\.changes\.outputs\.(\w+)\)\s*}}$/.exec(String(scalar));
      return match ? [[match[1], { jobId, key }]] : [];
    }));
  if (new Set(consumers.map(([output]) => output)).size !== Object.keys(outputs).length
    || consumers.some(([output]) => !Object.hasOwn(outputs, output))) {
    problems.push(`${CI}: the changes outputs ${Object.keys(outputs).join(', ')} are read by the matrices of ${consumers.map(([, { jobId }]) => jobId).join(', ')}`);
  }
  for (const [output, { jobId, key }] of consumers) {
    const job = ci.jobs[jobId];
    const [every, narrowed] = outputs[output];
    if (!list(job.needs).includes('changes')) problems.push(`${CI}: ${jobId} reads a changes output but does not wait for changes`);
    if (narrowed && (narrowed.some(label => !every.includes(label)) || every.filter(label => !narrowed.includes(label)).join() !== SCARCE)) {
      problems.push(`${CI}: the narrowed ${output} list drops something other than ${SCARCE}`);
    }
    for (const labels of outputs[output]) {
      const legsHere = legs(job, needsFor({ [output]: [labels] }));
      if (legsHere.map(leg => leg[key]).join() !== labels.join() || legsHere.some(leg => runners(job, leg, jobId).join() !== leg[key])) {
        problems.push(`${CI}: the ${jobId} legs of ${output} do not run on matrix.${key}`);
      }
    }
  }
  const reusable = JSON.parse(/--argjson macos '(\[[^\]]*\])'/.exec(script(release.jobs['verify-plan']))?.[1] ?? '[]');
  const onScarce = Object.entries(ci.jobs).flatMap(([jobId, job]) => legs(job, needsFor(outputs))
    .filter(leg => runners(job, leg, jobId).includes(SCARCE)).map(leg => value(job.name, { matrix: leg })));
  for (const name of reusable) {
    if (!onScarce.includes(name)) problems.push(`${RELEASE}: verify-plan reuses a main run by the job "${name}", which ci.yml no longer runs on ${SCARCE}`);
  }
  return problems;
}

/** A failing test binary must not hide the binaries after it. */
function everyTestBinaryRule(ci) {
  return Object.entries(ci.jobs).flatMap(([jobId, job]) => (job.steps ?? [])
    .filter(step => /(^|\s)cargo test(\s|$)/.test(step.run ?? '') && !/(^|\s)--no-fail-fast(\s|$)/.test(step.run))
    .map(() => `${CI}: ${jobId} runs cargo test without --no-fail-fast; a failing binary hides the ones after it`));
}

/** A release publishes only after a run in which every job succeeded, whatever the other results are. */
function publishingGatesRule(release) {
  const problems = [];
  const reused = { 'verify-plan': { result: 'success', outputs: { skip: 'true' } } };
  const compile = ['headless-cli', 'localization-coverage', 'remote-memory-bridge'];
  const publish = ['publish-release', 'publish-cli-backfill'];
  const cases = [
    ['verify', { 'verify-plan': 'failure' }, TAG, {}, true],
    ['verify', { 'verify-plan': 'abandoned' }, TAG, {}, true],
    ['verify', reused, TAG, {}, false],
    ...compile.flatMap(jobId => [
      [jobId, { verify: 'success' }, TAG, {}, true],
      [jobId, { verify: 'abandoned' }, TAG, {}, false],
      [jobId, { verify: 'skipped', ...reused }, TAG, {}, true],
    ]),
    ['publish-release', success(release.jobs['publish-release'].needs), TAG, {}, true],
    // A failed verify-plan skips verify, so the plan is only ever bad beside a skipped verify.
    ...BAD_RESULTS.flatMap(result => list(release.jobs['publish-release'].needs).map(jobId => ['publish-release',
      { ...success(release.jobs['publish-release'].needs), [jobId]: result, ...(jobId === 'verify-plan' ? { verify: 'skipped' } : {}) }, TAG, {}, false])),
    ['publish-release', success(release.jobs['publish-release'].needs), PUSH, {}, false],
    ['publish-cli-backfill', success(release.jobs['publish-cli-backfill'].needs), BACKFILL, BACKFILL_INPUT, true],
    ...BAD_RESULTS.flatMap(result => list(release.jobs['publish-cli-backfill'].needs).map(jobId => ['publish-cli-backfill',
      { ...success(release.jobs['publish-cli-backfill'].needs), [jobId]: result, ...(jobId === 'verify-plan' ? { verify: 'skipped' } : {}) }, BACKFILL, BACKFILL_INPUT, false])),
  ];
  for (const jobId of ['verify', ...compile, ...publish]) {
    if (!release.jobs[jobId]) problems.push(`${RELEASE}: the job ${jobId} is gone; the publishing gates were not checked`);
  }
  for (const [jobId, results, github, inputs, expected] of cases) {
    if (release.jobs[jobId] && starts(release.jobs[jobId], { results, github, inputs }) !== expected) {
      problems.push(`${RELEASE}: ${jobId} ${expected ? 'does not run' : 'runs'} when ${JSON.stringify(results)} (${github.event_name} ${github.ref})`);
    }
  }
  return problems;
}

/** The release notice lists failures by result; listing the failures it knew missed `abandoned`. */
function releaseNoticeListingRule(release) {
  return /\.value\.result != "success" and \.value\.result != "skipped"/.test(script(release.jobs['release-failure-notice'])) ? []
    : [`${RELEASE}: release-failure-notice names the results it reports; a result it does not name is reported as none`];
}

/** Problems in the three parsed workflows, each naming its file; an empty list means they pass. */
export function checkWorkflows({ ci, release, checks }) {
  const outputs = changesOutputs(ci);
  const mainNeeds = list(ci.jobs['main-failure-notice'].needs);
  const releaseNeeds = list(release.jobs['release-failure-notice'].needs);
  const abnormal = { ...success(mainNeeds), electron: 'abandoned' };
  const scriptTests = (checks.jobs.checks.steps ?? []).map(step => step.run ?? '').filter(run => /node --test/.test(run));
  return [
    ...noticeRule(CI, ci, 'main-failure-notice', {
      triggers: mainNeeds.map(jobId => [jobId, PUSH, {}, 'a push to main']),
      quiet: [
        [abnormal, { ...PUSH, event_name: 'workflow_dispatch' }, {}, 'a manual run'],
        [abnormal, { ...PUSH, event_name: 'schedule' }, {}, 'a scheduled run'],
        [abnormal, { ...PUSH, ref: 'refs/heads/other' }, {}, 'a push to another branch'],
      ],
    }),
    ...noticeRule(RELEASE, release, 'release-failure-notice', {
      triggers: [['publish-release', TAG, {}, 'a tag push'], ['publish-cli-backfill', BACKFILL, BACKFILL_INPUT, 'a CLI backfill']],
      quiet: [[{ ...success(releaseNeeds), 'publish-release': 'failure' }, BACKFILL, { publish_cli_to_tag: '' }, 'a manual run without a backfill']],
    }),
    ...scarceRunnerRule(CI, ci, needsFor(outputs)),
    ...scarceRunnerRule(RELEASE, release, {}),
    ...reusablePermissionsRule(ci, release),
    ...changedPathsRule(ci, release),
    ...everyTestBinaryRule(ci),
    ...publishingGatesRule(release),
    ...releaseNoticeListingRule(release),
    ...['workflow-guard', 'main-ci-notice'].filter(name => !scriptTests.some(step => step.includes(`${name}.test.mjs`)))
      .map(name => `.github/workflows/pr-checks.yml: the lightweight job does not run ${name}.test.mjs`),
  ];
}

/** The workflows of `directory` (the repository root by default). */
export function guard(directory = root) {
  const read = name => parseYaml(readFileSync(`${directory}/.github/workflows/${name}`, 'utf8'));
  return checkWorkflows({ ci: read('ci.yml'), release: read('release.yml'), checks: read('pr-checks.yml') });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const problems = guard();
    for (const problem of problems) console.error(`- Error — ${problem}`);
    console.log(`## Workflow guard (${problems.length} problems)`);
    if (problems.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
