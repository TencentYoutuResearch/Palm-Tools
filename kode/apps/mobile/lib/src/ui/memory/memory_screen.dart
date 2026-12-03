import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../protocol/memory.dart';
import '../../state/providers.dart';
import '../glass.dart';

final _pendingMemories = FutureProvider.autoDispose<List<MemoryItem>>((
  ref,
) async {
  ref.watch(memoryPendingCountProvider);
  final api = ref.watch(apiClientProvider);
  return api == null ? [] : api.listPendingMemories();
});

final _library = FutureProvider.autoDispose.family<List<MemoryItem>, String>((
  ref,
  query,
) async {
  final api = ref.watch(apiClientProvider);
  if (api == null) return [];
  return query.isEmpty ? api.listRecentMemories() : api.searchMemories(query);
});

class MemoryScreen extends ConsumerStatefulWidget {
  const MemoryScreen({super.key});

  @override
  ConsumerState<MemoryScreen> createState() => _MemoryScreenState();
}

class _MemoryScreenState extends ConsumerState<MemoryScreen> {
  bool _showLibrary = false;
  bool _reviewing = false;
  final _search = TextEditingController();
  String _query = '';
  Timer? _debounce;

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    super.dispose();
  }

  Future<void> _review(MemoryItem item, MemoryVerdict verdict) async {
    if (_reviewing) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() => _reviewing = true);
    try {
      final input = verdict == MemoryVerdict.approve
          ? const _ReviewInput()
          : await showModalBottomSheet<_ReviewInput>(
              context: context,
              isScrollControlled: true,
              builder: (_) => _ReviewSheet(item: item, verdict: verdict),
            );
      if (input == null || !mounted || ref.read(apiClientProvider) != api) {
        return;
      }
      final result = await api.reviewMemory(
        item.id,
        verdict,
        reason: input.reason,
        title: input.title,
        body: input.body,
        scope: input.scope,
        tags: input.tags,
      );
      if (!mounted || ref.read(apiClientProvider) != api) return;
      final remaining = result.remainingPending;
      if (remaining != null) {
        ref.read(memoryPendingCountProvider.notifier).update(remaining);
      }
      ref.invalidate(_pendingMemories);
      ref.invalidate(_library);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException
                ? error.detail
                : 'Could not review this memory.',
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _reviewing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final count = ref.watch(memoryPendingCountProvider);
    final provider = _showLibrary ? _library(_query) : _pendingMemories;
    final list = ref.watch(provider);
    return GlassScaffold(
      appBar: GlassAppBar(title: const Text('Memory')),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.all(12),
              child: SegmentedButton<bool>(
                segments: [
                  ButtonSegment(
                    value: false,
                    label: Text('Pending Review ($count)'),
                  ),
                  const ButtonSegment(
                    value: true,
                    label: Text('Memory Library'),
                  ),
                ],
                selected: {_showLibrary},
                onSelectionChanged: (values) =>
                    setState(() => _showLibrary = values.single),
              ),
            ),
            if (_showLibrary)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: TextField(
                  key: const ValueKey('memory-search-input'),
                  controller: _search,
                  decoration: const InputDecoration(
                    labelText: 'Search memories',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: (value) {
                    _debounce?.cancel();
                    _debounce = Timer(const Duration(milliseconds: 300), () {
                      setState(() => _query = value.trim());
                    });
                  },
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () async {
                  try {
                    final items = await ref.refresh(provider.future);
                    if (mounted &&
                        !_showLibrary &&
                        provider == _pendingMemories) {
                      ref
                          .read(memoryPendingCountProvider.notifier)
                          .update(items.length);
                    }
                  } catch (_) {
                    // The list displays the request error.
                  }
                },
                child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(16),
                  children: list.when(
                    loading: () => [
                      const Center(child: CircularProgressIndicator()),
                    ],
                    error: (_, _) => [
                      ListTile(
                        title: const Text('Could not load memories'),
                        trailing: TextButton(
                          onPressed: () => ref.invalidate(provider),
                          child: const Text('Retry'),
                        ),
                      ),
                    ],
                    data: (items) => [
                      if (items.isEmpty)
                        Center(
                          child: Text(
                            _showLibrary
                                ? (_query.isEmpty
                                      ? 'No recent memories'
                                      : 'No matching memories')
                                : 'No memories waiting for review',
                          ),
                        ),
                      if (_showLibrary && _query.isEmpty && items.isNotEmpty)
                        const Padding(
                          padding: EdgeInsets.only(bottom: 12),
                          child: Text('Recent memories'),
                        ),
                      for (final item in items)
                        Padding(
                          key: ValueKey(item.id),
                          padding: const EdgeInsets.only(bottom: 12),
                          child: GlassSurface(
                            child: _showLibrary
                                ? ExpansionTile(
                                    title: Text(item.headline),
                                    subtitle: _MemoryMetadata(item),
                                    children: [
                                      Padding(
                                        padding: const EdgeInsets.all(16),
                                        child: _MemoryBody(item),
                                      ),
                                    ],
                                  )
                                : Padding(
                                    padding: const EdgeInsets.all(16),
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          item.headline,
                                          style: Theme.of(
                                            context,
                                          ).textTheme.titleLarge,
                                        ),
                                        _MemoryMetadata(item),
                                        const SizedBox(height: 8),
                                        _MemoryBody(item),
                                        const SizedBox(height: 8),
                                        Wrap(
                                          spacing: 8,
                                          children: [
                                            FilledButton(
                                              onPressed: _reviewing
                                                  ? null
                                                  : () => _review(
                                                      item,
                                                      MemoryVerdict.approve,
                                                    ),
                                              child: const Text('Approve'),
                                            ),
                                            for (final (label, verdict) in [
                                              (
                                                'Edit',
                                                MemoryVerdict.editThenApprove,
                                              ),
                                              ('Reject', MemoryVerdict.reject),
                                              (
                                                'Blacklist',
                                                MemoryVerdict.blacklist,
                                              ),
                                            ])
                                              TextButton(
                                                onPressed: _reviewing
                                                    ? null
                                                    : () => _review(
                                                        item,
                                                        verdict,
                                                      ),
                                                child: Text(label),
                                              ),
                                          ],
                                        ),
                                      ],
                                    ),
                                  ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _MemoryMetadata extends StatelessWidget {
  const _MemoryMetadata(this.item);
  final MemoryItem item;

  @override
  Widget build(BuildContext context) {
    final details = [
      item.scope,
      item.author,
      item.created,
      if (item.confidence case final confidence?)
        '${(confidence * 100).round()}% confidence',
      ...item.tags,
    ].where((value) => value.isNotEmpty);
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      spacing: 8,
      children: [
        if (item.kind.isNotEmpty)
          Chip(label: Text(item.kind), visualDensity: VisualDensity.compact),
        if (details.isNotEmpty) Text(details.join(' · ')),
      ],
    );
  }
}

class _MemoryBody extends StatelessWidget {
  const _MemoryBody(this.item);
  final MemoryItem item;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      MarkdownBody(data: item.body),
      if (item.rationale.isNotEmpty) ...[
        const SizedBox(height: 8),
        Text('Rationale', style: Theme.of(context).textTheme.titleSmall),
        MarkdownBody(data: item.rationale),
      ],
    ],
  );
}

class _ReviewInput {
  const _ReviewInput({
    this.title,
    this.body,
    this.scope,
    this.tags,
    this.reason,
  });
  final String? title;
  final String? body;
  final String? scope;
  final List<String>? tags;
  final String? reason;
}

class _ReviewSheet extends StatefulWidget {
  const _ReviewSheet({required this.item, required this.verdict});
  final MemoryItem item;
  final MemoryVerdict verdict;

  @override
  State<_ReviewSheet> createState() => _ReviewSheetState();
}

class _ReviewSheetState extends State<_ReviewSheet> {
  final _form = GlobalKey<FormState>();
  late String _title = widget.item.title;
  late String _body = widget.item.body;
  late String _scope = widget.item.scope;
  late String _tags = widget.item.tags.join(', ');
  String _reason = '';

  @override
  Widget build(BuildContext context) {
    final editing = widget.verdict == MemoryVerdict.editThenApprove;
    final action = switch (widget.verdict) {
      MemoryVerdict.editThenApprove => 'Edit and approve',
      MemoryVerdict.blacklist => 'Blacklist',
      _ => 'Reject',
    };
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          20,
          20,
          20,
          20 + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: Form(
          key: _form,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(action, style: Theme.of(context).textTheme.titleLarge),
              if (editing) ...[
                TextFormField(
                  initialValue: _title,
                  decoration: const InputDecoration(labelText: 'Title'),
                  onSaved: (v) => _title = v!.trim(),
                ),
                TextFormField(
                  initialValue: _body,
                  decoration: const InputDecoration(labelText: 'Body'),
                  maxLines: 5,
                  validator: (v) =>
                      v!.trim().isEmpty ? 'Enter a memory body' : null,
                  onSaved: (v) => _body = v!.trim(),
                ),
                TextFormField(
                  initialValue: _scope,
                  decoration: const InputDecoration(labelText: 'Scope'),
                  onSaved: (v) => _scope = v!.trim(),
                ),
                TextFormField(
                  initialValue: _tags,
                  decoration: const InputDecoration(
                    labelText: 'Tags (comma-separated)',
                  ),
                  onSaved: (v) => _tags = v!,
                ),
              ] else
                TextFormField(
                  decoration: const InputDecoration(
                    labelText: 'Reason (optional)',
                  ),
                  onSaved: (v) => _reason = v!.trim(),
                ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () {
                  if (!_form.currentState!.validate()) return;
                  _form.currentState!.save();
                  Navigator.pop(
                    context,
                    editing
                        ? _ReviewInput(
                            title: _title,
                            body: _body,
                            scope: _scope,
                            tags: _tags
                                .split(',')
                                .map((v) => v.trim())
                                .where((v) => v.isNotEmpty)
                                .toList(),
                          )
                        : _ReviewInput(reason: _reason),
                  );
                },
                child: Text(action),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
