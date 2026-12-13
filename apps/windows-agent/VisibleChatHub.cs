using FlaUI.UIA3;

namespace DouShanLuma.Agent;

// All calls run on the Worker's MTA thread. Polling, binding and sending therefore
// cannot race one another while changing the official client's active conversation.
internal sealed class VisibleChatHub : IChatDriver
{
    private readonly string dir;
    private readonly UIA3Automation? uia;
    private readonly Ledger ledger;
    private readonly IVisibleDesktop desktop;
    private readonly VisibleVisits visits;
    private VisibleChatSettings settings = new([], "new");
    private VisibleChatDriver[] drivers = [];
    private string? configurationError;
    private int nextCandidate;
    private long switchAfter;
    private long deferOptionalUntil;
    private long slowBurstUntil;
    private string? firstSlowRecipient;
    private const int HintsBeforeQuietTurn = 6;
    private int consecutiveHints;
    private string? unboundPrefix;
    private long receiptAt;
    private bool previousSwitchWasStale;
    private string? open;
    private (string Conversation, string[] Transcript)? lastObserved;
    private readonly Dictionary<string, string[]> confirmedPanes = [];
    private sealed record Landing(Desktop.WindowInfo Window, string Conversation, long Until, long? Reply = null);
    private Landing? landing;
    private (Desktop.WindowInfo Window, string Title, long Job, long Until)? replyTurn;
    private readonly Dictionary<string, long> revisit = [];
    private Dictionary<string, int> priorRows = [];
    private Preview? pending;
    private sealed record Preview(
        string Proof, long Expires, Desktop.WindowInfo Window, string Title, string Anchor, string[] Fingerprints,
        string? RecoveryContact = null
    );

    public Status Status { get; private set; } = new("client_closed", null, "", "starting", false);
    private string? Account => drivers.Length == 0 ? null : "visible:" + drivers[0].Profile.Account;
    private bool CanSend => drivers.Any(d => d.Profile.Enabled && d.Profile.AllowReplies);

    public VisibleChatHub(string dir, UIA3Automation? uia, Ledger ledger, IVisibleDesktop desktop)
    {
        this.dir = dir;
        this.uia = uia;
        this.ledger = ledger;
        this.desktop = desktop;
        visits = new(ledger, desktop);
        try { Install(VisibleChatSettings.Load(dir)); }
        catch (Exception e) { configurationError = e is Guard ? e.Message : "invalid_visible_chat"; }
    }

    private void Install(VisibleChatSettings next)
    {
        settings = next;
        previousSwitchWasStale = false;
        replyTurn = null;
        deferOptionalUntil = slowBurstUntil = 0;
        firstSlowRecipient = null;
        consecutiveHints = 0;
        if (landing != null) landing = landing with { Reply = null };
        priorRows.Clear();
        visits.Configure(next.Chats);
        revisit.Clear();
        drivers = next.Chats.Select(p => drivers.FirstOrDefault(d => d.Profile == p)
            ?? new VisibleChatDriver(uia, p, ledger, desktop)).ToArray();
        foreach (var d in drivers)
            if (!confirmedPanes.ContainsKey(d.Profile.Conversation))
                confirmedPanes[d.Profile.Conversation] = d.SavedPane();
    }

    private void Report(string state, string version, string detail)
    {
        Status = new(state, Account, version, detail, CanSend,
            drivers.Select(d => d.Summary(open)).ToArray(), configurationError == null ? settings.Revision : null,
            settings.RestoreMinimized, settings.AuditBackground);
    }

    public bool Changed() => false;

    private static string? CurrentTitle(MsaaSnapshot.View view)
    {
        try { return VisibleChatDriver.OpenTitle(view); }
        catch (Guard e) when (e.Message == "open_chat_unconfirmed") { return null; }
    }

