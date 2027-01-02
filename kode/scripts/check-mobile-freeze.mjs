import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const checks = {
  'api/api_client.dart': [
    [/\bcompute\(_parseSessionDtoList,\s*list\)/, 'decode session lists in a worker'],
    [/\bcompute\(_parseHistoryEnvelopeList,\s*list\)/, 'decode history in a worker'],
    [/\bcompute\(_parsePaStateResponse,\s*raw\)/, 'decode PA state in a worker'],
    [/\bawait\s+compute\(_decodeWsFrameMap,\s*raw\)/, 'decode large WS frames in a worker'],
    [/finally\s*\{\s*if\s*\(_pendingLargeFrames\s*>\s*0\)\s*\{\s*_pendingLargeFrames--;/, 'drain the pending frame counter even on failure'],
  ],
  'api/gateway_session.dart': [
    [/\.transformer\s*=\s*BackgroundTransformer\(/, 'keep the background HTTP transformer'],
  ],
  'state/providers.dart': [
    [/await\s+compute\(_parseRawSessionSnapshotList,\s*sessions\)/, 'parse large WS snapshots in a worker'],
  ],
  'ui/glass.dart': [
    [/_keyboardVisible\s*=\s*MediaQuery\.viewInsetsOf\(context\)\.bottom\s*>\s*0/, 'detect the soft keyboard'],
    [/_foreground\s*&&\s*_routeVisible\s*&&\s*!_keyboardVisible/, 'pause the orb animation with the keyboard open'],
  ],
  'ui/sessions/session_detail_screen.dart': [
    [/child:\s*_SessionComposerLeaf\(/, 'mount the isolated composer leaf'],
    [/class\s+_SessionComposerLeaf\s+extends\s+ConsumerStatefulWidget/, 'keep the composer in its own consumer widget'],
    [/child:\s*_CachedMarkdownBody\(/, 'render chat Markdown through its cache'],
  ],
  'ui/pa/pa_chat_view.dart': [
    [/child:\s*_CachedPaMarkdownBody\(/, 'render PA chat Markdown through its cache'],
  ],
};

export function checkMobileFreeze(readSource) {
  const errors = [];
  for (const [path, rules] of Object.entries(checks)) {
    const source = readSource(path).replace(
      /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|r?(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
      ' ',
    );
    for (const [pattern, message] of rules) {
      if (!pattern.test(source)) errors.push(`${path}: ${message}`);
    }
    if (path.endsWith('session_detail_screen.dart') || path.endsWith('pa_chat_view.dart')) {
      for (const match of source.matchAll(/\bMarkdownBody\s*\(/g)) {
        // Respect nested calls and closures in the constructor arguments.
        let depth = 1;
        const start = match.index + match[0].length;
        let end = start;
        for (; end < source.length && depth > 0; end++) {
          if (source[end] === '(') depth++;
          if (source[end] === ')') depth--;
        }
        if (/\bselectable\s*:\s*true\b/.test(source.slice(start, end))) {
          errors.push(`${path}: chat Markdown must remain non-selectable`);
        }
      }
    }
  }
  return errors;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const timer = performance.now();
  const errors = checkMobileFreeze(path =>
    readFileSync(resolve(root, 'kode/apps/mobile/lib/src', path), 'utf8'));
  for (const error of errors) console.error(error);
  console.log(`Mobile freeze ratchet: ${errors.length} violation(s) in ${(performance.now() - timer).toFixed(2)} ms`);
  if (errors.length) process.exitCode = 1;
}
