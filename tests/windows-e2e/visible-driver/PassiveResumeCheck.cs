using System.Text.Json;
using DouShanLuma.Agent;
using Microsoft.Data.Sqlite;

// Run only on an explicitly selected, previously bound visible conversation.
// Both real databases are opened read-only. IDs, text and fingerprints never
// appear in the result. No window activation, message transport or clicks.
internal static class PassiveResumeCheck
{
    private static SqliteConnection ReadOnly(string dir, string file)
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(dir, file), Mode = SqliteOpenMode.ReadOnly,
            Pooling = false, DefaultTimeout = 2
        }.ToString());
        db.Open();
        return db;
    }

    private static SqliteCommand Query(SqliteConnection db, string sql, VisibleChatProfile p, int count)
    {
        var q = db.CreateCommand();
        q.CommandText = sql;
        q.Parameters.AddWithValue("$a", "visible:" + p.Account);
        q.Parameters.AddWithValue("$c", p.Conversation);
        q.Parameters.AddWithValue("$u", p.Contact);
        q.Parameters.AddWithValue("$n", count);
        return q;
    }

    internal sealed record Proof(int MatchedInbound, int DistinctIds, int TailLength, int NewMessages);

    internal static Proof Compare(string home, VisibleChatProfile profile, MsaaSnapshot.View first,
        Func<MsaaSnapshot.View> capture)
    {
        var before = Inspect(home, profile, first);
        var after = Inspect(home, profile, capture());
        if (before != after) throw new Guard("visible_history_changed");
        return after.Result;
    }

    private static (Proof Result, string Identity) Inspect(
        string home, VisibleChatProfile profile, MsaaSnapshot.View view)
    {
        if (VisibleChatDriver.OpenTitle(view) != profile.Title)
            throw new Guard("conversation_changed");
        var observed = VisibleChatDriver.ReadForCheckpoint(view, profile.Title);
        var inbound = observed.Where(b => !b.Outgoing).Reverse().ToArray();
        if (inbound.Length == 0) throw new Guard("visible_no_inbound");
        _ = TargetRow.Find(view, (_, value) => VisibleChatDriver.Hash(value), profile.Title);
        using var agent = ReadOnly(home, "agent.sqlite");
        using var core = ReadOnly(home, "messages.sqlite");
        using var saved = Query(agent, """
            SELECT last FROM cursors WHERE account=$a AND conv=$c AND unread=0
              AND NOT EXISTS (SELECT 1 FROM inbox WHERE account=$a AND conv=$c AND data IS NOT NULL)
            """, profile, inbound.Length);
        if (saved.ExecuteScalar() is not string last) throw new Guard("visible_checkpoint_not_ready");
        using var doc = JsonDocument.Parse(last);
        var history = doc.RootElement.GetProperty("history").Deserialize<string[]>();
        var prior = doc.RootElement.GetProperty("prior").Deserialize<string[]>();
        if (history is not { Length: >= 2 and <= 32 } || prior is not { Length: <= 8 })
            throw new Guard("invalid_visible_checkpoint");
        int next = VisibleChatDriver.ResumeAfter(history, observed.Select(b => b.Fingerprint()).ToArray(), prior);
        if (next != observed.Length) throw new Guard("visible_history_changed");

        using var accepted = Query(agent, """
            SELECT i.native FROM inbox i
            WHERE i.account=$a AND i.conv=$c AND i.contact=$u AND i.data IS NULL
              AND NOT EXISTS (SELECT 1 FROM rejected r WHERE r.account=$a AND r.conv=$c AND r.native=i.native)
            ORDER BY i.rowid DESC LIMIT $n
            """, profile, inbound.Length);
        using var stored = Query(core, """
            SELECT m.native,m.text FROM contacts p
            JOIN conversations c ON c.uid=p.id JOIN messages m ON m.cid=c.id
            WHERE p.account=$a AND p.native=$u AND c.native=$c AND m.direction='in'
            ORDER BY m.id DESC LIMIT $n
            """, profile, inbound.Length);
        using var ids = accepted.ExecuteReader();
        using var bodies = stored.ExecuteReader();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var ordered = new List<string>();
        foreach (var msg in inbound)
        {
            if (!ids.Read() || !bodies.Read() || ids.GetString(0) != bodies.GetString(0)
                || bodies.GetString(1) != msg.Text || !seen.Add(ids.GetString(0)))
                throw new Guard("visible_identity_mismatch");
            ordered.Add(ids.GetString(0));
        }
        var identity = VisibleChatDriver.Hash(Wire.Encode(new { ordered, last }));
        return (new(inbound.Length, seen.Count, history.Length, observed.Length - next), identity);
    }
}
