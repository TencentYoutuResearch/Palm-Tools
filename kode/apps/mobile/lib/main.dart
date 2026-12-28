// kode mobile companion — 中心服务绑定、session 列表和会话详情入口。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import 'src/api/account_client.dart';
import 'src/l10n/app_strings.dart';
import 'src/platform/watch_link.dart';
import 'src/state/providers.dart';
import 'src/ui/login/login_screen.dart';
import 'src/ui/bots/bot_tasks_screen.dart';
import 'src/ui/memory/memory_screen.dart';
import 'src/ui/pa/pa_cockpit_screen.dart';
import 'src/ui/pa/pa_memory_screen.dart';
import 'src/ui/pair/pair_screen.dart';
import 'src/ui/devices/account_sessions_screen.dart';
import 'src/ui/devices/bindings_screen.dart';
import 'src/ui/devices/devices_screen.dart';
import 'src/ui/devices/workers_screen.dart';
import 'src/ui/sessions/session_workspace.dart';
import 'src/ui/theme.dart';
import 'src/ui/appearance.dart';
import 'src/ui/glass_tabs.dart';
import 'src/ui/settings_screen.dart';
import 'src/ui/glass.dart';

void main() {
  runApp(const ProviderScope(child: KodeApp()));
}

final _routerProvider = Provider<GoRouter>((ref) {
  return GoRouter(
    initialLocation: '/loading',
    redirect: (context, state) {
      final loc = state.matchedLocation;
      final boot = ref.read(endpointBootstrapProvider);
      final ep = ref.read(endpointProvider);
      if (boot.isLoading) {
        return loc == '/loading' ? null : '/loading';
      }
      if (ep == null) {
        // Unbound phones may pair by QR or sign in; a signed-in phone picks
        // an account desktop on /devices.
        final signedIn = ref.read(accountProvider) != null;
        if (loc == '/pair' || loc == '/login') return null;
        // Account session and QR binding management stay reachable whatever
        // the current endpoint is; their own screens degrade on older servers.
        if (loc == '/devices/sessions' || loc == '/devices/bindings') {
          return null;
        }
        if ((loc == '/devices' || loc == '/remote') && signedIn) return null;
        return signedIn ? '/devices' : '/pair';
      }
      if (loc == '/devices/sessions' || loc == '/devices/bindings') {
        return null;
      }
      if (loc == '/pair' && state.uri.queryParameters['add'] == '1') {
        return null;
      }
      // 已配对:/loading 或 /pair 跳 /sessions;其它(/sessions, /sessions/:id)放过
      if (loc == '/loading' || loc == '/pair') return '/sessions';
      return null;
    },
    refreshListenable: _RouterRefresh(ref),
    routes: [
      GoRoute(path: '/loading', builder: (_, _) => const _LoadingScreen()),
      GoRoute(
        path: '/pair',
        builder: (_, state) => PairScreen(
          key: ValueKey(state.uri),
          openScanner: state.uri.queryParameters['scan'] == '1',
          pendingLogin: state.extra is QrLoginHandoff
              ? state.extra as QrLoginHandoff
              : null,
        ),
      ),
      GoRoute(
        path: '/login',
        builder: (_, state) => LoginScreen(
          pendingLogin: state.extra is QrLoginHandoff
              ? state.extra as QrLoginHandoff
              : null,
        ),
      ),
      GoRoute(
        path: '/devices/sessions',
        builder: (_, _) => const AccountSessionsScreen(),
      ),
      GoRoute(
        path: '/devices/bindings',
        builder: (_, _) => const BindingsScreen(),
      ),
      GoRoute(path: '/workers', builder: (_, _) => const WorkersScreen()),
      GoRoute(path: '/memory', builder: (_, _) => const MemoryScreen()),
      GoRoute(
        path: '/pa',
        builder: (_, state) => PaCockpitScreen(
          initialTab: parsePaCockpitTab(state.uri.queryParameters['tab']),
          initialMemorySubTab: parsePaMemorySubTab(
            state.uri.queryParameters['sub'],
          ),
        ),
        routes: [
          GoRoute(
            path: 'memory',
            builder: (_, _) => const PaMemoryScreen(),
          ),
        ],
      ),
      GoRoute(
        path: '/bots/tasks',
        builder: (_, _) => const BotTasksScreen(),
        routes: [
          GoRoute(
            path: ':taskId',
            builder: (_, state) => BotTaskDetailScreen(
              taskId: state.pathParameters['taskId'] ?? '',
            ),
          ),
        ],
      ),
      ShellRoute(
        builder: (context, state, child) => ref.read(endpointProvider) == null
            ? child
            : GlassTabs(path: state.uri.path, child: child),
        routes: [
          sessionWorkspaceRoute(),
          GoRoute(
            path: '/devices',
            pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey,
              child: const DevicesScreen(asRemoteTab: true),
            ),
          ),
          GoRoute(
            path: '/settings',
            pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey,
              child: const SettingsScreen(),
            ),
          ),
          // Legacy route compatibility: quotas now sit at the top of Settings,
          // and /remote aliases the Remote devices tab.
          GoRoute(path: '/quotas', redirect: (_, _) => '/settings'),
          GoRoute(path: '/remote', redirect: (_, _) => '/devices'),
        ],
      ),
    ],
  );
});

