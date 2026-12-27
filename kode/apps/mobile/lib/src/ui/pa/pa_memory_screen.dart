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
import '../glass.dart';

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
                      s.paMemoryArchive,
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
/// PA Unified Hub `记忆 -> 记忆档案` sub-tab).
class PaMemoryArchiveBody extends ConsumerStatefulWidget {
  const PaMemoryArchiveBody({super.key});

  @override
  ConsumerState<PaMemoryArchiveBody> createState() =>
      _PaMemoryArchiveBodyState();
}

class _PaMemoryArchiveBodyState extends ConsumerState<PaMemoryArchiveBody> {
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
    } on ApiException catch (error) {
      if (!mounted) return;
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
    final nextList = [
      for (final item in existing)
        if (item.id == nextId) updated else item,
      if (editing == null) updated,
    ];
    try {
      await ref.read(paProfileProvider.notifier).saveDodRules(nextList);
    } on ApiException catch (error) {
      if (!mounted) return;
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> _deleteDodRule(List<PaDodRule> existing, String id) async {
    final nextList = existing.where((r) => r.id != id).toList(growable: false);
    try {
      await ref.read(paProfileProvider.notifier).saveDodRules(nextList);
    } on ApiException catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(error.detail)));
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
                  return RefreshIndicator(
                    onRefresh: () =>
                        ref.read(paProfileProvider.notifier).refresh(),
                    child: ListView(
                      padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
                      children: [
                        _sectionHeader(
                          context,
                          s.paTasteCards,
                          trailing: Text(
                            '8',
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                        ),
                        _buildTasteGrid(context, s, profile),
                        const SizedBox(height: 18),
                        _sectionHeader(
                          context,
                          s.paDodRules,
                          trailing: InkWell(
                            key: const ValueKey('pa-add-dod-rule'),
                            borderRadius: BorderRadius.circular(8),
                            onTap: () =>
                                _editDodRule(existing: profile.dodRules),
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
    const slots = PaTasteSlot.values;
    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      itemCount: slots.length,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        crossAxisSpacing: 8,
        mainAxisSpacing: 8,
        childAspectRatio: 2.05,
      ),
      itemBuilder: (context, index) {
        final slot = slots[index];
        final value = profile.slotValue(slot);
        return GlassSurface(
          key: ValueKey('pa-taste-slot-${slot.wireKey}'),
          radius: 14,
          blur: false,
          child: InkWell(
            borderRadius: BorderRadius.circular(14),
            onTap: () => _editTasteSlot(slot, value),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(11, 9, 11, 9),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          s.paTasteSlotLabel(slot.wireKey),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                      Icon(
                        Icons.edit_outlined,
                        size: 12,
                        color: colors.onSurfaceVariant.withValues(alpha: .7),
                      ),
                    ],
                  ),
                  const SizedBox(height: 5),
                  Expanded(
                    child: Text(
                      value.isNotEmpty ? value : s.paSlotEmptyHint,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.3,
                        fontWeight: value.isNotEmpty
                            ? FontWeight.w500
                            : FontWeight.w400,
                        color: value.isNotEmpty
                            ? colors.onSurface
                            : colors.onSurfaceVariant.withValues(alpha: .65),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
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
                            rules[i].taskType,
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