    private void VerifySource(VisibleChatDriver driver, MsaaSnapshot.View frame, string[] visible,
        int resumedAt, string token, bool includeIdentical)
    {
        if (unboundPrefix != null && driver.Sidebar(frame).PreviewToken != token)
            throw new PreviousTranscript();
        foreach (var other in drivers)
        {
            if (other == driver || !confirmedPanes.TryGetValue(other.Profile.Conversation, out var saved)
                || !CouldExtend(saved, visible, resumedAt, includeIdentical)) continue;
            // The history fits two contacts. Require the target's row to
            // agree and exclude the competitor, on both independent reads.
            // Missing/truncated rows and identical previews cannot do that.
            string? targetPreview = null, competingPreview = null;
            try
            {
                targetPreview = driver.Sidebar(frame).PreviewToken;
                competingPreview = other.Sidebar(frame).PreviewToken;
            }
            catch (Guard) { /* A partially rendered sidebar proves nothing. */ }
            if (targetPreview != null && targetPreview != token) throw new PreviousTranscript();
            if (targetPreview == null || competingPreview == null || competingPreview == token
                || !other.PreviewAdvanced(competingPreview))
                throw new Guard("visible_source_ambiguous");
        }
    }

    private MsaaSnapshot.View Observed(VisibleChatDriver driver, Desktop.WindowInfo window, MsaaSnapshot.View view)
    {
        var p = driver.Profile;
        bool OtherPane(string[] visible)
        {
            // The worker may restart after a header change but before the old
            // conversation disappears. Use every saved pane that could explain
            // the complete visible history or at least ten recent entries.
            foreach (var (key, other) in confirmedPanes)
            {
                if (key == p.Conversation || other.Length < Math.Min(10, visible.Length)) continue;
                int overlap = Math.Min(other.Length, visible.Length);
                if (other.AsSpan(^overlap).SequenceEqual(visible.AsSpan(^overlap))) return true;
            }
            return false;
        }
        // An unbound conversation can still be painted below a new title.
        // Retain only a digest from the existing accessibility tree. A match
        // is negative evidence, never proof that a different pane is safe.
        if (unboundPrefix != null && PaneDigest(view, p.Title) == unboundPrefix)
            throw new PreviousTranscript();
        var verified = driver.Observe(window, view, lastObserved is { } last && last.Conversation != p.Conversation
            ? last.Transcript : null, OtherPane,
            (frame, visible, from, token) => VerifySource(driver, frame, visible, from, token, false));
        unboundPrefix = null;
        lastObserved = (p.Conversation, driver.Transcript);
        confirmedPanes[p.Conversation] = driver.Transcript;
        open = p.Title;
        driver.Detail = p.AllowReplies ? "visible_chat_ready" : "visible_receive_only";
        revisit.Remove(p.Conversation);
        visits.Committed(p);
        if (landing is { } expected && expected.Window == window && expected.Conversation == p.Conversation)
        {
            driver.Switches++;
            // This selection finished in a later poll. Give the reply that
            // initiated it one turn before revisits or other jobs change panes.
            if (expected.Reply is long id && p.Enabled && p.AllowReplies && p.FollowBackground)
                replyTurn = (window, p.Title, id, desktop.Now + 2_500);
            landing = null;
        }
        return verified;
    }

    // Look for a confirmed tail followed by one or more new bubbles. Include
    // earlier visible context to distinguish equal last lines in separate chats.
    // Two rows are the shortest overlap accepted by the rolling cursor.
    private static bool CouldExtend(string[] saved, string[] visible, int resumedAt, bool includeIdentical)
    {
        if (saved.Length < 2) return false;
        int limit = includeIdentical ? visible.Length : visible.Length - 1;
        // The other person may have sent a burst, starting *before* the
        // selected chat's cursor. Compare all available overlapping context
        // even if a previously narrow window has just grown. Repeated words
        // alone cannot form an earlier checkpoint (see HistoryKey).
        for (int end = 2; end <= limit; end++)
        {
            if (visible[end - 1] != saved[^1]) continue;
            int count = Math.Min(end, saved.Length);
            if (!visible.AsSpan(end - count, count).SequenceEqual(saved.AsSpan(^count))) continue;
            if (end >= resumedAt) return true;
            for (int i = end - count; i < end - 1; i++)
                if (visible[i] != visible[end - 1]) return true;
        }
        return false;
    }

    // This is only a short scheduling preference. Recheck the actual window,
    // transcript, source, draft and focus in Execute, even for the same job.
    private long? WaitingReply(Desktop.WindowInfo window, string? title)
    {
        if (replyTurn is not { } turn) return null;
        if (turn.Window == window && turn.Title == title && desktop.Now < turn.Until) return turn.Job;
        replyTurn = null;
        return null;
    }

