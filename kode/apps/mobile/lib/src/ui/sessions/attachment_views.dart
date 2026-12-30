import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:archive/archive_io.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:gal/gal.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:video_player/video_player.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

import '../../l10n/app_strings.dart';
import '../../protocol/attachments.dart';
import '../../storage/attachment_previews.dart';
import 'markdown_image.dart';
import 'message_link.dart';

IconData attachmentIcon(AttachmentKind kind) => switch (kind) {
  AttachmentKind.image => Icons.image_outlined,
  AttachmentKind.video => Icons.movie_outlined,
  AttachmentKind.archive => Icons.folder_zip_outlined,
  AttachmentKind.file => Icons.insert_drive_file_outlined,
};

String _extension(String name) {
  final dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.substring(dot + 1).toUpperCase();
}

/// Square tile: the image itself when a local copy exists, else a typed icon.
class AttachmentThumb extends StatelessWidget {
  final String name;
  final String? localPath;
  final double size;

  const AttachmentThumb({
    super.key,
    required this.name,
    required this.localPath,
    required this.size,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final kind = attachmentKindOf(name);
    final ratio = MediaQuery.devicePixelRatioOf(context);
    final fallback = Column(
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        Icon(attachmentIcon(kind), color: colors.onSurfaceVariant),
        if (_extension(name).isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(
              _extension(name),
              maxLines: 1,
              overflow: TextOverflow.clip,
              style: TextStyle(fontSize: 9, color: colors.onSurfaceVariant),
            ),
          ),
      ],
    );
    return ClipRRect(
      borderRadius: BorderRadius.circular(12),
      child: Container(
        width: size,
        height: size,
        color: colors.surfaceContainerHighest,
        child: kind == AttachmentKind.image && localPath != null
            ? Image.file(
                File(localPath!),
                fit: BoxFit.cover,
                cacheWidth: (size * ratio).round(),
                errorBuilder: (_, _, _) => fallback,
              )
            : fallback,
      ),
    );
  }
}

/// Attachments named by a sent message. Files this phone attached recently
/// show their local preview; others show the name only.
class MessageAttachments extends StatefulWidget {
  final List<AttachmentReference> attachments;
  // A private session never consults the shared preview index.
  final Map<String, AttachmentPreview>? privatePreviews;

  final ValueChanged<String>? openRemote;
  const MessageAttachments({
    super.key,
    required this.attachments,
    this.privatePreviews,
    this.openRemote,
  });

  @override
  State<MessageAttachments> createState() => _MessageAttachmentsState();
}

class _MessageAttachmentsState extends State<MessageAttachments> {
  final _store = AttachmentPreviewStore.instance;

  @override
  void initState() {
    super.initState();
    if (widget.privatePreviews != null) return;
    _store.addListener(_changed);
    _store.ensureLoaded();
  }

