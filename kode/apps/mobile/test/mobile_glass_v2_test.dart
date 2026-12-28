import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/model_quota.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/model_quotas.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/appearance.dart';
import 'package:kode_mobile/src/ui/appearance_settings.dart';
import 'package:kode_mobile/src/ui/devices/devices_screen.dart';
import 'package:kode_mobile/src/ui/glass.dart';
import 'package:kode_mobile/src/ui/glass_picker.dart';
import 'package:kode_mobile/src/ui/glass_tabs.dart';
import 'package:kode_mobile/src/ui/model_quotas_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_workspace.dart';
import 'package:kode_mobile/src/ui/sessions/speech_locale.dart';
import 'package:kode_mobile/src/ui/settings_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';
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
      await tester.pump();
    }

    CustomPainter? orbPainter() {
      for (final paint in tester.widgetList<CustomPaint>(
        find.descendant(
          of: find.byType(GlassScaffold),
          matching: find.byType(CustomPaint),
        ),
      )) {
        if (debugGlassOrbPhase(paint.painter) != null) return paint.painter;
      }
      return null;
    }

    await build(enabled: true, reduced: false);
    final activePainter = orbPainter();
    expect(activePainter, isNotNull);
    final phaseBefore = debugGlassOrbPhase(activePainter)!;
    await tester.pump(glassOrbFrameInterval);
    expect(debugGlassOrbPhase(activePainter)!, greaterThan(phaseBefore));

    await build(enabled: true, reduced: true);
    expect(orbPainter(), isNull);
    expect(tester.binding.hasScheduledFrame, isFalse);

    await build(enabled: false, reduced: false);
    expect(orbPainter(), isNull);
    expect(tester.binding.hasScheduledFrame, isFalse);
  });

  testWidgets('glass tabs use Sessions/Remote/Settings with instant switch', (
    tester,
  ) async {
    final router = GoRouter(
      initialLocation: '/sessions',
      routes: [
        ShellRoute(
          builder: (_, state, child) =>
              GlassTabs(path: state.uri.path, child: child),
          routes: [
            for (final path in ['/sessions', '/devices', '/settings'])
              GoRoute(
                path: path,
                pageBuilder: (_, state) =>
                    NoTransitionPage(key: state.pageKey, child: Text(path)),
              ),
            GoRoute(
              path: '/sessions/42',
              builder: (_, _) => const Text('/sessions/42'),
            ),
            GoRoute(path: '/quotas', redirect: (_, _) => '/settings'),
          ],
        ),
      ],
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(MaterialApp.router(routerConfig: router));
    expect(find.text('Sessions'), findsOneWidget);
    expect(find.text('Remote'), findsOneWidget);
    expect(find.text('Settings'), findsOneWidget);
    expect(find.text('Quotas'), findsNothing);

    await tester.tap(find.text('Remote'));
    // Instant switch: one frame is enough, backed by NoTransitionPage.
    await tester.pump();
    expect(find.text('/devices'), findsOneWidget);
    final remoteCtx = tester.element(find.text('/devices'));
    expect(ModalRoute.of(remoteCtx)?.settings, isA<NoTransitionPage<void>>());

    await tester.tap(find.text('Settings'));
    await tester.pump();
    expect(find.text('/settings'), findsOneWidget);
    final settingsCtx = tester.element(find.text('/settings'));
    expect(ModalRoute.of(settingsCtx)?.settings, isA<NoTransitionPage<void>>());

    // Legacy /quotas route redirects cleanly to Settings.
    router.go('/quotas');
    await tester.pumpAndSettle();
    expect(find.text('/settings'), findsOneWidget);

    // Detail routes hide the floating tab dock.
    router.go('/sessions/42');
    await tester.pumpAndSettle();
    expect(find.text('Remote'), findsNothing);
  });

  testWidgets('glass tabs show Chinese labels 会话/远程/设置', (tester) async {
    final router = GoRouter(
      initialLocation: '/sessions',
      routes: [
        ShellRoute(
          builder: (_, state, child) =>
              GlassTabs(path: state.uri.path, child: child),
          routes: [
            for (final path in ['/sessions', '/devices', '/settings'])
              GoRoute(
                path: path,
                pageBuilder: (_, state) =>
                    NoTransitionPage(key: state.pageKey, child: Text(path)),
              ),
          ],
        ),
      ],
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(
      MaterialApp.router(
        locale: const Locale('zh'),
        supportedLocales: const [Locale('en'), Locale('zh')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        routerConfig: router,
      ),
    );
    expect(find.text('会话'), findsOneWidget);
    expect(find.text('远程'), findsOneWidget);
    expect(find.text('设置'), findsOneWidget);
  });

  test('sessionWorkspaceRoute uses NoTransitionPage on /sessions only', () {
    final route = sessionWorkspaceRoute();
    expect(route.pageBuilder, isNotNull);
    final children = route.routes.whereType<GoRoute>().toList();
    expect(children.map((r) => r.path), containsAll(['new', ':id']));
    for (final child in children) {
      expect(child.pageBuilder, isNull);
      expect(child.builder, isNotNull);
    }
  });

  testWidgets(
    'SettingsScreen pins Subscription Quotas on top and uses GlassPicker',
    (tester) async {
      SharedPreferences.setMockInitialValues({});
      final endpoint = Endpoint(
        serverUrl: 'https://desktop.example',
        token: 'test-token',
        deviceId: 'desktop',
        deviceName: 'Mac Studio',
      );
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => endpoint),
            savedEndpointsProvider.overrideWith((ref) => [endpoint]),
          ],
          child: MaterialApp(
            theme: KillLaTheme.dark(),
            home: const SettingsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Subscription Quotas sits above Appearance; remote device management is
      // separated out to the Remote tab.
      final quotasTop = tester.getTopLeft(find.byType(ModelQuotasSection)).dy;
      final appearanceTop = tester
          .getTopLeft(find.byType(AppearanceSettings))
          .dy;
      expect(quotasTop, lessThan(appearanceTop));
      expect(find.text('Paired devices'), findsNothing);
      expect(find.text('Add device with QR code'), findsNothing);
      expect(find.byType(DropdownButton<SpeechInputLanguage>), findsNothing);

      // Dictation language uses the Apple GlassPicker and updates speech.
      final speechPicker = find.byKey(const ValueKey('settings-speech-picker'));
      await tester.scrollUntilVisible(speechPicker, 200);
      await tester.pumpAndSettle();
      expect(find.byType(GlassPicker<SpeechInputLanguage>), findsOneWidget);
      await tester.tap(speechPicker);
      await tester.pumpAndSettle();

      final speechMenu = find.byKey(
        const ValueKey('settings-speech-picker-menu'),
      );
      expect(speechMenu, findsOneWidget);
      expect(
        find.descendant(of: speechMenu, matching: find.byType(BackdropFilter)),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: speechMenu,
          matching: find.byIcon(Icons.check_rounded),
        ),
        findsOneWidget,
      );
      await tester.tap(
        find.descendant(of: speechMenu, matching: find.text('English')),
      );
      await tester.pumpAndSettle();
      expect(
        find.descendant(of: speechPicker, matching: find.text('English')),
        findsOneWidget,
      );
    },
  );

  testWidgets('Remote tab isolates device management from Settings', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final endpoint = Endpoint(
      serverUrl: 'https://desktop.example',
      token: 'test-token',
      deviceId: 'desktop',
      deviceName: 'Mac Studio',
    );
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          endpointProvider.overrideWith((ref) => endpoint),
          savedEndpointsProvider.overrideWith((ref) => [endpoint]),
        ],
        child: MaterialApp(
          theme: KillLaTheme.dark(),
          home: const DevicesScreen(asRemoteTab: true),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Remote'), findsOneWidget);
    expect(find.text('Paired devices'), findsOneWidget);
    expect(find.text('Add device with QR code'), findsOneWidget);
    expect(find.byKey(const ValueKey('remote-refresh-button')), findsOneWidget);
    expect(find.byType(ModelQuotasSection), findsNothing);
    expect(find.byType(AppearanceSettings), findsNothing);
  });
}
