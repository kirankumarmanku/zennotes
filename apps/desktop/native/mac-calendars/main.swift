import AppKit
import EventKit
import Foundation

// zotly-calendars: the Mac Calendar app's calendars (iCloud, Google,
// Exchange, On My Mac, subscribed), read-only, for the desktop app's
// meeting notes. The app's main process runs it from Contents/MacOS, so
// macOS asks about calendar access in the app's name, with the app's
// NSCalendarsFullAccessUsageDescription.
//
// Only reads: nothing here creates, changes, answers or deletes an event.
//
// Commands (one per run), each printing one JSON object on stdout:
//   access           {"access": "<word>"}
//   request-access   asks macOS once; {"access": "<word>"}
//   calendars        {"calendars": [{id, name, account?, color?}]}
//   events           reads {fromIso, toIso, calendarIds} on stdin;
//                    {"events": [bridge-contract DeviceCalendarEvent]}
// A failure prints {"error": "<sentence>"} and exits 1.

/// Most events one read hands to the app (a year of a busy calendar).
let maxEvents = 3000

/// Raw values, so the same code reads macOS 13's `.authorized` and macOS
/// 14's `.fullAccess` (both 3) and `.writeOnly` (4).
func accessWord() -> String {
    switch EKEventStore.authorizationStatus(for: .event).rawValue {
    case 0: return "not-determined"
    case 1: return "restricted"
    case 2: return "denied"
    case 3: return "granted"
    case 4: return "write-only"
    default: return "denied"
    }
}

func emit(_ object: [String: Any], status: Int32 = 0) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: []))
        ?? Data("{\"error\":\"The calendar answer could not be written.\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(status)
}

func fail(_ message: String) -> Never {
    emit(["error": message], status: 1)
}

let isoOut: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    formatter.timeZone = TimeZone(identifier: "UTC")
    return formatter
}()

/// `YYYY-MM-DD` in the Mac's zone: an all-day event's own day.
func day(_ date: Date) -> String {
    let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 1970, parts.month ?? 1, parts.day ?? 1)
}

func instant(_ date: Date, allDay: Bool) -> String {
    allDay ? day(date) : isoOut.string(from: date)
}

func parseDate(_ text: String?) -> Date? {
    guard let text = text else { return nil }
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = withFraction.date(from: text) { return date }
    return ISO8601DateFormatter().date(from: text)
}

func hex(_ color: NSColor?) -> String? {
    guard let rgb = color?.usingColorSpace(.sRGB) else { return nil }
    func byte(_ value: CGFloat) -> Int { Int((min(max(value, 0), 1) * 255).rounded()) }
    return String(format: "#%02x%02x%02x", byte(rgb.redComponent), byte(rgb.greenComponent), byte(rgb.blueComponent))
}

func person(_ participant: EKParticipant) -> [String: Any] {
    var entry: [String: Any] = [:]
    if let name = participant.name, !name.isEmpty { entry["name"] = name }
    let address = participant.url.absoluteString
    if address.lowercased().hasPrefix("mailto:") {
        let email = String(address.dropFirst("mailto:".count)).removingPercentEncoding ?? ""
        if !email.isEmpty { entry["email"] = email }
    }
    return entry
}

func eventEntry(_ event: EKEvent) -> [String: Any] {
    let allDay = event.isAllDay
    let external: String = event.calendarItemExternalIdentifier ?? ""
    let uid: String = external.isEmpty ? event.calendarItemIdentifier : external
    let recurring: Bool = event.hasRecurrenceRules
    let original: Date = event.occurrenceDate ?? event.startDate ?? Date()
    let start: Date = event.startDate ?? original
    // EventKit ends an all-day event at 23:59:59 of its last day; the app,
    // like an .ics file, reads the end as the next day.
    let end: Date = event.endDate ?? start
    let rawTitle: String = event.title ?? ""
    var entry: [String: Any] = [
        "calendarId": event.calendar?.calendarIdentifier ?? "",
        "uid": uid,
        "key": recurring ? "\(uid)@\(instant(original, allDay: allDay))" : uid,
        "title": rawTitle.isEmpty ? "Untitled event" : rawTitle,
        "start": instant(start, allDay: allDay),
        "end": allDay ? day(end.addingTimeInterval(1)) : instant(end, allDay: false),
        "allDay": allDay,
        "recurring": recurring,
        "attendees": (event.attendees ?? []).map(person)
    ]
    if let location = event.location, !location.isEmpty { entry["location"] = location }
    if let notes = event.notes, !notes.isEmpty { entry["description"] = String(notes.prefix(20_000)) }
    if let url = event.url?.absoluteString { entry["url"] = url }
    if let organizer = event.organizer { entry["organizer"] = person(organizer) }
    return entry
}

let arguments = CommandLine.arguments
guard arguments.count == 2 else { fail("Run with one of: access, request-access, calendars, events.") }

switch arguments[1] {
case "access":
    emit(["access": accessWord()])

case "request-access":
    if accessWord() != "not-determined" { emit(["access": accessWord()]) }
    let store = EKEventStore()
    let done: (Bool, Error?) -> Void = { _, _ in
        DispatchQueue.main.async { emit(["access": accessWord()]) }
    }
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents(completion: done)
    } else {
        store.requestAccess(to: .event, completion: done)
    }
    dispatchMain()

case "calendars":
    guard accessWord() == "granted" else { emit(["calendars": [Any]()]) }
    let store = EKEventStore()
    let list: [[String: Any]] = store.calendars(for: .event).map { calendar in
        var entry: [String: Any] = ["id": calendar.calendarIdentifier, "name": calendar.title]
        if let account = calendar.source?.title, !account.isEmpty { entry["account"] = account }
        if let color = hex(calendar.color) { entry["color"] = color }
        return entry
    }
    emit(["calendars": list])

case "events":
    guard accessWord() == "granted" else { fail("Calendar access is off for this app.") }
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard
        let request = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any],
        let from = parseDate(request["fromIso"] as? String),
        let to = parseDate(request["toIso"] as? String),
        to > from
    else { fail("That date range is not valid.") }
    let wanted = Set((request["calendarIds"] as? [String]) ?? [])
    let store = EKEventStore()
    let calendars = store.calendars(for: .event).filter { wanted.contains($0.calendarIdentifier) }
    if calendars.isEmpty { emit(["events": [Any]()]) }
    let predicate = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
    let found = store.events(matching: predicate)
        .sorted { $0.startDate < $1.startDate }
        .prefix(maxEvents)
    emit(["events": found.map(eventEntry)])

default:
    fail("Run with one of: access, request-access, calendars, events.")
}
