/// Shared iOS-inspired glass materials, ambient Lissajous orb backdrop, and
/// Apple-style glass controls.
library;

import 'dart:math' as math;
import 'dart:ui';

import 'package:flutter/material.dart';

import 'appearance.dart';

class GlassSurface extends StatelessWidget {
  const GlassSurface({
    super.key,
    required this.child,
    this.radius = 22,
    this.blur = false,
    this.padding = EdgeInsets.zero,
    this.margin = EdgeInsets.zero,
    this.floating = false,
    this.subtle = false,
    this.prominent = false,
    this.tint,
    this.borderColor,
  });

  final Widget child;
  final double radius;
  final bool blur;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry margin;
  final bool floating;
  final bool subtle;

  /// A stronger floating surface for the conversation composer and dock.
  final bool prominent;

  /// Optional subtle tint override (e.g. gentle amber low-quota banner).
  final Color? tint;

  /// Optional hairline border color override.
  final Color? borderColor;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final solid =
        MediaQuery.highContrastOf(context) ||
        MediaQuery.disableAnimationsOf(context);

    final base = tint ?? colors.surface;
    final double topAlpha;
    final double bottomAlpha;
    if (solid) {
      topAlpha = 1;
      bottomAlpha = 1;
    } else if (tint != null) {
      topAlpha = dark ? .18 : .11;
      bottomAlpha = dark ? .12 : .07;
    } else if (prominent) {
      topAlpha = dark ? .82 : .88;
      bottomAlpha = dark ? .70 : .78;
    } else if (floating) {
      topAlpha = blur ? (dark ? .74 : .82) : (dark ? .86 : .90);
      bottomAlpha = blur ? (dark ? .58 : .68) : (dark ? .76 : .80);
    } else if (subtle) {
      topAlpha = dark ? .62 : .72;
      bottomAlpha = dark ? .48 : .58;
    } else {
      topAlpha = dark ? .74 : .82;
      bottomAlpha = dark ? .60 : .68;
    }

    final resolvedBorder = solid
        ? colors.outline
        : (borderColor ??
              (dark
                  ? Colors.white.withValues(
                      alpha: prominent
                          ? .14
                          : floating
                          ? .12
                          : .09,
                    )
                  : Colors.white.withValues(
                      alpha: prominent
                          ? .92
                          : floating
                          ? .88
                          : .80,
                    )));

    final content = DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            base.withValues(alpha: topAlpha),
            base.withValues(alpha: bottomAlpha),
          ],
        ),
        border: Border.all(
          color: resolvedBorder,
          width: dark ? .75 : 1.0,
        ),
      ),
      child: Material(
        type: MaterialType.transparency,
        child: Padding(padding: padding, child: child),
      ),
    );

    final List<BoxShadow>? shadows;
    if (solid || tint != null) {
      shadows = null;
    } else if (floating) {
      shadows = [
        BoxShadow(
          color: Colors.black.withValues(
            alpha: prominent ? (dark ? .44 : .11) : (dark ? .28 : .07),
          ),
          blurRadius: prominent ? 30 : 20,
          spreadRadius: prominent ? -2 : -1,
          offset: Offset(0, prominent ? 10 : 6),
        ),
        if (!dark)
          BoxShadow(
            color: colors.primary.withValues(alpha: prominent ? .06 : .03),
            blurRadius: 16,
            offset: const Offset(0, 2),
          ),
      ];
    } else {
      shadows = [
        BoxShadow(
          color: Colors.black.withValues(alpha: dark ? .22 : .045),
          blurRadius: dark ? 16 : 14,
          spreadRadius: -2,
          offset: const Offset(0, 4),
        ),
      ];
    }

    // The shadow must sit outside the blur clip or it gets cut off entirely.
    final surface = DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        boxShadow: shadows,
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(radius),
        // Keep the same child hierarchy when accessibility settings change so
        // focused fields retain their state and platform input connection.
        child: !blur
            ? content
            : BackdropFilter(
                enabled: !solid,
                filter: ImageFilter.blur(sigmaX: 22, sigmaY: 22),
                child: content,
              ),
      ),
    );
    return Padding(padding: margin, child: surface);
  }
}

/// Apple-style recessed glass segmented control with an animated floating thumb.
class GlassSegmentedControl<T> extends StatelessWidget {
  const GlassSegmentedControl({
    super.key,
    required this.segments,
    required this.selected,
    required this.onChanged,
  });

