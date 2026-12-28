/// Compact frosted-glass PA entry card placed above the Partners section
/// in the Sessions tab (Option B — soft-glow top card).
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart' show SessionImageRef;
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../sessions/synced_image.dart';

/// Signature PA avatar badge: renders the synced custom avatar image when set,
/// and falls back to the nebula-blue double-ring starburst vector icon.
class PaOrbBadge extends StatelessWidget {
  const PaOrbBadge({
    super.key,
    this.size = 36,
    this.radius = 11,
    this.avatarImage,
    this.retryToken,
  });

  final double size;
  final double radius;
  final SessionImageRef? avatarImage;
  final Object? retryToken;

  @override
  Widget build(BuildContext context) {
    final fallback = _PaStarburstIcon(size: size, radius: radius);
    if (avatarImage == null) return fallback;
    return SizedBox(
      width: size,
      height: size,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(radius),
        child: SyncedImage(
          imageRef: avatarImage!,
          fit: BoxFit.cover,
          retryToken: retryToken,
          fallback: (_) => fallback,
        ),
      ),
    );
  }
}

class _PaStarburstIcon extends StatelessWidget {
  const _PaStarburstIcon({required this.size, required this.radius});

  final double size;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            colors.primary.withValues(alpha: dark ? .22 : .13),
            colors.primary.withValues(alpha: dark ? .11 : .06),
          ],
        ),
        border: Border.all(
          color: colors.primary.withValues(alpha: dark ? .38 : .26),
          width: 0.9,
        ),
        boxShadow: [
          BoxShadow(
            color: colors.primary.withValues(alpha: dark ? .22 : .12),
            blurRadius: 8,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: CustomPaint(
        size: Size.square(size * 0.64),
        painter: _PaStarburstPainter(color: colors.primary),
      ),
    );
  }
}

class _PaStarburstPainter extends CustomPainter {
  const _PaStarburstPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final c = Offset(size.width / 2, size.height / 2);
    final r = size.shortestSide / 2;

    // Outer ring
    final outerPaint = Paint()
      ..color = color.withValues(alpha: .72)
      ..style = PaintingStyle.stroke
      ..strokeWidth = (r * 0.14).clamp(1.0, 1.8);
    canvas.drawCircle(c, r * 0.88, outerPaint);

    // Subtle inner ring
    final innerPaint = Paint()
      ..color = color.withValues(alpha: .32)
      ..style = PaintingStyle.stroke
      ..strokeWidth = (r * 0.10).clamp(0.75, 1.3);
    canvas.drawCircle(c, r * 0.56, innerPaint);

    // Four cardinal micro-ticks on the outer ring
    final tickPaint = Paint()
      ..color = color.withValues(alpha: .88)
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round
      ..strokeWidth = (r * 0.13).clamp(0.9, 1.6);
    final tickInner = r * 0.72;
    final tickOuter = r * 0.96;
    canvas.drawLine(
      Offset(c.dx, c.dy - tickOuter),
      Offset(c.dx, c.dy - tickInner),
      tickPaint,
    );
    canvas.drawLine(
      Offset(c.dx, c.dy + tickInner),
      Offset(c.dx, c.dy + tickOuter),
      tickPaint,
    );
    canvas.drawLine(
      Offset(c.dx - tickOuter, c.dy),
      Offset(c.dx - tickInner, c.dy),
      tickPaint,
    );
    canvas.drawLine(
      Offset(c.dx + tickInner, c.dy),
      Offset(c.dx + tickOuter, c.dy),
      tickPaint,
    );

