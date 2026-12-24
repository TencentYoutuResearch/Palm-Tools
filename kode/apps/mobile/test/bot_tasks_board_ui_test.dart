// 伙伴任务板 UI:头像 / 名字代替裸 bot id、名册回退、状态筛选、审批 busy。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/bots/bot_avatar.dart';
import 'package:kode_mobile/src/ui/bots/bot_tasks_screen.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/sessions/synced_image.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test',
  deviceId: 'desktop',
  deviceName: 'Desktop',
);

const _botId = 'bot_7424c117db55405f';

class _BoardApi extends ApiClient {
  _BoardApi({
    this.tasks = const <BotTask>[],
    this.roster = BotRoster.empty,
    this.rosterError = false,
    this.boardError = false,
  }) : super(_endpoint);

  List<BotTask> tasks;
  BotRoster roster;
  bool rosterError;
  bool boardError;
  int boardCalls = 0;
  int rosterCalls = 0;
  final changes = <Map<String, dynamic>>[];
  final errors = <String>[];
  Completer<BotTask?>? _gate;
  Completer<BotBoard>? _boardGate;

  Completer<BotTask?> get gate => _gate ??= Completer<BotTask?>();
  void finishReview([BotTask? task]) {
    _gate?.complete(task);
    _gate = null;
  }

  void finishBoard(BotBoard board) {
    _boardGate?.complete(board);
    _boardGate = null;
  }

  @override
  Future<BotRoster> getBotRoster() async {
    rosterCalls++;
    if (rosterError) throw ApiException(503, 'unavailable', 'roster offline');
    return roster;
  }

  @override
  Future<List<SessionDto>> listSessions() async => const <SessionDto>[];

  @override
  Future<BotBoard> getBotBoard() async {
    boardCalls++;
    if (_boardGate != null) return _boardGate!.future;
    if (boardError) {
      boardError = false; // Retry succeeds, like a recovered desktop.
      throw ApiException(502, 'bad_gateway', 'desktop offline');
    }
    return BotBoard(tasks: tasks, revision: 1, eventCursor: 90);
  }

  @override
  Future<BotTask?> changeBotTask(
    String id, {
    required bool approve,
    String? note,
  }) {
    changes.add({'action': approve ? 'approve' : 'reject', 'id': id});
    return gate.future;
  }
}

BotTask _task({
  required String id,
  required String title,
  required String status,
  String kind = BotTaskKind.task,
  String detail = 'Details for the task',
  String reason = '',
  Map<String, dynamic>? payload,
}) => BotTask(
  id: id,
  bot: _botId,
  kind: kind,
  title: title,
  detail: detail,
  status: status,
  reason: reason,
  payload: payload ?? const <String, dynamic>{},
);

final _roster = BotRoster(
  revision: 3,
  bots: [
    const BotRosterEntry(
      id: _botId,
      name: '小狐狸',
      avatar: 'gallery/fox',
      tagline: '随行研发伙伴',
      banner: 'preset:aurora',
      backendKey: 'claude',
    ),
  ],
);

List<BotTask> _sampleTasks() => [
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
    title: '',
    status: 'needs_user',
    kind: 'outbound',
    reason: 'Needs a human check',
  ),
];

