// serra-voice: the voice bubble's speech helper (macOS 26+). The app's main process runs it and talks JSON lines:
// commands on stdin, events on stdout. It captures the microphone itself (no web page ever gets the mic), transcribes
// on the Mac with SpeechAnalyzer, ends a turn on a pause, and speaks with the best installed system voice, reporting
// each word as it is spoken so the bubble can follow along. Nothing leaves the Mac and nothing is written to disk.
//
// Commands: {"cmd":"listen","session":"s1"} · {"cmd":"listen","session":"s1","file":"/path.aiff"} (a recording played at
// real-time pace, for tests and demos) · {"cmd":"stop"} (finish now) · {"cmd":"cancel"} (drop the turn) ·
// {"cmd":"speak","id":"u1","text":"…","voice":"…"?} (voice: this once, for a preview) · {"cmd":"hush"} (stop speaking) ·
// {"cmd":"voices"} (the English voices installed) · {"cmd":"voice","id":"…"|null} (use it from now on; null: automatic) ·
// {"cmd":"quit"}.
// Events: ready · permission · level · partial · final · cancelled · speaking · word · spoken · voices · voice ·
// voicesChanged (macOS added or removed a voice; ask for voices again) · error.
import AVFoundation
import Foundation
import Speech

// MARK: - Output

let out = DispatchQueue(label: "serra-voice.out")
func emit(_ event: [String: Any]) {
  out.async {
    guard let data = try? JSONSerialization.data(withJSONObject: event), var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    FileHandle.standardOutput.write(line.data(using: .utf8)!)
  }
}

// MARK: - Listening

/** Words that mean the sentence isn't over: the pause before ending a turn is longer after them. */
let carryOn: Set<String> = ["and", "also", "because", "but", "so", "or", "then", "to", "the", "a", "with", "for", "of"]

@MainActor
final class Listener {
  private var engine: AVAudioEngine?
  private var feeder: Task<Void, Never>?
  private var results: Task<Void, Never>?
  private var input: AsyncStream<AnalyzerInput>.Continuation?
  private var analyzer: SpeechAnalyzer?
  private var session = ""
  private var settled = ""
  private var volatile = ""
  private var cancelled = false
  private var finishing = false
  // Endpointing: the noise floor, whether speech was heard, and when the last loud frame was.
  private var floor: Float = -50
  private var heard = false
  private var lastLoud = Date()
  private var started = Date()
  private var lastLevel = Date.distantPast
  let locale = Locale(identifier: "en-US")

  var active: Bool { analyzer != nil }

