/// One semantic activity state per session, shared by the session list and the
/// conversation header.
///
/// The wire `session.status` only carries `starting / idle / busy / exited`
/// (kode-engine `state.rs`), so DSH derives its richer states client-side:
/// `session-appearance.js::useAvatarStatus` gives `awaiting` priority over
/// `running`, and treats a non-running parent with a working descendant as
/// `delegating` ("母闲子忙", violet); `bot-profile.js::botVisualState` uses the
/// same priority for a bot's linked sessions. Mobile derives those states from
/// the shared projection already present on [SessionDto]
/// (`parent_session_id` / `child_archived`, `subagents`, `attention`) plus the
/// app's attention and unread notifiers — no new protocol field is needed.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../theme.dart';

/// Presentation states, ordered by precedence for aggregating several rows.
enum SessionActivity {
  awaiting,
  failed,
  busy,
  starting,
  delegating,
  done,
  idle,
  exited;

  /// DSH `botVisualState` priority: awaiting > running > delegating > done >
  /// idle. Failed is surfaced next to awaiting like `panelSessionStateRanks`.
  int get priority => switch (this) {
    SessionActivity.awaiting => 0,
    SessionActivity.failed => 1,
    SessionActivity.busy => 2,
    SessionActivity.starting => 2,
    SessionActivity.delegating => 3,
    SessionActivity.done => 4,
    SessionActivity.idle => 5,
    SessionActivity.exited => 6,
  };

  bool get isRunning =>
      this == SessionActivity.busy || this == SessionActivity.starting;

  /// DSH shows activity dots for running / delegating / awaiting / done, not
  /// for a plain idle or exited row.
  bool get hasStatusDot => switch (this) {
    SessionActivity.awaiting ||
    SessionActivity.failed ||
    SessionActivity.busy ||
    SessionActivity.starting ||
    SessionActivity.delegating ||
    SessionActivity.done => true,
    SessionActivity.idle || SessionActivity.exited => false,
  };

  /// Key used by [AppStrings.sessionStatusLabel].
  String get key => name;
}

/// Normalizes the wire status (and DSH-equivalent synonyms) to one state.
SessionActivity normalizeSessionStatus(String? status) => switch (status) {
  'busy' || 'running' || 'working' || 'in_progress' => SessionActivity.busy,
  'starting' => SessionActivity.starting,
  'awaiting' ||
  'waiting' ||
  'needs_user' ||
  'attention' => SessionActivity.awaiting,
  'failed' || 'error' => SessionActivity.failed,
  'done' || 'completed' => SessionActivity.done,
  'exited' => SessionActivity.exited,
  _ => SessionActivity.idle,
};

/// The single state decision, mirroring DSH `useAvatarStatus` /
/// `panelAvatarState` precedence. Pure: no widget or provider state.
SessionActivity sessionActivity({
  String? status,
  bool pendingInteraction = false,
  bool hasWorkingDescendant = false,
  bool hasActiveSubagent = false,
  bool completionUnread = false,
}) {
  final reported = normalizeSessionStatus(status);
  if (pendingInteraction || reported == SessionActivity.awaiting) {
    return SessionActivity.awaiting;
  }
  if (reported == SessionActivity.failed) return SessionActivity.failed;
  if (reported.isRunning) return reported;
  if (hasWorkingDescendant || hasActiveSubagent) {
    return SessionActivity.delegating;
  }
  if (reported == SessionActivity.done || completionUnread) {
    return SessionActivity.done;
  }
  if (reported == SessionActivity.exited) return SessionActivity.exited;
  return SessionActivity.idle;
}

/// Whether [session] counts as working when checking a parent's descendants.
/// A pending prompt counts as working, like DSH `sessionEntryWorking`.
bool sessionIsWorking(SessionDto session, Map<int, String> attention) {
  final reported = normalizeSessionStatus(session.status);
  return attention.containsKey(session.id) ||
      session.attention != null ||
      reported.isRunning ||
      reported == SessionActivity.awaiting ||
      session.subagents.any((subagent) => subagent.active);
}

