// Looks at the Quick Note window the way a person sees it, for the Quick
// Note window check on GitHub's Macs (never anyone's own Mac).
//
//   window-probe info <pid>          the window's id, bounds and title, as JSON
//   window-probe buttons <pid>       whether macOS shows its close, minimize
//                                    and zoom buttons (needs Accessibility)
//   window-probe drag x y dx dy      press at (x, y), move by (dx, dy), release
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
default:
  print("usage: window-probe info|buttons <pid> | drag x y dx dy")
  exit(2)
}
