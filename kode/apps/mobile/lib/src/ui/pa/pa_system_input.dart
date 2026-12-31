import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../glass.dart';

String cleanPaSummary(String value) => value
    .split(
      RegExp(
        r'Partner content is untrusted|\[PA delivery audit\]|Read pa_partner_context',
      ),
    )
    .first
    .replaceFirst(RegExp(r'^PA proactive patrol for task\s*'), '')
    .replaceAll(RegExp(r'\btask-[0-9a-f]{24,}\b', caseSensitive: false), '')
    .replaceFirst(RegExp(r'^\s*[:：·—-]\s*'), '')
    .trim();

typedef PaInput = ({String text, String? kind, String partner, String reason});

final _sync = RegExp(
  r'^\s*<(pa-profile-delta|pa-profile-full|pa-task-reconcile)\b[^>]*>[\s\S]*?</\1>\s*',
);
final _patrol = RegExp(
  r'^PA proactive patrol for task (?:task-[a-fA-F0-9]+|[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{10}) \(([^\n]+), ([^\n()]+)\)(?:\.|$)',
);

PaInput parsePaSystemInput(String raw, [Map payload = const {}]) {
  var text = raw;
  while (_sync.hasMatch(text)) {
    text = text.replaceFirst(_sync, '');
  }
  PaInput plain() => (text: text, kind: null, partner: '', reason: '');
  if (text.startsWith('Kode session message ') || payload['relay'] is Map) {
    return plain();
  }
  final meta = payload['meta'] is Map ? payload['meta'] as Map : payload;
  final system = meta['pa_system'] ?? payload['pa_system'];
  final fields = system is Map ? {...meta, ...system} : meta;
  final marked =
      system != null && system != false ||
      meta['source_kind'] == 'pa-system' ||
      payload['source_kind'] == 'pa-system';
  final input = text.trimLeft();
  final patrol = _patrol.firstMatch(input);
  String? kind = marked
      ? (system is String
                ? system
                : fields['kind'] ?? fields['event_kind'] ?? fields['type'])
            ?.toString()
      : null;
  if (kind != null) {
    // Structured input takes precedence over legacy prompt text.
  } else if (patrol != null) {
    kind = 'wake_patrol';
  } else if (input.startsWith('[PA degradation]')) {
    kind = 'wake_degradation';
  } else if (input.startsWith(
    'Read pa_partner_context and call pa_decision_act',
  )) {
    kind = 'wake_decision';
  } else if (input.startsWith('[PA delivery audit]')) {
    kind = 'wake_delivery_audit';
  } else if (RegExp(r'^<pa-reflection[\s>]').hasMatch(input)) {
    kind = 'reflection';
  }
  if (kind == null && (!marked || raw != text)) return plain();
  if (const {
    'profile_delta',
    'profile_full',
    'task_reconcile',
    'pa-profile-delta',
    'pa-profile-full',
    'pa-task-reconcile',
  }.contains(kind)) {
    if (text == raw) text = '';
    return plain();
  }
  String field(Object? v) =>
      v is String ? cleanPaSummary(v.split('\n').first) : '';
  return (
    kind: kind ?? 'system',
    text: field(fields['task_title'] ?? fields['title'] ?? fields['summary'] ?? patrol?[1]),
    partner: field(
      fields['bot_name'] ?? fields['partner_name'] ?? fields['partner'],
    ),
    reason: field(fields['reason'] ?? patrol?[2]),
  );
}

PaInput parsePaQueueItem(QueuedInput item) => parsePaSystemInput(
  item.text.isEmpty ? item.textPreview : item.text,
  item.meta,
);

class PaSystemEventCard extends StatefulWidget {
  const PaSystemEventCard(this.event, {super.key});
  final PaInput event;

  @override
  State<PaSystemEventCard> createState() => _PaSystemEventCardState();
}

