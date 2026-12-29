import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/attachments.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/storage/session_artifacts.dart';

const _imageId = '0123456789abcdef0123456789abcdef';

Future<(HttpServer, ApiClient)> _serve(
  Future<void> Function(HttpRequest req) handle, {
  String deviceId = 'worker-a',
  String? workerId,
  String? serverKind,
}) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((req) async {
    if (req.uri.path == '/healthz') {
      await req.response.close();
      return;
    }
    await handle(req);
  });
  addTearDown(() => server.close(force: true));
  final api = ApiClient(
    Endpoint(
      serverUrl: 'http://${server.address.host}:${server.port}',
      token: 'test-token',
      deviceId: deviceId,
      deviceName: 'Desktop',
      workerId: workerId,
      serverKind: serverKind,
    ),
  );
  return (server, api);
}

Future<void> _json(HttpRequest req, int status, Object body) async {
  req.response.statusCode = status;
  req.response.headers.contentType = ContentType.json;
  req.response.write(jsonEncode(body));
  await req.response.close();
}

void main() {
  test('statSessionFile parses file & directory metadata and distinguishes unsupported servers', () async {
    final (_, api) = await _serve((req) async {
      expect(req.uri.path, '/api/v1/sessions/7/fs-stat');
      final path = req.uri.queryParameters['path'];
      if (path == 'build/app.apk') {
        await _json(req, 200, {
          'name': 'app.apk',
          'mime': null,
          'kind': 'file',
          'size': 2048,
          'absolutePath': '/work/build/app.apk',
        });
        return;
      }
      if (path == 'build') {
        await _json(req, 200, {
          'name': 'build',
          'mime': null,
          'kind': 'directory',
          'size': 128,
          'absolutePath': '/work/build',
        });
        return;
      }
      if (path == 'secret') {
        await _json(req, 403, {'detail': 'file is outside this workspace'});
        return;
      }
      // Empty 404 simulates an older server without /fs-stat.
      req.response.statusCode = 404;
      await req.response.close();
    });

    final fileStat = await api.statSessionFile(7, 'build/app.apk');
    expect(fileStat.name, 'app.apk');
    expect(fileStat.isDirectory, isFalse);
    expect(fileStat.size, 2048);
    expect(fileStat.absolutePath, '/work/build/app.apk');

    final dirStat = await api.statSessionFile(7, 'build');
    expect(dirStat.isDirectory, isTrue);

    await expectLater(
      api.statSessionFile(7, 'secret'),
      throwsA(isA<ApiException>().having((e) => e.status, 'status', 403)),
    );

    await expectLater(
      api.statSessionFile(7, 'legacy'),
      throwsA(
        isA<ApiException>().having((e) => e.error, 'error', 'unsupported'),
      ),
    );
  });

  test('listSessionFiles parses entries and atRoot', () async {
    final (_, api) = await _serve((req) async {
      expect(req.uri.path, '/api/v1/sessions/7/fs-list');
      expect(req.uri.queryParameters['path'], 'dist');
      await _json(req, 200, {
        'entries': [
          {'name': 'assets', 'mime': null, 'kind': 'directory', 'size': 64},
          {'name': 'report.pdf', 'mime': null, 'kind': 'file', 'size': 4096},
        ],
        'atRoot': false,
      });
    });

    final listing = await api.listSessionFiles(7, 'dist');
    expect(listing.atRoot, isFalse);
    expect(listing.entries, hasLength(2));
    expect(listing.entries.first.isDirectory, isTrue);
    expect(listing.entries.last.name, 'report.pdf');
    expect(listing.entries.last.size, 4096);
  });

  test('downloadSessionFile streams binary bytes and reports progress', () async {
    final pdfBytes = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff];
    final (_, api) = await _serve((req) async {
      expect(req.uri.path, '/api/v1/sessions/7/fs-download');
      expect(req.uri.queryParameters['path'], 'docs/report.pdf');
      req.response.statusCode = 200;
      req.response.headers.set(
        HttpHeaders.contentTypeHeader,
        'application/octet-stream',
      );
      req.response.headers.contentLength = pdfBytes.length;
      req.response.add(pdfBytes.sublist(0, 4));
      await req.response.flush();
      req.response.add(pdfBytes.sublist(4));
      await req.response.close();
    });

    final out = BytesBuilder();
    final progress = <(int, int?)>[];
    final total = await api.downloadSessionFile(
      7,
      'docs/report.pdf',
      _CollectSink(out),
      onProgress: (received, expected) => progress.add((received, expected)),
    );
    expect(total, pdfBytes.length);
    expect(out.toBytes(), pdfBytes);
    expect(progress.last, (pdfBytes.length, pdfBytes.length));
  });

  test('downloadImage sets X-Kode-Worker-Id for cross-worker self-hosted sync-server and falls back on 404', () async {
    final seenWorkerHeaders = <String?>[];
    final seenRelayHeaders = <String?>[];
    final bytes = [0x89, 0x50, 0x4e, 0x47];
    var failCrossWorker = false;

    final (_, api) = await _serve(
      (req) async {
        expect(req.uri.path, '/api/v1/images/$_imageId');
        final worker = req.headers.value('x-kode-worker-id');
        seenWorkerHeaders.add(worker);
        seenRelayHeaders.add(req.headers.value('x-kode-device'));
        if (failCrossWorker && worker == 'worker-b') {
          await _json(req, 404, {'error': 'not_found', 'detail': 'missing'});
          return;
        }
        await _json(req, 200, {
          'id': _imageId,
          'mime': 'image/png',
          'size': bytes.length,
          'offset': 0,
          'data': base64Encode(bytes),
          'complete': true,
        });
      },
      deviceId: 'worker-a',
      serverKind: 'kode-sync-server',
    );

    // 1. Cross-worker request carries X-Kode-Worker-Id: worker-b (not X-Kode-Device).
    final first = BytesBuilder();
    await api.downloadImage(_imageId, _CollectSink(first), deviceId: 'worker-b');
    expect(first.toBytes(), bytes);
    expect(seenWorkerHeaders, ['worker-b']);
    expect(seenRelayHeaders, [null]);

    // 2. If cross-worker returns 404 at offset 0, falls back to endpoint.activeWorkerId.
    seenWorkerHeaders.clear();
    failCrossWorker = true;
    final second = BytesBuilder();
    await api.downloadImage(_imageId, _CollectSink(second), deviceId: 'worker-b');
    expect(second.toBytes(), bytes);
    expect(seenWorkerHeaders, ['worker-b', 'worker-a']);

    // 3. Empty/whitespace deviceId keeps default activeWorkerId.
    seenWorkerHeaders.clear();
    final third = BytesBuilder();
    await api.downloadImage(_imageId, _CollectSink(third), deviceId: '   ');
    expect(third.toBytes(), bytes);
    expect(seenWorkerHeaders, ['worker-a']);
  });

  test('downloadImage keeps X-Kode-Device override in relay mode', () async {
    final seenRelayHeaders = <String?>[];
    final bytes = [1, 2, 3, 4];

    final (_, api) = await _serve(
      (req) async {
        seenRelayHeaders.add(req.headers.value('x-kode-device'));
        await _json(req, 200, {
          'id': _imageId,
          'mime': 'image/png',
          'size': bytes.length,
          'offset': 0,
          'data': base64Encode(bytes),
          'complete': true,
        });
      },
      deviceId: 'desktop-a',
      serverKind: Endpoint.relayKind,
    );

    final out = BytesBuilder();
    await api.downloadImage(_imageId, _CollectSink(out), deviceId: 'desktop-b');
    expect(out.toBytes(), bytes);
    expect(seenRelayHeaders, ['desktop-b']);
  });

  test('SessionArtifactCache falls back to /fs-download when /file-preview returns 415', () async {
    final binaryBytes = [0x50, 0x4b, 0x03, 0x04, 0x00, 0x01];
    final routes = <String>[];
    final (_, api) = await _serve((req) async {
      routes.add(req.uri.path);
      if (req.uri.path.endsWith('/file-preview')) {
        await _json(req, 415, {'detail': 'preview requires a UTF-8 text file'});
        return;
      }
      if (req.uri.path.endsWith('/fs-download')) {
        req.response.statusCode = 200;
        req.response.add(binaryBytes);
        await req.response.close();
        return;
      }
      req.response.statusCode = 404;
      await req.response.close();
    });

    final tmp = Directory.systemTemp.createTempSync('kode-artifact-cache-415-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    final result = await cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'logs/binary.log',
      preferredName: 'binary.log',
      preferPreview: true,
      forceRefresh: true,
    );
    expect(result.usedBinaryDownload, isTrue);
    expect(result.file.readAsBytesSync(), binaryBytes);
    expect(routes, [
      '/api/v1/sessions/12/file-preview',
      '/api/v1/sessions/12/fs-download',
    ]);
  });

  test('SessionArtifactCache falls back to /file-preview?media=1 when /fs-download is unsupported', () async {
    final pngBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    final requests = <Uri>[];
    final (_, api) = await _serve((req) async {
      requests.add(req.uri);
      if (req.uri.path.endsWith('/fs-download')) {
        req.response.statusCode = 405;
        await req.response.close();
        return;
      }
      if (req.uri.path.endsWith('/file-preview')) {
        await _json(req, 200, {
          'offset': 0,
          'size': pngBytes.length,
          'complete': true,
          'data': base64Encode(pngBytes),
        });
        return;
      }
      req.response.statusCode = 404;
      await req.response.close();
    });

    final tmp = Directory.systemTemp.createTempSync('kode-artifact-cache-old-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    final result = await cache.fetch(
      api,
      sessionId: 5,
      remotePath: 'out/pic.png',
      preferredName: 'pic.png',
      preferPreview: false,
      previewMedia: true,
    );
    expect(result.usedBinaryDownload, isFalse);
    expect(result.file.readAsBytesSync(), pngBytes);
    expect(requests.first.path, '/api/v1/sessions/5/fs-download');
    expect(requests.last.path, '/api/v1/sessions/5/file-preview');
    expect(requests.last.queryParameters['media'], '1');
  });

  test('statSessionFile parses optional mtime and etag metadata', () async {
    final (_, api) = await _serve((req) async {
      final path = req.uri.queryParameters['path'];
      if (path == 'clips/demo.mp4') {
        await _json(req, 200, {
          'name': 'demo.mp4',
          'mime': 'video/mp4',
          'kind': 'video',
          'size': 4096,
          'mtimeMs': 1767050000123,
          'etag': '"abc-123"',
        });
        return;
      }
      await _json(req, 200, {
        'name': 'legacy.mp4',
        'mime': 'video/mp4',
        'kind': 'video',
        'size': 2048,
        'modified_secs': 1767050000,
      });
    });

    final entry = await api.statSessionFile(9, 'clips/demo.mp4');
    expect(entry.isVideo, isTrue);
    expect(entry.size, 4096);
    expect(entry.mtime, '1767050000123');
    expect(entry.etag, '"abc-123"');

    final legacy = await api.statSessionFile(9, 'clips/legacy.mp4');
    expect(legacy.mtime, '1767050000');
    expect(legacy.etag, isNull);

    // Weak ETag format from server (`W/"..."`) is preserved verbatim alongside mtimeMs.
    final weakEntry = SessionFsEntry.fromJson({
      'name': 'weak.mp4',
      'mime': 'video/mp4',
      'kind': 'video',
      'size': 8192,
      'mtimeMs': 1767050000999,
      'etag': 'W/"2000-19b6f0c1a2b"',
    });
    expect(weakEntry.mtime, '1767050000999');
    expect(weakEntry.etag, 'W/"2000-19b6f0c1a2b"');
  });

  test('SessionArtifactCache validates size, mtime, etag and reuses unchanged cache', () async {
    var payload = [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70];
    var downloads = 0;
    final (_, api) = await _serve((req) async {
      if (req.uri.path.endsWith('/fs-download')) {
        downloads++;
        req.response.statusCode = 200;
        req.response.add(payload);
        await req.response.close();
        return;
      }
      req.response.statusCode = 404;
      await req.response.close();
    });

    final tmp = Directory.systemTemp.createTempSync('kode-artifact-meta-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    // Cold lookup returns null without creating a file.
    expect(
      await cache.lookup(
        api,
        sessionId: 3,
        remotePath: 'clips/a.mp4',
        preferredName: 'a.mp4',
        expectedSize: payload.length,
        expectedMtime: '1000',
        expectedEtag: 'etag-1',
      ),
      isNull,
    );

    // First fetch downloads and stores sidecar metadata.
    final first = await cache.fetch(
      api,
      sessionId: 3,
      remotePath: 'clips/a.mp4',
      preferredName: 'a.mp4',
      expectedSize: payload.length,
      expectedMtime: '1000',
      expectedEtag: 'etag-1',
    );
    expect(downloads, 1);
    expect(first.file.readAsBytesSync(), payload);

    // Unchanged metadata hits lookup and fetch without downloading again.
    final hit = await cache.lookup(
      api,
      sessionId: 3,
      remotePath: 'clips/a.mp4',
      preferredName: 'a.mp4',
      expectedSize: payload.length,
      expectedMtime: '1000',
      expectedEtag: 'etag-1',
    );
    expect(hit?.path, first.file.path);

    final second = await cache.fetch(
      api,
      sessionId: 3,
      remotePath: 'clips/a.mp4',
      preferredName: 'a.mp4',
      expectedSize: payload.length,
      expectedMtime: '1000',
      expectedEtag: 'etag-1',
    );
    expect(second.file.path, first.file.path);
    expect(downloads, 1);

    // Size-only servers (no mtime/etag) also hit cache when size matches.
    expect(
      await cache.lookup(
        api,
        sessionId: 3,
        remotePath: 'clips/a.mp4',
        preferredName: 'a.mp4',
        expectedSize: payload.length,
      ),
      isNotNull,
    );

    // Mtime change invalidates cache even when size is identical.
    expect(
      await cache.lookup(
        api,
        sessionId: 3,
        remotePath: 'clips/a.mp4',
        preferredName: 'a.mp4',
        expectedSize: payload.length,
        expectedMtime: '2000',
        expectedEtag: 'etag-1',
      ),
      isNull,
    );

    // Etag change invalidates cache and fetch re-downloads automatically.
    payload = [0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70];
    final refreshed = await cache.fetch(
      api,
      sessionId: 3,
      remotePath: 'clips/a.mp4',
      preferredName: 'a.mp4',
      expectedSize: payload.length,
      expectedMtime: '1000',
      expectedEtag: 'etag-2',
    );
    expect(downloads, 2);
    expect(refreshed.file.readAsBytesSync(), payload);

    // Truncated local file on disk fails validation and triggers re-download.
    refreshed.file.writeAsBytesSync([1, 2]);
    expect(
      await cache.lookup(
        api,
        sessionId: 3,
        remotePath: 'clips/a.mp4',
        preferredName: 'a.mp4',
        expectedSize: payload.length,
        expectedMtime: '1000',
        expectedEtag: 'etag-2',
      ),
      isNull,
    );

    // Evict deletes both artifact and metadata sidecar.
    await cache.evict(
      api,
      sessionId: 3,
      remotePath: 'clips/a.mp4',
      preferredName: 'a.mp4',
    );
    expect(await refreshed.file.exists(), isFalse);
    expect(await File('${refreshed.file.path}.meta.json').exists(), isFalse);
  });

  test('SessionArtifactCache rejects corrupt sidecar, isolates inflight keys by validator, and serializes concurrent forceRefresh', () async {
    final firstDownloadStarted = Completer<void>();
    final releaseFirstDownload = Completer<void>();
    var requestSeq = 0;
    final v1Bytes = [1, 2, 3, 4, 5, 6];
    final v2Bytes = [9, 8, 7, 6, 5, 4, 3, 2];

    final (_, api) = await _serve((req) async {
      if (!req.uri.path.endsWith('/fs-download')) {
        req.response.statusCode = 404;
        await req.response.close();
        return;
      }
      final seq = ++requestSeq;
      if (seq == 1) {
        firstDownloadStarted.complete();
        await releaseFirstDownload.future;
        req.response.statusCode = 200;
        req.response.add(v1Bytes);
        await req.response.close();
        return;
      }
      req.response.statusCode = 200;
      req.response.add(v2Bytes);
      await req.response.close();
    });

    final tmp = Directory.systemTemp.createTempSync('kode-artifact-race-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    // Start normal fetch for v1 and concurrent forceRefresh for v2 on same slot.
    final v1Future = cache.fetch(
      api,
      sessionId: 11,
      remotePath: 'clips/race.mp4',
      preferredName: 'race.mp4',
      expectedSize: v1Bytes.length,
      expectedMtime: '1000',
      expectedEtag: 'W/"v1"',
    );
    await firstDownloadStarted.future;

    final v2Future = cache.fetch(
      api,
      sessionId: 11,
      remotePath: 'clips/race.mp4',
      preferredName: 'race.mp4',
      forceRefresh: true,
      expectedSize: v2Bytes.length,
      expectedMtime: '2000',
      expectedEtag: 'W/"v2"',
    );

    // Because slot writes are serialized, the second download has not started yet.
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(requestSeq, 1);

    releaseFirstDownload.complete();
    await v1Future;
    final v2Result = await v2Future;
    expect(requestSeq, 2);

    // Disk file and sidecar metadata remain strictly consistent (both v2).
    expect(v2Result.file.readAsBytesSync(), v2Bytes);
    final hitV2 = await cache.lookup(
      api,
      sessionId: 11,
      remotePath: 'clips/race.mp4',
      preferredName: 'race.mp4',
      expectedSize: v2Bytes.length,
      expectedMtime: '2000',
      expectedEtag: 'W/"v2"',
    );
    expect(hitV2?.path, v2Result.file.path);

    // Corrupt sidecar JSON must fail validation rather than silently hitting cache.
    final metaFile = File('${v2Result.file.path}.meta.json');
    metaFile.writeAsStringSync('{not-valid-json');
    expect(
      await cache.lookup(
        api,
        sessionId: 11,
        remotePath: 'clips/race.mp4',
        preferredName: 'race.mp4',
      ),
      isNull,
    );
  });

  test('SessionArtifactCache isolates concurrent non-forceRefresh fetches by validator, coalesces identical validators, and releases slot lock on error', () async {
    final firstStarted = Completer<void>();
    final releaseFirst = Completer<void>();
    final sameValidatorStarted = Completer<void>();
    final releaseSameValidator = Completer<void>();
    final failingStarted = Completer<void>();
    final releaseFailing = Completer<void>();
    var diffSeq = 0;
    var sameSeq = 0;
    var errSeq = 0;
    final v1Bytes = [1, 1, 1, 1];
    final v2Bytes = [2, 2, 2, 2, 2];
    final sameBytes = [3, 3, 3];
    final recoveredBytes = [4, 4, 4, 4];

    final (_, api) = await _serve((req) async {
      final path = req.uri.queryParameters['path'];
      if (path == 'clips/diff.mp4') {
        final seq = ++diffSeq;
        if (seq == 1) {
          firstStarted.complete();
          await releaseFirst.future;
          req.response.statusCode = 200;
          req.response.add(v1Bytes);
          await req.response.close();
          return;
        }
        req.response.statusCode = 200;
        req.response.add(v2Bytes);
        await req.response.close();
        return;
      }
      if (path == 'clips/same.mp4') {
        sameSeq++;
        sameValidatorStarted.complete();
        await releaseSameValidator.future;
        req.response.statusCode = 200;
        req.response.add(sameBytes);
        await req.response.close();
        return;
      }
      if (path == 'clips/err.mp4') {
        final seq = ++errSeq;
        if (seq == 1) {
          failingStarted.complete();
          await releaseFailing.future;
          await _json(req, 500, {'detail': 'transient server error'});
          return;
        }
        req.response.statusCode = 200;
        req.response.add(recoveredBytes);
        await req.response.close();
        return;
      }
      if (path == 'missing_session') {
        await _json(req, 404, {'detail': 'session unavailable'});
        return;
      }
      req.response.statusCode = 404;
      await req.response.close();
    });

    // Verify JSON 404 `{"detail":"session unavailable"}` maps to ApiException(404), NOT unsupported.
    await expectLater(
      api.statSessionFile(99, 'missing_session'),
      throwsA(
        isA<ApiException>()
            .having((e) => e.status, 'status', 404)
            .having((e) => e.error, 'error', isNot('unsupported'))
            .having((e) => e.detail, 'detail', 'session unavailable'),
      ),
    );

    final tmp = Directory.systemTemp.createTempSync('kode-artifact-inflight-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final cache = SessionArtifactCache.withCacheDirectory(tmp);

    // 1. Two concurrent non-forceRefresh fetches with DIFFERENT validators must NOT coalesce.
    final diff1 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/diff.mp4',
      preferredName: 'diff.mp4',
      expectedSize: v1Bytes.length,
      expectedMtime: '1000',
      expectedEtag: 'W/"v1"',
    );
    await firstStarted.future;
    final diff2 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/diff.mp4',
      preferredName: 'diff.mp4',
      expectedSize: v2Bytes.length,
      expectedMtime: '2000',
      expectedEtag: 'W/"v2"',
    );
    releaseFirst.complete();
    await diff1;
    final res2 = await diff2;
    expect(diffSeq, 2);
    expect(res2.file.readAsBytesSync(), v2Bytes);
    expect(
      await cache.lookup(
        api,
        sessionId: 12,
        remotePath: 'clips/diff.mp4',
        preferredName: 'diff.mp4',
        expectedSize: v2Bytes.length,
        expectedMtime: '2000',
        expectedEtag: 'W/"v2"',
      ),
      isNotNull,
    );

    // 2. Two concurrent non-forceRefresh fetches with the SAME validator coalesce to 1 download.
    final same1 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/same.mp4',
      preferredName: 'same.mp4',
      expectedSize: sameBytes.length,
      expectedMtime: '3000',
      expectedEtag: 'W/"same"',
    );
    await sameValidatorStarted.future;
    final same2 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/same.mp4',
      preferredName: 'same.mp4',
      expectedSize: sameBytes.length,
      expectedMtime: '3000',
      expectedEtag: 'W/"same"',
    );
    releaseSameValidator.complete();
    final sameResults = await Future.wait([same1, same2]);
    expect(sameSeq, 1);
    expect(sameResults[0].file.path, sameResults[1].file.path);
    expect(sameResults[1].file.readAsBytesSync(), sameBytes);

    // 3. A failing download releases _serializedForSlot so the next queued download succeeds.
    final err1 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/err.mp4',
      preferredName: 'err.mp4',
      expectedSize: recoveredBytes.length,
      expectedEtag: 'W/"err-1"',
    );
    await failingStarted.future;
    final err2 = cache.fetch(
      api,
      sessionId: 12,
      remotePath: 'clips/err.mp4',
      preferredName: 'err.mp4',
      expectedSize: recoveredBytes.length,
      expectedEtag: 'W/"err-2"',
    );
    releaseFailing.complete();
    await expectLater(
      err1,
      throwsA(isA<ApiException>().having((e) => e.status, 'status', 500)),
    );
    final recovered = await err2;
    expect(errSeq, 2);
    expect(recovered.file.readAsBytesSync(), recoveredBytes);
  });
}

class _CollectSink implements IOSink {
  final BytesBuilder out;
  _CollectSink(this.out);

  @override
  void add(List<int> data) => out.add(data);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
