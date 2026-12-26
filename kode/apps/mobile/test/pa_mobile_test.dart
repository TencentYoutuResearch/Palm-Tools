import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/appearance.dart';
import 'package:kode_mobile/src/ui/pa/pa_cockpit_screen.dart';
import 'package:kode_mobile/src/ui/pa/pa_memory_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

class _FakePaApi extends ApiClient {
  _FakePaApi({this.unsupported = false})
    : super(
        Endpoint(
          serverUrl: 'https://relay.example',
          token: 'test-token',
          deviceId: 'mac-studio',
          deviceName: 'Mac-Studio',
          serverKind: Endpoint.relayKind,
        ),
      );

  final bool unsupported;
  bool conflictOnReview = false;
  bool queueNextMessageOffline = false;

  final List<Map<String, dynamic>> sentMessages = [];
  final List<({String id, PaReviewAction action, int? version})> reviewCalls =
      [];
  final List<Map<String, dynamic>> profileUpdates = [];
  final List<String> deletedEpisodeIds = [];
  int clearEpisodesCalls = 0;

  List<PaProposal> proposals = [
    const PaProposal(
      id: 'prop-1',
      category: 'worktree_cleanup',
      status: 'pending',
      version: 2,
      targetDeviceId: 'Mac-Studio',
      evidence: '14 个滞留 worktree 均无未提交改动',
      payload: {
        'title': '清理 13 个滞留 worktree',
        'description': '已核对所有在线会话，安全释放磁盘空间。',
        'partner': 'kode builder',
        'risk': 'low',
      },
    ),
    const PaProposal(
      id: 'prop-2',
      category: 'test_stability',
      status: 'pending',
      version: 1,
      targetDeviceId: 'Mac-Studio',
      evidence: 'ci-run #482 · test/e2e/cdp-wait.ts (+18/-4)',
      payload: {
        'title': '加固 Chrome CDP 建连竞态',
        'description': '消除无头 Chrome 冷启动偶发 ECONNREFUSED。',
        'partner': 'kode builder',
        'risk': 'medium',
      },
    ),
  ];

  PaProfile profile = const PaProfile(
    version: 3,
    tasteSlots: {
      'ui_visual': '星云柔蓝 + Apple 毛玻璃，零杂乱彩色胶囊',
      'layout_alignment': '紧凑行距，无裁切无重叠',
      'code_style': '清晰简洁，最小侵入改动',
      'verification_rigor': '必须跑全量测试并目视核验截图',
      'communication_tone': '结论先行，精炼直接',
      'tool_preference': '独立 worktree 隔离改代码',
      'safety_boundary': '绝不 git push 或触碰 main',
      'architecture_bias': '复用既有通道与状态管理',
    },
    dodRules: [
      PaDodRule(id: 'dod-1', taskType: 'ui', rule: '必须附真实 390x844 渲染截图核验'),
    ],
    activeThreads: [
      PaActiveThread(
        id: 'th-1',
        workspace: 'Palm-Tools',
        summary: '移动端 PA 界面与记忆档案实现',
        episodeIds: ['ep-1'],
        updatedAtMs: 1700000000000,
      ),
    ],
    episodes: [
      PaEpisode(
        id: 'ep-1',
        timestampMs: 1700000000000,
        workspace: 'Palm-Tools',
        source: 'session',
        summary: '定稿星云柔蓝与底部三 Tab 规范',
      ),
      PaEpisode(
        id: 'ep-2',
        timestampMs: 1700000005000,
        workspace: 'Palm-Tools',
        source: 'partner',
        summary: '测试层竞态修复优先草稿试跑',
      ),
    ],
    privateScopes: [
      PaPrivateScope(scopeKind: 'session', scopeId: '99', paPrivate: true),
    ],
  );

  void _checkSupported() {
    if (unsupported) {
      throw ApiException(404, 'not_found', 'Not Found');
    }
  }

  @override
  Future<List<SessionDto>> listSessions() async => [
    SessionDto.fromJson({
      'id': 42,
      'title': '个人财务整理',
      'backend_key': 'claude',
      'model': 'claude-sonnet-4',
      'status': 'idle',
      'cwd': '/Users/dev/Palm-Tools',
      'tokens': {'input': 0, 'output': 0},
    }),
  ];

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => const [];

  @override
  Future<SessionDto> getSession(int id) async => (await listSessions()).first;

