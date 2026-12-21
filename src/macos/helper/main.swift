// FalaTrace helper for macOS: what needs the system's own audio interfaces.
//
//   falatrace-helper devices
//   falatrace-helper watch
//   falatrace-helper calendar --from <ISO 8601> --to <ISO 8601> [--output <path>]
//   falatrace-helper notify --title <text> [--body <text>] [--action <id>=<label>]… [--timeout <seconds>] [--output <path>]
//   falatrace-helper capture [--microphone <uid|default>] [--desktop] [--status-file <path>] [--parent-pid <pid>]
//     [--screen <pipe path> [--fps <1-60>] [--max-size <W>x<H>] [--light] [--screen-required]] -- <encoder> <args…>
//   falatrace-helper version
import Foundation

setvbuf(stderr, nil, _IONBF, 0)

func usage(_ message: String) -> Never {
  logEvent("usage", ["message": message])
  exit(ExitCode.usage)
}

var arguments = Array(CommandLine.arguments.dropFirst())
guard !arguments.isEmpty else { usage("command required: devices, watch, calendar, notify, capture or version") }
let command = arguments.removeFirst()

switch command {
case "version":
  print(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "development")
case "devices":
  writeJSON(devicesReport())
case "watch":
  guard arguments.isEmpty else { usage("watch takes no options") }
  watchProcesses()
case "calendar":
  var from: Date?
  var to: Date?
  var output: String?
  while !arguments.isEmpty {
    let argument = arguments.removeFirst()
    if argument == "--output" {
      guard !arguments.isEmpty, arguments[0].hasPrefix("/") else { usage("--output needs an absolute path") }
      output = arguments.removeFirst()
      continue
    }
    guard argument == "--from" || argument == "--to" else { usage("unknown option \(argument)") }
    guard !arguments.isEmpty, let date = parseCalendarDate(arguments.removeFirst()) else { usage("\(argument) needs an ISO 8601 time") }
    if argument == "--from" { from = date } else { to = date }
  }
  guard let from, let to, to > from, to.timeIntervalSince(from) <= 24 * 60 * 60 else { usage("calendar needs --from and --to, at most 24 hours apart") }
  calendarEvents(from: from, to: to, output: output)
case "notify":
  var options = NotifyOptions()
  while !arguments.isEmpty {
    let argument = arguments.removeFirst()
    guard !arguments.isEmpty else { usage("\(argument) needs a value") }
    let value = arguments.removeFirst()
    switch argument {
    case "--title": options.title = String(value.prefix(200))
    case "--body": options.body = String(value.prefix(1000))
    case "--action":
      guard let split = value.firstIndex(of: "="), split != value.startIndex, options.actions.count < 4 else { usage("--action needs <id>=<label>") }
      options.actions.append((id: String(value[..<split]), label: String(value[value.index(after: split)...].prefix(48))))
    case "--timeout":
      guard let seconds = TimeInterval(value), seconds >= 0, seconds <= 3600 else { usage("--timeout needs 0 to 3600 seconds") }
      options.timeout = seconds
    case "--output":
      guard value.hasPrefix("/") else { usage("--output needs an absolute path") }
      options.output = value
    default:
      usage("unknown option \(argument)")
    }
  }
  guard !options.title.isEmpty else { usage("notify needs --title") }
  showNotification(options)
case "capture":
  var options = CaptureOptions()
  var screen = ScreenOptions()
  while !arguments.isEmpty {
    let argument = arguments.removeFirst()
    switch argument {
    case "--microphone":
      guard !arguments.isEmpty else { usage("--microphone needs a device UID or default") }
      options.microphone = arguments.removeFirst()
    case "--desktop":
      options.desktop = true
    case "--status-file":
      guard !arguments.isEmpty else { usage("--status-file needs a path") }
      options.statusPath = arguments.removeFirst()
    case "--parent-pid":
      guard !arguments.isEmpty, let pid = Int32(arguments.removeFirst()), pid > 1 else { usage("--parent-pid needs a process id") }
      options.parentPID = pid
    case "--screen":
      guard !arguments.isEmpty, arguments[0].hasPrefix("/") else { usage("--screen needs an absolute path") }
      screen.pipePath = arguments.removeFirst()
    case "--fps":
      guard !arguments.isEmpty, let value = Int(arguments.removeFirst()), (1...60).contains(value) else { usage("--fps needs 1 to 60") }
      screen.framesPerSecond = value
    case "--max-size":
      let size = arguments.isEmpty ? [] : arguments.removeFirst().split(separator: "x").compactMap { Int($0) }
      guard size.count == 2, size.allSatisfy({ (64...4096).contains($0) }) else { usage("--max-size needs <width>x<height>") }
      screen.maxWidth = size[0]
      screen.maxHeight = size[1]
    case "--light":
      screen.quality = 0.06
    case "--screen-required":
      screen.required = true
    case "--":
      options.command = arguments
      arguments = []
    default:
      usage("unknown option \(argument)")
    }
  }
  guard options.microphone != nil || options.desktop else { usage("nothing to capture: pass --microphone or --desktop") }
  guard let encoder = options.command.first, encoder.hasPrefix("/") else { usage("an absolute encoder command is required after --") }
  if !screen.pipePath.isEmpty { options.screen = screen }
  CaptureSession(options).run()
default:
  usage("unknown command \(command)")
}
