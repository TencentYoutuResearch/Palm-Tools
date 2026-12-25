import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// The version name and the build number of a package come from two scripts in
// tool/ and from nowhere else: not from pubspec.yaml, and not from a value left
// in an Info.plist or in the Gradle file. Packages showed 0.1.0 for as long as
// pubspec.yaml held that name and no build read any other. These tests run the
// scripts and the Xcode build phases the way a build does, on a small
// repository with release tags of its own.
void main() {
  final app = Directory.current.path;
  setUpAll(() {
    expect(
      File('$app/pubspec.yaml').existsSync(),
      isTrue,
      reason: 'flutter test runs with the app directory as the workspace',
    );
  });
  final needsUnix = Platform.isWindows ? 'needs sh and git' : false;
  final needsXcode = Platform.isMacOS
      ? false
      : 'needs the Xcode command-line tools';

  group('tool/version_name.sh', () {
    test(
      'names a package after the newest release tag its commit contains',
      () {
        // v0.3.0 is a lightweight tag and v0.3.1-rc.1 an annotated one; a release
        // is cut either way.
        final repo = releaseLine(app);
        commit(repo, tags: ['v0.3.0']);
        commit(repo, tags: ['v0.3.1-rc.1'], annotated: true);
        // The commit on top of the last tag still belongs to that release.
        commit(repo);
        expect(versionName(repo), '0.3.1-rc.1');

        git(repo, ['checkout', '--quiet', 'v0.3.0']);
        expect(versionName(repo), '0.3.0');
      },
      skip: needsUnix,
    );

    test('ignores tags that are not releases', () {
      final repo = releaseLine(app);
      commit(repo, tags: ['v0.3.0']);
      commit(repo, tags: ['vNext', 'dailybuild-2026-12-25']);
      expect(versionName(repo), '0.3.0');
    }, skip: needsUnix);

    test(
      'stops the build on a tag that reads like a release but is not one',
      () {
        final repo = releaseLine(app);
        commit(repo, tags: ['v0.3.0']);
        commit(repo, tags: ['v0.4']);
        final refused = askVersionName(repo);
        expect(refused.exitCode, isNot(0));
        expect(refused.stderr, contains("'v0.4' is not a release tag"));
      },
      skip: needsUnix,
    );

    test(
      'stops the build instead of naming a package without a release',
      () {
        final repo = releaseLine(app);
        commit(repo, tags: ['vNext']);
        final refused = askVersionName(repo);
        expect(refused.exitCode, isNot(0));
        expect(refused.stderr, contains('no release tag'));
      },
      skip: needsUnix,
    );
  });

  group('the Xcode build phases', () {
    final stamped = {
      'CFBundleShortVersionString': '0.3.1-rc.1',
      'CFBundleVersion': '1798114457',
    };

    test('write the version of the scripts into the Watch app', () {
      final phases = versionPhases(app);
      final repo = releaseLine(app);
      commit(repo, tags: ['v0.3.1-rc.1']);

      buildPhase(phases.watch, repo, app, 'KodeWatch');
      expect(versionOf('${repo.path}/out/KodeWatch.app/Info.plist'), stamped);
    }, skip: needsXcode);

    test('write into the app the version the Watch app carries', () {
      final phases = versionPhases(app);
      final repo = releaseLine(app);
      commit(repo, tags: ['v0.3.1-rc.1']);
      buildPhase(phases.watch, repo, app, 'KodeWatch');
      // The Watch target stamps first. Whatever a second run of the scripts
      // would say now, the app embeds that Watch app and shows its version.
      final watch = '${repo.path}/out/KodeWatch.app/Info.plist';
      run('/usr/libexec/PlistBuddy', [
        '-c',
        'Set :CFBundleVersion 42',
        '-c',
        'Set :CFBundleShortVersionString 9.9.9',
        watch,
      ]);
      Directory(
        '${repo.path}/out/Runner.app/Watch',
      ).createSync(recursive: true);
      Directory(
        '${repo.path}/out/KodeWatch.app',
      ).renameSync('${repo.path}/out/Runner.app/Watch/KodeWatch.app');

      buildPhase(phases.app, repo, app, 'Runner');
      expect(versionOf('${repo.path}/out/Runner.app/Info.plist'), {
        'CFBundleShortVersionString': '9.9.9',
        'CFBundleVersion': '42',
      });
    }, skip: needsXcode);

    test(
      'write the version of the scripts into an app built without its Watch app',
      () {
        final phases = versionPhases(app);
        final repo = releaseLine(app);
        commit(repo, tags: ['v0.3.1-rc.1']);

        buildPhase(phases.app, repo, app, 'Runner');
        expect(versionOf('${repo.path}/out/Runner.app/Info.plist'), stamped);
      },
      skip: needsXcode,
    );
  });

  test('Android takes the version name from the same script', () {
    final gradle = File('$app/android/app/build.gradle.kts').readAsStringSync();
    expect(gradle, contains('tool("version_name.sh")'));
    expect(gradle, contains('versionName = kodeVersionName'));
    expect(gradle, isNot(contains('flutter.versionName')));
  });

  test('pubspec.yaml holds no version of its own', () {
    final pubspec = File('$app/pubspec.yaml').readAsLinesSync();
    expect(pubspec.where((line) => line.startsWith('version: ')), [
      'version: 0.0.0+0',
    ]);
  });
}