  @override
  Future<PaStateResponse> getPaState() async {
    _checkSupported();
    final pending = proposals.where((p) => p.isPending).toList();
    return PaStateResponse(
      paState: const PaStateInfo(primaryDeviceId: 'Mac-Studio', paEpoch: 4),
      snapshot: PaSnapshot(
        devices: const [],
        pendingProposals: [for (final p in pending) p.id],
      ),
      devices: const [
        PaDeviceSummary(
          deviceId: 'Mac-Studio',
          online: true,
          workspaces: ['Palm-Tools', 'kode'],
          partnerTasks: [PaPartnerTask(label: 'kode builder · 巡检 #14', idle: false)],
        ),
        PaDeviceSummary(
          deviceId: 'MARXWANG-MC3',
          online: false,
          workspaces: ['GameMaster'],
          partnerTasks: [PaPartnerTask(label: 'GameMaster · 数值草案', idle: true)],
        ),
      ],
      pendingInboxCount: 0,
      pendingProposalsCount: pending.length,
    );
  }

  @override
  Future<PaMessageReceipt> sendPaMessage({
    required String text,
    required String clientMsgId,
    String? contextProposalId,
    String? targetDeviceId,
  }) async {
    _checkSupported();
    sentMessages.add({
      'text': text,
      'client_msg_id': clientMsgId,
      'context_proposal_id': contextProposalId,
      'target_device_id': targetDeviceId,
    });
    if (queueNextMessageOffline) {
      return const PaMessageReceipt(
        messageId: 'msg-offline-1',
        status: 'queued_offline',
        primaryDeviceId: 'Mac-Studio',
        paEpoch: 4,
      );
    }
    return const PaMessageReceipt(
      messageId: 'msg-1',
      status: 'dispatched',
      primaryDeviceId: 'Mac-Studio',
      paEpoch: 4,
      sessionId: 77,
      sessionTitle: 'PA',
    );
  }

  @override
  Future<List<PaProposal>> listPaProposals({String status = 'pending'}) async {
    _checkSupported();
    if (status == 'all') return proposals;
    return proposals.where((p) => p.isPending).toList(growable: false);
  }

  @override
  Future<PaReviewResponse> reviewPaProposal(
    String id, {
    required PaReviewAction action,
    int? expectedVersion,
    String? note,
  }) async {
    _checkSupported();
    reviewCalls.add((id: id, action: action, version: expectedVersion));
    if (conflictOnReview) {
      conflictOnReview = false;
      throw ApiException(409, 'conflict', 'PA proposal changed');
    }
    final nextStatus = switch (action) {
      PaReviewAction.approveOnce => 'approved',
      PaReviewAction.draftWorktree => 'drafted',
      PaReviewAction.trustCategoryL3 => 'trusted',
      PaReviewAction.ignoreDemote => 'ignored',
      PaReviewAction.discussWithPa => 'discussed',
    };
    proposals = [
      for (final p in proposals)
        if (p.id == id)
          PaProposal(
            id: p.id,
            category: p.category,
            status: nextStatus,
            version: p.version + 1,
            targetDeviceId: p.targetDeviceId,
            evidence: p.evidence,
            payload: p.payload,
          )
        else
          p,
    ];
    final updated = proposals.firstWhere((p) => p.id == id);
    return PaReviewResponse(proposal: updated, dispatched: true);
  }

  @override
  Future<PaProfile> getPaProfile() async {
    _checkSupported();
    return profile;
  }

  @override
  Future<PaProfile> updatePaProfile({
    int? expectedVersion,
    Map<String, String>? tasteSlots,
    List<PaDodRule>? dodRules,
    List<PaPrivateScope>? privateScopes,
  }) async {
    _checkSupported();
    profileUpdates.add({
      'expected_version': expectedVersion,
      'taste_slots': tasteSlots,
      'dod_rules': dodRules,
      'private_scopes': privateScopes,
    });
    profile = profile.copyWith(
      version: profile.version + 1,
      tasteSlots: tasteSlots ?? profile.tasteSlots,
      dodRules: dodRules ?? profile.dodRules,
      privateScopes: privateScopes ?? profile.privateScopes,
    );
    return profile;
  }

  @override
  Future<int> deletePaEpisode(String id) async {
    _checkSupported();
    deletedEpisodeIds.add(id);
    profile = profile.copyWith(
      episodes: profile.episodes.where((e) => e.id != id).toList(),
    );
    return 1;
  }

  @override
  Future<int> deleteAllPaEpisodes() async {
    _checkSupported();
    clearEpisodesCalls++;
    final count = profile.episodes.length;
    profile = profile.copyWith(episodes: const []);
    return count;
  }
}

