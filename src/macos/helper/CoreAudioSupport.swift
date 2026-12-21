// Core Audio HAL helpers shared by the helper's commands.
import CoreAudio
import Foundation

struct HelperError: Error, CustomStringConvertible {
  let code: Int32
  let message: String
  var description: String { message }
}

/// Exit codes the CLI maps to messages. ffmpeg's own code is passed through when it fails.
enum ExitCode {
  static let usage: Int32 = 64
  static let microphoneDenied: Int32 = 65
  static let setupFailed: Int32 = 66
  static let deviceMissing: Int32 = 67
  static let screenDenied: Int32 = 68
}

func halAddress(
  _ selector: AudioObjectPropertySelector,
  _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
  _ element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain
) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
}

enum HAL {
  static let system = AudioObjectID(kAudioObjectSystemObject)

  static func has(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> Bool {
    var address = halAddress(selector, scope, element)
    return AudioObjectHasProperty(object, &address)
  }

  /// Reads a fixed-size property, or nil when the object does not have it.
  static func read<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain, initial: T) -> T? {
    var address = halAddress(selector, scope, element)
    var size = UInt32(MemoryLayout<T>.size)
    var value = initial
    let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) }
    return status == noErr ? value : nil
  }

  static func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var address = halAddress(selector)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var reference: Unmanaged<CFString>?
    let status = withUnsafeMutablePointer(to: &reference) { AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) }
    guard status == noErr, let reference else { return nil }
    return reference.takeRetainedValue() as String
  }

  static func devices() -> [AudioObjectID] {
    var address = halAddress(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
    var list = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &list) == noErr else { return [] }
    return list
  }

  static func defaultDevice(input: Bool) -> AudioObjectID? {
    let selector = input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice
    guard let device = read(system, selector, initial: AudioObjectID(kAudioObjectUnknown)), device != kAudioObjectUnknown else { return nil }
    return device
  }

  static func uid(_ device: AudioObjectID) -> String? { string(device, kAudioDevicePropertyDeviceUID) }
  static func name(_ device: AudioObjectID) -> String { string(device, kAudioObjectPropertyName) ?? "" }
  static func device(uid wanted: String) -> AudioObjectID? { devices().first { uid($0) == wanted } }
  static func sampleRate(_ device: AudioObjectID) -> Double { read(device, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 0 }
  static func isAlive(_ device: AudioObjectID) -> Bool { (read(device, kAudioDevicePropertyDeviceIsAlive, initial: UInt32(0)) ?? 0) != 0 }

  /// Channels of each input stream, in the order the IO callback delivers its buffers.
  static func inputLayout(_ device: AudioObjectID) -> [Int] {
    var address = halAddress(kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, raw) == noErr else { return [] }
    return UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self)).map { Int($0.mNumberChannels) }
  }

  static func transport(_ device: AudioObjectID) -> String {
    switch read(device, kAudioDevicePropertyTransportType, initial: UInt32(0)) ?? 0 {
    case kAudioDeviceTransportTypeBuiltIn: return "built-in"
    case kAudioDeviceTransportTypeUSB: return "usb"
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "bluetooth"
    case kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort: return "display"
    case kAudioDeviceTransportTypeVirtual: return "virtual"
    case kAudioDeviceTransportTypeAggregate: return "aggregate"
    case kAudioDeviceTransportTypeAirPlay: return "airplay"
    case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: return "continuity"
    default: return "other"
    }
  }

  /// Input mute and volume, when the device exposes them (main element, else the first channel).
  static func inputMute(_ device: AudioObjectID) -> Bool? {
    for element in [kAudioObjectPropertyElementMain, 1] {
      if let value = read(device, kAudioDevicePropertyMute, kAudioObjectPropertyScopeInput, element, initial: UInt32(0)) { return value != 0 }
    }
    return nil
  }

  static func inputVolume(_ device: AudioObjectID) -> Double? {
    for element in [kAudioObjectPropertyElementMain, 1] {
      if let value = read(device, kAudioDevicePropertyVolumeScalar, kAudioObjectPropertyScopeInput, element, initial: Float32(0)) { return Double(value) }
    }
    return nil
  }

  static func listen(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, queue: DispatchQueue, _ handler: @escaping () -> Void) {
    var address = halAddress(selector)
    AudioObjectAddPropertyListenerBlock(object, &address, queue) { _, _ in handler() }
  }
}

func writeJSON(_ value: Any, to handle: FileHandle = .standardOutput) {
  guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
  handle.write(data)
  handle.write(Data([0x0A]))
}

/// One line per event on stderr (the capture log), never audio content.
func logEvent(_ event: String, _ fields: [String: Any] = [:]) {
  var line = fields
  line["event"] = event
  line["time"] = ISO8601DateFormatter().string(from: Date())
  writeJSON(line, to: .standardError)
}
