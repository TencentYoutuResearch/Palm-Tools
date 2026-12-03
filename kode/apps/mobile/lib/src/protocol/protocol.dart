/// 协议数据模型 —— 与 docs/PROTOCOL.md v1 对齐。
///
/// 凡事故意手写 from/to JSON,不引 build_runner / json_serializable —— 启动期
/// 编译时间一倍以上,而 schema 字段就这么多,值不当那个。
library;

import 'dart:convert';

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

/// envelope 外壳。所有 WS / /history 事件都套这个。
class Envelope {
  final String protocolVersion;
  final int schemaVersion;
  final int sessionId;
  final int ts; // unix ms
  final String type;
  final Map<String, dynamic> payload;

  Envelope({
    required this.protocolVersion,
    required this.schemaVersion,
    required this.sessionId,
    required this.ts,
    required this.type,
    required this.payload,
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
  );

  @override
  String toString() => 'Envelope($type sid=$sessionId ts=$ts)';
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

  String get extension => switch (mime) {
    'image/jpeg' => 'jpg',
    'image/gif' => 'gif',
    'image/webp' => 'webp',
    _ => 'png',
  };

  String get name => 'kode-$id.$extension';

  static SessionImageRef? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    if (id is! String || !_idPattern.hasMatch(id)) return null;
    return SessionImageRef(
      id: id,
      mime: raw['mime'] as String? ?? 'image/png',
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
class SessionDto {
  final int id;
  final String backendKey;
  final String title;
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
  final String? botId;
  final String? botName;
  final String? botTagline;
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

  /// Children this session's Agent runs in-process.
  final List<SubagentDto> subagents;

  bool get isBot => botId != null && botId!.trim().isNotEmpty;

  SessionDto({
    required this.id,
    required this.backendKey,
    required this.title,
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
    this.botId,
    this.botName,
    this.botTagline,
    this.botKind,
    this.avatarId,
    this.banner,
    this.avatarImage,
    this.backgroundImage,
    this.bannerImage,
    this.parentSessionId,
    this.childKind,
    this.attention,
    this.subagents = const [],
  });

  factory SessionDto.fromJson(Map<String, dynamic> j) => SessionDto(
    id: (j['id'] as num).toInt(),
    backendKey: j['backend_key'] as String? ?? '?',
    title: j['title'] as String? ?? '',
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
    botId: j['bot_id'] as String?,
    botName: j['bot_name'] as String?,
    botTagline: j['bot_tagline'] as String?,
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
    subagents: SubagentDto.listFrom(j['subagents']),
  );

  SessionDto copyWith({
    String? title,
    String? model,
    String? status,
    TokensDto? tokens,
    double? contextPct,
    double? costUsd,
  }) => SessionDto(
    id: id,
    backendKey: backendKey,
    title: title ?? this.title,
    model: model ?? this.model,
    status: status ?? this.status,
    cwd: cwd,
    sessionUuid: sessionUuid,
    tokens: tokens ?? this.tokens,
    contextPct: contextPct ?? this.contextPct,
    costUsd: costUsd ?? this.costUsd,
    runtimeBackendKey: runtimeBackendKey,
    permissionMode: permissionMode,
    permissionModes: permissionModes,
    botId: botId,
    botName: botName,
    botTagline: botTagline,
    botKind: botKind,
    avatarId: avatarId,
    banner: banner,
    avatarImage: avatarImage,
    backgroundImage: backgroundImage,
    bannerImage: bannerImage,
    parentSessionId: parentSessionId,
    childKind: childKind,
    attention: attention,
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

  static PairingInvite? tryParseUri(String raw) {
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
    final parsedServer = Uri.tryParse(serverUrl);
    if (parsedServer == null ||
        (parsedServer.scheme != 'http' && parsedServer.scheme != 'https') ||
        parsedServer.host.isEmpty) {
      return null;
    }
    return PairingInvite(
      serverUrl: serverUrl.replaceAll(RegExp(r'/+$'), ''),
      pairingId: pairingId,
      secret: secret,
    );
  }
}
