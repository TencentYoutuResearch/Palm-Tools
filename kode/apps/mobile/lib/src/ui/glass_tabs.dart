import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../l10n/app_strings.dart';
import 'glass.dart';

class GlassTabs extends StatelessWidget {
  const GlassTabs({super.key, required this.path, required this.child});

  final String path;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final destinations = [
      ('/sessions', s.glassSessions, Icons.forum_outlined),
      ('/quotas', s.glassQuotas, Icons.donut_small_outlined),
      ('/devices', s.glassSettings, Icons.settings_outlined),
    ];
    final selected = destinations.indexWhere((item) => item.$1 == path);
    final colors = Theme.of(context).colorScheme;
    return Scaffold(
      body: Column(
        children: [
          Expanded(child: child),
          if (selected >= 0)
            SafeArea(
              top: false,
              minimum: const EdgeInsets.fromLTRB(16, 6, 16, 8),
              child: GlassSurface(
                radius: 24,
                blur: true,
                floating: true,
                child: Row(
                  children: [
                    for (final (index, item) in destinations.indexed)
                      Expanded(
                        child: Semantics(
                          selected: selected == index,
                          child: TextButton(
                            onPressed: () => context.go(item.$1),
                            style: TextButton.styleFrom(
                              foregroundColor: selected == index
                                  ? colors.primary
                                  : colors.onSurfaceVariant,
                            ),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(item.$3, size: 20),
                                const SizedBox(height: 2),
                                Text(item.$2),
                              ],
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}
