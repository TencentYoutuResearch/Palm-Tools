import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/pa/pa_evolution_card.dart';
import 'package:kode_mobile/src/ui/pa/pa_system_input.dart';

void main() {
  testWidgets('PaEvolutionApprovalCard gates L3 bypassPermissions until checkbox is ticked', (tester) async {
    var approved = false;
    final card = parsePaEvolutionCard({
      'id': 'prop-l3-1',
      'title': 'Elevate Hoshino to bypassPermissions',
      'evidence': '6 repeated confirmation prompts',
      'payload': {
        'proposal': {
          'risk': 'high',
          'evolution': {
            'evolution_action': 'tune_partner_config',
            'bot_id': 'bot_hoshino',
            'permission_ceiling': 'bypassPermissions',
          },
        },
      },
    })!;

    expect(card.isL3, isTrue);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: PaEvolutionApprovalCard(
              card: card,
              onApprove: () => approved = true,
            ),
          ),
        ),
      ),
    );

    final approveBtn = find.byKey(const ValueKey('pa-evo-approve-prop-l3-1'));
    expect(tester.widget<FilledButton>(approveBtn).onPressed, isNull);

    await tester.tap(find.byKey(const ValueKey('pa-evo-l3-check-prop-l3-1')));
    await tester.pumpAndSettle();

    expect(tester.widget<FilledButton>(approveBtn).onPressed, isNotNull);
    await tester.tap(approveBtn);
    expect(approved, isTrue);
  });

  testWidgets('PaHabitPromotionCard and PaIncognitoEmptyState render cleanly', (tester) async {
    var promoted = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: Column(
              children: [
                PaHabitPromotionCard(
                  policy: {
                    'policy_id': 'pol-1',
                    'trigger_condition': 'Require light/dark screenshots for UI PRs',
                    'stats': {'consecutive': 3},
                  },
                  onPromote: () => promoted = true,
                ),
                const PaIncognitoEmptyState(paName: 'Kira'),
              ],
            ),
          ),
        ),
      ),
    );

    expect(find.byKey(const ValueKey('pa-promo-card-pol-1')), findsOneWidget);
    expect(find.byKey(const ValueKey('pa-incognito-empty-state')), findsOneWidget);
    await tester.tap(find.byType(FilledButton));
    expect(promoted, isTrue);
  });

  testWidgets('PaSystemEventCard parses wake_degradation and expands details on tap', (tester) async {
    final parsed = parsePaSystemInput('[PA degradation] route timeout', {
      'meta': {
        'pa_system': {
          'kind': 'wake_degradation',
          'partner_name': 'Kanade',
          'task_title': 'frontend-ui-review',
          'reason': '2 timeouts',
        },
      },
    });
    expect(parsed.kind, 'wake_degradation');
    expect(parsed.partner, 'Kanade');

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: PaSystemEventCard(parsed)),
      ),
    );

    expect(find.byKey(const ValueKey('pa-sys-capsule-wake_degradation')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('pa-sys-capsule-wake_degradation')));
    await tester.pumpAndSettle();
    expect(find.textContaining('wake_degradation'), findsOneWidget);
  });
}
