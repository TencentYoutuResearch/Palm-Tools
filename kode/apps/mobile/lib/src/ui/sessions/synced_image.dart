// 桌面同步图片:从 SessionImageStore 取本地副本,失败时由调用方回退。
//
// 原先是 session_appearance.dart 的私有组件;任务板头像复用同一份内存缓存
// 与加载语义,避免每个列表页各自下载 / 解码。
import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../state/providers.dart';
import '../../storage/session_images.dart';

/// Storage provider for desktop-synced images; tests can override this with a
/// temporary [SessionImageStore.withCacheDirectory].
final sessionImageStoreProvider = Provider<SessionImageStore>(
  (ref) => SessionImageStore.instance,
);

/// In-memory file cache so avatars & backgrounds render synchronously across
/// list scrolls and route transitions once fetched from [SessionImageStore].
final Map<String, File> _resolvedImageCache = {};

/// Per-image transient failure backoff state so 404 / offline failures never
/// permanently lock out retries, while avoiding tight retry storms during fast
/// list scrolling.
class _FailureBackoff {
  final int attempts;
  final DateTime nextRetryAt;

  const _FailureBackoff({required this.attempts, required this.nextRetryAt});
}

final Map<String, _FailureBackoff> _failureBackoffs = {};

const List<Duration> _retryBackoffSteps = [
  Duration(seconds: 3),
  Duration(seconds: 8),
  Duration(seconds: 20),
  Duration(seconds: 60),
];

/// Overridable clock for deterministic backoff tests.
@visibleForTesting
DateTime Function() syncedImageNow = DateTime.now;

/// Clears in-memory image caches and failure backoffs between tests.
@visibleForTesting
void resetSyncedImageCachesForTest() {
  _resolvedImageCache.clear();
  _failureBackoffs.clear();
  syncedImageNow = DateTime.now;
}

bool _isUsableImageFile(File? file) {
  if (file == null) return false;
  try {
    return file.existsSync() && file.lengthSync() > 0;
  } catch (_) {
    return false;
  }
}

void _recordFailure(String refId) {
  final previous = _failureBackoffs[refId];
  final attempts = (previous?.attempts ?? 0) + 1;
  final index = attempts - 1 < _retryBackoffSteps.length
      ? attempts - 1
      : _retryBackoffSteps.length - 1;
  _failureBackoffs[refId] = _FailureBackoff(
    attempts: attempts,
    nextRetryAt: syncedImageNow().add(_retryBackoffSteps[index]),
  );
}

bool _isCoolingDown(String refId) {
  final state = _failureBackoffs[refId];
  if (state == null) return false;
  return syncedImageNow().isBefore(state.nextRetryAt);
}

/// Renders a desktop-synced image by [SessionImageRef], falling back while it
/// loads or when the download fails.
class SyncedImage extends ConsumerStatefulWidget {
  final SessionImageRef imageRef;
  final BoxFit fit;
  final double opacity;
  final Widget Function(BuildContext context) fallback;

  /// Optional token (e.g. a freshly fetched [BotRoster]) whose change signals
  /// that a failed image should bypass backoff and retry immediately.
  final Object? retryToken;

  const SyncedImage({
    super.key,
    required this.imageRef,
    this.fit = BoxFit.cover,
    this.opacity = 1,
    required this.fallback,
    this.retryToken,
  });

  @override
  ConsumerState<SyncedImage> createState() => SyncedImageState();
}

