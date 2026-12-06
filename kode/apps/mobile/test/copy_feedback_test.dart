import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/transcript_widgets.dart';

void main() {
  testWidgets('copy button briefly confirms clipboard action', (tester) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (_) async => null,
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: CopyFeedbackButton(text: 'reply', tooltip: 'Copy reply'),
        ),
      ),
    );
    await tester.tap(find.byTooltip('Copy reply'));
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.check_rounded), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 1500));
    expect(find.byTooltip('Copy reply'), findsOneWidget);
  });
}
