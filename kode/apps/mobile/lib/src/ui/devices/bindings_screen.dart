import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../dsh_vector_icon.dart';
import '../glass.dart';

/// Phones paired with the same self-hosted device, and the offline hosts of
/// that sync server. The binding list is a newer endpoint (and the device
/// binding list of PR-1 needs the desktop's own token), so a 404/405 is a
/// quiet "update the server" hint rather than an empty or broken page.
class BindingsScreen extends ConsumerStatefulWidget {
  const BindingsScreen({super.key});

  @override
  ConsumerState<BindingsScreen> createState() => _BindingsScreenState();
}

class _BindingsScreenState extends ConsumerState<BindingsScreen> {
  List<BindingDto>? _bindings;
  List<WorkerDto>? _workers;
  String? _bindingsError;
  String? _workersError;
  String? _pendingId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  ApiClient? get _api => ref.read(apiClientProvider);

  Future<void> _load() async {
    final api = _api;
    if (api == null || api.endpoint.isRelay) {
      if (mounted) {
        setState(() {
          _bindings = const [];
          _workers = const [];
          _bindingsError = AppStrings.of(context).updateServerRequired;
        });
      }
      return;
    }
    try {
      final bindings = await api.listBindings();
      if (!mounted) return;
      setState(() {
        _bindings = [
          ...bindings.where((item) => item.current),
          ...bindings.where((item) => !item.current),
        ];
        _bindingsError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _bindings = const [];
        _bindingsError = _friendly(error, loadBindings: true);
      });
    }
    try {
      final workers = await api.listWorkers();
      if (!mounted) return;
      setState(() {
        _workers = workers;
        _workersError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _workers = const [];
        _workersError = _friendly(error, loadBindings: false);
      });
    }
  }

  String _friendly(Object error, {required bool loadBindings}) {
    final s = AppStrings.of(context);
    if (error is ApiException && (error.status == 404 || error.status == 405)) {
      return s.updateServerRequired;
    }
    return loadBindings ? s.loadBindingsFailed : s.noWorkers;
  }

