import AVFoundation
import Flutter
import Foundation
import Speech

/// Continuous speech-to-text bridge for the iPhone session composer (`kode/speech`).
///
/// Why this lives natively instead of relying on `speech_to_text`:
/// 1. Keeps a single `AVAudioEngine` input tap running across recognition task
///    rollovers so pauses (>3s) and Apple's ~60s per-task limit never drop
///    audio frames or disconnect dictation until the user explicitly stops.
/// 2. Configures `AVAudioSession` in `.record` / `.measurement` mode for
///    wideband 48 kHz microphone capture without Bluetooth HFP narrowband
///    degradation or 47 Hz MethodChannel sound-level spam.
/// 3. Passes technical/Kode `contextualStrings` and `addsPunctuation` to each
///    `SFSpeechAudioBufferRecognitionRequest`.
final class SpeechBridge: NSObject {
  private let channel: FlutterMethodChannel
  private let audioSession = AVAudioSession.sharedInstance()
  private let requestLock = NSLock()

  private var audioEngine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var activeLocaleId: String?
  private var contextualStrings: [String] = []

  private var savedCategory: AVAudioSession.Category?
  private var savedMode: AVAudioSession.Mode?
  private var savedOptions: AVAudioSession.CategoryOptions?

  private var sessionActive = false
  private var sessionGeneration = 0
  private var majorSegmentId = 0
  private var activeSegmentMajorId = 0

  private var currentRequest: SFSpeechAudioBufferRecognitionRequest?
  private var currentTask: SFSpeechRecognitionTask?
  private var retiringTasks: [Int: (SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionTask)] = [:]
  private var segmentStates: [Int: SegmentState] = [:]

  private var maxDurationTimer: DispatchSourceTimer?
  private var pauseRolloverTimer: DispatchSourceTimer?
  private var retryWorkItem: DispatchWorkItem?

  private var consecutiveImmediateFailures = 0
  private var lastSoundEmitTimestamp: CFAbsoluteTime = 0
  private var interruptionObserver: NSObjectProtocol?

  private let maxSegmentDuration: TimeInterval = 46.0
  private let pauseRolloverDelay: TimeInterval = 1.8

  private struct SegmentState {
    var subIndex: Int = 0
    var lastText: String = ""
    var startedAt: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()
    var finalized: Bool = false

    func segmentKey(for majorId: Int) -> Int {
      return majorId * 1000 + subIndex
    }
  }

