/// PA (Personal Assistant) and Cognitive Memory protocol DTOs.
///
/// Mirrors `kode-relay-protocol::pa` and `/api/v1/pa/*` routes on both
/// `kode-relay` (cloud) and `kode-bridge` (local).
library;

import 'protocol.dart' show SessionImageRef;

/// Default user-facing partner display name for PA.
const defaultPaName = 'Kira';

/// Fixed 8-slot taste profile keys matching `PaTasteSlot` on the wire.
enum PaTasteSlot {
  uiVisual('ui_visual'),
  layoutAlignment('layout_alignment'),
  codeStyle('code_style'),
  verificationRigor('verification_rigor'),
  communicationTone('communication_tone'),
  toolPreference('tool_preference'),
  safetyBoundary('safety_boundary'),
  architectureBias('architecture_bias');

  const PaTasteSlot(this.wireKey);
  final String wireKey;

  static PaTasteSlot? fromWire(String key) {
    for (final slot in values) {
      if (slot.wireKey == key) return slot;
    }
    return null;
  }
}

/// Proposal review actions matching `POST /api/v1/pa/proposals/:id/review`.
enum PaReviewAction {
  approveOnce('approve_once'),
  draftWorktree('draft_worktree'),
  trustCategoryL3('trust_category_l3'),
  ignoreDemote('ignore_demote'),
  discussWithPa('discuss_with_pa');

  const PaReviewAction(this.wireValue);
  final String wireValue;
}

bool isGenericPaSessionTitle(String? title) {
  final text = title?.trim() ?? '';
  if (text.isEmpty) return true;
  if (RegExp(r'^PA\s*[·:：\-–—]\s*', caseSensitive: false).hasMatch(text)) {
    return true;
  }
  if (RegExp(r'^(?:task|session|req)[-_][0-9a-f-]{8,}$', caseSensitive: false)
      .hasMatch(text)) {
    return true;
  }
  if (RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    caseSensitive: false,
  ).hasMatch(text)) {
    return true;
  }
  return false;
}

String _cleanTaskDisplayText(String? value) {
  if (value == null) return '';
  return value
      .replaceAll(
        RegExp(r'\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b',
            caseSensitive: false),
        '',
      )
      .replaceFirst(RegExp(r'^\s*请只读核对\s*[:：]?\s*'), '')
      .replaceAll(RegExp(r'\s+'), ' ')
      .trim();
}

String resolveReadableTaskTitle(Iterable<String?> candidates) {
  final cleaned = candidates
      .map(_cleanTaskDisplayText)
      .where((item) => item.isNotEmpty)
      .toList(growable: false);
  for (final item in cleaned) {
    if (!isGenericPaSessionTitle(item)) return item;
  }
  return cleaned.isNotEmpty ? cleaned.first : '';
}

String extractPathBasename(String? rawPath) {
  final text = (rawPath ?? '').trim().replaceAll(RegExp(r'[\\/]+$'), '');
  if (text.isEmpty) return '';
  final parts = text.split(RegExp(r'[\\/]')).where((p) => p.isNotEmpty).toList();
  return parts.isEmpty ? text : parts.last;
}

String? _extractRequestedCwdFromMap(Map<String, dynamic> j) {
  final direct = _nonEmptyString(j['requested_cwd']);
  if (direct != null) return direct;
  final payload = j['payload'];
  if (payload is Map) {
    final fromPayload = _nonEmptyString(payload['requested_cwd']);
    if (fromPayload != null) return fromPayload;
    final access = payload['workspace_access'];
    if (access is Map) {
      final req = access['requested'];
      if (req is List && req.isNotEmpty) {
        final first = _nonEmptyString(req.first);
        if (first != null) return first;
      } else {
        final single = _nonEmptyString(req);
        if (single != null) return single;
      }
      final cwd = _nonEmptyString(access['requested_cwd']) ??
          _nonEmptyString(access['cwd']) ??
          _nonEmptyString(access['path']);
      if (cwd != null) return cwd;
    }
  }
  return null;
}

class PaRunningTool {
  final String name;
  final int? elapsedSecs;
  final int? startedAtMs;

  const PaRunningTool({
    this.name = '',
    this.elapsedSecs,
    this.startedAtMs,
  });

  static PaRunningTool? fromJson(Object? raw) {
    if (raw == null) return null;
    if (raw is String) {
      final trimmed = raw.trim();
      return trimmed.isEmpty ? null : PaRunningTool(name: trimmed);
    }
    if (raw is Map) {
      final name = _nonEmptyString(raw['name']) ??
          _nonEmptyString(raw['tool_name']) ??
          _nonEmptyString(raw['tool']) ??
          '';
      final elapsed = (raw['elapsed_secs'] as num?)?.toInt();
      final started = (raw['started_at_ms'] as num?)?.toInt();
      if (name.isEmpty && elapsed == null && started == null) return null;
      return PaRunningTool(
        name: name,
        elapsedSecs: elapsed,
        startedAtMs: started,
      );
    }
    return null;
  }

  Map<String, dynamic> toJson() => {
    if (name.isNotEmpty) 'name': name,
    if (elapsedSecs != null) 'elapsed_secs': elapsedSecs,
    if (startedAtMs != null) 'started_at_ms': startedAtMs,
  };
}

String? _extractInteractionTarget(Object? raw) {
  if (raw == null || raw == false) return null;
  if (raw is String) {
    final trimmed = raw.trim();
    return trimmed.isEmpty ? null : trimmed;
  }
  if (raw is Map) {
    return _nonEmptyString(raw['tool']) ??
        _nonEmptyString(raw['name']) ??
        _nonEmptyString(raw['title']) ??
        _nonEmptyString(raw['who']);
  }
  return null;
}

/// Formats a concise live sub-status label such as `命令已运行 5m`,
/// `等待确认 · sysmaid`, or `已完成`.
String? formatLiveTaskSubstatus({
  required bool zh,
  String? status,
  PaRunningTool? runningTool,
  Object? asked,
  Object? waitingForSomeone,
  String? requestedCwd,
  int? startedAtMs,
  int? nowMs,
}) {
  final s = (status ?? '').trim().toLowerCase();
  final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
  if (s == 'done' || s == 'completed') {
    return zh ? '已完成' : 'Done';
  }
  final cwd = requestedCwd?.trim() ?? '';
  if (cwd.isNotEmpty && (s.isEmpty || s == 'needs_user' || s == 'pending')) {
    final dir = extractPathBasename(cwd);
    if (dir.isNotEmpty) {
      return zh ? '等待确认 · $dir' : 'Awaiting approval · $dir';
    }
    return zh ? '等待确认 · 目录授权' : 'Awaiting folder access';
  }
  final hasAsked = asked != null && asked != false && asked != '';
  final hasWaiting =
      waitingForSomeone != null && waitingForSomeone != false && waitingForSomeone != '';
  if (hasAsked || hasWaiting || s == 'needs_user' || s == 'decision') {
    final target = (cwd.isNotEmpty ? extractPathBasename(cwd) : null) ??
        _extractInteractionTarget(asked) ??
        _extractInteractionTarget(waitingForSomeone) ??
        (runningTool != null && runningTool.name.isNotEmpty
            ? runningTool.name
            : null);
    if (target != null && target.isNotEmpty) {
      return zh ? '等待确认 · $target' : 'Waiting · $target';
    }
    return zh ? '等待确认' : 'Waiting for confirmation';
  }
  if (runningTool != null) {
    int? secs = runningTool.elapsedSecs;
    if (secs == null || secs < 0) {
      final start = runningTool.startedAtMs ?? startedAtMs;
      if (start != null && start > 0) {
        secs = ((now - start) / 1000).floor();
        if (secs < 0) secs = 0;
      }
    }
    if (secs != null && secs >= 60) {
      final mins = secs ~/ 60;
      return zh ? '命令已运行 ${mins}m' : 'Running ${mins}m';
    }
    if (secs != null && secs > 0) {
      if (runningTool.name.isNotEmpty) {
        return zh
            ? '运行中 · ${runningTool.name} (${secs}s)'
            : 'Running · ${runningTool.name} (${secs}s)';
      }
      return zh ? '命令已运行 ${secs}s' : 'Running ${secs}s';
    }
    if (runningTool.name.isNotEmpty) {
      return zh ? '运行中 · ${runningTool.name}' : 'Running · ${runningTool.name}';
    }
  }
  if (const {
    'running',
    'in_progress',
    'working',
    'contacting',
    'busy',
    'starting',
  }.contains(s)) {
    if (startedAtMs != null && startedAtMs > 0 && now - startedAtMs >= 60000) {
      final mins = (now - startedAtMs) ~/ 60000;
      return zh ? '命令已运行 ${mins}m' : 'Running ${mins}m';
    }
    return zh ? '进行中' : 'In progress';
  }
  return null;
}

