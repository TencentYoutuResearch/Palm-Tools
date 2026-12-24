#!/usr/bin/env node
/**
 * Scan changed JS/JSX/TS files for bare Chinese string literals that bypass
 * kodeT(), the Kode Client locale namespace.
 *
 *   node kode/scripts/check-bare-cjk.mjs --base HEAD^1
 *   node kode/scripts/check-bare-cjk.mjs --files-file "$RUNNER_TEMP/changed-i18n"
 *
 * Comments, test files, generated bundles and kodeT(...) calls are ignored.
 * Exceptions are explicit: exact literals in bare-cjk-allowlist.json, or a
 * `// i18n-allow-next-line: <reason>` comment directly above the literal.
 * Findings exit 1 (or only warn with --warn) and are written to the step summary.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ALLOWLIST_PATH = new URL('./bare-cjk-allowlist.json', import.meta.url);
const CJK = /[㐀-䶿一-鿿豈-﫿]/u;
const SOURCE_FILE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|e2e|spec)(?:\/|$)|[._-](?:test|spec)\.[cm]?[jt]sx?$/i;
const GENERATED_PATH = /(?:^|\/)(?:node_modules|dist|build|vendor|coverage|target|locales?|i18n)(?:\/|$)|\.min\.[cm]?js$/i;
// Checked-in Client bundles are generated from the sources above; scanning
// both would double-report every literal and hide new findings in the noise.
const GENERATED_BUNDLE = /^kode\/integrations\/dsh\/packages\/[^/]+\/client\.js$/;
// The coverage-report generator holds Chinese markdown prose, not runtime UI
// copy; its dictionary is validated by `npm run i18n:check` instead.
const DOC_GENERATOR = /^kode\/integrations\/dsh\/scripts\/i18n-table\.js$/;
const KODET_BEFORE = /\bkodeT\s*\(\s*$/;
// Client sources render display copy through the locale-wrapped h (agent-client)
// or islandH (inlined Chat sources), so exact Chinese dictionary keys are
// already localized. Any other Chinese literal there is still bare copy.
const CLIENT_COPY_PATH = /^kode\/integrations\/dsh\/(?:src\/agent-client(?:\/|\.js)|packages\/chat\/usage-island\.js)/;
const TABLE_PATH = 'kode/integrations/dsh/locale/table/messages.json';
const SUPPRESSION = /\/\/[ \t]*i18n-allow-(?:next-line|line)[ \t]*:[ \t]*\S/;
const QUOTES = new Set(["'", '"', '`']);

export const isScannable = path => SOURCE_FILE.test(path) && !TEST_PATH.test(path) && !GENERATED_PATH.test(path)
  && !GENERATED_BUNDLE.test(path) && !DOC_GENERATOR.test(path);

/** Replace comments (and regex literals) with spaces, preserving offsets/newlines. */
export function maskComments(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
  };
  let i = 0;
  let previous = '';
  while (i < source.length) {
    const ch = source[i], next = source[i + 1];
    if (ch === '/' && next === '/') {
      let end = source.indexOf('\n', i + 2);
      if (end === -1) end = source.length;
      blank(i, end); i = end; continue;
    }
    if (ch === '/' && next === '*') {
      let end = source.indexOf('*/', i + 2);
      end = end === -1 ? source.length : end + 2;
      blank(i, end); i = end; continue;
    }
    if (QUOTES.has(ch)) {
      const end = skipString(source, i);
      previous = ch; i = end; continue;
    }
    if (ch === '/' && /(?:^|[=(,:\[!?&|;])\s*$/.test(source.slice(Math.max(0, i - 32), i))) {
      const end = skipRegex(source, i);
      blank(i, end); i = end; previous = '/'; continue;
    }
    if (!/\s/.test(ch)) previous = ch;
    i++;
  }
  return out.join('');
}

function skipString(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === quote) return i + 1;
    if (quote !== '`' && (source[i] === '\n' || source[i] === '\r')) return i;
    i++;
  }
  return source.length;
}

function skipRegex(source, start) {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === '[') inClass = true;
    else if (source[i] === ']') inClass = false;
    else if (source[i] === '/' && !inClass) return i + 1;
    else if (source[i] === '\n') return i;
  }
  return source.length;
}

/** String-literal tokens with their offset and raw (unescaped) contents. */
export function stringLiterals(masked) {
  const tokens = [];
  for (let i = 0; i < masked.length;) {
    if (!QUOTES.has(masked[i])) { i++; continue; }
    const end = skipString(masked, i);
    tokens.push({ start: i, end, text: masked.slice(i + 1, end - 1) });
    i = end;
  }
  return tokens;
}

