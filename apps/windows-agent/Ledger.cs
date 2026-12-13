using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace DouShanLuma.Agent;

public sealed class Ledger : IDisposable
{
    private readonly SqliteConnection db;

    public Ledger(string dir)
    {
        db = new(
            new SqliteConnectionStringBuilder
            {
                DataSource = Path.Combine(dir, "agent.sqlite"),
                Pooling = false,
            }.ToString()
        );
        db.Open();
        using var c = Command(
            """
            PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS cursors(account TEXT,conv TEXT,last TEXT,unread INTEGER NOT NULL DEFAULT 0,unread_tail TEXT,PRIMARY KEY(account,conv));
            CREATE TABLE IF NOT EXISTS inbox(account TEXT,conv TEXT,native TEXT,contact TEXT,data TEXT,PRIMARY KEY(account,conv,native));
            CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY,job TEXT NOT NULL,anchor TEXT NOT NULL,result TEXT);
            CREATE TABLE IF NOT EXISTS drafts(id INTEGER PRIMARY KEY,job TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS pending_inbox ON inbox(account,conv) WHERE data IS NOT NULL;
            CREATE TABLE IF NOT EXISTS visible_visits(account TEXT,conv TEXT,PRIMARY KEY(account,conv));
            CREATE TABLE IF NOT EXISTS visible_sends(account TEXT,conv TEXT,job INTEGER NOT NULL,PRIMARY KEY(account,conv));
            CREATE TABLE IF NOT EXISTS rejected(account TEXT,conv TEXT,native TEXT,reason TEXT NOT NULL,PRIMARY KEY(account,conv,native));
            """
        );
        c.ExecuteNonQuery();
        if (Scalar("SELECT name FROM pragma_table_info('cursors') WHERE name='unread_tail'") == null)
            Write("ALTER TABLE cursors ADD COLUMN unread_tail TEXT");
    }

    private SqliteCommand Command(string sql, params object?[] args)
    {
        var c = db.CreateCommand();
        c.CommandText = sql;
        for (int i = 0; i < args.Length; i++)
            c.Parameters.AddWithValue("$" + i, args[i] ?? DBNull.Value);
        return c;
    }

    private void Write(string sql, params object?[] args)
    {
        using var c = Command(sql, args);
        c.ExecuteNonQuery();
    }

    private string? Scalar(string sql, params object?[] args)
    {
        using var c = Command(sql, args);
        return c.ExecuteScalar() as string;
    }

    public (string? Last, int Unread) Cursor(string account, string conv)
    {
        using var c = Command(
            "SELECT last,unread FROM cursors WHERE account=$0 AND conv=$1",
            account,
            conv
        );
        using var r = c.ExecuteReader();
        return r.Read() ? (r.IsDBNull(0) ? null : r.GetString(0), r.GetInt32(1)) : (null, 0);
    }

    public string? UnreadTail(string account, string conv) =>
        Scalar("SELECT unread_tail FROM cursors WHERE account=$0 AND conv=$1", account, conv);

    // The count and the last incoming ID form one observation. Keep the first
    // such boundary through a restart or an intervening badge reset.
    public void RememberUnread(string account, string conv, int n, string? tail = null) =>
        Write(
            """
            INSERT INTO cursors(account,conv,unread,unread_tail) VALUES($0,$1,$2,$3) ON CONFLICT(account,conv)
            DO UPDATE SET unread=MAX(unread,excluded.unread),
                unread_tail=CASE WHEN excluded.unread>=unread THEN excluded.unread_tail ELSE NULL END
            WHERE cursors.unread_tail IS NULL
            """,
            account,
            conv,
            n,
            tail
        );

    public void Snapshot(string account, string conv, string last, IEnumerable<Incoming> events,
        bool consumeVisibleSend = false)
    {
        using var tx = db.BeginTransaction();
        foreach (var e in events)
            Write(
                "INSERT OR IGNORE INTO inbox VALUES($0,$1,$2,$3,$4)",
                account,
                conv,
                e.NativeId,
                e.Contact,
                Wire.Encode(e)
            );
        Write(
            "INSERT INTO cursors(account,conv,last,unread) VALUES($0,$1,$2,0) ON CONFLICT(account,conv) DO UPDATE SET last=excluded.last,unread=0,unread_tail=NULL",
            account,
            conv,
            last
        );
        if (consumeVisibleSend)
            Write("DELETE FROM visible_sends WHERE account=$0 AND conv=$1", account, conv);
        tx.Commit();
    }

