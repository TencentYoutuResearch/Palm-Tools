import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/app_strings.dart';
import 'appearance.dart';
import 'glass.dart';

class AppearanceSettings extends ConsumerWidget {
  const AppearanceSettings({super.key});

  static const _shortZh = ['柔蓝', '石墨', '钛雾', '靛紫', '暖金', '绯红'];
  static const _shortEn = ['Blue', 'Ink', 'Slate', 'Violet', 'Amber', 'Rose'];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = AppStrings.of(context);
    final appearance = ref.watch(appearanceProvider);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final shortNames = zh ? _shortZh : _shortEn;
    final presetIndex = glassPresets.indexWhere(
      (c) => c.toARGB32() == appearance.accent.toARGB32(),
    );
    final activeName = presetIndex >= 0
        ? (presetIndex == 0
              ? (zh ? '${s.glassPresets[0]} (默认)' : '${s.glassPresets[0]} (Default)')
              : s.glassPresets[presetIndex])
        : (zh ? '自定义' : 'Custom');

    return GlassSurface(
      radius: 22,
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          GlassSegmentedControl<ThemeMode>(
            segments: [
              (value: ThemeMode.system, label: s.glassSystem, key: null),
              (value: ThemeMode.light, label: s.glassLight, key: null),
              (value: ThemeMode.dark, label: s.glassDark, key: null),
            ],
            selected: appearance.mode,
            onChanged: (value) => appearance.update(mode: value),
          ),
          const SizedBox(height: 18),
          Row(
            children: [
              Text(
                zh ? '主题色' : 'Accent',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: colors.onSurface,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  activeName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.end,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: colors.primary,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          LayoutBuilder(
            builder: (context, constraints) {
              final swatches = [
                for (var i = 0; i < glassPresets.length; i++)
                  _SwatchItem(
                    label: shortNames[i],
                    tooltip: s.glassPresets[i],
                    color: glassPresets[i],
                    selected: presetIndex == i,
                    onTap: () => appearance.update(accent: glassPresets[i]),
                  ),
                _CustomSwatchItem(
                  label: zh ? '自定义' : 'Custom',
                  tooltip: s.glassCustom,
                  selected: presetIndex < 0,
                  activeColor: appearance.accent,
                  onTap: () async {
                    final color = await _custom(context, appearance.accent);
                    if (context.mounted && color != null) {
                      appearance.update(accent: color);
                    }
                  },
                ),
              ];
              final scaled = MediaQuery.textScalerOf(context).scale(10.5);
              if (constraints.maxWidth >= 290 && scaled <= 13) {
                return Row(
                  children: [
                    for (final swatch in swatches) Expanded(child: swatch),
                  ],
                );
              }
              return Wrap(
                alignment: WrapAlignment.spaceBetween,
                spacing: 8,
                runSpacing: 10,
                children: swatches,
              );
            },
          ),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 14),
            child: Divider(
              height: 1,
              thickness: .5,
              color: colors.outlineVariant.withValues(alpha: .35),
            ),
          ),
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      s.glassMotion,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: colors.onSurface,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      zh
                          ? '柔光沿有机曲线超慢速漂移，联动主题色'
                          : 'Slow ambient lights following your accent',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 12),
              Switch.adaptive(
                value: appearance.animate,
                activeTrackColor: colors.primary,
                onChanged: (value) => appearance.update(animate: value),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Container(
            padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
            decoration: BoxDecoration(
              color: colors.primary.withValues(alpha: dark ? .12 : .07),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: colors.primary.withValues(alpha: dark ? .24 : .16),
                width: .7,
              ),
            ),
            child: Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 8,
              runSpacing: 6,
              children: [
                Text(
                  zh
                      ? '按钮、开关与底层光球同步联动'
                      : 'Buttons, switches and orbs update together',
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    color: colors.primary,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    zh ? '主按钮预览' : 'Preview',
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w600,
                      color: colors.onPrimary,
                    ),
                  ),
                ),
              ],
            ),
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
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (context) => StatefulBuilder(
        builder: (context, update) {
          final color = selected.toColor();
          return Padding(
            padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
            child: GlassSurface(
              radius: 28,
              blur: true,
              floating: true,
              prominent: true,
              child: SafeArea(
                top: false,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(20, 14, 20, 18),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Center(
                        child: Container(
                          width: 36,
                          height: 4,
                          decoration: BoxDecoration(
                            color: Theme.of(context)
                                .colorScheme
                                .onSurfaceVariant
                                .withValues(alpha: .32),
                            borderRadius: BorderRadius.circular(999),
                          ),
                        ),
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          Text(
                            s.glassCustom,
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                          const Spacer(),
                          Container(
                            width: 30,
                            height: 30,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: color,
                              border: Border.all(
                                color: Colors.white.withValues(alpha: .8),
                                width: 1.5,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      Text(s.glassHue),
                      Slider(
                        value: selected.hue,
                        max: 360,
                        activeColor: color,
                        onChanged: (v) =>
                            update(() => selected = selected.withHue(v)),
                      ),
                      Text(s.glassSaturation),
                      Slider(
                        value: selected.saturation,
                        activeColor: color,
                        onChanged: (v) =>
                            update(() => selected = selected.withSaturation(v)),
                      ),
                      Text(s.glassLightness),
                      Slider(
                        value: selected.lightness,
                        activeColor: color,
                        onChanged: (v) =>
                            update(() => selected = selected.withLightness(v)),
                      ),
                      const SizedBox(height: 8),
                      FilledButton(
                        style: FilledButton.styleFrom(
                          backgroundColor: color,
                          minimumSize: const Size.fromHeight(46),
                        ),
                        onPressed: () => Navigator.pop(context, color),
                        child: Text(s.glassDone),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

class _SwatchItem extends StatelessWidget {
  const _SwatchItem({
    required this.label,
    required this.tooltip,
    required this.color,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final String tooltip;
  final Color color;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 34,
              height: 34,
              padding: const EdgeInsets.all(2.5),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                border: Border.all(
                  color: selected ? colors.primary : Colors.transparent,
                  width: 1.8,
                ),
              ),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: color,
                ),
                child: selected
                    ? const Icon(
                        Icons.check_rounded,
                        size: 15,
                        color: Colors.white,
                      )
                    : null,
              ),
            ),
            const SizedBox(height: 5),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 10.5,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? colors.primary : colors.onSurfaceVariant,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CustomSwatchItem extends StatelessWidget {
  const _CustomSwatchItem({
    required this.label,
    required this.tooltip,
    required this.selected,
    required this.activeColor,
    required this.onTap,
  });

  final String label;
  final String tooltip;
  final bool selected;
  final Color activeColor;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 34,
              height: 34,
              padding: const EdgeInsets.all(2.5),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                border: Border.all(
                  color: selected ? activeColor : Colors.transparent,
                  width: 1.8,
                ),
              ),
              child: DecoratedBox(
                decoration: const BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: SweepGradient(
                    colors: [
                      Color(0xFF3B82F6),
                      Color(0xFF8B5CF6),
                      Color(0xFFEC4899),
                      Color(0xFFF59E0B),
                      Color(0xFF10B981),
                      Color(0xFF3B82F6),
                    ],
                  ),
                ),
                child: const Icon(
                  Icons.add_rounded,
                  size: 16,
                  color: Colors.white,
                ),
              ),
            ),
            const SizedBox(height: 5),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 10.5,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? colors.primary : colors.onSurfaceVariant,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
