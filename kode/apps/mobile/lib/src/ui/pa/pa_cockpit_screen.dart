/// PA Cockpit screen (Scheme A): Chat / Inbox / Partners segmented glass view
/// with top-right Memory Archive circular glass button.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../glass.dart';
import '../theme.dart';
import 'pa_entry_card.dart';

enum PaCockpitTab { chat, inbox, partners }

class PaCockpitScreen extends ConsumerStatefulWidget {
  const PaCockpitScreen({super.key, this.initialTab = PaCockpitTab.inbox});

  final PaCockpitTab initialTab;

  @override
  ConsumerState<PaCockpitScreen> createState() => _PaCockpitScreenState();
}

class _PaCockpitScreenState extends ConsumerState<PaCockpitScreen> {
  late PaCockpitTab _tab;
  final TextEditingController _chatCtrl = TextEditingController();
  final FocusNode _chatFocus = FocusNode();
  PaProposal? _contextProposal;
  final Set<String> _reviewingIds = <String>{};
  bool _sending = false;

  @override
  void initState() {
    super.initState();
    _tab = widget.initialTab;
  }

  @override
  void dispose() {
    _chatCtrl.dispose();
    _chatFocus.dispose();
    super.dispose();
  }

  Future<void> _refreshAll() async {
    await Future.wait([
      ref.read(paStateProvider.notifier).refresh(),
      ref.read(paProposalsProvider.notifier).refresh(),
    ]);
  }

