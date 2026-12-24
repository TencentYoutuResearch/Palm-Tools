import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/queue_icons.dart';
import 'package:kode_mobile/src/ui/sessions/session_send_button.dart';

Finder _glyph(DshGlyph glyph) => find.byWidgetPredicate(
  (widget) => widget is DshVectorIcon && widget.glyph == glyph,
);

Widget _app({
  Locale? locale,
  bool disableAnimations = false,
  bool stopping = false,
}) => MaterialApp(
  locale: locale,
  supportedLocales: const [Locale('en'), Locale('zh')],
  localizationsDelegates: const [
    GlobalMaterialLocalizations.delegate,
    GlobalWidgetsLocalizations.delegate,
    GlobalCupertinoLocalizations.delegate,
  ],
  builder: (context, child) => MediaQuery(
    data: MediaQuery.of(context).copyWith(disableAnimations: disableAnimations),
    child: child!,
  ),
  home: Scaffold(
    body: Center(
      child: SessionSendButton(
        working: true,
        text: 'draft',
        stopping: stopping,
        commitKind: SessionCommitKind.queue,
        onComplementarySend: () {},
        onSend: () {},
        onStop: () {},
      ),
    ),
  ),
);

/// Paints the Send glyph and returns the painted width of its vertical shaft
/// in pixels, which is the stroke width if the stroke does not scale.
Future<double> _shaftWidth(
  WidgetTester tester,
  double size,
  double stroke,
) async {
  final boundary = GlobalKey();
  await tester.pumpWidget(
    Directionality(
      textDirection: TextDirection.ltr,
      child: Center(
        child: RepaintBoundary(
          key: boundary,
          child: DshVectorIcon(
            DshGlyph.sendUpOutline,
            size: size,
            strokeWidth: stroke,
            color: const Color(0xFF000000),
          ),
        ),
      ),
    ),
  );
  final render =
      boundary.currentContext!.findRenderObject() as RenderRepaintBoundary;
  final image = await render.toImage();
  final pixels = (await image.toByteData())!.buffer.asUint8List();
  // Halfway down, only the shaft crosses this row.
  final row = (size / 2).floor() * image.width * 4;
  var coverage = 0.0;
  for (var x = 0; x < image.width; x++) {
    coverage += pixels[row + x * 4 + 3] / 255;
  }
  image.dispose();
  return coverage;
}

