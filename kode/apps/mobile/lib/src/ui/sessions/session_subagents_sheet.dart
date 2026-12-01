// Child sessions and CLI subagents of a conversation, above its composer.
//
// Kode child sessions (`isSession == true`, backed by independent conversations
// via `parent_session_id`) and CLI-provided in-process subagents (`isSession ==
// false`, e.g. Claude Task / Codex collab agent / ACP subagent) render as
// separate pills so child sessions and CLI subagents never conflate concepts or
// counts.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';

import '../../protocol/protocol.dart';
import '../glass.dart';

/// One row of the list: a child session or a CLI subagent.
class SubagentItem {
  final String key;
  final String title;
  final String kind;
  final String status;
  final int? childSessionId;
  final SubagentDto? subagent;
  final int? startedAt;
  final int? updatedAt;

  const SubagentItem({
    required this.key,
    required this.title,
    required this.kind,
    required this.status,
    this.childSessionId,
    this.subagent,
    this.startedAt,
    this.updatedAt,
  });

  bool get active => status == 'working' || status == 'waiting';
  bool get isSession => childSessionId != null;
}

String _sessionStatus(SessionDto session) {
  if (session.status == 'busy' ||
      session.status == 'starting' ||
      session.status == 'running' ||
      session.status == 'working') {
    return 'working';
  }
  if (session.attention != null ||
      session.status == 'waiting' ||
      session.status == 'awaiting') {
    return 'waiting';
  }
  if (session.status == 'failed' || session.status == 'error') {
    return 'failed';
  }
  return 'completed';
}

/// Direct child sessions of [current] plus its in-process CLI subagents, without
/// duplicates (a subagent backed by a listed session shows as that session).
/// [fromHistory] fills in subagents the session list does not carry yet; the
/// newer observation of the same child wins. Running rows come first.
List<SubagentItem> subagentItemsFor(
  SessionDto? current,
  int currentId,
  List<SessionDto> sessions, {
  List<SubagentDto> fromHistory = const [],
}) {
  final children = [
    for (final s in sessions)
      if (s.parentSessionId == currentId && s.id != currentId) s,
  ]..sort((a, b) => b.id.compareTo(a.id));
  final childIds = {for (final s in children) s.id};
  final subagents = <String, SubagentDto>{
    for (final child in current?.subagents ?? const <SubagentDto>[])
      child.id: child,
  };
  for (final child in fromHistory) {
    final known = subagents[child.id];
    if (known == null || (child.updatedAt ?? 0) > (known.updatedAt ?? 0)) {
      subagents[child.id] = child;
    }
  }
  final items = [
    for (final s in children)
      SubagentItem(
        key: 'session:${s.id}',
        title: s.title.trim().isEmpty ? 'Untitled session' : s.title.trim(),
        kind: s.childKind ?? 'helper',
        status: _sessionStatus(s),
        childSessionId: s.id,
      ),
    for (final child in subagents.values)
      if (child.childSessionId == null ||
          !childIds.contains(child.childSessionId))
        SubagentItem(
          key: 'agent:${child.id}',
          title: child.title,
          kind: child.kind,
          status: child.status,
          childSessionId: child.childSessionId,
          subagent: child,
          startedAt: child.startedAt,
          updatedAt: child.updatedAt,
        ),
  ];
  return [
    ...items.where((item) => item.active),
    ...items.where((item) => !item.active),
  ];
}

String formatSubagentElapsed(Duration elapsed) {
  final total = elapsed.inSeconds < 0 ? 0 : elapsed.inSeconds;
  final hours = total ~/ 3600;
  final minutes = total % 3600 ~/ 60;
  final seconds = total % 60;
  if (hours > 0) return '${hours}h ${minutes}m';
  if (minutes > 0) return '${minutes}m ${seconds}s';
  return '${seconds}s';
}

