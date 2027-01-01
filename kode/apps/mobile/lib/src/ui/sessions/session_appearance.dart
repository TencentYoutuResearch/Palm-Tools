import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../pa/pa_entry_card.dart';
import 'backend_identity.dart';
import 'session_status.dart';
import 'synced_image.dart';

/// Shared banner presets mirroring desktop DSH & Kode GUI `BOT_BANNER_PRESETS`.
const Map<String, List<Color>> _bannerPresets = {
  'blurple': [Color(0xFF4F46E5), Color(0xFF7C3AED), Color(0xFF312E81)],
  'aurora': [Color(0xFF10B981), Color(0xFF14B8A6), Color(0xFF38BDF8)],
  'cyber': [Color(0xFFEC4899), Color(0xFF8B5CF6), Color(0xFF22D3EE)],
  'sunset': [Color(0xFFF97316), Color(0xFFF43F5E), Color(0xFFA855F7)],
  'forest': [Color(0xFF065F46), Color(0xFF10B981), Color(0xFF047857)],
  'sakura': [Color(0xFFF472B6), Color(0xFFFB7185), Color(0xFFC084FC)],
  'ocean': [Color(0xFF2563EB), Color(0xFF0EA5E9), Color(0xFF06B6D4)],
  'amber': [Color(0xFFF59E0B), Color(0xFFEA580C), Color(0xFFD97706)],
  // Legacy preset aliases kept for backward compatibility
  'ember': [Color(0xFFC2410C), Color(0xFFE11D48), Color(0xFF7C2D12)],
  'slate': [Color(0xFF1E293B), Color(0xFF475569), Color(0xFF0F172A)],
  'plum': [Color(0xFF6D28D9), Color(0xFFDB2777), Color(0xFF4C1D95)],
  'mint': [Color(0xFF0F766E), Color(0xFF22C55E), Color(0xFF115E59)],
  'rose': [Color(0xFFBE185D), Color(0xFFF43F5E), Color(0xFF881337)],
};

/// Parses a bot `banner` specification (`preset:<id>` or `color:#rrggbb`)
/// into a Flutter [LinearGradient], or `null` when `none` / unset.
LinearGradient? resolveBannerGradient(String? banner) {
  final raw = banner?.trim() ?? '';
  if (raw.isEmpty || raw == 'none' || raw == 'auto') return null;
  if (raw.startsWith('preset:')) {
    final colors = _bannerPresets[raw.substring(7)];
    if (colors != null) {
      return LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: colors,
      );
    }
  }
  if (raw.startsWith('color:')) {
    final hex = raw.substring(6).trim();
    if (RegExp(r'^#[0-9a-fA-F]{6}$').hasMatch(hex)) {
      final value = int.parse(hex.substring(1), radix: 16);
      final base = Color(0xFF000000 | value);
      return LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [base, base.withValues(alpha: 0.78)],
      );
    }
  }
  return null;
}

/// Renders a session or bot avatar synced from desktop (`avatarImage`),
/// falling back to the bot roster avatar when a bot session omits one, and
/// gracefully falling back to [BackendStatusAvatar] when unset or loading.
class SessionStatusAvatar extends ConsumerWidget {
  final SessionDto? session;
  final String backendKey;

  /// One shared semantic state; the fallback avatar and the synced-image badge
  /// both render its dot, color and copy.
  final SessionActivity activity;
  final double size;
  final SessionImageRef? avatarImage;
  final String? partnerName;

