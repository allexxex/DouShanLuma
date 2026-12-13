using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

internal static class VisibleRoutingTests
{
    private static void Check(bool ok,string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    private static void WithWindow(Action<VirtualChatWindow,Ledger,VisibleChatHub> test)
    {
        var dir = Directory.CreateTempSubdirectory("dsl-routing-");
        try
        {
            using var db = new Ledger(dir.FullName);
            var desktop = new VirtualChatWindow();
            VisiblePipeFixture.Configure(dir.FullName,desktop);
            var hub = new VisibleChatHub(dir.FullName,null,db,desktop);
            VisiblePipeFixture.Bind(hub,desktop);
            test(desktop,db,hub);
        }
        finally { dir.Delete(true); }
    }

    private static Job Reply(Incoming i,long n) =>
        new(n,i.Account,i.Contact,i.Conversation,i.NativeId,"回复"+i.Name+"-"+i.Text);

    public static void Run()
    {
        WithWindow((desktop,db,hub)=>
        {
            desktop.SelectionLag=2;
            desktop.Append("Alice","A1");
            desktop.Append("Bob","B1");
            hub.Poll();
            Check(desktop.Open=="Bob" && db.Pending().Count==2,"Selection must finish with B's first message already committed");
            var a=Reply(db.Pending().Single(i=>i.Contact=="a"),1);
            var b=Reply(db.Pending().Single(i=>i.Contact=="b"),2);
            desktop.Append("Cara","C1");
            desktop.Append("Bob","B2");
            Check(hub.Execute(a,false).State=="sent","The delayed A reply must have priority during the B selection cooldown");
            Check(db.Pending().Count(i=>i.Contact=="b")==2,"Capture additional B input before switching back to A");
            Check(hub.Execute(b,false).State=="sent","B reply must not be preempted by polling C");
            Check(hub.Execute(a,false).State=="sent" && desktop.Clicks.Count==2,
                "A result replay cannot invoke again");
            Check(desktop.Clicks.SequenceEqual([("Alice",a.Text),("Bob",b.Text)]),"No outgoing cross-delivery");
            Check(hub.Status.Chats!.Single(c=>c.Selected).Title=="Bob","Report the selected chat after send");
            var later=Reply(db.Pending().Single(i=>i.Text=="B2"),3);
            desktop.InterruptAfterClick="Cara";
            Check(hub.Execute(later,false).State=="unknown" && desktop.Open=="Cara","Lost UI receipt");
            Check(hub.Execute(later,true).State=="sent" && desktop.Clicks.Count==3
                && desktop.Open=="Bob","Read-only reconciliation must switch back and never click again");
            Check(db.Pending().Count(i=>i.Contact=="c")==1,"Incoming C captured when leaving for receipt");
        });
        Console.WriteLine("PASS visible routing: delayed selection, interleaved A/B/C, priority replies, lost receipt and single click");

        WithWindow((desktop,db,hub)=>
        {
            desktop.Append("Alice","draft-guard");
            hub.Poll();
            var job=Reply(db.Pending().Single(),1);
            desktop.Drafts["Alice"]="user-draft";
            Check(hub.Execute(job,false).Reason=="existing_draft" && desktop.Drafts["Alice"]=="user-draft",
                "Never overwrite an unrelated draft");
            desktop.Drafts.Clear();
            desktop.OnType=()=>desktop.Open="Cara";
            Check(hub.Execute(job,false).State=="retry" && desktop.Clicks.Count==0 && db.Lookup(job.Id)==null,
                "Switching during entry must stop before invoking");
            desktop.OnType=null;
            Check(hub.Execute(job,false).State=="sent" && desktop.Clicks.SequenceEqual([("Alice",job.Text)]),
                "Re-enter Alice and safely resume its own draft");
            desktop.Append("Alice","wrong-selection");
            hub.Poll();
            var second=Reply(db.Pending().Last(),2);
            desktop.Open="Bob";
            desktop.ForceDestination="Cara";
            Check(hub.Execute(second,false).State=="retry" && db.Lookup(2)==null && desktop.Clicks.Count==1,
                "A successful selection action with the wrong resulting title is not a send");
        });
        Console.WriteLine("PASS visible routing: human draft, mid-compose switch, owned draft resume and wrong resulting pane");

        WithWindow((desktop,db,hub)=>
        {
            desktop.Append("Alice","check-native-editor");
            hub.Poll();
            var reply = Reply(db.Pending().Single(),1);
            desktop.BadToolbar = true;
            Check(hub.Execute(reply,false).Reason == "visible_send_unavailable" && desktop.Drafts.Count == 0,
                "A misleading right-hand image cannot be the send action");
            desktop.BadToolbar = false;
            desktop.DisableSend = true;
            Check(hub.Execute(reply,false).State == "retry" && desktop.Drafts.Count == 0,
                "A disabled button cannot reach the editor");
            desktop.DisableSend = false;
            desktop.RejectFocus = true;
            Check(hub.Execute(reply,false).Reason == "visible_editor_not_focused" && db.Lookup(reply.Id) == null,
                "Absent keyboard focus cannot invoke the button");
            desktop.RejectFocus = false;
            desktop.Drafts["Alice"] = "发送消息";
            Check(hub.Execute(reply,false).Reason == "existing_draft" && desktop.Clicks.Count == 0,
                "Human text matching the placeholder cannot be treated as empty");
            desktop.Drafts.Clear();
            desktop.OnType = () => desktop.Drafts["Alice"] = "用户修改后的文字";
            Check(hub.Execute(reply,false).Reason == "draft_changed" && desktop.Clicks.Count == 0,
                "Editor write must be read back in full before invoking");
            Check(desktop.KeyboardBatches == 1 && db.OwnsDraft(reply), "Claim only at keyboard entry");
            desktop.OnType = null;
            desktop.Drafts.Clear();
            Check(hub.Execute(reply,false).Reason == "visible_draft_unconfirmed" && desktop.KeyboardBatches == 1,
                "A vanished draft must never be typed twice");
        });
        Console.WriteLine("PASS MSAA toolbar shape, disabled button, focus refusal, placeholder collision and draft read-back");

        WithWindow((desktop,db,hub)=>
        {
            desktop.Append("Alice","foreground-interrupted");
            hub.Poll();
            var job = Reply(db.Pending().Single(),1);
            desktop.OnType = () => desktop.RejectFocus = true;
            Check(hub.Execute(job,false).Reason == "visible_editor_not_focused"
                && desktop.KeyboardBatches == 1 && desktop.Clicks.Count == 0 && db.Lookup(job.Id) == null,
                "Losing foreground after typing must not arm a click");
            Check(hub.Execute(job,false).Reason == "visible_editor_not_focused" && desktop.Clicks.Count == 0,
                "Do not resume while another application has focus");
            desktop.OnType = null;
            desktop.RejectFocus = false;
            Check(hub.Execute(job,false).State == "sent" && desktop.KeyboardBatches == 1
                && desktop.Clicks.SequenceEqual([("Alice",job.Text)]), "Resume exactly once after foreground returns");
        });
        Console.WriteLine("PASS foreground lost after typing, resume without duplicate input or click");

        WithWindow((desktop,db,hub)=>
        {
            desktop.Append("Alice", "delayed");
            hub.Poll();
            var job = Reply(db.Pending().Single(), 1);
            desktop.DelayText = true;
            Check(hub.Execute(job,false).State == "retry" && desktop.KeyboardBatches == 1,
                "A blank frame immediately after typing must not invoke");
            desktop.Open = "Bob";
            Check(hub.Execute(job,false).Reason == "visible_draft_unconfirmed" && desktop.KeyboardBatches == 1,
                "Switching back to stale empty content must not type again");
            desktop.Drafts["Alice"] = job.Text;
            Check(hub.Execute(job,false).State == "sent" && desktop.KeyboardBatches == 1 && desktop.Clicks.Count == 1,
                "Resume the one original draft after it becomes visible");
        });
        Console.WriteLine("PASS delayed blank editor, no second keyboard batch, original draft verified and sent once");

        WithWindow((desktop,db,hub)=>
        {
            desktop.VisibleLimit=3;
            foreach (string text in new[]{"x","y","z","w","v"})
            {
                desktop.Append("Alice",text);
                hub.Poll();
            }
            Check(db.Pending().Select(i=>i.Text).SequenceEqual(["x","y","z","w","v"]),
                "One bubble rolling off must retain the verified adjacent pair");
            desktop.ReplaceVisible("Alice","x","y");
            hub.Poll();
            Check(hub.Status.Chats![0].Detail=="visible_history_gap" && db.Pending().Count==5,
                "A different older pair cannot be used as a new cursor");
        });
        Console.WriteLine("PASS rolling viewport: unique pair at the edge, no older-history replay");

        WithWindow((desktop,db,hub)=>
        {
            desktop.Append("Alice","same");
            desktop.Append("Bob","switch");
            desktop.OnDepart=()=>{
                desktop.Append("Alice","same");
                desktop.OnDepart=null;
            };
            hub.Poll();
            Check(desktop.Open=="Bob"&&db.Pending().Count==2,"First snapshot and immediate selection");
            Thread.Sleep(1350);
            hub.Poll();
            Check(desktop.Open=="Alice"&&db.Pending().Count(i=>i.Text=="same")==2,
                "A second arrival during the switch had no badge, clock or preview change");
            Thread.Sleep(1350);
            hub.Poll();
            Check(desktop.Switches==2,"A follow-up check must not start a permanent navigation loop");
        });
        Console.WriteLine("PASS identical message during navigation without a badge, bounded revisit without ping-pong");

        WithWindow((desktop,db,hub)=>
        {
            desktop.OverrideFor="Alice";
            desktop.PreviewOverride="preview-first";
            hub.Poll();
            desktop.Open="Cara";
            desktop.Append("Alice","preview-first");
            desktop.PreviewOverride=null;
            Thread.Sleep(1850);
            hub.Poll();
            Check(desktop.Open=="Alice" && db.Pending().Single().Text=="preview-first",
                "A delayed history bubble cannot be acknowledged by its preview alone");
        });
        Console.WriteLine("PASS visible history catches up after the sidebar preview arrived first");

        WithWindow((desktop,db,hub)=>
        {
            desktop.OverrideFor="Alice";
            desktop.PreviewOverride="truncated…";
            desktop.StickyBadgeFor="Bob";
            var a=new VisibleChatDriver(null,new("preview","a","Alice","anchor-A",true),db,desktop);
            var b=new VisibleChatDriver(null,new("preview","b","Bob","anchor-B",true),db,desktop);
            void ObserveBoth()
            {
                desktop.Open="Alice";
                a.Observe(desktop.Window(),desktop.Capture(1));
                desktop.Open="Bob";
                b.Observe(desktop.Window(),desktop.Capture(1));
                desktop.Open="Cara";
            }
            ObserveBoth();
            Thread.Sleep(1850);
            Check(a.Background(desktop.Capture(1))!=null && b.Background(desktop.Capture(1))!=null,
                "One delayed check for a stale preview or badge");
            ObserveBoth();
            Thread.Sleep(1850);
            Check(a.Background(desktop.Capture(1))==null && b.Background(desktop.Capture(1))==null,
                "No repeated switches for stale hints on either chat");
            desktop.PreviewOverride=null;
            desktop.StickyBadgeFor=null;
            Check(a.Background(desktop.Capture(1))==null && b.Background(desktop.Capture(1))==null,
                "Cleared hints do not trigger a visit");
            desktop.Append("Alice","new");
            desktop.StickyBadgeFor="Bob";
            Check(a.Background(desktop.Capture(1))!=null && b.Background(desktop.Capture(1))!=null,
                "Next input and new badge are still detected");
        });
        Console.WriteLine("PASS sticky badges and truncated previews stop switching and rearm on real changes");

        WithWindow((desktop,db,hub)=>
        {
            desktop.SidebarOffset = 45;
            hub.Poll();
            desktop.SidebarOffset = 0;
            hub.Poll();
            Check(desktop.Open == "Alice" && desktop.Switches == 0, "Scrolling cannot trigger a visit");
            desktop.Append("Bob", "anchor-B");
            desktop.TopRow = "Bob";
            hub.Poll();
            Check(desktop.Open == "Bob" && db.Pending() is [{ Contact: "b", Text: "anchor-B" }],
                "A same-text input moved above a different verified contact with no badge or time change");
            hub.Poll();
            Check(desktop.Switches == 1 && db.Pending().Count == 1, "Same ordering cannot retrigger");
        });
        WithWindow((desktop,db,hub)=>
        {
            var driver=new VisibleChatDriver(null,new("clock","a","Alice","anchor-A",true),db,desktop);
            desktop.ShowClock = "刚刚";
            driver.Observe(desktop.Window(), desktop.Capture(1));
            desktop.Open = "Bob";
            desktop.ShowClock = "1分钟前";
            Check(driver.Background(desktop.Capture(1)) == null, "Aging in the background is not a new message");
            desktop.ShowClock = "刚刚";
            desktop.Append("Alice", "anchor-A");
            Check(driver.Background(desktop.Capture(1)) != null && driver.Background(desktop.Capture(1)) != null,
                "A renewed just-now indication must survive multiple busy polling passes");
            desktop.Open = "Alice";
            driver.Observe(desktop.Window(), desktop.Capture(1));
            Check(driver.Background(desktop.Capture(1)) == null && db.Pending().Count == 1, "Stop after capture");
        });
        Console.WriteLine("PASS same preview after contact reordering or a renewed just-now label, no scroll-only switch");

        WithWindow((desktop,db,hub)=>
        {
            foreach (var title in new[] { "Alice", "Bob" })
            {
                desktop.Open = title;
                foreach (var text in new[] { "hello", "common", "same" }) desktop.Append(title, text);
                hub.Poll();
                if (title == "Bob")
                {
                    // The same real text across two panes must eventually be
                    // accepted once the matching sidebar and history settle.
                    Thread.Sleep(330);
                    hub.Poll();
                }
            }
            desktop.Open = "Alice";
            hub.Poll();
            Thread.Sleep(330);
            hub.Poll();
            Check(desktop.Open == "Alice" && desktop.Switches == 0 && db.Pending().Count == 6,
                "Both conversations independently established the same three-message suffix");
            foreach (var i in db.Pending()) db.Ack(i.Account, i.Conversation, i.NativeId);
            desktop.VisibleLimit = 4;
            desktop.Append("Alice", "only-A");
            desktop.Append("Bob", "only-B");
            desktop.HistoryLag = 8;
            hub.Poll();
            Check(db.Pending() is [{ Contact:"a", Text:"only-A" }, { Contact:"b", Text:"only-B" }],
                "A stale transcript under the new title must not transfer a message to a different sender");
        });
        Console.WriteLine("PASS old chat body under a new header cannot cross-deliver even with matching history suffixes");

        var folder = Directory.CreateTempSubdirectory("dsl-reopen-");
        try
        {
            int starts = 0;
            var desktop = new VirtualChatWindow();
            VisiblePipeFixture.Configure(folder.FullName, desktop);
            using var worker = new Worker(folder.FullName, "test", db =>
            {
                if (++starts == 1) throw new IOException("simulated transient failure opening desktop");
                var hub = new VisibleChatHub(folder.FullName, null, db, desktop);
                VisiblePipeFixture.Bind(hub, desktop);
                return hub;
            });
            using var stop = new CancellationTokenSource(10000);
            var count = worker.Call((driver, db) =>
            {
                desktop.Append("Alice", "after restart");
                driver.Poll();
                return db.Pending().Count;
            }, stop.Token).GetAwaiter().GetResult();
            Check(count == 1 && starts == 2, "A transient startup failure must not strand waiting work");
        }
        finally { folder.Delete(true); }
        Console.WriteLine("PASS worker reopens the ledger after a transient startup failure and serves queued work");
    }
}
