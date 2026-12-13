import 'package:flutter/material.dart';

import '../../protocol/session_setup.dart';
import '../glass.dart';

class ReasoningEffortPicker extends StatelessWidget {
  const ReasoningEffortPicker({
    super.key,
    required this.model,
    required this.value,
    required this.onChanged,
  });

  final ModelOption model;
  final String? value;
  final ValueChanged<String>? onChanged;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final description = model.effort(value)?.description;
    return GlassSurface(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      radius: 18,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Reasoning effort', style: theme.textTheme.titleSmall),
          if (description != null && description.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                description,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 6,
            children: [
              for (final option in model.reasoningEfforts)
                ChoiceChip(
                  label: Text(option.label),
                  selected: value == option.id,
                  showCheckmark: false,
                  shape: const StadiumBorder(),
                  onSelected: onChanged == null
                      ? null
                      : (selected) {
                          if (selected) onChanged!(option.id);
                        },
                ),
            ],
          ),
        ],
      ),
    );
  }
}
