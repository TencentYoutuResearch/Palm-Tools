/// Apple frosted-glass Backend (Agent) + Model dual selector sheet for PA chat.
///
/// Designed to sit inside the outer frosted `GlassSurface` modal wrapper in
/// `pa_chat_view.dart` without adding extra `BackdropFilter` layers.
library;

import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/model_quota.dart';
import '../../protocol/session_setup.dart';
import '../glass.dart';
import '../sessions/backend_identity.dart';
import '../sessions/model_option_tile.dart';
import '../sessions/reasoning_effort_picker.dart';

typedef PaRuntimeSelection = ({
  String backendKey,
  String? model,
  String? reasoningEffort,
  bool backendChanged,
});

/// Dual-section selector for PA runtime Backend (upper) and Model (lower).
class PaRuntimeSheet extends StatefulWidget {
  const PaRuntimeSheet({
    super.key,
    required this.initialBackendKey,
    required this.initialModel,
    this.initialReasoningEffort,
    this.showBackends = true,
    required this.loadBackends,
    required this.loadModels,
    this.quotaForBackend,
  });

  final bool showBackends;
  final String? initialBackendKey;
  final String initialModel;
  final String? initialReasoningEffort;
  final Future<BackendCatalogue> Function() loadBackends;
  final Future<ModelCatalogue> Function(String backendKey) loadModels;
  final BackendQuota? Function(String backendKey)? quotaForBackend;

  @override
  State<PaRuntimeSheet> createState() => _PaRuntimeSheetState();
}

class _PaRuntimeSheetState extends State<PaRuntimeSheet> {
  late Future<BackendCatalogue> _backendsFuture = widget.loadBackends();
  final Map<String, Future<ModelCatalogue>> _modelFutures = {};

  String? _selectedBackendKey;
  ModelOption? _selectedModel;
  String? _selectedEffort;

  @override
  void initState() {
    super.initState();
    final initial = widget.initialBackendKey?.trim();
    if (initial != null && initial.isNotEmpty) {
      _selectedBackendKey = initial;
    }
  }

  Future<ModelCatalogue> _modelsFor(String backendKey) => _modelFutures
      .putIfAbsent(backendKey, () => widget.loadModels(backendKey));

  bool _isBackendChanged(String? activeBackendKey) {
    final initial = widget.initialBackendKey?.trim() ?? '';
    final selected = activeBackendKey?.trim() ?? '';
    if (selected.isEmpty || initial.isEmpty) return false;
    return selected != initial;
  }

