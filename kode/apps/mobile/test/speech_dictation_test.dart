import 'dart:async';

import 'package:flutter/material.dart';
import 'package:speech_to_text/speech_to_text.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/sessions/session_detail_screen.dart';
import 'package:kode_mobile/src/ui/sessions/session_send_button.dart';
import 'package:kode_mobile/src/ui/sessions/speech_dictation.dart';
import 'package:kode_mobile/src/ui/theme.dart';

class _FakeSpeechEngine implements SpeechDictationEngine {
  List<String> availableLocales = const <String>['zh-CN', 'en-US'];
  SpeechDictationFailure? failOnStart;

  final startedLocales = <String>[];
  final startedHints = <List<String>>[];
  int stopCount = 0;
  int cancelCount = 0;

  ValueChanged<SpeechSegmentEvent>? _onSegment;
  ValueChanged<double>? _onSoundLevel;
  ValueChanged<SpeechDictationFailure>? _onFailure;
  VoidCallback? _onUnexpectedStop;

  @override
  Future<List<String>> locales() async => availableLocales;

  @override
  Future<void> start({
    required String localeId,
    required List<String> contextualStrings,
    required ValueChanged<SpeechSegmentEvent> onSegment,
    required ValueChanged<double> onSoundLevel,
    required ValueChanged<SpeechDictationFailure> onFailure,
    required VoidCallback onUnexpectedStop,
  }) async {
    if (failOnStart != null) throw failOnStart!;
    startedLocales.add(localeId);
    startedHints.add(contextualStrings);
    _onSegment = onSegment;
    _onSoundLevel = onSoundLevel;
    _onFailure = onFailure;
    _onUnexpectedStop = onUnexpectedStop;
  }

  void emitSegment(int segmentId, String text, {bool isFinal = false}) {
    _onSegment?.call(
      SpeechSegmentEvent(segmentId: segmentId, text: text, isFinal: isFinal),
    );
  }

  void emitSoundLevel(double level) => _onSoundLevel?.call(level);

  void emitFailure(String message, {bool permission = false}) {
    _onFailure?.call(
      SpeechDictationFailure(message: message, isPermissionError: permission),
    );
  }

  void emitUnexpectedStop() => _onUnexpectedStop?.call();

  @override
  Future<void> stop() async {
    stopCount++;
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    _onUnexpectedStop = null;
  }

  @override
  Future<void> cancel() async {
    cancelCount++;
    _onSegment = null;
    _onSoundLevel = null;
    _onFailure = null;
    _onUnexpectedStop = null;
  }

  @override
  void dispose() {}
}

class _StatusSpeech extends Fake implements SpeechToText {
  @override
  SpeechStatusListener? statusListener;
  @override
  SpeechErrorListener? errorListener;
  int starts = 0;
  @override
  bool get isListening => false;

