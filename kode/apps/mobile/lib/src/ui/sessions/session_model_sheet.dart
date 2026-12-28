import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../glass.dart';

import '../../protocol/session_setup.dart';
import '../../protocol/model_quota.dart';
import 'model_option_tile.dart';
import 'reasoning_effort_picker.dart';

typedef SessionModelSelection = ({String model, String? reasoningEffort});

/// Choose a model and its reasoning effort without changing the draft.
class SessionModelSheet extends StatefulWidget {
  const SessionModelSheet({
    super.key,
    required this.currentModel,
    this.backendKey,
    this.currentReasoningEffort,
    this.quota,
    required this.load,
  });
  final String currentModel;
  final String? backendKey;
  final String? currentReasoningEffort;
  final BackendQuota? quota;
  final Future<ModelCatalogue> Function() load;

  @override
  State<SessionModelSheet> createState() => _SessionModelSheetState();
}

class _SessionModelSheetState extends State<SessionModelSheet> {
  late Future<ModelCatalogue> _models = widget.load();
  ModelOption? _selected;
  String? _effort;

  @override
  void didUpdateWidget(covariant SessionModelSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.backendKey != widget.backendKey) {
      _selected = null;
      _effort = null;
      _models = widget.load();
    }
  }

  @override
  Widget build(BuildContext context) => SafeArea(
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
              color: Theme.of(
                context,
              ).colorScheme.onSurfaceVariant.withValues(alpha: .32),
              borderRadius: BorderRadius.circular(999),
            ),
          ),
          ListTile(
            dense: true,
            visualDensity: VisualDensity.compact,
            contentPadding: const EdgeInsets.fromLTRB(18, 0, 10, 0),
            title: Text(
              'Model',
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
          if (widget.quota?.remaining case final remaining?)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              child: GlassSurface(
                subtle: true,
                padding: const EdgeInsets.all(8),
                child: Text(
                  AppStrings.of(
                    context,
                  ).glassSharedQuota(remaining.toStringAsFixed(0)),
                ),
              ),
            ),
          Flexible(
            child: FutureBuilder<ModelCatalogue>(
              future: _models,
              builder: (context, snapshot) {
                if (snapshot.connectionState != ConnectionState.done) {
                  return const Padding(
                    padding: EdgeInsets.all(24),
                    child: CircularProgressIndicator(),
                  );
                }
                if (snapshot.hasError) {
                  return Center(
                    heightFactor: 1,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Text('Could not load models from the desktop.'),
                        TextButton(
                          onPressed: () => setState(() {
                            _models = widget.load();
                          }),
                          child: const Text('Retry'),
                        ),
                      ],
                    ),
                  );
                }
                final catalogue = snapshot.requireData;
                if (catalogue.models.isEmpty) {
                  return const Padding(
                    padding: EdgeInsets.all(16),
                    child: Text('No models available from this backend.'),
                  );
                }
                final selected =
                    _selected ??
                    catalogue.models
                        .where((model) => model.id == widget.currentModel)
                        .firstOrNull;
                final effort = _selected == null
                    ? selected?.resolveEffort(widget.currentReasoningEffort)
                    : _effort;
                final colors = Theme.of(context).colorScheme;
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Flexible(
                      child: ListView(
                        shrinkWrap: true,
                        padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                        children: [
                          if (catalogue.warning != null)
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Text(catalogue.warning!),
                            ),
                          for (final model in catalogue.models)
                            ModelOptionTile(
                              label: model.label,
                              id: model.id,
                              remaining: widget.quota?.modelRemaining(
                                model.id,
                                model.label,
                              ),
                              selected: model.id == selected?.id,
                              onTap: () => setState(() {
                                _selected = model;
                                _effort = model.resolveEffort(effort);
                              }),
                            ),
                        ],
                      ),
                    ),
                    if (selected != null &&
                        selected.reasoningEfforts.isNotEmpty) ...[
                      Divider(
                        height: 1,
                        indent: 16,
                        endIndent: 16,
                        color: colors.onSurface.withValues(alpha: .08),
                      ),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
                        child: ReasoningEffortPicker(
                          model: selected,
                          value: effort,
                          onChanged: (value) => setState(() {
                            _selected = selected;
                            _effort = value;
                          }),
                        ),
                      ),
                    ],
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                      child: SizedBox(
                        width: double.infinity,
                        height: 48,
                        child: FilledButton(
                          style: FilledButton.styleFrom(
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(14),
                            ),
                          ),
                          onPressed:
                              selected == null ||
                                  selected.id == widget.currentModel &&
                                      effort == widget.currentReasoningEffort
                              ? null
                              : () => Navigator.pop<SessionModelSelection>(
                                  context,
                                  (model: selected.id, reasoningEffort: effort),
                                ),
                          child: const Text('Apply'),
                        ),
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        ],
      ),
    ),
  );
}
