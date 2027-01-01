import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/pa/pa_entry_card.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/ui/sessions/session_relay_cards.dart';

SessionDto _session(String backend, String uuid, String title) => SessionDto(
  id: 1,
  backendKey: backend,
  title: title,
  model: '',
  status: 'idle',
  sessionUuid: uuid,
  tokens: TokensDto(),
);

Widget _host(Widget child, {Locale locale = const Locale('en')}) => MaterialApp(
  home: Localizations(
    locale: locale,
    delegates: const [
      DefaultMaterialLocalizations.delegate,
      DefaultWidgetsLocalizations.delegate,
    ],
    child: Scaffold(body: SingleChildScrollView(child: child)),
  ),
);

void main() {
  test('PA addresses resolve across devices without a local session', () {
    for (final id in [
      'remote/pa_main',
      'kode:pa',
      'mobile-open-deadbeef',
      '42',
    ]) {
      expect(sessionNameFor(id, [], cursor: '42', paName: '智姬'), '智姬');
    }
    expect(
      sessionNameFor('mobile-open-ab', [
        _session('dsh', 'mobile-open-ab', 'Other'),
      ]),
      'Other',
    );
  });

  testWidgets('remote PA uses configured identity and an 18px orb', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(null),
          paIdentityProvider.overrideWithValue((
            name: '智姬',
            avatar: 'gallery/fox',
            avatarImage: null,
            backgroundImage: null,
            backgroundEnabled: false,
            sopRulesCount: 0,
          )),
        ],
        child: _host(
          const RelayMessageCard(
            relay: {'from_session': 'remote/pa_main', 'content': 'Hello'},
            currentTitle: 'Review',
            sessions: [],
          ),
        ),
      ),
    );
    expect(find.text('智姬'), findsOneWidget);
    final orb = tester.widget<PaOrbBadge>(find.byType(PaOrbBadge));
    expect(orb.size, 18);
    expect(orb.retryToken, 'gallery/fox');
  });
  final sessions = [
    _session('tclaude', 'abc', 'Review backend'),
    _session('dsh', 'mobile-a1b2c3', 'Bug-Fix Win Fixture & RC4'),
    _session('dsh', 'session-0fd1-4c33-9a11-8ab2cd34ef56', 'Ops-Dev To Main'),
    _session('dsh', 'session-kode-832a3ca51ff5', 'Session relay cards'),
    _session('dsh', 'session-empty-title', '  '),
  ];

  test('resolves legacy kode addresses by backend and uuid', () {
    expect(sessionNameFor('kode:tclaude:abc', sessions), 'Review backend');
    expect(sessionNameFor('kode:codex:abc', sessions), 'codex · abc');
    expect(sessionNameFor('node-a/kode:tclaude:abc', sessions), 'tclaude · abc');
    expect(sessionNameFor(null, sessions), 'Session');
    expect(relaySession('kode:tclaude:abc', sessions)?.sessionUuid, 'abc');
    expect(relaySession('kode:codex:abc', sessions), isNull);
  });

  test('resolves raw dsh / relay session ids to their real titles', () {
    expect(
      sessionNameFor('mobile-a1b2c3', sessions),
      'Bug-Fix Win Fixture & RC4',
    );
    expect(
      sessionNameFor('session-0fd1-4c33-9a11-8ab2cd34ef56', sessions),
      'Ops-Dev To Main',
    );
    expect(
      sessionNameFor('session-kode-832a3ca51ff5', sessions),
      'Session relay cards',
    );
    expect(
      relaySession('session-kode-832a3ca51ff5', sessions)?.id,
      isNotNull,
    );
  });

  test('notices and missing titles use localized copy and short fallbacks', () {
    const english = AppStrings.english;
    final chinese = AppStrings.forLocale(const Locale('zh'));
    expect(
      sessionNameFor('kode:notice:watch', sessions, strings: chinese),
      'Kode 通知',
    );
    expect(
      sessionNameFor('kode:notice:worktree', sessions, strings: chinese),
      'Worktree 提醒',
    );
    expect(
      sessionNameFor('kode:notice:worktree', sessions, strings: english),
      'Worktree Notice',
    );
    expect(
      sessionNameFor('kode:notice:watch:deploy-check', sessions, strings: chinese),
      '关注 · deploy check',
    );
    expect(
      sessionNameFor('kode:notice:pa-board', sessions, strings: english, paName: '智姬'),
      '智姬',
    );
    expect(relaySession('kode:notice:watch', sessions), isNull);
    expect(isKodeNoticeAddress('kode:notice:tasks'), isTrue);
    expect(isKodeNoticeAddress('kode:tclaude:abc'), isFalse);

    expect(sessionNameFor('unknown-session', sessions), 'Session #unknow');
    expect(
      sessionNameFor('unknown-session', sessions, strings: chinese),
      '会话 #unknow',
    );
    expect(chinese.sessionNameUnavailable, '会话名称不可用');
    expect(english.sessionNameUnavailable, unavailableSessionName);
    // A matched session with a blank title falls back to a compact short label.
    expect(
      sessionNameFor('session-empty-title', sessions, strings: chinese),
      '会话 #emptyt',
    );
    expect(chinese.alter.unknown, isNot(chinese.sessionNameUnavailable));
  });

  test('hides only exact assistant echoes of an incoming envelope', () {
    const raw = '[Session message m-1 from n/kode:tclaude:abc]\nRun tests';
    expect(isRelayEcho(raw, [raw]), isTrue);
    expect(isRelayEcho('Codex: $raw', [raw]), isTrue);
    expect(isRelayEcho('Tests pass. $raw', [raw]), isFalse);
    expect(isRelayEcho('All 12 tests passed.', [raw]), isFalse);
  });

  test('tool status reports the send-time delivery state', () {
    final send = {
      'status': 'ok',
      'output_preview': '{"message":{"status":"accepted"}}',
      'relay_tool': {'op': 'send'},
    };
    expect(sessionToolStatus(send), 'At send: handed to the target session');
    expect(sessionToolStatus({'status': 'running'}), 'In progress');
    expect(sessionToolStatus({'status': 'error'}), 'Call failed');
    expect(
      sessionToolStatus({
        'status': 'ok',
        'output_preview': '{"timed_out":true}',
      }),
      'No new messages yet',
    );
    expect(
      sessionToolTitle({'op': 'send', 'in_reply_to': 'm-1'}),
      'Reply to session',
    );
    expect(sessionToolTitle({'op': 'wait'}), 'Wait for session reply');
  });

  testWidgets('incoming card shows names and content, never addresses', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        RelayMessageCard(
          relay: const {
            'message_id': 'm-1',
            'from_node': 'local-node',
            'from_session': 'kode:tclaude:abc',
            'content': 'Please run the tests',
          },
          currentTitle: 'Mobile app',
          sessions: sessions,
        ),
      ),
    );
    expect(find.text('Review backend'), findsOneWidget);
    expect(find.text('Mobile app (current)'), findsOneWidget);
    expect(find.text('Sent a message'), findsOneWidget);
    expect(find.text('Please run the tests'), findsOneWidget);
    expect(find.textContaining('kode:tclaude'), findsNothing);
    expect(find.textContaining('m-1'), findsNothing);
    expect(find.text('Show full message'), findsNothing);
  });

  testWidgets('dsh sender addresses show the real session title', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        RelayMessageCard(
          relay: const {
            'from_session': 'session-kode-832a3ca51ff5',
            'content': 'Please review the diff',
          },
          currentTitle: 'Mobile app',
          sessions: sessions,
        ),
      ),
    );
    expect(find.text('Session relay cards'), findsOneWidget);
    expect(find.text('Mobile app (current)'), findsOneWidget);
    expect(find.textContaining('session-kode-'), findsNothing);
    expect(find.text(unavailableSessionName), findsNothing);
  });

  testWidgets('notices and missing names read localized copy', (tester) async {
    await tester.pumpWidget(
      _host(
        Column(
          children: [
            RelayMessageCard(
              relay: const {
                'from_session': 'kode:notice:watch',
                'content': 'A watch result',
              },
              currentTitle: 'Mobile app',
              sessions: sessions,
            ),
            RelayMessageCard(
              relay: const {
                'from_session': 'unknown-session',
                'content': 'A message',
              },
              currentTitle: 'Mobile app',
              sessions: sessions,
            ),
          ],
        ),
        locale: const Locale('zh'),
      ),
    );
    expect(find.text('Kode 通知'), findsOneWidget);
    expect(find.text('会话 #unknow'), findsOneWidget);
    // The PA "partner session" name is a different concept.
    expect(find.text('伙伴会话'), findsNothing);
    expect(find.textContaining('Session name unav'), findsNothing);
    expect(find.text('会话名称不可用'), findsNothing);
  });

  testWidgets('long incoming content expands in place', (tester) async {
    final long = List.filled(6, 'line').join('\n');
    await tester.pumpWidget(
      _host(
        RelayMessageCard(
          relay: {
            'from_session': 'session-x',
            'reply_to': 'm-0',
            'content': long,
          },
          currentTitle: 'Mobile app',
          sessions: sessions,
        ),
      ),
    );
    expect(find.text('Replied to this conversation'), findsOneWidget);
    expect(find.text('Session #x'), findsOneWidget);
    expect(find.textContaining('Session name unav'), findsNothing);
    await tester.tap(find.text('Show full message'));
    await tester.pump();
    expect(find.text('Show less'), findsOneWidget);
  });

  testWidgets('send tool card shows target and delivery note when opened', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        SessionToolCard(
          payload: const {
            'status': 'ok',
            'output_preview': '{"message":{"status":"queued","id":"m-9"}}',
            'relay_tool': {
              'op': 'send',
              'node_id': 'local-node',
              'session_id': 'kode:tclaude:abc',
              'content': 'Can you review PR 29?',
            },
          },
          currentTitle: 'Mobile app',
          sessions: sessions,
        ),
      ),
    );
    expect(find.text('Send session message'), findsOneWidget);
    expect(find.text('At send: queued'), findsOneWidget);
    expect(find.text('Review backend'), findsOneWidget);
    expect(find.text('Can you review PR 29?'), findsOneWidget);
    expect(find.textContaining('m-9'), findsNothing);
    await tester.tap(find.text('Send session message'));
    await tester.pump();
    expect(
      find.text('Delivery status does not mean the target task is complete.'),
      findsOneWidget,
    );
  });

  testWidgets('tool card resolves a raw dsh target and a localized fallback', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        Column(
          children: [
            SessionToolCard(
              payload: const {
                'status': 'ok',
                'relay_tool': {
                  'op': 'send',
                  'session_id': 'mobile-a1b2c3',
                },
              },
              currentTitle: 'Mobile app',
              sessions: sessions,
            ),
            SessionToolCard(
              payload: const {
                'status': 'ok',
                'relay_tool': {
                  'op': 'send',
                  'session_id': 'kode:notice:tasks',
                },
                'output': '{"sessions":[{"title":"  "}]}',
              },
              currentTitle: '',
              sessions: sessions,
            ),
          ],
        ),
        locale: const Locale('zh'),
      ),
    );
    expect(find.text('Bug-Fix Win Fixture & RC4'), findsOneWidget);
    expect(find.text('Kode 通知'), findsOneWidget);
    expect(find.text('会话 (current)'), findsOneWidget);
    // The found-session row also uses the compact fallback instead of unavailable.
    await tester.tap(find.text('Send session message').last);
    await tester.pump();
    expect(find.text('• 会话'), findsOneWidget);
    expect(find.textContaining('Session name unav'), findsNothing);
  });

  testWidgets('PA session flag governs (current) suffix instead of title == PA', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        Column(
          children: [
            RelayMessageCard(
              relay: const {
                'from_session': 'kode:tclaude:abc',
                'content': 'Custom PA target',
              },
              currentTitle: '阿诺',
              isPaSession: true,
              sessions: sessions,
            ),
            RelayMessageCard(
              relay: const {
                'from_session': 'kode:tclaude:abc',
                'content': 'Ordinary session named PA',
              },
              currentTitle: 'PA',
              isPaSession: false,
              sessions: sessions,
            ),
          ],
        ),
      ),
    );
    expect(find.text('阿诺'), findsOneWidget);
    expect(find.text('阿诺 (current)'), findsNothing);
    expect(find.text('PA (current)'), findsOneWidget);
  });
}