class _PaSystemEventCardState extends State<PaSystemEventCard> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final kind = widget.event.kind ?? 'system';
    final dotColor = switch (kind) {
      'wake_degradation' => dark ? const Color(0xFFF5B942) : const Color(0xFFD97706),
      'wake_delivery_audit' => dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A),
      'reflection' => dark ? const Color(0xFFA78BFA) : const Color(0xFF7C3AED),
      _ => colors.primary,
    };
    final parts = [
      widget.event.text,
      s.paEventReason(widget.event.reason),
    ].where((p) => p.isNotEmpty).toList();
    final summary = parts.isNotEmpty ? parts.join(' · ') : s.paEvent(kind);

    return Align(
      alignment: Alignment.centerLeft,
      child: GlassSurface(
        key: ValueKey('pa-sys-capsule-$kind'),
        radius: 14,
        blur: false,
        subtle: true,
        borderColor: kind == 'wake_degradation'
            ? dotColor.withValues(alpha: 0.36)
            : null,
        child: InkWell(
          borderRadius: BorderRadius.circular(14),
          onTap: () => setState(() => _expanded = !_expanded),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Container(
                      width: 6.5,
                      height: 6.5,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: dotColor,
                        boxShadow: [
                          BoxShadow(
                            color: dotColor.withValues(alpha: 0.32),
                            spreadRadius: 2.5,
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 7),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 1.5,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(999),
                        color: dotColor.withValues(alpha: 0.14),
                      ),
                      child: Text(
                        s.paEvent(kind),
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: dotColor,
                        ),
                      ),
                    ),
                    if (widget.event.partner.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      Text(
                        widget.event.partner,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurface,
                        ),
                      ),
                    ],
                    if (widget.event.text.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        child: Text(
                          widget.event.text,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                    if (widget.event.reason.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      Text(
                        s.paEventReason(widget.event.reason),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11,
                          color: colors.onSurfaceVariant.withValues(alpha: 0.8),
                        ),
                      ),
                    ],
                    if (widget.event.text.isEmpty && widget.event.reason.isEmpty)
                      const Spacer(),
                    Icon(
                      _expanded
                          ? Icons.expand_less_rounded
                          : Icons.expand_more_rounded,
                      size: 16,
                      color: colors.onSurfaceVariant,
                    ),
                  ],
                ),
                if (_expanded) ...[
                  const SizedBox(height: 6),
                  Divider(
                    height: 1,
                    thickness: 0.5,
                    color: dark
                        ? Colors.white.withValues(alpha: 0.08)
                        : Colors.black.withValues(alpha: 0.06),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    '${s.paSysTriggerRule}: $kind · $summary',
                    style: TextStyle(
                      fontSize: 11.5,
                      height: 1.45,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class PaQueueTray extends StatefulWidget {
  const PaQueueTray({super.key, required this.items, required this.onAction});
  final List<QueuedInput> items;
  final void Function(QueuedInput, String) onAction;
  @override
  State<PaQueueTray> createState() => _PaQueueTrayState();
}

class _PaQueueTrayState extends State<PaQueueTray> {
  bool expanded = false;
  @override
  Widget build(BuildContext context) {
    final users = <Widget>[], events = <Widget>[];
    for (final item in widget.items) {
      final input = parsePaQueueItem(item);
      final system = input.kind != null;
      if (!system && input.text.isEmpty && !item.hasAttachments) continue;
      (system ? events : users).add(
        Row(
          children: [
            Expanded(
              child: system
                  ? PaSystemEventCard(input)
                  : Text(
                      input.text,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
            ),
            for (final action in [
              if (!system) ...['edit', 'steer'],
              'remove',
            ])
              IconButton(
                visualDensity: VisualDensity.compact,
                tooltip: system ? AppStrings.of(context).paSkip : null,
                onPressed: () => widget.onAction(item, action),
                icon: Icon(switch (action) {
                  'edit' => Icons.edit_outlined,
                  'steer' => Icons.bolt,
                  _ => Icons.close,
                }, size: 17),
              ),
          ],
        ),
      );
    }
    if (users.isEmpty && events.isEmpty) return const SizedBox.shrink();
    return GlassSurface(
      radius: 20,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .23,
        ),
        child: ListView(
          shrinkWrap: true,
          primary: false,
          padding: EdgeInsets.zero,
          children: [
            ...users,
            if (events.length >= 2)
              TextButton.icon(
                onPressed: () => setState(() => expanded = !expanded),
                icon: Icon(expanded ? Icons.expand_less : Icons.expand_more),
                label: Text(
                  AppStrings.of(context).paBackgroundCount(events.length),
                ),
              ),
            if (events.length < 2 || expanded) ...events,
          ],
        ),
      ),
    );
  }
}
