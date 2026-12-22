import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_subagents_sheet.dart';
import 'package:kode_mobile/src/ui/theme.dart';

SessionDto _session(
  int id,
  String title, {
  Map<String, dynamic> extra = const {},
}) => SessionDto.fromJson({
  'id': id,
  'backend_key': 'claude',
  'title': title,
  'model': 'sonnet',
  'status': 'idle',
  ...extra,
});

Envelope _event(
  int session,
  int ts,
  String type,
  Map<String, dynamic> payload,
) => Envelope(
  protocolVersion: 'v1',
  schemaVersion: 1,
  sessionId: session,
  ts: ts,
  type: type,
  payload: payload,
);

class _FakeApiClient extends ApiClient {
  _FakeApiClient(this.sessions, this.histories)
    : super(
        Endpoint(
          serverUrl: 'http://127.0.0.1:47870',
          token: 'test-token',
          deviceId: 'test-device',
          deviceName: 'Test desktop',
        ),
      );

  final List<SessionDto> sessions;
  final Map<int, List<Envelope>> histories;

  @override
  Future<List<SessionDto>> listSessions() async => sessions;

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => histories[id] ?? const [];
}

void main() {
  test('effort-only updates change presentation', () {
    final session = _session(7, 'Main');
    expect(sameSessionPresentation(session, session.copyWith(reasoningEffort: 'high')), isFalse);
  });

  test('a turn floor keeps children with unknown activity', () {
    final parent = _session(7, 'Main', extra: {'recent_turn_floor': 2000});
    final child = _session(8, 'Unknown', extra: {'parent_session_id': 7});
    expect(subagentItemsFor(parent, 7, [parent, child]).single.childSessionId, 8);
  });

  test('session DTOs carry their parent, kind and in-process subagents', () {
    final child = _session(
      8,
      'Child',
      extra: {
        'parent_session_id': 7,
        'child_kind': 'subtask',
        'subagents': [
          {
            'id': 'tu_1',
            'title': 'Trace rewards',
            'status': 'working',
            'kind': 'Explore',
            'model': 'haiku',
            'started_at': 1000,
            'prompt': 'Why?',
          },
          {'id': '', 'title': 'invalid'},
          {'id': 'x', 'status': 'unknown-status'},
        ],
      },
    );
    expect(child.parentSessionId, 7);
    expect(child.childKind, 'subtask');
    expect(child.subagents.map((s) => s.id), ['tu_1', 'x']);
    expect(child.subagents.first.prompt, 'Why?');
    expect(child.subagents.last.status, 'working');
    expect(child.copyWith(title: 'Renamed').subagents, hasLength(2));
  });

  test('history fallback folds Task calls and background notifications', () {
    final records = subagentsFromEvents([
      (
        'tool_use',
        10,
        {
          'id': 'tu',
          'tool': 'Agent',
          'status': 'running',
          'subagent': {'title': 'Audit', 'kind': 'agent', 'prompt': 'Audit it'},
        },
      ),
      ('tool_use', 12, {'id': 'other', 'tool': 'Read', 'status': 'running'}),
      (
        'tool_use',
        20,
        {
          'id': 'tu',
          'output_preview': 'Async agent launched successfully.',
          'status': 'ok',
        },
      ),
    ]);
    expect(records.single.status, 'working');
    final done = subagentsFromEvents([
      (
        'tool_use',
        10,
        {
          'id': 'tu',
          'subagent': {'title': 'Audit'},
          'status': 'running',
        },
      ),
      (
        'tool_use',
        90,
        {
          'id': 'tu',
          'output_preview': 'All clear',
          'status': 'ok',
          'subagent': {'status': 'completed'},
        },
      ),
    ]).single;
    expect(done.status, 'completed');
    expect(done.output, 'All clear');
    expect(done.updatedAt, 90);
  });

  test('legacy Kode reports are recognised without the model instructions', () {
    final report = reportOf({
      'role': 'user',
      'text': '【关注 · 企业微信】你在独立会话里完成了这次关注任务，原始结论如下。请提炼核心结论（无需重复派发）：\n\n已更新台账。',
    })!;
    expect(report.kind, 'watch');
    expect(report.title, '关注 · 企业微信');
    expect(report.body, '已更新台账。');
    expect(reportOf({'role': 'user', 'text': '【重要】帮我看看'}), isNull);
    expect(
      reportOf({
        'role': 'assistant',
        'report': {'title': 'x'},
      }),
      isNull,
    );
  });

  test('items merge child sessions and subagents, running first', () {
    final parent = _session(
      7,
      'Main',
      extra: {
        'subagents': [
          {'id': 'a', 'title': 'Done agent', 'status': 'completed'},
          {
            'id': 'b',
            'title': 'Backed',
            'status': 'working',
            'child_session_id': 8,
          },
        ],
      },
    );
    final sessions = [
      parent,
      _session(8, 'Helper', extra: {'parent_session_id': 7, 'status': 'busy'}),
      _session(9, 'Grandchild', extra: {'parent_session_id': 8}),
    ];
    final items = subagentItemsFor(
      parent,
      7,
      sessions,
      fromHistory: [
        const SubagentDto(
          id: 'c',
          title: 'Live',
          status: 'working',
          updatedAt: 5,
        ),
      ],
    );
    expect(items.map((i) => i.key), ['session:8', 'agent:c', 'agent:a']);
    expect(items.first.kind, 'helper');
    expect(subagentItemsFor(sessions[1], 8, sessions).single.key, 'session:9');
    expect(formatSubagentElapsed(const Duration(seconds: 306)), '5m 6s');
  });

  testWidgets('pill expands a grouped list and opens sessions or details', (
    tester,
  ) async {
    final opened = <int>[];
    final now = DateTime.now().millisecondsSinceEpoch;
    final items = [
      SubagentItem(
        key: 'session:8',
        title: 'Trace audio',
        kind: 'subtask',
        status: 'working',
        childSessionId: 8,
      ),
      SubagentItem(
        key: 'agent:a',
        title: 'Audit',
        kind: 'Explore',
        status: 'completed',
        startedAt: now - 65000,
        updatedAt: now - 1000,
        subagent: SubagentDto(
          id: 'a',
          title: 'Audit',
          status: 'completed',
          kind: 'Explore',
          model: 'haiku',
          startedAt: now - 65000,
          updatedAt: now - 1000,
          prompt: 'Audit the **patch**',
          output: 'No findings',
        ),
      ),
    ];
    await tester.pumpWidget(
      MaterialApp(
        theme: KillLaTheme.light(),
        home: Scaffold(
          body: Align(
            alignment: Alignment.bottomCenter,
            child: SessionSubagentsBar(items: items, onOpenSession: opened.add),
          ),
        ),
      ),
    );
    expect(find.text('1/1 个子会话 · 1 个 Subagent'), findsOneWidget);
    expect(find.byKey(const ValueKey('session-subagents-panel')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('session-subagents-pill')));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('session-subagents-panel')),
      findsOneWidget,
    );
    expect(find.text('子会话'), findsOneWidget);
    expect(find.text('Subagent'), findsOneWidget);
    expect(find.text('子会话 · 任务 · 运行中'), findsOneWidget);
    expect(find.text('Subagent · Explore · 已完成'), findsOneWidget);
    expect(find.text('1m 4s'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('subagent-row-session:8')));
    await tester.pump();
    expect(opened, [8]);
    expect(find.byKey(const ValueKey('session-subagents-panel')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('session-subagents-pill')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('subagent-row-agent:a')));
    await tester.pumpAndSettle();
    expect(find.byType(SubagentDetailScreen), findsOneWidget);
    expect(find.text('Explore'), findsOneWidget);
    expect(find.text('haiku'), findsOneWidget);
    expect(find.text('No findings'), findsOneWidget);
    expect(find.textContaining('Audit the'), findsOneWidget);
  });

  testWidgets(
    'detail screen folds reports and walks into nested child sessions',
    (tester) async {
      final api = _FakeApiClient(
        [
          _session(7, 'Main'),
          _session(
            8,
            'Child task',
            extra: {'parent_session_id': 7, 'child_kind': 'subtask'},
          ),
          _session(
            9,
            'Grandchild',
            extra: {
              'parent_session_id': 8,
              'child_kind': 'helper',
              'status': 'busy',
            },
          ),
        ],
        {
          7: [
            _event(7, 1, 'message', {
              'id': 'r',
              'role': 'user',
              'text': '【关注 · 企业微信】…',
              'report': {
                'kind': 'watch',
                'title': '关注 · 企业微信',
                'body': '已更新台账。',
              },
            }),
            _event(7, 2, 'tool_use', {
              'id': 'tu',
              'tool': 'Task',
              'status': 'running',
              'subagent': {'title': 'Trace rewards', 'prompt': 'Why?'},
            }),
          ],
        },
      );
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          eventStreamProvider.overrideWith((ref) => events.stream),
        ],
      );
      addTearDown(container.dispose);
      final router = GoRouter(
        initialLocation: '/sessions/7',
        routes: [
          GoRoute(
            path: '/sessions/:id',
            builder: (_, state) => SessionDetailScreen(
              key: ValueKey<String>(state.pathParameters['id']!),
              sessionId: int.parse(state.pathParameters['id']!),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp.router(
            theme: KillLaTheme.light(),
            routerConfig: router,
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      // The watch report is a folded system card, not a user bubble.
      expect(find.text('关注 · 企业微信'), findsOneWidget);
      expect(find.text('已更新台账。'), findsOneWidget);
      expect(find.text('【关注 · 企业微信】…'), findsNothing);

      // One child session plus one in-process Task subagent from history, distinguished in one pill.
      expect(find.text('1 个子会话 · 1/1 个 Subagent'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('session-subagents-pill')));
      await tester.pump();
      expect(find.text('Trace rewards'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('subagent-row-session:8')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));

      // The child session has its own pill for its own child.
      expect(find.byKey(const ValueKey('8')), findsOneWidget);
      expect(find.text('1/1 个子会话'), findsOneWidget);
      await tester.tap(
        find.byKey(const ValueKey('session-subagents-pill')).last,
      );
      await tester.pump();
      expect(find.text('子会话 · 运行中'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('subagent-row-session:9')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byKey(const ValueKey('9')), findsOneWidget);
    },
  );

  test('completed child sessions must start or finish within the last two turns', () {
    final parent = _session(7, 'Main');
    final sessions = [
      parent,
      _session(8, 'Old', extra: {
        'parent_session_id': 7,
        'child_started_at': 900,
        'child_last_active_at': 1500,
        'updated_at': 9999,
        'child_recent_floor': 2000,
      }),
      _session(9, 'Prev', extra: {
        'parent_session_id': 7,
        'child_started_at': 1900,
        'child_last_active_at': 2500,
        'child_recent_floor': 2000,
      }),
      _session(10, 'Archived', extra: {
        'parent_session_id': 7,
        'child_started_at': 3300,
        'child_last_active_at': 3400,
        'child_recent_floor': 2000,
        'child_archived': true,
      }),
      _session(11, 'Running', extra: {
        'parent_session_id': 7,
        'status': 'busy',
        'child_started_at': 800,
        'child_recent_floor': 2000,
      }),
    ];
    final items = subagentItemsFor(parent, 7, sessions);
    expect(items.map((i) => i.key).toList(), ['session:11', 'session:9']);
    expect(items.first.archived, isFalse);
    expect(sessions[3].childArchived, isTrue);
    expect(sessions[2].childStartedAt, 1900);
    expect(sessions[2].childLastActiveAt, 2500);
    expect(sessions[2].childRecentFloor, 2000);
    expect(sessions[2].copyWith(title: 'Renamed').childStartedAt, 1900);
    final finished = items.lastWhere((i) => i.key == 'session:9');
    expect(subagentElapsed(finished, DateTime.fromMillisecondsSinceEpoch(2500)), '0s');
    const unknown = SubagentItem(key: 'session:12', title: 'No activity', kind: 'helper', status: 'completed');
    expect(subagentElapsed(unknown, DateTime.now()), '—');
    const startedOnly = SubagentItem(key: 'session:13', title: 'Started only', kind: 'helper', status: 'completed', startedAt: 1000);
    expect(subagentElapsed(startedOnly, DateTime.now()), '—', reason: 'a start without a last activity cannot be timed');
    // Without a turn boundary the dock stays conservative.
    final unscoped = subagentItemsFor(parent, 7, [
      parent,
      for (final row in sessions.skip(1))
        _session(row.id, row.title, extra: {
          'parent_session_id': 7,
          if (row.childStartedAt != null) 'child_started_at': row.childStartedAt,
          if (row.childArchived) 'child_archived': true,
        }),
    ]);
    expect(unscoped.map((i) => i.key).toList(), ['session:11', 'session:9', 'session:8']);
  });
}
