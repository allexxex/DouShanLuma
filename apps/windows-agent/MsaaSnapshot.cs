using System.Runtime.InteropServices;
using Accessibility;

namespace DouShanLuma.Agent;

internal sealed class MsaaSnapshot(Func<string, string, string> token, bool retainElements = false,
    bool namesOnly = false, bool staticTextNamesOnly = false)
{
    private const uint ObjIdClient = 0xFFFFFFFC;
    private const int ChildIdSelf = 0;
    private const int StateProtected = 0x20000000;
    // Group-chat bodies in 1.1.36.0 are deeper than private text bubbles. Keep the
    // snapshot bounded while allowing their sidebar to be verified in the background.
    private const int MaxDepth = 40;
    private int NodeLimit { get; init; } = 1800;
    private const int ChildBatch = 32;
    private readonly List<Node> nodes = [];
    private bool truncated;
    private bool incomplete;

    internal sealed record Node(
        int Index,
        int? ParentIndex,
        int? Role,
        int? State,
        Dictionary<string, string> Identifiers
    )
    {
        internal IAccessible? Element { get; init; }
        internal int ChildId { get; init; }
    }

    internal sealed record View(int NodeCount, bool Truncated, bool Incomplete, List<Node> Nodes);

    [DllImport("oleacc.dll", ExactSpelling = true)]
    private static extern int AccessibleObjectFromWindow(
        IntPtr window,
        uint objectId,
        in Guid interfaceId,
        [MarshalAs(UnmanagedType.Interface)] out IAccessible? accessible
    );

    [DllImport("oleacc.dll", ExactSpelling = true)]
    private static extern int AccessibleChildren(
        IAccessible container,
        int start,
        int count,
        [Out, MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.Struct, SizeParamIndex = 2)]
            object[] children,
        out int obtained
    );

    // A failed full read can prove that the old transcript is still being
    // painted below the new heading. Keep no COM elements or plaintext.
    // The prefix may only reject a stale frame, never verify a recipient.
    internal sealed record Prefix((int Role, int Slot)[] Path, int Role, string First, string Second);

    private static string[] FirstLabels(ILookup<int, Node> children, int list) =>
        children[list].Take(2).Select(row => VisibleChatLayout.Leaves(children, row, 41).FirstOrDefault()
            ?.Identifiers.GetValueOrDefault("name") ?? "").ToArray();

    internal static Prefix? DescribePrefix(View view, Node list, ILookup<int, Node> children)
    {
        if (FirstLabels(children, list.Index) is not [{ Length: > 0 } first, { Length: > 0 } second]
            || list.Role is not int listRole) return null;
        List<(int Role, int Slot)> path = [];
        var child = list;
        while (child.ParentIndex is int index)
        {
            if ((uint)index >= view.Nodes.Count || index >= child.Index || view.Nodes[index].Role is not int role || path.Count >= MaxDepth)
                return null;
            int slot = Array.FindIndex(children[index].ToArray(), entry => entry.Index == child.Index);
            if (slot < 0) return null;
            path.Add((role, slot));
            child = view.Nodes[index];
        }
        if (child.Index != 0 || path.Count == 0) return null;
        path.Reverse();
        return new(path.ToArray(), listRole, first, second);
    }

    // Resolve every hop from a fresh root. Partial, missing, protected or
    // incompatible nodes always fall back to a normal complete snapshot.
    internal static bool MatchesPrefix(IntPtr window, Prefix previous, Func<string, string, string> token)
    {
        bool Readable(IAccessible element, int role) =>
            element.get_accState(ChildIdSelf) is int flags && (flags & StateProtected) == 0 &&
            element.get_accRole(ChildIdSelf) is int actual && actual == role;
        try
        {
            Guid iid = typeof(IAccessible).GUID;
            if (AccessibleObjectFromWindow(window, ObjIdClient, in iid, out var current) < 0 || current == null)
                return false;
            if (previous.Path.Length is 0 or > MaxDepth || previous.First.Length == 0 || previous.Second.Length == 0)
                return false;
            foreach (var (role, slot) in previous.Path)
            {
                var link = new object[1];
                if (slot < 0 || !Readable(current, role) || slot >= current.accChildCount ||
                    AccessibleChildren(current, slot, 1, link, out int count) < 0 ||
                    count != 1 || link[0] is not IAccessible next) return false;
                current = next;
            }
            if (!Readable(current, previous.Role)) return false;
            // Keep partial nodes out of the full reader and never retain handles.
            var slice = new MsaaSnapshot(token, staticTextNamesOnly: true) { NodeLimit = 64 };
            slice.VisitChildren(current, -1, previous.Path.Length, 2);
            if (slice.incomplete || slice.truncated) return false;
            var children = slice.nodes.ToLookup(n => n.ParentIndex ?? -1);
            return FirstLabels(children, -1) is [var first, var second] &&
                first == previous.First && second == previous.Second;
        }
        catch (Exception ex) when (ex is COMException or InvalidComObjectException or ArgumentException)
        {
            return false;
        }
    }

    public View Capture(IntPtr window)
    {
        Guid interfaceId = typeof(IAccessible).GUID;
        if (AccessibleObjectFromWindow(window, ObjIdClient, in interfaceId, out var root) >= 0 && root != null)
            Visit(root, ChildIdSelf, null, 0);
        else
            incomplete = true;
        return new(nodes.Count, truncated, incomplete, nodes);
    }

    private void Visit(IAccessible owner, int childId, int? parentIndex, int depth)
    {
        try
        {
            int index = nodes.Count;
            var role = Read(() => owner.get_accRole(childId)) as int?;
            var state = Read(() => owner.get_accState(childId)) as int?;
            var identifiers = new Dictionary<string, string>();
            if (state == null)
                incomplete = true;
            bool canDescribe = state is int flags && (flags & StateProtected) == 0;
            // The visible chat matcher only uses name tokens on static text.
            // Skip name calls on structural groups, but preserve every child,
            // role, protected-state check and live action reference.
            if (canDescribe && (!staticTextNamesOnly || role == 41))
            {
                Add("name", Read(() => owner.get_accName(childId)));
                if (!namesOnly && !staticTextNamesOnly)
                {
                    Add("description", Read(() => owner.get_accDescription(childId)));
                    Add("action", Read(() => owner.get_accDefaultAction(childId)));
                }
            }
            nodes.Add(new(index, parentIndex, role, state, identifiers)
            {
                Element = retainElements && canDescribe ? owner : null,
                ChildId = childId,
            });
            if (childId == ChildIdSelf && canDescribe)
                VisitChildren(owner, index, depth);

            void Add(string property, object? value)
            {
                if (value is string { Length: > 0 } label)
                    identifiers.Add(property, token("msaa/" + property, label));
            }
        }
        catch (COMException)
        {
            incomplete = true;
        }
    }

    private void VisitChildren(IAccessible owner, int parentIndex, int depth, int take = int.MaxValue)
    {
        int childCount = Math.Min(take, owner.accChildCount);
        int start = 0;
        while (start < childCount)
        {
            if (depth >= MaxDepth || nodes.Count >= NodeLimit)
            {
                truncated = true;
                return;
            }
            int count = Math.Min(ChildBatch, childCount - start);
            var children = new object[count];
            int result = AccessibleChildren(owner, start, count, children, out int obtained);
            if (result < 0 || obtained <= 0 || obtained > count)
            {
                incomplete = true;
                return;
            }
            for (int i = 0; i < obtained; i++)
            {
                if (nodes.Count >= NodeLimit)
                {
                    truncated = true;
                    return;
                }
                if (children[i] is IAccessible accessible)
                    Visit(accessible, ChildIdSelf, parentIndex, depth + 1);
                // A simple MSAA child is addressed through its parent's interface.
                else if (children[i] is int childId && childId != ChildIdSelf)
                    Visit(owner, childId, parentIndex, depth + 1);
                else
                    incomplete = true;
            }
            start += obtained;
        }
    }

    private static object? Read(Func<object?> getter)
    {
        try
        {
            return getter();
        }
        catch (COMException)
        {
            return null;
        }
    }
}
