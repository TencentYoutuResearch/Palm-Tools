import 'dart:async';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/attachments.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/storage/session_artifacts.dart';
import 'package:kode_mobile/src/ui/sessions/attachment_views.dart';
import 'package:kode_mobile/src/ui/sessions/session_file_opener.dart';
import 'package:video_player/video_player.dart';

class _FakeVideoController extends ValueNotifier<VideoPlayerValue>
    implements VideoPlayerController {
  _FakeVideoController({
    required this.source,
    this.initFuture,
    this.failInitialize = false,
  }) : super(const VideoPlayerValue.uninitialized());

  final String source;
  final Future<void>? initFuture;
  final bool failInitialize;
  bool initialized = false;
  int disposeCount = 0;

  @override
  int get playerId => VideoPlayerController.kUninitializedPlayerId;

  @override
  Future<void> initialize() async {
    if (initFuture != null) {
      await initFuture;
    }
    if (failInitialize) {
      throw const FormatException('corrupt video stream');
    }
    initialized = true;
    value = const VideoPlayerValue(
      duration: Duration(seconds: 12),
      size: Size(640, 360),
      isInitialized: true,
    );
  }

  void emitRuntimeError(String description) {
    value = VideoPlayerValue.erroneous(description);
  }

  @override
  Future<void> play() async {
    value = value.copyWith(isPlaying: true);
  }

  @override
  Future<void> pause() async {
    value = value.copyWith(isPlaying: false);
  }

  @override
  Future<void> dispose() async {
    disposeCount++;
    super.dispose();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeMediaApi extends ApiClient {
  _FakeMediaApi({
    required this.bytes,
    required this.statBuilder,
  }) : super(
         Endpoint(
           serverUrl: 'https://bridge.example',
           token: 'test-token',
           deviceId: 'worker-a',
           deviceName: 'Desktop',
         ),
       );

  List<int> bytes;
  Future<SessionFsEntry> Function(int sessionId, String path) statBuilder;
  int downloadCount = 0;

  @override
  Future<Map<String, String>> mediaHeaders() async => const {};

  @override
  Future<SessionFsEntry> statSessionFile(int sessionId, String path) =>
      statBuilder(sessionId, path);

  @override
  Future<int> downloadSessionFile(
    int sessionId,
    String path,
    IOSink sink, {
    void Function(int received, int? total)? onProgress,
    CancelToken? cancelToken,
  }) async {
    downloadCount++;
    sink.add(bytes);
    onProgress?.call(bytes.length, bytes.length);
    return bytes.length;
  }
}

Future<void> _pumpUntil(
  WidgetTester tester,
  bool Function() ready, {
  int maxRounds = 40,
}) async {
  for (var i = 0; i < maxRounds; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 10)),
    );
    await tester.pump();
    if (ready()) return;
  }
}

