// Cross-session communication cards, mirroring dsh's presentation
// (integrations/dsh/src/agent-client.js RelayCard / MessagingTool):
//
// - An incoming session message shows "sender → current" and the actual
//   content; long messages expand in place.
// - `kode_sessions_*` tool calls show a readable title, the target and the
//   send-time delivery status, which is not task completion.
// - Raw addresses, message IDs and protocol JSON are never shown. Names are
//   resolved from this device's session list; unresolved ones read the
//   localized "Session name unavailable", and `kode:notice:*` reads
//   "Kode Notice" as in the DSH session panel.
//
// The desktop bridge supplies `relay` / `relay_tool` on semantic events; the
// original `text` / `input_summary` stay untouched for other clients.

import 'dart:convert';

import 'package:flutter/material.dart';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../bots/bot_avatar.dart';
import '../pa/pa_entry_card.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/bot_roster.dart';
import '../../protocol/pa.dart' show defaultPaName;
import '../../protocol/protocol.dart';

Map<String, dynamic> visibleMessagePayload(Map<String, dynamic> source) {
  final data = Map<String, dynamic>.of(source);
  if (data['role'] != 'user') return data;
  final raw = data['text'] as String? ?? '';
  final relay = data['relay'];
  if ((relay is Map && relay['from_session'] == 'kode:notice:pa-board') ||
      RegExp(
        r'^Kode session message \S+ from (?:\S+/)?kode:notice:pa-board(?:[: ]|$)',
      ).hasMatch(raw)) {
    return {...data, 'text': '', 'relay': null, 'hidden': true};
  }
  String clean(String text) =>
      text.split(RegExp(r'\r?\n\s*\[PA delivery audit\]')).first;
  if (data['report'] case final Map report) {
    data['report'] = {
      ...report,
      if (report['body'] is String) 'body': clean(report['body']),
    };
  }
  if (relay is Map) {
    data['text'] = clean(raw);
    data['relay'] = {
      ...relay,
      if (relay['content'] is String) 'content': clean(relay['content']),
    };
    return data;
  }
  final text = clean(raw)
      .replaceAll(
        RegExp(
          r'<(pa-profile-delta|pa-profile-full|pa-task-reconcile|pa-reflection)\b[^>]*>[\s\S]*?</\1>\s*',
        ),
        '',
      )
      .replaceFirst(RegExp(r'^Proposal context:[^\r\n]*(?:\r?\n\s*|$)'), '');
  data['text'] = text;
  if (!text.startsWith('Kode session message ')) return data;
  final head = RegExp(
    r'^Kode session message \S+ from (\S+?)(?: \(reply to ([^)]+)\))?:\r?\n',
  ).firstMatch(text);
  if (head == null) return data;
  final body = text
      .substring(head.end)
      .split(
        RegExp(
          r'\r?\n(?:This is a reply:|If the peer asked for work,|Reply using kode_sessions_send|This is a Kode notice \(|<kode-memory|\[Kode delegation rule)',
        ),
      )
      .first
      .trim();
  final extractedTitle = extractEnvelopeTitle(null, rawText: body);
  data['relay'] = {
    'from_session': head[1]!.split('/').last,
    'reply_to': head[2],
    'content': body,
    'from_title': ?extractedTitle,
  };
  return data;
}

/// English fallback for callers outside a widget tree (e.g. the provider
/// dependency key in the session detail screen). Widgets pass [AppStrings]
/// so the same text reads in the device language.
const unavailableSessionName = 'Session name unavailable';
const _previewChars = 180;
const _previewLines = 3;

/// Watches and the task board write as Kode itself, never as a real session.
bool isKodeNoticeAddress(String? address) {
  if (address == null || address.isEmpty) return false;
  final id = address.split('/').last;
  return id.startsWith('kode:notice:');
}

bool _isPaNoticeAddress(String? address) {
  if (address == null || address.isEmpty) return false;
  final id = address.split('/').last;
  return id == 'kode:notice:pa' ||
      id.startsWith('kode:notice:pa:') ||
      id.startsWith('kode:notice:pa-');
}

