// `devices`: the audio inputs, the defaults and the microphone permission, as JSON.
import AVFoundation
import CoreAudio
import Foundation

func microphonePermission() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "undetermined"
  @unknown default: return "undetermined"
  }
}

func devicesReport() -> [String: Any] {
  let inputs: [[String: Any]] = HAL.devices().compactMap { device in
    let channels = HAL.inputLayout(device).reduce(0, +)
    guard channels > 0, let uid = HAL.uid(device) else { return nil }
    var entry: [String: Any] = [
      "uid": uid, "name": HAL.name(device), "channels": channels,
      "sampleRate": HAL.sampleRate(device), "transport": HAL.transport(device),
    ]
    if let muted = HAL.inputMute(device) { entry["muted"] = muted }
    if let volume = HAL.inputVolume(device) { entry["volume"] = volume }
    return entry
  }
  var report: [String: Any] = ["version": 1, "inputs": inputs, "microphonePermission": microphonePermission()]
  if let device = HAL.defaultDevice(input: true), let uid = HAL.uid(device) { report["defaultInput"] = uid }
  if let device = HAL.defaultDevice(input: false), let uid = HAL.uid(device) {
    report["defaultOutput"] = uid
    report["defaultOutputName"] = HAL.name(device)
  }
  return report
}
