import 'dart:async';
import 'dart:collection';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:speech_to_text/speech_recognition_error.dart';
import 'package:speech_to_text/speech_recognition_result.dart';
import 'package:speech_to_text/speech_to_text.dart';

import 'speech_locale.dart';

/// Factory provider so widget tests can inject a deterministic speech engine
/// while production builds use the native continuous iOS engine or plugin
/// auto-restarting engine on Android.
final speechDictationEngineProvider =
    Provider<SpeechDictationEngine Function()>((ref) {
      return createDefaultSpeechDictationEngine;
    });

SpeechDictationEngine createDefaultSpeechDictationEngine() {
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS) {
    return IosNativeSpeechEngine(fallbackFactory: PluginSpeechEngine.new);
  }
  return PluginSpeechEngine();
}

@immutable
class SpeechSegmentEvent {
  final int segmentId;
  final String text;
  final bool isFinal;

  const SpeechSegmentEvent({
    required this.segmentId,
    required this.text,
    required this.isFinal,
  });
}

@immutable
class SpeechDictationFailure {
  final String message;
  final bool isPermissionError;

  const SpeechDictationFailure({
    required this.message,
    this.isPermissionError = false,
  });
}

abstract class SpeechDictationEngine {
  Future<List<String>> locales();

  Future<void> start({
    required String localeId,
    required List<String> contextualStrings,
    required ValueChanged<SpeechSegmentEvent> onSegment,
    required ValueChanged<double> onSoundLevel,
    required ValueChanged<SpeechDictationFailure> onFailure,
    required VoidCallback onUnexpectedStop,
  });

  Future<void> stop();

  Future<void> cancel();

  void dispose() {}
}

/// Coordinates continuous multi-segment speech dictation for a session
/// composer without disconnecting on pauses or task boundaries, while keeping
/// the composer draft editable at all times.
class SpeechDictationController extends ChangeNotifier {
  final SpeechDictationEngine engine;
  final ValueChanged<String> onTranscript;

  bool _listening = false;
  bool _starting = false;
  bool _disposed = false;
  String? _error;
  bool _permissionDenied = false;
  double _soundLevel = 0;
  String _latestSegmentText = '';
  SpeechInputLanguage _language;

  int _generation = 0;
  String _basePrefix = '';
  String _lastAppliedText = '';
  final SplayTreeMap<int, String> _segments = SplayTreeMap<int, String>();
  final Map<int, String> _rebaseCutoffs = <int, String>{};

  SpeechDictationController({
    required this.engine,
    required this.onTranscript,
    this._language = SpeechInputLanguage.mandarin,
  });

  bool get listening => _listening;
  bool get starting => _starting;
  String? get error => _error;
  bool get permissionDenied => _permissionDenied;
  double get soundLevel => _soundLevel;
  String get latestSegmentText => _latestSegmentText;
  SpeechInputLanguage get language => _language;

  void dismissError() {
    if (_error == null && !_permissionDenied) return;
    _error = null;
    _permissionDenied = false;
    _notify();
  }

  /// Synchronizes manual edits made by the user in the composer `TextField`.
  /// If the user edits text while dictation is running, their edit becomes the
  /// new prefix anchor so subsequent speech hypotheses append to it instead of
  /// overwriting what the user typed.
  void onUserTextChanged(String currentText) {
    if (!_listening || currentText == _lastAppliedText) return;
    _basePrefix = currentText;
    _lastAppliedText = currentText;
    _rebaseCutoffs.clear();
    for (final entry in _segments.entries) {
      if (entry.value.isNotEmpty) {
        _rebaseCutoffs[entry.key] = entry.value;
      }
    }
    _segments.clear();
  }

  Future<void> toggle(String currentText) async {
    if (_listening || _starting) {
      await stop();
      return;
    }
    await start(currentText);
  }

