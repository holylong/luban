// One JSON request on stdin, one UTF-8 reply on stdout, like computer.swift.
// Built with the .NET Framework compiler shipped with Windows (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

#pragma warning disable 0649 // JavaScriptSerializer populates the request fields.
sealed class Area {
    public double? x, y, width, height;
}

sealed class Request {
    public string action, path, text, name, button, key;
    public string[] modifiers;
    public double? x, y, dx, dy;
    public int? count;
    public Area from, to, region;
}
#pragma warning restore 0649

static class Computer {
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point position);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder title, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    delegate bool Visit(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
    struct Rect { public int left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y, data; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard { public ushort key, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Keyboard keyboard;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint type; public Payload data; }
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);

    // All public coordinates are relative to the top left of the virtual desktop,
    // even when the monitor to the left of the primary has a negative Win32 X.
    static Rectangle desktop;
    static object ScreenInfo() {
        return new { width = desktop.Width, height = desktop.Height, scale = 1 };
    }

    static int Number(double? value, string field) {
        if (!value.HasValue) throw new ArgumentException("缺少参数 " + field);
        return checked((int)Math.Round(value.Value, MidpointRounding.AwayFromZero));
    }

    static Point Position(double? x, double? y) {
        var p = new Point(Number(x, "x"), Number(y, "y"));
        if (p.X < 0 || p.Y < 0 || p.X >= desktop.Width || p.Y >= desktop.Height ||
            !Screen.AllScreens.Any(s => s.Bounds.Contains(p.X + desktop.Left, p.Y + desktop.Top)))
            throw new ArgumentException("坐标超出屏幕范围，请重新查看窗口位置");
        return p;
    }

    static object Screenshot(Request r) {
        var area = desktop;
        if (r.region != null) {
            var crop = r.region;
            int x = Number(crop.x, "x"), y = Number(crop.y, "y");
            int w = Number(crop.width, "width"), h = Number(crop.height, "height");
            if (x < 0 || y < 0 || w <= 0 || h <= 0 || x > desktop.Width - w || y > desktop.Height - h)
                throw new ArgumentException("截图区域超出屏幕范围");
            area = new Rectangle(desktop.Left + x, desktop.Top + y, w, h);
        }
        using (var image = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(image))
                graphics.CopyFromScreen(area.Location, Point.Empty, area.Size);
            using (var file = new FileStream(r.path, FileMode.CreateNew, FileAccess.Write))
                image.Save(file, ImageFormat.Png);
        }
        return new { ok = true, path = r.path, bytes = new FileInfo(r.path).Length, screen = ScreenInfo(),
                     pixels = new { width = area.Width, height = area.Height } };
    }

    static string ProcessName(IntPtr window, out int pid) {
        GetWindowThreadProcessId(window, out pid);
        try { using (var process = Process.GetProcessById(pid)) return process.ProcessName; }
        catch (ArgumentException) { return ""; } // window closed during enumeration
        catch (InvalidOperationException) { return ""; }
        catch (System.ComponentModel.Win32Exception) { return ""; }
    }

    // Only start known system applications. User-provided names are never commands.
    static readonly Dictionary<string, string> Apps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
        { "计算器", "calc" }, { "calculator", "calc" }, { "记事本", "notepad" }, { "画图", "mspaint" },
        { "paint", "mspaint" }, { "资源管理器", "explorer" }, { "文件资源管理器", "explorer" }
    };

    static object Windows(string name) {
        var rows = new List<object>();
        var target = IntPtr.Zero;
        string appName = null;
        if (name != null && !Apps.TryGetValue(name, out appName)) appName = name;
        EnumWindows((window, data) => {
            if (!IsWindowVisible(window) || (name == null && IsIconic(window))) return true;
            var buffer = new StringBuilder(512);
            if (GetWindowText(window, buffer, buffer.Capacity) == 0) return true;
            string title = buffer.ToString();
            int id;
            string app = ProcessName(window, out id);
            if (name != null) {
                if (String.Equals(app, appName, StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(title, name, StringComparison.OrdinalIgnoreCase)) target = window;
                return target == IntPtr.Zero;
            }
            Rect rect;
            if (GetWindowRect(window, out rect) && desktop.IntersectsWith(Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom)))
                rows.Add(new { app, title, x = rect.left - desktop.Left, y = rect.top - desktop.Top,
                               width = rect.right - rect.left, height = rect.bottom - rect.top });
            return rows.Count < 100;
        }, IntPtr.Zero);
        if (name == null) {
            int pid;
            string front = ProcessName(GetForegroundWindow(), out pid);
            return new { ok = true, screen = ScreenInfo(), front = new { name = front, pid }, windows = rows };
        }
        if (target != IntPtr.Zero) {
            if (IsIconic(target)) ShowWindowAsync(target, 9); // SW_RESTORE
            if (!SetForegroundWindow(target)) throw new InvalidOperationException("Windows 未允许切换前台窗口，请手动切换到 " + name);
            return new { ok = true, raised = name };
        }
        if (!Apps.Values.Contains(appName, StringComparer.OrdinalIgnoreCase))
            throw new ArgumentException("未找到已打开的窗口，请先打开应用，再用 windows 查看进程名或窗口标题");
        string directory = appName == "explorer" ? Environment.GetFolderPath(Environment.SpecialFolder.Windows) : Environment.SystemDirectory;
        Process.Start(new ProcessStartInfo(Path.Combine(directory, appName + ".exe")) { UseShellExecute = false });
        return new { ok = true, launched = appName };
    }

    static Input MouseEvent(uint flags, int data = 0, int x = 0, int y = 0) {
        return new Input { data = new Payload { mouse = new Mouse { flags = flags, data = data, x = x, y = y } } };
    }

    static Input Move(Point p) {
        // MOUSEEVENTF_MOVE | VIRTUALDESK | ABSOLUTE. Aim at the pixel centre.
        return MouseEvent(0xc001, 0, (int)((p.X + 0.5) * 65536 / desktop.Width), (int)((p.Y + 0.5) * 65536 / desktop.Height));
    }

    static Input Key(ushort key, bool up, bool unicode = false) {
        var k = new Keyboard { flags = up ? 2u : 0u };
        if (unicode) { k.scan = key; k.flags |= 4; }
        else {
            k.key = key;
            if ((key >= 0x21 && key <= 0x28) || key == 0x2d || key == 0x2e || key == 0x5b) k.flags |= 1;
        }
        return new Input { type = 1, data = new Payload { keyboard = k } };
    }

    static ushort VirtualKey(string name, bool modifier) {
        string key = (name ?? "").Trim().ToLowerInvariant();
        switch (key) {
            case "cmd": case "win": case "meta": return 0x5b;
            case "ctrl": case "control": return 0x11;
            case "shift": return 0x10;
            case "alt": return 0x12;
        }
        if (modifier) throw new ArgumentException("不支持的修饰键 " + key);
        if (key.Length == 1 && key[0] >= '0' && key[0] <= '9') return key[0];
        if (key == "esc") key = "escape";
        if (key == "backspace") key = "back";
        if (key == "del") key = "delete";
        Keys code;
        if (!Enum.TryParse(key, true, out code) || !Enum.IsDefined(typeof(Keys), code) ||
            !Char.IsLetter(key[0]) || key.Contains(",") || (int)code <= 0 || (int)code > 254)
            throw new ArgumentException("不支持的按键 " + key);
        return (ushort)code;
    }

    static int Wheel(double pixels) {
        return Math.Sign(pixels) * 120 * (int)Math.Min(12, Math.Max(1, Math.Round(Math.Abs(pixels) / 100)));
    }

    // Validate the entire action first. Each press and its release go to Windows
    // in one call, so cancellation cannot strand a held modifier or mouse button.
    static Input[] Inputs(Request r) {
        var events = new List<Input>();
        switch (r.action) {
            case "move": events.Add(Move(Position(r.x, r.y))); break;
            case "click": case "doubleclick": case "rightclick":
                if (r.x.HasValue || r.y.HasValue) events.Add(Move(Position(r.x, r.y)));
                string button = r.action == "rightclick" ? "right" : r.button ?? "left";
                uint down = button == "left" ? 2u : button == "right" ? 8u : button == "middle" ? 32u : 0u;
                if (down == 0) throw new ArgumentException("不支持的鼠标按键");
                int count = r.action == "doubleclick" ? 2 : Math.Min(3, Math.Max(1, r.count ?? 1));
                for (int i = 0; i < count; i++) { events.Add(MouseEvent(down)); events.Add(MouseEvent(down * 2)); }
                break;
            case "drag":
                if (r.from == null || r.to == null) throw new ArgumentException("拖拽需要起点和终点");
                var start = Position(r.from.x, r.from.y);
                var end = Position(r.to.x, r.to.y);
                events.Add(Move(start));
                events.Add(MouseEvent(2));
                for (int i = 1; i <= 12; i++)
                    events.Add(Move(new Point(start.X + (end.X - start.X) * i / 12, start.Y + (end.Y - start.Y) * i / 12)));
                events.Add(MouseEvent(4));
                break;
            case "scroll":
                if (r.x.HasValue || r.y.HasValue) events.Add(Move(Position(r.x, r.y)));
                if ((r.dy ?? 0) != 0) events.Add(MouseEvent(0x800, -Wheel(r.dy.Value)));
                if ((r.dx ?? 0) != 0) events.Add(MouseEvent(0x1000, Wheel(r.dx.Value)));
                break;
            case "type":
                if (String.IsNullOrEmpty(r.text)) throw new ArgumentException("type 需要 text");
                foreach (char ch in r.text.Replace("\r\n", "\n")) {
                    ushort code = ch == '\n' ? (ushort)13 : ch;
                    bool unicode = code != 13 && code != 9;
                    events.Add(Key(code, false, unicode));
                    events.Add(Key(code, true, unicode));
                }
                break;
            case "key":
                var modifiers = (r.modifiers ?? new string[0]).Select(s => VirtualKey(s, true)).Distinct().ToArray();
                ushort key = VirtualKey(r.key, false);
                foreach (var code in modifiers) events.Add(Key(code, false));
                events.Add(Key(key, false));
                events.Add(Key(key, true));
                foreach (var code in modifiers.Reverse()) events.Add(Key(code, true));
                break;
            default: throw new ArgumentException("Windows 不支持此动作 " + r.action);
        }
        return events.ToArray();
    }

    static object Execute(Request r, Process owner) {
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // PER_MONITOR_AWARE_V2
        desktop = SystemInformation.VirtualScreen;
        Point cursor;
        if (!Environment.UserInteractive || desktop.IsEmpty || !GetCursorPos(out cursor))
            throw new InvalidOperationException("无法访问当前 Windows 桌面，请解锁屏幕并在登录的桌面中打开 Creator");
        if (owner.HasExited) throw new InvalidOperationException("操控会话已结束");
        switch (r.action) {
            case "check": return new { ok = true, accessibility = true, postEvent = true, screenRecording = true, displayScale = 1 };
            case "cursor": return new { ok = true, x = cursor.X - desktop.Left, y = cursor.Y - desktop.Top };
            case "windows": return Windows(null);
            case "app":
                if (String.IsNullOrWhiteSpace(r.name)) throw new ArgumentException("app 需要 name");
                return Windows(r.name.Trim());
            case "screenshot": return Screenshot(r);
        }
        var inputs = Inputs(r);
        if (owner.HasExited) throw new InvalidOperationException("操控会话已结束");
        if (inputs.Length > 0 && SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length)
            throw new InvalidOperationException("Windows 未接受输入，请确认屏幕已解锁且目标窗口没有以管理员身份运行");
        return new { ok = true };
    }

    static void Main(string[] args) {
        var json = new JavaScriptSerializer();
        object result;
        try {
            using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
            using (var owner = Process.GetProcessById(Int32.Parse(args[0])))
                result = Execute(json.Deserialize<Request>(input.ReadLine()), owner);
        } catch (Exception error) {
            result = new { ok = false, error = error.Message };
        }
        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
            output.WriteLine(json.Serialize(result));
    }
}
