import 'dart:math' as math;
import 'dart:ui';

import 'package:flutter/material.dart';

/// One selectable choice inside a [GlassPicker].
class GlassPickerOption<T> {
  const GlassPickerOption({
    required this.value,
    required this.label,
    this.subtitle,
  });

  final T value;
  final String label;
  final String? subtitle;
}

/// Apple-style translucent glass pill trigger that opens a frosted glass
/// popover menu (`BackdropFilter(blur 24)` + rounded corners + hairline border
/// + accent selection glow and checkmark), matching both light and dark glass
/// themes without falling back to opaque Material dropdown boxes.
class GlassPicker<T> extends StatelessWidget {
  const GlassPicker({
    super.key,
    required this.value,
    required this.options,
    required this.onSelected,
    this.tooltip,
    this.menuKey = const ValueKey('glass-picker-menu'),
  });

  final T value;
  final List<GlassPickerOption<T>> options;
  final ValueChanged<T> onSelected;
  final String? tooltip;
  final Key? menuKey;

  static const _pillPadding = EdgeInsets.fromLTRB(13, 7, 9, 7);
  static const _labelGap = 5.0;
  static const _iconSize = 17.0;

  /// Measures the pill width for [label] at the current text scale so rows can
  /// wrap the picker below their title on narrow screens or large font sizes.
  static double widthOf(BuildContext context, String label) {
    final painter = TextPainter(
      text: TextSpan(text: label, style: _labelStyle(context)),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
      maxLines: 1,
    )..layout();
    final width =
        painter.width + _pillPadding.horizontal + _labelGap + _iconSize + 2;
    painter.dispose();
    return width;
  }

  static TextStyle _labelStyle(BuildContext context) =>
      DefaultTextStyle.of(context).style.merge(
        TextStyle(
          fontSize: 13.5,
          fontWeight: FontWeight.w600,
          color: Theme.of(context).colorScheme.onSurface,
        ),
      );

  String get _currentLabel {
    for (final option in options) {
      if (option.value == value) return option.label;
    }
    return options.isNotEmpty ? options.first.label : '';
  }

  Future<void> _openMenu(BuildContext context) async {
    final renderBox = context.findRenderObject() as RenderBox?;
    if (renderBox == null || !renderBox.hasSize) return;
    final overlay =
        Overlay.maybeOf(context)?.context.findRenderObject() as RenderBox?;
    final origin = renderBox.localToGlobal(Offset.zero, ancestor: overlay);
    final anchorRect = origin & renderBox.size;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final dark = Theme.of(context).colorScheme.brightness == Brightness.dark;

    final chosen = await showGeneralDialog<T>(
      context: context,
      barrierDismissible: true,
      barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
      barrierColor: Colors.black.withValues(alpha: dark ? .24 : .08),
      transitionDuration: reduceMotion
          ? Duration.zero
          : const Duration(milliseconds: 165),
      pageBuilder: (dialogContext, _, _) => _GlassPickerPopover<T>(
        menuKey: menuKey,
        anchorRect: anchorRect,
        selected: value,
        options: options,
      ),
      transitionBuilder: (dialogContext, animation, _, child) {
        if (reduceMotion) return child;
        final curved = CurvedAnimation(
          parent: animation,
          curve: Curves.easeOutCubic,
          reverseCurve: Curves.easeInCubic,
        );
        return FadeTransition(
          opacity: curved,
          child: ScaleTransition(
            scale: Tween<double>(begin: 0.95, end: 1.0).animate(curved),
            child: child,
          ),
        );
      },
    );

    if (chosen != null) {
      onSelected(chosen);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final solid =
        MediaQuery.highContrastOf(context) ||
        MediaQuery.disableAnimationsOf(context);
    final label = _currentLabel;

    final pill = Material(
      type: MaterialType.transparency,
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: () => _openMenu(context),
        child: Container(
          padding: _pillPadding,
          decoration: BoxDecoration(
            color: solid
                ? colors.surfaceContainerHighest
                : (dark
                      ? Colors.white.withValues(alpha: .075)
                      : colors.onSurface.withValues(alpha: .048)),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: solid
                  ? colors.outline
                  : (dark
                        ? Colors.white.withValues(alpha: .14)
                        : colors.outlineVariant.withValues(alpha: .55)),
              width: dark ? .75 : 1.0,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _labelStyle(context),
                ),
              ),
              const SizedBox(width: _labelGap),
              Icon(
                Icons.unfold_more_rounded,
                size: _iconSize,
                color: colors.onSurfaceVariant,
              ),
            ],
          ),
        ),
      ),
    );

    return Semantics(
      button: true,
      label: tooltip,
      value: label,
      child: tooltip == null ? pill : Tooltip(message: tooltip!, child: pill),
    );
  }
}

