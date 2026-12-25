import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../dsh_vector_icon.dart';
import '../glass.dart';

class WorkersScreen extends ConsumerStatefulWidget {
  const WorkersScreen({super.key});

  @override
  ConsumerState<WorkersScreen> createState() => _WorkersScreenState();
}

class _WorkersScreenState extends ConsumerState<WorkersScreen> {
  String? _switchingId;
  String? _error;
  String? _removingId;

  Future<void> _activate(WorkerDto worker) async {
    if (_switchingId != null || !worker.online) return;
    final endpoint = ref.read(endpointProvider);
    if (endpoint == null || endpoint.activeWorkerId == worker.workerId) return;
    setState(() {
      _switchingId = worker.workerId;
      _error = null;
    });
    final s = AppStrings.of(context);
    try {
      final updated = endpoint.copyWith(
        workerId: worker.workerId,
        workerName: worker.name,
      );
      await ref.read(endpointStorageProvider).save(updated);
      ref.read(savedEndpointsProvider.notifier).state = [
        ...ref
            .read(savedEndpointsProvider)
            .where((item) => item.storageKey != updated.storageKey),
        updated,
      ];
      ref.read(endpointProvider.notifier).state = updated;
      if (mounted) context.go('/sessions');
    } catch (error) {
      if (mounted) {
        setState(() => _error = s.switchWorkerFailed('$error'));
      }
    } finally {
      if (mounted) setState(() => _switchingId = null);
    }
  }

  /// An offline host can be removed from the sync server. A 409 means it came
  /// back online in the meantime; that answer is shown inline under the row.
  Future<void> _removeWorker(WorkerDto worker) async {
    if (_removingId != null) return;
    final s = AppStrings.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(s.removeOfflineWorkerQuestion(worker.name)),
        content: Text(s.removeOfflineWorkerBody),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(s.cancel),
          ),
          FilledButton.tonal(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(
                dialogContext,
              ).colorScheme.errorContainer,
              foregroundColor: Theme.of(
                dialogContext,
              ).colorScheme.onErrorContainer,
            ),
            child: Text(s.removeDevice),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _removingId = worker.workerId;
      _error = null;
    });
    final api = ref.read(apiClientProvider);
    try {
      if (api == null) return;
      await api.removeWorker(worker.workerId);
      if (!mounted) return;
      setState(() => _error = null);
      ref.invalidate(workersProvider);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(s.workerRemovedToast(worker.name))),
      );
    } on ApiException catch (error) {
      if (mounted) {
        setState(
          () => _error = error.status == 409
              ? s.removeOfflineWorkerConflict
              : (error.detail.isEmpty ? s.removeOfflineWorkerConflict : error.detail),
        );
      }
    } catch (_) {
      if (mounted) setState(() => _error = s.updateServerRequired);
    } finally {
      if (mounted) setState(() => _removingId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final workers = ref.watch(workersProvider);
    final endpoint = ref.watch(endpointProvider);
    final activeId = endpoint?.activeWorkerId;
    final colors = Theme.of(context).colorScheme;
    final s = AppStrings.of(context);

    return GlassScaffold(
      appBar: GlassAppBar(
        title: Text(s.workersTitle),
        actions: [
          IconButton(
            tooltip: s.refreshWorkers,
            onPressed: () => ref.invalidate(workersProvider),
            icon: const DshVectorIcon(DshGlyph.refreshOutline, size: 20),
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (_error != null)
              Semantics(
                liveRegion: true,
                child: Container(
                  width: double.infinity,
                  margin: const EdgeInsets.fromLTRB(12, 10, 12, 0),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: colors.errorContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          _error!,
                          style: TextStyle(color: colors.onErrorContainer),
                        ),
                      ),
                      IconButton(
                        tooltip: s.dismissError,
                        onPressed: () => setState(() => _error = null),
                        icon: const Icon(Icons.close),
                      ),
                    ],
                  ),
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () async {
                  try {
                    ref.invalidate(workersProvider);
                    await ref.read(workersProvider.future);
                  } catch (_) {}
                },
                child: workers.when(
                  loading: () =>
                      const Center(child: CircularProgressIndicator()),
                  error: (error, _) => Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Text(
                        error is ApiException
                            ? error.detail.isEmpty
                                  ? s.updateServerRequired
                                  : error.detail
                            : '$error',
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ),
                  data: (items) => ListView.separated(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.all(12),
                    itemCount: items.isEmpty ? 1 : items.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 8),
                    itemBuilder: (context, index) {
                      if (items.isEmpty) {
                        return Center(child: Text(s.noWorkers));
                      }
                      final worker = items[index];
                      final active = worker.workerId == activeId;
                      final busy = worker.workerId == _switchingId ||
                          worker.workerId == _removingId;
                      final platform = [
                        worker.os,
                        worker.arch,
                      ].whereType<String>().join(' · ');
                      return GlassSurface(
                        child: ListTile(
                          minVerticalPadding: 12,
                          enabled: worker.online || active,
                          leading: CircleAvatar(
                            backgroundColor: active
                                ? colors.primary.withValues(alpha: .12)
                                : colors.onSurface.withValues(alpha: .04),
                            child: Icon(
                              Icons.dns_rounded,
                              color: active
                                  ? colors.primary
                                  : colors.onSurfaceVariant,
                            ),
                          ),
                          title: Text(
                            worker.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          subtitle: Text(
                            [
                              active
                                  ? s.currentDevice
                                  : worker.online
                                  ? s.online
                                  : s.offline,
                              if (platform.isNotEmpty) platform,
                              if (worker.kodeVersion != null)
                                'Kode ${worker.kodeVersion}',
                            ].join(' · '),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                          trailing: busy
                              ? const SizedBox.square(
                                  dimension: 22,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                )
                              : !worker.online && !active
                              ? PopupMenuButton<String>(
                                  tooltip: s.deviceActionsFor(worker.name),
                                  enabled: _removingId == null,
                                  icon: DshVectorIcon(
                                    DshGlyph.ellipsisOutline,
                                    size: 20,
                                    color: colors.onSurfaceVariant,
                                  ),
                                  onSelected: (_) => _removeWorker(worker),
                                  itemBuilder: (_) => [
                                    PopupMenuItem<String>(
                                      value: 'remove',
                                      child: Row(
                                        children: [
                                          Expanded(
                                            child: Text(
                                              s.removeOfflineWorker,
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: TextStyle(
                                                color: colors.error,
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ],
                                )
                              : active
                              ? ExcludeSemantics(
                                  child: Icon(
                                    Icons.check_circle_rounded,
                                    color: colors.primary,
                                  ),
                                )
                              : worker.online
                              ? const ExcludeSemantics(
                                  child: Icon(Icons.chevron_right_rounded),
                                )
                              : null,
                          selected: active,
                          selectedTileColor: colors.primaryContainer.withValues(
                            alpha: .22,
                          ),
                          onTap:
                              active || !worker.online || _switchingId != null
                              ? null
                              : () => _activate(worker),
                        ),
                      );
                    },
                  ),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              child: GlassSurface(
                radius: 28,
                blur: true,
                floating: true,
                child: SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: TextButton.icon(
                    onPressed: _switchingId == null
                        ? () => context.push('/devices')
                        : null,
                    icon: const Icon(Icons.settings_remote_rounded),
                    label: Text(s.manageDevices),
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
