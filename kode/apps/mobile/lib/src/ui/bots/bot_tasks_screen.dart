/// 伙伴任务板 —— 状态、待审批计划 / 起草消息、一键批准 / 拒绝。
///
/// 数据来自 `botTasksProvider`(GET /api/v1/messaging/workbench/watches),
/// `bot.board.updated` 事件由 provider 去抖增量刷新;这里不做轮询。
/// 名字 / 头像只读 `botRosterProvider`,不影响任务数据链路。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../protocol/bot_tasks.dart';
import '../../state/providers.dart';
import '../glass.dart';
import 'bot_avatar.dart';

class BotTasksScreen extends ConsumerStatefulWidget {
  const BotTasksScreen({super.key});

  @override
  ConsumerState<BotTasksScreen> createState() => _BotTasksScreenState();
}

class _BotTasksScreenState extends ConsumerState<BotTasksScreen> {
  String? _statusFilter; // null = All
  bool _reviewing = false;

  Future<void> _review(BotTask task, bool approve) async {
    if (_reviewing) return;
    setState(() => _reviewing = true);
    try {
      await ref
          .read(botTasksProvider.notifier)
          .review(task.id, approve: approve);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException
                ? error.detail.isNotEmpty
                      ? error.detail
                      : error.error
                : 'Could not review this task.',
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _reviewing = false);
    }
  }

  Future<void> _refresh() async {
    ref.invalidate(botRosterProvider);
    ref.read(syncedImageRetryEpochProvider.notifier).state++;
    await ref.read(botTasksProvider.notifier).refresh();
  }

  @override
  Widget build(BuildContext context) {
    final tasks = ref.watch(botTasksProvider);
    final rows = tasks.valueOrNull ?? const <BotTask>[];
    final filtered = _statusFilter == null
        ? rows
        : rows.where((task) => task.status == _statusFilter).toList();
    final awaiting = rows.where((task) => task.needsApproval).length;

    return GlassScaffold(
      appBar: GlassAppBar(
        title: _AppBarTitle(awaiting: awaiting),
        actions: awaiting > 0 ? [_AwaitingBadge(count: awaiting)] : const [],
      ),
      body: Column(
        children: [
          _StatusFilters(
            selected: _statusFilter,
            onChanged: (status) => setState(() => _statusFilter = status),
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _refresh,
              child: _boardBody(tasks, rows, filtered),
            ),
          ),
        ],
      ),
    );
  }

  Widget _boardBody(
    AsyncValue<List<BotTask>> tasks,
    List<BotTask> rows,
    List<BotTask> filtered,
  ) {
    if (tasks.isLoading && rows.isEmpty) {
      return const _BoardPlaceholder(
        icon: Icons.hourglass_top_rounded,
        title: 'Loading bot tasks',
        message: 'Pull down to refresh at any time.',
      );
    }
    if (tasks.hasError && rows.isEmpty) {
      return _BoardPlaceholder(
        icon: Icons.cloud_off_rounded,
        title: 'Could not load tasks',
        message: tasks.error.toString(),
        action: FilledButton.icon(
          onPressed: _refresh,
          icon: const Icon(Icons.refresh_rounded, size: 18),
          label: const Text('Retry'),
        ),
      );
    }
    if (filtered.isEmpty) {
      return _BoardPlaceholder(
        icon: rows.isEmpty
            ? Icons.inbox_outlined
            : Icons.filter_alt_off_outlined,
        title: rows.isEmpty ? 'No bot tasks yet' : 'No tasks with this status',
        message: rows.isEmpty
            ? 'Approvals and tasks from your bots will appear here.'
            : 'Try another status filter to see more tasks.',
      );
    }
    return ListView.separated(
      key: const ValueKey('bot-tasks-list'),
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 24),
      itemCount: filtered.length,
      separatorBuilder: (_, _) => const SizedBox(height: 10),
      itemBuilder: (context, index) => _TaskCard(
        task: filtered[index],
        busy: _reviewing,
        onReview: (approve) => _review(filtered[index], approve),
      ),
    );
  }
}

