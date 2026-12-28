import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/memory.dart';
import '../../state/providers.dart';
import '../glass.dart';

final sharedPendingMemoriesProvider =
    FutureProvider.autoDispose<List<MemoryItem>>((ref) async {
      ref.watch(memoryPendingCountProvider);
      final api = ref.watch(apiClientProvider);
      return api == null ? [] : api.listPendingMemories();
    });

final sharedMemoryLibraryProvider =
    FutureProvider.autoDispose.family<List<MemoryItem>, String>((
      ref,
      query,
    ) async {
      final api = ref.watch(apiClientProvider);
      if (api == null) return [];
      return query.isEmpty
          ? api.listRecentMemories()
          : api.searchMemories(query);
    });

/// Refreshes both shared memory pending review and library providers.
void invalidateSharedMemoryProviders(WidgetRef ref) {
  ref.invalidate(sharedPendingMemoriesProvider);
  ref.invalidate(sharedMemoryLibraryProvider);
}

class MemoryScreen extends ConsumerStatefulWidget {
  const MemoryScreen({super.key});

  @override
  ConsumerState<MemoryScreen> createState() => _MemoryScreenState();
}

class _MemoryScreenState extends ConsumerState<MemoryScreen> {
  bool _showLibrary = false;

  @override
  Widget build(BuildContext context) {
    final count = ref.watch(memoryPendingCountProvider);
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
            Expanded(
              child: _showLibrary
                  ? const SharedMemoryLibraryView()
                  : const SharedMemoryPendingView(),
            ),
          ],
        ),
      ),
    );
  }
}

/// Reusable pending shared-memory review list used by both `/memory` and the
/// PA Unified Hub `记忆 -> 待审核` sub-tab.
class SharedMemoryPendingView extends ConsumerStatefulWidget {
  const SharedMemoryPendingView({super.key});

  @override
  ConsumerState<SharedMemoryPendingView> createState() =>
      _SharedMemoryPendingViewState();
}

