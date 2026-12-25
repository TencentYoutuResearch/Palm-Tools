import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/account_signout_log.dart';
import 'package:kode_mobile/src/storage/account_storage.dart';
import 'package:kode_mobile/src/storage/endpoint_storage.dart';
import 'package:kode_mobile/src/ui/pair/pair_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _relay = 'https://relay.example.com';

/// A relay session due for a refresh unless [fresh] is set.
AccountSession _session(
  String token, {
  bool fresh = false,
  String serverUrl = _relay,
  String issuer = 'https://id.example.com',
}) => AccountSession(
  serverUrl: serverUrl,
  issuer: issuer,
  email: '',
  userId: 'alice',
  accessToken: 'access-$token',
  refreshToken: token,
  expiresAt: DateTime.now()
      .add(Duration(hours: fresh ? 1 : 0))
      .millisecondsSinceEpoch,
  relaySession: true,
);

Endpoint _desktop(String token) => Endpoint(
  serverUrl: _relay,
  token: token,
  deviceId: 'desk-1',
  deviceName: 'Studio',
  serverKind: Endpoint.relayKind,
);

/// Answers each refresh from a script and remembers which tokens it was
/// asked to refresh. A scripted error is thrown.
class _ScriptedClient extends AccountClient {
  final requested = <String>[];
  final _answers = <Object?>[];

  void answer(Object result) => _answers.add(result);

  /// Answers with [pending] once it completes.
  void answerWith(Future<AccountSession> pending) => _answers.add(pending);

  @override
  Future<AccountSession> refresh(AccountSession session) async {
    requested.add(session.refreshToken);
    final answer = _answers.removeAt(0);
    if (answer is AccountSession) return answer;
    if (answer is Future<AccountSession>) return answer;
    throw answer!;
  }

  @override
  Future<bool> signOut(AccountSession session) async => true;
}

class _FlakyStorage extends AccountStorage {
  AccountSession? saved;
  bool writable = true;
  var writes = 0;

  @override
  Future<AccountSession?> load() async => saved;

  @override
  Future<void> save(AccountSession session) async {
    writes++;
    if (!writable) {
      throw PlatformException(code: 'errSecInteractionNotAllowed');
    }
    saved = session;
  }

  @override
  Future<void> clear() async => saved = null;
}

class _MemorySignOutLog extends AccountSignOutLog {
  final records = <AccountSignOut>[];

  @override
  Future<List<AccountSignOut>> load() async => records;

  @override
  Future<void> record(AccountSignOut signOut) async {
    records.insert(0, signOut);
  }
}

class _MemoryEndpoints extends EndpointStorage {
  EndpointCollection collection;

  _MemoryEndpoints(this.collection);

  @override
  Future<EndpointCollection> loadCollection() async => collection;

  @override
  Future<EndpointCollection> remove(String key) async =>
      collection = collection.remove(key);
}

ProviderContainer _container(
  _ScriptedClient client,
  _FlakyStorage storage, {
  Duration Function(int failures)? delay,
  _MemorySignOutLog? log,
  EndpointStorage? endpoints,
}) {
  final container = ProviderContainer(
    overrides: [
      accountClientProvider.overrideWithValue(client),
      accountStorageProvider.overrideWithValue(storage),
      if (delay != null) accountRetryDelayProvider.overrideWithValue(delay),
      if (log != null) accountSignOutLogProvider.overrideWithValue(log),
      if (endpoints != null)
        endpointStorageProvider.overrideWithValue(endpoints),
    ],
  );
  addTearDown(container.dispose);
  return container;
}

/// The relay answers [error] first and a fresh session with `kr1.s.1` next.
Future<_ScriptedClient> _failingOnce(Object error) async => _ScriptedClient()
  ..answer(error)
  ..answer(_session('kr1.s.1', fresh: true));

/// Lets a zero-delay retry timer run.
Future<void> _retryRuns() =>
    Future<void>.delayed(const Duration(milliseconds: 20));

class _LoopbackHttpOverrides extends HttpOverrides {}

/// flutter_test answers every request with 400. The sign-in provider below
/// is a loopback server and needs the real client.
Future<void> _realHttp(Future<void> Function() body) =>
    HttpOverrides.runWithHttpOverrides(body, _LoopbackHttpOverrides());

/// The sign-in provider's token endpoint with one scripted answer.
class _Provider {
  _Provider._(this._server);

  final HttpServer _server;

  String get issuer => 'http://${_server.address.host}:${_server.port}';

  static Future<_Provider> start(int status, Map<String, dynamic> body) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      await request.drain<void>();
      request.response
        ..statusCode = status
        ..headers.contentType = ContentType.json;
      await (request.response..write(jsonEncode(body))).close();
    });
    return _Provider._(server);
  }

  Future<void> close() => _server.close(force: true);
}

