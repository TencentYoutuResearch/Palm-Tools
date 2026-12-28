#!/usr/bin/env node
/**
 * Check a pull request body for the structured "Local validation" block.
 *
 *   node kode/scripts/check-pr-local-validation.mjs --event "$GITHUB_EVENT_PATH"
 *   node kode/scripts/check-pr-local-validation.mjs --body-file body.md --json
 *
 * The check reads the pull_request event payload locally (no network, no gh
 * call), so it adds seconds to the lightweight PR job rather than queueing an
 * extra runner. Missing fields are reported as ::warning:: annotations and a
 * step-summary record. Ready PRs fail on missing fields. Drafts only warn.
 *
 * Before a merge, `--main <ref>` also requires the base_sha of the block to be
 * the commit that ref names: a validation run on an older main says nothing
 * about the tree the merge will produce.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fixOrRefactor } from './ratchet.mjs';

/** Markdown or bold heading naming the validation section. */
const HEADING = /^[ \t]{0,3}(?:#{1,6}[ \t]*)?(?:[*_]{1,2})?[ \t]*(?:local[ \t]+validation|validation|verification|本地验证|验证(?:结果)?)[ \t]*(?:\*\*)?[ \t]*:?[ \t]*(?:[*_]{1,2})?[ \t]*(?:[（(].*[)）])?[ \t]*$/gim;
const NEXT_HEADING = /^#{1,6}[ \t]+\S/gm;
const SHA = /\b(?:base[_ ]sha|base(?: commit)?|基准(?:提交)?)\s*[:=]\s*[`'"（(]?\s*([0-9a-f]{7,40})\b/i;
const COMMANDS_LABEL = /^[ \t]*(?:[-*][ \t]*)?commands?\s*[:=]\s*(.*)$/im;
const FENCE = /```[^\n]*\n([\s\S]*?)```/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const COMMAND_HINT = /(?:^|[ \t])(?:npm|pnpm|npx|node|cargo|rustup|bash|sh|git|python3?|ruby|actionlint|gh|make)(?:\s|$)|^\.\//;
const countPattern = labels => new RegExp(
  `(?:${labels})\\b[ \\t]*[:=]?[ \\t]*\\*{0,2}[ \\t]*(\\d+)` +
  `|\\*{0,2}(\\d+)[ \\t]*\\*{0,2}[ \\t]*(?:pre-existing[ \\t]+)?(?:${labels})\\b(?![ \\t]*[:=])`, 'i');
const COUNTS = {
  passed: countPattern('pass(?:ed)?|success(?:ful)?'),
  failed: countPattern('fail(?:ed)?|failures?|errors?'),
  skipped: countPattern('skip(?:ped)?|ignored?'),
};
export const FIELD_NAMES = ['Local validation block', 'base_sha', 'commands', 'passed', 'failed', 'skipped'];

/** Extract the validation section so counts from other sections cannot satisfy it. */
export function validationBlock(body) {
  HEADING.lastIndex = 0;
  const heading = HEADING.exec(body ?? '');
  if (!heading) return null;
  const start = heading.index + heading[0].length;
  NEXT_HEADING.lastIndex = start;
  const next = NEXT_HEADING.exec(body);
  return { heading: heading[0].trim(), text: body.slice(start, next ? next.index : Math.min(body.length, start + 6000)) };
}

function readCount(text, pattern) {
  const match = pattern.exec(text);
  return match ? Number(match[1] ?? match[2]) : null;
}

function readCommands(text) {
  const label = COMMANDS_LABEL.exec(text);
  const labeled = label?.[1]?.trim();
  const fenced = [...text.matchAll(FENCE)].flatMap(match => match[1].split('\n'));
  const inline = [...text.matchAll(INLINE_CODE)].map(match => match[1].trim());
  const candidates = [...(labeled ? [labeled, ...inline] : inline), ...fenced]
    .map(value => value.replace(/^\s*[-*]\s*/, '').replace(/^[-*]{2}|[-*]{2}$/g, '').trim())
    .filter(value => COMMAND_HINT.test(value));
  return [...new Set(candidates)];
}

/** Machine-checkable existence check for the block and its required fields. */
export function evaluateBody(body, title = '', paths = []) {
  const section = validationBlock(body);
  const fields = { base_sha: null, commands: [], passed: null, failed: null, skipped: null };
  if (!section) return { heading: null, fields, missing: [...FIELD_NAMES], ok: false };
  fields.base_sha = SHA.exec(section.text)?.[1] ?? null;
  fields.commands = readCommands(section.text);
  for (const name of ['passed', 'failed', 'skipped']) fields[name] = readCount(section.text, COUNTS[name]);
  const missing = FIELD_NAMES.slice(1).filter(name => {
    const value = fields[name];
    return Array.isArray(value) ? value.length === 0 : value === null;
  });
  const shared = paths.some(path => /^kode\/crates\/kode-(memory|core|protocol|relay-protocol)\//.test(path));
  const rust = paths.some(path => /^kode\/(crates\/|vendor\/|apps\/gui\/src-tauri\/|Cargo\.(toml|lock)$|rust-toolchain\.toml$)|\.rs$/.test(path));
  if (rust && !fields.commands.some(command => /(?:^|[\s/])verify\.mjs\b|(?:^|\s)--workspace\b|\bdesktop-engine\b/.test(command))) {
    missing.push('Rust commands (verify.mjs, --workspace or desktop-engine)');
  }
  const declaration = name => new RegExp(
    `^[ \\t]*(?:[-*][ \\t]+)?${name}[ \\t]*:[ \\t]*(\\S[^\\r\\n]*)`, 'im',
  ).exec(section.text)?.[1].trim();
  const impact = fixOrRefactor(title);
  const labels = impact ? ['write source', 'read source', 'consumers'] : shared ? ['consumers'] : [];
  for (const label of labels) {
    fields[label] = declaration(label) ?? null;
    if (!fields[label]) missing.push(label);
  }
  if (impact) {
    fields['fallback or guard removed'] = declaration('fallback or guard removed')?.toLowerCase() ?? null;
    if (!['yes', 'no'].includes(fields['fallback or guard removed'])) {
      missing.push('fallback or guard removed (yes/no)');
    }
    if (fields['fallback or guard removed'] === 'yes') {
      fields['replacement invariant'] = declaration('replacement invariant') ?? null;
      if (!fields['replacement invariant'] || /^(?:none|n\/?a|-)$/i.test(fields['replacement invariant'])) {
        missing.push('replacement invariant');
      }
    }
  }
  return { heading: section.heading, fields, missing, ok: missing.length === 0 };
}

function readPullRequest(options, env) {
  if (options.body !== undefined) return { body: options.body };
  if (options['body-file']) return { body: readFileSync(resolve(options['body-file']), 'utf8') };
  const eventPath = options.event ?? env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error('provide --body, --body-file, --event or GITHUB_EVENT_PATH');
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  if (!event.pull_request) throw new Error('event payload has no pull_request object');
  return event.pull_request;
}

function summary(result) {
  const lines = ['## Local validation (PR body)', '',
    `- Structured block: ${result.heading ? `\`${result.heading}\`` : 'missing'}`,
    `- base_sha: \`${result.fields.base_sha ?? 'missing'}\``,
    `- commands: ${result.fields.commands.length || 'missing'}`,
    `- passed / failed / skipped: ${result.fields.passed ?? 'missing'} / ${result.fields.failed ?? 'missing'} / ${result.fields.skipped ?? 'missing'}`,
    `- Status: ${result.ok ? 'complete' : `incomplete (${result.missing.join(', ')})`}`, ''];
  if (result.fields.commands.length) lines.push(...result.fields.commands.map(command => `- \`${command}\``), '');
  if (!result.ok) lines.push('Add the missing fields to `## Local validation`. Use `Fallback or guard removed: yes/no` and give a `Replacement invariant` when the answer is yes.', '');
  return lines.join('\n');
}

