// kode.json/v1 history seq cursor: REST query compatibility with old `from`.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';

Endpoint _endpoint(String url) => Endpoint(
  serverUrl: url,
  token: 'test-token',
  deviceId: 'test-device',
  deviceName: 'Test desktop',
);

void main() {
  test('getHistory sends after_seq alongside the legacy from cursor', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    final queries = <Map<String, String>>[];
    final sub = server.listen((req) async {
      req.response.headers.contentType = ContentType.json;
      if (req.uri.path == '/healthz') {
        req.response.write('{}');
      } else {
        queries.add(req.uri.queryParameters);
        req.response.write(
          jsonEncode({'events': [], 'latest_seq': 100, 'cursor_seq': 90}),
        );
      }
      await req.response.close();
    });
    addTearDown(sub.cancel);

    final api = ApiClient(_endpoint('http://127.0.0.1:${server.port}'));
    expect(
      await api.getHistory(7, fromMs: 123, limit: 50, afterSeq: 42),
      isEmpty,
    );
    expect(queries.single['after_seq'], '42');
    expect(queries.single['from'], '123');
    expect(queries.single['limit'], '50');

    // Old servers keep seeing only the legacy cursor.
    await api.getHistory(7, fromMs: 0);
    expect(queries.last.containsKey('after_seq'), isFalse);
    expect(queries.last['from'], '0');

    await api.getHistory(7, fromMs: 0, limit: 500, before: 200);
    expect(queries.last['before'], '200');
    await api.getHistory(7, fromMs: 0, limit: 500);
    expect(queries.last.containsKey('before'), isFalse);
  });
}
