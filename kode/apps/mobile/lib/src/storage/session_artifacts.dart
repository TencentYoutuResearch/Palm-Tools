// Phone cache for workspace artifacts and inline Markdown images downloaded
// from a desktop session via `/fs-download` (with `/file-preview` fallback for
// older servers).
//
// Files stay in the app cache directory until [retention] elapses so external
// apps, OS share sheets, and image viewers can read them reliably without
// racing a temporary directory deletion.
import 'dart:async';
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
  final Map<String, Future<({File file, bool usedBinaryDownload})>> _inflight =
      {};
  final Map<String, Future<void>> _slotLocks = {};
  Future<Directory>? _dir;
  int _partSeq = 0;

  Future<T> _serializedForSlot<T>(
    String slotKey,
    Future<T> Function() action,
  ) {
    final previous = _slotLocks[slotKey] ?? Future<void>.value();
    final completer = Completer<void>();
    final next = previous.catchError((Object _) {}).then((_) async {
      try {
        return await action();
      } finally {
        completer.complete();
      }
    });
    final tail = completer.future;
    _slotLocks[slotKey] = tail;
    tail.whenComplete(() {
      if (identical(_slotLocks[slotKey], tail)) {
        _slotLocks.remove(slotKey);
      }
    });
    return next;
  }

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

  Future<File> _resolveTargetFile(
    ApiClient api,
    int sessionId,
    String remotePath, {
    String? preferredName,
    bool createSlot = false,
  }) async {
    final root = await _directory();
    final slot = Directory(
      '${root.path}/${_cacheKey(api, sessionId, remotePath)}',
    );
    if (createSlot) {
      await slot.create(recursive: true);
    }
    return File(
      '${slot.path}/${sanitizeFileName(remotePath, preferredName: preferredName)}',
    );
  }

  File _metaFileFor(File target) => File('${target.path}.meta.json');

  Future<({bool corrupt, int? size, String? mtime, String? etag})?>
  _readMetadata(File target) async {
    final metaFile = _metaFileFor(target);
    if (!await metaFile.exists()) return null;
    try {
      final decoded = jsonDecode(await metaFile.readAsString());
      if (decoded is! Map) {
        return (corrupt: true, size: null, mtime: null, etag: null);
      }
      final rawSize = decoded['size'];
      if (rawSize != null && rawSize is! num) {
        return (corrupt: true, size: null, mtime: null, etag: null);
      }
      final size = (rawSize as num?)?.toInt();
      if (size != null && size <= 0) {
        return (corrupt: true, size: null, mtime: null, etag: null);
      }
      final rawMtime = decoded['mtime'];
      final rawEtag = decoded['etag'];
      if ((rawMtime != null && rawMtime is! String) ||
          (rawEtag != null && rawEtag is! String)) {
        return (corrupt: true, size: null, mtime: null, etag: null);
      }
      final mtime = (rawMtime as String?)?.trim();
      final etag = (rawEtag as String?)?.trim();
      return (
        corrupt: false,
        size: size,
        mtime: (mtime != null && mtime.isNotEmpty) ? mtime : null,
        etag: (etag != null && etag.isNotEmpty) ? etag : null,
      );
    } catch (_) {
      return (corrupt: true, size: null, mtime: null, etag: null);
    }
  }

  Future<void> _writeMetadata(
    File target, {
    required int size,
    String? mtime,
    String? etag,
  }) async {
    final metaFile = _metaFileFor(target);
    final part = File('${metaFile.path}.${_partSeq++}.part');
    try {
      final payload = <String, Object?>{
        'size': size,
        if (mtime != null && mtime.trim().isNotEmpty) 'mtime': mtime.trim(),
        if (etag != null && etag.trim().isNotEmpty) 'etag': etag.trim(),
      };
      await part.writeAsString(jsonEncode(payload));
      await part.rename(metaFile.path);
    } catch (_) {
      await part.delete().catchError((_) => part);
    }
  }

  /// Looks up a previously cached file for [remotePath] and validates it
  /// against optional remote metadata ([expectedSize], [expectedMtime],
  /// [expectedEtag]).
  ///
  /// Returns the local [File] only when it exists on disk, is non-empty, and
  /// satisfies every supplied metadata constraint.
  Future<File?> lookup(
    ApiClient api, {
    required int sessionId,
    required String remotePath,
    String? preferredName,
    int? expectedSize,
    String? expectedMtime,
    String? expectedEtag,
  }) async {
    final target = await _resolveTargetFile(
      api,
      sessionId,
      remotePath,
      preferredName: preferredName,
      createSlot: false,
    );
    if (!await target.exists()) return null;
    final actualSize = await target.length();
    if (actualSize <= 0) return null;

    if (expectedSize != null) {
      if (expectedSize <= 0 || actualSize != expectedSize) {
        return null;
      }
    }

    final meta = await _readMetadata(target);
    if (meta?.corrupt == true) {
      return null;
    }
    if (meta?.size != null && meta!.size != actualSize) {
      return null;
    }

    final normalizedEtag = expectedEtag?.trim();
    if (normalizedEtag != null && normalizedEtag.isNotEmpty) {
      if (meta?.etag != normalizedEtag) return null;
    }

    final normalizedMtime = expectedMtime?.trim();
    if (normalizedMtime != null && normalizedMtime.isNotEmpty) {
      if (meta?.mtime != normalizedMtime) return null;
    }

    try {
      await target.setLastModified(DateTime.now());
    } catch (_) {}
    return target;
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
    int? expectedSize,
    String? expectedMtime,
    String? expectedEtag,
  }) async {
    final slotKey = _cacheKey(api, sessionId, remotePath);
    final fileName = sanitizeFileName(remotePath, preferredName: preferredName);
    final normalizedMtime = expectedMtime?.trim() ?? '';
    final normalizedEtag = expectedEtag?.trim() ?? '';
    final inflightKey =
        '$slotKey::$fileName::${preferPreview ? 'p' : 'd'}::'
        '${previewMedia ? 'm' : 't'}::'
        '${expectedSize ?? ''}::$normalizedMtime::$normalizedEtag';
    if (!forceRefresh) {
      final cached = await lookup(
        api,
        sessionId: sessionId,
        remotePath: remotePath,
        preferredName: preferredName,
        expectedSize: expectedSize,
        expectedMtime: expectedMtime,
        expectedEtag: expectedEtag,
      );
      if (cached != null) {
        return (file: cached, usedBinaryDownload: !preferPreview);
      }
    }

    Future<({File file, bool usedBinaryDownload})> runSerialized() =>
        _serializedForSlot(slotKey, () async {
          if (!forceRefresh) {
            final cached = await lookup(
              api,
              sessionId: sessionId,
              remotePath: remotePath,
              preferredName: preferredName,
              expectedSize: expectedSize,
              expectedMtime: expectedMtime,
              expectedEtag: expectedEtag,
            );
            if (cached != null) {
              return (file: cached, usedBinaryDownload: !preferPreview);
            }
          }

          final target = await _resolveTargetFile(
            api,
            sessionId,
            remotePath,
            preferredName: preferredName,
            createSlot: true,
          );
          Future<File> writeWith(
            Future<void> Function(IOSink sink) writer,
          ) async {
            final part = File('${target.path}.${_partSeq++}.part');
            final sink = part.openWrite();
            var closed = false;
            try {
              await writer(sink);
              await sink.close();
              closed = true;
              final saved = await part.rename(target.path);
              final writtenSize = await saved.length();
              final metadataMatchesSize =
                  expectedSize == null || writtenSize == expectedSize;
              await _writeMetadata(
                saved,
                size: writtenSize,
                mtime: metadataMatchesSize ? expectedMtime : null,
                etag: metadataMatchesSize ? expectedEtag : null,
              );
              return saved;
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
              final file = await writeWith(
                (sink) => api.downloadPreview(
                  sessionId,
                  remotePath,
                  sink,
                  media: previewMedia,
                ),
              );
              return (file: file, usedBinaryDownload: false);
            } on ApiException catch (error) {
              if (error.status != 415 && error.status != 413) rethrow;
              final file = await writeWith(
                (sink) => api.downloadSessionFile(sessionId, remotePath, sink),
              );
              return (file: file, usedBinaryDownload: true);
            }
          } else {
            try {
              final file = await writeWith(
                (sink) => api.downloadSessionFile(sessionId, remotePath, sink),
              );
              return (file: file, usedBinaryDownload: true);
            } on ApiException catch (error) {
              if (error.error != 'unsupported') rethrow;
              final file = await writeWith(
                (sink) => api.downloadPreview(
                  sessionId,
                  remotePath,
                  sink,
                  media: previewMedia,
                ),
              );
              return (file: file, usedBinaryDownload: false);
            }
          }
        });

    if (forceRefresh) {
      return runSerialized();
    }

    final existing = _inflight[inflightKey];
    if (existing != null) {
      final result = await existing;
      final validated = await lookup(
        api,
        sessionId: sessionId,
        remotePath: remotePath,
        preferredName: preferredName,
        expectedSize: expectedSize,
        expectedMtime: expectedMtime,
        expectedEtag: expectedEtag,
      );
      if (validated != null) {
        return (file: validated, usedBinaryDownload: result.usedBinaryDownload);
      }
      return runSerialized();
    }

    late final Future<({File file, bool usedBinaryDownload})> future;
    future = runSerialized().whenComplete(() {
      if (identical(_inflight[inflightKey], future)) {
        _inflight.remove(inflightKey);
      }
    });
    _inflight[inflightKey] = future;
    return future;
  }

  Future<void> evict(
    ApiClient api, {
    required int sessionId,
    required String remotePath,
    String? preferredName,
  }) async {
    final slotKey = _cacheKey(api, sessionId, remotePath);
    await _serializedForSlot(slotKey, () async {
      try {
        final target = await _resolveTargetFile(
          api,
          sessionId,
          remotePath,
          preferredName: preferredName,
          createSlot: false,
        );
        if (await target.exists()) {
          await target.delete();
        }
        final metaFile = _metaFileFor(target);
        if (await metaFile.exists()) {
          await metaFile.delete();
        }
      } catch (_) {}
    });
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
            var hasFreshArtifact = false;
            await for (final child in entry.list()) {
              try {
                if (child is File && child.path.endsWith('.part')) {
                  await child.delete();
                } else if (child is File &&
                    !child.path.endsWith('.meta.json')) {
                  if (!(await child.lastModified()).isBefore(cutoff)) {
                    hasFreshArtifact = true;
                  }
                }
              } catch (_) {}
            }
            if (!hasFreshArtifact) {
              final stat = await entry.stat();
              if (stat.modified.isBefore(cutoff)) {
                await entry.delete(recursive: true);
              }
            }
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
}
