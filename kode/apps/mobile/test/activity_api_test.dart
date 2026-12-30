import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';

void main() {
  for (final status in [200, 404, 405, 501, 403]) {
    test('activity handles HTTP $status without bypassing access errors', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final visits = <String>[];
      Map? write;
      server.listen((request) async {
        final path = request.uri.path;
        if (path != '/healthz') visits.add(path);
        final response = request.response;
        response.headers.contentType = ContentType.json;
        if (request.method == 'POST') {
          write = jsonDecode(await utf8.decoder.bind(request).join());
          response.write('{"ok":true}');
        } else if (path == '/api/v1/activity') {
          response.statusCode = status;
          response.write(
            status == 200
                ? '{"summary":{"action_count":1},"items":[{"entity_key":"task:one","kind":"task","id":"one","updated_at":7}]}'
                : '{"error":"unsupported"}',
          );
        } else if (path.endsWith('bot-tasks')) {
          response.write(
            '{"tasks":[{"id":"one","kind":"task","status":"needs_user","title":"Check"}]}',
          );
        } else {
          response.write('{}');
        }
        await response.close();
      });
      final api = ApiClient(
        Endpoint(
          serverUrl: 'http://${server.address.host}:${server.port}',
          token: 'test',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );
      if (status == 403) {
        await expectLater(api.getActivity(), throwsA(isA<ApiException>()));
        expect(visits, ['/api/v1/activity']);
        return;
      }
      final response = await api.getActivity();
      expect(response['summary']['action_count'], 1);
      final item = response['items'].single as Map;
      expect(item['entity_key'], 'task:one');
      await api.actActivity(item, 'complete');
      if (status == 200) {
        expect(visits, ['/api/v1/activity', '/api/v1/activity/act']);
        expect(write?['expected_version'], 7);
      } else {
        expect(
          visits,
          containsAll([
            '/api/v1/pa/proposals',
            '/api/v1/pa/decisions',
            '/api/v1/messaging/workbench/bot-tasks',
          ]),
        );
        expect(write?['task'], {'id': 'one', 'status': 'done'});
      }
    });
  }
}