  Future<void> start(String currentText) async {
    if (_disposed || _starting || _listening) return;
    final runGen = ++_generation;
    _starting = true;
    _error = null;
    _permissionDenied = false;
    _soundLevel = 0;
    _latestSegmentText = '';
    _basePrefix = currentText.trimRight();
    _lastAppliedText = currentText;
    _segments.clear();
    _rebaseCutoffs.clear();
    _notify();

    try {
      final availableLocales = await engine.locales();
      if (_disposed || runGen != _generation) return;

      final localeId = resolveSpeechLocaleId(availableLocales, _language);
      if (localeId == null) {
        _starting = false;
        _listening = false;
        _error =
            '${_language.localeLabel} speech recognition is not available on this device.';
        _notify();
        return;
      }

      await engine.start(
        localeId: localeId,
        contextualStrings: speechContextualStrings(_language),
        onSegment: (event) => _handleSegment(runGen, event),
        onSoundLevel: (level) => _handleSoundLevel(runGen, level),
        onFailure: (failure) => _handleFailure(runGen, failure),
        onUnexpectedStop: () => _handleUnexpectedStop(runGen),
      );
      if (_disposed || runGen != _generation) return;
      _starting = false;
      _listening = true;
      _notify();
    } on SpeechDictationFailure catch (failure) {
      if (_disposed || runGen != _generation) return;
      _starting = false;
      _listening = false;
      _soundLevel = 0;
      _error = failure.message;
      _permissionDenied = failure.isPermissionError;
      _notify();
    } catch (_) {
      if (_disposed || runGen != _generation) return;
      _starting = false;
      _listening = false;
      _soundLevel = 0;
      _error = 'Could not start voice input. Tap to try again.';
      _notify();
    }
  }

  Future<void> stop() async {
    if (_disposed) return;
    final wasActive = _listening || _starting;
    if (!wasActive) return;
    _generation++;
    _starting = false;
    _listening = false;
    _soundLevel = 0;
    _latestSegmentText = '';
    _notify();
    if (wasActive) {
      try {
        await engine.stop();
      } catch (_) {}
    }
  }

  /// Switches between Mandarin and English. If dictation is currently active,
  /// commits the recognized transcript so far and seamlessly restarts the
  /// recognizer in the newly selected language.
  Future<SpeechInputLanguage> switchLanguage(String currentText) async {
    final next = _language.next;
    _language = next;
    _error = null;
    _permissionDenied = false;
    if (_listening || _starting) {
      _generation++;
      _starting = false;
      _listening = false;
      _soundLevel = 0;
      try {
        await engine.stop();
      } catch (_) {}
      await start(currentText);
    } else {
      _notify();
    }
    return next;
  }

  void _handleSegment(int runGen, SpeechSegmentEvent event) {
    if (_disposed || runGen != _generation) return;
    final cleaned = _effectiveSegmentText(event.segmentId, event.text);
    if (cleaned.isEmpty) {
      if (!_segments.containsKey(event.segmentId)) return;
      if (!event.isFinal) return;
      // Preserve non-empty hypothesis if the recognizer emits an empty final
      // frame while tearing down a segment.
      if ((_segments[event.segmentId] ?? '').isNotEmpty) return;
    } else {
      _segments[event.segmentId] = cleaned;
      _latestSegmentText = cleaned;
    }

    var composed = _basePrefix;
    for (final segment in _segments.values) {
      if (segment.isEmpty) continue;
      composed = joinSpeechSegments(composed, segment);
    }

    if (composed != _lastAppliedText) {
      _lastAppliedText = composed;
      onTranscript(composed);
    }
    _notify();
  }

  String _effectiveSegmentText(int segmentId, String rawText) {
    final trimmed = rawText.trim();
    if (trimmed.isEmpty) return '';
    final cutoff = _rebaseCutoffs[segmentId];
    if (cutoff == null || cutoff.isEmpty) return trimmed;
    if (trimmed == cutoff) return '';
    if (trimmed.startsWith(cutoff)) {
      return trimmed.substring(cutoff.length).trimLeft();
    }
    // Once the segment diverges into a fresh hypothesis, clear the cutoff.
    if (trimmed.length > cutoff.length + 2) {
      _rebaseCutoffs.remove(segmentId);
      return trimmed;
    }
    return '';
  }

