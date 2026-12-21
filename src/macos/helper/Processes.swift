// `watch`: which apps are using the microphone or playing audio, for call detection.
//
// One JSON line on start and one each time the set changes:
//   {"version":1,"processes":[{"pid":…,"bundle":"com.apple.WebKit.GPU","app":"com.kagi.kagimacOS","input":true,"output":true}]}
// Only processes with running input or output are listed. `app` is the bundle id of the app
// responsible for the process (the browser behind its helpers and behind the shared WebKit audio
// process), which is what identifies a call app. No audio is read, so no permission is needed.
import AppKit
import CoreAudio
import Darwin
import Foundation

private typealias ResponsibleFunction = @convention(c) (pid_t) -> pid_t

/// Exported by the system library on every supported macOS; when missing, a process stands for itself.
private let responsible: ResponsibleFunction? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")
  .map { unsafeBitCast($0, to: ResponsibleFunction.self) }

struct AudioProcess: Equatable {
  let pid: Int32
  let bundle: String
  let app: String
  let input: Bool
  let output: Bool

  var json: [String: Any] { ["pid": Int(pid), "bundle": bundle, "app": app, "input": input, "output": output] }
}

private func processObjects() -> [AudioObjectID] {
  var address = halAddress(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(HAL.system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
  var list = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(HAL.system, &address, 0, nil, &size, &list) == noErr else { return [] }
  return list
}

private var appBundles: [Int32: String] = [:]

/// The bundle id of the app responsible for `pid`, cached while that process lives.
private func responsibleApp(_ pid: Int32, fallback: String) -> String {
  if let known = appBundles[pid] { return known }
  let owner = responsible?(pid) ?? pid
  let bundle = NSRunningApplication(processIdentifier: owner > 0 ? owner : pid)?.bundleIdentifier ?? fallback
  appBundles[pid] = bundle
  return bundle
}

func audioProcesses() -> [AudioProcess] {
  var seen = Set<Int32>()
  let processes: [AudioProcess] = processObjects().compactMap { object in
    let input = (HAL.read(object, kAudioProcessPropertyIsRunningInput, initial: UInt32(0)) ?? 0) != 0
    let output = (HAL.read(object, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0)) ?? 0) != 0
    guard let pid = HAL.read(object, kAudioProcessPropertyPID, initial: pid_t(0)), pid > 0 else { return nil }
    seen.insert(pid)
    guard input || output else { return nil }
    let bundle = HAL.string(object, kAudioProcessPropertyBundleID) ?? ""
    return AudioProcess(pid: pid, bundle: bundle, app: responsibleApp(pid, fallback: bundle), input: input, output: output)
  }
  appBundles = appBundles.filter { seen.contains($0.key) }
  return processes.sorted { $0.pid < $1.pid }
}

func watchProcesses(interval: TimeInterval = 1) -> Never {
  setvbuf(stdout, nil, _IOLBF, 0)
  signal(SIGPIPE, SIG_DFL)
  let parent = getppid()
  var last: [AudioProcess]? = nil
  while true {
    // Nobody reads the lines any more: the monitor that started this helper is gone.
    if getppid() != parent { exit(0) }
    let current = audioProcesses()
    if current != last {
      writeJSON(["version": 1, "processes": current.map(\.json)])
      last = current
    }
    Thread.sleep(forTimeInterval: interval)
  }
}
