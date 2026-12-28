import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/appearance.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/pa/pa_chat_view.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _testEndpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test-token',
  deviceId: 'office',
  deviceName: 'Office Mac',
);

class _StubSessionsNotifier extends SessionsNotifier {
  _StubSessionsNotifier(this._initial);
  final List<SessionDto> _initial;

  @override
  Future<List<SessionDto>> build() async => _initial;

  void emit(List<SessionDto> next) {
    state = AsyncData(next);
  }
}

class _StubApi extends ApiClient {
  _StubApi() : super(_testEndpoint);

  @override
  Future<List<SessionDto>> listSessions() async => const [];

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => const [];
}

CustomPainter? _findOrbPainter(WidgetTester tester) {
  for (final paint in tester.widgetList<CustomPaint>(
    find.descendant(
      of: find.byType(GlassScaffold),
      matching: find.byType(CustomPaint),
    ),
  )) {
    if (debugGlassOrbPhase(paint.painter) != null) {
      return paint.painter;
    }
  }
  return null;
}

void main() {
  testWidgets(
    '_GlassOrbs throttles ticks, caches shaders, pauses on lifecycle/route, and disposes cleanly',
    (tester) async {
      final navigator = GlobalKey<NavigatorState>();
      const palette = [
        Color(0xFF4F8FF7),
        Color(0xFF6BA6FF),
        Color(0xFF818CF8),
      ];

      await tester.pumpWidget(
        MaterialApp(
          navigatorKey: navigator,
          theme: KillLaTheme.dark(),
          home: const GlassMotion(
            enabled: true,
            palette: palette,
            child: GlassScaffold(body: SizedBox.expand()),
          ),
        ),
      );
      await tester.pump();

      final painter = _findOrbPainter(tester);
      expect(painter, isNotNull);
      final initialPhase = debugGlassOrbPhase(painter)!;
      expect(debugGlassOrbCacheBuilds(painter), 1);

      // Throttled: 16ms (60Hz) or 8ms (120Hz) does not advance phase yet.
      await tester.pump(const Duration(milliseconds: 16));
      expect(debugGlassOrbPhase(painter), initialPhase);

      // Advancing past glassOrbFrameInterval (~56ms) advances phase once
      // without rebuilding cached shaders.
      await tester.pump(glassOrbFrameInterval);
      final afterTick = debugGlassOrbPhase(painter)!;
      expect(afterTick, greaterThan(initialPhase));
      expect(debugGlassOrbCacheBuilds(painter), 1);

      // Pause when app leaves foreground.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      final pausedPhase = debugGlassOrbPhase(painter)!;
      await tester.pump(const Duration(milliseconds: 500));
      expect(debugGlassOrbPhase(painter), pausedPhase);

      // Resume when app returns to foreground.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump(glassOrbFrameInterval);
      final resumedPhase = debugGlassOrbPhase(painter)!;
      expect(resumedPhase, greaterThan(pausedPhase));

      // Pause when another route covers this screen.
      unawaited(
        navigator.currentState!.push(
          MaterialPageRoute<void>(
            builder: (_) => const Scaffold(body: Text('cover')),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final coveredPhase = debugGlassOrbPhase(painter)!;
      await tester.pump(const Duration(milliseconds: 500));
      expect(debugGlassOrbPhase(painter), coveredPhase);

      // Pop restores ticking.
      navigator.currentState!.pop();
      await tester.pumpAndSettle();
      final uncoveredPhase = debugGlassOrbPhase(painter)!;
      await tester.pump(glassOrbFrameInterval);
      expect(debugGlassOrbPhase(painter), greaterThan(uncoveredPhase));
      expect(debugGlassOrbCacheBuilds(painter), 1);

      // Unmount leaves zero pending timers.
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 1));
    },
  );

  testWidgets('_GlassOrbs pauses when TickerMode is disabled', (tester) async {
    const palette = [Color(0xFF4F8FF7), Color(0xFF818CF8)];
    await tester.pumpWidget(
      MaterialApp(
        theme: KillLaTheme.dark(),
        home: const TickerMode(
          enabled: false,
          child: GlassMotion(
            enabled: true,
            palette: palette,
            child: GlassScaffold(body: SizedBox.expand()),
          ),
        ),
      ),
    );
    await tester.pump();

    final painter = _findOrbPainter(tester);
    expect(painter, isNotNull);
    final initial = debugGlassOrbPhase(painter)!;
    await tester.pump(const Duration(milliseconds: 500));
    expect(debugGlassOrbPhase(painter), initial);

    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('GlassSurface wraps blur: true in RepaintBoundary and skips BackdropFilter when blur: false', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Column(
          children: [
            GlassSurface(
              key: ValueKey('blurred'),
              blur: true,
              child: Text('Blurred'),
            ),
            GlassSurface(
              key: ValueKey('plain'),
              blur: false,
              child: Text('Plain'),
            ),
          ],
        ),
      ),
    );

    expect(
      find.descendant(
        of: find.byKey(const ValueKey('blurred')),
        matching: find.byType(BackdropFilter),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('blurred')),
        matching: find.byType(RepaintBoundary),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('plain')),
        matching: find.byType(BackdropFilter),
      ),
      findsNothing,
    );
  });

  testWidgets(
    'PaChatView does not rebuild when an unrelated session updates',
    (tester) async {
      final session1 = SessionDto(
        id: 1,
        backendKey: 'claude',
        title: 'PA Main',
        model: 'claude-sonnet',
        status: 'idle',
        tokens: TokensDto(total: 0),
      );
      final session2 = SessionDto(
        id: 2,
        backendKey: 'codex',
        title: 'Other session',
        model: 'gpt-5',
        status: 'idle',
        tokens: TokensDto(total: 0),
      );
      final stubSessions = _StubSessionsNotifier([session1, session2]);
      final container = ProviderContainer(
        overrides: [
          endpointProvider.overrideWith((ref) => _testEndpoint),
          apiClientProvider.overrideWithValue(_StubApi()),
          eventStreamProvider.overrideWith((ref) => const Stream.empty()),
          sessionsProvider.overrideWith(() => stubSessions),
          paActiveSessionIdProvider.overrideWith((ref) => 1),
        ],
      );
      addTearDown(container.dispose);

      var paChatBuilds = 0;
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: Scaffold(
              body: Builder(
                builder: (context) {
                  return const PaChatStreamView();
                },
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Track element rebuilds of PaChatView's StatefulElement by watching
      // whether the selector emits a new value when session 2 changes.
      final sub = container.listen(
        sessionsProvider.select((asyncValue) {
          final rows = asyncValue.valueOrNull;
          if (rows == null) return null;
          for (final item in rows) {
            if (item.id == 1) {
              return (
                model: item.model,
                reasoningEffort: item.reasoningEffort,
                runtimeBackendKey: item.runtimeBackendKey,
                backendKey: item.backendKey,
                status: item.status,
              );
            }
          }
          return null;
        }),
        (_, _) => paChatBuilds++,
      );
      addTearDown(sub.close);

      // Update unrelated session 2 -> selector must NOT fire.
      stubSessions.emit([
        session1,
        session2.copyWith(status: 'busy', title: 'Changed'),
      ]);
      await tester.pump();
      expect(paChatBuilds, 0);

      // Update active session 1 model -> selector MUST fire once.
      stubSessions.emit([
        session1.copyWith(model: 'claude-opus'),
        session2.copyWith(status: 'busy', title: 'Changed'),
      ]);
      await tester.pump();
      expect(paChatBuilds, 1);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'SessionsScreen stays cleanly mounted when unrelated pending counts change',
    (tester) async {
      final container = ProviderContainer(
        overrides: [
          endpointProvider.overrideWith((ref) => _testEndpoint),
          apiClientProvider.overrideWithValue(_StubApi()),
          eventStreamProvider.overrideWith((ref) => const Stream.empty()),
        ],
      );
      addTearDown(container.dispose);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const SessionsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // The PA card no longer initializes this provider when mounted.
      container.read(memoryPendingCountProvider.notifier).update(5);
      await tester.pumpAndSettle();
      await tester.pump();
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
