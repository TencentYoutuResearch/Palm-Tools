import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/transcript_turns.dart';
import 'package:kode_mobile/src/ui/sessions/transcript_widgets.dart';

void main() {
  testWidgets(
    'narrow finished turn keeps summaries and tool details accessible',
    (tester) async {
      final entries = buildTranscript(const [
        TurnInput(
          key: 'tool',
          type: 'tool_use',
          ts: 0,
          payload: {
            'tool': 'custom_tool',
            'status': 'ok',
            'output': 'Tool result',
          },
        ),
        TurnInput(
          key: 'reply',
          type: 'message',
          ts: 3600000,
          payload: {'role': 'assistant', 'text': 'Final reply'},
        ),
      ], running: false);
      final fold = entries.first as TurnFoldEntry;
      final group = fold.children.single as ToolGroupEntry;
      final reply = entries.last as ItemEntry;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Center(
              child: SizedBox(
                width: 225,
                child: Column(
                  children: [
                    TurnFoldRow(
                      fold: fold,
                      open: true,
                      onToggle: () {},
                      children: [
                        ToolGroupRow(
                          group: group,
                          number: 1,
                          open: true,
                          onToggle: () {},
                        ),
                      ],
                    ),
                    Text(reply.item.payload['text'] as String),
                  ],
                ),
              ),
            ),
          ),
        ),
      );

      final summary = find.text('Completed in 1h 0m · 1 tool call');
      expect(tester.widget<Text>(summary).maxLines, 2);
      expect(find.text('Tool group 1 · 1 call'), findsOneWidget);
      await tester.tap(find.text('custom_tool'));
      await tester.pump();
      expect(find.text('Tool result'), findsOneWidget);
      expect(find.text('Final reply'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