    private bool Changing(Desktop.WindowInfo window)
    {
        if (landing is { } expected && (expected.Window != window || desktop.Now >= expected.Until))
        {
            if (drivers.FirstOrDefault(d => d.Profile.Conversation == expected.Conversation) is { } target)
                visits.Unreachable(target.Profile);
            landing = null;
        }
        return landing != null;
    }

    // The client may clear the badge before either its title or message list has
    // finished rendering. Accept the switch only after reading the correct history.
    private static MsaaSnapshot.Prefix? PreviousRows(MsaaSnapshot.View view, string title)
    {
        // This optional hint is derived entirely from the in-memory tree.
        // An unsupported shape should only disable the shortcut.
        try
        {
            var children = view.Nodes.ToLookup(n => n.ParentIndex ?? -1);
            var pane = VisibleChatDriver.ChatArea(view, title, children);
            return MsaaSnapshot.DescribePrefix(view, pane.History, children);
        }
        catch (Guard) { return null; }
    }

    private static string? PaneDigest(MsaaSnapshot.View view, string? title)
    {
        if (title == null) return null;
        try
        {
            var children = view.Nodes.ToLookup(n => n.ParentIndex ?? -1);
            var pane = VisibleChatDriver.ChatArea(view, title, children);
            if (MsaaSnapshot.DescribePrefix(view, pane.History, children) is not { } labels) return null;
            // Two conversations can start with the same greeting. A different
            // tail lifts the veto only after the live row is checked as well.
            var last = children[pane.History.Index].Last();
            var tail = VisibleChatLayout.Leaves(children, last, 41).LastOrDefault()
                ?.Identifiers.GetValueOrDefault("name") ?? "";
            return VisibleChatDriver.Hash($"{labels.First.Length}:{labels.First}{labels.Second.Length}:{labels.Second}{tail}");
        }
        catch (Guard) { return null; }
    }

