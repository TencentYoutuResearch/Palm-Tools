import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/session_artifacts.dart';
import 'package:kode_mobile/src/storage/session_images.dart';
import 'package:kode_mobile/src/ui/sessions/attachment_views.dart';
import 'package:kode_mobile/src/ui/sessions/markdown_image.dart';
import 'package:kode_mobile/src/ui/sessions/synced_image.dart';

// Valid 1x1 transparent PNG.
final _validPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
);

const _syncedId = '0123456789abcdef0123456789abcdef';

class _FakeApiClient extends ApiClient {
  _FakeApiClient()
    : super(
        Endpoint(
          serverUrl: 'http://127.0.0.1:9',
          token: 'test-token',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );

  Future<int> Function(int sessionId, String path, IOSink sink)?
  onDownloadSessionFile;
  Future<void> Function(int sessionId, String path, IOSink sink, bool media)?
  onDownloadPreview;
  Future<String> Function(String id, IOSink sink, String? deviceId)?
  onDownloadImage;

  @override
  Future<int> downloadSessionFile(
    int sessionId,
    String path,
    IOSink sink, {
    void Function(int received, int? total)? onProgress,
    CancelToken? cancelToken,
  }) async {
    final handler = onDownloadSessionFile;
    if (handler == null) {
      throw ApiException(405, 'unsupported', 'unsupported');
    }
    return handler(sessionId, path, sink);
  }

  @override
  Future<void> downloadPreview(
    int sessionId,
    String path,
    IOSink sink, {
    bool media = false,
  }) async {
    final handler = onDownloadPreview;
    if (handler == null) {
      throw ApiException(404, 'file_preview', 'not found');
    }
    return handler(sessionId, path, sink, media);
  }

  @override
  Future<String> downloadImage(
    String id,
    IOSink sink, {
    String? deviceId,
  }) async {
    final handler = onDownloadImage;
    if (handler == null) {
      throw ApiException(404, 'not_found', 'missing');
    }
    return handler(id, sink, deviceId);
  }
}

Future<void> _pumpUntil(
  WidgetTester tester,
  bool Function() ready, {
  int maxRounds = 30,
}) async {
  for (var i = 0; i < maxRounds; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 15)),
    );
    await tester.pump();
    if (ready()) return;
  }
}