bool _isPa(String? address, List<SessionDto> sessions, String? cursor) {
  if (address == null || address.isEmpty) return false;
  final id = address.split('/').last;
  final session = relaySession(id, sessions);
  return session?.paMain == true ||
      id == 'pa_main' ||
      id == 'kode:pa' ||
      id.startsWith('kode:pa:') ||
      _isPaNoticeAddress(id) ||
      (cursor != null &&
          cursor.isNotEmpty &&
          (id == cursor ||
              session?.id.toString() == cursor ||
              session?.sessionUuid == cursor)) ||
      (session == null && id.startsWith('mobile-open-'));
}

String _humanizeNoticeSlug(String raw) {
  final cleaned = raw.trim().replaceAll(RegExp(r'[-_]+'), ' ');
  if (cleaned.length <= 28) return cleaned;
  return '${cleaned.substring(0, 27)}…';
}

/// Extracts a readable session/task title from relay metadata or structured
/// Kode message envelopes (Tier 3).
String? extractEnvelopeTitle(
  Map<String, dynamic>? relay, {
  String? rawText,
}) {
  if (relay != null) {
    for (final key in const [
      'from_title',
      'session_title',
      'sender_title',
      'title',
      'partner',
      'bot_name',
      'name',
    ]) {
      final value = relay[key];
      if (value is String) {
        final trimmed = value.trim();
        if (trimmed.isNotEmpty) return _clampTitle(trimmed);
      }
    }
  }
  final candidates = <String>[
    if (relay?['content'] is String) relay!['content'] as String,
    if (rawText != null && rawText.isNotEmpty) rawText,
  ];
  final patterns = <RegExp>[
    RegExp(r'执行它的会话「([^」]+)」'),
    RegExp(
      r'\[Kode message title:\s*"(?:(?:汇报|进度|回复|关注|任务)[：:·\s]*)?([^"]+)"\]',
    ),
    RegExp(r'Task assigned by[\s\S]{0,160}?Title:\s*([^\r\n]+)'),
    RegExp(r'^Title:\s*([^\r\n]+)', multiLine: true),
  ];
  for (final text in candidates) {
    if (text.trim().isEmpty) continue;
    for (final pattern in patterns) {
      final match = pattern.firstMatch(text);
      final group = match?.group(1)?.trim();
      if (group != null && group.isNotEmpty) {
        return _clampTitle(group);
      }
    }
  }
  return null;
}

String _clampTitle(String raw) {
  final normalized = raw.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (normalized.length <= 48) return normalized;
  return '${normalized.substring(0, 47)}…';
}

/// Compact, clean Tier-4 fallback for orphan addresses with no known title,
/// replacing the verbose "Session name unavailable" string that truncated to
/// "Session name unav…".
String shortSessionFallback(String? address, {AppStrings? strings}) {
  final copy = strings ?? AppStrings.english;
  final trimmed = address?.trim() ?? '';
  if (trimmed.isEmpty) return copy.sessionShortLabel;
  final id = trimmed.split('/').last.trim();
  if (id.isEmpty) return copy.sessionShortLabel;

  final legacy = id.split(':');
  if (legacy.length >= 3 && legacy.first == 'kode') {
    final backend = legacy[1].trim();
    final rawUuid = legacy.sublist(2).join(':').trim();
    final shortUuid = rawUuid.length > 6 ? rawUuid.substring(0, 6) : rawUuid;
    if (backend.isNotEmpty && shortUuid.isNotEmpty) {
      return '$backend · $shortUuid';
    }
  }

  var token = id;
  for (final prefix in const [
    'session-kode-',
    'session-',
    'mobile-open-',
    'mobile-',
  ]) {
    if (token.startsWith(prefix) && token.length > prefix.length) {
      token = token.substring(prefix.length);
      break;
    }
  }
  token = token.replaceAll(RegExp(r'[^A-Za-z0-9]'), '');
  if (token.isEmpty) return copy.sessionShortLabel;
  final shortToken = token.length > 6 ? token.substring(0, 6) : token;
  return '${copy.sessionShortLabel} #$shortToken';
}

