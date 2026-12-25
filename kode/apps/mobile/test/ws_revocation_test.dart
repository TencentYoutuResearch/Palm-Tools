import 'dart:convert';

import 'package:flutter/material.dart';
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

const _relay = 'https://relay.example.com';

AccountSession _session(String token, {bool fresh = false}) => AccountSession(
  serverUrl: _relay,
  issuer: 'https://id.example.com',
  email: '',
  userId: 'alice',
  accessToken: 'access-$token',
  refreshToken: token,
  expiresAt: DateTime.now()
      .add(Duration(hours: fresh ? 1 : 0))
      .millisecondsSinceEpoch,
  relaySession: true,
);

Endpoint _desktop() => Endpoint(
  serverUrl: _relay,
  token: 'access-kr1.s.0',
  deviceId: 'desk-1',
  deviceName: 'Studio',
  serverKind: Endpoint.relayKind,
);

Endpoint _paired() => Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'kmob_test',
  deviceId: 'worker-a',
  deviceName: 'Office Mac',
  serverKind: 'kode-sync-server',
);

/// Answers a forced refresh with either a new pair or the refusal itself.
class _ScriptedClient extends AccountClient {
  _ScriptedClient(this.answer);

  final Object? answer;
  final requested = <String>[];

  @override
  Future<AccountSession> refresh(AccountSession session) async {
    requested.add(session.refreshToken);
    if (answer != null) throw answer!;
    return _session('kr1.s.1', fresh: true);
  }

  @override
  Future<bool> signOut(AccountSession session) async => true;
}

class _MemoryStorage extends AccountStorage {
  AccountSession? saved;

  @override
  Future<AccountSession?> load() async => saved;

  @override
  Future<void> save(AccountSession session) async => saved = session;

  @override
  Future<void> clear() async => saved = null;
}

class _MemoryLog extends AccountSignOutLog {
  final records = <AccountSignOut>[];

  @override
  Future<List<AccountSignOut>> load() async => records;

  @override
  Future<void> record(AccountSignOut signOut) async {
    records.insert(0, signOut);
  }
}

class _MemoryEndpoints extends EndpointStorage {
  _MemoryEndpoints(this.collection);

  EndpointCollection collection;

  @override
  Future<EndpointCollection> loadCollection() async => collection;

  @override
  Future<EndpointCollection> remove(String key) async =>
      collection = collection.remove(key);
}

ProviderContainer _container(
  _ScriptedClient client,
  _MemoryLog log, {
  List<Endpoint>? endpoints,
}) {
  final saved = endpoints ?? [_desktop()];
  final storage = _MemoryEndpoints(
    EndpointCollection(endpoints: saved, activeKey: saved.first.storageKey),
  );
  final container = ProviderContainer(
    overrides: [
      accountClientProvider.overrideWithValue(client),
      accountStorageProvider.overrideWithValue(_MemoryStorage()),
      accountSignOutLogProvider.overrideWithValue(log),
      endpointStorageProvider.overrideWithValue(storage),
      accountRetryDelayProvider.overrideWithValue(
        (_) => const Duration(minutes: 5),
      ),
    ],
  );
  addTearDown(container.dispose);
  addTearDown(() => ApiAuthObserver.register(null));
  return container;
}

Map<String, dynamic> _frame(String type, [Map<String, dynamic>? payload]) => {
  'protocol_version': 'kode.json/v1',
  'schema_version': 1,
  'session_id': 0,
  'ts': 1,
  'type': type,
  'payload': payload ?? const <String, dynamic>{},
};

