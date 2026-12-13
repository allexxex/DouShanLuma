using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

// Publish the fixture through a private, never-shown WinForms HWND. The
// consumer calls the real Windows oleacc APIs used by the visible adapter.
// Focus and input stay in the virtual editor. No desktop or keyboard actions.
internal sealed class NativeAccessibleDesktop : IVisibleDesktop, IDisposable
{
    private readonly VirtualChatWindow model;
    private readonly Thread thread;
    private readonly Surface surface;
    private readonly Desktop.WindowInfo self;
    private readonly VisibleDesktop reader = new();
    public int Captures { get; private set; }
    public int StaleSkips { get; private set; }
    public int[] SkipsByFrame { get; } = new int[5];
    private int lastObservedSwitch, frameNumber;
    private int fullFlat, fullWrapped;

    public (int Flat, int Wrapped) DrainHistoryFrames()
    {
        // Reset the fixture's alternating sequence as usual. A published
        // layout counts only when the Windows reader finished the whole tree.
        model.DrainHistoryFrames();
        var counts = (fullFlat, fullWrapped);
        fullFlat = fullWrapped = 0;
        return counts;
    }
    public long Objects { get; private set; }
    public int MaxNodes { get; private set; }
    public long MaxCaptureMs { get; private set; }
    public long Now => model.Now;
    public bool Idle => model.Idle;

    public NativeAccessibleDesktop(VirtualChatWindow model)
    {
        this.model = model;
        var ready = new TaskCompletionSource<(Surface, IntPtr)>(TaskCreationOptions.RunContinuationsAsynchronously);
        thread = new Thread(() =>
        {
            try
            {
                using var form = new Surface { ShowInTaskbar = false, Size = new Size(1100, 700) };
                ready.SetResult((form, form.Handle));
                Application.Run();
            }
            catch (Exception e) { ready.TrySetException(e); }
        }) { IsBackground = true, Name = "DSL synthetic MSAA provider" };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        (surface, var handle) = ready.Task.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
        self = new(handle, Environment.ProcessId, "fixture", VisibleDesktop.SupportedVersion, "synthetic");
    }

    public Desktop.WindowInfo Window(bool restoreMinimized = false)
    {
        _ = model.Window(restoreMinimized);
        return self;
    }

    public Desktop.WindowInfo? MinimizedWindow() => model.MinimizedWindow() == null ? null : self;
    public bool SameForReading(Desktop.WindowInfo window) => window == self && (!model.Minimized || model.SupportsPassive);
    public bool IsForeground(Desktop.WindowInfo window) => window == self && model.IsForeground(window);

    public void RequestKeyboard(Desktop.WindowInfo window, string title)
    {
        if (window != self) throw new InvalidOperationException("Expected the fixture");
        model.RequestKeyboard(window, title);
    }

    public void TypeText(Desktop.WindowInfo window, string text, Action claim, Func<bool> focused)
    {
        if (window != self) throw new InvalidOperationException("Expected the fixture");
        model.TypeText(window, text, claim, focused);
    }

    public MsaaSnapshot.View Capture(IntPtr handle) => CaptureSelection(handle, null)!;

    public MsaaSnapshot.View? CaptureSelection(IntPtr handle, MsaaSnapshot.Prefix? previous)
    {
        if (handle != self.Handle) throw new InvalidOperationException("Unexpected capture target");
        if (lastObservedSwitch != model.Switches)
        {
            lastObservedSwitch = model.Switches;
            frameNumber = 0;
        }
        ++frameNumber;
        var before = model.HistoryFrameCounts;
        var next = model.Capture(handle);
        var after = model.HistoryFrameCounts;
        surface.Invoke(() =>
        {
            if (surface.IsDisposed || surface.Visible || surface.Handle != handle)
                throw new InvalidOperationException("Synthetic window changed");
            surface.Publish(next.Nodes);
        });
        var elapsed = Stopwatch.StartNew();
        var result = reader.CaptureSelection(handle, previous);
        if (result == null)
        {
            if (previous == null) throw new InvalidOperationException("Unrequested partial frame");
            // Prefix-reader unit tests can ask for a partial frame without a click.
            if (lastObservedSwitch > 0)
            {
                if (frameNumber is < 1 or > 5)
                    throw new InvalidOperationException("Frame six and later must be read in full");
                ++SkipsByFrame[frameNumber - 1];
            }
            ++StaleSkips;
            return null;
        }
        if (result.NodeCount != next.NodeCount)
            throw new InvalidOperationException($"MSAA node count changed: {next.NodeCount} to {result.NodeCount}");
        fullFlat += after.Flat - before.Flat;
        fullWrapped += after.Wrapped - before.Wrapped;
        ++Captures;
        Objects += result.NodeCount;
        MaxNodes = Math.Max(MaxNodes, result.NodeCount);
        MaxCaptureMs = Math.Max(MaxCaptureMs, elapsed.ElapsedMilliseconds);
        return result;
    }

    public void Dispose()
    {
        if (thread.IsAlive && !surface.IsDisposed) surface.BeginInvoke(Application.ExitThread);
        if (!thread.Join(TimeSpan.FromSeconds(5))) throw new TimeoutException("Fixture did not exit");
    }

    private sealed class Surface : Form
    {
        protected override void SetVisibleCore(bool value) => base.SetVisibleCore(false);
        protected override AccessibleObject CreateAccessibilityInstance() => new TreeRoot(this);
        public void Publish(List<Node> nodes)
        {
            var root = (TreeRoot)AccessibilityObject;
            var children = nodes.Skip(1).ToLookup(n => n.ParentIndex!.Value);
            root.Replace(children[0].Select(n => new Branch(root,n,children)).ToArray());
        }
    }

    private sealed class TreeRoot(Control owner) : Control.ControlAccessibleObject(owner)
    {
        private Branch[] children = [];
        public void Replace(Branch[] nodes) => children = nodes;
        public override AccessibleRole Role => AccessibleRole.Grouping;
        public override AccessibleStates State => AccessibleStates.None;
        public override Rectangle Bounds => new(0, 0, 1100, 700);
        public override int GetChildCount() => children.Length;
        public override AccessibleObject? GetChild(int index) => (uint)index < children.Length ? children[index] : null;
    }

    private sealed class Branch : AccessibleObject
    {
        private readonly Branch[] children;
        private readonly AccessibleLabel data;
        public override AccessibleObject Parent { get; }
        public override AccessibleRole Role { get; }
        public override AccessibleStates State => (AccessibleStates)(data.LiveState?.Invoke() ?? data.State);
        public override Rectangle Bounds => data.Bounds;
        public override string? Name { get => data.Label; set => throw new NotSupportedException(); }
        public override string? Value { get => data.ReadValue?.Invoke(); set => throw new NotSupportedException(); }
        public override string? DefaultAction => data.Select != null ? "click" : null;
        public override void DoDefaultAction() => data.Select?.Invoke();
        public override void Select(AccessibleSelection flags) { }
        public override int GetChildCount() => children.Length;
        public override AccessibleObject? GetChild(int index) => (uint)index < children.Length ? children[index] : null;

        public Branch(AccessibleObject parent, Node node, ILookup<int, Node> graph)
        {
            Parent = parent;
            Role = (AccessibleRole)node.Role!.Value;
            data = (AccessibleLabel)(object)node.Element!;
            children = graph[node.Index].Select(child => new Branch(this, child, graph)).ToArray();
        }
    }
}
