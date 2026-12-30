import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/providers.dart';

final _queue = FutureProvider.autoDispose<PaDecisionQueue?>((ref) async {
  final api = ref.watch(apiClientProvider);
  if (api == null) return null;
  return api.getPaDecisions();
});

class PaDecisionBar extends ConsumerWidget {
  const PaDecisionBar({super.key});
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final count = ref.watch(_queue).valueOrNull?.count ?? 0;
    if (count == 0) return const SizedBox.shrink();
    return TextButton.icon(
      icon: const Icon(Icons.fact_check_outlined),
      label: Text('${AppStrings.of(context).decisionQueue} ($count)'),
      onPressed: () => showModalBottomSheet<void>(
        context: context,
        useSafeArea: true,
        isScrollControlled: true,
        builder: (_) =>
            const FractionallySizedBox(heightFactor: .88, child: _QueueSheet()),
      ),
    );
  }
}

class _QueueSheet extends ConsumerStatefulWidget {
  const _QueueSheet();
  @override
  ConsumerState<_QueueSheet> createState() => _QueueState();
}

class _QueueState extends ConsumerState<_QueueSheet> {
  final notes = <String, String>{};
  bool busy = false;
  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final state = ref.watch(_queue);
    final q = state.valueOrNull;
    if (state.hasError) {
      return Center(
        child: TextButton(
          onPressed: () => ref.invalidate(_queue),
          child: Text(s.decisionRetry),
        ),
      );
    }
    if (q == null) return const Center(child: CircularProgressIndicator());
    Widget note(String id) => TextField(
      key: ValueKey(id),
      decoration: InputDecoration(labelText: s.decisionNote),
      maxLength: 2000,
      buildCounter:
          (_, {required currentLength, required isFocused, maxLength}) =>
              isFocused ? Text('$currentLength/$maxLength') : null,
      onChanged: (v) => notes[id] = v,
    );
    Widget act(
      String label,
      String action,
      Map<String, dynamic> args, {
      bool primary = false,
    }) {
      final onPressed = busy
          ? null
          : () async {
              setState(() => busy = true);
              try {
                await ref.read(apiClientProvider)!.decidePa({
                  'action': action,
                  ...args,
                  'note': notes[args['receipt_id'] ?? args['request_id']] ?? '',
                });
                if (mounted) ref.invalidate(_queue);
              } catch (e) {
                if (context.mounted) {
                  ScaffoldMessenger.of(
                    context,
                  ).showSnackBar(SnackBar(content: Text(e.toString())));
                }
              } finally {
                if (mounted) setState(() => busy = false);
              }
            };
      final child = Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (action == 'endorse' || action == 'override') ...[
            Icon(action == 'endorse' ? Icons.check : Icons.undo, size: 18),
            const SizedBox(width: 5),
          ],
          Flexible(child: Text(label)),
        ],
      );
      return primary
          ? FilledButton(
              onPressed: onPressed,
              style: FilledButton.styleFrom(
                shape: const StadiumBorder(),
                minimumSize: const Size(84, 40),
              ),
              child: child,
            )
          : OutlinedButton(
              onPressed: onPressed,
              style: OutlinedButton.styleFrom(
                shape: const StadiumBorder(),
                minimumSize: const Size(84, 40),
              ),
              child: child,
            );
    }

    return ListView(
      padding: EdgeInsets.fromLTRB(
        16,
        16,
        16,
        MediaQuery.viewInsetsOf(context).bottom + 24,
      ),
      children: [
        Text(
          '${s.decisionQueue} (${q.count})',
          style: Theme.of(context).textTheme.titleLarge,
        ),
        const SizedBox(height: 10),
        for (final r in q.requests)
          Builder(
            builder: (_) {
              final c = r['review'], id = r['request_id'] as String;
              return Card(
                margin: const EdgeInsets.only(bottom: 10),
                key: ValueKey(id),
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '${s.decisionReview} · ${r["partner_id"]} · ${r["question"]}',
                        style: Theme.of(context).textTheme.labelMedium,
                      ),
                      const SizedBox(height: 6),
                      Text(
                        c['question'],
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      const SizedBox(height: 4),
                      Text(c['reason']),
                      Text(
                        c['evidence'],
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                      const SizedBox(height: 10),
                      note(id),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 8,
                        children: [
                          for (final o in c['options'])
                            act(
                              o == c['recommended_option'] ? '★ $o' : o,
                              'choose',
                              {'request_id': id, 'choice': o},
                              primary: o == c['recommended_option'],
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              );
            },
          ),
        for (final r in q.receipts)
          Card(
            margin: const EdgeInsets.only(bottom: 10),
            key: ValueKey(r.id),
            clipBehavior: Clip.antiAlias,
            child: ExpansionTile(
              shape: const Border(),
              collapsedShape: const Border(),
              tilePadding: const EdgeInsets.symmetric(horizontal: 12),
              title: Text(
                r.basis == 'alter_ego' ? s.proactiveTitle : 'L1 · ${s.decisionApproved}',
                style: Theme.of(context).textTheme.labelLarge,
              ),
              subtitle: Text(
                r.title,
                style: Theme.of(context).textTheme.titleMedium,
              ),
              childrenPadding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
              expandedCrossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SelectableText(
                  r.basis == 'alter_ego'
                      ? [r.partner, ...r.memoryIds].join(' · ')
                      : '${s.decisionPolicy} · ${r.policyId}',
                  style: Theme.of(context).textTheme.bodySmall,
                ),
                const SizedBox(height: 4),
                Text(
                  [r.answer, r.reason].where((v) => v.isNotEmpty).join(' · '),
                ),
                const SizedBox(height: 10),
                note(r.id),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 8,
                  children: [
                    act(s.decisionEndorse, 'endorse', {'receipt_id': r.id}),
                    act(s.decisionOverride, 'override', {'receipt_id': r.id}),
                  ],
                ),
              ],
            ),
          ),
        for (final row in q.policies)
          Builder(
            builder: (_) {
              final p = row['policy'], args = {'policy_id': p['policy_id']};
              return Card(
                margin: const EdgeInsets.only(bottom: 10),
                child: ListTile(
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 4,
                  ),
                  title: Text('${p["scope"]} · ${p["trigger_condition"]}'),
                  subtitle: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        (p['decision_rule'] as String).replaceFirst(
                          '\nWhy: ',
                          '\n${s.decisionWhy}',
                        ),
                      ),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 8,
                        children: [
                          if (row['promotable'] == true)
                            act(
                              s.decisionPromote,
                              'promote',
                              args,
                              primary: true,
                            )
                          else ...[
                            act(
                              s.decisionConfirm,
                              'confirm',
                              args,
                              primary: true,
                            ),
                            act(s.decisionDismiss, 'dismiss', args),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
              );
            },
          ),
      ],
    );
  }
}
