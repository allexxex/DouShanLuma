using System.Drawing;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FlaUI.UIA3;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

namespace DouShanLuma.Agent;

// Valid for one synchronous operation. Never persist or retain this view in
// a driver field, as its accessibility elements belong to one specific window.
internal readonly record struct VisiblePane(Desktop.WindowInfo Window, MsaaSnapshot.View View);
internal delegate void VerifyChatSource(MsaaSnapshot.View view, string[] visible, int resumedAt, string token);
internal sealed class PreviousTranscript() : Guard("visible_history_changed");

internal sealed record VisibleBubble(bool Outgoing, string Text, bool Failed = false)
{
    public string Fingerprint() => VisibleChatDriver.Hash((Outgoing ? "out\n" : "in\n") + Text);
}

// Each chat owns one ledger cursor. The hub arbitrates the single interactive window.
internal sealed class VisibleChatDriver(
    UIA3Automation? uia, VisibleChatProfile profile, Ledger ledger, IVisibleDesktop desktop
)
{
    private readonly string account = "visible:" + profile.Account;
    private readonly string conversation = profile.Conversation;
    private sealed record Checkpoint(string[] History, string? Preview, string? Clock = null, bool? JustNow = null,
        bool? UniquePair = null, string[]? Prior = null);
    // Do not switch back and forth between sessions whose visible history cannot
    // be reconciled. Store only small scalar hints, never the live COM objects.
    private sealed record Hint(string Token, string? Clock, bool JustNow, int? Unread)
    {
        public static Hint From(TargetRow.Match row) =>
            new(row.PreviewToken, row.ClockToken, row.JustNow, row.UnreadCount);
    }
    private (Hint Hint, string Reason, long Until)? blocked;
    private (Hint Hint, string Tail, long Until, bool Confirmed)? pendingPreview;
    // A header can land before its transcript. Briefly hold the route when
    // the old body is identifiable, without turning a permanent gap into a wait.
    private long? stalePaneUntil;
    private bool sawOlderTime;
    public int? RowY { get; private set; }
    public string[] Transcript { get; private set; } = [];
    private (string Signature, long Until)? verifying;
    public VisibleChatProfile Profile => profile;
    public string Detail { get; set; } = "visible_open_to_bind";
    public bool Bound => ledger.Cursor(account, conversation).Last != null;
    public long Switches { get; set; }
    public ChatStatus Summary(string? open) => new(profile.Contact, profile.Title, conversation, profile.Enabled,
        profile.FollowBackground, profile.AllowReplies, Bound, profile.Enabled ? Detail : "visible_paused",
        profile.Title == open, Switches);

    public static string[] HistoryKey(string[] fingerprints)
    {
        if (fingerprints.Length < 2)
            throw new Guard("visible_history_too_short");
        // A run of identical bodies must retain a distinct predecessor. Extend the
        // suffix until it is unique; never treat the repeated text itself as an ID.
        int firstLength = Math.Min(3, fingerprints.Length);
        for (int length = firstLength; length <= Math.Min(32, fingerprints.Length); length++)
        {
            var tail = fingerprints[^length..];
            if (tail.Distinct().Count() < 2)
                continue;
            if (!Enumerable.Range(0, fingerprints.Length - length)
                .Any(i => fingerprints.AsSpan(i, length).SequenceEqual(tail)))
                return tail;
        }
        throw new Guard("visible_history_ambiguous");
    }

    private static bool HasUniquePair(string[] history) =>
        history.Length >= 2 && history[^1] != history[^2]
        && !Enumerable.Range(0, history.Length - 2)
            .Any(i => history[i] == history[^2] && history[i + 1] == history[^1]);

    private static Checkpoint SavePoint(string[] current, string? preview, string? clock = null, bool? justNow = null)
    {
        var history = HistoryKey(current);
        // A short unique suffix can occur twice in the next observation. Retain
        // preceding fingerprints so a conflicting candidate can be excluded.
        int end = current.Length - history.Length;
        return new(history, preview, clock, justNow, HasUniquePair(current), current[Math.Max(0, end - 8)..end]);
    }

    private static int Resume(Checkpoint saved, string[] current)
    {
        try { return ResumeAfter(saved.History, current, saved.Prior); }
        catch (Guard e) when (e.Message == "visible_history_gap" && saved.UniquePair == true
            && saved.History.Length == 3 && current.Length >= 2
            && current[0] == saved.History[^2] && current[1] == saved.History[^1])
        {
            // Exactly one item has rolled off the top. The pair must have been
            // unique in the entire old view and still be unique at the new edge.
            return ResumeAfter(saved.History[^2..], current);
        }
    }

    // A competing row that still shows its last committed preview may be
    // behind the body. It cannot exclude that chat as the actual source.
    internal bool PreviewAdvanced(string preview)
    {
        try { return ReadCheckpoint()?.Preview is { } last && last != preview; }
        catch (Exception e) when (e is Guard or JsonException) { return false; }
    }

    internal string[] SavedPane()
    {
        // These fingerprints were committed together with the incoming messages.
        // Report corrupt history through that contact's own poll.
        try
        {
            var saved = ReadCheckpoint();
            return saved?.History is { Length: >= 2 and <= 32 }
                ? (saved.Prior ?? []).Concat(saved.History).TakeLast(32).ToArray() : [];
        }
        catch (Exception e) when (e is Guard or JsonException) { return []; }
    }

    internal MsaaSnapshot.View Observe(Desktop.WindowInfo window, MsaaSnapshot.View view, string[]? departing = null,
        Func<string[], bool>? knownElsewhere = null,
        VerifyChatSource? verifySource = null)
    {
        try
        {
            var verified = ReadCurrent(window, view, departing, knownElsewhere, verifySource);
            blocked = null;
            stalePaneUntil = null;
            sawOlderTime = false;
            return verified;
        }
        catch (Guard e) when (e.Message is "visible_history_gap" or "visible_history_ambiguous"
            or "visible_history_too_short" or "visible_history_layout_unconfirmed" or "visible_source_ambiguous")
        {
            if (profile.FollowBackground && VisiblePreview(view) is { } row)
                blocked = (Hint.From(row), e.Message, desktop.Now +
                    (e.Message == "visible_source_ambiguous" ? 4_000 : 30_000));
            throw;
        }
    }

    private MsaaSnapshot.View ReadCurrent(Desktop.WindowInfo window, MsaaSnapshot.View view, string[]? departing,
        Func<string[], bool>? knownElsewhere, VerifyChatSource? verifySource)
    {
        var checkpoint = ReadCheckpoint();
        var observed = ReadForCheckpoint(view, profile.Title);
        string[] fingerprints = observed.Select(item => item.Fingerprint()).ToArray();
        int overlap = Math.Min(departing?.Length ?? 0, fingerprints.Length);
        bool samePane = overlap >= 2 && departing!.AsSpan(^overlap).SequenceEqual(fingerprints.AsSpan(^overlap));
        bool OtherPane() => samePane || knownElsewhere?.Invoke(fingerprints) == true;
        int start = fingerprints.Length;
        if (checkpoint == null)
        {
            if (observed.Count(msg => msg.Outgoing && !msg.Failed && msg.Text == profile.Anchor) != 1)
                throw new Guard("visible_anchor_required");
        }
        else
        {
            try { start = Resume(checkpoint, fingerprints); }
            catch (Guard e) when (e.Message is "visible_history_gap" or "visible_history_ambiguous")
            {
                // Only a positively identified stale pane is a transient
                // mismatch. Do not persist a gap hint for the wrong contact.
                // Never advance the cursor or permit input on this frame.
                if (!OtherPane()) throw;
                long nowTick = desktop.Now;
                stalePaneUntil ??= nowTick + 8_000;
                if (nowTick >= stalePaneUntil) throw;
                throw new PreviousTranscript();
            }
        }
        var preview = profile.FollowBackground ? VisiblePreview(view) : null;
        RowY = preview?.ScreenY;
        // A preview can update before its corresponding bubble. Only the last
        // observed bubble may advance the durable cursor. Avoid rapid revisits
        // when the client renders a shortened preview for a long message.
        var token = profile.FollowBackground ? Hash(observed[^1].Text) : null;
        // The header can switch before the transcript. Two chats may have an
        // identical checkpoint, so even a unique overlap is insufficient when
        // this frame still matches the departing pane and contradicts the row.
        // The two contacts may have exactly the same sidebar text. Time alone
        // cannot prove that the old pane was replaced, even after a stable read.
        if (start < fingerprints.Length && OtherPane())
            throw new PreviousTranscript();
        // A new arrival can change the departing pane after its last verified
        // read. A delay alone cannot disambiguate shared checkpoints.
        var newTail = start < fingerprints.Length ? token ?? Hash(observed[^1].Text) : null;
        if (newTail != null) verifySource?.Invoke(view, fingerprints, start, newTail);
        if (departing != null && (samePane || (preview != null && preview.PreviewToken != token)))
        {
            var signature = Hash(string.Concat(fingerprints));
            if (verifying is not { } guard || guard.Signature != signature)
                verifying = (signature, Environment.TickCount64 + 300);
            if (Environment.TickCount64 < verifying.Value.Until || (samePane
                && profile.FollowBackground && (preview == null || preview.PreviewToken != token)))
                throw new Guard("visible_history_changed");
        }
        verifying = null;
        Transcript = fingerprints.TakeLast(32).ToArray();
        // A smaller window can hide the very rows that distinguish two
        // senders. Keep the verified context if the cursor has not advanced.
        if (checkpoint != null && start == fingerprints.Length)
        {
            var prior = (checkpoint.Prior ?? []).Concat(checkpoint.History).TakeLast(32).ToArray();
            if (prior.Length > Transcript.Length && prior.AsSpan(^Transcript.Length).SequenceEqual(Transcript))
                Transcript = prior;
        }
        if (preview != null && (preview.PreviewToken != token || preview.UnreadCount is > 0))
        {
            // Permit one delayed recheck. A permanently shortened preview or
            // uncleared badge must not keep pulling focus from another sender.
            var hint = Hint.From(preview);
            var tail = fingerprints[^1];
            if (pendingPreview is not { } prior || prior.Hint != hint || prior.Tail != tail)
                pendingPreview = (hint, tail, Environment.TickCount64 + 1800, false);
            else if (Environment.TickCount64 >= prior.Until)
                pendingPreview = (hint, tail, prior.Until, true);
            if (preview.PreviewToken != token) preview = null;
        }
        else pendingPreview = null;
        if (checkpoint?.UniquePair != null && checkpoint.Prior != null && start == fingerprints.Length
            && checkpoint.Preview == token && (preview == null || (checkpoint.Clock == preview.ClockToken
                && checkpoint.JustNow == preview.JustNow)))
            return view;
        if (!desktop.SameForReading(window)) throw new Guard("conversation_changed");
        var verified = desktop.Capture(window.Handle);
        if (!observed.SequenceEqual(Read(verified, profile.Title)))
            throw new Guard("conversation_changed");
        if (newTail != null) verifySource?.Invoke(verified, fingerprints, start, newTail);
        var nextCheckpoint = SavePoint(fingerprints, token, preview?.ClockToken, preview?.JustNow);
        long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        // When resuming an old checkpoint, we may see both sides of an exchange
        // that has already happened. Record those inputs without asking for another
        // reply. A later fresh input after the last outgoing is still eligible.
        // A second inbound may arrive after our last pre-click check and be
        // rendered immediately before the reply intended for the first one.
        // Do not treat that program reply as a human response to the second.
        bool hasSend = observed.Skip(start).Any(m => m.Outgoing);
        int ours = hasSend ? OwnOutboundIndex(observed, fingerprints, start) : -1;
        int lastOutgoing = -1;
        for (int i = start; i < observed.Length; i++)
            if (i != ours && observed[i] is { Outgoing: true, Failed: false }) lastOutgoing = i;
        var events = Enumerable.Range(start, observed.Length - start).Where(i => !observed[i].Outgoing).Select(i => new Incoming(
            account, profile.Contact, conversation, "visible-" + Guid.NewGuid().ToString("N"),
            profile.Title, observed[i].Text, now, LaterOutgoingVisible: i < lastOutgoing,
            ReceiveOnly: !profile.AllowReplies
        ));
        ledger.Snapshot(account, conversation,
            Wire.Encode(nextCheckpoint), events, consumeVisibleSend: hasSend);
        return verified;
    }

    private int OwnOutboundIndex(VisibleBubble[] observed, string[] fingerprints, int start)
    {
        var attempt = ledger.VisibleSend(account, conversation);
        if (attempt == null || attempt.Result?.State == "failed" || attempt.Job.Account != account
            || attempt.Job.Conversation != conversation || attempt.Job.Contact != profile.Contact) return -1;
        try
        {
            var anchor = JsonSerializer.Deserialize<Checkpoint>(attempt.Anchor, Wire.Json);
            if (anchor == null) return -1;
            int from = Resume(anchor, fingerprints);
            if (from > start) return -1;
            var sends = Enumerable.Range(from, observed.Length - from)
                .Where(i => observed[i].Outgoing).Take(2).ToArray();
            return sends is [var index] && index >= start && !observed[index].Failed
                && observed[index].Text == attempt.Job.Text ? index : -1;
        }
        catch (Exception e) when (e is Guard or JsonException) { return -1; }
    }

    private Checkpoint? ReadCheckpoint()
    {
        var last = ledger.Cursor(account, conversation).Last;
        if (last == null)
            return null;
        // Preserve histories captured by the earlier receive-only release.
        if (last.StartsWith('[') && JsonSerializer.Deserialize<string[]>(last, Wire.Json) is { } legacy)
            return new(legacy, null);
        return JsonSerializer.Deserialize<Checkpoint>(last, Wire.Json) ?? throw new Guard("invalid_visible_checkpoint");
    }

    // Manual recovery may only advance past an unresolvable gap. A title alone
    // is insufficient: the visible tail must also equal the live sidebar preview.
    internal void Recover(MsaaSnapshot.View view, string[] expected, bool commit)
    {
        if (!profile.Enabled || !Bound || ledger.HasUndelivered(account, conversation))
            throw new Guard("recovery_pending");
        var messages = Read(view, profile.Title);
        var fingerprints = messages.Select(m => m.Fingerprint()).ToArray();
        if (!expected.SequenceEqual(fingerprints))
            throw new Guard("conversation_changed");
        var key = SavePoint(fingerprints, null);
        var checkpoint = ReadCheckpoint() ?? throw new Guard("visible_anchor_required");
        try
        {
            Resume(checkpoint, fingerprints);
            throw new Guard("recovery_unnecessary");
        }
        catch (Guard e) when (e.Message is "visible_history_gap" or "visible_history_ambiguous") { }
        var row = Sidebar(view);
        if (row.PreviewToken != Hash(messages[^1].Text) || row.UnreadCount is > 0 || messages[^1].Failed)
            throw new Guard("visible_latest_unconfirmed");
        if (commit) ledger.Snapshot(account, conversation, Wire.Encode(key with
            { Preview = row.PreviewToken, Clock = row.ClockToken, JustNow = row.JustNow }), []);
    }

    internal TargetRow.Match? Background(MsaaSnapshot.View view) => Background(view, out _);

    internal TargetRow.Match? Background(MsaaSnapshot.View view, out TargetRow.Match candidate)
    {
        var checkpoint = ReadCheckpoint();
        if (checkpoint == null)
            throw new Guard("visible_open_to_bind");
        if (!profile.FollowBackground)
            throw new Guard("visible_open_to_resume");
        var row = candidate = Sidebar(view);
        var hint = Hint.From(row);
        if (!row.JustNow) sawOlderTime = true;
        if (blocked is { } failed && failed.Hint == hint && desktop.Now < failed.Until)
            throw new Guard(failed.Reason);
        blocked = null;
        if (pendingPreview is { } pending)
        {
            if (hint != pending.Hint) pendingPreview = null;
            else if (pending.Confirmed || Environment.TickCount64 < pending.Until) return null;
        }
        bool changed = row.PreviewToken != checkpoint.Preview;
        bool sameTextLater = (row.JustNow && (sawOlderTime || checkpoint.JustNow == false || checkpoint.Clock != null))
            || (checkpoint.Clock != null && row.ClockToken != null && checkpoint.Clock != row.ClockToken);
        return changed || sameTextLater || row.UnreadCount is > 0 ? row : null;
    }

    internal void Switch(Desktop.WindowInfo window, TargetRow.Match row, MsaaSnapshot.View? departure = null)
    {
        // Read the row again so a list reorder cannot redirect the action.
        if (desktop.Window() != window)
            throw new Guard("window_changed");
        // Navigate reads the departure pane on a second, independent
        // snapshot after locating the candidate. Re-evaluate its live labels
        // and position here. Never select from the initial candidate alone.
        var fresh = Sidebar(departure ?? desktop.Capture(window.Handle));
        if (fresh.PreviewToken != row.PreviewToken || fresh.UnreadCount != row.UnreadCount
            || fresh.ClockToken != row.ClockToken || fresh.JustNow != row.JustNow
            || fresh.ScreenX != row.ScreenX || fresh.ScreenY != row.ScreenY)
            throw new Guard("target_row_changed");
        var action = fresh.ActionTarget;
        if (action.Element == null || action.Element.get_accName(action.ChildId) != profile.Title)
            throw new Guard("target_row_changed");
        if (desktop.Window() != window) throw new Guard("window_changed");
        action.Element.accDoDefaultAction(action.ChildId);
    }

    internal TargetRow.Match Sidebar(MsaaSnapshot.View view) =>
        TargetRow.Find(view, (_, value) => Hash(value), profile.Title);

    private TargetRow.Match? VisiblePreview(MsaaSnapshot.View view)
    {
        try { return Sidebar(view); }
        catch (Guard) { return null; }
    }

    public Result Execute(Job job, bool inspect, Func<VisiblePane> select, out VisiblePane? receipt,
        VerifyChatSource verifySource)
    {
        receipt = null;
        if (!inspect && (!profile.Enabled || !profile.AllowReplies))
            return new("failed", "visible_chat_receive_only");
        if (job.Account != account || job.Contact != profile.Contact || job.Conversation != conversation
            || !ledger.HasSource(job) || job.Id <= 0 || string.IsNullOrWhiteSpace(job.Text) || job.Text.Length > 4096)
            return new("failed", "unbound_source");
        if (job.Text.Any(char.IsControl))
            return new("failed", "visible_reply_requires_single_line");
        var past = ledger.Lookup(job.Id);
        if (past != null && past.Job != job)
            return new("failed", "job_identity_mismatch");
        if (past?.Result is { } result)
            return result;
        bool armed = past != null;
        try
        {
            if (inspect && !armed)
                return Result.Retry("no_recorded_invoke");
            // Selection, history verification, composing and confirmation all run
            // in this one worker call. No polling pass can navigate in between.
            var (window, initial) = select();
            if (past != null)
                return Confirm(window, job, past.Anchor, out receipt, verifySource);
            // Selection already captured a verified current pane. Use it only
            // to find the initial editor. All focus, input and send boundaries
            // below explicitly capture fresh frames and recheck the history.
            if (desktop.Window() != window) throw new Guard("window_changed");
            var history = VerifiedHistory(initial, verifySource);
            var composer = desktop.Composer(uia, window, profile.Title, verified: initial);
            bool owned = ledger.OwnsDraft(job);
            if (!composer.IsBlank && !(composer.Text == job.Text && owned))
                throw new Guard("existing_draft");
            MsaaSnapshot.View Recheck()
            {
                if (desktop.Window() != window) throw new Guard("conversation_changed");
                var verified = desktop.Capture(window.Handle);
                if (!history.SequenceEqual(VerifiedHistory(verified, verifySource))) throw new Guard("conversation_changed");
                return verified;
            }
            if (composer.IsBlank)
            {
                // A stale accessibility cache can keep reporting an empty editor
                // after a successful write. A retry may read back, never retype.
                if (owned) throw new Guard("visible_draft_unconfirmed");
                try { composer.Enter(window, job.Text, Recheck, () => ledger.MarkDraft(job)); }
                catch (FocusLostBeforeInput)
                {
                    ledger.ReleaseUnwrittenDraft(job);
                    throw;
                }
            }
            else if (owned && !desktop.IsForeground(window))
            {
                // Resume an already-typed draft without injecting any keys.
                Recheck();
                desktop.RequestKeyboard(window, profile.Title);
                if (!desktop.IsForeground(window)) throw new Guard("visible_editor_not_focused");
            }
            var typed = Recheck();
            var actual = desktop.Composer(uia, window, profile.Title, composer, typed);
            Recheck();
            var send = actual.Prepare(window, composer, job.Text);
            var ids = history.Select(msg => msg.Fingerprint()).ToArray();
            var anchor = Wire.Encode(SavePoint(ids, null));
            ledger.Arm(job, anchor, visible: true);
            armed = true;
            send();
            return Confirm(window, job, anchor, out receipt, verifySource);
        }
        catch (Exception e)
        {
            string reason = e is Guard ? e.Message : "visible_action_unavailable";
            return armed ? Result.Unknown(reason) : Result.Retry(reason);
        }
    }

    private VisibleBubble[] VerifiedHistory(MsaaSnapshot.View snapshot,
        VerifyChatSource verifySource)
    {
        var checkpoint = ReadCheckpoint() ?? throw new Guard("visible_anchor_required");
        var history = Read(snapshot, profile.Title);
        var fingerprints = history.Select(msg => msg.Fingerprint()).ToArray();
        int from = Resume(checkpoint, fingerprints);
        if (from != history.Length)
            throw new Guard("visible_history_changed");
        verifySource(snapshot, fingerprints, from, Hash(history[^1].Text));
        return history;
    }

    private Result Confirm(Desktop.WindowInfo window, Job job, string anchor,
        out VisiblePane? receipt, VerifyChatSource verifySource)
    {
        receipt = null;
        var saved = anchor.StartsWith('[')
            ? new Checkpoint(JsonSerializer.Deserialize<string[]>(anchor, Wire.Json)
                ?? throw new Guard("invalid_visible_checkpoint"), null)
            : JsonSerializer.Deserialize<Checkpoint>(anchor, Wire.Json)
                ?? throw new Guard("invalid_visible_checkpoint");
        for (long start = Environment.TickCount64; Environment.TickCount64 - start < 2200;)
        {
            if (desktop.Window() != window)
                return Result.Unknown("window_changed");
            var view = desktop.Capture(window.Handle);
            var history = Read(view, profile.Title);
            var fingerprints = history.Select(msg => msg.Fingerprint()).ToArray();
            int from = Resume(saved, fingerprints);
            var matching = history.Skip(from).Where(msg => msg.Outgoing && msg.Text == job.Text).ToArray();
            if (matching.Length > 1)
                return Result.Unknown("ambiguous_receipt");
            if (matching is [var bubble])
            {
                verifySource(view, fingerprints, from, Hash(history[^1].Text));
                var outcome = ledger.Resolve(job, bubble.Failed
                    ? new("failed", "client_rejected")
                    : new("sent", NativeId: "visible-out-" + job.Id));
                if (outcome.State == "sent") receipt = new(window, view);
                return outcome;
            }
            Thread.Sleep(100);
        }
        return Result.Unknown("receipt_missing");
    }

    internal static int ResumeAfter(string[] saved, string[] visible, string[]? prior = null)
    {
        if (saved.Length is < 2 or > 32 || saved.Distinct().Count() < 2)
            throw new Guard("invalid_visible_checkpoint");
        int found = -1;
        int occurrences = 0;
        bool contextMatches = false;
        for (int i = 0; i + saved.Length <= visible.Length; i++)
        {
            if (!visible.AsSpan(i, saved.Length).SequenceEqual(saved))
                continue;
            occurrences++;
            int check = Math.Min(prior?.Length ?? 0, i);
            if (check > 0 && !visible.AsSpan(i - check, check).SequenceEqual(prior!.AsSpan(^check)))
                continue;
            if (found >= 0)
                throw new Guard("visible_history_ambiguous");
            found = i + saved.Length;
            contextMatches = check > 0;
        }
        if ((occurrences > 1 && !contextMatches) || (occurrences > 0 && found < 0))
            throw new Guard("visible_history_ambiguous");
        return found >= 0 ? found : throw new Guard("visible_history_gap");
    }

    private const int Group = 20, Graphic = 40, StaticText = 41;

    internal static string OpenTitle(MsaaSnapshot.View view)
    {
        if (view.Incomplete || view.Truncated)
            throw new Guard("incomplete_tree");
        var children = view.Nodes.ToLookup(node => node.ParentIndex ?? -1);
        var titles = new List<string>();
        foreach (var pane in view.Nodes.Where(node => node.Role == Group))
        {
            Node? label = null;
            if (children[pane.Index].ToArray() is not [{ Role: Group } header, { Role: Graphic }, { Role: Group } content]
                || !VisibleChatLayout.HeaderMatches(children, header, node => (label = node) != null)
                || label == null || children[content.Index].FirstOrDefault() is not { Role: Group } viewport
                || children[viewport.Index].ToArray() is not [{ Role: Group }])
                continue;
            string? title = label.Element?.get_accName(label.ChildId);
            if (string.IsNullOrWhiteSpace(title) || title.Length > 256 || title.Any(char.IsControl)
                || label.Identifiers.GetValueOrDefault("name") != Hash(title)
                || Bounds(label).IsEmpty || !Bounds(pane).Contains(Bounds(label)))
                throw new Guard("open_chat_unconfirmed");
            titles.Add(title);
        }
        return titles.ToArray() is [var only] ? only : throw new Guard("open_chat_unconfirmed");
    }

    internal static (Node Pane, Node Content, Node History) ChatArea(MsaaSnapshot.View view, string title,
        ILookup<int, Node> children)
    {
        if (view.Incomplete || view.Truncated)
            throw new Guard("incomplete_tree");
        var candidates = new List<(Node Pane, Node Content, Node History)>();
        foreach (var pane in view.Nodes.Where(node => node.Role == Group))
        {
            if (children[pane.Index].ToArray() is not [{ Role: Group } header, { Role: Graphic }, { Role: Group } content]
                || !VisibleChatLayout.HeaderMatches(children, header,
                    heading => heading.Identifiers.GetValueOrDefault("name") == Hash(title)))
                continue;
            if (children[content.Index].FirstOrDefault() is { Role: Group } viewport
                && children[viewport.Index].ToArray() is [{ Role: Group } history])
                candidates.Add((pane, content, history));
        }
        if (candidates.ToArray() is not [var chat])
            throw new Guard("open_chat_unconfirmed");
        return chat;
    }

    internal static VisibleBubble[] ReadForCheckpoint(MsaaSnapshot.View view, string title)
    {
        var messages = Read(view, title, out bool unsupported);
        if (messages.Length < 2)
            throw new Guard(unsupported ? "visible_history_layout_unconfirmed" : "visible_history_too_short");
        return messages;
    }

    internal static VisibleBubble[] Read(MsaaSnapshot.View view, string title) => Read(view, title, out _);

    private static VisibleBubble[] Read(MsaaSnapshot.View view, string title, out bool unsupported)
    {
        unsupported = false;
        var children = view.Nodes.ToLookup(node => node.ParentIndex ?? -1);
        var chat = ChatArea(view, title, children);
        // One header plus two matching text nodes warrants checking for
        // duplicate sidebar titles. A preview or a message can also contain
        // the title, so use the row parser before declaring a conflict.
        // Run on each read, including binding and the last pre-click check.
        string key = Hash(title);
        if (view.Nodes.Where(n => n.Role == StaticText
            && n.Identifiers.GetValueOrDefault("name") == key).Skip(2).Any())
        {
            try { _ = TargetRow.Find(view, (_, value) => Hash(value), title); }
            catch (Guard e) when (e.Message != "target_row_ambiguous") { }
        }
        var paneBounds = Bounds(chat.Pane);
        var newestFirst = new List<VisibleBubble>();
        var pending = new List<(string Text, Rectangle Bounds)>();
        Rectangle? newerText = null;
        foreach (var entry in children[chat.History.Index])
        {
            var row = VisibleChatLayout.MessageRow(children, entry);
            if (row.Role == StaticText || VisibleChatLayout.UnsupportedCard(children, row))
                continue;
            if (pending.Count == 0 && VisibleChatLayout.Withdrawal(children, row, title, paneBounds) is { } notice
                && (newerText == null || notice.Bottom <= newerText.Value.Top))
            {
                newerText = notice;
                continue;
            }
            if (VisibleChatLayout.ContinuationBody(children, row) is { } continuation)
            {
                string? continuationText = continuation.Element?.get_accName(continuation.ChildId);
                Rectangle continuationBounds = Bounds(continuation);
                if (string.IsNullOrWhiteSpace(continuationText) || continuationText.Length > 4096
                    || continuation.Identifiers.GetValueOrDefault("name") != Hash(continuationText)
                    || continuationBounds.IsEmpty || !paneBounds.Contains(continuationBounds)
                    || (newerText is Rectangle next && continuationBounds.Bottom > next.Top))
                    break;
                pending.Add((continuationText, continuationBounds));
                newerText = continuationBounds;
                continue;
            }
            var parts = children[row.Index].ToArray();
            if (row.Role != Group || parts.Length is < 2 or > 3 || parts.Any(part => part.Role != Group)
                || Leaves(parts[0], Graphic).ToArray() is not [var avatar]
                || Leaves(parts[1], StaticText).ToArray() is not [var body] || Leaves(parts[1], Graphic).Any())
            {
                unsupported = true;
                break;
            }
            string? text = body.Element?.get_accName(body.ChildId);
            if (string.IsNullOrWhiteSpace(text) || text.Length > 4096
                || body.Identifiers.GetValueOrDefault("name") != Hash(text))
                break;
            Rectangle textBounds = Bounds(body), avatarBounds = Bounds(avatar);
            int center = paneBounds.Left + paneBounds.Width / 2;
            if (textBounds.IsEmpty || avatarBounds.IsEmpty || !paneBounds.Contains(textBounds)
                || !paneBounds.Contains(avatarBounds) || (newerText is Rectangle newer && textBounds.Bottom > newer.Top))
                break;
            bool outgoing = avatarBounds.Left >= center && avatarBounds.Left >= textBounds.Right;
            bool incoming = avatarBounds.Right <= center && avatarBounds.Right <= textBounds.Left;
            if (!outgoing && !incoming)
                break;
            Rectangle previous = textBounds;
            bool adjacent = true;
            foreach (var item in pending.AsEnumerable().Reverse())
            {
                if (!VisibleChatLayout.AdjacentContinuation(previous, item.Bounds, outgoing))
                {
                    adjacent = false;
                    break;
                }
                previous = item.Bounds;
            }
            if (!adjacent)
                break;
            newestFirst.AddRange(pending.Select(item => new VisibleBubble(outgoing, item.Text)));
            pending.Clear();
            bool failed = outgoing && parts.Length == 3 && Leaves(parts[2], StaticText)
                .Any(node => node.Element?.get_accName(node.ChildId) is "发送失败" or "重试");
            newestFirst.Add(new(outgoing, text, failed));
            newerText = textBounds;
        }
        newestFirst.Reverse();
        return [.. newestFirst];

        IEnumerable<Node> Leaves(Node node, int role)
        {
            if (node.Role == role)
                yield return node;
            foreach (var child in children[node.Index])
                foreach (var leaf in Leaves(child, role))
                    yield return leaf;
        }
    }

    internal static Rectangle Bounds(Node node)
    {
        if (node.Element == null || node.State is not int state || (state & 0x18000) != 0)
            return Rectangle.Empty;
        node.Element.accLocation(out int x, out int y, out int w, out int h, node.ChildId);
        return w > 0 && h > 0 ? new(x, y, w, h) : Rectangle.Empty;
    }

    internal static string Hash(string value) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

}
