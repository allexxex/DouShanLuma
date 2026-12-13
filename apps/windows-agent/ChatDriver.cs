using System.Diagnostics;
using System.Text.RegularExpressions;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.EventHandlers;
using FlaUI.UIA3;

namespace DouShanLuma.Agent;

public sealed class ChatDriver(UIA3Automation uia, Profile? profile, Ledger ledger, string process) : IChatDriver
{
    private string? previousScan;
    private long nextPage;
    private long nextSweep;
    private long replyQuietUntil;
    private long receiptAt;
    private long inboxAt;

    // A verified receipt just inspected the live pane. A short coalescing
    // window lets the next job use the worker before another full poll.
    // Never drop dirty events or slide the cap forward on a busy conversation.
    internal static long ScanAfter(long scanned, long confirmed) =>
        confirmed > scanned ? Math.Min(scanned + 8_000, confirmed + 350) : 0;
    internal long ScanAfter(long scanned) => ScanAfter(scanned, receiptAt);
    private string? lastSweep;
    private readonly Dictionary<(string Account, string Key), long> revisit = [];
    private (int Pid, string Path, string Version)? trusted;
    private StructureChangedEventHandlerBase? changes;
    private IntPtr watchedWindow;
    private int dirty;

    // Selecting a chat raises structure events of its own. Immediately polling
    // again can switch away just as the Core is returning the first reply.
    // Keep the dirty bit for the next scan. Worker still polls after 750 ms.
    internal static bool ConsumeChange(ref int signal, long now, long committed) =>
        (committed == 0 || now - committed >= 500) && Interlocked.Exchange(ref signal, 0) != 0;

    public bool Changed() => ConsumeChange(ref dirty, Environment.TickCount64, inboxAt);

    internal static bool VisitDue(long due, long pollStart, long now, long quietUntil) =>
        now >= due && (pollStart >= quietUntil || pollStart >= due + 4_000);

    private record Row(
        string Key,
        string Contact,
        string Name,
        int Unread,
        string? UnreadTail,
        AutomationElement Element
    );

    private record View(Desktop.WindowInfo Window, AutomationElement Root, string Account);

    private Profile P => profile ?? throw new Guard("profile_missing");
    public Status Status { get; private set; } = new("client_closed", null, "", "client_absent");

    private View? Probe()
    {
        if (!Desktop.Available())
        {
            Status = new("desktop_unavailable", null, "", "desktop_inactive");
            return null;
        }
        var wins = Desktop.Windows(process);
        if (wins.Length != 1)
        {
            Status = new(
                wins.Length == 0 ? "client_closed" : "degraded",
                null,
                "",
                wins.Length == 0 ? "client_absent" : "ambiguous_window"
            );
            return null;
        }
        var w = wins[0];
        if (w.Title.Contains("登录", StringComparison.Ordinal))
        {
            Status = new("login_required", null, w.Version, "login_window");
            return null;
        }
        if (profile == null || profile.Process != process || profile.Version != w.Version)
        {
            Status = new("profile_required", null, w.Version, "profile_missing");
            return null;
        }
        if (process == "douyinim" && trusted != (w.Pid, w.Path, w.Version))
        {
            if (!Desktop.IsOfficialClient(w))
                throw new Guard("unverified_client");
            trusted = (w.Pid, w.Path, w.Version);
        }
        if (Desktop.IsIconic(w.Handle))
        {
            // Request a normal window without taking keyboard focus.
            Desktop.ShowWindowAsync(w.Handle, 4);
            var elapsed = Stopwatch.StartNew();
            while (Desktop.IsIconic(w.Handle) && elapsed.ElapsedMilliseconds < 1000)
                Thread.Sleep(40);
            if (Desktop.IsIconic(w.Handle))
                throw new Guard("restore_failed");
        }
        var root = Desktop.Root(uia, w);
        if (watchedWindow != w.Handle)
        {
            try
            {
                changes?.Dispose();
            }
            catch (System.Runtime.InteropServices.COMException) { }
            watchedWindow = w.Handle;
            try
            {
                changes = root.RegisterStructureChangedEvent(
                    TreeScope.Subtree,
                    (_, _, _) => Interlocked.Exchange(ref dirty, 1)
                );
            }
            catch (Exception)
            {
                changes = null;
            }
        }
        var node = One(root, P.Account, "account_marker");
        var account = Key(P.Account.Match(node)!);
        Status = new("ready", account, w.Version, "");
        return new(w, root, account);
    }