class PaPartnerTask {
  final String label;
  final bool idle;
  final String? taskId;
  final String? botId;
  final String? botName;
  final String? deviceId;
  final String? sessionUuid;
  final String? sessionId;
  final String? sessionTitle;
  final String? messagingSessionId;
  final String? status;
  final String? kind;
  final int? updatedAtMs;
  final int? startedAtMs;
  final PaRunningTool? runningTool;
  final Object? asked;
  final Object? waitingForSomeone;
  final String? requestedCwd;

  const PaPartnerTask({
    required this.label,
    required this.idle,
    this.taskId,
    this.botId,
    this.botName,
    this.deviceId,
    this.sessionUuid,
    this.sessionId,
    this.sessionTitle,
    this.messagingSessionId,
    this.status,
    this.kind,
    this.updatedAtMs,
    this.startedAtMs,
    this.runningTool,
    this.asked,
    this.waitingForSomeone,
    this.requestedCwd,
  });

  int? get sessionNumericId =>
      _parseSessionId(sessionId) ?? _parseSessionId(messagingSessionId);

  String get displayTitle => resolveReadableTaskTitle([
    sessionTitle,
    label,
  ]);

  String? liveSubstatus({required bool zh, int? nowMs}) =>
      formatLiveTaskSubstatus(
        zh: zh,
        status: status,
        runningTool: runningTool,
        asked: asked,
        waitingForSomeone: waitingForSomeone,
        requestedCwd: requestedCwd,
        startedAtMs: startedAtMs,
        nowMs: nowMs,
      );

  bool get isActive {
    if (!idle) return true;
    final s = status?.trim().toLowerCase();
    return s == 'contacting' ||
        s == 'in_progress' ||
        s == 'running' ||
        s == 'working' ||
        s == 'busy' ||
        s == 'queued_offline';
  }

  factory PaPartnerTask.fromJson(Map<String, dynamic> j) => PaPartnerTask(
    label: j['label'] as String? ?? '',
    idle: j['idle'] as bool? ?? false,
    taskId: _nonEmptyString(j['task_id']),
    botId: _nonEmptyString(j['bot_id']),
    botName: _nonEmptyString(j['bot_name']),
    deviceId: _nonEmptyString(j['device_id']),
    sessionUuid: _nonEmptyString(j['session_uuid']),
    sessionId: _stringifyId(j['session_id']),
    sessionTitle: _nonEmptyString(j['session_title']) ?? _nonEmptyString(j['title']),
    messagingSessionId: _stringifyId(j['messaging_session_id']),
    status: _nonEmptyString(j['status']),
    kind: _nonEmptyString(j['kind']),
    updatedAtMs: (j['updated_at_ms'] as num?)?.toInt(),
    startedAtMs: (j['started_at_ms'] as num?)?.toInt(),
    runningTool: PaRunningTool.fromJson(j['running_tool']),
    asked: j['asked'],
    waitingForSomeone: j['waiting_for_someone'],
    requestedCwd: _extractRequestedCwdFromMap(j),
  );

  Map<String, dynamic> toJson() => {
    'label': label,
    'idle': idle,
    if (taskId != null) 'task_id': taskId,
    if (botId != null) 'bot_id': botId,
    if (botName != null) 'bot_name': botName,
    if (deviceId != null) 'device_id': deviceId,
    if (sessionUuid != null) 'session_uuid': sessionUuid,
    if (sessionId != null) 'session_id': sessionId,
    if (sessionTitle != null) 'session_title': sessionTitle,
    if (messagingSessionId != null) 'messaging_session_id': messagingSessionId,
    if (status != null) 'status': status,
    if (kind != null) 'kind': kind,
    if (updatedAtMs != null) 'updated_at_ms': updatedAtMs,
    if (startedAtMs != null) 'started_at_ms': startedAtMs,
    if (runningTool != null) 'running_tool': runningTool!.toJson(),
    if (asked != null) 'asked': asked,
    if (waitingForSomeone != null) 'waiting_for_someone': waitingForSomeone,
    if (requestedCwd != null) 'requested_cwd': requestedCwd,
  };
}

class PaActiveContact {
  final String dispatchId;
  final String botId;
  final String botName;
  final String deviceId;
  final String mode; // 'ask' | 'task'
  final String summary;
  final String status;
  final String? sessionTitle;
  final String? targetSessionUuid;
  final String? targetSessionId;
  final String? messagingSessionId;
  final int updatedAtMs;
  final int? startedAtMs;
  final PaRunningTool? runningTool;
  final Object? asked;
  final Object? waitingForSomeone;
  final String? requestedCwd;

  const PaActiveContact({
    required this.dispatchId,
    required this.botId,
    required this.botName,
    required this.deviceId,
    this.mode = 'task',
    this.summary = '',
    this.status = 'contacting',
    this.sessionTitle,
    this.targetSessionUuid,
    this.targetSessionId,
    this.messagingSessionId,
    this.updatedAtMs = 0,
    this.startedAtMs,
    this.runningTool,
    this.asked,
    this.waitingForSomeone,
    this.requestedCwd,
  });

  int? get targetSessionNumericId =>
      _parseSessionId(targetSessionId) ?? _parseSessionId(messagingSessionId);

  String get displayTitle => resolveReadableTaskTitle([
    sessionTitle,
    summary,
  ]);

  String? liveSubstatus({required bool zh, int? nowMs}) =>
      formatLiveTaskSubstatus(
        zh: zh,
        status: status,
        runningTool: runningTool,
        asked: asked,
        waitingForSomeone: waitingForSomeone,
        requestedCwd: requestedCwd,
        startedAtMs: startedAtMs,
        nowMs: nowMs,
      );

  bool get isActive {
    final s = status.trim().toLowerCase();
    return s == 'contacting' || s == 'queued_offline' || s == 'in_progress';
  }

  factory PaActiveContact.fromJson(Map<String, dynamic> j) => PaActiveContact(
    dispatchId: _nonEmptyString(j['dispatch_id']) ?? '',
    botId: _nonEmptyString(j['bot_id']) ?? '',
    botName:
        _nonEmptyString(j['bot_name']) ?? _nonEmptyString(j['bot_id']) ?? '',
    deviceId: _nonEmptyString(j['device_id']) ?? '',
    mode: _nonEmptyString(j['mode']) ?? 'task',
    summary: _nonEmptyString(j['summary']) ?? '',
    status: _nonEmptyString(j['status']) ?? 'contacting',
    sessionTitle: _nonEmptyString(j['session_title']) ?? _nonEmptyString(j['title']),
    targetSessionUuid: _nonEmptyString(j['target_session_uuid']) ?? _nonEmptyString(j['session_uuid']),
    targetSessionId: _stringifyId(j['target_session_id']) ?? _stringifyId(j['session_id']),
    messagingSessionId: _stringifyId(j['messaging_session_id']),
    updatedAtMs: (j['updated_at_ms'] as num?)?.toInt() ?? 0,
    startedAtMs: (j['started_at_ms'] as num?)?.toInt(),
    runningTool: PaRunningTool.fromJson(j['running_tool']),
    asked: j['asked'],
    waitingForSomeone: j['waiting_for_someone'],
    requestedCwd: _extractRequestedCwdFromMap(j),
  );
}