void main() {
  group('business 401', () {
    test(
      'one forced refresh repairs a token before its expiry timer',
      () async {
        final client = _ScriptedClient(null);
        final log = _MemoryLog();
        final container = _container(client, log);
        final notifier = container.read(accountProvider.notifier);
        await notifier.signIn(_session('kr1.s.0', fresh: true));
        container.read(endpointProvider.notifier).state = _desktop();

        expect(client.requested, isEmpty, reason: 'no refresh was due yet');
        ApiAuthObserver.notify(
          ApiException(401, 'unauthorized', 'session revoked'),
        );
        await Future<void>.delayed(const Duration(milliseconds: 30));

        expect(client.requested, ['kr1.s.0']);
        expect(container.read(accountProvider)!.refreshToken, 'kr1.s.1');
        expect(container.read(endpointProvider)!.token, 'access-kr1.s.1');
        expect(
          log.records,
          isEmpty,
          reason: 'a repaired session stays signed in',
        );
      },
    );

    test(
      'a refused refresh signs the phone out for the pairing screen',
      () async {
        final refusal = ApiException(401, 'unauthorized', 'session revoked');
        final client = _ScriptedClient(refusal);
        final log = _MemoryLog();
        final container = _container(client, log);
        final notifier = container.read(accountProvider.notifier);
        await notifier.signIn(_session('kr1.s.0', fresh: true));
        container.read(endpointProvider.notifier).state = _desktop();
        container.read(savedEndpointsProvider.notifier).state = [_desktop()];

        ApiAuthObserver.notify(refusal);
        await Future<void>.delayed(const Duration(milliseconds: 30));

        expect(client.requested, ['kr1.s.0']);
        expect(container.read(accountProvider), isNull);
        expect(
          container.read(endpointProvider),
          isNull,
          reason: 'router to /pair',
        );
        expect(container.read(savedEndpointsProvider), isEmpty);
        final record = log.records.single;
        expect(record.reason, AccountSignOutReason.refreshRejected);
        expect(record.status, 401);
        expect(record.code, 'unauthorized');
        for (final forbidden in [
          'access_token',
          'refresh_token',
          'kr1.s.0',
          'kr1.s.1',
          'session_id',
        ]) {
          expect(jsonEncode(record.toJson()), isNot(contains(forbidden)));
          expect(record.toString(), isNot(contains(forbidden)));
        }
      },
    );

    test('a QR binding is never swept away by an account refusal', () async {
      final refusal = ApiException(401, 'refresh_replayed', 'replayed');
      final client = _ScriptedClient(refusal);
      final log = _MemoryLog();
      final container = _container(
        client,
        log,
        endpoints: [_desktop(), _paired()],
      );
      await container
          .read(accountProvider.notifier)
          .signIn(_session('kr1.s.0', fresh: true));
      container.read(savedEndpointsProvider.notifier).state = [
        _desktop(),
        _paired(),
      ];
      ApiAuthObserver.notify(refusal);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(
        [
          for (final endpoint in container.read(savedEndpointsProvider))
            endpoint.storageKey,
        ],
        [_paired().storageKey],
      );
    });
  });

  group('revocation frames', () {
    test('binding.revoked stops the reconnect backoff loop', () {
      final ws = WSClient(_paired());
      addTearDown(ws.dispose);
      final seen = <String>[];
      ws.onRevocation = (type, payload) {
        seen.add(type);
        ws.markRevoked();
      };
      ws.debugHandleFrame(
        _frame('binding.revoked', {'binding_id': 'binding-1'}),
      );
      expect(seen, ['binding.revoked']);
      expect(ws.revoked, isTrue);
      expect(ws.hasReconnectTimer, isFalse);
      ws.connect();
      expect(ws.hasReconnectTimer, isFalse, reason: 'no new backoff timer');
    });

    test('worker.removed reaches the observer even with a stale seq', () {
      final ws = WSClient(_paired());
      addTearDown(ws.dispose);
      final seen = <String>[];
      ws.onRevocation = (type, payload) => seen.add(type);
      ws.debugHandleFrame({
        ..._frame('worker.removed', {'worker_id': 'worker-a'}),
        'seq': 1,
      });
      expect(seen, ['worker.removed']);
      expect(
        ws.revoked,
        isFalse,
        reason: 'the observer verifies before giving up',
      );
    });
  });

  group('pairing-screen notice', () {
    Future<void> pump(WidgetTester tester, AccountSignOut? last) async {
      await tester.pumpWidget(
        ProviderScope(
          key: UniqueKey(),
          overrides: [
            lastAccountSignOutProvider.overrideWith((ref) async => last),
          ],
          child: const MaterialApp(home: PairScreen()),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('a replayed token is explained without any credential', (
      tester,
    ) async {
      await pump(
        tester,
        AccountSignOut(
          at: DateTime(2026, 12, 24, 11, 2),
          reason: AccountSignOutReason.refreshRejected,
          status: 401,
          code: 'refresh_replayed',
        ),
      );
      expect(
        find.byKey(const ValueKey('account-sign-out-notice')),
        findsOneWidget,
      );
      expect(find.textContaining('token replay protection'), findsOneWidget);
      expect(find.textContaining('HTTP 401, refresh_replayed'), findsOneWidget);
      final notice = find.byKey(const ValueKey('account-sign-out-notice'));
      for (final forbidden in [
        'access_token',
        'refresh_token',
        'kmob_',
        'kdev_',
        'secret',
        'session_id',
      ]) {
        expect(
          find.descendant(of: notice, matching: find.textContaining(forbidden)),
          findsNothing,
        );
      }
      await tester.tap(find.byTooltip('Dismiss notice'));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('account-sign-out-notice')),
        findsNothing,
      );
    });

    testWidgets('a revoked session reads as a human explanation', (
      tester,
    ) async {
      await pump(
        tester,
        AccountSignOut(
          at: DateTime(2026, 12, 24, 11, 2),
          reason: AccountSignOutReason.refreshRejected,
          status: 401,
          code: 'session_revoked',
        ),
      );
      expect(
        find.textContaining('was signed out on another device'),
        findsOneWidget,
      );
      expect(find.textContaining('HTTP 401, session_revoked'), findsOneWidget);
    });
  });
}
