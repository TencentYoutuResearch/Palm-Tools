import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';

void main() {
  test(
    'PA writes send optimistic locks and expose 409 without retrying',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final writes = <String, dynamic>{};
      server.listen((request) async {
        if (request.method != 'PUT') {
          await request.response.close();
          return;
        }
        final data = await utf8.decoder.bind(request).join();
        writes['${request.method} ${request.uri.path}'] = jsonDecode(data);
        request.response.statusCode = 409;
        request.response.headers.contentType = ContentType.json;
        request.response.write('{"error":"conflict"}');
        await request.response.close();
      });
      final api = ApiClient(
        Endpoint(
          serverUrl: 'http://${server.address.host}:${server.port}',
          token: 'test',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );
      final conflict = throwsA(predicate<Object>(ApiClient.isPaConflict));
      await expectLater(
        api.updatePaFile(
          'AGENT.md',
          content: 'hello',
          expectedSha256: 'abc',
          expectedVersion: 4,
        ),
        conflict,
      );
      await expectLater(
        api.updatePaConfig(
          expectedVersion: 6,
          enabled: false,
          cron: '5 22 * * *',
          level: 'observe_only',
          threshold: 3,
        ),
        conflict,
      );
      expect(writes, {
        'PUT /api/v1/pa/files/AGENT.md': {
          'content': 'hello',
          'expected_sha256': 'abc',
          'expected_version': 4,
        },
        'PUT /api/v1/pa/config': {
          'expected_version': 6,
          'reflection_enabled': false,
          'reflection_cron': '5 22 * * *',
          'auto_drive_level': 'observe_only',
          'architecture_smell_fix_threshold': 3,
        },
      });
      await expectLater(api.getPaFile('../pa.json'), throwsArgumentError);
    },
  );
}
