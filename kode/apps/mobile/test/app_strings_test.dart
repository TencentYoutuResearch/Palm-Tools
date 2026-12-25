import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/l10n/app_strings.dart';
import 'package:kode_mobile/src/storage/account_signout_log.dart';

/// Anything that would name a credential in a prompt, a diagnostic or a
/// serialized record. The sign-out log keeps an error code, not a token.
const _credentials = [
  'access_token',
  'refresh_token',
  'kmob_',
  'kdev_',
  'secret',
  'session_id',
];

void main() {
  test('every localized key has one non-empty string per language', () {
    expect(AppStrings.languageCodes, hasLength(8));
    for (final entry in AppStrings.localized.entries) {
      expect(
        entry.value,
        hasLength(AppStrings.languageCodes.length),
        reason: '${entry.key} is missing a language',
      );
      for (var i = 0; i < entry.value.length; i++) {
        expect(
          entry.value[i].trim(),
          isNotEmpty,
          reason: '${entry.key} has no ${AppStrings.languageCodes[i]} copy',
        );
        expect(entry.value[i], isNot(contains(r'\n')));
      }
    }
  });

  test('placeholders are the same in every language', () {
    final placeholders = RegExp(r'\{(\w+)\}');
    for (final entry in AppStrings.localized.entries) {
      final english = entry.value[AppStrings.languageCodes.indexOf('en')];
      final expected = placeholders
          .allMatches(english)
          .map((match) => match.group(1))
          .toSet();
      for (var i = 0; i < entry.value.length; i++) {
        final actual = placeholders
            .allMatches(entry.value[i])
            .map((match) => match.group(1))
            .toSet();
        expect(
          actual,
          expected,
          reason:
              '${entry.key} in ${AppStrings.languageCodes[i]} must keep the '
              'same placeholders',
        );
      }
    }
  });

  test('pt-BR reads Portuguese and an unknown language reads English', () {
    expect(AppStrings.normalizeLanguage('pt-BR'), 'pt');
    expect(AppStrings.normalizeLanguage('zh_Hans'), 'zh');
    expect(AppStrings.normalizeLanguage('xx'), 'en');
    expect(
      AppStrings.forLocale(const Locale('pt', 'BR')).cancel,
      AppStrings.forLocale(const Locale('pt')).cancel,
    );
    expect(
      AppStrings.forLocale(const Locale('xx')).signOut,
      AppStrings.english.signOut,
    );
    expect(
      AppStrings.forLocale(const Locale('ja')).thisPhoneBadge,
      'このスマートフォン',
    );
  });

  test('every language resolves each new prompt with its own copy', () {
    for (final code in AppStrings.languageCodes) {
      final s = AppStrings.forLocale(Locale(code));
      expect(s.signOutQuestion('Ada'), isNot(contains('{name}')));
      expect(s.signedInDevicesEntry(2), isNot(contains('{count}')));
      expect(s.deviceSignedOutToast('Studio'), isNot(contains('{name}')));
      expect(s.signOutBody, isNotEmpty);
      expect(s.updateServerRequired, isNotEmpty);
    }
    expect(AppStrings.chinese.signOut, '退出登录');
    expect(AppStrings.english.signOut, 'Sign out');
    expect(AppStrings.forLocale(const Locale('de')).cancel, 'Abbrechen');
  });

  test('prompts and sign-out diagnostics never name a credential', () {
    for (final entry in AppStrings.localized.entries) {
      for (final text in entry.value) {
        for (final credential in _credentials) {
          expect(text, isNot(contains(credential)), reason: entry.key);
        }
      }
    }
    final record = AccountSignOut(
      at: DateTime(2026, 12, 25, 11),
      reason: AccountSignOutReason.refreshRejected,
      status: 401,
      code: 'refresh_replayed',
      deviceName: 'iPhone',
    );
    final serialized = [record.toString(), jsonEncode(record.toJson())];
    for (final text in serialized) {
      for (final credential in _credentials) {
        expect(text, isNot(contains(credential)));
      }
    }
    expect(record.code, 'refresh_replayed');
  });
}
