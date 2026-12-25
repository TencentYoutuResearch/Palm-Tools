import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/dsh_vector_icon.dart';
import 'package:kode_mobile/src/ui/pair/pair_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';

const _photoError = 'No QR code found in the selected photo.';
const _notKodeError = 'Scan a Kode pairing or sign-in QR code.';
const _readError =
    'Could not read a QR code from that photo. Try another image.';
const _pairingLink =
    'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_photo&secret=kp_photo';
const _linkFilledIn =
    'The details of your link are filled in. Check them, then tap "Connect device".';

const _scanCard = ValueKey('pair-scan-card');
const _manualCard = ValueKey('pair-manual-card');
const _accountCard = ValueKey('pair-account-card');
const _toggle = ValueKey('pair-manual-toggle');
const _connect = ValueKey('pair-connect-button');
const _problem = ValueKey('pair-problem');

/// A signed-in account, so the sign-in card stays away.
class _Account extends AccountNotifier {
  @override
  AccountSession build() => AccountSession(
    serverUrl: 'https://relay.example.com',
    issuer: 'https://relay.example.com',
    email: 'user@example.com',
    userId: 'user',
    accessToken: 'original-token',
    refreshToken: 'refresh-token',
    relaySession: true,
    expiresAt: DateTime.now()
        .add(const Duration(hours: 1))
        .millisecondsSinceEpoch,
  );

  @override
  Future<AccountSession?> ensureFresh({bool force = false}) async => state;
}

Future<void> _pumpPairScreen(
  WidgetTester tester, {
  Future<XFile?> Function()? pickQrPhoto,
  Future<List<String>> Function(XFile image)? readQrPhoto,
  ThemeData? theme,
  Size size = const Size(800, 1200),
  double textScale = 1,
  Locale locale = const Locale('en'),
  bool disableAnimations = false,
  bool signedIn = false,
  PairingClaimer? claimPairing,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        if (signedIn) accountProvider.overrideWith(_Account.new),
        endpointProvider.overrideWith((ref) => null),
      ],
      child: MaterialApp(
        theme: theme ?? KillLaTheme.light(),
        locale: locale,
        supportedLocales: const [Locale('en'), Locale('zh')],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            textScaler: TextScaler.linear(textScale),
            disableAnimations: disableAnimations,
          ),
          child: child!,
        ),
        home: PairScreen(
          pickQrPhoto: pickQrPhoto,
          readQrPhoto: readQrPhoto,
          claimPairing: claimPairing,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _choosePhoto(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey('pair-photo-action')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

/// Opens the form for entering a pairing code by hand.
Future<void> _openManualForm(WidgetTester tester) async {
  // On a small screen with large text the row is under the fold.
  await tester.scrollUntilVisible(find.byKey(_toggle), 200);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(_toggle));
  await tester.pumpAndSettle();
}

Finder _chevron(DshGlyph glyph) => find.descendant(
  of: find.byKey(_toggle),
  matching: find.byWidgetPredicate(
    (widget) => widget is DshVectorIcon && widget.glyph == glyph,
  ),
);

/// Puts [text] on the clipboard for the duration of the test.
void _clipboard(WidgetTester tester, String? text) {
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
    switch (call.method) {
      case 'Clipboard.getData':
        return {'text': text};
      case 'Clipboard.hasStrings':
        return {'value': text != null};
    }
    return null;
  });
  addTearDown(
    () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
  );
}

/// Fills the three fields of the manual form with a complete code.
Future<void> _fillManual(WidgetTester tester) async {
  final fields = find.byType(TextField);
  await tester.enterText(fields.at(0), 'https://sync.example.com');
  await tester.enterText(fields.at(1), 'pair_manual');
  await tester.enterText(fields.at(2), 'kp_manual');
  await tester.pump();
}

