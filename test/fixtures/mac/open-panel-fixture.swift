// An owned test app for test/mac-computer-native.test.js: two windows with the
// same frame (like two browser windows) and an Open panel as a sheet on the
// one behind. Writes the chosen file's path to argv[1]; the panel starts in
// the folder argv[2].
import AppKit

final class Delegate: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    func make(_ title: String, _ labels: [String]) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 120, y: 160, width: 760, height: 560),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = title; window.isReleasedWhenClosed = false
        for (index, label) in labels.enumerated() {
            let button = NSButton(title: label, target: nil, action: nil)
            button.frame = NSRect(x: 20 + index * 170, y: 500, width: 160, height: 30)
            window.contentView?.addSubview(button)
        }
        windows.append(window); return window
    }
    func applicationDidFinishLaunching(_ note: Notification) {
        let out = CommandLine.arguments[1], folder = CommandLine.arguments[2]
        let target = make("Fixture Target", ["Target One", "Target Two"])
        let decoy = make("Fixture Decoy", ["Decoy One", "Decoy Two", "Decoy Three"])
        target.orderFront(nil); decoy.orderFront(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
            let panel = NSOpenPanel()
            panel.canChooseFiles = true; panel.allowsMultipleSelection = false
            panel.directoryURL = URL(fileURLWithPath: folder)
            panel.beginSheetModal(for: target) { response in
                let text = response == .OK ? (panel.url?.path ?? "none") : "cancelled"
                try? text.write(toFile: out, atomically: true, encoding: .utf8)
                NSApp.terminate(nil)
            }
            // The other window ends up in front, as when the person keeps using it.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { decoy.orderFront(nil) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { NSApp.terminate(nil) }
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
