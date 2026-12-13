using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DouShanLuma.Agent;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Exceptions;
using FlaUI.UIA3;

internal sealed class Comparison(string process)
{
    private const int MaxDepth = 24;
    private const int MaxNodes = 1800;
    private static readonly string[] SelectorProperties =
        ["id", "name", "class", "help", "description", "status"];
    private readonly byte[] key = RandomNumberGenerator.GetBytes(32);

    private sealed record Node(
        int Index,
        int? ParentIndex,
        string Type,
        bool Password,
        Dictionary<string, string> Identifiers,
        string[] Patterns
    );

    public static int Run(string[] args, string process)
    {
        int count = 1;
        int interval = 5;
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--compare":
                case "--msaa":
                case "--fixture":
                    continue;
                case "--samples" when ReadNumber(args, ref i, 10, out count):
                case "--interval" when ReadNumber(args, ref i, 60, out interval):
                    continue;
                default:
                    Console.Error.WriteLine("Invalid comparison options. Use --help for usage.");
                    return 2;
            }
        }
        var comparison = new Comparison(process);
        using var uia = args.Contains("--compare") ? new UIA3Automation() : null;
        var control = uia?.TreeWalkerFactory.GetControlViewWalker();
        var raw = uia?.TreeWalkerFactory.GetRawViewWalker();
        bool includeMsaa = args.Contains("--msaa");
        var samples = new List<object>(count);
        for (int number = 1; number <= count; number++)
        {
            if (number > 1)
                Thread.Sleep(TimeSpan.FromSeconds(interval));
            var sample = comparison.Sample(number, uia, control, raw, includeMsaa);
            samples.Add(sample);
            if (count > 1)
                Console.Error.WriteLine($"Snapshot {number}/{count} captured.");
        }
        var json = new JsonSerializerOptions(Wire.Json) { WriteIndented = true };
        Console.WriteLine(JsonSerializer.Serialize(new { process, samples }, json));
        return 0;
    }

    private static bool ReadNumber(string[] args, ref int index, int max, out int value)
    {
        value = 0;
        return ++index < args.Length
            && int.TryParse(args[index], out value)
            && value >= 1
            && value <= max;
    }

    private object Sample(
        int number,
        UIA3Automation? uia,
        ITreeWalker? control,
        ITreeWalker? raw,
        bool includeMsaa
    )
    {
        var capturedAt = DateTimeOffset.UtcNow;
        bool desktopAvailable = Desktop.Available();
        var windows = Desktop.Windows(process).Select(w => new
        {
            windowKey = Token("window", $"{w.Pid}:{w.Handle}"),
            version = w.Version,
            login = w.Title.Contains("登录", StringComparison.Ordinal),
            minimized = Desktop.IsIconic(w.Handle),
            foreground = Desktop.GetForegroundWindow() == w.Handle,
            control = desktopAvailable && uia != null && control != null ? Capture(uia, w, control) : null,
            raw = desktopAvailable && uia != null && raw != null ? Capture(uia, w, raw) : null,
            msaa = desktopAvailable && includeMsaa ? new MsaaSnapshot(Token).Capture(w.Handle) : null,
        }).ToArray();
        return new { number, capturedAt, desktopAvailable, windows };
    }

    private object Capture(UIA3Automation uia, Desktop.WindowInfo window, ITreeWalker walker)
    {
        var nodes = new List<Node>();
        bool truncated = false;
        bool incomplete = false;
        try
        {
            Visit(Desktop.Root(uia, window), null, 0);
        }
        catch (Exception ex) when (ex is COMException or ElementNotAvailableException)
        {
            incomplete = true;
        }
        return new { nodeCount = nodes.Count, truncated, incomplete, nodes };

        void Visit(AutomationElement element, int? parentIndex, int depth)
        {
            int index = nodes.Count;
            bool password = element.Properties.IsPassword.ValueOrDefault;
            var identifiers = new Dictionary<string, string>();
            if (!password)
            {
                foreach (string property in SelectorProperties)
                {
                    string value = ReadSelectorProperty(element, property);
                    if (value.Length > 0)
                        identifiers.Add(property, Token(property, value));
                }
            }
            var patterns = element.GetSupportedPatterns().Select(pattern => pattern.Name).ToArray();
            nodes.Add(
                new(index, parentIndex, element.ControlType.ToString(), password, identifiers, patterns)
            );
            if (password)
                return;

            for (
                var child = walker.GetFirstChild(element);
                child != null;
                child = walker.GetNextSibling(child)
            )
            {
                if (depth == MaxDepth || nodes.Count == MaxNodes)
                {
                    truncated = true;
                    break;
                }
                Visit(child, index, depth + 1);
            }
        }
    }

    private static string ReadSelectorProperty(AutomationElement element, string property)
    {
        try
        {
            return Profile.Read(element, property);
        }
        catch (PropertyNotSupportedException)
        {
            return "";
        }
    }

    internal string Token(string property, string value)
    {
        var bytes = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(property + "\0" + value));
        return Convert.ToHexString(bytes.AsSpan(0, 16));
    }
}
