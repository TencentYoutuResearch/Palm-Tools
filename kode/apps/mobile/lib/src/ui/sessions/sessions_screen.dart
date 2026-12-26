// session 列表屏 — 启动 home。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../protocol/bot_tasks.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../glass_tabs.dart';
import '../bots/bot_tasks_screen.dart';
import '../theme.dart';
import 'backend_identity.dart';
import 'session_appearance.dart';
import 'session_status.dart';

String _pathLeaf(String? path) {
  if (path == null || path.trim().isEmpty) return 'Workspace';
  final normalized = path.replaceAll('\\', '/');
  final parts = normalized.split('/').where((part) => part.isNotEmpty).toList();
  return parts.isEmpty ? normalized : parts.last;
}

String _pathParent(String? path) {
  if (path == null || path.trim().isEmpty) return '';
  final normalized = path.replaceAll('\\', '/');
  final index = normalized.lastIndexOf('/');
  if (index <= 0) return '';
  final parent = normalized.substring(0, index);
  final parts = parent.split('/').where((p) => p.isNotEmpty).toList();
  if (parts.length <= 2) return parent;
  return '…/${parts.sublist(parts.length - 2).join('/')}';
}

String _groupKey(String? path) {
  final raw = path?.trim();
  if (raw == null || raw.isEmpty) return '__unset__';
  return raw.replaceAll('\\', '/');
}

class _SessionGroup {
  final String key;
  final String leaf;
  final String parent;
  final bool showParent;
  final List<SessionDto> sessions;
  const _SessionGroup({
    required this.key,
    required this.leaf,
    required this.parent,
    required this.showParent,
    required this.sessions,
  });
}

class _BotGroup {
  final String botId;
  final String name;
  final String? tagline;
  final SessionDto primary;
  final List<SessionDto> sessions;
  const _BotGroup({
    required this.botId,
    required this.name,
    required this.tagline,
    required this.primary,
    required this.sessions,
  });
}

List<_BotGroup> _buildBotGroups(List<SessionDto> sessions) {
  final buckets = <String, List<SessionDto>>{};
  final byId = {for (final session in sessions) session.id: session};
  String? botOwner(SessionDto session) {
    final seen = <int>{};
    SessionDto? current = session;
    while (current != null && seen.add(current.id)) {
      final botId = current.botId?.trim();
      if (botId != null && botId.isNotEmpty) return botId;
      current = byId[current.parentSessionId];
    }
    return null;
  }

  for (final session in sessions) {
    final botId = botOwner(session);
    if (botId == null || botId.isEmpty) continue;
    buckets.putIfAbsent(botId, () => <SessionDto>[]).add(session);
  }
  final groups =
      buckets.entries.map((entry) {
          final sorted = [...entry.value]
            ..sort((a, b) {
              // A bot card stands for its main conversation. When the roster's
              // main pointer is stale the bridge may not mark any session as
              // `main`; never fall through to an adopted helper/subtask (which
              // would label the card as a collaboration session), prefer a
              // root conversation before any linked child.
              final aRank = _botPrimaryRank(a);
              final bRank = _botPrimaryRank(b);
              if (aRank != bRank) return aRank.compareTo(bRank);
              return b.id.compareTo(a.id);
            });
          final primary = sorted.first;
          return _BotGroup(
            botId: entry.key,
            name: (primary.botName?.trim().isNotEmpty ?? false)
                ? primary.botName!.trim()
                : (primary.title.trim().isNotEmpty
                      ? primary.title.trim()
                      : entry.key),
            tagline: primary.botTagline?.trim(),
            primary: primary,
            sessions: sorted,
          );
        }).toList()
        ..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
  return groups;
}

int _botPrimaryRank(SessionDto s) {
  if (s.botKind == 'main') return 0;
  return s.parentSessionId == null ? 1 : 2;
}

List<_SessionGroup> _buildGroups(List<SessionDto> sessions) {
  final buckets = <String, List<SessionDto>>{};
  for (final session in sessions) {
    final key = _groupKey(session.cwd);
    buckets.putIfAbsent(key, () => <SessionDto>[]).add(session);
  }

  final leafCounts = <String, int>{};
  for (final entry in buckets.entries) {
    final leaf = _pathLeaf(entry.value.first.cwd).toLowerCase();
    leafCounts[leaf] = (leafCounts[leaf] ?? 0) + 1;
  }

  final groups =
      buckets.entries.map((entry) {
        final sorted = [...entry.value]..sort((a, b) => b.id.compareTo(a.id));
        final leaf = _pathLeaf(sorted.first.cwd);
        final parent = _pathParent(sorted.first.cwd);
        return _SessionGroup(
          key: entry.key,
          leaf: leaf,
          parent: parent,
          showParent:
              (leafCounts[leaf.toLowerCase()] ?? 0) > 1 && parent.isNotEmpty,
          sessions: sorted,
        );
      }).toList()..sort((a, b) {
        final cmp = a.leaf.toLowerCase().compareTo(b.leaf.toLowerCase());
        if (cmp != 0) return cmp;
        return a.parent.toLowerCase().compareTo(b.parent.toLowerCase());
      });

  return groups;
}

enum _SessionAction { create, botTasks, memory, search, refresh, devices }

class SessionsScreen extends ConsumerStatefulWidget {
  const SessionsScreen({super.key, this.inPane = false, this.selectedId});

  final bool inPane;
  final int? selectedId;

