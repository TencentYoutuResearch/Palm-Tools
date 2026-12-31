/// 协议数据模型 —— 与 docs/PROTOCOL.md v1 对齐。
///
/// 凡事故意手写 from/to JSON,不引 build_runner / json_serializable —— 启动期
/// 编译时间一倍以上,而 schema 字段就这么多,值不当那个。
library;

import 'dart:convert';

import 'package:flutter/foundation.dart' show kDebugMode, visibleForTesting;

import 'subagents.dart';

export 'subagents.dart';

/// Bridge expands one AskUserQuestion tool call into ids such as `call-0`,
/// `call-1`. Mobile groups them into one editable submit panel.
String askQuestionGroupId(String questionId) {
  // PTY approvals end in a timestamp, not a question index. Each occurrence
  // represents a separate prompt and must never join a multi-question form.
  if (questionId.startsWith('pty-') || questionId.startsWith('acp-')) {
    return questionId;
  }
  return questionId.replaceFirst(RegExp(r'-\d+$'), '');
}

/// kode.json/v1 帧名 / feature 常量(对齐 crates/kode-protocol 的
/// `CONNECTION_HELLO_EVENT` / `FEATURE_CURSOR_LEDGER` 与编排域事件名)。
/// 新代码不手拼这些字面量。
const connectionHelloEvent = 'connection.hello';
const cursorLedgerFeature = 'cursor_ledger';
const botBoardUpdatedEvent = 'bot.board.updated';

/// envelope 外壳。所有 WS / /history 事件都套这个。
///
/// `seq` / `upstream_seq` / `node_id` 是 kode.json/v1 新增的可选字段。旧 host
/// 不带这些字段,因此 Dart 侧全部可空 —— 缺 seq 的业务帧永远不过滤。
class Envelope {
  final String protocolVersion;
  final int schemaVersion;
  final int sessionId;
  final int ts; // unix ms
  final String type;
  final Map<String, dynamic> payload;

  /// Producer-side monotonic stream sequence (exclusive history cursor).
  final int? seq;

  /// Sequence assigned by the upstream hop when the frame was relayed.
  final int? upstreamSeq;

  /// Node that produced / forwarded this frame.
  final String? nodeId;

  Envelope({
    required this.protocolVersion,
    required this.schemaVersion,
    required this.sessionId,
    required this.ts,
    required this.type,
    required this.payload,
    this.seq,
    this.upstreamSeq,
    this.nodeId,
  });

  factory Envelope.fromJson(Map<String, dynamic> j) => Envelope(
    protocolVersion: j['protocol_version'] as String? ?? 'v1',
    schemaVersion: (j['schema_version'] as num?)?.toInt() ?? 1,
    sessionId: (j['session_id'] as num).toInt(),
    ts: (j['ts'] as num).toInt(),
    type: j['type'] as String,
    payload: j['payload'] is Map<String, dynamic>
        ? j['payload'] as Map<String, dynamic>
        : (j['payload'] is String
              ? jsonDecode(j['payload'] as String) as Map<String, dynamic>
              : <String, dynamic>{}),
    seq: _intOrNull(j['seq']),
    upstreamSeq: _intOrNull(j['upstream_seq']),
    nodeId: _stringOrNull(j['node_id']),
  );

  @override
  String toString() => 'Envelope($type sid=$sessionId ts=$ts)';
}

int? _intOrNull(Object? value) => value is num ? value.toInt() : null;

String? _stringOrNull(Object? value) => value is String ? value : null;

/// `stream.missed` 控制帧 payload。消费端用它抬高水位并做 REST/快照对账。
///
/// 对齐 Rust `MissedPayload`;老服务端或半截 JSON 缺字段时一律降级为默认值,
/// 不让控制帧把 UI 打挂。
class MissedPayload {
  final int missedCount;
  final int snapshotSeq;
  final String reason;
  final List<int>? activeSessions;

  /// 通常是 `{"sessions": [...]}`;非 Map 直接忽略。
  final Map<String, dynamic>? snapshot;

  const MissedPayload({
    this.missedCount = 0,
    this.snapshotSeq = 0,
    this.reason = '',
    this.activeSessions,
    this.snapshot,
  });

