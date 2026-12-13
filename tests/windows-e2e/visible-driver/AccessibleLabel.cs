using System.Reflection;
using System.Drawing;

public class AccessibleLabel : DispatchProxy
{
    public string? Label { get; set; }
    public Rectangle Bounds { get; set; }
    public Action? Select { get; set; }
    public int State { get; set; }
    public Func<string>? ReadValue { get; set; }
    public Func<int>? LiveState { get; set; }

    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        if (method?.Name == "get_accName") return Label;
        if (method?.Name == "get_accState") return LiveState?.Invoke() ?? State;
        if (method?.Name == "accSelect") return null;
        if (method?.Name == "get_accDefaultAction") return Select != null ? "click" : null;
        if (method?.Name == "get_accValue") return ReadValue?.Invoke();
        if (method?.Name == "accDoDefaultAction" && Select != null)
        {
            Select();
            return null;
        }
        if (method?.Name == "accLocation" && args != null)
        {
            args[0] = Bounds.X;
            args[1] = Bounds.Y;
            args[2] = Bounds.Width;
            args[3] = Bounds.Height;
            return null;
        }
        throw new NotSupportedException();
    }
}