    private static string Key(Match m, string group = "key")
    {
        string v = m.Groups[group].Value;
        if (v.Length is 0 or > 256)
            throw new Guard("unstable_identity");
        return v;
    }

    // Batch selector properties with a single enumeration. Limit the cache to
    // this query so each recheck of the recipient, badge or editor is live.
    private static IDisposable? SelectorCache(AutomationElement root, params Selector[] selectors)
    {
        if (CacheRequest.IsCachingActive) return null;
        var props = root.Automation.PropertyLibrary.Element;
        var query = new CacheRequest
        {
            TreeScope = TreeScope.Element,
            AutomationElementMode = AutomationElementMode.Full
        };
        if (selectors.Any(s => s.Type != null)) query.Add(props.ControlType);
        foreach (var property in selectors.Select(s => s.Property).Distinct())
        {
            var id = property switch
            {
                "id" => props.AutomationId,
                "name" => props.Name,
                "class" => props.ClassName,
                "status" => props.ItemStatus,
                "help" => props.HelpText,
                _ => null
            };
            if (id == null) return null;
            query.Add(id);
        }
        return query.Activate();
    }

    internal static string? ExactId(Selector selector) =>
        selector.Property == "id" && Regex.IsMatch(selector.Pattern, @"\A\^[a-zA-Z0-9_-]+\$\z")
            ? selector.Pattern[1..^1] : null;

    private static AutomationElement[] Find(AutomationElement root, Selector selector)
    {
        using var scope = SelectorCache(root, selector);
        // Let the provider skip irrelevant nodes, keeping the same regex and
        // duplicate checks client-side. '$' in a .NET regex allows a final LF.
        AutomationElement[] elements;
        if (ExactId(selector) is { } id)
        {
            elements = root.FindAllDescendants(cf => cf.ByAutomationId(id).Or(cf.ByAutomationId(id + "\n")));
        }
        else if (Enum.TryParse<ControlType>(selector.Type, out var type) && type.ToString() == selector.Type
            && Enum.IsDefined(type) && type != ControlType.Unknown)
            elements = root.FindAllDescendants(cf => cf.ByControlType(type));
        else elements = root.FindAllDescendants();
        return elements.Where(e => selector.Match(e) != null).ToArray();
    }

    private (AutomationElement Element, Match? In, Match? Out)[] BubbleRows(AutomationElement history)
    {
        using var scope = SelectorCache(history, P.Incoming, P.Outgoing);
        return history.FindAllDescendants()
            .Select(e => (e, P.Incoming.Match(e), P.Outgoing.Match(e))).ToArray();
    }

    private static AutomationElement One(AutomationElement root, Selector selector, string reason)
    {
        var nodes = Find(root, selector);
        return nodes.Length == 1 ? nodes[0] : throw new Guard(reason);
    }

    // Resolve both exact IDs in one provider query within each verification
    // phase. Reapply both selectors (including type and uniqueness), and close
    // this cache before any value, enabled, equality or Invoke checks.
    private (AutomationElement Editor, AutomationElement Button) Composer(AutomationElement pane)
    {
        if (ExactId(P.Editor) is not { } editor || ExactId(P.Send) is not { } send)
            return (One(pane, P.Editor, "editor_ambiguous"), One(pane, P.Send, "send_ambiguous"));
        using var scope = SelectorCache(pane, P.Editor, P.Send);
        var nodes = pane.FindAllDescendants(cf =>
            cf.ByAutomationId(editor).Or(cf.ByAutomationId(editor + "\n"))
                .Or(cf.ByAutomationId(send)).Or(cf.ByAutomationId(send + "\n")));
        AutomationElement Single(Selector selector, string reason)
        {
            var matches = nodes.Where(e => selector.Match(e) != null).ToArray();
            return matches.Length == 1 ? matches[0] : throw new Guard(reason);
        }
        return (Single(P.Editor, "editor_ambiguous"), Single(P.Send, "send_ambiguous"));
    }

