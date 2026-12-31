/// Mobile Liquid Glass components for PA Stage 4B:
/// - 6 Evolution & Fleet Approval Cards (`PaEvolutionApprovalCard`)
/// - 7-day Trial Status Banner (`TrialStatusBanner`)
/// - L2 -> L1 Habit Promotion Micro-Card (`PaHabitPromotionCard`)
/// - High-craft Incognito Empty State (`PaIncognitoEmptyState`)
/// - Protected Core Files Banner & Habit Rules Ledger
library;

import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../glass.dart';

const _evoKinds = <String>{
  'tune_delegation_role',
  'tune_partner_config',
  'create_partner',
  'equip_partner',
  'archive_partner',
  'evolve_pa_sop',
  'evolve_pa_dod',
};

class PaEvolutionCardData {
  final String id;
  final String kind;
  final String category;
  final bool isL3;
  final String state; // pending | trial | rejected
  final String title;
  final String target;
  final String evidence;
  final String patchPreview;
  final Map<String, dynamic> evo;

  const PaEvolutionCardData({
    required this.id,
    required this.kind,
    required this.category,
    required this.isL3,
    required this.state,
    required this.title,
    required this.target,
    required this.evidence,
    required this.patchPreview,
    required this.evo,
  });
}

PaEvolutionCardData? parsePaEvolutionCard(
  Map raw, {
  String? fallbackId,
  String? fallbackTitle,
  String? fallbackEvidence,
  bool completed = false,
}) {
  final outer = raw['payload'] is Map
      ? Map<String, dynamic>.from(raw['payload'] as Map)
      : Map<String, dynamic>.from(raw);
  final inner = outer['proposal'] is Map
      ? Map<String, dynamic>.from(outer['proposal'] as Map)
      : outer;
  final evo = inner['evolution'] is Map
      ? Map<String, dynamic>.from(inner['evolution'] as Map)
      : (outer['evolution'] is Map
            ? Map<String, dynamic>.from(outer['evolution'] as Map)
            : <String, dynamic>{});

  final rawKind =
      (evo['evolution_action'] ??
              inner['evolution_action'] ??
              outer['evolution_action'] ??
              raw['evolution_action'] ??
              '')
          .toString()
          .trim();
  final category =
      (raw['category'] ?? inner['category'] ?? outer['category'] ?? '')
          .toString()
          .trim();

  var kind = _evoKinds.contains(rawKind) ? rawKind : '';
  if (kind.isEmpty) {
    if (category == 'verification_dod') {
      kind = 'evolve_pa_dod';
    } else if (category == 'delegation_route_revision') {
      kind = 'tune_delegation_role';
    } else if (_evoKinds.contains(category)) {
      kind = category;
    }
  }
  if (kind.isEmpty) return null;

  final risk = (inner['risk'] ?? outer['risk'] ?? raw['risk'] ?? 'medium')
      .toString()
      .toLowerCase();
  final perm = (evo['permission_ceiling'] ?? inner['permission_ceiling'] ?? '')
      .toString()
      .trim();
  final isL3 =
      perm == 'bypassPermissions' ||
      (kind == 'tune_partner_config' && risk == 'high') ||
      (kind == 'create_partner' &&
          (perm == 'bypassPermissions' ||
              (evo['outbound'] is String && evo['outbound'] != 'draft')));

  final statusRaw = (raw['status'] ?? outer['status'] ?? 'pending')
      .toString()
      .toLowerCase();
  final actionTaken = (inner['action_taken'] ?? outer['action_taken'] ?? '')
      .toString()
      .toLowerCase();
  final state = (statusRaw == 'cancelled' || actionTaken == 'ignore_demote')
      ? 'rejected'
      : (completed ||
            statusRaw == 'done' ||
            statusRaw == 'approved' ||
            actionTaken == 'approve_once')
      ? 'trial'
      : 'pending';

  String readStr(dynamic v) => v is String ? v.trim() : '';
  final evidence = [
    readStr(raw['evidence']),
    readStr(fallbackEvidence),
    readStr(raw['detail']),
    readStr(inner['evidence']),
  ].firstWhere((e) => e.isNotEmpty, orElse: () => '');

  final title = [
    readStr(raw['title']),
    readStr(outer['title']),
    readStr(inner['title']),
    readStr(fallbackTitle),
    readStr(evo['name']),
    kind,
  ].firstWhere((e) => e.isNotEmpty, orElse: () => kind);

  final botIds = evo['bot_ids'] is List
      ? (evo['bot_ids'] as List).map((e) => '$e').join(', ')
      : '';
  final target = [
    readStr(evo['role_id']),
    readStr(inner['role_id']),
    readStr(evo['bot_id']),
    botIds,
    readStr(evo['name']),
    readStr(raw['target_device_id']),
  ].where((e) => e.isNotEmpty).join(' · ');

  final patchSummary = readStr(outer['patch_summary']);
  final patchConfig = outer['config'] ?? inner['config'];
  final patchPreview = patchSummary.isNotEmpty
      ? patchSummary
      : (patchConfig != null ? patchConfig.toString() : '');

  return PaEvolutionCardData(
    id: (raw['id'] ?? outer['id'] ?? fallbackId ?? '').toString(),
    kind: kind,
    category: category,
    isL3: isL3,
    state: state,
    title: title,
    target: target,
    evidence: evidence,
    patchPreview: patchPreview,
    evo: evo.isNotEmpty ? evo : inner,
  );
}