String? subagentElapsed(SubagentItem item, DateTime now) {
  final start = item.startedAt;
  if (start == null || start <= 0) return null;
  final end = item.active
      ? now.millisecondsSinceEpoch
      : (item.updatedAt ?? now.millisecondsSinceEpoch);
  return formatSubagentElapsed(Duration(milliseconds: end - start));
}

const subagentStatusLabels = {
  'working': '运行中',
  'waiting': '等待中',
  'completed': '已完成',
  'failed': '失败',
};

String subagentKindLabel(String kind, {bool isSession = false}) {
  if (isSession) {
    return switch (kind) {
      'subtask' => '子会话 · 任务',
      'watch' => '子会话 · 关注',
      _ => '子会话',
    };
  }
  return kind.isEmpty || kind == 'agent' ? 'Subagent' : 'Subagent · $kind';
}

IconData _kindIcon(SubagentItem item) {
  if (item.isSession) {
    return switch (item.kind) {
      'watch' => Icons.visibility_outlined,
      'subtask' => Icons.task_alt_rounded,
      _ => Icons.forum_outlined,
    };
  }
  return Icons.hub_outlined;
}

Color subagentStatusColor(ColorScheme colors, String status) =>
    switch (status) {
      'working' => colors.tertiary,
      'waiting' => colors.secondary,
      'failed' => colors.error,
      _ => colors.primary,
    };

enum _OpenPillKind { session, subagent }

/// Separate pills and floating lists for child sessions and CLI subagents.
class SessionSubagentsBar extends StatefulWidget {
  const SessionSubagentsBar({
    super.key,
    required this.items,
    required this.onOpenSession,
    this.onOpenSubagent,
  });

  final List<SubagentItem> items;
  final ValueChanged<int> onOpenSession;

  /// Defaults to pushing [SubagentDetailScreen].
  final ValueChanged<SubagentItem>? onOpenSubagent;

  @override
  State<SessionSubagentsBar> createState() => _SessionSubagentsBarState();
}

class _SessionSubagentsBarState extends State<SessionSubagentsBar> {
  _OpenPillKind? _openKind;
  Timer? _ticker;

  List<SubagentItem> get _sessionItems =>
      widget.items.where((item) => item.isSession).toList(growable: false);
  List<SubagentItem> get _subagentItems =>
      widget.items.where((item) => !item.isSession).toList(growable: false);

  List<SubagentItem> get _activeRows => switch (_openKind) {
    _OpenPillKind.session => _sessionItems,
    _OpenPillKind.subagent => _subagentItems,
    null => const [],
  };