    private List<Row> Rows(View v)
    {
        var rows = new List<Row>();
        var list =
            P.RowList == null ? v.Root : One(v.Root, P.RowList, "conversation_list_ambiguous");
        foreach (var e in Find(list, P.Row))
        {
            var m = P.Row.Match(e)!;
            var key = Key(m);
            var (unread, unreadTail) = Badge(e);
            rows.Add(
                new(
                    key,
                    m.Groups["contact"].Success ? Key(m, "contact") : key,
                    e.Properties.Name.ValueOrDefault ?? "",
                    unread,
                    unreadTail,
                    e
                )
            );
        }
        if (
            rows.GroupBy(r => r.Key).Any(g => g.Count() > 1)
            || rows.GroupBy(r => r.Contact).Any(g => g.Count() > 1)
        )
            throw new Guard("ambiguous_contact");
        return rows;
    }

    private (int Count, string? Tail) Badge(AutomationElement element)
    {
        var badge = P.Unread.Match(element);
        if (badge == null || !int.TryParse(badge.Groups["count"].Value, out int count) || count < 0)
            throw new Guard("unread_unavailable");
        return (count, count > 0 && badge.Groups["latest"].Success ? Key(badge, "latest") : null);
    }

    private bool ScrollRows(View v, bool first)
    {
        if (P.RowList == null)
            return false;
        var scroll = One(
            v.Root,
            P.RowList,
            "conversation_list_ambiguous"
        ).Patterns.Scroll.PatternOrDefault;
        if (scroll == null || !scroll.VerticallyScrollable.Value)
            return false;
        var before = scroll.VerticalScrollPercent.Value;
        if (first || before >= 99.99)
            scroll.SetScrollPercent(-1, 0);
        else
            scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement);
        Thread.Sleep(45);
        return Math.Abs(scroll.VerticalScrollPercent.Value - before) > 0.001;
    }

    private Row Target(View v, Job j)
    {
        Row? Lookup() =>
            Rows(v).SingleOrDefault(r => r.Key == j.Conversation && r.Contact == j.Contact);
        var row = Lookup();
        if (row != null)
            return row;
        if (P.RowList != null)
        {
            ScrollRows(v, true);
            for (int page = 0; page < 64; page++)
            {
                row = Lookup();
                if (row != null)
                    return row;
                var viewport = One(
                    v.Root,
                    P.RowList,
                    "conversation_list_ambiguous"
                ).Patterns.Scroll.PatternOrDefault;
                if (
                    viewport == null
                    || viewport.VerticalScrollPercent.Value >= 99.99
                    || !ScrollRows(v, false)
                )
                    break;
            }
        }
        throw new Guard("target_row_missing");
    }

    private AutomationElement? Active(View v, string key)
    {
        var panes = Find(v.Root, P.Pane);
        return panes.Length == 1 && Key(P.Pane.Match(panes[0])!) == key ? panes[0] : null;
    }

    private AutomationElement? Recheck(View v, string key)
    {
        if (!Desktop.Available())
            throw new Guard("desktop_inactive");
        var wins = Desktop.Windows(process);
        if (
            wins.Length != 1
            || wins[0].Handle != v.Window.Handle
            || wins[0].Pid != v.Window.Pid
            || wins[0].Version != P.Version
        )
            throw new Guard("window_changed");
        var root = Desktop.Root(uia, wins[0]);
        // Obtain the account marker and selected conversation from the same
        // fresh enumeration, then release this cache before touching an editor.
        using var scope = SelectorCache(root, P.Account, P.Pane);
        var tree = root.FindAllDescendants();
        var markers = tree.Select(P.Account.Match).OfType<Match>().ToArray();
        if (markers.Length != 1) throw new Guard("account_marker");
        if (Key(markers[0]) != v.Account) throw new Guard("account_changed");
        var panes = tree.Select(e => (Element: e, Id: P.Pane.Match(e))).Where(n => n.Id != null).ToArray();
        return panes.Length == 1 && Key(panes[0].Id!) == key ? panes[0].Element : null;
    }

    private AutomationElement Open(View v, Row row, bool followUp)
    {
        if (row.Unread > 0)
            ledger.RememberUnread(v.Account, row.Key, row.Unread, row.UnreadTail);
        var panes = Find(v.Root, P.Pane);
        var previous = panes.Length == 1 ? Key(P.Pane.Match(panes[0])!) : null;
        if (previous == row.Key)
            return panes[0];
        // A bubble can arrive after the last read but before the selection actually
        // changes. It belongs to the still-active chat, so no unread badge is created.
        // Revisit that chat once after switching. Never chain follow-up visits.
        if (!followUp && previous != null && ledger.Cursor(v.Account, previous).Last != null)
            revisit.TryAdd((v.Account, previous), Environment.TickCount64 + 800);
        if (row.Element.Patterns.ScrollItem.PatternOrDefault is { } scroll)
            scroll.ScrollIntoView();
        // A burst can extend the first unread range between listing rows and
        // switching. Validate the same row again immediately before selecting it.
        var identity = P.Row.Match(row.Element);
        if (identity == null || Key(identity) != row.Key
            || (identity.Groups["contact"].Success ? Key(identity, "contact") : row.Key) != row.Contact)
            throw new Guard("target_row_changed");
        var badge = Badge(row.Element);
        if (badge.Count > 0)
            ledger.RememberUnread(v.Account, row.Key, badge.Count, badge.Tail);
        if (row.Element.Patterns.SelectionItem.PatternOrDefault is { } select)
            select.Select();
        else if (row.Element.Patterns.Invoke.PatternOrDefault is { } action)
            action.Invoke();
        else
            throw new Guard("row_not_actionable");
        var until = Stopwatch.StartNew();
        do
        {
            var active = Active(v, row.Key);
            if (active != null)
                return active;
            Thread.Sleep(40);
        } while (until.ElapsedMilliseconds < 1600);
        throw new Guard("selection_unconfirmed");
    }

    private sealed record Entry(AutomationElement Element, string Id, bool Outgoing);

    // One fresh list for every capture. IDs and directions are never inferred
    // from text, nor kept in memory across a switch or a send.
    private List<Entry> Entries(AutomationElement pane)
    {
        var history = One(pane, P.History, "history_ambiguous");
        var items = new List<Entry>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (element, incoming, outgoing) in BubbleRows(history))
        {
            if (incoming == null && outgoing == null) continue;
            if (incoming != null && outgoing != null) throw new Guard("direction_ambiguous");
            string id = Key((incoming ?? outgoing)!);
            if (!seen.Add(id)) throw new Guard("duplicate_native_id");
            items.Add(new(element, id, outgoing != null));
        }
        if (P.NewestFirstHistory) items.Reverse();
        return items;
    }

    private AutomationElement Body(AutomationElement bubble) =>
        P.BubbleText == null ? bubble : One(bubble, P.BubbleText, "body_ambiguous");

    private sealed record TimelineRow(string Id, bool Outgoing, string Text = "", long Time = 0);

    private List<TimelineRow> Read(AutomationElement pane, string? last = null)
    {
        var items = Entries(pane);
        var list = new List<TimelineRow>(items.Count);
        // In a paged view the old cursor may be on an earlier page. All new
        // text must be read before the elements are recycled when scrolling.
        bool materialize = string.IsNullOrEmpty(last);
        foreach (var e in items)
        {
            if (!materialize || e.Outgoing)
            {
                list.Add(new(e.Id, e.Outgoing));
                if (e.Id == last) materialize = true;
                continue;
            }
            string text = Profile.Read(Body(e.Element), P.TextProperty);
            var time = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            if (P.Timestamp != null)
            {
                var mt = P.Timestamp.Match(e.Element);
                if (mt == null || !long.TryParse(mt.Groups["time"].Value, out time) || time <= 0)
                    throw new Guard("invalid_timestamp");
            }
            list.Add(new(e.Id, false, text, time));
        }
        return list;
    }

    private string ReadReceipt(AutomationElement bubble, AutomationElement body)
    {
        if (P.ReceiptElement is not { } selector)
            return P.Failed.Match(bubble) != null ? "failed"
                : P.Confirmed.Match(bubble) != null ? "sent"
                : "pending";
        if (body.Equals(bubble))
            return "pending";
        var matches = Find(bubble, selector);
        if (matches.Length != 1)
            return "pending";
        var receipt = matches[0];
        if (
            body.Equals(receipt)
            || body.FindAllDescendants().Contains(receipt)
            || receipt.FindAllDescendants().Contains(body)
        )
            return "pending";
        bool confirmed = P.Confirmed.Match(receipt) != null;
        bool failed = P.Failed.Match(receipt) != null;
        if (confirmed == failed)
            return "pending";
        return confirmed ? "sent" : "failed";
    }

    private List<TimelineRow> Capture(View v, Row r, bool followUp = false)
    {
        var pane = Open(v, r, followUp);
        var (last, unread) = ledger.Cursor(v.Account, r.Key);
        string? boundary = last == null && unread > 0 ? ledger.UnreadTail(v.Account, r.Key) : null;
        var items = Timeline(pane, last, unread, boundary);
        if (Recheck(v, r.Key) == null)
            throw new Guard("conversation_changed");
        IEnumerable<TimelineRow> fresh;
        if (last == null)
        {
            var incoming = items.Where(x => !x.Outgoing).ToArray();
            int first = FirstUnread(incoming.Select(b => b.Id).ToArray(), unread, boundary);
            fresh = incoming.Skip(first);
        }
        else if (last == "")
            fresh = items;
        else
        {
            int index = items.FindIndex(x => x.Id == last);
            if (index < 0)
                throw new Guard("history_gap");
            fresh = items.Skip(index + 1);
        }
        var events = fresh
            .Where(b => !b.Outgoing && !string.IsNullOrWhiteSpace(b.Text) && b.Text.Length <= 4096)
            .Select(b => new Incoming(
                v.Account,
                r.Contact,
                r.Key,
                b.Id,
                r.Name.Length <= 256 ? r.Name : r.Name[..256],
                b.Text,
                b.Time
            ));
        string tail = items.LastOrDefault()?.Id ?? "";
        if (last != tail || unread > 0)
        {
            var batch = events.ToArray();
            ledger.Snapshot(v.Account, r.Key, tail, batch);
            if (batch.Length > 0)
            {
                inboxAt = Environment.TickCount64;
                replyQuietUntil = inboxAt + 1_200;
            }
        }
        revisit.Remove((v.Account, r.Key));
        return items;
    }

    // Position the unread range at the observed badge tail. A later arrival
    // belongs after the range, so taking the newest N would lose its first item.
    internal static int FirstUnread(string[] incoming, int unread, string? boundary)
    {
        int end = boundary == null ? incoming.Length : Array.IndexOf(incoming, boundary) + 1;
        if (unread < 0 || end < unread || (boundary != null && end == 0))
            throw new Guard("unread_history_gap");
        return end - unread;
    }

    private List<TimelineRow> Timeline(AutomationElement pane, string? last, int unread, string? boundary)
    {
        if (!P.PagedHistory)
            return Read(pane, last);
        var scroll = One(pane, P.History, "history_ambiguous").Patterns.Scroll.PatternOrDefault;
        if (scroll == null || !scroll.VerticallyScrollable.Value)
            return Read(pane, last);
        scroll.SetScrollPercent(-1, 100);
        Thread.Sleep(60);
        var items = Read(pane);
        try
        {
            for (int page = 0; page < 48; page++)
            {
                bool complete =
                    last == null ? (boundary == null
                        ? items.Count(b => !b.Outgoing) >= unread
                        : items.Where(b => !b.Outgoing).Select(b => b.Id).ToList().IndexOf(boundary) + 1 >= unread)
                    : last.Length == 0 ? scroll.VerticalScrollPercent.Value <= 0
                    : items.Any(b => b.Id == last);
                if (complete)
                    return items;
                if (scroll.VerticalScrollPercent.Value <= 0)
                    break;
                // Require an overlapping message at the page boundary to prove continuity.
                scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.SmallDecrement);
                Thread.Sleep(45);
                var older = Read(pane);
                int overlap = older.FindIndex(x => items.Count > 0 && x.Id == items[0].Id);
                if (overlap < 0)
                    throw new Guard("history_page_gap");
                if (overlap > 0)
                    items.InsertRange(0, older.Take(overlap));
            }
            throw new Guard("history_gap");
        }
        finally
        {
            scroll.SetScrollPercent(-1, 100);
        }
    }

    public void Poll()
    {
        receiptAt = 0;
        try
        {
            var v = Probe();
            if (v == null)
                return;
            long pollStart = Environment.TickCount64;
            var rows = Rows(v);
            var active = Find(v.Root, P.Pane);
            string? selected = active.Length == 1 ? Key(P.Pane.Match(active[0])!) : null;
            var current = rows.SingleOrDefault(r => r.Key == selected);
            if (current != null)
                CaptureAvailable(v, current);
            var candidates = rows.Where(r =>
                    r.Key != selected
                    && (r.Unread > 0 || ledger.Cursor(v.Account, r.Key).Unread > 0)
                )
                .OrderBy(r => r.Key, StringComparer.Ordinal)
                .ToArray();
            if (candidates.Length > 0)
            {
                var next =
                    candidates.FirstOrDefault(r => string.CompareOrdinal(r.Key, previousScan) > 0)
                    ?? candidates[0];
                previousScan = next.Key;
                CaptureAvailable(v, next);
            }
            else if (rows.FirstOrDefault(r => r.Key != selected
                && revisit.TryGetValue((v.Account, r.Key), out var due)
                && VisitDue(due, pollStart, Environment.TickCount64, replyQuietUntil)) is { } departed)
            {
                revisit.Remove((v.Account, departed.Key));
                CaptureAvailable(v, departed, followUp: true);
            }
            else if (VisitDue(nextSweep, pollStart, Environment.TickCount64, replyQuietUntil))
            {
                // A message can arrive as an active thread is being switched away, with no unread badge.
                var known = rows.Where(r =>
                        r.Key != selected && ledger.Cursor(v.Account, r.Key).Last != null
                    )
                    .OrderBy(r => r.Key, StringComparer.Ordinal)
                    .ToArray();
                if (known.Length > 0)
                {
                    var candidate =
                        known.FirstOrDefault(r => string.CompareOrdinal(r.Key, lastSweep) > 0)
                        ?? known[0];
                    lastSweep = candidate.Key;
                    CaptureAvailable(v, candidate);
                }
                nextSweep = Environment.TickCount64 + 20000;
            }
            else if (Environment.TickCount64 >= nextPage && P.RowList != null)
            {
                ScrollRows(v, false);
                nextPage = Environment.TickCount64 + 1400;
            }
        }
        catch (Exception ex)
        {
            Status = new("degraded", Status.Account, Status.Version, Reason(ex));
        }
    }

    private static string Reason(Exception e) => e is Guard ? e.Message : "uia_unavailable";

    private void CaptureAvailable(View v, Row row, bool followUp = false)
    {
        try
        {
            Capture(v, row, followUp);
        }
        catch (Guard e)
            when (e.Message is "history_gap" or "history_page_gap" or "unread_history_gap")
        {
            Status = Status with { Detail = e.Message };
        }
    }

    private Result Confirm(View v, Row row, Job j, string anchor)
    {
        var until = Stopwatch.StartNew();
        do
        {
            var pane = Recheck(v, row.Key) ?? throw new Guard("conversation_changed");
            var bubbles = Entries(pane);
            int i = bubbles.FindIndex(b => b.Id == anchor);
            if (i < 0)
                return Result.Unknown("receipt_anchor_missing");
            // Check all outgoing bodies after the exact pre-click boundary.
            // Do not promote a duplicate match or a body-shaped receipt.
            var matches = bubbles.Skip(i + 1).Where(b => b.Outgoing)
                .Select(b => (Entry: b, Body: Body(b.Element)))
                .Where(b => Profile.Read(b.Body, P.TextProperty) == j.Text).ToArray();
            if (matches.Length > 1)
                return Result.Unknown("ambiguous_receipt");
            if (matches.Length == 1)
            {
                var b = matches[0];
                var receipt = ReadReceipt(b.Entry.Element, b.Body);
                if (Recheck(v, row.Key) == null) return Result.Unknown("conversation_changed");
                if (receipt == "sent")
                {
                    var result = ledger.Resolve(j, new("sent", NativeId: b.Entry.Id));
                    if (result.State == "sent") receiptAt = Environment.TickCount64;
                    return result;
                }
                if (receipt == "failed")
                    return ledger.Resolve(j, new("failed", "client_rejected"));
            }
            Thread.Sleep(80);
        } while (until.ElapsedMilliseconds < 1800);
        return Result.Unknown("receipt_missing");
    }

    public Result Execute(Job j, bool inspect)
    {
        bool armed = false;
        string phase = "uia_open_unavailable";
        try
        {
            if (
                j.Id <= 0
                || string.IsNullOrWhiteSpace(j.Text)
                || j.Text.Length > 4096
                || !ledger.HasSource(j)
            )
                return new("failed", "unbound_source");
            var past = ledger.Lookup(j.Id);
            if (past != null && past.Job != j)
                return new("failed", "job_identity_mismatch");
            if (past?.Result != null)
                return past.Result;
            armed = past != null;
            if (inspect && !armed)
                return Result.Retry("no_recorded_invoke");
            var v = Probe() ?? throw new Guard(Status.Detail);
            if (v.Account != j.Account)
                throw new Guard("account_changed");
            var row = Target(v, j);
            var current = Capture(v, row);
            if (past != null)
            {
                phase = "uia_receipt_unavailable";
                return Confirm(v, row, j, past.Anchor);
            }
            if (current.Count == 0)
                throw new Guard("missing_receipt_anchor");
            phase = "uia_editor_unavailable";
            var pane = Recheck(v, row.Key) ?? throw new Guard("conversation_changed");
            var editor = One(pane, P.Editor, "editor_ambiguous");
            var value =
                editor.Patterns.Value.PatternOrDefault ?? throw new Guard("editor_not_writable");
            if (value.IsReadOnly.Value || !editor.IsEnabled)
                throw new Guard("editor_readonly");
            bool owned = ledger.OwnsDraft(j);
            if (value.Value.Value != "" && !(owned && value.Value.Value == j.Text))
                throw new Guard("existing_draft");
            ledger.MarkDraft(j);
            if (value.Value.Value != j.Text)
                value.SetValue(j.Text);
            phase = "uia_recheck_unavailable";
            pane = Recheck(v, row.Key) ?? throw new Guard("conversation_changed");
            var (editorNow, button) = Composer(pane);
            if (
                !editor.Equals(editorNow)
                || editorNow.Patterns.Value.PatternOrDefault?.Value.Value != j.Text
            )
                throw new Guard("draft_changed");
            if (!button.IsEnabled)
                throw new Guard("send_unavailable");
            // Finish every fallible UI check before arming. A transient COM
            // failure during a recheck is still demonstrably before the click.
            string anchor =
                Entries(pane).LastOrDefault()?.Id ?? throw new Guard("missing_receipt_anchor");
            var finalPane = Recheck(v, row.Key) ?? throw new Guard("conversation_changed");
            var (finalEditor, finalButton) = Composer(finalPane);
            if (
                !button.Equals(finalButton) || !editorNow.Equals(finalEditor)
                || finalEditor.Patterns.Value.PatternOrDefault?.Value.Value != j.Text
            )
                throw new Guard("target_changed_before_invoke");
            if (!finalButton.IsEnabled || finalButton.Patterns.Invoke.PatternOrDefault is not { } invoke)
                throw new Guard("send_unavailable");
            ledger.Arm(j, anchor);
            armed = true;
            phase = "uia_invoke_unconfirmed";
            invoke.Invoke();
            phase = "uia_receipt_unavailable";
            return Confirm(v, row, j, anchor);
        }
        catch (Exception ex)
        {
            var reason = ex is Guard ? ex.Message : phase;
            return armed ? Result.Unknown(reason) : Result.Retry(reason);
        }
        finally
        {
            // Keep reading the active pane and unread badges during bursts.
            // Only an unprompted visit may wait for the next reply, and at
            // most four seconds beyond its original due time.
            replyQuietUntil = Environment.TickCount64 + 1_200;
        }
    }
}