/// Where the tests and the scripts they run find their tools.
const toolsPath = {'PATH': '/usr/bin:/bin'};

/// Runs a command and fails the test with what it said when it cannot run.
ProcessResult run(
  String command,
  List<String> arguments, {
  Map<String, String>? environment,
}) {
  final result = Process.runSync(command, arguments, environment: environment);
  if (result.exitCode != 0) {
    fail('$command exited ${result.exitCode}: ${result.stderr}');
  }
  return result;
}

/// Runs git in the repository.
void git(Directory repo, List<String> arguments) =>
    run('git', ['-C', repo.path, ...arguments], environment: toolsPath);

/// A small repository with nothing committed yet, laid out like the app around
/// its tool/ directory: the build phases find the scripts through SRCROOT.
Directory releaseLine(String app) {
  final repo = Directory.systemTemp.createTempSync('kode_mobile_version_');
  addTearDown(() => repo.deleteSync(recursive: true));
  git(repo, ['init', '--quiet', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Kode tests']);
  git(repo, ['config', 'user.email', 'kode@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  // The developer's hooks, such as Git LFS's, are not this repository's.
  git(repo, ['config', 'core.hooksPath', '${repo.path}/no-hooks']);
  Directory('${repo.path}/Runner').createSync();
  Directory('${repo.path}/tool').createSync();
  for (final script in ['build_number.sh', 'version_name.sh']) {
    File('$app/tool/$script').copySync('${repo.path}/tool/$script');
  }
  return repo;
}

/// Adds a commit that carries the tags, annotated when asked.
void commit(
  Directory repo, {
  List<String> tags = const [],
  bool annotated = false,
}) {
  final file = File('${repo.path}/tool/commits');
  final count =
      (file.existsSync() ? int.parse(file.readAsStringSync()) : 0) + 1;
  file.writeAsStringSync('$count');
  git(repo, ['add', 'tool']);
  git(repo, ['commit', '--quiet', '-m', 'commit $count']);
  for (final tag in tags) {
    git(repo, [
      'tag',
      if (annotated) ...['--annotate', '--message', tag],
      tag,
    ]);
  }
}

/// What version_name.sh says in the repository, or its refusal.
ProcessResult askVersionName(Directory repo) => Process.runSync('sh', [
  '${repo.path}/tool/version_name.sh',
], environment: toolsPath);

/// The version name the script gives the repository.
String versionName(Directory repo) {
  final answer = askVersionName(repo);
  if (answer.exitCode != 0) fail('${answer.stderr}');
  return (answer.stdout as String).trim();
}

/// The two build phases that write a version into an Info.plist, as the project
/// stores them: the Watch target's and the Runner target's.
({String watch, String app}) versionPhases(String appDirectory) {
  final project = File(
    '$appDirectory/ios/Runner.xcodeproj/project.pbxproj',
  ).readAsStringSync();
  final phases = shellScripts(
    project,
  ).where((script) => script.contains('tool/build_number.sh')).toList();
  expect(
    phases,
    hasLength(2),
    reason: 'one phase writes the version per target',
  );
  final watch = phases.singleWhere(
    (script) => !script.contains('KodeWatch.app'),
  );
  final app = phases.singleWhere((script) => script.contains('KodeWatch.app'));
  return (watch: watch, app: app);
}

/// The scripts of every shell build phase of the project, with the escapes of
/// the project file read.
List<String> shellScripts(String project) {
  const opening = 'shellScript = "';
  final scripts = <String>[];
  for (
    var at = project.indexOf(opening);
    at >= 0;
    at = project.indexOf(opening, at + 1)
  ) {
    at += opening.length;
    final script = StringBuffer();
    while (project[at] != '"') {
      if (project[at] == r'\') {
        // Xcode writes a newline as `\n` and a quote as `\"`.
        script.write(project[at + 1] == 'n' ? '\n' : project[at + 1]);
        at += 2;
      } else {
        script.write(project[at]);
        at++;
      }
    }
    scripts.add(script.toString());
  }
  return scripts;
}

/// Runs a build phase on the target's Info.plist the way Xcode does. The
/// product is built under `out/`, with the scripts where the app keeps them.
void buildPhase(
  String phase,
  Directory repo,
  String appDirectory,
  String target,
) {
  final out = '${repo.path}/out';
  Directory('$out/$target.app').createSync(recursive: true);
  File(
    '$appDirectory/ios/$target/Info.plist',
  ).copySync('$out/$target.app/Info.plist');
  run(
    '/bin/sh',
    ['-c', phase],
    environment: {
      ...toolsPath,
      'SRCROOT': '${repo.path}/Runner',
      'TARGET_BUILD_DIR': out,
      'INFOPLIST_PATH': '$target.app/Info.plist',
      'WRAPPER_NAME': '$target.app',
      'KODE_MOBILE_BUILD_NUMBER': '1798114457',
    },
  );
}

/// The two version keys of a built Info.plist.
Map<String, String> versionOf(String plist) {
  final info =
      jsonDecode(
            run('/usr/bin/plutil', [
                  '-convert',
                  'json',
                  '-o',
                  '-',
                  plist,
                ]).stdout
                as String,
          )
          as Map<String, dynamic>;
  return {
    'CFBundleShortVersionString': info['CFBundleShortVersionString'] as String,
    'CFBundleVersion': info['CFBundleVersion'] as String,
  };
}