class _RouterRefresh extends ChangeNotifier {
  _RouterRefresh(this.ref) {
    _epSub = ref.listen(endpointProvider, (_, _) => notifyListeners());
    _bootSub = ref.listen(
      endpointBootstrapProvider,
      (_, _) => notifyListeners(),
    );
    _accountSub = ref.listen(accountProvider, (previous, next) {
      if ((previous == null) != (next == null)) notifyListeners();
    });
  }
  final Ref ref;
  late final ProviderSubscription _epSub;
  late final ProviderSubscription _bootSub;
  late final ProviderSubscription _accountSub;

  @override
  void dispose() {
    _epSub.close();
    _bootSub.close();
    _accountSub.close();
    super.dispose();
  }
}

class _LoadingScreen extends StatelessWidget {
  const _LoadingScreen();
  @override
  Widget build(BuildContext context) {
    return GlassScaffold(
      body: const Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            CircularProgressIndicator(),
            SizedBox(height: 16),
            Text('Connecting…', style: TextStyle(fontWeight: FontWeight.w600)),
          ],
        ),
      ),
    );
  }
}

class KodeApp extends ConsumerStatefulWidget {
  const KodeApp({super.key});

  @override
  ConsumerState<KodeApp> createState() => _KodeAppState();
}

class _KodeAppState extends ConsumerState<KodeApp> {
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    // Account desktops stream only while this app is visible.
    _lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        final foreground = state == AppLifecycleState.resumed;
        final current = ref.read(appForegroundProvider);
        if (state == AppLifecycleState.inactive || current == foreground) {
          return;
        }
        ref.read(appForegroundProvider.notifier).state = foreground;
        if (foreground) {
          unawaited(ref.read(accountProvider.notifier).ensureFresh());
        }
      },
    );
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    ref.watch(endpointBootstrapProvider);
    ref.watch(watchLinkProvider);
    final router = ref.watch(_routerProvider);

    final appearance = ref.watch(appearanceProvider);
    return MaterialApp.router(
      title: 'kode',
      themeMode: appearance.mode,
      theme: KillLaTheme.light(appearance.accent),
      darkTheme: KillLaTheme.dark(appearance.darkAccent),
      builder: (context, child) => GlassMotion(
        enabled: appearance.animate,
        palette: appearance.orbPalette,
        child: child!,
      ),
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      supportedLocales: [
        for (final code in AppStrings.languageCodes) Locale(code),
      ],
      routerConfig: router,
    );
  }
}
