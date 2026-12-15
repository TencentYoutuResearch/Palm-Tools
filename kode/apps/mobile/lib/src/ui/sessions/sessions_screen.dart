// session 列表屏 — 启动 home。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../theme.dart';
import 'backend_identity.dart';
import 'session_appearance.dart';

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

class SessionsScreen extends ConsumerStatefulWidget {
  const SessionsScreen({super.key});

  @override
  ConsumerState<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends ConsumerState<SessionsScreen> {
  final Set<String> _expandedGroups = <String>{};
  bool _groupsInitialized = false;
  bool _searching = false;
  final TextEditingController _searchCtrl = TextEditingController();
  String _query = '';
  int _filter = 0;

  late final AppLifecycleListener _lifecycleListener;

  @override
  void initState() {
    super.initState();
    _lifecycleListener = AppLifecycleListener(
      onResume: () => unawaited(
        ref.read(sessionsProvider.notifier).refresh(showLoading: false),
      ),
    );
  }

  @override
  void dispose() {
    _lifecycleListener.dispose();
    _searchCtrl.dispose();
    super.dispose();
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
    final attention = ref.watch(sessionAttentionProvider);
    final unread = ref.watch(sessionUnreadCountProvider);
    // kode.json/v1 三游标账本的未读态(news - seen),旧 host 为空表。
    final ledgerUnread = ref.watch(sessionUnreadProvider);
    bool needsAttention(SessionDto s) =>
        attention.containsKey(s.id) ||
        (unread[s.id] ?? 0) > 0 ||
        (ledgerUnread[s.id.toString()] ?? 0) > 0;
    final rows = sessions.valueOrNull ?? <SessionDto>[];

    final colors = Theme.of(context).colorScheme;
    final totalCount = sessions.valueOrNull?.length ?? 0;
    final pendingCount = ref.watch(memoryPendingCountProvider);

    return GlassScaffold(
      appBar: GlassAppBar(
        title: InkWell(
          borderRadius: BorderRadius.circular(12),
          // Account relays and direct bridge bindings manage hosts on /devices;
          // only self-hosted sync servers expose multi-worker switching.
          onTap: () => context.push(
            (endpoint?.isRelay ?? false) ||
                    endpoint?.serverKind == 'kode-bridge'
                ? '/devices'
                : '/workers',
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 7,
                  height: 7,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: wsError != null
                        ? KillLaColors.busy
                        : KillLaColors.accent,
                  ),
                ),
                const SizedBox(width: 8),
                Flexible(
                  child: Text(
                    endpoint?.activeWorkerName ??
                        endpoint?.deviceName ??
                        'Sessions',
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 17,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.2,
                    ),
                  ),
                ),
                const SizedBox(width: 2),
                Icon(
                  Icons.keyboard_arrow_down_rounded,
                  size: 18,
                  color: colors.onSurfaceVariant,
                ),
              ],
            ),
          ),
        ),
        actions: [
          IconButton(
            key: const ValueKey('sessions-bot-tasks-button'),
            tooltip: 'Bot tasks',
            onPressed: endpoint == null
                ? null
                : () => context.push('/bots/tasks'),
            icon: const Icon(Icons.checklist_rtl_outlined),
          ),
          IconButton(
            key: const ValueKey('sessions-memory-button'),
            tooltip: 'Memory',
            onPressed: endpoint == null ? null : () => context.push('/memory'),
            icon: Badge(
              isLabelVisible: pendingCount > 0,
              label: Text('$pendingCount'),
              child: const Icon(Icons.auto_stories_outlined),
            ),
          ),
          if (totalCount > 3 || _searching)
            IconButton(
              tooltip: _searching ? 'Close search' : 'Search sessions',
              icon: Icon(
                _searching ? Icons.close_rounded : Icons.search_rounded,
              ),
              onPressed: () {
                setState(() {
                  _searching = !_searching;
                  if (!_searching) {
                    _searchCtrl.clear();
                    _query = '';
                  }
                });
              },
            ),
          IconButton(
            tooltip: 'New session',
            icon: const Icon(Icons.add_rounded),
            onPressed: endpoint == null
                ? null
                : () => context.push('/sessions/new'),
          ),
        ],
      ),
      body: Column(
        children: [
          _ConnBanner(error: wsError),
          if (rows.isNotEmpty)
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Row(
                children: [
                  for (final (i, label) in [
                    'All',
                    'Running (${rows.where((s) => s.status == "busy").length})',
                    'Attention (${rows.where(needsAttention).length})',
                  ].indexed)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: ChoiceChip(
                        label: Text(label),
                        selected: _filter == i,
                        onSelected: (_) => setState(() => _filter = i),
                      ),
                    ),
                ],
              ),
            ),

          if (_searching)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
              child: TextField(
                controller: _searchCtrl,
                autofocus: true,
                onChanged: (v) => setState(() => _query = v),
                style: const TextStyle(fontSize: 14),
                decoration: InputDecoration(
                  hintText: 'Search sessions, bots, workspaces…',
                  prefixIcon: const Icon(Icons.search_rounded, size: 18),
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
                    vertical: 10,
                  ),
                  filled: true,
                  fillColor: colors.surfaceContainerHighest.withValues(
                    alpha: 0.45,
                  ),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(14),
                    borderSide: BorderSide.none,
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
                if (list.isEmpty) return const _EmptyView();
                final filtered = list
                    .where(
                      (s) =>
                          _matchesQuery(s) &&
                          (_filter == 0 ||
                              (_filter == 1
                                  ? s.status == "busy"
                                  : needsAttention(s))),
                    )
                    .toList();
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
                      () => _SectionLabel(title: '伙伴', count: botGroups.length),
                    ),
                    ('bots-gap', () => const SizedBox(height: 8)),
                    for (var i = 0; i < botGroups.length; i++) ...[
                      (
                        'bot:${botGroups[i].botId}',
                        () => _BotSessionCard(bot: botGroups[i]),
                      ),
                      if (i != botGroups.length - 1)
                        (
                          'bot-gap:${botGroups[i].botId}',
                          () => const SizedBox(height: 8),
                        ),
                    ],
                    if (groups.isNotEmpty)
                      ('sections-gap', () => const SizedBox(height: 20)),
                  ],
                  if (groups.isNotEmpty) ...[
                    if (botGroups.isNotEmpty) ...[
                      (
                        'workspace-label',
                        () => _SectionLabel(
                          title: '工作区',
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
                  onRefresh: () async {
                    ref.invalidate(botRosterProvider);
                    ref.read(syncedImageRetryEpochProvider.notifier).state++;
                    await ref.read(sessionsProvider.notifier).refresh();
                  },
                  child: ListView.builder(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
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
  const _SectionLabel({required this.title, required this.count});

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: Row(
        children: [
          Text(
            title,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.3,
              color: colors.onSurfaceVariant,
            ),
          ),
          const SizedBox(width: 6),
          Text(
            '$count',
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              color: colors.onSurfaceVariant.withValues(alpha: 0.7),
            ),
          ),
        ],
      ),
    );
  }
}