  const SessionStatusAvatar({
    super.key,
    this.session,
    required this.backendKey,
    required this.activity,
    this.size = 38,
    this.avatarImage,
    this.partnerName,
  });

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final isPaSession = session?.paMain == true;
    final colors = Theme.of(context).colorScheme;
    final strings = AppStrings.of(context);
    final badgeSize = (size * 0.30).clamp(9.0, 12.0);
    if (isPaSession) {
      final paIdentity = ref.watch(paIdentityProvider);
      final paAvatarImage =
          paIdentity.avatarImage ?? avatarImage ?? session?.avatarImage;
      return Semantics(
        label: activity.semantics(strings),
        child: Tooltip(
          message: activity.label(strings),
          child: ExcludeSemantics(
            child: SizedBox(
              width: size,
              height: size,
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  Positioned.fill(
                    child: PaOrbBadge(
                      size: size,
                      radius: size * .32,
                      avatarImage: paAvatarImage,
                      retryToken: paIdentity.avatar,
                    ),
                  ),
                  if (activity.hasStatusDot)
                    Positioned(
                      right: -1.5,
                      bottom: -1.5,
                      child: SessionStatusDot(
                        activity: activity,
                        size: badgeSize,
                        borderColor: colors.surface,
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      );
    }
    final botId = session?.botId?.trim();
    final botImages =
        (avatarImage == null &&
            session?.avatarImage == null &&
            botId != null &&
            botId.isNotEmpty)
        ? ref.watch(botAvatarImagesProvider)
        : null;
    final avatarRef = avatarImage ?? session?.avatarImage ?? botImages?[botId];
    final name = partnerName;
    if (avatarRef == null && name == null) {
      return BackendStatusAvatar(
        backendKey: backendKey,
        activity: activity,
        size: size,
      );
    }

    final radius = BorderRadius.circular(size * (name == null ? .32 : .5));
    final fallback = name == null || name.isEmpty
        ? BackendAvatar(backendKey: backendKey, size: size)
        : CircleAvatar(
            backgroundColor: colors.primaryContainer,
            foregroundColor: colors.onPrimaryContainer,
            child: Text(
              String.fromCharCode(name.runes.first).toUpperCase(),
              style: TextStyle(
                fontSize: size * .38,
                fontWeight: FontWeight.w600,
              ),
            ),
          );

    return Semantics(
      label: activity.semantics(strings),
      child: Tooltip(
        message: activity.label(strings),
        child: ExcludeSemantics(
          child: SizedBox(
            width: size,
            height: size,
            child: Stack(
              clipBehavior: Clip.none,
              children: [
                Positioned.fill(
                  child: ClipRRect(
                    borderRadius: radius,
                    child: avatarRef == null
                        ? fallback
                        : SyncedImage(
                            imageRef: avatarRef,
                            fit: BoxFit.cover,
                            fallback: (_) => fallback,
                          ),
                  ),
                ),
                if (activity.hasStatusDot)
                  Positioned(
                    right: -1.5,
                    bottom: -1.5,
                    child: SessionStatusDot(
                      activity: activity,
                      size: badgeSize,
                      borderColor: colors.surface,
                      borderWidth: 1.8,
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Atmospheric background layer for [SessionDetailScreen] or bot cards,
/// rendering synced desktop `backgroundImage` / `bannerImage` or `banner`
/// gradient with an adaptive legibility scrim.
class SessionBackgroundLayer extends StatelessWidget {
  final SessionDto? session;
  final bool compact;

  const SessionBackgroundLayer({
    super.key,
    required this.session,
    this.compact = false,
  });

  @override
  Widget build(BuildContext context) {
    final s = session;
    if (s == null) return const SizedBox.shrink();
    final imageRef = compact
        ? (s.bannerImage ?? s.backgroundImage)
        : (s.backgroundImage ?? s.bannerImage);
    final gradient = resolveBannerGradient(s.banner);
    if (imageRef == null && gradient == null) return const SizedBox.shrink();

    final theme = Theme.of(context);
    final dark = theme.brightness == Brightness.dark;
    final highContrast = MediaQuery.highContrastOf(context);
    if (highContrast) return const SizedBox.shrink();

    final base = theme.scaffoldBackgroundColor;

    LinearGradient fadedGradient(double opacity) => LinearGradient(
      begin: gradient!.begin,
      end: gradient.end,
      stops: gradient.stops,
      colors: [
        for (final color in gradient.colors)
          color.withValues(alpha: color.a * opacity),
      ],
    );
    final imageOpacity = compact ? (dark ? 0.38 : 0.28) : (dark ? 0.45 : 0.34);
    final gradientOpacity = compact
        ? (dark ? 0.34 : 0.22)
        : (dark ? 0.32 : 0.22);
    return RepaintBoundary(
      child: IgnorePointer(
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (imageRef != null)
              SyncedImage(
                imageRef: imageRef,
                fit: BoxFit.cover,
                opacity: imageOpacity,
                fallback: (_) => gradient != null
                    ? DecoratedBox(
                        decoration: BoxDecoration(
                          gradient: fadedGradient(imageOpacity),
                        ),
                      )
                    : const SizedBox.shrink(),
              )
            else if (gradient != null)
              DecoratedBox(
                decoration: BoxDecoration(
                  gradient: fadedGradient(gradientOpacity),
                ),
              ),
            DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: compact ? Alignment.centerLeft : Alignment.topCenter,
                  end: compact ? Alignment.centerRight : Alignment.bottomCenter,
                  colors: compact
                      ? [
                          base.withValues(alpha: dark ? 0.72 : 0.78),
                          base.withValues(alpha: dark ? 0.42 : 0.56),
                          base.withValues(alpha: dark ? 0.24 : 0.38),
                        ]
                      : [
                          base.withValues(alpha: dark ? 0.38 : 0.48),
                          base.withValues(alpha: dark ? 0.58 : 0.66),
                        ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