void main() {
  testWidgets('the screen opens on one choice', (tester) async {
    await _pumpPairScreen(tester);
    expect(find.text('Connect to Kode'), findsOneWidget);
    expect(find.text('Scan to connect your desktop'), findsOneWidget);
    // Scanning is the one filled button; the form and its problem message
    // stay out of sight until they are asked for.
    expect(find.byType(FilledButton), findsOneWidget);
    expect(find.byKey(const ValueKey('pair-scan-button')), findsOneWidget);
    expect(find.text('Scan QR code'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
    expect(find.byKey(_connect), findsNothing);
    expect(find.byKey(_problem), findsNothing);
    expect(find.byKey(_toggle), findsOneWidget);
    expect(_chevron(DshGlyph.chevronDown), findsOneWidget);
    expect(find.byKey(_accountCard), findsOneWidget);
    expect(find.text('Sign in with a Kode account'), findsOneWidget);
    expect(find.text('or'), findsOneWidget);
    // The two ways of connecting a code, close under the button.
    expect(find.text('Scan from photos'), findsOneWidget);
    expect(find.text('Paste link'), findsOneWidget);
  });

  testWidgets('a signed-in phone is not offered the sign-in card', (
    tester,
  ) async {
    await _pumpPairScreen(tester, signedIn: true);
    expect(find.byKey(_accountCard), findsNothing);
    expect(find.text('or'), findsNothing);
  });

  testWidgets('the page reads in the device language', (tester) async {
    await _pumpPairScreen(tester, locale: const Locale('zh'));
    expect(find.text('连接 Kode'), findsOneWidget);
    expect(find.text('扫码连接桌面端'), findsOneWidget);
    expect(find.text('扫描二维码'), findsOneWidget);
    expect(find.text('从相册识别'), findsOneWidget);
    expect(find.text('粘贴链接'), findsOneWidget);
    expect(find.text('使用 Kode 账号登录'), findsOneWidget);
    expect(find.text('手动输入配对码'), findsOneWidget);
    expect(find.text('或'), findsOneWidget);
    await _openManualForm(tester);
    expect(find.text('服务器地址或 Kode 链接'), findsOneWidget);
    expect(find.text('配对 ID'), findsOneWidget);
    expect(find.text('一次性密钥'), findsOneWidget);
    expect(find.text('连接设备'), findsOneWidget);
  });

  testWidgets(
    'pasting the dsh pairing link fills the manual fields without submitting',
    (tester) async {
      await _pumpPairScreen(tester);
      await _openManualForm(tester);
      final fields = find.byType(TextField);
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
      expect(find.text('Connecting…'), findsNothing);
      expect(find.text('Connect device'), findsOneWidget);
      expect(find.text(_linkFilledIn), findsOneWidget);
    },
  );

  testWidgets(
    'typing a server URL preserves the separately entered pairing code',
    (tester) async {
      await _pumpPairScreen(tester);
      await _openManualForm(tester);
      final fields = find.byType(TextField);
      await tester.enterText(fields.at(1), 'pair_manual');
      await tester.enterText(fields.first, 'https://sync.example.com');
      await tester.pump();
      final inputs = tester.widgetList<TextField>(fields).toList();
      expect(inputs[1].controller!.text, 'pair_manual');
      expect(inputs[2].controller!.text, isEmpty);
    },
  );

  testWidgets('Connect stays off until there is something to connect with', (
    tester,
  ) async {
    await _pumpPairScreen(tester);
    await _openManualForm(tester);
    FilledButton connect() => tester.widget<FilledButton>(find.byKey(_connect));
    expect(connect().onPressed, isNull);

    // A link that is not a Kode link is only text, so the three fields are
    // what count.
    final fields = find.byType(TextField);
    await tester.enterText(fields.first, 'kode://nowhere');
    await tester.pump();
    expect(connect().onPressed, isNull);

    await tester.enterText(fields.first, 'https://sync.example.com');
    await tester.enterText(fields.at(1), 'pair_manual');
    await tester.pump();
    expect(connect().onPressed, isNull);

    await tester.enterText(fields.at(2), 'kp_manual');
    await tester.pump();
    expect(connect().onPressed, isNotNull);

    // The button is tonal: the filled button of the screen stays the
    // scanner's.
    expect(find.byType(FilledButton), findsNWidgets(2));
    final colors = Theme.of(tester.element(find.byKey(_connect))).colorScheme;
    final buttonMaterial = tester.widget<Material>(
      find
          .descendant(of: find.byKey(_connect), matching: find.byType(Material))
          .first,
    );
    expect(buttonMaterial.color, colors.secondaryContainer);
  });

  testWidgets('a Kode sign-in link on its own is enough to connect', (
    tester,
  ) async {
    await _pumpPairScreen(tester);
    await _openManualForm(tester);
    await tester.enterText(
      find.byType(TextField).first,
      'kode://qr-login?relay=https%3A%2F%2Frelay.example.com&id=handoff-1&code=approve-code',
    );
    await tester.pump();
    expect(
      tester.widget<FilledButton>(find.byKey(_connect)).onPressed,
      isNotNull,
    );
  });

  testWidgets('the manual form closes again, and hides its problem with it', (
    tester,
  ) async {
    await _pumpPairScreen(tester);
    await _openManualForm(tester);
    expect(find.byType(TextField), findsNWidgets(3));
    expect(_chevron(DshGlyph.chevronUp), findsOneWidget);
    await tester.tap(find.byKey(_toggle));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    expect(_chevron(DshGlyph.chevronDown), findsOneWidget);
  });

  testWidgets('a scanned code is claimed only after its server is confirmed', (
    tester,
  ) async {
    var claims = 0;
    PairingInvite? claimed;
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => XFile('qr-photo.png'),
      readQrPhoto: (image) async => [
        'https://example.com/not-a-kode-code',
        _pairingLink,
      ],
      claimPairing: (invite) async {
        claims++;
        claimed = invite;
        throw const FormatException('stop after the claim');
      },
    );

    await _choosePhoto(tester);
    await tester.pumpAndSettle();

    // The address is shown, and nothing has been sent.
    expect(find.byKey(const ValueKey('pair-confirm-dialog')), findsOneWidget);
    expect(find.text('Connect to sync.example.com?'), findsOneWidget);
    expect(claims, 0);

    await tester.tap(find.byKey(const ValueKey('pair-confirm-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('pair-confirm-dialog')), findsNothing);
    expect(claims, 0);

    await _choosePhoto(tester);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('pair-confirm-connect')));
    await tester.pumpAndSettle();

    // Claimed against the address that was confirmed.
    expect(claims, 1);
    expect(claimed!.serverUrl, 'https://sync.example.com');
    expect(claimed!.pairingId, 'pair_photo');
    expect(claimed!.secret, 'kp_photo');
    // The code filled the form, which stays closed while the claim is made.
    await _openManualForm(tester);
    final inputs = tester
        .widgetList<TextField>(find.byType(TextField))
        .toList();
    expect(inputs[0].controller!.text, 'https://sync.example.com');
    expect(inputs[1].controller!.text, 'pair_photo');
    expect(inputs[2].controller!.text, 'kp_photo');
    expect(find.text(_photoError), findsNothing);
    expect(find.text(_notKodeError), findsNothing);
  });

  testWidgets('a code for an http server is refused by a release phone', (
    tester,
  ) async {
    addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);
    PairingInvite.allowInsecurePairingOverride = false;
    var claims = 0;
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => XFile('qr-photo.png'),
      readQrPhoto: (image) async => [
        'kode://cloud-pair?server=http%3A%2F%2Fsync.example.com&pairing_id=pair_x&secret=kp_x',
      ],
      claimPairing: (_) async {
        claims++;
        throw StateError('must not be reached');
      },
    );

    await _choosePhoto(tester);
    await tester.pumpAndSettle();

    expect(claims, 0);
    expect(find.byKey(const ValueKey('pair-confirm-dialog')), findsNothing);
    expect(
      find.text(
        'This pairing code uses an insecure http address. Create a new code with an https server address.',
      ),
      findsOneWidget,
    );
    expect(find.text(_notKodeError), findsNothing);
  });

  testWidgets('a debug phone may still pair with a local http server', (
    tester,
  ) async {
    expect(PairingInvite.allowInsecurePairing, isTrue);
    PairingInvite? claimed;
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => XFile('qr-photo.png'),
      readQrPhoto: (image) async => [
        'kode://cloud-pair?server=http%3A%2F%2F127.0.0.1%3A18787&pairing_id=pair_x&secret=kp_x',
      ],
      claimPairing: (invite) async {
        claimed = invite;
        throw const FormatException('stop after the claim');
      },
    );

    await _choosePhoto(tester);
    await tester.pumpAndSettle();
    expect(find.text('Connect to 127.0.0.1?'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('pair-confirm-connect')));
    await tester.pumpAndSettle();
    expect(claimed?.serverUrl, 'http://127.0.0.1:18787');
  });

  testWidgets('the manual form will not connect a release phone to http', (
    tester,
  ) async {
    addTearDown(() => PairingInvite.allowInsecurePairingOverride = null);
    PairingInvite.allowInsecurePairingOverride = false;
    var claims = 0;
    await _pumpPairScreen(
      tester,
      claimPairing: (_) async {
        claims++;
        throw StateError('must not be reached');
      },
    );
    await _openManualForm(tester);
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), 'http://sync.example.com');
    await tester.pump();
    await tester.enterText(fields.at(1), 'pair_manual');
    await tester.enterText(fields.at(2), 'kp_manual');
    await tester.pump();

    FilledButton connect() => tester.widget<FilledButton>(find.byKey(_connect));
    expect(connect().onPressed, isNull);
    expect(find.byKey(const ValueKey('pair-insecure-note')), findsOneWidget);
    expect(claims, 0);

    await tester.enterText(fields.at(0), 'https://sync.example.com');
    await tester.pump();
    expect(find.byKey(const ValueKey('pair-insecure-note')), findsNothing);
    expect(connect().onPressed, isNotNull);
  });

  testWidgets('cancelling the photo picker stays silent', (tester) async {
    await _pumpPairScreen(
      tester,
      pickQrPhoto: () async => null,
      readQrPhoto: (image) async =>
          throw StateError('decoder should not run without a photo'),
    );

    await _choosePhoto(tester);

    expect(find.text(_photoError), findsNothing);
    expect(find.text(_notKodeError), findsNothing);
    expect(find.text(_readError), findsNothing);
    expect(find.text('Connecting…'), findsNothing);
    expect(find.byKey(_problem), findsNothing);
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
    await tester.pumpAndSettle();

    expect(find.text(_photoError), findsOneWidget);
    expect(find.text('Connecting…'), findsNothing);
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
    await tester.pumpAndSettle();

    expect(find.text(_notKodeError), findsOneWidget);
    expect(find.text('Connecting…'), findsNothing);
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
    await tester.pumpAndSettle();
    // A failed pick must not leave the action disabled forever.
    expect(
      tester
          .widget<TextButton>(find.byKey(const ValueKey('pair-photo-action')))
          .onPressed,
      isNotNull,
    );
    expect(find.text(_readError), findsOneWidget);
  });

  testWidgets('a problem is said under the card that raised it', (
    tester,
  ) async {
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _pumpPairScreen(
        tester,
        theme: theme,
        pickQrPhoto: () async => XFile('plain-photo.png'),
        readQrPhoto: (image) async => <String>[],
      );
      await _choosePhoto(tester);
      await tester.pumpAndSettle();

      // Between the scan card and the sign-in card, not at the end of the
      // screen.
      final scanBottom = tester.getBottomLeft(find.byKey(_scanCard)).dy;
      final problemTop = tester.getTopLeft(find.byKey(_problem)).dy;
      final accountTop = tester.getTopLeft(find.byKey(_accountCard)).dy;
      expect(problemTop, greaterThan(scanBottom));
      expect(problemTop, lessThan(accountTop));

      // In the theme's own colors, with the message and a way to dismiss it.
      final colors = theme.colorScheme;
      final box = tester.widget<Container>(find.byKey(_problem));
      final decoration = box.decoration! as BoxDecoration;
      expect(decoration.color, colors.errorContainer);
      expect(decoration.borderRadius, BorderRadius.circular(14));
      final message = find.descendant(
        of: find.byKey(_problem),
        matching: find.text(_photoError),
      );
      expect(
        tester.widget<Text>(message).style?.color,
        colors.onErrorContainer,
      );
      expect(
        find.descendant(
          of: find.byKey(_problem),
          matching: find.byIcon(Icons.close),
        ),
        findsOneWidget,
      );
      await tester.tap(
        find.descendant(
          of: find.byKey(_problem),
          matching: find.byIcon(Icons.close),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(_problem), findsNothing);
    }
  });

  testWidgets('a pairing link on the clipboard fills the form and waits', (
    tester,
  ) async {
    _clipboard(
      tester,
      'kode://cloud-pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_clip&secret=kp_clip',
    );
    await _pumpPairScreen(tester);
    await tester.tap(find.byKey(const ValueKey('pair-paste-action')));
    await tester.pumpAndSettle();

    // The form opens with the three fields ready to be checked, and nothing
    // has been sent.
    final inputs = tester
        .widgetList<TextField>(find.byType(TextField))
        .toList();
    expect(inputs, hasLength(3));
    expect(inputs[0].controller!.text, 'https://sync.example.com');
    expect(inputs[1].controller!.text, 'pair_clip');
    expect(inputs[2].controller!.text, 'kp_clip');
    expect(find.text(_linkFilledIn), findsOneWidget);
    expect(find.byKey(_problem), findsNothing);
    expect(find.text('Connecting…'), findsNothing);
  });

  testWidgets('a clipboard without a Kode link is only a nudge', (
    tester,
  ) async {
    _clipboard(tester, 'https://example.com/some-other-page');
    await _pumpPairScreen(tester);
    await tester.tap(find.byKey(const ValueKey('pair-paste-action')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(
      find.textContaining('No Kode pairing link on the clipboard'),
      findsOneWidget,
    );
    expect(find.byKey(_problem), findsNothing);
    expect(find.byType(TextField), findsNothing);
  });

  testWidgets(
    'an expired code is reported under the manual form, until it is edited',
    (tester) async {
      await _pumpPairScreen(
        tester,
        claimPairing: (_) async =>
            throw ApiException(409, 'expired', 'pairing code expired'),
      );
      await _openManualForm(tester);
      await _fillManual(tester);
      await tester.tap(find.byKey(_connect));
      await tester.pumpAndSettle();

      // Under the form it came from, in words that say what to do next.
      const expired =
          'This pairing code has expired. Create a new code on the desktop and scan again.';
      expect(find.text(expired), findsOneWidget);
      expect(
        tester.getTopLeft(find.byKey(_problem)).dy,
        greaterThanOrEqualTo(tester.getBottomLeft(find.byKey(_manualCard)).dy),
      );
      expect(find.text('Could not pair with the sync server.'), findsNothing);
      // Nothing is left running.
      expect(
        tester.widget<FilledButton>(find.byKey(_connect)).onPressed,
        isNotNull,
      );

      // Editing a field is the start of fixing it.
      await tester.enterText(find.byType(TextField).at(1), 'pair_other');
      await tester.pump();
      expect(find.byKey(_problem), findsNothing);
    },
  );

  testWidgets('a problem of the manual form goes when the form is closed', (
    tester,
  ) async {
    await _pumpPairScreen(
      tester,
      claimPairing: (_) async =>
          throw ApiException(409, 'expired', 'pairing code expired'),
    );
    await _openManualForm(tester);
    await _fillManual(tester);
    await tester.tap(find.byKey(_connect));
    await tester.pumpAndSettle();
    expect(find.byKey(_problem), findsOneWidget);

    await tester.tap(find.byKey(_toggle));
    await tester.pumpAndSettle();
    expect(find.byKey(_problem), findsNothing);
  });

  testWidgets('the form opens at once with animations off', (tester) async {
    await _pumpPairScreen(tester, disableAnimations: true);
    await tester.tap(find.byKey(_toggle));
    await tester.pump();
    expect(find.byType(TextField), findsNWidgets(3));
    expect(tester.takeException(), isNull);
  });

  testWidgets('the screen fits a narrow screen with large text', (
    tester,
  ) async {
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _pumpPairScreen(
        tester,
        theme: theme,
        size: const Size(320, 640),
        textScale: 1.6,
      );
      expect(tester.takeException(), isNull);
      expect(find.byType(FilledButton), findsOneWidget);
      // The filled button keeps the accent in both themes.
      final scanMaterial = tester.widget<Material>(
        find
            .descendant(
              of: find.byKey(const ValueKey('pair-scan-button')),
              matching: find.byType(Material),
            )
            .first,
      );
      expect(scanMaterial.color, theme.colorScheme.primary);

      await _openManualForm(tester);
      expect(tester.takeException(), isNull);
    }
  });
}
