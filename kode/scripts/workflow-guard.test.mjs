import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkWorkflows, guard, legs, parse, parseYaml, run, starts, value } from './workflow-guard.mjs';

const committed = {
  ci: parseYaml(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')),
  release: parseYaml(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')),
  contracts: parseYaml(readFileSync(new URL('../../.github/workflows/pr-session-contracts.yml', import.meta.url), 'utf8')),
  checks: parseYaml(readFileSync(new URL('../../.github/workflows/pr-checks.yml', import.meta.url), 'utf8')),
};

/** The committed workflows with `change` applied to one of them. */
function changed(name, change) {
  const copy = structuredClone(committed);
  change(copy[name]);
  return checkWorkflows(copy);
}
const PUSH = { event_name: 'push', ref: 'refs/heads/main' };
const SUCCESS = { changes: 'success', headless: 'success', frontend: 'success', specops: 'success', electron: 'success' };

test('the committed workflows pass the guard', () => {
  assert.deepEqual(guard(), []);
});

test('only Windows gets the longer headless CLI timeout', () => {
  const timeout = committed.ci.jobs.headless['timeout-minutes'];
  for (const [os, minutes] of [['windows-latest', 75], ['ubuntu-latest', 45], ['macos-15', 45]]) {
    assert.equal(value(timeout, { matrix: { os } }), minutes);
  }
});

// Ground truth for the expression evaluator: these are the `needs` results of
// runs 51756612793, 51764300333, 51740724243 and 51769796887 and whether the
// notice job of that time ran, read from the jobs and step logs.
const LISTING_RESULTS = "${{ always() && github.event_name == 'push' && github.ref == 'refs/heads/main' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}";

test('the evaluator reproduces what GitHub did with a notice that lists broken results', () => {
  const old = { needs: Object.keys(SUCCESS), if: LISTING_RESULTS };
  const started = results => starts(old, { results, github: PUSH });
  assert.equal(started({ ...SUCCESS, headless: 'abandoned', frontend: 'failure' }), true, '51756612793: the notice ran for the Frontend & DSH failure');
  assert.equal(started({ ...SUCCESS, electron: 'abandoned' }), false, '51764300333 and 51740724243: only a macOS leg was abandoned, the notice was skipped');
  // 51769796887: Headless CLI (windows-latest) failed a test, and the job still reported `abandoned` for the macOS leg.
  assert.equal(started({ ...SUCCESS, headless: 'abandoned', electron: 'abandoned' }), false, 'the notice was skipped');
});

test('a notice that lists the results it reports is rejected', () => {
  const problems = changed('ci', ci => { ci.jobs['main-failure-notice'].if = LISTING_RESULTS; });
  assert.ok(problems.some(problem => problem === '.github/workflows/ci.yml: main-failure-notice stays skipped when electron is abandoned (a push to main)'));
  assert.ok(problems.every(problem => problem.includes('main-failure-notice')), problems.join('\n'));
  const notice = committed.ci.jobs['main-failure-notice'];
  for (const result of ['failure', 'cancelled', 'abandoned', 'skipped']) {
    assert.equal(starts(notice, { results: { ...SUCCESS, electron: result }, github: PUSH }), true, result);
  }
  assert.equal(starts(notice, { results: SUCCESS, github: PUSH }), false);
});

test('a notice that stops waiting for a job is rejected', () => {
  const problems = changed('ci', ci => { ci.jobs['main-failure-notice'].needs = ['changes', 'headless', 'frontend', 'specops']; });
  assert.ok(problems.includes('.github/workflows/ci.yml: main-failure-notice does not wait for electron; a red electron would not be reported'));
  // A job named by the condition but not waited for reads as null, which is not success: the notice would run for every push.
  assert.ok(problems.includes('.github/workflows/ci.yml: main-failure-notice runs when every job succeeded (a push to main)'));
  const release = changed('release', workflow => { workflow.jobs['release-failure-notice'].needs = ['verify-plan', 'publish-release']; });
  assert.ok(release.some(problem => problem.includes('release-failure-notice does not wait for macos-app')));
});

test('the macOS legs of a workflow wait for each other', () => {
  const group = "${{ matrix.os == 'macos-15' && format('macos-15-{0}', github.run_id) || format('{0}-{1}-{2}', github.job, matrix.os, github.run_id) }}";
  const apart = changed('ci', ci => { delete ci.jobs.headless.concurrency; });
  assert.ok(apart.includes('.github/workflows/ci.yml: headless runs on macos-15 with no job-level concurrency group'));
  const split = changed('ci', ci => { ci.jobs.electron.concurrency.group = group.replace("'macos-15-{0}'", "'electron-macos-15-{0}'"); });
  assert.ok(split.includes('.github/workflows/ci.yml: the macos-15 legs of headless and electron wait in 2 concurrency groups'));
  const shared = changed('ci', ci => { ci.jobs.headless.concurrency.group = "${{ format('macos-15-{0}', github.run_id) }}"; });
  assert.ok(shared.includes('.github/workflows/ci.yml: a leg that needs no macos-15 runner waits in the macos-15 concurrency group'));
  const cancelling = changed('release', workflow => { workflow.jobs['headless-cli'].concurrency['cancel-in-progress'] = true; });
  assert.ok(cancelling.includes('.github/workflows/release.yml: headless-cli cancels a job that waits in its concurrency group'));
  const release = changed('release', workflow => { delete workflow.jobs['macos-app'].concurrency; });
  assert.ok(release.includes('.github/workflows/release.yml: macos-app runs on macos-15 with no job-level concurrency group'));
});

test('the caller of ci.yml allows every permission its jobs ask for', () => {
  const problems = changed('release', workflow => { delete workflow.jobs.verify.permissions.actions; });
  assert.deepEqual(problems, ['.github/workflows/release.yml: verify allows contents but the ci.yml job main-failure-notice needs actions; GitHub refuses to start the reusable workflow']);
});

test('the changes job narrows the matrices by the macOS leg only', () => {
  const problems = changed('ci', ci => {
    ci.jobs.changes.steps[1].run = ci.jobs.changes.steps[1].run.replace(`headless='["ubuntu-latest","windows-latest"]'`, `headless='["ubuntu-latest"]'`);
  });
  assert.ok(problems.includes('.github/workflows/ci.yml: the narrowed headless_os list drops something other than macos-15'));
  const elsewhere = changed('ci', ci => { ci.jobs.headless['runs-on'] = 'ubuntu-latest'; });
  assert.ok(elsewhere.includes('.github/workflows/ci.yml: the headless legs of headless_os do not run on matrix.os'));
});

test('only main pushes supersede earlier runs and tags always verify', () => {
  const policy = committed.ci.concurrency;
  const skip = committed.release.jobs['verify-plan'].steps.find(step => step.id === 'check').env.MANUAL_SKIP;
  const group = (event, run_id) => value(policy.group, { github: { ...event, run_id } });
  assert.equal(group(PUSH, 1), group(PUSH, 2));
  assert.equal(value(policy['cancel-in-progress'], { github: PUSH }), true);
  for (const event_name of ['push', 'workflow_dispatch']) {
    const github = { event_name, ref: 'refs/tags/v1' };
    assert.notEqual(group(github, 1), group(github, 2));
    assert.notEqual(group(github, 1), group(PUSH, 1));
    assert.equal(value(policy['cancel-in-progress'], { github }), false);
    assert.equal(value(skip, { github, inputs: { skip_verify: true } }), false);
  }
});

test('cargo tests report every failing binary', () => {
  const problems = changed('ci', ci => {
    const step = ci.jobs.headless.steps.find(step => step.run?.includes(' --no-fail-fast'));
    step.run = step.run.replace(' --no-fail-fast', '');
  });
  assert.deepEqual(problems, ['.github/workflows/ci.yml: headless runs cargo tests without --no-fail-fast; a failing binary hides the ones after it']);
});

test('a publishing gate that lists bad results is rejected', () => {
  const problems = changed('release', workflow => {
    workflow.jobs['publish-release'].if = "${{ always() && !cancelled() && startsWith(github.ref, 'refs/tags/') && needs.macos-app.result != 'failure' && needs.windows-app.result != 'failure' }}";
  });
  assert.ok(problems.some(problem => problem.startsWith('.github/workflows/release.yml: publish-release runs when ')
    && problem.includes('"macos-app":"abandoned"')), problems.join('\n'));
});

// Run 51806858400 reused a green main run: verify was skipped, Linux bundles
// were built, but the desktop apps, the CLI package and the release were
// skipped by GitHub's chain-wide implicit success().
test('a required build job that inherits a skipped verify is rejected', () => {
  const broken = changed('release', workflow => {
    workflow.jobs['macos-app'].if = "${{ inputs.publish_cli_to_tag == '' }}";
    workflow.jobs['windows-app'].if = "${{ inputs.publish_cli_to_tag == '' }}";
    delete workflow.jobs['package-headless-cli'].if;
  });
  for (const jobId of ['macos-app', 'windows-app', 'package-headless-cli']) {
    assert.ok(broken.includes(`.github/workflows/release.yml: ${jobId} is skipped, expected success, when a manual override skips verify; a required build job must run only for a succeeded or legitimately skipped verify`), broken.join('\n'));
  }
  assert.ok(broken.every(problem => !problem.includes('when full verification succeeds')), broken.join('\n'));
  const packaging = changed('release', workflow => { delete workflow.jobs['package-headless-cli'].if; });
  assert.ok(packaging.includes('.github/workflows/release.yml: package-headless-cli does not spell out always() && !cancelled(); a skipped verify in its needs chain suppresses it'), packaging.join('\n'));
  const verifyGate = changed('release', workflow => {
    workflow.jobs['macos-app'].if = "${{ always() && !cancelled() && inputs.publish_cli_to_tag == '' && needs.verify.result == 'success' }}";
  });
  assert.ok(verifyGate.some(problem => problem.includes('macos-app waits for verify but does not handle its skipped result')), verifyGate.join('\n'));
});

test('a required build job spells out its cancellation and upstream gates', () => {
  const noCancellation = changed('release', workflow => {
    workflow.jobs['macos-app'].if = workflow.jobs['macos-app'].if.replace(" && !cancelled()", "");
  });
  assert.deepEqual(noCancellation, ['.github/workflows/release.yml: macos-app does not spell out always() && !cancelled(); a skipped verify in its needs chain suppresses it']);
  const bareAlways = changed('release', workflow => {
    workflow.jobs['windows-app'].if = "${{ always() && !cancelled() && inputs.publish_cli_to_tag == '' }}";
  });
  assert.ok(bareAlways.some(problem => problem.includes('windows-app is success, expected skipped, when remote-memory-bridge is failure on a tag push')), bareAlways.join('\n'));
  assert.ok(bareAlways.some(problem => problem.includes('windows-app is success, expected skipped, when verify fails')), bareAlways.join('\n'));
  const indirect = changed('release', workflow => {
    workflow.jobs['macos-app'].needs = ['remote-memory-bridge'];
    workflow.jobs['macos-app'].if = "${{ always() && !cancelled() && inputs.publish_cli_to_tag == '' && needs.verify.result == 'success' }}";
  });
  assert.ok(indirect.includes('.github/workflows/release.yml: macos-app reads needs.verify.result but only waits for remote-memory-bridge; GitHub reads that as null'), indirect.join('\n'));
  assert.ok(indirect.some(problem => problem.includes('macos-app is skipped, expected success, when full verification succeeds')), indirect.join('\n'));
});

test('a CLI backfill does not start the desktop build chain', () => {
  for (const jobId of ['localization-coverage', 'remote-memory-bridge']) {
    const problems = changed('release', workflow => {
      workflow.jobs[jobId].if = workflow.jobs[jobId].if.replace(" && inputs.publish_cli_to_tag == ''", '');
    });
    assert.deepEqual(problems, [`.github/workflows/release.yml: ${jobId} is success, expected skipped, when a CLI backfill is dispatched; a required build job must run only for a succeeded or legitimately skipped verify`]);
  }
});

test('the release notice lists every result but success', () => {
  const problems = changed('release', workflow => {
    const step = workflow.jobs['release-failure-notice'].steps[0];
    step.run = step.run.replace('.value.result != "success" and .value.result != "skipped"', '(.value.result == "failure" or .value.result == "cancelled")');
  });
  assert.deepEqual(problems, ['.github/workflows/release.yml: release-failure-notice names the results it reports; a result it does not name is reported as none']);
});

test('the lightweight PR job runs the guard and the notice tests', () => {
  const problems = changed('checks', checks => {
    checks.jobs.checks.steps = checks.jobs.checks.steps.map(step => ({ ...step, run: step.run?.replace(/ kode\/scripts\/(?:workflow-guard|main-ci-notice)\.test\.mjs/g, '') }));
  });
  assert.deepEqual(problems, [
    '.github/workflows/pr-checks.yml: the lightweight job does not run workflow-guard.test.mjs',
    '.github/workflows/pr-checks.yml: the lightweight job does not run main-ci-notice.test.mjs',
  ]);
});

test('expressions follow GitHub: case-insensitive strings, loose truthiness, operands returned by && and ||', () => {
  const evaluate = (source, contexts = {}) => run(parse(source), contexts);
  assert.equal(evaluate("'Success' == 'success'"), true);
  assert.equal(evaluate("null == ''"), true);
  assert.equal(evaluate("'a' && 'b'"), 'b');
  assert.equal(evaluate("'' || 'b'"), 'b');
  assert.equal(evaluate('!0'), true);
  assert.equal(evaluate("format('{0}-{1}}}', 'a', 2)"), 'a-2}');
  assert.equal(evaluate("contains(fromJSON('[\"x\",\"Y\"]'), 'y')"), true);
  assert.deepEqual(evaluate('needs.*.result', { needs: { a: { result: 'x' }, b: { result: 'y' } } }), ['x', 'y']);
  assert.throws(() => evaluate("hashFiles('**')"), /not modelled/);
  assert.throws(() => evaluate('runner.os'), /no runner context/);
  assert.throws(() => evaluate('a +'), /cannot read|ends early/);
});

test('a job with needs also requires success unless a status function is used', () => {
  const job = { needs: ['a'], if: "${{ inputs.go == 'yes' }}" };
  const always = { ...job, if: "${{ always() && inputs.go == 'yes' }}" };
  assert.equal(starts(job, { results: { a: 'failure' }, inputs: { go: 'yes' } }), false);
  assert.equal(starts(job, { results: { a: 'success' }, inputs: { go: 'yes' } }), true);
  assert.equal(starts(job, { results: { a: 'success' }, inputs: { go: 'no' } }), false);
  assert.equal(starts(always, { results: { a: 'failure' }, inputs: { go: 'yes' } }), true);
});

test('implicit success() covers skipped ancestors, and status functions read the run', () => {
  const implicit = { needs: ['bridge'] };
  const chain = { bridge: 'success', verify: 'skipped', 'verify-plan': 'success' };
  assert.equal(starts(implicit, { results: { bridge: 'success' } }), true);
  assert.equal(starts(implicit, { results: { bridge: 'success' }, chain }), false, '51806858400: package-headless-cli was skipped');
  assert.equal(starts({ ...implicit, if: "${{ success() }}" }, { results: { bridge: 'success' }, chain }), false);
  assert.equal(run(parse('cancelled()'), { cancelled: true }), true);
  assert.equal(run(parse('cancelled()'), { cancelled: false }), false);
  assert.equal(run(parse('success()'), { needs: { a: { result: 'skipped' } } }), false);
  assert.equal(run(parse('failure()'), { needs: { a: { result: 'failure' } } }), true);
  assert.equal(starts({ needs: ['a'], if: "${{ always() && !cancelled() }}" }, { results: { a: 'success' }, cancelled: true }), false);
});

test('matrix legs come from explicit keys or from include', () => {
  const combined = legs({ strategy: { matrix: { os: ['a', 'b'], n: [1, 2] } } });
  assert.deepEqual(combined.map(({ os, n }) => [os, n]), [['a', 1], ['a', 2], ['b', 1], ['b', 2]]);
  assert.deepEqual(legs({ strategy: { matrix: { include: [{ os: 'a' }, { os: 'b' }] } } }), [{ os: 'a' }, { os: 'b' }]);
  assert.deepEqual(legs({}), [{}]);
  assert.throws(() => legs({ strategy: { matrix: { os: ['a'], include: [{ os: 'b' }] } } }), /not modelled/);
});

test('workflow YAML keeps the on key', () => {
  assert.deepEqual(parseYaml('on:\n  push: [main]\njobs:\n  a:\n    if: ${{ always() }}\n    runs-on: ubuntu-latest\n'),
    { on: { push: ['main'] }, jobs: { a: { if: '${{ always() }}', 'runs-on': 'ubuntu-latest' } } });
  assert.throws(() => parseYaml('jobs: [unclosed'), /needs Ruby/);
});

test('Rust workspace gate rejects narrower paths, features and conditions', () => {
  for (const token of ['kode/vendor/', '--all-features', 'outputs.rust']) {
    const errors = changed('contracts', workflow => {
      for (const step of workflow.jobs['session-contracts'].steps) {
        for (const key of ['run', 'if']) if (step[key]) step[key] = step[key].replaceAll(token, '');
      }
    });
    assert.ok(errors.some(error => error.includes('Rust workspace gate')), token);
  }
});

test('session contracts select Bridge independently of CLI/DSH and workspace compilation', t => {
  const job = committed.contracts.jobs['session-contracts'];
  assert.equal(job.name, 'Session relation contracts');
  const selector = job.steps.find(step => step.id === 'changes').run;
  const condition = pkg => job.steps.find(step => step.run?.startsWith('cargo test --locked -p ' + pkg + ' ')).if;
  assert.equal(condition('kode-bridge'), "steps.changes.outputs.bridge == 'true'");
  assert.equal(condition('kode-cli'), "steps.changes.outputs.coexistence == 'true'");

  // Exercise Bash expansion and Git pathspecs against a real two-commit diff.
  const cwd = mkdtempSync(join(tmpdir(), 'session-paths-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  commit();
  for (const [path, bridge, rust, coexistence = false, electron = false] of [
    ...['bridge', 'core', 'memory', 'protocol', 'relay-protocol', 'relay'].map(pkg =>
      [`kode/crates/kode-${pkg}/src/lib.rs`, true, true, pkg === 'bridge']),
    ...['Cargo.toml', 'kode/Cargo.toml', 'kode/Cargo.lock', 'kode/vendor/vt100-ctt/src/lib.rs']
      .map(path => [path, true, true, path.startsWith('kode/Cargo')]),
    ['kode/apps/shell-electron/main.js', false, false, false, true],
    ['Cargo.lock', true, false],
    ['kode/integrations/dsh/index.js', false, false, true],
    ['kode/apps/mobile/lib/main.dart', false, false],
    ['kode/i18n/en.json', false, false],
    ['kode/crates/kode-core/README.md', false, true],
    ['kode/crates/kode-cli/src/main.rs', false, true],
    ['other/src/lib.rs', false, true],
    ['other/Cargo.toml', false, true],
  ]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), '');
    git('add', '--', path);
    commit();
    const file = join(cwd, '.git', 'outputs');
    writeFileSync(file, '');
    execFileSync('bash', ['-ec', selector], { cwd, env: { ...process.env, GITHUB_OUTPUT: file } });
    const output = readFileSync(file, 'utf8').split('\n');
    for (const [key, expected] of Object.entries({ bridge, rust, coexistence, electron })) {
      assert.equal(output.includes(key + '=true'), expected, path + ' -> ' + key);
    }
  }
});

test('PR edits only restart lightweight checks', () => {
  const { checks, contracts } = committed;
  const events = ['opened', 'ready_for_review', 'reopened', 'synchronize'];
  assert.deepEqual(contracts.on.pull_request.types.toSorted(), events);
  assert.deepEqual(checks.on.pull_request.types.toSorted(), ['edited', ...events]);
  assert.notEqual(checks.concurrency.group, contracts.concurrency.group);
  assert.equal(checks.jobs.checks.name, 'Lightweight PR checks');
  const shell = contracts.jobs['session-contracts'].steps.find(step =>
    step['working-directory'] === 'kode/apps/shell-electron');
  assert.equal(shell.if, "steps.changes.outputs.electron == 'true'");
  assert.match(shell.run, /^npm test$/m);
});
