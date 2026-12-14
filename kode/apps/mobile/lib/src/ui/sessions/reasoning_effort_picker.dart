import 'package:flutter/material.dart';

import '../../protocol/session_setup.dart';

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
    final colors = Theme.of(context).colorScheme;
    final description = model.effort(value)?.description;
    final options = model.reasoningEfforts;
    if (options.isEmpty) return const SizedBox.shrink();
    final segmented = options.length <= 4;
    final columns = segmented ? options.length : 3;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Flexible(
              child: Text(
                'Reasoning effort',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: colors.onSurface,
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            if (description != null && description.isNotEmpty) ...[
              const SizedBox(width: 8),
              Expanded(
                child: Tooltip(
                  message: description,
                  excludeFromSemantics: true,
                  child: Text(
                    description,
                    textAlign: TextAlign.end,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: colors.onSurface.withValues(alpha: .58),
                      fontSize: 12,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
        const SizedBox(height: 8),
        Container(
          padding: segmented ? const EdgeInsets.all(3) : EdgeInsets.zero,
          decoration: segmented
              ? BoxDecoration(
                  color: colors.onSurface.withValues(alpha: .04),
                  borderRadius: BorderRadius.circular(13),
                )
              : null,
          child: Column(
            spacing: 8,
            children: [
              for (var start = 0; start < options.length; start += columns)
                Row(
                  spacing: segmented ? 3 : 8,
                  children: [
                    for (final option in options.skip(start).take(columns))
                      Expanded(
                        child: _EffortButton(
                          option: option,
                          selected: value == option.id,
                          onTap: onChanged == null
                              ? null
                              : () => onChanged!(option.id),
                        ),
                      ),
                  ],
                ),
            ],
          ),
        ),
      ],
    );
  }
}

class _EffortButton extends StatelessWidget {
  const _EffortButton({
    required this.option,
    required this.selected,
    required this.onTap,
  });

  final ReasoningEffortOption option;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return Semantics(
      button: true,
      selected: selected,
      child: Material(
        color: selected
            ? colors.primary.withValues(alpha: dark ? .16 : .12)
            : colors.onSurface.withValues(alpha: dark ? .04 : .03),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(10),
          side: BorderSide(
            color: selected
                ? colors.primary.withValues(alpha: dark ? .55 : .45)
                : colors.onSurface.withValues(alpha: dark ? .09 : .10),
          ),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: SizedBox(
            height: 38,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 5),
              child: Center(
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    option.label,
                    maxLines: 1,
                    style: TextStyle(
                      fontSize: 13,
                      color: colors.onSurface.withValues(
                        alpha: selected ? 1 : .72,
                      ),
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
