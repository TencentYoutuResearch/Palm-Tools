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
    this.mediaUri,
    this.mediaHeaders,
    this.localFallback,