Color _semanticToneColor(String kind, bool isL3, String state, bool dark) {
  if (state == 'trial') return dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A);
  if (isL3) return dark ? const Color(0xFFF87171) : const Color(0xFFDC2626);
  return switch (kind) {
    'tune_delegation_role' || 'archive_partner' =>
      dark ? const Color(0xFFF5B942) : const Color(0xFFD97706),
    'create_partner' =>
      dark ? const Color(0xFFA78BFA) : const Color(0xFF7C3AED),
    _ => dark ? const Color(0xFF8AB4F8) : const Color(0xFF3B66F5),
  };
}

IconData _kindIcon(String kind) => switch (kind) {
  'tune_delegation_role' => Icons.show_chart_rounded,
  'tune_partner_config' => Icons.shield_outlined,
  'create_partner' => Icons.person_add_alt_1_outlined,
  'equip_partner' => Icons.handyman_outlined,
  'archive_partner' => Icons.archive_outlined,
  _ => Icons.description_outlined,
};

class PaEvolutionApprovalCard extends StatefulWidget {
  const PaEvolutionApprovalCard({
    super.key,
    required this.card,
    this.revision,
    this.busy = false,
    this.onApprove,
    this.onReject,
    this.onRevert,
    this.onDiscuss,
  });

  final PaEvolutionCardData card;
  final PaRevisionRecord? revision;
  final bool busy;
  final VoidCallback? onApprove;
  final VoidCallback? onReject;
  final ValueChanged<String>? onRevert;
  final VoidCallback? onDiscuss;

  @override
  State<PaEvolutionApprovalCard> createState() =>
      _PaEvolutionApprovalCardState();
}

class _PaEvolutionApprovalCardState extends State<PaEvolutionApprovalCard> {
  bool _l3Checked = false;
  late String _effort;

