import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/attachments.dart';
import 'package:kode_mobile/src/ui/sessions/attachment_views.dart';

void main() {
  testWidgets('remote video card exposes the format and opens its path', (
    tester,
  ) async {
    const path = '/tmp/kode-attachments/upload-1234/clip.mp4';
    String? opened;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: MessageAttachments(
            attachments: splitAttachmentMessage(
              composeAttachmentMessage('', [path]),
            ).attachments,
            openRemote: (path) => opened = path,
          ),
        ),
      ),
    );
    expect(find.byIcon(Icons.play_circle_fill), findsOneWidget);
    expect(find.text('MP4 · Remote'), findsOneWidget);
    await tester.tap(find.text('clip.mp4'));
    expect(opened, path);
  });

  testWidgets('video attempts network before invoking the legacy fallback', (
    tester,
  ) async {
    final attempts = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () => openNetworkVideo(
              context,
              name: 'clip.mp4',
              uri: Uri.parse('https://bridge.example/api/v1/sessions/7/media'),
              headers: () async {
                attempts.add('network');
                throw const FormatException('gateway unavailable');
              },
              localFallback: () async {
                attempts.add('fallback');
                throw const FormatException('legacy preview unavailable');
              },
            ),
            child: const Text('open'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(attempts, ['network', 'fallback']);
    expect(
      find.text('Video unavailable or format unsupported.'),
      findsOneWidget,
    );
  });
}
