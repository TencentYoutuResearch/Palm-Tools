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

import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../bots/bot_avatar.dart';
import 'pa_system_input.dart';
import 'unified_activity_feed.dart';
import 'pa_quote.dart';
import '../sessions/session_detail_screen.dart';
import 'pa_chat_view.dart';
import 'pa_alter_ego_sheet.dart';
import 'pa_dispatches_sheet.dart';
import 'pa_entry_card.dart';
import 'pa_memory_screen.dart';

enum PaCockpitTab { chat, tasks, partners, memory }

/// Legacy `/pa?sub=...` deep links. All sub values now land on the standards
/// tab (archive body + shared-memory jump entry); kept so old links still parse.
enum PaMemorySubTab { pending, library, archive }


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
  PaQuote? _activityQuote;
  PaMentionDraft? _pendingMention;
  int _mentionNonce = 0;
  bool _rotatingTopic = false;
  String? _partnerDeviceFilter;
  String _partnerStatusFilter = 'all';
  @override
  void initState() {
    super.initState();
    _tab = widget.initialTab;
    _chatVisited = _tab == PaCockpitTab.chat;
  }

  Future<void> _refreshAll() async {
    ref.invalidate(activityPageProvider);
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

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final paUnsupported =
        ref.watch(
          paStateProvider.select((v) => v.valueOrNull?.unsupported == true),
        ) ||
        ref.watch(
          paProposalsProvider.select(
            (v) => v.valueOrNull?.unsupported == true,
          ),
        );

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
            Consumer(
              builder: (context, ref, _) {
                final devices = ref.watch(
                  paStateProvider.select(
                    (v) =>
                        v.valueOrNull?.data?.devices ??
                        const <PaDeviceSummary>[],
                  ),
                );
                return _buildTopBar(
                  context,
                  s,
                  colors,
                  devices,
                  showNewTopic: _tab == PaCockpitTab.chat && !paUnsupported,
                );
              },
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
              child: Consumer(
                builder: (context, ref, _) {
                  final actionCount = ref.watch(
                    activityProvider.select(
                      (v) => v.valueOrNull?['summary']?['action_count'] as int?,
                    ),
                  );
                  final tasksPendingCount =
                      actionCount ??
                      paReviewCount(
                        paUnsupported
                            ? null
                            : ref.watch(
                                paStateProvider.select(
                                  (v) => v.valueOrNull?.data,
                                ),
                              ),
                        ref.watch(
                          botTasksProvider.select(
                            (v) => v.valueOrNull ?? const [],
                          ),
                        ),
                      );
                  final tasksLabel = tasksPendingCount > 0
                      ? '${s.paTabTasks} $tasksPendingCount'
                      : s.paTabTasks;
                  return GlassSegmentedControl<PaCockpitTab>(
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
                  );
                },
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
                      : Column(
                          children: [
                            Expanded(
                              child: PaChatStreamView(
                                activityQuote: _activityQuote,
                                pendingMention: _pendingMention,
                                onMentionConsumed: () {
                                  if (mounted && _pendingMention != null) {
                                    setState(() => _pendingMention = null);
                                  }
                                },
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  if (_tab != PaCockpitTab.chat)
                    switch (_tab) {
                      PaCockpitTab.chat => const SizedBox.shrink(),
                      PaCockpitTab.tasks => UnifiedActivityFeed(
                        openSession: _openSessionById,
                        discuss: (quote) => setState(() {
                          _activityQuote = quote;
                          _chatVisited = true;
                          _tab = PaCockpitTab.chat;
                        }),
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
                if (showNewTopic && !incognito)
                  IconButton(
                    key: const ValueKey('pa-open-collaboration'),
                    tooltip: s.paActiveDispatchesTitle,
                    icon: const Icon(Icons.hub_outlined, size: 20),
                    onPressed: () => showPaDispatchesSheet(
                      context,
                      devices: devices,
                      items: paDispatchItemsFor(devices: devices, sessions: ref.read(sessionsProvider).valueOrNull ?? const []),
                      collabs: ref.read(paStateProvider).valueOrNull?.data?.recentCollabs ?? const [],
                      onPartner: _commandPartnerInChat,
                      onOpenSession: _openSessionById,
                    ),
                  ),
                IconButton(
                  tooltip: s.alter.ego,
                  icon: Icon(Icons.tune_rounded, color: colors.primary, size: 21),
                  onPressed: () => showModalBottomSheet<void>(
                    context: context,
                    isScrollControlled: true,
                    useSafeArea: true,
                    clipBehavior: Clip.antiAlias,
                    builder: (_) => const FractionallySizedBox(
                      heightFactor: .94,
                      child: ScaffoldMessenger(child: PaAlterEgoScreen()),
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
        final dispatchItems = paDispatchItemsFor(devices: devices, sessions: ref.watch(sessionsProvider).valueOrNull ?? const []);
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
        var totalPartners = 0;
        var healthyPartners = 0;
        var alertPartners = 0;
        var idlePartners = 0;
        for (final dev in devices) {
          for (final p in dev.partners) {
            totalPartners++;
            if (p.hasAlert) alertPartners++;
            if (dev.online && !p.hasAlert) healthyPartners++;
            if (!dev.online || (!p.isBusy && p.effectiveTokens24h == 0)) {
              idlePartners++;
            }
          }
        }
        final healthPct = totalPartners > 0
            ? ((healthyPartners / totalPartners) * 100).round()
            : 100;
        final filteredDevices = devices
            .where(
              (d) =>
                  _partnerDeviceFilter == null ||
                  d.deviceId == _partnerDeviceFilter,
            )
            .toList(growable: false);

        return Column(
          children: [
            if (dispatchItems.isNotEmpty)
              PaActiveDispatchesBar(
                items: dispatchItems,
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                onTap: () => showPaDispatchesSheet(
                  context,
                  items: dispatchItems,
                  devices: devices,
                  collabs: result.data?.recentCollabs ?? const [],
                  onOpenSession: _openSessionById,
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: _refreshAll,
                child: SingleChildScrollView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                    // 2x2 GlassSurface fleet health summary grid
                    Row(
                      children: [
                        Expanded(
                          child: _FleetKpiTile(
                            label: s.paFleetHealth,
                            value: '$healthPct%',
                            sub: '$healthyPartners/$totalPartners',
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: _FleetKpiTile(
                            label: s.paFleetInFlight,
                            value: '${dispatchItems.length}',
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: _FleetKpiTile(
                            label: s.paFleetAlerts,
                            value: '$alertPartners',
                            warn: alertPartners > 0,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: _FleetKpiTile(
                            label: s.paFleetIdle,
                            value: '$idlePartners',
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    // Horizontal device filter pills
                    SizedBox(
                      height: 34,
                      child: ListView(
                        scrollDirection: Axis.horizontal,
                        children: [
                          Padding(
                            padding: const EdgeInsets.only(right: 6),
                            child: ChoiceChip(
                              label: Text(
                                '${s.paFleetAllDevices} (${devices.length})',
                                style: const TextStyle(fontSize: 12),
                              ),
                              selected: _partnerDeviceFilter == null,
                              onSelected: (_) =>
                                  setState(() => _partnerDeviceFilter = null),
                            ),
                          ),
                          for (final d in devices)
                            Padding(
                              padding: const EdgeInsets.only(right: 6),
                              child: ChoiceChip(
                                avatar: Icon(
                                  Icons.circle,
                                  size: 8,
                                  color: d.online
                                      ? const Color(0xFF16A34A)
                                      : colors.onSurfaceVariant,
                                ),
                                label: Text(
                                  d.displayName,
                                  style: const TextStyle(fontSize: 12),
                                ),
                                selected: _partnerDeviceFilter == d.deviceId,
                                onSelected: (_) => setState(
                                  () => _partnerDeviceFilter = d.deviceId,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 8),
                    GlassSegmentedControl<String>(
                      selected: _partnerStatusFilter,
                      onChanged: (v) => setState(() => _partnerStatusFilter = v),
                      segments: [
                        (value: 'all', label: s.paFleetFilterAll, key: null),
                        (value: 'busy', label: s.paFleetFilterBusy, key: null),
                        (value: 'alert', label: s.paFleetFilterAlert, key: null),
                        (value: 'ready', label: s.paFleetFilterReady, key: null),
                        (value: 'offline', label: s.paFleetFilterOffline, key: null),
                      ],
                    ),
                    const SizedBox(height: 10),
                    for (final dev in filteredDevices) ...[
                      _PaDeviceCard(
                        device: dev,
                        statusFilter: _partnerStatusFilter,
                        onSelectPartner: _commandPartnerInChat,
                      ),
                      const SizedBox(height: 10),
                    ],
                  ],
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

class _FleetKpiTile extends StatelessWidget {
  const _FleetKpiTile({
    required this.label,
    required this.value,
    this.sub,
    this.warn = false,
  });

  final String label;
  final String value;
  final String? sub;
  final bool warn;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final warnColor = dark ? const Color(0xFFF5B942) : const Color(0xFFD97706);
    return GlassSurface(
      radius: 14,
      blur: false,
      borderColor: warn ? warnColor.withValues(alpha: 0.36) : null,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
          ),
          const SizedBox(height: 3),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              Text(
                value,
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: warn ? warnColor : colors.onSurface,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              if (sub != null) ...[
                const SizedBox(width: 5),
                Text(
                  sub!,
                  style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _PaDeviceCard extends StatelessWidget {
  const _PaDeviceCard({
    required this.device,
    required this.onSelectPartner,
    this.statusFilter = 'all',
  });

  final PaDeviceSummary device;
  final String statusFilter;
  final void Function(PaDeviceSummary device, PaPartnerSummary partner)
  onSelectPartner;

  bool _matches(PaPartnerSummary p) => switch (statusFilter) {
    'busy' => device.online && p.isBusy,
    'alert' => p.hasAlert,
    'ready' => device.online && !p.isBusy && !p.hasAlert,
    'offline' => !device.online,
    _ => true,
  };

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final visiblePartners = device.partners.where(_matches).toList(growable: false);
    if (statusFilter != 'all' && visiblePartners.isEmpty) {
      return const SizedBox.shrink();
    }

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
          if (visiblePartners.isNotEmpty) ...[
            const SizedBox(height: 10),
            for (var i = 0; i < visiblePartners.length; i++) ...[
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
                  'pa-partner-row-${device.deviceId}-${visiblePartners[i].botId}',
                ),
                partner: visiblePartners[i],
                collabs: device.recentCollabs
                    .where((c) => c.botId == visiblePartners[i].botId)
                    .toList(growable: false),
                deviceOnline: device.online,
                onTap: () => onSelectPartner(device, visiblePartners[i]),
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
                        cleanPaSummary(task.label),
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
    this.collabs = const [],
  });

  final List<PaCollabEntry> collabs;
  final PaPartnerSummary partner;
  final bool deviceOnline;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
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
            BotAvatar(botId: partner.botId, size: 34),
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
                      if (partner.degraded) ...[
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5.5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(5),
                            color: const Color(0xFFD97706).withValues(alpha: 0.14),
                          ),
                          child: Text(
                            s.paFleetDegraded,
                            style: const TextStyle(
                              fontSize: 10,
                              fontWeight: FontWeight.w600,
                              color: Color(0xFFD97706),
                            ),
                          ),
                        ),
                      ],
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
                  if (partner.quotaPressure != null) ...[
                    const SizedBox(height: 5),
                    Builder(
                      builder: (_) {
                        final pct = (partner.quotaPressure! * 100).round().clamp(0, 100);
                        final high = pct >= 80;
                        final barColor = high
                            ? const Color(0xFFD97706)
                            : pct <= 35
                            ? const Color(0xFF16A34A)
                            : colors.primary;
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              mainAxisAlignment: MainAxisAlignment.spaceBetween,
                              children: [
                                Text(
                                  high ? s.paFleetQuotaHigh : s.paFleetQuotaHealthy,
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    fontWeight: high ? FontWeight.w600 : FontWeight.w400,
                                    color: high ? barColor : colors.onSurfaceVariant,
                                  ),
                                ),
                                Text(
                                  '$pct%',
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    fontWeight: FontWeight.w600,
                                    color: high ? barColor : colors.onSurface,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 3),
                            ClipRRect(
                              borderRadius: BorderRadius.circular(999),
                              child: LinearProgressIndicator(
                                value: pct / 100.0,
                                minHeight: 4,
                                color: barColor,
                                backgroundColor: colors.outlineVariant.withValues(alpha: 0.25),
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ],
                  if (collabs.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      s.paCollabSummary(
                        collabs.length,
                        collabs.where((c) => c.inProgress).length,
                        collabs.where((c) => c.returned).length,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11,
                        color: colors.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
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
