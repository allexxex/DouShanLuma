using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using FlaUI.Core.AutomationElements;
using FlaUI.UIA3;

namespace DouShanLuma.Agent;

public static class Desktop
{
    [DllImport("user32.dll")]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(
        IntPtr h,
        int index,
        StringBuilder name,
        int length,
        out int needed
    );

    [DllImport("wtsapi32.dll")]
    private static extern bool WTSQuerySessionInformation(
        IntPtr server,
        int session,
        int info,
        out IntPtr buffer,
        out int bytes
    );

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr buffer);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);

    public static bool Available()
    {
        using var me = Process.GetCurrentProcess();
        if (!WTSQuerySessionInformation(IntPtr.Zero, me.SessionId, 8, out var buf, out _))
            return false;
        try
        {
            if (Marshal.ReadInt32(buf) != 0)
                return false;
        }
        finally
        {
            WTSFreeMemory(buf);
        }
        var handle = OpenInputDesktop(0, false, 1);
        if (handle == IntPtr.Zero)
            return false;
        try
        {
            var name = new StringBuilder(128);
            return GetUserObjectInformation(handle, 2, name, 256, out _)
                && name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            CloseDesktop(handle);
        }
    }

    public sealed record WindowInfo(
        IntPtr Handle,
        int Pid,
        string Title,
        string Version,
        string Path
    );

    public static WindowInfo[] Windows(string name)
    {
        var found = new List<WindowInfo>();
        using var me = Process.GetCurrentProcess();
        foreach (var p in Process.GetProcessesByName(name))
            using (p)
            {
                try
                {
                    if (p.SessionId != me.SessionId || p.MainWindowHandle == IntPtr.Zero)
                        continue;
                    var module = p.MainModule;
                    var v = module?.FileVersionInfo.ProductVersion ?? "";
                    found.Add(
                        new(p.MainWindowHandle, p.Id, p.MainWindowTitle, v, module?.FileName ?? "")
                    );
                }
                catch (Exception ex)
                    when (ex is InvalidOperationException or System.ComponentModel.Win32Exception)
                { }
            }
        return found.ToArray();
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hwnd);

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInput { public uint Size, Tick; }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LastInput info);

    // Only the elapsed idle time is needed to avoid interrupting a user.
    internal static bool Idle()
    {
        var last = new LastInput { Size = (uint)Marshal.SizeOf<LastInput>() };
        return GetLastInputInfo(ref last) && unchecked((uint)Environment.TickCount - last.Tick)
            is >= 60_000 and < 0x80000000;
    }

    // Activation of a window owned by a different thread may be asynchronous.
    // Never treat the return value as proof of foreground or keyboard focus.
    internal static bool RequestForeground(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return false;
        if (GetForegroundWindow() == handle) return true;
        SetForegroundWindow(handle);
        for (int i = 0; i < 12 && GetForegroundWindow() != handle; i++) Thread.Sleep(35);
        return GetForegroundWindow() == handle;
    }

    public static AutomationElement Root(UIA3Automation uia, WindowInfo window) =>
        uia.FromHandle(window.Handle);

    public static bool IsOfficialClient(WindowInfo window) => ClientRecovery.Trusted(window.Path);
}