  factory MissedPayload.fromJson(Object? raw) {
    if (raw is! Map) return const MissedPayload();
    final j = raw;
    return MissedPayload(
      missedCount: _intOrNull(j['missed_count']) ?? 0,
      snapshotSeq: _intOrNull(j['snapshot_seq']) ?? 0,
      reason: _stringOrNull(j['reason']) ?? '',
      activeSessions: j['active_sessions'] is List
          ? [
              for (final id in j['active_sessions'] as List)
                if (id is num) id.toInt(),
            ]
          : null,
      snapshot: j['snapshot'] is Map
          ? Map<String, dynamic>.from(j['snapshot'] as Map)
          : null,
    );
  }

  /// `{"sessions": [...]}` 中的 session DTO 列表;缺失/畸形返回 null。
  List<Object?>? get snapshotSessions {
    final sessions = snapshot?['sessions'];
    return sessions is List ? sessions : null;
  }
}

/// `stream.heartbeat` 控制帧 payload:证明连接存活并暴露生产端当前水位。
class HeartbeatPayload {
  final int? seq;
  final int? ts;

  const HeartbeatPayload({this.seq, this.ts});

  factory HeartbeatPayload.fromJson(Object? raw) {
    if (raw is! Map) return const HeartbeatPayload();
    return HeartbeatPayload(
      seq: _intOrNull(raw['seq']),
      ts: _intOrNull(raw['ts']),
    );
  }
}

/// 与 Rust `kode_protocol::StreamTracker` 对齐的消费端水位。
///
/// `shouldDeliver` 对 `seq <= snapshotFloor` 返回 false;seq 为 null 时返回 true
/// (旧 host 没有 seq,不能误杀事件)。`onSnapshot` 单调抬高 floor 与 lastSeq。
class StreamTracker {
  int _lastSeq;
  int _snapshotFloor;

  StreamTracker([int initialSeq = 0])
    : _lastSeq = initialSeq,
      _snapshotFloor = initialSeq;

  int get lastSeq => _lastSeq;
  int get snapshotFloor => _snapshotFloor;

  bool shouldDeliver(int? seq) {
    if (seq == null) return true;
    if (seq <= _snapshotFloor) return false;
    if (seq > _lastSeq) _lastSeq = seq;
    return true;
  }

  void onSnapshot(int snapshotSeq) {
    if (snapshotSeq > _snapshotFloor) _snapshotFloor = snapshotSeq;
    if (snapshotSeq > _lastSeq) _lastSeq = snapshotSeq;
  }

  /// 心跳只报告生产端水位,不是快照,不能抬高 floor。
  void observeSeq(int seq) {
    if (seq > _lastSeq) _lastSeq = seq;
  }

  /// 每次新 WS 连接 (`connection.hello`) 重置水位基线:服务端重启后内存
  /// `AtomicU64` 序号会归零,若沿用旧连接的单调 floor 会误杀新连接的所有事件。
  void reset([int initialSeq = 0]) {
    _lastSeq = initialSeq;
    _snapshotFloor = initialSeq;
  }
}

/// kode.json/v1 三游标账本状态 (Rust `kode_protocol::CursorState`)。
///
/// `news` 是触及该会话的最高语义 seq，`seen` / `noted` 单调推进；未读统一由
/// `news - seen` 推导。服务端也发 `unread` / `unnoted` / `retention_floor`，
/// 消费端不依赖它们，半截响应不会把 UI 带偏。旧 host 没有 ledger 时接口 404，
/// 不要用毫秒时间戳伪造 seq 游标。
class CursorState {
  final String nodeId;
  final String sessionId;
  final int news;
  final int seen;
  final int noted;

  const CursorState({
    this.nodeId = '',
    this.sessionId = '',
    this.news = 0,
    this.seen = 0,
    this.noted = 0,
  });

  factory CursorState.fromJson(Map<String, dynamic> j) => CursorState(
    nodeId: _stringOrNull(j['node_id']) ?? '',
    sessionId: _stringOrNull(j['session_id']) ?? '',
    news: _intOrNull(j['news']) ?? 0,
    seen: _intOrNull(j['seen']) ?? 0,
    noted: _intOrNull(j['noted']) ?? 0,
  );

  int get unread => news > seen ? news - seen : 0;
  int get unnoted => news > noted ? news - noted : 0;
  int get retentionFloor => seen < noted ? seen : noted;

