enum SpeechInputLanguage { mandarin, english }

extension SpeechInputLanguageDetails on SpeechInputLanguage {
  String get languageCode => switch (this) {
    SpeechInputLanguage.mandarin => 'zh',
    SpeechInputLanguage.english => 'en',
  };

  String get localeLabel => switch (this) {
    SpeechInputLanguage.mandarin => '普通话',
    SpeechInputLanguage.english => 'English',
  };

  String get compactLabel => switch (this) {
    SpeechInputLanguage.mandarin => '中',
    SpeechInputLanguage.english => 'EN',
  };

  SpeechInputLanguage get next => switch (this) {
    SpeechInputLanguage.mandarin => SpeechInputLanguage.english,
    SpeechInputLanguage.english => SpeechInputLanguage.mandarin,
  };
}

/// Domain vocabulary hints passed to `SFSpeechAudioBufferRecognitionRequest`
/// so code-switching developer prompts (Mandarin + English identifiers) are
/// biased toward technical terms instead of homophones.
List<String> speechContextualStrings(SpeechInputLanguage language) {
  const shared = <String>[
    'Kode',
    'main',
    'master',
    'branch',
    'commit',
    'PR',
    'pull request',
    'merge',
    'rebase',
    'worktree',
    'session',
    'subagent',
    'agent',
    'Claude',
    'Claude Code',
    'CodeBuddy',
    'Codex',
    'Cursor',
    'Gemini',
    'GitHub',
    'Git',
    'Flutter',
    'Dart',
    'Swift',
    'Rust',
    'TypeScript',
    'iOS',
    'Android',
    'Mobile',
    'Desktop',
    'API',
    'CLI',
    'MCP',
    'CI',
    'bug',
    'fix',
    'build',
    'test',
    'deploy',
    'release',
    'diff',
    'token',
    'prompt',
    'markdown',
  ];
  return switch (language) {
    SpeechInputLanguage.mandarin => const <String>[
      ...shared,
      '合入',
      '拉取',
      '分支',
      '提交',
      '合并',
      '工作树',
      '子代理',
      '会话',
      '部署',
      '编译',
      '单测',
      '测试',
      '接口',
      '日志',
      '报错',
      '修复',
      '重构',
      '语音输入',
      '识别',
    ],
    SpeechInputLanguage.english => shared,
  };
}

/// Resolves a platform-provided speech locale for one of the two composer
/// languages. Apple commonly uses `zh-CN`, while Android commonly returns
/// `zh_CN`, so matching is performed on a normalized locale identifier.
String? resolveSpeechLocaleId(
  Iterable<String> availableLocaleIds,
  SpeechInputLanguage language,
) {
  final locales = availableLocaleIds
      .map((localeId) => (original: localeId, normalized: _normalize(localeId)))
      .toList();
  final preferences = switch (language) {
    SpeechInputLanguage.mandarin => const [
      'zh-cn',
      'zh-hans-cn',
      'cmn-hans-cn',
      'zh-hans',
      'cmn-hans',
      'zh-sg',
      'zh-hans-sg',
    ],
    SpeechInputLanguage.english => const [
      'en-us',
      'en-gb',
      'en-au',
      'en-ca',
      'en',
    ],
  };

  for (final preference in preferences) {
    for (final locale in locales) {
      if (locale.normalized == preference) return locale.original;
    }
  }

  for (final locale in locales) {
    final base = locale.normalized.split('-').first;
    if (base == language.languageCode ||
        (language == SpeechInputLanguage.mandarin && base == 'cmn')) {
      return locale.original;
    }
  }
  return null;
}

/// Joins an existing prefix/transcript with a newly recognized segment without
/// injecting unnatural ASCII spaces between Chinese clauses while preserving
/// word spacing for Latin words and punctuation.
String joinSpeechSegments(String prefix, String segment) {
  final cleanSegment = segment.trim();
  if (cleanSegment.isEmpty) return prefix;
  if (prefix.isEmpty) return cleanSegment;

  // Respect explicit trailing whitespace/newlines typed by the user.
  if (RegExp(r'\s$').hasMatch(prefix)) {
    return '$prefix$cleanSegment';
  }

  final lastRune = prefix.runes.last;
  final firstRune = cleanSegment.runes.first;
  if (_isCjkOrFullwidthPunctuation(lastRune) ||
      _isCjkOrFullwidthPunctuation(firstRune)) {
    return '$prefix$cleanSegment';
  }

  if (_needsAsciiSpaceBetween(lastRune, firstRune)) {
    return '$prefix $cleanSegment';
  }
  return '$prefix$cleanSegment';
}

bool _needsAsciiSpaceBetween(int leftRune, int rightRune) {
  final leftAsciiWord = _isAsciiWordOrClosingPunct(leftRune);
  final rightAsciiWord = _isAsciiWord(rightRune);
  return leftAsciiWord && rightAsciiWord;
}

bool _isAsciiWord(int rune) =>
    (rune >= 0x30 && rune <= 0x39) ||
    (rune >= 0x41 && rune <= 0x5A) ||
    (rune >= 0x61 && rune <= 0x7A);

bool _isAsciiWordOrClosingPunct(int rune) =>
    _isAsciiWord(rune) ||
    rune == 0x2C || // ,
    rune == 0x2E || // .
    rune == 0x3B || // ;
    rune == 0x3A || // :
    rune == 0x21 || // !
    rune == 0x3F || // ?
    rune == 0x29 || // )
    rune == 0x5D; // ]

bool _isCjkOrFullwidthPunctuation(int rune) =>
    (rune >= 0x3000 && rune <= 0x303F) || // CJK symbols & punctuation
    (rune >= 0x3400 && rune <= 0x4DBF) || // CJK Unified Ideographs Ext A
    (rune >= 0x4E00 && rune <= 0x9FFF) || // CJK Unified Ideographs
    (rune >= 0xF900 && rune <= 0xFAFF) || // CJK Compatibility Ideographs
    (rune >= 0xFF00 && rune <= 0xFFEF); // Halfwidth and Fullwidth Forms

String _normalize(String localeId) =>
    localeId.trim().replaceAll('_', '-').toLowerCase();
