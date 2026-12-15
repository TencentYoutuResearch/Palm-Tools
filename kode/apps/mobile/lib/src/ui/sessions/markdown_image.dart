import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../../storage/session_artifacts.dart';
import 'attachment_views.dart';
import 'message_link.dart';
import 'synced_image.dart';

/// Storage provider for downloaded workspace artifacts & inline Markdown images.
/// Tests can override this with [SessionArtifactCache.withCacheDirectory].
final sessionArtifactCacheProvider = Provider<SessionArtifactCache>(
  (ref) => SessionArtifactCache.instance,
);

sealed class MarkdownImageSource {
  const MarkdownImageSource();
}

final class SyncedMarkdownImageSource extends MarkdownImageSource {
  final SessionImageRef imageRef;
  const SyncedMarkdownImageSource(this.imageRef);
}

final class SessionPathMarkdownImageSource extends MarkdownImageSource {
  final String remotePath;
  final String displayName;
  final int? sessionIdOverride;

  const SessionPathMarkdownImageSource(
    this.remotePath,
    this.displayName, {
    this.sessionIdOverride,
  });
}

final class NetworkMarkdownImageSource extends MarkdownImageSource {
  final Uri uri;
  const NetworkMarkdownImageSource(this.uri);
}

final class DataMarkdownImageSource extends MarkdownImageSource {
  final Uint8List bytes;
  final String mime;
  final String displayName;

  const DataMarkdownImageSource({
    required this.bytes,
    required this.mime,
    required this.displayName,
  });
}

final class UnsupportedMarkdownImageSource extends MarkdownImageSource {
  final String reason;
  const UnsupportedMarkdownImageSource(this.reason);
}

final _syncedImageRoute = RegExp(r'(?:^|/)api/v1/images/([0-9a-f]{32})$');
final _sessionFileRoute = RegExp(
  r'(?:^|/)api/v1/sessions/([0-9]+)/(?:media|fs-download|file-preview)$',
);
final _windowsDriveScheme = RegExp(r'^[a-zA-Z]$');
final _windowsDrivePath = RegExp(r'^[a-zA-Z]:[\\/]');

