/// Active partner contacts, in-flight dispatches, and child-session drawer
/// for the PA Unified Hub (`对话`, `任务`, and `伙伴` tabs).
///
/// Structurally aligned with `session_subagents_sheet.dart` and strictly keeps
/// `blur: false` to stay within the mobile thermal blur budget.
library;

import 'package:flutter/material.dart';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../state/providers.dart';
import 'pa_session_link.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../protocol/protocol.dart';
import '../glass.dart';
import '../bots/bot_avatar.dart';
import 'pa_system_input.dart';
import '../sessions/session_subagents_sheet.dart';
import '../theme.dart';

/// Unified row representing an active partner contact, a partner task, or a
/// PA child session / CLI subagent.
class PaDispatchItem {
  final String key;
  final String partnerName;
  final String? botId;
  final String? deviceId;
  final String deviceLabel;
  final String
  kind; // 'ask' | 'task' | 'pa_ask' | 'pa_task' | 'child_session' | 'partner_task' | 'subagent'
  final String status;
  final String summary;
  final String? sessionTitle;
  final String? liveSubstatus;
  final bool isBlocked;
  final String? requestedCwd;
  final int? targetSessionId;
  final SubagentDto? subagent;
  final int updatedAtMs;
  final bool isContact;

  const PaDispatchItem({
    required this.key,
    required this.partnerName,
    this.botId,
    this.deviceId,
    required this.deviceLabel,
    required this.kind,
    required this.status,
    required this.summary,
    this.sessionTitle,
    this.liveSubstatus,
    this.isBlocked = false,
    this.requestedCwd,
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
  bool zh = true,
  int? nowMs,
}) {
  final items = <PaDispatchItem>[];
  final seenKeys = <String>{};
  final seenSessions = <(String, int)>{};

  // 1. Active partner contacts from devices[].active_contacts (highest priority)
  for (final device in devices) {
    for (final contact in device.activeContacts) {
      final sessionNum =
          resolvePaSession(sessions, contact.targetSessionUuid, contact.targetSessionId) ??
          resolvePaSession(sessions, null, contact.messagingSessionId);
      final dedupKey = contact.dispatchId.isNotEmpty
          ? 'contact:${contact.dispatchId}'
          : 'contact:${device.deviceId}:${contact.botId}:${contact.summary}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sessionNum != null) seenSessions.add((device.deviceId, sessionNum));
      final readableTitle = contact.displayTitle.isNotEmpty
          ? contact.displayTitle
          : cleanPaSummary(contact.summary);
      final live = contact.liveSubstatus(zh: zh, nowMs: nowMs);
      final blocked = contact.requestedCwd != null ||
          contact.asked != null ||
          contact.waitingForSomeone != null ||
          contact.status == 'needs_user' ||
          contact.status == 'decision';
      items.add(
        PaDispatchItem(
          key: dedupKey,
          botId: contact.botId,
          deviceId: device.deviceId,
          partnerName: contact.botName.isNotEmpty
              ? contact.botName
              : contact.botId,
          deviceLabel: device.displayName,
          kind: contact.mode.isNotEmpty ? contact.mode : 'task',
          status: contact.status,
          summary: readableTitle,
          sessionTitle: contact.sessionTitle,
          liveSubstatus: live,
          isBlocked: blocked,
          requestedCwd: contact.requestedCwd,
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
          !const {'return', 'pass', 'decision', 'needs_user'}.contains(task.status)) {
        continue;
      }
      final sessionNum =
          resolvePaSession(sessions, task.sessionUuid, task.sessionId) ??
          resolvePaSession(sessions, null, task.messagingSessionId);
      if (sessionNum != null &&
          seenSessions.contains((device.deviceId, sessionNum))) {
        continue;
      }
      final dedupKey = task.taskId != null
          ? 'task:${task.taskId}'
          : 'task:${device.deviceId}:${task.label}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sessionNum != null) seenSessions.add((device.deviceId, sessionNum));
      final readableTitle = task.displayTitle.isNotEmpty
          ? task.displayTitle
          : cleanPaSummary(task.label);
      final live = task.liveSubstatus(zh: zh, nowMs: nowMs);
      final blocked = task.requestedCwd != null ||
          task.asked != null ||
          task.waitingForSomeone != null ||
          task.status == 'needs_user' ||
          task.status == 'decision';
      items.add(
        PaDispatchItem(
          key: dedupKey,
          botId: task.botId,
          deviceId: device.deviceId,
          partnerName: task.botName ?? readableTitle,
          deviceLabel: device.displayName,
          kind: task.kind ?? 'partner_task',
          status: task.status ?? 'in_progress',
          summary: task.botName != null ? readableTitle : '',
          sessionTitle: task.sessionTitle,
          liveSubstatus: live,
          isBlocked: blocked,
          requestedCwd: task.requestedCwd,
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
          seenSessions.any((s) => s.$2 == sub.childSessionId)) {
        continue;
      }
      final dedupKey = 'sub:${sub.key}';
      if (!seenKeys.add(dedupKey)) continue;
      if (sub.childSessionId != null) {
        seenSessions.add(('', sub.childSessionId!));
      }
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
                        color: tone,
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

/// Opens the bottom drawer listing all active partner contacts, in-progress
/// dispatches, and child sessions. Tapping an entry with a decimal session ID
/// invokes [onOpenSession] to navigate directly to `SessionDetailScreen`.
Future<void> showPaDispatchesSheet(
  BuildContext context, {
  required List<PaDispatchItem> items,
  required ValueChanged<int> onOpenSession,
  void Function(PaDeviceSummary, PaPartnerSummary)? onPartner,
  List<PaDeviceSummary> devices = const [],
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
      devices: devices,
      onPartner: onPartner,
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

class PaDispatchesSheet extends StatefulWidget {
  const PaDispatchesSheet({
    super.key,
    required this.items,
    required this.onChoose,
    this.devices = const [],
    this.onPartner,
    this.collabs = const [],
    this.onOpenSession,
  });

  final List<PaDispatchItem> items;
  final List<PaCollabEntry> collabs;
  final ValueChanged<PaDispatchItem> onChoose;
  final ValueChanged<int>? onOpenSession;

  final void Function(PaDeviceSummary, PaPartnerSummary)? onPartner;
  final List<PaDeviceSummary> devices;
  @override
  State<PaDispatchesSheet> createState() => _PaDispatchesSheetState();
}

class _PaDispatchesSheetState extends State<PaDispatchesSheet> {
  String? device;
  int? status;
  bool partners = false;
  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final names = {
      for (final d in widget.devices) d.deviceId: d.displayName,
      for (final i in widget.items)
        if (i.deviceId != null) i.deviceId!: i.deviceLabel,
    };
    final roster = [
      for (final d in widget.devices)
        if (device == null || d.deviceId == device)
          for (final p in d.partners) (d, p),
    ];
    final groups = [
      s.paFilterPending,
      s.paCollabSectionActive,
      s.paCollabSectionRecent,
    ];
    final rows = <({int group, int time, Widget child})>[];
    int group(String value, bool active) =>
        const {
          'decision',
          'pending',
          'returned',
          'return',
          'waiting',
          'queued_offline',
          'needs_user',
        }.contains(value)
        ? 0
        : active
        ? 1
        : 2;
    final seen = <String>{};
    final timeline = [...widget.collabs]
      ..sort((a, b) => b.updatedAtMs.compareTo(a.updatedAtMs));
    for (final c in timeline) {
      if (device != null && c.deviceId != device || !seen.add(c.groupKey)) {
        continue;
      }
      rows.add((
        group: group(c.state, c.inProgress),
        time: c.updatedAtMs,
        child: _PaCollabRow(
          key: ValueKey(c.id),
          row: c,
          device: names[c.deviceId],
          onOpenSession: widget.onOpenSession,
        ),
      ));
    }
    for (final item in widget.items) {
      if (device != null && device != item.deviceId ||
          seen.contains(
            item.key.replaceFirst(RegExp(r'^(task|contact):'), ''),
          )) {
        continue;
      }
      rows.add((
        group: group(item.status, item.active),
        time: item.updatedAtMs,
        child: _PaDispatchRow(item: item, onTap: () => widget.onChoose(item)),
      ));
    }
    rows.removeWhere((r) => status != null && r.group != status);
    rows.sort((a, b) => b.time.compareTo(a.time));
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
                      '${partners ? roster.length : rows.length}',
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
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    if (names.length > 1)
                      for (final id in <String?>[null, ...names.keys])
                        ChoiceChip(
                          label: Text(names[id] ?? s.paFilterAll),
                          selected: device == id,
                          onSelected: (_) => setState(() => device = id),
                        ),
                    if (widget.onPartner != null)
                      ChoiceChip(
                        label: Text(s.paTabPartners),
                        selected: partners,
                        onSelected: (value) => setState(() {
                          partners = value;
                          status = null;
                        }),
                      ),
                    for (var i = 0; i < groups.length; i++)
                      FilterChip(
                        label: Text(groups[i]),
                        selected: status == i,
                        onSelected: (v) => setState(() {
                          partners = false;
                          status = v ? i : null;
                        }),
                      ),
                  ],
                ),
              ),
              if (partners)
                Flexible(
                  child: ListView(
                    shrinkWrap: true,
                    children: [
                      if (roster.isEmpty)
                        ListTile(title: Text(s.paPartnersEmpty)),
                      for (final (d, p) in roster)
                        ListTile(
                          leading: BotAvatar(botId: p.botId, size: 32),
                          title: Text(p.name),
                          subtitle: Text(
                            [
                              d.displayName,
                              !d.online
                                  ? s.paDeviceOffline
                                  : p.isBusy
                                  ? s.paTaskActive
                                  : s.paPartnerIdle,
                            ].join(' · '),
                          ),
                          onTap: () {
                            Navigator.of(context).pop();
                            widget.onPartner!(d, p);
                          },
                        ),
                    ],
                  ),
                )
              else if (rows.isEmpty)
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
                      for (var i = 0; i < groups.length; i++)
                        if (rows.any((r) => r.group == i)) ...[
                          _groupHeader(context, groups[i]),
                          for (final row in rows)
                            if (row.group == i) row.child,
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

class _PaCollabRow extends ConsumerStatefulWidget {
  final String? device;
  const _PaCollabRow({
    super.key,
    this.device,
    required this.row,
    this.onOpenSession,
  });

  final PaCollabEntry row;
  final ValueChanged<int>? onOpenSession;

  @override
  ConsumerState<_PaCollabRow> createState() => _PaCollabRowState();
}

class _PaCollabRowState extends ConsumerState<_PaCollabRow> {
  bool expanded = false;
  PaCollabEntry get row => widget.row;
  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final onOpenSession = widget.onOpenSession;
    final label = s.paCollabKindLabel(row.kind, state: row.state);
    final tone = row.inProgress
        ? colors.primary
        : row.returned
        ? Colors.amber
        : colors.onSurfaceVariant;
    final sessionId = resolvePaSession(
      row.targetSessionUuid == null ? const [] : ref.watch(sessionsProvider).valueOrNull ?? const [],
      row.targetSessionUuid,
      row.targetSessionId,
    );
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      leading: row.botId.isNotEmpty
          ? BotAvatar(botId: row.botId, size: 28)
          : Container(
              width: 7,
              height: 7,
              decoration: BoxDecoration(shape: BoxShape.circle, color: tone),
            ),
      title: Text(
        [
          label,
          row.botName,
          widget.device ?? '',
        ].where((part) => part.isNotEmpty).join(' · '),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 12.5,
          fontWeight: FontWeight.w600,
          color: colors.onSurface,
        ),
      ),
      subtitle: GestureDetector(
        onTap: () => setState(() => expanded = !expanded),
        child: Text(
          cleanPaSummary(
            row.reason.startsWith(row.summary) ? row.reason : row.summary,
          ),
          maxLines: expanded ? null : 2,
          overflow: expanded ? TextOverflow.visible : TextOverflow.ellipsis,
          style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
        ),
      ),
      trailing: sessionId != null && onOpenSession != null
          ? Icon(
              Icons.chevron_right_rounded,
              size: 17,
              color: colors.onSurfaceVariant,
            )
          : null,
      onTap: sessionId != null && onOpenSession != null
          ? () {
              Navigator.of(context).pop();
              onOpenSession(sessionId);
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
    final dark = colors.brightness == Brightness.dark;
    final tone = item.isBlocked
        ? (dark ? KillLaColors.warning : KillLaColors.lightWarning)
        : paDispatchStatusColor(colors, item.status);
    final tappable = item.canOpenSession || item.subagent != null;

    final metaParts = <String>[
      if (item.deviceLabel.isNotEmpty) item.deviceLabel,
      s.paDispatchKindLabel(item.kind),
      item.liveSubstatus ?? s.paContactStatusLabel(item.status),
    ];

    return InkWell(
      key: ValueKey('pa-dispatch-row-${item.key}'),
      onTap: tappable ? onTap : null,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (item.botId?.isNotEmpty == true)
              BotAvatar(botId: item.botId!, size: 34)
            else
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
                          item.summary.isNotEmpty
                              ? item.summary
                              : item.partnerName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurface,
                          ),
                        ),
                      ),
                      if (item.liveSubstatus != null) ...[
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 7,
                            vertical: 1.5,
                          ),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(999),
                            color: tone.withValues(alpha: 0.13),
                          ),
                          child: Text(
                            item.liveSubstatus!,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 10.5,
                              fontWeight: FontWeight.w600,
                              color: tone,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ),
                      ] else ...[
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
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    [
                      if (item.summary.isNotEmpty &&
                          item.partnerName.isNotEmpty &&
                          item.partnerName != item.summary)
                        item.partnerName,
                      ...metaParts,
                    ].join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                  if (item.requestedCwd != null &&
                      item.requestedCwd!.isNotEmpty) ...[
                    const SizedBox(height: 3),
                    Text(
                      item.requestedCwd!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: colors.primary,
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
