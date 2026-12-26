import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/model_quota.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/model_quotas.dart';
import 'package:kode_mobile/src/ui/appearance.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/glass_tabs.dart';
import 'package:kode_mobile/src/ui/sessions/speech_locale.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _RealHttp extends HttpOverrides {}

class _QuotaApi extends ApiClient {
  _QuotaApi()
    : super(
        Endpoint(
          serverUrl: 'https://desktop.example',
          token: 'test-token',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );

  final calls = <bool>[];

  @override
  Future<ModelQuotaSnapshot?> modelQuota({bool force = false}) async {
    calls.add(force);
    return null;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test(
    'appearance restores mode, accent, animation and voice preferences',
    () async {
      SharedPreferences.setMockInitialValues({});
      final first = GlassAppearance();
      await first.load();
      expect(first.accent, const Color(0xFF3B66F5));
      expect(first.darkAccent, const Color(0xFF8AB4F8));
      await first.update(
        mode: ThemeMode.dark,
        accent: glassPresets.last,
        animate: false,
        speech: SpeechInputLanguage.english,
      );
      final next = GlassAppearance();
      await next.load();
      expect(next.mode, ThemeMode.dark);
      expect(next.accent, glassPresets.last);
      expect(next.darkAccent, isNot(next.accent));
      expect(next.orbPalette.toSet(), hasLength(3));
      expect(next.animate, isFalse);
      expect(next.speech, SpeechInputLanguage.english);
      first.dispose();
      next.dispose();
    },
  );

  test(
    'quota requests coalesce, cool down and record unsupported quietly',
    () async {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final api = _QuotaApi();
      final notifier = container.read(modelQuotasProvider.notifier);
      await Future.wait([notifier.load(api, force: true), notifier.load(api)]);
      await notifier.load(api, force: true);
      expect(api.calls, [true]);
      final entry = container.read(
        modelQuotasProvider,
      )[quotaDeviceKey(api.endpoint)]!;
      expect(entry.unsupported, isTrue);
      expect(entry.offline, isFalse);
    },
  );

  test(
    'quota HTTP 404 is silent and force reaches the desktop route',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      server.listen((request) {
        if (request.uri.path == '/healthz') {
          request.response.write('ok');
          request.response.close();
          return;
        }
        expect(request.uri.path, '/api/v1/model-quota');
        expect(request.uri.queryParameters['force'], '1');
        request.response.statusCode = HttpStatus.notFound;
        request.response.close();
      });
      final api = ApiClient(
        Endpoint(
          serverUrl: 'http://127.0.0.1:${server.port}',
          token: 'test-token',
          deviceId: 'desktop',
          deviceName: 'Desktop',
        ),
      );
      expect(
        await HttpOverrides.runWithHttpOverrides(
          () => api.modelQuota(force: true),
          _RealHttp(),
        ),
        isNull,
      );
    },
  );

  testWidgets('orb ticker stops with switch or reduced motion', (tester) async {
    Future<void> build({required bool enabled, required bool reduced}) async {
      await tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: MediaQueryData(disableAnimations: reduced),
            child: GlassMotion(
              enabled: enabled,
              palette: glassPresets.take(3).toList(),
              child: const GlassScaffold(body: SizedBox.expand()),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(seconds: 1));
    }

    await build(enabled: true, reduced: false);
    expect(tester.binding.hasScheduledFrame, isTrue);
    await build(enabled: true, reduced: true);
    expect(tester.binding.hasScheduledFrame, isFalse);
    await build(enabled: false, reduced: false);
    expect(tester.binding.hasScheduledFrame, isFalse);
  });

  testWidgets('glass tabs navigate and stay out of the detail canvas', (
    tester,
  ) async {
    final router = GoRouter(
      initialLocation: '/sessions',
      routes: [
        ShellRoute(
          builder: (_, state, child) =>
              GlassTabs(path: state.uri.path, child: child),
          routes: [
            for (final path in [
              '/sessions',
              '/quotas',
              '/devices',
              '/sessions/42',
            ])
              GoRoute(path: path, builder: (_, _) => Text(path)),
          ],
        ),
      ],
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(MaterialApp.router(routerConfig: router));
    await tester.tap(find.text('Quotas'));
    await tester.pumpAndSettle();
    expect(find.text('/quotas'), findsOneWidget);
    await tester.tap(find.text('Settings'));
    await tester.pumpAndSettle();
    expect(find.text('/devices'), findsOneWidget);
    router.go('/sessions/42');
    await tester.pumpAndSettle();
    expect(find.text('Quotas'), findsNothing);
  });
}
