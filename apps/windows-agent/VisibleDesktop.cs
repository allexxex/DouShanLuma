using FlaUI.UIA3;

namespace DouShanLuma.Agent;

// Keep a single verified desktop and a single capture per polling pass. Actions and
// commits always request a fresh capture, even when several conversations are watched.
internal interface IVisibleDesktop
{
    Desktop.WindowInfo Window(bool restoreMinimized = false);
    long Now => Environment.TickCount64;
    bool Idle => false;
    Desktop.WindowInfo? MinimizedWindow() => null;
    bool SameForReading(Desktop.WindowInfo window) => Window() == window;
    MsaaSnapshot.View Capture(IntPtr handle);
    MsaaSnapshot.View? CaptureSelection(IntPtr handle, MsaaSnapshot.Prefix? previous) => Capture(handle);
    void RequestKeyboard(Desktop.WindowInfo window, string title) => throw new Guard("visible_editor_not_focused");
    bool IsForeground(Desktop.WindowInfo window) => Desktop.GetForegroundWindow() == window.Handle;
    void TypeText(Desktop.WindowInfo window, string text, Action claim, Func<bool> focused) =>
        throw new Guard("visible_editor_not_focused");
    IVisibleEditor Composer(UIA3Automation? uia, Desktop.WindowInfo window, string title,
        IVisibleEditor? previous = null, MsaaSnapshot.View? verified = null)
    {
        if (previous is not MsaaComposer && uia != null)
        {
            try { return VisibleComposer.Find(uia, window, title); }
            // Chromium sometimes exposes only the native window skeleton to
            // UIA. A conflicting UIA title must never trigger a fallback.
            catch (Guard e) when (e.Message == "visible_uia_pane_missing" && previous == null)
            {
                // UIA lookup may have taken time. Do not pass a frame from
                // before the lookup to a different accessibility provider.
                verified = null;
            }
        }
        return MsaaComposer.Find(this, window, title, verified);
    }
}

internal sealed class VisibleDesktop(UIA3Automation? automation = null) : IVisibleDesktop
{
    internal const string SupportedVersion = "1.1.36.0";
    public bool Idle => Desktop.Idle();
    private (int Pid, IntPtr Handle, string Path)? verified;
    private long nextRestore;

    // Inspect never changes the visibility or foreground owner. A minimized
    // snapshot can serve as a hint, never as authority for keyboard input.
    internal Desktop.WindowInfo Inspect()
    {
        if (!Desktop.Available())
            throw new Guard("desktop_inactive");
        var windows = Desktop.Windows("douyinim");
        if (windows.Length == 0)
        {
            verified = null;
            throw new Guard("client_absent");
        }
        if (windows is not [var window])
            throw new Guard("ambiguous_window");
        if (window.Title.Contains("登录", StringComparison.Ordinal))
            throw new WindowGuard("login_window", window.Version);
        if (window.Version != SupportedVersion)
            throw new WindowGuard("visible_version_unsupported", window.Version);
        var key = (window.Pid, window.Handle, window.Path);
        if (verified != key)
        {
            if (!Desktop.IsOfficialClient(window))
                throw new Guard("unverified_client");
            verified = key;
        }
        return window;
    }

    public Desktop.WindowInfo? MinimizedWindow()
    {
        var window = Inspect();
        return Desktop.IsIconic(window.Handle) ? window : null;
    }

    public bool SameForReading(Desktop.WindowInfo window) => Inspect() == window;

    public Desktop.WindowInfo Window(bool restoreMinimized = false)
    {
        var window = Inspect();
        if (Desktop.IsIconic(window.Handle))
        {
            if (!restoreMinimized || Environment.TickCount64 < nextRestore)
                throw new WindowGuard("visible_window_minimized", window.Version);
            nextRestore = Environment.TickCount64 + 5000;
            // SW_SHOWNOACTIVATE requests normal size without activating the window.
            // Never use the restored handle for an action until a fresh verification.
            if (!Desktop.ShowWindowAsync(window.Handle, 4))
                throw new WindowGuard("restore_failed", window.Version);
            for (int i = 0; i < 20 && Desktop.IsIconic(window.Handle); i++) Thread.Sleep(50);
            if (Desktop.IsIconic(window.Handle))
                throw new WindowGuard("restore_failed", window.Version);
            if (Window() != window)
                throw new Guard("window_changed");
        }
        return window;
    }

    public MsaaSnapshot.View? CaptureSelection(IntPtr handle, MsaaSnapshot.Prefix? previous)
    {
        if (previous != null && MsaaSnapshot.MatchesPrefix(handle, previous,
            static (_, value) => VisibleChatDriver.Hash(value))) return null;
        return Capture(handle);
    }

    public MsaaSnapshot.View Capture(IntPtr handle)
    {
        var view = new MsaaSnapshot((_, value) => VisibleChatDriver.Hash(value),
            retainElements: true, staticTextNamesOnly: true).Capture(handle);
        if (view.Incomplete || view.Truncated)
            throw new Guard("incomplete_tree");
        return view;
    }

    public void RequestKeyboard(Desktop.WindowInfo window, string title)
    {
        if (Window() != window) throw new Guard("window_changed");
        if (Desktop.RequestForeground(window.Handle) || automation == null) return;
        // The UIA document may have returned while waiting for activation.
        // Only request focus in the same verified pane. The caller still
        // checks MSAA, foreground, history and draft before taking any action.
        if (Window() != window) throw new Guard("window_changed");
        try { VisibleComposer.Find(automation, window, title).Editor.Focus(); }
        catch (Guard e) when (e.Message == "visible_uia_pane_missing") { }
    }

    public void TypeText(Desktop.WindowInfo window, string text, Action claim, Func<bool> focused)
    {
        if (Window() != window) throw new Guard("window_changed");
        UnicodeInput.Type(text, claim, focused);
    }
}

internal sealed class WindowGuard(string reason, string version) : Guard(reason)
{
    public string Version { get; } = version;
}
