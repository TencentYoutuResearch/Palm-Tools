import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/sessions/session_appearance.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/pa/pa_cockpit_screen.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://relay.example.com',
  token: 'test',
  deviceId: 'mac-mini',
  deviceName: 'Mac Mini',
);

class _BotApi extends ApiClient {
  _BotApi(this._rows) : super(_endpoint);
  final List<SessionDto> _rows;

  @override
  Future<Map<String, dynamic>> getActivity({bool completed = false}) async => {
    'summary': {'action_count': 1},
    'items': [
      {
        'id': 'proposal',
        'entity_key': 'proposal:fox',
        'kind': 'proposal',
        'title': 'Improve the partner home',
        'excerpt': '',
        'data': {'bot': 'fox', 'local': true},
        'actions': ['approve_once', 'reject', 'draft_worktree', 'trust_category_l3', 'ignore_demote'],
      },
    ],
  };

  @override
  Future<List<SessionDto>> listSessions() async => _rows;

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => const [];

  @override
  Future<SessionDto> getSession(int id) async =>
      _rows.firstWhere((row) => row.id == id);

  @override
  Future<BotBoard> getBotBoard() async => const BotBoard(
    tasks: [
      BotTask(
        id: 'proposal',
        bot: 'fox',
        title: 'Improve the partner home',
        kind: BotTaskKind.proposal,
        status: BotTaskStatus.needsUser,
      ),
    ],
  );
}

