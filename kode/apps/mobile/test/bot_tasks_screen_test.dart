// P1.3:任务板状态渲染、审批 action 与 bot.board.updated 增量刷新。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/bots/bot_tasks_screen.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test',
  deviceId: 'desktop',
  deviceName: 'Desktop',
);

class _BoardApi extends ApiClient {
  _BoardApi(this.tasks) : super(_endpoint);

  List<BotTask> tasks;
  int revision = 1;
  int boardCalls = 0;
  final changes = <Map<String, dynamic>>[];

  @override
  Future<BotRoster> getBotRoster() async => const BotRoster(
    bots: [
      BotRosterEntry(id: 'fox', name: '小狐狸', tagline: '随行研发伙伴'),
    ],
  );

  @override
  Future<List<SessionDto>> listSessions() async => const <SessionDto>[];

  @override
  Future<BotBoard> getBotBoard() async {
    boardCalls++;
    return BotBoard(tasks: tasks, revision: revision, eventCursor: 90);
  }

  @override
  Future<BotTask?> changeBotTask(
    String id, {
    required bool approve,
    String? note,
  }) async {
    changes.add({'action': approve ? 'approve' : 'reject', 'id': id});
    final task = tasks.where((item) => item.id == id).firstOrNull;
    revision++;
    tasks = [
      for (final item in tasks)
        if (item.id != id) item,
    ];
    return task == null
        ? null
        : BotTask.fromJson({
            ...{
              'id': task.id,
              'kind': task.kind,
              'title': task.title,
              'status': approve ? 'done' : 'cancelled',
            },
          });
  }
}

BotTask _task({
  required String id,
  required String title,
  required String status,
  String kind = BotTaskKind.task,
  Map<String, dynamic>? payload,
}) => BotTask(
  id: id,
  bot: 'fox',
  kind: kind,
  title: title,
  detail: 'Details for $title',
  status: status,
  payload: payload ?? const {},
);

Envelope _boardUpdated(int revision) => Envelope(
  protocolVersion: 'kode.json/v1',
  schemaVersion: 1,
  sessionId: 0,
  ts: 1,
  type: botBoardUpdatedEvent,
  seq: 91,
  payload: {'revision': revision, 'event_cursor': 91},
);

void main() {
  testWidgets('renders statuses, approval details and triggers actions', (
    tester,
  ) async {
    final api = _BoardApi([
      _task(id: 'work-1', title: 'Fix flaky test', status: 'in_progress'),
      _task(
        id: 'plan-1',
        title: 'Ship plan',
        status: 'needs_user',
        kind: 'plan',
        payload: {
          'steps': [
            {'title': 'Step one', 'detail': 'Do the work'},
          ],
          'pending_action': {'op': 'kode_node_session_control'},
        },
      ),
      _task(
        id: 'out-2',
        title: 'Draft reply',
        status: 'needs_user',
        kind: 'outbound',
      ),
    ]);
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
        child: const MaterialApp(home: BotTasksScreen()),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('bot-tasks-list')), findsOneWidget);
    expect(find.text('Planned'), findsWidgets); // status vocabulary chip
    expect(find.text('In progress'), findsWidgets);
    expect(find.text('Needs you'), findsWidgets);
    expect(find.text('Fix flaky test'), findsOneWidget);
    expect(find.text('Ship plan'), findsOneWidget);
    expect(find.text('Draft reply'), findsOneWidget);
    expect(find.text('Plan awaiting approval'), findsOneWidget);
    expect(find.text('Outbound message awaiting approval'), findsOneWidget);
    expect(find.text('• Step one'), findsOneWidget);
    expect(find.textContaining('Pending action:'), findsOneWidget);
    expect(find.textContaining('kode_node_session_control'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('bot-task-approve-plan-1')));
    await tester.pumpAndSettle();
    expect(api.changes, [
      {'action': 'approve', 'id': 'plan-1'},
    ]);

    await tester.tap(find.byKey(const ValueKey('bot-task-reject-out-2')));
    await tester.pumpAndSettle();
    expect(api.changes.last, {'action': 'reject', 'id': 'out-2'});

    // 事件带更高 revision 才触发一次去抖 REST 对账。
    final before = api.boardCalls;
    events.add(_boardUpdated(4));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(api.boardCalls, before + 1);

    // 旧 revision 被去重,不会重复刷新。
    events.add(_boardUpdated(2));
    await tester.pump(const Duration(milliseconds: 200));
    expect(api.boardCalls, before + 1);
    expect(tester.takeException(), isNull);
  });
}
