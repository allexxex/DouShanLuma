using DouShanLuma.Agent;
using Microsoft.Data.Sqlite;

internal static class PassiveResumeTests
{
    public static void Run()
    {
        var dir = Directory.CreateTempSubdirectory("dsl-resume-test-");
        try
        {
            var desktop = new ChatHubTests.VirtualChatWindow();
            var p = new VisibleChatProfile("test", "u", "Alice", "anchor-A", true, true);
            var window = desktop.Window();
            MsaaSnapshot.View Capture() => desktop.Capture(window.Handle);
            var home = dir.FullName;
            using var db = new Ledger(home);
            var driver = new VisibleChatDriver(null, p, db, desktop);
            driver.Observe(window, Capture());
            desktop.Append(p.Title, "repeat");
            desktop.Append(p.Title, "repeat");
            driver.Observe(window, Capture());
            var events = db.Pending();
            if (events.Count != 2 || events[0].NativeId == events[1].NativeId)
                throw new InvalidOperationException("Fixture requires two independent events");
            desktop.VisibleLimit = 3;
            using var core = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = Path.Combine(home, "messages.sqlite"), Pooling = false
            }.ToString());
            core.Open();
            using var q = core.CreateCommand();
            q.CommandText = """
                CREATE TABLE contacts(id,account,native);
                CREATE TABLE conversations(id,uid,native);
                CREATE TABLE messages(id,cid,native,direction,text);
                INSERT INTO contacts VALUES(1,'visible:test','u');
                INSERT INTO conversations VALUES(4,1,$conv);
                INSERT INTO messages VALUES(7,4,$i0,'in','repeat'),(8,4,$i1,'in','repeat');
                """;
            q.Parameters.AddWithValue("$conv", p.Conversation);
            q.Parameters.AddWithValue("$i0", events[0].NativeId);
            q.Parameters.AddWithValue("$i1", events[1].NativeId);
            q.ExecuteNonQuery();
            PassiveResumeCheck.Proof Probe(Func<MsaaSnapshot.View>? next = null) =>
                PassiveResumeCheck.Compare(home, p, Capture(), next ?? Capture);
            void Reject(string reason, Func<MsaaSnapshot.View>? next = null)
            {
                try { Probe(next); }
                catch (Guard e) when (e.Message == reason) { return; }
                throw new InvalidOperationException("Missing guard " + reason);
            }
            Reject("visible_checkpoint_not_ready");
            foreach (var m in events) db.Ack(m.Account, m.Conversation, m.NativeId);
            var before = db.Cursor(events[0].Account, p.Conversation);
            if (Probe() is not { MatchedInbound: 2, DistinctIds: 2, TailLength: 3, NewMessages: 0 })
                throw new InvalidOperationException("Failed to join the two persistent incoming IDs");
            q.CommandText = "UPDATE messages SET native=$i0 WHERE id=8";
            q.ExecuteNonQuery();
            Reject("visible_identity_mismatch");
            q.CommandText = "UPDATE messages SET native=$i1,text='other' WHERE id=8";
            q.ExecuteNonQuery();
            Reject("visible_identity_mismatch");
            q.CommandText = "UPDATE messages SET text='repeat' WHERE id=8";
            q.ExecuteNonQuery();
            Reject("conversation_changed", () => { desktop.Open = "Bob"; return Capture(); });
            desktop.Open = "Alice";
            desktop.VisibleLimit = 5;
            desktop.Append(p.Title, "fresh");
            Reject("visible_history_changed");
            if (before != db.Cursor(events[0].Account, p.Conversation) || db.Pending().Count != 0
                || desktop.Clicks.Count != 0 || desktop.KeyboardBatches != 0 || desktop.Switches != 0)
                throw new InvalidOperationException("Read-only diagnostic mutated its source");
            Console.WriteLine("PASS passive resume validates repeated text, durable IDs, pending events and a changed window");
        }
        finally { dir.Delete(true); }
    }
}
