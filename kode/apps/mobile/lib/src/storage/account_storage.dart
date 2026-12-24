// Account sign-in persistence (Keychain / Android Keystore). Kept apart from
// QR endpoint bindings: one account session serves every account desktop.
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../api/account_client.dart';

const _key = 'kode_account_v1';

class AccountStorage {
  /// Refreshes also run while the phone is locked, when the watch asks for a
  /// fresh token. An `unlocked` item cannot be written then, so a rotated
  /// session was lost and its spent token presented again. This item is
  /// writable from the first unlock after a restart and never moves to
  /// another device with a backup.
  @visibleForTesting
  static const iOSOptions = IOSOptions(
    accessibility: KeychainAccessibility.first_unlock_this_device,
  );

  /// Deletes the session whichever accessibility it was saved with: a query
  /// that names an accessibility matches only items of that kind, and
  /// sessions stored before [iOSOptions] are `unlocked` items.
  @visibleForTesting
  static const anyAccessibility = IOSOptions(accessibility: null);

  static const _store = FlutterSecureStorage(
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
    iOptions: iOSOptions,
  );

  Future<AccountSession?> load() async {
    final raw = await _store.read(key: _key);
    if (raw == null || raw.isEmpty) return null;
    try {
      return AccountSession.fromJson(jsonDecode(raw) as Map<String, dynamic>);
    } catch (_) {
      return null;
    }
  }

  Future<void> save(AccountSession session) =>
      _store.write(key: _key, value: jsonEncode(session.toJson()));

  Future<void> clear() => _store.delete(key: _key, iOptions: anyAccessibility);
}
