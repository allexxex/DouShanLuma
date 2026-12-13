namespace DouShanLuma.Agent;

// The UI has one active pane. Remember a confirmed hint independently of its
// position, then retire it only after the corresponding history is committed.
internal sealed class VisibleVisits(Ledger ledger, IVisibleDesktop desktop)
{
    internal const long CheckInterval = 90_000;
    internal const long CheckSpacing = 4_000;
    private readonly Dictionary<string, long> nextAudit = [];
    private readonly Dictionary<string, (int Failures, long After)> unavailable = [];
    private readonly HashSet<string> pending = [];
    private long nextIdle;

    private static string Account(VisibleChatProfile p) => "visible:" + p.Account;
    public bool Pending(VisibleChatProfile p) => pending.Contains(p.Conversation);
    public bool Cooling(VisibleChatProfile p) =>
        unavailable.TryGetValue(p.Conversation, out var gate) && desktop.Now < gate.After;

    public void Configure(IEnumerable<VisibleChatProfile> profiles)
    {
        foreach (var p in profiles)
        {
            string key = p.Conversation;
            if (ledger.VisitPending(Account(p),key)) pending.Add(key);
            if (!p.Enabled || !p.FollowBackground)
            {
                Forget(p);
                nextAudit.Remove(key);
                unavailable.Remove(key);
            }
            else nextAudit.TryAdd(key, desktop.Now + CheckInterval);
        }
    }

    public void Signal(VisibleChatProfile p)
    {
        if (!p.Enabled || !p.FollowBackground || Pending(p)) return;
        ledger.RememberVisit(Account(p), p.Conversation);
        pending.Add(p.Conversation);
    }

    private void Forget(VisibleChatProfile p)
    {
        if (!Pending(p)) return;
        ledger.ForgetVisit(Account(p), p.Conversation);
        pending.Remove(p.Conversation);
    }

    public void Committed(VisibleChatProfile p)
    {
        Forget(p);
        unavailable.Remove(p.Conversation);
        nextAudit[p.Conversation] = desktop.Now + CheckInterval;
    }

    public void Unreachable(VisibleChatProfile p)
    {
        if (Cooling(p)) return;
        int failures = Math.Min(6, unavailable.GetValueOrDefault(p.Conversation).Failures + 1);
        unavailable[p.Conversation] = (failures, desktop.Now + Math.Min(30_000, 1_000 << failures));
    }

    public long AuditDue(VisibleChatProfile p) => nextAudit.GetValueOrDefault(p.Conversation, long.MaxValue);

    public bool MayAudit => desktop.Now >= nextIdle && desktop.Idle;

    public void AuditStarted(VisibleChatProfile p)
    {
        nextAudit[p.Conversation] = desktop.Now + CheckInterval;
        nextIdle = desktop.Now + CheckSpacing;
    }
}