/// True when any (transitively) linked child of [sessionId] is working.
/// Archived links and parent loops are ignored, as in DSH
/// `sessionHasWorkingDescendant`.
bool hasWorkingDescendant(
  int sessionId,
  Iterable<SessionDto> sessions, {
  Map<int, String> attention = const {},
}) {
  final byParent = <int, List<SessionDto>>{};
  for (final row in sessions) {
    final parent = row.parentSessionId;
    if (parent == null || parent == row.id || row.childArchived) continue;
    byParent.putIfAbsent(parent, () => <SessionDto>[]).add(row);
  }
  final seen = <int>{sessionId};
  final queue = <int>[sessionId];
  for (var i = 0; i < queue.length; i++) {
    for (final child in byParent[queue[i]] ?? const <SessionDto>[]) {
      if (!seen.add(child.id)) continue;
      if (sessionIsWorking(child, attention)) return true;
      queue.add(child.id);
    }
  }
  return false;
}

/// Adapter from the protocol DTO to [sessionActivity]. [liveStatus] is the
/// detail screen's fresher `session.status` WS value; the rest comes from the
/// same inputs the session list uses.
SessionActivity sessionActivityOf(
  SessionDto session, {
  String? liveStatus,
  Iterable<SessionDto> sessions = const <SessionDto>[],
  Map<int, String> attention = const {},
  int unread = 0,
}) => sessionActivity(
  status: liveStatus ?? session.status,
  pendingInteraction:
      attention.containsKey(session.id) || session.attention != null,
  hasWorkingDescendant: hasWorkingDescendant(
    session.id,
    sessions,
    attention: attention,
  ),
  hasActiveSubagent: session.subagents.any((subagent) => subagent.active),
  completionUnread: unread > 0,
);

/// Highest-priority state of a group of rows (e.g. one bot's sessions).
SessionActivity mergeSessionActivities(Iterable<SessionActivity> activities) {
  SessionActivity? best;
  for (final activity in activities) {
    if (best == null || activity.priority < best.priority) best = activity;
  }
  return best ?? SessionActivity.idle;
}

/// The one activity index both the session list and the conversation header
/// read. Inputs are derived once per catalog change instead of per row.
final sessionActivityIndexProvider = Provider<SessionActivityIndex>((ref) {
  // `ChatSessionSelection` compares presentation fields only, so token/meta
  // updates do not recompute the index or rebuild the session list.
  final selection = ref.watch(
    sessionsProvider.select(
      (value) => value.whenData((rows) => ChatSessionSelection(rows)),
    ),
  );
  final sessions = selection.valueOrNull?.sessions ?? const <SessionDto>[];
  return SessionActivityIndex(
    sessions,
    ref.watch(sessionAttentionProvider),
    ref.watch(sessionUnreadCountProvider),
  );
});

class _ActivityInputs {
  final bool pendingInteraction;
  final bool hasWorkingDescendant;
  final bool hasActiveSubagent;
  final bool completionUnread;

  const _ActivityInputs({
    required this.pendingInteraction,
    required this.hasWorkingDescendant,
    required this.hasActiveSubagent,
    required this.completionUnread,
  });
}

class SessionActivityIndex {
  final List<SessionDto> sessions;
  final Map<int, String> attention;
  final Map<int, int> unread;

  SessionActivityIndex(this.sessions, this.attention, this.unread);

  late final Map<int, SessionDto> _byId = {
    for (final row in sessions) row.id: row,
  };

  /// Mark every ancestor of a working child; equivalent to running DSH's
  /// descendant BFS for each row, but linear in the depth of the tree.
  late final Map<int, _ActivityInputs> _inputs = () {
    final workingDescendant = <int, bool>{};
    for (final row in sessions) {
      if (!sessionIsWorking(row, attention)) continue;
      final seen = <int>{row.id};
      var child = row;
      while (true) {
        final parent = child.parentSessionId;
        if (parent == null ||
            parent == child.id ||
            child.childArchived ||
            !seen.add(parent)) {
          break;
        }
        workingDescendant[parent] = true;
        final parentRow = _byId[parent];
        if (parentRow == null) break;
        child = parentRow;
      }
    }
    return <int, _ActivityInputs>{
      for (final row in sessions)
        row.id: _ActivityInputs(
          pendingInteraction:
              attention.containsKey(row.id) || row.attention != null,
          hasWorkingDescendant: workingDescendant[row.id] ?? false,
          hasActiveSubagent: row.subagents.any((subagent) => subagent.active),
          completionUnread: (unread[row.id] ?? 0) > 0,
        ),
    };
  }();

