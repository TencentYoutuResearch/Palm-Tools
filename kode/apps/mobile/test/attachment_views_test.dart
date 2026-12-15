import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/attachments.dart';
import 'package:kode_mobile/src/ui/sessions/attachment_views.dart';
import 'package:kode_mobile/src/ui/sessions/message_link.dart';

Future<void> _pumpUntil(
  WidgetTester tester,
  bool Function() ready, {
  int maxRounds = 30,
}) async {
  for (var i = 0; i < maxRounds; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 20)),
    );
    await tester.pump();
    if (ready()) return;
  }
}

void main() {
  test('MessageLink parses directory paths and path join/parent helpers work across POSIX and Windows', () {
    final dirLink = MessageLink.parse('artifacts/dist/') as WorkspaceFileLink;
    expect(dirLink.path, 'artifacts/dist');
    expect(dirLink.name, 'dist');
    expect(dirLink.isDirectoryHint, isTrue);

    final absDir =
        MessageLink.parse('file:///Users/alice/out/') as WorkspaceFileLink;
    expect(absDir.path, '/Users/alice/out');
    expect(absDir.name, 'out');
    expect(absDir.isDirectoryHint, isTrue);

    final winDir = MessageLink.parse(r'C:\work\dist\') as WorkspaceFileLink;
    expect(winDir.path, r'C:\work\dist');
    expect(winDir.name, 'dist');
    expect(winDir.isDirectoryHint, isTrue);

    expect(joinRemotePath('docs', 'spec.pdf'), 'docs/spec.pdf');
    expect(joinRemotePath('/work/', 'a.apk'), '/work/a.apk');
    expect(joinRemotePath(r'C:\work', 'a.zip'), r'C:\work\a.zip');
    expect(parentRemotePath('/work/docs/a.md'), '/work/docs');
    expect(parentRemotePath('docs'), '.');
    expect(parentRemotePath('/'), isNull);
    expect(parentRemotePath(r'C:\work\out'), r'C:\work');
    expect(parentRemotePath(r'C:\work'), r'C:\');
  });

  test('buildSandboxedHtmlDocument separates safe static mode and interactive sandbox mode', () {
    const html = '<h1>Design</h1><script>document.title="ok"</script>';
    expect(htmlContainsScript(html), isTrue);
    expect(htmlContainsScript('<h1>Static</h1>'), isFalse);

    final safe = buildSandboxedHtmlDocument(html, allowScripts: false);
    expect(safe, contains('sandbox=""'));
    expect(safe, isNot(contains('allow-scripts')));
    expect(safe, isNot(contains('script-src')));
    expect(safe, contains('&lt;script&gt;'));

    final interactive = buildSandboxedHtmlDocument(html, allowScripts: true);
    expect(interactive, contains('sandbox="allow-scripts allow-forms allow-modals"'));
    expect(interactive, isNot(contains('allow-same-origin')));
    expect(interactive, isNot(contains('allow-top-navigation')));
    expect(interactive, contains("connect-src 'none'"));
    expect(interactive, contains("script-src 'unsafe-inline'"));
  });

  testWidgets('HtmlArtifactScreen toggles interactive sandbox, source view, and open/share actions', (
    tester,
  ) async {
    final tmp = Directory.systemTemp.createTempSync('kode-html-view-test-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final file = File('${tmp.path}/mockup.html')
      ..writeAsStringSync(
        '<!doctype html><html><body><button onclick="go()">Run</button><script>function go(){}</script></body></html>',
      );

    String? openedPath;
    String? sharedPath;
    final renderedStates = <bool>[];

    await tester.pumpWidget(
      MaterialApp(
        home: HtmlArtifactScreen(
          path: file.path,
          name: 'mockup.html',
          size: file.lengthSync(),
          onOpenExternal: (_, path, _) async => openedPath = path,
          onShareFile: (_, path, _) async => sharedPath = path,
          surfaceBuilder: (_, {required content, required allowScripts}) {
            renderedStates.add(allowScripts);
            return Center(
              child: Text(allowScripts ? 'INTERACTIVE_VIEW' : 'SAFE_VIEW'),
            );
          },
        ),
      ),
    );
    await _pumpUntil(
      tester,
      () => find.text('SAFE_VIEW').evaluate().isNotEmpty,
    );

    expect(find.text('SAFE_VIEW'), findsOneWidget);
    expect(find.text('Scripts paused in safe mode'), findsOneWidget);
    expect(renderedStates.last, isFalse);

    // Enable controlled interactive sandbox.
    await tester.tap(find.text('Enable interactive'));
    await tester.pumpAndSettle();
    expect(find.text('INTERACTIVE_VIEW'), findsOneWidget);
    expect(
      find.text('Interactive sandbox · network & local files blocked'),
      findsOneWidget,
    );
    expect(renderedStates.last, isTrue);

    // Switch to source view.
    await tester.tap(find.byTooltip('View HTML source'));
    await tester.pumpAndSettle();
    expect(find.byType(TextFilePreview), findsOneWidget);

    // Open externally and Share actions pass the cached HTML file.
    await tester.tap(find.byTooltip('Open externally'));
    await tester.pump();
    expect(openedPath, file.path);

    await tester.tap(find.byTooltip('Share or save'));
    await tester.pump();
    expect(sharedPath, file.path);
  });

  testWidgets('binary artifact sheet offers Open and Share / Save actions', (
    tester,
  ) async {
    final tmp = Directory.systemTemp.createTempSync('kode-bin-sheet-test-');
    addTearDown(() => tmp.deleteSync(recursive: true));
    final pdf = File('${tmp.path}/spec.pdf')..writeAsBytesSync([0x25, 0x50, 0x44, 0x46]);

    String? opened;
    String? shared;

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => openLocalAttachment(
                context,
                path: pdf.path,
                name: 'spec.pdf',
                size: 4096,
                onOpenExternal: (_, path, _) async => opened = path,
                onShareFile: (_, path, _) async => shared = path,
              ),
              child: const Text('launch'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('launch'));
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pumpAndSettle();

    expect(find.text('spec.pdf'), findsOneWidget);
    expect(find.text('4 KB'), findsOneWidget);
    expect(find.text('Open'), findsOneWidget);
    expect(find.text('Share / Save'), findsOneWidget);

    await tester.tap(find.text('Open'));
    await tester.pump();
    expect(opened, pdf.path);

    await tester.tap(find.text('Share / Save'));
    await tester.pump();
    expect(shared, pdf.path);
  });

  testWidgets('SessionDirectoryBrowserScreen navigates subdirectories, parent, and opens selected files', (
    tester,
  ) async {
    final openedFiles = <String>[];
    final requestedDirs = <String>[];

    Future<SessionFsListing> load(String path) async {
      requestedDirs.add(path);
      if (path == 'dist') {
        return const SessionFsListing(
          atRoot: true,
          entries: [
            SessionFsEntry(name: 'release.apk', kind: 'file', size: 102400),
            SessionFsEntry(name: 'reports', kind: 'directory', size: 64),
          ],
        );
      }
      if (path == 'dist/reports') {
        return const SessionFsListing(
          atRoot: false,
          entries: [
            SessionFsEntry(name: 'summary.pdf', kind: 'file', size: 2048),
          ],
        );
      }
      return const SessionFsListing(atRoot: true, entries: []);
    }

    await tester.pumpWidget(
      MaterialApp(
        home: SessionDirectoryBrowserScreen(
          initialPath: 'dist',
          loadDirectory: load,
          onOpenFile: (path) async => openedFiles.add(path),
        ),
      ),
    );
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pumpAndSettle();

    expect(find.text('reports'), findsOneWidget);
    expect(find.text('release.apk'), findsOneWidget);
    // Root directory hides the Up button.
    expect(find.byTooltip('Parent folder'), findsNothing);

    // Enter subdirectory.
    await tester.tap(find.text('reports'));
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pumpAndSettle();
    expect(find.text('summary.pdf'), findsOneWidget);
    expect(find.byTooltip('Parent folder'), findsOneWidget);

    // Open file inside subdirectory.
    await tester.tap(find.text('summary.pdf'));
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pumpAndSettle();
    expect(openedFiles, ['dist/reports/summary.pdf']);

    // Navigate back up to parent directory.
    await tester.tap(find.byTooltip('Parent folder'));
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pumpAndSettle();
    expect(find.text('release.apk'), findsOneWidget);
    expect(requestedDirs, ['dist', 'dist/reports', 'dist']);
  });
}
