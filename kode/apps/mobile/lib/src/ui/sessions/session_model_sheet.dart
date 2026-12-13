import 'package:flutter/material.dart';

import '../../protocol/session_setup.dart';
import 'reasoning_effort_picker.dart';

typedef SessionModelSelection = ({String model, String? reasoningEffort});

/// Choose a model and its reasoning effort without changing the draft.
class SessionModelSheet extends StatefulWidget {
  const SessionModelSheet({
    super.key,
    required this.currentModel,
    this.currentReasoningEffort,
    required this.load,
  });
  final String currentModel;
  final String? currentReasoningEffort;
  final Future<ModelCatalogue> Function() load;

  @override
  State<SessionModelSheet> createState() => _SessionModelSheetState();
}

class _SessionModelSheetState extends State<SessionModelSheet> {
  late Future<ModelCatalogue> _models = widget.load();
  ModelOption? _selected;
  String? _effort;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: SizedBox(
      height: MediaQuery.sizeOf(context).height * .65,
      child: Column(
        children: [
          ListTile(
            title: Text('Model', style: Theme.of(context).textTheme.titleLarge),
            trailing: IconButton(
              tooltip: 'Close',
              onPressed: () => Navigator.pop(context),
              icon: const Icon(Icons.close),
            ),
          ),
          Expanded(
            child: FutureBuilder<ModelCatalogue>(
              future: _models,
              builder: (context, snapshot) {
                if (snapshot.connectionState != ConnectionState.done) {
                  return const Center(child: CircularProgressIndicator());
                }
                if (snapshot.hasError) {
                  return Center(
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
                  return const Center(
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
                return Column(
                  children: [
                    Expanded(
                      child: ListView(
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        children: [
                          if (catalogue.warning != null)
                            Padding(
                              padding: const EdgeInsets.all(12),
                              child: Text(catalogue.warning!),
                            ),
                          for (final model in catalogue.models)
                            ListTile(
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(16),
                              ),
                              leading: model.reasoningEfforts.isEmpty
                                  ? null
                                  : const Tooltip(
                                      message: 'Adjustable reasoning effort',
                                      child: Icon(Icons.tune_rounded, size: 18),
                                    ),
                              title: Text(model.label),
                              subtitle: model.label == model.id
                                  ? null
                                  : Text(model.id),
                              selected: model.id == selected?.id,
                              selectedTileColor: Theme.of(
                                context,
                              ).colorScheme.secondaryContainer,
                              trailing: model.id == selected?.id
                                  ? const Icon(Icons.check)
                                  : null,
                              onTap: () => setState(() {
                                _selected = model;
                                _effort = model.resolveEffort(effort);
                              }),
                            ),
                        ],
                      ),
                    ),
                    if (selected != null &&
                        selected.reasoningEfforts.isNotEmpty)
                      Flexible(
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                          child: ReasoningEffortPicker(
                            model: selected,
                            value: effort,
                            onChanged: (value) => setState(() {
                              _selected = selected;
                              _effort = value;
                            }),
                          ),
                        ),
                      ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                      child: SizedBox(
                        width: double.infinity,
                        child: FilledButton(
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
