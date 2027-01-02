import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import 'pa_evolution_card.dart';
import 'pa_quote.dart';
import 'pa_session_link.dart';
import 'pa_system_input.dart';

class UnifiedActivityFeed extends ConsumerStatefulWidget {
  const UnifiedActivityFeed({
    super.key,
    required this.discuss,
    required this.openSession,
  });
  final ValueChanged<PaQuote> discuss;
  final ValueChanged<int> openSession;
  @override
  ConsumerState<UnifiedActivityFeed> createState() => _FeedState();
}

class _FeedState extends ConsumerState<UnifiedActivityFeed> {
  Map? conflict;
  bool done = false, paOnly = false, collabOnly = false, busy = false;
  Future<void> act(Map r, String action, [String? choice]) async {
    if (busy) return;
    setState(() => busy = true);
    final s = AppStrings.of(context);
    try {
      final api = ref.read(apiClientProvider);
      if (api == null) return;
      await api.actActivity(r, action, choice: choice);
      if (!mounted) return;
      conflict = null;
      if (action == 'approve' && r['kind'] == 'proposal') {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(s.paApproved)));
      }
      ref.invalidate(activityPageProvider);
      ref.invalidate(botTasksProvider);
      ref.invalidate(paProposalsProvider);
      if (action == 'complete' &&
          r['kind'] != 'receipt' &&
          r['legacy'] != true) {
        ScaffoldMessenger.of(context)
          ..clearSnackBars()
          ..showSnackBar(
            SnackBar(
              content: Text(s.activityDone),
              duration: const Duration(seconds: 4),
              action: SnackBarAction(
                label: s.activityUndo,
                onPressed: () => act(r, 'reopen'),
              ),
            ),
          );
      }
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.status == 409) {
        ref.invalidate(activityPageProvider);
        conflict = {'key': r['entity_key'], 'action': action, 'choice': choice};
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(s.paConflictRefreshed)));
      } else {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final page = ref.watch(activityPageProvider(done));
    final count =
        ref.watch(activityProvider).valueOrNull?['summary']?['action_count'] ??
        0;
    return Column(
      children: [
        Wrap(
          spacing: 6,
          children: [
            ChoiceChip(
              label: Text('${s.paFilterPending} $count'),
              selected: !done,
              onSelected: (_) => setState(() => done = false),
            ),
            ChoiceChip(
              label: Text(s.activityDone),
              selected: done,
              onSelected: (_) => setState(() => done = true),
            ),
            if (done)
              for (final only in [false, true])
                ChoiceChip(
                  label: Text(only ? s.activityPaCollab : s.paFilterAll),
                  selected: collabOnly == only,
                  onSelected: (_) => setState(() => collabOnly = only),
                )
            else
              FilterChip(
                label: Text(paOnly ? s.activityPa : s.paFilterAll),
                selected: paOnly,
                onSelected: (v) => setState(() => paOnly = v),
              ),
          ],
        ),
        Expanded(
          child: page.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: TextButton(
                onPressed: () => ref.invalidate(activityPageProvider),
                child: Text('$e · ${s.retry}'),
              ),
            ),
            data: (data) {
              final items = ((data['items'] as List?) ?? const [])
                  .whereType<Map>()
                  .where(
                    (r) =>
                        !(done ? collabOnly : paOnly) ||
                        (done
                                ? const {'collab', 'receipt'}
                                : const {
                                    'proposal',
                                    'receipt',
                                    'request',
                                    'policy',
                                    'promotion',
                                    'collab',
                                  })
                            .contains(r['kind']),
                  )
                  .toList();
              items.sort(
                (a, b) => ((b['updated_at'] as num?) ?? 0).compareTo(
                  (a['updated_at'] as num?) ?? 0,
                ),
              );
              final seen = <String>{};
              items.removeWhere((r) {
                if (r['kind'] != 'collab') return false;
                final data = r['data'] as Map;
                final id = data['task_id'] ?? data['dispatch_id'];
                return id is String && id.isNotEmpty && !seen.add(id);
              });
              return RefreshIndicator(
                onRefresh: () => ref.refresh(activityPageProvider(done).future),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(12),
                  physics: const AlwaysScrollableScrollPhysics(),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (items.isEmpty)
                        Center(child: Text(s.paTasksEmptyFiltered)),
                      for (final item in items) card(item, s),
                    ],
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  ({String partnerName, String path, String reason})? _extractWorkspaceAccess(
    Map r,
    Map data,
  ) {
    final kind = r['kind']?.toString().toLowerCase() ?? '';
    final payload = data['payload'] is Map ? data['payload'] as Map : const {};
    final access =
        payload['workspace_access'] is Map
            ? payload['workspace_access'] as Map
            : (data['workspace_access'] is Map
                ? data['workspace_access'] as Map
                : null);
    String? path;
    final req = access?['requested'];
    if (req is List && req.isNotEmpty && req.first is String) {
      path = (req.first as String).trim();
    } else if (req is String && req.trim().isNotEmpty) {
      path = req.trim();
    }
    path ??= (access?['requested_cwd'] ??
            access?['cwd'] ??
            access?['path'] ??
            payload['requested_cwd'] ??
            data['requested_cwd'] ??
            r['requested_cwd'])
        ?.toString()
        .trim();
    final isWsKind =
        kind == 'workspace' ||
        kind == 'workspace_access' ||
        data['kind'] == 'workspace_access' ||
        data['category'] == 'workspace_access';
    if (!isWsKind && access == null && (path == null || path.isEmpty)) {
      return null;
    }
    final botId = (data['bot'] ?? data['bot_id'] ?? '').toString().trim();
    final botNameFromRoster = botId.isEmpty
        ? null
        : ref.watch(
            botRosterProvider.select(
              (v) => v.valueOrNull?.bots
                  .where((b) => b.id == botId)
                  .map((b) => b.name)
                  .firstOrNull,
            ),
          );
    final partnerName = (botNameFromRoster ??
            data['bot_name'] ??
            data['partner_name'] ??
            access?['bot_name'] ??
            (botId.isNotEmpty ? botId : null) ??
            '伙伴')
        .toString()
        .trim();
    final reason = (access?['reason'] ??
            data['reason'] ??
            payload['reason'] ??
            r['excerpt'] ??
            '')
        .toString()
        .trim();
    return (
      partnerName: partnerName,
      path: path ?? '',
      reason: reason,
    );
  }

  Widget card(Map r, AppStrings s) {
    final data = r['data'] as Map;
    final kind = r['kind'];
    final title = r['title'] as String;
    final preview = r['excerpt'] as String;
    final workspace = _extractWorkspaceAccess(r, data);
    if (workspace != null) {
      final zh = Localizations.localeOf(context).languageCode == 'zh';
      final colors = Theme.of(context).colorScheme;
      final heading = workspace.path.isNotEmpty
          ? (zh
              ? '授权伙伴「${workspace.partnerName}」访问目录 ${workspace.path}'
              : 'Authorize partner "${workspace.partnerName}" to access ${workspace.path}')
          : (zh
              ? '授权伙伴「${workspace.partnerName}」访问工作区'
              : 'Authorize partner "${workspace.partnerName}" workspace access');
      final stamp = r['updated_at'] as int? ?? 0;
      return Card(
        key: ValueKey(r['entity_key']),
        margin: const EdgeInsets.only(bottom: 12),
        clipBehavior: Clip.antiAlias,
        child: Container(
          decoration: BoxDecoration(
            border: Border(left: BorderSide(color: colors.primary, width: 3)),
          ),
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    Icons.folder_open_rounded,
                    size: 15,
                    color: colors.primary,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      zh ? '工作区目录授权' : 'Workspace access',
                      style: Theme.of(context).textTheme.labelSmall?.copyWith(
                        color: colors.primary,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  if (stamp > 0)
                    Text(
                      TimeOfDay.fromDateTime(
                        DateTime.fromMillisecondsSinceEpoch(stamp),
                      ).format(context),
                      style: Theme.of(context).textTheme.labelSmall,
                    ),
                ],
              ),
              const SizedBox(height: 6),
              Text(
                heading,
                style: Theme.of(context).textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                  height: 1.35,
                ),
              ),
              if (workspace.path.isNotEmpty) ...[
                const SizedBox(height: 6),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: colors.primary.withValues(alpha: 0.1),
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: colors.primary.withValues(alpha: 0.22),
                    ),
                  ),
                  child: Text(
                    workspace.path,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      fontFamily: 'monospace',
                      color: colors.primary,
                    ),
                  ),
                ),
              ],
              if (workspace.reason.isNotEmpty &&
                  workspace.reason != heading) ...[
                const SizedBox(height: 6),
                Text(
                  workspace.reason,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
              if (r['completed'] != true) ...[
                const SizedBox(height: 10),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    OutlinedButton(
                      key: ValueKey('workspace-reject-${r['id']}'),
                      onPressed: busy ? null : () => act(r, 'reject'),
                      child: Text(zh ? '拒绝' : s.memoryReject),
                    ),
                    const SizedBox(width: 8),
                    FilledButton(
                      key: ValueKey('workspace-approve-${r['id']}'),
                      onPressed: busy ? null : () => act(r, 'approve'),
                      child: Text(zh ? '批准' : s.memoryApprove),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      );
    }
    if (kind == 'promotion') {
      return PaHabitPromotionCard(
        policy: data,
        busy: busy,
        promoted: r['completed'] == true,
        onPromote: () => act(r, 'promote'),
        onKeepReview: () => act(r, 'keep_review'),
      );
    }
    if (kind == 'proposal') {
      final evo = parsePaEvolutionCard(
        data,
        fallbackId: r['id']?.toString(),
        fallbackTitle: title,
        fallbackEvidence: preview,
        completed: r['completed'] == true,
      );
      if (evo != null) {
        final revisions =
            ref.watch(paRevisionsProvider).valueOrNull?.data ??
            const <PaRevisionRecord>[];
        final rev = revisions.cast<PaRevisionRecord?>().firstWhere(
          (row) => row?.proposalId == evo.id || row?.revisionId == evo.id,
          orElse: () => null,
        );
        return PaEvolutionApprovalCard(
          card: evo,
          revision: rev,
          busy: busy,
          onApprove: () => act(r, 'approve'),
          onReject: () => act(r, 'reject'),
          onRevert: rev == null
              ? null
              : (revId) async {
                  await ref.read(paRevisionsProvider.notifier).revert(revId);
                  ref.invalidate(activityPageProvider);
                },
          onDiscuss: () => widget.discuss(
            PaQuote(
              s.paEvoKindLabel(evo.kind),
              [evo.title, evo.evidence].where((v) => v.isNotEmpty).join('\n'),
              itemRef: {
                'entityKey': r['entity_key'],
                'title': evo.title,
                'categoryLabel': s.paEvoKindLabel(evo.kind),
                'excerpt': evo.evidence,
              },
            ),
          ),
        );
      }
    }
    final reason = data['reason'];
    final excerpt = kind == 'collab'
        ? cleanPaSummary(
            reason is String && reason.startsWith(preview) ? reason : preview,
          )
        : preview;
    final label = kind == 'collab'
        ? (data['bot_name'] ?? data['bot_id'] ?? s.paTabInbox).toString()
        : data['basis'] == 'alter_ego'
        ? s.proactiveTitle
        : data['category'] is String
        ? s.paProposalCategoryLabel(data['category'])
        : (data['category'] ??
                  data['bot'] ??
                  data['partner_id'] ??
                  data['policy_id'] ??
                  s.paTabInbox)
              .toString();
    final collabKind = data['collab_kind']?.toString() ?? '';
    final badge = s.paCollabKindLabel(
      collabKind,
      state: data['state']?.toString() ?? '',
      mode: data['mode']?.toString() ?? '',
    );
    final color = switch (kind) {
      'collab'
          when collabKind == 'return_to_partner' ||
              data['state'] == 'returned' =>
        const Color(0xffe8a52c),
      'collab' when collabKind == 'delivery_review' => const Color(0xff4ed17e),
      'collab' when collabKind == 'orchestration_nudge' => const Color(
        0xffa88bf5,
      ),
      'collab' => const Color(0xff558afa),
      'receipt' => const Color(0xffa88bf5),
      'task' || 'notice' || 'watch' => const Color(0xff20b9a6),
      'blocking' || 'request' => const Color(0xffe8a52c),
      _ => const Color(0xff558afa),
    };
    final rawSid = kind == 'blocking'
        ? r['id']
        : (data['target_session_id'] ?? data['session_id']);
    final uuid = data['target_session_uuid'] ?? data['session_uuid'] ?? r['session_uuid'];
    final sid = resolvePaSession(
      uuid == null ? const [] : ref.watch(sessionsProvider).valueOrNull ?? const [],
      uuid,
      rawSid,
    );
    final stamp = r['updated_at'] as int? ?? 0;
    final labels = {
      'send_outbound': s.sendMessage,
      'complete': kind == 'receipt' ? s.decisionEndorse : s.activityComplete,
      'approve': s.memoryApprove,
      'approve_once': s.paActionApproveOnce,
      'reject': s.memoryReject,
      'override': s.decisionOverride,
      'promote': s.decisionPromote,
      'confirm': s.decisionConfirm,
      'dismiss': s.decisionDismiss,
      'draft_worktree': s.paActionDraftWorktree,
      'trust_category_l3': s.paActionTrustCategory,
      'ignore_demote': s.paActionIgnoreDemote,
    };
    final buttons = <Widget>[
      for (final a in r['actions'] as List)
        if (a == 'choose')
          for (final choice in data['review']['options'])
            TextButton(
              onPressed: busy ? null : () => act(r, a, choice),
              child: Text(
                (choice == data['review']['recommended_option'] ? '★ ' : '') +
                    choice,
              ),
            )
        else if (labels[a] != null)
          TextButton(
            key: ValueKey(
              "${data['local'] == true ? 'bot-task' : 'pa-act'}-$a-${r['id']}",
            ),
            onPressed: busy ? null : () => act(r, a),
            child: Text(labels[a]!),
          ),
    ];
    return Card(
      key: ValueKey(r['entity_key']),
      margin: const EdgeInsets.only(bottom: 12),
      clipBehavior: Clip.antiAlias,
      child: Container(
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: color, width: 3)),
        ),
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                if (kind == 'collab')
                  Flexible(
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: color.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        badge,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: color, fontSize: 11),
                      ),
                    ),
                  )
                else
                  Icon(
                    done ? Icons.check_circle_outline : Icons.circle,
                    size: 11,
                    color: color,
                  ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    label,
                    style: Theme.of(context).textTheme.labelSmall,
                  ),
                ),
                if (stamp > 0)
                  Text(
                    TimeOfDay.fromDateTime(
                      DateTime.fromMillisecondsSinceEpoch(stamp),
                    ).format(context),
                  ),
                IconButton(
                  icon: const Icon(Icons.more_horiz),
                  onPressed: () => showModalBottomSheet<void>(
                    context: context,
                    useSafeArea: true,
                    builder: (ctx) => SingleChildScrollView(
                      padding: const EdgeInsets.all(18),
                      child: Column(
                        children: [
                          if (kind == 'collab') ...[
                            ListTile(
                              title: Text(badge),
                              subtitle: SelectableText(excerpt),
                            ),
                            ListTile(
                              title: Text(s.paCollabEvidence),
                              subtitle: SelectableText(
                                [data['reason'], data['evidence']]
                                    .whereType<String>()
                                    .map(cleanPaSummary)
                                    .where((v) => v.isNotEmpty)
                                    .toSet()
                                    .join('\n'),
                              ),
                            ),
                            ListTile(
                              title: Text(label),
                              subtitle: SelectableText(
                                [
                                  if (stamp > 0)
                                    DateTime.fromMillisecondsSinceEpoch(
                                      stamp,
                                    ).toLocal().toString().split('.').first,
                                  data['device_id'],
                                  rawSid,
                                ].whereType<Object>().join(' · '),
                              ),
                            ),
                          ] else ...[
                            Text(title),
                            SelectableText(
                              const JsonEncoder.withIndent('  ').convert(data),
                            ),
                          ],
                          for (final a in (r['actions'] as List).skip(2))
                            if (labels[a] != null)
                              TextButton(
                                onPressed: () {
                                  Navigator.pop(ctx);
                                  act(r, a);
                                },
                                child: Text(labels[a]!),
                              ),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
            if (conflict?['key'] == r['entity_key'])
              Wrap(
                key: const ValueKey('pa-proposal-conflict-banner'),
                children: [
                  Text(s.paConflictTitle),
                  TextButton(
                    key: const ValueKey('pa-proposal-conflict-retry'),
                    onPressed: () {
                      ScaffoldMessenger.of(context).removeCurrentSnackBar();
                      act(r, conflict!['action'], conflict!['choice']);
                    },
                    child: Text(s.paConflictRefreshRetry),
                  ),
                ],
              ),
            if (data['payload'] is Map &&
                (data['payload']['config'] != null ||
                    data['payload']['patch_summary'] != null))
              Text(
                (data['payload']['patch_summary'] ??
                        jsonEncode(data['payload']['config']))
                    .toString(),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                key: ValueKey("pa-proposal-patch-${r['id']}"),
              ),
            if (kind != 'collab')
              Text(title, style: Theme.of(context).textTheme.titleSmall),
            if (excerpt.isNotEmpty)
              Text(excerpt, maxLines: 2, overflow: TextOverflow.ellipsis),
            Align(
              alignment: Alignment.centerRight,
              child: Wrap(
                alignment: WrapAlignment.end,
                children: [
                  if (sid is int)
                    TextButton(
                      onPressed: () => widget.openSession(sid),
                      child: Text(s.paOpenTargetSession),
                    ),
                  ...buttons.take(kind == 'request' ? buttons.length : 2),
                  TextButton(
                    key: ValueKey("pa-act-discuss-${r['id']}"),
                    onPressed: () => widget.discuss(
                      PaQuote(
                        label,
                        [title, excerpt].where((v) => v.isNotEmpty).join('\n'),
                        itemRef: {
                          'entityKey': r['entity_key'],
                          'title': title,
                          'categoryLabel': label,
                          'excerpt': excerpt,
                          'tone': color.toARGB32().toRadixString(16),
                        },
                      ),
                    ),
                    child: Text(s.paActionDiscuss),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
