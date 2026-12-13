using System.Text.Json;
using DouShanLuma.Agent;
using FlaUI.Core.AutomationElements;
using FlaUI.UIA3;

Console.OutputEncoding = System.Text.Encoding.UTF8;
if (args is ["--help"] || (args.Length > 0 && !args[0].StartsWith("--check-") && args.Contains("--help")))
{
    Console.WriteLine("DouShanLuma.Inspector [--fixture] [--raw] [--labels]");
    Console.WriteLine("DouShanLuma.Inspector [--fixture] [--compare] [--msaa] [--samples 1-10] [--interval 1-60]");
    Console.WriteLine("For snapshots, choose --compare, --msaa, or both. --interval is in seconds.");
    Console.WriteLine("DouShanLuma.Inspector --check-reply <open chat title> <previously sent text>");
    Console.WriteLine("DouShanLuma.Inspector --check-background <chat title> <expected preview>");
    Console.WriteLine("DouShanLuma.Inspector --check-latest-incoming <open chat title> <expected text>");
    Console.WriteLine("DouShanLuma.Inspector --check-outbound-reply <open chat title> <incoming text> <reply text>");
    Console.WriteLine("DouShanLuma.Inspector --check-message-identity <open chat title> <first text> <second text> <comparison key>");
    Console.WriteLine("DouShanLuma.Inspector --check-visible-composer <open chat title>");
    Console.WriteLine("DouShanLuma.Inspector --check-editor-layout <open chat title>");
    Console.WriteLine("DouShanLuma.Inspector --check-passive <approved chat title>");
    Console.WriteLine("DouShanLuma.Inspector --check-msaa-composer <open chat title>");
    return 0;
}
bool labels = args.Contains("--labels");
string process = args.Contains("--fixture") ? "DslFixture" : "douyinim";
if (args is ["--check-reply", var title, var sentText])
    return ReplyCheck.Run(title, sentText);
if (args is ["--check-background", var backgroundTitle, var preview])
    return ReplyCheck.CheckBackground(backgroundTitle, preview);
if (args is ["--check-latest-incoming", var openTitle, var incoming])
    return ReplyCheck.CheckLatestIncoming(openTitle, incoming);
if (args is ["--check-outbound-reply", var replyTitle, var incomingText, var replyText])
    return ReplyCheck.CheckOutboundReply(replyTitle, incomingText, replyText);
if (args is ["--check-message-identity", var identityTitle, var firstText, var secondText, var comparisonKey])
    return MessageIdentity.Run(identityTitle, firstText, secondText, comparisonKey);
if (args is ["--check-editor-layout", var editorTitle])
    return ReplyCheck.CheckEditorLayout(editorTitle);
if (args is ["--check-passive", var approvedTitle])
    return ReplyCheck.CheckPassive(approvedTitle);
if (args is ["--check-visible-composer" or "--check-msaa-composer", var composerTitle])
{
    try
    {
        using var automation = new UIA3Automation();
        IVisibleDesktop desktop = new VisibleDesktop();
        var window = ReplyCheck.VerifyOpenChat(composerTitle);
        var composer = desktop.Composer(args[0] == "--check-msaa-composer" ? null : automation, window, composerTitle);
        var native = composer as MsaaComposer;
        var uiaEditor = composer as VisibleComposer;
        string value = composer.Text;
        Console.WriteLine(Wire.Encode(new
        {
            state = "observed",
            provider = native != null ? "msaa" : "uia",
            blank = composer.IsBlank,
            length = value.Length,
            placeholderOnly = composer.Text == "发送消息",
            invisibleOnly = value.All(ch => char.IsWhiteSpace(ch) || char.GetUnicodeCategory(ch) == System.Globalization.UnicodeCategory.Format),
            editor = native?.EditorBounds ?? uiaEditor!.Editor.Properties.BoundingRectangle.ValueOrDefault,
            send = native?.SendBounds ?? uiaEditor!.Send.Properties.BoundingRectangle.ValueOrDefault,
        }));
        return 0;
    }
    catch (Exception e)
    {
        Console.WriteLine(Wire.Encode(new { state = "unconfirmed", reason = e is Guard ? e.Message : "uia_unavailable" }));
        return 1;
    }
}
if (args.Contains("--compare") || args.Contains("--msaa"))
    return Comparison.Run(args, process);
if (args.Any(arg => arg != "--fixture" && arg != "--raw" && arg != "--labels"))
{
    Console.Error.WriteLine("Invalid inspector options. Use --help for usage.");
    return 2;
}
using var uia = new UIA3Automation();
var raw = args.Contains("--raw") ? uia.TreeWalkerFactory.GetRawViewWalker() : null;
var results = new List<object>();
foreach (var w in Desktop.Windows(process))
{
    var nodes = new List<object>();
    void Visit(AutomationElement e, int depth)
    {
        if (depth > 24 || nodes.Count >= 1800)
            return;
        string name = e.Properties.Name.ValueOrDefault ?? "";
        bool password = e.Properties.IsPassword.ValueOrDefault;
        nodes.Add(
            new
            {
                depth,
                type = e.ControlType.ToString(),
                automationId = e.Properties.AutomationId.ValueOrDefault,
                className = e.Properties.ClassName.ValueOrDefault,
                framework = e.Properties.FrameworkId.ValueOrDefault,
                name = labels && !password ? name : null,
                hasName = name.Length > 0,
                description = labels && !password ? Profile.Read(e, "description") : null,
                help = labels && !password ? Profile.Read(e, "help") : null,
                patterns = e.GetSupportedPatterns().Select(p => p.Name).ToArray(),
            }
        );
        if (password)
            return;
        if (raw == null)
        {
            foreach (var c in e.FindAllChildren())
                Visit(c, depth + 1);
        }
        else
            for (
                var c = raw.GetFirstChild(e);
                c != null && nodes.Count < 1800;
                c = raw.GetNextSibling(c)
            )
                Visit(c, depth + 1);
    }
    if (Desktop.Available())
        Visit(Desktop.Root(uia, w), 0);
    results.Add(
        new
        {
            process,
            version = w.Version,
            login = w.Title.Contains("登录"),
            minimized = Desktop.IsIconic(w.Handle),
            foreground = Desktop.GetForegroundWindow() == w.Handle,
            nodeCount = nodes.Count,
            nodes,
        }
    );
}
Console.WriteLine(
    JsonSerializer.Serialize(
        new { desktopAvailable = Desktop.Available(), windows = results },
        new JsonSerializerOptions(Wire.Json) { WriteIndented = true }
    )
);
return 0;
