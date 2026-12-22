// kode.json/v1 WS 控制帧 + seq 游标的回归测试。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

Endpoint _endpoint(String url) => Endpoint(
  serverUrl: url,
  token: 'test-token',
  deviceId: 'test-device',
  deviceName: 'Test desktop',
);

Map<String, dynamic> _frame(
  String type, {
  int? seq,
  int sessionId = 0,
  Map<String, dynamic>? payload,
}) => {
  'protocol_version': 'kode.json/v1',
  'schema_version': 1,
  'session_id': sessionId,
  'ts': 1,
  'type': type,
  'seq': ?seq,
  'payload': payload ?? const <String, dynamic>{},
};

Envelope _envelope(String type, [Map<String, dynamic>? payload]) => Envelope(
  protocolVersion: 'kode.json/v1',
  schemaVersion: 1,
  sessionId: 0,
  ts: 1,
  type: type,
  payload: payload ?? const <String, dynamic>{},
);

SessionDto _session({required int id, required String title}) => SessionDto(
  id: id,
  backendKey: 'codex',
  title: title,
  model: 'gpt-test',
  status: 'idle',
  tokens: TokensDto(),
);

class _FakeApiClient extends ApiClient {
  _FakeApiClient(this.responses) : super(_endpoint('http://127.0.0.1:47870'));

  final List<List<SessionDto>> responses;
  int calls = 0;

  @override
  Future<List<SessionDto>> listSessions() async {
    final index = calls < responses.length ? calls : responses.length - 1;
    calls++;
    return responses[index];
  }
}

class _DetailFakeApi extends ApiClient {
  _DetailFakeApi() : super(_endpoint('http://127.0.0.1:47870'));

  int historyCalls = 0;
  List<Envelope> history = const [];

  @override
  Future<List<SessionDto>> listSessions() async => const [];

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async {
    historyCalls++;
    return history;
  }
}