export function readAllowlist(path = ALLOWLIST_PATH) {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(json.literals)) throw new Error('allowlist needs a literals array');
  return json.literals;
}

/** Exact Chinese source strings of the `kode` Client locale namespace. */
export function dictionaryKeys(root) {
  try {
    const table = JSON.parse(readFileSync(resolve(root, TABLE_PATH), 'utf8'));
    return new Set(Object.keys(table.messages ?? {}));
  } catch {
    return new Set(); // A fixture root without the dictionary has no known keys.
  }
}

/** Findings for one source file, after kodeT(), inline, key and allowlist exemptions. */
export function findBareCjk(source, { file = '', allowlist = [], dictionary = new Set() } = {}) {
  const masked = maskComments(source);
  const lines = source.split('\n');
  const allowed = new Set(allowlist
    .filter(entry => !entry.files?.length || entry.files.includes(file))
    .map(entry => entry.text));
  const findings = [];
  for (const token of stringLiterals(masked)) {
    if (!CJK.test(token.text)) continue;
    if (KODET_BEFORE.test(masked.slice(Math.max(0, token.start - 200), token.start))) continue;
    if (CLIENT_COPY_PATH.test(file) && dictionary.has(token.text)) continue;
    if (allowed.has(token.text)) continue;
    const line = masked.slice(0, token.start).split('\n').length;
    if (SUPPRESSION.test(lines[line - 2] ?? '') || SUPPRESSION.test(lines[line - 1] ?? '')) continue;
    findings.push({ file, line, text: token.text });
  }
  return findings;
}

export function evaluate(files, { root = process.cwd(), allowlist = readAllowlist(), dictionary = dictionaryKeys(root) } = {}) {
  const candidates = [...new Set(files)].filter(isScannable).sort();
  const findings = [];
  const scanned = [];
  for (const file of candidates) {
    const path = resolve(root, file);
    if (!existsSync(path)) continue;
    scanned.push(file);
    findings.push(...findBareCjk(readFileSync(path, 'utf8'), { file, allowlist, dictionary }));
  }
  return { scanned, findings };
}

const escapeAnnotation = text => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeCell = text => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const MAX_REPORTED = 50;

function changedFiles(values, root) {
  if (values['files-file']) return readFileSync(resolve(values['files-file']), 'utf8').split('\0').filter(Boolean);
  if (!values.base) throw new Error('provide --files-file or --base');
  return execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT',
    values.base, values.head ?? 'HEAD', '--'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function summary(result) {
  const lines = ['## Bare CJK scan', '',
    `- Scanned ${result.scanned.length} changed source file(s).`,
    `- Bare Chinese literals: ${result.findings.length}`, ''];
  if (result.findings.length) {
    lines.push('| File | Line | Literal |', '| --- | --- | --- |');
    lines.push(...result.findings.slice(0, MAX_REPORTED).map(f => `| \`${escapeCell(f.file)}\` | ${f.line} | \`${escapeCell(f.text)}\` |`));
    if (result.findings.length > MAX_REPORTED) lines.push(`| … | | ${result.findings.length - MAX_REPORTED} more |`);
    lines.push('', 'Wrap UI copy in `kodeT()`, or add an explicit `// i18n-allow-next-line: <reason>` / allowlist entry for protocol text.', '');
  }
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'files-file': { type: 'string' }, base: { type: 'string' }, head: { type: 'string' },
      root: { type: 'string' }, warn: { type: 'boolean' }, json: { type: 'boolean' },
    },
  });
  const root = resolve(values.root ?? env.GITHUB_WORKSPACE ?? process.cwd());
  const result = evaluate(changedFiles(values, root), { root });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    // Plain text outside Actions: unit tests call main() with a synthetic env,
    // so their output can never be mistaken for workflow commands.
    const annotations = env.GITHUB_ACTIONS === 'true';
    const level = values.warn ? 'warning' : 'error';
    for (const finding of result.findings.slice(0, MAX_REPORTED)) {
      console.log(annotations
        ? `::${level} file=${finding.file},line=${finding.line}::Bare Chinese string literal not wrapped in kodeT(): ${escapeAnnotation(finding.text)}`
        : `${level}: ${finding.file}:${finding.line}: Bare Chinese string literal not wrapped in kodeT(): ${finding.text}`);
    }
    console.log(`Scanned ${result.scanned.length} changed source file(s); ${result.findings.length} bare Chinese literal(s).`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(result));
  }
  return !values.warn && result.findings.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