    // A short-lived unread badge can vanish before a busy worker reaches
    // its row. Store only the verified route, never the preview text.
    public bool VisitPending(string account, string conversation) =>
        Scalar("SELECT conv FROM visible_visits WHERE account=$0 AND conv=$1", account, conversation) != null;

    public void RememberVisit(string account, string conversation) =>
        Write("INSERT OR IGNORE INTO visible_visits VALUES($0,$1)", account, conversation);

    public void ForgetVisit(string account, string conversation) =>
        Write("DELETE FROM visible_visits WHERE account=$0 AND conv=$1", account, conversation);

    public bool HasSource(Job j) =>
        Scalar(
            "SELECT native FROM inbox WHERE account=$0 AND conv=$1 AND native=$2 AND contact=$3 AND NOT EXISTS(SELECT 1 FROM rejected WHERE account=$0 AND conv=$1 AND native=$2)",
            j.Account,
            j.Conversation,
            j.SourceNativeId,
            j.Contact
        ) != null;

    public bool HasUndelivered(string account, string conversation) =>
        Scalar(
            "SELECT i.native FROM inbox i WHERE i.account=$0 AND i.conv=$1 AND i.data IS NOT NULL AND NOT EXISTS(SELECT 1 FROM rejected r WHERE r.account=i.account AND r.conv=i.conv AND r.native=i.native) LIMIT 1",
            account, conversation
        ) != null;

    public List<Incoming> Pending()
    {
        var list = new List<Incoming>();
        using var c = Command(
            "SELECT i.data FROM inbox i INDEXED BY pending_inbox WHERE i.data IS NOT NULL AND NOT EXISTS(SELECT 1 FROM rejected r WHERE r.account=i.account AND r.conv=i.conv AND r.native=i.native) ORDER BY i.rowid LIMIT 32"
        );
        using var r = c.ExecuteReader();
        while (r.Read())
            list.Add(JsonSerializer.Deserialize<Incoming>(r.GetString(0), Wire.Json)!);
        return list;
    }

    public void Reject(string account, string conv, string native, string reason) =>
        Write("INSERT OR REPLACE INTO rejected VALUES($0,$1,$2,$3)", account, conv, native, reason);

    public void Ack(string account, string conv, string native) =>
        Write(
            "UPDATE inbox SET data=NULL WHERE account=$0 AND conv=$1 AND native=$2",
            account,
            conv,
            native
        );

    public record Attempt(Job Job, string Anchor, Result? Result);

    public Attempt? Lookup(long id)
    {
        using var c = Command("SELECT job,anchor,result FROM attempts WHERE id=$0", id);
        using var r = c.ExecuteReader();
        if (!r.Read())
            return null;
        return new(
            JsonSerializer.Deserialize<Job>(r.GetString(0), Wire.Json)!,
            r.GetString(1),
            r.IsDBNull(2) ? null : JsonSerializer.Deserialize<Result>(r.GetString(2), Wire.Json)
        );
    }

    public bool OwnsDraft(Job j) =>
        Scalar("SELECT job FROM drafts WHERE id=$0", j.Id) == Wire.Encode(j);

    public void MarkDraft(Job j) =>
        Write("INSERT OR REPLACE INTO drafts VALUES($0,$1)", j.Id, Wire.Encode(j));

    public void Arm(Job j, string anchor, bool visible = false)
    {
        using var tx = db.BeginTransaction();
        string encoded = Wire.Encode(j);
        Write("INSERT INTO attempts VALUES($0,$1,$2,NULL)", j.Id, encoded, anchor);
        // The durable attempt now owns crash recovery. Retire only its matching
        // pre-click marker in this transaction. Never alter the client's editor.
        Write("DELETE FROM drafts WHERE id=$0 AND job=$1", j.Id, encoded);
        if (visible)
            Write("INSERT OR REPLACE INTO visible_sends VALUES($0,$1,$2)", j.Account, j.Conversation, j.Id);
        tx.Commit();
    }

    public Attempt? VisibleSend(string account, string conversation)
    {
        using var query = Command("SELECT job FROM visible_sends WHERE account=$0 AND conv=$1", account, conversation);
        return query.ExecuteScalar() is long id ? Lookup(id) : null;
    }

    public void ReleaseUnwrittenDraft(Job job) =>
        Write("DELETE FROM drafts WHERE id=$0 AND job=$1 AND NOT EXISTS(SELECT 1 FROM attempts WHERE id=$0)",
            job.Id, Wire.Encode(job));

    public Result Resolve(Job j, Result r)
    {
        Write("UPDATE attempts SET result=$1 WHERE id=$0", j.Id, Wire.Encode(r));
        return r;
    }

    public void Dispose() => db.Dispose();
}