class PaPartnerSummary {
  final String botId;
  final String name;
  final String? tagline;
  final String? backendKey;
  final String? model;
  final String? reasoningEffort;
  final String status;
  final String? mainSessionId;
  final String? messagingNodeId;
  final int busyTasks;
  final int? effectiveTokens24h;
  final double? quotaPressure;
  final bool degraded;

  const PaPartnerSummary({
    required this.botId,
    required this.name,
    this.tagline,
    this.backendKey,
    this.model,
    this.reasoningEffort,
    this.status = 'available',
    this.mainSessionId,
    this.messagingNodeId,
    this.busyTasks = 0,
    this.effectiveTokens24h,
    this.quotaPressure,
    this.degraded = false,
  });

  bool get isBusy => busyTasks > 0 || status.trim().toLowerCase() == 'busy';
  bool get hasAlert => degraded || (quotaPressure != null && quotaPressure! >= 0.8);

  String get initial {
    final trimmed = name.trim();
    if (trimmed.isEmpty) return '?';
    final runes = trimmed.runes.toList(growable: false);
    if (runes.length == 2 && (runes[0] == 0x5C0F || runes[0] == 0x5927)) {
      return String.fromCharCode(runes[1]).toUpperCase();
    }
    return String.fromCharCode(runes.first).toUpperCase();
  }

  String? get subtitle {
    final tag = tagline?.trim();
    if (tag != null && tag.isNotEmpty) return tag;
    final m = model?.trim();
    if (m != null && m.isNotEmpty) return m;
    final bk = backendKey?.trim();
    if (bk != null && bk.isNotEmpty) return bk;
    return null;
  }

  factory PaPartnerSummary.fromJson(Map<String, dynamic> j) {
    final rawMainSession = j['main_session_id'];
    final mainSession = rawMainSession is String
        ? _nonEmptyString(rawMainSession)
        : (rawMainSession is num ? '${rawMainSession.toInt()}' : null);
    return PaPartnerSummary(
      botId: j['bot_id'] as String? ?? '',
      name: j['name'] as String? ?? '',
      tagline: _nonEmptyString(j['tagline']),
      backendKey: _nonEmptyString(j['backend_key']),
      model: _nonEmptyString(j['model']),
      reasoningEffort: _nonEmptyString(j['reasoning_effort']),
      status: _nonEmptyString(j['status']) ?? 'available',
      mainSessionId: mainSession,
      messagingNodeId: _nonEmptyString(j['messaging_node_id']),
      busyTasks: (j['busy_tasks'] as num?)?.toInt() ?? 0,
      effectiveTokens24h: (j['effective_tokens_24h'] as num?)?.toInt(),
      quotaPressure: (j['quota_pressure'] as num?)?.toDouble(),
      degraded: j['degraded'] == true,
    );
  }
}

/// One row of the shared 24h PA collaboration timeline. Optional on older
/// desktops: an absent `recent_collabs` field simply yields an empty list.
class PaCollabEntry {
  final String id;
  final String? dispatchId;
  final String? deviceId;
  String get groupKey => taskId ?? dispatchId ?? id;
  final String kind;
  final String state;
  final String botId;
  final String botName;
  final String summary;
  final String reason;
  final String? targetSessionUuid;
  final String? targetSessionId;
  final String? taskId;
  final int updatedAtMs;
  final bool canOverride;

  const PaCollabEntry({
    required this.id,
    this.dispatchId,
    this.deviceId,
    required this.kind,
    required this.state,
    required this.botId,
    required this.botName,
    required this.summary,
    required this.reason,
    this.targetSessionUuid,
    this.targetSessionId,
    this.taskId,
    required this.updatedAtMs,
    this.canOverride = false,
  });

  factory PaCollabEntry.fromJson(Map<String, dynamic> j) => PaCollabEntry(
    id: _nonEmptyString(j['id']) ?? _nonEmptyString(j['dispatch_id']) ?? _nonEmptyString(j['task_id']) ?? '',
    dispatchId: _nonEmptyString(j['dispatch_id']),
    deviceId: _nonEmptyString(j['device_id']),
    kind: _nonEmptyString(j['collab_kind']) ??
        _nonEmptyString(j['action']) ??
        'receipt',
    state: _nonEmptyString(j['state']) ?? _nonEmptyString(j['status']) ?? 'in_progress',
    botId: _nonEmptyString(j['bot_id']) ?? '',
    botName: _nonEmptyString(j['bot_name']) ?? _nonEmptyString(j['bot_id']) ?? '',
    summary: _nonEmptyString(j['summary']) ?? '',
    reason: _nonEmptyString(j['reason']) ?? _nonEmptyString(j['evidence']) ?? '',
    targetSessionUuid: _nonEmptyString(j['target_session_uuid']) ?? _nonEmptyString(j['session_uuid']),
    targetSessionId: _nonEmptyString(j['target_session_id']) ?? _nonEmptyString(j['session_id']),
    taskId: _nonEmptyString(j['task_id']),
    updatedAtMs: (j['updated_at_ms'] as num?)?.toInt() ??
        (j['timestamp_ms'] as num?)?.toInt() ??
        0,
    canOverride: j['can_override'] == true,
  );

  bool get inProgress => state == 'in_progress';
  bool get returned => state == 'returned';
}

class PaDeviceSummary {
  final String? osArch;
  final String? deviceName;
  final String deviceId;
  final bool online;
  final List<String> workspaces;
  final List<PaPartnerSummary> partners;
  final List<PaActiveContact> activeContacts;
  final List<PaPartnerTask> partnerTasks;
  final List<PaCollabEntry> recentCollabs;
  final Object? quotas;

  const PaDeviceSummary({
    this.osArch,
    this.deviceName,
    required this.deviceId,
    required this.online,
    this.workspaces = const [],
    this.partners = const [],
    this.activeContacts = const [],
    this.partnerTasks = const [],
    this.recentCollabs = const [],
    this.quotas,
  });