/// Classifies a Markdown `![alt](uri)` target so local/workspace/artifact
/// images are fetched from the authenticated desktop session instead of the
/// phone's local filesystem.
MarkdownImageSource resolveMarkdownImageSource(
  Uri uri, {
  String? baseDirectory,
  String? deviceId,
}) {
  final raw = uri.toString().trim();
  if (raw.isEmpty) {
    return const UnsupportedMarkdownImageSource('Empty image address.');
  }

  // `kode-image://<32-hex-id>` shortcut.
  if (uri.scheme == 'kode-image') {
    final id = (uri.host.isNotEmpty ? uri.host : uri.path)
        .replaceAll('/', '')
        .trim();
    final ref = SessionImageRef.tryParse({
      'id': id,
      if (deviceId != null && deviceId.isNotEmpty) 'device_id': deviceId,
    });
    if (ref != null) return SyncedMarkdownImageSource(ref);
    return const UnsupportedMarkdownImageSource('Invalid synced image id.');
  }

  // Inline base64 data URI.
  if (uri.scheme == 'data') {
    try {
      final data = UriData.fromUri(uri);
      if (!data.mimeType.toLowerCase().startsWith('image/')) {
        return const UnsupportedMarkdownImageSource('Unsupported data URI.');
      }
      final bytes = data.contentAsBytes();
      if (bytes.isEmpty) {
        return const UnsupportedMarkdownImageSource('Empty inline image.');
      }
      final ext = data.mimeType.split('/').last.split('+').first;
      return DataMarkdownImageSource(
        bytes: bytes,
        mime: data.mimeType,
        displayName: 'image.$ext',
      );
    } catch (_) {
      return const UnsupportedMarkdownImageSource('Malformed data URI.');
    }
  }

  // Match Kode API image / session file routes whether relative or absolute.
  final normalizedPath = uri.path.replaceAll(RegExp(r'/+$'), '');
  final syncedMatch = _syncedImageRoute.firstMatch(normalizedPath);
  if (syncedMatch != null) {
    final ref = SessionImageRef.tryParse({
      'id': syncedMatch.group(1)!,
      if (deviceId != null && deviceId.isNotEmpty) 'device_id': deviceId,
    });
    if (ref != null) return SyncedMarkdownImageSource(ref);
  }
  final sessionFileMatch = _sessionFileRoute.firstMatch(normalizedPath);
  if (sessionFileMatch != null) {
    final targetPath = uri.queryParameters['path']?.trim();
    if (targetPath != null && targetPath.isNotEmpty) {
      final sessionId = int.tryParse(sessionFileMatch.group(1)!);
      final name = targetPath.split(RegExp(r'[\\/]')).last;
      return SessionPathMarkdownImageSource(
        targetPath,
        name.isEmpty ? 'image.png' : name,
        sessionIdOverride: sessionId,
      );
    }
  }

  // External HTTP(S) images.
  if (uri.scheme == 'http' || uri.scheme == 'https') {
    if (uri.host.isEmpty) {
      return const UnsupportedMarkdownImageSource('Invalid image URL.');
    }
    return NetworkMarkdownImageSource(uri);
  }

  // Windows path like `C:\dir\pic.png` parsed by Uri as single-letter scheme.
  final candidateRaw = _windowsDriveScheme.hasMatch(uri.scheme)
      ? '${uri.scheme.toUpperCase()}:${Uri.decodeComponent(uri.path)}'
      : raw;

  try {
    final parsed = MessageLink.parse(candidateRaw);
    if (parsed is WebsiteLink) {
      return NetworkMarkdownImageSource(parsed.uri);
    }
    final file = parsed as WorkspaceFileLink;
    var remotePath = file.path;
    final isRelative =
        !remotePath.startsWith('/') &&
        !remotePath.startsWith('~/') &&
        !remotePath.startsWith(r'~\') &&
        !_windowsDrivePath.hasMatch(remotePath);
    if (isRelative && baseDirectory != null && baseDirectory.isNotEmpty) {
      final cleaned = remotePath.startsWith('./')
          ? remotePath.substring(2)
          : remotePath;
      remotePath = joinRemotePath(baseDirectory, cleaned);
    }
    return SessionPathMarkdownImageSource(remotePath, file.name);
  } on FormatException catch (error) {
    return UnsupportedMarkdownImageSource(error.message);
  }
}

/// Renders an inline Markdown image `![alt](uri)` inside a session transcript
/// or document preview.
///
/// Local, relative, `file://`, and session artifact paths are fetched from the
/// connected desktop via `/fs-download` (falling back to `/file-preview?media=1`
/// on older servers) with loading, error/retry, and tap-to-zoom states.
class SessionMarkdownImage extends ConsumerStatefulWidget {
  final Uri uri;
  final int? sessionId;
  final String? alt;
  final String? title;
  final String? baseDirectory;
  final double maxHeight;

  const SessionMarkdownImage({
    super.key,
    required this.uri,
    required this.sessionId,
    this.alt,
    this.title,
    this.baseDirectory,
    this.maxHeight = 280,
  });

  @override
  ConsumerState<SessionMarkdownImage> createState() =>
      _SessionMarkdownImageState();
}

class _SessionMarkdownImageState extends ConsumerState<SessionMarkdownImage> {
  late MarkdownImageSource _source;
  File? _file;
  bool _loading = false;
  String? _error;
  int _generation = 0;
  int _networkRetry = 0;

  @override
  void initState() {
    super.initState();
    _source = _resolve();
    _maybeStartFetch();
  }

  @override
  void didUpdateWidget(covariant SessionMarkdownImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.uri != widget.uri ||
        oldWidget.sessionId != widget.sessionId ||
        oldWidget.baseDirectory != widget.baseDirectory) {
      _source = _resolve();
      _file = null;
      _error = null;
      _loading = false;
      _maybeStartFetch();
    }
  }

  MarkdownImageSource _resolve() => resolveMarkdownImageSource(
    widget.uri,
    baseDirectory: widget.baseDirectory,
  );

  String get _caption {
    final label = widget.alt?.trim();
    if (label != null && label.isNotEmpty) return label;
    final title = widget.title?.trim();
    if (title != null && title.isNotEmpty) return title;
    return switch (_source) {
      SessionPathMarkdownImageSource(:final displayName) => displayName,
      SyncedMarkdownImageSource(:final imageRef) => imageRef.name,
      DataMarkdownImageSource(:final displayName) => displayName,
      NetworkMarkdownImageSource(:final uri) =>
        uri.pathSegments.isNotEmpty ? uri.pathSegments.last : uri.toString(),
      UnsupportedMarkdownImageSource() => widget.uri.toString(),
    };
  }

  void _maybeStartFetch({bool forceRefresh = false}) {
    final source = _source;
    if (source is! SessionPathMarkdownImageSource) return;
    final sessionId = source.sessionIdOverride ?? widget.sessionId;
    if (sessionId == null) {
      _error = 'Image requires an active session.';
      _loading = false;
      return;
    }
    final api = ref.read(apiClientProvider);
    if (api == null) {
      _error = 'Connect to the desktop to load image.';
      _loading = false;
      return;
    }
    final generation = ++_generation;
    _loading = true;
    _error = null;
    final cache = ref.read(sessionArtifactCacheProvider);
    cache
        .fetch(
          api,
          sessionId: sessionId,
          remotePath: source.remotePath,
          preferredName: source.displayName,
          preferPreview: false,
          previewMedia: true,
          forceRefresh: forceRefresh,
        )
        .then(
          (result) {
            if (!mounted || generation != _generation) return;
            setState(() {
              _file = result.file;
              _loading = false;
              _error = null;
            });
          },
          onError: (Object error) {
            if (!mounted || generation != _generation) return;
            final detail = switch (error) {
              ApiException() when error.detail.trim().isNotEmpty =>
                error.detail,
              FormatException() => error.message,
              _ => 'Could not load image.',
            };
            setState(() {
              _file = null;
              _loading = false;
              _error = detail;
            });
          },
        );
  }

  void _retry() {
    if (_source is NetworkMarkdownImageSource) {
      setState(() => _networkRetry++);
      return;
    }
    setState(() {
      _file = null;
      _error = null;
    });
    _maybeStartFetch(forceRefresh: true);
  }

  Future<void> _openSyncedViewer(SessionImageRef imageRef) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      final file = await ref
          .read(sessionImageStoreProvider)
          .fetch(imageRef, api);
      if (!mounted) return;
      await openImageViewer(context, path: file.path, name: _caption);
    } catch (_) {}
  }

  Widget _buildFrame(BuildContext context, {required Widget child}) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(12),
        child: Container(
          constraints: BoxConstraints(
            maxHeight: widget.maxHeight,
            minHeight: 64,
            minWidth: 120,
          ),
          color: colors.surfaceContainerHighest,
          child: child,
        ),
      ),
    );
  }

  Widget _buildLoadingContent(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 18),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox.square(
            dimension: 18,
            child: CircularProgressIndicator(
              strokeWidth: 2,
              color: colors.primary,
            ),
          ),
          const SizedBox(width: 10),
          Flexible(
            child: Text(
              _caption,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildLoading(BuildContext context) =>
      _buildFrame(context, child: _buildLoadingContent(context));

  Widget _buildError(
    BuildContext context, {
    required String message,
    bool canRetry = true,
  }) {
    final colors = Theme.of(context).colorScheme;
    return _buildFrame(
      context,
      child: InkWell(
        onTap: canRetry ? _retry : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                canRetry ? Icons.refresh_rounded : Icons.broken_image_outlined,
                size: 20,
                color: colors.onSurfaceVariant,
              ),
              const SizedBox(width: 10),
              Flexible(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      _caption,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: colors.onSurface,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      canRetry ? '$message · Tap to retry' : message,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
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
    );
  }

  @override
  Widget build(BuildContext context) {
    ref.listen<ApiClient?>(apiClientProvider, (prev, next) {
      if (next != null && next != prev && _file == null && !_loading) {
        _maybeStartFetch();
      }
    });

    final source = _source;
    switch (source) {
      case UnsupportedMarkdownImageSource(:final reason):
        return _buildError(context, message: reason, canRetry: false);

      case SyncedMarkdownImageSource(:final imageRef):
        return _buildFrame(
          context,
          child: Semantics(
            button: true,
            label: 'Open $_caption',
            child: GestureDetector(
              onTap: () => _openSyncedViewer(imageRef),
              child: ConstrainedBox(
                constraints: BoxConstraints(maxHeight: widget.maxHeight),
                child: SyncedImage(
                  imageRef: imageRef,
                  fit: BoxFit.contain,
                  fallback: _buildLoadingContent,
                ),
              ),
            ),
          ),
        );

      case DataMarkdownImageSource(:final bytes):
        return _buildFrame(
          context,
          child: Semantics(
            button: true,
            label: 'Open $_caption',
            child: GestureDetector(
              onTap: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  fullscreenDialog: true,
                  builder: (_) => Scaffold(
                    backgroundColor: Colors.black,
                    appBar: AppBar(
                      backgroundColor: Colors.black,
                      foregroundColor: Colors.white,
                      title: Text(_caption, overflow: TextOverflow.ellipsis),
                    ),
                    body: InteractiveViewer(
                      maxScale: 6,
                      child: Center(child: Image.memory(bytes)),
                    ),
                  ),
                ),
              ),
              child: Image.memory(
                bytes,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) => _buildError(
                  context,
                  message: 'Unsupported image format',
                  canRetry: false,
                ),
              ),
            ),
          ),
        );

      case NetworkMarkdownImageSource(:final uri):
        return _buildFrame(
          context,
          child: Semantics(
            button: true,
            label: 'Open $_caption',
            child: GestureDetector(
              onTap: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  fullscreenDialog: true,
                  builder: (_) => Scaffold(
                    backgroundColor: Colors.black,
                    appBar: AppBar(
                      backgroundColor: Colors.black,
                      foregroundColor: Colors.white,
                      title: Text(_caption, overflow: TextOverflow.ellipsis),
                    ),
                    body: InteractiveViewer(
                      maxScale: 6,
                      child: Center(child: Image.network(uri.toString())),
                    ),
                  ),
                ),
              ),
              child: Image.network(
                uri.toString(),
                key: ValueKey('net-${uri.toString()}-$_networkRetry'),
                fit: BoxFit.contain,
                loadingBuilder: (context, child, progress) =>
                    progress == null ? child : _buildLoading(context),
                errorBuilder: (_, _, _) =>
                    _buildError(context, message: 'Could not load image'),
              ),
            ),
          ),
        );

      case SessionPathMarkdownImageSource(:final remotePath, :final displayName):
        if (_loading) return _buildLoading(context);
        final file = _file;
        if (file == null || _error != null) {
          return _buildError(
            context,
            message: _error ?? 'Could not load image',
          );
        }
        return _buildFrame(
          context,
          child: Semantics(
            button: true,
            label: 'Open $_caption',
            child: GestureDetector(
              onTap: () => openImageViewer(
                context,
                path: file.path,
                name: displayName,
              ),
              child: Image.file(
                file,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) {
                  final api = ref.read(apiClientProvider);
                  final sid = source.sessionIdOverride ?? widget.sessionId;
                  if (api != null && sid != null) {
                    unawaited(
                      ref
                          .read(sessionArtifactCacheProvider)
                          .evict(
                            api,
                            sessionId: sid,
                            remotePath: remotePath,
                            preferredName: displayName,
                          ),
                    );
                  }
                  return _buildError(
                    context,
                    message: 'Unsupported image format',
                  );
                },
              ),
            ),
          ),
        );
    }
  }
}