  @override
  void initState() {
    super.initState();
    _effort = (widget.card.evo['reasoning_effort'] as String?) ?? 'medium';
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final card = widget.card;
    final effectiveState =
        widget.revision != null && widget.revision!.canRevert
        ? 'trial'
        : card.state;
    final tone = _semanticToneColor(card.kind, card.isL3, effectiveState, dark);
    final approveDisabled =
        widget.busy || (card.isL3 && !_l3Checked && effectiveState == 'pending');
    final approveLabel = switch (card.kind) {
      'archive_partner' => s.paEvoApproveArchive,
      _ when card.isL3 => s.paEvoApproveL3,
      _ => s.paEvoApproveTrial,
    };

    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Opacity(
        opacity: effectiveState == 'rejected' ? 0.68 : 1.0,
        child: GlassSurface(
          key: ValueKey('pa-evo-card-${card.id}'),
          radius: 18,
          blur: false,
          borderColor: card.isL3 && effectiveState == 'pending'
              ? tone.withValues(alpha: 0.42)
              : effectiveState == 'trial'
              ? tone.withValues(alpha: 0.36)
              : null,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // 2.5px semantic top accent band
              Container(
                height: 2.5,
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    colors: [tone, tone.withValues(alpha: 0.08)],
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Container(
                          width: 32,
                          height: 32,
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(10),
                            color: tone.withValues(alpha: 0.12),
                            border: Border.all(
                              color: tone.withValues(alpha: 0.28),
                              width: 0.8,
                            ),
                          ),
                          child: Icon(_kindIcon(card.kind), size: 17, color: tone),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                [
                                  if (card.category.isNotEmpty &&
                                      (card.category == 'verification_dod' ||
                                          card.category ==
                                              'delegation_route_revision'))
                                    s.paProposalCategoryLabel(card.category)
                                  else
                                    s.paEvoKindLabel(card.kind),
                                  if (card.target.isNotEmpty) card.target,
                                ].join(' · '),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 11,
                                  color: colors.onSurfaceVariant,
                                ),
                              ),
                              const SizedBox(height: 2),
                              Text(
                                card.title,
                                style: TextStyle(
                                  fontSize: 14,
                                  fontWeight: FontWeight.w600,
                                  height: 1.32,
                                  color: colors.onSurface,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        _MiniTag(text: card.kind, mono: true),
                        _MiniTag(
                          text: switch (effectiveState) {
                            'trial' => s.paEvoTrialBadge,
                            'rejected' => s.paEvoRejectedBadge,
                            _ => card.isL3 ? s.paEvoL3Badge : s.paEvoL2Badge,
                          },
                          color: tone,
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    if (card.patchPreview.isNotEmpty) ...[
                      Text(
                        card.patchPreview,
                        key: ValueKey('pa-proposal-patch-${card.id}'),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 11.5,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(height: 8),
                    ],
                    ..._buildBody(context, s, colors, dark, tone, effectiveState),
                  ],
                ),
              ),
              if (effectiveState == 'trial')
                TrialStatusBanner(
                  revision: widget.revision,
                  busy: widget.busy,
                  onRevert: widget.onRevert,
                )
              else
                Container(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
                  decoration: BoxDecoration(
                    border: Border(
                      top: BorderSide(
                        color: dark
                            ? Colors.white.withValues(alpha: 0.08)
                            : Colors.black.withValues(alpha: 0.06),
                        width: 0.6,
                      ),
                    ),
                  ),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: [
                      if (widget.onDiscuss != null)
                        TextButton(
                          onPressed: widget.busy ? null : widget.onDiscuss,
                          child: Text(s.paActionDiscuss),
                        ),
                      if (effectiveState == 'pending' && widget.onReject != null)
                        TextButton(
                          onPressed: widget.busy ? null : widget.onReject,
                          child: Text(s.memoryReject),
                        ),
                      if (effectiveState == 'pending' &&
                          widget.onApprove != null) ...[
                        const SizedBox(width: 4),
                        FilledButton(
                          key: ValueKey('pa-evo-approve-${card.id}'),
                          style: FilledButton.styleFrom(
                            backgroundColor: card.isL3 ? tone : null,
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 8,
                            ),
                            textStyle: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          onPressed: approveDisabled ? null : widget.onApprove,
                          child: Text(approveLabel),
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

  List<Widget> _buildBody(
    BuildContext context,
    AppStrings s,
    ColorScheme colors,
    bool dark,
    Color tone,
    String effectiveState,
  ) {
    final card = widget.card;
    final evo = card.evo;
    final okColor = dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A);
    final dangerColor = dark ? const Color(0xFFF87171) : const Color(0xFFDC2626);
    final warnColor = dark ? const Color(0xFFF5B942) : const Color(0xFFD97706);

    Widget evidenceBox(String text, {Color? accent}) => Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(10),
        color: accent != null
            ? accent.withValues(alpha: 0.10)
            : colors.surfaceContainerHighest.withValues(alpha: 0.45),
        border: Border.all(
          color: accent != null
              ? accent.withValues(alpha: 0.28)
              : colors.outlineVariant.withValues(alpha: 0.4),
          width: 0.7,
        ),
      ),
      child: Text(
        text,
        style: TextStyle(fontSize: 12, height: 1.45, color: colors.onSurface),
      ),
    );

    if (card.kind == 'tune_delegation_role') {
      final oldRoute =
          (evo['previous_route'] ?? evo['before'] ?? evo['role_id'] ?? card.target)
              .toString();
      final newRoute = [
        evo['profile_id'] ?? evo['agent'] ?? evo['backend_key'],
        evo['model'],
        _effort,
      ].whereType<String>().where((e) => e.isNotEmpty).join(' / ');
      return [
        if (card.evidence.isNotEmpty) ...[
          evidenceBox(card.evidence, accent: warnColor),
          const SizedBox(height: 8),
        ],
        _RouteDiffBox(
          oldLabel: s.paEvoCurrentRoute,
          oldValue: oldRoute.isEmpty ? '—' : oldRoute,
          newLabel: s.paEvoTargetRoute,
          newValue: newRoute.isEmpty ? s.paEvoRecommended : newRoute,
          accent: okColor,
        ),
        if (effectiveState == 'pending') ...[
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: Text(
                  s.paEvoTweakEffort,
                  style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
                ),
              ),
              for (final opt in const ['low', 'medium', 'high'])
                Padding(
                  padding: const EdgeInsets.only(left: 4),
                  child: ChoiceChip(
                    label: Text(opt, style: const TextStyle(fontSize: 11)),
                    selected: _effort == opt,
                    visualDensity: VisualDensity.compact,
                    onSelected: (_) => setState(() => _effort = opt),
                  ),
                ),
            ],
          ),
        ],
      ];
    }

    if (card.kind == 'tune_partner_config') {
      final oldVal = evo['permission_ceiling'] != null
          ? 'permission_ceiling: ${evo['previous_permission_ceiling'] ?? 'acceptEdits'}'
          : (evo['previous_model'] ?? '—').toString();
      final newVal = evo['permission_ceiling'] != null
          ? 'permission_ceiling: ${evo['permission_ceiling']}'
          : [evo['backend_key'], evo['model'], evo['reasoning_effort']]
                .whereType<String>()
                .where((e) => e.isNotEmpty)
                .join(' / ');
      return [
        if (card.evidence.isNotEmpty) ...[
          evidenceBox(card.evidence),
          const SizedBox(height: 8),
        ],
        _RouteDiffBox(
          oldLabel: s.paEvoBeforeConfig,
          oldValue: oldVal,
          newLabel: s.paEvoAfterConfig,
          newValue: newVal.isEmpty ? '—' : newVal,
          accent: card.isL3 ? dangerColor : tone,
        ),
        if (card.isL3 && effectiveState == 'pending') ...[
          const SizedBox(height: 8),
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(10),
              color: dangerColor.withValues(alpha: 0.10),
              border: Border.all(
                color: dangerColor.withValues(alpha: 0.34),
                width: 0.9,
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(Icons.gpp_maybe_outlined, size: 15, color: dangerColor),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        s.paEvoL3Warning,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: dangerColor,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                InkWell(
                  key: ValueKey('pa-evo-l3-check-${card.id}'),
                  borderRadius: BorderRadius.circular(8),
                  onTap: () => setState(() => _l3Checked = !_l3Checked),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      SizedBox(
                        width: 24,
                        height: 24,
                        child: Checkbox(
                          activeColor: dangerColor,
                          materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          value: _l3Checked,
                          onChanged: (v) => setState(() => _l3Checked = v == true),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Padding(
                          padding: const EdgeInsets.only(top: 2),
                          child: Text(
                            s.paEvoL3CheckText,
                            style: const TextStyle(fontSize: 12, height: 1.4),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ];
    }

    if (card.kind == 'create_partner' || card.kind == 'equip_partner') {
      final isCreate = card.kind == 'create_partner';
      final gap = (evo['gap_reason'] ?? card.evidence).toString().trim();
      final workspaces = ((evo[isCreate ? 'workspaces' : 'add_workspaces'] as List?) ?? const [])
          .map((e) => '$e')
          .toList();
      final skills = ((evo[isCreate ? 'skills' : 'add_skills'] as List?) ?? const [])
          .map((e) => '$e')
          .toList();
      final runtime = [
        evo['backend_key'],
        evo['model'],
        evo['reasoning_effort'],
      ].whereType<String>().where((e) => e.isNotEmpty).join(' / ');
      final schedules = ((evo[isCreate ? 'schedules' : 'upsert_schedules'] as List?) ?? const [])
          .map((e) => e is Map ? (e['name'] ?? e['cron'] ?? '').toString() : '$e')
          .where((e) => e.isNotEmpty)
          .toList();

      return [
        if (gap.isNotEmpty) ...[evidenceBox(gap), const SizedBox(height: 8)],
        if (workspaces.isNotEmpty)
          _KitChipsRow(
            label: s.paEvoWorkspaces,
            items: workspaces.map((w) => isCreate ? w : '+ $w').toList(),
            addTone: !isCreate ? okColor : null,
          ),
        if (skills.isNotEmpty) ...[
          const SizedBox(height: 6),
          _KitChipsRow(
            label: s.paEvoSkills,
            items: skills.map((k) => '+ $k').toList(),
            addTone: okColor,
          ),
        ],
        if (runtime.isNotEmpty) ...[
          const SizedBox(height: 6),
          _KitChipsRow(label: s.paEvoRuntime, items: [runtime]),
        ],
        if (schedules.isNotEmpty) ...[
          const SizedBox(height: 6),
          _KitChipsRow(
            label: s.paEvoCron,
            items: schedules,
            addTone: !isCreate ? okColor : null,
          ),
        ],
      ];
    }

    if (card.kind == 'archive_partner') {
      return [
        if (card.evidence.isNotEmpty) ...[
          evidenceBox(card.evidence),
          const SizedBox(height: 8),
        ],
        evidenceBox(s.paEvoArchivePromise, accent: okColor),
      ];
    }

    // evolve_pa_sop / evolve_pa_dod
    final before = (evo['before'] ?? '').toString().trim();
    final after = (evo['after'] ?? '').toString().trim();
    return [
      if (card.evidence.isNotEmpty) ...[
        evidenceBox(card.evidence),
        const SizedBox(height: 8),
      ],
      if (before.isNotEmpty || after.isNotEmpty)
        Container(
          width: double.infinity,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(10),
            color: colors.surfaceContainerHighest.withValues(alpha: 0.4),
            border: Border.all(
              color: colors.outlineVariant.withValues(alpha: 0.45),
              width: 0.7,
            ),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text(
                      card.kind == 'evolve_pa_dod'
                          ? 'DoD · ${evo['task_type'] ?? evo['rule_id'] ?? 'rule'}'
                          : 'SOP.md',
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w600,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                    Text(
                      s.paEvoDiffProtected,
                      style: TextStyle(
                        fontSize: 10.5,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              if (before.isNotEmpty)
                Container(
                  width: double.infinity,
                  color: dangerColor.withValues(alpha: 0.10),
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                  child: Text(
                    '- $before',
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11.5,
                      color: dangerColor,
                    ),
                  ),
                ),
              if (after.isNotEmpty)
                Container(
                  width: double.infinity,
                  color: okColor.withValues(alpha: 0.10),
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                  child: Text(
                    '+ $after',
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11.5,
                      color: okColor,
                    ),
                  ),
                ),
            ],
          ),
        ),
    ];
  }
}

class TrialStatusBanner extends StatelessWidget {
  const TrialStatusBanner({
    super.key,
    this.revision,
    this.busy = false,
    this.onRevert,
  });

  final PaRevisionRecord? revision;
  final bool busy;
  final ValueChanged<String>? onRevert;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final okColor = dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A);
    final created = revision?.createdAtMs ?? DateTime.now().millisecondsSinceEpoch;
    final elapsedDays =
        (((DateTime.now().millisecondsSinceEpoch - created) / 86400000).floor() + 1)
            .clamp(1, 7);
    final obsRuns = revision?.observedMetrics?.sampleCount ?? 0;

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
      decoration: BoxDecoration(
        color: okColor.withValues(alpha: 0.10),
        border: Border(
          top: BorderSide(color: okColor.withValues(alpha: 0.28), width: 0.6),
        ),
      ),
      child: Row(
        children: [
          Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(shape: BoxShape.circle, color: okColor),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '${s.paEvoTrialMonitoring} · ${s.paEvoTrialDay(elapsedDays)} · ${s.paEvoTrialRuns(obsRuns)}',
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 4),
                ClipRRect(
                  borderRadius: BorderRadius.circular(999),
                  child: LinearProgressIndicator(
                    value: elapsedDays / 7.0,
                    minHeight: 4,
                    color: okColor,
                    backgroundColor: okColor.withValues(alpha: 0.18),
                  ),
                ),
              ],
            ),
          ),
          if (onRevert != null && revision != null && revision!.canRevert) ...[
            const SizedBox(width: 8),
            OutlinedButton(
              onPressed: busy ? null : () => onRevert!(revision!.revisionId),
              style: OutlinedButton.styleFrom(
                visualDensity: VisualDensity.compact,
                padding: const EdgeInsets.symmetric(horizontal: 10),
              ),
              child: Text(s.paEvoRevert, style: const TextStyle(fontSize: 11.5)),
            ),
          ],
        ],
      ),
    );
  }
}