  void _handleSoundLevel(int runGen, double level) {
    if (_disposed || runGen != _generation || !_listening) return;
    final clamped = level.clamp(0.0, 1.0);
    if ((clamped - _soundLevel).abs() < 0.04) return;
    _soundLevel = clamped;
    _notify();
  }

  void _handleFailure(int runGen, SpeechDictationFailure failure) {
    if (_disposed || runGen != _generation) return;
    _generation++;
    _starting = false;
    _listening = false;
    _soundLevel = 0;
    _error = failure.message;
    _permissionDenied = failure.isPermissionError;
    _notify();
  }

  void _handleUnexpectedStop(int runGen) {
    if (_disposed || runGen != _generation) return;
    _generation++;
    _starting = false;
    _listening = false;
    _soundLevel = 0;
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    if (_listening || _starting) {
      unawaited(engine.cancel());
    }
    engine.dispose();
    super.dispose();
  }
}

/// Native iOS continuous dictation engine backed by `Runner/SpeechBridge.swift`
/// over the `kode/speech` MethodChannel. Keeps `AVAudioEngine` active across
/// recognition task rollovers and biases `SFSpeechRecognizer` with technical
/// `contextualStrings`.
class IosNativeSpeechEngine implements SpeechDictationEngine {
  static const MethodChannel _defaultChannel = MethodChannel('kode/speech');

  final MethodChannel channel;
  final SpeechDictationEngine Function()? fallbackFactory;
  SpeechDictationEngine? _fallback;

  ValueChanged<SpeechSegmentEvent>? _onSegment;
  ValueChanged<double>? _onSoundLevel;
  ValueChanged<SpeechDictationFailure>? _onFailure;
  VoidCallback? _onUnexpectedStop;
  bool _handlerInstalled = false;

  IosNativeSpeechEngine({this.channel = _defaultChannel, this.fallbackFactory});

  void _ensureHandler() {
    if (_handlerInstalled) return;
    _handlerInstalled = true;
    channel.setMethodCallHandler(_handleCall);
  }

  Future<dynamic> _handleCall(MethodCall call) async {
    final args = call.arguments is Map
        ? Map<String, dynamic>.from(call.arguments as Map)
        : const <String, dynamic>{};
    switch (call.method) {
      case 'onSegment':
        final segmentId = (args['segmentId'] as num?)?.toInt() ?? 0;
        final text = (args['text'] as String?) ?? '';
        final isFinal = (args['isFinal'] as bool?) ?? false;
        _onSegment?.call(
          SpeechSegmentEvent(
            segmentId: segmentId,
            text: text,
            isFinal: isFinal,
          ),
        );
      case 'onSoundLevel':
        final level = (args['level'] as num?)?.toDouble() ?? 0.0;
        _onSoundLevel?.call(level);
      case 'onError':
        final code = (args['code'] as String?) ?? '';
        final message = (args['message'] as String?) ?? '';
        final isPermission =
            (args['permission'] as bool?) == true ||
            code.contains('permission') ||
            code.contains('not_authorized');
        _onFailure?.call(
          SpeechDictationFailure(
            message: isPermission
                ? 'Microphone or speech access is off. Enable it in Settings.'
                : (message.isNotEmpty
                      ? message
                      : 'Voice input stopped. Tap the microphone to try again.'),
            isPermissionError: isPermission,
          ),
        );
      case 'onStopped':
        _onUnexpectedStop?.call();
    }
  }

  @override
  Future<List<String>> locales() async {
    if (_fallback != null) return _fallback!.locales();
    _ensureHandler();
    try {
      final raw = await channel.invokeMethod<List<dynamic>>('locales');
      return (raw ?? const <dynamic>[])
          .whereType<String>()
          .where((id) => id.trim().isNotEmpty)
          .toList();
    } on MissingPluginException {
      if (fallbackFactory != null) {
        _fallback = fallbackFactory!();
        return _fallback!.locales();
      }
      rethrow;
    }
  }

