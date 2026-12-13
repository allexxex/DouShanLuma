using System.Drawing;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;
using static DouShanLuma.Agent.VisibleChatDriver;

namespace DouShanLuma.Agent;

// 1.1.36.0 sometimes retracts the UI Automation document in the background.
// The accessible chat still exposes its rich editor and toolbar through MSAA.
// All references live only for one verified compose operation.
internal sealed class MsaaComposer : IVisibleEditor
{
    private const int Focusable = 0x100000, Focused = 0x4;
    private const int UnsafeState = 0x20018001; // protected, invisible, offscreen, unavailable
    private readonly IVisibleDesktop desktop;
    private readonly Desktop.WindowInfo window;
    private readonly string title;
    private readonly Node editor;
    private readonly Node send;
    private readonly bool emptyBody;
    private readonly bool placeholder;
    public Rectangle EditorBounds { get; }
    public Rectangle SendBounds { get; }

    private MsaaComposer(IVisibleDesktop desktop, Desktop.WindowInfo window, string title,
        Node editor, Node send, Rectangle editorBounds, Rectangle sendBounds, bool emptyBody, bool placeholder)
    {
        this.desktop = desktop;
        this.window = window;
        this.title = title;
        this.editor = editor;
        this.send = send;
        EditorBounds = editorBounds;
        SendBounds = sendBounds;
        this.emptyBody = emptyBody;
        this.placeholder = placeholder;
    }

    private static int State(Node node)
    {
        if (node.Element == null || node.Element.get_accState(node.ChildId) is not int flags
            || (flags & UnsafeState) != 0)
            throw new Guard("visible_editor_unavailable");
        return flags;
    }

    public string Text => (editor.Element!.get_accValue(editor.ChildId)
        ?? throw new Guard("visible_editor_unavailable")).Trim('\r', '\n', '\u200B');

    public bool IsBlank => emptyBody && (Text == "" || (Text == "发送消息" && placeholder));

    public static MsaaComposer Find(IVisibleDesktop desktop, Desktop.WindowInfo window, string title,
        MsaaSnapshot.View? verified = null)
    {
        if (window.Version != VisibleDesktop.SupportedVersion || desktop.Window() != window)
            throw new Guard("window_changed");
        // Use only the just-verified frame from this synchronous step. No
        // snapshot survives a focus change, keyboard input or send operation.
        var view = verified ?? desktop.Capture(window.Handle);
        if (OpenTitle(view) != title) throw new Guard("composer_pane_unconfirmed");
        var children = view.Nodes.ToLookup(node => node.ParentIndex ?? -1);
        var chat = ChatArea(view, title, children);
        var content = children[chat.Content.Index].ToArray();
        if (content.Length < 2 || content[^1] is not { Role: 20 } toolbar)
            throw new Guard("visible_editor_unavailable");
        var parts = children[toolbar.Index].ToArray();
        // The zero-height auxiliary strip can lose its offscreen flag during
        // editing. The menu button also disappears as the editor expands.
        if (parts is [{ Role: 20 } strip, { Role: 20 }, ..] && !children[strip.Index].Any()
            && Bounds(strip).IsEmpty) parts = parts[1..];
        Node? menu = null;
        if (parts is [{ Role: 20 }, { Role: 43 } icon, { Role: 40 }, { Role: 40 }]
            && children[icon.Index].ToArray() is [{ Role: 40 }])
        {
            menu = icon;
            parts = [parts[0], parts[2], parts[3]];
        }
        if (parts is not [{ Role: 20 } holder, { Role: 40 } other, { Role: 40 } send]
            || children[holder.Index].ToArray() is not [{ Role: 20 } editor]
            || (State(editor) & (Focusable | 0x40)) != Focusable)
            throw new Guard("visible_editor_unavailable");
        var body = children[editor.Index].ToArray();
        bool prompt = body is [{ Role: 20 } first, { Role: 20 }]
            && children[first.Index].ToArray() is [{ Role: 41 } label]
            && label.Element?.get_accName(label.ChildId) == "发送消息" && !Bounds(label).IsEmpty;
        bool empty = body.All(n => n.Role == 20)
            && body.Skip(prompt ? 1 : 0).All(BlankBranch);
        bool BlankBranch(Node n) => n.Role switch
        {
            20 => children[n.Index].All(BlankBranch),
            41 => n.Element != null && string.IsNullOrWhiteSpace(n.Element.get_accName(n.ChildId)?.Trim('\u200B')),
            _ => false
        };

        var panel = Bounds(chat.Pane);
        var bar = Bounds(toolbar);
        var edit = Bounds(editor);
        var button = Bounds(send);
        var more = Bounds(other);
        bool Aligned(Rectangle rect) => !rect.IsEmpty && bar.Contains(rect) && rect.Top < edit.Bottom
            && rect.Bottom > edit.Top;
        bool ValidMenu(Rectangle rect) => Aligned(rect) && edit.Right <= rect.Left && rect.Right <= more.Left;
        if (bar.IsEmpty || !panel.Contains(bar) || bar.Top < panel.Top + panel.Height / 2
            || !Aligned(edit) || !Aligned(more) || !Aligned(button)
            || (menu != null && !ValidMenu(Bounds(menu)))
            || edit.Right > more.Left || more.Right > button.Left
            || !ActionAvailable(send))
            throw new Guard("visible_send_unavailable");
        return new(desktop, window, title, editor, send, edit, button, empty, prompt);
    }