class PaHabitPromotionCard extends StatelessWidget {
  const PaHabitPromotionCard({
    super.key,
    required this.policy,
    this.busy = false,
    this.promoted = false,
    this.onPromote,
    this.onKeepReview,
  });

  final Map policy;
  final bool busy;
  final bool promoted;
  final VoidCallback? onPromote;
  final VoidCallback? onKeepReview;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final p = policy['policy'] is Map ? policy['policy'] as Map : policy;
    final stats = p['stats'] is Map ? p['stats'] as Map : const {};
    final streak = (stats['consecutive'] as num?)?.toInt() ?? 3;
    final rule = (p['trigger_condition'] ?? p['decision_rule'] ?? p['policy_id'] ?? '')
        .toString();
    final accent = promoted
        ? (dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A))
        : colors.primary;

    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: GlassSurface(
        key: ValueKey('pa-promo-card-${p['policy_id'] ?? ''}'),
        radius: 16,
        blur: false,
        borderColor: accent.withValues(alpha: 0.34),
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 30,
                  height: 30,
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(9),
                    color: accent.withValues(alpha: 0.14),
                  ),
                  child: Icon(Icons.auto_awesome_rounded, size: 16, color: accent),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        promoted
                            ? s.paPromoTitleDone
                            : s.paPromoTitle(streak < 1 ? 3 : streak),
                        style: const TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (rule.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          rule,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
            if (!promoted) ...[
              const SizedBox(height: 8),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  if (onKeepReview != null)
                    TextButton(
                      onPressed: busy ? null : onKeepReview,
                      child: Text(s.paPromoKeepL2),
                    ),
                  if (onPromote != null)
                    FilledButton(
                      onPressed: busy ? null : onPromote,
                      style: FilledButton.styleFrom(
                        visualDensity: VisualDensity.compact,
                      ),
                      child: Text(
                        s.paPromoAccept,
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class PaIncognitoEmptyState extends StatelessWidget {
  const PaIncognitoEmptyState({super.key, required this.paName});
  final String paName;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final violet = dark ? const Color(0xFFA78BFA) : const Color(0xFF7C3AED);
    final promises = [
      (Icons.lock_outline_rounded, s.paIncogPromise1Title, s.paIncogPromise1Body),
      (Icons.shield_outlined, s.paIncogPromise2Title, s.paIncogPromise2Body),
      (Icons.delete_outline_rounded, s.paIncogPromise3Title, s.paIncogPromise3Body),
    ];

    return Column(
      key: const ValueKey('pa-incognito-empty-state'),
      children: [
        const SizedBox(height: 20),
        Container(
          width: 60,
          height: 60,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(18),
            color: violet.withValues(alpha: 0.14),
            border: Border.all(color: violet.withValues(alpha: 0.36)),
            boxShadow: [
              BoxShadow(
                color: violet.withValues(alpha: 0.18),
                blurRadius: 22,
                spreadRadius: 2,
              ),
            ],
          ),
          child: Icon(Icons.visibility_off_outlined, size: 26, color: violet),
        ),
        const SizedBox(height: 14),
        Text(
          s.paIncognito,
          style: TextStyle(
            fontSize: 20,
            fontWeight: FontWeight.w700,
            color: colors.onSurface,
          ),
        ),
        const SizedBox(height: 6),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Text(
            '$paName · ${s.paIncogSub}',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12.5,
              height: 1.5,
              color: colors.onSurfaceVariant,
            ),
          ),
        ),
        const SizedBox(height: 16),
        for (final (icon, title, body) in promises) ...[
          GlassSurface(
            radius: 14,
            blur: false,
            subtle: true,
            padding: const EdgeInsets.all(12),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(icon, size: 17, color: violet),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: const TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        body,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.4,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
        ],
      ],
    );
  }
}

class _RouteDiffBox extends StatelessWidget {
  const _RouteDiffBox({
    required this.oldLabel,
    required this.oldValue,
    required this.newLabel,
    required this.newValue,
    required this.accent,
  });

  final String oldLabel;
  final String oldValue;
  final String newLabel;
  final String newValue;
  final Color accent;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(10),
        color: colors.surfaceContainerHighest.withValues(alpha: 0.42),
        border: Border.all(
          color: colors.outlineVariant.withValues(alpha: 0.4),
          width: 0.7,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            oldLabel,
            style: TextStyle(fontSize: 10.5, color: colors.onSurfaceVariant),
          ),
          Text(
            oldValue,
            style: TextStyle(
              fontFamily: 'monospace',
              fontSize: 12,
              color: colors.onSurfaceVariant,
              decoration: TextDecoration.lineThrough,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            newLabel,
            style: TextStyle(
              fontSize: 10.5,
              fontWeight: FontWeight.w600,
              color: accent,
            ),
          ),
          Text(
            newValue,
            style: TextStyle(
              fontFamily: 'monospace',
              fontSize: 12,
              fontWeight: FontWeight.w600,
              color: colors.onSurface,
            ),
          ),
        ],
      ),
    );
  }
}

