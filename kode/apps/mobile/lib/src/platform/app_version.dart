/// The version of the installed package, read back from that package.
///
/// A build stamps its version name and build number into the package:
/// `versionName` and `versionCode` on Android, `CFBundleShortVersionString` and
/// `CFBundleVersion` on iOS. The native app answers `kode/app` `appVersion`
/// with them, so the phone shows what was installed and not what a build
/// meant to install.
library;

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The channel the native app answers questions about itself.
const appChannel = MethodChannel('kode/app');

class AppVersion {
  const AppVersion({required this.name, required this.build});

  /// The name of the release the package belongs to, `0.3.1-rc.2`.
  final String name;

  /// The number of this build, `1798114457`.
  final String build;

  /// The moment the build number names, when it names one.
  ///
  /// A build number is the Unix time of its build unless the build pinned the
  /// number by hand. Builds have taken the time since 2026, so a number that
  /// large names a moment; a smaller one stays a plain number.
  DateTime? get builtAt {
    final seconds = int.tryParse(build);
    if (seconds == null || seconds < _timedBuildsFrom) return null;
    return DateTime.fromMillisecondsSinceEpoch(seconds * 1000);
  }

  static final int _timedBuildsFrom =
      DateTime.utc(2026).millisecondsSinceEpoch ~/ 1000;
}

/// The version of the installed package, or `null` where no native app
/// answers: the desktop runners.
final appVersionProvider = FutureProvider<AppVersion?>((ref) async {
  try {
    final answer = await appChannel.invokeMethod<Map<dynamic, dynamic>>(
      'appVersion',
    );
    if (answer == null) return null;
    return AppVersion(
      name: answer['version'] as String,
      build: answer['build'] as String,
    );
  } on MissingPluginException {
    return null;
  }
});
