import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/memory.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/memory/memory_screen.dart';
import 'package:kode_mobile/src/ui/pa/pa_cockpit_screen.dart';
import 'package:kode_mobile/src/ui/sessions/sessions_screen.dart';

Endpoint endpoint(String url) => Endpoint(
  serverUrl: url,
  token: 'test-token',
  deviceId: 'desktop',
  deviceName: 'Desktop',
  workerId: 'worker',
  serverKind: Endpoint.relayKind,
);

class MemoryApi extends ApiClient {
  MemoryApi() : super(endpoint('https://relay.example.com'));

  bool reviewed = false;
  String? query;

  @override
  Future<List<SessionDto>> listSessions() async => [];

  @override
  Future<List<MemoryItem>> listPendingMemories() async => [
    if (!reviewed)
      MemoryItem.fromJson({
        'id': 'pending-1',
        'title': 'Review this fact',
        'body': '**Important**',
      }),
  ];

  @override
  Future<MemoryReviewResult> reviewMemory(
    String id,
    MemoryVerdict verdict, {
    String? reason,
    String? title,
    String? body,
    String? scope,
    List<String>? tags,
  }) async {
    expect(id, 'pending-1');
    expect(verdict, MemoryVerdict.approve);
    reviewed = true;
    return MemoryReviewResult.fromJson({'remaining_pending': 0});
  }

  @override
  Future<List<MemoryItem>> listRecentMemories({
    int? limit,
    int? sinceHours,
    String? scope,
  }) async => [
    MemoryItem.fromJson({'id': 'recent-1', 'title': 'Recent fact'}),
  ];

  @override
  Future<List<MemoryItem>> searchMemories(
    String query, {
    String? scope,
    int? topK,
  }) async {
    this.query = query;
    return [
      MemoryItem.fromJson({
        'id': 'hit-1',
        'title': 'Matching fact',
        'body': 'Full fact body',
      }),
    ];
  }
}

class _LoopbackHttpOverrides extends HttpOverrides {}

