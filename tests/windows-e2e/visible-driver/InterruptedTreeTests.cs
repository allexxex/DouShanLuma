using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

// The official client can publish a temporarily empty accessibility tree.
// Never use the prior selection or a stale editor while a fresh read is missing.
internal static class InterruptedTreeTests
{
    private enum Frame { Ready, Empty, Incomplete, Truncated }

    private sealed class DesktopFeed(VirtualChatWindow source) : IVisibleDesktop
    {
        public Frame Current { get; set; }
        public long Now => source.Now;
        public Desktop.WindowInfo Window(bool restoreMinimized = false) => source.Window(restoreMinimized);
        public void RequestKeyboard(Desktop.WindowInfo w, string title) => source.RequestKeyboard(w, title);
        public bool IsForeground(Desktop.WindowInfo w) => source.IsForeground(w);
        public void TypeText(Desktop.WindowInfo w, string text, Action claim, Func<bool> focus) =>
            source.TypeText(w, text, claim, focus);
        public MsaaSnapshot.View Capture(IntPtr handle) => Current switch
        {
            Frame.Empty => new(0, false, false, []),
            Frame.Incomplete => source.Capture(handle) with { Incomplete = true },
            Frame.Truncated => source.Capture(handle) with { Truncated = true },
            _ => source.Capture(handle)
        };
    }

    private static void Check(bool ok, string state)
    {
        if (!ok) throw new InvalidOperationException(state);
    }

    public static void Run()
    {
        var dir = Directory.CreateTempSubdirectory("dsl-partial-frame-");
        var window = new VirtualChatWindow { AlternateLayouts = true };
        var feed = new DesktopFeed(window);
        VisiblePipeFixture.Configure(dir.FullName, window);
        string home = dir.FullName;
        VisibleChatHub Hub(Ledger ledger) => new(home, null, ledger, feed);
        void Poll(VisibleChatHub hub, int n)
        {
            for (int i = 0; i < n; i++) { window.TimeOffset += 1200; hub.Poll(); }
        }
        try
        {
            Job bob, cara, alice;
            using (var ledger = new Ledger(home))
            {
                var hub = Hub(ledger);
                VisiblePipeFixture.Bind(hub, window);
                var bindings = VisibleChatSettings.Load(home).Chats;
                string?[] Cursors() => bindings.Select(p =>
                    ledger.Cursor("visible:" + p.Account, p.Conversation).Last).ToArray();
                var initial = Cursors();
                int switches = window.Switches;
                foreach (var (who, frame) in new[] { ("Bob",Frame.Empty), ("Cara",Frame.Truncated), ("Alice",Frame.Incomplete) })
                {
                    window.Append(who, "同文测试");
                    feed.Current = frame;
                    Poll(hub, 2);
                    Check(hub.Status.State != "ready" && ledger.Pending().Count == 0 && Cursors().SequenceEqual(initial)
                        && window.Switches == switches, "Missing pane must leave the last committed cursor untouched");
                    if (frame == Frame.Empty)
                        Check(hub.Status.Detail == "sidebar_unconfirmed", "Empty frame must report missing sidebar");
                }
                feed.Current = Frame.Ready;
                Poll(hub, 6);
                var inbox = ledger.Pending();
                Check(inbox.Count == 3 && inbox.Select(i => i.NativeId).Distinct().Count() == 3
                    && inbox.All(i => i.Text == "同文测试" && !i.LaterOutgoingVisible && !i.ReceiveOnly)
                    && hub.Status.State == "ready", "Lost input after an interrupted read");
                Job Reply(string title, long id)
                {
                    var source = inbox.Single(e => e.Name == title);
                    return new(id, source.Account, source.Contact, source.Conversation, source.NativeId, "回给" + title);
                }
                bob = Reply("Bob", 1);
                cara = Reply("Cara", 2);
                alice = Reply("Alice", 3);
                foreach (var e in inbox) ledger.Ack(e.Account, e.Conversation, e.NativeId);
                window.Open = "Alice";
                feed.Current = Frame.Empty;
                var unavailable = hub.Execute(bob, false);
                Check(unavailable is { State:"retry", Reason:"sidebar_unconfirmed" }
                    && window.Open == "Alice" && window.KeyboardBatches + window.Clicks.Count == 0,
                    "Unavailable background destination may not trigger input");
                Console.WriteLine("PASS empty sidebar and incomplete views preserve three same-text arrivals and recover routing");

                feed.Current = Frame.Ready;
                window.OnFocus = () => feed.Current = Frame.Truncated;
                Check(hub.Execute(bob, false).State == "retry" && window.KeyboardBatches == 0
                    && !ledger.OwnsDraft(bob), "Lost pane before input cannot create a draft");
                window.OnFocus = null;
                feed.Current = Frame.Ready;
                window.OnType = () => feed.Current = Frame.Empty;
                Check(hub.Execute(bob, false).State == "retry" && ledger.OwnsDraft(bob)
                    && window.KeyboardBatches == 1 && window.Clicks.Count == 0, "Expected only one reserved draft");
                window.OnType = null;
            }

            using (var ledger = new Ledger(home))
            {
                var hub = Hub(ledger);
                window.Open = "Alice";
                Poll(hub, 2);
                Check(ledger.OwnsDraft(bob) && window.KeyboardBatches == 1 && window.Clicks.Count == 0,
                    "Empty startup must not type or discard an existing draft");
                feed.Current = Frame.Ready;
                Poll(hub, 3);
                window.AfterInvoke = () => feed.Current = Frame.Incomplete;
                Check(hub.Execute(bob, false).State == "unknown" && window.KeyboardBatches == 1
                    && window.Clicks.Count == 1 && !ledger.OwnsDraft(bob), "Lost receipt must remain uncertain");
                window.AfterInvoke = null;
                Check(hub.Execute(bob, true).State == "unknown" && window.Clicks.Count == 1,
                    "An uncertain click can only be inspected");
                feed.Current = Frame.Ready;
                Poll(hub, 3);
                Check(hub.Execute(cara, false).State == "sent", "Another verified sender must continue");
            }

            using (var ledger = new Ledger(home))
            {
                var hub = Hub(ledger);
                Poll(hub, 3);
                Check(hub.Execute(bob, true).State == "sent" && hub.Execute(bob, false).State == "sent",
                    "Restart must reconcile the original click without retransmission");
                Check(hub.Execute(alice, false).State == "sent" && window.KeyboardBatches == 3
                    && window.Clicks.Count == 3 && window.Titles.All(n => window.Outgoing(n).SequenceEqual(["回给" + n])),
                    "Incorrect recipient, missing reply, or duplicate action after recovery");
                Poll(hub, 5);
                Check(ledger.Pending().Count == 0, "No inbound message may reappear after recovery");
                Console.WriteLine("PASS tree disappears before typing, after typing and after click across two durable restarts");
            }
        }
        finally { dir.Delete(true); }
    }
}
