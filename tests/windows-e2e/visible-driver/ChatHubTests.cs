using Accessibility;
using System.Drawing;
using System.Reflection;
using DouShanLuma.Agent;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

internal static class ChatHubTests
{
    private static void Check(bool ok, string reason)
    {
        if (!ok) throw new InvalidOperationException(reason);
    }

    internal static void Run()
    {
        string dir = Directory.CreateTempSubdirectory("dsl-multi-test-").FullName;
        string path = Path.Combine(dir, "visible-chat.json");
        var desktop = new VirtualChatWindow();
        try
        {
            using (var db = new Ledger(dir))
            {
                var empty = new VisibleChatHub(dir, null, db, desktop);
                empty.Poll();
                Check(empty.Status.State == "profile_required" && empty.Status.Revision == "new", "Missing configuration");
                var once = empty.Configure(new("detect"));
                Check(once.Ok && once.Title == "Alice" && once.Count == 2 && !Wire.Encode(once).Contains("anchor"),
                    "The binding preview must not leak the anchor or raw chat history");
                desktop.Open = "Bob";
                Check(empty.Configure(new("add", "new", once.Proof, "me", "a")).Error == "conversation_changed"
                    && !File.Exists(path), "Switching during binding must fail closed");
                desktop.Open = "Alice";
                File.WriteAllText(path, """{"account":"me","title":"Alice","contact":"a","anchor":"anchor-A","followBackground":true,"allowReplies":true}""");
                var hub = new VisibleChatHub(dir, null, db, desktop);
                hub.Poll();
                Check(hub.Status is { State: "ready", CanSend: true, Chats: [{ Bound: true, Enabled: true }] }
                    && db.Pending().Count == 0, "Legacy configuration must bind without replay");
                string revision = hub.Status.Revision!;
                var oldKey = hub.Status.Chats![0].Conversation;
                Check(hub.Configure(new("detect")).Error == "duplicate_chat_title", "Title collision");
                desktop.Open = "Bob";
                var preview = hub.Configure(new("detect"));
                Check(preview.Ok && preview.Title == "Bob", "New chat discovery");
                Check(hub.Configure(new("add", revision, preview.Proof, "me", "a")).Error == "duplicate_contact",
                    "One native ID cannot use two chats");
                preview = hub.Configure(new("detect"));
                Check(hub.Configure(new("add", revision, preview.Proof, "me", "b", true, false)).Ok,
                    "Second binding must succeed");
                Check(hub.Status.Chats is [{ AllowReplies: true }, { AllowReplies: false, Bound: true }]
                    && hub.Status.Chats[0].Conversation == oldKey && db.Pending().Count == 0, "Mixed permissions and stable identity");
                Check(hub.Configure(new("update", revision, Contact: "a", Enabled: false)).Error == "chat_settings_changed",
                    "Stale configuration should not overwrite the newer list");
                desktop.Append("Alice", "same");
                hub.Poll();
                Check(desktop.Open == "Alice" && desktop.Switches == 1, "Background arrival must open exactly the correct chat");
                hub.Poll();
                var first = db.Pending().Single();
                Check(first.Contact == "a" && first.Text == "same" && first.Conversation == oldKey,
                    "New message must belong to Alice");
                db.Ack(first.Account, first.Conversation, first.NativeId);
                desktop.Hide = "Bob";
                for (int i = 0; i < 4; i++) desktop.Append("Alice", "same");
                hub.Poll();
                Check(hub.Status.State == "ready" && hub.Status.Detail == "visible_partial"
                    && db.Pending().Count == 4 && db.Pending().Select(e => e.NativeId).Distinct().Count() == 4,
                    "Identical incoming text survives when another chat falls out of view");
                foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
                desktop.Hide = null;
                desktop.Open = "Bob";
                desktop.Append("Bob", "beta");
                hub.Poll();
                var second = db.Pending().Single();
                Check(second.Contact == "b" && second.Text == "beta" && second.ReceiveOnly && !first.ReceiveOnly,
                    "Each conversation must retain its own cursor and permission at observation time");
                Check(hub.Execute(new(1, second.Account, "b", second.Conversation, second.NativeId, "test"), false)
                    .Reason == "visible_chat_receive_only", "Receiver-only chat must refuse a send");
                Check(hub.Execute(new(2, second.Account, "a", oldKey, second.NativeId, "test"), false)
                    .Reason == "unbound_source", "A source cannot cross conversations");
                db.Ack(second.Account, second.Conversation, second.NativeId);
                Check(hub.Configure(new("update", hub.Status.Revision, Contact: "b", Enabled: false)).Ok,
                    "Pause must persist without process restart");
                Check(hub.Status.Chats![1].Detail == "visible_paused", "Pause status");
                desktop.Minimized = true;
                hub.Poll();
                Check(hub.Status.Detail == "visible_window_minimized" && desktop.Minimized,
                    "Never restore without explicit opt-in");
                Check(hub.Configure(new("options", hub.Status.Revision, RestoreMinimized: true)).Ok
                    && hub.Status.RestoreMinimized && !desktop.Minimized, "Restoration should be opt-in");
                desktop.Append("Bob", "held");
                hub.Poll();
                Check(db.Pending().Count == 0, "No reads while paused");
            }
            using (var db = new Ledger(dir))
            {
                var hub = new VisibleChatHub(dir, null, db, desktop);
                desktop.Open = "Alice";
                desktop.Minimized = true;
                hub.Poll();
                Check(!desktop.Minimized && hub.Status.RestoreMinimized, "Window option must survive restart");
                Check(hub.Status.Chats is [{ Bound: true }, { Enabled: false, Bound: true }]
                    && db.Pending().Count == 0, "Restart must not replay or lose permissions");
                desktop.Append("Alice", "after restart");
                hub.Poll();
                hub.Poll();
                Check(db.Pending().Single().Text == "after restart", "New message after restart must appear once");
                Check(hub.Configure(new("update", hub.Status.Revision, Contact: "b", Enabled: true)).Ok,
                    "Resume existing chat");
                hub.Poll();
                Check(db.Pending().Count == 2 && db.Pending()[1].Text == "held" && desktop.Open == "Bob",
                    "Resuming recovers the queued arrival with the original cursor");
                var revision = hub.Status.Revision;
                string key = hub.Status.Chats![1].Conversation;
                string? cursor = db.Cursor("visible:me", key).Last;
                desktop.ReplaceVisible("Bob", "new head", "new tail");
                hub.Poll();
                Check(hub.Status.Chats![1].Detail == "visible_history_gap"
                    && hub.Configure(new("recover", revision, Contact: "b")).Error == "recovery_pending",
                    "Unacknowledged events must prevent rebasing");
                desktop.Open = "Alice";
                int switchesAtGap = desktop.Switches;
                hub.Poll();
                Check(desktop.Open == "Alice" && desktop.Switches == switchesAtGap
                    && hub.Status.Chats![1].Detail == "visible_history_gap" && hub.Status.State == "ready",
                    "A broken chat must not repeatedly steal the active pane or obscure its own error");
                desktop.Open = "Bob";
                foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
                desktop.PreviewOverride = "different tail";
                Check(hub.Configure(new("recover", revision, Contact: "b")).Error == "visible_latest_unconfirmed",
                    "A scrolled-up chat must fail the live sidebar check");
                desktop.PreviewOverride = null;
                var challenge = hub.Configure(new("recover", revision, Contact: "b"));
                Check(challenge.Ok && challenge.Count == 2 && !Wire.Encode(challenge).Contains("new tail"),
                    "Recovery should expose counts without message text");
                Check(!hub.Configure(new("rebase", revision, challenge.Proof, Contact: "a")).Ok,
                    "Recovery proof cannot cross contacts");
                desktop.Append("Bob", "arrived before confirmation");
                Check(hub.Configure(new("rebase", revision, challenge.Proof, Contact: "b")).Error == "conversation_changed"
                    && db.Cursor("visible:me", key).Last == cursor, "A changed history must keep the old cursor");
                challenge = hub.Configure(new("recover", revision, Contact: "b"));
                Check(hub.Configure(new("rebase", revision, challenge.Proof, Contact: "b")).Ok
                    && db.Cursor("visible:me", key).Last != cursor && db.Pending().Count == 0
                    && hub.Status.Chats![1].Conversation == key, "Confirmed recovery must keep IDs and skip older bubbles");
                Check(!hub.Configure(new("rebase", revision, challenge.Proof, Contact: "b")).Ok
                    && hub.Configure(new("recover", revision, Contact: "b")).Error == "recovery_unnecessary",
                    "Never rebase a healthy session");
                desktop.Append("Bob", "fresh after recovery");
                hub.Poll();
                hub.Poll();
                Check(db.Pending().Single().Text == "fresh after recovery", "Read only new messages after recovery");
                foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
                desktop.Append("Bob", "while offline");
                desktop.Append("Bob", "already answered", true);
                desktop.Append("Bob", "needs reply");
                hub.Poll();
                Check(db.Pending() is [{ LaterOutgoingVisible: true, Text: "while offline" },
                    { LaterOutgoingVisible: false, Text: "needs reply" }],
                    "Backfilled messages with a subsequent outgoing must not trigger another reply");
                File.WriteAllText(path, "{");
                var broken = new VisibleChatHub(dir, null, db, desktop);
                broken.Poll();
                Check(broken.Status.Detail == "invalid_visible_chat" && !broken.Configure(new("detect")).Ok
                    && File.ReadAllText(path) == "{", "A malformed file must not be overwritten");
            }
            Console.WriteLine("PASS visible chats: migration, binding, background switch, independent cursors, pause, restore, restart and permissions");
            Console.WriteLine("PASS guarded gap recovery: outstanding messages, mismatched preview, wrong contact, changing source, replay and continuity");
            var test = new VirtualChatWindow();
            using (var db = new Ledger(dir))
            {
                var driver = new VisibleChatDriver(null, new VisibleChatProfile("test","a","Alice","anchor-A",true), db, test);
                test.Append("Alice", "Alice");
                driver.Observe(test.Window(),test.Capture(1));
                test.Placeholder = true;
                Check(driver.Background(test.Capture(1)) == null, "A preview with the title as its text must not confuse the contact selector");
                test.ShowClock = "8分钟前";
                Check(driver.Background(test.Capture(1)) == null, "Relative clock text alone must not force a switch");
                test.ShowClock = "12:05";
                test.Append("Alice","Alice");
                var match = driver.Background(test.Capture(1)) ?? throw new InvalidOperationException("Fixed clock change");
                driver.Switch(test.Window(), match);
                driver.Observe(test.Window(), test.Capture(1));
                Check(test.Switches == 1 && !test.Placeholder &&
                    db.Pending().Count(e=>e.Account=="visible:test" && e.Text=="Alice")==1,
                    "Empty home screen and another identical message should yield a single incoming");
                test.ShowClock = "3分钟前";
                driver.Observe(test.Window(), test.Capture(1));
                test.ShowClock = "刚刚";
                test.Append("Alice","Alice");
                Check(driver.Background(test.Capture(1)) != null, "A fresh just-now label should trigger verification");
                driver.Observe(test.Window(),test.Capture(1));
                Check(driver.Background(test.Capture(1)) == null, "Do not repeatedly switch back for the same just-now label");
                test.ReplaceVisible("Alice","missing","tail");
                try { driver.Observe(test.Window(),test.Capture(1)); throw new InvalidOperationException("Gap expected"); }
                catch (Guard e) when (e.Message == "visible_history_gap") { }
                try { driver.Background(test.Capture(1)); throw new InvalidOperationException("Do not revisit the same gap"); }
                catch (Guard e) when (e.Message == "visible_history_gap") { }
                test.Append("Alice","another new message");
                Check(driver.Background(test.Capture(1)) != null, "A changed preview must resume background verification");
            }
            Console.WriteLine("PASS blank home layout, title-shaped preview and later duplicate with no badge");
        }
        finally { Directory.Delete(dir, true); }
    }

