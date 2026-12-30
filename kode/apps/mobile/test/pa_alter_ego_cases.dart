part of 'pa_mobile_test.dart';

class _AlterApi extends _FakePaApi {
  final files = {
    'AGENT.md': '''# 我的工作准则

先理解我的目标，再决定如何分工。遇到会改变方向的选择，说明依据并等我决定。

## 交付偏好

- 用中文沟通，保留必要的技术术语。
- 先给结论，再附验证结果和文件位置。
- 界面改动必须检查小屏布局和深色模式。

## 协作边界

将任务交给熟悉该模块的伙伴。涉及发布、删除或外部消息时，先征得我的同意。''',
    'SOP.md': '# 验证流程',
    'MEMORY.md': '# 记忆',
  };
  final config = <String, dynamic>{
    'name': defaultPaName,
    'avatar': null,
    'avatar_image': null,
    'sop_rules_count': 12,
    'home_dir': '/Users/gnoxia/.kode/pa',
    'version': 7,
    'updated_at_ms': 0,
    'reflection_enabled': true,
    'reflection_cron': '0 23 * * *',
    'auto_drive_level': 'l1_safe',
    'architecture_smell_fix_threshold': 2,
    'signal_batch_threshold': 5,
    'allow_auto_fix_tests': true,
    'allow_auto_small_patch': true,
  };
  final git = <String, dynamic>{
    'inherit_memory_remote': true,
    'remote': null,
    'effective_remote': 'https://github.com/example/memory-vault.git',
    'branch': 'kode-pa',
    'auto_sync': true,
    'auto_push': true,
    'head_sha': '805a4250deadbeef',
    'dirty': false,
    'sync_pending': true,
    'last_sync_at_ms': 1798423200000,
    'last_error': null,
  };
  final summary = {
    'date': '2026-12-28',
    'generated_at_ms': 0,
    'summary': '收集 5 条用户信号，更新 2 条协作准则。',
    'architecture_smells_count': 1,
    'sop_updates_count': 2,
    'auto_dispatches_count': 0,
    'proposals_created_count': 1,
    'total_effective_tokens': 32480,
    'rework_wasted_tokens': 860,
  };
  bool conflict = false;
  bool configConflict = false;
  bool invalidPolicy = false;
  int runs = 0, loads = 0, gitSyncRuns = 0;
  String? lastSubmittedName;

  @override
  Future<PaStateResponse> getPaState() async {
    final base = await super.getPaState();
    return base.copyWith(
      paState: base.paState.copyWith(
        name: config['name'] as String? ?? defaultPaName,
        avatar: config['avatar'] as String?,
        clearAvatar: config['avatar'] == null,
        avatarImage: SessionImageRef.tryParse(config['avatar_image']),
        clearAvatarImage: config['avatar_image'] == null,
        sopRulesCount: (config['sop_rules_count'] as num?)?.toInt() ?? 0,
      ),
    );
  }

  @override
  Future<PaConfigInfo> getPaConfig() async => PaConfigInfo.fromJson(config);
  @override
  Future<PaConfigInfo> updatePaConfig({
    required int expectedVersion,
    bool? enabled,
    bool? auditGithubPrs,
    bool? proxyEnabled,
    String? defaultAutonomyCap,
    bool? autoAuditOnDelivery,
    String? cron,
    String? level,
    int? threshold,
    String? name,
    String? avatar,
    bool clearAvatar = false,
  }) async {
    expect(expectedVersion, config['version']);
    if (invalidPolicy) {
      throw ApiException(422, 'invalid', 'Invalid policy schedule');
    }
    if (configConflict) throw ApiException(409, 'conflict', '');
    config['version'] = (config['version'] as int) + 1;
    if (proxyEnabled != null) config['proxy_enabled'] = proxyEnabled;
    if (defaultAutonomyCap != null) {
      config['default_autonomy_cap'] = defaultAutonomyCap;
    }
    if (cron != null) config['reflection_cron'] = cron;
    if (level != null) config['auto_drive_level'] = level;
    if (auditGithubPrs != null) config['audit_github_prs'] = auditGithubPrs;
    if (autoAuditOnDelivery != null) {
      config['auto_audit_on_delivery'] = autoAuditOnDelivery;
    }
    if (enabled != null) config['reflection_enabled'] = enabled;
    if (threshold != null) {
      config['architecture_smell_fix_threshold'] = threshold;
    }
    if (name != null) {
      lastSubmittedName = name;
      config['name'] = name.trim().isEmpty ? defaultPaName : name.trim();
    }
    if (clearAvatar) {
      config['avatar'] = null;
      config['avatar_image'] = null;
    } else if (avatar != null) {
      config['avatar'] = avatar;
    }
    return getPaConfig();
  }