  @override
  Future<void> start({
    required String localeId,
    required List<String> contextualStrings,
    required ValueChanged<SpeechSegmentEvent> onSegment,
    required ValueChanged<double> onSoundLevel,
    required ValueChanged<SpeechDictationFailure> onFailure,
    required VoidCallback onUnexpectedStop,
  }) async {
    if (_fallback != null) {
      return _fallback!.start(
        localeId: localeId,
        contextualStrings: contextualStrings,
        onSegment: onSegment,
        onSoundLevel: onSoundLevel,
        onFailure: onFailure,
        onUnexpectedStop: onUnexpectedStop,
      );
    }
    _ensureHandler();
    _onSegment = onSegment;
    _onSoundLevel = onSoundLevel;
    _onFailure = onFailure;
    _onUnexpectedStop = onUnexpectedStop;

    try {
      final raw = await channel.invokeMethod<Map<dynamic, dynamic>>('start', {
        'localeId': localeId,
        'contextualStrings': contextualStrings,
      });
      final map = raw == null
          ? const <String, dynamic>{}
          : Map<String, dynamic>.from(raw);
      if (map['ok'] == true) return;
      final errorCode = (map['errorCode'] as String?) ?? '';
      final isPermission =
          errorCode == 'permission_denied' ||
          errorCode.contains('not_authorized');
      if (isPermission) {
        throw const SpeechDictationFailure(
          message: 'Microphone or speech access is off. Enable it in Settings.',
          isPermissionError: true,
        );
      }
      if (errorCode == 'unavailable') {
        throw const SpeechDictationFailure(
          message: 'Speech recognition is not available on this device.',
        );
      }
      throw SpeechDictationFailure(
        message:
            (map['message'] as String?) ??
            'Could not start voice input. Tap to try again.',
      );
    } on MissingPluginException {
      if (fallbackFactory != null) {
        _fallback = fallbackFactory!();
        return _fallback!.start(
          localeId: localeId,
          contextualStrings: contextualStrings,
          onSegment: onSegment,
          onSoundLevel: onSoundLevel,
          onFailure: onFailure,
          onUnexpectedStop: onUnexpectedStop,
        );
      }
      rethrow;
    }
  }

  @override
  Future<void> stop() async {
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    _onUnexpectedStop = null;
    if (_fallback != null) {
      await _fallback!.stop();
      return;
    }
    try {
      await channel.invokeMethod<void>('stop');
    } on MissingPluginException {
      // Ignore when native channel is absent.
    }
  }

  @override
  Future<void> cancel() async {
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    _onUnexpectedStop = null;
    if (_fallback != null) {
      await _fallback!.cancel();
      return;
    }
    try {
      await channel.invokeMethod<void>('cancel');
    } on MissingPluginException {
      // Ignore when native channel is absent.
    }
  }

  @override
  void dispose() {
    _fallback?.dispose();
    if (_handlerInstalled) {
      channel.setMethodCallHandler(null);
      _handlerInstalled = false;
    }
  }
}

/// Cross-platform `speech_to_text` continuous dictation engine used on Android
/// (and non-iOS fallbacks). Automatically chains recognition sessions across
/// silence timeouts and platform duration caps until explicitly stopped.
class PluginSpeechEngine implements SpeechDictationEngine {
  final SpeechToText _speech;
  final Duration restartDelay;

  bool _initialized = false;
  bool _available = false;
  bool _active = false;
  bool _restarting = false;
  String? _localeId;

  int _majorSegmentId = 0;
  int _subSegmentIndex = 0;
  String _lastSegmentWords = '';
  int _consecutiveEmptyFailures = 0;
  Timer? _restartTimer;
  Timer? _finalGraceTimer;
  int _run = 0;

  ValueChanged<SpeechSegmentEvent>? _onSegment;
  ValueChanged<double>? _onSoundLevel;
  ValueChanged<SpeechDictationFailure>? _onFailure;

  PluginSpeechEngine({
    SpeechToText? speech,
    this.restartDelay = const Duration(milliseconds: 180),
  }) : _speech = speech ?? SpeechToText();

  int get _currentSegmentKey => _majorSegmentId * 1000 + _subSegmentIndex;

  Future<bool> _ensureInitialized() async {
    if (_initialized) return _available;
    _available = await _speech.initialize(
      onStatus: _handleStatus,
      onError: _handleError,
    );
    _initialized = true;
    return _available;
  }

