import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';
import 'package:kode_mobile/src/ui/pair/pair_screen.dart';

const _photoError = 'No QR code found in the selected photo.';
const _notKodeError = 'Scan a Kode pairing or sign-in QR code.';
const _readError =
    'Could not read a QR code from that photo. Try another image.';
const _pairingLink =
    'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_photo&secret=kp_photo';

Future<void> _pumpPairScreen(
  WidgetTester tester, {
  Future<XFile?> Function()? pickQrPhoto,
  Future<List<String>> Function(XFile image)? readQrPhoto,
}) async {
  await tester.pumpWidget(
    ProviderScope(
      child: MaterialApp(
        home: PairScreen(pickQrPhoto: pickQrPhoto, readQrPhoto: readQrPhoto),
      ),
    ),
  );
}

Future<void> _choosePhoto(WidgetTester tester) async {
  await tester.tap(find.text('Choose from photos'));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

// The error banner and the Pair button live at the bottom of a lazy ListView.
Future<void> _revealBottom(WidgetTester tester) async {
  final list = find.byType(ListView);
  for (var i = 0; i < 4; i++) {
    await tester.drag(list, const Offset(0, -400));
    await tester.pump(const Duration(milliseconds: 50));
  }
}

void main() {
  testWidgets(
    'pasting the dsh pairing link fills the manual fields without submitting',
    (tester) async {
      await tester.pumpWidget(
        const ProviderScope(child: MaterialApp(home: PairScreen())),
      );
      expect(find.text('Paste link'), findsOneWidget);
      final fields = find.byType(TextField);
      await tester.ensureVisible(fields.first);
      await tester.enterText(
        fields.first,
        'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_test&secret=kp_test',
      );
      await tester.pump();
      final inputs = tester.widgetList<TextField>(fields).toList();
      expect(inputs[0].controller!.text, 'https://sync.example.com');
      expect(inputs[1].controller!.text, 'pair_test');
      expect(inputs[2].controller!.text, 'kp_test');
      expect(inputs[2].obscureText, isTrue);
      expect(find.text('Pairing…'), findsNothing);
      expect(find.text('Pair device'), findsOneWidget);
    },
  );

  testWidgets(
    'typing a server URL preserves the separately entered pairing code',
    (tester) async {
      await tester.pumpWidget(
        const ProviderScope(child: MaterialApp(home: PairScreen())),
      );
      final fields = find.byType(TextField);
      await tester.ensureVisible(fields.at(1));
      await tester.enterText(fields.at(1), 'pair_manual');
      await tester.ensureVisible(fields.first);
      await tester.enterText(fields.first, 'https://sync.example.com');
      await tester.pump();
      final inputs = tester.widgetList<TextField>(fields).toList();
      expect(inputs[1].controller!.text, 'pair_manual');
      expect(inputs[2].controller!.text, isEmpty);
    },
  );

  testWidgets('choosing a photo decodes the first Kode QR and claims it', (
    tester,
  ) async {
    var picks = 0;
    var reads = 0;
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async {
        picks++;
        return XFile('qr-photo.png');
      },
      readQrPhoto: (image) async {
        reads++;
        expect(image.path, 'qr-photo.png');
        return ['https://example.com/not-a-kode-code', _pairingLink];
      },
    );

    await _choosePhoto(tester);

    expect(picks, 1);
    expect(reads, 1);
    final inputs = tester
        .widgetList<TextField>(find.byType(TextField))
        .toList();
    expect(inputs[0].controller!.text, 'https://sync.example.com');
    expect(inputs[1].controller!.text, 'pair_photo');
    expect(inputs[2].controller!.text, 'kp_photo');
    expect(find.text(_photoError), findsNothing);
  });

  testWidgets('cancelling the photo picker stays silent', (tester) async {
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => null,
      readQrPhoto: (image) async =>
          throw StateError('decoder should not run without a photo'),
    );

    await _choosePhoto(tester);
    await _revealBottom(tester);

    expect(find.text(_photoError), findsNothing);
    expect(find.text(_notKodeError), findsNothing);
    expect(find.text(_readError), findsNothing);
    expect(find.text('Pairing…'), findsNothing);
    expect(find.text('Pair device'), findsOneWidget);
  });

  testWidgets('a photo without a QR code reports the missing code', (
    tester,
  ) async {
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => XFile('plain-photo.png'),
      readQrPhoto: (image) async => <String>[],
    );

    await _choosePhoto(tester);
    await _revealBottom(tester);

    expect(find.text(_photoError), findsOneWidget);
    expect(find.text('Pairing…'), findsNothing);
  });

  testWidgets('a photo with only non-Kode codes reports the wrong code', (
    tester,
  ) async {
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => XFile('other-qr.png'),
      readQrPhoto: (image) async => ['https://example.com/other'],
    );

    await _choosePhoto(tester);
    await _revealBottom(tester);

    expect(find.text(_notKodeError), findsOneWidget);
    expect(find.text('Pairing…'), findsNothing);
  });

  testWidgets('a photo that cannot be read reports a friendly error', (
    tester,
  ) async {
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => throw StateError('gallery unavailable'),
      readQrPhoto: (image) async => <String>[],
    );

    await _choosePhoto(tester);
    // A failed pick must not leave the entry disabled forever.
    expect(
      tester.widget<OutlinedButton>(find.byType(OutlinedButton)).onPressed,
      isNotNull,
    );
    await _revealBottom(tester);

    expect(find.text(_readError), findsOneWidget);
  });
}
