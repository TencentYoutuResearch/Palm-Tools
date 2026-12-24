import 'dart:async';
import 'dart:ui' show Tristate;

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/queue_icons.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_send_button.dart';
import 'package:kode_mobile/src/ui/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeApiClient extends ApiClient {
  final sent = <String>[];
  final sentModes = <String?>[];
  List<SessionDto> sessions = const [];
  var interrupts = 0;
  List<Envelope> history = const [];
  final historyCalls = <({int? before, int? limit})>[];
  Future<InputDispatchReceipt> Function()? onSend;
  Future<void> Function(int, String, String)? onEditQueue;
  Future<void> Function(int, String)? onSteerQueue;
  final steered = <String>[];

  @override
  Future<void> editQueuedMessage(int id, String itemId, String text) async {
    await onEditQueue?.call(id, itemId, text);
  }

  @override
  Future<void> steerQueuedMessage(int id, String itemId) async {
    steered.add(itemId);
    await onSteerQueue?.call(id, itemId);
  }

  _FakeApiClient()
    : super(
        Endpoint(
          serverUrl: 'http://127.0.0.1:47870',
          token: 'test-token',
          deviceId: 'test-device',
          deviceName: 'Test desktop',
        ),
      );

  @override
  Future<List<SessionDto>> listSessions() async => sessions;

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async {
    historyCalls.add((before: before, limit: limit));
    final take = limit ?? 1000;
    final source = before == null
        ? history
        : history.where((event) => event.ts < before).toList(growable: false);
    return source.length > take ? source.sublist(source.length - take) : source;
  }

  @override
  Future<InputDispatchReceipt> sendInputText(
    int id,
    String text, {
    String? mode,
  }) async {
    sent.add(text);
    sentModes.add(mode);
    return onSend?.call() ??
        const InputDispatchReceipt(commandId: 'cmd-test', status: 'dispatched');
  }

  @override
  Future<void> interruptSession(int id) async {
    interrupts++;
  }
}

Envelope _commandEvent(String status, {String commandId = 'cmd-test'}) =>
    Envelope(
      protocolVersion: 'v1',
      schemaVersion: 1,
      sessionId: 7,
      ts: DateTime.now().millisecondsSinceEpoch,
      type: 'command.status',
      payload: {'command_id': commandId, 'status': status, 'error': null},
    );

Envelope _userMessageEvent(String text) => Envelope(
  protocolVersion: 'v1',
  schemaVersion: 1,
  sessionId: 7,
  ts: DateTime.now().millisecondsSinceEpoch,
  type: 'message',
  payload: {
    // Cloud envelopes rewrite session_id but preserve the desktop-local id
    // embedded in the semantic message payload. Text reconciliation must
    // therefore work even when the numeric id prefix differs.
    'id': '91-${sessionSemanticMessageId(7, text).split('-').last}',
    'role': 'user',
    'text': text,
  },
);

/// Alternating turns, so finished turns have nothing to fold.
Envelope _historyEvent(int index) {
  final event = _assistantMessageEvent(index);
  if (index.isOdd) return event;
  return Envelope(
    protocolVersion: event.protocolVersion,
    schemaVersion: event.schemaVersion,
    sessionId: event.sessionId,
    ts: event.ts,
    type: event.type,
    payload: {...event.payload, 'id': 'user-$index', 'role': 'user'},
  );
}

Envelope _assistantMessageEvent(int index) => Envelope(
  protocolVersion: 'v1',
  schemaVersion: 1,
  sessionId: 7,
  ts: index,
  type: 'message',
  payload: {
    'id': 'assistant-$index',
    'role': 'assistant',
    'text': [
      'History message $index',
      ...List.filled(
        index % 7 + 1,
        'Variable-height history content forces lazy list layout.',
      ),
    ].join('\n\n'),
  },
);

Envelope _attentionEvent(
  String type,
  int ts, [
  Map<String, dynamic> payload = const {},
]) => Envelope(
  protocolVersion: 'v1',
  schemaVersion: 1,
  sessionId: 7,
  ts: ts,
  type: type,
  payload: payload,
);

Future<void> _settle() async {
  await Future<void>.delayed(const Duration(milliseconds: 20));
}

