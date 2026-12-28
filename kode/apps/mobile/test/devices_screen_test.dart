import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/account_client.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/storage/account_signout_log.dart';
import 'package:kode_mobile/src/storage/endpoint_storage.dart';
import 'package:kode_mobile/src/ui/devices/devices_screen.dart';
import 'package:kode_mobile/src/ui/dsh_vector_icon.dart';
import 'package:kode_mobile/src/ui/glass_picker.dart';
import 'package:kode_mobile/src/ui/settings_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

Endpoint _endpoint(String id, String name, String serverUrl) => Endpoint(
  serverUrl: serverUrl,
  token: 'token-$id',
  deviceId: id,
  deviceName: name,
);

/// A signed-in account whose relay lists two desktops.
class _Account extends AccountNotifier {
  @override
  AccountSession build() => AccountSession(
    serverUrl: 'https://relay.example.com',
    issuer: 'https://relay.example.com',
    email: 'user@example.com',
    name: 'Ada',
    userId: 'user',
    accessToken: 'account-token',
    refreshToken: 'refresh-token',
    relaySession: true,
    expiresAt: DateTime.now()
        .add(const Duration(hours: 1))
        .millisecondsSinceEpoch,
  );

  @override
  Future<AccountSession?> ensureFresh({bool force = false}) async => state;
}

/// A signed-in account whose sign-out only changes its own state, so a widget
/// test can prove the confirmation flow without secure-storage plugins.
class _SignOutAccount extends _Account {
  @override
  Future<bool> signOut({
    AccountSignOutReason reason = AccountSignOutReason.user,
    ApiException? refusal,
    bool notifyServer = true,
  }) async {
    state = null;
    return true;
  }
}

/// A palm-only sign-up whose palm was deleted: signing out loses the account.
class _NoRecoveryAccount extends _Account {
  @override
  AccountSession build() => AccountSession(
    serverUrl: 'https://relay.example.com',
    issuer: 'https://relay.example.com',
    email: '',
    method: LoginMethod.palm,
    userId: 'user',
    accessToken: 'account-token',
    refreshToken: 'refresh-token',
    relaySession: true,
    expiresAt: DateTime.now()
        .add(const Duration(hours: 1))
        .millisecondsSinceEpoch,
  );
}

/// A relay that predates `DELETE /api/v1/account/devices/:id`.
class _OldRelay extends _Relay {
  @override
  Future<void> removeAccountDevice(
    AccountSession session,
    String deviceId,
  ) async =>
      throw ApiException(405, 'method_not_allowed', 'not supported');
}

class _MemoryEndpoints extends EndpointStorage {
  _MemoryEndpoints(this.collection);

  EndpointCollection collection;

  @override
  Future<EndpointCollection> loadCollection() async => collection;

  @override
  Future<EndpointCollection> remove(String key) async =>
      collection = collection.remove(key);

  @override
  Future<void> activate(String key) async =>
      collection = collection.activate(key);
}

class _Relay extends AccountClient {
  @override
  Future<List<AccountDevice>> devices(AccountSession session) async => const [
    AccountDevice(deviceId: 'existing', name: 'Existing host', online: true),
    AccountDevice(deviceId: 'spare', name: 'Spare host', online: false),
  ];
}

const _pill = ValueKey('devices-current-pill');

final _desktopGlyphs = find.byWidgetPredicate(
  (widget) =>
      widget is DshVectorIcon && widget.glyph == DshGlyph.desktopOutline,
);

/// What a screen reader or a long name can take away from a line of text:
/// whether it was cut with an ellipsis.
bool _isCut(WidgetTester tester, Finder text) =>
    tester.renderObject<RenderParagraph>(text).didExceedMaxLines;

