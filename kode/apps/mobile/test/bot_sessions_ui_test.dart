import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/session_appearance.dart';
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
  Future<List<SessionDto>> listSessions() async => _rows;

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

      await tester.tap(find.byKey(const ValueKey('partners-task-board')));
      await tester.pumpAndSettle();
      expect(find.byType(BottomSheet), findsOneWidget);
      expect(find.text('Awaiting approval'), findsOneWidget);
      expect(find.text('In progress'), findsOneWidget);
      expect(find.text('Approve once'), findsOneWidget);
      expect(find.text('Worktree draft'), findsOneWidget);
      expect(find.text('Trust category'), findsOneWidget);
      expect(find.text('Dismiss and lower trust'), findsOneWidget);
      await tester.tap(find.byType(CloseButton));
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
}
