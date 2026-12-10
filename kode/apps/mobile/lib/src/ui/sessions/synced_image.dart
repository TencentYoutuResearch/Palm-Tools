// 桌面同步图片:从 SessionImageStore 取本地副本,失败时由调用方回退。
//
// 原先是 session_appearance.dart 的私有组件;任务板头像复用同一份内存缓存
// 与加载语义,避免每个列表页各自下载 / 解码。
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../state/providers.dart';
import '../../storage/session_images.dart';

/// In-memory file cache so avatars & backgrounds render synchronously across
/// list scrolls and route transitions once fetched from [SessionImageStore].
final Map<String, File> _resolvedImageCache = {};

/// Renders a desktop-synced image by [SessionImageRef], falling back while it
/// loads or when the download fails.
class SyncedImage extends ConsumerStatefulWidget {
  final SessionImageRef imageRef;
  final BoxFit fit;
  final double opacity;
  final Widget Function(BuildContext context) fallback;

  const SyncedImage({
    super.key,
    required this.imageRef,
    this.fit = BoxFit.cover,
    this.opacity = 1,
    required this.fallback,
  });

  @override
  ConsumerState<SyncedImage> createState() => SyncedImageState();
}

class SyncedImageState extends ConsumerState<SyncedImage> {
  File? _file;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(covariant SyncedImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.imageRef.id != widget.imageRef.id) {
      _failed = false;
      _load();
    }
  }

  void _load() {
    final cached = _resolvedImageCache[widget.imageRef.id];
    if (cached != null && cached.existsSync()) {
      _file = cached;
      return;
    }
    _file = null;
    final ApiClient? api = ref.read(apiClientProvider);
    if (api == null) return;
    final refId = widget.imageRef.id;
    SessionImageStore.instance
        .fetch(widget.imageRef, api)
        .then(
          (file) {
            _resolvedImageCache[refId] = file;
            if (!mounted || widget.imageRef.id != refId) return;
            setState(() {
              _file = file;
              _failed = false;
            });
          },
          onError: (_) {
            if (!mounted || widget.imageRef.id != refId) return;
            setState(() => _failed = true);
          },
        );
  }

  @override
  Widget build(BuildContext context) {
    ref.listen<ApiClient?>(apiClientProvider, (prev, next) {
      if (next != null && next != prev && (_file == null || _failed)) {
        _failed = false;
        _load();
      }
    });
    final file = _file;
    if (file == null || _failed) return widget.fallback(context);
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
        return Image(
          image: ResizeImage(
            FileImage(file),
            width: decodeWidth,
            height: decodeHeight,
            policy: ResizeImagePolicy.fit,
          ),
          fit: widget.fit,
          opacity: AlwaysStoppedAnimation(widget.opacity),
          gaplessPlayback: true,
          errorBuilder: (_, _, _) => widget.fallback(context),
        );
      },
    );
  }
}
