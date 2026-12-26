import 'package:flutter/material.dart';

class ModelOptionTile extends StatelessWidget {
  const ModelOptionTile({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
    this.id,
    this.remaining,
  });

  final String label;
  final String? id;
  final double? remaining;
  final bool selected;
  final VoidCallback onTap;

  static String _normalize(String text) =>
      text.toLowerCase().replaceAll(RegExp(r'[-_\s]+'), '');

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(13),
      side: BorderSide(
        color: selected
            ? colors.primary.withValues(alpha: dark ? .42 : .35)
            : Colors.transparent,
      ),
    );
    final subtitle = id;
    return Material(
      color: selected
          ? colors.primary.withValues(alpha: dark ? .12 : .09)
          : Colors.transparent,
      shape: shape,
      clipBehavior: Clip.antiAlias,
      child: Semantics(
        selected: selected,
        child: ListTile(
          dense: true,
          minTileHeight: 48,
          minVerticalPadding: 8,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: colors.onSurface.withValues(alpha: selected ? 1 : .86),
              fontSize: 14,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
            ),
          ),
          subtitle:
              subtitle == null || _normalize(label) == _normalize(subtitle)
              ? null
              : Text(
                  subtitle,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (remaining case final percent?)
                Text(
                  '${percent.toStringAsFixed(0)}%',
                  style: TextStyle(
                    color: percent == 0
                        ? colors.error
                        : colors.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              if (remaining != null && selected) const SizedBox(width: 6),
              if (selected)
                Icon(Icons.check_rounded, color: colors.primary, size: 20),
            ],
          ),
          onTap: onTap,
        ),
      ),
    );
  }
}
