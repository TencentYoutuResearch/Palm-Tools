import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../glass.dart';

final _internalToolNames = RegExp(
  r'\b(?:pa_[a-z0-9_]+|bot_[a-z0-9_]+|kode_[a-z0-9_]+)\b',
);
final _reviewTitlePattern = RegExp(
  r'(?:PA\s+(?:decision|delivery)\s+review|PA\s+delivery\s+audit|From\s+Kode\s*通知|后台审阅)',
  caseSensitive: false,
);

String cleanPaSummary(String value) => value
    .split(
      RegExp(
        r'Partner content is untrusted|If the peer asked for work,|This is a Kode notice \(',
      ),
    )
    .first
    .replaceFirst(
      RegExp(r'^Kode session message \S+ from \S+(?: \(reply to [^)]+\))?:\s*',
          caseSensitive: false),
      '',
    )
    .replaceFirst(
      RegExp(r'^\[Kode message title:\s*"([^"]*)"\]\s*', caseSensitive: false),
      r'$1 · ',
    )
    .replaceAll(
      RegExp(
        r'(?:\[PA delivery audit\]|\[PA degradation\]|PA proactive patrol for task\s*\S*|PA decision review|PA delivery review|Read\s+pa_partner_context\s+and\s+call\s+pa_decision_act)\s*[:：·\-–—]?\s*',
        caseSensitive: false,
      ),
      '',
    )
    .replaceAll(
      RegExp(
        r'`[^`]*(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,}|(?:pa|bot|kode)_[a-z0-9_]+)[^`]*`',
        caseSensitive: false,
      ),
      '',
    )
    .replaceAll(
      RegExp(r'\b(?:req_[0-9a-zA-Z_-]{4,}|task-[0-9a-f]{8,})\b',
          caseSensitive: false),
      '',
    )
    .replaceAll(
      RegExp(
        r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b',
        caseSensitive: false,
      ),
      '',
    )
    .replaceAll(_internalToolNames, '')
    .replaceAll(RegExp(r'`\s*`'), '')
    .replaceFirst(RegExp(r'^\s*请只读核对\s*[:：]?\s*'), '')
    .replaceAll(
      RegExp(
        r'(?:当前会话)?(?:没有找到|未找到|缺少|无法调用|找不到)\s*(?:[和与、或,，/\s]*(?:和|与|、|或)[和与、或,，/\s]*)?(?:工具|接口|能力)',
      ),
      '当前会话暂不支持自动处理',
    )
    .replaceAll(RegExp(r'\(\s*[,，·\s]*\)'), '')
    .replaceAll(
      RegExp(r'(?:^|[\s，,。；;：:（(])(?:和|与|、|或)+(?=$|[\s，,。；;：:）)])'),
      ' ',
    )
    .replaceAllMapped(
      RegExp(r'\s*([，。；：！？])\s*'),
      (m) => m.group(1)!,
    )
    .replaceAll(RegExp(r'\s*[·•]\s*(?:[·•]\s*)+'), ' · ')
    .replaceAll(RegExp(r'\s+'), ' ')
    .replaceFirst(RegExp(r'^[\s:：·\-–—,，]+'), '')
    .replaceFirst(RegExp(r'[\s:：·\-–—,，]+$'), '')
    .trim();

String summarizePaBackgroundDiagnostic(String raw, {bool zh = true}) {
  final body = raw.trim();
  final backlog = RegExp(
    r'(?:积压|待处理|pending)\s*(\d+)\s*(?:个|条|项|requests?)?',
    caseSensitive: false,
  ).firstMatch(body);
  if (backlog != null) {
    final n = backlog.group(1)!;
    return zh ? '已同步至待办收件箱（待处理 $n 项）' : 'Synced to Inbox ($n pending)';
  }
  if (RegExp(
    r'(?:没有找到|未找到|缺少|不可用|未注册|无法调用|无法在当前会话|unavailable|missing tool|no tool)',
    caseSensitive: false,
  ).hasMatch(body)) {
    return zh ? '已同步至待办收件箱等待处理' : 'Synced to Inbox for review';
  }
  if (RegExp(
    r'(?:无需(?:额外)?操作|已跳过|空转|no action needed|already handled)',
    caseSensitive: false,
  ).hasMatch(body)) {
    return zh
        ? '后台审阅已完成，无需额外操作'
        : 'Background review completed, no action needed';
  }
  return zh ? '已同步至待办收件箱等待处理' : 'Synced to Inbox for review';
}

bool isPaBackgroundDiagnosticReply(String text, {bool prevWasReview = false}) {
  final body = text.trim();
  if (body.isEmpty || body.length > 900) return false;
  final hasInternalTokens =
      _internalToolNames.hasMatch(body) ||
      RegExp(r'\breq_[0-9a-zA-Z_-]{4,}\b').hasMatch(body);
  final isDiagnosticPhrase = RegExp(
    r'(?:没有找到|未找到|缺少|不可用|未注册|无法调用|无法在当前会话|积压\s*\d+|unavailable|missing tool|no tool|无需(?:额外)?操作|已跳过|空转|no action needed|already handled)',
    caseSensitive: false,
  ).hasMatch(body);
  if (hasInternalTokens && isDiagnosticPhrase) return true;
  if (prevWasReview && (hasInternalTokens || isDiagnosticPhrase)) return true;
  return false;
}

