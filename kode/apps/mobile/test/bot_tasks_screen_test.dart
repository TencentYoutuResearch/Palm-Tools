// P1.3:任务板状态渲染、审批 action 与 bot.board.updated 增量刷新。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/memory.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/bots/bot_tasks_screen.dart';
import 'package:kode_mobile/src/ui/pa/pa_cockpit_screen.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';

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
  final updates = <Map<String, dynamic>>[];
  final deletes = <String>[];
  Completer<void>? changeGate;

  @override
  Future<BotRoster> getBotRoster() async => const BotRoster(
    bots: [BotRosterEntry(id: 'fox', name: '小狐狸', tagline: '随行研发伙伴')],
  );

  @override
  Future<List<SessionDto>> listSessions() async => const <SessionDto>[];

  @override
  Future<List<MemoryItem>> listPendingMemories() async => const <MemoryItem>[];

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
    final gate = changeGate;
    if (gate != null) await gate.future;
    final change = <String, dynamic>{
      'action': approve ? 'approve' : 'reject',
      'id': id,
    };
    if (note != null && note.trim().isNotEmpty) {
      change['note'] = note.trim();
    }
    changes.add(change);
    final index = tasks.indexWhere((item) => item.id == id);
    if (index < 0) return null;
    final task = tasks[index];
    final status = approve ? BotTaskStatus.done : BotTaskStatus.cancelled;
    final updated = BotTask.fromJson({
      'id': task.id,
      'bot': task.bot,
      'kind': task.kind,
      'title': task.title,
      'detail': task.detail,
      'status': status,
      'reason': note?.trim().isNotEmpty == true
          ? note!.trim()
          : approve
          ? '已批准'
          : '用户没有同意',
      'payload': task.payload,
      'updated': task.updated,
    });
    revision++;
    tasks = [...tasks]..[index] = updated;
    return updated;
  }

  @override
  Future<BotTask?> updateBotTask(
    String id, {
    String? status,
    String? reason,
    String? note,
  }) async {
    final update = <String, dynamic>{'id': id};
    if (status != null) update['status'] = status;
    if (reason != null) update['reason'] = reason;
    if (note != null) update['note'] = note;
    updates.add(update);
    final index = tasks.indexWhere((item) => item.id == id);
    if (index < 0) return null;
    final task = tasks[index];
    final updated = BotTask.fromJson({
      'id': task.id,
      'bot': task.bot,
      'kind': task.kind,
      'title': task.title,
      'detail': task.detail,
      'status': status ?? task.status,
      'reason': reason ?? task.reason,
      'payload': task.payload,
    });
    revision++;
    tasks = [...tasks]..[index] = updated;
    return updated;
  }

  @override
  Future<void> deleteBotTask(String id) async {
    deletes.add(id);
    revision++;
    tasks = tasks.where((item) => item.id != id).toList(growable: false);
  }

  // The unified activity provider reads /api/v1/activity; without an override
  // the widget test's HttpClient answers 400 and the pending badge loses its
  // action count. Mirror the board's needs_user tasks so both the badge and
  // its empty-state case stay tied to the same fixture data.
  @override
  Future<Map<String, dynamic>> getActivity({bool completed = false}) async {
    final pending = tasks
        .where((task) => task.status == BotTaskStatus.needsUser)
        .length;
    return <String, dynamic>{
      'items': <Map<String, dynamic>>[],
      'summary': <String, dynamic>{'action_count': completed ? 0 : pending},
    };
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

Future<void> _scrollToTask(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(
    finder,
    180,
    scrollable: find
        .descendant(
          of: find.byKey(const ValueKey('bot-tasks-list')),
          matching: find.byType(Scrollable),
        )
        .first,
  );
}

void main() {
  testWidgets('single board defaults to Needs you and keeps status filters', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1200, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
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
      _task(
        id: 'plan-quick',
        title: 'Quick plan',
        status: 'needs_user',
        kind: 'plan',
      ),
      _task(
        id: 'plan-open',
        title: 'Open plan',
        status: 'needs_user',
        kind: 'plan',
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

    // 单一伙伴任务板默认选中 Needs you,只显示 needs_user 决策项。
    expect(find.text('Bot tasks'), findsOneWidget);
    expect(find.text('4 waiting for your decision'), findsOneWidget);
    final needsChip = tester.widget<ChoiceChip>(
      find.byKey(const ValueKey('bot-status-chip-needs_user')),
    );
    expect(needsChip.selected, isTrue);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('bot-status-chip-needs_user')),
        matching: find.text('Needs you 4'),
      ),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('bot-tasks-list')), findsOneWidget);
    expect(find.text('Fix flaky test'), findsNothing);
    await _scrollToTask(tester, find.text('Ship plan'));
    expect(find.text('Ship plan'), findsOneWidget);
    expect(find.text('Step one'), findsOneWidget);
    expect(find.text('Plan awaiting approval'), findsNothing);
    expect(find.text('Decision needed'), findsNothing);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('bot-task-approve-plan-1')),
        matching: find.text('Approve'),
      ),
      findsOneWidget,
    );
    expect(find.textContaining('Pending action:'), findsNothing);
    expect(find.text('Suggestion'), findsNothing);
    expect(
      find.byKey(const ValueKey('bot-task-reject-plan-1')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-approve-plan-1')),
      findsOneWidget,
    );

    // 点整卡进详情,补充建议后同意。
    await tester.tap(find.text('Ship plan'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    expect(find.text('Plan awaiting approval'), findsNothing);
    expect(find.text('Decision needed'), findsNothing);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('bot-task-detail-approve-plan-1')),
        matching: find.text('Approve'),
      ),
      findsOneWidget,
    );
    expect(find.text('Step one'), findsOneWidget);
    expect(find.text('Do the work'), findsOneWidget);
    expect(find.text('Pending action'), findsOneWidget);
    expect(find.textContaining('kode_node_session_control'), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey('bot-task-note-plan-1')),
      '先验证 M3，再通知 A3',
    );
    await tester.tap(
      find.byKey(const ValueKey('bot-task-detail-approve-plan-1')),
    );
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsNothing);
    expect(api.changes, [
      {'action': 'approve', 'id': 'plan-1', 'note': '先验证 M3，再通知 A3'},
    ]);

    // 点整卡进详情，可带修正拒绝。
    await _scrollToTask(tester, find.text('Draft reply'));
    await tester.tap(find.text('Draft reply'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    expect(
      find.text('Send this draft from the Kode desktop app.'),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-detail-approve-out-2')),
      findsNothing,
    );
    await tester.enterText(
      find.byKey(const ValueKey('bot-task-note-out-2')),
      '暂不发送，等日志确认',
    );
    await tester.tap(
      find.byKey(const ValueKey('bot-task-detail-reject-out-2')),
    );
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsNothing);
    expect(api.changes.last, {
      'action': 'reject',
      'id': 'out-2',
      'note': '暂不发送，等日志确认',
    });

    // 卡片外层「同意」保留一键快速批准,不携带修正内容。
    await _scrollToTask(tester, find.text('Quick plan'));
    await tester.tap(find.byKey(const ValueKey('bot-task-approve-plan-quick')));
    await tester.pumpAndSettle();
    expect(api.changes.last, {'action': 'approve', 'id': 'plan-quick'});

    // 已处理项离开待我处理,只剩未处理的 plan-open。
    expect(find.text('Ship plan'), findsNothing);
    expect(find.text('Draft reply'), findsNothing);
    expect(find.text('Quick plan'), findsNothing);
    expect(find.text('Open plan'), findsOneWidget);

    // 可切换到 All / Done / Needs you 查看全部任务和状态。
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();
    expect(find.text('Fix flaky test'), findsOneWidget);
    await _scrollToTask(tester, find.text('Ship plan'));
    expect(find.text('Ship plan'), findsOneWidget);
    expect(find.text('Draft reply'), findsOneWidget);
    expect(find.text('Open plan'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-done')));
    await tester.pumpAndSettle();
    expect(find.text('Ship plan'), findsOneWidget);
    expect(find.text('Quick plan'), findsOneWidget);
    expect(find.text('Fix flaky test'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();

    // 单一任务板里 needs_user 始终提供一致的拒绝/同意动作。
    await _scrollToTask(tester, find.text('Open plan'));
    expect(
      find.byKey(const ValueKey('bot-task-reject-plan-open')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-approve-plan-open')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-needs_user')));
    await tester.pumpAndSettle();
    expect(find.text('Open plan'), findsOneWidget);
    expect(find.text('Fix flaky test'), findsNothing);

    // 事件带更高 revision 才触发一次去抖 REST 对账。
    final before = api.boardCalls;
    events.add(_boardUpdated(api.revision + 1));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(api.boardCalls, before + 1);

    // 旧 revision 被去重,不会重复刷新。
    events.add(_boardUpdated(2));
    await tester.pump(const Duration(milliseconds: 200));
    expect(api.boardCalls, before + 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('generic tasks use inbox decisions and detail actions', (
    tester,
  ) async {
    final api = _BoardApi([
      _task(
        id: 'generic-needs',
        title: 'Handle external event',
        status: BotTaskStatus.needsUser,
      ),
      _task(
        id: 'generic-reject',
        title: 'Cancel this request',
        status: BotTaskStatus.needsUser,
      ),
      _task(
        id: 'generic-planned',
        title: 'Prepare follow-up',
        status: BotTaskStatus.planned,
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

    expect(find.text('Handle external event'), findsOneWidget);
    expect(find.text('Cancel this request'), findsOneWidget);
    expect(find.text('Prepare follow-up'), findsNothing);
    expect(find.text('Approve'), findsNWidgets(2));
    expect(find.text('Reject'), findsNWidgets(2));
    expect(find.text('Suggestion'), findsNothing);

    // 外层「拒绝」直接取消普通任务。
    await tester.tap(
      find.byKey(const ValueKey('bot-task-reject-generic-reject')),
    );
    await tester.pumpAndSettle();
    expect(api.updates.single, {
      'id': 'generic-reject',
      'status': 'cancelled',
      'reason': 'Rejected',
    });

    // 点击普通任务进入详情，填写建议后通过详情「同意」提交为 reason。
    await tester.tap(find.text('Handle external event'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    expect(find.text('Details for Handle external event'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('bot-task-note-generic-needs')),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('bot-task-note-generic-needs')),
      '先补账号',
    );
    await tester.tap(
      find.byKey(const ValueKey('bot-task-detail-accept-generic-needs')),
    );
    await tester.pumpAndSettle();
    expect(api.updates.last, {
      'id': 'generic-needs',
      'status': 'in_progress',
      'reason': '先补账号',
      'note': '先补账号',
    });

    expect(find.text('No tasks with this status'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();

    await _scrollToTask(tester, find.text('Prepare follow-up'));
    await tester.tap(find.text('Prepare follow-up'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('bot-task-detail-primary-generic-planned')),
    );
    await tester.pumpAndSettle();
    expect(api.updates.last, {
      'id': 'generic-planned',
      'status': 'in_progress',
    });

    // 更多操作收在详情右上角:改状态与删除。
    await _scrollToTask(tester, find.text('Handle external event'));
    await tester.tap(find.text('Handle external event'));
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('bot-task-more-actions-generic-needs')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('bot-task-delete-generic-needs')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-status-waiting-generic-needs')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey('bot-task-status-waiting-generic-needs')),
    );
    await tester.pumpAndSettle();
    expect(api.updates.last, {
      'id': 'generic-needs',
      'status': 'waiting',
      'reason': 'Waiting',
    });

    await tester.tap(find.text('Handle external event'));
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('bot-task-more-actions-generic-needs')),
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('bot-task-delete-generic-needs')),
    );
    await tester.pumpAndSettle();
    expect(find.text('Delete task?'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('bot-task-confirm-delete-generic-needs')),
    );
    await tester.pumpAndSettle();
    expect(api.deletes, ['generic-needs']);
    expect(find.text('Handle external event'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('detail shows empty state when task is removed externally', (
    tester,
  ) async {
    final api = _BoardApi([
      _task(
        id: 'plan-removed',
        title: 'Will be removed',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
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

    await tester.tap(find.text('Will be removed'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);

    api.tasks = const <BotTask>[];
    api.revision++;
    await container.read(botTasksProvider.notifier).refresh();
    await tester.pumpAndSettle();
    expect(find.text('Task not available'), findsOneWidget);
    expect(find.text('This task is no longer on the board.'), findsOneWidget);

    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('home bot tasks entry shows pending inbox count badge', (
    tester,
  ) async {
    final api = _BoardApi([
      _task(
        id: 'p1',
        title: '待办一',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
      ),
      _task(
        id: 'p2',
        title: '待办二',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
      ),
      _task(id: 'w1', title: '进行中', status: BotTaskStatus.inProgress),
    ]);
    final events = StreamController<Envelope>.broadcast();
    final container = ProviderContainer(
      overrides: [
        endpointProvider.overrideWith((ref) => _endpoint),
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
    addTearDown(() async {
      container.dispose();
      await events.close();
    });
    final router = GoRouter(
      routes: [
        GoRoute(path: '/', builder: (_, _) => const SessionsScreen()),
        GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
        GoRoute(path: '/bots/tasks', builder: (_, _) => const BotTasksScreen()),
      ],
    );

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey('sessions-bot-tasks-button')),
      findsNothing,
    );
    final paEntry = find.byKey(const ValueKey('pa-entry-card'));
    expect(paEntry, findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('pa-entry-pending-badge')),
        matching: find.text('2'),
      ),
      findsOneWidget,
    );

    await tester.tap(paEntry);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('pa-cockpit-segments')), findsOneWidget);
    expect(find.text('Tasks 2'), findsOneWidget);
    expect(find.text('Pending 2'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('home bot tasks badge hides when nothing needs decision', (
    tester,
  ) async {
    final api = _BoardApi([
      _task(id: 'w1', title: 'Working', status: BotTaskStatus.inProgress),
    ]);
    final events = StreamController<Envelope>.broadcast();
    final container = ProviderContainer(
      overrides: [
        endpointProvider.overrideWith((ref) => _endpoint),
        apiClientProvider.overrideWithValue(api),
        eventStreamProvider.overrideWith((ref) => events.stream),
      ],
    );
    addTearDown(() async {
      container.dispose();
      await events.close();
    });
    final router = GoRouter(
      routes: [
        GoRoute(path: '/', builder: (_, _) => const SessionsScreen()),
        GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
        GoRoute(path: '/bots/tasks', builder: (_, _) => const BotTasksScreen()),
      ],
    );

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey('sessions-bot-tasks-button')),
      findsNothing,
    );
    expect(find.byKey(const ValueKey('pa-entry-pending-badge')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('card tap uses GoRouter task detail route', (tester) async {
    final api = _BoardApi([
      _task(
        id: 'plan-route-1',
        title: 'Route plan',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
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
    String? openedTaskId;
    final router = GoRouter(
      initialLocation: '/bots/tasks',
      routes: [
        GoRoute(
          path: '/bots/tasks',
          builder: (_, _) => const BotTasksScreen(),
          routes: [
            GoRoute(
              path: ':taskId',
              builder: (_, state) {
                openedTaskId = state.pathParameters['taskId'];
                return BotTaskDetailScreen(taskId: openedTaskId ?? '');
              },
            ),
          ],
        ),
      ],
    );

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Route plan'));
    await tester.pumpAndSettle();
    expect(openedTaskId, 'plan-route-1');
    expect(find.text('Task details'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('only the tapped task shows a spinner while reviewing', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1200, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _BoardApi([
      _task(
        id: 'plan-a',
        title: 'Approve first plan',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
      ),
      _task(
        id: 'plan-b',
        title: 'Approve second plan',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
      ),
    ]);
    final gate = Completer<void>();
    api.changeGate = gate;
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

    await tester.tap(find.byKey(const ValueKey('bot-task-approve-plan-a')));
    await tester.pump();
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(
            find.byKey(const ValueKey('bot-task-approve-plan-a')),
          )
          .onPressed,
      isNull,
    );
    expect(
      tester
          .widget<FilledButton>(
            find.byKey(const ValueKey('bot-task-approve-plan-b')),
          )
          .onPressed,
      isNotNull,
    );

    gate.complete();
    api.changeGate = null;
    await tester.pumpAndSettle();
    expect(api.changes.single, {'action': 'approve', 'id': 'plan-a'});
  });

  testWidgets('copy follows the Chinese system language', (tester) async {
    tester.view.physicalSize = const Size(1200, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _BoardApi([
      _task(
        id: 'plan-zh',
        title: '中文计划',
        status: BotTaskStatus.needsUser,
        kind: BotTaskKind.plan,
      ),
      _task(id: 'generic-zh', title: '中文任务', status: BotTaskStatus.needsUser),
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
        child: MaterialApp(
          locale: const Locale('zh'),
          supportedLocales: const [Locale('en'), Locale('zh')],
          localizationsDelegates: const [
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          home: const BotTasksScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('伙伴任务'), findsOneWidget);
    expect(find.text('2 条待你处理'), findsOneWidget);
    expect(find.text('待你处理 2'), findsOneWidget);
    expect(find.text('全部'), findsOneWidget);
    expect(find.text('同意'), findsNWidgets(2));
    expect(find.text('拒绝'), findsNWidgets(2));
    await tester.tap(find.text('中文计划'));
    await tester.pumpAndSettle();
    expect(find.text('任务详情'), findsOneWidget);
  });

  testWidgets('background stays collapsed to ten lines until expanded', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(800, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final detail =
        'Long background detail that needs more than one screen. ' * 12;
    final api = _BoardApi([
      BotTask(
        id: 'long-bg',
        bot: 'fox',
        title: 'Long background task',
        detail: detail,
        reason: 'Needs a decision before continuing',
        status: BotTaskStatus.needsUser,
        payload: {
          'decision_summary': 'Review the plugin draft',
          'decision_support': 'Approve to continue',
        },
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
    await tester.tap(find.text('Long background task'));
    await tester.pumpAndSettle();

    expect(tester.widget<Text>(find.text(detail)).maxLines, 10);
    await tester.tap(find.byKey(const ValueKey('bot-task-background-toggle')));
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.text(detail)).maxLines, isNull);
  });
}