void main() {
  test('SessionDto parses bot identity and synced artwork refs', () {
    final dto = SessionDto.fromJson({
      'id': 42,
      'backend_key': 'claude',
      'title': 'Fox Main',
      'model': 'claude-sonnet',
      'status': 'idle',
      'cwd': '/Users/me/.kode/plugins/bots/fox',
      'tokens': {'total': 0},
      'bot_id': 'fox',
      'bot_name': '小狐狸',
      'bot_tagline': '随行研发伙伴',
      'bot_kind': 'main',
      'avatar_id': 'gallery/fox',
      'banner': 'preset:blurple',
      'avatar_image': {
        'id': '0123456789abcdef0123456789abcdef',
        'mime': 'image/png',
        'size': 1234,
      },
      'background_image': {
        'id': 'fedcba9876543210fedcba9876543210',
        'mime': 'image/webp',
        'size': 5678,
      },
    });

    expect(dto.isBot, isTrue);
    expect(dto.botId, 'fox');
    expect(dto.botName, '小狐狸');
    expect(dto.botTagline, '随行研发伙伴');
    expect(dto.botKind, 'main');
    expect(dto.avatarId, 'gallery/fox');
    expect(dto.banner, 'preset:blurple');
    expect(dto.avatarImage?.id, '0123456789abcdef0123456789abcdef');
    expect(dto.backgroundImage?.mime, 'image/webp');
    expect(dto.copyWith(status: 'busy').botName, '小狐狸');
  });

  test('resolveBannerGradient handles presets, hex colors, and none', () {
    for (final id in [
      'blurple',
      'aurora',
      'cyber',
      'sunset',
      'forest',
      'sakura',
      'ocean',
      'amber',
    ]) {
      expect(resolveBannerGradient('preset:$id'), isNotNull, reason: id);
    }
    expect(resolveBannerGradient('color:#4f46e5'), isNotNull);
    expect(resolveBannerGradient('none'), isNull);
    expect(resolveBannerGradient('auto'), isNull);
    expect(resolveBannerGradient(null), isNull);
  });

  testWidgets(
    'SessionsScreen separates bot section from workspace groups without duplicating adopted/subtask rows',
    (tester) async {
      final api = _BotApi([
        SessionDto(
          id: 5,
          backendKey: 'claude',
          title: 'Fox Main',
          model: 'claude-sonnet',
          status: 'idle',
          cwd: '/work/bots/fox',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botKind: 'main',
        ),
        SessionDto(
          id: 1,
          backendKey: 'claude',
          title: 'Fox Adopted Task',
          model: 'claude-sonnet',
          status: 'idle',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botTagline: '随行研发伙伴',
          botKind: 'adopted',
          banner: 'preset:aurora',
        ),
        SessionDto(
          id: 3,
          backendKey: 'claude',
          title: 'Fox Subtask',
          model: 'claude-sonnet',
          status: 'busy',
          cwd: '/Users/me/.kode/plugins/bots/fox/sub',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botTagline: '随行研发伙伴',
          botKind: 'subtask',
          parentSessionId: 5,
        ),
        SessionDto(
          id: 4,
          backendKey: 'codex',
          title: 'Linked helper outside bot home',
          model: 'gpt-5',
          status: 'idle',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
          parentSessionId: 3,
        ),
        SessionDto(
          id: 2,
          backendKey: 'codex',
          title: 'Refactor auth',
          model: 'gpt-5',
          status: 'busy',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
        ),
        SessionDto(
          id: 6,
          backendKey: 'codex',
          title: 'Auth token cleanup',
          model: 'gpt-5',
          status: 'idle',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
          parentSessionId: 2,
          childKind: 'subtask',
        ),
      ]);

      final router = GoRouter(
        initialLocation: '/sessions',
        routes: [
          GoRoute(path: '/sessions', builder: (_, _) => const SessionsScreen()),
          GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
          GoRoute(
            path: '/sessions/:id',
            builder: (_, state) =>
                Scaffold(body: Text('Opened ${state.pathParameters['id']}')),
          ),
        ],
      );
      addTearDown(router.dispose);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(api),
            wsClientProvider.overrideWith((ref) => null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
          ],
          child: MaterialApp.router(
            theme: KillLaTheme.dark(),
            routerConfig: router,
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Bots'), findsOneWidget);
      expect(find.text('Workspaces'), findsOneWidget);
      expect(find.text('小狐狸'), findsOneWidget);
      expect(find.text('Improve the partner home'), findsOneWidget);
      expect(find.text('Refactor auth'), findsOneWidget);
      expect(find.text('palm-tools'), findsOneWidget);
      // Adopted/subtask bot sessions must NOT be duplicated in workspace groups
      expect(find.text('Fox Adopted Task'), findsNothing);
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('partners-card'))).dy,
        lessThan(tester.getTopLeft(find.text('Workspaces')).dy),
      );

      // Plan A removes the redundant partners-task-board link; tasks open via PA Hub.
      expect(find.byKey(const ValueKey('partners-task-board')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('pa-entry-card')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('pa-cockpit-segments')), findsOneWidget);
      expect(find.text('Approve Once'), findsOneWidget);
      await tester.tap(find.byIcon(Icons.more_horiz));
      await tester.pumpAndSettle();
      expect(find.text('Draft Worktree'), findsOneWidget);
      expect(find.text('Trust Category'), findsOneWidget);
      expect(find.text('Ignore'), findsOneWidget);
      Navigator.of(tester.element(find.text('Draft Worktree'))).pop();
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('pa-back-button')));
      await tester.pumpAndSettle();

      // Partner rows stay compact and do NOT render inline child session
      // foldouts; workspace sessions keep their parent/child tree intact.
      expect(find.byKey(const ValueKey('session-children-5')), findsNothing);
      expect(find.text('Fox Adopted Task'), findsNothing);
      expect(find.text('Fox Subtask'), findsNothing);
      expect(find.text('Linked helper outside bot home'), findsNothing);

      // Workspace child session tree still expands and opens normally.
      expect(find.text('Auth token cleanup'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('session-children-2')));
      await tester.pumpAndSettle();
      final workspaceChild = find.text('Auth token cleanup');
      expect(workspaceChild, findsOneWidget);
      await tester.ensureVisible(workspaceChild);
      await tester.tap(workspaceChild);
      await tester.pumpAndSettle();
      expect(find.text('Opened 6'), findsOneWidget);
    },
  );

  testWidgets(
    'Partner row renders SessionBackgroundLayer(compact: true) and detail suppresses orbs for custom wallpaper',
    (tester) async {
      final botWithBg = SessionDto(
        id: 15,
        backendKey: 'claude',
        title: 'Starlight Partner',
        model: 'claude-opus-4',
        status: 'idle',
        cwd: '/work/bots/starlight',
        tokens: TokensDto(),
        botId: 'starlight',
        botName: 'Starlight',
        botKind: 'main',
        banner: 'preset:aurora',
        backgroundImage: const SessionImageRef(
          id: 'fedcba9876543210fedcba9876543210',
          mime: 'image/webp',
          size: 4096,
        ),
      );
      final plainSession = SessionDto(
        id: 16,
        backendKey: 'claude',
        title: 'Plain Workspace Session',
        model: 'claude-sonnet',
        status: 'idle',
        cwd: '/work/plain',
        tokens: TokensDto(),
      );
      final api = _BotApi([botWithBg, plainSession]);

      // 1. SessionsScreen partner row renders SessionBackgroundLayer(compact: true)
      final listRouter = GoRouter(
        initialLocation: '/sessions',
        routes: [
          GoRoute(path: '/sessions', builder: (_, _) => const SessionsScreen()),
        ],
      );
      addTearDown(listRouter.dispose);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(api),
            wsClientProvider.overrideWith((ref) => null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
          ],
          child: MaterialApp.router(
            theme: KillLaTheme.dark(),
            routerConfig: listRouter,
          ),
        ),
      );
      await tester.pumpAndSettle();

      final compactLayerFinder = find.descendant(
        of: find.byKey(const ValueKey('partners-card')),
        matching: find.byType(SessionBackgroundLayer),
      );
      expect(compactLayerFinder, findsOneWidget);
      final compactLayer = tester.widget<SessionBackgroundLayer>(
        compactLayerFinder,
      );
      expect(compactLayer.compact, isTrue);
      expect(compactLayer.session?.id, 15);

      // 2. Detail screen with custom background keeps SessionBackgroundLayer
      //    and suppresses orbs on GlassScaffold.
      final detailRouter = GoRouter(
        initialLocation: '/sessions/15',
        routes: [
          GoRoute(
            path: '/sessions/:id',
            builder: (_, state) => SessionDetailScreen(
              sessionId: int.parse(state.pathParameters['id']!),
            ),
          ),
        ],
      );
      addTearDown(detailRouter.dispose);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(api),
            wsClientProvider.overrideWith((ref) => null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
          ],
          child: MaterialApp.router(
            theme: KillLaTheme.dark(),
            routerConfig: detailRouter,
          ),
        ),
      );
      await tester.pumpAndSettle();

      final detailBg = tester.widget<SessionBackgroundLayer>(
        find.byType(SessionBackgroundLayer),
      );
      expect(detailBg.compact, isFalse);
      expect(detailBg.session?.id, 15);
      final customScaffold = tester.widget<GlassScaffold>(
        find.byType(GlassScaffold),
      );
      expect(customScaffold.suppressOrbs, isTrue);

      // 3. Plain session without custom wallpaper keeps orbs enabled.
      detailRouter.go('/sessions/16');
      await tester.pumpAndSettle();
      final plainScaffold = tester.widget<GlassScaffold>(
        find.byType(GlassScaffold),
      );
      expect(plainScaffold.suppressOrbs, isFalse);
    },
  );
}
