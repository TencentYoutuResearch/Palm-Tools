import 'dart:async';
import 'dart:io';
import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/memory.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/protocol/session_setup.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/composer_attachments.dart';
import 'package:kode_mobile/src/ui/sessions/new_session_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_appearance.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_workspace.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test',
  deviceId: 'desktop-1',
  deviceName: 'Office desktop',
);

class _Api extends ApiClient {
  _Api({this.sessionResponse}) : super(_endpoint);
  final Future<List<SessionDto>>? Function()? sessionResponse;
  final historyRequests = <int>[];
  final attachmentResult = Completer<String>();
  final attachmentCancels = <CancelToken>[];
  int listRequests = 0;

  @override
  Future<String> uploadAttachment(
    File file, {
    int? privateId,
    required String name,
    void Function(double progress)? onProgress,
    CancelToken? cancelToken,
  }) {
    attachmentCancels.add(cancelToken!);
    onProgress?.call(.5);
    return attachmentResult.future;
  }

  final events = StreamController<Envelope>();

  @override
  Future<BackendCatalogue> listBackends() async =>
      const BackendCatalogue([], null);

  @override
  Future<List<MemoryItem>> listPendingMemories() async => const [];

  @override
  Future<BotRoster> getBotRoster() async => BotRoster.empty;

  @override
  Future<List<SessionDto>> listSessions() async {
    listRequests++;
    final response = sessionResponse?.call();
    if (response != null) return response;
    return [
      for (final id in [1, 2])
        SessionDto(
          id: id,
          backendKey: 'codex',
          title: 'Session $id',
          model: '',
          status: 'idle',
          cwd: '/work/app',
          tokens: TokensDto(),
        ),
    ];
  }

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async {
    historyRequests.add(id);
    return [];
  }
}

final _input = find.byKey(const ValueKey('session-composer-input'));
final _attach = find.byKey(const ValueKey('session-composer-attach'));
Finder _row(int id) => find.byKey(ValueKey('session-$id'));

Future<(GoRouter, _Api)> _mount(
  WidgetTester tester, {
  String path = '/sessions',
  required double width,
  double height = 840,
  List<DisplayFeature> displayFeatures = const [],
  Endpoint? endpoint,
  bool paired = true,
  bool settle = true,
  double textScale = 1,
  Future<List<SessionDto>>? Function()? sessionResponse,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = Size(width, height);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final router = GoRouter(
    initialLocation: path,
    routes: [sessionWorkspaceRoute()],
  );
  addTearDown(router.dispose);
  final api = _Api(sessionResponse: sessionResponse);
  addTearDown(api.events.close);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        endpointProvider.overrideWith(
          (_) => paired ? (endpoint ?? _endpoint) : null,
        ),
        apiClientProvider.overrideWithValue(paired ? api : null),
        wsClientProvider.overrideWithValue(null),
        eventStreamProvider.overrideWith((_) => api.events.stream),
      ],
      child: MaterialApp.router(
        routerConfig: router,
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            displayFeatures: displayFeatures,
            textScaler: TextScaler.linear(textScale),
          ),
          child: child!,
        ),
      ),
    ),
  );
  if (settle) {
    await tester.pumpAndSettle();
  } else {
    await tester.pump();
  }
  return (router, api);
}

