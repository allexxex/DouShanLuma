using System.Text.Json;
using System.Text.RegularExpressions;
using FlaUI.Core.AutomationElements;

namespace DouShanLuma.Agent;

public static class Wire
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static string Encode(object value) => JsonSerializer.Serialize(value, Json);
}

public record ChatStatus(
    string Contact, string Title, string Conversation, bool Enabled, bool FollowBackground,
    bool AllowReplies, bool Bound, string Detail, bool Selected = false, long Switches = 0
);

public record Status(
    string State, string? Account, string Version, string Detail, bool CanSend = true,
    ChatStatus[]? Chats = null, string? Revision = null, bool RestoreMinimized = false,
    bool AuditBackground = true, int WorkerRestarts = 0
);

internal sealed record ChatCommand(
    string Operation, string? Revision = null, string? Proof = null, string? Account = null,
    string? Contact = null, bool? FollowBackground = null, bool? AllowReplies = null,
    bool? Enabled = null, string? ExpectedConversation = null, bool? RestoreMinimized = null, bool? AuditBackground = null
);

internal sealed record ChatReply(
    bool Ok, string? Error = null, string? Proof = null, string? Title = null, int? Count = null
);

public record Incoming(
    string Account,
    string Contact,
    string Conversation,
    string NativeId,
    string Name,
    string Text,
    long Time,
    string Direction = "in",
    string Kind = "private_text",
    bool LaterOutgoingVisible = false,
    bool ReceiveOnly = false
);

public record Job(
    long Id,
    string Account,
    string Contact,
    string Conversation,
    string SourceNativeId,
    string Text
);

public record Result(string State, string? Reason = null, string? NativeId = null)
{
    public static Result Retry(string reason) => new("retry", reason);

    public static Result Unknown(string reason) => new("unknown", reason);
}

public record Bubble(string Id, bool Outgoing, string Text, string Receipt, long Time);

public sealed record Selector(string Property, string Pattern, string? Type = null)
{
    private readonly Regex regex = new(
        Pattern,
        RegexOptions.CultureInvariant,
        TimeSpan.FromMilliseconds(60)
    );

    public Match? Match(AutomationElement element)
    {
        if (Type != null && element.ControlType.ToString() != Type)
            return null;
        string value = Profile.Read(element, Property);
        var match = regex.Match(value);
        return match.Success ? match : null;
    }
}

public record Profile(
    string Process,
    string Version,
    Selector Account,
    Selector Row,
    Selector Pane,
    Selector History,
    Selector Incoming,
    Selector Outgoing,
    Selector Editor,
    Selector Send,
    Selector Unread,
    Selector Confirmed,
    Selector Failed,
    string TextProperty,
    Selector? BubbleText = null,
    Selector? Timestamp = null,
    Selector? RowList = null,
    bool PagedHistory = false,
    bool NewestFirstHistory = false,
    Selector? ReceiptElement = null
)
{
    public static string Read(AutomationElement e, string property) =>
        property switch
        {
            "id" => e.Properties.AutomationId.ValueOrDefault ?? "",
            "name" => e.Properties.Name.ValueOrDefault ?? "",
            "class" => e.Properties.ClassName.ValueOrDefault ?? "",
            "help" => e.Properties.HelpText.ValueOrDefault ?? "",
            "description" => e.Patterns.LegacyIAccessible.PatternOrDefault?.Description.Value ?? "",
            "status" => e.Properties.ItemStatus.ValueOrDefault ?? "",
            "value" => e.Patterns.Value.PatternOrDefault?.Value.Value ?? "",
            "text" => e.Patterns.Text.PatternOrDefault?.DocumentRange.GetText(-1) ?? "",
            _ => throw new InvalidDataException("unsupported_property"),
        };

    public static Profile? Load(string dir)
    {
        var path = Path.Combine(dir, "profile.json");
        if (!File.Exists(path))
            return null;
        return JsonSerializer.Deserialize<Profile>(File.ReadAllText(path), Wire.Json)
            ?? throw new InvalidDataException("invalid_profile");
    }
}

public class Guard(string reason) : Exception(reason);