class _SharedMemoryPendingViewState
    extends ConsumerState<SharedMemoryPendingView> {
  bool _reviewing = false;

  Future<void> _review(MemoryItem item, MemoryVerdict verdict) async {
    if (_reviewing) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    final s = AppStrings.of(context);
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
      invalidateSharedMemoryProviders(ref);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is ApiException ? error.detail : s.memoryReviewFailed,
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _reviewing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final list = ref.watch(sharedPendingMemoriesProvider);

    return RefreshIndicator(
      onRefresh: () async {
        try {
          final items = await ref.refresh(sharedPendingMemoriesProvider.future);
          if (mounted) {
            ref.read(memoryPendingCountProvider.notifier).update(items.length);
          }
        } catch (_) {
          // The list displays the request error.
        }
      },
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: list.when(
          loading: () => [const Center(child: CircularProgressIndicator())],
          error: (_, _) => [
            GlassSurface(
              radius: 18,
              blur: false,
              child: ListTile(
                title: Text(s.memoryLoadFailed),
                trailing: TextButton(
                  onPressed: () =>
                      ref.invalidate(sharedPendingMemoriesProvider),
                  child: Text(s.retry),
                ),
              ),
            ),
          ],
          data: (items) => [
            if (items.isEmpty)
              GlassSurface(
                radius: 18,
                blur: false,
                padding: const EdgeInsets.all(18),
                child: Center(
                  child: Text(
                    s.memoryNoPending,
                    style: TextStyle(
                      fontSize: 13.5,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ),
            for (final item in items)
              Padding(
                key: ValueKey(item.id),
                padding: const EdgeInsets.only(bottom: 10),
                child: GlassSurface(
                  radius: 18,
                  blur: false,
                  padding: const EdgeInsets.fromLTRB(14, 12, 14, 11),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _MemoryHeaderBar(item),
                      const SizedBox(height: 6),
                      Text(
                        item.headline,
                        style: TextStyle(
                          fontSize: 14.5,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurface,
                          height: 1.35,
                        ),
                      ),
                      const SizedBox(height: 6),
                      _MemoryBody(item),
                      if (item.tags.isNotEmpty ||
                          item.author.isNotEmpty ||
                          item.created.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        _MemoryMetadata(item, includeHeaderFields: false),
                      ],
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          FilledButton(
                            key: ValueKey('memory-approve-${item.id}'),
                            style: FilledButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                              padding: const EdgeInsets.symmetric(
                                horizontal: 12,
                                vertical: 6,
                              ),
                              minimumSize: const Size(0, 32),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(10),
                              ),
                              textStyle: const TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            onPressed: _reviewing
                                ? null
                                : () => _review(item, MemoryVerdict.approve),
                            child: Text(s.memoryApprove),
                          ),
                          for (final (label, verdict, keyPrefix) in [
                            (
                              s.memoryEdit,
                              MemoryVerdict.editThenApprove,
                              'memory-edit',
                            ),
                            (
                              s.memoryReject,
                              MemoryVerdict.reject,
                              'memory-reject',
                            ),
                            (
                              s.memoryBlacklist,
                              MemoryVerdict.blacklist,
                              'memory-blacklist',
                            ),
                          ])
                            OutlinedButton(
                              key: ValueKey('$keyPrefix-${item.id}'),
                              style: OutlinedButton.styleFrom(
                                visualDensity: VisualDensity.compact,
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 10,
                                  vertical: 6,
                                ),
                                minimumSize: const Size(0, 32),
                                backgroundColor: dark
                                    ? Colors.white.withValues(alpha: .05)
                                    : colors.onSurface.withValues(alpha: .04),
                                foregroundColor:
                                    verdict == MemoryVerdict.blacklist
                                    ? colors.onSurfaceVariant
                                    : colors.onSurface,
                                side: BorderSide(
                                  color: dark
                                      ? Colors.white.withValues(alpha: .09)
                                      : colors.outline.withValues(alpha: .28),
                                  width: .7,
                                ),
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(10),
                                ),
                                textStyle: const TextStyle(
                                  fontSize: 12,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                              onPressed: _reviewing
                                  ? null
                                  : () => _review(item, verdict),
                              child: Text(label),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Reusable shared-memory search & library list used by both `/memory` and the
/// PA Unified Hub `记忆 -> 记忆库` sub-tab.
class SharedMemoryLibraryView extends ConsumerStatefulWidget {
  const SharedMemoryLibraryView({super.key});

  @override
  ConsumerState<SharedMemoryLibraryView> createState() =>
      _SharedMemoryLibraryViewState();
}

class _SharedMemoryLibraryViewState
    extends ConsumerState<SharedMemoryLibraryView> {
  final _search = TextEditingController();
  String _query = '';
  Timer? _debounce;

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final provider = sharedMemoryLibraryProvider(_query);
    final list = ref.watch(provider);

    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 2, 16, 10),
          child: GlassSurface(
            radius: 15,
            subtle: true,
            child: TextField(
              key: const ValueKey('memory-search-input'),
              controller: _search,
              style: const TextStyle(fontSize: 13.5),
              decoration: InputDecoration(
                hintText: s.memorySearchHint,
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
                          _debounce?.cancel();
                          _search.clear();
                          setState(() => _query = '');
                        },
                      ),
                isDense: true,
                contentPadding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 10,
                ),
                filled: false,
                border: InputBorder.none,
                enabledBorder: InputBorder.none,
                focusedBorder: InputBorder.none,
              ),
              onChanged: (value) {
                _debounce?.cancel();
                _debounce = Timer(const Duration(milliseconds: 300), () {
                  if (mounted) setState(() => _query = value.trim());
                });
              },
            ),
          ),
        ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: () async {
              try {
                final _ = await ref.refresh(provider.future);
              } catch (_) {
                // The list displays the request error.
              }
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
              children: list.when(
                loading: () => [
                  const Center(child: CircularProgressIndicator()),
                ],
                error: (_, _) => [
                  GlassSurface(
                    radius: 18,
                    blur: false,
                    child: ListTile(
                      title: Text(s.memoryLoadFailed),
                      trailing: TextButton(
                        onPressed: () => ref.invalidate(provider),
                        child: Text(s.retry),
                      ),
                    ),
                  ),
                ],
                data: (items) => [
                  if (items.isEmpty)
                    GlassSurface(
                      radius: 18,
                      blur: false,
                      padding: const EdgeInsets.all(18),
                      child: Center(
                        child: Text(
                          _query.isEmpty ? s.memoryNoRecent : s.memoryNoMatch,
                          style: TextStyle(
                            fontSize: 13.5,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                  if (_query.isEmpty && items.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                      child: Text(
                        s.memoryRecentHeading,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                  for (final item in items)
                    Padding(
                      key: ValueKey(item.id),
                      padding: const EdgeInsets.only(bottom: 10),
                      child: GlassSurface(
                        radius: 18,
                        blur: false,
                        child: ExpansionTile(
                          shape: const Border(),
                          collapsedShape: const Border(),
                          title: Text(
                            item.headline,
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w600,
                              color: colors.onSurface,
                            ),
                          ),
                          subtitle: Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: _MemoryMetadata(item),
                          ),
                          children: [
                            Padding(
                              padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
                              child: _MemoryBody(item),
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _MemoryHeaderBar extends StatelessWidget {
  const _MemoryHeaderBar(this.item);
  final MemoryItem item;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final badgeParts = [
      if (item.kind.isNotEmpty) item.kind,
      if (item.scope.isNotEmpty) item.scope,
    ];
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: [
        if (badgeParts.isNotEmpty)
          Flexible(
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(
                color: colors.primary.withValues(alpha: dark ? .16 : .10),
                borderRadius: BorderRadius.circular(999),
                border: Border.all(
                  color: colors.primary.withValues(alpha: dark ? .30 : .22),
                  width: .6,
                ),
              ),
              child: Text(
                badgeParts.join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: colors.primary,
                ),
              ),
            ),
          )
        else
          const SizedBox.shrink(),
        if (item.confidence case final confidence?) ...[
          const SizedBox(width: 8),
          Text(
            s.memoryConfidence((confidence * 100).round()),
            style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
          ),
        ],
      ],
    );
  }
}

class _MemoryMetadata extends StatelessWidget {
  const _MemoryMetadata(this.item, {this.includeHeaderFields = true});
  final MemoryItem item;
  final bool includeHeaderFields;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final details = [
      if (includeHeaderFields && item.kind.isNotEmpty) item.kind,
      if (includeHeaderFields) item.scope,
      item.author,
      item.created,
      if (includeHeaderFields)
        if (item.confidence case final confidence?)
          s.memoryConfidence((confidence * 100).round()),
      ...item.tags,
    ].where((value) => value.isNotEmpty);
    if (details.isEmpty) return const SizedBox.shrink();
    return Text(
      details.join(' · '),
      style: TextStyle(fontSize: 11.5, color: colors.onSurfaceVariant),
    );
  }
}

class _MemoryBody extends StatelessWidget {
  const _MemoryBody(this.item);
  final MemoryItem item;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        MarkdownBody(data: item.body),
        if (item.rationale.isNotEmpty) ...[
          const SizedBox(height: 8),
          Text(
            s.memoryRationale,
            style: Theme.of(context).textTheme.titleSmall,
          ),
          MarkdownBody(data: item.rationale),
        ],
      ],
    );
  }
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
