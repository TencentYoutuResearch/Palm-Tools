import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compose, describeJob, unfinishedJobs, unfinishedNeeds } from './main-ci-notice.mjs';

const script = fileURLToPath(new URL('./main-ci-notice.mjs', import.meta.url));
const RUN = { sha: 'd9b1f3c4', runId: '51769796887', runUrl: 'https://github.example/owner/repo/actions/runs/51769796887' };
const ran = (name, conclusion) => ({ id: 1, name, conclusion, runner_name: 'GitHub Actions 1000009504', steps: [{}] });
// A leg that never got a runner, as the jobs API returns it: cancelled, no runner, no step.
const abandoned = name => ({ id: 2, name, conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] });
// Run 51769796887: the Windows headless leg failed a kode-memory test, and both macOS legs waited 15 minutes for a runner.
const JOBS = [
  ran('Frontend & DSH', 'success'),
  abandoned('Electron desktop engine and package (macos-15)'),
  ran('Headless CLI (windows-latest)', 'failure'),
  ran('Electron desktop engine and package (windows-latest)', 'success'),
  ran('Headless CLI (ubuntu-latest)', 'success'),
  abandoned('Headless CLI (macos-15)'),
  { id: 3, name: 'Main CI failure notice', conclusion: null, runner_name: 'GitHub Actions 1000009510', steps: [] },
  ran('Detect desktop-relevant changes', 'success'),
  ran('specops', 'success'),
];
// What the needs context of that run said: one value per job, the Windows failure included in `abandoned`.
const NEEDS = {
  changes: { result: 'success' }, headless: { result: 'abandoned' }, frontend: { result: 'success' },
  specops: { result: 'success' }, electron: { result: 'abandoned' },
};

test('every need but success is unfinished, abandoned included', () => {
  assert.deepEqual(unfinishedNeeds({ ...NEEDS, extra: { result: 'skipped' }, other: { result: 'failure' } }),
    [['headless', { result: 'abandoned' }], ['electron', { result: 'abandoned' }], ['other', { result: 'failure' }]]);
  assert.deepEqual(unfinishedNeeds({ a: { result: 'success' }, b: { result: 'skipped' } }), []);
  // A job still running has no conclusion; the notice itself is one.
  assert.deepEqual(unfinishedJobs(JOBS).map(job => job.name),
    ['Electron desktop engine and package (macos-15)', 'Headless CLI (windows-latest)', 'Headless CLI (macos-15)']);
});

test('a leg cancelled before a runner was assigned is reported as abandoned', () => {
  assert.deepEqual(describeJob(abandoned('Headless CLI (macos-15)')), {
    name: 'Headless CLI (macos-15)', state: 'abandoned', detail: 'cancelled before a runner was assigned',
  });
  assert.deepEqual(describeJob({ ...ran('Headless CLI (macos-15)', 'cancelled'), steps: [{ name: 'Run cargo test' }] }),
    { name: 'Headless CLI (macos-15)', state: 'cancelled', detail: '' });
  assert.deepEqual(describeJob(ran('Headless CLI (windows-latest)', 'failure')), { name: 'Headless CLI (windows-latest)', state: 'failure', detail: '' });
});

test('the notice names every leg, so a test failure is not read as a missing runner', () => {
  const report = compose({ needs: NEEDS, jobs: JOBS, ...RUN });
  assert.equal(report.level, 'error');
  assert.equal(report.message, `Main CI did not pass at d9b1f3c4 (run 51769796887): Electron desktop engine and package (macos-15) abandoned: `
    + 'cancelled before a runner was assigned; Headless CLI (windows-latest) failure; '
    + 'Headless CLI (macos-15) abandoned: cancelled before a runner was assigned. '
    + 'See https://github.example/owner/repo/actions/runs/51769796887');
  assert.equal(report.summary, [
    '## Main CI did not pass',
    '',
    '- Commit: `d9b1f3c4`',
    '- Run: https://github.example/owner/repo/actions/runs/51769796887 (id 51769796887)',
    '- Jobs that did not succeed:',
    '  - `Electron desktop engine and package (macos-15)`: abandoned, cancelled before a runner was assigned',
    '  - `Headless CLI (windows-latest)`: failure',
    '  - `Headless CLI (macos-15)`: abandoned, cancelled before a runner was assigned',
    '',
    'No webhook or bot credential is configured in this workflow; the existing Kode GitHub watch flow surfaces the notification in the main session.',
  ].join('\n'));
});

