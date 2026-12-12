import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/attachment_views.dart';
import 'package:kode_mobile/src/ui/sessions/message_link.dart';

void main() {
  test('only HTTP and HTTPS become external website links', () {
    for (final scheme in ['http', 'https']) {
      expect(MessageLink.parse('$scheme://example.com'), isA<WebsiteLink>());
    }
    for (final target in [
      'javascript:alert(1)',
      'data:text/plain,hello',
      'mailto:user@example.com',
      '//example.com/file.txt',
      'file://example.com/file.txt',
    ]) {
      expect(() => MessageLink.parse(target), throwsFormatException);
    }
  });

  test('file URI query and line ranges do not enter the preview path', () {
    final link =
        MessageLink.parse('file://localhost/work/a%20b.ts?view=source#L10-L20')
            as WorkspaceFileLink;
    expect(link.path, '/work/a b.ts');
    expect(link.lines, (start: 10, end: 20));
    for (final (href, path) in [
      ('file:///work/a.ts#L1', '/work/a.ts'),
      ('src/a.ts#L1', 'src/a.ts'),
      ('/work/a.ts?view=source#L1', '/work/a.ts'),
      ('file:///C:/work/a.ts#L1', 'C:/work/a.ts'),
      (r'C:\work\a.ts#L1', r'C:\work\a.ts'),
    ]) {
      final file = MessageLink.parse(href) as WorkspaceFileLink;
      expect(file.path, path);
      expect(file.lines, (start: 1, end: 1));
    }
  });

  testWidgets('bare website links and anchored file links are tappable', (
    tester,
  ) async {
    String? tapped;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: MarkdownBody(
            data: 'https://example.com\n\n[Source](src/a.ts#L3-L5)',
            onTapLink: (_, href, _) => tapped = href,
          ),
        ),
      ),
    );
    await tester.tap(find.text('https://example.com'));
    expect(tapped, 'https://example.com');
    await tester.tap(find.text('Source'));
    final file = MessageLink.parse(tapped!) as WorkspaceFileLink;
    expect(file.path, 'src/a.ts');
    expect(file.lines, (start: 3, end: 5));
  });

  testWidgets('text preview renders source and the targeted line number', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: TextFilePreview(
            content: 'first\nsecond',
            lines: (start: 2, end: 2),
          ),
        ),
      ),
    );
    expect(find.text('Line 2'), findsOneWidget);
    expect(find.text('2  second'), findsOneWidget);
    expect(find.text('Copy text'), findsOneWidget);
  });
}