  /** Installs the locale's model if it is missing, so the first turn doesn't wait for it. */
  func prepare() async {
    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) { try await request.downloadAndInstall() }
    } catch {
      emit(["type": "error", "code": "model", "message": "Speech model unavailable: \(error.localizedDescription)"])
    }
  }

  func start(session: String, file: String?) async {
    if active { cancel() }
    self.session = session
    settled = ""; volatile = ""; cancelled = false; finishing = false; heard = false
    floor = -50; started = Date(); lastLoud = Date()

    if file == nil {
      let granted = await micAccess()
      emit(["type": "permission", "microphone": granted ? "granted" : "denied"])
      guard granted else { emit(["type": "error", "session": session, "code": "mic-denied", "message": "Serra can't use the microphone."]); return }
    }

    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    self.analyzer = analyzer
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      fail("No audio format for speech."); return
    }
    let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
    input = continuation

    results = Task { @MainActor [weak self] in
      do {
        for try await result in transcriber.results {
          guard let self, !self.cancelled else { return }
          let text = String(result.text.characters)
          if result.isFinal { self.settled += text; self.volatile = "" } else { self.volatile = text }
          emit(["type": "partial", "session": self.session, "text": self.current])
        }
      } catch {
        self?.fail("Transcription stopped: \(error.localizedDescription)")
      }
    }

    do {
      try await analyzer.prepareToAnalyze(in: format)
      try await analyzer.start(inputSequence: stream)
    } catch { fail("Couldn't start transcription: \(error.localizedDescription)"); return }

    if let file { playFile(file, into: continuation, format: format) } else { startMic(into: continuation, format: format) }
    emit(["type": "listening", "session": session])
  }

  private var current: String { (settled + volatile).trimmingCharacters(in: .whitespacesAndNewlines) }

  private func micAccess() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return true
    case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
    default: return false
    }
  }

  private func startMic(into continuation: AsyncStream<AnalyzerInput>.Continuation, format: AVAudioFormat) {
    let engine = AVAudioEngine()
    self.engine = engine
    let node = engine.inputNode
    let source = node.outputFormat(forBus: 0)
    guard let converter = AVAudioConverter(from: source, to: format) else { fail("The microphone's format can't be converted."); return }
    node.installTap(onBus: 0, bufferSize: 1024, format: source) { [weak self] buffer, _ in
      let level = rms(buffer)
      if let converted = convert(buffer, with: converter, to: format) { continuation.yield(AnalyzerInput(buffer: converted)) }
      Task { @MainActor in self?.observe(level) }
    }
    do { engine.prepare(); try engine.start() } catch { fail("The microphone didn't start: \(error.localizedDescription)") }
  }

  /** Plays a recording into the analyzer at real-time pace, as if it were spoken now. */
  private func playFile(_ path: String, into continuation: AsyncStream<AnalyzerInput>.Continuation, format: AVAudioFormat) {
    feeder = Task { @MainActor [weak self] in
      do {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        guard let converter = AVAudioConverter(from: file.processingFormat, to: format) else { self?.fail("The recording's format can't be converted."); return }
        let chunk: AVAudioFrameCount = 1024
        let seconds = Double(chunk) / file.processingFormat.sampleRate
        while let self, !self.cancelled, !self.finishing {
          guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: chunk) else { break }
          if file.framePosition < file.length { try file.read(into: buffer, frameCount: min(chunk, AVAudioFrameCount(file.length - file.framePosition))) }
          if buffer.frameLength == 0 {
            // The recording ended: carry on with silence so the pause ends the turn, as it would live.
            self.observe(-90)
            try await Task.sleep(for: .seconds(seconds))
            continue
          }
          let level = rms(buffer)
          if let converted = convert(buffer, with: converter, to: format) { continuation.yield(AnalyzerInput(buffer: converted)) }
          self.observe(level)
          try await Task.sleep(for: .seconds(seconds))
        }
      } catch is CancellationError {
      } catch { self?.fail("Couldn't read the recording: \(error.localizedDescription)") }
    }
  }

  /** Sends the level to the bubble (about 30 a second) and ends the turn after a pause that follows speech. */
  private func observe(_ db: Float) {
    guard active, !finishing else { return }
    let now = Date()
    if !heard { floor = min(max(-70, floor * 0.95 + db * 0.05), -25) }
    let loud = db > max(floor + 12, -48)
    if loud { lastLoud = now; if now.timeIntervalSince(started) > 0.15 { heard = true } }
    if now.timeIntervalSince(lastLevel) > 0.033 {
      lastLevel = now
      let normalized = max(0, min(1, (db + 60) / 50))
      emit(["type": "level", "session": session, "level": Double(normalized)])
    }
    let lastWord = current.split(separator: " ").last.map { $0.lowercased().trimmingCharacters(in: .punctuationCharacters) } ?? ""
    let pause = carryOn.contains(lastWord) ? 2.0 : 1.2
    if heard, now.timeIntervalSince(lastLoud) > pause, !current.isEmpty { Task { await self.finish(reason: "pause") } }
    // Nothing said for 8 s, or a minute in all: end the turn.
    if !heard, now.timeIntervalSince(started) > 8 { Task { await self.finish(reason: "silence") } }
    if now.timeIntervalSince(started) > 60 { Task { await self.finish(reason: "limit") } }
  }

  /** Ends the turn: stops the audio and waits for the last words. */
  func finish(reason: String) async {
    guard let analyzer, !finishing else { return }
    finishing = true
    let ended = Date()
    stopAudio()
    input?.finish()
    do { try await analyzer.finalizeAndFinishThroughEndOfInput() } catch {}
    await results?.value
    let ms = Int(Date().timeIntervalSince(ended) * 1000)
    if !cancelled { emit(["type": "final", "session": session, "text": current, "reason": reason, "finalizeMs": ms]) }
    reset()
  }

  func cancel() {
    guard active else { return }
    cancelled = true
    stopAudio()
    input?.finish()
    let analyzer = self.analyzer
    Task { await analyzer?.cancelAndFinishNow() }
    emit(["type": "cancelled", "session": session])
    reset()
  }

  private func stopAudio() {
    feeder?.cancel(); feeder = nil
    if let engine { engine.inputNode.removeTap(onBus: 0); engine.stop() }
    engine = nil
  }

  private func reset() { analyzer = nil; input = nil; results = nil }

  private func fail(_ message: String) {
    emit(["type": "error", "session": session, "code": "listen", "message": message])
    stopAudio(); input?.finish(); reset()
  }
}

