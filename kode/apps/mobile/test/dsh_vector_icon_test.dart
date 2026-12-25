import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/dsh_vector_icon.dart';

void main() {
  testWidgets('every glyph draws as a square of the size asked for', (
    tester,
  ) async {
    // The path data is parsed when a glyph is first painted, so a glyph with
    // a command the reader does not know would only fail here.
    for (final glyph in DshGlyph.values) {
      for (final size in [16.0, 20.0, 36.0]) {
        await tester.pumpWidget(
          MaterialApp(
            home: Center(child: DshVectorIcon(glyph, size: size)),
          ),
        );
        expect(tester.takeException(), isNull, reason: '$glyph at $size');
        expect(tester.getSize(find.byType(DshVectorIcon)), Size.square(size));
      }
    }
  });

  testWidgets('the sign-out and device-list glyphs use the same 16x16 paths', (
    tester,
  ) async {
    // The path data is parsed on first paint; these three were added with the
    // account sign-out / unlinking screens and must stay in the same set.
    for (final glyph in const [
      DshGlyph.logOutOutline,
      DshGlyph.smartphoneOutline,
      DshGlyph.refreshOutline,
    ]) {
      expect(DshGlyph.values, contains(glyph));
      for (final size in [16.0, 18.0, 20.0]) {
        await tester.pumpWidget(
          MaterialApp(home: Center(child: DshVectorIcon(glyph, size: size))),
        );
        expect(tester.takeException(), isNull, reason: '$glyph at $size');
        expect(tester.getSize(find.byType(DshVectorIcon)), Size.square(size));
      }
    }
  });

  testWidgets('an unlabeled glyph is decorative for a screen reader', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    await tester.pumpWidget(
      const MaterialApp(
        home: Row(
          children: [
            DshVectorIcon(DshGlyph.desktopOutline),
            DshVectorIcon(DshGlyph.userOutline, semanticLabel: 'Account'),
          ],
        ),
      ),
    );
    expect(find.bySemanticsLabel('Account'), findsOneWidget);
    expect(
      tester.getSemantics(find.byType(DshVectorIcon).first).label,
      isEmpty,
    );
    semantics.dispose();
  });
}