void main() {
  testWidgets('remote video card exposes the format and opens its path', (
    tester,
  ) async {
    const path = '/tmp/kode-attachments/upload-1234/clip.mp4';
    String? opened;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: MessageAttachments(
            attachments: splitAttachmentMessage(
              composeAttachmentMessage('', [path]),
            ).attachments,
            openRemote: (path) => opened = path,
          ),
        ),
      ),
    );
    expect(find.byIcon(Icons.play_circle_fill), findsOneWidget);
    expect(find.text('MP4 · Remote'), findsOneWidget);
    await tester.tap(find.text('clip.mp4'));
    expect(opened, path);
  });

  testWidgets('video attempts network before invoking the legacy fallback', (
    tester,
  ) async {
    final attempts = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () => openNetworkVideo(
              context,
              name: 'clip.mp4',
              uri: Uri.parse('https://bridge.example/api/v1/sessions/7/media'),
              headers: () async {
                attempts.add('network');
                throw const FormatException('gateway unavailable');
              },
              localFallback: () async {
                attempts.add('fallback');
                throw const FormatException('legacy preview unavailable');
              },
            ),
            child: const Text('open'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(attempts, ['network', 'fallback']);
    expect(
      find.text('Video unavailable or format unsupported.'),
      findsOneWidget,
    );
  });

  testWidgets(
    'openSessionRemoteFile hits valid local disk cache directly and skips network download',
    (tester) async {
      final mp4Bytes = List<int>.generate(64, (i) => i + 1);
      var remoteEtag = '"v1"';
      final api = _FakeMediaApi(
        bytes: mp4Bytes,
        statBuilder: (_, _) async => SessionFsEntry(
          name: 'demo.mp4',
          mime: 'video/mp4',
          kind: 'video',
          size: mp4Bytes.length,
          mtime: '1767050000000',
          etag: remoteEtag,
        ),
      );

      final tmp = Directory.systemTemp.createTempSync('kode-video-cache-hit-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final cache = SessionArtifactCache.withCacheDirectory(tmp);

      // Seed cache cleanly via normal fetch.
      await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/demo.mp4',
          preferredName: 'demo.mp4',
          expectedSize: mp4Bytes.length,
          expectedMtime: '1767050000000',
          expectedEtag: '"v1"',
        ),
      );
      expect(api.downloadCount, 1);

      final openedSources = <String>[];
      final controllers = <_FakeVideoController>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => openSessionRemoteFile(
                context,
                api: api,
                cache: cache,
                sessionId: 7,
                path: '/work/demo.mp4',
                name: 'demo.mp4',
                networkControllerFactory: (uri, _) {
                  openedSources.add('network:${uri.path}');
                  final c = _FakeVideoController(source: 'network');
                  controllers.add(c);
                  return c;
                },
                fileControllerFactory: (file) {
                  openedSources.add('file:${file.path}');
                  final c = _FakeVideoController(source: 'file');
                  controllers.add(c);
                  return c;
                },
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();

      // Opened directly from disk cache without touching network or re-downloading.
      expect(api.downloadCount, 1);
      expect(openedSources, hasLength(1));
      expect(openedSources.single, startsWith('file:'));
      expect(find.byType(VideoPlayer), findsOneWidget);

      // Dismiss player and verify controller is disposed cleanly.
      Navigator.of(tester.element(find.byType(VideoPlayer))).pop();
      await tester.pumpAndSettle();
      expect(controllers.single.disposeCount, 1);

      // When remote etag changes, cache is bypassed and network stream is used.
      remoteEtag = '"v2"';
      openedSources.clear();
      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();
      expect(openedSources, ['network:/api/v1/sessions/7/media']);
    },
  );

  testWidgets(
    'corrupt cached video evicts bad cache and retries once via network/forced download',
    (tester) async {
      final goodBytes = List<int>.generate(48, (i) => i + 10);
      final api = _FakeMediaApi(
        bytes: goodBytes,
        statBuilder: (_, _) async => SessionFsEntry(
          name: 'broken.mp4',
          mime: 'video/mp4',
          kind: 'video',
          size: goodBytes.length,
        ),
      );

      final tmp = Directory.systemTemp.createTempSync('kode-video-corrupt-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final cache = SessionArtifactCache.withCacheDirectory(tmp);

      // Put a same-size corrupt file in cache.
      final seeded = await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/broken.mp4',
          preferredName: 'broken.mp4',
          expectedSize: goodBytes.length,
        ),
      );
      expect(seeded, isNotNull);
      expect(api.downloadCount, 1);

      final attempts = <String>[];
      var fileAttempt = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => openSessionRemoteFile(
                context,
                api: api,
                cache: cache,
                sessionId: 7,
                path: '/work/broken.mp4',
                name: 'broken.mp4',
                networkControllerFactory: (_, _) {
                  attempts.add('network');
                  // Simulate network stream failing so forced re-download runs.
                  return _FakeVideoController(
                    source: 'network',
                    failInitialize: true,
                  );
                },
                fileControllerFactory: (_) {
                  fileAttempt++;
                  attempts.add('file#$fileAttempt');
                  return _FakeVideoController(
                    source: 'file#$fileAttempt',
                    // First attempt fails (corrupt cached file); second succeeds after evict + re-download.
                    failInitialize: fileAttempt == 1,
                  );
                },
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();

      expect(attempts, ['file#1', 'network', 'file#2']);
      expect(api.downloadCount, 2);
      expect(find.byType(VideoPlayer), findsOneWidget);
    },
  );

  testWidgets(
    'slow network stream shows Chinese status & manual download button without killing stream early, and disposes cleanly on exit',
    (tester) async {
      final streamInit = Completer<void>();
      final downloadCompleter = Completer<String>();
      final createdNetwork = <_FakeVideoController>[];
      final createdFile = <_FakeVideoController>[];

      await tester.pumpWidget(
        MaterialApp(
          locale: const Locale('zh'),
          localizationsDelegates: const [
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: const [Locale('zh'), Locale('en')],
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => openNetworkVideo(
                context,
                name: 'relay.mp4',
                uri: Uri.parse('https://relay.example/api/v1/sessions/7/media'),
                headers: () async => const {},
                localFallback: () => downloadCompleter.future,
                slowStreamThreshold: const Duration(milliseconds: 50),
                networkTimeout: const Duration(seconds: 30),
                networkControllerFactory: (_, _) {
                  final c = _FakeVideoController(
                    source: 'network',
                    initFuture: streamInit.future,
                  );
                  createdNetwork.add(c);
                  return c;
                },
                fileControllerFactory: (_) {
                  final c = _FakeVideoController(source: 'file');
                  createdFile.add(c);
                  return c;
                },
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 10));

      // Clear Chinese streaming status initially.
      expect(find.text('正在流式加载视频…'), findsOneWidget);
      expect(createdNetwork, hasLength(1));
      expect(createdNetwork.single.disposeCount, 0);

      // After slow threshold, stream is NOT destroyed; user sees hint and controllable switch button.
      await tester.pump(const Duration(milliseconds: 60));
      expect(
        find.textContaining('当前网络或中继较慢'),
        findsOneWidget,
      );
      expect(find.text('切换整包下载'), findsOneWidget);
      expect(createdNetwork.single.disposeCount, 0);

      // User taps switch to full download -> disposes stream controller and shows download state.
      await tester.tap(find.text('切换整包下载'));
      await tester.pump();
      expect(createdNetwork.single.disposeCount, 1);
      expect(find.text('正在下载完整视频到本地缓存…'), findsOneWidget);

      // User exits page while download is still in flight -> no crash and no leaked controller when download resolves later.
      Navigator.of(tester.element(find.text('正在下载完整视频到本地缓存…'))).pop();
      await tester.pumpAndSettle();

      streamInit.complete();
      downloadCompleter.complete('/tmp/unused.mp4');
      await tester.pump();
      expect(createdFile, isEmpty);
      expect(createdNetwork.single.disposeCount, 1);
    },
  );

  testWidgets(
    'runtime playback error on cached file evicts cache and recovers via network once',
    (tester) async {
      late _FakeVideoController cachedController;
      var evicted = 0;
      var networkOpened = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => openNetworkVideo(
                context,
                name: 'runtime_err.mp4',
                uri: Uri.parse('https://bridge.example/api/v1/sessions/7/media'),
                headers: () async => const {},
                cachedFilePath: '/tmp/cached_runtime_err.mp4',
                onEvictCache: () async => evicted++,
                localFallback: () async => '/tmp/unused.mp4',
                fileControllerFactory: (_) =>
                    cachedController = _FakeVideoController(source: 'cache'),
                networkControllerFactory: (_, _) {
                  networkOpened++;
                  return _FakeVideoController(source: 'network');
                },
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.byType(VideoPlayer), findsOneWidget);
      expect(evicted, 0);
      expect(networkOpened, 0);

      // Simulate runtime decoder failure while playing the cached file.
      cachedController.emitRuntimeError('decoder failed');
      await tester.pumpAndSettle();

      expect(evicted, 1);
      expect(networkOpened, 1);
      expect(cachedController.disposeCount, 1);
      expect(find.byType(VideoPlayer), findsOneWidget);
    },
  );

  testWidgets(
    'network timeout transitions cleanly to Chinese timeout fallback download status',
    (tester) async {
      final neverInit = Completer<void>();
      final downloadCompleter = Completer<String>();
      final createdNetwork = <_FakeVideoController>[];

      await tester.pumpWidget(
        MaterialApp(
          locale: const Locale('zh'),
          localizationsDelegates: const [
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: const [Locale('zh'), Locale('en')],
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => openNetworkVideo(
                context,
                name: 'timeout.mp4',
                uri: Uri.parse('https://relay.example/api/v1/sessions/7/media'),
                headers: () async => const {},
                localFallback: () => downloadCompleter.future,
                slowStreamThreshold: const Duration(milliseconds: 20),
                networkTimeout: const Duration(milliseconds: 60),
                networkControllerFactory: (_, _) {
                  final c = _FakeVideoController(
                    source: 'network',
                    initFuture: neverInit.future,
                  );
                  createdNetwork.add(c);
                  return c;
                },
                fileControllerFactory: (_) =>
                    _FakeVideoController(source: 'downloaded'),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 70));

      expect(createdNetwork.single.disposeCount, 1);
      expect(find.text('流式缓冲超时，正在回退整包下载…'), findsOneWidget);

      downloadCompleter.complete('/tmp/timeout_downloaded.mp4');
      await tester.pumpAndSettle();
      expect(find.byType(VideoPlayer), findsOneWidget);
    },
  );

  testWidgets(
    'offline or slow statSessionFile degrades gracefully to local cached video while 403/404 fails closed',
    (tester) async {
      final mp4Bytes = List<int>.generate(64, (i) => i + 5);
      final lateStat = Completer<SessionFsEntry>();
      var mode = 'offline';
      final api = _FakeMediaApi(
        bytes: mp4Bytes,
        statBuilder: (_, _) {
          if (mode == 'offline') {
            return Future<SessionFsEntry>.error(
              const SocketException('network unreachable'),
            );
          }
          if (mode == 'slow') {
            return lateStat.future;
          }
          if (mode == 'forbidden') {
            return Future<SessionFsEntry>.error(
              ApiException(403, 'forbidden', 'access denied'),
            );
          }
          return Future<SessionFsEntry>.error(
            ApiException(404, 'not_found', 'file removed'),
          );
        },
      );

      final tmp = Directory.systemTemp.createTempSync('kode-video-offline-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final cache = SessionArtifactCache.withCacheDirectory(tmp);
      await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/cached.mp4',
          preferredName: 'cached.mp4',
          expectedSize: mp4Bytes.length,
          expectedMtime: '1000',
          expectedEtag: 'W/"v1"',
        ),
      );

      final openedSources = <String>[];
      Object? caughtError;
      await tester.pumpWidget(
        MaterialApp(
          locale: const Locale('zh'),
          localizationsDelegates: const [
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: const [Locale('zh'), Locale('en')],
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () async {
                  caughtError = null;
                  try {
                    await openSessionRemoteFile(
                      context,
                      api: api,
                      cache: cache,
                      sessionId: 7,
                      path: '/work/cached.mp4',
                      name: 'cached.mp4',
                      cachedStatTimeout: const Duration(milliseconds: 40),
                      networkControllerFactory: (_, _) {
                        openedSources.add('network');
                        return _FakeVideoController(source: 'network');
                      },
                      fileControllerFactory: (file) {
                        openedSources.add('file:${file.path}');
                        return _FakeVideoController(source: 'file');
                      },
                    );
                  } catch (e) {
                    caughtError = e;
                  }
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );

      // 1. Offline SocketException -> degrades immediately to local cached video.
      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();
      expect(caughtError, isNull);
      expect(openedSources, hasLength(1));
      expect(openedSources.single, startsWith('file:'));
      expect(find.text('网络较慢或离线，正在播放本地缓存视频'), findsOneWidget);

      Navigator.of(tester.element(find.byType(VideoPlayer))).pop();
      await tester.pumpAndSettle();

      // 2. Explicit 403 -> fail-closed AND evicts local cached file before rethrowing.
      mode = 'forbidden';
      openedSources.clear();
      await tester.tap(find.text('open'));
      await _pumpUntil(tester, () => caughtError != null);
      await tester.pumpAndSettle();
      expect(
        caughtError,
        isA<ApiException>().having((e) => e.status, 'status', 403),
      );
      expect(openedSources, isEmpty);
      expect(find.byType(VideoPlayer), findsNothing);
      final after403 = await tester.runAsync<File?>(
        () => cache.lookup(
          api,
          sessionId: 7,
          remotePath: '/work/cached.mp4',
          preferredName: 'cached.mp4',
        ),
      );
      expect(after403, isNull);

      // Re-seed cache and verify explicit JSON 404 (`session unavailable`) also evicts and fails closed.
      await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/cached.mp4',
          preferredName: 'cached.mp4',
          expectedSize: mp4Bytes.length,
          expectedMtime: '1000',
          expectedEtag: 'W/"v1"',
        ),
      );
      mode = 'not_found';
      caughtError = null;
      await tester.tap(find.text('open'));
      await _pumpUntil(tester, () => caughtError != null);
      await tester.pumpAndSettle();
      expect(
        caughtError,
        isA<ApiException>().having((e) => e.status, 'status', 404),
      );
      expect(openedSources, isEmpty);
      final after404 = await tester.runAsync<File?>(
        () => cache.lookup(
          api,
          sessionId: 7,
          remotePath: '/work/cached.mp4',
          preferredName: 'cached.mp4',
        ),
      );
      expect(after404, isNull);

      // 4. Re-seed cache for slow stat exceeding cachedStatTimeout -> plays cached file without blocking,
      // and late stale stat evicts cache in background.
      await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/cached.mp4',
          preferredName: 'cached.mp4',
          expectedSize: mp4Bytes.length,
          expectedMtime: '1000',
          expectedEtag: 'W/"v1"',
        ),
      );
      mode = 'slow';
      caughtError = null;
      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();
      expect(openedSources, hasLength(1));
      expect(openedSources.single, startsWith('file:'));

      // Complete late stat with changed etag -> background revalidation evicts stale cache.
      lateStat.complete(
        SessionFsEntry(
          name: 'cached.mp4',
          mime: 'video/mp4',
          kind: 'video',
          size: mp4Bytes.length,
          mtime: '2000',
          etag: 'W/"v2"',
        ),
      );
      File? afterEvict;
      for (var i = 0; i < 40; i++) {
        await tester.pump();
        afterEvict = await tester.runAsync<File?>(() async {
          await Future<void>.delayed(const Duration(milliseconds: 10));
          return cache.lookup(
            api,
            sessionId: 7,
            remotePath: '/work/cached.mp4',
            preferredName: 'cached.mp4',
          );
        });
        if (afterEvict == null) break;
      }
      expect(afterEvict, isNull);
    },
  );

  testWidgets(
    'slow statSessionFile that later resolves with 403/404 evicts cache silently in background',
    (tester) async {
      final mp4Bytes = List<int>.generate(48, (i) => i + 7);
      final lateForbidden = Completer<SessionFsEntry>();
      final api = _FakeMediaApi(
        bytes: mp4Bytes,
        statBuilder: (_, _) => lateForbidden.future,
      );

      final tmp = Directory.systemTemp.createTempSync('kode-video-late403-');
      addTearDown(() => tmp.deleteSync(recursive: true));
      final cache = SessionArtifactCache.withCacheDirectory(tmp);
      await tester.runAsync(
        () => cache.fetch(
          api,
          sessionId: 7,
          remotePath: '/work/revoked.mp4',
          preferredName: 'revoked.mp4',
          expectedSize: mp4Bytes.length,
          expectedMtime: '1000',
          expectedEtag: 'W/"v1"',
        ),
      );

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () => openSessionRemoteFile(
                  context,
                  api: api,
                  cache: cache,
                  sessionId: 7,
                  path: '/work/revoked.mp4',
                  name: 'revoked.mp4',
                  cachedStatTimeout: const Duration(milliseconds: 30),
                  networkControllerFactory: (_, _) =>
                      _FakeVideoController(source: 'network'),
                  fileControllerFactory: (_) =>
                      _FakeVideoController(source: 'file'),
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await _pumpUntil(
        tester,
        () => find.byType(VideoPlayer).evaluate().isNotEmpty,
      );
      await tester.pumpAndSettle();

      // Late 403 arrives after playback already degraded to cache -> evicts cache without throwing.
      lateForbidden.completeError(
        ApiException(403, 'forbidden', 'revoked on desktop'),
      );
      File? afterLate403;
      for (var i = 0; i < 40; i++) {
        await tester.pump();
        afterLate403 = await tester.runAsync<File?>(() async {
          await Future<void>.delayed(const Duration(milliseconds: 10));
          return cache.lookup(
            api,
            sessionId: 7,
            remotePath: '/work/revoked.mp4',
            preferredName: 'revoked.mp4',
          );
        });
        if (afterLate403 == null) break;
      }
      expect(afterLate403, isNull);
    },
  );
}
