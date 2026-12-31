import '../../protocol/protocol.dart';

/// A missing UUID match must never open a colliding desktop-local ID.
int? resolvePaSession(Iterable<SessionDto> sessions, Object? uuid, Object? id) {
  if (uuid is String && uuid.trim().isNotEmpty) {
    for (final session in sessions) {
      if (session.sessionUuid == uuid) return session.id;
    }
    return null;
  }
  return int.tryParse(id?.toString() ?? '');
}
