using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace DouShanLuma.Agent;

internal sealed record VisibleChatProfile(
    string Account, string Contact, string Title, string Anchor,
    bool FollowBackground = false, bool AllowReplies = false, bool Enabled = true)
{
    [JsonIgnore]
    public string Conversation => VisibleChatDriver.Hash(Contact + "\n" + Anchor);
}

internal sealed record VisibleChatSettings(VisibleChatProfile[] Chats, string Revision, bool RestoreMinimized = false,
    bool AuditBackground = true)
{
    private sealed record Document(int Version, VisibleChatProfile[] Chats, bool RestoreMinimized = false,
        bool AuditBackground = true);
    private static string ConfigPath(string dir) => Path.Combine(dir, "visible-chat.json");
    internal const int MaxChats = 24;
    public static VisibleChatSettings Load(string dir)
    {
        string path = ConfigPath(dir);
        if (!File.Exists(path))
            return new([], "new");
        var text = File.ReadAllText(path);
        using var doc = JsonDocument.Parse(text);
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
            throw new Guard("invalid_visible_chat");
        VisibleChatProfile[] profiles;
        bool restoreMinimized = false;
        bool auditBackground = true;
        if (doc.RootElement.EnumerateObject().Any(p => p.Name.Equals("chats", StringComparison.OrdinalIgnoreCase)))
        {
            var collection = doc.RootElement.Deserialize<Document>(Wire.Json);
            if (collection?.Version != 2 || collection.Chats == null)
                throw new Guard("invalid_visible_chat");
            profiles = collection.Chats;
            restoreMinimized = collection.RestoreMinimized;
            auditBackground = collection.AuditBackground;
        }
        else
        {
            var legacy = doc.RootElement.Deserialize<VisibleChatProfile>(Wire.Json);
            profiles = [legacy ?? throw new Guard("invalid_visible_chat")];
        }
        Validate(profiles);
        return new(profiles, VisibleChatDriver.Hash(text), restoreMinimized, auditBackground);
    }

    internal static void Validate(VisibleChatProfile[] profiles)
    {
        if (profiles.Length is < 1 or > MaxChats)
            throw new Guard("visible_chat_limit");
        static bool Invalid(string? s, int max) =>
            string.IsNullOrWhiteSpace(s) || s.Length > max || s.Any(char.IsControl);
        if (profiles.Any(p => p == null || Invalid(p.Account, 220) || Invalid(p.Contact, 220)
            || Invalid(p.Title, 256) || string.IsNullOrWhiteSpace(p.Anchor) || p.Anchor.Length > 4096))
            throw new Guard("invalid_visible_chat");
        if (profiles.Any(p => p.Account != profiles[0].Account))
            throw new Guard("account_mismatch");
        if (profiles.Select(p => p.Contact).Distinct(StringComparer.OrdinalIgnoreCase).Count() != profiles.Length)
            throw new Guard("duplicate_contact");
        if (profiles.Select(p => p.Title).Distinct(StringComparer.OrdinalIgnoreCase).Count() != profiles.Length)
            throw new Guard("duplicate_chat_title");
    }

    public VisibleChatSettings Save(string dir, VisibleChatProfile[] profiles)
    {
        Validate(profiles);
        if (File.Exists(Path.Combine(dir, "profile.json")))
            throw new Guard("managed_profile");
        if (Load(dir).Revision != Revision)
            throw new Guard("chat_settings_changed");
        var text = JsonSerializer.Serialize(new Document(2, profiles, RestoreMinimized, AuditBackground), new JsonSerializerOptions(Wire.Json)
        {
            WriteIndented = true,
            Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        });
        string path = ConfigPath(dir);
        string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(Encoding.UTF8.GetBytes(text));
                stream.Flush(true);
            }
            File.Move(temp, path, Revision != "new");
        }
        finally
        {
            if (File.Exists(temp))
                File.Delete(temp);
        }
        return new(profiles, VisibleChatDriver.Hash(text), RestoreMinimized, AuditBackground);
    }
}