  @override
  Future<List<String>> locales() async {
    final ok = await _ensureInitialized();
    if (!ok) return const <String>[];
    final list = await _speech.locales();
    return list.map((locale) => locale.localeId).toList();
  }

  @override
  Future<void> start({
    required String localeId,
    required List<String> contextualStrings,
    required ValueChanged<SpeechSegmentEvent> onSegment,
    required ValueChanged<double> onSoundLevel,
    required ValueChanged<SpeechDictationFailure> onFailure,
    required VoidCallback onUnexpectedStop,
  }) async {
    final run = ++_run;
    final ok = await _ensureInitialized();
    if (run != _run) return;
    if (!ok) {
      throw const SpeechDictationFailure(
        message: 'Microphone or speech access is off. Enable it in Settings.',
        isPermissionError: true,
      );
    }
    _restartTimer?.cancel();
    // The plugin singleton only installs listeners on its first initialize.
    _speech.statusListener = _handleStatus;
    _speech.errorListener = _handleError;
    _localeId = localeId;
    _onSegment = onSegment;
    _onSoundLevel = onSoundLevel;
    _onFailure = onFailure;
    _active = true;
    _restarting = false;
    _consecutiveEmptyFailures = 0;
    await _startNextSegment();
  }

  Future<void> _startNextSegment() async {
    if (!_active || _localeId == null) return;
    _finalGraceTimer?.cancel();
    _finalGraceTimer = null;
    _restarting = false;
    final run = _run;
    _majorSegmentId++;
    final segment = _majorSegmentId;
    _subSegmentIndex = 0;
    _lastSegmentWords = '';
    try {
      await _speech.listen(
        onResult: (result) {
          if (run == _run && segment == _majorSegmentId) _handleResult(result);
        },
        onSoundLevelChange: _handleSoundLevel,
        listenOptions: SpeechListenOptions(
          listenMode: ListenMode.dictation,
          localeId: _localeId,
          partialResults: true,
          cancelOnError: false,
          autoPunctuation: true,
          onDevice: false,
          pauseFor: const Duration(seconds: 25),
          listenFor: const Duration(seconds: 55),
        ),
      );
    } catch (_) {
      if (!_active || run != _run || segment != _majorSegmentId) return;
      _consecutiveEmptyFailures++;
      if (_consecutiveEmptyFailures >= 4) {
        _active = false;
        _onFailure?.call(
          const SpeechDictationFailure(
            message: 'Voice input stopped. Tap the microphone to try again.',
          ),
        );
        return;
      }
      _scheduleRestart();
    }
  }

  void _handleResult(SpeechRecognitionResult result) {
    if (!_active) return;
    final words = result.recognizedWords.trim();
    if (words.isEmpty) return;

    // Guard against sudden intra-session transcript resets after a pause.
    if (_lastSegmentWords.runes.length >= 6 &&
        words.runes.length <= 2 &&
        !_sharesPrefix(_lastSegmentWords, words)) {
      _onSegment?.call(
        SpeechSegmentEvent(
          segmentId: _currentSegmentKey,
          text: _lastSegmentWords,
          isFinal: true,
        ),
      );
      _subSegmentIndex++;
      _lastSegmentWords = '';
    }

    _consecutiveEmptyFailures = 0;
    _lastSegmentWords = words;
    _onSegment?.call(
      SpeechSegmentEvent(
        segmentId: _currentSegmentKey,
        text: words,
        isFinal: result.finalResult,
      ),
    );

    if (result.finalResult && _active) {
      _scheduleRestart();
    }
  }

  void _handleSoundLevel(double level) {
    if (!_active) return;
    // Normalize Android RMS / iOS dB range into 0.0..1.0.
    final normalized = level < 0
        ? ((level + 50.0) / 50.0).clamp(0.0, 1.0)
        : (level / 12.0).clamp(0.0, 1.0);
    _onSoundLevel?.call(normalized);
  }

