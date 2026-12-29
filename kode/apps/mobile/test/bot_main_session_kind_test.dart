import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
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
}

void main() {
  testWidgets(
    'a stale main_session never turns the bot card into a collaboration row',
    (tester) async {
      // Live bridge data while `main_session` still points at an exited dsh
      // session: the main conversation only gets `subtask` (bot home) and the
      // newest adopted helper has both `parent_session_id` and `child_kind`.
      final api = _BotApi([
        SessionDto.fromJson({'id': 201, 'title': 'Legacy PA', 'cwd': '/work/palm-tools', 'pa_main': true}),
        SessionDto.fromJson({'id': 202, 'title': 'Home PA', 'cwd': '/home/me/.kode/pa'}),
        SessionDto(
          id: 100,
          backendKey: 'claude',
          title: '小狐狸',
          model: 'claude-sonnet',
          status: 'idle',
          cwd: '/Users/me/.kode/plugins/bots/fox',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botKind: 'subtask',
        ),
        SessionDto(
          id: 103,
          backendKey: 'claude',
          title: 'Bug-Mobile Session Kind',
          model: 'gpt-5',
          status: 'busy',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
          botId: 'fox',
          botName: '小狐狸',
          botKind: 'adopted',
          parentSessionId: 100,
          childKind: 'helper',
        ),
        SessionDto(
          id: 9,
          backendKey: 'codex',
          title: 'Workspace parent',
          model: '',
          status: 'idle',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
        ),
        SessionDto(
          id: 10,
          backendKey: 'codex',
          title: 'Real helper',
          model: '',
          status: 'idle',
          cwd: '/work/palm-tools',
          tokens: TokensDto(),
          parentSessionId: 9,
          childKind: 'helper',
        ),
      ]);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => _endpoint),
            apiClientProvider.overrideWithValue(api),
            wsClientProvider.overrideWith((ref) => null),
            eventStreamProvider.overrideWith((ref) => const Stream.empty()),
          ],
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const SessionsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Legacy PA'), findsNothing);
      expect(find.text('Home PA'), findsNothing);
      // The partner card represents the main conversation, not the newest
      // adopted helper, so its meta line keeps the main conversation's model.
      expect(find.textContaining('claude-sonnet'), findsOneWidget);
      expect(find.textContaining('协作会话'), findsNothing);
      // A genuine helper child is still named as a collaboration session.
      await tester.tap(find.byKey(const ValueKey('session-children-9')));
      await tester.pumpAndSettle();
      expect(find.textContaining('协作会话'), findsOneWidget);
    },
  );
}
