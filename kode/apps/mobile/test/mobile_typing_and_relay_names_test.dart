import 'dart:async';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/pa/pa_chat_view.dart';
import 'package:kode_mobile/src/ui/pa/pa_memory_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_relay_cards.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test-token',
  deviceId: 'office',
  deviceName: 'Office Mac',
);

class _StubApi extends ApiClient {
  _StubApi() : super(_endpoint);

  int listSessionsCalls = 0;
  int getPaStateCalls = 0;
  int listPaRevisionsCalls = 0;
  List<SessionDto> sessionsResponse = const [];
  PaStateResponse paStateResponse = _paState();
  List<PaRevisionRecord> paRevisionsResponse = const [];

  @override
  Future<List<SessionDto>> listSessions() async {
    listSessionsCalls++;
    return sessionsResponse;
  }

  @override
  Future<PaStateResponse> getPaState() async {
    getPaStateCalls++;
    return paStateResponse;
  }

  @override
  Future<List<PaRevisionRecord>> listPaRevisions() async {
    listPaRevisionsCalls++;
    return paRevisionsResponse;
  }

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => const [];

  @override
  Future<SessionDto> getSession(int id) async => SessionDto(
    id: id,
    backendKey: 'claude',
    title: 'Test Session',
    model: 'claude-sonnet',
    status: 'idle',
    tokens: TokensDto(),
  );
}

class _MutablePaStateNotifier extends PaStateNotifier {
  _MutablePaStateNotifier(this._initial);
  final PaLoadResult<PaStateResponse> _initial;

  @override
  Future<PaLoadResult<PaStateResponse>> build() async => _initial;

  void emit(PaLoadResult<PaStateResponse> next) {
    state = AsyncData(next);
  }
}

class _MutableSessionsNotifier extends SessionsNotifier {
  _MutableSessionsNotifier(this._initial);
  final List<SessionDto> _initial;

  @override
  Future<List<SessionDto>> build() async => _initial;

  void emit(List<SessionDto> next) {
    state = AsyncData(next);
  }
}

PaStateResponse _paState({
  String name = 'Kira',
  int pendingProposalsCount = 0,
  int pendingInboxCount = 0,
  PaCompactStatus? compactStatus,
  List<PaDeviceSummary> devices = const [],
}) => PaStateResponse(
  compactStatus: compactStatus,
  paState: PaStateInfo(
    name: name,
    activeSessionCursor: '1',
    backendKey: 'claude',
    model: 'claude-sonnet',
  ),
  snapshot: const PaSnapshot(),
  devices: devices,
  pendingProposalsCount: pendingProposalsCount,
  pendingInboxCount: pendingInboxCount,
);

