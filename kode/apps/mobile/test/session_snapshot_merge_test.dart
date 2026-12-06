import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

SessionDto _session({required int id, required String title}) => SessionDto(
  id: id,
  backendKey: 'codex',
  title: title,
  model: 'gpt-test',
  status: 'idle',
  tokens: TokensDto(),
);

Envelope _message({required int sessionId, required String role, int ts = 1}) =>
    Envelope(
      protocolVersion: 'v1',
      schemaVersion: 1,
      sessionId: sessionId,
      ts: ts,
      type: 'message',
      payload: {'id': '$sessionId-$ts', 'role': role, 'text': 'message'},
    );

class _FakeApiClient extends ApiClient {
  _FakeApiClient(this.responses)
    : super(
        Endpoint(
          serverUrl: 'http://127.0.0.1:47870',
          token: 'test-token',
          deviceId: 'test-device',
          deviceName: 'Test desktop',
        ),
      );

  final List<List<SessionDto>> responses;
  int calls = 0;

  @override
  Future<List<SessionDto>> listSessions() async {
    final index = calls < responses.length ? calls : responses.length - 1;
    calls++;
    return responses[index];
  }
}

void main() {
  test('identical retransmitted snapshots retain list and row identity', () {
    final rows = [
      _session(id: 7, title: 'same'),
      _session(id: 8, title: 'other'),
    ];
    expect(
      mergeSessionSnapshot(rows, _session(id: 7, title: 'same')),
      same(rows),
    );
    final changed = mergeSessionSnapshot(rows, _session(id: 7, title: 'new'));
    expect(changed[1], same(rows[1]));
  });

  test('chat and list selection ignore token-only and unrelated changes', () {
    final rows = [
      _session(id: 7, title: 'same'),
      _session(id: 8, title: 'other'),
    ];
    final tokenUpdate = [
      rows[0].copyWith(tokens: TokensDto(output: 10)),
      rows[1],
    ];
    expect(ChatSessionSelection(rows, 7), ChatSessionSelection(tokenUpdate, 7));
    expect(ChatSessionSelection(rows), ChatSessionSelection(tokenUpdate));
    final otherUpdate = [rows[0], rows[1].copyWith(title: 'different')];
    expect(ChatSessionSelection(rows, 7), ChatSessionSelection(otherUpdate, 7));
    expect(
      ChatSessionSelection(rows),
      isNot(ChatSessionSelection(otherUpdate)),
    );
    final child = SessionDto.fromJson({
      'id': 9,
      'parent_session_id': 7,
      'status': 'busy',
    });
    expect(
      ChatSessionSelection([...rows, child], 7),
      isNot(ChatSessionSelection(rows, 7)),
    );
  });

  test('authoritative snapshot replaces an empty cached title', () {
    final merged = mergeSessionSnapshot([
      _session(id: 7, title: ''),
    ], _session(id: 7, title: 'mobile title 已同步'));

    expect(merged, hasLength(1));
    expect(merged.single.title, 'mobile title 已同步');
  });

  test('authoritative snapshot inserts a previously unknown session', () {
    final merged = mergeSessionSnapshot([
      _session(id: 7, title: 'existing'),
    ], _session(id: 8, title: 'new'));

    expect(merged.map((session) => session.id), [7, 8]);
  });

  test('a republished conversation replaces its row by session uuid', () {
    SessionDto row(int id, String? uuid) => SessionDto(
      id: id,
      backendKey: 'codex',
      title: 't$id',
      model: 'gpt-test',
      status: 'idle',
      sessionUuid: uuid,
      tokens: TokensDto(),
    );
    final merged = mergeSessionSnapshot([
      row(7, 'native-a'),
      row(8, null),
    ], row(9, 'native-a'));
    expect(merged.map((session) => session.id), [9, 8]);
    // Sessions without a native id are never merged with each other.
    expect(mergeSessionSnapshot(merged, row(10, null)), hasLength(3));
  });

  test(
    'session.updated keys rows by the envelope id, not the payload id',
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
      // An older relay forwards the desktop-local runtime id in the payload.
      events.add(
        Envelope(
          protocolVersion: 'v1',
          schemaVersion: 1,
          sessionId: 7,
          ts: 1,
          type: 'session.updated',
          payload: {
            'id': 1099511627779,
            'backend_key': 'codex',
            'title': 'busy now',
            'model': 'gpt-test',
            'status': 'busy',
            'tokens': <String, int>{},
          },
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final sessions = container.read(sessionsProvider).valueOrNull!;
      expect(sessions, hasLength(1));
      expect(sessions.single.id, 7);
      expect(sessions.single.title, 'busy now');
    },
  );

  test('session.updated replaces the cached DTO in the provider', () async {
    final api = _FakeApiClient([
      [_session(id: 7, title: '')],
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
      Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 7,
        ts: 1,
        type: 'session.updated',
        payload: {
          'id': 7,
          'backend_key': 'codex',
          'title': 'updated live',
          'model': 'gpt-test',
          'status': 'idle',
          'tokens': <String, int>{},
        },
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(
      container.read(sessionsProvider).valueOrNull!.single.title,
      'updated live',
    );
  });

  test('connection.hello refreshes an authoritative title', () async {
    final api = _FakeApiClient([
      [_session(id: 7, title: '')],
      [_session(id: 7, title: 'refreshed after reconnect')],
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
      Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 0,
        ts: 1,
        type: 'connection.hello',
        payload: const {},
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(api.calls, 2);
    expect(
      container.read(sessionsProvider).valueOrNull!.single.title,
      'refreshed after reconnect',
    );
  });

  test('unread counts ignore user messages and clear while viewing', () async {
    final events = StreamController<Envelope>();
    final container = ProviderContainer(
      overrides: [eventStreamProvider.overrideWith((ref) => events.stream)],
    );
    addTearDown(() async {
      container.dispose();
      await events.close();
    });

    container.read(sessionUnreadCountProvider);
    events
      ..add(_message(sessionId: 7, role: 'user'))
      ..add(_message(sessionId: 7, role: 'assistant', ts: 2));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(sessionUnreadCountProvider), {7: 1});

    container.read(sessionUnreadCountProvider.notifier).viewSession(7);
    events.add(_message(sessionId: 7, role: 'assistant', ts: 3));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(sessionUnreadCountProvider), isEmpty);

    container.read(sessionUnreadCountProvider.notifier).leaveSession(7);
    events.add(_message(sessionId: 7, role: 'assistant', ts: 4));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(sessionUnreadCountProvider), {7: 1});
  });

  test('unread count caps at the 99+ sentinel', () async {
    final events = StreamController<Envelope>();
    final container = ProviderContainer(
      overrides: [eventStreamProvider.overrideWith((ref) => events.stream)],
    );
    addTearDown(() async {
      container.dispose();
      await events.close();
    });

    container.read(sessionUnreadCountProvider);
    for (var i = 0; i < 105; i++) {
      events.add(_message(sessionId: 7, role: 'assistant', ts: i));
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(container.read(sessionUnreadCountProvider), {7: 100});
  });

  testWidgets(
    'attention badge is static and nonvisual events do not rebuild the list',
    (tester) async {
      final api = _FakeApiClient([
        [_session(id: 7, title: 'Waiting')],
      ]);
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
            home: const SessionsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      Envelope event(String type, Map<String, dynamic> payload) => Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 7,
        ts: 1,
        type: type,
        payload: payload,
      );
      events.add(event('ask_user_question', {'question_id': 'ask-1'}));
      await tester.pumpAndSettle();
      expect(find.text('Ask'), findsOneWidget);
      expect(tester.binding.transientCallbackCount, 0);
      final list = tester.widget<ListView>(find.byType(ListView).first);
      final before = container.read(sessionsProvider).valueOrNull;
      events.add(event('session.status', {'status': 'idle'}));
      events.add(event('pty_bytes', {'bytes': 'ignored'}));
      await tester.pump();
      expect(container.read(sessionsProvider).valueOrNull, same(before));
      expect(tester.widget<ListView>(find.byType(ListView).first), same(list));
      events.add(event('meta', {'output_tokens': 123}));
      await tester.pump();
      expect(
        container.read(sessionsProvider).valueOrNull!.single.tokens.output,
        123,
      );
      expect(tester.widget<ListView>(find.byType(ListView).first), same(list));
    },
  );

  testWidgets('session row renders the capped 99+ unread badge', (
    tester,
  ) async {
    final api = _FakeApiClient([
      [_session(id: 7, title: 'Unread session')],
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

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: KillLaTheme.light(),
          home: const SessionsScreen(),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    for (var i = 0; i < 105; i++) {
      events.add(_message(sessionId: 7, role: 'assistant', ts: i));
    }
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.text('99+'), findsOneWidget);
    expect(
      find.bySemanticsLabel(RegExp(r'99\+ unread messages')),
      findsOneWidget,
    );
  });
}
