#!/usr/bin/env node
/**
 * Annotate a main CI run in which a job did not succeed.
 *
 *   node kode/scripts/main-ci-notice.mjs
 *
 * The main-failure-notice job of ci.yml runs this script. It names every job
 * that did not succeed so that the GitHub watch flow can tell a test failure
 * from a runner that was never assigned, without opening the run.
 *
 * The legs come from the jobs API, not from `needs`: `needs.<job>.result`
 * collapses a matrix into one value, and a leg that never got a runner makes
 * that value `abandoned` for the whole job, even when another leg of the same
 * job failed a test. In run 51769796887 `Headless CLI (windows-latest)`
 * failed a kode-memory test while the `macos-15` leg was abandoned, and
 * `needs.headless.result` said only `abandoned`. When the API cannot be read
 * the `needs` results are listed instead, with that limitation spelled out.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** A job that succeeded, or that the workflow decided not to run. */
const SETTLED = new Set(['success', 'skipped']);

/** `needs` entries whose job did not succeed, in workflow order. */
export function unfinishedNeeds(needs) {
  return Object.entries(needs ?? {}).filter(([, job]) => !SETTLED.has(job.result));
}

/** Jobs of the run that did not succeed. A job still running has no conclusion yet. */
export function unfinishedJobs(jobs) {
  return (jobs ?? []).filter(job => job.conclusion != null && !SETTLED.has(job.conclusion));
}

/**
 * A leg cancelled before a runner was assigned never ran a step. GitHub
 * stops waiting for a hosted runner after about 15 minutes and reports the
 * job as cancelled with no runner.
 */
export function describeJob(job) {
  if (job.conclusion === 'cancelled' && !job.runner_name) {
    return { name: job.name, state: 'abandoned', detail: 'cancelled before a runner was assigned' };
  }
  return { name: job.name, state: job.conclusion, detail: '' };
}

/** The annotation and the step summary of the notice. */
export function compose({ needs, jobs, sha, runId, runUrl }) {
  const head = [`- Commit: \`${sha}\``, `- Run: ${runUrl} (id ${runId})`];
  let body;
  let message;
  if (jobs) {
    const described = unfinishedJobs(jobs).map(describeJob);
    body = described.length
      ? ['- Jobs that did not succeed:', ...described.map(job => `  - \`${job.name}\`: ${job.state}${job.detail ? `, ${job.detail}` : ''}`)]
      : ['- Every job succeeded.'];
    message = described.map(job => (job.detail ? `${job.name} ${job.state}: ${job.detail}` : `${job.name} ${job.state}`)).join('; ');
  } else {
    // Without the API each matrix is one value again, so say what that hides.
    const results = unfinishedNeeds(needs).map(([id, job]) => `${id}=${job.result}`);
    body = ['- Job results (each matrix as one value):', ...results.map(result => `  - ${result}`),
      '- The jobs API could not be read, so the legs are not listed. A matrix reported as `abandoned` had a leg that was never assigned a runner, and that value stands for the whole matrix even when another leg of it failed. Open the run to see every job.'];
    message = results.join(', ');
  }
  const passed = message === '';
  const hidden = !passed && !jobs ? 'The legs of a matrix are not listed; open the run to see them. ' : '';
  return {
    level: passed ? 'notice' : 'error',
    title: passed ? 'Main CI' : 'Main CI did not pass',
    message: `Main CI ${passed ? 'passed' : 'did not pass'} at ${sha} (run ${runId})${passed ? '. ' : `: ${message}. `}${hidden}See ${runUrl}`,
    summary: [`## Main CI ${passed ? 'passed' : 'did not pass'}`, '', ...head, ...body, '',
      // GitHub notifies repository watchers of a failed run by itself; the watch flow reads this notice.
      ...(passed ? [] : ['No webhook or bot credential is configured in this workflow; the existing Kode GitHub watch flow surfaces the notification in the main session.']),
    ].join('\n'),
  };
}

function listJobs(repository, runId) {
  const response = execFileSync('gh', ['api',
    `repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(response).jobs;
}

function main() {
  const { NEEDS, HEAD_SHA, RUN_ID, RUN_URL, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
  let jobs;
  try {
    jobs = listJobs(GITHUB_REPOSITORY, RUN_ID);
  } catch (error) {
    const reason = error.stderr?.toString().trim().split('\n')[0] ?? error.message;
    console.error(`The jobs API could not be read; listing the needs results instead: ${reason}`);
  }
  const report = compose({ needs: JSON.parse(NEEDS ?? '{}'), jobs, sha: HEAD_SHA, runId: RUN_ID, runUrl: RUN_URL });
  console.log(`::${report.level} title=${report.title}::${report.message}`);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${report.summary}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