String? _lookupCachedTitle(
  String? address,
  Map<String, String>? titleCache,
) {
  if (address == null || address.isEmpty || titleCache == null || titleCache.isEmpty) {
    return null;
  }
  final direct = titleCache[address]?.trim();
  if (direct != null && direct.isNotEmpty) return direct;
  final id = address.split('/').last;
  if (id != address) {
    // Keep legacy `kode:<backend>:<uuid>` backend check intact.
    final isLegacy = id.startsWith('kode:');
    if (!isLegacy) {
      final byId = titleCache[id]?.trim();
      if (byId != null && byId.isNotEmpty) return byId;
    } else {
      final byLegacy = titleCache[id]?.trim();
      if (byLegacy != null && byLegacy.isNotEmpty) return byLegacy;
    }
  }
  return null;
}

String? _lookupRosterName(
  String? address,
  List<SessionDto> sessions,
  BotRoster? roster,
) {
  if (address == null || address.isEmpty || roster == null) return null;
  final id = address.split('/').last;
  final sessionBotId = relaySession(address, sessions)?.botId;
  if (sessionBotId != null && roster.byId(sessionBotId) != null) {
    return botDisplayName(roster, sessionBotId);
  }
  if (roster.byId(id) != null) {
    return botDisplayName(roster, id);
  }
  for (final entry in roster.mainAliases.entries) {
    if (entry.value.contains(address) || entry.value.contains(id)) {
      if (roster.byId(entry.key) != null) {
        return botDisplayName(roster, entry.key);
      }
    }
  }
  return null;
}

Widget _identity(
  BuildContext context,
  String? address,
  List<SessionDto> sessions,
  String fallback, {
  bool avatarOnly = false,
  bool forcePa = false,
}) {
  Widget show(String name, Widget avatar) => avatarOnly
      ? ClipOval(child: avatar)
      : Text(
          name,
          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
          overflow: TextOverflow.ellipsis,
        );
  Widget initial() => show(
    fallback,
    CircleAvatar(
      radius: 9,
      child: Text(
        fallback.characters.take(1).toString(),
        style: const TextStyle(fontSize: 10),
      ),
    ),
  );
  if (context.getInheritedWidgetOfExactType<UncontrolledProviderScope>() ==
      null) {
    return initial();
  }
  return Consumer(
    builder: (context, ref, _) {
      final cursor = ref.watch(
        paStateProvider.select(
          (v) => v.valueOrNull?.data?.paState.activeSessionCursor,
        ),
      );
      if (forcePa || _isPa(address, sessions, cursor)) {
        final pa = ref.watch(paIdentityProvider);
        return show(
          pa.name,
          PaOrbBadge(
            size: 18,
            radius: 9,
            avatarImage: pa.avatarImage,
            retryToken: pa.avatar,
          ),
        );
      }
      if (address == null) return initial();
      final roster = ref.watch(botRosterProvider).valueOrNull;
      final id =
          relaySession(address, sessions)?.botId ??
          roster?.mainAliases.entries
              .where((e) => e.value.contains(address))
              .firstOrNull
              ?.key ??
          address;
      if (roster?.byId(id) != null) {
        return show(botDisplayName(roster, id), BotAvatar(botId: id, size: 18));
      }
      return initial();
    },
  );
}