void main() {
  tearDown(resetSyncedImageCachesForTest);

  test('resolveMarkdownImageSource classifies local, synced, data, network, and API routes', () {
    final relative =
        resolveMarkdownImageSource(
              Uri.parse('./charts/perf.png'),
              baseDirectory: 'docs',
            )
            as SessionPathMarkdownImageSource;
    expect(relative.remotePath, 'docs/charts/perf.png');
    expect(relative.displayName, 'perf.png');

    final fileUri =
        resolveMarkdownImageSource(Uri.parse('file:///work/out/screen.png'))
            as SessionPathMarkdownImageSource;
    expect(fileUri.remotePath, '/work/out/screen.png');

    final winUri =
        resolveMarkdownImageSource(Uri.parse(r'C:\work\shot.png'))
            as SessionPathMarkdownImageSource;
    expect(winUri.remotePath, 'C:/work/shot.png');
    expect(winUri.displayName, 'shot.png');

    final synced =
        resolveMarkdownImageSource(
              Uri.parse('/api/v1/images/$_syncedId'),
            )
            as SyncedMarkdownImageSource;
    expect(synced.imageRef.id, _syncedId);

    final syncedScheme =
        resolveMarkdownImageSource(Uri.parse('kode-image://$_syncedId'))
            as SyncedMarkdownImageSource;
    expect(syncedScheme.imageRef.id, _syncedId);

    final apiFile =
        resolveMarkdownImageSource(
              Uri.parse('/api/v1/sessions/42/fs-download?path=out/a.webp'),
            )
            as SessionPathMarkdownImageSource;
    expect(apiFile.remotePath, 'out/a.webp');
    expect(apiFile.sessionIdOverride, 42);

    final dataUri =
        resolveMarkdownImageSource(
              Uri.parse(
                'data:image/png;base64,${base64Encode(_validPng)}',
              ),
            )
            as DataMarkdownImageSource;
    expect(dataUri.bytes, _validPng);

    final web =
        resolveMarkdownImageSource(Uri.parse('https://example.com/pic.png'))
            as NetworkMarkdownImageSource;
    expect(web.uri.host, 'example.com');

    expect(
      resolveMarkdownImageSource(Uri.parse('javascript:alert(1)')),
      isA<UnsupportedMarkdownImageSource>(),
    );
  });

  testWidgets('MarkdownBody imageBuilder fetches workspace image with loading state and opens full-screen viewer on tap', (
    tester,
  ) async {
    final release = Completer<void>();
    final requested = <(int, String)>[];
    final api = _FakeApiClient()
      ..onDownloadSessionFile = (sessionId, path, sink) async {
        requested.add((sessionId, path));
        await release.future;
        sink.add(_validPng);
        return _validPng.length;
      };

    final tmp = Directory.systemTemp.createTempSync('kode-md-image-widget-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          sessionArtifactCacheProvider.overrideWithValue(cache),
        ],
        child: MaterialApp(
          home: Scaffold(
            body: MarkdownBody(
              data: '![Architecture diagram](assets/arch.png)',
              imageBuilder: (uri, title, alt) => SessionMarkdownImage(
                uri: uri,
                sessionId: 19,
                title: title,
                alt: alt,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    // Loading state shows spinner and alt caption while download is in flight.
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(find.text('Architecture diagram'), findsOneWidget);

    release.complete();
    await _pumpUntil(tester, () => find.byType(Image).evaluate().isNotEmpty);

    expect(requested, [(19, 'assets/arch.png')]);
    expect(find.byType(Image), findsOneWidget);

    // Tapping the loaded image opens the full-screen ImageViewerScreen.
    await tester.tap(find.byType(Image));
    await tester.pumpAndSettle();
    expect(find.byType(ImageViewerScreen), findsOneWidget);
    expect(find.text('arch.png'), findsOneWidget);
  });

  testWidgets('SessionMarkdownImage shows error state and recovers on tap-to-retry', (
    tester,
  ) async {
    var shouldFail = true;
    var attempts = 0;
    final api = _FakeApiClient()
      ..onDownloadSessionFile = (sessionId, path, sink) async {
        attempts++;
        if (shouldFail) {
          throw ApiException(404, 'not_found', 'file unavailable');
        }
        sink.add(_validPng);
        return _validPng.length;
      };

    final tmp = Directory.systemTemp.createTempSync('kode-md-image-retry-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          sessionArtifactCacheProvider.overrideWithValue(cache),
        ],
        child: MaterialApp(
          home: Scaffold(
            body: MarkdownBody(
              data: '![Build chart](out/chart.png)',
              imageBuilder: (uri, title, alt) => SessionMarkdownImage(
                uri: uri,
                sessionId: 8,
                title: title,
                alt: alt,
              ),
            ),
          ),
        ),
      ),
    );
    await _pumpUntil(
      tester,
      () => find.textContaining('Tap to retry').evaluate().isNotEmpty,
    );

    expect(attempts, 1);
    expect(find.text('Build chart'), findsOneWidget);
    expect(find.textContaining('Tap to retry'), findsOneWidget);

    shouldFail = false;
    await tester.tap(find.text('Build chart'));
    await tester.pump();
    await _pumpUntil(tester, () => find.byType(Image).evaluate().isNotEmpty);

    expect(attempts, 2);
    expect(find.byType(Image), findsOneWidget);
  });

  testWidgets('SessionMarkdownImage falls back to /file-preview?media=1 when /fs-download is unsupported', (
    tester,
  ) async {
    bool? usedMediaFlag;
    final api = _FakeApiClient()
      ..onDownloadSessionFile = (sessionId, path, sink) async {
        throw ApiException(405, 'unsupported', 'legacy server');
      }
      ..onDownloadPreview = (sessionId, path, sink, media) async {
        usedMediaFlag = media;
        sink.add(_validPng);
      };

    final tmp = Directory.systemTemp.createTempSync('kode-md-image-legacy-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          sessionArtifactCacheProvider.overrideWithValue(cache),
        ],
        child: MaterialApp(
          home: Scaffold(
            body: MarkdownBody(
              data: '![Legacy](/work/pic.png)',
              imageBuilder: (uri, title, alt) => SessionMarkdownImage(
                uri: uri,
                sessionId: 11,
                title: title,
                alt: alt,
              ),
            ),
          ),
        ),
      ),
    );
    await _pumpUntil(tester, () => find.byType(Image).evaluate().isNotEmpty);

    expect(usedMediaFlag, isTrue);
    expect(find.byType(Image), findsOneWidget);
  });

  testWidgets('SessionMarkdownImage routes /api/v1/images/:id through SyncedImage', (
    tester,
  ) async {
    final api = _FakeApiClient()
      ..onDownloadImage = (id, sink, deviceId) async {
        expect(id, _syncedId);
        sink.add(_validPng);
        return 'image/png';
      };

    final tmp = Directory.systemTemp.createTempSync('kode-md-synced-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final store = SessionImageStore.withCacheDirectory(tmp);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          sessionImageStoreProvider.overrideWithValue(store),
        ],
        child: MaterialApp(
          home: Scaffold(
            body: MarkdownBody(
              data: '![Synced](/api/v1/images/$_syncedId)',
              imageBuilder: (uri, title, alt) => SessionMarkdownImage(
                uri: uri,
                sessionId: 8,
                title: title,
                alt: alt,
              ),
            ),
          ),
        ),
      ),
    );
    await _pumpUntil(tester, () => find.byType(Image).evaluate().isNotEmpty);

    expect(find.byType(SyncedImage), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);
  });
}