/// 任务状态的语义配色;needs_user 醒目、done / cancelled 弱化。
(Color, IconData) _statusStyle(String status, ColorScheme colors) =>
    switch (status) {
      BotTaskStatus.needsUser => (colors.error, Icons.priority_high_rounded),
      BotTaskStatus.inProgress => (colors.tertiary, Icons.play_arrow_rounded),
      BotTaskStatus.waiting => (colors.secondary, Icons.schedule_rounded),
      BotTaskStatus.planned => (colors.primary, Icons.event_note_rounded),
      BotTaskStatus.done => (colors.onSurfaceVariant, Icons.check_rounded),
      BotTaskStatus.cancelled => (colors.onSurfaceVariant, Icons.block_rounded),
      _ => (colors.onSurfaceVariant, Icons.circle_outlined),
    };

bool _isQuietStatus(String status) =>
    status == BotTaskStatus.done || status == BotTaskStatus.cancelled;

class _AppBarTitle extends StatelessWidget {
  const _AppBarTitle({required this.awaiting});
  final int awaiting;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        const Text('Bot Tasks'),
        const SizedBox(height: 2),
        Text(
          awaiting > 0
              ? '$awaiting awaiting approval'
              : 'Approvals and task progress',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w500,
            color: colors.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}

class _AwaitingBadge extends StatelessWidget {
  const _AwaitingBadge({required this.count});
  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return Semantics(
      label: '$count tasks awaiting approval',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
        decoration: BoxDecoration(
          color: colors.error.withValues(alpha: dark ? .20 : .12),
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: colors.error.withValues(alpha: .5)),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.pending_actions_rounded, size: 14, color: colors.error),
            const SizedBox(width: 5),
            Text(
              '$count',
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w800,
                color: colors.error,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _StatusFilters extends StatelessWidget {
  const _StatusFilters({required this.selected, required this.onChanged});
  final String? selected;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Row(
        children: [
          _StatusChip(
            label: 'All',
            icon: Icons.apps_rounded,
            color: colors.primary,
            selected: selected == null,
            onSelected: () => onChanged(null),
          ),
          for (final status in BotTaskStatus.values)
            Padding(
              padding: const EdgeInsets.only(left: 8),
              child: _StatusChip(
                label: BotTaskStatus.label(status),
                icon: _statusStyle(status, colors).$2,
                color: _statusStyle(status, colors).$1,
                subdued: _isQuietStatus(status),
                selected: selected == status,
                onSelected: () => onChanged(status),
              ),
            ),
        ],
      ),
    );
  }
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({
    required this.label,
    required this.icon,
    required this.color,
    required this.selected,
    required this.onSelected,
    this.subdued = false,
  });
  final String label;
  final IconData icon;
  final Color color;
  final bool selected;
  final bool subdued;
  final VoidCallback onSelected;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final quiet = subdued && !selected;
    final ink = selected ? color : colors.onSurfaceVariant;
    return ChoiceChip(
      label: Text(label),
      avatar: Icon(icon, size: 14, color: ink.withValues(alpha: quiet ? .7 : 1)),
      selected: selected,
      showCheckmark: false,
      visualDensity: VisualDensity.compact,
      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
      backgroundColor: colors.surface.withValues(alpha: dark ? .55 : .70),
      selectedColor: color.withValues(alpha: dark ? .24 : .16),
      side: BorderSide(
        color: selected
            ? color.withValues(alpha: .75)
            : colors.outline.withValues(alpha: quiet ? .32 : .55),
      ),
      labelStyle: TextStyle(
        fontSize: 12,
        fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
        color: ink.withValues(alpha: quiet ? .7 : 1),
      ),
      onSelected: (_) => onSelected(),
    );
  }
}

