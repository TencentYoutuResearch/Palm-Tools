// Mobile P0.3/P1.3 REST 契约:三游标 + 伙伴任务板/审批走 Rust 真实路由。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/bot_tasks.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';

Endpoint _endpoint(String url) => Endpoint(
  serverUrl: url,
  token: 'test-token',
  deviceId: 'test-device',
  deviceName: 'Test desktop',
);

typedef _Request = ({String method, String path, Object? body, Uri uri});

void main() {
  test(
    'cursor + board REST use the real kode-bridge routes and payloads',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final requests = <_Request>[];
      final sub = server.listen((req) async {
        if (req.uri.path == '/healthz') {
          req.response.write('{}');
          await req.response.close();
          return;
        }
        req.response.headers.contentType = ContentType.json;
        final raw = req.method == 'POST'
            ? await utf8.decoder.bind(req).join()
            : '';
        requests.add((
          method: req.method,
          path: req.uri.path,
          body: raw.isEmpty ? null : jsonDecode(raw),
          uri: req.uri,
        ));
        if (req.uri.path.contains('/missing/')) {
          req.response.statusCode = 404;
          req.response.write(jsonEncode({'error': 'not_found'}));
          await req.response.close();
          return;
        }
        final cursor = req.uri.path.endsWith('/cursor');
        final body = switch ((req.method, req.uri.path)) {
          ('GET', _) when cursor => {
            'node_id': 'node-1',
            'session_id': '7',
            'news': 12,
            'seen': 4,
            'noted': 2,
            'unread': 8,
            'unnoted': 10,
            'retention_floor': 2,
          },
          ('POST', _) when cursor => {
            'node_id': 'node-1',
            'session_id': '7',
            'news': 12,
            'seen': 12,
            'noted': 3,
            'unread': 0,
            'unnoted': 9,
            'retention_floor': 3,
          },
          (_, '/api/v1/messaging/workbench/watches') => {
            'revision': 5,
            'event_cursor': 90,
            'watches': [],
            'runs': [],
            'unseen': {},
            'tasks': [
              {
                'id': 'task-1',
                'bot': 'fox',
                'kind': 'plan',
                'title': 'Ship plan',
                'detail': 'Need a go-ahead',
                'status': 'needs_user',
                'reason': '',
                'payload': {
                  'steps': [
                    {'title': 'Step one', 'detail': 'Do the work'},
                  ],
                  'pending_action': {'op': 'kode_node_session_control'},
                },
              },
            ],
          },
          ('GET', '/api/v1/messaging/workbench/bot-tasks') => {
            'tasks': [
              {
                'id': 'task-1',
                'bot': 'fox',
                'kind': 'plan',
                'title': 'Ship plan',
                'status': 'needs_user',
                'payload': {},
              },
            ],
          },
          (_, '/api/v1/messaging/workbench/bot-tasks') => {
            'task': {
              'id': 'task-1',
              'bot': 'fox',
              'kind': 'plan',
              'title': 'Ship plan',
              'status': 'done',
              'reason': '已批准',
              'payload': {},
            },
          },
          _ => {'error': 'not_found'},
        };
        if (body['error'] == 'not_found') req.response.statusCode = 404;
        req.response.write(jsonEncode(body));
        await req.response.close();
      });
      addTearDown(sub.cancel);

      final api = ApiClient(_endpoint('http://127.0.0.1:${server.port}'));
      final state = await api.getSessionCursor('7');
      expect(state.news, 12);
      expect(state.seen, 4);
      expect(state.noted, 2);
      expect(state.unread, 8);
      expect(state.unnoted, 10);
      expect(state.retentionFloor, 2);
      expect(requests.single.path, '/api/v1/messaging/sessions/7/cursor');

      await api.advanceSessionCursor('7', seen: 9);
      expect(requests.last.body, {'seen': 9});
      await api.advanceSessionCursor('7', noted: 3);
      expect(requests.last.body, {'noted': 3});
      await api.advanceSessionCursor('7', seen: 10, noted: 4);
      expect(requests.last.body, {'seen': 10, 'noted': 4});
      expect(requests.last.method, 'POST');

      final board = await api.getBotBoard();
      expect(requests.last.path, '/api/v1/messaging/workbench/watches');
      expect(board.revision, 5);
      expect(board.eventCursor, 90);
      expect(board.tasks.single.needsApproval, isTrue);
      expect(board.tasks.single.steps.single.title, 'Step one');
      expect(
        board.tasks.single.pendingAction['op'],
        'kode_node_session_control',
      );

      expect((await api.listBotTasks(bot: 'fox')).single.title, 'Ship plan');
      expect(requests.last.uri.queryParameters['bot'], 'fox');
      expect(requests.last.path, '/api/v1/messaging/workbench/bot-tasks');

      final approved = await api.changeBotTask('task-1', approve: true);
      expect(approved?.status, BotTaskStatus.done);
      expect(requests.last.body, {'action': 'approve', 'id': 'task-1'});
      await api.changeBotTask('task-1', approve: false, note: ' no ');
      expect(requests.last.body, {
        'action': 'reject',
        'id': 'task-1',
        'note': 'no',
      });

      // 旧 host 没有这些端点:调用方 catch 后静默降级,不弹错。
      await expectLater(
        api.getSessionCursor('missing'),
        throwsA(isA<ApiException>()),
      );
    },
  );

  test('CursorState derives unread and never regresses seen', () {
    final cursor = CursorState.fromJson({
      'node_id': 'node-1',
      'session_id': '7',
      'news': 9,
      'seen': 3,
      'noted': 1,
    });
    expect(cursor.unread, 6);
    expect(cursor.unnoted, 8);
    expect(cursor.retentionFloor, 1);
    expect(cursor.withNews(11).unread, 8);
    expect(cursor.withNews(2), same(cursor));
    expect(cursor.advanceSeen(11).unread, 0);
    expect(cursor.advanceSeen(2), same(cursor));
  });
}
