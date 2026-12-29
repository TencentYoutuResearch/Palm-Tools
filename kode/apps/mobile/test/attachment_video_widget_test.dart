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
  SessionFsEntry Function(int sessionId, String path) statBuilder;
  int downloadCount = 0;

  @override
  Future<Map<String, String>> mediaHeaders() async => const {};

  @override
  Future<SessionFsEntry> statSessionFile(int sessionId, String path) async =>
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
        statBuilder: (_, _) => SessionFsEntry(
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
        statBuilder: (_, _) => SessionFsEntry(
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
}