func rms(_ buffer: AVAudioPCMBuffer) -> Float {
  guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return -90 }
  var sum: Float = 0
  for index in 0..<Int(buffer.frameLength) { sum += data[index] * data[index] }
  let value = sqrt(sum / Float(buffer.frameLength))
  return value > 0 ? 20 * log10(value) : -90
}

func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
  let ratio = format.sampleRate / buffer.format.sampleRate
  let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
  guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
  var given = false
  var error: NSError?
  converter.convert(to: output, error: &error) { _, status in
    if given { status.pointee = .noDataNow; return nil }
    given = true; status.pointee = .haveData; return buffer
  }
  return error == nil && output.frameLength > 0 ? output : nil
}

// MARK: - Speaking

@MainActor
final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private var ids: [ObjectIdentifier: String] = [:]
  private(set) var voice: AVSpeechSynthesisVoice?

  /** English voices, best quality first, and US English first among equals. Novelty voices (Bubbles, Bad News…) left out. */
  static func english() -> [AVSpeechSynthesisVoice] {
    AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix("en") && !$0.voiceTraits.contains(.isNoveltyVoice) }.sorted { a, b in
      if a.quality.rawValue != b.quality.rawValue { return a.quality.rawValue > b.quality.rawValue }
      if (a.language == "en-US") != (b.language == "en-US") { return a.language == "en-US" }
      return a.name < b.name
    }
  }

  /**
   * The voice to use: `wanted` by identifier or name (Settings shows "Zoe (Premium)", the voice's own name is "Zoe"),
   * else the best one that isn't a compact voice, else Samantha. Nil or empty means automatic.
   */
  static func pick(_ wanted: String?) -> AVSpeechSynthesisVoice? {
    let english = english()
    let wanted = wanted?.isEmpty == true ? nil : wanted
    let wantedName = wanted?.replacingOccurrences(of: #"\s*\((?:Premium|Enhanced)\)$"#, with: "", options: .regularExpression)
    return english.first { $0.identifier == wanted || $0.name == wanted || $0.name == wantedName }
      ?? english.first { $0.quality != .default }
      ?? english.first { $0.name == "Samantha" }
      ?? AVSpeechSynthesisVoice(language: "en-US")
  }

  override init() {
    voice = Speaker.pick(ProcessInfo.processInfo.environment["SERRA_VOICE"])
    super.init()
    synthesizer.delegate = self
  }

  /** Switches the voice for everything said from now on. */
  func use(_ wanted: String?) { voice = Speaker.pick(wanted ?? ProcessInfo.processInfo.environment["SERRA_VOICE"]) }

  static func quality(_ voice: AVSpeechSynthesisVoice?) -> String {
    switch voice?.quality { case .premium: "premium"; case .enhanced: "enhanced"; default: "compact" }
  }

  var quality: String { Speaker.quality(voice) }

  /** Says `text`; `with` names another voice for this once (a preview in Settings). */
  func speak(id: String, text: String, with other: String? = nil) {
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = other.map { Speaker.pick($0) } ?? voice
    utterance.rate = 0.52
    utterance.pitchMultiplier = 1.0
    utterance.postUtteranceDelay = 0.05
    ids[ObjectIdentifier(utterance)] = id
    synthesizer.speak(utterance)
  }

  func hush() { synthesizer.stopSpeaking(at: .immediate) }

  private func id(_ utterance: AVSpeechUtterance) -> String { ids[ObjectIdentifier(utterance)] ?? "" }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
    MainActor.assumeIsolated { emit(["type": "speaking", "id": id(utterance)]) }
  }
  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString range: NSRange, utterance: AVSpeechUtterance) {
    MainActor.assumeIsolated { emit(["type": "word", "id": id(utterance), "start": range.location, "length": range.length]) }
  }
  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    MainActor.assumeIsolated { emit(["type": "spoken", "id": id(utterance), "how": "done"]); ids.removeValue(forKey: ObjectIdentifier(utterance)) }
  }
  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    MainActor.assumeIsolated { emit(["type": "spoken", "id": id(utterance), "how": "stopped"]); ids.removeValue(forKey: ObjectIdentifier(utterance)) }
  }
}