  init(messenger: FlutterBinaryMessenger) {
    channel = FlutterMethodChannel(name: "kode/speech", binaryMessenger: messenger)
    super.init()
    channel.setMethodCallHandler { [weak self] call, result in
      self?.handle(call: call, result: result)
    }
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: audioSession,
      queue: .main
    ) { [weak self] notification in
      self?.handleAudioInterruption(notification)
    }
  }

  deinit {
    if let observer = interruptionObserver {
      NotificationCenter.default.removeObserver(observer)
    }
    teardownSession(cancelTasks: true)
  }

  private func handle(call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "locales":
      DispatchQueue.main.async {
        result(self.availableLocaleIdentifiers())
      }
    case "start":
      guard let args = call.arguments as? [String: Any],
        let localeId = args["localeId"] as? String,
        !localeId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else {
        result([
          "ok": false,
          "errorCode": "invalid_args",
          "message": "Missing localeId for speech recognition.",
        ])
        return
      }
      let hints = (args["contextualStrings"] as? [String]) ?? []
      startContinuousDictation(localeId: localeId, contextualStrings: hints, result: result)
    case "stop":
      DispatchQueue.main.async {
        self.teardownSession(cancelTasks: false)
        result(nil)
      }
    case "cancel":
      DispatchQueue.main.async {
        self.teardownSession(cancelTasks: true)
        result(nil)
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func availableLocaleIdentifiers() -> [String] {
    let supported = SFSpeechRecognizer.supportedLocales()
    var ordered: [String] = []
    var seen = Set<String>()

    for preferred in Locale.preferredLanguages {
      if supported.contains(where: { $0.identifier == preferred }), seen.insert(preferred).inserted {
        ordered.append(preferred)
      }
    }
    for locale in supported.sorted(by: { $0.identifier < $1.identifier }) {
      if seen.insert(locale.identifier).inserted {
        ordered.append(locale.identifier)
      }
    }
    return ordered
  }

  private func startContinuousDictation(
    localeId: String,
    contextualStrings: [String],
    result: @escaping FlutterResult
  ) {
    ensurePermissions { [weak self] granted in
      DispatchQueue.main.async {
        guard let self else { return }
        guard granted else {
          result([
            "ok": false,
            "errorCode": "permission_denied",
          ])
          return
        }
        self.beginAuthorizedSession(
          localeId: localeId,
          contextualStrings: contextualStrings,
          result: result
        )
      }
    }
  }

  private func ensurePermissions(completion: @escaping (Bool) -> Void) {
    let speechStatus = SFSpeechRecognizer.authorizationStatus()
    switch speechStatus {
    case .authorized:
      requestMicrophonePermission(completion: completion)
    case .notDetermined:
      SFSpeechRecognizer.requestAuthorization { status in
        guard status == .authorized else {
          completion(false)
          return
        }
        self.requestMicrophonePermission(completion: completion)
      }
    case .denied, .restricted:
      completion(false)
    @unknown default:
      completion(false)
    }
  }

  private func requestMicrophonePermission(completion: @escaping (Bool) -> Void) {
    if #available(iOS 17.0, *) {
      switch AVAudioApplication.shared.recordPermission {
      case .granted:
        completion(true)
      case .undetermined:
        AVAudioApplication.requestRecordPermission { granted in
          completion(granted)
        }
      case .denied:
        completion(false)
      @unknown default:
        completion(false)
      }
    } else {
      switch audioSession.recordPermission {
      case .granted:
        completion(true)
      case .undetermined:
        audioSession.requestRecordPermission { granted in
          completion(granted)
        }
      case .denied:
        completion(false)
      @unknown default:
        completion(false)
      }
    }
  }

  private func beginAuthorizedSession(
    localeId: String,
    contextualStrings: [String],
    result: @escaping FlutterResult
  ) {
    teardownSession(cancelTasks: true)

    let targetLocale = Locale(identifier: localeId)
    guard let speechRecognizer = SFSpeechRecognizer(locale: targetLocale) else {
      result([
        "ok": false,
        "errorCode": "unavailable",
      ])
      return
    }

    recognizer = speechRecognizer
    activeLocaleId = localeId
    self.contextualStrings = contextualStrings
    sessionGeneration += 1
    sessionActive = true
    majorSegmentId = 0
    activeSegmentMajorId = 0
    consecutiveImmediateFailures = 0
    segmentStates.removeAll()

    do {
      try configureAudioSessionAndEngine()
      startNextRecognitionSegment(generation: sessionGeneration)
      result(["ok": true])
    } catch {
      teardownSession(cancelTasks: true)
      result([
        "ok": false,
        "errorCode": "audio_engine_failed",
        "message": "Could not access microphone audio. Tap to try again.",
      ])
    }
  }

  private func configureAudioSessionAndEngine() throws {
    savedCategory = audioSession.category
    savedMode = audioSession.mode
    savedOptions = audioSession.categoryOptions

    do {
      try audioSession.setCategory(.record, mode: .measurement, options: [.duckOthers])
    } catch {
      try audioSession.setCategory(
        .playAndRecord,
        mode: .measurement,
        options: [.defaultToSpeaker, .duckOthers]
      )
    }
    try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else {
      throw NSError(
        domain: "KodeSpeechBridge",
        code: -1,
        userInfo: [NSLocalizedDescriptionKey: "Microphone input format unavailable"]
      )
    }

    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      self?.processAudioBuffer(buffer)
    }

    engine.prepare()
    try engine.start()
    audioEngine = engine
  }

  private func processAudioBuffer(_ buffer: AVAudioPCMBuffer) {
    requestLock.lock()
    let activeReq = currentRequest
    requestLock.unlock()
    activeReq?.append(buffer)

    let now = CFAbsoluteTimeGetCurrent()
    guard now - lastSoundEmitTimestamp >= 0.14 else { return }
    lastSoundEmitTimestamp = now

    guard let channelData = buffer.floatChannelData else { return }
    let frameCount = Int(buffer.frameLength)
    guard frameCount > 0 else { return }

    let samples = channelData[0]
    var sumSquares: Float = 0
    for i in 0..<frameCount {
      let s = samples[i]
      sumSquares += s * s
    }
    let rms = sqrt(sumSquares / Float(frameCount))
    let db = rms > 0.000_01 ? (20.0 * log10(rms)) : -60.0
    let normalized = Double(max(0.0, min(1.0, (db + 50.0) / 45.0)))

    DispatchQueue.main.async { [weak self] in
      guard let self, self.sessionActive else { return }
      self.channel.invokeMethod("onSoundLevel", arguments: ["level": normalized])
    }
  }

  private func startNextRecognitionSegment(generation: Int) {
    guard sessionActive, generation == sessionGeneration, let speechRecognizer = recognizer else {
      return
    }

    cancelRolloverTimers()
    retryWorkItem?.cancel()
    retryWorkItem = nil

    // Retire the previous active segment cleanly so any trailing punctuation
    // update can still arrive while new audio immediately flows into the new
    // request.
    let prevMajorId = activeSegmentMajorId
    let prevTask = currentTask
    requestLock.lock()
    let prevRequest = currentRequest
    let newRequest = SFSpeechAudioBufferRecognitionRequest()
    newRequest.shouldReportPartialResults = true
    newRequest.requiresOnDeviceRecognition = false
    newRequest.taskHint = .dictation
    if #available(iOS 16.0, *) {
      newRequest.addsPunctuation = true
    }
    if !contextualStrings.isEmpty {
      newRequest.contextualStrings = contextualStrings
    }
    currentRequest = newRequest
    requestLock.unlock()

    if prevMajorId > 0, let prevRequest, let prevTask {
      prevRequest.endAudio()
      prevTask.finish()
      retiringTasks[prevMajorId] = (prevRequest, prevTask)
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
        guard let self, let retired = self.retiringTasks.removeValue(forKey: prevMajorId) else {
          return
        }
        retired.1.cancel()
      }
    }

    majorSegmentId += 1
    let segmentMajor = majorSegmentId
    activeSegmentMajorId = segmentMajor
    segmentStates[segmentMajor] = SegmentState()

    let task = speechRecognizer.recognitionTask(with: newRequest) { [weak self] result, error in
      DispatchQueue.main.async {
        self?.handleRecognitionCallback(
          generation: generation,
          majorId: segmentMajor,
          result: result,
          error: error
        )
      }
    }
    currentTask = task
    scheduleMaxDurationRollover(generation: generation, majorId: segmentMajor)
  }

  private func handleRecognitionCallback(
    generation: Int,
    majorId: Int,
    result: SFSpeechRecognitionResult?,
    error: Error?
  ) {
    guard sessionActive, generation == sessionGeneration else { return }
    guard var state = segmentStates[majorId], !state.finalized else { return }

    let isActiveSegment = (majorId == activeSegmentMajorId)

    if let result {
      let rawText = result.bestTranscription.formattedString
      let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)

      var hitUtteranceBoundary = result.isFinal
      if #available(iOS 14.0, *), result.speechRecognitionMetadata != nil {
        hitUtteranceBoundary = true
      }

      if !trimmed.isEmpty {
        consecutiveImmediateFailures = 0

        // Guard against iOS 17/18+ silent mid-task reset after a short breath
        // pause where `formattedString` restarts with only the new words.
        if state.lastText.count >= 6,
          trimmed.count <= 2,
          !sharesLeadingCharacters(state.lastText, trimmed)
        {
          let lockedKey = state.segmentKey(for: majorId)
          emitSegment(segmentId: lockedKey, text: state.lastText, isFinal: true)
          state.subIndex += 1
          state.lastText = ""
        }

        let changed = (trimmed != state.lastText)
        state.lastText = trimmed
        let currentKey = state.segmentKey(for: majorId)
        emitSegment(segmentId: currentKey, text: trimmed, isFinal: hitUtteranceBoundary)

        if isActiveSegment && !hitUtteranceBoundary && changed {
          schedulePauseRollover(generation: generation, majorId: majorId)
        }
      }

      if hitUtteranceBoundary {
        state.finalized = true
        segmentStates[majorId] = state
        retiringTasks.removeValue(forKey: majorId)
        if isActiveSegment {
          startNextRecognitionSegment(generation: generation)
        }
        return
      }

      segmentStates[majorId] = state
    }

    if let nsError = error as NSError? {
      state.finalized = true
      if !state.lastText.isEmpty {
        emitSegment(
          segmentId: state.segmentKey(for: majorId),
          text: state.lastText,
          isFinal: true
        )
      }
      segmentStates[majorId] = state
      retiringTasks.removeValue(forKey: majorId)

      guard isActiveSegment else { return }
      handleSegmentError(generation: generation, state: state, error: nsError)
    }
  }

  private func handleSegmentError(
    generation: Int,
    state: SegmentState,
    error: NSError
  ) {
    guard sessionActive, generation == sessionGeneration else { return }

    let code = error.code
    // Fatal authorization / disabled errors must surface immediately.
    if code == 1700 || code == 201 {
      teardownSession(cancelTasks: true)
      channel.invokeMethod(
        "onError",
        arguments: [
          "code": "permission_denied",
          "permission": true,
          "message": "Microphone or speech access is off. Enable it in Settings.",
        ]
      )
      return
    }

    // Silence / no-match (1110), cancellation during rollover (301/216), and
    // transient recognizer reloads (203, 1101, 1107) are normal during long
    // continuous dictation.
    let elapsed = CFAbsoluteTimeGetCurrent() - state.startedAt
    let isSilenceNoMatch = (code == 1110)

    if isSilenceNoMatch || !state.lastText.isEmpty || elapsed >= 1.0 {
      consecutiveImmediateFailures = 0
      startNextRecognitionSegment(generation: generation)
      return
    }

    consecutiveImmediateFailures += 1
    if consecutiveImmediateFailures >= 6 {
      teardownSession(cancelTasks: true)
      channel.invokeMethod(
        "onError",
        arguments: [
          "code": "recognizer_failed_\(code)",
          "permission": false,
          "message": "Voice input stopped. Tap the microphone to try again.",
        ]
      )
      return
    }

    let delay = min(0.25 * Double(consecutiveImmediateFailures), 1.0)
    let work = DispatchWorkItem { [weak self] in
      self?.startNextRecognitionSegment(generation: generation)
    }
    retryWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func scheduleMaxDurationRollover(generation: Int, majorId: Int) {
    maxDurationTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + maxSegmentDuration)
    timer.setEventHandler { [weak self] in
      guard let self,
        self.sessionActive,
        generation == self.sessionGeneration,
        majorId == self.activeSegmentMajorId
      else { return }
      self.startNextRecognitionSegment(generation: generation)
    }
    maxDurationTimer = timer
    timer.resume()
  }

  private func schedulePauseRollover(generation: Int, majorId: Int) {
    pauseRolloverTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + pauseRolloverDelay)
    timer.setEventHandler { [weak self] in
      guard let self,
        self.sessionActive,
        generation == self.sessionGeneration,
        majorId == self.activeSegmentMajorId
      else { return }
      self.startNextRecognitionSegment(generation: generation)
    }
    pauseRolloverTimer = timer
    timer.resume()
  }

  private func cancelRolloverTimers() {
    maxDurationTimer?.cancel()
    maxDurationTimer = nil
    pauseRolloverTimer?.cancel()
    pauseRolloverTimer = nil
  }

  private func emitSegment(segmentId: Int, text: String, isFinal: Bool) {
    channel.invokeMethod(
      "onSegment",
      arguments: [
        "segmentId": segmentId,
        "text": text,
        "isFinal": isFinal,
      ]
    )
  }

  private func handleAudioInterruption(_ notification: Notification) {
    guard sessionActive,
      let info = notification.userInfo,
      let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: rawType)
    else { return }

    if type == .began {
      teardownSession(cancelTasks: false)
      channel.invokeMethod("onStopped", arguments: ["reason": "interrupted"])
    }
  }

  private func teardownSession(cancelTasks: Bool) {
    sessionActive = false
    sessionGeneration += 1
    cancelRolloverTimers()
    retryWorkItem?.cancel()
    retryWorkItem = nil

    requestLock.lock()
    let activeReq = currentRequest
    currentRequest = nil
    requestLock.unlock()

    if cancelTasks {
      activeReq?.endAudio()
      currentTask?.cancel()
      for (_, pair) in retiringTasks {
        pair.0.endAudio()
        pair.1.cancel()
      }
    } else {
      activeReq?.endAudio()
      currentTask?.finish()
      for (_, pair) in retiringTasks {
        pair.0.endAudio()
        pair.1.finish()
      }
    }
    currentTask = nil
    retiringTasks.removeAll()
    segmentStates.removeAll()

    if let engine = audioEngine {
      if engine.isRunning {
        engine.stop()
      }
      engine.inputNode.removeTap(onBus: 0)
    }
    audioEngine = nil

    if let savedCategory {
      try? audioSession.setCategory(
        savedCategory,
        mode: savedMode ?? .default,
        options: savedOptions ?? []
      )
    }
    try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
    savedCategory = nil
    savedMode = nil
    savedOptions = nil
  }

  private func sharesLeadingCharacters(_ lhs: String, _ rhs: String) -> Bool {
    let leftChars = Array(lhs.prefix(2))
    let rightChars = Array(rhs.prefix(2))
    let count = min(leftChars.count, rightChars.count)
    guard count > 0 else { return false }
    for idx in 0..<count where leftChars[idx] != rightChars[idx] {
      return false
    }
    return true
  }
}
