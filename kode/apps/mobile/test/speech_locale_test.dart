import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/speech_locale.dart';

void main() {
  group('resolveSpeechLocaleId', () {
    test('prefers mainland Mandarin across platform locale formats', () {
      expect(
        resolveSpeechLocaleId([
          'zh_TW',
          'en_US',
          'zh_CN',
        ], SpeechInputLanguage.mandarin),
        'zh_CN',
      );
      expect(
        resolveSpeechLocaleId([
          'en-US',
          'zh-Hans-CN',
        ], SpeechInputLanguage.mandarin),
        'zh-Hans-CN',
      );
    });

    test('prefers US English and falls back to another English locale', () {
      expect(
        resolveSpeechLocaleId(['en_GB', 'en_US'], SpeechInputLanguage.english),
        'en_US',
      );
      expect(
        resolveSpeechLocaleId(['fr-FR', 'en-IN'], SpeechInputLanguage.english),
        'en-IN',
      );
    });

    test('returns null when the requested language is unavailable', () {
      expect(
        resolveSpeechLocaleId(['ja-JP', 'fr-FR'], SpeechInputLanguage.mandarin),
        isNull,
      );
    });
  });

  group('joinSpeechSegments', () {
    test('does not inject ASCII spaces between Chinese clauses', () {
      expect(
        joinSpeechSegments('先合入一下最新的Main，', '然后修一下语音输入的问题'),
        '先合入一下最新的Main，然后修一下语音输入的问题',
      );
      expect(
        joinSpeechSegments('打开', '设置页面'),
        '打开设置页面',
      );
    });

    test('inserts spaces between Latin words and sentence punctuation', () {
      expect(
        joinSpeechSegments('merge latest main', 'then run flutter test'),
        'merge latest main then run flutter test',
      );
      expect(
        joinSpeechSegments('Build passed.', 'Open the pull request.'),
        'Build passed. Open the pull request.',
      );
    });

    test('preserves explicit trailing whitespace or newline in prefix', () {
      expect(joinSpeechSegments('第一行\n', '第二行'), '第一行\n第二行');
      expect(joinSpeechSegments('prefix ', 'next'), 'prefix next');
    });
  });

  group('speechContextualStrings', () {
    test('includes technical terms and Mandarin developer vocabulary', () {
      final zh = speechContextualStrings(SpeechInputLanguage.mandarin);
      expect(zh, containsAll(<String>['Kode', 'main', 'worktree', '合入', '语音输入']));

      final en = speechContextualStrings(SpeechInputLanguage.english);
      expect(en, containsAll(<String>['Kode', 'main', 'worktree', 'PR']));
    });
  });
}