  CursorState copyWith({
    String? nodeId,
    String? sessionId,
    int? news,
    int? seen,
    int? noted,
  }) => CursorState(
    nodeId: nodeId ?? this.nodeId,
    sessionId: sessionId ?? this.sessionId,
    news: news ?? this.news,
    seen: seen ?? this.seen,
    noted: noted ?? this.noted,
  );

  CursorState withNews(int seq) => seq > news ? copyWith(news: seq) : this;

  CursorState advanceSeen(int seq) => seq > seen ? copyWith(seen: seq) : this;
}

/// `{ id, mime, size }` as carried in session DTOs, `message` or `tool_use` payloads.
class SessionImageRef {
  final String id;
  final String mime;
  final int size;
  final String? deviceId;

  const SessionImageRef({
    required this.id,
    required this.mime,
    required this.size,
    this.deviceId,
  });

  static final _idPattern = RegExp(r'^[0-9a-f]{32}$');

  String get extension => switch (mime.trim().toLowerCase()) {
    'image/jpeg' || 'image/jpg' => 'jpg',
    'image/gif' => 'gif',
    'image/webp' => 'webp',
    'image/bmp' => 'bmp',
    _ => 'png',
  };

  /// Whether Flutter's built-in raster [Image] codec can decode this MIME type.
  /// Non-raster or unknown types (such as `image/svg+xml`) fall back cleanly to
  /// placeholders without crashing or spamming decode errors.
  bool get isSupportedRaster => switch (mime.trim().toLowerCase()) {
    'image/png' ||
    'image/jpeg' ||
    'image/jpg' ||
    'image/gif' ||
    'image/webp' ||
    'image/bmp' ||
    'image/wbmp' => true,
    _ => false,
  };

  String get name => 'kode-$id.$extension';

  static SessionImageRef? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    if (id is! String || !_idPattern.hasMatch(id)) return null;
    final rawMime = raw['mime'];
    final mime = rawMime is String && rawMime.trim().isNotEmpty
        ? rawMime.trim()
        : 'image/png';
    return SessionImageRef(
      id: id,
      mime: mime,
      size: (raw['size'] as num?)?.toInt() ?? 0,
      deviceId: raw['device_id'] is String ? raw['device_id'] as String : null,
    );
  }

  /// Valid refs in [raw]; anything else in the list is skipped, so a
  /// malformed id can never name a path outside the cache.
  static List<SessionImageRef> listFrom(Object? raw) {
    if (raw is! List) return const [];
    return [for (final item in raw) ?tryParse(item)];
  }

  @override
  bool operator ==(Object other) =>
      other is SessionImageRef &&
      other.id == id &&
      other.mime == mime &&
      other.size == size &&
      other.deviceId == deviceId;

  @override
  int get hashCode => Object.hash(id, mime, size, deviceId);
}

/// 协议 §4.1 / §5.3 session 对象。
class QueuedInput {
  final Map<String, dynamic> meta;
  final String id;
  final String text;
  final String textPreview;
  final bool hasAttachments;
  final Object? createdAt;

  const QueuedInput.fromFields({
    this.meta = const {},
    required this.id,
    required this.text,
    required this.textPreview,
    required this.hasAttachments,
    this.createdAt,
  });

  factory QueuedInput.fromJson(Map<String, dynamic> json) =>
      QueuedInput.fromFields(
        meta: {
          if (json['meta'] case final Map meta) ...Map<String, dynamic>.from(meta),
          for (final key in ['pa_system', 'source_kind'])
            if (json.containsKey(key)) key: json[key],
        },
        id: json['id'] as String,
        text: json['text'] as String? ?? '',
        textPreview:
            json['text_preview'] as String? ?? json['text'] as String? ?? '',
        hasAttachments: json['has_attachments'] == true,
        createdAt: json['created_at'],
      );
}

/// Why the desktop stopped with input still queued (`queue_stalled`). The
/// desktop retries on its own while [retryAt] is set; afterwards the queue
/// waits for a repair or a new message.
class QueueStalled {
  final int? since;
  final int? attempts;
  final int? retryAt;
  final String error;

  const QueueStalled.fromFields({
    this.since,
    this.attempts,
    this.retryAt,
    this.error = '',
  });

  factory QueueStalled.fromJson(Map<String, dynamic> json) =>
      QueueStalled.fromFields(
        since: (json['since'] as num?)?.toInt(),
        attempts: (json['attempts'] as num?)?.toInt(),
        retryAt: (json['retry_at'] as num?)?.toInt(),
        error: json['error'] as String? ?? '',
      );

