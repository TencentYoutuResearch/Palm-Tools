/// Compact frosted-glass PA entry card placed above the Partners section in
/// the Sessions tab (Scheme A).
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../l10n/app_strings.dart';
import '../../state/pa_providers.dart';
import '../glass.dart';

/// Signature PA gradient orb badge used in the entry card and cockpit.
class PaOrbBadge extends StatelessWidget {
  const PaOrbBadge({super.key, this.size = 32, this.radius = 10});

  final double size;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final second = HSLColor.fromColor(colors.primary)
        .withHue((HSLColor.fromColor(colors.primary).hue + 18) % 360)
        .withLightness(dark ? .68 : .56)
        .toColor();
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [colors.primary, second],
        ),
        boxShadow: [
          BoxShadow(
            color: colors.primary.withValues(alpha: dark ? .38 : .28),
            blurRadius: 10,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Text(
        'PA',
        style: TextStyle(
          fontSize: size * 0.38,
          fontWeight: FontWeight.w700,
          letterSpacing: -0.2,
          color: colors.onPrimary,
        ),
      ),
    );
  }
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
    final paProfileAsync = ref.watch(paProfileProvider);

    final stateResult = paStateAsync.valueOrNull;
    final stateData = stateResult?.data;
    final unsupported = stateResult?.unsupported == true;
    final activeThreads = paProfileAsync.valueOrNull?.data?.activeThreads ?? const [];

    final pendingCount = stateData?.pendingProposalsCount ?? 0;
    final onlineCount = stateData?.onlineDeviceCount ?? 0;

    final String summaryLine;
    if (unsupported) {
      summaryLine = s.paUnsupportedShort;
    } else if (activeThreads.isNotEmpty &&
        activeThreads.first.summary.trim().isNotEmpty) {
      summaryLine = activeThreads.first.summary.trim();
    } else if (onlineCount > 0) {
      summaryLine = s.paDevicesOnlineCount(onlineCount);
    } else {
      summaryLine = s.paEntryDefaultSubtitle;
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: GlassSurface(
        key: const ValueKey('pa-entry-card'),
        radius: 18,
        blur: true,
        borderColor: colors.primary.withValues(alpha: dark ? .30 : .24),
        child: InkWell(
          borderRadius: BorderRadius.circular(18),
          onTap: onTap ?? () => context.push('/pa'),
          child: DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: [
                  colors.primary.withValues(alpha: dark ? .14 : .08),
                  Colors.transparent,
                ],
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
              child: Row(
                children: [
                  const PaOrbBadge(size: 32, radius: 10),
                  const SizedBox(width: 11),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            Text(
                              s.paTitle,
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w700,
                                color: colors.onSurface,
                                letterSpacing: -0.2,
                              ),
                            ),
                            if (!unsupported && onlineCount > 0) ...[
                              const SizedBox(width: 7),
                              Container(
                                width: 6,
                                height: 6,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: colors.primary,
                                  boxShadow: [
                                    BoxShadow(
                                      color: colors.primary.withValues(
                                        alpha: .45,
                                      ),
                                      blurRadius: 6,
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 4),
                              Flexible(
                                child: Text(
                                  s.paDevicesOnlineCount(onlineCount),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    color: colors.onSurfaceVariant,
                                  ),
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
                  if (!unsupported && pendingCount > 0) ...[
                    Container(
                      key: const ValueKey('pa-entry-pending-badge'),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 3,
                      ),
                      decoration: BoxDecoration(
                        color: colors.primary,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        s.paPendingCount(pendingCount),
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          color: colors.onPrimary,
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
