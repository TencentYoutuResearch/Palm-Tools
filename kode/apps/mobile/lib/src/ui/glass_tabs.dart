import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../l10n/app_strings.dart';
import 'glass.dart';

/// Floating Apple-style glass pill dock that overlays the three top-level tabs
/// without placing an opaque Scaffold bar underneath them.
class GlassTabs extends StatelessWidget {
  const GlassTabs({super.key, required this.path, required this.child});

  final String path;
  final Widget child;

  /// Extra bottom scroll clearance for list views sitting behind the floating
  /// dock so the last card scrolls cleanly above the capsule.
  static double bottomClearance(BuildContext context) =>
      _GlassTabMetrics.of(context)?.clearance ?? 0;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final destinations = [
      (
        '/sessions',
        s.glassSessions,
        Icons.chat_bubble_outline_rounded,
        Icons.chat_bubble_rounded,
      ),
      (
        '/devices',
        s.glassRemote,
        Icons.devices_outlined,
        Icons.devices_rounded,
      ),
      (
        '/settings',
        s.glassSettings,
        Icons.settings_outlined,
        Icons.settings_rounded,
      ),
    ];
    final selected = destinations.indexWhere((item) => item.$1 == path);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final safeBottom = MediaQuery.viewPaddingOf(context).bottom;
    final showDock = selected >= 0;

    return _GlassTabMetrics(
      clearance: showDock ? 88 + safeBottom : 0,
      child: Stack(
        fit: StackFit.expand,
        children: [
          child,
          if (showDock)
            Positioned(
              left: 20,
              right: 20,
              bottom: safeBottom + 10,
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 420),
                  child: GlassSurface(
                    key: const ValueKey('glass-tab-dock'),
                    radius: 30,
                    blur: true,
                    floating: true,
                    prominent: true,
                    padding: const EdgeInsets.all(5),
                    child: Row(
                      children: [
                        for (final (index, item) in destinations.indexed)
                          Expanded(
                            child: _DockTabItem(
                              label: item.$2,
                              icon: selected == index ? item.$4 : item.$3,
                              selected: selected == index,
                              dark: dark,
                              primary: colors.primary,
                              muted: colors.onSurfaceVariant,
                              reduceMotion: reduceMotion,
                              onTap: () => context.go(item.$1),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _DockTabItem extends StatelessWidget {
  const _DockTabItem({
    required this.label,
    required this.icon,
    required this.selected,
    required this.dark,
    required this.primary,
    required this.muted,
    required this.reduceMotion,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final bool selected;
  final bool dark;
  final Color primary;
  final Color muted;
  final bool reduceMotion;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final ink = selected ? primary : muted;
    return Semantics(
      button: true,
      selected: selected,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: AnimatedContainer(
          duration: reduceMotion
              ? Duration.zero
              : const Duration(milliseconds: 200),
          curve: Curves.easeOutCubic,
          padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 6),
          decoration: BoxDecoration(
            color: selected
                ? primary.withValues(alpha: dark ? .20 : .13)
                : Colors.transparent,
            borderRadius: BorderRadius.circular(24),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 21, color: ink),
              const SizedBox(height: 3),
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 11,
                  height: 1.1,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                  color: ink,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _GlassTabMetrics extends InheritedWidget {
  const _GlassTabMetrics({required this.clearance, required super.child});

  final double clearance;

  static _GlassTabMetrics? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_GlassTabMetrics>();

  @override
  bool updateShouldNotify(_GlassTabMetrics oldWidget) =>
      clearance != oldWidget.clearance;
}