  @override
  dynamic noSuchMethod(Invocation call) {
    if (call.memberName == #initialize) return Future.value(true);
    if (call.memberName == #listen) {
      starts++;
      return Future<void>.value();
    }
    if (call.memberName == #stop) return Future<void>.value();
    return super.noSuchMethod(call);
  }
}

class _FakeApiClient extends ApiClient {
  final sent = <String>[];

  _FakeApiClient()
    : super(
        Endpoint(
          serverUrl: 'http://127.0.0.1:47870',
          token: 'test-token',
          deviceId: 'test-device',
          deviceName: 'Test desktop',
        ),
      );

  @override
  Future<List<SessionDto>> listSessions() async => const [];

  @override
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async => const [];

  @override
  Future<InputDispatchReceipt> sendInputText(
    int id,
    String text, {
    String? mode,
  }) async {
    sent.add(text);
    return const InputDispatchReceipt(
      commandId: 'cmd-voice',
      status: 'dispatched',
    );
  }
}

void main() {
  testWidgets(
    'plugin continues after notListening without a final result, until stopped',
    (tester) async {
      final speech = _StatusSpeech();
      final engine = PluginSpeechEngine(speech: speech);
      await engine.start(
        localeId: 'zh-CN',
        contextualStrings: [],
        onSegment: (_) {},
        onSoundLevel: (_) {},
        onFailure: (_) => fail('unexpected failure'),
        onUnexpectedStop: () => fail('unexpected stop'),
      );
      for (var round = 0; round < 3; round++) {
        speech.statusListener!(SpeechToText.notListeningStatus);
        await tester.pump(const Duration(seconds: 3));
        expect(speech.starts, round + 2);
      }
      speech.statusListener!(SpeechToText.notListeningStatus);
      await engine.stop();
      await tester.pump(const Duration(seconds: 4));
      expect(speech.starts, 4);
      engine.dispose();
    },
  );

  group('SpeechDictationController', () {
    test(
      'preserves multi-segment dictation across pauses and out-of-order final punctuation',
      () async {
        final engine = _FakeSpeechEngine();
        var draft = '';
        final controller = SpeechDictationController(
          engine: engine,
          onTranscript: (text) => draft = text,
        );
        addTearDown(controller.dispose);

        await controller.start('');
        expect(controller.listening, isTrue);
        expect(engine.startedLocales, ['zh-CN']);

        // Segment 1 partial before 1.8s pause rollover.
        engine.emitSegment(1000, '先合入一下最新的Main');
        expect(draft, '先合入一下最新的Main');

        // Segment 2 starts immediately after pause while segment 1's final
        // punctuated callback arrives slightly later.
        engine.emitSegment(2000, '然后检查语音输入');
        expect(draft, '先合入一下最新的Main然后检查语音输入');

        engine.emitSegment(1000, '先合入一下最新的Main，', isFinal: true);
        expect(draft, '先合入一下最新的Main，然后检查语音输入');

        // Empty final teardown frame never wipes recognized segment text.
        engine.emitSegment(2000, '', isFinal: true);
        expect(draft, '先合入一下最新的Main，然后检查语音输入');

        // Segment 3 after a long thinking pause continues seamlessly.
        engine.emitSegment(3000, '还要确保展示最新内容。', isFinal: true);
        expect(draft, '先合入一下最新的Main，然后检查语音输入还要确保展示最新内容。');
      },
    );

    test(
      'preserves manual user edits mid-dictation and appends only new speech',
      () async {
        final engine = _FakeSpeechEngine();
        var draft = '';
        final controller = SpeechDictationController(
          engine: engine,
          onTranscript: (text) => draft = text,
        );
        addTearDown(controller.dispose);

        await controller.start('');
        engine.emitSegment(1000, '你和入一下最新的Main');
        expect(draft, '你和入一下最新的Main');

        // User fixes homophone in the composer without stopping voice input.
        draft = '你合入一下最新的Main';
        controller.onUserTextChanged(draft);

        // Recognizer extends the same segment with more words.
        engine.emitSegment(1000, '你和入一下最新的Main，然后跑一下测试');
        expect(draft, '你合入一下最新的Main，然后跑一下测试');

        // Subsequent segment also appends cleanly.
        engine.emitSegment(2000, '看看结果');
        expect(draft, '你合入一下最新的Main，然后跑一下测试看看结果');
      },
    );

    test('switches language live while keeping dictated transcript', () async {
      final engine = _FakeSpeechEngine();
      var draft = '';
      final controller = SpeechDictationController(
        engine: engine,
        onTranscript: (text) => draft = text,
      );
      addTearDown(controller.dispose);

      await controller.start('');
      engine.emitSegment(1000, '请检查这个模块：', isFinal: true);
      expect(draft, '请检查这个模块：');

      await controller.switchLanguage(draft);
      expect(controller.listening, isTrue);
      expect(engine.startedLocales, ['zh-CN', 'en-US']);

      engine.emitSegment(1000, 'check session detail screen');
      expect(draft, '请检查这个模块：check session detail screen');
    });
  });

  group('IosNativeSpeechEngine', () {
    test('bridges kode/speech method calls and segment callbacks', () async {
      TestWidgetsFlutterBinding.ensureInitialized();
      const channel = MethodChannel('kode/speech/test');
      MethodCall? lastCall;

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            lastCall = call;
            if (call.method == 'locales') {
              return <String>['en-US', 'zh-CN'];
            }
            if (call.method == 'start') {
              return <String, dynamic>{'ok': true};
            }
            return null;
          });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(channel, null);
      });

      final engine = IosNativeSpeechEngine(channel: channel);
      addTearDown(engine.dispose);

      expect(await engine.locales(), ['en-US', 'zh-CN']);

      final segments = <SpeechSegmentEvent>[];
      await engine.start(
        localeId: 'zh-CN',
        contextualStrings: const ['Kode', '合入'],
        onSegment: segments.add,
        onSoundLevel: (_) {},
        onFailure: (_) {},
        onUnexpectedStop: () {},
      );
      expect(lastCall?.method, 'start');
      expect((lastCall?.arguments as Map)['localeId'], 'zh-CN');

      final codec = const StandardMethodCodec();
      await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .handlePlatformMessage(
            channel.name,
            codec.encodeMethodCall(
              const MethodCall('onSegment', {
                'segmentId': 1000,
                'text': '测试原生连续语音识别',
                'isFinal': true,
              }),
            ),
            (_) {},
          );

      expect(segments, hasLength(1));
      expect(segments.single.text, '测试原生连续语音识别');
      expect(segments.single.isFinal, isTrue);
    });
  });

  group('SessionDetailScreen voice input UI', () {
    testWidgets(
      'dictation stops on inactive and covered routes without restarting',
      (tester) async {
        final engine = _FakeSpeechEngine();
        final events = StreamController<Envelope>();
        final container = ProviderContainer(
          overrides: [
            apiClientProvider.overrideWithValue(_FakeApiClient()),
            eventStreamProvider.overrideWith((ref) => events.stream),
            speechDictationEngineProvider.overrideWithValue(() => engine),
          ],
        );
        addTearDown(events.close);
        addTearDown(container.dispose);
        final navigator = GlobalKey<NavigatorState>();
        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              navigatorKey: navigator,
              theme: KillLaTheme.light(),
              home: const SessionDetailScreen(sessionId: 7),
            ),
          ),
        );
        await tester.pumpAndSettle();
        final voice = find.byKey(const ValueKey('session-composer-voice'));
        await tester.tap(voice);
        await tester.pumpAndSettle();
        expect(engine.startedLocales, hasLength(1));
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.inactive,
        );
        await tester.pump();
        expect(engine.stopCount, 1);
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
        await tester.pumpAndSettle();
        expect(engine.startedLocales, hasLength(1));
        await tester.tap(voice);
        await tester.pumpAndSettle();
        unawaited(
          navigator.currentState!.push(
            MaterialPageRoute<void>(
              builder: (_) => const Scaffold(body: Text('Covered')),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(engine.stopCount, 2);
        navigator.currentState!.pop();
        await tester.pumpAndSettle();
        expect(engine.startedLocales, hasLength(2));
      },
    );

    testWidgets(
      'auto-scrolls unfocused multi-line composer to keep latest dictated text visible',
      (tester) async {
        tester.view.physicalSize = const Size(390, 844);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        final api = _FakeApiClient();
        final engine = _FakeSpeechEngine();
        final events = StreamController<Envelope>();
        addTearDown(events.close);

        final container = ProviderContainer(
          overrides: [
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => events.stream),
            speechDictationEngineProvider.overrideWithValue(() => engine),
          ],
        );
        addTearDown(container.dispose);

        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              theme: KillLaTheme.light(),
              home: const SessionDetailScreen(sessionId: 7),
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Voice is available directly in the collapsed composer.
        expect(
          find.byKey(const ValueKey("session-composer-voice")),
          findsOneWidget,
        );
        await tester.tap(find.byKey(const ValueKey('session-composer-voice')));
        await tester.pumpAndSettle();

        final inputFinder = find.byKey(
          const ValueKey('session-composer-input'),
        );
        expect(
          tester.widget<TextField>(inputFinder).focusNode!.hasFocus,
          isFalse,
        );
        expect(
          find.byKey(const ValueKey('session-voice-rail')),
          findsOneWidget,
        );

        final middleBar = find.byKey(const ValueKey('voice-wave-bar-2'));
        expect(find.byKey(const ValueKey('voice-wave-bar-6')), findsOneWidget);
        final quietHeight = tester.getSize(middleBar).height;
        engine.emitSoundLevel(9);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 150));
        expect(tester.getSize(middleBar).height, greaterThan(quietHeight));
        await tester.pump(const Duration(seconds: 1));
        expect(find.text('00:01'), findsOneWidget);

        // Stream a long multi-segment paragraph that wraps past 6 lines.
        for (var i = 1; i <= 10; i++) {
          engine.emitSegment(
            i * 1000,
            '第$i段连续语音识别内容正在不断追加到输入框末尾确保不会断连而且始终展示最新一句话，',
            isFinal: true,
          );
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 32));
        }

        final scrollCtrl = tester
            .widget<TextField>(inputFinder)
            .scrollController!;
        expect(scrollCtrl.hasClients, isTrue);
        expect(scrollCtrl.position.maxScrollExtent, greaterThan(0));
        expect(
          scrollCtrl.offset,
          closeTo(scrollCtrl.position.maxScrollExtent, 1.0),
        );
        expect(
          tester.widget<TextField>(inputFinder).controller!.text,
          contains('第10段连续语音识别内容'),
        );

        // Stopping shrinks maxLines from 6 to 4 while keeping the tail visible.
        await tester.tap(find.byKey(const ValueKey('session-composer-voice')));
        await tester.pumpAndSettle();
        expect(find.text('Dictation ended'), findsOneWidget);
        expect(find.byKey(const ValueKey('voice-elapsed')), findsNothing);
        expect(
          scrollCtrl.offset,
          closeTo(scrollCtrl.position.maxScrollExtent, 1.0),
        );
      },
    );

    testWidgets(
      'supports live language toggle on voice rail, send commit, and permission settings action',
      (tester) async {
        final api = _FakeApiClient();
        final engine = _FakeSpeechEngine();
        final events = StreamController<Envelope>();
        addTearDown(events.close);

        var openSettingsCalls = 0;
        const appChannel = MethodChannel('kode/app');
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(appChannel, (call) async {
              if (call.method == 'openSettings') {
                openSettingsCalls++;
                return true;
              }
              return null;
            });
        addTearDown(() {
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
              .setMockMethodCallHandler(appChannel, null);
        });

        final container = ProviderContainer(
          overrides: [
            apiClientProvider.overrideWithValue(api),
            eventStreamProvider.overrideWith((ref) => events.stream),
            speechDictationEngineProvider.overrideWithValue(() => engine),
          ],
        );
        addTearDown(container.dispose);

        await tester.pumpWidget(
          UncontrolledProviderScope(
            container: container,
            child: MaterialApp(
              theme: KillLaTheme.light(),
              home: const SessionDetailScreen(sessionId: 7),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.byKey(const ValueKey('session-composer-input')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('session-composer-voice')));
        await tester.pumpAndSettle();

        engine.emitSegment(1000, '先合入最新的分支：', isFinal: true);
        await tester.pump();

        // Switch language directly from the voice rail without stopping.
        await tester.tap(
          find.byKey(const ValueKey('voice-rail-language-toggle')),
        );
        await tester.pumpAndSettle();
        expect(engine.startedLocales, ['zh-CN', 'en-US']);

        engine.emitSegment(1000, 'fix mobile voice input');
        await tester.pump();

        // Tapping Send stops dictation and dispatches the combined transcript.
        await tester.tap(find.byType(SessionSendButton));
        await tester.pumpAndSettle();
        expect(api.sent.map((entry) => entry.trimRight()).toList(), [
          '先合入最新的分支：fix mobile voice input',
        ]);

        // Simulate permission denial and verify the Settings shortcut.
        engine.failOnStart = const SpeechDictationFailure(
          message: 'Microphone or speech access is off. Enable it in Settings.',
          isPermissionError: true,
        );
        await tester.tap(find.byKey(const ValueKey('session-composer-input')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('session-composer-voice')));
        await tester.pumpAndSettle();

        expect(
          find.byKey(const ValueKey('voice-rail-open-settings')),
          findsOneWidget,
        );
        await tester.tap(
          find.byKey(const ValueKey('voice-rail-open-settings')),
        );
        await tester.pump();
        expect(openSettingsCalls, 1);
      },
    );
  });
}