/// Resolves a messaging address to a readable session name using a 4-tier chain:
/// 1. Live `sessions` list + historical `titleCache` memory map
/// 2. PA identity, `kode:notice:*` built-in sources, and `botRoster` partner names
/// 3. Structured metadata / Kode message envelope title extraction
/// 4. Compact short session identifier (never verbose "Session name unavailable")
String sessionNameFor(
  String? address,
  List<SessionDto> sessions, {
  AppStrings? strings,
  String? paName,
  String? cursor,
  Map<String, String>? titleCache,
  BotRoster? roster,
  Map<String, dynamic>? relay,
  String? rawText,
}) {
  final copy = strings ?? AppStrings.english;

  // Tier 2a: PA & system notices.
  if (_isPa(address, sessions, cursor)) return paName ?? defaultPaName;
  if (isKodeNoticeAddress(address)) {
    final id = address!.split('/').last;
    if (id == 'kode:notice:worktree' || id.startsWith('kode:notice:worktree:')) {
      return copy.worktreeNotice;
    }
    if (id.startsWith('kode:notice:watch:')) {
      final slug = id.substring('kode:notice:watch:'.length).trim();
      if (slug.isNotEmpty) {
        return '${copy.watchNoticePrefix} · ${_humanizeNoticeSlug(slug)}';
      }
    }
    return copy.kodeNotice;
  }

  // Tier 1: Live sessions + historical title cache.
  final liveTitle = relaySession(address, sessions)?.title.trim();
  if (liveTitle != null && liveTitle.isNotEmpty) return liveTitle;
  final cachedTitle = _lookupCachedTitle(address, titleCache);
  if (cachedTitle != null && cachedTitle.isNotEmpty) return cachedTitle;

  // Tier 2b: Bot roster partner names.
  final rosterName = _lookupRosterName(address, sessions, roster);
  if (rosterName != null && rosterName.isNotEmpty) return rosterName;

  // Tier 3: Structured relay metadata & message envelope title extraction.
  final envelopeTitle = extractEnvelopeTitle(relay, rawText: rawText);
  if (envelopeTitle != null && envelopeTitle.isNotEmpty) return envelopeTitle;

  // Tier 4: Compact, clean fallback identifier.
  return shortSessionFallback(address, strings: copy);
}

SessionDto? relaySession(String? sessionId, List<SessionDto> sessions) {
  if (sessionId == null || sessionId.isEmpty) return null;
  if (isKodeNoticeAddress(sessionId)) return null;
  final parts = sessionId.split(':');
  if (parts.length >= 3 && parts.first == 'kode') {
    final backend = parts[1];
    final uuid = parts.sublist(2).join(':');
    for (final session in sessions) {
      if (session.sessionUuid != uuid) continue;
      if (session.backendKey != backend &&
          session.runtimeBackendKey != backend) {
        continue;
      }
      return session;
    }
    // A legacy address keeps its backend check; it is never a raw uuid lookup.
    return null;
  }
  for (final session in sessions) {
    if (session.sessionUuid == sessionId) return session;
  }
  return null;
}

bool isLongRelayContent(String content) =>
    content.length > _previewChars ||
    '\n'.allMatches(content).length >= _previewLines;

/// An assistant reply that only repeats the incoming envelope adds nothing
/// beside the card (dsh hides the same exact, text-only echo).
bool isRelayEcho(String assistantText, Iterable<String> incomingTexts) {
  final text = assistantText.trim();
  for (final raw in incomingTexts) {
    final envelope = raw.trim();
    if (envelope.isEmpty) continue;
    if (text == envelope) return true;
    if (text.endsWith(envelope)) {
      final label = text.substring(0, text.length - envelope.length);
      if (RegExp(r'^[^\r\n:]{1,80}: ?$').hasMatch(label)) return true;
    }
  }
  return false;
}

const _toolTitles = {
  'list': 'Find sessions',
  'create': 'Create collaborator session',
  'send': 'Send session message',
  'read': 'Read session messages',
  'wait': 'Wait for session reply',
};

const _deliveryLabels = {
  'queued': 'queued',
  'received': 'reached the target node',
  'delivering': 'delivering',
  'accepted': 'handed to the target session',
  'uncertain': 'outcome pending confirmation',
  'rejected': 'rejected',
  'expired': 'expired',
};

String sessionToolTitle(Map<String, dynamic> relay) {
  final op = relay['op'] as String? ?? '';
  if (op == 'send' && relay['in_reply_to'] != null) return 'Reply to session';
  return _toolTitles[op] ?? 'Session communication';
}