  @override
  ConsumerState<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends ConsumerState<SessionsScreen> {
  final Set<String> _expandedGroups = <String>{};
  bool _groupsInitialized = false;
  bool _searching = false;
  final TextEditingController _searchCtrl = TextEditingController();
  String _query = '';

  AppLifecycleListener? _lifecycleListener;
  bool? _wasCurrent;

  @override
  void initState() {
    super.initState();
    if (widget.selectedId == null) {
      _lifecycleListener = AppLifecycleListener(
        onResume: () => unawaited(
          ref.read(sessionsProvider.notifier).refresh(showLoading: false),
        ),
      );
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (widget.selectedId != null) return;
    final current = ModalRoute.isCurrentOf(context) ?? true;
    // A socket may have missed exits while the list was covered.
    if (current && _wasCurrent == false) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) {
          unawaited(
            ref.read(sessionsProvider.notifier).refresh(showLoading: false),
          );
        }
      });
    }
    _wasCurrent = current;
  }

  @override
  void dispose() {
    _lifecycleListener?.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  void _toggleSearch() {
    setState(() {
      _searching = !_searching;
      if (!_searching) {
        _searchCtrl.clear();
        _query = '';
      }
    });
  }

  Future<void> _refreshSessions() async {
    ref.invalidate(botRosterProvider);
    ref.read(syncedImageRetryEpochProvider.notifier).state++;
    await ref.read(sessionsProvider.notifier).refresh();
  }

  bool _matchesQuery(SessionDto s) {
    final q = _query.trim().toLowerCase();
    if (q.isEmpty) return true;
    return s.title.toLowerCase().contains(q) ||
        (s.botName?.toLowerCase().contains(q) ?? false) ||
        (s.botTagline?.toLowerCase().contains(q) ?? false) ||
        (s.cwd?.toLowerCase().contains(q) ?? false) ||
        s.model.toLowerCase().contains(q) ||
        s.backendKey.toLowerCase().contains(q);
  }

  @override
  Widget build(BuildContext context) {
    final sessions = ref
        .watch(
          sessionsProvider.select(
            (value) => value.whenData((rows) => ChatSessionSelection(rows)),
          ),
        )
        .whenData((selection) => selection.sessions);
    final endpoint = ref.watch(endpointProvider);
    final wsError = ref.watch(
      eventStreamProvider.select(
        (state) => state.hasError ? state.error.toString() : null,
      ),
    );
    // 触发 attention notifier 启动监听 — 不读值这里,_SessionTile 自己 watch
    ref.watch(sessionAttentionProvider);
    ref.watch(sessionUnreadCountProvider);
    // One semantic activity index shared with the conversation header.
    ref.watch(sessionActivityIndexProvider);
    // kode.json/v1 三游标账本的未读态(news - seen),旧 host 为空表。
    ref.watch(sessionUnreadProvider);

    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final s = AppStrings.of(context);
    final totalCount = sessions.valueOrNull?.length ?? 0;
    final pendingCount = ref.watch(memoryPendingCountProvider);
    final botTaskPendingCount = ref.watch(botTasksPendingCountProvider);
    final desktopName =
        endpoint?.activeWorkerName ?? endpoint?.deviceName ?? 'Sessions';

    void chooseDesktop() {
      // On phone, tapping the top device capsule switches straight to the
      // dedicated Remote tab. In split-pane mode, keep multi-worker switching
      // for self-hosted sync servers.
      if (!widget.inPane) {
        context.go('/devices');
        return;
      }
      if ((endpoint?.isRelay ?? false) ||
          endpoint?.serverKind == 'kode-bridge') {
        context.go('/devices');
      } else {
        context.push('/workers');
      }
    }

    final desktopTitle = InkWell(
      borderRadius: BorderRadius.circular(widget.inPane ? 8 : 20),
      onTap: chooseDesktop,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          minHeight: widget.inPane ? 48 : 34,
          maxWidth: widget.inPane ? double.infinity : 148,
        ),
        child: Padding(
          padding: EdgeInsets.symmetric(
            horizontal: widget.inPane ? 4 : 11,
            vertical: 6,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: wsError != null
                      ? KillLaColors.warning
                      : const Color(0xFF22C55E),
                ),
              ),
              SizedBox(width: widget.inPane ? 6 : 7),
              Flexible(
                child: Text(
                  desktopName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: widget.inPane
                      ? Theme.of(context).textTheme.titleSmall?.copyWith(
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                          letterSpacing: 0,
                        )
                      : TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurface,
                        ),
                ),
              ),
              if (widget.inPane) ...[
                const SizedBox(width: 2),
                Icon(
                  Icons.keyboard_arrow_down_rounded,
                  size: 16,
                  color: colors.onSurfaceVariant,
                ),
              ],
            ],
          ),
        ),
      ),
    );

    final bottomClearance = widget.inPane
        ? 32.0
        : GlassTabs.bottomClearance(context) + 24;

    return GlassScaffold(
      appBar: widget.inPane
          ? GlassAppBar(
              title: Semantics(
                button: true,
                label: 'Choose desktop: $desktopName',
                onTap: chooseDesktop,
                excludeSemantics: true,
                child: Tooltip(message: desktopName, child: desktopTitle),
              ),
              showBackButton: false,
              actions: [
                PopupMenuButton<_SessionAction>(
                  tooltip: 'Session actions',
                  icon: Badge(
                    isLabelVisible: pendingCount > 0,
                    label: Text('$pendingCount'),
                    child: const Icon(Icons.more_vert),
                  ),
                  onSelected: (action) {
                    switch (action) {
                      case _SessionAction.create:
                        context.push('/sessions/new');
                      case _SessionAction.botTasks:
                        context.push('/bots/tasks');
                      case _SessionAction.memory:
                        context.push('/memory');
                      case _SessionAction.search:
                        _toggleSearch();
                      case _SessionAction.refresh:
                        unawaited(_refreshSessions());
                      case _SessionAction.devices:
                        context.go('/devices');
                    }
                  },
                  itemBuilder: (_) => [
                    PopupMenuItem(
                      value: _SessionAction.create,
                      enabled: endpoint != null,
                      child: const Text('New session'),
                    ),
                    PopupMenuItem(
                      value: _SessionAction.botTasks,
                      enabled: endpoint != null,
                      child: Text(s.botTasksMenuLabel(botTaskPendingCount)),
                    ),
                    PopupMenuItem(
                      value: _SessionAction.memory,
                      enabled: endpoint != null,
                      child: Text(
                        pendingCount > 0 ? 'Memory ($pendingCount)' : 'Memory',
                      ),
                    ),
                    if (totalCount > 3 || _searching)
                      PopupMenuItem(
                        value: _SessionAction.search,
                        child: Text(
                          _searching ? 'Close search' : 'Search sessions',
                        ),
                      ),
                    const PopupMenuItem(
                      value: _SessionAction.refresh,
                      child: Text('Refresh'),
                    ),
                    const PopupMenuItem(
                      value: _SessionAction.devices,
                      child: Text('Manage devices'),
                    ),
                  ],
                ),
              ],
            )
          : null,
      body: Column(
        children: [
          if (!widget.inPane)
            SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(18, 10, 14, 6),
                child: Row(
                  children: [
                    Flexible(
                      flex: 0,
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 112),
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: AlignmentDirectional.centerStart,
                          child: Text(
                            s.glassSessions,
                            maxLines: 1,
                            style: Theme.of(context).textTheme.displayLarge
                                ?.copyWith(
                                  fontSize: 28,
                                  fontWeight: FontWeight.w700,
                                  letterSpacing: -0.6,
                                ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Align(
                        alignment: AlignmentDirectional.centerEnd,
                        child: GlassSurface(
                          radius: 20,
                          blur: true,
                          floating: true,
                          subtle: true,
                          child: desktopTitle,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    GlassSurface(
                      radius: 16,
                      blur: true,
                      subtle: true,
                      child: IconButton(
                        key: const ValueKey('sessions-bot-tasks-button'),
                        tooltip: s.botTasksTooltip(botTaskPendingCount),
                        constraints: const BoxConstraints.tightFor(
                          width: 32,
                          height: 32,
                        ),
                        padding: EdgeInsets.zero,
                        onPressed: endpoint == null
                            ? null
                            : () => context.push('/bots/tasks'),
                        icon: Badge(
                          isLabelVisible: botTaskPendingCount > 0,
                          backgroundColor: colors.error,
                          label: Text('$botTaskPendingCount'),
                          child: Icon(
                            Icons.checklist_rtl_outlined,
                            size: 16,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 5),
                    GlassSurface(
                      radius: 16,
                      blur: true,
                      subtle: true,
                      child: IconButton(
                        key: const ValueKey('sessions-memory-button'),
                        tooltip: 'Memory',
                        constraints: const BoxConstraints.tightFor(
                          width: 32,
                          height: 32,
                        ),
                        padding: EdgeInsets.zero,
                        onPressed: endpoint == null
                            ? null
                            : () => context.push('/memory'),
                        icon: Badge(
                          isLabelVisible: pendingCount > 0,
                          label: Text('$pendingCount'),
                          child: Icon(
                            Icons.auto_stories_outlined,
                            size: 16,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    DecoratedBox(
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        boxShadow: [
                          BoxShadow(
                            color: colors.primary.withValues(
                              alpha: dark ? .35 : .28,
                            ),
                            blurRadius: 12,
                            offset: const Offset(0, 4),
                          ),
                        ],
                      ),
                      child: Tooltip(
                        message: 'New session',
                        child: SizedBox(
                          width: 36,
                          height: 36,
                          child: FilledButton(
                            style: FilledButton.styleFrom(
                              padding: EdgeInsets.zero,
                              shape: const CircleBorder(),
                            ),
                            onPressed: endpoint == null
                                ? null
                                : () => context.push('/sessions/new'),
                            child: const Icon(Icons.add_rounded, size: 20),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          _ConnBanner(error: wsError),
          if (!widget.inPane || _searching)
            Padding(
              padding: EdgeInsets.fromLTRB(
                widget.inPane ? 8 : 16,
                6,
                widget.inPane ? 8 : 16,
                8,
              ),
              child: GlassSurface(
                radius: 16,
                subtle: true,
                child: TextField(
                  controller: _searchCtrl,
                  autofocus: widget.inPane && _searching,
                  onChanged: (v) => setState(() => _query = v),
                  style: const TextStyle(fontSize: 14),
                  decoration: InputDecoration(
                    hintText: s.sessionSearchHint,
                    prefixIcon: Icon(
                      Icons.search_rounded,
                      size: 18,
                      color: colors.onSurfaceVariant,
                    ),
                    suffixIcon: _query.isEmpty
                        ? null
                        : IconButton(
                            icon: const Icon(Icons.clear_rounded, size: 16),
                            onPressed: () {
                              _searchCtrl.clear();
                              setState(() => _query = '');
                            },
                          ),
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 11,
                    ),
                    filled: false,
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                  ),
                ),
              ),
            ),
          Expanded(
            child: sessions.when(
              loading: () => const Center(child: CircularProgressIndicator()),
              error: (e, _) => _ErrorView(
                message: e is ApiException ? e.toString() : '$e',
                onRetry: () => ref.read(sessionsProvider.notifier).refresh(),
              ),
              data: (list) {
                if (list.isEmpty) {
                  return widget.inPane
                      // The primary action lives in the conversation pane.
                      ? const SizedBox.shrink()
                      : const _EmptyView();
                }
                final filtered = list.where(_matchesQuery).toList();
                if (filtered.isEmpty) {
                  return Center(
                    child: Text(
                      'No matching sessions',
                      style: TextStyle(
                        fontSize: 14,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  );
                }

                final botGroups = _buildBotGroups(filtered);
                final botSessionIds = {
                  for (final b in botGroups)
                    for (final s in b.sessions) s.id,
                };
                final workspaceSessions = filtered
                    .where((s) => !botSessionIds.contains(s.id))
                    .toList();
                final childrenByParent = _childSessionsByParent(
                  workspaceSessions,
                );
                final nested = {
                  for (final rows in childrenByParent.values)
                    for (final s in rows) s.id,
                };
                final groups = _buildGroups(
                  workspaceSessions
                      .where((s) => !nested.contains(s.id))
                      .toList(),
                );

                if (!_groupsInitialized) {
                  _groupsInitialized = true;
                  _expandedGroups.addAll(groups.map((group) => group.key));
                } else {
                  _expandedGroups.removeWhere(
                    (key) => !groups.any((group) => group.key == key),
                  );
                }

                final rowBuilders = <(String, Widget Function())>[
                  if (botGroups.isNotEmpty) ...[
                    (
                      'bots-label',
                      () => _SectionLabel(
                        title: s.partnersSection,
                        count: botGroups.length,
                        action: widget.inPane
                            ? null
                            : TextButton(
                                key: const ValueKey('partners-task-board'),
                                style: TextButton.styleFrom(
                                  visualDensity: VisualDensity.compact,
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 6,
                                    vertical: 4,
                                  ),
                                  minimumSize: const Size(0, 28),
                                  tapTargetSize:
                                      MaterialTapTargetSize.shrinkWrap,
                                ),
                                onPressed: endpoint == null
                                    ? null
                                    : () => showBotTaskBoard(context),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Text(
                                      s.taskBoardCount(botTaskPendingCount),
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w600,
                                        color: colors.primary,
                                      ),
                                    ),
                                    Icon(
                                      Icons.chevron_right_rounded,
                                      size: 15,
                                      color: colors.primary,
                                    ),
                                  ],
                                ),
                              ),
                      ),
                    ),
                    ('bots-gap', () => const SizedBox(height: 5)),
                    (
                      'partners-card',
                      () => GlassSurface(
                        radius: 20,
                        child: Column(
                          children: [
                            for (final (i, bot) in botGroups.indexed) ...[
                              if (i > 0)
                                Divider(
                                  height: 1,
                                  thickness: 0.5,
                                  indent: widget.inPane ? 44 : 57,
                                  endIndent: 12,
                                  color: colors.outlineVariant.withValues(
                                    alpha: 0.24,
                                  ),
                                ),
                              _PartnerTree(
                                key: ValueKey(bot.botId),
                                bot: bot,
                                selectedId: widget.selectedId,
                                inPane: widget.inPane,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                    if (groups.isNotEmpty)
                      ('sections-gap', () => const SizedBox(height: 14)),
                  ],
                  if (groups.isNotEmpty) ...[
                    if (botGroups.isNotEmpty) ...[
                      (
                        'workspace-label',
                        () => _SectionLabel(
                          title: s.workspacesSection,
                          count: workspaceSessions.length,
                        ),
                      ),
                      ('workspace-gap', () => const SizedBox(height: 8)),
                    ],
                    for (var i = 0; i < groups.length; i++) ...[
                      (
                        'group:${groups[i].key}',
                        () => _PathGroupCard(
                          group: groups[i],
                          childrenByParent: childrenByParent,
                          selectedId: widget.selectedId,
                          inPane: widget.inPane,
                          expanded: _expandedGroups.contains(groups[i].key),
                          onToggle: () {
                            setState(() {
                              if (!_expandedGroups.add(groups[i].key)) {
                                _expandedGroups.remove(groups[i].key);
                              }
                            });
                          },
                        ),
                      ),
                      if (i != groups.length - 1)
                        (
                          'group-gap:${groups[i].key}',
                          () => const SizedBox(height: 12),
                        ),
                    ],
                  ],
                ];
                final rowIndices = {
                  for (final (index, row) in rowBuilders.indexed) row.$1: index,
                };
                return RefreshIndicator(
                  onRefresh: _refreshSessions,
                  child: ListView.builder(
                    padding: EdgeInsets.fromLTRB(
                      widget.inPane ? 8 : 16,
                      6,
                      widget.inPane ? 8 : 16,
                      bottomClearance,
                    ),
                    itemCount: rowBuilders.length,
                    findChildIndexCallback: (key) =>
                        key is ValueKey<String> ? rowIndices[key.value] : null,
                    itemBuilder: (_, index) {
                      final (key, builder) = rowBuilders[index];
                      return KeyedSubtree(key: ValueKey(key), child: builder());
                    },
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  final String title;
  final int count;
  final Widget? action;
  const _SectionLabel({required this.title, required this.count, this.action});

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: Row(
        children: [
          Expanded(
            child: Row(
              children: [
                Flexible(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      letterSpacing: 0.3,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  '· $count',
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurfaceVariant.withValues(alpha: 0.7),
                  ),
                ),
              ],
            ),
          ),
          ?action,
        ],
      ),
    );
  }
}

class _PartnerTree extends ConsumerWidget {
  const _PartnerTree({
    super.key,
    required this.bot,
    required this.selectedId,
    required this.inPane,
  });

  final _BotGroup bot;
  final int? selectedId;
  final bool inPane;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final primary = bot.primary;
    final tree = _childSessionsByParent(bot.sessions);
    // The roster main session anchors this group. Legacy adopted sessions
    // can have no parent link, while their own linked descendants still nest.
    for (final children in tree.values) {
      children.removeWhere((child) => child.id == primary.id);
    }
    final nested = {
      for (final children in tree.values) ...children.map((s) => s.id),
    };
    tree[primary.id] = [
      ...?tree[primary.id],
      for (final session in bot.sessions)
        if (session.id != primary.id && !nested.contains(session.id)) session,
    ];

    final strings = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final activity = ref.watch(sessionActivityIndexProvider);
    final unread = ref.watch(sessionUnreadCountProvider);
    final tasks = (ref.watch(botTasksProvider).valueOrNull ?? const <BotTask>[])
        .where((task) => task.bot == bot.botId);
    final pending = tasks
        .where((task) => task.status == BotTaskStatus.needsUser)
        .length;
    final latest = tasks.fold<BotTask?>(
      null,
      (latest, task) =>
          latest == null || (task.updated ?? 0) > (latest.updated ?? 0)
          ? task
          : latest,
    );
    final running = bot.sessions
        .where((s) => s.id != primary.id && activity.of(s.id).isRunning)
        .length;
    final unreadCount = bot.sessions.fold(
      0,
      (sum, session) => sum + (unread[session.id] ?? 0),
    );
    final status = [
      if (pending > 0) strings.partnerPending(pending),
      if (running > 0) strings.partnerRunning(running),
      if (unreadCount > 0) strings.partnerUnread(unreadCount),
    ].join(' · ');
    final avatar =
        primary.avatarImage ?? ref.watch(botAvatarImagesProvider)[bot.botId];
    final preview = latest?.title.trim();
    final caption = preview != null && preview.isNotEmpty
        ? preview
        : bot.tagline ??
              _sessionMetaLine(primary, activity.of(primary.id), strings);

    final hasChildren = (tree[primary.id] ?? const []).isNotEmpty;
    final selected = primary.id == selectedId;
    final tile = _SessionTreeTile(
      session: primary,
      childrenByParent: tree,
      selectedId: selectedId,
      inPane: inPane,
      isPartnerRoot: true,
      rootRow: Semantics(
        selected: selected,
        child: Ink(
          color: selected ? colors.primary.withValues(alpha: .12) : null,
          child: InkWell(
            onTap: selected
                ? null
                : () => context.go('/sessions/${primary.id}'),
            child: Padding(
              padding: EdgeInsets.fromLTRB(
                inPane ? 10 : 12,
                inPane ? 7 : 8,
                inPane ? 10 : 12,
                hasChildren ? 4 : (inPane ? 7 : 8),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  SessionStatusAvatar(
                    session: primary,
                    avatarImage: avatar,
                    partnerName: bot.name,
                    backendKey: primary.backendKey,
                    activity: activity.bot(bot.sessions),
                    size: inPane ? 30 : 35,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                bot.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 14.5,
                                  height: 1.2,
                                  fontWeight: FontWeight.w600,
                                  color: colors.onSurface,
                                ),
                              ),
                            ),
                            if (latest?.updated != null &&
                                latest!.updated! > 0) ...[
                              const SizedBox(width: 8),
                              _ActivityTime(latest.updated),
                            ],
                          ],
                        ),
                        if (caption.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              caption,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12,
                                height: 1.25,
                                color: colors.onSurfaceVariant,
                              ),
                            ),
                          ),
                        if (status.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              status,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 11.5,
                                height: 1.2,
                                fontWeight: (pending > 0 || running > 0)
                                    ? FontWeight.w600
                                    : FontWeight.w500,
                                color: (pending > 0 || running > 0)
                                    ? colors.primary
                                    : colors.onSurfaceVariant,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    if (bot.sessions.length > 1) return tile;
    return Dismissible(
      key: ValueKey('bot-session-${primary.id}'),
      direction: DismissDirection.endToStart,
      confirmDismiss: (_) => _confirmDelete(context, primary),
      background: const SizedBox.shrink(),
      secondaryBackground: const _DeleteBackground(),
      onDismissed: (_) => _handleDismissed(
        context,
        ref,
        primary,
        selected: selectedId == primary.id,
      ),
      child: tile,
    );
  }
}

class _ActivityTime extends StatelessWidget {
  const _ActivityTime(this.timestamp);
  final int? timestamp;

  @override
  Widget build(BuildContext context) {
    final value = timestamp;
    if (value == null || value <= 0) return const SizedBox.shrink();
    final date = DateTime.fromMillisecondsSinceEpoch(
      value < 100000000000 ? value * 1000 : value,
    );
    final elapsed = DateTime.now().difference(date);
    final label = elapsed.inMinutes < 1
        ? AppStrings.of(context).activityJustNow
        : elapsed.inHours < 1
        ? '${elapsed.inMinutes}m'
        : elapsed.inDays < 1
        ? '${elapsed.inHours}h'
        : MaterialLocalizations.of(context).formatShortDate(date);
    return Text(label, style: Theme.of(context).textTheme.labelSmall);
  }
}

class _ConnBanner extends StatelessWidget {
  final String? error;
  const _ConnBanner({required this.error});

  @override
  Widget build(BuildContext context) {
    final err = error;
    if (err == null) return const SizedBox.shrink();
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 7),
      decoration: BoxDecoration(
        color: KillLaColors.busy.withValues(alpha: .10),
        border: Border(
          bottom: BorderSide(
            color: KillLaColors.busy.withValues(alpha: .45),
            width: 1,
          ),
        ),
      ),
      child: Text(
        'Reconnecting: $err',
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(
          fontSize: 12,
          color: KillLaColors.busy,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}

class _PathGroupCard extends StatelessWidget {
  final _SessionGroup group;
  final Map<int, List<SessionDto>> childrenByParent;
  final bool expanded;
  final VoidCallback onToggle;
  final int? selectedId;
  final bool inPane;
  const _PathGroupCard({
    required this.group,
    this.childrenByParent = const {},
    required this.expanded,
    required this.onToggle,
    required this.selectedId,
    required this.inPane,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return GlassSurface(
      radius: 22,
      child: Column(
        children: [
          Tooltip(
            message: group.key == '__unset__'
                ? 'No working directory'
                : group.key,
            child: InkWell(
              borderRadius: BorderRadius.vertical(
                top: const Radius.circular(22),
                bottom: Radius.circular(expanded ? 0 : 22),
              ),
              onTap: onToggle,
              child: Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: inPane ? 8 : 14,
                  vertical: 11,
                ),
                child: Row(
                  children: [
                    Icon(
                      Icons.folder_copy_outlined,
                      size: 16,
                      color: colors.onSurfaceVariant,
                    ),
                    SizedBox(width: inPane ? 6 : 9),
                    Expanded(
                      child: Row(
                        children: [
                          Flexible(
                            child: Text(
                              group.leaf,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 13.5,
                                fontWeight: FontWeight.w600,
                                color: colors.onSurface,
                              ),
                            ),
                          ),
                          if (group.showParent) ...[
                            const SizedBox(width: 6),
                            Flexible(
                              child: Text(
                                group.parent,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: colors.onSurfaceVariant.withValues(
                                    alpha: 0.72,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    SizedBox(width: inPane ? 4 : 8),
                    Text(
                      '${group.sessions.length}',
                      style: TextStyle(
                        color: colors.onSurfaceVariant.withValues(alpha: 0.75),
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    if (group.key != '__unset__')
                      IconButton(
                        tooltip: 'New session in ${group.leaf}',
                        icon: const Icon(Icons.add, size: 19),
                        padding: inPane ? EdgeInsets.zero : null,
                        constraints: inPane
                            ? const BoxConstraints.tightFor(
                                width: 30,
                                height: 30,
                              )
                            : null,
                        visualDensity: inPane ? VisualDensity.compact : null,
                        onPressed: () => context.push(
                          Uri(
                            path: '/sessions/new',
                            queryParameters: {'cwd': group.key},
                          ).toString(),
                        ),
                      ),
                    SizedBox(width: inPane ? 2 : 4),
                    Icon(
                      expanded
                          ? Icons.keyboard_arrow_up_rounded
                          : Icons.keyboard_arrow_down_rounded,
                      size: 18,
                      color: colors.onSurfaceVariant.withValues(alpha: 0.75),
                    ),
                  ],
                ),
              ),
            ),
          ),
          if (expanded) ...[
            Divider(
              height: 1,
              thickness: 0.6,
              color: colors.outlineVariant.withValues(alpha: 0.32),
            ),
            for (var i = 0; i < group.sessions.length; i++) ...[
              _SessionTreeTile(
                key: ValueKey(group.sessions[i].id),
                session: group.sessions[i],
                childrenByParent: childrenByParent,
                selectedId: selectedId,
                inPane: inPane,
              ),
              if (i != group.sessions.length - 1)
                Divider(
                  height: 1,
                  thickness: 0.5,
                  indent: inPane ? 45 : 62,
                  endIndent: inPane ? 8 : 14,
                  color: colors.outlineVariant.withValues(alpha: 0.25),
                ),
            ],
          ],
        ],
      ),
    );
  }
}

/// Sessions started by another listed session, by parent id. A child whose
/// parent chain loops or leaves the list stays a top-level row.
Map<int, List<SessionDto>> _childSessionsByParent(List<SessionDto> sessions) {
  final byId = {for (final s in sessions) s.id: s};
  bool rooted(SessionDto s) {
    final seen = <int>{s.id};
    var current = s;
    while (true) {
      final parent = byId[current.parentSessionId];
      if (parent == null) return true;
      if (!seen.add(parent.id)) return false;
      current = parent;
    }
  }

  final children = <int, List<SessionDto>>{};
  for (final s in sessions) {
    final parent = s.parentSessionId;
    if (parent == null || parent == s.id || !byId.containsKey(parent)) continue;
    if (!rooted(s)) continue;
    children.putIfAbsent(parent, () => <SessionDto>[]).add(s);
  }
  for (final rows in children.values) {
    rows.sort((a, b) => b.id.compareTo(a.id));
  }
  return children;
}

/// A session row followed by its folded child sessions, recursively.
class _SessionTreeTile extends ConsumerStatefulWidget {
  final SessionDto session;
  final Map<int, List<SessionDto>> childrenByParent;
  final int? selectedId;
  final bool inPane;
  final Widget? rootRow;
  final bool isPartnerRoot;
  final bool isChild;
  const _SessionTreeTile({
    super.key,
    required this.session,
    required this.childrenByParent,
    required this.selectedId,
    required this.inPane,
    this.rootRow,
    this.isPartnerRoot = false,
    this.isChild = false,
  });

  @override
  ConsumerState<_SessionTreeTile> createState() => _SessionTreeTileState();
}

class _SessionTreeTileState extends ConsumerState<_SessionTreeTile> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final children =
        widget.childrenByParent[widget.session.id] ?? const <SessionDto>[];
    final running = ref.watch(
      sessionActivityIndexProvider.select(
        (index) => children.where((s) => index.of(s.id).isRunning).length,
      ),
    );
    final indent = widget.inPane ? 8.0 : 14.0;
    final toggleLeft = widget.isPartnerRoot
        ? (widget.inPane ? 44.0 : 57.0)
        : (indent + 14.0);
    final childLeft = widget.isPartnerRoot
        ? (widget.inPane ? 24.0 : 34.0)
        : indent;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        widget.rootRow ??
            _SessionTile(
              s: widget.session,
              selected: widget.selectedId == widget.session.id,
              inPane: widget.inPane,
              compact: widget.isChild,
            ),
        if (children.isNotEmpty) ...[
          Semantics(
            button: true,
            expanded: _open,
            child: InkWell(
              key: ValueKey('session-children-${widget.session.id}'),
              onTap: () => setState(() => _open = !_open),
              child: Padding(
                padding: EdgeInsets.fromLTRB(
                  toggleLeft,
                  2,
                  widget.inPane ? 8 : 12,
                  _open ? 4 : 7,
                ),
                child: Row(
                  children: [
                    Icon(
                      Icons.subdirectory_arrow_right_rounded,
                      size: 14,
                      color: colors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 4),
                    Flexible(
                      child: Text(
                        running > 0
                            ? '${children.length} 个子会话 · $running 个运行中'
                            : '${children.length} 个子会话',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.2,
                          fontWeight: FontWeight.w600,
                          color: running > 0
                              ? colors.primary
                              : colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                    const SizedBox(width: 2),
                    Icon(
                      _open
                          ? Icons.keyboard_arrow_up_rounded
                          : Icons.keyboard_arrow_down_rounded,
                      size: 15,
                      color: colors.onSurfaceVariant,
                    ),
                  ],
                ),
              ),
            ),
          ),
          if (_open)
            Padding(
              padding: EdgeInsets.fromLTRB(childLeft, 0, 0, 4),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  border: BorderDirectional(
                    start: BorderSide(
                      color: colors.outlineVariant.withValues(alpha: 0.28),
                      width: 1,
                    ),
                  ),
                ),
                child: Column(
                  children: [
                    for (var i = 0; i < children.length; i++) ...[
                      if (i > 0)
                        Divider(
                          height: 1,
                          thickness: 0.5,
                          indent: 24,
                          endIndent: 12,
                          color: colors.outlineVariant.withValues(alpha: 0.18),
                        ),
                      _SessionTreeTile(
                        key: ValueKey(children[i].id),
                        session: children[i],
                        childrenByParent: widget.childrenByParent,
                        selectedId: widget.selectedId,
                        inPane: widget.inPane,
                        isChild: true,
                      ),
                    ],
                  ],
                ),
              ),
            ),
        ],
      ],
    );
  }
}

String _sessionMetaLine(
  SessionDto s,
  SessionActivity activity,
  AppStrings strings,
) {
  final parts = <String>[];
  if (s.parentSessionId != null) {
    parts.add(switch (s.childKind) {
      'subtask' => '子任务',
      'watch' => '关注',
      _ => '协作会话',
    });
  }
  final backendLabel = backendIdentity(s.backendKey).label;
  if (s.botName != null && s.botName!.trim().isNotEmpty) {
    parts.add(s.botName!.trim());
  } else if (backendLabel.isNotEmpty) {
    parts.add(backendLabel);
  }
  final model = s.model.trim();
  if (model.isNotEmpty && model.toLowerCase() != 'auto') {
    parts.add(model);
  }
  if (activity.hasStatusDot) {
    parts.add(strings.sessionStatusLabel(activity.key));
  }
  return parts.join(' · ');
}

void _handleDismissed(
  BuildContext context,
  WidgetRef ref,
  SessionDto s, {
  bool selected = false,
}) {
  final messenger = ScaffoldMessenger.of(context);
  final notifier = ref.read(sessionsProvider.notifier);
  notifier.removeLocal(s.id);
  if (selected) context.go('/sessions');
  unawaited(() async {
    try {
      await notifier.delete(s.id);
    } catch (error) {
      // Let the dismissed row leave the tree before inserting it again.
      // Restoring on the same frame reuses the dismissed Dismissible.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        notifier.restore(s);
        messenger.showSnackBar(SnackBar(content: Text(_deleteFailure(error))));
      });
    }
  }());
}

class _SessionTile extends ConsumerWidget {
  final SessionDto s;
  final bool selected;
  final bool inPane;
  final bool compact;
  const _SessionTile({
    required this.s,
    required this.selected,
    required this.inPane,
    this.compact = false,
  });

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final attention = ref.watch(sessionAttentionProvider);
    final kind = attention[s.id]; // 'ask' | 'plan' | null
    final unreadCount = ref.watch(
      sessionUnreadCountProvider.select((counts) => counts[s.id] ?? 0),
    );
    final activity = ref.watch(
      sessionActivityIndexProvider.select((index) => index.of(s.id)),
    );
    final colors = Theme.of(context).colorScheme;
    final metaLine = _sessionMetaLine(s, activity, AppStrings.of(context));

    final tile = Semantics(
      selected: selected,
      child: Ink(
        color: selected ? colors.primary.withValues(alpha: .12) : null,
        child: InkWell(
          onLongPress: () =>
              _showSessionActions(context, ref, s, selected: selected),
          onTap: selected ? null : () => context.go('/sessions/${s.id}'),
          child: Padding(
            padding: EdgeInsets.symmetric(
              horizontal: inPane ? 8 : (compact ? 12 : 14),
              vertical: compact ? (inPane ? 5 : 6) : (inPane ? 9 : 10),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                SizedBox(
                  width: 8,
                  child: SessionStatusDot(
                    activity: activity,
                    size: 6,
                    borderColor: Colors.transparent,
                    borderWidth: 0,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          Expanded(
                            child: Text(
                              s.title.trim().isEmpty
                                  ? 'Untitled session'
                                  : s.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: compact ? 13.5 : 14.5,
                                height: 1.2,
                                fontWeight: FontWeight.w600,
                                color: colors.onSurface,
                              ),
                            ),
                          ),
                          if (kind != null) ...[
                            const SizedBox(width: 8),
                            _AttentionBadge(kind: kind),
                          ],
                          if (unreadCount > 0) ...[
                            const SizedBox(width: 8),
                            _UnreadBadge(count: unreadCount),
                          ],
                        ],
                      ),
                      if (metaLine.isNotEmpty) ...[
                        SizedBox(height: compact ? 2 : 3),
                        Text(
                          metaLine,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: compact ? 11.5 : 12,
                            height: 1.2,
                            color: activity.hasStatusDot
                                ? activity.color(Theme.of(context).brightness)
                                : colors.onSurfaceVariant.withValues(
                                    alpha: 0.85,
                                  ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (s.childLastActiveAt != null) ...[
                  const SizedBox(width: 8),
                  _ActivityTime(s.childLastActiveAt),
                ],
              ],
            ),
          ),
        ),
      ),
    );

    final row = kind == null ? tile : _AttentionWrap(kind: kind, child: tile);
    return Dismissible(
      key: ValueKey('session-${s.id}'),
      direction: DismissDirection.endToStart,
      confirmDismiss: (_) => _confirmDelete(context, s),
      background: const SizedBox.shrink(),
      secondaryBackground: const _DeleteBackground(),
      onDismissed: (_) => _handleDismissed(context, ref, s, selected: selected),
      child: row,
    );
  }
}

Future<void> _showSessionActions(
  BuildContext context,
  WidgetRef ref,
  SessionDto s, {
  bool selected = false,
}) async {
  final action = await showModalBottomSheet<String>(
    context: context,
    showDragHandle: true,
    builder: (ctx) => SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            title: const Text('Rename session'),
            leading: const Icon(Icons.edit),
            onTap: () => Navigator.pop(ctx, 'rename'),
          ),
          if (s.cwd?.isNotEmpty ?? false) ...[
            ListTile(
              title: const Text('New session in this folder'),
              leading: const Icon(Icons.add),
              onTap: () => Navigator.pop(ctx, 'new'),
            ),
            ListTile(
              title: const Text('Copy working directory'),
              leading: const Icon(Icons.copy),
              onTap: () => Navigator.pop(ctx, 'copy'),
            ),
          ],
          ListTile(
            title: const Text('Delete session'),
            leading: const Icon(Icons.delete_outline),
            onTap: () => Navigator.pop(ctx, 'delete'),
          ),
        ],
      ),
    ),
  );
  if (!context.mounted) return;
  if (action == 'new') {
    context.push(
      Uri(path: '/sessions/new', queryParameters: {'cwd': s.cwd!}).toString(),
    );
  }
  if (action == 'copy') {
    await Clipboard.setData(ClipboardData(text: s.cwd!));
    return;
  }
  if (action == 'delete' &&
      await _confirmDelete(context, s) &&
      context.mounted) {
    _handleDismissed(context, ref, s, selected: selected);
  }
  if (action == 'rename') {
    var name = s.title;
    final result = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Rename session'),
        content: TextFormField(initialValue: name, onChanged: (v) => name = v),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, name),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    if (result != null && result.trim().isNotEmpty && context.mounted) {
      try {
        await ref.read(sessionsProvider.notifier).rename(s.id, result.trim());
      } catch (e) {
        if (context.mounted) {
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(SnackBar(content: Text('$e')));
        }
      }
    }
  }
}

Future<bool> _confirmDelete(BuildContext context, SessionDto session) async {
  final title = session.title.trim().isEmpty
      ? 'This session'
      : session.title.trim();
  final confirmed = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: const Text('Delete session?'),
      content: Text(
        '$title will be stopped on the desktop. This cannot be undone.',
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(dialogContext, false),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(dialogContext, true),
          style: FilledButton.styleFrom(
            backgroundColor: Theme.of(dialogContext).colorScheme.error,
            foregroundColor: Theme.of(dialogContext).colorScheme.onError,
          ),
          child: const Text('Delete'),
        ),
      ],
    ),
  );
  return confirmed == true;
}

String _deleteFailure(Object error) {
  if (error is ApiException && error.detail.trim().isNotEmpty) {
    return error.detail.trim();
  }
  return 'Could not delete this session.';
}

class _DeleteBackground extends StatelessWidget {
  const _DeleteBackground();

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      alignment: Alignment.centerRight,
      padding: const EdgeInsets.symmetric(horizontal: 20),
      color: colors.error,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.end,
        children: [
          Icon(Icons.delete_outline, color: colors.onError),
          const SizedBox(width: 8),
          Text(
            'Delete',
            style: TextStyle(
              color: colors.onError,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

class _UnreadBadge extends StatelessWidget {
  const _UnreadBadge({required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final label = count > 99 ? '99+' : '$count';
    final semanticsLabel = count == 1
        ? '1 unread message'
        : '$label unread messages';
    return Semantics(
      label: semanticsLabel,
      child: ExcludeSemantics(
        child: Container(
          height: 20,
          constraints: const BoxConstraints(minWidth: 20),
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 6),
          decoration: BoxDecoration(
            color: colors.primary,
            borderRadius: BorderRadius.circular(999),
          ),
          child: Text(
            label,
            style: TextStyle(
              color: colors.onPrimary,
              fontSize: 11,
              fontWeight: FontWeight.w700,
            ),
          ),
        ),
      ),
    );
  }
}

/// 整行柔和呼吸高亮:1.6s 周期,尊重 prefers-reduced-motion。
class _AttentionWrap extends StatelessWidget {
  final String kind;
  final Widget child;
  const _AttentionWrap({required this.kind, required this.child});

  @override
  Widget build(BuildContext context) {
    final color = KillLaColors.attention(kind);
    return Container(
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        border: Border(left: BorderSide(color: color, width: 3)),
      ),
      child: child,
    );
  }
}

class _AttentionBadge extends StatelessWidget {
  final String kind;
  const _AttentionBadge({required this.kind});

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
    decoration: BoxDecoration(
      color: KillLaColors.attention(kind),
      borderRadius: BorderRadius.circular(999),
    ),
    child: Text(
      kind == 'plan' ? 'Plan' : 'Ask',
      style: const TextStyle(
        color: Colors.white,
        fontSize: 10.5,
        fontWeight: FontWeight.w700,
      ),
    ),
  );
}

class _EmptyView extends StatelessWidget {
  const _EmptyView();
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 56,
              height: 56,
              decoration: BoxDecoration(
                color: colors.primary.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(18),
              ),
              alignment: Alignment.center,
              child: Icon(
                Icons.chat_bubble_outline_rounded,
                size: 26,
                color: colors.primary,
              ),
            ),
            const SizedBox(height: 16),
            Text(
              'No active sessions',
              style: TextStyle(
                fontSize: 16,
                color: colors.onSurface,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              'Start a session on your connected desktop.',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: colors.onSurfaceVariant),
            ),
            const SizedBox(height: 20),
            FilledButton.icon(
              onPressed: () => context.push('/sessions/new'),
              icon: const Icon(Icons.add_rounded, size: 18),
              label: const Text('New session'),
            ),
          ],
        ),
      ),
    );
  }
}

class _ErrorView extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;
  const _ErrorView({required this.message, required this.onRetry});
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.cloud_off_rounded,
              size: 40,
              color: colors.onSurfaceVariant,
            ),
            const SizedBox(height: 10),
            Text(
              message,
              textAlign: TextAlign.center,
              style: TextStyle(color: colors.onSurfaceVariant),
            ),
            const SizedBox(height: 16),
            FilledButton(onPressed: onRetry, child: const Text('Retry')),
          ],
        ),
      ),
    );
  }
}
