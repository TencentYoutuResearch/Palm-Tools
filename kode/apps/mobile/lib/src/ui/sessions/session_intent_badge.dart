import 'package:flutter/material.dart';

const _aliases = {
  'feat': 'feat feature add impl refactor perf enhance 需求 功能',
  'bug': 'bug fix hotfix debug crash issue 缺陷 修复',
  'mr': 'mr pr review cr merge 评审',
  'ops': 'ops deploy release ci cd infra ota chore build 运维 部署 发布',
  'spec': 'spec design ui ux prd rfc arch 设计 方案',
  'audit': 'audit research analyze analysis investigate docs check 调研 审计 分析',
};
const _inks = {
  'feat': (0xff177249, 0xff78dca7),
  'bug': (0xffb32e42, 0xffff939e),
  'mr': (0xff7142b4, 0xffc4a4ff),
  'ops': (0xff935700, 0xffffca77),
  'spec': (0xff086d79, 0xff70d7df),
  'audit': (0xff515f72, 0xffbbc6d6),
};
final _tags = {
  for (final entry in _aliases.entries)
    for (final key in entry.value.split(' ')) key: entry.key,
};
final _prefix = RegExp(r'^(?:\[([^\]]+)\]|([^:：—–-]+)[:：—–-])([\s\S]+)$');
({String? intent, String cleanTitle}) parseSessionIntentTitle(
  String raw, [
  String? explicitIntent,
]) {
  final title = raw.trim();
  final match = _prefix.firstMatch(title);
  final rest = match?[3]?.trim() ?? '';
  final parsed = rest.isEmpty
      ? null
      : _tags[(match?[1] ?? match?[2])?.trim().toLowerCase()];
  return (
    intent: _tags[explicitIntent?.trim().toLowerCase()] ?? parsed,
    cleanTitle: parsed == null ? title : rest,
  );
}

class SessionIntentTitle extends StatelessWidget {
  const SessionIntentTitle(
    this.title, {
    super.key,
    required this.style,
    this.intent,
    this.showBadge = true,
    this.maxLines = 1,
    this.partnerMain = false,
  });
  final String title;
  final String? intent;
  final TextStyle style;
  final int maxLines;
  final bool showBadge, partnerMain;

  @override
  Widget build(BuildContext context) {
    final parsed = parseSessionIntentTitle(title, intent);
    final text = Text(
      partnerMain ? title : parsed.cleanTitle,
      maxLines: maxLines,
      overflow: TextOverflow.ellipsis,
      style: style,
    );
    final tag = parsed.intent;
    if (!showBadge || partnerMain || tag == null) return text;
    final pair = _inks[tag]!;
    final ink = Color(
      Theme.of(context).brightness == Brightness.dark ? pair.$2 : pair.$1,
    );
    // Keep the badge beside the first line when drawer titles wrap.
    return Row(
      crossAxisAlignment: maxLines > 1
          ? CrossAxisAlignment.start
          : CrossAxisAlignment.center,
      children: [
        Container(
          margin: maxLines > 1 ? const EdgeInsets.only(top: 2) : null,
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
          decoration: BoxDecoration(
            color: ink.withValues(alpha: .11),
            borderRadius: BorderRadius.circular(4),
            border: Border.all(color: ink.withValues(alpha: .28), width: .65),
          ),
          child: Text(
            tag.toUpperCase(),
            style: TextStyle(
              fontSize: 9.5,
              height: 1.35,
              fontWeight: FontWeight.w700,
              letterSpacing: .2,
              color: ink,
            ),
          ),
        ),
        const SizedBox(width: 6),
        Flexible(child: text),
      ],
    );
  }
}