Future<void> _show(
  WidgetTester tester, {
  ThemeData? theme,
  Size size = const Size(800, 1200),
  double textScale = 1,
  Locale locale = const Locale('en'),
  List<Endpoint> paired = const [],
  Endpoint? active,
  AccountNotifier Function()? account,
  AccountClient? relay,
  EndpointStorage? endpoints,
  Widget home = const DevicesScreen(),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    // A reused scope would keep the preference it loaded for the last tree.
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        endpointProvider.overrideWith((ref) => active),
        savedEndpointsProvider.overrideWith((ref) => paired),
        if (account != null) accountProvider.overrideWith(account),
        if (relay != null) accountClientProvider.overrideWithValue(relay),
        if (endpoints != null)
          endpointStorageProvider.overrideWithValue(endpoints),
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
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: home,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

/// Makes `kode/app` answer `appVersion` with the version of the installed
/// package, as the native app reads it back from that package.
void _answerAppVersion(String version, String build) {
  const channel = MethodChannel('kode/app');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(channel, (call) async {
    if (call.method != 'appVersion') return null;
    return {'version': version, 'build': build};
  });
  addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
}

/// The app's own format of a build time, in the phone's time zone.
String _clock(DateTime time) {
  String two(int value) => value.toString().padLeft(2, '0');
  return '${time.year}-${two(time.month)}-${two(time.day)} '
      '${two(time.hour)}:${two(time.minute)}';
}

/// A busy-send choice made on a build that has already dropped the value an
/// older build stored, as `SharedPreferences` holds it.
Map<String, Object> _chosen(String mode) => {
  'busy_send_mode': mode,
  'busy_send_mode_legacy_choice_dropped': true,
};

/// The preference card's own glass picker; device rows have menus of their own.
Finder get _preferenceMenu => find.descendant(
  of: find.byKey(const ValueKey('devices-busy-send-preference')),
  matching: find.byType(GlassPicker<String>),
);

/// One paired device's card.
Finder _deviceCard(Endpoint endpoint) =>
    find.byKey(ValueKey('devices-paired-${endpoint.storageKey}'));

/// The action menu of one paired device.
Finder _deviceMenu(Endpoint endpoint) => find.descendant(
  of: _deviceCard(endpoint),
  matching: find.byType(PopupMenuButton<String>),
);

/// Scrolls the list until [finder] is part of the tree, then into view.
Future<void> _scrollTo(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(finder, 200, maxScrolls: 40);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('device ledger identifies the active desktop in text', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final office = _endpoint(
      'office',
      'Office Mac',
      'https://office.example.com',
    );
    final home = _endpoint('home', 'Home Mac', 'https://home.example.com');

    await _show(tester, paired: [office, home], active: office);

    expect(find.byType(RefreshIndicator), findsOneWidget);
    expect(find.text('Devices & Settings'), findsOneWidget);
    expect(find.text('Paired devices'), findsOneWidget);
    expect(find.text('Office Mac'), findsOneWidget);
    expect(find.text('Home Mac'), findsOneWidget);
    // The address is the address. Which desktop is in use is said apart from
    // it, so a long address can no longer cut the word off.
    expect(find.text('office.example.com'), findsOneWidget);
    expect(find.text('home.example.com'), findsOneWidget);
    expect(find.text('office.example.com · Current'), findsNothing);
    expect(find.byKey(_pill), findsOneWidget);
    expect(find.text('Current'), findsOneWidget);
    expect(_desktopGlyphs, findsNWidgets(2));
    expect(find.text('Add device with QR code'), findsOneWidget);
    expect(find.byIcon(Icons.computer_rounded), findsNothing);
  });

  testWidgets('the page reads in the device language', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final office = _endpoint(
      'office',
      'Office Mac',
      'https://office.example.com',
    );
    await _show(
      tester,
      locale: const Locale('zh'),
      paired: [office],
      active: office,
    );
    expect(find.text('设置与设备'), findsOneWidget);
    expect(find.text('已配对设备'), findsOneWidget);
    expect(find.text('当前'), findsOneWidget);
    expect(find.text('扫码添加设备'), findsOneWidget);
    expect(find.text('登录 Kode 账号'), findsOneWidget);
    expect(find.text('还没有已配对的设备'), findsNothing);

    // Nothing to pair yet is said in Chinese as well.
    await _show(tester, locale: const Locale('zh'));
    expect(find.text('登录 Kode 账号'), findsOneWidget);
    expect(find.text('还没有已配对的设备'), findsOneWidget);
    expect(find.textContaining('显示配对二维码'), findsOneWidget);
  });

  testWidgets('no English of the old page is left on a Chinese phone', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final office = _endpoint(
      'office',
      'Office Mac',
      'https://office.example.com',
    );
    await _show(
      tester,
      locale: const Locale('zh'),
      paired: [office],
      active: office,
    );
    // Everything the page used to say in English only, whatever the phone's
    // language was.
    final shown = tester
        .widgetList<Text>(find.byType(Text))
        .map((text) => text.data);
    for (final english in [
      'Devices',
      'Paired devices',
      'Add device with QR code',
      'Current',
      'Sign in with a Kode account',
      'No paired devices yet',
    ]) {
      expect(shown, isNot(contains(english)));
    }
  });

  testWidgets('a phone without an account is asked to sign in from the list', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester);
    final banner = find.byKey(const ValueKey('devices-account-banner'));
    expect(banner, findsOneWidget);
    expect(
      find.descendant(
        of: banner,
        matching: find.text('Sign in with a Kode account'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: banner,
        matching: find.byWidgetPredicate(
          (widget) =>
              widget is DshVectorIcon && widget.glyph == DshGlyph.userOutline,
        ),
      ),
      findsOneWidget,
    );
    // The sign-in is a row of the list now, not a second control under the
    // one action at the bottom.
    expect(
      find.descendant(of: banner, matching: find.byType(TextButton)),
      findsNothing,
    );
    expect(find.byType(FilledButton), findsOneWidget);
    expect(find.byKey(const ValueKey('devices-paired-empty')), findsOneWidget);
    expect(find.text('No paired devices yet'), findsOneWidget);
  });

  testWidgets('a signed-in phone lists its account desktops instead', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final session = _Account().build();
    final current = session.endpointFor(
      const AccountDevice(
        deviceId: 'existing',
        name: 'Existing host',
        online: true,
      ),
    );
    await _show(
      tester,
      account: _Account.new,
      relay: _Relay(),
      active: current,
    );

    expect(find.byKey(const ValueKey('devices-account-banner')), findsNothing);
    expect(find.text('Account & cloud desktops'), findsOneWidget);
    expect(find.text('Ada'), findsOneWidget);
    expect(find.text('Kode account · email'), findsOneWidget);
    expect(find.text('Existing host'), findsOneWidget);
    expect(find.text('Online'), findsOneWidget);
    expect(find.text('Spare host'), findsOneWidget);
    expect(find.text('Offline'), findsOneWidget);
    // Only the desktop in use carries the word, beside its name.
    expect(find.byKey(_pill), findsOneWidget);
    expect(find.text('Online · Current'), findsNothing);
    // A signed-in phone has its desktops above; it is not walked through
    // pairing a first one.
    expect(find.byKey(const ValueKey('devices-paired-empty')), findsNothing);
    expect(find.text('No devices added with a QR code yet.'), findsOneWidget);
    expect(find.textContaining('Show Pairing QR'), findsNothing);
  });

  testWidgets('a long name or address never crowds out the Current pill', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    const name =
        'A desktop with a name that goes on for longer than any row can show';
    final endpoint = _endpoint(
      'long',
      name,
      'https://a-subdomain-that-keeps-going.and-keeps-going.example.internal',
    );
    for (final textScale in [1.0, 1.6]) {
      await _show(
        tester,
        size: const Size(320, 640),
        textScale: textScale,
        paired: [endpoint],
        active: endpoint,
      );
      expect(tester.takeException(), isNull);
      // Large text pushes the row under the fold of a small screen.
      await _scrollTo(tester, _deviceCard(endpoint));
      final pill = find.byKey(_pill);
      final pillText = find.descendant(
        of: pill,
        matching: find.text('Current'),
      );
      expect(_isCut(tester, pillText), isFalse);
      // The pill is as wide as its own text and padding, not a leftover of
      // the row.
      expect(
        tester.getSize(pill).width,
        moreOrLessEquals(tester.getSize(pillText).width + 12, epsilon: .01),
      );
      // The name is what gives way.
      expect(_isCut(tester, find.text(name)), isTrue);
    }
  });

  testWidgets('the page fits a narrow screen with large text', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final office = _endpoint(
      'office',
      'Office Mac with a fairly long name',
      'https://office.example.com',
    );
    final home = _endpoint('home', 'Home Mac', 'https://home.example.com');
    _answerAppVersion('0.3.1-rc.2', '1798114457');
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      // Paired devices, signed out.
      await _show(
        tester,
        theme: theme,
        size: const Size(320, 640),
        textScale: 1.6,
        paired: [office, home],
        active: office,
      );
      expect(tester.takeException(), isNull);

      // Account desktops, signed in.
      await _show(
        tester,
        theme: theme,
        size: const Size(320, 640),
        textScale: 1.6,
        account: _Account.new,
        relay: _Relay(),
      );
      expect(tester.takeException(), isNull);
      expect(_desktopGlyphs, findsNWidgets(2));
    }
  });

  testWidgets('the status bar follows the theme, not the transparent bar', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    // Dark icons on the light theme, light icons on the dark one.
    for (final (theme, icons) in [
      (KillLaTheme.light(), Brightness.dark),
      (KillLaTheme.dark(), Brightness.light),
    ]) {
      await _show(tester, theme: theme);
      final overlayStyles = tester
          .widgetList<AnnotatedRegion<SystemUiOverlayStyle>>(
            find.byWidgetPredicate(
              (widget) => widget is AnnotatedRegion<SystemUiOverlayStyle>,
            ),
          );
      // A transparent AppBar would otherwise ask for white icons, which the
      // light theme's background cannot show.
      expect(overlayStyles, isNotEmpty);
      for (final region in overlayStyles) {
        expect(region.value.statusBarIconBrightness, icons);
      }
    }
  });

  testWidgets('removing a desktop asks first, in the device language', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final home = _endpoint('home', 'Home Mac', 'https://home.example.com');
    await _show(tester, paired: [home]);
    await tester.tap(_deviceMenu(home));
    await tester.pumpAndSettle();
    // The desktop in use has no "switch" entry, the others do.
    expect(find.text('Switch to device'), findsOneWidget);
    await tester.tap(find.text('Remove device'));
    await tester.pumpAndSettle();
    expect(find.text('Remove Home Mac?'), findsOneWidget);
    expect(
      find.textContaining('The computer and other paired phones are unaffected.'),
      findsOneWidget,
    );
    expect(
      find.textContaining('Away from the computer or the office network'),
      findsOneWidget,
      reason: 'the only connection warns about losing remote access',
    );
    expect(find.text('Cancel'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();

    await _show(tester, locale: const Locale('zh'), paired: [home]);
    await tester.tap(_deviceMenu(home));
    await tester.pumpAndSettle();
    expect(find.text('切换到此设备'), findsOneWidget);
    await tester.tap(find.text('移除设备'));
    await tester.pumpAndSettle();
    expect(find.text('移除「Home Mac」？'), findsOneWidget);
    expect(find.textContaining('不会影响电脑端或其他已配对手机'), findsOneWidget);
    expect(find.text('取消'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
  });

  testWidgets('Send action follows the desktop until the phone chooses one', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester, home: const SettingsScreen());
    final preferences = await SharedPreferences.getInstance();

    expect(find.text('Preferences'), findsOneWidget);
    expect(find.text('Send action while running'), findsOneWidget);
    expect(find.text('Follow desktop'), findsOneWidget);
    expect(preferences.containsKey('busy_send_mode'), isFalse);

    await _scrollTo(tester, _preferenceMenu);
    await tester.tap(_preferenceMenu);
    await tester.pumpAndSettle();
    expect(find.text('Queue'), findsOneWidget);
    expect(find.text('Insert now'), findsOneWidget);

    await tester.tap(find.text('Insert now'));
    await tester.pumpAndSettle();
    expect(preferences.getString('busy_send_mode'), 'steer');
    expect(find.text('Insert now'), findsOneWidget);
    expect(find.text('Follow desktop'), findsNothing);

    // Following the desktop again clears the stored choice instead of
    // writing a value that would override the desktop's own setting.
    await tester.tap(_preferenceMenu);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Follow desktop').last);
    await tester.pumpAndSettle();
    expect(preferences.containsKey('busy_send_mode'), isFalse);
    expect(find.text('Follow desktop'), findsOneWidget);
  });

  testWidgets('a stored choice is restored and an unknown one is ignored', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues(_chosen('queue'));
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Queue'), findsOneWidget);

    SharedPreferences.setMockInitialValues({..._chosen('bogus')});
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Follow desktop'), findsOneWidget);
  });

  testWidgets('a choice stored by an older build follows the desktop', (
    tester,
  ) async {
    // A build before #332 stored the pick without the marker of today.
    SharedPreferences.setMockInitialValues({'busy_send_mode': 'queue'});
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Follow desktop'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('devices-busy-send-preference')),
      findsOneWidget,
    );
    final preferences = await SharedPreferences.getInstance();
    expect(preferences.containsKey('busy_send_mode'), isFalse);
    expect(preferences.getBool('busy_send_mode_legacy_choice_dropped'), isTrue);

    // It is dropped once: a choice made since is still the phone's own.
    await _scrollTo(tester, _preferenceMenu);
    await tester.tap(_preferenceMenu);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Insert now'));
    await tester.pumpAndSettle();
    expect(preferences.getString('busy_send_mode'), 'steer');

    SharedPreferences.setMockInitialValues({..._chosen('steer')});
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Insert now'), findsOneWidget);
  });

  testWidgets('a new phone is marked without a stored choice', (tester) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Follow desktop'), findsOneWidget);
    final preferences = await SharedPreferences.getInstance();
    // Without the marker the first choice would be dropped on the next start.
    expect(preferences.containsKey('busy_send_mode'), isFalse);
    expect(preferences.getBool('busy_send_mode_legacy_choice_dropped'), isTrue);
  });

  testWidgets('the preferences name the version of the installed package', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    _answerAppVersion('0.3.1-rc.2', '1798114457');
    await _show(tester, home: const SettingsScreen());
    await _scrollTo(tester, find.byKey(const ValueKey('devices-app-version')));
    expect(find.text('Version'), findsOneWidget);
    expect(find.text('0.3.1-rc.2 (build 1798114457)'), findsOneWidget);
    final built = DateTime.fromMillisecondsSinceEpoch(1798114457 * 1000);
    expect(find.text('Built ${_clock(built)}'), findsOneWidget);

    // A screen reader gets the version as one stop of its own and hears it
    // as a sentence instead of the punctuated line.
    final semantics = tester.ensureSemantics();
    final node = tester.getSemantics(find.text('Version'));
    expect(node.label, contains('Version 0.3.1-rc.2, build 1798114457'));
    expect(node.label, isNot(contains('0.3.1-rc.2 (build 1798114457)')));
    expect(node.label, isNot(contains('Send action while running')));
    semantics.dispose();
  });

  testWidgets('the version follows the package it was read from', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    // A number pinned by hand names no moment, so none is shown.
    _answerAppVersion('0.3.1-rc.2', '42');
    await _show(tester, home: const SettingsScreen());
    await _scrollTo(tester, find.byKey(const ValueKey('devices-app-version')));
    expect(find.text('0.3.1-rc.2 (build 42)'), findsOneWidget);
    expect(find.textContaining('Built'), findsNothing);
  });

  testWidgets('the version stays away where no native app answers', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester, home: const SettingsScreen());
    expect(find.text('Preferences'), findsOneWidget);
    expect(find.byKey(const ValueKey('devices-app-version')), findsNothing);
  });

  testWidgets('the version reads in the device language', (tester) async {
    SharedPreferences.setMockInitialValues({});
    _answerAppVersion('0.3.1-rc.2', '1798114457');
    await _show(
      tester,
      locale: const Locale('zh'),
      home: const SettingsScreen(),
    );
    await _scrollTo(tester, find.byKey(const ValueKey('devices-app-version')));
    expect(find.text('版本'), findsOneWidget);
    expect(find.text('0.3.1-rc.2（构建 1798114457）'), findsOneWidget);
    final built = DateTime.fromMillisecondsSinceEpoch(1798114457 * 1000);
    expect(find.text('构建于 ${_clock(built)}'), findsOneWidget);
  });

  testWidgets('the version fits a narrow screen with large text', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    _answerAppVersion('0.3.1-rc.2', '1798114457');
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _show(
        tester,
        theme: theme,
        size: const Size(320, 640),
        textScale: 1.6,
        home: const SettingsScreen(),
      );
      expect(tester.takeException(), isNull);
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('devices-app-version')),
        200,
      );
      expect(tester.takeException(), isNull);
      expect(find.text('0.3.1-rc.2 (build 1798114457)'), findsOneWidget);
      expect(find.textContaining('Built '), findsOneWidget);
    }
  });

  testWidgets('the preference menu keeps the theme text color', (tester) async {
    SharedPreferences.setMockInitialValues({});
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _show(tester, theme: theme, home: const SettingsScreen());
      await _scrollTo(tester, _preferenceMenu);
      await tester.tap(_preferenceMenu);
      await tester.pumpAndSettle();
      final menu = find.byKey(const ValueKey('settings-busy-send-picker-menu'));
      expect(menu, findsOneWidget);
      final labels = find.descendant(of: menu, matching: find.byType(Text));
      expect(labels, findsNWidgets(3));
      for (final element in labels.evaluate()) {
        final label = element.widget as Text;
        expect(label.style?.color, theme.colorScheme.onSurface);
      }
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
    }
  });

  testWidgets('the preference card fits a narrow screen with large text', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _show(
        tester,
        theme: theme,
        size: const Size(320, 640),
        textScale: 1.6,
        home: const SettingsScreen(),
      );
      expect(tester.takeException(), isNull);

      // The picker drops below its text, and still opens once scrolled to.
      await _scrollTo(tester, _preferenceMenu);
      await tester.tap(_preferenceMenu);
      await tester.pumpAndSettle();
      final menu = find.byKey(const ValueKey('settings-busy-send-picker-menu'));
      expect(menu, findsOneWidget);
      expect(
        find.descendant(of: menu, matching: find.byType(Text)),
        findsNWidgets(3),
      );
      expect(tester.takeException(), isNull);
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
    }
  });

  testWidgets('signing out asks first, then keeps the QR-paired card', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final qr = _endpoint('home', 'Home Mac', 'https://sync.example.com');
    final session = _Account().build();
    final relayDesktop = session.endpointFor(
      const AccountDevice(
        deviceId: 'existing',
        name: 'Existing host',
        online: true,
      ),
    );
    final storage = _MemoryEndpoints(
      EndpointCollection(
        endpoints: [relayDesktop, qr],
        activeKey: relayDesktop.storageKey,
      ),
    );
    await _show(
      tester,
      account: _SignOutAccount.new,
      relay: _Relay(),
      endpoints: storage,
      paired: [qr],
      active: relayDesktop,
    );
    // Tonal confirm buttons never add a second filled main CTA.
    expect(find.byType(FilledButton), findsOneWidget);

    await tester.tap(find.byTooltip('Account actions'));
    await tester.pumpAndSettle();
    expect(find.text('Sign out…'), findsOneWidget);
    await tester.tap(find.text('Sign out…'));
    await tester.pumpAndSettle();
    expect(find.text('Sign out of Ada?'), findsOneWidget);
    expect(
      find.textContaining('QR-paired devices stay on this phone'),
      findsOneWidget,
    );

    // Cancelling keeps the account and its cloud desktops.
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('devices-account-desktops')),
      findsOneWidget,
    );
    expect(find.text('Existing host'), findsOneWidget);

    // Confirming clears the account but leaves the QR binding alone.
    await tester.tap(find.byTooltip('Account actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out…'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('devices-account-desktops')),
      findsNothing,
    );
    expect(find.text('Home Mac'), findsOneWidget);
    expect(find.text('Sign in with a Kode account'), findsOneWidget);
    expect(find.byType(FilledButton), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a palm-only account without a palm gets the strong warning', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester, account: _NoRecoveryAccount.new, relay: _Relay());
    await tester.tap(find.byTooltip('Account actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out…'));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('cannot be recovered on any device'),
      findsOneWidget,
    );
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
  });

  testWidgets('an offline desktop still has a menu and a failed removal says so', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final session = _Account().build();
    final active = session.endpointFor(
      const AccountDevice(
        deviceId: 'existing',
        name: 'Existing host',
        online: true,
      ),
    );
    await _show(
      tester,
      account: _Account.new,
      relay: _OldRelay(),
      endpoints: _MemoryEndpoints(
        EndpointCollection(endpoints: [active], activeKey: active.storageKey),
      ),
      active: active,
    );
    expect(find.byTooltip('Actions for Spare host'), findsOneWidget);
    await tester.tap(find.byTooltip('Actions for Spare host'));
    await tester.pumpAndSettle();
    expect(find.text('Remove from list'), findsOneWidget);
    await tester.tap(find.text('Remove from list'));
    await tester.pumpAndSettle();
    expect(find.text('Remove Spare host from your account?'), findsOneWidget);
    await tester.tap(find.text('Remove device'));
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey('devices-account-inline-error')),
      findsOneWidget,
    );
    expect(find.text('Update the server to use this action.'), findsOneWidget);
    expect(find.text('Spare host'), findsOneWidget, reason: 'no local fake removal');
    expect(find.byType(FilledButton), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'remote tab title renders completely without ellipsis or overflow across phone widths and locales',
    (tester) async {
      SharedPreferences.setMockInitialValues({});
      final longHost = _endpoint(
        'macbook-pro',
        'MacBook Pro 16-inch M4 Max Engineering Workstation',
        'https://workstation.example.com',
      );
      final cases = [
        (size: const Size(390, 844), scale: 1.0, locale: const Locale('en'), expected: 'Remote', active: longHost),
        (size: const Size(375, 812), scale: 1.0, locale: const Locale('en'), expected: 'Remote', active: longHost),
        (size: const Size(375, 812), scale: 1.15, locale: const Locale('en'), expected: 'Remote', active: longHost),
        (size: const Size(390, 844), scale: 1.0, locale: const Locale('zh'), expected: '远程', active: longHost),
        (size: const Size(375, 812), scale: 1.15, locale: const Locale('zh'), expected: '远程', active: longHost),
        (size: const Size(375, 812), scale: 1.15, locale: const Locale('zh'), expected: '远程', active: null),
      ];

      for (final c in cases) {
        await _show(
          tester,
          size: c.size,
          textScale: c.scale,
          locale: c.locale,
          paired: [longHost],
          active: c.active,
          home: const DevicesScreen(asRemoteTab: true),
        );

        final titleFinder = find.byKey(const ValueKey('remote-tab-title'));
        final refreshFinder = find.byKey(
          const ValueKey('remote-refresh-button'),
        );
        expect(titleFinder, findsOneWidget);
        expect(find.text(c.expected), findsOneWidget);
        expect(
          _isCut(tester, titleFinder),
          isFalse,
          reason:
              '${c.expected} should not be truncated at ${c.size.width}px scale ${c.scale}',
        );
        expect(refreshFinder, findsOneWidget);

        final titleRect = tester.getRect(titleFinder);
        final refreshRect = tester.getRect(refreshFinder);
        expect(titleRect.right, lessThan(refreshRect.left));
        expect(refreshRect.right, lessThanOrEqualTo(c.size.width));
        expect(tester.takeException(), isNull);
      }
    },
  );
}