class _BotSessionCard extends ConsumerWidget {
  final _BotGroup bot;
  const _BotSessionCard({required this.bot});

  void _openSession(BuildContext context, WidgetRef ref, int sessionId) {
    final sessions = ref.read(sessionsProvider.notifier);
    GoRouter.of(context)
        .push('/sessions/$sessionId')
        .whenComplete(() => sessions.refresh(showLoading: false));
  }

  void _showAllSessions(BuildContext context, WidgetRef ref) {
    final colors = Theme.of(context).colorScheme;
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetCtx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
                child: Text(
                  '${bot.name} · ${bot.sessions.length} sessions',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: colors.onSurface,
                  ),
                ),
              ),
              Flexible(
                child: ListView.separated(
                  shrinkWrap: true,
                  itemCount: bot.sessions.length,
                  separatorBuilder: (_, _) => Divider(
                    height: 1,
                    color: colors.outlineVariant.withValues(alpha: 0.3),
                  ),
                  itemBuilder: (_, index) {
                    final row = bot.sessions[index];
                    final kindLabel = switch (row.botKind) {
                      'main' => '主会话',
                      'subtask' => '子任务',
                      'adopted' => '归入会话',
                      _ => row.parentSessionId != null ? '子会话' : '会话',
                    };
                    final title = row.title.trim().isNotEmpty
                        ? row.title.trim()
                        : bot.name;
                    return ListTile(
                      contentPadding: const EdgeInsets.symmetric(horizontal: 6),
                      leading: SessionStatusAvatar(
                        session: row,
                        backendKey: row.backendKey,
                        working: row.status == 'busy',
                        size: 34,
                      ),
                      title: Text(
                        title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      subtitle: Text(
                        '$kindLabel · ${row.model}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                      trailing: const Icon(
                        Icons.chevron_right_rounded,
                        size: 18,
                      ),
                      onTap: () {
                        Navigator.of(sheetCtx).pop();
                        _openSession(context, ref, row.id);
                      },
                    );
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = bot.primary;
    final attention = ref.watch(sessionAttentionProvider);
    final kind = attention[s.id];
    final unreadCount = ref.watch(
      sessionUnreadCountProvider.select(
        (counts) =>
            bot.sessions.fold<int>(0, (sum, r) => sum + (counts[r.id] ?? 0)),
      ),
    );
    final colors = Theme.of(context).colorScheme;
    final working = bot.sessions.any((row) => row.status == 'busy');
    final subtitle = (bot.tagline != null && bot.tagline!.isNotEmpty)
        ? bot.tagline!
        : _sessionMetaLine(s);

    final botAvatarImage =
        s.avatarImage ?? ref.watch(botAvatarImagesProvider)[bot.botId];
    final content = ClipRRect(
      borderRadius: BorderRadius.circular(18),
      child: GlassSurface(
        radius: 18,
        child: Stack(
          children: [
            Positioned.fill(
              child: SessionBackgroundLayer(session: s, compact: true),
            ),
            InkWell(
              onTap: () => _openSession(context, ref, s.id),
              onLongPress: bot.sessions.length > 1
                  ? () => _showAllSessions(context, ref)
                  : null,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 12,
                ),
                child: Row(
                  children: [
                    SessionStatusAvatar(
                      session: s,
                      avatarImage: botAvatarImage,
                      backendKey: s.backendKey,
                      working: working,
                      size: 42,
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  bot.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 15,
                                    fontWeight: FontWeight.w600,
                                    color: colors.onSurface,
                                  ),
                                ),
                              ),
                              if (bot.sessions.length > 1) ...[
                                const SizedBox(width: 6),
                                GestureDetector(
                                  behavior: HitTestBehavior.opaque,
                                  onTap: () => _showAllSessions(context, ref),
                                  child: Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 7,
                                      vertical: 2,
                                    ),
                                    decoration: BoxDecoration(
                                      color: colors.onSurface.withValues(
                                        alpha: 0.10,
                                      ),
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                    child: Text(
                                      '${bot.sessions.length}',
                                      style: TextStyle(
                                        fontSize: 11,
                                        fontWeight: FontWeight.w600,
                                        color: colors.onSurfaceVariant,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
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
                          if (subtitle.isNotEmpty) ...[
                            const SizedBox(height: 3),
                            Text(
                              subtitle,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: colors.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: 4),
                    Icon(
                      Icons.chevron_right_rounded,
                      size: 18,
                      color: colors.onSurfaceVariant.withValues(alpha: 0.6),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );

    final wrapped = kind == null
        ? content
        : _AttentionWrap(kind: kind, child: content);
    if (bot.sessions.length > 1) return wrapped;
    return Dismissible(
      key: ValueKey('bot-session-${s.id}'),
      direction: DismissDirection.endToStart,
      confirmDismiss: (_) => _confirmDelete(context, s),
      background: const SizedBox.shrink(),
      secondaryBackground: ClipRRect(
        borderRadius: BorderRadius.circular(18),
        child: const _DeleteBackground(),
      ),
      onDismissed: (_) => _handleDismissed(context, ref, s),
      child: wrapped,
    );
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
        maxLines: 1,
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
  const _PathGroupCard({
    required this.group,
    this.childrenByParent = const {},
    required this.expanded,
    required this.onToggle,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return GlassSurface(
      radius: 18,
      child: Column(
        children: [
          Tooltip(
            message: group.key == '__unset__'
                ? 'No working directory'
                : group.key,
            child: InkWell(
              borderRadius: BorderRadius.vertical(
                top: const Radius.circular(18),
                bottom: Radius.circular(expanded ? 0 : 18),
              ),
              onTap: onToggle,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 11,
                ),
                child: Row(
                  children: [
                    Icon(
                      Icons.folder_copy_outlined,
                      size: 16,
                      color: colors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 9),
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
                    const SizedBox(width: 8),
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
                        onPressed: () => context.push(
                          Uri(
                            path: '/sessions/new',
                            queryParameters: {'cwd': group.key},
                          ).toString(),
                        ),
                      ),
                    const SizedBox(width: 4),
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
                session: group.sessions[i],
                childrenByParent: childrenByParent,
              ),
              if (i != group.sessions.length - 1)
                Divider(
                  height: 1,
                  thickness: 0.5,
                  indent: 62,
                  endIndent: 14,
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
class _SessionTreeTile extends StatefulWidget {
  final SessionDto session;
  final Map<int, List<SessionDto>> childrenByParent;
  final int depth;
  const _SessionTreeTile({
    required this.session,
    required this.childrenByParent,
    this.depth = 0,
  });

  @override
  State<_SessionTreeTile> createState() => _SessionTreeTileState();
}

class _SessionTreeTileState extends State<_SessionTreeTile> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final children =
        widget.childrenByParent[widget.session.id] ?? const <SessionDto>[];
    final running = children.where((s) => s.status == 'busy').length;
    final indent = 14.0 + 18.0 * widget.depth;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: EdgeInsets.only(left: 18.0 * widget.depth),
          child: _SessionTile(s: widget.session),
        ),
        if (children.isNotEmpty) ...[
          InkWell(
            key: ValueKey('session-children-${widget.session.id}'),
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: EdgeInsets.fromLTRB(indent + 48, 0, 14, 10),
              child: Row(
                children: [
                  Icon(
                    Icons.subdirectory_arrow_right_rounded,
                    size: 15,
                    color: colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 4),
                  Text(
                    running > 0
                        ? '${children.length} 个子会话 · $running 个运行中'
                        : '${children.length} 个子会话',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: running > 0
                          ? colors.primary
                          : colors.onSurfaceVariant,
                    ),
                  ),
                  Icon(
                    _open
                        ? Icons.keyboard_arrow_up_rounded
                        : Icons.keyboard_arrow_down_rounded,
                    size: 16,
                    color: colors.onSurfaceVariant,
                  ),
                ],
              ),
            ),
          ),
          if (_open)
            for (final child in children)
              _SessionTreeTile(
                session: child,
                childrenByParent: widget.childrenByParent,
                depth: widget.depth + 1,
              ),
        ],
      ],
    );
  }
}

String _sessionMetaLine(SessionDto s) {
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
  if (s.status == 'busy') {
    parts.add('Working');
  }
  return parts.join(' · ');
}

void _handleDismissed(BuildContext context, WidgetRef ref, SessionDto s) {
  final messenger = ScaffoldMessenger.of(context);
  final notifier = ref.read(sessionsProvider.notifier);
  notifier.removeLocal(s.id);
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
  const _SessionTile({required this.s});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final attention = ref.watch(sessionAttentionProvider);
    final kind = attention[s.id]; // 'ask' | 'plan' | null
    final unreadCount = ref.watch(
      sessionUnreadCountProvider.select((counts) => counts[s.id] ?? 0),
    );
    final colors = Theme.of(context).colorScheme;
    final metaLine = _sessionMetaLine(s);

    final tile = InkWell(
      onLongPress: () => _showSessionActions(context, ref, s),
      onTap: () {
        // Revalidate on return: the socket may have missed exits while away.
        final sessions = ref.read(sessionsProvider.notifier);
        GoRouter.of(context)
            .push('/sessions/${s.id}')
            .whenComplete(() => sessions.refresh(showLoading: false));
      },
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            SessionStatusAvatar(
              session: s,
              backendKey: s.backendKey,
              working: s.status == 'busy',
              size: 36,
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.center,
                    children: [
                      Expanded(
                        child: Text(
                          s.title.trim().isEmpty ? 'Untitled session' : s.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14.5,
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
                    const SizedBox(height: 3),
                    Text(
                      metaLine,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        color: s.status == 'busy'
                            ? colors.primary
                            : colors.onSurfaceVariant.withValues(alpha: 0.85),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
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
      onDismissed: (_) => _handleDismissed(context, ref, s),
      child: row,
    );
  }
}

Future<void> _showSessionActions(
  BuildContext context,
  WidgetRef ref,
  SessionDto s,
) async {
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
    _handleDismissed(context, ref, s);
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