void main() {
  group('refresh answers', () {
    final refused = ApiException(
      401,
      'refresh_replayed',
      'refresh token already used; session revoked',
    );

    test('a refused refresh token signs out and records why', () async {
      final client = _ScriptedClient()..answer(refused);
      final storage = _FlakyStorage()..saved = _session('kr1.s.0');
      final log = _MemorySignOutLog();
      final qr = Endpoint(
        serverUrl: 'https://sync.example.com',
        token: 'kp_qr',
        deviceId: 'dev',
        deviceName: 'Home',
        serverKind: 'kode-sync-server',
      );
      final relay = _desktop('access-kr1.s.0');
      final container = _container(
        client,
        storage,
        delay: (_) => const Duration(minutes: 5),
        log: log,
        endpoints: _MemoryEndpoints(
          EndpointCollection(
            endpoints: [relay, qr],
            activeKey: relay.storageKey,
          ),
        ),
      );
      final notifier = container.read(accountProvider.notifier);
      container.read(endpointProvider.notifier).state = relay;
      container.read(savedEndpointsProvider.notifier).state = [relay, qr];

      expect(await notifier.restore(), isNull);
      expect(container.read(accountProvider), isNull);
      expect(storage.saved, isNull, reason: 'the stored session is dropped');
      expect(
        container.read(savedEndpointsProvider),
        [qr],
        reason: 'account desktops go with the account; QR bindings stay',
      );
      expect(container.read(endpointProvider), qr, reason: 'the next binding');
      final record = log.records.single;
      expect(record.reason, AccountSignOutReason.refreshRejected);
      expect(record.status, 401);
      expect(record.code, 'refresh_replayed');
      expect(
        DateTime.now().difference(record.at),
        lessThan(const Duration(minutes: 1)),
      );
    });

    for (final error in [
      ApiException(400, 'bad_request', 'malformed request'),
      ApiException(403, 'forbidden', 'blocked'),
      ApiException(404, 'not_found', 'this relay does not issue sessions'),
      ApiException(429, 'rate_limited', 'too many attempts'),
      ApiException(500, 'http_500', 'The account relay returned 500.'),
      ApiException(502, 'http_502', 'bad gateway'),
      ApiException(503, 'identity_unavailable', 'retry shortly'),
    ]) {
      final label = 'HTTP ${error.status} ${error.error}';
      test('$label keeps the session and retries', () async {
        final client = await _failingOnce(error);
        final storage = _FlakyStorage()..saved = _session('kr1.s.0');
        final log = _MemorySignOutLog();
        final container = _container(
          client,
          storage,
          delay: (_) => Duration.zero,
          log: log,
        );
        final relay = _desktop('access-kr1.s.0');
        container.read(endpointProvider.notifier).state = relay;
        container.read(savedEndpointsProvider.notifier).state = [relay];
        final notifier = container.read(accountProvider.notifier);

        final kept = await notifier.restore();
        expect(kept?.refreshToken, 'kr1.s.0', reason: 'still signed in');
        expect(container.read(accountProvider), isNotNull);
        expect(storage.saved?.refreshToken, 'kr1.s.0');
        expect(container.read(savedEndpointsProvider), [relay]);
        expect(log.records, isEmpty);

        await _retryRuns();
        expect(client.requested, ['kr1.s.0', 'kr1.s.0']);
        expect(container.read(accountProvider)!.refreshToken, 'kr1.s.1');
        expect(storage.saved?.refreshToken, 'kr1.s.1');
        expect(container.read(endpointProvider)!.token, 'access-kr1.s.1');
        expect(log.records, isEmpty);
      });
    }

    for (final error in [
      DioException(
        requestOptions: RequestOptions(path: '$_relay/api/v1/auth/token'),
        type: DioExceptionType.receiveTimeout,
        message: 'The request took longer than 15 seconds.',
      ),
      DioException(
        requestOptions: RequestOptions(path: '$_relay/api/v1/auth/token'),
        type: DioExceptionType.connectionError,
        message: 'The connection errored.',
      ),
      const SocketException('Connection reset by peer'),
      TimeoutException('after 0:00:15'),
      StateError('a 2xx answer without tokens'),
    ]) {
      test('${error.runtimeType} keeps the session and retries', () async {
        final client = await _failingOnce(error);
        final storage = _FlakyStorage()..saved = _session('kr1.s.0');
        final log = _MemorySignOutLog();
        final container = _container(
          client,
          storage,
          delay: (_) => Duration.zero,
          log: log,
        );
        final notifier = container.read(accountProvider.notifier);

        expect((await notifier.restore())?.refreshToken, 'kr1.s.0');
        expect(storage.saved?.refreshToken, 'kr1.s.0');
        await _retryRuns();
        expect(client.requested, ['kr1.s.0', 'kr1.s.0']);
        expect(container.read(accountProvider)!.refreshToken, 'kr1.s.1');
        expect(log.records, isEmpty);
      });
    }

    test(
      'a refresh that lands after a sign-out cannot bring the session back',
      () async {
        final pending = Completer<AccountSession>();
        final client = _ScriptedClient()..answerWith(pending.future);
        final storage = _FlakyStorage()..saved = _session('kr1.s.0');
        final log = _MemorySignOutLog();
        final relay = _desktop('access-kr1.s.0');
        final container = _container(
          client,
          storage,
          log: log,
          endpoints: _MemoryEndpoints(const EndpointCollection().upsert(relay)),
        );
        final notifier = container.read(accountProvider.notifier);
        container.read(endpointProvider.notifier).state = relay;
        container.read(savedEndpointsProvider.notifier).state = [relay];

        final refreshing = notifier.restore();
        await Future<void>.delayed(Duration.zero);
        await notifier.signOut();
        pending.complete(_session('kr1.s.1', fresh: true));

        expect(await refreshing, isNull);
        expect(container.read(accountProvider), isNull);
        expect(storage.saved, isNull);
        expect(container.read(savedEndpointsProvider), isEmpty);
        expect(log.records.single.reason, AccountSignOutReason.user);
      },
    );

    test('callers wait for the retry delay after a failure', () async {
      final client = await _failingOnce(ApiException(503, 'upstream', 'down'));
      final storage = _FlakyStorage()..saved = _session('kr1.s.0');
      final container = _container(
        client,
        storage,
        delay: (_) => const Duration(minutes: 5),
      );
      final notifier = container.read(accountProvider.notifier);
      await notifier.restore();

      final again = await notifier.ensureFresh();
      expect(again?.refreshToken, 'kr1.s.0');
      expect(client.requested, hasLength(1), reason: 'no second request yet');
    });
  });

  group('retries', () {
    test('the delay grows with each failure and stops at 15 minutes', () {
      expect(
        [
          for (var failures = 0; failures <= 7; failures++)
            accountRetryDelay(failures).inSeconds,
        ],
        [30, 30, 60, 120, 240, 480, 900, 900],
      );
    });
  });

  group('stored session', () {
    test('a session the storage cannot take is still the one in use', () async {
      final client = _ScriptedClient()
        ..answer(_session('kr1.s.1', fresh: true))
        ..answer(_session('kr1.s.2', fresh: true));
      final storage = _FlakyStorage()
        ..saved = _session('kr1.s.0')
        ..writable = false;
      final container = _container(client, storage);
      final notifier = container.read(accountProvider.notifier);

      final current = await notifier.restore();
      expect(current?.refreshToken, 'kr1.s.1');
      expect(storage.writes, 1, reason: 'the write was attempted');
      expect(storage.saved?.refreshToken, 'kr1.s.0', reason: 'and refused');

      // The next refresh presents the pair the relay already issued, never
      // the spent token that is still stored.
      container.read(accountProvider.notifier).state = current!.copyWith(
        expiresAt: 1,
      );
      await notifier.ensureFresh();
      expect(client.requested, ['kr1.s.0', 'kr1.s.1']);
      expect(container.read(accountProvider)!.refreshToken, 'kr1.s.2');
    });

    test('the stored copy is written once the storage takes it', () async {
      final client = _ScriptedClient()
        ..answer(_session('kr1.s.1', fresh: true))
        ..answer(_session('kr1.s.2', fresh: true));
      final storage = _FlakyStorage()
        ..saved = _session('kr1.s.0')
        ..writable = false;
      final container = _container(client, storage);
      final notifier = container.read(accountProvider.notifier);
      await notifier.restore();
      expect(storage.saved?.refreshToken, 'kr1.s.0');

      // The phone is unlocked and back in the foreground.
      storage.writable = true;
      container.read(appForegroundProvider.notifier).state = false;
      container.read(appForegroundProvider.notifier).state = true;
      await _retryRuns();
      expect(storage.saved?.refreshToken, 'kr1.s.1');

      // A later rotation replaces the copy that was still waiting.
      storage.writable = false;
      container.read(accountProvider.notifier).state = storage.saved!.copyWith(
        expiresAt: 1,
      );
      await notifier.ensureFresh();
      storage.writable = true;
      await notifier.ensureFresh();
      await _retryRuns();
      expect(storage.saved?.refreshToken, 'kr1.s.2');
    });

    test('signing in does not depend on the storage', () async {
      final storage = _FlakyStorage()..writable = false;
      final container = _container(_ScriptedClient(), storage);
      final session = _session('kr1.s.0', fresh: true);

      await container.read(accountProvider.notifier).signIn(session);
      expect(container.read(accountProvider)!.refreshToken, 'kr1.s.0');
      expect(storage.saved, isNull);
    });
  });

  group('refusal codes', () {
    AccountSession at(String issuer) =>
        _session('cb-refresh', issuer: issuer).copyWith(relaySession: false);

    test('a provider invalid_grant is the same refusal as a relay 401', () {
      _realHttp(() async {
        final provider = await _Provider.start(400, {
          'error': 'invalid_grant',
          'error_description': 'refreshed by other process',
        });
        addTearDown(provider.close);
        await expectLater(
          AccountClient().refresh(at(provider.issuer)),
          throwsA(
            isA<ApiException>()
                .having((e) => e.status, 'status', 401)
                .having((e) => e.error, 'error', 'invalid_grant'),
          ),
        );
      });
    });

    test('any other provider 400 is left alone', () {
      _realHttp(() async {
        final provider = await _Provider.start(400, {
          'error': 'invalid_request',
          'error_description': 'missing grant_type',
        });
        addTearDown(provider.close);
        await expectLater(
          AccountClient().refresh(at(provider.issuer)),
          throwsA(
            isA<ApiException>()
                .having((e) => e.status, 'status', 400)
                .having((e) => e.error, 'error', 'invalid_request'),
          ),
        );
      });
    });

    test('the relay reason for a 401 is kept', () {
      _realHttp(() async {
        final provider = await _Provider.start(401, {
          'error': 'refresh_replayed',
          'detail': 'refresh token already used; session revoked',
        });
        addTearDown(provider.close);
        await expectLater(
          AccountClient().refresh(
            _session('kr1.s.0', serverUrl: provider.issuer),
          ),
          throwsA(
            isA<ApiException>()
                .having((e) => e.status, 'status', 401)
                .having((e) => e.error, 'error', 'refresh_replayed'),
          ),
        );
      });
    });
  });

  group('secure storage', () {
    test(
      'the session is writable while locked and deleted however it was saved',
      () {
        expect(
          AccountStorage.iOSOptions.toMap()['accessibility'],
          'first_unlock_this_device',
        );
        expect(
          AccountStorage.anyAccessibility.toMap(),
          isNot(contains('accessibility')),
        );
      },
    );
  });

  group('sign-out log', () {
    test('keeps the newest sign-outs on this phone', () async {
      SharedPreferences.setMockInitialValues({});
      final log = AccountSignOutLog();
      for (var index = 0; index < AccountSignOutLog.keep + 2; index++) {
        await log.record(
          AccountSignOut(
            at: DateTime.fromMillisecondsSinceEpoch(index),
            reason: AccountSignOutReason.refreshRejected,
            status: 401,
            code: 'refresh_replayed',
            deviceName: 'iPhone',
          ),
        );
      }
      final kept = await AccountSignOutLog().load();
      expect(kept, hasLength(AccountSignOutLog.keep));
      expect(kept.first.at.millisecondsSinceEpoch, AccountSignOutLog.keep + 1);
      expect(kept.last.at.millisecondsSinceEpoch, 2);
      expect(kept.first.reason, AccountSignOutReason.refreshRejected);
      expect(kept.first.toString(), contains('(401 refresh_replayed)'));
    });

    test('a sign-out the user asked for names no answer', () {
      final signOut = AccountSignOut(
        at: DateTime.fromMillisecondsSinceEpoch(0, isUtc: true),
        reason: AccountSignOutReason.user,
      );
      expect(signOut.toString(), 'user at 1970-01-01T00:00:00.000Z on ');
      expect(
        AccountSignOut.fromJson(signOut.toJson()).reason,
        AccountSignOutReason.user,
      );
      expect(
        () => AccountSignOut.fromJson({'at': 0, 'reason': 'retired'}),
        throwsFormatException,
      );
    });
  });

  group('pairing screen', () {
    Future<void> pump(WidgetTester tester, AccountSignOut? last) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            lastAccountSignOutProvider.overrideWith((ref) async => last),
          ],
          child: const MaterialApp(home: PairScreen()),
        ),
      );
      await tester.pump();
    }

    const notice = ValueKey('account-sign-out-notice');

    testWidgets('a sign-out nobody asked for is explained', (tester) async {
      await pump(
        tester,
        AccountSignOut(
          at: DateTime(2026, 12, 24, 11, 2),
          reason: AccountSignOutReason.refreshRejected,
          status: 401,
          code: 'refresh_replayed',
        ),
      );
      expect(find.byKey(notice), findsOneWidget);
      expect(find.textContaining('HTTP 401, refresh_replayed'), findsOneWidget);
    });

    testWidgets('a sign-out the user chose needs no explanation', (
      tester,
    ) async {
      await pump(tester, null);
      expect(find.byKey(notice), findsNothing);
      await pump(
        tester,
        AccountSignOut(
          at: DateTime(2026, 12, 24),
          reason: AccountSignOutReason.user,
        ),
      );
      expect(find.byKey(notice), findsNothing);
    });
  });
}
