// `notify --title <text> [--body <text>] [--action <id>=<label>]… [--timeout <seconds>] [--output <path>]`: a
// Notification Center notice from "FalaTrace", with buttons, waiting for the choice.
//
//   {"version":1,"access":"authorized","shown":true,"choice":"open"}
//
// `choice` is the button's id, "default" for a click on the notice itself, or null when it timed out or
// was dismissed. With `--timeout 0` the notice is only posted (no waiting, no choice). The first notice
// asks for the Notifications permission; without it `access` says why and nothing is shown.
import AppKit
import Foundation
import UserNotifications

struct NotifyOptions {
  var title = ""
  var body = ""
  var actions: [(id: String, label: String)] = []
  var timeout: TimeInterval = 60
  var output: String?
}

private func accessName(_ status: UNAuthorizationStatus) -> String {
  switch status {
  case .authorized, .provisional, .ephemeral: return "authorized"
  case .denied: return "denied"
  case .notDetermined: return "undetermined"
  @unknown default: return "undetermined"
  }
}

/// The system hands a click to any running instance of the app, not always to the one that posted the
/// notice. An instance that gets someone else's answer leaves it here (a private folder of this user's),
/// where the instance waiting for it picks it up.
private let mailbox = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("falatrace-notify", isDirectory: true)

