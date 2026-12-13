using System.Globalization;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

namespace DouShanLuma.Agent;

internal static class VisibleChatLayout
{
    public static bool HeaderMatches(ILookup<int, Node> children, Node header, Func<Node, bool> matchesTitle)
    {
        if (children[header.Index].ToArray() is not [{ Role: 20 } content]
            || children[content.Index].ToArray() is not [{ Role: 20 } avatar, { Role: 20 } title, { Role: 20 } badge]
            || Leaves(children, avatar, 40).Count() != 1
            || Leaves(children, title, 41).ToArray() is not [var label] || !matchesTitle(label))
            return false;
        var labels = Leaves(children, badge, 41).ToArray();
        return labels.Length == 0 || (labels is [var level] && PositiveNumber(level));
    }

    public static bool PositiveNumber(Node node) =>
        int.TryParse(node.Element?.get_accName(node.ChildId), NumberStyles.None, CultureInfo.InvariantCulture,
            out int number) && number > 0;

    // 1.1.36.0 exposes a withdrawal as a single centered label inside a
    // wide group, not a normal text bubble. Verify the live label as well as
    // the captured name so a stale or unrelated row still stops the read.
    public static System.Drawing.Rectangle? Withdrawal(ILookup<int, Node> children, Node row,
        string title, System.Drawing.Rectangle pane)
    {
        if (row.Role != 20 || children[row.Index].ToArray() is not [{ Role: 41 } label]
            || children[label.Index].Any())
            return null;
        string expected = $"\"{title}\" 撤回了一条消息";
        if (label.Identifiers.GetValueOrDefault("name") != VisibleChatDriver.Hash(expected)
            || label.Element?.get_accName(label.ChildId) != expected)
            return null;
        var group = VisibleChatDriver.Bounds(row);
        var text = VisibleChatDriver.Bounds(label);
        // DPI rounding can lift the text one pixel above the group. The
        // scrollbar also shifts the whole group slightly left of pane center.
        if (group.IsEmpty || text.IsEmpty || !pane.Contains(group) || !pane.Contains(text)
            || group.Width < pane.Width * 3 / 4 || text.Width > group.Width
            || Math.Abs(group.Left + group.Right - pane.Left - pane.Right) > pane.Width / 12
            || Math.Abs(text.Left + text.Right - group.Left - group.Right) > 4
            || Math.Abs(group.Top - text.Top) > 2 || Math.Abs(group.Bottom - text.Bottom) > 2)
            return null;
        return text;
    }

    public static bool UnsupportedCard(ILookup<int, Node> children, Node row)
    {
        var parts = children[row.Index].ToArray();
        if (row.Role != 20 || parts.Length is < 1 or > 2 || parts.Any(part => part.Role != 20)
            || Leaves(children, parts[0], 40).Any()
            || Leaves(children, parts[0], 41).ToArray() is not [var title, var hint]
            || title.Element?.get_accName(title.ChildId) != "暂不支持该消息类型展示"
            || hint.Element?.get_accName(hint.ChildId) != "请到抖音手机端查看")
            return false;
        // The client adds a separate avatar/read-status branch after this card is read.
        // Validate that metadata branch rather than letting it interrupt the text checkpoint.
        return parts.Length == 1
            || (children[parts[1].Index].ToArray() is [{ Role: 40 }, { Role: 41 } status]
                && status.Element?.get_accName(status.ChildId) == "已读");
    }

    // In 1.1.36.0 a re-opened private chat can insert one more group
    // around each message. Never flatten arbitrary descendants. Admit that
    // wrapper only for a known card, continuation or avatar + text layout.
    // All normal coordinate, content, direction and receipt checks still run.
    public static Node MessageRow(ILookup<int, Node> children, Node entry)
    {
        if (entry.Role != 20 || children[entry.Index].ToArray() is not [{ Role: 20 } row])
            return entry;
        var parts = children[row.Index].ToArray();
        if (parts.Length == 1 && ContinuationBody(children, row) != null)
            return row;
        if (parts.Length is 2 or 3 && parts.All(part => part.Role == 20)
            && children[parts[0].Index].ToArray() is [{ Role: 20 } avatar]
            && children[avatar.Index].ToArray() is [{ Role: 34 } item]
            && children[item.Index].ToArray() is [{ Role: 40 }]
            && TextBranch(children, parts[1], 5) != null)
            return row;
        return UnsupportedCard(children, row) ? row : entry;
    }

    public static Node? ContinuationBody(ILookup<int, Node> children, Node row)
    {
        // Consecutive messages from the same sender omit the avatar branch. The
        // remaining body is the same five-wrapper text branch as a normal bubble.
        return TextBranch(children, row, 6);
    }

    private static Node? TextBranch(ILookup<int, Node> children, Node current, int groups)
    {
        for (int depth = 0; depth < groups; depth++)
        {
            if (current.Role != 20 || children[current.Index].ToArray() is not [var child])
                return null;
            current = child;
        }
        return current.Role == 41 && !children[current.Index].Any() ? current : null;
    }

    public static bool AdjacentContinuation(System.Drawing.Rectangle older,
        System.Drawing.Rectangle newer, bool outgoing)
    {
        int gap = newer.Top - older.Bottom;
        int edge = outgoing ? newer.Right - older.Right : newer.Left - older.Left;
        return gap >= 0 && gap <= Math.Max(32, Math.Min(older.Height, newer.Height) * 2)
            && Math.Abs(edge) <= 4;
    }

    public static IEnumerable<Node> Leaves(ILookup<int, Node> children, Node node, int role)
    {
        if (node.Role == role)
            yield return node;
        foreach (var child in children[node.Index])
            foreach (var leaf in Leaves(children, child, role))
                yield return leaf;
    }
}
