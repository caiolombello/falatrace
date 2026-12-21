// The picture of a capture: one display through ScreenCaptureKit, H.264 from VideoToolbox, written to
// a named pipe the encoder command reads as its first input.
//
// The pipe carries FLV because it is the simplest stream that keeps each frame's own time: the video
// stays in step with the audio even when frames are skipped. A frame is sent when the display changes
// and repeated twice a second while it does not, so a still screen costs almost nothing.
import AppKit
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox

struct ScreenOptions {
  /// Where the pipe is created. It is unlinked as soon as both ends are open.
  var pipePath = ""
  var framesPerSecond = 30
  /// The picture is scaled down to fit: text stays readable, at about half the space of a 4K display.
  var maxWidth = 2560
  var maxHeight = 1440
  /// Bits per pixel and frame, before the encoder saves on what does not move.
  var quality = 0.1
  /// Without it, a capture that may not see the screen goes on with a black picture: automatic
  /// recordings must not lose the call's audio over a permission.
  var required = false
}

/// Everything but `init`, `prepare` and `status` runs on `queue`.
final class ScreenSource: NSObject, SCStreamOutput, SCStreamDelegate {
  static let repeatSeconds = 0.5
  static let keyFrameSeconds = 2.0

  private let options: ScreenOptions
  private let queue = DispatchQueue(label: "falatrace.screen")
  private let writer = DispatchQueue(label: "falatrace.screen.writer")
  private let lock = NSLock()

  private var stream: SCStream?
  private var encoder: VTCompressionSession?
  private var width = 0
  private var height = 0
  private var lastFrame: CVPixelBuffer?
  /// Host time, in seconds, of the first audio sample: the picture's zero.
  private var origin: Double?
  private var lastMilliseconds: Int64 = -1
  private var lastSent = 0.0
  private var timer: DispatchSourceTimer?
  private var finished = false
  private var retryPending = false

  /// Used on `writer` only.
  private var file: Int32 = -1
  private var wroteHeader = false
  private var writeFailed = false

  // Shared with the capture's queue, under `lock`.
  private var sharedState = "starting"
  private var sharedReady = false
  private var framesSent = 0

  init(_ options: ScreenOptions) { self.options = options }

  private(set) var state: String {
    get { lock.withLock { sharedState } }
    set { lock.withLock { sharedState = newValue } }
  }
  /// There is a picture to start the recording with.
  var isReady: Bool { lock.withLock { sharedReady } }
  var status: [String: Any] { lock.withLock { ["state": sharedState, "width": width, "height": height, "frames": framesSent] } }

