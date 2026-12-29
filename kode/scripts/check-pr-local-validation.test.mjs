import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluateBody, main, validationBlock } from './check-pr-local-validation.mjs';

const complete = `## Summary

Gate the PR body.

## Local validation

- base_sha: \`1646c8f7\`
- commands: \`node --test kode/scripts/check-bare-cjk.test.mjs\`, \`git diff --check\`
- passed: 12, failed: 0, skipped: 0

## Release Note

English release note.
`;

test('accepts a structured Local validation block with all fields', () => {
  const result = evaluateBody(complete);
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.equal(result.fields.base_sha, '1646c8f7');
  assert.deepEqual(result.fields.commands, [
    'node --test kode/scripts/check-bare-cjk.test.mjs', 'git diff --check',
  ]);
  assert.equal(result.fields.passed, 12);
  assert.equal(result.fields.failed, 0);
  assert.equal(result.fields.skipped, 0);
});

test('recognizes equivalent headings, fenced commands and count-first wording', () => {
  for (const heading of ['## Validation', '**Local validation:**', '### 验证结果（rebase 前 `0b63de4a`）']) {
    const body = `${heading}\n\n\`\`\`\nnode --test kode/scripts/check-bare-cjk.test.mjs\n\`\`\`\n\nbase_sha: 9cd15d26\n1854 tests, 1812 pass, **0 fail**, 41 skipped\n`;
    assert.equal(evaluateBody(body).ok, true, heading);
  }
  const block = validationBlock(complete);
  assert.equal(block.heading, '## Local validation');
  assert.match(block.text, /base_sha/);
  assert.doesNotMatch(block.text, /Release Note/);
});

test('reports every missing field without inventing values from other sections', () => {
  const result = evaluateBody('## Validation\n\n- `npm test`: 92 passed, 0 failed\n\n## Release Note\n\nbase_sha: 1646c8f7, 7 skipped\n');
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['base_sha', 'skipped']);
  assert.equal(result.fields.passed, 92);
  assert.equal(result.fields.failed, 0);
  assert.equal(evaluateBody('no validation section').missing.length, 6);
  assert.equal(evaluateBody('').ok, false);
});

test('reads the pull_request event payload and records warnings/summary', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kode-pr-body-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, 'event.json');
  const summary = join(directory, 'summary.md');
  writeFileSync(event, JSON.stringify({ pull_request: { body: complete } }));
  assert.equal(main(['--event', event], { GITHUB_STEP_SUMMARY: summary }), 0);
  assert.match(readSummary(summary), /Status: complete/);
  writeFileSync(event, JSON.stringify({ pull_request: { body: '## Local validation\n\n- base_sha: `1646c8f7`\n' } }));
  assert.equal(main(['--event', event, '--strict'], { GITHUB_STEP_SUMMARY: summary }), 1);
  assert.equal(main(['--event', event], { GITHUB_STEP_SUMMARY: summary }), 0);
  assert.match(readSummary(summary), /incomplete \(commands, passed, failed, skipped\)/);
});

function readSummary(path) {
  return readFileSync(path, 'utf8');
}

test('json output is machine readable', () => {
  const result = JSON.parse(capture(['--body', complete, '--json']));
  assert.equal(result.ok, true);
  assert.equal(result.fields.base_sha, '1646c8f7');
});

test('emits workflow annotations only inside Actions', () => {
  const args = ['--body', '## Local validation\n\n- base_sha: `1646c8f7`\n'];
  assert.match(capture(args), /::warning title=Local validation::/, 'with GITHUB_ACTIONS=true');
  assert.doesNotMatch(capture(args, {}), /::warning/, 'outside Actions');
});

function capture(args, env = { GITHUB_ACTIONS: 'true' }) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    main(args, env);
  } finally {
    console.log = log;
  }
  return lines.join('\n');
}

test('fix and refactor require impact declarations and a replacement invariant when removing a guard', () => {
  const body = '## Local validation\nbase_sha: bcca13b7\ncommand: node --test\n1 passed, 0 failed, 0 skipped'
  for (const title of ['fix: preserve links', 'refactor(bridge)!: centralize links']) {
    assert.equal(evaluateBody(body, title).ok, false)
    const impact = body + '\n- Write source: Bridge\n- Read source: session tree\n- Consumers: DSH, GUI and relay'
    assert.equal(evaluateBody(impact + '\n- Fallback or guard removed: no', title).ok, true)
    const removal = impact + '\n- Fallback or guard removed: yes'
    assert.deepEqual(evaluateBody(removal, title).missing, ['replacement invariant'])
    assert.equal(evaluateBody(removal + '\n- Replacement invariant: links persist before publication', title).ok, true)
  }
})

test('separate count fields cannot borrow a previous line’s number', () => {
  const body = '## Local validation\nbase_sha: bcca13b7\ncommands: node --test\npassed: 94\nfailed: 0\nskipped: 1'
  const { passed, failed, skipped } = evaluateBody(body).fields
  assert.deepEqual({ passed, failed, skipped }, { passed: 94, failed: 0, skipped: 1 })
})

test('--main rejects a base_sha that is not the commit main names', t => {
  const repository = mkdtempSync(join(tmpdir(), 'kode-pr-base-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  writeFileSync(join(repository, 'a.txt'), '1\n');
  git('add', 'a.txt');
  git('commit', '--quiet', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repository, 'a.txt'), '2\n');
  git('add', 'a.txt');
  git('commit', '--quiet', '-m', 'main moves on');
  const head = git('rev-parse', 'HEAD');
  const body = sha => complete.replace('1646c8f7', sha);
  const quiet = { ...process.env, GITHUB_ACTIONS: 'false' };
  const check = argv => main(argv, quiet, { cwd: repository });
  assert.equal(check(['--body', body(head), '--main', 'HEAD']), 0, 'a base that is the current main passes');
  assert.equal(check(['--body', body(base), '--main', 'HEAD']), 1, 'a base behind main fails even without --strict');
  assert.equal(check(['--body', body(base)]), 0, 'without --main the base is not compared');
  assert.equal(check(['--body', body('0123456789abcdef0123456789abcdef01234567'), '--main', 'HEAD']), 1, 'a base that names no commit fails');
})

test('Draft only warns even in strict mode, ready feature PRs fail', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kode-ready-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const event = join(dir, 'event.json');
  const args = ['--event', event, '--strict'];
  for (const draft of [true, false]) {
    writeFileSync(event, JSON.stringify({ pull_request: { title: 'feat: new API', draft, body: '' } }));
    assert.equal(main(args, {}), draft ? 0 : 1);
    assert.match(capture(args), draft ? /::warning/ : /::error/);
  }
});

test('shared Rust consumers and closure commands apply independently of title', () => {
  for (const name of ['memory', 'core', 'protocol', 'relay-protocol']) {
    const paths = ['kode/crates/kode-' + name + '/src/lib.rs'];
    assert.equal(evaluateBody(complete, 'feat: API', paths).missing.length, 2);
    for (const command of ['node scripts/verify.mjs', 'cargo check --workspace', 'cargo test --features kode-cli/desktop-engine']) {
      const body = complete.replace('git diff --check', command).replace('## Release Note', 'Consumers: CLI\n## Release Note');
      assert.equal(evaluateBody(body, 'feat: API', paths).ok, true);
    }
  }
  assert.equal(evaluateBody(complete, '', ['kode/crates/kode-cli/src/main.rs']).missing.length, 1);
});
