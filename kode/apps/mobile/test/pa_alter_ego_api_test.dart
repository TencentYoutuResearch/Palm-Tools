import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/pa.dart' show defaultPaName;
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

  test(
    'PA identity config and Git sync APIs follow backend JSON contract',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final requests = <Map<String, dynamic>>[];
      server.listen((request) async {
        final raw = await utf8.decoder.bind(request).join();
        final body = raw.isEmpty ? null : jsonDecode(raw);
        if (request.uri.path.startsWith('/api/v1/pa/')) {
          requests.add({
            'method': request.method,
            'path': request.uri.path,
            'body': body,
          });
        }
        request.response.headers.contentType = ContentType.json;
        if (request.uri.path == '/api/v1/pa/config') {
          final rawName = ((body as Map?)?['name'] as String?)?.trim() ?? '';
          request.response.write(
            jsonEncode({
              'name': rawName.isEmpty ? defaultPaName : rawName,
              'avatar': body?['avatar'],
              'audit_github_prs': body?['audit_github_prs'],
              'avatar_image': body?['avatar'] == 'gallery/fox'
                  ? {
                      'id': '0123456789abcdef0123456789abcdef',
                      'mime': 'image/png',
                      'size': 2048,
                    }
                  : null,
              'sop_rules_count': 12,
              'home_dir': '/Users/test/.kode/pa',
              'reflection_enabled': true,
              'reflection_cron': '0 23 * * *',
              'auto_drive_level': 'l1_safe',
              'allow_auto_fix_tests': true,
              'allow_auto_small_patch': true,
              'architecture_smell_fix_threshold': 2,
              'signal_batch_threshold': 5,
              'version': 8,
              'updated_at_ms': 1798423200000,
            }),
          );
        } else if (request.uri.path == '/api/v1/pa/git' ||
            request.uri.path == '/api/v1/pa/git/sync') {
          final isSync = request.uri.path.endsWith('/sync');
          request.response.write(
            jsonEncode({
              'inherit_memory_remote':
                  (body as Map?)?['inherit_memory_remote'] ?? true,
              'remote': body?['remote'],
              'effective_remote': 'https://github.com/example/pa-vault.git',
              'branch': body?['branch'] ?? 'kode-pa',
              'auto_sync': body?['auto_sync'] ?? true,
              'auto_push': body?['auto_push'] ?? true,
              'head_sha': 'a1b2c3d4e5f60000',
              'dirty': false,
              'sync_pending': !isSync,
              'last_sync_at_ms': isSync ? 1798423260000 : null,
              'last_error': null,
            }),
          );
        }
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

      final updated = await api.updatePaConfig(
        expectedVersion: 7,
        name: '阿诺',
        avatar: 'gallery/fox',
        auditGithubPrs: true,
      );
      expect(updated.auditGithubPrs, isTrue);
      expect(updated.name, '阿诺');
      expect(updated.avatar, 'gallery/fox');
      expect(updated.avatarImage?.id, '0123456789abcdef0123456789abcdef');
      expect(updated.sopRulesCount, 12);

      final cleared = await api.updatePaConfig(
        expectedVersion: 8,
        name: '',
        clearAvatar: true,
      );
      expect(cleared.name, 'Kira');
      expect(cleared.avatar, isNull);
      expect(cleared.avatarImage, isNull);

      final explicitPa = await api.updatePaConfig(
        expectedVersion: 8,
        name: 'PA',
        clearAvatar: true,
      );
      expect(explicitPa.name, 'PA');

      final git = await api.getPaGitConfig();
      expect(git.branch, 'kode-pa');
      expect(git.shortHeadSha, 'a1b2c3d');
      expect(git.inheritMemoryRemote, isTrue);

      final gitSaved = await api.updatePaGitConfig(
        inheritMemoryRemote: false,
        remote: 'git@github.com:example/pa.git',
        branch: 'kode-pa-main',
        autoSync: false,
        autoPush: true,
      );
      expect(gitSaved.inheritMemoryRemote, isFalse);
      expect(gitSaved.branch, 'kode-pa-main');

      final synced = await api.runPaGitSync();
      expect(synced.syncPending, isFalse);
      expect(synced.lastSyncAtMs, 1798423260000);

      expect(requests[0]['body'], {
        'expected_version': 7,
        'name': '阿诺',
        'avatar': 'gallery/fox',
        'audit_github_prs': true,
      });
      expect(requests[1]['body'], {
        'expected_version': 8,
        'name': '',
        'avatar': null,
      });
      expect(requests[2]['body'], {
        'expected_version': 8,
        'name': 'PA',
        'avatar': null,
      });
      expect(requests[5]['method'], 'POST');
      expect(requests[5]['path'], '/api/v1/pa/git/sync');
      expect(requests[5]['body'], <String, dynamic>{});
    },
  );
}
