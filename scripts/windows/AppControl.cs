// One app's window: seen with PrintWindow and used through UI Automation, so it
// can be behind other windows and the person keeps their pointer, keyboard and
// front app. Anything only real input can do is refused as
// background_unavailable, with nothing sent; the whole screen remains for it.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static partial class Computer {
    private const int MaxElements = 200;
    private delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsHungAppWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out RECT value, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);

    private sealed class AppWindow {
        internal IntPtr Handle;
        internal int Pid;
        internal string Title, ClassName, Name, Exe, Started;
        internal bool Minimized;
        internal Rectangle Bounds;
        internal uint Id { get { return unchecked((uint)Handle.ToInt64()); } }
    }
    private sealed class Element {
        internal UIA.IUIAutomationElement Source;
        internal string Role, Label, Text;
        internal bool Enabled, Password, Selected, Focused;
        internal bool? On;
        internal Rectangle Frame;
    }

    private static string Clip(string text, int limit) {
        if (text == null) return null;
        text = new string(text.Select(c => Char.IsControl(c) ? ' ' : c).ToArray()).Trim();
        if (text.Length <= limit) return text.Length == 0 ? null : text;
        return text.Substring(0, Char.IsHighSurrogate(text[limit - 1]) ? limit - 1 : limit);
    }
    private static ControlFailure NeedsFront(string what) {
        return Fail("background_unavailable", what + " Nothing was sent. Observe the whole screen (observe without app) to do this with the real pointer and keyboard.");
    }

    // Front to back, as Windows stacks them: the windows a taskbar would show.
    private static List<AppWindow> AppWindows() {
        var found = new List<AppWindow>(); var processes = new Dictionary<int, string[]>();
        int session = Process.GetCurrentProcess().SessionId, own = Process.GetCurrentProcess().Id;
        EnumWindows(delegate(IntPtr handle, IntPtr data) {
            int cloaked; RECT rect; uint pid;
            if (!IsWindowVisible(handle) || (DwmGetWindowAttribute(handle, 14, out cloaked, 4) == 0 && cloaked != 0)) return true;
            long style = GetWindowLongPtr(handle, -20).ToInt64();
            bool listed = (style & 0x00040000) != 0; // WS_EX_APPWINDOW
            if (!listed && (style & (0x00000080 | 0x08000000)) != 0) return true; // tool window, or never activated
            if (GetWindowThreadProcessId(handle, out pid) == 0 || pid == 0 || pid > Int32.MaxValue || pid == own) return true;
            var text = new StringBuilder(512); GetWindowText(handle, text, text.Capacity);
            var kind = new StringBuilder(256); GetClassName(handle, kind, kind.Capacity);
            string className = kind.ToString();
            if (className == "Progman" || className == "WorkerW" || className == "Shell_TrayWnd" || className == "Shell_SecondaryTrayWnd") return true;
            // A dialog belongs to its owner's app; only an untitled popup is skipped.
            if (text.Length == 0 && GetWindow(handle, 4) != IntPtr.Zero) return true;
            bool minimized = IsIconic(handle);
            if (DwmGetWindowAttribute(handle, 9, out rect, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(handle, out rect)) return true;
            Rectangle bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
            if (!minimized && (bounds.Width < 80 || bounds.Height < 60)) return true;
            string[] process;
            if (!processes.TryGetValue((int)pid, out process)) processes[(int)pid] = process = Describe((int)pid, session);
            if (process == null) return true;
            // Store apps share one frame process, so their window names the app.
            string name = className == "ApplicationFrameWindow" && text.Length > 0 ? text.ToString() : process[0];
            found.Add(new AppWindow { Handle = handle, Pid = (int)pid, Title = Clip(text.ToString(), 120) ?? "", ClassName = className,
                Name = Clip(name, 80) ?? process[1], Exe = process[1], Started = process[2], Minimized = minimized, Bounds = bounds });
            return true;
        }, IntPtr.Zero);
        return found;
    }
    private static string[] Describe(int pid, int session) {
        try {
            using (Process process = Process.GetProcessById(pid)) {
                if (process.SessionId != session) return null;
                string file = null, name = null;
                IntPtr handle = OpenProcess(0x1000, false, (uint)pid);
                if (handle != IntPtr.Zero) try {
                    var path = new StringBuilder(1024); int size = path.Capacity;
                    if (QueryFullProcessImageName(handle, 0, path, ref size)) file = path.ToString();
                } finally { CloseHandle(handle); }
                try { if (file != null) name = FileVersionInfo.GetVersionInfo(file).FileDescription; } catch { }
                return new string[] { String.IsNullOrWhiteSpace(name) ? process.ProcessName : name,
                    (file == null ? process.ProcessName + ".exe" : Path.GetFileName(file)).ToLowerInvariant(),
                    process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture) };
            }
        } catch { return null; } // Another user's or a protected process: not this person's app to control.
    }

    private static Dictionary<string, object> Apps() {
        ActiveDesktop();
        IntPtr front = GetForegroundWindow();
        var apps = AppWindows().GroupBy(w => w.ClassName == "ApplicationFrameWindow" ? "frame " + w.Id : "app " + w.Pid).Take(60).Select(group => {
            AppWindow first = group.First();
            return Map("name", first.Name, "bundle_id", first.Exe, "frontmost", group.Any(w => w.Handle == front),
                "windows", group.Take(8).Select(w => Map("window_id", w.Id, "title", w.Title, "on_screen", !w.Minimized)).ToArray());
        }).ToArray();
        return Map("apps", apps);
    }
    private static bool Named(AppWindow window, string name) {
        name = name.Trim();
        return new string[] { window.Name, window.Exe, Path.GetFileNameWithoutExtension(window.Exe) }.Any(n => String.Equals(n, name, StringComparison.OrdinalIgnoreCase));
    }
    private static AppWindow FindWindow(string name, object windowId) {
        var windows = AppWindows();
        var matches = windows.Where(w => Named(w, name)).ToList();
        // "Chrome" is "Google Chrome" to a person: accept a part when it means one app.
        if (matches.Count == 0) {
            matches = windows.Where(w => w.Name.IndexOf(name.Trim(), StringComparison.OrdinalIgnoreCase) >= 0).ToList();
            if (matches.Select(w => w.Exe).Distinct().Count() > 1) matches.Clear();
        }
        if (matches.Count == 0) throw Fail("app_not_found", "No open app has that name. Use operation apps to list open apps, or observe the whole screen to open one.");
        if (windowId != null) {
            uint id = DisplayId(windowId);
            matches = matches.Where(w => w.Id == id).ToList();
            if (matches.Count == 0) throw Fail("desktop_changed", "That window closed. Observe the app again.");
        }
        AppWindow chosen = matches.FirstOrDefault(w => !w.Minimized);
        if (chosen == null) throw Fail("window_unavailable", "That window is minimized. Observe the whole screen and click it in the taskbar, or ask the person to show it.");
        return chosen;
    }

    private static UIA.IUIAutomation2 Automation() {
        var automation = (UIA.IUIAutomation2)new UIA.CUIAutomation8();
        automation.AutoSetFocus = 0;           // Never pull the window forward to act on it.
        automation.ConnectionTimeout = 3000;
        automation.TransactionTimeout = 5000;
        return automation;
    }
    private static readonly Dictionary<int, string> Roles = new Dictionary<int, string> {
        { 50000, "Button" }, { 50002, "CheckBox" }, { 50003, "ComboBox" }, { 50004, "TextField" }, { 50005, "Link" }, { 50007, "ListItem" },
        { 50011, "MenuItem" }, { 50013, "RadioButton" }, { 50015, "Slider" }, { 50016, "Stepper" }, { 50019, "Tab" }, { 50024, "TreeItem" },
        { 50029, "Cell" }, { 50030, "TextArea" }, { 50031, "SplitButton" }, { 50035, "ColumnHeader" }
    };
    private const int Bounding = 30001, ControlType = 30003, NameId = 30005, Enabled = 30010, IsPassword = 30019, Offscreen = 30022, ValueId = 30045, ScrollAvailable = 30034, Focus = 30008, IsSelected = 30079, ToggleState = 30086;

    private static UIA.IUIAutomationCondition Shown(UIA.IUIAutomation2 automation, UIA.IUIAutomationCondition what) {
        return automation.CreateAndCondition(what, automation.CreatePropertyCondition(Offscreen, false));
    }
    private static List<Element> Elements(UIA.IUIAutomation2 automation, IntPtr window) {
        UIA.IUIAutomationCondition types = null;
        foreach (int type in Roles.Keys) {
            var one = automation.CreatePropertyCondition(ControlType, type);
            types = types == null ? one : automation.CreateOrCondition(types, one);
        }
        var cache = automation.CreateCacheRequest();
        foreach (int property in new int[] { Bounding, ControlType, NameId, Enabled, IsPassword, ValueId, Focus, IsSelected, ToggleState }) cache.AddProperty(property);
        var found = automation.ElementFromHandle(window).FindAllBuildCache(UIA.TreeScope.TreeScope_Descendants, Shown(automation, types), cache);
        var result = new List<Element>();
        for (int i = 0; found != null && i < found.Length && result.Count < MaxElements; i++) {
            var source = found.GetElement(i); var rect = source.CachedBoundingRectangle;
            var frame = Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom);
            string role;
            if (frame.Width < 2 || frame.Height < 2 || !Roles.TryGetValue(source.CachedControlType, out role)) continue;
            bool password = source.CachedIsPassword != 0;
            result.Add(new Element { Source = source, Role = password ? "SecureTextField" : role, Password = password, Label = Clip(source.CachedName, 80),
                Text = password ? null : Clip(source.GetCachedPropertyValue(ValueId) as string, 80), Enabled = source.CachedIsEnabled != 0, Frame = frame,
                // Properties a control doesn't have come back as a marker object, not a bool or int.
                Focused = source.CachedHasKeyboardFocus != 0, Selected = Equals(source.GetCachedPropertyValueEx(IsSelected, 1), true),
                On = Toggled(source.GetCachedPropertyValueEx(ToggleState, 1)) });
        }
        return result;
    }
    private static bool? Toggled(object state) { return state is int ? (bool?)((int)state == 1) : null; }
    // Text the window shows that no listed element already says, within a budget.
    private static string[] WindowText(UIA.IUIAutomation2 automation, AppWindow window, List<Element> listed) {
        var cache = automation.CreateCacheRequest(); cache.AddProperty(NameId); cache.AddProperty(Bounding);
        var found = automation.ElementFromHandle(window.Handle).FindAllBuildCache(UIA.TreeScope.TreeScope_Descendants,
            Shown(automation, automation.CreatePropertyCondition(ControlType, 50020)), cache);
        var said = listed.SelectMany(e => new string[] { e.Label, e.Text }).Where(t => t != null).ToList(); var texts = new List<string>(); int left = 2400;
        for (int i = 0; found != null && i < found.Length && i < 600 && texts.Count < 80; i++) {
            var rect = found.GetElement(i).CachedBoundingRectangle; string text = Clip(found.GetElement(i).CachedName, 160);
            if (text == null || text.Length > left || !window.Bounds.IntersectsWith(Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom))
                || texts.Contains(text) || said.Any(t => t.Contains(text))) continue;
            texts.Add(text); left -= text.Length;
        }
        return texts.ToArray();
    }
    // Chromium builds a page's elements only once something asks for them.
    private static List<Element> LoadedElements(UIA.IUIAutomation2 automation, AppWindow window) {
        var elements = Elements(automation, window.Handle);
        if (!window.ClassName.StartsWith("Chrome_WidgetWin", StringComparison.Ordinal)) return elements;
        var watch = Stopwatch.StartNew(); var any = automation.CreateTrueCondition();
        var page = automation.CreatePropertyCondition(ControlType, 50030);
        while (watch.ElapsedMilliseconds < 3000) {
            var document = automation.ElementFromHandle(window.Handle).FindFirst(UIA.TreeScope.TreeScope_Descendants, page);
            if (document != null && document.FindFirst(UIA.TreeScope.TreeScope_Children, any) != null) return Elements(automation, window.Handle);
            Thread.Sleep(200);
        }
        return elements;
    }

    private static Bitmap CaptureWindow(AppWindow window) {
        RECT outer;
        if (IsHungAppWindow(window.Handle)) throw Fail("window_unavailable", "That app is not responding.");
        if (!GetWindowRect(window.Handle, out outer)) throw Fail("window_unavailable", "That window closed. Observe the app again.");
        int width = outer.Right - outer.Left, height = outer.Bottom - outer.Top;
        if (width < 1 || height < 1 || (long)width * height > 64000000) throw Fail("capture_failed", "That window could not be captured.");
        using (var whole = new Bitmap(width, height, PixelFormat.Format32bppRgb)) {
            using (var graphics = Graphics.FromImage(whole)) {
                IntPtr dc = graphics.GetHdc(); bool drawn;
                try { drawn = PrintWindow(window.Handle, dc, 2); } finally { graphics.ReleaseHdc(dc); } // PW_RENDERFULLCONTENT
                if (!drawn) throw Fail("capture_failed", "That window does not draw in the background. Observe the whole screen instead.");
            }
            // The rectangle Windows moves includes its invisible resize border.
            var visible = Rectangle.Intersect(new Rectangle(window.Bounds.X - outer.Left, window.Bounds.Y - outer.Top, window.Bounds.Width, window.Bounds.Height), new Rectangle(0, 0, width, height));
            var image = whole.Clone(visible, PixelFormat.Format24bppRgb);
            int first = image.GetPixel(image.Width / 2, image.Height / 2).ToArgb(); bool blank = first == Color.Black.ToArgb();
            for (int x = 0; blank && x < 24; x++) for (int y = 0; blank && y < 24; y++)
                blank = image.GetPixel((image.Width - 1) * x / 23, (image.Height - 1) * y / 23).ToArgb() == first;
            if (!blank) return image;
            image.Dispose();
            throw Fail("capture_failed", "That window draws nothing in the background. Observe the whole screen instead.");
        }
    }

    private static Dictionary<string, object> ObserveApp(Dictionary<string, object> request) {
        ActiveDesktop();
        AppWindow window = FindWindow(Text(request, "app"), Value(request, "window_id"));
        AppAuthority(window.Pid);
        var automation = Automation();
        var elements = LoadedElements(automation, window); var text = WindowText(automation, window, elements);
        byte[] image; int width, height;
        using (var capture = CaptureWindow(window)) {
            double scale = Math.Min(1.0, 1600.0 / Math.Max(capture.Width, capture.Height));
            width = Math.Max(1, (int)Math.Round(capture.Width * scale)); height = Math.Max(1, (int)Math.Round(capture.Height * scale));
            image = Jpeg(capture, width, height);
        }
        double sx = (double)width / window.Bounds.Width, sy = (double)height / window.Bounds.Height;
        var listed = new List<object>(); var identities = new List<object>();
        for (int i = 0; i < elements.Count; i++) {
            Element element = elements[i]; Rectangle f = element.Frame;
            var entry = Map("index", i, "role", element.Role, "frame", new int[] { (int)Math.Round((f.X - window.Bounds.X) * sx),
                (int)Math.Round((f.Y - window.Bounds.Y) * sy), (int)Math.Round(f.Width * sx), (int)Math.Round(f.Height * sy) });
            if (element.Label != null) entry["label"] = element.Label;
            if (element.Text != null) entry["value"] = element.Text;
            if (!element.Enabled) entry["enabled"] = false;
            if (element.On != null) entry["on"] = element.On.Value;
            if (element.Selected) entry["selected"] = true;
            if (element.Focused) entry["focused"] = true;
            listed.Add(entry);
            identities.Add(Map("index", i, "role", element.Role, "frame", Bounds(f)));
        }
        Foreground front = null;
        try { front = ActiveApp(); } catch (ControlFailure) { }
        return Map("width", width, "height", height, "display_id", 0, "bounds", Bounds(window.Bounds), "window_id", window.Id, "window_title", window.Title,
            "app", Map("pid", window.Pid, "bundle_id", window.Exe, "name", window.Name, "process_started", window.Started),
            "frontmost", Map("pid", front == null ? 0 : front.Pid, "bundle_id", "", "name", front == null ? "" : front.Name),
            "launched", false, "raised", false, "elements", listed.ToArray(), "element_identities", identities.ToArray(),
            "text", text, "more_elements", elements.Count >= MaxElements,
            "image_base64", Convert.ToBase64String(image), "image_content_type", "image/jpeg");
    }

    // A pattern call returns when the app's own handler does, and a button that
    // opens a dialog returns only when the dialog closes. Past this wait the
    // input has been delivered; the next observation shows what it did.
    private static void Act(Action action) {
        Exception error = null;
        var worker = new Thread(delegate() { try { action(); } catch (Exception caught) { error = caught; } });
        worker.IsBackground = true; worker.SetApartmentState(ApartmentState.MTA);
        attemptedInput = true;
        worker.Start();
        if (worker.Join(2500) && error != null) {
            if ((uint)error.HResult == 0x80040200) { attemptedInput = false; throw Fail("not_editable", "That element is turned off. Nothing was sent."); }
            throw new ControlFailure("input_blocked", "The app did not accept that action. Observe its effect before continuing; do not repeat it.", true, true);
        }
    }
    private static T Pattern<T>(UIA.IUIAutomationElement element, int id) where T : class { return element.GetCurrentPattern(id) as T; }

    private static bool Press(Element target) {
        var source = target.Source;
        var invoke = Pattern<UIA.IUIAutomationInvokePattern>(source, 10000);
        if (invoke != null) { Act(delegate { invoke.Invoke(); }); return true; }
        var toggle = Pattern<UIA.IUIAutomationTogglePattern>(source, 10015);
        if (toggle != null) { Act(delegate { toggle.Toggle(); }); return true; }
        var select = Pattern<UIA.IUIAutomationSelectionItemPattern>(source, 10010);
        if (select != null) { Act(delegate { select.Select(); }); return true; }
        var expand = Pattern<UIA.IUIAutomationExpandCollapsePattern>(source, 10005);
        if (expand != null) {
            bool open = expand.CurrentExpandCollapseState == UIA.ExpandCollapseState.ExpandCollapseState_Expanded;
            Act(delegate { if (open) expand.Collapse(); else expand.Expand(); }); return true;
        }
        return false;
    }

    private static Dictionary<string, object> InputApp(Dictionary<string, object> request) {
        ActiveDesktop();
        var expected = (Dictionary<string, object>)Value(request, "expected");
        uint id = DisplayId(Value(expected, "window_id"));
        AppWindow window = AppWindows().FirstOrDefault(w => w.Id == id);
        if (window == null || Number(Value(expected, "pid")) != window.Pid || Text(expected, "process_started") != window.Started)
            throw Fail("desktop_changed", "That window closed. Observe the app again.");
        if (window.Minimized || !MatchesBounds(Value(expected, "bounds"), window.Bounds))
            throw Fail("desktop_changed", "The window moved or resized. Observe the app again.");
        AppAuthority(window.Pid);
        int width = Integer(Value(expected, "width"), 1, 1600), height = Integer(Value(expected, "height"), 1, 1600);
        string operation = Text(request, "operation");
        if (operation == "menu") throw NeedsFront("Windows apps open their menus in front. Click the command's own button, or a menu item listed as an element.");
        if (operation == "type" || operation == "press_key") {
            // Windows has one keyboard focus. Keys are safe only when the
            // observed window already has it; otherwise they'd go elsewhere.
            if (GetForegroundWindow() != window.Handle)
                throw NeedsFront("Keys go to the window in front, which isn't this one. Use set_text on the field instead.");
            var phases = BuildInput(request, window.Bounds, System.Windows.Forms.SystemInformation.VirtualScreen, width, height);
            InputAuthority(ActiveApp());
            if (GetForegroundWindow() != window.Handle) throw Fail("desktop_changed", "The person switched windows. Observe the app again.");
            attemptedInput = true;
            foreach (var phase in phases) Send(phase, false);
            Thread.Sleep(100);
            return AppReceipt("keyboard");
        }
        var automation = Automation();
        if (operation == "scroll") return ScrollApp(automation, window, request, width, height);

        var elements = Elements(automation, window.Handle); Element target;
        if (Value(request, "element") != null) {
            int index = Integer(Value(request, "element"), 0, 999);
            var saved = ArrayValue(Value(expected, "element_identities")).OfType<Dictionary<string, object>>().FirstOrDefault(e => Number(Value(e, "index")) == index);
            var frame = saved == null ? null : Value(saved, "frame") as Dictionary<string, object>;
            if (frame == null || index >= elements.Count || elements[index].Role != Text(saved, "role")
                || Math.Abs(elements[index].Frame.X - Number(Value(frame, "x"))) >= 3 || Math.Abs(elements[index].Frame.Y - Number(Value(frame, "y"))) >= 3)
                throw Fail("stale_observation", "That element changed. Observe the app again and use the new index.");
            target = elements[index];
        } else {
            Point point = ImagePoint(request, "point", window.Bounds, width, height);
            target = elements.Where(e => e.Frame.Contains(point)).OrderBy(e => (long)e.Frame.Width * e.Frame.Height).FirstOrDefault();
            if (target == null) throw NeedsFront("Nothing listed is at that point.");
        }
        if (operation == "set_text") {
            if (target.Password) throw Fail("secure_input", "That is a password field. The person must fill it.");
            string text = Text(request, "text");
            if (text == null || text.Length > 4096) throw Fail("invalid_arguments", "Supply at most 4096 UTF-16 units of text.");
            var value = Pattern<UIA.IUIAutomationValuePattern>(target.Source, 10002);
            if (value == null || value.CurrentIsReadOnly != 0 || !target.Enabled) throw Fail("not_editable", "That element does not take text in the background. Nothing was sent.");
            Act(delegate { value.SetValue(text); });
            string wanted = text.Replace("\r\n", "\n").Replace('\r', '\n'); bool applied = false;
            for (int i = 0; i < 12 && !applied; i++) {
                try { applied = (value.CurrentValue ?? "").Replace("\r\n", "\n").Replace('\r', '\n') == wanted; } catch (COMException) { break; }
                if (!applied) Thread.Sleep(50);
            }
            var receipt = AppReceipt("accessibility"); receipt["text_applied"] = applied; return receipt;
        }
        if (operation != "click") throw Fail("app_operation_unsupported", "Move and drag need the whole screen.");
        if ((Text(request, "button") ?? "left") != "left" || (Value(request, "click_count") != null && Integer(Value(request, "click_count"), 1, 2) != 1))
            throw NeedsFront("A right or double click needs the real pointer.");
        if (!target.Enabled) throw Fail("not_editable", "That element is turned off. Nothing was sent.");
        if (!Press(target)) throw NeedsFront(target.Role == "TextField" || target.Role == "TextArea"
            ? "A text field can't be focused in the background. Use set_text to fill it." : "That element can't be pressed in the background.");
        Thread.Sleep(100);
        return AppReceipt("accessibility");
    }

    private static Dictionary<string, object> ScrollApp(UIA.IUIAutomation2 automation, AppWindow window, Dictionary<string, object> request, int width, int height) {
        Point point = ImagePoint(request, "point", window.Bounds, width, height);
        int dx = Integer(Value(request, "dx"), -2000, 2000), dy = Integer(Value(request, "dy"), -2000, 2000);
        var found = automation.ElementFromHandle(window.Handle).FindAll(UIA.TreeScope.TreeScope_Subtree,
            Shown(automation, automation.CreatePropertyCondition(ScrollAvailable, true)));
        UIA.IUIAutomationScrollPattern pattern = null; Rectangle area = Rectangle.Empty;
        for (int i = 0; found != null && i < found.Length && i < 500; i++) {
            var rect = found.GetElement(i).CurrentBoundingRectangle; var frame = Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom);
            if (!frame.Contains(point) || (pattern != null && (long)frame.Width * frame.Height > (long)area.Width * area.Height)) continue;
            var candidate = Pattern<UIA.IUIAutomationScrollPattern>(found.GetElement(i), 10004);
            if (candidate == null || (dy != 0 && candidate.CurrentVerticallyScrollable == 0) || (dx != 0 && candidate.CurrentHorizontallyScrollable == 0)) continue;
            pattern = candidate; area = frame;
        }
        if (pattern == null) throw NeedsFront("Nothing there scrolls in the background.");
        double wasX = pattern.CurrentHorizontalScrollPercent, wasY = pattern.CurrentVerticalScrollPercent;
        double toX = Percent(wasX, dx, area.Width, pattern.CurrentHorizontalViewSize), toY = Percent(wasY, dy, area.Height, pattern.CurrentVerticalViewSize);
        Act(delegate { pattern.SetScrollPercent(toX, toY); });
        Thread.Sleep(80);
        var receipt = AppReceipt("accessibility");
        receipt["scrolled"] = Math.Abs(pattern.CurrentHorizontalScrollPercent - wasX) > 0.001 || Math.Abs(pattern.CurrentVerticalScrollPercent - wasY) > 0.001;
        return receipt;
    }
    // Deltas are pixels of content, and up or left is positive as on a Mac. The
    // view size is the share of the content that shows, so it gives the rest.
    private static double Percent(double current, int delta, int shown, double viewSize) {
        if (delta == 0 || current < 0) return -1; // UIA_ScrollPatternNoScroll
        double hidden = viewSize > 0 && viewSize < 100 ? shown * (100 - viewSize) / viewSize : shown;
        return Math.Max(0, Math.Min(100, current - delta * 100.0 / Math.Max(1, hidden)));
    }
    private static Dictionary<string, object> AppReceipt(string method) {
        return Map("dispatched", true, "delivery_verified", false, "source_pid", Process.GetCurrentProcess().Id, "method", method,
            "message", "Sent to that app only. Observe the app again to verify the result.");
    }
}