  factory PaDeviceSummary.fromJson(Map<String, dynamic> j) => PaDeviceSummary(
    osArch: _nonEmptyString(j['os_arch']),
    deviceName: _deviceName(j),
    deviceId: j['device_id'] as String? ?? '',
    online: j['online'] as bool? ?? false,
    workspaces: ((j['workspaces'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
    partners: ((j['partners'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaPartnerSummary.fromJson(Map<String, dynamic>.from(e)))
        .where((p) => p.name.trim().isNotEmpty || p.botId.trim().isNotEmpty)
        .toList(growable: false),
    activeContacts: ((j['active_contacts'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaActiveContact.fromJson(Map<String, dynamic>.from(e)))
        .where(
          (c) =>
              c.dispatchId.isNotEmpty ||
              c.botName.isNotEmpty ||
              c.summary.isNotEmpty,
        )
        .toList(growable: false),
    partnerTasks: ((j['partner_tasks'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaPartnerTask.fromJson(Map<String, dynamic>.from(e)))
        .toList(growable: false),
    recentCollabs: ((j['recent_collabs'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaCollabEntry.fromJson({'device_id': j['device_id'], ...Map<String, dynamic>.from(e)}))
        .where((c) => c.id.isNotEmpty)
        .toList(growable: false),
    quotas: j['quotas'],
  );

  static final _opaqueName = RegExp(
    r'^(?:urn:uuid:)?\{?(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\}?$'
    r'|^(local|node|device)-[a-f0-9-]{16,}$',
    caseSensitive: false,
  );

  static String? _deviceName(Map<String, dynamic> json) {
    for (final key in ['device_name', 'name', 'label', 'hostname']) {
      final name = _nonEmptyString(json[key]);
      if (name != null && !_opaqueName.hasMatch(name)) return name;
    }
    return null;
  }

  String get displayName {
    if (deviceName != null) return deviceName!;
    final id = deviceId.trim();
    if (id.isEmpty) return 'Device';
    return id.length > 12 ? '${id.substring(0, 8)}…' : id;
  }
}

String? _nonEmptyString(Object? raw) {
  if (raw is! String) return null;
  final trimmed = raw.trim();
  return trimmed.isEmpty ? null : trimmed;
}

String? _stringifyId(Object? raw) {
  if (raw == null) return null;
  if (raw is String) return _nonEmptyString(raw);
  if (raw is num) return '${raw.toInt()}';
  return _nonEmptyString('$raw');
}

int? _parseSessionId(Object? raw) {
  if (raw is num) return raw.toInt();
  if (raw is String) return int.tryParse(raw.trim());
  return null;
}

String? _inlineAvatar(Object? value) =>
    value is String && value.startsWith('data:image/') ? value : null;

// Never forward endpoint credentials to an artwork-supplied host. Extract
// only the image ID and use the authenticated Bridge/Relay image transport.
SessionImageRef? _paImageRef(Object? raw) {
  final url = raw is Map ? raw['url'] : raw;
  if (url is String) {
    final path = Uri.tryParse(url)?.path;
    final match = RegExp(r'^/api/v1/images/([0-9a-f]{32})$').firstMatch(path ?? '');
    if (match != null) return SessionImageRef.tryParse({'id': match[1]});
  }
  return SessionImageRef.tryParse(raw);
}

class PaStateInfo {
  final String? primaryDeviceId;
  final int paEpoch;
  final int leaseExpiresAtMs;
  final String? activeSessionCursor;
  final String? backendKey;
  final String? model;
  final String? reasoningEffort;
  final String name;
  final String? avatar;
  final SessionImageRef? avatarImage;
  final SessionImageRef? backgroundImage;
  final bool backgroundEnabled;
  final int sopRulesCount;

  const PaStateInfo({
    this.primaryDeviceId,
    this.paEpoch = 0,
    this.leaseExpiresAtMs = 0,
    this.activeSessionCursor,
    this.backendKey,
    this.model,
    this.reasoningEffort,
    this.name = defaultPaName,
    this.avatar,
    this.avatarImage,
    this.backgroundImage,
    this.backgroundEnabled = true,
    this.sopRulesCount = 0,
  });

  factory PaStateInfo.fromJson(Map<String, dynamic> j) => PaStateInfo(
    primaryDeviceId: j['primary_device_id'] as String?,
    paEpoch: (j['pa_epoch'] as num?)?.toInt() ?? 0,
    leaseExpiresAtMs: (j['lease_expires_at_ms'] as num?)?.toInt() ?? 0,
    activeSessionCursor: j['active_session_cursor'] as String?,
    backendKey: _nonEmptyString(j['backend_key']),
    model: _nonEmptyString(j['model']),
    reasoningEffort: _nonEmptyString(j['reasoning_effort']),
    name: _nonEmptyString(j['name']) ?? defaultPaName,
    avatar: _nonEmptyString(j['avatar']) ?? _inlineAvatar(j['avatar_image']),
    avatarImage: _paImageRef(j['avatar_image']) ?? _paImageRef(j['avatar']),
    backgroundImage: _paImageRef(j['background_image'] ?? j['background']),
    backgroundEnabled: j['background_display'] != 'off',
    sopRulesCount: (j['sop_rules_count'] as num?)?.toInt() ?? 0,
  );

  PaStateInfo copyWith({
    String? primaryDeviceId,
    int? paEpoch,
    int? leaseExpiresAtMs,
    String? activeSessionCursor,
    bool clearActiveSessionCursor = false,
    String? backendKey,
    String? model,
    String? reasoningEffort,
    String? name,
    String? avatar,
    bool clearAvatar = false,
    SessionImageRef? avatarImage,
    bool clearAvatarImage = false,
    SessionImageRef? backgroundImage,
    bool clearBackgroundImage = false,
    bool? backgroundEnabled,
    int? sopRulesCount,
  }) => PaStateInfo(
    primaryDeviceId: primaryDeviceId ?? this.primaryDeviceId,
    paEpoch: paEpoch ?? this.paEpoch,
    leaseExpiresAtMs: leaseExpiresAtMs ?? this.leaseExpiresAtMs,
    activeSessionCursor: clearActiveSessionCursor
        ? null
        : (activeSessionCursor ?? this.activeSessionCursor),
    backendKey: backendKey ?? this.backendKey,
    model: model ?? this.model,
    reasoningEffort: reasoningEffort ?? this.reasoningEffort,
    name: (name != null && name.trim().isNotEmpty) ? name.trim() : this.name,
    avatar: clearAvatar ? null : (avatar ?? this.avatar),
    backgroundImage: clearBackgroundImage ? null : backgroundImage ?? this.backgroundImage,
    backgroundEnabled: backgroundEnabled ?? this.backgroundEnabled,
    avatarImage: clearAvatarImage ? null : (avatarImage ?? this.avatarImage),
    sopRulesCount: sopRulesCount ?? this.sopRulesCount,
  );

  /// Parsed persistent PA session ID from `active_session_cursor`.
  int? get activeSessionId {
    final raw = activeSessionCursor?.trim();
    if (raw == null || raw.isEmpty) return null;
    return int.tryParse(raw);
  }
}

/// Response from `PUT /api/v1/pa/runtime`.
class PaRuntimeUpdateResponse {
  final String? backendKey;
  final String? model;
  final String? reasoningEffort;
  final int? sessionId;
  final String? rawSessionId;
  final bool rotated;

  const PaRuntimeUpdateResponse({
    this.backendKey,
    this.model,
    this.reasoningEffort,
    this.sessionId,
    this.rawSessionId,
    this.rotated = false,
  });

  factory PaRuntimeUpdateResponse.fromJson(Map<String, dynamic> j) {
    final rawSession = j['session_id'];
    return PaRuntimeUpdateResponse(
      backendKey: _nonEmptyString(j['backend_key']),
      model: _nonEmptyString(j['model']),
      reasoningEffort: _nonEmptyString(j['reasoning_effort']),
      sessionId: _parseSessionId(rawSession),
      rawSessionId: rawSession == null ? null : '$rawSession',
      rotated: j['rotated'] as bool? ?? false,
    );
  }
}

/// Response from `POST /api/v1/pa/threads/rotate`.
class PaThreadRotateResponse {
  final bool rotated;
  final String? previousSessionId;
  final String? archivedEpisodeId;
  final String? activeSessionCursor;

  const PaThreadRotateResponse({
    this.rotated = true,
    this.previousSessionId,
    this.archivedEpisodeId,
    this.activeSessionCursor,
  });

  factory PaThreadRotateResponse.fromJson(Map<String, dynamic> j) {
    String? stringify(Object? raw) {
      if (raw == null) return null;
      if (raw is String) return _nonEmptyString(raw);
      if (raw is num) return '${raw.toInt()}';
      return _nonEmptyString('$raw');
    }

    return PaThreadRotateResponse(
      rotated: j['rotated'] as bool? ?? true,
      previousSessionId: stringify(j['previous_session_id']),
      archivedEpisodeId: stringify(j['archived_episode_id']),
      activeSessionCursor: stringify(j['active_session_cursor']),
    );
  }
}

class PaSnapshot {
  final List<PaDeviceSummary> devices;
  final List<String> pendingProposals;

  const PaSnapshot({
    this.devices = const [],
    this.pendingProposals = const [],
  });

  factory PaSnapshot.fromJson(Map<String, dynamic> j) => PaSnapshot(
    devices: ((j['devices'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaDeviceSummary.fromJson(Map<String, dynamic>.from(e)))
        .toList(growable: false),
    pendingProposals: ((j['pending_proposals'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
  );
}

class PaCompactStatus {
  final String phase, summary;
  final int atMs;
  const PaCompactStatus(this.phase, this.summary, this.atMs);
  factory PaCompactStatus.fromJson(Map j) =>
      PaCompactStatus(j['phase'] ?? '', j['summary'] ?? '', j['at_ms'] ?? 0);

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is PaCompactStatus &&
          other.phase == phase &&
          other.summary == summary &&
          other.atMs == atMs;

  @override
  int get hashCode => Object.hash(phase, summary, atMs);
}

class PaStateResponse {
  final PaCompactStatus? compactStatus;
  final PaStateInfo paState;
  final PaSnapshot snapshot;
  final List<PaDeviceSummary> devices;
  final List<PaCollabEntry> recentCollabs;
  final int pendingInboxCount;
  final int pendingProposalsCount;

  const PaStateResponse({
    this.compactStatus,
    required this.paState,
    required this.snapshot,
    this.devices = const [],
    this.recentCollabs = const [],
    this.pendingInboxCount = 0,
    this.pendingProposalsCount = 0,
  });

  factory PaStateResponse.fromJson(Map<String, dynamic> j) {
    final paStateMap = j['pa_state'] is Map
        ? Map<String, dynamic>.from(j['pa_state'] as Map)
        : <String, dynamic>{};
    for (final k in const ['name', 'avatar', 'avatar_image', 'background_image', 'background_display', 'sop_rules_count']) {
      if (paStateMap[k] == null && j[k] != null) {
        paStateMap[k] = j[k];
      }
    }
    final snapshotMap = j['snapshot'] is Map
        ? Map<String, dynamic>.from(j['snapshot'] as Map)
        : const <String, dynamic>{};
    final devices = ((j['devices'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => PaDeviceSummary.fromJson(Map<String, dynamic>.from(e)))
        .toList(growable: false);
    final snapshot = PaSnapshot.fromJson(snapshotMap);
    final parsedDevices = devices.isNotEmpty ? devices : snapshot.devices;
    final collabs = <PaCollabEntry>[
      ...((j['recent_collabs'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PaCollabEntry.fromJson(Map<String, dynamic>.from(e))),
      ...parsedDevices.expand((d) => d.recentCollabs),
    ];
    final seen = <String>{};
    collabs.sort((a, b) {
      final time = b.updatedAtMs.compareTo(a.updatedAtMs);
      if (time != 0) return time;
      if ((a.deviceId == null) == (b.deviceId == null)) return 0;
      return a.deviceId == null ? 1 : -1;
    });
    final recentCollabs = collabs.where((c) => c.id.isNotEmpty && seen.add(c.groupKey));
    return PaStateResponse(
      compactStatus: j['compact_status'] is Map
          ? PaCompactStatus.fromJson(j['compact_status'])
          : null,
      paState: PaStateInfo.fromJson(paStateMap),
      snapshot: snapshot,
      devices: parsedDevices,
      recentCollabs: recentCollabs.take(50).toList(growable: false),
      pendingInboxCount: (j['pending_inbox_count'] as num?)?.toInt() ?? 0,
      pendingProposalsCount:
          (j['pending_proposals_count'] as num?)?.toInt() ??
          snapshot.pendingProposals.length,
    );
  }

  int get onlineDeviceCount => devices.where((d) => d.online).length;
  int? get activeSessionId => paState.activeSessionId;

  PaStateResponse copyWith({
    PaStateInfo? paState,
    PaSnapshot? snapshot,
    List<PaDeviceSummary>? devices,
    List<PaCollabEntry>? recentCollabs,
    int? pendingInboxCount,
    int? pendingProposalsCount,
  }) => PaStateResponse(
    paState: paState ?? this.paState,
    snapshot: snapshot ?? this.snapshot,
    devices: devices ?? this.devices,
    recentCollabs: recentCollabs ?? this.recentCollabs,
    pendingInboxCount: pendingInboxCount ?? this.pendingInboxCount,
    pendingProposalsCount: pendingProposalsCount ?? this.pendingProposalsCount,
  );
}

class PaMessageReceipt {
  final bool steerFallback;
  final String messageId;
  final String status;
  final String? primaryDeviceId;
  final int paEpoch;
  final int? sessionId;
  final String? sessionTitle;

  const PaMessageReceipt({
    this.steerFallback = false,
    required this.messageId,
    required this.status,
    this.primaryDeviceId,
    this.paEpoch = 0,
    this.sessionId,
    this.sessionTitle,
  });

  bool get isDispatched => status == 'dispatched';
  bool get isQueuedOffline => status == 'queued_offline';

  factory PaMessageReceipt.fromJson(Map<String, dynamic> j) {
    int? parseSessionId(Object? raw) {
      if (raw is num) return raw.toInt();
      if (raw is String) return int.tryParse(raw.trim());
      return null;
    }

    int? sessionId = parseSessionId(j['session_id']);
    String? sessionTitle;
    final rawSession = j['session'];
    if (rawSession is Map) {
      final sessionMap = Map<String, dynamic>.from(rawSession);
      sessionId ??= parseSessionId(
        sessionMap['id'] ?? sessionMap['session_id'],
      );
      sessionTitle = sessionMap['title'] as String?;
    }
    return PaMessageReceipt(
      steerFallback: rawSession is Map && rawSession['steer_fallback'] == true,
      messageId: j['message_id'] as String? ?? '',
      status: j['status'] as String? ?? 'queued_offline',
      primaryDeviceId: j['primary_device_id'] as String?,
      paEpoch: (j['pa_epoch'] as num?)?.toInt() ?? 0,
      sessionId: sessionId,
      sessionTitle: sessionTitle,
    );
  }
}

class PaProposal {
  final String id;
  final String category;
  final String status;
  final int version;
  final String? targetDeviceId;
  final String evidence;
  final Map<String, dynamic> payload;

  const PaProposal({
    required this.id,
    required this.category,
    required this.status,
    required this.version,
    this.targetDeviceId,
    this.evidence = '',
    this.payload = const {},
  });

  bool get isPending => status == 'pending';

  String get title {
    final candidate =
        payload['title'] ??
        payload['summary'] ??
        payload['action'] ??
        payload['label'];
    if (candidate is String && candidate.trim().isNotEmpty) {
      return candidate.trim();
    }
    return category.isNotEmpty ? category : id;
  }

  String get detail {
    final candidate =
        payload['description'] ?? payload['detail'] ?? payload['reason'];
    if (candidate is String && candidate.trim().isNotEmpty) {
      return candidate.trim();
    }
    return evidence.trim();
  }

  String? get partnerName {
    final candidate =
        payload['bot_name'] ?? payload['partner'] ?? payload['source'];
    if (candidate is String && candidate.trim().isNotEmpty) {
      return candidate.trim();
    }
    return null;
  }

  String? get riskLevel {
    final candidate = payload['risk'] ?? payload['risk_level'];
    if (candidate is String && candidate.trim().isNotEmpty) {
      return candidate.trim().toLowerCase();
    }
    return null;
  }

  /// Concise single-block summary of config/patch/rule/route changes carried
  /// inside evolution & patrol proposals.
  String? get configPatchSummary {
    final direct =
        _nonEmptyString(payload['patch_summary']) ??
        _nonEmptyString(payload['diff_summary']) ??
        _nonEmptyString(payload['diff']) ??
        _nonEmptyString(payload['rule']);
    if (direct != null) return direct;

    final configLike =
        payload['config'] ??
        payload['config_patch'] ??
        payload['patch'] ??
        payload['changes'] ??
        payload['route'] ??
        payload['dod_rule'] ??
        payload['memory_patch'];
    if (configLike is String) return _nonEmptyString(configLike);
    if (configLike is Map && configLike.isNotEmpty) {
      final pairs = <String>[];
      for (final entry in configLike.entries) {
        final v = entry.value;
        if (v == null) continue;
        final text = v is List
            ? v.take(3).join(', ')
            : (v is Map ? '{${v.keys.take(3).join(', ')}}' : '$v');
        if (text.trim().isNotEmpty) {
          pairs.add('${entry.key}: ${text.trim()}');
        }
        if (pairs.length >= 4) break;
      }
      if (pairs.isNotEmpty) return pairs.join(' · ');
    }
    if (configLike is List && configLike.isNotEmpty) {
      final items = configLike
          .map((e) => '$e'.trim())
          .where((s) => s.isNotEmpty)
          .take(3)
          .toList(growable: false);
      if (items.isNotEmpty) return items.join(' · ');
    }
    final targetBot = _nonEmptyString(payload['target_bot_id']);
    final scope = _nonEmptyString(payload['scope_key']);
    final revisionId = _nonEmptyString(payload['revision_id']);
    final fallback = [
      if (targetBot != null) 'bot: $targetBot',
      if (scope != null) 'scope: $scope',
      if (revisionId != null) 'rev: $revisionId',
    ];
    return fallback.isEmpty ? null : fallback.join(' · ');
  }

  factory PaProposal.fromJson(Map<String, dynamic> j) {
    final rawPayload = j['payload'];
    return PaProposal(
      id: j['id'] as String? ?? '',
      category: j['category'] as String? ?? '',
      status: j['status'] as String? ?? 'pending',
      version: (j['version'] as num?)?.toInt() ?? 0,
      targetDeviceId: j['target_device_id'] as String?,
      evidence: j['evidence'] as String? ?? '',
      payload: rawPayload is Map
          ? Map<String, dynamic>.from(rawPayload)
          : const <String, dynamic>{},
    );
  }
}

class PaReviewResponse {
  final PaProposal proposal;
  final bool configSyncBroadcast;
  final String? discussMessageId;
  final int? sessionId;
  final String? rawSessionId;
  final bool? dispatched;

  const PaReviewResponse({
    required this.proposal,
    this.configSyncBroadcast = false,
    this.discussMessageId,
    this.sessionId,
    this.rawSessionId,
    this.dispatched,
  });

  factory PaReviewResponse.fromJson(Map<String, dynamic> j) {
    final rawProp = j['proposal'] is Map
        ? Map<String, dynamic>.from(j['proposal'] as Map)
        : const <String, dynamic>{};
    final rawSession = j['session_id'];
    return PaReviewResponse(
      proposal: PaProposal.fromJson(rawProp),
      configSyncBroadcast: j['config_sync_broadcast'] as bool? ?? false,
      discussMessageId: _nonEmptyString(j['discuss_message_id']),
      sessionId: _parseSessionId(rawSession),
      rawSessionId: rawSession == null ? null : _nonEmptyString('$rawSession'),
      dispatched: j['dispatched'] as bool?,
    );
  }
}

class PaRuleMeta {
  final String source, evidence;
  final bool locked;
  final int updatedAtMs;
  final String? previousValue, revisionId;
  const PaRuleMeta({
    this.source = 'manual',
    this.evidence = '',
    this.locked = false,
    this.updatedAtMs = 0,
    this.previousValue,
    this.revisionId,
  });
  factory PaRuleMeta.fromJson(Map j) => PaRuleMeta(
    source: j['source'] ?? 'manual',
    evidence: j['evidence'] ?? '',
    locked: j['locked'] == true,
    updatedAtMs: j['updated_at_ms'] ?? 0,
    previousValue: j['previous_value'],
    revisionId: j['revision_id'],
  );
  Map<String, dynamic> toJson() => {
    'source': source,
    'locked': locked,
    'evidence': evidence,
    'updated_at_ms': updatedAtMs,
    'previous_value': previousValue,
    'revision_id': revisionId,
  };
  PaRuleMeta toggle() => PaRuleMeta.fromJson({...toJson(), 'locked': !locked});
}

class PaDodRule {
  final PaRuleMeta? meta;
  final String id;
  final String taskType;
  final String rule;

  const PaDodRule({
    this.meta,
    required this.id,
    required this.taskType,
    required this.rule,
  });

  factory PaDodRule.fromJson(Map<String, dynamic> j) => PaDodRule(
    meta: j['meta'] is Map ? PaRuleMeta.fromJson(j['meta']) : null,
    id: j['id'] as String? ?? '',
    taskType: j['task_type'] as String? ?? '',
    rule: j['rule'] as String? ?? '',
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'task_type': taskType,
    'rule': rule,
    if (meta != null) 'meta': meta!.toJson(),
  };
}

class PaActiveThread {
  final String id;
  final String workspace;
  final String summary;
  final List<String> episodeIds;
  final int updatedAtMs;

  const PaActiveThread({
    required this.id,
    required this.workspace,
    required this.summary,
    this.episodeIds = const [],
    this.updatedAtMs = 0,
  });

  factory PaActiveThread.fromJson(Map<String, dynamic> j) => PaActiveThread(
    id: j['id'] as String? ?? '',
    workspace: j['workspace'] as String? ?? '',
    summary: j['summary'] as String? ?? '',
    episodeIds: ((j['episode_ids'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
    updatedAtMs: (j['updated_at_ms'] as num?)?.toInt() ?? 0,
  );
}

class PaEpisodePointer {
  final String deviceId;
  final String sessionId;
  final List<int> seqRange;

  const PaEpisodePointer({
    this.deviceId = '',
    this.sessionId = '',
    this.seqRange = const [0, 0],
  });

  factory PaEpisodePointer.fromJson(Map<String, dynamic> j) => PaEpisodePointer(
    deviceId: j['device_id'] as String? ?? '',
    sessionId: j['session_id'] as String? ?? '',
    seqRange: ((j['seq_range'] as List?) ?? const [])
        .whereType<num>()
        .map((n) => n.toInt())
        .toList(growable: false),
  );
}

class PaEpisode {
  final String id;
  final int timestampMs;
  final String workspace;
  final String source;
  final String summary;
  final List<String> decisions;
  final List<String> signals;
  final List<String> openLoops;
  final PaEpisodePointer pointer;

  const PaEpisode({
    required this.id,
    required this.timestampMs,
    this.workspace = '',
    this.source = 'session',
    required this.summary,
    this.decisions = const [],
    this.signals = const [],
    this.openLoops = const [],
    this.pointer = const PaEpisodePointer(),
  });

  factory PaEpisode.fromJson(Map<String, dynamic> j) => PaEpisode(
    id: j['id'] as String? ?? '',
    timestampMs: (j['timestamp_ms'] as num?)?.toInt() ?? 0,
    workspace: j['workspace'] as String? ?? '',
    source: j['source'] as String? ?? 'session',
    summary: j['summary'] as String? ?? '',
    decisions: ((j['decisions'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
    signals: ((j['signals'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
    openLoops: ((j['open_loops'] as List?) ?? const [])
        .whereType<String>()
        .toList(growable: false),
    pointer: j['pointer'] is Map
        ? PaEpisodePointer.fromJson(
            Map<String, dynamic>.from(j['pointer'] as Map),
          )
        : const PaEpisodePointer(),
  );
}

class PaPrivateScope {
  final String scopeKind;
  final String scopeId;
  final bool paPrivate;

  const PaPrivateScope({
    required this.scopeKind,
    required this.scopeId,
    required this.paPrivate,
  });

  factory PaPrivateScope.fromJson(Map<String, dynamic> j) => PaPrivateScope(
    scopeKind: j['scope_kind'] as String? ?? 'session',
    scopeId: j['scope_id'] as String? ?? '',
    paPrivate: j['pa_private'] as bool? ?? false,
  );

  Map<String, dynamic> toJson() => {
    'scope_kind': scopeKind,
    'scope_id': scopeId,
    'pa_private': paPrivate,
  };
}

class PaProfile {
  final Map<String, PaRuleMeta> tasteMeta;
  final Map<String, String> tasteSlots;
  final List<PaDodRule> dodRules;
  final List<PaActiveThread> activeThreads;
  final List<PaEpisode> episodes;
  final List<PaPrivateScope> privateScopes;
  final int version;

  const PaProfile({
    this.tasteMeta = const {},
    this.tasteSlots = const {},
    this.dodRules = const [],
    this.activeThreads = const [],
    this.episodes = const [],
    this.privateScopes = const [],
    this.version = 0,
  });

  factory PaProfile.empty() => PaProfile(
    tasteSlots: {for (final slot in PaTasteSlot.values) slot.wireKey: ''},
  );

  factory PaProfile.fromJson(Map<String, dynamic> j) {
    final slots = <String, String>{
      for (final slot in PaTasteSlot.values) slot.wireKey: '',
    };
    final rawSlots = j['taste_slots'];
    if (rawSlots is Map) {
      for (final entry in rawSlots.entries) {
        final key = entry.key.toString();
        if (slots.containsKey(key)) {
          slots[key] = entry.value?.toString() ?? '';
        }
      }
    }
    return PaProfile(
      tasteMeta: {
        for (final e in (j['taste_meta'] as Map? ?? {}).entries)
          if (e.value is Map) e.key.toString(): PaRuleMeta.fromJson(e.value),
      },
      tasteSlots: Map.unmodifiable(slots),
      dodRules: ((j['dod_rules'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PaDodRule.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
      activeThreads: ((j['active_threads'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PaActiveThread.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
      episodes: ((j['episodes'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PaEpisode.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
      privateScopes: ((j['private_scopes'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PaPrivateScope.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
      version: (j['version'] as num?)?.toInt() ?? 0,
    );
  }

  String slotValue(PaTasteSlot slot) => tasteSlots[slot.wireKey] ?? '';

  bool isSessionPrivate(String sessionId) {
    for (final scope in privateScopes) {
      if (scope.scopeKind == 'session' && scope.scopeId == sessionId) {
        return scope.paPrivate;
      }
    }
    return false;
  }

  PaProfile copyWith({
    Map<String, String>? tasteSlots,
    List<PaDodRule>? dodRules,
    List<PaActiveThread>? activeThreads,
    List<PaEpisode>? episodes,
    List<PaPrivateScope>? privateScopes,
    int? version,
  }) => PaProfile(
    tasteMeta: tasteMeta,
    tasteSlots: tasteSlots ?? this.tasteSlots,
    dodRules: dodRules ?? this.dodRules,
    activeThreads: activeThreads ?? this.activeThreads,
    episodes: episodes ?? this.episodes,
    privateScopes: privateScopes ?? this.privateScopes,
    version: version ?? this.version,
  );
}

class PaRevisionMetrics {
  final int sampleCount;
  final double? reworkRate;
  final double? userCorrectionRate;
  final double? effectiveTokensPerResolved;
  final double? firstPassApprovalRate;

  const PaRevisionMetrics({
    this.sampleCount = 0,
    this.reworkRate,
    this.userCorrectionRate,
    this.effectiveTokensPerResolved,
    this.firstPassApprovalRate,
  });

  bool get hasAnyMetric =>
      reworkRate != null ||
      userCorrectionRate != null ||
      effectiveTokensPerResolved != null ||
      firstPassApprovalRate != null;

  factory PaRevisionMetrics.fromJson(Map<String, dynamic> j) =>
      PaRevisionMetrics(
        sampleCount: (j['sample_count'] as num?)?.toInt() ?? 0,
        reworkRate: (j['rework_rate'] as num?)?.toDouble(),
        userCorrectionRate: (j['user_correction_rate'] as num?)?.toDouble(),
        effectiveTokensPerResolved:
            (j['effective_tokens_per_resolved'] as num?)?.toDouble(),
        firstPassApprovalRate: (j['first_pass_approval_rate'] as num?)
            ?.toDouble(),
      );
}

class PaRevisionRecord {
  final String revisionId;
  final String kind;
  final String scopeKey;
  final int version;
  final String? proposalId;
  final String lifecycle; // 'trial' | 'validated' | 'reverted'
  final Map<String, dynamic> payload;
  final Map<String, dynamic>? priorValue;
  final String? targetBotId;
  final String? targetBotName;
  final PaRevisionMetrics? baselineMetrics;
  final PaRevisionMetrics? observedMetrics;
  final int createdAtMs;
  final int? evaluatedAtMs;

  const PaRevisionRecord({
    required this.revisionId,
    required this.kind,
    required this.scopeKey,
    required this.version,
    this.proposalId,
    this.lifecycle = 'trial',
    this.payload = const {},
    this.priorValue,
    this.targetBotId,
    this.targetBotName,
    this.baselineMetrics,
    this.observedMetrics,
    this.createdAtMs = 0,
    this.evaluatedAtMs,
  });

  bool get canRevert => lifecycle.trim().toLowerCase() != 'reverted';

  bool get isPartnerDelegation {
    final normalized = kind.trim().toLowerCase();
    return normalized == 'partner_delegation' ||
        normalized == 'delegation_role';
  }

  String get displayTitle {
    final fromPayload =
        _nonEmptyString(payload['title']) ??
        _nonEmptyString(payload['summary']);
    if (fromPayload != null) return fromPayload;
    if (scopeKey.isNotEmpty) return scopeKey;
    return kind.isNotEmpty ? kind : revisionId;
  }

  static Map<String, dynamic>? _parseSnapshot(Object? raw) {
    if (raw is Map) {
      return Map<String, dynamic>.from(raw);
    }
    if (raw is String && raw.trim().isNotEmpty) {
      return <String, dynamic>{'summary': raw.trim()};
    }
    return null;
  }

  factory PaRevisionRecord.fromJson(Map<String, dynamic> j) {
    final rawPayload = j['payload'];
    final payload = rawPayload is Map
        ? Map<String, dynamic>.from(rawPayload)
        : const <String, dynamic>{};
    final rawPrior = j['prior_value'] ?? j['before_snapshot'];
    final rawBaseline = j['baseline_metrics'];
    final rawObserved = j['observed_metrics'];
    final targetBotId =
        _nonEmptyString(j['target_bot_id']) ??
        _nonEmptyString(j['bot_id']) ??
        _nonEmptyString(payload['target_bot_id']) ??
        _nonEmptyString(payload['bot_id']);
    final targetBotName =
        _nonEmptyString(j['target_bot_name']) ??
        _nonEmptyString(j['bot_name']) ??
        _nonEmptyString(j['partner_name']) ??
        _nonEmptyString(payload['target_bot_name']) ??
        _nonEmptyString(payload['bot_name']) ??
        _nonEmptyString(payload['partner_name']);
    return PaRevisionRecord(
      revisionId: _nonEmptyString(j['revision_id']) ?? '',
      kind: _nonEmptyString(j['kind']) ?? '',
      scopeKey: _nonEmptyString(j['scope_key']) ?? '',
      version: (j['version'] as num?)?.toInt() ?? 0,
      proposalId: _nonEmptyString(j['proposal_id']),
      lifecycle: _nonEmptyString(j['lifecycle']) ?? 'trial',
      payload: payload,
      priorValue: _parseSnapshot(rawPrior),
      targetBotId: targetBotId,
      targetBotName: targetBotName,
      baselineMetrics: rawBaseline is Map
          ? PaRevisionMetrics.fromJson(Map<String, dynamic>.from(rawBaseline))
          : null,
      observedMetrics: rawObserved is Map
          ? PaRevisionMetrics.fromJson(Map<String, dynamic>.from(rawObserved))
          : null,
      createdAtMs: (j['created_at_ms'] as num?)?.toInt() ?? 0,
      evaluatedAtMs: (j['evaluated_at_ms'] as num?)?.toInt(),
    );
  }
}

class PaConfigInfo {
  final String name;
  final String? avatar;
  final SessionImageRef? avatarImage;
  final SessionImageRef? backgroundImage;
  final bool backgroundEnabled;
  final int sopRulesCount;
  final String homeDir;
  final bool auditGithubPrs;
  final bool proxyEnabled;
  final String defaultAutonomyCap;
  final bool autoAuditOnDelivery;
  final bool reflectionEnabled;
  final String reflectionCron;
  final String autoDriveLevel;
  final bool allowAutoFixTests;
  final bool allowAutoSmallPatch;
  final int architectureSmellFixThreshold;
  final int signalBatchThreshold;
  final String? lastReflectionDate;
  final int? lastReflectionAtMs;
  final int version;
  final int updatedAtMs;

  PaConfigInfo.fromJson(Map<String, dynamic> j)
    : name = _nonEmptyString(j['name']) ?? defaultPaName,
      avatar = _nonEmptyString(j['avatar']) ?? _inlineAvatar(j['avatar_image']),
      avatarImage = _paImageRef(j['avatar_image']) ?? _paImageRef(j['avatar']),
      backgroundImage = _paImageRef(j['background_image'] ?? j['background']),
      backgroundEnabled = j['background_display'] != 'off',
      sopRulesCount = (j['sop_rules_count'] as num?)?.toInt() ?? 0,
      homeDir = j['home_dir'] as String? ?? '',
      auditGithubPrs = j['audit_github_prs'] == true,
      proxyEnabled = j['proxy_enabled'] != false,
      defaultAutonomyCap = j['default_autonomy_cap'] as String? ?? 'alter_ego',
      autoAuditOnDelivery = j['auto_audit_on_delivery'] == true,
      reflectionEnabled = j['reflection_enabled'] as bool? ?? false,
      reflectionCron = j['reflection_cron'] as String? ?? '0 23 * * *',
      autoDriveLevel = j['auto_drive_level'] as String? ?? 'l1_safe',
      allowAutoFixTests = j['allow_auto_fix_tests'] as bool? ?? false,
      allowAutoSmallPatch = j['allow_auto_small_patch'] as bool? ?? false,
      architectureSmellFixThreshold =
          (j['architecture_smell_fix_threshold'] as num?)?.toInt() ?? 2,
      signalBatchThreshold =
          (j['signal_batch_threshold'] as num?)?.toInt() ?? 5,
      lastReflectionDate = _nonEmptyString(j['last_reflection_date']),
      lastReflectionAtMs = (j['last_reflection_at_ms'] as num?)?.toInt(),
      version = (j['version'] as num?)?.toInt() ?? 0,
      updatedAtMs = (j['updated_at_ms'] as num?)?.toInt() ?? 0;
}

class PaGitSyncInfo {
  final bool inheritMemoryRemote;
  final String? remote;
  final String? effectiveRemote;
  final String branch;
  final bool autoSync;
  final bool autoPush;
  final String? headSha;
  final bool dirty;
  final bool syncPending;
  final int? lastSyncAtMs;
  final String? lastError;

  const PaGitSyncInfo({
    this.inheritMemoryRemote = true,
    this.remote,
    this.effectiveRemote,
    this.branch = 'kode-pa',
    this.autoSync = true,
    this.autoPush = true,
    this.headSha,
    this.dirty = false,
    this.syncPending = false,
    this.lastSyncAtMs,
    this.lastError,
  });

  String? get shortHeadSha {
    final sha = headSha?.trim();
    if (sha == null || sha.isEmpty) return null;
    return sha.length <= 7 ? sha : sha.substring(0, 7);
  }

  factory PaGitSyncInfo.fromJson(Map<String, dynamic> j) => PaGitSyncInfo(
    inheritMemoryRemote: j['inherit_memory_remote'] as bool? ?? true,
    remote: _nonEmptyString(j['remote']),
    effectiveRemote: _nonEmptyString(j['effective_remote']),
    branch: _nonEmptyString(j['branch']) ?? 'kode-pa',
    autoSync: j['auto_sync'] as bool? ?? true,
    autoPush: j['auto_push'] as bool? ?? true,
    headSha: _nonEmptyString(j['head_sha']),
    dirty: j['dirty'] as bool? ?? false,
    syncPending: j['sync_pending'] as bool? ?? false,
    lastSyncAtMs: (j['last_sync_at_ms'] as num?)?.toInt(),
    lastError: _nonEmptyString(j['last_error']),
  );
}

class PaFileDocument {
  final String name;
  final String content;
  final String sha256;
  final int version;
  final int updatedAtMs;
  PaFileDocument.fromJson(Map<String, dynamic> j)
    : name = j['name'] as String,
      content = j['content'] as String,
      sha256 = j['sha256'] as String,
      version = j['version'] as int,
      updatedAtMs = j['updated_at_ms'] as int;
}

class PaReflectionSummary {
  final String date;
  final int generatedAtMs;
  final String summary;
  final int architectureSmellsCount;
  final int sopUpdatesCount;
  final int autoDispatchesCount;
  final int proposalsCreatedCount;
  final int totalEffectiveTokens;
  final int reworkWastedTokens;
  PaReflectionSummary.fromJson(Map<String, dynamic> j)
    : date = j['date'] as String,
      generatedAtMs = j['generated_at_ms'] as int,
      summary = j['summary'] as String,
      architectureSmellsCount = j['architecture_smells_count'] as int,
      sopUpdatesCount = j['sop_updates_count'] as int,
      autoDispatchesCount = j['auto_dispatches_count'] as int,
      proposalsCreatedCount = j['proposals_created_count'] as int,
      totalEffectiveTokens = j['total_effective_tokens'] as int,
      reworkWastedTokens = j['rework_wasted_tokens'] as int;
}

class PaReflectionDetail {
  final String date, markdown;
  final Map<String, dynamic> digest;
  final PaReflectionSummary summary;
  PaReflectionDetail.fromJson(Map<String, dynamic> j)
    : date = j['date'] as String,
      markdown = j['markdown'] as String,
      digest = j['digest'] as Map<String, dynamic>,
      summary = PaReflectionSummary.fromJson(
        j['summary'] as Map<String, dynamic>,
      );
}

class PaDecisionQueue {
  final List<Map<String, dynamic>> requests, policies, allPolicies;
  final List<PaDecisionReceipt> receipts;
  static List<Map<String, dynamic>> _rows(dynamic v) =>
      v is List ? v.whereType<Map<String, dynamic>>().toList() : [];
  PaDecisionQueue.fromJson(Map<String, dynamic> j)
    : requests = _rows(j['requests']),
      allPolicies = _rows(j['policies']),
      policies = _rows(j['policies'])
          .where((e) => e['promotable'] == true || e['policy']?['candidate'] == true)
          .toList(),
      receipts = _rows(j['receipts'])
          .where((e) => j['feedback']?[e['receipt_id']] == null)
          .map(PaDecisionReceipt.fromJson)
          .toList();
  int get count => requests.length + receipts.length + policies.length;
}

class PaDecisionReceipt {
  final String id, policyId, title, reason, answer, basis, partner;
  final List<String> memoryIds;
  PaDecisionReceipt.fromJson(Map<String,dynamic> j):
    basis = j['basis'] as String? ?? 'policy',
    partner = j['partner_id'] as String? ?? '',
    memoryIds = (j['memory_ids'] as List? ?? []).whereType<String>().toList(),
    id=j['receipt_id'] as String, policyId=j['policy_id'] as String,
    title=j['title'] as String, reason=j['reason'] as String, answer=j['answer'] as String? ?? '';
}
