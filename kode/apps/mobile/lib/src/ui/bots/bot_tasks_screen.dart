/// 伙伴任务板 —— 状态、待审批计划 / 起草消息、一键批准 / 拒绝。
///
/// 数据来自 `botTasksProvider`(GET /api/v1/messaging/workbench/watches),
/// `bot.board.updated` 事件由 provider 去抖增量刷新;这里不做轮询。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../protocol/bot_tasks.dart';
import '../../state/providers.dart';
import '../glass.dart';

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
        title: Text(awaiting > 0 ? 'Bot Tasks ($awaiting)' : 'Bot Tasks'),
      ),
      body: Column(
        children: [
          _StatusFilters(
            selected: _statusFilter,
            onChanged: (status) => setState(() => _statusFilter = status),
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () => ref.read(botTasksProvider.notifier).refresh(),
              child: tasks.isLoading && rows.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : tasks.hasError && rows.isEmpty
                  ? _ErrorView(
                      message: tasks.error.toString(),
                      onRetry: () =>
                          ref.read(botTasksProvider.notifier).refresh(),
                    )
                  : filtered.isEmpty
                  ? ListView(
                      physics: const AlwaysScrollableScrollPhysics(),
                      children: const [
                        SizedBox(height: 120),
                        Center(child: Text('No bot tasks yet')),
                      ],
                    )
                  : ListView.separated(
                      key: const ValueKey('bot-tasks-list'),
                      padding: const EdgeInsets.fromLTRB(12, 4, 12, 24),
                      itemCount: filtered.length,
                      separatorBuilder: (_, _) => const SizedBox(height: 10),
                      itemBuilder: (context, index) => _TaskCard(
                        task: filtered[index],
                        busy: _reviewing,
                        onReview: (approve) =>
                            _review(filtered[index], approve),
                      ),
                    ),
            ),
          ),
        ],
      ),
    );
  }
}

class _StatusFilters extends StatelessWidget {
  const _StatusFilters({required this.selected, required this.onChanged});
  final String? selected;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    scrollDirection: Axis.horizontal,
    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
    child: Row(
      children: [
        ChoiceChip(
          label: const Text('All'),
          selected: selected == null,
          onSelected: (_) => onChanged(null),
        ),
        for (final status in BotTaskStatus.values)
          Padding(
            padding: const EdgeInsets.only(left: 8),
            child: ChoiceChip(
              label: Text(BotTaskStatus.label(status)),
              selected: selected == status,
              onSelected: (_) => onChanged(status),
            ),
          ),
      ],
    ),
  );
}

class _ErrorView extends StatelessWidget {
  const _ErrorView({required this.message, required this.onRetry});
  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) => ListView(
    physics: const AlwaysScrollableScrollPhysics(),
    children: [
      const SizedBox(height: 100),
      Center(child: Text(message)),
      const SizedBox(height: 12),
      Center(
        child: FilledButton(onPressed: onRetry, child: const Text('Retry')),
      ),
    ],
  );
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
    return GlassSurface(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  task.title.isEmpty ? task.id : task.title,
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                    fontSize: 15,
                  ),
                ),
              ),
              Chip(
                label: Text(task.statusLabel),
                visualDensity: VisualDensity.compact,
              ),
            ],
          ),
          if (task.bot.isNotEmpty)
            Text(
              task.bot,
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          if (task.detail.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(task.detail),
          ],
          if (task.reason.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(
              'Reason: ${task.reason}',
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          ],
          if (task.needsApproval) ...[
            const SizedBox(height: 10),
            Text(
              task.kind == BotTaskKind.plan
                  ? 'Plan awaiting approval'
                  : 'Outbound message awaiting approval',
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: colors.primary,
              ),
            ),
            for (final step in task.steps) ...[
              const SizedBox(height: 4),
              Text('• ${step.title}', style: const TextStyle(fontSize: 13)),
              if (step.detail.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(left: 12),
                  child: Text(
                    step.detail,
                    style: TextStyle(
                      fontSize: 12,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
            ],
            if (task.pendingAction.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                'Pending action: ${_describePendingAction(task.pendingAction)}',
                style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
              ),
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                FilledButton.icon(
                  key: ValueKey('bot-task-approve-${task.id}'),
                  onPressed: busy ? null : () => onReview(true),
                  icon: const Icon(Icons.check_rounded, size: 18),
                  label: const Text('Approve'),
                ),
                const SizedBox(width: 8),
                OutlinedButton.icon(
                  key: ValueKey('bot-task-reject-${task.id}'),
                  onPressed: busy ? null : () => onReview(false),
                  icon: const Icon(Icons.close_rounded, size: 18),
                  label: const Text('Reject'),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

/// `payload["pending_action"]` 是只增不破的可选对象,只做扁平摘要展示。
String _describePendingAction(Map<String, dynamic> action) =>
    action.entries.map((entry) => '${entry.key}: ${entry.value}').join(' · ');
