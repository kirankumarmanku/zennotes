// Holds Option+Space the strict way some apps do (an exclusive Carbon hot
// key), for 30 seconds, so the probe can show what Zotly gets then.
import Carbon
import Foundation

var ref: EventHotKeyRef?
let id = EventHotKeyID(signature: OSType(0x5A4E5445), id: 1)
let status = RegisterEventHotKey(
  UInt32(kVK_Space), UInt32(optionKey), id, GetApplicationEventTarget(),
  OptionBits(kEventHotKeyExclusive), &ref)
print("[exclusive-holder] Option+Space status \(status)")
fflush(stdout)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 30))