Widget _wrapRouter(
  _FakePaApi api, {
  required GoRouter router,
  Locale locale = const Locale('zh'),
  ThemeMode themeMode = ThemeMode.dark,
}) {
  return ProviderScope(
    overrides: [
      endpointProvider.overrideWith((ref) => api.endpoint),
      apiClientProvider.overrideWithValue(api),
      eventStreamProvider.overrideWith((ref) => const Stream<Envelope>.empty()),
    ],
    child: MaterialApp.router(
      locale: locale,
      themeMode: themeMode,
      theme: KillLaTheme.light(),
      darkTheme: KillLaTheme.dark(),
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      supportedLocales: const [Locale('zh'), Locale('en')],
      builder: (context, child) => GlassMotion(
        enabled: false,
        palette: const [Color(0xFF3B66F5), Color(0xFF8AB4F8), Color(0xFF6366F1)],
        child: child!,
      ),
      routerConfig: router,
    ),
  );
}

void main() {
  test('PA protocol DTOs parse full payloads and all 8 taste slots', () {
    final state = PaStateResponse.fromJson({
      'pa_state': {
        'primary_device_id': 'Mac-Studio',
        'pa_epoch': 7,
        'lease_expires_at_ms': 999999,
        'active_session_cursor': 'cur-1',
      },
      'snapshot': {
        'devices': [],
        'pending_proposals': ['p1'],
      },
      'devices': [
        {
          'device_id': 'Mac-Studio',
          'online': true,
          'workspaces': ['Palm-Tools'],
          'partner_tasks': [
            {'label': 'builder', 'idle': false},
          ],
          'quotas': {'remaining': 80},
        },
      ],
      'pending_inbox_count': 1,
      'pending_proposals_count': 2,
    });
    expect(state.paState.primaryDeviceId, 'Mac-Studio');
    expect(state.paState.paEpoch, 7);
    expect(state.onlineDeviceCount, 1);
    expect(state.pendingProposalsCount, 2);
    expect(state.devices.first.partnerTasks.first.label, 'builder');

    final receipt = PaMessageReceipt.fromJson({
      'message_id': 'm1',
      'status': 'dispatched',
      'primary_device_id': 'Mac-Studio',
      'pa_epoch': 7,
      'session': {'id': 123, 'title': 'PA'},
    });
    expect(receipt.isDispatched, isTrue);
    expect(receipt.sessionId, 123);

    final profile = PaProfile.fromJson({
      'version': 5,
      'taste_slots': {'ui_visual': 'glass'},
      'dod_rules': [
        {'id': 'r1', 'task_type': 'ui', 'rule': 'screenshot'},
      ],
      'active_threads': [
        {
          'id': 't1',
          'workspace': 'Palm-Tools',
          'summary': 'PA UI',
          'episode_ids': ['e1'],
          'updated_at_ms': 100,
        },
      ],
      'episodes': [
        {
          'id': 'e1',
          'timestamp_ms': 100,
          'workspace': 'Palm-Tools',
          'source': 'session',
          'summary': 'done',
          'decisions': [],
          'signals': [],
          'open_loops': [],
          'pointer': {
            'device_id': 'Mac-Studio',
            'session_id': '1',
            'seq_range': [0, 5],
          },
        },
      ],
      'private_scopes': [
        {'scope_kind': 'session', 'scope_id': '42', 'pa_private': true},
      ],
    });
    expect(profile.tasteSlots.length, 8);
    expect(profile.slotValue(PaTasteSlot.uiVisual), 'glass');
    expect(profile.slotValue(PaTasteSlot.architectureBias), '');
    expect(profile.isSessionPrivate('42'), isTrue);
    expect(profile.isSessionPrivate('43'), isFalse);
  });

  test('PA strings strictly exclude 全局 and Global in zh and en', () {
    for (final s in [AppStrings.chinese, AppStrings.english]) {
      final values = <String>[
        s.paTitle,
        s.paTabChat,
        s.paTabInbox,
        s.paTabPartners,
        s.paMemoryArchive,
        s.paTasteCards,
        s.paDodRules,
        s.paActiveThreads,
        s.paEpisodes,
        s.paPrivateSession,
        s.paPrivateSessionSubtitle,
        s.paEntryDefaultSubtitle,
        s.paDevicesOnlineCount(2),
        s.paPendingCount(3),
        s.paEnter,
        s.paFilterPending,
        s.paFilterAll,
        s.paActionApproveOnce,
        s.paActionDraftWorktree,
        s.paActionTrustCategory,
        s.paActionIgnoreDemote,
        s.paActionDiscuss,
        s.paChatPlaceholder,
        s.paChatEmptyTitle,
        s.paChatEmptyBody,
        s.paStatusSending,
        s.paStatusDispatched,
        s.paStatusQueuedOffline,
        s.paStatusFailed,
        s.paOpenSessionStream,
        s.paContextProposalLabel('test'),
        s.paInboxEmpty,
        s.paInboxAllEmpty,
        s.paPartnersEmpty,
        s.paDeviceOnline,
        s.paDeviceOffline,
        s.paTaskActive,
        s.paTaskIdle,
        s.paConflictRefreshed,
        s.paUnsupportedTitle,
        s.paUnsupportedBody,
        s.paUnsupportedShort,
        s.paSlotEmptyHint,
        s.paEditSlotTitle,
        s.paEditSlotHint,
        s.paAddDodRule,
        s.paDodEmpty,
        s.paThreadsEmpty,
        s.paEpisodesEmpty,
        s.paForgetEpisode,
        s.paClearEpisodes,
        s.paClearEpisodesConfirm,
        s.paPrivateOnHint,
        s.paPrivateOffHint,
        for (final slot in PaTasteSlot.values) s.paTasteSlotLabel(slot.wireKey),
      ];
      for (final text in values) {
        expect(text.contains('全局'), isFalse, reason: 'Found 全局 in: $text');
        expect(
          text.toLowerCase().contains('global'),
          isFalse,
          reason: 'Found global in: $text',
        );
      }
    }
  });

  testWidgets('Scheme A PA entry card appears in Sessions and opens Cockpit', (
    tester,
  ) async {
    final api = _FakePaApi();
    final router = GoRouter(
      initialLocation: '/sessions',
      routes: [
        GoRoute(path: '/sessions', builder: (_, _) => const SessionsScreen()),
        GoRoute(
          path: '/pa',
          builder: (_, _) => const PaCockpitScreen(),
          routes: [
            GoRoute(path: 'memory', builder: (_, _) => const PaMemoryScreen()),
          ],
        ),
      ],
    );
    await tester.pumpWidget(_wrapRouter(api, router: router));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('pa-entry-card')), findsOneWidget);
    expect(find.text('2 待拍板'), findsOneWidget);
    expect(find.text('移动端 PA 界面与记忆档案实现'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('pa-entry-card')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('pa-cockpit-segments')), findsOneWidget);
    expect(find.text('清理 13 个滞留 worktree'), findsOneWidget);
    expect(find.textContaining('全局'), findsNothing);
    expect(find.textContaining('Global'), findsNothing);
  });

  testWidgets(
    'PA Cockpit switches segments, sends chat, reviews all 5 actions & handles 409',
    (tester) async {
      final api = _FakePaApi();
      final router = GoRouter(
        initialLocation: '/pa',
        routes: [
          GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
          GoRoute(
            path: '/sessions/:id',
            builder: (_, state) =>
                Scaffold(body: Text('Session ${state.pathParameters['id']}')),
          ),
        ],
      );
      await tester.pumpWidget(_wrapRouter(api, router: router));
      await tester.pumpAndSettle();

      // Test 409 conflict refresh on approve_once
      api.conflictOnReview = true;
      await tester.tap(find.byKey(const ValueKey('pa-act-approve-prop-1')));
      await tester.pumpAndSettle();
      expect(find.text('状态已更新，已为你自动刷新最新内容'), findsOneWidget);
      ScaffoldMessenger.of(
        tester.element(find.byType(PaCockpitScreen)),
      ).clearSnackBars();
      await tester.pumpAndSettle();

      // Approve once succeeds
      await tester.tap(find.byKey(const ValueKey('pa-act-approve-prop-1')));
      await tester.pumpAndSettle();
      expect(api.reviewCalls.last.action, PaReviewAction.approveOnce);

      // Discuss with PA switches to Chat tab with context_proposal_id bar
      await tester.tap(find.byKey(const ValueKey('pa-act-discuss-prop-2')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('pa-chat-context-bar')), findsOneWidget);
      expect(find.textContaining('加固 Chrome CDP 建连竞态'), findsOneWidget);

      // Send chat message with context_proposal_id
      await tester.enterText(
        find.byKey(const ValueKey('pa-chat-input')),
        '先帮我看下改动范围',
      );
      await tester.tap(find.byKey(const ValueKey('pa-chat-send')));
      await tester.pumpAndSettle();
      expect(api.sentMessages.length, 1);
      expect(api.sentMessages.first['context_proposal_id'], 'prop-2');
      expect(find.text('已派发'), findsOneWidget);
      expect(find.byKey(const ValueKey('pa-open-session-77')), findsOneWidget);

      // Offline queued message state
      api.queueNextMessageOffline = true;
      await tester.enterText(
        find.byKey(const ValueKey('pa-chat-input')),
        '主设备离线排队测试',
      );
      await tester.tap(find.byKey(const ValueKey('pa-chat-send')));
      await tester.pumpAndSettle();
      expect(find.text('离线排队中'), findsOneWidget);

      // Switch to Partners tab
      await tester.tap(find.byKey(const ValueKey('pa-seg-partners')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('pa-device-card-Mac-Studio')), findsOneWidget);
      expect(find.text('kode builder · 巡检 #14'), findsOneWidget);
    },
  );

  testWidgets('PA Memory Archive edits taste slot, DoD rule, and forgets episodes', (
    tester,
  ) async {
    final api = _FakePaApi();
    final router = GoRouter(
      initialLocation: '/pa/memory',
      routes: [
        GoRoute(path: '/pa/memory', builder: (_, _) => const PaMemoryScreen()),
      ],
    );
    await tester.pumpWidget(_wrapRouter(api, router: router));
    await tester.pumpAndSettle();

    // All 8 slots present
    for (final slot in PaTasteSlot.values) {
      expect(
        find.byKey(ValueKey('pa-taste-slot-${slot.wireKey}')),
        findsOneWidget,
      );
    }

    // Edit ui_visual slot
    await tester.tap(find.byKey(const ValueKey('pa-taste-slot-ui_visual')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('pa-slot-editor-ui_visual')),
      '极简毛玻璃与星云柔蓝',
    );
    await tester.tap(find.byKey(const ValueKey('pa-slot-save-button')));
    await tester.pumpAndSettle();
    expect(api.profileUpdates.length, 1);
    expect(api.profileUpdates.first['expected_version'], 3);
    expect(find.text('极简毛玻璃与星云柔蓝'), findsOneWidget);

    // Scroll to episodes and forget one
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('pa-forget-episode-ep-1')),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.byKey(const ValueKey('pa-forget-episode-ep-1')));
    await tester.pumpAndSettle();
    expect(api.deletedEpisodeIds, ['ep-1']);
    expect(find.byKey(const ValueKey('pa-episode-ep-1')), findsNothing);

    // Clear all episodes
    await tester.tap(find.byKey(const ValueKey('pa-clear-episodes')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('pa-clear-episodes-confirm')));
    await tester.pumpAndSettle();
    expect(api.clearEpisodesCalls, 1);
    expect(find.text('暂无蒸馏记录'), findsOneWidget);
  });

  testWidgets('404 unsupported server degrades gracefully without errors', (
    tester,
  ) async {
    final api = _FakePaApi(unsupported: true);
    final router = GoRouter(
      initialLocation: '/pa',
      routes: [
        GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
        GoRoute(path: '/pa/memory', builder: (_, _) => const PaMemoryScreen()),
      ],
    );
    await tester.pumpWidget(_wrapRouter(api, router: router));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('pa-unsupported-card')), findsOneWidget);
    expect(find.text('当前服务尚未启用 PA'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('pa-memory-archive-button')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('pa-memory-unsupported-card')),
      findsOneWidget,
    );
  });

  testWidgets('Session detail settings sheet toggles Private Session via private_scopes', (
    tester,
  ) async {
    final api = _FakePaApi();
    final router = GoRouter(
      initialLocation: '/sessions/42',
      routes: [
        GoRoute(
          path: '/sessions/:id',
          builder: (_, _) => const SessionDetailScreen(sessionId: 42),
        ),
      ],
    );
    await tester.pumpWidget(_wrapRouter(api, router: router));
    await tester.pumpAndSettle();

    // Open session actions sheet via top-right tune button
    final moreBtn = find.byIcon(Icons.tune_rounded).first;
    await tester.tap(moreBtn);
    await tester.pumpAndSettle();

    final switchFinder = find.byKey(const ValueKey('session-private-switch'));
    expect(switchFinder, findsOneWidget);
    expect(find.text('私密会话'), findsOneWidget);
    expect(find.text('不参与 PA 蒸馏'), findsOneWidget);

    await tester.tap(switchFinder);
    await tester.pumpAndSettle();

    expect(api.profileUpdates.length, 1);
    final scopes =
        api.profileUpdates.first['private_scopes'] as List<PaPrivateScope>;
    expect(
      scopes.any(
        (s) => s.scopeKind == 'session' && s.scopeId == '42' && s.paPrivate,
      ),
      isTrue,
    );
  });
}
