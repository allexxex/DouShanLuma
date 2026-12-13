using System.Drawing;
using System.Runtime.InteropServices;
using DouShanLuma.Agent;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

// Read-only observation of adjacent visible bubbles in the verified 1.1.36.0 layout.
internal static class ReplyCheck
{
    private const int Group = 20, Graphic = 40, StaticText = 41;

    private sealed record Observation(string Text, bool AnchorRead);
    private sealed record History(Node Pane, Node Timeline, ILookup<int, Node> Children);

    public static int Run(string title, string sentText)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(sentText))
            return 2;
        try
        {
            var key = new Comparison("douyinim");
            var first = Window();
            var observation = Observe(first, title, sentText, key);
            var second = Window();
            if (second.Handle != first.Handle || second.Pid != first.Pid
                || observation != Observe(second, title, sentText, key))
                throw new Guard("conversation_changed");
            Console.WriteLine(Wire.Encode(new { state = "observed", direction = "in", observation.Text, observation.AnchorRead }));
            return 0;
        }
        catch (Exception e) when (e is Guard or COMException)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = e is Guard ? e.Message : "accessibility_unavailable" }));
            return 1;
        }
    }

    private static Desktop.WindowInfo Window()
    {
        if (!Desktop.Available() || Desktop.Windows("douyinim") is not [var window]
            || Desktop.IsIconic(window.Handle) || window.Title.Contains("登录"))
            throw new Guard("chat_window_unavailable");
        if (window.Version != "1.1.36.0")
            throw new Guard("unsupported_version");
        if (!Desktop.IsOfficialClient(window))
            throw new Guard("unverified_client");
        return window;
    }

    public static int CheckBackground(string title, string preview)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(preview))
            return 2;
        try
        {
            var key = new Comparison("douyinim");
            var window = Window();
            var view = Capture(window, key);
            if (FindHistories(view, title, key).Count != 0)
                throw new Guard("target_already_open");
            var row = TargetRow.Find(view, key.Token, title);
            bool matched = row.PreviewToken == key.Token("msaa/name", preview);
            Console.WriteLine(Wire.Encode(new
            {
                state = matched ? "observed" : "waiting",
                row.UnreadCount,
                screenX = matched ? row.ScreenX : (int?)null,
                screenY = matched ? row.ScreenY : (int?)null,
            }));
            return matched ? 0 : 1;
        }
        catch (Exception e) when (e is Guard or COMException)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = Reason(e) }));
            return 1;
        }
    }

    public static int CheckPassive(string title)
    {
        try
        {
            var desktop = new VisibleDesktop();
            var window = desktop.Inspect();
            bool minimized = Desktop.IsIconic(window.Handle);
            var foreground = Desktop.GetForegroundWindow();
            var view = desktop.Capture(window.Handle);
            bool active = false, sidebar = false, history = false, preview = false;
            string? headerProblem = null, sidebarProblem = null, historyProblem = null;
            TargetRow.Match? row = null;
            try { active = VisibleChatDriver.OpenTitle(view) == title; }
            catch (Guard e) { headerProblem = e.Message; }
            try
            {
                row = TargetRow.Find(view, (_, s) => VisibleChatDriver.Hash(s), title);
                sidebar = true;
            }
            catch (Guard e) { sidebarProblem = e.Message; }
            if (active)
            {
                try
                {
                    var messages = VisibleChatDriver.ReadForCheckpoint(view, title);
                    _ = VisibleChatDriver.HistoryKey(messages.Select(m => m.Fingerprint()).ToArray());
                    history = true;
                    preview = row?.PreviewToken == VisibleChatDriver.Hash(messages[^1].Text);
                }
                catch (Guard e) { historyProblem = e.Message; }
            }
            if (window != desktop.Inspect() || minimized != Desktop.IsIconic(window.Handle))
                throw new Guard("window_changed");
            Console.WriteLine(Wire.Encode(new
            {
                state = "observed", version = window.Version, minimized, active, sidebar, history, preview,
                headerProblem, sidebarProblem, historyProblem,
                layout = sidebar ? null : RowShape(view,title),
                foregroundUnchanged = foreground == Desktop.GetForegroundWindow(),
                capturedUtc = DateTimeOffset.UtcNow
            }));
            return 0;
        }
        catch (Exception e)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = e is Guard ? e.Message : "accessibility_unavailable" }));
            return 1;
        }
    }

    // Only relative geometry and roles near a candidate title. No identifiers,
    // strings, counts of messages, or locations elsewhere in the application.
    private static object RowShape(MsaaSnapshot.View view,string title)
    {
        var children = view.Nodes.ToLookup(n => n.ParentIndex ?? -1);
        var matches = new List<object>();
        foreach (var name in view.Nodes.Where(n => n.Role == StaticText
            && n.Identifiers.GetValueOrDefault("name") == VisibleChatDriver.Hash(title)).Take(4))
        {
            if (name.ParentIndex is not int p || view.Nodes[p].ParentIndex is not int parent) continue;
            var siblings = children[parent].ToArray();
            int from = Array.FindIndex(siblings,n => n.Index==p);
            if (from<0) continue;
            if (siblings.Length<4)
            {
                var path = new List<object>();
                for(int depth=0, current=name.Index; depth<8; depth++)
                {
                    var n=view.Nodes[current];
                    path.Add(new { role=n.Role, state=n.State, children=children[current].Count() });
                    if (n.ParentIndex is not int next)break;
                    current=next;
                }
                matches.Add(new { path });
                continue;
            }
            var origin=Bounds(name);
            matches.Add(siblings.Skip(from).Take(5).Select(node=>new {
                roles = children[node.Index].Select(x=>x.Role).Take(5).ToArray(),
                texts = VisibleChatLayout.Leaves(children,node,StaticText).Take(4).Select(leaf=>{
                    var box=Bounds(leaf);
                    return new { dx=box.X-origin.X,dy=box.Y-origin.Y,width=box.Width,height=box.Height,
                        state=leaf.State };
                }).ToArray()
            }).ToArray());
        }
        return matches;
    }

    public static int CheckLatestIncoming(string title, string expectedText)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(expectedText))
            return 2;
        try
        {
            var key = new Comparison("douyinim");
            var window = Window();
            Verify();
            var current = Window();
            if (current.Handle != window.Handle || current.Pid != window.Pid)
                throw new Guard("conversation_changed");
            Verify();
            Console.WriteLine(Wire.Encode(new { state = "observed", direction = "in" }));
            return 0;

            void Verify()
            {
                var view = new MsaaSnapshot((_, value) => VisibleChatDriver.Hash(value), retainElements: true)
                    .Capture(window.Handle);
                var messages = VisibleChatDriver.Read(view, title);
                if (messages.LastOrDefault() is not { Outgoing: false } latest || latest.Text != expectedText)
                    throw new Guard("latest_text_unconfirmed");
            }
        }
        catch (Exception e) when (e is Guard or COMException)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = Reason(e) }));
            return 1;
        }
    }

    public static int CheckOutboundReply(string title, string incoming, string reply)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(incoming)
            || string.IsNullOrWhiteSpace(reply) || incoming == reply)
            return 2;
        try
        {
            var key = new Comparison("douyinim");
            var window = Window();
            var read = ObserveOutboundReply(window, key, title, incoming, reply);
            var current = Window();
            if (current.Handle != window.Handle || current.Pid != window.Pid
                || ObserveOutboundReply(current, key, title, incoming, reply) != read)
                throw new Guard("conversation_changed");
            Console.WriteLine(Wire.Encode(new { state = "observed", direction = "out", count = 1, read }));
            return 0;
        }
        catch (Exception e) when (e is Guard or COMException)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = Reason(e) }));
            return 1;
        }
    }

    private static bool ObserveOutboundReply(
        Desktop.WindowInfo window, Comparison key, string title, string incoming, string reply
    )
    {
        var history = FindHistory(Capture(window, key), title, key);
        var rows = history.Children[history.Timeline.Index].ToArray();
        var replyTag = key.Token("msaa/name", reply);
        var matches = rows.Select((row, index) => (row, index))
            .Where(pair => pair.row.Role == Group
                && Leaves(history.Children, pair.row, StaticText).Any(node => Named(node, replyTag)))
            .ToArray();
        if (matches is not [var match])
            throw new Guard("outbound_reply_ambiguous_or_missing");
        var sent = Bubble(history, match.row, key);
        int i = match.index + 1;
        while (i < rows.Length && rows[i].Role == StaticText)
            i++;
        if (i == rows.Length)
            throw new Guard("no_adjacent_incoming");
        var received = Bubble(history, rows[i], key);
        var incomingTag = key.Token("msaa/name", incoming);
        if (!Named(sent.Text, replyTag) || sent.Text.Element?.get_accName(sent.Text.ChildId) != reply
            || !Named(received.Text, incomingTag) || received.Text.Element?.get_accName(received.Text.ChildId) != incoming)
            throw new Guard("reply_text_unconfirmed");
        var pane = Bounds(history.Pane);
        var sentText = Bounds(sent.Text);
        var receivedText = Bounds(received.Text);
        var ownAvatar = Bounds(sent.Avatar);
        var peerAvatar = Bounds(received.Avatar);
        int middle = pane.Left + pane.Width / 2;
        if (!pane.Contains(sentText) || !pane.Contains(receivedText)
            || ownAvatar.Left < middle || ownAvatar.Left < sentText.Right
            || peerAvatar.Right > middle || peerAvatar.Right > receivedText.Left
            || sentText.Top < receivedText.Bottom)
            throw new Guard("bubble_direction_unconfirmed");
        return sent.Read;
    }

    private static string Reason(Exception e) => e is Guard ? e.Message : "accessibility_unavailable";

    // Only the verified chat's bottom toolbar. No labels, identifiers, values,
    // contents, or screen coordinates are included in this structural report.
    internal static int CheckEditorLayout(string title)
    {
        try
        {
            var key = new Comparison("douyinim");
            var window = Window();
            var history = FindHistory(Capture(window, key), title, key);
            var children = history.Children;
            var content = children[history.Pane.Index].Last();
            var toolbar = children[content.Index].Last();
            var rect = Bounds(toolbar);
            var result = new List<object>();
            Walk(toolbar, 0);
            Console.WriteLine(Wire.Encode(new { state = "observed", nodes = result }));
            return 0;

            void Walk(Node node, int depth)
            {
                if (result.Count >= 48 || depth > 9 || node.Element == null)
                    throw new Guard("unexpected_editor_layout");
                var element = node.Element;
                element.accLocation(out int x, out int y, out int w, out int h, node.ChildId);
                string? name = element.get_accName(node.ChildId);
                string? value = element.get_accValue(node.ChildId);
                string? action = element.get_accDefaultAction(node.ChildId);
                static string Kind(string? text) => text switch
                {
                    null => "missing", "" => "empty", "发送消息" => "prompt",
                    _ when string.IsNullOrWhiteSpace(text.Trim('\u200B')) => "blank",
                    _ => "other"
                };
                result.Add(new { depth, node.Role, node.State, dx = x - rect.X, dy = y - rect.Y, w, h,
                    name = Kind(name), value = Kind(value),
                    trimmed = Kind(value?.Trim('\r', '\n', '\u200B')), action = action is "click" or "press" or "单击" or "点击" });
                foreach (var child in children[node.Index]) Walk(child, depth + 1);
            }
        }
        catch (Exception e)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = e is Guard ? e.Message : "editor_unavailable" }));
            return 1;
        }
    }

    internal static Desktop.WindowInfo VerifyOpenChat(string title)
    {
        var key = new Comparison("douyinim");
        var window = Window();
        _ = Bounds(FindHistory(Capture(window, key), title, key).Pane);
        return window;
    }

    private static MsaaSnapshot.View Capture(Desktop.WindowInfo window, Comparison key)
    {
        var view = new MsaaSnapshot(key.Token, retainElements: true).Capture(window.Handle);
        if (view.Incomplete || view.Truncated)
            throw new Guard("incomplete_tree");
        return view;
    }

    private static bool Named(Node node, string tag) => node.Identifiers.GetValueOrDefault("name") == tag;

    private static IEnumerable<Node> Leaves(ILookup<int, Node> children, Node node, int role)
    {
        if (node.Role == role)
            yield return node;
        foreach (var child in children[node.Index])
            foreach (var match in Leaves(children, child, role))
                yield return match;
    }

    private static List<History> FindHistories(MsaaSnapshot.View view, string title, Comparison key)
    {
        var children = view.Nodes.ToLookup(n => n.ParentIndex ?? -1);

        // The pane contains a header, its toolbar graphic, then the conversation content.
        // Requiring the title in the header branch excludes identical sidebar names and previews.
        var scopes = new List<History>();
        var titleTag = key.Token("msaa/name", title);
        foreach (var pane in view.Nodes.Where(n => n.Role == Group))
        {
            if (children[pane.Index].ToArray() is not [var header, { Role: Graphic }, var content]
                || header.Role != Group || content.Role != Group)
                continue;
            if (!VisibleChatLayout.HeaderMatches(children, header, heading => Named(heading, titleTag)))
                continue;
            var viewport = children[content.Index].FirstOrDefault();
            if (viewport?.Role == Group && children[viewport.Index].ToArray() is [{ Role: Group } history])
                scopes.Add(new(pane, history, children));
        }
        return scopes;
    }

    private static History FindHistory(MsaaSnapshot.View view, string title, Comparison key) =>
        FindHistories(view, title, key).ToArray() is [var history] ? history : throw new Guard("open_chat_unconfirmed");

    private static (Node Text, Node Avatar, bool Read) Bubble(History history, Node row, Comparison key)
    {
        var children = history.Children;
        row = VisibleChatLayout.MessageRow(children, row);
        var parts = children[row.Index].ToArray();
        if (row.Role != Group || parts.Length is < 2 or > 3 || parts.Any(p => p.Role != Group)
            || Leaves(children, parts[0], Graphic).ToArray() is not [var avatar]
            || Leaves(children, parts[1], StaticText).ToArray() is not [var body]
            || Leaves(children, parts[1], Graphic).Any())
            throw new Guard("unsupported_bubble");
        bool read = parts.Length == 3 && Leaves(children, parts[2], StaticText).ToArray() is [var status]
            && Named(status, key.Token("msaa/name", "已读"));
        return (body, avatar, read);
    }

    private static Observation Observe(Desktop.WindowInfo window, string title, string sentText, Comparison key)
    {
        var history = FindHistory(Capture(window, key), title, key);
        var rows = history.Children[history.Timeline.Index].ToArray();
        var anchorTag = key.Token("msaa/name", sentText);
        var matchingRows = rows.Select((row, index) => (row, index))
            .Where(pair => pair.row.Role == Group && Leaves(history.Children, pair.row, StaticText).Any(n => Named(n, anchorTag)))
            .ToArray();
        if (matchingRows is not [var match])
            throw new Guard("outbound_anchor_ambiguous_or_missing");

        var anchor = Bubble(history, match.row, key);
        if (!Named(anchor.Text, anchorTag))
            throw new Guard("outbound_anchor_unconfirmed");
        // Direct static text between two message groups is a date/time separator.
        int i = match.index - 1;
        while (i >= 0 && rows[i].Role == StaticText)
            i--;
        if (i < 0)
            throw new Guard("no_adjacent_reply");
        var reply = Bubble(history, rows[i], key);
        Rectangle paneRect = Bounds(history.Pane), sent = Bounds(anchor.Text), received = Bounds(reply.Text);
        Rectangle ownAvatar = Bounds(anchor.Avatar), peerAvatar = Bounds(reply.Avatar);
        int middle = paneRect.Left + paneRect.Width / 2;
        if (!paneRect.Contains(sent) || !paneRect.Contains(received)
            || ownAvatar.Left < middle || ownAvatar.Left < sent.Right
            || peerAvatar.Right > middle || peerAvatar.Right > received.Left
            || received.Top < sent.Bottom)
            throw new Guard("bubble_direction_unconfirmed");
        string? text = reply.Text.Element?.get_accName(reply.Text.ChildId);
        if (string.IsNullOrWhiteSpace(text) || text.Length > 4096 || !Named(reply.Text, key.Token("msaa/name", text)))
            throw new Guard("reply_changed");
        return new(text, anchor.Read);
    }

    private static Rectangle Bounds(Node node)
    {
        if (node.Element is null || node.State is not int state || (state & 0x18000) != 0)
            throw new Guard("bubble_not_visible");
        node.Element.accLocation(out int x, out int y, out int w, out int h, node.ChildId);
        return w > 0 && h > 0 ? new(x, y, w, h) : throw new Guard("bounds_unavailable");
    }
}
