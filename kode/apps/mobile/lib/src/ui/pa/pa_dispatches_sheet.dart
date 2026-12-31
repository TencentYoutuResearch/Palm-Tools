/// Active partner contacts, in-flight dispatches, and child-session drawer
/// for the PA Unified Hub (`对话`, `任务`, and `伙伴` tabs).
///
/// Structurally aligned with `session_subagents_sheet.dart` and strictly keeps
/// `blur: false` to stay within the mobile thermal blur budget.
library;

import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../protocol/protocol.dart';
import '../glass.dart';
import '../sessions/session_subagents_sheet.dart';
import '../theme.dart';

/// Unified row representing an active partner contact, a partner task, or a
/// PA child session / CLI subagent.
class PaDispatchItem {
  final String key;
  final String partnerName;
  final String deviceLabel;
  final String
  kind; // 'ask' | 'task' | 'pa_ask' | 'pa_task' | 'child_session' | 'partner_task' | 'subagent'
  final String status;
  final String summary;
  final int? targetSessionId;
  final SubagentDto? subagent;
  final int updatedAtMs;
  final bool isContact;

  const PaDispatchItem({
    required this.key,
    required this.partnerName,
    required this.deviceLabel,
    required this.kind,
    required this.status,
    required this.summary,
    this.targetSessionId,
    this.subagent,
    this.updatedAtMs = 0,
    this.isContact = false,
  });

  bool get active {
    final s = status.trim().toLowerCase();
    return s == 'return' ||
        s == 'decision' ||
        s == 'contacting' ||
        s == 'queued_offline' ||
        s == 'in_progress' ||
        s == 'running' ||
        s == 'working' ||
        s == 'busy' ||
        s == 'waiting';
  }

  bool get canOpenSession => targetSessionId != null;
}

/// Aggregates `devices[].active_contacts`, active `devices[].partner_tasks`,
/// and the active PA session's `SessionDto.subagents` + child sessions into a
/// single deduplicated, active-first list.
List<PaDispatchItem> paDispatchItemsFor({
  required List<PaDeviceSummary> devices,
  SessionDto? activeSession,
  int? activeSessionId,
  List<SessionDto> sessions = const [],
}) {
  final items = <PaDispatchItem>[];
  final seenKeys = <String>{};
  final seenSessions = <int>{};

  // 1. Active partner contacts from devices[].active_contacts (highest priority)
  for (final device in devices) {
    for (final contact in device.activeContacts) {
      final sessionNum = contact.targetSessionNumericId;
      final dedupKey = contact.dispatchId.isNotEmpty
          ? 'contact:${contact.dispatchId}'
          : 'contact:${device.deviceId}:${contact.botId}:${contact.summary}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sessionNum != null) seenSessions.add(sessionNum);
      items.add(
        PaDispatchItem(
          key: dedupKey,
          partnerName: contact.botName.isNotEmpty
              ? contact.botName
              : contact.botId,
          deviceLabel: device.displayName,
          kind: contact.mode.isNotEmpty ? contact.mode : 'task',
          status: contact.status,
          summary: contact.summary,
          targetSessionId: sessionNum,
          updatedAtMs: contact.updatedAtMs,
          isContact: true,
        ),
      );
    }
  }

  // 2. Non-idle partner_tasks from devices[].partner_tasks
  for (final device in devices) {
    for (final task in device.partnerTasks) {
      if (!task.isActive &&
          !const {'return', 'pass', 'decision'}.contains(task.status)) {
        continue;
      }
      final sessionNum = task.sessionNumericId;
      if (sessionNum != null && seenSessions.contains(sessionNum)) continue;
      final dedupKey = task.taskId != null
          ? 'task:${task.taskId}'
          : 'task:${device.deviceId}:${task.label}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sessionNum != null) seenSessions.add(sessionNum);
      items.add(
        PaDispatchItem(
          key: dedupKey,
          partnerName: task.botName ?? task.label,
          deviceLabel: device.displayName,
          kind: task.kind ?? 'partner_task',
          status: task.status ?? 'in_progress',
          summary: task.botName != null ? task.label : '',
          targetSessionId: sessionNum,
          updatedAtMs: task.updatedAtMs ?? 0,
        ),
      );
    }
  }

  // 3. Direct child sessions & CLI subagents of the active PA session
  if (activeSessionId != null) {
    final subagents = subagentItemsFor(
      activeSession,
      activeSessionId,
      sessions,
    );
    for (final sub in subagents) {
      if (sub.childSessionId != null &&
          seenSessions.contains(sub.childSessionId)) {
        continue;
      }
      final dedupKey = 'sub:${sub.key}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sub.childSessionId != null) seenSessions.add(sub.childSessionId!);
      items.add(
        PaDispatchItem(
          key: dedupKey,
          partnerName: sub.title,
          deviceLabel: '',
          kind: sub.isSession ? 'child_session' : 'subagent',
          status: sub.status,
          summary: sub.subagent?.prompt?.trim() ?? '',
          targetSessionId: sub.childSessionId,
          subagent: sub.subagent,
          updatedAtMs: sub.updatedAt ?? sub.startedAt ?? 0,
        ),
      );
    }
  }

  items.sort((a, b) {
    final activeCmp = (b.active ? 1 : 0).compareTo(a.active ? 1 : 0);
    if (activeCmp != 0) return activeCmp;
    final contactCmp = (b.isContact ? 1 : 0).compareTo(a.isContact ? 1 : 0);
    if (contactCmp != 0) return contactCmp;
    return b.updatedAtMs.compareTo(a.updatedAtMs);
  });
  return items;
}