    internal sealed class VirtualChatWindow : IVisibleDesktop
    {
        public string Open { get; set; } = "Alice";
        public string? Hide { get; set; }
        public bool HideAll { get; set; }
        public bool IncompleteSidebar { get; set; }
        public string? DuplicateTitle { get; set; }
        public string? LevelFor { get; set; }
        public int Switches { get; private set; }
        public bool Minimized { get; set; }
        public bool SupportsPassive { get; set; }
        public bool Idle { get; set; }
        public long TimeOffset { get; set; }
        public long Now => Environment.TickCount64 + TimeOffset;
        public bool FocusLossAtClaim { get; set; }
        public string? FailSelection { get; set; }
        public int FailedSelections { get; private set; }
        public Action? BeforeInvoke { get; set; }
        public Action? BeforeCapture { get; set; }
        public bool IncludeReaderProbes { get; set; }
        public Action? AfterInvoke { get; set; }
        public bool Placeholder { get; set; }
        public string ShowClock { get; set; } = "12:00";
        public string? PreviewOverride { get; set; }
        public string? OverrideFor { get; set; }
        public string? StickyBadgeFor { get; set; }
        public string? TopRow { get; set; }
        public int SidebarOffset { get; set; }
        // The client can rebuild the same transcript with an extra visible
        // group around each entry. Change shape without changing message IDs.
        public bool AlternateLayouts { get; set; }
        public bool GroupConsecutive { get; set; }
        public (string Title, int Index)? WithdrawalBefore { get; set; }
        private int flat, wrapped;
        public (int Flat, int Wrapped) HistoryFrameCounts => (flat, wrapped);
        public (int Flat, int Wrapped) DrainHistoryFrames()
        {
            var counts = (flat, wrapped);
            flat = wrapped = 0;
            return counts;
        }
        public int VisibleLimit { get; set; } = 10;
        public int SelectionLag { get; set; }
        public int SelectionFrameDelayMs { get; set; }
        public int HistoryLag { get; set; }
        public int StaleFrameDelayMs { get; set; }
        private string? staleTranscript;
        private int staleFrames;
        public void RenderPreviousPane(string previous, int frames)
        {
            staleTranscript = previous;
            staleFrames = frames;
        }
        public string? ForceDestination { get; set; }
        public Action? OnDepart { get; set; }
        public Action? OnFocus { get; set; }
        public Action? OnType { get; set; }
        public string? InterruptAfterClick { get; set; }
        private string? selecting;
        private int remaining;
        public Dictionary<string, string> Drafts { get; } = new();
        public List<(string Title, string Text)> Clicks { get; } = [];
        public void AddThird() => messages["Cara"] = [(false, "initial-C"), (true, "anchor-C")];
        public void AddContact(string name,string key) => messages[name] = [(false,"initial-"+key),(true,"anchor-"+key)];
        public string[] Titles => [.. messages.Keys];
        public int OutgoingCount(string name) => messages[name].Count(x=>x.Outgoing)-1;
        public string[] RecentOut(string name) => messages[name].TakeLast(24)
            .Where(m=>m.Outgoing).Select(m=>m.Text).TakeLast(6).ToArray();
        public void TrimTo(string title, int length) => messages[title] = messages[title].TakeLast(length).ToList();
        public string[] Outgoing(string title) => messages[title].Where(m=>m.Outgoing).Skip(1).Select(m=>m.Text).ToArray();
        public record TestMessage(bool Outgoing,string Text);
        public void Save(string path) =>
            File.WriteAllText(path,Wire.Encode(messages.ToDictionary(p=>p.Key,
                p=>p.Value.Select(b=>new TestMessage(b.Outgoing,b.Text)).ToArray())));
        public void Load(string path)
        {
            var saved = System.Text.Json.JsonSerializer.Deserialize<Dictionary<string,TestMessage[]>>(File.ReadAllText(path),Wire.Json)!;
            foreach (var pair in saved) messages[pair.Key]=pair.Value.Select(i=>(i.Outgoing,i.Text)).ToList();
        }
        public bool BadToolbar { get; set; }
        public bool RejectFocus { get; set; }
        public bool DelayText { get; set; }
        public int KeyboardBatches { get; private set; }
        private string? focusedTitle;
        public void RequestKeyboard(Desktop.WindowInfo window, string title)
        {
            if (Open != title) throw new Guard("conversation_changed");
            if (RejectFocus) throw new Guard("visible_editor_not_focused");
            focusedTitle = Open;
            OnFocus?.Invoke();
        }
        public bool IsForeground(Desktop.WindowInfo window) => !RejectFocus && Open == focusedTitle;
        public void TypeText(Desktop.WindowInfo window, string text, Action claim, Func<bool> focused)
        {
            if (!focused() || Drafts.GetValueOrDefault(Open, "").Length != 0) throw new Guard("draft_changed");
            claim();
            if (FocusLossAtClaim) throw new FocusLostBeforeInput();
            KeyboardBatches++;
            if (!DelayText) Drafts[Open] = text;
            OnType?.Invoke();
        }
        public bool DisableSend { get; set; }
        private void SendCurrent(string target)
        {
            if (target != Open || !Drafts.TryGetValue(target, out string? text) || text.Length == 0)
                throw new InvalidOperationException("Wrong recipient or empty draft");
            Clicks.Add((target, text));
            BeforeInvoke?.Invoke();
            Append(target, text, true);
            Drafts[target] = "";
            AfterInvoke?.Invoke();
            if (InterruptAfterClick is { } next)
            {
                InterruptAfterClick = null;
                Open = next;
                throw new Guard("receipt_missing");
            }
        }
        private void Choose(string name)
        {
            if (name == FailSelection)
            {
                FailedSelections++;
                throw new Guard("test_row_unavailable");
            }
            OnDepart?.Invoke();
            staleTranscript = Open;
            staleFrames = HistoryLag;
            Switches++;
            var destination = ForceDestination ?? name;
            if (SelectionLag == 0)
            {
                Open=destination;
                Placeholder=false;
                return;
            }
            selecting=destination;
            remaining=SelectionLag;
        }
        public void ReplaceVisible(string title, string first, string last) =>
            messages[title] = [(false, first), (false, last)];
        private readonly Dictionary<string, List<(bool Outgoing, string Text)>> messages = new()
        {
            ["Alice"] = [(false, "initial-A"), (true, "anchor-A")],
            ["Bob"] = [(false, "initial-B"), (true, "anchor-B")],
        };
        public void Append(string title, string body, bool outgoing = false) => messages[title].Add((outgoing, body));
        private static readonly Desktop.WindowInfo TestWindow = new(new IntPtr(1), 1, "test", "1.1.36.0", "test");
        public Desktop.WindowInfo? MinimizedWindow() => Minimized && SupportsPassive ? TestWindow : null;
        public bool SameForReading(Desktop.WindowInfo window) => window == TestWindow && (!Minimized || SupportsPassive);
        public Desktop.WindowInfo Window(bool restoreMinimized = false)
        {
            if (Minimized && !restoreMinimized) throw new WindowGuard("visible_window_minimized", "1.1.36.0");
            Minimized = false;
            return TestWindow;
        }
        public bool RejectPartialFrames { get; set; }
        public int Skips { get; private set; }
        public int SelectionReads { get; private set; }