void main() {
  group('Typing stability & rebuild isolation', () {
    test('SessionDraftNotifier skips identical writes without notifying', () {
      final container = ProviderContainer();
      addTearDown(container.dispose);

      var notifications = 0;
      container.listen(sessionDraftProvider, (_, _) => notifications++);

      final notifier = container.read(sessionDraftProvider.notifier);
      notifier.save(10, '');
      expect(notifications, 0);

      notifier.save(10, 'hello');
      expect(notifications, 1);

      notifier.save(10, 'hello');
      expect(notifications, 1, reason: 'duplicate value must not re-emit');

      notifier.save(10, 'hello world');
      expect(notifications, 2);

      notifier.save(10, '');
      expect(notifications, 3);
      expect(container.read(sessionDraftProvider).containsKey(10), isFalse);
    });

    testWidgets(
      'SessionDetailScreen debounces draft saves and flushes on dispose without losing input',
      (tester) async {
        final session = SessionDto(
          id: 7,
          backendKey: 'claude',
          title: 'Typing Test',
          model: 'claude-sonnet',
          status: 'idle',
          tokens: TokensDto(),
        );
        final api = _StubApi()..sessionsResponse = [session];
        final container = ProviderContainer(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
            sessionsProvider.overrideWith(
              () => _MutableSessionsNotifier([session]),
            ),
          ],
        );
        addTearDown(container.dispose);

        var draftWrites = 0;
        container.listen(sessionDraftProvider, (_, _) => draftWrites++);

        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              theme: KillLaTheme.dark(),
              home: const SessionDetailScreen(sessionId: 7),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final input = find.byKey(const ValueKey('session-composer-input'));
        expect(input, findsOneWidget);

        // Rapid keystrokes must not synchronously write the draft map.
        await tester.enterText(input, 'h');
        await tester.pump(const Duration(milliseconds: 50));
        await tester.enterText(input, 'he');
        await tester.pump(const Duration(milliseconds: 50));
        await tester.enterText(input, 'hel');
        await tester.pump(const Duration(milliseconds: 50));
        await tester.enterText(input, 'hello');
        await tester.pump(const Duration(milliseconds: 100));
        expect(draftWrites, 0, reason: 'debounce window has not elapsed yet');

        // Advancing past debounce commits once with the final text.
        await tester.pump(const Duration(milliseconds: 300));
        expect(draftWrites, 1);
        expect(container.read(sessionDraftProvider)[7], 'hello');

        // Unsaved edits flush immediately on dispose with zero dropped chars.
        await tester.enterText(input, 'hello world');
        await tester.pump(const Duration(milliseconds: 50));
        expect(container.read(sessionDraftProvider)[7], 'hello');

        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pump();
        expect(container.read(sessionDraftProvider)[7], 'hello world');
      },
    );

    testWidgets(
      'PaChatView does not rebuild TextField when unrelated paState fields refresh',
      (tester) async {
        final session1 = SessionDto(
          id: 1,
          backendKey: 'claude',
          title: 'PA Main',
          model: 'claude-sonnet',
          status: 'idle',
          tokens: TokensDto(),
        );
        final paNotifier = _MutablePaStateNotifier(
          PaLoadResult.ready(
            _paState(pendingProposalsCount: 0, devices: const []),
            endpointKey: _endpoint.storageKey,
          ),
        );
        final container = ProviderContainer(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(_StubApi()),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
            sessionsProvider.overrideWith(
              () => _MutableSessionsNotifier([session1]),
            ),
            paStateProvider.overrideWith(() => paNotifier),
            paActiveSessionIdProvider.overrideWith((ref) => 1),
          ],
        );
        addTearDown(container.dispose);

        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              theme: KillLaTheme.dark(),
              home: const Scaffold(body: PaChatStreamView()),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final textFieldFinder = find.byKey(const ValueKey('pa-chat-input'));
        expect(textFieldFinder, findsOneWidget);
        final beforeWidget = tester.widget<TextField>(textFieldFinder);

        // Emit an unrelated paState refresh (pending proposals & devices change,
        // while compactStatus/model/backendKey/pendingInboxCount stay identical).
        paNotifier.emit(
          PaLoadResult.ready(
            _paState(
              pendingProposalsCount: 3,
              devices: const [
                PaDeviceSummary(
                  deviceId: 'dev-1',
                  deviceName: 'Mac Studio',
                  online: true,
                ),
              ],
            ),
            endpointKey: _endpoint.storageKey,
          ),
        );
        await tester.pump();

        // Exact same TextField widget instance proves PaChatStreamView.build()
        // did NOT rebuild when unrelated paState fields refreshed.
        final afterWidget = tester.widget<TextField>(textFieldFinder);
        expect(identical(beforeWidget, afterWidget), isTrue);

        await tester.pumpWidget(const SizedBox.shrink());
      },
    );

    test(
      'SessionsNotifier throttles rapid connection.hello refreshes after initial authoritative sync',
      () async {
        final session = SessionDto(
          id: 1,
          backendKey: 'claude',
          title: 'Main',
          model: 'claude-sonnet',
          status: 'idle',
          tokens: TokensDto(),
        );
        final api = _StubApi()..sessionsResponse = [session];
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
        expect(api.listSessionsCalls, 1);

        // First hello triggers authoritative refresh.
        events.add(
          Envelope(
            schemaVersion: 1,
            protocolVersion: 'kode.json/v1',
            sessionId: 0,
            type: 'connection.hello',
            ts: 1,
            payload: const {'event_cursor': 10},
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(api.listSessionsCalls, 2);

        // Immediate reconnect storm hello within throttle window is skipped.
        events.add(
          Envelope(
            schemaVersion: 1,
            protocolVersion: 'kode.json/v1',
            sessionId: 0,
            type: 'connection.hello',
            ts: 2,
            payload: const {'event_cursor': 10},
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(api.listSessionsCalls, 2);
      },
    );
  });

  group('4-tier relay session name resolution', () {
    test(
      'resolves archived child sessions from title cache, bot roster, notices, and envelopes',
      () {
        const roster = BotRoster(
          bots: [
            BotRosterEntry(id: 'bot-builder', name: 'kode builder'),
            BotRosterEntry(id: 'bot-gm', name: 'GameMaster'),
          ],
          mainAliases: {
            'bot-builder': ['session-builder-main'],
            'bot-gm': ['session-gm-main'],
          },
        );
        final cache = <String, String>{
          'session-archived-child-99': '修复手机端输入卡顿',
        };
        final zh = AppStrings.forLocale(const Locale('zh'));

        // Tier 1: archived child session no longer in live sessions list.
        expect(
          sessionNameFor(
            'session-archived-child-99',
            const [],
            strings: zh,
            titleCache: cache,
          ),
          '修复手机端输入卡顿',
        );

        // Tier 2: botRoster partner main session & botId.
        expect(
          sessionNameFor(
            'session-builder-main',
            const [],
            strings: zh,
            roster: roster,
          ),
          'kode builder',
        );
        expect(
          sessionNameFor('bot-gm', const [], strings: zh, roster: roster),
          'GameMaster',
        );

        // Tier 2: PA & system notices.
        expect(
          sessionNameFor(
            'kode:notice:pa-digest',
            const [],
            strings: zh,
            paName: '小助理',
          ),
          '小助理',
        );
        expect(
          sessionNameFor('kode:notice:worktree', const [], strings: zh),
          'Worktree 提醒',
        );
        expect(
          sessionNameFor(
            'kode:notice:worktree',
            const [],
            strings: AppStrings.english,
          ),
          'Worktree Notice',
        );
        expect(
          sessionNameFor(
            'kode:notice:watch:nightly-build',
            const [],
            strings: zh,
          ),
          '关注 · nightly build',
        );

        // Tier 3: Kode message envelope title extraction.
        expect(
          sessionNameFor(
            'session-orphan-1',
            const [],
            strings: zh,
            relay: const {
              'from_session': 'session-orphan-1',
              'content':
                  '[Kode message title: "汇报：Feat-Fix Mobile Typing And Names"]\n状态：完成',
            },
          ),
          'Feat-Fix Mobile Typing And Names',
        );
        expect(
          sessionNameFor(
            'session-orphan-2',
            const [],
            strings: zh,
            relay: const {
              'from_session': 'session-orphan-2',
              'content': '执行它的会话「重构移动端构建链」已经完成验证。',
            },
          ),
          '重构移动端构建链',
        );

        // Tier 4: Orphan session with zero metadata uses compact short label,
        // never "Session name unavailable".
        final fallback = sessionNameFor(
          'session-079ab8d8-c0c3-40e5-9f28-f22b6653d341',
          const [],
          strings: AppStrings.english,
        );
        expect(fallback, 'Session #079ab8');
        expect(fallback, isNot(contains('unavailable')));
      },
    );

    testWidgets(
      'RelayMessageCard resolves archived child, botRoster, notices, and envelopes via providers',
      (tester) async {
        final archivedChild = SessionDto(
          id: 99,
          backendKey: 'dsh',
          title: '归档子会话·音视频修复',
          model: 'claude',
          status: 'idle',
          sessionUuid: 'session-archived-99',
          tokens: TokensDto(),
        );
        final sessionsNotifier = _MutableSessionsNotifier([archivedChild]);
        final container = ProviderContainer(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
            sessionsProvider.overrideWith(() => sessionsNotifier),
            botRosterProvider.overrideWith(
              (ref) async => const BotRoster(
                bots: [BotRosterEntry(id: 'bot-1', name: 'kode builder')],
                mainAliases: {
                  'bot-1': ['session-bot-1-main'],
                },
              ),
            ),
            paIdentityProvider.overrideWithValue((
              name: 'Kira',
              avatar: null,
              avatarImage: null,
              backgroundImage: null,
              backgroundEnabled: false,
              sopRulesCount: 0,
            )),
          ],
        );
        addTearDown(container.dispose);

        // Seed the title cache while the child session is live, then archive it.
        await container.read(sessionsProvider.future);
        container.read(sessionTitleCacheProvider);
        sessionsNotifier.emit(const []);

        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              theme: KillLaTheme.dark(),
              locale: const Locale('zh'),
              supportedLocales: const [Locale('zh'), Locale('en')],
              localizationsDelegates: GlobalMaterialLocalizations.delegates,
              home: const Scaffold(
                body: SingleChildScrollView(
                  child: Column(
                    children: [
                      RelayMessageCard(
                        relay: {
                          'from_session': 'session-archived-99',
                          'content': '子会话已归档并完成汇报。',
                        },
                        currentTitle: 'Kira',
                        isPaSession: true,
                        sessions: [],
                      ),
                      RelayMessageCard(
                        relay: {
                          'from_session': 'session-bot-1-main',
                          'content': '伙伴主会话发来进度同步。',
                        },
                        currentTitle: 'Kira',
                        isPaSession: true,
                        sessions: [],
                      ),
                      RelayMessageCard(
                        relay: {
                          'from_session': 'kode:notice:worktree',
                          'content': 'Worktree 分支已准备好合并。',
                        },
                        currentTitle: 'Kira',
                        isPaSession: true,
                        sessions: [],
                      ),
                      RelayMessageCard(
                        relay: {
                          'from_session': 'session-envelope-only',
                          'content':
                              '[Kode message title: "汇报：iOS 渲染自检"]\n全部通过。',
                        },
                        currentTitle: 'Kira',
                        isPaSession: true,
                        sessions: [],
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(find.text('归档子会话·音视频修复'), findsOneWidget);
        expect(find.text('kode builder'), findsOneWidget);
        expect(find.text('Worktree 提醒'), findsOneWidget);
        expect(find.text('iOS 渲染自检'), findsOneWidget);
        expect(find.textContaining('Session name unav'), findsNothing);
        expect(find.text('会话名称不可用'), findsNothing);
      },
    );

    testWidgets(
      'renders 390x844 @2x light and dark relay cards without overflow or unavailable labels',
      (tester) async {
        const outDir = String.fromEnvironment('KODE_RENDER_OUT');
        const fontPath = String.fromEnvironment('GLASS_FONT_PATH');
        const iconFontPath = String.fromEnvironment('GLASS_ICON_FONT_PATH');

        if (outDir.isNotEmpty && fontPath.isNotEmpty) {
          await tester.runAsync(() async {
            await Directory(outDir).create(recursive: true);
            final fontBytes = ByteData.sublistView(
              await File(fontPath).readAsBytes(),
            );
            for (final family in [
              'Roboto',
              'Ahem',
              '.SF Pro Text',
              '.SF Pro Display',
              'Menlo',
            ]) {
              await (FontLoader(
                family,
              )..addFont(Future.value(fontBytes))).load();
            }
            if (iconFontPath.isNotEmpty) {
              final iconBytes = ByteData.sublistView(
                await File(iconFontPath).readAsBytes(),
              );
              await (FontLoader(
                'MaterialIcons',
              )..addFont(Future.value(iconBytes))).load();
            }
          });
        }

        tester.view.physicalSize = const Size(780, 1688);
        tester.view.devicePixelRatio = 2.0;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final archivedChild = SessionDto(
          id: 99,
          backendKey: 'dsh',
          title: '归档子会话·音视频修复',
          model: 'claude',
          status: 'idle',
          sessionUuid: 'session-archived-99',
          tokens: TokensDto(),
        );
        final sessionsNotifier = _MutableSessionsNotifier([archivedChild]);
        final container = ProviderContainer(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
            sessionsProvider.overrideWith(() => sessionsNotifier),
            botRosterProvider.overrideWith(
              (ref) async => const BotRoster(
                bots: [
                  BotRosterEntry(id: 'bot-1', name: 'kode builder'),
                  BotRosterEntry(id: 'bot-2', name: 'GameMaster'),
                ],
                mainAliases: {
                  'bot-1': ['session-bot-1-main'],
                  'bot-2': ['session-bot-2-main'],
                },
              ),
            ),
            paIdentityProvider.overrideWithValue((
              name: 'Kira',
              avatar: null,
              avatarImage: null,
              backgroundImage: null,
              backgroundEnabled: false,
              sopRulesCount: 0,
            )),
          ],
        );
        addTearDown(container.dispose);

        await container.read(sessionsProvider.future);
        container.read(sessionTitleCacheProvider);
        sessionsNotifier.emit(const []);

        for (final mode in [
          (name: '01-relay-names-light', theme: KillLaTheme.light()),
          (name: '02-relay-names-dark', theme: KillLaTheme.dark()),
        ]) {
          final boundaryKey = GlobalKey();
          await tester.pumpWidget(
            UncontrolledProviderScope(
              container: container,
              child: RepaintBoundary(
                key: boundaryKey,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: mode.theme,
                  locale: const Locale('zh'),
                  supportedLocales: const [Locale('zh'), Locale('en')],
                  localizationsDelegates: GlobalMaterialLocalizations.delegates,
                  home: const GlassScaffold(
                    body: SafeArea(
                      child: SingleChildScrollView(
                        padding: EdgeInsets.fromLTRB(16, 12, 16, 20),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              '跨会话消息与通知 · 名称解析验收',
                              style: TextStyle(
                                fontSize: 17,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                            SizedBox(height: 8),
                            RelayMessageCard(
                              relay: {
                                'from_session': 'session-archived-99',
                                'content': '子会话已完成归档，历史标题仍从缓存命中展示。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735689600000,
                            ),
                            RelayMessageCard(
                              relay: {
                                'from_session': 'session-bot-1-main',
                                'content': '伙伴主会话（botRoster）完成验证并同步进度。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735689900000,
                            ),
                            RelayMessageCard(
                              relay: {
                                'from_session': 'kode:notice:worktree',
                                'content': '独立 worktree 分支已提交并等待合入。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735690200000,
                            ),
                            RelayMessageCard(
                              relay: {
                                'from_session': 'kode:notice:watch:nightly-ci',
                                'content': '定时关注检查完成：全部单测通过。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735690500000,
                            ),
                            RelayMessageCard(
                              relay: {
                                'from_session': 'session-envelope-only',
                                'content':
                                    '[Kode message title: "汇报：iOS 渲染自检"]\n已完成 390×844 @2x 真渲染核验。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735690800000,
                            ),
                            SessionToolCard(
                              payload: {
                                'status': 'ok',
                                'output_preview':
                                    '{"message":{"status":"accepted"}}',
                                'relay_tool': {
                                  'op': 'send',
                                  'session_id': 'session-bot-2-main',
                                  'content': '请协助复核本轮移动端发布清单。',
                                },
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                            ),
                            RelayMessageCard(
                              relay: {
                                'from_session':
                                    'session-079ab8d8-c0c3-40e5-9f28-f22b6653d341',
                                'content': '极端孤儿会话使用紧凑短标识兜底，不出现截断长句。',
                              },
                              currentTitle: 'Kira',
                              isPaSession: true,
                              sessions: [],
                              timestamp: 1735691100000,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();

          expect(tester.takeException(), isNull);
          expect(find.text('归档子会话·音视频修复'), findsOneWidget);
          expect(find.text('kode builder'), findsOneWidget);
          expect(find.text('GameMaster'), findsOneWidget);
          expect(find.text('Worktree 提醒'), findsOneWidget);
          expect(find.text('关注 · nightly ci'), findsOneWidget);
          expect(find.text('iOS 渲染自检'), findsOneWidget);
          expect(find.text('会话 #079ab8'), findsOneWidget);
          expect(find.textContaining('Session name unav'), findsNothing);
          expect(find.text('会话名称不可用'), findsNothing);

          if (outDir.isNotEmpty) {
            await tester.runAsync(() async {
              final boundary =
                  boundaryKey.currentContext!.findRenderObject()!
                      as RenderRepaintBoundary;
              final image = await boundary.toImage(pixelRatio: 2.0);
              final data = await image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              await File(
                '$outDir/${mode.name}.png',
              ).writeAsBytes(data!.buffer.asUint8List());
              image.dispose();
            });
          }
        }
      },
    );
  });

  group('Wave 3: PA zero-polling WS subscriptions & delegation audit UI', () {
    test(
      'PaChatNotifier and PaRevisionsNotifier run zero periodic timers and refresh on WS events',
      () async {
        final api = _StubApi()
          ..paStateResponse = _paState(pendingProposalsCount: 0)
          ..paRevisionsResponse = [
            PaRevisionRecord.fromJson({
              'revision_id': 'rev-1',
              'kind': 'partner_delegation',
              'scope_key': 'bot:builder',
              'version': 1,
              'lifecycle': 'validated',
              'target_bot_name': 'kode builder',
              'prior_value': {'role': '仅做代码审查'},
              'payload': {'role': '全权负责 Flutter 移动端修复与构建'},
            }),
          ];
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

        await container.read(paStateProvider.future);
        await container.read(paRevisionsProvider.future);
        container.read(paChatProvider);
        expect(api.getPaStateCalls, 1);
        expect(api.listPaRevisionsCalls, 1);

        // Idle wait produces zero background polling calls.
        await Future<void>.delayed(const Duration(milliseconds: 120));
        expect(api.getPaStateCalls, 1);
        expect(api.listPaRevisionsCalls, 1);

        // pa.revision event refreshes both revisions and PA state.
        api.paRevisionsResponse = [
          ...api.paRevisionsResponse,
          PaRevisionRecord.fromJson({
            'revision_id': 'rev-2',
            'kind': 'mind_bootstrap',
            'scope_key': 'pa:mind',
            'version': 2,
            'lifecycle': 'validated',
            'payload': {'title': '沉淀移动端性能验收标准'},
          }),
        ];
        events.add(
          Envelope(
            schemaVersion: 1,
            protocolVersion: 'kode.json/v1',
            sessionId: 0,
            type: 'pa.revision',
            ts: 100,
            payload: const {},
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 30));
        expect(api.listPaRevisionsCalls, 2);
        expect(api.getPaStateCalls, 2);
        expect(
          container.read(paRevisionsProvider).valueOrNull?.data?.length,
          2,
        );

        // pa.updated event also triggers real-time refresh.
        events.add(
          Envelope(
            schemaVersion: 1,
            protocolVersion: 'kode.json/v1',
            sessionId: 0,
            type: 'pa.updated',
            ts: 101,
            payload: const {},
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 30));
        expect(api.listPaRevisionsCalls, 3);
        expect(api.getPaStateCalls, 3);
      },
    );

    test(
      'PaRevisionRecord parses prior_value/before_snapshot and bilingual category labels',
      () {
        final zh = AppStrings.forLocale(const Locale('zh'));
        const en = AppStrings.english;
        expect(zh.paProposalCategoryLabel('partner_delegation'), '伙伴委派更新');
        expect(en.paProposalCategoryLabel('delegation_role'), 'Partner Delegation');
        expect(zh.paProposalCategoryLabel('mind_bootstrap'), '替身心智沉淀');
        expect(en.paProposalCategoryLabel('mind_distill'), 'Alter-Ego Mind Sync');

        final rec = PaRevisionRecord.fromJson({
          'revision_id': 'rev-del-1',
          'kind': 'partner_delegation',
          'scope_key': 'bot:kode-builder',
          'version': 4,
          'lifecycle': 'validated',
          'before_snapshot': {'role': '仅处理后端脚本'},
          'payload': {
            'title': '扩展移动端自动化验收委派',
            'target_bot_id': 'bot_builder',
            'target_bot_name': 'kode builder',
            'role': '负责移动端修复、真渲染验收与真机构建',
          },
        });
        expect(rec.isPartnerDelegation, isTrue);
        expect(rec.targetBotId, 'bot_builder');
        expect(rec.targetBotName, 'kode builder');
        expect(rec.priorValue?['role'], '仅处理后端脚本');
      },
    );

    testWidgets(
      'PaRevisionCard renders partner_delegation before/after audit diff, supports revert, and exports 390x844 @2x dark render',
      (tester) async {
        const outDir = String.fromEnvironment('KODE_RENDER_OUT');
        const fontPath = String.fromEnvironment('GLASS_FONT_PATH');
        const iconFontPath = String.fromEnvironment('GLASS_ICON_FONT_PATH');

        if (outDir.isNotEmpty && fontPath.isNotEmpty) {
          await tester.runAsync(() async {
            await Directory(outDir).create(recursive: true);
            final fontBytes = ByteData.sublistView(
              await File(fontPath).readAsBytes(),
            );
            for (final family in [
              'Roboto',
              'Ahem',
              '.SF Pro Text',
              '.SF Pro Display',
              'Menlo',
            ]) {
              await (FontLoader(
                family,
              )..addFont(Future.value(fontBytes))).load();
            }
            if (iconFontPath.isNotEmpty) {
              final iconBytes = ByteData.sublistView(
                await File(iconFontPath).readAsBytes(),
              );
              await (FontLoader(
                'MaterialIcons',
              )..addFont(Future.value(iconBytes))).load();
            }
          });
        }

        tester.view.physicalSize = const Size(780, 1688);
        tester.view.devicePixelRatio = 2.0;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        var revertedId = '';
        final delegationRevision = PaRevisionRecord.fromJson({
          'revision_id': 'rev-del-9',
          'kind': 'partner_delegation',
          'scope_key': 'bot:kode-builder',
          'version': 5,
          'lifecycle': 'validated',
          'target_bot_name': 'kode builder',
          'prior_value': {
            'role': '仅负责桌面端桥接与单测修复',
            'scope': 'kode/crates',
          },
          'payload': {
            'title': '委派移动端体验修复与 2x 真渲染验收',
            'role': '负责移动端 Flutter 修复、事件流订阅与 390×844 验收',
            'scope': 'kode/apps/mobile',
          },
        });
        final mindRevision = PaRevisionRecord.fromJson({
          'revision_id': 'rev-mind-3',
          'kind': 'mind_bootstrap',
          'scope_key': 'pa:mind',
          'version': 2,
          'lifecycle': 'validated',
          'payload': {
            'title': '沉淀「零轮询事件流 + 移动端零卡顿」工程标准',
          },
        });

        final boundaryKey = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: boundaryKey,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: KillLaTheme.dark(),
              locale: const Locale('zh'),
              supportedLocales: const [Locale('zh'), Locale('en')],
              localizationsDelegates: GlobalMaterialLocalizations.delegates,
              home: GlassScaffold(
                body: SafeArea(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(16, 14, 16, 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Text(
                          'PA 进化与委派审计 · 修订记录',
                          style: TextStyle(
                            fontSize: 17,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(height: 12),
                        PaRevisionCard(
                          revision: delegationRevision,
                          reverting: false,
                          onRevert: () => revertedId = delegationRevision.revisionId,
                        ),
                        const SizedBox(height: 12),
                        PaRevisionCard(
                          revision: mindRevision,
                          reverting: false,
                          onRevert: () => revertedId = mindRevision.revisionId,
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(tester.takeException(), isNull);
        expect(find.textContaining('伙伴委派更新'), findsOneWidget);
        expect(find.textContaining('替身心智沉淀'), findsOneWidget);
        expect(find.text('kode builder'), findsOneWidget);
        expect(find.text('免批自动生效 · 审计记录'), findsOneWidget);
        expect(find.text('变更前'), findsOneWidget);
        expect(find.text('变更后'), findsOneWidget);
        expect(find.textContaining('仅负责桌面端桥接与单测修复'), findsOneWidget);
        expect(find.textContaining('负责移动端 Flutter 修复'), findsOneWidget);

        if (outDir.isNotEmpty) {
          await tester.runAsync(() async {
            final boundary =
                boundaryKey.currentContext!.findRenderObject()!
                    as RenderRepaintBoundary;
            final image = await boundary.toImage(pixelRatio: 2.0);
            final data = await image.toByteData(
              format: ui.ImageByteFormat.png,
            );
            await File(
              '$outDir/03-pa-delegation-revision-dark.png',
            ).writeAsBytes(data!.buffer.asUint8List());
            image.dispose();
          });
        }

        // Verify one-click revert works.
        await tester.tap(find.byKey(const ValueKey('pa-revision-revert-rev-del-9')));
        await tester.pump();
        expect(revertedId, 'rev-del-9');
      },
    );
  });
}