    private MsaaSnapshot.View Navigate(VisibleChatDriver target, Desktop.WindowInfo window, TargetRow.Match row,
        string? previousTitle, bool followUp)
    {
        if (Changing(window) || pending != null) throw new Guard("visible_switching_conversation");
        if (visits.Cooling(target.Profile)) throw new Guard("visible_switch_retry");
        var previous = drivers.FirstOrDefault(d => d.Profile.Enabled && d.Profile.Title == previousTitle);
        var before = desktop.Capture(window.Handle);
        if (CurrentTitle(before) != previousTitle) throw new Guard("conversation_changed");
        MsaaSnapshot.View? departure = before;
        if (previous != null)
        {
            // Also cover arrivals after the preceding poll but before a delayed
            // bot reply takes the window to a different contact.
            try { departure = Observed(previous, window, before); }
            catch (Guard e) { previous.Detail = e.Message; departure = null; }
        }
        if (previous == null) unboundPrefix = PaneDigest(before, previousTitle) ?? unboundPrefix ?? "";
        try { target.Switch(window, row, departure); }
        catch (Guard g) when (g.Message is "target_row_changed" or "window_changed") { throw; }
        catch
        {
            visits.Unreachable(target.Profile);
            throw;
        }
        long now = desktop.Now;
        long started = Environment.TickCount64;
        landing = new(window, target.Profile.Conversation, now + 3200);
        switchAfter = now + 750;
        if (previous != null && previous.Profile.FollowBackground && previous.Bound)
        {
            if (!followUp) revisit[previous.Profile.Conversation] = now + 1300;
            if (previous.Detail is "visible_chat_ready" or "visible_receive_only")
                previous.Detail = "visible_waiting_for_conversation";
        }
        if (followUp)
        {
            revisit.Remove(target.Profile.Conversation);
            slowBurstUntil = 0;
            firstSlowRecipient = null;
        }
        open = null;
        target.Detail = "visible_switching_conversation";
        Guard? last = null;
        // A slow accessibility provider can spend the entire normal wait
        // returning the previous transcript. Allow a few more observations in
        // the same selection only for that specific transient mismatch. Every
        // accepted frame must pass full window, title and checkpoint checks.
        // Five stale frames at a busy Windows provider can consume the
        // ordinary 4.8 s allowance before the first fresh one is sampled.
        // Reserve a sixth observation, but only while the preceding frame
        // positively matched a transient pane and the hard limit permits it.
        const int slowLimit = 6_250;
        int samples = 0;
        bool waitingForPane;
        long elapsed = 0;
        // When the previous selection lagged, the freshly rechecked
        // departure frame can already identify a stale first paint. Only
        // keep the boolean across switches. Labels and paths come from
        // this departure and cannot authorize any action or advance a cursor.
        MsaaSnapshot.Prefix? previousRows = previousSwitchWasStale && previous != null && departure != null
            ? PreviousRows(departure, previous.Profile.Title) : null;
        previousSwitchWasStale = false;
        do
        {
            if (desktop.Window() != window) throw new Guard("window_changed");
            samples++;
            waitingForPane = false;
            long sampleStarted = Environment.TickCount64;
            MsaaSnapshot.View? current = null;
            try
            {
                // Only skip work when the same two labels are still present.
                // Identical text can delay a check but cannot validate a pane.
                // Always request a full view by the sixth observation.
                var hint = samples < 6 && elapsed < 3_500 ? previousRows : null;
                current = desktop.CaptureSelection(window.Handle, hint);
                if (current == null)
                {
                    if (hint == null) throw new Guard("incomplete_tree");
                    previousSwitchWasStale = true;
                    waitingForPane = true;
                }
                else
                {
                    previousRows = null;
                    var title = CurrentTitle(current);
                    if (title == target.Profile.Title) return Observed(target, window, current);
                    // A busy accessibility provider can still show the entire
                    // departure chat for four slow reads. Wait for one more
                    // sample on that known title, never on an unrelated chat.
                    if (samples < 5 && previous != null && departure != null && title == previous.Profile.Title)
                    {
                        waitingForPane = true;
                        previousSwitchWasStale = true;
                        previousRows = PreviousRows(current, previous.Profile.Title);
                    }
                }
            }
            catch (Guard e) when (e.Message is "incomplete_tree" or "open_chat_unconfirmed"
                or "visible_history_too_short" or "visible_history_layout_unconfirmed"
                or "visible_history_gap" or "visible_history_ambiguous"
                or "conversation_changed" or "visible_history_changed")
            {
                last = e;
                waitingForPane = e.Message == "visible_history_changed";
                if (e is PreviousTranscript) previousSwitchWasStale = true;
                previousRows = e is PreviousTranscript && current != null && samples < 5
                    ? PreviousRows(current, target.Profile.Title) : null;
            }
            // Slow COM calls already space out reads. Avoid adding 65 ms
            // after every slow frame, while still pacing a fast provider.
            int pause = (int)Math.Max(0, 65 - (Environment.TickCount64 - sampleStarted));
            if (pause > 0) Thread.Sleep(pause);
            elapsed = Environment.TickCount64 - started;
        } while (elapsed < 1_250 || (waitingForPane &&
            (elapsed < 2_500 || (samples < 8 && elapsed < 4_800)
                || (samples < 6 && elapsed < slowLimit))));
        // A slow snapshot may also have consumed the original 3.2 s landing
        // deadline. Reserve one more poll, bounded from the original selection.
        // Never renew this grace period when a later poll fails to verify it.
        if (waitingForPane && landing is { } inFlight)
            landing = inFlight with { Until = Math.Max(inFlight.Until, now + Math.Min(slowLimit + 1_000, elapsed + 1_000)) };
        throw last ?? new Guard("visible_switching_conversation");
    }

    // Never act on a minimized snapshot. Some 1.1.36.0 windows still expose
    // the entire selected conversation even when the sidebar is unavailable.
    // Keep collecting verified text but hold replies until a normal window
    // can be checked, independently of the opt-in to restore the window.
    private void ObserveMinimized(Desktop.WindowInfo window)
    {
        var view = desktop.Capture(window.Handle);
        if (desktop.MinimizedWindow() != window) throw new Guard("window_changed");
        var title = open = CurrentTitle(view);
        priorRows.Clear();
        bool reading = false;
        foreach (var d in drivers.Where(d => d.Profile.Enabled))
        {
            d.Detail = "visible_window_minimized";
            if (!d.Bound) continue;
            try
            {
                if (d.Profile.Title == title)
                {
                    Observed(d, window, view);
                    d.Detail = "visible_minimized_reading";
                    reading = true;
                }
                else if (d.Profile.FollowBackground && d.Background(view) != null)
                    visits.Signal(d.Profile);
            }
            catch (Guard e) { d.Detail = e.Message; }
        }
        Report("degraded", window.Version, reading ? "visible_minimized_reading" : "visible_window_minimized");
        Status = Status with { CanSend = false };
    }