/// Status line for a session tool, read from the result JSON when present.
String sessionToolStatus(Map<String, dynamic> payload) {
  final status = payload['status'] as String? ?? 'running';
  if (status == 'error') return 'Call failed';
  if (status == 'running' || status == 'pending' || status == 'in_progress') {
    return 'In progress';
  }
  final result = _resultJson(payload);
  final message = result?['message'];
  if (message is Map && message['status'] is String) {
    final value = message['status'] as String;
    return 'At send: ${_deliveryLabels[value] ?? value}';
  }
  if (result?['timed_out'] == true) return 'No new messages yet';
  return 'Returned';
}

Map<String, dynamic>? _resultJson(Map<String, dynamic> payload) {
  for (final key in ['output_preview', 'output']) {
    final raw = payload[key];
    if (raw is Map<String, dynamic>) return raw;
    if (raw is! String || raw.isEmpty) continue;
    try {
      final value = jsonDecode(raw);
      if (value is Map<String, dynamic>) return value;
    } catch (_) {
      // Truncated or plain-text output carries no structured status.
    }
  }
  return null;
}

class RelayMessageCard extends StatelessWidget {
  final Map<String, dynamic> relay;
  final String currentTitle;
  final bool isPaSession;
  final List<SessionDto> sessions;
  final int? timestamp;

  const RelayMessageCard({
    super.key,
    required this.relay,
    required this.currentTitle,
    required this.sessions,
    this.isPaSession = false,
    this.timestamp,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final strings = AppStrings.of(context);
    final copy = strings.alter;
    final senderAddress = relay['from_session'] as String?;
    final content = relay['content'] as String? ?? '';
    final trimmedTitle = currentTitle.trim();
    final resolvedTitle = trimmedTitle.isEmpty
        ? (isPaSession ? defaultPaName : strings.sessionShortLabel)
        : trimmedTitle;
    final time = timestamp == null || timestamp! <= 0
        ? null
        : MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(
              DateTime.fromMillisecondsSinceEpoch(timestamp!),
            ),
            alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
          );

    Widget buildCard(String sender) => _CardFrame(
      children: [
        _Heading(
          from: sender,
          sender: senderAddress,
          sessions: sessions,
          toPa: isPaSession,
          to: isPaSession ? resolvedTitle : '$resolvedTitle (current)',
          trailing: time,
        ),
        const SizedBox(height: 4),
        Text(
          relay['reply_to'] != null ? copy.reply : copy.received,
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
        const SizedBox(height: 6),
        _ExpandableContent(content: content),
      ],
    );

    if (context.getInheritedWidgetOfExactType<UncontrolledProviderScope>() ==
        null) {
      return buildCard(
        sessionNameFor(
          senderAddress,
          sessions,
          strings: strings,
          relay: relay,
        ),
      );
    }

    return Consumer(
      builder: (context, ref, _) {
        final titleCache = ref.watch(sessionTitleCacheProvider);
        final roster = ref.watch(botRosterProvider).valueOrNull;
        final paName = ref.watch(paIdentityProvider.select((id) => id.name));
        final cursor = ref.watch(
          paStateProvider.select(
            (v) => v.valueOrNull?.data?.paState.activeSessionCursor,
          ),
        );
        final sender = sessionNameFor(
          senderAddress,
          sessions,
          strings: strings,
          paName: paName,
          cursor: cursor,
          titleCache: titleCache,
          roster: roster,
          relay: relay,
        );
        return buildCard(sender);
      },
    );
  }
}

class SessionToolCard extends StatefulWidget {
  final Map<String, dynamic> payload;
  final String currentTitle;
  final bool isPaSession;
  final List<SessionDto> sessions;

  const SessionToolCard({
    super.key,
    required this.payload,
    required this.currentTitle,
    required this.sessions,
    this.isPaSession = false,
  });