  Future<bool> _confirm({
    required String title,
    required String body,
    required String action,
  }) async {
    final s = AppStrings.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(title),
        content: Text(body),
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
            child: Text(action),
          ),
        ],
      ),
    );
    return confirmed == true;
  }

  Future<void> _unbind(BindingDto binding) async {
    final api = _api;
    if (api == null || _pendingId != null) return;
    final s = AppStrings.of(context);
    final confirmed = await _confirm(
      title: s.unbindPhoneQuestion(binding.mobileName),
      body: s.unbindPhoneBody,
      action: s.unbindAction,
    );
    if (!confirmed || !mounted) return;
    setState(() => _pendingId = binding.bindingId);
    try {
      await api.revokeOtherBinding(binding.bindingId);
      if (!mounted) return;
      setState(() {
        _bindings = _bindings
            ?.where((item) => item.bindingId != binding.bindingId)
            .toList();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(s.unpairedToast(binding.mobileName))),
      );
    } catch (error) {
      if (mounted) {
        setState(() => _bindingsError = _friendly(error, loadBindings: true));
      }
    } finally {
      if (mounted) setState(() => _pendingId = null);
    }
  }

  Future<void> _removeWorker(WorkerDto worker) async {
    final api = _api;
    if (api == null || _pendingId != null) return;
    final s = AppStrings.of(context);
    final confirmed = await _confirm(
      title: s.removeOfflineWorkerQuestion(worker.name),
      body: s.removeOfflineWorkerBody,
      action: s.removeDevice,
    );
    if (!confirmed || !mounted) return;
    setState(() => _pendingId = worker.workerId);
    try {
      await api.removeWorker(worker.workerId);
      if (!mounted) return;
      setState(() {
        _workers = _workers
            ?.where((item) => item.workerId != worker.workerId)
            .toList();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(s.workerRemovedToast(worker.name))),
      );
    } catch (error) {
      if (mounted) {
        setState(
          () => _workersError = error is ApiException && error.status == 409
              ? s.removeOfflineWorkerConflict
              : _friendly(error, loadBindings: false),
        );
      }
    } finally {
      if (mounted) setState(() => _pendingId = null);
    }
  }

  Widget _inlineError(String message, ColorScheme colors) => Semantics(
    liveRegion: true,
    child: Container(
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(0, 0, 0, 10),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.errorContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          DshVectorIcon(
            DshGlyph.warningOutline,
            color: colors.onErrorContainer,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              message,
              style: TextStyle(color: colors.onErrorContainer),
            ),
          ),
        ],
      ),
    ),
  );

  Widget _phoneRow(BindingDto binding, AppStrings s, ColorScheme colors) {
    final current = binding.current;
    return GlassSurface(
      key: ValueKey('binding-${binding.bindingId}'),
      child: ListTile(
        leading: Container(
          width: 36,
          height: 36,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: current
                ? colors.primary.withValues(alpha: .12)
                : colors.onSurface.withValues(alpha: .05),
          ),
          child: Center(
            child: DshVectorIcon(
              DshGlyph.smartphoneOutline,
              size: 18,
              color: current ? colors.primary : colors.onSurfaceVariant,
            ),
          ),
        ),
        title: Semantics(
          container: true,
          excludeSemantics: true,
          label: current
              ? '${binding.mobileName}, ${s.thisPhoneBadge}'
              : binding.mobileName,
          child: Text(
            binding.mobileName,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        trailing: current
            ? ExcludeSemantics(
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 6,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: colors.primary.withValues(alpha: .14),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    s.thisPhoneBadge,
                    style: TextStyle(fontSize: 11, color: colors.primary),
                  ),
                ),
              )
            : _pendingId == binding.bindingId
            ? const SizedBox.square(
                dimension: 20,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : TextButton(
                key: ValueKey('binding-unpair-${binding.bindingId}'),
                onPressed: () => _unbind(binding),
                child: Text('${s.unbindAction}…'),
              ),
      ),
    );
  }

  Widget _workerRow(WorkerDto worker, AppStrings s, ColorScheme colors) =>
      GlassSurface(
        key: ValueKey('binding-worker-${worker.workerId}'),
        child: ListTile(
          leading: Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: colors.onSurface.withValues(alpha: .05),
            ),
            child: Center(
              child: DshVectorIcon(
                DshGlyph.desktopOutline,
                size: 18,
                color: colors.onSurfaceVariant,
              ),
            ),
          ),
          title: Text(
            worker.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          subtitle: Text(s.offline),
          trailing: TextButton(
            key: ValueKey('binding-worker-remove-${worker.workerId}'),
            onPressed: worker.online || _pendingId != null
                ? null
                : () => _removeWorker(worker),
            child: Text(s.removeOfflineWorker),
          ),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final bindings = _bindings;
    final workers = _workers;
    final offlineWorkers = workers
        ?.where((worker) => !worker.online)
        .toList(growable: false);
    return GlassScaffold(
      appBar: GlassAppBar(
        title: Text(s.bindingsTitle),
        actions: [
          IconButton(
            tooltip: s.refreshWorkers,
            onPressed: _load,
            icon: const DshVectorIcon(DshGlyph.refreshOutline, size: 20),
          ),
        ],
      ),
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: _load,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(12),
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
                child: Text(
                  s.bindingsHint,
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              Text(
                s.pairedDevicesSection,
                style: Theme.of(context).textTheme.titleMedium,
              ),
              const SizedBox(height: 8),
              if (_bindingsError != null) _inlineError(_bindingsError!, colors),
              if (bindings == null)
                const Padding(
                  padding: EdgeInsets.all(16),
                  child: Center(child: CircularProgressIndicator()),
                )
              else if (bindings.isEmpty && _bindingsError == null)
                Center(child: Text(s.noOtherPhones))
              else
                for (final binding in bindings) ...[
                  _phoneRow(binding, s, colors),
                  const SizedBox(height: 8),
                ],
              const SizedBox(height: 16),
              Text(
                s.workersTitle,
                style: Theme.of(context).textTheme.titleMedium,
              ),
              const SizedBox(height: 8),
              if (_workersError != null) _inlineError(_workersError!, colors),
              if (offlineWorkers == null)
                const Padding(
                  padding: EdgeInsets.all(16),
                  child: Center(child: CircularProgressIndicator()),
                )
              else if (offlineWorkers.isEmpty && _workersError == null)
                Center(child: Text(s.noWorkers))
              else
                for (final worker in offlineWorkers) ...[
                  _workerRow(worker, s, colors),
                  const SizedBox(height: 8),
                ],
            ],
          ),
        ),
      ),
    );
  }
}
