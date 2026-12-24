// Why this phone left its account, newest first. A sign-out nobody asked for
// is otherwise invisible: the relay sees one refused token among many and
// the phone only a pairing screen. The record stays on the phone and is
// shown where the user signs in again.
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

enum AccountSignOutReason {
  /// The user chose Sign out in the account menu.
  user,

  /// The relay or the sign-in provider answered the refresh with HTTP 401,
  /// which is the one answer that ends a session. Every other failure keeps
  /// it and is retried.
  refreshRejected,
}

class AccountSignOut {
  const AccountSignOut({
    required this.at,
    required this.reason,
    this.status,
    this.code,
    this.deviceName = '',
  });

  final DateTime at;
  final AccountSignOutReason reason;

  /// The HTTP status of the refused refresh and the error code that came
  /// with it, such as `unauthorized`, `refresh_replayed` or `invalid_grant`.
  final int? status;
  final String? code;

  /// What the account's device list calls this phone: the name the relay
  /// logs when it revokes a session.
  final String deviceName;

  @override
  String toString() {
    final answer = [status, code].nonNulls.join(' ');
    return '${reason.name} at ${at.toIso8601String()}'
        '${answer.isEmpty ? '' : ' ($answer)'} on $deviceName';
  }

  Map<String, dynamic> toJson() => {
    'at': at.millisecondsSinceEpoch,
    'reason': reason.name,
    'status': ?status,
    'code': ?code,
    'device_name': deviceName,
  };

  factory AccountSignOut.fromJson(Map<String, dynamic> json) {
    final reason = AccountSignOutReason.values
        .where((value) => value.name == json['reason'])
        .firstOrNull;
    if (reason == null) throw const FormatException('unknown sign-out reason');
    return AccountSignOut(
      at: DateTime.fromMillisecondsSinceEpoch((json['at'] as num).toInt()),
      reason: reason,
      status: (json['status'] as num?)?.toInt(),
      code: json['code'] as String?,
      deviceName: json['device_name'] as String? ?? '',
    );
  }
}

/// The last few sign-outs of this phone, in SharedPreferences next to the
/// other plain preferences: the secure storage holds sessions only.
class AccountSignOutLog {
  static const _key = 'kode_account_signouts_v1';

  /// Records kept; an older one is dropped when a new one arrives.
  static const keep = 10;

  /// Newest first.
  Future<List<AccountSignOut>> load() async {
    final preferences = await SharedPreferences.getInstance();
    final raw = preferences.getString(_key);
    if (raw == null || raw.isEmpty) return const [];
    try {
      return [
        for (final item in jsonDecode(raw) as List<dynamic>)
          if (item is Map<String, dynamic>) AccountSignOut.fromJson(item),
      ];
    } catch (_) {
      return const [];
    }
  }

  Future<void> record(AccountSignOut signOut) async {
    final kept = [signOut, ...await load()].take(keep).toList();
    final preferences = await SharedPreferences.getInstance();
    await preferences.setString(
      _key,
      jsonEncode([for (final item in kept) item.toJson()]),
    );
  }
}

final accountSignOutLogProvider = Provider<AccountSignOutLog>(
  (ref) => AccountSignOutLog(),
);

/// The most recent sign-out, for the screen a signed-out phone lands on.
final lastAccountSignOutProvider = FutureProvider<AccountSignOut?>((ref) async {
  try {
    return (await ref.watch(accountSignOutLogProvider).load()).firstOrNull;
  } catch (_) {
    // The record is a diagnostic; without it the screen is the same.
    return null;
  }
});