  final List<({T value, String label, Key? key})> segments;
  final T selected;
  final ValueChanged<T> onChanged;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final trackColor = dark
        ? Colors.white.withValues(alpha: .06)
        : colors.onSurface.withValues(alpha: .05);
    final thumbColor = dark
        ? Colors.white.withValues(alpha: .14)
        : Colors.white.withValues(alpha: .94);
    final reduceMotion = MediaQuery.disableAnimationsOf(context);

    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: trackColor,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: dark
              ? Colors.white.withValues(alpha: .06)
              : Colors.black.withValues(alpha: .04),
          width: .6,
        ),
      ),
      child: Row(
        children: [
          for (final segment in segments)
            Expanded(
              child: Semantics(
                button: true,
                selected: segment.value == selected,
                child: GestureDetector(
                  key: segment.key,
                  behavior: HitTestBehavior.opaque,
                  onTap: () {
                    if (segment.value != selected) onChanged(segment.value);
                  },
                  child: AnimatedContainer(
                    duration: reduceMotion
                        ? Duration.zero
                        : const Duration(milliseconds: 180),
                    curve: Curves.easeOutCubic,
                    padding: EdgeInsets.symmetric(
                      horizontal: segments.length >= 4 ? 4 : 8,
                      vertical: 8,
                    ),
                    decoration: BoxDecoration(
                      color: segment.value == selected
                          ? thumbColor
                          : Colors.transparent,
                      borderRadius: BorderRadius.circular(11),
                      border: segment.value == selected
                          ? Border.all(
                              color: dark
                                  ? Colors.white.withValues(alpha: .10)
                                  : Colors.black.withValues(alpha: .05),
                              width: .5,
                            )
                          : null,
                      boxShadow: segment.value == selected && !dark
                          ? [
                              BoxShadow(
                                color: Colors.black.withValues(alpha: .07),
                                blurRadius: 8,
                                offset: const Offset(0, 2),
                              ),
                            ]
                          : null,
                    ),
                    child: FittedBox(
                      fit: BoxFit.scaleDown,
                      child: Text(
                        segment.label,
                        maxLines: 1,
                        softWrap: false,
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: segments.length >= 4 ? 12.5 : 13,
                          fontWeight: segment.value == selected
                              ? FontWeight.w600
                              : FontWeight.w500,
                          color: segment.value == selected
                              ? colors.onSurface
                              : colors.onSurfaceVariant,
                        ),
                      ),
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

/// Owns one backdrop per route; keyboard/safe-area behavior stays with Scaffold.
class GlassScaffold extends StatelessWidget {
  const GlassScaffold({
    super.key,
    required this.body,
    this.appBar,
    this.resizeToAvoidBottomInset,
    this.background,
    this.suppressOrbs = false,
  });
  final Widget body;
  final PreferredSizeWidget? appBar;
  final bool? resizeToAvoidBottomInset;
  final Widget? background;
  final bool suppressOrbs;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final highContrast = MediaQuery.highContrastOf(context);
    final motion = GlassMotion.of(context);
    final showOrbs =
        !suppressOrbs &&
        motion?.enabled == true &&
        !highContrast &&
        !MediaQuery.disableAnimationsOf(context);
    final scaffold = Scaffold(
      backgroundColor: Colors.transparent,
      resizeToAvoidBottomInset: resizeToAvoidBottomInset,
      appBar: appBar,
      body: body,
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: theme.scaffoldBackgroundColor,
        gradient: highContrast
            ? null
            : LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                stops: const [0, .48, 1],
                colors: [
                  Color.alphaBlend(
                    colors.primary.withValues(alpha: dark ? .14 : .09),
                    theme.scaffoldBackgroundColor,
                  ),
                  theme.scaffoldBackgroundColor,
                  Color.alphaBlend(
                    colors.tertiary.withValues(alpha: dark ? .11 : .07),
                    theme.scaffoldBackgroundColor,
                  ),
                ],
              ),
      ),
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (showOrbs) _GlassOrbs(palette: motion!.palette, dark: dark),
          ?background,
          scaffold,
        ],
      ),
    );
  }
}

class GlassNavigationBackground extends StatelessWidget {
  const GlassNavigationBackground({super.key});
  @override
  Widget build(BuildContext context) => const GlassSurface(
    radius: 0,
    blur: true,
    subtle: true,
    child: SizedBox.expand(),
  );
}

/// Quiet shared navigation: unboxed title and a single action capsule.
class GlassAppBar extends StatelessWidget implements PreferredSizeWidget {
  const GlassAppBar({
    super.key,
    required this.title,
    this.actions = const [],
    this.showBackButton = true,
  });
  final Widget title;
  final List<Widget> actions;
  final bool showBackButton;
  @override
  Size get preferredSize => const Size.fromHeight(64);
  @override
  Widget build(BuildContext context) {
    final canPop = showBackButton && (ModalRoute.of(context)?.canPop ?? false);
    return AppBar(
      toolbarHeight: 64,
      backgroundColor: Colors.transparent,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      automaticallyImplyLeading: false,
      leadingWidth: canPop ? 60 : null,
      leading: canPop
          ? Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
              child: GlassSurface(
                radius: 28,
                blur: true,
                floating: true,
                subtle: true,
                child: IconButton(
                  tooltip: MaterialLocalizations.of(context).backButtonTooltip,
                  onPressed: () => Navigator.of(context).maybePop(),
                  icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 18),
                ),
              ),
            )
          : null,
      titleSpacing: canPop ? 4 : 16,
      title: title,
      titleTextStyle: Theme.of(context).textTheme.titleLarge?.copyWith(
        color: Theme.of(context).colorScheme.onSurface,
        fontSize: 22,
        fontWeight: FontWeight.w700,
        letterSpacing: -.5,
      ),
      actions: actions.isEmpty
          ? null
          : [
              Padding(
                padding: const EdgeInsets.fromLTRB(8, 10, 12, 10),
                child: GlassSurface(
                  radius: 28,
                  blur: true,
                  floating: true,
                  subtle: true,
                  child: Row(mainAxisSize: MainAxisSize.min, children: actions),
                ),
              ),
            ],
    );
  }
}

