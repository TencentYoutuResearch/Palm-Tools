/// PA Unified Hub screen (Plan A): 4-segment frosted glass capsule
/// (`对话 / 任务 / 伙伴 / 偏好与标准`) consolidating PA chat, PA proposals + Bot Tasks,
/// synced partners, and the PA Memory Archive. Shared memory review lives at
/// the standalone `/memory` route and is only reachable through the jump entry
/// on the standards tab.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/bot_tasks.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../bots/bot_tasks_screen.dart';
import '../glass.dart';
import 'pa_decisions.dart';
import '../sessions/session_detail_screen.dart';
import '../theme.dart';
import 'pa_chat_view.dart';
import 'pa_alter_ego_sheet.dart';
import 'pa_dispatches_sheet.dart';
import 'pa_entry_card.dart';
import 'pa_memory_screen.dart';

enum PaCockpitTab { chat, tasks, partners, memory }

/// Legacy `/pa?sub=...` deep links. All sub values now land on the standards
/// tab (archive body + shared-memory jump entry); kept so old links still parse.
enum PaMemorySubTab { pending, library, archive }

enum UnifiedTaskFilter { pending, inProgress, waiting, all }

PaCockpitTab parsePaCockpitTab(String? raw) => switch (raw?.trim()) {
  'chat' => PaCockpitTab.chat,
  'partners' => PaCockpitTab.partners,
  'memory' => PaCockpitTab.memory,
  _ => PaCockpitTab.tasks,
};

PaMemorySubTab parsePaMemorySubTab(String? raw) => switch (raw?.trim()) {
  'library' => PaMemorySubTab.library,
  'archive' => PaMemorySubTab.archive,
  _ => PaMemorySubTab.pending,
};

class PaCockpitScreen extends ConsumerStatefulWidget {
  const PaCockpitScreen({
    super.key,
    this.initialTab = PaCockpitTab.tasks,
    this.initialMemorySubTab = PaMemorySubTab.pending,
  });

  final PaCockpitTab initialTab;

  /// Kept for `/pa?sub=library|archive` deep-link compatibility; no longer
  /// switches the embedded view.
  final PaMemorySubTab initialMemorySubTab;

  @override
  ConsumerState<PaCockpitScreen> createState() => _PaCockpitScreenState();
}

class _PaCockpitScreenState extends ConsumerState<PaCockpitScreen> {
  late PaCockpitTab _tab;
  bool _chatVisited = false;
  bool _showReflections = false;
  UnifiedTaskFilter _taskFilter = UnifiedTaskFilter.pending;
  PaProposal? _contextProposal;
  PaMentionDraft? _pendingMention;
  int _mentionNonce = 0;
  bool _rotatingTopic = false;
  ({PaProposal proposal, PaReviewAction action})? _proposalConflict;
  bool _retryingConflict = false;
  final Set<String> _reviewingIds = <String>{};
  final Set<String> _busyBotTaskIds = <String>{};

  @override
  void initState() {
    super.initState();
    _tab = widget.initialTab;
    _chatVisited = _tab == PaCockpitTab.chat;
  }

  Future<void> _refreshAll() async {
    ref.invalidate(botRosterProvider);
    ref.invalidate(paConfigProvider);
    await Future.wait([
      ref.read(paStateProvider.notifier).refresh(),
      ref.read(paProposalsProvider.notifier).refresh(),
      ref.read(paProfileProvider.notifier).refresh(),
      ref.read(paRevisionsProvider.notifier).refresh(),
      ref.read(botTasksProvider.notifier).refresh(),
    ]);
  }