  @override
  void dispose() {
    _store.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final images = <Widget>[];
    final files = <Widget>[];
    for (final ref in widget.attachments) {
      final previews = widget.privatePreviews;
      final preview = previews == null
          ? _store.lookup(ref.path)
          : previews[ref.path];
      void open() => preview == null
          ? (widget.openRemote == null
                ? _showRemoteOnly(context, ref)
                : widget.openRemote!(ref.path))
          : openLocalAttachment(
              context,
              path: preview.localPath,
              name: preview.name,
              size: preview.size,
            );
      if (ref.kind == AttachmentKind.video) {
        files.add(
          SizedBox(
            width: 192,
            child: Material(
              color: colors.surfaceContainerHighest,
              borderRadius: BorderRadius.circular(12),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                onTap: open,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    AspectRatio(
                      aspectRatio: 16 / 9,
                      child: ColoredBox(
                        color: colors.inverseSurface,
                        child: Icon(
                          Icons.play_circle_fill,
                          color: colors.onInverseSurface,
                          size: 42,
                        ),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            ref.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          Text(
                            '${_extension(ref.name)} · ${preview == null ? 'Remote' : 'On this device'}',
                            style: Theme.of(context).textTheme.labelSmall,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
        continue;
      }
      if (ref.kind == AttachmentKind.image && preview != null) {
        images.add(
          Semantics(
            button: true,
            label: 'Open ${ref.name}',
            child: GestureDetector(
              onTap: open,
              child: AttachmentThumb(
                name: ref.name,
                localPath: preview.localPath,
                size: 96,
              ),
            ),
          ),
        );
        continue;
      }
      files.add(
        Material(
          color: colors.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(12),
          child: InkWell(
            borderRadius: BorderRadius.circular(12),
            onTap: open,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    attachmentIcon(ref.kind),
                    size: 20,
                    color: colors.primary,
                  ),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          ref.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 13),
                        ),
                        Text(
                          preview == null
                              ? 'On desktop'
                              : formatAttachmentSize(preview.size),
                          style: TextStyle(
                            fontSize: 11,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (images.isNotEmpty)
          Wrap(
            alignment: WrapAlignment.end,
            spacing: 6,
            runSpacing: 6,
            children: images,
          ),
        if (images.isNotEmpty && files.isNotEmpty) const SizedBox(height: 6),
        for (final file in files)
          Padding(padding: const EdgeInsets.only(bottom: 4), child: file),
      ],
    );
  }
}

void _showRemoteOnly(BuildContext context, AttachmentReference ref) {
  showModalBottomSheet<void>(
    context: context,
    showDragHandle: true,
    builder: (context) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
        child: _FileHeader(
          name: ref.name,
          detail:
              'The preview on this phone has expired. '
              'The file is still on the desktop:\n${ref.path}',
          kind: ref.kind,
        ),
      ),
    ),
  );
}

typedef LocalFileHandler =
    Future<void> Function(BuildContext context, String path, String name);

typedef HtmlPreviewSurfaceBuilder =
    Widget Function(
      BuildContext context, {
      required String content,
      required bool allowScripts,
    });

final _htmlScriptPattern = RegExp(
  r'<script\b|javascript:|\son[a-z]+\s*=',
  caseSensitive: false,
);

/// Whether [content] appears to rely on scripts or inline DOM event handlers.
bool htmlContainsScript(String content) => _htmlScriptPattern.hasMatch(content);

/// Builds the sandboxed wrapper HTML document used to preview an HTML artifact.
///
/// - When [allowScripts] is `false` (default safe static mode), scripts and
///   network requests are completely disabled inside `<iframe sandbox="">`.
/// - When [allowScripts] is `true` (user-approved interactive sandbox), scripts
///   run inside an opaque-origin iframe (`allow-scripts allow-forms
///   allow-modals`, without `allow-same-origin` or `allow-top-navigation`) and
///   CSP still blocks outbound network connections (`connect-src 'none'`).
String buildSandboxedHtmlDocument(
  String content, {
  required bool allowScripts,
}) {
  final escaped = const HtmlEscape().convert(content);
  final csp = allowScripts
      ? "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src about: blob: data:"
      : "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; frame-src about:";
  final sandbox = allowScripts ? 'allow-scripts allow-forms allow-modals' : '';
  return '''<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="$csp">
<iframe sandbox="$sandbox" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="$escaped"></iframe>''';
}

Future<void> shareLocalFile(
  BuildContext context,
  String path, {
  String? subject,
}) async {
  final box = context.findRenderObject() as RenderBox?;
  await SharePlus.instance.share(
    ShareParams(
      files: [XFile(path)],
      subject: subject,
      sharePositionOrigin: box == null
          ? null
          : box.localToGlobal(Offset.zero) & box.size,
    ),
  );
}

/// Attempts to open [path] with a system handler; when the mobile sandbox
/// refuses raw `file://` launches, falls back to the native OS share / open-in
/// sheet so the user can pick an external viewer or browser.
Future<void> openLocalFileExternally(
  BuildContext context,
  String path,
  String name,
) async {
  try {
    final launched = await launchUrl(
      Uri.file(path),
      mode: LaunchMode.externalApplication,
    );
    if (launched) return;
  } catch (_) {
    // Mobile platforms commonly reject raw file:// intents and expect the OS
    // share / open-in sheet backed by FileProvider / UIDocumentInteraction.
  }
  if (!context.mounted) return;
  await shareLocalFile(context, path, subject: name);
}

/// Opens the local copy using the viewer for its file type.
Future<void> openLocalAttachment(
  BuildContext context, {
  required String path,
  required String name,
  required int size,
  bool documentPreview = false,
  PreviewLines? lines,
  int? sessionId,
  String? remoteBaseDirectory,
  LocalFileHandler? onOpenExternal,
  LocalFileHandler? onShareFile,
  HtmlPreviewSurfaceBuilder? htmlSurfaceBuilder,
}) async {
  final kind = attachmentKindOf(name);
  if (kind == AttachmentKind.image) {
    await openImageViewer(context, path: path, name: name);
    return;
  }
  final html = isHtmlFileName(name);
  final markdown = isMarkdownFileName(name);
  final video = kind == AttachmentKind.video;
  if (html && lines == null) {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => HtmlArtifactScreen(
          path: path,
          name: name,
          size: size,
          onOpenExternal: onOpenExternal,
          onShareFile: onShareFile,
          surfaceBuilder: htmlSurfaceBuilder,
        ),
      ),
    );
    return;
  }
  if (video ||
      html ||
      markdown ||
      documentPreview ||
      isPreviewableDocumentName(name)) {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          appBar: AppBar(
            title: Text(name, overflow: TextOverflow.ellipsis),
            actions: [
              Builder(
                builder: (buttonContext) => IconButton(
                  tooltip: 'Share or save',
                  icon: Icon(Icons.adaptive.share),
                  onPressed: () => onShareFile != null
                      ? onShareFile(buttonContext, path, name)
                      : shareLocalFile(buttonContext, path, subject: name),
                ),
              ),
            ],
          ),
          body: SafeArea(
            child: _ContentPreview(
              path: path,
              video: video,
              markdown: markdown && lines == null,
              lines: lines,
              sessionId: sessionId,
              remoteBaseDirectory: remoteBaseDirectory,
            ),
          ),
        ),
      ),
    );
    return;
  }
  await showModalBottomSheet<void>(
    context: context,
    showDragHandle: true,
    isScrollControlled: true,
    builder: (context) => DraggableScrollableSheet(
      expand: false,
      initialChildSize: name.toLowerCase().endsWith('.zip') ? 0.65 : 0.34,
      maxChildSize: 0.9,
      builder: (context, scroll) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _FileHeader(
                name: name,
                detail: formatAttachmentSize(size),
                kind: kind,
              ),
              const SizedBox(height: 16),
              Wrap(
                spacing: 10,
                runSpacing: 8,
                children: [
                  Builder(
                    builder: (buttonContext) => FilledButton.icon(
                      icon: const Icon(Icons.open_in_new_rounded, size: 18),
                      label: const Text('Open'),
                      onPressed: () => onOpenExternal != null
                          ? onOpenExternal(buttonContext, path, name)
                          : openLocalFileExternally(buttonContext, path, name),
                    ),
                  ),
                  Builder(
                    builder: (buttonContext) => OutlinedButton.icon(
                      icon: Icon(Icons.adaptive.share, size: 18),
                      label: const Text('Share / Save'),
                      onPressed: () => onShareFile != null
                          ? onShareFile(buttonContext, path, name)
                          : shareLocalFile(buttonContext, path, subject: name),
                    ),
                  ),
                ],
              ),
              if (name.toLowerCase().endsWith('.zip'))
                Expanded(
                  child: _ZipListing(path: path, scroll: scroll),
                ),
            ],
          ),
        ),
      ),
    ),
  );
}

/// Interactive/safe preview screen for local HTML artifacts.
class HtmlArtifactScreen extends StatefulWidget {
  final String path;
  final String name;
  final int size;
  final LocalFileHandler? onOpenExternal;
  final LocalFileHandler? onShareFile;
  final HtmlPreviewSurfaceBuilder? surfaceBuilder;