  String _backendDisplayLabel(BackendOption option) {
    final label = option.label.trim();
    if (label.isNotEmpty && label != option.key) return label;
    return backendIdentity(option.key).label;
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    return SafeArea(
      key: const ValueKey('pa-runtime-sheet'),
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .82,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const SizedBox(height: 6),
            Container(
              width: 34,
              height: 3.5,
              decoration: BoxDecoration(
                color: colors.onSurfaceVariant.withValues(alpha: .32),
                borderRadius: BorderRadius.circular(999),
              ),
            ),
            ListTile(
              dense: true,
              visualDensity: VisualDensity.compact,
              contentPadding: const EdgeInsets.fromLTRB(18, 0, 10, 0),
              title: Text(
                widget.showBackends
                    ? s.paRuntimeSheetTitle
                    : s.paRuntimeModelSection,
                style: Theme.of(context).textTheme.titleLarge?.copyWith(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                ),
              ),
              trailing: IconButton(
                tooltip: 'Close',
                onPressed: () => Navigator.pop(context),
                icon: const Icon(Icons.close_rounded, size: 20),
              ),
            ),
            Flexible(
              child: FutureBuilder<BackendCatalogue>(
                future: _backendsFuture,
                builder: (context, backendSnap) {
                  if (backendSnap.connectionState != ConnectionState.done) {
                    return const Padding(
                      padding: EdgeInsets.all(24),
                      child: CircularProgressIndicator(),
                    );
                  }
                  if (backendSnap.hasError) {
                    return Center(
                      heightFactor: 1,
                      child: Padding(
                        padding: const EdgeInsets.all(20),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(s.paRuntimeLoadBackendsFailed),
                            TextButton(
                              onPressed: () => setState(() {
                                _backendsFuture = widget.loadBackends();
                              }),
                              child: const Text('Retry'),
                            ),
                          ],
                        ),
                      ),
                    );
                  }
                  final backends = backendSnap.requireData.backends;
                  if (backends.isEmpty) {
                    return Padding(
                      padding: const EdgeInsets.all(20),
                      child: Text(s.paRuntimeNoBackends),
                    );
                  }

                  final activeBackendKey =
                      _selectedBackendKey ??
                      (backends.any((b) => b.key == widget.initialBackendKey)
                          ? widget.initialBackendKey!
                          : backends.first.key);
                  final backendChanged = _isBackendChanged(activeBackendKey);
                  final quota = widget.quotaForBackend?.call(activeBackendKey);

                  return FutureBuilder<ModelCatalogue>(
                    key: ValueKey('pa-runtime-models-$activeBackendKey'),
                    future: _modelsFor(activeBackendKey),
                    builder: (context, modelSnap) {
                      final modelsDone =
                          modelSnap.connectionState == ConnectionState.done;
                      final catalogue = modelsDone && !modelSnap.hasError
                          ? modelSnap.data
                          : null;
                      final selectedModel =
                          _selectedModel ??
                          (catalogue == null
                              ? null
                              : (!backendChanged
                                    ? catalogue.models
                                          .where(
                                            (m) => m.id == widget.initialModel,
                                          )
                                          .firstOrNull
                                    : (catalogue.models
                                              .where((m) => m.isDefault)
                                              .firstOrNull ??
                                          catalogue.models.firstOrNull)));
                      final effort = _selectedModel == null
                          ? selectedModel?.resolveEffort(
                              backendChanged
                                  ? null
                                  : widget.initialReasoningEffort,
                            )
                          : _selectedEffort;

                      final modelChanged =
                          selectedModel != null &&
                          (selectedModel.id != widget.initialModel ||
                              effort != widget.initialReasoningEffort);
                      final canApply = backendChanged || modelChanged;

                      return Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Flexible(
                            child: ListView(
                              shrinkWrap: true,
                              padding: const EdgeInsets.fromLTRB(16, 2, 16, 8),
                              children: [
                                if (widget.showBackends) ...[
                                  Padding(
                                    padding: const EdgeInsets.fromLTRB(
                                      4,
                                      2,
                                      4,
                                      6,
                                    ),
                                    child: Text(
                                      s.paRuntimeBackendSection,
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w600,
                                        color: colors.onSurfaceVariant,
                                        letterSpacing: 0.2,
                                      ),
                                    ),
                                  ),
                                  for (final backend in backends)
                                    Padding(
                                      padding: const EdgeInsets.only(bottom: 4),
                                      child: _BackendOptionTile(
                                        key: ValueKey(
                                          'pa-backend-option-${backend.key}',
                                        ),
                                        backendKey: backend.key,
                                        label: _backendDisplayLabel(backend),
                                        selected:
                                            backend.key == activeBackendKey,
                                        onTap: () {
                                          if (backend.key == activeBackendKey) {
                                            return;
                                          }
                                          setState(() {
                                            _selectedBackendKey = backend.key;
                                            _selectedModel = null;
                                            _selectedEffort = null;
                                          });
                                        },
                                      ),
                                    ),
                                  if (backendChanged) ...[
                                    const SizedBox(height: 6),
                                    GlassSurface(
                                      key: const ValueKey(
                                        'pa-runtime-rotate-hint',
                                      ),
                                      radius: 12,
                                      blur: false,
                                      subtle: true,
                                      borderColor: colors.primary.withValues(
                                        alpha: dark ? .30 : .22,
                                      ),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 11,
                                        vertical: 8,
                                      ),
                                      child: Row(
                                        children: [
                                          Icon(
                                            Icons.auto_awesome_rounded,
                                            size: 14,
                                            color: colors.primary,
                                          ),
                                          const SizedBox(width: 7),
                                          Expanded(
                                            child: Text(
                                              s.paRuntimeRotateHint,
                                              maxLines: 2,
                                              overflow: TextOverflow.ellipsis,
                                              style: TextStyle(
                                                fontSize: 12,
                                                height: 1.35,
                                                color: colors.onSurface
                                                    .withValues(alpha: .88),
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ],
                                  Padding(
                                    padding: const EdgeInsets.symmetric(
                                      vertical: 10,
                                    ),
                                    child: Divider(
                                      height: 1,
                                      color: colors.onSurface.withValues(
                                        alpha: .08,
                                      ),
                                    ),
                                  ),
                                ],
                                Padding(
                                  padding: const EdgeInsets.fromLTRB(
                                    4,
                                    0,
                                    4,
                                    6,
                                  ),
                                  child: Row(
                                    children: [
                                      Text(
                                        s.paRuntimeModelSection,
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: FontWeight.w600,
                                          color: colors.onSurfaceVariant,
                                          letterSpacing: 0.2,
                                        ),
                                      ),
                                      const Spacer(),
                                      if (quota?.remaining case final rem?)
                                        Text(
                                          s.glassSharedQuota(
                                            rem.toStringAsFixed(0),
                                          ),
                                          style: TextStyle(
                                            fontSize: 11.5,
                                            color: colors.onSurfaceVariant,
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                                if (!modelsDone)
                                  const Padding(
                                    padding: EdgeInsets.symmetric(vertical: 18),
                                    child: Center(
                                      child: SizedBox(
                                        width: 22,
                                        height: 22,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                        ),
                                      ),
                                    ),
                                  )
                                else if (modelSnap.hasError)
                                  Center(
                                    child: Padding(
                                      padding: const EdgeInsets.symmetric(
                                        vertical: 12,
                                      ),
                                      child: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          const Text(
                                            'Could not load models from the desktop.',
                                          ),
                                          TextButton(
                                            onPressed: () => setState(() {
                                              _modelFutures.remove(
                                                activeBackendKey,
                                              );
                                            }),
                                            child: const Text('Retry'),
                                          ),
                                        ],
                                      ),
                                    ),
                                  )
                                else if (catalogue == null ||
                                    catalogue.models.isEmpty)
                                  const Padding(
                                    padding: EdgeInsets.symmetric(vertical: 12),
                                    child: Text(
                                      'No models available from this backend.',
                                    ),
                                  )
                                else ...[
                                  if (catalogue.warning != null)
                                    Padding(
                                      padding: const EdgeInsets.symmetric(
                                        vertical: 6,
                                      ),
                                      child: Text(catalogue.warning!),
                                    ),
                                  for (final model in catalogue.models)
                                    KeyedSubtree(
                                      key: ValueKey(
                                        'pa-model-option-${model.id}',
                                      ),
                                      child: ModelOptionTile(
                                        label: model.label,
                                        id: model.id,
                                        remaining: quota?.modelRemaining(
                                          model.id,
                                          model.label,
                                        ),
                                        selected: model.id == selectedModel?.id,
                                        onTap: () => setState(() {
                                          _selectedModel = model;
                                          _selectedEffort = model.resolveEffort(
                                            effort,
                                          );
                                        }),
                                      ),
                                    ),
                                  if (selectedModel != null &&
                                      selectedModel
                                          .reasoningEfforts
                                          .isNotEmpty) ...[
                                    Divider(
                                      height: 16,
                                      color: colors.onSurface.withValues(
                                        alpha: .08,
                                      ),
                                    ),
                                    Padding(
                                      padding: const EdgeInsets.only(
                                        top: 4,
                                        bottom: 4,
                                      ),
                                      child: ReasoningEffortPicker(
                                        model: selectedModel,
                                        value: effort,
                                        onChanged: (value) => setState(() {
                                          _selectedModel = selectedModel;
                                          _selectedEffort = value;
                                        }),
                                      ),
                                    ),
                                  ],
                                ],
                              ],
                            ),
                          ),
                          Padding(
                            padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                            child: SizedBox(
                              width: double.infinity,
                              height: 46,
                              child: FilledButton(
                                key: const ValueKey('pa-runtime-apply'),
                                style: FilledButton.styleFrom(
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(14),
                                  ),
                                ),
                                onPressed: !canApply
                                    ? null
                                    : () => Navigator.pop<PaRuntimeSelection>(
                                        context,
                                        (
                                          backendKey: activeBackendKey,
                                          model: selectedModel?.id,
                                          reasoningEffort: effort,
                                          backendChanged: backendChanged,
                                        ),
                                      ),
                                child: const Text('Apply'),
                              ),
                            ),
                          ),
                        ],
                      );
                    },
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _BackendOptionTile extends StatelessWidget {
  const _BackendOptionTile({
    super.key,
    required this.backendKey,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String backendKey;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(13),
        color: selected
            ? colors.primary.withValues(alpha: dark ? .14 : .10)
            : Colors.transparent,
        border: Border.all(
          color: selected
              ? colors.primary.withValues(alpha: dark ? .45 : .36)
              : Colors.transparent,
        ),
        boxShadow: selected
            ? [
                BoxShadow(
                  color: colors.primary.withValues(alpha: dark ? .18 : .10),
                  blurRadius: 10,
                  spreadRadius: -2,
                ),
              ]
            : null,
      ),
      child: Material(
        type: MaterialType.transparency,
        borderRadius: BorderRadius.circular(13),
        clipBehavior: Clip.antiAlias,
        child: Semantics(
          selected: selected,
          button: true,
          child: InkWell(
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
              child: Row(
                children: [
                  BackendAvatar(backendKey: backendKey, size: 26),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: selected
                            ? FontWeight.w600
                            : FontWeight.w500,
                        color: colors.onSurface.withValues(
                          alpha: selected ? 1 : .86,
                        ),
                      ),
                    ),
                  ),
                  if (selected)
                    Icon(Icons.check_rounded, color: colors.primary, size: 19),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
