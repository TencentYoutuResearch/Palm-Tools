import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkMobileFreeze } from './check-mobile-freeze.mjs';

function check(path, mutate) {
  return checkMobileFreeze(file => {
    const source = readFileSync(new URL(`../apps/mobile/lib/src/${file}`, import.meta.url), 'utf8');
    return file === path ? mutate(source) : source;
  });
}

test('mobile freeze ratchet accepts the production paths', () => {
  assert.deepEqual(check(), []);
});

test('rejects selectable Markdown after nested constructor arguments', () => {
  const path = 'ui/sessions/session_detail_screen.dart';
  assert.match(check(path, source => source.replace('selectable: false', 'selectable: true'))[0], /non-selectable/);
  assert.deepEqual(check(path, source => source + '\n// MarkdownBody(selectable: true)'), []);
});

for (const [path, before, after, message] of [
  ['api/api_client.dart', 'await compute(_decodeWsFrameMap, raw)', 'jsonDecode(raw)', /large WS frames/],
  ['api/api_client.dart', '_pendingLargeFrames--;', '// _pendingLargeFrames--;', /pending frame counter/],
  ['api/gateway_session.dart', 'BackgroundTransformer()', 'SyncTransformer()', /HTTP transformer/],
  ['state/providers.dart', 'await compute(_parseRawSessionSnapshotList, sessions)', '_parseRawSessionSnapshotList(sessions)', /WS snapshots/],
  ['ui/glass.dart', '&& !_keyboardVisible', '', /orb animation/],
  ['ui/sessions/session_detail_screen.dart', 'child: _SessionComposerLeaf(', 'child: Column(', /composer leaf/],
]) {
  test(`rejects loss of ${message.source}`, () => {
    assert.match(check(path, source => source.replace(before, after))[0], message);
  });
}
