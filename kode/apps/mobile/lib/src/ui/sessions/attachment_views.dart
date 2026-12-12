import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:archive/archive_io.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:gal/gal.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:video_player/video_player.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'package:share_plus/share_plus.dart';

import '../../protocol/attachments.dart';
import '../../storage/attachment_previews.dart';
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

  final ValueChanged<String>? openRemote;
  const MessageAttachments({
    super.key,
    required this.attachments,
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
      final preview = _store.lookup(ref.path);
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

const _textExtensions = {
  'TXT',
  'LOG',
  'RS',
  'DART',
  'TS',
  'TSX',
  'JS',
  'JSX',
  'MJS',
  'CJS',
  'PY',
  'RB',
  'GO',
  'JAVA',
  'KT',
  'SWIFT',
  'C',
  'H',
  'CPP',
  'HPP',
  'CS',
  'SH',
  'BASH',
  'ZSH',
  'PS1',
  'SQL',
  'CSS',
  'SCSS',
  'XML',
  'JSON',
  'JSONL',
  'YAML',
  'YML',
  'TOML',
  'INI',
  'CFG',
  'CONF',
  'CSV',
  'TSV',
  'PROPERTIES',
  'SVELTE',
  'VUE',
};

/// Opens the local copy using the viewer for its file type.
Future<void> openLocalAttachment(
  BuildContext context, {
  required String path,
  required String name,
  required int size,
  bool documentPreview = false,
  PreviewLines? lines,
}) async {
  final kind = attachmentKindOf(name);
  if (kind == AttachmentKind.image) {
    await openImageViewer(context, path: path, name: name);
    return;
  }
  final ext = _extension(name);
  final html = ext == 'HTML' || ext == 'HTM';
  final markdown = ext == 'MD' || ext == 'MARKDOWN';
  final video = kind == AttachmentKind.video;
  if (video ||
      html ||
      markdown ||
      documentPreview ||
      _textExtensions.contains(ext) ||
      name == 'Makefile' ||
      name == 'Dockerfile') {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          appBar: AppBar(title: Text(name)),
          body: SafeArea(
            child: _ContentPreview(
              path: path,
              video: video,
              html: html && lines == null,
              markdown: markdown && lines == null,
              lines: lines,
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
      initialChildSize: name.toLowerCase().endsWith('.zip') ? 0.6 : 0.3,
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

Future<void> openNetworkVideo(
  BuildContext context, {
  required String name,
  required Uri uri,
  required Future<Map<String, String>> Function() headers,
  required Future<String> Function() localFallback,
}) => Navigator.of(context).push(
  MaterialPageRoute<void>(
    builder: (_) => Scaffold(
      appBar: AppBar(title: Text(name)),
      body: SafeArea(
        child: _ContentPreview(
          path: '',
          video: true,
          html: false,
          mediaUri: uri,
          mediaHeaders: headers,
          localFallback: localFallback,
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

class _ContentPreview extends StatefulWidget {
  final String path;
  final bool video;
  final bool html;
  final bool markdown;
  final PreviewLines? lines;
  final Uri? mediaUri;
  final Future<Map<String, String>> Function()? mediaHeaders;
  final Future<String> Function()? localFallback;

  const _ContentPreview({
    required this.path,
    required this.video,
    required this.html,
    this.markdown = false,
    this.lines,
    this.mediaUri,
    this.mediaHeaders,
    this.localFallback,
  });

  @override
  State<_ContentPreview> createState() => _ContentPreviewState();
}

class _ContentPreviewState extends State<_ContentPreview> {
  VideoPlayerController? _video;
  WebViewController? _web;
  late final Future<String> _ready = _load();

  Future<String> _load() async {
    if (widget.video) {
      var path = widget.path;
      final uri = widget.mediaUri;
      if (uri != null) {
        try {
          final headers = await widget.mediaHeaders!();
          if (!mounted) return '';
          final player = _video = VideoPlayerController.networkUrl(
            uri,
            httpHeaders: headers,
          );
          await player.initialize().timeout(const Duration(seconds: 15));
          return '';
        } catch (_) {
          final player = _video;
          _video = null;
          if (player != null) unawaited(player.dispose());
          if (!mounted) return '';
          path = await widget.localFallback!();
        }
      }
      if (!mounted) return '';
      final player = _video = VideoPlayerController.file(File(path));
      await player.initialize();
      return '';
    }
    final file = File(widget.path);
    if (await file.length() > 4 * 1024 * 1024) {
      throw const FormatException('Document exceeds the 4 MB preview limit.');
    }
    final content = await file.readAsString();
    if (content.contains(String.fromCharCode(0))) {
      throw const FormatException('Preview requires a UTF-8 text file.');
    }
    if (widget.html && mounted) {
      final web = _web = WebViewController();
      await web.setJavaScriptMode(JavaScriptMode.disabled);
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
      final escaped = const HtmlEscape().convert(content);
      await web.loadHtmlString(
        """<meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src about:">
        <iframe sandbox="" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="$escaped"></iframe>""",
      );
    }
    return content;
  }

  @override
  void dispose() {
    _video?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<String>(
    future: _ready,
    builder: (context, snapshot) {
      if (snapshot.hasError) {
        return Center(
          child: Text(
            widget.video
                ? 'Video unavailable or format unsupported.'
                : 'Preview unavailable: ${snapshot.error}',
          ),
        );
      }
      if (!snapshot.hasData) {
        return const Center(child: CircularProgressIndicator());
      }
      final player = _video;
      if (player != null) {
        return ValueListenableBuilder<VideoPlayerValue>(
          valueListenable: player,
          builder: (_, value, child) {
            if (value.hasError) {
              return const Center(
                child: Text('Video unavailable or format unsupported.'),
              );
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
      if (_web != null) return WebViewWidget(controller: _web!);
      if (!widget.markdown) {
        return TextFilePreview(content: snapshot.data!, lines: widget.lines);
      }
      return Markdown(
        data: snapshot.data!,
        selectable: true,
        imageBuilder: (uri, title, alt) => Text(alt ?? uri.toString()),
      );
    },
  );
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