class _KitChipsRow extends StatelessWidget {
  const _KitChipsRow({required this.label, required this.items, this.addTone});
  final String label;
  final List<String> items;
  final Color? addTone;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: TextStyle(
            fontSize: 10.5,
            fontWeight: FontWeight.w600,
            color: colors.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 4),
        Wrap(
          spacing: 5,
          runSpacing: 5,
          children: [
            for (final item in items)
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(6),
                  color: addTone != null
                      ? addTone!.withValues(alpha: 0.12)
                      : colors.surfaceContainerHighest.withValues(alpha: 0.55),
                  border: Border.all(
                    color: addTone != null
                        ? addTone!.withValues(alpha: 0.30)
                        : colors.outlineVariant.withValues(alpha: 0.4),
                    width: 0.6,
                  ),
                ),
                child: Text(
                  item,
                  style: TextStyle(
                    fontSize: 11,
                    color: addTone ?? colors.onSurface,
                    fontWeight: addTone != null ? FontWeight.w600 : FontWeight.w500,
                  ),
                ),
              ),
          ],
        ),
      ],
    );
  }
}

class _MiniTag extends StatelessWidget {
  const _MiniTag({required this.text, this.color, this.mono = false});
  final String text;
  final Color? color;
  final bool mono;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(6),
        color: color != null
            ? color!.withValues(alpha: 0.12)
            : colors.surfaceContainerHighest.withValues(alpha: 0.55),
        border: Border.all(
          color: color != null
              ? color!.withValues(alpha: 0.3)
              : colors.outlineVariant.withValues(alpha: 0.4),
          width: 0.6,
        ),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w600,
          fontFamily: mono ? 'monospace' : null,
          color: color ?? colors.onSurfaceVariant,
        ),
      ),
    );
  }
}
