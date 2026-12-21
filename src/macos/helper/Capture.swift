// `capture`: the microphone and the system output as one PCM stream on a child's stdin.
//
// Both sources sit in one private aggregate device, so one IO callback delivers them on one clock:
// the microphone's streams first, then the process tap's. The stream written to the child is always
// 32-bit float at 48 kHz, the microphone mixed to one channel followed by two system channels, and it
// follows the wall clock: time lost while a device is switched is written as silence. With a screen
// (Screen.swift), the picture goes to the same child through a pipe of its own and starts with the audio.
import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

struct CaptureOptions {
  /// "default", a device UID, or nil when the microphone is not recorded.
  var microphone: String?
  var desktop = false
  var statusPath: String?
  /// Stop as if signalled once this process is gone: a capture started for someone else (the live
  /// text's tap) must not outlive it, even when it was not started as its child.
  var parentPID: pid_t?
  var screen: ScreenOptions?
  var command: [String] = []
}

final class CaptureSession {
  static let outputRate = 48_000.0
  /// A hole in the stream longer than this is filled with silence.
  static let gapSeconds = 0.2

  private let options: CaptureOptions
  private let queue = DispatchQueue(label: "falatrace.capture")
  /// The child reads its picture before its audio: writing apart keeps the audio callback free meanwhile.
  private let writer = DispatchQueue(label: "falatrace.capture.writer")
  private let screen: ScreenSource?
  private let outChannels: Int
  private let child = Process()
  private let pipe = Pipe()

  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID = AudioObjectID(kAudioObjectUnknown)
  private var ioProc: AudioDeviceIOProcID?
  private var microphoneUID: String?
  private var microphoneName = ""
  private var microphoneChannels = 0
  /// Input channels of the clock device, delivered before the tap's.
  private var leadingChannels = 0
  private var clockUID = ""
  private var graphRate = 0.0
  private var converter: AVAudioConverter?
  private var generation = 0
  private var running = false
  private var cyclesSinceBuild = 0
  private var builtAt = DispatchTime.now()
  private var encoderStarted = false

  private let startedAt = Date()
  private var firstCycle: DispatchTime?
  private var lastCycle = DispatchTime.now()
  private var lastWrite: DispatchTime?
  private var framesWritten: Int64 = 0

  private var microphonePeak: Float = 0
  private var desktopPeak: Float = 0
  private var microphoneSilentSeconds = 0
  private var desktopSilentSeconds = 0
  private var rebuilds = 0
  private var state = "starting"
  private var stopping = false
  private var rebuildPending = false
  private var timers: [DispatchSourceProtocol] = []

  init(_ options: CaptureOptions) {
    self.options = options
    screen = options.screen.map(ScreenSource.init)
    outChannels = (options.microphone != nil ? 1 : 0) + (options.desktop ? 2 : 0)
  }

  /// Starts the child and the capture, then serves events until a signal or the child's exit.
  func run() -> Never {
    // The main thread stays free: the system's permission requests are answered through it.
    queue.async { self.start() }
    dispatchMain()
  }

  private func start() {
    do {
      try requireMicrophonePermission()
      try screen?.prepare()
      try build()
    } catch let error as HelperError {
      fail(error)
    } catch {
      logEvent("capture-failed", ["message": "\(error)"])
      screen?.discard()
      exit(ExitCode.setupFailed)
    }
    installListeners()
    installTimers()
    installSignals()
  }

  private func fail(_ error: HelperError) -> Never {
    logEvent("capture-failed", ["message": error.message])
    teardown()
    writeStatus(final: true, failure: error.code == ExitCode.microphoneDenied ? "microphone-denied"
      : error.code == ExitCode.screenDenied ? "screen-denied"
      : error.code == ExitCode.deviceMissing ? "device-missing" : "setup-failed")
    if encoderStarted, child.isRunning {
      screen?.finish()
      closePipe()
      child.waitUntilExit()
    }
    screen?.discard()
    exit(error.code)
  }

  // MARK: - Setup

