// Phone cache for workspace artifacts and inline Markdown images downloaded
// from a desktop session via `/fs-download` (with `/file-preview` fallback for
// older servers).
//
// Files stay in the app cache directory until [retention] elapses so external
// apps, OS share sheets, and image viewers can read them reliably without
// racing a temporary directory deletion.
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';

import '../api/api_client.dart';

class SessionArtifactCache {
  SessionArtifactCache._([Future<Directory> Function()? baseDir])
    : _baseDir = baseDir ?? _defaultCacheDir;

  static final instance = SessionArtifactCache._();

  @visibleForTesting
  SessionArtifactCache.withCacheDirectory(Directory dir)
    : _baseDir = (() async => dir);

  static const retention = Duration(hours: 24);

  final Future<Directory> Function() _baseDir;
  final Map<String, Future<File>> _inflight = {};
  Future<Directory>? _dir;
  int _partSeq = 0;

  static Future<Directory> _defaultCacheDir() async {
    try {
      return await getApplicationCacheDirectory();
    } catch (_) {
      return getTemporaryDirectory();
    }
  }

  Future<Directory> _directory() => _dir ??= () async {
    final base = await _baseDir();
    final dir = Directory('${base.path}/kode-session-artifacts');
    await dir.create(recursive: true);
    await _sweep(dir);
    return dir;
  }();

  String _cacheKey(ApiClient api, int sessionId, String remotePath) {
    final input =
        '${api.endpoint.storageKey}::${api.endpoint.activeWorkerId}::$sessionId::$remotePath';
    // FNV-1a 64-bit (split into two 32-bit halves for JS/Dart portability).
    var h1 = 0x811c9dc5;
    var h2 = 0x01000193;
    for (final byte in utf8.encode(input)) {
      h1 = ((h1 ^ byte) * 0x01000193) & 0xffffffff;
      h2 = ((h2 ^ (byte + 31)) * 0x27d4eb2d) & 0xffffffff;
    }
    return '${h1.toRadixString(16).padLeft(8, '0')}${h2.toRadixString(16).padLeft(8, '0')}';
  }

  static String sanitizeFileName(String remotePath, {String? preferredName}) {
    final raw = (preferredName ?? remotePath)
        .split(RegExp(r'[\\/]'))
        .last
        .trim();
    final cleaned = raw.replaceAll(RegExp(r'[^\w.\- ()\u4e00-\u9fff]+'), '_');
    if (cleaned.isEmpty || cleaned == '.' || cleaned == '..') {
      return 'artifact.bin';
    }
    return cleaned.length > 120 ? cleaned.substring(cleaned.length - 120) : cleaned;
  }

  Future<File> _targetFile(
    ApiClient api,
    int sessionId,
    String remotePath, {
    String? preferredName,
  }) async {
    final root = await _directory();
    final slot = Directory('${root.path}/${_cacheKey(api, sessionId, remotePath)}');
    await slot.create(recursive: true);
    return File(
      '${slot.path}/${sanitizeFileName(remotePath, preferredName: preferredName)}',
    );
  }

  /// Downloads [remotePath] from [sessionId] into the cache and returns the
  /// local [File].
  ///
  /// When [preferPreview] is true, `/file-preview` is attempted first; if the
  /// server responds with 415 (non-UTF8/binary) or 413 (exceeds 4 MB text
  /// preview limit), it automatically falls back to `/fs-download`.
  /// When [preferPreview] is false, `/fs-download` is used directly and falls
  /// back to `/file-preview` only when an older server does not expose
  /// `/fs-download`.
  Future<({File file, bool usedBinaryDownload})> fetch(
    ApiClient api, {
    required int sessionId,
    required String remotePath,
    String? preferredName,
    bool preferPreview = false,
    bool previewMedia = false,
    bool forceRefresh = false,
  }) async {
    final key =
        '${_cacheKey(api, sessionId, remotePath)}::${preferPreview ? 'p' : 'd'}::${previewMedia ? 'm' : 't'}';
    if (!forceRefresh) {
      final target = await _targetFile(
        api,
        sessionId,
        remotePath,
        preferredName: preferredName,
      );
      if (await target.exists() && await target.length() > 0) {
        try {
          await target.setLastModified(DateTime.now());
        } catch (_) {}
        return (file: target, usedBinaryDownload: !preferPreview);
      }
    }

    var usedBinary = !preferPreview;
    Future<File> run() async {
      final target = await _targetFile(
        api,
        sessionId,
        remotePath,
        preferredName: preferredName,
      );
      Future<File> writeWith(Future<void> Function(IOSink sink) writer) async {
        final part = File('${target.path}.${_partSeq++}.part');
        final sink = part.openWrite();
        var closed = false;
        try {
          await writer(sink);
          await sink.close();
          closed = true;
          return await part.rename(target.path);
        } catch (_) {
          if (!closed) {
            await sink.close().catchError((_) {});
          }
          await part.delete().catchError((_) => part);
          rethrow;
        }
      }

      if (preferPreview) {
        try {
          usedBinary = false;
          return await writeWith(
            (sink) => api.downloadPreview(
              sessionId,
              remotePath,
              sink,
              media: previewMedia,
            ),
          );
        } on ApiException catch (error) {
          if (error.status != 415 && error.status != 413) rethrow;
          usedBinary = true;
          return await writeWith(
            (sink) => api.downloadSessionFile(sessionId, remotePath, sink),
          );
        }
      } else {
        try {
          usedBinary = true;
          return await writeWith(
            (sink) => api.downloadSessionFile(sessionId, remotePath, sink),
          );
        } on ApiException catch (error) {
          if (error.error != 'unsupported') rethrow;
          usedBinary = false;
          return await writeWith(
            (sink) => api.downloadPreview(
              sessionId,
              remotePath,
              sink,
              media: previewMedia,
            ),
          );
        }
      }
    }

    if (forceRefresh) {
      final file = await run();
      return (file: file, usedBinaryDownload: usedBinary);
    }

    final future = _inflight[key] ??= run().whenComplete(() {
      _inflight.remove(key);
    });
    final file = await future;
    return (file: file, usedBinaryDownload: usedBinary);
  }

  Future<void> evict(
    ApiClient api, {
    required int sessionId,
    required String remotePath,
    String? preferredName,
  }) async {
    try {
      final target = await _targetFile(
        api,
        sessionId,
        remotePath,
        preferredName: preferredName,
      );
      if (await target.exists()) {
        await target.delete();
      }
    } catch (_) {}
  }

  Future<void> _sweep(Directory dir) async {
    final cutoff = DateTime.now().subtract(retention);
    try {
      await for (final entry in dir.list()) {
        try {
          if (entry is File) {
            if (entry.path.endsWith('.part') ||
                (await entry.lastModified()).isBefore(cutoff)) {
              await entry.delete();
            }
          } else if (entry is Directory) {
            final stat = await entry.stat();
            if (stat.modified.isBefore(cutoff)) {
              await entry.delete(recursive: true);
            }
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
}
