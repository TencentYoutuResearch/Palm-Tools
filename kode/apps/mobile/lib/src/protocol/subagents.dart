/// Child agents and Kode reports in the session protocol.
///
/// A session's children are either full sessions (`parent_session_id` /
/// `child_kind` on their own [SessionDto]) or children its Agent runs
/// in-process, published as `subagents` on the parent:
/// `{id, title, status, kind, model, started_at, updated_at, prompt, output,
/// child_session_id?}` with `status` one of `working`, `completed`, `failed`,
/// `waiting`. Sessions from older desktops carry no `subagents`; their
/// `tool_use` history still marks `Task` / `Agent` starts with `subagent`.
library;

const subagentStatuses = {'working', 'completed', 'failed', 'waiting'};

class SubagentDto {
  final String id;
  final String title;
  final String status;
  final String kind;
  final String? model;
  final int? startedAt;
  final int? updatedAt;
  final String? prompt;
  final String? output;
  final int? childSessionId;

  const SubagentDto({
    required this.id,
    required this.title,
    required this.status,
    this.kind = 'agent',
    this.model,
    this.startedAt,
    this.updatedAt,
    this.prompt,
    this.output,
    this.childSessionId,
  });

  bool get active => status == 'working' || status == 'waiting';

  static SubagentDto? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    if (id is! String || id.isEmpty) return null;
    final status = raw['status'];
    String? text(String key) {
      final value = raw[key];
      return value is String && value.trim().isNotEmpty ? value : null;
    }

    return SubagentDto(
      id: id,
      title: text('title') ?? 'Agent',
      status: status is String && subagentStatuses.contains(status)
          ? status
          : 'working',
      kind: text('kind') ?? 'agent',
      model: text('model'),
      startedAt: (raw['started_at'] as num?)?.toInt(),
      updatedAt: (raw['updated_at'] as num?)?.toInt(),
      prompt: text('prompt'),
      output: text('output'),
      childSessionId: (raw['child_session_id'] as num?)?.toInt(),
    );
  }

  static List<SubagentDto> listFrom(Object? raw) => raw is List
      ? raw.map(tryParse).whereType<SubagentDto>().toList(growable: false)
      : const [];

  SubagentDto copyWith({
    String? status,
    String? model,
    String? prompt,
    String? output,
    int? updatedAt,
  }) => SubagentDto(
    id: id,
    title: title,
    status: status ?? this.status,
    kind: kind,
    model: model ?? this.model,
    startedAt: startedAt,
    updatedAt: updatedAt ?? this.updatedAt,
    prompt: prompt ?? this.prompt,
    output: output ?? this.output,
    childSessionId: childSessionId,
  );
}

bool _asyncLaunch(String text) =>
    text.contains('Async agent launched') || text.contains('async_launched');

/// In-process subagents from `(type, ts, payload)` history rows, oldest first.
List<SubagentDto> subagentsFromEvents(
  Iterable<(String, int, Map<String, dynamic>)> events,
) {
  final records = <String, SubagentDto>{};
  for (final (type, ts, payload) in events) {
    if (type != 'tool_use') continue;
    final id = payload['id'];
    if (id is! String || id.isEmpty) continue;
    final meta = payload['subagent'] is Map
        ? Map<String, dynamic>.from(payload['subagent'] as Map)
        : null;
    var record = records[id];
    if (record == null) {
      if (meta == null) continue;
      record = SubagentDto(
        id: id,
        title: (meta['title'] ?? meta['summary'] ?? 'Agent') as String,
        status: 'working',
        kind: meta['kind'] as String? ?? 'agent',
        startedAt: ts,
        updatedAt: ts,
      );
    }
    final output =
        (payload['output_preview'] ?? payload['output']) as String? ?? '';
    final launched = _asyncLaunch(output);
    final declared = meta?['status'] as String?;
    final toolStatus = payload['status'] as String?;
    record = record.copyWith(
      model: meta?['model'] as String?,
      prompt: meta?['prompt'] as String?,
      output: output.trim().isNotEmpty && !launched ? output : null,
      status: declared != null
          ? (declared == 'failed'
                ? 'failed'
                : declared == 'working'
                ? 'working'
                : 'completed')
          : toolStatus == 'error'
          ? 'failed'
          : toolStatus == 'ok' && !launched
          ? 'completed'
          : null,
      updatedAt: ts,
    );
    records[id] = record;
  }
  return records.values.toList(growable: false);
}

/// A Kode report (watch result, task update, child conclusion) typed into a
/// conversation on someone's behalf: `{kind, title, body}`.
class SessionReport {
  final String kind;
  final String title;
  final String body;
  const SessionReport({
    required this.kind,
    required this.title,
    required this.body,
  });
}

final _legacyReport = RegExp(r'^【((?:关注|任务)[^】\n]*? · [^】\n]+)】([\s\S]*)$');
const _legacyOpeners = ['你在独立会话里完成了这次关注任务', '执行它的会话', '这个任务的截止时间已到'];
final _instructionTail = RegExp(
  r'\n(?:请核对：完成了就用 bot_task_update|请判断任务是否完成并更新状态|能直接回答的，用 kode_sessions_send)[^\n]*\s*$',
);

/// The report on a user message: the bridge's `report` annotation, else the
/// legacy `【关注|任务 · X】` text older desktops typed in.
SessionReport? reportOf(Map<String, dynamic> payload) {
  if (payload['role'] != 'user') return null;
  final report = payload['report'];
  if (report is Map) {
    return SessionReport(
      kind: report['kind'] as String? ?? 'system',
      title: (report['title'] as String?)?.trim().isNotEmpty == true
          ? report['title'] as String
          : 'Kode 通知',
      body: report['body'] as String? ?? '',
    );
  }
  final text = (payload['text'] as String? ?? '').trimLeft();
  final match = _legacyReport.firstMatch(text);
  if (match == null) return null;
  final rest = match.group(2)!;
  if (!_legacyOpeners.any(rest.startsWith)) return null;
  var body = rest;
  if (body.startsWith(_legacyOpeners.first)) {
    final newline = body.indexOf('\n');
    body = newline < 0 ? '' : body.substring(newline + 1);
  }
  body = body.replaceFirst(_instructionTail, '').trim();
  final title = match.group(1)!;
  return SessionReport(
    kind: title.startsWith('关注') ? 'watch' : 'subtask',
    title: title,
    body: body,
  );
}
