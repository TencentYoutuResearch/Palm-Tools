import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/session_setup.dart';
import 'package:kode_mobile/src/ui/sessions/session_model_sheet.dart';
import 'package:kode_mobile/src/ui/theme.dart';

void main() {
  const efforts = [
    ReasoningEffortOption('low', 'Low'),
    ReasoningEffortOption('medium', 'Medium'),
    ReasoningEffortOption('high', 'High'),
    ReasoningEffortOption('xhigh', 'Extra High'),
    ReasoningEffortOption('max', 'Max'),
    ReasoningEffortOption('ultra', 'Ultra'),
  ];

  for (final (size, count, dark) in [
    (const Size(320, 568), 6, true),
    (const Size(390, 844), 6, false),
    (const Size(320, 568), 4, false),
    (const Size(390, 844), 3, true),
  ]) {
    testWidgets(
      'model sheet fits ${size.width}dp with $count efforts (dark: $dark)',
      (tester) async {
        tester.view.devicePixelRatio = 1;
        tester.view.physicalSize = size;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final theme = dark ? KillLaTheme.dark() : KillLaTheme.light();
        final colors = theme.colorScheme;
        SessionModelSelection? result;
        await tester.pumpWidget(
          MaterialApp(
            theme: theme,
            home: Builder(
              builder: (context) => Scaffold(
                body: TextButton(
                  child: const Text('Choose'),
                  onPressed: () async {
                    result = await showModalBottomSheet<SessionModelSelection>(
                      context: context,
                      isScrollControlled: true,
                      showDragHandle: true,
                      builder: (_) => SessionModelSheet(
                        currentModel: 'gpt_6.2 sol',
                        currentReasoningEffort: 'low',
                        load: () async => ModelCatalogue([
                          ModelOption(
                            id: 'gpt_6.2 sol',
                            label: 'GPT-6.2-Sol',
                            reasoningEfforts: efforts.take(count).toList(),
                          ),
                          const ModelOption(
                            id: 'provider/model',
                            label: 'Model Two',
                          ),
                          for (var i = 3; i < 12; i++)
                            ModelOption(id: 'Model $i', label: 'Model $i'),
                        ]),
                      ),
                    );
                  },
                ),
              ),
            ),
          ),
        );
        await tester.tap(find.text('Choose'));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(find.text('gpt_6.2 sol'), findsNothing);
        expect(find.text('provider/model'), findsOneWidget);
        final selectedTile = find
            .ancestor(
              of: find.text('GPT-6.2-Sol'),
              matching: find.byType(Material),
            )
            .first;
        expect(
          tester.widget<Material>(selectedTile).color,
          colors.primary.withValues(alpha: dark ? .12 : .09),
        );
        expect(
          tester.widget<Text>(find.text('GPT-6.2-Sol')).style?.color,
          colors.onSurface,
        );
        expect(colors.secondaryContainer, isNot(colors.secondary));
        expect(
          theme.chipTheme.selectedColor,
          colors.primary.withValues(alpha: .14),
        );
        final buttons = [
          for (final option in efforts.take(count))
            find
                .ancestor(
                  of: find.text(option.label),
                  matching: find.byType(InkWell),
                )
                .first,
        ];
        final first = tester.getRect(buttons.first);
        for (var i = 0; i < count; i++) {
          final rect = tester.getRect(buttons[i]);
          expect(rect.width, closeTo(first.width, .01));
          expect(rect.top, i < 3 || count <= 4 ? first.top : first.top + 46);
        }
        expect(
          tester.getTopLeft(find.text('Model 5')).dy,
          lessThan(tester.getTopLeft(find.text('Reasoning effort')).dy),
        );
        await tester.tap(buttons.last);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Apply'));
        await tester.pumpAndSettle();
        expect(result, (
          model: 'gpt_6.2 sol',
          reasoningEffort: efforts[count - 1].id,
        ));
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'loads models and returns the selection without submitting a message',
    (tester) async {
      final result = Completer<ModelCatalogue>();
      SessionModelSelection? selected;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () async {
                  selected = await showModalBottomSheet<SessionModelSelection>(
                    context: context,
                    builder: (_) => SessionModelSheet(
                      currentModel: 'a',
                      load: () => result.future,
                    ),
                  );
                },
                child: const Text('Choose'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Choose'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      result.complete(
        const ModelCatalogue([
          ModelOption(id: 'a', label: 'Alpha'),
          ModelOption(
            id: 'b',
            label: 'Beta',
            defaultReasoningEffort: 'low',
            reasoningEfforts: [
              ReasoningEffortOption('low', 'Low'),
              ReasoningEffortOption('high', 'High', 'More time to think'),
            ],
          ),
        ]),
      );
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.check_rounded), findsOneWidget);
      await tester.tap(find.text('Beta'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('High'));
      await tester.pumpAndSettle();
      expect(find.text('More time to think'), findsOneWidget);
      await tester.tap(find.text('Apply'));
      await tester.pumpAndSettle();
      expect(selected, (model: 'b', reasoningEffort: 'high'));
    },
  );

  testWidgets(
    'lookup failures can be retried and empty catalogues are explicit',
    (tester) async {
      var calls = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SessionModelSheet(
              currentModel: 'a',
              load: () async {
                if (++calls == 1) throw StateError('offline');
                return const ModelCatalogue([]);
              },
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Retry'), findsOneWidget);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(
        find.text('No models available from this backend.'),
        findsOneWidget,
      );
    },
  );
}
