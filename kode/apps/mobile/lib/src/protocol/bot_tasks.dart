/// 伙伴任务板 DTO —— 对齐 `kode-bridge/src/messaging/ext/tasks.rs` 的
/// `TaskRecord` 与 `/api/v1/messaging/workbench/*` 的真实响应。
///
/// 与 protocol.dart 一样手写 from JSON,不引 build_runner。payload 里的
/// `steps` / `pending_action` / `dispatch` 是只增不破的可选键,旧任务缺键
/// 一律降级为空,不让半截 JSON 把任务板打挂。
library;

/// `kode_protocol::BotTaskStatus` 词表(权威定义在 crates/kode-protocol)。
class BotTaskStatus {
  static const planned = 'planned';
  static const inProgress = 'in_progress';
  static const waiting = 'waiting';
  static const needsUser = 'needs_user';
  static const done = 'done';
  static const cancelled = 'cancelled';

  static const values = <String>[
    planned,
    inProgress,
    waiting,
    needsUser,
    done,
    cancelled,
  ];

  static bool isKnown(String status) => values.contains(status);

  static String label(String status) => switch (status) {
    planned => 'Planned',
    inProgress => 'In progress',
    waiting => 'Waiting',
    needsUser => 'Needs you',
    done => 'Done',
    cancelled => 'Cancelled',
    _ => status.isEmpty ? 'Unknown' : status,
  };
}

/// `kode_protocol::BotTaskKind`:等待批准的计划 / 待确认发送的消息 / 普通任务。
class BotTaskKind {
  static const task = 'task';
  static const plan = 'plan';
  static const outbound = 'outbound';
  static const proposal = 'proposal';
}

int? _intOrNull(Object? value) => value is num ? value.toInt() : null;
String _text(Object? value) => value is String ? value : '';
Map<String, dynamic> _map(Object? value) =>
    value is Map ? Map<String, dynamic>.from(value) : const <String, dynamic>{};

/// `payload["steps"]` 的一步;计划审批通过后在服务端变成独立 task。
class BotTaskStep {
  final String title;
  final String detail;
  const BotTaskStep({required this.title, this.detail = ''});

  factory BotTaskStep.fromJson(Object? raw) {
    final j = raw is Map ? Map<String, dynamic>.from(raw) : const {};
    return BotTaskStep(title: _text(j['title']), detail: _text(j['detail']));
  }

  static List<BotTaskStep> listFrom(Object? raw) => raw is List
      ? [
          for (final item in raw)
            if (item is Map) BotTaskStep.fromJson(item),
        ]
      : const <BotTaskStep>[];
}

/// 一条伙伴任务。缺省值让旧 host 的短响应仍可渲染。
class BotTask {
  final String id;
  final String bot;
  final String kind;
  final String title;
  final String detail;
  final String status;
  final String reason;
  final Map<String, dynamic> payload;
  final int? sessionId;
  final String? sessionUuid;
  final int? due;
  final int? updated;
  final int? closed;

  const BotTask({
    required this.id,
    this.bot = '',
    this.kind = BotTaskKind.task,
    this.title = '',
    this.detail = '',
    this.status = BotTaskStatus.planned,
    this.reason = '',
    this.payload = const <String, dynamic>{},
    this.sessionId,
    this.sessionUuid,
    this.due,
    this.updated,
    this.closed,
  });

  Map<String, dynamic> get proposal => _map(payload['proposal']);

  factory BotTask.fromJson(Map<String, dynamic> j) => BotTask(
    id: _text(j['id']),
    bot: _text(j['bot']),
    kind: _text(j['kind']).isEmpty ? BotTaskKind.task : _text(j['kind']),
    title: _text(j['title']),
    detail: _text(j['detail']),
    status: _text(j['status']).isEmpty
        ? BotTaskStatus.planned
        : _text(j['status']),
    reason: _text(j['reason']),
    payload: _map(j['payload']),
    sessionId: _intOrNull(j['session_id']),
    sessionUuid: j['session_uuid'] is String
        ? j['session_uuid'] as String
        : null,
    due: _intOrNull(j['due']),
    updated: _intOrNull(j['updated']),
    closed: _intOrNull(j['closed']),
  );

  String get statusLabel => BotTaskStatus.label(status);

  /// 计划 / 起草消息处于 needs_user 时才需要一键批准/拒绝。
  bool get needsApproval =>
      status == BotTaskStatus.needsUser &&
      (kind == BotTaskKind.plan || kind == BotTaskKind.outbound);

  /// WeCom auto-reply drafts are still synchronized as plans for compatibility,
  /// but they have the same external-send boundary as outbound drafts.
  bool get isWeComReplyDraft =>
      kind == BotTaskKind.plan && payload['wecom_chat'] is Map;

  /// External drafts are sent from the desktop; mobile can only reject them.
  bool get canApproveOnMobile =>
      needsApproval && kind == BotTaskKind.plan && !isWeComReplyDraft;

  List<BotTaskStep> get steps => BotTaskStep.listFrom(payload['steps']);

  /// 分级策略门控留下的待放行操作(可选,旧任务没有)。
  Map<String, dynamic> get pendingAction => _map(payload['pending_action']);

  static List<BotTask> listFrom(Object? raw) => raw is List
      ? [
          for (final item in raw)
            if (item is Map) BotTask.fromJson(Map<String, dynamic>.from(item)),
        ]
      : const <BotTask>[];
}

/// `GET /api/v1/messaging/workbench/watches` 的视图:`tasks` 之外还带
/// `revision` 与 `event_cursor`,供 `bot.board.updated` 做增量去抖刷新。
class BotBoard {
  final List<BotTask> tasks;
  final int revision;
  final int? eventCursor;

  const BotBoard({
    this.tasks = const <BotTask>[],
    this.revision = 0,
    this.eventCursor,
  });

  factory BotBoard.fromJson(Map<String, dynamic> j) => BotBoard(
    tasks: BotTask.listFrom(j['tasks']),
    revision: _intOrNull(j['revision']) ?? 0,
    eventCursor: _intOrNull(j['event_cursor']),
  );
}
