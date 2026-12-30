import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/session_intent_badge.dart';

void main() {
  test('only a single recognized nonempty prefix is consumed', () {
    for (final raw in [
      'Claude-Code Hook',
      'UTF-8 Parser',
      'iOS-Build',
      'Node-20',
      'Feat-',
      '普通会话',
    ]) {
      expect(parseSessionIntentTitle(raw), (intent: null, cleanTitle: raw));
    }
    expect(parseSessionIntentTitle('[修复] UI/UX'), (
      intent: 'bug',
      cleanTitle: 'UI/UX',
    ));
    expect(parseSessionIntentTitle('Bug-Feat-Test', 'pr'), (
      intent: 'mr',
      cleanTitle: 'Feat-Test',
    ));
  });
  testWidgets('badges preserve clean text at narrow widths', (tester) async {
    for (final show in [true, false]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: SizedBox(
              width: 140,
              child: SessionIntentTitle(
                'Bug-Memory Graph Node Size',
                showBadge: show,
                style: const TextStyle(fontSize: 14),
              ),
            ),
          ),
        ),
      );
      expect(find.text('BUG'), show ? findsOneWidget : findsNothing);
      expect(find.text('Memory Graph Node Size'), findsOneWidget);
      expect(tester.takeException(), isNull);
    }
  });
  testWidgets('drawer badges stay centered on the first line after wrapping', (
    tester,
  ) async {
    for (final width in [500.0, 200.0]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: width,
              child: const SessionIntentTitle(
                'Bug-Memory Graph Node Size',
                maxLines: 2,
                style: TextStyle(fontSize: 14, height: 1.5),
              ),
            ),
          ),
        ),
      );
      final title = tester.getRect(find.text('Memory Graph Node Size'));
      expect(title.height, closeTo(width == 500 ? 21 : 42, 1));
      expect(
        tester.getCenter(find.text('BUG')).dy,
        closeTo(title.top + 10.5, 1.5),
      );
    }
  });
}
