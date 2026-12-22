// P0.3:未读态由 CursorState(news - seen) 推导,旧 host 404 静默降级。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test',
  deviceId: 'desktop',
  deviceName: 'Desktop',
);

class _LegacyApi extends ApiClient {
  _LegacyApi() : super(_endpoint);

  List<Envelope> history = [];
  final List<int> seen = [];
  int cursorCalls = 0;

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => history;

  @override
  Future<CursorState> getSessionCursor(String sessionId) async {
    cursorCalls++;
    throw ApiException(404, 'not_found', 'old host has no cursor ledger');
  }

  @override
  Future<CursorState> advanceSessionCursor(
    String sessionId, {
    int? seen,
    int? noted,
  }) async {
    if (seen != null) this.seen.add(seen);
    throw ApiException(404, 'not_found', 'old host has no cursor ledger');
  }
}

Envelope _envelope(
  String type, {
  int sessionId = 0,
  int? seq,
  Map<String, dynamic>? payload,
}) => Envelope(
  protocolVersion: 'kode.json/v1',
  schemaVersion: 1,
  sessionId: sessionId,
  ts: 1,
  type: type,
  seq: seq,
  payload: payload ?? const {},
);

void main() {
  test('sessionUnreadProvider derives unread from news - seen', () async {
    final events = StreamController<Envelope>.broadcast();
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(_LegacyApi()),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
    addTearDown(() async {
      container.dispose();
      await events.close();
    });
    final notifier = container.read(sessionCursorProvider.notifier);
    expect(container.read(sessionUnreadProvider), isEmpty);

    notifier.apply(
      CursorState.fromJson({
        'node_id': 'node-1',
        'session_id': '7',
        'news': 12,
        'seen': 4,
        'noted': 2,
      }),
    );
    expect(container.read(sessionUnreadProvider), {'7': 8});
    expect(container.read(sessionCursorProvider)['7']!.unnoted, 10);

    // 已跟踪会话的新语义 seq 抬高 news;未跟踪会话不臆造游标。
    events.add(_envelope('message', sessionId: 7, seq: 15));
    events.add(_envelope('message', sessionId: 99, seq: 15));
    await Future<void>.delayed(Duration.zero);
    expect(container.read(sessionUnreadProvider), {'7': 11});

    // 旧 host(没有 cursor_ledger 广播):markSeen 静默降级为本地单调推进,
    // 不发 REST、不用毫秒时间戳补游标。
    await notifier.markSeen('7', 15);
    expect(container.read(sessionUnreadProvider), {'7': 0});
    await notifier.markSeen('7', 3);
    expect(container.read(sessionCursorProvider)['7']!.seen, 15);

    // 新 host 的权威账本优先于本地推算。
    notifier.apply(
      CursorState.fromJson({'session_id': '7', 'news': 20, 'seen': 20}),
    );
    expect(container.read(sessionUnreadProvider), {'7': 0});
  });

  testWidgets('session detail advances seen by seq and tolerates 404', (
    tester,
  ) async {
    final api = _LegacyApi();
    api.history = [
      _envelope(
        'message',
        sessionId: 7,
        seq: 42,
        payload: const {'id': 'm-1', 'role': 'assistant', 'text': 'hello'},
      ),
    ];
    final events = StreamController<Envelope>.broadcast();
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

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: KillLaTheme.light(),
          home: const SessionDetailScreen(sessionId: 7),
        ),
      ),
    );
    await tester.pump(); // 打开会话:load + markSeen 排队等 hello 能力广播
    expect(api.cursorCalls, 0);

    events.add(
      _envelope(
        'connection.hello',
        payload: const {
          'features': [cursorLedgerFeature],
          'event_cursor': 0,
        },
      ),
    );
    await tester.pumpAndSettle();

    // 新 host 广播了 cursor_ledger,但代理返回 404:GET/POST 静默降级,
    // UI 仍渲染历史消息,没有任何错误弹层或异常。
    expect(api.cursorCalls, 1);
    expect(api.seen, [42]);
    expect(find.text('hello'), findsOneWidget);
    expect(tester.takeException(), isNull);
    expect(container.read(sessionUnreadProvider), isEmpty);
  });
}
