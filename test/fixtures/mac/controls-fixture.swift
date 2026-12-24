// A long scrolling text, a field that refuses digits, and a second window
// that hides behind the first as a tab.
import AppKit

// Accessibility calls succeed on it either way, as in apps that validate input.
final class LettersField: NSView {
    var held = ""
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilityLabel() -> String? { "Letters" }
    override func accessibilityValue() -> Any? { held }
    override func setAccessibilityValue(_ value: Any?) {
        let text = (value as? String) ?? ""
        if text.rangeOfCharacter(from: .decimalDigits) == nil { held = text }
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
func window(_ title: String) -> NSWindow {
    let w = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 420, height: 360), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    w.title = title; w.tabbingIdentifier = "controls"; w.tabbingMode = .preferred
    return w
}
let front = window("Front Tab"), hidden = window("Hidden Tab")
let scroll = NSScrollView(frame: NSRect(x: 10, y: 60, width: 400, height: 250))
scroll.hasVerticalScroller = true
let rows = NSTextView(frame: NSRect(x: 0, y: 0, width: 380, height: 250))
rows.string = (0..<400).map { "row \($0)" }.joined(separator: "\n")
rows.isEditable = false
scroll.documentView = rows
let field = LettersField(frame: NSRect(x: 10, y: 20, width: 300, height: 24))
front.contentView!.addSubview(scroll)
let agree = NSButton(checkboxWithTitle: "Agree", target: nil, action: nil)
agree.frame = NSRect(x: 320, y: 20, width: 90, height: 24)
agree.state = .on
front.contentView!.addSubview(agree)
let total = NSTextField(labelWithString: "Total: 42 tickets")
total.frame = NSRect(x: 10, y: 320, width: 300, height: 20)
front.contentView!.addSubview(total)
front.contentView!.addSubview(field)
let secret = NSButton(title: "Behind", target: nil, action: nil)
secret.frame = NSRect(x: 20, y: 20, width: 120, height: 30)
hidden.contentView!.addSubview(secret)
front.makeKeyAndOrderFront(nil)
front.addTabbedWindow(hidden, ordered: .above)
front.makeKeyAndOrderFront(nil)
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    let held: [String: Any] = ["letters": field.held, "top": scroll.contentView.bounds.minY]
    try? JSONSerialization.data(withJSONObject: held).write(to: URL(fileURLWithPath: CommandLine.arguments[1]), options: .atomic)
}
app.run()
