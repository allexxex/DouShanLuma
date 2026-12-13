using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Patterns;
using FlaUI.UIA3;

namespace DouShanLuma.Agent;

internal interface IVisibleEditor
{
    string Text { get; }
    bool IsBlank { get; }
    void Enter(Desktop.WindowInfo window, string text, Func<MsaaSnapshot.View> recheck, Action claim);
    Action Prepare(Desktop.WindowInfo window, IVisibleEditor original, string expected);
}

// The 1.1.36.0 rich-text editor is exposed as a Group with ValuePattern.
internal sealed record VisibleComposer(AutomationElement Editor, IValuePattern Value, AutomationElement Send)
    : IVisibleEditor
{
    public string Text => (Value.Value.ValueOrDefault ?? "").Trim('\r', '\n', '\u200B');

    public bool IsBlank
    {
        get
        {
            var text = Text;
            if (text.Length == 0)
                return true;
            if (text != "发送消息")
                return false;
            var raw = Editor.Automation.TreeWalkerFactory.GetRawViewWalker();
            var branches = Children(raw, Editor).ToArray();
            return branches.Length == 2
                && Children(raw, branches[0]).ToArray() is [var placeholder]
                && placeholder.Properties.Name.ValueOrDefault == "发送消息"
                && !placeholder.Properties.IsOffscreen.ValueOrDefault
                && Scan(raw, branches[1]).All(n => string.IsNullOrWhiteSpace(n.Properties.Name.ValueOrDefault?.Trim('\u200B')));
        }
    }

    private bool Focused(Desktop.WindowInfo window) => Desktop.GetForegroundWindow() == window.Handle
        && Editor.Properties.HasKeyboardFocus.ValueOrDefault;

    internal void Focus(Desktop.WindowInfo window, Func<MsaaSnapshot.View> recheck)
    {
        // Wait for the actual focus transition. A freshly opened conversation
        // can retain the previous editor's focus for a few rendering frames.
        recheck();
        Desktop.RequestForeground(window.Handle);
        Editor.Focus();
        for (int i = 0; i < 20 && !Focused(window); i++) Thread.Sleep(50);
        if (!Focused(window)) throw new Guard("visible_editor_not_focused");
        recheck();
        if (!IsBlank) throw new Guard("existing_draft");
        if (!Focused(window)) throw new Guard("visible_editor_not_focused");
    }

    public void Enter(Desktop.WindowInfo window, string text, Func<MsaaSnapshot.View> recheck, Action claim)
    {
        Focus(window, recheck);
        UnicodeInput.Type(text, claim, () => Focused(window));
        for (int i = 0; i < 10 && Text != text && Focused(window); i++) Thread.Sleep(30);
    }

    public Action Prepare(Desktop.WindowInfo window, IVisibleEditor original, string expected)
    {
        if (original is not VisibleComposer first || !Editor.Equals(first.Editor)
            || IsBlank || Text != expected)
            throw new Guard("draft_changed");
        var invoke = Send.Patterns.Invoke.PatternOrDefault;
        if (Desktop.GetForegroundWindow() != window.Handle) throw new Guard("visible_editor_not_focused");
        if (invoke == null || !Send.IsEnabled)
            throw new Guard("visible_send_unavailable");
        return () => invoke.Invoke();
    }

    public static VisibleComposer Find(UIA3Automation uia, Desktop.WindowInfo window, string title)
    {
        var walker = uia.TreeWalkerFactory.GetRawViewWalker();
        var root = Desktop.Root(uia, window);
        var headers = Scan(walker, root)
            .Where(node => node.Properties.AutomationId.ValueOrDefault == "ei-conversation-header-info")
            .ToArray();
        if (headers.Length == 0) throw new Guard("visible_uia_pane_missing");
        if (headers is not [var header] || !Scan(walker, header).Any(n => n.Properties.Name.ValueOrDefault == title)
            || walker.GetParent(header) is not { } pane)
            throw new Guard("composer_pane_unconfirmed");

        var editors = Scan(walker, pane)
            .Where(node => node.Properties.ControlType.ValueOrDefault == ControlType.Group
                && !node.Properties.IsOffscreen.ValueOrDefault
                && node.Patterns.Value.IsSupported)
            .ToArray();
        if (editors is not [var editor] || editor.Patterns.Value.PatternOrDefault is not { } value
            || !editor.IsEnabled || value.IsReadOnly.ValueOrDefault
            || walker.GetParent(editor) is not { } editorGroup
            || walker.GetParent(editorGroup) is not { } toolbar)
            throw new Guard("visible_editor_unavailable");
        var editorRect = editor.Properties.BoundingRectangle.ValueOrDefault;
        var toolbarRect = toolbar.Properties.BoundingRectangle.ValueOrDefault;
        var controls = Children(walker, toolbar)
            .Where(node => node.Properties.ControlType.ValueOrDefault == ControlType.Image
                && node.Patterns.Invoke.IsSupported && !node.Properties.IsOffscreen.ValueOrDefault)
            .Select(n => (Node: n, Rect: n.Properties.BoundingRectangle.ValueOrDefault))
            .Where(item => item.Rect.Width > 0 && item.Rect.Height > 0 && toolbarRect.Contains(item.Rect)
                && item.Rect.Left >= editorRect.Right && item.Rect.Top < editorRect.Bottom
                && item.Rect.Bottom > editorRect.Top)
            .OrderByDescending(item => item.Rect.Right)
            .ToArray();
        if (editorRect.Width <= 0 || editorRect.Height <= 0 || controls.Length == 0
            || (controls.Length > 1 && controls[0].Rect.Left < controls[1].Rect.Right))
            throw new Guard("visible_send_unavailable");
        return new(editor, value, controls[0].Node);
    }

    private static IEnumerable<AutomationElement> Scan(ITreeWalker walker, AutomationElement root)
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
            foreach (var child in Children(walker, node))
                foreach (var descendant in Visit(child, depth + 1))
                    yield return descendant;
        }
    }

    private static IEnumerable<AutomationElement> Children(ITreeWalker walker, AutomationElement node)
    {
        for (var child = walker.GetFirstChild(node); child != null; child = walker.GetNextSibling(child))
            yield return child;
    }
}
