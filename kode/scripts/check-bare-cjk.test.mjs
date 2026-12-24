import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dictionaryKeys, evaluate, findBareCjk, isScannable, main, maskComments, readAllowlist, stringLiterals } from './check-bare-cjk.mjs';

const file = 'kode/integrations/dsh/src/agent-client/example.js';
const source = `// 注释里的中文不算
/* 块注释 中文 */
const label = '未翻译的中文'
const localized = kodeT('已翻译的中文')
const templated = kodeT(\`共 \${count} 个会话\`)
const url = 'https://example.com/路径'
const pattern = /中文\\/正则/g
const protocol = '企业微信'
// i18n-allow-next-line: WeCom protocol event name
const event = '企微回调'
export const ok = localized
`;

test('masks comments and regexes without shifting string offsets', () => {
  const masked = maskComments(source);
  assert.equal(masked.length, source.length);
  assert.doesNotMatch(masked, /注释里的中文/);
  assert.doesNotMatch(masked, /块注释/);
  assert.doesNotMatch(masked, /正则/);
  assert.match(masked, /'未翻译的中文'/);
  const tokens = stringLiterals(masked).map(token => token.text);
  assert.ok(tokens.includes('未翻译的中文'));
  assert.ok(tokens.includes('https://example.com/路径'));
  assert.equal(masked.slice(0, masked.indexOf("'未翻译的中文'")).split('\n').length, 3);
});

test('reports only bare literals outside kodeT(), comments, allowlist and suppressions', () => {
  const findings = findBareCjk(source, { file, allowlist: [{ text: '企业微信' }] });
  assert.deepEqual(findings.map(({ line, text }) => [line, text]), [
    [3, '未翻译的中文'], [6, 'https://example.com/路径'],
  ]);
  const suppressed = source.replace('// i18n-allow-next-line: WeCom protocol event name', '// unrelated comment');
  assert.ok(findBareCjk(suppressed, { file }).some(f => f.text === '企微回调'));
  assert.deepEqual(findBareCjk('const a = kodeT(\n  \'换行调用\'\n)\n', { file }), []);
});

test('excludes test, fixture and generated files and honors the checked-in allowlist', () => {
  for (const path of ['kode/a.js', 'kode/apps/gui/src/App.ts', 'kode/lib/x.mjs', 'kode/ui/Box.jsx']) {
    assert.equal(isScannable(path), true, path);
  }
  for (const path of ['kode/test/a.test.js', 'kode/scripts/a.test.mjs', 'kode/__tests__/a.js',
    'kode/dist/bundle.js', 'kode/apps/gui/src/lib/locales/messages.ts', 'README.md', 'kode/a.min.js',
    'kode/integrations/dsh/packages/chat/client.js', 'kode/integrations/dsh/packages/browser/client.js',
    'kode/integrations/dsh/scripts/i18n-table.js']) {
    assert.equal(isScannable(path), false, path);
  }
  assert.equal(isScannable('kode/integrations/dsh/packages/chat/usage-island.js'), true,
    'the generated bundle is excluded but its inlined source is still scanned');
  const allowlist = readAllowlist();
  assert.ok(allowlist.every(entry => entry.text && entry.reason && entry.files?.length));
  assert.equal(findBareCjk("const name = '混元'", {
    file: 'kode/apps/shell-electron/package.mjs', allowlist,
  }).length, 0);
  assert.equal(findBareCjk("const name = '混元'", { file, allowlist }).length, 1);
});

test('Client locale dictionary keys are exempt only in locale-wrapped sources', t => {
  const island = 'kode/integrations/dsh/packages/chat/usage-island.js';
  const client = 'kode/integrations/dsh/src/agent-client/settings-page.js';
  const dictionary = new Set(['统计与额度说明']);
  const text = "const label = '统计与额度说明'\nconst bare = '未收录的新文案'\n";
  assert.deepEqual(findBareCjk(text, { file: island, dictionary }).map(f => f.text), ['未收录的新文案']);
  assert.deepEqual(findBareCjk(text, { file: client, dictionary }).map(f => f.text), ['未收录的新文案']);
  assert.deepEqual(findBareCjk(text, { file: 'kode/apps/gui/src/App.ts', dictionary }).map(f => f.text),
    ['统计与额度说明', '未收录的新文案'], 'a dictionary key is still bare copy outside the Client surfaces');
  const root = mkdtempSync(join(tmpdir(), 'kode-bare-cjk-dict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'kode/integrations/dsh/locale/table'), { recursive: true });
  writeFileSync(join(root, 'kode/integrations/dsh/locale/table/messages.json'),
    JSON.stringify({ messages: { '统计与额度说明': { en: 'Usage and quota notes' } } }));
  assert.deepEqual([...dictionaryKeys(root)], ['统计与额度说明']);
  assert.deepEqual([...dictionaryKeys(join(root, 'missing'))], []);
});

test('evaluate() reads changed paths from a fixture root and main() records findings', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-bare-cjk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const relativePath = 'src/view.js';
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, relativePath), "const label = '裸中文'\n");
  writeFileSync(join(root, 'src/view.test.js'), "const label = '测试'\n");
  const list = join(root, 'changed.nul');
  writeFileSync(list, ['src/view.js', 'src/view.test.js', 'src/gone.js'].join('\0') + '\0');
  const result = evaluate(['src/view.js', 'src/view.test.js', 'src/gone.js'], { root, allowlist: [] });
  assert.deepEqual(result.scanned, ['src/view.js']);
  assert.deepEqual(result.findings.map(f => f.text), ['裸中文']);
  const summary = join(root, 'summary.md');
  assert.equal(main(['--files-file', list, '--root', root], { GITHUB_STEP_SUMMARY: summary }), 1);
  assert.match(readFileSync(summary, 'utf8'), /Bare CJK scan/);
  assert.match(readFileSync(summary, 'utf8'), /Scanned 1 changed source file\(s\)/);
  assert.match(readFileSync(summary, 'utf8'), /裸中文/);
  writeFileSync(join(root, relativePath), "const label = kodeT('已翻译')\n");
  assert.equal(main(['--files-file', list, '--root', root, '--warn'], {}), 0);
});

test('CLI is strict by default and soft with --warn', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-bare-cjk-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'view.js'), "const label = '裸中文'\n");
  const list = join(root, 'changed.nul');
  writeFileSync(list, 'view.js\0');
  const args = ['--files-file', list, '--root', root];
  assert.equal(main(args, {}), 1);
  assert.equal(main([...args, '--warn'], {}), 0);
  assert.equal(JSON.parse(capture([...args, '--json'])).findings.length, 1);
  assert.match(capture(args, { GITHUB_ACTIONS: 'true' }), /::error file=view\.js,line=1::/);
  assert.doesNotMatch(capture(args, {}), /::error/);
});

function capture(args, env = {}) {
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
