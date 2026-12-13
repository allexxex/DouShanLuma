using System.Text;
using DouShanLuma.Agent;

// Optional diagnostic for a single pre-authorized profile. This is deliberately
// separate from the selector. A look-alike can never authorize navigation or input.
internal static class PassiveBindingCheck
{
    private static string Compact(string text)
    {
        try { text = text.Normalize(NormalizationForm.FormKC); }
        catch (ArgumentException) { return ""; }
        return string.Concat(text.Where(c => !char.IsWhiteSpace(c)
            && c is not ('\u200b' or '\u200c' or '\u200d' or '\ufeff' or '\u2060')));
    }

    internal static string Classify(string expected, string label)
    {
        if (expected.Length == 0 || label.Length > 256) return "other";
        if (label == expected) return "exact";
        string key = Compact(expected);
        return key.Length > 0 && Compact(label).Equals(key, StringComparison.OrdinalIgnoreCase)
            ? "different_format" : "other";
    }

    public static void Run(bool compareIds = false, bool sample = false, bool includeMinimized = false)
    {
        string? title = Environment.GetEnvironmentVariable("DSL_VERIFY_TITLE");
        string? contact = Environment.GetEnvironmentVariable("DSL_VERIFY_CONTACT");
        if (Environment.GetEnvironmentVariable("DSL_PRESENCE_ONLY") != "1" ||
            string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(contact))
            throw new Guard("approval_required");
        var home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DouShanLuma");
        if (VisibleChatSettings.Load(home).Chats is not [{ Enabled: true } profile]
            || profile.Contact != contact || title != profile.Title)
            throw new Guard("single_approved_binding_required");

        var desktop = new VisibleDesktop();
        var window = desktop.Inspect();
        var before = Desktop.GetForegroundWindow();
        bool minimized = Desktop.IsIconic(window.Handle);
        if (sample)
        {
            // An independent reader never creates the hub, opens the editor,
            // navigates, connects to a bot, or writes to either real database.
            if (minimized && !includeMinimized) throw new Guard("visible_window_minimized");
            if (window.Version != VisibleDesktop.SupportedVersion) throw new Guard("unsupported_version");
            var frame = desktop.Capture(window.Handle);
            _ = TargetRow.Find(frame, static (_, value) => VisibleChatDriver.Hash(value), title);
            if (VisibleChatDriver.OpenTitle(frame) != title) throw new Guard("conversation_changed");
            var proof = PassiveResumeCheck.Compare(home, profile, frame, () => desktop.Capture(window.Handle));
            if (desktop.Inspect() != window || Desktop.IsIconic(window.Handle) != minimized)
                throw new Guard("window_changed");
            Console.WriteLine(Wire.Encode(new
            {
                version = window.Version, minimized, resume = proof, foregroundUnchanged = before == Desktop.GetForegroundWindow()
            }));
            return;
        }
        // Retain classification only. No element references, hashes or labels.
        var scan = new MsaaSnapshot((_, value) => Classify(title, value), namesOnly: true)
            .Capture(window.Handle);
        if (scan.Incomplete || scan.Truncated) throw new Guard("incomplete_tree");
        long began = Environment.TickCount64;
        var view = desktop.Capture(window.Handle);
        long fullMs = Environment.TickCount64 - began;
        string sidebar;
        try
        {
            _ = TargetRow.Find(view, (_, value) => VisibleChatDriver.Hash(value), title);
            sidebar = "confirmed";
        }
        catch (Guard e) { sidebar = e.Message; }
        bool selected;
        try { selected = VisibleChatDriver.OpenTitle(view) == title; }
        catch (Guard) { selected = false; }
        object? layout = null;
        if (selected && !minimized && sidebar == "confirmed" && window.Version == VisibleDesktop.SupportedVersion)
        {
            var children = view.Nodes.ToLookup(n => n.ParentIndex ?? -1);
            var chat = VisibleChatDriver.ChatArea(view, title, children);
            var rows = children[chat.History.Index];
            var observed = VisibleChatDriver.Read(view, title);
            static string Assess(Func<IVisibleEditor> find)
            {
                try { return find().IsBlank ? "blank" : "existing_draft"; }
                catch (Guard e) { return e.Message; }
                catch (Exception) { return "unavailable"; }
            }
            // Locate controls with both supported read paths. Never call Enter,
            // Focus, Prepare, Send, accSelect or any UIA action in this probe.
            var prefix = MsaaSnapshot.DescribePrefix(view, chat.History, children);
            bool? samePrefix = null;
            long? prefixMs = null;
            if (compareIds && prefix != null && desktop.Inspect() == window)
            {
                long start = Environment.TickCount64;
                samePrefix = desktop.CaptureSelection(window.Handle, prefix) == null;
                prefixMs = Environment.TickCount64 - start;
            }
            using var uia = new FlaUI.UIA3.UIA3Automation();
            layout = new
            {
                fullMs, prefixMs, samePrefix, parsed = observed.Length,
                incoming = observed.Count(item => !item.Outgoing),
                outgoing = observed.Count(item => item.Outgoing),
                wrapped = rows.Any(row => VisibleChatLayout.MessageRow(children, row).Index != row.Index),
                editor = Assess(() => ((IVisibleDesktop)desktop).Composer(uia, window, title)),
                msaa = Assess(() => MsaaComposer.Find(desktop, window, title))
            };
        }
        PassiveResumeCheck.Proof? resume = null;
        if (compareIds)
        {
            if (minimized || !selected || sidebar != "confirmed" || layout == null)
                throw new Guard("visible_checkpoint_not_ready");
            resume = PassiveResumeCheck.Compare(home, profile, view, () => desktop.Capture(window.Handle));
        }
        if (desktop.Inspect() != window || minimized != Desktop.IsIconic(window.Handle))
            throw new Guard("window_changed");
        Console.WriteLine(Wire.Encode(new
        {
            capturedUtc = DateTimeOffset.UtcNow,
            version = window.Version, minimized, selected, sidebar, layout, resume,
            anyExactLabel = scan.Nodes.Any(n => n.Identifiers.GetValueOrDefault("name") == "exact"),
            anyFormattingVariant = scan.Nodes.Any(n => n.Identifiers.GetValueOrDefault("name") == "different_format"),
            foregroundUnchanged = before == Desktop.GetForegroundWindow()
        }));
    }
}
