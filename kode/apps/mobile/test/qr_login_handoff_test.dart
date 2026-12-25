import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/endpoint_storage.dart';
import 'package:kode_mobile/src/ui/pair/pair_screen.dart';

String qr(String relay, {String code = 'approve-code'}) => Uri(
  scheme: 'kode',
  host: 'qr-login',
  queryParameters: {
    'relay': relay,
    'id': 'handoff-1',
    'code': code,
    'name': 'CLI host',
  },
).toString();

AccountSession session(String relay, {bool expired = false}) => AccountSession(
  serverUrl: relay,
  issuer: relay,
  email: 'user@example.com',
  userId: 'user',
  accessToken: 'original-token',
  refreshToken: 'refresh-token',
  relaySession: true,
  expiresAt: expired
      ? 0
      : DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch,
);

class TestAccount extends AccountNotifier {
  @override
  AccountSession build() => session('https://relay.example.com');

  @override
  Future<AccountSession?> ensureFresh({bool force = false}) async => state;
}

class TestRelay extends AccountClient {
  bool approved = false;

  @override
  Future<String?> approveQrLogin(
    AccountSession session,
    QrLoginHandoff handoff,
  ) async {
    expect(handoff.id, 'handoff-1');
    approved = true;
    return 'new';
  }

  @override
  Future<List<AccountDevice>> devices(AccountSession session) async => [
    const AccountDevice(
      deviceId: 'existing',
      name: 'Existing host',
      online: true,
    ),
    if (approved)
      const AccountDevice(deviceId: 'new', name: 'CLI host', online: true),
  ];
}

class TestEndpoints extends EndpointStorage {
  EndpointCollection collection = const EndpointCollection();

  @override
  Future<void> save(Endpoint e) async => collection = collection.upsert(e);

  @override
  Future<EndpointCollection> loadCollection() async => collection;
}

class _LoopbackHttpOverrides extends HttpOverrides {}