  @override
  Future<PaGitSyncInfo> getPaGitConfig() async => PaGitSyncInfo.fromJson(git);

  @override
  Future<PaGitSyncInfo> updatePaGitConfig({
    bool? inheritMemoryRemote,
    String? remote,
    bool clearRemote = false,
    String? branch,
    bool? autoSync,
    bool? autoPush,
  }) async {
    if (inheritMemoryRemote != null) {
      git['inherit_memory_remote'] = inheritMemoryRemote;
    }
    if (clearRemote) {
      git['remote'] = null;
    } else if (remote != null) {
      git['remote'] = remote;
    }
    if (branch != null) git['branch'] = branch;
    if (autoSync != null) git['auto_sync'] = autoSync;
    if (autoPush != null) git['auto_push'] = autoPush;
    return getPaGitConfig();
  }

  @override
  Future<PaGitSyncInfo> runPaGitSync() async {
    gitSyncRuns++;
    git['sync_pending'] = false;
    git['dirty'] = false;
    git['last_error'] = null;
    git['last_sync_at_ms'] = 1798423260000;
    return getPaGitConfig();
  }

  @override
  Future<PaFileDocument> getPaFile(String name) async =>
      PaFileDocument.fromJson({
        'name': name,
        'content': files[name],
        'version': 3,
        'sha256': 'abc',
        'updated_at_ms': 0,
      });
  @override
  Future<PaFileDocument> updatePaFile(
    String name, {
    required String content,
    required String expectedSha256,
    required int expectedVersion,
  }) async {
    expect(expectedSha256, 'abc');
    expect(expectedVersion, 3);
    if (conflict) throw ApiException(409, 'conflict', '');
    files[name] = content;
    return getPaFile(name);
  }

  @override
  Future<List<PaReflectionSummary>> listPaReflections() async {
    loads++;
    return [PaReflectionSummary.fromJson(summary)];
  }

  @override
  Future<PaReflectionDetail> getPaReflection(String date) async =>
      PaReflectionDetail.fromJson({
        'date': date,
        'summary': summary,
        'digest': <String, dynamic>{},
        'markdown': '''## 用户意图

优先解决手机端发热，保留语音和模型切换。

![外部图片占位](https://example.invalid/tracker.png)

## 架构隐患

会话状态重复订阅，已提交重构提案。

## 协作准则

新增小屏截图和模糊层数量检查。''',
      });
  @override
  Future<PaReflectionDetail> runPaReflection({
    bool? dryRun,
    bool? dispatchActions,
  }) async {
    runs++;
    config['version'] = 8;
    return getPaReflection('2026-12-28');
  }
}