    private static bool ActionAvailable(Node button) => (State(button) & UnsafeState) == 0
        && button.Element!.get_accDefaultAction(button.ChildId) is "click" or "press" or "单击" or "点击";

    private bool HasFocus() => desktop.IsForeground(window) && (State(editor) & Focused) != 0;

    internal MsaaComposer Focus(Desktop.WindowInfo target, Func<MsaaSnapshot.View> recheck)
    {
        if (target != window) throw new Guard("window_changed");
        recheck();
        if (!IsBlank || (State(editor) & Focusable) == 0) throw new Guard("existing_draft");
        desktop.RequestKeyboard(window, title);
        editor.Element!.accSelect(1, editor.ChildId); // SELFLAG_TAKEFOCUS
        for (int i = 0; i < 20 && !HasFocus(); i++) Thread.Sleep(50);
        var activeView = recheck();
        // Focusing the rich editor can replace its accessibility object and
        // change the toolbar. Verify the new object before input.
        var active = Find(desktop, window, title, activeView);
        if (active.EditorBounds.Left != EditorBounds.Left || !active.IsBlank) throw new Guard("draft_changed");
        if (!active.HasFocus()) throw new Guard("visible_editor_not_focused");
        return active;
    }

    public void Enter(Desktop.WindowInfo target, string text, Func<MsaaSnapshot.View> recheck, Action claim)
    {
        // Setting accValue directly can append delayed paragraphs in this
        // client. Use exactly one bounded keyboard batch with proven focus.
        var active = Focus(target, recheck);
        desktop.TypeText(window, text, claim, active.HasFocus);
        for (int i = 0; i < 12 && active.Text != text && active.HasFocus(); i++) Thread.Sleep(30);
    }

    public Action Prepare(Desktop.WindowInfo target, IVisibleEditor original, string expected)
    {
        if (original is not MsaaComposer first || first.window != window || target != window
            || first.title != title || desktop.Window() != window || first.EditorBounds.Left != EditorBounds.Left
            || emptyBody || IsBlank || Text != expected || Bounds(editor) != EditorBounds)
            throw new Guard("draft_changed");
        if (!desktop.IsForeground(window)) throw new Guard("visible_editor_not_focused");
        if (!ActionAvailable(send) || Bounds(send) != SendBounds)
            throw new Guard("visible_send_unavailable");
        // The intent is persisted by the driver just before this delegate runs.
        return () => send.Element!.accDoDefaultAction(send.ChildId);
    }
}