/**
 * Compare the base_sha of the body with the commit `main` names.
 * Returns null when they are the same commit. Otherwise it returns the two
 * commits, with `unknown` set when no local commit matches the base_sha.
 */
export function staleBase(body, main, { cwd = process.cwd(), run = execFileSync } = {}) {
  const base = SHA.exec(validationBlock(body)?.text ?? '')?.[1];
  if (!base) return null;
  const commit = ref => run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, encoding: 'utf8' }).trim();
  const expected = commit(main);
  let actual;
  try { actual = commit(base); } catch { return { base, main: expected, unknown: true }; }
  return actual === expected ? null : { base: actual, main: expected };
}

export function main(argv = process.argv.slice(2), env = process.env, { cwd } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      event: { type: 'string' }, body: { type: 'string' }, 'body-file': { type: 'string' },
      title: { type: 'string' }, strict: { type: 'boolean' }, json: { type: 'boolean' },
      main: { type: 'string' }, 'diff-base': { type: 'string' },
    },
  });
  const pr = readPullRequest(values, env);
  const title = values.title ?? pr.title ?? '';
  const strict = pr.draft !== true && (values.strict || pr.draft === false || fixOrRefactor(title));
  const paths = values['diff-base'] ? execFileSync('git',
    ['diff', '--name-only', '--no-renames', '-z', values['diff-base'], 'HEAD', '--'],
    { cwd, encoding: 'utf8' }).split('\0').filter(Boolean) : [];
  const result = evaluateBody(pr.body ?? '', title, paths);
  // A base that is not the current main fails whatever --strict says: the
  // caller asked for the comparison in order to gate a merge on it.
  const stale = values.main ? staleBase(pr.body ?? '', values.main, cwd === undefined ? {} : { cwd }) : null;
  if (stale) {
    const message = stale.unknown
      ? `base_sha ${stale.base} does not name a commit in this repository; validate on the current main and update the PR body`
      : `base_sha ${stale.base.slice(0, 8)} is not the current main (${stale.main.slice(0, 8)}); validate again on the current main and update the PR body`;
    console.log(env.GITHUB_ACTIONS === 'true' ? `::error title=Local validation::${message}` : `error: ${message}`);
    return 1;
  }
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    // Plain text outside Actions: unit tests call main() with a synthetic env,
    // so their output can never be mistaken for workflow commands.
    const annotations = env.GITHUB_ACTIONS === 'true';
    for (const field of result.missing) {
      console.log(annotations
        ? `::${strict ? 'error' : 'warning'} title=Local validation::PR body is missing ${field} in its Local validation block.`
        : `warning: PR body is missing ${field} in its Local validation block.`);
    }
    console.log(result.ok
      ? `Local validation block found (${result.heading}); ${result.fields.commands.length} command(s), passed ${result.fields.passed}, failed ${result.fields.failed}, skipped ${result.fields.skipped}.`
      : `Local validation block incomplete: ${result.missing.join(', ')}.`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(result));
  }
  return strict && !result.ok ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
