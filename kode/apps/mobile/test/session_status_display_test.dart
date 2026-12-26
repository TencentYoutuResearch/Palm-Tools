import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/backend_identity.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_status.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

final _endpoint = Endpoint(
  serverUrl: 'https://relay.example.com',
  token: 'test',
  deviceId: 'mac-mini',
  deviceName: 'Mac Mini',
);

class _Api extends ApiClient {
  _Api(this._rows) : super(_endpoint);
  final List<SessionDto> _rows;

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
}

SessionDto _session(
  int id, {
  String status = 'idle',
  int? parent,
  bool childArchived = false,
  Map<String, dynamic>? attention,
  List<SubagentDto> subagents = const [],
}) => SessionDto(
  id: id,
  backendKey: 'codex',
  title: 'Session $id',
  model: '',
  status: status,
  cwd: '/work/app',
  tokens: TokensDto(),
  parentSessionId: parent,
  childArchived: childArchived,
  attention: attention,
  subagents: subagents,
);

Color _dotColor(WidgetTester tester, Finder finder) {
  final container = tester.widget<Container>(finder);
  return (container.decoration! as BoxDecoration).color!;
}

Widget _app(
  Widget child, {
  Brightness brightness = Brightness.dark,
  Locale? locale,
}) => MaterialApp(
  locale: locale,
  localizationsDelegates: const [
    GlobalMaterialLocalizations.delegate,
    GlobalWidgetsLocalizations.delegate,
    GlobalCupertinoLocalizations.delegate,
  ],
  supportedLocales: const [Locale('en'), Locale('zh')],
  theme: brightness == Brightness.dark
      ? KillLaTheme.dark()
      : KillLaTheme.light(),
  home: Scaffold(body: child),
);

ProviderScope _scoped(List<SessionDto> rows, Widget child) => ProviderScope(
  overrides: [
    endpointProvider.overrideWith((ref) => _endpoint),
    apiClientProvider.overrideWithValue(_Api(rows)),
    wsClientProvider.overrideWith((ref) => null),
    eventStreamProvider.overrideWith((ref) => const Stream.empty()),
  ],
  child: child,
);

