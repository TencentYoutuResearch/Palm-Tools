// 协议解析单元测试 —— 与 Rust Envelope / SessionDto 字段对齐。
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';

void main() {
  test('session queue snapshots decode and survive unrelated updates', () {
    final session = SessionDto.fromJson({
      'id': 1,
      'queued_inputs': [
        {
          'id': 'pending',
          'text': 'Full text',
          'text_preview': 'Full',
          'has_attachments': true,
        },
      ],
    });
    final item = session.copyWith(status: 'busy').queuedInputs.single;
    expect(item.id, 'pending');
    expect(item.text, 'Full text');
    expect(item.textPreview, 'Full');
    expect(item.hasAttachments, isTrue);
    expect(SessionDto.fromJson({'id': 2}).queuedInputs, isEmpty);
  });

  test('a stalled queue decodes and survives a status-only update', () {
    final session = SessionDto.fromJson({
      'id': 3,
      'queued_inputs': [
        {'id': 'pending', 'text': 'Full text'},
      ],
      'queue_stalled': {
        'since': 1700000000000,
        'attempts': 6,
        'retry_at': null,
        'error': 'EIO: Agent registry write failed',
      },
    });
    final stalled = session.copyWith(status: 'idle').queueStalled!;
    expect(stalled.since, 1700000000000);
    expect(stalled.attempts, 6);
    expect(stalled.retryAt, isNull);
    expect(stalled.retrying, isFalse);
    expect(stalled.error, 'EIO: Agent registry write failed');
    expect(
      SessionDto.fromJson({
        'id': 4,
        'queue_stalled': {'attempts': 2, 'retry_at': 5},
      }).queueStalled!.retrying,
      isTrue,
    );
    expect(SessionDto.fromJson({'id': 5}).queueStalled, isNull);
  });

  test('runtime permission options survive snapshot updates', () {
    final session = SessionDto.fromJson({
      'id': 8,
      'permission_mode': 'reviewed',
      'permission_modes': [
        {
          'id': 'reviewed',
          'label': 'Reviewed',
          'description': 'Review changes',
        },
      ],
    });
    final updated = session.copyWith(status: 'busy');
    expect(updated.permissionMode, 'reviewed');
    expect(updated.permissionModes!.single['id'], 'reviewed');
  });
  group('AskUserQuestion grouping', () {
    test('groups expanded questions from one tool call', () {
      expect(askQuestionGroupId('tooluse-abc-0'), 'tooluse-abc');
      expect(askQuestionGroupId('tooluse-abc-1'), 'tooluse-abc');
      expect(askQuestionGroupId('standalone'), 'standalone');
    });
  });

  group('PairingInvite.tryParseUri', () {
    test('parses centralized pairing URI', () {
      final invite = PairingInvite.tryParseUri(
        'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_123&secret=kp_abc',
      );
      expect(invite, isNotNull);
      expect(invite!.serverUrl, 'https://sync.example.com');
      expect(invite.pairingId, 'pair_123');
      expect(invite.secret, 'kp_abc');
    });

    test('rejects wrong scheme', () {
      expect(PairingInvite.tryParseUri('http://example.com'), isNull);
    });

    test('rejects missing fields', () {
      expect(
        PairingInvite.tryParseUri(
          'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com',
        ),
        isNull,
      );
    });

    test('rejects non-http server URLs', () {
      final invite = PairingInvite.tryParseUri(
        'kode://cloud-pair?server=file%3A%2F%2F%2Ftmp%2Fsync&pairing_id=p&secret=s',
      );
      expect(invite, isNull);
    });
    test('a release phone refuses a code for an http server', () {
      addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);
      PairingInvite.allowInsecurePairingOverride = false;
      const code =
          'kode://cloud-pair?server=http%3A%2F%2F127.0.0.1%3A18787&pairing_id=p&secret=s';
      expect(PairingInvite.tryParseUri(code), isNull);
      expect(PairingInvite.allowsServer('http://127.0.0.1:18787'), isFalse);
      // The same code is readable when the rule is lifted, so a phone can
      // say why it was refused.
      expect(PairingInvite.tryParseUri(code, allowInsecure: true), isNotNull);
      expect(
        PairingInvite.tryParseUri(code.replaceFirst('http%3A', 'https%3A')),
        isNotNull,
      );
    });

    test('a debug phone may pair with a local http server', () {
      expect(PairingInvite.allowInsecurePairing, isTrue);
      expect(
        PairingInvite.tryParseUri(
          'kode://pair?server=http%3A%2F%2F127.0.0.1%3A18787&pairing_id=p&secret=s',
        ),
        isNotNull,
      );
    });
  });

  group('Endpoint URLs', () {
    test('builds correct base/ws URLs', () {
      final ep = Endpoint(
        serverUrl: 'https://sync.example.com/',
        token: 'T0kEn',
        deviceId: 'dev_1',
        deviceName: 'Studio Mac',
      );
      expect(ep.baseUrl, 'https://sync.example.com');
      expect(ep.wsUrl, 'wss://sync.example.com/ws');
    });
  });

  group('Envelope', () {
    test('parses minimal envelope', () {
      final e = Envelope.fromJson({
        'protocol_version': 'v1',
        'schema_version': 1,
        'session_id': 7,
        'ts': 1700000000000,
        'type': 'message',
        'payload': {'role': 'user', 'text': 'hi'},
      });
      expect(e.type, 'message');
      expect(e.sessionId, 7);
      expect(e.payload['role'], 'user');
    });

    test('handles missing optional fields with defaults', () {
      final e = Envelope.fromJson({
        'session_id': 1,
        'ts': 1,
        'type': 'meta',
        'payload': {},
      });
      expect(e.protocolVersion, 'v1');
      expect(e.schemaVersion, 1);
    });
  });

  group('kode.json/v1 stream control', () {
    test('Envelope parses seq / upstream_seq / node_id', () {
      final e = Envelope.fromJson({
        'protocol_version': 'kode.json/v1',
        'schema_version': 1,
        'session_id': 7,
        'ts': 1700000000000,
        'type': 'message',
        'seq': 42,
        'upstream_seq': 7.0,
        'node_id': 'desktop-a',
        'payload': {'role': 'user', 'text': 'hi'},
      });
      expect(e.protocolVersion, 'kode.json/v1');
      expect(e.seq, 42);
      expect(e.upstreamSeq, 7);
      expect(e.nodeId, 'desktop-a');
      expect(e.payload['text'], 'hi');
    });

    test('Envelope keeps legacy defaults and tolerates null v1 fields', () {
      final e = Envelope.fromJson({
        'session_id': 1,
        'ts': 1,
        'type': 'meta',
        'payload': {},
        'seq': null,
        'upstream_seq': null,
        'node_id': null,
      });
      expect(e.protocolVersion, 'v1');
      expect(e.schemaVersion, 1);
      expect(e.seq, isNull);
      expect(e.upstreamSeq, isNull);
      expect(e.nodeId, isNull);

      // Existing constructor call sites stay source-compatible.
      final legacy = Envelope(
        protocolVersion: 'v1',
        schemaVersion: 1,
        sessionId: 1,
        ts: 1,
        type: 'message',
        payload: const {},
      );
      expect(legacy.seq, isNull);
      expect(legacy.upstreamSeq, isNull);
      expect(legacy.nodeId, isNull);
    });

    test('Envelope still decodes a JSON-string payload', () {
      final e = Envelope.fromJson({
        'session_id': 3,
        'ts': 2,
        'type': 'message',
        'payload': '{"text":"string payload"}',
        'seq': 9,
      });
      expect(e.payload['text'], 'string payload');
      expect(e.seq, 9);
    });

    test('MissedPayload parses snapshot, active sessions and reason', () {
      final missed = MissedPayload.fromJson({
        'missed_count': 50,
        'snapshot_seq': 61,
        'reason': 'broadcast_lagged',
        'active_sessions': [1, 2.0, 'bad'],
        'snapshot': {
          'sessions': [
            {'id': 7, 'title': 'after lag'},
          ],
        },
      });
      expect(missed.missedCount, 50);
      expect(missed.snapshotSeq, 61);
      expect(missed.reason, 'broadcast_lagged');
      expect(missed.activeSessions, [1, 2]);
      expect(missed.snapshotSessions, hasLength(1));
      expect(missed.snapshotSessions!.single, isA<Map>());
    });

    test('MissedPayload tolerates empty / malformed JSON', () {
      final empty = MissedPayload.fromJson(const {});
      expect(empty.missedCount, 0);
      expect(empty.snapshotSeq, 0);
      expect(empty.reason, '');
      expect(empty.activeSessions, isNull);
      expect(empty.snapshot, isNull);
      expect(empty.snapshotSessions, isNull);

      final malformed = MissedPayload.fromJson({
        'missed_count': 'many',
        'snapshot_seq': null,
        'active_sessions': 'oops',
        'snapshot': 'not-a-map',
      });
      expect(malformed.missedCount, 0);
      expect(malformed.snapshotSeq, 0);
      expect(malformed.snapshot, isNull);
      expect(MissedPayload.fromJson(null).snapshotSeq, 0);
      expect(MissedPayload.fromJson('nope').snapshotSeq, 0);
    });

    test('HeartbeatPayload parses seq / ts and tolerates missing fields', () {
      final hb = HeartbeatPayload.fromJson({'seq': 88, 'ts': 1700000000000});
      expect(hb.seq, 88);
      expect(hb.ts, 1700000000000);
      expect(HeartbeatPayload.fromJson(const {}).seq, isNull);
      expect(HeartbeatPayload.fromJson(null).ts, isNull);
      expect(HeartbeatPayload.fromJson({'seq': 'bad'}).seq, isNull);
    });

    test('StreamTracker aligns with Rust shouldDeliver / onSnapshot', () {
      final tracker = StreamTracker(10);
      expect(tracker.lastSeq, 10);
      expect(tracker.snapshotFloor, 10);
      expect(tracker.shouldDeliver(9), isFalse);
      expect(tracker.shouldDeliver(10), isFalse);
      expect(tracker.shouldDeliver(11), isTrue);
      expect(tracker.lastSeq, 11);
      expect(tracker.shouldDeliver(null), isTrue, reason: 'legacy host');

      tracker.onSnapshot(61);
      expect(tracker.lastSeq, 61);
      expect(tracker.snapshotFloor, 61);
      expect(tracker.shouldDeliver(60), isFalse);
      expect(tracker.shouldDeliver(61), isFalse);
      expect(tracker.shouldDeliver(62), isTrue);
      expect(tracker.lastSeq, 62);

      // onSnapshot is monotonic; a stale snapshot never lowers the floor.
      tracker.onSnapshot(30);
      expect(tracker.snapshotFloor, 61);
      expect(tracker.lastSeq, 62);
      tracker.observeSeq(90);
      expect(tracker.lastSeq, 90);
      expect(tracker.snapshotFloor, 61);
      expect(tracker.shouldDeliver(70), isTrue);
    });

    test('default StreamTracker delivers legacy frames', () {
      final tracker = StreamTracker();
      expect(tracker.shouldDeliver(null), isTrue);
      expect(tracker.shouldDeliver(1), isTrue);
      expect(tracker.lastSeq, 1);
    });
  });

  group('SessionDto', () {
    test('parses full payload', () {
      final s = SessionDto.fromJson({
        'id': 42,
        'backend_key': 'codebuddy',
        'title': 'fix nav',
        'model': 'claude-opus-4.7',
        'status': 'busy',
        'cwd': '/Users/foo/proj',
        'session_uuid': 'abc-123',
        'tokens': {'input': 1000, 'output': 200, 'cached': 50, 'total': 1200},
        'context_pct': 12.5,
        'cost_usd': 0.0123,
        'steering_available': true,
        'busy_send_mode': 'steer',
      });
      expect(s.id, 42);
      expect(s.title, 'fix nav');
      expect(s.tokens.cached, 50);
      expect(s.contextPct, 12.5);
      expect(s.steeringAvailable, isTrue);
      expect(s.busySendMode, 'steer');
    });

    test('tolerates missing tokens / context', () {
      final s = SessionDto.fromJson({
        'id': 1,
        'backend_key': 'echo',
        'title': '',
        'model': 'auto',
        'status': 'starting',
      });
      expect(s.tokens.total, 0);
      expect(s.contextPct, isNull);
      expect(s.steeringAvailable, isFalse);
      expect(s.busySendMode, 'queue');
    });

    test('copyWith updates live status without losing metadata', () {
      final s = SessionDto.fromJson({
        'id': 7,
        'backend_key': 'codex',
        'title': 'active task',
        'model': 'gpt-test',
        'status': 'idle',
        'cwd': '/tmp/project',
        'tokens': {'total': 12},
        'steering_available': true,
        'busy_send_mode': 'steer',
      });
      final busy = s.copyWith(status: 'busy');
      expect(busy.status, 'busy');
      expect(busy.title, 'active task');
      expect(busy.cwd, '/tmp/project');
      expect(busy.tokens.total, 12);
      expect(busy.steeringAvailable, isTrue);
      expect(busy.busySendMode, 'steer');
    });
  });

  group('ServerHealth.supports', () {
    test(
      'treats kode-relay with sessions=true and no queue.* caps as supporting queue steer/edit',
      () {
        final relay = ServerHealth.fromJson({
          'server_kind': 'kode-relay',
          'sessions': true,
          'capabilities': ['peer.link.v1'],
        });
        expect(relay.supports(ServerCapability.queueSteer), isTrue);
        expect(relay.supports(ServerCapability.queueEdit), isTrue);
        expect(relay.supports(ServerCapability.bindingsRotate), isFalse);
      },
    );

    test(
      'does not enable queue.steer for sync-server or relay with sessions=false or explicit queue.*',
      () {
        final oldSync = ServerHealth.fromJson({
          'server_kind': 'kode-sync-server',
          'sessions': true,
          'capabilities': ['peer.link.v1'],
        });
        expect(oldSync.supports(ServerCapability.queueSteer), isFalse);

        final relayNoSessions = ServerHealth.fromJson({
          'server_kind': 'kode-relay',
          'sessions': false,
          'capabilities': ['peer.link.v1'],
        });
        expect(relayNoSessions.supports(ServerCapability.queueSteer), isFalse);

        final relayEditOnly = ServerHealth.fromJson({
          'server_kind': 'kode-relay',
          'sessions': true,
          'capabilities': ['peer.link.v1', 'queue.edit'],
        });
        expect(relayEditOnly.supports(ServerCapability.queueEdit), isTrue);
        expect(relayEditOnly.supports(ServerCapability.queueSteer), isFalse);
      },
    );
  });
}