    // Real hints bypass this gate. When the provider is slow, a speculative
    // switch can cost as much as a complete reply. Protect consecutive replies
    // until the first 1 s break, with a fixed deadline that cannot slide on
    // each send. On ordinary desktops the existing 8 s fairness rule applies.
    private bool OptionalDue(long due)
    {
        var now = desktop.Now;
        return now >= due && (now >= deferOptionalUntil ||
            (now - due >= 8_000 && now >= slowBurstUntil));
    }

    // An observed receipt already included an independent read of the
    // open conversation. Give a queued reply at most one Core tick plus
    // scheduling margin before scanning again. A busy queue cannot extend
    // this beyond eight seconds from the previous scan.
    internal long NextPoll(long scheduled, long lastScan) =>
        receiptAt > lastScan ? Math.Max(scheduled, Math.Min(lastScan + 8_000, receiptAt + 350)) : scheduled;

    public void Poll()
    {
        receiptAt = 0;
        if (pending != null && Environment.TickCount64 >= pending.Expires) pending = null;
        string version = "";
        try
        {
            if (configurationError != null)
            {
                Report("degraded", "", configurationError);
                return;
            }
            Desktop.WindowInfo window;
            try
            {
                window = desktop.Window(settings.RestoreMinimized && pending == null
                    && drivers.Any(d => d.Profile.Enabled));
            }
            catch (WindowGuard e) when (e.Message == "visible_window_minimized" && pending == null)
            {
                if (desktop.MinimizedWindow() is not { } passive) throw;
                ObserveMinimized(passive);
                return;
            }
            version = window.Version;
            if (drivers.Length == 0)
            {
                Report("profile_required", version, "profile_missing");
                return;
            }
            if (!drivers.Any(d => d.Profile.Enabled))
            {
                Report("degraded", version, "visible_all_paused");
                return;
            }
            var view = desktop.Capture(window.Handle);
            var title = open = CurrentTitle(view);
            Changing(window);
            bool switching = false;
            int chosen = -1;
            int follow = -1;
            int audit = -1;
            long dueAudit = long.MaxValue;
            TargetRow.Match? auditRow = null;
            TargetRow.Match? followRow = null;
            TargetRow.Match? target = null;
            string? issue = null;
            var positions = new Dictionary<string, int>();
            var quiet = new List<(int Index, TargetRow.Match Row)>();
            // Commit the current chat before navigating. Failed sessions retain their
            // cursor and do not prevent other verified sessions from making progress.
            foreach (var d in drivers.Where(d => d.Profile.Enabled && d.Profile.Title == title))
            {
                try
                {
                    Observed(d, window, view);
                    if (d.RowY is int y) positions[d.Profile.Conversation] = y;
                }
                catch (Exception e)
                {
                    d.Detail = e is Guard ? e.Message : "visible_history_unavailable";
                    issue = d.Detail;
                }
            }
            for (int offset = 0; offset < drivers.Length; offset++)
            {
                int index = (nextCandidate + offset) % drivers.Length;
                var d = drivers[index];
                if (!d.Profile.Enabled || d.Profile.Title == title)
                    continue;
                try
                {
                    var row = d.Background(view, out var candidate);
                    positions[d.Profile.Conversation] = candidate.ScreenY;
                    d.Detail = "visible_waiting_for_conversation";
                    if (row != null) visits.Signal(d.Profile);
                    if (visits.Cooling(d.Profile))
                    {
                        d.Detail = "visible_switch_retry";
                        issue ??= d.Detail;
                        continue;
                    }
                    if (visits.Pending(d.Profile))
                    {
                        if (chosen < 0)
                        {
                            chosen = index;
                            target = candidate;
                        }
                    }
                    else
                    {
                        quiet.Add((index, candidate));
                        if (follow < 0 && revisit.TryGetValue(d.Profile.Conversation, out var due)
                            && OptionalDue(due))
                        {
                            followRow = candidate;
                            follow = index;
                        }
                        long check = visits.AuditDue(d.Profile);
                        if (check < dueAudit && OptionalDue(check))
                        {
                            dueAudit = check;
                            audit = index;
                            auditRow = candidate;
                        }
                    }
                }
                catch (Exception e)
                {
                    d.Detail = e is Guard ? e.Message : "sidebar_unconfirmed";
                    issue ??= d.Detail;
                }
            }
            // A repeated body can lack both a badge and a new timestamp. Require
            // two known rows to actually exchange order so moving the window or
            // scrolling the sidebar together cannot count as a new message.
            foreach (var (index, row) in quiet)
            {
                var key = drivers[index].Profile.Conversation;
                if (priorRows.TryGetValue(key, out int previousY) && positions.Any(other =>
                    other.Value > row.ScreenY && priorRows.TryGetValue(other.Key, out int y) && y < previousY))
                    visits.Signal(drivers[index].Profile);
                if (chosen < 0 && visits.Pending(drivers[index].Profile))
                {
                    chosen = index;
                    target = row;
                }
            }
            priorRows = positions;
            bool followUp = target == null && followRow != null;
            if (followUp) { chosen = follow; target = followRow; }
            // Continuous traffic between two senders must not starve a third
            // whose new line did not change its preview, badge or timestamp.
            // A quiet turn never clears an outstanding hint or moves its cursor.
            bool silent = (target == null || consecutiveHints >= HintsBeforeQuietTurn)
                && auditRow != null && settings.AuditBackground
                && drivers.Count(d => d.Profile is { Enabled: true, FollowBackground: true }) >= 2
                && visits.MayAudit;
            if (silent) { chosen = audit; target = auditRow; followUp = true; }
            // Keep observing all rows, including new badge hints, while the
            // owner returns from the durable queue. Do not clear other visits.
            var waiting = WaitingReply(window, title);
            if (target != null && waiting == null && desktop.Now >= switchAfter && pending == null && !Changing(window))
            {
                var d = drivers[chosen];
                if (!silent) nextCandidate = (chosen + 1) % drivers.Length;
                switchAfter = desktop.Now + 750;
                if (silent)
                {
                    visits.AuditStarted(d.Profile);
                    consecutiveHints = 0;
                }
                // Optional revisits after direct replies also take desktop
                // time. Count them so they cannot starve an overdue sender.
                else
                    consecutiveHints = Math.Min(HintsBeforeQuietTurn, consecutiveHints + 1);
                try
                {
                    Navigate(d, window, target, title, followUp);
                }
                catch (Exception e)
                {
                    d.Detail = e is Guard ? e.Message : "target_row_changed";
                    if (d.Detail == "visible_switching_conversation") switching = true;
                    else issue ??= d.Detail;
                }
            }
            var active = drivers.Where(d => d.Profile.Enabled).ToArray();
            bool ready = active.Any(d => d.Detail is "visible_chat_ready" or "visible_receive_only"
                or "visible_waiting_for_conversation" or "visible_switching_conversation");
            string detail = switching ? "visible_switching_conversation"
                : issue != null && ready ? "visible_partial"
                : issue ?? (active.Length == 1 ? active[0].Detail : "visible_multi_ready");
            Report(ready ? "ready" : "degraded", version, detail);
        }
        catch (Exception e)
        {
            string reason = e is Guard ? e.Message : "visible_history_unavailable";
            string state = reason switch
            {
                "client_absent" => "client_closed",
                "login_window" => "login_required",
                "desktop_inactive" => "desktop_unavailable",
                "visible_version_unsupported" => "profile_required",
                _ => "degraded",
            };
            open = null;
            previousSwitchWasStale = false;
            priorRows.Clear();
            foreach (var driver in drivers) driver.Detail = reason;
            Report(state, e is WindowGuard g ? g.Version : version, reason);
        }
    }

