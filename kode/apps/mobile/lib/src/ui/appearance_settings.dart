import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/app_strings.dart';
import 'appearance.dart';
import 'glass.dart';

class AppearanceSettings extends ConsumerWidget {
  const AppearanceSettings({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = AppStrings.of(context);
    final appearance = ref.watch(appearanceProvider);
    return GlassSurface(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            s.glassAppearance,
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 10),
          SegmentedButton<ThemeMode>(
            segments: [
              ButtonSegment(
                value: ThemeMode.system,
                label: Text(s.glassSystem),
              ),
              ButtonSegment(value: ThemeMode.light, label: Text(s.glassLight)),
              ButtonSegment(value: ThemeMode.dark, label: Text(s.glassDark)),
            ],
            selected: {appearance.mode},
            showSelectedIcon: false,
            onSelectionChanged: (value) =>
                appearance.update(mode: value.single),
          ),
          const SizedBox(height: 12),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            children: [
              for (var i = 0; i < glassPresets.length; i++)
                IconButton(
                  tooltip: s.glassPresets[i],
                  onPressed: () => appearance.update(accent: glassPresets[i]),
                  icon: CircleAvatar(
                    radius: 13,
                    backgroundColor: glassPresets[i],
                    child: appearance.accent == glassPresets[i]
                        ? const Icon(Icons.check, size: 15, color: Colors.white)
                        : null,
                  ),
                ),
              IconButton(
                tooltip: s.glassCustom,
                onPressed: () async {
                  final color = await _custom(context, appearance.accent);
                  if (context.mounted && color != null) {
                    appearance.update(accent: color);
                  }
                },
                icon: const Icon(Icons.color_lens_outlined),
              ),
            ],
          ),
          SwitchListTile.adaptive(
            contentPadding: EdgeInsets.zero,
            title: Text(s.glassMotion),
            value: appearance.animate,
            onChanged: (value) => appearance.update(animate: value),
          ),
        ],
      ),
    );
  }

  Future<Color?> _custom(BuildContext context, Color initial) {
    var selected = HSLColor.fromColor(initial);
    final s = AppStrings.of(context);
    return showModalBottomSheet<Color>(
      context: context,
      showDragHandle: true,
      builder: (context) => StatefulBuilder(
        builder: (context, update) => SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(s.glassCustom),
                  trailing: CircleAvatar(backgroundColor: selected.toColor()),
                ),
                Text(s.glassHue),
                Slider(
                  value: selected.hue,
                  max: 360,
                  onChanged: (v) =>
                      update(() => selected = selected.withHue(v)),
                ),
                Text(s.glassSaturation),
                Slider(
                  value: selected.saturation,
                  onChanged: (v) =>
                      update(() => selected = selected.withSaturation(v)),
                ),
                Text(s.glassLightness),
                Slider(
                  value: selected.lightness,
                  onChanged: (v) =>
                      update(() => selected = selected.withLightness(v)),
                ),
                FilledButton(
                  onPressed: () => Navigator.pop(context, selected.toColor()),
                  child: Text(s.glassDone),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
