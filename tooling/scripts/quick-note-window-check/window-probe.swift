// Looks at the Quick Note window the way a person sees it, for the Quick
// Note window check on GitHub's Macs (never anyone's own Mac).
//
//   window-probe info <pid>          the window's id, bounds and title, as JSON
//   window-probe buttons <pid>       whether macOS shows its close, minimize
//                                    and zoom buttons (needs Accessibility)
//   window-probe drag x y dx dy      press at (x, y), move by (dx, dy), release
//   window-probe click x y           a real left click at (x, y)
//   window-probe rightclick x y      a real right click at (x, y)
//   window-probe key <code> [cmd] [shift]   a real key press by key code
//   window-probe type <text>         real typing
//   window-probe front               the app macOS calls frontmost
//   window-probe menus <pid>         the pid's menu windows on screen
import AppKit
import ApplicationServices
import Foundation

func emit(_ value: Any) {
  let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  print(String(data: data, encoding: .utf8)!)
  fflush(stdout)
}

func quickNoteWindow(_ pid: pid_t) -> [String: Any]? {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  // Every app process shares one pid tree; the window whose owner is pid or a
  // child, layer above normal, about 620 wide, is the Quick Note panel.
  let mine = list.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid }
  let pick = mine.first { w in
    let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let width = (b["Width"] as? Double) ?? 0
    return width >= 400 && width <= 1200 && ((w[kCGWindowName as String] as? String)?.contains("Quick") ?? false)
  } ?? mine.first { w in
    ((w[kCGWindowLayer as String] as? Int) ?? 0) > 0
  }
  return pick
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "info":
  let pid = pid_t(args[2])!
  let all = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid }
    .map { w -> [String: Any] in
      [
        "id": w[kCGWindowNumber as String] ?? 0,
        "name": w[kCGWindowName as String] ?? "",
        "layer": w[kCGWindowLayer as String] ?? 0,
        "bounds": w[kCGWindowBounds as String] ?? [:],
      ]
    }
  emit(["windows": all, "trusted": AXIsProcessTrusted()] as [String: Any])
case "buttons":
  let pid = pid_t(args[2])!
  let app = AXUIElementCreateApplication(pid)
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  var out: [[String: Any]] = []
  for window in (value as? [AXUIElement]) ?? [] {
    var title: CFTypeRef?
    AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &title)
    var row: [String: Any] = ["title": (title as? String) ?? ""]
    for (name, attr) in [("close", kAXCloseButtonAttribute), ("minimize", kAXMinimizeButtonAttribute), ("zoom", kAXZoomButtonAttribute)] {
      var button: CFTypeRef?
      if AXUIElementCopyAttributeValue(window, attr as CFString, &button) == .success, let b = button {
        // A hidden button is still in the tree; what matters is whether it shows.
        var hidden: CFTypeRef?
        let el = b as! AXUIElement
        var size: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &size)
        let hiddenErr = AXUIElementCopyAttributeValue(el, "AXHidden" as CFString, &hidden)
        var sz = CGSize.zero
        if let s = size { AXValueGetValue(s as! AXValue, .cgSize, &sz) }
        let shown: Any = hiddenErr == .success ? ((hidden as? Bool) ?? false) as Any : NSNull()
        row[name] = ["present": true, "hidden": shown, "width": Double(sz.width)] as [String: Any]
      } else {
        row[name] = ["present": false] as [String: Any]
      }
    }
    out.append(row)
  }
  emit(["trusted": AXIsProcessTrusted(), "error": Int(err.rawValue), "windows": out] as [String: Any])
case "drag":
  let x = Double(args[2])!, y = Double(args[3])!, dx = Double(args[4])!, dy = Double(args[5])!
  let src = CGEventSource(stateID: .hidSystemState)
  func post(_ type: CGEventType, _ px: Double, _ py: Double) {
    CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: CGPoint(x: px, y: py), mouseButton: .left)?
      .post(tap: .cghidEventTap)
  }
  post(.mouseMoved, x, y)
  usleep(150_000)
  post(.leftMouseDown, x, y)
  usleep(150_000)
  for i in 1...20 {
    post(.leftMouseDragged, x + dx * Double(i) / 20, y + dy * Double(i) / 20)
    usleep(25_000)
  }
  usleep(150_000)
  post(.leftMouseUp, x + dx, y + dy)
  usleep(300_000)
  emit(["dragged": true, "trusted": AXIsProcessTrusted()] as [String: Any])
case "click", "rightclick":
  let x = Double(args[2])!, y = Double(args[3])!
  let right = args[1] == "rightclick"
  let src = CGEventSource(stateID: .hidSystemState)
  let point = CGPoint(x: x, y: y)
  CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(150_000)
  CGEvent(mouseEventSource: src, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: point, mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
  usleep(80_000)
  CGEvent(mouseEventSource: src, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: point, mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
  usleep(300_000)
  emit(["clicked": true, "right": right] as [String: Any])
case "key":
  // The modifier keys go down and up as real keys too, so macOS never thinks
  // ⌘ is still held for the keys that follow.
  let code = CGKeyCode(args[2])!
  let cmd = args.contains("cmd"), shift = args.contains("shift")
  let src = CGEventSource(stateID: .privateState)
  func press(_ key: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
    let e = CGEvent(keyboardEventSource: src, virtualKey: key, keyDown: down)
    e?.flags = flags
    e?.post(tap: .cghidEventTap)
    usleep(40_000)
  }
  var held: CGEventFlags = []
  if cmd { held.insert(.maskCommand); press(55, true, held) }
  if shift { held.insert(.maskShift); press(56, true, held) }
  press(code, true, held)
  press(code, false, held)
  if shift { held.remove(.maskShift); press(56, false, held) }
  if cmd { held.remove(.maskCommand); press(55, false, held) }
  usleep(250_000)
  emit(["key": Int(code), "cmd": cmd, "shift": shift] as [String: Any])
case "type":
  let text = args.count > 2 ? args[2] : ""
  let src = CGEventSource(stateID: .privateState)
  for ch in text.utf16 {
    var c = ch
    let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
    down?.flags = []
    down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
    down?.post(tap: .cghidEventTap)
    let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
    up?.flags = []
    up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
    up?.post(tap: .cghidEventTap)
    usleep(40_000)
  }
  usleep(250_000)
  emit(["typed": text] as [String: Any])
case "front":
  let app = NSWorkspace.shared.frontmostApplication
  emit(["name": app?.localizedName ?? "", "pid": Int(app?.processIdentifier ?? 0)] as [String: Any])
case "menus":
  let pid = pid_t(args[2])!
  let menus = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
    // Menus sit at the pop-up menu level (101); the pinned panel sits higher.
    .filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ((($0[kCGWindowLayer as String] as? Int) ?? 0) == 101) }
    .map { w -> [String: Any] in
      ["layer": w[kCGWindowLayer as String] ?? 0, "bounds": w[kCGWindowBounds as String] ?? [:]]
    }
  emit(["menus": menus] as [String: Any])
default:
  print("usage: window-probe info|buttons <pid> | drag x y dx dy | click|rightclick x y | key code [cmd] [shift] | type text | front | menus <pid>")
  exit(2)
}
