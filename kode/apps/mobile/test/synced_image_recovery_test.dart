import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_roster.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/session_images.dart';
import 'package:kode_mobile/src/ui/bots/bot_avatar.dart';
import 'package:kode_mobile/src/ui/sessions/synced_image.dart';
import 'package:kode_mobile/src/ui/theme.dart';

const _imgA = '0123456789abcdef0123456789abcdef';
const _imgB = 'fedcba9876543210fedcba9876543210';
const _imgC = 'abcdef0123456789abcdef0123456789';
const _imgD = '11223344556677889900aabbccddeeff';
const _imgE = '223344556677889900aabbccddeeff11';

// Minimal valid 1x1 transparent PNG.
final _validPngBytes = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
);

Endpoint _endpoint(String deviceId) => Endpoint(
  serverUrl: 'https://sync.example.com',
  token: 'test-token',
  deviceId: deviceId,
  deviceName: 'Desktop $deviceId',
);

class _StubApi extends ApiClient {
  _StubApi(super.endpoint);
}

class _FakeSessionImageStore extends SessionImageStore {
  _FakeSessionImageStore(super.dir) : super.withCacheDirectory();

  int fetchCalls = 0;
  int evictCalls = 0;
  Future<File> Function(SessionImageRef ref, ApiClient api)? onFetch;

  @override
  Future<File> fetch(SessionImageRef ref, ApiClient api) {
    fetchCalls++;
    return onFetch!(ref, api);
  }

  @override
  Future<void> evict(SessionImageRef ref) async {
    evictCalls++;
  }
}

class _EmptySessions extends SessionsNotifier {
  @override
  Future<List<SessionDto>> build() async => const <SessionDto>[];
}

