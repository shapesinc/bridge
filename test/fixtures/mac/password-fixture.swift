// One window with a name field and an AppKit password field that starts out filled.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 200, y: 300, width: 360, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Password Fixture"
let name = NSTextField(frame: NSRect(x: 20, y: 90, width: 300, height: 24))
name.setAccessibilityLabel("Name")
let password = NSSecureTextField(frame: NSRect(x: 20, y: 40, width: 300, height: 24))
password.setAccessibilityLabel("Password")
password.stringValue = "fixture-start"
window.contentView!.addSubview(name)
window.contentView!.addSubview(password)
window.makeKeyAndOrderFront(nil)
if CommandLine.arguments[2] == "password" { window.makeFirstResponder(password) }
// The test reads what the fields really hold, not what accessibility says.
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    let live = (window.firstResponder as? NSTextView)?.delegate as? NSTextField
    _ = live?.currentEditor()
    let held = ["name": name.stringValue, "password": password.stringValue]
    try? JSONSerialization.data(withJSONObject: held).write(to: URL(fileURLWithPath: CommandLine.arguments[1]), options: .atomic)
}
app.run()