  static func hostSeconds() -> Double { CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) }

  // MARK: - Setup

  /// Opens the pipe and the stream. Blocks the caller while the system lists the displays.
  func prepare() throws {
    unlink(options.pipePath)
    guard mkfifo(options.pipePath, 0o600) == 0 else {
      throw HelperError(code: ExitCode.setupFailed, message: "screen pipe failed (\(errno))")
    }
    var allowed = CGPreflightScreenCaptureAccess()
    // Asks once, the first time ever; the answer only counts from the next start on.
    if !allowed { allowed = CGRequestScreenCaptureAccess() }
    guard allowed else {
      if options.required { throw HelperError(code: ExitCode.screenDenied, message: "screen recording permission denied") }
      try queue.sync { try useBlack("denied") }
      return
    }
    var failure: Error?
    queue.sync { do { try open() } catch { failure = error } }
    if let failure {
      logEvent("screen-open-failed", ["message": "\(failure)"])
      if options.required { throw HelperError(code: ExitCode.setupFailed, message: "screen capture did not start: \(failure)") }
      try queue.sync {
        try useBlack("restarting")
        scheduleRetry()
      }
    }
  }

  /// A black picture in the current size, or a small one when no display was ever seen.
  private func useBlack(_ newState: String) throws {
    if encoder == nil { try makeEncoder(width: 1280, height: 720) }
    lastFrame = blackFrame()
    state = newState
    lock.withLock { sharedReady = true }
    logEvent("screen-black", ["state": newState])
  }

  private func blackFrame() -> CVPixelBuffer? {
    var buffer: CVPixelBuffer?
    let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attributes, &buffer)
    guard let buffer else { return nil }
    CVPixelBufferLockBaseAddress(buffer, [])
    for (plane, value) in [(0, Int32(16)), (1, Int32(128))] {
      if let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane) {
        memset(base, value, CVPixelBufferGetBytesPerRowOfPlane(buffer, plane) * CVPixelBufferGetHeightOfPlane(buffer, plane))
      }
    }
    CVPixelBufferUnlockBaseAddress(buffer, [])
    return buffer
  }

  /// The system's answer is sometimes lost when several apps ask at once; asking again gets it.
  private func shareableContent() throws -> SCShareableContent {
    for _ in 0..<3 { if let content = try listContent() { return content } }
    throw HelperError(code: ExitCode.setupFailed, message: "displays not listed in time")
  }

  private func listContent() throws -> SCShareableContent? {
    let done = DispatchSemaphore(value: 0)
    var content: SCShareableContent?
    var failure: Error?
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { found, error in
      content = found
      failure = error
      done.signal()
    }
    guard done.wait(timeout: .now() + 4) == .success else { return nil }
    if let failure { throw failure }
    return content
  }

  /// The display with the window in use, which is where a call that just started is; else the main one.
  private func chooseDisplay(_ content: SCShareableContent) -> SCDisplay? {
    if let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
      let window = content.windows
        .filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 }
        .max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
      if let window {
        func shared(_ display: SCDisplay) -> CGFloat {
          let common = display.frame.intersection(window.frame)
          return common.isNull ? 0 : common.width * common.height
        }
        if let best = content.displays.max(by: { shared($0) < shared($1) }), shared(best) > 0 { return best }
      }
    }
    return content.displays.first { $0.displayID == CGMainDisplayID() } ?? content.displays.first
  }

  private func open() throws {
    guard let display = chooseDisplay(try shareableContent()) else { throw HelperError(code: ExitCode.deviceMissing, message: "no display") }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    if encoder == nil {
      // The size is fixed by the first display; a later one is scaled into it.
      let pixels = (Double(filter.contentRect.width) * Double(filter.pointPixelScale), Double(filter.contentRect.height) * Double(filter.pointPixelScale))
      let scale = min(1, Double(options.maxWidth) / pixels.0, Double(options.maxHeight) / pixels.1)
      try makeEncoder(width: max(2, Int(pixels.0 * scale) & ~1), height: max(2, Int(pixels.1 * scale) & ~1))
    }
    let configuration = SCStreamConfiguration()
    configuration.width = width
    configuration.height = height
    configuration.scalesToFit = true
    configuration.preservesAspectRatio = true
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(options.framesPerSecond))
    configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
    configuration.colorSpaceName = CGColorSpace.itur_709
    configuration.showsCursor = true
    let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
    try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    self.stream = stream
    stream.startCapture { [weak self] error in
      guard let error else { return }
      self?.queue.async { self?.streamEnded(stream, error) }
    }
    logEvent("screen-opened", ["display": Int(display.displayID), "width": width, "height": height, "fps": options.framesPerSecond])
  }

  private func makeEncoder(width: Int, height: Int) throws {
    lock.withLock {
      self.width = width
      self.height = height
    }
    var session: VTCompressionSession?
    let status = VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
      encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &session)
    guard status == noErr, let session else { throw HelperError(code: ExitCode.setupFailed, message: "video encoder failed (\(status))") }
    let bits = Int(Double(width * height * options.framesPerSecond) * options.quality)
    let properties: [CFString: Any] = [
      kVTCompressionPropertyKey_RealTime: true,
      kVTCompressionPropertyKey_AllowFrameReordering: false,
      kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_High_AutoLevel,
      kVTCompressionPropertyKey_ExpectedFrameRate: options.framesPerSecond,
      kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: Self.keyFrameSeconds,
      kVTCompressionPropertyKey_AverageBitRate: bits,
      kVTCompressionPropertyKey_ColorPrimaries: kCVImageBufferColorPrimaries_ITU_R_709_2,
      kVTCompressionPropertyKey_TransferFunction: kCVImageBufferTransferFunction_ITU_R_709_2,
      kVTCompressionPropertyKey_YCbCrMatrix: kCVImageBufferYCbCrMatrix_ITU_R_709_2,
    ]
    for (key, value) in properties {
      let set = VTSessionSetProperty(session, key: key, value: value as CFTypeRef)
      if set != noErr { logEvent("screen-encoder-option", ["option": key as String, "status": Int(set)]) }
    }
    encoder = session
  }

  // MARK: - Frames

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, stream === self.stream, !finished, let image = CMSampleBufferGetImageBuffer(sample) else { return }
    lastFrame = image
    if state != "capturing" { state = "capturing" }
    lock.withLock { sharedReady = true }
    let time = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
    if origin != nil { send(image, at: time.isFinite ? time : Self.hostSeconds()) }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async { self.streamEnded(stream, error) }
  }

  private func streamEnded(_ ended: SCStream, _ error: Error) {
    guard ended === stream, !finished else { return }
    stream = nil
    let code = (error as NSError).code
    logEvent("screen-stopped", ["code": code, "message": error.localizedDescription])
    if code == SCStreamError.Code.userStopped.rawValue {
      // "Stop sharing" in the menu bar: the screen is no longer recorded, and is not asked for again.
      try? useBlack("stopped-by-user")
    } else if code == SCStreamError.Code.userDeclined.rawValue {
      try? useBlack("denied")
    } else {
      if lastFrame == nil { try? useBlack("restarting") }
      state = "restarting"
      scheduleRetry()
    }
  }

  private func scheduleRetry() {
    guard !finished, !retryPending else { return }
    retryPending = true
    queue.asyncAfter(deadline: .now() + 2) { [weak self] in
      guard let self else { return }
      self.retryPending = false
      guard !self.finished, self.stream == nil else { return }
      do { try self.open() } catch {
        logEvent("screen-open-failed", ["message": "\(error)"])
        self.scheduleRetry()
      }
    }
  }

  /// Starts the recorded picture: `hostTime` is when the first audio sample was taken.
  func begin(at hostTime: Double) {
    queue.async { [weak self] in
      guard let self, self.origin == nil, !self.finished else { return }
      self.origin = hostTime
      self.writer.async { self.openPipe() }
      if let frame = self.lastFrame { self.send(frame, at: hostTime) }
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + Self.repeatSeconds, repeating: Self.repeatSeconds / 2)
      timer.setEventHandler { [weak self] in
        guard let self, let frame = self.lastFrame else { return }
        let now = Self.hostSeconds()
        if now - self.lastSent >= Self.repeatSeconds { self.send(frame, at: now) }
      }
      timer.resume()
      self.timer = timer
    }
  }

  private func send(_ frame: CVPixelBuffer, at hostTime: Double) {
    guard let encoder, let origin else { return }
    let milliseconds = max(lastMilliseconds + 1, Int64(((hostTime - origin) * 1000).rounded()), 0)
    lastMilliseconds = milliseconds
    lastSent = Self.hostSeconds()
    let status = VTCompressionSessionEncodeFrame(encoder, imageBuffer: frame, presentationTimeStamp: CMTime(value: milliseconds, timescale: 1000),
      duration: .invalid, frameProperties: nil, infoFlagsOut: nil) { [weak self] status, _, sample in
      guard let self else { return }
      guard status == noErr, let sample else {
        if status != noErr { logEvent("screen-encode-failed", ["status": Int(status)]) }
        return
      }
      self.writer.async { self.write(sample, milliseconds: milliseconds) }
    }
    if status != noErr { logEvent("screen-encode-failed", ["status": Int(status)]) }
  }

  // MARK: - Pipe

  private func openPipe() {
    // Waits for the encoder command to open its end.
    repeat { file = Darwin.open(options.pipePath, O_WRONLY) } while file < 0 && errno == EINTR
    if file < 0 { writeFailed = true; logEvent("screen-pipe-failed", ["errno": Int(errno)]) }
    unlink(options.pipePath)
  }

  private func write(_ data: Data) {
    guard file >= 0, !writeFailed else { return }
    data.withUnsafeBytes { bytes in
      var offset = 0
      while offset < bytes.count {
        let count = Darwin.write(file, bytes.baseAddress! + offset, bytes.count - offset)
        if count > 0 { offset += count } else if errno != EINTR {
          // The encoder command is gone; its exit handler ends the capture.
          writeFailed = true
          return
        }
      }
    }
  }

  private func write(_ sample: CMSampleBuffer, milliseconds: Int64) {
    guard let format = CMSampleBufferGetFormatDescription(sample), let block = CMSampleBufferGetDataBuffer(sample) else { return }
    if !wroteHeader {
      let atoms = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any]
      guard let avcC = atoms?["avcC"] as? Data else { logEvent("screen-encode-failed", ["message": "no avcC"]); return }
      // Signature, version, "has video", header size, and the size of the tag before the first.
      write(Data([0x46, 0x4C, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]))
      writeTag(kind: 0, key: true, milliseconds: 0, body: avcC)
      wroteHeader = true
    }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let key = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
    var body = Data(count: CMBlockBufferGetDataLength(block))
    let copied = body.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: $0.count, destination: $0.baseAddress!) }
    guard copied == kCMBlockBufferNoErr else { return }
    writeTag(kind: 1, key: key, milliseconds: milliseconds, body: body)
    lock.withLock { framesSent += 1 }
  }

  /// One FLV video tag. `kind` 0 is the decoder configuration, 1 a frame.
  private func writeTag(kind: UInt8, key: Bool, milliseconds: Int64, body: Data) {
    func big(_ value: Int, _ bytes: Int) -> [UInt8] { (0..<bytes).reversed().map { UInt8(truncatingIfNeeded: value >> ($0 * 8)) } }
    let size = body.count + 5
    let time = Int(milliseconds)
    var tag = Data([9] + big(size, 3) + big(time, 3) + [UInt8(truncatingIfNeeded: time >> 24), 0, 0, 0])
    tag.append(contentsOf: [(key ? 0x10 : 0x20) | 7, kind, 0, 0, 0])
    tag.append(body)
    tag.append(contentsOf: big(size + 11, 4))
    write(tag)
  }

  // MARK: - Shutdown

  /// Ends the picture where the audio ends, and closes the pipe. Blocks until everything is written.
  func finish() {
    let ending: SCStream? = queue.sync {
      guard !finished else { return nil }
      let now = Self.hostSeconds()
      if origin != nil, now - lastSent > 1 / Double(options.framesPerSecond), let frame = lastFrame { send(frame, at: now) }
      finished = true
      timer?.cancel()
      if let encoder {
        VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(encoder)
      }
      defer { stream = nil }
      return stream
    }
    ending?.stopCapture { _ in }
    writer.sync {
      if file >= 0 { close(file) }
      file = -1
    }
    unlink(options.pipePath)
  }

  /// The capture is over without a recording: nothing waits for the pipe.
  func discard() { unlink(options.pipePath) }
}
