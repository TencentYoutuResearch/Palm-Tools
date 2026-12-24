import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/devices/devices_screen.dart';
import 'package:kode_mobile/src/ui/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

Endpoint _endpoint(String id, String name, String serverUrl) => Endpoint(
  serverUrl: serverUrl,
  token: 'token-$id',
  deviceId: id,
  deviceName: name,
);

Future<void> _show(
  WidgetTester tester, {
  ThemeData? theme,
  Size size = const Size(800, 1200),
  double textScale = 1,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final office = _endpoint(
    'office',
    'Office Mac',
    'https://office.example.com',
  );
  await tester.pumpWidget(
    // A reused scope would keep the preference it loaded for the last tree.
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        endpointProvider.overrideWith((ref) => office),
        savedEndpointsProvider.overrideWith((ref) => [office]),
      ],
      child: MaterialApp(
        theme: theme ?? KillLaTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: const DevicesScreen(),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

/// The preference card's own menu; device rows have menus of their own.
Finder get _preferenceMenu => find.descendant(
  of: find.byKey(const ValueKey('devices-busy-send-preference')),
  matching: find.byType(PopupMenuButton<String>),
);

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

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          endpointProvider.overrideWith((ref) => office),
          savedEndpointsProvider.overrideWith((ref) => [office, home]),
        ],
        child: MaterialApp(
          theme: KillLaTheme.light(),
          home: const DevicesScreen(),
        ),
      ),
    );

    expect(find.byType(RefreshIndicator), findsOneWidget);
    expect(find.text('Paired devices'), findsOneWidget);
    expect(find.text('Office Mac'), findsOneWidget);
    expect(find.text('Home Mac'), findsOneWidget);
    expect(find.text('office.example.com · Current'), findsOneWidget);
    expect(find.text('Add device with QR code'), findsOneWidget);
    expect(find.byIcon(Icons.computer_rounded), findsNWidgets(2));
  });

  testWidgets('Send action follows the desktop until the phone chooses one', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    await _show(tester);
    final preferences = await SharedPreferences.getInstance();

    expect(find.text('Preferences'), findsOneWidget);
    expect(find.text('Send action while running'), findsOneWidget);
    expect(find.text('Follow desktop'), findsOneWidget);
    expect(preferences.containsKey('busy_send_mode'), isFalse);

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
    SharedPreferences.setMockInitialValues({'busy_send_mode': 'queue'});
    await _show(tester);
    expect(find.text('Queue'), findsOneWidget);

    SharedPreferences.setMockInitialValues({'busy_send_mode': 'bogus'});
    await _show(tester);
    expect(find.text('Follow desktop'), findsOneWidget);
  });

  testWidgets('the preference menu keeps the theme text color', (tester) async {
    SharedPreferences.setMockInitialValues({});
    for (final theme in [KillLaTheme.light(), KillLaTheme.dark()]) {
      await _show(tester, theme: theme);
      await tester.tap(_preferenceMenu);
      await tester.pumpAndSettle();
      final items = find.byType(PopupMenuItem<String>);
      expect(items, findsNWidgets(3));
      for (final element in items.evaluate()) {
        final row = (element.widget as PopupMenuItem<String>).child as Row;
        final label = (row.children.last as Expanded).child as Text;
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
      );
      expect(tester.takeException(), isNull);

      // The picker drops below its text, and still opens once scrolled to.
      await tester.ensureVisible(_preferenceMenu);
      await tester.pumpAndSettle();
      await tester.tap(_preferenceMenu);
      await tester.pumpAndSettle();
      expect(find.byType(PopupMenuItem<String>), findsNWidgets(3));
      expect(tester.takeException(), isNull);
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
    }
  });
}