void main() {
  test(
    'normalizeSessionStatus covers the wire vocabulary and DSH synonyms',
    () {
      expect(normalizeSessionStatus('busy'), SessionActivity.busy);
      expect(normalizeSessionStatus('starting'), SessionActivity.starting);
      expect(normalizeSessionStatus('idle'), SessionActivity.idle);
      expect(normalizeSessionStatus('exited'), SessionActivity.exited);
      expect(normalizeSessionStatus('running'), SessionActivity.busy);
      expect(normalizeSessionStatus('needs_user'), SessionActivity.awaiting);
      expect(normalizeSessionStatus('error'), SessionActivity.failed);
      expect(normalizeSessionStatus('completed'), SessionActivity.done);
      expect(normalizeSessionStatus(null), SessionActivity.idle);
    },
  );

  test('sessionActivity follows the DSH precedence', () {
    expect(sessionActivity(status: 'idle'), SessionActivity.idle);
    expect(sessionActivity(status: 'starting'), SessionActivity.starting);
    expect(sessionActivity(status: 'exited'), SessionActivity.exited);
    // awaiting > failed > running > delegating > done > idle
    expect(
      sessionActivity(status: 'busy', pendingInteraction: true),
      SessionActivity.awaiting,
    );
    expect(
      sessionActivity(status: 'failed', hasWorkingDescendant: true),
      SessionActivity.failed,
    );
    expect(
      sessionActivity(status: 'busy', hasWorkingDescendant: true),
      SessionActivity.busy,
    );
    expect(
      sessionActivity(status: 'idle', hasWorkingDescendant: true),
      SessionActivity.delegating,
    );
    expect(
      sessionActivity(status: 'idle', hasActiveSubagent: true),
      SessionActivity.delegating,
    );
    expect(
      sessionActivity(status: 'idle', completionUnread: true),
      SessionActivity.done,
    );
    expect(
      sessionActivity(status: 'done', hasWorkingDescendant: true),
      SessionActivity.delegating,
    );
  });

  test(
    'a working descendant derives delegating from the shared projection',
    () {
      final parent = _session(1);
      final child = _session(2, status: 'busy', parent: 1);
      final rows = [parent, child];
      expect(
        sessionActivityOf(parent, sessions: rows),
        SessionActivity.delegating,
      );
      expect(sessionActivityOf(child, sessions: rows), SessionActivity.busy);

      // A running parent owns its own state (DSH useAvatarStatus).
      expect(
        sessionActivityOf(_session(1, status: 'busy'), sessions: rows),
        SessionActivity.busy,
      );

      // Transitive descendants, archived links and parent loops.
      final grandchild = _session(3, status: 'busy', parent: 2);
      expect(
        sessionActivityOf(parent, sessions: [...rows, grandchild]),
        SessionActivity.delegating,
      );
      expect(
        sessionActivityOf(
          parent,
          sessions: [
            parent,
            _session(2, status: 'busy', parent: 1, childArchived: true),
          ],
        ),
        SessionActivity.idle,
      );
      final loopA = _session(4, parent: 5);
      final loopB = _session(5, parent: 4);
      expect(
        sessionActivityOf(loopA, sessions: [loopA, loopB]),
        SessionActivity.idle,
      );
    },
  );

  test(
    'attention, subagents, unread and live status feed the same decision',
    () {
      final attention = {7: 'ask'};
      final pending = _session(7, status: 'busy');
      expect(
        sessionActivityOf(pending, sessions: [pending], attention: attention),
        SessionActivity.awaiting,
      );
      expect(
        sessionActivityOf(
          _session(7, attention: {'kind': 'plan'}),
          sessions: [],
        ),
        SessionActivity.awaiting,
      );
      expect(
        sessionActivityOf(
          _session(
            7,
            subagents: [
              const SubagentDto(id: 'a', title: 'Agent', status: 'working'),
            ],
          ),
        ),
        SessionActivity.delegating,
      );
      expect(sessionActivityOf(_session(7), unread: 2), SessionActivity.done);
      expect(
        sessionActivityOf(_session(7), liveStatus: 'busy'),
        SessionActivity.busy,
      );
      // A fresher live status does not discard the derived delegation inputs.
      final rows = [_session(7), _session(8, status: 'busy', parent: 7)];
      expect(
        sessionActivityOf(rows.first, liveStatus: 'idle', sessions: rows),
        SessionActivity.delegating,
      );
      expect(
        SessionActivityIndex(
          rows,
          const {},
          const {},
        ).of(7, liveStatus: 'busy'),
        SessionActivity.busy,
      );
    },
  );

  test('bot aggregation and color tokens use one semantic table', () {
    expect(
      mergeSessionActivities([
        SessionActivity.idle,
        SessionActivity.delegating,
        SessionActivity.busy,
        SessionActivity.awaiting,
      ]),
      SessionActivity.awaiting,
    );
    expect(
      sessionActivityColor(SessionActivity.busy, brightness: Brightness.dark),
      KillLaColors.busy,
    );
    expect(
      sessionActivityColor(
        SessionActivity.delegating,
        brightness: Brightness.dark,
      ),
      KillLaColors.delegating, // DSH dark violet #a78bfa
    );
    expect(
      sessionActivityColor(
        SessionActivity.delegating,
        brightness: Brightness.light,
      ),
      KillLaColors.lightDelegating, // DSH violet #7c3aed
    );
    expect(
      sessionActivityColor(
        SessionActivity.awaiting,
        brightness: Brightness.dark,
      ),
      KillLaColors.warning,
    );
    expect(
      sessionActivityColor(SessionActivity.done, brightness: Brightness.dark),
      KillLaColors.accent,
    );
    expect(
      sessionActivityColor(SessionActivity.failed, brightness: Brightness.dark),
      KillLaColors.danger,
    );
  });

  testWidgets('avatar dot is blue for busy and violet for delegating', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    Widget avatar(SessionActivity activity) =>
        BackendStatusAvatar(backendKey: 'codex', activity: activity);

    await tester.pumpWidget(_app(avatar(SessionActivity.busy)));
    expect(
      _dotColor(tester, find.byKey(const ValueKey('session-status-dot'))),
      KillLaColors.busy,
    );
    expect(find.bySemanticsLabel('Codex agent, Running'), findsOneWidget);

    await tester.pumpWidget(
      _app(avatar(SessionActivity.delegating), brightness: Brightness.light),
    );
    await tester.pumpAndSettle(); // AnimatedTheme transition
    expect(
      _dotColor(tester, find.byKey(const ValueKey('session-status-dot'))),
      KillLaColors.lightDelegating,
    );
    expect(find.bySemanticsLabel('Codex agent, Delegating'), findsOneWidget);

    await tester.pumpWidget(_app(avatar(SessionActivity.delegating)));
    await tester.pumpAndSettle(); // AnimatedTheme transition
    expect(
      _dotColor(tester, find.byKey(const ValueKey('session-status-dot'))),
      KillLaColors.delegating,
    );

    await tester.pumpWidget(_app(avatar(SessionActivity.idle)));
    expect(find.byKey(const ValueKey('session-status-dot')), findsNothing);
    semantics.dispose();
  });

  testWidgets(
    'status chip is localized, semantic and bounded on narrow screens',
    (tester) async {
      final semantics = tester.ensureSemantics();
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = const Size(320, 640);

      // The real header row: back button, flexible title, bounded chip, action.
      Widget header(Locale? locale) => MaterialApp(
        locale: locale,
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        supportedLocales: const [Locale('en'), Locale('zh')],
        theme: KillLaTheme.dark(),
        home: Scaffold(
          body: MediaQuery(
            data: const MediaQueryData(disableAnimations: true),
            child: Row(
              children: [
                const SizedBox(width: 54),
                Expanded(
                  child: Row(
                    children: const [
                      Expanded(
                        child: Text(
                          'A very long conversation title that must ellipsize',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      SizedBox(width: 6),
                      SessionStatusChip(activity: SessionActivity.delegating),
                    ],
                  ),
                ),
                const SizedBox(width: 44),
              ],
            ),
          ),
        ),
      );

      await tester.pumpWidget(header(null));
      expect(tester.takeException(), isNull);
      expect(find.text('Delegating'), findsOneWidget);
      expect(
        find.bySemanticsLabel('Session status: Delegating'),
        findsOneWidget,
      );
      expect(
        _dotColor(
          tester,
          find.byKey(const ValueKey('session-status-chip-dot')),
        ),
        KillLaColors.delegating,
      );
      // The title keeps its share of the narrow row instead of being squeezed.
      final title = find.text(
        'A very long conversation title that must ellipsize',
      );
      expect(tester.getSize(title).width, greaterThan(100));
      expect(
        tester.getSize(find.byKey(const ValueKey('session-status-chip'))).width,
        lessThanOrEqualTo(96),
      );

      await tester.pumpWidget(header(const Locale('zh')));
      expect(find.text('委派中'), findsOneWidget);
      expect(find.bySemanticsLabel('会话状态：委派中'), findsOneWidget);
      semantics.dispose();
      tester.view.reset();
    },
  );

  testWidgets(
    'conversation header shows status on avatar badge without duplicate subtitle chip',
    (tester) async {
      final semantics = tester.ensureSemantics();
      Future<void> pump(List<SessionDto> rows) async {
        await tester.pumpWidget(
          _scoped(
            rows,
            MaterialApp(
              theme: KillLaTheme.dark(),
              home: const SessionDetailScreen(sessionId: 7),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      await pump([_session(7, status: 'busy')]);
      expect(find.byKey(const ValueKey('session-status-chip')), findsNothing);
      expect(
        find.byKey(const ValueKey('session-status-chip-dot')),
        findsNothing,
      );
      expect(find.text('Running'), findsNothing);
      expect(
        find.bySemanticsLabel(RegExp('Codex agent, Running')),
        findsOneWidget,
      );
      expect(
        _dotColor(tester, find.byKey(const ValueKey('session-status-dot'))),
        KillLaColors.busy,
      );

      // Idle parent + busy child = delegating (DSH "母闲子忙").
      await pump([_session(7), _session(8, status: 'busy', parent: 7)]);
      expect(find.byKey(const ValueKey('session-status-chip')), findsNothing);
      expect(find.text('Delegating'), findsNothing);
      expect(
        find.bySemanticsLabel(RegExp('Codex agent, Delegating')),
        findsOneWidget,
      );
      expect(
        _dotColor(tester, find.byKey(const ValueKey('session-status-dot'))),
        KillLaColors.delegating,
      );
      semantics.dispose();
    },
  );

  testWidgets('session list and detail share the same state decision', (
    tester,
  ) async {
    await tester.pumpWidget(
      _scoped([
        _session(7),
        _session(8, status: 'busy', parent: 7),
      ], MaterialApp(theme: KillLaTheme.dark(), home: const SessionsScreen())),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('Delegating'), findsWidgets);
    // Expand the folded child row so the busy child's label and avatar are laid out.
    await tester.tap(find.byKey(const ValueKey('session-children-7')));
    await tester.pumpAndSettle();
    expect(find.textContaining('Running'), findsWidgets);
    final dots = tester
        .widgetList<Container>(find.byKey(const ValueKey('session-status-dot')))
        .map((container) => (container.decoration! as BoxDecoration).color)
        .toList();
    expect(dots, contains(KillLaColors.delegating));
    expect(dots, contains(KillLaColors.busy));
  });

  test('AppStrings covers every activity key in both languages', () {
    for (final strings in [AppStrings.english, AppStrings.chinese]) {
      for (final activity in SessionActivity.values) {
        final label = strings.sessionStatusLabel(activity.key);
        expect(label.isNotEmpty, isTrue);
        expect(strings.sessionStatusSemantics(label), contains(label));
      }
    }
    expect(AppStrings.chinese.sessionStatusLabel('delegating'), '委派中');
    expect(AppStrings.english.sessionStatusLabel('delegating'), 'Delegating');
  });
}