/// 空 / 加载 / 错误共用的居中小型面板;保留 AlwaysScrollableScrollPhysics,
/// 这样 RefreshIndicator 在任何状态都能下拉重试。
class _BoardPlaceholder extends StatelessWidget {
  const _BoardPlaceholder({
    required this.icon,
    required this.title,
    this.message,
    this.action,
  });
  final IconData icon;
  final String title;
  final String? message;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(16, 88, 16, 24),
      children: [
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: GlassSurface(
              padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    width: 52,
                    height: 52,
                    decoration: BoxDecoration(
                      color: colors.primary.withValues(
                        alpha: dark ? .12 : .08,
                      ),
                      shape: BoxShape.circle,
                      border: Border.all(
                        color: colors.primary.withValues(alpha: .32),
                      ),
                    ),
                    child: Icon(icon, size: 26, color: colors.primary),
                  ),
                  const SizedBox(height: 16),
                  Text(
                    title,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: colors.onSurface,
                    ),
                  ),
                  if (message != null && message!.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    Text(
                      message!,
                      textAlign: TextAlign.center,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.35,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                  if (action != null) ...[const SizedBox(height: 16), action!],
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _TaskCard extends StatelessWidget {
  const _TaskCard({
    required this.task,
    required this.busy,
    required this.onReview,
  });
  final BotTask task;
  final bool busy;
  final ValueChanged<bool> onReview;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final title = task.title.trim().isEmpty ? 'Untitled task' : task.title.trim();
    return GlassSurface(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              BotAvatar(botId: task.bot, size: 36),
              const SizedBox(width: 10),
              Expanded(child: BotIdentityLabel(botId: task.bot)),
              const SizedBox(width: 8),
              _StatusBadge(status: task.status),
            ],
          ),
          const SizedBox(height: 12),
          Text(
            title,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 17,
              fontWeight: FontWeight.w800,
              letterSpacing: -.2,
              height: 1.25,
              color: colors.onSurface,
            ),
          ),
          if (task.detail.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(
              task.detail,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                height: 1.35,
                color: colors.onSurfaceVariant,
              ),
            ),
          ],
          if (task.reason.isNotEmpty) ...[
            const SizedBox(height: 6),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 1),
                  child: Icon(
                    Icons.info_outline_rounded,
                    size: 13,
                    color: colors.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    'Reason: ${task.reason}',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
          ],
          if (task.needsApproval) ...[
            const SizedBox(height: 12),
            _ApprovalBlock(task: task, busy: busy, onReview: onReview),
          ],
        ],
      ),
    );
  }
}

class _StatusBadge extends StatelessWidget {
  const _StatusBadge({required this.status});
  final String status;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final (color, icon) = _statusStyle(status, colors);
    final quiet = _isQuietStatus(status);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
      decoration: BoxDecoration(
        color: color.withValues(
          alpha: quiet ? (dark ? .08 : .06) : (dark ? .18 : .12),
        ),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: color.withValues(alpha: quiet ? .22 : .45)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 12, color: color.withValues(alpha: quiet ? .7 : 1)),
          const SizedBox(width: 4),
          Text(
            BotTaskStatus.label(status),
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w700,
              color: color.withValues(alpha: quiet ? .8 : 1),
            ),
          ),
        ],
      ),
    );
  }
}

/// 待审批区:独立的强调块,步骤 / pending_action 与批准 / 拒绝按钮分层。
class _ApprovalBlock extends StatelessWidget {
  const _ApprovalBlock({
    required this.task,
    required this.busy,
    required this.onReview,
  });
  final BotTask task;
  final bool busy;
  final ValueChanged<bool> onReview;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final accent = colors.secondary;
    final heading = task.kind == BotTaskKind.plan
        ? 'Plan awaiting approval'
        : 'Outbound message awaiting approval';
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: dark ? .10 : .07),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: accent.withValues(alpha: dark ? .34 : .28)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                task.kind == BotTaskKind.plan
                    ? Icons.fact_check_outlined
                    : Icons.send_rounded,
                size: 16,
                color: accent,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  heading,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w700,
                    color: accent,
                  ),
                ),
              ),
              if (busy)
                const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
            ],
          ),
          for (final step in task.steps) ...[
            const SizedBox(height: 6),
            Text(
              '• ${step.title}',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 13, color: colors.onSurface),
            ),
            if (step.detail.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(left: 12, top: 2),
                child: Text(
                  step.detail,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
          ],
          if (task.pendingAction.isNotEmpty) ...[
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: colors.surface.withValues(alpha: dark ? .60 : .75),
                borderRadius: BorderRadius.circular(12),
              ),
              child: Text(
                'Pending action: ${_describePendingAction(task.pendingAction)}',
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
              ),
            ),
          ],
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  key: ValueKey('bot-task-approve-${task.id}'),
                  onPressed: busy ? null : () => onReview(true),
                  icon: const Icon(Icons.check_rounded, size: 18),
                  label: const Text('Approve'),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: OutlinedButton.icon(
                  key: ValueKey('bot-task-reject-${task.id}'),
                  onPressed: busy ? null : () => onReview(false),
                  icon: const Icon(Icons.close_rounded, size: 18),
                  label: const Text('Reject'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// `payload["pending_action"]` 是只增不破的可选对象,只做扁平摘要展示。
String _describePendingAction(Map<String, dynamic> action) =>
    action.entries.map((entry) => '${entry.key}: ${entry.value}').join(' · ');
