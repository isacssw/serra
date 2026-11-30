// real-click <x> <y>: one left click at screen points (top-left origin), posted to the window server as a person's
// mouse would. Prints "trusted=false" when this process has no Accessibility access: then macOS drops the click.
import ApplicationServices
import Foundation

let args = CommandLine.arguments
guard args.count == 3, let x = Double(args[1]), let y = Double(args[2]) else {
  FileHandle.standardError.write("usage: real-click <x> <y>\n".data(using: .utf8)!)
  exit(2)
}
let at = CGPoint(x: x, y: y)
let source = CGEventSource(stateID: .hidSystemState)
for (type, pause) in [(CGEventType.mouseMoved, 80_000), (.leftMouseDown, 60_000), (.leftMouseUp, 0)] {
  CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: .left)!.post(tap: .cghidEventTap)
  usleep(useconds_t(pause))
}
print("trusted=\(AXIsProcessTrusted())")