Color paDispatchStatusColor(ColorScheme colors, String status) {
  final dark = colors.brightness == Brightness.dark;
  return switch (status.trim().toLowerCase()) {
    'contacting' ||
    'in_progress' ||
    'running' ||
    'working' ||
    'busy' => colors.primary,
    'decision' ||
    'queued_offline' ||
    'waiting' => dark ? KillLaColors.warning : KillLaColors.lightWarning,
    'pass' => colors.primary,
    'return' || 'rejected' || 'expired' || 'failed' => colors.error,
    _ => colors.onSurfaceVariant,
  };
}

/// Sleek translucent glass capsule shown above the PA chat composer (and
/// optionally in Tasks/Partners) when PA is contacting partners or running
/// dispatches / child sessions.
class PaActiveDispatchesBar extends StatelessWidget {
  const PaActiveDispatchesBar({
    super.key,
    required this.items,
    required this.onTap,
    this.padding = const EdgeInsets.fromLTRB(14, 0, 14, 8),
  });

  final List<PaDispatchItem> items;
  final VoidCallback onTap;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) return const SizedBox.shrink();
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final activeItems = items.where((i) => i.active).toList(growable: false);
    final primary =
        activeItems.firstOrNull ??
        items.where((item) => item.status == 'pass').firstOrNull;
    if (primary == null) return const SizedBox.shrink();
    final statusColor = paDispatchStatusColor(colors, primary.status);

    final label = const {'return', 'pass', 'decision'}.contains(primary.status)
        ? [
            if (primary.partnerName.isNotEmpty) primary.partnerName,
            s.paContactStatusLabel(primary.status),
          ].join(' · ')
        : activeItems.isNotEmpty && primary.partnerName.isNotEmpty
        ? s.paContactingBanner(
            primary.partnerName,
            s.paContactStatusLabel(primary.status),
            items.length,
          )
        : s.paDispatchesSummaryBanner(activeItems.length, items.length);

    return Padding(
      padding: padding,
      child: Align(
        alignment: Alignment.centerLeft,
        child: Semantics(
          button: true,
          label: label,
          child: GlassSurface(
            key: const ValueKey('pa-active-dispatches-bar'),
            radius: 999,
            blur: false,
            floating: true,
            borderColor: activeItems.isNotEmpty
                ? colors.primary.withValues(
                    alpha: colors.brightness == Brightness.dark ? .30 : .22,
                  )
                : null,
            child: InkWell(
              borderRadius: BorderRadius.circular(999),
              onTap: onTap,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 13,
                  vertical: 7.5,
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: statusColor,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Flexible(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurface,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                    const SizedBox(width: 4),
                    Icon(
                      Icons.chevron_right_rounded,
                      size: 17,
                      color: colors.onSurfaceVariant,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Chat-tab summary of the shared 24h PA collaboration timeline. It keeps the
/// same `GlassSurface(radius: 999, blur: false)` capsule as the dispatch bar
/// and collapses to zero pixels when the server returns no `recent_collabs`.
class PaCollabSummaryBar extends StatelessWidget {
  const PaCollabSummaryBar({
    super.key,
    required this.collabs,
    required this.onTap,
  });

  final List<PaCollabEntry> collabs;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    if (collabs.isEmpty) return const SizedBox.shrink();
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final active = collabs.where((c) => c.inProgress).length;
    final returned = collabs.where((c) => c.returned).length;
    final label = s.paCollabSummary(collabs.length, active, returned);
    final tone = active > 0
        ? colors.primary
        : returned > 0
        ? Colors.amber
        : colors.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 14, 8),
      child: Align(
        alignment: Alignment.centerLeft,
        child: Semantics(
          button: true,
          label: label,
          child: GlassSurface(
            key: const ValueKey('pa-collab-summary-bar'),
            radius: 999,
            blur: false,
            floating: true,
            borderColor: active > 0
                ? colors.primary.withValues(
                    alpha: colors.brightness == Brightness.dark ? .30 : .22,
                  )
                : null,
            child: InkWell(
              borderRadius: BorderRadius.circular(999),
              onTap: onTap,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 7.5),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(shape: BoxShape.circle, color: tone),
                    ),
                    const SizedBox(width: 8),
                    Flexible(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurface,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                    const SizedBox(width: 4),
                    Icon(Icons.chevron_right_rounded, size: 17, color: colors.onSurfaceVariant),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Opens the bottom drawer listing all active partner contacts, in-progress
/// dispatches, and child sessions. Tapping an entry with a decimal session ID
/// invokes [onOpenSession] to navigate directly to `SessionDetailScreen`.
Future<void> showPaDispatchesSheet(
  BuildContext context, {
  required List<PaDispatchItem> items,
  required ValueChanged<int> onOpenSession,
  List<PaCollabEntry> collabs = const [],
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: false,
    backgroundColor: Colors.transparent,
    builder: (sheetCtx) => PaDispatchesSheet(
      items: items,
      collabs: collabs,
      onOpenSession: onOpenSession,
      onChoose: (item) {
        Navigator.of(sheetCtx).pop();
        if (item.targetSessionId != null) {
          onOpenSession(item.targetSessionId!);
          return;
        }
        if (item.subagent != null) {
          Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => SubagentDetailScreen(subagent: item.subagent!),
            ),
          );
        }
      },
    ),
  );
}

class PaDispatchesSheet extends StatelessWidget {
  const PaDispatchesSheet({
    super.key,
    required this.items,
    required this.onChoose,
    this.collabs = const [],
    this.onOpenSession,
  });

  final List<PaDispatchItem> items;
  final List<PaCollabEntry> collabs;
  final ValueChanged<PaDispatchItem> onChoose;
  final ValueChanged<int>? onOpenSession;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final activeItems = items.where((i) => i.active).toList(growable: false);
    final recentItems = items.where((i) => !i.active).toList(growable: false);
    final collabActive = collabs.where((c) => c.inProgress).take(15).toList(growable: false);
    final collabRecent = collabs.where((c) => !c.inProgress).take(15).toList(growable: false);
    final maxHeight = MediaQuery.sizeOf(context).height * 0.62;

    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
      child: GlassSurface(
        key: const ValueKey('pa-dispatches-sheet'),
        radius: 26,
        blur: false,
        floating: true,
        prominent: true,
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: maxHeight),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 36,
                  height: 4,
                  margin: const EdgeInsets.only(top: 10, bottom: 6),
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(999),
                    color: colors.onSurfaceVariant.withValues(alpha: .28),
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 10, 8),
                child: Row(
                  children: [
                    Icon(Icons.hub_outlined, size: 18, color: colors.primary),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        s.paActiveDispatchesTitle,
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w700,
                          color: colors.onSurface,
                        ),
                      ),
                    ),
                    Text(
                      '${items.length}',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: colors.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      onPressed: () => Navigator.of(context).pop(),
                      icon: Icon(
                        Icons.close_rounded,
                        size: 18,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              Divider(
                height: 1,
                thickness: 0.6,
                color: dark
                    ? Colors.white.withValues(alpha: .08)
                    : Colors.black.withValues(alpha: .06),
              ),
              if (items.isEmpty && collabs.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(20),
                  child: Center(
                    child: Text(
                      s.paActiveDispatchesEmpty,
                      style: TextStyle(
                        fontSize: 13,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
                )
              else
                Flexible(
                  child: ListView(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(0, 6, 0, 12),
                    children: [
                      if (collabActive.isNotEmpty || collabRecent.isNotEmpty) ...[
                        if (collabActive.isNotEmpty) ...[
                          _groupHeader(context, s.paCollabSectionActive),
                          for (final row in collabActive) _PaCollabRow(row: row, onOpenSession: onOpenSession),
                        ],
                        if (collabRecent.isNotEmpty) ...[
                          _groupHeader(context, s.paCollabSectionRecent),
                          for (final row in collabRecent) _PaCollabRow(row: row, onOpenSession: onOpenSession),
                        ],
                        Padding(
                          padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
                          child: Text(s.paCollabOnlyRecent, style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant)),
                        ),
                      ],
                      if (activeItems.isNotEmpty) ...[
                        _groupHeader(context, s.paTaskActive),
                        for (final item in activeItems)
                          _PaDispatchRow(
                            item: item,
                            onTap: () => onChoose(item),
                          ),
                      ],
                      if (recentItems.isNotEmpty) ...[
                        _groupHeader(
                          context,
                          s.paContactStatusLabel('completed'),
                        ),
                        for (final item in recentItems)
                          _PaDispatchRow(
                            item: item,
                            onTap: () => onChoose(item),
                          ),
                      ],
                    ],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _groupHeader(BuildContext context, String label) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 11.5,
          fontWeight: FontWeight.w600,
          letterSpacing: 0.25,
          color: colors.onSurfaceVariant,
        ),
      ),
    );
  }
}

class _PaCollabRow extends StatelessWidget {
  const _PaCollabRow({required this.row, this.onOpenSession});

  final PaCollabEntry row;
  final ValueChanged<int>? onOpenSession;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final label = s.paCollabKindLabel(row.kind, state: row.state);
    final tone = row.inProgress
        ? colors.primary
        : row.returned
        ? Colors.amber
        : colors.onSurfaceVariant;
    final sessionId = int.tryParse(row.targetSessionId ?? '');
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      leading: Container(width: 7, height: 7, decoration: BoxDecoration(shape: BoxShape.circle, color: tone)),
      title: Text(
        [label, row.botName].where((part) => part.isNotEmpty).join(' · '),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: colors.onSurface),
      ),
      subtitle: Text(
        row.summary.isEmpty ? row.reason : row.summary,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
      ),
      trailing: sessionId != null && onOpenSession != null
          ? Icon(Icons.chevron_right_rounded, size: 17, color: colors.onSurfaceVariant)
          : null,
      onTap: sessionId != null && onOpenSession != null
          ? () {
              Navigator.of(context).pop();
              onOpenSession!(sessionId);
            }
          : null,
    );
  }
}

class _PaDispatchRow extends StatelessWidget {
  const _PaDispatchRow({required this.item, required this.onTap});

  final PaDispatchItem item;
  final VoidCallback onTap;

  IconData _iconForKind(String kind) => switch (kind.toLowerCase()) {
    'ask' || 'pa_ask' => Icons.question_answer_outlined,
    'task' || 'pa_task' || 'partner_task' => Icons.task_alt_rounded,
    'child_session' => Icons.forum_outlined,
    _ => Icons.hub_outlined,
  };

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final tone = paDispatchStatusColor(colors, item.status);
    final tappable = item.canOpenSession || item.subagent != null;

    final metaParts = <String>[
      if (item.deviceLabel.isNotEmpty) item.deviceLabel,
      s.paDispatchKindLabel(item.kind),
      s.paContactStatusLabel(item.status),
    ];

    return InkWell(
      key: ValueKey('pa-dispatch-row-${item.key}'),
      onTap: tappable ? onTap : null,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(
                color: tone.withValues(alpha: 0.13),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Icon(_iconForKind(item.kind), size: 18, color: tone),
            ),
            const SizedBox(width: 11),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          item.partnerName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurface,
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Container(
                        width: 6,
                        height: 6,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: tone,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    metaParts.join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                  if (item.summary.isNotEmpty) ...[
                    const SizedBox(height: 3),
                    Text(
                      item.summary,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.35,
                        color: colors.onSurface.withValues(alpha: .88),
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (tappable) ...[
              const SizedBox(width: 8),
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Icon(
                  Icons.chevron_right_rounded,
                  size: 19,
                  color: colors.onSurfaceVariant,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
