import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/appearance.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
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
  _StubApi(this._history, [this._sessions = const []]) : super(_endpoint);
  final List<SessionDto> _sessions;
  final List<Envelope> _history;

  @override
  Future<List<SessionDto>> listSessions() async => _sessions;

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => _history;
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
  setUp(() => SharedPreferences.setMockInitialValues({}));
  testWidgets(
    '500-session snapshots and heartbeats preserve active IME composition',
    (tester) async {
      final nowMs = DateTime.now().millisecondsSinceEpoch;
      final session1 = SessionDto(
        id: 1,
        backendKey: 'claude',
        title: 'Active Chat',
        model: 'claude-sonnet',
        status: 'idle',
        tokens: TokensDto(total: 0),
      );
      final sessions = [
        session1,
        for (var id = 2; id <= 500; id++)
          SessionDto(
            id: id,
            backendKey: 'claude',
            model: 'claude-sonnet',
            title: 'Background session $id',
            status: 'idle',
            tokens: TokensDto(total: 0),
          ),
      ];
      final ws = WSClient(_endpoint);
      addTearDown(ws.dispose);
      final wsEvents = StreamController<Envelope>.broadcast();
      addTearDown(wsEvents.close);
      final relay = ws.events.listen(wsEvents.add);
      addTearDown(relay.cancel);

      final history = [
        Envelope(
          protocolVersion: 'kode.json/v1',
          schemaVersion: 1,
          sessionId: 1,
          type: 'message',
          ts: nowMs - 60000,
          payload: const {
            'id': 'm-1',
            'role': 'user',
            'text': 'Hello **world** with `code`',
          },
        ),
        Envelope(
          protocolVersion: 'kode.json/v1',
          schemaVersion: 1,
          sessionId: 1,
          type: 'message',
          ts: nowMs - 30000,
          payload: {
            'id': 'm-2',
            'role': 'assistant',
            'text':
                '### Reply\n\n${'A **long** Markdown paragraph with `code`.\n\n' * 160}',
          },
        ),
      ];

      final container = ProviderContainer(
        overrides: [
          endpointProvider.overrideWith((ref) => _endpoint),
          apiClientProvider.overrideWithValue(_StubApi(history, sessions)),
          eventStreamProvider.overrideWith((ref) => wsEvents.stream),
        ],
      );
      addTearDown(container.dispose);

      // Enqueue a "sent" message so _DeliveryStatus starts its 15s periodic clock.
      container.read(sessionMessageQueueProvider.notifier).state = {
        1: [
          QueuedSessionMessage(
            id: 'q-1',
            semanticMessageId: 'sem-1',
            text: 'Pending delivery message',
            queuedAt: DateTime.now(),
            status: SessionMessageQueueStatus.sent,
          ),
        ],
      };

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const SessionDetailScreen(sessionId: 1),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Verify zero per-message SelectionArea / SelectableRegion widgets exist.
      expect(find.byType(SelectionArea), findsNothing);
      expect(find.byType(SelectableRegion), findsNothing);

      // Focus the composer TextField and enter IME pinyin composing state.
      final fieldFinder = find.byKey(const ValueKey('session-composer-input'));
      expect(fieldFinder, findsOneWidget);
      await tester.tap(fieldFinder);
      await tester.pumpAndSettle();

      final textField = tester.widget<TextField>(fieldFinder);
      final controller = textField.controller!;
      const composingValue = TextEditingValue(
        text: 'ceshi',
        selection: TextSelection.collapsed(offset: 5),
        composing: TextRange(start: 0, end: 5),
      );
      tester.view.viewInsets = const FakeViewPadding(bottom: 240);
      addTearDown(tester.view.resetViewInsets);
      tester.testTextInput.updateEditingValue(composingValue);
      await tester.pump();

      // Start counting composer TextField rebuilds after composing begins.
      var composerTextFieldBuilds = 0;
      SessionDetailScreen.debugOnComposerTextFieldBuild = () {
        composerTextFieldBuilds++;
      };
      addTearDown(() {
        SessionDetailScreen.debugOnComposerTextFieldBuild = null;
      });

      // A successful publication proves both isolate stages finished and
      // that the real SessionsNotifier accepted all 500 rows.
      expect(container.read(sessionsProvider).requireValue, hasLength(500));
      const frameBudgetUs = 16667;
      final roundTimesUs = <int>[];
      for (var round = 0; round < 5; round++) {
        final status = round.isEven ? 'busy' : 'idle';
        final seq = round + 1;
        final snapshot = jsonEncode({
          'type': 'stream.missed',
          'session_id': 0,
          'ts': nowMs,
          'seq': seq,
          'payload': {
            'snapshot_seq': seq,
            'snapshot': {
              'sessions': [
                for (final session in sessions)
                  {
                    'id': session.id,
                    'title': session.title,
                    'backend_key': session.backendKey,
                    'model': session.model,
                    'status': session.id == 1 ? 'idle' : status,
                  },
              ],
            },
          },
        });
        expect(snapshot.length, greaterThan(32768));
        await tester.runAsync(() => ws.debugEnqueueRawFrame(snapshot));
        final deadline = Stopwatch()..start();
        final timer = Stopwatch();
        while (true) {
          // Drain the main-isolate broadcast callbacks without layout or paint.
          timer
            ..reset()
            ..start();
          await tester.idle();
          timer.stop();
          final rows = container.read(sessionsProvider).requireValue;
          if (rows
              .where((row) => row.id != 1)
              .every((row) => row.status == status)) {
            expect(rows, hasLength(500));
            break;
          }
          expect(deadline.elapsed, lessThan(const Duration(seconds: 2)));
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 1)),
          );
        }
        expect(ws.debugPendingLargeFrames, 0);

        // Include heartbeat delivery in the synchronous budget.
        // Check the actual widget tree after pumping the pending UI frame.
        final heartbeat = jsonEncode({
          'type': 'stream.heartbeat',
          'session_id': 0,
          'ts': nowMs + (round + 1) * 15000,
          'payload': {'seq': seq},
        });
        timer.start();
        unawaited(ws.debugEnqueueRawFrame(heartbeat));
        await tester.idle();
        timer.stop();
        roundTimesUs.add(timer.elapsedMicroseconds);
        expect(
          timer.elapsedMicroseconds,
          lessThan(frameBudgetUs),
          reason: '500-session broadcast and heartbeat, round ${round + 1}',
        );
        await tester.pump(const Duration(seconds: 15));
        expect(tester.widget<TextField>(fieldFinder), same(textField));
        expect(composerTextFieldBuilds, 0);
        expect(controller.value, composingValue);
      }
      debugPrint('500-session IME frame times (us): $roundTimesUs');

      // 2. Trigger pa.updated WS events.
      wsEvents.add(
        Envelope(
          protocolVersion: 'kode.json/v1',
          schemaVersion: 1,
          sessionId: 0,
          type: 'pa.updated',
          ts: nowMs + 1000,
          payload: const {'revision': 42},
        ),
      );
      await tester.pump();

      // 3. Trigger a new message in this session (causes SessionDetailScreen build)
      //    and advance past the 15s _DeliveryStatus clock tick.
      wsEvents.add(
        Envelope(
          protocolVersion: 'kode.json/v1',
          schemaVersion: 1,
          sessionId: 1,
          type: 'message',
          ts: nowMs + 2000,
          payload: const {
            'id': 'm-3',
            'role': 'assistant',
            'text': 'Streaming update while user is composing.',
          },
        ),
      );
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump(const Duration(seconds: 16));

      expect(composerTextFieldBuilds, 0);
      expect(controller.value.text, 'ceshi');
      expect(controller.value.composing, const TextRange(start: 0, end: 5));

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  test(
    'WSClient resets _pendingLargeFrames after decoding a >32KB frame and resumes inline fast path',
    () async {
      final ws = WSClient(_endpoint);
      addTearDown(ws.dispose);

      final received = <Envelope>[];
      final sub = ws.events.listen(received.add);
      addTearDown(sub.cancel);

      // Small frame before any large frame takes the inline fast path.
      final small1 = jsonEncode({
        'session_id': 1,
        'type': 'message',
        'ts': 1000,
        'seq': 1,
        'payload': {'id': 's1', 'role': 'assistant', 'text': 'hi'},
      });
      await ws.debugEnqueueRawFrame(small1);
      expect(ws.debugPendingLargeFrames, 0);
      expect(ws.debugInlineFrameCount, 1);
      expect(ws.debugQueuedFrameCount, 0);

      // Large frame (> 32768 bytes) enters the async decode queue.
      final bigPadding = 'x' * 40000;
      final largeFrame = jsonEncode({
        'session_id': 1,
        'type': 'message',
        'ts': 2000,
        'seq': 2,
        'payload': {'id': 'big', 'role': 'assistant', 'text': bigPadding},
      });
      expect(largeFrame.length, greaterThan(32768));

      final smallWhileInFlight = jsonEncode({
        'session_id': 1,
        'type': 'message',
        'ts': 3000,
        'seq': 3,
        'payload': {'id': 's2', 'role': 'assistant', 'text': 'ordered'},
      });

      final largeFuture = ws.debugEnqueueRawFrame(largeFrame);
      expect(ws.debugPendingLargeFrames, 1);
      // Small frame arriving while large frame is in flight stays queued for FIFO order.
      final inFlightFuture = ws.debugEnqueueRawFrame(smallWhileInFlight);
      expect(ws.debugPendingLargeFrames, 2);

      await Future.wait([largeFuture, inFlightFuture]);
      expect(ws.debugPendingLargeFrames, 0);
      expect(ws.debugQueuedFrameCount, 2);

      // Once drained, the next small frame resumes the inline fast path.
      final smallAfter = jsonEncode({
        'session_id': 1,
        'type': 'message',
        'ts': 4000,
        'seq': 4,
        'payload': {'id': 's3', 'role': 'assistant', 'text': 'fast again'},
      });
      await ws.debugEnqueueRawFrame(smallAfter);
      await Future<void>.delayed(Duration.zero);
      expect(ws.debugPendingLargeFrames, 0);
      expect(ws.debugInlineFrameCount, 2);
      expect(ws.debugQueuedFrameCount, 2);

      // Verify strict FIFO delivery order across inline and queued frames.
      expect(received.map((e) => e.payload['id']).toList(), [
        's1',
        'big',
        's2',
        's3',
      ]);
    },
  );

  testWidgets('_GlassOrbs pauses when soft keyboard viewInsets > 0', (
    tester,
  ) async {
    const palette = [Color(0xFF4F8FF7), Color(0xFF818CF8)];
    final keyboardInset = ValueNotifier<double>(0);
    addTearDown(keyboardInset.dispose);

    await tester.pumpWidget(
      ValueListenableBuilder<double>(
        valueListenable: keyboardInset,
        builder: (context, bottom, _) => MediaQuery(
          data: MediaQueryData(viewInsets: EdgeInsets.only(bottom: bottom)),
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const GlassMotion(
              enabled: true,
              palette: palette,
              child: GlassScaffold(body: SizedBox.expand()),
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    final painter = _findOrbPainter(tester);
    expect(painter, isNotNull);
    final initial = debugGlassOrbPhase(painter)!;
    await tester.pump(glassOrbFrameInterval);
    final ticked = debugGlassOrbPhase(painter)!;
    expect(ticked, greaterThan(initial));

    // Open soft keyboard -> orb timer must pause.
    keyboardInset.value = 320;
    await tester.pump();
    final pausedPhase = debugGlassOrbPhase(painter)!;
    await tester.pump(const Duration(milliseconds: 500));
    expect(debugGlassOrbPhase(painter), pausedPhase);

    // Close soft keyboard -> orb timer resumes.
    keyboardInset.value = 0;
    await tester.pump();
    await tester.pump(glassOrbFrameInterval);
    expect(debugGlassOrbPhase(painter)!, greaterThan(pausedPhase));

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  const shotDir = String.fromEnvironment('FREEZE_V2_SHOT_DIR');
  if (shotDir.isNotEmpty) {
    for (final dark in [false, true]) {
      testWidgets(
        'captures SessionDetailScreen 390x844 @2x (${dark ? 'dark' : 'light'})',
        (tester) async {
          tester.view.physicalSize = const Size(780, 1688);
          tester.view.devicePixelRatio = 2.0;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);

          final nowMs = DateTime.now().millisecondsSinceEpoch;
          final session = SessionDto(
            id: 1,
            backendKey: 'claude',
            title: 'Eliminate Periodic Freeze',
            model: 'claude-sonnet-4-5',
            reasoningEffort: 'high',
            status: 'idle',
            cwd: '/workspace/Palm-Tools',
            tokens: TokensDto(total: 12400),
          );
          final stubSessions = _StubSessionsNotifier([session]);
          final history = [
            Envelope(
              protocolVersion: 'kode.json/v1',
              schemaVersion: 1,
              sessionId: 1,
              ts: nowMs - 120000,
              type: 'message',
              payload: const {
                'id': 'shot-1',
                'role': 'user',
                'text':
                    'Check **Markdown** rendering and `TextField` composer isolation.',
              },
            ),
            Envelope(
              protocolVersion: 'kode.json/v1',
              schemaVersion: 1,
              sessionId: 1,
              ts: nowMs - 60000,
              type: 'message',
              payload: const {
                'id': 'shot-2',
                'role': 'assistant',
                'text':
                    '### Freeze Root Causes Fixed\n\n'
                    '- Replaced per-bubble `MarkdownBody(selectable: true)` with cached `RepaintBoundary` rendering\n'
                    '- Isolated bottom composer leaf so IME composing is never interrupted\n\n'
                    '> Zero rebuilds on unrelated session updates.\n\n'
                    '```dart\nvoid _enqueueRawFrame(String raw) {\n  if (_pendingLargeFrames == 0 && raw.length <= 32768) {\n    _decodeAndHandleInline(raw);\n  }\n}\n```',
              },
            ),
          ];

          final container = ProviderContainer(
            overrides: [
              endpointProvider.overrideWith((ref) => _endpoint),
              apiClientProvider.overrideWithValue(_StubApi(history)),
              eventStreamProvider.overrideWith((ref) => const Stream.empty()),
              sessionsProvider.overrideWith(() => stubSessions),
            ],
          );
          addTearDown(container.dispose);

          await tester.pumpWidget(
            UncontrolledProviderScope(
              container: container,
              child: MaterialApp(
                theme: dark ? KillLaTheme.dark() : KillLaTheme.light(),
                home: const RepaintBoundary(
                  key: ValueKey('freeze-v2-shot'),
                  child: SessionDetailScreen(sessionId: 1),
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();

          await expectLater(
            find.byKey(const ValueKey('freeze-v2-shot')),
            matchesGoldenFile(
              Uri.file(
                '$shotDir/session-detail-${dark ? 'dark' : 'light'}.png',
              ),
            ),
          );

          await tester.pumpWidget(const SizedBox.shrink());
          await tester.pump();
        },
      );
    }
  }
}
