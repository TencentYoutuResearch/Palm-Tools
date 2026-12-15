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
    const pmAvatar = SessionImageRef(
      id: '0123456789abcdef0123456789abcdef',
      mime: 'image/png',
      size: 4321,
    );
    final roster = BotRoster.fromJson({
      'revision': 7,
      'bots': [
        {
          'id': 'bot_pm',
          'name': ' 刷掌PM ',
          'avatar': 'gallery/fox',
          'avatar_image': {
            'id': pmAvatar.id,
            'mime': pmAvatar.mime,
            'size': pmAvatar.size,
          },
          'tagline': '需求对齐与派发',
          'banner': 'preset:aurora',
          'backend_key': 'claude',
          'persona': 'ignored by mobile',
        },
        {'id': 'bot_old', 'name': '老伙伴'},
        {
          'id': 'bot_bad_avatar',
          'name': '坏头像',
          'avatar_image': {'id': '../escape', 'mime': 'image/png'},
        },
        {'name': ''},
      ],
      'main_aliases': {
        'bot_pm': ['session-1', 'session-2'],
        'bot_old': 'not-a-list',
      },
      'persona_prompts': {'bot_pm': 'ignored'},
    });

    expect(roster.revision, 7);
    expect(roster.bots.length, 4);
    expect(roster.byId('bot_pm')?.name, '刷掌PM');
    expect(roster.byId('bot_pm')?.avatar, 'gallery/fox');
    expect(roster.byId('bot_pm')?.avatarImage, pmAvatar);
    expect(roster.byId('bot_pm')?.tagline, '需求对齐与派发');
    expect(roster.byId('bot_pm')?.banner, 'preset:aurora');
    expect(roster.byId('bot_pm')?.initial, '刷');
    expect(roster.mainAliases['bot_pm'], ['session-1', 'session-2']);
    expect(roster.mainAliases.containsKey('bot_old'), isFalse);
    expect(roster.byId('bot_old')?.avatar, '');
    expect(roster.byId('bot_old')?.avatarImage, isNull);
    expect(roster.byId('bot_old')?.tagline, '');
    expect(roster.byId('bot_bad_avatar')?.avatarImage, isNull);
    expect(roster.byId('unknown'), isNull);
    expect(roster.byId(''), isNull);
    expect(roster.bots.last.displayName, botFallbackName);

    final legacy = BotRoster.fromJson({'bots': [{'id': 'bot_pm'}]});
    expect(legacy.byId('bot_pm')?.displayName, botFallbackName);
    expect(legacy.byId('bot_pm')?.avatarImage, isNull);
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

  test(
    'botAvatarImagesProvider uses roster avatar_image with zero active sessions and lets live sessions override',
    () async {
      const foxRosterImg = SessionImageRef(
        id: '11111111111111111111111111111111',
        mime: 'image/png',
        size: 120,
      );
      const foxLiveImg = SessionImageRef(
        id: '22222222222222222222222222222222',
        mime: 'image/webp',
        size: 240,
      );
      const owlRosterImg = SessionImageRef(
        id: '33333333333333333333333333333333',
        mime: 'image/png',
        size: 360,
      );
      const catSessionImg = SessionImageRef(
        id: '44444444444444444444444444444444',
        mime: 'image/jpeg',
        size: 480,
      );

      final roster = BotRoster.fromJson({
        'bots': [
          {
            'id': 'fox',
            'name': '小狐狸',
            'avatar': 'gallery/fox',
            'avatar_image': {
              'id': foxRosterImg.id,
              'mime': foxRosterImg.mime,
              'size': foxRosterImg.size,
            },
          },
          {
            'id': 'owl',
            'name': '猫头鹰',
            'avatar': 'gallery/owl',
            'avatar_image': {
              'id': owlRosterImg.id,
              'mime': owlRosterImg.mime,
              'size': owlRosterImg.size,
            },
          },
          {'id': 'cat', 'name': '小猫', 'avatar': 'gallery/cat'},
        ],
      });

      // 1. Offline / zero active sessions: roster avatars still resolve.
      final offlineContainer = ProviderContainer(
        overrides: [
          botRosterProvider.overrideWith((ref) async => roster),
          sessionsProvider.overrideWith(() => _FakeSessions(const [])),
        ],
      );
      addTearDown(offlineContainer.dispose);
      await offlineContainer.read(botRosterProvider.future);
      await offlineContainer.read(sessionsProvider.future);
      expect(offlineContainer.read(botAvatarImagesProvider), {
        'fox': foxRosterImg,
        'owl': owlRosterImg,
      });

      // 2. Active sessions supplement missing roster avatars and override stale ones,
      // while preserving roster avatars for bots without an active session or image.
      final mixedSessions = [
        SessionDto(
          id: 10,
          backendKey: 'claude',
          title: 'Fox main',
          model: 'auto',
          status: 'idle',
          tokens: TokensDto(),
          botId: 'fox',
          botKind: 'main',
          avatarImage: foxLiveImg,
        ),
        SessionDto(
          id: 11,
          backendKey: 'claude',
          title: 'Owl without projected image',
          model: 'auto',
          status: 'idle',
          tokens: TokensDto(),
          botId: 'owl',
          avatarImage: null,
        ),
        SessionDto(
          id: 12,
          backendKey: 'codex',
          title: 'Cat live',
          model: 'auto',
          status: 'idle',
          tokens: TokensDto(),
          botId: 'cat',
          avatarImage: catSessionImg,
        ),
      ];
      final mixedContainer = ProviderContainer(
        overrides: [
          botRosterProvider.overrideWith((ref) async => roster),
          sessionsProvider.overrideWith(() => _FakeSessions(mixedSessions)),
        ],
      );
      addTearDown(mixedContainer.dispose);
      await mixedContainer.read(botRosterProvider.future);
      await mixedContainer.read(sessionsProvider.future);
      expect(mixedContainer.read(botAvatarImagesProvider), {
        'fox': foxLiveImg,
        'owl': owlRosterImg,
        'cat': catSessionImg,
      });
    },
  );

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
              'avatar_image': {
                'id': '0123456789abcdef0123456789abcdef',
                'mime': 'image/png',
                'size': 2048,
              },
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
    expect(
      roster.byId('bot_7424c117db55405f')?.avatarImage,
      const SessionImageRef(
        id: '0123456789abcdef0123456789abcdef',
        mime: 'image/png',
        size: 2048,
      ),
    );
  });
}

class _FakeSessions extends SessionsNotifier {
  _FakeSessions(this._rows);
  final List<SessionDto> _rows;

  @override
  Future<List<SessionDto>> build() async => _rows;
}