        public MsaaSnapshot.View? CaptureSelection(IntPtr handle, MsaaSnapshot.Prefix? previous)
        {
            var frame = Capture(handle);
            // Force a worst case where two labels happen to still match even
            // though the destination may now be visible.
            if (RejectPartialFrames && previous != null)
            {
                Skips++;
                return null;
            }
            SelectionReads++;
            return frame;
        }

        public MsaaSnapshot.View Capture(IntPtr handle)
        {
            BeforeCapture?.Invoke();
            if (selecting != null && remaining > 0 && SelectionFrameDelayMs > 0)
                Thread.Sleep(SelectionFrameDelayMs);
            if (selecting != null && remaining-- <= 0)
            {
                Open=selecting;
                Placeholder=false;
                selecting=null;
            }
            var nodes = new List<Node>();
            Node Add(int role, Node? parent = null, string? label = null, Rectangle? rect = null, Action? select = null, int state = 0)
            {
                var element = DispatchProxy.Create<IAccessible, AccessibleLabel>();
                var fields = (AccessibleLabel)(object)element;
                fields.Label = label;
                fields.Select = select;
                fields.State = state;
                fields.Bounds = rect ?? new Rectangle(0, 0, 1100, 700);
                var id = new Dictionary<string, string>();
                if (label != null) id["name"] = VisibleChatDriver.Hash(label);
                var node = new Node(nodes.Count, parent?.Index, role, state, id) { Element = element };
                nodes.Add(node);
                return node;
            }
            var root = Add(20);
            if (IncludeReaderProbes)
            {
                var group = Add(20, root, "structural");
                Add(41, group, "protected", state: 0x20000000);
            }
            // Full-height synthetic sidebar, including the 24-sender layout.
            int height = Math.Max(700, messages.Count * 70 + 20);
            int offset = height - 700;
            var side = Add(20, root, rect: new(0, 0, 300, height));
            Add(20, side);
            Add(20, side);
            var viewport = Add(20, Add(20, Add(20, side)));
            // Simulate a partially published client window. All row labels,
            // the active conversation and its editor remain visible.
            if (!IncompleteSidebar) Add(20, side);
            int y = 20 + SidebarOffset;
            foreach (var pair in messages.OrderByDescending(p => p.Key == TopRow))
            {
                string name = pair.Key;
                if (HideAll || Hide == name) continue;
                Add(41, Add(20, viewport), name, new(20, y, 70, 20), () => Choose(name));
                if (LevelFor == name) Add(41, Add(20, Add(20, viewport)), "12", new(95, y, 25, 20));
                Add(41, Add(20, viewport), ShowClock, new(220, y, 60, 20));
                var preview = OverrideFor == null || OverrideFor == name ? PreviewOverride : null;
                Add(41, Add(20, viewport), preview ?? pair.Value[^1].Text, new(20, y + 23, 160, 20));
                if (name == StickyBadgeFor) Add(41, Add(20, viewport), "1", new(246, y + 23, 20, 20));
                y += 70;
            }
            if (DuplicateTitle != null)
            {
                Add(41, Add(20, viewport), DuplicateTitle, new(20, y, 70, 20));
                Add(41, Add(20, viewport), ShowClock, new(220, y, 60, 20));
                Add(41, Add(20, viewport), "different sender", new(20, y + 23, 160, 20));
            }
            if (Placeholder)
            {
                Add(40, root, rect: new(630, 310, 80, 80));
                return new(nodes.Count, false, false, nodes);
            }
            var pane = Add(20, root, rect: new(300, 0, 800, height));
            var header = Add(20, Add(20, pane));
            Add(40, Add(20, header));
            Add(41, Add(20, header), Open, new(370, 15, 100, 22));
            Add(20, header);
            Add(40, pane);
            var content = Add(20, pane);
            var history = Add(20, Add(20, content));
            bool enclosed = AlternateLayouts && (flat + wrapped) % 4 < 2;
            if (enclosed) wrapped++; else flat++;
            y = 610 + offset;
            var transcript = staleFrames > 0 && staleTranscript != null ? staleTranscript : Open;
            if (staleFrames > 0)
            {
                if (StaleFrameDelayMs > 0) Thread.Sleep(StaleFrameDelayMs);
                staleFrames--;
            }
            var stream = messages[transcript];
            for (int i = stream.Count - 1; i >= Math.Max(0, stream.Count - VisibleLimit); i--)
            {
                var (outgoing, text) = stream[i];
                var row = Add(20, history);
                if (enclosed) row = Add(20, row);
                bool afterWithdrawal = WithdrawalBefore == (transcript, i);
                if (GroupConsecutive && !afterWithdrawal && i > 0 && stream[i - 1].Outgoing == outgoing)
                {
                    // The older sender icon may be outside the cropped window.
                    // Never synthesize a replacement at the crop boundary.
                    var continuation = row;
                    for (int k = 0; k < 5; k++) continuation = Add(20, continuation);
                    Add(41, continuation, text, new(outgoing ? 800 : 360, y, 200, 20));
                }
                else if (enclosed)
                {
                    Add(40, Add(34, Add(20, Add(20, row))), rect: new(outgoing ? 1050 : 315, y, 32, 32));
                    var body = row;
                    for (int depth = 0; depth < 5; depth++) body = Add(20, body);
                    Add(41, body, text, new(outgoing ? 800 : 360, y, 200, 20));
                    if (outgoing)
                    {
                        var receipt = Add(20, row);
                        Add(40, receipt, rect: new(938, y + 26, 14, 14));
                        Add(41, receipt, "已读", new(956, y + 26, 40, 14));
                    }
                }
                else
                {
                    Add(40, Add(20, row), rect: new(outgoing ? 1050 : 315, y, 32, 32));
                    Add(41, Add(20, row), text, new(outgoing ? 800 : 360, y, 200, 20));
                }
                y -= 50;
                if (afterWithdrawal)
                {
                    var group = Add(20, history, rect: new(348, y + 1, 694, 17));
                    Add(41, group, $"\"{transcript}\" 撤回了一条消息", new(620, y, 150, 18));
                    y -= 30;
                }
            }
            // Use the same MSAA selector, value checks and default action as the
            // production driver. Accessible objects and keyboard are synthetic.
            string target = Open;
            var toolbar = Add(20, content, rect: new(300, 635 + offset, 800, 65));
            bool expanded = Drafts.GetValueOrDefault(target, "").Length != 0;
            Add(20, toolbar, rect: new(300,635 + offset,800,0), state: expanded ? 0 : 0x10000);
            var editor = Add(20, Add(20, toolbar), rect: new(328, 642 + offset, 510, 46), state: 0x100000);
            var settings = (AccessibleLabel)(object)editor.Element!;
            string Value() => Drafts.GetValueOrDefault(target, "");
            settings.ReadValue = () => (Value().Length == 0 ? "发送消息" : Value()) + "\u200B";
            settings.LiveState = () => focusedTitle == target && Open == target ? 0x100004 : 0x100000;
            if (Value().Length == 0) Add(41, Add(20, editor), "发送消息", new(328, 649 + offset, 100, 30));
            Add(41, Add(20, editor), Value() + "\u200B", new(328, 649 + offset, 400, 30));
            if (!expanded)
            {
                var menu = Add(43, toolbar, rect: new(855, 647 + offset, 40, 40));
                Add(40, menu, rect: new(855, 647 + offset, 40, 40));
            }
            Add(40, toolbar, rect: new(922, 647 + offset, 40, 40));
            Add(40, toolbar, rect: new(BadToolbar ? 900 : 995, 647 + offset, 40, 40), select: () => SendCurrent(target),
                state: DisableSend ? 1 : 0x40);
            return new(nodes.Count, false, false, nodes);
        }
    }
}