  bool get retrying => retryAt != null;

  @override
  bool operator ==(Object other) =>
      other is QueueStalled &&
      other.since == since &&
      other.attempts == attempts &&
      other.retryAt == retryAt &&
      other.error == error;

  @override
  int get hashCode => Object.hash(since, attempts, retryAt, error);
}

class SessionDto {
  final String? reasoningEffort;
  final int id;
  final String backendKey;
  final String title;
  final String? intent;
  final String model;
  final String status; // starting / idle / busy / exited
  final String? cwd;
  final String? sessionUuid;
  final TokensDto tokens;
  final double? contextPct;
  final double? costUsd;
  final String? runtimeBackendKey;
  final String? permissionMode;
  final List<Map<String, dynamic>>? permissionModes;

  /// Whether the session's running Agent supports mid-turn steering.
  final bool steeringAvailable;

  /// Desktop default for sending while busy: `queue` or `steer`.
  final String busySendMode;
  final List<QueuedInput> queuedInputs;

  /// Set when the desktop stopped with the queue above still waiting.
  final QueueStalled? queueStalled;
  final String? botId;
  final String? botName;
  final String? botTagline;
  final bool paMain;
  final String? botKind;
  final String? avatarId;
  final String? banner;
  final SessionImageRef? avatarImage;
  final SessionImageRef? backgroundImage;
  final SessionImageRef? bannerImage;

  /// The session that started this one, and how: `helper` | `subtask` | `watch`.
  final int? parentSessionId;
  final String? childKind;
  final Map<String, dynamic>? attention;

  /// Shared child-session projection from the bridge: real activity from the
  /// durable runtime log, archive state and the recent-turn floor. Clients must
  /// not derive duration or the turn window from directory/link times.
  final int? childStartedAt;
  final int? childLastActiveAt;
  final int? childRecentFloor;
  final int? recentTurnFloor;
  final bool childArchived;

  /// Children this session's Agent runs in-process.
  final List<SubagentDto> subagents;

  bool get isBot => botId != null && botId!.trim().isNotEmpty;

  SessionDto({
    this.reasoningEffort,
    required this.id,
    required this.backendKey,
    required this.title,
    this.intent,
    required this.model,
    required this.status,
    this.cwd,
    this.sessionUuid,
    required this.tokens,
    this.contextPct,
    this.costUsd,
    this.runtimeBackendKey,
    this.permissionMode,
    this.permissionModes,
    this.steeringAvailable = false,
    this.busySendMode = 'queue',
    this.queuedInputs = const [],
    this.queueStalled,
    this.botId,
    this.botName,
    this.botTagline,
    this.paMain = false,
    this.botKind,
    this.avatarId,
    this.banner,
    this.avatarImage,
    this.backgroundImage,
    this.bannerImage,
    this.parentSessionId,
    this.childKind,
    this.attention,
    this.childStartedAt,
    this.childLastActiveAt,
    this.childRecentFloor,
    this.recentTurnFloor,
    this.childArchived = false,
    this.subagents = const [],
  });

