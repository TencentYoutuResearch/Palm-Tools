/// Shared iOS-inspired materials. Blur is clipped and reserved for fixed chrome;
/// scrolling cards use the same translucent material without a backdrop filter.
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
  });

  final Widget child;
  final double radius;
  final bool blur;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry margin;
  final bool floating;
  final bool subtle;

  /// A stronger floating surface for the conversation composer.
  final bool prominent;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final solid =
        MediaQuery.highContrastOf(context) ||
        MediaQuery.disableAnimationsOf(context);
    final content = DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: solid
              ? [colors.surface, colors.surface]
              : [
                  colors.surface.withValues(
                    alpha: !blur && floating
                        ? .95
                        : subtle
                        ? .38
                        : (prominent
                              ? (dark ? .88 : .94)
                              : (floating ? .72 : (dark ? .88 : .82))),
                  ),
                  colors.surface.withValues(
                    alpha: !blur && floating
                        ? .88
                        : subtle
                        ? .24
                        : (prominent
                              ? (dark ? .72 : .84)
                              : (floating ? .48 : (dark ? .68 : .58))),
                  ),
                ],
        ),
        border: Border.all(
          color: solid
              ? colors.outline
              : Colors.white.withValues(
                  alpha: subtle
                      ? (dark ? .08 : .38)
                      : (floating ? (dark ? .10 : .50) : (dark ? .10 : .38)),
                ),
          width: .7,
        ),
      ),
      child: Material(
        type: MaterialType.transparency,
        child: Padding(padding: padding, child: child),
      ),
    );
    // The shadow must sit outside the blur clip or it gets cut off entirely.
    final surface = DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        boxShadow: floating && !subtle && !solid
            ? [
                BoxShadow(
                  color: Colors.black.withValues(
                    alpha: prominent ? (dark ? .38 : .20) : (dark ? .20 : .10),
                  ),
                  blurRadius: prominent ? 32 : 20,
                  offset: Offset(0, prominent ? 8 : 5),
                ),
              ]
            : null,
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(radius),
        // Keep the same child hierarchy when accessibility settings change so
        // focused fields retain their state and platform input connection.
        child: !blur
            ? content
            : BackdropFilter(
                enabled: !solid,
                filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
                child: content,
              ),
      ),
    );
    return Padding(padding: margin, child: surface);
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
  });
  final Widget body;
  final PreferredSizeWidget? appBar;
  final bool? resizeToAvoidBottomInset;
  final Widget? background;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final highContrast = MediaQuery.highContrastOf(context);
    final motion = GlassMotion.of(context);
    final showOrbs =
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
                    colors.primary.withValues(alpha: .12),
                    theme.scaffoldBackgroundColor,
                  ),
                  theme.scaffoldBackgroundColor,
                  Color.alphaBlend(
                    colors.tertiary.withValues(alpha: .13),
                    theme.scaffoldBackgroundColor,
                  ),
                ],
              ),
      ),
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (showOrbs) _GlassOrbs(palette: motion!.palette),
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
                  icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 20),
                ),
              ),
            )
          : null,
      titleSpacing: canPop ? 4 : 16,
      title: title,
      titleTextStyle: Theme.of(context).textTheme.titleLarge?.copyWith(
        color: Theme.of(context).colorScheme.onSurface,
        fontSize: 20,
        fontWeight: FontWeight.w700,
        letterSpacing: -.4,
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
  const _GlassOrbs({required this.palette});

  final List<Color> palette;

  @override
  State<_GlassOrbs> createState() => _GlassOrbsState();
}

class _GlassOrbsState extends State<_GlassOrbs>
    with SingleTickerProviderStateMixin {
  late final _phase = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 32),
  )..repeat();

  @override
  void dispose() {
    _phase.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => IgnorePointer(
    child: RepaintBoundary(
      child: CustomPaint(painter: _OrbPainter(_phase, widget.palette)),
    ),
  );
}

class _OrbPainter extends CustomPainter {
  _OrbPainter(this.phase, this.palette) : super(repaint: phase);

  final Animation<double> phase;
  final List<Color> palette;

  @override
  void paint(Canvas canvas, Size size) {
    final radius = size.shortestSide * .62;
    for (var i = 0; i < palette.length; i++) {
      final angle =
          phase.value * 2 * math.pi + i * 2 * math.pi / palette.length;
      final center = Offset(
        size.width * (.5 + .36 * math.sin(angle)),
        size.height * (.5 + .35 * math.sin(2 * angle)),
      );
      final shader = RadialGradient(
        colors: [
          palette[i].withValues(alpha: .15),
          palette[i].withValues(alpha: 0),
        ],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
      canvas.drawCircle(center, radius, Paint()..shader = shader);
    }
  }

  @override
  bool shouldRepaint(_OrbPainter oldDelegate) => oldDelegate.palette != palette;
}
