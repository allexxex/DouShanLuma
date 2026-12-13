using System.Diagnostics;
using DouShanLuma.Agent;

// Isolated subprocesses. There is no desktop adapter, user profile, or network
// in this experiment. One child remains healthy throughout both recoveries.
internal static class SupervisorProbe
{
    private static void Require(bool condition, string description)
    {
        if (!condition) throw new InvalidOperationException(description);
    }

    public static async Task Child(string kind, string behavior)
    {
        if (kind == "desktop" && await Console.In.ReadLineAsync() != "start") return;
        var watch = Stopwatch.StartNew();
        using var output = new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false))
            { AutoFlush = true };
        while (watch.Elapsed.TotalSeconds < 100)
        {
            if (behavior == "running") await output.WriteLineAsync(kind == "desktop" ? "degraded" : "dsl-core-alive");
            if (behavior == "other-output") await output.WriteLineAsync("this is not a pulse");
            await Task.Delay(350);
        }
    }

    private static ProcessStartInfo Probe(string kind, string behavior)
    {
        string exe = Environment.ProcessPath ?? throw new InvalidOperationException();
        var info = new ProcessStartInfo(exe);
        if (Path.GetFileNameWithoutExtension(exe).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            info.ArgumentList.Add(typeof(SupervisorProbe).Assembly.Location);
        info.ArgumentList.Add("--probe-child");
        info.ArgumentList.Add(kind);
        info.ArgumentList.Add(behavior);
        return info;
    }

    public static async Task Run()
    {
        Require(!ServiceChild.Stalled(100_000, 0, 1), "resume after sleep");
        Require(!ServiceChild.Stalled(50_000, 5_000, 49_000), "heartbeat deadline inclusive");
        Require(ServiceChild.Stalled(50_001, 5_000, 49_000), "no progress");
        using var owner = new ChildJob();
        using var worker = new ServiceChild(owner, n => Probe("desktop", n == 0 ? "silent" : "running"), true);
        using var core = new ServiceChild(owner, n => Probe("core", n == 0 ? "other-output" : "running"), false);
        using var good = new ServiceChild(owner, _ => Probe("desktop", "running"), true);
        var timer = Stopwatch.StartNew();
        worker.Tick(); core.Tick(); good.Tick();
        using var firstWorker = Process.GetProcessById(worker.Pid!.Value);
        using var firstCore = Process.GetProcessById(core.Pid!.Value);
        using var stable = Process.GetProcessById(good.Pid!.Value);
        long firstFailure = -1;
        while (timer.Elapsed.TotalSeconds < 78)
        {
            await Task.Delay(300);
            worker.Tick(); core.Tick(); good.Tick();
            Require(!stable.HasExited && good.Starts == 1, "healthy degraded worker must remain alive");
            if (firstWorker.HasExited || firstCore.HasExited)
            {
                if (firstFailure < 0) firstFailure = timer.ElapsedMilliseconds;
                Require(firstFailure >= ServiceChild.TimeoutMs, "child stopped before reaching timeout");
            }
            if (worker.State == "degraded" && core.State == "dsl-core-alive" && good.State == "degraded") break;
        }
        Require(firstWorker.HasExited && firstCore.HasExited, "hung child still alive");
        Require(worker.Starts == 2 && core.Starts == 2 && worker.State == "degraded" && core.State == "dsl-core-alive",
            "expected one restart of each stalled child");
        Require(good.State == "degraded", "expected normal pulse from live worker");
        using var nextWorker = Process.GetProcessById(worker.Pid!.Value);
        using var nextCore = Process.GetProcessById(core.Pid!.Value);
        owner.Dispose();
        Require(stable.WaitForExit(5000) && nextWorker.WaitForExit(5000) && nextCore.WaitForExit(5000),
            "job must close all owned processes");
        Console.WriteLine(Wire.Encode(new { result = "pass", simulatedChildren = true, realWindowsJob = true,
            silenceMs = firstFailure, elapsedMs = timer.ElapsedMilliseconds, healthyRestarts = good.Starts - 1,
            coreRestarts = core.Starts - 1, workerRestarts = worker.Starts - 1, cleanedUp = true,
            finished = DateTime.UtcNow.ToString("O") }));
    }
}
