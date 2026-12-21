/// 伙伴头像 / 身份标签 —— 按 bot id 查名册,只把名字交给 UI。
///
/// 头像优先用桌面同步过来的 `SessionImageRef`(来自名册 `BotRosterEntry.avatarImage`
/// 或活跃会话 `SessionDto.avatar_image`),没有图片时退回名册首字 + BackendAvatar
/// 风格的圆角占位。名册为空、加载失败、旧 host 缺字段都显示「伙伴」,裸 bot id
/// 只用于查表和语义标识。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/bot_roster.dart';
import '../../state/providers.dart';
import '../sessions/session_appearance.dart' show resolveBannerGradient;
import '../sessions/synced_image.dart';

/// 名册里没有这个 id 时的稳定兜底名,绝不退回到 id 字符串。
String botDisplayName(
  BotRoster? roster,
  String botId, {
  String fallback = botFallbackName,
}) {
  final name = roster?.byId(botId)?.name.trim() ?? '';
  return name.isEmpty ? fallback : name;
}

class BotAvatar extends ConsumerWidget {
  const BotAvatar({super.key, required this.botId, this.size = 36});
  final String botId;
  final double size;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final id = botId.trim();
    final roster = ref.watch(botRosterProvider).valueOrNull;
    final entry = roster?.byId(id);
    final s = AppStrings.of(context);
    final name = botDisplayName(roster, id, fallback: s.partnerFallbackName);
    final initial = name.isEmpty
        ? ''
        : String.fromCharCode(name.runes.first).toUpperCase();
    final colors = Theme.of(context).colorScheme;
    final accent = _accent(entry, name, colors);
    final placeholder = _BotAvatarPlaceholder(
      initial: initial,
      accent: accent,
      size: size,
    );
    final image = ref.watch(botAvatarImagesProvider)[id] ?? entry?.avatarImage;

    return Semantics(
      label: s.botAvatarSemantics(name),
      image: true,
      child: ExcludeSemantics(
        child: SizedBox(
          width: size,
          height: size,
          child: image == null
              ? placeholder
              : ClipRRect(
                  borderRadius: BorderRadius.circular(size * .31),
                  child: SyncedImage(
                    imageRef: image,
                    fit: BoxFit.cover,
                    retryToken: roster,
                    fallback: (_) => placeholder,
                  ),
                ),
        ),
      ),
    );
  }
}

/// 头像旁的名字 + tagline,长文本单行省略,窄屏不会把状态徽标挤出卡片。
class BotIdentityLabel extends ConsumerWidget {
  const BotIdentityLabel({
    super.key,
    required this.botId,
    this.showTagline = true,
  });
  final String botId;
  final bool showTagline;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final roster = ref.watch(botRosterProvider).valueOrNull;
    final entry = roster?.byId(botId);
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          botDisplayName(roster, botId, fallback: s.partnerFallbackName),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 13.5,
            fontWeight: FontWeight.w700,
            color: colors.onSurface,
          ),
        ),
        if (showTagline && entry != null && entry.tagline.isNotEmpty)
          Text(
            entry.tagline,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
          ),
      ],
    );
  }
}

/// 名册带 banner 时用它当主色,否则按名字稳定地取一套 theme 语义色,
/// 不引入新的配色库;深色 / 浅色都由当前 ColorScheme 决定。
Color _accent(BotRosterEntry? entry, String name, ColorScheme colors) {
  final banner = resolveBannerGradient(entry?.banner);
  if (banner != null) return banner.colors.first;
  final palette = <Color>[colors.primary, colors.tertiary, colors.secondary];
  var hash = 0;
  for (final rune in name.runes) {
    hash = (hash * 31 + rune) & 0x7fffffff;
  }
  return palette[hash % palette.length];
}

class _BotAvatarPlaceholder extends StatelessWidget {
  const _BotAvatarPlaceholder({
    required this.initial,
    required this.accent,
    required this.size,
  });
  final String initial;
  final Color accent;
  final double size;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: Color.alphaBlend(accent.withValues(alpha: .14), colors.surface),
        borderRadius: BorderRadius.circular(size * .31),
        border: Border.all(color: accent.withValues(alpha: .38)),
      ),
      child: Center(
        child: initial.isEmpty
            ? Icon(Icons.smart_toy_outlined, size: size * .5, color: accent)
            : Text(
                initial,
                style: TextStyle(
                  color: accent,
                  fontSize: size * .42,
                  fontWeight: FontWeight.w800,
                  height: 1,
                ),
              ),
      ),
    );
  }
}
