/// 伙伴名册 DTO —— 对齐 `GET /api/v1/messaging/workbench/bots`
/// (`kode-bridge/src/messaging/api.rs::bot_roster` / `bots.rs::Bot`)。
///
/// 与 bot_tasks.dart 一样手写 from JSON。roster 是版本化的 workbench
/// document,响应里还有 persona_prompts / workspaces / main_aliases 等桌面
/// 扩展键;这里只做加法式解析,旧版服务端缺字段一律降级为空,不抛异常。
library;

import 'protocol.dart' show SessionImageRef;

/// 名册缺失或加载失败时用的兜底显示名;任何情况下都不把裸 bot id 交给 UI。
const botFallbackName = '伙伴';

String _text(Object? value) => value is String ? value.trim() : '';
int? _intOrNull(Object? value) => value is num ? value.toInt() : null;

class BotRosterEntry {
  final String id;
  final String name;

  /// gallery 头像 id(如 `gallery/fox`),不是可下载的 SessionImageRef。
  final String avatar;

  /// 桌面同步的伙伴头像引用(`avatar_image`),旧版 host 缺省时为 null。
  final SessionImageRef? avatarImage;
  final String tagline;
  final String banner;
  final String backendKey;

  const BotRosterEntry({
    required this.id,
    this.name = '',
    this.avatar = '',
    this.avatarImage,
    this.tagline = '',
    this.banner = '',
    this.backendKey = '',
  });

  factory BotRosterEntry.fromJson(Object? raw) {
    final j = raw is Map
        ? Map<String, dynamic>.from(raw)
        : const <String, dynamic>{};
    return BotRosterEntry(
      id: _text(j['id']),
      name: _text(j['name']),
      avatar: _text(j['avatar']),
      avatarImage: SessionImageRef.tryParse(j['avatar_image']),
      tagline: _text(j['tagline']),
      banner: _text(j['banner']),
      backendKey: _text(j['backend_key']),
    );
  }

  String get displayName => name.isNotEmpty ? name : botFallbackName;

  /// 名字首字;用 runes 取完整 Unicode 码点,emoji / 中文都不会被劈开。
  String get initial {
    final runes = displayName.runes;
    return runes.isEmpty ? '' : String.fromCharCode(runes.first).toUpperCase();
  }

  static List<BotRosterEntry> listFrom(Object? raw) => raw is List
      ? [
          for (final item in raw)
            if (item is Map)
              BotRosterEntry.fromJson(Map<String, dynamic>.from(item)),
        ]
      : const <BotRosterEntry>[];
}

class BotRoster {
  static const empty = BotRoster();

  final List<BotRosterEntry> bots;
  final int revision;

  /// bot id → 主会话别名列表;桌面侧只增不破的扩展字段,解析但不必展示。
  final Map<String, List<String>> mainAliases;

  const BotRoster({
    this.bots = const <BotRosterEntry>[],
    this.revision = 0,
    this.mainAliases = const <String, List<String>>{},
  });

  factory BotRoster.fromJson(Map<String, dynamic> j) => BotRoster(
    bots: BotRosterEntry.listFrom(j['bots']),
    revision: _intOrNull(j['revision']) ?? 0,
    mainAliases: _aliases(j['main_aliases']),
  );

  static Map<String, List<String>> _aliases(Object? raw) {
    if (raw is! Map) return const <String, List<String>>{};
    return <String, List<String>>{
      for (final entry in raw.entries)
        if (entry.value is List)
          '${entry.key}': [
            for (final alias in entry.value as List)
              if (alias is String) alias,
          ],
    };
  }

  BotRosterEntry? byId(String id) {
    if (id.trim().isEmpty) return null;
    for (final bot in bots) {
      if (bot.id == id) return bot;
    }
    return null;
  }
}
