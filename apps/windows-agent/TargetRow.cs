using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

namespace DouShanLuma.Agent;

// Version-specific lookup of one visible sidebar row.
internal static class TargetRow
{
    private const int Group = 20, StaticText = 41;
    private const int UnavailableOrHidden = 0x20018001;

    internal sealed record Match(
        string PreviewToken,
        int? UnreadCount,
        int ScreenX,
        int ScreenY,
        Node ActionTarget,
        string? ClockToken,
        bool JustNow
    );

    public static Match Find(MsaaSnapshot.View view, Func<string, string, string> token, string title)
    {
        if (view.Truncated || view.Incomplete)
            throw new Guard("incomplete_tree");
        if (string.IsNullOrWhiteSpace(title))
            throw new Guard("invalid_target_title");

        var children = view.Nodes.ToLookup(node => node.ParentIndex ?? -1);
        var sidebars = new List<(Node Sidebar, Node Viewport)>();
        foreach (var outer in view.Nodes.Where(node => node.Role == Group))
        {
            var branches = children[outer.Index].ToArray();
            if (branches.Length == 0 || branches[0].Role != Group)
                continue;
            var sidebar = branches[0];
            var sideParts = children[sidebar.Index].ToArray();
            if (sideParts.Length != 4 || sideParts[2].Role != Group
                || children[sideParts[2].Index].ToArray() is not [{ Role: Group } scrolling]
                || children[scrolling.Index].ToArray() is not [{ Role: Group } viewport])
                continue;
            if (Bounds(sidebar) is not Rectangle left)
                continue;
            bool splitPane = branches.Length > 1 && branches[1].Role == Group
                && Bounds(branches[1]) is Rectangle right && left.Right <= right.Left + 4
                && left.Height >= right.Height / 2;
            // The fresh home screen may only have a placeholder where the active
            // chat would be. Require the same left-list hierarchy and its frame,
            // then still prove the exact title, timestamp and preview geometry.
            bool emptyPane = (branches.Length == 1 || (branches.Length == 2 && branches[1].Role == 40))
                && Bounds(outer) is Rectangle frame && frame.Contains(left)
                && left.Width * 2 <= frame.Width && left.Height * 4 >= frame.Height * 3
                && left.Left - frame.Left <= frame.Width / 6;
            if (!splitPane && !emptyPane) continue;
            sidebars.Add((sidebar, viewport));
        }
        if (sidebars.ToArray() is not [var scope] || Bounds(scope.Sidebar) is not Rectangle sidebarBounds)
            throw new Guard("sidebar_unconfirmed");

        // This provider exposes each title, timestamp and preview as sibling fragments.
        Node? TextFragment(Node fragment) => fragment.Role == Group
            && children[fragment.Index].ToArray() is [{ Role: StaticText } text] ? text : null;

        var fragments = children[scope.Viewport.Index].ToArray();
        var entries = fragments.Select((fragment, ordinal) => (Text: TextFragment(fragment), ordinal));
        string titleToken = token("msaa/name", title);
        var matchingNames = entries.Where(entry =>
            entry.Text?.Identifiers.GetValueOrDefault("name") == titleToken &&
            !IsPreview(entry.ordinal, entry.Text)
        ).ToArray();
        // A message whose entire body is the contact's nickname is not a second
        // contact. Exclude it only when the previous row's layout proves this.
        bool IsPreview(int ordinal, Node candidate)
        {
            if (ordinal < 2 || TextFragment(fragments[ordinal - 1]) is not { } previousTime)
                return false;
            var head = fragments[ordinal - 2];
            var previousName = TextFragment(head);
            // Some titles carry a level badge before their timestamp. The
            // preview below that group can itself be another contact's name.
            if (previousName == null && ordinal >= 3
                && VisibleChatLayout.Leaves(children, head, StaticText).ToArray() is [var level]
                && VisibleChatLayout.PositiveNumber(level))
                previousName = TextFragment(fragments[ordinal - 3]);
            if (previousName == null) return false;
            return Bounds(candidate) is Rectangle body && Bounds(previousTime) is Rectangle stamp
                && Bounds(previousName) is Rectangle heading && sidebarBounds.Contains(body)
                && sidebarBounds.Contains(stamp) && sidebarBounds.Contains(heading) && SameRow(heading, stamp, body);
        }
        if (matchingNames.Length == 0) throw new Guard("target_row_missing");
        if (matchingNames is not [{ Text: { } name, ordinal: var index }])
            throw new Guard("target_row_ambiguous");

        if (Bounds(name) is not Rectangle nameBounds)
            throw new Guard("target_row_unconfirmed");
        int timeIndex = index + 1;
        if (timeIndex < fragments.Length && TextFragment(fragments[timeIndex]) == null
            && VisibleChatLayout.Leaves(children, fragments[timeIndex], StaticText).ToArray() is [var badge]
            && VisibleChatLayout.PositiveNumber(badge) && Bounds(badge) is Rectangle badgeBounds
            && badgeBounds.Left >= nameBounds.Right
            && Math.Abs(CenterY(badgeBounds) - CenterY(nameBounds)) <= nameBounds.Height / 2)
            timeIndex++;
        if (timeIndex + 1 >= fragments.Length || TextFragment(fragments[timeIndex]) is not { } time
            || TextFragment(fragments[timeIndex + 1]) is not { } preview)
            throw new Guard("target_row_unconfirmed");
        if (Bounds(time) is not Rectangle timeBounds
            || Bounds(preview) is not Rectangle previewBounds || !sidebarBounds.Contains(nameBounds)
            || !sidebarBounds.Contains(timeBounds) || !sidebarBounds.Contains(previewBounds)
            || !SameRow(nameBounds, timeBounds, previewBounds))
            throw new Guard("target_row_unconfirmed");

        string? previewToken = preview.Identifiers.GetValueOrDefault("name");
        string? livePreview = preview.Element?.get_accName(preview.ChildId);
        if (name.Element?.get_accName(name.ChildId) != title || string.IsNullOrEmpty(livePreview)
            || previewToken != token("msaa/name", livePreview) || Bounds(name) != nameBounds)
            throw new Guard("target_row_changed");

        int? unread = ReadUnread(children, fragments, timeIndex + 2, previewBounds, sidebarBounds);
        var timeLabel = time.Element?.get_accName(time.ChildId);
        // Relative labels change without traffic; compare only fixed clock values
        // and a transition to the explicit "just now" indication.
        string? clock = timeLabel != null && TimeOnly.TryParseExact(timeLabel,
            ["H:mm", "HH:mm"], CultureInfo.InvariantCulture, DateTimeStyles.None, out _)
            ? token("msaa/name", timeLabel) : null;
        if (timeLabel == null || time.Identifiers.GetValueOrDefault("name") != token("msaa/name", timeLabel))
            throw new Guard("target_row_changed");
        return new(previewToken, unread, CenterX(nameBounds), CenterY(nameBounds), name, clock, timeLabel == "刚刚");
    }