  void _handleStatus(String status) {
    if (!_active) return;
    if (status == SpeechToText.notListeningStatus) {
      // Some services never send done after the last partial. Give the
      // plugin time to deliver its final correction before rolling over.
      _finalGraceTimer ??= Timer(const Duration(milliseconds: 2200), () {
        _finalGraceTimer = null;
        _scheduleRestart();
      });
    }
    if (status == SpeechToText.doneStatus) {
      if (_lastSegmentWords.isNotEmpty) {
        _onSegment?.call(
          SpeechSegmentEvent(
            segmentId: _currentSegmentKey,
            text: _lastSegmentWords,
            isFinal: true,
          ),
        );
      }
      _scheduleRestart();
    }
  }

  void _handleError(SpeechRecognitionError error) {
    if (!_active) return;
    final msg = error.errorMsg.toLowerCase();
    final isPermission =
        msg.contains('permission') ||
        msg.contains('not_authorized') ||
        msg.contains('recognizer_disabled') ||
        msg.contains('insufficient_permissions');
    if (isPermission) {
      _active = false;
      _restartTimer?.cancel();
      _onFailure?.call(
        const SpeechDictationFailure(
          message: 'Microphone or speech access is off. Enable it in Settings.',
          isPermissionError: true,
        ),
      );
      return;
    }

    final isSilenceOrRecoverable =
        msg.contains('no_match') ||
        msg.contains('speech_timeout') ||
        msg.contains('retry') ||
        msg.contains('busy') ||
        msg.contains('client') ||
        msg.contains('network_timeout') ||
        msg.contains('interrupted') ||
        msg.contains('invalidated');

    if (isSilenceOrRecoverable) {
      if (msg.contains('no_match') ||
          msg.contains('speech_timeout') ||
          msg.contains('busy')) {
        // User is simply pausing to think; keep listening indefinitely.
        _scheduleRestart(
          delay: msg.contains('busy')
              ? const Duration(seconds: 1)
              : restartDelay,
        );
        return;
      }
      _consecutiveEmptyFailures++;
      if (_consecutiveEmptyFailures < 5) {
        _scheduleRestart(
          delay: Duration(
            milliseconds:
                restartDelay.inMilliseconds *
                math.min(_consecutiveEmptyFailures, 4),
          ),
        );
        return;
      }
    }

    _active = false;
    _restartTimer?.cancel();
    _onFailure?.call(
      const SpeechDictationFailure(
        message: 'Voice input stopped. Tap the microphone to try again.',
      ),
    );
  }

  void _scheduleRestart({Duration? delay}) {
    _finalGraceTimer?.cancel();
    _finalGraceTimer = null;
    if (!_active || _restarting) return;
    final run = _run;
    _restarting = true;
    _restartTimer?.cancel();
    _restartTimer = Timer(delay ?? restartDelay, () async {
      if (!_active) {
        _restarting = false;
        return;
      }
      if (_speech.isListening) {
        try {
          await _speech.stop();
        } catch (_) {}
      }
      if (run == _run && _active) await _startNextSegment();
    });
  }

  @override
  Future<void> stop() async {
    _run++;
    _finalGraceTimer?.cancel();
    _finalGraceTimer = null;
    _active = false;
    _restarting = false;
    _restartTimer?.cancel();
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    if (_initialized) {
      await _speech.stop();
    }
  }

  @override
  Future<void> cancel() async {
    _run++;
    _finalGraceTimer?.cancel();
    _finalGraceTimer = null;
    _active = false;
    _restarting = false;
    _restartTimer?.cancel();
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    if (_initialized) {
      await _speech.cancel();
    }
  }

  @override
  void dispose() {
    _run++;
    _finalGraceTimer?.cancel();
    _active = false;
    _restartTimer?.cancel();
  }
}

bool _sharesPrefix(String a, String b) {
  final aRunes = a.runes.toList(growable: false);
  final bRunes = b.runes.toList(growable: false);
  final checkLen = math.min(2, math.min(aRunes.length, bRunes.length));
  if (checkLen == 0) return false;
  for (var i = 0; i < checkLen; i++) {
    if (aRunes[i] != bRunes[i]) return false;
  }
  return true;
}
