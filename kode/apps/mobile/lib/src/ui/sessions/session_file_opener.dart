import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../protocol/attachments.dart';
import '../../storage/session_artifacts.dart';
import 'attachment_views.dart';
import 'message_link.dart';

typedef VideoPreviewFactories = ({
  NetworkVideoControllerFactory? network,
  FileVideoControllerFactory? file,
});

/// Optional video controller factory overrides (primarily for widget tests).
final videoPreviewFactoriesProvider = Provider<VideoPreviewFactories?>(
  (_) => null,
);

/// Displays a consistent error SnackBar when opening a remote workspace file
/// fails.
void showRemoteFileOpenError(BuildContext context, Object error) {
  if (!context.mounted) return;
  final message = switch (error) {
    ApiException() when error.detail.trim().isNotEmpty => error.detail,
    FormatException() => error.message,
    _ => 'Could not download or open this file.',
  };
  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
}

/// Opens a remote session file or directory (video, image, HTML, text preview,
/// binary artifact, or directory browser).
///
/// For videos, checks [SessionArtifactCache.lookup] against remote metadata
/// (`size`, plus optional `mtime` / `etag`) first so previously cached videos
/// open immediately via `VideoPlayerController.file`. Fallback downloads reuse
/// the cache (`forceRefresh: false`) and only force a refresh when a cached
/// file fails to play and is evicted.
Future<void> openSessionRemoteFile(
  BuildContext context, {
  required ApiClient api,
  required SessionArtifactCache cache,
  required int sessionId,
  required String path,
  required String name,
  PreviewLines? lines,
  bool isDirectoryHint = false,
  bool Function()? isStillActive,
  NetworkVideoControllerFactory? networkControllerFactory,
  FileVideoControllerFactory? fileControllerFactory,
}) async {
  SessionFsEntry? stat;
  try {
    stat = await api.statSessionFile(sessionId, path);
  } on ApiException catch (error) {
    if (error.error != 'unsupported') rethrow;
  }

  if (!context.mounted || !(isStillActive?.call() ?? true)) {
    return;
  }

  if (stat?.isDirectory == true || (stat == null && isDirectoryHint)) {
    await openSessionDirectoryBrowser(
      context,
      initialPath: path,
      loadDirectory: (dirPath) => api.listSessionFiles(sessionId, dirPath),
      onOpenFile: (childPath) async {
        final childName = childPath.split(RegExp(r'[\\/]')).last;
        try {
          await openSessionRemoteFile(
            context,
            api: api,
            cache: cache,
            sessionId: sessionId,
            path: childPath,
            name: childName.isEmpty ? childPath : childName,
            isStillActive: isStillActive,
            networkControllerFactory: networkControllerFactory,
            fileControllerFactory: fileControllerFactory,
          );
        } catch (e) {
          if (context.mounted) showRemoteFileOpenError(context, e);
        }
      },
    );
    return;
  }

  final displayName = (stat != null && stat.name.isNotEmpty) ? stat.name : name;
  final isVideo =
      stat?.isVideo == true ||
      attachmentKindOf(displayName) == AttachmentKind.video;
  if (isVideo) {
    final expectedSize = stat?.size;
    final expectedMtime = stat?.mtime;
    final expectedEtag = stat?.etag;
    final cachedFile = await cache.lookup(
      api,
      sessionId: sessionId,
      remotePath: path,
      preferredName: displayName,
      expectedSize: expectedSize,
      expectedMtime: expectedMtime,
      expectedEtag: expectedEtag,
    );
    if (!context.mounted || !(isStillActive?.call() ?? true)) {
      return;
    }

    Future<String>? activeFallback;
    Future<String> downloadVideo({required bool forceRefresh}) {
      if (!forceRefresh && activeFallback != null) {
        return activeFallback!;
      }
      late final Future<String> request;
      request = cache
          .fetch(
            api,
            sessionId: sessionId,
            remotePath: path,
            preferredName: displayName,
            preferPreview: false,
            previewMedia: true,
            forceRefresh: forceRefresh,
            expectedSize: expectedSize,
            expectedMtime: expectedMtime,
            expectedEtag: expectedEtag,
          )
          .then((res) => res.file.path)
          .whenComplete(() {
            if (identical(activeFallback, request)) {
              activeFallback = null;
            }
          });
      activeFallback = request;
      return request;
    }

    try {
      await openNetworkVideo(
        context,
        name: displayName,
        uri: api.mediaUri(sessionId, path),
        headers: api.mediaHeaders,
        cachedFilePath: cachedFile?.path,
        onEvictCache: () => cache.evict(
          api,
          sessionId: sessionId,
          remotePath: path,
          preferredName: displayName,
        ),
        localFallback: () => downloadVideo(forceRefresh: false),
        forcedLocalFallback: () => downloadVideo(forceRefresh: true),
        networkControllerFactory: networkControllerFactory,
        fileControllerFactory: fileControllerFactory,
      );
    } finally {
      // A dismissed player may still have a fallback download in progress.
      await activeFallback?.then<void>(
        (_) {},
        onError: (Object _, StackTrace _) {},
      );
    }
    return;
  }

  final isImage =
      stat?.isImage == true ||
      attachmentKindOf(displayName) == AttachmentKind.image;
  final isHtml = isHtmlFileName(displayName);
  final wantsTextPreview =
      !isImage &&
      !isHtml &&
      (lines != null || isPreviewableDocumentName(displayName));

  final result = await cache.fetch(
    api,
    sessionId: sessionId,
    remotePath: path,
    preferredName: displayName,
    preferPreview: wantsTextPreview,
    previewMedia: isImage,
    forceRefresh: true,
  );
  final size = await result.file.length();
  if (!context.mounted || !(isStillActive?.call() ?? true)) {
    return;
  }
  await openLocalAttachment(
    context,
    path: result.file.path,
    name: displayName,
    size: size,
    documentPreview: wantsTextPreview && !result.usedBinaryDownload,
    lines: lines,
    sessionId: sessionId,
    remoteBaseDirectory: parentRemotePath(path),
  );
}