    private static int CenterX(Rectangle rect) => rect.Left + rect.Width / 2;

    private static int CenterY(Rectangle rect) => rect.Top + rect.Height / 2;

    private static bool SameRow(Rectangle name, Rectangle time, Rectangle preview)
    {
        int lineHeight = Math.Max(name.Height, preview.Height);
        return Math.Abs(name.Left - preview.Left) <= lineHeight / 2
            && Math.Abs(CenterY(name) - CenterY(time)) <= lineHeight / 2
            && time.Left >= name.Right
            && preview.Top >= name.Bottom - lineHeight / 4
            && preview.Top <= name.Bottom + lineHeight;
    }

    private static int? ReadUnread(
        ILookup<int, Node> children,
        Node[] fragments,
        int badgeIndex,
        Rectangle preview,
        Rectangle sidebar
    )
    {
        if (badgeIndex >= fragments.Length)
            return null;
        var leaves = TextNodes(fragments[badgeIndex]).ToArray();
        if (leaves is not [var node] || Bounds(node) is not Rectangle badge
            || !sidebar.Contains(badge) || badge.Left < preview.Right
            || Math.Abs(CenterY(badge) - CenterY(preview)) > Math.Max(preview.Height, badge.Height))
            return null;
        string? label = node.Element?.get_accName(node.ChildId);
        return int.TryParse(label.AsSpan(), NumberStyles.None, CultureInfo.InvariantCulture, out int count)
            && count > 0 ? count : null;

        IEnumerable<Node> TextNodes(Node node)
        {
            if (node.Role == StaticText)
                yield return node;
            foreach (var child in children[node.Index])
                foreach (var text in TextNodes(child))
                    yield return text;
        }
    }

    private static Rectangle? Bounds(Node node)
    {
        if (node.Element is not { } element || node.State is not int state || (state & UnavailableOrHidden) != 0)
            return null;
        try
        {
            element.accLocation(out int x, out int y, out int width, out int height, node.ChildId);
            return width > 0 && height > 0 ? new Rectangle(x, y, width, height) : null;
        }
        catch (COMException)
        {
            return null;
        }
    }
}
