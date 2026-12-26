import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test',
  deviceId: 'office',
  deviceName: 'Office Mac',
);

SessionDto _session(int id, String title, {int? parent, String? kind}) =>
    SessionDto(
      id: id,
      backendKey: 'codex',
      title: title,
      model: '',
      status: id == 3 ? 'busy' : 'idle',
      cwd: '/work/app',
      tokens: TokensDto(),
      parentSessionId: parent,
      childKind: kind,
    );

class _Api extends ApiClient {
  _Api() : super(_endpoint);

  @override
  Future<List<SessionDto>> listSessions() async => [
    _session(1, 'Parent session'),
    _session(2, 'Helper session', parent: 1, kind: 'helper'),
    _session(3, 'Nested task', parent: 2, kind: 'subtask'),
    // A loop never hides its sessions.
    _session(4, 'Loop A', parent: 5),
    _session(5, 'Loop B', parent: 4),
  ];
}

void main() {
  testWidgets('child sessions fold under their parent at any depth', (
    tester,
  ) async {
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
          apiClientProvider.overrideWithValue(_Api()),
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

    expect(find.text('Parent session'), findsOneWidget);
    expect(find.text('Loop A'), findsOneWidget);
    expect(find.text('Loop B'), findsOneWidget);
    expect(find.text('Helper session'), findsNothing);
    expect(find.text('1 个子会话'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-children-1')));
    await tester.pumpAndSettle();
    expect(find.text('Helper session'), findsOneWidget);
    // The helper and both loop rows name how they were started.
    expect(find.textContaining('协作会话'), findsNWidgets(3));
    expect(find.text('Nested task'), findsNothing);
    expect(find.text('1 个子会话 · 1 个运行中'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-children-2')));
    await tester.pumpAndSettle();
    expect(find.text('Nested task'), findsOneWidget);
    expect(find.textContaining('子任务'), findsOneWidget);
    await tester.tap(find.text('Nested task'));
    await tester.pumpAndSettle();
    expect(find.text('Opened 3'), findsOneWidget);
  });
}
