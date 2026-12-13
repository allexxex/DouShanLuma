namespace DouShanLuma.Agent;

internal enum CoreHealth { External, Starting, Missing, Recovering, Unresponsive, Online }
internal enum LoginSetting { Off, Current, Other }

internal static class TrayPolicy
{
    // The server writes a pulse every two seconds, only after it has bound
    // its port. Stop advertising the console before the 45 s watchdog fires.
    internal const long MaxPulseAgeMs = 10_000;

    internal static CoreHealth Core(string state, bool alive, long? ownPulseAge) => state switch
    {
        "missing" => CoreHealth.Missing,
        "stalled" or "restarting" => CoreHealth.Recovering,
        _ when !alive => CoreHealth.Recovering,
        _ when ownPulseAge == null => CoreHealth.Starting,
        _ when ownPulseAge is >= 0 and <= MaxPulseAgeMs => CoreHealth.Online,
        _ => CoreHealth.Unresponsive,
    };

    internal static bool CanOpen(CoreHealth core) => core is CoreHealth.External or CoreHealth.Online;

    internal static string Label(CoreHealth core, string worker) => core switch
    {
        CoreHealth.Missing => "运行包不完整",
        CoreHealth.Starting => "本机服务启动中",
        CoreHealth.Recovering => "本机服务恢复中",
        CoreHealth.Unresponsive => "本机服务未响应",
        _ => worker switch
        {
            "ready" => core == CoreHealth.External ? "桌面就绪，外接服务" : "已就绪",
            "starting" => "启动中",
            "stalled" or "restarting" => "恢复中",
            "client_closed" => "客户端未打开",
            "login_required" => "等待登录",
            "profile_required" => "请检查绑定",
            "desktop_unavailable" => "桌面不可用",
            _ => "请查看控制台",
        },
    };

    internal static bool NotifyDuplicate(string[] args) =>
        args.FirstOrDefault() != "--desktop-worker" && !args.Contains("--fixture") && !args.Contains("--no-core");
}

internal sealed record LoginLaunch(string Path, bool Supervise, bool RestartClient)
{
    private string Options => (Supervise ? "" : " --no-core") + (RestartClient ? "" : " --no-client-restart");
    internal string Command => $"\"{Path}\"{Options}";

    internal LoginSetting Compare(object? registered)
    {
        if (registered == null) return LoginSetting.Off;
        // Windows paths are case-insensitive. The Agent's command line flags
        // are case-sensitive. Unknown arguments must not count as a match.
        string quoted = $"\"{Path}\"";
        return registered is string text && text.StartsWith(quoted, StringComparison.OrdinalIgnoreCase)
            && text[quoted.Length..] == Options ? LoginSetting.Current : LoginSetting.Other;
    }
}
