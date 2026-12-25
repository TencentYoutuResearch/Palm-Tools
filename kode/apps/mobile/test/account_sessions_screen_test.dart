import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/devices/account_sessions_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

/// One phone (current) and two other devices, as `GET /api/v1/account/sessions`
/// answers them. Session ids are deliberately opaque token-like strings: the
/// screen must never render or log them.
List<AccountSessionInfo> _sessions() => const [
  AccountSessionInfo(
    sessionId: 'kr1.self.mac',
    deviceId: 'phone-1',
    deviceName: 'My Phone',
    method: 'email',
    createdAt: 1,
    lastUsedAt: 1000,
    current: true,
    clientKind: 'mobile',
  ),
  AccountSessionInfo(
    sessionId: 'kr1.other.mac',
    deviceId: 'phone-2',
    deviceName: 'Old Phone',
    method: 'palm',
    createdAt: 2,
    lastUsedAt: 900,
    current: false,
    clientKind: 'mobile',
  ),
  AccountSessionInfo(
    sessionId: 'kr1.desk.mac',
    deviceId: 'desk-1',
    deviceName: 'Studio',
    method: 'email',
    createdAt: 3,
    lastUsedAt: 800,
    current: false,
    clientKind: 'desktop',
  ),
];

class _FakeRelay extends AccountClient {
  _FakeRelay({this.failRemoval = false, this.failList = false});

  final bool failRemoval;
  final bool failList;
  final revoked = <String>[];

  @override
  Future<List<AccountSessionInfo>> accountSessions(
    AccountSession session,
  ) async {
    if (failList) throw ApiException(404, 'not_found', 'no such route');
    return _sessions();
  }

  @override
  Future<void> revokeAccountSession(
    AccountSession session,
    String sessionId,
  ) async {
    if (failRemoval) {
      throw ApiException(405, 'method_not_allowed', 'not supported');
    }
    revoked.add(sessionId);
  }
}

class _Account extends AccountNotifier {
  @override
  AccountSession build() => AccountSession(
    serverUrl: 'https://relay.example.com',
    issuer: 'https://relay.example.com',
    email: 'user@example.com',
    userId: 'user',
    accessToken: 'account-token',
    refreshToken: 'refresh-token',
    relaySession: true,
    expiresAt: DateTime.now()
        .add(const Duration(hours: 1))
        .millisecondsSinceEpoch,
  );

  @override
  Future<AccountSession?> ensureFresh({bool force = false}) async => state;
}

Future<void> _show(
  WidgetTester tester, {
  required _FakeRelay relay,
  Locale locale = const Locale('en'),
}) async {
  await tester.pumpWidget(
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        accountProvider.overrideWith(_Account.new),
        accountClientProvider.overrideWithValue(relay),
      ],
      child: MaterialApp(
        theme: KillLaTheme.light(),
        locale: locale,
        supportedLocales: const [Locale('en'), Locale('zh')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        home: const AccountSessionsScreen(),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('this phone is pinned on top and has no sign-out action', (
    tester,
  ) async {
    final relay = _FakeRelay();
    await _show(tester, relay: relay);

    expect(find.text('Signed-in devices'), findsOneWidget);
    expect(find.text('This phone'), findsOneWidget);
    expect(find.text('My Phone'), findsOneWidget);
    expect(find.text('Old Phone'), findsOneWidget);
    expect(find.text('Studio'), findsOneWidget);
    // Two other devices, one action each. The current phone has none.
    expect(find.text('Sign out…'), findsNWidgets(2));
    expect(
      find.byKey(const ValueKey('account-session-sign-out-phone-1')),
      findsNothing,
    );
    // No main CTA: this is an audit page, not a device switcher.
    expect(find.byType(FilledButton), findsNothing);
    // Not one credential or opaque session id is on the page.
    for (final forbidden in [
      'kr1.self.mac',
      'kr1.other.mac',
      'kr1.desk.mac',
      'access_token',
      'session_id',
    ]) {
      expect(find.textContaining(forbidden), findsNothing);
    }
  });

  testWidgets('removing another device asks first and then calls the relay', (
    tester,
  ) async {
    final relay = _FakeRelay();
    await _show(tester, relay: relay);

    await tester.tap(
      find.byKey(const ValueKey('account-session-sign-out-phone-2')),
    );
    await tester.pumpAndSettle();
    expect(find.text('Sign out Old Phone?'), findsOneWidget);
    expect(find.textContaining('That device will lose access'), findsOneWidget);

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(relay.revoked, isEmpty);
    expect(find.text('Old Phone'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('account-session-sign-out-phone-2')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();
    expect(relay.revoked, ['kr1.other.mac']);
    expect(find.text('Old Phone'), findsNothing);
    expect(find.textContaining('Signed out Old Phone'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a failed removal says so under the row without a fake removal', (
    tester,
  ) async {
    final relay = _FakeRelay(failRemoval: true);
    await _show(tester, relay: relay);
    await tester.tap(
      find.byKey(const ValueKey('account-session-sign-out-desk-1')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey('account-session-error-desk-1')),
      findsOneWidget,
    );
    expect(find.text('Update the server to use this action.'), findsOneWidget);
    expect(find.text('Studio'), findsOneWidget);
  });

  testWidgets('an older relay degrades to an update hint', (tester) async {
    await _show(tester, relay: _FakeRelay(failList: true));
    expect(
      find.byKey(const ValueKey('account-sessions-error')),
      findsOneWidget,
    );
    expect(find.text('Update the server to use this action.'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('the list reads in the device language', (tester) async {
    await _show(tester, relay: _FakeRelay(), locale: const Locale('zh'));
    expect(find.text('已登录设备'), findsOneWidget);
    expect(find.text('此手机'), findsOneWidget);
    expect(find.textContaining('退出登录…'), findsNWidgets(2));
  });
}