class _GlassPickerPopover<T> extends StatelessWidget {
  const _GlassPickerPopover({
    required this.menuKey,
    required this.anchorRect,
    required this.selected,
    required this.options,
  });

  final Key? menuKey;
  final Rect anchorRect;
  final T selected;
  final List<GlassPickerOption<T>> options;

  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final screen = media.size;
    final safeTop = media.viewPadding.top + 12;
    final safeBottom = media.viewPadding.bottom + 16;
    const edgeMargin = 16.0;
    const gap = 8.0;

    final menuWidth = math.min(
      math.max(204.0, anchorRect.width + 44.0),
      math.max(160.0, screen.width - edgeMargin * 2),
    );
    final rawLeft = anchorRect.right - menuWidth;
    final left = rawLeft
        .clamp(
          edgeMargin,
          math.max(edgeMargin, screen.width - edgeMargin - menuWidth),
        )
        .toDouble();

    final estimatedHeight = options.length * 48.0 + 16.0;
    final spaceBelow = screen.height - safeBottom - (anchorRect.bottom + gap);
    final openBelow =
        spaceBelow >= estimatedHeight || spaceBelow >= anchorRect.top - safeTop;
    final maxHeight = math.max(
      120.0,
      openBelow
          ? (screen.height - safeBottom - (anchorRect.bottom + gap))
          : (anchorRect.top - gap - safeTop),
    );
    final top = openBelow
        ? (anchorRect.bottom + gap)
        : math.max(
            safeTop,
            anchorRect.top - gap - math.min(estimatedHeight, maxHeight),
          );

    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final solid =
        MediaQuery.highContrastOf(context) ||
        MediaQuery.disableAnimationsOf(context);

    final borderColor = solid
        ? colors.outline
        : (dark
              ? Colors.white.withValues(alpha: .16)
              : Colors.white.withValues(alpha: .94));

    final menuContent = DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(20),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: solid
              ? [colors.surface, colors.surface]
              : dark
              ? [
                  colors.surface.withValues(alpha: .84),
                  colors.surface.withValues(alpha: .72),
                ]
              : [
                  colors.surface.withValues(alpha: .90),
                  colors.surface.withValues(alpha: .80),
                ],
        ),
        border: Border.all(color: borderColor, width: dark ? .8 : 1.0),
      ),
      child: Material(
        type: MaterialType.transparency,
        child: ConstrainedBox(
          constraints: BoxConstraints(
            minWidth: menuWidth,
            maxWidth: menuWidth,
            maxHeight: maxHeight,
          ),
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(6),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (var i = 0; i < options.length; i++) ...[
                  if (i > 0) const SizedBox(height: 2),
                  _GlassPickerRow<T>(
                    option: options[i],
                    selected: options[i].value == selected,
                    dark: dark,
                    onTap: () => Navigator.of(context).pop(options[i].value),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );

    return Stack(
      children: [
        Positioned(
          left: left,
          top: top,
          child: DecoratedBox(
            key: menuKey,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(20),
              boxShadow: solid
                  ? null
                  : [
                      BoxShadow(
                        color: Colors.black.withValues(
                          alpha: dark ? .46 : .12,
                        ),
                        blurRadius: dark ? 32 : 24,
                        spreadRadius: -2,
                        offset: Offset(0, dark ? 12 : 8),
                      ),
                      if (!dark)
                        BoxShadow(
                          color: colors.primary.withValues(alpha: .06),
                          blurRadius: 16,
                          offset: const Offset(0, 2),
                        ),
                    ],
            ),
            child: RepaintBoundary(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(20),
                child: BackdropFilter(
                  enabled: !solid,
                  filter: ImageFilter.blur(sigmaX: 14, sigmaY: 14),
                  child: menuContent,
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _GlassPickerRow<T> extends StatelessWidget {
  const _GlassPickerRow({
    required this.option,
    required this.selected,
    required this.dark,
    required this.onTap,
  });

  final GlassPickerOption<T> option;
  final bool selected;
  final bool dark;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Semantics(
      button: true,
      selected: selected,
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          decoration: BoxDecoration(
            color: selected
                ? colors.primary.withValues(alpha: dark ? .20 : .13)
                : Colors.transparent,
            borderRadius: BorderRadius.circular(14),
            border: selected
                ? Border.all(
                    color: colors.primary.withValues(alpha: dark ? .34 : .22),
                    width: .75,
                  )
                : null,
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      option.label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: selected
                            ? FontWeight.w600
                            : FontWeight.w500,
                        color: colors.onSurface,
                      ),
                    ),
                    if (option.subtitle case final subtitle?) ...[
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 10),
              SizedBox(
                width: 18,
                child: selected
                    ? Icon(Icons.check_rounded, size: 18, color: colors.primary)
                    : null,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
