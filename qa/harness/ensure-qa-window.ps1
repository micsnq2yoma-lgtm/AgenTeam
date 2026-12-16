param([Parameter(Mandatory)][uint32]$CandidatePid)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class QaWindow {
    delegate bool Callback(IntPtr hwnd, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(Callback callback, IntPtr data);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int length);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

    static IntPtr FindMain(uint pid) {
        IntPtr main = IntPtr.Zero;
        EnumWindows((hwnd, data) => {
            uint owner;
            GetWindowThreadProcessId(hwnd, out owner);
            if (owner != pid) return true;
            var text = new StringBuilder(256);
            GetClassName(hwnd, text, text.Capacity);
            if (text.ToString() != "Tauri Window") return true;
            GetWindowText(hwnd, text, text.Capacity);
            if (text.ToString() != "[QA] AgenTeam") return true;
            main = hwnd;
            return false;
        }, IntPtr.Zero);
        return main;
    }

    public static void EnsureVisible(uint pid) {
        // CDP can start listening before the QA window is enumerable.
        IntPtr main = FindMain(pid);
        for (int retry = 0; main == IntPtr.Zero && retry < 10; retry++) {
            System.Threading.Thread.Sleep(200);
            main = FindMain(pid);
        }
        if (main == IntPtr.Zero) throw new Exception("QA main window not found");

        Rect r;
        if (!GetWindowRect(main, out r)) throw new Exception("Cannot read QA window bounds");
        int w = r.right - r.left, h = r.bottom - r.top;
        if (IsIconic(main) || w <= 0 || h <= 0)
            throw new Exception("QA window is minimized or has invalid bounds");
        if (IsWindowVisible(main)) return;
        const uint NOACTIVATE = 0x10, NOMOVE = 2, NOZORDER = 4, SHOWWINDOW = 0x40;
        // Reveal at HWND_BOTTOM. A real resize makes useTrayEvents resample surface availability.
        if (!SetWindowPos(main, new IntPtr(1), 0, 0, w + 2, h, NOACTIVATE | NOMOVE | SHOWWINDOW))
            throw new Exception("Cannot reveal QA window");
        if (!SetWindowPos(main, IntPtr.Zero, 0, 0, w, h, NOACTIVATE | NOMOVE | NOZORDER) || !IsWindowVisible(main))
            throw new Exception("QA window did not restore visibly");
    }
}
'@
[QaWindow]::EnsureVisible($CandidatePid)