  Future<void> _sendMessage() async {
    final text = _chatCtrl.text.trim();
    if (text.isEmpty || _sending) return;
    final contextProposal = _contextProposal;
    setState(() {
      _sending = true;
      _chatCtrl.clear();
      _contextProposal = null;
    });
    try {
      await ref
          .read(paChatProvider.notifier)
          .send(text: text, contextProposal: contextProposal);
    } on ApiException catch (error) {
      if (!mounted) return;
      final s = AppStrings.of(context);
      final message = ApiClient.isPaUnsupportedError(error)
          ? s.paUnsupportedShort
          : error.detail.isNotEmpty
          ? error.detail
          : error.error;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('$error')));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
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
    } on ApiException catch (error) {
      if (!mounted) return;
      final s = AppStrings.of(context);
      final msg = error.status == 409
          ? s.paConflictRefreshed
          : (error.detail.isNotEmpty ? error.detail : error.error);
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

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final stateAsync = ref.watch(paStateProvider);
    final proposalsAsync = ref.watch(paProposalsProvider);
    final stateResult = stateAsync.valueOrNull;
    final stateData = stateResult?.data;
    final unsupported =
        stateResult?.unsupported == true ||
        proposalsAsync.valueOrNull?.unsupported == true;
    final pendingCount = stateData?.pendingProposalsCount ?? 0;
    final devices = stateData?.devices ?? const <PaDeviceSummary>[];

    final inboxLabel = pendingCount > 0
        ? '${s.paTabInbox} $pendingCount'
        : s.paTabInbox;
    final partnersLabel = devices.isNotEmpty
        ? '${s.paTabPartners} ${devices.length}'
        : s.paTabPartners;

    return GlassScaffold(
      body: SafeArea(
        bottom: true,
        child: Column(
          children: [
            _buildTopBar(context, s, colors, devices),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
              child: GlassSegmentedControl<PaCockpitTab>(
                key: const ValueKey('pa-cockpit-segments'),
                selected: _tab,
                onChanged: (next) => setState(() => _tab = next),
                segments: [
                  (
                    value: PaCockpitTab.chat,
                    label: s.paTabChat,
                    key: const ValueKey('pa-seg-chat'),
                  ),
                  (
                    value: PaCockpitTab.inbox,
                    label: inboxLabel,
                    key: const ValueKey('pa-seg-inbox'),
                  ),
                  (
                    value: PaCockpitTab.partners,
                    label: partnersLabel,
                    key: const ValueKey('pa-seg-partners'),
                  ),
                ],
              ),
            ),
            Expanded(
              child: unsupported
                  ? _PaUnsupportedCard(onRetry: _refreshAll)
                  : switch (_tab) {
                      PaCockpitTab.chat => _buildChatTab(context, s, colors),
                      PaCockpitTab.inbox => _buildInboxTab(context, s, colors),
                      PaCockpitTab.partners => _buildPartnersTab(
                        context,
                        s,
                        colors,
                      ),
                    },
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
    List<PaDeviceSummary> devices,
  ) {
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
          const PaOrbBadge(size: 26, radius: 8),
          const SizedBox(width: 9),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  s.paTitle,
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                    color: colors.onSurface,
                    letterSpacing: -0.2,
                  ),
                ),
                if (devices.isNotEmpty)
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
            child: IconButton(
              key: const ValueKey('pa-memory-archive-button'),
              tooltip: s.paMemoryArchive,
              constraints: const BoxConstraints.tightFor(width: 36, height: 36),
              padding: EdgeInsets.zero,
              onPressed: () => context.push('/pa/memory'),
              icon: Icon(
                Icons.auto_stories_outlined,
                size: 18,
                color: colors.onSurface,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildChatTab(
    BuildContext context,
    AppStrings s,
    ColorScheme colors,
  ) {
    final entries = ref.watch(paChatProvider);
    final dark = colors.brightness == Brightness.dark;

    return Column(
      children: [
        Expanded(
          child: entries.isEmpty
              ? ListView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
                  children: [
                    GlassSurface(
                      radius: 18,
                      blur: true,
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            s.paChatEmptyTitle,
                            style: TextStyle(
                              fontSize: 14.5,
                              fontWeight: FontWeight.w700,
                              color: colors.onSurface,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            s.paChatEmptyBody,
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
                )
              : ListView.separated(
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 14),
                  itemCount: entries.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 10),
                  itemBuilder: (context, index) {
                    final entry = entries[index];
                    return _PaChatBubble(
                      entry: entry,
                      onOpenSession: entry.sessionId != null
                          ? () => context.push('/sessions/${entry.sessionId}')
                          : null,
                    );
                  },
                ),
        ),
        if (_contextProposal != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
            child: GlassSurface(
              key: const ValueKey('pa-chat-context-bar'),
              radius: 14,
              blur: true,
              borderColor: colors.primary.withValues(alpha: dark ? .32 : .24),
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
              child: Row(
                children: [
                  Icon(
                    Icons.link_rounded,
                    size: 15,
                    color: colors.primary,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      s.paContextProposalLabel(_contextProposal!.title),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                        color: colors.onSurface,
                      ),
                    ),
                  ),
                  InkWell(
                    key: const ValueKey('pa-chat-context-dismiss'),
                    borderRadius: BorderRadius.circular(12),
                    onTap: () => setState(() => _contextProposal = null),
                    child: Padding(
                      padding: const EdgeInsets.all(2),
                      child: Icon(
                        Icons.close_rounded,
                        size: 15,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        // Frameless minimalist glass composer bar
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
          child: GlassSurface(
            key: const ValueKey('pa-chat-composer'),
            radius: 22,
            blur: true,
            floating: true,
            prominent: true,
            padding: const EdgeInsets.fromLTRB(14, 6, 8, 6),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const ValueKey('pa-chat-input'),
                    controller: _chatCtrl,
                    focusNode: _chatFocus,
                    maxLines: 3,
                    minLines: 1,
                    textInputAction: TextInputAction.send,
                    onSubmitted: (_) => _sendMessage(),
                    style: TextStyle(fontSize: 14, color: colors.onSurface),
                    decoration: InputDecoration(
                      hintText: s.paChatPlaceholder,
                      hintStyle: TextStyle(
                        fontSize: 13.5,
                        color: colors.onSurfaceVariant.withValues(alpha: .75),
                      ),
                      isDense: true,
                      contentPadding: const EdgeInsets.symmetric(vertical: 8),
                      filled: false,
                      border: InputBorder.none,
                      enabledBorder: InputBorder.none,
                      focusedBorder: InputBorder.none,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                SizedBox(
                  width: 32,
                  height: 32,
                  child: FilledButton(
                    key: const ValueKey('pa-chat-send'),
                    style: FilledButton.styleFrom(
                      padding: EdgeInsets.zero,
                      shape: const CircleBorder(),
                    ),
                    onPressed: _sending ? null : _sendMessage,
                    child: _sending
                        ? SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: colors.onPrimary,
                            ),
                          )
                        : const Icon(Icons.arrow_upward_rounded, size: 17),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildInboxTab(
    BuildContext context,
    AppStrings s,
    ColorScheme colors,
  ) {
    final filter = ref.watch(paProposalFilterProvider);
    final proposalsAsync = ref.watch(paProposalsProvider);

    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Row(
            children: [
              _FilterChipButton(
                key: const ValueKey('pa-inbox-filter-pending'),
                label: s.paFilterPending,
                selected: filter == PaProposalFilter.pending,
                onTap: () => ref.read(paProposalFilterProvider.notifier).state =
                    PaProposalFilter.pending,
              ),
              const SizedBox(width: 8),
              _FilterChipButton(
                key: const ValueKey('pa-inbox-filter-all'),
                label: s.paFilterAll,
                selected: filter == PaProposalFilter.all,
                onTap: () => ref.read(paProposalFilterProvider.notifier).state =
                    PaProposalFilter.all,
              ),
              const Spacer(),
              IconButton(
                visualDensity: VisualDensity.compact,
                icon: Icon(
                  Icons.refresh_rounded,
                  size: 18,
                  color: colors.onSurfaceVariant,
                ),
                onPressed: _refreshAll,
              ),
            ],
          ),
        ),
        Expanded(
          child: proposalsAsync.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (err, _) => _PaErrorCard(
              message: '$err',
              onRetry: () => ref.read(paProposalsProvider.notifier).refresh(),
            ),
            data: (result) {
              if (result.unsupported) {
                return _PaUnsupportedCard(onRetry: _refreshAll);
              }
              final items = result.data ?? const <PaProposal>[];
              if (items.isEmpty) {
                return ListView(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
                  children: [
                    GlassSurface(
                      radius: 18,
                      blur: true,
                      padding: const EdgeInsets.all(18),
                      child: Center(
                        child: Text(
                          filter == PaProposalFilter.pending
                              ? s.paInboxEmpty
                              : s.paInboxAllEmpty,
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
              return RefreshIndicator(
                onRefresh: _refreshAll,
                child: ListView.separated(
                  padding: const EdgeInsets.fromLTRB(16, 2, 16, 24),
                  itemCount: items.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 10),
                  itemBuilder: (context, index) {
                    final proposal = items[index];
                    return _PaProposalCard(
                      proposal: proposal,
                      busy: _reviewingIds.contains(proposal.id),
                      onAction: (action) => _reviewProposal(proposal, action),
                    );
                  },
                ),
              );
            },
          ),
        ),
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
        if (devices.isEmpty) {
          return ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
            children: [
              GlassSurface(
                radius: 18,
                blur: true,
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
        return RefreshIndicator(
          onRefresh: _refreshAll,
          child: ListView.separated(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
            itemCount: devices.length,
            separatorBuilder: (_, _) => const SizedBox(height: 10),
            itemBuilder: (context, index) =>
                _PaDeviceCard(device: devices[index]),
          ),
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

class _PaChatBubble extends StatelessWidget {
  const _PaChatBubble({required this.entry, this.onOpenSession});

  final PaChatEntry entry;
  final VoidCallback? onOpenSession;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    final String statusLabel = switch (entry.status) {
      'sending' => s.paStatusSending,
      'dispatched' => s.paStatusDispatched,
      'queued_offline' => s.paStatusQueuedOffline,
      _ => s.paStatusFailed,
    };

    final Color dotColor = switch (entry.status) {
      'dispatched' => colors.primary,
      'queued_offline' =>
        dark ? KillLaColors.warning : KillLaColors.lightWarning,
      'failed' => colors.error,
      _ => colors.onSurfaceVariant,
    };

    return Align(
      alignment: Alignment.centerRight,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: MediaQuery.sizeOf(context).width * 0.86,
        ),
        child: GlassSurface(
          radius: 16,
          blur: true,
          padding: const EdgeInsets.fromLTRB(13, 10, 13, 9),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (entry.contextProposalTitle != null) ...[
                Text(
                  s.paContextProposalLabel(entry.contextProposalTitle!),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w600,
                    color: colors.primary,
                  ),
                ),
                const SizedBox(height: 4),
              ],
              Text(
                entry.text,
                style: TextStyle(
                  fontSize: 13.5,
                  height: 1.45,
                  color: colors.onSurface,
                ),
              ),
              const SizedBox(height: 6),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: dotColor,
                    ),
                  ),
                  const SizedBox(width: 5),
                  Text(
                    statusLabel,
                    style: TextStyle(
                      fontSize: 11,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                  if (onOpenSession != null) ...[
                    const SizedBox(width: 10),
                    InkWell(
                      key: ValueKey('pa-open-session-${entry.sessionId}'),
                      onTap: onOpenSession,
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            s.paOpenSessionStream,
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              color: colors.primary,
                            ),
                          ),
                          Icon(
                            Icons.chevron_right_rounded,
                            size: 14,
                            color: colors.primary,
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ],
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
      if (proposal.category.isNotEmpty) proposal.category,
    ];

    return GlassSurface(
      key: ValueKey('pa-proposal-card-${proposal.id}'),
      radius: 18,
      blur: true,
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
                s.paProposalStatusLabel(proposal.status),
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
            proposal.title,
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              color: colors.onSurface,
              height: 1.35,
            ),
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
  const _PaDeviceCard({required this.device});

  final PaDeviceSummary device;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;

    return GlassSurface(
      key: ValueKey('pa-device-card-${device.deviceId}'),
      radius: 18,
      blur: true,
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
                  device.displayName,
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
                  color: device.online
                      ? colors.primary
                      : colors.onSurfaceVariant,
                ),
              ),
            ],
          ),
          if (device.partnerTasks.isNotEmpty) ...[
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
          if (device.workspaces.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(
              device.workspaces.join(' · '),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 11.5,
                color: colors.onSurfaceVariant,
              ),
            ),
          ],
        ],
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
          blur: true,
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
          blur: true,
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
