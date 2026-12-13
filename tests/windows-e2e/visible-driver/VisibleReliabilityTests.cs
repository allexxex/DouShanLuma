using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

internal static class VisibleReliabilityTests
{
    private static void Require(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    private static Job Reply(Incoming i, long id) =>
        new(id, i.Account, i.Contact, i.Conversation, i.NativeId, "automatic-" + id);

    private static void Scenario(string name, Action<string, VirtualChatWindow, Ledger, VisibleChatHub> run)
        => RunScenario(name, false, (dir, window, db, hub, _) => run(dir, window, db, hub));

    private static void RunScenario(string name, bool native,
        Action<string, VirtualChatWindow, Ledger, VisibleChatHub, IVisibleDesktop> run)
    {
        var dir = Directory.CreateTempSubdirectory("dsl-reliable-");
        try
        {
            using var db = new Ledger(dir.FullName);
            var window = new VirtualChatWindow();
            VisiblePipeFixture.Configure(dir.FullName, window);
            using var msaa = native ? new NativeAccessibleDesktop(window) : null;
            IVisibleDesktop source = msaa is null ? window : msaa;
            window.AlternateLayouts = native;
            var hub = new VisibleChatHub(dir.FullName, null, db, source);
            VisiblePipeFixture.Bind(hub, window);
            run(dir.FullName, window, db, hub, source);
            if (msaa != null)
            {
                var frames = msaa.DrainHistoryFrames();
                Require(msaa.Captures > 0 && msaa.Objects > msaa.Captures && frames.Item1 > 0 && frames.Item2 > 0,
                    "Expected complete Windows MSAA reads of both history layouts");
                Console.WriteLine($"MSAA {msaa.Captures} {msaa.Objects} {frames.Item1} {frames.Item2}");
            }
            Console.WriteLine("PASS " + name);
        }
        finally { dir.Delete(true); }
    }

    private static Incoming CommonTail(VirtualChatWindow desktop, Ledger db, VisibleChatHub hub)
    {
        foreach (var name in new[] { "Bob", "Alice" })
        {
            desktop.Open = name;
            foreach (var body in new[] { "one", "two", "three" }) desktop.Append(name, body);
            hub.Poll();
        }
        Require(db.Pending().Count == 6, "Failed to establish common history");
        var source = db.Pending().Single(e => e.Contact == "a" && e.Text == "three");
        foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
        return source;
    }

    public static void RoutingEdges(bool native = false)
    {
        void Edge(string name, Action<string, VirtualChatWindow, Ledger, VisibleChatHub, IVisibleDesktop> run)
            => RunScenario(name, native, run);

        Edge("a line arriving during the switch stays with the departing sender", (_, desktop, db, hub, _) =>
        {
            CommonTail(desktop, db, hub);
            desktop.VisibleLimit = 4;
            desktop.OnDepart = () => { desktop.OnDepart = null; desktop.Append("Alice", "only-A"); };
            desktop.Append("Bob", "only-B");
            desktop.HistoryLag = 14;
            hub.Poll();
            Require(db.Pending().All(i => i.Contact != "b" || i.Text == "only-B"),
                "Transferred a private line: " + string.Join(",", db.Pending().Select(i => i.Contact + "/" + i.Text)));
            for (int i = 0; i < 4; i++) { desktop.TimeOffset += 2_000; hub.Poll(); }
            Require(db.Pending().Count == 2 && db.Pending().Any(i => i.Contact == "a" && i.Text == "only-A")
                && db.Pending().Any(i => i.Contact == "b" && i.Text == "only-B"), "Did not recover both contacts");
        });

        Edge("matching previews and matching cropped histories wait for distinct context across restart", (dir, desktop, db, hub, source) =>
        {
            CommonTail(desktop, db, hub);
            desktop.VisibleLimit = 5;
            desktop.OnDepart = () =>
            {
                desktop.OnDepart = null;
                desktop.Append("Alice", "A-private");
                desktop.Append("Alice", "same-preview");
            };
            desktop.Append("Bob", "B-private");
            desktop.Append("Bob", "same-preview");
            desktop.HistoryLag = 14;
            hub.Poll();
            Require(db.Pending().Count == 0, "The shared suffix and preview cannot prove the sender");
            desktop.HistoryLag = 0;
            desktop.RenderPreviousPane("Alice", 3);
            using var next = new Ledger(dir);
            var reopened = new VisibleChatHub(dir, null, next, source);
            reopened.Poll();
            Require(db.Pending().Count == 0 && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0,
                "A restart must not turn an ambiguous line into an event");
            desktop.VisibleLimit = 10;
            for (int i = 0; i < 5; i++) { desktop.TimeOffset += 4_000; reopened.Poll(); }
            var entries = db.Pending();
            Require(entries.Count == 4 && entries.Where(i => i.Contact == "a").Select(i => i.Text).SequenceEqual(["A-private", "same-preview"])
                && entries.Where(i => i.Contact == "b").Select(i => i.Text).SequenceEqual(["B-private", "same-preview"]),
                "Failed to restore the two unique histories: " + string.Join(", ", entries.Select(i => i.Contact + "/" + i.Text)) +
                " states: " + string.Join(", ", reopened.Status.Chats!.Select(i => i.Contact + "/" + i.Detail)));
            foreach (var item in entries.Where(i => i.Text.EndsWith("-private")))
            {
                var job = Reply(item, item.Contact == "a" ? 941 : 942);
                desktop.TimeOffset += 4_000;
                Require(reopened.Execute(job, false).State == "sent" && reopened.Execute(job, false).State == "sent",
                    "Retransmission should return the receipt");
            }
            Require(desktop.Clicks.Count == 2 && desktop.KeyboardBatches == 2
                && desktop.Clicks.Contains(("Alice", "automatic-941")) && desktop.Clicks.Contains(("Bob", "automatic-942")),
                "Misrouted or repeated a click after recovery");
        });

        Edge("older repeated words before a distinct checkpoint cannot block a new line", (_, desktop, db, hub, _) =>
        {
            desktop.Open = "Alice";
            foreach (var line in new[] { "same", "same", "same" }) desktop.Append("Alice", line);
            desktop.Append("Alice", "only Alice", true);
            desktop.Append("Alice", "later");
            hub.Poll();
            desktop.Open = "Bob";
            foreach (var line in new[] { "same", "same", "same" }) desktop.Append("Bob", line);
            hub.Poll();
            foreach (var item in db.Pending()) db.Ack(item.Account, item.Conversation, item.NativeId);
            desktop.VisibleLimit = 5;
            desktop.Open = "Alice";
            desktop.Append("Alice", "same");
            hub.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "same" }],
                "Old repeated words hid a later uniquely anchored arrival");
            var reply = Reply(db.Pending().Single(), 945);
            Require(hub.Execute(reply, false).State == "sent" && hub.Execute(reply, false).State == "sent"
                && desktop.KeyboardBatches == 1 && desktop.Clicks.SequenceEqual([("Alice", reply.Text)]),
                "A different chat sharing old words delayed a verified reply");
        });

        Edge("a second sender can start one line earlier than the open checkpoint", (_, desktop, db, hub, _) =>
        {
            CommonTail(desktop, db, hub);
            desktop.Append("Alice", "four");
            hub.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "four" }], "The later checkpoint was not set");
            foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
            desktop.VisibleLimit = 5;
            desktop.Append("Bob", "four");
            desktop.Append("Bob", "only-B");
            desktop.RenderPreviousPane("Bob", 2);
            hub.Poll();
            Require(db.Pending().All(i => i.Contact != "a"), "Bob's line was attributed to Alice");
            desktop.VisibleLimit = 12;
            for (int i = 0; i < 4; i++) { desktop.TimeOffset += 3_500; hub.Poll(); }
            Require(db.Pending() is [{ Contact: "b", Text: "four" }, { Contact: "b", Text: "only-B" }],
                "The earlier checkpoint must deliver both messages once");
        });

        Edge("a window growing during a switch cannot erase the shorter competing history", (_, desktop, db, hub, _) =>
        {
            foreach (var name in new[] { "Bob", "Alice" })
            {
                desktop.Open = name;
                foreach (var line in new[] { "zero", "one", "two", "three" }) desktop.Append(name, line);
                hub.Poll();
            }
            Require(db.Pending().Count == 8, "Failed to align window histories");
            foreach (var item in db.Pending()) db.Ack(item.Account, item.Conversation, item.NativeId);
            desktop.VisibleLimit = 3;
            desktop.OnDepart = () =>
            {
                desktop.OnDepart = null;
                desktop.VisibleLimit = 6;
                desktop.Append("Alice", "A-private");
                desktop.Append("Alice", "same-preview");
            };
            desktop.Append("Bob", "B-private");
            desktop.Append("Bob", "same-preview");
            desktop.HistoryLag = 14;
            hub.Poll();
            Require(db.Pending().Count == 0, "A shared preview authorized a wider pane");
            desktop.HistoryLag = 0;
            desktop.VisibleLimit = 12;
            desktop.RenderPreviousPane("Alice", 0);
            for (int i = 0; i < 5; i++) { desktop.TimeOffset += 4_000; hub.Poll(); }
            var restored = db.Pending();
            Require(restored.Count == 4 && restored.Where(i => i.Contact == "a").Select(i => i.Text).SequenceEqual(["A-private", "same-preview"])
                && restored.Where(i => i.Contact == "b").Select(i => i.Text).SequenceEqual(["B-private", "same-preview"]),
                "The histories did not recover after the window settled");
        });

        Edge("a lagging preview cannot rule out the departing sender", (_, desktop, db, hub, _) =>
        {
            CommonTail(desktop, db, hub);
            desktop.VisibleLimit = 5;
            desktop.OverrideFor = "Alice";
            desktop.PreviewOverride = "three";
            desktop.OnDepart = () =>
            {
                desktop.OnDepart = null;
                desktop.Append("Alice", "A-private");
                desktop.Append("Alice", "same-preview");
            };
            desktop.Append("Bob", "B-private");
            desktop.Append("Bob", "same-preview");
            desktop.HistoryLag = 14;
            hub.Poll();
            Require(desktop.OnDepart == null && db.Pending().Count == 0 && desktop.KeyboardBatches == 0
                && desktop.Clicks.Count == 0, "An unchanged sidebar preview authorized an ambiguous frame");
            desktop.PreviewOverride = desktop.OverrideFor = null;
            desktop.HistoryLag = 0;
            desktop.RenderPreviousPane("Alice", 0);
            desktop.VisibleLimit = 10;
            for (int i = 0; i < 5; i++) { desktop.TimeOffset += 4_000; hub.Poll(); }
            var entries = db.Pending();
            Require(entries.Count == 4 && entries.Where(i => i.Contact == "a").Select(i => i.Text)
                .SequenceEqual(["A-private", "same-preview"]) && entries.Where(i => i.Contact == "b")
                .Select(i => i.Text).SequenceEqual(["B-private", "same-preview"]),
                "The restored sidebar and history must recover each sender exactly once");
        });

        Edge("switching from an unbound chat cannot import its matching history", (_, desktop, db, hub, _) =>
        {
            desktop.Open = "Bob";
            foreach (var line in new[] { "one", "two", "three" }) desktop.Append("Bob", line);
            hub.Poll();
            Require(db.Pending().Count == 3, "Bob's checkpoint was not established");
            foreach (var item in db.Pending()) db.Ack(item.Account, item.Conversation, item.NativeId);
            desktop.AddContact("Dan", "D");
            foreach (var line in new[] { "one", "two", "three", "Dan-private" }) desktop.Append("Dan", line);
            desktop.Open = "Dan";
            desktop.VisibleLimit = 4;
            desktop.HistoryLag = 14;
            desktop.Append("Bob", "only-B");
            hub.Poll();
            Require(desktop.Switches > 0 && db.Pending().All(i => i.Contact == "b" && i.Text == "only-B")
                && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0,
                "Unbound history was used as a source for the bound contact");
            desktop.HistoryLag = 0;
            desktop.RenderPreviousPane("Dan", 0);
            // Keep the first three identical rows. Only the actual tail now
            // differs, and the selected row must agree before it can resume.
            for (int i = 0; i < 4; i++) { desktop.TimeOffset += 4_000; hub.Poll(); }
            Require(db.Pending() is [{ Contact: "b", Text: "only-B" }], "Bob's arrival must survive the switch");
            var job = Reply(db.Pending().Single(), 946);
            Require(hub.Execute(job, false).State == "sent" && hub.Execute(job, false).State == "sent"
                && desktop.KeyboardBatches == 1 && desktop.Clicks.SequenceEqual([("Bob", job.Text)]),
                "The confirmed reply must go only to Bob, once");
        });

        Edge("the new transcript cannot be attributed to an old heading", (_, desktop, db, hub, _) =>
        {
            CommonTail(desktop, db, hub);
            desktop.VisibleLimit = 4;
            desktop.Append("Bob", "only-B");
            desktop.RenderPreviousPane("Bob", 2);
            Require(desktop.Open == "Alice", "Expected the old heading above Bob's new transcript");
            hub.Poll();
            Require(db.Pending().All(i => i.Contact == "b" && i.Text == "only-B"),
                "The old heading authorized a new line from the other contact");
            desktop.VisibleLimit = 10;
            for (int i = 0; i < 4; i++) { desktop.TimeOffset += 4_000; hub.Poll(); }
            Require(db.Pending() is [{ Contact: "b", Text: "only-B" }], "Cross-delivered under the old heading");
        });

        Edge("two cropped identical chats cannot authorize typing until context returns", (_, desktop, db, hub, _) =>
        {
            var job = Reply(CommonTail(desktop, db, hub), 943);
            desktop.VisibleLimit = 3;
            var held = hub.Execute(job, false);
            Require(held is { State: "retry", Reason: "visible_source_ambiguous" }
                && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0 && db.Lookup(job.Id) == null,
                "Shared context authorized typing or an attempt");
            desktop.VisibleLimit = 10;
            Require(hub.Execute(job, false).State == "sent" && hub.Execute(job, false).State == "sent"
                && desktop.KeyboardBatches == 1 && desktop.Clicks.SequenceEqual([("Alice", job.Text)]),
                "A deferred reply did not settle exactly once with distinct context");
        });

        Edge("an old heading cannot claim another contact's matching outgoing receipt", (_, desktop, db, hub, _) =>
        {
            var job = Reply(CommonTail(desktop, db, hub), 944);
            var anchor = new[] { "one", "two", "three" }.Select(s => new VisibleBubble(false, s).Fingerprint()).ToArray();
            db.Arm(job, Wire.Encode(anchor), visible: true);
            desktop.VisibleLimit = 4;
            desktop.Append("Bob", job.Text, true);
            desktop.RenderPreviousPane("Bob", 3);
            var held = hub.Execute(job, true);
            Require(held.State == "unknown" && db.Lookup(job.Id)?.Result == null,
                "Another contact's matching bubble was reported as a receipt");
            desktop.RenderPreviousPane("Bob", 0);
            desktop.VisibleLimit = 10;
            desktop.Append("Alice", job.Text, true);
            Require(hub.Execute(job, true).State == "sent" && hub.Execute(job, true).State == "sent"
                && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0,
                "Recovery must confirm only the correct bubble without typing");
        });

        Edge("an overdue quiet contact gets a turn despite nonstop busy senders", (_, desktop, db, hub, _) =>
        {
            desktop.Idle = true;
            desktop.Append("Cara", "anchor-C");
            desktop.TimeOffset += 91_000;
            int expected = 0;
            for (int i = 0; i < 18; i++)
            {
                string sender = desktop.Open == "Alice" ? "Bob" : "Alice";
                desktop.Append(sender, "line-" + i);
                expected++;
                desktop.TimeOffset += 5_000;
                hub.Poll();
            }
            Require(db.Pending().Count(i => i.Contact == "c" && i.Text == "anchor-C") == 1, "Silent sender starved");
            for (int i = 0; i < 4; i++) { desktop.TimeOffset += 2_000; hub.Poll(); }
            Require(db.Pending().Count == expected + 1, "An actual hint was discarded");
        });

        Edge("revisits after queued replies cannot starve an overdue quiet sender", (_, desktop, db, hub, _) =>
        {
            desktop.Open = "Bob";
            for (int i = 0; i < 8; i++) desktop.Append("Bob", "queued-" + i);
            hub.Poll();
            var sources = db.Pending().ToArray();
            Require(sources.Length == 8 && sources.All(i => i.Contact == "b"), "Missing queued sources");
            desktop.Open = "Alice";
            hub.Poll();
            desktop.Idle = true;
            desktop.Append("Cara", "anchor-C");
            desktop.TimeOffset += 91_000;
            for (int i = 0; i < sources.Length; i++)
            {
                var job = Reply(sources[i], 950 + i);
                Require(hub.Execute(job, false).State == "sent" && desktop.Clicks[^1] == ("Bob", job.Text),
                    "A queued reply went to the wrong sender");
                desktop.TimeOffset += 2_000;
                hub.Poll();
            }
            var entries = db.Pending();
            Require(entries.Count == 9 && entries.Count(i => i.Contact == "c" && i.Text == "anchor-C") == 1
                && desktop.KeyboardBatches == 8 && desktop.Clicks.Count == 8, "Revisits starved the idle check");
            var recovered = Reply(entries.Single(i => i.Contact == "c"), 958);
            Require(hub.Execute(recovered, false).State == "sent" && hub.Execute(recovered, false).State == "sent"
                && desktop.KeyboardBatches == 9 && desktop.Clicks.Count == 9 && desktop.Clicks[^1] == ("Cara", recovered.Text),
                "The quiet sender did not receive exactly one reply");
        });
    }

    public static void WithdrawalBurst(bool native = false)
    {
        RunScenario("three inputs around a withdrawal, denied focus, restart, ordered receipts and no replay",
            native, (dir, desktop, db, hub, source) =>
        {
            desktop.GroupConsecutive = true;
            desktop.AlternateLayouts = true;
            desktop.Open = "Bob";
            hub.Poll();
            desktop.Append("Alice", "one");
            desktop.Append("Alice", "two");
            desktop.WithdrawalBefore = ("Alice", 4);
            desktop.Append("Alice", "three");

            using var resumed = new Ledger(dir);
            var afterUpgrade = new VisibleChatHub(dir, null, resumed, source);
            for (int i = 0; i < 4 && resumed.Pending().Count == 0; i++)
            {
                desktop.TimeOffset += 2_000;
                afterUpgrade.Poll();
            }
            var events = resumed.Pending();
            Require(desktop.Open == "Alice" && events.All(e => e.Contact == "a" && !e.LaterOutgoingVisible)
                && events.Select(e => e.Text).SequenceEqual(["one", "two", "three"])
                && events.Select(e => e.NativeId).Distinct().Count() == 3,
                "The withdrawal must neither hide an input nor create an extra one");
            var jobs = events.Select((e, i) => Reply(e, 101 + i)).ToArray();
            foreach (var e in events) resumed.Ack(e.Account, e.Conversation, e.NativeId);
            desktop.RejectFocus = true;
            Require(afterUpgrade.Execute(jobs[0], false).Reason == "visible_editor_not_focused"
                && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0, "Unexpected input without focus");
            desktop.RejectFocus = false;
            foreach (var job in jobs)
                Require(afterUpgrade.Execute(job, false).State == "sent", "A reply was lost in the burst");

            using var next = new Ledger(dir);
            var again = new VisibleChatHub(dir, null, next, source);
            again.Poll();
            Require(next.Pending().Count == 0 && jobs.All(job => again.Execute(job, false).State == "sent")
                && desktop.KeyboardBatches == 3 && desktop.Clicks.SequenceEqual(jobs.Select(job => ("Alice", job.Text))),
                "A replay or recipient change occurred after restart");
            desktop.Append("Alice", "after");
            again.Poll();
            var fresh = next.Pending().Single();
            Require(fresh is { Contact: "a", Text: "after" } && jobs.All(j => j.SourceNativeId != fresh.NativeId)
                && again.Execute(Reply(fresh, 104), false).State == "sent"
                && desktop.KeyboardBatches == 4 && desktop.Clicks.Count == 4,
                "The fresh post-restart input was not answered exactly once");
        });
    }

    public static void Run()
    {
        WithdrawalBurst();
        RoutingEdges();
        Scenario("a scoped capture never spans input or click boundaries", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "ready");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 886);
            int frames = 0, focus = 0, type = 0, invoke = 0;
            desktop.BeforeCapture = () => frames++;
            desktop.OnFocus = () => focus = frames;
            desktop.OnType = () => type = frames;
            desktop.BeforeInvoke = () => invoke = frames;
            long start = Environment.TickCount64;
            var result = hub.Execute(job, false);
            Require(result.State == "sent" && desktop.KeyboardBatches == 1 && desktop.Clicks.Count == 1,
                "Missing or duplicate delivery");
            Require(focus >= 2 && type > focus && invoke >= type + 2 && frames >= invoke + 2 && frames <= 8,
                $"Expected fresh focus, input, draft, click, receipt and commit reads: {focus}/{type}/{invoke}/{frames}");
            Require(hub.NextPoll(start - 1, start - 8_000) == start &&
                hub.NextPoll(start, start - 1) <= Environment.TickCount64 + 350, "Unbounded poll deferral");
            hub.Poll();
            Require(hub.NextPoll(start, start - 1) == start, "A receipt postponed a later scan");
        });

        Scenario("an arrival between receipt and commit survives without replaying the click", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "first");
            hub.Poll();
            var message = db.Pending().Single();
            var job = Reply(message, 887);
            int after = 0;
            desktop.BeforeCapture = () =>
            {
                if (desktop.Clicks.Count == 1 && ++after == 2) desktop.Append("Alice", "again");
            };
            Require(hub.Execute(job, false).State == "sent" && db.Pending().Count == 1 && after == 2,
                "A racing transcript was committed without two consistent views");
            desktop.BeforeCapture = null;
            hub.Poll();
            Require(db.Pending().Count == 2 && db.Pending().Single(i => i.Text == "again") is
                { LaterOutgoingVisible: false, Contact: "a" }, "The second arrival was lost or suppressed");
            Require(hub.Execute(job, false).State == "sent" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Count == 1, "A completed action was replayed");
        });

        Scenario("moved sidebar row after locating a reply target blocks the switch", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "respond later");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 888);
            desktop.Open = "Bob";
            int frames = 0, baseline = desktop.Switches;
            desktop.BeforeCapture = () => { if (++frames == 2) desktop.TopRow = "Bob"; };
            var moved = hub.Execute(job, false);
            Require(moved.State == "retry" && moved.Reason == "target_row_changed" && desktop.Open == "Bob" &&
                desktop.Switches == baseline && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0,
                "An old selection survived a sidebar reorder");
            desktop.BeforeCapture = null;
            Require(hub.Execute(job, false).State == "sent" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Single() == ("Alice", job.Text), "A stable row did not recover exactly once");
        });

        Scenario("grouped identical bursts, cropped sender, wrapping, restart and interleaved equal replies", (dir, window, db, hub) =>
        {
            window.AlternateLayouts = true;
            window.GroupConsecutive = true;
            const string body = "重复消息 🙂";
            for (int i = 0; i < 3; i++) window.Append("Alice", body);
            window.VisibleLimit = 2;
            hub.Poll();
            Require(db.Pending().Count == 0 && hub.Status.Chats![0].Detail == "visible_history_too_short",
                "A cropped sender must not be guessed or advance the cursor");

            window.VisibleLimit = 10;
            window.TimeOffset += 35_000;
            foreach (var title in new[] { "Bob", "Cara" })
                for (int i = 0; i < 3; ++i) window.Append(title, body);
            for (int i = 0; i < 12 && db.Pending().Count < 9; ++i)
            {
                window.TimeOffset += 1_000;
                hub.Poll();
            }
            var events = db.Pending();
            Require(events.Count == 9 && events.Select(e => e.NativeId).Distinct().Count() == 9 &&
                events.All(e => e.Text == body && !e.LaterOutgoingVisible) &&
                window.Titles.All(t => events.Count(e => e.Name == t) == 3), "Lost or merged an equal incoming");
            var known = events.Select(e => e.NativeId).ToHashSet();
            var reopened = new VisibleChatHub(dir, null, db, window);
            foreach (var title in window.Titles)
            {
                window.Open = title;
                reopened.Poll();
            }
            Require(db.Pending().Count == 9 && known.SetEquals(db.Pending().Select(e => e.NativeId)),
                "A different layout must not replay stored inputs");
            foreach (var e in events) db.Ack(e.Account, e.Conversation, e.NativeId);
            var jobs = new List<Job>();
            for (int round = 0; round < 3; round++)
            {
                foreach (var title in new[] { "Bob", "Alice", "Cara" })
                {
                    var e = events.Where(e => e.Name == title).ElementAt(round);
                    var job = new Job(900 + jobs.Count, e.Account, e.Contact, e.Conversation, e.NativeId, "相同回复");
                    jobs.Add(job);
                    window.TimeOffset += 2_000;
                    var result = reopened.Execute(job, false);
                    Require(result.State == "sent" && window.Clicks.Count == jobs.Count
                        && window.Clicks[^1] == (title, job.Text), "Grouped reply misrouted or failed: " + result.Reason);
                }
            }
            reopened = new VisibleChatHub(dir, null, db, window);
            foreach (var job in jobs.AsEnumerable().Reverse())
                Require(reopened.Execute(job, false).State == "sent", "Lost the stored reply after restart");
            Require(window.KeyboardBatches == 9 && window.Clicks.Count == 9 && db.Pending().Count == 0,
                "Grouped receipt replay caused a repeated input or click");
            window.Append("Alice", body);
            for (int i = 0; i < 6 && db.Pending().Count == 0; ++i)
            {
                window.TimeOffset += 2_000;
                reopened.Poll();
            }
            Require(db.Pending() is [{ Name: "Alice", LaterOutgoingVisible: false } last]
                && !known.Contains(last.NativeId), "Fresh equal input must survive a run of equal outgoing replies");
        });

        Scenario("absent, ambiguous and nickname-shaped previews are distinct before input and click", (_, desktop, db, hub) =>
        {
            desktop.Hide = "Bob";
            hub.Poll();
            Require(hub.Status.Chats![1].Detail == "target_row_missing", "An off-list contact is not a duplicate");
            desktop.Hide = null;
            desktop.LevelFor = "Bob";
            desktop.Append("Bob", "Alice");
            desktop.Open = "Bob";
            hub.Poll();
            Require(hub.Status.Chats![0].Detail == "visible_waiting_for_conversation",
                "A preview below a level badge is not another row");
            desktop.Open = "Alice";
            desktop.Append("Alice", "new A");
            desktop.DuplicateTitle = "Alice";
            hub.Poll();
            Require(hub.Status.Chats![0].Detail == "target_row_ambiguous"
                && db.Pending() is [{ Contact: "b", Text: "Alice" }], "Ambiguous selection must not advance the cursor");
            desktop.DuplicateTitle = null;
            hub.Poll();
            var job = Reply(db.Pending().Single(e => e.Contact == "a"), 707);
            desktop.DuplicateTitle = "Alice";
            var blocked = hub.Execute(job, false);
            Require(blocked.Reason == "target_row_ambiguous" && desktop.KeyboardBatches == 0
                && desktop.Clicks.Count == 0, "A selected but duplicated title permitted input");
            desktop.DuplicateTitle = null;
            desktop.OnType = () => desktop.DuplicateTitle = "Alice";
            var held = hub.Execute(job, false);
            Require(held.Reason == "target_row_ambiguous" && desktop.Clicks.Count == 0
                && desktop.KeyboardBatches == 1, "A second row appeared while typing");
            desktop.OnType = null;
            desktop.DuplicateTitle = null;
            Require(hub.Execute(job, false).State == "sent" && desktop.KeyboardBatches == 1
                && desktop.Clicks.SequenceEqual([("Alice",job.Text)]), "Recovery repeated input or used the wrong recipient");
        });

        Scenario("a slow previous transcript defers replies without poisoning the destination cursor", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "private to A");
            hub.Poll();
            desktop.Append("Bob", "private to B");
            desktop.Open = "Bob";
            desktop.RenderPreviousPane("Alice", 2);
            for (int i = 0; i < 2; i++)
            {
                hub.Poll();
                Require(hub.Status.Chats![1].Detail == "visible_history_changed",
                    "A known previous pane cannot establish a history gap: " + hub.Status.Chats![1].Detail);
                Require(db.Pending() is [{ Contact: "a", Text: "private to A" }]
                    && desktop.Clicks.Count == 0, "Previous body must stay in its original chat");
            }
            hub.Poll();
            hub.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "private to A" }, { Contact: "b", Text: "private to B" }],
                "Destination did not recover exactly once");
            desktop.ReplaceVisible("Bob", "unrelated", "unrelated tail");
            hub.Poll();
            Require(hub.Status.Chats![1].Detail == "visible_history_gap" && db.Pending().Count == 2,
                "A real gap must still require manual recovery");
        });

        Scenario("an unchanging wrong pane times out and preserves the last trusted checkpoint", (_, desktop, db, hub) =>
        {
            desktop.Open = "Bob";
            var chat = hub.Status.Chats![1];
            var before = db.Cursor("visible:fixture", chat.Conversation).Last;
            desktop.RenderPreviousPane("Alice", 4);
            hub.Poll();
            Require(hub.Status.Chats![1].Detail == "visible_history_changed", "Expected guarded transition");
            desktop.TimeOffset += 8_001;
            hub.Poll();
            Require(hub.Status.Chats![1].Detail == "visible_history_gap" && db.Pending().Count == 0
                && db.Cursor("visible:fixture", chat.Conversation).Last == before && desktop.KeyboardBatches == 0,
                "Long-lived conflict must become a hard block without moving the cursor");
            desktop.RenderPreviousPane("Alice", 0);
            desktop.Append("Bob", "clean after conflict");
            hub.Poll();
            Require(db.Pending() is [{ Contact: "b", Text: "clean after conflict" }], "Verified history did not resume");
        });

        Scenario("four slow original titles followed by a verified destination need only one selection", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "after late title");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 936);
            desktop.Open = "Bob";
            hub.Poll();
            desktop.SelectionLag = 4;
            desktop.SelectionFrameDelayMs = 360;
            var result = hub.Execute(job, false);
            Require(result.State == "sent" && desktop.Switches == 1 && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Single() == ("Alice", job.Text) && db.Pending().Count == 1,
                $"Late title returned {result.State} ({result.Reason}), reads={desktop.SelectionReads}, inputs={desktop.KeyboardBatches}, clicks={desktop.Clicks.Count}");
            Require(hub.Execute(job, false).State == "sent" && desktop.Clicks.Count == 1, "Repeated a verified click");
        });

        Scenario("an unchanged old title cannot move the cursor or authorize typing", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "never switched");
            hub.Poll();
            var msg = db.Pending().Single();
            var job = Reply(msg, 937);
            var before = db.Cursor(msg.Account, msg.Conversation).Last;
            desktop.Open = "Bob";
            hub.Poll();
            desktop.Drafts["Bob"] = "keep this";
            desktop.ForceDestination = "Bob";
            desktop.RejectPartialFrames = true;
            var result = hub.Execute(job, false);
            Require(result.State == "retry" && desktop.Open == "Bob" && desktop.KeyboardBatches == 0 &&
                desktop.Clicks.Count == 0 && desktop.Drafts["Bob"] == "keep this" && desktop.Skips <= 4 &&
                db.Cursor(msg.Account, msg.Conversation).Last == before, "Unchanged title incorrectly authorized a reply");
        });

        Scenario("slow native captures still finish one verified selection without retry churn", (_, desktop, db, hub) =>
        {
            desktop.Open = "Bob";
            desktop.Append("Bob", "only Bob can receive the answer");
            hub.Poll();
            var job = Reply(db.Pending().Single(i => i.Contact == "b"), 824);
            desktop.Open = "Alice";
            hub.Poll();
            desktop.HistoryLag = 5;
            desktop.StaleFrameDelayMs = 550;
            desktop.AlternateLayouts = true;
            var result = hub.Execute(job, false);
            Require(result.State == "sent" && desktop.Switches == 1 && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.SequenceEqual([("Bob",job.Text)]),
                "Five confirmed stale samples caused a second switch or an incomplete reply: " + result.Reason);
            Require(hub.Execute(job, false).State == "sent" && desktop.Clicks.Count == 1 &&
                desktop.KeyboardBatches == 1 && db.Pending().Count == 1,
                "Replaying the completed request must not click or insert history twice");
        });

        Scenario("slow COM scheduling cannot discard the first fresh pane after five stale frames", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "follow this source");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 889);
            desktop.Open = "Bob";
            hub.Poll();
            desktop.HistoryLag = 5;
            // Five blocked frames can cost more than the original 4.8 s
            // even with a 550 ms UI delay when the COM provider is busy.
            desktop.StaleFrameDelayMs = 1_010;
            var sent = hub.Execute(job, false);
            Require(sent.State == "sent" && desktop.Switches == 1 && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Single() == ("Alice", job.Text),
                "Fresh pane was not verified in the original action: " + sent.Reason);
        });

        Scenario("equal first labels cannot authorize input or hold the new pane indefinitely", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "check the destination");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 934);
            desktop.Open = "Bob";
            hub.Poll();
            desktop.HistoryLag = 1;
            desktop.RejectPartialFrames = true;
            int fullBeforeFocus = 0;
            desktop.OnFocus = () => fullBeforeFocus = desktop.SelectionReads;
            var sent = hub.Execute(job, false);
            Require(sent.State == "sent" && desktop.Skips == 4 && fullBeforeFocus == 2 &&
                desktop.Switches == 1 && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Single() == ("Alice", job.Text), "The first fully verified destination was not used");
        });

        Scenario("partial reads do not grant a stale transcript or clear unread input", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "first");
            hub.Poll();
            var msg = db.Pending().Single();
            var job = Reply(msg, 935);
            var before = db.Cursor(msg.Account, msg.Conversation).Last;
            desktop.Open = "Bob";
            hub.Poll();
            desktop.HistoryLag = 100;
            desktop.RejectPartialFrames = true;
            var result = hub.Execute(job, false);
            Require(result.State == "retry" && desktop.Skips == 4 && desktop.SelectionReads >= 2 &&
                desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0 && db.Pending().Count == 1 &&
                db.Cursor(msg.Account, msg.Conversation).Last == before && !db.OwnsDraft(job),
                "Partial history resulted in a stale cursor, draft or send");
        });

        Scenario("a late reply switch retains its turn once without losing a new sender", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "for Alice");
            hub.Poll();
            desktop.Open = "Bob";
            desktop.Append("Bob", "for Bob");
            hub.Poll();
            var a = Reply(db.Pending().Single(i => i.Contact == "a"), 810);
            var b = Reply(db.Pending().Single(i => i.Contact == "b"), 811);
            desktop.Open = "Alice";
            hub.Poll();
            desktop.HistoryLag = 100;
            var early = hub.Execute(b, false);
            Require(early.State == "retry" && early.Reason == "visible_history_changed"
                && desktop.KeyboardBatches == 0, "A wrong transcript permitted composing");
            desktop.RenderPreviousPane("Alice", 0);
            desktop.HistoryLag = 0;
            desktop.Append("Cara", "another sender");
            hub.Poll();
            Require(desktop.Open == "Bob" && desktop.Switches == 1, "Poll took the pending reply's turn");
            var delayed = hub.Execute(a, false);
            Require(delayed.State == "retry" && delayed.Reason == "visible_switching_conversation"
                && desktop.Switches == 1 && desktop.KeyboardBatches == 0,
                "An unrelated queued reply switched away from the just-verified pane");
            Require(hub.Execute(b, false).State == "sent" && hub.Execute(b, false).State == "sent",
                "The delayed reply must finish once");
            hub.Poll();
            Require(db.Pending().Count == 3 && db.Pending().Single(i => i.Contact == "c").Text == "another sender"
                && desktop.Open == "Cara", "The pending visit for a new arrival was lost");
            Require(hub.Execute(a, false).State == "sent" && desktop.KeyboardBatches == 2 &&
                desktop.Clicks.SequenceEqual([("Bob", b.Text), ("Alice", a.Text)]), "Wrong reply ordering");
        });

        Scenario("a cancelled delayed job cannot block other chats past its bounded turn", (_, desktop, db, hub) =>
        {
            desktop.Open = "Bob";
            desktop.Append("Bob", "for Bob");
            hub.Poll();
            var b = Reply(db.Pending().Single(), 812);
            desktop.Open = "Alice";
            hub.Poll();
            desktop.HistoryLag = 100;
            Require(hub.Execute(b, false).State == "retry", "Expected a delayed reply");
            desktop.RenderPreviousPane("Alice", 0);
            desktop.HistoryLag = 0;
            hub.Poll();
            desktop.Append("Cara", "next");
            desktop.TimeOffset += 2_501;
            hub.Poll();
            Require(desktop.Open == "Cara" && db.Pending().Count == 2 && desktop.KeyboardBatches == 0,
                "A cancelled job left the switched pane parked");
        });

        Scenario("queued replies precede a speculative revisit without losing a hidden message", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "same");
            desktop.Append("Bob", "answer me");
            desktop.OnDepart = () =>
            {
                desktop.Append("Alice", "same");
                desktop.OnDepart = null;
            };
            hub.Poll();
            var b = Reply(db.Pending().Single(i => i.Contact == "b"), 813);
            desktop.TimeOffset += 1_501;
            Require(hub.Execute(b, false).State == "sent", "Could not confirm the reply before revisit");
            hub.Poll();
            Require(desktop.Open == "Bob" && desktop.Switches == 1, "A revisit preempted the reply burst");
            desktop.TimeOffset += 1_001;
            hub.Poll();
            Require(desktop.Open == "Alice" && desktop.Switches == 2 && db.Pending().Count == 3
                && db.Pending().Count(i => i.Text == "same") == 2 && desktop.KeyboardBatches == 1,
                "The deferred revisit lost a hidden arrival or duplicated the reply");
        });

        Scenario("an overdue optional revisit waits for a slow burst but cannot starve", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "same");
            foreach (string msg in new[] { "first", "second", "third" }) desktop.Append("Bob", msg);
            desktop.OnDepart = () =>
            {
                desktop.Append("Alice", "same");
                desktop.OnDepart = null;
            };
            hub.Poll();
            var fromBob = db.Pending().Where(i => i.Contact == "b").ToArray();
            Require(fromBob.Length == 3, "Expected a burst from Bob");
            desktop.OnType = () => desktop.TimeOffset += 10_100;
            for (int i = 0; i < 3; i++)
            {
                var job = Reply(fromBob[i], 830 + i);
                Require(hub.Execute(job, false).State == "sent", "A slow reply was interrupted");
                hub.Poll();
                if (i < 2) Require(desktop.Open == "Bob" && desktop.Switches == 1,
                    "An overdue visit preempted consecutive slow deliveries");
            }
            Require(desktop.Open == "Alice" && desktop.Switches == 2 &&
                db.Pending().Count(i => i.Text == "same") == 2 && desktop.KeyboardBatches == 3 &&
                desktop.Clicks.All(c => c.Item1 == "Bob"),
                "A continuous stream extended the deadline or lost an unmarked arrival");
        });

        Scenario("several slow recipients share a single bounded turn before an overdue quiet revisit", (_, desktop, db, hub) =>
        {
            desktop.Open = "Cara";
            desktop.Append("Cara", "other sender");
            hub.Poll();
            desktop.Open = "Bob";
            foreach (var text in new[] { "first", "second", "third", "fourth" }) desktop.Append("Bob", text);
            hub.Poll();
            desktop.Open = "Alice";
            desktop.Append("Alice", "same");
            hub.Poll();
            var bob = db.Pending().Where(i => i.Contact == "b").ToArray();
            var cara = db.Pending().Single(i => i.Contact == "c");
            var turns = new[] { bob[0], cara, bob[1], bob[2], bob[3] };
            desktop.OnDepart = () =>
            {
                desktop.OnDepart = null;
                desktop.Append("Alice", "same");
            };
            desktop.OnType = () => desktop.TimeOffset += 8_100;
            for (int i = 0; i < turns.Length; i++)
            {
                var job = Reply(turns[i], 910 + i);
                Require(hub.Execute(job, false).State == "sent" &&
                    desktop.Clicks[^1] == (turns[i].Name, job.Text), "Wrong queued contact");
                hub.Poll();
                if (i < 4) Require(desktop.Open == turns[i].Name, "Speculative visit before the mixed turn completed");
            }
            Require(desktop.Open == "Alice" && db.Pending().Count(i => i.Contact == "a" && i.Text == "same") == 2
                && desktop.KeyboardBatches == 5 && desktop.Clicks.Count == 5, "The mixed window moved or hid a quiet arrival");
        });

        Scenario("a fresh hint preempts the mixed-recipient grace interval", (_, desktop, db, hub) =>
        {
            desktop.Open = "Bob";
            desktop.Append("Bob", "respond to Bob");
            hub.Poll();
            desktop.Open = "Cara";
            desktop.Append("Cara", "respond to Cara");
            hub.Poll();
            var first = Reply(db.Pending().Single(i => i.Contact == "b"), 920);
            var other = Reply(db.Pending().Single(i => i.Contact == "c"), 921);
            desktop.OnType = () => desktop.TimeOffset += 16_100;
            Require(hub.Execute(first, false).State == "sent" && hub.Execute(other, false).State == "sent",
                "Failed to complete the mixed replies");
            desktop.Append("Alice", "new alert");
            hub.Poll();
            Require(desktop.Open == "Alice" && db.Pending().Single(i => i.Contact == "a").Text == "new alert" &&
                desktop.KeyboardBatches == 2 && desktop.Clicks.Count == 2,
                "A real hint was held behind speculative scheduling");
        });

        Scenario("new arrivals still win during a slow burst and an idle break releases the turn", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "first");
            desktop.Append("Bob", "question");
            hub.Poll();
            var b = Reply(db.Pending().Single(i => i.Contact == "b"), 834);
            desktop.OnType = () => desktop.TimeOffset += 10_100;
            Require(hub.Execute(b, false).State == "sent", "Slow reply was not delivered");
            hub.Poll();
            Require(desktop.Open == "Bob", "Unneeded visit after a slow delivery");
            desktop.Append("Cara", "new-hint");
            hub.Poll();
            Require(desktop.Open == "Cara" && db.Pending().Count(i => i.Contact == "c") == 1,
                "A new signal was incorrectly treated as speculative");
            desktop.TimeOffset += 1_050;
            hub.Poll();
            Require(desktop.Open == "Alice" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.SequenceEqual([("Bob", b.Text)]), "An idle break did not release optional work");
        });

        Scenario("a slow switch never permits input until the destination renders", (_, desktop, db, hub) =>
        {
            desktop.Open = "Bob";
            desktop.Append("Bob", "will reply");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 701);
            desktop.Open = "Alice";
            hub.Poll();
            desktop.HistoryLag = 100;
            var held = hub.Execute(job, false);
            Require(held.State == "retry" && held.Reason == "visible_history_changed" && desktop.Clicks.Count == 0
                && desktop.KeyboardBatches == 0,
                "The reply must wait without consuming an attempt or typing into the old pane: " + held.Reason);
            desktop.RenderPreviousPane("Alice", 0);
            desktop.HistoryLag = 0;
            hub.Poll();
            Require(hub.Execute(job, false).State == "sent" && hub.Execute(job, false).State == "sent"
                && desktop.Clicks.Count == 1 && desktop.Clicks[0].Item1 == "Bob",
                "Final click must belong to Bob exactly once");
        });

        Scenario("restart between a header change and a matching transcript never duplicates a private line", (dir, desktop, db, hub) =>
        {
            foreach (string title in new[] { "Bob", "Alice" })
            {
                desktop.Open = title;
                foreach (string text in new[] { "one", "two", "three" }) desktop.Append(title, text);
                hub.Poll();
            }
            Require(db.Pending().Count == 6, "Matching history setup");
            foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
            desktop.Append("Alice", "for-A");
            desktop.Append("Alice", "common-preview");
            hub.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "for-A" }, { Contact: "a", Text: "common-preview" }],
                "A distinct history is required for the original sender before restart");
            desktop.VisibleLimit = 5;
            desktop.Append("Bob", "for-B");
            desktop.Append("Bob", "common-preview");
            desktop.Open = "Bob";
            desktop.RenderPreviousPane("Alice", 3);
            using var other = new Ledger(dir);
            var restarted = new VisibleChatHub(dir, null, other, desktop);
            restarted.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "for-A" }, { Contact: "a", Text: "common-preview" }],
                "Restart under Bob's heading must not replay Alice's pending lines as Bob's");
            desktop.VisibleLimit = 10;
            for (int i = 0; i < 6; i++) { desktop.TimeOffset += 4_000; restarted.Poll(); }
            var actual = db.Pending().Select(i => (i.Contact, i.Text)).ToArray();
            Require(actual.SequenceEqual(new[] { ("a","for-A"),("a","common-preview"),
                ("b","for-B"),("b","common-preview") }), "Cold-start switch: " + string.Join(", ", actual));
        });

        Scenario("identical previews cannot transfer the departing contact's extra text", (_, desktop, db, hub) =>
        {
            foreach (string title in new[] { "Alice", "Bob" })
            {
                desktop.Open = title;
                foreach (string body in new[] { "one", "two", "three" }) desktop.Append(title, body);
                hub.Poll();
                Thread.Sleep(330);
                hub.Poll();
            }
            desktop.Open = "Alice";
            hub.Poll();
            Thread.Sleep(330);
            hub.Poll();
            Require(db.Pending().Count == 6, "Unable to establish the matching transcripts");
            foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
            desktop.VisibleLimit = 5;
            desktop.Append("Alice", "A-private");
            desktop.Append("Alice", "same-preview");
            desktop.Append("Bob", "B-private");
            desktop.Append("Bob", "same-preview");
            desktop.HistoryLag = 14;
            hub.Poll();
            // Both contacts have added text since the last observation. At
            // this crop even the first sender could belong to the other pane.
            Require(db.Pending().Count == 0 && desktop.Clicks.Count == 0,
                "Two competing pending histories require stronger evidence");
            desktop.VisibleLimit = 10;
            for (int i = 0; i < 6; i++) { desktop.TimeOffset += 8_000; hub.Poll(); }
            var received = db.Pending();
            Require(received.Count == 4 && received.Where(i => i.Contact == "a").Select(i => i.Text)
                .SequenceEqual(["A-private", "same-preview"]) && received.Where(i => i.Contact == "b").Select(i => i.Text)
                .SequenceEqual(["B-private", "same-preview"]), "Missing or duplicated lines after revealing earlier history");
        });

        Scenario("a previously confirmed departure cannot be replayed as the same-preview destination", (_, desktop, db, hub) =>
        {
            CommonTail(desktop, db, hub);
            desktop.Append("Alice", "A-private");
            desktop.Append("Alice", "same-preview");
            hub.Poll();
            Require(db.Pending() is [{ Contact: "a", Text: "A-private" }, { Contact: "a", Text: "same-preview" }],
                "Alice's full history must be confirmed before cropping");
            desktop.VisibleLimit = 5;
            desktop.Append("Bob", "B-private");
            desktop.Append("Bob", "same-preview");
            desktop.HistoryLag = 14;
            hub.Poll();
            Require(db.Pending().Select(i => (i.Contact, i.Text)).SequenceEqual(new[] {
                ("a", "A-private"), ("a", "same-preview"), ("b", "B-private"), ("b", "same-preview") }),
                "Unexpected transcript after switch: " +
                    string.Join(", ", db.Pending().Select(i => i.Contact + "/" + i.Text)));
        });

        Scenario("an identical three-message burst after a restart uses the earlier distinct context", (dir, desktop, db, hub) =>
        {
            foreach (string body in new[] { "one", "two", "three" }) desktop.Append("Alice", body);
            hub.Poll();
            foreach (var e in db.Pending()) db.Ack(e.Account, e.Conversation, e.NativeId);
            foreach (string body in new[] { "one", "two", "three" }) desktop.Append("Alice", body);
            using var next = new Ledger(dir);
            var reopened = new VisibleChatHub(dir, null, next, desktop);
            reopened.Poll();
            new VisibleChatHub(dir, null, next, desktop).Poll();
            Require(db.Pending().Select(i => i.Text).SequenceEqual(["one", "two", "three"]),
                "Should receive the second burst exactly once when earlier context distinguishes it");
        });

        Scenario("remember all arrivals when badges disappear during a restart", (dir, desktop, db, hub) =>
        {
            desktop.Append("Bob", "alpha");
            desktop.Append("Cara", "anchor-C");
            desktop.StickyBadgeFor = "Cara";
            hub.Poll();
            Require(desktop.Open == "Bob" && db.Pending() is [{ Contact: "b" }], "First contact");
            desktop.StickyBadgeFor = null;
            using var other = new Ledger(dir);
            var restarted = new VisibleChatHub(dir, null, other, desktop);
            restarted.Poll();
            Require(desktop.Open == "Cara" && db.Pending() is [{ Contact:"b" }, { Contact:"c", Text:"anchor-C" }],
                "A momentary badge was not retained across restart");
            int visits = desktop.Switches;
            new VisibleChatHub(dir, null, other, desktop).Poll();
            Require(visits == desktop.Switches && db.Pending().Count == 2, "Consumed visit could not be retired");
        });

        Scenario("idle verification recovers a same-text arrival without moving during active use", (_, desktop, db, hub) =>
        {
            desktop.Append("Bob", "anchor-B");
            desktop.TimeOffset += 91_000;
            hub.Poll();
            Require(desktop.Switches == 0 && db.Pending().Count == 0, "Should not interrupt active use");
            desktop.Idle = true;
            hub.Poll();
            Require(desktop.Open == "Bob" && db.Pending() is [{ Contact:"b", Text:"anchor-B" }],
                "Idle scan did not recover same-text input");
            desktop.TimeOffset += 2_000;
            hub.Poll();
            Require(desktop.Switches == 1, "Idle scan became a rapid switch loop");
            desktop.TimeOffset += 3_000;
            hub.Poll();
            Require(desktop.Open == "Cara" && desktop.Switches == 2, "Idle scan did not rotate");
            for (int i=0; i<6; i++) { desktop.TimeOffset += 5_000; hub.Poll(); }
            Require(desktop.Switches == 2 && db.Pending().Count == 1, "Unnecessary recheck before due time");
        });

        Scenario("idle verification preference is reversible and durable", (dir, desktop, db, hub) =>
        {
            Require(hub.Configure(new("options", hub.Status.Revision,
                RestoreMinimized:false, AuditBackground:false)).Ok, "Option save");
            var restarted = new VisibleChatHub(dir, null, db, desktop);
            restarted.Poll();
            desktop.Idle = true;
            desktop.TimeOffset += 100_000;
            restarted.Poll();
            Require(!restarted.Status.AuditBackground && desktop.Switches == 0, "Disabled audit still active");
            desktop.Append("Cara", "real-hint");
            restarted.Poll();
            Require(db.Pending() is [{Contact:"c", Text:"real-hint"}], "Opting out must not stop ordinary input");
        });

        Scenario("a failing row backs off without blocking other contacts, then recovers", (_, desktop, db, hub) =>
        {
            desktop.Append("Bob","slow");
            desktop.Append("Cara","fast");
            desktop.FailSelection = "Bob";
            hub.Poll();
            Require(desktop.FailedSelections == 1 && db.Pending().Count == 0, "Expected blocked selection");
            desktop.TimeOffset += 900;
            hub.Poll();
            Require(desktop.Open == "Cara" && db.Pending() is [{Contact:"c"}], "Healthy route blocked");
            desktop.TimeOffset += 900;
            hub.Poll();
            Require(desktop.FailedSelections == 1, "Too many consecutive attempts");
            desktop.FailSelection = null;
            desktop.TimeOffset += 1800;
            hub.Poll();
            Require(db.Pending().Select(m=>m.Contact).SequenceEqual(["c","b"]), "Failed route not retried");
        });

        Scenario("minimized history is passive, retains hints and resumes without duplicate input", (_, desktop, db, hub) =>
        {
            desktop.Minimized = desktop.SupportsPassive = true;
            desktop.Append("Alice", "in-background");
            desktop.Append("Cara", "anchor-C");
            desktop.StickyBadgeFor = "Cara";
            hub.Poll();
            Require(hub.Status.Detail == "visible_minimized_reading" && !hub.Status.CanSend
                && desktop.Minimized && desktop.Switches == 0 && db.Pending() is [{Contact:"a"}],
                "Passive window should only commit verified active history");
            var job = Reply(db.Pending().Single(),1);
            Require(hub.Execute(job,false).State == "retry" && desktop.Clicks.Count == 0
                && desktop.KeyboardBatches == 0, "Must not type into a minimized window");
            desktop.Minimized = false;
            desktop.StickyBadgeFor = null;
            hub.Poll();
            Require(desktop.Open == "Cara" && db.Pending().Count == 2, "Lost minimized badge");
            Require(hub.Execute(job,false).State == "sent" && desktop.Clicks.SequenceEqual([("Alice",job.Text)]),
                "Resumed on wrong chat");
        });

        Scenario("history and editor are re-read after focus before a keyboard claim", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "first");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 845);
            desktop.OnFocus = () => desktop.Append("Alice", "arrived-during-focus");
            Require(hub.Execute(job, false).State == "retry" && desktop.KeyboardBatches == 0 &&
                desktop.Clicks.Count == 0, "An arrival after focus used the old transcript");
            desktop.OnFocus = null;
            hub.Poll();
            Require(db.Pending().Count == 2 && db.Pending().Single(i=>i.Text == "arrived-during-focus").Contact == "a",
                "The intervening arrival could not be recovered");
            desktop.OnFocus = () => desktop.Drafts["Alice"] = "user draft";
            Require(hub.Execute(job, false).State == "retry" && desktop.KeyboardBatches == 0 &&
                desktop.Clicks.Count == 0 && desktop.Drafts["Alice"] == "user draft",
                "A new draft was overwritten after the original editor check");
            desktop.OnFocus = null;
            desktop.Drafts["Alice"] = "";
            Require(hub.Execute(job, false).State == "sent" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.SequenceEqual([("Alice", job.Text)]), "A pre-input refusal consumed the claim");
        });

        Scenario("switching after keyboard entry never reuses an editor across conversations", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice", "must stay with Alice");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 846);
            desktop.OnType = () => desktop.Open = "Bob";
            Require(hub.Execute(job,false).State == "retry" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.Count == 0 && desktop.Drafts["Alice"] == job.Text,
                "An input in Alice's editor was sent after leaving the conversation");
            desktop.OnType = null;
            Require(hub.Execute(job,false).State == "sent" && desktop.KeyboardBatches == 1 &&
                desktop.Clicks.SequenceEqual([("Alice",job.Text)]) && string.IsNullOrEmpty(desktop.Drafts.GetValueOrDefault("Bob")),
                "Returning to the original draft retyped it or sent to the wrong conversation");
        });

        Scenario("arrival between final history check and click remains eligible for a separate reply", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice","first");
            hub.Poll();
            var first = Reply(db.Pending().Single(), 1);
            desktop.BeforeInvoke = () => desktop.Append("Alice","during-click");
            Require(hub.Execute(first,false).State == "sent", "Initial send");
            var next = db.Pending().Single(m=>m.Text=="during-click");
            Require(!next.LaterOutgoingVisible && next.Contact == "a", "Arrival was falsely marked answered");
            desktop.BeforeInvoke = null;
            desktop.Open = "Cara";
            var second = Reply(next,2);
            Require(hub.Execute(second,false).State == "sent" && desktop.Clicks.Count == 2, "Fresh reply");
            desktop.Append("Alice","human-followup");
            desktop.Append("Alice","manual",true);
            hub.Poll();
            Require(db.Pending().Single(m=>m.Text=="human-followup").LaterOutgoingVisible, "Human guard regressed");
        });

        Scenario("restart after lost receipt preserves racing input without repeating a click", (dir, desktop, db, hub) =>
        {
            desktop.Append("Alice","before-disconnect");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 1);
            desktop.BeforeInvoke = () => desktop.Append("Alice","during-disconnect");
            desktop.InterruptAfterClick = "Bob";
            Require(hub.Execute(job,false).State == "unknown", "Expected receipt interruption");
            using var later = new Ledger(dir);
            var restarted = new VisibleChatHub(dir,null,later,desktop);
            restarted.Poll();
            Require(restarted.Execute(job,true).State == "sent" && desktop.Clicks.Count == 1, "Repeated click");
            Require(!later.Pending().Single(i=>i.Text=="during-disconnect").LaterOutgoingVisible, "Restart suppressed input");
        });

        Scenario("verified pre-input focus loss releases only an unwritten draft", (_, desktop, db, hub) =>
        {
            desktop.Append("Alice","focus");
            hub.Poll();
            var job = Reply(db.Pending().Single(),1);
            desktop.FocusLossAtClaim = true;
            Require(hub.Execute(job,false).Reason=="visible_editor_not_focused" && !db.OwnsDraft(job)
                && desktop.KeyboardBatches == 0 && desktop.Clicks.Count == 0, "Focus loss reserved a phantom draft");
            desktop.FocusLossAtClaim = false;
            Require(hub.Execute(job,false).State=="sent" && desktop.KeyboardBatches == 1 && desktop.Clicks.Count == 1,
                "Single input after focus recovery");
        });
    }
}
