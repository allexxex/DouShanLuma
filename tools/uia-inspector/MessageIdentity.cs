using System.Drawing;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using DouShanLuma.Agent;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Exceptions;
using FlaUI.UIA3;

internal static class MessageIdentity
{
    private sealed record IdentityProperties(
        string? AutomationId,
        string? AriaProperties,
        string? ItemStatus,
        string? HelpText,
        string? RuntimeId
    );

    public static int Run(string title, string first, string second, string comparisonKey)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(first)
            || string.IsNullOrWhiteSpace(second) || first == second || comparisonKey.Length < 16)
            return 2;
        try
        {
            var window = ReplyCheck.VerifyOpenChat(title);
            using var uia = new UIA3Automation();
            var root = Desktop.Root(uia, window);
            var raw = uia.TreeWalkerFactory.GetRawViewWalker();
            var headers = Walk(raw, root).Where(n => n.Properties.AutomationId.ValueOrDefault == "ei-conversation-header-info"
                && Walk(raw, n).Any(label => label.Properties.Name.ValueOrDefault == title)).ToArray();
            if (headers is not [var header] || raw.GetParent(header) is not { } container)
                throw new Guard("uia_conversation_unavailable");
            var pane = container.Properties.BoundingRectangle.ValueOrDefault;
            var nodes = Walk(raw, container).ToArray();
            var firstNode = Locate(nodes, first);
            var secondNode = Locate(nodes, second);
            var firstPath = Inspect(raw, pane, firstNode, secondNode.BoundingRectangle, comparisonKey);
            var secondPath = Inspect(raw, pane, secondNode, firstNode.BoundingRectangle, comparisonKey);
            var current = ReplyCheck.VerifyOpenChat(title);
            if (current.Pid != window.Pid || current.Handle != window.Handle)
                throw new Guard("conversation_changed");
            Console.WriteLine(Wire.Encode(new { state = "observed", processId = window.Pid, firstPath, secondPath }));
            return 0;
        }
        catch (Exception e) when (e is Guard or COMException or ElementNotAvailableException or PropertyNotSupportedException)
        {
            Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = e is Guard ? e.Message : "uia_unavailable" }));
            return 1;
        }
    }

    private static IEnumerable<AutomationElement> Walk(ITreeWalker raw, AutomationElement root)
    {
        int visited = 0;
        return Visit(root, 0);

        IEnumerable<AutomationElement> Visit(AutomationElement node, int depth)
        {
            if (++visited > 1800 || depth > 24)
                throw new Guard("uia_tree_too_large");
            if (node.Properties.IsPassword.ValueOrDefault)
                yield break;
            yield return node;
            for (var child = raw.GetFirstChild(node); child != null; child = raw.GetNextSibling(child))
                foreach (var descendant in Visit(child, depth + 1))
                    yield return descendant;
        }
    }

    private static AutomationElement Locate(IEnumerable<AutomationElement> nodes, string text)
    {
        var matches = nodes.Where(node => node.Properties.Name.ValueOrDefault == text
            && node.Properties.BoundingRectangle.ValueOrDefault is { Width: > 0, Height: > 0 })
            .ToArray();
        return matches is [var node] ? node : throw new Guard("message_node_unavailable_or_ambiguous");
    }

    private static List<IdentityProperties> Inspect(
        ITreeWalker raw, Rectangle pane, AutomationElement node, Rectangle otherMessage, string comparisonKey
    )
    {
        var path = new List<IdentityProperties>();
        for (AutomationElement? current = node; current != null && path.Count < 12; current = raw.GetParent(current))
        {
            var p = current.Properties;
            var bounds = p.BoundingRectangle.ValueOrDefault;
            if (bounds.IsEmpty || !pane.Contains(bounds) || bounds.Contains(otherMessage) || p.IsPassword.ValueOrDefault)
                break;
            var runtimeId = p.RuntimeId.ValueOrDefault;
            path.Add(new(
                Tag(p.AutomationId.ValueOrDefault),
                Tag(p.AriaProperties.ValueOrDefault),
                Tag(p.ItemStatus.ValueOrDefault),
                Tag(p.HelpText.ValueOrDefault),
                runtimeId is { Length: > 0 } ? Tag(string.Join(",", runtimeId)) : null
            ));
        }
        if (path.Count == 0)
            throw new Guard("message_bounds_unconfirmed");
        return path;

        string? Tag(string? value) => string.IsNullOrEmpty(value)
            ? null
            : Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(comparisonKey), Encoding.UTF8.GetBytes(value)));
    }
}