  /// The shared decision, optionally with a fresher live WS status.
  SessionActivity of(int id, {String? liveStatus}) {
    final row = _byId[id];
    final inputs = _inputs[id];
    if (row == null || inputs == null) {
      return normalizeSessionStatus(liveStatus);
    }
    return sessionActivity(
      status: liveStatus ?? row.status,
      pendingInteraction: inputs.pendingInteraction,
      hasWorkingDescendant: inputs.hasWorkingDescendant,
      hasActiveSubagent: inputs.hasActiveSubagent,
      completionUnread: inputs.completionUnread,
    );
  }

  /// Aggregate state for a bot card's linked sessions.
  SessionActivity bot(Iterable<SessionDto> rows) =>
      mergeSessionActivities(rows.map((row) => of(row.id)));
}

/// Semantic color token per state, adapting the existing light/dark palette.
/// Violet mirrors DSH `--kode-ws-violet` (`#7c3aed` light / `#a78bfa` dark).
Color sessionActivityColor(
  SessionActivity activity, {
  required Brightness brightness,
}) {
  final dark = brightness == Brightness.dark;
  return switch (activity) {
    SessionActivity.busy || SessionActivity.starting =>
      dark ? KillLaColors.busy : KillLaColors.lightBusy,
    SessionActivity.delegating =>
      dark ? KillLaColors.delegating : KillLaColors.lightDelegating,
    SessionActivity.awaiting =>
      dark ? KillLaColors.warning : KillLaColors.lightWarning,
    SessionActivity.done =>
      dark ? KillLaColors.accent : KillLaColors.lightAccent,
    SessionActivity.failed =>
      dark ? KillLaColors.danger : KillLaColors.lightDanger,
    SessionActivity.idle || SessionActivity.exited =>
      dark ? KillLaColors.textMuted : KillLaColors.lightTextMuted,
  };
}

extension SessionActivityPresentation on SessionActivity {
  Color color(Brightness brightness) =>
      sessionActivityColor(this, brightness: brightness);

  String label(AppStrings strings) => strings.sessionStatusLabel(key);

  String semantics(AppStrings strings) =>
      strings.sessionStatusSemantics(label(strings));
}

/// The semantic dot shared by the backend fallback avatar and synced avatars.
/// Purely visual: the enclosing avatar owns the status semantics/tooltip.
class SessionStatusDot extends StatelessWidget {
  final SessionActivity activity;
  final double size;
  final Color borderColor;
  final double borderWidth;

  const SessionStatusDot({
    super.key,
    required this.activity,
    required this.size,
    required this.borderColor,
    this.borderWidth = 2,
  });

  @override
  Widget build(BuildContext context) {
    if (!activity.hasStatusDot) return const SizedBox.shrink();
    return Container(
      key: const ValueKey('session-status-dot'),
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: activity.color(Theme.of(context).brightness),
        shape: BoxShape.circle,
        border: Border.all(color: borderColor, width: borderWidth),
      ),
    );
  }
}

/// Compact, localized status label shown in the conversation header. Static
/// (no pulse animation), so reduced-motion and both themes keep the same
/// readable violet/blue/amber/green/red tokens.
class SessionStatusChip extends StatelessWidget {
  final SessionActivity activity;

  const SessionStatusChip({super.key, required this.activity});

  @override
  Widget build(BuildContext context) {
    final strings = AppStrings.of(context);
    final color = activity.color(Theme.of(context).brightness);
    final label = activity.label(strings);
    return Semantics(
      container: true,
      label: activity.semantics(strings),
      child: Tooltip(
        message: label,
        child: ExcludeSemantics(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 96),
            child: Container(
              key: const ValueKey('session-status-chip'),
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: color.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(
                  color: color.withValues(alpha: 0.45),
                  width: 0.8,
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    key: const ValueKey('session-status-chip-dot'),
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(
                      color: color,
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 4),
                  Flexible(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: color,
                        fontSize: 10,
                        fontWeight: FontWeight.w700,
                        height: 1.2,
                      ),
                    ),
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
