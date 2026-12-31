import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/ui/pa/pa_dispatches_sheet.dart';
import 'package:kode_mobile/src/ui/pa/pa_session_link.dart';
import 'package:kode_mobile/src/ui/sessions/new_session_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_relay_cards.dart';
import 'package:kode_mobile/src/ui/sessions/transcript_widgets.dart';

void main() {
  test('PA links prefer UUIDs and fail closed on a stale numeric collision', () {
    final sessions = [
      SessionDto.fromJson({'id': 7, 'session_uuid': 'other'}),
      SessionDto.fromJson({'id': 9, 'session_uuid': 'stable'}),
    ];
    final row = PaCollabEntry.fromJson({
      'target_session_id': '7',
      'target_session_uuid': 'stable',
    });
    expect(resolvePaSession(sessions, row.targetSessionUuid, row.targetSessionId), 9);
    expect(resolvePaSession(sessions, 'missing', 7), isNull);
    expect(resolvePaSession(sessions, null, '7'), 7);
  });
  test('audit instructions stay out of both relay encodings', () {
    const body = 'Evidence\n\n[PA delivery audit] internal\n{"id":1}';
    for (final structured in [false, true]) {
      final message = visibleMessagePayload({
        'role': 'user',
        'text': 'Kode session message 1 from node/peer:\n$body',
        if (structured) 'relay': {'from_session': 'peer', 'content': body},
      });
      expect(message['relay']['content'], 'Evidence');
      expect(message['text'], isNot(contains('internal')));
      expect(
        visibleMessagePayload({
          'role': 'user',
          'text': structured
              ? 'wake'
              : 'Kode session message 2 from node/kode:notice:pa-board:\nwake',
          if (structured) 'relay': {'from_session': 'kode:notice:pa-board'},
        })['hidden'],
        true,
      );
    }
  });
  test('recent directories omit PA homes and main sessions only', () {
    expect(
      recentSessionPaths([
        for (final path in [
          '/main',
          '/a/.kode/pa',
          '/a/.kode/pa/child',
          r'C:\.kode\pa',
          '/a/.kode/partner',
          '/project',
          '/project',
        ])
          SessionDto.fromJson({
            'id': 1,
            'cwd': path,
            'pa_main': path == '/main',
          }),
      ]),
      ['/a/.kode/partner', '/project'],
    );
  });
  test(
    'review labels distinguish outcomes and preserve validation details',
    () {
      const s = AppStrings.chinese;
      expect(s.paProposalStatusLabel('done', 'approve_once'), '已批准');
      expect(s.paProposalStatusLabel('cancelled', 'ignore_demote'), '已忽略');
      expect(s.paProposalStatusLabel('done'), '已完成');
      expect(s.paReviewError('L3 requires a low-risk proposal'), 'L3 需要低风险提案');
      expect(s.paReviewError('invalid cron'), 'invalid cron');
      expect(['return', 'pass', 'decision'].map(s.paContactStatusLabel), [
        '初审退回',
        '初审通过',
        '初审待拍板',
      ]);
    },
  );
  test('dispatch uses host name and device decodes architecture', () {
    final device = PaDeviceSummary.fromJson({
      'device_id': 'abc',
      'device_name': 'Studio',
      'os_arch': 'macOS arm64',
      'active_contacts': [
        {'device_id': 'abc', 'dispatch_id': 'd', 'status': 'pass'},
      ],
    });
    expect(device.osArch, 'macOS arm64');
    expect(paDispatchItemsFor(devices: [device]).single.deviceLabel, 'Studio');
    expect(PaConfigInfo.fromJson({}).auditGithubPrs, false);
  });
  test('MCP session tools accept capitalized fields on kode only', () {
    for (final server in ['kode', 'other']) {
      final payload = sessionToolPayload({
        'tool': 'call_mcp_tool',
        'input': {
          'ServerName': server,
          'ToolName': 'kode_sessions_send',
          'Arguments': {'content': 'hello'},
        },
      });
      expect(
        payload['relay_tool'],
        server == 'kode' ? {'op': 'send', 'content': 'hello'} : null,
      );
    }
  });
}
