using DouShanLuma.Agent;

// Pure policy checks. Never open a window, a port, or the login registry key.
internal static class TrayPolicyTests
{
    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    public static void Run()
    {
        void Blocked(string state, bool alive, long? pulseAge, CoreHealth expected)
        {
            var actual = TrayPolicy.Core(state, alive, pulseAge);
            Require(actual == expected && !TrayPolicy.CanOpen(actual)
                && TrayPolicy.Label(actual, "ready") != "已就绪",
                $"An unavailable Core cannot own the console ({state}, {expected}).");
        }
        Blocked("missing", false, null, CoreHealth.Missing);
        Blocked("starting", true, null, CoreHealth.Starting);
        Blocked("restarting", false, null, CoreHealth.Recovering);
        Blocked("stalled", true, 1, CoreHealth.Recovering);
        Blocked("dsl-core-alive", false, 10, CoreHealth.Recovering);
        Blocked("dsl-core-alive", true, null, CoreHealth.Starting);
        Blocked("dsl-core-alive", true, TrayPolicy.MaxPulseAgeMs + 1, CoreHealth.Unresponsive);
        Blocked("dsl-core-alive", true, -1, CoreHealth.Unresponsive);
        var live = TrayPolicy.Core("dsl-core-alive", true, TrayPolicy.MaxPulseAgeMs);
        Require(TrayPolicy.CanOpen(live) && TrayPolicy.Label(live, "ready") == "已就绪"
            && TrayPolicy.Label(live, "login_required") == "等待登录"
            && TrayPolicy.CanOpen(CoreHealth.External), "Valid Core or explicit external mode blocked.");
        Require(TrayPolicy.NotifyDuplicate([]) && TrayPolicy.NotifyDuplicate(["--no-client-restart"])
            && !TrayPolicy.NotifyDuplicate(["--desktop-worker", "1", "2"])
            && !TrayPolicy.NotifyDuplicate(["--no-client-restart", "--fixture"])
            && !TrayPolicy.NotifyDuplicate(["--no-core"]), "Only an interactive tray should prompt.");
        Console.WriteLine("PASS tray requires its own live Core before reporting readiness or opening the console");

        const string exe = @"C:\Program Files\测试版\DouShanLuma.Agent.exe";
        var normal = new LoginLaunch(exe, true, true);
        var preserve = new LoginLaunch(exe, true, false);
        var external = new LoginLaunch(exe, false, false);
        Require(normal.Command == "\"" + exe + "\"" && preserve.Command == normal.Command + " --no-client-restart"
            && external.Command == normal.Command + " --no-core --no-client-restart", "Lost launch options.");
        Require(preserve.Compare(null) == LoginSetting.Off
            && preserve.Compare(preserve.Command) == LoginSetting.Current
            && preserve.Compare(preserve.Command.Replace("Program Files", "PROGRAM FILES")) == LoginSetting.Current
            && preserve.Compare(preserve.Command.Replace("测试版", "旧版")) == LoginSetting.Other
            && preserve.Compare(normal.Command) == LoginSetting.Other
            && normal.Compare(preserve.Command) == LoginSetting.Other
            && preserve.Compare(external.Command) == LoginSetting.Other
            && preserve.Compare(preserve.Command.ToUpperInvariant()) == LoginSetting.Other
            && preserve.Compare(preserve.Command + " --fixture") == LoginSetting.Other
            && preserve.Compare(1) == LoginSetting.Other, "Login setting is not for this path and exact options.");
        Console.WriteLine("PASS tray distinguishes login entries for other paths and launch options");
    }
}
