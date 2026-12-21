/// 伙伴任务板 —— 状态、待审批计划 / 起草消息、一键批准 / 拒绝。
///
/// 数据来自 `botTasksProvider`(GET /api/v1/messaging/workbench/watches),
/// `bot.board.updated` 事件由 provider 去抖增量刷新;这里不做轮询。
/// 名字 / 头像只读 `botRosterProvider`,不影响任务数据链路。
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/bot_tasks.dart';
import '../../state/providers.dart';
import '../glass.dart';
import 'bot_avatar.dart';

bool _needsHumanDecision(BotTask task) =>
    task.status == BotTaskStatus.needsUser;

class BotTasksScreen extends ConsumerStatefulWidget {
  const BotTasksScreen({super.key});

  @override
  ConsumerState<BotTasksScreen> createState() => _BotTasksScreenState();
}

class _BotTasksScreenState extends ConsumerState<BotTasksScreen> {
  String? _statusFilter = BotTaskStatus.needsUser; // null = All
  final Set<String> _busyTaskIds = <String>{};

  Future<void> _runTaskAction(
    String taskId,
    Future<void> Function() action, {
    required String fallback,
  }) async {
    if (_busyTaskIds.contains(taskId)) return;
    setState(() => _busyTaskIds.add(taskId));
    try {
      await action();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException
                ? error.detail.isNotEmpty
                      ? error.detail
                      : error.error
                : fallback,
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _busyTaskIds.remove(taskId));
    }
  }

  Future<void> _review(BotTask task, bool approve, {String? note}) =>
      _runTaskAction(
        task.id,
        () => ref
            .read(botTasksProvider.notifier)
            .review(task.id, approve: approve, note: note),
        fallback: AppStrings.of(context).reviewFailed,
      );

  Future<void> _setStatus(BotTask task, String status, {String? reason}) =>
      _runTaskAction(
        task.id,
        () => ref
            .read(botTasksProvider.notifier)
            .updateStatus(task.id, status, reason: reason),
        fallback: AppStrings.of(context).updateFailed,
      );

  Future<void> _openDetail(BotTask task) {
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

  Future<void> _refresh() async {
    ref.invalidate(botRosterProvider);
    ref.read(syncedImageRetryEpochProvider.notifier).state++;
    await ref.read(botTasksProvider.notifier).refresh();
  }

  @override
  Widget build(BuildContext context) {
    final tasks = ref.watch(botTasksProvider);
    final rows = tasks.valueOrNull ?? const <BotTask>[];
    final inboxRows = rows.where(_needsHumanDecision).toList(growable: false);
    final filtered = _statusFilter == null
        ? rows
        : rows.where((task) => task.status == _statusFilter).toList();
    final awaiting = inboxRows.length;
    final s = AppStrings.of(context);

    return GlassScaffold(
      appBar: GlassAppBar(
        title: _AppBarTitle(
          title: s.botTasksTitle,
          subtitle: s.botTasksSubtitle(awaiting),
        ),
        actions: awaiting > 0 ? [_AwaitingBadge(count: awaiting)] : const [],
      ),
      body: Column(
        children: [
          _StatusFilters(
            selected: _statusFilter,
            awaiting: awaiting,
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
    final s = AppStrings.of(context);
    if (tasks.isLoading && rows.isEmpty) {
      return _BoardPlaceholder(
        icon: Icons.hourglass_top_rounded,
        title: s.loadingBotTasks,
        message: s.pullToRefresh,
      );
    }
    if (tasks.hasError && rows.isEmpty) {
      return _BoardPlaceholder(
        icon: Icons.cloud_off_rounded,
        title: s.loadTasksFailed,
        message: tasks.error.toString(),
        action: FilledButton.icon(
          onPressed: _refresh,
          icon: const Icon(Icons.refresh_rounded, size: 18),
          label: Text(s.retry),
        ),
      );
    }
    if (filtered.isEmpty) {
      return _BoardPlaceholder(
        icon: rows.isEmpty
            ? Icons.inbox_outlined
            : Icons.filter_alt_off_outlined,
        title: rows.isEmpty ? s.noBotTasks : s.noTasksWithStatus,
        message: rows.isEmpty ? s.noBotTasksHint : s.tryAnotherFilter,
      );
    }
    return ListView.separated(
      key: const ValueKey('bot-tasks-list'),
      padding: const EdgeInsets.fromLTRB(12, 2, 12, 24),
      itemCount: filtered.length,
      separatorBuilder: (_, _) => const SizedBox(height: 8),
      itemBuilder: (context, index) => _TaskCard(
        key: ValueKey('task-${filtered[index].id}'),
        task: filtered[index],
        busy: _busyTaskIds.contains(filtered[index].id),
        onReview: (approve, note) =>
            _review(filtered[index], approve, note: note),
        onStatus: (status, reason) =>
            _setStatus(filtered[index], status, reason: reason),
        onOpen: () => _openDetail(filtered[index]),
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
  const _AppBarTitle({required this.title, required this.subtitle});
  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(title),
        const SizedBox(height: 2),
        Text(
          subtitle,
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
    final s = AppStrings.of(context);
    return Semantics(
      label: s.awaitingSemantics(count),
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
  const _StatusFilters({
    required this.selected,
    required this.awaiting,
    required this.onChanged,
  });
  final String? selected;
  final int awaiting;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final s = AppStrings.of(context);
    final statuses = [
      BotTaskStatus.needsUser,
      ...BotTaskStatus.values.where(
        (status) => status != BotTaskStatus.needsUser,
      ),
    ];
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Row(
        children: [
          _StatusChip(
            chipKey: const ValueKey('bot-status-chip-needs_user'),
            label: s.statusLabel(BotTaskStatus.needsUser),
            count: awaiting,
            icon: _statusStyle(BotTaskStatus.needsUser, colors).$2,
            color: _statusStyle(BotTaskStatus.needsUser, colors).$1,
            selected: selected == BotTaskStatus.needsUser,
            onSelected: () => onChanged(BotTaskStatus.needsUser),
          ),
          Padding(
            padding: const EdgeInsets.only(left: 8),
            child: _StatusChip(
              chipKey: const ValueKey('bot-status-chip-all'),
              label: s.allFilter,
              icon: Icons.apps_rounded,
              color: colors.primary,
              selected: selected == null,
              onSelected: () => onChanged(null),
            ),
          ),
          for (final status in statuses.skip(1))
            Padding(
              padding: const EdgeInsets.only(left: 8),
              child: _StatusChip(
                chipKey: ValueKey('bot-status-chip-$status'),
                label: s.statusLabel(status),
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
    this.count,
    this.chipKey,
  });
  final String label;
  final IconData icon;
  final Color color;
  final bool selected;
  final bool subdued;
  final int? count;
  final Key? chipKey;
  final VoidCallback onSelected;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final quiet = subdued && !selected;
    final ink = selected ? color : colors.onSurfaceVariant;
    final text = count != null && count! > 0 ? '$label $count' : label;
    return ChoiceChip(
      key: chipKey,
      label: Text(text),
      avatar: Icon(
        icon,
        size: 14,
        color: ink.withValues(alpha: quiet ? .7 : 1),
      ),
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
                      color: colors.primary.withValues(alpha: dark ? .12 : .08),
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

const _compactButtonStyle = ButtonStyle(
  visualDensity: VisualDensity.compact,
  minimumSize: WidgetStatePropertyAll(Size(0, 36)),
  padding: WidgetStatePropertyAll(
    EdgeInsets.symmetric(horizontal: 12, vertical: 8),
  ),
);

ButtonStyle _dangerButtonStyle(BuildContext context) {
  final error = Theme.of(context).colorScheme.error;
  return _compactButtonStyle.copyWith(
    foregroundColor: WidgetStateProperty.resolveWith(
      (states) => states.contains(WidgetState.disabled)
          ? error.withValues(alpha: .35)
          : error,
    ),
    side: WidgetStateProperty.resolveWith(
      (states) => BorderSide(
        color: error.withValues(
          alpha: states.contains(WidgetState.disabled) ? .18 : .45,
        ),
      ),
    ),
  );
}

typedef _PrimaryAction = ({
  String label,
  String status,
  String? reason,
  IconData icon,
});

_PrimaryAction? _primaryActionFor(BotTask task, AppStrings s) =>
    switch (task.status) {
      BotTaskStatus.needsUser => (
        label: s.approve,
        status: BotTaskStatus.inProgress,
        reason: '',
        icon: Icons.check_circle_outline_rounded,
      ),
      BotTaskStatus.planned => (
        label: s.start,
        status: BotTaskStatus.inProgress,
        reason: '',
        icon: Icons.play_arrow_rounded,
      ),
      BotTaskStatus.waiting => (
        label: s.continueTask,
        status: BotTaskStatus.inProgress,
        reason: '',
        icon: Icons.play_arrow_rounded,
      ),
      BotTaskStatus.inProgress => (
        label: s.complete,
        status: BotTaskStatus.done,
        reason: '',
        icon: Icons.task_alt_rounded,
      ),
      _ => null,
    };

String _taskTitle(BotTask task, AppStrings s) {
  final title = task.title.trim();
  return title.isEmpty ? s.untitledTask : title;
}

String _taskSummary(BotTask task) {
  if (task.steps.isNotEmpty) {
    final step = task.steps.first;
    if (step.title.trim().isNotEmpty) return step.title.trim();
    if (step.detail.trim().isNotEmpty) return step.detail.trim();
  }
  final detail = task.detail.trim();
  if (detail.isNotEmpty) return detail;
  return task.reason.trim();
}

IconData _decisionIcon(BotTask task) => switch (task.kind) {
  BotTaskKind.plan => Icons.fact_check_outlined,
  BotTaskKind.outbound => Icons.send_rounded,
  _ => Icons.rule_rounded,
};

String _decisionPrompt(BotTask task, AppStrings s) => switch (task.kind) {
  BotTaskKind.plan => s.decisionApprovePlan,
  BotTaskKind.outbound => s.decisionSendOutbound,
  _ => s.decisionAcceptTask,
};

String _decisionHeadline(BotTask task) {
  if (task.kind == BotTaskKind.plan) {
    final first = task.steps.firstOrNull;
    if (first != null) {
      final title = first.title.trim();
      if (title.isNotEmpty) return title;
      final detail = first.detail.trim();
      if (detail.isNotEmpty) return detail;
    }
  }
  if (task.kind == BotTaskKind.outbound) {
    final detail = task.detail.trim();
    if (detail.isNotEmpty) return detail;
    final reason = task.reason.trim();
    if (reason.isNotEmpty) return reason;
  }
  return '';
}

/// 老板视角：先给“为什么需要你”，而不是把大段执行背景全塞进列表。
String _decisionBrief(BotTask task) {
  final reason = task.reason.trim();
  if (reason.isNotEmpty) return reason;
  if (task.kind == BotTaskKind.plan) {
    final first = task.steps.firstOrNull;
    if (first != null) {
      final detail = first.detail.trim();
      if (detail.isNotEmpty) return detail;
    }
    final more = task.steps
        .skip(1)
        .map((step) => step.title.trim())
        .where((title) => title.isNotEmpty)
        .join('；');
    if (more.isNotEmpty) return more;
    return task.detail.trim();
  }
  if (task.kind == BotTaskKind.outbound) {
    return '';
  }
  return task.detail.trim();
}

class _TaskCard extends StatelessWidget {
  const _TaskCard({
    super.key,
    required this.task,
    required this.busy,
    required this.onReview,
    required this.onStatus,
    required this.onOpen,
  });
  final BotTask task;
  final bool busy;
  final void Function(bool approve, String? note) onReview;
  final void Function(String status, String? reason) onStatus;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final s = AppStrings.of(context);
    final title = _taskTitle(task, s);
    final summary = _taskSummary(task);
    final primary = _primaryActionFor(task, s);
    final needsDecision = task.status == BotTaskStatus.needsUser;
    return GlassSurface(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            onTap: onOpen,
            borderRadius: BorderRadius.circular(12),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 2),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      BotAvatar(botId: task.bot, size: 24),
                      const SizedBox(width: 8),
                      Expanded(
                        child: BotIdentityLabel(
                          botId: task.bot,
                          showTagline: false,
                        ),
                      ),
                      const SizedBox(width: 8),
                      _StatusBadge(status: task.status),
                      const SizedBox(width: 2),
                      Icon(
                        Icons.chevron_right_rounded,
                        size: 16,
                        color: colors.onSurfaceVariant,
                      ),
                    ],
                  ),
                  const SizedBox(height: 7),
                  Text(
                    title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 15.5,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -.1,
                      height: 1.25,
                      color: colors.onSurface,
                    ),
                  ),
                  if (needsDecision) ...[
                    const SizedBox(height: 8),
                    _DecisionPanel(
                      task: task,
                      label: s.decisionNeeded,
                      prompt: _decisionPrompt(task, s),
                      headline: _decisionHeadline(task),
                      brief: _decisionBrief(task),
                      compact: true,
                    ),
                  ] else if (summary.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      summary,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.35,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          if (task.status == BotTaskStatus.needsUser && task.needsApproval)
            _ApprovalActions(
              task: task,
              busy: busy,
              onReject: () => onReview(false, null),
              onApprove: () => onReview(true, null),
            )
          else if (task.status == BotTaskStatus.needsUser &&
              task.kind == BotTaskKind.task &&
              primary != null)
            _TaskActionBar(
              task: task,
              busy: busy,
              primary: primary,
              onPrimary: onStatus,
            ),
        ],
      ),
    );
  }
}

/// 决策摘要块：列表里给老板看“要决策什么”，详情页复用同一套视觉强调。
class _DecisionPanel extends StatelessWidget {
  const _DecisionPanel({
    required this.task,
    required this.label,
    required this.prompt,
    this.headline = '',
    this.brief = '',
    this.compact = false,
  });

  final BotTask task;
  final String label;
  final String prompt;
  final String headline;
  final String brief;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final accent = colors.primary;
    final promptMaxLines = compact ? 1 : 2;
    final headlineMaxLines = compact ? 2 : 3;
    final briefMaxLines = compact ? (headline.isEmpty ? 4 : 2) : null;
    return Container(
      width: double.infinity,
      padding: EdgeInsets.fromLTRB(11, compact ? 8 : 12, 11, compact ? 9 : 13),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: dark ? .09 : .06),
        borderRadius: BorderRadius.circular(compact ? 12 : 14),
        border: Border.all(color: accent.withValues(alpha: dark ? .38 : .30)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(_decisionIcon(task), size: compact ? 14 : 16, color: accent),
              const SizedBox(width: 5),
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: compact ? 11 : 12,
                    fontWeight: FontWeight.w800,
                    letterSpacing: .1,
                    color: accent,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 5),
          Text(
            prompt,
            maxLines: promptMaxLines,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: compact ? 13.5 : 16,
              fontWeight: FontWeight.w700,
              height: 1.3,
              color: colors.onSurface,
            ),
          ),
          if (headline.isNotEmpty) ...[
            SizedBox(height: compact ? 3 : 6),
            Text(
              headline,
              maxLines: headlineMaxLines,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: compact ? 13 : 14.5,
                fontWeight: FontWeight.w600,
                height: 1.35,
                color: colors.onSurface,
              ),
            ),
          ],
          if (brief.isNotEmpty) ...[
            SizedBox(height: compact ? 3 : 6),
            Text(
              brief,
              maxLines: briefMaxLines,
              overflow: briefMaxLines == null
                  ? TextOverflow.visible
                  : TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: compact ? 12.5 : 13,
                height: 1.4,
                color: colors.onSurfaceVariant,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 任务板中 needs_user 卡片与详情页保持同一套决策动作:拒绝 / 同意。
class _ApprovalActions extends StatelessWidget {
  const _ApprovalActions({
    required this.task,
    required this.busy,
    required this.onReject,
    required this.onApprove,
  });
  final BotTask task;
  final bool busy;
  final VoidCallback onReject;
  final VoidCallback onApprove;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final reject = OutlinedButton(
      key: ValueKey('bot-task-reject-${task.id}'),
      style: _dangerButtonStyle(context),
      onPressed: busy ? null : onReject,
      child: Text(s.reject),
    );
    if (!task.canApproveOnMobile) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            s.outboundDesktopOnlyHint,
            style: TextStyle(
              fontSize: 12,
              height: 1.35,
              color: colors.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 8),
          reject,
        ],
      );
    }
    return Row(
      children: [
        Expanded(child: reject),
        const SizedBox(width: 8),
        Expanded(
          child: FilledButton.icon(
            key: ValueKey('bot-task-approve-${task.id}'),
            style: _compactButtonStyle,
            onPressed: busy ? null : onApprove,
            icon: busy
                ? const SizedBox(
                    width: 15,
                    height: 15,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.check_rounded, size: 17),
            label: Text(s.approve),
          ),
        ),
      ],
    );
  }
}

class _TaskActionBar extends StatelessWidget {
  const _TaskActionBar({
    required this.task,
    required this.busy,
    required this.primary,
    required this.onPrimary,
  });
  final BotTask task;
  final bool busy;
  final _PrimaryAction primary;
  final void Function(String status, String? reason) onPrimary;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    return Row(
      children: [
        Expanded(
          child: OutlinedButton(
            key: ValueKey('bot-task-reject-${task.id}'),
            style: _dangerButtonStyle(context),
            onPressed: busy
                ? null
                : () => onPrimary(BotTaskStatus.cancelled, s.rejectedReason),
            child: Text(s.reject),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: FilledButton.icon(
            key: ValueKey('bot-task-primary-${task.id}'),
            style: _compactButtonStyle,
            onPressed: busy
                ? null
                : () => onPrimary(primary.status, primary.reason),
            icon: busy
                ? const SizedBox(
                    width: 15,
                    height: 15,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Icon(primary.icon, size: 17),
            label: Text(primary.label),
          ),
        ),
      ],
    );
  }
}

class _TaskSheetAction {
  final String? status;
  final String? reason;
  final bool delete;

  const _TaskSheetAction.status(this.status, {this.reason}) : delete = false;

  const _TaskSheetAction.delete() : status = null, reason = null, delete = true;
}

class _TaskActionSheet extends StatefulWidget {
  const _TaskActionSheet({required this.task, this.initialReason = ''});

  final BotTask task;
  final String initialReason;

  @override
  State<_TaskActionSheet> createState() => _TaskActionSheetState();
}

class _TaskActionSheetState extends State<_TaskActionSheet> {
  late final _reason = TextEditingController(text: widget.initialReason);

  @override
  void dispose() {
    _reason.dispose();
    super.dispose();
  }

  String? _reasonFor(AppStrings s, String status) {
    final entered = _reason.text.trim();
    if (entered.isNotEmpty) return entered;
    return switch (status) {
      BotTaskStatus.waiting => s.waitingReason,
      BotTaskStatus.needsUser => s.needsUserInputReason,
      BotTaskStatus.inProgress => '',
      BotTaskStatus.cancelled => s.cancelledReason,
      _ => null,
    };
  }

  @override
  Widget build(BuildContext context) {
    final task = widget.task;
    final colors = Theme.of(context).colorScheme;
    final s = AppStrings.of(context);
    final statuses = BotTaskStatus.values
        .where((status) => status != task.status)
        .toList(growable: false);
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          16,
          0,
          16,
          16 + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                s.updateTask,
                style: Theme.of(
                  context,
                ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 10),
              TextField(
                key: ValueKey('bot-task-reason-${task.id}'),
                controller: _reason,
                maxLength: 500,
                maxLines: 2,
                decoration: InputDecoration(
                  labelText: s.reasonOptional,
                  counterText: '',
                ),
              ),
              const SizedBox(height: 6),
              for (final status in statuses)
                ListTile(
                  key: ValueKey('bot-task-status-$status-${task.id}'),
                  leading: Icon(_statusStyle(status, colors).$2),
                  title: Text(s.statusLabel(status)),
                  onTap: () => Navigator.pop(
                    context,
                    _TaskSheetAction.status(
                      status,
                      reason: _reasonFor(s, status),
                    ),
                  ),
                ),
              const Divider(height: 20),
              ListTile(
                key: ValueKey('bot-task-delete-${task.id}'),
                leading: Icon(
                  Icons.delete_outline_rounded,
                  color: colors.error,
                ),
                title: Text(
                  s.deleteTask,
                  style: TextStyle(color: colors.error),
                ),
                onTap: () =>
                    Navigator.pop(context, const _TaskSheetAction.delete()),
              ),
            ],
          ),
        ),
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
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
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
            AppStrings.of(context).statusLabel(status),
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

/// 移动端任务详情:完整标题、步骤、待放行操作、原因与建议输入。
/// 列表卡只做摘要,点击卡片或「建议」进入这里。
class BotTaskDetailScreen extends ConsumerStatefulWidget {
  const BotTaskDetailScreen({super.key, required this.taskId});

  final String taskId;

  @override
  ConsumerState<BotTaskDetailScreen> createState() =>
      _BotTaskDetailScreenState();
}

class _BotTaskDetailScreenState extends ConsumerState<BotTaskDetailScreen> {
  final _note = TextEditingController();
  bool _busy = false;

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  String? get _noteText {
    final text = _note.text.trim();
    return text.isEmpty ? null : text;
  }

  Future<void> _submit(Future<void> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
      if (!mounted) return;
      Navigator.of(context).maybePop();
    } catch (error) {
      if (!mounted) return;
      setState(() => _busy = false);
      final s = AppStrings.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException
                ? error.detail.isNotEmpty
                      ? error.detail
                      : error.error
                : s.updateFailed,
          ),
        ),
      );
    }
  }

  Future<void> _review(BotTask task, bool approve) => _submit(
    () => ref
        .read(botTasksProvider.notifier)
        .review(task.id, approve: approve, note: _noteText),
  );

  void _setStatus(BotTask task, String status, {String? defaultReason}) {
    final reason = _noteText ?? defaultReason ?? '';
    unawaited(
      _submit(
        () => ref
            .read(botTasksProvider.notifier)
            .updateStatus(task.id, status, reason: reason),
      ),
    );
  }

  Future<void> _delete(BotTask task) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        final s = AppStrings.of(context);
        return AlertDialog(
          title: Text(s.deleteTaskQuestion),
          content: Text(
            task.title.trim().isEmpty
                ? s.deleteTaskBody
                : s.removeTaskQuestion(task.title.trim()),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(s.cancel),
            ),
            FilledButton(
              key: ValueKey('bot-task-confirm-delete-${task.id}'),
              onPressed: () => Navigator.pop(context, true),
              child: Text(s.delete),
            ),
          ],
        );
      },
    );
    if (confirmed != true) return;
    await _submit(
      () => ref.read(botTasksProvider.notifier).deleteTask(task.id),
    );
  }

  Future<void> _openStatusSheet(BotTask task) async {
    final action = await showModalBottomSheet<_TaskSheetAction>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (context) =>
          _TaskActionSheet(task: task, initialReason: _note.text.trim()),
    );
    if (!mounted || action == null) return;
    if (action.delete) {
      await _delete(task);
    } else if (action.status != null) {
      _setStatus(task, action.status!, defaultReason: action.reason);
    }
  }

  @override
  Widget build(BuildContext context) {
    final tasks = ref.watch(botTasksProvider);
    final rows = tasks.valueOrNull ?? const <BotTask>[];
    final task = rows.where((item) => item.id == widget.taskId).firstOrNull;
    final s = AppStrings.of(context);
    if (task == null) {
      final loading = tasks.isLoading;
      return GlassScaffold(
        appBar: GlassAppBar(title: Text(s.taskDetails)),
        body: _BoardPlaceholder(
          icon: loading ? Icons.hourglass_top_rounded : Icons.inbox_outlined,
          title: loading ? s.loadingTask : s.taskUnavailable,
          message: loading ? s.fetchingLatestBoard : s.taskNotOnBoard,
        ),
      );
    }
    final colors = Theme.of(context).colorScheme;
    final title = _taskTitle(task, s);
    final quiet = _isQuietStatus(task.status);
    return GlassScaffold(
      appBar: GlassAppBar(
        title: Text(s.taskDetails),
        actions: [
          if (task.kind == BotTaskKind.task)
            IconButton(
              key: ValueKey('bot-task-more-actions-${task.id}'),
              tooltip: s.moreActions,
              onPressed: _busy ? null : () => _openStatusSheet(task),
              icon: const Icon(Icons.more_horiz_rounded),
            ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 24),
              children: [
                GlassSurface(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          BotAvatar(botId: task.bot, size: 32),
                          const SizedBox(width: 10),
                          Expanded(child: BotIdentityLabel(botId: task.bot)),
                          const SizedBox(width: 8),
                          _StatusBadge(status: task.status),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Text(
                        title,
                        style: TextStyle(
                          fontSize: 19,
                          fontWeight: FontWeight.w800,
                          letterSpacing: -.2,
                          height: 1.25,
                          color: colors.onSurface,
                        ),
                      ),
                      if (task.status == BotTaskStatus.needsUser) ...[
                        const SizedBox(height: 12),
                        _DecisionPanel(
                          task: task,
                          label: task.kind == BotTaskKind.plan
                              ? s.planAwaitingApproval
                              : s.decisionNeeded,
                          prompt: _decisionPrompt(task, s),
                          brief: task.reason.trim().isNotEmpty
                              ? s.reasonPrefix(task.reason.trim())
                              : '',
                        ),
                      ] else if (task.reason.isNotEmpty) ...[
                        const SizedBox(height: 12),
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: Icon(
                                Icons.info_outline_rounded,
                                size: 14,
                                color: colors.onSurfaceVariant,
                              ),
                            ),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Text(
                                s.reasonPrefix(task.reason),
                                style: TextStyle(
                                  fontSize: 12.5,
                                  height: 1.4,
                                  color: colors.onSurfaceVariant,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                      if (task.needsApproval && !task.canApproveOnMobile) ...[
                        const SizedBox(height: 10),
                        Text(
                          s.outboundDesktopOnlyHint,
                          style: TextStyle(
                            fontSize: 12.5,
                            height: 1.4,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (task.kind == BotTaskKind.outbound &&
                    task.detail.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  _DetailSection(
                    title: s.outboundMessageSection,
                    icon: Icons.send_rounded,
                    accent: colors.primary,
                    child: Text(
                      task.detail,
                      style: TextStyle(
                        fontSize: 13.5,
                        height: 1.5,
                        color: colors.onSurface,
                      ),
                    ),
                  ),
                ],
                if (task.steps.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  _DetailSection(
                    title: s.suggestedSteps,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        for (final (index, step) in task.steps.indexed) ...[
                          if (index > 0) const SizedBox(height: 12),
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Container(
                                width: 20,
                                height: 20,
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: colors.primary.withValues(alpha: .14),
                                  shape: BoxShape.circle,
                                ),
                                child: Text(
                                  '${index + 1}',
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w800,
                                    color: colors.primary,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      step.title,
                                      style: TextStyle(
                                        fontSize: 13.5,
                                        fontWeight: FontWeight.w600,
                                        color: colors.onSurface,
                                      ),
                                    ),
                                    if (step.detail.isNotEmpty) ...[
                                      const SizedBox(height: 3),
                                      Text(
                                        step.detail,
                                        style: TextStyle(
                                          fontSize: 12.5,
                                          height: 1.45,
                                          color: colors.onSurfaceVariant,
                                        ),
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            ],
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
                if (task.pendingAction.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  _DetailSection(
                    title: s.pendingActionSection,
                    icon: Icons.warning_amber_rounded,
                    accent: colors.secondary,
                    child: Text(
                      _describePendingAction(task.pendingAction),
                      style: TextStyle(
                        fontSize: 13,
                        height: 1.45,
                        color: colors.onSurface,
                      ),
                    ),
                  ),
                ],
                if (task.detail.isNotEmpty &&
                    task.kind != BotTaskKind.outbound) ...[
                  const SizedBox(height: 10),
                  _BackgroundSection(detail: task.detail),
                ],
                if (!quiet) ...[
                  const SizedBox(height: 10),
                  _DetailSection(
                    title: s.suggestion,
                    child: TextField(
                      key: ValueKey('bot-task-note-${task.id}'),
                      controller: _note,
                      maxLines: 3,
                      maxLength: 2000,
                      decoration: InputDecoration(
                        labelText: s.suggestionHint,
                        alignLabelWithHint: true,
                        counterText: '',
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          _DetailActionBar(
            task: task,
            busy: _busy,
            onReview: (approve) => _review(task, approve),
            onStatus: (status, {defaultReason}) =>
                _setStatus(task, status, defaultReason: defaultReason),
          ),
        ],
      ),
    );
  }
}

class _DetailSection extends StatelessWidget {
  const _DetailSection({
    required this.title,
    required this.child,
    this.icon,
    this.accent,
  });

  final String title;
  final Widget child;
  final IconData? icon;
  final Color? accent;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final headingColor = accent ?? colors.onSurface;
    return GlassSurface(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (icon != null) ...[
                Icon(icon, size: 15, color: headingColor),
                const SizedBox(width: 6),
              ],
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                    color: headingColor,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          child,
        ],
      ),
    );
  }
}

class _BackgroundSection extends StatefulWidget {
  const _BackgroundSection({required this.detail});

  final String detail;

  @override
  State<_BackgroundSection> createState() => _BackgroundSectionState();
}

class _BackgroundSectionState extends State<_BackgroundSection> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final s = AppStrings.of(context);
    return GlassSurface(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                Icons.article_outlined,
                size: 15,
                color: colors.onSurfaceVariant,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  s.backgroundInfo,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                    color: colors.onSurface,
                  ),
                ),
              ),
              TextButton(
                key: const ValueKey('bot-task-background-toggle'),
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  minimumSize: const Size(0, 30),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                ),
                onPressed: () => setState(() => _expanded = !_expanded),
                child: Text(_expanded ? s.showLess : s.showMore),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            widget.detail,
            maxLines: _expanded ? null : 4,
            overflow: _expanded ? TextOverflow.visible : TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 12.5,
              height: 1.45,
              color: colors.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}

class _DetailActionBar extends StatelessWidget {
  const _DetailActionBar({
    required this.task,
    required this.busy,
    required this.onReview,
    required this.onStatus,
  });

  final BotTask task;
  final bool busy;
  final ValueChanged<bool> onReview;
  final void Function(String status, {String? defaultReason}) onStatus;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final actionStyle = _compactButtonStyle.copyWith(
      minimumSize: const WidgetStatePropertyAll(Size(0, 44)),
    );
    final rejectStyle = _dangerButtonStyle(
      context,
    ).copyWith(minimumSize: const WidgetStatePropertyAll(Size(0, 44)));
    if (task.needsApproval) {
      final reject = OutlinedButton.icon(
        key: ValueKey('bot-task-detail-reject-${task.id}'),
        style: rejectStyle,
        onPressed: busy ? null : () => onReview(false),
        icon: const Icon(Icons.close_rounded, size: 16),
        label: Text(s.reject),
      );
      if (!task.canApproveOnMobile) {
        return _bar(children: [Expanded(child: reject)]);
      }
      return _bar(
        children: [
          Expanded(child: reject),
          const SizedBox(width: 10),
          Expanded(
            child: FilledButton.icon(
              key: ValueKey('bot-task-detail-approve-${task.id}'),
              style: actionStyle,
              onPressed: busy ? null : () => onReview(true),
              icon: const Icon(Icons.check_rounded, size: 18),
              label: Text(s.approve),
            ),
          ),
        ],
      );
    }
    if (task.kind != BotTaskKind.task || _isQuietStatus(task.status)) {
      return const SizedBox.shrink();
    }
    final primary = _primaryActionFor(task, s);
    if (primary == null) return const SizedBox.shrink();
    if (task.status == BotTaskStatus.needsUser) {
      return _bar(
        children: [
          Expanded(
            child: OutlinedButton.icon(
              key: ValueKey('bot-task-detail-reject-${task.id}'),
              style: rejectStyle,
              onPressed: busy
                  ? null
                  : () => onStatus(
                      BotTaskStatus.cancelled,
                      defaultReason: s.rejectedReason,
                    ),
              icon: const Icon(Icons.close_rounded, size: 16),
              label: Text(s.reject),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: FilledButton.icon(
              key: ValueKey('bot-task-detail-accept-${task.id}'),
              style: actionStyle,
              onPressed: busy
                  ? null
                  : () =>
                        onStatus(primary.status, defaultReason: primary.reason),
              icon: Icon(primary.icon, size: 18),
              label: Text(primary.label),
            ),
          ),
        ],
      );
    }
    return _bar(
      children: [
        Expanded(
          child: FilledButton.icon(
            key: ValueKey('bot-task-detail-primary-${task.id}'),
            style: actionStyle,
            onPressed: busy
                ? null
                : () => onStatus(primary.status, defaultReason: primary.reason),
            icon: Icon(primary.icon, size: 18),
            label: Text(primary.label),
          ),
        ),
      ],
    );
  }

  Widget _bar({required List<Widget> children}) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (busy) const LinearProgressIndicator(minHeight: 2),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
            child: Row(children: children),
          ),
        ),
      ],
    );
  }
}

/// `payload["pending_action"]` 是只增不破的可选对象,只做扁平摘要展示。
String _describePendingAction(Map<String, dynamic> action) =>
    action.entries.map((entry) => '${entry.key}: ${entry.value}').join(' · ');
