// Child agents of a conversation, above its composer.
//
// A compact pill shows how many children the session has (and how many are
// still running). Tapping it opens a floating list grouped into running and
// finished rows, each with its kind, status, a live elapsed time and an arrow.
// A row that is a full session opens that session's own detail screen — which
// shows its own pill, so the tree can be walked to any depth. An in-process
// subagent (Claude Task / Codex collab agent / ACP subagent) opens
// [SubagentDetailScreen] with its task and output.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';

import '../../protocol/protocol.dart';
import '../glass.dart';

/// One row of the list: a child session or an in-process subagent.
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

String _sessionStatus(SessionDto session) => switch (session.status) {
  'busy' || 'starting' => 'working',
  _ => 'completed',
};

/// Direct child sessions of [current] plus its in-process subagents, without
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

String subagentKindLabel(String kind) => switch (kind) {
  'helper' => '协作会话',
  'subtask' => '子任务',
  'watch' => '关注',
  _ => '子 Agent',
};

IconData _kindIcon(SubagentItem item) => switch (item.kind) {
  'watch' => Icons.visibility_outlined,
  'subtask' => Icons.task_alt_rounded,
  'helper' => Icons.forum_outlined,
  _ => item.isSession ? Icons.forum_outlined : Icons.hub_outlined,
};

Color subagentStatusColor(ColorScheme colors, String status) =>
    switch (status) {
      'working' => colors.tertiary,
      'waiting' => colors.secondary,
      'failed' => colors.error,
      _ => colors.primary,
    };

/// The pill and its floating list. Renders nothing without children.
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
  bool _open = false;
  Timer? _ticker;

  int get _running => widget.items.where((item) => item.active).length;

  @override
  void didUpdateWidget(SessionSubagentsBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.items.isEmpty) _open = false;
    _syncTicker();
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  void _syncTicker() {
    final wanted = _open && _running > 0;
    if (wanted && _ticker == null) {
      _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else if (!wanted) {
      _ticker?.cancel();
      _ticker = null;
    }
  }

  void _toggle() {
    setState(() => _open = !_open);
    _syncTicker();
  }

  void _choose(SubagentItem item) {
    setState(() => _open = false);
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
    final items = widget.items;
    if (items.isEmpty) return const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    final running = _running;
    final label = running > 0
        ? '$running/${items.length} 个子 Agent'
        : '${items.length} 个子 Agent';
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (_open) ...[
            _SubagentsPanel(items: items, onChoose: _choose),
            const SizedBox(height: 8),
          ],
          Semantics(
            button: true,
            expanded: _open,
            label: label,
            child: GlassSurface(
              key: const ValueKey('session-subagents-pill'),
              radius: 999,
              blur: true,
              floating: true,
              child: InkWell(
                borderRadius: BorderRadius.circular(999),
                onTap: _toggle,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 8,
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.hub_outlined, size: 16, color: colors.primary),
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
                      if (running > 0) ...[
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
                        _open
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
          ),
        ],
      ),
    );
  }
}

class _SubagentsPanel extends StatelessWidget {
  const _SubagentsPanel({required this.items, required this.onChoose});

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
      key: const ValueKey('session-subagents-panel'),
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
                    '${subagentKindLabel(item.kind)} · '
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

/// Task and output of an in-process subagent, which has no session of its own.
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
                label: child.kind == 'agent' ? '子 Agent' : child.kind,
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