class SyncedImageState extends ConsumerState<SyncedImage> {
  File? _file;
  bool _failed = false;
  bool _loading = false;
  int _loadGeneration = 0;
  int? _decodeFailedGeneration;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(covariant SyncedImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.imageRef != widget.imageRef) {
      _failed = false;
      _loading = false;
      _decodeFailedGeneration = null;
      _failureBackoffs.remove(widget.imageRef.id);
      _load(forceRetry: true);
      return;
    }
    if (oldWidget.retryToken != widget.retryToken &&
        (_file == null || _failed)) {
      _retryNow();
      return;
    }
    if (_file != null && !_isUsableImageFile(_file)) {
      _resolvedImageCache.remove(widget.imageRef.id);
      _file = null;
      _failed = false;
      _load();
      return;
    }
    if (_failed && !_loading && !_isCoolingDown(widget.imageRef.id)) {
      _load();
    }
  }

  void _retryNow({bool fromListener = false}) {
    _failureBackoffs.remove(widget.imageRef.id);
    _failed = false;
    _decodeFailedGeneration = null;
    _load(forceRetry: true, fromListener: fromListener);
  }

  void _load({bool forceRetry = false, bool fromListener = false}) {
    final imageRef = widget.imageRef;
    final refId = imageRef.id;
    if (!imageRef.isSupportedRaster) {
      _loadGeneration++;
      _file = null;
      _failed = false;
      _loading = false;
      return;
    }

    final cached = _resolvedImageCache[refId];
    if (_isUsableImageFile(cached)) {
      if (fromListener && mounted) {
        setState(() {
          _file = cached;
          _failed = false;
          _loading = false;
        });
      } else {
        _file = cached;
        _failed = false;
        _loading = false;
      }
      return;
    }
    if (cached != null) {
      _resolvedImageCache.remove(refId);
    }

    if (!forceRetry && _isCoolingDown(refId)) {
      _file = null;
      _failed = true;
      _loading = false;
      return;
    }

    final ApiClient? api = ref.read(apiClientProvider);
    if (api == null) {
      _file = null;
      _loading = false;
      return;
    }

    if (_loading && !forceRetry) return;

    _file = null;
    _failed = false;
    _loading = true;
    final generation = ++_loadGeneration;
    _decodeFailedGeneration = null;
    final store = ref.read(sessionImageStoreProvider);
    store
        .fetch(imageRef, api)
        .then(
          (file) {
            if (!_isUsableImageFile(file)) {
              _resolvedImageCache.remove(refId);
              unawaited(store.evict(imageRef));
              _recordFailure(refId);
              if (!mounted ||
                  generation != _loadGeneration ||
                  widget.imageRef.id != refId) {
                return;
              }
              setState(() {
                _file = null;
                _failed = true;
                _loading = false;
              });
              return;
            }
            _resolvedImageCache[refId] = file;
            _failureBackoffs.remove(refId);
            if (!mounted ||
                generation != _loadGeneration ||
                widget.imageRef.id != refId) {
              return;
            }
            setState(() {
              _file = file;
              _failed = false;
              _loading = false;
            });
          },
          onError: (_) {
            _recordFailure(refId);
            if (!mounted ||
                generation != _loadGeneration ||
                widget.imageRef.id != refId) {
              return;
            }
            setState(() {
              _file = null;
              _failed = true;
              _loading = false;
            });
          },
        );
  }

  void _handleDecodeError(
    String refId,
    File file,
    ImageProvider imageProvider,
    int generation,
  ) {
    if (_decodeFailedGeneration == generation) return;
    _decodeFailedGeneration = generation;
    _resolvedImageCache.remove(refId);
    unawaited(imageProvider.evict());
    unawaited(FileImage(file).evict());
    unawaited(ref.read(sessionImageStoreProvider).evict(widget.imageRef));
    _recordFailure(refId);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted ||
          generation != _loadGeneration ||
          widget.imageRef.id != refId) {
        return;
      }
      setState(() {
        _file = null;
        _failed = true;
        _loading = false;
      });
    });
  }

  @override
  Widget build(BuildContext context) {
    ref.listen<ApiClient?>(apiClientProvider, (prev, next) {
      if (next != null && next != prev && (_file == null || _failed)) {
        _retryNow(fromListener: true);
      }
    });
    ref.listen<int>(syncedImageRetryEpochProvider, (prev, next) {
      if (next != prev && (_file == null || _failed)) {
        _retryNow(fromListener: true);
      }
    });
    if (!widget.imageRef.isSupportedRaster) {
      return widget.fallback(context);
    }
    final file = _file;
    if (file == null || _failed) return widget.fallback(context);
    final generation = _loadGeneration;
    return LayoutBuilder(
      builder: (context, constraints) {
        final dpr = MediaQuery.devicePixelRatioOf(context);
        final viewport = MediaQuery.sizeOf(context);
        final width = (constraints.hasBoundedWidth
            ? constraints.maxWidth
            : viewport.width);
        final height = (constraints.hasBoundedHeight
            ? constraints.maxHeight
            : viewport.height);
        // Fit the decoded bitmap inside the physical display bounds without
        // stretching it. Limit full-screen images even on high-DPR tablets.
        final decodeWidth = (width * dpr).ceil().clamp(1, 2048);
        final decodeHeight = (height * dpr).ceil().clamp(1, 2048);
        final imageProvider = ResizeImage(
          FileImage(file),
          width: decodeWidth,
          height: decodeHeight,
          policy: ResizeImagePolicy.fit,
        );
        return Image(
          image: imageProvider,
          fit: widget.fit,
          opacity: AlwaysStoppedAnimation(widget.opacity),
          gaplessPlayback: true,
          errorBuilder: (_, _, _) {
            _handleDecodeError(
              widget.imageRef.id,
              file,
              imageProvider,
              generation,
            );
            return widget.fallback(context);
          },
        );
      },
    );
  }
}
