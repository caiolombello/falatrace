// `calendar --from <ISO 8601> --to <ISO 8601> [--output <path>]`: the events of the macOS Calendar (every account added
// to it) overlapping the window, for meeting titles, invited names and reminders.
//
//   {"version":1,"access":"authorized","calendars":4,"events":[{"id":…,"seriesId":…,"title":…,"start":<ms>,"end":<ms>,
//     "recurring":true,"attendees":[{"name":…,"self":false}],"invitees":3,"selfInvited":true,"selfDeclined":false}]}
//
// Only names leave the helper, never e-mail addresses. All-day, cancelled and untitled events are left
// out. The first query asks for the Calendar permission; without it `access` says why and `events` is empty.
import EventKit
import Foundation

private func accessName(_ status: EKAuthorizationStatus) -> String {
  switch status {
  case .fullAccess: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .writeOnly: return "write-only"
  case .notDetermined: return "undetermined"
  @unknown default: return "undetermined"
  }
}

/// Asks once when the person has not decided yet; the answer is remembered by the system.
private func requestAccess(_ store: EKEventStore) -> EKAuthorizationStatus {
  let status = EKEventStore.authorizationStatus(for: .event)
  guard status == .notDetermined else { return status }
  let done = DispatchSemaphore(value: 0)
  store.requestFullAccessToEvents { _, error in
    if let error { logEvent("calendar-access-error", ["message": String(describing: error).prefix(300).description]) }
    done.signal()
  }
  // The person may take a while to answer the system prompt.
  _ = done.wait(timeout: .now() + 180)
  return EKEventStore.authorizationStatus(for: .event)
}

private func milliseconds(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded()) }

private func eventJSON(_ event: EKEvent) -> [String: Any]? {
  guard !event.isAllDay, event.status != .canceled,
    let start = event.startDate, let end = event.endDate, end > start,
    let title = event.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty
  else { return nil }
  let calendar = event.calendar?.calendarIdentifier ?? "calendar"
  // The iCalendar UID survives a resync; the local identifier is the fallback.
  let uid = event.calendarItemExternalIdentifier ?? event.calendarItemIdentifier
  let series = "eventkit:\(calendar)\n\(uid)"
  let recurring = event.hasRecurrenceRules || event.isDetached
  let occurrence = milliseconds(event.occurrenceDate ?? start)
  let participants = event.attendees ?? []
  var attendees: [[String: Any]] = []
  var selfInvited = event.organizer?.isCurrentUser ?? false
  var selfDeclined = false
  for participant in participants {
    if participant.isCurrentUser {
      selfInvited = true
      if participant.participantStatus == .declined { selfDeclined = true }
    }
    if let name = participant.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty, !name.contains("@") {
      attendees.append(["name": name, "self": participant.isCurrentUser])
    }
  }
  var json: [String: Any] = [
    "id": recurring ? "\(series)\n\(occurrence)" : series,
    "title": title,
    "start": milliseconds(start),
    "end": milliseconds(end),
    "recurring": recurring,
    "attendees": attendees,
    "invitees": participants.count,
    "selfInvited": selfInvited,
    "selfDeclined": selfDeclined,
  ]
  if recurring { json["seriesId"] = series }
  return json
}

/// Launched through `open`, the helper has no pipe back to the CLI: the result goes to a file, written
/// whole and then renamed, so a reader never sees half of it.
private func deliver(_ value: [String: Any], to output: String?) {
  guard let output else { return writeJSON(value) }
  guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { exit(ExitCode.setupFailed) }
  let partial = output + ".partial"
  guard FileManager.default.createFile(atPath: partial, contents: data, attributes: [.posixPermissions: 0o600]),
    rename(partial, output) == 0
  else {
    logEvent("calendar-output-failed", ["path": output])
    exit(ExitCode.setupFailed)
  }
}

func calendarEvents(from: Date, to: Date, output: String?) {
  let store = EKEventStore()
  let status = requestAccess(store)
  guard status == .fullAccess else {
    deliver(["version": 1, "access": accessName(status), "calendars": 0, "events": []], to: output)
    return
  }
  let calendars = store.calendars(for: .event)
  let predicate = store.predicateForEvents(withStart: from, end: to, calendars: nil)
  let events = store.events(matching: predicate)
    .sorted { ($0.startDate ?? .distantPast) < ($1.startDate ?? .distantPast) }
    .prefix(1000)
    .compactMap(eventJSON)
  deliver(["version": 1, "access": "authorized", "calendars": calendars.count, "events": events], to: output)
}

func parseCalendarDate(_ value: String) -> Date? {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let date = formatter.date(from: value) { return date }
  formatter.formatOptions = [.withInternetDateTime]
  return formatter.date(from: value)
}