  factory SessionDto.fromJson(Map<String, dynamic> j) => SessionDto(
    id: (j['id'] as num).toInt(),
    reasoningEffort: j['reasoning_effort'] as String?,
    backendKey: j['backend_key'] as String? ?? '?',
    title: j['title'] as String? ?? '',
    intent: j['intent'] as String?,
    model: j['model'] as String? ?? 'auto',
    status: j['status'] as String? ?? 'starting',
    cwd: j['cwd'] as String?,
    sessionUuid: j['session_uuid'] as String?,
    tokens: TokensDto.fromJson(
      (j['tokens'] as Map<String, dynamic>? ?? const {}),
    ),
    contextPct: (j['context_pct'] as num?)?.toDouble(),
    costUsd: (j['cost_usd'] as num?)?.toDouble(),
    runtimeBackendKey: j['runtime_backend_key'] as String?,
    permissionMode: j['permission_mode'] as String?,
    permissionModes: (j['permission_modes'] as List?)
        ?.map((option) => Map<String, dynamic>.from(option as Map))
        .toList(),
    steeringAvailable: j['steering_available'] == true,
    busySendMode: j['busy_send_mode'] == 'steer' ? 'steer' : 'queue',
    queuedInputs: ((j['queued_inputs'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .where((item) => item['id'] is String)
        .map(QueuedInput.fromJson)
        .toList(growable: false),
    queueStalled: j['queue_stalled'] is Map
        ? QueueStalled.fromJson(
            Map<String, dynamic>.from(j['queue_stalled'] as Map),
          )
        : null,
    botId: j['bot_id'] as String?,
    botName: j['bot_name'] as String?,
    botTagline: j['bot_tagline'] as String?,
    paMain: j['pa_main'] == true,
    botKind: j['bot_kind'] as String?,
    avatarId: j['avatar_id'] as String?,
    banner: j['banner'] as String?,
    avatarImage: SessionImageRef.tryParse(j['avatar_image']),
    backgroundImage: SessionImageRef.tryParse(j['background_image']),
    bannerImage: SessionImageRef.tryParse(j['banner_image']),
    parentSessionId: (j['parent_session_id'] as num?)?.toInt(),
    childKind: j['child_kind'] as String?,
    attention: j['attention'] is Map
        ? Map<String, dynamic>.from(j['attention'] as Map)
        : null,
    childStartedAt: (j['child_started_at'] as num?)?.toInt(),
    childLastActiveAt: (j['child_last_active_at'] as num?)?.toInt(),
    childRecentFloor: (j['child_recent_floor'] as num?)?.toInt(),
    recentTurnFloor: (j['recent_turn_floor'] as num?)?.toInt(),
    childArchived: j['child_archived'] == true,
    subagents: SubagentDto.listFrom(j['subagents']),
  );

  SessionDto copyWith({
    String? reasoningEffort,
    bool clearReasoningEffort = false,
    String? title,
    String? model,
    String? status,
    TokensDto? tokens,
    double? contextPct,
    double? costUsd,
    bool? steeringAvailable,
    String? busySendMode,
    List<QueuedInput>? queuedInputs,
    QueueStalled? queueStalled,
  }) => SessionDto(
    id: id,
    backendKey: backendKey,
    title: title ?? this.title,
    intent: title == null || title == this.title ? intent : null,
    model: model ?? this.model,
    reasoningEffort: clearReasoningEffort
        ? null
        : reasoningEffort ?? this.reasoningEffort,
    status: status ?? this.status,
    cwd: cwd,
    sessionUuid: sessionUuid,
    tokens: tokens ?? this.tokens,
    contextPct: contextPct ?? this.contextPct,
    costUsd: costUsd ?? this.costUsd,
    runtimeBackendKey: runtimeBackendKey,
    permissionMode: permissionMode,
    permissionModes: permissionModes,
    steeringAvailable: steeringAvailable ?? this.steeringAvailable,
    busySendMode: busySendMode ?? this.busySendMode,
    queuedInputs: queuedInputs ?? this.queuedInputs,
    queueStalled: queueStalled ?? this.queueStalled,
    botId: botId,
    botName: botName,
    botTagline: botTagline,
    paMain: paMain,
    botKind: botKind,
    avatarId: avatarId,
    banner: banner,
    avatarImage: avatarImage,
    backgroundImage: backgroundImage,
    bannerImage: bannerImage,
    parentSessionId: parentSessionId,
    childKind: childKind,
    attention: attention,
    childStartedAt: childStartedAt,
    childLastActiveAt: childLastActiveAt,
    childRecentFloor: childRecentFloor,
    recentTurnFloor: recentTurnFloor,
    childArchived: childArchived,
    subagents: subagents,
  );
}

class TokensDto {
  final int input, output, cached, total;
  TokensDto({this.input = 0, this.output = 0, this.cached = 0, this.total = 0});
  factory TokensDto.fromJson(Map<String, dynamic> j) => TokensDto(
    input: (j['input'] as num?)?.toInt() ?? 0,
    output: (j['output'] as num?)?.toInt() ?? 0,
    cached: (j['cached'] as num?)?.toInt() ?? 0,
    total: (j['total'] as num?)?.toInt() ?? 0,
  );
}

/// 鉴权 + 端点的本地存储模型。
///
/// 对应 docs/PROTOCOL.md §3 + 配对屏存储下来的内容。
class Endpoint {
  final String serverUrl;
  final String token;

  /// Worker that issued the pairing. This remains the credential owner.
  final String deviceId;
  final String deviceName;

  /// Monitor target selected by this phone. Null means the bound Worker.
  final String? workerId;
  final String? workerName;
  final String? serverKind;

  Endpoint({
    required this.serverUrl,
    required this.token,
    required this.deviceId,
    required this.deviceName,
    this.workerId,
    this.workerName,
    this.serverKind,
  });

  /// Account-relay desktops share one server and one account token; the
  /// desktop is selected per request instead of by a per-device token.
  static const relayKind = 'kode-relay';

  bool get isRelay => serverKind == relayKind;
  String get baseUrl => serverUrl.replaceAll(RegExp(r'/+$'), '');
  String get storageKey => '$baseUrl::$deviceId';
  String get activeWorkerId => workerId ?? deviceId;
  String get activeWorkerName => workerName ?? deviceName;
  String get wsUrl {
    final uri = Uri.parse(baseUrl);
    return uri
        .replace(
          scheme: uri.scheme == 'https' ? 'wss' : 'ws',
          path: '${uri.path.replaceAll(RegExp(r'/+$'), '')}/ws',
          queryParameters: isRelay ? {'device_id': deviceId} : null,
        )
        .toString();
  }

  Map<String, dynamic> toJson() => {
    'server_url': serverUrl,
    'token': token,
    'device_id': deviceId,
    'device_name': deviceName,
    if (workerId != null) 'worker_id': workerId,
    if (workerName != null) 'worker_name': workerName,
    if (serverKind != null) 'server_kind': serverKind,
  };

  factory Endpoint.fromJson(Map<String, dynamic> j) => Endpoint(
    serverUrl: j['server_url'] as String,
    token: j['token'] as String,
    deviceId: j['device_id'] as String,
    deviceName: j['device_name'] as String? ?? 'Kode Desktop',
    workerId: j['worker_id'] as String?,
    workerName: j['worker_name'] as String?,
    serverKind: j['server_kind'] as String?,
  );

  Endpoint copyWith({
    String? serverUrl,
    String? token,
    String? deviceId,
    String? deviceName,
    String? workerId,
    String? workerName,
    String? serverKind,
  }) => Endpoint(
    serverUrl: serverUrl ?? this.serverUrl,
    token: token ?? this.token,
    deviceId: deviceId ?? this.deviceId,
    deviceName: deviceName ?? this.deviceName,
    workerId: workerId ?? this.workerId,
    workerName: workerName ?? this.workerName,
    serverKind: serverKind ?? this.serverKind,
  );
}

class WorkerDto {
  final String workerId;
  final String name;
  final bool online;
  final int lastSeenAt;
  final String? kodeVersion;
  final String? os;
  final String? arch;
  final bool inventoryCapable;
  final bool bound;

  const WorkerDto({
    required this.workerId,
    required this.name,
    required this.online,
    required this.lastSeenAt,
    required this.kodeVersion,
    required this.os,
    required this.arch,
    required this.inventoryCapable,
    required this.bound,
  });

  factory WorkerDto.fromJson(Map<String, dynamic> json) => WorkerDto(
    workerId: json['worker_id'] as String,
    name: json['name'] as String? ?? 'Kode Worker',
    online: json['online'] as bool? ?? false,
    lastSeenAt: (json['last_seen_at'] as num?)?.toInt() ?? 0,
    kodeVersion: json['kode_version'] as String?,
    os: json['os'] as String?,
    arch: json['arch'] as String?,
    inventoryCapable: json['inventory_capable'] as bool? ?? false,
    bound: json['bound'] as bool? ?? false,
  );
}

/// One-time QR payload. This is exchanged for a mobile access token and is
/// never stored after a successful claim.
class PairingInvite {
  final String serverUrl;
  final String pairingId;
  final String secret;

  const PairingInvite({
    required this.serverUrl,
    required this.pairingId,
    required this.secret,
  });

  /// Whether a phone may claim a code for a plain `http://` server. Only a
  /// debug build talking to a local server, or a build made with
  /// `--dart-define=KODE_ALLOW_HTTP_PAIRING=true`, may. A code carries the
  /// address the phone will then trust with everything it sends, so a
  /// release build pairs over TLS or not at all.
  static const bool _insecureByBuild =
      kDebugMode || bool.fromEnvironment('KODE_ALLOW_HTTP_PAIRING');
  static bool? _insecureOverride;
  static bool get allowInsecurePairing =>
      _insecureOverride ?? _insecureByBuild;

  /// Tests run in debug mode, where a local server is allowed. A test of the
  /// release rule sets this to `false` for its duration.
  @visibleForTesting
  static set allowInsecurePairingOverride(bool? allowed) =>
      _insecureOverride = allowed;

  /// Whether [serverUrl] is an address a phone may connect to.
  static bool allowsServer(String serverUrl) {
    final Uri? parsed;
    try {
      parsed = Uri.tryParse(serverUrl);
    } catch (_) {
      return false;
    }
    if (parsed == null || parsed.host.isEmpty) return false;
    return parsed.scheme == 'https' ||
        (allowInsecurePairing && parsed.scheme == 'http');
  }

  /// Reads a pairing code. The server in it must be one a phone may connect
  /// to. [allowInsecure] only lifts that rule, so a caller can read a code
  /// it must refuse and say why.
  static PairingInvite? tryParseUri(String raw, {bool? allowInsecure}) {
    final insecure = allowInsecure ?? allowInsecurePairing;
    final s = raw.trim();
    final Uri uri;
    try {
      uri = Uri.parse(s);
    } catch (_) {
      return null;
    }
    if (uri.scheme != 'kode' && uri.scheme != 'kodepair') {
      return null;
    }
    if (!(uri.scheme == 'kode' && uri.host == 'pair') &&
        uri.host != 'cloud-pair' &&
        uri.path != 'cloud-pair' &&
        uri.path != '/cloud-pair') {
      return null;
    }
    final serverUrl = uri.queryParameters['server'];
    final pairingId = uri.queryParameters['pairing_id'];
    final secret = uri.queryParameters['secret'];
    if (serverUrl == null ||
        serverUrl.isEmpty ||
        pairingId == null ||
        pairingId.isEmpty ||
        secret == null ||
        secret.isEmpty) {
      return null;
    }
    final Uri? parsedServer;
    try {
      parsedServer = Uri.tryParse(serverUrl);
    } catch (_) {
      return null;
    }
    if (parsedServer == null || parsedServer.host.isEmpty) return null;
    final secure = parsedServer.scheme == 'https' ||
        (insecure && parsedServer.scheme == 'http');
    if (!secure) return null;
    return PairingInvite(
      serverUrl: serverUrl.replaceAll(RegExp(r'/+$'), ''),
      pairingId: pairingId,
      secret: secret,
    );
  }
}

/// What the sync server reports about itself before any token is sent.
class ServerHealth {
  final String? version;
  final String? serverKind;
  final bool sessions;

  /// Features the server offers. Empty for a server that predates the list.
  final Set<String> capabilities;

  const ServerHealth({
    this.version,
    this.serverKind,
    this.sessions = false,
    this.capabilities = const {},
  });

  /// Whether the server names [capability]. A server that reports no list
  /// names none: the caller probes it as it did before the list existed.
  ///
  /// Targeted compatibility: production `kode-relay` exposes the session queue
  /// edit/steer routes whenever `sessions: true`, even when `/healthz` only
  /// advertises `["peer.link.v1"]` without any `queue.*` capability.
  bool supports(String capability) {
    if (capabilities.contains(capability)) return true;
    if ((capability == ServerCapability.queueSteer ||
            capability == ServerCapability.queueEdit) &&
        serverKind == 'kode-relay' &&
        sessions &&
        !capabilities.any((c) => c.startsWith('queue.'))) {
      return true;
    }
    return false;
  }

  factory ServerHealth.fromJson(Map<String, dynamic> json) => ServerHealth(
    version: json['version'] as String?,
    serverKind: json['server_kind'] as String?,
    sessions: json['sessions'] == true,
    capabilities: {
      for (final capability in json['capabilities'] as List<dynamic>? ?? const [])
        if (capability is String) capability,
    },
  );
}

/// Optional sync server features, as `/api/v1/healthz` names them.
abstract final class ServerCapability {
  /// Phone tokens expire and `POST /api/v1/auth/token` rotates one.
  static const bindingsRotate = 'bindings.rotate';

  /// Queue entries can be edited and steered into the running turn.
  static const queueEdit = 'queue.edit';
  static const queueSteer = 'queue.steer';
}