// MARK: - Commands

@MainActor let listener = MainActor.assumeIsolated { Listener() }
@MainActor let speaker = MainActor.assumeIsolated { Speaker() }

@MainActor func handle(_ line: String) async {
  guard let data = line.data(using: .utf8), let command = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let name = command["cmd"] as? String else {
    emit(["type": "error", "code": "command", "message": "Unreadable command."]); return
  }
  switch name {
  case "listen":
    speaker.hush()
    await listener.start(session: command["session"] as? String ?? "", file: command["file"] as? String)
  case "stop": await listener.finish(reason: "stop")
  case "cancel": listener.cancel()
  case "speak":
    guard let text = command["text"] as? String, !text.isEmpty else { return }
    speaker.hush()
    speaker.speak(id: command["id"] as? String ?? "", text: text, with: command["voice"] as? String)
  case "hush": speaker.hush()
  case "voices":
    emit(["type": "voices", "voices": Speaker.english().map { ["id": $0.identifier, "name": $0.name, "language": $0.language, "quality": Speaker.quality($0)] }])
  case "voice":
    speaker.use(command["id"] as? String)
    emit(["type": "voice", "voice": speaker.voice?.name ?? "", "id": speaker.voice?.identifier ?? "", "quality": speaker.quality])
  case "quit": exit(0)
  default: emit(["type": "error", "code": "command", "message": "Unknown command \(name)."])
  }
}

// A voice downloaded in System Settings while this runs: speechVoices() lists it from then on.
NotificationCenter.default.addObserver(forName: AVSpeechSynthesizer.availableVoicesDidChangeNotification, object: nil, queue: .main) { _ in
  emit(["type": "voicesChanged"])
}

Task { @MainActor in
  emit(["type": "ready", "voice": speaker.voice?.name ?? "", "quality": speaker.quality,
        "microphone": { switch AVCaptureDevice.authorizationStatus(for: .audio) { case .authorized: "granted"; case .notDetermined: "ask"; default: "denied" } }()])
  await listener.prepare()
}

// stdin closes when the app quits or dies: the helper goes with it.
DispatchQueue.global().async {
  while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { continue }
    let done = DispatchSemaphore(value: 0)
    Task { @MainActor in await handle(trimmed); done.signal() }
    // Commands run one at a time, in order, except stop and cancel, which must reach a turn that is still starting.
    if !trimmed.contains("\"listen\"") { done.wait() }
  }
  exit(0)
}

RunLoop.main.run()
