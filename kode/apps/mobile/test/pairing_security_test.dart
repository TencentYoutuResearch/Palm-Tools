import 'dart:convert';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/endpoint_storage.dart';

/// Endpoints held in memory, with no secure storage underneath.
class _MemoryEndpoints extends EndpointStorage {
  _MemoryEndpoints(this.collection);
  EndpointCollection collection;

  @override
  Future<EndpointCollection> loadCollection() async => collection;

  @override
  Future<void> activate(String key) async {
    collection = collection.activate(key);
  }
}

/// A phone that is not signed in to an account.
class _NoAccount extends AccountNotifier {
  @override
  AccountSession? build() => null;

  @override
  Future<AccountSession?> restore() async => null;
}

/// A loopback sync server that answers each path with the JSON it is given
/// and records what it was asked.
Future<(HttpServer, List<String>, Endpoint)> _serve(
  Map<String, Object> replies,
) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  final asked = <String>[];
  server.listen((req) async {
    asked.add('${req.method} ${req.uri.path}');
    final reply = replies[req.uri.path];
    req.response.statusCode = 200;
    req.response.headers.contentType = ContentType.json;
    req.response.write(jsonEncode(reply ?? const {'status': 'ok'}));
    await req.response.close();
  });
  addTearDown(() => server.close(force: true));
  final endpoint = Endpoint(
    serverUrl: 'http://${server.address.host}:${server.port}',
    token: 'kmob_first',
    deviceId: 'dev_1',
    deviceName: 'Desktop',
  );
  return (server, asked, endpoint);
}

