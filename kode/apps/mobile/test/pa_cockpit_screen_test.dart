import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/bots/bot_avatar.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/ui/pa/pa_dispatches_sheet.dart';

void main() {
  testWidgets('partner selection carries the selected device', (tester) async {
    String? selected;
    await tester.pumpWidget(
      ProviderScope(
        overrides: [apiClientProvider.overrideWithValue(null)],
        child: MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () => showPaDispatchesSheet(
                  context,
                  items: const [],
                  onOpenSession: (_) {},
                  devices: [
                    for (final id in ['Studio', 'Laptop'])
                      PaDeviceSummary(
                        deviceId: id,
                        deviceName: id,
                        online: true,
                        partners: const [
                          PaPartnerSummary(botId: 'fox', name: 'Fox'),
                        ],
                      ),
                  ],
                  onPartner: (device, partner) => selected = device.deviceId,
                ),
                child: const Text('Open'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Laptop'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Partners'));
    await tester.pumpAndSettle();
    expect(find.byType(BotAvatar), findsOneWidget);
    await tester.tap(find.text('Fox'));
    await tester.pumpAndSettle();
    expect(selected, 'Laptop');
  });

  testWidgets(
    'collaboration keeps the newest step and filters devices and status',
    (tester) async {
      final state = PaStateResponse.fromJson({
        'devices': [
          for (final name in ['Studio', 'Laptop'])
            {
              'device_id': name,
              'device_name': name,
              'recent_collabs': [
                for (final t in [1, 2])
                  {
                    'id': '$name$t',
                    'dispatch_id': name,
                    'updated_at_ms': t,
                    'state': name == 'Studio' ? 'in_progress' : 'completed',
                    'summary':
                        'task-0123456789abcdef0123456789abcdef · $name step $t',
                  },
              ],
            },
        ],
      });
      expect(state.recentCollabs.length, 2);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: PaDispatchesSheet(
              items: const [],
              devices: state.devices,
              collabs: state.recentCollabs,
              onChoose: (_) {},
            ),
          ),
        ),
      );
      expect(find.text('Studio step 2'), findsOneWidget);
      expect(find.text('Laptop step 2'), findsOneWidget);
      await tester.tap(find.text('Studio'));
      await tester.pumpAndSettle();
      expect(find.text('Laptop step 2'), findsNothing);
      await tester.tap(find.byType(FilterChip).last);
      await tester.pumpAndSettle();
      expect(find.text('Studio step 2'), findsNothing);
    },
  );
}