Future<void> _pumpFrames(WidgetTester tester, [int count = 24]) async {
  for (var i = 0; i < count; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

final _sendButton = find.byType(SessionSendButton);

Finder _glyph(DshGlyph glyph) => find.byWidgetPredicate(
  (widget) => widget is DshVectorIcon && widget.glyph == glyph,
);

Finder _composerGlyph(DshGlyph glyph) =>
    find.descendant(of: _sendButton, matching: _glyph(glyph));

Finder _dockGlyph(DshGlyph glyph) => find.descendant(
  of: find.byKey(const ValueKey('session-queue-dock')),
  matching: _glyph(glyph),
);

/// A queue row action by its name: `edit`, `remove` or `steer`.
Finder _queueAction(String action, String itemId) =>
    find.byKey(ValueKey('session-queue-$action-$itemId'));

Tristate _enabledState(WidgetTester tester, Finder finder) =>
    tester.getSemantics(finder).flagsCollection.isEnabled;

Map<String, dynamic> _queued(String id, [String? preview]) => {
  'id': id,
  'text': preview ?? id,
  'text_preview': preview ?? id,
};

/// A busy-send choice made on a build that has already dropped the value an
/// older build stored, as `SharedPreferences` holds it.
Map<String, Object> _chosen(String mode) => {
  'busy_send_mode': mode,
  'busy_send_mode_legacy_choice_dropped': true,
};

/// Session 7 as a `session.updated` event would publish it.
Envelope _sessionUpdated(Map<String, dynamic> session) => Envelope(
  protocolVersion: 'v1',
  schemaVersion: 1,
  sessionId: 7,
  ts: DateTime.now().millisecondsSinceEpoch,
  type: 'session.updated',
  payload: {
    'id': 7,
    'backend_key': 'codex',
    'title': 'Active task',
    ...session,
  },
);

/// Shows session 7 with the desktop's [session] fields on an empty history.
Future<ProviderContainer> _pumpSession(
  WidgetTester tester,
  _FakeApiClient api, {
  Map<String, dynamic> session = const {},
  Stream<Envelope> events = const Stream<Envelope>.empty(),
  Locale locale = const Locale('en'),
  ThemeData? theme,
  double textScale = 1,
  bool disableAnimations = false,
}) async {
  api.sessions = [
    SessionDto.fromJson({
      'id': 7,
      'backend_key': 'codex',
      'title': 'Active task',
      'model': 'gpt-test',
      ...session,
    }),
  ];
  final container = ProviderContainer(
    overrides: [
      apiClientProvider.overrideWithValue(api),
      eventStreamProvider.overrideWith((ref) => events),
    ],
  );
  addTearDown(container.dispose);
  await tester.pumpWidget(
    UncontrolledProviderScope(
      // A reused scope would keep the session state of the previous tree.
      key: UniqueKey(),
      container: container,
      child: MaterialApp(
        theme: theme ?? KillLaTheme.light(),
        locale: locale,
        supportedLocales: const [Locale('en'), Locale('zh')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            textScaler: TextScaler.linear(textScale),
            disableAnimations: disableAnimations,
          ),
          child: child!,
        ),
        home: const SessionDetailScreen(sessionId: 7),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return container;
}

Future<void> _type(WidgetTester tester, String text) async {
  await tester.enterText(
    find.byKey(const ValueKey('session-composer-input')),
    text,
  );
  await tester.pump();
}

void main() {
  testWidgets(
    'queue editing preserves the draft after the runtime consumes the item',
    (tester) async {
      var edits = 0;
      final api = _FakeApiClient()
        ..onEditQueue = (id, item, text) async {
          edits++;
          expect((id, item, text), (7, 'pending-id', 'unsaved change'));
          throw ApiException(409, 'already_consumed', '');
        };
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      await _pumpSession(
        tester,
        api,
        events: events.stream,
        session: {
          'backend_key': 'antigravity',
          'runtime_backend_key': 'dsh:builtin-antigravity',
          'status': 'busy',
          'queued_inputs': [_queued('pending-id', 'original text')],
        },
      );

      // One queued message is the dock itself: nothing stands between it and
      // its actions.
      expect(find.byKey(const ValueKey('session-queue-dock')), findsOneWidget);
      expect(find.byKey(const ValueKey('session-queue-header')), findsNothing);
      expect(find.text('original text'), findsOneWidget);
      await tester.tap(_queueAction('edit', 'pending-id'));
      await tester.pumpAndSettle();
      expect(find.text('Editing queued message'), findsOneWidget);
      await _type(tester, 'unsaved change');
      // The primary button now saves the queued message instead of sending.
      expect(_composerGlyph(DshGlyph.checkOutline), findsOneWidget);
      await tester.tap(_sendButton);
      await tester.pumpAndSettle();
      expect(find.text('Editing queued message'), findsNothing);
      expect(find.text('unsaved change'), findsOneWidget);
      expect(
        find.text('Message already sent — your edits remain in the composer.'),
        findsOneWidget,
      );

      // Cancelling an edit leaves the queued message as it was.
      await tester.tap(_queueAction('edit', 'pending-id'));
      await tester.pumpAndSettle();
      expect(find.text('Editing queued message'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('session-queue-edit-cancel')));
      await tester.pumpAndSettle();
      expect(find.text('Editing queued message'), findsNothing);
      expect(edits, 1);
    },
  );

  testWidgets(
    'live chat ignores unrelated and PTY events, batches in order, caches grouping',
    (tester) async {
      final api = _FakeApiClient()..history = [_assistantMessageEvent(1)];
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
      final transcript = find.byKey(const ValueKey('session-transcript'));
      ListView list() => tester.widget<ListView>(transcript);
      SliverChildBuilderDelegate delegate() =>
          list().childrenDelegate as SliverChildBuilderDelegate;
      Envelope event(
        int id,
        int ts,
        String type,
        Map<String, dynamic> payload,
      ) => Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: id,
        ts: ts,
        type: type,
        payload: payload,
      );
      events.add(event(7, 1, 'session.status', {'status': 'busy'}));
      await tester.pumpAndSettle();
      final initial = list();
      events.add(
        event(99, 2, 'message', {
          'id': 'other',
          'role': 'assistant',
          'text': 'other',
        }),
      );
      events.add(event(7, 3, 'pty_bytes', {'bytes': 'ignored'}));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 80));
      expect(list(), same(initial));
      expect(find.byType(BackdropFilter), findsNothing);

      events.add(_assistantMessageEvent(2));
      events.add(_assistantMessageEvent(3));
      events.add(_assistantMessageEvent(4));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(list(), same(initial));
      await tester.pump(const Duration(milliseconds: 16));
      await _pumpFrames(tester, 4);
      expect(delegate().childCount, 5);
      expect(delegate().findIndexByKey(const ValueKey('m-assistant-2')), 1);
      expect(delegate().findIndexByKey(const ValueKey('m-assistant-3')), 2);
      final afterBatch = list();
      events.add(_assistantMessageEvent(4));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 66));
      expect(list(), same(afterBatch));

      final lookup = delegate().findChildIndexCallback;
      await tester.tap(find.byKey(const ValueKey('session-composer-input')));
      await tester.pumpAndSettle();
      expect(delegate().findChildIndexCallback, same(lookup));
      // Running status has no continuous progress animation.
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(tester.binding.transientCallbackCount, 0);

      // Same-id streaming snapshots are applied in arrival order; an
      // authoritative turn finish flushes the pending batch before 66 ms.
      for (var i = 0; i < 30; i++) {
        events.add(
          event(7, 5 + i, 'message', {
            'id': 'streamed',
            'role': 'assistant',
            'streaming': true,
            'text': 'Streaming revision $i',
          }),
        );
      }
      events.add(
        event(7, 35, 'message', {
          'id': 'streamed',
          'role': 'assistant',
          'streaming': false,
          'text': 'Stream final answer',
        }),
      );
      events.add(event(7, 36, 'session.turn_finished', {}));
      await tester.pump();
      await _pumpFrames(tester, 3);
      expect(delegate().findIndexByKey(const ValueKey('m-streamed')), 4);
      expect(find.textContaining('Stream final answer'), findsOneWidget);
      expect(find.textContaining('Streaming revision'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('resolved approval stays submitted after history replay', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..history = [
        Envelope(
          protocolVersion: 'v1',
          schemaVersion: 1,
          sessionId: 7,
          ts: 1,
          type: 'ask_user_question',
          payload: {
            'request_id': 'approval',
            'question_id': 'approval',
            'source': 'acp_permission',
            'question': 'Fixture approval',
            'options': [
              {'label': 'Deny', 'option_id': 'deny'},
            ],
          },
        ),
        Envelope(
          protocolVersion: 'v1',
          schemaVersion: 1,
          sessionId: 7,
          ts: 2,
          type: 'interaction.resolved',
          payload: {'request_id': 'approval'},
        ),
      ];
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    expect(find.text('Submitted'), findsOneWidget);
    expect(find.text('Submit answer'), findsNothing);
    expect(
      tester
          .widget<FilledButton>(find.widgetWithText(FilledButton, 'Submitted'))
          .onPressed,
      isNull,
    );
  });

  testWidgets('history replay clears stale attention and unblocks sending', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..history = [
        _attentionEvent('ask_user_question', 1, {
          'request_id': 'ask-old',
          'question_id': 'ask-old',
        }),
        _attentionEvent('interaction.resolved', 2, {'request_id': 'ask-old'}),
        _attentionEvent('session.attention_cleared', 3),
        _assistantMessageEvent(4),
      ];
    final events = StreamController<Envelope>();
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
    addTearDown(events.close);
    addTearDown(container.dispose);
    container.read(sessionAttentionProvider.notifier).reconcile(7, 'ask');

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

    expect(find.text('Waiting for your response'), findsNothing);
    expect(container.read(sessionAttentionProvider)[7], isNull);

    await tester.enterText(
      find.byKey(const ValueKey('session-composer-input')),
      'continue without a pending prompt',
    );
    await tester.pump();
    await tester.tap(_sendButton);
    await tester.pump();

    expect(api.sent, ['continue without a pending prompt\n']);
  });

  testWidgets('reconnect clears attention when the clear event was missed', (
    tester,
  ) async {
    final ask = _attentionEvent('ask_user_question', 1, {
      'request_id': 'ask-old',
      'question_id': 'ask-old',
    });
    final api = _FakeApiClient()..history = [ask];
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
    expect(find.text('Waiting for your response'), findsOneWidget);
    expect(container.read(sessionAttentionProvider)[7], 'ask');

    api.history = [
      ask,
      _attentionEvent('interaction.resolved', 2, {'request_id': 'ask-old'}),
      _attentionEvent('session.attention_cleared', 3),
    ];
    events.add(
      Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 0,
        ts: 4,
        type: 'connection.hello',
        payload: const {'event_seq': 4},
      ),
    );
    await tester.pump();
    await tester.pumpAndSettle();

    expect(api.historyCalls.length, 2);
    expect(container.read(sessionAttentionProvider)[7], isNull);
    expect(find.text('Waiting for your response'), findsNothing);
  });

  testWidgets('an unresolved question still blocks sending', (tester) async {
    final api = _FakeApiClient()
      ..history = [
        _attentionEvent('ask_user_question', 1, {
          'request_id': 'ask-live',
          'question_id': 'ask-live',
        }),
      ];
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
    expect(container.read(sessionAttentionProvider)[7], 'ask');

    await tester.enterText(
      find.byKey(const ValueKey('session-composer-input')),
      'blocked message',
    );
    await tester.pump();
    await tester.tap(_sendButton);
    await tester.pump();

    expect(api.sent, isEmpty);
    expect(
      find.text('Answer the pending question or plan before sending.'),
      findsOneWidget,
    );
  });

  testWidgets(
    'native tool status updates merge into one card and keep input details',
    (tester) async {
      final api = _FakeApiClient()
        ..history = [
          Envelope(
            protocolVersion: 'v1',
            schemaVersion: 1,
            sessionId: 7,
            ts: 1,
            type: 'tool_use',
            payload: {
              'tool_use_id': 'operation',
              'name': 'Fixture command',
              'input': {'command': 'fixture operation'},
              'status': 'pending',
            },
          ),
          Envelope(
            protocolVersion: 'v1',
            schemaVersion: 1,
            sessionId: 7,
            ts: 2,
            type: 'tool_use',
            payload: {'tool_use_id': 'operation', 'status': 'failed'},
          ),
        ];
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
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
      // The finished turn folds; the merged call sits behind it.
      await tester.tap(find.textContaining('Completed in'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Called tools'));
      await tester.pumpAndSettle();
      expect(find.text('Fixture command'), findsOneWidget);
      expect(find.byIcon(Icons.close_rounded), findsOneWidget);
      await tester.tap(find.text('Fixture command'));
      await tester.pumpAndSettle();
      expect(find.textContaining('fixture operation'), findsOneWidget);
      events.add(api.history.last);
      await tester.pump();
      expect(find.text('Fixture command'), findsOneWidget);
    },
  );
  test('semantic message id matches bridge UTF-8 FNV-1a', () {
    expect(sessionSemanticMessageId(7, 'hello'), '7-1335831723');
    expect(sessionSemanticMessageId(7, '发送消息'), '7-4277896786');
  });

  test('composer input is submitted immediately and shown as queued', () async {
    final api = _FakeApiClient();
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

    container
        .read(sessionMessageQueueProvider.notifier)
        .enqueue(sessionId: 7, text: 'hello\r\nworld');
    await _settle();

    expect(api.sent, ['hello\nworld\n']);
    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.queued,
    );
  });

  test('explicit steer mode is preserved through a retry', () async {
    final api = _FakeApiClient();
    var failures = 1;
    api.onSend = () {
      if (failures-- > 0) throw StateError('offline');
      return Future.value(
        const InputDispatchReceipt(
          commandId: 'cmd-steer',
          status: 'dispatched',
        ),
      );
    };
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

    final queued = container
        .read(sessionMessageQueueProvider.notifier)
        .enqueue(sessionId: 7, text: 'correct course', mode: 'steer');
    await _settle();
    expect(api.sentModes, ['steer']);
    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.failed,
    );

    container.read(sessionMessageQueueProvider.notifier).retry(7, queued!.id);
    await _settle();
    expect(api.sentModes, ['steer', 'steer']);
    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.mode,
      'steer',
    );
  });

  test('executed command receipt changes queued message to sent', () async {
    final api = _FakeApiClient();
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

    container
        .read(sessionMessageQueueProvider.notifier)
        .enqueue(sessionId: 7, text: 'send while busy');
    await _settle();
    events.add(_commandEvent('executed'));
    await _settle();

    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.sent,
    );
  });

  test('synced CLI user message changes sent message to processed', () async {
    final api = _FakeApiClient();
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

    container
        .read(sessionMessageQueueProvider.notifier)
        .enqueue(sessionId: 7, text: 'process this next');
    await _settle();
    events.add(_commandEvent('executed'));
    await _settle();
    events.add(_userMessageEvent('process this next'));
    await _settle();

    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.processed,
    );
  });

  test(
    'reconciles command confirmation that outruns the HTTP response',
    () async {
      final api = _FakeApiClient();
      final receipt = Completer<InputDispatchReceipt>();
      api.onSend = () => receipt.future;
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

      container
          .read(sessionMessageQueueProvider.notifier)
          .enqueue(sessionId: 7, text: 'fast confirmation');
      await _settle();
      events.add(_commandEvent('executed', commandId: 'cmd-fast'));
      await _settle();
      receipt.complete(
        const InputDispatchReceipt(commandId: 'cmd-fast', status: 'dispatched'),
      );
      await _settle();

      expect(
        container.read(sessionMessageQueueProvider)[7]!.single.status,
        SessionMessageQueueStatus.sent,
      );
    },
  );

  testWidgets('optimistic bubble stays visible and becomes processed', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final receipt = Completer<InputDispatchReceipt>();
    api.onSend = () => receipt.future;
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    await tester.pump();

    await tester.enterText(find.byType(TextField), 'keep this visible');
    await tester.pump();
    await tester.tap(_sendButton);
    await tester.pump();
    expect(find.text('keep this visible'), findsOneWidget);
    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.submitting,
    );
    expect(find.text('Sending'), findsOneWidget);

    receipt.complete(
      const InputDispatchReceipt(
        commandId: 'cmd-visible',
        status: 'dispatched',
      ),
    );
    await tester.pump();
    // Accepted by the desktop but not yet written: queued, not sent.
    expect(find.text('Queued'), findsOneWidget);
    expect(find.text('Sent'), findsNothing);

    // Leaving/reopening before the canonical message arrives must retain SENT.
    // First remain on this exact route through receipts and status redraws.
    for (var i = 0; i < 20; i++) {
      events.add(_commandEvent('executed', commandId: 'cmd-visible'));
      events.add(
        Envelope(
          protocolVersion: 'v1',
          schemaVersion: 1,
          sessionId: 7,
          ts: DateTime.now().millisecondsSinceEpoch,
          type: 'session.status',
          payload: {'status': i.isEven ? 'busy' : 'idle'},
        ),
      );
      await tester.pump(const Duration(milliseconds: 250));
      expect(find.text('keep this visible'), findsOneWidget);
      expect(find.text('Sent'), findsOneWidget);
    }
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: KillLaTheme.light(),
          home: const SessionDetailScreen(sessionId: 7),
        ),
      ),
    );
    expect(find.text('keep this visible'), findsOneWidget);
    expect(find.text('Sent'), findsOneWidget);
    await tester.pump();
    expect(find.text('keep this visible'), findsOneWidget);

    events.add(_userMessageEvent('keep this visible'));
    await tester.pumpAndSettle();
    expect(
      container.read(sessionMessageQueueProvider)[7]!.single.status,
      SessionMessageQueueStatus.processed,
    );
    expect(find.text('keep this visible'), findsOneWidget);
    expect(find.text('Processed'), findsOneWidget);
  });

  testWidgets(
    'the queue panel shows a long wait and the desktop stall report',
    (tester) async {
      final api = _FakeApiClient();
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
      addTearDown(container.dispose);
      final queuedAt = DateTime.now().millisecondsSinceEpoch - 15 * 60 * 1000;
      Map<String, dynamic> dto(Map<String, dynamic> extra) => {
        'id': 7,
        'backend_key': 'codex',
        'runtime_backend_key': 'dsh:builtin-codex',
        'title': 'Queued runtime session',
        'status': 'busy',
        'queued_inputs': [
          {
            'id': 'server-1',
            'text': 'waiting text',
            'text_preview': 'waiting text',
            'created_at': queuedAt,
          },
        ],
        ...extra,
      };
      api.sessions = [SessionDto.fromJson(dto({}))];
      Envelope updated(Map<String, dynamic> body) => Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 7,
        ts: DateTime.now().millisecondsSinceEpoch,
        type: 'session.updated',
        payload: body,
      );

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.light(),
            locale: const Locale('zh'),
            supportedLocales: const [Locale('en'), Locale('zh')],
            localizationsDelegates: const [
              GlobalMaterialLocalizations.delegate,
              GlobalWidgetsLocalizations.delegate,
              GlobalCupertinoLocalizations.delegate,
            ],
            home: const SessionDetailScreen(sessionId: 7),
          ),
        ),
      );
      await tester.pumpAndSettle();
      // The input is accepted but has not reached the Agent; its row says so.
      expect(find.text('waiting text'), findsOneWidget);
      expect(find.text(' · 已等待 15m'), findsOneWidget);
      expect(find.textContaining('队列已停止重试'), findsNothing);

      // The desktop reports why it stopped with this input still queued.
      events.add(
        updated(
          dto({
            'queue_stalled': {
              'since': queuedAt,
              'attempts': 6,
              'retry_at': null,
              'error': 'EIO: Agent registry write failed',
            },
          }),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.text('队列已停止重试：EIO: Agent registry write failed。修复原因或发送新消息后会继续处理。'),
        findsOneWidget,
      );

      // A recovering desktop is still retrying, which is a different notice.
      events.add(
        updated(
          dto({
            'queue_stalled': {
              'attempts': 2,
              'retry_at': DateTime.now().millisecondsSinceEpoch + 5000,
              'error': 'EIO: Agent registry write failed',
            },
          }),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.text('队列暂时无法启动，桌面端正在重试（已 2 次）：EIO: Agent registry write failed'),
        findsOneWidget,
      );
      expect(find.textContaining('队列已停止重试'), findsNothing);

      // The queue resumes: the notice and the wait disappear with the queue.
      events.add(updated(dto({'status': 'idle', 'queued_inputs': <Object>[]})));
      await tester.pumpAndSettle();
      expect(find.textContaining('队列暂时无法启动'), findsNothing);
      expect(find.byKey(const ValueKey('session-queue-dock')), findsNothing);
    },
  );

  test('delivery labels separate queued from sent and surface a long wait', () {
    const soon = Duration(seconds: 30);
    const late = Duration(minutes: 5);
    final stalled = QueueStalled.fromJson({
      'attempts': 6,
      'retry_at': null,
      'error': 'EIO',
    });
    final retrying = QueueStalled.fromJson({'attempts': 2, 'retry_at': 99});

    expect(deliveryLabel(null, waiting: soon), isNull);
    expect(
      deliveryLabel(SessionMessageQueueStatus.submitting, waiting: soon)!.label,
      'Sending',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.queued, waiting: soon)!.label,
      'Queued',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.sent, waiting: soon)!.label,
      'Sent',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.processed, waiting: late)!.label,
      'Processed',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.failed, waiting: soon)!.label,
      'Not sent',
    );

    // Just under the limit stays quiet; from the limit on, the wait is shown.
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: queuedNoticeAfter - const Duration(seconds: 1),
      )!.label,
      'Queued',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.queued, waiting: late)!.label,
      'Queued 5m',
    );
    expect(
      deliveryLabel(SessionMessageQueueStatus.sent, waiting: late)!.label,
      'Sent 5m',
    );

    // The desktop's own stall report is shown as such, and only for queued input.
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: soon,
        stalled: stalled,
      )!.label,
      'Queued · stalled',
    );
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: soon,
        stalled: stalled,
      )!.alert,
      isTrue,
    );
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: soon,
        stalled: retrying,
      )!.label,
      'Queued · retrying',
    );
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: soon,
        stalled: retrying,
      )!.alert,
      isFalse,
    );
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.sent,
        waiting: soon,
        stalled: stalled,
      )!.label,
      'Sent',
    );
    expect(
      deliveryLabel(
        SessionMessageQueueStatus.queued,
        waiting: late,
        stalled: stalled,
      )!.alert,
      isTrue,
    );
  });

  testWidgets('repeated user text keeps both message bubbles after sync', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    await tester.pump();

    Future<void> sendRepeatedMessage() async {
      await tester.enterText(find.byType(TextField), 'same message');
      await tester.tap(_sendButton);
      await tester.pump();
      events.add(_userMessageEvent('same message'));
      await tester.pump();
    }

    await sendRepeatedMessage();
    await sendRepeatedMessage();

    expect(find.text('same message'), findsNWidgets(2));
    expect(find.text('Processed'), findsNWidgets(2));
  });

  testWidgets('tapping outside the composer dismisses the software keyboard', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    await tester.pump();

    final composer = find.byType(TextField).first;
    await tester.tap(composer);
    await tester.enterText(composer, 'draft');
    expect(tester.testTextInput.isVisible, isTrue);

    // Tap the transcript area, which is outside the composer regardless of
    // whether the session already rendered an empty-state message.
    await tester.tapAt(const Offset(20, 120));
    await tester.pump();

    expect(tester.testTextInput.isVisible, isFalse);
    expect(
      tester
          .widget<EditableText>(find.byType(EditableText).first)
          .focusNode
          .hasFocus,
      isFalse,
    );
  });

  testWidgets('composer draft survives leaving and reopening the session', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
    addTearDown(container.dispose);

    Widget app(Widget home) => UncontrolledProviderScope(
      container: container,
      child: MaterialApp(theme: KillLaTheme.light(), home: home),
    );

    await tester.pumpWidget(app(const SessionDetailScreen(sessionId: 7)));
    await tester.pump();
    await tester.enterText(find.byType(TextField).first, 'unfinished draft');
    expect(container.read(sessionDraftProvider)[7], 'unfinished draft');

    await tester.pumpWidget(app(const SizedBox()));
    await tester.pump();
    await tester.pumpWidget(app(const SessionDetailScreen(sessionId: 7)));
    await tester.pump();

    expect(find.text('unfinished draft'), findsOneWidget);
  });

  testWidgets('sending clears the saved composer draft', (tester) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    await tester.pump();
    await tester.enterText(find.byType(TextField).first, 'send this draft');
    await tester.pump();
    expect(container.read(sessionDraftProvider)[7], 'send this draft');

    final sendButton = tester.widget<FilledButton>(
      find.descendant(of: _sendButton, matching: find.byType(FilledButton)),
    );
    sendButton.onPressed!();
    await tester.pump();

    expect(container.read(sessionDraftProvider).containsKey(7), isFalse);
    expect(api.sent, ['send this draft\n']);
  });

  testWidgets('focused busy composer exposes permissions, audio, and stop', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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
    await tester.pump();
    events.add(
      Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 7,
        ts: DateTime.now().millisecondsSinceEpoch,
        type: 'session.status',
        payload: const {'status': 'busy'},
      ),
    );
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('session-composer-input')));
    await tester.pumpAndSettle();
    expect(find.textContaining('Permissions:'), findsNothing);
    expect(find.byIcon(Icons.shield_outlined), findsOneWidget);
    expect(find.byIcon(Icons.mic_none_rounded), findsOneWidget);
    expect(find.byIcon(Icons.stop_rounded), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-permission-menu')));
    await tester.pumpAndSettle();
    expect(find.text('Auto-accept edits'), findsOneWidget);
    expect(find.byIcon(Icons.edit_note_rounded), findsOneWidget);
    expect(
      tester
          .widget<TextField>(
            find.byKey(const ValueKey('session-composer-input')),
          )
          .focusNode!
          .hasFocus,
      isTrue,
    );
    expect(tester.testTextInput.isVisible, isTrue);

    await tester.tapAt(const Offset(8, 8));
    await tester.pumpAndSettle();

    await tester.tap(find.byIcon(Icons.stop_rounded));
    await tester.pump();
    expect(api.interrupts, 1);
  });

  testWidgets('keyboard inset lifts the transcript and composer above it', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);

    final api = _FakeApiClient()
      ..history = List.generate(12, _assistantMessageEvent);
    final events = StreamController<Envelope>();
    addTearDown(events.close);
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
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

    final composer = find.byType(TextField).first;
    await tester.tap(composer);
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    await tester.pumpAndSettle();

    expect(tester.getBottomLeft(composer).dy, lessThanOrEqualTo(544));
    expect(
      tester.getBottomLeft(find.byKey(const ValueKey('session-transcript'))).dy,
      lessThanOrEqualTo(544),
    );

    final trigger = find.byKey(const ValueKey('session-permission-menu'));
    await tester.tap(trigger);
    await tester.pumpAndSettle();
    final menuItems = find.byType(PopupMenuItem<String>);
    expect(menuItems, findsNWidgets(4));
    expect(
      tester.getBottomRight(menuItems.last).dy,
      lessThan(tester.getTopLeft(trigger).dy),
    );
    expect(tester.getSize(menuItems.first).width, lessThanOrEqualTo(224));
    expect(tester.testTextInput.isVisible, isTrue);
  });

  testWidgets(
    'opens at latest message and offers a jump back after scrolling',
    (tester) async {
      final api = _FakeApiClient()..history = List.generate(160, _historyEvent);
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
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
      await tester.pump();
      await _pumpFrames(tester);

      expect(find.textContaining('History message 159'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('scroll-to-bottom')).hitTestable(),
        findsNothing,
      );

      await tester.drag(find.byType(ListView), const Offset(0, 420));
      await _pumpFrames(tester, 8);

      expect(find.byKey(const ValueKey('scroll-to-bottom')), findsOneWidget);

      tester
          .widget<IconButton>(find.byKey(const ValueKey('scroll-to-bottom')))
          .onPressed!();
      await _pumpFrames(tester, 40);

      final transcript = tester.widget<ListView>(
        find.byKey(const ValueKey('session-transcript')),
      );
      expect(transcript.controller!.position.extentAfter, lessThan(1));
      expect(
        find.byKey(const ValueKey('scroll-to-bottom')).hitTestable(),
        findsNothing,
      );
    },
  );

  testWidgets(
    'scrolling to the top auto-loads older history and preserves the reading anchor',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = _FakeApiClient()
        ..history = List.generate(1501, _historyEvent);
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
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
      await tester.pump();
      await _pumpFrames(tester);

      expect(api.historyCalls.length, 1);
      final transcript = tester.widget<ListView>(
        find.byKey(const ValueKey('session-transcript')),
      );
      transcript.controller!.jumpTo(0);
      await tester.pump();
      await _pumpFrames(tester, 24);

      expect(api.historyCalls.length, 2);
      expect(api.historyCalls.last.before, 501);
      expect(api.historyCalls.last.limit, 500);
      expect(transcript.controller!.position.pixels, greaterThan(0));
    },
  );

  testWidgets(
    'pull-down loads older history before falling back to a latest refresh',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = _FakeApiClient()
        ..history = List.generate(1001, _historyEvent);
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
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
      await tester.pump();
      await _pumpFrames(tester);

      var refresh = tester.widget<RefreshIndicator>(
        find.byType(RefreshIndicator),
      );
      var pending = refresh.onRefresh();
      await tester.pump();
      await _pumpFrames(tester, 24);
      await pending;

      expect(api.historyCalls.length, 2);
      expect(api.historyCalls.last.before, 1);
      expect(api.historyCalls.last.limit, 500);

      // The short older page exhausted history; the next pull refreshes the
      // newest window instead of re-requesting an empty older page.
      refresh = tester.widget<RefreshIndicator>(find.byType(RefreshIndicator));
      pending = refresh.onRefresh();
      await tester.pump();
      await _pumpFrames(tester, 24);
      await pending;
      expect(api.historyCalls.length, 3);
      expect(api.historyCalls.last.before, isNull);
      expect(api.historyCalls.last.limit, 1000);
    },
  );
  testWidgets('following the desktop leaves the busy-send choice to it', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    SharedPreferences.setMockInitialValues({});
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'busy_send_mode': 'steer',
      },
    );

    // The desktop publishes "insert now", so the button says so, while the
    // submission carries no mode: the desktop's live setting decides.
    await _type(tester, 'follow desktop');
    expect(_composerGlyph(DshGlyph.steerSend), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pump();
    expect(api.sentModes, [null]);

    // A long press sends this one message the other way.
    await _type(tester, 'queue this one instead');
    await tester.longPress(_sendButton);
    await tester.pump();
    expect(api.sentModes.last, 'queue');

    // It was a one-off: the next tap follows the desktop again.
    await _type(tester, 'follow again');
    await tester.tap(_sendButton);
    await tester.pump();
    expect(api.sentModes, [null, 'queue', null]);
  });

  testWidgets("the phone's own choice overrides the desktop default", (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    SharedPreferences.setMockInitialValues(_chosen('queue'));
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'busy_send_mode': 'steer',
      },
    );
    await _type(tester, 'queue it');
    expect(_composerGlyph(DshGlyph.sendUpOutline), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pump();
    expect(api.sentModes, ['queue']);
    await _type(tester, 'insert it');
    await tester.longPress(_sendButton);
    await tester.pump();
    expect(api.sentModes.last, 'steer');

    // The other way round, on a desktop that queues.
    SharedPreferences.setMockInitialValues(_chosen('steer'));
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {'status': 'busy', 'steering_available': true},
    );
    await _type(tester, 'insert it');
    expect(_composerGlyph(DshGlyph.steerSend), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pump();
    expect(api.sentModes.last, 'steer');
    await _type(tester, 'queue it');
    await tester.longPress(_sendButton);
    await tester.pump();
    expect(api.sentModes.last, 'queue');
  });

  testWidgets('a choice stored by an older build follows the desktop again', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..onSend = () async => const InputDispatchReceipt(
        commandId: 'cmd-queued',
        status: 'executed',
        delivery: 'queued',
      );
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    // A build before #332 stored the pick without the marker of today.
    SharedPreferences.setMockInitialValues({'busy_send_mode': 'steer'});
    final container = await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'busy_send_mode': 'queue',
      },
    );

    // The desktop publishes "queue": the button follows it rather than the
    // stored "steer", and the submission leaves the choice to the desktop.
    await _type(tester, 'follow again');
    expect(_composerGlyph(DshGlyph.sendUpOutline), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pumpAndSettle();
    expect(api.sentModes, [null]);
    // The desktop queued it, which is no fallback from "insert now".
    expect(container.read(steerFallbackProvider(7)), 0);
    expect(find.text("Couldn't insert now — added to queue."), findsNothing);

    // It happened once: the stored pick is gone and the marker is set.
    final preferences = await SharedPreferences.getInstance();
    expect(preferences.containsKey('busy_send_mode'), isFalse);
    expect(
      preferences.getBool('busy_send_mode_legacy_choice_dropped'),
      isTrue,
    );

    // A choice made now is this phone's own and outlasts the next start.
    await container.read(busySendPreferenceProvider.notifier).setMode('steer');
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'busy_send_mode': 'queue',
      },
    );
    await _type(tester, 'my own choice');
    expect(_composerGlyph(DshGlyph.steerSend), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pump();
    expect(api.sentModes.last, 'steer');
  });

  testWidgets('a session that cannot steer never asks for it', (tester) async {
    // Even a desktop that answers "queued" is then no fallback to report.
    final api = _FakeApiClient()
      ..onSend = () async => const InputDispatchReceipt(
        commandId: 'cmd-queued',
        status: 'executed',
        delivery: 'queued',
      );
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    SharedPreferences.setMockInitialValues(_chosen('steer'));
    final container = await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {'status': 'busy', 'steering_available': false},
    );
    await _type(tester, 'not here');
    expect(_composerGlyph(DshGlyph.sendUpOutline), findsOneWidget);
    await tester.tap(_sendButton);
    await tester.pumpAndSettle();
    expect(api.sentModes, [null]);
    expect(container.read(steerFallbackProvider(7)), 0);
    expect(find.text("Couldn't insert now — added to queue."), findsNothing);

    // There is no complementary long press to take either.
    await _type(tester, 'still not here');
    await tester.longPress(_sendButton);
    await tester.pump();
    expect(api.sent, hasLength(1));
  });

  testWidgets('a steer the desktop has to queue is reported', (tester) async {
    final api = _FakeApiClient()
      ..onSend = () async => const InputDispatchReceipt(
        commandId: 'cmd-steer',
        status: 'executed',
        delivery: 'queued',
      );
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    SharedPreferences.setMockInitialValues(_chosen('steer'));
    final container = await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {'status': 'busy', 'steering_available': true},
    );
    await _type(tester, 'cut in');
    await tester.tap(_sendButton);
    await tester.pumpAndSettle();
    expect(api.sentModes, ['steer']);
    expect(container.read(steerFallbackProvider(7)), 1);
    expect(find.text("Couldn't insert now — added to queue."), findsOneWidget);
  });

  testWidgets('one queued message shows its actions without a header', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    final queued = [_queued('server-1', 'waiting text')];
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': queued,
      },
    );
    expect(find.byKey(const ValueKey('session-queue-dock')), findsOneWidget);
    expect(find.byKey(const ValueKey('session-queue-header')), findsNothing);
    expect(find.text('waiting text'), findsOneWidget);
    for (final action in const ['edit', 'remove', 'steer']) {
      expect(
        tester.getSize(_queueAction(action, 'server-1')),
        const Size(36, 36),
      );
    }
    await tester.tap(_queueAction('steer', 'server-1'));
    await tester.pumpAndSettle();
    expect(api.steered, ['server-1']);

    // The turn ends: "insert now" stays exactly where it was, only disabled,
    // so a thumb that reaches for it cannot land on "remove" instead.
    final target = tester.getTopRight(_queueAction('steer', 'server-1'));
    events.add(
      _sessionUpdated({
        'status': 'idle',
        'steering_available': true,
        'queued_inputs': queued,
      }),
    );
    await tester.pumpAndSettle();
    expect(tester.getTopRight(_queueAction('steer', 'server-1')), target);
    expect(
      _enabledState(tester, _queueAction('steer', 'server-1')),
      Tristate.isFalse,
    );
    expect(
      _enabledState(tester, _queueAction('remove', 'server-1')),
      Tristate.isTrue,
    );
    await tester.tap(_queueAction('steer', 'server-1'), warnIfMissed: false);
    await tester.pumpAndSettle();
    expect(api.steered, ['server-1']);
  });

  testWidgets('several queued messages collapse behind a count header', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    final queued = [
      _queued('server-1', 'first'),
      _queued('server-2', 'second'),
    ];
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': queued,
      },
    );
    expect(find.text('2 queued'), findsOneWidget);
    expect(find.text('Insert all'), findsOneWidget);
    expect(find.text('first'), findsNothing);
    expect(_dockGlyph(DshGlyph.chevronUp), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-queue-header')));
    await tester.pumpAndSettle();
    expect(find.text('first'), findsOneWidget);
    expect(find.text('second'), findsOneWidget);
    expect(_dockGlyph(DshGlyph.chevronDown), findsOneWidget);
    // The header carries the queue glyph for the whole list.
    expect(_dockGlyph(DshGlyph.queueOutline), findsOneWidget);

    // Nothing can be inserted where steering is unavailable.
    events.add(
      _sessionUpdated({
        'status': 'busy',
        'steering_available': false,
        'queued_inputs': queued,
      }),
    );
    await tester.pumpAndSettle();
    expect(find.text('Insert all'), findsNothing);
    expect(find.text('2 queued'), findsOneWidget);
  });

  testWidgets('a session that cannot steer says so above its queue', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    final queued = [_queued('server-1', 'waiting text')];
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': false,
        'queued_inputs': queued,
      },
    );
    expect(find.text("This session doesn't support steering"), findsOneWidget);

    // "Insert now" keeps its place and stays dimmed, so a thumb that reaches
    // for it still cannot land on "remove".
    final target = tester.getTopRight(_queueAction('steer', 'server-1'));
    expect(
      _enabledState(tester, _queueAction('steer', 'server-1')),
      Tristate.isFalse,
    );
    await tester.tap(_queueAction('steer', 'server-1'), warnIfMissed: false);
    await tester.pumpAndSettle();
    expect(api.steered, isEmpty);

    // Several messages say it under their count as well.
    events.add(
      _sessionUpdated({
        'status': 'busy',
        'steering_available': false,
        'queued_inputs': [_queued('server-1', 'first'), _queued('server-2')],
      }),
    );
    await tester.pumpAndSettle();
    expect(find.text('2 queued'), findsOneWidget);
    expect(find.text("This session doesn't support steering"), findsOneWidget);

    // Steering becomes available: the notice leaves and the same target
    // turns on.
    events.add(
      _sessionUpdated({
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': queued,
      }),
    );
    await tester.pumpAndSettle();
    expect(find.text("This session doesn't support steering"), findsNothing);
    expect(tester.getTopRight(_queueAction('steer', 'server-1')), target);
    expect(
      _enabledState(tester, _queueAction('steer', 'server-1')),
      Tristate.isTrue,
    );
  });

  testWidgets('the steering notice reads in the device language', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      locale: const Locale('zh'),
      session: {
        'status': 'idle',
        'steering_available': false,
        'queued_inputs': [_queued('server-1', '等待中的消息')],
      },
    );
    expect(find.text('此会话不支持直接插入'), findsOneWidget);
  });

  testWidgets('undelivered drafts on the phone name no steering limit', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..onSend = () async => throw StateError('offline');
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      // A DSH session keeps a message the desktop has not acknowledged in the
      // dock; elsewhere it is shown in the transcript.
      session: {
        'status': 'busy',
        'runtime_backend_key': 'dsh:builtin-codex',
        'steering_available': false,
      },
    );
    // A draft that never left the phone offers repairs, not "insert now",
    // so there is no dimmed action to explain.
    await _type(tester, 'this one fails');
    await tester.tap(_sendButton);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('session-queue-dock')), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
    expect(find.text("This session doesn't support steering"), findsNothing);
  });

  testWidgets(
    'insert all skips what the Agent already took and stops at a real failure',
    (tester) async {
      final api = _FakeApiClient()
        ..onSteerQueue = (id, item) async {
          if (item == 'server-1') {
            throw ApiException(409, 'already_consumed', '');
          }
          if (item == 'server-3') throw ApiException(404, 'not_found', '');
        };
      final events = StreamController<Envelope>.broadcast();
      addTearDown(events.close);
      await _pumpSession(
        tester,
        api,
        events: events.stream,
        session: {
          'status': 'busy',
          'steering_available': true,
          'queued_inputs': [
            _queued('server-1'),
            _queued('server-2'),
            _queued('server-3'),
            _queued('server-4'),
          ],
        },
      );
      await tester.tap(find.text('Insert all'));
      await tester.pumpAndSettle();
      expect(api.steered, ['server-1', 'server-2', 'server-3']);
      expect(
        find.text('Update Kode desktop or relay to manage queued messages.'),
        findsOneWidget,
      );
      expect(
        find.text('This message is already being processed.'),
        findsNothing,
      );
    },
  );

  testWidgets('a refused insert keeps the message queued and says why', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..onSteerQueue = (id, item) async =>
          throw ApiException(409, 'steer_unsupported', '');
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: {
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': [_queued('server-1', 'waiting text')],
      },
    );
    await tester.tap(_queueAction('steer', 'server-1'));
    await tester.pumpAndSettle();
    expect(
      find.text("This session doesn't support steering — kept in queue."),
      findsOneWidget,
    );
    expect(find.text('waiting text'), findsOneWidget);
  });

  testWidgets('queue failures read in the device language', (tester) async {
    final api = _FakeApiClient()
      ..onSteerQueue = (id, item) async =>
          throw ApiException(404, 'not_found', '');
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      locale: const Locale('zh'),
      session: {
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': [_queued('server-1', '等待中的消息')],
      },
    );
    // A single row needs no count header.
    expect(find.text('1 条排队消息'), findsNothing);
    await tester.tap(_queueAction('steer', 'server-1'));
    await tester.pumpAndSettle();
    expect(find.text('当前桌面端或中继版本较旧，暂不支持操作待发送队列'), findsOneWidget);

    // A row the Agent already took answers for itself.
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    api.onSteerQueue = (id, item) async =>
        throw ApiException(409, 'already_consumed', '');
    await tester.tap(_queueAction('steer', 'server-1'));
    await tester.pumpAndSettle();
    expect(find.text('这条消息已开始处理'), findsOneWidget);
  });

  testWidgets('the composer stays one line without a busy-send switch', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    final heights = <double>[];
    for (final session in const [
      {'status': 'idle'},
      {'status': 'busy'},
      {'status': 'busy', 'steering_available': true, 'busy_send_mode': 'steer'},
    ]) {
      await _pumpSession(tester, api, events: events.stream, session: session);
      expect(
        find.byKey(const ValueKey('session-busy-send-menu')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('session-composer-single-line')),
        findsOneWidget,
      );
      heights.add(
        tester
            .getSize(find.byKey(const ValueKey('session-floating-composer')))
            .height,
      );
    }
    expect(heights, [heights.first, heights.first, heights.first]);

    // A queue that appears under a focused composer keeps the input mounted.
    await tester.tap(find.byKey(const ValueKey('session-composer-input')));
    await tester.pumpAndSettle();
    final input = find.byKey(const ValueKey('session-composer-input'));
    final focus = tester.widget<TextField>(input).focusNode;
    final controller = tester.widget<TextField>(input).controller;
    events.add(
      _sessionUpdated({
        'status': 'busy',
        'steering_available': true,
        'queued_inputs': [_queued('server-1', 'new arrival')],
      }),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('session-queue-dock')), findsOneWidget);
    final field = tester.widget<TextField>(input);
    expect(field.focusNode, same(focus));
    expect(field.controller, same(controller));
    expect(field.focusNode!.hasFocus, isTrue);
  });

  testWidgets('the dock and composer fit a narrow screen with large text', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    // A DSH session keeps messages the desktop has not acknowledged in the
    // dock; elsewhere they are shown in the transcript instead.
    final session = {
      'status': 'busy',
      'runtime_backend_key': 'dsh:builtin-codex',
      'steering_available': true,
      'queued_inputs': [
        _queued('server-1', 'a longer preview that has to give way'),
        _queued('server-2', 'second'),
      ],
    };
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      session: session,
      textScale: 1.6,
    );
    expect(tester.takeException(), isNull);
    await _type(
      tester,
      'A draft long enough to wrap onto several lines on a narrow screen.',
    );
    expect(tester.takeException(), isNull);
    // The count is the header's toggle; "insert all" sits on its own line.
    expect(
      tester.getBottomLeft(find.text('2 queued')).dy,
      lessThan(tester.getTopLeft(find.text('Insert all')).dy),
    );
    await tester.tap(find.text('2 queued'));
    await tester.pumpAndSettle();
    expect(find.text('second'), findsOneWidget);
    expect(api.steered, isEmpty);
    expect(tester.takeException(), isNull);

    // A message that failed on its way to the desktop offers its repairs in
    // the dock, which opens the list for it.
    events.add(_sessionUpdated({...session, 'status': 'idle'}));
    await tester.pumpAndSettle();
    api.onSend = () async => throw StateError('offline');
    await _type(tester, 'this one fails');
    await tester.tap(_sendButton);
    await tester.pumpAndSettle();
    expect(find.text('Retry'), findsOneWidget);
    expect(find.text('Restore'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('reduced motion removes the composer resize animation', (
    tester,
  ) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    await _pumpSession(
      tester,
      api,
      events: events.stream,
      disableAnimations: true,
    );
    final sizes = tester.widgetList<AnimatedSize>(
      find.descendant(
        of: find.byKey(const ValueKey('session-floating-composer')),
        matching: find.byType(AnimatedSize),
      ),
    );
    expect(sizes, isNotEmpty);
    for (final size in sizes) {
      // AnimatedSize cannot take a zero duration; this settles next frame.
      expect(size.duration, const Duration(microseconds: 1));
    }
  });

  testWidgets('permission menu rows follow the active theme', (tester) async {
    final api = _FakeApiClient();
    final events = StreamController<Envelope>.broadcast();
    addTearDown(events.close);
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _pumpSession(
        tester,
        api,
        events: events.stream,
        theme: theme,
        session: {'status': 'idle'},
      );
      await tester.tap(find.byKey(const ValueKey('session-composer-input')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('session-permission-menu')));
      await tester.pumpAndSettle();
      expect(find.byType(PopupMenuItem<String>), findsNWidgets(4));
      expect(
        tester.widget<Text>(find.text('Default')).style?.color,
        theme.colorScheme.onSurface,
      );
      await tester.tapAt(const Offset(8, 8));
      await tester.pumpAndSettle();
    }
  });
}
