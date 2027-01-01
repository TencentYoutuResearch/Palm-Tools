/// PA Memory Archive screen (Mobile Glass V2):
/// - 8-slot Taste Cards (editable)
/// - Verification Rules (DoD, editable)
/// - Active Threads
/// - Recent Distilled Episodes (single delete "忘掉这条" & clear all)
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../theme.dart';

class PaMemoryScreen extends ConsumerWidget {
  const PaMemoryScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;

    return GlassScaffold(
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 6, 12, 6),
              child: Row(
                children: [
                  IconButton(
                    key: const ValueKey('pa-memory-back-button'),
                    onPressed: () {
                      if (context.canPop()) {
                        context.pop();
                      } else {
                        context.go('/pa');
                      }
                    },
                    icon: Icon(
                      Icons.chevron_left_rounded,
                      size: 26,
                      color: colors.onSurface,
                    ),
                  ),
                  Expanded(
                    child: Text(
                      s.paTabStandards,
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w700,
                        color: colors.onSurface,
                      ),
                    ),
                  ),
                  IconButton(
                    onPressed: () =>
                        ref.read(paProfileProvider.notifier).refresh(),
                    icon: Icon(
                      Icons.refresh_rounded,
                      size: 19,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
            const Expanded(child: PaMemoryArchiveBody()),
          ],
        ),
      ),
    );
  }
}

/// Embeddable body for PA Memory Archive (used by both `/pa/memory` and the
/// PA Unified Hub `记忆 -> 偏好与标准` sub-tab).
class PaMemoryArchiveBody extends ConsumerStatefulWidget {
  const PaMemoryArchiveBody({super.key});

  @override
  ConsumerState<PaMemoryArchiveBody> createState() =>
      _PaMemoryArchiveBodyState();
}

class _PaMemoryArchiveBodyState extends ConsumerState<PaMemoryArchiveBody> {
  ({String label, Future<void> Function() retry})? _profileConflict;
  bool _retryingConflict = false;
  final Set<String> _revertingRevisionIds = <String>{};

  Future<void> _refreshMemoryArchive() {
    ref.invalidate(paDecisionsProvider);
    return Future.wait([
      ref.read(paProfileProvider.notifier).refresh(),
      ref.read(paRevisionsProvider.notifier).refresh(),
    ]);
  }