  @override
  void didUpdateWidget(SessionSubagentsBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_activeRows.isEmpty) _openKind = null;
    _syncTicker();
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  void _syncTicker() {
    final wanted = _activeRows.any((item) => item.active);
    if (wanted && _ticker == null) {
      _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else if (!wanted) {
      _ticker?.cancel();
      _ticker = null;
    }
  }

  void _toggle(_OpenPillKind kind) {
    setState(() => _openKind = _openKind == kind ? null : kind);
    _syncTicker();
  }

  void _choose(SubagentItem item) {
    setState(() => _openKind = null);
    _syncTicker();
    final session = item.childSessionId;
    if (session != null) {
      widget.onOpenSession(session);
      return;
    }
    final open = widget.onOpenSubagent;
    if (open != null) {
      open(item);
      return;
    }
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => SubagentDetailScreen(subagent: item.subagent!),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (widget.items.isEmpty) return const SizedBox.shrink();
    final sessionItems = _sessionItems;
    final subagentItems = _subagentItems;
    final runningSessions = sessionItems.where((item) => item.active).length;
    final runningSubagents = subagentItems.where((item) => item.active).length;
    final activeRows = _activeRows;

    final sessionLabel = runningSessions > 0
        ? '$runningSessions/${sessionItems.length} 个子会话'
        : '${sessionItems.length} 个子会话';
    final subagentLabel = runningSubagents > 0
        ? '$runningSubagents/${subagentItems.length} 个 Subagent'
        : '${subagentItems.length} 个 Subagent';

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (activeRows.isNotEmpty) ...[
            _SubagentsPanel(
              panelKey: ValueKey(
                _openKind == _OpenPillKind.session
                    ? 'session-child-sessions-panel'
                    : 'session-subagents-panel',
              ),
              items: activeRows,
              onChoose: _choose,
            ),
            const SizedBox(height: 8),
          ],
          Wrap(
            spacing: 8,
            runSpacing: 6,
            alignment: WrapAlignment.center,
            children: [
              if (sessionItems.isNotEmpty)
                _PillButton(
                  pillKey: const ValueKey('session-child-sessions-pill'),
                  icon: Icons.forum_outlined,
                  label: sessionLabel,
                  running: runningSessions > 0,
                  expanded: _openKind == _OpenPillKind.session,
                  onTap: () => _toggle(_OpenPillKind.session),
                ),
              if (subagentItems.isNotEmpty)
                _PillButton(
                  pillKey: const ValueKey('session-subagents-pill'),
                  icon: Icons.hub_outlined,
                  label: subagentLabel,
                  running: runningSubagents > 0,
                  expanded: _openKind == _OpenPillKind.subagent,
                  onTap: () => _toggle(_OpenPillKind.subagent),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _PillButton extends StatelessWidget {
  const _PillButton({
    required this.pillKey,
    required this.icon,
    required this.label,
    required this.running,
    required this.expanded,
    required this.onTap,
  });

  final Key pillKey;
  final IconData icon;
  final String label;
  final bool running;
  final bool expanded;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Semantics(
      button: true,
      expanded: expanded,
      label: label,
      child: GlassSurface(
        key: pillKey,
        radius: 999,
        blur: true,
        floating: true,
        child: InkWell(
          borderRadius: BorderRadius.circular(999),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(icon, size: 16, color: colors.primary),
                const SizedBox(width: 8),
                Text(
                  label,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurface,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
                if (running) ...[
                  const SizedBox(width: 8),
                  Container(
                    width: 7,
                    height: 7,
                    decoration: BoxDecoration(
                      color: colors.tertiary,
                      shape: BoxShape.circle,
                    ),
                  ),
                ],
                const SizedBox(width: 4),
                Icon(
                  expanded
                      ? Icons.keyboard_arrow_down_rounded
                      : Icons.keyboard_arrow_up_rounded,
                  size: 18,
                  color: colors.onSurfaceVariant,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _SubagentsPanel extends StatelessWidget {
  const _SubagentsPanel({
    required this.panelKey,
    required this.items,
    required this.onChoose,
  });

  final Key panelKey;
  final List<SubagentItem> items;
  final ValueChanged<SubagentItem> onChoose;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final now = DateTime.now();
    final groups = [
      ('运行中', items.where((item) => item.active).toList()),
      ('已完成', items.where((item) => !item.active).toList()),
    ].where((group) => group.$2.isNotEmpty);
    final maxHeight = MediaQuery.sizeOf(context).height * 0.42;
    return GlassSurface(
      key: panelKey,
      radius: 22,
      blur: true,
      floating: true,
      prominent: true,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxHeight),
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.symmetric(vertical: 8),
          children: [
            for (final (title, rows) in groups) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    letterSpacing: 0.3,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              for (final item in rows)
                _SubagentRow(item: item, now: now, onTap: () => onChoose(item)),
            ],
          ],
        ),
      ),
    );
  }
}

class _SubagentRow extends StatelessWidget {
  const _SubagentRow({
    required this.item,
    required this.now,
    required this.onTap,
  });

  final SubagentItem item;
  final DateTime now;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final tone = subagentStatusColor(colors, item.status);
    final elapsed = subagentElapsed(item, now);
    return InkWell(
      key: ValueKey('subagent-row-${item.key}'),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        child: Row(
          children: [
            Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(
                color: tone.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Icon(_kindIcon(item), size: 18, color: tone),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    item.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 14.5,
                      fontWeight: FontWeight.w600,
                      color: colors.onSurface,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '${subagentKindLabel(item.kind, isSession: item.isSession)} · '
                    '${subagentStatusLabels[item.status] ?? item.status}',
                    style: TextStyle(
                      fontSize: 12,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
            if (elapsed != null) ...[
              const SizedBox(width: 8),
              Text(
                elapsed,
                style: TextStyle(
                  fontSize: 12.5,
                  color: colors.onSurfaceVariant,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
            const SizedBox(width: 10),
            SizedBox.square(
              dimension: 16,
              child: item.active
                  ? CircularProgressIndicator(strokeWidth: 1.8, color: tone)
                  : Icon(
                      item.status == 'failed'
                          ? Icons.error_outline_rounded
                          : Icons.check_rounded,
                      size: 16,
                      color: tone,
                    ),
            ),
            const SizedBox(width: 6),
            Icon(
              Icons.chevron_right_rounded,
              size: 20,
              color: colors.onSurfaceVariant,
            ),
          ],
        ),
      ),
    );
  }
}

/// Task and output of an in-process CLI subagent, which has no session of its own.
class SubagentDetailScreen extends StatefulWidget {
  const SubagentDetailScreen({super.key, required this.subagent});

  final SubagentDto subagent;

  @override
  State<SubagentDetailScreen> createState() => _SubagentDetailScreenState();
}

class _SubagentDetailScreenState extends State<SubagentDetailScreen> {
  Timer? _ticker;

  @override
  void initState() {
    super.initState();
    if (widget.subagent.active && widget.subagent.startedAt != null) {
      _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    }
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final child = widget.subagent;
    final colors = Theme.of(context).colorScheme;
    final tone = subagentStatusColor(colors, child.status);
    final elapsed = subagentElapsed(
      SubagentItem(
        key: child.id,
        title: child.title,
        kind: child.kind,
        status: child.status,
        startedAt: child.startedAt,
        updatedAt: child.updatedAt,
      ),
      DateTime.now(),
    );
    return Scaffold(
      appBar: AppBar(title: Text(child.title, overflow: TextOverflow.ellipsis)),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _Chip(
                label: subagentStatusLabels[child.status] ?? child.status,
                color: tone,
              ),
              _Chip(
                // Claude names its subagent types (`Explore`, `Plan`, …).
                label: child.kind == 'agent' ? 'Subagent' : child.kind,
                color: colors.onSurfaceVariant,
              ),
              if (child.model != null)
                _Chip(label: child.model!, color: colors.onSurfaceVariant),
              if (elapsed != null)
                _Chip(label: elapsed, color: colors.onSurfaceVariant),
            ],
          ),
          const SizedBox(height: 16),
          _Section(title: '任务', text: child.prompt),
          const SizedBox(height: 12),
          _Section(title: '输出', text: child.output, empty: '暂无输出记录。'),
        ],
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.color});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
    decoration: BoxDecoration(
      color: color.withValues(alpha: 0.12),
      borderRadius: BorderRadius.circular(999),
    ),
    child: Text(
      label,
      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: color),
    ),
  );
}

class _Section extends StatelessWidget {
  const _Section({required this.title, this.text, this.empty});
  final String title;
  final String? text;
  final String? empty;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final body = text?.trim() ?? '';
    if (body.isEmpty && empty == null) return const SizedBox.shrink();
    return GlassSurface(
      radius: 18,
      padding: const EdgeInsets.fromLTRB(14, 10, 6, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              if (body.isNotEmpty)
                IconButton(
                  tooltip: '复制$title',
                  icon: const Icon(Icons.copy_rounded, size: 18),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: body));
                    ScaffoldMessenger.maybeOf(
                      context,
                    )?.showSnackBar(SnackBar(content: Text('已复制$title')));
                  },
                ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: body.isEmpty
                ? Text(empty!, style: TextStyle(color: colors.onSurfaceVariant))
                : MarkdownBody(data: body, selectable: true),
          ),
        ],
      ),
    );
  }
}