    public Result Execute(Job job, bool inspect)
    {
        var driver = drivers.SingleOrDefault(d => d.Profile.Contact == job.Contact
            && d.Profile.Conversation == job.Conversation && job.Account == Account);
        if (driver == null) return inspect ? Result.Unknown("unbound_source") : new("failed", "unbound_source");
        VisiblePane Select()
        {
            if (pending != null && Environment.TickCount64 >= pending.Expires) pending = null;
            if (pending != null) throw new Guard("visible_binding_in_progress");
            if (!driver.Profile.Enabled) throw new Guard("visible_paused");
            var window = desktop.Window(settings.RestoreMinimized);
            var view = desktop.Capture(window.Handle);
            var title = open = CurrentTitle(view);
            if (WaitingReply(window, title) is long owner && job.Id != owner)
                throw new Guard("visible_switching_conversation");
            if (Changing(window) && landing?.Conversation != driver.Profile.Conversation)
                throw new Guard("visible_switching_conversation");
            if (title == driver.Profile.Title)
            {
                if (!inspect || lastObserved?.Conversation != driver.Profile.Conversation)
                    view = Observed(driver, window, view);
            }
            else
            {
                if (!driver.Profile.FollowBackground) throw new Guard("visible_open_to_resume");
                // A verified reply owns this worker call. The background polling
                // cooldown must not make a valid outgoing job lose its attempts.
                view = Navigate(driver, window, driver.Sidebar(view), title, false);
            }
            return new(window, view);
        }
        long began = desktop.Now;
        var result = driver.Execute(job, inspect, Select, out var receipt,
            (frame, visible, from, token) => VerifySource(driver, frame, visible, from, token, true));
        if (replyTurn?.Job == job.Id) replyTurn = null;
        if (!inspect && result.State == "retry" && landing is { Reply: null } expected
            && expected.Conversation == job.Conversation && result.Reason is
                "visible_history_changed" or "visible_switching_conversation" or "conversation_changed")
            landing = expected with { Reply = job.Id };
        if (result.State == "sent" && driver.Profile.Enabled)
        {
            // Commit the sent bubble before another conversation can win a
            // background poll. A read failure here can never undo a receipt.
            try
            {
                var window = desktop.Window();
                // Confirm read this exact frame after clicking. Observe still
                // compares a second, independent history before moving the cursor.
                var view = receipt is { } seen && seen.Window == window
                    ? seen.View : desktop.Capture(window.Handle);
                open = CurrentTitle(view);
                if (open == driver.Profile.Title)
                {
                    Observed(driver, window, view);
                    if (receipt?.Window == window) receiptAt = Environment.TickCount64;
                }
            }
            catch (Exception) { }
            long finished = desktop.Now;
            if (began >= deferOptionalUntil)
            {
                slowBurstUntil = 0;
                firstSlowRecipient = null;
            }
            if (slowBurstUntil == 0 && finished - began >= 1_500)
            {
                firstSlowRecipient = job.Conversation;
                slowBurstUntil = began + 30_000;
            }
            else if (began < slowBurstUntil && firstSlowRecipient != null && firstSlowRecipient != job.Conversation)
            {
                // Distinct recipients also pay for changing panes. Allow one
                // extra slow selection for the entire burst, never per sender.
                // An actual new hint still wins and a 1 s break releases it.
                slowBurstUntil += 10_000;
                firstSlowRecipient = null;
            }
            deferOptionalUntil = finished + 1_000;
        }
        Report(Status.State, Status.Version, Status.Detail);
        return result;
    }

