import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/backend_identity.dart';
import 'package:kode_mobile/src/ui/sessions/session_status.dart';

void main() {
  test('maps backend aliases to the same visual identity', () {
    expect(backendIdentity('claude-internal').asset, 'claudecode');
    expect(backendIdentity('/opt/bin/cursor-agent').asset, 'cursor');
    for (final key in [
      'agy',
      '/usr/local/bin/agy',
      'AGY.EXE',
      'dsh:builtin-antigravity',
    ]) {
      expect(backendIdentity(key), same(backendIdentity('antigravity')));
    }
    expect(backendIdentity('codex').label, 'Codex');
    for (final key in ['builtin-codex', 'dsh:builtin-codex']) {
      expect(backendIdentity(key), same(backendIdentity('codex')));
    }
  });

  test('runtime-prefixed agent keys keep their canonical identity', () {
    for (final key in [
      'dsh:kode-codebuddy',
      'gui:codebuddy',
      'kode-codebuddy',
    ]) {
      expect(backendIdentity(key), same(backendIdentity('codebuddy')));
    }
    expect(
      backendIdentity('dsh:kode-tclaude'),
      same(backendIdentity('tclaude')),
    );
    expect(backendIdentity('gui:codex'), same(backendIdentity('codex')));
  });

  test('unknown backends receive a readable monogram fallback', () {
    final identity = backendIdentity('my_custom-agent');

    expect(identity.asset, isNull);
    expect(identity.fallback, 'MC');
    expect(identity.label, 'my_custom-agent');
    // Prefixes are not part of the visual identity, even for unknown agents.
    expect(backendIdentity('dsh:kode-my_custom-agent').fallback, 'MC');
  });

  test('Tencent wrappers resolve to distinct family identities', () {
    final tclaude = backendIdentity('tclaude');
    final tcodex = backendIdentity('tcodex');
    final tcodebuddy = backendIdentity('tcodebuddy');

    // Without explicit profiles these all collapsed to the same "TC" monogram.
    expect(tclaude.asset, 'claudecode');
    expect(tcodex.asset, 'codex');
    expect(tcodebuddy.asset, 'codebuddy');
    expect(tclaude.fallback, isNot(tcodex.fallback));
    expect(tclaude.accent, isNot(tcodex.accent));
    expect(tclaude.label, 'TClaude');
    expect(tcodex.label, 'TCodex');
  });

  testWidgets('canonical backend artwork is bundled for mobile', (_) async {
    final path = backendIdentity('codex').assetPath!;

    final bytes = await rootBundle.load(path);

    expect(bytes.lengthInBytes, greaterThan(0));
  });

  testWidgets('status avatar shows the semantic state dot', (tester) async {
    final semantics = tester.ensureSemantics();
    Widget host(SessionActivity activity) => MaterialApp(
      home: Scaffold(
        body: BackendStatusAvatar(backendKey: 'codex', activity: activity),
      ),
    );

    await tester.pumpWidget(host(SessionActivity.busy));
    expect(find.byKey(const ValueKey('session-status-dot')), findsOneWidget);
    expect(find.bySemanticsLabel('Codex agent, Running'), findsOneWidget);

    await tester.pumpWidget(host(SessionActivity.delegating));
    expect(find.byKey(const ValueKey('session-status-dot')), findsOneWidget);
    expect(find.bySemanticsLabel('Codex agent, Delegating'), findsOneWidget);

    await tester.pumpWidget(host(SessionActivity.idle));
    expect(find.byKey(const ValueKey('session-status-dot')), findsNothing);
    expect(find.bySemanticsLabel('Codex agent'), findsOneWidget);
    semantics.dispose();
  });
}