void main() {
  test(
    'memory routes forward routing headers, query parameters and all verdicts',
    () async {
      await HttpOverrides.runWithHttpOverrides(() async {
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        addTearDown(() => server.close(force: true));
        final queries = <Uri>[];
        final reviews = <Object?>[];
        server.listen((request) async {
          if (request.uri.path == '/healthz') {
            await request.response.close();
            return;
          }
          expect(request.headers.value('authorization'), 'Bearer test-token');
          expect(request.headers.value('X-Kode-Device-Id'), 'desktop');
          expect(request.headers.value('X-Kode-Worker-Id'), 'worker');
          queries.add(request.uri);
          request.response.headers.contentType = ContentType.json;
          final body = switch (request.uri.path) {
            '/api/v1/memory/pending' => {
              'pending': [
                {'id': 'a', 'body': 'Markdown', 'confidence': 0.95},
              ],
            },
            '/api/v1/memory/search' => {
              'hits': [
                {'id': 'b', 'snippet': 'Search snippet'},
              ],
            },
            '/api/v1/memory/recent' => {
              'items': [
                {'id': 'c', 'title': 'Recent'},
              ],
            },
            '/api/v1/memory/pending/a/review' => {
              'outcome': 'approved',
              'remaining_pending': 2,
              'author_energy': 12.5,
            },
            _ => throw StateError('Unexpected path'),
          };
          if (request.method == 'POST') {
            reviews.add(jsonDecode(await utf8.decoder.bind(request).join()));
          }
          request.response.write(jsonEncode(body));
          await request.response.close();
        });
        final api = ApiClient(endpoint('http://127.0.0.1:${server.port}'));
        expect((await api.listPendingMemories()).single.body, 'Markdown');
        expect(
          (await api.searchMemories(
            'a b',
            scope: 'shared',
            topK: 4,
          )).single.body,
          'Search snippet',
        );
        expect(
          (await api.listRecentMemories(
            limit: 5,
            sinceHours: 24,
            scope: 'shared',
          )).single.title,
          'Recent',
        );
        expect(queries[1].queryParameters, {
          'q': 'a b',
          'scope': 'shared',
          'top_k': '4',
        });
        expect(queries[2].queryParameters, {
          'limit': '5',
          'since_hours': '24',
          'scope': 'shared',
        });
        for (final verdict in MemoryVerdict.values) {
          final result = await api.reviewMemory(
            'a',
            verdict,
            title: 'Edited',
            body: 'New body',
            scope: 'shared',
            tags: ['mobile'],
          );
          expect(result.remainingPending, 2);
          expect(result.authorEnergy, 12.5);
        }
        expect(reviews, [
          {
            'verdict': {'kind': 'approve'},
          },
          {
            'verdict': {
              'kind': 'reject',
              'reason': 'Rejected from Kode Mobile',
            },
          },
          {
            'verdict': {
              'kind': 'blacklist',
              'reason': 'Blacklisted from Kode Mobile',
            },
          },
          {
            'verdict': {
              'kind': 'edit_then_approve',
              'title': 'Edited',
              'body': 'New body',
              'scope': 'shared',
              'tags': ['mobile'],
            },
          },
        ]);
      }, _LoopbackHttpOverrides());
    },
  );

  testWidgets(
    'sessions badge follows live memory events, review and library search',
    (tester) async {
      final api = MemoryApi();
      final events = StreamController<Envelope>();
      addTearDown(events.close);
      final router = GoRouter(
        routes: [
          GoRoute(path: '/', builder: (_, _) => const SessionsScreen()),
          GoRoute(path: '/pa', builder: (_, _) => const PaCockpitScreen()),
          GoRoute(path: '/memory', builder: (_, _) => const MemoryScreen()),
        ],
      );
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            endpointProvider.overrideWith((ref) => api.endpoint),
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => events.stream),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
      // Top bar no longer carries a standalone memory icon; PA Hub aggregates it.
      expect(find.byKey(const ValueKey('sessions-memory-button')), findsNothing);
      final paEntry = find.byKey(const ValueKey('pa-entry-card'));
      expect(paEntry, findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('pa-entry-pending-badge')),
          matching: find.text('1'),
        ),
        findsOneWidget,
      );
      events.add(
        Envelope.fromJson({
          'type': 'memory.pending',
          'session_id': 0,
          'ts': 1,
          'payload': {'count': 3},
        }),
      );
      await tester.pumpAndSettle();
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('pa-entry-pending-badge')),
          matching: find.text('3'),
        ),
        findsOneWidget,
      );
      await tester.tap(paEntry);
      await tester.pumpAndSettle();
      // PA's standards tab no longer mixes in shared memory review; it only
      // offers a jump entry to the standalone /memory route.
      await tester.tap(find.byKey(const ValueKey('pa-seg-memory')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('pa-open-shared-memory')), findsOneWidget);
      expect(find.byKey(const ValueKey('pa-mem-sub-pending')), findsNothing);
      expect(find.byKey(const ValueKey('pa-mem-sub-library')), findsNothing);
      expect(find.text('Review this fact'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('pa-open-shared-memory')));
      await tester.pumpAndSettle();
      expect(find.byType(MemoryScreen), findsOneWidget);
      expect(find.textContaining('Pending Review'), findsOneWidget);
      expect(find.text('Review this fact'), findsOneWidget);
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();
      expect(find.text('No memories waiting for review'), findsOneWidget);
      await tester.tap(find.text('Memory Library'));
      await tester.pumpAndSettle();
      expect(find.text('Recent fact'), findsOneWidget);
      await tester.enterText(
        find.byKey(const ValueKey('memory-search-input')),
        'fact',
      );
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pumpAndSettle();
      expect(api.query, 'fact');
      await tester.tap(find.text('Matching fact'));
      await tester.pumpAndSettle();
      expect(find.text('Full fact body', findRichText: true), findsOneWidget);
      router.go('/');
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('pa-entry-pending-badge')), findsNothing);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
