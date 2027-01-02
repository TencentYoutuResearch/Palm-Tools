import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/bots/bot_tasks_screen.dart';
import 'package:kode_mobile/src/ui/pa/pa_dispatches_sheet.dart';
import 'package:kode_mobile/src/ui/pa/pa_system_input.dart';
import 'package:kode_mobile/src/ui/pa/unified_activity_feed.dart';

Widget _wrap(Widget child, {List<Override> overrides = const []}) =>
    ProviderScope(
      overrides: overrides,
      child: MaterialApp(
        locale: const Locale('zh'),
        supportedLocales: const [Locale('zh'), Locale('en')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        home: Scaffold(body: child),
      ),
    );

void main() {
  test('P0-1/P0-3: PaPartnerTask and BotTask parse live substatus and titles', () {
    final partnerTask = PaPartnerTask.fromJson({
      'task_id': 'task-1',
      'bot_id': 'bot-1',
      'bot_name': '代码伙伴',
      'label': 'PA · kode builder',
      'session_title': '排查 sysmaid 扫描耗时',
      'session_id': 42,
      'session_uuid': 'uuid-42',
      'status': 'in_progress',
      'idle': false,
      'running_tool': {'name': 'cargo test', 'elapsed_secs': 310},
    });
    expect(partnerTask.displayTitle, '排查 sysmaid 扫描耗时');
    expect(partnerTask.sessionNumericId, 42);
    expect(partnerTask.liveSubstatus(zh: true), '命令已运行 5m');

    final blockedTask = BotTask.fromJson({
      'id': 'task-ws-1',
      'bot': 'bot-1',
      'kind': 'workspace_access',
      'title': '工作区授权',
      'status': 'needs_user',
      'requested_cwd': '/Users/gnoxia/Projects/sysmaid',
      'session_id': 42,
    });
    expect(blockedTask.isWorkspaceAccess, isTrue);
    expect(blockedTask.canApproveOnMobile, isTrue);
    expect(blockedTask.liveSubstatus(zh: true), '等待确认 · sysmaid');
  });

  testWidgets('P0-3: PaDispatchesSheet renders readable title, elapsed time, and opens session', (tester) async {
    int? openedSession;
    final items = paDispatchItemsFor(
      devices: [
        PaDeviceSummary(
          deviceId: 'dev-1',
          deviceName: 'Mac Studio',
          online: true,
          partnerTasks: [
            PaPartnerTask.fromJson({
              'task_id': 't-1',
              'bot_id': 'bot-1',
              'bot_name': '代码伙伴',
              'label': 'PA · kode builder',
              'session_title': '构建移动端发版包',
              'session_id': 88,
              'status': 'in_progress',
              'idle': false,
              'running_tool': {'name': 'flutter build', 'elapsed_secs': 245},
            }),
          ],
        ),
      ],
      zh: true,
    );
    await tester.pumpWidget(
      _wrap(
        PaDispatchesSheet(
          items: items,
          onChoose: (item) => openedSession = item.targetSessionId,
          onOpenSession: (id) => openedSession = id,
        ),
      ),
    );
    expect(find.text('构建移动端发版包'), findsOneWidget);
    expect(find.text('命令已运行 4m'), findsOneWidget);
    await tester.tap(find.text('构建移动端发版包'));
    await tester.pumpAndSettle();
    expect(openedSession, 88);
  });

  testWidgets('P0-2: UnifiedActivityFeed renders humanized workspace access card with approve/reject', (tester) async {
    await tester.pumpWidget(
      _wrap(
        UnifiedActivityFeed(
          discuss: (_) {},
          openSession: (_) {},
        ),
        overrides: [
          botRosterProvider.overrideWith(
            (ref) async => const BotRoster(
              bots: [BotRosterEntry(id: 'bot-builder', name: '代码伙伴')],
            ),
          ),
          activityPageProvider.overrideWith(
            (ref, done) async => {
              'summary': {'action_count': 1},
              'items': done
                  ? <Map<String, dynamic>>[]
                  : <Map<String, dynamic>>[
                      {
                        'entity_key': 'workspace:ws-1',
                        'id': 'ws-1',
                        'kind': 'workspace',
                        'title': 'workspace_access',
                        'excerpt': '需要访问 sysmaid 目录排查构建失败',
                        'actions': ['approve', 'reject'],
                        'updated_at': 1700000000000,
                        'data': {
                          'bot': 'bot-builder',
                          'requested_cwd': '/Users/gnoxia/Projects/sysmaid',
                          'local': true,
                        },
                      },
                    ],
            },
          ),
        ],
      ),
    );
    await tester.pumpAndSettle();
    expect(
      find.text('授权伙伴「代码伙伴」访问目录 /Users/gnoxia/Projects/sysmaid'),
      findsOneWidget,
    );
    expect(find.text('批准'), findsOneWidget);
    expect(find.text('拒绝'), findsOneWidget);
  });

  testWidgets('P2-8: PaSystemEventCard collapses PA decision review and strips req_xxx', (tester) async {
    const raw =
        'Kode session message msg-9 from local/kode:notice:pa-decision:\n'
        '[Kode message title: "PA decision review"]\n'
        'req_01xyz998877 task-abcdef1234567890abcdef12 Read pa_partner_context and call pa_decision_act 审核 sysmaid 目录访问';
    final parsed = parsePaSystemInput(raw);
    expect(parsed.kind, 'wake_decision');
    expect(parsed.text.contains('req_01xyz'), isFalse);
    expect(parsed.text.contains('task-abcdef'), isFalse);
    expect(parsed.text.contains('pa_partner_context'), isFalse);
    expect(parsed.text.contains('审核 sysmaid 目录访问'), isTrue);

    expect(
      isPaBackgroundDiagnosticReply(
        '没有找到 pa_decision_act 工具，req_01xyz998877 无法执行。',
        prevWasReview: true,
      ),
      isTrue,
    );
    expect(
      summarizePaBackgroundDiagnostic(
        '当前会话没有找到 `pa_partner_context` 和 `pa_decision_act` 工具，req_01xyz998877 已记录无需额外操作。',
      ),
      '已同步至待办收件箱等待处理',
    );
    expect(
      summarizePaBackgroundDiagnostic('当前会话积压 3 个待审请求，无法调用 pa_decision_act'),
      '已同步至待办收件箱（待处理 3 项）',
    );

    final sanitized = cleanPaSummary(
      '当前会话没有找到 `pa_partner_context` 和 `pa_decision_act` 工具，req_01xyz998877 已记录无需额外操作。',
    );
    expect(RegExp(r'\s{2,}').hasMatch(sanitized), isFalse);
    expect(
      RegExp(r'(?:没有找到|未找到)\s*(?:和|与|、)?\s*工具').hasMatch(sanitized),
      isFalse,
    );
    expect(
      RegExp(r'(?:^|[\s，。])(?:和|与|、)(?:[\s，。]|$)').hasMatch(sanitized),
      isFalse,
    );
    expect(sanitized.contains('req_01xyz'), isFalse);
    expect(sanitized.contains('pa_partner_context'), isFalse);
    expect(sanitized.contains('当前会话暂不支持自动处理'), isTrue);

    await tester.pumpWidget(_wrap(PaSystemEventCard(parsed)));
    expect(find.text('后台审阅动态'), findsOneWidget);
    expect(find.textContaining('审核 sysmaid 目录访问'), findsOneWidget);
    expect(find.textContaining('req_01xyz'), findsNothing);

    // Tap to expand full raw text for troubleshooting
    await tester.tap(find.text('后台审阅动态'));
    await tester.pumpAndSettle();
    expect(find.textContaining('req_01xyz998877'), findsOneWidget);
  });

  testWidgets('P0-1/P0-3: BotTaskCard shows live substatus and execution log link', (tester) async {
    final task = BotTask.fromJson({
      'id': 'task-run-1',
      'bot': 'bot-builder',
      'kind': 'task',
      'title': 'PA · kode builder',
      'session_title': '运行集成测试套件',
      'status': 'in_progress',
      'session_id': 77,
      'running_tool': {'name': 'npm test', 'elapsed_secs': 420},
    });
    await tester.pumpWidget(
      _wrap(
        BotTaskCard(
          task: task,
          busy: false,
          onReview: (_, _) {},
          onProposal: (_) {},
          onStatus: (_, _) {},
          onOpen: () {},
        ),
      ),
    );
    expect(find.text('运行集成测试套件'), findsOneWidget);
    expect(find.text('命令已运行 7m'), findsOneWidget);
    expect(find.text('查看执行记录'), findsOneWidget);
  });
}