  const HtmlArtifactScreen({
    super.key,
    required this.path,
    required this.name,
    required this.size,
    this.onOpenExternal,
    this.onShareFile,
    this.surfaceBuilder,
  });

  @override
  State<HtmlArtifactScreen> createState() => _HtmlArtifactScreenState();
}

class _HtmlArtifactScreenState extends State<HtmlArtifactScreen> {
  static const _maxInlinePreviewBytes = 4 * 1024 * 1024;

  late final Future<String> _content = _readHtml();
  bool _allowScripts = false;
  bool _showSource = false;

  Future<String> _readHtml() async {
    final file = File(widget.path);
    final length = await file.length();
    if (length > _maxInlinePreviewBytes) {
      throw const FormatException('Document exceeds the 4 MB preview limit.');
    }
    final content = await file.readAsString();
    if (content.contains(String.fromCharCode(0))) {
      throw const FormatException('Preview requires a UTF-8 text file.');
    }
    return content;
  }

  Future<void> _openExternal(BuildContext buttonContext) =>
      widget.onOpenExternal != null
      ? widget.onOpenExternal!(buttonContext, widget.path, widget.name)
      : openLocalFileExternally(buttonContext, widget.path, widget.name);

  Future<void> _share(BuildContext buttonContext) => widget.onShareFile != null
      ? widget.onShareFile!(buttonContext, widget.path, widget.name)
      : shareLocalFile(buttonContext, widget.path, subject: widget.name);

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.name, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(
            tooltip: _allowScripts
                ? 'Switch to safe static mode'
                : 'Enable interactive scripts',
            icon: Icon(
              _allowScripts
                  ? Icons.shield_outlined
                  : Icons.play_circle_outline_rounded,
            ),
            onPressed: _showSource
                ? null
                : () => setState(() => _allowScripts = !_allowScripts),
          ),
          IconButton(
            tooltip: _showSource ? 'View rendered page' : 'View HTML source',
            icon: Icon(_showSource ? Icons.web_rounded : Icons.code_rounded),
            onPressed: () => setState(() => _showSource = !_showSource),
          ),
          Builder(
            builder: (buttonContext) => IconButton(
              tooltip: 'Open externally',
              icon: const Icon(Icons.open_in_new_rounded),
              onPressed: () => _openExternal(buttonContext),
            ),
          ),
          Builder(
            builder: (buttonContext) => IconButton(
              tooltip: 'Share or save',
              icon: Icon(Icons.adaptive.share),
              onPressed: () => _share(buttonContext),
            ),
          ),
        ],
      ),
      body: SafeArea(
        child: FutureBuilder<String>(
          future: _content,
          builder: (context, snapshot) {
            if (snapshot.hasError) {
              return Center(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        Icons.html_rounded,
                        size: 44,
                        color: colors.onSurfaceVariant,
                      ),
                      const SizedBox(height: 12),
                      Text(
                        'Inline preview unavailable: ${snapshot.error}',
                        textAlign: TextAlign.center,
                      ),
                      const SizedBox(height: 16),
                      Wrap(
                        spacing: 10,
                        runSpacing: 8,
                        alignment: WrapAlignment.center,
                        children: [
                          Builder(
                            builder: (buttonContext) => FilledButton.icon(
                              icon: const Icon(Icons.open_in_new_rounded),
                              label: const Text('Open externally'),
                              onPressed: () => _openExternal(buttonContext),
                            ),
                          ),
                          Builder(
                            builder: (buttonContext) => OutlinedButton.icon(
                              icon: Icon(Icons.adaptive.share),
                              label: const Text('Share / Save'),
                              onPressed: () => _share(buttonContext),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              );
            }
            final html = snapshot.data;
            if (html == null) {
              return const Center(child: CircularProgressIndicator());
            }
            if (_showSource) {
              return TextFilePreview(content: html);
            }
            final hasScripts = htmlContainsScript(html);
            return Column(
              children: [
                if (hasScripts || _allowScripts)
                  Material(
                    color: _allowScripts
                        ? colors.secondaryContainer
                        : colors.surfaceContainerHighest,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 6,
                      ),
                      child: Row(
                        children: [
                          Icon(
                            _allowScripts
                                ? Icons.play_circle_outline_rounded
                                : Icons.shield_outlined,
                            size: 16,
                            color: _allowScripts
                                ? colors.onSecondaryContainer
                                : colors.onSurfaceVariant,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              _allowScripts
                                  ? 'Interactive sandbox · network & local files blocked'
                                  : 'Scripts paused in safe mode',
                              style: TextStyle(
                                fontSize: 12,
                                color: _allowScripts
                                    ? colors.onSecondaryContainer
                                    : colors.onSurfaceVariant,
                              ),
                            ),
                          ),
                          TextButton(
                            onPressed: () =>
                                setState(() => _allowScripts = !_allowScripts),
                            child: Text(
                              _allowScripts ? 'Disable' : 'Enable interactive',
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                Expanded(
                  child: widget.surfaceBuilder != null
                      ? widget.surfaceBuilder!(
                          context,
                          content: html,
                          allowScripts: _allowScripts,
                        )
                      : _SandboxedHtmlWebView(
                          key: ValueKey(_allowScripts),
                          content: html,
                          allowScripts: _allowScripts,
                        ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

class _SandboxedHtmlWebView extends StatefulWidget {
  final String content;
  final bool allowScripts;

  const _SandboxedHtmlWebView({
    super.key,
    required this.content,
    required this.allowScripts,
  });

  @override
  State<_SandboxedHtmlWebView> createState() => _SandboxedHtmlWebViewState();
}

class _SandboxedHtmlWebViewState extends State<_SandboxedHtmlWebView> {
  WebViewController? _controller;
  Object? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_init());
  }

  Future<void> _init() async {
    try {
      final web = WebViewController();
      await web.setJavaScriptMode(
        widget.allowScripts
            ? JavaScriptMode.unrestricted
            : JavaScriptMode.disabled,
      );
      if (web.platform case final AndroidWebViewController android) {
        await android.setAllowFileAccess(false);
        await android.setAllowContentAccess(false);
      }
      await web.setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) =>
              request.url == 'about:blank' ||
                  request.url == 'about:srcdoc' ||
                  request.url.startsWith('data:text/html')
              ? NavigationDecision.navigate
              : NavigationDecision.prevent,
        ),
      );
      await web.loadHtmlString(
        buildSandboxedHtmlDocument(
          widget.content,
          allowScripts: widget.allowScripts,
        ),
      );
      if (!mounted) return;
      setState(() => _controller = web);
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = error);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_error != null) {
      return Center(child: Text('Preview unavailable: $_error'));
    }
    final controller = _controller;
    if (controller == null) {
      return const Center(child: CircularProgressIndicator());
    }
    return WebViewWidget(controller: controller);
  }
}

/// Opens a directory browser backed by `GET /api/v1/sessions/:id/fs-list`.
Future<void> openSessionDirectoryBrowser(
  BuildContext context, {
  required String initialPath,
  required Future<SessionFsListing> Function(String path) loadDirectory,
  required Future<void> Function(String path) onOpenFile,
}) => Navigator.of(context).push(
  MaterialPageRoute<void>(
    builder: (_) => SessionDirectoryBrowserScreen(
      initialPath: initialPath,
      loadDirectory: loadDirectory,
      onOpenFile: onOpenFile,
    ),
  ),
);

class SessionDirectoryBrowserScreen extends StatefulWidget {
  final String initialPath;
  final Future<SessionFsListing> Function(String path) loadDirectory;
  final Future<void> Function(String path) onOpenFile;

  const SessionDirectoryBrowserScreen({
    super.key,
    required this.initialPath,
    required this.loadDirectory,
    required this.onOpenFile,
  });

  @override
  State<SessionDirectoryBrowserScreen> createState() =>
      _SessionDirectoryBrowserScreenState();
}

class _SessionDirectoryBrowserScreenState
    extends State<SessionDirectoryBrowserScreen> {
  late String _currentPath = widget.initialPath;
  late Future<SessionFsListing> _listing = widget.loadDirectory(_currentPath);
  bool _openingFile = false;

  void _navigate(String path) {
    setState(() {
      _currentPath = path;
      _listing = widget.loadDirectory(path);
    });
  }

  String get _title {
    final trimmed = _currentPath.replaceFirst(RegExp(r'[\\/]+$'), '');
    if (trimmed.isEmpty) return '/';
    final last = trimmed.split(RegExp(r'[\\/]')).last;
    return last.isEmpty ? trimmed : last;
  }

  Future<void> _openEntry(SessionFsEntry entry) async {
    final fullPath = joinRemotePath(_currentPath, entry.name);
    if (entry.isDirectory) {
      _navigate(fullPath);
      return;
    }
    if (_openingFile) return;
    setState(() => _openingFile = true);
    try {
      await widget.onOpenFile(fullPath);
    } finally {
      if (mounted) setState(() => _openingFile = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final parent = parentRemotePath(_currentPath);
    return FutureBuilder<SessionFsListing>(
      future: _listing,
      builder: (context, snapshot) {
        final listing = snapshot.data;
        final canGoUp = parent != null && listing != null && !listing.atRoot;
        final sorted = listing == null
            ? const <SessionFsEntry>[]
            : ([...listing.entries]..sort((a, b) {
                if (a.isDirectory != b.isDirectory) {
                  return a.isDirectory ? -1 : 1;
                }
                return a.name.toLowerCase().compareTo(b.name.toLowerCase());
              }));
        return Scaffold(
          appBar: AppBar(
            title: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(_title, overflow: TextOverflow.ellipsis),
                Text(
                  _currentPath,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
            ),
            actions: [
              if (canGoUp)
                IconButton(
                  tooltip: 'Parent folder',
                  icon: const Icon(Icons.arrow_upward_rounded),
                  onPressed: () => _navigate(parent),
                ),
              IconButton(
                tooltip: 'Refresh',
                icon: const Icon(Icons.refresh_rounded),
                onPressed: () => _navigate(_currentPath),
              ),
            ],
          ),
          body: SafeArea(
            child: Column(
              children: [
                if (_openingFile) const LinearProgressIndicator(minHeight: 2),
                Expanded(
                  child: snapshot.hasError
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  Icons.folder_off_outlined,
                                  size: 40,
                                  color: colors.error,
                                ),
                                const SizedBox(height: 10),
                                Text(
                                  '${snapshot.error}',
                                  textAlign: TextAlign.center,
                                ),
                                const SizedBox(height: 12),
                                FilledButton(
                                  onPressed: () => _navigate(_currentPath),
                                  child: const Text('Retry'),
                                ),
                              ],
                            ),
                          ),
                        )
                      : listing == null
                      ? const Center(child: CircularProgressIndicator())
                      : sorted.isEmpty
                      ? const Center(child: Text('This directory is empty.'))
                      : ListView.separated(
                          itemCount: sorted.length,
                          separatorBuilder: (_, _) =>
                              const Divider(height: 1, indent: 56),
                          itemBuilder: (context, index) {
                            final entry = sorted[index];
                            final kind = entry.isDirectory
                                ? null
                                : attachmentKindOf(entry.name);
                            return ListTile(
                              leading: Icon(
                                entry.isDirectory
                                    ? Icons.folder_outlined
                                    : attachmentIcon(kind!),
                                color: entry.isDirectory
                                    ? colors.primary
                                    : colors.onSurfaceVariant,
                              ),
                              title: Text(
                                entry.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              subtitle: entry.isDirectory
                                  ? null
                                  : Text(
                                      formatAttachmentSize(entry.size),
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.onSurfaceVariant,
                                      ),
                                    ),
                              trailing: entry.isDirectory
                                  ? const Icon(Icons.chevron_right_rounded)
                                  : null,
                              onTap: () => _openEntry(entry),
                            );
                          },
                        ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

typedef NetworkVideoControllerFactory =
    VideoPlayerController Function(Uri uri, Map<String, String> headers);

typedef FileVideoControllerFactory = VideoPlayerController Function(File file);

const _defaultSlowStreamThreshold = Duration(seconds: 12);
const _defaultNetworkVideoTimeout = Duration(seconds: 45);

Future<void> openNetworkVideo(
  BuildContext context, {
  required String name,
  required Uri uri,
  required Future<Map<String, String>> Function() headers,
  required Future<String> Function() localFallback,
  String? cachedFilePath,
  Future<void> Function()? onEvictCache,
  Future<String> Function()? forcedLocalFallback,
  Duration slowStreamThreshold = _defaultSlowStreamThreshold,
  Duration networkTimeout = _defaultNetworkVideoTimeout,
  NetworkVideoControllerFactory? networkControllerFactory,
  FileVideoControllerFactory? fileControllerFactory,
}) => Navigator.of(context).push(
  MaterialPageRoute<void>(
    builder: (_) => Scaffold(
      appBar: AppBar(title: Text(name, overflow: TextOverflow.ellipsis)),
      body: SafeArea(
        child: _VideoPlayerPreview(
          initialLocalPath: cachedFilePath,
          initialLocalIsCache:
              cachedFilePath != null && cachedFilePath.isNotEmpty,
          mediaUri: uri,
          mediaHeaders: headers,
          localFallback: localFallback,
          forcedLocalFallback: forcedLocalFallback,
          onEvictCache: onEvictCache,
          slowStreamThreshold: slowStreamThreshold,
          networkTimeout: networkTimeout,
          networkControllerFactory: networkControllerFactory,
          fileControllerFactory: fileControllerFactory,
        ),
      ),
    ),
  ),
);

String _videoTime(Duration duration) {
  final minutes = duration.inMinutes;
  final seconds = (duration.inSeconds % 60).toString().padLeft(2, '0');
  return '$minutes:$seconds';
}

enum _VideoLoadPhase {
  openingCache,
  retryingAfterCacheError,
  streaming,
  streamingSlow,
  downloadingFallback,
  downloadingTimeoutFallback,
  downloadingManual,
  ready,
  error,
}

class _VideoPlayerPreview extends StatefulWidget {
  final String? initialLocalPath;
  final bool initialLocalIsCache;
  final Uri? mediaUri;
  final Future<Map<String, String>> Function()? mediaHeaders;
  final Future<String> Function()? localFallback;
  final Future<String> Function()? forcedLocalFallback;
  final Future<void> Function()? onEvictCache;
  final Duration slowStreamThreshold;
  final Duration networkTimeout;
  final NetworkVideoControllerFactory? networkControllerFactory;
  final FileVideoControllerFactory? fileControllerFactory;

  const _VideoPlayerPreview({
    this.initialLocalPath,
    this.initialLocalIsCache = false,
    this.mediaUri,
    this.mediaHeaders,
    this.localFallback,
    this.forcedLocalFallback,
    this.onEvictCache,
    this.slowStreamThreshold = _defaultSlowStreamThreshold,
    this.networkTimeout = _defaultNetworkVideoTimeout,
    this.networkControllerFactory,
    this.fileControllerFactory,
  });

  @override
  State<_VideoPlayerPreview> createState() => _VideoPlayerPreviewState();
}

class _VideoPlayerPreviewState extends State<_VideoPlayerPreview> {
  final Set<VideoPlayerController> _disposedControllers = {};
  VideoPlayerController? _video;
  VideoPlayerController? _initializingVideo;
  VoidCallback? _runtimeErrorListener;
  Timer? _slowStreamTimer;

  _VideoLoadPhase _phase = _VideoLoadPhase.streaming;
  bool _playingFromCache = false;
  bool _retriedAfterCacheError = false;
  bool _disposed = false;
  int _loadToken = 0;

  @override
  void initState() {
    super.initState();
    _phase = (widget.initialLocalPath != null &&
            widget.initialLocalPath!.isNotEmpty)
        ? _VideoLoadPhase.openingCache
        : _VideoLoadPhase.streaming;
    unawaited(_startLoad());
  }

  bool _isStale(int token) => _disposed || !mounted || token != _loadToken;

  void _cancelSlowStreamTimer() {
    _slowStreamTimer?.cancel();
    _slowStreamTimer = null;
  }

  void _disposeController(VideoPlayerController? controller) {
    if (controller == null) return;
    final listener = _runtimeErrorListener;
    if (listener != null) {
      try {
        controller.removeListener(listener);
      } catch (_) {}
    }
    if (_disposedControllers.add(controller)) {
      unawaited(controller.dispose().catchError((Object _) {}));
    }
  }

  void _setPhase(_VideoLoadPhase phase) {
    if (_disposed || !mounted) return;
    setState(() => _phase = phase);
  }

  VideoPlayerController _createNetworkController(
    Uri uri,
    Map<String, String> headers,
  ) =>
      widget.networkControllerFactory?.call(uri, headers) ??
      VideoPlayerController.networkUrl(uri, httpHeaders: headers);

  VideoPlayerController _createFileController(File file) =>
      widget.fileControllerFactory?.call(file) ??
      VideoPlayerController.file(file);

  Future<bool> _initializeController(
    VideoPlayerController player,
    int token, {
    Duration? timeout,
  }) async {
    _initializingVideo = player;
    try {
      final init = player.initialize();
      if (timeout != null) {
        await init.timeout(timeout);
      } else {
        await init;
      }
    } catch (_) {
      if (identical(_initializingVideo, player)) {
        _initializingVideo = null;
      }
      _disposeController(player);
      rethrow;
    }
    if (identical(_initializingVideo, player)) {
      _initializingVideo = null;
    }
    if (_isStale(token)) {
      _disposeController(player);
      return false;
    }
    _video = player;
    return true;
  }

  Future<void> _startLoad() async {
    final token = ++_loadToken;
    _cancelSlowStreamTimer();
    _disposeController(_initializingVideo);
    _initializingVideo = null;
    _disposeController(_video);
    _video = null;

    final localPath = widget.initialLocalPath;
    if (localPath != null &&
        localPath.isNotEmpty &&
        !_retriedAfterCacheError) {
      await _openLocalFile(
        localPath,
        token,
        isCache: widget.initialLocalIsCache,
      );
      return;
    }
    if (widget.mediaUri != null) {
      await _loadFromNetworkThenFallback(
        token,
        forceRefreshFallback: _retriedAfterCacheError,
      );
      return;
    }
    _setPhase(_VideoLoadPhase.error);
  }

  Future<void> _openLocalFile(
    String path,
    int token, {
    required bool isCache,
  }) async {
    _setPhase(_VideoLoadPhase.openingCache);
    try {
      final player = _createFileController(File(path));
      final ok = await _initializeController(player, token);
      if (!ok || _isStale(token)) return;
      _playingFromCache = isCache;
      if (isCache && widget.mediaUri != null) {
        void onControllerChanged() {
          if (_isStale(token) || !identical(_video, player)) return;
          if (player.value.hasError &&
              _playingFromCache &&
              !_retriedAfterCacheError) {
            unawaited(_recoverFromCorruptCache());
          }
        }

        _runtimeErrorListener = onControllerChanged;
        player.addListener(onControllerChanged);
        if (player.value.hasError && !_retriedAfterCacheError) {
          await _recoverFromCorruptCache();
          return;
        }
      }
      _setPhase(_VideoLoadPhase.ready);
    } catch (_) {
      if (_isStale(token)) return;
      if (isCache && !_retriedAfterCacheError && widget.mediaUri != null) {
        await _recoverFromCorruptCache();
        return;
      }
      _setPhase(_VideoLoadPhase.error);
    }
  }

  Future<void> _recoverFromCorruptCache() async {
    if (_disposed || !mounted || _retriedAfterCacheError) return;
    _retriedAfterCacheError = true;
    _playingFromCache = false;
    final token = ++_loadToken;
    _cancelSlowStreamTimer();
    _disposeController(_initializingVideo);
    _initializingVideo = null;
    _disposeController(_video);
    _video = null;
    _setPhase(_VideoLoadPhase.retryingAfterCacheError);
    try {
      await widget.onEvictCache?.call();
    } catch (_) {}
    if (_isStale(token)) return;
    await _loadFromNetworkThenFallback(token, forceRefreshFallback: true);
  }

  Future<void> _loadFromNetworkThenFallback(
    int token, {
    required bool forceRefreshFallback,
  }) async {
    final uri = widget.mediaUri;
    if (uri == null || widget.mediaHeaders == null) {
      await _downloadAndPlay(
        token,
        phase: _VideoLoadPhase.downloadingFallback,
        forceRefresh: forceRefreshFallback,
      );
      return;
    }

    _setPhase(_VideoLoadPhase.streaming);
    _cancelSlowStreamTimer();
    _slowStreamTimer = Timer(widget.slowStreamThreshold, () {
      if (!_isStale(token) && _phase == _VideoLoadPhase.streaming) {
        _setPhase(_VideoLoadPhase.streamingSlow);
      }
    });

    try {
      final headers = await widget.mediaHeaders!();
      if (_isStale(token)) return;
      final player = _createNetworkController(uri, headers);
      final ok = await _initializeController(
        player,
        token,
        timeout: widget.networkTimeout,
      );
      if (!ok || _isStale(token)) return;
      _playingFromCache = false;
      _setPhase(_VideoLoadPhase.ready);
      return;
    } on TimeoutException {
      if (_isStale(token)) return;
      await _downloadAndPlay(
        token,
        phase: _VideoLoadPhase.downloadingTimeoutFallback,
        forceRefresh: forceRefreshFallback,
      );
    } catch (_) {
      if (_isStale(token)) return;
      await _downloadAndPlay(
        token,
        phase: _VideoLoadPhase.downloadingFallback,
        forceRefresh: forceRefreshFallback,
      );
    } finally {
      if (token == _loadToken) {
        _cancelSlowStreamTimer();
      }
    }
  }

  void _switchToFullDownload() {
    if (_disposed || !mounted) return;
    final token = ++_loadToken;
    _cancelSlowStreamTimer();
    _disposeController(_initializingVideo);
    _initializingVideo = null;
    _disposeController(_video);
    _video = null;
    unawaited(
      _downloadAndPlay(
        token,
        phase: _VideoLoadPhase.downloadingManual,
        forceRefresh: _retriedAfterCacheError,
      ),
    );
  }

  Future<void> _downloadAndPlay(
    int token, {
    required _VideoLoadPhase phase,
    required bool forceRefresh,
  }) async {
    final fallback =
        (forceRefresh ? widget.forcedLocalFallback : null) ??
        widget.localFallback;
    if (fallback == null) {
      _setPhase(_VideoLoadPhase.error);
      return;
    }
    _setPhase(phase);
    try {
      final path = await fallback();
      if (_isStale(token)) return;
      final player = _createFileController(File(path));
      final ok = await _initializeController(player, token);
      if (!ok || _isStale(token)) return;
      _playingFromCache = false;
      _setPhase(_VideoLoadPhase.ready);
    } catch (_) {
      if (_isStale(token)) return;
      _setPhase(_VideoLoadPhase.error);
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _loadToken++;
    _cancelSlowStreamTimer();
    _disposeController(_initializingVideo);
    _initializingVideo = null;
    _disposeController(_video);
    _video = null;
    super.dispose();
  }

  Widget _buildStatusView(
    BuildContext context, {
    required String message,
    String? detail,
    Widget? action,
  }) {
    final colors = Theme.of(context).colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 16),
            Text(
              message,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodyMedium,
            ),
            if (detail != null) ...[
              const SizedBox(height: 8),
              Text(
                detail,
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: colors.onSurfaceVariant,
                ),
              ),
            ],
            if (action != null) ...[const SizedBox(height: 16), action],
          ],
        ),
      ),
    );
  }

  Widget _buildErrorView(BuildContext context, AppStrings s) {
    final canDownload =
        (widget.forcedLocalFallback ?? widget.localFallback) != null;
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(s.videoUnavailable, textAlign: TextAlign.center),
            const SizedBox(height: 16),
            Wrap(
              spacing: 12,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: [
                FilledButton.tonal(
                  onPressed: () => unawaited(_startLoad()),
                  child: Text(s.videoRetry),
                ),
                if (canDownload)
                  OutlinedButton(
                    onPressed: _switchToFullDownload,
                    child: Text(s.videoDownloadToPlay),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    switch (_phase) {
      case _VideoLoadPhase.openingCache:
        return _buildStatusView(context, message: s.videoLoadingCache);
      case _VideoLoadPhase.retryingAfterCacheError:
        return _buildStatusView(context, message: s.videoCacheRetryLoading);
      case _VideoLoadPhase.streaming:
        return _buildStatusView(context, message: s.videoStreamingLoading);
      case _VideoLoadPhase.streamingSlow:
        final canDownload =
            (widget.forcedLocalFallback ?? widget.localFallback) != null;
        return _buildStatusView(
          context,
          message: s.videoStreamingLoading,
          detail: s.videoStreamingSlowHint,
          action: canDownload
              ? FilledButton.tonalIcon(
                  onPressed: _switchToFullDownload,
                  icon: const Icon(Icons.download_outlined, size: 18),
                  label: Text(s.videoSwitchToDownload),
                )
              : null,
        );
      case _VideoLoadPhase.downloadingFallback:
        return _buildStatusView(context, message: s.videoFallbackDownloading);
      case _VideoLoadPhase.downloadingTimeoutFallback:
        return _buildStatusView(
          context,
          message: s.videoTimeoutFallbackDownloading,
        );
      case _VideoLoadPhase.downloadingManual:
        return _buildStatusView(context, message: s.videoManualDownloading);
      case _VideoLoadPhase.error:
        return _buildErrorView(context, s);
      case _VideoLoadPhase.ready:
        final player = _video;
        if (player == null) return _buildErrorView(context, s);
        return ValueListenableBuilder<VideoPlayerValue>(
          valueListenable: player,
          builder: (context, value, child) {
            if (value.hasError) {
              if (_playingFromCache &&
                  !_retriedAfterCacheError &&
                  widget.mediaUri != null) {
                return _buildStatusView(
                  context,
                  message: s.videoCacheRetryLoading,
                );
              }
              return _buildErrorView(context, s);
            }
            return Column(
              children: [
                Expanded(
                  child: Center(
                    child: AspectRatio(
                      aspectRatio: value.aspectRatio,
                      child: InteractiveViewer(maxScale: 4, child: child!),
                    ),
                  ),
                ),
                VideoProgressIndicator(player, allowScrubbing: true),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IconButton(
                      tooltip: value.isPlaying ? 'Pause' : 'Play',
                      onPressed: value.isPlaying ? player.pause : player.play,
                      icon: Icon(
                        value.isPlaying ? Icons.pause : Icons.play_arrow,
                      ),
                    ),
                    Text(
                      '${_videoTime(value.position)} / ${_videoTime(value.duration)}',
                    ),
                    if (value.isBuffering)
                      const Padding(
                        padding: EdgeInsets.symmetric(horizontal: 12),
                        child: SizedBox.square(
                          dimension: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                  ],
                ),
              ],
            );
          },
          child: VideoPlayer(player),
        );
    }
  }
}

class _ContentPreview extends StatefulWidget {
  final String path;
  final bool video;
  final bool markdown;
  final PreviewLines? lines;
  final int? sessionId;
  final String? remoteBaseDirectory;

  const _ContentPreview({
    required this.path,
    required this.video,
    this.markdown = false,
    this.lines,
    this.sessionId,
    this.remoteBaseDirectory,
  });

  @override
  State<_ContentPreview> createState() => _ContentPreviewState();
}

class _ContentPreviewState extends State<_ContentPreview> {
  late final Future<String>? _ready = widget.video ? null : _loadText();

  Future<String> _loadText() async {
    final file = File(widget.path);
    if (await file.length() > 4 * 1024 * 1024) {
      throw const FormatException('Document exceeds the 4 MB preview limit.');
    }
    final content = await file.readAsString();
    if (content.contains(String.fromCharCode(0))) {
      throw const FormatException('Preview requires a UTF-8 text file.');
    }
    return content;
  }

  @override
  Widget build(BuildContext context) {
    if (widget.video) {
      return _VideoPlayerPreview(
        initialLocalPath: widget.path,
        initialLocalIsCache: false,
      );
    }
    return FutureBuilder<String>(
      future: _ready,
      builder: (context, snapshot) {
        if (snapshot.hasError) {
          return Center(
            child: Text('Preview unavailable: ${snapshot.error}'),
          );
        }
        if (!snapshot.hasData) {
          return const Center(child: CircularProgressIndicator());
        }
        if (!widget.markdown) {
          return TextFilePreview(content: snapshot.data!, lines: widget.lines);
        }
        return Markdown(
          data: snapshot.data!,
          selectable: true,
          imageBuilder: (uri, title, alt) => widget.sessionId != null
              ? SessionMarkdownImage(
                  uri: uri,
                  sessionId: widget.sessionId,
                  title: title,
                  alt: alt,
                  baseDirectory: widget.remoteBaseDirectory,
                )
              : Text(alt ?? uri.toString()),
        );
      },
    );
  }
}

class TextFilePreview extends StatefulWidget {
  const TextFilePreview({super.key, required this.content, this.lines});

  final String content;
  final PreviewLines? lines;

  @override
  State<TextFilePreview> createState() => _TextFilePreviewState();
}

class _TextFilePreviewState extends State<TextFilePreview> {
  static const _style = TextStyle(fontFamily: 'monospace', fontSize: 13);
  late final _rows = widget.content
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      .split('\n');
  late final _maxColumns = _rows.fold(
    0,
    (int width, row) => math.max(width, row.replaceAll('\t', '    ').length),
  );

  ScrollController? _scroll;

  @override
  void dispose() {
    _scroll?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final lines = widget.lines;
    final rowHeight = MediaQuery.textScalerOf(context).scale(18) + 4;
    final target = lines?.start ?? 1;
    final scroll = _scroll ??= ScrollController(
      initialScrollOffset: target <= _rows.length
          ? (target - 1) * rowHeight
          : 0,
    );
    return Column(
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            if (lines != null)
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Text(
                    lines.start > _rows.length
                        ? 'Line ${lines.start} is outside this file'
                        : lines.start == lines.end
                        ? 'Line ${lines.start}'
                        : 'Lines ${lines.start}–${lines.end}',
                  ),
                ),
              ),
            TextButton.icon(
              icon: const Icon(Icons.copy),
              label: const Text('Copy text'),
              onPressed: () async {
                await Clipboard.setData(ClipboardData(text: widget.content));
                if (context.mounted) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('Copied file text')),
                  );
                }
              },
            ),
          ],
        ),
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final lineWidth =
                  MediaQuery.textScalerOf(context).scale(13) *
                      (_maxColumns + _rows.length.toString().length + 2) +
                  24;
              return SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SizedBox(
                  width: math.max(constraints.maxWidth, lineWidth),
                  height: constraints.maxHeight,
                  child: ListView.builder(
                    controller: scroll,
                    itemExtent: rowHeight,
                    itemCount: _rows.length,
                    itemBuilder: (context, index) {
                      final number = index + 1;
                      final highlight =
                          lines != null &&
                          number >= lines.start &&
                          number <= lines.end;
                      return ColoredBox(
                        color: highlight
                            ? theme.colorScheme.secondaryContainer
                            : Colors.transparent,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 12),
                          child: Text(
                            '${number.toString().padLeft(_rows.length.toString().length)}  '
                            '${_rows[index].replaceAll('\t', '    ')}',
                            style: _style,
                            maxLines: 1,
                            softWrap: false,
                          ),
                        ),
                      );
                    },
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}

class _FileHeader extends StatelessWidget {
  final String name;
  final String detail;
  final AttachmentKind kind;

  const _FileHeader({
    required this.name,
    required this.detail,
    required this.kind,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(attachmentIcon(kind), size: 32, color: colors.primary),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(name, style: Theme.of(context).textTheme.titleMedium),
              const SizedBox(height: 4),
              SelectableText(
                detail,
                style: TextStyle(color: colors.onSurfaceVariant, fontSize: 13),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _ZipListing extends StatefulWidget {
  final String path;
  final ScrollController scroll;

  const _ZipListing({required this.path, required this.scroll});

  @override
  State<_ZipListing> createState() => _ZipListingState();
}

class _ZipListingState extends State<_ZipListing> {
  late final Future<List<({String name, int size})>> _entries = _read();

  // Reads the central directory only; entry contents stay compressed.
  Future<List<({String name, int size})>> _read() async {
    final input = InputFileStream(widget.path);
    try {
      final archive = ZipDecoder().decodeStream(input);
      return [
        for (final file in archive.files)
          if (file.isFile) (name: file.name, size: file.size),
      ];
    } finally {
      await input.close();
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return FutureBuilder(
      future: _entries,
      builder: (context, snapshot) {
        if (snapshot.hasError) {
          return Padding(
            padding: const EdgeInsets.only(top: 16),
            child: Text(
              'Could not read this archive.',
              style: TextStyle(color: colors.error),
            ),
          );
        }
        final entries = snapshot.data;
        if (entries == null) {
          return const Center(child: CircularProgressIndicator());
        }
        return ListView.builder(
          controller: widget.scroll,
          padding: const EdgeInsets.only(top: 12),
          itemCount: entries.length + 1,
          itemBuilder: (context, index) {
            if (index == 0) {
              return Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Text(
                  '${entries.length} files',
                  style: Theme.of(context).textTheme.labelLarge,
                ),
              );
            }
            final entry = entries[index - 1];
            return ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: Icon(
                attachmentIcon(attachmentKindOf(entry.name)),
                size: 18,
              ),
              title: Text(
                entry.name,
                style: const TextStyle(fontFamily: 'Menlo', fontSize: 12),
              ),
              trailing: Text(
                formatAttachmentSize(entry.size),
                style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
              ),
            );
          },
        );
      },
    );
  }
}

/// Opens [path] full screen with zoom, Save to Photos and Share.
Future<void> openImageViewer(
  BuildContext context, {
  required String path,
  required String name,
}) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(
      fullscreenDialog: true,
      builder: (_) => ImageViewerScreen(path: path, name: name),
    ),
  );
}

class ImageViewerScreen extends StatelessWidget {
  final String path;
  final String name;

  const ImageViewerScreen({super.key, required this.path, required this.name});

  Future<void> _save(BuildContext context) async {
    final messenger = ScaffoldMessenger.of(context);
    try {
      if (!await Gal.hasPermission() && !await Gal.requestPermission()) {
        messenger.showSnackBar(
          const SnackBar(
            content: Text('Allow Kode to add photos in Settings to save.'),
          ),
        );
        return;
      }
      await Gal.putImage(path);
      messenger.showSnackBar(const SnackBar(content: Text('Saved to Photos')));
    } on GalException catch (error) {
      messenger.showSnackBar(SnackBar(content: Text(error.type.message)));
    }
  }

  Future<void> _share(BuildContext context) async {
    // iPad presents the share sheet as a popover anchored to the button.
    final box = context.findRenderObject() as RenderBox?;
    await SharePlus.instance.share(
      ShareParams(
        files: [XFile(path)],
        sharePositionOrigin: box == null
            ? null
            : box.localToGlobal(Offset.zero) & box.size,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: Text(name, overflow: TextOverflow.ellipsis),
        actions: [
          Builder(
            builder: (context) => IconButton(
              tooltip: 'Share',
              icon: Icon(Icons.adaptive.share),
              onPressed: () => _share(context),
            ),
          ),
          IconButton(
            tooltip: 'Save to Photos',
            icon: const Icon(Icons.download_rounded),
            onPressed: () => _save(context),
          ),
        ],
      ),
      body: InteractiveViewer(
        maxScale: 6,
        child: Center(
          child: Image(
            image: ResizeImage(
              FileImage(File(path)),
              width: 4096,
              height: 4096,
              policy: ResizeImagePolicy.fit,
            ),
          ),
        ),
      ),
    );
  }
}