  @override
  State<SessionToolCard> createState() => _SessionToolCardState();
}

class _SessionToolCardState extends State<SessionToolCard> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final relay = Map<String, dynamic>.from(
      widget.payload['relay_tool'] as Map,
    );
    final strings = AppStrings.of(context);
    final copy = strings.alter;
    final dispatch =
        relay['op'] == 'dispatch' || relay['kind'] == 'pa_partner_dispatch';
    final status = sessionToolStatus(widget.payload);
    final failed = widget.payload['status'] == 'error';
    final content = dispatch
        ? ((_open ? relay['message'] : null) ??
                  relay['summary'] ??
                  relay['message'] ??
                  relay['task'] ??
                  relay['content'] ??
                  '')
              .toString()
        : relay['content'] as String? ?? '';
    final target = relay['session_id'] as String?;
    final trimmedCurrent = widget.currentTitle.trim();
    final current = trimmedCurrent.isEmpty
        ? (widget.isPaSession ? defaultPaName : strings.sessionShortLabel)
        : trimmedCurrent;
    final result = _resultJson(widget.payload);
    final created = relay['op'] == 'create'
        ? (result?['title'] as String? ??
              relay['title'] as String? ??
              'Collaborator')
        : null;
    final found = result?['sessions'];
    return _CardFrame(
      children: [
        InkWell(
          onTap: () => setState(() => _open = !_open),
          child: Row(
            children: [
              _identity(
                context,
                widget.isPaSession ? null : target,
                widget.sessions,
                current,
                avatarOnly: true,
                forcePa: widget.isPaSession || dispatch,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  dispatch
                      ? "${relay['mode'] == 'ask' ? copy.ask : copy.task} · ${relay['partner'] ?? relay['bot_name'] ?? relay['name'] ?? copy.unknown}"
                      : sessionToolTitle(relay),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  dispatch
                      ? (failed
                            ? copy.error
                            : status == 'In progress'
                            ? copy.working
                            : copy.returned)
                      : status,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: failed ? colors.error : colors.onSurfaceVariant,
                  ),
                ),
              ),
              Icon(
                _open ? Icons.expand_less : Icons.expand_more,
                size: 18,
                color: colors.onSurfaceVariant,
              ),
            ],
          ),
        ),
        if (target != null) ...[
          const SizedBox(height: 6),
          context.getInheritedWidgetOfExactType<UncontrolledProviderScope>() ==
                  null
              ? _Heading(
                  recipient: target,
                  sessions: widget.sessions,
                  fromPa: widget.isPaSession,
                  from: widget.isPaSession ? current : '$current (current)',
                  to: sessionNameFor(
                    target,
                    widget.sessions,
                    strings: strings,
                    relay: relay,
                  ),
                )
              : Consumer(
                  builder: (context, ref, _) {
                    final titleCache = ref.watch(sessionTitleCacheProvider);
                    final roster = ref.watch(botRosterProvider).valueOrNull;
                    final paName = ref.watch(
                      paIdentityProvider.select((id) => id.name),
                    );
                    final cursor = ref.watch(
                      paStateProvider.select(
                        (v) => v.valueOrNull?.data?.paState.activeSessionCursor,
                      ),
                    );
                    return _Heading(
                      recipient: target,
                      sessions: widget.sessions,
                      fromPa: widget.isPaSession,
                      from: widget.isPaSession ? current : '$current (current)',
                      to: sessionNameFor(
                        target,
                        widget.sessions,
                        strings: strings,
                        paName: paName,
                        cursor: cursor,
                        titleCache: titleCache,
                        roster: roster,
                        relay: relay,
                      ),
                    );
                  },
                ),
        ],
        if (created != null) ...[
          const SizedBox(height: 6),
          Text(
            'New session: $created${relay['host'] != null ? ' · ${relay['host']}' : ''}',
            style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
          ),
        ],
        if (content.isNotEmpty) ...[
          const SizedBox(height: 6),
          _open
              ? SelectableText(content, style: const TextStyle(fontSize: 14))
              : Text(
                  content,
                  maxLines: _previewLines,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 14),
                ),
        ],
        if (_open) ...[
          if (relay['op'] == 'send') ...[
            const SizedBox(height: 6),
            Text(
              'Delivery status does not mean the target task is complete.',
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          ],
          if (failed) ...[
            const SizedBox(height: 6),
            Text(
              'Communication failed; see the desktop session for details.',
              style: TextStyle(fontSize: 12, color: colors.error),
            ),
          ],
          if (found is List && found.isNotEmpty) ...[
            const SizedBox(height: 6),
            for (final row in found.whereType<Map>())
              Text(
                '• ${(row['title'] as String?)?.trim().isNotEmpty == true ? row['title'] : shortSessionFallback(row['session_id'] as String? ?? row['id']?.toString(), strings: strings)}',
                style: const TextStyle(fontSize: 13),
              ),
          ],
        ],
      ],
    );
  }
}