void main() {
  test('accepts the headless pair scheme with the existing pairing payload', () {
    final invite = PairingInvite.tryParseUri(
      'kode://pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_test&secret=kp_test',
    );
    expect(invite?.serverUrl, 'https://sync.example.com');
    expect(invite?.pairingId, 'pair_test');
    expect(invite?.secret, 'kp_test');
  });

  test('claims a headless pairing link for a scoped device endpoint', () async {
    await HttpOverrides.runWithHttpOverrides(() async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      String? path;
      Map<String, dynamic>? body;
      server.listen((request) async {
        if (request.method == 'POST') {
          path = request.uri.path;
          body =
              jsonDecode(await utf8.decoder.bind(request).join())
                  as Map<String, dynamic>;
          request.response.headers.contentType = ContentType.json;
          request.response.write(
            jsonEncode({
              'access_token': 'paired-token',
              'device_id': 'paired-desktop',
              'device_name': 'Headless host',
              'server_kind': 'kode-bridge',
            }),
          );
        } else if (request.uri.path == '/api/v1/healthz') {
          request.response.headers.contentType = ContentType.json;
          request.response.write(
            jsonEncode({
              'status': 'ok',
              'ok': true,
              'server_kind': 'kode-bridge',
            }),
          );
        }
        await request.response.close();
      });
      final link = Uri(
        scheme: 'kode',
        host: 'pair',
        queryParameters: {
          'server': 'http://127.0.0.1:${server.port}',
          'pairing_id': 'pair_test',
          'secret': 'pairing-secret',
        },
      );
      final endpoint = await ApiClient.claimPairing(
        PairingInvite.tryParseUri(link.toString())!,
      );
      expect(path, '/api/v1/pairings/pair_test/claim');
      expect(body?['secret'], 'pairing-secret');
      expect(endpoint.deviceId, 'paired-desktop');
      expect(endpoint.token, 'paired-token');
      expect(endpoint.serverKind, 'kode-bridge');
      expect(await ApiClient(endpoint).healthz(), isTrue);
    }, _LoopbackHttpOverrides());
  });

  test('parses relay, approval code and optional host name', () {
    final parsed = QrLoginHandoff.tryParseUri(
      qr('https://relay.example.com/'),
    )!;
    expect(parsed.relayUrl, 'https://relay.example.com');
    expect(parsed.id, 'handoff-1');
    expect(parsed.code, 'approve-code');
    expect(parsed.deviceName, 'CLI host');
    for (final relay in ['http://localhost:8080', 'http://192.168.1.2']) {
      expect(QrLoginHandoff.tryParseUri(qr(relay)), isNotNull);
    }
    for (final relay in [
      'ftp://localhost',
      'http://relay.example.com',
      'https://account@relay.example.com',
    ]) {
      expect(QrLoginHandoff.tryParseUri(qr(relay)), isNull);
    }
    expect(
      QrLoginHandoff.tryParseUri(qr('https://relay.example.com', code: ' ')),
      isNull,
    );
    expect(QrLoginHandoff.tryParseUri('kode://qr-login?id=handoff-1'), isNull);
  });

  test(
    'refreshes then approves with the fresh bearer and exact JSON',
    () async {
      await HttpOverrides.runWithHttpOverrides(() async {
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        addTearDown(() => server.close(force: true));
        final relay = 'http://127.0.0.1:${server.port}';
        final requests = <(String, String, String?, Object?)>[];
        server.listen((request) async {
          final raw = await utf8.decoder.bind(request).join();
          requests.add((
            request.method,
            request.uri.path,
            request.headers.value('authorization'),
            jsonDecode(raw),
          ));
          request.response.headers.contentType = ContentType.json;
          if (request.uri.path == '/api/v1/auth/token') {
            request.response.write(
              jsonEncode({
                'access_token': 'fresh-token',
                'refresh_token': 'rotated-token',
                'token_issuer': 'relay',
                'sub': 'user',
                'expires_in': 3600,
              }),
            );
          } else {
            request.response.statusCode = 204;
          }
          await request.response.close();
        });
        final client = AccountClient();
        await client.approveQrLogin(
          session(relay, expired: true),
          QrLoginHandoff.tryParseUri(qr(relay))!,
        );
        expect(requests.map((r) => [r.$1, r.$2, r.$3, r.$4]).toList(), [
          [
            'POST',
            '/api/v1/auth/token',
            null,
            {'refresh_token': 'refresh-token'},
          ],
          [
            'POST',
            '/api/v1/auth/qr/handoff/handoff-1/approve',
            'Bearer fresh-token',
            {'code': 'approve-code'},
          ],
        ]);
        await expectLater(
          client.approveQrLogin(
            session('https://other.example.com'),
            QrLoginHandoff.tryParseUri(qr(relay))!,
          ),
          throwsA(isA<ApiException>()),
        );
        expect(requests, hasLength(2));
      }, _LoopbackHttpOverrides());
    },
  );

  testWidgets('signed-out pairing forwards the pending QR to sign-in', (
    tester,
  ) async {
    final router = GoRouter(
      routes: [
        GoRoute(path: '/', builder: (_, _) => const PairScreen()),
        GoRoute(
          path: '/login',
          builder: (_, state) {
            final pending = state.extra as QrLoginHandoff;
            return Scaffold(body: Text('Sign in for ${pending.deviceName}'));
          },
        ),
      ],
    );
    await tester.pumpWidget(
      ProviderScope(child: MaterialApp.router(routerConfig: router)),
    );
    // The form for a link or code by hand opens on request; a sign-in link
    // is one whole code, so it needs nothing else.
    await tester.tap(find.byKey(const ValueKey('pair-manual-toggle')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byType(TextField).first,
      qr('https://relay.example.com'),
    );
    await tester.pump();
    await tester.ensureVisible(
      find.byKey(const ValueKey('pair-connect-button')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('pair-connect-button')));
    await tester.pumpAndSettle();
    expect(find.text('Sign in for CLI host'), findsOneWidget);
  });

  testWidgets('pasted QR confirms and activates the newly signed-in host', (
    tester,
  ) async {
    final relay = TestRelay();
    final storage = TestEndpoints();
    final router = GoRouter(
      routes: [
        GoRoute(path: '/', builder: (_, _) => const PairScreen()),
        GoRoute(
          path: '/sessions',
          builder: (_, _) => const Scaffold(body: Text('Sessions destination')),
        ),
      ],
    );
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          accountProvider.overrideWith(TestAccount.new),
          accountClientProvider.overrideWithValue(relay),
          endpointStorageProvider.overrideWithValue(storage),
        ],
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.tap(find.byKey(const ValueKey('pair-manual-toggle')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byType(TextField).first,
      qr('https://relay.example.com'),
    );
    await tester.pump();
    await tester.ensureVisible(
      find.byKey(const ValueKey('pair-connect-button')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('pair-connect-button')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.text('Approve sign-in for "CLI host"?'), findsOneWidget);
    expect(relay.approved, isFalse);
    await tester.tap(find.text('Approve sign-in'));
    await tester.pumpAndSettle();
    expect(storage.collection.active?.deviceId, 'new');
    expect(find.text('Sessions destination'), findsOneWidget);
  });
}