void main() {
  group('PairingInvite address rule', () {
    const code =
        'kode://cloud-pair?server={server}&pairing_id=pair_1&secret=kp_1';
    const secure = 'https%3A%2F%2Fsync.example.com';
    const insecure = 'http%3A%2F%2Fsync.example.com';

    test('a code is read only for a server a phone may connect to', () {
      // Tests run in debug mode, where a local http server is allowed; this
      // is the rule a release phone follows.
      addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);
      PairingInvite.allowInsecurePairingOverride = false;
      expect(
        PairingInvite.tryParseUri(code.replaceFirst('{server}', secure)),
        isNotNull,
      );
      expect(
        PairingInvite.tryParseUri(code.replaceFirst('{server}', insecure)),
        isNull,
      );
      // The rule can be lifted only by the caller, to name what it refused.
      expect(
        PairingInvite.tryParseUri(
          code.replaceFirst('{server}', insecure),
          allowInsecure: true,
        ),
        isNotNull,
      );
      for (final bad in [
        'ftp%3A%2F%2Fsync.example.com',
        'file%3A%2F%2F%2Ftmp%2Fs',
        'sync.example.com',
      ]) {
        expect(
          PairingInvite.tryParseUri(code.replaceFirst('{server}', bad)),
          isNull,
          reason: bad,
        );
      }
    });

    test('the same rule decides an address typed by hand', () {
      addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);
      PairingInvite.allowInsecurePairingOverride = false;
      expect(PairingInvite.allowsServer('https://sync.example.com'), isTrue);
      expect(PairingInvite.allowsServer('http://sync.example.com'), isFalse);
      expect(PairingInvite.allowsServer('sync.example.com'), isFalse);
      expect(PairingInvite.allowsServer(''), isFalse);
    });
  });

  test('a claim keeps the address the phone confirmed', () async {
    final (_, asked, endpoint) = await _serve({
      '/api/v1/pairings/pair_1/claim': {
        // A reply that tries to move the phone to another server.
        'server_url': 'https://other.example.net',
        'access_token': 'kmob_second',
        'device_id': 'dev_9',
        'device_name': 'Other desktop',
      },
    });
    final claimed = await ApiClient.claimPairing(
      PairingInvite(
        serverUrl: endpoint.baseUrl,
        pairingId: 'pair_1',
        secret: 'kp_1',
      ),
    );
    expect(asked, contains('POST /api/v1/pairings/pair_1/claim'));
    expect(claimed.serverUrl, endpoint.baseUrl);
    expect(claimed.token, 'kmob_second');
    expect(claimed.deviceId, 'dev_9');
  });

  test('health reports the capabilities of the server', () async {
    final (_, _, endpoint) = await _serve({
      '/api/v1/healthz': {
        'status': 'ok',
        'version': '0.2.2',
        'capabilities': ['pairing.scopes', 'bindings.rotate'],
      },
    });
    final health = await ApiClient(endpoint).health();
    expect(health, isNotNull);
    expect(health!.version, '0.2.2');
    expect(health.supports(ServerCapability.bindingsRotate), isTrue);
    expect(health.supports(ServerCapability.queueSteer), isFalse);
    expect(await ApiClient(endpoint).healthz(), isTrue);
  });

  test('a server that does not report capabilities names none', () async {
    final (_, _, endpoint) = await _serve({
      '/api/v1/healthz': {'status': 'ok'},
    });
    final health = await ApiClient(endpoint).health();
    expect(health, isNotNull);
    expect(health!.capabilities, isEmpty);
    expect(health.supports(ServerCapability.queueSteer), isFalse);
  });

  test(
    'bootstrap leaves a saved http server alone on a release phone',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final asked = <String>[];
      server.listen((req) async {
        asked.add(req.uri.path);
        req.response.statusCode = 200;
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode({'status': 'ok', 'sessions': []}));
        await req.response.close();
      });
      final endpoint = Endpoint(
        serverUrl: 'http://${server.address.host}:${server.port}',
        token: 'kmob_saved',
        deviceId: 'dev_1',
        deviceName: 'Desktop',
      );
      addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);

      PairingInvite.allowInsecurePairingOverride = false;
      var container = ProviderContainer(
        overrides: [
          endpointStorageProvider.overrideWithValue(
            _MemoryEndpoints(
              EndpointCollection(
                endpoints: [endpoint],
                activeKey: endpoint.storageKey,
              ),
            ),
          ),
          accountProvider.overrideWith(_NoAccount.new),
        ],
      );
      // Nothing is sent to the server; the binding stays for the person to see.
      final chosen = await container.read(endpointBootstrapProvider.future);
      expect(asked, isEmpty);
      expect(chosen?.storageKey, endpoint.storageKey);
      container.dispose();

      // A debug phone may still talk to a local server.
      PairingInvite.allowInsecurePairingOverride = null;
      container = ProviderContainer(
        overrides: [
          endpointStorageProvider.overrideWithValue(
            _MemoryEndpoints(
              EndpointCollection(
                endpoints: [endpoint],
                activeKey: endpoint.storageKey,
              ),
            ),
          ),
          accountProvider.overrideWith(_NoAccount.new),
        ],
      );
      addTearDown(container.dispose);
      await container.read(endpointBootstrapProvider.future);
      expect(asked, containsAll(['/api/v1/healthz', '/api/v1/sessions']));
    },
  );

  group('renewBinding', () {
    final farFuture = DateTime.now()
        .add(const Duration(days: 20))
        .millisecondsSinceEpoch;
    final soon = DateTime.now()
        .add(const Duration(days: 2))
        .millisecondsSinceEpoch;

    test('rotates a binding that is close to expiring', () async {
      final (_, asked, endpoint) = await _serve({
        '/api/v1/healthz': {
          'status': 'ok',
          'capabilities': ['bindings.rotate'],
        },
        '/api/v1/bindings/current': {'expires_at': soon},
        '/api/v1/auth/token': {
          'access_token': 'kmob_rotated',
          'expires_at': farFuture,
        },
      });
      final renewed = await renewBinding(endpoint);
      // The health probe comes first; only then is the binding touched.
      expect(
        asked.where(
          (path) => path.contains('bindings') || path.contains('auth'),
        ),
        ['GET /api/v1/bindings/current', 'POST /api/v1/auth/token'],
      );
      expect(renewed.token, 'kmob_rotated');
      expect(renewed.serverUrl, endpoint.serverUrl);
      expect(renewed.storageKey, endpoint.storageKey);
    });

    test(
      'leaves a binding alone while plenty of its lifetime is left',
      () async {
        final (_, asked, endpoint) = await _serve({
          '/api/v1/healthz': {
            'status': 'ok',
            'capabilities': ['bindings.rotate'],
          },
          '/api/v1/bindings/current': {'expires_at': farFuture},
        });
        final renewed = await renewBinding(endpoint);
        expect(identical(renewed, endpoint), isTrue);
        expect(asked, contains('GET /api/v1/bindings/current'));
        expect(asked.where((path) => path.contains('auth')), isEmpty);
      },
    );

    test('is not attempted on a server that does not rotate tokens', () async {
      final (_, asked, endpoint) = await _serve({});
      final renewed = await renewBinding(endpoint);
      expect(identical(renewed, endpoint), isTrue);
      expect(
        asked.where(
          (path) => path.contains('bindings') || path.contains('auth'),
        ),
        isEmpty,
      );
    });
  });
}
