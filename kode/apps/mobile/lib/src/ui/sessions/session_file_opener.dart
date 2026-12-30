import 'dart:async';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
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

const _defaultCachedStatTimeout = Duration(milliseconds: 1200);

bool _isExplicitStatDenial(Object error) =>
    error is ApiException &&
    (error.status == 401 ||
        error.status == 403 ||
        error.status == 404 ||
        error.status == 410);

bool _isTransientStatFailure(Object error) {
  if (error is TimeoutException || error is SocketException) {
    return true;
  }
  if (error is DioException) {
    return error.response == null ||
        error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.sendTimeout ||
        error.type == DioExceptionType.receiveTimeout ||
        error.type == DioExceptionType.connectionError;
  }
  if (error is ApiException) {
    if (_isExplicitStatDenial(error)) return false;
    return error.status == 0 ||
        error.status == 408 ||
        error.status == 502 ||
        error.status == 503 ||
        error.status == 504;
  }
  return false;
}

/// Displays a consistent error SnackBar when opening a remote workspace file
/// fails.
void showRemoteFileOpenError(BuildContext context, Object error) {
  if (!context.mounted) return;
  final message = switch (error) {
    ApiException() when error.detail.trim().isNotEmpty => error.detail,
    FormatException() => error.message,
    _ => 'Could not download or open this file.',
  };
  ScaffoldMessenger.maybeOf(
    context,
  )?.showSnackBar(SnackBar(content: Text(message)));
}

/// Opens a remote session file or directory (video, image, HTML, text preview,
/// binary artifact, or directory browser).
///
/// For videos, checks [SessionArtifactCache.lookup] in parallel with
/// `statSessionFile` against remote metadata (`size`, plus optional `mtime` /
/// `etag`) so previously cached videos open immediately via
/// `VideoPlayerController.file`. When `statSessionFile` fails transiently or
/// times out under weak/offline networks and a valid local cached video exists,
/// playback degrades gracefully to the local cache while explicit auth/missing
/// errors (401/403/404/410) fail closed.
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
  Duration cachedStatTimeout = _defaultCachedStatTimeout,
  NetworkVideoControllerFactory? networkControllerFactory,
  FileVideoControllerFactory? fileControllerFactory,
}) async {
  final hintedVideo =
      !isDirectoryHint && attachmentKindOf(name) == AttachmentKind.video;

  final Future<File?>? preloadedVideoCacheFuture = hintedVideo
      ? cache.lookup(
          api,
          sessionId: sessionId,
          remotePath: path,
          preferredName: name,
        )
      : null;

  final statFuture = api.statSessionFile(sessionId, path);
  // Prevent unhandled async errors if we degrade to local cache on timeout.
  unawaited(statFuture.then<void>((_) {}, onError: (Object _, StackTrace _) {}));

  final File? preloadedVideoCache = preloadedVideoCacheFuture == null
      ? null
      : await preloadedVideoCacheFuture;

  SessionFsEntry? stat;
  var degradedToLocalCache = false;
  if (preloadedVideoCache != null) {
    try {
      stat = await statFuture.timeout(cachedStatTimeout);
    } on TimeoutException {
      degradedToLocalCache = true;
      // Silently revalidate in the background so stale/revoked cache is evicted
      // before the next open. Guard every I/O step so background revalidation
      // can never surface an unhandled async exception.
      unawaited(
        statFuture
            .then<void>(
              (lateStat) async {
                try {
                  final stillValid = await cache.lookup(
                    api,
                    sessionId: sessionId,
                    remotePath: path,
                    preferredName: lateStat.name.isNotEmpty
                        ? lateStat.name
                        : name,
                    expectedSize: lateStat.size,
                    expectedMtime: lateStat.mtime,
                    expectedEtag: lateStat.etag,
                  );
                  if (stillValid == null) {
                    await cache.evict(
                      api,
                      sessionId: sessionId,
                      remotePath: path,
                      preferredName: name,
                    );
                  }
                } catch (_) {}
              },
              onError: (Object error, StackTrace _) async {
                try {
                  if (_isExplicitStatDenial(error)) {
                    await cache.evict(
                      api,
                      sessionId: sessionId,
                      remotePath: path,
                      preferredName: name,
                    );
                  }
                } catch (_) {}
              },
            )
            .catchError((Object _) {}),
      );
    } on ApiException catch (error) {
      if (error.error == 'unsupported') {
        stat = null;
      } else if (_isTransientStatFailure(error)) {
        degradedToLocalCache = true;
      } else {
        if (_isExplicitStatDenial(error)) {
          await cache
              .evict(
                api,
                sessionId: sessionId,
                remotePath: path,
                preferredName: name,
              )
              .catchError((Object _) {});
        }
        rethrow;
      }
    } catch (error) {
      if (_isTransientStatFailure(error)) {
        degradedToLocalCache = true;
      } else {
        rethrow;
      }
    }
  } else {
    try {
      stat = await statFuture;
    } on ApiException catch (error) {
      if (error.error != 'unsupported') rethrow;
    }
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
            cachedStatTimeout: cachedStatTimeout,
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
    final cachedFile = degradedToLocalCache
        ? preloadedVideoCache
        : await cache.lookup(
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

    if (degradedToLocalCache && cachedFile != null) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(content: Text(AppStrings.of(context).videoOfflineCacheHint)),
      );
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