  Future<void> _actPolicy(String policyId, String action) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      await api.decidePa({'action': action, 'policy_id': policyId});
      ref.invalidate(paDecisionsProvider);
      ref.invalidate(activityPageProvider);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$error')));
    }
  }

  Future<void> _retryProfileConflict() async {
    final conflict = _profileConflict;
    if (conflict == null || _retryingConflict) return;
    setState(() => _retryingConflict = true);
    try {
      await ref.read(paProfileProvider.notifier).refresh();
      if (!mounted) return;
      await conflict.retry();
      if (mounted) {
        setState(() => _profileConflict = null);
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      final s = AppStrings.of(context);
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    } finally {
      if (mounted) setState(() => _retryingConflict = false);
    }
  }

  Future<void> _revertRevision(PaRevisionRecord rev) async {
    if (_revertingRevisionIds.contains(rev.revisionId)) return;
    setState(() => _revertingRevisionIds.add(rev.revisionId));
    try {
      await ref.read(paRevisionsProvider.notifier).revert(rev.revisionId);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppStrings.of(context).paRevisionRevertedToast)),
      );
    } on ApiException catch (error) {
      if (!mounted) return;
      final detail = error.detail.isNotEmpty ? error.detail : error.error;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(AppStrings.of(context).paRevisionRevertFailed(detail)),
        ),
      );
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            AppStrings.of(context).paRevisionRevertFailed('$error'),
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _revertingRevisionIds.remove(rev.revisionId));
    }
  }

  Future<void> _editTasteSlot(PaTasteSlot slot, String currentValue) async {
    final s = AppStrings.of(context);
    final saved = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _TasteSlotEditorSheet(
        slot: slot,
        initialValue: currentValue,
      ),
    );
    if (saved == null || !mounted) return;
    try {
      await ref.read(paProfileProvider.notifier).saveTasteSlot(slot, saved);
      if (mounted && _profileConflict != null) {
        setState(() => _profileConflict = null);
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      if (error.status == 409) {
        setState(() {
          _profileConflict = (
            label: s.paTasteSlotLabel(slot.wireKey),
            retry: () =>
                ref.read(paProfileProvider.notifier).saveTasteSlot(slot, saved),
          );
        });
      }
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> _editDodRule({
    required List<PaDodRule> existing,
    PaDodRule? editing,
  }) async {
    final s = AppStrings.of(context);
    final result = await showModalBottomSheet<({String type, String rule})>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _DodRuleEditorSheet(editing: editing),
    );
    if (result == null || result.rule.isEmpty || !mounted) return;
    final nextId = editing?.id ?? ApiClient.newRequestId();
    final updated = PaDodRule(
      id: nextId,
      taskType: result.type.isEmpty ? 'general' : result.type,
      rule: result.rule,
    );
    List<PaDodRule> buildNextList(List<PaDodRule> base) => [
      for (final item in base)
        if (item.id == nextId) updated else item,
      if (!base.any((item) => item.id == nextId)) updated,
    ];
    try {
      await ref
          .read(paProfileProvider.notifier)
          .saveDodRules(buildNextList(existing));
      if (mounted && _profileConflict != null) {
        setState(() => _profileConflict = null);
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      if (error.status == 409) {
        setState(() {
          _profileConflict = (
            label: updated.taskType,
            retry: () {
              final fresh =
                  ref.read(paProfileProvider).valueOrNull?.data?.dodRules ??
                  const <PaDodRule>[];
              return ref
                  .read(paProfileProvider.notifier)
                  .saveDodRules(buildNextList(fresh));
            },
          );
        });
      }
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> _deleteDodRule(List<PaDodRule> existing, String id) async {
    final s = AppStrings.of(context);
    final nextList = existing.where((r) => r.id != id).toList(growable: false);
    try {
      await ref.read(paProfileProvider.notifier).saveDodRules(nextList);
      if (mounted && _profileConflict != null) {
        setState(() => _profileConflict = null);
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      if (error.status == 409) {
        setState(() {
          _profileConflict = (
            label: s.paDodRules,
            retry: () {
              final fresh =
                  ref.read(paProfileProvider).valueOrNull?.data?.dodRules ??
                  const <PaDodRule>[];
              return ref
                  .read(paProfileProvider.notifier)
                  .saveDodRules(
                    fresh.where((r) => r.id != id).toList(growable: false),
                  );
            },
          );
        });
      }
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> _forgetEpisode(String id) async {
    try {
      await ref.read(paProfileProvider.notifier).deleteEpisode(id);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('$error')));
    }
  }

  Future<void> _clearAllEpisodes() async {
    final s = AppStrings.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(s.paClearEpisodes),
        content: Text(s.paClearEpisodesConfirm),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(s.paCancel),
          ),
          FilledButton(
            key: const ValueKey('pa-clear-episodes-confirm'),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(s.paClearEpisodes),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await ref.read(paProfileProvider.notifier).clearEpisodes();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('$error')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final profileAsync = ref.watch(paProfileProvider);
    final revisionsAsync = ref.watch(paRevisionsProvider);

    return profileAsync.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (err, _) => Padding(
        padding: const EdgeInsets.all(16),
        child: GlassSurface(
          radius: 18,
          blur: false,
          padding: const EdgeInsets.all(16),
          child: Text(
            '$err',
            style: TextStyle(color: colors.onSurfaceVariant),
          ),
        ),
      ),
      data: (result) {
        if (result.unsupported) {
          return ListView(
            padding: const EdgeInsets.all(16),
            children: [
              GlassSurface(
                key: const ValueKey('pa-memory-unsupported-card'),
                radius: 18,
                blur: false,
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      s.paUnsupportedTitle,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                        color: colors.onSurface,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      s.paUnsupportedBody,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.45,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          );
        }
        final profile = result.data ?? PaProfile.empty();
        final revisionsResult = revisionsAsync.valueOrNull;
        final revisions = revisionsResult?.data ?? const <PaRevisionRecord>[];
        final showRevisions = revisionsResult?.unsupported != true;
        final decisions = ref.watch(paDecisionsProvider).valueOrNull;
        final habitPolicies = decisions?.allPolicies ?? const <Map<String, dynamic>>[];
        return RefreshIndicator(
          onRefresh: _refreshMemoryArchive,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
            children: [
              if (_profileConflict != null) ...[
                _buildProfileConflictBanner(context, s),
                const SizedBox(height: 12),
              ],
              GlassSurface(
                key: const ValueKey('pa-memory-lock-banner'),
                radius: 16,
                blur: false,
                borderColor: colors.primary.withValues(alpha: 0.30),
                padding: const EdgeInsets.all(12),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.lock_outline_rounded, size: 18, color: colors.primary),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            s.paLockTitle,
                            style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            s.paLockBody,
                            style: TextStyle(fontSize: 11.5, height: 1.45, color: colors.onSurfaceVariant),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              if (habitPolicies.isNotEmpty) ...[
                _sectionHeader(
                  context,
                  s.paHabitLedgerTitle,
                  trailing: Text(
                    '${habitPolicies.length}',
                    style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
                  ),
                ),
                const SizedBox(height: 6),
                GlassSurface(
                  key: const ValueKey('pa-habit-ledger-card'),
                  radius: 16,
                  blur: false,
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                  child: Column(
                    children: [
                      for (var i = 0; i < habitPolicies.length; i++) ...[
                        if (i > 0)
                          Divider(
                            height: 1,
                            thickness: 0.5,
                            color: colors.outlineVariant.withValues(alpha: 0.35),
                          ),
                        Builder(
                          builder: (_) {
                            final row = habitPolicies[i];
                            final p = row['policy'] is Map
                                ? row['policy'] as Map
                                : row;
                            final id = (p['policy_id'] ?? '').toString();
                            final autonomy = (p['autonomy'] ?? 'L2_pre_review').toString();
                            final isL1 = autonomy == 'L1_auto' || autonomy == 'Auto';
                            final isL3 = autonomy == 'L3_human_only' || autonomy == 'Human';
                            final promotable = row['promotable'] == true;
                            final title = (p['trigger_condition'] ?? p['decision_rule'] ?? id).toString();
                            final tierColor = isL1
                                ? const Color(0xFF16A34A)
                                : isL3
                                ? const Color(0xFFDC2626)
                                : colors.primary;
                            return Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Row(
                                children: [
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Container(
                                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                                          decoration: BoxDecoration(
                                            borderRadius: BorderRadius.circular(5),
                                            color: tierColor.withValues(alpha: 0.14),
                                          ),
                                          child: Text(
                                            isL1
                                                ? s.paHabitTierL1
                                                : isL3
                                                ? s.paHabitTierL3
                                                : s.paHabitTierL2,
                                            style: TextStyle(
                                              fontSize: 10.5,
                                              fontWeight: FontWeight.w600,
                                              color: tierColor,
                                            ),
                                          ),
                                        ),
                                        const SizedBox(height: 4),
                                        Text(
                                          title,
                                          style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
                                        ),
                                      ],
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  if (isL3)
                                    Text(
                                      s.paHabitLocked,
                                      style: TextStyle(
                                        fontSize: 11,
                                        fontWeight: FontWeight.w600,
                                        color: tierColor,
                                      ),
                                    )
                                  else if (isL1)
                                    OutlinedButton(
                                      onPressed: () => _actPolicy(id, 'demote'),
                                      style: OutlinedButton.styleFrom(visualDensity: VisualDensity.compact),
                                      child: Text(s.paHabitDemoteL2, style: const TextStyle(fontSize: 11)),
                                    )
                                  else if (promotable)
                                    FilledButton(
                                      onPressed: () => _actPolicy(id, 'promote'),
                                      style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
                                      child: Text(s.paHabitPromoteL1, style: const TextStyle(fontSize: 11)),
                                    ),
                                ],
                              ),
                            );
                          },
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: 14),
              ],
              _sectionHeader(
                context,
                s.paTasteCards,
                trailing: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      key: const ValueKey('pa-profile-version-badge'),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(7),
                        color: colors.primary.withValues(
                          alpha: colors.brightness == Brightness.dark
                              ? .16
                              : .10,
                        ),
                      ),
                      child: Text(
                        s.paProfileVersionBadge(profile.version),
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: colors.primary,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      '8',
                      style: TextStyle(
                        fontSize: 12,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              _buildTasteGrid(context, s, profile),
              if (showRevisions) ...[
                const SizedBox(height: 18),
                _sectionHeader(
                  context,
                  s.paRevisionsTitle,
                  trailing: Text(
                    '${revisions.length}',
                    style: TextStyle(
                      fontSize: 12,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
                _buildRevisionsSection(context, s, revisions),
              ],
              const SizedBox(height: 18),
              _sectionHeader(
                context,
                s.paDodRules,
                trailing: InkWell(
                  key: const ValueKey('pa-add-dod-rule'),
                  borderRadius: BorderRadius.circular(8),
                  onTap: () => _editDodRule(existing: profile.dodRules),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 2,
                    ),
                    child: Text(
                      '+ ${s.paAddDodRule}',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: colors.primary,
                      ),
                    ),
                  ),
                ),
              ),
              _buildDodSection(context, s, profile.dodRules),
              const SizedBox(height: 18),
              _sectionHeader(
                context,
                s.paActiveThreads,
                trailing: Text(
                  '${profile.activeThreads.length}',
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              _buildActiveThreads(context, s, profile.activeThreads),
              const SizedBox(height: 18),
              _sectionHeader(
                context,
                s.paEpisodes,
                trailing: profile.episodes.isEmpty
                    ? null
                    : InkWell(
                        key: const ValueKey('pa-clear-episodes'),
                        borderRadius: BorderRadius.circular(8),
                        onTap: _clearAllEpisodes,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 6,
                            vertical: 2,
                          ),
                          child: Text(
                            s.paClearEpisodes,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: colors.primary,
                            ),
                          ),
                        ),
                      ),
              ),
              _buildEpisodes(context, s, profile.episodes),
            ],
          ),
        );
      },
    );
  }

  Widget _buildProfileConflictBanner(BuildContext context, AppStrings s) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final accent = dark ? KillLaColors.warning : KillLaColors.lightWarning;
    final conflict = _profileConflict!;
    return GlassSurface(
      key: const ValueKey('pa-profile-conflict-banner'),
      radius: 16,
      blur: false,
      borderColor: accent.withValues(alpha: dark ? .42 : .34),
      padding: const EdgeInsets.fromLTRB(13, 11, 12, 11),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.sync_problem_rounded, size: 16, color: accent),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  s.paConflictTitle,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurface,
                  ),
                ),
              ),
              InkWell(
                key: const ValueKey('pa-profile-conflict-dismiss'),
                borderRadius: BorderRadius.circular(10),
                onTap: _retryingConflict
                    ? null
                    : () => setState(() => _profileConflict = null),
                child: Padding(
                  padding: const EdgeInsets.all(2),
                  child: Icon(
                    Icons.close_rounded,
                    size: 16,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
          if (conflict.label.isNotEmpty) ...[
            const SizedBox(height: 3),
            Text(
              conflict.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
            ),
          ],
          const SizedBox(height: 9),
          FilledButton.tonal(
            key: const ValueKey('pa-profile-conflict-retry'),
            style: FilledButton.styleFrom(
              visualDensity: VisualDensity.compact,
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed: _retryingConflict ? null : _retryProfileConflict,
            child: _retryingConflict
                ? const SizedBox(
                    width: 13,
                    height: 13,
                    child: CircularProgressIndicator(strokeWidth: 1.8),
                  )
                : Text(
                    s.paConflictRefreshRetry,
                    style: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildRevisionsSection(
    BuildContext context,
    AppStrings s,
    List<PaRevisionRecord> revisions,
  ) {
    final colors = Theme.of(context).colorScheme;
    if (revisions.isEmpty) {
      return GlassSurface(
        key: const ValueKey('pa-revisions-section'),
        radius: 16,
        blur: false,
        padding: const EdgeInsets.all(14),
        child: Text(
          s.paRevisionsEmpty,
          style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant),
        ),
      );
    }
    return Column(
      key: const ValueKey('pa-revisions-section'),
      children: [
        for (var i = 0; i < revisions.length; i++) ...[
          if (i > 0) const SizedBox(height: 10),
          _PaRevisionCard(
            revision: revisions[i],
            reverting: _revertingRevisionIds.contains(revisions[i].revisionId),
            onRevert: () => _revertRevision(revisions[i]),
          ),
        ],
      ],
    );
  }

  Widget _sectionHeader(
    BuildContext context,
    String title, {
    Widget? trailing,
  }) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
      child: Row(
        children: [
          Text(
            title,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w600,
              color: colors.onSurfaceVariant,
            ),
          ),
          const Spacer(),
          ?trailing,
        ],
      ),
    );
  }

  Widget _buildTasteGrid(
    BuildContext context,
    AppStrings s,
    PaProfile profile,
  ) {
    final colors = Theme.of(context).colorScheme;
    final slots = PaTasteSlot.values
        .where(
          (slot) =>
              profile.slotValue(slot).isNotEmpty ||
              profile.tasteMeta[slot.wireKey]?.previousValue?.isNotEmpty ==
                  true,
        )
        .toList();
    Widget tile(PaTasteSlot slot) {
      final value = profile.slotValue(slot);
      final meta = profile.tasteMeta[slot.wireKey] ?? const PaRuleMeta();
      return GlassSurface(
        key: ValueKey('pa-taste-slot-${slot.wireKey}'),
        radius: 14,
        blur: false,
        child: ListTile(
          dense: true,
          onTap: () => _editTasteSlot(slot, value),
          title: Text(
            s.paTasteSlotLabel(slot.wireKey),
            style: TextStyle(color: colors.onSurfaceVariant, fontSize: 12),
          ),
          subtitle: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(value.isEmpty ? s.paSlotEmptyHint : value),
              if (value.isNotEmpty)
                Text(
                  [
                    s.paSource(meta.source),
                    if (meta.evidence.isNotEmpty) meta.evidence,
                    if (meta.updatedAtMs > 0)
                      DateTime.fromMillisecondsSinceEpoch(
                        meta.updatedAtMs,
                      ).toLocal().toString().split('.').first,
                  ].join(' · '),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.labelSmall,
                ),
            ],
          ),
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (value.isNotEmpty)
                IconButton(
                  visualDensity: VisualDensity.compact,
                  icon: Icon(
                    meta.locked ? Icons.lock : Icons.lock_open,
                    size: 16,
                  ),
                  onPressed: () => ref
                      .read(paProfileProvider.notifier)
                      .saveTasteSlot(slot, value, meta: meta.toggle()),
                ),
              if (meta.previousValue != null || value.isNotEmpty)
                IconButton(
                  visualDensity: VisualDensity.compact,
                  icon: Icon(
                    meta.previousValue != null
                        ? Icons.undo
                        : Icons.delete_outline,
                    size: 16,
                  ),
                  onPressed: () => ref
                      .read(paProfileProvider.notifier)
                      .saveTasteSlot(slot, meta.previousValue ?? ''),
                ),
            ],
          ),
        ),
      );
    }

    return Column(
      children: [
        if (slots.isEmpty && profile.dodRules.isEmpty) Text(s.paAutoEmpty),
        ...slots.map(tile),
        if (slots.length < PaTasteSlot.values.length)
          ExpansionTile(
            title: Text(s.paManualAdd),
            children: [
              for (final slot in PaTasteSlot.values)
                if (!slots.contains(slot)) tile(slot),
            ],
          ),
      ],
    );
  }

  Widget _buildDodSection(
    BuildContext context,
    AppStrings s,
    List<PaDodRule> rules,
  ) {
    final colors = Theme.of(context).colorScheme;
    if (rules.isEmpty) {
      return GlassSurface(
        radius: 16,
        blur: false,
        padding: const EdgeInsets.all(14),
        child: Text(
          s.paDodEmpty,
          style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant),
        ),
      );
    }
    return GlassSurface(
      radius: 18,
      blur: false,
      child: Column(
        children: [
          for (var i = 0; i < rules.length; i++) ...[
            if (i > 0)
              Divider(
                height: 1,
                indent: 14,
                endIndent: 14,
                color: colors.outline.withValues(alpha: .22),
              ),
            InkWell(
              key: ValueKey('pa-dod-rule-${rules[i].id}'),
              onTap: () => _editDodRule(existing: rules, editing: rules[i]),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            [
                              rules[i].taskType,
                              s.paSource(rules[i].meta?.source ?? 'manual'),
                              if (rules[i].meta?.evidence.isNotEmpty == true)
                                rules[i].meta!.evidence,
                            ].join(' · '),
                            style: TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w600,
                              color: colors.primary,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            rules[i].rule,
                            style: TextStyle(
                              fontSize: 12.5,
                              height: 1.35,
                              color: colors.onSurface,
                            ),
                          ),
                        ],
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        rules[i].meta?.locked == true
                            ? Icons.lock
                            : Icons.lock_open,
                        size: 16,
                      ),
                      onPressed: () =>
                          ref.read(paProfileProvider.notifier).saveDodRules([
                            for (final rule in rules)
                              if (rule.id == rules[i].id)
                                PaDodRule(
                                  id: rule.id,
                                  taskType: rule.taskType,
                                  rule: rule.rule,
                                  meta: (rule.meta ?? const PaRuleMeta())
                                      .toggle(),
                                )
                              else
                                rule,
                          ]),
                    ),
                    if (rules[i].meta?.previousValue?.isNotEmpty == true)
                      IconButton(
                        visualDensity: VisualDensity.compact,
                        icon: const Icon(Icons.undo, size: 16),
                        onPressed: () =>
                            ref.read(paProfileProvider.notifier).saveDodRules([
                              for (final rule in rules)
                                if (rule.id == rules[i].id)
                                  PaDodRule(
                                    id: rule.id,
                                    taskType: rule.taskType,
                                    rule: rule.meta!.previousValue!,
                                  )
                                else
                                  rule,
                            ]),
                      ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        Icons.close_rounded,
                        size: 16,
                        color: colors.onSurfaceVariant,
                      ),
                      onPressed: () => _deleteDodRule(rules, rules[i].id),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildActiveThreads(
    BuildContext context,
    AppStrings s,
    List<PaActiveThread> threads,
  ) {
    final colors = Theme.of(context).colorScheme;
    if (threads.isEmpty) {
      return GlassSurface(
        radius: 16,
        blur: false,
        padding: const EdgeInsets.all(14),
        child: Text(
          s.paThreadsEmpty,
          style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant),
        ),
      );
    }
    return GlassSurface(
      radius: 18,
      blur: false,
      child: Column(
        children: [
          for (var i = 0; i < threads.length; i++) ...[
            if (i > 0)
              Divider(
                height: 1,
                indent: 14,
                endIndent: 14,
                color: colors.outline.withValues(alpha: .22),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 5),
                    child: Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: colors.primary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          threads[i].summary,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurface,
                          ),
                        ),
                        if (threads[i].workspace.isNotEmpty) ...[
                          const SizedBox(height: 2),
                          Text(
                            threads[i].workspace,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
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
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildEpisodes(
    BuildContext context,
    AppStrings s,
    List<PaEpisode> episodes,
  ) {
    final colors = Theme.of(context).colorScheme;
    if (episodes.isEmpty) {
      return GlassSurface(
        radius: 16,
        blur: false,
        padding: const EdgeInsets.all(14),
        child: Text(
          s.paEpisodesEmpty,
          style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant),
        ),
      );
    }
    return GlassSurface(
      radius: 18,
      blur: false,
      child: Column(
        children: [
          for (var i = 0; i < episodes.length; i++) ...[
            if (i > 0)
              Divider(
                height: 1,
                indent: 14,
                endIndent: 14,
                color: colors.outline.withValues(alpha: .22),
              ),
            Padding(
              key: ValueKey('pa-episode-${episodes[i].id}'),
              padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          episodes[i].summary,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w500,
                            color: colors.onSurface,
                          ),
                        ),
                        if (episodes[i].workspace.isNotEmpty) ...[
                          const SizedBox(height: 2),
                          Text(
                            episodes[i].workspace,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  TextButton(
                    key: ValueKey('pa-forget-episode-${episodes[i].id}'),
                    style: TextButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 4,
                      ),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: () => _forgetEpisode(episodes[i].id),
                    child: Text(
                      s.paForgetEpisode,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _TasteSlotEditorSheet extends StatefulWidget {
  const _TasteSlotEditorSheet({
    required this.slot,
    required this.initialValue,
  });

  final PaTasteSlot slot;
  final String initialValue;

  @override
  State<_TasteSlotEditorSheet> createState() => _TasteSlotEditorSheetState();
}

class _TasteSlotEditorSheetState extends State<_TasteSlotEditorSheet> {
  late final TextEditingController _ctrl;

  @override
  void initState() {
    super.initState();
    _ctrl = TextEditingController(text: widget.initialValue);
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: EdgeInsets.only(
        left: 14,
        right: 14,
        bottom: MediaQuery.viewInsetsOf(context).bottom + 14,
      ),
      child: GlassSurface(
        radius: 22,
        blur: true,
        floating: true,
        prominent: true,
        padding: const EdgeInsets.fromLTRB(18, 16, 18, 16),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '${s.paEditSlotTitle} · ${s.paTasteSlotLabel(widget.slot.wireKey)}',
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                  color: colors.onSurface,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: ValueKey('pa-slot-editor-${widget.slot.wireKey}'),
                controller: _ctrl,
                autofocus: true,
                maxLines: 3,
                maxLength: 160,
                decoration: InputDecoration(
                  hintText: s.paEditSlotHint,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.pop(context),
                    child: Text(s.paCancel),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const ValueKey('pa-slot-save-button'),
                    onPressed: () => Navigator.pop(context, _ctrl.text),
                    child: Text(s.paSave),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _DodRuleEditorSheet extends StatefulWidget {
  const _DodRuleEditorSheet({this.editing});

  final PaDodRule? editing;

  @override
  State<_DodRuleEditorSheet> createState() => _DodRuleEditorSheetState();
}

class _DodRuleEditorSheetState extends State<_DodRuleEditorSheet> {
  late final TextEditingController _typeCtrl;
  late final TextEditingController _ruleCtrl;

  @override
  void initState() {
    super.initState();
    _typeCtrl = TextEditingController(text: widget.editing?.taskType ?? '');
    _ruleCtrl = TextEditingController(text: widget.editing?.rule ?? '');
  }

  @override
  void dispose() {
    _typeCtrl.dispose();
    _ruleCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: EdgeInsets.only(
        left: 14,
        right: 14,
        bottom: MediaQuery.viewInsetsOf(context).bottom + 14,
      ),
      child: GlassSurface(
        radius: 22,
        blur: true,
        floating: true,
        prominent: true,
        padding: const EdgeInsets.fromLTRB(18, 16, 18, 16),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                s.paDodRules,
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                  color: colors.onSurface,
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: const ValueKey('pa-dod-type-input'),
                controller: _typeCtrl,
                decoration: InputDecoration(
                  hintText: s.paDodTaskTypeHint,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                key: const ValueKey('pa-dod-rule-input'),
                controller: _ruleCtrl,
                maxLines: 3,
                decoration: InputDecoration(
                  hintText: s.paDodRuleHint,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.pop(context),
                    child: Text(s.paCancel),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const ValueKey('pa-dod-save-button'),
                    onPressed: () => Navigator.pop(context, (
                      type: _typeCtrl.text.trim(),
                      rule: _ruleCtrl.text.trim(),
                    )),
                    child: Text(s.paSave),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Exposed for widget tests and 2x visual verification.
class PaRevisionCard extends StatelessWidget {
  const PaRevisionCard({
    super.key,
    required this.revision,
    required this.reverting,
    required this.onRevert,
  });

  final PaRevisionRecord revision;
  final bool reverting;
  final VoidCallback onRevert;

  @override
  Widget build(BuildContext context) => _PaRevisionCard(
    revision: revision,
    reverting: reverting,
    onRevert: onRevert,
  );
}

class _PaRevisionCard extends StatelessWidget {
  const _PaRevisionCard({
    required this.revision,
    required this.reverting,
    required this.onRevert,
  });

  final PaRevisionRecord revision;
  final bool reverting;
  final VoidCallback onRevert;

  String _formatPct(double? value) {
    if (value == null) return '—';
    final pct = value <= 1.0 && value >= 0 ? value * 100 : value;
    return '${pct.round()}%';
  }

  String _formatTokens(double? value) {
    if (value == null) return '—';
    if (value >= 1000) {
      return '${(value / 1000).toStringAsFixed(1)}k';
    }
    return '${value.round()}';
  }

  String _summarizeDelegationMap(Map<String, dynamic>? map, AppStrings s) {
    if (map == null || map.isEmpty) return s.paDelegationEmpty;
    const preferredKeys = [
      'role',
      'responsibility',
      'delegation_role',
      'scope',
      'domains',
      'summary',
      'mode',
      'rules',
      'model',
      'backend_key',
    ];
    final parts = <String>[];
    for (final key in preferredKeys) {
      final raw = map[key];
      if (raw == null) continue;
      if (raw is String && raw.trim().isNotEmpty) {
        parts.add(raw.trim());
      } else if (raw is List && raw.isNotEmpty) {
        final joined = raw
            .map((e) => '$e'.trim())
            .where((e) => e.isNotEmpty)
            .take(3)
            .join(' · ');
        if (joined.isNotEmpty) parts.add(joined);
      }
      if (parts.length >= 2) break;
    }
    if (parts.isEmpty) {
      for (final entry in map.entries) {
        if (const {
          'title',
          'bot_id',
          'bot_name',
          'target_bot_id',
          'target_bot_name',
          'partner_name',
        }.contains(entry.key)) {
          continue;
        }
        final value = '${entry.value}'.trim();
        if (value.isNotEmpty && value != 'null') {
          parts.add('${entry.key}: $value');
          if (parts.length >= 2) break;
        }
      }
    }
    return parts.isEmpty ? s.paDelegationEmpty : parts.join(' · ');
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final lifecycle = revision.lifecycle.trim().toLowerCase();
    final dotColor = switch (lifecycle) {
      'validated' => colors.primary,
      'trial' => dark ? KillLaColors.warning : KillLaColors.lightWarning,
      'reverted' => colors.onSurfaceVariant.withValues(alpha: .55),
      _ => colors.onSurfaceVariant,
    };

    final base = revision.baselineMetrics;
    final obs = revision.observedMetrics;
    final hasMetrics =
        (base != null && base.hasAnyMetric) ||
        (obs != null && obs.hasAnyMetric);

    return GlassSurface(
      key: ValueKey('pa-revision-card-${revision.revisionId}'),
      radius: 18,
      blur: false,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 6.5,
                height: 6.5,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: dotColor,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                s.paRevisionLifecycleLabel(revision.lifecycle),
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: lifecycle == 'reverted'
                      ? colors.onSurfaceVariant
                      : dotColor,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                '· v${revision.version}',
                style: TextStyle(
                  fontSize: 11.5,
                  color: colors.onSurfaceVariant,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              if (revision.kind.isNotEmpty) ...[
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    '· ${s.paProposalCategoryLabel(revision.kind)}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ] else
                const Spacer(),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            revision.kind == 'pa-file' && revision.payload['name'] is String
                ? "${s.alter.revision} · ${revision.payload['name']}"
                : revision.displayTitle,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 13.5,
              fontWeight: FontWeight.w600,
              color: colors.onSurface,
              height: 1.35,
            ),
          ),
          if (revision.payload['sha256'] case final String hash
              when revision.kind == 'pa-file')
            Text(
              'SHA-256 · ${hash.substring(0, hash.length.clamp(0, 12))}',
              style: Theme.of(context).textTheme.bodySmall,
            ),
          if (revision.isPartnerDelegation) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                if ((revision.targetBotName ?? revision.targetBotId)
                    case final String partnerLabel
                    when partnerLabel.isNotEmpty) ...[
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 3,
                    ),
                    decoration: BoxDecoration(
                      color: colors.primary.withValues(
                        alpha: dark ? .18 : .10,
                      ),
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(
                        color: colors.primary.withValues(
                          alpha: dark ? .35 : .22,
                        ),
                        width: .6,
                      ),
                    ),
                    child: Text(
                      partnerLabel,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: colors.primary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                ],
                Expanded(
                  child: Text(
                    s.paDelegationAutoApplied,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
              decoration: BoxDecoration(
                color: dark
                    ? Colors.white.withValues(alpha: .035)
                    : colors.onSurface.withValues(alpha: .03),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: dark
                      ? Colors.white.withValues(alpha: .06)
                      : colors.onSurface.withValues(alpha: .06),
                  width: .6,
                ),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        s.paDelegationBefore,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          _summarizeDelegationMap(revision.priorValue, s),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.onSurfaceVariant,
                            height: 1.35,
                          ),
                        ),
                      ),
                    ],
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 5),
                    child: Divider(
                      height: 1,
                      thickness: .6,
                      color: dark
                          ? Colors.white.withValues(alpha: .06)
                          : colors.onSurface.withValues(alpha: .06),
                    ),
                  ),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        s.paDelegationAfter,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: colors.primary,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          _summarizeDelegationMap(revision.payload, s),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w500,
                            color: colors.onSurface,
                            height: 1.35,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
          if (hasMetrics) ...[
            const SizedBox(height: 9),
            Container(
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
              decoration: BoxDecoration(
                color: dark
                    ? Colors.white.withValues(alpha: .035)
                    : colors.onSurface.withValues(alpha: .03),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(
                  color: dark
                      ? Colors.white.withValues(alpha: .06)
                      : colors.onSurface.withValues(alpha: .06),
                  width: .6,
                ),
              ),
              child: Column(
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: _MetricDeltaCell(
                          label: s.paMetricReworkRate,
                          baseline: _formatPct(base?.reworkRate),
                          observed: _formatPct(obs?.reworkRate),
                          improved:
                              base?.reworkRate != null &&
                              obs?.reworkRate != null &&
                              obs!.reworkRate! < base!.reworkRate!,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: _MetricDeltaCell(
                          label: s.paMetricFirstPass,
                          baseline: _formatPct(base?.firstPassApprovalRate),
                          observed: _formatPct(obs?.firstPassApprovalRate),
                          improved:
                              base?.firstPassApprovalRate != null &&
                              obs?.firstPassApprovalRate != null &&
                              obs!.firstPassApprovalRate! >
                                  base!.firstPassApprovalRate!,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: _MetricDeltaCell(
                          label: s.paMetricCorrectionRate,
                          baseline: _formatPct(base?.userCorrectionRate),
                          observed: _formatPct(obs?.userCorrectionRate),
                          improved:
                              base?.userCorrectionRate != null &&
                              obs?.userCorrectionRate != null &&
                              obs!.userCorrectionRate! <
                                  base!.userCorrectionRate!,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: _MetricDeltaCell(
                          label: s.paMetricEffectiveTokens,
                          baseline: _formatTokens(
                            base?.effectiveTokensPerResolved,
                          ),
                          observed: _formatTokens(
                            obs?.effectiveTokensPerResolved,
                          ),
                          improved:
                              base?.effectiveTokensPerResolved != null &&
                              obs?.effectiveTokensPerResolved != null &&
                              obs!.effectiveTokensPerResolved! <
                                  base!.effectiveTokensPerResolved!,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 9),
          Row(
            children: [
              if (base != null || obs != null)
                Text(
                  s.paMetricSamples(
                    base?.sampleCount ?? 0,
                    obs?.sampleCount ?? 0,
                  ),
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              const Spacer(),
              if (revision.canRevert)
                OutlinedButton(
                  key: ValueKey('pa-revision-revert-${revision.revisionId}'),
                  style: OutlinedButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 7,
                    ),
                    minimumSize: const Size(0, 30),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    side: BorderSide(
                      color: colors.outline.withValues(alpha: .35),
                      width: .8,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(9),
                    ),
                  ),
                  onPressed: reverting ? null : onRevert,
                  child: reverting
                      ? const SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 1.8),
                        )
                      : Text(
                          s.paRevisionRevert,
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurface,
                          ),
                        ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _MetricDeltaCell extends StatelessWidget {
  const _MetricDeltaCell({
    required this.label,
    required this.baseline,
    required this.observed,
    required this.improved,
  });

  final String label;
  final String baseline;
  final String observed;
  final bool improved;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 10.5,
            color: colors.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          '$baseline → $observed',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 12.5,
            fontWeight: FontWeight.w600,
            color: improved ? colors.primary : colors.onSurface,
            fontFeatures: const [FontFeature.tabularFigures()],
          ),
        ),
      ],
    );
  }
}
