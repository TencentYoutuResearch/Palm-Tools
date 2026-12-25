import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/platform/app_version.dart';

void main() {
  test('a build number that names a moment reads as that moment', () {
    const version = AppVersion(name: '0.3.1-rc.2', build: '1798114457');
    expect(
      version.builtAt,
      DateTime.fromMillisecondsSinceEpoch(1798114457 * 1000),
    );
  });

  test('a build number pinned by hand or unreadable names no moment', () {
    expect(const AppVersion(name: '0.3.1-rc.2', build: '42').builtAt, isNull);
    expect(const AppVersion(name: '0.3.1-rc.2', build: 'abc').builtAt, isNull);
  });

  test('the version is what the native app answers about its package', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    const channel = MethodChannel('kode/app');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    final methods = <String>[];
    messenger.setMockMethodCallHandler(channel, (call) async {
      methods.add(call.method);
      return {'version': '0.3.1-rc.2', 'build': '1798114457'};
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
    final container = ProviderContainer();
    addTearDown(container.dispose);

    final version = await container.read(appVersionProvider.future);
    expect(version?.name, '0.3.1-rc.2');
    expect(version?.build, '1798114457');
    expect(methods, ['appVersion']);
  });

  test('without a native app there is no version to show', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    final container = ProviderContainer();
    addTearDown(container.dispose);
    expect(await container.read(appVersionProvider.future), isNull);
  });
}
