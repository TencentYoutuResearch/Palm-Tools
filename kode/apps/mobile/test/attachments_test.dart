import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/attachments.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/ui/sessions/composer_attachments.dart';

void main() {
  test('media URI escapes the workspace path and keeps the gateway prefix', () {
    final api = ApiClient(
      Endpoint(
        serverUrl: 'https://bridge.example/gateway/',
        token: 'test',
        deviceId: 'desktop',
        deviceName: 'Desktop',
        serverKind: Endpoint.relayKind,
      ),
    );
    final uri = api.mediaUri(17, 'videos/演示 #1.mp4');
    expect(uri.path, '/gateway/api/v1/sessions/17/media');
    expect(uri.queryParameters, {'path': 'videos/演示 #1.mp4'});
    expect(uri.fragment, isEmpty);
  });

  test('attachment references round-trip through a message', () {
    const photo = '/var/folders/x/T/kode-attachments/u-1/IMG_1.jpg';
    const zip =
        r'C:\Users\Jo Doe\AppData\Local\Temp\kode-attachments\u-2\src.zip';
    final message = composeAttachmentMessage('  look at these  ', [photo, zip]);
    expect(
      message,
      'look at these\n\nAttached file: $photo\nAttached file: $zip',
    );
    final split = splitAttachmentMessage(message);
    expect(split.text, 'look at these');
    expect(split.attachments.map((a) => a.path), [photo, zip]);
    expect(split.attachments.map((a) => a.kind), [
      AttachmentKind.image,
      AttachmentKind.archive,
    ]);
    expect(split.attachments.last.name, 'src.zip');

    final only = splitAttachmentMessage(composeAttachmentMessage('', [photo]));
    expect(only.text, isEmpty);
    expect(only.attachments.single.name, 'IMG_1.jpg');

    // Text that merely mentions the prefix is left alone.
    const plain = 'Attached file: see notes.txt';
    expect(splitAttachmentMessage(plain).text, plain);
    expect(splitAttachmentMessage(plain).attachments, isEmpty);
  });

  test('preview downloads a linked workspace file in order', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final offsets = <int>[];
    server.listen((request) async {
      if (request.uri.path == '/healthz') {
        await request.response.close();
        return;
      }
      expect(request.uri.path, '/api/v1/sessions/17/file-preview');
      expect(request.uri.queryParameters['path'], 'docs/计划 #1.md');
      final offset = int.parse(request.uri.queryParameters['offset']!);
      offsets.add(offset);
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'offset': offset,
          'size': 4,
          'complete': offset == 2,
          'data': base64Encode(offset == 0 ? [35, 32] : [79, 75]),
        }),
      );
      await request.response.close();
    });
    final api = ApiClient(
      Endpoint(
        serverUrl: 'http://127.0.0.1:${server.port}',
        token: 'test',
        deviceId: 'desktop',
        deviceName: 'Desktop',
      ),
    );
    final dir = await Directory.systemTemp.createTemp('kode-preview-test');
    addTearDown(() => dir.delete(recursive: true));
    final file = File('${dir.path}/preview.md');
    final sink = file.openWrite();
    try {
      await api.downloadPreview(17, 'docs/计划 #1.md', sink);
    } finally {
      await sink.close();
    }
    expect(offsets, [0, 2]);
    expect(await file.readAsString(), '# OK');
  });

  test('uploads send ordered chunks and return the desktop path', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final chunks = <Map<String, dynamic>>[];
    final received = <int>[];
    server.listen((req) async {
      if (req.uri.path == '/healthz') {
        await req.response.close();
        return;
      }
      expect(req.uri.path, '/api/v1/attachments');
      final body =
          jsonDecode(await utf8.decoder.bind(req).join())
              as Map<String, dynamic>;
      chunks.add(body);
      received.addAll(base64Decode(body['data'] as String));
      req.response.headers.contentType = ContentType.json;
      final done = received.length == body['size'];
      req.response.write(
        jsonEncode({
          'received': received.length,
          if (done) 'complete': true,
          if (done) 'path': '/tmp/kode-attachments/${body['upload_id']}/a.bin',
        }),
      );
      await req.response.close();
    });
    addTearDown(() => server.close(force: true));

    final dir = await Directory.systemTemp.createTemp('kode-attach-test');
    addTearDown(() => dir.delete(recursive: true));
    final file = File('${dir.path}/a.bin');
    final bytes = List<int>.generate(attachmentChunkBytes + 10, (i) => i % 251);
    await file.writeAsBytes(bytes);

    final api = ApiClient(
      Endpoint(
        serverUrl: 'http://${server.address.host}:${server.port}',
        token: 'test',
        deviceId: 'desktop',
        deviceName: 'Desktop',
      ),
    );
    final progress = <double>[];
    final path = await api.uploadAttachment(
      file,
      name: 'a.bin',
      onProgress: progress.add,
    );

    expect(chunks, hasLength(2));
    expect(chunks.map((c) => c['offset']), [0, attachmentChunkBytes]);
    expect(chunks.map((c) => c['upload_id']).toSet(), hasLength(1));
    expect(received, bytes);
    expect(progress.last, 1.0);
    expect(path, '/tmp/kode-attachments/${chunks.first['upload_id']}/a.bin');
  });

  test(
    'private chunks and file-only messages stay scoped to the same session',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final dir = await Directory.systemTemp.createTemp('pa-test-');
      addTearDown(() => dir.delete(recursive: true));
      final file = await File('${dir.path}/a.png').writeAsBytes([1]);
      const path = '/private/attachments/abcdefgh/a.png';
      final paths = <String>[];
      server.listen((req) async {
        if (req.uri.path == '/healthz') {
          await req.response.close();
          return;
        }
        paths.add(req.uri.path);
        final body = jsonDecode(await utf8.decoder.bind(req).join());
        req.response.headers.contentType = ContentType.json;
        if (paths.length == 1) {
          req.response.write(
            jsonEncode({'received': 1, 'complete': true, 'path': path}),
          );
        } else {
          expect(body['text'], '');
          expect(body['attachments'][0]['path'], path);
          req.response.write(
            jsonEncode({'session_id': '17', 'status': 'dispatched'}),
          );
        }
        await req.response.close();
      });
      final api = ApiClient(
        Endpoint(
          serverUrl: 'http://${server.address.host}:${server.port}',
          token: 'test',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );
      final files = ComposerAttachments(() => api, privateId: 17);
      await files.addAll([(path: file.path, name: 'a.png')]);
      for (var i = 0; files.uploading && i < 200; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      expect(files.failed, isFalse);
      expect(files.references.single['path'], path);
      await api.sendIncognito(17, '', null, attachments: files.references);
      files.commit(17);
      final copy = File(files.privatePreviews[path]!.localPath);
      expect(await copy.exists(), isTrue);
      final message = splitAttachmentMessage(
        'Attached file: $path',
        privatePaths: files.privatePreviews.keys.toSet(),
      );
      expect(message.attachments.single.name, 'a.png');
      files.dispose();
      for (var i = 0; await copy.exists() && i < 200; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      expect(await copy.exists(), isFalse);
      expect(await file.exists(), isTrue);
      expect(paths, [
        '/api/v1/pa/incognito/17/attachments',
        '/api/v1/pa/incognito/17/messages',
      ]);
    },
  );

  test('oversized files are rejected before any request', () async {
    final dir = await Directory.systemTemp.createTemp('kode-attach-test');
    addTearDown(() => dir.delete(recursive: true));
    final file = File('${dir.path}/big.mov');
    final raf = await file.open(mode: FileMode.write);
    await raf.truncate(maxAttachmentBytes + 1);
    await raf.close();
    final api = ApiClient(
      Endpoint(
        serverUrl: 'http://127.0.0.1:9',
        token: 'test',
        deviceId: 'desktop',
        deviceName: 'Desktop',
      ),
    );
    await expectLater(
      api.uploadAttachment(file, name: 'big.mov'),
      throwsA(isA<ApiException>().having((e) => e.status, 'status', 413)),
    );
  });
}
