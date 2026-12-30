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
            const FractionallySizedBox(heightFactor: .8, child: _QueueSheet()),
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
      onChanged: (v) => notes[id] = v,
    );
    Widget act(String label, String action, Map<String, dynamic> args) =>
        TextButton(
          onPressed: busy
              ? null
              : () async {
                  setState(() => busy = true);
                  try {
                    await ref.read(apiClientProvider)!.decidePa({
                      'action': action,
                      ...args,
                      'note':
                          notes[args['receipt_id'] ?? args['request_id']] ?? '',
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
                },
          child: Text(label),
        );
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
        for (final r in q.requests)
          Builder(
            builder: (_) {
              final c = r['review'], id = r['request_id'] as String;
              return Card(
                key: ValueKey(id),
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('${r["partner_id"]} · ${r["question"]}'),
                      Text(c['question']),
                      Text(c['reason']),
                      Text(c['evidence']),
                      note(id),
                      Wrap(
                        children: [
                          for (final o in c['options'])
                            act(
                              o == c['recommended_option'] ? '★ $o' : o,
                              'choose',
                              {'request_id': id, 'choice': o},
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
          ExpansionTile(
            key: ValueKey(r.id),
            title: Text('${s.decisionApproved} ${r.policyId}'),
            subtitle: Text(r.title),
            children: [
              Text([r.answer, r.reason].where((v) => v.isNotEmpty).join(' · ')),
              note(r.id),
              Wrap(
                children: [
                  act(s.decisionEndorse, 'endorse', {'receipt_id': r.id}),
                  act(s.decisionOverride, 'override', {'receipt_id': r.id}),
                ],
              ),
            ],
          ),
        for (final row in q.policies)
          Builder(
            builder: (_) {
              final p = row['policy'], args = {'policy_id': p['policy_id']};
              return Card(
                child: ListTile(
                  title: Text('${p["scope"]} · ${p["trigger_condition"]}'),
                  subtitle: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(p['decision_rule']),
                      Wrap(
                        children: [
                          if (row['promotable'] == true)
                            act(s.decisionPromote, 'promote', args)
                          else ...[
                            act(s.decisionConfirm, 'confirm', args),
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