    // Center 4-point starburst
    final starR = r * 0.48;
    final waist = r * 0.14;
    final star = Path()
      ..moveTo(c.dx, c.dy - starR)
      ..quadraticBezierTo(c.dx + waist * 0.6, c.dy - waist * 0.6, c.dx + starR, c.dy)
      ..quadraticBezierTo(c.dx + waist * 0.6, c.dy + waist * 0.6, c.dx, c.dy + starR)
      ..quadraticBezierTo(c.dx - waist * 0.6, c.dy + waist * 0.6, c.dx - starR, c.dy)
      ..quadraticBezierTo(c.dx - waist * 0.6, c.dy - waist * 0.6, c.dx, c.dy - starR)
      ..close();
    canvas.drawPath(star, Paint()..color = color);
  }

  @override
  bool shouldRepaint(_PaStarburstPainter oldDelegate) =>
      oldDelegate.color != color;
}

class PaEntryCard extends ConsumerWidget {
  const PaEntryCard({super.key, this.onTap});

  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    final paStateAsync = ref.watch(paStateProvider);
    final identity = ref.watch(paIdentityProvider);
    final botTaskPendingCount = ref.watch(botTasksPendingCountProvider);
    final memoryPendingCount = ref.watch(memoryPendingCountProvider);

    final stateResult = paStateAsync.valueOrNull;
    final stateData = stateResult?.data;
    final unsupported = stateResult?.unsupported == true;

    final paPendingCount = unsupported
        ? 0
        : (stateData?.pendingProposalsCount ?? 0);
    final totalPendingCount =
        paPendingCount + botTaskPendingCount + memoryPendingCount;
    final onlineCount = stateData?.onlineDeviceCount ?? 0;
    final isOnline =
        !unsupported &&
        (onlineCount > 0 || (stateData != null && stateData.devices.isEmpty));

    final String summaryLine;
    if (unsupported && totalPendingCount == 0) {
      summaryLine = s.paUnsupportedShort;
    } else if (totalPendingCount > 0) {
      summaryLine = s.paEntryStatusPending(
        identity.sopRulesCount,
        totalPendingCount,
      );
    } else {
      summaryLine = s.paEntryStatusReady(identity.sopRulesCount);
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GlassSurface(
        key: const ValueKey('pa-entry-card'),
        radius: 18,
        blur: false,
        borderColor: colors.primary.withValues(alpha: dark ? .30 : .22),
        child: InkWell(
          borderRadius: BorderRadius.circular(18),
          onTap: onTap ?? () => context.push('/pa'),
          child: DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: [
                  colors.primary.withValues(alpha: dark ? .13 : .08),
                  Colors.transparent,
                ],
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
              child: Row(
                children: [
                  PaOrbBadge(
                    size: 38,
                    radius: 12,
                    avatarImage: identity.avatarImage,
                    retryToken: identity.avatar,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                identity.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 15,
                                  fontWeight: FontWeight.w700,
                                  color: colors.onSurface,
                                  letterSpacing: -0.2,
                                ),
                              ),
                            ),
                            if (!unsupported) ...[
                              const SizedBox(width: 7),
                              Container(
                                width: 6,
                                height: 6,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: isOnline
                                      ? colors.primary
                                      : colors.primary.withValues(alpha: .40),
                                  boxShadow: isOnline
                                      ? [
                                          BoxShadow(
                                            color: colors.primary.withValues(
                                              alpha: .48,
                                            ),
                                            blurRadius: 6,
                                          ),
                                        ]
                                      : null,
                                ),
                              ),
                            ],
                          ],
                        ),
                        const SizedBox(height: 2),
                        Text(
                          summaryLine,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (totalPendingCount > 0) ...[
                    Container(
                      key: const ValueKey('pa-entry-pending-badge'),
                      constraints: const BoxConstraints(
                        minWidth: 22,
                        minHeight: 22,
                      ),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: colors.primary.withValues(
                          alpha: dark ? .24 : .14,
                        ),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        '$totalPendingCount',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                          color: colors.primary,
                        ),
                      ),
                    ),
                    const SizedBox(width: 4),
                  ],
                  Icon(
                    Icons.chevron_right_rounded,
                    size: 18,
                    color: colors.onSurfaceVariant,
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