  private func requireMicrophonePermission() throws {
    guard options.microphone != nil else { return }
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
      let answered = DispatchSemaphore(value: 0)
      AVCaptureDevice.requestAccess(for: .audio) { _ in answered.signal() }
      answered.wait()
    }
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
      throw HelperError(code: ExitCode.microphoneDenied, message: "microphone permission denied")
    }
  }

  /// The encoder starts with the first audio, so a capture that never gets any leaves no file behind.
  private func startChild() throws {
    signal(SIGPIPE, SIG_IGN)
    child.executableURL = URL(fileURLWithPath: options.command[0])
    child.arguments = Array(options.command.dropFirst())
    child.standardInput = pipe
    child.standardOutput = FileHandle.standardError
    child.standardError = FileHandle.standardError
    child.terminationHandler = { [weak self] process in
      self?.queue.async {
        guard let self, !self.stopping else { return }
        // The encoder is gone: nothing can be written any more.
        self.stopping = true
        logEvent("encoder-exited", ["status": Int(process.terminationStatus)])
        self.teardown()
        self.writeStatus(final: true)
        self.screen?.discard()
        exit(process.terminationStatus != 0 ? process.terminationStatus : ExitCode.setupFailed)
      }
    }
    do { try child.run() } catch {
      throw HelperError(code: ExitCode.setupFailed, message: "encoder did not start: \(error.localizedDescription)")
    }
  }

  /// Builds the tap and the aggregate device for the devices selected right now. Runs on `queue`.
  private func build() throws {
    microphoneUID = nil
    microphoneName = ""
    microphoneChannels = 0
    if let wanted = options.microphone {
      let device = wanted == "default" ? HAL.defaultDevice(input: true) : HAL.device(uid: wanted)
      if let device, HAL.isAlive(device), let uid = HAL.uid(device) {
        let channels = HAL.inputLayout(device).reduce(0, +)
        if channels > 0 {
          microphoneUID = uid
          microphoneName = HAL.name(device)
          microphoneChannels = channels
        }
      }
      // With system audio the capture goes on without the microphone and takes it back when it returns.
      if microphoneUID == nil && !options.desktop {
        throw HelperError(code: ExitCode.deviceMissing, message: "microphone unavailable")
      }
    }

    var taps: [[String: Any]] = []
    if options.desktop {
      let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
      description.uuid = UUID()
      description.name = "FalaTrace"
      description.isPrivate = true
      description.muteBehavior = .unmuted
      var tap = AudioObjectID(kAudioObjectUnknown)
      let status = AudioHardwareCreateProcessTap(description, &tap)
      guard status == noErr else { throw HelperError(code: ExitCode.setupFailed, message: "system audio tap failed (\(status))") }
      tapID = tap
      taps = [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]]
    }

    // The microphone is the clock when there is one; otherwise the default output is.
    let clockDevice = microphoneUID.flatMap(HAL.device(uid:)) ?? HAL.defaultDevice(input: false)
    guard let clockDevice, let clock = HAL.uid(clockDevice) else {
      throw HelperError(code: ExitCode.deviceMissing, message: "no audio device to clock the capture")
    }
    clockUID = clock
    leadingChannels = HAL.inputLayout(clockDevice).reduce(0, +)
    let description: [String: Any] = [
      kAudioAggregateDeviceNameKey: "FalaTrace",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceMainSubDeviceKey: clock,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      // No "tap auto start": with it the whole device, microphone included, would only start once
      // some app plays audio.
      kAudioAggregateDeviceTapAutoStartKey: false,
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: clock]],
      kAudioAggregateDeviceTapListKey: taps,
    ]
    var aggregate = AudioObjectID(kAudioObjectUnknown)
    var status = AudioHardwareCreateAggregateDevice(description as CFDictionary, &aggregate)
    guard status == noErr else { throw HelperError(code: ExitCode.setupFailed, message: "aggregate device failed (\(status))") }
    aggregateID = aggregate

    let total = HAL.inputLayout(aggregate).reduce(0, +)
    guard total >= leadingChannels + (taps.isEmpty ? 0 : 1), total > 0 else {
      throw HelperError(code: ExitCode.setupFailed, message: "unexpected capture layout (\(total) channels)")
    }
    graphRate = HAL.sampleRate(aggregate)
    guard graphRate >= 8_000 else { throw HelperError(code: ExitCode.setupFailed, message: "capture device has no sample rate") }
    converter = nil
    if graphRate != Self.outputRate {
      let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(outChannels))
      guard let layout else { throw HelperError(code: ExitCode.setupFailed, message: "resampler layout unavailable") }
      let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: graphRate, interleaved: true, channelLayout: layout)
      let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.outputRate, interleaved: true, channelLayout: layout)
      guard let made = AVAudioConverter(from: input, to: output) else {
        throw HelperError(code: ExitCode.setupFailed, message: "resampler unavailable for \(Int(graphRate)) Hz")
      }
      converter = made
    }

    generation += 1
    let current = generation
    status = AudioDeviceCreateIOProcIDWithBlock(&ioProc, aggregate, queue) { [weak self] _, input, inputTime, _, _ in
      self?.cycle(input, at: inputTime, generation: current)
    }
    guard status == noErr else { throw HelperError(code: ExitCode.setupFailed, message: "capture callback failed (\(status))") }
    cyclesSinceBuild = 0
    let asked = DispatchTime.now()
    // The first start of an app waits here while the system asks to record its audio.
    status = AudioDeviceStart(aggregate, ioProc)
    guard status == noErr else { throw HelperError(code: ExitCode.setupFailed, message: "capture did not start (\(status))") }
    running = true
    lastCycle = .now()
    builtAt = lastCycle
    state = options.microphone != nil && microphoneUID == nil ? "microphone-missing" : "capturing"
    logEvent("device-started", ["seconds": Double(lastCycle.uptimeNanoseconds - asked.uptimeNanoseconds) / 1_000_000_000, "taps": taps.count])
    logEvent("capture-started", [
      "microphone": microphoneUID ?? "", "microphoneName": microphoneName, "microphoneChannels": microphoneChannels,
      "desktop": options.desktop, "clock": clockUID, "rate": graphRate, "state": state,
    ])
  }

  /// Runs on `queue`. Safe to call when nothing is built.
  private func teardown() {
    generation += 1
    running = false
    if aggregateID != kAudioObjectUnknown {
      if let ioProc {
        AudioDeviceStop(aggregateID, ioProc)
        AudioDeviceDestroyIOProcID(aggregateID, ioProc)
      }
      AudioHardwareDestroyAggregateDevice(aggregateID)
    }
    if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
    ioProc = nil
    aggregateID = AudioObjectID(kAudioObjectUnknown)
    tapID = AudioObjectID(kAudioObjectUnknown)
    converter = nil
  }

  // MARK: - Audio

  private func cycle(_ input: UnsafePointer<AudioBufferList>, at time: UnsafePointer<AudioTimeStamp>, generation current: Int) {
    guard current == generation, !stopping else { return }
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
    var count = 0
    for buffer in buffers where buffer.mNumberChannels > 0 && buffer.mData != nil {
      count = Int(buffer.mDataByteSize) / (MemoryLayout<Float32>.size * Int(buffer.mNumberChannels))
      break
    }
    guard count > 0 else { return }
    if let screen, !encoderStarted {
      // The recording starts once there is a picture, both at the time of this first sample.
      guard screen.isReady else { lastCycle = .now(); return }
      let sampled = time.pointee.mFlags.contains(.hostTimeValid)
        ? Double(AudioConvertHostTimeToNanos(time.pointee.mHostTime)) / 1_000_000_000 : ScreenSource.hostSeconds()
      screen.begin(at: sampled)
    }
    lastCycle = .now()
    cyclesSinceBuild += 1
    if cyclesSinceBuild == 1 {
      logEvent("first-cycle", ["buffers": buffers.count, "frames": count,
        "seconds": Double(lastCycle.uptimeNanoseconds - builtAt.uptimeNanoseconds) / 1_000_000_000])
    }

    var out = [Float32](repeating: 0, count: count * outChannels)
    let recordsMicrophone = options.microphone != nil
    let desktopSlot = recordsMicrophone ? 1 : 0
    let microphoneGain = microphoneChannels > 0 ? 1 / Float(microphoneChannels) : 0
    var desktopPeakNow: Float = 0
    var desktopSeen = 0
    var channel = 0
    out.withUnsafeMutableBufferPointer { out in
      for buffer in buffers {
        let width = Int(buffer.mNumberChannels)
        defer { channel += width }
        guard width > 0, let data = buffer.mData?.assumingMemoryBound(to: Float32.self) else { continue }
        let frames = min(count, Int(buffer.mDataByteSize) / (MemoryLayout<Float32>.size * width))
        for local in 0..<width {
          let index = channel + local
          if index < leadingChannels {
            // The clock device's own inputs: the microphone when one is recorded.
            guard microphoneGain > 0, index < microphoneChannels else { continue }
            for frame in 0..<frames { out[frame * outChannels] += data[frame * width + local] * microphoneGain }
          } else if options.desktop, index - leadingChannels < 2 {
            let slot = desktopSlot + (index - leadingChannels)
            desktopSeen += 1
            for frame in 0..<frames {
              let sample = data[frame * width + local]
              out[frame * outChannels + slot] = sample
              desktopPeakNow = max(desktopPeakNow, abs(sample))
            }
          }
        }
      }
      // A mono tap fills both system channels.
      if options.desktop, desktopSeen == 1 {
        for frame in 0..<count { out[frame * outChannels + desktopSlot + 1] = out[frame * outChannels + desktopSlot] }
      }
      if microphoneGain > 0 {
        var peak: Float = 0
        for frame in 0..<count { peak = max(peak, abs(out[frame * outChannels])) }
        microphonePeak = max(microphonePeak, peak)
      }
    }
    desktopPeak = max(desktopPeak, desktopPeakNow)
    emit(converter == nil ? out : resample(out, frames: count))
  }

  private func resample(_ samples: [Float32], frames: Int) -> [Float32] {
    guard let converter, let inBuffer = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(frames)) else { return [] }
    inBuffer.frameLength = AVAudioFrameCount(frames)
    samples.withUnsafeBytes { source in
      if let target = inBuffer.audioBufferList.pointee.mBuffers.mData, let base = source.baseAddress { memcpy(target, base, source.count) }
    }
    let capacity = AVAudioFrameCount(Double(frames) * Self.outputRate / graphRate) + 64
    guard let outBuffer = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else { return [] }
    var supplied = false
    var failure: NSError?
    let status = converter.convert(to: outBuffer, error: &failure) { _, inputStatus in
      if supplied { inputStatus.pointee = .noDataNow; return nil }
      supplied = true
      inputStatus.pointee = .haveData
      return inBuffer
    }
    guard status != .error, let data = outBuffer.audioBufferList.pointee.mBuffers.mData else { return [] }
    let produced = Int(outBuffer.frameLength) * outChannels
    return Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float32.self), count: produced))
  }

  /// Writes samples at the output rate, first filling any hole since the last write with silence.
  private func emit(_ samples: [Float32]) {
    let frames = samples.count / outChannels
    guard frames > 0 else { return }
    if !encoderStarted {
      do { try startChild() } catch let error as HelperError { fail(error) } catch { fail(HelperError(code: ExitCode.setupFailed, message: "\(error)")) }
      encoderStarted = true
    }
    let now = DispatchTime.now()
    if firstCycle == nil { firstCycle = now }
    fillGap(until: now, pending: Int64(frames))
    write(samples)
    framesWritten += Int64(frames)
    lastWrite = now
  }

  /// Only a real hole is filled: a device clock that runs slightly slower than the system's never is,
  /// so silence is not inserted in the middle of continuous audio.
  private func fillGap(until now: DispatchTime, pending: Int64) {
    guard let firstCycle, let lastWrite else { return }
    guard Double(now.uptimeNanoseconds - lastWrite.uptimeNanoseconds) / 1_000_000_000 > Self.gapSeconds else { return }
    let elapsed = Double(now.uptimeNanoseconds - firstCycle.uptimeNanoseconds) / 1_000_000_000
    var missing = Int64(elapsed * Self.outputRate) - framesWritten - pending
    guard missing > 0 else { return }
    logEvent("gap-filled", ["seconds": Double(missing) / Self.outputRate])
    let chunk = [Float32](repeating: 0, count: 4_800 * outChannels)
    while missing > 0 {
      let frames = Int(min(missing, 4_800))
      write(Array(chunk.prefix(frames * outChannels)))
      framesWritten += Int64(frames)
      missing -= Int64(frames)
    }
  }

  private func write(_ samples: [Float32]) {
    let data = samples.withUnsafeBytes { Data($0) }
    writer.async { [pipe] in
      do { try pipe.fileHandleForWriting.write(contentsOf: data) } catch { /* the encoder's exit handler ends the capture */ }
    }
  }

  /// Ends the child's audio once everything before it is written.
  private func closePipe() { writer.sync { try? pipe.fileHandleForWriting.close() } }

  // MARK: - Routes, status and shutdown

  private func installListeners() {
    HAL.listen(HAL.system, kAudioHardwarePropertyDefaultInputDevice, queue: queue) { [weak self] in
      guard let self, self.options.microphone == "default" else { return }
      let current = HAL.defaultDevice(input: true).flatMap(HAL.uid)
      if current != self.microphoneUID { self.scheduleRebuild("default input changed") }
    }
    HAL.listen(HAL.system, kAudioHardwarePropertyDefaultOutputDevice, queue: queue) { [weak self] in
      // Only matters while the output device is the clock; the tap itself follows every output.
      guard let self, self.microphoneUID == nil else { return }
      let current = HAL.defaultDevice(input: false).flatMap(HAL.uid)
      if current != self.clockUID { self.scheduleRebuild("default output changed") }
    }
    HAL.listen(HAL.system, kAudioHardwarePropertyDevices, queue: queue) { [weak self] in
      guard let self else { return }
      let clockAlive = HAL.device(uid: self.clockUID).map(HAL.isAlive) ?? false
      if !clockAlive { self.scheduleRebuild("capture device removed"); return }
      guard let wanted = self.options.microphone, self.microphoneUID == nil else { return }
      let available = wanted == "default" ? HAL.defaultDevice(input: true) : HAL.device(uid: wanted)
      if available != nil { self.scheduleRebuild("microphone available") }
    }
  }

  private func scheduleRebuild(_ reason: String) {
    guard !stopping, !rebuildPending else { return }
    rebuildPending = true
    // Device changes arrive in bursts; rebuild once they settle.
    queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.rebuild(reason) }
  }

  private func rebuild(_ reason: String) {
    rebuildPending = false
    guard !stopping else { return }
    rebuilds += 1
    logEvent("capture-rebuilding", ["reason": reason])
    teardown()
    do { try build() } catch {
      state = "waiting-for-device"
      logEvent("capture-rebuild-failed", ["message": "\(error)"])
      rebuildPending = true
      queue.asyncAfter(deadline: .now() + 1) { [weak self] in self?.rebuild("retry") }
    }
  }

  private func installTimers() {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    timers.append(timer)
  }

  private func tick() {
    guard !stopping else { return }
    if let parent = options.parentPID, kill(parent, 0) != 0, errno == ESRCH {
      logEvent("parent-gone", ["pid": Int(parent)])
      stop()
      return
    }
    // Exact digital silence is what a refused permission or a switched-off microphone delivers.
    microphoneSilentSeconds = microphonePeak > 0 ? 0 : microphoneSilentSeconds + 1
    desktopSilentSeconds = desktopPeak > 0 ? 0 : desktopSilentSeconds + 1
    writeStatus(final: false)
    microphonePeak = 0
    desktopPeak = 0
    let idle = Double(DispatchTime.now().uptimeNanoseconds - lastCycle.uptimeNanoseconds) / 1_000_000_000
    guard running, !rebuildPending else { return }
    if cyclesSinceBuild > 0 {
      if idle > 3 { scheduleRebuild("capture stalled") }
    } else if idle > 4 {
      // Started, and nothing arrives at all: say so, and build the capture again now and then.
      state = "no-audio"
      if idle > 15 { scheduleRebuild("capture never started") }
    }
  }

  private func writeStatus(final: Bool, failure: String? = nil) {
    guard let path = options.statusPath else { return }
    var status: [String: Any] = [
      "version": 1, "pid": Int(ProcessInfo.processInfo.processIdentifier), "state": failure != nil ? "failed" : final ? "stopped" : state,
      "startedAt": ISO8601DateFormatter().string(from: startedAt), "updatedAt": ISO8601DateFormatter().string(from: Date()),
      "sampleRate": Self.outputRate, "frames": framesWritten, "rebuilds": rebuilds,
    ]
    if options.microphone != nil {
      status["microphone"] = ["uid": microphoneUID ?? "", "name": microphoneName, "peak": Double(microphonePeak), "silentSeconds": microphoneSilentSeconds] as [String: Any]
    }
    if options.desktop {
      status["desktop"] = ["peak": Double(desktopPeak), "silentSeconds": desktopSilentSeconds] as [String: Any]
    }
    if let screen { status["screen"] = screen.status }
    if let failure { status["failure"] = failure }
    guard let data = try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys]) else { return }
    try? data.write(to: URL(fileURLWithPath: path), options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
  }

  private func installSignals() {
    for number in [SIGINT, SIGTERM] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: queue)
      source.setEventHandler { [weak self] in self?.stop() }
      source.resume()
      timers.append(source)
    }
  }

  /// Ends the stream at the current wall-clock position and waits for the encoder to finalize the file.
  private func stop() {
    guard !stopping else { return }
    stopping = true
    teardown()
    fillGap(until: .now(), pending: 0)
    logEvent("capture-stopping", ["frames": framesWritten, "seconds": Double(framesWritten) / Self.outputRate, "rebuilds": rebuilds])
    guard encoderStarted else {
      // Stopped before any audio arrived: there is no file to finish.
      writeStatus(final: true)
      screen?.discard()
      exit(0)
    }
    child.terminationHandler = nil
    let child = self.child
    // Each ends one of the child's inputs; neither may wait for the other.
    DispatchQueue.global().async { [self] in screen?.finish() }
    DispatchQueue.global().async { [self] in closePipe() }
    writeStatus(final: true)
    DispatchQueue.global().async {
      child.waitUntilExit()
      logEvent("encoder-finished", ["status": Int(child.terminationStatus)])
      exit(child.terminationStatus)
    }
  }
}