void main() {
  testWidgets('compact list pushes detail and system Back restores the list', (
    tester,
  ) async {
    final (_, api) = await _mount(tester, width: 390);
    expect(api.listRequests, 1);
    expect(_row(1), findsOneWidget);
    expect(find.byType(SessionDetailScreen), findsNothing);
    await tester.tap(_row(1));
    await tester.pumpAndSettle();
    expect(_row(1), findsNothing);
    expect(_input, findsOneWidget);
    expect(_attach, findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(_row(1), findsOneWidget);
    expect(_input, findsNothing);
    expect(api.listRequests, 2);
  });

  testWidgets('Fold18-width selection stays beside list and does not stack', (
    tester,
  ) async {
    final (router, api) = await _mount(tester, width: 608);
    expect(find.text('Select a session'), findsOneWidget);
    await tester.tap(_row(1));
    await tester.pumpAndSettle();
    expect(find.byType(SessionDetailScreen), findsOneWidget);
    expect(_row(1), findsOneWidget);
    expect(
      tester.getRect(_row(1)).right,
      lessThan(tester.getRect(_input).left),
    );
    expect(tester.getSize(_row(1)).width, lessThan(190));
    await tester.tap(_row(2));
    await tester.pumpAndSettle();
    expect(api.historyRequests, [1, 2]);
    expect(router.routerDelegate.currentConfiguration.uri.path, '/sessions/2');
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(router.routerDelegate.currentConfiguration.uri.path, '/sessions');
    expect(find.text('Select a session'), findsOneWidget);
  });

  testWidgets(
    'deep link keeps the same detail state, draft, focus and plus on resize',
    (tester) async {
      final (router, api) = await _mount(
        tester,
        path: '/sessions/1',
        width: 608,
      );
      final state = tester.state(find.byType(SessionDetailScreen));
      await tester.enterText(_input, 'unfinished draft');
      await tester.pumpAndSettle();
      final field = tester.widget<TextField>(_input);
      expect(field.focusNode!.hasFocus, isTrue);
      for (final width in [375.0, 900.0, 608.0]) {
        tester.view.physicalSize = Size(width, 840);
        await tester.pumpAndSettle();
        expect(tester.state(find.byType(SessionDetailScreen)), same(state));
        expect(
          tester.widget<TextField>(_input).controller,
          same(field.controller),
        );
        expect(field.controller!.text, 'unfinished draft');
        expect(field.focusNode!.hasFocus, isTrue);
        expect(_attach, findsOneWidget);
        expect(_row(1), width < 600 ? findsNothing : findsOneWidget);
        expect(
          router.routerDelegate.currentConfiguration.uri.path,
          '/sessions/1',
        );
        expect(tester.takeException(), isNull);
      }
      expect(api.historyRequests, [1]);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(router.routerDelegate.currentConfiguration.uri.path, '/sessions');
    },
  );

  testWidgets(
    'real hinge separates input and list without painting beneath it',
    (tester) async {
      await _mount(
        tester,
        path: '/sessions/1',
        width: 608,
        displayFeatures: const [
          DisplayFeature(
            bounds: Rect.fromLTRB(300, 0, 308, 840),
            type: DisplayFeatureType.hinge,
            state: DisplayFeatureState.unknown,
          ),
        ],
      );
      expect(tester.getRect(_row(1)).right, lessThanOrEqualTo(300));
      expect(tester.getRect(_input).left, greaterThanOrEqualTo(308));
      await tester.enterText(_input, 'hinge draft');
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('short outer display stays compact even when rotated', (
    tester,
  ) async {
    await _mount(tester, path: '/sessions/1', width: 860, height: 390);
    expect(_input, findsOneWidget);
    expect(_row(1), findsNothing);
    expect(tester.getSize(find.byType(SessionDetailScreen)).width, 860);
  });

  testWidgets(
    'New session remains a full route, then returns to the same detail',
    (tester) async {
      final (router, api) = await _mount(
        tester,
        path: '/sessions/1',
        width: 608,
      );
      final detail = tester.state(find.byType(SessionDetailScreen));
      await tester.tap(find.byTooltip('Session actions'));
      await tester.pumpAndSettle();
      expect(find.text('Bot tasks'), findsOneWidget);
      expect(find.text('Memory'), findsOneWidget);
      await tester.tap(find.text('New session'));
      await tester.pumpAndSettle();
      expect(find.byType(NewSessionScreen), findsOneWidget);
      expect(_input, findsNothing);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/sessions/1',
      );
      expect(tester.state(find.byType(SessionDetailScreen)), same(detail));
      expect(api.historyRequests, [1]);
    },
  );

  testWidgets('a live message reaches the same conversation after folding', (
    tester,
  ) async {
    final (_, api) = await _mount(tester, path: '/sessions/1', width: 608);
    final detail = tester.state(find.byType(SessionDetailScreen));
    tester.view.physicalSize = const Size(390, 840);
    await tester.pumpAndSettle();
    api.events.add(
      Envelope.fromJson({
        'type': 'message',
        'session_id': 1,
        'ts': 100,
        'payload': {
          'id': 'fake-event-1',
          'role': 'user',
          'text': 'foldable message',
        },
      }),
    );
    await tester.pumpAndSettle();
    expect(find.text('foldable message'), findsOneWidget);
    tester.view.physicalSize = const Size(608, 840);
    await tester.pumpAndSettle();
    expect(tester.state(find.byType(SessionDetailScreen)), same(detail));
    expect(find.text('foldable message'), findsOneWidget);
    expect(api.historyRequests, [1]);
  });

  testWidgets('a staged upload continues without restart after resize', (
    tester,
  ) async {
    final sandbox = Directory.systemTemp.createTempSync('kode-foldable-test.');
    final source = File('${sandbox.path}/draft.txt')
      ..writeAsStringSync('a test attachment');
    addTearDown(() {
      try {
        sandbox.deleteSync(recursive: true);
      } on PathNotFoundException {
        // Attachment preview cleanup can finish while this test tears down.
      }
    });
    const pathProvider = MethodChannel('plugins.flutter.io/path_provider');
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(pathProvider, (_) async => sandbox.path);
    addTearDown(() => messenger.setMockMethodCallHandler(pathProvider, null));

    final (_, api) = await _mount(tester, path: '/sessions/1', width: 608);
    ComposerAttachments state() => tester
        .widget<ComposerAttachmentStrip>(find.byType(ComposerAttachmentStrip))
        .attachments;

    final uploads = state();
    await tester.runAsync(
      () => uploads.addAll([(path: source.path, name: 'draft.txt')]),
    );
    await tester.pump(const Duration(milliseconds: 200));
    expect(uploads.items.single.status, ComposerAttachmentStatus.uploading);
    expect(api.attachmentCancels, hasLength(1));
    final observer = api.attachmentCancels.single;

    tester.view.physicalSize = const Size(390, 840);
    await tester.pump(const Duration(milliseconds: 200));
    expect(state(), same(uploads));
    expect(observer.isCancelled, isFalse);
    expect(uploads.items.single.progress, .5);

    tester.view.physicalSize = const Size(608, 840);
    api.attachmentResult.complete('/fake/attachment/draft.txt');
    await tester.pumpAndSettle();
    expect(state(), same(uploads));
    expect(uploads.items.single.status, ComposerAttachmentStatus.ready);
    expect(api.attachmentCancels, hasLength(1));
  });

  testWidgets('wide device title is compact but exposes the full name', (
    tester,
  ) async {
    const name = 'Design office desktop with a long name';
    final endpoint = Endpoint(
      serverUrl: 'https://sync.example.com',
      token: 'test',
      deviceId: 'desktop-1',
      deviceName: name,
    );
    final semantics = tester.ensureSemantics();

    await _mount(tester, width: 608, endpoint: endpoint, textScale: 2);
    final nameWidget = tester.widget<Text>(find.text(name));
    expect(nameWidget.style?.fontSize, 15);
    expect(nameWidget.style?.fontWeight, FontWeight.w600);
    expect(nameWidget.maxLines, 1);
    expect(nameWidget.overflow, TextOverflow.ellipsis);
    expect(find.bySemanticsLabel('Choose desktop: $name'), findsOneWidget);
    expect(find.text('Select a session'), findsOneWidget);
    expect(find.textContaining('Choose a session from'), findsNothing);
    expect(tester.takeException(), isNull);
    semantics.dispose();
  });

  testWidgets('first empty result shows one actionable New session button', (
    tester,
  ) async {
    await _mount(tester, width: 608, sessionResponse: () async => []);
    expect(find.text('No sessions yet'), findsOneWidget);
    expect(find.text('Select a session'), findsNothing);
    expect(find.text('New session'), findsOneWidget);
    await tester.tap(find.text('New session'));
    await tester.pumpAndSettle();
    expect(find.byType(NewSessionScreen), findsOneWidget);
  });

  testWidgets('pending and failed results cannot present an empty list', (
    tester,
  ) async {
    final response = Completer<List<SessionDto>>();
    await _mount(
      tester,
      width: 608,
      settle: false,
      sessionResponse: () => response.future,
    );
    expect(find.text('Loading sessions'), findsOneWidget);
    expect(find.text('No sessions yet'), findsNothing);
    response.completeError(StateError('fixture offline'));
    await tester.pumpAndSettle();
    expect(find.text('Sessions unavailable'), findsOneWidget);
    expect(find.text('No sessions yet'), findsNothing);
    expect(find.text('New session'), findsNothing);
  });

  testWidgets('no desktop cannot create a session', (tester) async {
    await _mount(tester, width: 608, paired: false);
    expect(find.text('No desktop selected'), findsOneWidget);
    expect(find.text('No sessions yet'), findsNothing);
    expect(find.text('New session'), findsNothing);
  });

  testWidgets('workspace route forwards cwd query to NewSessionScreen', (
    tester,
  ) async {
    await _mount(
      tester,
      path: '/sessions/new?cwd=%2Fwork%2Fapp',
      width: 608,
    );
    final screen = tester.widget<NewSessionScreen>(
      find.byType(NewSessionScreen),
    );
    expect(screen.initialCwd, '/work/app');
  });

  testWidgets('bot cards adapt to compact split pane and switch detail', (
    tester,
  ) async {
    final (router, api) = await _mount(
      tester,
      width: 608,
      sessionResponse: () async => [
        SessionDto(
          id: 10,
          backendKey: 'claude',
          title: 'Fox Main',
          model: 'claude-sonnet',
          status: 'idle',
          cwd: '/work/bots/fox',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botTagline: '随行研发伙伴',
          botKind: 'main',
        ),
        SessionDto(
          id: 1,
          backendKey: 'codex',
          title: 'Session 1',
          model: '',
          status: 'idle',
          cwd: '/work/app',
          tokens: TokensDto(),
        ),
      ],
    );
    final botCard = find.byKey(const ValueKey('bot-session-10'));
    expect(botCard, findsOneWidget);
    expect(tester.getSize(botCard).width, lessThan(190));
    final avatar = tester.widget<SessionStatusAvatar>(
      find.descendant(
        of: botCard,
        matching: find.byType(SessionStatusAvatar),
      ),
    );
    expect(avatar.size, 30);

    await tester.tap(botCard);
    await tester.pumpAndSettle();
    expect(router.routerDelegate.currentConfiguration.uri.path, '/sessions/10');
    expect(
      tester.getRect(botCard).right,
      lessThan(tester.getRect(_input).left),
    );

    await tester.tap(_row(1));
    await tester.pumpAndSettle();
    expect(router.routerDelegate.currentConfiguration.uri.path, '/sessions/1');
    expect(api.historyRequests, [10, 1]);
  });
}