class _GlassOrbs extends StatefulWidget {
  const _GlassOrbs({required this.palette, required this.dark});

  final List<Color> palette;
  final bool dark;

  @override
  State<_GlassOrbs> createState() => _GlassOrbsState();
}

class _GlassOrbsState extends State<_GlassOrbs>
    with SingleTickerProviderStateMixin {
  late final _phase = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 30),
  )..repeat();

  @override
  void dispose() {
    _phase.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => IgnorePointer(
    child: RepaintBoundary(
      child: CustomPaint(
        painter: _OrbPainter(_phase, widget.palette, dark: widget.dark),
      ),
    ),
  );
}

class _OrbPainter extends CustomPainter {
  _OrbPainter(this.phase, this.palette, {required this.dark})
    : super(repaint: phase);

  final Animation<double> phase;
  final List<Color> palette;
  final bool dark;

  @override
  void paint(Canvas canvas, Size size) {
    if (palette.isEmpty) return;
    final baseRadius = size.shortestSide * .68;
    // Four slow Lissajous-curve ambient orbs spanning top-left, mid-right,
    // bottom-left, and upper-center so translucent glass cards catch soft light.
    const configs = [
      (fx: 1.0, fy: 2.0, ox: .28, oy: .18, ax: .26, ay: .16, scale: 1.05, p: .0),
      (fx: 2.0, fy: 1.0, ox: .78, oy: .42, ax: .22, ay: .24, scale: .92, p: 1.6),
      (fx: 1.0, fy: 1.0, ox: .26, oy: .80, ax: .24, ay: .15, scale: 1.0, p: 3.1),
      (fx: 2.0, fy: 3.0, ox: .68, oy: .84, ax: .20, ay: .12, scale: .78, p: 4.5),
    ];
    final peakAlpha = dark ? .23 : .20;
    for (var i = 0; i < configs.length; i++) {
      final c = configs[i];
      final color = palette[i % palette.length];
      final t = phase.value * 2 * math.pi + c.p;
      final center = Offset(
        size.width * (c.ox + c.ax * math.sin(c.fx * t)),
        size.height * (c.oy + c.ay * math.sin(c.fy * t)),
      );
      final radius = baseRadius * c.scale;
      final shader = RadialGradient(
        stops: const [0, .55, 1],
        colors: [
          color.withValues(alpha: peakAlpha),
          color.withValues(alpha: peakAlpha * .38),
          color.withValues(alpha: 0),
        ],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
      canvas.drawCircle(center, radius, Paint()..shader = shader);
    }
  }

  @override
  bool shouldRepaint(_OrbPainter oldDelegate) =>
      oldDelegate.palette != palette || oldDelegate.dark != dark;
}
