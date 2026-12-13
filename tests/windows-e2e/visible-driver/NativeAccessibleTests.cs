using System.Diagnostics;
using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

// Exercise a real accessible tree without changing the foreground or injecting
// keystrokes. Include an identical preview, a destroyed hub and a retried job.
internal static class NativeAccessibleTests
{
    private static void Check(bool ok, string why)
    {
        if (!ok) throw new InvalidOperationException(why);
    }

    private static void VerifyPrefixReader()
    {
        var model = new VirtualChatWindow { AlternateLayouts = true };
        using var window = new NativeAccessibleDesktop(model);
        var handle = window.Window().Handle;
        var original = window.Capture(handle);
        var children = original.Nodes.ToLookup(n => n.ParentIndex ?? -1);
        var pane = VisibleChatDriver.ChatArea(original, "Alice", children);
        var previous = MsaaSnapshot.DescribePrefix(original, pane.History, children)
            ?? throw new InvalidOperationException("Expected a two-row hint");
        Check(window.CaptureSelection(handle, previous) == null &&
            window.CaptureSelection(handle, previous) == null && window.StaleSkips == 2,
            "Expected only a delay for the same labels across the two supported shapes");
        Check(model.HistoryFrameCounts == (1, 2) && window.Captures == 1 &&
            window.DrainHistoryFrames() == (0, 1) && window.DrainHistoryFrames() == (0, 0),
            "Neither partial layout may count as a complete Windows history capture");
        var changed = previous with { Path = previous.Path.ToArray() };
        changed.Path[^1] = (changed.Path[^1].Role, 1000);
        Check(window.CaptureSelection(handle, changed) is { Incomplete: false, Truncated: false },
            "A missing path must fall back to a full snapshot");
        changed.Path[^1] = (changed.Path[^1].Role, -1);
        Check(window.CaptureSelection(handle, changed) != null &&
            window.CaptureSelection(handle, previous with { Path = [] }) != null &&
            window.CaptureSelection(handle, previous with { First = "" }) != null,
            "Invalid and empty hints should only disable the optimization");
        Check(window.CaptureSelection(handle, previous with { Role = -1 }) != null,
            "A changed role must fall back to a full snapshot");
        Check(window.CaptureSelection(handle, previous with { Second = "different" }) != null,
            "One matching label cannot identify the old transcript");
        model.Append("Alice", "different last message");
        var current = window.CaptureSelection(handle, previous);
        Check(current != null && VisibleChatDriver.Read(current, "Alice")[^1].Text == "different last message" &&
            window.StaleSkips == 2 && model.KeyboardBatches == 0 && model.Clicks.Count == 0,
            "A new message was held behind an old hint or partial data triggered input");
    }

