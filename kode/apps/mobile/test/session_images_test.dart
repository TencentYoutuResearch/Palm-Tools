import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/storage/session_images.dart';

const _id = '0123456789abcdef0123456789abcdef';

Future<(HttpServer, ApiClient)> _serve(
  Future<void> Function(HttpRequest req) handle,
) async {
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
      token: 'test',
      deviceId: 'desktop',
      deviceName: 'Desktop',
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
  test('image refs keep only well-formed content ids', () {
    final refs = SessionImageRef.listFrom([
      {'id': _id, 'mime': 'image/jpeg', 'size': 12},
      {'id': '../../etc/passwd', 'mime': 'image/png'},
      {'id': 42},
      'nope',
    ]);
    expect(refs, hasLength(1));
    expect(refs.single.name, 'kode-$_id.jpg');
    expect(refs.single.size, 12);
    expect(SessionImageRef.listFrom(null), isEmpty);
  });

  test('downloads read chunks in order until complete', () async {
    final bytes = List<int>.generate(10, (i) => i);
    final offsets = <String?>[];
    final (_, api) = await _serve((req) async {
      expect(req.uri.path, '/api/v1/images/$_id');
      final offset = int.parse(req.uri.queryParameters['offset']!);
      offsets.add(req.uri.queryParameters['offset']);
      final end = offset + 6 > bytes.length ? bytes.length : offset + 6;
      await _json(req, 200, {
        'id': _id,
        'mime': 'image/webp',
        'size': bytes.length,
        'offset': offset,
        'data': base64Encode(bytes.sublist(offset, end)),
        'complete': end == bytes.length,
      });
    });
    final out = BytesBuilder();
    final sink = _CollectSink(out);
    final mime = await api.downloadImage(_id, sink);
    expect(mime, 'image/webp');
    expect(offsets, ['0', '6']);
    expect(out.toBytes(), bytes);
  });

  test('expired images and old servers fail distinctly', () async {
    final (_, expired) = await _serve(
      (req) => _json(req, 404, {'error': 'not_found', 'detail': 'gone'}),
    );
    await expectLater(
      expired.downloadImage(_id, _CollectSink(BytesBuilder())),
      throwsA(
        isA<ApiException>().having((e) => e.error, 'error', 'not_found'),
      ),
    );
    final (_, old) = await _serve((req) async {
      req.response.statusCode = 404;
      await req.response.close();
    });
    await expectLater(
      old.downloadImage(_id, _CollectSink(BytesBuilder())),
      throwsA(
        isA<ApiException>().having((e) => e.error, 'error', 'unsupported'),
      ),
    );
  });

  test('SessionImageStore.fetch resolves on download and cache hit', () async {
    final tmp = Directory.systemTemp.createTempSync('kode-session-images-test-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final store = SessionImageStore.withCacheDirectory(tmp);

    final bytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    var hits = 0;
    final (_, api) = await _serve((req) async {
      hits++;
      await _json(req, 200, {
        'id': _id,
        'mime': 'image/png',
        'size': bytes.length,
        'offset': 0,
        'data': base64Encode(bytes),
        'complete': true,
      });
    });

    final ref = const SessionImageRef(id: _id, mime: 'image/png', size: 8);
    final first = await store
        .fetch(ref, api)
        .timeout(const Duration(seconds: 3));
    expect(first.existsSync(), isTrue);
    expect(first.readAsBytesSync(), bytes);
    expect(hits, 1);

    final second = await store
        .fetch(ref, api)
        .timeout(const Duration(seconds: 3));
    expect(second.path, first.path);
    expect(hits, 1);
  });

  test('SessionImageRef distinguishes supported raster mimes and tolerates malformed mime', () {
    final png = SessionImageRef.tryParse({'id': _id, 'mime': 'IMAGE/PNG', 'size': 4});
    expect(png?.isSupportedRaster, isTrue);
    expect(png?.extension, 'png');

    final jpg = SessionImageRef.tryParse({'id': _id, 'mime': 'image/jpeg'});
    expect(jpg?.isSupportedRaster, isTrue);
    expect(jpg?.extension, 'jpg');

    final svg = SessionImageRef.tryParse({'id': _id, 'mime': 'image/svg+xml', 'size': 42});
    expect(svg, isNotNull);
    expect(svg!.isSupportedRaster, isFalse);

    final unknown = SessionImageRef.tryParse({'id': _id, 'mime': 'application/octet-stream'});
    expect(unknown, isNotNull);
    expect(unknown!.isSupportedRaster, isFalse);

    final nonStringMime = SessionImageRef.tryParse({'id': _id, 'mime': 123, 'size': 10});
    expect(nonStringMime?.mime, 'image/png');
    expect(nonStringMime?.isSupportedRaster, isTrue);
  });

  test('SessionImageStore rejects empty downloads and heals empty or evicted cache files', () async {
    final tmp = Directory.systemTemp.createTempSync('kode-session-images-heal-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final store = SessionImageStore.withCacheDirectory(tmp);

    final validBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    var returnEmpty = true;
    var hits = 0;
    final (_, api) = await _serve((req) async {
      hits++;
      final payload = returnEmpty ? const <int>[] : validBytes;
      await _json(req, 200, {
        'id': _id,
        'mime': 'image/png',
        'size': payload.length,
        'offset': 0,
        'data': base64Encode(payload),
        'complete': true,
      });
    });

    const ref = SessionImageRef(id: _id, mime: 'image/png', size: 8);

    // 1. Empty payload is rejected and never cached.
    await expectLater(
      store.fetch(ref, api),
      throwsA(isA<ApiException>().having((e) => e.error, 'error', 'bad_image')),
    );
    expect(hits, 1);

    // 2. Subsequent healthy payload downloads and caches cleanly.
    returnEmpty = false;
    final downloaded = await store.fetch(ref, api);
    expect(downloaded.readAsBytesSync(), validBytes);
    expect(hits, 2);

    // 3. A 0-byte file left on disk is treated as corrupt and re-downloaded.
    downloaded.writeAsBytesSync(const <int>[]);
    final healed = await store.fetch(ref, api);
    expect(healed.readAsBytesSync(), validBytes);
    expect(hits, 3);

    // 4. evict removes the cached file so the next fetch downloads again.
    await store.evict(ref);
    expect(healed.existsSync(), isFalse);
    final refetched = await store.fetch(ref, api);
    expect(refetched.readAsBytesSync(), validBytes);
    expect(hits, 4);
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