void _alterCases() {
  testWidgets('PA relay and alter ego at 390x844', (tester) async {
    const out = String.fromEnvironment('PA_CAPTURE');
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(780, 1688);
    addTearDown(tester.view.reset);
    if (out.isNotEmpty) {
      await tester.runAsync(() async {
        for (final family in [
          'Roboto',
          'Ahem',
          '.SF Pro Text',
          '.SF Pro Display',
          'Menlo',
          'MaterialIcons',
        ]) {
          final path = family == 'MaterialIcons'
              ? const String.fromEnvironment('GLASS_ICON_FONT_PATH')
              : const String.fromEnvironment('GLASS_FONT_PATH');
          final bytes = ByteData.sublistView(await File(path).readAsBytes());
          await (FontLoader(family)..addFont(Future.value(bytes))).load();
        }
      });
    }
    final key = GlobalKey();
    Future<void> capture(String name) async {
      expect(tester.takeException(), isNull);
      final count = tester
          .widgetList<GlassSurface>(find.byType(GlassSurface))
          .where((w) => w.blur)
          .length;
      debugPrint('$name blur=$count');
      expect(count, lessThanOrEqualTo(18));
      if (out.isEmpty) return;
      await tester.runAsync(() async {
        final boundary =
            key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
        final image = await boundary.toImage(pixelRatio: 2);
        final data = await image.toByteData(format: ui.ImageByteFormat.png);
        await File('$out/$name.png').writeAsBytes(data!.buffer.asUint8List());
        image.dispose();
      });
    }

    final api = _AlterApi()..activeSessionCursor = '77';
    api.sessionsById[42] = SessionDto.fromJson({
      'id': 42,
      'session_uuid': 'abc',
      'backend_key': 'claude',
      'title': '移动端伙伴',
      'model': 'claude-sonnet-4',
      'status': 'idle',
    });
    const body = '已核对手机端对话页，语音输入和模型切换正常。';
    final rows = <Map<String, dynamic>>[
      {'role': 'user', 'text': '请让移动端伙伴检查对话页，再补一轮小屏验证。'},
      {
        'role': 'user',
        'text':
            'Kode session message m1 from node/kode:claude:abc:\n$body\n\nThis is a reply: hidden',
      },
      {'role': 'assistant', 'text': body},
      {
        'tool': 'pa_partner_dispatch',
        'status': 'done',
        'relay_tool': {
          'op': 'dispatch',
          'kind': 'pa_partner_dispatch',
          'mode': 'task',
          'partner': '移动端伙伴',
          'summary': '补充 390 × 844 的布局测试，检查输入栏与信封卡片。',
        },
      },
      {
        'role': 'user',
        'text': 'raw',
        'relay': {
          'from_session': 'kode:claude:abc',
          'content': '小屏验证通过，底部输入栏完整可见。',
        },
      },
      {'role': 'assistant', 'text': '两轮检查都已通过。伙伴已补充小屏测试，后续改动会自动验证这套布局。'},
    ];
    api.historyBySession = {
      77: [
        for (final (i, row) in rows.indexed)
          Envelope.fromJson({
            'type': row.containsKey('tool') ? 'tool_use' : 'message',
            'ts': 1798423200000 + i * 60000,
            'session_id': 77,
            'payload': {'id': 'm$i', ...row},
          }),
      ],
    };
    final router = GoRouter(
      initialLocation: '/pa',
      routes: [
        GoRoute(
          path: '/pa',
          builder: (_, _) =>
              const PaCockpitScreen(initialTab: PaCockpitTab.chat),
        ),
      ],
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(
      RepaintBoundary(
        key: key,
        child: _wrapRouter(api, router: router),
      ),
    );
    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 450));
      await tester.pump(const Duration(milliseconds: 350));
    }

    Future<void> tap(String label) async {
      await tester.tap(find.text(label).first);
      await settle();
    }

    await settle();
    await capture('01-mobile-pa-chat-relay');
    expect(find.byType(RelayMessageCard), findsNWidgets(2));
    expect(find.byType(SessionToolCard), findsOneWidget);
    expect(
      find.descendant(
        of: find.byType(RelayMessageCard).first,
        matching: find.text('Kira'),
      ),
      findsOneWidget,
    );
    expect(find.text('Kira (current)'), findsNothing);
    expect(find.text(body, findRichText: true), findsOneWidget);
    expect(find.textContaining('hidden'), findsNothing);
    await tester.tap(find.byTooltip('替身'));
    await settle();
    await capture('02-mobile-pa-alter-ego-files');
    // File switcher has only AGENT.md / SOP.md; MEMORY.md editing is retired.
    expect(
      tester
          .widget<GlassSegmentedControl<String>>(
            find.byType(GlassSegmentedControl<String>),
          )
          .segments
          .map((segment) => segment.value),
      ['AGENT.md', 'SOP.md'],
    );
    expect(
      find.byKey(const ValueKey('pa-alter-file-AGENT.md')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('pa-alter-file-SOP.md')), findsOneWidget);
    expect(find.text('MEMORY.md'), findsNothing);
    expect(
      find.byKey(const ValueKey('pa-legacy-memory-notice')),
      findsOneWidget,
    );
    expect(find.text(AppStrings.chinese.paLegacyMemoryNotice), findsOneWidget);
    for (final name in ['AGENT.md', 'SOP.md']) {
      await tap(name);
      await tester.enterText(find.byType(TextFormField), 'updated $name');
      await tap('保存');
      expect(api.files[name], 'updated $name');
    }
    expect(api.files['MEMORY.md'], '# 记忆');
    api.conflict = true;
    await tester.enterText(find.byType(TextFormField), 'draft');
    await tap('保存');
    expect(find.text('重新加载'), findsOneWidget);
    api.files['SOP.md'] = 'remote';
    await tap('重新加载');
    expect(find.text('remote'), findsOneWidget);
    await tap('每日复盘');
    await tap('立即复盘');
    expect(api.runs, 1);
    expect(api.loads, 2);
    await tester.pump(const Duration(seconds: 5));
    await settle();
    expect(find.text('外部图片占位'), findsOneWidget);
    await capture('03-mobile-pa-alter-ego-reflections');
    expect(find.textContaining('用户意图', findRichText: true), findsWidgets);
    await tester.tap(find.byType(Switch).first);
    await tester.tap(find.byType(Switch).at(1));
    await tester.tap(find.byType(Switch).at(2));
    await tester.tap(find.byType(Switch).last);
    await settle();
    await tester.enterText(find.byType(TextFormField).first, '0 22 * * *');
    api.invalidPolicy = true;
    await tap('保存');
    expect(find.text('Invalid policy schedule'), findsOneWidget);
    api.invalidPolicy = false;
    await tap('保存');
    expect(api.config['proxy_enabled'], false);
    expect(api.config['reflection_enabled'], false);
    expect(api.config['audit_github_prs'], true);
    expect(api.config['auto_audit_on_delivery'], true);
    expect(api.config['reflection_cron'], '0 22 * * *');
    expect(api.config['default_autonomy_cap'], 'alter_ego');
    expect(api.config['auto_drive_level'], 'l1_safe');
    for (final cap in ['observe', 'L2', 'L1', 'alter_ego']) {
      final dropdown = find.byType(DropdownButton<String>);
      expect(dropdown, findsOneWidget);
      tester.widget<DropdownButton<String>>(dropdown).onChanged!(cap);
      await settle();
      await tap('保存');
      expect(api.config['default_autonomy_cap'], cap);
      expect(api.config['auto_drive_level'], cap == 'observe' ? 'observe_only' : 'l1_safe');
    }
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('PA Option B entry card, identity & Git sync at 390x844', (
    tester,
  ) async {
    const out = String.fromEnvironment('PA_CAPTURE');
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(780, 1688);
    addTearDown(tester.view.reset);
    if (out.isNotEmpty) {
      await tester.runAsync(() async {
        for (final family in [
          'Roboto',
          'Ahem',
          '.SF Pro Text',
          '.SF Pro Display',
          'Menlo',
          'MaterialIcons',
        ]) {
          final path = family == 'MaterialIcons'
              ? const String.fromEnvironment('GLASS_ICON_FONT_PATH')
              : const String.fromEnvironment('GLASS_FONT_PATH');
          final bytes = ByteData.sublistView(await File(path).readAsBytes());
          await (FontLoader(family)..addFont(Future.value(bytes))).load();
        }
      });
    }

    final key = GlobalKey();
    Future<void> capture(String name) async {
      expect(tester.takeException(), isNull);
      final count = tester
          .widgetList<GlassSurface>(find.byType(GlassSurface))
          .where((w) => w.blur)
          .length;
      debugPrint('$name blur=$count');
      expect(count, lessThanOrEqualTo(18));
      if (out.isEmpty) return;
      await tester.runAsync(() async {
        final boundary =
            key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
        final image = await boundary.toImage(pixelRatio: 2);
        final data = await image.toByteData(format: ui.ImageByteFormat.png);
        await File('$out/$name.png').writeAsBytes(data!.buffer.asUint8List());
        image.dispose();
      });
    }

    final api = _AlterApi()
      ..activeSessionCursor = '77'
      ..botTasks = []
      ..pendingMemories = []
      ..proposals = [
        PaProposal.fromJson({
          'id': 'prop-1',
          'category': 'sop_update',
          'status': 'pending',
          'version': 1,
          'payload': {'title': '补充路由超时回归用例'},
        }),
        PaProposal.fromJson({
          'id': 'prop-2',
          'category': 'architecture_smell',
          'status': 'pending',
          'version': 1,
          'payload': {'title': '收敛重复状态订阅'},
        }),
      ];
    api.sessionsById = {
      10: SessionDto.fromJson({
        'id': 10,
        'session_uuid': 'bot-1',
        'backend_key': 'codex',
        'title': 'kode builder',
        'model': 'gpt-5.4',
        'status': 'running',
        'bot_id': 'bot_builder',
        'bot_name': 'kode builder',
        'cwd': '/Users/gnoxia/Projects/Palm-Tools',
        'last_message': '已补齐路由超时与重试回归用例',
      }),
      11: SessionDto.fromJson({
        'id': 11,
        'session_uuid': 'bot-2',
        'backend_key': 'claude',
        'title': 'GameMaster',
        'model': 'claude-sonnet-4',
        'status': 'idle',
        'bot_id': 'bot_gm',
        'bot_name': 'GameMaster',
        'cwd': '/Users/gnoxia/Projects/Palm-Tools',
        'last_message': '剧情分支数值平衡表已更新',
      }),
      12: SessionDto.fromJson({
        'id': 12,
        'session_uuid': 'ws-1',
        'backend_key': 'codex',
        'title': 'Mobile PA Option B',
        'model': 'gpt-5.4',
        'status': 'idle',
        'cwd': '/Users/gnoxia/Projects/Palm-Tools',
      }),
    };

    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 450));
      await tester.pump(const Duration(milliseconds: 350));
    }

    for (final brightness in [Brightness.light, Brightness.dark]) {
      final mode = brightness == Brightness.light ? 'light' : 'dark';
      final router = GoRouter(
        initialLocation: '/sessions',
        routes: [
          GoRoute(path: '/sessions', builder: (_, _) => const SessionsScreen()),
          GoRoute(
            path: '/pa',
            builder: (_, _) =>
                const PaCockpitScreen(initialTab: PaCockpitTab.chat),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        RepaintBoundary(
          key: key,
          child: _wrapRouter(
            api,
            router: router,
            themeMode: brightness == Brightness.light
                ? ThemeMode.light
                : ThemeMode.dark,
          ),
        ),
      );
      await settle();

      // Verify Option B entry card sits directly above Partners without old hub strip.
      expect(find.byKey(const ValueKey('pa-entry-card')), findsOneWidget);
      expect(find.byKey(const ValueKey('pa-entry-hub-strip')), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('pa-entry-pending-badge')),
          matching: find.text('2'),
        ),
        findsOneWidget,
      );
      expect(find.text('已沉淀 12 条 SOP · 2 项提案待审'), findsNothing);
      await capture('01-mobile-option-b-home-$mode');

      // Open PA Cockpit -> Alter Ego -> Identity & Git Sync tab.
      await tester.tap(find.byKey(const ValueKey('pa-entry-card')));
      await settle();
      await tester.tap(find.byTooltip('替身'));
      await settle();
      await tester.tap(find.byKey(const ValueKey('pa-alter-tab-identity')));
      await settle();
      expect(find.byKey(const ValueKey('pa-git-sync-card')), findsOneWidget);
      expect(find.text('分支: kode-pa'), findsOneWidget);
      expect(find.text('HEAD: 805a425'), findsOneWidget);
      await capture('02-mobile-pa-identity-git-$mode');

      if (brightness == Brightness.light) {
        // Test editing PA name + saving + live identity linkage.
        expect(find.text('留空重置为 Kira'), findsOneWidget);
        expect(
          find.byKey(const ValueKey('pa-avatar-option-gallery/Kode娘')),
          findsOneWidget,
        );
        await tester.tap(
          find.byKey(const ValueKey('pa-avatar-option-default')),
        );
        await settle();
        await tester.enterText(find.byType(TextFormField).first, '阿诺');
        await tester.tap(find.byKey(const ValueKey('pa-identity-save-button')));
        await settle();
        expect(api.lastSubmittedName, '阿诺');
        expect(api.config['name'], '阿诺');
        expect(api.config['avatar'], 'gallery/Kode娘');
        expect(find.text('阿诺 · 替身'), findsOneWidget);

        // Clearing the name input submits an empty string (never `'PA'`) so backend normalizes to `'Kira'`.
        await tester.enterText(find.byType(TextFormField).first, '   ');
        await tester.tap(find.byKey(const ValueKey('pa-identity-save-button')));
        await settle();
        expect(api.lastSubmittedName, '');
        expect(api.config['name'], 'Kira');
        expect(find.text('Kira · 替身'), findsOneWidget);

        // Test Git sync button.
        await tester.drag(find.byType(ListView).first, const Offset(0, -320));
        await settle();
        await tester.tap(find.byKey(const ValueKey('pa-git-sync-button')));
        await settle();
        expect(api.gitSyncRuns, 1);

        // Keep default Kira for dark capture parity.
        api.config['name'] = defaultPaName;
      }

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    }
  });

  testWidgets('MEMORY.md notice appears only for handwritten legacy content', (
    tester,
  ) async {
    for (final (:content, :notice) in [
      (content: '# 长期经验与决策偏好索引\n\n', notice: false),
      (content: '# 长期经验与决策偏好索引\n\n手写：先测后改，严格门禁', notice: true),
    ]) {
      final api = _AlterApi();
      api.files['MEMORY.md'] = content;
      final router = GoRouter(
        initialLocation: '/pa',
        routes: [
          GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
        ],
      );
      addTearDown(router.dispose);
      await tester.pumpWidget(_wrapRouter(api, router: router));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('替身'));
      await tester.pumpAndSettle();

      // No MEMORY.md editor/segment exists in either case; read-only notice
      // is the only possible UI for legacy handwritten content.
      expect(
        find.byKey(const ValueKey('pa-alter-file-MEMORY.md')),
        findsNothing,
      );
      expect(find.text('MEMORY.md'), findsNothing);
      expect(
        find.byKey(const ValueKey('pa-legacy-memory-notice')),
        notice ? findsOneWidget : findsNothing,
      );
      if (notice) {
        expect(
          find.text(AppStrings.chinese.paLegacyMemoryNotice),
          findsOneWidget,
        );
      }
      expect(api.files['MEMORY.md'], content);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    }
  });
}