    internal static void Run()
    {
        VerifyPrefixReader();
        var dir = Directory.CreateTempSubdirectory("dsl-oleacc-");
        try
        {
            var timer = Stopwatch.StartNew();
            var model = new VirtualChatWindow { AlternateLayouts = true };
            VisiblePipeFixture.Configure(dir.FullName,model);
            using var window = new NativeAccessibleDesktop(model);
            model.IncludeReaderProbes = true;
            var handle = window.Window().Handle;
            var focused = window.Capture(handle);
            var diagnostic = new MsaaSnapshot((_, text) => text, retainElements: true, namesOnly: true).Capture(handle);
            var group = diagnostic.Nodes.Single(n => n.Identifiers.GetValueOrDefault("name") == "structural");
            Check(focused.NodeCount == diagnostic.NodeCount && !diagnostic.Incomplete && !diagnostic.Truncated &&
                focused.Nodes[group.Index] is { Role: 20, Element: not null, Identifiers.Count: 0 } &&
                focused.Nodes.Any(n => n.Role == 41 && n.Identifiers.GetValueOrDefault("name") == VisibleChatDriver.Hash("Alice")) &&
                focused.Nodes.Where(n => n.Role != 41).All(n => n.Identifiers.Count == 0) &&
                focused.Nodes.Single(n => n.ParentIndex == group.Index) is
                    { Role: 41, State: 0x20000000, Element: null, Identifiers.Count: 0 } &&
                diagnostic.Nodes.Single(n => n.ParentIndex == group.Index).Identifiers.Count == 0,
                "Name filtering changed tree shape, leaked protected labels or dropped text");
            model.IncludeReaderProbes = false;
            var frame = window.Capture(handle);
            Check(!frame.Incomplete && !frame.Truncated && VisibleChatDriver.OpenTitle(frame) == "Alice",
                "Unable to read the synthetic Windows title");
            var received = new List<Incoming>();
            const string text = "测试 👋 同一段文字";
            using (var ledger = new Ledger(dir.FullName))
            {
                var hub = new VisibleChatHub(dir.FullName, null, ledger, window);
                VisiblePipeFixture.Bind(hub,model);
                Check(ledger.Pending().Count == 0, "First visit must skip history");
                // The first stale selection establishes the lag. The next
                // departure must skip a single stale frame without reading
                // the matching message from the wrong conversation.
                model.HistoryLag = 1;
                foreach (string name in model.Titles) model.Append(name,text);
                for (int i=0; i<16 && received.Count<3; i++)
                {
                    hub.Poll();
                    foreach (var message in ledger.Pending())
                    {
                        Check(message.Text == text && !message.LaterOutgoingVisible && !message.ReceiveOnly,
                            "Wrong content or held incoming");
                        received.Add(message);
                        ledger.Ack(message.Account, message.Conversation, message.NativeId);
                    }
                    if (received.Count < 3) Thread.Sleep(95);
                }
            }
            Check(window.StaleSkips > 0 && model.KeyboardBatches == 0 && model.Clicks.Count == 0,
                "A lagging sender was not held for a full read before typing");
            model.HistoryLag = 0;
            Check(received.Count == 3 && received.Select(m => m.NativeId).Distinct().Count() == 3 &&
                received.Select(m => m.Name).Order().SequenceEqual(model.Titles.Order()),
                "Native navigation missed or duplicated an input");
            using (var ledger = new Ledger(dir.FullName))
            {
                var hub = new VisibleChatHub(dir.FullName, null, ledger, window);
                int count = 0;
                foreach (var m in received.AsEnumerable().Reverse())
                {
                    var job = new Job(++count,m.Account,m.Contact,m.Conversation,m.NativeId,"回复 " + m.Name);
                    var result = hub.Execute(job,false);
                    Check(result.State == "sent", "Unexpected result " + result.State + " " + result.Reason);
                    Check(model.Clicks.Count == count && model.Clicks[^1] == (m.Name,job.Text),
                        "Crossed or repeated reply");
                    Check(!ledger.OwnsDraft(job), "Completed reply still owns a draft");
                    hub = new VisibleChatHub(dir.FullName, null, ledger, window);
                    Check(hub.Execute(job,false).State == "sent" && model.Clicks.Count == count,
                        "Replayed click after reopening");
                }
                hub.Poll();
                Check(ledger.Pending().Count == 0 && model.KeyboardBatches == 3 &&
                    model.Switches >= 2, "Unexpected keyboard or incoming count");
            }
            Console.WriteLine(Wire.Encode(new {
                suite="Windows oleacc, synthetic private HWND, simulated focus and keyboard",
                isolated=true, received=received.Count, confirmed=model.Clicks.Count, clicks=model.Clicks.Count,
                keyboardBatches=model.KeyboardBatches, switches=model.Switches, repeatedJobs=3,
                window.Captures, window.Objects, window.MaxNodes, window.MaxCaptureMs, window.StaleSkips,
                durationMs=timer.ElapsedMilliseconds
            }));
        }
        finally { dir.Delete(true); }
    }
}