void main() {
  setUp(resetSyncedImageCachesForTest);
  tearDown(resetSyncedImageCachesForTest);

  testWidgets(
    'SyncedImage recovers from 404 when retry epoch bumps (pull-to-refresh / reconnect)',
    (tester) async {
      final tmp = Directory.systemTemp.createTempSync('kode-synced-img-epoch-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final validFile = File('${tmp.path}/valid.png')
        ..writeAsBytesSync(_validPngBytes);

      var shouldFail = true;
      final store = _FakeSessionImageStore(tmp)
        ..onFetch = (ref, api) async {
          if (shouldFail) {
            throw ApiException(404, 'not_found', 'not synced yet');
          }
          return validFile;
        };

      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(_StubApi(_endpoint('host-1'))),
          sessionImageStoreProvider.overrideWithValue(store),
        ],
      );
      addTearDown(container.dispose);

      const ref = SessionImageRef(id: _imgA, mime: 'image/png', size: 67);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: Scaffold(
              body: SizedBox(
                width: 48,
                height: 48,
                child: SyncedImage(
                  imageRef: ref,
                  fallback: (_) => const Text('FALLBACK'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(store.fetchCalls, 1);
      expect(find.text('FALLBACK'), findsOneWidget);
      expect(find.byType(Image), findsNothing);

      // Server recovers; bumping syncedImageRetryEpochProvider immediately retries.
      shouldFail = false;
      container.read(syncedImageRetryEpochProvider.notifier).state++;
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)),
      );
      await tester.pump();

      expect(store.fetchCalls, 2);
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'SyncedImage respects short backoff on immediate rebuild and retries after cooldown or retryToken refresh',
    (tester) async {
      final tmp = Directory.systemTemp.createTempSync(
        'kode-synced-img-backoff-',
      );
      addTearDown(() => tmp.deleteSync(recursive: true));
      final validFile = File('${tmp.path}/valid.png')
        ..writeAsBytesSync(_validPngBytes);

      var now = DateTime.utc(2026, 12, 15, 12, 0, 0);
      syncedImageNow = () => now;

      var shouldFail = true;
      final store = _FakeSessionImageStore(tmp)
        ..onFetch = (ref, api) async {
          if (shouldFail) {
            throw ApiException(503, 'unavailable', 'transient');
          }
          return validFile;
        };

      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(_StubApi(_endpoint('host-1'))),
          sessionImageStoreProvider.overrideWithValue(store),
        ],
      );
      addTearDown(container.dispose);

      const imageRef = SessionImageRef(id: _imgB, mime: 'image/png', size: 67);
      Widget buildTree(Object retryToken) => UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: KillLaTheme.dark(),
          home: Scaffold(
            body: SizedBox(
              width: 48,
              height: 48,
              child: SyncedImage(
                imageRef: imageRef,
                retryToken: retryToken,
                fallback: (_) => const Text('FALLBACK'),
              ),
            ),
          ),
        ),
      );

      await tester.pumpWidget(buildTree('roster-v1'));
      await tester.pump();
      expect(store.fetchCalls, 1);
      expect(find.text('FALLBACK'), findsOneWidget);

      // Rebuilding within backoff window (1s < 3s) with same token does not spam.
      now = now.add(const Duration(seconds: 1));
      await tester.pumpWidget(buildTree('roster-v1'));
      await tester.pump();
      expect(store.fetchCalls, 1);

      // Refreshing retryToken (e.g. roster reload) bypasses backoff immediately.
      await tester.pumpWidget(buildTree('roster-v2'));
      await tester.pump();
      expect(store.fetchCalls, 2);

      // Advancing past cooldown window lets ordinary rebuild retry and succeed.
      shouldFail = false;
      now = now.add(const Duration(seconds: 10));
      await tester.pumpWidget(buildTree('roster-v2'));
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)),
      );
      await tester.pump();

      expect(store.fetchCalls, 3);
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'SyncedImage evicts corrupt undecodable files from cache and self-heals on retry',
    (tester) async {
      final tmp = Directory.systemTemp.createTempSync(
        'kode-synced-img-corrupt-',
      );
      addTearDown(() => tmp.deleteSync(recursive: true));
      final corruptFile = File('${tmp.path}/corrupt.png')
        ..writeAsBytesSync(utf8.encode('<html>not a png</html>'));
      final validFile = File('${tmp.path}/valid.png')
        ..writeAsBytesSync(_validPngBytes);

      var returnCorrupt = true;
      final store = _FakeSessionImageStore(tmp)
        ..onFetch = (ref, api) async => returnCorrupt ? corruptFile : validFile;

      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(_StubApi(_endpoint('host-1'))),
          sessionImageStoreProvider.overrideWithValue(store),
        ],
      );
      addTearDown(container.dispose);

      const imageRef = SessionImageRef(id: _imgC, mime: 'image/png', size: 67);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: Scaffold(
              body: SizedBox(
                width: 48,
                height: 48,
                child: SyncedImage(
                  imageRef: imageRef,
                  fallback: (_) => const Text('FALLBACK'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      // The decoder runs outside the widget test's fake clock.
      Future<void> pumpUntil(bool Function() ready) async {
        final timeout = Stopwatch()..start();
        while (!ready() && timeout.elapsed < const Duration(seconds: 3)) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 20)),
          );
          await tester.pump();
        }
      }

      await pumpUntil(() => store.evictCalls > 0);

      expect(store.fetchCalls, 1);
      expect(store.evictCalls, greaterThanOrEqualTo(1));
      expect(find.text('FALLBACK'), findsOneWidget);
      expect(tester.takeException(), isNull);

      // Next retry must re-fetch (not reuse corrupt file from in-memory cache).
      returnCorrupt = false;
      container.read(syncedImageRetryEpochProvider.notifier).state++;
      await tester.pump();
      await pumpUntil(() => find.byType(Image).evaluate().isNotEmpty);

      expect(store.fetchCalls, 2);
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'BotAvatar displays roster avatar_image offline and falls back cleanly for non-raster mime',
    (tester) async {
      final tmp = Directory.systemTemp.createTempSync('kode-bot-avatar-svg-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final validFile = File('${tmp.path}/fox.png')
        ..writeAsBytesSync(_validPngBytes);

      final store = _FakeSessionImageStore(tmp)
        ..onFetch = (ref, api) async => validFile;

      const rasterRef = SessionImageRef(id: _imgD, mime: 'image/png', size: 67);
      const svgRef = SessionImageRef(
        id: '99999999999999999999999999999999',
        mime: 'image/svg+xml',
        size: 128,
      );
      const roster = BotRoster(
        revision: 1,
        bots: [
          BotRosterEntry(id: 'fox', name: '小狐狸', avatarImage: rasterRef),
          BotRosterEntry(id: 'owl', name: '猫头鹰', avatarImage: svgRef),
        ],
      );

      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWithValue(_StubApi(_endpoint('host-1'))),
          sessionImageStoreProvider.overrideWithValue(store),
          botRosterProvider.overrideWith((ref) async => roster),
          sessionsProvider.overrideWith(_EmptySessions.new),
        ],
      );
      addTearDown(container.dispose);
      await container.read(botRosterProvider.future);
      await container.read(sessionsProvider.future);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const Scaffold(
              body: Row(
                children: [
                  BotAvatar(botId: 'fox', size: 36),
                  BotAvatar(botId: 'owl', size: 36),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)),
      );
      await tester.pump();

      // Offline fox renders synced raster image; SVG owl skips fetch and shows initial.
      expect(store.fetchCalls, 1);
      expect(find.byType(Image), findsOneWidget);
      expect(find.text('猫'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'SyncedImage recovers from 404 when endpoint/apiClient rebinds to a host',
    (tester) async {
      final tmp = Directory.systemTemp.createTempSync(
        'kode-synced-img-rebind-',
      );
      addTearDown(() => tmp.deleteSync(recursive: true));
      final validFile = File('${tmp.path}/rebind.png')
        ..writeAsBytesSync(_validPngBytes);

      final store = _FakeSessionImageStore(tmp)
        ..onFetch = (ref, api) async {
          if (api.endpoint.deviceId == 'host-1') {
            throw ApiException(404, 'not_found', 'host-1 missing');
          }
          return validFile;
        };

      final container = ProviderContainer(
        overrides: [
          endpointProvider.overrideWith((ref) => _endpoint('host-1')),
          sessionImageStoreProvider.overrideWithValue(store),
        ],
      );
      addTearDown(container.dispose);

      const imageRef = SessionImageRef(id: _imgE, mime: 'image/png', size: 67);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: Scaffold(
              body: SizedBox(
                width: 48,
                height: 48,
                child: SyncedImage(
                  imageRef: imageRef,
                  fallback: (_) => const Text('FALLBACK'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(store.fetchCalls, 1);
      expect(find.text('FALLBACK'), findsOneWidget);

      // Rebinding to host-2 creates a new ApiClient and retries immediately.
      container.read(endpointProvider.notifier).state = _endpoint('host-2');
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)),
      );
      await tester.pump();

      expect(store.fetchCalls, 2);
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
