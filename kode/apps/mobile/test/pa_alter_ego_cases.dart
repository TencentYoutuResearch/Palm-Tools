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
  int runs = 0, loads = 0;
  @override
  Future<PaConfigInfo> getPaConfig() async => PaConfigInfo.fromJson(config);
  @override
  Future<PaConfigInfo> updatePaConfig({
    required int expectedVersion,
    required bool enabled,
    required String cron,
    required String level,
    required int threshold,
  }) async {
    expect(expectedVersion, config['version']);
    config.addAll({
      'version': 8,
      'reflection_cron': cron,
      'auto_drive_level': level,
      'reflection_enabled': enabled,
      'architecture_smell_fix_threshold': threshold,
    });
    return getPaConfig();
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
    expect(find.text(body, findRichText: true), findsOneWidget);
    expect(find.textContaining('hidden'), findsNothing);
    await tester.tap(find.byTooltip('替身'));
    await settle();
    await capture('02-mobile-pa-alter-ego-files');
    for (final name in ['AGENT.md', 'SOP.md']) {
      await tap(name);
      await tester.enterText(find.byType(TextFormField), 'updated $name');
      await tap('保存');
      expect(api.files[name], 'updated $name');
    }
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
    await tester.tap(find.byType(Switch));
    await settle();
    await tester.enterText(find.byType(TextFormField).first, '0 22 * * *');
    await tap('保存');
    expect(api.config['reflection_enabled'], false);
    expect(api.config['reflection_cron'], '0 22 * * *');
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
