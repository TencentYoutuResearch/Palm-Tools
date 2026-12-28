import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../state/providers.dart';
import 'new_session_screen.dart';
import 'session_detail_screen.dart';
import 'sessions_screen.dart';

/// URL is the sole source of the selection. Keeping the list as the parent
/// route also gives deep links and a new session the same Back behavior.
GoRoute sessionWorkspaceRoute() => GoRoute(
  path: '/sessions',
  pageBuilder: (_, state) => NoTransitionPage(
    key: state.pageKey,
    child: const _SessionWorkspace(),
  ),
  routes: [
    GoRoute(
      path: 'new',
      builder: (_, state) =>
          NewSessionScreen(initialCwd: state.uri.queryParameters['cwd']),
    ),
    GoRoute(
      path: ':id',
      builder: (_, state) => _SessionWorkspace(
        selectedId: int.tryParse(state.pathParameters['id'] ?? '') ?? 0,
      ),
    ),
  ],
);

class _SessionWorkspace extends StatelessWidget {
  const _SessionWorkspace({this.selectedId});

  final int? selectedId;

  @override
  Widget build(BuildContext context) => _SessionPaneLayout(
    hasSelection: selectedId != null,
    listBuilder: (_, split) =>
        SessionsScreen(inPane: split, selectedId: selectedId),
    detail: switch (selectedId) {
      final int id => SessionDetailScreen(key: ValueKey(id), sessionId: id),
      null => const _SessionPlaceholder(),
    },
  );
}

/// A split view driven by logical window size, not orientation/device model.
/// The detail's parentage never changes when the pane widths change. This is
/// important because the detail owns the composer, upload and stream state.
class _SessionPaneLayout extends StatelessWidget {
  const _SessionPaneLayout({
    required this.hasSelection,
    required this.listBuilder,
    required this.detail,
  });

  final bool hasSelection;
  final Widget Function(BuildContext context, bool split) listBuilder;
  final Widget detail;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final width = constraints.maxWidth;
      final height = constraints.maxHeight;
      final obstruction = _verticalSeparator(
        MediaQuery.displayFeaturesOf(context),
        width,
        height,
      );
      final leftWidth =
          obstruction?.left ?? (width * .30).clamp(180.0, 320.0).toDouble();
      final rightStart = obstruction?.right ?? leftWidth + 1;
      final rightWidth = width - rightStart;
      // A physical hinge fixes the two columns. Allow a phone-width
      // conversation on one leaf rather than painting beneath the hinge.
      // Keep a short, rotated outer phone display in the compact layout;
      // a foldable's app window does not always expose its hardware posture.
      final split =
          MediaQuery.sizeOf(context).height >= 480 &&
          (obstruction == null
              ? width >= 600 && rightWidth >= 390
              : leftWidth >= 180 && rightWidth >= 300);
      final compactOnRight = obstruction != null && rightWidth >= leftWidth;
      final compactStart = compactOnRight ? rightStart : 0.0;
      final compactWidth = obstruction == null
          ? width
          : (compactOnRight ? rightWidth : leftWidth);
      final showList = split || !hasSelection;
      final showDetail = split || hasSelection;
      final colors = Theme.of(context).colorScheme;
      return ColoredBox(
        color: colors.surface,
        child: Stack(
          fit: StackFit.expand,
          children: [
            Positioned(
              left: split ? 0 : compactStart,
              width: split ? leftWidth : compactWidth,
              top: 0,
              bottom: 0,
              child: Visibility(
                visible: showList,
                maintainState: true,
                child: MediaQuery.removePadding(
                  context: context,
                  removeLeft: !split && compactOnRight,
                  removeRight:
                      split || (obstruction != null && !compactOnRight),
                  child: listBuilder(context, split),
                ),
              ),
            ),
            if (split)
              Positioned(
                left: leftWidth,
                width: rightStart - leftWidth,
                top: 0,
                bottom: 0,
                child: ColoredBox(color: colors.outlineVariant),
              ),
            Positioned(
              key: const ValueKey('session-detail-pane'),
              left: split ? rightStart : compactStart,
              width: split ? rightWidth : compactWidth,
              top: 0,
              bottom: 0,
              child: Visibility(
                visible: showDetail,
                maintainState: true,
                child: MediaQuery.removePadding(
                  context: context,
                  removeLeft: split || compactOnRight,
                  removeRight: !split && obstruction != null && !compactOnRight,
                  child: detail,
                ),
              ),
            ),
          ],
        ),
      );
    },
  );
}

Rect? _verticalSeparator(
  List<DisplayFeature> features,
  double width,
  double height,
) {
  for (final feature in features) {
    final bounds = feature.bounds;
    final separates =
        feature.type == DisplayFeatureType.hinge ||
        (feature.type == DisplayFeatureType.fold &&
            feature.state == DisplayFeatureState.postureHalfOpened);
    if (separates &&
        bounds.top <= 1 &&
        bounds.bottom >= height - 1 &&
        bounds.height > bounds.width &&
        bounds.left > 0 &&
        bounds.right < width) {
      return bounds;
    }
  }
  return null;
}

class _SessionPlaceholder extends ConsumerWidget {
  const _SessionPlaceholder();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final endpoint = ref.watch(endpointProvider);
    final sessions = ref.watch(sessionsProvider);
    final (icon, title, canCreate) = switch (sessions) {
      _ when endpoint == null => (
        Icons.devices_outlined,
        'No desktop selected',
        false,
      ),
      _ when sessions.valueOrNull?.isNotEmpty ?? false => (
        Icons.chat_bubble_outline_rounded,
        'Select a session',
        false,
      ),
      _ when sessions.isLoading => (null, 'Loading sessions', false),
      _ when sessions.hasError => (
        Icons.cloud_off_outlined,
        'Sessions unavailable',
        false,
      ),
      _ => (Icons.chat_bubble_outline_rounded, 'No sessions yet', true),
    };

    return SafeArea(
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 320),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ExcludeSemantics(
                  child: Container(
                    width: 44,
                    height: 44,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: colors.surfaceContainerHighest,
                      borderRadius: BorderRadius.circular(13),
                      border: Border.all(color: colors.outlineVariant),
                    ),
                    child: icon == null
                        ? const SizedBox.square(
                            dimension: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(icon, size: 21, color: colors.onSurfaceVariant),
                  ),
                ),
                const SizedBox(height: 14),
                Semantics(
                  header: true,
                  liveRegion: sessions.isLoading || sessions.hasError,
                  child: Text(
                    title,
                    textAlign: TextAlign.center,
                    style: theme.textTheme.titleMedium?.copyWith(
                      color: colors.onSurfaceVariant,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                if (canCreate) ...[
                  const SizedBox(height: 18),
                  FilledButton.icon(
                    onPressed: () => context.push('/sessions/new'),
                    icon: const Icon(Icons.add_rounded, size: 18),
                    label: const Text('New session'),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