  void _openSessionById(int sessionId) {
    final router = GoRouter.maybeOf(context);
    if (router != null) {
      unawaited(router.push('/sessions/$sessionId'));
      return;
    }
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => SessionDetailScreen(sessionId: sessionId),
        ),
      ),
    );
  }

  Future<void> _toggleIncognito() async {
    final api = ref.read(apiClientProvider);
    if (_rotatingTopic || api == null) return;
    final id = ref.read(paIncognitoProvider);
    setState(() => _rotatingTopic = true);
    try {
      if (id == null) {
        final created = await api.startPaIncognito();
        if (!mounted) {
          await api.endPaIncognito(created);
          return;
        }
        ref.read(paIncognitoProvider.notifier).setSession(created);
      } else {
        await api.endPaIncognito(id);
        if (mounted) ref.read(paIncognitoProvider.notifier).setSession(null);
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(error.toString())));
      }
    } finally {
      if (mounted) setState(() => _rotatingTopic = false);
    }
  }

  void _commandPartnerInChat(
    PaDeviceSummary device,
    PaPartnerSummary partner,
  ) {
    setState(() {
      _pendingMention = PaMentionDraft(
        nonce: ++_mentionNonce,
        partnerName: partner.name,
        deviceId: device.deviceId,
      );
      _tab = PaCockpitTab.chat;
    });
  }

  void _selectTaskFilter(UnifiedTaskFilter next) {
    setState(() => _taskFilter = next);
    final desiredPaFilter = next == UnifiedTaskFilter.all
        ? PaProposalFilter.all
        : PaProposalFilter.pending;
    if (ref.read(paProposalFilterProvider) != desiredPaFilter) {
      ref.read(paProposalFilterProvider.notifier).state = desiredPaFilter;
    }
  }

  Future<void> _runBotTaskAction(
    String taskId,
    Future<void> Function() action, {
    required String fallback,
  }) async {
    if (_busyBotTaskIds.contains(taskId)) return;
    setState(() => _busyBotTaskIds.add(taskId));
    try {
      await action();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException
                ? (error.detail.isNotEmpty ? error.detail : error.error)
                : fallback,
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _busyBotTaskIds.remove(taskId));
    }
  }

  Future<void> _openBotTaskDetail(BotTask task) {
    final router = GoRouter.maybeOf(context);
    if (router != null) {
      return router.push('/bots/tasks/${Uri.encodeComponent(task.id)}');
    }
    return Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => BotTaskDetailScreen(taskId: task.id),
      ),
    );
  }

  Future<void> _reviewProposal(
    PaProposal proposal,
    PaReviewAction action,
  ) async {
    if (_reviewingIds.contains(proposal.id)) return;
    if (action == PaReviewAction.discussWithPa) {
      setState(() {
        _contextProposal = proposal;
        _tab = PaCockpitTab.chat;
      });
      // Notify server in background if supported, but switch immediately for
      // snappy mobile UX.
      unawaited(
        ref
            .read(paProposalsProvider.notifier)
            .review(proposal, action: action)
            .catchError((_) => PaReviewResponse(proposal: proposal)),
      );
      return;
    }

    setState(() => _reviewingIds.add(proposal.id));
    try {
      await ref
          .read(paProposalsProvider.notifier)
          .review(proposal, action: action);
      if (mounted && action == PaReviewAction.approveOnce) {
        ScaffoldMessenger.of(context)
          ..removeCurrentSnackBar()
          ..showSnackBar(
            SnackBar(content: Text(AppStrings.of(context).paApproved)),
          );
      }
      if (mounted && _proposalConflict?.proposal.id == proposal.id) {
        setState(() => _proposalConflict = null);
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      final s = AppStrings.of(context);
      if (error.status == 409) {
        setState(() {
          _proposalConflict = (proposal: proposal, action: action);
        });
      }
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : s.paReviewError(error.detail.isNotEmpty ? error.detail : error.error);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('$error')));
    } finally {
      if (mounted) setState(() => _reviewingIds.remove(proposal.id));
    }
  }

  Future<void> _retryProposalConflict() async {
    final conflict = _proposalConflict;
    if (conflict == null || _retryingConflict) return;
    setState(() => _retryingConflict = true);
    try {
      await ref.read(paProposalsProvider.notifier).refresh();
      if (!mounted) return;
      final latestList =
          ref.read(paProposalsProvider).valueOrNull?.data ??
          const <PaProposal>[];
      PaProposal? latest;
      for (final item in latestList) {
        if (item.id == conflict.proposal.id) {
          latest = item;
          break;
        }
      }
      if (latest == null || !latest.isPending) {
        setState(() => _proposalConflict = null);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(AppStrings.of(context).paConflictResolvedElsewhere),
          ),
        );
        return;
      }
      setState(() => _proposalConflict = null);
      await _reviewProposal(latest, conflict.action);
    } finally {
      if (mounted) setState(() => _retryingConflict = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final stateAsync = ref.watch(paStateProvider);
    final proposalsAsync = ref.watch(paProposalsProvider);
    final botTasks = ref.watch(botTasksProvider).valueOrNull ?? const [];
    final stateResult = stateAsync.valueOrNull;
    final stateData = stateResult?.data;
    final paUnsupported =
        stateResult?.unsupported == true ||
        proposalsAsync.valueOrNull?.unsupported == true;
    final tasksPendingCount = paReviewCount(paUnsupported ? null : stateData, botTasks);
    final devices = stateData?.devices ?? const <PaDeviceSummary>[];

    final tasksLabel = tasksPendingCount > 0
        ? '${s.paTabTasks} $tasksPendingCount'
        : s.paTabTasks;

    final identity = ref.watch(paIdentityProvider);
    final scene = _tab == PaCockpitTab.chat && ref.watch(paIncognitoProvider) == null &&
        identity.backgroundEnabled && (identity.backgroundImage != null ||
        paGalleryAsset(identity.avatar, scene: true) != null);
    return GlassScaffold(
      background: scene ? PaScene(identity) : null,
      suppressOrbs: scene,
      body: SafeArea(
        bottom: _tab != PaCockpitTab.chat || paUnsupported,
        child: Column(
          children: [
            _buildTopBar(
              context,
              s,
              colors,
              devices,
              showNewTopic: _tab == PaCockpitTab.chat && !paUnsupported,
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
              child: GlassSegmentedControl<PaCockpitTab>(
                key: const ValueKey('pa-cockpit-segments'),
                selected: _tab,
                onChanged: (next) => setState(() {
                  _chatVisited |= _tab == PaCockpitTab.chat;
                  _tab = next;
                }),
                segments: [
                  (
                    value: PaCockpitTab.chat,
                    label: s.paTabChat,
                    key: const ValueKey('pa-seg-chat'),
                  ),
                  (
                    value: PaCockpitTab.tasks,
                    label: tasksLabel,
                    key: const ValueKey('pa-seg-tasks'),
                  ),
                  (
                    value: PaCockpitTab.partners,
                    label: s.paTabPartners,
                    key: const ValueKey('pa-seg-partners'),
                  ),
                  (
                    value: PaCockpitTab.memory,
                    label: s.paTabStandards,
                    key: const ValueKey('pa-seg-memory'),
                  ),
                ],
              ),
            ),
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (_chatVisited || _tab == PaCockpitTab.chat)
                    Offstage(
                      offstage: _tab != PaCockpitTab.chat,
                      child: TickerMode(
                        enabled: _tab == PaCockpitTab.chat,
                        child: paUnsupported
                      ? _PaUnsupportedCard(onRetry: _refreshAll)
                      : PaChatStreamView(
                          contextProposal: _contextProposal,
                          onClearContextProposal: () =>
                              setState(() => _contextProposal = null),
                          pendingMention: _pendingMention,
                          onMentionConsumed: () {
                            if (mounted && _pendingMention != null) {
                              setState(() => _pendingMention = null);
                            }
                          },
                        ),
                      ),
                    ),
                  if (_tab != PaCockpitTab.chat)
                    switch (_tab) {
                      PaCockpitTab.chat => const SizedBox.shrink(),
                      PaCockpitTab.tasks => _buildTasksTab(
                        context,
                        s,
                        colors,
                        paUnsupported: paUnsupported,
                      ),
                      PaCockpitTab.partners =>
                        paUnsupported
                            ? _PaUnsupportedCard(onRetry: _refreshAll)
                            : _buildPartnersTab(context, s, colors),
                      PaCockpitTab.memory => _buildStandardsTab(s),
                    },
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTopBar(
    BuildContext context,
    AppStrings s,
    ColorScheme colors,
    List<PaDeviceSummary> devices, {
    required bool showNewTopic,
  }) {
    final dark = colors.brightness == Brightness.dark;
    final identity = ref.watch(paIdentityProvider);
    final incognito = ref.watch(paIncognitoProvider) != null;
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 6, 14, 6),
      child: Row(
        children: [
          IconButton(
            key: const ValueKey('pa-back-button'),
            onPressed: () {
              if (context.canPop()) {
                context.pop();
              } else {
                context.go('/sessions');
              }
            },
            icon: Icon(
              Icons.chevron_left_rounded,
              size: 26,
              color: colors.onSurface,
            ),
          ),
          PaOrbBadge(
            size: 26,
            radius: 8,
            avatarImage: identity.avatarImage,
            retryToken: identity.avatar,
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Wrap(
                  spacing: 5,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      identity.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w700,
                        color: colors.onSurface,
                        letterSpacing: -0.2,
                      ),
                    ),
                    if (incognito)
                      Text(
                        s.paIncognitoActive,
                        style: TextStyle(
                          fontSize: 11,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                  ],
                ),
                if (devices.isNotEmpty && MediaQuery.sizeOf(context).width < 480)
                  Tooltip(
                    message: devices.map((d) => d.displayName).join(' · '),
                    child: Row(
                      children: [
                        Icon(Icons.circle, size: 6, color: devices.first.online
                            ? colors.primary : colors.onSurfaceVariant),
                        const SizedBox(width: 4),
                        Flexible(
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Text(devices.first.displayName,
                                style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant)),
                          ),
                        ),
                        if (devices.length > 1)
                          Text('  +${devices.length - 1}',
                              style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant)),
                      ],
                    ),
                  )
                else if (devices.isNotEmpty)
                  SizedBox(
                    height: 15,
                    child: ListView.separated(
                      scrollDirection: Axis.horizontal,
                      itemCount: devices.length,
                      separatorBuilder: (_, _) => Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 5),
                        child: Text(
                          '·',
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                      itemBuilder: (_, index) {
                        final dev = devices[index];
                        return Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Container(
                              width: 5.5,
                              height: 5.5,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: dev.online
                                    ? colors.primary
                                    : colors.onSurfaceVariant.withValues(
                                        alpha: .45,
                                      ),
                              ),
                            ),
                            const SizedBox(width: 4),
                            Text(
                              dev.displayName,
                              style: TextStyle(
                                fontSize: 11,
                                color: colors.onSurfaceVariant,
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          GlassSurface(
            radius: 18,
            blur: true,
            subtle: true,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconButton(
                  tooltip: s.alter.ego,
                  icon: Icon(
                    Icons.tune_rounded,
                    color: colors.primary,
                    size: 21,
                  ),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => const PaAlterEgoScreen(),
                    ),
                  ),
                ),
                if (showNewTopic || incognito) ...[
                  if (incognito)
                    Tooltip(
                      message: s.paExitIncognitoHint,
                      child: TextButton.icon(
                        key: const ValueKey('pa-incognito-button'),
                        onPressed: _rotatingTopic ? null : _toggleIncognito,
                        style: TextButton.styleFrom(
                          foregroundColor: colors.onSurface,
                          backgroundColor: colors.surfaceContainerHighest,
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                          minimumSize: const Size(0, 28),
                          shape: const StadiumBorder(),
                          textStyle: const TextStyle(fontSize: 12),
                        ),
                        icon: const Icon(Icons.close_rounded, size: 12),
                        label: Text(s.paExitIncognito),
                      ),
                    )
                  else
                    IconButton(
                      key: const ValueKey('pa-incognito-button'),
                      tooltip: s.paIncognito,
                      constraints: const BoxConstraints.tightFor(
                        width: 36,
                        height: 36,
                      ),
                      padding: EdgeInsets.zero,
                      onPressed: _rotatingTopic ? null : _toggleIncognito,
                      icon: _rotatingTopic
                          ? SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(
                                strokeWidth: 1.8,
                                color: colors.primary,
                              ),
                            )
                          : Icon(
                              Icons.visibility_off_outlined,
                              size: 17,
                              color: colors.onSurface,
                            ),
                    ),
                  Container(
                    width: 0.7,
                    height: 16,
                    color: dark
                        ? Colors.white.withValues(alpha: .12)
                        : Colors.black.withValues(alpha: .08),
                  ),
                ],
                IconButton(
                  key: const ValueKey('pa-refresh-button'),
                  tooltip: s.glassLiveSync,
                  constraints: const BoxConstraints.tightFor(
                    width: 36,
                    height: 36,
                  ),
                  padding: EdgeInsets.zero,
                  onPressed: _refreshAll,
                  icon: Icon(
                    Icons.refresh_rounded,
                    size: 18,
                    color: colors.onSurface,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTasksTab(
    BuildContext context,
    AppStrings s,
    ColorScheme colors, {
    required bool paUnsupported,
  }) {
    final proposalsAsync = ref.watch(paProposalsProvider);
    final botTasksAsync = ref.watch(botTasksProvider);

    final paProposals = paUnsupported
        ? const <PaProposal>[]
        : (proposalsAsync.valueOrNull?.data ?? const <PaProposal>[]);

    final proposalIds = paProposals.map((p) => p.id).toSet();
    final allBotTasks = (botTasksAsync.valueOrNull ?? const <BotTask>[])
        .where((t) => !proposalIds.contains(t.id))
        .toList(growable: false);
    final pendingPa = paProposals
        .where((p) => p.isPending)
        .toList(growable: false);
    final pendingBotTasks = allBotTasks
        .where((t) => t.status == BotTaskStatus.needsUser)
        .toList(growable: false);
    final inProgressBotTasks = allBotTasks
        .where((t) => t.status == BotTaskStatus.inProgress)
        .toList(growable: false);
    final waitingBotTasks = allBotTasks
        .where((t) => t.status == BotTaskStatus.waiting)
        .toList(growable: false);

    final pendingTotal = pendingPa.length + pendingBotTasks.length;
    final inProgressTotal = inProgressBotTasks.length;
    final waitingTotal = waitingBotTasks.length;
    final allTotal = paProposals.length + allBotTasks.length;

    final reflections = pendingPa.where((p) {
      final evidence = p.payload['evidence'];
      return p.id.startsWith('task-pa-') &&
          (p.category == 'architecture_smell' || p.category == 'verification_dod') &&
          evidence is Map && evidence['commits'] is List;
    }).toSet();
    final canFold = _taskFilter == UnifiedTaskFilter.pending && reflections.length > 1;
    final visibleProposals = switch (_taskFilter) {
      UnifiedTaskFilter.pending when canFold && !_showReflections =>
        pendingPa.where((p) => !reflections.contains(p)).toList(growable: false),
      UnifiedTaskFilter.pending => pendingPa,
      UnifiedTaskFilter.inProgress => const <PaProposal>[],
      UnifiedTaskFilter.waiting => const <PaProposal>[],
      UnifiedTaskFilter.all => paProposals,
    };
    final visibleBotTasks = switch (_taskFilter) {
      UnifiedTaskFilter.pending => pendingBotTasks,
      UnifiedTaskFilter.inProgress => inProgressBotTasks,
      UnifiedTaskFilter.waiting => waitingBotTasks,
      UnifiedTaskFilter.all => allBotTasks,
    };

    String chipLabel(String base, int count) =>
        count > 0 ? '$base $count' : base;

    final isInitialLoading =
        (proposalsAsync.isLoading && !paUnsupported && paProposals.isEmpty) &&
        (botTasksAsync.isLoading && allBotTasks.isEmpty);
    final devices =
        ref.watch(
          paStateProvider.select((v) => v.valueOrNull?.data?.devices),
        ) ??
        const <PaDeviceSummary>[];
    final dispatchItems = paDispatchItemsFor(devices: devices);

    return Column(
      children: [
        const PaDecisionBar(),
        if (dispatchItems.isNotEmpty)
          PaActiveDispatchesBar(
            items: dispatchItems,
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            onTap: () => showPaDispatchesSheet(
              context,
              items: dispatchItems,
              onOpenSession: _openSessionById,
            ),
          ),
        if (_proposalConflict != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
            child: _PaCasConflictBanner(
              bannerKey: const ValueKey('pa-proposal-conflict-banner'),
              retryKey: const ValueKey('pa-proposal-conflict-retry'),
              dismissKey: const ValueKey('pa-proposal-conflict-dismiss'),
              subtitle: _proposalConflict!.proposal.title,
              busy: _retryingConflict,
              onRetry: _retryProposalConflict,
              onDismiss: () => setState(() => _proposalConflict = null),
            ),
          ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
          child: Row(
            children: [
              _FilterChipButton(
                key: const ValueKey('pa-tasks-filter-pending'),
                label: chipLabel(s.paTasksFilterPending, pendingTotal),
                selected: _taskFilter == UnifiedTaskFilter.pending,
                onTap: () => _selectTaskFilter(UnifiedTaskFilter.pending),
              ),
              const SizedBox(width: 7),
              _FilterChipButton(
                key: const ValueKey('pa-tasks-filter-in_progress'),
                label: chipLabel(s.paTasksFilterInProgress, inProgressTotal),
                selected: _taskFilter == UnifiedTaskFilter.inProgress,
                onTap: () => _selectTaskFilter(UnifiedTaskFilter.inProgress),
              ),
              const SizedBox(width: 7),
              _FilterChipButton(
                key: const ValueKey('pa-tasks-filter-waiting'),
                label: chipLabel(s.paTasksFilterWaiting, waitingTotal),
                selected: _taskFilter == UnifiedTaskFilter.waiting,
                onTap: () => _selectTaskFilter(UnifiedTaskFilter.waiting),
              ),
              const SizedBox(width: 7),
              _FilterChipButton(
                key: const ValueKey('pa-tasks-filter-all'),
                label: chipLabel(s.paFilterAll, allTotal),
                selected: _taskFilter == UnifiedTaskFilter.all,
                onTap: () => _selectTaskFilter(UnifiedTaskFilter.all),
              ),
            ],
          ),
        ),
        if (canFold)
          TextButton.icon(
            key: const ValueKey('pa-toggle-reflections'),
            icon: Icon(_showReflections ? Icons.expand_less : Icons.expand_more),
            label: Text(chipLabel(s.alter.daily, reflections.length)),
            onPressed: () => setState(() => _showReflections = !_showReflections),
          ),
        Expanded(
          child: isInitialLoading
              ? const Center(child: CircularProgressIndicator())
              : RefreshIndicator(
                  onRefresh: _refreshAll,
                  child: !canFold && visibleProposals.isEmpty && visibleBotTasks.isEmpty
                      ? ListView(
                          physics: const AlwaysScrollableScrollPhysics(),
                          padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
                          children: [
                            GlassSurface(
                              radius: 18,
                              blur: false,
                              padding: const EdgeInsets.all(18),
                              child: Center(
                                child: Text(
                                  _taskFilter == UnifiedTaskFilter.pending
                                      ? s.paTasksEmptyPending
                                      : s.paTasksEmptyFiltered,
                                  style: TextStyle(
                                    fontSize: 13.5,
                                    color: colors.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        )
                      : ListView.separated(
                          physics: const AlwaysScrollableScrollPhysics(),
                          padding: const EdgeInsets.fromLTRB(16, 2, 16, 24),
                          itemCount:
                              visibleProposals.length + visibleBotTasks.length,
                          separatorBuilder: (_, _) =>
                              const SizedBox(height: 10),
                          itemBuilder: (context, index) {
                            if (index < visibleProposals.length) {
                              final proposal = visibleProposals[index];
                              return _PaProposalCard(
                                proposal: proposal,
                                busy: _reviewingIds.contains(proposal.id),
                                onAction: (action) =>
                                    _reviewProposal(proposal, action),
                              );
                            }
                            final task =
                                visibleBotTasks[index -
                                    visibleProposals.length];
                            return BotTaskCard(
                              key: ValueKey('task-${task.id}'),
                              task: task,
                              busy: _busyBotTaskIds.contains(task.id),
                              onProposal: (action) => _runBotTaskAction(
                                task.id,
                                () => ref
                                    .read(botTasksProvider.notifier)
                                    .reviewProposal(task.id, action),
                                fallback: s.reviewFailed,
                              ),
                              onReview: (approve, note) => _runBotTaskAction(
                                task.id,
                                () => ref
                                    .read(botTasksProvider.notifier)
                                    .review(
                                      task.id,
                                      approve: approve,
                                      note: note,
                                    ),
                                fallback: s.reviewFailed,
                              ),
                              onStatus: (status, reason) => _runBotTaskAction(
                                task.id,
                                () => ref
                                    .read(botTasksProvider.notifier)
                                    .updateStatus(
                                      task.id,
                                      status,
                                      reason: reason,
                                    ),
                                fallback: s.updateFailed,
                              ),
                              onOpen: () => _openBotTaskDetail(task),
                            );
                          },
                        ),
                ),
        ),
      ],
    );
  }

  /// `偏好与标准` tab: only PA Memory Archive (taste cards, DoD, evolution
  /// evaluation / rollback). Shared memory pending review and library are no
  /// longer mixed in; the jump entry opens the standalone `/memory` route.
  Widget _buildStandardsTab(AppStrings s) {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
          child: SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              key: const ValueKey('pa-open-shared-memory'),
              icon: const Icon(Icons.open_in_new_rounded, size: 17),
              label: Text(s.paOpenSharedMemory),
              onPressed: () => context.push('/memory'),
            ),
          ),
        ),
        const Expanded(child: PaMemoryArchiveBody()),
      ],
    );
  }

  Widget _buildPartnersTab(
    BuildContext context,
    AppStrings s,
    ColorScheme colors,
  ) {
    final stateAsync = ref.watch(paStateProvider);
    return stateAsync.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (err, _) => _PaErrorCard(
        message: '$err',
        onRetry: () => ref.read(paStateProvider.notifier).refresh(),
      ),
      data: (result) {
        if (result.unsupported) {
          return _PaUnsupportedCard(onRetry: _refreshAll);
        }
        final devices = result.data?.devices ?? const <PaDeviceSummary>[];
        final dispatchItems = paDispatchItemsFor(devices: devices);
        if (devices.isEmpty) {
          return ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
            children: [
              GlassSurface(
                radius: 18,
                blur: false,
                padding: const EdgeInsets.all(18),
                child: Center(
                  child: Text(
                    s.paPartnersEmpty,
                    style: TextStyle(
                      fontSize: 13.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ),
            ],
          );
        }
        return Column(
          children: [
            if (dispatchItems.isNotEmpty)
              PaActiveDispatchesBar(
                items: dispatchItems,
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                onTap: () => showPaDispatchesSheet(
                  context,
                  items: dispatchItems,
                  onOpenSession: _openSessionById,
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: _refreshAll,
                child: ListView.separated(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
                  itemCount: devices.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 10),
                  itemBuilder: (context, index) => _PaDeviceCard(
                    device: devices[index],
                    onSelectPartner: _commandPartnerInChat,
                  ),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class _FilterChipButton extends StatelessWidget {
  const _FilterChipButton({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(10),
          color: selected
              ? colors.primary.withValues(alpha: dark ? .20 : .12)
              : (dark
                    ? Colors.white.withValues(alpha: .05)
                    : colors.onSurface.withValues(alpha: .04)),
          border: Border.all(
            color: selected
                ? colors.primary.withValues(alpha: dark ? .36 : .28)
                : Colors.transparent,
            width: .7,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
            color: selected ? colors.primary : colors.onSurfaceVariant,
          ),
        ),
      ),
    );
  }
}

class _PaProposalCard extends StatelessWidget {
  const _PaProposalCard({
    required this.proposal,
    required this.busy,
    required this.onAction,
  });

  final PaProposal proposal;
  final bool busy;
  final ValueChanged<PaReviewAction> onAction;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final risk = proposal.riskLevel;
    final isMediumOrHigh = risk == 'medium' || risk == 'high';
    final dotColor = isMediumOrHigh
        ? (dark ? KillLaColors.warning : KillLaColors.lightWarning)
        : colors.primary;

    final sourceParts = <String>[
      if (proposal.partnerName != null) proposal.partnerName!,
      if (proposal.targetDeviceId != null &&
          proposal.targetDeviceId!.trim().isNotEmpty)
        proposal.targetDeviceId!.trim(),
      if (proposal.category.isNotEmpty)
        s.paProposalCategoryLabel(proposal.category),
    ];
    final patchSummary = proposal.configPatchSummary;

    return GlassSurface(
      key: ValueKey('pa-proposal-card-${proposal.id}'),
      radius: 18,
      blur: false,
      borderColor: proposal.isPending
          ? colors.primary.withValues(alpha: dark ? .24 : .18)
          : null,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 11),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: dotColor,
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  sourceParts.join(' · '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                s.paProposalStatusLabel(
                  proposal.status,
                  proposal.payload['action_taken'],
                ),
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w500,
                  color: colors.onSurfaceVariant,
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            proposal.title == proposal.category
                ? s.paProposalCategoryLabel(proposal.category)
                : proposal.title,
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              color: colors.onSurface,
              height: 1.35,
            ),
          ),
          if (proposal.category == 'architecture_smell' &&
              proposal.payload['evidence'] is Map)
            Text(
              [
                for (final key in [
                  'workspace',
                  'module',
                  'commits',
                  'diagnosis',
                ])
                  if ((proposal.payload['evidence'] as Map)[key]
                      case final Object value)
                    value is List
                        ? value.whereType<String>().join(' · ')
                        : value.toString(),
              ].join('\n'),
              style: Theme.of(context).textTheme.bodySmall,
            ),
          if (proposal.detail.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(
              proposal.detail,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12,
                color: colors.onSurfaceVariant,
                height: 1.4,
              ),
            ),
          ],
          if (proposal.evidence.isNotEmpty &&
              proposal.evidence.trim() != proposal.detail) ...[
            const SizedBox(height: 4),
            Text(
              proposal.evidence.trim(),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 11,
                color: colors.onSurfaceVariant.withValues(alpha: .82),
              ),
            ),
          ],
          if (patchSummary != null) ...[
            const SizedBox(height: 7),
            Container(
              key: ValueKey('pa-proposal-patch-${proposal.id}'),
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
              decoration: BoxDecoration(
                color: dark
                    ? Colors.white.withValues(alpha: .04)
                    : colors.onSurface.withValues(alpha: .035),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(
                  color: dark
                      ? Colors.white.withValues(alpha: .07)
                      : colors.onSurface.withValues(alpha: .07),
                  width: .6,
                ),
              ),
              child: Text(
                patchSummary,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontFamily: 'Menlo',
                  fontSize: 11,
                  height: 1.4,
                  color: colors.onSurface.withValues(alpha: .84),
                ),
              ),
            ),
          ],
          if (proposal.isPending) ...[
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      _ActionPill(
                        key: ValueKey('pa-act-approve-${proposal.id}'),
                        label: s.paActionApproveOnce,
                        style: _ActionPillStyle.primary,
                        busy: busy,
                        onTap: () => onAction(PaReviewAction.approveOnce),
                      ),
                      _ActionPill(
                        key: ValueKey('pa-act-draft-${proposal.id}'),
                        label: s.paActionDraftWorktree,
                        style: _ActionPillStyle.secondary,
                        busy: busy,
                        onTap: () => onAction(PaReviewAction.draftWorktree),
                      ),
                      _ActionPill(
                        key: ValueKey('pa-act-discuss-${proposal.id}'),
                        label: s.paActionDiscuss,
                        style: _ActionPillStyle.accentSoft,
                        busy: busy,
                        onTap: () => onAction(PaReviewAction.discussWithPa),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Row(
              children: [
                _ActionPill(
                  key: ValueKey('pa-act-trust-${proposal.id}'),
                  label: s.paActionTrustCategory,
                  style: _ActionPillStyle.subtleText,
                  busy: busy,
                  onTap: () => onAction(PaReviewAction.trustCategoryL3),
                ),
                const SizedBox(width: 8),
                _ActionPill(
                  key: ValueKey('pa-act-ignore-${proposal.id}'),
                  label: s.paActionIgnoreDemote,
                  style: _ActionPillStyle.subtleText,
                  busy: busy,
                  onTap: () => onAction(PaReviewAction.ignoreDemote),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

enum _ActionPillStyle { primary, secondary, accentSoft, subtleText }

class _ActionPill extends StatelessWidget {
  const _ActionPill({
    super.key,
    required this.label,
    required this.style,
    required this.busy,
    required this.onTap,
  });

  final String label;
  final _ActionPillStyle style;
  final bool busy;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    final Color bg;
    final Color fg;
    final Color border;
    switch (style) {
      case _ActionPillStyle.primary:
        bg = colors.primary;
        fg = colors.onPrimary;
        border = Colors.transparent;
      case _ActionPillStyle.secondary:
        bg = dark
            ? Colors.white.withValues(alpha: .07)
            : colors.onSurface.withValues(alpha: .05);
        fg = colors.onSurface;
        border = dark
            ? Colors.white.withValues(alpha: .10)
            : colors.onSurface.withValues(alpha: .08);
      case _ActionPillStyle.accentSoft:
        bg = colors.primary.withValues(alpha: dark ? .16 : .10);
        fg = colors.primary;
        border = colors.primary.withValues(alpha: dark ? .32 : .24);
      case _ActionPillStyle.subtleText:
        bg = Colors.transparent;
        fg = colors.onSurfaceVariant;
        border = Colors.transparent;
    }

    return InkWell(
      borderRadius: BorderRadius.circular(9),
      onTap: busy ? null : onTap,
      child: Container(
        padding: EdgeInsets.symmetric(
          horizontal: style == _ActionPillStyle.subtleText ? 6 : 10,
          vertical: 6,
        ),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(9),
          border: border == Colors.transparent
              ? null
              : Border.all(color: border, width: .7),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: style == _ActionPillStyle.subtleText
                ? FontWeight.w500
                : FontWeight.w600,
            color: busy ? fg.withValues(alpha: .45) : fg,
          ),
        ),
      ),
    );
  }
}

class _PaDeviceCard extends StatelessWidget {
  const _PaDeviceCard({
    required this.device,
    required this.onSelectPartner,
  });

  final PaDeviceSummary device;
  final void Function(PaDeviceSummary device, PaPartnerSummary partner)
  onSelectPartner;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    return GlassSurface(
      key: ValueKey('pa-device-card-${device.deviceId}'),
      radius: 18,
      blur: false,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: device.online
                      ? colors.primary
                      : colors.onSurfaceVariant.withValues(alpha: .45),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  [device.displayName, ?device.osArch].join(' · '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurface,
                  ),
                ),
              ),
              Text(
                device.online ? s.paDeviceOnline : s.paDeviceOffline,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w500,
                  color: device.online
                      ? colors.primary
                      : colors.onSurfaceVariant,
                ),
              ),
            ],
          ),
          if (device.partners.isNotEmpty) ...[
            const SizedBox(height: 10),
            for (var i = 0; i < device.partners.length; i++) ...[
              if (i > 0)
                Divider(
                  height: 1,
                  thickness: 0.5,
                  color: dark
                      ? Colors.white.withValues(alpha: .06)
                      : Colors.black.withValues(alpha: .05),
                ),
              _PaPartnerRow(
                key: ValueKey(
                  'pa-partner-row-${device.deviceId}-${device.partners[i].botId}',
                ),
                partner: device.partners[i],
                deviceOnline: device.online,
                onTap: () => onSelectPartner(device, device.partners[i]),
              ),
            ],
          ],
          if (device.partnerTasks.isNotEmpty) ...[
            if (device.partners.isNotEmpty) ...[
              const SizedBox(height: 6),
              Divider(
                height: 1,
                thickness: 0.5,
                color: dark
                    ? Colors.white.withValues(alpha: .07)
                    : Colors.black.withValues(alpha: .06),
              ),
            ],
            const SizedBox(height: 8),
            for (final task in device.partnerTasks)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  children: [
                    Container(
                      width: 5,
                      height: 5,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: task.idle
                            ? colors.onSurfaceVariant.withValues(alpha: .45)
                            : colors.primary,
                      ),
                    ),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Text(
                        task.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          color: colors.onSurface,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      task.idle ? s.paTaskIdle : s.paTaskActive,
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.onSurfaceVariant,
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

class _PaPartnerRow extends StatelessWidget {
  const _PaPartnerRow({
    super.key,
    required this.partner,
    required this.deviceOnline,
    required this.onTap,
  });

  final PaPartnerSummary partner;
  final bool deviceOnline;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final subtitle = partner.subtitle;
    final isBusy = partner.isBusy;
    final statusText = partner.busyTasks > 0
        ? s.paPartnerBusyCount(partner.busyTasks)
        : (isBusy ? s.paTaskActive : s.paPartnerIdle);
    final dotColor = !deviceOnline
        ? colors.onSurfaceVariant.withValues(alpha: .40)
        : (isBusy
              ? colors.primary
              : colors.primary.withValues(alpha: .45));

    return InkWell(
      borderRadius: BorderRadius.circular(12),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 2),
        child: Row(
          children: [
            Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: colors.primary.withValues(alpha: dark ? .18 : .11),
                border: Border.all(
                  color: colors.primary.withValues(alpha: dark ? .30 : .20),
                  width: .7,
                ),
              ),
              child: Text(
                partner.initial,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w700,
                  color: colors.primary,
                ),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          partner.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurface,
                          ),
                        ),
                      ),
                      const SizedBox(width: 7),
                      Container(
                        width: 5.5,
                        height: 5.5,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: dotColor,
                        ),
                      ),
                      const SizedBox(width: 4),
                      Text(
                        statusText,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: isBusy ? FontWeight.w600 : FontWeight.w400,
                          color: isBusy && deviceOnline
                              ? colors.primary
                              : colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                  if (subtitle != null) ...[
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(width: 6),
            Icon(
              Icons.chevron_right_rounded,
              size: 18,
              color: colors.onSurfaceVariant.withValues(alpha: .65),
            ),
          ],
        ),
      ),
    );
  }
}

class _PaUnsupportedCard extends StatelessWidget {
  const _PaUnsupportedCard({required this.onRetry});

  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
      children: [
        GlassSurface(
          key: const ValueKey('pa-unsupported-card'),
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
              const SizedBox(height: 12),
              TextButton(
                onPressed: onRetry,
                child: Text(s.glassLiveSync),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _PaCasConflictBanner extends StatelessWidget {
  const _PaCasConflictBanner({
    required this.bannerKey,
    required this.retryKey,
    required this.dismissKey,
    required this.subtitle,
    required this.busy,
    required this.onRetry,
    required this.onDismiss,
  });

  final Key bannerKey;
  final Key retryKey;
  final Key dismissKey;
  final String subtitle;
  final bool busy;
  final VoidCallback onRetry;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final accent = dark ? KillLaColors.warning : KillLaColors.lightWarning;

    return GlassSurface(
      key: bannerKey,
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
                key: dismissKey,
                borderRadius: BorderRadius.circular(10),
                onTap: busy ? null : onDismiss,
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
          if (subtitle.trim().isNotEmpty) ...[
            const SizedBox(height: 3),
            Text(
              subtitle.trim(),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
            ),
          ],
          const SizedBox(height: 9),
          Row(
            children: [
              FilledButton.tonal(
                key: retryKey,
                style: FilledButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 8,
                  ),
                  minimumSize: const Size(0, 32),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: busy ? null : onRetry,
                child: busy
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
        ],
      ),
    );
  }
}

class _PaErrorCard extends StatelessWidget {
  const _PaErrorCard({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
      children: [
        GlassSurface(
          radius: 18,
          blur: false,
          padding: const EdgeInsets.all(18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                message,
                style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant),
              ),
              const SizedBox(height: 10),
              TextButton(onPressed: onRetry, child: Text(s.glassLiveSync)),
            ],
          ),
        ),
      ],
    );
  }
}