void main() {
  testWidgets('draft overrides running indicator and clearing restores it', (
    tester,
  ) async {
    var sent = 0;
    var stopped = 0;
    Future<void> show(bool working, String text) => tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SessionSendButton(
            working: working,
            text: text,
            onSend: () => sent++,
            onStop: () => stopped++,
          ),
        ),
      ),
    );
    await show(true, '');
    expect(find.byIcon(Icons.stop_rounded), findsOneWidget);
    await tester.tap(find.byType(FilledButton));
    expect(stopped, 1);
    final size = tester.getSize(find.byType(FilledButton));
    expect(size, const Size(40, 40));
    await show(true, '继续处理');
    expect(find.byType(CircularProgressIndicator), findsNothing);
    await tester.tap(find.byType(FilledButton));
    expect(sent, 1);
    expect(tester.getSize(find.byType(FilledButton)), size);
    await show(true, '  \n');
    expect(find.byIcon(Icons.stop_rounded), findsOneWidget);
    await show(false, '');
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    await show(false, 'new message');
    await tester.tap(find.byType(FilledButton));
    expect(sent, 2);
  });

  testWidgets('the commit kind picks the glyph and its announcement', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    for (final (kind, glyph, label) in const [
      (SessionCommitKind.send, DshGlyph.sendUpOutline, 'Send message'),
      (SessionCommitKind.queue, DshGlyph.sendUpOutline, 'Queue message'),
      (SessionCommitKind.steer, DshGlyph.steerSend, 'Insert into current turn'),
      (
        SessionCommitKind.saveEdit,
        DshGlyph.checkOutline,
        'Save queued message',
      ),
    ]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SessionSendButton(
              working: true,
              text: 'draft',
              commitKind: kind,
              onSend: () {},
              onStop: () {},
            ),
          ),
        ),
      );
      expect(_glyph(glyph), findsOneWidget);
      expect(tester.getSemantics(find.byType(SessionSendButton)).label, label);
    }

    // The same commit reads in the device language.
    await tester.pumpWidget(_app(locale: const Locale('zh')));
    expect(tester.getSemantics(find.byType(SessionSendButton)).label, '排队发送');
    semantics.dispose();
  });

  testWidgets('saving a queued edit waits for text', (tester) async {
    Future<void> show(String text) => tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SessionSendButton(
            working: true,
            text: text,
            commitKind: SessionCommitKind.saveEdit,
            onSend: () {},
            onStop: () {},
          ),
        ),
      ),
    );
    await show('');
    expect(_glyph(DshGlyph.checkOutline), findsOneWidget);
    expect(find.byIcon(Icons.stop_rounded), findsNothing);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    await show('revised');
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNotNull,
    );
  });

  testWidgets('a long press sends the other way and a tap keeps the default', (
    tester,
  ) async {
    var sent = 0;
    var complemented = 0;
    Future<void> show({required bool complements}) => tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SessionSendButton(
            working: true,
            text: 'draft',
            commitKind: SessionCommitKind.queue,
            onComplementarySend: complements ? () => complemented++ : null,
            onSend: () => sent++,
            onStop: () {},
          ),
        ),
      ),
    );
    await show(complements: true);
    await tester.longPress(find.byType(SessionSendButton));
    expect(complemented, 1);
    expect(sent, 0);
    await tester.tap(find.byType(SessionSendButton));
    expect(sent, 1);
    expect(complemented, 1);

    // Without a complementary action a long press is only a cancelled tap.
    await show(complements: false);
    await tester.longPress(find.byType(SessionSendButton));
    expect(sent, 1);
  });

  testWidgets('attachments and a model switch hold the draft back', (
    tester,
  ) async {
    Future<void> show({
      bool attachmentsPending = false,
      bool modelBusy = false,
    }) => tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SessionSendButton(
            working: false,
            text: 'draft',
            attachmentsPending: attachmentsPending,
            modelBusy: modelBusy,
            onSend: () {},
            onStop: () {},
          ),
        ),
      ),
    );
    await show(attachmentsPending: true);
    expect(_glyph(DshGlyph.sendUpOutline), findsOneWidget);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    expect(find.byTooltip('Waiting for attachments to upload'), findsOneWidget);

    await show(modelBusy: true);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    expect(find.byTooltip('Send message'), findsOneWidget);
  });

  testWidgets('the glyph stroke keeps its width at every size', (tester) async {
    // Rasterizing needs real asynchronous engine work.
    final widths = await tester.runAsync(
      () async => [
        await _shaftWidth(tester, 16, 1.25),
        // Scaling the geometry 20/16 must not scale a 1.25 stroke to 1.56.
        await _shaftWidth(tester, 20, 1.25),
        await _shaftWidth(tester, 20, 1.75),
      ],
    );
    expect(widths, [closeTo(1.25, .1), closeTo(1.25, .1), closeTo(1.75, .1)]);
  });

  testWidgets('an unlabeled glyph is decorative and a labeled one is named', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: Column(
            children: [
              DshVectorIcon(DshGlyph.queueOutline),
              DshVectorIcon(
                DshGlyph.queueOutline,
                semanticLabel: 'Queued messages',
              ),
            ],
          ),
        ),
      ),
    );
    expect(find.bySemanticsLabel('Queued messages'), findsOneWidget);
    semantics.dispose();
  });

  testWidgets('reduced motion freezes the stopping ring', (tester) async {
    await tester.pumpWidget(_app(disableAnimations: true, stopping: true));
    expect(
      tester
          .widget<CircularProgressIndicator>(
            find.byType(CircularProgressIndicator),
          )
          .value,
      0.75,
    );
  });
}