void main() {
  group('WSClient control frames', () {
    test(
      'connection.hello seeds the cursor and pong stays swallowed',
      () async {
        final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
        addTearDown(ws.dispose);
        final events = <Envelope>[];
        final states = <WSConnState>[];
        final eventsSub = ws.events.listen(events.add);
        final stateSub = ws.connState.listen(states.add);
        addTearDown(eventsSub.cancel);
        addTearDown(stateSub.cancel);

        ws.debugHandleFrame(_frame('pong'));
        ws.debugHandleFrame(
          _frame(
            'connection.hello',
            seq: 40,
            payload: const {
              'protocol': 'kode.json/v1',
              'protocol_generation': 1,
              'protocol_version': 1,
              'features': [],
              'capabilities': ['cursor_ledger'],
              'event_cursor': 40,
              'event_seq': 40,
            },
          ),
        );
        await Future<void>.delayed(Duration.zero);

        expect(events.map((e) => e.type), ['connection.hello']);
        expect(events.single.seq, 40);
        expect(ws.streamTracker.snapshotFloor, 40);
        expect(ws.streamTracker.lastSeq, 40);
        expect(states, isNotEmpty);

        // Stale frames at or below the hello cursor never reach the UI.
        ws.debugHandleFrame(
          _frame(
            'message',
            seq: 39,
            sessionId: 7,
            payload: const {'id': 'old'},
          ),
        );
        ws.debugHandleFrame(
          _frame(
            'message',
            seq: 40,
            sessionId: 7,
            payload: const {'id': 'floor'},
          ),
        );
        ws.debugHandleFrame(
          _frame(
            'message',
            seq: 41,
            sessionId: 7,
            payload: const {'id': 'new'},
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(events.map((e) => e.type), ['connection.hello', 'message']);
        expect(events.last.payload['id'], 'new');
        expect(ws.streamTracker.lastSeq, 41);

        // A restarted server begins a new seq epoch (e.g. event_cursor = 0);
        // connection.hello must reset the floor so new seq=1 frames are not dropped.
        ws.debugHandleFrame(
          _frame(
            'connection.hello',
            seq: 0,
            payload: const {
              'protocol': 'kode.json/v1',
              'protocol_generation': 1,
              'protocol_version': 1,
              'event_cursor': 0,
            },
          ),
        );
        ws.debugHandleFrame(
          _frame(
            'message',
            seq: 1,
            sessionId: 7,
            payload: const {'id': 'after-restart'},
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(ws.streamTracker.snapshotFloor, 0);
        expect(ws.streamTracker.lastSeq, 1);
        expect(events.last.payload['id'], 'after-restart');
      },
    );

    test('hello accepts the legacy event_seq alias', () {
      final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
      addTearDown(ws.dispose);
      ws.debugHandleFrame(
        _frame(
          'connection.hello',
          payload: const {
            'event_seq': 12,
            'protocol_features': ['legacy'],
          },
        ),
      );
      expect(ws.streamTracker.snapshotFloor, 12);
    });

    test(
      'stream.missed is broadcast, raises the floor and drops old frames',
      () async {
        final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
        addTearDown(ws.dispose);
        final events = <Envelope>[];
        final sub = ws.events.listen(events.add);
        addTearDown(sub.cancel);

        ws.debugHandleFrame(
          _frame(
            'stream.missed',
            seq: 61,
            payload: const {
              'missed_count': 50,
              'snapshot_seq': 61,
              'reason': 'broadcast_lagged',
              'active_sessions': [7],
              'snapshot': {
                'sessions': [
                  {'id': 7, 'title': 'after lag'},
                ],
              },
            },
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(events.single.type, 'stream.missed');
        expect(ws.streamTracker.snapshotFloor, 61);
        expect(ws.streamTracker.lastSeq, 61);

        for (final seq in [60, 61, 62]) {
          ws.debugHandleFrame(
            _frame('message', seq: seq, sessionId: 7, payload: {'id': '$seq'}),
          );
        }
        await Future<void>.delayed(Duration.zero);
        expect(events.map((e) => e.type), ['stream.missed', 'message']);
        expect(events.last.payload['id'], '62');
      },
    );

    test('stream.missed falls back to envelope seq without a payload', () {
      final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
      addTearDown(ws.dispose);
      ws.debugHandleFrame(_frame('stream.missed', seq: 33));
      expect(ws.streamTracker.snapshotFloor, 33);
    });

    test(
      'stream.heartbeat is broadcast and only advances the watermark',
      () async {
        final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
        addTearDown(ws.dispose);
        final events = <Envelope>[];
        final sub = ws.events.listen(events.add);
        addTearDown(sub.cancel);

        ws.debugHandleFrame(
          _frame(
            'stream.heartbeat',
            seq: 70,
            payload: const {'seq': 70, 'ts': 123},
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(events.single.type, 'stream.heartbeat');
        expect(ws.lastHeartbeatSeq, 70);
        expect(ws.lastHeartbeatAt, isNotNull);
        expect(ws.streamTracker.lastSeq, 70);
        expect(ws.streamTracker.snapshotFloor, 0);

        ws.debugHandleFrame(
          _frame(
            'message',
            seq: 71,
            sessionId: 7,
            payload: const {'id': 'live'},
          ),
        );
        await Future<void>.delayed(Duration.zero);
        expect(events.map((e) => e.type), ['stream.heartbeat', 'message']);
        expect(ws.streamTracker.lastSeq, 71);
      },
    );

    test('legacy frames without seq are never filtered', () async {
      final ws = WSClient(_endpoint('http://127.0.0.1:47870'));
      addTearDown(ws.dispose);
      final events = <Envelope>[];
      final sub = ws.events.listen(events.add);
      addTearDown(sub.cancel);

      ws.debugHandleFrame(
        _frame('connection.hello', payload: const {'protocol_features': []}),
      );
      ws.debugHandleFrame(
        _frame('stream.missed', payload: const {'missed_count': 3}),
      );
      for (var i = 0; i < 3; i++) {
        ws.debugHandleFrame(
          _frame('message', sessionId: 7, payload: {'id': '$i'}),
        );
      }
      // debugAddEvent keeps bypassing the socket layer.
      ws.debugAddEvent(_envelope('meta'));
      await Future<void>.delayed(Duration.zero);

      expect(events.where((e) => e.type == 'message'), hasLength(3));
      expect(
        events.map((e) => e.type),
        containsAllInOrder(['connection.hello', 'stream.missed', 'meta']),
      );
      expect(ws.streamTracker.snapshotFloor, 0);
    });
  });

  group('SessionsNotifier control frames', () {
    test(
      'stream.missed applies an attached snapshot without REST refresh',
      () async {
        final api = _FakeApiClient([
          [_session(id: 7, title: 'before')],
        ]);
        final events = StreamController<Envelope>();
        final container = ProviderContainer(
          overrides: [
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => events.stream),
          ],
        );
        addTearDown(() async {
          container.dispose();
          await events.close();
        });

        await container.read(sessionsProvider.future);
        events.add(
          _envelope('stream.missed', {
            'missed_count': 4,
            'snapshot_seq': 61,
            'reason': 'broadcast_lagged',
            'snapshot': {
              'sessions': [
                {'id': 7, 'title': 'from snapshot', 'status': 'busy'},
              ],
            },
          }),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));

        expect(api.calls, 1);
        expect(
          container.read(sessionsProvider).valueOrNull!.single.title,
          'from snapshot',
        );
      },
    );

    test(
      'stream.missed without a snapshot triggers a silent refresh',
      () async {
        final api = _FakeApiClient([
          [_session(id: 7, title: '')],
          [_session(id: 7, title: 'refetched after lag')],
        ]);
        final events = StreamController<Envelope>();
        final container = ProviderContainer(
          overrides: [
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => events.stream),
          ],
        );
        addTearDown(() async {
          container.dispose();
          await events.close();
        });

        await container.read(sessionsProvider.future);
        events.add(
          _envelope('stream.missed', {
            'missed_count': 4,
            'snapshot_seq': 61,
            'reason': 'broadcast_lagged',
          }),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));

        expect(api.calls, 2);
        expect(
          container.read(sessionsProvider).valueOrNull!.single.title,
          'refetched after lag',
        );
      },
    );

    test('heartbeats do not refresh unless a silent gap appears', () async {
      final api = _FakeApiClient([
        [_session(id: 7, title: 'stable')],
      ]);
      final events = StreamController<Envelope>();
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
      addTearDown(() async {
        container.dispose();
        await events.close();
      });

      await container.read(sessionsProvider.future); // calls = 1
      events.add(
        _envelope('connection.hello', {'event_cursor': 40, 'event_seq': 40}),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(api.calls, 2); // hello's authoritative refresh

      for (var i = 0; i < 3; i++) {
        events.add(_envelope('stream.heartbeat', {'seq': 40, 'ts': i}));
      }
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(api.calls, 2, reason: 'a 15s heartbeat is not a full refresh');

      events.add(_envelope('stream.heartbeat', {'seq': 55, 'ts': 3}));
      events.add(_envelope('stream.heartbeat', {'seq': 55, 'ts': 4}));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(api.calls, 3, reason: 'one reconciliation per gap watermark');
    });

    test('delivered business seq closes the heartbeat gap', () async {
      final api = _FakeApiClient([
        [_session(id: 7, title: 'stable')],
      ]);
      final events = StreamController<Envelope>();
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
      addTearDown(() async {
        container.dispose();
        await events.close();
      });

      await container.read(sessionsProvider.future);
      final live = Envelope(
        protocolVersion: 'kode.json/v1',
        schemaVersion: 1,
        sessionId: 7,
        ts: 1,
        type: 'message',
        payload: const {},
        seq: 55,
      );
      events.add(live);
      events.add(_envelope('stream.heartbeat', {'seq': 55, 'ts': 1}));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(api.calls, 1);
    });
  });

  testWidgets(
    'session detail catches stream.missed before the session filter',
    (tester) async {
      final api = _DetailFakeApi();
      final events = StreamController<Envelope>();
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
      addTearDown(events.close);
      addTearDown(container.dispose);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.light(),
            home: const SessionDetailScreen(sessionId: 7),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(api.historyCalls, 1); // initial history replay

      api.history = [
        Envelope(
          protocolVersion: 'kode.json/v1',
          schemaVersion: 1,
          sessionId: 7,
          ts: 2,
          type: 'message',
          seq: 62,
          payload: const {
            'id': 'recovered-1',
            'role': 'assistant',
            'text': 'recovered after bus lag',
          },
        ),
      ];
      // sessionId 0 control frame must not be dropped by the transcript filter.
      events.add(
        _envelope('stream.missed', {
          'missed_count': 3,
          'snapshot_seq': 61,
          'reason': 'broadcast_lagged',
        }),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(api.historyCalls, 2);
    },
  );
}