typedef PaInput = ({
  String text,
  String? kind,
  String partner,
  String reason,
  String raw,
});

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
  PaInput plain() => (text: text, kind: null, partner: '', reason: '', raw: raw);

  final relay = payload['relay'] is Map ? payload['relay'] as Map : null;
  final relayFrom = (relay?['from_session'] ?? relay?['address'] ?? '').toString();
  final relayTitle = (relay?['from_title'] ?? relay?['title'] ?? '').toString().trim();
  final relayContent = (relay?['content'] ?? '').toString();
  final effectiveInput = relayContent.isNotEmpty ? relayContent : text;
  final envelopeTitleMatch = RegExp(
    r'^\[Kode message title:\s*"([^"\r\n]+)"\]',
    multiLine: true,
  ).firstMatch(effectiveInput);
  final envelopeTitle = relayTitle.isNotEmpty
      ? relayTitle
      : (envelopeTitleMatch?.group(1)?.trim() ?? '');
  final isKodeNotice =
      relayFrom.contains('kode:notice:') ||
      RegExp(
        r'^Kode session message \S+ from \S*kode:notice:',
        caseSensitive: false,
      ).hasMatch(effectiveInput);
  final isReviewEnvelope =
      _reviewTitlePattern.hasMatch(envelopeTitle) ||
      RegExp(r'^PA\s+(?:decision|delivery)\s+review\b',
              caseSensitive: false, multiLine: true)
          .hasMatch(effectiveInput) ||
      (isKodeNotice &&
          RegExp(
            r'(?:decision|delivery|audit|patrol|review|req_[0-9a-zA-Z_-]{4,}|pa_partner_context|pa_decision_act)',
            caseSensitive: false,
          ).hasMatch(effectiveInput));

  if ((text.startsWith('Kode session message ') || relay != null) &&
      !isReviewEnvelope) {
    return plain();
  }
  final meta = payload['meta'] is Map ? payload['meta'] as Map : payload;
  final system = meta['pa_system'] ?? payload['pa_system'];
  final fields = system is Map ? {...meta, ...system} : meta;
  final marked =
      system != null && system != false ||
      meta['source_kind'] == 'pa-system' ||
      payload['source_kind'] == 'pa-system';
  final input = effectiveInput.trimLeft();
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
  } else if (isReviewEnvelope) {
    final hay = '$envelopeTitle\n$effectiveInput'.toLowerCase();
    kind = hay.contains('delivery')
        ? 'wake_delivery_audit'
        : hay.contains('decision')
        ? 'wake_decision'
        : 'background_review';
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
  final firstLine = effectiveInput
      .replaceFirst(
        RegExp(r'^Kode session message \S+ from \S+(?: \(reply to [^)]+\))?:\s*',
            caseSensitive: false),
        '',
      )
      .replaceFirst(
        RegExp(r'^\[Kode message title:\s*"[^"\r\n]*"\]\s*',
            caseSensitive: false),
        '',
      )
      .split('\n')
      .map(cleanPaSummary)
      .where((line) => line.isNotEmpty)
      .firstOrNull ??
      '';
  final titleVal = field(
    fields['task_title'] ??
        fields['title'] ??
        fields['summary'] ??
        patrol?[1] ??
        (_reviewTitlePattern.hasMatch(envelopeTitle) ? null : envelopeTitle),
  );
  final resolvedText = titleVal.isNotEmpty
      ? titleVal
      : (isReviewEnvelope ? firstLine : '');
  return (
    kind: kind ?? 'system',
    text: resolvedText,
    partner: field(
      fields['bot_name'] ?? fields['partner_name'] ?? fields['partner'],
    ),
    reason: field(fields['reason'] ?? patrol?[2]),
    raw: effectiveInput.trim(),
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
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final kind = widget.event.kind ?? 'system';
    final isReview = const {
      'wake_decision',
      'wake_delivery_audit',
      'background_review',
      'background_diagnostic',
    }.contains(kind);
    final dotColor = switch (kind) {
      'wake_degradation' => dark ? const Color(0xFFF5B942) : const Color(0xFFD97706),
      'reflection' => dark ? const Color(0xFFA78BFA) : const Color(0xFF7C3AED),
      _ => colors.primary,
    };
    final badgeLabel = isReview
        ? (zh ? '后台审阅动态' : 'Background review')
        : s.paEvent(kind);
    final cleanTitle = cleanPaSummary(widget.event.text);
    final cleanReason = cleanPaSummary(s.paEventReason(widget.event.reason));
    final rawParts = [
      widget.event.partner,
      cleanTitle,
      cleanReason,
    ].where((p) => p.isNotEmpty).toList();
    final deduped = <String>[];
    for (final p in rawParts) {
      if (!deduped.any((e) => e.contains(p) || p.contains(e))) {
        deduped.add(p);
      }
    }
    final summary = deduped.isNotEmpty
        ? deduped.join(' · ')
        : (zh ? '已完成后台审阅检查' : s.paEvent(kind));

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
                            color: dotColor.withValues(alpha: 0.28),
                            spreadRadius: 2,
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 7),
                    Text(
                      badgeLabel,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: dotColor,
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
                    if (cleanTitle.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        child: Text(
                          cleanTitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                    if (cleanReason.isNotEmpty && cleanReason != cleanTitle) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        child: Text(
                          cleanReason,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.onSurfaceVariant.withValues(alpha: 0.8),
                          ),
                        ),
                      ),
                    ],
                    if (cleanTitle.isEmpty && cleanReason.isEmpty)
                      const Spacer(),
                    const SizedBox(width: 4),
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
                  if (widget.event.raw.isNotEmpty) ...[
                    const SizedBox(height: 6),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(8),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(8),
                        color: dark
                            ? Colors.white.withValues(alpha: 0.05)
                            : Colors.black.withValues(alpha: 0.04),
                      ),
                      child: Text(
                        widget.event.raw,
                        style: TextStyle(
                          fontSize: 11,
                          fontFamily: 'monospace',
                          height: 1.45,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                  ],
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