Future<void> _pumpBoard(
  WidgetTester tester,
  _BoardApi api, {
  ThemeData? theme,
  List<Override> overrides = const <Override>[],
}) async {
  final events = StreamController<Envelope>.broadcast();
  final container = ProviderContainer(
    overrides: [
      apiClientProvider.overrideWithValue(api),
      eventStreamProvider.overrideWith((ref) => events.stream),
      ...overrides,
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
        theme: theme ?? KillLaTheme.dark(),
        home: const BotTasksScreen(),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('shows bot avatar, name and tagline instead of the raw id', (
    tester,
  ) async {
    final api = _BoardApi(tasks: _sampleTasks(), roster: _roster);
    await _pumpBoard(tester, api);

    expect(find.byKey(const ValueKey('bot-tasks-list')), findsOneWidget);
    expect(find.text('Bot tasks'), findsOneWidget);
    expect(find.text('2 waiting for your decision'), findsOneWidget);
    // 单一任务板默认 Needs you 筛选只显示 needs_user 项。
    expect(find.byType(BotAvatar), findsNWidgets(2));
    expect(find.text('小狐狸'), findsNWidgets(2));
    // 紧凑列表卡只显示名字,不重复 tagline。
    expect(find.text('随行研发伙伴'), findsNothing);
    expect(find.text(_botId), findsNothing);
    expect(find.textContaining(_botId), findsNothing);
    expect(find.text('plan-1'), findsNothing);
    expect(find.text('out-2'), findsNothing);
    expect(find.text('Untitled task'), findsOneWidget);
    expect(find.byIcon(Icons.pending_actions_rounded), findsNothing);
    expect(find.text('Needs you 2'), findsOneWidget);
    expect(find.text('Decision needed'), findsNothing);
    expect(find.text('Accept and continue?'), findsNothing);
    expect(find.text('Outbound message awaiting approval'), findsNothing);
    expect(find.text('Step one'), findsOneWidget);
    expect(find.text('Approve'), findsOneWidget);
    expect(find.textContaining('Pending action:'), findsNothing);
    expect(
      find.byKey(const ValueKey('bot-task-approve-plan-1')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-reject-plan-1')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('bot-task-approve-out-2')), findsNothing);
    expect(find.byKey(const ValueKey('bot-task-reject-out-2')), findsOneWidget);
    expect(
      find.text('Send this draft from the Kode desktop app.'),
      findsOneWidget,
    );
    expect(find.text('Suggestion'), findsNothing);

    // 点击卡片进入详情:完整信息与决策按钮在详情页。
    await tester.tap(find.text('Ship plan'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    expect(find.text('随行研发伙伴'), findsOneWidget);
    expect(find.text('Plan awaiting approval'), findsNothing);
    expect(find.text('Decision needed'), findsNothing);
    expect(find.text('Approve'), findsOneWidget);
    expect(find.text('Step one'), findsOneWidget);
    expect(find.textContaining('kode_node_session_control'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('bot-task-detail-approve-plan-1')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('bot-task-detail-reject-plan-1')),
      findsOneWidget,
    );
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsNothing);

    // 切到 All 保留全部任务和状态。
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();
    expect(find.byType(BotAvatar), findsNWidgets(3));
    expect(find.text('小狐狸'), findsNWidgets(3));
    expect(find.text('Fix flaky test'), findsOneWidget);
    expect(find.text('Needs you'), findsWidgets);
    expect(
      find.byKey(const ValueKey('bot-task-approve-plan-1')),
      findsOneWidget,
    );
    // Keys still carry ids for widget tests / semantics, text never does.
    expect(api.rosterCalls, 1);
    expect(tester.takeException(), isNull);
  });

  for (final failed in [false, true]) {
    testWidgets(
      'empty ${failed ? 'or failed ' : ''}roster falls back to Partner, never the id',
      (tester) async {
        final api = _BoardApi(
          tasks: [
            _task(id: 'work-1', title: 'Fix flaky test', status: 'planned'),
          ],
          roster: failed ? _roster : BotRoster.empty,
          rosterError: failed,
        );
        await _pumpBoard(tester, api);
        await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
        await tester.pumpAndSettle();

        expect(find.byType(BotAvatar), findsOneWidget);
        expect(find.text('Partner'), findsOneWidget);
        expect(find.text('P'), findsOneWidget); // initial-only placeholder
        expect(find.text(_botId), findsNothing);
        expect(find.text('gallery/fox'), findsNothing);
        expect(find.text('Fix flaky test'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('synced desktop avatar uses SyncedImage with a stable fallback', (
    tester,
  ) async {
    const ref = SessionImageRef(
      id: '0123456789abcdef0123456789abcdef',
      mime: 'image/png',
      size: 1234,
    );
    final api = _BoardApi(tasks: _sampleTasks(), roster: _roster);
    await _pumpBoard(
      tester,
      api,
      overrides: [
        botAvatarImagesProvider.overrideWithValue({_botId: ref}),
      ],
    );
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();

    expect(find.byType(SyncedImage), findsNWidgets(3));
    expect(find.text('小狐狸'), findsNWidgets(3));
    expect(find.text(_botId), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('status filters keep semantic colors and narrow the list', (
    tester,
  ) async {
    // All seven chips must be on-screen so taps exercise the chip, not scrolling.
    tester.view.physicalSize = const Size(1200, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _BoardApi(tasks: _sampleTasks(), roster: _roster);
    await _pumpBoard(tester, api);

    final all = tester.widget<ChoiceChip>(
      find.byKey(const ValueKey('bot-status-chip-all')),
    );
    final needs = tester.widget<ChoiceChip>(
      find.byKey(const ValueKey('bot-status-chip-needs_user')),
    );
    expect(all.selected, isFalse);
    expect(needs.selected, isTrue);
    expect(find.text('Fix flaky test'), findsNothing);
    expect(find.text('Ship plan'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('bot-status-chip-done')));
    await tester.pumpAndSettle();
    final done = tester.widget<ChoiceChip>(
      find.byKey(const ValueKey('bot-status-chip-done')),
    );
    final needsYou = tester.widget<ChoiceChip>(
      find.byKey(const ValueKey('bot-status-chip-needs_user')),
    );
    expect(done.selected, isTrue);
    expect(needsYou.selected, isFalse);
    expect(done.selectedColor, isNot(equals(done.backgroundColor)));
    expect(done.side?.color, isNot(equals(needsYou.side?.color)));
    expect(find.text('No tasks with this status'), findsOneWidget);
    expect(find.text('Fix flaky test'), findsNothing);
    expect(find.byIcon(Icons.filter_alt_off_outlined), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('bot-status-chip-in_progress')));
    await tester.pumpAndSettle();
    expect(find.text('Fix flaky test'), findsOneWidget);
    expect(find.text('Ship plan'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('bot-status-chip-needs_user')));
    await tester.pumpAndSettle();
    expect(find.text('Ship plan'), findsOneWidget);
    expect(find.text('Fix flaky test'), findsNothing);
    expect(
      find.byKey(const ValueKey('bot-task-approve-plan-1')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();
    expect(find.byType(BotAvatar), findsNWidgets(3));
    expect(tester.takeException(), isNull);
  });

  testWidgets('approval buttons disable only for the task being reviewed', (
    tester,
  ) async {
    // Tall surface keeps every approval button visible while busy (a spinner
    // animates, so this test uses pump() instead of pumpAndSettle()).
    tester.view.physicalSize = const Size(800, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _BoardApi(tasks: _sampleTasks(), roster: _roster);
    await _pumpBoard(tester, api);

    final approve = find.byKey(const ValueKey('bot-task-approve-plan-1'));
    final reject = find.byKey(const ValueKey('bot-task-reject-plan-1'));
    expect(tester.widget<FilledButton>(approve).onPressed, isNotNull);
    expect(tester.widget<OutlinedButton>(reject).onPressed, isNotNull);

    await tester.tap(approve);
    await tester.pump(); // spinner animates while the review is in flight
    expect(api.changes, [
      {'action': 'approve', 'id': 'plan-1'},
    ]);
    expect(tester.widget<FilledButton>(approve).onPressed, isNull);
    expect(tester.widget<OutlinedButton>(reject).onPressed, isNull);
    expect(
      tester
          .widget<OutlinedButton>(
            find.byKey(const ValueKey('bot-task-reject-out-2')),
          )
          .onPressed,
      isNotNull,
    );
    expect(find.byType(CircularProgressIndicator), findsOneWidget);

    // Extra taps on the same task while busy are ignored.
    await tester.tap(reject);
    await tester.pump();
    expect(api.changes.length, 1);

    api.finishReview();
    await tester.pumpAndSettle();
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(tester.widget<FilledButton>(approve).onPressed, isNotNull);

    await tester.tap(find.text('Untitled task'));
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('bot-task-detail-reject-out-2')),
    );
    await tester.pump();
    expect(api.changes.last, {'action': 'reject', 'id': 'out-2'});
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    api.finishReview();
    await tester.pumpAndSettle();
    expect(find.text('Task details'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('empty, loading and error share one placeholder style', (
    tester,
  ) async {
    // Empty board.
    final empty = _BoardApi(roster: _roster);
    await _pumpBoard(tester, empty);
    expect(find.text('No bot tasks yet'), findsOneWidget);
    expect(find.byIcon(Icons.inbox_outlined), findsOneWidget);
    expect(find.byWidgetPredicate((w) => w is GlassSurface), findsWidgets);
    expect(find.byKey(const ValueKey('bot-tasks-list')), findsNothing);

    // Error board + Retry.
    final broken = _BoardApi(
      tasks: [_task(id: 'work-1', title: 'Fix flaky test', status: 'planned')],
      roster: _roster,
      boardError: true,
    );
    await _pumpBoard(tester, broken);
    expect(find.text('Could not load tasks'), findsOneWidget);
    expect(find.byIcon(Icons.cloud_off_rounded), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, 'Retry'));
    await tester.pumpAndSettle();
    expect(find.text('No tasks with this status'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();
    expect(find.text('Fix flaky test'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('loading state resolves once the board arrives', (tester) async {
    final api = _BoardApi(
      tasks: [_task(id: 'work-1', title: 'Fix flaky test', status: 'planned')],
      roster: _roster,
    );
    // Hold the first board request so the loading placeholder is observable.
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
    api._boardGate = Completer<BotBoard>();
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: KillLaTheme.dark(),
          home: const BotTasksScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Loading bot tasks'), findsOneWidget);
    expect(find.byIcon(Icons.hourglass_top_rounded), findsOneWidget);
    api.finishBoard(BotBoard(tasks: api.tasks, revision: 1));
    await tester.pumpAndSettle();
    expect(find.text('No tasks with this status'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('bot-status-chip-all')));
    await tester.pumpAndSettle();
    expect(find.text('Fix flaky test'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'restores partner task priority and honors explicit decision payload',
    (tester) async {
      tester.view.physicalSize = const Size(800, 1600);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final pluginSummary = '问题：Plugin question\n回复：Plugin answer';
      final pluginSupport = '同意后发送至「企微测试群」';
      final api = _BoardApi(
        tasks: [
          _task(
            id: 'generic-plan',
            title: 'Generic plan',
            status: 'needs_user',
            kind: 'plan',
            detail: 'Generic detail',
            reason: 'Generic reason',
            payload: {
              'steps': [
                {'title': 'Generic step', 'detail': 'Do the work'},
              ],
            },
          ),
          _task(
            id: 'plugin-plan',
            title: '企微回复草稿',
            status: 'needs_user',
            kind: 'plan',
            detail: 'Plugin background',
            reason: pluginSummary,
            payload: {
              'decision_summary': pluginSummary,
              'decision_support': pluginSupport,
              'steps': [
                {'title': pluginSupport, 'detail': 'Internal action'},
              ],
            },
          ),
        ],
        roster: _roster,
      );
      await _pumpBoard(tester, api);

      expect(find.text('Generic step'), findsOneWidget);
      expect(find.text('Generic reason'), findsNothing);
      expect(find.text(pluginSummary), findsOneWidget);
      expect(tester.widget<Text>(find.text(pluginSummary)).maxLines, 6);
      expect(find.text(pluginSupport), findsOneWidget);

      await tester.tap(find.text('Generic plan'));
      await tester.pumpAndSettle();
      expect(find.text('Generic detail'), findsOneWidget);
      expect(find.text('Generic reason'), findsOneWidget);
      expect(find.text('Background'), findsNothing);
      expect(find.text('Generic step'), findsOneWidget);
      await tester.pageBack();
      await tester.pumpAndSettle();

      await tester.tap(find.text('企微回复草稿'));
      await tester.pumpAndSettle();
      expect(find.text(pluginSummary), findsOneWidget);
      expect(find.text(pluginSupport), findsOneWidget);
      expect(find.text('Background'), findsOneWidget);
      expect(find.text('Plugin background'), findsOneWidget);
      expect(find.text('Internal action'), findsNothing);
      expect(
        find.byKey(const ValueKey('bot-task-detail-approve-plugin-plan')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'WeCom auto-reply drafts stay desktop-send-only on mobile',
    (tester) async {
      tester.view.physicalSize = const Size(800, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final summary = '问题：Plugin question\n回复：Plugin answer';
      final support = '同意后发送至「企微测试群」';
      const desktopSupport = '桌面端确认后发送至「企微测试群」';
      final api = _BoardApi(
        tasks: [
          _task(
            id: 'wecom-plan',
            title: '企微回复草稿',
            status: 'needs_user',
            kind: 'plan',
            detail: 'Plugin background',
            reason: summary,
            payload: {
              'decision_summary': summary,
              'decision_support': support,
              'steps': [
                {'title': support, 'detail': 'Internal action'},
              ],
              'wecom_chat': {
                'draftId': 'draft-1',
                'chatName': '企微测试群',
                'content': 'Plugin answer',
              },
            },
          ),
        ],
        roster: _roster,
      );
      await _pumpBoard(tester, api);

      expect(find.text('企微回复草稿'), findsOneWidget);
      expect(find.text(desktopSupport), findsOneWidget);
      expect(find.text(support), findsNothing);
      expect(
        find.text('Send this draft from the Kode desktop app.'),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('bot-task-approve-wecom-plan')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('bot-task-reject-wecom-plan')),
        findsOneWidget,
      );

      await tester.tap(find.text('企微回复草稿'));
      await tester.pumpAndSettle();
      expect(find.text('Task details'), findsOneWidget);
      expect(find.text(desktopSupport), findsOneWidget);
      expect(
        find.text('Send this draft from the Kode desktop app.'),
        findsOneWidget,
      );
      expect(find.text('Background'), findsOneWidget);
      expect(find.text('Plugin background'), findsOneWidget);
      expect(find.text('待发送消息'), findsNothing);
      expect(
        find.byKey(const ValueKey('bot-task-detail-approve-wecom-plan')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('bot-task-detail-reject-wecom-plan')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    },
  );

  for (final dark in [true, false]) {
    testWidgets(
      'long text stays readable on a narrow ${dark ? 'dark' : 'light'} board',
      (tester) async {
        tester.view.physicalSize = const Size(320, 640);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        final api = _BoardApi(
          tasks: [
            _task(
              id: 'long-1',
              title: 'A very long task title that should wrap and ellipsize instead of pushing the status badge out of the card',
              status: 'needs_user',
              kind: 'plan',
              detail: 'Long detail text ' * 12,
              reason: 'Long reason ' * 10,
              payload: {
                'steps': [
                  {'title': 'Long step ' * 8, 'detail': 'Detail ' * 20},
                ],
                'pending_action': {'op': 'a_very_long_operation_name'},
              },
            ),
          ],
          roster: _roster,
        );
        await _pumpBoard(
          tester,
          api,
          theme: dark ? KillLaTheme.dark() : KillLaTheme.light(),
        );
        expect(find.byType(BotAvatar), findsOneWidget);
        expect(find.text('小狐狸'), findsOneWidget);
        expect(find.text(_botId), findsNothing);
        expect(
          find.byKey(const ValueKey('bot-task-approve-long-1')),
          findsOneWidget,
        );
        await tester.tap(find.textContaining('A very long task title'));
        await tester.pumpAndSettle();
        expect(find.text('Task details'), findsOneWidget);
        expect(
          find.byKey(const ValueKey('bot-task-detail-approve-long-1')),
          findsOneWidget,
        );
        expect(find.textContaining('Long reason'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