    private (Preview Preview, MsaaSnapshot.View View) InspectCurrent(string? recoveryContact = null)
    {
        var window = desktop.Window();
        var view = desktop.Capture(window.Handle);
        string title = VisibleChatDriver.OpenTitle(view);
        var messages = VisibleChatDriver.ReadForCheckpoint(view, title);
        var fingerprints = messages.Select(m => m.Fingerprint()).ToArray();
        _ = VisibleChatDriver.HistoryKey(fingerprints);
        var unique = messages.Where(m => m.Outgoing).GroupBy(m => m.Text)
            .Where(g => g.Count() == 1 && !g.Single().Failed).Select(g => g.Key).ToHashSet();
        var anchor = messages.LastOrDefault(m => m.Outgoing && unique.Contains(m.Text))?.Text
            ?? (recoveryContact != null ? "" : throw new Guard("visible_anchor_required"));
        if (window != desktop.Window())
            throw new Guard("window_changed");
        var check = desktop.Capture(window.Handle);
        if (VisibleChatDriver.OpenTitle(check) != title
            || !messages.SequenceEqual(VisibleChatDriver.Read(check, title)))
            throw new Guard("conversation_changed");
        return (new(Guid.NewGuid().ToString("N"), Environment.TickCount64 + 120000,
            window, title, anchor, fingerprints, recoveryContact), check);
    }