test('without the jobs API the needs results are listed with what they hide', () => {
  const report = compose({ needs: NEEDS, ...RUN });
  assert.equal(report.level, 'error');
  assert.equal(report.message, 'Main CI did not pass at d9b1f3c4 (run 51769796887): headless=abandoned, electron=abandoned. '
    + 'The legs of a matrix are not listed; open the run to see them. '
    + 'See https://github.example/owner/repo/actions/runs/51769796887');
  assert.match(report.summary, /- Job results \(each matrix as one value\):\n  - headless=abandoned\n  - electron=abandoned\n/);
  assert.match(report.summary, /even when another leg of it failed\. Open the run to see every job\./);
});

test('a run in which every job succeeded is not reported as a failure', () => {
  const report = compose({ needs: { a: { result: 'success' } }, jobs: JOBS.filter(job => job.conclusion === 'success'), ...RUN });
  assert.equal(report.level, 'notice');
  assert.equal(report.title, 'Main CI');
  assert.equal(report.message, `Main CI passed at d9b1f3c4 (run 51769796887). See ${RUN.runUrl}`);
  assert.match(report.summary, /## Main CI passed\n\n- Commit[^\n]*\n- Run:[^\n]*\n- Every job succeeded\./);
});

/** Runs the script with a `gh` stub first on PATH that records its arguments and prints `reply`. */
function notice(t, { reply, fail = false, needs = NEEDS }) {
  const directory = mkdtempSync(join(tmpdir(), 'kode-notice-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'jobs.json');
  const summary = join(directory, 'summary.md');
  const args = join(directory, 'args');
  writeFileSync(fixture, JSON.stringify({ jobs: reply }));
  const gh = join(directory, 'gh');
  writeFileSync(gh, `#!/bin/sh\necho "$@" > '${args}'\n${fail ? 'echo "HTTP 403: Resource not accessible" >&2; exit 1' : `cat '${fixture}'`}\n`);
  chmodSync(gh, 0o755);
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, GH_TOKEN: 'token', NEEDS: JSON.stringify(needs),
      HEAD_SHA: RUN.sha, RUN_ID: RUN.runId, RUN_URL: RUN.runUrl, GITHUB_REPOSITORY: 'owner/repo', GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, stderr: result.stderr, args: readFileSync(args, 'utf8').trim(), summary: readFileSync(summary, 'utf8') };
}

test('the job lists the legs of its run through the jobs API', t => {
  const { stdout, args, summary } = notice(t, { reply: JOBS });
  assert.equal(args, 'api repos/owner/repo/actions/runs/51769796887/jobs?filter=latest&per_page=100');
  const report = compose({ needs: NEEDS, jobs: JOBS, ...RUN });
  assert.equal(stdout, `::error title=${report.title}::${report.message}\n`);
  assert.equal(summary, `${report.summary}\n`);
});

test('a jobs API that cannot be read falls back to the needs results and still reports the run', t => {
  const { stdout, stderr, summary } = notice(t, { reply: [], fail: true });
  const report = compose({ needs: NEEDS, ...RUN });
  assert.equal(stdout, `::error title=${report.title}::${report.message}\n`);
  assert.match(stderr, /The jobs API could not be read; listing the needs results instead: .*HTTP 403: Resource not accessible/);
  assert.equal(summary, `${report.summary}\n`);
});
