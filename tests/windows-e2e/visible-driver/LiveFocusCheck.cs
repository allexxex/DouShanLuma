using DouShanLuma.Agent;

// Opt-in, single approved chat. Confirms the focus preconditions without
// typing, modifying the draft, invoking a send action or switching chats.
internal static class LiveFocusCheck
{
    public static void Run()
    {
        var title = Environment.GetEnvironmentVariable("DSL_VERIFY_TITLE");
        var id = Environment.GetEnvironmentVariable("DSL_VERIFY_CONTACT");
        if (Environment.GetEnvironmentVariable("DSL_FOCUS_ONLY") != "1"
            || string.IsNullOrEmpty(title) || string.IsNullOrEmpty(id))
            throw new Guard("approval_required");
        var home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DouShanLuma");
        var profile = VisibleChatSettings.Load(home);
        if (profile.Chats is not [{ Enabled: true, AllowReplies: true } chat]
            || chat.Title != title || chat.Contact != id)
            throw new Guard("single_approved_binding_required");
        using var automation = new FlaUI.UIA3.UIA3Automation();
        IVisibleDesktop desktop = new VisibleDesktop(automation);
        var window = desktop.Window();
        MsaaSnapshot.View Check()
        {
            if (desktop.Window() != window) throw new Guard("window_changed");
            var frame = desktop.Capture(window.Handle);
            if (VisibleChatDriver.OpenTitle(frame) != title) throw new Guard("conversation_changed");
            return frame;
        }
        var previous = Desktop.GetForegroundWindow();
        var fromFixture = Desktop.Windows("DslFixture").Any(f => f.Handle == previous);
        var retries = Environment.GetEnvironmentVariable("DSL_FOCUS_RETRY") == "1" && fromFixture ? 2 : 0;
        int attempts = 0;
        bool ready = false;
        bool foreground = false;
        bool auto = Environment.GetEnvironmentVariable("DSL_FOCUS_PROVIDER") == "auto";
        string selected = "";
        string reason = "";
        try
        {
            while (true)
            {
                attempts++;
                Check();
                var src = desktop.Composer(auto ? automation : null, window, title);
                selected = src is MsaaComposer ? "msaa" : "uia";
                if (!src.IsBlank || previous == IntPtr.Zero) throw new Guard("existing_draft");
                try
                {
                    if (src is MsaaComposer native) src = native.Focus(window, Check);
                    else ((VisibleComposer)src).Focus(window, Check);
                    Check();
                    ready = src.IsBlank && desktop.IsForeground(window);
                    break;
                }
                catch (Guard e) when (e.Message == "visible_editor_not_focused" && attempts <= retries)
                {
                    Thread.Sleep(650);
                }
            }
        }
        catch (Exception e) { reason = e is Guard ? e.Message : e.GetType().Name; }
        finally
        {
            foreground = desktop.IsForeground(window);
            if (previous != IntPtr.Zero && previous != window.Handle && foreground)
                Desktop.RequestForeground(previous);
        }
        Console.WriteLine(Wire.Encode(new { suite = "official_editor_focus_only", version = window.Version,
            fromBackground = window.Handle != previous, fromFixture, attempts, selected, foreground, ready, reason,
            restored = Desktop.GetForegroundWindow() == previous,
            writes = 0, sends = 0, finished = DateTimeOffset.UtcNow }));
        if (!ready) Environment.ExitCode = 1;
    }
}
