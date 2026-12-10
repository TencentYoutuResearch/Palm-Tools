// 伙伴名册 REST + DTO:任务板用名字 / tagline / banner 代替裸 bot id。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

Endpoint _endpoint(String url) => Endpoint(
  serverUrl: url,
  token: 'test-token',
  deviceId: 'test-device',
  deviceName: 'Test desktop',
);

void main() {
  test('BotRoster parses additive fields and falls back on old hosts', () {
    final roster = BotRoster.fromJson({
      'revision': 7,
      'default_bot': 'bot_pm',
      'bots': [
        {
          'id': 'bot_pm',
          'name': ' 刷掌PM ',
          'avatar': 'gallery/fox',
          'tagline': '需求对齐与派发',
          'banner': 'preset:aurora',
          'backend_key': 'claude',
          'persona': 'ignored by mobile',
        },
        {'id': 'bot_old', 'name': '老伙伴'},
        {'name': ''},
      ],
      'main_aliases': {
        'bot_pm': ['session-1', 'session-2'],
        'bot_old': 'not-a-list',
      },
      'persona_prompts': {'bot_pm': 'ignored'},
    });

    expect(roster.revision, 7);
    expect(roster.defaultBot, 'bot_pm');
    expect(roster.bots.length, 3);
    expect(roster.byId('bot_pm')?.name, '刷掌PM');
    expect(roster.byId('bot_pm')?.avatar, 'gallery/fox');
    expect(roster.byId('bot_pm')?.tagline, '需求对齐与派发');
    expect(roster.byId('bot_pm')?.banner, 'preset:aurora');
    expect(roster.byId('bot_pm')?.initial, '刷');
    expect(roster.mainAliases['bot_pm'], ['session-1', 'session-2']);
    expect(roster.mainAliases.containsKey('bot_old'), isFalse);
    expect(roster.byId('bot_old')?.avatar, '');
    expect(roster.byId('bot_old')?.tagline, '');
    expect(roster.byId('unknown'), isNull);
    expect(roster.byId(''), isNull);
    expect(roster.bots.last.displayName, botFallbackName);

    final legacy = BotRoster.fromJson({'bots': [{'id': 'bot_pm'}]});
    expect(legacy.byId('bot_pm')?.displayName, botFallbackName);
    expect(legacy.byId('bot_pm')?.initial, '伙');
    expect(legacy.revision, 0);
    expect(legacy.mainAliases, isEmpty);
    expect(BotRoster.empty.bots, isEmpty);
    expect(BotRoster.fromJson({}).bots, isEmpty);
  });

  test('botAvatarImagesProvider resolves bot ids and gallery avatar ids', () async {
    const image = SessionImageRef(
      id: '0123456789abcdef0123456789abcdef',
      mime: 'image/png',
      size: 100,
    );
    final roster = BotRoster.fromJson({
      'bots': [
        {'id': 'fox', 'name': '小狐狸', 'avatar': 'gallery/fox'},
        {'id': 'owl', 'name': '猫头鹰', 'avatar': 'gallery/owl'},
      ],
    });
    final sessions = [
      SessionDto(
        id: 1,
        backendKey: 'claude',
        title: 'Fox main',
        model: 'auto',
        status: 'idle',
        tokens: TokensDto(),
        botId: 'fox',
        avatarImage: image,
      ),
      // Old hosts leave avatar_id only; the roster gallery id finds the bot.
      SessionDto(
        id: 2,
        backendKey: 'claude',
        title: 'Owl adopted',
        model: 'auto',
        status: 'idle',
        tokens: TokensDto(),
        avatarId: 'gallery/owl',
        avatarImage: image,
      ),
    ];
    final container = ProviderContainer(
      overrides: [
        botRosterProvider.overrideWith((ref) async => roster),
        sessionsProvider.overrideWith(() => _FakeSessions(sessions)),
      ],
    );
    addTearDown(container.dispose);
    await container.read(botRosterProvider.future);
    await container.read(sessionsProvider.future);
    expect(container.read(botAvatarImagesProvider), {'fox': image, 'owl': image});
  });

  test('getBotRoster uses the workbench bots route', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final requests = <Uri>[];
    final sub = server.listen((req) async {
      if (req.uri.path == '/healthz') {
        req.response.write('{}');
        await req.response.close();
        return;
      }
      requests.add(req.uri);
      req.response.headers.contentType = ContentType.json;
      req.response.write(
        jsonEncode({
          'revision': 3,
          'bots': [
            {
              'id': 'bot_7424c117db55405f',
              'name': '小狐狸',
              'avatar': 'gallery/fox',
              'tagline': '随行研发伙伴',
              'backend_key': 'claude',
            },
          ],
          'main_aliases': {},
          'workspaces': {},
        }),
      );
      await req.response.close();
    });
    addTearDown(sub.cancel);

    final api = ApiClient(_endpoint('http://127.0.0.1:${server.port}'));
    final roster = await api.getBotRoster();
    expect(requests.last.path, '/api/v1/messaging/workbench/bots');
    expect(roster.revision, 3);
    expect(roster.byId('bot_7424c117db55405f')?.name, '小狐狸');
    expect(roster.byId('bot_7424c117db55405f')?.tagline, '随行研发伙伴');
  });
}

class _FakeSessions extends SessionsNotifier {
  _FakeSessions(this._rows);
  final List<SessionDto> _rows;

  @override
  Future<List<SessionDto>> build() async => _rows;
}