    public ChatReply Configure(ChatCommand command)
    {
        try
        {
            if (configurationError != null) return new(false, configurationError);
            if (command.Operation == "cancel")
            {
                if (command.Proof == pending?.Proof) pending = null;
                return new(true);
            }
            if (command.Operation == "detect")
            {
                pending = null;
                var detection = InspectCurrent().Preview;
                if (drivers.Any(d => d.Profile.Title.Equals(detection.Title, StringComparison.OrdinalIgnoreCase)))
                    throw new Guard("duplicate_chat_title");
                pending = detection;
                return new(true, Proof: detection.Proof, Title: detection.Title, Count: detection.Fingerprints.Length);
            }
            if (command.Revision != settings.Revision)
                throw new Guard("chat_settings_changed");
            if (command.Operation == "options" && command.RestoreMinimized is bool restore && drivers.Length > 0)
            {
                Install((settings with { RestoreMinimized = restore,
                    AuditBackground = command.AuditBackground ?? settings.AuditBackground }).Save(dir, settings.Chats));
                Poll();
                return new(true);
            }
            var contact = command.Contact?.Trim();
            if (string.IsNullOrWhiteSpace(contact) || contact.Length > 220)
                throw new Guard("invalid_visible_chat");
            if (command.Operation is "recover" or "rebase")
            {
                var driver = drivers.SingleOrDefault(d => d.Profile.Contact == contact)
                    ?? throw new Guard("contact_not_found");
                var identified = pending;
                var commit = command.Operation == "rebase";
                if (commit && (identified == null || identified.RecoveryContact != contact
                    || identified.Expires <= Environment.TickCount64 || command.Proof != identified.Proof))
                    throw new Guard("visible_preview_expired");
                pending = null;
                var (fresh, view) = InspectCurrent(contact);
                if (fresh.Title != driver.Profile.Title || (commit && (fresh.Window != identified!.Window
                    || !fresh.Fingerprints.SequenceEqual(identified.Fingerprints))))
                    throw new Guard("conversation_changed");
                driver.Recover(view, fresh.Fingerprints, commit);
                if (!commit)
                {
                    pending = fresh;
                    return new(true, Proof: fresh.Proof, Title: fresh.Title, Count: fresh.Fingerprints.Length);
                }
            }
            else if (command.Operation == "add")
            {
                var identified = pending;
                if (identified == null || identified.RecoveryContact != null ||
                    identified.Expires <= Environment.TickCount64 || command.Proof != identified.Proof)
                    throw new Guard("visible_preview_expired");
                pending = null;
                var (fresh, view) = InspectCurrent();
                if (fresh.Window != identified.Window || fresh.Title != identified.Title
                    || fresh.Anchor != identified.Anchor || !fresh.Fingerprints.SequenceEqual(identified.Fingerprints))
                    throw new Guard("conversation_changed");
                var account = command.Account?.Trim();
                if (string.IsNullOrWhiteSpace(account)) throw new Guard("invalid_visible_chat");
                var profile = new VisibleChatProfile(account, contact, fresh.Title, fresh.Anchor,
                    command.FollowBackground ?? true, command.AllowReplies ?? false);
                if (command.ExpectedConversation != null && command.ExpectedConversation != profile.Conversation)
                    throw new Guard("conversation_mismatch");
                var next = settings.Save(dir, [.. settings.Chats, profile]);
                Install(next);
                // Establish only this chat's baseline. If a prior checkpoint exists,
                // Observe must prove continuity instead of discarding its history.
                try { drivers[^1].Observe(fresh.Window, view); }
                catch (Guard e) { drivers[^1].Detail = e.Message; }
            }
            else if (command.Operation == "update")
            {
                int i = Array.FindIndex(settings.Chats, p => p.Contact == contact);
                if (i < 0) throw new Guard("contact_not_found");
                var next = settings.Chats.ToArray();
                next[i] = next[i] with
                {
                    FollowBackground = command.FollowBackground ?? next[i].FollowBackground,
                    AllowReplies = command.AllowReplies ?? next[i].AllowReplies,
                    Enabled = command.Enabled ?? next[i].Enabled,
                };
                Install(settings.Save(dir, next));
            }
            else throw new Guard("invalid_chat_command");
            Poll();
            return new(true);
        }
        catch (Exception e)
        {
            return new(false, e is Guard ? e.Message : "visible_configuration_failed");
        }
    }
}
