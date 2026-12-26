import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'sessions/speech_locale.dart';

const glassPresets = [
  Color(0xFF3B66F5),
  Color(0xFF404753),
  Color(0xFF536E80),
  Color(0xFF6750C9),
  Color(0xFF986000),
  Color(0xFFBC4659),
];

class GlassAppearance extends ChangeNotifier {
  ThemeMode mode = ThemeMode.system;
  Color accent = glassPresets.first;
  bool animate = true;
  SpeechInputLanguage speech = SpeechInputLanguage.mandarin;
  SharedPreferences? _preferences;

  Color get darkAccent => accent == glassPresets.first
      ? const Color(0xFF8AB4F8)
      : HSLColor.fromColor(accent).withLightness(.74).toColor();

  List<Color> get orbPalette {
    final hsl = HSLColor.fromColor(accent);
    return [
      for (final shift in [-26, 0, 27])
        hsl.withHue((hsl.hue + shift) % 360).withLightness(.66).toColor(),
    ];
  }

  Future<void> load() async {
    final preferences = await SharedPreferences.getInstance();
    if (_disposed) return;
    _preferences = preferences;
    final index = preferences.getInt('glass.mode') ?? 0;
    mode = ThemeMode.values[index.clamp(0, ThemeMode.values.length - 1)];
    accent = Color(
      preferences.getInt('glass.accent') ?? glassPresets.first.toARGB32(),
    );
    animate = preferences.getBool('glass.animate') ?? true;
    speech = preferences.getString('speech.language') == 'en'
        ? SpeechInputLanguage.english
        : SpeechInputLanguage.mandarin;
    notifyListeners();
  }

  Future<void> update({
    ThemeMode? mode,
    Color? accent,
    bool? animate,
    SpeechInputLanguage? speech,
  }) async {
    this.mode = mode ?? this.mode;
    this.accent = accent ?? this.accent;
    this.animate = animate ?? this.animate;
    this.speech = speech ?? this.speech;
    notifyListeners();
    final preferences = _preferences ?? await SharedPreferences.getInstance();
    if (mode != null) await preferences.setInt('glass.mode', mode.index);
    if (accent != null) {
      await preferences.setInt('glass.accent', accent.toARGB32());
    }
    if (animate != null) await preferences.setBool('glass.animate', animate);
    if (speech != null) {
      await preferences.setString('speech.language', speech.languageCode);
    }
  }

  bool _disposed = false;
  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

final appearanceProvider = ChangeNotifierProvider<GlassAppearance>((ref) {
  return GlassAppearance()..load();
});

class GlassMotion extends InheritedWidget {
  const GlassMotion({
    super.key,
    required this.enabled,
    required this.palette,
    required super.child,
  });

  final bool enabled;
  final List<Color> palette;

  static GlassMotion? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<GlassMotion>();

  @override
  bool updateShouldNotify(GlassMotion oldWidget) =>
      enabled != oldWidget.enabled || palette != oldWidget.palette;
}
