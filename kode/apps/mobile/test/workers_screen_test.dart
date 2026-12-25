import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/endpoint_storage.dart';
import 'package:kode_mobile/src/ui/devices/workers_screen.dart';

void main() {
  testWidgets('Worker selector persists the selected monitor target', (
    tester,
  ) async {
    final endpoint = Endpoint(
      serverUrl: 'https://sync.example.com',
      token: 'token',
      deviceId: 'worker-a',
      deviceName: 'Office Mac',
    );
    final workers = [
      const WorkerDto(
        workerId: 'worker-a',
        name: 'Office Mac',
        online: true,
        lastSeenAt: 1,
        kodeVersion: '0.2.2',
        os: 'macos',
        arch: 'arm64',
        inventoryCapable: true,
        bound: true,
      ),
      const WorkerDto(
        workerId: 'worker-b',
        name: 'Lab PC',
        online: true,
        lastSeenAt: 2,
        kodeVersion: '0.2.2',
        os: 'linux',
        arch: 'x86_64',
        inventoryCapable: true,
        bound: false,
      ),
    ];
    final storage = _MemoryEndpointStorage(
      EndpointCollection(endpoints: [endpoint], activeKey: endpoint.storageKey),
    );
    final container = ProviderContainer(
      overrides: [
        endpointProvider.overrideWith((ref) => endpoint),
        savedEndpointsProvider.overrideWith((ref) => [endpoint]),
        endpointStorageProvider.overrideWithValue(storage),
        workersProvider.overrideWith((ref) async => workers),
      ],
    );
    addTearDown(container.dispose);
    final router = GoRouter(
      initialLocation: '/workers',
      routes: [
        GoRoute(path: '/workers', builder: (_, _) => const WorkersScreen()),
        GoRoute(
          path: '/sessions',
          builder: (_, _) => const Scaffold(body: Text('sessions')),
        ),
      ],
    );
    addTearDown(router.dispose);

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(routerConfig: router),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(RefreshIndicator), findsOneWidget);
    await tester.tap(find.text('Lab PC'));
    await tester.pumpAndSettle();

    expect(container.read(endpointProvider)?.activeWorkerId, 'worker-b');
    expect(container.read(endpointProvider)?.activeWorkerName, 'Lab PC');
    expect(storage.saved.activeWorkerId, 'worker-b');
    expect(find.text('sessions'), findsOneWidget);
  });

  _workerGuardrails();
}

class _MemoryEndpointStorage extends EndpointStorage {
  _MemoryEndpointStorage(this.collection);

  EndpointCollection collection;

  Endpoint get saved => collection.active!;

  @override
  Future<EndpointCollection> loadCollection() async => collection;

  @override
  Future<void> save(Endpoint endpoint) async {
    collection = collection.upsert(endpoint);
  }

  @override
  Future<void> activate(String key) async {
    collection = collection.activate(key);
  }
}

/// A sync server whose offline host removal is scripted.
class _FakeApi extends ApiClient {
  _FakeApi(super.endpoint);

  bool conflict = false;
  final removed = <String>[];

  @override
  Future<void> removeWorker(String workerId) async {
    if (conflict) throw ApiException(409, 'conflict', 'worker is online');
    removed.add(workerId);
  }
}

final _offlineWorkers = [
  const WorkerDto(
    workerId: 'worker-a',
    name: 'Office Mac',
    online: true,
    lastSeenAt: 1,
    kodeVersion: '0.2.2',
    os: 'macos',
    arch: 'arm64',
    inventoryCapable: true,
    bound: true,
  ),
  const WorkerDto(
    workerId: 'worker-b',
    name: 'Lab PC',
    online: false,
    lastSeenAt: 2,
    kodeVersion: '0.2.2',
    os: 'linux',
    arch: 'x86_64',
    inventoryCapable: true,
    bound: false,
  ),
];

Future<_FakeApi> _showWorkers(
  WidgetTester tester, {
  Locale locale = const Locale('en'),
}) async {
  final endpoint = Endpoint(
    serverUrl: 'https://sync.example.com',
    token: 'token',
    deviceId: 'worker-a',
    deviceName: 'Office Mac',
  );
  final api = _FakeApi(endpoint);
  await tester.pumpWidget(
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        endpointProvider.overrideWith((ref) => endpoint),
        savedEndpointsProvider.overrideWith((ref) => [endpoint]),
        apiClientProvider.overrideWithValue(api),
        workersProvider.overrideWith((ref) async => _offlineWorkers),
      ],
      child: MaterialApp(
        locale: locale,
        supportedLocales: const [Locale('en'), Locale('zh')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        home: const WorkersScreen(),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return api;
}

void _workerGuardrails() {
  testWidgets('an offline host can be removed after a confirmation', (
    tester,
  ) async {
    final api = await _showWorkers(tester);
    expect(find.byTooltip('Actions for Lab PC'), findsOneWidget);
    await tester.tap(find.byTooltip('Actions for Lab PC'));
    await tester.pumpAndSettle();
    expect(find.text('Remove offline host…'), findsOneWidget);
    await tester.tap(find.text('Remove offline host…'));
    await tester.pumpAndSettle();
    expect(find.text('Remove Lab PC from sync server?'), findsOneWidget);
    await tester.tap(find.text('Remove device'));
    await tester.pumpAndSettle();
    expect(api.removed, ['worker-b']);
    expect(find.textContaining('Removed offline host Lab PC'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a 409 says the host came back online, inline', (tester) async {
    final api = await _showWorkers(tester)..conflict = true;
    await tester.tap(find.byTooltip('Actions for Lab PC'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Remove offline host…'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Remove device'));
    await tester.pumpAndSettle();
    expect(api.removed, isEmpty);
    expect(find.textContaining('This host is online now'), findsOneWidget);
  });

  testWidgets('the page reads in the device language', (tester) async {
    await _showWorkers(tester, locale: const Locale('zh'));
    expect(find.text('主机'), findsWidgets);
    expect(find.text('管理设备'), findsOneWidget);
    expect(find.textContaining('离线'), findsOneWidget);
  });
}