private func prepareMailbox() {
  try? FileManager.default.createDirectory(at: mailbox, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  // Answers nobody picked up (their helper ended first) go after a day.
  let old = Date().addingTimeInterval(-24 * 60 * 60)
  for file in (try? FileManager.default.contentsOfDirectory(at: mailbox, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
    if let modified = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, modified < old {
      try? FileManager.default.removeItem(at: file)
    }
  }
}

private func choiceName(_ response: UNNotificationResponse) -> String? {
  switch response.actionIdentifier {
  case UNNotificationDefaultActionIdentifier: return "default"
  case UNNotificationDismissActionIdentifier: return nil
  default: return response.actionIdentifier
  }
}

/// Request identifiers are UUIDs made by the helper; anything else is not ours to file.
private func mailboxFile(_ request: String) -> URL? {
  UUID(uuidString: request) == nil ? nil : mailbox.appendingPathComponent(request + ".json")
}

private func leaveAnswer(_ request: String, _ choice: String?) {
  guard let file = mailboxFile(request),
    let data = try? JSONSerialization.data(withJSONObject: ["choice": choice.map { $0 as Any } ?? NSNull()])
  else { return }
  let partial = file.path + ".partial"
  if FileManager.default.createFile(atPath: partial, contents: data, attributes: [.posixPermissions: 0o600]) { _ = rename(partial, file.path) }
}

/// The answer another instance left for this request, if any (taken out of the mailbox).
private func takeAnswer(_ request: String) -> (found: Bool, choice: String?) {
  guard let file = mailboxFile(request), let data = try? Data(contentsOf: file) else { return (false, nil) }
  try? FileManager.default.removeItem(at: file)
  let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  return (true, value?["choice"] as? String)
}

private final class NotifyWaiter: NSObject, UNUserNotificationCenterDelegate {
  let request: String
  var answered = false
  var choice: String?

  init(request: String) { self.request = request }

  /// Answered here, or by another instance through the mailbox.
  func check() -> Bool {
    if answered { return true }
    let (found, choice) = takeAnswer(request)
    if found {
      self.choice = choice
      answered = true
    }
    return answered
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let identifier = response.notification.request.identifier
    if identifier == request {
      choice = choiceName(response)
      answered = true
    } else {
      leaveAnswer(identifier, choiceName(response))
    }
    completionHandler()
  }
}

/// Runs the main loop (the system answers through it) until `done` or the deadline.
private func spin(until deadline: Date, _ done: () -> Bool) {
  while !done() && Date() < deadline {
    _ = RunLoop.main.run(mode: .default, before: min(deadline, Date().addingTimeInterval(0.2)))
  }
}

/// Same contract as the calendar's: written whole, then renamed.
private func deliverNotify(_ value: [String: Any], to output: String?) {
  guard let output else { return writeJSON(value) }
  guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { exit(ExitCode.setupFailed) }
  let partial = output + ".partial"
  guard FileManager.default.createFile(atPath: partial, contents: data, attributes: [.posixPermissions: 0o600]),
    rename(partial, output) == 0
  else {
    logEvent("notify-output-failed", ["path": output])
    exit(ExitCode.setupFailed)
  }
}

func showNotification(_ options: NotifyOptions) {
  // A running application is what the system hands a click to; it stays out of the Dock and menu bar.
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  app.finishLaunching()
  prepareMailbox()
  let center = UNUserNotificationCenter.current()
  let identifier = UUID().uuidString
  let waiter = NotifyWaiter(request: identifier)
  center.delegate = waiter
  if let output = options.output {
    // Tells the caller this helper is alive and waiting, so it waits for the answer as long as it lives.
    FileManager.default.createFile(atPath: output + ".pid", contents: Data("\(getpid())\n".utf8), attributes: [.posixPermissions: 0o600])
  }

  var status: UNAuthorizationStatus?
  center.requestAuthorization(options: [.alert, .sound]) { _, error in
    if let error { logEvent("notify-access-error", ["message": String(describing: error).prefix(300).description]) }
    center.getNotificationSettings { settings in DispatchQueue.main.async { status = settings.authorizationStatus } }
  }
  // The person may take a while to answer the system prompt.
  spin(until: Date().addingTimeInterval(180)) { status != nil }
  let access = status.map(accessName) ?? "undetermined"
  guard access == "authorized" else {
    deliverNotify(["version": 1, "access": access, "shown": false, "choice": NSNull()], to: options.output)
    return
  }

  let content = UNMutableNotificationContent()
  content.title = options.title
  content.body = options.body
  content.sound = .default
  // Notification Center stacks notices by thread: plain notices (a call started, a recording processed)
  // stay apart from the ones with buttons, so a click on the stack never lands on the wrong notice.
  content.threadIdentifier = options.actions.isEmpty ? "notice" : "actions:" + options.actions.map(\.id).joined(separator: ",")
  if !options.actions.isEmpty {
    // Categories are the app's, shared by every notice: one per set of buttons, kept alongside the others.
    let category = "actions:" + options.actions.map { "\($0.id)=\($0.label)" }.joined(separator: "\n")
    content.categoryIdentifier = category
    let actions = options.actions.map { UNNotificationAction(identifier: $0.id, title: $0.label, options: []) }
    var registered = false
    center.getNotificationCategories { existing in
      let others = existing.filter { $0.identifier != category }.prefix(30)
      center.setNotificationCategories(Set(others).union([
        UNNotificationCategory(identifier: category, actions: actions, intentIdentifiers: [], options: [.customDismissAction])
      ]))
      DispatchQueue.main.async { registered = true }
    }
    spin(until: Date().addingTimeInterval(10)) { registered }
  }

  var posted: Bool?
  center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil)) { error in
    if let error { logEvent("notify-failed", ["message": String(describing: error).prefix(300).description]) }
    DispatchQueue.main.async { posted = error == nil }
  }
  spin(until: Date().addingTimeInterval(15)) { posted != nil }
  guard posted == true else {
    deliverNotify(["version": 1, "access": access, "shown": false, "choice": NSNull()], to: options.output)
    return
  }
  if options.timeout > 0 {
    spin(until: Date().addingTimeInterval(options.timeout)) { waiter.check() }
    // An unanswered notice goes away with the wait, like it does on Linux.
    if !waiter.answered {
      center.removeDeliveredNotifications(withIdentifiers: [identifier])
      spin(until: Date().addingTimeInterval(0.5)) { false }
    }
  }
  deliverNotify(["version": 1, "access": access, "shown": true, "choice": waiter.choice ?? NSNull()], to: options.output)
}