/// A Kode report typed into the conversation on someone's behalf — a watch
/// result, a task board update, a child's conclusion. Never a user bubble.
class ReportMessageCard extends StatelessWidget {
  final SessionReport report;
  final int? timestamp;
  const ReportMessageCard({super.key, required this.report, this.timestamp});

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final time = timestamp == null || timestamp! <= 0
        ? null
        : MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(
              DateTime.fromMillisecondsSinceEpoch(timestamp!),
            ),
            alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
          );
    final icon = switch (report.kind) {
      'watch' => Icons.visibility_outlined,
      'subtask' => Icons.task_alt_rounded,
      'subagent' => Icons.hub_outlined,
      _ => Icons.notifications_none_rounded,
    };
    return _CardFrame(
      children: [
        Row(
          children: [
            Icon(icon, size: 15, color: colors.primary),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                switch (report.title) {
                  'PA 初审补证' => AppStrings.of(
                    context,
                  ).paContactStatusLabel('return'),
                  'PA 初审通过' => AppStrings.of(
                    context,
                  ).paContactStatusLabel('pass'),
                  'PA 需要用户确认' => AppStrings.of(
                    context,
                  ).paContactStatusLabel('decision'),
                  _ => report.title,
                },
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            if (time != null)
              Text(
                time,
                style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
              ),
          ],
        ),
        if (report.body.trim().isNotEmpty) ...[
          const SizedBox(height: 6),
          _ExpandableContent(content: report.body.trim()),
        ],
      ],
    );
  }
}

class _CardFrame extends StatelessWidget {
  final List<Widget> children;
  const _CardFrame({required this.children});

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 6),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: colors.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.primary.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: children,
      ),
    );
  }
}

class _Heading extends StatelessWidget {
  final String from;
  final String to;
  final String? trailing;
  final String? sender, recipient;
  final List<SessionDto> sessions;
  final bool fromPa, toPa;
  const _Heading({
    required this.from,
    required this.to,
    this.trailing,
    required this.sessions,
    this.sender,
    this.recipient,
    this.fromPa = false,
    this.toPa = false,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;

    return Row(
      children: [
        _identity(
          context,
          sender,
          sessions,
          from,
          avatarOnly: true,
          forcePa: fromPa,
        ),
        const SizedBox(width: 6),
        Flexible(
          child: _identity(context, sender, sessions, from, forcePa: fromPa),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 6),
          child: Text('→', style: TextStyle(color: colors.onSurfaceVariant)),
        ),
        Flexible(
          child: _identity(context, recipient, sessions, to, forcePa: toPa),
        ),
        if (trailing != null) ...[
          const SizedBox(width: 8),
          Text(
            trailing!,
            style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
          ),
        ],
      ],
    );
  }
}

class _ExpandableContent extends StatefulWidget {
  final String content;
  const _ExpandableContent({required this.content});

  @override
  State<_ExpandableContent> createState() => _ExpandableContentState();
}

class _ExpandableContentState extends State<_ExpandableContent> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final long = isLongRelayContent(widget.content);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _open || !long
            ? SelectableText(
                widget.content,
                style: const TextStyle(fontSize: 14, height: 1.4),
              )
            : Text(
                widget.content,
                maxLines: _previewLines,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 14, height: 1.4),
              ),
        if (long)
          TextButton(
            style: TextButton.styleFrom(
              padding: EdgeInsets.zero,
              minimumSize: const Size(0, 32),
              foregroundColor: colors.primary,
            ),
            onPressed: () => setState(() => _open = !_open),
            child: Text(_open ? 'Show less' : 'Show full message'),
          ),
      ],
    );
  }
}
